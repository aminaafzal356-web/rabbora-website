// Rabbora Living — proof of delivery API (Phase 2, feature 2).
//
// Customer (routes/orders.js, requireAuth; owner only):
//   GET /api/orders/:id/proofs                              metadata list
//   GET /api/orders/:id/parcels/:parcelNumber/proof/:kind   the image (photo | signature)
// Staff (routes/admin.js, requireAdmin):
//   GET  /api/admin/orders/:orderId/proofs
//   GET  /api/admin/orders/:orderId/parcels/:parcelNumber/proof/:kind
//   POST /api/admin/orders/:orderId/parcels/:parcelNumber/proof   { kind, dataUrl }
//
// Images are never cached by browsers or shared caches. They are sent with
// the type that was verified on upload, and nosniff stops reinterpretation.

const proofs = require("../services/proofOfDeliveryService");
const { parseId } = require("../utils/validate");
const { badRequest, notFound } = require("../utils/AppError");
const customerRequests = require("../services/customerRequestsService");

function orderIdOf(req, message = "Order not found.") {
  const id = parseId(req.params.orderId ?? req.params.id);
  if (!id) throw notFound(message);
  return id;
}

function parcelNumberOf(req) {
  const n = customerRequests.parcelNumberFrom(req.params.parcelNumber);
  if (n === null) throw notFound("Parcel not found.");
  return n;
}

function bodyOf(req) {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("Send the details as a JSON object.");
  }
  return body;
}

function sendImage(res, image) {
  res.set({
    "Content-Type": image.mimeType,
    "Content-Length": String(image.buffer.length),
    "Cache-Control": "private, no-store",
    Pragma: "no-cache",
    "X-Content-Type-Options": "nosniff",
    "Content-Disposition": "inline",
    "Content-Security-Policy": "default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; sandbox",
  });
  res.status(200).send(image.buffer);
}

// ---- customer ----

exports.customerList = async (req, res) => {
  res.json({ proofs: await proofs.listProofs(orderIdOf(req), req.user) });
};

exports.customerImage = async (req, res) => {
  const image = await proofs.getProofImage(orderIdOf(req), parcelNumberOf(req), req.params.kind, req.user);
  sendImage(res, image);
};

// ---- staff ----

exports.adminList = async (req, res) => {
  res.json({ proofs: await proofs.listProofs(orderIdOf(req), req.user) });
};

exports.adminImage = async (req, res) => {
  const image = await proofs.getProofImage(orderIdOf(req), parcelNumberOf(req), req.params.kind, req.user);
  sendImage(res, image);
};

exports.adminUpload = async (req, res) => {
  const body = bodyOf(req);
  const proof = await proofs.uploadProof(orderIdOf(req), parcelNumberOf(req), body.kind, body.dataUrl, req.user);
  res.status(201).json({ proof });
};