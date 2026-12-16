// Rabbora Living — customer emails for parcel updates (order tracking).
//
// Sent for three events only: Dispatched, Out for delivery and Delivered.
//
// Rules:
//   * Off unless TRACKING_EMAILS_ENABLED=true. Production stays off until
//     the deployment and configuration are approved.
//   * Each email is recorded in order_tracking_notifications before it is
//     sent. The unique key means the same event is never emailed twice.
//   * Delivery rules (claims, retry limits, history) live in customerEmailQueue.
//   * An email is only reported as sent when the email provider accepts it.
//     Failures are retried automatically for a few attempts, then left for an
//     admin to retry. Permanent failures are never retried.
//   * Logs contain no email addresses, names or message content.
//   * This function never throws. The status update that triggered it has
//     already been saved, so an email problem must not undo or fail it.

const db = require("../config/db");
const { sendEmail } = require("./emailService");
const queue = require("./customerEmailQueue");

const SUPPORT_EMAIL = "uf@info.rabbora.co.uk";
const SUPPORT_PHONE_DISPLAY = "+44 7853 444640";

const NOTIFIED_STATUSES = ["dispatched", "out_for_delivery", "delivered"];

// Injected by the tests so no real email is ever sent during development.
let sender = sendEmail;
function setSenderForTests(fn) {
  sender = typeof fn === "function" ? fn : sendEmail;
}

function isEnabled() {
  return String(process.env.TRACKING_EMAILS_ENABLED || "").trim().toLowerCase() === "true";
}

// The shared site address (https only). See utils/siteUrl.js.
function siteUrl() {
  return require("../utils/siteUrl").siteUrl();
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

// Short error code only (never a message that could contain an address).
function safeCode(err) {
  if (!err) return "unknown";
  return String(err.code || err.name || "error").slice(0, 60);
}

const SUBJECTS = {
  dispatched: (n) => `Your Rabbora order ${n} has been dispatched`,
  out_for_delivery: (n) => `Your Rabbora order ${n} is out for delivery`,
  delivered: (n) => `Your Rabbora order ${n} has been delivered`,
};

const INTROS = {
  dispatched: "Good news: your order is on its way.",
  out_for_delivery: "Your order is out for delivery.",
  delivered: "Your order has been delivered. We hope you love it.",
};

async function loadDetails(orderId, parcelId) {
  const r = await db.query(
    `SELECT o.order_number, o.customer_email, o.customer_name,
            s.parcel_number, s.tracking_number, s.tracking_url, s.courier_other_name,
            c.name AS courier_name,
            (SELECT COUNT(*)::int FROM order_shipments x WHERE x.order_id = o.id) AS parcel_total
       FROM order_shipments s
       JOIN orders o ON o.id = s.order_id
       JOIN couriers c ON c.code = s.courier_code
      WHERE s.id = $1 AND o.id = $2`,
    [parcelId, orderId]
  );
  return r.rows[0] || null;
}

function buildMessage(d, status) {
  const base = siteUrl();
  const firstName = String(d.customer_name || "").trim().split(/\s+/)[0] || "there";
  const courier = d.courier_name === "Other" && d.courier_other_name ? d.courier_other_name : d.courier_name;
  const trackPage = `${base}/track-order.html`;
  const parcelLine = d.parcel_total > 1 ? `Parcel ${d.parcel_number} of ${d.parcel_total}` : null;

  const textLines = [
    `Hello ${firstName},`,
    "",
    INTROS[status],
    "",
    `Order number: ${d.order_number}`,
  ];
  if (parcelLine) textLines.push(parcelLine);
  textLines.push(`Courier: ${courier}`);
  if (d.tracking_number) textLines.push(`Tracking number: ${d.tracking_number}`);
  if (d.tracking_url) textLines.push(`Track with the courier: ${d.tracking_url}`);
  if (trackPage) textLines.push(`Order tracking: ${trackPage}`);
  textLines.push(
    "",
    `Questions? Email ${SUPPORT_EMAIL} or call ${SUPPORT_PHONE_DISPLAY}.`,
    "",
    "Rabbora Living"
  );

  const rows = [
    ["Order number", d.order_number],
    parcelLine ? ["Parcel", parcelLine] : null,
    ["Courier", courier],
    d.tracking_number ? ["Tracking number", d.tracking_number] : null,
  ].filter(Boolean);

  const htmlRows = rows
    .map(([k, v]) => `<tr><td style="padding:6px 0;color:#6b6b61;">${escapeHtml(k)}</td><td style="padding:6px 0;color:#232320;"><strong>${escapeHtml(v)}</strong></td></tr>`)
    .join("");
  const buttons = [
    d.tracking_url
      ? `<a href="${escapeHtml(d.tracking_url)}" style="display:inline-block;margin:6px 8px 0 0;padding:12px 20px;background:#1b3a2f;color:#f8f4eb;text-decoration:none;border-radius:4px;">Track with courier</a>`
      : "",
    trackPage
      ? `<a href="${escapeHtml(trackPage)}" style="display:inline-block;margin:6px 8px 0 0;padding:12px 20px;border:1px solid #1b3a2f;color:#1b3a2f;text-decoration:none;border-radius:4px;">View order tracking</a>`
      : "",
  ].join("");

  const html = `<!doctype html><html><body style="margin:0;background:#f8f4eb;font-family:Arial,Helvetica,sans-serif;color:#232320;">
<div style="max-width:560px;margin:0 auto;padding:24px;">
  <p style="font-size:14px;letter-spacing:.08em;text-transform:uppercase;color:#a47b4c;margin:0 0 16px;">Rabbora Living</p>
  <div style="background:#ffffff;border:1px solid #e6dfcf;border-radius:6px;padding:24px;">
    <p style="margin:0 0 12px;">Hello ${escapeHtml(firstName)},</p>
    <p style="margin:0 0 16px;">${escapeHtml(INTROS[status])}</p>
    <table role="presentation" style="width:100%;border-collapse:collapse;border-top:1px solid #e6dfcf;">${htmlRows}</table>
    <div style="margin-top:20px;">${buttons}</div>
  </div>
  <p style="font-size:13px;color:#6b6b61;margin:16px 0 0;">Questions? Email <a href="mailto:${SUPPORT_EMAIL}" style="color:#1b3a2f;">${SUPPORT_EMAIL}</a> or call ${SUPPORT_PHONE_DISPLAY}.</p>
</div></body></html>`;

  return {
    subject: SUBJECTS[status](d.order_number),
    text: textLines.join("\n"),
    html,
  };
}

// Builds and sends the email for one claimed row. Used by the first send and
// by retries. Throws for permanent problems (no recipient). Returns true when
// the provider accepted the message, false when SMTP is not set up.
async function deliverTracking(row) {
  const details = await loadDetails(row.order_id, row.shipment_id);
  if (!details || !details.customer_email) {
    const err = new Error("no-recipient");
    err.code = "no-recipient";
    throw err;
  }
  const message = buildMessage(details, row.notification_type);
  return sender({ to: details.customer_email, ...message });
}

// Sends the customer email for a parcel status, at most once per parcel and
// status. Returns { sent, reason }. Never throws.
async function notifyParcelStatus(orderId, parcelId, status) {
  if (!NOTIFIED_STATUSES.includes(status)) return { sent: false, reason: "not-notified-status" };
  if (!isEnabled()) return { sent: false, reason: "disabled" };

  try {
    // Create the log row. The unique key stops a second row for the same event.
    const created = await db.query(
      `INSERT INTO order_tracking_notifications (order_id, shipment_id, notification_type, status)
       VALUES ($1, $2, $3, 'pending')
       ON CONFLICT (shipment_id, notification_type) DO NOTHING
       RETURNING id`,
      [orderId, parcelId, status]
    );
    if (!created.rows[0]) return { sent: false, reason: "already-sent" };

    const result = await queue.attempt("tracking", created.rows[0].id, {
      mode: "first",
      triggeredBy: "send",
      deliver: deliverTracking,
    });
    if (result.outcome === "sent") return { sent: true, reason: "sent" };
    if (result.reason === "no-recipient") return { sent: false, reason: "no-recipient" };
    if (result.reason === "not-configured") return { sent: false, reason: "not-configured" };
    return { sent: false, reason: "send-failed" };
  } catch (err) {
    console.error("[tracking-email] could not process update:", safeCode(err));
    return { sent: false, reason: "error" };
  }
}

// Admin "Retry" for a failed tracking email. Refuses while customer emails
// are switched off, so a retry can never send unexpectedly.
async function retryTracking(id, adminUserId) {
  if (!isEnabled()) {
    return { status: 409, code: "EMAILS_DISABLED", message: "Tracking emails are switched off (TRACKING_EMAILS_ENABLED is not true), so nothing was sent." };
  }
  const problem = await queue.manualRetryProblem("tracking", id);
  if (problem) return problem;
  const result = await queue.attempt("tracking", id, {
    mode: "manual",
    triggeredBy: "manual",
    adminUserId,
    deliver: deliverTracking,
  });
  if (result.outcome === "skipped") {
    return { status: 409, code: "ALREADY_QUEUED", message: "This email is already being sent. Try again later." };
  }
  return { status: 200, outcome: result.outcome, reason: result.reason, kind: result.kind || null };
}

module.exports = {
  notifyParcelStatus,
  retryTracking,
  deliverTracking,
  buildMessage,
  setSenderForTests,
  isEnabled,
  NOTIFIED_STATUSES,
};