// DPD — tracking adapter. Not live until confirmed (see base.js).
//
// What is known: no official public DPD tracking API was found while checking
// this (only third-party tracking services). A DPD business agreement or an
// official DPD API would be needed. Until one is confirmed, this adapter
// refuses to run live.
const { makeCourierAdapter } = require("./base");

module.exports = makeCourierAdapter({
  code: "dpd",
  name: "DPD",
  switchName: "DPD",
  requiredEnv: ["DPD_API_KEY"],
  endpointEnv: "DPD_TRACKING_URL",
  confirmed: { auth: false, format: false },
  buildHeaders(key) {
    // TODO(confirm): the scheme from DPD's own documentation, once an API is available.
    return { Authorization: `Bearer ${key}` };
  },
  parseResponse() {
    const e = new Error("DPD response format is not confirmed yet");
    e.code = "COURIER_FORMAT_NOT_CONFIRMED";
    throw e;
  },
});