// Rabbora Living — courier adapter registry.
//
// courier code -> adapter. A courier with no adapter (for example "other") is
// manual only. See base.js for the rules that gate live tracking.
const royalMail = require("./royalMail");
const dpd = require("./dpd");
const evri = require("./evri");

const ADAPTERS = Object.freeze({
  royal_mail: royalMail,
  dpd,
  evri,
});

function adapterFor(courierCode) {
  return Object.prototype.hasOwnProperty.call(ADAPTERS, courierCode) ? ADAPTERS[courierCode] : null;
}

// Plain status for the admin panel. Never includes a key or a URL.
function courierStatus(courierCode, env = process.env) {
  const adapter = adapterFor(courierCode);
  if (!adapter) return { courierCode, mode: "manual", live: false, reason: "manual-only" };
  const state = adapter.liveState(env);
  return { courierCode, mode: state.live ? "courier" : "manual", live: state.live, reason: state.reason };
}

module.exports = { ADAPTERS, adapterFor, courierStatus };