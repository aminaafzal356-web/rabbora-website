// Rabbora Living — order tracking admin API (Part 1).
// Mounted in routes/admin.js, which already runs requireAdmin for every route:
//
//   GET   /api/admin/couriers
//   GET   /api/admin/orders/:orderId/tracking                       order, parcels, history, progress
//   POST  /api/admin/orders/:orderId/parcels                        add a parcel
//   PATCH /api/admin/orders/:orderId/parcels/:parcelId              courier, tracking number/URL, date, notes
//   POST  /api/admin/orders/:orderId/parcels/:parcelId/status       change parcel status (+ order sync)
//   POST  /api/admin/orders/:orderId/parcels/:parcelId/events       add a note, no status change
//   GET   /api/admin/orders/:orderId/parcels/:parcelId/events       parcel history

const service = require("../services/orderTrackingService");
const { parseId } = require("../utils/validate");
const { badRequest, notFound } = require("../utils/AppError");

function ids(req) {
  const orderId = parseId(req.params.orderId);
  if (!orderId) throw notFound("Order not found.");
  if (req.params.parcelId === undefined) return { orderId };
  const parcelId = parseId(req.params.parcelId);
  if (!parcelId) throw notFound("Parcel not found.");
  return { orderId, parcelId };
}

// The request body must be a JSON object.
function bodyOf(req) {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("Send the details as a JSON object.");
  }
  return body;
}

async function listCouriers(req, res) {
  const couriers = await service.listCouriers();
  res.set("Cache-Control", "no-store");
  res.json({ success: true, couriers });
}

async function getTracking(req, res) {
  const { orderId } = ids(req);
  const result = await service.getTracking(orderId);
  res.set("Cache-Control", "no-store");
  res.json({ success: true, ...result });
}

async function createParcel(req, res) {
  const { orderId } = ids(req);
  const parcel = await service.createParcel(orderId, bodyOf(req), req.user.id);
  res.status(201).json({ success: true, parcel });
}

async function updateParcel(req, res) {
  const { orderId, parcelId } = ids(req);
  const parcel = await service.updateParcelDetails(orderId, parcelId, bodyOf(req));
  res.json({ success: true, parcel });
}

async function changeStatus(req, res) {
  const { orderId, parcelId } = ids(req);
  const result = await service.changeParcelStatus(orderId, parcelId, bodyOf(req), req.user.id);
  res.json({ success: true, ...result });
}

async function addEvent(req, res) {
  const { orderId, parcelId } = ids(req);
  const event = await service.addParcelEvent(orderId, parcelId, bodyOf(req), req.user.id);
  res.status(201).json({ success: true, event });
}

async function listEvents(req, res) {
  const { orderId, parcelId } = ids(req);
  const events = await service.listParcelEvents(orderId, parcelId);
  res.set("Cache-Control", "no-store");
  res.json({ success: true, events });
}

module.exports = {
  listCouriers,
  getTracking,
  createParcel,
  updateParcel,
  changeStatus,
  addEvent,
  listEvents,
};