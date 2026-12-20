-- ============================================================================
-- ROLLBACK for order_support_tickets.sql
--
-- NOT RUN. Use only if the migration must be undone, after approval and a backup.
--
-- Safety:
--   * Never deletes rows and never drops a column or a table. Each new table is
--     renamed with a timestamp, so its history is kept.
--   * The columns added to order_issues (assigned_to, client_token,
--     last_activity_at) and the wider category and status rules stay in place.
--     Removing them would lose data, and the Phase 2 issue code ignores them.
--   * Orders, order_shipments, order_issues rows and the earlier order tracking
--     tables are untouched.
--   * Safe to run again: each run keeps its own timestamped copies.
--   * After the rename, the new support and notification features stop reading
--     these tables. The Phase 2 issue reports are unchanged.
--
-- Run the rollback of order_phase2_requests.sql AFTER this one, never before,
-- because order_issue_messages references order_issues.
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
  FOREACH t IN ARRAY ARRAY['order_issue_attachments', 'order_issue_messages',
                           'admin_activity_log', 'customer_notifications'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I RENAME TO %I', t, t || '_retired_' || stamp);
      RAISE NOTICE 'Kept as %', t || '_retired_' || stamp;
    END IF;
  END LOOP;

  -- Index and key names are unique across the schema. Rename them so the
  -- migration can be applied again and creates fresh ones.
  FOREACH i IN ARRAY ARRAY['order_issue_attachments_pkey', 'order_issue_attachments_issue_idx',
                           'order_issue_messages_pkey', 'order_issue_messages_issue_idx',
                           'order_issue_messages_token_idx',
                           'admin_activity_log_pkey', 'admin_activity_entity_idx',
                           'customer_notifications_pkey', 'customer_notifications_dedupe_idx',
                           'customer_notifications_user_idx', 'customer_notifications_unread_idx',
                           'order_issues_client_token_idx', 'order_issues_assigned_idx',
                           'order_issues_activity_idx'] LOOP
    IF to_regclass('public.' || i) IS NOT NULL THEN
      EXECUTE format('ALTER INDEX %I RENAME TO %I', i, i || '_' || stamp);
    END IF;
  END LOOP;

  FOREACH s IN ARRAY ARRAY['order_issue_attachments_id_seq', 'order_issue_messages_id_seq',
                           'admin_activity_log_id_seq', 'customer_notifications_id_seq'] LOOP
    IF to_regclass('public.' || s) IS NOT NULL THEN
      EXECUTE format('ALTER SEQUENCE %I RENAME TO %I', s, s || '_' || stamp);
    END IF;
  END LOOP;
END $$;

COMMIT;