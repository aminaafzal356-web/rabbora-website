// Rabbora Living — customer requests API (Phase 2 features 6, 7, 8, 10).
// Mounted in routes/orders.js, all behind requireAuth:
//
//   GET   /api/orders/:id/delivery-preferences
//   PUT   /api/orders/:id/delivery-preferences
//   GET   /api/orders/:id/reschedule-requests
//   POST  /api/orders/:id/parcels/:parcelNumber/reschedule-requests
//   POST  /api/orders/:id/reschedule-requests/:requestId/cancel
//   GET   /api/orders/:id/issues
//   POST  /api/orders/:id/issues
//   GET   /api/orders/:id/returns
//   POST  /api/orders/:id/returns

const service = require("../services/customerRequestsService");
const { parseId } = require("../utils/validate");
const { badRequest, notFound } = require("../utils/AppError");

function orderIdOf(req) {
  const id = parseId(req.params.id);
  if (!id) throw notFound("Order not found.");
  return id;
}

function parcelNumberOf(req) {
  const n = service.parcelNumberFrom(req.params.parcelNumber);
  if (n === null) throw notFound("Parcel not found.");
  return n;
}

function requestIdOf(req) {
  const id = parseId(req.params.requestId);
  if (!id) throw notFound("Request not found.");
  return id;
}

function bodyOf(req) {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("Send the details as a JSON object.");
  }
  return body;
}

exports.getPreferences = async (req, res) => {
  res.json(await service.getPreferences(orderIdOf(req), req.user));
};

exports.savePreferences = async (req, res) => {
  res.json(await service.savePreferences(orderIdOf(req), req.user, bodyOf(req)));
};

exports.listReschedules = async (req, res) => {
  res.json({ requests: await service.listReschedules(orderIdOf(req), req.user) });
};

exports.requestReschedule = async (req, res) => {
  const request = await service.requestReschedule(orderIdOf(req), parcelNumberOf(req), req.user, bodyOf(req));
  res.status(201).json({ request });
};

exports.cancelReschedule = async (req, res) => {
  res.json({ request: await service.cancelReschedule(orderIdOf(req), requestIdOf(req), req.user) });
};

exports.listIssues = async (req, res) => {
  res.json({ issues: await service.listIssues(orderIdOf(req), req.user) });
};

exports.reportIssue = async (req, res) => {
  const issue = await service.reportIssue(orderIdOf(req), req.user, bodyOf(req));
  res.status(201).json({ issue });
};

exports.listReturns = async (req, res) => {
  res.json({ returns: await service.listReturns(orderIdOf(req), req.user) });
};

exports.requestReturn = async (req, res) => {
  const returnRequest = await service.requestReturn(orderIdOf(req), req.user, bodyOf(req));
  res.status(201).json({ return: returnRequest });
};