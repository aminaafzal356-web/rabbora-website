// Rabbora Living — the migration preflight. Read-only; the failure cases run
// inside a transaction that is always rolled back, so nothing changes.
// Runs only on a local test database (RUN_DB_TESTS=1, ORDER_TRACKING_TEST_DB containing "test").
const { test, before, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const REAL_DB = process.env.ORDER_TRACKING_TEST_DB || "";
if (REAL_DB) process.env.DB_NAME = REAL_DB;
const RUN = process.env.RUN_DB_TESTS === "1" && /test/i.test(REAL_DB);
const FILE = path.join(__dirname, "..", "database", "order_tracking_preflight.sql");
const SQL = fs.readFileSync(FILE, "utf8");
const db = require("../config/db");

const realTest = (name, fn) => {
  if (!RUN) return test(name, { skip: "set RUN_DB_TESTS=1 and ORDER_TRACKING_TEST_DB to a database whose name contains 'test'" }, fn);
  return test(name, fn);
};

// Runs the preflight on one client inside a transaction, after an optional change, then rolls back.
// The preflight is a SELECT that returns one row per check. ok is false when any row is FAIL.
async function preflightAfter(change) {
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    if (change) await client.query(change);
    try {
      const res = await client.query(SQL);
      const fails = res.rows.filter((r) => r.result === "FAIL");
      return {
        ok: fails.length === 0,
        message: fails.map((r) => `${r.section} ${r.item}`).join("; "),
      };
    } catch (err) {
      return { ok: false, message: err.message };
    } finally {
      await client.query("ROLLBACK");
    }
  } finally {
    client.release();
  }
}

before(async () => {
  if (!RUN) return;
  // The migrations this preflight guards must already be applied to the test database.
  for (const f of ["order_tracking.sql", "order_tracking_statuses_and_notifications.sql", "order_tracking_email_retries_and_courier.sql", "order_tracking_parcel_locations.sql", "order_phase2_requests.sql"]) {
    await db.query(fs.readFileSync(path.join(__dirname, "..", "database", f), "utf8"));
  }
});
after(async () => { if (RUN) await db.pool.end(); });

test("the preflight file contains no data-changing statements", () => {
  const code = SQL.split("\n").filter((l) => !l.trim().startsWith("--")).join("\n");
  assert.ok(!/\b(INSERT|UPDATE|DELETE|DROP|TRUNCATE|ALTER|CREATE)\b/i.test(code.replace(/information_schema\.columns/gi, "")), "read only");
});

realTest("the preflight passes on the local test database", async () => {
  const r = await preflightAfter(null);
  assert.equal(r.ok, true, r.message);
});

realTest("the preflight refuses when a column a new table needs is missing (rolled back)", async () => {
  const r = await preflightAfter("ALTER TABLE order_emails RENAME COLUMN last_error TO last_error_renamed");
  assert.equal(r.ok, false);
  assert.match(r.message, /order_emails\.last_error/);
});

realTest("the preflight refuses when a parcel position column is missing once its table exists (rolled back)", async () => {
  const r = await preflightAfter("ALTER TABLE order_parcel_locations RENAME COLUMN accuracy_m TO accuracy_renamed");
  assert.equal(r.ok, false);
  assert.match(r.message, /order_parcel_locations\.accuracy_m/);
});

realTest("the preflight refuses when an order column the payment path needs is missing (rolled back)", async () => {
  const r = await preflightAfter("ALTER TABLE orders RENAME COLUMN awaiting_payment TO awaiting_payment_renamed");
  assert.equal(r.ok, false);
  assert.match(r.message, /B\. orders column awaiting_payment/);
});

realTest("a column that a later migration adds is not a blocker before that migration runs (rolled back)", async () => {
  // Simulates: order_tracking.sql applied, migration 3 not yet. The three
  // columns from migration 3 are absent, and order_emails does not exist.
  const r = await preflightAfter(
    "DROP TABLE email_attempts, order_emails CASCADE; " +
    "ALTER TABLE order_shipments DROP COLUMN courier_last_checked_at, DROP COLUMN courier_last_error; " +
    "ALTER TABLE order_tracking_events DROP COLUMN source, DROP COLUMN external_ref CASCADE"
  );
  assert.equal(r.ok, true, r.message);
});

realTest("after those rolled-back checks the test database is unchanged", async () => {
  const r = await db.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'order_emails' AND column_name = 'last_error'");
  assert.equal(r.rows.length, 1);
  const o = await db.query("SELECT column_name FROM information_schema.columns WHERE table_name = 'orders' AND column_name = 'awaiting_payment'");
  assert.equal(o.rows.length, 1);
});