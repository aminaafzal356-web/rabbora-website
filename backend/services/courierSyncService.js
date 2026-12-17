// Rabbora Living — pulls courier updates for one parcel, when a courier is live.
//
// Rules:
//   * Does nothing unless the courier's adapter is live (switch on, credentials,
//     endpoint and a confirmed format; see services/couriers/base.js).
//     Otherwise it returns mode "manual" and changes nothing.
//   * Courier updates are stored as history events with source = 'courier_api'
//     and the courier's own event id, so the same update is never stored twice.
//   * An event is stored only when its status maps to one of our statuses.
//   * The parcel's headline status is NOT changed automatically. Staff confirm
//     it, so a bad courier response can never move an order on its own.
//   * Errors are recorded as a short code on the parcel. No URL, key or raw
//     response is stored or logged.

const db = require("../config/db");
const { adapterFor } = require("./couriers");

// opts (for tests only): { adapter, env, fetchImpl } replace the real adapter,
// environment and HTTP function. Production calls pass nothing.
async function syncParcelFromCourier(orderId, parcelId, opts = {}) {
  const r = await db.query(
    `SELECT id, order_id, courier_code, tracking_number
       FROM order_shipments WHERE id = $1 AND order_id = $2`,
    [parcelId, orderId]
  );
  const parcel = r.rows[0];
  if (!parcel) return { status: 404, code: "PARCEL_NOT_FOUND", message: "Parcel not found." };

  const env = opts.env || process.env;
  const adapter = opts.adapter || adapterFor(parcel.courier_code);
  const state = adapter ? adapter.liveState(env) : { live: false, reason: "manual-only" };
  if (!adapter || !state.live) {
    return { status: 200, mode: "manual", live: false, reason: state.reason, stored: 0, skipped: 0 };
  }

  let events;
  let skipped;
  try {
    ({ events, skipped } = await adapter.fetchEvents(parcel.tracking_number, { env, fetchImpl: opts.fetchImpl }));
  } catch (err) {
    const code = String((err && err.code) || "COURIER_ERROR").slice(0, 80);
    await db.query(
      "UPDATE order_shipments SET courier_last_checked_at = CURRENT_TIMESTAMP, courier_last_error = $2 WHERE id = $1",
      [parcel.id, code]
    );
    return { status: 200, mode: "courier", live: true, error: code, stored: 0, skipped: 0 };
  }

  let stored = 0;
  let notMapped = 0;
  for (const ev of events) {
    if (!ev.status) {
      notMapped += 1;
      continue;
    }
    const inserted = await db.query(
      `INSERT INTO order_tracking_events
         (shipment_id, order_id, status, description, location, occurred_at, created_by, source, external_ref)
       VALUES ($1, $2, $3, $4, $5, $6, NULL, 'courier_api', $7)
       ON CONFLICT (shipment_id, external_ref) WHERE external_ref IS NOT NULL DO NOTHING
       RETURNING id`,
      [
        parcel.id,
        parcel.order_id,
        ev.status,
        ev.description || `Courier update: ${ev.normalisedStatus.replace(/_/g, " ")}`,
        ev.location,
        ev.occurredAt,
        ev.externalRef,
      ]
    );
    if (inserted.rows[0]) stored += 1;
  }

  await db.query(
    "UPDATE order_shipments SET courier_last_checked_at = CURRENT_TIMESTAMP, courier_last_error = NULL WHERE id = $1",
    [parcel.id]
  );
  return { status: 200, mode: "courier", live: true, stored, skipped: skipped + notMapped };
}

module.exports = { syncParcelFromCourier };