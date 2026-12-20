-- ============================================================================
-- Rollback for order_rls_hardening.sql.
--
-- NON-DESTRUCTIVE. It only turns row-level security OFF again on the ten tables.
-- No data, table, column, index or policy is dropped or changed.
--
-- LOCAL DISPOSABLE TEST DATABASE ONLY. Never run this on Supabase or production.
-- Turning RLS off re-exposes these tables to the Supabase Data API roles, so
-- only do it while investigating a problem, and turn RLS back on afterwards.
-- ============================================================================

BEGIN;

ALTER TABLE order_delivery_preferences DISABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_reschedule_requests DISABLE ROW LEVEL SECURITY;
ALTER TABLE order_issues DISABLE ROW LEVEL SECURITY;
ALTER TABLE order_returns DISABLE ROW LEVEL SECURITY;
ALTER TABLE order_issue_messages DISABLE ROW LEVEL SECURITY;
ALTER TABLE order_issue_attachments DISABLE ROW LEVEL SECURITY;
ALTER TABLE customer_notifications DISABLE ROW LEVEL SECURITY;
ALTER TABLE admin_activity_log DISABLE ROW LEVEL SECURITY;
ALTER TABLE order_proofs DISABLE ROW LEVEL SECURITY;
ALTER TABLE order_parcel_locations DISABLE ROW LEVEL SECURITY;

COMMIT;