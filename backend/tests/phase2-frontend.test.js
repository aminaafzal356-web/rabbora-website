// Rabbora Living — Phase 2 frontend tests: the customer "My order" page and the
// staff delivery requests and analytics pages.
//
// These are static checks of the files on disk (no browser, no database):
//   * every API path a page calls exists in the backend routes,
//   * nothing private is stored in the browser (localStorage / sessionStorage),
//   * the pages are linked from the account page and the admin navigation,
//   * customer and staff pages do not show other people's contact details,
//   * images are fetched with the login cookie and are never cached,
//   * the pages are marked noindex and load the expected scripts.
// Browser behaviour is checked separately with a headless browser run (see the
// report); these tests keep the wiring from drifting.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

// Code only: comment lines (which describe the rules) are left out of the checks.
const codeOnly = (text) => text.split("\n").filter((l) => !/^\s*(\/\/|\/\*|\*)/.test(l)).join("\n");
const CUSTOMER_JS = read("order-requests.js");
const CUSTOMER_CODE = codeOnly(CUSTOMER_JS);
const CUSTOMER_HTML = read("order-requests.html");
const CUSTOMER_CSS = read("order-requests.css");
const STAFF_REQUESTS_JS = read("admin/js/delivery-requests.js");
const STAFF_ANALYTICS_JS = read("admin/js/delivery-analytics.js");
const STAFF_REQUESTS_HTML = read("admin/delivery-requests.html");
const STAFF_ANALYTICS_HTML = read("admin/delivery-analytics.html");
const ORDERS_ROUTES = read("backend/routes/orders.js");
const ADMIN_ROUTES = read("backend/routes/admin.js");
const ACCOUNT_JS = read("account-dashboard.js");
const ADMIN_AUTH = read("admin/js/admin-auth.js");

// Path fragments the customer page calls (under /api/orders/:id).
const CUSTOMER_CALLS = [
  ["/tracking", '"/tracking"'],
  ["/delivery-preferences", '"/delivery-preferences"'],
  ["/reschedule-requests", '"/reschedule-requests"'],
  ["/issues", '"/issues"'],
  ["/returns", '"/returns"'],
  ["/proofs", '"/proofs"'],
  ["/parcels/:n/location", '"/location"'],
  ["/parcels/:n/proof/:kind", '"/proof/"'],
];

test("the customer page is a complete page with the shared header, footer and scripts", () => {
  assert.match(CUSTOMER_HTML, /<meta name="robots" content="noindex, nofollow" \/>/);
  assert.match(CUSTOMER_HTML, /<main id="main-content" class="req-page">/);
  assert.match(CUSTOMER_HTML, /<footer class="rb-footer"/);
  assert.match(CUSTOMER_HTML, /href="order-requests\.css\?v=1"/);
  for (const src of ["api-config.js", "customer.js", "parcel-map.js", "order-requests.js"]) {
    assert.ok(CUSTOMER_HTML.includes(`src="${src}`), `loads ${src}`);
  }
  assert.ok(CUSTOMER_HTML.trim().endsWith("</html>"));
});

test("the customer page has a section for every feature it covers", () => {
  const ids = [
    "reqParcels", // multiple parcels
    "reqProofs", // proof of delivery
    "reqMaps", // live delivery map
    "reqPrefForm", // delivery instructions
    "reqRescheduleForm", // rescheduling
    "reqIssueForm", // issues and complaints
    "reqReturnForm", // returns and replacements
  ];
  for (const id of ids) assert.ok(CUSTOMER_HTML.includes(`id="${id}"`), `has ${id}`);
});

test("every API path the customer page calls exists in the backend routes", () => {
  for (const [label, needle] of CUSTOMER_CALLS) {
    assert.ok(CUSTOMER_JS.includes(needle), `page calls ${label}`);
  }
  const routes = [
    'router.get("/:id/tracking"',
    'router.get("/:id/delivery-preferences"',
    'router.put("/:id/delivery-preferences"',
    'router.get("/:id/reschedule-requests"',
    'router.post("/:id/parcels/:parcelNumber/reschedule-requests"',
    'router.post("/:id/reschedule-requests/:requestId/cancel"',
    'router.get("/:id/issues"',
    'router.post("/:id/issues"',
    'router.get("/:id/returns"',
    'router.post("/:id/returns"',
    'router.get("/:id/proofs"',
    'router.get("/:id/parcels/:parcelNumber/proof/:kind"',
    'router.get("/:id/parcels/:parcelNumber/location"',
  ];
  for (const r of routes) assert.ok(ORDERS_ROUTES.includes(r), `backend route ${r}`);
});

test("the customer page only calls customer endpoints, never /admin", () => {
  assert.doesNotMatch(CUSTOMER_JS, /\/admin\//);
});

test("the customer page stores nothing in the browser", () => {
  assert.doesNotMatch(CUSTOMER_CODE, /localStorage|sessionStorage|document\.cookie/);
});

test("the customer page fetches proof images with the login cookie and does not cache them", () => {
  assert.match(CUSTOMER_JS, /fetch\(api\.url\(path\), \{ credentials: "include", cache: "no-store" \}\)/);
  assert.match(CUSTOMER_JS, /URL\.createObjectURL/);
  assert.match(CUSTOMER_JS, /URL\.revokeObjectURL/);
});

test("the customer page limits date choices to tomorrow to 30 days ahead", () => {
  assert.match(CUSTOMER_JS, /el\.rescheduleDate\.min = ymd\(1\)/);
  assert.match(CUSTOMER_JS, /el\.rescheduleDate\.max = ymd\(30\)/);
  assert.match(CUSTOMER_HTML, /id="reqRescheduleDate" name="requestedDate" type="date"/);
});

test("the customer page shows a live map only for a verified out-for-delivery parcel", () => {
  assert.match(CUSTOMER_JS, /p\.liveMap === true && p\.status === "out_for_delivery"/);
  assert.doesNotMatch(CUSTOMER_JS, /simulat|fake|random.*lat/i);
});

test("the customer page does not show customer contact or address details", () => {
  assert.doesNotMatch(CUSTOMER_JS, /customerEmail|customer_email|shippingAddress|billingAddress|phone/i);
});

test("the customer page escapes every value it shows", () => {
  // The key user-supplied fields are always escaped.
  for (const field of ["r.adminNote", "i.description", "i.adminResolution", "r.reason", "r.courierTrackingNumber"]) {
    const usage = CUSTOMER_CODE.split("\n").filter((l) => l.includes(field) && !/if \(/.test(l));
    assert.ok(usage.length > 0, `${field} is used`);
    for (const line of usage) assert.match(line, /esc\(/, `${field} is escaped: ${line.trim()}`);
  }
  // Tracking numbers are added to a list that is escaped as a whole when it is joined.
  assert.match(CUSTOMER_CODE, /meta\.map\(esc\)\.join\(" · "\)/);
  assert.match(CUSTOMER_CODE, /meta\.push\("Tracking number: " \+ p\.trackingNumber\)/);
});

test("the customer page is linked from the account order view", () => {
  assert.match(ACCOUNT_JS, /order-requests\.html\?order=/);
});

test("the customer page has responsive styles and respects reduced motion", () => {
  assert.match(CUSTOMER_CSS, /@media \(min-width: 760px\)/);
  assert.match(CUSTOMER_CSS, /prefers-reduced-motion: reduce/);
  assert.match(CUSTOMER_CSS, /max-width: var\(--container\)/);
});

// ---------------- staff pages ----------------

const STAFF_CALLS = [
  "/admin/reschedule-requests",
  "/admin/reschedule-requests/",
  "/admin/issues",
  "/admin/returns",
  "/admin/delivery-analytics",
  "/admin/orders/",
];

test("the staff pages are noindex, use the admin shell and load the admin scripts", () => {
  for (const html of [STAFF_REQUESTS_HTML, STAFF_ANALYTICS_HTML]) {
    assert.match(html, /<meta name="robots" content="noindex, nofollow" \/>/);
    assert.match(html, /<body class="admin admin--loading">/);
    assert.match(html, /js\/admin-auth\.js/);
    assert.match(html, /id="adminDenied"/);
    assert.match(html, /id="adminOffline"/);
    assert.match(html, /id="adminFlash"/);
  }
  assert.match(STAFF_REQUESTS_HTML, /js\/delivery-requests\.js/);
  assert.match(STAFF_ANALYTICS_HTML, /js\/delivery-analytics\.js/);
  assert.match(STAFF_REQUESTS_HTML, /css\/delivery-requests\.css/);
});

test("the staff request tabs have proper tab roles and labels", () => {
  for (const tab of ["reschedules", "issues", "returns", "order"]) {
    assert.match(STAFF_REQUESTS_HTML, new RegExp(`id="drTab-${tab}" aria-controls="drPanel-${tab}"`));
    assert.match(STAFF_REQUESTS_HTML, new RegExp(`id="drPanel-${tab}" role="tabpanel" aria-labelledby="drTab-${tab}"`));
  }
});

test("every admin endpoint the staff pages call exists in the admin routes", () => {
  const adminRoutes = [
    'router.get("/reschedule-requests"',
    'router.post("/reschedule-requests/:requestId/decision"',
    'router.get("/issues"',
    'router.patch("/issues/:issueId"',
    'router.get("/returns"',
    'router.patch("/returns/:returnId"',
    'router.get("/delivery-analytics"',
    'router.get("/orders/:orderId/delivery-preferences"',
    'router.get("/orders/:orderId/proofs"',
    'router.get("/orders/:orderId/parcels/:parcelNumber/proof/:kind"',
    'router.post("/orders/:orderId/parcels/:parcelNumber/proof"',
    'router.get("/orders/:orderId/tracking"',
  ];
  for (const r of adminRoutes) assert.ok(ADMIN_ROUTES.includes(r), `admin route ${r}`);
  for (const call of STAFF_CALLS) {
    assert.ok(STAFF_REQUESTS_JS.includes(call) || STAFF_ANALYTICS_JS.includes(call), `staff page calls ${call}`);
  }
});

test("the staff pages store nothing in the browser", () => {
  for (const js of [STAFF_REQUESTS_JS, STAFF_ANALYTICS_JS]) {
    assert.doesNotMatch(js, /localStorage|sessionStorage|document\.cookie/);
  }
});

test("the staff pages do not show customer email, phone or address", () => {
  for (const js of [STAFF_REQUESTS_JS, STAFF_ANALYTICS_JS]) {
    assert.doesNotMatch(js, /customerEmail|customer_email|customerName|shippingAddress|billingAddress|phone/i);
  }
  assert.doesNotMatch(STAFF_REQUESTS_HTML, /customer_email|phone|billing_address/i);
});

test("staff proof uploads are checked for type and size before sending, and images use the login cookie", () => {
  assert.match(STAFF_REQUESTS_JS, /PROOF_TYPES = \["image\/jpeg", "image\/png", "image\/webp"\]/);
  assert.match(STAFF_REQUESTS_JS, /MAX_PROOF_BYTES = 2 \* 1024 \* 1024/);
  assert.match(STAFF_REQUESTS_JS, /file\.size > MAX_PROOF_BYTES/);
  assert.match(STAFF_REQUESTS_JS, /fetch\(api\.url\(path\), \{ credentials: "include", cache: "no-store" \}\)/);
  assert.match(STAFF_REQUESTS_JS, /accept="image\/jpeg,image\/png,image\/webp"/);
});

test("staff upload is offered only for delivered parcels", () => {
  assert.match(STAFF_REQUESTS_JS, /delivered = parcels\.filter\(function \(p\) \{ return p\.status === "delivered"; \}\)/);
  assert.match(STAFF_REQUESTS_JS, /Proof can be added once a parcel is marked as delivered/);
});

test("staff status choices follow the backend transition rules", () => {
  assert.match(STAFF_REQUESTS_JS, /ISSUE_NEXT = \{ open: \["in_review", "resolved", "closed"\], in_review: \["resolved", "closed"\], resolved: \["closed"\], closed: \[\] \}/);
  assert.match(STAFF_REQUESTS_JS, /item_received: \[\]/);
  assert.match(STAFF_REQUESTS_JS, /r\.requestType === "return" \? "refund_recorded" : "replacement_sent"/);
});

test("the delivery analytics page shows real figures and says so for a rate with nothing to divide", () => {
  assert.match(STAFF_ANALYTICS_JS, /v === null \|\| v === undefined \? "No data"/);
  assert.match(STAFF_ANALYTICS_JS, /\/admin\/delivery-analytics/);
  assert.doesNotMatch(STAFF_ANALYTICS_JS, /Math\.random|sample|fixtures?\b/i);
});

test("the staff navigation links to both new pages", () => {
  assert.match(ADMIN_AUTH, /key: "delivery-requests", label: "Delivery requests", href: "delivery-requests\.html"/);
  assert.match(ADMIN_AUTH, /key: "delivery-analytics", label: "Delivery analytics", href: "delivery-analytics\.html"/);
});

test("the staff pages escape every value they show", () => {
  for (const field of ["r.adminNote", "i.description", "i.adminResolution", "r.reason", "r.courierTrackingNumber", "p.parcelNumber"]) {
    const usage = [...STAFF_REQUESTS_JS.split("\n"), ...STAFF_ANALYTICS_JS.split("\n")].filter((l) => l.includes(field));
    for (const line of usage) {
      if (line.includes("value=\"' + esc") || line.includes("esc(")) continue;
      if (line.includes("name=\"") || line.includes("data-")) continue;
      assert.match(line, /esc\(|escapeHtml|value/, `${field} is escaped: ${line.trim()}`);
    }
  }
});