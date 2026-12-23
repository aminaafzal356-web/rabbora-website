// Rabbora Living — Phase 5, Module 3: sales, profit and analytics reports.
//
// Pure tests always run. Database tests run only when RUN_DB_TESTS=1 AND
// ORDER_TRACKING_TEST_DB names a database whose name contains "test". The
// orders they create are moved to a private far-future date so the report
// windows contain only this file's rows. Everything is removed afterwards.

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;
const RUN = process.env.RUN_DB_TESTS === "1" && /test/i.test(REAL_DB);

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const reporting = require("../services/reportingService");
const orderService = require("../services/orderService");
const { _internals } = require("../controllers/reportsController");
const db = require("../config/db");
const fx = require("./helpers/order-fixtures");

const dbTest = (name, fn) => {
  if (!RUN) return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
  return test(name, fn);
};

// ---------- pure checks (no database) ----------

test("the cost snapshot migration is additive: adds one nullable column and indexes, never back-fills", () => {
  const sql = read("backend/database/reporting_cost_snapshot.sql");
  assert.match(sql, /ADD COLUMN IF NOT EXISTS unit_cost_pence INTEGER/);
  assert.match(sql, /CHECK \(unit_cost_pence IS NULL OR unit_cost_pence >= 0\)/);
  assert.doesNotMatch(sql, /UPDATE\s+order_items/i, "past orders must not get invented costs");
  assert.doesNotMatch(sql, /DROP TABLE|DROP COLUMN|DELETE FROM/i);
});

test("the cost snapshot rollback renames the column instead of dropping it", () => {
  const sql = read("backend/database/reporting_cost_snapshot_rollback.sql");
  assert.match(sql, /RENAME COLUMN unit_cost_pence TO unit_cost_pence_retired_/);
  assert.doesNotMatch(sql, /DROP COLUMN|DROP TABLE|DELETE FROM/i);
});

test("placing an order copies the recorded unit cost onto each line, and never estimates one", () => {
  const src = read("backend/services/orderService.js");
  assert.match(src, /unit_cost_pence\)\s*\n\s*VALUES/);
  assert.match(src, /\(SELECT last_unit_cost_pence FROM inventory_items WHERE id = \$12\)/);
});

test("customer order responses never include the recorded line cost", () => {
  // formatItem is the only shape customers see. It must list fields explicitly.
  const src = read("backend/services/orderService.js");
  const block = src.match(/function formatItem\(r\) \{[\s\S]*?\n\}/);
  assert.ok(block, "formatItem found");
  assert.doesNotMatch(block[0], /cost/i, "formatItem does not expose cost");
});

test("every reports route is behind requireAdmin", () => {
  const src = read("backend/routes/reports.js");
  assert.match(src, /router\.use\(requireAdmin\)/);
  for (const p of ["/summary", "/trend", "/products", "/best-sellers", "/categories", "/payments",
                   "/delivery", "/inventory-valuation", "/supplier-costs", "/export"]) {
    assert.match(src, new RegExp(`router\\.get\\("${p}"`), `${p} is routed`);
  }
});

test("the server mounts the reports API", () => {
  assert.match(read("backend/server.js"), /app\.use\("\/api\/reports", reportsRoutes\)/);
});

test("the methodology states the rules the brief asks for (gross vs net, incomplete costs, no invented figures)", () => {
  const text = reporting.METHODOLOGY.join(" ");
  assert.match(text, /Net profit is not reported/);
  assert.match(text, /counted as incomplete, not estimated/);
  assert.match(text, /VAT-inclusive/);
  assert.match(text, /Refunded orders/);
});

test("date ranges must be real dates, in order, and at most 400 days", () => {
  const { parseRange } = _internals;
  assert.deepEqual(parseRange({ from: "2026-01-01", to: "2026-01-31" }), { from: "2026-01-01", to: "2026-01-31" });
  assert.throws(() => parseRange({ from: "2026-02-30", to: "2026-03-01" }), /real date/);
  assert.throws(() => parseRange({ from: "2026-03-01", to: "2026-01-01" }), /on or after/);
  assert.throws(() => parseRange({ from: "2024-01-01", to: "2026-01-01" }), /400 days/);
  assert.throws(() => parseRange({ from: "yesterday", to: "2026-01-01" }), /real date/);
});

test("category and period inputs are whitelisted", () => {
  const { parseCategory, parsePeriod } = _internals;
  assert.equal(parseCategory({}), null);
  assert.equal(parseCategory({ categoryId: "4" }), 4);
  assert.throws(() => parseCategory({ categoryId: "4; DROP TABLE orders" }), /valid category/);
  assert.throws(() => parsePeriod({ period: "hour" }), /day, week, month or year/);
  assert.equal(parsePeriod({ period: "week" }), "week");
});

test("CSV export neutralises spreadsheet formulas and quotes cells that need it", () => {
  const { csvCell, toCsv } = _internals;
  // The value is '=HYPERLINK("x") : it gets an apostrophe, then is quoted with doubled quotes.
  assert.equal(csvCell("=HYPERLINK(\"x\")"), "\"'=HYPERLINK(\"\"x\"\")\"");
  assert.equal(csvCell("+1+1"), "'+1+1");
  assert.equal(csvCell("-cmd"), "'-cmd");
  assert.equal(csvCell("@SUM(A1)"), "'@SUM(A1)");
  assert.equal(csvCell(-12.5), "-12.5", "real negative numbers are left alone");
  assert.equal(csvCell("Bed, Double"), "\"Bed, Double\"");
  assert.equal(csvCell("Say \"hi\""), "\"Say \"\"hi\"\"\"");
  assert.equal(csvCell(null), "");
  const csv = toCsv([{ key: "a", label: "A" }, { key: "b", label: "B" }], [{ a: "x", b: 2 }]);
  assert.equal(csv, "A,B\r\nx,2\r\n");
});

test("the export list covers every report the brief asks to export", () => {
  assert.deepEqual(Object.keys(_internals.EXPORTS).sort(),
    ["categories", "inventory", "payments", "products", "supplier-costs", "trend"]);
});

// ---------- database tests (local disposable test database only) ----------

const T = fx.newTracker();
const WINDOW = "2099-06-15";
const TAG = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

after(async () => {
  if (!RUN) return;
  await fx.cleanup(T);
});

async function stockRow(variantId) {
  const r = await db.query("SELECT * FROM inventory_items WHERE product_variant_id = $1", [variantId]);
  return r.rows[0];
}

async function oneBed(name, stock, price = 500) {
  const bed = await fx.makeBed(T, {
    name,
    slug: `rep-${name.toLowerCase().replace(/[^a-z]/g, "")}-${TAG}`,
    sizes: [{ value: "Double", label: "Double", price, stock }],
  });
  return { bed, variant: bed.variants[0], row: await stockRow(bed.variants[0].id) };
}

// Places a real order, then sets its status, payment and date for the report tests.
async function orderFor(bed, variant, { qty = 1, status = "confirmed", paymentStatus = "paid", stripe = false } = {}) {
  const user = await fx.makeShopper(T);
  await fx.addToBasket(bed, user, variant, qty);
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  await db.query(
    `UPDATE orders SET status = $2, payment_status = $3, created_at = $4::timestamp,
            stripe_payment_intent_id = $5 WHERE id = $1`,
    [order.id, status, paymentStatus, `${WINDOW} 12:00:00`, stripe ? `pi_test_${TAG}_${order.id}` : null]
  );
  return order;
}

const range = { from: WINDOW, to: WINDOW };

dbTest("an order placed while stock has a recorded cost copies that cost onto the line", async () => {
  const { bed, variant, row } = await oneBed("Costed Bed", 10);
  await db.query("UPDATE inventory_items SET last_unit_cost_pence = 12000 WHERE id = $1", [row.id]);
  const order = await orderFor(bed, variant, { qty: 2 });
  const line = await db.query("SELECT unit_cost_pence FROM order_items WHERE order_id = $1", [order.id]);
  assert.equal(line.rows[0].unit_cost_pence, 12000);
});

dbTest("an order placed with no recorded cost keeps the line cost empty, not an estimate", async () => {
  const { bed, variant } = await oneBed("Uncosted Bed", 10);
  const order = await orderFor(bed, variant, { qty: 1 });
  const line = await db.query("SELECT unit_cost_pence FROM order_items WHERE order_id = $1", [order.id]);
  assert.equal(line.rows[0].unit_cost_pence, null);
});

dbTest("the summary counts only completed sales as revenue and reports refunds, cancellations and unpaid orders apart", async () => {
  const before = await reporting.salesSummary(range);
  const { bed, variant } = await oneBed("Summary Bed", 50, 500);
  // Each order's total is subtotal + shipping; read the real totals back rather than assume them.
  const sale = await orderFor(bed, variant, { qty: 1, status: "confirmed", paymentStatus: "paid" });
  const refunded = await orderFor(bed, variant, { qty: 1, status: "refunded", paymentStatus: "refunded" });
  const cancelled = await orderFor(bed, variant, { qty: 1, status: "cancelled", paymentStatus: "unpaid" });
  const unpaid = await orderFor(bed, variant, { qty: 1, status: "pending", paymentStatus: "unpaid" });
  const totalOf = async (id) => Number((await db.query("SELECT total FROM orders WHERE id = $1", [id])).rows[0].total);

  const after = await reporting.salesSummary(range);
  assert.equal(after.sales.orders - before.sales.orders, 1);
  assert.equal(Math.round((after.sales.revenue - before.sales.revenue) * 100), Math.round((await totalOf(sale.id)) * 100));
  assert.equal(after.refunded.orders - before.refunded.orders, 1);
  assert.equal(Math.round((after.refunded.value - before.refunded.value) * 100), Math.round((await totalOf(refunded.id)) * 100));
  assert.equal(after.cancelled.orders - before.cancelled.orders, 1);
  assert.equal(after.awaitingPayment.orders - before.awaitingPayment.orders, 1);
  assert.equal(after.netProfit.available, false, "net profit is never reported as a number");
  assert.ok(after.netProfit.reason);
  assert.ok(cancelled.id && unpaid.id);
});

dbTest("gross profit uses recorded costs only, and marks lines with no recorded cost as incomplete", async () => {
  const costed = await oneBed("Profit Costed Bed", 20, 1000);
  await db.query("UPDATE inventory_items SET last_unit_cost_pence = 400 WHERE id = $1", [costed.row.id]);
  const uncosted = await oneBed("Profit Uncosted Bed", 20, 1000);
  await orderFor(costed.bed, costed.variant, { qty: 2 });
  await orderFor(uncosted.bed, uncosted.variant, { qty: 1 });

  const report = await reporting.productReport({ ...range, limit: 200 });
  const pc = report.products.find((p) => p.name === costed.bed.name);
  const pu = report.products.find((p) => p.name === uncosted.bed.name);
  assert.ok(pc && pu, "both products appear in the product report");

  assert.equal(pc.costComplete, true);
  assert.equal(pc.incompleteCostLines, 0);
  assert.equal(pc.cost, 8, "2 units at a recorded £4.00 cost");
  assert.equal(pc.grossProfit, pc.costedRevenue - 8);
  assert.ok(pc.grossMarginPct > 0 && pc.grossMarginPct < 100);

  assert.equal(pu.costComplete, false);
  assert.equal(pu.incompleteCostLines, 1);
  assert.equal(pu.cost, null, "no cost is invented for an uncosted line");
  assert.equal(pu.grossProfit, null);
  assert.equal(pu.grossMarginPct, null);
});

dbTest("the daily trend groups completed sales by the stored date with a plain YYYY-MM-DD key", async () => {
  const { bed, variant } = await oneBed("Trend Bed", 20, 500);
  await orderFor(bed, variant, { qty: 1 });
  const points = await reporting.salesTrend({ ...range, period: "day" });
  assert.equal(points.length, 1);
  assert.equal(points[0].periodStart, WINDOW);
  assert.ok(points[0].orders >= 1);
});

dbTest("payment-method split separates card-via-Stripe from paid orders with no online record", async () => {
  const { bed, variant } = await oneBed("Payment Bed", 20, 500);
  await orderFor(bed, variant, { qty: 1, stripe: true });
  await orderFor(bed, variant, { qty: 1, stripe: false });
  const methods = await reporting.paymentMethodReport(range);
  const card = methods.find((m) => m.method === "card_stripe");
  const other = methods.find((m) => m.method === "paid_no_online_record");
  assert.ok(card && card.orders >= 1, "card orders are listed as Stripe");
  assert.ok(other && other.orders >= 1, "paid orders with no Stripe record are listed separately");
});

dbTest("inventory valuation values an item at its recorded cost and leaves uncosted stock unvalued", async () => {
  const valued = await oneBed("Valued Bed", 7, 500);
  await db.query("UPDATE inventory_items SET last_unit_cost_pence = 2500 WHERE id = $1", [valued.row.id]);
  const unvalued = await oneBed("Unvalued Bed", 3, 500);
  const rows = await reporting.inventoryValuationRows();
  const v = rows.find((r) => r.inventoryItemId === valued.row.id);
  const u = rows.find((r) => r.inventoryItemId === unvalued.row.id);
  assert.equal(v.value, 175, "7 units × £25.00 recorded cost");
  assert.equal(v.valued, true);
  assert.equal(u.value, null);
  assert.equal(u.valued, false);
});

dbTest("the delivery, category and supplier-cost reports run against the live schema and return well-formed results", async () => {
  const delivery = await reporting.deliveryReport(range);
  assert.equal(typeof delivery.shipments, "number");
  assert.ok(delivery.onTimeRatePct === null || typeof delivery.onTimeRatePct === "number");
  const categories = await reporting.categoryReport(range);
  assert.ok(Array.isArray(categories));
  const suppliers = await reporting.supplierCostReport(range);
  assert.ok(Array.isArray(suppliers));
  const valuation = await reporting.inventoryValuation();
  assert.equal(typeof valuation.valuedAtCost, "number");
});