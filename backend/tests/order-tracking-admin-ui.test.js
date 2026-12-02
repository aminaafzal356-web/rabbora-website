// Rabbora Living — order shipments admin screen (Part 2) checks.
// No database and no browser needed. These check that the screen and the
// Part 1 API agree: the same statuses, the same endpoints, the same
// protections. The full browser test is run separately (not part of npm test).

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

// The admin router loads the session settings, which need a secret. This is a
// test-only placeholder (same as the other test files); nothing is connected.
if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const service = require("../services/orderTrackingService");
const adminRouter = require("../routes/admin");

const script = read("admin/js/order-tracking.js");
const css = read("admin/css/order-tracking.css");
const ordersHtml = read("admin/orders.html");
const ordersJs = read("admin/js/orders.js");

test("the shipments screen files exist and are loaded by the orders page", () => {
  assert.ok(fs.existsSync(path.join(ROOT, "admin/js/order-tracking.js")));
  assert.ok(fs.existsSync(path.join(ROOT, "admin/css/order-tracking.css")));
  assert.ok(ordersHtml.includes('href="css/order-tracking.css'), "stylesheet linked");
  assert.ok(ordersHtml.includes('src="js/order-tracking.js'), "script loaded");
  assert.ok(ordersHtml.includes('id="shipmentPanel"'), "panel present on the orders page");
});

test("the orders list and order details both have a Manage shipments button", () => {
  const buttons = ordersJs.match(/data-manage-shipments=/g) || [];
  assert.equal(buttons.length, 2, "one in the list row, one in the order details");
});

test("the screen lists exactly the nine parcel statuses the backend stores", () => {
  const codes = [...script.matchAll(/\{ code: "([a-z_]+)"/g)].map((m) => m[1]);
  assert.deepEqual(codes, service.PARCEL_STATUSES);
});

test("the screen uses only the Part 1 endpoints", () => {
  const used = [
    "/admin/couriers",
    "/admin/orders/",
    "/tracking",
    "/parcels",
    "/status",
    "/events",
  ];
  for (const piece of used) assert.ok(script.includes(piece), `screen uses ${piece}`);
  // Delete is not offered: the backend has no delete route for parcels.
  assert.doesNotMatch(script, /method: "DELETE"/);
  assert.doesNotMatch(script, /\/delete/);
});

test("the Part 1 routes the screen calls exist behind requireAdmin", () => {
  const routes = adminRouter.stack
    .filter((layer) => layer.route)
    .map((layer) => `${Object.keys(layer.route.methods)[0].toUpperCase()} ${layer.route.path}`);
  for (const r of [
    "GET /couriers",
    "GET /orders/:orderId/tracking",
    "POST /orders/:orderId/parcels",
    "PATCH /orders/:orderId/parcels/:parcelId",
    "POST /orders/:orderId/parcels/:parcelId/status",
    "POST /orders/:orderId/parcels/:parcelId/events",
  ]) {
    assert.ok(routes.includes(r), `missing route ${r}`);
  }
  assert.equal(adminRouter.stack[0].handle.name, "requireAdmin");
});

test("the screen does not offer a dispatch date input (the backend sets it itself)", () => {
  assert.doesNotMatch(script, /name="dispatchedAt"/);
});

test("user-entered text is escaped where it is written into HTML", () => {
  // Spot checks on the fields an admin or customer can type into. The
  // browser test also checks that HTML typed into a note shows as plain text.
  assert.ok(script.includes("esc(e.description)"));
  assert.ok(script.includes("esc(p.trackingNumber)"));
  assert.ok(script.includes("esc(p.courier.name)"));
  assert.ok(script.includes("esc(p.deliveryNotes)"));
  assert.ok(script.includes("esc(e.location)"));
});

test("the tracking link opens in a new tab and is only used when it is https", () => {
  assert.ok(script.includes('target="_blank" rel="noopener noreferrer"'));
  assert.ok(script.includes("isHttpsLink(p.trackingUrl)"));
});

test("the hidden 'courier name' field and the flash message stay hidden", () => {
  assert.ok(css.includes(".ot-other[hidden]"), "hidden override for the courier name field");
  assert.ok(css.includes(".ot-flash[hidden]"), "hidden override for the message");
});

test("the refresh event sent by the screen is the one the orders page listens for", () => {
  assert.ok(script.includes('"rabbora:order-tracking-changed"'));
  assert.ok(ordersJs.includes('"rabbora:order-tracking-changed"'));
});

test("the screen keeps the customer-facing shop and checkout untouched", () => {
  for (const file of ["checkout.html", "cart.js", "checkout.js", "cart-data.js"]) {
    assert.doesNotMatch(read(file), /order-tracking|rabbora:order-tracking/, `${file} must not use the tracking screen`);
  }
});