// Rabbora Living — automation, alerts and customer insights (admin only).

const automation = require("../services/automationService");
const insights = require("../services/customerInsightsService");
const { badRequest } = require("../utils/AppError");

const DAY_MS = 86400000;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const iso = (ms) => new Date(ms).toISOString().slice(0, 10);

function positiveId(raw, label) {
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw badRequest(`${label} must be a whole number.`);
  return n;
}

function parseRange(query) {
  const to = query.to === undefined ? iso(Date.now()) : String(query.to);
  const from = query.from === undefined ? iso(Date.now() - 89 * DAY_MS) : String(query.from);
  for (const v of [from, to]) {
    if (!DATE.test(v) || Number.isNaN(Date.parse(v)) || iso(Date.parse(v)) !== v) {
      throw badRequest("Dates must be real dates as YYYY-MM-DD.");
    }
  }
  if (Date.parse(to) < Date.parse(from)) throw badRequest("The end date must be on or after the start date.");
  if ((Date.parse(to) - Date.parse(from)) / DAY_MS > 400) throw badRequest("Choose a range of 400 days or less.");
  return { from, to };
}

// Thresholds that drive the customer segments come from the saved settings.
async function segmentLimits() {
  const settings = await automation.listSettings();
  const dormant = settings.find((s) => s.ruleKey === "dormant_customers");
  const high = settings.find((s) => s.ruleKey === "high_value_customers");
  return {
    dormantDays: dormant ? dormant.threshold : 180,
    highValue: high ? high.threshold : 500,
  };
}

exports.listSettings = async (req, res) => {
  res.json({ success: true, rules: await automation.listSettings() });
};

exports.updateSetting = async (req, res) => {
  const body = req.body && typeof req.body === "object" ? req.body : {};
  const input = {};
  if (body.enabled !== undefined) input.enabled = body.enabled;
  if (body.threshold !== undefined) input.threshold = body.threshold;
  if (Object.keys(input).length === 0) throw badRequest("Nothing to change.");
  const rule = await automation.updateSetting(String(req.params.ruleKey), input, req.user);
  res.json({ success: true, rule });
};

exports.runChecks = async (req, res) => {
  const results = await automation.runAll({ actorId: req.user.id });
  res.json({ success: true, results });
};

exports.retryFailed = async (req, res) => {
  const results = await automation.retryFailed({ actorId: req.user.id });
  res.json({ success: true, results });
};

exports.listRuns = async (req, res) => {
  const status = req.query.status === undefined ? undefined : String(req.query.status);
  if (status !== undefined && !["succeeded", "failed", "skipped"].includes(status)) {
    throw badRequest("Status must be succeeded, failed or skipped.");
  }
  res.json({ success: true, ...(await automation.listRuns({ status, limit: req.query.limit, offset: req.query.offset })) });
};

exports.listAlerts = async (req, res) => {
  const status = req.query.status === undefined ? undefined : String(req.query.status);
  if (status !== undefined && !["open", "acknowledged", "resolved"].includes(status)) {
    throw badRequest("Status must be open, acknowledged or resolved.");
  }
  res.json({ success: true, ...(await automation.listAlerts({ status, limit: req.query.limit, offset: req.query.offset })) });
};

exports.acknowledgeAlert = async (req, res) => {
  const result = await automation.acknowledgeAlert(positiveId(req.params.id, "Alert"), req.user);
  res.json({ success: true, alert: result });
};

exports.customerSummary = async (req, res) => {
  res.json({ success: true, ...(await insights.summary(parseRange(req.query))) });
};

exports.customerSegments = async (req, res) => {
  const limits = await segmentLimits();
  res.json({ success: true, ...limits, segments: await insights.segments(limits) });
};

exports.customerList = async (req, res) => {
  const limits = await segmentLimits();
  const segment = req.query.segment === undefined ? "all" : String(req.query.segment);
  const consentedOnly = req.query.consentedOnly === "true";
  res.json({ success: true, ...(await insights.customerList({
    segment, consentedOnly, dormantDays: limits.dormantDays, highValue: limits.highValue,
    limit: req.query.limit, offset: req.query.offset,
  })) });
};

exports.customerHistory = async (req, res) => {
  res.json({ success: true, ...(await insights.purchaseHistory(positiveId(req.params.userId, "Customer"))) });
};