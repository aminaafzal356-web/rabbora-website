// Rabbora Living — delivery support tickets (Phase 4, Batch 1, feature 1).
//
// Pure tests (no PostgreSQL) always run: the lists, transitions, tokens,
// image checks, filter checks, migration safety and the audit allow-list.
// Database tests run only when RUN_DB_TESTS=1 AND ORDER_TRACKING_TEST_DB names a
// database whose name contains "test" (for example rabbora_test). They create
// their own users and orders and remove them afterwards. No email or SMS is
// sent and no courier is called.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;
const RUN = process.env.RUN_DB_TESTS === "1" && /test/i.test(REAL_DB);

const ROOT = path.join(__dirname, "..", "..");
const BACKEND = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const withoutComments = (text) => text.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

const tickets = require("../services/supportTicketService");
const customerRequests = require("../services/customerRequestsService");
const notifications = require("../services/customerNotificationService");
const audit = require("../services/adminActivityService");
const { detectImageType, parseDataUrl } = require("../services/proofOfDeliveryService");

const db = require("../config/db");

const dbTest = (name, fn) => {
  if (RUN) return test(name, fn);
  return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
};

// Two tiny files with real image headers. Only the first bytes are checked.
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(40, 7)]);
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(20, 9)]);
const jpegUrl = `data:image/jpeg;base64,${JPEG.toString("base64")}`;

// ---------------------------------------------------------------
// Pure: lists and transitions
// ---------------------------------------------------------------

test("the category and status lists match the database rules in the migration", () => {
  const sql = withoutComments(read("backend/database/order_support_tickets.sql"));
  for (const c of tickets.SUPPORT_CATEGORIES) assert.match(sql, new RegExp(`'${c}'`), `category ${c} is allowed by the migration`);
  for (const s of tickets.SUPPORT_STATUSES) assert.match(sql, new RegExp(`'${s}'`), `status ${s} is allowed by the migration`);
  // The Phase 2 categories and statuses are still accepted (nothing is removed).
  for (const c of customerRequests.ISSUE_CATEGORIES) assert.ok(tickets.SUPPORT_CATEGORIES.includes(c), `Phase 2 category ${c} kept`);
  for (const s of customerRequests.ISSUE_STATUSES) assert.ok(tickets.SUPPORT_STATUSES.includes(s), `Phase 2 status ${s} kept`);
});

test("every status has a label, and 'in_review' is shown as In Progress", () => {
  for (const s of tickets.SUPPORT_STATUSES) assert.ok(tickets.STATUS_LABELS[s], `label for ${s}`);
  assert.equal(tickets.STATUS_LABELS.in_review, "In Progress");
  assert.equal(tickets.STATUS_LABELS.awaiting_customer, "Awaiting Customer");
});

test("status moves: only the listed moves are allowed, and only a closed request can be reopened", () => {
  const t = tickets.SUPPORT_TRANSITIONS;
  for (const from of Object.keys(t)) {
    for (const to of t[from]) {
      assert.ok(tickets.SUPPORT_STATUSES.includes(to), `${from} -> ${to} is a real status`);
      assert.notEqual(to, from, `${from} does not move to itself`);
    }
  }
  assert.deepEqual(t.closed, ["open"], "a closed request can only be reopened");
  for (const from of Object.keys(t)) {
    if (from !== "closed") assert.ok(!t[from].includes("open"), `${from} cannot move back to Open`);
  }
  assert.ok(t.resolved.includes("in_review"), "a resolved request can be reopened to In Progress");
});

test("a customer reply moves only awaiting or resolved requests back to In Progress", () => {
  assert.deepEqual([...tickets.REPLY_REOPENS_FROM].sort(), ["awaiting_customer", "resolved"]);
  assert.ok(!tickets.REPLY_REOPENS_FROM.includes("closed"), "a closed request never reopens on a reply");
});

// ---------------------------------------------------------------
// Pure: duplicate protection tokens
// ---------------------------------------------------------------

test("a request token is accepted when it is 8 to 64 letters, digits or dashes", () => {
  assert.equal(tickets.clientTokenFrom("abcd-1234-efgh").value, "abcd-1234-efgh");
  assert.equal(tickets.clientTokenFrom(undefined).value, null);
  assert.equal(tickets.clientTokenFrom("").value, null);
  for (const bad of ["short", "has space here", "x".repeat(65), "semi;colon-token", 12345678, {}]) {
    assert.equal(tickets.clientTokenFrom(bad).error.field, "clientToken", `rejects ${JSON.stringify(bad)}`);
  }
});

// ---------------------------------------------------------------
// Pure: attachments (checked by their bytes, never by the file name)
// ---------------------------------------------------------------

test("a real JPEG or PNG is recognised by its bytes", () => {
  assert.equal(detectImageType(JPEG), "image/jpeg");
  assert.equal(detectImageType(PNG), "image/png");
  assert.equal(detectImageType(Buffer.from("<svg onload=alert(1)></svg>")), null);
  assert.equal(detectImageType(Buffer.from("<html><script>x</script></html>")), null);
});

test("attachments: up to 3 real images are accepted; more, wrong types and mismatches are refused", () => {
  const ok = tickets.attachmentsFrom([{ dataUrl: jpegUrl }, { dataUrl: jpegUrl }]);
  assert.equal(ok.error, null);
  assert.equal(ok.value.length, 2);
  assert.equal(ok.value[0].mimeType, "image/jpeg");

  assert.equal(tickets.attachmentsFrom(undefined).value.length, 0);
  assert.equal(tickets.attachmentsFrom([{ dataUrl: jpegUrl }, { dataUrl: jpegUrl }, { dataUrl: jpegUrl }, { dataUrl: jpegUrl }]).error.field, "attachments");
  assert.equal(tickets.attachmentsFrom("not an array").error.field, "attachments");

  const svg = `data:image/svg+xml;base64,${Buffer.from("<svg></svg>").toString("base64")}`;
  assert.equal(tickets.attachmentsFrom([{ dataUrl: svg }]).error.field, "attachments");

  // Declared as PNG but the bytes are JPEG: refused.
  const liar = `data:image/png;base64,${JPEG.toString("base64")}`;
  assert.equal(tickets.attachmentsFrom([{ dataUrl: liar }]).error.field, "attachments");
});

test("the parser refuses an image over 2 MB before it is stored", () => {
  const big = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(2 * 1024 * 1024 + 10, 1)]);
  assert.throws(() => parseDataUrl(`data:image/jpeg;base64,${big.toString("base64")}`), (e) => e.code === "VALIDATION_ERROR");
});

// ---------------------------------------------------------------
// Pure: staff filters
// ---------------------------------------------------------------

test("staff list filters: valid values pass, bad values are refused with a field name", () => {
  const good = tickets.staffFilters({ status: "awaiting_customer", category: "late", orderId: "42", from: "2026-12-01", to: "2026-12-31", assigned: "unassigned" });
  assert.deepEqual(good, { status: "awaiting_customer", category: "late", orderId: 42, from: "2026-12-01", to: "2026-12-31", assigned: "unassigned" });
  assert.deepEqual(tickets.staffFilters({ assigned: "7" }), { assigned: 7 });

  const bad = [
    { status: "bogus" },
    { category: "bogus" },
    { orderId: "abc" },
    { orderId: "0" },
    { from: "2026-02-30" },
    { to: "tomorrow" },
    { assigned: "someone" },
  ];
  for (const q of bad) {
    assert.throws(() => tickets.staffFilters(q), (e) => e.code === "VALIDATION_ERROR", `refuses ${JSON.stringify(q)}`);
  }
});

// ---------------------------------------------------------------
// Pure: audit trail and migration safety
// ---------------------------------------------------------------

test("the audit trail keeps only short allowed facts, never message text", () => {
  const kept = audit.safeDetails({ from: "open", to: "closed", messageId: 9, hasText: true, body: "Secret message text", customer_email: "a@b.c" });
  assert.deepEqual(kept, { from: "open", to: "closed", messageId: 9, hasText: true });
  assert.deepEqual(audit.safeDetails({ from: "x".repeat(200) }), {}, "long text is refused");
  assert.deepEqual(audit.safeDetails({ from: "<script>" }), {}, "markup is refused");
});

test("the support migration never drops or deletes data", () => {
  const sql = withoutComments(read("backend/database/order_support_tickets.sql"));
  assert.doesNotMatch(sql, /\bDROP\s+TABLE\b/i);
  assert.doesNotMatch(sql, /\bDROP\s+COLUMN\b/i);
  assert.doesNotMatch(sql, /\bTRUNCATE\b/i);
  assert.doesNotMatch(sql, /\bDELETE\s+FROM\b/i);
  assert.match(sql, /^\s*BEGIN;/m);
  assert.match(sql, /^\s*COMMIT;/m);
});

test("the support migration is safe to run twice (IF NOT EXISTS, pattern-based CHECK replacement)", () => {
  const sql = withoutComments(read("backend/database/order_support_tickets.sql"));
  assert.match(sql, /ADD COLUMN IF NOT EXISTS assigned_to/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS order_issue_messages/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS order_issue_attachments/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS admin_activity_log/);
  assert.match(sql, /CREATE TABLE IF NOT EXISTS customer_notifications/);
  assert.match(sql, /conname LIKE 'order_issues_category\\_%'/);
});

test("the support rollback renames instead of deleting, and runs in one transaction", () => {
  const sql = withoutComments(read("backend/database/order_support_tickets_rollback.sql"));
  assert.match(sql, /RENAME TO/);
  assert.doesNotMatch(sql, /\bDROP\s+(TABLE|COLUMN)\b/i);
  assert.doesNotMatch(sql, /\bDELETE\s+FROM\b/i);
  assert.match(sql, /^\s*BEGIN;/m);
  assert.match(sql, /^\s*COMMIT;/m);
});

test("the customer thread and the staff thread are built from different queries", () => {
  const code = read("backend/services/supportTicketService.js");
  assert.match(code, /kind <> 'internal_note'/, "the customer thread leaves out internal notes");
  const staffPart = code.slice(code.indexOf("async function staffThread"), code.indexOf("async function staffHistory"));
  assert.doesNotMatch(staffPart, /kind <> 'internal_note'/, "the staff thread keeps internal notes");
});

test("the customer side never names the assignee or the audit trail", () => {
  const code = read("backend/services/supportTicketService.js");
  const customerFormatter = code.slice(code.indexOf("function summaryFields"), code.indexOf("function formatStaffSummary"));
  assert.doesNotMatch(customerFormatter, /assignee|assigned_to|admin_activity/);
});

// ---------------------------------------------------------------
// Live server: the login check runs before a large body is read
// ---------------------------------------------------------------

dbTest("a logged-out request with a 10 MB body is refused with 401, not read", async () => {
  const port = 6100 + Math.floor(Math.random() * 200);
  const child = spawn(process.execPath, [path.join(BACKEND, "server.js")], {
    env: {
      ...process.env,
      NODE_ENV: "development",
      PORT: String(port),
      SESSION_SECRET: "test-only-session-secret-for-ticket-check-0123456789",
      DB_HOST: process.env.DB_HOST || "127.0.0.1",
      DB_PORT: process.env.DB_PORT || "5433",
      DB_NAME: REAL_DB,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("server did not start")), 20000);
      child.stdout.on("data", (d) => {
        if (String(d).includes("running on")) { clearTimeout(timer); resolve(); }
      });
      child.on("exit", () => { clearTimeout(timer); reject(new Error("server exited early")); });
    });
    const big = JSON.stringify({ category: "other", description: "x".repeat(10 * 1024 * 1024) });
    const r = await fetch(`http://127.0.0.1:${port}/api/orders/1/issues`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: `http://localhost:${port}` },
      body: big,
    });
    assert.equal(r.status, 401, "the login check answers before the body is read");
    const r2 = await fetch(`http://127.0.0.1:${port}/api/orders/1/issues/1/messages`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: `http://localhost:${port}` },
      body: big,
    });
    assert.equal(r2.status, 401, "replies are checked the same way");
  } finally {
    child.kill();
  }
});

// ---------------------------------------------------------------
// Database tests (local test database only)
// ---------------------------------------------------------------

const stamp = Date.now().toString(36);
let counter = 0;
const createdOrders = [];
const createdUsers = [];
const createdIssues = [];

async function makeUser(label, role = "customer") {
  counter += 1;
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Test', $1, $2, '+447700900123', $3, $4) RETURNING id`,
    [`TK-${label}-${stamp}`, `tk-${label}-${stamp}-${counter}@example.test`, "t".repeat(60), role]
  );
  const id = Number(r.rows[0].id);
  createdUsers.push(id);
  return { id, role, firstName: "Test", lastName: `TK-${label}` };
}

async function makeOrder(user, status = "delivered") {
  counter += 1;
  const r = await db.query(
    `INSERT INTO orders (order_number, currency, subtotal, shipping, discount, total,
                         customer_email, customer_name, shipping_address, billing_address, status, user_id)
     VALUES ($1, 'GBP', 10, 0, 0, 10, $2, 'Test Customer', '{}'::jsonb, '{}'::jsonb, $3, $4) RETURNING id`,
    [`TK${String(Date.now()).slice(-6)}${counter}`, `tk-order-${stamp}-${counter}@example.test`, status, user.id]
  );
  const id = Number(r.rows[0].id);
  createdOrders.push(id);
  return id;
}

async function makeParcel(orderId, parcelNumber) {
  const r = await db.query(
    `INSERT INTO order_shipments (order_id, parcel_number, courier_code, tracking_status, delivered_at)
     VALUES ($1, $2, 'royal_mail', 'delivered', CURRENT_TIMESTAMP) RETURNING id`,
    [orderId, parcelNumber]
  );
  return Number(r.rows[0].id);
}

async function expectAppError(promise, status, code) {
  await assert.rejects(promise, (err) => err.status === status && err.code === code, `expected ${status} ${code}`);
}

const customer = { id: null, role: "customer" };
const other = { id: null, role: "customer" };
let staff = null;
let staffTwo = null;

before(async () => {
  if (!RUN) return;
  // The Phase 4 tables must exist. Applying the migration is idempotent.
  await db.query(read("backend/database/order_phase2_requests.sql"));
  await db.query(read("backend/database/order_support_tickets.sql"));
  customer.id = (await makeUser("cust")).id;
  other.id = (await makeUser("other")).id;
  staff = await makeUser("staff", "admin");
  staffTwo = await makeUser("staff2", "admin");
});

after(async () => {
  if (RUN) {
    const issueIds = createdIssues.length ? createdIssues : [0];
    await db.query("DELETE FROM admin_activity_log WHERE entity_type = 'order_issue' AND entity_id = ANY($1::bigint[])", [issueIds]);
    for (const orderId of createdOrders) {
      await db.query("DELETE FROM customer_notifications WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_issues WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_returns WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM delivery_reschedule_requests WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_delivery_preferences WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM order_shipments WHERE order_id = $1", [orderId]);
      await db.query("DELETE FROM orders WHERE id = $1", [orderId]);
    }
    for (const id of createdUsers) await db.query("DELETE FROM users WHERE id = $1", [id]);
    await db.pool.end();
  }
});

dbTest("a report is saved with its first message and image, and a repeated submit returns the same ticket", async () => {
  const orderId = await makeOrder(customer);
  await makeParcel(orderId, 1);
  await assert.rejects(tickets.reportIssue(orderId, customer, { category: "damaged", description: "short" }), (e) => e.code === "VALIDATION_ERROR");
  await assert.rejects(tickets.reportIssue(orderId, customer, { category: "nope", description: "The box was crushed on arrival." }), (e) => e.code === "VALIDATION_ERROR");

  const token = "report-token-0001";
  const first = await tickets.reportIssue(orderId, customer, {
    category: "damaged",
    description: "The box was crushed on arrival.",
    parcelNumber: 1,
    clientToken: token,
    attachments: [{ dataUrl: jpegUrl }],
  });
  assert.equal(first.duplicate, false);
  assert.equal(first.issue.status, "open");
  assert.equal(first.issue.parcelNumber, 1);
  createdIssues.push(first.issue.id);
  assert.equal(first.issue.messages.length, 1, "the description is the first message");
  assert.equal(first.issue.messages[0].from, "customer");
  assert.equal(first.issue.messages[0].attachments.length, 1);
  assert.equal(first.issue.messages[0].attachments[0].mimeType, "image/jpeg");

  const again = await tickets.reportIssue(orderId, customer, { category: "damaged", description: "The box was crushed on arrival.", clientToken: token });
  assert.equal(again.duplicate, true, "the repeated submit is recognised");
  assert.equal(again.issue.id, first.issue.id, "and returns the original ticket");
  const count = await db.query("SELECT COUNT(*)::int AS n FROM order_issues WHERE order_id = $1", [orderId]);
  assert.equal(count.rows[0].n, 1, "no second ticket was created");
});

dbTest("a customer gets 404 for another customer's order and ticket, and for a ticket on a different order", async () => {
  const orderId = await makeOrder(customer);
  const issue = await tickets.reportIssue(orderId, customer, { category: "other", description: "Please check the delivery notes." });
  createdIssues.push(issue.issue.id);
  const otherOrder = await makeOrder(customer);

  await expectAppError(tickets.listIssues(orderId, other), 404, "ORDER_NOT_FOUND");
  await expectAppError(tickets.getIssue(orderId, issue.issue.id, other), 404, "ORDER_NOT_FOUND");
  await expectAppError(tickets.customerReply(orderId, issue.issue.id, other, { message: "Hijack attempt here." }), 404, "ORDER_NOT_FOUND");
  await expectAppError(tickets.getIssue(otherOrder, issue.issue.id, customer), 404, "ISSUE_NOT_FOUND");
  await expectAppError(tickets.customerReply(otherOrder, issue.issue.id, customer, { message: "Wrong order id." }), 404, "ISSUE_NOT_FOUND");
});

dbTest("a customer reply is saved, the image can be fetched back byte for byte, and a wrong image id is 404", async () => {
  const orderId = await makeOrder(customer);
  const created = await tickets.reportIssue(orderId, customer, { category: "wrong_item", description: "The colour is not the one I ordered." });
  createdIssues.push(created.issue.id);
  const reply = await tickets.customerReply(orderId, created.issue.id, customer, {
    message: "Here is a photo of the label.",
    attachments: [{ dataUrl: `data:image/png;base64,${PNG.toString("base64")}` }],
  });
  const last = reply.issue.messages[reply.issue.messages.length - 1];
  assert.equal(last.from, "customer");
  assert.equal(last.attachments[0].mimeType, "image/png");

  const image = await tickets.customerAttachment(orderId, created.issue.id, last.attachments[0].id, customer);
  assert.equal(image.mimeType, "image/png");
  assert.ok(Buffer.from(image.content).equals(PNG), "the stored bytes match the upload");
  await expectAppError(tickets.customerAttachment(orderId, created.issue.id, 999999999, customer), 404, "ATTACHMENT_NOT_FOUND");
  await expectAppError(tickets.customerAttachment(orderId, created.issue.id, last.attachments[0].id, other), 404, "ORDER_NOT_FOUND");
});

dbTest("more than three images on one message is refused", async () => {
  const orderId = await makeOrder(customer);
  await assert.rejects(
    tickets.reportIssue(orderId, customer, {
      category: "damaged",
      description: "Four photos of the same damage.",
      attachments: [{ dataUrl: jpegUrl }, { dataUrl: jpegUrl }, { dataUrl: jpegUrl }, { dataUrl: jpegUrl }],
    }),
    (e) => e.code === "VALIDATION_ERROR" && e.errors[0].field === "attachments"
  );
});

dbTest("internal notes are kept for staff and never appear in the customer's thread", async () => {
  const orderId = await makeOrder(customer);
  const created = await tickets.reportIssue(orderId, customer, { category: "late", description: "My delivery was two days late." });
  createdIssues.push(created.issue.id);
  const secret = "INTERNAL: courier said the van broke down";
  await tickets.adminNote(created.issue.id, staff, { note: secret });

  const customerView = await tickets.getIssue(orderId, created.issue.id, customer);
  assert.ok(!JSON.stringify(customerView).includes(secret), "the customer view has no internal note text");
  assert.ok(customerView.messages.every((m) => m.kind !== "internal_note"));

  const staffView = await tickets.adminGetIssue(created.issue.id);
  const note = staffView.messages.find((m) => m.body === secret);
  assert.ok(note, "staff see the note");
  assert.equal(note.internal, true);
  assert.equal(note.internal ? note.authorRole : null, "admin");
});

dbTest("staff replies notify the customer once, and the notification is private to that customer", async () => {
  const orderId = await makeOrder(customer);
  const created = await tickets.reportIssue(orderId, customer, { category: "missing_parcel", description: "Parcel 2 has not arrived." });
  createdIssues.push(created.issue.id);

  const updated = await tickets.adminReply(created.issue.id, staff, { message: "We have contacted the courier about parcel 2." });
  const staffReply = updated.messages[updated.messages.length - 1];
  assert.equal(staffReply.authorName.includes("TK-staff"), true);

  const list = await notifications.listForUser(customer.id);
  const note = list.notifications.find((n) => n.orderId === orderId);
  assert.ok(note, "the customer got a notification");
  assert.equal(note.category, "support_ticket");
  assert.equal(note.linkPath, `/order-requests.html?order=${orderId}`);
  assert.equal(list.unreadCount >= 1, true);

  const otherList = await notifications.listForUser(other.id);
  assert.equal(otherList.notifications.some((n) => n.orderId === orderId), false, "another customer does not see it");
  await expectAppError(notifications.markRead(other.id, note.id), 404, "NOTIFICATION_NOT_FOUND");
});

dbTest("status moves follow the table, reopening clears the resolved date, and bad moves are 409", async () => {
  const orderId = await makeOrder(customer);
  const created = await tickets.reportIssue(orderId, customer, { category: "damaged", description: "The table top has a crack." });
  const id = created.issue.id;
  createdIssues.push(id);

  const awaiting = await tickets.adminUpdateIssue(id, staff, { status: "awaiting_customer" });
  assert.equal(awaiting.status, "awaiting_customer");
  assert.equal(awaiting.statusLabel, "Awaiting Customer");

  const resolved = await tickets.adminUpdateIssue(id, staff, { status: "resolved", adminResolution: "Replacement top sent." });
  assert.equal(resolved.status, "resolved");
  assert.ok(resolved.resolvedAt, "resolved date is set");

  // A customer reply on a resolved request moves it back to In Progress.
  const replied = await tickets.customerReply(orderId, id, customer, { message: "The crack is still there after the repair." });
  assert.equal(replied.issue.status, "in_review");
  assert.equal(replied.issue.resolvedAt, null, "reopening clears the resolved date");
  const systemEvent = replied.issue.messages.find((m) => m.from === "system");
  assert.ok(systemEvent, "a status event is recorded");

  await tickets.adminUpdateIssue(id, staff, { status: "closed" });
  await expectAppError(tickets.adminUpdateIssue(id, staff, { status: "in_review" }), 409, "ISSUE_TRANSITION_NOT_ALLOWED");
  await expectAppError(tickets.customerReply(orderId, id, customer, { message: "Replying to a closed request." }), 409, "ISSUE_CLOSED");
  await expectAppError(tickets.adminReply(id, staff, { message: "Staff reply to a closed request." }), 409, "ISSUE_CLOSED");

  const reopened = await tickets.adminUpdateIssue(id, staff, { status: "open" });
  assert.equal(reopened.status, "open", "a closed request can be reopened by staff");
  assert.equal(reopened.resolvedAt, null);
});

dbTest("assignment: only staff members can be assigned, and the change is audited", async () => {
  const orderId = await makeOrder(customer);
  const created = await tickets.reportIssue(orderId, customer, { category: "other", description: "Please call me about the delivery." });
  const id = created.issue.id;
  createdIssues.push(id);

  await expectAppError(tickets.adminUpdateIssue(id, staff, { assignedTo: customer.id }), 400, "VALIDATION_ERROR");
  const assigned = await tickets.adminUpdateIssue(id, staff, { assignedTo: staffTwo.id });
  assert.equal(assigned.assignedTo.id, staffTwo.id);
  const cleared = await tickets.adminUpdateIssue(id, staff, { assignedTo: null });
  assert.equal(cleared.assignedTo, null);

  const customerView = await tickets.getIssue(orderId, id, customer);
  assert.equal(Object.prototype.hasOwnProperty.call(customerView, "assignedTo"), false, "the customer never sees the assignee");

  const history = (await tickets.adminGetIssue(id)).history;
  assert.ok(history.some((h) => h.action === "issue.assign"), "the assignment is in the history");
});

dbTest("staff actions are recorded with the actor and the affected ticket, and never hold message text", async () => {
  const orderId = await makeOrder(customer);
  const created = await tickets.reportIssue(orderId, customer, { category: "late", description: "Delivered after the promised date." });
  const id = created.issue.id;
  createdIssues.push(id);
  const secret = "Private reply wording that must not be logged";
  await tickets.adminReply(id, staff, { message: secret });
  await tickets.adminUpdateIssue(id, staff, { status: "in_review" });

  const rows = await db.query(
    "SELECT actor_user_id, action, entity_id, order_id, details::text AS details FROM admin_activity_log WHERE entity_type = 'order_issue' AND entity_id = $1 ORDER BY id",
    [id]
  );
  const actions = rows.rows.map((r) => r.action);
  assert.ok(actions.includes("issue.reply"));
  assert.ok(actions.includes("issue.status"));
  assert.ok(rows.rows.every((r) => Number(r.actor_user_id) === staff.id && Number(r.order_id) === orderId));
  assert.ok(rows.rows.every((r) => !r.details.includes(secret)), "no message text in the audit log");
});

dbTest("staff filters return only the matching tickets, and the list is limited", async () => {
  const orderId = await makeOrder(customer);
  const created = await tickets.reportIssue(orderId, customer, { category: "failed_delivery", description: "The driver knocked, nobody answered." });
  createdIssues.push(created.issue.id);
  await tickets.adminUpdateIssue(created.issue.id, staff, { status: "awaiting_customer" });

  const byStatus = await tickets.adminListIssues({ status: "awaiting_customer", orderId: String(orderId) });
  assert.equal(byStatus.issues.length, 1);
  assert.equal(byStatus.issues[0].id, created.issue.id);
  assert.equal(byStatus.issues[0].customer.email.startsWith("tk-cust-"), true, "staff see the account holder's email");

  const byCategory = await tickets.adminListIssues({ category: "failed_delivery", orderId: String(orderId) });
  assert.equal(byCategory.issues.length, 1);
  const none = await tickets.adminListIssues({ category: "missing_parcel", orderId: String(orderId) });
  assert.equal(none.issues.length, 0, "empty results are empty, not errors");
  assert.equal(byCategory.truncated, false);
});

dbTest("a ticket's staff view lists the full history, and staff member lists only include staff", async () => {
  const orderId = await makeOrder(customer);
  const created = await tickets.reportIssue(orderId, customer, { category: "damaged", description: "Corner of the wardrobe is chipped." });
  createdIssues.push(created.issue.id);
  await tickets.adminUpdateIssue(created.issue.id, staff, { status: "in_review" });
  const view = await tickets.adminGetIssue(created.issue.id);
  assert.ok(view.history.some((h) => h.action === "issue.status" && h.details.to === "in_review"));

  const members = await tickets.staffMembers();
  assert.ok(members.some((m) => m.id === staff.id));
  assert.ok(!members.some((m) => m.id === customer.id), "customers are not offered as assignees");
});