// Rabbora Living — sales, profit and inventory reports (admin only).

const svc = require("../services/reportingService");
const { badRequest } = require("../utils/AppError");

const DAY_MS = 86400000;
const MAX_SPAN_DAYS = 400;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

// Accepts ?from=YYYY-MM-DD&to=YYYY-MM-DD. Defaults to the last 30 days.
function parseRange(query) {
  const to = query.to === undefined ? iso(Date.now()) : String(query.to);
  const from = query.from === undefined ? iso(Date.now() - 29 * DAY_MS) : String(query.from);
  for (const [label, v] of [["from", from], ["to", to]]) {
    // Round-trip check: JavaScript quietly rolls 2026-02-30 over to 2026-03-02.
    if (!DATE.test(v) || Number.isNaN(Date.parse(v)) || iso(Date.parse(v)) !== v) {
      throw badRequest(`${label} must be a real date as YYYY-MM-DD.`);
    }
  }
  const span = (Date.parse(to) - Date.parse(from)) / DAY_MS;
  if (span < 0) throw badRequest("The end date must be on or after the start date.");
  if (span > MAX_SPAN_DAYS) throw badRequest(`Choose a range of ${MAX_SPAN_DAYS} days or less.`);
  return { from, to };
}

function parseCategory(query) {
  if (query.categoryId === undefined || query.categoryId === "") return null;
  const n = Number(query.categoryId);
  if (!Number.isInteger(n) || n < 1) throw badRequest("Choose a valid category.");
  return n;
}

function parsePeriod(query) {
  const p = query.period === undefined ? "day" : String(query.period);
  if (!svc.PERIODS[p]) throw badRequest("Period must be day, week, month or year.");
  return p;
}

function parseLimit(query, fallback, max) {
  if (query.limit === undefined) return fallback;
  const n = Number(query.limit);
  if (!Number.isInteger(n) || n < 1) throw badRequest("Limit must be a whole number.");
  return Math.min(n, max);
}

// ---------------------------------------------------------------
// CSV (export only). Cells starting with = + - @ or a tab/CR are prefixed with
// an apostrophe so spreadsheets never run them as formulas.
// ---------------------------------------------------------------
function csvCell(v) {
  if (v === null || v === undefined) return "";
  let s = String(v);
  if (typeof v !== "number" && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function toCsv(columns, rows) {
  const head = columns.map((c) => csvCell(c.label)).join(",");
  const body = rows.map((r) => columns.map((c) => csvCell(r[c.key])).join(","));
  return [head, ...body].join("\r\n") + "\r\n";
}

const EXPORTS = {
  trend: {
    columns: [
      { key: "periodStart", label: "Period start" },
      { key: "orders", label: "Completed orders" },
      { key: "revenue", label: "Revenue (GBP)" },
      { key: "grossProfit", label: "Gross profit on costed lines (GBP)" },
      { key: "incompleteCostLines", label: "Lines with no recorded cost" },
      { key: "refundedOrders", label: "Refunded orders" },
      { key: "cancelledOrders", label: "Cancelled orders" },
    ],
    build: async ({ from, to }, query) => svc.salesTrend({ from, to, period: parsePeriod(query) }),
  },
  products: {
    columns: [
      { key: "name", label: "Product" },
      { key: "category", label: "Category" },
      { key: "units", label: "Units" },
      { key: "revenue", label: "Revenue (GBP)" },
      { key: "cost", label: "Recorded cost (GBP)" },
      { key: "grossProfit", label: "Gross profit (GBP)" },
      { key: "grossMarginPct", label: "Gross margin %" },
      { key: "incompleteCostLines", label: "Lines with no recorded cost" },
    ],
    build: async ({ from, to }, query) =>
      (await svc.productReport({ from, to, categoryId: parseCategory(query), sort: "revenue", limit: parseLimit(query, 200, 200) })).products,
  },
  categories: {
    columns: [
      { key: "category", label: "Category" },
      { key: "units", label: "Units" },
      { key: "revenue", label: "Revenue (GBP)" },
      { key: "cost", label: "Recorded cost (GBP)" },
      { key: "grossProfit", label: "Gross profit (GBP)" },
      { key: "grossMarginPct", label: "Gross margin %" },
      { key: "incompleteCostLines", label: "Lines with no recorded cost" },
    ],
    build: ({ from, to }) => svc.categoryReport({ from, to }),
  },
  payments: {
    columns: [
      { key: "label", label: "Payment method" },
      { key: "orders", label: "Completed orders" },
      { key: "revenue", label: "Revenue (GBP)" },
    ],
    build: ({ from, to }) => svc.paymentMethodReport({ from, to }),
  },
  "supplier-costs": {
    columns: [
      { key: "supplier", label: "Supplier" },
      { key: "deliveries", label: "Deliveries" },
      { key: "unitsReceived", label: "Units received" },
      { key: "cost", label: "Cost received (GBP)" },
    ],
    build: ({ from, to }) => svc.supplierCostReport({ from, to }),
  },
  inventory: {
    columns: [
      { key: "sku", label: "SKU" },
      { key: "name", label: "Product" },
      { key: "variant", label: "Variant" },
      { key: "stock", label: "Stock" },
      { key: "unitCost", label: "Unit cost (GBP)" },
      { key: "value", label: "Value at cost (GBP)" },
    ],
    build: () => svc.inventoryValuationRows(),
  },
};

// ---------------------------------------------------------------
// Handlers (all behind requireAdmin in the route file)
// ---------------------------------------------------------------
exports.methodology = async (req, res) => {
  res.json({ success: true, methodology: svc.METHODOLOGY });
};

exports.summary = async (req, res) => {
  const range = parseRange(req.query);
  res.json({ success: true, ...(await svc.salesSummary(range)) });
};

exports.trend = async (req, res) => {
  const range = parseRange(req.query);
  res.json({ success: true, period: parsePeriod(req.query), points: await svc.salesTrend({ ...range, period: parsePeriod(req.query) }) });
};

exports.products = async (req, res) => {
  const range = parseRange(req.query);
  const data = await svc.productReport({
    ...range,
    categoryId: parseCategory(req.query),
    sort: req.query.sort === "units" ? "units" : "revenue",
    limit: parseLimit(req.query, 50, 200),
  });
  res.json({ success: true, ...range, ...data });
};

exports.bestSellers = async (req, res) => {
  const range = parseRange(req.query);
  const data = await svc.productReport({ ...range, sort: "units", limit: parseLimit(req.query, 10, 50) });
  res.json({ success: true, ...range, products: data.products });
};

exports.categories = async (req, res) => {
  const range = parseRange(req.query);
  res.json({ success: true, ...range, categories: await svc.categoryReport(range) });
};

exports.payments = async (req, res) => {
  const range = parseRange(req.query);
  res.json({ success: true, ...range, methods: await svc.paymentMethodReport(range) });
};

exports.delivery = async (req, res) => {
  const range = parseRange(req.query);
  res.json({ success: true, ...range, delivery: await svc.deliveryReport(range) });
};

exports.inventoryValuation = async (req, res) => {
  res.json({ success: true, ...(await svc.inventoryValuation()) });
};

exports.supplierCosts = async (req, res) => {
  const range = parseRange(req.query);
  res.json({ success: true, ...range, suppliers: await svc.supplierCostReport(range) });
};

exports.exportCsv = async (req, res) => {
  const type = String(req.query.type || "");
  const spec = EXPORTS[type];
  if (!spec) throw badRequest("Choose an export: " + Object.keys(EXPORTS).join(", ") + ".");
  const range = parseRange(req.query);
  const rows = await spec.build(range, req.query);
  const csv = toCsv(spec.columns, rows);
  res.set({
    "Content-Type": "text/csv; charset=utf-8",
    "Content-Disposition": `attachment; filename="rabbora-${type}-${range.from}-to-${range.to}.csv"`,
    "Cache-Control": "no-store",
  });
  res.send("\uFEFF" + csv);
};

// Exposed for tests.
exports._internals = { parseRange, parseCategory, parsePeriod, csvCell, toCsv, EXPORTS };