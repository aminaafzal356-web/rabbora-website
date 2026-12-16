-- Rabbora Living — READ-ONLY preflight for the order tracking migrations.
--
-- Run in the Supabase SQL Editor BEFORE, and between, the order tracking
-- migrations. It only reads: SELECT and catalogue lookups. It creates,
-- changes and deletes nothing.
--
-- Run order of the migrations it checks:
--   1. order_tracking.sql                              creates couriers, order_shipments, order_tracking_events
--   2. order_tracking_statuses_and_notifications.sql   creates order_tracking_notifications, status rules
--   3. order_tracking_email_retries_and_courier.sql    creates order_emails, email_attempts, and ADDS columns
--                                                      to the tables above
--
-- A column that migration 3 adds is not expected yet until migration 3 has run.
-- Those rows show INFO until then, and FAIL only if migration 3 has run and the
-- column is still missing.
--
-- Output: one row per check, with a result column.
--   PASS  the check is satisfied.
--   INFO  expected at this stage (for example, a table or column not added yet).
--   FAIL  a blocker. Do not run the next migration until it is understood.
--
-- The whole result is ready to proceed when no row has result = FAIL.

WITH
base_tables(name) AS (
  VALUES ('users'), ('addresses'), ('orders'), ('order_items'), ('products'),
         ('product_variants'), ('inventory_items'), ('carts'), ('cart_items')
),
orders_columns(name) AS (
  VALUES ('user_id'), ('order_number'), ('status'), ('payment_status'),
         ('customer_email'), ('customer_name'), ('shipping_address'),
         ('billing_address'), ('subtotal'), ('shipping'), ('discount'), ('total'),
         ('awaiting_payment'), ('stripe_payment_intent_id')
),
tracking_tables(name) AS (
  VALUES ('couriers'), ('order_shipments'), ('order_tracking_events'),
         ('order_tracking_notifications'), ('order_emails'), ('email_attempts'),
         ('order_parcel_locations')
),
-- owner: 'base' = created by order_tracking.sql (and its own columns);
--        'statuses' = created by order_tracking_statuses_and_notifications.sql;
--        'email' = created or added by order_tracking_email_retries_and_courier.sql.
expected_columns(tbl, col, owner) AS (
  VALUES
  ('couriers', 'code', 'base'), ('couriers', 'name', 'base'),
  ('couriers', 'tracking_url_template', 'base'), ('couriers', 'is_active', 'base'),
  ('couriers', 'sort_order', 'base'),
  ('order_shipments', 'id', 'base'), ('order_shipments', 'order_id', 'base'),
  ('order_shipments', 'parcel_number', 'base'), ('order_shipments', 'courier_code', 'base'),
  ('order_shipments', 'courier_other_name', 'base'), ('order_shipments', 'tracking_number', 'base'),
  ('order_shipments', 'tracking_url', 'base'), ('order_shipments', 'tracking_status', 'base'),
  ('order_shipments', 'dispatched_at', 'base'), ('order_shipments', 'estimated_delivery_date', 'base'),
  ('order_shipments', 'delivered_at', 'base'), ('order_shipments', 'delivery_notes', 'base'),
  ('order_shipments', 'created_at', 'base'), ('order_shipments', 'updated_at', 'base'),
  ('order_shipments', 'courier_last_checked_at', 'email'),
  ('order_shipments', 'courier_last_error', 'email'),
  ('order_tracking_events', 'id', 'base'), ('order_tracking_events', 'shipment_id', 'base'),
  ('order_tracking_events', 'order_id', 'base'), ('order_tracking_events', 'status', 'base'),
  ('order_tracking_events', 'description', 'base'), ('order_tracking_events', 'location', 'base'),
  ('order_tracking_events', 'occurred_at', 'base'), ('order_tracking_events', 'created_by', 'base'),
  ('order_tracking_events', 'created_at', 'base'),
  ('order_tracking_events', 'source', 'email'),
  ('order_tracking_events', 'external_ref', 'email'),
  ('order_tracking_notifications', 'id', 'statuses'), ('order_tracking_notifications', 'order_id', 'statuses'),
  ('order_tracking_notifications', 'shipment_id', 'statuses'),
  ('order_tracking_notifications', 'notification_type', 'statuses'),
  ('order_tracking_notifications', 'status', 'statuses'),
  ('order_tracking_notifications', 'last_error', 'statuses'),
  ('order_tracking_notifications', 'created_at', 'statuses'),
  ('order_tracking_notifications', 'sent_at', 'statuses'),
  ('order_tracking_notifications', 'attempts', 'email'),
  ('order_tracking_notifications', 'next_attempt_at', 'email'),
  ('order_tracking_notifications', 'failure_kind', 'email'),
  ('order_tracking_notifications', 'last_attempt_at', 'email'),
  ('order_tracking_notifications', 'manual_retries', 'email'),
  ('order_emails', 'id', 'email'), ('order_emails', 'order_id', 'email'),
  ('order_emails', 'email_type', 'email'), ('order_emails', 'status', 'email'),
  ('order_emails', 'payment_status_at_send', 'email'), ('order_emails', 'attempts', 'email'),
  ('order_emails', 'manual_retries', 'email'), ('order_emails', 'next_attempt_at', 'email'),
  ('order_emails', 'failure_kind', 'email'), ('order_emails', 'last_error', 'email'),
  ('order_emails', 'last_attempt_at', 'email'), ('order_emails', 'created_at', 'email'),
  ('order_emails', 'sent_at', 'email'),
  ('email_attempts', 'id', 'email'), ('email_attempts', 'tracking_notification_id', 'email'),
  ('email_attempts', 'order_email_id', 'email'), ('email_attempts', 'attempt_no', 'email'),
  ('email_attempts', 'triggered_by', 'email'), ('email_attempts', 'outcome', 'email'),
  ('email_attempts', 'error_code', 'email'), ('email_attempts', 'failure_kind', 'email'),
  ('email_attempts', 'admin_user_id', 'email'), ('email_attempts', 'created_at', 'email'),
  -- owner 'location' = added by order_tracking_parcel_locations.sql (the whole table is new).
  ('order_parcel_locations', 'id', 'location'), ('order_parcel_locations', 'shipment_id', 'location'),
  ('order_parcel_locations', 'order_id', 'location'), ('order_parcel_locations', 'latitude', 'location'),
  ('order_parcel_locations', 'longitude', 'location'), ('order_parcel_locations', 'accuracy_m', 'location'),
  ('order_parcel_locations', 'recorded_at', 'location'), ('order_parcel_locations', 'source', 'location'),
  ('order_parcel_locations', 'created_by', 'location'), ('order_parcel_locations', 'created_at', 'location')
),
-- Index and constraint names the migrations create, and the table each belongs to.
expected_names(name, tbl) AS (
  VALUES
  ('order_shipments_order_idx', 'order_shipments'),
  ('order_shipments_order_parcel_unique', 'order_shipments'),
  ('order_shipments_id_order_key', 'order_shipments'),
  ('order_shipments_courier_tracking_unique', 'order_shipments'),
  ('order_tracking_events_shipment_idx', 'order_tracking_events'),
  ('order_tracking_events_order_idx', 'order_tracking_events'),
  ('order_tracking_events_external_unique', 'order_tracking_events'),
  ('order_tracking_notifications_once', 'order_tracking_notifications'),
  ('order_tracking_notifications_order_idx', 'order_tracking_notifications'),
  ('order_tracking_notifications_due_idx', 'order_tracking_notifications'),
  ('order_emails_once', 'order_emails'),
  ('order_emails_due_idx', 'order_emails'),
  ('email_attempts_tracking_no', 'email_attempts'),
  ('email_attempts_order_no', 'email_attempts'),
  ('order_parcel_locations_latest_idx', 'order_parcel_locations')
),
index_now AS (
  SELECT i.relname AS name, t.relname AS tbl
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_class t ON t.oid = x.indrelid
    JOIN pg_namespace n ON n.oid = i.relnamespace
   WHERE n.nspname = 'public'
),
results AS (
  -- A. Base tables the migrations and the order code depend on.
  SELECT 'A. base table'::text AS section, b.name AS item,
         CASE WHEN to_regclass('public.' || b.name) IS NULL THEN 'FAIL' ELSE 'PASS' END AS result,
         'needed by ecommerce_core.sql and online_payment_cart.sql'::text AS note
    FROM base_tables b

  UNION ALL
  -- B. Columns on orders and users that the migrations and code read.
  SELECT 'B. orders column', o.name,
         CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns c
                            WHERE c.table_schema = 'public' AND c.table_name = 'orders' AND c.column_name = o.name)
              THEN 'PASS' ELSE 'FAIL' END,
         'online payment and order code depend on this column'
    FROM orders_columns o
  UNION ALL
  SELECT 'B. users column', 'role',
         CASE WHEN EXISTS (SELECT 1 FROM information_schema.columns c
                            WHERE c.table_schema = 'public' AND c.table_name = 'users' AND c.column_name = 'role')
              THEN 'PASS' ELSE 'FAIL' END,
         'admin permission checks depend on this column'

  UNION ALL
  -- C. Tracking table names: free, already created by an earlier run, or taken by something else.
  SELECT 'C. tracking table', t.name,
         CASE
           WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                         WHERE n.nspname = 'public' AND c.relname = t.name AND c.relkind = 'r') THEN 'PASS'
           WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                         WHERE n.nspname = 'public' AND c.relname = t.name) THEN 'FAIL'
           ELSE 'INFO' END,
         CASE
           WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                         WHERE n.nspname = 'public' AND c.relname = t.name AND c.relkind = 'r')
             THEN 'table exists; its columns are checked in D'
           WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                         WHERE n.nspname = 'public' AND c.relname = t.name)
             THEN 'CONFLICT: a view, sequence or other object has this name'
           ELSE 'not created yet (expected before its migration runs)' END
    FROM tracking_tables t

  UNION ALL
  -- D. Columns of tracking tables. Columns added by migration 3 are INFO until it has run
  --    (detected by order_emails existing). Once it has run, a missing column is a FAIL.
  --    CREATE TABLE IF NOT EXISTS and ADD COLUMN IF NOT EXISTS would otherwise skip silently.
  SELECT 'D. tracking column', e.tbl || '.' || e.col,
         CASE
           WHEN e.owner = 'email' AND to_regclass('public.order_emails') IS NULL THEN 'INFO'
           WHEN to_regclass('public.' || e.tbl) IS NULL THEN 'INFO'
           WHEN EXISTS (SELECT 1 FROM information_schema.columns c
                         WHERE c.table_schema = 'public' AND c.table_name = e.tbl AND c.column_name = e.col)
             THEN 'PASS'
           ELSE 'FAIL' END,
         CASE
           WHEN e.owner = 'email' AND to_regclass('public.order_emails') IS NULL
             THEN 'added later by order_tracking_email_retries_and_courier.sql (expected at this stage)'
           WHEN to_regclass('public.' || e.tbl) IS NULL THEN 'table not created yet'
           WHEN EXISTS (SELECT 1 FROM information_schema.columns c
                         WHERE c.table_schema = 'public' AND c.table_name = e.tbl AND c.column_name = e.col)
             THEN 'present'
           ELSE 'MISSING: migration 3 has run, but this column is absent' END
    FROM expected_columns e

  UNION ALL
  -- E. Index and constraint names. A name already used on a different table would make
  --    CREATE INDEX IF NOT EXISTS skip the index that the code needs.
  SELECT 'E. index/constraint name', e.name,
         CASE
           WHEN i.tbl IS NULL THEN 'PASS'
           WHEN i.tbl = e.tbl THEN 'INFO'
           ELSE 'FAIL' END,
         CASE
           WHEN i.tbl IS NULL THEN 'name is free'
           WHEN i.tbl = e.tbl THEN 'already exists on the expected table'
           ELSE 'CONFLICT: this name is used by table ' || i.tbl END
    FROM expected_names e
    LEFT JOIN index_now i ON i.name = e.name

  UNION ALL
  -- F. Unexpected CHECK constraints on the status columns. The statuses migration stops
  --    when it finds one, so this shows the problem before the migration starts.
  SELECT 'F. status CHECK', 'order_shipments.tracking_status',
         CASE
           WHEN to_regclass('public.order_shipments') IS NULL THEN 'INFO'
           WHEN (SELECT COUNT(*) FROM pg_constraint k
                  WHERE k.conrelid = to_regclass('public.order_shipments') AND k.contype = 'c'
                    AND pg_get_constraintdef(k.oid) ILIKE '%tracking_status%'
                    AND k.conname <> 'order_shipments_tracking_status_check') = 0 THEN 'PASS'
           ELSE 'FAIL' END,
         'an unexpected CHECK on this column would block the statuses migration'
  UNION ALL
  SELECT 'F. status CHECK', 'order_tracking_events.status',
         CASE
           WHEN to_regclass('public.order_tracking_events') IS NULL THEN 'INFO'
           WHEN (SELECT COUNT(*) FROM pg_constraint k
                  WHERE k.conrelid = to_regclass('public.order_tracking_events') AND k.contype = 'c'
                    AND pg_get_constraintdef(k.oid) ILIKE '%status IN%'
                    AND k.conname <> 'order_tracking_events_status_check') = 0 THEN 'PASS'
           ELSE 'FAIL' END,
         'an unexpected CHECK on this column would block the statuses migration'

  UNION ALL
  -- G. Existing rows that the new status rules would reject. Read with query_to_xml,
  --    and only run when the table exists (CASE short-circuits).
  SELECT 'G. existing data', 'order_shipments rows with a status outside the 12 allowed',
         CASE
           WHEN to_regclass('public.order_shipments') IS NULL THEN 'INFO'
           WHEN (xpath('/row/n/text()', query_to_xml($q$
                  SELECT COUNT(*) AS n FROM order_shipments
                   WHERE tracking_status NOT IN ('order_placed','order_confirmed','processing','packed',
                         'dispatched','in_transit','out_for_delivery','delivery_attempted',
                         'delivered','delayed','cancelled','returned')
                 $q$, false, true, '')))[1]::text::int = 0 THEN 'PASS'
           ELSE 'FAIL' END,
         'the statuses migration would fail on these rows'
  UNION ALL
  SELECT 'G. existing data', 'order_tracking_events rows with a status outside the 12 allowed',
         CASE
           WHEN to_regclass('public.order_tracking_events') IS NULL THEN 'INFO'
           WHEN (xpath('/row/n/text()', query_to_xml($q$
                  SELECT COUNT(*) AS n FROM order_tracking_events
                   WHERE status NOT IN ('order_placed','order_confirmed','processing','packed',
                         'dispatched','in_transit','out_for_delivery','delivery_attempted',
                         'delivered','delayed','cancelled','returned')
                 $q$, false, true, '')))[1]::text::int = 0 THEN 'PASS'
           ELSE 'FAIL' END,
         'the statuses migration would fail on these rows'

  UNION ALL
  -- I. The next file to run, from what is already present. Information only: it
  --    never blocks. Migration 3 needs order_tracking_notifications, so it must follow 2.
  SELECT 'I. next migration', 'run next',
         'INFO',
         CASE
           WHEN to_regclass('public.order_shipments') IS NULL THEN 'order_tracking.sql'
           WHEN to_regclass('public.order_tracking_notifications') IS NULL THEN 'order_tracking_statuses_and_notifications.sql'
           WHEN to_regclass('public.order_emails') IS NULL THEN 'order_tracking_email_retries_and_courier.sql'
           WHEN to_regclass('public.order_parcel_locations') IS NULL THEN 'order_tracking_parcel_locations.sql'
           ELSE 'none: all four order tracking migrations are present' END

  UNION ALL
  -- H. Approximate sizes, for information only (from planner statistics, not exact counts).
  SELECT 'H. size (estimate)', c.relname,
         'INFO',
         'approximately ' || GREATEST(c.reltuples, 0)::bigint || ' rows'
    FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relkind = 'r'
     AND c.relname IN ('orders', 'users', 'order_shipments', 'order_tracking_events',
                       'order_tracking_notifications', 'order_emails', 'email_attempts',
                       'order_parcel_locations')
),
summary AS (
  SELECT 'Z. overall'::text AS section,
         CASE WHEN EXISTS (SELECT 1 FROM results WHERE result = 'FAIL')
              THEN 'NOT READY: review every FAIL row before running the next migration'
              ELSE 'NO BLOCKERS FOUND: proceed only with the approval and backup already agreed' END AS item,
         (SELECT COUNT(*)::text FROM results WHERE result = 'FAIL') AS result,
         'number of FAIL rows'::text AS note
)
SELECT section, item, result, note FROM results
UNION ALL
SELECT section, item, result, note FROM summary
ORDER BY section, item;