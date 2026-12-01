-- Rabbora Living — ROLLBACK for database/order_tracking.sql
-- ---------------------------------------------------------------
-- Removes ONLY the three order tracking tables. It does not touch orders,
-- order_items, payments, inventory, users or notifications.
--
-- All parcel history is deleted with these tables. Export them first if you
-- need to keep them (see the instructions for the Supabase SQL Editor).
-- Safe to run more than once (IF EXISTS).

BEGIN;

DROP TABLE IF EXISTS order_tracking_events;
DROP TABLE IF EXISTS order_shipments;
DROP TABLE IF EXISTS couriers;

COMMIT;