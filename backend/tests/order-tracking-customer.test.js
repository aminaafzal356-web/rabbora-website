// Rabbora Living — customer order tracking tests (Part 3).
// Pure tests (no PostgreSQL): input checks, the shape of the answer (nothing
// internal goes out), the rate limits, the route, and the frontend wiring.
// Database tests run only when ORDER_TRACKING_TEST_DB names a database. They
// use their own orders (unique order numbers and emails) and remove them.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const http = require("http");
const express = require("express");

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const db = require("../config/db");
const service = require("../services/customerTrackingService");
const controller = require("../controllers/customerTrackingController");
const trackingRouter = require("../routes/customerTracking");
const { errorHandler } = require("../middleware/errorHandler");
const { PARCEL_STATUSES } = require("../services/orderTrackingService");

const realTest = (name, fn) => {
  if (REAL_DB) return test(name, fn);
  return test(name, { skip: "set ORDER_TRACKING_TEST_DB to run database tests" }, fn);
};

// A small app with only the tracking route, so the tests do not start the site.
function makeApp() {
  const app = express();
  app.use(express.json({ limit: "200kb" }));
  app.use("/api/track-order", trackingRouter);
  app.use(errorHandler);
  return app;
}

async function withServer(fn) {
  const server = http.createServer(makeApp());
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}/api/track-order`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function post(base, body, raw) {
  const res = await fetch(base, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: raw !== undefined ? raw : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : null };
}

function resetLimits() {
  trackingRouter.limiters.ip.reset();
  trackingRouter.limiters.orderNumber.reset();
}

// ---------------------------------------------------------------
// Input checks (no database)
// ---------------------------------------------------------------

function fieldsOf(fn) {
  try {
    fn();
    return [];
  } catch (err) {
    assert.equal(err.code, "VALIDATION_ERROR");
    return err.errors.map((e) => e.field);
  }
}

test("missing order number and email are both reported", () => {
  assert.deepEqual(fieldsOf(() => controller.checkLookup({})), ["orderNumber", "email"]);
  assert.deepEqual(fieldsOf(() => controller.checkLookup({ orderNumber: "   ", email: "" })), ["orderNumber", "email"]);
});

test("a body that is not an object is treated as missing input, not a crash", () => {
  assert.deepEqual(fieldsOf(() => controller.checkLookup(["RB251202-1001"])), ["orderNumber", "email"]);
  assert.deepEqual(fieldsOf(() => controller.checkLookup("text")), ["orderNumber", "email"]);
});

test("the order number and email are trimmed and normalised", () => {
  const cleaned = controller.checkLookup({ orderNumber: "  rb251202-1001 ", email: "  Ann.Smith@Example.COM " });
  assert.deepEqual(cleaned, { orderNumber: "RB251202-1001", email: "ann.smith@example.com" });
});

test("order numbers that cannot be real are rejected before any lookup", () => {
  const bad = [
    "12345",
    "RB25-1",
    "RB251202",
    "RB251202-",
    "RB251202-1001-2",
    "RB251202-1001' OR '1'='1",
    "RB251202-12345678901", // too many digits in the sequence
    "X".repeat(31),
  ];
  for (const orderNumber of bad) {
    assert.deepEqual(fieldsOf(() => controller.checkLookup({ orderNumber, email: "a@b.co" })), ["orderNumber"], orderNumber);
  }
});

test("emails that are not addresses are rejected before any lookup", () => {
  for (const email of ["no-at-sign", "a@b", "two words@example.com", "a@@b.com", "x".repeat(250) + "@b.co"]) {
    assert.deepEqual(fieldsOf(() => controller.checkLookup({ orderNumber: "RB251202-1001", email })), ["email"], email);
  }
});

test("values that are not text are rejected", () => {
  assert.deepEqual(fieldsOf(() => controller.checkLookup({ orderNumber: 1001, email: ["a@b.co"] })), ["orderNumber", "email"]);
});

// ---------------------------------------------------------------
// What goes out (no database)
// ---------------------------------------------------------------

const INTERNAL_PARCEL_ROW = {
  id: 77,
  order_id: 5,
  parcel_number: 2,
  courier_code: "dpd",
  courier_name: "DPD",
  courier_other_name: null,
  tracking_number: "DPD1234567",
  tracking_url: "https://track.example.com/DPD1234567",
  tracking_status: "in_transit",
  dispatched_at: "2026-12-01T09:00:00",
  estimated_delivery_date: "2026-12-05",
  delivered_at: null,
  delivery_notes: "INTERNAL: gate code 1234, do not share",
  created_at: "2026-11-30T10:00:00",
  updated_at: "2026-12-01T09:00:00",
  created_by: 9,
};

test("a customer parcel carries only customer-safe fields", () => {
  const parcel = service.formatCustomerParcel(INTERNAL_PARCEL_ROW, []);
  assert.deepEqual(Object.keys(parcel).sort(), [
    "courier", "deliveredAt", "dispatchedAt", "estimatedDeliveryDate", "events",
    "liveMap", "parcelNumber", "status", "statusLabel", "trackingNumber", "trackingUrl",
  ]);
  // liveMap is a yes/no flag only. It is false until a courier location feed is verified.
  assert.equal(parcel.liveMap, false);
  assert.deepEqual(Object.keys(parcel.courier).sort(), ["name", "otherName"]);
  assert.equal(JSON.stringify(parcel).includes("INTERNAL"), false, "admin delivery notes never go out");
  assert.equal(JSON.stringify(parcel).includes("created_by") || JSON.stringify(parcel).includes("createdBy"), false);
});

test("a customer event carries only status, wording, place and time", () => {
  const event = service.formatCustomerEvent({
    shipment_id: 77, status: "dispatched", description: "Left our depot", location: "Leeds",
    occurred_at: "2026-12-01T09:00:00", created_by: 9, created_at: "2026-12-01T09:00:00",
  });
  assert.deepEqual(Object.keys(event).sort(), ["description", "location", "occurredAt", "status", "statusLabel"]);
  assert.equal(event.statusLabel, "Dispatched");
});

test("every parcel and order status has a customer label", () => {
  for (const status of PARCEL_STATUSES) {
    assert.ok(service.PARCEL_LABELS[status], `missing parcel label ${status}`);
  }
  for (const status of ["pending", "confirmed", "processing", "shipped", "delivered", "cancelled", "refunded"]) {
    assert.ok(service.ORDER_LABELS[status], `missing order label ${status}`);
  }
});

test("the not-found answer is one fixed answer for every failed check", () => {
  assert.equal(service.NOT_FOUND_CODE, "TRACKING_NOT_FOUND");
  assert.equal(service.NOT_FOUND_MESSAGE.includes("couldn't find an order with those details"), true);
});

test("the lookup always uses placeholders, never values inside the SQL text", () => {
  const source = read("backend/services/customerTrackingService.js");
  assert.doesNotMatch(source, /\$\{/, "no template-string values in the service");
  assert.match(source, /o\.order_number = \$1/);
  assert.match(source, /lower\(o\.customer_email\) = \$2/);
  assert.match(source, /\[orderNumber, email\]/);
});

// ---------------------------------------------------------------
// Rate limits and the route (no database: the limits run before any lookup)
// ---------------------------------------------------------------

test("a missing body is a 400 with field errors, not a server error", async () => {
  resetLimits();
  await withServer(async (base) => {
    const res = await post(base, {});
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "VALIDATION_ERROR");
    assert.deepEqual(res.json.errors.map((e) => e.field), ["orderNumber", "email"]);
  });
});

test("malformed JSON is a clean 400", async () => {
  resetLimits();
  await withServer(async (base) => {
    const res = await post(base, null, "{not json");
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "INVALID_JSON");
  });
});

test("one order number can be tried 10 times in 15 minutes, then it is refused", async () => {
  resetLimits();
  await withServer(async (base) => {
    const body = { orderNumber: "RB251202-4242", email: "not-an-email" };
    for (let i = 1; i <= 10; i += 1) {
      const res = await post(base, body);
      assert.equal(res.status, 400, `attempt ${i} is checked, not refused`);
    }
    const refused = await post(base, body);
    assert.equal(refused.status, 429);
    assert.equal(refused.json.code, "TOO_MANY_REQUESTS");
    assert.ok(Number(refused.headers.get("retry-after")) >= 1, "Retry-After is sent");
    // A different order number is not affected.
    const other = await post(base, { orderNumber: "RB251202-4243", email: "not-an-email" });
    assert.equal(other.status, 400);
  });
});

test("one visitor address can make 30 lookups in 15 minutes, then is refused", async () => {
  resetLimits();
  await withServer(async (base) => {
    for (let i = 1; i <= 30; i += 1) {
      const res = await post(base, { orderNumber: `RB251202-${5000 + i}`, email: "not-an-email" });
      assert.equal(res.status, 400, `lookup ${i} is checked`);
    }
    const refused = await post(base, { orderNumber: "RB251202-6000", email: "not-an-email" });
    assert.equal(refused.status, 429);
    assert.equal(refused.json.code, "TOO_MANY_REQUESTS");
  });
});

test("the route is mounted on the public API path, and nothing else is", () => {
  const server = read("backend/server.js");
  assert.match(server, /app\.use\("\/api\/track-order", customerTrackingRoutes\)/);
  assert.match(server, /require\("\.\/routes\/customerTracking"\)/);
  assert.doesNotMatch(read("backend/routes/customerTracking.js"), /requireAuth|requireAdmin/, "public: no login check");
});

test("the rate limits are the documented ones", () => {
  assert.equal(trackingRouter.limiters.ip.limit, 30);
  assert.equal(trackingRouter.limiters.orderNumber.limit, 10);
  assert.equal(trackingRouter.limiters.ip.windowMs, 15 * 60 * 1000);
});

// ---------------------------------------------------------------
// Frontend wiring (files exist, use the endpoint, keep the site rules)
// ---------------------------------------------------------------

test("the tracking page exists, is hidden from search engines, and uses the endpoint", () => {
  const html = read("track-order.html");
  assert.match(html, /<meta name="robots" content="noindex/);
  assert.match(html, /href="track-order\.css/);
  assert.match(html, /src="api-config\.js"/);
  assert.match(html, /src="track-order\.js/);
  assert.match(html, /id="trackForm"/);
  assert.match(html, /name="orderNumber"/);
  assert.match(html, /name="email"/);
  assert.ok(fs.existsSync(path.join(ROOT, "track-order.css")));
  const js = read("track-order.js");
  assert.match(js, /window\.RabboraApi/, "uses the shared API helper");
  assert.match(js, /api\.request\("\/track-order"/);
  assert.match(js, /method: "POST"/);
  assert.doesNotMatch(js, /method: "GET"/);
});

test("the tracking page shows every label the server can send", () => {
  const js = read("track-order.js");
  for (const status of PARCEL_STATUSES) {
    assert.ok(js.includes(`${status}:`), `page has no wording for ${status}`);
  }
});

test("customer text from the server is escaped before it goes into the page", () => {
  const js = read("track-order.js");
  for (const piece of ["esc(p.trackingNumber)", "esc(e.description)", "esc(e.location)", "esc(p.courier.name)", "esc(order.orderNumber)"]) {
    assert.ok(js.includes(piece), `page escapes ${piece}`);
  }
  assert.ok(js.includes('target="_blank" rel="noopener noreferrer"'));
  assert.ok(js.includes("isHttpsLink(p.trackingUrl)"));
});

test("the site footer links to the tracking page under the name Track Your Order", () => {
  const footer = read("footer.js");
  assert.match(footer, /label: "Track Your Order", href: "track-order\.html"/);
  assert.doesNotMatch(footer, /label: "Track Order"/);
});

// sitemapService.js belongs to the search-engine (SEO) work, committed separately.
// This check runs as soon as that file is present.
const SITEMAP_PRESENT = fs.existsSync(path.join(ROOT, "backend/services/sitemapService.js"));
test("the tracking page is not in the sitemap (it is marked noindex)", {
  skip: SITEMAP_PRESENT ? false : "sitemapService.js is part of the SEO work, not this change",
}, () => {
  const sitemap = read("backend/services/sitemapService.js");
  assert.doesNotMatch(sitemap, /track-order/);
});

// ---------------------------------------------------------------
// Database tests
// ---------------------------------------------------------------

const createdOrders = [];
const stamp = Number(String(Date.now()).slice(-7));
let counter = 0;

function nextOrderNumber() {
  counter += 1;
  return `RB990101-${stamp * 10 + counter}`;
}

function nextEmail(label) {
  return `track-${label}-${stamp}-${counter + 1}@example.test`;
}

async function makeOrder({ email, status = "confirmed", orderNumber = nextOrderNumber() }) {
  const r = await db.query(
    `INSERT INTO orders (order_number, currency, subtotal, shipping, discount, total,
                         customer_email, customer_name, shipping_address, billing_address, status)
     VALUES ($1, 'GBP', 10, 0, 0, 10, $2, 'Test Customer', '{}'::jsonb, '{}'::jsonb, $3)
     RETURNING id`,
    [orderNumber, email, status]
  );
  createdOrders.push(r.rows[0].id);
  return { id: r.rows[0].id, orderNumber, email };
}

async function makeParcel(orderId, parcelNumber, fields = {}) {
  const r = await db.query(
    `INSERT INTO order_shipments (order_id, parcel_number, courier_code, courier_other_name,
                                  tracking_number, tracking_url, tracking_status,
                                  dispatched_at, estimated_delivery_date, delivered_at, delivery_notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     RETURNING id`,
    [
      orderId, parcelNumber, fields.courier || "royal_mail", fields.otherName || null,
      fields.tracking || `TRK${stamp}${counter}${parcelNumber}X`,
      fields.url === undefined ? "https://track.example.com/parcel" : fields.url,
      fields.status || "order_placed",
      fields.dispatchedAt || null, fields.estimated || null, fields.deliveredAt || null,
      fields.notes || null,
    ]
  );
  return r.rows[0].id;
}

async function addEvent(shipmentId, orderId, status, description, location, occurredAt) {
  await db.query(
    `INSERT INTO order_tracking_events (shipment_id, order_id, status, description, location, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6)`,
    [shipmentId, orderId, status, description, location, occurredAt]
  );
}

before(async () => {
  if (!REAL_DB) return;
  resetLimits();
});

after(async () => {
  if (REAL_DB) {
    for (const orderId of createdOrders) {
      await db.query("DELETE FROM order_tracking_events WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_shipments WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM orders WHERE id = $1", [orderId]);
    }
  }
  await db.pool.end();
});

realTest("valid order number and matching email return the order, ignoring case and spaces", async () => {
  resetLimits();
  const email = nextEmail("valid");
  const order = await makeOrder({ email });
  await makeParcel(order.id, 1, { status: "dispatched", dispatchedAt: "2026-12-01 09:00:00" });
  await withServer(async (base) => {
    const res = await post(base, { orderNumber: ` ${order.orderNumber.toLowerCase()} `, email: `  ${email.toUpperCase()} ` });
    assert.equal(res.status, 200);
    assert.equal(res.json.success, true);
    assert.equal(res.json.order.orderNumber, order.orderNumber);
    assert.equal(res.json.order.statusLabel, "Confirmed");
    assert.equal(res.json.parcels.length, 1);
    assert.equal(res.headers.get("cache-control"), "no-store");
  });
});

realTest("a wrong email and an unknown order number get the same answer", async () => {
  resetLimits();
  const email = nextEmail("same");
  const order = await makeOrder({ email });
  await makeParcel(order.id, 1);
  await withServer(async (base) => {
    const wrongEmail = await post(base, { orderNumber: order.orderNumber, email: nextEmail("someone-else") });
    const unknownOrder = await post(base, { orderNumber: "RB990101-99999999", email });
    assert.equal(wrongEmail.status, 404);
    assert.equal(unknownOrder.status, 404);
    assert.equal(wrongEmail.json.code, "TRACKING_NOT_FOUND");
    assert.equal(wrongEmail.text, unknownOrder.text, "identical answers reveal nothing");
    assert.equal(wrongEmail.text.includes(order.orderNumber), false, "the answer does not repeat the order number");
  });
});

realTest("a customer cannot see another customer's order by guessing the order number", async () => {
  resetLimits();
  const ownerEmail = nextEmail("owner");
  const owner = await makeOrder({ email: ownerEmail });
  await makeParcel(owner.id, 1, { tracking: `SECRET${stamp}${counter}ZZ` });
  const intruderEmail = nextEmail("intruder");
  await makeOrder({ email: intruderEmail });
  await withServer(async (base) => {
    const res = await post(base, { orderNumber: owner.orderNumber, email: intruderEmail });
    assert.equal(res.status, 404);
    assert.equal(res.text.includes("SECRET"), false);
    assert.equal(res.text.includes(ownerEmail), false);
  });
});

realTest("several parcels come back separately, each with its own courier and number", async () => {
  resetLimits();
  const email = nextEmail("multi");
  const order = await makeOrder({ email, status: "shipped" });
  await makeParcel(order.id, 1, { courier: "royal_mail", status: "delivered", tracking: `RM${stamp}A${counter}`, deliveredAt: "2026-12-02 10:00:00" });
  await makeParcel(order.id, 2, { courier: "dpd", status: "in_transit", tracking: `DP${stamp}B${counter}`, estimated: "2026-12-05" });
  await makeParcel(order.id, 3, { courier: "other", otherName: "Local van", status: "dispatched", tracking: `OT${stamp}C${counter}`, url: null });
  await withServer(async (base) => {
    const res = await post(base, { orderNumber: order.orderNumber, email });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.parcels.map((p) => p.parcelNumber), [1, 2, 3]);
    assert.equal(res.json.parcels[0].courier.name, "Royal Mail");
    assert.equal(res.json.parcels[1].courier.name, "DPD");
    assert.equal(res.json.parcels[2].courier.otherName, "Local van");
    assert.equal(res.json.parcels[2].trackingUrl, null, "no link when there is none");
    assert.equal(res.json.progress.parcelCount, 3);
    assert.equal(res.json.progress.delivered, 1);
    assert.equal(res.json.progress.open, 2);
    assert.equal(res.json.progress.allDelivered, false, "some parcels delivered, others still on the way");
  });
});

realTest("tracking history comes back newest first, with the recorded wording", async () => {
  resetLimits();
  const email = nextEmail("history");
  const order = await makeOrder({ email, status: "shipped" });
  const parcel = await makeParcel(order.id, 1, { status: "in_transit", estimated: "2026-12-04" });
  await addEvent(parcel, order.id, "dispatched", "Left our depot", "Leeds", "2026-12-01 08:15:00");
  await addEvent(parcel, order.id, "in_transit", "Arrived at sorting hub", "Doncaster", "2026-12-01 14:30:00");
  await withServer(async (base) => {
    const res = await post(base, { orderNumber: order.orderNumber, email });
    const events = res.json.parcels[0].events;
    assert.deepEqual(events.map((e) => e.status), ["in_transit", "dispatched"]);
    assert.equal(events[0].description, "Arrived at sorting hub");
    assert.equal(events[0].location, "Doncaster");
    assert.equal(events[0].occurredAt, "2026-12-01T14:30:00");
    assert.equal(events[0].statusLabel, "In transit");
  });
});

realTest("a parcel with no recorded updates yet gives an empty history, not an error", async () => {
  resetLimits();
  const email = nextEmail("noevents");
  const order = await makeOrder({ email, status: "shipped" });
  await makeParcel(order.id, 1, { status: "dispatched", tracking: "NOEVENTS1" });
  await withServer(async (base) => {
    const res = await post(base, { orderNumber: order.orderNumber, email });
    assert.equal(res.status, 200);
    assert.equal(res.json.parcels.length, 1);
    assert.deepEqual(res.json.parcels[0].events, []);
  });
});

realTest("a delivered parcel and a fully delivered order are shown as delivered", async () => {
  resetLimits();
  const email = nextEmail("delivered");
  const order = await makeOrder({ email, status: "delivered" });
  await makeParcel(order.id, 1, { status: "delivered", deliveredAt: "2026-12-02 11:20:00" });
  await withServer(async (base) => {
    const res = await post(base, { orderNumber: order.orderNumber, email });
    assert.equal(res.json.order.statusLabel, "Delivered");
    assert.equal(res.json.parcels[0].statusLabel, "Delivered");
    assert.equal(res.json.parcels[0].deliveredAt, "2026-12-02T11:20:00");
    assert.equal(res.json.progress.allDelivered, true);
  });
});

realTest("cancelled and returned parcels are shown as such and counted separately", async () => {
  resetLimits();
  const email = nextEmail("closed");
  const order = await makeOrder({ email, status: "shipped" });
  await makeParcel(order.id, 1, { status: "cancelled" });
  await makeParcel(order.id, 2, { status: "returned" });
  await makeParcel(order.id, 3, { status: "delivered", deliveredAt: "2026-12-02 09:00:00" });
  await withServer(async (base) => {
    const res = await post(base, { orderNumber: order.orderNumber, email });
    assert.deepEqual(res.json.parcels.map((p) => p.statusLabel), ["Cancelled", "Returned to sender", "Delivered"]);
    assert.equal(res.json.progress.cancelled, 1);
    assert.equal(res.json.progress.returned, 1);
    assert.equal(res.json.progress.delivered, 1);
    assert.equal(res.json.progress.open, 0);
  });
});

realTest("admin delivery notes, the customer's details and the payment status never go out", async () => {
  resetLimits();
  const email = nextEmail("private");
  const order = await makeOrder({ email });
  const note = `INTERNAL-${stamp}-${counter}-do-not-show`;
  await makeParcel(order.id, 1, { notes: note });
  await withServer(async (base) => {
    const res = await post(base, { orderNumber: order.orderNumber, email });
    assert.equal(res.text.includes(note), false, "delivery notes stay internal");
    assert.equal(res.text.includes(email), false, "the email is not sent back");
    assert.equal(res.text.includes("Test Customer"), false, "the name is not sent back");
    assert.equal(/paymentStatus|payment_status|createdBy|deliveryNotes/.test(res.text), false);
  });
});

realTest("an order with no parcels yet says so, and shows no invented updates", async () => {
  resetLimits();
  const email = nextEmail("empty");
  const order = await makeOrder({ email, status: "pending" });
  await withServer(async (base) => {
    const res = await post(base, { orderNumber: order.orderNumber, email });
    assert.equal(res.status, 200);
    assert.deepEqual(res.json.parcels, []);
    assert.equal(res.json.progress.parcelCount, 0);
    assert.equal(res.json.order.statusLabel, "Received");
  });
});

realTest("input that looks like an attack is refused as a format error and does no damage", async () => {
  resetLimits();
  const email = nextEmail("safe");
  const order = await makeOrder({ email });
  await withServer(async (base) => {
    const attack = await post(base, { orderNumber: "x' OR '1'='1", email: "' OR 1=1 --@example.com" });
    assert.equal(attack.status, 400);
    assert.equal(attack.json.code, "VALIDATION_ERROR");
    const still = await post(base, { orderNumber: order.orderNumber, email });
    assert.equal(still.status, 200, "the real order still works afterwards");
  });
});