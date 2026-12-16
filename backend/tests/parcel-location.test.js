// Rabbora Living — live delivery map tests (Phase 2, feature 1).
// Pure tests (no PostgreSQL): coordinate and time checks, what a customer may
// see, the courier-only source rule, the route, the migration, the map pins and
// the frontend wiring.
// Database tests run only when ORDER_TRACKING_TEST_DB names a database.
// They use their own orders (unique order numbers and emails) and remove them.
// No courier API is called and no real email is sent.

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
const stripSql = (rel) => read(rel).split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

const db = require("../config/db");
const location = require("../services/parcelLocationService");
const liveLocationFeeds = require("../services/liveLocationFeeds");
const customerTrackingService = require("../services/customerTrackingService");
const controller = require("../controllers/customerTrackingController");
const trackingRouter = require("../routes/customerTracking");
const { errorHandler } = require("../middleware/errorHandler");

const realTest = (name, fn) => {
  if (REAL_DB) return test(name, fn);
  return test(name, { skip: "set ORDER_TRACKING_TEST_DB to run database tests" }, fn);
};

const HOUR = 60 * 60 * 1000;
const NOW = new Date("2026-12-14T12:00:00Z");
const minutesAgo = (m) => new Date(NOW.getTime() - m * 60 * 1000).toISOString();

function fieldsOf(fn) {
  try {
    fn();
    return [];
  } catch (err) {
    assert.equal(err.code, "VALIDATION_ERROR");
    return err.errors.map((e) => e.field);
  }
}

// ---------------------------------------------------------------
// Coordinates and times (no database)
// ---------------------------------------------------------------

test("a valid position is accepted and rounded to 6 decimal places", () => {
  const p = location.validateCoordinates(
    { latitude: 51.50741234, longitude: "-0.127800", accuracyM: "25", recordedAt: minutesAgo(5) },
    NOW
  );
  assert.equal(p.latitude, 51.507412);
  assert.equal(p.longitude, -0.1278);
  assert.equal(p.accuracyM, 25);
  assert.equal(p.recordedAt.toISOString(), minutesAgo(5));
});

test("latitude and longitude outside their ranges are refused", () => {
  assert.deepEqual(fieldsOf(() => location.validateCoordinates({ latitude: 91, longitude: 0, recordedAt: minutesAgo(1) }, NOW)), ["latitude"]);
  assert.deepEqual(fieldsOf(() => location.validateCoordinates({ latitude: 0, longitude: -181, recordedAt: minutesAgo(1) }, NOW)), ["longitude"]);
});

test("values that are not plain decimal numbers are refused", () => {
  for (const bad of ["1e3", "51.5, -0.1", "", null, true, NaN, Infinity, {}]) {
    assert.deepEqual(
      fieldsOf(() => location.validateCoordinates({ latitude: bad, longitude: -0.1, recordedAt: minutesAgo(1) }, NOW)),
      ["latitude"],
      `latitude ${String(bad)}`
    );
  }
});

test("the 0,0 position is refused as not valid", () => {
  assert.deepEqual(
    fieldsOf(() => location.validateCoordinates({ latitude: 0, longitude: 0, recordedAt: minutesAgo(1) }, NOW)),
    ["latitude"]
  );
});

test("accuracy is optional, but must be a whole number of metres when given", () => {
  const base = { latitude: 51.5, longitude: -0.1, recordedAt: minutesAgo(1) };
  assert.equal(location.validateCoordinates(base, NOW).accuracyM, null);
  assert.equal(location.validateCoordinates({ ...base, accuracyM: 0 }, NOW).accuracyM, 0);
  assert.deepEqual(fieldsOf(() => location.validateCoordinates({ ...base, accuracyM: -1 }, NOW)), ["accuracyM"]);
  assert.deepEqual(fieldsOf(() => location.validateCoordinates({ ...base, accuracyM: 1.5 }, NOW)), ["accuracyM"]);
  assert.deepEqual(fieldsOf(() => location.validateCoordinates({ ...base, accuracyM: 100001 }, NOW)), ["accuracyM"]);
});

test("the recorded time must be present, real, not in the future and not older than 12 hours", () => {
  const base = { latitude: 51.5, longitude: -0.1 };
  assert.deepEqual(fieldsOf(() => location.validateCoordinates(base, NOW)), ["recordedAt"]);
  assert.deepEqual(fieldsOf(() => location.validateCoordinates({ ...base, recordedAt: "not a date" }, NOW)), ["recordedAt"]);
  assert.deepEqual(fieldsOf(() => location.validateCoordinates({ ...base, recordedAt: minutesAgo(-10) }, NOW)), ["recordedAt"]);
  assert.deepEqual(fieldsOf(() => location.validateCoordinates({ ...base, recordedAt: minutesAgo(13 * 60) }, NOW)), ["recordedAt"]);
  // Two minutes in the future is allowed (small clock differences).
  assert.equal(location.validateCoordinates({ ...base, recordedAt: minutesAgo(-2) }, NOW).latitude, 51.5);
});

test("a body that is not an object is treated as missing, not a crash", () => {
  assert.deepEqual(
    fieldsOf(() => location.validateCoordinates("text", NOW)),
    ["latitude", "longitude", "recordedAt"]
  );
});

// ---------------------------------------------------------------
// What a customer may see (no database)
// ---------------------------------------------------------------

test("a position is shown only while the parcel is out for delivery", () => {
  const latest = { latitude: "51.5", longitude: "-0.1", accuracy_m: null, recorded_at: minutesAgo(5) };
  for (const status of ["dispatched", "in_transit", "packed", "delivered", "cancelled", "returned", "delivery_attempted"]) {
    const v = location.customerView(status, latest, NOW);
    assert.equal(v.available, false, status);
    assert.equal(v.reason, "not_out_for_delivery", status);
    assert.equal(v.position, null, status);
  }
});

test("no recorded position gives a clear reason, not an error", () => {
  const v = location.customerView("out_for_delivery", null, NOW);
  assert.equal(v.available, false);
  assert.equal(v.reason, "no_position");
  assert.equal(v.position, null);
});

test("a position older than 12 hours is not shown", () => {
  const latest = { latitude: "51.5", longitude: "-0.1", accuracy_m: null, recorded_at: minutesAgo(13 * 60) };
  const v = location.customerView("out_for_delivery", latest, NOW);
  assert.equal(v.available, false);
  assert.equal(v.reason, "stale");
});

test("a recent position is shown with only the four allowed fields", () => {
  const latest = { latitude: "51.507412", longitude: "-0.127800", accuracy_m: 20, recorded_at: minutesAgo(5) };
  const v = location.customerView("out_for_delivery", latest, NOW);
  assert.equal(v.available, true);
  assert.equal(v.reason, null);
  assert.deepEqual(Object.keys(v.position).sort(), ["accuracyM", "latitude", "longitude", "recordedAt"]);
  assert.equal(typeof v.position.latitude, "number");
  assert.equal(v.position.latitude, 51.507412);
  assert.equal(v.position.recordedAt, minutesAgo(5));
});

test("every reason has a plain message for the customer", () => {
  for (const reason of ["not_out_for_delivery", "no_position", "stale"]) {
    assert.equal(typeof location.REASON_MESSAGES[reason], "string", reason);
    assert.ok(location.REASON_MESSAGES[reason].length > 20, reason);
  }
});

test("parcel numbers must be small whole numbers", () => {
  assert.equal(controller.checkParcelNumber("2"), 2);
  assert.equal(controller.checkParcelNumber(3), 3);
  for (const bad of [0, "0", "1000", "abc", 1.5, null, undefined, -1]) {
    assert.deepEqual(fieldsOf(() => controller.checkParcelNumber(bad)), ["parcelNumber"], String(bad));
  }
});

// ---------------------------------------------------------------
// The route (no database: the input is refused before any lookup)
// ---------------------------------------------------------------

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
  const base = `http://127.0.0.1:${server.address().port}/api/track-order/location`;
  try {
    return await fn(base);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

async function postJson(url, body) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, json: text ? JSON.parse(text) : null };
}

test("the location route refuses a missing parcel number before any lookup", async () => {
  trackingRouter.limiters.ip.reset();
  trackingRouter.limiters.orderNumber.reset();
  await withServer(async (url) => {
    const res = await postJson(url, { orderNumber: "RB261201-1001", email: "ann@example.com" });
    assert.equal(res.status, 400);
    assert.equal(res.json.code, "VALIDATION_ERROR");
    assert.deepEqual(res.json.errors.map((e) => e.field), ["parcelNumber"]);
  });
});

test("the location route refuses an invalid order number the same way as the lookup", async () => {
  trackingRouter.limiters.ip.reset();
  trackingRouter.limiters.orderNumber.reset();
  await withServer(async (url) => {
    const res = await postJson(url, { orderNumber: "nope", email: "ann@example.com", parcelNumber: 1 });
    assert.equal(res.status, 400);
    assert.deepEqual(res.json.errors.map((e) => e.field), ["orderNumber"]);
  });
});

// ---------------------------------------------------------------
// Courier-only source, feed switch and parcel flag (no database)
// ---------------------------------------------------------------

test("no courier location feed is verified yet, so the live map is offered for no parcel", () => {
  assert.deepEqual(liveLocationFeeds.VERIFIED_LOCATION_FEEDS, []);
  for (const code of ["royal_mail", "dpd", "evri"]) {
    const switchName = { royal_mail: "ROYAL_MAIL", dpd: "DPD", evri: "EVRI" }[code];
    assert.equal(liveLocationFeeds.liveMapOffered(code, { [`COURIER_LIVE_${switchName}`]: "true" }), false, code);
  }
});

test("the map needs both a verified feed and its switch set to exactly true", () => {
  const verified = ["royal_mail"];
  assert.equal(liveLocationFeeds.liveMapOffered("royal_mail", { COURIER_LIVE_ROYAL_MAIL: "true" }, verified), true);
  assert.equal(liveLocationFeeds.liveMapOffered("royal_mail", { COURIER_LIVE_ROYAL_MAIL: "false" }, verified), false);
  assert.equal(liveLocationFeeds.liveMapOffered("royal_mail", { COURIER_LIVE_ROYAL_MAIL: "yes" }, verified), false);
  assert.equal(liveLocationFeeds.liveMapOffered("royal_mail", {}, verified), false);
  assert.equal(liveLocationFeeds.liveMapOffered("dpd", { COURIER_LIVE_DPD: "true" }, verified), false);
  assert.equal(liveLocationFeeds.liveMapOffered("unknown", { COURIER_LIVE_ROYAL_MAIL: "true" }, verified), false);
});

test("a customer parcel says whether the live map is offered, and it is off today", () => {
  const row = {
    parcel_number: 1, courier_code: "royal_mail", courier_name: "Royal Mail", courier_other_name: null,
    tracking_number: "RM1", tracking_url: null, tracking_status: "out_for_delivery",
    dispatched_at: null, estimated_delivery_date: null, delivered_at: null,
  };
  const parcel = customerTrackingService.formatCustomerParcel(row, []);
  assert.equal(parcel.liveMap, false);
  assert.equal(parcel.status, "out_for_delivery");
});

// ---------------------------------------------------------------
// Source rules, routes and frontend wiring (static: read the files only)
// ---------------------------------------------------------------

test("the position migration creates one new table and changes no existing table", () => {
  const sql = stripSql("backend/database/order_tracking_parcel_locations.sql");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS order_parcel_locations/);
  assert.match(sql, /source\s+VARCHAR\(20\)\s+NOT NULL DEFAULT 'courier_api'/);
  assert.match(sql, /CHECK \(source = 'courier_api'\)/);
  assert.match(sql, /REFERENCES order_shipments \(id, order_id\)/);
  assert.match(sql, /ON DELETE CASCADE/);
  assert.doesNotMatch(sql, /\bALTER TABLE\s+(orders|order_shipments|order_tracking_events|users)\b/i);
  assert.doesNotMatch(sql, /\bDROP\b|\bDELETE\s+FROM\b|\bTRUNCATE\b/i);
  assert.doesNotMatch(sql, /'manual'/);
  assert.match(sql, /^\s*BEGIN;/m);
  assert.match(sql, /^\s*COMMIT;/m);
});

test("the position migration stores no address, name or email", () => {
  const sql = stripSql("backend/database/order_tracking_parcel_locations.sql");
  assert.doesNotMatch(sql, /\b(address|postcode|customer|email|customer_name|first_name|last_name)\b/i);
});

test("the position rollback renames rather than deletes, and is marked not run", () => {
  const raw = read("backend/database/order_tracking_parcel_locations_rollback.sql");
  assert.match(raw, /NOT RUN/);
  assert.match(raw, /RENAME TO/);
  const sql = stripSql("backend/database/order_tracking_parcel_locations_rollback.sql");
  assert.doesNotMatch(sql, /\bDROP\b|\bDELETE\s+FROM\b|\bTRUNCATE\b/i);
});

function backendCodeFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.name === "node_modules") continue;
    if (entry.isDirectory()) backendCodeFiles(full, out);
    else if (entry.name.endsWith(".js") && !full.includes(`${path.sep}tests${path.sep}`)) out.push(full);
  }
  return out;
}

test("no staff endpoint or code path can record a parcel position", () => {
  const admin = read("backend/routes/admin.js");
  assert.doesNotMatch(admin, /\/location/);
  assert.equal(typeof location.recordPosition, "undefined");
  assert.equal(typeof require("../controllers/orderTrackingController").recordLocation, "undefined");
  for (const file of backendCodeFiles(path.join(ROOT, "backend"))) {
    const src = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(src, /INSERT\s+INTO\s+order_parcel_locations/i, `${path.relative(ROOT, file)} must not write positions`);
    assert.doesNotMatch(src, /'manual'[^\n]*order_parcel_locations|order_parcel_locations[^\n]*'manual'/i, path.relative(ROOT, file));
  }
});

test("the map library is pinned to 1.9.4 on cdnjs, with Subresource Integrity on both files", () => {
  const js = read("parcel-map.js");
  assert.match(js, /cdnjs\.cloudflare\.com\/ajax\/libs\/leaflet\/1\.9\.4\/leaflet\.js/);
  assert.match(js, /cdnjs\.cloudflare\.com\/ajax\/libs\/leaflet\/1\.9\.4\/leaflet\.css/);
  assert.match(js, /var LEAFLET_CSS_SRI = "sha256-p4NxAoJBhIIN\+hmNHrzRCf9tD\/miZyoHS5obTRR9BMY="/);
  assert.match(js, /var LEAFLET_JS_SRI = "sha256-20nQCchB9co0qIjJZRGuk2\/Z9VM\+kNiyxNV1lvTlZBo="/);
  assert.match(js, /crossOrigin = "anonymous"/);
  assert.match(js, /link\.integrity = LEAFLET_CSS_SRI/);
  assert.match(js, /script\.integrity = LEAFLET_JS_SRI/);
  for (const m of js.matchAll(/"(sha256-[^"]+)"/g)) {
    assert.match(m[1], /^sha256-[A-Za-z0-9+/]{43}=$/, "well-formed SRI value");
  }
});

test("the map follows the OpenStreetMap tile rules: viewport only, no retina, referrer kept", () => {
  const js = read("parcel-map.js");
  assert.match(js, /tile\.openstreetmap\.org/);
  assert.match(js, /keepBuffer: 0/);
  assert.match(js, /detectRetina: false/);
  assert.match(js, /OpenStreetMap<\/a> contributors/);
  assert.doesNotMatch(js, /no-referrer|referrerPolicy\s*=\s*"no-referrer"/);
  assert.doesNotMatch(js, /customerName|customerEmail|postcode|addressLine|shippingAddress|billingAddress/i);
});

test("the map library is not loaded by the page HTML, only on request", () => {
  for (const page of ["track-order.html", "account.html"]) {
    const html = read(page);
    assert.doesNotMatch(html, /<script[^>]*leaflet/i, `${page} must not load Leaflet directly`);
    assert.match(html, /<script src="parcel-map\.js/, `${page} includes the map helper`);
  }
});

test("both tracking scripts offer the map only when the courier feed is live, and load it only when opened", () => {
  for (const file of ["track-order.js", "account-dashboard.js"]) {
    const js = read(file);
    assert.match(js, /p\.status === "out_for_delivery" && p\.liveMap === true/, `${file} needs the server's liveMap flag`);
    assert.match(js, /data-map-parcel/, `${file} has the open button`);
    assert.doesNotMatch(js, /RabboraParcelMap\.load\(\)\s*;/, `${file} does not load the map on page load`);
  }
});

test("the track-order page reads the position from the guest endpoint and sends no address data", () => {
  const js = read("track-order.js");
  assert.match(js, /\/track-order\/location/);
  assert.doesNotMatch(js, /shippingAddress|postcode|addressLine/i);
});

test("the privacy policy discloses the map providers and what they receive", () => {
  const html = read("privacy-policy.html");
  assert.match(html, /Live delivery map/);
  assert.match(html, /Leaflet/);
  assert.match(html, /OpenStreetMap/);
  assert.match(html, /cdnjs/);
  assert.match(html, /IP address/);
  assert.match(html, /do not receive your name, address, order details or account information/);
  assert.match(html, /cdnjs \(Cloudflare, Inc\.\) and the OpenStreetMap Foundation/);
});

// ---------------------------------------------------------------
// Database tests
// ---------------------------------------------------------------

const stamp = Date.now().toString(36);
let counter = 0;
const createdOrders = [];

function nextEmail(label) {
  counter += 1;
  return `loc-${label}-${stamp}-${counter}@example.test`;
}

function nextOrderNumber() {
  counter += 1;
  return `RB990101-${String(Date.now()).slice(-6)}${counter}`.slice(0, 30);
}

async function makeOrder({ email, status = "confirmed" }) {
  const r = await db.query(
    `INSERT INTO orders (order_number, currency, subtotal, shipping, discount, total,
                         customer_email, customer_name, shipping_address, billing_address, status)
     VALUES ($1, 'GBP', 10, 0, 0, 10, $2, 'Test Customer', '{}'::jsonb, '{}'::jsonb, $3)
     RETURNING id, order_number`,
    [nextOrderNumber(), email, status]
  );
  createdOrders.push(r.rows[0].id);
  return { id: Number(r.rows[0].id), orderNumber: r.rows[0].order_number, email };
}

async function makeParcel(orderId, parcelNumber, status) {
  const r = await db.query(
    `INSERT INTO order_shipments (order_id, parcel_number, courier_code, tracking_status)
     VALUES ($1, $2, 'royal_mail', $3)
     RETURNING id`,
    [orderId, parcelNumber, status]
  );
  return Number(r.rows[0].id);
}

// Test fixture only: the application has no code that writes positions.
async function insertPosition(parcelId, orderId, latitude, longitude, recordedAtIso) {
  await db.query(
    `INSERT INTO order_parcel_locations (shipment_id, order_id, latitude, longitude, recorded_at, source)
     VALUES ($1, $2, $3, $4, $5, 'courier_api')`,
    [parcelId, orderId, latitude, longitude, recordedAtIso]
  );
}

const adminUser = { id: -1, role: "admin" };
const realAgo = (m) => new Date(Date.now() - m * 60 * 1000).toISOString();

async function expectAppError(promise, status, code) {
  await assert.rejects(promise, (err) => err.status === status && err.code === code, `expected ${status} ${code}`);
}

before(async () => {
  if (!REAL_DB) return;
  // Earlier migrations must be present first, then this one (all idempotent).
  for (const f of [
    "order_tracking.sql",
    "order_tracking_statuses_and_notifications.sql",
    "order_tracking_email_retries_and_courier.sql",
    "order_tracking_parcel_locations.sql",
  ]) {
    await db.query(read(path.join("backend", "database", f)));
  }
});

after(async () => {
  if (REAL_DB) {
    for (const orderId of createdOrders) {
      await db.query("DELETE FROM order_parcel_locations WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_tracking_events WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_shipments WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM orders WHERE id = $1", [orderId]);
    }
  }
  await db.pool.end();
});

realTest("the table refuses any source other than courier_api", async () => {
  const email = nextEmail("source");
  const order = await makeOrder({ email });
  const parcelId = await makeParcel(order.id, 1, "out_for_delivery");
  await assert.rejects(
    db.query(
      `INSERT INTO order_parcel_locations (shipment_id, order_id, latitude, longitude, recorded_at, source)
       VALUES ($1, $2, 51.5, -0.1, $3, 'manual')`,
      [parcelId, order.id, realAgo(1)]
    ),
    /check constraint|order_parcel_locations_source_check/i
  );
});

realTest("a position row can only belong to the parcel of its own order", async () => {
  const first = await makeOrder({ email: nextEmail("fkA") });
  const second = await makeOrder({ email: nextEmail("fkB") });
  const parcelOfFirst = await makeParcel(first.id, 1, "out_for_delivery");
  await assert.rejects(insertPosition(parcelOfFirst, second.id, 51.5, -0.1, realAgo(1)));
});

realTest("a position is shown only while the parcel is out for delivery", async () => {
  const email = nextEmail("see");
  const order = await makeOrder({ email });
  const parcelId = await makeParcel(order.id, 1, "out_for_delivery");
  await insertPosition(parcelId, order.id, 51.5074, -0.1278, realAgo(3));

  const answer = await location.forGuest(order.orderNumber, email, 1);
  assert.equal(answer.available, true);
  assert.deepEqual(Object.keys(answer).sort(), ["available", "message", "position", "reason"]);
  assert.deepEqual(Object.keys(answer.position).sort(), ["accuracyM", "latitude", "longitude", "recordedAt"]);
  assert.equal(answer.position.latitude, 51.5074);
  assert.equal(answer.position.longitude, -0.1278);
});

realTest("the latest recorded position is the one shown, whatever order the rows were saved in", async () => {
  const email = nextEmail("latest");
  const order = await makeOrder({ email });
  const parcelId = await makeParcel(order.id, 1, "out_for_delivery");
  await insertPosition(parcelId, order.id, 51.6, -0.3, realAgo(2));
  await insertPosition(parcelId, order.id, 51.4, -0.2, realAgo(30));
  await insertPosition(parcelId, order.id, 51.1, -0.9, realAgo(60));

  const answer = await location.forGuest(order.orderNumber, email, 1);
  assert.equal(answer.position.latitude, 51.6);
});

realTest("a parcel that is not out for delivery never shows a position, even if one exists", async () => {
  const email = nextEmail("dispatched");
  const order = await makeOrder({ email });
  const parcelId = await makeParcel(order.id, 1, "dispatched");
  await insertPosition(parcelId, order.id, 51.5, -0.1, realAgo(5));

  const answer = await location.forGuest(order.orderNumber, email, 1);
  assert.equal(answer.available, false);
  assert.equal(answer.reason, "not_out_for_delivery");
  assert.equal(answer.position, null);
});

realTest("a delivered parcel shows no position once it is delivered", async () => {
  const email = nextEmail("delivered");
  const order = await makeOrder({ email });
  const parcelId = await makeParcel(order.id, 1, "out_for_delivery");
  await insertPosition(parcelId, order.id, 51.5, -0.1, realAgo(5));
  await db.query("UPDATE order_shipments SET tracking_status = 'delivered' WHERE id = $1", [parcelId]);

  const answer = await location.forGuest(order.orderNumber, email, 1);
  assert.equal(answer.available, false);
  assert.equal(answer.position, null);
});

realTest("a parcel with no position gives a clear reason", async () => {
  const email = nextEmail("nopos");
  const order = await makeOrder({ email });
  await makeParcel(order.id, 1, "out_for_delivery");
  const answer = await location.forGuest(order.orderNumber, email, 1);
  assert.equal(answer.available, false);
  assert.equal(answer.reason, "no_position");
  assert.match(answer.message, /not available/);
});

realTest("a position older than 12 hours is reported as stale, not shown", async () => {
  const email = nextEmail("stale");
  const order = await makeOrder({ email });
  const parcelId = await makeParcel(order.id, 1, "out_for_delivery");
  await insertPosition(parcelId, order.id, 51.5, -0.1, new Date(Date.now() - 13 * HOUR).toISOString());
  const answer = await location.forGuest(order.orderNumber, email, 1);
  assert.equal(answer.available, false);
  assert.equal(answer.reason, "stale");
});

realTest("a wrong email, a wrong order number or a parcel not in the order gives the same 404", async () => {
  const email = nextEmail("same404");
  const order = await makeOrder({ email });
  await makeParcel(order.id, 1, "out_for_delivery");
  await expectAppError(location.forGuest(order.orderNumber, "someone-else@example.test", 1), 404, "TRACKING_NOT_FOUND");
  await expectAppError(location.forGuest("RB000000-1", email, 1), 404, "TRACKING_NOT_FOUND");
  await expectAppError(location.forGuest(order.orderNumber, email, 9), 404, "TRACKING_NOT_FOUND");
});

realTest("a signed-in customer sees only their own order; an admin sees any order", async () => {
  const email = nextEmail("owner");
  const order = await makeOrder({ email });
  const parcelId = await makeParcel(order.id, 1, "out_for_delivery");
  await insertPosition(parcelId, order.id, 51.5, -0.1, realAgo(5));

  await expectAppError(location.forOwner({ id: -2, role: "customer" }, order.id, 1), 404, "TRACKING_NOT_FOUND");
  const asAdmin = await location.forOwner(adminUser, order.id, 1);
  assert.equal(asAdmin.available, true);
});

realTest("the guest route returns the same answer as the service, with no personal data", async () => {
  const email = nextEmail("route");
  const order = await makeOrder({ email });
  const parcelId = await makeParcel(order.id, 1, "out_for_delivery");
  await insertPosition(parcelId, order.id, 51.5, -0.1, realAgo(5));

  trackingRouter.limiters.ip.reset();
  trackingRouter.limiters.orderNumber.reset();
  await withServer(async (url) => {
    const res = await postJson(url, { orderNumber: order.orderNumber, email, parcelNumber: 1 });
    assert.equal(res.status, 200);
    assert.equal(res.json.success, true);
    assert.equal(res.json.available, true);
    const text = JSON.stringify(res.json);
    assert.doesNotMatch(text, /Test Customer|@example\.test|shipping|billing|postcode|orderId|"id"/i);
  });
});