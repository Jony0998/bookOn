import crypto from "crypto";
import { Bot, GrammyError, InlineKeyboard } from "grammy";
import MemberModel from "../schema/Member.model";
import OrderItemModel from "../schema/OrderItem.model";
import ProductModel from "../schema/Product.model";
import { MemberType } from "../libs/types/enums/member.enum";
import { publicUrl } from "../libs/utils/mailer";
import { enqueueTelegram } from "../queue";
import { STATUS, TgLang, escapeHtml, t, tgLang } from "./texts";

/**
 * Telegram bot (grammY). Off unless TELEGRAM_BOT_TOKEN is set.
 *   - production: webhook at POST /telegram/webhook (secret header checked)
 *   - local: TELEGRAM_MODE=polling
 * Notifications are sent through the job queue (retried) when it is on.
 * TELEGRAM_API_ROOT points the bot at a fake Bot API in tests.
 */
export const telegramEnabled = () => !!process.env.TELEGRAM_BOT_TOKEN;

let bot: Bot | null = null;
let handlersAdded = false;

/** The bot; handlers are attached on first use by the API (not by the worker) */
export const getBot = (withHandlers = false): Bot => {
  if (!bot) {
    bot = new Bot(String(process.env.TELEGRAM_BOT_TOKEN), {
      client: process.env.TELEGRAM_API_ROOT ? { apiRoot: process.env.TELEGRAM_API_ROOT } : undefined,
    });
    bot.catch((err) => console.warn("[telegram] handler error:", err.error instanceof Error ? err.error.message : err.error));
  }
  if (withHandlers && !handlersAdded) {
    handlersAdded = true;
    // required lazily: handlers pull in services that import this module
    require("./handlers").registerHandlers(bot);
  }
  return bot;
};

/** Secret Telegram must send with every webhook call (derived, so it survives restarts) */
export const webhookSecret = () =>
  process.env.TELEGRAM_WEBHOOK_SECRET || crypto.createHmac("sha256", String(process.env.SESSION_SECRET || "bookon")).update("telegram-webhook").digest("hex").slice(0, 48);

let username: string | null = null;
export const botUsername = async () => {
  if (!username) username = (await getBot().api.getMe()).username;
  return username;
};

export const startLink = async (code: string) => `https://t.me/${await botUsername()}?start=${code}`;

/** Webhook (production) or long polling (local), plus the command menu */
export const startTelegram = async () => {
  if (!telegramEnabled()) return "off";
  const b = getBot(true);
  await b.api.setMyCommands([
    { command: "orders", description: "Buyurtmalarim / Мои заказы / My orders" },
    { command: "help", description: "Yordam / Помощь / Help" },
    { command: "stop", description: "Hisobdan uzish / Отключить / Disconnect" },
  ]);
  if (process.env.TELEGRAM_WEBHOOK_URL) {
    await b.api.setWebhook(process.env.TELEGRAM_WEBHOOK_URL, { secret_token: webhookSecret(), allowed_updates: ["message", "callback_query"], drop_pending_updates: false });
    return "webhook";
  }
  if (process.env.TELEGRAM_MODE === "polling") {
    b.start({ allowed_updates: ["message", "callback_query"] }).catch((err) => console.warn("[telegram] polling stopped:", err?.message || err));
    return "polling";
  }
  return "webhook (not registered: TELEGRAM_WEBHOOK_URL unset)";
};

/* ------------------------------ sending ------------------------------ */

export interface TgMessage {
  chatId: string;
  text: string; // HTML
  buttons?: { text: string; url?: string; data?: string }[][];
}

const keyboard = (rows?: TgMessage["buttons"]) => {
  if (!rows?.length) return undefined;
  const kb = new InlineKeyboard();
  rows.forEach((row, i) => {
    row.forEach((b) => (b.url ? kb.url(b.text, b.url) : kb.text(b.text, b.data || "noop")));
    if (i < rows.length - 1) kb.row();
  });
  return kb;
};

/**
 * Send now. A chat that blocked the bot (403) or no longer exists (400 "chat
 * not found") is unlinked instead of retried; other errors throw for a retry.
 */
export const sendTelegramNow = async (msg: TgMessage) => {
  try {
    await getBot().api.sendMessage(msg.chatId, msg.text, { parse_mode: "HTML", reply_markup: keyboard(msg.buttons), link_preview_options: { is_disabled: true } });
    return "sent";
  } catch (err) {
    if (err instanceof GrammyError && (err.error_code === 403 || /chat not found/i.test(err.description))) {
      await MemberModel.updateOne({ telegramChatId: msg.chatId }, { $unset: { telegramChatId: 1, telegramLang: 1, telegramLinkedAt: 1 } }).exec();
      return "unlinked";
    }
    throw err;
  }
};

/** Through the queue when it's on (retries), otherwise right away. Never throws. */
const send = async (msg: TgMessage) => {
  try {
    if (await enqueueTelegram(msg)) return;
    await sendTelegramNow(msg);
  } catch (err: any) {
    console.warn("[telegram] send failed:", err?.message || err);
  }
};

/* --------------------------- notifications --------------------------- */

const libraryChat = async () => {
  const lib: any = await MemberModel.findOne({ memberType: MemberType.LIBRARY }).select("+telegramChatId").lean().exec();
  return lib?.telegramChatId ? String(lib.telegramChatId) : null;
};
const memberChat = async (memberId: unknown): Promise<{ chatId: string; lang: TgLang } | null> => {
  if (!memberId) return null;
  const m: any = await MemberModel.findById(memberId).select("+telegramChatId +telegramLang").lean().exec();
  return m?.telegramChatId ? { chatId: String(m.telegramChatId), lang: tgLang(m.telegramLang) } : null;
};
const orderNo = (id: unknown) => `#${String(id).slice(-6).toUpperCase()}`;
const money = (n: unknown) => {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return `$${Number.isInteger(v) ? v : v.toFixed(2)}`;
};
const TOPIC: Record<string, string> = { ORDER: "Buyurtma", BOOK: "Kitob haqida", DELIVERY: "Yetkazish", ACCOUNT: "Hisob", OTHER: "Boshqa" };

const events = {
  /** Library: a new order, with confirm / cancel buttons */
  async orderCreated(order: any) {
    const chatId = await libraryChat();
    if (!chatId) return;
    const items: any[] = await OrderItemModel.find({ orderId: order._id }).lean().exec();
    const books: any[] = await ProductModel.find({ _id: { $in: items.map((i) => i.productId) } }, { productName: 1 }).lean().exec();
    const names = new Map(books.map((b) => [String(b._id), b.productName]));
    const lines = items.map((i) => `• ${escapeHtml(names.get(String(i.productId)) ?? "?")} × ${i.itemQuantity}`).join("\n");
    const text =
      `🆕 <b>Yangi buyurtma ${orderNo(order._id)}</b>\n💵 ${money(order.orderTotal)}\n\n${lines}` +
      (order.orderPhone ? `\n\n📞 ${escapeHtml(order.orderPhone)}` : "") +
      (order.orderAddress ? `\n📍 ${escapeHtml(order.orderAddress)}` : "") +
      (order.orderNote ? `\n📝 ${escapeHtml(order.orderNote)}` : "");
    await send({
      chatId,
      text,
      buttons: [
        [{ text: "✅ Tasdiqlash", data: `ord:${order._id}:PROCESS` }, { text: "❌ Bekor qilish", data: `ord:${order._id}:DELETE` }],
        [{ text: "Admin panelda ochish", url: `${publicUrl()}/admin/order/all?status=PAUSE` }],
      ],
    });
  },

  /** Reader: the library moved the order; library: the reader received / cancelled it */
  async orderStatus(order: any, by: "LIBRARY" | "READER") {
    if (by === "LIBRARY") {
      const reader = await memberChat(order.memberId);
      if (!reader) return;
      await send({
        chatId: reader.chatId,
        text: t("orderStatus", reader.lang, { no: orderNo(order._id), status: STATUS[order.orderStatus]?.[reader.lang] ?? order.orderStatus }),
        buttons: [[{ text: t("openOrders", reader.lang), url: `${publicUrl()}/orders` }]],
      });
    } else {
      const chatId = await libraryChat();
      if (!chatId) return;
      await send({ chatId, text: `📦 Buyurtma ${orderNo(order._id)}: kitobxon — <b>${escapeHtml(STATUS[order.orderStatus]?.uz ?? order.orderStatus)}</b>` });
    }
  },

  /** Library: a new question */
  async inquiryCreated(inquiry: any) {
    const chatId = await libraryChat();
    if (!chatId) return;
    const first = inquiry.inquiryMessages?.[0]?.messageText ?? "";
    await send({
      chatId,
      text: `✉️ <b>Yangi murojaat: ${escapeHtml(inquiry.inquiryName)}</b>\n${escapeHtml(TOPIC[inquiry.inquiryTopic] ?? "")}\n\n«${escapeHtml(String(first).slice(0, 600))}»`,
      buttons: [[{ text: "Javob berish", url: `${publicUrl()}/admin/inquiry/${inquiry._id}` }]],
    });
  },

  /** A message in a conversation: to the library (reader wrote) or to the reader (library answered) */
  async inquiryMessage(inquiry: any, memberId?: unknown) {
    const last = inquiry.inquiryMessages?.[inquiry.inquiryMessages.length - 1];
    if (!last) return;
    if (last.messageFrom === "READER") {
      const chatId = await libraryChat();
      if (!chatId) return;
      await send({
        chatId,
        text: `💬 <b>${escapeHtml(inquiry.inquiryName)}</b> yozdi:\n«${escapeHtml(String(last.messageText).slice(0, 600))}»`,
        buttons: [[{ text: "Javob berish", url: `${publicUrl()}/admin/inquiry/${inquiry._id}` }]],
      });
    } else {
      const reader = await memberChat(memberId);
      if (!reader) return;
      await send({
        chatId: reader.chatId,
        text: `${t("reply", reader.lang)}\n«${escapeHtml(String(last.messageText).slice(0, 1500))}»`,
        buttons: [[{ text: t("openReply", reader.lang), url: `${publicUrl()}/reception/${inquiry._id}` }]],
      });
    }
  },
};

type Events = typeof events;
/** Fire-and-forget, like realtime.*: never delays or breaks the HTTP response */
export const telegram = Object.fromEntries(
  Object.entries(events).map(([name, fn]) => [
    name,
    (...args: unknown[]) => {
      if (!telegramEnabled()) return;
      (fn as (...a: unknown[]) => Promise<void>)(...args).catch((err) => console.warn(`[telegram] ${name} failed:`, err?.message || err));
    },
  ])
) as { [K in keyof Events]: (...args: Parameters<Events[K]>) => void };
