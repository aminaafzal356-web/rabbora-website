// Rabbora Living — Phase 4 HTTP handlers (thin: parse, call the service, reply).
//
// Customer (routes/customerAccount.js, requireAuth):
//   GET    /api/customer-account/delivery-preferences
//   PUT    /api/customer-account/delivery-preferences
//   GET    /api/customer-account/sms
//   POST   /api/customer-account/sms/consent        { phone, consent: true }
//   POST   /api/customer-account/sms/withdraw
//
// Customer, on one order (routes/orders.js, requireAuth):
//   GET    /api/orders/:id/delivery-options
//   PUT    /api/orders/:id/delivery-options         { optionId } or { optionId: null }
//   GET    /api/orders/:id/parcels/:parcelNumber/feedback
//   POST   /api/orders/:id/parcels/:parcelNumber/feedback   { rating, comment }
//
// Staff (routes/admin.js, requireAdmin):
//   GET    /api/admin/delivery-options
//   POST   /api/admin/delivery-options
//   PATCH  /api/admin/delivery-options/:id
//   GET    /api/admin/feedback?rating=&hidden=&from=&to=
//   PATCH  /api/admin/feedback/:id/visibility       { hidden: true|false }
//   GET    /api/admin/sms
//   POST   /api/admin/sms/process

const preferences = require("../services/deliveryPreferenceService.js");
const options = require("../services/deliveryOptionsService.js");
const feedback = require("../services/deliveryFeedbackService.js");
const sms = require("../services/smsNotificationService.js");
const { parseId } = require("../utils/validate.js");
const { badRequest, notFound } = require("../utils/AppError.js");
const service = require("../services/customerRequestsService.js");

function bodyOf(req) {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("Send the details as a JSON object.");
  }
  return body;
}

function idOf(value, message) {
  const id = parseId(value);
  if (!id) throw notFound(message);
  return id;
}

function parcelNumberOf(req) {
  const n = service.parcelNumberFrom(req.params.parcelNumber);
  if (n === null) throw notFound("Parcel not found.");
  return n;
}

// ---- customer: account preferences ----

exports.getAccountPreferences = async (req, res) => {
  res.json(await preferences.getAccountPreferences(req.user.id));
};

exports.saveAccountPreferences = async (req, res) => {
  res.json(await preferences.saveAccountPreferences(req.user.id, bodyOf(req)));
};

// ---- customer: SMS consent ----

exports.getSmsConsent = async (req, res) => {
  res.json(await sms.getConsent(req.user.id));
};

exports.grantSmsConsent = async (req, res) => {
  res.json(await sms.grantConsent(req.user.id, bodyOf(req)));
};

exports.withdrawSmsConsent = async (req, res) => {
  res.json(await sms.withdrawConsent(req.user.id));
};

// ---- customer: delivery services on one order ----

exports.getOrderOptions = async (req, res) => {
  res.json(await options.customerOptions(idOf(req.params.id, "Order not found."), req.user));
};

exports.selectOrderOption = async (req, res) => {
  res.json(await options.customerSelect(idOf(req.params.id, "Order not found."), req.user, bodyOf(req)));
};

// ---- customer: rating on one parcel ----

exports.getParcelFeedback = async (req, res) => {
  res.json(await feedback.getFeedback(idOf(req.params.id, "Order not found."), parcelNumberOf(req), req.user));
};

exports.submitParcelFeedback = async (req, res) => {
  res.status(201).json(await feedback.submitFeedback(idOf(req.params.id, "Order not found."), parcelNumberOf(req), req.user, bodyOf(req)));
};

// ---- staff: delivery services ----

exports.adminListOptions = async (req, res) => {
  res.json({ options: await options.adminList() });
};

exports.adminCreateOption = async (req, res) => {
  res.status(201).json({ option: await options.adminCreate(req.user, bodyOf(req)) });
};

exports.adminUpdateOption = async (req, res) => {
  res.json({ option: await options.adminUpdate(req.user, idOf(req.params.id, "Delivery service not found."), bodyOf(req)) });
};

// ---- staff: feedback ----

exports.adminListFeedback = async (req, res) => {
  res.json({ feedback: await feedback.adminList(req.query) });
};

exports.adminSetFeedbackVisibility = async (req, res) => {
  res.json({ feedback: await feedback.adminSetHidden(idOf(req.params.id, "Feedback not found."), req.user, bodyOf(req)) });
};

// ---- staff: SMS ----

exports.adminSmsStatus = async (req, res) => {
  res.json({ status: await sms.adminStatus(), messages: await sms.adminList(200) });
};

exports.adminProcessSms = async (req, res) => {
  res.json({ result: await sms.processDueSms({ limit: 20 }) });
};