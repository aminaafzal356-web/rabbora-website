// Rabbora Living — customer SMS settings page (account-delivery-settings.js), Phase 4 task 9.
//
// These are source-level checks, so they run without a browser. The browser
// behaviour is checked separately with a real page in a browser test run.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..", "..");
const src = fs.readFileSync(path.join(ROOT, "account-delivery-settings.js"), "utf8");
const serverSms = fs.readFileSync(path.join(ROOT, "backend", "services", "smsService.js"), "utf8");

function clientE164() {
  const m = src.match(/var E164 = (\/.*\/);/);
  assert.ok(m, "the client declares an E164 pattern");
  return eval(m[1]);
}

test("the client phone pattern is the same rule the server uses", () => {
  const server = serverSms.match(/E164\s*=\s*(\/.*\/)/);
  assert.ok(server, "the server declares E164");
  const serverE164 = eval(server[1]);
  const samples = ["+447700900000", "+1234567", "+123456789012345", "+1234567890123456", "+0447700900000", "07700900000", "+44 7700", "+4477009000ab"];
  for (const sample of samples) {
    assert.equal(clientE164().test(sample), serverE164.test(sample), `same answer for ${sample}`);
  }
});

test("the client accepts a valid mobile number and rejects bad ones before any request", () => {
  const e164 = clientE164();
  const normalise = (raw) => {
    const compact = String(raw || "").replace(/[\s()\-]/g, "");
    return e164.test(compact) ? compact : null;
  };
  assert.equal(normalise("+447700 900 000"), "+447700900000", "spaces are removed");
  assert.equal(normalise("+44 (7700) 900-000"), "+447700900000", "brackets and dashes are removed");
  for (const bad of ["07700900000", "+44", "+0447700900000", "+44abc7700900", "", "+1234567890123456"]) {
    assert.equal(normalise(bad), null, `rejects ${JSON.stringify(bad)}`);
  }
});

test("the form does not send anything until the number is valid and consent is ticked", () => {
  const handler = src.slice(src.indexOf('el.smsForm.addEventListener("submit"'), src.indexOf('el.smsWithdraw.addEventListener'));
  assert.ok(handler.indexOf("normalisePhone(el.smsPhone.value)") < handler.indexOf("C.request("), "phone checked before the request");
  assert.ok(handler.indexOf("el.smsConsent.checked !== true") < handler.indexOf("C.request("), "consent checked before the request");
  assert.match(handler, /consent: true/, "the request carries the explicit consent flag");
});

test("the status no longer says SMS is on when no provider is set up", () => {
  assert.doesNotMatch(src, /"SMS is on for the number/, "the misleading wording is gone");
  assert.match(src, /Your consent is saved for the number ending/, "saved consent is stated on its own");
  assert.match(src, /The SMS service is not active yet, so no texts are being sent/, "service status is stated separately");
});