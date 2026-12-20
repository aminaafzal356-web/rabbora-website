// Rabbora Living — account Delivery settings: loading state (account-delivery-settings.js).
//
// Regression test: when the first load of the Delivery settings tab failed,
// the tab never tried again, so the customer kept seeing "could not be loaded"
// and empty fields until a full page refresh. The real script runs in a sandbox
// with a small fake DOM and a controllable API. The layout is not tested here.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..", "..");
const src = fs.readFileSync(path.join(ROOT, "account-delivery-settings.js"), "utf8");

function makeElement(id) {
  const listeners = {};
  return {
    id,
    value: "",
    checked: false,
    hidden: false,
    disabled: false,
    textContent: "",
    innerHTML: "",
    classList: { toggle() {} },
    setAttribute() {},
    removeAttribute() {},
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    fire(type, event) { (listeners[type] || []).forEach((fn) => fn(event || { preventDefault() {}, target: {} })); },
  };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function setup() {
  const requests = [];
  const C = {
    escapeHtml: (s) => String(s),
    request(url) {
      return new Promise((resolve) => requests.push({ url, resolve }));
    },
  };
  const ids = [
    "accountDeliveryPrefForm", "accountDeliveryInstructions", "accountDeliverySafePlace",
    "accountDeliveryPrefSave", "accountDeliveryPrefMessage", "accountSmsStatus", "accountSmsForm",
    "accountSmsPhone", "accountSmsConsent", "accountSmsSave", "accountSmsWithdraw", "accountSmsMessage",
  ];
  const elements = {};
  ids.forEach((id) => { elements[id] = makeElement(id); });
  const tab = makeElement("deliveryTab");
  const document = {
    querySelector(selector) {
      return selector === '[data-account-tab="delivery"]' ? tab : null;
    },
    getElementById(id) {
      return elements[id] || null;
    },
  };
  const window = { RabboraCustomer: C };
  vm.runInNewContext(src, { window, document, console, Date });
  return { requests, tab, el: elements };
}

function answer(request, status, data) {
  request.resolve({ ok: status >= 200 && status < 300, status, data });
}

const PREFERENCES = { instructions: "Ring twice", safePlace: "Back porch" };
const SMS_NOT_AGREED = { status: "none", providerEnabled: false };

test("a failed first load is tried again when the Delivery tab is opened again", async () => {
  const s = setup();
  s.tab.fire("click");
  await flush();
  assert.equal(s.requests.length, 2, "preferences and SMS are requested");
  answer(s.requests[0], 500, { message: "Server error" });
  answer(s.requests[1], 500, { message: "Server error" });
  await flush();
  assert.match(s.el.accountDeliveryPrefMessage.textContent, /could not be loaded/);

  s.tab.fire("click");
  await flush();
  assert.equal(s.requests.length, 4, "opening the tab again requests both lists");
  answer(s.requests[2], 200, PREFERENCES);
  answer(s.requests[3], 200, SMS_NOT_AGREED);
  await flush();
  assert.equal(s.el.accountDeliveryInstructions.value, "Ring twice", "saved instructions are shown");
  assert.equal(s.el.accountDeliverySafePlace.value, "Back porch", "saved safe place is shown");
  assert.match(s.el.accountSmsStatus.innerHTML, /You have not agreed/, "SMS status is shown");
});

test("a successful load is not requested again on every tab opening", async () => {
  const s = setup();
  s.tab.fire("click");
  await flush();
  answer(s.requests[0], 200, PREFERENCES);
  answer(s.requests[1], 200, SMS_NOT_AGREED);
  await flush();
  s.tab.fire("click");
  await flush();
  assert.equal(s.requests.length, 2, "no extra requests once both lists are shown");
});

test("opening the tab twice while loading sends only one set of requests", async () => {
  const s = setup();
  s.tab.fire("click");
  s.tab.fire("click");
  await flush();
  assert.equal(s.requests.length, 2, "the second click waits for the first");
  answer(s.requests[0], 200, PREFERENCES);
  answer(s.requests[1], 200, SMS_NOT_AGREED);
  await flush();
  assert.equal(s.el.accountDeliveryInstructions.value, "Ring twice");
});

test("if only the SMS list failed, opening the tab again retries it", async () => {
  const s = setup();
  s.tab.fire("click");
  await flush();
  answer(s.requests[0], 200, PREFERENCES);
  answer(s.requests[1], 500, { message: "Server error" });
  await flush();
  s.tab.fire("click");
  await flush();
  assert.equal(s.requests.length, 4, "both lists are requested again, so the failed one is retried");
});