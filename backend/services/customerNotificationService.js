// Rabbora Living — customer notification centre (Phase 4, Batch 1).
//
// Table: customer_notifications (database/order_support_tickets.sql).
//
// Writing: notifyCustomer() is called AFTER the business change has committed.
// It never throws, so a notification problem can't undo or break a support
// ticket update. A repeated event with the same dedupeKey is stored only once.
//
// Reading: every function takes the customer's own user id. A notification
// that belongs to someone else is reported as not found, so ids cannot be probed.
// Message text is never written to the logs.

const db = require("../config/db");
const { AppError } = require("../utils/AppError");

const CATEGORIES = Object.freeze([
  "order_update",
  "delivery_update",
  "support_ticket",
  "rescheduling",
  "return_replacement",
  "feedback_reminder",
]);
const MAX_TITLE = 120;
const MAX_BODY = 500;
const MAX_LINK = 200;
const MAX_DEDUPE = 120;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;

const TS = (col) => `to_char(${col}, 'YYYY-MM-DD"T"HH24:MI:SS')`;

function formatNotification(row) {
  return {
    id: Number(row.id),
    category: row.category,
    title: row.title,
    body: row.body,
    linkPath: row.link_path || null,
    orderId: row.order_id === null || row.order_id === undefined ? null : Number(row.order_id),
    createdAt: row.created_at,
    readAt: row.read_at ? new Date(row.read_at).toISOString() : null,
    isRead: row.read_at !== null && row.read_at !== undefined,
  };
}

function cleanLine(raw, max) {
  if (typeof raw !== "string") return null;
  const value = raw.replace(/[\u0000-\u001F\u007F]/g, " ").trim();
  if (!value) return null;
  return value.slice(0, max);
}

// Stores one notification for one customer. Returns true when it was stored
// (or was already stored), false when it could not be stored. Never throws.
async function notifyCustomer(input) {
  try {
    const userId = Number(input && input.userId);
    if (!Number.isInteger(userId) || userId <= 0) throw new Error("bad user id");
    if (!CATEGORIES.includes(input.category)) throw new Error("bad category");
    const title = cleanLine(input.title, MAX_TITLE);
    const body = cleanLine(input.body, MAX_BODY);
    if (!title || !body) throw new Error("missing title or body");
    const linkPath = input.linkPath ? cleanLine(input.linkPath, MAX_LINK) : null;
    if (linkPath && !linkPath.startsWith("/")) throw new Error("bad link");
    const orderId = input.orderId ? Number(input.orderId) : null;
    const dedupeKey = input.dedupeKey ? cleanLine(input.dedupeKey, MAX_DEDUPE) : null;
    const key = dedupeKey ? `${userId}:${dedupeKey}` : null;

    await db.query(
      `INSERT INTO customer_notifications (user_id, order_id, category, title, body, link_path, dedupe_key)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING`,
      [userId, orderId, input.category, title, body, linkPath, key]
    );
    return true;
  } catch (err) {
    // Only the error code is logged, never the title, body or any customer data.
    console.error("[customer-notification] could not be saved:", (err && (err.code || err.message)) || "error");
    return false;
  }
}

function clampLimit(raw) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) return DEFAULT_LIMIT;
  return Math.min(n, MAX_LIMIT);
}

async function listForUser(userId, { limit, unreadOnly = false } = {}) {
  const lim = clampLimit(limit);
  const r = await db.query(
    `SELECT id, order_id, category, title, body, link_path, read_at,
            ${TS("created_at")} AS created_at
       FROM customer_notifications
      WHERE user_id = $1 ${unreadOnly ? "AND read_at IS NULL" : ""}
      ORDER BY created_at DESC, id DESC
      LIMIT $2`,
    [userId, lim]
  );
  const count = await db.query(
    "SELECT COUNT(*)::int AS n FROM customer_notifications WHERE user_id = $1 AND read_at IS NULL",
    [userId]
  );
  return {
    notifications: r.rows.map(formatNotification),
    unreadCount: count.rows[0].n,
  };
}

async function markRead(userId, notificationId) {
  const r = await db.query(
    `UPDATE customer_notifications
        SET read_at = COALESCE(read_at, CURRENT_TIMESTAMP)
      WHERE id = $1 AND user_id = $2
      RETURNING id, order_id, category, title, body, link_path, read_at,
                ${TS("created_at")} AS created_at`,
    [notificationId, userId]
  );
  if (!r.rows[0]) throw new AppError(404, "NOTIFICATION_NOT_FOUND", "Notification not found.");
  return formatNotification(r.rows[0]);
}

async function markAllRead(userId) {
  const r = await db.query(
    "UPDATE customer_notifications SET read_at = CURRENT_TIMESTAMP WHERE user_id = $1 AND read_at IS NULL",
    [userId]
  );
  return { updated: r.rowCount };
}

module.exports = {
  CATEGORIES,
  notifyCustomer,
  listForUser,
  markRead,
  markAllRead,
  formatNotification,
};