// Rabbora Living — Phase 5, Module 4: automation, admin alerts, run log, retries,
// customer insights and marketing-consent filtering.
//
// Pure tests always run. Database tests run only when RUN_DB_TESTS=1 AND
// ORDER_TRACKING_TEST_DB names a database whose name contains "test". Everything
// they create is removed afterwards. No email, SMS or payment is sent by these tests
// or by the module.

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;
const RUN = process.env.RUN_DB_TESTS === "1" && /test/i.test(REAL_DB);

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const automation = require("../services/automationService");
const insights = require("../services/customerInsightsService");
const orderService = require("../services/orderService");
const db = require("../config/db");
const fx = require("./helpers/order-fixtures");

const dbTest = (name, fn) => {
  if (!RUN) return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
  return test(name, fn);
};

// ---------- pure checks (no database) ----------

test("the automation migration creates three tables with RLS and seeds the six rules", () => {
  const sql = read("backend/database/automation_workflows.sql");
  for (const t of ["automation_rule_settings", "automation_runs", "automation_alerts"]) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${t} `));
    assert.match(sql, new RegExp(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`));
  }
  for (const key of ["low_stock", "po_overdue", "order_stale", "shipment_delayed", "dormant_customers", "high_value_customers"]) {
    assert.match(sql, new RegExp(`\\('${key}'`), `${key} is seeded`);
  }
});

test("the automation migration is additive: no drops, no deletes, no change to orders, stock or notifications", () => {
  const sql = read("backend/database/automation_workflows.sql");
  assert.doesNotMatch(sql, /DROP TABLE|DROP COLUMN|DELETE FROM|DROP CONSTRAINT/i);
  assert.doesNotMatch(sql, /ALTER TABLE (orders|order_items|inventory_items|notifications)/i);
  assert.doesNotMatch(sql, /UPDATE\s+(orders|order_items|inventory_items)/i);
});

test("duplicate prevention is enforced in the database: one open alert per rule and target", () => {
  const sql = read("backend/database/automation_workflows.sql");
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS automation_alerts_open_once_idx[\s\S]*?WHERE status = 'open'/);
});

test("the automation rollback renames tables and their named indexes instead of dropping them", () => {
  const sql = read("backend/database/automation_workflows_rollback.sql");
  assert.match(sql, /RENAME TO/);
  assert.match(sql, /ALTER INDEX/);
  assert.doesNotMatch(sql, /DROP TABLE|DROP INDEX|DELETE FROM/i);
});

test("the automation API is admin-only and mounted by the server", () => {
  assert.match(read("backend/routes/automation.js"), /router\.use\(requireAdmin\)/);
  assert.match(read("backend/server.js"), /app\.use\("\/api\/automation", automationRoutes\)/);
});

test("the automation module sends no email and no SMS, and has no provider credentials", () => {
  for (const file of ["backend/services/automationService.js", "backend/services/customerInsightsService.js",
                      "backend/controllers/automationController.js", "backend/routes/automation.js"]) {
    const src = read(file);
    assert.doesNotMatch(src, /require\([^)]*(emailService|orderEmailService|sms|twilio|smtp|nodemailer|mailer)/i, `${file} imports no mail or SMS code`);
    assert.doesNotMatch(src, /sendEmail|sendSms|twilio|nodemailer|SMTP_|SMS_API|API_KEY/i, `${file} sends nothing and holds no credentials`);
  }
});

test("the notification event list is unchanged: automation alerts use their own tables", () => {
  const src = read("backend/services/notificationService.js");
  assert.doesNotMatch(src, /low_stock|po_overdue|shipment_delayed/);
});

test("purchase history and customer lists never expose cost or margin fields", () => {
  // Code only: a comment saying "never includes cost" is not a cost field.
  const code = read("backend/services/customerInsightsService.js")
    .split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.doesNotMatch(code, /unit_cost|last_unit_cost|cost_p|grossProfit|margin/i);
});

test("threshold limits and rule lists are as the brief requires", () => {
  assert.equal(automation.MAX_ATTEMPTS, 3);
  assert.deepEqual(automation.ALERT_RULES.sort(), ["low_stock", "order_stale", "po_overdue", "shipment_delayed"]);
  assert.deepEqual(automation.SEGMENT_RULES.sort(), ["dormant_customers", "high_value_customers"]);
  assert.deepEqual(insights.SEGMENTS, ["all", "new", "repeat", "dormant", "high_value"]);
  assert.equal(insights.RETENTION_DAYS, 90);
});

test("a failure is recorded by its error code only, never by the database message", () => {
  const { errorCode } = automation._internals;
  assert.equal(errorCode({ code: "23514", message: "customer jane@example.com failed" }), "23514");
  assert.equal(errorCode({ message: "jane@example.com leaked" }), "unexpected_error");
  assert.equal(errorCode({ code: "bad code with spaces" }), "unexpected_error");
});

test("settings refuse out-of-range thresholds and thresholds on rules that have none, before touching the database", async () => {
  await assert.rejects(automation.updateSetting("order_stale", { threshold: 0 }, { id: 1 }), /Threshold must be a whole number/);
  await assert.rejects(automation.updateSetting("order_stale", { threshold: 1.5 }, { id: 1 }), /whole number/);
  await assert.rejects(automation.updateSetting("low_stock", { threshold: 5 }, { id: 1 }), /no threshold/);
  await assert.rejects(automation.updateSetting("dormant_customers", { threshold: 5 }, { id: 1 }), /Threshold must be a whole number from 30 to 730/);
  await assert.rejects(automation.updateSetting("made_up_rule", { enabled: false }, { id: 1 }), /does not exist/);
  await assert.rejects(automation.updateSetting("low_stock", { enabled: "yes" }, { id: 1 }), /on or off/);
});

test("the customer API takes only the segment values it knows", async () => {
  await assert.rejects(insights.customerList({ segment: "everyone", dormantDays: 180, highValue: 500, limit: 5, offset: 0 }), /Choose a segment/);
});

// ---------- database tests (local disposable test database only) ----------

const T = fx.newTracker();
const TAG = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const START = new Date(Date.now() - 1000);
let admin;
let originalSettings = [];
const createdSuppliers = [];
const createdPos = [];

before(async () => {
  if (!RUN) return;
  originalSettings = (await db.query("SELECT rule_key, enabled, threshold_value FROM automation_rule_settings")).rows;
  const u = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Auto', 'Admin', $1, '+447700900123', $2, 'admin') RETURNING id`,
    [`auto-admin-${TAG}@example.test`, "x".repeat(60)]
  );
  admin = { id: u.rows[0].id, role: "admin" };
});

after(async () => {
  if (!RUN) return;
  await fx.cleanup(T);
  for (const po of createdPos) await db.query("DELETE FROM purchase_orders WHERE id = $1", [po]);
  for (const s of createdSuppliers) await db.query("DELETE FROM suppliers WHERE id = $1", [s]);
  await db.query("DELETE FROM automation_alerts WHERE created_at >= $1", [START]);
  await db.query("DELETE FROM automation_runs WHERE created_at >= $1", [START]);
  await db.query("DELETE FROM admin_activity_log WHERE action LIKE 'automation.%' AND created_at >= $1", [START]);
  for (const s of originalSettings) {
    await db.query("UPDATE automation_rule_settings SET enabled = $2, threshold_value = $3 WHERE rule_key = $1",
      [s.rule_key, s.enabled, s.threshold_value]);
  }
  await db.query("DELETE FROM newsletter_subscribers WHERE email LIKE $1", [`%${TAG}%`]);
  await db.query("DELETE FROM users WHERE id = $1", [admin.id]);
});

async function oneStockedBed(name, stock, threshold) {
  const bed = await fx.makeBed(T, {
    name,
    slug: `auto-${name.toLowerCase().replace(/[^a-z]/g, "")}-${TAG}`,
    sizes: [{ value: "Double", label: "Double", price: 400, stock }],
  });
  const variant = bed.variants[0];
  const row = (await db.query("SELECT id FROM inventory_items WHERE product_variant_id = $1", [variant.id])).rows[0];
  await db.query("UPDATE inventory_items SET low_stock_threshold = $2 WHERE id = $1", [row.id, threshold]);
  return { bed, variant, itemId: Number(row.id) };
}

function alertsFor(itemId) {
  return db.query(
    "SELECT id, status FROM automation_alerts WHERE rule_key = 'low_stock' AND target_type = 'inventory_item' AND target_id = $1 ORDER BY id",
    [itemId]
  ).then((r) => r.rows);
}

dbTest("a low-stock run opens one admin alert for an item at or under its threshold, and logs the run", async () => {
  const { itemId } = await oneStockedBed("Low Bed", 2, 5);
  const run = await automation.runRule("low_stock", { actorId: admin.id });
  assert.equal(run.status, "succeeded");
  assert.ok(run.opened >= 1);
  const alerts = await alertsFor(itemId);
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].status, "open");
  const logged = await db.query("SELECT status, triggered_by, actor_user_id FROM automation_runs WHERE id = $1", [run.runId]);
  assert.equal(logged.rows[0].status, "succeeded");
  assert.equal(logged.rows[0].triggered_by, "admin");
  assert.equal(Number(logged.rows[0].actor_user_id), admin.id);
});

dbTest("running the same check again does not open a second alert for the same item", async () => {
  const { itemId } = await oneStockedBed("Repeat Bed", 1, 5);
  await automation.runRule("low_stock", { actorId: admin.id });
  const again = await automation.runRule("low_stock", { actorId: admin.id });
  assert.equal(again.opened, 0);
  assert.equal((await alertsFor(itemId)).length, 1);
});

dbTest("an acknowledged alert is not raised again while the stock is still low", async () => {
  const { itemId } = await oneStockedBed("Ack Bed", 1, 5);
  await automation.runRule("low_stock", { actorId: admin.id });
  const [alert] = await alertsFor(itemId);
  const acked = await automation.acknowledgeAlert(alert.id, admin);
  assert.equal(acked.status, "acknowledged");
  await automation.runRule("low_stock", { actorId: admin.id });
  const rows = await alertsFor(itemId);
  assert.equal(rows.length, 1, "no new open alert after acknowledgement");
  assert.equal(rows[0].status, "acknowledged");
});

dbTest("an alert resolves automatically once the stock is back above its threshold", async () => {
  const { itemId, variant } = await oneStockedBed("Restock Bed", 1, 5);
  await automation.runRule("low_stock", { actorId: admin.id });
  await db.query("UPDATE inventory_items SET stock_quantity = 20 WHERE product_variant_id = $1", [variant.id]);
  const run = await automation.runRule("low_stock", { actorId: admin.id });
  assert.ok(run.resolved >= 1);
  assert.equal((await alertsFor(itemId))[0].status, "resolved");
});

dbTest("acknowledging a resolved alert is refused", async () => {
  const { itemId, variant } = await oneStockedBed("Resolved Bed", 1, 5);
  await automation.runRule("low_stock", { actorId: admin.id });
  await db.query("UPDATE inventory_items SET stock_quantity = 20 WHERE product_variant_id = $1", [variant.id]);
  await automation.runRule("low_stock", { actorId: admin.id });
  const [alert] = await alertsFor(itemId);
  await assert.rejects(automation.acknowledgeAlert(alert.id, admin), /already been resolved/);
});

dbTest("a disabled rule is skipped: it opens nothing and the skip is logged", async () => {
  const { itemId } = await oneStockedBed("Off Bed", 0, 5);
  await automation.updateSetting("low_stock", { enabled: false }, admin);
  const run = await automation.runRule("low_stock", { actorId: admin.id });
  assert.equal(run.status, "skipped");
  assert.equal((await alertsFor(itemId)).length, 0);
  await automation.updateSetting("low_stock", { enabled: true }, admin);
});

dbTest("a threshold change is saved, read back after commit, and recorded in the audit log", async () => {
  const saved = await automation.updateSetting("order_stale", { threshold: 48 }, admin);
  assert.equal(saved.threshold, 48, "the reply shows the saved value");
  const audit = await db.query(
    "SELECT action, details FROM admin_activity_log WHERE action = 'automation.settings_update' AND actor_user_id = $1 ORDER BY id DESC LIMIT 1",
    [admin.id]
  );
  assert.deepEqual(audit.rows[0].details, { from: 24, to: 48 });
  await automation.updateSetting("order_stale", { threshold: 24 }, admin);
});

dbTest("a failed evaluation is logged with a code, and a retry succeeds and counts the attempt", async () => {
  const rules = automation.RULES;
  const original = rules.low_stock.candidates;
  rules.low_stock.candidates = async () => { const e = new Error("boom customer@example.test"); e.code = "XX001"; throw e; };
  let failed;
  try {
    failed = await automation.runRule("low_stock", { actorId: admin.id });
  } finally {
    rules.low_stock.candidates = original;
  }
  assert.equal(failed.status, "failed");
  assert.equal(failed.code, "XX001");
  const row = await db.query("SELECT status, last_error, attempts FROM automation_runs WHERE id = $1", [failed.runId]);
  assert.equal(row.rows[0].status, "failed");
  assert.equal(row.rows[0].last_error, "XX001");
  assert.ok(!JSON.stringify(row.rows[0]).includes("customer@example.test"), "no message text is stored");

  const retried = await automation.retryFailed({ actorId: admin.id });
  const mine = retried.find((r) => r.runId === failed.runId);
  assert.ok(mine, "the failed run was retried");
  assert.equal(mine.status, "succeeded");
  const after = await db.query("SELECT status, attempts, triggered_by FROM automation_runs WHERE id = $1", [failed.runId]);
  assert.equal(after.rows[0].status, "succeeded");
  assert.equal(after.rows[0].attempts, 2);
  assert.equal(after.rows[0].triggered_by, "retry");
});

dbTest("an overdue purchase order raises a follow-up alert, and clears once it is received", async () => {
  const s = await db.query("INSERT INTO suppliers (name) VALUES ($1) RETURNING id", [`Auto Supplier ${TAG}`]);
  createdSuppliers.push(Number(s.rows[0].id));
  const po = await db.query(
    `INSERT INTO purchase_orders (supplier_id, status, expected_date, created_by)
     VALUES ($1, 'submitted', CURRENT_DATE - 3, $2) RETURNING id`,
    [s.rows[0].id, admin.id]
  );
  const poId = Number(po.rows[0].id);
  createdPos.push(poId);
  await automation.runRule("po_overdue", { actorId: admin.id });
  const open = await db.query("SELECT status, message FROM automation_alerts WHERE rule_key = 'po_overdue' AND target_id = $1", [poId]);
  assert.equal(open.rows[0].status, "open");
  assert.match(open.rows[0].message, /was due/);

  await db.query("UPDATE purchase_orders SET status = 'received' WHERE id = $1", [poId]);
  await automation.runRule("po_overdue", { actorId: admin.id });
  const closed = await db.query("SELECT status FROM automation_alerts WHERE rule_key = 'po_overdue' AND target_id = $1", [poId]);
  assert.equal(closed.rows[0].status, "resolved");
});

dbTest("a pending order older than the threshold raises an alert; a fresh one does not", async () => {
  const { bed, variant } = await oneStockedBed("Stale Bed", 20, 0);
  const user = await fx.makeShopper(T);
  await fx.addToBasket(bed, user, variant, 1);
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  await db.query("UPDATE orders SET status = 'pending', created_at = CURRENT_TIMESTAMP - interval '3 days' WHERE id = $1", [order.id]);
  await automation.runRule("order_stale", { actorId: admin.id });
  const rows = await db.query("SELECT status FROM automation_alerts WHERE rule_key = 'order_stale' AND target_id = $1", [order.id]);
  assert.equal(rows.rows[0].status, "open");

  const fresh = await fx.makeShopper(T);
  await fx.addToBasket(bed, fresh, variant, 1);
  await orderService.placeOrder(fresh, { shippingAddress: fx.ADDRESS });
  const [freshOrder] = await fx.ordersFor(fresh.id);
  T.orders.push(freshOrder.id);
  await automation.runRule("order_stale", { actorId: admin.id });
  const none = await db.query("SELECT 1 FROM automation_alerts WHERE rule_key = 'order_stale' AND target_id = $1", [freshOrder.id]);
  assert.equal(none.rows.length, 0);
});

dbTest("marketing consent decides the marketing-eligible list; a paid customer without consent is not on it", async () => {
  const { bed, variant } = await oneStockedBed("Segment Bed", 50, 0);
  const consenting = await fx.makeShopper(T);
  const declining = await fx.makeShopper(T);
  for (const u of [consenting, declining]) {
    await fx.addToBasket(bed, u, variant, 1);
    await orderService.placeOrder(u, { shippingAddress: fx.ADDRESS });
    const [o] = await fx.ordersFor(u.id);
    T.orders.push(o.id);
    await db.query("UPDATE orders SET payment_status = 'paid', status = 'confirmed' WHERE id = $1", [o.id]);
  }
  await db.query(
    `INSERT INTO newsletter_subscribers (email, status, unsubscribe_token, confirmed_at)
     VALUES (lower($1), 'active', $2, CURRENT_TIMESTAMP)`,
    [consenting.email, require("crypto").randomBytes(24).toString("hex")]
  );
  const list = await insights.customerList({ segment: "all", consentedOnly: true, dormantDays: 180, highValue: 500, limit: 100, offset: 0 });
  const emails = list.customers.map((c) => c.email.toLowerCase());
  assert.ok(emails.includes(consenting.email.toLowerCase()), "consented customer is listed");
  assert.ok(!emails.includes(declining.email.toLowerCase()), "customer without consent is not listed");
  const everyone = await insights.customerList({ segment: "all", consentedOnly: false, dormantDays: 180, highValue: 500, limit: 100, offset: 0 });
  const decliningRow = everyone.customers.find((c) => c.email.toLowerCase() === declining.email.toLowerCase());
  assert.equal(decliningRow.marketingConsent, false, "the full list still shows the consent flag");
});

dbTest("purchase history lists a customer's orders and items with no cost or margin", async () => {
  const { bed, variant } = await oneStockedBed("History Bed", 20, 0);
  const user = await fx.makeShopper(T);
  await fx.addToBasket(bed, user, variant, 2);
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  await db.query("UPDATE orders SET payment_status = 'paid', status = 'confirmed' WHERE id = $1", [order.id]);
  const history = await insights.purchaseHistory(user.id);
  assert.equal(history.paidOrders, 1);
  assert.equal(history.orders[0].items[0].quantity, 2);
  assert.ok(!JSON.stringify(history).match(/cost|margin|profit/i), "no cost or margin in the customer history");
});

dbTest("the customer summary and segments return well-formed numbers on the live schema", async () => {
  const summary = await insights.summary({ from: "2000-01-01", to: "2099-12-31" });
  assert.ok(summary.customers >= 2);
  assert.ok(summary.retention.eligible <= summary.retention.cohort);
  const segs = await insights.segments({ dormantDays: 180, highValue: 500 });
  assert.deepEqual(segs.map((s) => s.key), insights.SEGMENTS);
  for (const s of segs) assert.ok(s.marketingConsented <= s.customers, `${s.key}: consented never exceeds customers`);
});