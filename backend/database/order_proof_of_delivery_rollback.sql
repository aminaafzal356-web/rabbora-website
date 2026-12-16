-- ============================================================================
-- Rollback for order_proof_of_delivery.sql
--
-- Renames order_proofs (and its index and sequence) with a timestamp, so it
-- is taken out of use but its stored images are kept. It never deletes rows.
-- Re-running the migration afterwards creates a new, empty table.
--
-- NOT RUN ON PRODUCTION. Run only after approval and a backup.
-- ============================================================================

BEGIN;

DO $$
DECLARE
  t text;
  i text;
  s text;
  -- Short stamp: keeps every renamed name under PostgreSQL's 63-character limit.
  stamp text := to_char(clock_timestamp(), 'YYYYMMDDHH24MISS') || '_' || substr(md5(random()::text), 1, 4);
BEGIN
  FOREACH t IN ARRAY ARRAY['order_proofs']
  LOOP
    IF to_regclass('public.' || t) IS NOT NULL THEN
      EXECUTE format('ALTER TABLE %I RENAME TO %I', t, t || '_retired_' || stamp);
      RAISE NOTICE 'Kept as %', t || '_retired_' || stamp;
    END IF;
  END LOOP;

  -- Constraint-backed indexes keep their names, so they are renamed too.
  FOREACH i IN ARRAY ARRAY['order_proofs_order_idx', 'order_proofs_pkey', 'order_proofs_one_per_kind']
  LOOP
    IF to_regclass('public.' || i) IS NOT NULL THEN
      EXECUTE format('ALTER INDEX %I RENAME TO %I', i, i || '_' || stamp);
    END IF;
  END LOOP;

  FOREACH s IN ARRAY ARRAY['order_proofs_id_seq']
  LOOP
    IF to_regclass('public.' || s) IS NOT NULL THEN
      EXECUTE format('ALTER SEQUENCE %I RENAME TO %I', s, s || '_' || stamp);
    END IF;
  END LOOP;
END $$;

COMMIT;