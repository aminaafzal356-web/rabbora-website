// Rabbora Living — delivery support tickets API (Phase 4, Batch 1).
//
// Customer (mounted in routes/orders.js, all behind requireAuth):
//   GET   /api/orders/:id/issues                                  my requests for this order
//   POST  /api/orders/:id/issues                                  report a new problem
//   GET   /api/orders/:id/issues/:issueId                         one request with its thread
//   POST  /api/orders/:id/issues/:issueId/messages                reply to my request
//   GET   /api/orders/:id/issues/:issueId/attachments/:attachmentId
//
// Staff (mounted in routes/admin.js, behind requireAdmin):
//   GET   /api/admin/issues                                       list with filters
//   GET   /api/admin/issues/:issueId                              full thread, notes, history
//   PATCH /api/admin/issues/:issueId                              status, resolution, assignee
//   POST  /api/admin/issues/:issueId/messages                     reply to the customer
//   POST  /api/admin/issues/:issueId/notes                        internal note (never shown to customers)
//   GET   /api/admin/issues/:issueId/attachments/:attachmentId
//   GET   /api/admin/staff-members                                staff who can be assigned

const service = require("../services/supportTicketService");
const { parseId } = require("../utils/validate");
const { badRequest, notFound } = require("../utils/AppError");

function idOf(raw, message) {
  const id = parseId(raw);
  if (!id) throw notFound(message);
  return id;
}

function orderIdOf(req) {
  return idOf(req.params.id, "Order not found.");
}

function issueIdOf(req) {
  return idOf(req.params.issueId, "Issue not found.");
}

function attachmentIdOf(req) {
  return idOf(req.params.attachmentId, "Image not found.");
}

function bodyOf(req) {
  const body = req.body;
  if (body === undefined) return {};
  if (!body || typeof body !== "object" || Array.isArray(body)) throw badRequest("Send the details as a JSON object.");
  return body;
}

function sendImage(res, image) {
  res.setHeader("Content-Type", image.mimeType);
  res.setHeader("Cache-Control", "private, no-store");
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("Content-Disposition", "inline");
  res.end(image.content);
}

// ----- customer -----

exports.listIssues = async (req, res) => {
  res.json({ issues: await service.listIssues(orderIdOf(req), req.user) });
};

exports.getIssue = async (req, res) => {
  res.json({ issue: await service.getIssue(orderIdOf(req), issueIdOf(req), req.user) });
};

exports.reportIssue = async (req, res) => {
  const { issue, duplicate } = await service.reportIssue(orderIdOf(req), req.user, bodyOf(req));
  res.status(duplicate ? 200 : 201).json({ issue, duplicate });
};

exports.customerReply = async (req, res) => {
  const { issue, duplicate } = await service.customerReply(orderIdOf(req), issueIdOf(req), req.user, bodyOf(req));
  res.status(duplicate ? 200 : 201).json({ issue, duplicate });
};

exports.customerAttachment = async (req, res) => {
  const image = await service.customerAttachment(orderIdOf(req), issueIdOf(req), attachmentIdOf(req), req.user);
  sendImage(res, image);
};

// ----- staff -----

exports.adminListIssues = async (req, res) => {
  res.json(await service.adminListIssues(req.query));
};

exports.adminGetIssue = async (req, res) => {
  res.json({ issue: await service.adminGetIssue(issueIdOf(req)) });
};

exports.adminUpdateIssue = async (req, res) => {
  res.json({ issue: await service.adminUpdateIssue(issueIdOf(req), req.user, bodyOf(req)) });
};

exports.adminReply = async (req, res) => {
  res.status(201).json({ issue: await service.adminReply(issueIdOf(req), req.user, bodyOf(req)) });
};

exports.adminNote = async (req, res) => {
  res.status(201).json({ issue: await service.adminNote(issueIdOf(req), req.user, bodyOf(req)) });
};

exports.adminAttachment = async (req, res) => {
  sendImage(res, await service.adminAttachment(issueIdOf(req), attachmentIdOf(req)));
};

exports.staffMembers = async (req, res) => {
  res.json({ staff: await service.staffMembers() });
};