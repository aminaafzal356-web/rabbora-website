// Rabbora Living — Phase 5, Module 1: stock records, stock movement history,
// reasoned adjustments, order sale/restock movements, concurrency and overselling.
//
// Pure tests always run. Database tests run only when RUN_DB_TESTS=1 AND
// ORDER_TRACKING_TEST_DB names a database whose name contains "test". Everything
// they create (products, shoppers, admins, orders, stock records) is removed afterwards.
// No email, SMS or payment is sent: Stripe is forced off and the email sender is stubbed.

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = "test-only-placeholder-not-a-real-secret-0000000000";

const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;
const RUN = process.env.RUN_DB_TESTS === "1" && /test/i.test(REAL_DB);

const ROOT = path.join(__dirname, "..", "..");
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), "utf8");

const inventoryService = require("../services/inventoryService");
const orderService = require("../services/orderService");
const orderEmails = require("../services/orderEmailService");
const stripeConfig = require("../config/stripe");
const db = require("../config/db");
const fx = require("./helpers/order-fixtures");

const dbTest = (name, fn) => {
  if (!RUN) return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
  return test(name, fn);
};

// ---------- pure checks (no database) ----------

test("an adjustment without a reason is refused before anything is written", async () => {
  await assert.rejects(inventoryService.updateInventory(1, { adjustBy: 2 }, { id: 1 }), /Choose a reason/);
});

test("stock in must add stock and stock out must remove it", async () => {
  await assert.rejects(inventoryService.updateInventory(1, { adjustBy: -2, reason: "stock_in" }, { id: 1 }), /must add stock/);
  await assert.rejects(inventoryService.updateInventory(1, { adjustBy: 2, reason: "stock_out" }, { id: 1 }), /must remove stock/);
  await assert.rejects(inventoryService.updateInventory(1, { adjustBy: 2, reason: "damaged" }, { id: 1 }), /must remove stock/);
});

test("an 'other' adjustment needs a note", async () => {
  await assert.rejects(inventoryService.updateInventory(1, { adjustBy: 1, reason: "other" }, { id: 1 }), /Add a note/);
});

test("a zero adjustment and an unknown reason are refused", async () => {
  await assert.rejects(inventoryService.updateInventory(1, { adjustBy: 0, reason: "stock_in" }, { id: 1 }), /more than 0/);
  await assert.rejects(inventoryService.updateInventory(1, { adjustBy: 1, reason: "made_up" }, { id: 1 }), /Choose a reason/);
});

test("stockQuantity and adjustBy cannot both be sent, and an empty update is refused", async () => {
  await assert.rejects(
    inventoryService.updateInventory(1, { stockQuantity: 3, adjustBy: 1, reason: "count_correction" }, { id: 1 }),
    /not both/
  );
  await assert.rejects(inventoryService.updateInventory(1, {}, { id: 1 }), /Nothing to update/);
});

test("a movement with no change is never recorded", async () => {
  await assert.rejects(
    inventoryService.recordMovement({ query: async () => ({}) }, { inventoryItemId: 1, movementType: "adjustment", quantityChange: 0, stockBefore: 1, stockAfter: 1 }),
    /Invalid stock change/
  );
});

test("the reasons offered to admins are the ones the service accepts", () => {
  assert.deepEqual(
    Object.keys(inventoryService.ADJUST_REASONS).sort(),
    ["count_correction", "damaged", "other", "stock_in", "stock_out"]
  );
});

test("the movement migration is additive, indexed and locked with RLS", () => {
  const sql = read("backend/database/inventory_movements.sql");
  assert.match(sql, /CREATE TABLE IF NOT EXISTS inventory_movements/);
  assert.match(sql, /CHECK \(stock_after = stock_before \+ quantity_change\)/);
  assert.match(sql, /inventory_movements_order_once_idx[\s\S]*WHERE movement_type IN \('order_sale', 'order_restock'\)/);
  assert.match(sql, /ENABLE ROW LEVEL SECURITY/);
  assert.doesNotMatch(sql, /DROP (TABLE|COLUMN)|DELETE FROM|UPDATE inventory_items/i, "forward file never drops or edits stock");
});

test("the rollback renames instead of dropping", () => {
  const sql = read("backend/database/inventory_movements_rollback.sql");
  assert.match(sql, /RENAME TO/);
  assert.doesNotMatch(sql, /DROP TABLE|DELETE FROM/i);
});

test("every stock-changing order path records a movement inside its transaction", () => {
  const src = read("backend/services/orderService.js");
  assert.match(src, /inventoryService\.recordMovement\(client, \{[\s\S]*?movementType: "order_sale"/);
  assert.match(src, /restock\(client, id, user\.id\)/);
  assert.match(src, /'order_restock', 'order_restock'/);
});

test("the inventory routes are admin-only", () => {
  const src = read("backend/routes/inventory.js");
  assert.match(src, /router\.use\(requireAdmin\)/);
  assert.match(src, /\/:id\/movements/);
});

// ---------- database tests (local disposable test database only) ----------

const T = fx.newTracker();
const adminIds = [];
const ADMIN_EMAIL = `inv-admin-${Date.now()}@example.test`;
let admin;
let envBefore = {};
const ENV_KEYS = ["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY", "ORDER_EMAILS_ENABLED", "SHIPPING_FLAT_GBP", "TRACKING_EMAILS_ENABLED"];

before(async () => {
  if (!RUN) return;
  envBefore = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  process.env.STRIPE_SECRET_KEY = "";
  process.env.STRIPE_PUBLISHABLE_KEY = "";
  process.env.ORDER_EMAILS_ENABLED = "false";
  process.env.TRACKING_EMAILS_ENABLED = "false";
  process.env.SHIPPING_FLAT_GBP = "0";
  await db.query(read("backend/database/order_tracking.sql"));
  await db.query(read("backend/database/order_tracking_statuses_and_notifications.sql"));
  await db.query(read("backend/database/order_tracking_email_retries_and_courier.sql"));
  await db.query(read("backend/database/inventory_movements.sql"));
  orderEmails.setSenderForTests(async () => true);
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Stock', 'Admin', $1, '+447700900123', $2, 'admin') RETURNING id`,
    [ADMIN_EMAIL, "x".repeat(60)]
  );
  adminIds.push(Number(r.rows[0].id));
  admin = { id: Number(r.rows[0].id), role: "admin", firstName: "Stock", lastName: "Admin", email: ADMIN_EMAIL };
});

after(async () => {
  if (!RUN) return;
  orderEmails.setSenderForTests(null);
  for (const [k, v] of Object.entries(envBefore)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  await fx.cleanup(T);
  for (const id of adminIds) {
    await db.query("DELETE FROM admin_activity_log WHERE actor_user_id = $1", [id]);
    await db.query("DELETE FROM users WHERE id = $1", [id]);
  }
});

async function stockRow(variantId) {
  const r = await db.query("SELECT id, stock_quantity FROM inventory_items WHERE product_variant_id = $1", [variantId]);
  return r.rows[0];
}

async function movementsFor(itemId) {
  const r = await db.query("SELECT * FROM inventory_movements WHERE inventory_item_id = $1 ORDER BY id", [itemId]);
  return r.rows;
}

async function oneBed(name, stock) {
  const bed = await fx.makeBed(T, {
    name,
    slug: `inv-${name.toLowerCase().replace(/[^a-z]/g, "")}`,
    sizes: [{ value: "Double", label: "Double", price: 500, stock }],
  });
  return { bed, variant: bed.variants[0] };
}

dbTest("a manual stock-in adds stock, writes a movement with before and after, and an audit row", async () => {
  const { variant } = await oneBed("Stock In Bed", 10);
  const before = await stockRow(variant.id);
  await inventoryService.updateInventory(before.id, { adjustBy: 5, reason: "stock_in", note: "PO 12 arrived" }, admin);
  const after = await stockRow(variant.id);
  assert.equal(after.stock_quantity, 15);
  const m = (await movementsFor(before.id)).pop();
  assert.equal(m.movement_type, "adjustment");
  assert.equal(m.reason, "stock_in");
  assert.equal(m.quantity_change, 5);
  assert.equal(m.stock_before, 10);
  assert.equal(m.stock_after, 15);
  assert.equal(m.note, "PO 12 arrived");
  assert.equal(m.actor_user_id, admin.id);
  const audit = await db.query(
    "SELECT action, details FROM admin_activity_log WHERE actor_user_id = $1 AND entity_id = $2 ORDER BY id DESC LIMIT 1",
    [admin.id, before.id]
  );
  assert.equal(audit.rows[0].action, "inventory.adjust");
  assert.deepEqual(audit.rows[0].details, { from: 10, to: 15 });
});

dbTest("taking more stock out than there is is refused and nothing changes", async () => {
  const { variant } = await oneBed("Short Bed", 2);
  const row = await stockRow(variant.id);
  await assert.rejects(
    inventoryService.updateInventory(row.id, { adjustBy: -3, reason: "stock_out" }, admin),
    /cannot go below 0/
  );
  assert.equal((await stockRow(variant.id)).stock_quantity, 2);
  assert.equal((await movementsFor(row.id)).length, 0);
});

dbTest("a stock count sets the exact figure and records only the difference", async () => {
  const { variant } = await oneBed("Count Bed", 4);
  const row = await stockRow(variant.id);
  await inventoryService.updateInventory(row.id, { stockQuantity: 7, reason: "count_correction", note: "Stocktake" }, admin);
  const m = (await movementsFor(row.id)).pop();
  assert.equal(m.quantity_change, 3);
  assert.equal(m.stock_before, 4);
  assert.equal(m.stock_after, 7);
});

dbTest("starting to track stock with stock on hand writes an opening movement", async () => {
  const p = await db.query("INSERT INTO products (name, slug, price, is_active) VALUES ('Opening Bed', $1, 100, TRUE) RETURNING id", [`opening-${Date.now()}`]);
  T.products.push(Number(p.rows[0].id));
  const item = await inventoryService.createInventory(
    { productId: Number(p.rows[0].id), sku: `OPEN-${Date.now()}`, stockQuantity: 6, lowStockThreshold: 2, isActive: true },
    admin
  );
  const rows = await movementsFor(item.id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].movement_type, "opening");
  assert.equal(rows[0].stock_before, 0);
  assert.equal(rows[0].stock_after, 6);
});

dbTest("concurrent adjustments never lose an update and every movement balances", async () => {
  const { variant } = await oneBed("Busy Bed", 20);
  const row = await stockRow(variant.id);
  const attempts = Array.from({ length: 15 }, () =>
    inventoryService.updateInventory(row.id, { adjustBy: -1, reason: "damaged" }, admin)
  );
  await Promise.all(attempts);
  assert.equal((await stockRow(variant.id)).stock_quantity, 5);
  const rows = await movementsFor(row.id);
  assert.equal(rows.length, 15);
  let expected = 20;
  for (const m of rows) {
    assert.equal(m.stock_before, expected, "each movement starts from the previous balance");
    expected = m.stock_after;
  }
  assert.equal(expected, 5);
});

dbTest("placing an order takes stock off and records a sale movement against that order", async () => {
  const { bed, variant } = await oneBed("Sold Bed", 10);
  const row = await stockRow(variant.id);
  const user = await fx.makeShopper(T);
  await fx.addToBasket(bed, user, variant, 3);
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  assert.equal((await stockRow(variant.id)).stock_quantity, 7);
  const sale = (await movementsFor(row.id)).find((m) => m.movement_type === "order_sale");
  assert.equal(sale.quantity_change, -3);
  assert.equal(sale.stock_before, 10);
  assert.equal(sale.stock_after, 7);
  assert.equal(Number(sale.order_id), order.id);
});

dbTest("cancelling an order puts its stock back once and records a restock movement", async () => {
  const { bed, variant } = await oneBed("Restock Bed", 10);
  const row = await stockRow(variant.id);
  const user = await fx.makeShopper(T);
  await fx.addToBasket(bed, user, variant, 2);
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  await orderService.cancelOwnOrder(user, order.id);
  assert.equal((await stockRow(variant.id)).stock_quantity, 10);
  const restocks = (await movementsFor(row.id)).filter((m) => m.movement_type === "order_restock");
  assert.equal(restocks.length, 1);
  assert.equal(restocks[0].quantity_change, 2);
  assert.equal(Number(restocks[0].order_id), order.id);
  await assert.rejects(orderService.cancelOwnOrder(user, order.id));
  assert.equal((await stockRow(variant.id)).stock_quantity, 10, "a second cancel adds nothing");
});

dbTest("the database refuses a second restock for the same order and stock record", async () => {
  const { bed, variant } = await oneBed("Double Restock Bed", 10);
  const row = await stockRow(variant.id);
  const user = await fx.makeShopper(T);
  await fx.addToBasket(bed, user, variant, 1);
  await orderService.placeOrder(user, { shippingAddress: fx.ADDRESS });
  const [order] = await fx.ordersFor(user.id);
  T.orders.push(order.id);
  await orderService.cancelOwnOrder(user, order.id);
  await assert.rejects(
    db.query(
      `INSERT INTO inventory_movements (inventory_item_id, movement_type, reason, quantity_change, stock_before, stock_after, order_id)
       VALUES ($1, 'order_restock', 'order_restock', 1, 10, 11, $2)`,
      [row.id, order.id]
    ),
    (err) => err.code === "23505"
  );
});

dbTest("two shoppers cannot both buy the last units: one order fails and stock never goes negative", async () => {
  const { bed, variant } = await oneBed("Last Bed", 3);
  const row = await stockRow(variant.id);
  const a = await fx.makeShopper(T);
  const b = await fx.makeShopper(T);
  await fx.addToBasket(bed, a, variant, 2);
  await fx.addToBasket(bed, b, variant, 2);
  const results = await Promise.allSettled([
    orderService.placeOrder(a, { shippingAddress: fx.ADDRESS }),
    orderService.placeOrder(b, { shippingAddress: fx.ADDRESS }),
  ]);
  const winners = results.filter((r) => r.status === "fulfilled");
  assert.equal(winners.length, 1, "exactly one order goes through");
  for (const [index, shopper] of [[0, a], [1, b]]) {
    if (results[index].status !== "fulfilled") continue;
    const [o] = await fx.ordersFor(shopper.id);
    T.orders.push(o.id);
  }
  const left = (await stockRow(variant.id)).stock_quantity;
  assert.equal(left, 1);
  assert.ok(left >= 0);
});

dbTest("the admin inventory list finds an out-of-stock record by name, and its counts agree", async () => {
  const adminService = require("../services/adminService");
  const { variant } = await oneBed("Filter Oak Bed", 0);
  const listed = await adminService.listInventory({ search: "Filter Oak", filter: "out", limit: 50, offset: 0 });
  assert.ok(listed.total >= 1);
  assert.ok(listed.items.some((i) => i.productName === "Filter Oak Bed" && i.outOfStock));
  assert.ok(listed.summary.out >= 1);
  assert.ok(listed.summary.tracked >= 1);
  assert.ok(variant.id);
});

dbTest("movement history is newest first and paginated", async () => {
  const { variant } = await oneBed("History Bed", 50);
  const row = await stockRow(variant.id);
  for (let i = 0; i < 3; i += 1) {
    await inventoryService.updateInventory(row.id, { adjustBy: 1, reason: "stock_in" }, admin);
  }
  const page1 = await inventoryService.listMovements(row.id, { limit: 2, offset: 0 });
  const page2 = await inventoryService.listMovements(row.id, { limit: 2, offset: 2 });
  assert.equal(page1.total, 3);
  assert.equal(page1.movements.length, 2);
  assert.equal(page2.movements.length, 1);
  assert.ok(page1.movements[0].createdAt >= page1.movements[1].createdAt);
  assert.equal(page1.movements[0].actorName, "Stock Admin");
});