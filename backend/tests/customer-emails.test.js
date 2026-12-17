// Rabbora Living — tests for customer email retries and monitoring, order
// confirmation emails, the admin and customer access rules, and the courier
// adapters.
//
// Pure tests (no database) always run.
// Database tests run only when ORDER_TRACKING_TEST_DB names a database whose
// name contains "test" (for example rabbora_test on 127.0.0.1:5433).
// Emails and courier calls are always stubbed. Nothing here sends mail or
// reaches a courier.
// Test-only placeholder: config/session.js refuses to load without SESSION_SECRET
// and this test process does not read backend/.env. Never a real secret.
if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const express = require("express");

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;
const SAFE_TEST_DB = /test/i.test(REAL_DB);

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const queue = require("../services/customerEmailQueue");
const notifications = require("../services/trackingNotificationService");
const orderEmails = require("../services/orderEmailService");
const adminService = require("../services/customerEmailAdminService");
const tracking = require("../services/orderTrackingService");
const courierSync = require("../services/courierSyncService");
const sweep = require("../services/customerEmailSweep");
const couriers = require("../services/couriers");
const base = require("../services/couriers/base");
const db = require("../config/db");

const realTest = (name, fn) => {
  if (!SAFE_TEST_DB) return test(name, { skip: "set ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
  return test(name, fn);
};

// ---------------------------------------------------------------
// Stubs. Nothing is sent.
// ---------------------------------------------------------------

function recorder(behaviour, { delayMs = 0 } = {}) {
  const calls = [];
  const fn = async (message) => {
    calls.push(message);
    if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
    if (behaviour === "accept") return true;
    if (behaviour === "refuse") return false;
    if (typeof behaviour === "function") return behaviour(message);
    throw new Error("unexpected stub behaviour");
  };
  return { fn, calls };
}
const failWithCode = (code) => () => {
  const e = new Error("provider refused the request");
  e.code = code;
  throw e;
};
const failWithResponse = (responseCode) => () => {
  const e = new Error("provider reply");
  e.responseCode = responseCode;
  throw e;
};

// ---------------------------------------------------------------
// Pure rules (no database)
// ---------------------------------------------------------------

test("connection and temporary errors are transient; refused messages are permanent", () => {
  assert.deepEqual(queue.classify({ code: "ECONNREFUSED" }), { code: "ECONNREFUSED", kind: "transient" });
  assert.deepEqual(queue.classify({ code: "ETIMEDOUT" }), { code: "ETIMEDOUT", kind: "transient" });
  assert.deepEqual(queue.classify({ responseCode: 421 }), { code: "SMTP-421", kind: "transient" });
  assert.deepEqual(queue.classify({ responseCode: 550 }), { code: "SMTP-550", kind: "permanent" });
  assert.deepEqual(queue.classify("no-recipient"), { code: "no-recipient", kind: "permanent" });
  assert.deepEqual(queue.classify("not-configured"), { code: "not-configured", kind: "transient" });
});

test("error codes are cut to a short safe string (no message text leaks)", () => {
  const c = queue.classify({ code: "bad code with a@example.test in it" });
  assert.doesNotMatch(c.code, /[@ ]/);
  assert.ok(c.code.length <= 60);
  assert.equal(queue.classify(new Error("secret text")).code, "Error");
});

test("automatic retries wait 5 minutes, then 30 minutes, and at most 3 attempts happen automatically", () => {
  assert.equal(queue.backoffMinutes(1), 5);
  assert.equal(queue.backoffMinutes(2), 30);
  assert.equal(queue.backoffMinutes(3), 30);
  assert.equal(queue.MAX_AUTO_ATTEMPTS, 3);
  assert.equal(queue.MAX_TOTAL_ATTEMPTS, 6);
});

test("the order email kind list matches the database check", () => {
  const sql = read("backend/database/order_tracking_email_retries_and_courier.sql");
  assert.match(sql, /email_type\s+VARCHAR\(30\)\s+NOT NULL\s+CHECK \(email_type IN \('order_confirmation'\)\)/);
});

test("normalising courier events keeps good ones and skips bad ones", () => {
  const now = new Date("2026-12-12T12:00:00Z");
  const { events, skipped } = base.normalizeEvents([
    { externalRef: "ev-2", status: "delivered", occurredAt: "2026-12-12T10:00:00Z", description: "  Left safe place  ", location: "Leeds" },
    { externalRef: "ev-1", status: "accepted", occurredAt: "2026-12-11T09:00:00Z" },
    { externalRef: "", status: "accepted", occurredAt: "2026-12-11T09:00:00Z" },
    { externalRef: "ev-3", status: "teleported", occurredAt: "2026-12-11T09:00:00Z" },
    { externalRef: "ev-4", status: "in_transit", occurredAt: "2030-01-01T00:00:00Z" },
    { externalRef: "ev-5", status: "in_transit", occurredAt: "not a date" },
    null,
  ], now);
  assert.equal(skipped, 5);
  assert.deepEqual(events.map((e) => e.externalRef), ["ev-1", "ev-2"], "sorted oldest first");
  assert.equal(events[0].status, "dispatched");
  assert.equal(events[1].description, "Left safe place");
  assert.equal(events[1].location, "Leeds");
});

test("courier statuses map to ours, and unknown ones map to nothing", () => {
  assert.equal(base.toParcelStatus("accepted"), "dispatched");
  assert.equal(base.toParcelStatus("out_for_delivery"), "out_for_delivery");
  assert.equal(base.toParcelStatus("delivered"), "delivered");
  assert.equal(base.toParcelStatus("exception"), null);
  assert.equal(base.toParcelStatus("constructor"), null, "no prototype lookups");
});

test("real courier adapters stay off: switch, credentials, endpoint, then confirmation", () => {
  const full = {
    COURIER_LIVE_ROYAL_MAIL: "true", ROYAL_MAIL_API_KEY: "k".repeat(20),
    ROYAL_MAIL_TRACKING_URL: "https://api.example.test/track/{trackingNumber}",
  };
  assert.equal(couriers.ADAPTERS.royal_mail.liveState({}).reason, "switched-off", "off by default");
  assert.equal(couriers.ADAPTERS.royal_mail.liveState({ COURIER_LIVE_ROYAL_MAIL: "true" }).reason, "credentials-missing");
  assert.equal(couriers.ADAPTERS.royal_mail.liveState({ ...full, ROYAL_MAIL_TRACKING_URL: "http://plain.example.test/{trackingNumber}" }).reason, "endpoint-missing");
  assert.equal(couriers.ADAPTERS.royal_mail.liveState({ ...full, ROYAL_MAIL_TRACKING_URL: "https://x.example.test/track" }).reason, "endpoint-missing");
  // Everything set, but the format and auth are not confirmed in code: still not live.
  assert.equal(couriers.ADAPTERS.royal_mail.liveState(full).reason, "not-confirmed");
  assert.equal(couriers.ADAPTERS.dpd.liveState({ COURIER_LIVE_DPD: "true" }).live, false);
  assert.equal(couriers.ADAPTERS.evri.liveState({ COURIER_LIVE_EVRI: "true", EVRI_API_KEY: "x", EVRI_TRACKING_URL: "https://x.example.test/{trackingNumber}" }).live, false);
});

test("the courier registry: manual for couriers without an adapter", () => {
  assert.equal(couriers.courierStatus("other", {}).mode, "manual");
  assert.equal(couriers.courierStatus("royal_mail", {}).mode, "manual");
  assert.equal(couriers.adapterFor("__proto__"), null);
});

test("a courier that is not live is never contacted", async () => {
  let calls = 0;
  await assert.rejects(
    couriers.ADAPTERS.royal_mail.fetchEvents("RM123456789GB", {
      env: {}, fetchImpl: async () => { calls += 1; return {}; },
    }),
    (err) => err.code === "COURIER_NOT_LIVE" && err.reason === "switched-off"
  );
  assert.equal(calls, 0);
});

// A test-only adapter built from the same shared code, with the confirmation
// flags set, so the live path can be exercised with a stub HTTP function.
function testAdapter(overrides = {}) {
  return base.makeCourierAdapter({
    code: "test_courier",
    name: "Test courier",
    switchName: "TEST",
    requiredEnv: ["TEST_KEY"],
    endpointEnv: "TEST_URL",
    confirmed: { auth: true, format: true },
    buildHeaders: (key) => ({ "X-Api-Key": key }),
    parseResponse: (json) => json.events,
    ...overrides,
  });
}
const liveEnv = {
  COURIER_LIVE_TEST: "true",
  TEST_KEY: "secret-key-value-123",
  TEST_URL: "https://track.example.test/v1/{trackingNumber}",
};

test("a live adapter builds the request from the shared rules and maps the reply", async () => {
  const seen = [];
  const adapter = testAdapter();
  const result = await adapter.fetchEvents("RM 1/2", {
    env: liveEnv,
    now: new Date("2026-12-12T12:00:00Z"),
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers, redirect: init.redirect });
      return { ok: true, status: 200, json: async () => ({ events: [{ externalRef: "a1", status: "in_transit", occurredAt: "2026-12-12T09:00:00Z" }] }) };
    },
  }).catch((e) => e);
  // "RM 1/2" is not a valid tracking number, so it is refused before any call.
  assert.equal(result.code, "COURIER_BAD_NUMBER");
  assert.equal(seen.length, 0);

  const ok = await adapter.fetchEvents("RM12345GB", {
    env: liveEnv,
    now: new Date("2026-12-12T12:00:00Z"),
    fetchImpl: async (url, init) => {
      seen.push({ url, headers: init.headers, redirect: init.redirect });
      return { ok: true, status: 200, json: async () => ({ events: [{ externalRef: "a1", status: "in_transit", occurredAt: "2026-12-12T09:00:00Z" }] }) };
    },
  });
  assert.equal(seen[0].url, "https://track.example.test/v1/RM12345GB");
  assert.equal(seen[0].headers["X-Api-Key"], "secret-key-value-123");
  assert.equal(seen[0].redirect, "error", "no redirects are followed");
  assert.equal(ok.events[0].status, "in_transit");
});

test("courier errors carry a short code, and never the key or the address", async () => {
  const adapter = testAdapter();
  const http500 = await adapter.fetchEvents("RM12345GB", {
    env: liveEnv,
    fetchImpl: async () => ({ ok: false, status: 500, json: async () => ({}) }),
  }).catch((e) => e);
  assert.equal(http500.code, "COURIER_HTTP_500");
  assert.doesNotMatch(http500.message + http500.code, /secret|example\.test/);

  const timeout = await adapter.fetchEvents("RM12345GB", {
    env: liveEnv,
    fetchImpl: async () => { const e = new Error("aborted"); e.name = "AbortError"; throw e; },
  }).catch((e) => e);
  assert.equal(timeout.code, "COURIER_TIMEOUT");

  const network = await adapter.fetchEvents("RM12345GB", {
    env: liveEnv,
    fetchImpl: async () => { throw new Error("getaddrinfo failed for track.example.test"); },
  }).catch((e) => e);
  assert.equal(network.code, "COURIER_NETWORK");
  assert.doesNotMatch(network.message, /example\.test/);
});

test("the order confirmation says 'not yet paid' for an unpaid order, and never says paid", () => {
  const order = {
    order_number: "RB261212-7001", customer_name: "Sara Khan", payment_status: "unpaid", status: "pending",
    subtotal: 120, shipping: 0, discount: 0, total: 120, customer_email: "x@example.test",
    shipping_address: { fullName: "Sara Khan", addressLine1: "1 Test Street", postcode: "SW1A 1AA" },
  };
  const items = [{ product_name: "Oak Bed <b>", selected_size: "Double", selected_fabric: "Linen", selected_storage: null, quantity: 1, total_price: 120 }];
  const unpaid = orderEmails.buildOrderMessage(order, items);
  assert.match(unpaid.text, /Payment status: Not yet paid/);
  assert.doesNotMatch(unpaid.text, /Payment status: Paid/);
  assert.doesNotMatch(unpaid.text, /received your payment/);
  assert.match(unpaid.subject, /We have received your Rabbora order RB261212-7001/);
  assert.match(unpaid.text, /Oak Bed <b> \(Double, Linen\) x 1: £120\.00/);
  assert.doesNotMatch(unpaid.html, /<b>/, "product names are escaped");
  assert.match(unpaid.html, /Oak Bed &lt;b&gt;/);

  const paid = orderEmails.buildOrderMessage({ ...order, payment_status: "paid" }, items);
  assert.match(paid.text, /Payment status: Paid/);
  assert.match(paid.text, /We have received your payment/);
  assert.match(paid.subject, /Thank you for your Rabbora order/);
});

test("the admin list never selects customer email addresses or names", () => {
  const src = read("backend/services/customerEmailAdminService.js");
  assert.doesNotMatch(src, /customer_email|customer_name/);
  const ctrl = read("backend/controllers/customerEmailController.js");
  assert.doesNotMatch(ctrl, /customer_email|customer_name/);
});

test("the rollback never deletes records and never drops the new tables", () => {
  const rb = read("backend/database/order_tracking_email_retries_and_courier_rollback.sql");
  assert.doesNotMatch(rb, /DROP TABLE|DELETE FROM|TRUNCATE/i);
  assert.match(rb, /RENAME TO/);
  const rbOld = read("backend/database/order_tracking_statuses_and_notifications_rollback.sql");
  assert.doesNotMatch(rbOld, /DROP TABLE order_tracking_notifications\b|DELETE FROM order_tracking_notifications/i);
});

test("the admin page shows the manual-tracking warning and the email panel", () => {
  const html = read("admin/orders.html");
  assert.match(html, /id="customerEmailsPanel"/);
  assert.match(html, /js\/customer-emails\.js\?v=/);
  const js = read("admin/js/order-tracking.js");
  assert.match(js, /Tracking updates are added manually\./);
  assert.match(js, /Entered manually/);
  assert.match(js, /From courier/);
});

// ---------------------------------------------------------------
// Database tests (local disposable database only)
// ---------------------------------------------------------------

const createdOrders = [];
const createdUsers = [];
let envBefore = {};
let adminUser;
let customerUser;

async function applyMigrations() {
  await db.query(read("backend/database/order_tracking.sql"));
  await db.query(read("backend/database/order_tracking_statuses_and_notifications.sql"));
  await db.query(read("backend/database/order_tracking_email_retries_and_courier.sql"));
}

async function makeUser(role) {
  const email = `ce-${role}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Test', 'Person', $1, '+447700900123', $2, $3) RETURNING id`,
    [email, "x".repeat(60), role]
  );
  const id = Number(r.rows[0].id);
  createdUsers.push(id);
  return { id, email, role };
}

async function makeOrder({ status = "processing", paymentStatus = "paid", email = "customer@example.test", withItem = true } = {}) {
  const number = `CE-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const address = { fullName: "Sara Khan", addressLine1: "1 Test Street", city: "London", postcode: "SW1A 1AA", country: "GB" };
  const r = await db.query(
    `INSERT INTO orders (order_number, user_id, status, payment_status, subtotal, shipping, discount, total,
                         customer_email, customer_name, shipping_address, billing_address)
     VALUES ($1, NULL, $2, $3, 120, 0, 0, 120, $4, 'Sara Khan', $5, $5)
     RETURNING id, order_number`,
    [number, status, paymentStatus, email, JSON.stringify(address)]
  );
  const id = Number(r.rows[0].id);
  createdOrders.push(id);
  if (withItem) {
    await db.query(
      `INSERT INTO order_items (order_id, product_name, selected_size, selected_fabric, quantity, unit_price, total_price)
       VALUES ($1, 'Oak Bed', 'Double', 'Linen', 1, 120, 120)`,
      [id]
    );
  }
  return { id, number: r.rows[0].order_number };
}

async function addParcel(orderId, courierCode = "royal_mail") {
  return tracking.createParcel(
    orderId,
    { courierCode, trackingNumber: `RM${Math.floor(Math.random() * 1e9)}GB` },
    adminUser.id
  );
}

async function notificationFor(parcelId, type = "dispatched") {
  const r = await db.query(
    `SELECT id, status, failure_kind, attempts, manual_retries, last_error, next_attempt_at
       FROM order_tracking_notifications WHERE shipment_id = $1 AND notification_type = $2`,
    [parcelId, type]
  );
  return r.rows[0];
}

async function attemptsFor(table, fk, id) {
  const r = await db.query(
    `SELECT attempt_no, triggered_by, outcome, error_code, failure_kind, admin_user_id
       FROM email_attempts WHERE ${fk} = $1 ORDER BY attempt_no`,
    [id]
  );
  return r.rows;
}

async function forceDue(notificationId) {
  await db.query(
    "UPDATE order_tracking_notifications SET next_attempt_at = CURRENT_TIMESTAMP - interval '1 minute' WHERE id = $1",
    [notificationId]
  );
}

before(async () => {
  if (!SAFE_TEST_DB) return;
  envBefore = {
    TRACKING_EMAILS_ENABLED: process.env.TRACKING_EMAILS_ENABLED,
    ORDER_EMAILS_ENABLED: process.env.ORDER_EMAILS_ENABLED,
  };
  await applyMigrations();
  await applyMigrations(); // running twice changes nothing and fails nothing
  adminUser = await makeUser("admin");
  customerUser = await makeUser("customer");
});

after(async () => {
  notifications.setSenderForTests(null);
  orderEmails.setSenderForTests(null);
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  if (SAFE_TEST_DB) {
    // Children first: notifications, events, parcels, then orders (order_emails cascades).
    for (const orderId of createdOrders) {
      await db.query("DELETE FROM order_tracking_notifications WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_tracking_events WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_shipments WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM orders WHERE id = $1", [orderId]);
    }
    for (const userId of createdUsers) {
      await db.query("DELETE FROM users WHERE id = $1", [userId]);
    }
    await db.pool.end();
  }
});

realTest("a connection failure is queued for an automatic retry, and the attempt is recorded", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  notifications.setSenderForTests(recorder(failWithCode("ECONNREFUSED")).fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  const result = await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);

  // The status change itself is not undone by the failed email.
  assert.equal(result.parcel.status, "dispatched");
  assert.equal(result.notification.sent, false);
  assert.equal(result.notification.reason, "send-failed");
  const saved = await db.query("SELECT tracking_status FROM order_shipments WHERE id = $1", [parcel.id]);
  assert.equal(saved.rows[0].tracking_status, "dispatched");

  // The history event is saved, once, with the new status.
  const events = await db.query(
    "SELECT COUNT(*)::int AS n FROM order_tracking_events WHERE shipment_id = $1 AND status = 'dispatched'",
    [parcel.id]
  );
  assert.equal(events.rows[0].n, 1);

  // The email failure is queued for an automatic retry.
  const row = await notificationFor(parcel.id);
  assert.equal(row.status, "pending");
  assert.equal(row.failure_kind, "transient");
  assert.equal(row.attempts, 1);
  assert.ok(row.next_attempt_at, "a retry time is set");
  const history = await attemptsFor("tracking_notification_id", "tracking_notification_id", row.id);
  assert.deepEqual(history.map((h) => [h.attempt_no, h.triggered_by, h.outcome, h.error_code]), [[1, "send", "failed", "ECONNREFUSED"]]);
});

realTest("an unexpected notification error does not undo the status change, and is queued for retry", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  // A plain Error with no provider code: the sender itself fails unexpectedly.
  notifications.setSenderForTests(recorder(() => { throw new Error("unexpected sender failure"); }).fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);

  // The status update must not throw, whatever the email step does.
  const result = await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  assert.equal(result.parcel.status, "dispatched");
  assert.equal(result.notification.sent, false);

  const saved = await db.query("SELECT tracking_status FROM order_shipments WHERE id = $1", [parcel.id]);
  assert.equal(saved.rows[0].tracking_status, "dispatched");
  const events = await db.query(
    "SELECT COUNT(*)::int AS n FROM order_tracking_events WHERE shipment_id = $1 AND status = 'dispatched'",
    [parcel.id]
  );
  assert.equal(events.rows[0].n, 1);

  const row = await notificationFor(parcel.id);
  assert.equal(row.status, "pending");
  assert.equal(row.failure_kind, "transient");
  assert.equal(row.attempts, 1);
  const history = await attemptsFor("tracking_notification_id", "tracking_notification_id", row.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].outcome, "failed");
  // Only a short code is stored, never the error message.
  assert.doesNotMatch(String(history[0].error_code), /unexpected sender failure/);
});

realTest("the automatic retry sends the email once, and history records both attempts", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  notifications.setSenderForTests(recorder(failWithCode("ETIMEDOUT")).fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  const row = await notificationFor(parcel.id);

  const ok = recorder("accept");
  notifications.setSenderForTests(ok.fn);
  await forceDue(row.id);
  const result = await queue.attempt("tracking", row.id, { mode: "auto", triggeredBy: "auto", deliver: notifications.deliverTracking });
  assert.equal(result.outcome, "sent");
  assert.equal(ok.calls.length, 1);
  const after = await notificationFor(parcel.id);
  assert.equal(after.status, "sent");
  assert.equal(after.attempts, 2);
  assert.equal(after.next_attempt_at, null);
  const history = await attemptsFor("tracking_notification_id", "tracking_notification_id", row.id);
  assert.deepEqual(history.map((h) => [h.attempt_no, h.triggered_by, h.outcome]), [[1, "send", "failed"], [2, "auto", "sent"]]);

  // A sent email is never sent again, by the sweep or by hand.
  const again = await queue.attempt("tracking", row.id, { mode: "auto", triggeredBy: "auto", deliver: notifications.deliverTracking });
  assert.equal(again.outcome, "skipped");
  assert.equal(ok.calls.length, 1);
});

realTest("after 3 automatic attempts the email stops, and the sweep never picks it up again", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  const failing = recorder(failWithCode("ETIMEDOUT"));
  notifications.setSenderForTests(failing.fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  let row = await notificationFor(parcel.id);
  for (let i = 0; i < 2; i += 1) {
    await forceDue(row.id);
    await queue.attempt("tracking", row.id, { mode: "auto", triggeredBy: "auto", deliver: notifications.deliverTracking });
  }
  row = await notificationFor(parcel.id);
  assert.equal(row.status, "failed");
  assert.equal(row.failure_kind, "transient");
  assert.equal(row.attempts, 3);
  assert.equal(row.next_attempt_at, null);
  assert.equal(failing.calls.length, 3);

  await forceDue(row.id);
  const due = await queue.dueIds("tracking", 1000);
  assert.ok(!due.includes(Number(row.id)), "a failed email is not due any more");
  const fourth = await queue.attempt("tracking", row.id, { mode: "auto", triggeredBy: "auto", deliver: notifications.deliverTracking });
  assert.equal(fourth.outcome, "skipped");
  assert.equal(failing.calls.length, 3, "no fourth automatic attempt");
});

realTest("a permanent failure (no recipient) is never retried, automatically or by hand", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  const stub = recorder("accept");
  notifications.setSenderForTests(stub.fn);
  const order = await makeOrder({ email: "" });
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  const row = await notificationFor(parcel.id);
  assert.equal(row.status, "failed");
  assert.equal(row.failure_kind, "permanent");
  assert.equal(row.last_error, "no-recipient");
  assert.equal(stub.calls.length, 0, "nothing sent");

  const problem = await queue.manualRetryProblem("tracking", row.id);
  assert.equal(problem.code, "NOT_RETRYABLE");
  const r = await notifications.retryTracking(row.id, adminUser.id);
  assert.equal(r.code, "NOT_RETRYABLE");
  assert.equal((await notificationFor(parcel.id)).attempts, 1, "no attempt was made");
});

realTest("an admin retry sends a failed email, and records who asked", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  notifications.setSenderForTests(recorder("refuse").fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  let row = await notificationFor(parcel.id);
  assert.equal(row.last_error, "not-configured");
  // Use up the automatic attempts, so the row is a failed email an admin can retry.
  for (let i = 0; i < 2; i += 1) {
    await forceDue(row.id);
    await queue.attempt("tracking", row.id, { mode: "auto", triggeredBy: "auto", deliver: notifications.deliverTracking });
  }
  row = await notificationFor(parcel.id);
  assert.equal(row.status, "failed");

  const ok = recorder("accept");
  notifications.setSenderForTests(ok.fn);
  const r = await notifications.retryTracking(row.id, adminUser.id);
  assert.equal(r.status, 200);
  assert.equal(r.outcome, "sent");
  assert.equal(ok.calls.length, 1);
  const after = await notificationFor(parcel.id);
  assert.equal(after.status, "sent");
  assert.equal(after.manual_retries, 1, "an admin retry is counted");
  const history = await attemptsFor("tracking_notification_id", "tracking_notification_id", row.id);
  assert.equal(history.at(-1).triggered_by, "manual");
});

realTest("a manual retry of a failed email is counted and refused once the limit is reached", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  notifications.setSenderForTests(recorder(failWithCode("ETIMEDOUT")).fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  let row = await notificationFor(parcel.id);
  for (let i = 0; i < 2; i += 1) {
    await forceDue(row.id);
    await queue.attempt("tracking", row.id, { mode: "auto", triggeredBy: "auto", deliver: notifications.deliverTracking });
  }
  row = await notificationFor(parcel.id);
  assert.equal(row.status, "failed");

  notifications.setSenderForTests(recorder(failWithCode("ETIMEDOUT")).fn);
  const r1 = await notifications.retryTracking(row.id, adminUser.id);
  assert.equal(r1.outcome, "failed");
  row = await notificationFor(parcel.id);
  assert.equal(row.manual_retries, 1);
  assert.equal(row.status, "failed", "a failed manual attempt is not retried automatically");
  const hist = await attemptsFor("tracking_notification_id", "tracking_notification_id", row.id);
  assert.equal(hist.at(-1).triggered_by, "manual");
  assert.equal(Number(hist.at(-1).admin_user_id), adminUser.id);

  await db.query("UPDATE order_tracking_notifications SET attempts = 6 WHERE id = $1", [row.id]);
  const r2 = await notifications.retryTracking(row.id, adminUser.id);
  assert.equal(r2.code, "RETRY_LIMIT");
});

realTest("a manual retry does nothing while tracking emails are switched off", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  notifications.setSenderForTests(recorder(failWithCode("ETIMEDOUT")).fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  let row = await notificationFor(parcel.id);
  for (let i = 0; i < 2; i += 1) {
    await forceDue(row.id);
    await queue.attempt("tracking", row.id, { mode: "auto", triggeredBy: "auto", deliver: notifications.deliverTracking });
  }
  row = await notificationFor(parcel.id);

  delete process.env.TRACKING_EMAILS_ENABLED;
  const stub = recorder("accept");
  notifications.setSenderForTests(stub.fn);
  const r = await notifications.retryTracking(row.id, adminUser.id);
  assert.equal(r.code, "EMAILS_DISABLED");
  assert.equal(stub.calls.length, 0);
  const after = await notificationFor(parcel.id);
  assert.equal(after.attempts, row.attempts, "nothing was claimed");
  assert.equal(after.status, "failed");
});

realTest("two attempts at the same time send the email once", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  notifications.setSenderForTests(recorder(failWithCode("ETIMEDOUT")).fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  const row = await notificationFor(parcel.id);
  const slow = recorder("accept", { delayMs: 80 });
  await forceDue(row.id);
  const [a, b] = await Promise.all([
    queue.attempt("tracking", row.id, { mode: "auto", triggeredBy: "auto", deliver: async (r) => slow.fn(r) }),
    queue.attempt("tracking", row.id, { mode: "auto", triggeredBy: "auto", deliver: async (r) => slow.fn(r) }),
  ]);
  assert.deepEqual([a.outcome, b.outcome].sort(), ["sent", "skipped"]);
  assert.equal(slow.calls.length, 1, "exactly one message left the system");
});

realTest("a row being sent is locked for the lease, so the sweep does not pick it up", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  notifications.setSenderForTests(recorder(failWithCode("ETIMEDOUT")).fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  const row = await notificationFor(parcel.id);
  await forceDue(row.id);
  const claimed = await queue.claim("tracking", row.id, "auto");
  assert.ok(claimed, "claimed");
  const due = await queue.dueIds("tracking", 1000);
  assert.ok(!due.includes(Number(row.id)), "not due while the lease is held");
  // Put it back so the rest of the file is unaffected.
  await db.query("UPDATE order_tracking_notifications SET next_attempt_at = NULL, attempts = 1 WHERE id = $1", [row.id]);
});

realTest("the sweep sends due emails for this test's rows only when they are due", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  notifications.setSenderForTests(recorder(failWithCode("ETIMEDOUT")).fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  const row = await notificationFor(parcel.id);
  const ok = recorder("accept");
  notifications.setSenderForTests(ok.fn);
  // Not due yet: the sweep leaves it alone.
  await sweep.runDueCustomerEmails();
  assert.equal((await notificationFor(parcel.id)).status, "pending");
  assert.equal(ok.calls.filter((c) => c.subject && c.subject.includes(order.number)).length, 0);
  await forceDue(row.id);
  await sweep.runDueCustomerEmails({ limit: 1000 });
  assert.equal((await notificationFor(parcel.id)).status, "sent");
  assert.equal(ok.calls.filter((c) => c.subject && c.subject.includes(order.number)).length, 1);
});

realTest("the sweep does nothing when both email switches are off", async () => {
  delete process.env.TRACKING_EMAILS_ENABLED;
  delete process.env.ORDER_EMAILS_ENABLED;
  assert.equal(sweep.startCustomerEmailSweep(), null);
  const summary = await sweep.runDueCustomerEmails();
  assert.deepEqual(summary, { tracking: { sent: 0, failed: 0 }, order: { sent: 0, failed: 0 } });
});

realTest("an unpaid order gets one confirmation that says it is not yet paid", async () => {
  process.env.ORDER_EMAILS_ENABLED = "true";
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  const order = await makeOrder({ paymentStatus: "unpaid" });
  const first = await orderEmails.sendOrderConfirmation(order.id);
  assert.deepEqual(first, { sent: true, reason: "sent" });
  const second = await orderEmails.sendOrderConfirmation(order.id);
  assert.deepEqual(second, { sent: false, reason: "already-sent" });
  assert.equal(stub.calls.length, 1, "no duplicate confirmation");
  const msg = stub.calls[0];
  assert.match(msg.text, /Payment status: Not yet paid/);
  assert.match(msg.text, new RegExp(order.number));
  assert.match(msg.text, /Oak Bed \(Double, Linen\) x 1: £120\.00/);
  const row = (await db.query("SELECT status, payment_status_at_send FROM order_emails WHERE order_id = $1", [order.id])).rows[0];
  assert.deepEqual(row, { status: "sent", payment_status_at_send: "unpaid" });
});

realTest("a paid order's confirmation says paid", async () => {
  process.env.ORDER_EMAILS_ENABLED = "true";
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  const order = await makeOrder({ paymentStatus: "paid" });
  await orderEmails.sendOrderConfirmation(order.id);
  assert.match(stub.calls[0].text, /Payment status: Paid/);
  assert.match(stub.calls[0].text, /We have received your payment/);
});

realTest("a cancelled order is never confirmed", async () => {
  process.env.ORDER_EMAILS_ENABLED = "true";
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  const order = await makeOrder({ status: "cancelled", paymentStatus: "unpaid" });
  const r = await orderEmails.sendOrderConfirmation(order.id);
  assert.equal(r.sent, false);
  assert.equal(stub.calls.length, 0);
  const row = (await db.query("SELECT status, failure_kind, last_error FROM order_emails WHERE order_id = $1", [order.id])).rows[0];
  assert.deepEqual(row, { status: "failed", failure_kind: "permanent", last_error: "order-cancelled" });
  assert.equal((await orderEmails.retryOrderConfirmation((await db.query("SELECT id FROM order_emails WHERE order_id = $1", [order.id])).rows[0].id, adminUser.id)).code, "NOT_RETRYABLE");
});

realTest("with order emails switched off, nothing is recorded or sent", async () => {
  delete process.env.ORDER_EMAILS_ENABLED;
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  const order = await makeOrder({ paymentStatus: "unpaid" });
  const r = await orderEmails.sendOrderConfirmation(order.id);
  assert.deepEqual(r, { sent: false, reason: "disabled" });
  assert.equal(stub.calls.length, 0);
  const n = (await db.query("SELECT COUNT(*)::int AS n FROM order_emails WHERE order_id = $1", [order.id])).rows[0].n;
  assert.equal(n, 0);
});

realTest("a failed confirmation is retried by hand, and the retry is recorded", async () => {
  process.env.ORDER_EMAILS_ENABLED = "true";
  orderEmails.setSenderForTests(recorder(failWithCode("ECONNRESET")).fn);
  const order = await makeOrder({ paymentStatus: "unpaid" });
  await orderEmails.sendOrderConfirmation(order.id);
  const row = (await db.query("SELECT id, status, attempts FROM order_emails WHERE order_id = $1", [order.id])).rows[0];
  assert.equal(row.status, "pending", "a connection failure waits for an automatic retry");
  // While the automatic retry is still scheduled, a manual retry is refused.
  orderEmails.setSenderForTests(recorder("accept").fn);
  const early = await orderEmails.retryOrderConfirmation(row.id, adminUser.id);
  assert.equal(early.code, "ALREADY_QUEUED");
  // Use up the automatic attempts so the email is failed and can be retried by hand.
  for (let i = 0; i < 2; i += 1) {
    await db.query("UPDATE order_emails SET next_attempt_at = CURRENT_TIMESTAMP - interval '1 minute' WHERE id = $1", [row.id]);
    orderEmails.setSenderForTests(recorder(failWithCode("ETIMEDOUT")).fn);
    await queue.attempt("order", row.id, { mode: "auto", triggeredBy: "auto", deliver: orderEmails.deliverOrderConfirmation });
  }
  assert.equal((await db.query("SELECT status FROM order_emails WHERE id = $1", [row.id])).rows[0].status, "failed");
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  const r = await orderEmails.retryOrderConfirmation(row.id, adminUser.id);
  assert.equal(r.outcome, "sent");
  assert.equal(stub.calls.length, 1);
  const hist = await attemptsFor("order_email_id", "order_email_id", row.id);
  assert.equal(hist.length, 4, "every attempt is kept: send, two automatic, one manual");
  assert.deepEqual(hist.slice(0, 3).map((h) => h.outcome), ["failed", "failed", "failed"]);
  assert.deepEqual([hist[3].attempt_no, hist[3].triggered_by, hist[3].outcome], [4, "manual", "sent"]);
  assert.equal(Number(hist[3].admin_user_id), adminUser.id);
});

realTest("a parcel with a manual courier is reported as manual, and nothing changes", async () => {
  delete process.env.COURIER_LIVE_ROYAL_MAIL;
  const order = await makeOrder();
  const parcel = await addParcel(order.id, "royal_mail");
  const before = await db.query("SELECT tracking_status AS status FROM order_shipments WHERE id = $1", [parcel.id]);
  const r = await courierSync.syncParcelFromCourier(order.id, parcel.id);
  assert.equal(r.mode, "manual");
  assert.equal(r.live, false);
  assert.equal(r.reason, "switched-off");
  assert.equal(r.stored, 0);
  const after = await db.query("SELECT tracking_status AS status FROM order_shipments WHERE id = $1", [parcel.id]);
  assert.equal(after.rows[0].status, before.rows[0].status);
  assert.equal((await courierSync.syncParcelFromCourier(order.id, 999999999)).status, 404);
});

realTest("live courier updates are stored once, marked as from the courier, and never move the parcel by themselves", async () => {
  const order = await makeOrder();
  const parcel = await addParcel(order.id, "royal_mail");
  const adapter = testAdapter();
  const env = liveEnv;
  const replyEvents = [
    { externalRef: "c-1", status: "accepted", occurredAt: "2026-12-11T09:00:00Z", location: "Depot" },
    { externalRef: "c-2", status: "in_transit", occurredAt: "2026-12-11T15:00:00Z", description: "Moving" },
  ];
  const fetchImpl = async () => ({ ok: true, status: 200, json: async () => ({ events: replyEvents }) });
  const first = await courierSync.syncParcelFromCourier(order.id, parcel.id, { adapter, env, fetchImpl });
  assert.deepEqual([first.mode, first.live, first.stored], ["courier", true, 2]);
  const second = await courierSync.syncParcelFromCourier(order.id, parcel.id, { adapter, env, fetchImpl });
  assert.equal(second.stored, 0, "the same courier updates are not stored twice");

  const rows = await db.query(
    "SELECT status, source, external_ref, created_by FROM order_tracking_events WHERE shipment_id = $1 AND source = 'courier_api' ORDER BY external_ref",
    [parcel.id]
  );
  assert.deepEqual(rows.rows.map((r) => [r.external_ref, r.status, r.source, r.created_by]), [
    ["c-1", "dispatched", "courier_api", null],
    ["c-2", "in_transit", "courier_api", null],
  ]);
  const shipment = await db.query("SELECT tracking_status, courier_last_error, courier_last_checked_at FROM order_shipments WHERE id = $1", [parcel.id]);
  assert.equal(shipment.rows[0].tracking_status, "order_placed", "the headline status is still set by staff");
  assert.equal(shipment.rows[0].courier_last_error, null);
  assert.ok(shipment.rows[0].courier_last_checked_at);

  const events = await tracking.listParcelEvents(order.id, parcel.id);
  assert.equal(events.filter((e) => e.source === "courier_api").length, 2);
  assert.ok(events.every((e) => e.source === "courier_api" || e.source === "manual"));
});

realTest("a courier error is recorded as a short code and changes no history", async () => {
  const order = await makeOrder();
  const parcel = await addParcel(order.id, "royal_mail");
  const adapter = testAdapter();
  const fetchImpl = async () => ({ ok: false, status: 503, json: async () => ({}) });
  const r = await courierSync.syncParcelFromCourier(order.id, parcel.id, { adapter, env: liveEnv, fetchImpl });
  assert.equal(r.error, "COURIER_HTTP_503");
  const s = await db.query("SELECT courier_last_error FROM order_shipments WHERE id = $1", [parcel.id]);
  assert.equal(s.rows[0].courier_last_error, "COURIER_HTTP_503");
  const e = await db.query("SELECT COUNT(*)::int AS n FROM order_tracking_events WHERE shipment_id = $1 AND source = 'courier_api'", [parcel.id]);
  assert.equal(e.rows[0].n, 0);
});

// --- HTTP: admin and customer access ----------------------------------

function buildApp() {
  const app = express();
  app.use(express.json());
  // Test-only session: the header names the signed-in user id.
  app.use((req, res, next) => {
    const uid = Number(req.headers["x-test-user"]);
    req.session = uid ? { userId: uid, loginAt: Date.now(), remember: false } : {};
    next();
  });
  app.use("/api/admin", require("../routes/admin"));
  app.use(require("../middleware/errorHandler").errorHandler);
  return app;
}

async function withServer(fn) {
  const server = buildApp().listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    return await fn(origin);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

realTest("the admin email list needs a signed-in admin; customers and guests are refused", async () => {
  await withServer(async (origin) => {
    const anon = await fetch(`${origin}/api/admin/customer-emails`);
    assert.equal(anon.status, 401);
    const customer = await fetch(`${origin}/api/admin/customer-emails`, { headers: { "x-test-user": String(customerUser.id) } });
    assert.equal(customer.status, 403);
    const retry = await fetch(`${origin}/api/admin/customer-emails/tracking/1/retry`, { method: "POST", headers: { "x-test-user": String(customerUser.id) } });
    assert.equal(retry.status, 403);
  });
});

realTest("the admin list shows status, attempts and error codes, and never addresses", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  notifications.setSenderForTests(recorder(failWithCode("ETIMEDOUT")).fn);
  const order = await makeOrder({ email: "private-person@example.test" });
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  await withServer(async (origin) => {
    const r = await fetch(`${origin}/api/admin/customer-emails?state=pending&kind=tracking&limit=100`, { headers: { "x-test-user": String(adminUser.id) } });
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("cache-control"), "no-store");
    const text = await r.text();
    assert.doesNotMatch(text, /private-person|example\.test|customer_email|customer_name/);
    const body = JSON.parse(text);
    const mine = body.items.find((i) => i.orderNumber === order.number);
    assert.ok(mine, "our order is listed");
    assert.equal(mine.state, "pending");
    assert.equal(mine.attempts, 1);
    assert.equal(mine.lastError, "ETIMEDOUT");
    assert.equal(mine.canRetry, false, "a pending email is not retried by hand");
    assert.equal(typeof body.emailsEnabled.tracking, "boolean");
  });
});

realTest("the admin retry route refuses bad kinds, unknown ids and sent emails, with clear codes", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  const ok = recorder("accept");
  notifications.setSenderForTests(ok.fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  const row = await notificationFor(parcel.id);
  await withServer(async (origin) => {
    const headers = { "x-test-user": String(adminUser.id) };
    assert.equal((await fetch(`${origin}/api/admin/customer-emails/nonsense/1/retry`, { method: "POST", headers })).status, 404);
    assert.equal((await fetch(`${origin}/api/admin/customer-emails/tracking/abc/retry`, { method: "POST", headers })).status, 404);
    assert.equal((await fetch(`${origin}/api/admin/customer-emails/tracking/999999999/retry`, { method: "POST", headers })).status, 404);
    const sent = await fetch(`${origin}/api/admin/customer-emails/tracking/${row.id}/retry`, { method: "POST", headers });
    assert.equal(sent.status, 409);
    const body = await sent.json();
    assert.equal(body.code, "ALREADY_SENT");
    assert.equal(ok.calls.length, 1, "the first send happened once");
  });
});

realTest("the admin list filters by state and returns only matching rows", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  notifications.setSenderForTests(recorder(failWithCode("ETIMEDOUT")).fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  const row = await notificationFor(parcel.id);
  for (let i = 0; i < 2; i += 1) {
    await forceDue(row.id);
    await queue.attempt("tracking", row.id, { mode: "auto", triggeredBy: "auto", deliver: notifications.deliverTracking });
  }
  await withServer(async (origin) => {
    const headers = { "x-test-user": String(adminUser.id) };
    const failed = await (await fetch(`${origin}/api/admin/customer-emails?state=failed&limit=100`, { headers })).json();
    assert.ok(failed.items.some((i) => i.orderNumber === order.number && i.state === "failed"));
    assert.ok(failed.items.every((i) => i.state === "failed"));
    const bad = await fetch(`${origin}/api/admin/customer-emails?state=nonsense`, { headers });
    assert.equal(bad.status, 400);
  });
});

realTest("an admin can retry a failed order confirmation through the route", async () => {
  process.env.ORDER_EMAILS_ENABLED = "true";
  orderEmails.setSenderForTests(recorder(failWithCode("ETIMEDOUT")).fn);
  const order = await makeOrder({ paymentStatus: "unpaid" });
  await orderEmails.sendOrderConfirmation(order.id);
  const row = (await db.query("SELECT id FROM order_emails WHERE order_id = $1", [order.id])).rows[0];
  for (let i = 0; i < 2; i += 1) {
    await db.query("UPDATE order_emails SET next_attempt_at = CURRENT_TIMESTAMP - interval '1 minute' WHERE id = $1", [row.id]);
    await queue.attempt("order", row.id, { mode: "auto", triggeredBy: "auto", deliver: orderEmails.deliverOrderConfirmation });
  }
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  await withServer(async (origin) => {
    const r = await fetch(`${origin}/api/admin/customer-emails/order/${row.id}/retry`, { method: "POST", headers: { "x-test-user": String(adminUser.id) } });
    assert.equal(r.status, 200);
    assert.equal((await r.json()).outcome, "sent");
  });
  assert.equal(stub.calls.length, 1);
});

realTest("the customer tracking response carries no email delivery details", async () => {
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  const customerTracking = require("../services/customerTrackingService");
  const data = await customerTracking.findOwnOrderTracking({ id: adminUser.id, role: "admin" }, order.id);
  const text = JSON.stringify(data);
  assert.doesNotMatch(text, /attempt|last_error|lastError|order_tracking_notifications|failure/i);
  assert.ok(Array.isArray(data.parcels) && data.parcels.length === 1, "one parcel is shown");
  assert.ok(parcel && parcel.id, "the parcel exists");
});

// --- Payment hook: the confirmation follows a recorded payment, once ----

realTest("a recorded payment sends the paid confirmation once; a repeated payment notice sends nothing more", async () => {
  const paymentService = require("../services/paymentService");
  process.env.ORDER_EMAILS_ENABLED = "true";
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  const order = await makeOrder({ status: "pending", paymentStatus: "unpaid" });
  const intent = {
    object: "payment_intent",
    id: `pi_test_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    status: "succeeded",
    amount: 12000,
    currency: "gbp",
    metadata: { order_id: String(order.id), order_number: order.number },
  };
  const first = await paymentService.markPaidFromIntent(intent, "test");
  assert.equal(first.result, "paid");

  // The confirmation is sent in the background, after the payment is recorded.
  const deadline = Date.now() + 5000;
  while (stub.calls.length === 0 && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(stub.calls.length, 1, "one confirmation");
  assert.match(stub.calls[0].text, /Payment status: Paid/);
  assert.match(stub.calls[0].text, new RegExp(order.number));

  const second = await paymentService.markPaidFromIntent(intent, "test");
  assert.equal(second.result, "already_paid");
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(stub.calls.length, 1, "no second confirmation");
  const row = (await db.query("SELECT status, payment_status_at_send FROM order_emails WHERE order_id = $1", [order.id])).rows;
  assert.deepEqual(row, [{ status: "sent", payment_status_at_send: "paid" }]);
});

// Scope check for the order placement hook. `online` is declared inside the
// transaction callback, so the hook must not refer to it (a ReferenceError
// would fire after every committed order).
test("the order placement hook does not use a variable from inside the transaction", () => {
  const src = read("backend/services/orderService.js");
  const hook = src.match(/\n\s*if \(!stripeConfig\.isConfigured\(\)\) orderEmailService\.sendOrderConfirmation\(placed\.id\)/);
  assert.ok(hook, "the hook reads the flag directly");
  const afterTx = src.slice(src.indexOf("const placed = await withTransaction"));
  const txEnd = afterTx.indexOf("\n  });");
  const outside = afterTx.slice(txEnd, afterTx.indexOf("return placed;"));
  const code = outside.split("\n").filter((line) => !/^\s*\/\//.test(line)).join("\n");
  assert.doesNotMatch(code, /\bonline\b/, "no use of `online` after the transaction");
});

// ---------------------------------------------------------------
// Interrupted sends and stranded rows (sweep recovery)
// ---------------------------------------------------------------

// A tracking email row saved by a process that stopped before its first send.
async function strandedTracking(orderId, parcelId, minutesOld) {
  const r = await db.query(
    `INSERT INTO order_tracking_notifications (order_id, shipment_id, notification_type, status, created_at)
     VALUES ($1, $2, 'dispatched', 'pending', CURRENT_TIMESTAMP - make_interval(mins => $3))
     RETURNING id`,
    [orderId, parcelId, minutesOld]
  );
  return Number(r.rows[0].id);
}

// An order confirmation row saved by a process that stopped before its first send.
async function strandedOrderEmail(orderId, minutesOld) {
  const r = await db.query(
    `INSERT INTO order_emails (order_id, email_type, status, created_at)
     VALUES ($1, 'order_confirmation', 'pending', CURRENT_TIMESTAMP - make_interval(mins => $2))
     RETURNING id`,
    [orderId, minutesOld]
  );
  return Number(r.rows[0].id);
}

async function trackingRow(id) {
  const r = await db.query(
    `SELECT status, failure_kind, attempts, last_error, next_attempt_at, sent_at
       FROM order_tracking_notifications WHERE id = $1`,
    [id]
  );
  return r.rows[0];
}

async function orderEmailRow(id) {
  const r = await db.query(
    `SELECT status, failure_kind, attempts, last_error, next_attempt_at, sent_at, payment_status_at_send
       FROM order_emails WHERE id = $1`,
    [id]
  );
  return r.rows[0];
}

function sentFor(calls, orderNumber) {
  return calls.filter((c) => c.subject && c.subject.includes(orderNumber));
}

realTest("a row saved just before a crash is sent by the sweep once it is old enough", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  const ok = recorder("accept");
  notifications.setSenderForTests(ok.fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  const id = await strandedTracking(order.id, parcel.id, 20);

  await sweep.runDueCustomerEmails({ limit: 1000 });
  const row = await trackingRow(id);
  assert.equal(row.status, "sent");
  assert.equal(row.attempts, 1);
  assert.ok(row.sent_at);
  assert.equal(sentFor(ok.calls, order.number).length, 1);

  // A second sweep finds nothing to send for this row.
  await sweep.runDueCustomerEmails({ limit: 1000 });
  assert.equal(sentFor(ok.calls, order.number).length, 1, "a sent row is never sent again");
  const history = await attemptsFor("tracking_notification_id", "tracking_notification_id", id);
  assert.deepEqual(history.map((h) => [h.attempt_no, h.triggered_by, h.outcome]), [[1, "auto", "sent"]]);
});

realTest("a row saved a moment ago is left alone, so a live request is never raced", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  const ok = recorder("accept");
  notifications.setSenderForTests(ok.fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  const id = await strandedTracking(order.id, parcel.id, 1);

  await sweep.runDueCustomerEmails({ limit: 1000 });
  const row = await trackingRow(id);
  assert.equal(row.status, "pending");
  assert.equal(row.attempts, 0);
  assert.equal(sentFor(ok.calls, order.number).length, 0);
});

realTest("two sweeps running at the same moment send a saved row once", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  const ok = recorder("accept", { delayMs: 60 });
  notifications.setSenderForTests(ok.fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  const id = await strandedTracking(order.id, parcel.id, 20);

  await Promise.all([
    sweep.runDueCustomerEmails({ limit: 1000 }),
    sweep.runDueCustomerEmails({ limit: 1000 }),
  ]);
  assert.equal(sentFor(ok.calls, order.number).length, 1, "exactly one message");
  assert.equal((await trackingRow(id)).status, "sent");
});

realTest("a process that stopped mid-send is retried only after its lease ends, then sent once", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  const ok = recorder("accept");
  notifications.setSenderForTests(ok.fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  const id = await strandedTracking(order.id, parcel.id, 20);

  // Simulate a crash right after the claim: the row is locked, nothing is sent.
  await queue.claim("tracking", id, "first");
  await sweep.runDueCustomerEmails({ limit: 1000 });
  assert.equal(sentFor(ok.calls, order.number).length, 0, "locked while the lease runs");
  assert.equal((await trackingRow(id)).status, "pending");

  // The lease ends (simulated); the sweep now resumes it.
  await db.query(
    "UPDATE order_tracking_notifications SET next_attempt_at = CURRENT_TIMESTAMP - interval '1 minute' WHERE id = $1",
    [id]
  );
  await sweep.runDueCustomerEmails({ limit: 1000 });
  assert.equal(sentFor(ok.calls, order.number).length, 1);
  assert.equal((await trackingRow(id)).status, "sent");
});

realTest("a stop after the last automatic attempt is marked interrupted, not retried, and can be retried by hand", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  const ok = recorder("accept");
  notifications.setSenderForTests(ok.fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  const id = await strandedTracking(order.id, parcel.id, 60);
  // Three automatic attempts were used, and the process stopped on the third.
  await db.query(
    `UPDATE order_tracking_notifications
        SET attempts = 3, failure_kind = 'transient', last_error = 'ETIMEDOUT',
            next_attempt_at = CURRENT_TIMESTAMP - interval '1 minute'
      WHERE id = $1`,
    [id]
  );

  await sweep.runDueCustomerEmails({ limit: 1000 });
  let row = await trackingRow(id);
  assert.equal(row.status, "failed");
  assert.equal(row.last_error, "interrupted");
  assert.equal(row.failure_kind, "transient");
  assert.equal(row.next_attempt_at, null);
  assert.equal(sentFor(ok.calls, order.number).length, 0, "the sweep does not send it again");
  const history = await attemptsFor("tracking_notification_id", "tracking_notification_id", id);
  assert.equal(history.length, 1);
  assert.equal(history[0].error_code, "interrupted");

  // A second sweep does not mark it again.
  await sweep.runDueCustomerEmails({ limit: 1000 });
  assert.equal((await attemptsFor("tracking_notification_id", "tracking_notification_id", id)).length, 1);

  // An admin can retry it by hand; the manual retry is counted.
  assert.equal(await queue.manualRetryProblem("tracking", id), null);
  const r = await queue.attempt("tracking", id, {
    mode: "manual",
    triggeredBy: "manual",
    adminUserId: adminUser.id,
    deliver: notifications.deliverTracking,
  });
  assert.equal(r.outcome, "sent");
  row = await trackingRow(id);
  assert.equal(row.status, "sent");
  assert.equal(sentFor(ok.calls, order.number).length, 1);
});

realTest("a stranded order confirmation is sent once, and an unpaid order still says not yet paid", async () => {
  process.env.ORDER_EMAILS_ENABLED = "true";
  const ok = recorder("accept");
  orderEmails.setSenderForTests(ok.fn);
  const order = await makeOrder({ paymentStatus: "unpaid" });
  const id = await strandedOrderEmail(order.id, 20);

  await sweep.runDueCustomerEmails({ limit: 1000 });
  const row = await orderEmailRow(id);
  assert.equal(row.status, "sent");
  assert.equal(row.payment_status_at_send, "unpaid");
  const mine = sentFor(ok.calls, order.number);
  assert.equal(mine.length, 1);
  assert.ok(mine[0].text.includes("Not yet paid"), "unpaid order is not described as paid");
  assert.ok(!mine[0].text.includes("We have received your payment"));

  await sweep.runDueCustomerEmails({ limit: 1000 });
  assert.equal(sentFor(ok.calls, order.number).length, 1);
});

realTest("two sweeps racing on a stranded order confirmation send it once", async () => {
  process.env.ORDER_EMAILS_ENABLED = "true";
  const ok = recorder("accept", { delayMs: 60 });
  orderEmails.setSenderForTests(ok.fn);
  const order = await makeOrder({ paymentStatus: "paid" });
  const id = await strandedOrderEmail(order.id, 20);

  await Promise.all([
    sweep.runDueCustomerEmails({ limit: 1000 }),
    sweep.runDueCustomerEmails({ limit: 1000 }),
  ]);
  assert.equal(sentFor(ok.calls, order.number).length, 1);
  assert.equal((await orderEmailRow(id)).status, "sent");
});

realTest("a stranded row is not touched when its email type's switch is off", async () => {
  delete process.env.TRACKING_EMAILS_ENABLED;
  const ok = recorder("accept");
  notifications.setSenderForTests(ok.fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  const id = await strandedTracking(order.id, parcel.id, 20);

  await sweep.runDueCustomerEmails({ limit: 1000 });
  assert.equal((await trackingRow(id)).status, "pending");
  assert.equal(sentFor(ok.calls, order.number).length, 0);
  // Put the switch back for later tests.
  process.env.TRACKING_EMAILS_ENABLED = "true";
});

// ---------------------------------------------------------------
// Admin retry results: what staff are told
// ---------------------------------------------------------------

realTest("a manual retry that fails says why, and whether trying again can help", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  notifications.setSenderForTests(recorder(failWithCode("ECONNREFUSED")).fn);
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  const row = await notificationFor(parcel.id);
  // Move it to a failed state, as after its automatic attempts ran out.
  await db.query("UPDATE order_tracking_notifications SET status = 'failed', next_attempt_at = NULL, attempts = 3 WHERE id = $1", [row.id]);

  const r = await notifications.retryTracking(row.id, adminUser.id);
  assert.equal(r.status, 200);
  assert.equal(r.outcome, "failed");
  assert.equal(r.reason, "ECONNREFUSED");
  assert.equal(r.kind, "transient", "the admin is told trying again later can help");
});

realTest("a manual retry of a permanent failure says it cannot succeed", async () => {
  process.env.TRACKING_EMAILS_ENABLED = "true";
  const order = await makeOrder();
  const parcel = await addParcel(order.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, adminUser.id);
  const row = await notificationFor(parcel.id);
  await db.query("UPDATE order_tracking_notifications SET status = 'failed', failure_kind = 'permanent', next_attempt_at = NULL, last_error = 'no-recipient' WHERE id = $1", [row.id]);
  const r = await notifications.retryTracking(row.id, adminUser.id);
  assert.equal(r.status, 409);
  assert.equal(r.code, "NOT_RETRYABLE");
});