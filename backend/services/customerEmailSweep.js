// Rabbora Living — automatic retries for customer emails.
//
// Every few minutes, sends the emails whose retry time has come (see
// customerEmailQueue for the limits). Each email type is swept only when its
// own switch is on:
//   TRACKING_EMAILS_ENABLED=true  -> tracking emails
//   ORDER_EMAILS_ENABLED=true     -> order confirmations
// With both off, this does nothing.

const queue = require("./customerEmailQueue");
const trackingNotifications = require("./trackingNotificationService");
const orderEmails = require("./orderEmailService");

const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const BATCH_SIZE = 20;

// Repairs rows that a stopped process left behind, then sends the ones that
// were created but never sent. Each stranded row goes through the same atomic
// claim as any other send, so it cannot be sent twice.
async function recoverAndCollect(kind, limit, summary) {
  await queue.failInterrupted(kind, limit);
  const deliver = kind === "tracking" ? trackingNotifications.deliverTracking : orderEmails.deliverOrderConfirmation;
  for (const id of await queue.strandedIds(kind, limit)) {
    const r = await queue.attempt(kind, id, { mode: "first", triggeredBy: "auto", deliver });
    if (r.outcome === "sent") summary[kind === "tracking" ? "tracking" : "order"].sent += 1;
    else if (r.outcome === "failed") summary[kind === "tracking" ? "tracking" : "order"].failed += 1;
  }
}

async function runDueCustomerEmails({ limit = BATCH_SIZE } = {}) {
  const summary = { tracking: { sent: 0, failed: 0 }, order: { sent: 0, failed: 0 } };

  if (trackingNotifications.isEnabled()) {
    await recoverAndCollect("tracking", limit, summary);
    for (const id of await queue.dueIds("tracking", limit)) {
      const r = await queue.attempt("tracking", id, {
        mode: "auto",
        triggeredBy: "auto",
        deliver: trackingNotifications.deliverTracking,
      });
      if (r.outcome === "sent") summary.tracking.sent += 1;
      else if (r.outcome === "failed") summary.tracking.failed += 1;
    }
  }

  if (orderEmails.isEnabled()) {
    await recoverAndCollect("order", limit, summary);
    for (const id of await queue.dueIds("order", limit)) {
      const r = await queue.attempt("order", id, {
        mode: "auto",
        triggeredBy: "auto",
        deliver: orderEmails.deliverOrderConfirmation,
      });
      if (r.outcome === "sent") summary.order.sent += 1;
      else if (r.outcome === "failed") summary.order.failed += 1;
    }
  }
  return summary;
}

// Starts the timer. Returns the timer, or null when both email types are off.
function startCustomerEmailSweep({ intervalMs = SWEEP_INTERVAL_MS } = {}) {
  if (!trackingNotifications.isEnabled() && !orderEmails.isEnabled()) return null;
  const timer = setInterval(() => {
    runDueCustomerEmails().catch((err) => {
      console.error("[customer-email-sweep] run failed:", String((err && err.code) || "error").slice(0, 60));
    });
  }, intervalMs);
  timer.unref();
  return timer;
}

module.exports = { recoverAndCollect, runDueCustomerEmails, startCustomerEmailSweep, SWEEP_INTERVAL_MS };