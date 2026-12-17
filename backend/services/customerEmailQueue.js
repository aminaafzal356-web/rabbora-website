// Rabbora Living — shared delivery rules for customer emails.
//
// Used by the order tracking emails (order_tracking_notifications) and the
// order confirmation emails (order_emails). Each email type supplies only
// its own "deliver" function; everything else lives here:
//
//   * Claims. A row is claimed with a single UPDATE before any send, so two
//     processes (or a double-click) can never send the same email twice.
//     A sent row can never be claimed again.
//   * Lease. A claimed row is locked for LEASE_MINUTES. If the process dies
//     mid-send, the row is picked up again after the lease, never before.
//   * Limits. Automatic retries stop after MAX_AUTO_ATTEMPTS. Manual retries
//     stop after MAX_TOTAL_ATTEMPTS. Nothing is retried endlessly.
//   * Permanent failures (no recipient, bad address, order cancelled) are
//     never retried, automatically or by hand.
//   * History. Every attempt is written to email_attempts. Only the error
//     code is stored, never a message, an address or the email body.
//
// Delivery is at-least-once in one narrow case: if the process stops after
// the provider accepted a message but before the row was marked sent, the
// lease expires and the message may be sent again. That is the trade-off
// for never losing a message, and it is the only path that can duplicate.

const db = require("../config/db");

const MAX_AUTO_ATTEMPTS = 3;
const MAX_TOTAL_ATTEMPTS = 6;
const LEASE_MINUTES = 10;
// A row created but never sent is treated as stranded after this many minutes.
const STRANDED_AFTER_MINUTES = 10;
// Minutes to wait after attempt 1, then after attempt 2.
const BACKOFF_MINUTES = [5, 30];

// Table names and foreign keys come only from this whitelist.
const KINDS = {
  tracking: { table: "order_tracking_notifications", fk: "tracking_notification_id", hasManual: true },
  order: { table: "order_emails", fk: "order_email_id", hasManual: true },
};

const PERMANENT_CODES = new Set([
  "no-recipient",
  "invalid-address",
  "order-cancelled",
  "EENVELOPE",
]);

function backoffMinutes(attemptNo) {
  return BACKOFF_MINUTES[Math.min(Math.max(attemptNo - 1, 0), BACKOFF_MINUTES.length - 1)];
}

// Turns any error (or a plain code string) into a short, safe code and a kind.
// "transient" = worth retrying. "permanent" = never retried.
function classify(errOrCode) {
  let code = "unknown";
  let responseCode = null;
  if (typeof errOrCode === "string") {
    code = errOrCode;
  } else if (errOrCode) {
    if (typeof errOrCode.code === "string" && errOrCode.code) code = errOrCode.code;
    else if (errOrCode.name) code = String(errOrCode.name);
    responseCode = Number(errOrCode.responseCode) || null;
  }
  code = code.replace(/[^A-Za-z0-9_\-]/g, "").slice(0, 60) || "unknown";

  let kind = "transient";
  if (PERMANENT_CODES.has(code)) kind = "permanent";
  // Mail server 5xx replies mean the message itself was refused (e.g. no
  // such mailbox). 4xx replies are temporary.
  if (responseCode && responseCode >= 500 && responseCode < 600) {
    kind = "permanent";
    code = `SMTP-${responseCode}`;
  } else if (responseCode && responseCode >= 400 && responseCode < 500) {
    code = `SMTP-${responseCode}`;
  }
  return { code, kind };
}

function kindOf(kind) {
  const k = KINDS[kind];
  if (!k) throw new Error("unknown email kind");
  return k;
}

// Atomically claims a row for one attempt. Returns the row, or null when the
// row is not in a state that allows this attempt.
//   mode 'first'  : the row was just created and has never been tried
//   mode 'auto'   : a pending row whose retry time has come
//   mode 'manual' : a failed row that an admin asked to retry
async function claim(kind, id, mode) {
  const k = kindOf(kind);
  // Each mode uses exactly the parameters it needs (Postgres rejects unused ones).
  let where;
  let params;
  if (mode === "first") {
    where = "status = 'pending' AND attempts = 0";
    params = [id, LEASE_MINUTES];
  } else if (mode === "auto") {
    where = "status = 'pending' AND next_attempt_at IS NOT NULL AND next_attempt_at <= CURRENT_TIMESTAMP AND attempts < $3";
    params = [id, LEASE_MINUTES, MAX_AUTO_ATTEMPTS];
  } else if (mode === "manual") {
    where = "status = 'failed' AND (failure_kind IS NULL OR failure_kind <> 'permanent') AND attempts < $3";
    params = [id, LEASE_MINUTES, MAX_TOTAL_ATTEMPTS];
  } else {
    throw new Error("unknown mode");
  }
  const manualSet = k.hasManual && mode === "manual" ? ", manual_retries = manual_retries + 1" : "";
  const r = await db.query(
    `UPDATE ${k.table}
        SET status = 'pending',
            attempts = attempts + 1,
            last_attempt_at = CURRENT_TIMESTAMP,
            next_attempt_at = CURRENT_TIMESTAMP + make_interval(mins => $2)
            ${manualSet}
      WHERE id = $1 AND ${where}
      RETURNING *`,
    params
  );
  return r.rows[0] || null;
}

// Records the result of an attempt and the history row, in one transaction.
async function finish(kind, row, triggeredBy, adminUserId, outcome) {
  const k = kindOf(kind);
  const client = await db.pool.connect();
  try {
    await client.query("BEGIN");
    if (outcome.sent) {
      await client.query(
        `UPDATE ${k.table}
            SET status = 'sent', sent_at = CURRENT_TIMESTAMP,
                next_attempt_at = NULL, failure_kind = NULL, last_error = NULL
          WHERE id = $1`,
        [row.id]
      );
    } else {
      const { code, kind: failureKind } = outcome;
      // Automatic retries are scheduled only for the first attempts, and only
      // for transient failures. Manual attempts that fail stay failed until an
      // admin decides to try again.
      const scheduleAuto =
        failureKind === "transient" &&
        triggeredBy !== "manual" &&
        row.attempts < MAX_AUTO_ATTEMPTS;
      if (scheduleAuto) {
        await client.query(
          `UPDATE ${k.table}
              SET status = 'pending', failure_kind = 'transient', last_error = $2,
                  next_attempt_at = CURRENT_TIMESTAMP + make_interval(mins => $3)
            WHERE id = $1`,
          [row.id, code, backoffMinutes(row.attempts)]
        );
      } else {
        await client.query(
          `UPDATE ${k.table}
              SET status = 'failed', failure_kind = $2, last_error = $3,
                  next_attempt_at = NULL
            WHERE id = $1`,
          [row.id, failureKind, code]
        );
      }
    }
    await client.query(
      `INSERT INTO email_attempts
         (${k.fk}, attempt_no, triggered_by, outcome, error_code, failure_kind, admin_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        row.id,
        row.attempts,
        triggeredBy,
        outcome.sent ? "sent" : "failed",
        outcome.sent ? null : outcome.code,
        outcome.sent ? null : outcome.kind,
        adminUserId || null,
      ]
    );
    await client.query("COMMIT");
  } catch (err) {
    await client.query("ROLLBACK").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// Runs one attempt for a row. deliver(row) resolves when the provider accepted
// the message, or throws an error (or a code string). It must not be called
// for rows that were not claimed.
//
// Returns { outcome: "sent" | "failed", reason }. Never throws for a delivery
// problem; it throws only for database problems.
async function attempt(kind, id, { mode, triggeredBy, adminUserId, deliver }) {
  const row = await claim(kind, id, mode);
  if (!row) return { outcome: "skipped", reason: "not-claimable" };

  let result;
  try {
    const accepted = await deliver(row);
    if (accepted === true) {
      result = { sent: true };
    } else {
      // Sender reports false when the provider is not set up.
      const c = classify("not-configured");
      result = { sent: false, code: c.code, kind: c.kind };
    }
  } catch (err) {
    const c = classify(err);
    result = { sent: false, code: c.code, kind: c.kind };
    console.error(`[${kind}-email] attempt ${row.attempts} failed:`, c.code);
  }

  await finish(kind, row, triggeredBy, adminUserId, result);
  if (result.sent) return { outcome: "sent", reason: "sent" };
  return { outcome: "failed", reason: result.code, kind: result.kind };
}

// Why a manual retry is or is not possible for a row. Used to give the admin
// a clear answer before anything is claimed.
async function manualRetryProblem(kind, id) {
  const k = kindOf(kind);
  const r = await db.query(`SELECT status, failure_kind, attempts FROM ${k.table} WHERE id = $1`, [id]);
  const row = r.rows[0];
  if (!row) return { status: 404, code: "NOT_FOUND", message: "This email was not found." };
  if (row.status === "sent") return { status: 409, code: "ALREADY_SENT", message: "This email was already sent." };
  if (row.status === "pending") {
    return { status: 409, code: "ALREADY_QUEUED", message: "This email is already waiting to be sent. Try again later." };
  }
  if (row.failure_kind === "permanent") {
    return { status: 409, code: "NOT_RETRYABLE", message: "This email cannot be sent (for example, the order has no email address or was cancelled). Retrying will not help." };
  }
  if (row.attempts >= MAX_TOTAL_ATTEMPTS) {
    return { status: 409, code: "RETRY_LIMIT", message: `This email has already been tried ${MAX_TOTAL_ATTEMPTS} times. Check the email settings and the order before doing anything else.` };
  }
  return null;
}

// Rows whose automatic retry time has come.
async function dueIds(kind, limit) {
  const k = kindOf(kind);
  const r = await db.query(
    `SELECT id FROM ${k.table}
      WHERE status = 'pending' AND next_attempt_at IS NOT NULL
        AND next_attempt_at <= CURRENT_TIMESTAMP AND attempts < $2
      ORDER BY next_attempt_at ASC
      LIMIT $1`,
    [limit, MAX_AUTO_ATTEMPTS]
  );
  return r.rows.map((x) => x.id);
}

// Rows that were created but never claimed. This happens when the process
// stops between saving the row and its first send. Such a row has attempts = 0
// and no retry time, so dueIds() never sees it. It is picked up here once it
// is old enough that the request which created it is certainly finished.
// Returns ids only. The caller sends each one through attempt(..., {mode: 'first'}),
// which claims it atomically, so a second sweep cannot send it again.
async function strandedIds(kind, limit) {
  const k = kindOf(kind);
  const r = await db.query(
    `SELECT id FROM ${k.table}
      WHERE status = 'pending' AND attempts = 0 AND next_attempt_at IS NULL
        AND created_at < CURRENT_TIMESTAMP - make_interval(mins => $2)
      ORDER BY created_at ASC
      LIMIT $1`,
    [limit, STRANDED_AFTER_MINUTES]
  );
  return r.rows.map((x) => x.id);
}

// Rows whose process stopped during or after their last automatic attempt.
// The lease has expired, but attempts are already used up, so the sweep will
// not retry them. Each one is marked failed with the code 'interrupted' and
// one history row is written. An admin can then retry by hand (within the
// total limit). Returns the number of rows marked.
async function failInterrupted(kind, limit) {
  const k = kindOf(kind);
  const ids = (
    await db.query(
      `SELECT id FROM ${k.table}
        WHERE status = 'pending' AND attempts >= $2
          AND next_attempt_at IS NOT NULL AND next_attempt_at <= CURRENT_TIMESTAMP
        ORDER BY next_attempt_at ASC
        LIMIT $1`,
      [limit, MAX_AUTO_ATTEMPTS]
    )
  ).rows.map((x) => x.id);

  let marked = 0;
  for (const id of ids) {
    const client = await db.pool.connect();
    try {
      await client.query("BEGIN");
      // The conditions are repeated here so that a row sent or claimed in the
      // meantime is left alone.
      const u = await client.query(
        `UPDATE ${k.table}
            SET status = 'failed', failure_kind = 'transient', last_error = 'interrupted',
                next_attempt_at = NULL
          WHERE id = $1 AND status = 'pending' AND attempts >= $2
            AND next_attempt_at IS NOT NULL AND next_attempt_at <= CURRENT_TIMESTAMP
          RETURNING attempts`,
        [id, MAX_AUTO_ATTEMPTS]
      );
      if (u.rows[0]) {
        await client.query(
          `INSERT INTO email_attempts
             (${k.fk}, attempt_no, triggered_by, outcome, error_code, failure_kind, admin_user_id)
           VALUES ($1, $2, 'auto', 'failed', 'interrupted', 'transient', NULL)`,
          [id, u.rows[0].attempts]
        );
        marked += 1;
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }
  return marked;
}

module.exports = {
  attempt,
  classify,
  claim,
  dueIds,
  strandedIds,
  failInterrupted,
  manualRetryProblem,
  backoffMinutes,
  MAX_AUTO_ATTEMPTS,
  MAX_TOTAL_ATTEMPTS,
  LEASE_MINUTES,
  STRANDED_AFTER_MINUTES,
  KINDS,
};