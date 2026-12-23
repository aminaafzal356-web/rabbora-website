-- ---------------------------------------------------------------
-- ROLLBACK for automation_workflows.sql
--
-- NEVER run this as part of the forward migration. Run it by hand only if the
-- automation module must be undone.
--
-- Non-destructive: each table and its named indexes are RENAMED with a
-- timestamp, not dropped, so the alert and run history is kept. Renaming the
-- indexes matters: a retired table keeps its index names, and a later
-- CREATE INDEX IF NOT EXISTS would otherwise skip the new index.
-- ---------------------------------------------------------------

DO $$
DECLARE
  stamp TEXT := to_char(now(), 'YYYYMMDDHH24MISS');
  t TEXT;
  i TEXT;
BEGIN
  FOREACH t IN ARRAY ARRAY['automation_alerts', 'automation_runs', 'automation_rule_settings'] LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I RENAME TO %I', t, t || '_retired_' || stamp);
    END IF;
  END LOOP;
  FOREACH i IN ARRAY ARRAY['automation_alerts_open_once_idx', 'automation_alerts_status_idx',
                           'automation_runs_status_idx', 'automation_runs_rule_idx'] LOOP
    IF to_regclass('public.' || i) IS NOT NULL THEN
      EXECUTE format('ALTER INDEX %I RENAME TO %I', i, i || '_retired_' || stamp);
    END IF;
  END LOOP;
END $$;