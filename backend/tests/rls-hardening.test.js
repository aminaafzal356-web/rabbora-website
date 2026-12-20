// Rabbora Living — security hardening for customer order data (Batch 1, Phase 2,
// and the Phase 3 proof and location tables).
//
// Pure tests always run. Database tests run only when RUN_DB_TESTS=1 AND
// ORDER_TRACKING_TEST_DB names a database whose name contains "test". They create
// their own users, orders and rows, and remove them afterwards. No email, SMS or
// courier call is made.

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

const PROTECTED_TABLES = [
  "order_delivery_preferences", "delivery_reschedule_requests", "order_issues", "order_returns",
  "order_issue_messages", "order_issue_attachments", "customer_notifications", "admin_activity_log",
  "order_proofs", "order_parcel_locations",
];

const db = require("../config/db");
const tickets = require("../services/supportTicketService");
const customerRequests = require("../services/customerRequestsService");
const notifications = require("../services/customerNotificationService");

const dbTest = (name, fn) => {
  if (RUN) return test(name, fn);
  return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
};

async function expectStatus(promise, status, code) {
  await assert.rejects(promise, (err) => err.status === status && (code === undefined || err.code === code),
    `expected ${status}${code ? " " + code : ""}`);
}

// ---------------------------------------------------------------
// Pure: the hardening migration and its rollback
// ---------------------------------------------------------------

test("the hardening migration turns on row-level security for all ten customer-data tables", () => {
  const sql = withoutComments(read("backend/database/order_rls_hardening.sql"));
  for (const table of PROTECTED_TABLES) {
    assert.match(sql, new RegExp(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY;`), `${table} must enable RLS`);
  }
});

test("the hardening migration creates no policy and grants nothing, so the Data API roles get no rows", () => {
  const sql = withoutComments(read("backend/database/order_rls_hardening.sql"));
  assert.doesNotMatch(sql, /CREATE\s+POLICY/i, "no policy may open these tables");
  assert.doesNotMatch(sql, /\bGRANT\b/i, "the migration must not grant access");
  assert.doesNotMatch(sql, /\b(DROP|DELETE|TRUNCATE|RENAME)\b/i, "the migration must not remove or rename anything");
});

test("the hardening rollback only turns RLS off, and never drops or deletes data", () => {
  const sql = withoutComments(read("backend/database/order_rls_hardening_rollback.sql"));
  for (const table of PROTECTED_TABLES) {
    assert.match(sql, new RegExp(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY;`), `${table} rollback`);
  }
  assert.doesNotMatch(sql, /\b(DROP|DELETE|TRUNCATE)\b/i, "the rollback must not remove anything");
});

// ---------------------------------------------------------------
// Database
// ---------------------------------------------------------------

const createdUsers = [];
const createdOrders = [];
let counter = 0;
const stamp = `${Date.now()}`.slice(-7);
const customer = { id: null, role: "customer" };
const other = { id: null, role: "customer" };
let staff = null;

async function makeUser(label, role = "customer") {
  counter += 1;
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Test', $1, $2, '+447700900123', $3, $4) RETURNING id`,
    [`RLS-${label}-${stamp}`, `rls-${label}-${stamp}-${counter}@example.test`, "t".repeat(60), role]
  );
  const id = Number(r.rows[0].id);
  createdUsers.push(id);
  return { id, role, firstName: "Test", lastName: `RLS-${label}` };
}

async function makeOrder(user, { status = "delivered" } = {}) {
  counter += 1;
  const r = await db.query(
    `INSERT INTO orders (order_number, currency, subtotal, shipping, discount, total,
                         customer_email, customer_name, shipping_address, billing_address, status, user_id)
     VALUES ($1, 'GBP', 60, 0, 0, 60, $2, 'Test Customer', $3::jsonb, '{}'::jsonb, $4, $5) RETURNING id`,
    [`RLS${stamp}${counter}`, `rls-order-${stamp}-${counter}@example.test`, JSON.stringify({ postcode: "SW1A 1AA" }), status, user.id]
  );
  const id = Number(r.rows[0].id);
  createdOrders.push(id);
  return id;
}

async function makeParcel(orderId, parcelNumber, trackingStatus = "in_transit") {
  await db.query(
    `INSERT INTO order_shipments (order_id, parcel_number, courier_code, tracking_status, delivered_at)
     VALUES ($1, $2, 'royal_mail', $3, $4)`,
    [orderId, parcelNumber, trackingStatus, trackingStatus === "delivered" ? new Date() : null]
  );
}

async function count(sql, params) {
  const r = await db.query(sql, params);
  return r.rows[0].n;
}

function dayFromNow(days) {
  return new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);
}

before(async () => {
  if (!RUN) return;
  await db.query(read("backend/database/order_phase2_requests.sql"));
  await db.query(read("backend/database/order_support_tickets.sql"));
  await db.query(read("backend/database/order_phase4_features.sql"));
  await db.query(read("backend/database/order_rls_hardening.sql"));
  customer.id = (await makeUser("cust")).id;
  other.id = (await makeUser("other")).id;
  staff = await makeUser("staff", "admin");
});

after(async () => {
  if (!RUN) return;
  for (const orderId of createdOrders) {
    await db.query("DELETE FROM order_issue_attachments WHERE order_id = $1", [orderId]).catch(() => {});
    await db.query("DELETE FROM order_issue_messages WHERE order_id = $1", [orderId]).catch(() => {});
    await db.query("DELETE FROM order_issues WHERE order_id = $1", [orderId]).catch(() => {});
    await db.query("DELETE FROM delivery_reschedule_requests WHERE order_id = $1", [orderId]).catch(() => {});
    await db.query("DELETE FROM order_returns WHERE order_id = $1", [orderId]).catch(() => {});
    await db.query("DELETE FROM order_delivery_preferences WHERE order_id = $1", [orderId]).catch(() => {});
    await db.query("DELETE FROM customer_notifications WHERE order_id = $1", [orderId]).catch(() => {});
    await db.query("DELETE FROM admin_activity_log WHERE order_id = $1", [orderId]).catch(() => {});
    await db.query("DELETE FROM order_shipments WHERE order_id = $1", [orderId]).catch(() => {});
    await db.query("DELETE FROM orders WHERE id = $1", [orderId]).catch(() => {});
  }
  for (const id of createdUsers) {
    await db.query("DELETE FROM customer_notifications WHERE user_id = $1", [id]).catch(() => {});
    await db.query("DELETE FROM users WHERE id = $1", [id]).catch(() => {});
  }
  await db.pool.end();
});

dbTest("row-level security is on for all ten tables, and no policy opens any of them", async () => {
  const rls = await db.query(
    `SELECT c.relname, c.relrowsecurity FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname = ANY($1::text[])`,
    [PROTECTED_TABLES]
  );
  assert.equal(rls.rows.length, PROTECTED_TABLES.length, "every table exists");
  for (const row of rls.rows) assert.equal(row.relrowsecurity, true, `${row.relname} must have RLS on`);
  const policies = await count(
    "SELECT COUNT(*)::int AS n FROM pg_policies WHERE schemaname = 'public' AND tablename = ANY($1::text[])",
    [PROTECTED_TABLES]
  );
  assert.equal(policies, 0, "no policy exists on these tables");
});

dbTest("an admin cannot report an issue on a customer's order, and writes nothing", async () => {
  const orderId = await makeOrder(customer);
  await expectStatus(
    tickets.reportIssue(orderId, staff, { category: "damaged", description: "The box was crushed on arrival." }),
    404, "ORDER_NOT_FOUND"
  );
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM order_issues WHERE order_id = $1", [orderId]), 0);
});

dbTest("an admin cannot reply to a customer's support ticket", async () => {
  const orderId = await makeOrder(customer);
  const issue = await tickets.reportIssue(orderId, customer, { category: "other", description: "Please check the delivery notes." });
  await expectStatus(tickets.customerReply(orderId, issue.issue.id, staff, { message: "Admin posing as customer." }), 404, "ORDER_NOT_FOUND");
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM order_issue_messages WHERE issue_id = $1 AND body LIKE 'Admin posing%'", [issue.issue.id]), 0);
});

dbTest("an admin cannot request, or cancel, a delivery date change for a customer", async () => {
  const orderId = await makeOrder(customer, { status: "shipped" });
  await makeParcel(orderId, 1, "in_transit");
  await expectStatus(
    customerRequests.requestReschedule(orderId, 1, staff, { requestedDate: dayFromNow(2) }),
    404, "ORDER_NOT_FOUND"
  );
  const made = await customerRequests.requestReschedule(orderId, 1, customer, { requestedDate: dayFromNow(2) });
  await expectStatus(customerRequests.cancelReschedule(orderId, made.id, staff), 404, "ORDER_NOT_FOUND");
  await expectStatus(customerRequests.cancelReschedule(orderId, made.id, other), 404, "ORDER_NOT_FOUND");
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM delivery_reschedule_requests WHERE order_id = $1", [orderId]), 1,
    "the admin and the other customer changed nothing");
});

dbTest("an admin cannot request a return for a customer's order", async () => {
  const orderId = await makeOrder(customer, { status: "delivered" });
  await expectStatus(
    customerRequests.requestReturn(orderId, staff, { requestType: "return", reason: "Not as described." }),
    404, "ORDER_NOT_FOUND"
  );
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM order_returns WHERE order_id = $1", [orderId]), 0);
});

dbTest("an admin cannot change a customer's delivery instructions on the order", async () => {
  const orderId = await makeOrder(customer, { status: "pending" });
  await expectStatus(customerRequests.savePreferences(orderId, staff, { instructions: "Admin edit" }), 404, "ORDER_NOT_FOUND");
  assert.equal(await count("SELECT COUNT(*)::int AS n FROM order_delivery_preferences WHERE order_id = $1", [orderId]), 0);
});

dbTest("the customer who placed the order can still make every one of these changes", async () => {
  const orderId = await makeOrder(customer, { status: "shipped" });
  await makeParcel(orderId, 1, "in_transit");
  // Delivery instructions can only be set while the order is not yet dispatched.
  const pendingOrder = await makeOrder(customer, { status: "pending" });
  await customerRequests.savePreferences(pendingOrder, customer, { instructions: "Ring twice" });
  const issue = await tickets.reportIssue(orderId, customer, { category: "other", description: "Please check the delivery notes." });
  const reply = await tickets.customerReply(orderId, issue.issue.id, customer, { message: "Thanks, one more detail." });
  assert.ok(reply, "the customer can reply");
  const made = await customerRequests.requestReschedule(orderId, 1, customer, { requestedDate: dayFromNow(2) });
  const cancelled = await customerRequests.cancelReschedule(orderId, made.id, customer);
  assert.ok(cancelled, "the customer can cancel their own request");
});

dbTest("staff can still read a customer's support and delivery requests", async () => {
  const orderId = await makeOrder(customer, { status: "delivered" });
  await tickets.reportIssue(orderId, customer, { category: "other", description: "Please check the delivery notes." });
  const issues = await tickets.listIssues(orderId, staff);
  assert.ok(Array.isArray(issues) && issues.length === 1, "admin read access to the issue list is kept");
  const reschedules = await customerRequests.listReschedules(orderId, staff);
  assert.ok(reschedules, "admin read access to reschedules is kept");
});

dbTest("a customer's notifications are private: another customer and staff cannot read or mark them", async () => {
  const orderId = await makeOrder(customer, { status: "delivered" });
  const sent = await notifications.notifyCustomer({
    userId: customer.id, orderId, category: "order_update", title: "Private update",
    body: "Your order is confirmed.", linkPath: "/order-requests.html?order=1", dedupeKey: `rls:${orderId}:private`,
  });
  assert.ok(sent, "the notification was written");
  const row = await db.query("SELECT id FROM customer_notifications WHERE user_id = $1 ORDER BY id DESC LIMIT 1", [customer.id]);
  const notificationId = Number(row.rows[0].id);

  await expectStatus(notifications.markRead(other.id, notificationId), 404, "NOTIFICATION_NOT_FOUND");
  await expectStatus(notifications.markRead(staff.id, notificationId), 404, "NOTIFICATION_NOT_FOUND");
  assert.equal((await notifications.listForUser(other.id)).notifications.some((n) => n.id === notificationId), false);
  assert.equal((await notifications.listForUser(staff.id)).notifications.some((n) => n.id === notificationId), false);
  assert.equal((await notifications.listForUser(customer.id)).notifications.some((n) => n.id === notificationId), true,
    "the customer still sees their own");
  const unread = await count("SELECT COUNT(*)::int AS n FROM customer_notifications WHERE id = $1 AND read_at IS NULL", [notificationId]);
  assert.equal(unread, 1, "the other customer and staff did not mark it read");
});