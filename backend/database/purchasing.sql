-- ============================================================================
-- Phase 5 — Module 2: suppliers, purchase orders, goods receiving, supplier invoices.
--
-- ADDITIVE. Every statement is CREATE ... IF NOT EXISTS, ADD COLUMN IF NOT EXISTS,
-- or a constraint replaced with the same name. No existing row or stock value is
-- changed. Safe to run more than once.
--
-- What it adds:
--   * suppliers                     — contact and business details (never invented)
--   * supplier_products             — which supplier supplies which product or size,
--                                     with their SKU and unit cost (in pence)
--   * purchase_orders               — statuses: draft, submitted, confirmed,
--                                     partially_received, received, cancelled
--   * purchase_order_lines          — products and quantities, with cost snapshots
--   * purchase_order_receipts       — each delivery (partial or complete). client_key
--                                     makes a double-submitted delivery impossible to
--                                     record twice.
--   * purchase_order_receipt_lines  — how much of each line arrived in each delivery
--   * supplier_invoices             — invoice references, one per supplier + number
--   * inventory_movements           — accepts 'purchase_receipt' and links to the PO
--   * inventory_items.last_unit_cost_pence — the most recent recorded unit cost
--                                     (set from goods receiving; NULL = no cost recorded)
--
-- Row Level Security is switched on for every new table, with no public policies.
-- Run on the local disposable test database first. Then Supabase, only after review.
-- ============================================================================

CREATE TABLE IF NOT EXISTS suppliers (
  id                SERIAL PRIMARY KEY,
  name              VARCHAR(120) NOT NULL CHECK (length(btrim(name)) > 0),
  contact_name      VARCHAR(120),
  email             VARCHAR(254) CHECK (email IS NULL OR email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'),
  phone             VARCHAR(30),
  address           TEXT CHECK (address IS NULL OR length(address) <= 500),
  account_reference VARCHAR(80),
  payment_terms     VARCHAR(120),
  notes             TEXT CHECK (notes IS NULL OR length(notes) <= 2000),
  is_active         BOOLEAN   NOT NULL DEFAULT TRUE,
  created_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX IF NOT EXISTS suppliers_name_unique_idx ON suppliers (lower(btrim(name)));

CREATE TABLE IF NOT EXISTS supplier_products (
  id                 SERIAL PRIMARY KEY,
  supplier_id        INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE CASCADE,
  product_id         INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
  product_variant_id INTEGER,
  supplier_sku       VARCHAR(64),
  unit_cost_pence    INTEGER NOT NULL CHECK (unit_cost_pence >= 0),
  is_active          BOOLEAN   NOT NULL DEFAULT TRUE,
  created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT supplier_products_variant_same_product
    FOREIGN KEY (product_variant_id, product_id)
    REFERENCES product_variants (id, product_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS supplier_products_product_level_idx
  ON supplier_products (supplier_id, product_id) WHERE product_variant_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS supplier_products_variant_idx
  ON supplier_products (supplier_id, product_variant_id) WHERE product_variant_id IS NOT NULL;

CREATE SEQUENCE IF NOT EXISTS purchase_order_number_seq START 1;

CREATE TABLE IF NOT EXISTS purchase_orders (
  id                 SERIAL PRIMARY KEY,
  po_number          VARCHAR(30) NOT NULL UNIQUE
                     DEFAULT ('PO-' || to_char(CURRENT_DATE, 'YYMMDD') || '-' || nextval('purchase_order_number_seq')),
  supplier_id        INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  status             VARCHAR(20) NOT NULL DEFAULT 'draft'
                     CHECK (status IN ('draft', 'submitted', 'confirmed', 'partially_received', 'received', 'cancelled')),
  expected_date      DATE,
  supplier_reference VARCHAR(80),
  notes              TEXT CHECK (notes IS NULL OR length(notes) <= 2000),
  total_pence        INTEGER NOT NULL DEFAULT 0 CHECK (total_pence >= 0),
  submitted_at       TIMESTAMP,
  confirmed_at       TIMESTAMP,
  completed_at       TIMESTAMP,
  cancelled_at       TIMESTAMP,
  created_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS purchase_orders_supplier_idx ON purchase_orders (supplier_id, created_at DESC);
CREATE INDEX IF NOT EXISTS purchase_orders_status_idx ON purchase_orders (status, created_at DESC);

CREATE TABLE IF NOT EXISTS purchase_order_lines (
  id                  SERIAL PRIMARY KEY,
  purchase_order_id   INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  -- Kept for stock; SET NULL so purchase history survives a removed stock record.
  inventory_item_id   INTEGER REFERENCES inventory_items(id) ON DELETE SET NULL,
  product_id          INTEGER REFERENCES products(id) ON DELETE SET NULL,
  product_variant_id  INTEGER,
  -- Snapshots, never changed after the order is created.
  product_name        VARCHAR(255) NOT NULL CHECK (length(btrim(product_name)) > 0),
  size_label          VARCHAR(100),
  supplier_sku        VARCHAR(64),
  quantity_ordered    INTEGER NOT NULL CHECK (quantity_ordered > 0),
  quantity_received   INTEGER NOT NULL DEFAULT 0 CHECK (quantity_received >= 0),
  unit_cost_pence     INTEGER NOT NULL CHECK (unit_cost_pence >= 0),
  line_total_pence    INTEGER NOT NULL CHECK (line_total_pence >= 0),
  CONSTRAINT purchase_order_lines_received_within_ordered CHECK (quantity_received <= quantity_ordered),
  CONSTRAINT purchase_order_lines_total_matches CHECK (line_total_pence = unit_cost_pence * quantity_ordered)
);
CREATE INDEX IF NOT EXISTS purchase_order_lines_po_idx ON purchase_order_lines (purchase_order_id);
CREATE INDEX IF NOT EXISTS purchase_order_lines_item_idx ON purchase_order_lines (inventory_item_id);

CREATE TABLE IF NOT EXISTS purchase_order_receipts (
  id                 SERIAL PRIMARY KEY,
  purchase_order_id  INTEGER NOT NULL REFERENCES purchase_orders(id) ON DELETE CASCADE,
  client_key         VARCHAR(64) NOT NULL CHECK (length(client_key) >= 8),
  delivery_reference VARCHAR(80),
  note               TEXT CHECK (note IS NULL OR length(note) <= 500),
  received_at        TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT purchase_order_receipts_once UNIQUE (purchase_order_id, client_key)
);

CREATE TABLE IF NOT EXISTS purchase_order_receipt_lines (
  id                       SERIAL PRIMARY KEY,
  receipt_id               INTEGER NOT NULL REFERENCES purchase_order_receipts(id) ON DELETE CASCADE,
  purchase_order_line_id   INTEGER NOT NULL REFERENCES purchase_order_lines(id) ON DELETE CASCADE,
  quantity_received        INTEGER NOT NULL CHECK (quantity_received > 0),
  CONSTRAINT purchase_order_receipt_lines_once UNIQUE (receipt_id, purchase_order_line_id)
);

CREATE TABLE IF NOT EXISTS supplier_invoices (
  id                 SERIAL PRIMARY KEY,
  supplier_id        INTEGER NOT NULL REFERENCES suppliers(id) ON DELETE RESTRICT,
  purchase_order_id  INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL,
  invoice_number     VARCHAR(80) NOT NULL CHECK (length(btrim(invoice_number)) > 0),
  invoice_date       DATE NOT NULL,
  due_date           DATE,
  amount_pence       INTEGER NOT NULL CHECK (amount_pence >= 0),
  notes              TEXT CHECK (notes IS NULL OR length(notes) <= 500),
  created_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at         TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT supplier_invoices_number_unique UNIQUE (supplier_id, invoice_number)
);
CREATE INDEX IF NOT EXISTS supplier_invoices_po_idx ON supplier_invoices (purchase_order_id);

-- Stock movements: goods received, linked to the purchase order.
-- Find the existing movement-type check by its definition, not its name. A table
-- renamed by an earlier rollback keeps its old constraint names, so a name lookup
-- could miss the live check and leave the old list of types in force.
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
     WHERE conrelid = 'public.inventory_movements'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) ILIKE '%movement_type%'
  LOOP
    EXECUTE format('ALTER TABLE public.inventory_movements DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;
ALTER TABLE inventory_movements
  ADD CONSTRAINT inventory_movements_movement_type_check
  CHECK (movement_type IN ('opening', 'adjustment', 'order_sale', 'order_restock', 'purchase_receipt'));
ALTER TABLE inventory_movements
  ADD COLUMN IF NOT EXISTS purchase_order_id INTEGER REFERENCES purchase_orders(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS inventory_movements_po_idx ON inventory_movements (purchase_order_id);

-- Latest recorded unit cost for each stock record (from goods receiving only).
ALTER TABLE inventory_items
  ADD COLUMN IF NOT EXISTS last_unit_cost_pence INTEGER
  CHECK (last_unit_cost_pence IS NULL OR last_unit_cost_pence >= 0);

ALTER TABLE suppliers ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_products ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_receipts ENABLE ROW LEVEL SECURITY;
ALTER TABLE purchase_order_receipt_lines ENABLE ROW LEVEL SECURITY;
ALTER TABLE supplier_invoices ENABLE ROW LEVEL SECURITY;