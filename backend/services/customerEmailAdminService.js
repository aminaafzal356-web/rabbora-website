// Rabbora Living — admin view of customer emails (tracking and order
// confirmations), and the manual Retry.
//
// Privacy: this view never includes customer email addresses, names or
// message content. It shows the order number, the parcel, the type, the
// status, the attempt count and the last error code only.

const db = require("../config/db");
const queue = require("./customerEmailQueue");
const trackingNotifications = require("./trackingNotificationService");
const orderEmails = require("./orderEmailService");

const STATES = ["pending", "sent", "retried", "failed"];
const KINDS = ["tracking", "order"];

// Display state. "retried" = sent after at least one retry.
function displayState(row) {
  if (row.status === "pending") return "pending";
  if (row.status === "failed") return "failed";
  return row.attempts > 1 ? "retried" : "sent";
}

// SQL condition for a display state, on the alias given.
function stateSql(state, a) {
  if (state === "pending") return `${a}.status = 'pending'`;
  if (state === "failed") return `${a}.status = 'failed'`;
  if (state === "sent") return `${a}.status = 'sent' AND ${a}.attempts <= 1`;
  if (state === "retried") return `${a}.status = 'sent' AND ${a}.attempts > 1`;
  throw new Error("unknown state");
}

const TRACKING_SELECT = `
  SELECT 'tracking' AS kind, n.id, o.order_number, s.parcel_number,
         (SELECT COUNT(*)::int FROM order_shipments x WHERE x.order_id = o.id) AS parcel_total,
         n.notification_type AS email_type, n.status, n.attempts, n.manual_retries,
         n.failure_kind, n.last_error, n.last_attempt_at, n.next_attempt_at, n.sent_at, n.created_at
    FROM order_tracking_notifications n
    JOIN orders o ON o.id = n.order_id
    JOIN order_shipments s ON s.id = n.shipment_id`;

const ORDER_SELECT = `
  SELECT 'order' AS kind, e.id, o.order_number, NULL::smallint AS parcel_number,
         NULL::int AS parcel_total, e.email_type, e.status, e.attempts, e.manual_retries,
         e.failure_kind, e.last_error, e.last_attempt_at, e.next_attempt_at, e.sent_at, e.created_at
    FROM order_emails e
    JOIN orders o ON o.id = e.order_id`;

async function list({ state = null, kind = null, limit = 50, offset = 0 } = {}) {
  if (state && !STATES.includes(state)) throw new Error("unknown state");
  if (kind && !KINDS.includes(kind)) throw new Error("unknown kind");
  const size = Math.min(Math.max(Number(limit) || 50, 1), 100);
  const from = Math.max(Number(offset) || 0, 0);

  const parts = [];
  if (!kind || kind === "tracking") {
    parts.push(`${TRACKING_SELECT} ${state ? `WHERE ${stateSql(state, "n")}` : ""}`);
  }
  if (!kind || kind === "order") {
    parts.push(`${ORDER_SELECT} ${state ? `WHERE ${stateSql(state, "e")}` : ""}`);
  }
  const sql = `${parts.join(" UNION ALL ")} ORDER BY created_at DESC, kind, id DESC LIMIT $1 OFFSET $2`;
  const r = await db.query(sql, [size + 1, from]);

  const rows = r.rows.slice(0, size);
  const items = rows.map((row) => ({
    kind: row.kind,
    id: Number(row.id),
    orderNumber: row.order_number,
    parcelNumber: row.parcel_number,
    parcelTotal: row.parcel_total,
    emailType: row.email_type,
    state: displayState(row),
    attempts: row.attempts,
    manualRetries: row.manual_retries,
    failureKind: row.failure_kind,
    lastError: row.last_error,
    lastAttemptAt: row.last_attempt_at,
    nextAttemptAt: row.next_attempt_at,
    sentAt: row.sent_at,
    createdAt: row.created_at,
    canRetry: row.status === "failed" && row.failure_kind !== "permanent" && row.attempts < queue.MAX_TOTAL_ATTEMPTS,
  }));

  return {
    items,
    limit: size,
    offset: from,
    hasMore: r.rows.length > size,
    emailsEnabled: {
      tracking: trackingNotifications.isEnabled(),
      order: orderEmails.isEnabled(),
    },
  };
}

async function retry(kind, id, adminUserId) {
  if (kind === "tracking") return trackingNotifications.retryTracking(id, adminUserId);
  if (kind === "order") return orderEmails.retryOrderConfirmation(id, adminUserId);
  return { status: 404, code: "NOT_FOUND", message: "This email was not found." };
}

module.exports = { list, retry, displayState, STATES, KINDS };