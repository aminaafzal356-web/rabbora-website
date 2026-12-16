-- ============================================================================
-- ROLLBACK for order_phase2_requests.sql
--
-- NOT RUN. Use only if the migration must be undone, after approval and a backup.
--
-- Safety:
--   * Never deletes rows. Each table is renamed with a timestamp, so its history
--     is kept.
--   * Changes nothing else: orders, order_shipments, the event log and the
--     earlier order tracking tables are untouched.
--   * Safe to run again: each run keeps its own timestamped copies.
--   * After the rename, the application stops reading these requests. Customers
--     see their delivery instructions and requests as not available, and the
--     tracking timeline is unchanged.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  -- Short stamp: keeps every renamed name under PostgreSQL's 63-character limit.
  stamp text := to_char(clock_timestamp(), 'YYYYMMDDHH24MISS') || '_' || substr(md5(random()::text), 1, 4);
  t text;
  i text;
  s text;
BEGIN
  FOREACH t IN ARRAY ARRAY['order_delivery_preferences', 'delivery_reschedule_requests',
                           'order_issues', 'order_returns'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I RENAME TO %I', t, t || '_retired_' || stamp);
      RAISE NOTICE 'Kept as %', t || '_retired_' || stamp;
    END IF;
  END LOOP;

  -- Index and sequence names are unique across the schema. Rename them so the
  -- migration can be re-applied and creates fresh ones.
  FOREACH i IN ARRAY ARRAY['order_delivery_preferences_pkey', 'delivery_reschedule_requests_pkey',
                           'delivery_reschedule_one_open_idx', 'delivery_reschedule_status_idx',
                           'order_issues_pkey', 'order_issues_order_idx', 'order_issues_status_idx',
                           'order_returns_pkey', 'order_returns_order_idx', 'order_returns_one_open_idx'] LOOP
    IF to_regclass('public.' || i) IS NOT NULL THEN
      EXECUTE format('ALTER INDEX %I RENAME TO %I', i, i || '_' || stamp);
    END IF;
  END LOOP;

  FOREACH s IN ARRAY ARRAY['delivery_reschedule_requests_id_seq', 'order_issues_id_seq',
                           'order_returns_id_seq'] LOOP
    IF to_regclass('public.' || s) IS NOT NULL THEN
      EXECUTE format('ALTER SEQUENCE %I RENAME TO %I', s, s || '_' || stamp);
    END IF;
  END LOOP;
END $$;

COMMIT;