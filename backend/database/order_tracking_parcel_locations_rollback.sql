-- ============================================================================
-- ROLLBACK for order_tracking_parcel_locations.sql
--
-- NOT RUN. Use only if the migration must be undone, after approval and a backup.
--
-- Safety:
--   * Never deletes rows. The position table is renamed with a timestamp, so
--     its history is kept.
--   * Changes nothing else: orders, order_shipments and the event log are untouched.
--   * Safe to run again: each run keeps its own timestamped copy.
--   * After the rename, the application stops reading positions. The map then
--     shows its "not available" message, and the timeline is unchanged.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  -- Short stamp: keeps every renamed name under PostgreSQL's 63-character limit
  -- (the longest, the renamed foreign key, is 61 characters).
  stamp text := to_char(clock_timestamp(), 'YYYYMMDDHH24MISS') || '_' || substr(md5(random()::text), 1, 4);
  idx text;
  seq text;
  r record;
BEGIN
  IF to_regclass('public.order_parcel_locations') IS NOT NULL THEN
    EXECUTE format('ALTER TABLE order_parcel_locations RENAME TO %I', 'order_parcel_locations_retired_' || stamp);
    RAISE NOTICE 'Parcel positions kept as order_parcel_locations_retired_%', stamp;
  END IF;

  -- Index and sequence names are unique across the schema. Rename them so the
  -- migration can be re-applied and creates fresh ones.
  FOREACH idx IN ARRAY ARRAY['order_parcel_locations_latest_idx'] LOOP
    IF to_regclass(idx) IS NOT NULL THEN
      EXECUTE format('ALTER INDEX %I RENAME TO %I', idx, idx || '_' || stamp);
    END IF;
  END LOOP;

  FOREACH seq IN ARRAY ARRAY['order_parcel_locations_id_seq'] LOOP
    IF to_regclass(seq) IS NOT NULL THEN
      EXECUTE format('ALTER SEQUENCE %I RENAME TO %I', seq, seq || '_' || stamp);
    END IF;
  END LOOP;

  -- Constraint names (primary key, foreign keys, checks) are kept with the
  -- table, but their names are unique per schema in some cases. Rename the
  -- ones that would clash when the migration is re-applied.
  FOR r IN
    SELECT c.conname AS cn
      FROM pg_constraint c
      JOIN pg_class t ON t.oid = c.conrelid
     WHERE t.relname = 'order_parcel_locations_retired_' || stamp
       AND c.conname IN ('order_parcel_locations_pkey', 'order_parcel_locations_parcel_order_fk')
  LOOP
    EXECUTE format('ALTER TABLE %I RENAME CONSTRAINT %I TO %I',
                   'order_parcel_locations_retired_' || stamp, r.cn, r.cn || '_r' || stamp);
  END LOOP;
END $$;

COMMIT;