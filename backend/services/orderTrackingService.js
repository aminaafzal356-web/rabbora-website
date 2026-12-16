// Rabbora Living — order tracking, Part 1 (parcels per order).
// Database work and the business rules for parcels. Used only by the admin
// routes (routes/admin.js, behind requireAdmin). No customer-facing code.
//
// Rules in short:
// - An order can have many parcels. Each parcel has its own courier,
//   tracking number, status and history.
// - Parcel statuses move forward only (they may skip stages). A parcel can
//   be cancelled only before it is dispatched, and marked returned only
//   after delivery. Cancelled and returned parcels are closed.
// - orders.status is synchronised for matching statuses only, and never
//   moves backwards. The order becomes "delivered" only when EVERY parcel is
//   delivered. A cancelled or returned parcel blocks that, so an admin sets
//   the order status by hand in that case.
// - A tracking cancellation never cancels the order and never restocks
//   inventory. A tracking return never refunds and never restocks.
// - Parcel status changes on a cancelled or refunded order are rejected (409).
// - Manual admin changes to orders.status (orderService.adminUpdateOrder)
//   are not touched by this file.

const db = require("../config/db");
const { notifyParcelStatus } = require("./trackingNotificationService");
const { withTransaction } = require("../utils/transaction");
const { AppError, badRequest, notFound, conflict, validationError } = require("../utils/AppError");

const PARCEL_STATUSES = [
  "order_placed",
  "order_confirmed",
  "processing",
  "packed",
  "dispatched",
  "in_transit",
  "out_for_delivery",
  "delivery_attempted",
  "delivered",
  "delayed",
  "cancelled",
  "returned",
];

// Forward order of the normal journey. "cancelled" and "returned" are not on it.
// "delivery_attempted" and "delayed" are not on it: an attempted delivery is
// part of "out for delivery", and a delay is paused at the last stage reached.
const STAGE_ORDER = [
  "order_placed",
  "order_confirmed",
  "processing",
  "packed",
  "dispatched",
  "in_transit",
  "out_for_delivery",
  "delivered",
];

const CLOSED_ORDER_STATUSES = ["cancelled", "refunded"];
const TRACKING_NUMBER_PATTERN = /^[A-Z0-9-]{4,40}$/;
const MAX_URL = 500;
const MAX_NOTE = 500;
const MAX_DESCRIPTION = 300;
const MAX_LOCATION = 120;
const MAX_OTHER_NAME = 100;

function stageRank(status) {
  return STAGE_ORDER.indexOf(status);
}

// ---------------------------------------------------------------
// Pure rules (no database), so they are easy to test.
// ---------------------------------------------------------------

// The stage a parcel is at, for the forward-only rule.
//   delivery_attempted: still "out for delivery".
//   delayed: paused at the last normal stage (lastStage), or null if unknown.
function stageOf(status, lastStage) {
  if (status === "delivery_attempted") return "out_for_delivery";
  if (status === "delayed") return lastStage || null;
  return status;
}

// Returns null when a parcel may move from `from` to `to`, otherwise the
// reason it may not. lastStage is the last normal stage the parcel reached
// (used only when the parcel is delayed).
function transitionProblem(from, to, lastStage = null) {
  if (!PARCEL_STATUSES.includes(to)) return "Unknown parcel status.";
  if (from === to) return "The parcel is already in this status.";
  if (from === "cancelled" || from === "returned") {
    return "This parcel is closed, so its status cannot change.";
  }
  if (to === "delayed") {
    return from === "delivered" ? "A delivered parcel cannot be marked delayed." : null;
  }
  const current = stageOf(from, lastStage);
  if (to === "cancelled") {
    return stageRank(current) <= stageRank("processing")
      ? null
      : "A parcel can only be cancelled before it is dispatched.";
  }
  if (to === "returned") {
    return from === "delivered" || from === "delivery_attempted"
      ? null
      : "A parcel can only be marked returned after it is delivered or a delivery was attempted.";
  }
  if (to === "delivery_attempted") {
    return from === "out_for_delivery" || (from === "delayed" && lastStage === "out_for_delivery")
      ? null
      : "A delivery can only be attempted while the parcel is out for delivery.";
  }
  // A delayed parcel may resume at its last stage (same stage is allowed).
  if (from === "delayed") {
    return stageRank(to) >= stageRank(current) ? null : "A parcel cannot move backwards.";
  }
  if (from === "delivery_attempted" && to === "out_for_delivery") return null; // another attempt
  if (stageRank(to) <= stageRank(current)) return "A parcel cannot move backwards.";
  return null;
}

// Decides the new orders.status after a parcel changes status. Returns the
// new status, or null when the order must not change.
//   allParcelsDelivered: true only when every parcel of the order is delivered.
function orderStatusAfterParcelChange(orderStatus, parcelStatus, allParcelsDelivered) {
  if (CLOSED_ORDER_STATUSES.includes(orderStatus)) return null;
  switch (parcelStatus) {
    case "order_confirmed":
      return orderStatus === "pending" ? "confirmed" : null;
    case "processing":
    case "packed":
      return orderStatus === "pending" || orderStatus === "confirmed" ? "processing" : null;
    case "dispatched":
    case "in_transit":
    case "out_for_delivery":
      return ["pending", "confirmed", "processing"].includes(orderStatus) ? "shipped" : null;
    case "delivered":
      return allParcelsDelivered && orderStatus !== "delivered" ? "delivered" : null;
    default:
      // cancelled and returned never change the order.
      return null;
  }
}

function fieldError(field, message) {
  return { field, message };
}

// Upper-case, trimmed tracking number. null when empty. Throws when invalid.
function normalizeTrackingNumber(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const v = String(value).trim().toUpperCase();
  if (!TRACKING_NUMBER_PATTERN.test(v)) {
    throw validationError([fieldError("trackingNumber", "Use 4 to 40 letters, numbers or hyphens.")]);
  }
  return v;
}

// https:// link only. null when empty. Throws for anything else.
function normalizeTrackingUrl(value) {
  if (value === undefined || value === null || String(value).trim() === "") return null;
  const s = String(value).trim();
  const fail = () => validationError([fieldError("trackingUrl", "Use a full https:// link.")]);
  if (s.length > MAX_URL) throw fail();
  let url;
  try {
    url = new URL(s);
  } catch (err) {
    throw fail();
  }
  if (url.protocol !== "https:" || url.username || url.password) throw fail();
  return url.toString();
}

// YYYY-MM-DD that is a real calendar date. null when empty.
function normalizeDate(value) {
  if (value === undefined || value === null || value === "") return null;
  const fail = () => validationError([fieldError("estimatedDeliveryDate", "Use a real date (YYYY-MM-DD).")]);
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) throw fail();
  const d = new Date(value + "T00:00:00Z");
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) throw fail();
  return value;
}

// Optional text with a length limit. null when empty.
function optionalText(value, max, field) {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string") throw validationError([fieldError(field, "Use text.")]);
  const s = value.trim();
  if (s === "") return null;
  if (s.length > max) throw validationError([fieldError(field, `Use at most ${max} characters.`)]);
  return s;
}

function requiredText(value, max, field) {
  const s = optionalText(value, max, field);
  if (s === null) throw validationError([fieldError(field, "This field is required.")]);
  return s;
}

function requireStatus(value) {
  if (typeof value !== "string" || !PARCEL_STATUSES.includes(value)) {
    throw validationError([fieldError("status", "Choose a valid parcel status.")]);
  }
  return value;
}

// ---------------------------------------------------------------
// Database helpers
// ---------------------------------------------------------------

const PARCEL_COLUMNS = `
  s.id, s.order_id, s.parcel_number, s.courier_code, s.courier_other_name,
  c.name AS courier_name, s.tracking_number, s.tracking_url, s.tracking_status,
  to_char(s.dispatched_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS dispatched_at,
  to_char(s.estimated_delivery_date, 'YYYY-MM-DD') AS estimated_delivery_date,
  to_char(s.delivered_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS delivered_at,
  s.delivery_notes,
  to_char(s.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at`;

const EVENT_COLUMNS = `
  e.id, e.shipment_id, e.status, e.description, e.location,
  to_char(e.occurred_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS occurred_at,
  e.created_by, e.source`;

async function lockOrder(client, orderId) {
  const r = await client.query(
    "SELECT id, order_number, status, payment_status FROM orders WHERE id = $1 FOR UPDATE",
    [orderId]
  );
  if (!r.rows[0]) throw notFound("Order not found.");
  return r.rows[0];
}

async function lockParcel(client, orderId, parcelId) {
  // The date comes back as text, so no timezone shift can change the day.
  const r = await client.query(
    `SELECT id, order_id, courier_code, courier_other_name, tracking_number, tracking_url,
            tracking_status, to_char(estimated_delivery_date, 'YYYY-MM-DD') AS estimated_delivery_date,
            delivery_notes
       FROM order_shipments WHERE id = $1 AND order_id = $2 FOR UPDATE`,
    [parcelId, orderId]
  );
  if (!r.rows[0]) throw notFound("Parcel not found for this order.");
  return r.rows[0];
}

async function getParcel(client, parcelId) {
  const r = await client.query(
    `SELECT ${PARCEL_COLUMNS} FROM order_shipments s JOIN couriers c ON c.code = s.courier_code WHERE s.id = $1`,
    [parcelId]
  );
  return r.rows[0] ? formatParcel(r.rows[0], []) : null;
}

// Active courier check. Returns the courier code, or throws.
async function requireActiveCourier(client, code) {
  const r = await client.query("SELECT code FROM couriers WHERE code = $1 AND is_active = TRUE", [code]);
  if (!r.rows[0]) throw validationError([fieldError("courierCode", "Choose a courier from the list.")]);
  return r.rows[0].code;
}

// Other-courier name rule, applied to the final values.
function courierOtherName(courierCode, otherName) {
  if (courierCode === "other") {
    return requiredText(otherName, MAX_OTHER_NAME, "courierOtherName");
  }
  return null;
}

// Turns a database unique-violation into a clear message. Other errors pass through.
function translateDbError(err) {
  if (err && err.code === "23505") {
    if (err.constraint === "order_shipments_courier_tracking_unique") {
      return conflict("DUPLICATE_TRACKING_NUMBER", "This tracking number is already used for this courier.");
    }
    if (err.constraint === "order_shipments_order_parcel_unique") {
      return conflict("PARCEL_NUMBER_CONFLICT", "Another parcel was just added to this order. Please try again.");
    }
  }
  return err;
}

function formatParcel(row, events) {
  return {
    id: Number(row.id),
    orderId: Number(row.order_id),
    parcelNumber: Number(row.parcel_number),
    courier: {
      code: row.courier_code,
      name: row.courier_name,
      otherName: row.courier_other_name || null,
    },
    trackingNumber: row.tracking_number || null,
    trackingUrl: row.tracking_url || null,
    status: row.tracking_status,
    dispatchedAt: row.dispatched_at || null,
    estimatedDeliveryDate: row.estimated_delivery_date || null,
    deliveredAt: row.delivered_at || null,
    deliveryNotes: row.delivery_notes || null,
    updatedAt: row.updated_at,
    events,
  };
}

function formatEvent(row) {
  return {
    id: Number(row.id),
    parcelId: Number(row.shipment_id),
    status: row.status,
    description: row.description || null,
    location: row.location || null,
    occurredAt: row.occurred_at,
    createdBy: row.created_by == null ? null : Number(row.created_by),
    // 'manual' (entered by staff) or 'courier_api' (received from a courier).
    source: row.source === "courier_api" ? "courier_api" : "manual",
  };
}

// Counts for the combined progress of an order's parcels.
function progressOf(parcels) {
  const byStatus = {};
  PARCEL_STATUSES.forEach((s) => { byStatus[s] = 0; });
  parcels.forEach((p) => { byStatus[p.status] += 1; });
  const total = parcels.length;
  return {
    parcelCount: total,
    delivered: byStatus.delivered,
    cancelled: byStatus.cancelled,
    returned: byStatus.returned,
    open: total - byStatus.delivered - byStatus.cancelled - byStatus.returned,
    allDelivered: total > 0 && byStatus.delivered === total,
    byStatus,
  };
}

// ---------------------------------------------------------------
// Reading
// ---------------------------------------------------------------

async function listCouriers() {
  const r = await db.query(
    "SELECT code, name, is_active FROM couriers WHERE is_active = TRUE ORDER BY sort_order, name"
  );
  return r.rows.map((row) => ({ code: row.code, name: row.name }));
}

// Order, every parcel with its history, and the combined progress.
async function getTracking(orderId) {
  const o = await db.query(
    "SELECT id, order_number, status, payment_status FROM orders WHERE id = $1",
    [orderId]
  );
  if (!o.rows[0]) throw notFound("Order not found.");

  const parcelRows = await db.query(
    `SELECT ${PARCEL_COLUMNS} FROM order_shipments s JOIN couriers c ON c.code = s.courier_code
      WHERE s.order_id = $1 ORDER BY s.parcel_number`,
    [orderId]
  );
  const eventRows = await db.query(
    `SELECT ${EVENT_COLUMNS} FROM order_tracking_events e
      WHERE e.order_id = $1 ORDER BY e.occurred_at DESC, e.id DESC`,
    [orderId]
  );

  const eventsByParcel = new Map();
  eventRows.rows.forEach((row) => {
    const list = eventsByParcel.get(Number(row.shipment_id)) || [];
    list.push(formatEvent(row));
    eventsByParcel.set(Number(row.shipment_id), list);
  });
  const parcels = parcelRows.rows.map((row) =>
    formatParcel(row, eventsByParcel.get(Number(row.id)) || [])
  );

  const order = o.rows[0];
  return {
    order: {
      id: Number(order.id),
      orderNumber: order.order_number,
      status: order.status,
      paymentStatus: order.payment_status,
    },
    progress: progressOf(parcels),
    parcels,
  };
}

async function listParcelEvents(orderId, parcelId) {
  const parcel = await db.query(
    "SELECT id FROM order_shipments WHERE id = $1 AND order_id = $2",
    [parcelId, orderId]
  );
  if (!parcel.rows[0]) throw notFound("Parcel not found for this order.");
  const r = await db.query(
    `SELECT ${EVENT_COLUMNS} FROM order_tracking_events e
      WHERE e.shipment_id = $1 ORDER BY e.occurred_at DESC, e.id DESC`,
    [parcelId]
  );
  return r.rows.map(formatEvent);
}

// ---------------------------------------------------------------
// Writing (every change is one transaction that locks the order first)
// ---------------------------------------------------------------

// Adds a parcel to an order. The parcel number is assigned in the same transaction.
async function createParcel(orderId, input, adminId) {
  const courierCode = typeof input.courierCode === "string" ? input.courierCode.trim() : "";
  if (!courierCode) throw validationError([fieldError("courierCode", "Choose a courier from the list.")]);
  const trackingNumber = normalizeTrackingNumber(input.trackingNumber);
  const trackingUrl = normalizeTrackingUrl(input.trackingUrl);
  const estimated = normalizeDate(input.estimatedDeliveryDate);
  const notes = optionalText(input.deliveryNotes, MAX_NOTE, "deliveryNotes");

  return withTransaction(async (client) => {
    const order = await lockOrder(client, orderId);
    if (CLOSED_ORDER_STATUSES.includes(order.status)) {
      throw conflict("ORDER_CLOSED", "This order is cancelled or refunded, so no parcels can be added.");
    }
    const code = await requireActiveCourier(client, courierCode);
    const otherName = courierOtherName(code, input.courierOtherName);

    const next = await client.query(
      "SELECT COALESCE(MAX(parcel_number), 0) + 1 AS n FROM order_shipments WHERE order_id = $1",
      [orderId]
    );
    const parcelNumber = Number(next.rows[0].n);

    let inserted;
    try {
      inserted = await client.query(
        `INSERT INTO order_shipments
           (order_id, parcel_number, courier_code, courier_other_name, tracking_number,
            tracking_url, estimated_delivery_date, delivery_notes)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [orderId, parcelNumber, code, otherName, trackingNumber, trackingUrl, estimated, notes]
      );
    } catch (err) {
      throw translateDbError(err);
    }
    const parcelId = Number(inserted.rows[0].id);
    await client.query(
      `INSERT INTO order_tracking_events (shipment_id, order_id, status, description, created_by)
       VALUES ($1, $2, 'order_placed', $3, $4)`,
      [parcelId, orderId, `Parcel ${parcelNumber} added.`, adminId]
    );
    return getParcel(client, parcelId);
  });
}

// Changes a parcel's details (not its status).
async function updateParcelDetails(orderId, parcelId, input) {
  const fields = ["courierCode", "courierOtherName", "trackingNumber", "trackingUrl", "estimatedDeliveryDate", "deliveryNotes"];
  if (!fields.some((f) => input[f] !== undefined)) throw badRequest("Nothing to update.");

  return withTransaction(async (client) => {
    await lockOrder(client, orderId);
    const current = await lockParcel(client, orderId, parcelId);

    // Final values: the new value when sent, otherwise the stored one.
    let courierCode = current.courier_code;
    if (input.courierCode !== undefined) {
      courierCode = await requireActiveCourier(client, String(input.courierCode).trim());
    }
    const otherSource = input.courierOtherName !== undefined ? input.courierOtherName : current.courier_other_name;
    const otherName = courierOtherName(courierCode, otherSource);
    const trackingNumber = input.trackingNumber !== undefined
      ? normalizeTrackingNumber(input.trackingNumber)
      : current.tracking_number;
    const trackingUrl = input.trackingUrl !== undefined
      ? normalizeTrackingUrl(input.trackingUrl)
      : current.tracking_url;
    const estimated = input.estimatedDeliveryDate !== undefined
      ? normalizeDate(input.estimatedDeliveryDate)
      : current.estimated_delivery_date;
    const notes = input.deliveryNotes !== undefined
      ? optionalText(input.deliveryNotes, MAX_NOTE, "deliveryNotes")
      : current.delivery_notes;

    try {
      await client.query(
        `UPDATE order_shipments
            SET courier_code = $1, courier_other_name = $2, tracking_number = $3,
                tracking_url = $4, estimated_delivery_date = $5, delivery_notes = $6,
                updated_at = CURRENT_TIMESTAMP
          WHERE id = $7`,
        [courierCode, otherName, trackingNumber, trackingUrl, estimated, notes, parcelId]
      );
    } catch (err) {
      throw translateDbError(err);
    }
    return getParcel(client, parcelId);
  });
}

// Moves a parcel to a new status, records the history, and applies the order sync.
async function changeParcelStatus(orderId, parcelId, input, adminId) {
  const status = requireStatus(input.status);
  const description = optionalText(input.description, MAX_DESCRIPTION, "description");
  const location = optionalText(input.location, MAX_LOCATION, "location");

  return withTransaction(async (client) => {
    const order = await lockOrder(client, orderId);
    if (CLOSED_ORDER_STATUSES.includes(order.status)) {
      throw conflict("ORDER_CLOSED", "This order is cancelled or refunded, so its parcels cannot change status.");
    }
    const parcel = await lockParcel(client, orderId, parcelId);
    const lastStage = await lastNormalStage(client, parcelId);
    const problem = transitionProblem(parcel.tracking_status, status, lastStage);
    if (problem) throw conflict("INVALID_TRANSITION", problem);

    await client.query(
      `UPDATE order_shipments
          SET tracking_status = $1::text,
              dispatched_at = CASE WHEN $1::text = 'dispatched' AND dispatched_at IS NULL
                                   THEN CURRENT_TIMESTAMP ELSE dispatched_at END,
              delivered_at = CASE WHEN $1::text = 'delivered' AND delivered_at IS NULL
                                  THEN CURRENT_TIMESTAMP ELSE delivered_at END,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $2`,
      [status, parcelId]
    );
    await client.query(
      `INSERT INTO order_tracking_events (shipment_id, order_id, status, description, location, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [parcelId, orderId, status, description, location, adminId]
    );

    // Every parcel delivered? Counted after the update above, inside this transaction.
    const count = await client.query(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE tracking_status <> 'delivered')::int AS not_delivered
         FROM order_shipments WHERE order_id = $1`,
      [orderId]
    );
    const allDelivered = count.rows[0].total > 0 && count.rows[0].not_delivered === 0;

    const newOrderStatus = orderStatusAfterParcelChange(order.status, status, allDelivered);
    if (newOrderStatus) {
      await client.query(
        "UPDATE orders SET status = $1, updated_at = CURRENT_TIMESTAMP WHERE id = $2",
        [newOrderStatus, orderId]
      );
    }

    return {
      parcel: await getParcel(client, parcelId),
      order: {
        id: orderId,
        status: newOrderStatus || order.status,
        changed: Boolean(newOrderStatus),
        previousStatus: order.status,
      },
    };
  }).then(async (result) => {
    // Customer email, sent only after the change is committed. It never
    // throws, and it never changes the result of the status update.
    result.notification = await notifyParcelStatus(orderId, parcelId, status);
    return result;
  });
}

// The most recent normal stage the parcel reached (ignores delayed and
// delivery_attempted). Used to resume a delayed parcel correctly.
async function lastNormalStage(client, parcelId) {
  const r = await client.query(
    `SELECT status FROM order_tracking_events
      WHERE shipment_id = $1 AND status = ANY($2::text[])
      ORDER BY occurred_at DESC, id DESC LIMIT 1`,
    [parcelId, STAGE_ORDER]
  );
  return r.rows[0] ? r.rows[0].status : null;
}

// Adds a note or location update to a parcel without changing its status.
async function addParcelEvent(orderId, parcelId, input, adminId) {
  const description = requiredText(input.description, MAX_DESCRIPTION, "description");
  const location = optionalText(input.location, MAX_LOCATION, "location");

  return withTransaction(async (client) => {
    await lockOrder(client, orderId);
    const parcel = await lockParcel(client, orderId, parcelId);
    const r = await client.query(
      `INSERT INTO order_tracking_events (shipment_id, order_id, status, description, location, created_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       RETURNING id`,
      [parcelId, orderId, parcel.tracking_status, description, location, adminId]
    );
    const row = await client.query(
      `SELECT ${EVENT_COLUMNS} FROM order_tracking_events e WHERE e.id = $1`,
      [r.rows[0].id]
    );
    return formatEvent(row.rows[0]);
  });
}

module.exports = {
  transitionProblem,
  orderStatusAfterParcelChange,
  PARCEL_STATUSES,
  STAGE_ORDER,
  CLOSED_ORDER_STATUSES,
  transitionProblem,
  orderStatusAfterParcelChange,
  normalizeTrackingNumber,
  normalizeTrackingUrl,
  normalizeDate,
  listCouriers,
  getTracking,
  listParcelEvents,
  createParcel,
  updateParcelDetails,
  changeParcelStatus,
  addParcelEvent,
  progressOf,
  AppError,
};