// Rabbora Living — order confirmation emails.
//
// One confirmation per order, ever. It is claimed in order_emails before it
// is sent, so repeated calls (a webhook retry, a double click, a second
// payment notice) cannot send a second one.
//
// Rules:
//   * Off unless ORDER_EMAILS_ENABLED=true.
//   * The payment status is read from the database at the moment of sending,
//     and the email states exactly that. An unpaid order is never described
//     as paid. Confirmations for online orders are sent only once the payment
//     has been recorded (see paymentService); other orders are confirmed when
//     they are placed, and say that payment has not been received yet.
//   * Cancelled or refunded orders are never confirmed (permanent failure).
//   * Delivery rules (claims, retries, history) come from customerEmailQueue.
//   * Logs contain no email addresses, names or message content.
//   * sendOrderConfirmation never throws, so checkout and payment responses
//     are never affected by an email problem.

const db = require("../config/db");
const { sendEmail } = require("./emailService");
const queue = require("./customerEmailQueue");

const SUPPORT_EMAIL = "uf@info.rabbora.co.uk";
const SUPPORT_PHONE_DISPLAY = "+44 7853 444640";
const EMAIL_TYPE = "order_confirmation";

let sender = sendEmail;
function setSenderForTests(fn) {
  sender = typeof fn === "function" ? fn : sendEmail;
}

function isEnabled() {
  return String(process.env.ORDER_EMAILS_ENABLED || "").trim().toLowerCase() === "true";
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function safeCode(err) {
  if (!err) return "unknown";
  return String(err.code || err.name || "error").slice(0, 60);
}

function money(value) {
  const n = Number(value);
  return `£${(Number.isFinite(n) ? n : 0).toFixed(2)}`;
}

// Payment wording. Only "paid" when the database says so.
function paymentLine(paymentStatus) {
  if (paymentStatus === "paid") {
    return { label: "Paid", text: "We have received your payment for this order." };
  }
  return { label: "Not yet paid", text: "Payment has not been received yet for this order." };
}

function addressLines(a) {
  if (!a || typeof a !== "object") return [];
  return [
    a.fullName,
    a.addressLine1,
    a.addressLine2,
    a.city,
    a.county,
    a.postcode,
    a.country,
  ].filter((x) => typeof x === "string" && x.trim());
}

// The shared site address (https only). See utils/siteUrl.js.
function siteUrl() {
  return require("../utils/siteUrl").siteUrl();
}

// Builds the subject, plain text and HTML for an order confirmation.
// Only facts from the order are shown. No delivery dates or promises are made.
function buildOrderMessage(order, items) {
  const firstName = String(order.customer_name || "").trim().split(/\s+/)[0] || "there";
  const pay = paymentLine(order.payment_status);
  const isPaid = order.payment_status === "paid";
  const subject = isPaid
    ? `Thank you for your Rabbora order ${order.order_number}`
    : `We have received your Rabbora order ${order.order_number}`;
  const trackUrl = `${siteUrl()}/track-order.html`;

  const itemLines = items.map((it) => ({
    name: it.product_name,
    details: [it.selected_size, it.selected_fabric, it.selected_storage].filter(Boolean).join(", "),
    quantity: it.quantity,
    total: money(it.total_price),
  }));

  const discount = Number(order.discount) > 0 ? [["Discount", `-${money(order.discount)}`]] : [];
  const totals = [
    ["Subtotal", money(order.subtotal)],
    ["Delivery", money(order.shipping)],
    ...discount,
    ["Order total", money(order.total)],
  ];
  const address = addressLines(order.shipping_address);
  const preheader = `Order ${order.order_number} · Total ${money(order.total)} · ${pay.label}`;

  const text = [
    `Hello ${firstName},`,
    "",
    "Thank you for your order with Rabbora Living. Your order number is " + order.order_number + ".",
    "",
    `Payment status: ${pay.label}`,
    pay.text,
    "",
    "YOUR ORDER",
    ...itemLines.map((l) => `- ${l.name}${l.details ? ` (${l.details})` : ""} x ${l.quantity}: ${l.total}`),
    "",
    ...totals.map(([k, v]) => `${k}: ${v}`),
    "",
    "DELIVERY ADDRESS",
    ...(address.length ? address : ["(not provided)"]),
    "",
    "TRACK YOUR ORDER",
    `Check its progress at any time: ${trackUrl}`,
    "Use your order number and the email address you ordered with.",
    "",
    `Questions? Email ${SUPPORT_EMAIL} or call ${SUPPORT_PHONE_DISPLAY}.`,
    "",
    "Rabbora Living",
  ];

  const itemRows = itemLines
    .map(
      (l) =>
        `<tr><td style="padding:10px 0;border-bottom:1px solid #e6dfcf;vertical-align:top;">${escapeHtml(l.name)}${
          l.details ? `<br><span style="color:#6b6b61;font-size:13px;">${escapeHtml(l.details)}</span>` : ""
        }</td><td style="padding:10px 8px;border-bottom:1px solid #e6dfcf;text-align:center;vertical-align:top;">${escapeHtml(l.quantity)}</td><td style="padding:10px 0;border-bottom:1px solid #e6dfcf;text-align:right;vertical-align:top;white-space:nowrap;">${escapeHtml(l.total)}</td></tr>`
    )
    .join("");
  const totalRows = totals
    .map(([k, v], i, all) => {
      const last = i === all.length - 1;
      return `<tr><td style="padding:4px 0;${last ? "font-weight:bold;color:#232320;" : "color:#6b6b61;"}">${escapeHtml(k)}</td><td style="padding:4px 0;text-align:right;white-space:nowrap;${last ? "font-weight:bold;" : ""}">${escapeHtml(v)}</td></tr>`;
    })
    .join("");
  const payBadge = isPaid
    ? '<span style="display:inline-block;padding:3px 10px;border-radius:12px;background:#e3efe6;color:#1b3a2f;font-size:13px;font-weight:bold;">Paid</span>'
    : '<span style="display:inline-block;padding:3px 10px;border-radius:12px;background:#f3ecdc;color:#6b4f1f;font-size:13px;font-weight:bold;">Not yet paid</span>';

  const html = `<!doctype html>
<html lang="en-GB"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(subject)}</title></head>
<body style="margin:0;background:#f8f4eb;font-family:Arial,Helvetica,sans-serif;color:#232320;">
<span style="display:none;max-height:0;overflow:hidden;opacity:0;">${escapeHtml(preheader)}</span>
<div style="max-width:560px;margin:0 auto;padding:24px 16px;">
  <p style="font-size:14px;letter-spacing:.08em;text-transform:uppercase;color:#a47b4c;margin:0 0 16px;">Rabbora Living</p>
  <div style="background:#ffffff;border:1px solid #e6dfcf;border-radius:6px;padding:24px;">
    <p style="margin:0 0 12px;font-size:16px;">Hello ${escapeHtml(firstName)},</p>
    <p style="margin:0 0 20px;line-height:1.5;">Thank you for your order with Rabbora Living.</p>
    <table role="presentation" style="width:100%;border-collapse:collapse;margin:0 0 20px;background:#faf7f0;border-radius:4px;">
      <tr><td style="padding:12px 14px;">
        <p style="margin:0 0 4px;color:#6b6b61;font-size:13px;">Order number</p>
        <p style="margin:0 0 10px;font-size:16px;font-weight:bold;">${escapeHtml(order.order_number)}</p>
        <p style="margin:0 0 4px;color:#6b6b61;font-size:13px;">Payment</p>
        <p style="margin:0 0 6px;">${payBadge}</p>
        <p style="margin:0;color:#494940;font-size:14px;line-height:1.4;">${escapeHtml(pay.text)}</p>
      </td></tr>
    </table>
    <p style="margin:0 0 8px;font-weight:bold;font-size:15px;">Your order</p>
    <table role="presentation" style="width:100%;border-collapse:collapse;">
      <thead><tr><th style="text-align:left;padding:6px 0;border-bottom:1px solid #232320;font-size:13px;">Item</th><th style="padding:6px 8px;border-bottom:1px solid #232320;font-size:13px;">Qty</th><th style="text-align:right;padding:6px 0;border-bottom:1px solid #232320;font-size:13px;">Total</th></tr></thead>
      <tbody>${itemRows}</tbody>
    </table>
    <table role="presentation" style="width:100%;border-collapse:collapse;margin-top:12px;">${totalRows}</table>
    <p style="margin:24px 0 6px;font-weight:bold;font-size:15px;">Delivery address</p>
    <p style="margin:0;line-height:1.5;">${address.length ? address.map(escapeHtml).join("<br>") : "(not provided)"}</p>
    <p style="margin:24px 0 6px;font-weight:bold;font-size:15px;">Track your order</p>
    <p style="margin:0 0 14px;line-height:1.5;color:#494940;">You can check its progress at any time. Use your order number and the email address you ordered with.</p>
    <p style="margin:0;"><a href="${escapeHtml(trackUrl)}" style="display:inline-block;background:#1b3a2f;color:#ffffff;text-decoration:none;padding:12px 20px;border-radius:4px;font-size:15px;">Track your order</a></p>
  </div>
  <p style="font-size:13px;color:#6b6b61;margin:18px 0 0;line-height:1.5;">Questions? Email <a href="mailto:${escapeHtml(SUPPORT_EMAIL)}" style="color:#1b3a2f;">${escapeHtml(SUPPORT_EMAIL)}</a> or call ${escapeHtml(SUPPORT_PHONE_DISPLAY)}.</p>
  <p style="font-size:12px;color:#8a8a7e;margin:12px 0 0;">Rabbora Living · <a href="${escapeHtml(siteUrl())}" style="color:#8a8a7e;">${escapeHtml(siteUrl().replace(/^https:\/\//, ""))}</a></p>
</div>
</body></html>`;

  return { subject, text: text.join("\n"), html };
}

// Sends one claimed confirmation. Reads the order again, so the email always
// describes the payment status at the moment it is sent.
async function deliverOrderConfirmation(row) {
  const r = await db.query(
    `SELECT id, order_number, status, payment_status, currency, subtotal, shipping, discount, total,
            customer_email, customer_name, shipping_address
       FROM orders WHERE id = $1`,
    [row.order_id]
  );
  const order = r.rows[0];
  if (!order || !order.customer_email) {
    const err = new Error("no-recipient");
    err.code = "no-recipient";
    throw err;
  }
  if (["cancelled", "refunded"].includes(order.status)) {
    const err = new Error("order-cancelled");
    err.code = "order-cancelled";
    throw err;
  }

  const items = (
    await db.query(
      `SELECT product_name, selected_size, selected_fabric, selected_storage, quantity, total_price
         FROM order_items WHERE order_id = $1 ORDER BY id`,
      [row.order_id]
    )
  ).rows;

  // Record which payment status this email describes (the row is already claimed).
  await db.query("UPDATE order_emails SET payment_status_at_send = $2 WHERE id = $1", [row.id, order.payment_status]);

  const message = buildOrderMessage(order, items);
  return sender({ to: order.customer_email, ...message });
}

// Sends the confirmation for an order, once.
// Returns { sent, reason }. Never throws.
async function sendOrderConfirmation(orderId) {
  if (!isEnabled()) return { sent: false, reason: "disabled" };
  try {
    const created = await db.query(
      `INSERT INTO order_emails (order_id, email_type, status)
       VALUES ($1, $2, 'pending')
       ON CONFLICT (order_id, email_type) DO NOTHING
       RETURNING id`,
      [orderId, EMAIL_TYPE]
    );
    if (!created.rows[0]) return { sent: false, reason: "already-sent" };

    const result = await queue.attempt("order", created.rows[0].id, {
      mode: "first",
      triggeredBy: "send",
      deliver: deliverOrderConfirmation,
    });
    if (result.outcome === "sent") return { sent: true, reason: "sent" };
    return { sent: false, reason: result.reason || "send-failed" };
  } catch (err) {
    console.error("[order-email] could not send confirmation:", safeCode(err));
    return { sent: false, reason: "error" };
  }
}

// Admin "Retry" for a failed confirmation. Refuses while order emails are off.
async function retryOrderConfirmation(id, adminUserId) {
  if (!isEnabled()) {
    return { status: 409, code: "EMAILS_DISABLED", message: "Order confirmation emails are switched off (ORDER_EMAILS_ENABLED is not true), so nothing was sent." };
  }
  const problem = await queue.manualRetryProblem("order", id);
  if (problem) return problem;
  const result = await queue.attempt("order", id, {
    mode: "manual",
    triggeredBy: "manual",
    adminUserId,
    deliver: deliverOrderConfirmation,
  });
  if (result.outcome === "skipped") {
    return { status: 409, code: "ALREADY_QUEUED", message: "This email is already being sent. Try again later." };
  }
  return { status: 200, outcome: result.outcome, reason: result.reason, kind: result.kind || null };
}

module.exports = {
  sendOrderConfirmation,
  retryOrderConfirmation,
  deliverOrderConfirmation,
  buildOrderMessage,
  siteUrl,
  setSenderForTests,
  isEnabled,
  EMAIL_TYPE,
};