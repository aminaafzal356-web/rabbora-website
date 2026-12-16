// Rabbora Living — Phase 2 browser check (customer and staff screens, end to end).
//
// NOT part of the normal test run (it needs two servers). Run it by hand:
//   1. Start the API on the TEST database (see the test command in the project notes):
//        cd backend && DB_NAME=rabbora_test ... node server.js          (port 5000)
//   2. Serve the website from the repository root on port 5500:
//        python3 -m http.server 5500 --bind 127.0.0.1                    (from the project root)
//   3. node tests/browser/phase2-browser-check.js
//
// It refuses to run unless DB_NAME is rabbora_test. It creates its own users,
// order and parcels with random passwords (never printed), and deletes them at
// the end. No email or SMS is sent, and no courier is contacted.

const crypto = require("crypto");
const bcrypt = require("bcrypt");
const { chromium } = require("playwright");

if (process.env.DB_NAME !== "rabbora_test") {
  console.error("Refusing to run: set DB_NAME=rabbora_test (the local test database) first.");
  process.exit(2);
}

const db = require("../../config/db");
const proofs = require("../../services/proofOfDeliveryService");
const analytics = require("../../services/deliveryAnalyticsService");

const SITE = process.env.SITE_URL || "http://localhost:5500";
const API = process.env.API_URL || "http://localhost:5000";
// A real 1x1 PNG, used only as a test image.
const PNG_1X1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==", "base64");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: !!ok });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail && !ok ? "  — " + detail : ""}`);
}

const stamp = Date.now().toString(36);
const created = { users: [], orders: [] };
const secrets = {};

function ymd(offset) {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return d.toISOString().slice(0, 10);
}

async function makeUser(label, role) {
  const password = crypto.randomBytes(12).toString("base64url");
  secrets[label] = password;
  const email = `browser-${label}-${stamp}@example.test`;
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role, is_active)
     VALUES ('Browser', $1, $2, '+447700900123', $3, $4, TRUE) RETURNING id`,
    [label, email, bcrypt.hashSync(password, 10), role]
  );
  created.users.push(Number(r.rows[0].id));
  return { id: Number(r.rows[0].id), email, password, role };
}

async function login(browser, user, viewport) {
  const context = await browser.newContext({ viewport: viewport || { width: 1280, height: 900 } });
  const res = await context.request.post(`${API}/api/auth/login`, {
    data: { email: user.email, password: user.password },
    headers: { Origin: SITE },
  });
  if (!res.ok()) throw new Error(`login failed for ${user.role} (${res.status()})`);
  return context;
}

async function main() {
  const browser = await chromium.launch();
  const customer = await makeUser("customer", "customer");
  const other = await makeUser("other", "customer");
  const staff = await makeUser("staff", "admin");

  const o = await db.query(
    `INSERT INTO orders (order_number, currency, subtotal, shipping, discount, total,
                         customer_email, customer_name, shipping_address, billing_address, status, user_id)
     VALUES ($1, 'GBP', 10, 0, 0, 10, $2, 'Browser Customer', '{}'::jsonb, '{}'::jsonb, 'delivered', $3)
     RETURNING id, order_number`,
    [`BR${String(Date.now()).slice(-7)}`, customer.email, customer.id]
  );
  const orderId = Number(o.rows[0].id);
  const orderNumber = o.rows[0].order_number;
  created.orders.push(orderId);
  await db.query(
    `INSERT INTO order_shipments (order_id, parcel_number, courier_code, tracking_status, estimated_delivery_date, delivered_at)
     VALUES ($1, 1, 'royal_mail', 'delivered', CURRENT_DATE, CURRENT_TIMESTAMP)`,
    [orderId]
  );
  await db.query(
    `INSERT INTO order_shipments (order_id, parcel_number, courier_code, tracking_status, estimated_delivery_date)
     VALUES ($1, 2, 'royal_mail', 'out_for_delivery', CURRENT_DATE + 3)`,
    [orderId]
  );
  await proofs.uploadProof(orderId, 1, "photo", `data:image/png;base64,${PNG_1X1.toString("base64")}`, staff);

  const consoleProblems = [];
  const trackPage = (page, label) => {
    page.on("pageerror", (err) => consoleProblems.push(`${label}: ${err.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error" && !/Failed to load resource|net::ERR|fonts\.g/.test(msg.text())) {
        consoleProblems.push(`${label}: ${msg.text()}`);
      }
    });
  };

  // ---------- customer ----------
  const cctx = await login(browser, customer);
  const cpage = await cctx.newPage();
  trackPage(cpage, "customer page");
  await cpage.goto(`${SITE}/order-requests.html?order=${orderId}`);
  await cpage.waitForSelector("#reqParcels .req-item", { timeout: 20000 });
  check("customer: both parcels of one order are listed", (await cpage.locator("#reqParcels .req-item").count()) === 2);

  await cpage.waitForSelector("#reqProofs img", { timeout: 20000 }).catch(() => {});
  const imgOk = await cpage.evaluate(() => {
    const img = document.querySelector("#reqProofs img");
    return !!img && img.complete && img.naturalWidth > 0;
  });
  check("customer: the delivery photo is shown from the private API", imgOk);

  // The delivered order's instructions are locked, and the page says so.
  check("customer: instructions are locked once the order is delivered",
    (await cpage.isDisabled("#reqInstructions")) && /dispatched/i.test(await cpage.textContent("#reqPrefNote")));

  // A second order that has not been dispatched: instructions can be saved.
  const o2 = await db.query(
    `INSERT INTO orders (order_number, currency, subtotal, shipping, discount, total,
                         customer_email, customer_name, shipping_address, billing_address, status, user_id)
     VALUES ($1, 'GBP', 10, 0, 0, 10, $2, 'Browser Customer', '{}'::jsonb, '{}'::jsonb, 'confirmed', $3)
     RETURNING id`,
    [`BS${String(Date.now()).slice(-7)}`, customer.email, customer.id]
  );
  const order2Id = Number(o2.rows[0].id);
  created.orders.push(order2Id);
  await cpage.goto(`${SITE}/order-requests.html?order=${order2Id}`);
  await cpage.waitForFunction(() => !document.getElementById("reqInstructions").disabled, null, { timeout: 20000 });
  await cpage.fill("#reqInstructions", "Ring the bell twice, please.");
  await cpage.fill("#reqSafePlace", "Back porch");
  await cpage.click("#reqPrefSave");
  await cpage.waitForFunction(() => /saved/i.test(document.getElementById("reqFlash").textContent || ""), null, { timeout: 15000 }).catch(() => {});
  check("customer: delivery instructions save on an order not yet dispatched", /saved/i.test(await cpage.textContent("#reqFlash")));
  await cpage.goto(`${SITE}/order-requests.html?order=${orderId}`);
  await cpage.waitForSelector("#reqParcels .req-item", { timeout: 20000 });

  await cpage.selectOption("#reqRescheduleParcel", "2");
  await cpage.fill("#reqRescheduleDate", ymd(2));
  await cpage.click("#reqRescheduleSave");
  await cpage.waitForSelector("#reqRescheduleList :text('Waiting for us')", { timeout: 15000 }).catch(() => {});
  check("customer: a date change request is sent for parcel 2", (await cpage.textContent("#reqRescheduleList")).includes("Waiting for us"));

  await cpage.selectOption("#reqIssueCategory", "damaged");
  await cpage.fill("#reqIssueDescription", "The box was crushed on arrival.");
  await cpage.click("#reqIssueSave");
  await cpage.waitForSelector("#reqIssueList :text('Damaged item')", { timeout: 15000 }).catch(() => {});
  check("customer: an issue report is sent and listed", (await cpage.textContent("#reqIssueList")).includes("Damaged item"));

  await cpage.fill("#reqReturnReason", "The colour is not what I expected.");
  await cpage.click("#reqReturnSave");
  await cpage.waitForSelector("#reqReturnList :text('Return for a refund')", { timeout: 15000 }).catch(() => {});
  check("customer: a return request is sent and listed", (await cpage.textContent("#reqReturnList")).includes("Return for a refund"));

  const body = await cpage.textContent("body");
  check("customer: the page does not show the customer's email address", !body.includes(customer.email));

  // Mobile width: no horizontal scroll.
  const mctx = await login(browser, customer, { width: 390, height: 844 });
  const mpage = await mctx.newPage();
  await mpage.goto(`${SITE}/order-requests.html?order=${orderId}`);
  await mpage.waitForSelector("#reqParcels .req-item", { timeout: 20000 });
  const overflow = await mpage.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check("customer: no horizontal scroll at phone width", overflow <= 0, `overflow ${overflow}px`);
  await mctx.close();

  // Another customer must not see the order.
  const octx = await login(browser, other);
  const opage = await octx.newPage();
  await opage.goto(`${SITE}/order-requests.html?order=${orderId}`);
  await opage.waitForFunction(() => /couldn't find|log in again|Not available/i.test(document.getElementById("reqSub").textContent + document.getElementById("reqParcels").textContent), null, { timeout: 20000 }).catch(() => {});
  const otherText = await opage.textContent("#reqParcels");
  check("customer: another customer cannot see this order's parcels", !otherText.includes("Parcel 1"));
  await octx.close();

  // ---------- staff ----------
  const sctx = await login(browser, staff);
  const spage = await sctx.newPage();
  trackPage(spage, "staff page");
  await spage.goto(`${SITE}/admin/delivery-requests.html`);
  await spage.waitForSelector("#drRescheduleList .dr-item", { timeout: 20000 });
  // Only this run's request: match the item by its order number.
  const decideBtn = spage.locator(".dr-item", { hasText: orderNumber }).locator('button[value="approve"]').first();
  await decideBtn.click();
  await spage.waitForFunction(() => /Date approved/.test(document.getElementById("adminFlash").textContent || ""), null, { timeout: 15000 }).catch(() => {});
  check("staff: a date change can be approved", /Date approved/.test(await spage.textContent("#adminFlash")));
  const parcel2 = await db.query(
    "SELECT to_char(estimated_delivery_date, 'YYYY-MM-DD') AS d FROM order_shipments WHERE order_id = $1 AND parcel_number = 2",
    [orderId]
  );
  check("staff: approval moves parcel 2's estimated date to the requested day", parcel2.rows[0].d === ymd(2), `got ${parcel2.rows[0].d}`);

  await spage.click("#drTab-issues");
  await spage.waitForSelector("#drIssueList .dr-item", { timeout: 15000 });
  const issueItem = spage.locator("#drIssueList .dr-item", { hasText: orderNumber }).first();
  await issueItem.locator('select[name="status"]').selectOption("in_review");
  await issueItem.locator('textarea[name="adminResolution"]').fill("We are looking into this.");
  await issueItem.locator('button[type="submit"]').click();
  await spage.waitForFunction(() => /Issue saved/.test(document.getElementById("adminFlash").textContent || ""), null, { timeout: 15000 }).catch(() => {});
  check("staff: an issue can be moved to review with a reply", /Issue saved/.test(await spage.textContent("#adminFlash")));

  await spage.click("#drTab-order");
  await spage.fill("#drOrderId", String(orderId));
  await spage.click("#drOrderForm button[type=submit]");
  await spage.waitForSelector("#drOrderBody .dr-proof img", { timeout: 20000 }).catch(() => {});
  check("staff: the order view shows the delivery photo", (await spage.locator("#drOrderBody .dr-proof img").count()) >= 1);
  await spage.fill("#drOrderId", String(order2Id));
  await spage.click("#drOrderForm button[type=submit]");
  await spage.waitForSelector("#drOrderBody .dr-facts", { timeout: 20000 }).catch(() => {});
  check("staff: the order view shows the customer's instructions", (await spage.textContent("#drOrderBody")).includes("Ring the bell twice"));
  const staffBody = await spage.textContent("body");
  check("staff: the page does not show the customer's email address", !staffBody.includes(customer.email));

  // Analytics: the page's figure must equal the database figure for the same range.
  const apage = await sctx.newPage();
  trackPage(apage, "analytics page");
  await apage.goto(`${SITE}/admin/delivery-analytics.html`);
  await apage.waitForSelector("#daTotals .dr-kpi", { timeout: 20000 });
  const shown = await apage.textContent("#daTotals");
  const report = await analytics.report({});
  check("staff: analytics parcel count matches the database", shown.includes("Parcels") && shown.includes(String(report.totals.parcels)),
    `page ${shown.slice(0, 80)} vs db ${report.totals.parcels}`);
  check("staff: analytics shows no NaN", !/NaN/.test(await apage.textContent("body")));

  // ---------- results ----------
  check("no page errors on the customer, staff or analytics screens", consoleProblems.length === 0, consoleProblems.join(" | "));

  await browser.close();
}

async function cleanup() {
  for (const orderId of created.orders) {
    await db.query("DELETE FROM order_proofs WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM order_returns WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM order_issues WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM delivery_reschedule_requests WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM order_delivery_preferences WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM order_shipments WHERE order_id = $1", [orderId]);
    await db.query("DELETE FROM orders WHERE id = $1", [orderId]);
  }
  for (const id of created.users) await db.query("DELETE FROM users WHERE id = $1", [id]);
}

main()
  .catch((err) => {
    console.error("Browser check stopped:", err.message);
    results.push({ name: "run", ok: false });
  })
  .finally(async () => {
    await cleanup().catch((e) => console.error("Cleanup problem:", e.message));
    await db.pool.end();
    const failed = results.filter((r) => !r.ok).length;
    console.log(`\n${results.length - failed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
  });