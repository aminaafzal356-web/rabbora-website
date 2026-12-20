// Rabbora Living — delivery feedback and ratings (Phase 4, feature 6).
//
//   * A customer can rate a parcel only after it has been delivered, and only once.
//     The database enforces "one per parcel"; a second attempt gets 409.
//   * Rating: whole stars 1–5. Comment: optional, up to 1000 characters.
//   * Admins see every rating and can HIDE a comment or rating from reports and
//     from public display. Nothing is deleted, and each change is audited.
//   * No customer contact details are returned to anyone but the signed-in
//     customer for their own rating. Admin lists show the order number only.

const db = require("../config/db");
const { AppError, validationError, badRequest } = require("../utils/AppError");
const { withTransaction } = require("../utils/transaction");
const { ownedOrder, parcelByNumber, parcelNumberFrom, cleanText } = require("./customerRequestsService");
const { recordAdminAction } = require("./adminActivityService");

const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

function bodyOf(body) {
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

function ratingFrom(raw) {
  const n = typeof raw === "string" && /^[1-5]$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  return Number.isInteger(n) && n >= 1 && n <= 5 ? n : null;
}

function formatOwn(row) {
  return {
    id: Number(row.id),
    parcelNumber: Number(row.parcel_number),
    rating: Number(row.rating),
    comment: row.comment || null,
    createdAt: row.created_at,
  };
}

const OWN_SELECT = `
  SELECT f.id, f.rating, f.comment, f.is_hidden, s.parcel_number,
         to_char(f.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at
    FROM delivery_feedback f
    JOIN order_shipments s ON s.id = f.shipment_id`;

// The customer's view of one parcel: whether it can be rated, and their rating if any.
async function getFeedback(orderId, parcelNumber, user) {
  await ownedOrder(db, orderId, user);
  const parcel = await parcelByNumber(db, orderId, parcelNumber);
  if (!parcel) throw new AppError(404, "PARCEL_NOT_FOUND", "Parcel not found.");
  // A rating that staff have hidden still counts as given: the customer cannot rate again.
  const r = await db.query(`${OWN_SELECT} WHERE f.shipment_id = $1`, [parcel.id]);
  const row = r.rows[0];
  const visible = row && row.is_hidden !== true;
  return {
    parcelNumber,
    delivered: parcel.tracking_status === "delivered",
    canRate: parcel.tracking_status === "delivered" && !row,
    feedback: visible ? formatOwn(row) : null,
  };
}

async function submitFeedback(orderId, parcelNumber, user, body) {
  const b = bodyOf(body);
  const errors = [];
  const rating = ratingFrom(b.rating);
  if (rating === null) errors.push({ field: "rating", message: "Choose a rating from 1 to 5 stars." });
  const comment = cleanText(b.comment, "comment", "Comment", 1000, false);
  if (comment.error) errors.push(comment.error);
  if (errors.length) throw validationError(errors);

  await withTransaction(async (client) => {
    await ownedOrder(client, orderId, user, { lock: true, ownerOnly: true });
    const parcel = await parcelByNumber(client, orderId, parcelNumber, { lock: true });
    if (!parcel) throw new AppError(404, "PARCEL_NOT_FOUND", "Parcel not found.");
    if (parcel.tracking_status !== "delivered") {
      throw new AppError(409, "PARCEL_NOT_DELIVERED", "You can rate a delivery once the parcel has been delivered.");
    }
    try {
      await client.query(
        `INSERT INTO delivery_feedback (order_id, shipment_id, user_id, rating, comment)
         VALUES ($1, $2, $3, $4, $5)`,
        [orderId, parcel.id, user.id, rating, comment.value]
      );
    } catch (err) {
      if (err && err.code === "23505") {
        throw new AppError(409, "FEEDBACK_ALREADY_GIVEN", "You have already rated this delivery.");
      }
      throw err;
    }
  });
  return getFeedback(orderId, parcelNumber, user);
}

// ---- staff ----

const ADMIN_SELECT = `
  SELECT f.id, f.rating, f.comment, f.is_hidden, s.parcel_number, o.order_number, o.id AS order_id,
         to_char(f.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at
    FROM delivery_feedback f
    JOIN order_shipments s ON s.id = f.shipment_id
    JOIN orders o ON o.id = f.order_id`;

function formatAdmin(row) {
  return {
    id: Number(row.id),
    orderId: Number(row.order_id),
    orderNumber: row.order_number,
    parcelNumber: Number(row.parcel_number),
    rating: Number(row.rating),
    comment: row.comment || null,
    hidden: row.is_hidden === true,
    createdAt: row.created_at,
  };
}

// Filters: rating (1-5), hidden (true|false), from/to (YYYY-MM-DD, by rating date).
async function adminList(query = {}) {
  const where = [];
  const params = [];
  if (query.rating !== undefined && query.rating !== "") {
    const rating = ratingFrom(query.rating);
    if (rating === null) throw badRequest("Rating must be from 1 to 5.");
    params.push(rating);
    where.push(`f.rating = $${params.length}`);
  }
  if (query.hidden === "true" || query.hidden === "false") {
    params.push(query.hidden === "true");
    where.push(`f.is_hidden = $${params.length}`);
  }
  for (const [key, op] of [["from", ">="], ["to", "<"]]) {
    if (query[key] === undefined || query[key] === "") continue;
    if (typeof query[key] !== "string" || !DATE_PATTERN.test(query[key])) throw badRequest(`${key} must be a date in the format YYYY-MM-DD.`);
    params.push(query[key]);
    where.push(key === "to" ? `f.created_at < ($${params.length}::date + 1)` : `f.created_at ${op} $${params.length}::date`);
  }
  const r = await db.query(
    `${ADMIN_SELECT}${where.length ? ` WHERE ${where.join(" AND ")}` : ""}
     ORDER BY f.created_at DESC, f.id DESC LIMIT 200`,
    params
  );
  return r.rows.map(formatAdmin);
}

// Hide or show one rating. Nothing is deleted.
async function adminSetHidden(feedbackId, admin, body) {
  const b = bodyOf(body);
  if (typeof b.hidden !== "boolean") throw validationError([{ field: "hidden", message: "Choose hidden true or false." }]);
  return withTransaction(async (client) => {
    const cur = await client.query("SELECT id, is_hidden, order_id FROM delivery_feedback WHERE id = $1 FOR UPDATE", [feedbackId]);
    const row = cur.rows[0];
    if (!row) throw new AppError(404, "FEEDBACK_NOT_FOUND", "Feedback not found.");
    await client.query(
      "UPDATE delivery_feedback SET is_hidden = $2, hidden_by = $3 WHERE id = $1",
      [feedbackId, b.hidden, admin.id]
    );
    await recordAdminAction(client, {
      actorId: admin.id,
      action: b.hidden ? "feedback.hide" : "feedback.show",
      entityType: "delivery_feedback",
      entityId: feedbackId,
      orderId: Number(row.order_id),
      details: { from: row.is_hidden ? "hidden" : "shown", to: b.hidden ? "hidden" : "shown" },
    });
    const out = await client.query(`${ADMIN_SELECT} WHERE f.id = $1`, [feedbackId]);
    return formatAdmin(out.rows[0]);
  });
}

// Average and counts for the analytics report (visible ratings only, in the date range).
async function ratingSummary({ from, to }) {
  const r = await db.query(
    `SELECT COUNT(*) AS n, AVG(f.rating)::numeric(4,2) AS avg,
            COUNT(*) FILTER (WHERE f.rating = 1) AS s1, COUNT(*) FILTER (WHERE f.rating = 2) AS s2,
            COUNT(*) FILTER (WHERE f.rating = 3) AS s3, COUNT(*) FILTER (WHERE f.rating = 4) AS s4,
            COUNT(*) FILTER (WHERE f.rating = 5) AS s5
       FROM delivery_feedback f JOIN orders o ON o.id = f.order_id
      WHERE f.is_hidden = FALSE AND o.created_at >= $1::date AND o.created_at < ($2::date + 1)`,
    [from, to]
  );
  const t = r.rows[0];
  const n = Number(t.n || 0);
  return {
    count: n,
    averageStars: n > 0 ? Math.round(Number(t.avg) * 10) / 10 : null,
    byStars: { 1: Number(t.s1), 2: Number(t.s2), 3: Number(t.s3), 4: Number(t.s4), 5: Number(t.s5) },
  };
}

module.exports = {
  getFeedback,
  submitFeedback,
  adminList,
  adminSetHidden,
  ratingSummary,
  // pure helpers (tested directly)
  ratingFrom,
  parcelNumberFrom,
};