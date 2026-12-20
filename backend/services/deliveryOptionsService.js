// Rabbora Living — premium delivery services (Phase 4, feature 8).
//
//   * Admins create and edit delivery services with a price, a minimum order value
//     and a list of postcode areas. Every change is written to the admin audit trail.
//   * A customer sees a service only when ALL of these are true:
//       - the admin has made it active,
//       - the order's subtotal meets its minimum,
//       - the order's postcode starts with one of its postcode prefixes
//         (an empty list means every UK postcode).
//     Unavailable or inactive services are never returned to the customer.
//   * The customer can choose one service while the order is still editable
//     (pending, confirmed or processing). The label and price are copied onto the
//     order at that moment, so later admin edits never change a past choice.
//   * Choosing a service does NOT change the order total or charge anything. The
//     recorded price is shown to the customer and staff; adding it to the payment
//     needs a separate checkout change and is not part of this file.

const db = require("../config/db");
const { AppError, validationError } = require("../utils/AppError");
const { withTransaction } = require("../utils/transaction");
const { ownedOrder } = require("./customerRequestsService");
const { recordAdminAction } = require("./adminActivityService");

const CODE_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;
const PREFIX_PATTERN = /^[A-Z]{1,2}[0-9][A-Z0-9]?$|^[A-Z]{1,2}$/;
const EDITABLE_ORDER_STATUSES = ["pending", "confirmed", "processing"];
const MAX_PRICE_PENCE = 50000; // £500
const MAX_MIN_ORDER_PENCE = 1000000; // £10,000
const MAX_PREFIXES = 50;

function bodyOf(body) {
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

function text(raw, field, label, max, required) {
  if (raw === undefined || raw === null || (typeof raw === "string" && !raw.trim())) {
    return required ? { value: null, error: { field, message: `${label} is required.` } } : { value: null, error: null };
  }
  if (typeof raw !== "string") return { value: null, error: { field, message: `${label} must be text.` } };
  const value = raw.trim();
  if (value.length > max) return { value: null, error: { field, message: `${label} must be ${max} characters or fewer.` } };
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(value)) {
    return { value: null, error: { field, message: `${label} contains characters that are not allowed.` } };
  }
  return { value, error: null };
}

function whole(raw, field, label, max) {
  const n = typeof raw === "string" && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  if (!Number.isInteger(n) || n < 0 || n > max) {
    return { value: null, error: { field, message: `${label} must be a whole number of pence from 0 to ${max}.` } };
  }
  return { value: n, error: null };
}

// Postcode areas such as "SW", "SW1", "E1A". Stored in upper case.
function prefixesFrom(raw) {
  if (raw === undefined || raw === null || raw === "") return { value: [], error: null };
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : null;
  if (!list) return { value: null, error: { field: "postcodePrefixes", message: "Postcode areas must be a list." } };
  const cleaned = list.map((p) => String(p).replace(/\s+/g, "").toUpperCase()).filter(Boolean);
  if (cleaned.length > MAX_PREFIXES) return { value: null, error: { field: "postcodePrefixes", message: `Use ${MAX_PREFIXES} postcode areas or fewer.` } };
  const bad = cleaned.find((p) => !PREFIX_PATTERN.test(p));
  if (bad) return { value: null, error: { field: "postcodePrefixes", message: "Each postcode area must look like SW or SW1." } };
  return { value: [...new Set(cleaned)], error: null };
}

function checkInput(b, { requireCode }) {
  const errors = [];
  let code = { value: undefined, error: null };
  if (requireCode || b.code !== undefined) {
    if (typeof b.code !== "string" || !CODE_PATTERN.test(b.code.trim())) {
      errors.push({ field: "code", message: "Code: lower-case letters, numbers and underscores, starting with a letter (2–40 characters)." });
    } else code = { value: b.code.trim(), error: null };
  }
  const label = text(b.label, "label", "Name", 80, true);
  if (label.error) errors.push(label.error);
  const description = text(b.description, "description", "Description", 300, false);
  if (description.error) errors.push(description.error);
  const price = whole(b.pricePence, "pricePence", "Price", MAX_PRICE_PENCE);
  if (price.error) errors.push(price.error);
  const minOrder = b.minOrderPence === undefined || b.minOrderPence === "" ? { value: 0, error: null } : whole(b.minOrderPence, "minOrderPence", "Minimum order", MAX_MIN_ORDER_PENCE);
  if (minOrder.error) errors.push(minOrder.error);
  const prefixes = prefixesFrom(b.postcodePrefixes);
  if (prefixes.error) errors.push(prefixes.error);
  if (typeof b.active !== "boolean" && b.active !== undefined) errors.push({ field: "active", message: "Choose on or off." });
  if (errors.length) throw validationError(errors);
  return {
    code: code.value,
    label: label.value,
    description: description.value,
    pricePence: price.value,
    minOrderPence: minOrder.value,
    postcodePrefixes: prefixes.value,
    active: b.active === true,
  };
}

function formatAdmin(row) {
  return {
    id: Number(row.id),
    code: row.code,
    label: row.label,
    description: row.description || null,
    pricePence: Number(row.price_pence),
    minOrderPence: Number(row.min_order_pence),
    postcodePrefixes: row.postcode_prefixes || [],
    active: row.active === true,
    updatedAt: row.updated_at,
  };
}

const OPTION_SELECT = `
  SELECT id, code, label, description, price_pence, min_order_pence, postcode_prefixes, active,
         to_char(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS updated_at
    FROM delivery_service_options`;

async function adminList() {
  const r = await db.query(`${OPTION_SELECT} ORDER BY active DESC, label ASC, id ASC`);
  return r.rows.map(formatAdmin);
}

async function adminCreate(admin, body) {
  const v = checkInput(bodyOf(body), { requireCode: true });
  return withTransaction(async (client) => {
    let row;
    try {
      const r = await client.query(
        `INSERT INTO delivery_service_options
           (code, label, description, price_pence, min_order_pence, postcode_prefixes, active, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING id`,
        [v.code, v.label, v.description, v.pricePence, v.minOrderPence, v.postcodePrefixes, v.active, admin.id]
      );
      row = r.rows[0];
    } catch (err) {
      if (err && err.code === "23505") throw new AppError(409, "CODE_TAKEN", "Another delivery service already uses this code.");
      throw err;
    }
    await recordAdminAction(client, {
      actorId: admin.id,
      action: "delivery_option.create",
      entityType: "delivery_service_option",
      entityId: row.id,
      details: { to: v.active ? "active" : "inactive" },
    });
    const out = await client.query(`${OPTION_SELECT} WHERE id = $1`, [row.id]);
    return formatAdmin(out.rows[0]);
  });
}

async function adminUpdate(admin, optionId, body) {
  const v = checkInput(bodyOf(body), { requireCode: false });
  return withTransaction(async (client) => {
    const cur = await client.query("SELECT id, active FROM delivery_service_options WHERE id = $1 FOR UPDATE", [optionId]);
    const before = cur.rows[0];
    if (!before) throw new AppError(404, "OPTION_NOT_FOUND", "Delivery service not found.");
    await client.query(
      `UPDATE delivery_service_options
          SET label = $2, description = $3, price_pence = $4, min_order_pence = $5,
              postcode_prefixes = $6, active = $7, updated_at = CURRENT_TIMESTAMP, updated_by = $8
        WHERE id = $1`,
      [optionId, v.label, v.description, v.pricePence, v.minOrderPence, v.postcodePrefixes, v.active, admin.id]
    );
    await recordAdminAction(client, {
      actorId: admin.id,
      action: "delivery_option.update",
      entityType: "delivery_service_option",
      entityId: optionId,
      details: { from: before.active ? "active" : "inactive", to: v.active ? "active" : "inactive" },
    });
    const out = await client.query(`${OPTION_SELECT} WHERE id = $1`, [optionId]);
    return formatAdmin(out.rows[0]);
  });
}

// Is one active option open to this order? Returns true/false.
function eligible(option, order) {
  if (!option.active) return false;
  if (order.subtotalPence < Number(option.min_order_pence)) return false;
  const prefixes = option.postcode_prefixes || [];
  if (!prefixes.length) return true;
  const postcode = String(order.postcode || "").replace(/\s+/g, "").toUpperCase();
  return prefixes.some((p) => postcode.startsWith(p));
}

function formatCustomerOption(option) {
  return {
    id: Number(option.id),
    label: option.label,
    description: option.description || null,
    pricePence: Number(option.price_pence),
  };
}

async function loadOrderForOptions(runner, orderId, user, { lock = false, ownerOnly = false } = {}) {
  const order = await ownedOrder(runner, orderId, user, { lock, ownerOnly });
  const r = await runner.query(
    `SELECT o.id, o.status, ROUND(o.subtotal * 100)::int AS subtotal_pence,
            o.shipping_address->>'postcode' AS postcode
       FROM orders o WHERE o.id = $1`,
    [orderId]
  );
  const row = r.rows[0];
  return {
    id: order.id,
    status: order.status,
    subtotalPence: Number(row.subtotal_pence),
    postcode: row.postcode || "",
  };
}

// The customer's view: the eligible services and the current choice. Never inactive ones.
async function customerOptions(orderId, user) {
  const order = await loadOrderForOptions(db, orderId, user);
  const r = await db.query(`${OPTION_SELECT} WHERE active = TRUE ORDER BY price_pence ASC, id ASC`);
  const offered = r.rows.filter((o) => eligible(o, order)).map(formatCustomerOption);
  const sel = await db.query(
    "SELECT option_id, label_snapshot, price_pence_snapshot FROM order_delivery_selections WHERE order_id = $1",
    [orderId]
  );
  const s = sel.rows[0];
  return {
    editable: EDITABLE_ORDER_STATUSES.includes(order.status),
    options: offered,
    selected: s
      ? { id: s.option_id === null ? null : Number(s.option_id), label: s.label_snapshot, pricePence: Number(s.price_pence_snapshot) }
      : null,
  };
}

// A service id from the request: a positive whole number, or null when none is chosen.
function optionIdFrom(raw) {
  if (raw === undefined || raw === null || raw === "") return null;
  const id = typeof raw === "string" && /^\d{1,12}$/.test(raw) ? Number(raw) : raw;
  if (!Number.isInteger(id) || id <= 0) {
    throw validationError([{ field: "optionId", message: "Choose a delivery service from the list." }]);
  }
  return id;
}

// The price of one service for one order, read from the database (never from the
// request). Used at checkout and when a customer changes the choice on an order.
async function checkoutPremium(runner, optionId, { subtotalPence, postcode }) {
  const r = await runner.query(`${OPTION_SELECT} WHERE id = $1`, [optionId]);
  const row = r.rows[0];
  if (!row || !eligible(row, { subtotalPence, postcode: postcode || "" })) {
    throw new AppError(409, "DELIVERY_OPTION_UNAVAILABLE", "That delivery service is not available for this order.");
  }
  return { id: Number(row.id), label: row.label, pricePence: Number(row.price_pence) };
}

// Records the customer's choice. optionId null clears it. The order total changes
// by the difference, so the amount the customer pays always matches the order.
// Allowed only before payment has started; afterwards the amount is fixed.
async function customerSelect(orderId, user, body) {
  const b = bodyOf(body);
  const optionId = optionIdFrom(b.optionId);
  await withTransaction(async (client) => {
    const order = await loadOrderForOptions(client, orderId, user, { lock: true, ownerOnly: true });
    if (!EDITABLE_ORDER_STATUSES.includes(order.status)) {
      throw new AppError(409, "DELIVERY_OPTION_LOCKED", "This order has already been dispatched, so its delivery service can no longer be changed.");
    }
    const money = await client.query(
      `SELECT ROUND(total * 100)::int AS total_pence, ROUND(shipping * 100)::int AS shipping_pence,
              payment_status, awaiting_payment, stripe_checkout_session_id, stripe_payment_intent_id
         FROM orders WHERE id = $1`,
      [orderId]
    );
    const m = money.rows[0];
    if (m.payment_status !== "unpaid" || m.awaiting_payment || m.stripe_checkout_session_id || m.stripe_payment_intent_id) {
      throw new AppError(409, "PAYMENT_STARTED", "Payment has already started for this order, so its delivery service can no longer be changed.");
    }
    const prev = await client.query("SELECT price_pence_snapshot FROM order_delivery_selections WHERE order_id = $1", [orderId]);
    const oldPremium = prev.rows[0] ? Number(prev.rows[0].price_pence_snapshot) : 0;

    let option = null;
    if (optionId !== null) {
      option = await checkoutPremium(client, optionId, { subtotalPence: order.subtotalPence, postcode: order.postcode });
    }
    const newPremium = option ? option.pricePence : 0;
    const newTotalPence = Number(m.total_pence) - oldPremium + newPremium;
    const newShippingPence = Number(m.shipping_pence) - oldPremium + newPremium;
    await client.query(
      "UPDATE orders SET total = $2, shipping = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $1",
      [orderId, (newTotalPence / 100).toFixed(2), (newShippingPence / 100).toFixed(2)]
    );
    if (!option) {
      await client.query("DELETE FROM order_delivery_selections WHERE order_id = $1", [orderId]);
      return;
    }
    await client.query(
      `INSERT INTO order_delivery_selections (order_id, option_id, label_snapshot, price_pence_snapshot, selected_at)
       VALUES ($1, $2, $3, $4, CURRENT_TIMESTAMP)
       ON CONFLICT (order_id) DO UPDATE
         SET option_id = EXCLUDED.option_id,
             label_snapshot = EXCLUDED.label_snapshot,
             price_pence_snapshot = EXCLUDED.price_pence_snapshot,
             selected_at = CURRENT_TIMESTAMP`,
      [orderId, option.id, option.label, option.pricePence]
    );
  });
  // Read after the commit, so the answer shows the saved choice.
  return customerOptions(orderId, user);
}

// For the admin order view: the chosen service of one order, or null.
async function selectionForOrder(orderId) {
  const r = await db.query(
    "SELECT label_snapshot, price_pence_snapshot FROM order_delivery_selections WHERE order_id = $1",
    [orderId]
  );
  const s = r.rows[0];
  return s ? { label: s.label_snapshot, pricePence: Number(s.price_pence_snapshot), includedInTotal: true } : null;
}

module.exports = {
  adminList,
  adminCreate,
  adminUpdate,
  customerOptions,
  customerSelect,
  selectionForOrder,
  checkoutPremium,
  optionIdFrom,
  // pure helpers (tested directly)
  checkInput,
  prefixesFrom,
  eligible,
};