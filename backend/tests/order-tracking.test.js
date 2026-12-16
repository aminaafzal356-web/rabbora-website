// Rabbora Living — order tracking tests (Part 1: parcels per order).
// Pure tests (no PostgreSQL): the parcel rules, order sync, input checks,
// SQL/code agreement, route protection and error handling.
// Database tests run only when ORDER_TRACKING_TEST_DB names a database.
// They apply database/order_tracking.sql (twice, to prove it is idempotent),
// then create their own users and orders and remove them afterwards.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const db = require("../config/db");
const service = require("../services/orderTrackingService");
const orderService = require("../services/orderService");
const controller = require("../controllers/orderTrackingController");
const { requireAdmin } = require("../middleware/auth");
const adminRouter = require("../routes/admin");

const realTest = (name, fn) => {
  if (REAL_DB) return test(name, fn);
  return test(name, { skip: "set ORDER_TRACKING_TEST_DB to run database tests" }, fn);
};

// ---------------------------------------------------------------
// Pure rules
// ---------------------------------------------------------------

test("exactly the twelve parcel statuses are defined (nine original, plus packed, delivery attempted and delayed)", () => {
  assert.deepEqual(service.PARCEL_STATUSES, [
    "order_placed", "order_confirmed", "processing", "packed", "dispatched", "in_transit",
    "out_for_delivery", "delivery_attempted", "delivered", "delayed", "cancelled", "returned",
  ]);
});

test("the SQL files list the same statuses as the code", () => {
  // The base migration plus the status migration together define every status.
  const sql = read("backend/database/order_tracking.sql") +
    read("backend/database/order_tracking_statuses_and_notifications.sql");
  for (const status of service.PARCEL_STATUSES) {
    assert.ok(sql.includes(`'${status}'`), `SQL is missing status ${status}`);
  }
});

test("the migration is idempotent and does not change the orders table", () => {
  const sql = read("backend/database/order_tracking.sql");
  assert.doesNotMatch(sql, /ALTER\s+TABLE\s+orders\b/i, "must not alter orders");
  assert.doesNotMatch(sql, /DROP\s+TABLE/i, "migration must never drop tables");
  // Every CREATE uses IF NOT EXISTS, and the seed uses ON CONFLICT.
  for (const line of sql.split("\n")) {
    if (/^\s*CREATE (TABLE|INDEX)/.test(line)) {
      assert.match(line, /IF NOT EXISTS/, `not idempotent: ${line.trim()}`);
    }
  }
  assert.match(sql, /ON CONFLICT \(code\) DO NOTHING/);
});

test("the rollback keeps the three tracking tables by renaming them, and never drops data", () => {
  const sql = read("backend/database/order_tracking_rollback.sql");
  const statements = sql.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert.doesNotMatch(statements, /\bDROP\s+TABLE\b/i, "rollback must not drop tables");
  assert.doesNotMatch(statements, /\bDELETE\s+FROM\b/i, "rollback must not delete rows");
  assert.match(statements, /'order_tracking_events', 'order_shipments', 'couriers'/, "the three tracking tables, dependents first");
  assert.doesNotMatch(statements, /\borders\b/, "rollback must not touch orders");
});

test("a parcel may move forward, skipping stages", () => {
  assert.equal(service.transitionProblem("order_placed", "order_confirmed"), null);
  assert.equal(service.transitionProblem("order_placed", "dispatched"), null);
  assert.equal(service.transitionProblem("dispatched", "delivered"), null);
});

test("a parcel cannot move backwards or stay in the same status", () => {
  assert.match(service.transitionProblem("in_transit", "dispatched"), /backwards/);
  assert.match(service.transitionProblem("dispatched", "dispatched"), /already/);
});

test("a parcel can be cancelled only before it is dispatched", () => {
  assert.equal(service.transitionProblem("order_placed", "cancelled"), null);
  assert.equal(service.transitionProblem("processing", "cancelled"), null);
  assert.match(service.transitionProblem("dispatched", "cancelled"), /before it is dispatched/);
  assert.match(service.transitionProblem("delivered", "cancelled"), /before it is dispatched/);
});

test("a parcel can be returned only after delivery, and closed parcels never change", () => {
  assert.equal(service.transitionProblem("delivered", "returned"), null);
  assert.match(service.transitionProblem("dispatched", "returned"), /after it is delivered/);
  assert.match(service.transitionProblem("cancelled", "processing"), /closed/);
  assert.match(service.transitionProblem("returned", "delivered"), /closed/);
});

test("order sync: matching statuses only, never backwards", () => {
  const sync = service.orderStatusAfterParcelChange;
  // Confirmed and processing move a pending order forward.
  assert.equal(sync("pending", "order_confirmed", false), "confirmed");
  assert.equal(sync("confirmed", "order_confirmed", false), null);
  assert.equal(sync("pending", "processing", false), "processing");
  assert.equal(sync("confirmed", "processing", false), "processing");
  assert.equal(sync("shipped", "processing", false), null);
  // Dispatched, in transit and out for delivery make the order shipped.
  assert.equal(sync("pending", "dispatched", false), "shipped");
  assert.equal(sync("confirmed", "in_transit", false), "shipped");
  assert.equal(sync("processing", "out_for_delivery", false), "shipped");
  assert.equal(sync("shipped", "in_transit", false), null, "already shipped: no change");
  assert.equal(sync("delivered", "in_transit", false), null, "never moves backwards");
});

test("order sync: delivered only when every parcel is delivered", () => {
  const sync = service.orderStatusAfterParcelChange;
  assert.equal(sync("shipped", "delivered", false), null, "one parcel delivered is not enough");
  assert.equal(sync("shipped", "delivered", true), "delivered");
  assert.equal(sync("pending", "delivered", true), "delivered");
});

test("order sync: cancelled and returned parcels never change the order", () => {
  const sync = service.orderStatusAfterParcelChange;
  for (const orderStatus of ["pending", "confirmed", "processing", "shipped", "delivered"]) {
    assert.equal(sync(orderStatus, "cancelled", false), null);
    assert.equal(sync(orderStatus, "returned", true), null);
  }
});

test("order sync: a cancelled or refunded order is never changed by a parcel", () => {
  for (const status of ["cancelled", "refunded"]) {
    for (const parcel of service.PARCEL_STATUSES) {
      assert.equal(service.orderStatusAfterParcelChange(status, parcel, true), null);
    }
  }
});

test("progress counts a cancelled parcel as not delivered", () => {
  const parcels = [{ status: "delivered" }, { status: "delivered" }, { status: "cancelled" }];
  const p = service.progressOf(parcels);
  assert.equal(p.parcelCount, 3);
  assert.equal(p.delivered, 2);
  assert.equal(p.cancelled, 1);
  assert.equal(p.allDelivered, false);
  assert.equal(p.open, 0);
});

test("tracking numbers are trimmed, upper-cased and checked", () => {
  assert.equal(service.normalizeTrackingNumber("  ab12-cd34 "), "AB12-CD34");
  assert.equal(service.normalizeTrackingNumber(""), null);
  assert.equal(service.normalizeTrackingNumber(undefined), null);
  assert.throws(() => service.normalizeTrackingNumber("ab"), (e) => e.status === 400 && /4 to 40/.test(e.errors[0].message));
  assert.throws(() => service.normalizeTrackingNumber("ab cd;drop"), (e) => e.status === 400 && /4 to 40/.test(e.errors[0].message));
  assert.throws(() => service.normalizeTrackingNumber("A".repeat(41)), (e) => e.status === 400 && /4 to 40/.test(e.errors[0].message));
});

test("tracking links must be https and carry no login details", () => {
  assert.equal(service.normalizeTrackingUrl(""), null);
  assert.match(service.normalizeTrackingUrl("https://www.royalmail.com/track/AB123"), /^https:\/\/www\.royalmail\.com/);
  assert.throws(() => service.normalizeTrackingUrl("http://example.com/x"), (e) => e.status === 400 && /https/.test(e.errors[0].message));
  assert.throws(() => service.normalizeTrackingUrl("javascript:alert(1)"), (e) => e.status === 400 && /https/.test(e.errors[0].message));
  assert.throws(() => service.normalizeTrackingUrl("https://user:pass@example.com/x"), (e) => e.status === 400 && /https/.test(e.errors[0].message));
  assert.throws(() => service.normalizeTrackingUrl("not a url"), (e) => e.status === 400 && /https/.test(e.errors[0].message));
  assert.throws(() => service.normalizeTrackingUrl("https://example.com/" + "a".repeat(500)), (e) => e.status === 400 && /https/.test(e.errors[0].message));
});

test("estimated delivery dates must be real calendar dates", () => {
  assert.equal(service.normalizeDate("2026-12-03"), "2026-12-03");
  assert.equal(service.normalizeDate(null), null);
  assert.throws(() => service.normalizeDate("2026-02-30"), (e) => e.status === 400 && /real date/.test(e.errors[0].message));
  assert.throws(() => service.normalizeDate("03/12/2026"), (e) => e.status === 400 && /real date/.test(e.errors[0].message));
  assert.throws(() => service.normalizeDate(20261203), (e) => e.status === 400 && /real date/.test(e.errors[0].message));
});

// ---------------------------------------------------------------
// Routes and controller
// ---------------------------------------------------------------

test("every admin route sits behind requireAdmin (first layer of the router)", () => {
  assert.equal(adminRouter.stack[0].handle, requireAdmin);
});

test("the seven tracking routes are registered on the admin router", () => {
  const routes = adminRouter.stack
    .filter((layer) => layer.route)
    .map((layer) => `${Object.keys(layer.route.methods)[0].toUpperCase()} ${layer.route.path}`);
  const expected = [
    "GET /couriers",
    "GET /orders/:orderId/tracking",
    "POST /orders/:orderId/parcels",
    "PATCH /orders/:orderId/parcels/:parcelId",
    "POST /orders/:orderId/parcels/:parcelId/status",
    "POST /orders/:orderId/parcels/:parcelId/events",
    "GET /orders/:orderId/parcels/:parcelId/events",
  ];
  for (const route of expected) assert.ok(routes.includes(route), `missing ${route}`);
});

test("a bad order or parcel id is a 404 before any database work", async () => {
  const res = { set() {}, json() {}, status() { return this; } };
  await assert.rejects(controller.getTracking({ params: { orderId: "abc" } }, res), { status: 404 });
  await assert.rejects(
    controller.changeStatus({ params: { orderId: "1", parcelId: "0" }, body: { status: "dispatched" } }, res),
    { status: 404 }
  );
});

test("a body that is not a JSON object is a 400 before any database work", async () => {
  const res = { set() {}, json() {}, status() { return this; } };
  await assert.rejects(controller.createParcel({ params: { orderId: "1" }, body: [] }, res), { status: 400 });
  await assert.rejects(controller.createParcel({ params: { orderId: "1" } }, res), { status: 400 });
});

// ---------------------------------------------------------------
// Database tests
// ---------------------------------------------------------------

const createdUsers = [];
const createdOrders = [];
let adminId;

async function applyMigration() {
  const sql = read("backend/database/order_tracking.sql");
  await db.query(sql);
}

async function makeUser(role) {
  const email = `tracking-${role}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}@example.test`;
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Track', 'Test', $1, '+447700900123', $2, $3) RETURNING id`,
    [email, "x".repeat(60), role]
  );
  const id = Number(r.rows[0].id);
  createdUsers.push(id);
  return id;
}

async function makeOrder(status = "pending", paymentStatus = "paid") {
  const number = `TRK-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const address = { firstName: "Track", lastName: "Test", line1: "1 Test Street", city: "London", postcode: "SW1A 1AA", country: "GB" };
  const r = await db.query(
    `INSERT INTO orders (order_number, user_id, status, payment_status, subtotal, shipping, discount, total,
                         customer_email, customer_name, shipping_address, billing_address)
     VALUES ($1, NULL, $2, $3, 100, 0, 0, 100, 'track@example.test', 'Track Test', $4, $4)
     RETURNING id`,
    [number, status, paymentStatus, JSON.stringify(address)]
  );
  const id = Number(r.rows[0].id);
  createdOrders.push(id);
  return id;
}

async function orderStatus(orderId) {
  const r = await db.query("SELECT status FROM orders WHERE id = $1", [orderId]);
  return r.rows[0].status;
}

async function eventCount(parcelId) {
  const r = await db.query("SELECT COUNT(*)::int AS n FROM order_tracking_events WHERE shipment_id = $1", [parcelId]);
  return r.rows[0].n;
}

async function addParcel(orderId, courierCode = "royal_mail", extra = {}) {
  return service.createParcel(orderId, { courierCode, ...extra }, adminId);
}

async function expectConflict(promise, code) {
  await assert.rejects(promise, (err) => err.status === 409 && err.code === code, `expected 409 ${code}`);
}

before(async () => {
  if (!REAL_DB) return;
  await applyMigration();
  await applyMigration(); // second run: must change nothing and fail nothing
  adminId = await makeUser("admin");
});

after(async () => {
  if (REAL_DB) {
    for (const orderId of createdOrders) {
      await db.query("DELETE FROM order_tracking_events WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_shipments WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM orders WHERE id = $1", [orderId]);
    }
    for (const userId of createdUsers) {
      await db.query("DELETE FROM users WHERE id = $1", [userId]);
    }
  }
  await db.pool.end();
});

realTest("the migration created the three tables and seeded the couriers", async () => {
  const tables = await db.query(
    `SELECT table_name FROM information_schema.tables
      WHERE table_schema = 'public' AND table_name IN ('couriers','order_shipments','order_tracking_events')`
  );
  assert.equal(tables.rows.length, 3);
  const couriers = await service.listCouriers();
  assert.deepEqual(couriers.map((c) => c.code), ["royal_mail", "dpd", "evri", "other"]);
});

realTest("the orders table has no tracking columns (it was not altered)", async () => {
  const cols = await db.query(
    "SELECT column_name FROM information_schema.columns WHERE table_name = 'orders' AND column_name LIKE '%track%'"
  );
  assert.equal(cols.rows.length, 0);
});

realTest("one order can have several parcels, each with its own courier and tracking number", async () => {
  const orderId = await makeOrder("pending");
  const a = await addParcel(orderId, "royal_mail", { trackingNumber: "rm100001" });
  const b = await addParcel(orderId, "dpd", { trackingNumber: "DPD200002" });
  const c = await addParcel(orderId, "other", { courierOtherName: "Local van", trackingNumber: "VAN300003" });
  assert.deepEqual([a.parcelNumber, b.parcelNumber, c.parcelNumber], [1, 2, 3]);
  assert.equal(a.trackingNumber, "RM100001", "stored in upper case");
  assert.equal(b.courier.code, "dpd");
  assert.equal(c.courier.otherName, "Local van");
  const tracking = await service.getTracking(orderId);
  assert.equal(tracking.progress.parcelCount, 3);
  assert.equal(tracking.parcels[0].events.length, 1, "each parcel has its own history");
});

realTest("the same tracking number cannot be used twice for one courier", async () => {
  const orderA = await makeOrder("pending");
  const orderB = await makeOrder("pending");
  await addParcel(orderA, "evri", { trackingNumber: "EVRI5555" });
  await expectConflict(addParcel(orderB, "evri", { trackingNumber: "evri5555" }), "DUPLICATE_TRACKING_NUMBER");
  // The same number with a different courier is a different parcel.
  await addParcel(orderB, "dpd", { trackingNumber: "EVRI5555" });
});

realTest("courier rules: unknown courier rejected, 'other' needs a name, names only for 'other'", async () => {
  const orderId = await makeOrder("pending");
  await assert.rejects(addParcel(orderId, "pigeon"), (e) => e.status === 400);
  await assert.rejects(addParcel(orderId, "other"), (e) => e.status === 400);
  // A name sent for a courier other than 'other' is ignored, never stored.
  const p = await addParcel(orderId, "dpd", { courierOtherName: "Ignored" });
  assert.equal(p.courier.otherName, null);
});

realTest("forward changes sync the order: confirmed, processing, shipped", async () => {
  const orderId = await makeOrder("pending");
  const p = await addParcel(orderId, "royal_mail");
  let r = await service.changeParcelStatus(orderId, p.id, { status: "order_confirmed" }, adminId);
  assert.equal(await orderStatus(orderId), "confirmed");
  assert.equal(r.order.changed, true);
  await service.changeParcelStatus(orderId, p.id, { status: "processing" }, adminId);
  assert.equal(await orderStatus(orderId), "processing");
  r = await service.changeParcelStatus(orderId, p.id, { status: "dispatched" }, adminId);
  assert.equal(await orderStatus(orderId), "shipped");
  assert.equal(r.parcel.status, "dispatched");
  assert.ok(r.parcel.dispatchedAt, "dispatch time recorded");
});

realTest("in transit and out for delivery make a pending order shipped, and keep a shipped order shipped", async () => {
  const orderId = await makeOrder("pending");
  const p = await addParcel(orderId, "dpd");
  await service.changeParcelStatus(orderId, p.id, { status: "in_transit" }, adminId);
  assert.equal(await orderStatus(orderId), "shipped");
  await service.changeParcelStatus(orderId, p.id, { status: "out_for_delivery" }, adminId);
  assert.equal(await orderStatus(orderId), "shipped");
});

realTest("one delivered parcel does not deliver the order while another parcel is open", async () => {
  const orderId = await makeOrder("shipped");
  const a = await addParcel(orderId, "royal_mail");
  const b = await addParcel(orderId, "dpd");
  await service.changeParcelStatus(orderId, a.id, { status: "delivered" }, adminId);
  assert.equal(await orderStatus(orderId), "shipped");
  await service.changeParcelStatus(orderId, b.id, { status: "delivered" }, adminId);
  assert.equal(await orderStatus(orderId), "delivered");
});

realTest("the delivered date is set once and a repeat 'delivered' update cannot change it", async () => {
  const orderId = await makeOrder("shipped");
  const p = await addParcel(orderId, "royal_mail");
  await service.changeParcelStatus(orderId, p.id, { status: "delivered" }, adminId);
  const first = await db.query("SELECT delivered_at FROM order_shipments WHERE id = $1", [p.id]);
  assert.ok(first.rows[0].delivered_at, "delivered date recorded");

  // A second 'delivered' is refused by the transition rules (same status).
  await assert.rejects(
    service.changeParcelStatus(orderId, p.id, { status: "delivered" }, adminId),
    (e) => e.status === 409
  );
  const second = await db.query("SELECT delivered_at FROM order_shipments WHERE id = $1", [p.id]);
  assert.equal(second.rows[0].delivered_at.getTime(), first.rows[0].delivered_at.getTime());
});

realTest("a cancelled parcel blocks 'delivered' and does not cancel the order", async () => {
  const orderId = await makeOrder("shipped");
  const a = await addParcel(orderId, "royal_mail");
  const b = await addParcel(orderId, "dpd");
  const c = await addParcel(orderId, "evri");
  await service.changeParcelStatus(orderId, a.id, { status: "delivered" }, adminId);
  await service.changeParcelStatus(orderId, b.id, { status: "delivered" }, adminId);
  const r = await service.changeParcelStatus(orderId, c.id, { status: "cancelled" }, adminId);
  assert.equal(r.parcel.status, "cancelled");
  assert.equal(await orderStatus(orderId), "shipped", "order is not delivered and not cancelled");
});

realTest("a returned parcel does not change the order", async () => {
  const orderId = await makeOrder("delivered");
  const p = await addParcel(orderId, "royal_mail");
  await service.changeParcelStatus(orderId, p.id, { status: "delivered" }, adminId);
  await service.changeParcelStatus(orderId, p.id, { status: "returned", description: "Returned to sender" }, adminId);
  assert.equal(await orderStatus(orderId), "delivered", "no refund or status change");
});

realTest("cancelling one parcel never changes the order status", async () => {
  const orderId = await makeOrder("confirmed");
  const p = await addParcel(orderId, "royal_mail");
  const r = await service.changeParcelStatus(orderId, p.id, { status: "cancelled" }, adminId);
  assert.equal(r.order.changed, false);
  assert.equal(await orderStatus(orderId), "confirmed");
});

realTest("backwards and repeated parcel changes are rejected and write nothing", async () => {
  const orderId = await makeOrder("shipped");
  const p = await addParcel(orderId, "dpd");
  await service.changeParcelStatus(orderId, p.id, { status: "in_transit" }, adminId);
  const before = await eventCount(p.id);
  await expectConflict(service.changeParcelStatus(orderId, p.id, { status: "dispatched" }, adminId), "INVALID_TRANSITION");
  await expectConflict(service.changeParcelStatus(orderId, p.id, { status: "in_transit" }, adminId), "INVALID_TRANSITION");
  assert.equal(await eventCount(p.id), before, "rejected changes add no history");
});

realTest("parcel status changes on a cancelled or refunded order are rejected with 409", async () => {
  for (const status of ["cancelled", "refunded"]) {
    const orderId = await makeOrder("pending");
    const p = await addParcel(orderId, "royal_mail");
    await db.query("UPDATE orders SET status = $1 WHERE id = $2", [status, orderId]);
    await expectConflict(service.changeParcelStatus(orderId, p.id, { status: "order_confirmed" }, adminId), "ORDER_CLOSED");
    assert.equal(await orderStatus(orderId), status, "order unchanged");
  }
});

realTest("no new parcel can be added to a cancelled order", async () => {
  const orderId = await makeOrder("cancelled");
  await expectConflict(addParcel(orderId, "royal_mail"), "ORDER_CLOSED");
});

realTest("a parcel is found only through its own order", async () => {
  const orderA = await makeOrder("pending");
  const orderB = await makeOrder("pending");
  const p = await addParcel(orderA, "royal_mail");
  await assert.rejects(service.changeParcelStatus(orderB, p.id, { status: "order_confirmed" }, adminId), (e) => e.status === 404);
  await assert.rejects(service.addParcelEvent(orderB, p.id, { description: "x" }, adminId), (e) => e.status === 404);
  await assert.rejects(service.listParcelEvents(orderB, p.id), (e) => e.status === 404);
});

realTest("the database rejects a history row that points at the wrong order", async () => {
  const orderA = await makeOrder("pending");
  const orderB = await makeOrder("pending");
  const p = await addParcel(orderA, "royal_mail");
  await assert.rejects(
    db.query(
      "INSERT INTO order_tracking_events (shipment_id, order_id, status) VALUES ($1, $2, 'order_placed')",
      [p.id, orderB]
    ),
    (err) => err.code === "23503"
  );
});

realTest("parcel notes add history without changing the status", async () => {
  const orderId = await makeOrder("pending");
  const p = await addParcel(orderId, "royal_mail");
  const e = await service.addParcelEvent(orderId, p.id, { description: "Left with neighbour", location: "Leeds depot" }, adminId);
  assert.equal(e.status, "order_placed");
  assert.equal(e.description, "Left with neighbour");
  const fresh = await service.getTracking(orderId);
  assert.equal(fresh.parcels[0].status, "order_placed");
});

realTest("updating parcel details keeps the other values and rejects a bad link", async () => {
  const orderId = await makeOrder("pending");
  const p = await addParcel(orderId, "royal_mail", { trackingNumber: "RM777777", deliveryNotes: "Safe place: porch" });
  const updated = await service.updateParcelDetails(orderId, p.id, { estimatedDeliveryDate: "2026-12-10" });
  assert.equal(updated.estimatedDeliveryDate, "2026-12-10");
  assert.equal(updated.trackingNumber, "RM777777", "unchanged");
  assert.equal(updated.deliveryNotes, "Safe place: porch", "unchanged");
  await assert.rejects(service.updateParcelDetails(orderId, p.id, { trackingUrl: "http://bad.example" }), (e) => e.status === 400);
  await assert.rejects(service.updateParcelDetails(orderId, p.id, {}), (e) => e.status === 400);
});

realTest("an admin's manual order status change still works exactly as before", async () => {
  const orderId = await makeOrder("pending");
  const p = await addParcel(orderId, "royal_mail");
  await service.changeParcelStatus(orderId, p.id, { status: "dispatched" }, adminId);
  const admin = { id: adminId, role: "admin" };
  await orderService.adminUpdateOrder(admin, orderId, { status: "delivered" });
  assert.equal(await orderStatus(orderId), "delivered", "manual change was not blocked by parcels");
});

realTest("the tracking summary shows the order, its parcels and combined progress", async () => {
  const orderId = await makeOrder("shipped");
  const a = await addParcel(orderId, "royal_mail", { trackingNumber: "SUM00001" });
  await addParcel(orderId, "dpd");
  await service.changeParcelStatus(orderId, a.id, { status: "delivered" }, adminId);
  const t = await service.getTracking(orderId);
  assert.equal(t.order.status, "shipped");
  assert.equal(t.progress.parcelCount, 2);
  assert.equal(t.progress.delivered, 1);
  assert.equal(t.progress.open, 1);
  assert.equal(t.progress.allDelivered, false);
  assert.ok(t.parcels[0].events.length >= 2, "history is returned newest first");
});