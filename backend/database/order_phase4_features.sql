-- ============================================================================
-- Rabbora Living — Phase 4 features (permanent delivery preferences, SMS consent
-- and delivery history, delivery feedback, premium delivery options).
--
-- Adds six tables. Nothing existing is changed, dropped or deleted.
--   customer_delivery_preferences  permanent account-level instructions (feature 4)
--   sms_consents                   explicit SMS consent and opt-out per customer (feature 5)
--   sms_messages                   SMS queue and delivery history, no message text (feature 5)
--   delivery_feedback              1–5 star rating and optional comment per parcel (feature 6)
--   delivery_service_options       admin-configured premium delivery services (feature 8)
--   order_delivery_selections      the option a customer chose for one order (feature 8)
--
-- Money: this migration does not change any price, payment or Stripe record.
-- A chosen premium option is recorded with its price at selection time. Adding
-- that charge to the payment is a separate checkout change and is NOT part of
-- this migration (see the Phase 4 report).
--
-- NOT RUN ON PRODUCTION. Review it, then run it once in the Supabase SQL Editor
-- after approval and a backup. Apply the Batch 1 file (order_support_tickets.sql)
-- first.
--
-- Safe to run more than once: IF NOT EXISTS everywhere. The safety check stops,
-- and changes nothing, if one of these names is already taken by a non-table.
--
-- Rollback: order_phase4_features_rollback.sql
-- ============================================================================

BEGIN;

-- 0. Safety check. Stop, change nothing, if a name is taken by a non-table object.
DO $$
DECLARE
  n text;
BEGIN
  FOREACH n IN ARRAY ARRAY['customer_delivery_preferences', 'sms_consents', 'sms_messages',
                           'delivery_feedback', 'delivery_service_options', 'order_delivery_selections'] LOOP
    IF to_regclass('public.' || n) IS NOT NULL
       AND NOT EXISTS (
         SELECT 1 FROM pg_class c JOIN pg_namespace s ON s.oid = c.relnamespace
          WHERE s.nspname = 'public' AND c.relname = n AND c.relkind = 'r'
       ) THEN
      RAISE EXCEPTION '% exists but is not a table. Nothing was changed. Review it before running this migration.', n;
    END IF;
  END LOOP;
END $$;

-- 1. Permanent delivery preferences (feature 4). One row per customer account.
--    Orders never overwrite these; they are only suggested on an order that has
--    no order-specific instructions yet.
CREATE TABLE IF NOT EXISTS customer_delivery_preferences (
  user_id       INTEGER      PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  instructions  VARCHAR(500),
  safe_place    VARCHAR(200),
  updated_at    TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 2. SMS consent (feature 5). One row per customer. Consent is recorded only
--    after the customer ticks the consent box; withdrawing keeps the history.
CREATE TABLE IF NOT EXISTS sms_consents (
  user_id        INTEGER      PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  phone_e164     VARCHAR(20)  NOT NULL CHECK (phone_e164 ~ '^\+[1-9][0-9]{7,14}$'),
  status         VARCHAR(20)  NOT NULL CHECK (status IN ('granted', 'withdrawn')),
  consented_at   TIMESTAMPTZ  NOT NULL,
  withdrawn_at   TIMESTAMPTZ,
  updated_at     TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT sms_consents_withdrawn_check
    CHECK ((status = 'withdrawn') = (withdrawn_at IS NOT NULL))
);

-- 3. SMS queue and delivery history (feature 5). The message text and the full
--    phone number are never stored: only the last four digits and a template name.
--    dedupe_key stops the same event from being queued twice.
CREATE TABLE IF NOT EXISTS sms_messages (
  id                    BIGSERIAL    PRIMARY KEY,
  user_id               INTEGER      REFERENCES users(id) ON DELETE SET NULL,
  order_id              INTEGER      REFERENCES orders(id) ON DELETE SET NULL,
  category              VARCHAR(30)  NOT NULL
                        CHECK (category IN ('order_update', 'delivery_update', 'rescheduling', 'feedback_reminder')),
  template              VARCHAR(40)  NOT NULL CHECK (template ~ '^[a-z_]{3,40}$'),
  dedupe_key            VARCHAR(200) NOT NULL UNIQUE,
  phone_last4           VARCHAR(4)   NOT NULL CHECK (phone_last4 ~ '^[0-9]{4}$'),
  status                VARCHAR(20)  NOT NULL DEFAULT 'queued'
                        CHECK (status IN ('queued', 'sent', 'failed', 'skipped', 'not_sent')),
  reason                VARCHAR(60),
  attempts              INTEGER      NOT NULL DEFAULT 0 CHECK (attempts >= 0 AND attempts <= 10),
  next_attempt_at       TIMESTAMPTZ,
  provider_message_id   VARCHAR(200),
  last_error_code       VARCHAR(40),
  created_at            TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at            TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- A message is "sent" only with a provider message id.
  CONSTRAINT sms_messages_sent_check
    CHECK ((status = 'sent') = (provider_message_id IS NOT NULL))
);

CREATE INDEX IF NOT EXISTS sms_messages_due_idx ON sms_messages (status, next_attempt_at);
CREATE INDEX IF NOT EXISTS sms_messages_user_idx ON sms_messages (user_id, created_at DESC);

-- 4. Delivery feedback (feature 6). One rating per parcel. Staff can hide an
--    entry from the public view without deleting it.
CREATE TABLE IF NOT EXISTS delivery_feedback (
  id            BIGSERIAL     PRIMARY KEY,
  order_id      INTEGER       NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  shipment_id   BIGINT        NOT NULL,
  user_id       INTEGER       REFERENCES users(id) ON DELETE SET NULL,
  rating        SMALLINT      NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment       VARCHAR(1000),
  is_hidden     BOOLEAN       NOT NULL DEFAULT FALSE,
  hidden_by     INTEGER       REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT delivery_feedback_parcel_order_fk
    FOREIGN KEY (shipment_id, order_id)
    REFERENCES order_shipments (id, order_id)
    ON DELETE CASCADE
);

CREATE UNIQUE INDEX IF NOT EXISTS delivery_feedback_one_per_parcel_idx ON delivery_feedback (shipment_id);
CREATE INDEX IF NOT EXISTS delivery_feedback_created_idx ON delivery_feedback (created_at DESC);

-- 5. Premium delivery services (feature 8). Admin configures them. A service is
--    offered to a customer only when it is active, has a price, and the order
--    meets its rules. Nothing is shown as active until an admin turns it on.
CREATE TABLE IF NOT EXISTS delivery_service_options (
  id                          BIGSERIAL    PRIMARY KEY,
  code                        VARCHAR(40)  NOT NULL UNIQUE CHECK (code ~ '^[a-z][a-z0-9_]{1,39}$'),
  label                       VARCHAR(80)  NOT NULL CHECK (char_length(label) >= 2),
  description                 VARCHAR(300),
  price_pence                 INTEGER      NOT NULL CHECK (price_pence >= 0),
  min_order_pence             INTEGER      NOT NULL DEFAULT 0 CHECK (min_order_pence >= 0),
  postcode_prefixes           TEXT[]       NOT NULL DEFAULT '{}',
  active                      BOOLEAN      NOT NULL DEFAULT FALSE,
  created_at                  TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at                  TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by                  INTEGER      REFERENCES users(id) ON DELETE SET NULL
);

-- 6. The option a customer chose for one order. The label and price are copied
--    at selection time so later admin edits do not change past orders.
CREATE TABLE IF NOT EXISTS order_delivery_selections (
  order_id              INTEGER      PRIMARY KEY REFERENCES orders(id) ON DELETE CASCADE,
  option_id             BIGINT       REFERENCES delivery_service_options(id) ON DELETE SET NULL,
  label_snapshot        VARCHAR(80)  NOT NULL,
  price_pence_snapshot  INTEGER      NOT NULL CHECK (price_pence_snapshot >= 0),
  selected_at           TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- 7. Row-level security (Supabase). Enabled with NO policies on purpose: the
--    anon and authenticated roles used by the Supabase Data API get no access
--    to these six tables. The backend connects as the table owner, which bypasses
--    RLS, so the application is not affected. Before go-live, confirm in Supabase
--    that the backend's database role is the table owner or has BYPASSRLS (see the
--    Phase 4 verification checklist). Re-running this section is harmless.
ALTER TABLE customer_delivery_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_consents ENABLE ROW LEVEL SECURITY;
ALTER TABLE sms_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_feedback ENABLE ROW LEVEL SECURITY;
ALTER TABLE delivery_service_options ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_delivery_selections ENABLE ROW LEVEL SECURITY;

COMMIT;