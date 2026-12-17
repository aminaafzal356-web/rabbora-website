// Rabbora Living — startup checks for tracking, customer email and courier
// settings. Read-only: it reports what is on or off and why, and it never
// prints a key, password, address or tracking URL.
//
// Rules:
//   * Email and courier switches are on only when set to exactly "true".
//     Any other value is treated as off, and a warning says so.
//   * An email switch that is on without a working SMTP setup is an error:
//     its emails will fail and wait for a retry. Nothing is sent without SMTP.
//   * A courier switch that is on but missing its key, or its https tracking
//     address, stays off, and a warning or error says why.
//   * In production, a database name containing "test", or ORDER_TRACKING_TEST_DB
//     being set, is fatal: the server refuses to start.

const { siteUrl, siteUrlProblem } = require("../utils/siteUrl");
const { courierStatus } = require("../services/couriers");

// Switch name (in .env) -> courier code used in the database and adapter registry.
const COURIERS = [
  { switchName: "ROYAL_MAIL", code: "royal_mail", name: "Royal Mail" },
  { switchName: "DPD", code: "dpd", name: "DPD" },
  { switchName: "EVRI", code: "evri", name: "Evri" },
];

function switchValue(value) {
  const v = String(value == null ? "" : value).trim().toLowerCase();
  if (v === "") return { on: false, unrecognised: false };
  if (v === "true") return { on: true, unrecognised: false };
  if (v === "false") return { on: false, unrecognised: false };
  return { on: false, unrecognised: true };
}

function evaluate(env = process.env) {
  const errors = [];
  const warnings = [];
  const fatal = [];
  const production = String(env.NODE_ENV || "").trim() === "production";

  // --- Email switches
  const tracking = switchValue(env.TRACKING_EMAILS_ENABLED);
  const order = switchValue(env.ORDER_EMAILS_ENABLED);
  for (const [name, sw] of [["TRACKING_EMAILS_ENABLED", tracking], ["ORDER_EMAILS_ENABLED", order]]) {
    if (sw.unrecognised) {
      warnings.push(`${name} has an unrecognised value and is treated as OFF. Use exactly true or false.`);
    }
  }
  const anyEmail = tracking.on || order.on;
  if (anyEmail) {
    if (!String(env.SMTP_HOST || "").trim() || !String(env.EMAIL_FROM || "").trim()) {
      errors.push("Customer emails are ON but SMTP_HOST or EMAIL_FROM is missing. Emails will not send and will wait for a retry.");
    } else if (production) {
      const missing = ["SMTP_PORT", "SMTP_USER", "SMTP_PASSWORD"].filter((k) => !String(env[k] || "").trim());
      if (missing.length) errors.push(`Customer emails are ON in production but ${missing.join(", ")} is missing.`);
    }
  }
  const siteProblem = siteUrlProblem(env);
  if (siteProblem) warnings.push(siteProblem);
  if (production && !String(env.SITE_URL || "").trim()) {
    warnings.push(`SITE_URL is not set. Email links use ${siteUrl(env)}. Set SITE_URL in production to make this explicit.`);
  }

  // --- Production must never point at a test database.
  if (production) {
    const dbName = String(env.DB_NAME || "");
    if (/test/i.test(dbName)) {
      fatal.push("NODE_ENV is production but DB_NAME contains 'test'. Refusing to start: check the database settings.");
    }
    if (String(env.ORDER_TRACKING_TEST_DB || "").trim()) {
      fatal.push("NODE_ENV is production but ORDER_TRACKING_TEST_DB is set. Test settings must not be used in production. Remove it.");
    }
  }

  // --- Couriers: each one reports its own state. Missing settings keep it manual.
  const couriers = COURIERS.map((c) => {
    const st = courierStatus(c.code, env);
    const flag = switchValue(env[`COURIER_LIVE_${c.switchName}`]);
    if (flag.unrecognised) {
      warnings.push(`COURIER_LIVE_${c.switchName} has an unrecognised value and is treated as OFF. Use exactly true or false.`);
    }
    if (flag.on && !st.live) {
      if (st.reason === "endpoint-missing") {
        errors.push(`${c.name} is switched on but its tracking address is missing or is not an https address with {trackingNumber}. It stays manual.`);
      } else if (st.reason === "credentials-missing") {
        warnings.push(`${c.name} is switched on but its API key is missing. It stays manual.`);
      } else if (st.reason === "not-confirmed") {
        warnings.push(`${c.name} is switched on, but its API format is not confirmed in code. It stays manual.`);
      }
    }
    return { code: c.code, name: c.name, live: st.live, reason: st.reason };
  });

  const lines = [
    `Tracking emails: ${tracking.on ? "ON" : "OFF"}`,
    `Order confirmation emails: ${order.on ? "ON" : "OFF"}`,
    `Site address for email links: ${siteUrl(env)}`,
    ...couriers.map((c) => `Courier ${c.name}: ${c.live ? "live" : "manual"} (${c.reason})`),
  ];

  return {
    production,
    fatal,
    errors,
    warnings,
    lines,
    emails: { tracking: tracking.on, order: order.on },
    couriers,
  };
}

// Prints the report. Returns the evaluation. Exits the process only for fatal problems.
function report(env = process.env, log = console) {
  const r = evaluate(env);
  for (const line of r.lines) log.log(line);
  for (const w of r.warnings) log.warn(`Settings warning: ${w}`);
  for (const e of r.errors) log.error(`Settings error: ${e}`);
  for (const f of r.fatal) log.error(`Settings FATAL: ${f}`);
  return r;
}

module.exports = { evaluate, report, switchValue };