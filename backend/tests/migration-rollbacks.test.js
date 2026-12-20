// Static safety checks for the order tracking rollback scripts.
// A rollback must never delete history. These tests read the SQL files only;
// they do not connect to any database.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const DB_DIR = path.join(__dirname, "..", "database");

const ROLLBACKS = [
  "order_support_tickets_rollback.sql",
  "order_proof_of_delivery_rollback.sql",
  "order_phase2_requests_rollback.sql",
  "order_tracking_parcel_locations_rollback.sql",
  "order_tracking_email_retries_and_courier_rollback.sql",
  "order_tracking_statuses_and_notifications_rollback.sql",
  "order_tracking_rollback.sql",
];

// Statements that would destroy data. DROP CONSTRAINT is allowed: it is only
// used to replace a status rule, never to remove a table or a column.
const DESTRUCTIVE = [
  { name: "DROP TABLE", re: /\bDROP\s+TABLE\b/i },
  { name: "DROP COLUMN", re: /\bDROP\s+COLUMN\b/i },
  { name: "DROP SCHEMA", re: /\bDROP\s+SCHEMA\b/i },
  { name: "DROP SEQUENCE", re: /\bDROP\s+SEQUENCE\b/i },
  { name: "TRUNCATE", re: /\bTRUNCATE\b/i },
  { name: "DELETE FROM", re: /\bDELETE\s+FROM\b/i },
];

function sqlWithoutComments(file) {
  return fs
    .readFileSync(path.join(DB_DIR, file), "utf8")
    .split("\n")
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
}

for (const file of ROLLBACKS) {
  test(`${file} contains no data-destroying statement`, () => {
    const sql = sqlWithoutComments(file);
    for (const { name, re } of DESTRUCTIVE) {
      assert.doesNotMatch(sql, re, `${file} must not use ${name}`);
    }
  });

  test(`${file} runs in one transaction`, () => {
    const sql = sqlWithoutComments(file);
    assert.match(sql, /^\s*BEGIN;/m, `${file} needs BEGIN`);
    assert.match(sql, /^\s*COMMIT;/m, `${file} needs COMMIT`);
  });

  test(`${file} is marked not run`, () => {
    const text = fs.readFileSync(path.join(DB_DIR, file), "utf8");
    assert.match(text, /NOT RUN/, `${file} must say it has not been run`);
  });
}

test("the base tracking rollback refuses to run while later tables still exist", () => {
  const sql = fs.readFileSync(path.join(DB_DIR, "order_tracking_rollback.sql"), "utf8");
  assert.match(sql, /order_emails/);
  assert.match(sql, /order_tracking_notifications/);
  assert.match(sql, /RAISE EXCEPTION/);
});