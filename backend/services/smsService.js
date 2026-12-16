// Rabbora Living — SMS provider abstraction (Phase 2, feature 3).
//
// How it works:
//   * A provider is an ADAPTER: { name, requiredEnv: [...], send(message, env) }.
//   * Adapters are added with registerProvider(). NO adapter is registered in the
//     code today: no SMS provider has been chosen and no credentials or API
//     documentation have been supplied. Endpoints are never invented.
//   * SMS_PROVIDER in backend/.env chooses the adapter. Missing or "disabled"
//     means SMS is off. A name with no adapter is reported as not supported.
//   * Before any send, every required environment variable must be set. If one is
//     missing, nothing is sent and the missing NAMES (never the values) are returned.
//   * A result is "sent: true" only when the adapter returns a provider message id.
//     Until a real adapter exists, no message is ever reported as sent.
//
// This module never calls the network by itself.
// Phone numbers and message text are never written to logs or the database.

const E164 = /^\+[1-9]\d{7,14}$/;
const MAX_BODY = 480; // three SMS segments of GSM text

const registry = new Map();

function registerProvider(adapter) {
  if (!adapter || typeof adapter.name !== "string" || typeof adapter.send !== "function") {
    throw new Error("An SMS provider needs a name and a send() function.");
  }
  const name = adapter.name.trim().toLowerCase();
  if (!/^[a-z][a-z0-9_]{1,30}$/.test(name)) throw new Error("Invalid SMS provider name.");
  registry.set(name, {
    name,
    requiredEnv: Array.isArray(adapter.requiredEnv) ? adapter.requiredEnv.slice() : [],
    send: adapter.send,
  });
}

function unregisterAll() {
  registry.clear();
}

function providerNames() {
  return [...registry.keys()];
}

// Which provider SMS_PROVIDER names, and whether it is ready to use.
//   { ok: false, reason: "not_configured" | "provider_not_supported" | "missing_configuration", missing? }
//   { ok: true, name, adapter }
function configuredProvider(env = process.env) {
  const name = String(env.SMS_PROVIDER || "disabled").trim().toLowerCase();
  if (name === "disabled") return { ok: false, reason: "not_configured" };
  const adapter = registry.get(name);
  if (!adapter) return { ok: false, reason: "provider_not_supported" };
  const missing = adapter.requiredEnv.filter((key) => !String(env[key] || "").trim());
  if (missing.length) return { ok: false, reason: "missing_configuration", missing };
  return { ok: true, name, adapter };
}

// Checks one message. Returns a list of { field, message }; empty when valid.
function validateMessage(message) {
  const m = message && typeof message === "object" ? message : {};
  const errors = [];
  if (typeof m.to !== "string" || !E164.test(m.to.trim())) {
    errors.push({ field: "to", message: "Phone number must be in international format, for example +447700900000." });
  }
  if (typeof m.body !== "string" || !m.body.trim()) {
    errors.push({ field: "body", message: "The message is empty." });
  } else if (m.body.length > MAX_BODY) {
    errors.push({ field: "body", message: `The message is longer than ${MAX_BODY} characters.` });
  }
  return errors;
}

// Returns { sent, reason, ... }. Never sent: true without a provider message id.
async function sendSms(message, env = process.env) {
  const errors = validateMessage(message);
  if (errors.length) return { sent: false, reason: "invalid_message", errors };
  const provider = configuredProvider(env);
  if (!provider.ok) {
    return provider.missing
      ? { sent: false, reason: provider.reason, missing: provider.missing }
      : { sent: false, reason: provider.reason };
  }
  let result;
  try {
    result = await provider.adapter.send({ to: message.to.trim(), body: message.body.trim() }, env);
  } catch (err) {
    // Only a short code is returned, never the provider's message text.
    return { sent: false, reason: "provider_error", code: err && typeof err.code === "string" ? err.code : "unknown" };
  }
  if (result && result.sent === true && typeof result.providerMessageId === "string" && result.providerMessageId) {
    return { sent: true, reason: "sent", providerMessageId: result.providerMessageId };
  }
  return { sent: false, reason: "provider_not_confirmed" };
}

// For the admin screen: says whether SMS is on, and which settings are missing (names only).
function status(env = process.env) {
  const provider = configuredProvider(env);
  if (provider.ok) return { enabled: true, provider: provider.name, missing: [] };
  return { enabled: false, reason: provider.reason, missing: provider.missing || [] };
}

module.exports = {
  registerProvider,
  unregisterAll,
  providerNames,
  configuredProvider,
  validateMessage,
  sendSms,
  status,
  MAX_BODY,
  E164,
};