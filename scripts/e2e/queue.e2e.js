/**
 * End-to-end test of the job queue (BullMQ + Redis) with the real worker
 * process and a fake SMTP server that captures — or refuses — every email:
 * queued delivery, retries, the recommendations schedule, back-in-stock
 * alerts, abandoned-cart reminders (sent / cancelled / skipped after an order),
 * the admin "Tizim" page with retry, and the fallback when Redis is down.
 *
 * Needs Redis: TEST_REDIS_URL (default redis://127.0.0.1:6379/1). Uses only a
 * local Redis and a "*_test" MongoDB; removes what it creates.
 *
 * Usage: MONGO_URL=<...>/BookOn_test node scripts/e2e/queue.e2e.js
 */
const path = require("path");
const mongoose = require("mongoose");
const { SMTPServer } = require("smtp-server");
const { Queue } = require("bullmq");
const IORedis = require("ioredis");
const { startServer, startWorker, check, summary, requireTestDb } = require("./harness");

const ROOT = path.join(__dirname, "..", "..");
const REDIS_URL = process.env.TEST_REDIS_URL || "redis://127.0.0.1:6379/1";
const SMTP_PORT = 2526;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, ms = 15000, every = 200) => {
  for (let t = 0; t < ms; t += every) {
    const v = await fn();
    if (v) return v;
    await sleep(every);
  }
  return null;
};

/** Captures mail; RCPT addresses containing "reject" get a 550 */
const fakeSmtp = () => {
  const mails = [];
  const server = new SMTPServer({
    authOptional: true,
    disabledCommands: ["STARTTLS", "AUTH"],
    logger: false,
    onRcptTo(address, session, cb) {
      if (address.address.includes("reject")) {
        const err = new Error("mailbox unavailable");
        err.responseCode = 550;
        return cb(err);
      }
      cb();
    },
    onData(stream, session, cb) {
      let raw = "";
      stream.on("data", (d) => (raw += d));
      stream.on("end", () => {
        // undo quoted-printable soft breaks and decode base64 parts (non-Latin text is sent that way)
        let flat = raw.replace(/=\r?\n/g, "");
        for (const m of raw.matchAll(/Content-Transfer-Encoding: base64\r?\n(?:[^\r\n]+\r?\n)*\r?\n([A-Za-z0-9+/=\r\n]+)/g)) {
          flat += "\n" + Buffer.from(m[1].replace(/\s/g, ""), "base64").toString("utf8");
        }
        // Subject: RFC 2047 encoded words (=?UTF-8?B?…?= / =?UTF-8?Q?…?=), possibly folded over lines
        const header = (raw.match(/^Subject: (.*(?:\r?\n[ \t].*)*)/m) || [])[1] || "";
        const subject = header.replace(/\r?\n[ \t]/g, " ").replace(/=\?UTF-8\?([BQ])\?([^?]*)\?=\s*/gi, (_, enc, text) =>
          enc.toUpperCase() === "B" ? Buffer.from(text, "base64").toString("utf8") : Buffer.from(text.replace(/_/g, " ").replace(/=([0-9A-F]{2})/gi, (_m, h) => String.fromCharCode(parseInt(h, 16))), "latin1").toString("utf8")
        );
        mails.push({ to: session.envelope.rcptTo.map((r) => r.address), subject, raw: flat });
        cb();
      });
    },
  });
  // close() waits for open connections; never longer than 3 s
  const close = () => Promise.race([new Promise((r) => server.close(r)), sleep(3000)]);
  return new Promise((resolve) => server.listen(SMTP_PORT, "127.0.0.1", () => resolve({ mails, close })));
};

// A stuck step must fail the run, not hang CI
setTimeout(() => {
  console.log("FAIL  queue.e2e timed out after 4 minutes");
  process.exit(1);
}, 240_000).unref();

(async () => {
  const redisUrl = new URL(REDIS_URL);
  if (!["127.0.0.1", "localhost"].includes(redisUrl.hostname)) throw new Error("queue.e2e only runs against a local Redis");
  const redis = new IORedis(REDIS_URL, { maxRetriesPerRequest: 1 });
  try {
    await redis.ping();
  } catch {
    console.log(`SKIP  queue.e2e: no Redis at ${REDIS_URL}`);
    redis.disconnect();
    process.exit(0);
  }
  await redis.flushdb(); // the test's own Redis database

  const db = await requireTestDb();
  const members = db.collection("members");
  const products = db.collection("products");
  const alerts = db.collection("stockAlerts");
  const carts = db.collection("carts");
  const orders = db.collection("orders");
  const orderItems = db.collection("orderItems");
  const library = await members.findOne({ memberType: "LIBRARY" });
  await members.updateOne({ _id: library._id }, { $set: { memberPassword: await require("bcrypt").hash("queue-admin-1", 10) } });
  const stamp = Date.now().toString(36);
  const PUBLISHER = "E2E Queue Press";
  await products.deleteMany({ productPublisher: PUBLISHER });
  const now = new Date();
  const bookDoc = (name, stock) => ({
    productStatus: "PROCESS", productCollection: "FICTION", productName: `${name} ${stamp}`, productAuthor: "Queue Author", productPrice: 11, productLeftCount: stock,
    productLanguage: "UZ", productShelves: [], productImages: [], productViews: 0, productLikes: 0, productPublisher: PUBLISHER, createdAt: now, updatedAt: now,
  });
  const ins = await products.insertMany([bookDoc("Soldout Book", 0), bookDoc("Instock Book", 5)]);
  const [SOLD, INSTOCK] = Object.values(ins.insertedIds).map(String);

  const smtp = await fakeSmtp();
  const mailEnv = { SMTP_HOST: "127.0.0.1", SMTP_PORT: String(SMTP_PORT), SMTP_USER: "", MAIL_DISABLED: "", MAIL_FROM: "BookOn <no-reply@example.com>", PUBLIC_URL: "http://localhost:3000" };
  const server = await startServer(ROOT, 3018, { ...mailEnv, REDIS_URL, CART_REMIND_AFTER_MS: "3000" });
  const worker = await startWorker(ROOT, { ...mailEnv, REDIS_URL, CART_REMIND_AFTER_MS: "3000" });
  const { api } = server;
  const json = (body, cookie, method = "POST") => ({ method, headers: { "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}) }, body: JSON.stringify(body) });
  const signup = async (nick, email, base = api) => {
    const res = await fetch(`${base}/member/signup`, json({ memberNick: nick, memberEmail: email, memberPassword: "queue-pass-1" }));
    return { status: res.status, cookie: (res.headers.get("set-cookie") || "").split(";")[0], id: (await members.findOne({ memberNick: nick }))?._id };
  };
  const mailTo = (addr, subject) => smtp.mails.find((m) => m.to.includes(addr) && (!subject || m.subject.includes(subject)));
  const mailQueue = new Queue("mail", { connection: { url: REDIS_URL } });
  const maintenance = new Queue("maintenance", { connection: { url: REDIS_URL } });
  const notify = new Queue("notify", { connection: { url: REDIS_URL } });
  const createdOrders = [];
  let server2;

  try {
    check("API runs with the queue on", server.log().includes("Job queue: Redis"));

    // ---- emails go through the queue and the worker
    const r1 = await signup(`q1_${stamp}`, `q1_${stamp}@example.com`);
    const verify = await until(() => mailTo(`q1_${stamp}@example.com`, "tasdiqlang"));
    check("verify email delivered by the worker", r1.status === 201 && !!verify, smtp.mails.map((m) => m.to.join()).join(" "));
    check("worker logged the finished mail job", /mail:send #\d+ done/.test(worker.log()));

    // ---- a refused email is retried with back-off
    await signup(`q2_${stamp}`, `reject_${stamp}@example.com`);
    const retrying = await until(async () => (await mailQueue.getDelayed()).find((j) => j.data.to === `reject_${stamp}@example.com` && j.attemptsMade === 1));
    check("refused email: attempt 1 failed, retry scheduled", !!retrying && /550|unavailable/i.test(retrying.failedReason || ""), retrying?.failedReason);

    // ---- recommendations are a scheduled job now
    const schedulers = await maintenance.getJobSchedulers();
    check("recommendations scheduled every 6 h", schedulers.some((s) => s.key === "reco-rebuild" || s.id === "reco-rebuild"), JSON.stringify(schedulers.map((s) => s.key || s.id)));
    check("API doesn't run its own timer when the queue is on", !server.log().includes("Recommendations rebuilt"));

    // ---- back in stock
    let res = await fetch(`${api}/product/${INSTOCK}/notify-me`, json({ email: `alert_${stamp}@example.com` }));
    check("can't subscribe to a book that is in stock", res.status === 400);
    res = await fetch(`${api}/product/${SOLD}/notify-me`, json({ email: `alert_${stamp}@example.com`, lang: "ru" }));
    check("guest subscribes to a sold-out book", res.status === 200 && (await res.json()).subscribed === true);
    res = await fetch(`${api}/product/${SOLD}/notify-me`, json({}));
    check("guest without email refused", res.status === 400);

    const login = await fetch(`${api}/admin/login`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ memberNick: library.memberNick, memberPassword: "queue-admin-1" }) });
    const admin = (login.headers.get("set-cookie") || "").split(";")[0];
    res = await fetch(`${api}/admin/product/${SOLD}`, json({ productLeftCount: "4" }, admin));
    check("library restocks the book", res.status === 200);
    const back = await until(() => mailTo(`alert_${stamp}@example.com`, "BookOn:"));
    check("'back in stock' email sent in the reader's language, names the book", !!back && back.raw.includes(`Soldout Book ${stamp}`) && back.raw.includes("Книга, которую вы ждали"), back?.subject);
    check("alert marked as notified", !!(await alerts.findOne({ email: `alert_${stamp}@example.com` }))?.notifiedAt);
    await fetch(`${api}/admin/product/${SOLD}`, json({ productLeftCount: "6" }, admin));
    await sleep(2500);
    check("more stock later doesn't email again", smtp.mails.filter((m) => m.to.includes(`alert_${stamp}@example.com`)).length === 1);

    // ---- abandoned cart: sent once after the delay
    await members.updateOne({ _id: r1.id }, { $set: { memberEmailVerified: true } });
    res = await fetch(`${api}/member/cart`, json({ items: [{ productId: INSTOCK, quantity: 2 }, { productId: "bad", quantity: 1 }], lang: "uz" }, r1.cookie, "PUT"));
    check("cart saved (bad lines dropped)", res.status === 200 && (await res.json()).items === 1);
    check("one delayed reminder per reader", !!(await notify.getJob(`cart-${r1.id}`)));
    const cartMail = await until(() => mailTo(`q1_${stamp}@example.com`, "savatingizda"), 15000);
    check("cart reminder sent after the delay, lists the book", !!cartMail && cartMail.raw.includes(`Instock Book ${stamp}`));
    check("cart marked as reminded", !!(await carts.findOne({ _id: r1.id }))?.remindedAt);

    // emptied cart: no reminder
    const r3 = await signup(`q3_${stamp}`, `q3_${stamp}@example.com`);
    await members.updateOne({ _id: r3.id }, { $set: { memberEmailVerified: true } });
    await fetch(`${api}/member/cart`, json({ items: [{ productId: INSTOCK, quantity: 1 }] }, r3.cookie, "PUT"));
    await fetch(`${api}/member/cart`, json({ items: [] }, r3.cookie, "PUT"));
    check("emptied cart cancels the reminder", !(await notify.getJob(`cart-${r3.id}`)) && !(await carts.findOne({ _id: r3.id })));

    // ordered: no reminder
    const r4 = await signup(`q4_${stamp}`, `q4_${stamp}@example.com`);
    await members.updateOne({ _id: r4.id }, { $set: { memberEmailVerified: true } });
    await fetch(`${api}/member/cart`, json({ items: [{ productId: INSTOCK, quantity: 1 }] }, r4.cookie, "PUT"));
    res = await fetch(`${api}/order/create`, json({ items: [{ productId: INSTOCK, itemQuantity: 1, itemPrice: 1 }], delivery: { phone: "+998901112233", address: "Toshkent, Yunusobod 1", note: "" } }, r4.cookie));
    createdOrders.push((await res.json()).result?._id);
    await sleep(5000);
    check("no reminder after an emptied cart or an order", !mailTo(`q3_${stamp}@example.com`, "savatingizda") && !mailTo(`q4_${stamp}@example.com`, "savatingizda"));

    // ---- admin "Tizim": failed jobs and retry
    const failing = await mailQueue.add("mail:send", { kind: "reset", to: `reject2_${stamp}@example.com`, nick: "x", link: "http://localhost/x", lang: "uz" }, { attempts: 1 });
    await until(async () => (await failing.getState()) === "failed");
    let html = await (await fetch(`${api}/admin/system`, { headers: { Cookie: admin } })).text();
    check("Tizim page: queues, counts and the failed job", html.includes("Email xatlar") && html.includes("Ishlayapti") && html.includes(`#${failing.id}`) && /mailbox unavailable|550/.test(html));
    res = await fetch(`${api}/admin/system/retry/mail/${failing.id}`, { method: "POST", redirect: "manual", headers: { Cookie: admin } });
    check("retry from the admin page", res.status === 302 && (res.headers.get("location") || "").includes("retried=1"));
    res = await fetch(`${api}/admin/system`);
    check("Tizim page needs the library login", res.status === 401);

    // ---- Redis down: emails still go out, directly
    await worker.stop();
    server2 = await startServer(ROOT, 3019, { ...mailEnv, REDIS_URL: "redis://127.0.0.1:6390" });
    const t0 = Date.now();
    const r5 = await signup(`q5_${stamp}`, `q5_${stamp}@example.com`, "http://localhost:3019");
    const direct = await until(() => mailTo(`q5_${stamp}@example.com`, "tasdiqlang"), 8000);
    check("Redis down: sign-up still works and the email is sent directly", r5.status === 201 && !!direct && Date.now() - t0 < 9000, `${Date.now() - t0} ms`);
  } catch (err) {
    check("unexpected error", false, err.stack || String(err));
  } finally {
    await Promise.all([mailQueue.close(), maintenance.close(), notify.close()]).catch(() => undefined);
    await worker.stop().catch(() => undefined);
    if (server2) server2.kill(); // not stop(): that would also close this script's DB connection
    const ids = createdOrders.filter(Boolean).map((id) => new mongoose.Types.ObjectId(id));
    await orderItems.deleteMany({ orderId: { $in: ids } });
    await orders.deleteMany({ _id: { $in: ids } });
    await alerts.deleteMany({ email: { $regex: `_${stamp}@example\\.com$` } });
    const ours = await members.find({ memberNick: { $regex: `^q\\d_${stamp}$` } }, { projection: { _id: 1 } }).toArray();
    await carts.deleteMany({ _id: { $in: ours.map((m) => m._id) } });
    await members.deleteMany({ _id: { $in: ours.map((m) => m._id) } });
    await products.deleteMany({ productPublisher: PUBLISHER });
    await members.updateOne({ _id: library._id }, { $set: { memberPassword: library.memberPassword } });
    await redis.flushdb().catch(() => undefined);
    redis.disconnect();
    await smtp.close();
    await server.stop();
  }
  process.exit(summary());
})();
