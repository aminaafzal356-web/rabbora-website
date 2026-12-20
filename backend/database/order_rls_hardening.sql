-- ============================================================================
-- Rabbora Living — row-level security for customer order data (hardening).
--
-- Turns on row-level security for the tables that hold customer-specific order
-- data, from Batch 1 (support tickets and notifications), Phase 2 (delivery
-- requests) and Phase 3 (proof of delivery and parcel locations).
--
-- NO POLICIES ARE CREATED, ON PURPOSE. With RLS on and no policy, the anon and
-- authenticated roles used by the Supabase Data API get no rows at all. The
-- backend connects as the table owner, which bypasses RLS, so the application
-- keeps working. Nothing is dropped, deleted or granted.
--
-- Tables covered:
--   order_delivery_preferences    Phase 2  order-level delivery instructions
--   delivery_reschedule_requests  Phase 2  customer date requests
--   order_issues                  Phase 2  support issues
--   order_returns                 Phase 2  returns and replacements
--   order_issue_messages          Batch 1  support thread messages
--   order_issue_attachments       Batch 1  support images
--   customer_notifications        Batch 1  in-account notifications
--   admin_activity_log            Batch 1  staff audit trail
--   order_proofs                  Phase 3  proof-of-delivery images
--   order_parcel_locations        Phase 3  live parcel locations
--
-- Phase 4 tables are enabled in order_phase4_features.sql.
--
-- NOT RUN ON PRODUCTION. Review it, then run it once in the Supabase SQL Editor
-- after approval and a backup. The tables must already exist, so run the
-- earlier migrations first. If one is missing, this file fails and changes
-- nothing (it runs in one transaction).
--
-- Safe to run more than once. Rollback: order_rls_hardening_rollback.sql
-- ============================================================================

BEGIN;

ALTER TABLE order_delivery_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_reschedule_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_issues ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_returns ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_issue_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_issue_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE customer_notifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE admin_activity_log ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_proofs ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_parcel_locations ENABLE ROW LEVEL SECURITY;

COMMIT;