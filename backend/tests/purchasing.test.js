// Rabbora Living — Phase 5, Module 2: suppliers, purchase orders, goods receiving,
// supplier invoices and the purchasing report.
//
// Pure tests always run. Database tests run only when RUN_DB_TESTS=1 AND
// ORDER_TRACKING_TEST_DB names a database whose name contains "test". Everything
// they create is removed afterwards. No email, SMS or payment is sent.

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

const svc = require("../services/purchasingService");
const db = require("../config/db");
const fx = require("./helpers/order-fixtures");

const dbTest = (name, fn) => {
  if (!RUN) return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
  return test(name, fn);
};

// ---------- pure checks (no database) ----------

test("purchase order statuses are exactly the six the brief asks for", () => {
  assert.deepEqual(svc.PO_STATUSES, ["draft", "submitted", "confirmed", "partially_received", "received", "cancelled"]);
});

test("the purchasing migration is additive, keeps stock untouched and enables RLS on every new table", () => {
  const sql = read("backend/database/purchasing.sql");
  for (const t of ["suppliers", "supplier_products", "purchase_orders", "purchase_order_lines",
                   "purchase_order_receipts", "purchase_order_receipt_lines", "supplier_invoices"]) {
    assert.match(sql, new RegExp(`CREATE TABLE IF NOT EXISTS ${t} `), `${t} is created`);
    assert.match(sql, new RegExp(`ALTER TABLE ${t} ENABLE ROW LEVEL SECURITY`), `${t} has RLS on`);
  }
  assert.match(sql, /CONSTRAINT purchase_order_receipts_once UNIQUE \(purchase_order_id, client_key\)/);
  assert.match(sql, /CHECK \(quantity_received <= quantity_ordered\)/);
  assert.doesNotMatch(sql, /DROP TABLE|DELETE FROM|UPDATE inventory_items/i);
});

test("the purchasing migration replaces the movement-type check by its definition, not its name", () => {
  const sql = read("backend/database/purchasing.sql");
  assert.match(sql, /pg_get_constraintdef\(oid\) ILIKE '%movement_type%'/);
  assert.match(sql, /'purchase_receipt'\)/);
});

test("the purchasing rollback renames instead of dropping", () => {
  const sql = read("backend/database/purchasing_rollback.sql");
  assert.match(sql, /RENAME TO/);
  assert.doesNotMatch(sql, /DROP TABLE|DELETE FROM/i);
});

test("every purchasing route is admin-only", () => {
  const src = read("backend/routes/purchasing.js");
  assert.match(src, /router\.use\(requireAdmin\)/);
  assert.match(src, /router\.post\("\/orders\/:id\/receipts"/);
});

test("the server mounts the purchasing API", () => {
  assert.match(read("backend/server.js"), /app\.use\("\/api\/purchasing", purchasingRoutes\)/);
});

// ---------- database tests (local disposable test database only) ----------

const T = fx.newTracker();
const TAG = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
const adminIds = [];
const supplierIds = [];
let admin;

before(async () => {
  if (!RUN) return;
  await db.query(read("backend/database/inventory_movements.sql"));
  await db.query(read("backend/database/purchasing.sql"));
  const r = await db.query(
    `INSERT INTO users (first_name, last_name, email, phone, password_hash, role)
     VALUES ('Buy', 'Admin', $1, '+447700900123', $2, 'admin') RETURNING id`,
    [`po-admin-${TAG}@example.test`, "x".repeat(60)]
  );
  adminIds.push(Number(r.rows[0].id));
  admin = { id: Number(r.rows[0].id), role: "admin", firstName: "Buy", lastName: "Admin" };
});

after(async () => {
  if (!RUN) return;
  // Purchase rows reference stock records, so remove them before the products.
  for (const id of supplierIds) {
    await db.query("DELETE FROM supplier_invoices WHERE supplier_id = $1", [id]);
    await db.query("DELETE FROM purchase_orders WHERE supplier_id = $1", [id]);
    await db.query("DELETE FROM supplier_products WHERE supplier_id = $1", [id]);
    await db.query("DELETE FROM suppliers WHERE id = $1", [id]);
  }
  await fx.cleanup(T);
  for (const id of adminIds) {
    await db.query("DELETE FROM admin_activity_log WHERE actor_user_id = $1", [id]);
    await db.query("DELETE FROM users WHERE id = $1", [id]);
  }
});

async function newSupplier(label) {
  const s = await svc.createSupplier({ name: `Supplier ${label} ${TAG}`, email: "orders@example.test", isActive: true }, admin);
  supplierIds.push(s.id);
  return s;
}

// A bed size with a tracked stock record, returned with its inventory id.
async function trackedSize(name, stock) {
  const bed = await fx.makeBed(T, { name: `${name} ${TAG}`, slug: `po-${name.toLowerCase().replace(/[^a-z]/g, "")}-${TAG}`.slice(0, 60), sizes: [{ value: "Double", label: "Double", price: 400, stock }] });
  const inv = await db.query("SELECT id FROM inventory_items WHERE product_variant_id = $1", [bed.variants[0].id]);
  return { bed, variant: bed.variants[0], inventoryId: inv.rows[0].id };
}

async function stockOf(inventoryId) {
  return (await db.query("SELECT stock_quantity, last_unit_cost_pence FROM inventory_items WHERE id = $1", [inventoryId])).rows[0];
}

async function confirmedOrder(supplier, lines) {
  const po = await svc.createPurchaseOrder({ supplierId: supplier.id, lines }, admin);
  await svc.submitPurchaseOrder(po.id, admin);
  return svc.confirmPurchaseOrder(po.id, {}, admin);
}

dbTest("a supplier can be created, edited and switched off, and the name must be unique", async () => {
  const s = await newSupplier("Edit");
  const updated = await svc.updateSupplier(s.id, { contactName: "Sam Buyer", paymentTerms: "30 days" }, admin);
  assert.equal(updated.contactName, "Sam Buyer");
  assert.equal(updated.paymentTerms, "30 days");
  const off = await svc.updateSupplier(s.id, { isActive: false }, admin);
  assert.equal(off.isActive, false);
  await assert.rejects(svc.createSupplier({ name: `  supplier edit ${TAG}  ` }, admin), /already exists/);
  const audit = await db.query("SELECT action FROM admin_activity_log WHERE entity_id = $1 AND entity_type = 'supplier' ORDER BY id", [s.id]);
  assert.deepEqual(audit.rows.map((r) => r.action), ["supplier.create", "supplier.update", "supplier.deactivate"]);
});

dbTest("a supplier's price and SKU for a size can be saved and then changed without a second row", async () => {
  const s = await newSupplier("Prices");
  const { bed, variant } = await trackedSize("Priced Bed", 5);
  await svc.saveSupplierProduct(s.id, { productId: bed.productId, productVariantId: variant.id, supplierSku: "SUP-1", unitCostPence: 12000 }, admin);
  await svc.saveSupplierProduct(s.id, { productId: bed.productId, productVariantId: variant.id, supplierSku: "SUP-2", unitCostPence: 13500 }, admin);
  const got = await svc.getSupplier(s.id);
  const rows = got.products.filter((p) => p.productId === bed.productId);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].unitCostPence, 13500);
  assert.equal(rows[0].supplierSku, "SUP-2");
});

dbTest("a size that does not belong to the product is refused", async () => {
  const s = await newSupplier("Mismatch");
  const a = await trackedSize("Mismatch A", 1);
  const b = await trackedSize("Mismatch B", 1);
  await assert.rejects(
    svc.saveSupplierProduct(s.id, { productId: a.bed.productId, productVariantId: b.variant.id, unitCostPence: 100 }, admin),
    /does not belong/
  );
});

dbTest("an order line with no recorded cost is refused: a cost is never invented", async () => {
  const s = await newSupplier("No Cost");
  const { inventoryId } = await trackedSize("No Cost Bed", 1);
  await assert.rejects(
    svc.createPurchaseOrder({ supplierId: s.id, lines: [{ inventoryItemId: inventoryId, quantity: 2 }] }, admin),
    /Enter the unit cost/
  );
});

dbTest("an order line uses the supplier's recorded price when no cost is typed in", async () => {
  const s = await newSupplier("Recorded");
  const { bed, variant, inventoryId } = await trackedSize("Recorded Bed", 1);
  await svc.saveSupplierProduct(s.id, { productId: bed.productId, productVariantId: variant.id, supplierSku: "REC-9", unitCostPence: 9000 }, admin);
  const po = await svc.createPurchaseOrder({ supplierId: s.id, lines: [{ inventoryItemId: inventoryId, quantity: 4 }] }, admin);
  assert.equal(po.status, "draft");
  assert.equal(po.lines[0].unitCostPence, 9000);
  assert.equal(po.lines[0].supplierSku, "REC-9");
  assert.equal(po.totalPence, 36000);
  assert.equal(po.lines[0].quantityOutstanding, 4);
});

dbTest("stock with tracking switched off cannot be ordered", async () => {
  const s = await newSupplier("Off");
  const { inventoryId } = await trackedSize("Off Bed", 1);
  await db.query("UPDATE inventory_items SET is_active = FALSE WHERE id = $1", [inventoryId]);
  await assert.rejects(
    svc.createPurchaseOrder({ supplierId: s.id, lines: [{ inventoryItemId: inventoryId, quantity: 1, unitCostPence: 100 }] }, admin),
    /Turn tracking on/
  );
});

dbTest("a draft can be changed, a submitted order cannot, and an order cannot be left without lines", async () => {
  const s = await newSupplier("Draft");
  const a = await trackedSize("Draft A", 1);
  const b = await trackedSize("Draft B", 1);
  const po = await svc.createPurchaseOrder({ supplierId: s.id, lines: [{ inventoryItemId: a.inventoryId, quantity: 1, unitCostPence: 500 }] }, admin);
  const changed = await svc.updatePurchaseOrder(po.id, { lines: [{ inventoryItemId: b.inventoryId, quantity: 3, unitCostPence: 700 }] }, admin);
  assert.equal(changed.lines.length, 1);
  assert.equal(changed.totalPence, 2100);
  await assert.rejects(svc.updatePurchaseOrder(po.id, { lines: [] }, admin), /Add at least one product/);
  await svc.submitPurchaseOrder(po.id, admin);
  await assert.rejects(svc.updatePurchaseOrder(po.id, { notes: "late" }, admin), /Only a draft/);
  await assert.rejects(svc.submitPurchaseOrder(po.id, admin), /cannot be submitted/);
});

dbTest("statuses move in order and cancelling is only allowed before any goods arrive", async () => {
  const s = await newSupplier("Status");
  const { inventoryId } = await trackedSize("Status Bed", 1);
  const po = await svc.createPurchaseOrder({ supplierId: s.id, lines: [{ inventoryItemId: inventoryId, quantity: 2, unitCostPence: 1000 }] }, admin);
  await assert.rejects(svc.confirmPurchaseOrder(po.id, {}, admin), /cannot be confirmed/);
  const submitted = await svc.submitPurchaseOrder(po.id, admin);
  assert.equal(submitted.status, "submitted");
  const confirmed = await svc.confirmPurchaseOrder(po.id, { supplierReference: "SO-77" }, admin);
  assert.equal(confirmed.status, "confirmed");
  assert.equal(confirmed.supplierReference, "SO-77");
  const cancelled = await svc.cancelPurchaseOrder(po.id, admin);
  assert.equal(cancelled.status, "cancelled");
});

dbTest("a partial delivery adds only what arrived, then the rest completes the order", async () => {
  const s = await newSupplier("Partial");
  const { inventoryId } = await trackedSize("Partial Bed", 5);
  const po = await confirmedOrder(s, [{ inventoryItemId: inventoryId, quantity: 10, unitCostPence: 2500 }]);
  const lineId = po.lines[0].id;
  const first = await svc.receivePurchaseOrder(po.id, { clientKey: `first-${TAG}`, deliveryReference: "DN-1", lines: [{ lineId, quantity: 4 }] }, admin);
  assert.equal(first.status, "partially_received");
  assert.equal(first.lines[0].quantityReceived, 4);
  assert.equal((await stockOf(inventoryId)).stock_quantity, 9, "5 on hand + 4 arrived");
  const second = await svc.receivePurchaseOrder(po.id, { clientKey: `second-${TAG}`, lines: [{ lineId, quantity: 6 }] }, admin);
  assert.equal(second.status, "received");
  assert.ok(second.completedAt);
  assert.equal((await stockOf(inventoryId)).stock_quantity, 15, "every received unit counted exactly once");
  assert.equal((await stockOf(inventoryId)).last_unit_cost_pence, 2500, "the receipt records the cost");
  const moves = await db.query(
    "SELECT quantity_change, purchase_order_id, movement_type FROM inventory_movements WHERE inventory_item_id = $1 AND movement_type = 'purchase_receipt' ORDER BY id",
    [inventoryId]
  );
  assert.deepEqual(moves.rows.map((m) => m.quantity_change), [4, 6]);
  assert.ok(moves.rows.every((m) => Number(m.purchase_order_id) === po.id));
});

dbTest("more than is still due cannot be received, and nothing changes", async () => {
  const s = await newSupplier("Over");
  const { inventoryId } = await trackedSize("Over Bed", 0);
  const po = await confirmedOrder(s, [{ inventoryItemId: inventoryId, quantity: 3, unitCostPence: 100 }]);
  await assert.rejects(
    svc.receivePurchaseOrder(po.id, { clientKey: `over-${TAG}`, lines: [{ lineId: po.lines[0].id, quantity: 4 }] }, admin),
    /Only 3 of/
  );
  assert.equal((await stockOf(inventoryId)).stock_quantity, 0);
});

dbTest("the same delivery submitted twice is recorded once", async () => {
  const s = await newSupplier("Twice");
  const { inventoryId } = await trackedSize("Twice Bed", 0);
  const po = await confirmedOrder(s, [{ inventoryItemId: inventoryId, quantity: 10, unitCostPence: 100 }]);
  const key = `double-${TAG}`;
  const body = { clientKey: key, lines: [{ lineId: po.lines[0].id, quantity: 5 }] };
  await svc.receivePurchaseOrder(po.id, body, admin);
  await assert.rejects(svc.receivePurchaseOrder(po.id, body, admin), /already recorded/);
  assert.equal((await stockOf(inventoryId)).stock_quantity, 5, "stock went up once, not twice");
});

dbTest("two deliveries that race for the same outstanding units: only one is recorded", async () => {
  const s = await newSupplier("Race");
  const { inventoryId } = await trackedSize("Race Bed", 0);
  const po = await confirmedOrder(s, [{ inventoryItemId: inventoryId, quantity: 6, unitCostPence: 100 }]);
  const lineId = po.lines[0].id;
  const results = await Promise.allSettled([
    svc.receivePurchaseOrder(po.id, { clientKey: `race-a-${TAG}`, lines: [{ lineId, quantity: 6 }] }, admin),
    svc.receivePurchaseOrder(po.id, { clientKey: `race-b-${TAG}`, lines: [{ lineId, quantity: 6 }] }, admin),
  ]);
  assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
  assert.equal((await stockOf(inventoryId)).stock_quantity, 6);
});

dbTest("goods have arrived, so the order can no longer be cancelled", async () => {
  const s = await newSupplier("Late Cancel");
  const { inventoryId } = await trackedSize("Late Cancel Bed", 0);
  const po = await confirmedOrder(s, [{ inventoryItemId: inventoryId, quantity: 2, unitCostPence: 100 }]);
  await svc.receivePurchaseOrder(po.id, { clientKey: `late-${TAG}`, lines: [{ lineId: po.lines[0].id, quantity: 1 }] }, admin);
  await assert.rejects(svc.cancelPurchaseOrder(po.id, admin), /cannot be cancelled/);
});

dbTest("an invoice number is unique per supplier, and its purchase order must belong to that supplier", async () => {
  const s = await newSupplier("Invoice");
  const other = await newSupplier("Invoice Other");
  const { inventoryId } = await trackedSize("Invoice Bed", 0);
  const po = await confirmedOrder(s, [{ inventoryItemId: inventoryId, quantity: 1, unitCostPence: 100 }]);
  const base = { supplierId: s.id, invoiceNumber: `INV-${TAG}`, invoiceDate: "2026-12-01", amountPence: 9900, purchaseOrderId: po.id };
  await svc.recordSupplierInvoice(base, admin);
  await assert.rejects(svc.recordSupplierInvoice(base, admin), /already has an invoice/);
  await assert.rejects(
    svc.recordSupplierInvoice({ ...base, supplierId: other.id, invoiceNumber: "X-1" }, admin),
    /does not belong to the chosen supplier/
  );
});

dbTest("the report shows ordered, received and invoiced values and the on-time rate", async () => {
  const s = await newSupplier("Report");
  const { inventoryId } = await trackedSize("Report Bed", 0);
  const po = await svc.createPurchaseOrder({
    supplierId: s.id, expectedDate: "2026-01-01",
    lines: [{ inventoryItemId: inventoryId, quantity: 4, unitCostPence: 1000 }],
  }, admin);
  await svc.submitPurchaseOrder(po.id, admin);
  await svc.confirmPurchaseOrder(po.id, {}, admin);
  await svc.receivePurchaseOrder(po.id, { clientKey: `report-${TAG}`, lines: [{ lineId: po.lines[0].id, quantity: 4 }] }, admin);
  await svc.recordSupplierInvoice({ supplierId: s.id, invoiceNumber: `RPT-${TAG}`, invoiceDate: "2026-02-01", amountPence: 4000 }, admin);
  const report = await svc.purchasingReport({});
  const row = report.suppliers.find((r) => r.supplierId === s.id);
  assert.equal(row.orders, 1);
  assert.equal(row.completedOrders, 1);
  assert.equal(row.onTimeRate, 0, "received after the expected date is not on time");
  assert.equal(row.unitsOrdered, 4);
  assert.equal(row.unitsReceived, 4);
  assert.equal(row.fillRate, 100);
  assert.equal(row.orderedValue, 40);
  assert.equal(row.receivedValue, 40);
  assert.equal(row.invoicedValue, 40);
});