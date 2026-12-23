// Rabbora Living — suppliers, purchase orders, goods receiving and supplier invoices (admin).
//
// Rules this file keeps:
//   * Money is stored in whole pence (integers). Nothing here invents a cost:
//     a purchase line needs a unit cost, taken from the supplier's price or typed in.
//   * A purchase order line can only be made for a stock record that is tracked,
//     so received goods always land on a real stock record.
//   * Receiving runs in ONE transaction: the purchase order and its lines are
//     locked, each received quantity is checked against what is still outstanding,
//     stock goes up once per line, and one movement is written per line.
//   * Each delivery carries a client key. The same key can only be recorded once
//     for a purchase order (database unique index), so a double-submit adds no stock.
//   * Every change is written to admin_activity_log in the same transaction.

const db = require("../config/db");
const { withTransaction } = require("../utils/transaction");
const { recordAdminAction } = require("./adminActivityService");
const inventoryService = require("./inventoryService");
const { notFound, badRequest, conflict } = require("../utils/AppError");

const PO_STATUSES = ["draft", "submitted", "confirmed", "partially_received", "received", "cancelled"];
const OPEN_STATUSES = ["draft", "submitted", "confirmed"];

const money = (pence) => (pence === null || pence === undefined ? null : Number(pence) / 100);

// ---------- suppliers ----------

function formatSupplier(r) {
  return {
    id: r.id,
    name: r.name,
    contactName: r.contact_name,
    email: r.email,
    phone: r.phone,
    address: r.address,
    accountReference: r.account_reference,
    paymentTerms: r.payment_terms,
    notes: r.notes,
    isActive: r.is_active,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

async function listSuppliers({ search, active, limit, offset }) {
  const where = [];
  const params = [];
  if (active !== undefined) { params.push(active); where.push(`is_active = $${params.length}`); }
  if (search) {
    params.push(`%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(`(name ILIKE $${params.length} OR contact_name ILIKE $${params.length} OR email ILIKE $${params.length} OR account_reference ILIKE $${params.length})`);
  }
  params.push(limit, offset);
  const r = await db.query(
    `SELECT *, COUNT(*) OVER () AS total_count FROM suppliers
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY name
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return {
    total: r.rows[0] ? Number(r.rows[0].total_count) : 0,
    suppliers: r.rows.map(formatSupplier),
  };
}

async function getSupplier(id) {
  const r = await db.query("SELECT * FROM suppliers WHERE id = $1", [id]);
  if (!r.rows[0]) throw notFound("Supplier not found.");
  const products = await db.query(
    `SELECT sp.*, p.name AS product_name, v.option_label
       FROM supplier_products sp
       JOIN products p ON p.id = sp.product_id
       LEFT JOIN product_variants v ON v.id = sp.product_variant_id
      WHERE sp.supplier_id = $1
      ORDER BY p.name, sp.product_variant_id NULLS FIRST`,
    [id]
  );
  return {
    ...formatSupplier(r.rows[0]),
    products: products.rows.map((p) => ({
      id: p.id,
      productId: p.product_id,
      productVariantId: p.product_variant_id,
      productName: p.product_name,
      sizeLabel: p.option_label || null,
      supplierSku: p.supplier_sku,
      unitCostPence: p.unit_cost_pence,
      unitCost: money(p.unit_cost_pence),
      isActive: p.is_active,
    })),
  };
}

// Name must be unique (case and spacing ignored). The unique index enforces it.
async function saveSupplierRow(client, sql, params) {
  try {
    return await client.query(sql, params);
  } catch (err) {
    if (err.code === "23505") throw conflict("DUPLICATE_SUPPLIER", "A supplier with this name already exists.");
    throw err;
  }
}

async function createSupplier(d, actor) {
  const id = await withTransaction(async (client) => {
    const r = await saveSupplierRow(
      client,
      `INSERT INTO suppliers (name, contact_name, email, phone, address, account_reference, payment_terms, notes, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING id`,
      [d.name, d.contactName || null, d.email || null, d.phone || null, d.address || null,
       d.accountReference || null, d.paymentTerms || null, d.notes || null, d.isActive === undefined ? true : d.isActive]
    );
    await recordAdminAction(client, { actorId: actor && actor.id, action: "supplier.create", entityType: "supplier", entityId: r.rows[0].id, details: {} });
    return r.rows[0].id;
  });
  return getSupplier(id);
}

// Only the fields sent are changed. Deactivating (isActive: false) keeps the history.
async function updateSupplier(id, d, actor) {
  const map = {
    name: "name", contactName: "contact_name", email: "email", phone: "phone", address: "address",
    accountReference: "account_reference", paymentTerms: "payment_terms", notes: "notes", isActive: "is_active",
  };
  const sets = [];
  const params = [];
  for (const [key, col] of Object.entries(map)) {
    if (d[key] !== undefined) { params.push(d[key]); sets.push(`${col} = $${params.length}`); }
  }
  if (!sets.length) throw badRequest("Nothing to update.");
  await withTransaction(async (client) => {
    const cur = await client.query("SELECT id, is_active FROM suppliers WHERE id = $1 FOR UPDATE", [id]);
    if (!cur.rows[0]) throw notFound("Supplier not found.");
    params.push(id);
    await saveSupplierRow(client, `UPDATE suppliers SET ${sets.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = $${params.length}`, params);
    const action = d.isActive === false && cur.rows[0].is_active ? "supplier.deactivate"
      : d.isActive === true && !cur.rows[0].is_active ? "supplier.reactivate" : "supplier.update";
    await recordAdminAction(client, { actorId: actor && actor.id, action, entityType: "supplier", entityId: id, details: {} });
  });
  return getSupplier(id);
}

// Sets the price and SKU a supplier uses for one product (or one size).
async function saveSupplierProduct(supplierId, d, actor) {
  const sup = await db.query("SELECT id FROM suppliers WHERE id = $1", [supplierId]);
  if (!sup.rows[0]) throw notFound("Supplier not found.");
  const p = await db.query("SELECT id FROM products WHERE id = $1", [d.productId]);
  if (!p.rows[0]) throw notFound("Product not found.");
  if (d.productVariantId) {
    const v = await db.query("SELECT id FROM product_variants WHERE id = $1 AND product_id = $2", [d.productVariantId, d.productId]);
    if (!v.rows[0]) throw badRequest("This size does not belong to this product.");
  }
  await withTransaction(async (client) => {
    const existing = await client.query(
      `SELECT id FROM supplier_products
        WHERE supplier_id = $1 AND product_id = $2
          AND product_variant_id IS NOT DISTINCT FROM $3::int FOR UPDATE`,
      [supplierId, d.productId, d.productVariantId || null]
    );
    const cost = d.unitCostPence;
    if (existing.rows[0]) {
      await client.query(
        `UPDATE supplier_products SET supplier_sku = $1, unit_cost_pence = $2, is_active = $3, updated_at = CURRENT_TIMESTAMP WHERE id = $4`,
        [d.supplierSku || null, cost, d.isActive === undefined ? true : d.isActive, existing.rows[0].id]
      );
    } else {
      await client.query(
        `INSERT INTO supplier_products (supplier_id, product_id, product_variant_id, supplier_sku, unit_cost_pence, is_active)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [supplierId, d.productId, d.productVariantId || null, d.supplierSku || null, cost, d.isActive === undefined ? true : d.isActive]
      );
    }
    await recordAdminAction(client, { actorId: actor && actor.id, action: "supplier.price", entityType: "supplier", entityId: supplierId, details: {} });
  });
  return getSupplier(supplierId);
}

// ---------- purchase orders ----------

function formatPo(r) {
  return {
    id: r.id,
    poNumber: r.po_number,
    supplierId: r.supplier_id,
    supplierName: r.supplier_name || null,
    status: r.status,
    expectedDate: r.expected_date,
    supplierReference: r.supplier_reference,
    notes: r.notes,
    total: money(r.total_pence),
    totalPence: r.total_pence,
    submittedAt: r.submitted_at,
    confirmedAt: r.confirmed_at,
    completedAt: r.completed_at,
    cancelledAt: r.cancelled_at,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function formatLine(l) {
  return {
    id: Number(l.id),
    inventoryItemId: l.inventory_item_id,
    productId: l.product_id,
    productVariantId: l.product_variant_id,
    productName: l.product_name,
    sizeLabel: l.size_label,
    supplierSku: l.supplier_sku,
    quantityOrdered: l.quantity_ordered,
    quantityReceived: l.quantity_received,
    quantityOutstanding: l.quantity_ordered - l.quantity_received,
    unitCost: money(l.unit_cost_pence),
    unitCostPence: l.unit_cost_pence,
    lineTotal: money(l.line_total_pence),
  };
}

async function listPurchaseOrders({ status, supplierId, search, limit, offset }) {
  const where = [];
  const params = [];
  if (status) { params.push(status); where.push(`po.status = $${params.length}`); }
  if (supplierId) { params.push(supplierId); where.push(`po.supplier_id = $${params.length}`); }
  if (search) {
    params.push(`%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    where.push(`(po.po_number ILIKE $${params.length} OR po.supplier_reference ILIKE $${params.length} OR s.name ILIKE $${params.length})`);
  }
  params.push(limit, offset);
  const r = await db.query(
    `SELECT po.*, s.name AS supplier_name, COUNT(*) OVER () AS total_count
       FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id
      ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY po.created_at DESC, po.id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return {
    total: r.rows[0] ? Number(r.rows[0].total_count) : 0,
    orders: r.rows.map(formatPo),
  };
}

async function getPurchaseOrder(id) {
  const r = await db.query(
    `SELECT po.*, s.name AS supplier_name FROM purchase_orders po JOIN suppliers s ON s.id = po.supplier_id WHERE po.id = $1`,
    [id]
  );
  if (!r.rows[0]) throw notFound("Purchase order not found.");
  const lines = await db.query("SELECT * FROM purchase_order_lines WHERE purchase_order_id = $1 ORDER BY id", [id]);
  const receipts = await db.query(
    `SELECT rc.id, rc.delivery_reference, rc.note, rc.received_at, u.first_name AS actor_first_name,
            (SELECT COALESCE(json_agg(json_build_object('lineId', rl.purchase_order_line_id, 'quantity', rl.quantity_received)), '[]'::json)
               FROM purchase_order_receipt_lines rl WHERE rl.receipt_id = rc.id) AS lines
       FROM purchase_order_receipts rc
       LEFT JOIN users u ON u.id = rc.created_by
      WHERE rc.purchase_order_id = $1
      ORDER BY rc.received_at, rc.id`,
    [id]
  );
  const invoices = await db.query(
    `SELECT id, invoice_number, invoice_date, due_date, amount_pence, notes FROM supplier_invoices
      WHERE purchase_order_id = $1 ORDER BY invoice_date, id`,
    [id]
  );
  return {
    ...formatPo(r.rows[0]),
    lines: lines.rows.map(formatLine),
    receipts: receipts.rows.map((rc) => ({
      id: rc.id,
      deliveryReference: rc.delivery_reference,
      note: rc.note,
      receivedAt: rc.received_at,
      receivedBy: rc.actor_first_name || null,
      lines: rc.lines,
    })),
    invoices: invoices.rows.map((i) => ({
      id: i.id,
      invoiceNumber: i.invoice_number,
      invoiceDate: i.invoice_date,
      dueDate: i.due_date,
      amount: money(i.amount_pence),
      amountPence: i.amount_pence,
      notes: i.notes,
    })),
  };
}

// Builds the lines for a purchase order. Each line names a tracked stock record.
// The unit cost comes from the line, or else from the supplier's recorded price.
// If neither exists the order is refused: a cost is never invented.
async function buildLines(client, supplierId, lines) {
  if (!Array.isArray(lines) || !lines.length) throw badRequest("Add at least one product to the order.");
  if (lines.length > 100) throw badRequest("A purchase order can have at most 100 lines.");
  const out = [];
  for (const line of lines) {
    const inv = await client.query(
      `SELECT i.id, i.product_id, i.product_variant_id, i.is_active, p.name AS product_name, v.option_label
         FROM inventory_items i
         JOIN products p ON p.id = i.product_id
         LEFT JOIN product_variants v ON v.id = i.product_variant_id
        WHERE i.id = $1`,
      [line.inventoryItemId]
    );
    const item = inv.rows[0];
    if (!item) throw notFound("A stock record on this order no longer exists.");
    if (!item.is_active) throw badRequest(`Turn tracking on for "${item.product_name}" before ordering it.`);
    const sp = await client.query(
      `SELECT unit_cost_pence, supplier_sku FROM supplier_products
        WHERE supplier_id = $1 AND product_id = $2 AND is_active = TRUE
          AND product_variant_id IS NOT DISTINCT FROM $3::int`,
      [supplierId, item.product_id, item.product_variant_id]
    );
    const supplierPrice = sp.rows[0] || null;
    const unitCost = line.unitCostPence !== undefined ? line.unitCostPence : supplierPrice && supplierPrice.unit_cost_pence;
    if (unitCost === undefined || unitCost === null) {
      throw badRequest(`Enter the unit cost for "${item.product_name}". No price is recorded for this supplier yet.`);
    }
    out.push({
      inventoryItemId: item.id,
      productId: item.product_id,
      productVariantId: item.product_variant_id,
      productName: item.product_name,
      sizeLabel: item.option_label || null,
      supplierSku: supplierPrice ? supplierPrice.supplier_sku : null,
      quantity: line.quantity,
      unitCostPence: unitCost,
      lineTotalPence: unitCost * line.quantity,
    });
  }
  return out;
}

async function insertLines(client, poId, lines) {
  for (const l of lines) {
    await client.query(
      `INSERT INTO purchase_order_lines
         (purchase_order_id, inventory_item_id, product_id, product_variant_id, product_name, size_label,
          supplier_sku, quantity_ordered, quantity_received, unit_cost_pence, line_total_pence)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $9, $10)`,
      [poId, l.inventoryItemId, l.productId, l.productVariantId, l.productName, l.sizeLabel,
       l.supplierSku, l.quantity, l.unitCostPence, l.lineTotalPence]
    );
  }
}

async function refreshTotal(client, poId) {
  await client.query(
    `UPDATE purchase_orders SET total_pence = COALESCE((SELECT SUM(line_total_pence) FROM purchase_order_lines WHERE purchase_order_id = $1), 0),
            updated_at = CURRENT_TIMESTAMP WHERE id = $1`,
    [poId]
  );
}

async function createPurchaseOrder(d, actor) {
  const id = await withTransaction(async (client) => {
    const sup = await client.query("SELECT id, is_active FROM suppliers WHERE id = $1", [d.supplierId]);
    if (!sup.rows[0]) throw notFound("Supplier not found.");
    if (!sup.rows[0].is_active) throw badRequest("This supplier is switched off. Turn it on before ordering.");
    const lines = await buildLines(client, d.supplierId, d.lines);
    const r = await client.query(
      `INSERT INTO purchase_orders (supplier_id, status, expected_date, supplier_reference, notes, created_by)
       VALUES ($1, 'draft', $2, $3, $4, $5) RETURNING id, po_number`,
      [d.supplierId, d.expectedDate || null, d.supplierReference || null, d.notes || null, actor && actor.id]
    );
    const poId = r.rows[0].id;
    await insertLines(client, poId, lines);
    await refreshTotal(client, poId);
    await recordAdminAction(client, { actorId: actor && actor.id, action: "purchase_order.create", entityType: "purchase_order", entityId: poId, details: { count: lines.length } });
    return poId;
  });
  return getPurchaseOrder(id);
}

// Only a draft can be changed. Sending lines replaces them all.
async function updatePurchaseOrder(id, d, actor) {
  await withTransaction(async (client) => {
    const cur = await client.query("SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE", [id]);
    const po = cur.rows[0];
    if (!po) throw notFound("Purchase order not found.");
    if (po.status !== "draft") throw conflict("INVALID_STATUS", "Only a draft purchase order can be changed.");
    const sets = [];
    const params = [];
    if (d.expectedDate !== undefined) { params.push(d.expectedDate); sets.push(`expected_date = $${params.length}`); }
    if (d.supplierReference !== undefined) { params.push(d.supplierReference); sets.push(`supplier_reference = $${params.length}`); }
    if (d.notes !== undefined) { params.push(d.notes); sets.push(`notes = $${params.length}`); }
    if (sets.length) {
      params.push(id);
      await client.query(`UPDATE purchase_orders SET ${sets.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = $${params.length}`, params);
    }
    if (d.lines !== undefined) {
      const lines = await buildLines(client, po.supplier_id, d.lines);
      await client.query("DELETE FROM purchase_order_lines WHERE purchase_order_id = $1", [id]);
      await insertLines(client, id, lines);
      await refreshTotal(client, id);
    }
    await recordAdminAction(client, { actorId: actor && actor.id, action: "purchase_order.update", entityType: "purchase_order", entityId: id, details: {} });
  });
  return getPurchaseOrder(id);
}

// Moves a purchase order to its next status. Each step checks the current status.
async function moveStatus(id, actor, { from, to, action, extra = {}, check }) {
  await withTransaction(async (client) => {
    const cur = await client.query("SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE", [id]);
    const po = cur.rows[0];
    if (!po) throw notFound("Purchase order not found.");
    if (!from.includes(po.status)) throw conflict("INVALID_STATUS", `This purchase order is ${po.status.replace(/_/g, " ")} and cannot be ${action.label}.`);
    if (check) await check(client, po);
    const sets = ["status = $1", "updated_at = CURRENT_TIMESTAMP"];
    const params = [to];
    for (const [col, val] of Object.entries(extra)) {
      params.push(val);
      sets.push(`${col} = $${params.length}`);
    }
    params.push(id);
    await client.query(`UPDATE purchase_orders SET ${sets.join(", ")} WHERE id = $${params.length}`, params);
    await recordAdminAction(client, {
      actorId: actor && actor.id, action: action.code, entityType: "purchase_order", entityId: id,
      details: { from: po.status, to },
    });
  });
  return getPurchaseOrder(id);
}

async function submitPurchaseOrder(id, actor) {
  return moveStatus(id, actor, {
    from: ["draft"], to: "submitted", action: { code: "purchase_order.submit", label: "submitted" },
    extra: { submitted_at: new Date() },
    check: async (client) => {
      const n = await client.query("SELECT COUNT(*)::int AS n FROM purchase_order_lines WHERE purchase_order_id = $1", [id]);
      if (!n.rows[0].n) throw badRequest("Add at least one product before submitting.");
    },
  });
}

async function confirmPurchaseOrder(id, d, actor) {
  return moveStatus(id, actor, {
    from: ["submitted"], to: "confirmed", action: { code: "purchase_order.confirm", label: "confirmed" },
    extra: { confirmed_at: new Date(), ...(d.supplierReference !== undefined ? { supplier_reference: d.supplierReference || null } : {}) },
  });
}

async function cancelPurchaseOrder(id, actor) {
  return moveStatus(id, actor, {
    from: OPEN_STATUSES, to: "cancelled", action: { code: "purchase_order.cancel", label: "cancelled" },
    extra: { cancelled_at: new Date() },
    check: async (client) => {
      const r = await client.query("SELECT COALESCE(SUM(quantity_received), 0)::int AS got FROM purchase_order_lines WHERE purchase_order_id = $1", [id]);
      if (r.rows[0].got > 0) throw conflict("INVALID_STATUS", "Goods have already arrived on this order, so it cannot be cancelled.");
    },
  });
}

// Records one delivery (partial or complete). Stock goes up exactly once per line.
async function receivePurchaseOrder(id, d, actor) {
  await withTransaction(async (client) => {
    const cur = await client.query("SELECT * FROM purchase_orders WHERE id = $1 FOR UPDATE", [id]);
    const po = cur.rows[0];
    if (!po) throw notFound("Purchase order not found.");
    if (!["confirmed", "partially_received"].includes(po.status)) {
      throw conflict("INVALID_STATUS", "Goods can only be received on a confirmed purchase order.");
    }
    const requested = new Map();
    for (const row of d.lines) {
      if (requested.has(row.lineId)) throw badRequest("Each product can appear only once in a delivery.");
      requested.set(row.lineId, row.quantity);
    }
    const lines = (await client.query(
      "SELECT * FROM purchase_order_lines WHERE purchase_order_id = $1 ORDER BY id FOR UPDATE",
      [id]
    )).rows;
    const byId = new Map(lines.map((l) => [Number(l.id), l]));
    const toReceive = [];
    for (const [lineId, qty] of requested) {
      const line = byId.get(Number(lineId));
      if (!line) throw badRequest("A line in this delivery does not belong to this purchase order.");
      const outstanding = line.quantity_ordered - line.quantity_received;
      if (qty > outstanding) {
        throw badRequest(`Only ${outstanding} of "${line.product_name}" ${outstanding === 1 ? "is" : "are"} still due.`);
      }
      if (!line.inventory_item_id) throw conflict("INVALID_STATUS", `The stock record for "${line.product_name}" was removed, so this line cannot be received.`);
      toReceive.push({ line, qty });
    }
    if (!toReceive.length) throw badRequest("Enter a quantity for at least one product.");

    // The client key makes a repeated submit fail here, before any stock changes.
    let receiptId;
    try {
      const rc = await client.query(
        `INSERT INTO purchase_order_receipts (purchase_order_id, client_key, delivery_reference, note, created_by)
         VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [id, d.clientKey, d.deliveryReference || null, d.note || null, actor && actor.id]
      );
      receiptId = rc.rows[0].id;
    } catch (err) {
      if (err.code === "23505") throw conflict("DUPLICATE_RECEIPT", "This delivery was already recorded. Nothing was changed.");
      throw err;
    }

    for (const { line, qty } of toReceive) {
      const upd = await client.query(
        `UPDATE inventory_items SET stock_quantity = stock_quantity + $1, last_unit_cost_pence = $2, updated_at = CURRENT_TIMESTAMP
          WHERE id = $3 RETURNING stock_quantity`,
        [qty, line.unit_cost_pence, line.inventory_item_id]
      );
      const after = upd.rows[0].stock_quantity;
      await inventoryService.recordMovement(client, {
        inventoryItemId: line.inventory_item_id,
        movementType: "purchase_receipt",
        reason: "goods_received",
        quantityChange: qty,
        stockBefore: after - qty,
        stockAfter: after,
        note: d.deliveryReference ? `Delivery ${d.deliveryReference}` : `Purchase order ${po.po_number}`,
        actorUserId: actor && actor.id,
        purchaseOrderId: id,
      });
      await client.query(
        "UPDATE purchase_order_lines SET quantity_received = quantity_received + $1 WHERE id = $2",
        [qty, line.id]
      );
      await client.query(
        "INSERT INTO purchase_order_receipt_lines (receipt_id, purchase_order_line_id, quantity_received) VALUES ($1, $2, $3)",
        [receiptId, line.id, qty]
      );
    }

    const left = await client.query(
      "SELECT COUNT(*)::int AS n FROM purchase_order_lines WHERE purchase_order_id = $1 AND quantity_received < quantity_ordered",
      [id]
    );
    const complete = left.rows[0].n === 0;
    await client.query(
      `UPDATE purchase_orders
          SET status = $1,
              completed_at = CASE WHEN $2::boolean THEN CURRENT_TIMESTAMP ELSE completed_at END,
              updated_at = CURRENT_TIMESTAMP
        WHERE id = $3`,
      [complete ? "received" : "partially_received", complete, id]
    );
    await recordAdminAction(client, {
      actorId: actor && actor.id, action: "purchase_order.receive", entityType: "purchase_order", entityId: id,
      details: { count: toReceive.length, to: complete ? "received" : "partially_received" },
    });
  });
  return getPurchaseOrder(id);
}

// ---------- supplier invoices ----------

async function recordSupplierInvoice(d, actor) {
  const sup = await db.query("SELECT id FROM suppliers WHERE id = $1", [d.supplierId]);
  if (!sup.rows[0]) throw notFound("Supplier not found.");
  if (d.purchaseOrderId) {
    const po = await db.query("SELECT id FROM purchase_orders WHERE id = $1 AND supplier_id = $2", [d.purchaseOrderId, d.supplierId]);
    if (!po.rows[0]) throw badRequest("This purchase order does not belong to the chosen supplier.");
  }
  let invoiceId;
  await withTransaction(async (client) => {
    try {
      const r = await client.query(
        `INSERT INTO supplier_invoices (supplier_id, purchase_order_id, invoice_number, invoice_date, due_date, amount_pence, notes, created_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [d.supplierId, d.purchaseOrderId || null, d.invoiceNumber, d.invoiceDate, d.dueDate || null,
         d.amountPence, d.notes || null, actor && actor.id]
      );
      invoiceId = r.rows[0].id;
    } catch (err) {
      if (err.code === "23505") throw conflict("DUPLICATE_INVOICE", "This supplier already has an invoice with this number.");
      throw err;
    }
    await recordAdminAction(client, { actorId: actor && actor.id, action: "supplier_invoice.create", entityType: "supplier_invoice", entityId: invoiceId, details: {} });
  });
  return { id: invoiceId };
}

async function listSupplierInvoices({ supplierId, limit, offset }) {
  const params = [];
  let where = "";
  if (supplierId) { params.push(supplierId); where = `WHERE si.supplier_id = $${params.length}`; }
  params.push(limit, offset);
  const r = await db.query(
    `SELECT si.*, s.name AS supplier_name, po.po_number, COUNT(*) OVER () AS total_count
       FROM supplier_invoices si
       JOIN suppliers s ON s.id = si.supplier_id
       LEFT JOIN purchase_orders po ON po.id = si.purchase_order_id
       ${where}
      ORDER BY si.invoice_date DESC, si.id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return {
    total: r.rows[0] ? Number(r.rows[0].total_count) : 0,
    invoices: r.rows.map((i) => ({
      id: i.id,
      supplierId: i.supplier_id,
      supplierName: i.supplier_name,
      purchaseOrderId: i.purchase_order_id,
      poNumber: i.po_number || null,
      invoiceNumber: i.invoice_number,
      invoiceDate: i.invoice_date,
      dueDate: i.due_date,
      amount: money(i.amount_pence),
      notes: i.notes,
    })),
  };
}

// ---------- supplier performance and purchasing report ----------
// from / to are YYYY-MM-DD (inclusive) on the purchase order's created date.

async function purchasingReport({ from, to }) {
  const params = [from || null, to || null];
  const dateWhere = "($1::date IS NULL OR po.created_at >= $1::date) AND ($2::date IS NULL OR po.created_at < $2::date + 1)";
  const bySupplier = await db.query(
    `SELECT s.id AS supplier_id, s.name, s.is_active,
            COUNT(po.id) FILTER (WHERE po.status <> 'cancelled')::int AS orders,
            COUNT(po.id) FILTER (WHERE po.status = 'received')::int AS completed_orders,
            COUNT(po.id) FILTER (WHERE po.status = 'received' AND po.expected_date IS NOT NULL)::int AS with_expected_date,
            COUNT(po.id) FILTER (WHERE po.status = 'received' AND po.expected_date IS NOT NULL
                                    AND po.completed_at::date <= po.expected_date)::int AS on_time,
            COALESCE(SUM(po.total_pence) FILTER (WHERE po.status <> 'cancelled'), 0)::bigint AS ordered_pence
       FROM suppliers s
       LEFT JOIN purchase_orders po ON po.supplier_id = s.id AND ${dateWhere}
      GROUP BY s.id, s.name, s.is_active
      ORDER BY s.name`,
    params
  );
  const units = await db.query(
    `SELECT po.supplier_id,
            COALESCE(SUM(l.quantity_ordered), 0)::int AS units_ordered,
            COALESCE(SUM(l.quantity_received), 0)::int AS units_received,
            COALESCE(SUM(l.quantity_received * l.unit_cost_pence), 0)::bigint AS received_pence
       FROM purchase_orders po JOIN purchase_order_lines l ON l.purchase_order_id = po.id
      WHERE po.status <> 'cancelled' AND ${dateWhere}
      GROUP BY po.supplier_id`,
    params
  );
  const invoices = await db.query(
    `SELECT supplier_id, COALESCE(SUM(amount_pence), 0)::bigint AS invoiced_pence, COUNT(*)::int AS invoice_count
       FROM supplier_invoices
      WHERE ($1::date IS NULL OR invoice_date >= $1::date) AND ($2::date IS NULL OR invoice_date <= $2::date)
      GROUP BY supplier_id`,
    params
  );
  const u = new Map(units.rows.map((r) => [r.supplier_id, r]));
  const inv = new Map(invoices.rows.map((r) => [r.supplier_id, r]));
  const rows = bySupplier.rows.map((s) => {
    const un = u.get(s.supplier_id) || { units_ordered: 0, units_received: 0, received_pence: 0 };
    const iv = inv.get(s.supplier_id) || { invoiced_pence: 0, invoice_count: 0 };
    return {
      supplierId: s.supplier_id,
      supplierName: s.name,
      active: s.is_active,
      orders: s.orders,
      completedOrders: s.completed_orders,
      onTimeRate: s.with_expected_date ? Math.round((s.on_time / s.with_expected_date) * 1000) / 10 : null,
      unitsOrdered: un.units_ordered,
      unitsReceived: un.units_received,
      fillRate: un.units_ordered ? Math.round((un.units_received / un.units_ordered) * 1000) / 10 : null,
      orderedValue: money(Number(s.ordered_pence)),
      receivedValue: money(Number(un.received_pence)),
      invoicedValue: money(Number(iv.invoiced_pence)),
      invoiceCount: iv.invoice_count,
    };
  });
  return { from: from || null, to: to || null, suppliers: rows };
}

module.exports = {
  PO_STATUSES,
  listSuppliers,
  getSupplier,
  createSupplier,
  updateSupplier,
  saveSupplierProduct,
  listPurchaseOrders,
  getPurchaseOrder,
  createPurchaseOrder,
  updatePurchaseOrder,
  submitPurchaseOrder,
  confirmPurchaseOrder,
  cancelPurchaseOrder,
  receivePurchaseOrder,
  recordSupplierInvoice,
  listSupplierInvoices,
  purchasingReport,
};