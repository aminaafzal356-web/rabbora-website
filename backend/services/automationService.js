// Rabbora Living — automation rules, admin alerts and the run log (admin only).
//
// What it does: checks stock, purchase orders, orders and shipments against
// admin-set rules, and raises ADMIN alerts. It sends nothing to customers and
// no SMS. Email and SMS are not used by this module.
//
// Duplicate prevention: at most one OPEN alert per rule and target (a partial
// unique index), and an acknowledged alert is not raised again while its
// condition still holds. Runs take a per-rule advisory lock.
//
// Failures: a failed rule evaluation is recorded with a short error CODE (never
// a database message), and can be retried up to MAX_ATTEMPTS times.

const db = require("../config/db");
const { withTransaction } = require("../utils/transaction");
const { recordAdminAction } = require("./adminActivityService");
const { badRequest, notFound } = require("../utils/AppError");

const MAX_ATTEMPTS = 3;
const MAX_LIMIT = 100;
const MESSAGE_MAX = 300;

// Limits for each rule's threshold. null = the rule has no threshold.
const THRESHOLD_LIMITS = {
  low_stock: null,
  po_overdue: null,
  shipment_delayed: null,
  order_stale: { min: 1, max: 720, unit: "hours" },
  dormant_customers: { min: 30, max: 730, unit: "days" },
  high_value_customers: { min: 1, max: 100000, unit: "pounds" },
};

const RULES = {
  low_stock: {
    label: "Low stock",
    description: "Stock at or below each item's own low-stock threshold (set on the Inventory page).",
    async candidates(client) {
      const { rows } = await client.query(
        `SELECT i.id, COALESCE(p.name, 'Product') AS name, pv.option_label, i.sku,
                i.stock_quantity, i.low_stock_threshold
           FROM inventory_items i
           LEFT JOIN products p ON p.id = i.product_id
           LEFT JOIN product_variants pv ON pv.id = i.product_variant_id
          WHERE i.is_active AND i.stock_quantity <= i.low_stock_threshold`
      );
      return rows.map((r) => ({
        targetType: "inventory_item",
        targetId: Number(r.id),
        message: `${r.name}${r.option_label ? " (" + r.option_label + ")" : ""}${r.sku ? ", SKU " + r.sku : ""}: ` +
          `${r.stock_quantity} left, threshold ${r.low_stock_threshold}.`,
      }));
    },
  },

  po_overdue: {
    label: "Purchase order overdue",
    description: "An open purchase order is past its expected delivery date. Re-raised daily until received or cancelled.",
    async candidates(client) {
      const { rows } = await client.query(
        `SELECT po.id, po.po_number, po.status, s.name AS supplier,
                to_char(po.expected_date, 'DD Mon YYYY') AS expected
           FROM purchase_orders po
           JOIN suppliers s ON s.id = po.supplier_id
          WHERE po.status IN ('submitted', 'confirmed', 'partially_received')
            AND po.expected_date IS NOT NULL AND po.expected_date < CURRENT_DATE`
      );
      return rows.map((r) => ({
        targetType: "purchase_order",
        targetId: Number(r.id),
        message: `${r.po_number} from ${r.supplier} was due ${r.expected}. Status: ${r.status.replace(/_/g, " ")}.`,
      }));
    },
  },

  order_stale: {
    label: "Order waiting too long",
    description: "A pending order has had no progress for longer than the threshold (hours).",
    async candidates(client, threshold) {
      const { rows } = await client.query(
        `SELECT id, order_number FROM orders
          WHERE status = 'pending'
            AND created_at < CURRENT_TIMESTAMP - make_interval(hours => $1::int)`,
        [threshold]
      );
      return rows.map((r) => ({
        targetType: "order",
        targetId: Number(r.id),
        message: `Order ${r.order_number} has been pending for more than ${threshold} hours. Check payment or confirmation.`,
      }));
    },
  },

  shipment_delayed: {
    label: "Delivery delayed",
    description: "A parcel is past its estimated delivery date and has not been marked delivered.",
    async candidates(client) {
      const { rows } = await client.query(
        `SELECT s.id, o.order_number, s.parcel_number,
                to_char(s.estimated_delivery_date, 'DD Mon YYYY') AS estimated
           FROM order_shipments s
           JOIN orders o ON o.id = s.order_id
          WHERE s.delivered_at IS NULL
            AND s.tracking_status NOT IN ('delivered', 'cancelled', 'returned')
            AND s.estimated_delivery_date < CURRENT_DATE`
      );
      return rows.map((r) => ({
        targetType: "order_shipment",
        targetId: Number(r.id),
        message: `Order ${r.order_number}, parcel ${r.parcel_number} was due ${r.estimated}.`,
      }));
    },
  },
};

// Customer rules (dormant_customers, high_value_customers) only set the
// segment limits used by the customer insights page. They raise no alerts.
const SEGMENT_RULES = ["dormant_customers", "high_value_customers"];
const ALERT_RULES = Object.keys(RULES);

function errorCode(err) {
  const code = err && (err.code || err.name);
  return typeof code === "string" && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code.slice(0, 80) : "unexpected_error";
}

function clampLimit(v, fallback) {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? Math.min(n, MAX_LIMIT) : fallback;
}
function clampOffset(v) {
  const n = Number(v);
  return Number.isInteger(n) && n >= 0 ? n : 0;
}

// ---------------------------------------------------------------
// Settings
// ---------------------------------------------------------------
async function listSettings() {
  const { rows } = await db.query(
    `SELECT id, rule_key, enabled, threshold_value, updated_at FROM automation_rule_settings ORDER BY id`
  );
  return rows.map((r) => {
    const def = RULES[r.rule_key];
    const limits = THRESHOLD_LIMITS[r.rule_key];
    return {
      id: Number(r.id),
      ruleKey: r.rule_key,
      label: def ? def.label : r.rule_key,
      description: def ? def.description : "Sets the thresholds for the customer segments.",
      enabled: r.enabled,
      threshold: limits ? r.threshold_value : null,
      thresholdUnit: limits ? limits.unit : null,
      thresholdMin: limits ? limits.min : null,
      thresholdMax: limits ? limits.max : null,
      raisesAlerts: ALERT_RULES.includes(r.rule_key),
      updatedAt: r.updated_at,
    };
  });
}

async function getSetting(client, ruleKey) {
  const { rows } = await client.query(
    `SELECT id, rule_key, enabled, threshold_value FROM automation_rule_settings WHERE rule_key = $1`,
    [ruleKey]
  );
  if (!rows[0]) throw notFound("That automation rule does not exist.");
  return rows[0];
}

async function updateSetting(ruleKey, input, actor) {
  if (!ALERT_RULES.includes(ruleKey) && !SEGMENT_RULES.includes(ruleKey)) {
    throw notFound("That automation rule does not exist.");
  }
  const limits = THRESHOLD_LIMITS[ruleKey];
  if (input.threshold !== undefined && !limits) {
    throw badRequest("This rule has no threshold to change.");
  }
  if (input.threshold !== undefined && (!Number.isInteger(input.threshold) ||
      input.threshold < limits.min || input.threshold > limits.max)) {
    throw badRequest(`Threshold must be a whole number from ${limits.min} to ${limits.max} ${limits.unit}.`);
  }
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") {
    throw badRequest("Enabled must be on or off.");
  }

  await withTransaction(async (client) => {
    const current = await getSetting(client, ruleKey);
    const enabled = input.enabled === undefined ? current.enabled : input.enabled;
    const threshold = input.threshold === undefined ? current.threshold_value : input.threshold;
    await client.query(
      `UPDATE automation_rule_settings SET enabled = $2, threshold_value = $3,
              updated_at = CURRENT_TIMESTAMP, updated_by = $4 WHERE rule_key = $1`,
      [ruleKey, enabled, threshold, actor.id]
    );
    if (enabled !== current.enabled) {
      await recordAdminAction(client, {
        actorId: actor.id,
        action: enabled ? "automation.rule_enable" : "automation.rule_disable",
        entityType: "automation_rule",
        entityId: Number(current.id),
      });
    }
    if (threshold !== current.threshold_value) {
      await recordAdminAction(client, {
        actorId: actor.id,
        action: "automation.settings_update",
        entityType: "automation_rule",
        entityId: Number(current.id),
        details: { from: current.threshold_value, to: threshold },
      });
    }
  });
  // Read after the commit, so the reply shows the saved values.
  return (await listSettings()).find((s) => s.ruleKey === ruleKey);
}

// ---------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------
async function applyCandidates(client, ruleKey, candidates) {
  let opened = 0;
  for (const c of candidates) {
    const r = await client.query(
      `INSERT INTO automation_alerts (rule_key, target_type, target_id, message)
       SELECT $1::varchar, $2::varchar, $3::bigint, $4::varchar
        WHERE NOT EXISTS (
          SELECT 1 FROM automation_alerts a
           WHERE a.rule_key = $1::varchar AND a.target_type = $2::varchar AND a.target_id = $3::bigint
             AND a.status IN ('open', 'acknowledged'))
       ON CONFLICT (rule_key, target_type, target_id) WHERE status = 'open' DO NOTHING
       RETURNING id`,
      [ruleKey, c.targetType, c.targetId, c.message.slice(0, MESSAGE_MAX)]
    );
    opened += r.rowCount;
  }
  // Anything still open or acknowledged whose condition no longer holds is resolved.
  const keys = candidates.map((c) => `${c.targetType}:${c.targetId}`);
  const resolved = await client.query(
    `UPDATE automation_alerts SET status = 'resolved', resolved_at = CURRENT_TIMESTAMP
      WHERE rule_key = $1 AND status IN ('open', 'acknowledged')
        AND NOT ((target_type || ':' || target_id::text) = ANY($2::text[]))`,
    [ruleKey, keys]
  );
  return { opened, resolved: resolved.rowCount, found: candidates.length };
}

// Runs one rule. Never throws: a failure is returned as status 'failed' with a code.
async function evaluateRule(ruleKey) {
  if (!RULES[ruleKey]) return { status: "failed", code: "unknown_rule", opened: 0, resolved: 0, found: 0 };
  try {
    return await withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [ruleKey]);
      const setting = await getSetting(client, ruleKey);
      if (!setting.enabled) return { status: "skipped", opened: 0, resolved: 0, found: 0 };
      const candidates = await RULES[ruleKey].candidates(client, setting.threshold_value);
      const counts = await applyCandidates(client, ruleKey, candidates);
      return { status: "succeeded", code: null, ...counts };
    });
  } catch (err) {
    // Log the code only: database messages can include values from the data.
    console.error("[automation] rule", ruleKey, "failed:", errorCode(err));
    return { status: "failed", code: errorCode(err), opened: 0, resolved: 0, found: 0 };
  }
}

async function recordRun(outcome, ruleKey, { actorId, triggeredBy }) {
  const { rows } = await db.query(
    `INSERT INTO automation_runs (rule_key, status, attempts, alerts_opened, alerts_resolved,
                                  last_error, triggered_by, actor_user_id)
     VALUES ($1, $2, 1, $3, $4, $5, $6, $7)
     RETURNING id`,
    [ruleKey, outcome.status, outcome.opened, outcome.resolved, outcome.code || null, triggeredBy, actorId || null]
  );
  return Number(rows[0].id);
}

async function runRule(ruleKey, { actorId = null } = {}) {
  if (!RULES[ruleKey] && !SEGMENT_RULES.includes(ruleKey)) throw notFound("That automation rule does not exist.");
  if (!RULES[ruleKey]) return { ruleKey, status: "not_applicable", opened: 0, resolved: 0, found: 0 };
  const outcome = await evaluateRule(ruleKey);
  const runId = await recordRun(outcome, ruleKey, { actorId, triggeredBy: "admin" });
  return { runId, ruleKey, ...outcome };
}

async function runAll({ actorId = null } = {}) {
  const results = [];
  for (const ruleKey of ALERT_RULES) {
    results.push(await runRule(ruleKey, { actorId }));
  }
  return results;
}

// Retries failed evaluations that have not used all their attempts.
async function retryFailed({ actorId = null } = {}) {
  const { rows } = await db.query(
    `SELECT id, rule_key, attempts FROM automation_runs
      WHERE status = 'failed' AND attempts < $1
      ORDER BY id LIMIT 50`,
    [MAX_ATTEMPTS]
  );
  const results = [];
  for (const run of rows) {
    const outcome = await evaluateRule(run.rule_key);
    await db.query(
      `UPDATE automation_runs
          SET status = $2, attempts = attempts + 1, alerts_opened = $3, alerts_resolved = $4,
              last_error = $5, triggered_by = 'retry', actor_user_id = $6, updated_at = CURRENT_TIMESTAMP
        WHERE id = $1`,
      [run.id, outcome.status, outcome.opened, outcome.resolved, outcome.code || null, actorId]
    );
    results.push({ runId: Number(run.id), ruleKey: run.rule_key, attempt: run.attempts + 1, ...outcome });
  }
  return results;
}

// ---------------------------------------------------------------
// Logs and alerts (admin reads)
// ---------------------------------------------------------------
async function listRuns({ status, limit, offset }) {
  const params = [status || null, clampLimit(limit, 25), clampOffset(offset)];
  const { rows } = await db.query(
    `SELECT r.id, r.rule_key, r.status, r.attempts, r.alerts_opened, r.alerts_resolved, r.last_error,
            r.triggered_by, r.created_at, r.updated_at, u.first_name AS actor_first_name,
            COUNT(*) OVER() AS total
       FROM automation_runs r
       LEFT JOIN users u ON u.id = r.actor_user_id
      WHERE ($1::varchar IS NULL OR r.status = $1::varchar)
      ORDER BY r.id DESC
      LIMIT $2 OFFSET $3`,
    params
  );
  return {
    total: rows[0] ? Number(rows[0].total) : 0,
    runs: rows.map((r) => ({
      id: Number(r.id), ruleKey: r.rule_key, status: r.status, attempts: r.attempts,
      alertsOpened: r.alerts_opened, alertsResolved: r.alerts_resolved, lastError: r.last_error,
      triggeredBy: r.triggered_by, actor: r.actor_first_name || null, createdAt: r.created_at,
      canRetry: r.status === "failed" && r.attempts < MAX_ATTEMPTS,
    })),
  };
}

async function listAlerts({ status, limit, offset }) {
  const params = [status || null, clampLimit(limit, 25), clampOffset(offset)];
  const { rows } = await db.query(
    `SELECT a.id, a.rule_key, a.target_type, a.target_id, a.status, a.message, a.created_at,
            a.acknowledged_at, a.resolved_at, COUNT(*) OVER() AS total
       FROM automation_alerts a
      WHERE ($1::varchar IS NULL OR a.status = $1::varchar)
      ORDER BY (a.status = 'open') DESC, a.created_at DESC, a.id DESC
      LIMIT $2 OFFSET $3`,
    params
  );
  return {
    total: rows[0] ? Number(rows[0].total) : 0,
    alerts: rows.map((a) => ({
      id: Number(a.id), ruleKey: a.rule_key, ruleLabel: RULES[a.rule_key] ? RULES[a.rule_key].label : a.rule_key,
      targetType: a.target_type, targetId: Number(a.target_id), status: a.status, message: a.message,
      createdAt: a.created_at, acknowledgedAt: a.acknowledged_at, resolvedAt: a.resolved_at,
    })),
  };
}

async function acknowledgeAlert(id, actor) {
  return withTransaction(async (client) => {
    const { rows } = await client.query(
      `SELECT id, status FROM automation_alerts WHERE id = $1 FOR UPDATE`,
      [id]
    );
    if (!rows[0]) throw notFound("That alert does not exist.");
    if (rows[0].status === "resolved") throw badRequest("This alert has already been resolved.");
    if (rows[0].status === "open") {
      await client.query(
        `UPDATE automation_alerts SET status = 'acknowledged', acknowledged_at = CURRENT_TIMESTAMP,
                acknowledged_by = $2 WHERE id = $1`,
        [id, actor.id]
      );
      await recordAdminAction(client, {
        actorId: actor.id, action: "automation.alert_ack", entityType: "automation_alert", entityId: Number(id),
      });
    }
    return { id: Number(id), status: "acknowledged" };
  });
}

module.exports = {
  MAX_ATTEMPTS,
  RULES,
  THRESHOLD_LIMITS,
  ALERT_RULES,
  SEGMENT_RULES,
  listSettings,
  updateSetting,
  runRule,
  runAll,
  retryFailed,
  listRuns,
  listAlerts,
  acknowledgeAlert,
  // Exposed for tests.
  _internals: { errorCode, applyCandidates, evaluateRule },
};