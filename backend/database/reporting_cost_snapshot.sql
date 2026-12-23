-- ---------------------------------------------------------------
-- Reporting: recorded unit cost on each order line (Phase 5, Module 3)
--
-- Requires purchasing.sql to be applied first (inventory_items.last_unit_cost_pence).
--
-- What this does:
--   * Adds order_items.unit_cost_pence. It is copied from the stock record's
--     recorded cost at the moment the order is placed. NULL = no recorded cost.
--   * Adds indexes used by the sales and customer reports.
--
-- What this does NOT do:
--   * It does not back-fill costs for past orders. Those costs were never
--     recorded, so any value would be invented. Reports show them as incomplete.
--   * It does not change any existing row's values, prices, stock or status.
--
-- Safe to run more than once (IF NOT EXISTS everywhere).
-- Rollback: reporting_cost_snapshot_rollback.sql (never run in this file).
-- ---------------------------------------------------------------

ALTER TABLE order_items
  ADD COLUMN IF NOT EXISTS unit_cost_pence INTEGER
    CHECK (unit_cost_pence IS NULL OR unit_cost_pence >= 0);

CREATE INDEX IF NOT EXISTS orders_created_at_idx
  ON orders (created_at);

CREATE INDEX IF NOT EXISTS orders_user_created_idx
  ON orders (user_id, created_at);

CREATE INDEX IF NOT EXISTS order_items_product_idx
  ON order_items (product_id);

CREATE INDEX IF NOT EXISTS order_items_order_idx
  ON order_items (order_id);

-- RLS: the new column lives on a table that already has RLS enabled.
-- Nothing here grants any access to customers or to the public.