// Rabbora Living — Phase 2 customer requests and delivery analytics tests
// (features 4, 6, 7, 8, 9, 10). SMS (feature 3) structure tests are included.
//
// Pure tests (no PostgreSQL) cover validation, transition tables, date rules,
// analytics ranges and rates, and the SMS safety rules.
// Database tests run only when ORDER_TRACKING_TEST_DB names a database. They
// create their own users and orders, and remove them afterwards.
// No SMS is sent, no courier is called and no real email is sent.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;

const ROOT = path.join(__dirname, "..", "..");
const BACKEND = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const db = require("../config/db");
const requests = require("../services/customerRequestsService");
const analytics = require("../services/deliveryAnalyticsService");
const sms = require("../services/smsService");

const realTest = (name, fn) => {
  if (REAL_DB) return test(name, fn);
  return test(name, { skip: "set ORDER_TRACKING_TEST_DB to run database tests" }, fn);
};

const DAY_MS = 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------
// Pure: text and dates
// ---------------------------------------------------------------

test("cleanText trims, enforces the length and refuses control characters", () => {
  assert.deepEqual(requests.cleanText("  Leave by the bins  ", "f", "Note", 50), { value: "Leave by the bins", error: null });
  assert.equal(requests.cleanText("", "f", "Note", 50).value, null);
  assert.equal(requests.cleanText("", "f", "Note", 50, true).error.field, "f");
  assert.equal(requests.cleanText("x".repeat(51), "f", "Note", 50).error.field, "f");
  assert.equal(requests.cleanText("bad\u0007bell", "f", "Note", 50).error.field, "f");
  assert.equal(requests.cleanText(42, "f", "Note", 50).error.field, "f");
});

test("a reschedule date must be tomorrow or later and at most 30 days ahead", () => {
  const now = new Date("2026-12-15T10:00:00Z");
  assert.equal(requests.checkRequestedDate("2026-12-15", now).error.field, "requestedDate");
  assert.equal(requests.checkRequestedDate("2026-12-16", now).error, null);
  assert.equal(requests.checkRequestedDate("2027-01-14", now).error, null);
  assert.equal(requests.checkRequestedDate("2027-01-15", now).error.field, "requestedDate");
});

test("a reschedule date must be a real YYYY-MM-DD date", () => {
  const now = new Date("2026-12-15T10:00:00Z");
  for (const bad of ["2026-02-30", "16/12/2026", "2026-12-1", "tomorrow", 20261216, null]) {
    assert.equal(requests.checkRequestedDate(bad, now).error.field, "requestedDate", `rejects ${String(bad)}`);
  }
});

test("parcel numbers in the URL are 1 to 999 whole numbers only", () => {
  assert.equal(requests.parcelNumberFrom("2"), 2);
  assert.equal(requests.parcelNumberFrom(3), 3);
  for (const bad of ["0", "1000", "1.5", "abc", "-1", "", null]) {
    assert.equal(requests.parcelNumberFrom(bad), null, `rejects ${String(bad)}`);
  }
});

// ---------------------------------------------------------------
// Pure: transition tables
// ---------------------------------------------------------------

test("issue transitions: open moves on, resolved only to closed, closed is final", () => {
  const t = requests.ISSUE_TRANSITIONS;
  assert.deepEqual([...t.open].sort(), ["closed", "in_review", "resolved"]);
  assert.deepEqual(t.in_review.slice().sort(), ["closed", "resolved"]);
  assert.deepEqual(t.resolved, ["closed"]);
  assert.deepEqual(t.closed, []);
  assert.ok(!t.resolved.includes("open"), "a resolved issue cannot be reopened");
});

test("return transitions follow the request type at item_received", () => {
  const t = requests.RETURN_TRANSITIONS;
  assert.deepEqual(t.requested.slice().sort(), ["approved", "rejected"]);
  assert.deepEqual(t.approved, ["item_received"]);
  assert.deepEqual(t.rejected, ["closed"]);
  assert.deepEqual(requests.returnNextStates({ status: "item_received", request_type: "return" }), ["refund_recorded"]);
  assert.deepEqual(requests.returnNextStates({ status: "item_received", request_type: "replacement" }), ["replacement_sent"]);
  assert.deepEqual(requests.returnNextStates({ status: "refund_recorded", request_type: "return" }), ["closed"]);
  assert.deepEqual(requests.returnNextStates({ status: "closed", request_type: "return" }), []);
  assert.ok(!t.requested.includes("item_received"), "an item cannot be received before the return is approved");
});

test("the category, type and status lists match the database CHECK constraints", () => {
  const sql = read("backend/database/order_phase2_requests.sql");
  for (const c of requests.ISSUE_CATEGORIES) assert.match(sql, new RegExp(`'${c}'`), `issue category ${c}`);
  for (const s of requests.RETURN_STATUSES) assert.match(sql, new RegExp(`'${s}'`), `return status ${s}`);
  for (const s of requests.RESCHEDULE_STATUSES) assert.match(sql, new RegExp(`'${s}'`), `reschedule status ${s}`);
  for (const t of requests.RETURN_TYPES) assert.match(sql, new RegExp(`'${t}'`), `return type ${t}`);
});

// ---------------------------------------------------------------
// Pure: analytics
// ---------------------------------------------------------------

test("analytics default range is the last 90 days, ending today (UTC)", () => {
  const r = analytics.resolveRange({}, new Date("2026-12-15T10:00:00Z"));
  assert.equal(r.to, "2026-12-15");
  assert.equal(r.from, "2026-09-17");
});

test("analytics refuses a reversed range, a bad date and a span over 366 days", () => {
  const now = new Date("2026-12-15T10:00:00Z");
  assert.throws(() => analytics.resolveRange({ from: "2026-12-02", to: "2026-12-01" }, now), /before the end date/);
  assert.throws(() => analytics.resolveRange({ from: "2026-02-30" }, now), /real date/);
  assert.throws(() => analytics.resolveRange({ from: "2025-01-01", to: "2026-12-15" }, now), /366 days/);
  assert.deepEqual(analytics.resolveRange({ from: "2026-01-01", to: "2026-12-31" }, now), { from: "2026-01-01", to: "2026-12-31" });
});

test("rates are rounded to one decimal and are null when there is nothing to divide", () => {
  assert.equal(analytics.rate(1, 3), 33.3);
  assert.equal(analytics.rate(2, 2), 100);
  assert.equal(analytics.rate(0, 0), null, "no parcels is not 0%");
});

// ---------------------------------------------------------------
// Pure: SMS safety
// ---------------------------------------------------------------

test("SMS is not configured unless SMS_PROVIDER is set", () => {
  assert.equal(sms.configuredProvider({}).reason, "not_configured");
  assert.equal(sms.configuredProvider({ SMS_PROVIDER: "disabled" }).reason, "not_configured");
  assert.equal(sms.configuredProvider({ SMS_PROVIDER: "carrier-pigeon" }).reason, "provider_not_supported");
});

test("SMS never reports a message as sent without a real provider", async () => {
  assert.deepEqual(sms.providerNames(), [], "no provider adapter is registered yet");
  const message = { to: "+447700900123", body: "Your parcel is out for delivery." };
  for (const env of [{}, { SMS_PROVIDER: "disabled" }, { SMS_PROVIDER: "twilio" }]) {
    const result = await sms.sendSms(message, env);
    assert.notEqual(result.sent, true, `not sent with ${JSON.stringify(env)}`);
  }
});

test("SMS checks the phone number format and message length before anything else", async () => {
  assert.ok(sms.validateMessage({ to: "07700 900123", body: "hi" }).length > 0, "needs +country code");
  assert.ok(sms.validateMessage({ to: "+447700900123", body: "" }).length > 0, "empty body");
  assert.ok(sms.validateMessage({ to: "+447700900123", body: "x".repeat(sms.MAX_BODY + 1) }).length > 0, "too long");
  const bad = await sms.sendSms({ to: "nope", body: "hi" }, { SMS_PROVIDER: "twilio" });
  assert.equal(bad.reason, "invalid_message");
});

// ---------------------------------------------------------------
// Static: routes and migration wiring
// ---------------------------------------------------------------

test("customer request routes exist and every one requires login", () => {
  const src = read("backend/routes/orders.js");
  const routes = [
    'router.get("/:id/delivery-preferences", requireAuth',
    'router.put("/:id/delivery-preferences", requireAuth',
    'router.get("/:id/reschedule-requests", requireAuth',
    'router.post("/:id/parcels/:parcelNumber/reschedule-requests", requireAuth',
    'router.post("/:id/reschedule-requests/:requestId/cancel", requireAuth',
    'router.get("/:id/issues", requireAuth',
    'router.post("/:id/issues", requireAuth',
    'router.get("/:id/returns", requireAuth',
    'router.post("/:id/returns", requireAuth',
  ];
  for (const r of routes) assert.ok(src.includes(r), `missing ${r}`);
});

test("staff request routes exist under the admin router, which already requires admin", () => {
  const src = read("backend/routes/admin.js");
  assert.match(src, /router\.use\(requireAdmin\)/);
  const routes = [
    'router.get("/orders/:orderId/delivery-preferences"',
    'router.get("/reschedule-requests"',
    'router.post("/reschedule-requests/:requestId/decision"',
    'router.get("/issues"',
    'router.patch("/issues/:issueId"',
    'router.get("/returns"',
    'router.patch("/returns/:returnId"',
    'router.get("/delivery-analytics"',
  ];
  for (const r of routes) assert.ok(src.includes(r), `missing ${r}`);
});

test("the Phase 2 migration never removes data and runs in one transaction", () => {
  const sql = read("backend/database/order_phase2_requests.sql").split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert.doesNotMatch(sql, /\b(DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE|DELETE\s+FROM)\b/i);
  assert.match(sql, /BEGIN;/);
  assert.match(sql, /COMMIT;/);
});

test("the SMS service does not touch the network or any courier", () => {
  const src = read("backend/services/smsService.js");
  assert.doesNotMatch(src, /require\(["'](https?|node-fetch|axios)["']\)/);
  assert.doesNotMatch(src, /\bfetch\(/);
});

test("customer and staff controllers never return other customers' contact details", () => {
  const code = [
    read("backend/services/customerRequestsService.js"),
    read("backend/controllers/adminRequestsController.js"),
  ].join("\n").split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");
  assert.doesNotMatch(code, /customer_email|phone|shipping_address|billing_address/);
});

// ---------------------------------------------------------------
// Database tests
// ---------------------------------------------------------------

const stamp = Date.now().toString(36);
let counter = 0;
const createdOrders = [];
const createdUsers = [];

function nextNumber(prefix) {
  counter += 1;
  return `${prefix}${String(Date.now()).slice(-5)}${counter}`.slice(0, 40);
}

async function makeUser(label, role = "customer") {
  counter += 1;
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Test', $1, $2, '+447700900123', $3, $4)
     RETURNING id`,
    // The hash is a placeholder for a test row only. Nobody logs in with it.
    [`P2-${label}-${stamp}`, `p2-${label}-${stamp}-${counter}@example.test`, "t".repeat(60), role]
  );
  const id = Number(r.rows[0].id);
  createdUsers.push(id);
  return { id, role };
}

async function makeOrder({ user, status = "confirmed", createdAt = null }) {
  const r = await db.query(
    `INSERT INTO orders (order_number, currency, subtotal, shipping, discount, total,
                         customer_email, customer_name, shipping_address, billing_address, status, user_id${createdAt ? ", created_at" : ""})
     VALUES ($1, 'GBP', 10, 0, 0, 10, $2, 'Test Customer', '{}'::jsonb, '{}'::jsonb, $3, $4${createdAt ? ", $5" : ""})
     RETURNING id`,
    createdAt
      ? [nextNumber("P2A"), `p2-order-${stamp}-${counter}@example.test`, status, user.id, createdAt]
      : [nextNumber("P2"), `p2-order-${stamp}-${counter}@example.test`, status, user.id]
  );
  const id = Number(r.rows[0].id);
  createdOrders.push(id);
  return id;
}

async function makeParcel(orderId, parcelNumber, fields = {}) {
  const f = { tracking_status: "out_for_delivery", estimated_delivery_date: null, dispatched_at: null, delivered_at: null, ...fields };
  const r = await db.query(
    `INSERT INTO order_shipments (order_id, parcel_number, courier_code, tracking_status,
                                  estimated_delivery_date, dispatched_at, delivered_at)
     VALUES ($1, $2, 'royal_mail', $3, $4, $5, $6) RETURNING id`,
    [orderId, parcelNumber, f.tracking_status, f.estimated_delivery_date, f.dispatched_at, f.delivered_at]
  );
  return Number(r.rows[0].id);
}

function tomorrowIso(offsetDays = 1) {
  return new Date(Date.now() + offsetDays * DAY_MS).toISOString().slice(0, 10);
}

async function expectAppError(promise, status, code) {
  await assert.rejects(promise, (err) => err.status === status && err.code === code, `expected ${status} ${code}`);
}

const customer = { id: null, role: "customer" };
const other = { id: null, role: "customer" };
const staff = { id: null, role: "admin" };

before(async () => {
  if (!REAL_DB) return;
  // The Phase 2 tables must exist in the test database.
  await db.query(read("backend/database/order_phase2_requests.sql"));
  customer.id = (await makeUser("cust")).id;
  other.id = (await makeUser("other")).id;
  staff.id = (await makeUser("staff", "admin")).id;
});

after(async () => {
  if (REAL_DB) {
    for (const orderId of createdOrders) {
      await db.query("DELETE FROM order_returns WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_issues WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM delivery_reschedule_requests WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_delivery_preferences WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_tracking_events WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_shipments WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM orders WHERE id = $1", [orderId]);
    }
    for (const id of createdUsers) await db.query("DELETE FROM users WHERE id = $1", [id]);
    await db.pool.end();
  }
});

realTest("delivery instructions: the owner saves them, another customer gets 404, a dispatched order is locked", async () => {
  const orderId = await makeOrder({ user: customer, status: "confirmed" });
  const saved = await requests.savePreferences(orderId, customer, { instructions: "Gate code 1234 is not needed. Ring once.", safePlace: "Back porch" });
  assert.equal(saved.instructions, "Gate code 1234 is not needed. Ring once.");
  assert.equal(saved.safePlace, "Back porch");
  assert.equal(saved.editable, true);
  await expectAppError(requests.getPreferences(orderId, other), 404, "ORDER_NOT_FOUND");
  await expectAppError(requests.savePreferences(orderId, other, { instructions: "Hijack attempt here" }), 404, "ORDER_NOT_FOUND");

  const shipped = await makeOrder({ user: customer, status: "shipped" });
  await expectAppError(requests.savePreferences(shipped, customer, { instructions: "Too late to change" }), 409, "PREFERENCES_LOCKED");
});

realTest("delivery instructions: invalid text is rejected with field errors", async () => {
  const orderId = await makeOrder({ user: customer, status: "pending" });
  await assert.rejects(
    requests.savePreferences(orderId, customer, { instructions: "x".repeat(501) }),
    (err) => err.code === "VALIDATION_ERROR" && err.errors[0].field === "instructions"
  );
});

realTest("rescheduling: one open request per parcel, the owner can cancel it, and approval moves the date", async () => {
  const orderId = await makeOrder({ user: customer, status: "shipped" });
  const parcelId = await makeParcel(orderId, 1, { tracking_status: "out_for_delivery" });
  const date = tomorrowIso(2);

  const first = await requests.requestReschedule(orderId, 1, customer, { requestedDate: date, customerNote: "Please after 5pm" });
  assert.equal(first.status, "requested");
  assert.equal(first.requestedDate, date);
  await expectAppError(requests.requestReschedule(orderId, 1, customer, { requestedDate: tomorrowIso(3) }), 409, "RESCHEDULE_ALREADY_REQUESTED");
  await expectAppError(requests.requestReschedule(orderId, 1, other, { requestedDate: date }), 404, "ORDER_NOT_FOUND");
  await expectAppError(requests.requestReschedule(orderId, 9, customer, { requestedDate: date }), 404, "PARCEL_NOT_FOUND");

  const cancelled = await requests.cancelReschedule(orderId, first.id, customer);
  assert.equal(cancelled.status, "cancelled");
  await expectAppError(requests.cancelReschedule(orderId, first.id, customer), 409, "RESCHEDULE_NOT_OPEN");

  const second = await requests.requestReschedule(orderId, 1, customer, { requestedDate: date });
  const decided = await requests.decideReschedule(second.id, staff, { decision: "approve", adminNote: "Approved for that day" });
  assert.equal(decided.status, "approved");
  const row = await db.query("SELECT to_char(estimated_delivery_date, 'YYYY-MM-DD') AS d FROM order_shipments WHERE id = $1", [parcelId]);
  assert.equal(row.rows[0].d, date, "the parcel's estimated date moved to the approved day");
  await expectAppError(requests.decideReschedule(second.id, staff, { decision: "decline" }), 409, "RESCHEDULE_NOT_OPEN");
});

realTest("rescheduling: a declined request leaves the estimated date alone; a delivered parcel cannot be rescheduled", async () => {
  const orderId = await makeOrder({ user: customer, status: "shipped" });
  const parcelId = await makeParcel(orderId, 1, { tracking_status: "in_transit", estimated_delivery_date: "2030-01-01" });
  const req = await requests.requestReschedule(orderId, 1, customer, { requestedDate: tomorrowIso(4) });
  await requests.decideReschedule(req.id, staff, { decision: "decline", adminNote: "Courier cannot do that day" });
  const row = await db.query("SELECT to_char(estimated_delivery_date, 'YYYY-MM-DD') AS d FROM order_shipments WHERE id = $1", [parcelId]);
  assert.equal(row.rows[0].d, "2030-01-01");

  const doneOrder = await makeOrder({ user: customer, status: "delivered" });
  await makeParcel(doneOrder, 1, { tracking_status: "delivered", delivered_at: new Date().toISOString() });
  await expectAppError(requests.requestReschedule(doneOrder, 1, customer, { requestedDate: tomorrowIso(1) }), 409, "PARCEL_CLOSED");
});

realTest("issues: a short description is rejected, a valid report is saved, and staff follow the transitions", async () => {
  const orderId = await makeOrder({ user: customer, status: "delivered" });
  await makeParcel(orderId, 1, { tracking_status: "delivered", delivered_at: new Date().toISOString() });
  await assert.rejects(requests.reportIssue(orderId, customer, { category: "damaged", description: "short" }), (e) => e.code === "VALIDATION_ERROR");
  await assert.rejects(requests.reportIssue(orderId, customer, { category: "bogus", description: "The box was crushed on arrival." }), (e) => e.code === "VALIDATION_ERROR");
  const issue = await requests.reportIssue(orderId, customer, { category: "damaged", description: "The box was crushed on arrival.", parcelNumber: 1 });
  assert.equal(issue.status, "open");
  assert.equal(issue.parcelNumber, 1);

  const inReview = await requests.adminUpdateIssue(issue.id, staff, { status: "in_review" });
  assert.equal(inReview.status, "in_review");
  const resolved = await requests.adminUpdateIssue(issue.id, staff, { status: "resolved", adminResolution: "Replacement sent." });
  assert.equal(resolved.status, "resolved");
  assert.ok(resolved.resolvedAt, "resolved_at is set");
  await expectAppError(requests.adminUpdateIssue(issue.id, staff, { status: "in_review" }), 409, "ISSUE_TRANSITION_NOT_ALLOWED");
  await expectAppError(requests.reportIssue(orderId, other, { category: "other", description: "Not my order to report" }), 404, "ORDER_NOT_FOUND");
});

realTest("returns: only delivered orders qualify, one open request per order, and the lifecycle is enforced", async () => {
  const orderId = await makeOrder({ user: customer, status: "confirmed" });
  await expectAppError(requests.requestReturn(orderId, customer, { requestType: "return", reason: "Changed my mind about it" }), 409, "RETURN_NOT_ELIGIBLE");

  const deliveredOrder = await makeOrder({ user: customer, status: "delivered" });
  await makeParcel(deliveredOrder, 1, { tracking_status: "delivered", delivered_at: new Date().toISOString() });
  const ret = await requests.requestReturn(deliveredOrder, customer, { requestType: "return", reason: "Does not fit the space" });
  assert.equal(ret.status, "requested");
  await expectAppError(requests.requestReturn(deliveredOrder, customer, { requestType: "replacement", reason: "Second request" }), 409, "RETURN_ALREADY_OPEN");

  await expectAppError(requests.adminUpdateReturn(ret.id, staff, { status: "item_received" }), 409, "RETURN_TRANSITION_NOT_ALLOWED");
  await requests.adminUpdateReturn(ret.id, staff, { status: "approved", adminNote: "Label sent" });
  await requests.adminUpdateReturn(ret.id, staff, { status: "item_received", courierTrackingNumber: "RM123456789GB" });
  await expectAppError(requests.adminUpdateReturn(ret.id, staff, { status: "replacement_sent" }), 409, "RETURN_TRANSITION_NOT_ALLOWED");
  const refunded = await requests.adminUpdateReturn(ret.id, staff, { status: "refund_recorded" });
  assert.equal(refunded.status, "refund_recorded");
  assert.equal(refunded.courierTrackingNumber, "RM123456789GB");
  const closed = await requests.adminUpdateReturn(ret.id, staff, { status: "closed" });
  assert.equal(closed.status, "closed");

  // A closed return frees the order for a new request.
  const again = await requests.requestReturn(deliveredOrder, customer, { requestType: "replacement", reason: "The second item is faulty" });
  assert.equal(again.requestType, "replacement");
});

realTest("analytics counts only the orders in the range, with exact figures", async () => {
  // Orders placed on 2001-01-15, so the range is isolated from other test data.
  const day = "2001-01-15 12:00:00";
  const c = { id: customer.id };
  const o1 = await makeOrder({ user: c, status: "delivered", createdAt: day });
  await makeParcel(o1, 1, { tracking_status: "delivered", dispatched_at: "2001-01-15 08:00", estimated_delivery_date: "2001-01-20", delivered_at: "2001-01-18 08:00" }); // on time, 3 days
  const o2 = await makeOrder({ user: c, status: "delivered", createdAt: day });
  await makeParcel(o2, 1, { tracking_status: "delivered", dispatched_at: "2001-01-15 08:00", estimated_delivery_date: "2001-01-10", delivered_at: "2001-01-18 08:00" }); // late, 3 days
  const o3 = await makeOrder({ user: c, status: "delivered", createdAt: day });
  await makeParcel(o3, 1, { tracking_status: "delivered", dispatched_at: "2001-01-15 08:00", estimated_delivery_date: null, delivered_at: "2001-01-17 08:00" }); // no estimate, 2 days
  const o4 = await makeOrder({ user: c, status: "refunded", createdAt: day });
  await makeParcel(o4, 1, { tracking_status: "returned" });
  const o5 = await makeOrder({ user: c, status: "cancelled", createdAt: day });
  await makeParcel(o5, 1, { tracking_status: "cancelled" });
  const o6 = await makeOrder({ user: c, status: "shipped", createdAt: day });
  await makeParcel(o6, 1, { tracking_status: "in_transit" });

  const issue = await makeOrder({ user: c, status: "delivered", createdAt: day });
  await requests.reportIssue(issue, { id: c.id, role: "customer" }, { category: "late", description: "Arrived two days late." });

  const report = await analytics.report({ from: "2001-01-15", to: "2001-01-15" });
  assert.equal(report.totals.parcels, 6);
  assert.equal(report.totals.delivered, 3);
  assert.equal(report.totals.onTime, 1);
  assert.equal(report.totals.late, 1);
  assert.equal(report.totals.deliveredNoEstimate, 1);
  assert.equal(report.totals.returned, 1);
  assert.equal(report.totals.cancelled, 1);
  assert.equal(report.totals.open, 1);
  assert.equal(report.totals.averageDaysToDeliver, 2.7);
  assert.equal(report.rates.successRate, 60, "3 delivered out of 3 + 1 returned + 1 cancelled");
  assert.equal(report.rates.onTimeRate, 50, "1 on time out of 1 + 1 late");
  assert.equal(report.issues.total, 1);
  assert.equal(report.issues.byCategory.late, 1);
  assert.equal(report.issues.byStatus.open, 1);
  assert.ok(report.definitions.successRate);
});