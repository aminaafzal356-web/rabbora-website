-- ---------------------------------------------------------------
-- ROLLBACK for reporting_cost_snapshot.sql
--
-- NEVER run this as part of the forward migration. Run it by hand only if
-- the reporting change must be undone.
--
-- Non-destructive: the cost column is RENAMED, not dropped, so any recorded
-- cost data is kept. The reports stop reading it once the code is reverted.
-- ---------------------------------------------------------------

DO $$
DECLARE
  stamp TEXT := to_char(now(), 'YYYYMMDDHH24MISS');
BEGIN
  IF EXISTS (
    SELECT 1 FROM information_schema.columns
     WHERE table_schema = 'public' AND table_name = 'order_items'
       AND column_name = 'unit_cost_pence'
  ) THEN
    EXECUTE format('ALTER TABLE order_items RENAME COLUMN unit_cost_pence TO unit_cost_pence_retired_%s', stamp);
  END IF;
END $$;

DROP INDEX IF EXISTS orders_created_at_idx;
DROP INDEX IF EXISTS orders_user_created_idx;
DROP INDEX IF EXISTS order_items_product_idx;
DROP INDEX IF EXISTS order_items_order_idx;