-- Rabbora Living — order tracking, Part 1 (parcels per order)
-- ---------------------------------------------------------------
-- Adds three NEW tables and changes nothing that already exists:
--   couriers                 the courier list (Royal Mail, DPD, Evri, Other, ...)
--   order_shipments          one row per parcel; many parcels per order
--   order_tracking_events    history of each parcel (status changes and notes)
--
-- The orders table is NOT altered. Its status, payment, inventory and
-- checkout data stay exactly as they were.
--
-- Safe to run more than once: every statement uses IF NOT EXISTS or
-- ON CONFLICT DO NOTHING. Run it in one go; the BEGIN/COMMIT pair makes it
-- all-or-nothing. Rollback: database/order_tracking_rollback.sql.

BEGIN;

-- ---------------------------------------------------------------------
-- 1. Couriers. To add a courier later (DHL, UPS, Parcelforce ...),
--    insert one row here. No code change is needed for the list itself.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS couriers (
  code                  VARCHAR(30) PRIMARY KEY
                        CHECK (code ~ '^[a-z0-9_]+$'),
  name                  VARCHAR(100) NOT NULL CHECK (length(name) > 0),
  -- Optional link pattern, e.g. 'https://example.com/track?id={tracking}'.
  tracking_url_template VARCHAR(300)
                        CHECK (tracking_url_template IS NULL OR tracking_url_template ~ '^https://'),
  is_active             BOOLEAN NOT NULL DEFAULT TRUE,
  sort_order            SMALLINT NOT NULL DEFAULT 100
);

INSERT INTO couriers (code, name, sort_order) VALUES
  ('royal_mail', 'Royal Mail', 10),
  ('dpd',        'DPD',        20),
  ('evri',       'Evri',       30),
  ('other',      'Other',      90)
ON CONFLICT (code) DO NOTHING;

-- ---------------------------------------------------------------------
-- 2. Parcels. An order can have several parcels; each has its own courier,
--    tracking number and status. Parcel statuses move forward only; the
--    allowed moves are checked in the application (orderTrackingService).
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_shipments (
  id                      BIGSERIAL PRIMARY KEY,
  order_id                INTEGER NOT NULL REFERENCES orders (id) ON DELETE RESTRICT,
  -- 1, 2, 3 ... within one order.
  parcel_number           SMALLINT NOT NULL CHECK (parcel_number >= 1),
  courier_code            VARCHAR(30) NOT NULL REFERENCES couriers (code),
  -- Required when courier_code = 'other'; empty otherwise.
  courier_other_name      VARCHAR(100)
                          CHECK (courier_other_name IS NULL OR length(courier_other_name) BETWEEN 1 AND 100),
  -- Stored in upper case (the application normalises it), so a duplicate
  -- check is not fooled by lower/upper case. NULL until the parcel is booked.
  tracking_number         VARCHAR(40),
  tracking_url            VARCHAR(500)
                          CHECK (tracking_url IS NULL OR tracking_url ~ '^https://'),
  tracking_status         VARCHAR(30) NOT NULL DEFAULT 'order_placed'
                          CHECK (tracking_status IN (
                            'order_placed', 'order_confirmed', 'processing',
                            'dispatched', 'in_transit', 'out_for_delivery',
                            'delivered', 'cancelled', 'returned'
                          )),
  dispatched_at           TIMESTAMP,
  estimated_delivery_date DATE,
  delivered_at            TIMESTAMP,
  delivery_notes          TEXT CHECK (delivery_notes IS NULL OR length(delivery_notes) <= 500),
  created_at              TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at              TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,

  -- One parcel number per order.
  CONSTRAINT order_shipments_order_parcel_unique UNIQUE (order_id, parcel_number),
  -- Target of the composite foreign key in order_tracking_events.
  CONSTRAINT order_shipments_id_order_key UNIQUE (id, order_id),
  -- The same tracking number can't be used twice for the same courier.
  -- (Several NULL tracking numbers are allowed.)
  CONSTRAINT order_shipments_courier_tracking_unique UNIQUE (courier_code, tracking_number),
  CONSTRAINT order_shipments_other_name_required
    CHECK (courier_code <> 'other' OR courier_other_name IS NOT NULL),
  CONSTRAINT order_shipments_other_name_only_for_other
    CHECK (courier_code = 'other' OR courier_other_name IS NULL)
);

CREATE INDEX IF NOT EXISTS order_shipments_order_idx
  ON order_shipments (order_id);

-- ---------------------------------------------------------------------
-- 3. Parcel history. Each row belongs to one parcel AND its order. The
--    composite foreign key stops an event from being attached to the wrong
--    order, even if the application has a bug.
-- ---------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_tracking_events (
  id          BIGSERIAL PRIMARY KEY,
  shipment_id BIGINT NOT NULL,
  order_id    INTEGER NOT NULL,
  -- The parcel status at the time of the event.
  status      VARCHAR(30) NOT NULL
              CHECK (status IN (
                'order_placed', 'order_confirmed', 'processing',
                'dispatched', 'in_transit', 'out_for_delivery',
                'delivered', 'cancelled', 'returned'
              )),
  description VARCHAR(300) CHECK (description IS NULL OR length(description) <= 300),
  location    VARCHAR(120) CHECK (location IS NULL OR length(location) <= 120),
  occurred_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by  INTEGER REFERENCES users (id) ON DELETE SET NULL,
  created_at  TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT order_tracking_events_parcel_fk
    FOREIGN KEY (shipment_id, order_id)
    REFERENCES order_shipments (id, order_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS order_tracking_events_shipment_idx
  ON order_tracking_events (shipment_id, occurred_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS order_tracking_events_order_idx
  ON order_tracking_events (order_id);

COMMIT;