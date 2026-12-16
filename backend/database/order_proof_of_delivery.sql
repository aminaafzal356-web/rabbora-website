-- ============================================================================
-- Rabbora Living — Proof of delivery (Phase 2, feature 2)
--
-- Adds one table: order_proofs. Each delivered parcel can have one delivery
-- photo and one customer signature image. Nothing existing changes.
--
-- Storage: the image bytes are kept IN THE DATABASE (BYTEA) and are never
-- written to the website folder. They are served only by the authenticated
-- API (the customer who owns the order, or staff), with "no-store" caching.
-- Allowed types: JPEG, PNG and WebP only. Each file is at most 2 MB.
--
-- NOT RUN ON PRODUCTION. Review it, then run it once in the Supabase SQL Editor
-- after approval, and only after a backup.
--
-- Safe to run more than once: IF NOT EXISTS everywhere. The safety check stops,
-- and changes nothing, if the name is already taken by a non-table.
--
-- Rollback: order_proof_of_delivery_rollback.sql
-- ============================================================================

BEGIN;

DO $$
DECLARE
  n text;
BEGIN
  FOREACH n IN ARRAY ARRAY['order_proofs', 'order_proofs_id_seq', 'order_proofs_order_idx', 'order_proofs_one_per_kind']
  LOOP
    IF EXISTS (SELECT 1 FROM pg_class WHERE relname = n)
       AND NOT EXISTS (SELECT 1 FROM pg_tables WHERE tablename = n)
       AND NOT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = n)
       AND NOT EXISTS (SELECT 1 FROM pg_sequences WHERE sequencename = n)
    THEN
      RAISE EXCEPTION 'Name % is already used by another database object. Nothing was changed.', n;
    END IF;
  END LOOP;
END $$;

CREATE TABLE IF NOT EXISTS order_proofs (
  id           BIGSERIAL PRIMARY KEY,
  order_id     INTEGER       NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  shipment_id  BIGINT        NOT NULL,
  kind         VARCHAR(20)   NOT NULL CHECK (kind IN ('photo', 'signature')),
  mime_type    VARCHAR(20)   NOT NULL CHECK (mime_type IN ('image/jpeg', 'image/png', 'image/webp')),
  byte_size    INTEGER       NOT NULL CHECK (byte_size BETWEEN 1 AND 2097152),
  content      BYTEA         NOT NULL,
  uploaded_by  INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at   TIMESTAMPTZ   NOT NULL DEFAULT CURRENT_TIMESTAMP,
  -- A proof belongs to a parcel of the same order.
  CONSTRAINT order_proofs_parcel_order_fk
    FOREIGN KEY (shipment_id, order_id)
    REFERENCES order_shipments (id, order_id)
    ON DELETE CASCADE,
  -- One photo and one signature per parcel. Uploading again replaces the old one.
  CONSTRAINT order_proofs_one_per_kind UNIQUE (shipment_id, kind),
  -- The stored size must match the stored bytes.
  CONSTRAINT order_proofs_size_matches CHECK (byte_size = octet_length(content))
);

CREATE INDEX IF NOT EXISTS order_proofs_order_idx ON order_proofs (order_id);

COMMIT;