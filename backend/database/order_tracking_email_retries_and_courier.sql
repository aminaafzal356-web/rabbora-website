-- ============================================================================
-- Rabbora Living — email retries, attempt history, order confirmation emails,
-- and courier source tags.
--
-- NOT APPLIED TO PRODUCTION OR SUPABASE. Run only after approval, and only
-- after order_tracking_statuses_and_notifications.sql has been applied.
--
-- Safe to run more than once (every change is guarded).
-- Never deletes any row. Existing notification records are kept as they are.
-- The only data change is a one-off backfill: rows that were already sent or
-- failed count as one attempt (see section 1).
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Tracking email log: retry state
--
--   attempts          how many times the email has been tried
--   next_attempt_at   when the automatic sweep may try again (NULL when sent,
--                     or when no automatic retry is planned)
--   failure_kind      'transient' (worth retrying) or 'permanent' (never retried)
--   last_attempt_at   time of the most recent attempt
--   manual_retries    how many times an admin pressed Retry
-- ---------------------------------------------------------------------------
ALTER TABLE order_tracking_notifications
  ADD COLUMN IF NOT EXISTS attempts        SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS next_attempt_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS failure_kind    VARCHAR(10),
  ADD COLUMN IF NOT EXISTS last_attempt_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS manual_retries  SMALLINT NOT NULL DEFAULT 0;

-- Guards (added once, by name).
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_tracking_notifications_attempts_range') THEN
    ALTER TABLE order_tracking_notifications
      ADD CONSTRAINT order_tracking_notifications_attempts_range
      CHECK (attempts >= 0 AND attempts <= 50 AND manual_retries >= 0 AND manual_retries <= 50);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_tracking_notifications_failure_kind_check') THEN
    ALTER TABLE order_tracking_notifications
      ADD CONSTRAINT order_tracking_notifications_failure_kind_check
      CHECK (failure_kind IS NULL OR failure_kind IN ('transient', 'permanent'));
  END IF;
END $$;

-- One-off backfill: a row that is already sent or failed had one attempt.
UPDATE order_tracking_notifications
   SET attempts = 1
 WHERE attempts = 0 AND status IN ('sent', 'failed');

CREATE INDEX IF NOT EXISTS order_tracking_notifications_due_idx
  ON order_tracking_notifications (next_attempt_at)
  WHERE status = 'pending';

-- ---------------------------------------------------------------------------
-- 2. Order emails (order confirmation). One row per order per email type.
--
--   payment_status_at_send  the payment status that the email described
--   status                  pending | sent | failed (same meaning as above)
--
--   The unique key means a confirmation is never sent twice for the same order.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_emails (
  id                     BIGSERIAL PRIMARY KEY,
  order_id               INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  email_type             VARCHAR(30) NOT NULL CHECK (email_type IN ('order_confirmation')),
  status                 VARCHAR(10) NOT NULL DEFAULT 'pending'
                         CHECK (status IN ('pending', 'sent', 'failed')),
  payment_status_at_send VARCHAR(20) CHECK (payment_status_at_send IS NULL
                         OR payment_status_at_send IN ('unpaid', 'paid', 'refunded')),
  attempts               SMALLINT NOT NULL DEFAULT 0 CHECK (attempts >= 0 AND attempts <= 50),
  manual_retries         SMALLINT NOT NULL DEFAULT 0 CHECK (manual_retries >= 0 AND manual_retries <= 50),
  next_attempt_at        TIMESTAMPTZ,
  failure_kind           VARCHAR(10) CHECK (failure_kind IS NULL OR failure_kind IN ('transient', 'permanent')),
  last_error             VARCHAR(200),
  last_attempt_at        TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  sent_at                TIMESTAMPTZ,
  CONSTRAINT order_emails_once UNIQUE (order_id, email_type),
  CONSTRAINT order_emails_sent_has_time CHECK (status <> 'sent' OR sent_at IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS order_emails_due_idx
  ON order_emails (next_attempt_at) WHERE status = 'pending';

-- ---------------------------------------------------------------------------
-- 3. Attempt history for both email types (append-only in the application).
--    Exactly one of the two references is set on each row.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS email_attempts (
  id                        BIGSERIAL PRIMARY KEY,
  tracking_notification_id  BIGINT REFERENCES order_tracking_notifications(id) ON DELETE CASCADE,
  order_email_id            BIGINT REFERENCES order_emails(id) ON DELETE CASCADE,
  attempt_no                SMALLINT NOT NULL CHECK (attempt_no >= 1),
  triggered_by              VARCHAR(10) NOT NULL CHECK (triggered_by IN ('auto', 'manual', 'send')),
  outcome                   VARCHAR(10) NOT NULL CHECK (outcome IN ('sent', 'failed')),
  error_code                VARCHAR(60),
  failure_kind              VARCHAR(10) CHECK (failure_kind IS NULL OR failure_kind IN ('transient', 'permanent')),
  admin_user_id             INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT email_attempts_one_parent CHECK (
    (tracking_notification_id IS NULL) <> (order_email_id IS NULL)
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS email_attempts_tracking_no
  ON email_attempts (tracking_notification_id, attempt_no)
  WHERE tracking_notification_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS email_attempts_order_no
  ON email_attempts (order_email_id, attempt_no)
  WHERE order_email_id IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. Courier source for tracking events.
--    'manual'      entered by staff (the default, and every existing event)
--    'courier_api' received from a courier's tracking API
--    external_ref  the courier's own event id, so the same API event is never
--                  stored twice
-- ---------------------------------------------------------------------------
ALTER TABLE order_tracking_events
  ADD COLUMN IF NOT EXISTS source       VARCHAR(20) NOT NULL DEFAULT 'manual',
  ADD COLUMN IF NOT EXISTS external_ref VARCHAR(120);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'order_tracking_events_source_check') THEN
    ALTER TABLE order_tracking_events
      ADD CONSTRAINT order_tracking_events_source_check
      CHECK (source IN ('manual', 'courier_api'));
  END IF;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS order_tracking_events_external_unique
  ON order_tracking_events (shipment_id, external_ref)
  WHERE external_ref IS NOT NULL;

-- Courier sync state on each parcel (only used when a live courier is active).
ALTER TABLE order_shipments
  ADD COLUMN IF NOT EXISTS courier_last_checked_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS courier_last_error      VARCHAR(80);

COMMIT;