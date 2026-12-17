// Evri — tracking adapter. Not live until confirmed (see base.js).
//
// What is known: no official public Evri tracking API was found while checking
// this (only third-party tracking services). An Evri business agreement or an
// official Evri API would be needed. Until one is confirmed, this adapter
// refuses to run live.
const { makeCourierAdapter } = require("./base");

module.exports = makeCourierAdapter({
  code: "evri",
  name: "Evri",
  switchName: "EVRI",
  requiredEnv: ["EVRI_API_KEY"],
  endpointEnv: "EVRI_TRACKING_URL",
  confirmed: { auth: false, format: false },
  buildHeaders(key) {
    // TODO(confirm): the scheme from Evri's own documentation, once an API is available.
    return { Authorization: `Bearer ${key}` };
  },
  parseResponse() {
    const e = new Error("Evri response format is not confirmed yet");
    e.code = "COURIER_FORMAT_NOT_CONFIRMED";
    throw e;
  },
});