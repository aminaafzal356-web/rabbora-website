// Rabbora Living — courier tracking adapters: shared contract.
//
// Manual tracking (staff entering updates) is the default and always works.
// A courier adapter can add courier-sent updates, but only when ALL of these
// are true, and otherwise it does nothing:
//   1. COURIER_LIVE_<CODE>=true (the switch, off by default)
//   2. the courier's credentials are in backend/.env (names below; values
//      are never logged, returned or shown)
//   3. the courier's endpoint is set (https only)
//   4. the adapter has been CONFIRMED against the courier's documentation for
//      its authentication scheme and its response format. Until both are
//      confirmed here in code, the adapter refuses to run live.
//
// Courier events are stored with source = 'courier_api' and the courier's own
// event id (external_ref), so the same event is never stored twice. Manual
// entries keep source = 'manual'.

const STATUS_MAP = Object.freeze({
  accepted: "dispatched",
  collected: "dispatched",
  in_transit: "in_transit",
  out_for_delivery: "out_for_delivery",
  delivery_attempted: "delivery_attempted",
  delayed: "delayed",
  delivered: "delivered",
  returned: "returned",
});

// Maps a courier's normalised status to ours. Returns null for status that
// should be kept only as history (for example "exception" or "unknown").
function toParcelStatus(normalised) {
  return Object.prototype.hasOwnProperty.call(STATUS_MAP, normalised) ? STATUS_MAP[normalised] : null;
}

const MAX_EVENT_AGE_DAYS = 400;
const MAX_FUTURE_MINUTES = 60;

// Checks and cleans a list of courier events. Anything that does not pass is
// skipped and counted, never stored. Input shape (after a courier-specific
// parseResponse):
//   { externalRef, status, description?, location?, occurredAt }
function normalizeEvents(raw, now = new Date()) {
  const events = [];
  let skipped = 0;
  if (!Array.isArray(raw)) return { events, skipped: 0 };
  const earliest = now.getTime() - MAX_EVENT_AGE_DAYS * 86400000;
  const latest = now.getTime() + MAX_FUTURE_MINUTES * 60000;

  for (const item of raw) {
    const ok =
      item &&
      typeof item === "object" &&
      typeof item.externalRef === "string" &&
      item.externalRef.trim().length > 0 &&
      item.externalRef.length <= 120 &&
      typeof item.status === "string";
    if (!ok) {
      skipped += 1;
      continue;
    }
    const occurred = new Date(item.occurredAt);
    if (Number.isNaN(occurred.getTime()) || occurred.getTime() < earliest || occurred.getTime() > latest) {
      skipped += 1;
      continue;
    }
    // Statuses we do not map (for example "exception") are not stored.
    const mapped = toParcelStatus(item.status);
    if (mapped === null) {
      skipped += 1;
      continue;
    }
    events.push({
      externalRef: item.externalRef.trim(),
      normalisedStatus: item.status,
      // Null when the courier status is kept as history only.
      status: mapped,
      description: typeof item.description === "string" ? item.description.trim().slice(0, 300) || null : null,
      location: typeof item.location === "string" ? item.location.trim().slice(0, 120) || null : null,
      occurredAt: occurred.toISOString(),
    });
  }
  events.sort((a, b) => (a.occurredAt < b.occurredAt ? -1 : a.occurredAt > b.occurredAt ? 1 : 0));
  return { events, skipped };
}

// GET with a timeout. Never throws the URL or headers into an error, so a
// key cannot leak through a log line.
async function httpGetJson({ url, headers, timeoutMs = 10000, fetchImpl = fetch }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: { Accept: "application/json", ...(headers || {}) },
      redirect: "error",
      signal: controller.signal,
    });
  } catch (err) {
    const e = new Error(err && err.name === "AbortError" ? "timed out" : "network error");
    e.code = err && err.name === "AbortError" ? "COURIER_TIMEOUT" : "COURIER_NETWORK";
    throw e;
  } finally {
    clearTimeout(timer);
  }
  if (!response.ok) {
    const e = new Error(`HTTP ${response.status}`);
    e.code = `COURIER_HTTP_${response.status}`;
    throw e;
  }
  return response.json();
}

function envValue(env, name) {
  return String(env[name] || "").trim();
}

// Builds one adapter from its configuration. The courier-specific parts are:
//   requiredEnv:      names of the credential variables (never values)
//   endpointEnv:      name of the variable holding the https tracking address
//   buildHeaders(key) -> headers, using the auth scheme from the courier's docs
//   parseResponse(json) -> raw event list in the shape normalizeEvents expects
//   confirmed         { auth, format } — set to true only after checking the
//                     courier's documentation (see the courier file)
function makeCourierAdapter(config) {
  const confirmed = { auth: false, format: false, ...(config.confirmed || {}) };

  function liveState(env = process.env) {
    if (String(envValue(env, `COURIER_LIVE_${config.switchName}`)).toLowerCase() !== "true") {
      return { live: false, reason: "switched-off" };
    }
    if (!config.requiredEnv.every((name) => envValue(env, name))) {
      return { live: false, reason: "credentials-missing" };
    }
    const endpoint = envValue(env, config.endpointEnv);
    if (!/^https:\/\/[^\s]+$/.test(endpoint) || !endpoint.includes("{trackingNumber}")) {
      return { live: false, reason: "endpoint-missing" };
    }
    if (!confirmed.auth || !confirmed.format) {
      return { live: false, reason: "not-confirmed" };
    }
    return { live: true, reason: "live" };
  }

  // Fetches and normalises the courier's events for one parcel. Throws when
  // the adapter is not live, so a caller can never reach the courier by accident.
  async function fetchEvents(trackingNumber, { env = process.env, fetchImpl, now } = {}) {
    const state = liveState(env);
    if (!state.live) {
      const e = new Error(`courier not live: ${state.reason}`);
      e.code = "COURIER_NOT_LIVE";
      e.reason = state.reason;
      throw e;
    }
    if (!trackingNumber || !/^[A-Za-z0-9\-]{3,40}$/.test(trackingNumber)) {
      const e = new Error("invalid tracking number");
      e.code = "COURIER_BAD_NUMBER";
      throw e;
    }
    const key = envValue(env, config.requiredEnv[0]);
    const url = envValue(env, config.endpointEnv).replace("{trackingNumber}", encodeURIComponent(trackingNumber));
    const json = await httpGetJson({ url, headers: config.buildHeaders(key), fetchImpl });
    const raw = config.parseResponse(json);
    return normalizeEvents(raw, now);
  }

  return {
    code: config.code,
    name: config.name,
    requiredEnv: [...config.requiredEnv],
    endpointEnv: config.endpointEnv,
    switchName: `COURIER_LIVE_${config.switchName}`,
    confirmed,
    liveState,
    fetchEvents,
  };
}

module.exports = { STATUS_MAP, toParcelStatus, normalizeEvents, httpGetJson, makeCourierAdapter };