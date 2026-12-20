-- ============================================================================
-- Rabbora Living — support tickets and customer notifications (Phase 4, Batch 1)
--
-- Extends the Phase 2 issue table (order_issues) and adds four tables:
--   order_issues             + assigned_to, client_token, last_activity_at,
--                              three new categories, and the statuses
--                              awaiting_customer (and keeps in_review as "In Progress")
--   order_issue_messages     ticket thread: customer and staff replies, staff
--                              internal notes (never shown to customers), and
--                              status events
--   order_issue_attachments  images attached to a message (stored as bytes in the
--                              database, never in the website folder)
--   admin_activity_log       audit trail of staff actions (reused by later batches)
--   customer_notifications   the customer's notification centre
--
-- Nothing is dropped. Existing rows, columns and Phase 2 behaviour are kept.
-- The only changed rule is the category and status CHECK list, which becomes a
-- superset of the old one, so every existing row still passes.
--
-- Safe to run more than once. Constraint names can differ between databases
-- (for example "_check2" after a rollback and re-apply), so the old CHECK
-- constraints are found by name pattern, not by an exact name.
--
-- NOT RUN ON PRODUCTION. Review it, then apply it in the Supabase SQL Editor
-- only after approval and a backup. Rollback: order_support_tickets_rollback.sql
-- ============================================================================

BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Extra columns on order_issues (additive).
-- ---------------------------------------------------------------------------
ALTER TABLE order_issues ADD COLUMN IF NOT EXISTS assigned_to INTEGER REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE order_issues ADD COLUMN IF NOT EXISTS client_token VARCHAR(64);
ALTER TABLE order_issues ADD COLUMN IF NOT EXISTS last_activity_at TIMESTAMPTZ;
UPDATE order_issues SET last_activity_at = COALESCE(updated_at, created_at) WHERE last_activity_at IS NULL;
ALTER TABLE order_issues ALTER COLUMN last_activity_at SET DEFAULT CURRENT_TIMESTAMP;
ALTER TABLE order_issues ALTER COLUMN last_activity_at SET NOT NULL;

-- ---------------------------------------------------------------------------
-- 2. Wider category and status rules. The old CHECK constraints are found by
--    name pattern and replaced. Nothing else on the table is touched; the
--    resolved_at rule (order_issues_resolved_check) is not matched.
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'order_issues'::regclass
       AND contype = 'c'
       AND (conname LIKE 'order_issues_category\_%' OR conname LIKE 'order_issues_status\_%')
  LOOP
    EXECUTE format('ALTER TABLE order_issues DROP CONSTRAINT %I', c.conname);
  END LOOP;

  ALTER TABLE order_issues ADD CONSTRAINT order_issues_category_ck
    CHECK (category IN ('damaged', 'missing_item', 'wrong_item', 'late', 'delivery_driver', 'other',
                        'missing_parcel', 'failed_delivery', 'incorrect_delivery_info'));

  ALTER TABLE order_issues ADD CONSTRAINT order_issues_status_ck
    CHECK (status IN ('open', 'in_review', 'awaiting_customer', 'resolved', 'closed'));
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS order_issues_client_token_idx
  ON order_issues (order_id, client_token) WHERE client_token IS NOT NULL;
CREATE INDEX IF NOT EXISTS order_issues_assigned_idx ON order_issues (assigned_to, status);
CREATE INDEX IF NOT EXISTS order_issues_activity_idx ON order_issues (last_activity_at DESC);

-- ---------------------------------------------------------------------------
-- 3. The ticket thread.
--    message           customer or staff reply, visible to the customer
--    internal_note     staff only, NEVER shown to customers
--    event             a status or assignment record, visible to the customer
--                      (it says what changed, never who inside the team)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_issue_messages (
  id              BIGSERIAL PRIMARY KEY,
  issue_id        BIGINT       NOT NULL REFERENCES order_issues(id) ON DELETE CASCADE,
  order_id        INTEGER      NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  author_user_id  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  author_role     VARCHAR(10)  NOT NULL CHECK (author_role IN ('customer', 'admin', 'system')),
  kind            VARCHAR(20)  NOT NULL CHECK (kind IN ('message', 'internal_note', 'event')),
  body            VARCHAR(2000) NOT NULL CHECK (char_length(body) >= 1),
  client_token    VARCHAR(64),
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT order_issue_messages_kind_role_ck CHECK (
    (kind = 'message'       AND author_role IN ('customer', 'admin'))
    OR (kind = 'internal_note' AND author_role = 'admin')
    OR (kind = 'event'         AND author_role IN ('admin', 'system'))
  )
);

CREATE INDEX IF NOT EXISTS order_issue_messages_issue_idx ON order_issue_messages (issue_id, created_at, id);
CREATE UNIQUE INDEX IF NOT EXISTS order_issue_messages_token_idx
  ON order_issue_messages (issue_id, client_token) WHERE client_token IS NOT NULL;

-- ---------------------------------------------------------------------------
-- 4. Images attached to a message. Only JPEG, PNG and WebP, at most 2 MB,
--    and the stored size must match the bytes.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS order_issue_attachments (
  id               BIGSERIAL PRIMARY KEY,
  issue_id         BIGINT       NOT NULL REFERENCES order_issues(id) ON DELETE CASCADE,
  message_id       BIGINT REFERENCES order_issue_messages(id) ON DELETE CASCADE,
  order_id         INTEGER      NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  uploaded_by      INTEGER REFERENCES users(id) ON DELETE SET NULL,
  mime_type        VARCHAR(20)  NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  size_bytes       INTEGER      NOT NULL CHECK (size_bytes > 0 AND size_bytes <= 2097152),
  content          BYTEA        NOT NULL,
  created_at       TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT order_issue_attachments_size_ck CHECK (octet_length(content) = size_bytes)
);

CREATE INDEX IF NOT EXISTS order_issue_attachments_issue_idx ON order_issue_attachments (issue_id, id);

-- ---------------------------------------------------------------------------
-- 5. Audit trail of staff actions. No foreign keys on the references, so the
--    history survives if a record is later removed. Details hold short facts
--    (status before and after, assignee id), never message text.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS admin_activity_log (
  id              BIGSERIAL PRIMARY KEY,
  actor_user_id   INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action          VARCHAR(60)  NOT NULL,
  entity_type     VARCHAR(40)  NOT NULL,
  entity_id       BIGINT,
  order_id        INTEGER,
  details         JSONB        NOT NULL DEFAULT '{}'::jsonb,
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS admin_activity_entity_idx ON admin_activity_log (entity_type, entity_id, created_at);

-- ---------------------------------------------------------------------------
-- 6. Customer notification centre. One row per notification for one customer.
--    dedupe_key includes the customer id, so the same event is stored only once.
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS customer_notifications (
  id              BIGSERIAL PRIMARY KEY,
  user_id         INTEGER      NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  order_id        INTEGER REFERENCES orders(id) ON DELETE CASCADE,
  category        VARCHAR(30)  NOT NULL
                  CHECK (category IN ('order_update', 'delivery_update', 'support_ticket',
                                      'rescheduling', 'return_replacement', 'feedback_reminder')),
  title           VARCHAR(120) NOT NULL,
  body            VARCHAR(500) NOT NULL,
  link_path       VARCHAR(200) CHECK (link_path IS NULL OR link_path LIKE '/%'),
  dedupe_key      VARCHAR(120),
  created_at      TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP,
  read_at         TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS customer_notifications_dedupe_idx
  ON customer_notifications (dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS customer_notifications_user_idx ON customer_notifications (user_id, created_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS customer_notifications_unread_idx ON customer_notifications (user_id) WHERE read_at IS NULL;

COMMIT;