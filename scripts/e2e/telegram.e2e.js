/**
 * End-to-end test of the Telegram bot against a FAKE Telegram Bot API (no
 * real Telegram, no real token): webhook secret, linking accounts with a
 * one-time /start code, order notifications with confirm/cancel buttons that
 * only the library can press, reader notifications in their language,
 * /orders, catalog search, /stop, and unlinking a chat that blocked the bot.
 * Only runs against a "*_test" database; removes what it creates.
 *
 * Usage: MONGO_URL=<...>/BookOn_test node scripts/e2e/telegram.e2e.js
 */
const http = require("http");
const path = require("path");
const bcrypt = require("bcrypt");
const mongoose = require("mongoose");
const { startServer, check, summary, requireTestDb } = require("./harness");

const ROOT = path.join(__dirname, "..", "..");
const TOKEN = "123456:TEST-TOKEN";
const SECRET = "e2e-webhook-secret";
const BLOCKED_CHAT = 6666;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 8000) => {
  for (let t = 0; t < ms; t += 100) {
    const v = await fn();
    if (v) return v;
    await sleep(100);
  }
  return null;
};

/** Fake Bot API: records every call; chat 6666 "blocked the bot" */
const fakeTelegram = () => {
  const calls = [];
  let messageId = 100;
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      const method = req.url.split("/").pop();
      const payload = body ? JSON.parse(body) : {};
      calls.push({ method, payload, token: req.url.split("/")[1] });
      const reply = (result) => res.end(JSON.stringify({ ok: true, result }));
      res.setHeader("Content-Type", "application/json");
      if (method === "getMe") return reply({ id: 42, is_bot: true, first_name: "BookOn", username: "bookon_test_bot", can_join_groups: false, can_read_all_group_messages: false, supports_inline_queries: false });
      if (method === "sendMessage" && Number(payload.chat_id) === BLOCKED_CHAT) {
        res.statusCode = 403;
        return res.end(JSON.stringify({ ok: false, error_code: 403, description: "Forbidden: bot was blocked by the user" }));
      }
      if (method === "sendMessage") return reply({ message_id: ++messageId, date: 1, chat: { id: Number(payload.chat_id), type: "private" }, text: payload.text });
      if (method === "editMessageText") return reply({ message_id: 1, date: 1, chat: { id: Number(payload.chat_id), type: "private" }, text: payload.text });
      reply(true);
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ calls, port: server.address().port, close: () => new Promise((r) => server.close(r)) })));
};

(async () => {
  const db = await requireTestDb();
  const members = db.collection("members");
  const orders = db.collection("orders");
  const orderItems = db.collection("orderItems");
  const products = db.collection("products");
  const inquiries = db.collection("inquiries");
  const library = await members.findOne({ memberType: "LIBRARY" });
  await members.updateOne({ _id: library._id }, { $set: { memberPassword: await bcrypt.hash("tg-admin-1", 10) }, $unset: { telegramChatId: 1, telegramLang: 1, telegramLinkedAt: 1 } });
  const book = await products.findOne({ productStatus: "PROCESS", productLeftCount: { $gte: 3 } });
  const stamp = Date.now().toString(36);
  const tg = await fakeTelegram();
  const server = await startServer(ROOT, 3020, {
    TELEGRAM_BOT_TOKEN: TOKEN,
    TELEGRAM_API_ROOT: `http://127.0.0.1:${tg.port}`,
    TELEGRAM_WEBHOOK_SECRET: SECRET,
    TELEGRAM_WEBHOOK_URL: "https://example.com/telegram/webhook",
    PUBLIC_URL: "https://bookon.example",
  });
  const { api } = server;
  const json = (body, cookie, method = "POST") => ({ method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  let updateId = 1000;
  const update = (u, secret = SECRET) =>
    fetch(`${api}/telegram/webhook`, { method: "POST", headers: { "Content-Type": "application/json", ...(secret ? { "X-Telegram-Bot-Api-Secret-Token": secret } : {}) }, body: JSON.stringify({ update_id: ++updateId, ...u }) });
  const text = (chatId, body, lang = "uz") => {
    const cmd = body.match(/^\/\w+/);
    return update({ message: { message_id: updateId, date: Math.floor(Date.now() / 1000), chat: { id: chatId, type: "private", first_name: "T" }, from: { id: chatId, is_bot: false, first_name: "T", language_code: lang }, text: body, ...(cmd ? { entities: [{ type: "bot_command", offset: 0, length: cmd[0].length }] } : {}) } });
  };
  const press = (chatId, data) =>
    update({ callback_query: { id: `cb${updateId}`, chat_instance: "ci", data, from: { id: chatId, is_bot: false, first_name: "T", language_code: "uz" }, message: { message_id: 7, date: 1, chat: { id: chatId, type: "private" }, text: "🆕 Yangi buyurtma" } } });
  const sentTo = (chatId, test = () => true) => tg.calls.filter((c) => c.method === "sendMessage" && Number(c.payload.chat_id) === chatId && test(c.payload));
  const created = { orders: [], nicks: [] };
  const signup = async (nick) => {
    created.nicks.push(nick);
    const res = await fetch(`${api}/member/signup`, json({ memberNick: nick, memberEmail: `${nick}@example.com`, memberPassword: "tg-pass-123" }));
    return (res.headers.get("set-cookie") || "").split(";")[0];
  };
  const placeOrder = async (cookie, note = "kechqurun") => {
    const res = await fetch(`${api}/order/create`, json({ items: [{ productId: String(book._id), itemQuantity: 1, itemPrice: 1 }], delivery: { phone: "+998901234567", address: "Toshkent, Chilonzor 7", note } }, cookie));
    const order = (await res.json()).result;
    created.orders.push(order._id);
    return order;
  };

  try {
    // ---- startup: commands menu + webhook with the secret
    const hook = await until(() => tg.calls.find((c) => c.method === "setWebhook"));
    check("webhook registered with the secret token", hook?.payload.url === "https://example.com/telegram/webhook" && hook.payload.secret_token === SECRET);
    check("command menu registered", tg.calls.some((c) => c.method === "setMyCommands" && c.payload.commands.some((x) => x.command === "orders")));

    let res = await text(5001, "/start", "uz");
    check("webhook without the secret is refused", (await update({ message: {} }, null)).status === 401 && (await update({ message: {} }, "wrong")).status === 401);
    check("/start without a code: welcome", res.status === 200 && sentTo(5001).some((c) => c.payload.text.includes("BookOn")));

    // ---- reader links the account (Russian Telegram)
    const reader = await signup(`tg_${stamp}`);
    res = await fetch(`${api}/member/telegram`, { headers: { Cookie: reader } });
    check("status: enabled, not linked", JSON.stringify(await res.json()) === '{"enabled":true,"linked":false}');
    res = await fetch(`${api}/member/telegram/link`, { method: "POST", headers: { Cookie: reader } });
    const { url } = await res.json();
    const code = new URL(url).searchParams.get("start");
    check("deep link to the bot with a one-time code", url.startsWith("https://t.me/bookon_test_bot?start=") && code.length > 20, url.replace(code, "<code>"));
    await text(5001, `/start ${code}`, "ru");
    check("linked: Russian confirmation with the nick", sentTo(5001).some((c) => c.payload.text.includes("Аккаунт подключён") && c.payload.text.includes(`tg_${stamp}`)));
    const doc = await members.findOne({ memberNick: `tg_${stamp}` });
    check("chat id + language stored (hidden from the API)", doc.telegramChatId === "5001" && doc.telegramLang === "ru");
    res = await fetch(`${api}/member/detail`, { headers: { Cookie: reader } });
    check("member detail never exposes the chat id", !("telegramChatId" in (await res.json())));
    const before = sentTo(5002).length;
    await text(5002, `/start ${code}`);
    check("a used code can't link another chat", sentTo(5002).length === before + 1 && sentTo(5002).at(-1).payload.text.includes("eskirgan") && (await members.findOne({ telegramChatId: "5002" })) === null);

    // ---- the library links from the admin panel
    const login = await fetch(`${api}/admin/login`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ memberNick: library.memberNick, memberPassword: "tg-admin-1" }) });
    const admin = (login.headers.get("set-cookie") || "").split(";")[0];
    res = await fetch(`${api}/admin/telegram/link`, { method: "POST", redirect: "manual", headers: { Cookie: admin } });
    const libCode = new URL(res.headers.get("location")).searchParams.get("start");
    await text(9001, `/start ${libCode}`);
    check("library linked", sentTo(9001).some((c) => c.payload.text.includes("Kutubxona hisobi ulandi")));
    let html = await (await fetch(`${api}/admin/system`, { headers: { Cookie: admin } })).text();
    check("Tizim page shows Telegram 'Ulangan'", html.includes("Telegram bot") && html.includes("Ulangan"));

    // ---- new order -> library gets it with buttons
    const order = await placeOrder(reader);
    const orderMsg = await until(() => sentTo(9001, (p) => p.text.includes("Yangi buyurtma #"))[0]);
    const buttons = orderMsg?.payload.reply_markup?.inline_keyboard?.flat() ?? [];
    check("library: new order with items, phone and address", !!orderMsg && orderMsg.payload.text.includes(book.productName) && orderMsg.payload.text.includes("+998901234567") && orderMsg.payload.parse_mode === "HTML", orderMsg ? orderMsg.payload.text.replace(/\n/g, " | ") : `no message; to 9001: ${JSON.stringify(sentTo(9001).map((c) => c.payload.text.slice(0, 40)))}; server: ${server.log().split("\n").filter((l) => /telegram|Error/i.test(l)).slice(-3).join(" / ")}`);
    check("buttons: confirm / cancel / open in admin", buttons.some((b) => b.callback_data === `ord:${order._id}:PROCESS`) && buttons.some((b) => b.callback_data === `ord:${order._id}:DELETE`) && buttons.some((b) => (b.url || "").includes("/admin/order/all")));

    // a stranger can't press it
    await press(7777, `ord:${order._id}:PROCESS`);
    const denied = tg.calls.filter((c) => c.method === "answerCallbackQuery").at(-1);
    check("stranger's button press refused", denied?.payload.show_alert === true && /faqat kutubxona/.test(denied.payload.text) && (await orders.findOne({ _id: new mongoose.Types.ObjectId(order._id) })).orderStatus === "PAUSE");

    // the library confirms from Telegram
    await press(9001, `ord:${order._id}:PROCESS`);
    check("library confirms from Telegram: order PROCESS", (await orders.findOne({ _id: new mongoose.Types.ObjectId(order._id) })).orderStatus === "PROCESS");
    check("button answered and the message updated", tg.calls.some((c) => c.method === "answerCallbackQuery" && /Tasdiqlandi/.test(c.payload.text || "")) && tg.calls.some((c) => c.method === "editMessageText" && c.payload.text.includes("Tasdiqlandi")));
    const readerNote = await until(() => sentTo(5001, (p) => p.text.includes("в пути"))[0]);
    check("reader told in Russian: 'подтверждён и в пути'", !!readerNote && readerNote.payload.text.includes(`#${String(order._id).slice(-6).toUpperCase()}`));
    await press(9001, `ord:${order._id}:PROCESS`);
    check("pressing again is refused politely", tg.calls.filter((c) => c.method === "answerCallbackQuery").at(-1).payload.text.includes("oʻzgartirib boʻlmaydi"));

    // ---- reader commands
    await text(5001, "/orders", "ru");
    check("/orders lists the order with its status", sentTo(5001).at(-1).payload.text.includes(`#${String(order._id).slice(-6).toUpperCase()}`));
    await text(5001, book.productName.slice(0, 8), "uz");
    const found = sentTo(5001).at(-1).payload.text;
    check("plain text searches the catalog (link + price)", found.includes(book.productName) && found.includes(`https://bookon.example/products/${book._id}`) && found.includes("$"), found.slice(0, 120));
    await text(5003, "/orders");
    check("/orders in an unlinked chat explains how to link", sentTo(5003).at(-1).payload.text.includes("ulanmagan"));

    // ---- reception: library hears questions, reader hears answers
    res = await fetch(`${api}/inquiry/create`, json({ topic: "BOOK", message: "Telegram orqali javob olsam boʻladimi?" }, reader));
    const inquiry = (await res.json()).inquiry;
    check("library: new question in Telegram", !!(await until(() => sentTo(9001, (p) => p.text.includes("Yangi murojaat") && p.text.includes("Telegram orqali"))[0])));
    await fetch(`${api}/admin/inquiry/${inquiry._id}/reply`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded", Cookie: admin }, body: new URLSearchParams({ message: "Ha, albatta! Javoblar shu yerga keladi." }) });
    const answer = await until(() => sentTo(5001, (p) => p.text.includes("Ha, albatta"))[0]);
    check("reader: the library's answer in Telegram with a link", !!answer && answer.payload.text.includes("Библиотека ответила") && answer.payload.reply_markup.inline_keyboard[0][0].url.includes(`/reception/${inquiry._id}`));

    // ---- HTML is escaped in user content
    const evil = await signup(`tgx_${stamp}`);
    await placeOrder(evil, "<b>shoshilinch</b> <script>alert(1)</script> & tez");
    const lastOrderMsg = await until(() => sentTo(9001, (p) => p.text.includes("Yangi buyurtma #")).length >= 2 && sentTo(9001, (p) => p.text.includes("Yangi buyurtma #")).at(-1));
    check("reader-typed HTML is escaped in the Telegram message", !!lastOrderMsg && lastOrderMsg.payload.text.includes("&lt;script&gt;alert(1)&lt;/script&gt; &amp; tez") && !lastOrderMsg.payload.text.includes("<script>"), lastOrderMsg?.payload.text.split("\n").pop());

    // ---- a chat that blocked the bot gets unlinked
    await members.updateOne({ memberNick: `tgx_${stamp}` }, { $set: { telegramChatId: String(BLOCKED_CHAT), telegramLang: "uz" } });
    const evilOrder = created.orders.at(-1);
    await fetch(`${api}/admin/order/${evilOrder}/status`, json({ orderStatus: "PROCESS" }, admin));
    check("blocked chat (403) is unlinked, not retried", !!(await until(async () => !(await members.findOne({ memberNick: `tgx_${stamp}` })).telegramChatId)));

    // ---- /stop
    await text(5001, "/stop", "ru");
    check("/stop unlinks", sentTo(5001).at(-1).payload.text.includes("отключён") && !(await members.findOne({ memberNick: `tg_${stamp}` })).telegramChatId);
    res = await fetch(`${api}/member/telegram`, { headers: { Cookie: reader } });
    check("status after /stop: not linked", (await res.json()).linked === false);
    res = await fetch(`${api}/member/telegram`);
    check("status needs login", res.status === 401);
  } catch (err) {
    check("unexpected error", false, err.stack || String(err));
  } finally {
    const ids = created.orders.map((id) => new mongoose.Types.ObjectId(id));
    const items = await orderItems.find({ orderId: { $in: ids } }).toArray();
    const taken = await orders.find({ _id: { $in: ids }, stockTaken: true }, { projection: { _id: 1 } }).toArray();
    for (const it of items) if (taken.some((o) => String(o._id) === String(it.orderId))) await products.updateOne({ _id: it.productId }, { $inc: { productLeftCount: it.itemQuantity } });
    await orderItems.deleteMany({ orderId: { $in: ids } });
    await orders.deleteMany({ _id: { $in: ids } });
    await inquiries.deleteMany({ inquiryEmail: { $regex: `_${stamp}@example\\.com$` } });
    await members.deleteMany({ memberNick: { $in: created.nicks } });
    await members.updateOne({ _id: library._id }, { $set: { memberPassword: library.memberPassword }, $unset: { telegramChatId: 1, telegramLang: 1, telegramLinkedAt: 1 } });
    await tg.close();
    await server.stop();
  }
  process.exit(summary());
})();
