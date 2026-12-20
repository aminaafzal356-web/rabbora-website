// Rabbora Living — customer requests (Phase 2 features 6, 7, 8 and 10).
//   * Delivery instructions  (feature 7)  customer, until the order is dispatched
//   * Delivery rescheduling  (feature 6)  customer asks; staff approve or decline
//   * Issues and complaints  (feature 8)  customer reports; staff resolve
//   * Returns and replacements (feature 10) customer asks; staff move it along
//
// Rules that apply everywhere:
//   * A customer can see and change only their own order. Anyone else gets the same
//     404 as a missing order, so order numbers cannot be probed.
//   * Every write runs in a transaction and locks the rows it changes.
//   * Every state change is checked against the transition tables below.
//   * Customer answers hold only the fields listed in each formatter. No email,
//     phone, address or internal ids of other people.
//   * Nothing here moves money. A return's "refund_recorded" is a record only.

const db = require("../config/db");
const { AppError, validationError } = require("../utils/AppError");
const { withTransaction } = require("../utils/transaction");
const { notifyCustomer } = require("./customerNotificationService");
const { queueSms } = require("./smsNotificationService");
const { recordAdminAction } = require("./adminActivityService");

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/;
const TRACKING_NUMBER_PATTERN = /^[A-Za-z0-9 -]{1,100}$/;

const EDITABLE_ORDER_STATUSES = ["pending", "confirmed", "processing"];
const CLOSED_ORDER_STATUSES = ["cancelled", "refunded"];
const CLOSED_PARCEL_STATUSES = ["delivered", "cancelled", "returned"];
const RESCHEDULE_MAX_DAYS = 30;
const RETURN_WINDOW_DAYS = 30;

const ISSUE_CATEGORIES = ["damaged", "missing_item", "wrong_item", "late", "delivery_driver", "other"];
const ISSUE_STATUSES = ["open", "in_review", "resolved", "closed"];
const RETURN_TYPES = ["return", "replacement"];
const RETURN_STATUSES = ["requested", "approved", "rejected", "item_received", "refund_recorded", "replacement_sent", "closed"];
// Customer-facing wording for each return status. Staff notes are never included.
const RETURN_STATUS_LABEL = Object.freeze({
  requested: "Requested",
  approved: "Approved",
  rejected: "Not approved",
  item_received: "Item received",
  refund_recorded: "Refund recorded",
  replacement_sent: "Replacement sent",
  closed: "Closed",
});
const RESCHEDULE_STATUSES = ["requested", "approved", "declined", "cancelled"];

// Allowed moves. A status not listed here cannot be reached from the current one.
const ISSUE_TRANSITIONS = Object.freeze({
  open: ["in_review", "resolved", "closed"],
  in_review: ["resolved", "closed"],
  resolved: ["closed"],
  closed: [],
});

// item_received is a special case: the next step depends on the request type (see returnNextStates).
const RETURN_TRANSITIONS = Object.freeze({
  requested: ["approved", "rejected"],
  approved: ["item_received"],
  item_received: [],
  rejected: ["closed"],
  refund_recorded: ["closed"],
  replacement_sent: ["closed"],
  closed: [],
});

function fail(status, code, message) {
  return new AppError(status, code, message);
}

// Checks one text field. Returns { value, error }.
function cleanText(raw, field, label, max, required = false) {
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
    return required ? { value: null, error: { field, message: `${label} is required.` } } : { value: null, error: null };
  }
  if (typeof raw !== "string") return { value: null, error: { field, message: `${label} must be text.` } };
  const value = raw.trim();
  if (value.length > max) return { value: null, error: { field, message: `${label} must be ${max} characters or fewer.` } };
  if (CONTROL_CHARACTERS.test(value)) return { value: null, error: { field, message: `${label} contains characters that are not allowed.` } };
  return { value, error: null };
}

// Checks a date the customer asks for: a real YYYY-MM-DD, from tomorrow up to RESCHEDULE_MAX_DAYS ahead.
function checkRequestedDate(raw, now = new Date()) {
  const bad = (message) => ({ value: null, error: { field: "requestedDate", message } });
  if (typeof raw !== "string" || !DATE_PATTERN.test(raw.trim())) return bad("Choose a date in the format YYYY-MM-DD.");
  const value = raw.trim();
  const d = new Date(`${value}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) return bad("Choose a real date.");
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  if (d.getTime() < today + DAY_MS) return bad("The new date must be at least tomorrow.");
  if (d.getTime() > today + RESCHEDULE_MAX_DAYS * DAY_MS) return bad(`The new date must be within ${RESCHEDULE_MAX_DAYS} days.`);
  return { value, error: null };
}

function bodyOf(body) {
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

// Loads an order and checks the caller may act on it. Returns the order row.
// The order, if the signed-in user may use it. Customers see only their own orders.
// Staff may READ any order (ownerOnly false, the default). A customer ACTION
// (ownerOnly true) is allowed only for the customer who placed the order, even
// when the caller is an admin. Staff keep their own admin routes for changes.
async function ownedOrder(runner, orderId, user, { lock = false, ownerOnly = false } = {}) {
  const r = await runner.query(
    `SELECT id, user_id, status, order_number FROM orders WHERE id = $1${lock ? " FOR UPDATE" : ""}`,
    [orderId]
  );
  const order = r.rows[0];
  const isOwner = !!order && order.user_id === user.id;
  const staffMayRead = !ownerOnly && user.role === "admin";
  if (!order || (!isOwner && !staffMayRead)) {
    throw fail(404, "ORDER_NOT_FOUND", "Order not found.");
  }
  return order;
}

// The parcel with this number in the order, or null.
async function parcelByNumber(runner, orderId, parcelNumber, { lock = false } = {}) {
  const r = await runner.query(
    `SELECT id, parcel_number, tracking_status, estimated_delivery_date, delivered_at
       FROM order_shipments WHERE order_id = $1 AND parcel_number = $2${lock ? " FOR UPDATE" : ""}`,
    [orderId, parcelNumber]
  );
  return r.rows[0] || null;
}

function parcelNumberFrom(raw) {
  const n = typeof raw === "string" && /^\d{1,3}$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  return Number.isInteger(n) && n >= 1 && n <= 999 ? n : null;
}

// ---------------------------------------------------------------------------
// Feature 7 — delivery instructions
// ---------------------------------------------------------------------------

async function preferencesFor(orderId, order) {
  const r = await db.query(
    `SELECT instructions, safe_place,
            to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at
       FROM order_delivery_preferences WHERE order_id = $1`,
    [orderId]
  );
  const row = r.rows[0] || {};
  return {
    instructions: row.instructions || null,
    safePlace: row.safe_place || null,
    updatedAt: row.updated_at || null,
    editable: EDITABLE_ORDER_STATUSES.includes(order.status),
  };
}

async function getPreferences(orderId, user) {
  const order = await ownedOrder(db, orderId, user);
  const prefs = await preferencesFor(orderId, order);
  if (prefs.updatedAt) return prefs;
  // No instructions on this order yet: show the account's saved instructions as a
  // suggestion only. Nothing is written to the order until the customer saves it.
  const acc = order.user_id
    ? await db.query(
        "SELECT instructions, safe_place FROM customer_delivery_preferences WHERE user_id = $1",
        [order.user_id]
      )
    : { rows: [] };
  const row = acc.rows[0];
  const suggestion = row && (row.instructions || row.safe_place)
    ? { instructions: row.instructions || null, safePlace: row.safe_place || null }
    : null;
  return { ...prefs, suggestion };
}

async function savePreferences(orderId, user, body) {
  const b = bodyOf(body);
  const errors = [];
  const instructions = cleanText(b.instructions, "instructions", "Delivery instructions", 500);
  const safePlace = cleanText(b.safePlace, "safePlace", "Safe place", 200);
  if (instructions.error) errors.push(instructions.error);
  if (safePlace.error) errors.push(safePlace.error);
  if (errors.length) throw validationError(errors);

  await withTransaction(async (client) => {
    const order = await ownedOrder(client, orderId, user, { lock: true, ownerOnly: true });
    if (!EDITABLE_ORDER_STATUSES.includes(order.status)) {
      throw fail(409, "PREFERENCES_LOCKED", "This order has already been dispatched, so delivery instructions can no longer be changed.");
    }
    await client.query(
      `INSERT INTO order_delivery_preferences (order_id, instructions, safe_place, updated_at)
       VALUES ($1, $2, $3, CURRENT_TIMESTAMP)
       ON CONFLICT (order_id) DO UPDATE
         SET instructions = EXCLUDED.instructions,
             safe_place = EXCLUDED.safe_place,
             updated_at = CURRENT_TIMESTAMP`,
      [orderId, instructions.value, safePlace.value]
    );
  });
  return getPreferences(orderId, user);
}

// Staff view of one order's instructions. No customer contact details are returned.
async function adminPreferences(orderId) {
  const o = await db.query("SELECT id, order_number, status FROM orders WHERE id = $1", [orderId]);
  const order = o.rows[0];
  if (!order) throw fail(404, "ORDER_NOT_FOUND", "Order not found.");
  const prefs = await preferencesFor(orderId, order);
  return { orderNumber: order.order_number, orderStatus: order.status, ...prefs };
}

// ---------------------------------------------------------------------------
// Feature 6 — delivery rescheduling
// ---------------------------------------------------------------------------

function formatReschedule(row) {
  return {
    id: Number(row.id),
    parcelNumber: row.parcel_number === undefined ? undefined : Number(row.parcel_number),
    requestedDate: row.requested_date,
    status: row.status,
    adminNote: row.admin_note || null,
    createdAt: row.created_at,
    decidedAt: row.decided_at || null,
  };
}

const RESCHEDULE_SELECT = `
  SELECT r.id, s.parcel_number,
         to_char(r.requested_date, 'YYYY-MM-DD') AS requested_date,
         r.status, r.admin_note,
         to_char(r.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
         to_char(r.decided_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS decided_at
    FROM delivery_reschedule_requests r
    JOIN order_shipments s ON s.id = r.shipment_id`;

async function listReschedules(orderId, user) {
  await ownedOrder(db, orderId, user);
  const r = await db.query(`${RESCHEDULE_SELECT} WHERE r.order_id = $1 ORDER BY r.created_at DESC, r.id DESC`, [orderId]);
  return r.rows.map(formatReschedule);
}

async function requestReschedule(orderId, parcelNumber, user, body, now = new Date()) {
  const b = bodyOf(body);
  const errors = [];
  const date = checkRequestedDate(b.requestedDate, now);
  if (date.error) errors.push(date.error);
  const note = cleanText(b.customerNote, "customerNote", "Note", 500);
  if (note.error) errors.push(note.error);
  if (errors.length) throw validationError(errors);

  return withTransaction(async (client) => {
    const order = await ownedOrder(client, orderId, user, { lock: true, ownerOnly: true });
    if (CLOSED_ORDER_STATUSES.includes(order.status)) {
      throw fail(409, "ORDER_CLOSED", "This order is closed, so its delivery date cannot be changed.");
    }
    const parcel = await parcelByNumber(client, orderId, parcelNumber, { lock: true });
    if (!parcel) throw fail(404, "PARCEL_NOT_FOUND", "Parcel not found.");
    if (CLOSED_PARCEL_STATUSES.includes(parcel.tracking_status)) {
      throw fail(409, "PARCEL_CLOSED", "This parcel has already been delivered or closed.");
    }
    const open = await client.query(
      "SELECT id FROM delivery_reschedule_requests WHERE shipment_id = $1 AND status = 'requested'",
      [parcel.id]
    );
    if (open.rows[0]) {
      throw fail(409, "RESCHEDULE_ALREADY_REQUESTED", "A new date has already been requested for this parcel and is waiting for a decision.");
    }
    const inserted = await client.query(
      `INSERT INTO delivery_reschedule_requests (order_id, shipment_id, requested_date, customer_note)
       VALUES ($1, $2, $3, $4) RETURNING id`,
      [orderId, parcel.id, date.value, note.value]
    );
    const r = await client.query(`${RESCHEDULE_SELECT} WHERE r.id = $1`, [inserted.rows[0].id]);
    return formatReschedule(r.rows[0]);
  });
}

async function cancelReschedule(orderId, requestId, user) {
  return withTransaction(async (client) => {
    await ownedOrder(client, orderId, user, { lock: true, ownerOnly: true });
    const r = await client.query(
      "SELECT id, status FROM delivery_reschedule_requests WHERE id = $1 AND order_id = $2 FOR UPDATE",
      [requestId, orderId]
    );
    const row = r.rows[0];
    if (!row) throw fail(404, "RESCHEDULE_NOT_FOUND", "Request not found.");
    if (row.status !== "requested") throw fail(409, "RESCHEDULE_NOT_OPEN", "This request has already been decided.");
    await client.query(
      "UPDATE delivery_reschedule_requests SET status = 'cancelled', decided_at = CURRENT_TIMESTAMP WHERE id = $1",
      [requestId]
    );
    const out = await client.query(`${RESCHEDULE_SELECT} WHERE r.id = $1`, [requestId]);
    return formatReschedule(out.rows[0]);
  });
}

// Staff decision. Approving moves the parcel's estimated delivery date to the requested day.
async function decideReschedule(requestId, admin, body) {
  const b = bodyOf(body);
  const errors = [];
  if (b.decision !== "approve" && b.decision !== "decline") {
    errors.push({ field: "decision", message: "Choose approve or decline." });
  }
  const note = cleanText(b.adminNote, "adminNote", "Note", 500);
  if (note.error) errors.push(note.error);
  if (errors.length) throw validationError(errors);

  const result = await withTransaction(async (client) => {
    const r = await client.query(
      `SELECT r.id, r.status, r.requested_date, r.shipment_id, r.order_id, s.tracking_status
         FROM delivery_reschedule_requests r
         JOIN order_shipments s ON s.id = r.shipment_id
        WHERE r.id = $1 FOR UPDATE OF r`,
      [requestId]
    );
    const row = r.rows[0];
    if (!row) throw fail(404, "RESCHEDULE_NOT_FOUND", "Request not found.");
    if (row.status !== "requested") throw fail(409, "RESCHEDULE_NOT_OPEN", "This request has already been decided.");
    const approve = b.decision === "approve";
    if (approve) {
      if (CLOSED_PARCEL_STATUSES.includes(row.tracking_status)) {
        throw fail(409, "PARCEL_CLOSED", "This parcel has already been delivered or closed.");
      }
      await client.query(
        "UPDATE order_shipments SET estimated_delivery_date = $2, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
        [row.shipment_id, row.requested_date]
      );
    }
    await client.query(
      `UPDATE delivery_reschedule_requests
          SET status = $2, admin_note = $3, decided_by = $4, decided_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [requestId, approve ? "approved" : "declined", note.value, admin.id]
    );
    await recordAdminAction(client, {
      actorId: admin.id,
      action: approve ? "reschedule.approve" : "reschedule.decline",
      entityType: "delivery_reschedule_request",
      entityId: requestId,
      orderId: row.order_id,
      details: { to: approve ? "approved" : "declined" },
    });
    const out = await client.query(`${RESCHEDULE_SELECT} WHERE r.id = $1`, [requestId]);
    return { formatted: formatReschedule(out.rows[0]), orderId: row.order_id, approve };
  });

  // After the commit: tell the customer (in the notification centre and, if they agreed, by SMS).
  const o = (await db.query("SELECT user_id, order_number FROM orders WHERE id = $1", [result.orderId])).rows[0];
  if (o && o.user_id) {
    const dedupeKey = `reschedule:${requestId}:decided`;
    await notifyCustomer({
      userId: o.user_id,
      orderId: result.orderId,
      category: "rescheduling",
      title: result.approve ? "Delivery date updated" : "Delivery date request declined",
      body: result.approve
        ? `Your new delivery date for order ${o.order_number} has been approved.`
        : `We could not move the delivery for order ${o.order_number} to the date you asked for. Open your order to see our note.`,
      linkPath: `/order-requests.html?order=${result.orderId}`,
      dedupeKey,
    });
    await queueSms({ userId: o.user_id, orderId: result.orderId, orderNumber: o.order_number, category: "rescheduling", template: "rescheduling", dedupeKey });
  }
  return result.formatted;
}

async function adminListReschedules(status) {
  const params = [];
  let where = "";
  if (status) {
    params.push(status);
    where = `WHERE r.status = $1`;
  }
  const r = await db.query(
    `SELECT r.id, s.parcel_number, o.order_number, o.id AS order_id,
            to_char(r.requested_date, 'YYYY-MM-DD') AS requested_date,
            r.status, r.admin_note,
            to_char(r.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
            to_char(r.decided_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS decided_at
       FROM delivery_reschedule_requests r
       JOIN order_shipments s ON s.id = r.shipment_id
       JOIN orders o ON o.id = r.order_id
       ${where}
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT 200`,
    params
  );
  return r.rows.map((row) => ({ ...formatReschedule(row), orderId: Number(row.order_id), orderNumber: row.order_number }));
}

// ---------------------------------------------------------------------------
// Feature 8 — issues and complaints
// ---------------------------------------------------------------------------

const ISSUE_SELECT = `
  SELECT i.id, s.parcel_number, i.category, i.description, i.status, i.admin_resolution,
         to_char(i.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
         to_char(i.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at,
         to_char(i.resolved_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS resolved_at
    FROM order_issues i
    LEFT JOIN order_shipments s ON s.id = i.shipment_id`;

function formatIssue(row) {
  return {
    id: Number(row.id),
    parcelNumber: row.parcel_number === null || row.parcel_number === undefined ? null : Number(row.parcel_number),
    category: row.category,
    description: row.description,
    status: row.status,
    adminResolution: row.admin_resolution || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    resolvedAt: row.resolved_at || null,
  };
}

async function listIssues(orderId, user) {
  await ownedOrder(db, orderId, user);
  const r = await db.query(`${ISSUE_SELECT} WHERE i.order_id = $1 ORDER BY i.created_at DESC, i.id DESC`, [orderId]);
  return r.rows.map(formatIssue);
}

async function reportIssue(orderId, user, body) {
  const b = bodyOf(body);
  const errors = [];
  if (!ISSUE_CATEGORIES.includes(b.category)) errors.push({ field: "category", message: "Choose a reason from the list." });
  const description = cleanText(b.description, "description", "Description", 2000, true);
  if (description.error) errors.push(description.error);
  else if (description.value && description.value.length < 10) {
    errors.push({ field: "description", message: "Describe the problem in at least 10 characters." });
  }
  let parcelNumber = null;
  if (b.parcelNumber !== undefined && b.parcelNumber !== null && b.parcelNumber !== "") {
    parcelNumber = parcelNumberFrom(b.parcelNumber);
    if (parcelNumber === null) errors.push({ field: "parcelNumber", message: "Choose a parcel from your order." });
  }
  if (errors.length) throw validationError(errors);

  return withTransaction(async (client) => {
    await ownedOrder(client, orderId, user, { lock: true, ownerOnly: true });
    let shipmentId = null;
    if (parcelNumber !== null) {
      const parcel = await parcelByNumber(client, orderId, parcelNumber);
      if (!parcel) throw validationError([{ field: "parcelNumber", message: "Choose a parcel from your order." }]);
      shipmentId = parcel.id;
    }
    const inserted = await client.query(
      `INSERT INTO order_issues (order_id, shipment_id, user_id, category, description)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [orderId, shipmentId, user.id, b.category, description.value]
    );
    const r = await client.query(`${ISSUE_SELECT} WHERE i.id = $1`, [inserted.rows[0].id]);
    return formatIssue(r.rows[0]);
  });
}

async function adminListIssues(status) {
  const params = [];
  let where = "";
  if (status) {
    params.push(status);
    where = "WHERE i.status = $1";
  }
  const r = await db.query(
    `SELECT i.id, s.parcel_number, o.order_number, o.id AS order_id, i.category, i.description, i.status, i.admin_resolution,
            to_char(i.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
            to_char(i.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at,
            to_char(i.resolved_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS resolved_at
       FROM order_issues i
       LEFT JOIN order_shipments s ON s.id = i.shipment_id
       JOIN orders o ON o.id = i.order_id
       ${where}
      ORDER BY i.created_at DESC, i.id DESC
      LIMIT 200`,
    params
  );
  return r.rows.map((row) => ({ ...formatIssue(row), orderId: Number(row.order_id), orderNumber: row.order_number }));
}

async function adminGetIssue(issueId, runner = db) {
  const r = await runner.query(
    `SELECT i.id, s.parcel_number, o.order_number, i.category, i.description, i.status, i.admin_resolution,
            to_char(i.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
            to_char(i.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at,
            to_char(i.resolved_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS resolved_at
       FROM order_issues i
       LEFT JOIN order_shipments s ON s.id = i.shipment_id
       JOIN orders o ON o.id = i.order_id
      WHERE i.id = $1`,
    [issueId]
  );
  if (!r.rows[0]) throw fail(404, "ISSUE_NOT_FOUND", "Issue not found.");
  return { ...formatIssue(r.rows[0]), orderNumber: r.rows[0].order_number };
}

async function adminUpdateIssue(issueId, admin, body) {
  const b = bodyOf(body);
  const errors = [];
  const hasStatus = b.status !== undefined;
  if (hasStatus && !ISSUE_STATUSES.includes(b.status)) errors.push({ field: "status", message: "Choose a status from the list." });
  let resolution = { value: undefined, error: null };
  if (b.adminResolution !== undefined) resolution = cleanText(b.adminResolution, "adminResolution", "Resolution", 2000);
  if (resolution.error) errors.push(resolution.error);
  if (!hasStatus && b.adminResolution === undefined) errors.push({ field: "status", message: "Choose a status or add a resolution." });
  if (errors.length) throw validationError(errors);

  return withTransaction(async (client) => {
    const r = await client.query("SELECT id, status FROM order_issues WHERE id = $1 FOR UPDATE", [issueId]);
    const row = r.rows[0];
    if (!row) throw fail(404, "ISSUE_NOT_FOUND", "Issue not found.");
    const next = hasStatus ? b.status : row.status;
    if (next !== row.status && !(ISSUE_TRANSITIONS[row.status] || []).includes(next)) {
      throw fail(409, "ISSUE_TRANSITION_NOT_ALLOWED", `An issue that is ${row.status} cannot be changed to ${next}.`);
    }
    const setResolution = b.adminResolution !== undefined;
    await client.query(
      `UPDATE order_issues
          SET status = $2::varchar,
              admin_resolution = CASE WHEN $3::boolean THEN $4::varchar ELSE admin_resolution END,
              resolved_at = CASE WHEN $2::varchar IN ('resolved', 'closed') THEN COALESCE(resolved_at, CURRENT_TIMESTAMP) ELSE NULL END,
              resolved_by = CASE WHEN $2::varchar IN ('resolved', 'closed') THEN $5::integer ELSE NULL END,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [issueId, next, setResolution, resolution.value === undefined ? null : resolution.value, admin.id]
    );
    return adminGetIssue(issueId, client);
  });
}

// ---------------------------------------------------------------------------
// Feature 10 — returns and replacements
// ---------------------------------------------------------------------------

// Next states for a return. item_received leads to refund_recorded for a return,
// and to replacement_sent for a replacement.
function returnNextStates(row) {
  if (row.status === "item_received") {
    return [row.request_type === "return" ? "refund_recorded" : "replacement_sent"];
  }
  return RETURN_TRANSITIONS[row.status] || [];
}

function formatReturn(row) {
  return {
    id: Number(row.id),
    requestType: row.request_type,
    reason: row.reason,
    status: row.status,
    courierTrackingNumber: row.courier_tracking_number || null,
    adminNote: row.admin_note || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const RETURN_SELECT = `
  SELECT id, request_type, reason, status, courier_tracking_number, admin_note,
         to_char(created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
         to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at
    FROM order_returns`;

async function listReturns(orderId, user) {
  await ownedOrder(db, orderId, user);
  const r = await db.query(`${RETURN_SELECT} WHERE order_id = $1 ORDER BY created_at DESC, id DESC`, [orderId]);
  return r.rows.map(formatReturn);
}

async function requestReturn(orderId, user, body, now = new Date()) {
  const b = bodyOf(body);
  const errors = [];
  if (!RETURN_TYPES.includes(b.requestType)) errors.push({ field: "requestType", message: "Choose a return or a replacement." });
  const reason = cleanText(b.reason, "reason", "Reason", 1000, true);
  if (reason.error) errors.push(reason.error);
  else if (reason.value && reason.value.length < 10) errors.push({ field: "reason", message: "Give the reason in at least 10 characters." });
  if (errors.length) throw validationError(errors);

  return withTransaction(async (client) => {
    const order = await ownedOrder(client, orderId, user, { lock: true, ownerOnly: true });
    if (order.status !== "delivered") {
      throw fail(409, "RETURN_NOT_ELIGIBLE", "A return or replacement can be requested once the order has been delivered.");
    }
    const windowStart = new Date(now.getTime() - RETURN_WINDOW_DAYS * DAY_MS).toISOString();
    const delivered = await client.query(
      `SELECT 1 FROM order_shipments
        WHERE order_id = $1 AND tracking_status = 'delivered' AND delivered_at >= $2 LIMIT 1`,
      [orderId, windowStart]
    );
    if (!delivered.rows[0]) {
      throw fail(409, "RETURN_WINDOW_CLOSED", `Returns must be requested within ${RETURN_WINDOW_DAYS} days of delivery.`);
    }
    const open = await client.query(
      "SELECT id FROM order_returns WHERE order_id = $1 AND status IN ('requested', 'approved', 'item_received')",
      [orderId]
    );
    if (open.rows[0]) {
      throw fail(409, "RETURN_ALREADY_OPEN", "A return or replacement for this order is already in progress.");
    }
    const inserted = await client.query(
      "INSERT INTO order_returns (order_id, user_id, request_type, reason) VALUES ($1, $2, $3, $4) RETURNING id",
      [orderId, user.id, b.requestType, reason.value]
    );
    const r = await client.query(`${RETURN_SELECT} WHERE id = $1`, [inserted.rows[0].id]);
    return formatReturn(r.rows[0]);
  });
}

async function adminListReturns(status) {
  const params = [];
  let where = "";
  if (status) {
    params.push(status);
    where = "WHERE r.status = $1";
  }
  const r = await db.query(
    `SELECT r.id, r.request_type, r.reason, r.status, r.courier_tracking_number, r.admin_note,
            to_char(r.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at,
            to_char(r.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at,
            o.order_number, o.id AS order_id
       FROM order_returns r
       JOIN orders o ON o.id = r.order_id
       ${where}
      ORDER BY r.created_at DESC, r.id DESC
      LIMIT 200`,
    params
  );
  return r.rows.map((row) => ({ ...formatReturn(row), orderId: Number(row.order_id), orderNumber: row.order_number }));
}

async function adminUpdateReturn(returnId, admin, body) {
  const b = bodyOf(body);
  const errors = [];
  const hasStatus = b.status !== undefined;
  if (hasStatus && !RETURN_STATUSES.includes(b.status)) errors.push({ field: "status", message: "Choose a status from the list." });
  const note = b.adminNote === undefined ? { value: undefined, error: null } : cleanText(b.adminNote, "adminNote", "Note", 1000);
  if (note.error) errors.push(note.error);
  let tracking = { value: undefined, error: null };
  if (b.courierTrackingNumber !== undefined && b.courierTrackingNumber !== null && b.courierTrackingNumber !== "") {
    if (typeof b.courierTrackingNumber !== "string" || !TRACKING_NUMBER_PATTERN.test(b.courierTrackingNumber.trim())) {
      errors.push({ field: "courierTrackingNumber", message: "Tracking number may only contain letters, numbers, spaces and hyphens (up to 100)." });
    } else {
      tracking = { value: b.courierTrackingNumber.trim(), error: null };
    }
  } else if (b.courierTrackingNumber === null || b.courierTrackingNumber === "") {
    tracking = { value: null, error: null };
  }
  if (!hasStatus && b.adminNote === undefined && b.courierTrackingNumber === undefined) {
    errors.push({ field: "status", message: "Choose a status, a note or a tracking number." });
  }
  if (errors.length) throw validationError(errors);

  const result = await withTransaction(async (client) => {
    const r = await client.query("SELECT id, request_type, status, user_id, order_id FROM order_returns WHERE id = $1 FOR UPDATE", [returnId]);
    const row = r.rows[0];
    if (!row) throw fail(404, "RETURN_NOT_FOUND", "Return request not found.");
    const next = hasStatus ? b.status : row.status;
    if (next !== row.status && !returnNextStates(row).includes(next)) {
      throw fail(409, "RETURN_TRANSITION_NOT_ALLOWED", `A return that is ${row.status} cannot be changed to ${next}.`);
    }
    await client.query(
      `UPDATE order_returns
          SET status = $2,
              admin_note = CASE WHEN $3::boolean THEN $4 ELSE admin_note END,
              courier_tracking_number = CASE WHEN $5::boolean THEN $6 ELSE courier_tracking_number END,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [
        returnId,
        next,
        note.value !== undefined,
        note.value === undefined ? null : note.value,
        tracking.value !== undefined,
        tracking.value === undefined ? null : tracking.value,
      ]
    );
    await recordAdminAction(client, {
      actorId: admin.id,
      action: "return.update",
      entityType: "order_return",
      entityId: returnId,
      orderId: row.order_id,
      details: { from: row.status, to: next },
    });
    const out = await client.query(`${RETURN_SELECT} WHERE id = $1`, [returnId]);
    return { formatted: formatReturn(out.rows[0]), userId: row.user_id, orderId: row.order_id, next, from: row.status };
  });

  // After the commit: tell the customer about the new status (no staff notes).
  if (result.from !== result.next && result.userId) {
    const o = (await db.query("SELECT order_number FROM orders WHERE id = $1", [result.orderId])).rows[0];
    const label = RETURN_STATUS_LABEL[result.next] || "Updated";
    const orderPart = o ? `order ${o.order_number}` : "your order";
    await notifyCustomer({
      userId: result.userId,
      orderId: result.orderId,
      category: "return_replacement",
      title: `Return or replacement: ${label}`,
      body: `The status of your return or replacement for ${orderPart} is now: ${label}.`,
      linkPath: `/order-requests.html?order=${result.orderId}`,
      dedupeKey: `return:${returnId}:${result.next}`,
    });
  }
  return result.formatted;
}

module.exports = {
  // customer
  getPreferences,
  savePreferences,
  listReschedules,
  requestReschedule,
  cancelReschedule,
  listIssues,
  reportIssue,
  listReturns,
  requestReturn,
  // staff
  adminPreferences,
  adminListReschedules,
  decideReschedule,
  adminListIssues,
  adminGetIssue,
  adminUpdateIssue,
  adminListReturns,
  adminUpdateReturn,
  // pure helpers (tested directly)
  cleanText,
  checkRequestedDate,
  returnNextStates,
  ISSUE_TRANSITIONS,
  RETURN_TRANSITIONS,
  ISSUE_CATEGORIES,
  RETURN_TYPES,
  RETURN_STATUSES,
  ISSUE_STATUSES,
  RESCHEDULE_STATUSES,
  RESCHEDULE_MAX_DAYS,
  RETURN_WINDOW_DAYS,
  parcelNumberFrom,
  // shared ownership checks (used by proof of delivery too)
  ownedOrder,
  parcelByNumber,
};