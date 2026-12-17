// Rabbora Living — which courier location feeds are verified (live delivery map).
//
// The live map is shown only when a courier's own location API has been
// confirmed (documentation and credentials reviewed) AND its COURIER_LIVE_*
// switch is on. Until then the list below is empty, so no parcel is offered
// a map and no position is ever shown.
//
// Rabbora does not enter or simulate courier positions. To enable a courier,
// add its code here once its location API is confirmed, and add the feed that
// stores its positions (source = 'courier_api').
//
// This module has no dependencies, so the customer formatter can use it without
// a circular require.

const VERIFIED_LOCATION_FEEDS = Object.freeze([]);

const SWITCH_NAMES = Object.freeze({
  royal_mail: "ROYAL_MAIL",
  dpd: "DPD",
  evri: "EVRI",
});

// True only when the courier's location feed is verified and switched on.
// The list is a parameter only so tests can check the enabled path; the app uses the default.
function liveMapOffered(courierCode, env = process.env, verified = VERIFIED_LOCATION_FEEDS) {
  if (!verified.includes(courierCode)) return false;
  const name = SWITCH_NAMES[courierCode];
  if (!name) return false;
  return String(env[`COURIER_LIVE_${name}`] == null ? "" : env[`COURIER_LIVE_${name}`]).trim().toLowerCase() === "true";
}

module.exports = {
  VERIFIED_LOCATION_FEEDS,
  liveMapOffered,
};