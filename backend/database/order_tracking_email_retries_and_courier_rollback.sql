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
  -- Short stamp: keeps every renamed name under PostgreSQL's 63-character limit.
  stamp text := to_char(clock_timestamp(), 'YYYYMMDDHH24MISS') || '_' || substr(md5(random()::text), 1, 4);
  idx text;
  seq text;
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

  -- CHECK and FOREIGN KEY constraint names belong to their own table, so the
  -- kept tables can keep them: re-applying the migration creates new tables
  -- with the same names without a clash. Primary keys and unique constraints
  -- are backed by indexes, which were renamed above, so they are already
  -- stamped. (Renaming them again made names too long for PostgreSQL.)
END $$;

COMMIT;