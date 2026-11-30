import mongoose from "mongoose";
import ProductModel from "../schema/Product.model";
import MemberModel from "../schema/Member.model";
import OrderModel from "../schema/Order.model";
import StockAlertModel from "../schema/StockAlert.model";
import CartModel from "../schema/Cart.model";
import { ProductStatus } from "../libs/types/enums/product.enum";
import { MemberStatus } from "../libs/types/enums/member.enum";
import Errors, { HttpCode, Message } from "../libs/types/Errors";
import { normalizeEmail } from "../libs/utils/member-input";
import { MailLang, publicUrl, sendAuthMail, toMailLang } from "../libs/utils/mailer";
import { enqueueStockBack, scheduleCartReminder } from "../queue";

const isId = (v: unknown): v is string => typeof v === "string" && /^[0-9a-f]{24}$/i.test(v);
const oid = (v: string) => new mongoose.Types.ObjectId(v);
const MAX_CART_LINES = 50;

/** On sale and in stock */
export const available = (p: { productStatus?: string; productLeftCount?: number } | null | undefined) =>
  !!p && p.productStatus === ProductStatus.PROCESS && (p.productLeftCount ?? 0) > 0;

/**
 * Reader notifications that run in the background: "back in stock" alerts and
 * the abandoned-cart reminder. The worker calls the *Job methods.
 */
class NotifyService {
  /*********************** back in stock ***************************/

  /** "Tell me when it's back" for a sold-out book */
  public async subscribe(productId: unknown, member: { _id: any; memberNick?: string } | null, body: any) {
    if (!isId(productId)) throw new Errors(HttpCode.NOT_FOUND, Message.NO_DATA_FOUND);
    const book = await ProductModel.findById(productId, { productStatus: 1, productLeftCount: 1 }).lean().exec();
    if (!book || book.productStatus !== ProductStatus.PROCESS) throw new Errors(HttpCode.NOT_FOUND, Message.NO_DATA_FOUND);
    if (available(book)) throw new Errors(HttpCode.BAD_REQUEST, Message.INVALID_INPUT); // it is in stock now

    let email: string;
    let name: string | undefined;
    if (body?.email) email = normalizeEmail(body.email);
    else if (member) {
      const m = await MemberModel.findById(member._id, { memberEmail: 1, memberNick: 1 }).lean().exec();
      if (!m?.memberEmail) throw new Errors(HttpCode.BAD_REQUEST, Message.INVALID_EMAIL);
      email = m.memberEmail;
      name = m.memberNick;
    } else throw new Errors(HttpCode.BAD_REQUEST, Message.INVALID_EMAIL);

    await StockAlertModel.updateOne(
      { productId: oid(productId), email },
      { $set: { notifiedAt: null, lang: toMailLang(body?.lang), ...(member ? { memberId: member._id, name: name ?? member.memberNick } : {}) } },
      { upsert: true }
    ).exec();
    return { subscribed: true, email };
  }

  /** Called wherever stock or status changes: queue the alerts when a book came back */
  public stockChanged(productId: unknown, before: any, after: any) {
    if (!available(before) && available(after)) {
      const id = String(productId);
      enqueueStockBack(id).then((queued) => {
        if (!queued) this.stockBackJob(id).catch((err) => console.warn("[notify] stock alerts failed:", err?.message || err));
      });
    }
  }

  /** Worker: email everyone waiting for this book (each email is its own mail job) */
  public async stockBackJob(productId: string) {
    const book = await ProductModel.findById(productId, { productName: 1, productAuthor: 1, productStatus: 1, productLeftCount: 1 }).lean().exec();
    if (!available(book)) return { sent: 0, skipped: "not available" };
    const waiting = await StockAlertModel.find({ productId: oid(productId), notifiedAt: null }).limit(500).lean().exec();
    const link = `${publicUrl()}/products/${productId}`;
    const title = `${book!.productName}${book!.productAuthor && book!.productAuthor !== "Unknown" ? ` — ${book!.productAuthor}` : ""}`;
    let sent = 0;
    for (const alert of waiting) {
      // mark first: a retried job never emails the same reader twice
      const claimed = await StockAlertModel.updateOne({ _id: alert._id, notifiedAt: null }, { $set: { notifiedAt: new Date() } }).exec();
      if (!claimed.modifiedCount) continue;
      await sendAuthMail("back", alert.email, alert.name || alert.email.split("@")[0], link, toMailLang(alert.lang), title);
      sent++;
    }
    return { sent };
  }

  /*********************** abandoned cart ***************************/

  /** The browser's cart for a signed-in reader; restarts the reminder countdown */
  public async saveCart(memberId: string, body: any) {
    const raw = Array.isArray(body?.items) ? body.items.slice(0, MAX_CART_LINES) : null;
    if (!raw) throw new Errors(HttpCode.BAD_REQUEST, Message.INVALID_INPUT);
    const merged = new Map<string, number>();
    for (const item of raw) {
      if (!isId(item?.productId)) continue;
      const qty = Math.min(Math.max(Math.floor(Number(item.quantity) || 0), 0), 99);
      if (qty > 0) merged.set(item.productId, Math.min((merged.get(item.productId) ?? 0) + qty, 99));
    }
    const items = [...merged].map(([productId, quantity]) => ({ productId: oid(productId), quantity }));
    if (!items.length) {
      await CartModel.deleteOne({ _id: memberId }).exec();
    } else {
      await CartModel.updateOne({ _id: memberId }, { $set: { items, lang: toMailLang(body?.lang), remindedAt: null } }, { upsert: true }).exec();
    }
    await scheduleCartReminder(memberId, items.length > 0);
    return { items: items.length };
  }

  /** An order was placed: the cart is done, no reminder */
  public async clearCart(memberId: string) {
    await CartModel.deleteOne({ _id: memberId }).exec();
    await scheduleCartReminder(memberId, false);
  }

  /** Worker: send the single reminder if the cart is still waiting */
  public async cartRemindJob(memberId: string, now = Date.now(), minAgeMs = 0): Promise<{ sent: boolean; reason?: string }> {
    if (!isId(memberId)) return { sent: false, reason: "bad id" };
    const cart = await CartModel.findById(memberId).lean().exec();
    if (!cart || !cart.items.length) return { sent: false, reason: "empty" };
    if (cart.remindedAt) return { sent: false, reason: "already reminded" };
    if (now - new Date(cart.updatedAt as Date).getTime() < minAgeMs) return { sent: false, reason: "changed recently" };

    const member = await MemberModel.findById(memberId, { memberEmail: 1, memberEmailVerified: 1, memberStatus: 1, memberNick: 1 }).lean().exec();
    if (!member?.memberEmail || !member.memberEmailVerified || member.memberStatus !== MemberStatus.ACTIVE) return { sent: false, reason: "no verified email" };
    const ordered = await OrderModel.exists({ memberId: oid(memberId), createdAt: { $gte: cart.updatedAt } }).exec();
    if (ordered) return { sent: false, reason: "ordered" };

    const books = await ProductModel.find({ _id: { $in: cart.items.map((i: any) => i.productId) }, productStatus: ProductStatus.PROCESS }, { productName: 1 }).lean().exec();
    if (!books.length) return { sent: false, reason: "books gone" };

    const claimed = await CartModel.updateOne({ _id: memberId, remindedAt: null }, { $set: { remindedAt: new Date() } }).exec();
    if (!claimed.modifiedCount) return { sent: false, reason: "already reminded" };
    const list = books.map((b: any) => `• ${b.productName}`).join("\n");
    await sendAuthMail("cart", member.memberEmail, member.memberNick, `${publicUrl()}/checkout`, toMailLang(cart.lang as MailLang), list);
    return { sent: true };
  }
}

export default new NotifyService();
