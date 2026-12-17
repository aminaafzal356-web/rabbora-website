// Rabbora Living — parcel location for the live delivery map (Phase 2, feature 1).
//
// Positions are stored in order_parcel_locations (database/order_tracking_parcel_locations.sql).
// The only permitted source is a verified courier location API (source =
// 'courier_api'). Rabbora staff do not enter positions, and nothing simulates
// them. No courier location feed is verified yet (see services/liveLocationFeeds.js),
// so no position is stored or shown today.
//
// Customer rules:
// - A position is shown only while the parcel is "out_for_delivery".
// - A position older than MAX_AGE_MS is not shown.
// - Only latitude, longitude, the time it was recorded and the accuracy go out.
//   No address, name, email, or internal ids.

const db = require("../config/db");
const { AppError, validationError } = require("../utils/AppError");
const { NOT_FOUND_CODE, NOT_FOUND_MESSAGE } = require("./customerTrackingService");

const MAX_AGE_MS = 12 * 60 * 60 * 1000; // a position older than 12 hours is not shown
const MAX_FUTURE_MS = 5 * 60 * 1000; // allow small clock differences only
const MAX_ACCURACY_M = 100000;
const OPEN_FOR_MAP = "out_for_delivery";
const CLOSED_PARCEL_STATUSES = ["delivered", "cancelled", "returned"];
const CLOSED_ORDER_STATUSES = ["cancelled", "refunded"];
const COORDINATE_PATTERN = /^-?\d{1,3}(\.\d{1,6})?$/;

function fieldError(field, message) {
  return { field, message };
}

// Accepts a number or a plain decimal string. Returns a finite number rounded
// to 6 decimal places, or null when the value is not a usable coordinate.
function parseCoordinate(value, min, max) {
  let n;
  if (typeof value === "number") {
    n = value;
  } else if (typeof value === "string" && COORDINATE_PATTERN.test(value.trim())) {
    n = Number(value.trim());
  } else {
    return null;
  }
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return Math.round(n * 1e6) / 1e6;
}

// Checks one position. Throws a VALIDATION_ERROR with field messages, or
// returns the cleaned values. `now` is passed in so tests can fix the time.
function validateCoordinates(input, now = new Date()) {
  const b = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const errors = [];

  const latitude = parseCoordinate(b.latitude, -90, 90);
  if (latitude === null) errors.push(fieldError("latitude", "Enter a latitude between -90 and 90."));

  const longitude = parseCoordinate(b.longitude, -180, 180);
  if (longitude === null) errors.push(fieldError("longitude", "Enter a longitude between -180 and 180."));

  if (latitude !== null && longitude !== null && latitude === 0 && longitude === 0) {
    errors.push(fieldError("latitude", "This position is not valid. Check the coordinates."));
  }

  let accuracyM = null;
  if (b.accuracyM !== undefined && b.accuracyM !== null && b.accuracyM !== "") {
    const a = typeof b.accuracyM === "string" && /^\d+$/.test(b.accuracyM) ? Number(b.accuracyM) : b.accuracyM;
    if (Number.isInteger(a) && a >= 0 && a <= MAX_ACCURACY_M) {
      accuracyM = a;
    } else {
      errors.push(fieldError("accuracyM", "Accuracy must be a whole number of metres."));
    }
  }

  let recordedAt = null;
  if (typeof b.recordedAt !== "string" || !b.recordedAt.trim()) {
    errors.push(fieldError("recordedAt", "Enter the time the position was recorded."));
  } else {
    const t = new Date(b.recordedAt.trim()).getTime();
    if (!Number.isFinite(t)) {
      errors.push(fieldError("recordedAt", "Enter a valid date and time."));
    } else if (t > now.getTime() + MAX_FUTURE_MS) {
      errors.push(fieldError("recordedAt", "The time cannot be in the future."));
    } else if (t < now.getTime() - MAX_AGE_MS) {
      errors.push(fieldError("recordedAt", "The position is more than 12 hours old and cannot be recorded."));
    } else {
      recordedAt = new Date(t);
    }
  }

  if (errors.length) throw validationError(errors);
  return { latitude, longitude, accuracyM, recordedAt };
}

// The position a customer may see, or the reason there is none.
// Pure: takes the latest row (or null) and the current time.
function customerView(parcelStatus, latest, now = new Date()) {
  if (parcelStatus !== OPEN_FOR_MAP) {
    return { available: false, reason: "not_out_for_delivery", position: null };
  }
  if (!latest) {
    return { available: false, reason: "no_position", position: null };
  }
  const recorded = new Date(latest.recorded_at);
  if (now.getTime() - recorded.getTime() > MAX_AGE_MS) {
    return { available: false, reason: "stale", position: null };
  }
  return {
    available: true,
    reason: null,
    position: {
      latitude: Number(latest.latitude),
      longitude: Number(latest.longitude),
      accuracyM: latest.accuracy_m === null ? null : Number(latest.accuracy_m),
      recordedAt: recorded.toISOString(),
    },
  };
}

const REASON_MESSAGES = {
  not_out_for_delivery: "The map is shown while your parcel is out for delivery.",
  no_position: "A position is not available for this parcel yet. Your tracking history below is still up to date.",
  stale: "The last recorded position is too old to show. Your tracking history below is still up to date.",
};

async function latestRowFor(orderId, parcelNumber) {
  const r = await db.query(
    `SELECT s.id AS parcel_id, s.tracking_status, l.latitude, l.longitude, l.accuracy_m, l.recorded_at
       FROM order_shipments s
       LEFT JOIN LATERAL (
         SELECT pl.latitude, pl.longitude, pl.accuracy_m, pl.recorded_at
           FROM order_parcel_locations pl
          WHERE pl.shipment_id = s.id
          ORDER BY pl.recorded_at DESC, pl.id DESC
          LIMIT 1
       ) l ON TRUE
      WHERE s.order_id = $1 AND s.parcel_number = $2`,
    [orderId, parcelNumber]
  );
  return r.rows[0] || null;
}

function answerFor(row, now) {
  const view = customerView(row.tracking_status, row.latitude === null ? null : row, now);
  return {
    available: view.available,
    reason: view.reason,
    message: view.available ? null : REASON_MESSAGES[view.reason],
    position: view.position,
  };
}

// Guest: order number and email were checked by the caller's route.
async function forGuest(orderNumber, email, parcelNumber, now = new Date()) {
  const found = await db.query(
    "SELECT id FROM orders WHERE order_number = $1 AND lower(customer_email) = $2",
    [orderNumber, email]
  );
  if (!found.rows[0]) throw new AppError(404, NOT_FOUND_CODE, NOT_FOUND_MESSAGE);
  const row = await latestRowFor(found.rows[0].id, parcelNumber);
  if (!row) throw new AppError(404, NOT_FOUND_CODE, NOT_FOUND_MESSAGE);
  return answerFor(row, now);
}

// Signed in: own order, or any order for an admin. Someone else's order gives the same 404.
async function forOwner(user, orderId, parcelNumber, now = new Date()) {
  const found = await db.query("SELECT id, user_id FROM orders WHERE id = $1", [orderId]);
  const order = found.rows[0];
  if (!order || (order.user_id !== user.id && user.role !== "admin")) {
    throw new AppError(404, NOT_FOUND_CODE, NOT_FOUND_MESSAGE);
  }
  const row = await latestRowFor(orderId, parcelNumber);
  if (!row) throw new AppError(404, NOT_FOUND_CODE, NOT_FOUND_MESSAGE);
  return answerFor(row, now);
}

module.exports = {
  validateCoordinates,
  customerView,
  forGuest,
  forOwner,
  MAX_AGE_MS,
  OPEN_FOR_MAP,
  REASON_MESSAGES,
};