// Rabbora Living — order tracking for customers (Part 3).
// Public lookup: the customer gives an order number AND the email address
// used for that order. Both are checked here on the server, in one
// parameterised query. Only customer-safe fields are returned.
//
// Never returned: internal ids, who recorded an event, admin delivery notes,
// payment details, customer details, or anything from other orders.
// Event descriptions and locations are the shipment updates recorded by the
// Rabbora team (they are the tracking history the customer is meant to see).
//
// Every failure (unknown order number, wrong email, or both) gives the same
// answer, so the page cannot be used to learn whether an order number exists.

const db = require("../config/db");
const { progressOf } = require("./orderTrackingService");
const { AppError } = require("../utils/AppError");

const NOT_FOUND_CODE = "TRACKING_NOT_FOUND";
const NOT_FOUND_MESSAGE =
  "We couldn't find an order with those details. Check the order number and email address and try again.";

// Customer wording for the order status (orders.status) and parcel status.
const ORDER_LABELS = {
  pending: "Received",
  confirmed: "Confirmed",
  processing: "Processing",
  shipped: "Shipped",
  delivered: "Delivered",
  cancelled: "Cancelled",
  refunded: "Refunded",
};

const PARCEL_LABELS = {
  order_placed: "Order placed",
  order_confirmed: "Confirmed",
  processing: "Processing",
  dispatched: "Dispatched",
  in_transit: "In transit",
  out_for_delivery: "Out for delivery",
  delivered: "Delivered",
  cancelled: "Cancelled",
  returned: "Returned",
};

// Customer-safe shape of one event in a parcel's history.
function formatCustomerEvent(row) {
  return {
    status: row.status,
    statusLabel: PARCEL_LABELS[row.status] || row.status,
    description: row.description || null,
    location: row.location || null,
    occurredAt: row.occurred_at,
  };
}

// Customer-safe shape of one parcel. Built field by field, so a new column
// added to order_shipments is never sent by accident.
function formatCustomerParcel(row, events) {
  return {
    parcelNumber: Number(row.parcel_number),
    courier: {
      name: row.courier_name,
      otherName: row.courier_other_name || null,
    },
    trackingNumber: row.tracking_number || null,
    trackingUrl: row.tracking_url || null,
    status: row.tracking_status,
    statusLabel: PARCEL_LABELS[row.tracking_status] || row.tracking_status,
    dispatchedAt: row.dispatched_at || null,
    estimatedDeliveryDate: row.estimated_delivery_date || null,
    deliveredAt: row.delivered_at || null,
    events: events.map(formatCustomerEvent),
  };
}

// Looks up one order by order number AND email, then its parcels and history.
// Throws TRACKING_NOT_FOUND (404) when the pair does not match an order.
async function findOrderTracking(orderNumber, email) {
  const found = await db.query(
    `SELECT o.id, o.order_number, o.status,
            to_char(o.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS placed_at
       FROM orders o
      WHERE o.order_number = $1
        AND lower(o.customer_email) = $2`,
    [orderNumber, email]
  );
  const order = found.rows[0];
  if (!order) throw new AppError(404, NOT_FOUND_CODE, NOT_FOUND_MESSAGE);

  const orderId = Number(order.id);

  const parcelRows = await db.query(
    `SELECT s.id, s.parcel_number, s.courier_other_name, s.tracking_number, s.tracking_url,
            s.tracking_status,
            to_char(s.dispatched_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS dispatched_at,
            to_char(s.estimated_delivery_date, 'YYYY-MM-DD') AS estimated_delivery_date,
            to_char(s.delivered_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS delivered_at,
            c.name AS courier_name
       FROM order_shipments s
       JOIN couriers c ON c.code = s.courier_code
      WHERE s.order_id = $1
      ORDER BY s.parcel_number`,
    [orderId]
  );

  const eventRows = await db.query(
    `SELECT e.shipment_id, e.status, e.description, e.location,
            to_char(e.occurred_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS occurred_at
       FROM order_tracking_events e
      WHERE e.order_id = $1
      ORDER BY e.occurred_at DESC, e.id DESC`,
    [orderId]
  );

  const eventsByParcel = new Map();
  eventRows.rows.forEach((row) => {
    const key = Number(row.shipment_id);
    const list = eventsByParcel.get(key) || [];
    list.push(row);
    eventsByParcel.set(key, list);
  });

  const parcels = parcelRows.rows.map((row) =>
    formatCustomerParcel(row, eventsByParcel.get(Number(row.id)) || [])
  );

  // progressOf (Part 1) counts the parcels by status. Only these counts go out.
  const progress = progressOf(parcels);

  return {
    order: {
      orderNumber: order.order_number,
      status: order.status,
      statusLabel: ORDER_LABELS[order.status] || order.status,
      placedAt: order.placed_at,
    },
    progress: {
      parcelCount: progress.parcelCount,
      delivered: progress.delivered,
      cancelled: progress.cancelled,
      returned: progress.returned,
      open: progress.open,
      allDelivered: progress.allDelivered,
    },
    parcels,
  };
}

module.exports = {
  NOT_FOUND_CODE,
  NOT_FOUND_MESSAGE,
  ORDER_LABELS,
  PARCEL_LABELS,
  formatCustomerParcel,
  formatCustomerEvent,
  findOrderTracking,
};