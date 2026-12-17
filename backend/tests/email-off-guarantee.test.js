// Rabbora Living — with email switched off (or set to an invalid value) and
// courier tracking not live, nothing is sent and no courier is called. Runs a
// real order, parcel change and sweep on the local test database, with stub
// senders and a stub fetch that records any call.
// Test-only placeholder: config/session.js refuses to load without SESSION_SECRET
// and this test process does not read backend/.env. Never a real secret.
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

const db = require("../config/db");
const orderService = require("../services/orderService");
const orderEmails = require("../services/orderEmailService");
const trackingNotifications = require("../services/trackingNotificationService");
const tracking = require("../services/orderTrackingService");
const sweep = require("../services/customerEmailSweep");
const courierSync = require("../services/courierSyncService");
const fx = require("./helpers/order-fixtures");

const realTest = (name, fn) => {
  if (!RUN) return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
  return test(name, fn);
};

const T = fx.newTracker();
const ENV_KEYS = ["TRACKING_EMAILS_ENABLED", "ORDER_EMAILS_ENABLED", "SMTP_HOST", "EMAIL_FROM", "STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY", "COURIER_LIVE_ROYAL_MAIL", "ROYAL_MAIL_API_KEY", "ROYAL_MAIL_TRACKING_URL", "SHIPPING_FLAT_GBP"];
let envBefore = {};
let admin;
let emailCalls = 0;
let fetchCalls = 0;
const countingSender = async () => { emailCalls += 1; return true; };

before(async () => {
  if (!RUN) return;
  envBefore = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  // Everything off, and no SMTP at all.
  process.env.TRACKING_EMAILS_ENABLED = "false";
  process.env.ORDER_EMAILS_ENABLED = "false";
  delete process.env.SMTP_HOST;
  delete process.env.EMAIL_FROM;
  process.env.STRIPE_SECRET_KEY = "";
  process.env.STRIPE_PUBLISHABLE_KEY = "";
  process.env.SHIPPING_FLAT_GBP = "0";
  await db.query(read("backend/database/order_tracking.sql"));
  await db.query(read("backend/database/order_tracking_statuses_and_notifications.sql"));
  await db.query(read("backend/database/order_tracking_email_retries_and_courier.sql"));
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Test', 'Admin', $1, '+447700900123', $2, 'admin') RETURNING id`,
    [`off-admin-${Date.now()}@example.test`, "x".repeat(60)]
  );
  admin = { id: Number(r.rows[0].id) };
  T.users.push(admin.id);
  trackingNotifications.setSenderForTests(countingSender);
  orderEmails.setSenderForTests(countingSender);
});

after(async () => {
  if (!RUN) return;
  trackingNotifications.setSenderForTests(null);
  orderEmails.setSenderForTests(null);
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await fx.cleanup(T);
  await db.pool.end();
});

async function placedOrderWithParcel() {
  const user = await fx.makeShopper(T);
  const bed = await fx.makeBed(T, { name: "Test Quiet Bed", slug: `quiet-${T.users.length}`, sizes: [{ value: "Double", label: "Double", price: 100, stock: 5 }] });
  await fx.addToBasket(bed, user, bed.variants[0]);
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  const parcel = await tracking.createParcel(order.id, { courierCode: "royal_mail", trackingNumber: `RM${Date.now()}GB` }, admin.id);
  return { order, parcel };
}

realTest("with both switches off and no SMTP, placing an order and moving a parcel sends nothing", async () => {
  emailCalls = 0;
  const { order, parcel } = await placedOrderWithParcel();
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, admin.id);
  await tracking.changeParcelStatus(order.id, parcel.id, { status: "delivered" }, admin.id);
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(emailCalls, 0, "no email was sent");
  const rows = await db.query("SELECT COUNT(*)::int AS n FROM order_tracking_notifications WHERE shipment_id = $1", [parcel.id]);
  assert.equal(rows.rows[0].n, 0, "no notification was even recorded");
  const confirm = await db.query("SELECT COUNT(*)::int AS n FROM order_emails WHERE order_id = $1", [order.id]);
  assert.equal(confirm.rows[0].n, 0, "no confirmation was recorded");
});

realTest("an unrecognised switch value ('yes') is treated as off and sends nothing", async () => {
  emailCalls = 0;
  process.env.TRACKING_EMAILS_ENABLED = "yes";
  process.env.ORDER_EMAILS_ENABLED = "1";
  try {
    const { order, parcel } = await placedOrderWithParcel();
    await tracking.changeParcelStatus(order.id, parcel.id, { status: "dispatched" }, admin.id);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(emailCalls, 0);
    const sent = await sweep.runDueCustomerEmails({ limit: 1000 });
    assert.deepEqual(sent, { tracking: { sent: 0, failed: 0 }, order: { sent: 0, failed: 0 } });
  } finally {
    process.env.TRACKING_EMAILS_ENABLED = "false";
    process.env.ORDER_EMAILS_ENABLED = "false";
  }
});

realTest("the sweep leaves stranded rows alone while the switches are off", async () => {
  emailCalls = 0;
  const { order, parcel } = await placedOrderWithParcel();
  const row = await db.query(
    `INSERT INTO order_tracking_notifications (order_id, shipment_id, notification_type, status, created_at)
     VALUES ($1, $2, 'dispatched', 'pending', CURRENT_TIMESTAMP - interval '1 hour') RETURNING id`,
    [order.id, parcel.id]
  );
  await sweep.runDueCustomerEmails({ limit: 1000 });
  const after = await db.query("SELECT status, attempts FROM order_tracking_notifications WHERE id = $1", [row.rows[0].id]);
  assert.equal(after.rows[0].status, "pending");
  assert.equal(after.rows[0].attempts, 0);
  assert.equal(emailCalls, 0);
});

realTest("manual retries are refused while the switches are off, and the row is left as it was", async () => {
  emailCalls = 0;
  const { order, parcel } = await placedOrderWithParcel();
  const row = await db.query(
    `INSERT INTO order_tracking_notifications (order_id, shipment_id, notification_type, status, failure_kind, attempts, last_error)
     VALUES ($1, $2, 'dispatched', 'failed', 'transient', 1, 'ECONNREFUSED') RETURNING id`,
    [order.id, parcel.id]
  );
  const r = await trackingNotifications.retryTracking(Number(row.rows[0].id), admin.id);
  assert.equal(r.status, 409);
  assert.equal(r.code, "EMAILS_DISABLED");
  const after = await db.query("SELECT status, attempts FROM order_tracking_notifications WHERE id = $1", [row.rows[0].id]);
  assert.equal(after.rows[0].status, "failed");
  assert.equal(after.rows[0].attempts, 1);
  assert.equal(emailCalls, 0);
});

realTest("the courier is not called while Royal Mail is switched on but its settings are incomplete", async () => {
  fetchCalls = 0;
  const { order, parcel } = await placedOrderWithParcel();
  const fetchImpl = async () => { fetchCalls += 1; throw new Error("the courier must not be called in this test"); };
  const env = { COURIER_LIVE_ROYAL_MAIL: "yes", ROYAL_MAIL_API_KEY: "KEY-NOT-USED", ROYAL_MAIL_TRACKING_URL: "http://courier.example.org/{trackingNumber}" };
  const r = await courierSync.syncParcelFromCourier(order.id, parcel.id, { env, fetchImpl });
  assert.equal(r.mode, "manual");
  assert.equal(fetchCalls, 0, "the courier was never contacted");
});