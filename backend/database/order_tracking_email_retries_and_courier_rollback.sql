-- ============================================================================
-- ROLLBACK for order_tracking_email_retries_and_courier.sql
--
-- NOT RUN. Use only if the migration must be undone, after approval.
--
-- Safety:
--   * Never deletes rows. The two new tables (order_emails and email_attempts)
--     are renamed with a timestamp, so their history is kept.
--   * Columns added to existing tables are NOT dropped: they hold retry state
--     and courier source tags, and dropping them would destroy that data.
--     They are harmless to leave in place. The application stops using them.
--   * Existing tracking email records (order_tracking_notifications) and
--     tracking events are untouched.
--   * Safe to run again: each run keeps its own timestamped copy.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  stamp text := to_char(clock_timestamp(), 'YYYYMMDDHH24MISSUS') || '_' || substr(md5(random()::text), 1, 6);
  idx text;
  seq text;
  r record;
BEGIN
  IF to_regclass('order_emails') IS NOT NULL THEN
    EXECUTE format('ALTER TABLE order_emails RENAME TO %I', 'order_emails_retired_' || stamp);
    RAISE NOTICE 'Order email log kept as order_emails_retired_%', stamp;
  END IF;
  IF to_regclass('email_attempts') IS NOT NULL THEN
    EXECUTE format('ALTER TABLE email_attempts RENAME TO %I', 'email_attempts_retired_' || stamp);
    RAISE NOTICE 'Email attempt history kept as email_attempts_retired_%', stamp;
  END IF;

  -- Index and sequence names are unique across the schema. Rename them too,
  -- so that the migration can be re-applied and creates fresh ones.
  -- (Unique constraints are kept with their table.)
  FOREACH idx IN ARRAY ARRAY[
    'order_emails_pkey', 'order_emails_once', 'order_emails_due_idx',
    'email_attempts_pkey', 'email_attempts_tracking_no', 'email_attempts_order_no'
  ] LOOP
    IF to_regclass(idx) IS NOT NULL THEN
      EXECUTE format('ALTER INDEX %I RENAME TO %I', idx, idx || '_' || stamp);
    END IF;
  END LOOP;
  FOREACH seq IN ARRAY ARRAY['order_emails_id_seq', 'email_attempts_id_seq'] LOOP
    IF to_regclass(seq) IS NOT NULL THEN
      EXECUTE format('ALTER SEQUENCE %I RENAME TO %I', seq, seq || '_' || stamp);
    END IF;
  END LOOP;

  -- Rename the kept tables' remaining constraints (CHECK and FOREIGN KEY), so
  -- that the migration creates them under their normal names when re-applied.
  FOREACH idx IN ARRAY ARRAY['order_emails_retired_' || stamp, 'email_attempts_retired_' || stamp] LOOP
    IF to_regclass(idx) IS NOT NULL THEN
      FOR r IN
        SELECT c.conname AS cn
          FROM pg_constraint c
         WHERE c.conrelid = idx::regclass AND c.contype IN ('c', 'f', 'u', 'p')
      LOOP
        EXECUTE format('ALTER TABLE %I RENAME CONSTRAINT %I TO %I', idx, r.cn, r.cn || '_r' || stamp);
      END LOOP;
    END IF;
  END LOOP;
END $$;

COMMIT;