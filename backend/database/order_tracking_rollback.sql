-- ============================================================================
-- Rabbora Living — ROLLBACK for database/order_tracking.sql
--
-- NOT RUN. Use only if the migration must be undone, after approval.
--
-- Order of rollbacks (undo in the reverse of the migration order):
--   1. order_tracking_email_retries_and_courier_rollback.sql
--   2. order_tracking_statuses_and_notifications_rollback.sql
--   3. this file
--
-- Safety:
--   * Never deletes rows and never drops a table, column or sequence.
--   * Each of the three tables is renamed to <name>_retired_<stamp>, and its
--     indexes and sequence are renamed with the same stamp. The history of
--     parcels and events is kept in those renamed tables.
--   * Stops with an error, changing nothing, if the email and notification
--     tables created by the later migrations still exist. Roll those back first.
--   * Safe to run again: each run keeps its own timestamped copy. Running
--     order_tracking.sql again afterwards creates new, empty tables.
--   * orders, order_items, payments, inventory and users are not touched.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  stamp text := to_char(clock_timestamp(), 'YYYYMMDDHH24MISS') || '_' || substr(md5(random()::text), 1, 4);
  tbl text;
  kept text;
  r record;
BEGIN
  IF to_regclass('order_emails') IS NOT NULL
     OR to_regclass('email_attempts') IS NOT NULL THEN
    RAISE EXCEPTION 'Roll back order_tracking_email_retries_and_courier_rollback.sql first. Nothing was changed.';
  END IF;
  IF to_regclass('order_tracking_notifications') IS NOT NULL THEN
    RAISE EXCEPTION 'Roll back order_tracking_statuses_and_notifications_rollback.sql first. Nothing was changed.';
  END IF;

  -- Dependent tables first, so that foreign keys point at renamed tables.
  FOREACH tbl IN ARRAY ARRAY['order_tracking_events', 'order_shipments', 'couriers'] LOOP
    IF to_regclass(tbl) IS NOT NULL THEN
      kept := tbl || '_retired_' || stamp;
      EXECUTE format('ALTER TABLE %I RENAME TO %I', tbl, kept);

      -- Rename the table's indexes (including those behind constraints), so
      -- that a later run of order_tracking.sql can create its own again.
      FOR r IN
        SELECT ic.relname AS idx
          FROM pg_index i
          JOIN pg_class ic ON ic.oid = i.indexrelid
         WHERE i.indrelid = kept::regclass
      LOOP
        EXECUTE format('ALTER INDEX %I RENAME TO %I', r.idx, r.idx || '_r' || stamp);
      END LOOP;

      -- Rename the table's constraints too (CHECK, FOREIGN KEY, UNIQUE, PRIMARY
      -- KEY). Otherwise a later run of order_tracking.sql gets names with a
      -- "2" suffix, and the next migration's name checks would not match them.
      FOR r IN
        SELECT c.conname AS cn
          FROM pg_constraint c
         WHERE c.conrelid = kept::regclass AND c.contype IN ('c', 'f', 'u', 'p')
      LOOP
        EXECUTE format('ALTER TABLE %I RENAME CONSTRAINT %I TO %I', kept, r.cn, r.cn || '_r' || stamp);
      END LOOP;

      -- Rename sequences owned by the table's columns (BIGSERIAL ids).
      FOR r IN
        SELECT s.relname AS seq
          FROM pg_class s
          JOIN pg_depend d ON d.objid = s.oid AND d.deptype = 'a'
          JOIN pg_class t ON t.oid = d.refobjid
         WHERE s.relkind = 'S' AND t.relname = kept
      LOOP
        EXECUTE format('ALTER SEQUENCE %I RENAME TO %I', r.seq, r.seq || '_r' || stamp);
      END LOOP;

      RAISE NOTICE 'Parcel data kept as %', kept;
    END IF;
  END LOOP;
END $$;

COMMIT;