-- ============================================================================
-- Rabbora Living — live delivery map: parcel positions (Phase 2, feature 1)
--
-- Adds one table, order_parcel_locations, that holds the last positions
-- recorded for a parcel while it is out for delivery. Nothing existing changes.
--
--   * source = 'courier_api' is the only value allowed. Positions come only
--     from a courier's own location API, once that API is confirmed. Rabbora
--     staff do not enter positions, and nothing simulates them. Nothing writes
--     to this table yet.
--   * No address, name or email is stored here. The customer's address stays
--     in orders and addresses.
--
-- NOT RUN ON PRODUCTION. Review it, then run it once in the Supabase SQL
-- Editor after the approval for this change, and only after a backup.
--
-- Safe to run more than once:
--   * CREATE TABLE IF NOT EXISTS and CREATE INDEX IF NOT EXISTS.
--   * The safety check below stops, and changes nothing, if the table name is
--     already taken by something that is not this table.
--
-- Rollback: order_tracking_parcel_locations_rollback.sql
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Safety check. Stop, change nothing, if the name is taken by a view,
--    sequence or other object (the table must not already be something else).
-- ---------------------------------------------------------------------------
DO $$
BEGIN
  IF to_regclass('public.order_parcel_locations') IS NOT NULL
     AND NOT EXISTS (
       SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'order_parcel_locations' AND c.relkind = 'r'
     ) THEN
    RAISE EXCEPTION 'order_parcel_locations exists but is not a table. Nothing was changed. Review it before running this migration.';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Positions. Each row is one recorded position. The latest row per parcel
--    is the one shown to the customer.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_parcel_locations (
  id           BIGSERIAL PRIMARY KEY,
  shipment_id  BIGINT       NOT NULL,
  order_id     INTEGER      NOT NULL,
  latitude     NUMERIC(9,6) NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude    NUMERIC(9,6) NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  accuracy_m   INTEGER      CHECK (accuracy_m IS NULL OR accuracy_m BETWEEN 0 AND 100000),
  recorded_at  TIMESTAMPTZ  NOT NULL,
  source       VARCHAR(20)  NOT NULL DEFAULT 'courier_api'
               CHECK (source = 'courier_api'),
  created_by   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- The parcel must belong to the order. The same pair the event log uses.
  CONSTRAINT order_parcel_locations_parcel_order_fk
    FOREIGN KEY (shipment_id, order_id)
    REFERENCES order_shipments (id, order_id)
    ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS order_parcel_locations_latest_idx
  ON order_parcel_locations (shipment_id, recorded_at DESC, id DESC);

COMMIT;