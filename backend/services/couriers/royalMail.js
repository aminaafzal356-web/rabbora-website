// Royal Mail — tracking adapter. Not live until confirmed (see base.js).
//
// What is known (royalmail.com business pages): tracking is offered through the
// Royal Mail developer portal (developer.royalmail.net). A free account is
// needed, and some APIs need approval before they can be used.
// What is NOT known yet in this code: the authentication scheme and the
// response format of the tracking API. Both must be read from the
// documentation of the API that is approved for this account, and then the
// flags below set to true with the mapping written in parseResponse.
const { makeCourierAdapter } = require("./base");

module.exports = makeCourierAdapter({
  code: "royal_mail",
  name: "Royal Mail",
  switchName: "ROYAL_MAIL",
  requiredEnv: ["ROYAL_MAIL_API_KEY"],
  endpointEnv: "ROYAL_MAIL_TRACKING_URL",
  confirmed: { auth: false, format: false },
  buildHeaders(key) {
    // TODO(confirm): the header name and format come from the approved API's docs.
    return { Authorization: `Bearer ${key}` };
  },
  parseResponse() {
    const e = new Error("Royal Mail response format is not confirmed yet");
    e.code = "COURIER_FORMAT_NOT_CONFIRMED";
    throw e;
  },
});