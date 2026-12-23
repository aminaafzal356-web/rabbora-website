-- ---------------------------------------------------------------
-- Automation and retention (Phase 5, Module 4)
--
-- Creates:
--   automation_rule_settings  one row per rule: enabled flag and threshold (admin editable)
--   automation_runs           log of every rule evaluation, with status, attempts and retries
--   automation_alerts         admin alerts; one OPEN alert per target per rule
--
-- Requires purchasing.sql (purchase_orders) and order_tracking.sql (order_shipments).
--
-- What this does NOT do:
--   * It sends no email and no SMS. Customer marketing is a list for admin action only.
--   * It does not change orders, stock, prices or customer data.
--
-- Safe to run more than once. Rollback: automation_workflows_rollback.sql.
-- ---------------------------------------------------------------

CREATE TABLE IF NOT EXISTS automation_rule_settings (
  id              SERIAL PRIMARY KEY,
  rule_key        VARCHAR(40) NOT NULL UNIQUE
                  CHECK (rule_key ~ '^[a-z_]{3,40}$'),
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  -- Meaning depends on the rule: hours (order_stale), days (dormant_customers),
  -- pounds (high_value_customers). 0 where a rule has no threshold.
  threshold_value INTEGER NOT NULL DEFAULT 0 CHECK (threshold_value BETWEEN 0 AND 100000),
  updated_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by      INTEGER REFERENCES users(id) ON DELETE SET NULL
);

INSERT INTO automation_rule_settings (rule_key, enabled, threshold_value) VALUES
  ('low_stock',            TRUE, 0),
  ('po_overdue',           TRUE, 0),
  ('order_stale',          TRUE, 24),
  ('shipment_delayed',     TRUE, 0),
  ('dormant_customers',    TRUE, 180),
  ('high_value_customers', TRUE, 500)
ON CONFLICT (rule_key) DO NOTHING;

CREATE TABLE IF NOT EXISTS automation_runs (
  id            BIGSERIAL PRIMARY KEY,
  rule_key      VARCHAR(40) NOT NULL REFERENCES automation_rule_settings(rule_key) ON DELETE RESTRICT,
  status        VARCHAR(20) NOT NULL CHECK (status IN ('succeeded', 'failed', 'skipped')),
  attempts      INTEGER NOT NULL DEFAULT 1 CHECK (attempts BETWEEN 1 AND 10),
  alerts_opened INTEGER NOT NULL DEFAULT 0 CHECK (alerts_opened >= 0),
  alerts_resolved INTEGER NOT NULL DEFAULT 0 CHECK (alerts_resolved >= 0),
  -- A short error CODE only. Never a message from the database.
  last_error    VARCHAR(80),
  triggered_by  VARCHAR(20) NOT NULL DEFAULT 'admin' CHECK (triggered_by IN ('admin', 'retry')),
  actor_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE INDEX IF NOT EXISTS automation_runs_status_idx ON automation_runs (status, created_at);
CREATE INDEX IF NOT EXISTS automation_runs_rule_idx ON automation_runs (rule_key, created_at);

CREATE TABLE IF NOT EXISTS automation_alerts (
  id              BIGSERIAL PRIMARY KEY,
  rule_key        VARCHAR(40) NOT NULL REFERENCES automation_rule_settings(rule_key) ON DELETE RESTRICT,
  target_type     VARCHAR(30) NOT NULL CHECK (target_type ~ '^[a-z_]{3,30}$'),
  target_id       BIGINT NOT NULL CHECK (target_id > 0),
  status          VARCHAR(20) NOT NULL DEFAULT 'open'
                  CHECK (status IN ('open', 'acknowledged', 'resolved')),
  -- Short, non-personal text: stock names, order and PO numbers, dates. No customer details.
  message         VARCHAR(300) NOT NULL,
  run_id          BIGINT REFERENCES automation_runs(id) ON DELETE SET NULL,
  created_at      TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  acknowledged_at TIMESTAMP,
  acknowledged_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  resolved_at     TIMESTAMP
);

-- Duplicate prevention: at most one OPEN alert per rule and target.
CREATE UNIQUE INDEX IF NOT EXISTS automation_alerts_open_once_idx
  ON automation_alerts (rule_key, target_type, target_id)
  WHERE status = 'open';

CREATE INDEX IF NOT EXISTS automation_alerts_status_idx ON automation_alerts (status, created_at);

-- Row-level security: the admin API reads these with the server connection.
-- No public policy is created, so nothing is readable through the public API.
ALTER TABLE automation_rule_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE automation_alerts ENABLE ROW LEVEL SECURITY;