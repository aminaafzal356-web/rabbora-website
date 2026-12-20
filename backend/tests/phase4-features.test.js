// Rabbora Living — Phase 4 features (permanent preferences, SMS, feedback, premium
// delivery options, reschedule/return notifications, analytics, audit).
//
// Pure tests always run. Database tests run only when RUN_DB_TESTS=1 AND
// ORDER_TRACKING_TEST_DB names a database whose name contains "test". They create
// their own users, orders and rows, and remove them afterwards.
//
// No real SMS, email or courier call is made. The only SMS adapter used here is a
// TEST DOUBLE that never touches the network; it is removed after the tests and is
// never registered by application code.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;
const RUN = process.env.RUN_DB_TESTS === "1" && /test/i.test(REAL_DB);

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const withoutComments = (text) => text.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

const preferences = require("../services/deliveryPreferenceService");
const options = require("../services/deliveryOptionsService");
const feedback = require("../services/deliveryFeedbackService");
const sms = require("../services/smsNotificationService");
const smsCore = require("../services/smsService");
const customerRequests = require("../services/customerRequestsService");
const analytics = require("../services/deliveryAnalyticsService");
const notifications = require("../services/customerNotificationService");
const db = require("../config/db");

const dbTest = (name, fn) => {
  if (RUN) return test(name, fn);
  return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
};

async function expectAppError(promise, status, code) {
  await assert.rejects(promise, (err) => err.status === status && err.code === code, `expected ${status} ${code}`);
}

// ---------------------------------------------------------------
// Pure: migration and rollback safety
// ---------------------------------------------------------------

test("the Phase 4 migration only adds objects: no drops, deletes or truncates", () => {
  const sql = withoutComments(read("backend/database/order_phase4_features.sql"));
  assert.match(sql, /^\s*BEGIN;/m);
  assert.match(sql, /^\s*COMMIT;/m);
  assert.doesNotMatch(sql, /\bDROP\s+(TABLE|COLUMN|CONSTRAINT|INDEX)\b/i);
  assert.doesNotMatch(sql, /\bDELETE\s+FROM\b/i);
  assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
  assert.doesNotMatch(sql, /\bALTER\s+TABLE\s+(orders|users|order_shipments|order_issues|order_returns|delivery_reschedule_requests)\b/i,
    "existing tables are not altered");
  for (const t of ["customer_delivery_preferences", "sms_consents", "sms_messages", "delivery_feedback", "delivery_service_options", "order_delivery_selections"]) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${t}\\b`), `${t} is created idempotently`);
  }
});

test("the Phase 4 rollback only renames: it never drops or deletes data", () => {
  const sql = withoutComments(read("backend/database/order_phase4_features_rollback.sql"));
  assert.match(sql, /RENAME TO/);
  assert.doesNotMatch(sql, /\bDROP\b/i);
  assert.doesNotMatch(sql, /\bDELETE\b/i);
  assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
});

test("the SMS queue never stores message text (only template name and last four digits)", () => {
  const src = read("backend/services/smsNotificationService.js");
  const insert = src.match(/INSERT INTO sms_messages[\s\S]*?RETURNING id/);
  assert.ok(insert, "queue insert found");
  assert.doesNotMatch(insert[0], /\bbody\b/, "the insert has no body column");
  assert.match(insert[0], /phone_last4/);
});

// ---------------------------------------------------------------
// Pure: permanent preferences
// ---------------------------------------------------------------

test("account delivery preferences reject overlong text before touching the database", async () => {
  await assert.rejects(preferences.saveAccountPreferences(1, { instructions: "x".repeat(501) }), (e) => e.code === "VALIDATION_ERROR");
  await assert.rejects(preferences.saveAccountPreferences(1, { safePlace: "a\u0007b" }), (e) => e.code === "VALIDATION_ERROR");
});

// ---------------------------------------------------------------
// Pure: premium delivery options
// ---------------------------------------------------------------

test("option input: a valid service passes and is normalised", () => {
  const v = options.checkInput(
    { code: "next_day", label: "Next day", description: "Before 1pm", pricePence: 499, minOrderPence: 2000, postcodePrefixes: "sw1, E1A", active: true },
    { requireCode: true }
  );
  assert.equal(v.code, "next_day");
  assert.equal(v.pricePence, 499);
  assert.deepEqual(v.postcodePrefixes, ["SW1", "E1A"]);
  assert.equal(v.active, true);
});

test("option input: bad code, price, minimum, postcode area and active flag are rejected", () => {
  const base = { code: "ok_code", label: "Name", pricePence: 100 };
  const bad = [
    { ...base, code: "Bad Code" },
    { ...base, pricePence: -1 },
    { ...base, pricePence: 1.5 },
    { ...base, pricePence: 60000 },
    { ...base, minOrderPence: -5 },
    { ...base, postcodePrefixes: ["SW1A 1AA"] },
    { ...base, postcodePrefixes: "12345" },
    { ...base, active: "yes" },
    { ...base, label: "" },
  ];
  for (const b of bad) {
    assert.throws(() => options.checkInput(b, { requireCode: true }), (e) => e.code === "VALIDATION_ERROR", JSON.stringify(b));
  }
});

test("a service is offered only when active, above its minimum, and in its postcode areas", () => {
  const order = { subtotalPence: 5000, postcode: "SW1A 1AA" };
  const base = { active: true, min_order_pence: 0, postcode_prefixes: ["SW1"] };
  assert.equal(options.eligible(base, order), true);
  assert.equal(options.eligible({ ...base, active: false }, order), false, "inactive is never offered");
  assert.equal(options.eligible({ ...base, min_order_pence: 6000 }, order), false, "below the minimum order");
  assert.equal(options.eligible({ ...base, postcode_prefixes: ["M1"] }, order), false, "outside the postcode areas");
  assert.equal(options.eligible({ ...base, postcode_prefixes: [] }, { ...order, postcode: "M1 1AA" }), true, "an empty list means everywhere");
  assert.equal(options.eligible(base, { ...order, postcode: "" }), false, "no postcode means not in any area");
});

// ---------------------------------------------------------------
// Pure: ratings
// ---------------------------------------------------------------

test("a rating must be a whole number of stars from 1 to 5", () => {
  for (const ok of [1, 5, "3", " 4 "]) assert.notEqual(feedback.ratingFrom(ok), null, `${ok} is accepted`);
  for (const bad of [0, 6, "x", 3.5, "6", null, undefined]) assert.equal(feedback.ratingFrom(bad), null, `${bad} is rejected`);
});

// ---------------------------------------------------------------
// Pure: SMS rules
// ---------------------------------------------------------------

test("SMS wording comes from fixed templates and only fills in the order number", () => {
  assert.match(sms.renderTemplate("delivery_update", "RB-1001"), /order RB-1001/);
  const cleaned = sms.renderTemplate("order_update", "<script>1</script>");
  assert.doesNotMatch(cleaned, /[<>]/, "unsafe characters are removed from the order number");
  assert.equal(sms.renderTemplate("not_a_template", "RB-1"), null);
  for (const text of Object.values(sms.TEMPLATES)) assert.doesNotMatch(text, /\{(phone|name|address|amount)\}/);
});

test("SMS retries wait 2, 4, 8 and 16 minutes, and stop after 5 attempts", () => {
  assert.deepEqual([1, 2, 3, 4].map(sms.backoffMinutes), [2, 4, 8, 16]);
  assert.equal(sms.MAX_ATTEMPTS, 5);
});

test("consent needs an explicit tick and a real international number", async () => {
  await assert.rejects(sms.grantConsent(1, { phone: "+447700900000" }), (e) => e.code === "VALIDATION_ERROR", "no tick, no consent");
  await assert.rejects(sms.grantConsent(1, { consent: true, phone: "07700 900000" }), (e) => e.code === "VALIDATION_ERROR", "national format is not accepted");
  await assert.rejects(sms.grantConsent(1, { consent: "yes", phone: "+447700900000" }), (e) => e.code === "VALIDATION_ERROR", "consent must be the boolean true");
});

test("with no SMS provider configured, SMS is off and nothing is sent", async () => {
  const saved = { SMS_PROVIDER: process.env.SMS_PROVIDER };
  delete process.env.SMS_PROVIDER;
  try {
    assert.equal(smsCore.status().enabled, false, "SMS is disabled by default");
    const result = await smsCore.sendSms({ to: "+447700900000", body: "Test" }, process.env);
    assert.equal(result.sent, false, "never reported as sent");
    assert.equal(result.reason, "not_configured");
  } finally {
    if (saved.SMS_PROVIDER !== undefined) process.env.SMS_PROVIDER = saved.SMS_PROVIDER;
  }
});

// ---------------------------------------------------------------
// Database tests
// ---------------------------------------------------------------

const createdUsers = [];
const createdOrders = [];
const createdOptions = [];
const createdFeedback = [];
const createdReschedules = [];
const createdReturns = [];
let counter = 0;
const stamp = `${Date.now()}`.slice(-7);
const customer = { id: null, role: "customer" };
const other = { id: null, role: "customer" };
let staff = null;
const env = {};

async function makeUser(label, role = "customer") {
  counter += 1;
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Test', $1, $2, '+447700900123', $3, $4) RETURNING id`,
    [`P4-${label}-${stamp}`, `p4-${label}-${stamp}-${counter}@example.test`, "t".repeat(60), role]
  );
  const id = Number(r.rows[0].id);
  createdUsers.push(id);
  return { id, role, firstName: "Test", lastName: `P4-${label}` };
}

async function makeOrder(user, { status = "delivered", postcode = "SW1A 1AA", subtotal = 60 } = {}) {
  counter += 1;
  const r = await db.query(
    `INSERT INTO orders (order_number, currency, subtotal, shipping, discount, total,
                         customer_email, customer_name, shipping_address, billing_address, status, user_id)
     VALUES ($1, 'GBP', $2, 0, 0, $2, $3, 'Test Customer', $4::jsonb, '{}'::jsonb, $5, $6) RETURNING id`,
    [`P4${stamp}${counter}`, subtotal, `p4-order-${stamp}-${counter}@example.test`, JSON.stringify({ postcode }), status, user.id]
  );
  const id = Number(r.rows[0].id);
  createdOrders.push(id);
  return id;
}

async function makeParcel(orderId, parcelNumber, trackingStatus = "delivered") {
  const r = await db.query(
    `INSERT INTO order_shipments (order_id, parcel_number, courier_code, tracking_status, delivered_at)
     VALUES ($1, $2, 'royal_mail', $3, $4) RETURNING id`,
    [orderId, parcelNumber, trackingStatus, trackingStatus === "delivered" ? new Date() : null]
  );
  return Number(r.rows[0].id);
}

before(async () => {
  if (!RUN) return;
  await db.query(read("backend/database/order_phase2_requests.sql"));
  await db.query(read("backend/database/order_support_tickets.sql"));
  await db.query(read("backend/database/order_phase4_features.sql"));
  customer.id = (await makeUser("cust")).id;
  other.id = (await makeUser("other")).id;
  staff = await makeUser("staff", "admin");
  env.SMS_PROVIDER = process.env.SMS_PROVIDER;
});

after(async () => {
  if (!RUN) return;
  // Remove the test double adapter and restore the environment.
  smsCore.unregisterAll();
  if (env.SMS_PROVIDER === undefined) delete process.env.SMS_PROVIDER;
  else process.env.SMS_PROVIDER = env.SMS_PROVIDER;

  for (const id of createdOptions) {
    await db.query("DELETE FROM order_delivery_selections WHERE option_id = $1", [id]);
    await db.query("DELETE FROM delivery_service_options WHERE id = $1", [id]);
  }
  for (const orderId of createdOrders) {
    await db.query("DELETE FROM sms_messages WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM customer_notifications WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM admin_activity_log WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM delivery_feedback WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM order_delivery_selections WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM delivery_reschedule_requests WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM order_returns WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM order_delivery_preferences WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM order_shipments WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM orders WHERE id = $1", [orderId]);
  }
  for (const id of createdUsers) {
    await db.query("DELETE FROM sms_consents WHERE user_id = $1", [id]);
    await db.query("DELETE FROM customer_delivery_preferences WHERE user_id = $1", [id]);
    await db.query("DELETE FROM users WHERE id = $1", [id]);
  }
  await db.pool.end();
});

dbTest("account preferences are saved, and an order keeps its own instructions when they change", async () => {
  await preferences.saveAccountPreferences(customer.id, { instructions: "Leave with the neighbour", safePlace: "Blue bin" });
  const saved = await preferences.getAccountPreferences(customer.id);
  assert.equal(saved.instructions, "Leave with the neighbour");

  const orderId = await makeOrder(customer, { status: "pending" });
  // No order-specific instructions yet: the account's are suggested, not stored.
  const before1 = await customerRequests.getPreferences(orderId, customer);
  assert.equal(before1.updatedAt, null, "the order has no stored instructions");
  assert.equal(before1.suggestion.instructions, "Leave with the neighbour");

  // The customer saves different instructions on this order.
  await customerRequests.savePreferences(orderId, customer, { instructions: "Ring twice", safePlace: null });
  const after1 = await customerRequests.getPreferences(orderId, customer);
  assert.equal(after1.instructions, "Ring twice", "the order keeps its own choice");
  const still = await preferences.getAccountPreferences(customer.id);
  assert.equal(still.instructions, "Leave with the neighbour", "the account default is not overwritten by the order");
});

dbTest("a customer cannot read another customer's order preferences or delivery options", async () => {
  const orderId = await makeOrder(customer, { status: "pending" });
  await expectAppError(customerRequests.getPreferences(orderId, other), 404, "ORDER_NOT_FOUND");
  await expectAppError(options.customerOptions(orderId, other), 404, "ORDER_NOT_FOUND");
  await expectAppError(feedback.getFeedback(orderId, 1, other), 404, "ORDER_NOT_FOUND");
});

dbTest("SMS: consent is needed, withdrawal stops it, and with no provider nothing is marked sent", async () => {
  delete process.env.SMS_PROVIDER;
  const orderId = await makeOrder(customer, { status: "pending" });
  const dedupeKey = `test:${orderId}:none`;

  const noConsent = await sms.queueSms({ userId: customer.id, orderId, orderNumber: "X", category: "order_update", template: "order_update", dedupeKey });
  assert.deepEqual(noConsent, { queued: false, reason: "no_consent" });

  const granted = await sms.grantConsent(customer.id, { consent: true, phone: "+447700900555" });
  assert.equal(granted.status, "granted");
  assert.equal(granted.phoneLast4, "0555", "only the last four digits are shown");
  assert.equal(granted.providerEnabled, false, "the page is told SMS is not set up");

  const queued = await sms.queueSms({ userId: customer.id, orderId, orderNumber: "X", category: "order_update", template: "order_update", dedupeKey });
  assert.equal(queued.queued, false, "no provider means not queued for sending");
  assert.equal(queued.reason, "provider_not_configured");

  const row = await db.query("SELECT status, reason, provider_message_id FROM sms_messages WHERE dedupe_key = $1", [`sms:${customer.id}:${dedupeKey}`]);
  assert.equal(row.rows[0].status, "not_sent", "recorded as not sent, never as sent");
  assert.equal(row.rows[0].provider_message_id, null);

  const again = await sms.queueSms({ userId: customer.id, orderId, orderNumber: "X", category: "order_update", template: "order_update", dedupeKey });
  assert.equal(again.reason, "duplicate", "the same event is recorded once");

  const withdrawn = await sms.withdrawConsent(customer.id);
  assert.equal(withdrawn.status, "withdrawn");
  const afterWithdraw = await sms.queueSms({ userId: customer.id, orderId, orderNumber: "X", category: "order_update", template: "order_update", dedupeKey: `${dedupeKey}:2` });
  assert.equal(afterWithdraw.reason, "no_consent", "after opting out nothing is queued");
});

dbTest("SMS retries: a temporary error waits and retries, a success needs a provider id, and attempts are capped", async () => {
  // TEST DOUBLE: never touches the network. It only lets the retry logic be checked.
  let mode = "fail";
  smsCore.registerProvider({
    name: "testdouble",
    requiredEnv: [],
    send: async () => (mode === "fail" ? { sent: false } : { sent: true, providerMessageId: "test-msg-1" }),
  });
  process.env.SMS_PROVIDER = "testdouble";
  try {
    await sms.grantConsent(customer.id, { consent: true, phone: "+447700900777" });
    const orderId = await makeOrder(customer, { status: "pending" });
    const key = `test:${orderId}:retry`;
    const q = await sms.queueSms({ userId: customer.id, orderId, orderNumber: "R1", category: "order_update", template: "order_update", dedupeKey: key });
    assert.equal(q.queued, true, "queued when a provider is set");

    const now = new Date();
    const first = await sms.processDueSms({ now });
    assert.equal(first.retry, 1, "a temporary failure is scheduled for retry");
    const dbKey = `sms:${customer.id}:${key}`;
    const afterFirst = await db.query("SELECT status, attempts, next_attempt_at, provider_message_id FROM sms_messages WHERE dedupe_key = $1", [dbKey]);
    assert.equal(afterFirst.rows[0].status, "queued");
    assert.equal(afterFirst.rows[0].attempts, 1);
    assert.equal(afterFirst.rows[0].provider_message_id, null, "no provider id is ever invented");

    // Nothing is due yet, so a run now sends nothing.
    const early = await sms.processDueSms({ now });
    assert.equal(early.retry + early.sent + early.failed, 0);

    // Later, the provider works and returns a message id: the message is sent.
    mode = "ok";
    const later = new Date(now.getTime() + 60 * 60000);
    const second = await sms.processDueSms({ now: later });
    assert.equal(second.sent, 1);
    const sent = await db.query("SELECT status, provider_message_id FROM sms_messages WHERE dedupe_key = $1", [dbKey]);
    assert.equal(sent.rows[0].status, "sent");
    assert.equal(sent.rows[0].provider_message_id, "test-msg-1");
  } finally {
    smsCore.unregisterAll();
    delete process.env.SMS_PROVIDER;
  }
});

dbTest("SMS retries stop after the maximum number of attempts", async () => {
  smsCore.registerProvider({ name: "testdouble", requiredEnv: [], send: async () => ({ sent: false }) });
  process.env.SMS_PROVIDER = "testdouble";
  try {
    await sms.grantConsent(customer.id, { consent: true, phone: "+447700900778" });
    const orderId = await makeOrder(customer, { status: "pending" });
    const key = `test:${orderId}:cap`;
    await sms.queueSms({ userId: customer.id, orderId, orderNumber: "C1", category: "order_update", template: "order_update", dedupeKey: key });
    let when = new Date();
    for (let i = 0; i < sms.MAX_ATTEMPTS; i += 1) {
      when = new Date(when.getTime() + 24 * 60 * 60000);
      await sms.processDueSms({ now: when });
    }
    const row = await db.query("SELECT status, attempts FROM sms_messages WHERE dedupe_key = $1", [`sms:${customer.id}:${key}`]);
    assert.equal(row.rows[0].status, "failed");
    assert.equal(row.rows[0].attempts, sms.MAX_ATTEMPTS);
  } finally {
    smsCore.unregisterAll();
    delete process.env.SMS_PROVIDER;
  }
});

dbTest("feedback: only once the parcel is delivered, only once per parcel, and staff can hide it", async () => {
  const orderId = await makeOrder(customer, { status: "shipped" });
  await makeParcel(orderId, 1, "order_placed");
  await expectAppError(feedback.submitFeedback(orderId, 1, customer, { rating: 4 }), 409, "PARCEL_NOT_DELIVERED");

  const delivered = await makeOrder(customer, { status: "delivered" });
  await makeParcel(delivered, 1, "delivered");
  const before = await feedback.getFeedback(delivered, 1, customer);
  assert.equal(before.canRate, true);

  await assert.rejects(feedback.submitFeedback(delivered, 1, customer, { rating: 9 }), (e) => e.code === "VALIDATION_ERROR");
  const given = await feedback.submitFeedback(delivered, 1, customer, { rating: 5, comment: "Arrived in perfect condition." });
  assert.equal(given.feedback.rating, 5);
  assert.equal(given.canRate, false);
  const rows = await db.query("SELECT id FROM delivery_feedback WHERE order_id = $1", [delivered]);
  createdFeedback.push(...rows.rows.map((r) => Number(r.id)));

  await expectAppError(feedback.submitFeedback(delivered, 1, customer, { rating: 1 }), 409, "FEEDBACK_ALREADY_GIVEN");
  await expectAppError(feedback.getFeedback(delivered, 1, other), 404, "ORDER_NOT_FOUND");

  const id = createdFeedback[createdFeedback.length - 1];
  const hidden = await feedback.adminSetHidden(id, staff, { hidden: true });
  assert.equal(hidden.hidden, true);
  const afterHide = await feedback.getFeedback(delivered, 1, customer);
  assert.equal(afterHide.feedback, null, "a hidden rating is not shown to the customer");
  assert.equal(afterHide.canRate, false, "and the customer still cannot rate again");

  const audit = await db.query("SELECT action FROM admin_activity_log WHERE entity_type = 'delivery_feedback' AND entity_id = $1", [id]);
  assert.ok(audit.rows.some((r) => r.action === "feedback.hide"), "the hide is in the audit trail");

  const shown = await feedback.adminSetHidden(id, staff, { hidden: false });
  assert.equal(shown.hidden, false);
  const list = await feedback.adminList({ hidden: "false" });
  assert.ok(list.some((f) => f.id === id), "admin list can filter");
});

dbTest("premium delivery: inactive and ineligible services are never offered; a choice records its price and is locked after dispatch", async () => {
  const activeCode = `p4_active_${stamp}`;
  const off = await options.adminCreate(staff, { code: `p4_off_${stamp}`, label: "Off", pricePence: 300, active: false });
  createdOptions.push(off.id);
  const on = await options.adminCreate(staff, { code: activeCode, label: "Same day", pricePence: 899, minOrderPence: 5000, postcodePrefixes: ["SW1"], active: true });
  createdOptions.push(on.id);

  const inArea = await makeOrder(customer, { status: "pending", postcode: "SW1A 2AA", subtotal: 60 });
  const offered = await options.customerOptions(inArea, customer);
  const ids = offered.options.map((o) => o.id);
  assert.ok(ids.includes(on.id), "the eligible active service is offered");
  assert.ok(!ids.includes(off.id), "the inactive service is not offered");

  const outside = await makeOrder(customer, { status: "pending", postcode: "M1 1AA", subtotal: 60 });
  const outsideOffered = await options.customerOptions(outside, customer);
  assert.ok(!outsideOffered.options.some((o) => o.id === on.id), "outside the postcode area it is not offered");
  await expectAppError(options.customerSelect(outside, customer, { optionId: on.id }), 409, "DELIVERY_OPTION_UNAVAILABLE");

  const chosen = await options.customerSelect(inArea, customer, { optionId: on.id });
  assert.equal(chosen.selected.pricePence, 899, "the price at the time of choice is recorded");
  assert.equal(chosen.selected.label, "Same day");

  // Admin changes the price afterwards: the order keeps the price it was chosen at.
  await options.adminUpdate(staff, on.id, { label: "Same day (new)", pricePence: 1500, minOrderPence: 5000, postcodePrefixes: ["SW1"], active: true });
  const kept = await options.customerOptions(inArea, customer);
  assert.equal(kept.selected.pricePence, 899, "a past choice does not change");

  const dispatched = await makeOrder(customer, { status: "shipped", postcode: "SW1A 2AA" });
  await expectAppError(options.customerSelect(dispatched, customer, { optionId: on.id }), 409, "DELIVERY_OPTION_LOCKED");

  const audited = await db.query("SELECT action FROM admin_activity_log WHERE entity_type = 'delivery_service_option' AND entity_id = $1", [on.id]);
  assert.ok(audited.rows.some((r) => r.action === "delivery_option.create"));
  assert.ok(audited.rows.some((r) => r.action === "delivery_option.update"));
});

dbTest("a reschedule decision notifies the customer and is written to the audit trail", async () => {
  const orderId = await makeOrder(customer, { status: "shipped" });
  const shipmentId = await makeParcel(orderId, 1, "order_placed");
  const requested = new Date(Date.now() + 3 * 24 * 60 * 60000).toISOString().slice(0, 10);
  const r = await db.query(
    "INSERT INTO delivery_reschedule_requests (order_id, shipment_id, requested_date) VALUES ($1, $2, $3) RETURNING id",
    [orderId, shipmentId, requested]
  );
  const requestId = Number(r.rows[0].id);
  createdReschedules.push(requestId);

  const before = await notifications.listForUser(customer.id, { limit: 200 });
  await customerRequests.decideReschedule(requestId, staff, { decision: "approve", adminNote: "Confirmed" });
  const after = await notifications.listForUser(customer.id, { limit: 200 });
  assert.equal(after.notifications.length, before.notifications.length + 1, "one notification is created");
  const note = after.notifications.find((n) => n.category === "rescheduling");
  assert.ok(note, "the notification is in the customer's centre");
  assert.equal(note.linkPath, `/order-requests.html?order=${orderId}`);

  const audit = await db.query("SELECT action, actor_user_id FROM admin_activity_log WHERE entity_type = 'delivery_reschedule_request' AND entity_id = $1", [requestId]);
  assert.equal(audit.rows[0].action, "reschedule.approve");
  assert.equal(Number(audit.rows[0].actor_user_id), staff.id);
});

dbTest("a return status change notifies the customer without any staff note", async () => {
  const orderId = await makeOrder(customer, { status: "delivered" });
  const r = await db.query(
    "INSERT INTO order_returns (order_id, user_id, request_type, reason, admin_note) VALUES ($1, $2, 'return', 'The item does not fit the alcove.', 'INTERNAL: check stock') RETURNING id",
    [orderId, customer.id]
  );
  const returnId = Number(r.rows[0].id);
  createdReturns.push(returnId);

  const before = await notifications.listForUser(customer.id, { limit: 200 });
  await customerRequests.adminUpdateReturn(returnId, staff, { status: "approved" });
  const after = await notifications.listForUser(customer.id, { limit: 200 });
  const note = after.notifications.find((n) => n.category === "return_replacement");
  assert.ok(note, "a return notification is created");
  assert.equal(after.notifications.length, before.notifications.length + 1);
  assert.doesNotMatch(JSON.stringify(note), /INTERNAL/, "the staff note never reaches the customer");
});

dbTest("analytics includes ratings and premium choices from the database", async () => {
  const report = await analytics.report({});
  assert.equal(typeof report.ratings.count, "number");
  assert.ok(report.ratings.count >= 0);
  assert.equal(typeof report.premiumDelivery.total, "number");
  assert.ok(report.premiumDelivery.total >= 1, "the premium choice made in this run is counted");
});

// ---------------------------------------------------------------
// Pure: row-level security on the Phase 4 tables
// ---------------------------------------------------------------

test("the Phase 4 migration turns on row-level security for all six new tables, with no policies or grants", () => {
  const sql = withoutComments(read("backend/database/order_phase4_features.sql"));
  for (const table of ["customer_delivery_preferences", "sms_consents", "sms_messages",
    "delivery_feedback", "delivery_service_options", "order_delivery_selections"]) {
    assert.match(sql, new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`), `${table} must enable RLS`);
  }
  assert.doesNotMatch(sql, /CREATE\s+POLICY/i, "no policy may open these tables to the Data API roles");
  assert.doesNotMatch(sql, /\bGRANT\b/i, "the migration must not grant access to any role");
});

// ---------------------------------------------------------------
// Database: only the actual customer can act on an order
// ---------------------------------------------------------------

dbTest("an admin cannot choose a delivery service on a customer's order, but can still read it; the customer can", async () => {
  const opt = await options.adminCreate(staff, {
    code: `p4adm_${stamp}`, label: "Admin test slot", pricePence: 300, minOrderPence: 0, postcodePrefixes: [], active: true,
  });
  createdOptions.push(opt.id);
  const orderId = await makeOrder(customer, { status: "pending" });

  await expectAppError(options.customerSelect(orderId, staff, { optionId: opt.id }), 404, "ORDER_NOT_FOUND");
  const rows = await db.query("SELECT COUNT(*)::int AS n FROM order_delivery_selections WHERE order_id = $1", [orderId]);
  assert.equal(rows.rows[0].n, 0, "the admin's attempt wrote nothing");

  const view = await options.customerOptions(orderId, staff);
  assert.ok(Array.isArray(view.options), "admin read access is kept");

  const mine = await options.customerSelect(orderId, customer, { optionId: opt.id });
  assert.equal(mine.selected.label, "Admin test slot", "the customer can still choose");
});

dbTest("an admin cannot rate a parcel on a customer's order; the customer can, and staff can still read the rating state", async () => {
  const orderId = await makeOrder(customer, { status: "delivered" });
  await makeParcel(orderId, 1, "delivered");

  await expectAppError(feedback.submitFeedback(orderId, 1, staff, { rating: 5 }), 404, "ORDER_NOT_FOUND");
  const rows = await db.query("SELECT COUNT(*)::int AS n FROM delivery_feedback WHERE order_id = $1", [orderId]);
  assert.equal(rows.rows[0].n, 0, "the admin's attempt wrote no rating");

  const mine = await feedback.submitFeedback(orderId, 1, customer, { rating: 4 });
  assert.equal(mine.feedback.rating, 4, "the customer can still rate");

  const staffView = await feedback.getFeedback(orderId, 1, staff);
  assert.equal(staffView.canRate, false, "staff can still read the rating state");
});

dbTest("an admin cannot change a customer's delivery instructions on the order", async () => {
  const orderId = await makeOrder(customer, { status: "pending" });
  await expectAppError(customerRequests.savePreferences(orderId, staff, { instructions: "Admin edit" }), 404, "ORDER_NOT_FOUND");
  const rows = await db.query("SELECT COUNT(*)::int AS n FROM order_delivery_preferences WHERE order_id = $1", [orderId]);
  assert.equal(rows.rows[0].n, 0, "nothing was saved");
  const read = await customerRequests.getPreferences(orderId, staff);
  assert.ok(read, "admin read access is kept");
});

dbTest("another customer cannot choose a service or rate a parcel on an order that is not theirs", async () => {
  const opt = await options.adminCreate(staff, {
    code: `p4oth_${stamp}`, label: "Other test slot", pricePence: 200, minOrderPence: 0, postcodePrefixes: [], active: true,
  });
  createdOptions.push(opt.id);
  const orderId = await makeOrder(customer, { status: "delivered" });
  await makeParcel(orderId, 1, "delivered");

  await expectAppError(options.customerSelect(orderId, other, { optionId: opt.id }), 404, "ORDER_NOT_FOUND");
  await expectAppError(feedback.submitFeedback(orderId, 1, other, { rating: 3 }), 404, "ORDER_NOT_FOUND");
  const rows = await db.query(
    "SELECT (SELECT COUNT(*) FROM order_delivery_selections WHERE order_id = $1)::int AS s, (SELECT COUNT(*) FROM delivery_feedback WHERE order_id = $1)::int AS f",
    [orderId]
  );
  assert.equal(rows.rows[0].s, 0);
  assert.equal(rows.rows[0].f, 0);
});