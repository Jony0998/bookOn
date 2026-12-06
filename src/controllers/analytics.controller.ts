import { Response } from "express";
import { T } from "../libs/types/common";
import { AdminRequest } from "../libs/types/member";
import { alertScript } from "../libs/utils/alert";
import analyticsService, { parseRange, tashkentDateTime } from "../models/Analytics.service";

const analyticsController: T = {};

const STATUS: Record<string, string> = { PAUSE: "Kutilmoqda", PROCESS: "Yoʻlda", FINISH: "Yetkazildi", DELETE: "Bekor qilingan" };

/** Page: KPIs, charts and tables for the chosen period */
analyticsController.page = async (req: AdminRequest, res: Response) => {
  try {
    const range = parseRange(req.query as Record<string, unknown>);
    const data = await analyticsService.summary(range);
    res.render("analytics", { admin: req.session.member, active: "analytics", data });
  } catch (err) {
    console.log("Error analytics page:", err);
    res.status(500).send(alertScript("Analitikani yuklab boʻlmadi.", "/admin"));
  }
};

/** The same numbers as JSON (for tests and integrations) */
analyticsController.data = async (req: AdminRequest, res: Response) => {
  try {
    res.json(await analyticsService.summary(parseRange(req.query as Record<string, unknown>)));
  } catch {
    res.status(500).json({ message: "Something went wrong!" });
  }
};

/**
 * One cell: quoted, quotes doubled, and a leading = + - @ (or tab / CR)
 * neutralised so a spreadsheet never runs text a reader typed as a formula.
 */
export const csvCell = (value: unknown) => {
  let s = value == null ? "" : String(value);
  // plain numbers and phone numbers ("+998 90 123-45-67") can't be formulas: keep them as typed
  const numeric = /^[+-]?[\d\s().-]+$/.test(s);
  if (!numeric && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return `"${s.replace(/"/g, '""')}"`;
};

/** Orders of the period as CSV (Excel-friendly: UTF-8 BOM, ";" separator) */
analyticsController.exportCsv = async (req: AdminRequest, res: Response) => {
  try {
    const range = parseRange(req.query as Record<string, unknown>);
    const rows = await analyticsService.ordersForExport(range);
    const header = ["Sana (Toshkent)", "Buyurtma", "Holat", "Kitoblar (dona)", "Summa ($)", "Yetkazish ($)", "Kitobxon", "Telefon", "Manzil"];
    const lines = rows.map((o: any) =>
      [
        tashkentDateTime(new Date(o.createdAt)),
        `#${String(o._id).slice(-6).toUpperCase()}`,
        STATUS[o.orderStatus] ?? o.orderStatus,
        o.copies ?? 0,
        Number(o.orderTotal ?? 0).toFixed(2),
        Number(o.orderDelivery ?? 0).toFixed(2),
        o.reader ?? "",
        o.orderPhone ?? "",
        o.orderAddress ?? "",
      ].map(csvCell).join(";")
    );
    const body = "﻿" + [header.map(csvCell).join(";"), ...lines].join("\r\n") + "\r\n";
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="bookon-buyurtmalar-${range.fromStr}_${range.toStr}.csv"`);
    res.setHeader("Cache-Control", "no-store");
    res.send(body);
  } catch (err) {
    console.log("Error analytics export:", err);
    res.status(500).send(alertScript("Eksport qilib boʻlmadi.", "/admin/analytics"));
  }
};

export default analyticsController;
