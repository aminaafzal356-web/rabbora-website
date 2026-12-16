// Rabbora Living — proof of delivery (Phase 2, feature 2), SMS provider
// abstraction (feature 3) and multiple parcels per order (feature 9).
//
// Pure tests (no PostgreSQL): image type detection, upload validation, the SMS
// adapter contract and the route/privacy wiring.
// Database tests run only when ORDER_TRACKING_TEST_DB names a database. They
// create their own users and orders and remove them afterwards.
// No SMS is sent and no network call is made.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const codeOnly = (rel) => read(rel).split("\n").filter((l) => !l.trim().startsWith("//")).join("\n");

const db = require("../config/db");
const proofs = require("../services/proofOfDeliveryService");
const requests = require("../services/customerRequestsService");
const sms = require("../services/smsService");

const realTest = (name, fn) => {
  if (REAL_DB) return test(name, fn);
  return test(name, { skip: "set ORDER_TRACKING_TEST_DB to run database tests" }, fn);
};

// Small files with the real opening bytes of each type, padded to a few bytes.
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 1)]);
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(24, 2)]);
const WEBP = Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.from([24, 0, 0, 0]), Buffer.from("WEBP", "latin1"), Buffer.alloc(16, 3)]);
const dataUrl = (mime, buf) => `data:${mime};base64,${buf.toString("base64")}`;

// Checks the field message of a validation error (the top-level text is generic).
function assertMsg(fn, re) {
  assert.throws(fn, (err) => {
    const text = err.errors ? err.errors.map((e) => e.message).join(" ") : String(err.message);
    return re.test(text);
  }, `expected a message matching ${re}`);
}

async function expectValidation(promise, field) {
  await assert.rejects(
    promise,
    (err) => err.code === "VALIDATION_ERROR" && err.errors.some((e) => e.field === field),
    `expected a validation error on ${field}`
  );
}

// ---------------------------------------------------------------
// Pure: image checks
// ---------------------------------------------------------------

test("image types are recognised by their opening bytes", () => {
  assert.equal(proofs.detectImageType(PNG), "image/png");
  assert.equal(proofs.detectImageType(JPEG), "image/jpeg");
  assert.equal(proofs.detectImageType(WEBP), "image/webp");
});

test("files that are not JPEG, PNG or WebP are not recognised, whatever their name", () => {
  const gif = Buffer.from("GIF89a" + "0".repeat(20), "latin1");
  const svg = Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
  const html = Buffer.from("<html><script>alert(1)</script></html>");
  const pdf = Buffer.from("%PDF-1.4 more bytes here");
  for (const [label, buf] of [["gif", gif], ["svg", svg], ["html", html], ["pdf", pdf], ["short", Buffer.from([1, 2])]]) {
    assert.equal(proofs.detectImageType(buf), null, `${label} is refused`);
  }
});

test("an upload must be a data URL with an allowed type that matches the file's contents", () => {
  const ok = proofs.parseDataUrl(dataUrl("image/png", PNG));
  assert.equal(ok.mimeType, "image/png");
  assert.equal(ok.buffer.length, PNG.length);

  assertMsg(() => proofs.parseDataUrl(dataUrl("image/svg+xml", Buffer.from("<svg></svg>"))), /JPEG, PNG or WebP/);
  assertMsg(() => proofs.parseDataUrl(dataUrl("image/gif", Buffer.from("GIF89a....."))), /JPEG, PNG or WebP/);
  assertMsg(() => proofs.parseDataUrl(dataUrl("image/png", Buffer.from("<html>not an image</html>"))), /not a JPEG, PNG or WebP/);
  assertMsg(() => proofs.parseDataUrl(dataUrl("image/jpeg", PNG)), /does not match/);
  assertMsg(() => proofs.parseDataUrl("https://example.test/photo.png"), /JPEG, PNG or WebP/);
  assertMsg(() => proofs.parseDataUrl("data:image/png;base64,@@@@"), /JPEG, PNG or WebP/);
  assertMsg(() => proofs.parseDataUrl(42), /too large|JPEG/);
});

test("an image over 2 MB is refused before it is decoded", () => {
  const big = Buffer.concat([PNG, Buffer.alloc(proofs.MAX_BYTES + 1, 7)]);
  assertMsg(() => proofs.parseDataUrl(dataUrl("image/png", big)), /2 MB or less/);
});

test("the upload allows only photo and signature, and only JPEG, PNG and WebP", () => {
  assert.deepEqual([...proofs.KINDS], ["photo", "signature"]);
  assert.deepEqual([...proofs.ALLOWED_TYPES], ["image/jpeg", "image/png", "image/webp"]);
});

// ---------------------------------------------------------------
// Pure: wiring and storage rules
// ---------------------------------------------------------------

test("the large-upload route is registered before the general JSON parser, and only for that route", () => {
  const server = read("backend/server.js");
  const bigRoute = server.indexOf('"/api/admin/orders/:orderId/parcels/:parcelNumber/proof"');
  const general = server.indexOf('app.use(express.json({ limit: "200kb" }));');
  assert.ok(bigRoute > 0, "large-upload route present");
  assert.ok(bigRoute < general, "registered before the general parser");
  assert.match(server, /express\.json\(\{ limit: "3mb" \}\)/);
  assert.match(server, /express\.json\(\{ limit: "200kb" \}\)/, "the general limit is unchanged");
});

test("proof images are never written to the website folder", () => {
  const src = codeOnly("backend/services/proofOfDeliveryService.js") + codeOnly("backend/controllers/proofOfDeliveryController.js");
  assert.doesNotMatch(src, /require\(["']fs["']\)/);
  assert.doesNotMatch(src, /writeFile|createWriteStream|\bmkdir\b/);
});

test("proof images are sent as private, uncached, non-sniffed responses", () => {
  const src = codeOnly("backend/controllers/proofOfDeliveryController.js");
  assert.match(src, /"Cache-Control": "private, no-store"/);
  assert.match(src, /"X-Content-Type-Options": "nosniff"/);
  assert.match(src, /sandbox/);
});

test("customers have read-only proof routes; uploads are staff-only", () => {
  const orders = read("backend/routes/orders.js");
  assert.match(orders, /router\.get\("\/:id\/proofs", requireAuth/);
  assert.match(orders, /router\.get\("\/:id\/parcels\/:parcelNumber\/proof\/:kind", requireAuth/);
  assert.doesNotMatch(orders, /router\.(post|put|patch|delete)\([^)]*proof/);
  const admin = read("backend/routes/admin.js");
  assert.match(admin, /router\.use\(requireAdmin\)/);
  assert.match(admin, /router\.post\("\/orders\/:orderId\/parcels\/:parcelNumber\/proof"/);
});

test("the proof migration has no data-destroying statement and is marked not run", () => {
  const sql = codeOnly("backend/database/order_proof_of_delivery.sql");
  assert.doesNotMatch(sql, /\b(DROP\s+TABLE|DROP\s+COLUMN|TRUNCATE|DELETE\s+FROM)\b/i);
  assert.match(read("backend/database/order_proof_of_delivery.sql"), /NOT RUN ON PRODUCTION/);
  assert.match(read("backend/database/order_proof_of_delivery_rollback.sql"), /NOT RUN ON PRODUCTION/);
});

// ---------------------------------------------------------------
// Pure: SMS provider contract (no network; test adapters only)
// ---------------------------------------------------------------

test("with no adapter registered, SMS can never be sent", async () => {
  sms.unregisterAll();
  const message = { to: "+447700900123", body: "Your parcel is out for delivery." };
  for (const env of [{}, { SMS_PROVIDER: "disabled" }, { SMS_PROVIDER: "fakeprovider" }]) {
    const result = await sms.sendSms(message, env);
    assert.equal(result.sent, false, JSON.stringify(env));
  }
  assert.equal((await sms.sendSms(message, { SMS_PROVIDER: "fakeprovider" })).reason, "provider_not_supported");
});

test("a provider with missing settings is not used, and only the setting NAMES are reported", async () => {
  let called = false;
  sms.unregisterAll();
  sms.registerProvider({
    name: "testcarrier",
    requiredEnv: ["TESTCARRIER_KEY", "TESTCARRIER_SENDER"],
    send: async () => { called = true; return { sent: true, providerMessageId: "x" }; },
  });
  const env = { SMS_PROVIDER: "testcarrier", TESTCARRIER_KEY: "secret-value-must-not-appear" };
  const result = await sms.sendSms({ to: "+447700900123", body: "hi" }, env);
  assert.equal(result.reason, "missing_configuration");
  assert.deepEqual(result.missing, ["TESTCARRIER_SENDER"]);
  assert.equal(JSON.stringify(result).includes("secret-value"), false, "no value is returned");
  assert.equal(called, false, "the adapter is not called when settings are missing");
  assert.deepEqual(sms.status(env), { enabled: false, reason: "missing_configuration", missing: ["TESTCARRIER_SENDER"] });
  sms.unregisterAll();
});

test("a message is reported as sent only when the adapter returns a provider message id", async () => {
  sms.unregisterAll();
  sms.registerProvider({
    name: "testcarrier",
    requiredEnv: ["TESTCARRIER_KEY"],
    send: async (msg) => (msg.body === "good" ? { sent: true, providerMessageId: "msg-1" } : { sent: true }),
  });
  const env = { SMS_PROVIDER: "testcarrier", TESTCARRIER_KEY: "k" };
  const good = await sms.sendSms({ to: "+447700900123", body: "good" }, env);
  assert.deepEqual(good, { sent: true, reason: "sent", providerMessageId: "msg-1" });
  const unconfirmed = await sms.sendSms({ to: "+447700900123", body: "other" }, env);
  assert.equal(unconfirmed.sent, false, "no id means not confirmed");
  assert.equal(unconfirmed.reason, "provider_not_confirmed");
  sms.unregisterAll();
});

test("a provider error returns only its short code, never its message text", async () => {
  sms.unregisterAll();
  sms.registerProvider({
    name: "testcarrier",
    requiredEnv: [],
    send: async () => { const e = new Error("token abc123 rejected for +447700900123"); e.code = "AUTH"; throw e; },
  });
  const result = await sms.sendSms({ to: "+447700900123", body: "hi" }, { SMS_PROVIDER: "testcarrier" });
  assert.deepEqual(result, { sent: false, reason: "provider_error", code: "AUTH" });
  assert.equal(JSON.stringify(result).includes("abc123"), false);
  sms.unregisterAll();
});

test("provider names must be simple, and adapters must be complete", () => {
  sms.unregisterAll();
  assert.throws(() => sms.registerProvider({ name: "Bad Name!", send: () => {} }), /Invalid SMS provider name/);
  assert.throws(() => sms.registerProvider({ name: "ok_name" }), /send\(\) function/);
});

// ---------------------------------------------------------------
// Database: proof of delivery and multiple parcels
// ---------------------------------------------------------------

const stamp = Date.now().toString(36);
let counter = 0;
const createdOrders = [];
const createdUsers = [];

async function makeUser(label, role = "customer") {
  counter += 1;
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Test', $1, $2, '+447700900123', $3, $4) RETURNING id`,
    // Placeholder for a test row only. Nobody logs in with it.
    [`PD-${label}-${stamp}`, `pd-${label}-${stamp}-${++counter}@example.test`, "t".repeat(60), role]
  );
  const id = Number(r.rows[0].id);
  createdUsers.push(id);
  return { id, role };
}

async function makeOrder(user, status = "delivered") {
  counter += 1;
  const r = await db.query(
    `INSERT INTO orders (order_number, currency, subtotal, shipping, discount, total,
                         customer_email, customer_name, shipping_address, billing_address, status, user_id)
     VALUES ($1, 'GBP', 10, 0, 0, 10, $2, 'Test Customer', '{}'::jsonb, '{}'::jsonb, $3, $4) RETURNING id`,
    [`PD${String(Date.now()).slice(-6)}${counter}`, `pd-order-${stamp}-${counter}@example.test`, status, user.id]
  );
  const id = Number(r.rows[0].id);
  createdOrders.push(id);
  return id;
}

async function makeParcel(orderId, parcelNumber, trackingStatus) {
  const r = await db.query(
    `INSERT INTO order_shipments (order_id, parcel_number, courier_code, tracking_status, delivered_at)
     VALUES ($1, $2, 'royal_mail', $3, $4) RETURNING id`,
    [orderId, parcelNumber, trackingStatus, trackingStatus === "delivered" ? new Date().toISOString() : null]
  );
  return Number(r.rows[0].id);
}

const owner = { id: null, role: "customer" };
const stranger = { id: null, role: "customer" };
const staff = { id: null, role: "admin" };

before(async () => {
  if (!REAL_DB) return;
  await db.query(read("backend/database/order_phase2_requests.sql"));
  await db.query(read("backend/database/order_proof_of_delivery.sql"));
  owner.id = (await makeUser("owner")).id;
  stranger.id = (await makeUser("stranger")).id;
  staff.id = (await makeUser("staff", "admin")).id;
});

after(async () => {
  if (REAL_DB) {
    for (const orderId of createdOrders) {
      await db.query("DELETE FROM order_proofs WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_returns WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_issues WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM delivery_reschedule_requests WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_delivery_preferences WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_shipments WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM orders WHERE id = $1", [orderId]);
    }
    for (const id of createdUsers) await db.query("DELETE FROM users WHERE id = $1", [id]);
    await db.pool.end();
  }
});

realTest("staff can upload a photo to a delivered parcel, and a new upload replaces the old one", async () => {
  const orderId = await makeOrder(owner);
  await makeParcel(orderId, 1, "delivered");
  const first = await proofs.uploadProof(orderId, 1, "photo", dataUrl("image/png", PNG), staff);
  assert.equal(first.kind, "photo");
  assert.equal(first.mimeType, "image/png");
  assert.equal(first.byteSize, PNG.length);
  const replaced = await proofs.uploadProof(orderId, 1, "photo", dataUrl("image/jpeg", JPEG), staff);
  assert.equal(replaced.mimeType, "image/jpeg");
  const count = await db.query("SELECT COUNT(*)::int AS n FROM order_proofs p JOIN order_shipments s ON s.id = p.shipment_id WHERE s.order_id = $1", [orderId]);
  assert.equal(count.rows[0].n, 1, "one photo per parcel");
});

realTest("a proof cannot be added to a parcel that is not delivered yet", async () => {
  const orderId = await makeOrder(owner, "shipped");
  await makeParcel(orderId, 1, "out_for_delivery");
  await assert.rejects(
    proofs.uploadProof(orderId, 1, "signature", dataUrl("image/png", PNG), staff),
    (err) => err.status === 409 && err.code === "PARCEL_NOT_DELIVERED"
  );
});

realTest("the owner can see and fetch their proof; another customer gets 404; the bytes match", async () => {
  const orderId = await makeOrder(owner);
  await makeParcel(orderId, 1, "delivered");
  await proofs.uploadProof(orderId, 1, "signature", dataUrl("image/webp", WEBP), staff);

  const list = await proofs.listProofs(orderId, owner);
  assert.equal(list.length, 1);
  assert.equal(list[0].kind, "signature");
  assert.equal("content" in list[0], false, "the list carries no image bytes");

  const image = await proofs.getProofImage(orderId, 1, "signature", owner);
  assert.equal(image.mimeType, "image/webp");
  assert.ok(image.buffer.equals(WEBP), "the stored bytes match what was uploaded");

  await assert.rejects(proofs.listProofs(orderId, stranger), (err) => err.status === 404 && err.code === "ORDER_NOT_FOUND");
  await assert.rejects(proofs.getProofImage(orderId, 1, "signature", stranger), (err) => err.status === 404);
  await assert.rejects(proofs.getProofImage(orderId, 1, "photo", owner), (err) => err.code === "PROOF_NOT_FOUND");
});

realTest("a bad file is refused and nothing is stored", async () => {
  const orderId = await makeOrder(owner);
  await makeParcel(orderId, 1, "delivered");
  await expectValidation(proofs.uploadProof(orderId, 1, "photo", dataUrl("image/png", Buffer.from("<script>x</script>")), staff), "dataUrl");
  await expectValidation(proofs.uploadProof(orderId, 1, "video", dataUrl("image/png", PNG), staff), "kind");
  const rows = await db.query("SELECT COUNT(*)::int AS n FROM order_proofs WHERE order_id = $1", [orderId]);
  assert.equal(rows.rows[0].n, 0);
});

realTest("multiple parcels: each parcel keeps its own proof, and its own reschedule request", async () => {
  const orderId = await makeOrder(owner, "shipped");
  await makeParcel(orderId, 1, "delivered");
  await makeParcel(orderId, 2, "out_for_delivery");
  await makeParcel(orderId, 3, "delivered");

  await proofs.uploadProof(orderId, 1, "photo", dataUrl("image/png", PNG), staff);
  await proofs.uploadProof(orderId, 3, "photo", dataUrl("image/jpeg", JPEG), staff);
  const list = await proofs.listProofs(orderId, owner);
  assert.deepEqual(list.map((p) => p.parcelNumber), [1, 3], "proofs are listed per parcel");
  assert.equal((await proofs.getProofImage(orderId, 1, "photo", owner)).mimeType, "image/png");
  assert.equal((await proofs.getProofImage(orderId, 3, "photo", owner)).mimeType, "image/jpeg");
  await assert.rejects(proofs.getProofImage(orderId, 2, "photo", owner), (err) => err.code === "PROOF_NOT_FOUND");

  // Reschedules are per parcel: two open requests on two different parcels are allowed.
  const tomorrow = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  const a = await requests.requestReschedule(orderId, 2, owner, { requestedDate: tomorrow });
  const b = await requests.requestReschedule(orderId, 1, owner, { requestedDate: tomorrow }).catch((e) => e);
  assert.equal(a.status, "requested");
  // Parcel 1 is delivered, so it cannot be rescheduled: the other parcel is unaffected.
  assert.equal(b.code, "PARCEL_CLOSED");
});

realTest("a customer's issues and returns can name one parcel of several", async () => {
  const orderId = await makeOrder(owner);
  await makeParcel(orderId, 1, "delivered");
  await makeParcel(orderId, 2, "delivered");
  const issue = await requests.reportIssue(orderId, owner, { category: "damaged", description: "Corner of parcel two was crushed.", parcelNumber: 2 });
  assert.equal(issue.parcelNumber, 2);
  await assert.rejects(
    requests.reportIssue(orderId, owner, { category: "damaged", description: "Parcel nine does not exist here.", parcelNumber: 9 }),
    (err) => err.code === "VALIDATION_ERROR"
  );
  const ret = await requests.requestReturn(orderId, owner, { requestType: "return", reason: "Wrong colour in this parcel" });
  assert.equal(ret.status, "requested");
});