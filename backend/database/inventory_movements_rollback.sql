-- ============================================================================
-- Rollback for inventory_movements.sql (Phase 5, Module 1).
--
-- NON-DESTRUCTIVE. It never drops the table or deletes any row. It renames the
-- table and its indexes to a timestamped name, so the history is kept for review.
-- Stock values in inventory_items are not changed by either file.
--
-- LOCAL DISPOSABLE TEST DATABASE ONLY. Never run this on Supabase or production.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  stamp text := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISS') || '_' || substr(md5(random()::text), 1, 4);
  idx text;
  named_indexes text[] := ARRAY['inventory_movements_item_idx', 'inventory_movements_order_idx',
                                'inventory_movements_created_idx', 'inventory_movements_order_once_idx'];
BEGIN
  IF to_regclass('public.inventory_movements') IS NOT NULL THEN
    EXECUTE format('ALTER TABLE public.inventory_movements RENAME TO %I',
                   'inventory_movements_retired_' || stamp);
  END IF;
  FOREACH idx IN ARRAY named_indexes LOOP
    IF to_regclass('public.' || idx) IS NOT NULL THEN
      EXECUTE format('ALTER INDEX public.%I RENAME TO %I', idx, idx || '_retired_' || stamp);
    END IF;
  END LOOP;
END $$;

COMMIT;