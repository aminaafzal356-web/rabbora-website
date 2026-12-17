// Rabbora Living — online (card) order placement, end to end, with a MOCKED
// Stripe client. No network calls are made and no live key is used.
//
// The "stripe" package is replaced by a fake that accepts only sk_test_ keys
// and records every call. Webhook events are built locally and their
// signature check is simulated. Email is stubbed. Local test database only.
//
// Runs only when RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB names a database
// whose name contains "test". Everything created is deleted afterwards.
// Test-only placeholder: config/session.js refuses to load without SESSION_SECRET
// and this test process does not read backend/.env. Never a real secret.
if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const Module = require("module");

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;
const RUN = process.env.RUN_DB_TESTS === "1" && /test/i.test(REAL_DB);

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// ---------------------------------------------------------------
// Mock Stripe. Replaces the "stripe" package for this process only.
// ---------------------------------------------------------------

const stripeCalls = [];
const intents = new Map();
let intentCounter = 0;
let refuseNextCreate = false;
const TEST_SECRET = "sk_test_MOCK_ONLY_NOT_A_REAL_KEY";
const TEST_WEBHOOK = "whsec_MOCK_ONLY";

const notUsed = (name) => async () => {
  throw new Error(`${name} is not used by these tests`);
};

class MockStripe {
  constructor(key) {
    if (!/^sk_test_/.test(key)) throw new Error("the mock refuses anything but a test key");
    this.isMock = true;
    this.paymentIntents = {
      create: async (params, opts) => {
        stripeCalls.push({ op: "paymentIntents.create", params, opts });
        if (refuseNextCreate) {
          refuseNextCreate = false;
          const e = new Error("mock: provider unavailable");
          e.type = "StripeConnectionError";
          throw e;
        }
        intentCounter += 1;
        const id = `pi_mock_${intentCounter}`;
        const intent = {
          id, object: "payment_intent", status: "requires_payment_method",
          amount: params.amount, currency: params.currency, metadata: params.metadata,
          client_secret: `${id}_secret_mock`,
        };
        intents.set(id, intent);
        return intent;
      },
      retrieve: async (id) => {
        stripeCalls.push({ op: "paymentIntents.retrieve", id });
        if (!intents.has(id)) throw new Error("mock: no such payment intent");
        return intents.get(id);
      },
      cancel: async (id) => {
        stripeCalls.push({ op: "paymentIntents.cancel", id });
        const i = intents.get(id);
        if (i) i.status = "canceled";
        return i;
      },
    };
    this.checkout = { sessions: { create: notUsed("checkout.sessions.create"), retrieve: notUsed("checkout.sessions.retrieve"), expire: notUsed("checkout.sessions.expire") } };
    this.webhooks = {
      constructEvent: (raw, signature, secret) => {
        stripeCalls.push({ op: "webhooks.constructEvent" });
        if (signature !== "mock-valid" || secret !== TEST_WEBHOOK) {
          const e = new Error("mock: signature check failed");
          e.type = "StripeSignatureVerificationError";
          throw e;
        }
        return JSON.parse(raw.toString("utf8"));
      },
    };
  }
}

const originalLoad = Module._load;
Module._load = function (request, ...rest) {
  if (request === "stripe") return MockStripe;
  return originalLoad.call(this, request, ...rest);
};

// ---------------------------------------------------------------
// Everything else
// ---------------------------------------------------------------

const db = require("../config/db");
const stripeConfig = require("../config/stripe");
const orderService = require("../services/orderService");
const orderEmails = require("../services/orderEmailService");
const payments = require("../services/paymentService");
const fx = require("./helpers/order-fixtures");

const realTest = (name, fn) => {
  if (!RUN) return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
  return test(name, fn);
};

function recorder() {
  const calls = [];
  return { fn: async (message) => { calls.push(message); return true; }, calls };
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
const ENV_KEYS = ["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY", "STRIPE_WEBHOOK_SECRET", "ORDER_EMAILS_ENABLED", "SHIPPING_FLAT_GBP", "NODE_ENV"];
let envBefore = {};
let mail;

before(async () => {
  if (!RUN) return;
  envBefore = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.STRIPE_SECRET_KEY = TEST_SECRET;
  process.env.STRIPE_PUBLISHABLE_KEY = "pk_test_MOCK_ONLY";
  process.env.STRIPE_WEBHOOK_SECRET = TEST_WEBHOOK;
  process.env.ORDER_EMAILS_ENABLED = "true";
  process.env.SHIPPING_FLAT_GBP = "4.99";
  process.env.NODE_ENV = "development";
  await db.query(read("backend/database/order_tracking.sql"));
  await db.query(read("backend/database/order_tracking_statuses_and_notifications.sql"));
  await db.query(read("backend/database/order_tracking_email_retries_and_courier.sql"));
  mail = recorder();
  orderEmails.setSenderForTests(mail.fn);
});

after(async () => {
  if (!RUN) return;
  orderEmails.setSenderForTests(null);
  Module._load = originalLoad;
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await fx.cleanup(T);
  await db.pool.end();
});

// A shopper with one bed in the basket (2 x £120 + £4.99 shipping = £244.99), placed online.
async function placeOnlineOrder({ qty = 2, price = 120, stock = 5 } = {}) {
  const user = await fx.makeShopper(T);
  const bed = await fx.makeBed(T, { name: "Test Card Bed", slug: `card-${T.users.length}`, sizes: [{ value: "Double", label: "Double", price, stock }] });
  await fx.addToBasket(bed, user, bed.variants[0], qty);
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  return { user, bed, order };
}

const orderRow = async (id) => (await db.query("SELECT * FROM orders WHERE id = $1", [id])).rows[0];
const sentFor = (orderNumber) => mail.calls.filter((c) => c.subject && c.subject.includes(orderNumber));

realTest("the mock is in use and the key is a test key", () => {
  const s = stripeConfig.getStripe();
  assert.equal(stripeConfig.isConfigured(), true);
  assert.equal(s.isMock, true, "the mock client, not the real package");
  assert.equal(stripeConfig.mode(), "test");
});

realTest("placing an online order keeps the basket, reduces stock, and sends nothing yet", async () => {
  const { user, bed, order } = await placeOnlineOrder({ qty: 2, price: 120, stock: 5 });
  assert.equal(order.awaiting_payment, true, "waiting for the card payment");
  assert.equal(order.payment_status, "unpaid");
  assert.equal(await fx.cartLineCount(user.id), 1, "basket kept until paid");
  assert.equal(await fx.stockOf(bed.variants[0].id), 3);
  await sleep(200);
  assert.equal(await fx.confirmationFor(order.id), undefined, "no confirmation before payment");
  assert.equal(sentFor(order.order_number).length, 0);
});

realTest("a second online order is refused while one is waiting for payment", async () => {
  const { user, order } = await placeOnlineOrder({});
  const bed = await fx.makeBed(T, { name: "Test Second Bed", slug: `second-${T.users.length}`, sizes: [{ value: "Single", label: "Single", price: 50, stock: 2 }] });
  await fx.addToBasket(bed, user, bed.variants[0]);
  await assert.rejects(orderService.placeOrder(user, { shippingAddress: fx.ADDRESS }), (e) => e.code === "ORDER_AWAITING_PAYMENT" && e.status === 409);
  assert.equal((await fx.ordersFor(user.id)).length, 1, "still only the first order");
  assert.equal(order.awaiting_payment, true);
});

realTest("the payment intent uses the exact total in pence, the order reference, and GBP", async () => {
  const { user, order } = await placeOnlineOrder({});
  const before = stripeCalls.filter((c) => c.op === "paymentIntents.create").length;
  await payments.createPaymentIntent(user, order.id);
  const creates = stripeCalls.filter((c) => c.op === "paymentIntents.create");
  assert.equal(creates.length, before + 1, "one intent created");
  const p = creates[creates.length - 1].params;
  assert.equal(p.amount, 24499, "£244.99 in pence");
  assert.equal(String(p.currency).toLowerCase(), "gbp");
  assert.equal(String(p.metadata.order_id), String(order.id));
  assert.equal(p.metadata.order_number, order.order_number);
  const saved = await orderRow(order.id);
  assert.ok(saved.stripe_payment_intent_id, "the intent is saved on the order");
});

realTest("asking for the payment again reuses the same open intent", async () => {
  const { user, order } = await placeOnlineOrder({});
  await payments.createPaymentIntent(user, order.id);
  const first = (await orderRow(order.id)).stripe_payment_intent_id;
  const createsBefore = stripeCalls.filter((c) => c.op === "paymentIntents.create").length;
  await payments.createPaymentIntent(user, order.id);
  assert.equal((await orderRow(order.id)).stripe_payment_intent_id, first, "same intent");
  assert.equal(stripeCalls.filter((c) => c.op === "paymentIntents.create").length, createsBefore, "no new intent created");
});

realTest("a failed payment event leaves the order unpaid and sends nothing", async () => {
  const { user, order } = await placeOnlineOrder({});
  await payments.createPaymentIntent(user, order.id);
  const intentId = (await orderRow(order.id)).stripe_payment_intent_id;
  const event = { id: "evt_mock_failed_1", type: "payment_intent.payment_failed", data: { object: { ...intents.get(intentId), status: "requires_payment_method" } } };
  const result = await payments.handleEvent(event);
  assert.equal(result.result, "failed_unpaid");
  const row = await orderRow(order.id);
  assert.equal(row.payment_status, "unpaid");
  assert.equal(row.awaiting_payment, true);
  await sleep(150);
  assert.equal(sentFor(order.order_number).length, 0);
});

realTest("a succeeded payment for the wrong amount never marks the order paid", async () => {
  const { user, order } = await placeOnlineOrder({});
  await payments.createPaymentIntent(user, order.id);
  const intentId = (await orderRow(order.id)).stripe_payment_intent_id;
  const short = { ...intents.get(intentId), status: "succeeded", amount: 24498 };
  const result = await payments.handleEvent({ id: "evt_mock_short_1", type: "payment_intent.succeeded", data: { object: short } });
  assert.notEqual(result.result, "paid");
  assert.equal((await orderRow(order.id)).payment_status, "unpaid", "still unpaid");
  await sleep(150);
  assert.equal(sentFor(order.order_number).length, 0);
});

realTest("an intent that has not succeeded never marks the order paid", async () => {
  const { user, order } = await placeOnlineOrder({});
  await payments.createPaymentIntent(user, order.id);
  const intentId = (await orderRow(order.id)).stripe_payment_intent_id;
  const processing = { ...intents.get(intentId), status: "processing", amount: 24499 };
  const result = await payments.handleEvent({ id: "evt_mock_proc_1", type: "payment_intent.succeeded", data: { object: processing } });
  assert.equal(result.result, "not_paid");
  assert.equal((await orderRow(order.id)).payment_status, "unpaid");
});

realTest("a webhook with a bad signature is refused and changes nothing", async () => {
  const { order } = await placeOnlineOrder({});
  const raw = Buffer.from(JSON.stringify({ id: "evt_mock_forged", type: "payment_intent.succeeded", data: { object: { object: "payment_intent", status: "succeeded", amount: 24499, currency: "gbp", id: "pi_forged", metadata: { order_id: String(order.id), order_number: order.order_number } } } }));
  assert.throws(() => payments.verifyWebhook(raw, "forged-signature"), (e) => e.code === "INVALID_SIGNATURE");
  assert.equal((await orderRow(order.id)).payment_status, "unpaid");
});

realTest("a verified successful payment marks the order paid, clears only its own lines, and sends one 'Paid' confirmation", async () => {
  const { user, bed, order } = await placeOnlineOrder({ qty: 2, price: 120 });
  await payments.createPaymentIntent(user, order.id);
  const intentId = (await orderRow(order.id)).stripe_payment_intent_id;
  // A line added while the payment was waiting must stay in the basket.
  const extra = await fx.makeBed(T, { name: "Test Extra Bed", slug: `extra-${T.users.length}`, sizes: [{ value: "Single", label: "Single", price: 60, stock: 3 }] });
  await fx.addToBasket(extra, user, extra.variants[0]);

  const succeeded = { ...intents.get(intentId), status: "succeeded", amount: 24499 };
  const raw = Buffer.from(JSON.stringify({ id: "evt_mock_paid_1", type: "payment_intent.succeeded", data: { object: succeeded } }));
  const event = payments.verifyWebhook(raw, "mock-valid");
  const result = await payments.handleEvent(event);
  assert.equal(result.result, "paid");

  const row = await orderRow(order.id);
  assert.equal(row.payment_status, "paid");
  assert.equal(row.awaiting_payment, false);
  assert.equal(await fx.cartLineCount(user.id), 1, "only the extra line remains");
  assert.equal(await fx.stockOf(bed.variants[0].id), 3, "stock not taken twice");

  const sent = await waitFor(() => { const m = sentFor(order.order_number); return m.length ? m : null; });
  assert.ok(sent && sent.length === 1, "one confirmation");
  assert.ok(sent[0].text.includes("We have received your payment"));
  assert.ok(sent[0].text.includes("Paid"));
  assert.ok(!sent[0].text.includes("Not yet paid"), "a paid order is never described as unpaid");
  assert.equal((await fx.confirmationFor(order.id)).payment_status_at_send, "paid");
});

realTest("the same payment event delivered again does nothing more", async () => {
  const { user, order } = await placeOnlineOrder({});
  await payments.createPaymentIntent(user, order.id);
  const intentId = (await orderRow(order.id)).stripe_payment_intent_id;
  const event = { id: "evt_mock_dup_1", type: "payment_intent.succeeded", data: { object: { ...intents.get(intentId), status: "succeeded", amount: 24499 } } };
  await payments.handleEvent(event);
  await waitFor(() => sentFor(order.order_number).length >= 1);
  const second = await payments.handleEvent(event);
  assert.notEqual(second.result, "paid", "not paid twice");
  await sleep(200);
  assert.equal(sentFor(order.order_number).length, 1, "still one confirmation");
  assert.equal((await orderRow(order.id)).payment_status, "paid");
});

realTest("when Stripe refuses to create the intent, the order is kept unpaid and nothing is charged", async () => {
  const { user, order } = await placeOnlineOrder({});
  refuseNextCreate = true;
  await assert.rejects(payments.createPaymentIntent(user, order.id), (e) => e.code === "PAYMENT_PROVIDER_ERROR" && e.status === 502);
  const row = await orderRow(order.id);
  assert.equal(row.payment_status, "unpaid");
  assert.equal(row.awaiting_payment, true, "order kept, can be paid later");
  assert.equal(row.stripe_payment_intent_id, null);
});

realTest("a cancelled online order cannot be paid", async () => {
  const { user, order } = await placeOnlineOrder({});
  await db.query("UPDATE orders SET status = 'cancelled' WHERE id = $1", [order.id]);
  await assert.rejects(payments.createPaymentIntent(user, order.id), (e) => e.code === "ORDER_NOT_PAYABLE" && e.status === 409);
  assert.equal((await orderRow(order.id)).payment_status, "unpaid");
});

realTest("every Stripe call was made to the mock, with a test key only", () => {
  assert.ok(stripeCalls.length > 0);
  assert.ok(stripeCalls.every((c) => c.op), "all calls recorded");
  assert.ok(TEST_SECRET.startsWith("sk_test_"));
});