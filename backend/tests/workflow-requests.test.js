// Rabbora Living — complete reschedule and returns workflows (Phase 4, tasks 2 and 3).
//
// Database tests run only when RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB names a
// database whose name contains "test". They delete everything they create. No
// email, SMS or courier call is made.

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;
const RUN = process.env.RUN_DB_TESTS === "1" && /test/i.test(REAL_DB);

const dbTest = (name, fn) => {
  if (RUN) return test(name, fn);
  return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
};

const db = require("../config/db");
const requests = require("../services/customerRequestsService");
const fx = require("./helpers/order-fixtures");

async function expectCode(promise, status, code) {
  await assert.rejects(promise, (err) => err.status === status && err.code === code, `expected ${status} ${code}`);
}

// ---------------------------------------------------------------
// Pure: the rules the workflow depends on
// ---------------------------------------------------------------

test("a reschedule date must be a real date from tomorrow up to 30 days ahead", () => {
  const now = new Date(Date.UTC(2026, 11, 18, 9, 0, 0));
  assert.equal(requests.checkRequestedDate("2026-12-19", now).error, null, "tomorrow is allowed");
  assert.equal(requests.checkRequestedDate("2026-12-18", now).error.field, "requestedDate", "today is refused");
  assert.equal(requests.checkRequestedDate("2027-02-01", now).error.field, "requestedDate", "more than 30 days is refused");
  assert.equal(requests.checkRequestedDate("2026-02-30", now).error.field, "requestedDate", "a non-existent date is refused");
  assert.equal(requests.checkRequestedDate("19/12/2026", now).error.field, "requestedDate", "a non-ISO format is refused");
});

test("return and reschedule status lists are the ones the workflow tests expect", () => {
  assert.ok(requests.RETURN_STATUSES.includes("approved"));
  assert.ok(requests.RESCHEDULE_STATUSES.includes("declined"));
  assert.ok(requests.RESCHEDULE_STATUSES.includes("cancelled"));
});

// ---------------------------------------------------------------
// Database
// ---------------------------------------------------------------

const T = fx.newTracker();
const stamp = `${Date.now()}`.slice(-6);
let staff = null;
let counter = 0;

async function makeStaff() {
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Test', 'Workflow-Admin', $1, '+447700900123', $2, 'admin') RETURNING id`,
    [`wf-admin-${stamp}@example.test`, "t".repeat(60)]
  );
  return { id: Number(r.rows[0].id), role: "admin", firstName: "Test", lastName: "Workflow-Admin" };
}

async function makeCustomer() {
  const u = await fx.makeShopper(T);
  return { id: u.id, role: "customer", firstName: u.firstName || "Test", lastName: u.lastName || "Shopper" };
}

// An order with one parcel. status and parcel status are set by the caller.
async function makeOrderWithParcel(user, { status, parcelStatus, deliveredAgoDays = 0 }) {
  counter += 1;
  const o = await db.query(
    `INSERT INTO orders (order_number, currency, subtotal, shipping, discount, total,
                         customer_email, customer_name, shipping_address, billing_address, status, user_id)
     VALUES ($1, 'GBP', 60, 0, 0, 60, $2, 'Workflow Customer', $3::jsonb, '{}'::jsonb, $4, $5) RETURNING id`,
    [`WF${stamp}${counter}`, `wf-${stamp}-${counter}@example.test`, JSON.stringify({ postcode: "SW1A 1AA" }), status, user.id]
  );
  const orderId = Number(o.rows[0].id);
  T.orders.push(orderId);
  if (parcelStatus) {
    const deliveredAt = parcelStatus === "delivered" ? new Date(Date.now() - deliveredAgoDays * 86400000) : null;
    await db.query(
      `INSERT INTO order_shipments (order_id, parcel_number, courier_code, tracking_status, delivered_at)
       VALUES ($1, 1, 'royal_mail', $2, $3)`,
      [orderId, parcelStatus, deliveredAt]
    );
  }
  return orderId;
}

function inDays(n) {
  return new Date(Date.now() + n * 86400000).toISOString().slice(0, 10);
}

async function notificationsFor(userId, category) {
  const r = await db.query(
    "SELECT COUNT(*)::int AS n FROM customer_notifications WHERE user_id = $1 AND category = $2",
    [userId, category]
  );
  return r.rows[0].n;
}

before(async () => {
  if (!RUN) return;
  staff = await makeStaff();
  T.users.push(staff.id);
});

after(async () => {
  if (!RUN) return;
  await fx.cleanup(T);
  await db.query("DELETE FROM admin_activity_log WHERE actor_id = $1", [staff.id]).catch(() => {});
  await db.query("DELETE FROM users WHERE id = $1", [staff.id]).catch(() => {});
  await db.pool.end();
});

// ----- reschedule -----

dbTest("reschedule: an invalid date is refused and nothing is saved", async () => {
  const customer = await makeCustomer();
  const orderId = await makeOrderWithParcel(customer, { status: "shipped", parcelStatus: "in_transit" });
  await assert.rejects(
    requests.requestReschedule(orderId, 1, customer, { requestedDate: inDays(0) }),
    (err) => err.code === "VALIDATION_ERROR" && err.status === 400
  );
  const n = await db.query("SELECT COUNT(*)::int AS n FROM delivery_reschedule_requests WHERE order_id = $1", [orderId]);
  assert.equal(n.rows[0].n, 0);
});

dbTest("reschedule: a valid request is saved as requested; a second open request for the same parcel is refused", async () => {
  const customer = await makeCustomer();
  const orderId = await makeOrderWithParcel(customer, { status: "shipped", parcelStatus: "in_transit" });
  const first = await requests.requestReschedule(orderId, 1, customer, { requestedDate: inDays(2) });
  assert.equal(first.status, "requested");
  await expectCode(requests.requestReschedule(orderId, 1, customer, { requestedDate: inDays(3) }), 409, "RESCHEDULE_ALREADY_REQUESTED");
});

dbTest("reschedule: the customer can cancel an open request, then ask again; a cancelled request cannot be cancelled twice", async () => {
  const customer = await makeCustomer();
  const orderId = await makeOrderWithParcel(customer, { status: "shipped", parcelStatus: "in_transit" });
  const first = await requests.requestReschedule(orderId, 1, customer, { requestedDate: inDays(2) });
  const cancelled = await requests.cancelReschedule(orderId, first.id, customer);
  assert.equal(cancelled.status, "cancelled");
  await expectCode(requests.cancelReschedule(orderId, first.id, customer), 409, "RESCHEDULE_NOT_OPEN");
  const again = await requests.requestReschedule(orderId, 1, customer, { requestedDate: inDays(4) });
  assert.equal(again.status, "requested", "a new request is allowed after cancelling");
});

dbTest("reschedule: an admin decision is recorded once, notifies the customer, and cannot be decided again", async () => {
  const customer = await makeCustomer();
  const orderId = await makeOrderWithParcel(customer, { status: "shipped", parcelStatus: "in_transit" });
  const made = await requests.requestReschedule(orderId, 1, customer, { requestedDate: inDays(2) });
  const before = await notificationsFor(customer.id, "rescheduling");

  const decided = await requests.decideReschedule(made.id, staff, { decision: "decline", adminNote: "Courier is fully booked." });
  assert.equal(decided.status, "declined");
  assert.equal(await notificationsFor(customer.id, "rescheduling"), before + 1, "the customer is notified once");
  await expectCode(requests.decideReschedule(made.id, staff, { decision: "approve" }), 409, "RESCHEDULE_NOT_OPEN");
  await expectCode(requests.cancelReschedule(orderId, made.id, customer), 409, "RESCHEDULE_NOT_OPEN");
});

dbTest("reschedule: a request on a delivered parcel is refused", async () => {
  const customer = await makeCustomer();
  const orderId = await makeOrderWithParcel(customer, { status: "delivered", parcelStatus: "delivered", deliveredAgoDays: 0 });
  await expectCode(requests.requestReschedule(orderId, 1, customer, { requestedDate: inDays(2) }), 409, "PARCEL_CLOSED");
});

// ----- returns -----

dbTest("returns: a return is refused until the order is delivered", async () => {
  const customer = await makeCustomer();
  const orderId = await makeOrderWithParcel(customer, { status: "shipped", parcelStatus: "in_transit" });
  await expectCode(requests.requestReturn(orderId, customer, { requestType: "return", reason: "Not as described." }), 409, "RETURN_NOT_ELIGIBLE");
});

dbTest("returns: a bad type or an empty reason is a validation error and nothing is saved", async () => {
  const customer = await makeCustomer();
  const orderId = await makeOrderWithParcel(customer, { status: "delivered", parcelStatus: "delivered", deliveredAgoDays: 1 });
  await assert.rejects(requests.requestReturn(orderId, customer, { requestType: "refund", reason: "x" }), (e) => e.code === "VALIDATION_ERROR");
  await assert.rejects(requests.requestReturn(orderId, customer, { requestType: "return", reason: "   " }), (e) => e.code === "VALIDATION_ERROR");
  const n = await db.query("SELECT COUNT(*)::int AS n FROM order_returns WHERE order_id = $1", [orderId]);
  assert.equal(n.rows[0].n, 0);
});

dbTest("returns: a valid request is saved; a second open return for the same order is refused", async () => {
  const customer = await makeCustomer();
  const orderId = await makeOrderWithParcel(customer, { status: "delivered", parcelStatus: "delivered", deliveredAgoDays: 1 });
  const made = await requests.requestReturn(orderId, customer, { requestType: "return", reason: "Damaged on arrival." });
  assert.equal(made.status, "requested");
  await expectCode(requests.requestReturn(orderId, customer, { requestType: "replacement", reason: "Second try." }), 409, "RETURN_ALREADY_OPEN");
});

dbTest("returns: a return after the window is refused", async () => {
  const customer = await makeCustomer();
  const orderId = await makeOrderWithParcel(customer, { status: "delivered", parcelStatus: "delivered", deliveredAgoDays: 400 });
  await expectCode(requests.requestReturn(orderId, customer, { requestType: "return", reason: "This arrived far too late to return." }), 409, "RETURN_WINDOW_CLOSED");
});

dbTest("returns: staff moves follow the table; an invalid move is 409 and changes nothing; each move notifies the customer", async () => {
  const customer = await makeCustomer();
  const orderId = await makeOrderWithParcel(customer, { status: "delivered", parcelStatus: "delivered", deliveredAgoDays: 1 });
  const made = await requests.requestReturn(orderId, customer, { requestType: "return", reason: "Wrong colour." });
  const before = await notificationsFor(customer.id, "return_replacement");

  await expectCode(requests.adminUpdateReturn(made.id, staff, { status: "refund_recorded" }), 409, "RETURN_TRANSITION_NOT_ALLOWED");
  const cur = await db.query("SELECT status FROM order_returns WHERE id = $1", [made.id]);
  assert.equal(cur.rows[0].status, "requested", "the invalid move changed nothing");

  const approved = await requests.adminUpdateReturn(made.id, staff, { status: "approved" });
  assert.equal(approved.status, "approved");
  assert.equal(await notificationsFor(customer.id, "return_replacement"), before + 1, "the customer is notified of the decision");
});

dbTest("returns: only the customer who made the return can list it; another customer sees nothing", async () => {
  const customer = await makeCustomer();
  const stranger = await makeCustomer();
  const orderId = await makeOrderWithParcel(customer, { status: "delivered", parcelStatus: "delivered", deliveredAgoDays: 1 });
  await requests.requestReturn(orderId, customer, { requestType: "return", reason: "Private request." });
  await expectCode(requests.listReturns(orderId, stranger), 404, "ORDER_NOT_FOUND");
  const mine = await requests.listReturns(orderId, customer);
  assert.ok(mine.length >= 1 || (mine.returns && mine.returns.length >= 1), "the owner sees their return");
});