-- ============================================================================
-- Phase 5 — Module 1: inventory movement history (forward migration).
--
-- NEW TABLE ONLY. Additive and safe to run again (IF NOT EXISTS everywhere).
-- It does not change any stock_quantity value and does not delete data.
--
-- What it adds:
--   * inventory_movements — one row for every change to a tracked stock record:
--     opening balance, manual adjustment, order sale, order restock. Each row
--     keeps the stock before and after, the reason, the order (if any) and the
--     admin who made the change.
--   * One "opening" row for every stock record that already holds stock, so the
--     history starts from today's balance. Stock values are not touched.
--   * A unique index so the same order cannot record its sale, or its restock,
--     for the same stock record twice (duplicate prevention in the database).
--   * Row Level Security on, with no public policies (the Express server uses the
--     database owner connection, the same as every other admin table).
--
-- Run on the local disposable test database first. Then Supabase, only after review.
-- The rollback file is separate: inventory_movements_rollback.sql.
-- ============================================================================

CREATE TABLE IF NOT EXISTS inventory_movements (
  id                  BIGSERIAL PRIMARY KEY,
  inventory_item_id   INTEGER NOT NULL REFERENCES inventory_items(id) ON DELETE CASCADE,
  movement_type       VARCHAR(30) NOT NULL
                      CHECK (movement_type IN ('opening', 'adjustment', 'order_sale', 'order_restock')),
  reason              VARCHAR(40) NOT NULL DEFAULT 'manual'
                      CHECK (reason ~ '^[a-z_]{2,40}$'),
  quantity_change     INTEGER NOT NULL CHECK (quantity_change <> 0),
  stock_before        INTEGER NOT NULL CHECK (stock_before >= 0),
  stock_after         INTEGER NOT NULL CHECK (stock_after >= 0),
  CONSTRAINT inventory_movements_balance_matches
    CHECK (stock_after = stock_before + quantity_change),
  order_id            INTEGER REFERENCES orders(id) ON DELETE SET NULL,
  note                VARCHAR(300),
  actor_user_id       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at          TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS inventory_movements_item_idx
  ON inventory_movements (inventory_item_id, created_at DESC);
CREATE INDEX IF NOT EXISTS inventory_movements_order_idx
  ON inventory_movements (order_id);
CREATE INDEX IF NOT EXISTS inventory_movements_created_idx
  ON inventory_movements (created_at DESC);

-- One sale and one restock per order and stock record, at most.
CREATE UNIQUE INDEX IF NOT EXISTS inventory_movements_order_once_idx
  ON inventory_movements (order_id, inventory_item_id, movement_type)
  WHERE movement_type IN ('order_sale', 'order_restock');

-- Opening balances: one per stock record, only where none exists yet.
INSERT INTO inventory_movements
  (inventory_item_id, movement_type, reason, quantity_change, stock_before, stock_after, note)
SELECT i.id, 'opening', 'opening_balance', i.stock_quantity, 0, i.stock_quantity,
       'Opening balance when movement history started.'
  FROM inventory_items i
 WHERE i.stock_quantity > 0
   AND NOT EXISTS (SELECT 1 FROM inventory_movements m WHERE m.inventory_item_id = i.id);

ALTER TABLE inventory_movements ENABLE ROW LEVEL SECURITY;