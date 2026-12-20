-- ============================================================================
-- Rabbora Living — READ-ONLY security checks for the customer-data tables.
--
-- Safe to run in the Supabase SQL Editor. Every statement is a SELECT. Nothing is
-- changed. Run the blocks one at a time and compare the results with the
-- expected notes beside each block.
--
-- Tables checked (16): the Phase 4 tables, the Batch 1 and Phase 2 tables, and the
-- Phase 3 proof and location tables.
-- ============================================================================

-- 1. RLS state and owner for every protected table.
--    Expected: relrowsecurity = true on all 16; relforcerowsecurity = false;
--    owner = the role the backend connects as (see block 4).
SELECT c.relname AS table_name,
       c.relrowsecurity AS rls_enabled,
       c.relforcerowsecurity AS rls_forced,
       pg_get_userbyid(c.relowner) AS owner
  FROM pg_class c
  JOIN pg_namespace n ON n.oid = c.relnamespace
 WHERE n.nspname = 'public'
   AND c.relkind = 'r'
   AND c.relname IN (
     'customer_delivery_preferences', 'sms_consents', 'sms_messages', 'delivery_feedback',
     'delivery_service_options', 'order_delivery_selections',
     'order_delivery_preferences', 'delivery_reschedule_requests', 'order_issues', 'order_returns',
     'order_issue_messages', 'order_issue_attachments', 'customer_notifications', 'admin_activity_log',
     'order_proofs', 'order_parcel_locations')
 ORDER BY c.relname;

-- 2. Policies on those tables.
--    Expected: no rows. A policy would open the table to the Data API roles.
SELECT schemaname, tablename, policyname, roles, cmd
  FROM pg_policies
 WHERE schemaname = 'public'
   AND tablename IN (
     'customer_delivery_preferences', 'sms_consents', 'sms_messages', 'delivery_feedback',
     'delivery_service_options', 'order_delivery_selections',
     'order_delivery_preferences', 'delivery_reschedule_requests', 'order_issues', 'order_returns',
     'order_issue_messages', 'order_issue_attachments', 'customer_notifications', 'admin_activity_log',
     'order_proofs', 'order_parcel_locations');

-- 3. Table grants to the Data API roles (anon, authenticated, PUBLIC).
--    Expected: no rows. Supabase often grants these by default; RLS with no policy
--    still blocks them, but any row here should be reviewed.
SELECT grantee, table_name, privilege_type
  FROM information_schema.role_table_grants
 WHERE table_schema = 'public'
   AND grantee IN ('anon', 'authenticated', 'PUBLIC')
   AND table_name IN (
     'customer_delivery_preferences', 'sms_consents', 'sms_messages', 'delivery_feedback',
     'delivery_service_options', 'order_delivery_selections',
     'order_delivery_preferences', 'delivery_reschedule_requests', 'order_issues', 'order_returns',
     'order_issue_messages', 'order_issue_attachments', 'customer_notifications', 'admin_activity_log',
     'order_proofs', 'order_parcel_locations')
 ORDER BY table_name, grantee;

-- 4. The role this SQL editor session runs as, and whether it can bypass RLS.
--    Expected in the SQL Editor: rolbypassrls = true or it is the table owner.
SELECT current_user AS role_name, r.rolsuper, r.rolbypassrls
  FROM pg_roles r
 WHERE r.rolname = current_user;

-- 5. Exposure to the Data API: which schemas are published.
--    Expected: 'public' should NOT be listed unless you have decided the Data API
--    should read these tables. Even when public is listed, RLS (block 1) and no
--    policies (block 2) keep the rows hidden from anon and authenticated.
--    The Supabase dashboard is the reliable check: Project Settings > API >
--    Exposed schemas. Record the value there; it is not visible in SQL.

-- 6. Application role check (run in the SQL Editor, then compare with DB_USER).
--    The backend's DB_USER (backend/.env, which you fill in) must be the table
--    owner from block 1, or a role with rolbypassrls = true. If it is neither,
--    enabling RLS will block the application.
--    Check the value of DB_USER in your hosting environment, not in this file.