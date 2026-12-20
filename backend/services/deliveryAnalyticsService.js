// Rabbora Living — delivery performance report for staff (Phase 2 feature 4).
//
// Everything is counted from real rows. Nothing is estimated or invented.
// Parcels are filtered by the date their ORDER was placed (orders.created_at),
// so one order's parcels always fall in the same report.
//
// Definitions (also returned in the response under "definitions"):
//   delivered          parcel tracking_status = 'delivered'
//   onTime             delivered, has an estimated date, delivered on or before it (UK date)
//   late               delivered after its estimated date
//   deliveredNoEstimate delivered, but no estimated date was set (not counted as on time or late)
//   returned / cancelled / open   tracking_status = 'returned' / 'cancelled' / anything else
//   successRate        delivered / (delivered + returned + cancelled)
//   onTimeRate         onTime / (onTime + late)
//   averageDaysToDeliver  mean of (delivered_at - dispatched_at) in days, where both are set
//   A rate is null when its denominator is 0, so a missing value is never shown as 0%.

const db = require("../config/db");
const { badRequest } = require("../utils/AppError");
const { ratingSummary } = require("./deliveryFeedbackService");

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_DAYS = 90;
const MAX_SPAN_DAYS = 366;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function dateOnly(raw, field) {
  if (typeof raw !== "string" || !DATE_PATTERN.test(raw)) {
    throw badRequest(`${field} must be a date in the format YYYY-MM-DD.`);
  }
  const d = new Date(`${raw}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
    throw badRequest(`${field} must be a real date.`);
  }
  return raw;
}

// Returns { from, to } as YYYY-MM-DD strings. Defaults to the last 90 days.
function resolveRange(query = {}, now = new Date()) {
  const todayUtc = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const to = query.to ? dateOnly(query.to, "to") : todayUtc.toISOString().slice(0, 10);
  const from = query.from
    ? dateOnly(query.from, "from")
    : new Date(new Date(`${to}T00:00:00Z`).getTime() - (DEFAULT_DAYS - 1) * DAY_MS).toISOString().slice(0, 10);
  if (from > to) throw badRequest("The start date must be before the end date.");
  const span = (new Date(`${to}T00:00:00Z`) - new Date(`${from}T00:00:00Z`)) / DAY_MS + 1;
  if (span > MAX_SPAN_DAYS) throw badRequest(`Choose a range of ${MAX_SPAN_DAYS} days or fewer.`);
  return { from, to };
}

function rate(numerator, denominator) {
  return denominator > 0 ? Math.round((numerator / denominator) * 1000) / 10 : null;
}

const INT_FIELDS = [
  "parcels", "delivered", "onTime", "late", "deliveredNoEstimate",
  "returned", "cancelled", "open",
];

function toInt(v) {
  return Number(v || 0);
}

// Parcel-level counts for the range, plus the per-courier split.
async function parcelCounts({ from, to }) {
  const totals = await db.query(
    `SELECT
       COUNT(*)                                                             AS parcels,
       COUNT(*) FILTER (WHERE s.tracking_status = 'delivered')              AS delivered,
       COUNT(*) FILTER (WHERE s.tracking_status = 'delivered'
                          AND s.estimated_delivery_date IS NOT NULL
                          AND s.delivered_at::date <= s.estimated_delivery_date) AS on_time,
       COUNT(*) FILTER (WHERE s.tracking_status = 'delivered'
                          AND s.estimated_delivery_date IS NOT NULL
                          AND s.delivered_at::date > s.estimated_delivery_date)  AS late,
       COUNT(*) FILTER (WHERE s.tracking_status = 'delivered'
                          AND s.estimated_delivery_date IS NULL)            AS delivered_no_estimate,
       COUNT(*) FILTER (WHERE s.tracking_status = 'returned')               AS returned,
       COUNT(*) FILTER (WHERE s.tracking_status = 'cancelled')              AS cancelled,
       COUNT(*) FILTER (WHERE s.tracking_status NOT IN ('delivered', 'returned', 'cancelled')) AS open,
       AVG(EXTRACT(EPOCH FROM (s.delivered_at - s.dispatched_at)) / 86400.0)
         FILTER (WHERE s.tracking_status = 'delivered'
                   AND s.delivered_at IS NOT NULL AND s.dispatched_at IS NOT NULL) AS avg_days
     FROM order_shipments s
     JOIN orders o ON o.id = s.order_id
     WHERE o.created_at >= $1::date AND o.created_at < ($2::date + 1)`,
    [from, to]
  );
  const t = totals.rows[0];

  const byCourier = await db.query(
    `SELECT s.courier_code,
       COUNT(*) AS parcels,
       COUNT(*) FILTER (WHERE s.tracking_status = 'delivered') AS delivered,
       COUNT(*) FILTER (WHERE s.tracking_status = 'delivered' AND s.estimated_delivery_date IS NOT NULL
                          AND s.delivered_at::date <= s.estimated_delivery_date) AS on_time,
       COUNT(*) FILTER (WHERE s.tracking_status = 'delivered' AND s.estimated_delivery_date IS NOT NULL
                          AND s.delivered_at::date > s.estimated_delivery_date) AS late,
       COUNT(*) FILTER (WHERE s.tracking_status = 'returned') AS returned,
       COUNT(*) FILTER (WHERE s.tracking_status = 'cancelled') AS cancelled
     FROM order_shipments s
     JOIN orders o ON o.id = s.order_id
     WHERE o.created_at >= $1::date AND o.created_at < ($2::date + 1)
     GROUP BY s.courier_code
     ORDER BY s.courier_code`,
    [from, to]
  );

  return {
    totals: {
      parcels: toInt(t.parcels),
      delivered: toInt(t.delivered),
      onTime: toInt(t.on_time),
      late: toInt(t.late),
      deliveredNoEstimate: toInt(t.delivered_no_estimate),
      returned: toInt(t.returned),
      cancelled: toInt(t.cancelled),
      open: toInt(t.open),
      averageDaysToDeliver: t.avg_days === null ? null : Math.round(Number(t.avg_days) * 10) / 10,
    },
    byCourier: byCourier.rows.map((r) => ({
      courierCode: r.courier_code,
      parcels: toInt(r.parcels),
      delivered: toInt(r.delivered),
      onTime: toInt(r.on_time),
      late: toInt(r.late),
      returned: toInt(r.returned),
      cancelled: toInt(r.cancelled),
      onTimeRate: rate(toInt(r.on_time), toInt(r.on_time) + toInt(r.late)),
      successRate: rate(toInt(r.delivered), toInt(r.delivered) + toInt(r.returned) + toInt(r.cancelled)),
    })),
  };
}

async function requestCounts({ from, to }) {
  const range = [from, to];
  const issues = await db.query(
    `SELECT i.category, i.status, COUNT(*) AS n
       FROM order_issues i JOIN orders o ON o.id = i.order_id
      WHERE o.created_at >= $1::date AND o.created_at < ($2::date + 1)
      GROUP BY i.category, i.status`,
    range
  );
  const returns = await db.query(
    `SELECT r.request_type, r.status, COUNT(*) AS n
       FROM order_returns r JOIN orders o ON o.id = r.order_id
      WHERE o.created_at >= $1::date AND o.created_at < ($2::date + 1)
      GROUP BY r.request_type, r.status`,
    range
  );
  const reschedules = await db.query(
    `SELECT r.status, COUNT(*) AS n
       FROM delivery_reschedule_requests r JOIN orders o ON o.id = r.order_id
      WHERE o.created_at >= $1::date AND o.created_at < ($2::date + 1)
      GROUP BY r.status`,
    range
  );

  const issueByCategory = {};
  const issueByStatus = {};
  let issueTotal = 0;
  for (const row of issues.rows) {
    const n = toInt(row.n);
    issueTotal += n;
    issueByCategory[row.category] = (issueByCategory[row.category] || 0) + n;
    issueByStatus[row.status] = (issueByStatus[row.status] || 0) + n;
  }

  const returnsByType = {};
  for (const row of returns.rows) {
    const bucket = returnsByType[row.request_type] || (returnsByType[row.request_type] = { total: 0, byStatus: {} });
    bucket.total += toInt(row.n);
    bucket.byStatus[row.status] = toInt(row.n);
  }

  const rescheduleByStatus = {};
  for (const row of reschedules.rows) rescheduleByStatus[row.status] = toInt(row.n);

  return {
    issues: { total: issueTotal, byCategory: issueByCategory, byStatus: issueByStatus },
    returns: returnsByType,
    reschedules: rescheduleByStatus,
  };
}

// Premium delivery choices made on orders placed in the range (the price is recorded,
// not charged, by this batch — see deliveryOptionsService.js).
async function premiumCounts({ from, to }) {
  const r = await db.query(
    `SELECT s.label_snapshot, COUNT(*) AS n
       FROM order_delivery_selections s JOIN orders o ON o.id = s.order_id
      WHERE o.created_at >= $1::date AND o.created_at < ($2::date + 1)
      GROUP BY s.label_snapshot ORDER BY s.label_snapshot`,
    [from, to]
  );
  const byOption = {};
  let total = 0;
  for (const row of r.rows) {
    byOption[row.label_snapshot] = toInt(row.n);
    total += toInt(row.n);
  }
  return { total, byOption };
}

// The full report for the staff dashboard.
async function report(query = {}, now = new Date()) {
  const range = resolveRange(query, now);
  const counts = await parcelCounts(range);
  const requests = await requestCounts(range);
  const ratings = await ratingSummary(range);
  const premium = await premiumCounts(range);
  const t = counts.totals;
  return {
    range,
    totals: t,
    ratings,
    premiumDelivery: premium,
    rates: {
      successRate: rate(t.delivered, t.delivered + t.returned + t.cancelled),
      onTimeRate: rate(t.onTime, t.onTime + t.late),
    },
    byCourier: counts.byCourier,
    issues: requests.issues,
    returns: requests.returns,
    reschedules: requests.reschedules,
    definitions: {
      rangeBasis: "Orders placed within the date range (inclusive), with all their parcels.",
      successRate: "delivered / (delivered + returned + cancelled)",
      onTimeRate: "onTime / (onTime + late). Parcels without an estimated date are excluded.",
      averageDaysToDeliver: "Mean days from dispatch to delivery, for delivered parcels with both dates set.",
    },
  };
}

module.exports = { report, resolveRange, rate, INT_FIELDS, DEFAULT_DAYS, MAX_SPAN_DAYS };