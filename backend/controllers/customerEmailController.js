// Rabbora Living — admin API for customer emails (tracking and order
// confirmations). Mounted in routes/admin.js, which runs requireAdmin for
// every route.
//
//   GET  /api/admin/customer-emails?state=&kind=&limit=&offset=
//   POST /api/admin/customer-emails/:kind/:id/retry

const service = require("../services/customerEmailAdminService");
const { parseId } = require("../utils/validate");
const { AppError, notFound } = require("../utils/AppError");

function intParam(value, fallback) {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? n : fallback;
}

async function list(req, res) {
  const state = req.query.state ? String(req.query.state) : null;
  const kind = req.query.kind ? String(req.query.kind) : null;
  if (state && !service.STATES.includes(state)) throw new AppError(400, "BAD_STATE", "Unknown status filter.");
  if (kind && !service.KINDS.includes(kind)) throw new AppError(400, "BAD_KIND", "Unknown email type filter.");
  const result = await service.list({
    state,
    kind,
    limit: intParam(req.query.limit, 50),
    offset: intParam(req.query.offset, 0),
  });
  res.set("Cache-Control", "no-store");
  res.json({ success: true, ...result });
}

async function retry(req, res) {
  const kind = String(req.params.kind || "");
  if (!service.KINDS.includes(kind)) throw notFound("Email not found.");
  const id = parseId(req.params.id);
  if (!id) throw notFound("Email not found.");

  const result = await service.retry(kind, id, req.user.id);
  if (result.status !== 200) {
    throw new AppError(result.status, result.code, result.message);
  }
  res.set("Cache-Control", "no-store");
  res.json({ success: true, outcome: result.outcome, reason: result.reason, kind: result.kind || null });
}

module.exports = { list, retry };