-- ============================================================================
-- Rollback for purchasing.sql (Phase 5, Module 2).
--
-- NON-DESTRUCTIVE. It renames the Module 2 tables and their named indexes to a
-- timestamped name, so supplier, purchase and receiving history is kept for review.
--
-- Left in place on purpose (additive and harmless without the tables):
--   * the widened inventory_movements type check (accepts 'purchase_receipt')
--   * inventory_movements.purchase_order_id (renamed tables keep the foreign key)
--   * inventory_items.last_unit_cost_pence
-- Stock values are not changed by either file.
--
-- LOCAL DISPOSABLE TEST DATABASE ONLY. Never run this on Supabase or production.
-- Run the Module 1 rollback only after this file, if that is also needed.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  stamp text := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISS') || '_' || substr(md5(random()::text), 1, 4);
  t text;
  tables text[] := ARRAY['supplier_invoices', 'purchase_order_receipt_lines', 'purchase_order_receipts',
                         'purchase_order_lines', 'purchase_orders', 'supplier_products', 'suppliers'];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I RENAME TO %I', t, t || '_retired_' || stamp);
    END IF;
  END LOOP;
END $$;

COMMIT;