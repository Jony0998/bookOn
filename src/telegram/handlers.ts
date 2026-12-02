import { Bot, Context } from "grammy";
import MemberModel from "../schema/Member.model";
import OrderModel from "../schema/Order.model";
import { AuthTokenType } from "../schema/AuthToken.model";
import AuthTokenService from "../models/AuthToken.service";
import OrderService from "../models/Order.service";
import searchService from "../models/Search.service";
import { MemberStatus, MemberType } from "../libs/types/enums/member.enum";
import { OrderStatus } from "../libs/types/enums/order.enum";
import { normalizeQuery } from "../libs/search/text";
import { publicUrl } from "../libs/utils/mailer";
import { realtime } from "../realtime";
import { telegram } from ".";
import { STATUS, escapeHtml, t, tgLang } from "./texts";

const tokens = new AuthTokenService();
const orders = new OrderService();
const LIBRARY_ACTIONS = [OrderStatus.PROCESS, OrderStatus.DELETE];

const chatOf = (ctx: Context) => String(ctx.chat?.id ?? "");
const langOf = (ctx: Context) => tgLang(ctx.from?.language_code);
const html = { parse_mode: "HTML" as const, link_preview_options: { is_disabled: true } };
const orderNo = (id: unknown) => `#${String(id).slice(-6).toUpperCase()}`;
const money = (n: unknown) => {
  const v = Math.round((Number(n) || 0) * 100) / 100;
  return `$${Number.isInteger(v) ? v : v.toFixed(2)}`;
};

/** The account linked to this chat (if any) */
const linkedMember = (ctx: Context) =>
  MemberModel.findOne({ telegramChatId: chatOf(ctx), memberStatus: MemberStatus.ACTIVE }).select("+telegramLang").lean().exec() as Promise<any>;

export const registerHandlers = (bot: Bot) => {
  // Private chats only: the bot is not meant for groups
  bot.use(async (ctx, next) => {
    if (ctx.chat && ctx.chat.type !== "private") return;
    await next();
  });

  /** /start <code>: link this chat to the account that asked for the code on the site */
  bot.command("start", async (ctx) => {
    const lang = langOf(ctx);
    const code = ctx.match?.trim();
    if (!code) return void (await ctx.reply(t("welcome", lang)));
    let memberId: any;
    try {
      memberId = await tokens.consume(code, AuthTokenType.TELEGRAM_LINK);
    } catch {
      return void (await ctx.reply(t("badCode", lang)));
    }
    const chatId = chatOf(ctx);
    // one account per chat: a chat linked elsewhere moves to this account
    await MemberModel.updateMany({ telegramChatId: chatId, _id: { $ne: memberId } }, { $unset: { telegramChatId: 1, telegramLang: 1, telegramLinkedAt: 1 } }).exec();
    const member: any = await MemberModel.findOneAndUpdate(
      { _id: memberId, memberStatus: MemberStatus.ACTIVE },
      { $set: { telegramChatId: chatId, telegramLang: lang, telegramLinkedAt: new Date() } },
      { new: true }
    ).lean().exec();
    if (!member) return void (await ctx.reply(t("badCode", lang)));
    await ctx.reply(t(member.memberType === MemberType.LIBRARY ? "linkedLibrary" : "linked", lang, { nick: member.memberNick }));
  });

  bot.command("stop", async (ctx) => {
    const res = await MemberModel.updateOne({ telegramChatId: chatOf(ctx) }, { $unset: { telegramChatId: 1, telegramLang: 1, telegramLinkedAt: 1 } }).exec();
    await ctx.reply(t(res.modifiedCount ? "stopped" : "notLinked", langOf(ctx)));
  });

  bot.command("help", (ctx) => ctx.reply(t("help", langOf(ctx))));

  /** /orders: the reader's five latest orders */
  bot.command("orders", async (ctx) => {
    const member = await linkedMember(ctx);
    const lang = member?.telegramLang ? tgLang(member.telegramLang) : langOf(ctx);
    if (!member) return void (await ctx.reply(t("notLinked", lang)));
    const list: any[] = await OrderModel.find({ memberId: member._id }).sort({ createdAt: -1 }).limit(5).lean().exec();
    if (!list.length) return void (await ctx.reply(t("noOrders", lang)));
    const lines = list.map((o) => `${orderNo(o._id)} · ${money(o.orderTotal)} · <b>${escapeHtml(STATUS[o.orderStatus]?.[lang] ?? o.orderStatus)}</b>`);
    await ctx.reply(`${t("ordersTitle", lang)}\n\n${lines.join("\n")}`, html);
  });

  /** Any other text: search the catalog */
  bot.on("message:text", async (ctx) => {
    const lang = langOf(ctx);
    if (ctx.message.text.startsWith("/")) return void (await ctx.reply(t("help", lang)));
    const query = normalizeQuery(ctx.message.text);
    if (query.replace(/\s/g, "").length < 2) return void (await ctx.reply(t("searchShort", lang)));
    const { items } = await searchService.search({ query, order: "relevance", skip: 0, limit: 5 });
    if (!items.length) return void (await ctx.reply(t("searchNone", lang, { q: query })));
    const lines = items.map((b: any) => {
      const price = b.productDiscountPrice != null && b.productDiscountPrice < b.productPrice ? b.productDiscountPrice : b.productPrice;
      const author = b.productAuthor && b.productAuthor !== "Unknown" ? ` — ${escapeHtml(b.productAuthor)}` : "";
      return `📚 <a href="${publicUrl()}/products/${b._id}">${escapeHtml(b.productName)}</a>${author} · ${money(price)}`;
    });
    await ctx.reply(`${escapeHtml(t("searchTitle", lang, { q: query }))}\n\n${lines.join("\n")}`, html);
  });

  /** Confirm / cancel buttons on new-order messages: only the library's chat may press them */
  bot.callbackQuery(/^ord:([0-9a-f]{24}):([A-Z]+)$/, async (ctx) => {
    const [, orderId, status] = ctx.match as RegExpMatchArray;
    const library: any = await MemberModel.findOne({ memberType: MemberType.LIBRARY, telegramChatId: chatOf(ctx) }).lean().exec();
    if (!library || !LIBRARY_ACTIONS.includes(status as OrderStatus)) {
      return void (await ctx.answerCallbackQuery({ text: "Bu amal faqat kutubxona uchun.", show_alert: true }));
    }
    try {
      const order = await orders.updateOrderByLibrary(orderId, status);
      realtime.orderStatus(order, "LIBRARY");
      telegram.orderStatus(order, "LIBRARY");
      const label = status === OrderStatus.PROCESS ? "✅ Tasdiqlandi — yoʻlga chiqdi" : "❌ Bekor qilindi";
      await ctx.answerCallbackQuery({ text: label });
      const original = ctx.callbackQuery.message && "text" in ctx.callbackQuery.message ? ctx.callbackQuery.message.text ?? "" : "";
      await ctx.editMessageText(`${escapeHtml(original)}\n\n<b>${label}</b>`, { parse_mode: "HTML" }).catch(() => undefined);
    } catch (err: any) {
      const reason = /stock/i.test(err?.message) ? "Omborda yetarli nusxa yoʻq." : "Bu holatni oʻzgartirib boʻlmaydi (buyurtma allaqachon koʻrib chiqilgan boʻlishi mumkin).";
      await ctx.answerCallbackQuery({ text: reason, show_alert: true });
    }
  });

  bot.on("callback_query:data", (ctx) => ctx.answerCallbackQuery());
};
