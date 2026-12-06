import OrderModel from "../schema/Order.model";
import MemberModel from "../schema/Member.model";
import { OrderStatus } from "../libs/types/enums/order.enum";
import { MemberType } from "../libs/types/enums/member.enum";

/**
 * Sales analytics for the admin panel. All days are Tashkent days (UTC+5, no
 * DST). Revenue counts confirmed and delivered orders only (PROCESS, FINISH);
 * "placed" counts every order, cancelled ones included.
 */
export const TZ = "Asia/Tashkent";
const OFFSET_MS = 5 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;
const MAX_DAYS = 366;
const SOLD = [OrderStatus.PROCESS, OrderStatus.FINISH];

export interface Range {
  from: Date; // inclusive, start of a Tashkent day
  to: Date; // exclusive, start of the day after the last one
  fromStr: string;
  toStr: string;
  days: number;
  preset: number | null;
}

const dayStr = (utcMs: number) => new Date(utcMs + OFFSET_MS).toISOString().slice(0, 10);
const dayStart = (str: string) => Date.parse(`${str}T00:00:00Z`) - OFFSET_MS;
const isDay = (v: unknown): v is string => typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(`${v}T00:00:00Z`));

/** ?days=7|30|90|365, or ?from=YYYY-MM-DD&to=YYYY-MM-DD (inclusive, at most a year) */
export const parseRange = (query: Record<string, unknown>, now = Date.now()): Range => {
  if (isDay(query.from) && isDay(query.to)) {
    let from = dayStart(query.from);
    let to = dayStart(query.to) + DAY_MS;
    if (to <= from) [from, to] = [to - DAY_MS, from + DAY_MS];
    if (to - from > MAX_DAYS * DAY_MS) from = to - MAX_DAYS * DAY_MS;
    return { from: new Date(from), to: new Date(to), fromStr: dayStr(from), toStr: dayStr(to - DAY_MS), days: Math.round((to - from) / DAY_MS), preset: null };
  }
  const days = [7, 30, 90, 365].includes(Number(query.days)) ? Number(query.days) : 30;
  const to = dayStart(dayStr(now)) + DAY_MS;
  const from = to - days * DAY_MS;
  return { from: new Date(from), to: new Date(to), fromStr: dayStr(from), toStr: dayStr(to - DAY_MS), days, preset: days };
};

const round2 = (n: number) => Math.round(n * 100) / 100;
const change = (now: number, before: number) => (before > 0 ? round2(((now - before) / before) * 100) : null);

class AnalyticsService {
  private async totals(from: Date, to: Date) {
    const [row] = await OrderModel.aggregate([
      { $match: { createdAt: { $gte: from, $lt: to } } },
      {
        $group: {
          _id: null,
          placed: { $sum: 1 },
          sold: { $sum: { $cond: [{ $in: ["$orderStatus", SOLD] }, 1, 0] } },
          cancelled: { $sum: { $cond: [{ $eq: ["$orderStatus", OrderStatus.DELETE] }, 1, 0] } },
          revenue: { $sum: { $cond: [{ $in: ["$orderStatus", SOLD] }, "$orderTotal", 0] } },
        },
      },
    ]).exec();
    const readers = await MemberModel.countDocuments({ memberType: MemberType.USER, createdAt: { $gte: from, $lt: to } }).exec();
    return { placed: row?.placed ?? 0, sold: row?.sold ?? 0, cancelled: row?.cancelled ?? 0, revenue: round2(row?.revenue ?? 0), readers };
  }

  /** Everything the analytics page shows for one period */
  public async summary(range: Range) {
    const len = range.to.getTime() - range.from.getTime();
    const [now, before, byDay, byStatus, books] = await Promise.all([
      this.totals(range.from, range.to),
      this.totals(new Date(range.from.getTime() - len), range.from),
      OrderModel.aggregate([
        { $match: { createdAt: { $gte: range.from, $lt: range.to } } },
        {
          $group: {
            _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: TZ } },
            placed: { $sum: 1 },
            revenue: { $sum: { $cond: [{ $in: ["$orderStatus", SOLD] }, "$orderTotal", 0] } },
          },
        },
      ]).exec(),
      OrderModel.aggregate([
        { $match: { createdAt: { $gte: range.from, $lt: range.to } } },
        { $group: { _id: "$orderStatus", count: { $sum: 1 }, total: { $sum: "$orderTotal" } } },
      ]).exec(),
      // books sold (confirmed / delivered orders), with their genre
      OrderModel.aggregate([
        { $match: { createdAt: { $gte: range.from, $lt: range.to }, orderStatus: { $in: SOLD } } },
        { $lookup: { from: "orderItems", localField: "_id", foreignField: "orderId", as: "items" } },
        { $unwind: "$items" },
        { $group: { _id: "$items.productId", copies: { $sum: "$items.itemQuantity" }, revenue: { $sum: { $multiply: ["$items.itemQuantity", "$items.itemPrice"] } } } },
        { $lookup: { from: "products", localField: "_id", foreignField: "_id", as: "book" } },
        { $unwind: { path: "$book", preserveNullAndEmptyArrays: true } },
        { $project: { _id: 1, copies: 1, revenue: 1, name: "$book.productName", author: "$book.productAuthor", collection: "$book.productCollection" } },
      ]).exec(),
    ]);

    // one point per day, zero where nothing happened
    const map = new Map(byDay.map((d: any) => [d._id, d]));
    const daily: { day: string; placed: number; revenue: number }[] = [];
    for (let t = range.from.getTime(); t < range.to.getTime(); t += DAY_MS) {
      const key = dayStr(t);
      const d: any = map.get(key);
      daily.push({ day: key, placed: d?.placed ?? 0, revenue: round2(d?.revenue ?? 0) });
    }

    const topBooks = [...books]
      .sort((a: any, b: any) => b.revenue - a.revenue || b.copies - a.copies)
      .slice(0, 10)
      .map((b: any) => ({ id: String(b._id), name: b.name ?? "(oʻchirilgan kitob)", author: b.author && b.author !== "Unknown" ? b.author : "", copies: b.copies, revenue: round2(b.revenue) }));

    const genreMap = new Map<string, { copies: number; revenue: number }>();
    for (const b of books as any[]) {
      const key = b.collection || "OTHER";
      const g = genreMap.get(key) ?? { copies: 0, revenue: 0 };
      g.copies += b.copies;
      g.revenue += b.revenue;
      genreMap.set(key, g);
    }
    const genres = [...genreMap.entries()].map(([genre, g]) => ({ genre, copies: g.copies, revenue: round2(g.revenue) })).sort((a, b) => b.revenue - a.revenue);

    const statuses = [OrderStatus.PAUSE, OrderStatus.PROCESS, OrderStatus.FINISH, OrderStatus.DELETE].map((s) => {
      const row: any = byStatus.find((x: any) => x._id === s);
      return { status: s, count: row?.count ?? 0, total: round2(row?.total ?? 0) };
    });

    return {
      range: { from: range.fromStr, to: range.toStr, days: range.days, preset: range.preset },
      kpis: {
        revenue: { value: now.revenue, change: change(now.revenue, before.revenue) },
        placed: { value: now.placed, change: change(now.placed, before.placed) },
        averageOrder: { value: now.sold ? round2(now.revenue / now.sold) : 0, change: change(now.sold ? now.revenue / now.sold : 0, before.sold ? before.revenue / before.sold : 0) },
        cancelRate: { value: now.placed ? round2((now.cancelled / now.placed) * 100) : 0, previous: before.placed ? round2((before.cancelled / before.placed) * 100) : null },
        newReaders: { value: now.readers, change: change(now.readers, before.readers) },
      },
      daily,
      topBooks,
      genres,
      statuses,
    };
  }

  /** Orders of the period for the CSV export (newest first) */
  public async ordersForExport(range: Range) {
    return OrderModel.aggregate([
      { $match: { createdAt: { $gte: range.from, $lt: range.to } } },
      { $sort: { createdAt: -1 } },
      { $lookup: { from: "orderItems", localField: "_id", foreignField: "orderId", as: "items" } },
      { $lookup: { from: "members", localField: "memberId", foreignField: "_id", as: "member", pipeline: [{ $project: { memberNick: 1 } }] } },
      {
        $project: {
          createdAt: 1, orderStatus: 1, orderTotal: 1, orderDelivery: 1, orderPhone: 1, orderAddress: 1,
          copies: { $sum: "$items.itemQuantity" },
          reader: { $first: "$member.memberNick" },
        },
      },
    ]).exec();
  }
}

export default new AnalyticsService();

/** Day + time in Tashkent for the export */
export const tashkentDateTime = (d: Date) => new Date(d.getTime() + OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");
