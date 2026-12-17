// Rabbora Living — end-to-end order placement (cash / no online payment), local only.
//
// Places real orders through orderService.placeOrder on the local test
// database, from a real basket (products, size variants, prices, stock).
// Stripe is forced OFF (no keys), and the email sender is a stub.
// Runs only when RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB names a database
// whose name contains "test". Everything created here is deleted afterwards.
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
const stripeConfig = require("../config/stripe");
const orderService = require("../services/orderService");
const orderEmails = require("../services/orderEmailService");
const fx = require("./helpers/order-fixtures");

const realTest = (name, fn) => {
  if (!RUN) return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
  return test(name, fn);
};

function recorder(behaviour) {
  const calls = [];
  const fn = async (message) => {
    calls.push(message);
    if (behaviour === "accept") return true;
    const e = new Error("provider refused the request");
    e.code = behaviour;
    throw e;
  };
  return { fn, calls };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(check, ms = 5000) {
  const until = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > until) return v;
    await sleep(50);
  }
}

const T = fx.newTracker();
const SHIPPING = "4.99";
const ENV_KEYS = ["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY", "ORDER_EMAILS_ENABLED", "SHIPPING_FLAT_GBP", "TRACKING_EMAILS_ENABLED"];
let envBefore = {};

before(async () => {
  if (!RUN) return;
  envBefore = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.STRIPE_SECRET_KEY = "";
  process.env.STRIPE_PUBLISHABLE_KEY = "";
  process.env.ORDER_EMAILS_ENABLED = "true";
  process.env.TRACKING_EMAILS_ENABLED = "false";
  process.env.SHIPPING_FLAT_GBP = SHIPPING;
  await db.query(read("backend/database/order_tracking.sql"));
  await db.query(read("backend/database/order_tracking_statuses_and_notifications.sql"));
  await db.query(read("backend/database/order_tracking_email_retries_and_courier.sql"));
});

after(async () => {
  if (!RUN) return;
  orderEmails.setSenderForTests(null);
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await fx.cleanup(T);
  await db.pool.end();
});

realTest("online payment is off in these tests, so nothing can reach Stripe", () => {
  assert.equal(stripeConfig.isConfigured(), false);
});

realTest("a successful placement creates the order, empties the basket, and sends one confirmation", async () => {
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  const user = await fx.makeShopper(T);
  const bed = await fx.makeBed(T, { name: "Test Oak Bed", slug: "oak", sizes: [{ value: "Double", label: "Double", price: 120, stock: 5 }] });
  await fx.addToBasket(bed, user, bed.variants[0], 2);

  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS, billingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  assert.equal(order.awaiting_payment, false, "not waiting for a card payment");
  assert.equal(order.payment_status, "unpaid", "placement never marks an order paid");
  assert.equal(Number(order.subtotal), 240, "subtotal = 2 x £120");
  assert.equal(Number(order.shipping), 4.99);
  assert.equal(Number(order.total), 244.99);
  assert.equal(await fx.cartLineCount(user.id), 0, "basket emptied after placement");
  assert.equal(await fx.stockOf(bed.variants[0].id), 3, "stock reduced by the quantity ordered");

  const row = await waitFor(() => fx.confirmationFor(order.id).then((r) => r && r.status === "sent" && r));
  assert.ok(row, "confirmation was sent");
  assert.equal(row.payment_status_at_send, "unpaid");
  const mine = stub.calls.filter((c) => c.subject && c.subject.includes(order.order_number));
  assert.equal(mine.length, 1, "exactly one confirmation for the order");
  assert.ok(mine[0].text.includes("Test Oak Bed"));
  assert.ok(mine[0].text.includes("Double"));
  assert.ok(mine[0].text.includes("Linen"));
  assert.ok(mine[0].text.includes("Not yet paid"), "an unpaid order is not described as paid");
  assert.ok(!mine[0].text.includes("We have received your payment"));
  assert.equal(mine[0].to, user.email, "sent to the account email");
});

realTest("a confirmation is never sent twice for the same order", async () => {
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  const user = await fx.makeShopper(T);
  const bed = await fx.makeBed(T, { name: "Test Walnut Bed", slug: "walnut", sizes: [{ value: "King", label: "King", price: 300, stock: 4 }] });
  await fx.addToBasket(bed, user, bed.variants[0]);
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  await waitFor(() => fx.confirmationFor(order.id).then((r) => r && r.status === "sent"));
  await orderEmails.sendOrderConfirmation(order.id);
  await orderEmails.sendOrderConfirmation(order.id);
  await sleep(200);
  assert.equal(stub.calls.filter((c) => c.subject && c.subject.includes(order.order_number)).length, 1);
  const n = await db.query("SELECT COUNT(*)::int AS n FROM order_emails WHERE order_id = $1", [order.id]);
  assert.equal(n.rows[0].n, 1);
});

realTest("a failed send does not fail checkout; the confirmation waits for a retry", async () => {
  const stub = recorder("ECONNREFUSED");
  orderEmails.setSenderForTests(stub.fn);
  const user = await fx.makeShopper(T);
  const bed = await fx.makeBed(T, { name: "Test Pine Bed", slug: "pine", sizes: [{ value: "Single", label: "Single", price: 180, stock: 2 }] });
  await fx.addToBasket(bed, user, bed.variants[0]);
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  assert.equal(await fx.cartLineCount(user.id), 0, "checkout completed");
  // Wait for the outcome to be recorded (the claim alone already bumps attempts).
  const row = await waitFor(() => fx.confirmationFor(order.id).then((r) => r && r.last_error && r));
  assert.ok(row, "the failed attempt was recorded");
  assert.equal(row.status, "pending", "a temporary failure is queued for retry");
  assert.equal(row.last_error, "ECONNREFUSED");
});

realTest("with order emails switched off, placement still works and nothing is recorded or sent", async () => {
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  process.env.ORDER_EMAILS_ENABLED = "false";
  try {
    const user = await fx.makeShopper(T);
    const bed = await fx.makeBed(T, { name: "Test Ash Bed", slug: "ash", sizes: [{ value: "Small", label: "Small", price: 90, stock: 2 }] });
    await fx.addToBasket(bed, user, bed.variants[0]);
    await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
    const [order] = await fx.ordersFor(user.id);
    T.orders.push(order.id);
    await sleep(200);
    assert.equal(await fx.confirmationFor(order.id), undefined);
    assert.equal(stub.calls.length, 0);
  } finally {
    process.env.ORDER_EMAILS_ENABLED = "true";
  }
});

realTest("insufficient stock refuses the whole order and changes nothing", async () => {
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  const user = await fx.makeShopper(T);
  const plenty = await fx.makeBed(T, { name: "Test Plenty Bed", slug: "plenty", sizes: [{ value: "Double", label: "Double", price: 100, stock: 10 }] });
  const scarce = await fx.makeBed(T, { name: "Test Scarce Bed", slug: "scarce", sizes: [{ value: "Double", label: "Double", price: 150, stock: 1 }] });
  await fx.addToBasket(plenty, user, plenty.variants[0], 1);
  await fx.addToBasket(scarce, user, scarce.variants[0], 3);
  const before = await fx.ordersFor(user.id);

  await assert.rejects(
    orderService.placeOrder(user, { shippingAddress: fx.ADDRESS }),
    (e) => e.code === "INSUFFICIENT_STOCK" && e.status === 409
  );
  assert.equal((await fx.ordersFor(user.id)).length, before.length, "no order was created");
  assert.equal(await fx.stockOf(plenty.variants[0].id), 10, "stock of the first line was rolled back");
  assert.equal(await fx.stockOf(scarce.variants[0].id), 1);
  assert.equal(await fx.cartLineCount(user.id), 2, "basket kept so the shopper can adjust it");
  await sleep(100);
  assert.equal(stub.calls.length, 0, "no confirmation for a refused order");
});

realTest("a price that changed since the basket was filled refuses the order and sends nothing", async () => {
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  const user = await fx.makeShopper(T);
  const bed = await fx.makeBed(T, { name: "Test Price Bed", slug: "price", sizes: [{ value: "Double", label: "Double", price: 200, stock: 5 }] });
  await fx.addToBasket(bed, user, bed.variants[0], 1, 150);
  await assert.rejects(orderService.placeOrder(user, { shippingAddress: fx.ADDRESS }), (e) => e.code === "PRICE_CHANGED");
  assert.equal((await fx.ordersFor(user.id)).length, 0);
  assert.equal(await fx.stockOf(bed.variants[0].id), 5, "no stock taken");
  await sleep(100);
  assert.equal(stub.calls.length, 0);
});

realTest("an empty basket is refused without creating an order or an email", async () => {
  const stub = recorder("accept");
  orderEmails.setSenderForTests(stub.fn);
  const user = await fx.makeShopper(T);
  await assert.rejects(orderService.placeOrder(user, { shippingAddress: fx.ADDRESS }), (e) => e.code === "INVALID_ORDER");
  assert.equal((await fx.ordersFor(user.id)).length, 0);
  assert.equal(stub.calls.length, 0);
});

realTest("a missing shipping address is refused before any stock is taken", async () => {
  const user = await fx.makeShopper(T);
  const bed = await fx.makeBed(T, { name: "Test Address Bed", slug: "addr", sizes: [{ value: "Double", label: "Double", price: 110, stock: 3 }] });
  await fx.addToBasket(bed, user, bed.variants[0]);
  await assert.rejects(orderService.placeOrder(user, {}), (e) => e.status === 400);
  assert.equal(await fx.stockOf(bed.variants[0].id), 3);
  assert.equal((await fx.ordersFor(user.id)).length, 0);
});