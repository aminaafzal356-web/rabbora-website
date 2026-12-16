-- ============================================================================
-- Rabbora Living — Phase 2 customer requests (features 4, 6, 7, 8, 10)
--
-- Adds four tables. Nothing existing changes.
--   order_delivery_preferences   customer delivery instructions (one row per order)
--   delivery_reschedule_requests customer asks for a new delivery date; staff decide
--   order_issues                 damage, missing item, late delivery and similar reports
--   order_returns                return or replacement requests and their lifecycle
--
-- Money is never moved by this migration or its code. A return's "refund_recorded"
-- status is a record only; any refund is still made by staff in the payment system.
--
-- NOT RUN ON PRODUCTION. Review it, then run it once in the Supabase SQL Editor
-- after the approval for this change, and only after a backup.
--
-- Safe to run more than once: IF NOT EXISTS everywhere. The safety check stops,
-- and changes nothing, if one of these names is already taken by a non-table.
--
-- Rollback: order_phase2_requests_rollback.sql
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 0. Safety check. Stop, change nothing, if a name is taken by a view,
--    sequence or other object.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  n text;
BEGIN
  FOREACH n IN ARRAY ARRAY['order_delivery_preferences', 'delivery_reschedule_requests',
                           'order_issues', 'order_returns'] LOOP
    IF to_regclass('public.' || n) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
          WHERE s.nspname = 'public' AND c.relname = n AND c.relkind = 'r'
       ) THEN
      RAISE EXCEPTION '% exists but is not a table. Nothing was changed. Review it before running this migration.', n;
    END IF;
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- 1. Delivery instructions (feature 7). One row per order, saved by the customer
--    until the order is dispatched.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_delivery_preferences (
  order_id      INTEGER      PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  instructions  VARCHAR(500),
  safe_place    VARCHAR(200),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- ---------------------------------------------------------------------------
-- 2. Delivery rescheduling (feature 6). The customer asks for a new date for one
--    parcel. Staff approve or decline. Only one open request per parcel.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS delivery_reschedule_requests (
  id              BIGSERIAL PRIMARY KEY,
  order_id        INTEGER      NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  shipment_id     BIGINT       NOT NULL,
  requested_date  DATE         NOT NULL,
  status          VARCHAR(20)  NOT NULL DEFAULT 'requested'
                  CHECK (status IN ('requested', 'approved', 'declined', 'cancelled')),
  customer_note   VARCHAR(500),
  admin_note      VARCHAR(500),
  decided_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at      TIMESTAMPTZ,
  CONSTRAINT delivery_reschedule_parcel_order_fk
    FOREIGN KEY (shipment_id, order_id)
    REFERENCES order_shipments (id, order_id)
    ON DELETE CASCADE,
  -- Open requests have no decision time; decided requests always have one.
  CONSTRAINT delivery_reschedule_decided_check
    CHECK ((status = 'requested') = (decided_at IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS delivery_reschedule_one_open_idx
  ON delivery_reschedule_requests (shipment_id)
  WHERE status = 'requested';

CREATE INDEX IF NOT EXISTS delivery_reschedule_status_idx
  ON delivery_reschedule_requests (status, created_at);

-- ---------------------------------------------------------------------------
-- 3. Issues and complaints (feature 8). Optionally linked to one parcel.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_issues (
  id               BIGSERIAL PRIMARY KEY,
  order_id         INTEGER      NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  shipment_id      BIGINT,
  user_id          INTEGER REFERENCES users(id) ON DELETE SET NULL,
  category         VARCHAR(30)  NOT NULL
                   CHECK (category IN ('damaged', 'missing_item', 'wrong_item', 'late', 'delivery_driver', 'other')),
  description      VARCHAR(2000) NOT NULL CHECK (char_length(description) >= 10),
  status           VARCHAR(20)  NOT NULL DEFAULT 'open'
                   CHECK (status IN ('open', 'in_review', 'resolved', 'closed')),
  admin_resolution VARCHAR(2000),
  resolved_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at       TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  resolved_at      TIMESTAMPTZ,
  -- A parcel named on an issue must belong to the same order (NULL = whole order).
  CONSTRAINT order_issues_parcel_order_fk
    FOREIGN KEY (shipment_id, order_id)
    REFERENCES order_shipments (id, order_id)
    ON DELETE CASCADE,
  -- resolved_at is set exactly when the issue is resolved or closed.
  CONSTRAINT order_issues_resolved_check
    CHECK ((status IN ('resolved', 'closed')) = (resolved_at IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS order_issues_order_idx ON order_issues (order_id, created_at DESC);
CREATE INDEX IF NOT EXISTS order_issues_status_idx ON order_issues (status, created_at);

-- ---------------------------------------------------------------------------
-- 4. Returns and replacements (feature 10). One open request per order.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_returns (
  id                       BIGSERIAL PRIMARY KEY,
  order_id                 INTEGER      NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  user_id                  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  request_type             VARCHAR(20)  NOT NULL CHECK (request_type IN ('return', 'replacement')),
  reason                   VARCHAR(1000) NOT NULL CHECK (char_length(reason) >= 10),
  status                   VARCHAR(20)  NOT NULL DEFAULT 'requested'
                           CHECK (status IN ('requested', 'approved', 'rejected', 'item_received',
                                             'refund_recorded', 'replacement_sent', 'closed')),
  courier_tracking_number  VARCHAR(100),
  admin_note               VARCHAR(1000),
  created_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at               TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS order_returns_order_idx ON order_returns (order_id, created_at DESC);

CREATE UNIQUE INDEX IF NOT EXISTS order_returns_one_open_idx
  ON order_returns (order_id)
  WHERE status IN ('requested', 'approved', 'item_received');

COMMIT;