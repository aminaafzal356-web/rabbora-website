// Rabbora Living — premium delivery in checkout and payment (Phase 4, task 1).
//
// Pure tests always run. Database tests run only when RUN_DB_TESTS=1 AND
// ORDER_TRACKING_TEST_DB names a database whose name contains "test". They use the
// shared order fixtures and delete everything they create. No Stripe call is made
// (Stripe is not configured in these tests) and no email or SMS is sent.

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

const paymentService = require("../services/paymentService");
const orderService = require("../services/orderService");
const deliveryOptions = require("../services/deliveryOptionsService");
const db = require("../config/db");
const fx = require("./helpers/order-fixtures");

// ---------------------------------------------------------------
// Pure: Stripe line items always add up to the order total
// ---------------------------------------------------------------

const ORDER = (total, shipping, discount = 0) => ({
  order_number: "RBTEST-1", total, shipping, discount,
});
const ITEM = (unitPrice, quantity) => ({ unit_price: unitPrice, quantity, product_name: "Test bed", selected_size: null, selected_fabric: null, selected_storage: null, options: {} });

test("a premium service is its own Stripe line, and the lines add up to the total", () => {
  // 2 x £120 + £10 standard delivery + £4.99 premium = £254.99
  const order = ORDER("254.99", "14.99");
  const { lines, totalPence } = paymentService.lineItemsFor(order, [ITEM("120.00", 2)], 499);
  const names = lines.map((l) => l.price_data.product_data.name);
  assert.ok(names.includes("Premium delivery"), "premium line present");
  assert.equal(lines.find((l) => l.price_data.product_data.name === "Premium delivery").price_data.unit_amount, 499);
  assert.equal(lines.find((l) => l.price_data.product_data.name === "Delivery").price_data.unit_amount, 1000);
  assert.equal(totalPence, 25499);
});

test("standard delivery is unchanged when no premium service is chosen", () => {
  const order = ORDER("244.99", "4.99");
  const { lines, totalPence } = paymentService.lineItemsFor(order, [ITEM("120.00", 2)]);
  assert.equal(lines.some((l) => l.price_data.product_data.name === "Premium delivery"), false);
  assert.equal(lines.find((l) => l.price_data.product_data.name === "Delivery").price_data.unit_amount, 499);
  assert.equal(totalPence, 24499);
});

test("a total that does not match its lines is refused, so an altered price cannot be charged", () => {
  // Lines: £240 + £4.99 shipping + £4.99 premium = £249.98, but the stored total says £250.00.
  const order = ORDER("250.00", "4.99");
  assert.throws(
    () => paymentService.lineItemsFor(order, [ITEM("120.00", 2)], 499),
    (err) => err.code === "PAYMENT_AMOUNT_MISMATCH" && err.status === 500
  );
});

test("a premium service with a discount is charged as one line equal to the total", () => {
  const order = ORDER("249.99", "14.99", "10.00");
  const { lines, totalPence } = paymentService.lineItemsFor(order, [ITEM("120.00", 2)], 499);
  assert.equal(lines.length, 1);
  assert.equal(totalPence, 24999);
});

test("a service id must be a positive whole number", () => {
  assert.equal(deliveryOptions.optionIdFrom(undefined), null);
  assert.equal(deliveryOptions.optionIdFrom(""), null);
  assert.equal(deliveryOptions.optionIdFrom("12"), 12);
  assert.equal(deliveryOptions.optionIdFrom(7), 7);
  for (const bad of ["0", "-1", "1.5", "abc", 1.5, {}, "9999999999999"]) {
    assert.throws(() => deliveryOptions.optionIdFrom(bad), (err) => err.status === 400, `rejects ${JSON.stringify(bad)}`);
  }
});

// ---------------------------------------------------------------
// Database
// ---------------------------------------------------------------

const T = fx.newTracker();
const createdOptions = [];
let counter = 0;
const stamp = `${Date.now()}`.slice(-6);

async function makeOption(label, { price = 499, min = 0, prefixes = [], active = true } = {}) {
  counter += 1;
  const admin = { id: await adminId(), role: "admin" };
  const opt = await deliveryOptions.adminCreate(admin, {
    code: `prm_${stamp}_${counter}`, label, pricePence: price, minOrderPence: min, postcodePrefixes: prefixes, active,
  });
  createdOptions.push(opt.id);
  return opt;
}

let staffId = null;
async function adminId() {
  if (staffId) return staffId;
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Test', 'Premium-Admin', $1, '+447700900123', $2, 'admin') RETURNING id`,
    [`prem-admin-${stamp}@example.test`, "t".repeat(60)]
  );
  staffId = Number(r.rows[0].id);
  return staffId;
}

async function basketOrder({ qty = 2, price = 120, stock = 10 } = {}) {
  const user = await fx.makeShopper(T);
  const bed = await fx.makeBed(T, { name: "Premium Test Bed", slug: `prem-${T.users.length}-${stamp}`, sizes: [{ value: "Double", label: "Double", price, stock }] });
  await fx.addToBasket(bed, user, bed.variants[0], qty);
  return user;
}

async function totals(orderId) {
  const r = await db.query(
    "SELECT ROUND(total*100)::int AS total, ROUND(shipping*100)::int AS shipping, ROUND(subtotal*100)::int AS subtotal FROM orders WHERE id = $1",
    [orderId]
  );
  return r.rows[0];
}

before(async () => {
  if (!RUN) return;
  await adminId();
});

after(async () => {
  if (!RUN) return;
  await fx.cleanup(T);
  for (const id of createdOptions) {
    await db.query("DELETE FROM order_delivery_selections WHERE option_id = $1", [id]);
    await db.query("DELETE FROM delivery_service_options WHERE id = $1", [id]);
  }
  if (staffId) {
    await db.query("DELETE FROM admin_activity_log WHERE actor_id = $1", [staffId]).catch(() => {});
    await db.query("DELETE FROM users WHERE id = $1", [staffId]).catch(() => {});
  }
  await db.pool.end();
});

dbTest("standard checkout is unchanged when no premium service is chosen", async () => {
  const user = await basketOrder({ qty: 2, price: 120 });
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  const t = await totals(order.id);
  assert.equal(t.subtotal, 24000);
  assert.equal(t.total, t.subtotal + t.shipping, "total = subtotal + standard delivery");
  const sel = await db.query("SELECT COUNT(*)::int AS n FROM order_delivery_selections WHERE order_id = $1", [order.id]);
  assert.equal(sel.rows[0].n, 0, "no premium row");
});

dbTest("a premium service chosen at checkout is added to the total, and the price comes from the database", async () => {
  const opt = await makeOption("Evening slot", { price: 499 });
  // Same basket twice: one standard order, one with the premium service.
  const plainUser = await basketOrder({ qty: 2, price: 120 });
  await orderService.placeOrder(plainUser, { shippingAddress: fx.ADDRESS });
  const [plain] = await fx.ordersFor(plainUser.id);
  T.orders.push(plain.id);
  const premiumUser = await basketOrder({ qty: 2, price: 120 });
  // A tampered price in the request is ignored: only the id is read.
  await orderService.placeOrder(premiumUser, { shippingAddress: fx.ADDRESS, deliveryOptionId: opt.id, pricePence: 1, total: 1 });
  const [order] = await fx.ordersFor(premiumUser.id);
  T.orders.push(order.id);
  const standard = await totals(plain.id);
  const t = await totals(order.id);
  assert.equal(t.total, t.subtotal + t.shipping, "total still equals subtotal + shipping");
  assert.equal(t.total, standard.total + 499, "the total is the standard total plus exactly the premium price");
  const sel = await db.query("SELECT price_pence_snapshot, label_snapshot FROM order_delivery_selections WHERE order_id = $1", [order.id]);
  assert.equal(Number(sel.rows[0].price_pence_snapshot), 499);
  assert.equal(sel.rows[0].label_snapshot, "Evening slot");
});

dbTest("an inactive or ineligible service stops checkout, and no order is created", async () => {
  const off = await makeOption("Switched off", { price: 300, active: false });
  const tooSmall = await makeOption("Big orders only", { price: 300, min: 99999 });
  const user = await basketOrder();
  const before = (await fx.ordersFor(user.id)).length;
  for (const opt of [off, tooSmall]) {
    await assert.rejects(
      orderService.placeOrder(user, { shippingAddress: fx.ADDRESS, deliveryOptionId: opt.id }),
      (err) => err.code === "DELIVERY_OPTION_UNAVAILABLE" && err.status === 409
    );
  }
  assert.equal((await fx.ordersFor(user.id)).length, before, "no order was created");
});

dbTest("a customer can add, repeat and remove a premium service after ordering, and the total follows each change", async () => {
  const opt = await makeOption("Morning slot", { price: 399 });
  const user = await basketOrder({ qty: 1, price: 100 });
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  const base = await totals(order.id);

  await deliveryOptions.customerSelect(order.id, user, { optionId: opt.id });
  let t = await totals(order.id);
  assert.equal(t.total, base.total + 399, "added once");

  await deliveryOptions.customerSelect(order.id, user, { optionId: opt.id });
  t = await totals(order.id);
  assert.equal(t.total, base.total + 399, "choosing the same service again does not add it twice");

  await deliveryOptions.customerSelect(order.id, user, { optionId: null });
  t = await totals(order.id);
  assert.equal(t.total, base.total, "removing it restores the standard total");
});

dbTest("once payment has started, the premium choice can no longer change the amount", async () => {
  const opt = await makeOption("Late change", { price: 250 });
  const user = await basketOrder({ qty: 1, price: 100 });
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  await db.query("UPDATE orders SET stripe_checkout_session_id = $2 WHERE id = $1", [order.id, `cs_test_started_${stamp}`]);
  const before = await totals(order.id);
  await assert.rejects(
    deliveryOptions.customerSelect(order.id, user, { optionId: opt.id }),
    (err) => err.code === "PAYMENT_STARTED" && err.status === 409
  );
  assert.equal((await totals(order.id)).total, before.total, "the amount did not change");
});

dbTest("the Stripe lines for a premium order add up to the order total from the database", async () => {
  const opt = await makeOption("Stripe check", { price: 499 });
  const user = await basketOrder({ qty: 2, price: 120 });
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS, deliveryOptionId: opt.id });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  const row = (await db.query("SELECT * FROM orders WHERE id = $1", [order.id])).rows[0];
  const items = (await db.query("SELECT * FROM order_items WHERE order_id = $1 ORDER BY id", [order.id])).rows;
  const premium = Number((await db.query("SELECT price_pence_snapshot FROM order_delivery_selections WHERE order_id = $1", [order.id])).rows[0].price_pence_snapshot);
  const { lines, totalPence } = paymentService.lineItemsFor(row, items, premium);
  const sum = lines.reduce((s, l) => s + l.price_data.unit_amount * l.quantity, 0);
  assert.equal(sum, totalPence, "Stripe lines equal the total");
  assert.equal(totalPence, (await totals(order.id)).total, "the charged amount equals the stored total");
});