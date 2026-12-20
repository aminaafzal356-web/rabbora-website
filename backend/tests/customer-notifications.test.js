// Rabbora Living — customer notification centre (Phase 4, Batch 1).
//
// Pure tests always run. Database tests run only when RUN_DB_TESTS=1 and
// ORDER_TRACKING_TEST_DB names a database whose name contains "test". They
// create their own customers and remove them afterwards. No email, SMS or push
// message is sent.

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;
const RUN = process.env.RUN_DB_TESTS === "1" && /test/i.test(REAL_DB);

const ROOT = path.join(__dirname, "..", "..");
const BACKEND = path.join(__dirname, "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");
const withoutComments = (text) => text.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");

const notifications = require("../services/customerNotificationService");
const db = require("../config/db");

const dbTest = (name, fn) => {
  if (RUN) return test(name, fn);
  return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
};

// ---------------------------------------------------------------
// Pure
// ---------------------------------------------------------------

test("the notification categories match the database rule in the migration", () => {
  const sql = withoutComments(read("backend/database/order_support_tickets.sql"));
  for (const c of notifications.CATEGORIES) assert.match(sql, new RegExp(`'${c}'`), `category ${c}`);
  assert.deepEqual([...notifications.CATEGORIES].sort(), [
    "delivery_update", "feedback_reminder", "order_update", "rescheduling", "return_replacement", "support_ticket",
  ]);
});

test("a notification with a bad category, a bad link or no text is refused without an error", async () => {
  // notifyCustomer never throws. A refused notification returns false and
  // touches no database row.
  const base = { userId: 1, category: "support_ticket", title: "Title", body: "Body text" };
  assert.equal(await notifications.notifyCustomer({ ...base, category: "bogus" }), false);
  assert.equal(await notifications.notifyCustomer({ ...base, linkPath: "https://evil.example/phish" }), false);
  assert.equal(await notifications.notifyCustomer({ ...base, title: "   " }), false);
  assert.equal(await notifications.notifyCustomer({ ...base, userId: 0 }), false);
  assert.equal(await notifications.notifyCustomer({ ...base, userId: "1; DROP TABLE users" }), false);
});

test("a notification's stored text is limited and cannot contain control characters", () => {
  const code = read("backend/services/customerNotificationService.js");
  assert.match(code, /MAX_TITLE = 120/);
  assert.match(code, /MAX_BODY = 500/);
  assert.match(code, /\\u0000-\\u001F/, "control characters are removed");
});

test("the notification routes all require a login", () => {
  const code = read("backend/routes/customerNotifications.js");
  assert.match(code, /router\.use\(requireAuth\)/);
  const controller = read("backend/controllers/customerNotificationsController.js");
  assert.match(controller, /req\.user\.id/, "every action uses the signed-in customer's id");
  assert.doesNotMatch(controller, /req\.query\.userId|req\.body\.userId|req\.params\.userId/, "no client-supplied user id");
});

test("the notification migration keeps one row per event per customer", () => {
  const sql = withoutComments(read("backend/database/order_support_tickets.sql"));
  assert.match(sql, /dedupe_key/);
  assert.match(sql, /CREATE UNIQUE INDEX IF NOT EXISTS customer_notifications_dedupe_idx/);
  const code = read("backend/services/customerNotificationService.js");
  assert.match(code, /ON CONFLICT \(dedupe_key\) WHERE dedupe_key IS NOT NULL DO NOTHING/);
  assert.match(code, /const key = dedupeKey \? `\$\{userId\}:\$\{dedupeKey\}` : null/, "the key includes the customer id");
});

// ---------------------------------------------------------------
// Database
// ---------------------------------------------------------------

const stamp = Date.now().toString(36);
const createdUsers = [];
let counter = 0;

async function makeUser(label) {
  counter += 1;
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Test', $1, $2, '+447700900123', $3, 'customer') RETURNING id`,
    [`NC-${label}-${stamp}`, `nc-${label}-${stamp}-${counter}@example.test`, "n".repeat(60)]
  );
  const id = Number(r.rows[0].id);
  createdUsers.push(id);
  return id;
}

before(async () => {
  if (!RUN) return;
  await db.query(read("backend/database/order_support_tickets.sql"));
});

after(async () => {
  if (RUN) {
    for (const id of createdUsers) await db.query("DELETE FROM users WHERE id = $1", [id]);
    await db.pool.end();
  }
});

dbTest("a notification is stored for its customer and listed with the unread count", async () => {
  const alice = await makeUser("alice");
  const ok = await notifications.notifyCustomer({
    userId: alice,
    category: "support_ticket",
    title: "New reply on your request",
    body: "Rabbora Living has replied. Sign in to read the reply.",
    linkPath: "/order-requests.html?order=1",
    dedupeKey: "test:alice:one",
  });
  assert.equal(ok, true);
  const list = await notifications.listForUser(alice);
  assert.equal(list.notifications.length, 1);
  assert.equal(list.notifications[0].isRead, false);
  assert.equal(list.notifications[0].linkPath, "/order-requests.html?order=1");
  assert.equal(list.unreadCount, 1);
});

dbTest("the same event is stored only once, even when it is sent twice", async () => {
  const bob = await makeUser("bob");
  const input = { userId: bob, category: "support_ticket", title: "Update", body: "Something changed.", dedupeKey: "test:bob:same" };
  assert.equal(await notifications.notifyCustomer(input), true);
  assert.equal(await notifications.notifyCustomer(input), true, "a repeat is accepted and ignored");
  const n = await db.query("SELECT COUNT(*)::int AS n FROM customer_notifications WHERE user_id = $1", [bob]);
  assert.equal(n.rows[0].n, 1);
});

dbTest("the same key for two customers creates one notification each", async () => {
  const carol = await makeUser("carol");
  const dave = await makeUser("dave");
  await notifications.notifyCustomer({ userId: carol, category: "support_ticket", title: "T", body: "B", dedupeKey: "test:shared" });
  await notifications.notifyCustomer({ userId: dave, category: "support_ticket", title: "T", body: "B", dedupeKey: "test:shared" });
  const n = await db.query("SELECT COUNT(*)::int AS n FROM customer_notifications WHERE user_id IN ($1, $2)", [carol, dave]);
  assert.equal(n.rows[0].n, 2);
});

dbTest("a customer can mark only their own notification as read, and marking twice keeps the first time", async () => {
  const erin = await makeUser("erin");
  const frank = await makeUser("frank");
  await notifications.notifyCustomer({ userId: erin, category: "support_ticket", title: "T", body: "B", dedupeKey: "test:erin:1" });
  const [note] = (await notifications.listForUser(erin)).notifications;

  await assert.rejects(notifications.markRead(frank, note.id), (e) => e.status === 404 && e.code === "NOTIFICATION_NOT_FOUND");
  await assert.rejects(notifications.markRead(erin, 999999999), (e) => e.status === 404);

  const first = await notifications.markRead(erin, note.id);
  assert.equal(first.isRead, true);
  const second = await notifications.markRead(erin, note.id);
  assert.equal(second.readAt, first.readAt, "the first read time is kept");
  assert.equal((await notifications.listForUser(frank)).notifications.length, 0, "the other customer sees nothing");
});

dbTest("mark all as read changes only the signed-in customer's unread notifications", async () => {
  const gina = await makeUser("gina");
  const hugo = await makeUser("hugo");
  for (const k of ["a", "b", "c"]) {
    await notifications.notifyCustomer({ userId: gina, category: "support_ticket", title: "T", body: "B", dedupeKey: `test:gina:${k}` });
  }
  await notifications.notifyCustomer({ userId: hugo, category: "support_ticket", title: "T", body: "B", dedupeKey: "test:hugo:1" });

  const result = await notifications.markAllRead(gina);
  assert.equal(result.updated, 3);
  const ginaList = await notifications.listForUser(gina);
  assert.equal(ginaList.unreadCount, 0);
  const hugoList = await notifications.listForUser(hugo);
  assert.equal(hugoList.unreadCount, 1, "the other customer's notification is still unread");
});

dbTest("the unread filter returns only unread notifications", async () => {
  const ivy = await makeUser("ivy");
  await notifications.notifyCustomer({ userId: ivy, category: "support_ticket", title: "T", body: "B", dedupeKey: "test:ivy:1" });
  await notifications.notifyCustomer({ userId: ivy, category: "support_ticket", title: "T", body: "B", dedupeKey: "test:ivy:2" });
  const [first] = (await notifications.listForUser(ivy)).notifications;
  await notifications.markRead(ivy, first.id);
  const unread = await notifications.listForUser(ivy, { unreadOnly: true });
  assert.equal(unread.notifications.length, 1);
  assert.equal(unread.unreadCount, 1);
});