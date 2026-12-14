-- ============================================================================
-- ROLLBACK for order_tracking_statuses_and_notifications.sql
--
-- NOT RUN. Use only if the migration must be undone, after approval.
--
-- Safety:
--   * Stops with an error, changing nothing, if any parcel or event already
--     uses one of the new statuses. Move or correct those rows first.
--   * Does NOT delete the notification log. It renames the table to
--     order_tracking_notifications_retired_<timestamp> (the name is printed as a
--     notice), so the record of sent emails is kept. Each rollback keeps its own
--     copy. Delete any of them only after a separate, explicit decision.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  affected integer;
BEGIN
  IF to_regclass('order_shipments') IS NOT NULL THEN
    SELECT COUNT(*) INTO affected FROM order_shipments
     WHERE tracking_status IN ('packed', 'delivery_attempted', 'delayed');
    IF affected > 0 THEN
      RAISE EXCEPTION '% parcel(s) use a new status (packed, delivery_attempted or delayed). Nothing was changed. Move them first.', affected;
    END IF;
  END IF;

  IF to_regclass('order_tracking_events') IS NOT NULL THEN
    SELECT COUNT(*) INTO affected FROM order_tracking_events
     WHERE status IN ('packed', 'delivery_attempted', 'delayed');
    IF affected > 0 THEN
      RAISE EXCEPTION '% tracking event(s) use a new status. Nothing was changed. Move them first.', affected;
    END IF;
  END IF;
END $$;

-- Keep the log. Rename the table and the names it uses (primary key, index,
-- sequence) to a name with a timestamp, so that a later rollback never clashes
-- with an earlier kept log, and so the migration can be run again afterwards.
DO $$
DECLARE
  stamp text := to_char(clock_timestamp(), 'YYYYMMDDHH24MISS') || '_' || substr(md5(random()::text), 1, 4);
  retired text := 'order_tracking_notifications_retired_' || stamp;
  r record;
BEGIN
  IF to_regclass('order_tracking_notifications') IS NOT NULL THEN
    EXECUTE format('ALTER TABLE order_tracking_notifications RENAME TO %I', retired);

    -- Rename every constraint on the kept table, so that a later run of the
    -- migration creates them under their normal names.
    FOR r IN
      SELECT c.conname AS cn
        FROM pg_constraint c
       WHERE c.conrelid = retired::regclass AND c.contype IN ('c', 'f', 'u', 'p')
    LOOP
      EXECUTE format('ALTER TABLE %I RENAME CONSTRAINT %I TO %I', retired, r.cn, r.cn || '_r' || stamp);
    END LOOP;

    FOR r IN
      SELECT ic.relname AS idx
        FROM pg_index i
        JOIN pg_class ic ON ic.oid = i.indexrelid
       WHERE i.indrelid = retired::regclass
    LOOP
      EXECUTE format('ALTER INDEX %I RENAME TO %I', r.idx, r.idx || '_r' || stamp);
    END LOOP;

    FOR r IN
      SELECT s.relname AS seq
        FROM pg_class s
        JOIN pg_depend d ON d.objid = s.oid AND d.deptype = 'a'
        JOIN pg_class t ON t.oid = d.refobjid
       WHERE s.relkind = 'S' AND t.relname = retired
    LOOP
      EXECUTE format('ALTER SEQUENCE %I RENAME TO %I', r.seq, r.seq || '_r' || stamp);
    END LOOP;

    RAISE NOTICE 'Notification log kept as %', retired;
  END IF;
END $$;

-- Put back the status rules from before this migration. Only if the tables exist.
DO $$
BEGIN
  IF to_regclass('order_shipments') IS NOT NULL THEN
    ALTER TABLE order_shipments DROP CONSTRAINT IF EXISTS order_shipments_tracking_status_check;
    ALTER TABLE order_shipments ADD CONSTRAINT order_shipments_tracking_status_check
      CHECK (tracking_status IN (
        'order_placed', 'order_confirmed', 'processing',
        'dispatched', 'in_transit', 'out_for_delivery',
        'delivered', 'cancelled', 'returned'
      ));
  END IF;

  IF to_regclass('order_tracking_events') IS NOT NULL THEN
    ALTER TABLE order_tracking_events DROP CONSTRAINT IF EXISTS order_tracking_events_status_check;
    ALTER TABLE order_tracking_events ADD CONSTRAINT order_tracking_events_status_check
      CHECK (status IN (
        'order_placed', 'order_confirmed', 'processing',
        'dispatched', 'in_transit', 'out_for_delivery',
        'delivered', 'cancelled', 'returned'
      ));
  END IF;
END $$;

COMMIT;