// Rabbora Living — stock tracking and stock movement history (admin).
//
// A product, or one size of it, is only stock-limited when it has an ACTIVE
// inventory row. Products without a row are not limited, so nothing that sells
// today stops selling. Orders take stock off inside the same transaction as the
// order (services/orderService.js) and record a movement for it.
//
// Every change to a stock number is written to inventory_movements in the SAME
// transaction as the change, so the balance and its history can never disagree.
// Manual adjustments also write an admin_activity_log row (who, when, what).

const db = require("../config/db");
const { withTransaction } = require("../utils/transaction");
const { recordAdminAction } = require("./adminActivityService");
const { notFound, badRequest, conflict } = require("../utils/AppError");

// Reasons an admin can choose for a manual change. Sign rules apply to stock_in
// and stock_out. Other reasons accept either direction.
const ADJUST_REASONS = Object.freeze({
  stock_in: { label: "Stock in (goods received)", sign: 1 },
  stock_out: { label: "Stock out (removed from sale)", sign: -1 },
  count_correction: { label: "Stock count correction", sign: 0 },
  damaged: { label: "Damaged or written off", sign: -1 },
  other: { label: "Other (add a note)", sign: 0 },
});
const MAX_NOTE = 300;

function format(r) {
  return {
    id: r.id,
    productId: r.product_id,
    productName: r.product_name,
    productVariantId: r.product_variant_id,
    sizeLabel: r.option_label || null,
    sku: r.sku,
    stockQuantity: r.stock_quantity,
    lowStockThreshold: r.low_stock_threshold,
    lowStock: r.stock_quantity <= r.low_stock_threshold,
    isActive: r.is_active,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  };
}

function formatMovement(r) {
  return {
    id: Number(r.id),
    inventoryItemId: r.inventory_item_id,
    movementType: r.movement_type,
    reason: r.reason,
    quantityChange: r.quantity_change,
    stockBefore: r.stock_before,
    stockAfter: r.stock_after,
    orderId: r.order_id,
    orderNumber: r.order_number || null,
    note: r.note,
    actorName: r.actor_name || null,
    createdAt: r.created_at,
  };
}

const SELECT = `SELECT i.*, p.name AS product_name, v.option_label
                  FROM inventory_items i
                  JOIN products p ON p.id = i.product_id
                  LEFT JOIN product_variants v ON v.id = i.product_variant_id`;

async function listInventory({ lowStock, productId, limit, offset }) {
  const where = [];
  const params = [];
  if (lowStock) where.push("i.is_active = TRUE AND i.stock_quantity <= i.low_stock_threshold");
  if (productId) { params.push(productId); where.push(`i.product_id = $${params.length}`); }
  params.push(limit, offset);
  const r = await db.query(
    `${SELECT} ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY i.product_id, i.product_variant_id NULLS FIRST
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params
  );
  return r.rows.map(format);
}

async function getInventory(id) {
  const r = await db.query(`${SELECT} WHERE i.id = $1`, [id]);
  if (!r.rows[0]) throw notFound("Inventory item not found.");
  return format(r.rows[0]);
}

// Stock movement history for one stock record, newest first.
async function listMovements(id, { limit, offset }) {
  const exists = await db.query("SELECT id FROM inventory_items WHERE id = $1", [id]);
  if (!exists.rows[0]) throw notFound("Inventory item not found.");
  const r = await db.query(
    `SELECT m.*, o.order_number, TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS actor_name,
            COUNT(*) OVER () AS total_count
       FROM inventory_movements m
       LEFT JOIN orders o ON o.id = m.order_id
       LEFT JOIN users u ON u.id = m.actor_user_id
      WHERE m.inventory_item_id = $1
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT $2 OFFSET $3`,
    [id, limit, offset]
  );
  return {
    total: r.rows[0] ? Number(r.rows[0].total_count) : 0,
    movements: r.rows.map(formatMovement),
  };
}

// Writes one movement row. Call it inside the transaction that changes the stock.
// purchaseOrderId is only written when given (goods receiving), so this file keeps
// working before the purchasing migration has been applied.
async function recordMovement(client, m) {
  if (!Number.isInteger(m.quantityChange) || m.quantityChange === 0) throw new Error("Invalid stock change.");
  const cols = ["inventory_item_id", "movement_type", "reason", "quantity_change", "stock_before", "stock_after",
                "order_id", "note", "actor_user_id"];
  const vals = [
    m.inventoryItemId,
    m.movementType,
    m.reason || "manual",
    m.quantityChange,
    m.stockBefore,
    m.stockAfter,
    m.orderId || null,
    m.note ? String(m.note).slice(0, MAX_NOTE) : null,
    m.actorUserId || null,
  ];
  if (m.purchaseOrderId) {
    cols.push("purchase_order_id");
    vals.push(m.purchaseOrderId);
  }
  const marks = vals.map((_, i) => `$${i + 1}`).join(", ");
  await client.query(`INSERT INTO inventory_movements (${cols.join(", ")}) VALUES (${marks})`, vals);
}

async function createInventory(d, actor) {
  const p = await db.query("SELECT id FROM products WHERE id = $1", [d.productId]);
  if (!p.rows[0]) throw notFound("Product not found.");
  if (d.productVariantId) {
    const v = await db.query("SELECT id FROM product_variants WHERE id = $1 AND product_id = $2", [d.productVariantId, d.productId]);
    if (!v.rows[0]) throw badRequest("This size does not belong to this product.");
  }
  const start = d.stockQuantity || 0;
  let newId;
  try {
    newId = await withTransaction(async (client) => {
      const r = await client.query(
        `INSERT INTO inventory_items (product_id, product_variant_id, sku, stock_quantity, low_stock_threshold, is_active)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [d.productId, d.productVariantId || null, d.sku, start,
         d.lowStockThreshold === undefined ? 5 : d.lowStockThreshold, d.isActive === undefined ? true : d.isActive]
      );
      const id = r.rows[0].id;
      if (start > 0) {
        await recordMovement(client, {
          inventoryItemId: id, movementType: "opening", reason: "opening_balance",
          quantityChange: start, stockBefore: 0, stockAfter: start,
          note: "Stock tracking started.", actorUserId: actor && actor.id,
        });
      }
      await recordAdminAction(client, {
        actorId: actor && actor.id, action: "inventory.create", entityType: "inventory_item",
        entityId: id, details: { to: start },
      });
      return id;
    });
  } catch (err) {
    if (err.code === "23505") throw conflict("DUPLICATE", "This SKU, product or size already has an inventory record.");
    throw err;
  }
  return getInventory(newId);
}

// stockQuantity sets an exact number (a stock count); adjustBy adds or removes.
// Both need a reason. The change, its movement row and the audit row are written
// in one transaction, with the stock row locked first so concurrent changes
// cannot lose an update.
async function updateInventory(id, d, actor) {
  if (d.stockQuantity !== undefined && d.adjustBy !== undefined) throw badRequest("Send stockQuantity or adjustBy, not both.");
  const changesStock = d.stockQuantity !== undefined || d.adjustBy !== undefined;
  const hasOther = d.lowStockThreshold !== undefined || d.sku !== undefined || d.isActive !== undefined;
  if (!changesStock && !hasOther) throw badRequest("Nothing to update.");

  if (changesStock) {
    if (!d.reason || !Object.prototype.hasOwnProperty.call(ADJUST_REASONS, d.reason)) {
      throw badRequest("Choose a reason for this stock change.");
    }
    const rule = ADJUST_REASONS[d.reason];
    if (d.reason === "other" && !(d.note && d.note.trim())) throw badRequest("Add a note explaining this change.");
    if (d.adjustBy === 0) throw badRequest("The change must be more than 0.");
    if (rule.sign !== 0 && d.adjustBy !== undefined && Math.sign(d.adjustBy) !== rule.sign) {
      throw badRequest(rule.sign > 0 ? "Stock in must add stock (a positive number)." : "This reason must remove stock (a negative number).");
    }
  }

  try {
    await withTransaction(async (client) => {
      const cur = await client.query(
        "SELECT id, stock_quantity, low_stock_threshold, sku, is_active FROM inventory_items WHERE id = $1 FOR UPDATE",
        [id]
      );
      const row = cur.rows[0];
      if (!row) throw notFound("Inventory item not found.");
      const before = row.stock_quantity;

      const sets = [];
      const params = [];
      let after = before;
      if (changesStock) {
        after = d.stockQuantity !== undefined ? d.stockQuantity : before + d.adjustBy;
        if (after < 0) throw badRequest("Stock cannot go below 0.");
        if (after !== before) {
          params.push(after); sets.push(`stock_quantity = $${params.length}`);
        }
      }
      if (d.lowStockThreshold !== undefined) { params.push(d.lowStockThreshold); sets.push(`low_stock_threshold = $${params.length}`); }
      if (d.sku !== undefined) { params.push(d.sku); sets.push(`sku = $${params.length}`); }
      if (d.isActive !== undefined) { params.push(d.isActive); sets.push(`is_active = $${params.length}`); }

      if (sets.length) {
        params.push(id);
        await client.query(
          `UPDATE inventory_items SET ${sets.join(", ")}, updated_at = CURRENT_TIMESTAMP WHERE id = $${params.length}`,
          params
        );
      }
      if (changesStock && after !== before) {
        await recordMovement(client, {
          inventoryItemId: id, movementType: "adjustment", reason: d.reason,
          quantityChange: after - before, stockBefore: before, stockAfter: after,
          note: d.note, actorUserId: actor && actor.id,
        });
      }
      await recordAdminAction(client, {
        actorId: actor && actor.id,
        action: changesStock ? "inventory.adjust" : "inventory.update",
        entityType: "inventory_item", entityId: id,
        details: changesStock ? { from: before, to: after } : {},
      });
    });
  } catch (err) {
    if (err.code === "23514") throw badRequest("Stock cannot go below 0.");
    if (err.code === "23505") throw conflict("DUPLICATE", "This SKU is already used.");
    throw err;
  }
  return getInventory(id);
}

module.exports = {
  ADJUST_REASONS,
  listInventory,
  getInventory,
  listMovements,
  recordMovement,
  createInventory,
  updateInventory,
};