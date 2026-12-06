/**
 * End-to-end test of the admin analytics: exact KPIs, deltas against the
 * previous period, Tashkent day boundaries, top books, genres, statuses, the
 * page itself and the CSV export (BOM, ";" and formula-injection escaping).
 * Uses its own orders in March 2001, where no other data lives.
 * Only runs against a "*_test" database; removes what it creates.
 *
 * Usage: MONGO_URL=<...>/BookOn_test node scripts/e2e/analytics.e2e.js
 */
const path = require("path");
const bcrypt = require("bcrypt");
const { startServer, check, summary, requireTestDb } = require("./harness");

const ROOT = path.join(__dirname, "..", "..");
const PUBLISHER = "E2E Analytics Press";
require("ts-node").register({ transpileOnly: true, compilerOptions: { module: "commonjs" } });
/** a Tashkent wall-clock time as a UTC Date (UTC+5) */
const tk = (s) => new Date(Date.parse(`${s}:00Z`) - 5 * 3600 * 1000);

(async () => {
  const db = await requireTestDb();
  const members = db.collection("members");
  const products = db.collection("products");
  const orders = db.collection("orders");
  const orderItems = db.collection("orderItems");
  const stamp = Date.now().toString(36);
  const library = await members.findOne({ memberType: "LIBRARY" });
  await members.updateOne({ _id: library._id }, { $set: { memberPassword: await bcrypt.hash("an-admin-1", 10) } });

  // leftovers of an interrupted run in our private year
  const old = await orders.find({ createdAt: { $gte: new Date("2001-01-01"), $lt: new Date("2002-01-01") } }, { projection: { _id: 1 } }).toArray();
  await orderItems.deleteMany({ orderId: { $in: old.map((o) => o._id) } });
  await orders.deleteMany({ _id: { $in: old.map((o) => o._id) } });
  await members.deleteMany({ memberNick: /^an_/, createdAt: { $lt: new Date("2002-01-01") } });
  await products.deleteMany({ productPublisher: PUBLISHER });

  const base = { productStatus: "PROCESS", productLeftCount: 9, productLanguage: "UZ", productShelves: [], productImages: [], productViews: 0, productLikes: 0, productPublisher: PUBLISHER };
  const bookIns = await products.insertMany([
    { ...base, productCollection: "FICTION", productName: `Analitika A ${stamp}`, productAuthor: "Author A", productPrice: 10 },
    { ...base, productCollection: "HISTORY", productName: `Analitika B ${stamp}`, productAuthor: "Author B", productPrice: 20 },
  ]);
  const [A, B] = Object.values(bookIns.insertedIds);
  const memIns = await members.insertMany([
    { memberType: "USER", memberStatus: "ACTIVE", memberNick: `an_${stamp}_1`, memberPassword: "x", memberPoints: 0, createdAt: tk("2001-03-01T12:00"), updatedAt: new Date() },
    { memberType: "USER", memberStatus: "ACTIVE", memberNick: `an_${stamp}_2`, memberPassword: "x", memberPoints: 0, createdAt: tk("2001-03-06T12:00"), updatedAt: new Date() },
  ]);
  const [M1] = Object.values(memIns.insertedIds);

  const order = async (at, status, total, delivery, items, extra = {}) => {
    const o = await orders.insertOne({ memberId: M1, orderStatus: status, orderTotal: total, orderDelivery: delivery, createdAt: tk(at), updatedAt: tk(at), ...extra });
    await orderItems.insertMany(items.map(([productId, qty, price]) => ({ orderId: o.insertedId, productId, itemQuantity: qty, itemPrice: price, createdAt: tk(at), updatedAt: tk(at) })));
    return o.insertedId;
  };
  await order("2001-03-02T10:00", "FINISH", 15, 5, [[A, 1, 10]], { orderPhone: "+998901112233", orderAddress: "Toshkent, Chilonzor" });
  await order("2001-03-02T23:30", "PROCESS", 40, 0, [[B, 2, 20]]); // still 2 March in Tashkent (18:30 UTC)
  await order("2001-03-03T00:30", "DELETE", 15, 5, [[A, 1, 10]]); // 3 March in Tashkent (19:30 UTC on the 2nd)
  await order("2001-03-05T09:00", "PAUSE", 30, 0, [[A, 3, 10]], { orderAddress: '=HYPERLINK("http://evil.example","bosing")' });
  await order("2001-02-25T12:00", "FINISH", 50, 0, [[B, 1, 20]]); // previous period

  const server = await startServer(ROOT, 3022);
  const { api } = server;
  const login = await fetch(`${api}/admin/login`, { method: "POST", redirect: "manual", headers: { "Content-Type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ memberNick: library.memberNick, memberPassword: "an-admin-1" }) });
  const admin = (login.headers.get("set-cookie") || "").split(";")[0];
  const get = (url, auth = true) => fetch(api + url, { headers: auth ? { Cookie: admin } : {} });

  try {
    let res = await get("/admin/analytics/data?from=2001-03-01&to=2001-03-07", false);
    check("analytics needs the library login", res.status === 401);
    res = await get("/admin/analytics/data?from=2001-03-01&to=2001-03-07");
    const d = await res.json();
    const k = d.kpis;
    check("range: 7 Tashkent days", d.range.from === "2001-03-01" && d.range.to === "2001-03-07" && d.range.days === 7 && d.range.preset === null);
    check("revenue = confirmed + delivered only ($55)", k.revenue.value === 55, JSON.stringify(k.revenue));
    check("revenue change vs previous 7 days (+10%)", k.revenue.change === 10);
    check("orders placed = 4 (cancelled included), +300%", k.placed.value === 4 && k.placed.change === 300, JSON.stringify(k.placed));
    check("average order = $27.5", k.averageOrder.value === 27.5);
    check("cancel rate 25% (previous 0%)", k.cancelRate.value === 25 && k.cancelRate.previous === 0, JSON.stringify(k.cancelRate));
    check("new readers 2, no previous -> no %", k.newReaders.value === 2 && k.newReaders.change === null);
    const day = (s) => d.daily.find((x) => x.day === s);
    check("one point per day, zeros filled", d.daily.length === 7 && day("2001-03-01").placed === 0 && day("2001-03-04").revenue === 0);
    check("23:30 counts for that day, 00:30 for the next (Tashkent)", day("2001-03-02").placed === 2 && day("2001-03-02").revenue === 55 && day("2001-03-03").placed === 1 && day("2001-03-03").revenue === 0, JSON.stringify(d.daily));
    check("top books by revenue: B ($40, 2) then A ($10, 1)", d.topBooks.length === 2 && d.topBooks[0].name.startsWith("Analitika B") && d.topBooks[0].revenue === 40 && d.topBooks[0].copies === 2 && d.topBooks[1].revenue === 10, JSON.stringify(d.topBooks));
    check("pending / cancelled orders sell no books", !d.topBooks.some((b) => b.copies > 2));
    check("genres: HISTORY $40, FICTION $10", JSON.stringify(d.genres.map((g) => [g.genre, g.revenue])) === '[["HISTORY",40],["FICTION",10]]');
    check("statuses with counts and totals", JSON.stringify(d.statuses) === JSON.stringify([{ status: "PAUSE", count: 1, total: 30 }, { status: "PROCESS", count: 1, total: 40 }, { status: "FINISH", count: 1, total: 15 }, { status: "DELETE", count: 1, total: 15 }]));

    res = await get("/admin/analytics/data?from=2001-03-07&to=2001-03-01");
    check("reversed dates are swapped", (await res.json()).range.from === "2001-03-01");
    res = await get("/admin/analytics/data?from=1999-01-01&to=2001-03-07");
    check("ranges are capped at 366 days", (await res.json()).range.days === 366);
    res = await get("/admin/analytics/data?days=90");
    let r = (await res.json()).range;
    check("presets: 90 days ending today", r.preset === 90 && r.days === 90);
    res = await get("/admin/analytics/data?days=1234");
    check("unknown preset falls back to 30 days", (await res.json()).range.preset === 30);

    // ---- page
    res = await get("/admin/analytics?from=2001-03-01&to=2001-03-07");
    const html = await res.text();
    check("page: hero revenue, KPIs, charts, table views", res.status === 200 && html.includes("$55") && html.includes("Oʻrtacha chek") && html.includes('id="chart-revenue"') && html.includes('id="chart-books"') && html.includes("Jadval koʻrinishi"));
    check("page: deltas in words, not colour only", html.includes("+10% oldingi davrga nisbatan") && html.includes("Oldingi davrda maʼlumot yoʻq"));
    check("page: status list with names and shares", html.includes("Tasdiq kutmoqda") && html.includes("25%"));
    check("page: data embedded safely (no raw </script>)", !/"name":"[^"]*<\/script>/.test(html) && html.includes('id="analytics-data"'));
    check("sidebar has 'Analitika' (active)", /href="\/admin\/analytics" class="is-active"/.test(html));
    res = await get("/admin/analytics?from=2001-04-01&to=2001-04-03");
    const empty = await res.text();
    check("empty period: friendly empty states", empty.includes("Bu davrda tasdiqlangan buyurtma yoʻq") && empty.includes("Bu davrda sotilgan kitob yoʻq"));

    // ---- CSV
    res = await get("/admin/analytics/export.csv?from=2001-03-01&to=2001-03-07");
    const bytes = Buffer.from(await res.arrayBuffer()); // .text() would drop the BOM
    const csv = bytes.toString("utf8");
    const lines = csv.replace(/^﻿/, "").trim().split("\r\n");
    check("CSV: attachment, UTF-8", res.headers.get("content-type").includes("text/csv") && /attachment; filename="bookon-buyurtmalar-2001-03-01_2001-03-07\.csv"/.test(res.headers.get("content-disposition")));
    check("CSV: BOM for Excel, ';' separated, header + 4 orders", bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf && lines.length === 5 && lines[0].split(";").length === 9, String(lines.length));
    check("CSV: newest first, Tashkent time, status words", lines[1].startsWith('"2001-03-05 09:00"') && lines[1].includes('"Kutilmoqda"') && lines.at(-1).includes('"Yetkazildi"'));
    check("CSV: formulas neutralised, quotes doubled", lines[1].includes(`"'=HYPERLINK(""http://evil.example"",""bosing"")"`), lines[1]);
    check("CSV: reader nick and phone (a phone's + is not treated as a formula)", lines.at(-1).includes(`"an_${stamp}_1"`) && lines.at(-1).includes('"+998901112233"'), lines.at(-1));
    const { csvCell } = require(path.join(ROOT, "src", "controllers", "analytics.controller.ts"));
    check("csvCell: =, +, -, @ formulas neutralised; numbers kept", csvCell("=1+1") === `"'=1+1"` && csvCell("+cmd|' /C calc'!A0") === `"'+cmd|' /C calc'!A0"` && csvCell("-2+3") === `"'-2+3"` && csvCell("-15") === '"-15"' && csvCell("@SUM(A1)") === `"'@SUM(A1)"` && csvCell("+998 90 123-45-67") === '"+998 90 123-45-67"');
    res = await get("/admin/analytics/export.csv?from=2001-03-01&to=2001-03-07", false);
    check("CSV needs the library login", res.status === 401);
  } catch (err) {
    check("unexpected error", false, err.stack || String(err));
  } finally {
    const mine = await orders.find({ createdAt: { $gte: new Date("2001-01-01"), $lt: new Date("2002-01-01") } }, { projection: { _id: 1 } }).toArray();
    await orderItems.deleteMany({ orderId: { $in: mine.map((o) => o._id) } });
    await orders.deleteMany({ _id: { $in: mine.map((o) => o._id) } });
    await members.deleteMany({ memberNick: { $regex: `^an_${stamp}_` } });
    await products.deleteMany({ productPublisher: PUBLISHER });
    await members.updateOne({ _id: library._id }, { $set: { memberPassword: library.memberPassword } });
    await server.stop();
  }
  process.exit(summary());
})();
