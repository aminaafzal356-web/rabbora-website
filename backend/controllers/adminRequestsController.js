// Rabbora Living — staff side of the customer requests and delivery analytics.
// Mounted in routes/admin.js (which already runs requireAdmin):
//
//   GET   /api/admin/orders/:orderId/delivery-preferences
//   GET   /api/admin/reschedule-requests?status=
//   POST  /api/admin/reschedule-requests/:requestId/decision
//   GET   /api/admin/issues?status=
//   GET   /api/admin/issues/:issueId
//   PATCH /api/admin/issues/:issueId
//   GET   /api/admin/returns?status=
//   PATCH /api/admin/returns/:returnId
//   GET   /api/admin/delivery-analytics?from=YYYY-MM-DD&to=YYYY-MM-DD

const service = require("../services/customerRequestsService");
const analytics = require("../services/deliveryAnalyticsService");
const { parseId } = require("../utils/validate");
const { badRequest, notFound } = require("../utils/AppError");

function idOf(value, message) {
  const id = parseId(value);
  if (!id) throw notFound(message);
  return id;
}

function bodyOf(req) {
  const body = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    throw badRequest("Send the details as a JSON object.");
  }
  return body;
}

// Optional ?status= filter. An unknown value is a 400, not a silent empty list.
function statusFilter(query, allowed) {
  if (query.status === undefined || query.status === "") return null;
  if (!allowed.includes(query.status)) throw badRequest("Unknown status filter.");
  return query.status;
}

exports.preferences = async (req, res) => {
  res.json(await service.adminPreferences(idOf(req.params.orderId, "Order not found.")));
};

exports.listReschedules = async (req, res) => {
  const status = statusFilter(req.query, service.RESCHEDULE_STATUSES);
  res.json({ requests: await service.adminListReschedules(status) });
};

exports.decideReschedule = async (req, res) => {
  const request = await service.decideReschedule(
    idOf(req.params.requestId, "Request not found."),
    req.user,
    bodyOf(req)
  );
  res.json({ request });
};

exports.listIssues = async (req, res) => {
  const status = statusFilter(req.query, service.ISSUE_STATUSES);
  res.json({ issues: await service.adminListIssues(status) });
};

exports.getIssue = async (req, res) => {
  res.json({ issue: await service.adminGetIssue(idOf(req.params.issueId, "Issue not found.")) });
};

exports.updateIssue = async (req, res) => {
  const issue = await service.adminUpdateIssue(idOf(req.params.issueId, "Issue not found."), req.user, bodyOf(req));
  res.json({ issue });
};

exports.listReturns = async (req, res) => {
  const status = statusFilter(req.query, service.RETURN_STATUSES);
  res.json({ returns: await service.adminListReturns(status) });
};

exports.updateReturn = async (req, res) => {
  const returnRequest = await service.adminUpdateReturn(
    idOf(req.params.returnId, "Return request not found."),
    req.user,
    bodyOf(req)
  );
  res.json({ return: returnRequest });
};

exports.analytics = async (req, res) => {
  res.json(await analytics.report(req.query));
};