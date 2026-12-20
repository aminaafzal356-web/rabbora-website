-- ============================================================================
-- Rollback for order_phase4_features.sql (Phase 4 features).
--
-- NON-DESTRUCTIVE. This file never drops a table, column or row. It renames the
-- six Phase 4 tables and their named indexes to a timestamped name, so the data
-- is kept for review and the forward migration can be run again.
--
-- Use the NEW names to find retired data:
--   <name>_retired_YYYYMMDDHH24MISS_xxxx
--
-- LOCAL DISPOSABLE TEST DATABASE ONLY. Never run this on Supabase or production.
-- Run it on a scratch copy first when checking. Run the Batch 1 rollback
-- (order_support_tickets_rollback.sql) after this file, if that is also needed.
-- Retired tables are never deleted by this file; delete them only after a review.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  stamp text := to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYYMMDDHH24MISS') || '_' || substr(md5(random()::text), 1, 4);
  t text;
  i text;
  tables text[] := ARRAY['customer_delivery_preferences', 'sms_consents', 'sms_messages',
                         'delivery_feedback', 'delivery_service_options', 'order_delivery_selections'];
  named_indexes text[] := ARRAY['sms_messages_due_idx', 'sms_messages_user_idx',
                                'delivery_feedback_one_per_parcel_idx', 'delivery_feedback_created_idx'];
BEGIN
  FOREACH t IN ARRAY tables LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE public.%I RENAME TO %I', t, t || '_retired_' || stamp);
    END IF;
  END LOOP;
  FOREACH i IN ARRAY named_indexes LOOP
    IF to_regclass('public.' || i) IS NOT NULL THEN
      EXECUTE format('ALTER INDEX public.%I RENAME TO %I', i, i || '_retired_' || stamp);
    END IF;
  END LOOP;
END $$;

COMMIT;