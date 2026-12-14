-- ============================================================================
-- Rabbora Living — order tracking: new parcel statuses and notification log
--
-- Adds to the tracking set created by order_tracking.sql:
--   * Parcel statuses:  packed, delivery_attempted, delayed
--   * Table order_tracking_notifications, which records each customer email
--     sent for a parcel so the same event is never emailed twice.
--
-- NOT RUN ON PRODUCTION. Review it, then run it once in the Supabase SQL
-- Editor on the production database, after the approval for this change.
--
-- Safe to run more than once:
--   * The status constraints are dropped (IF EXISTS) and added again.
--   * The table uses CREATE TABLE IF NOT EXISTS.
--   * Existing parcels and events keep their current statuses. Every value
--     that was allowed before is still allowed afterwards.
--
-- Rollback: order_tracking_statuses_and_notifications_rollback.sql
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Safety checks. Stop, change nothing, if the status columns have any
--    other CHECK constraint, because that could silently block the new
--    statuses. The transaction is rolled back by the error.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  unexpected integer;
BEGIN
  SELECT COUNT(*) INTO unexpected
    FROM pg_constraint
   WHERE conrelid = 'order_shipments'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) ILIKE '%tracking_status%'
     AND conname <> 'order_shipments_tracking_status_check';
  IF unexpected > 0 THEN
    RAISE EXCEPTION 'order_shipments has an unexpected CHECK constraint on tracking_status. Nothing was changed. Review it before running this migration.';
  END IF;

  SELECT COUNT(*) INTO unexpected
    FROM pg_constraint
   WHERE conrelid = 'order_tracking_events'::regclass
     AND contype = 'c'
     AND pg_get_constraintdef(oid) ILIKE '%status IN%'
     AND conname <> 'order_tracking_events_status_check';
  IF unexpected > 0 THEN
    RAISE EXCEPTION 'order_tracking_events has an unexpected CHECK constraint on status. Nothing was changed. Review it before running this migration.';
  END IF;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Parcel statuses (order_shipments.tracking_status)
-- ---------------------------------------------------------------------------
ALTER TABLE order_shipments
  DROP CONSTRAINT IF EXISTS order_shipments_tracking_status_check;

ALTER TABLE order_shipments
  ADD CONSTRAINT order_shipments_tracking_status_check
  CHECK (tracking_status IN (
    'order_placed', 'order_confirmed', 'processing', 'packed',
    'dispatched', 'in_transit', 'out_for_delivery', 'delivery_attempted',
    'delivered', 'delayed', 'cancelled', 'returned'
  ));

-- ---------------------------------------------------------------------------
-- 2. Status history (order_tracking_events.status)
-- ---------------------------------------------------------------------------
ALTER TABLE order_tracking_events
  DROP CONSTRAINT IF EXISTS order_tracking_events_status_check;

ALTER TABLE order_tracking_events
  ADD CONSTRAINT order_tracking_events_status_check
  CHECK (status IN (
    'order_placed', 'order_confirmed', 'processing', 'packed',
    'dispatched', 'in_transit', 'out_for_delivery', 'delivery_attempted',
    'delivered', 'delayed', 'cancelled', 'returned'
  ));

-- ---------------------------------------------------------------------------
-- 3. Customer email log (one row per parcel per email type)
--
--   status values:
--     pending  - the row was claimed; the email is being sent
--     sent     - the email provider accepted the message
--     failed   - sending failed or email is not configured; see last_error
--
--   The unique key is what prevents duplicate emails. The row is inserted
--   before sending, so two requests for the same event cannot both send.
--   No email address or message content is stored here.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_tracking_notifications (
  id                BIGSERIAL PRIMARY KEY,
  order_id          INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  shipment_id       BIGINT  NOT NULL REFERENCES order_shipments(id) ON DELETE CASCADE,
  notification_type VARCHAR(30) NOT NULL
                    CHECK (notification_type IN ('dispatched', 'out_for_delivery', 'delivered')),
  status            VARCHAR(10) NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'sent', 'failed')),
  last_error        VARCHAR(200),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sent_at           TIMESTAMPTZ,
  CONSTRAINT order_tracking_notifications_once
    UNIQUE (shipment_id, notification_type),
  CONSTRAINT order_tracking_notifications_sent_has_time
    CHECK (status <> 'sent' OR sent_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS order_tracking_notifications_order_idx
  ON order_tracking_notifications (order_id);

COMMIT;