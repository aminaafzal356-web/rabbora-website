// Rabbora Living — SMS notifications for customers (Phase 4, feature 5).
//
// Built on the provider adapter in smsService.js. Today NO provider is registered
// and no credentials are configured, so every SMS is recorded as "not_sent" with
// the reason "provider_not_configured". Nothing is ever reported as sent without
// a provider message id.
//
// Rules:
//   * Consent first. A customer gets SMS only after they tick the consent box
//     (consent must be the boolean true). They can withdraw at any time; a
//     withdrawn customer is never sent anything, including messages already queued.
//   * Message text is built from a fixed template at send time. It is never stored.
//     The database keeps the template name, the last four digits of the number,
//     and the provider's id. The full number is kept only in sms_consents, where
//     it is needed to send.
//   * Deduplication: each event has a dedupe key, stored with a unique index.
//     The same event is queued once.
//   * Retries: a temporary provider error is retried with growing waits
//     (2, 4, 8, 16 minutes), up to 5 attempts. Then the message is marked failed.
//   * Delivery history: every queued message keeps its status, reason, attempts
//     and provider id, and staff can see it in the admin screen.
//   * Nothing here runs by itself. processDueSms() must be called (the admin screen
//     has a button for it). A scheduled runner is an external setup step.

const db = require("../config/db");
const { AppError, validationError } = require("../utils/AppError");
const { withTransaction } = require("../utils/transaction");
const sms = require("./smsService");

const MAX_ATTEMPTS = 5;
const CATEGORIES = ["order_update", "delivery_update", "rescheduling", "feedback_reminder"];

// Fixed wording. Only the order number is filled in. No names, addresses or amounts.
const TEMPLATES = Object.freeze({
  order_update: "Rabbora Living: order {orderNumber} has been updated. Log in to your account to see it.",
  delivery_update: "Rabbora Living: there is an update on the delivery for order {orderNumber}. Log in to your account to see it.",
  rescheduling: "Rabbora Living: your request about the delivery date for order {orderNumber} has been decided. Log in to see it.",
  feedback_reminder: "Rabbora Living: how was your delivery for order {orderNumber}? You can rate it in your account.",
});

function bodyOf(body) {
  return body && typeof body === "object" && !Array.isArray(body) ? body : {};
}

function renderTemplate(template, orderNumber) {
  const text = TEMPLATES[template];
  if (!text) return null;
  return text.replace("{orderNumber}", String(orderNumber || "your order").replace(/[^A-Za-z0-9-]/g, "").slice(0, 30));
}

function backoffMinutes(attempts) {
  return Math.pow(2, attempts); // 2, 4, 8, 16 minutes
}

// ---- customer consent ----

async function getConsent(userId) {
  const r = await db.query(
    `SELECT status, RIGHT(phone_e164, 4) AS phone_last4,
            to_char(consented_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS consented_at,
            to_char(withdrawn_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS withdrawn_at
       FROM sms_consents WHERE user_id = $1`,
    [userId]
  );
  const row = r.rows[0];
  const provider = sms.status();
  return {
    status: row ? row.status : null,
    phoneLast4: row && row.status === "granted" ? row.phone_last4 : null,
    consentedAt: row ? row.consented_at : null,
    withdrawnAt: row ? row.withdrawn_at || null : null,
    // Tells the page whether SMS can be sent at all. Names only, never values.
    providerEnabled: provider.enabled === true,
    providerReason: provider.enabled ? null : provider.reason,
  };
}

async function grantConsent(userId, body) {
  const b = bodyOf(body);
  const errors = [];
  if (b.consent !== true) errors.push({ field: "consent", message: "Tick the box to agree to receive SMS messages." });
  const phone = typeof b.phone === "string" ? b.phone.replace(/[\s()-]/g, "") : "";
  if (!sms.E164.test(phone)) {
    errors.push({ field: "phone", message: "Enter your mobile number in international format, for example +447700900000." });
  }
  if (errors.length) throw validationError(errors);
  await db.query(
    `INSERT INTO sms_consents (user_id, phone_e164, status, consented_at, withdrawn_at, updated_at)
     VALUES ($1, $2, 'granted', CURRENT_TIMESTAMP, NULL, CURRENT_TIMESTAMP)
     ON CONFLICT (user_id) DO UPDATE
       SET phone_e164 = EXCLUDED.phone_e164,
           status = 'granted',
           consented_at = CURRENT_TIMESTAMP,
           withdrawn_at = NULL,
           updated_at = CURRENT_TIMESTAMP`,
    [userId, phone]
  );
  return getConsent(userId);
}

async function withdrawConsent(userId) {
  const r = await db.query(
    `UPDATE sms_consents
        SET status = 'withdrawn', withdrawn_at = CURRENT_TIMESTAMP, updated_at = CURRENT_TIMESTAMP
      WHERE user_id = $1 AND status = 'granted'
      RETURNING user_id`,
    [userId]
  );
  if (!r.rows[0] && !(await getConsent(userId)).status) {
    throw new AppError(404, "NO_SMS_CONSENT", "You have not agreed to SMS messages.");
  }
  return getConsent(userId);
}

// ---- queueing ----

// Queues one SMS for one customer event. Never throws for a normal "no": returns
// { queued, reason }. Safe to call inside another transaction? No: call it after commit.
async function queueSms({ userId, orderId, orderNumber, category, template, dedupeKey }) {
  if (!CATEGORIES.includes(category) || !TEMPLATES[template] || !dedupeKey) {
    return { queued: false, reason: "invalid_request" };
  }
  const consent = await db.query(
    "SELECT status, RIGHT(phone_e164, 4) AS phone_last4 FROM sms_consents WHERE user_id = $1",
    [userId]
  );
  const c = consent.rows[0];
  if (!c || c.status !== "granted") return { queued: false, reason: "no_consent" };

  const provider = sms.status();
  const status = provider.enabled ? "queued" : "not_sent";
  const reason = provider.enabled ? null : "provider_not_configured";
  const key = `sms:${userId}:${dedupeKey}`.slice(0, 200);
  // The due time comes from this process's clock, so a message queued now is due
  // as soon as the next run starts (the database clock could be a few ms ahead).
  const dueAt = new Date().toISOString();
  const r = await db.query(
    `INSERT INTO sms_messages
       (user_id, order_id, category, template, dedupe_key, phone_last4, status, reason, next_attempt_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id`,
    [userId, orderId || null, category, template, key, c.phone_last4, status, reason, dueAt]
  );
  if (!r.rows[0]) return { queued: false, reason: "duplicate" };
  return { queued: status === "queued", reason: status === "queued" ? "queued" : reason };
}

// ---- sending (run by an admin button or an external scheduler) ----

// Sends queued messages that are due. Returns a count of each outcome.
async function processDueSms({ limit = 20, now = new Date() } = {}) {
  const counts = { sent: 0, retry: 0, failed: 0, skipped: 0, not_sent: 0 };
  const due = await withTransaction(async (client) => {
    const r = await client.query(
      `SELECT m.id, m.template, m.attempts, m.order_id, c.status AS consent_status, c.phone_e164
         FROM sms_messages m
         LEFT JOIN sms_consents c ON c.user_id = m.user_id
        WHERE m.status = 'queued' AND m.next_attempt_at <= $1
        ORDER BY m.next_attempt_at ASC, m.id ASC
        LIMIT $2
        FOR UPDATE OF m SKIP LOCKED`,
      [now.toISOString(), Math.max(1, Math.min(100, Number(limit) || 20))]
    );
    // Claim the rows inside the same transaction, so another run does not pick them up
    // once the lock is released. Each outcome below sets the real next step.
    if (r.rows.length) {
      await client.query(
        "UPDATE sms_messages SET next_attempt_at = $2 WHERE id = ANY($1::bigint[])",
        [r.rows.map((x) => x.id), new Date(now.getTime() + 5 * 60000).toISOString()]
      );
    }
    return r.rows;
  });

  for (const m of due) {
    if (m.consent_status !== "granted" || !m.phone_e164) {
      await db.query("UPDATE sms_messages SET status = 'skipped', reason = 'consent_withdrawn', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [m.id]);
      counts.skipped += 1;
      continue;
    }
    const orderRow = m.order_id
      ? await db.query("SELECT order_number FROM orders WHERE id = $1", [m.order_id])
      : { rows: [] };
    const body = renderTemplate(m.template, orderRow.rows[0] && orderRow.rows[0].order_number);
    const result = await sms.sendSms({ to: m.phone_e164, body }, process.env);

    if (result.sent) {
      await db.query(
        `UPDATE sms_messages
            SET status = 'sent', reason = 'sent', attempts = attempts + 1,
                provider_message_id = $2, next_attempt_at = NULL, updated_at = CURRENT_TIMESTAMP
          WHERE id = $1`,
        [m.id, result.providerMessageId]
      );
      counts.sent += 1;
    } else if (result.reason === "provider_error" || result.reason === "provider_not_confirmed") {
      const attempts = Number(m.attempts) + 1;
      if (attempts >= MAX_ATTEMPTS) {
        await db.query(
          `UPDATE sms_messages SET status = 'failed', reason = 'max_attempts', attempts = $2,
                  last_error_code = $3, next_attempt_at = NULL, updated_at = CURRENT_TIMESTAMP
            WHERE id = $1`,
          [m.id, attempts, result.code || null]
        );
        counts.failed += 1;
      } else {
        await db.query(
          `UPDATE sms_messages SET attempts = $2, last_error_code = $3, reason = 'retry_scheduled',
                  next_attempt_at = $4, updated_at = CURRENT_TIMESTAMP
            WHERE id = $1`,
          [m.id, attempts, result.code || null, new Date(now.getTime() + backoffMinutes(attempts) * 60000).toISOString()]
        );
        counts.retry += 1;
      }
    } else if (result.reason === "invalid_message") {
      await db.query("UPDATE sms_messages SET status = 'failed', reason = 'invalid_message', updated_at = CURRENT_TIMESTAMP WHERE id = $1", [m.id]);
      counts.failed += 1;
    } else {
      // Provider not set up or not supported: never reported as sent.
      await db.query(
        "UPDATE sms_messages SET status = 'not_sent', reason = 'provider_not_configured', updated_at = CURRENT_TIMESTAMP WHERE id = $1",
        [m.id]
      );
      counts.not_sent += 1;
    }
  }
  return counts;
}

// ---- staff ----

async function adminStatus() {
  const provider = sms.status();
  const r = await db.query(
    `SELECT status, COUNT(*) AS n FROM sms_messages
      WHERE created_at >= CURRENT_TIMESTAMP - INTERVAL '30 days' GROUP BY status`
  );
  const byStatus = {};
  for (const row of r.rows) byStatus[row.status] = Number(row.n);
  return {
    provider: provider.enabled ? { enabled: true, name: provider.provider } : { enabled: false, reason: provider.reason, missingSettings: provider.missing || [] },
    last30Days: byStatus,
  };
}

// Delivery history. No full phone numbers and no message text.
async function adminList(limit = 200) {
  const r = await db.query(
    `SELECT m.id, m.category, m.template, m.status, m.reason, m.attempts, m.last_error_code,
            m.phone_last4, m.provider_message_id, o.order_number,
            to_char(m.created_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS created_at
       FROM sms_messages m
       LEFT JOIN orders o ON o.id = m.order_id
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT $1`,
    [Math.max(1, Math.min(200, Number(limit) || 200))]
  );
  return r.rows.map((row) => ({
    id: Number(row.id),
    category: row.category,
    template: row.template,
    status: row.status,
    reason: row.reason || null,
    attempts: Number(row.attempts),
    lastErrorCode: row.last_error_code || null,
    phoneLast4: row.phone_last4,
    orderNumber: row.order_number || null,
    createdAt: row.created_at,
    providerMessageId: row.provider_message_id || null,
  }));
}

module.exports = {
  getConsent,
  grantConsent,
  withdrawConsent,
  queueSms,
  processDueSms,
  adminStatus,
  adminList,
  // pure helpers (tested directly)
  renderTemplate,
  backoffMinutes,
  TEMPLATES,
  CATEGORIES,
  MAX_ATTEMPTS,
};