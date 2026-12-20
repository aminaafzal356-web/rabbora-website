// Rabbora Living — customer notifications refresh (account-notifications.js).
//
// Regression test for the reported bug: a customer who opened the account page
// while logged out saw "Please log in to see your notifications." even after
// logging in on that page, because the list never reloaded.
//
// The real script is run in a sandbox with a small fake DOM and a controllable
// API, so no browser is needed. The browser check was done separately.

const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const ROOT = path.join(__dirname, "..", "..");
const notificationsSrc = fs.readFileSync(path.join(ROOT, "account-notifications.js"), "utf8");
const accountSrc = fs.readFileSync(path.join(ROOT, "account.js"), "utf8");

const LOGIN_MESSAGE = "Please log in to see your notifications.";

function makeElement(id) {
  const listeners = {};
  return {
    id,
    hidden: false,
    disabled: false,
    textContent: "",
    innerHTML: "",
    classList: { toggle() {} },
    setAttribute() {},
    getAttribute() { return null; },
    addEventListener(type, fn) { (listeners[type] = listeners[type] || []).push(fn); },
    fire(type, event) { (listeners[type] || []).forEach((fn) => fn(event || { target: {} })); },
  };
}

function flush() {
  return new Promise((resolve) => setImmediate(resolve));
}

function setup() {
  const requests = [];
  const winListeners = {};
  const C = {
    escapeHtml: (s) => String(s),
    request(url) {
      return new Promise((resolve) => requests.push({ url, resolve }));
    },
  };
  const elements = {
    accountNotifyCount: makeElement("accountNotifyCount"),
    accountNotifyList: makeElement("accountNotifyList"),
    accountNotifyReadAll: makeElement("accountNotifyReadAll"),
    accountNotifyMessage: makeElement("accountNotifyMessage"),
    accountPanelNotifications: makeElement("accountPanelNotifications"),
  };
  const tab = makeElement("notificationsTab");
  const document = {
    querySelector(selector) {
      return selector === '[data-account-tab="notifications"]' ? tab : null;
    },
    getElementById(id) {
      return elements[id] || null;
    },
  };
  const window = {
    RabboraCustomer: C,
    addEventListener(type, fn) { (winListeners[type] = winListeners[type] || []).push(fn); },
    dispatchEvent(event) { (winListeners[event.type] || []).forEach((fn) => fn(event)); },
  };
  vm.runInNewContext(notificationsSrc, { window, document, console });
  return {
    requests,
    list: elements.accountNotifyList,
    count: elements.accountNotifyCount,
    tab,
    loginEvent: () => window.dispatchEvent({ type: "rabbora:login" }),
    focus: () => (winListeners.focus || []).forEach((fn) => fn({})),
  };
}

function answer(request, status, data) {
  request.resolve({ ok: status >= 200 && status < 300, status, data });
}

const ONE_NOTIFICATION = {
  notifications: [
    { id: 7, title: "Your order has shipped", category: "order_update", isRead: false, createdAt: null, linkPath: null, body: null },
  ],
  unreadCount: 1,
};

test("a visitor who logs in on the same page sees their notifications without a page refresh", async () => {
  const s = setup();
  await flush();
  assert.equal(s.requests.length, 1, "one request when the page opens");
  answer(s.requests[0], 401, null);
  await flush();
  assert.match(s.list.innerHTML, /Please log in/, "logged-out message shown");

  s.loginEvent();
  await flush();
  assert.equal(s.requests.length, 2, "login triggers a new request");
  answer(s.requests[1], 200, ONE_NOTIFICATION);
  await flush();
  assert.doesNotMatch(s.list.innerHTML, /Please log in/, "login message is replaced");
  assert.match(s.list.innerHTML, /Your order has shipped/, "the notification is listed");
  assert.equal(s.count.textContent, "1", "unread count is shown");
});

test("opening the Notifications tab fetches the latest list each time", async () => {
  const s = setup();
  await flush();
  answer(s.requests[0], 200, { notifications: [], unreadCount: 0 });
  await flush();
  s.tab.fire("click");
  await flush();
  assert.equal(s.requests.length, 2, "tab click makes a new request");
  answer(s.requests[1], 200, ONE_NOTIFICATION);
  await flush();
  assert.match(s.list.innerHTML, /Your order has shipped/);
});

test("opening the tab after a logged-out load retries and shows the list once logged in", async () => {
  const s = setup();
  await flush();
  answer(s.requests[0], 401, null);
  await flush();
  s.tab.fire("click");
  await flush();
  assert.equal(s.requests.length, 2, "tab click retries after a 401");
  answer(s.requests[1], 200, ONE_NOTIFICATION);
  await flush();
  assert.match(s.list.innerHTML, /Your order has shipped/);
});

test("a login that happens while a request is running is not dropped", async () => {
  const s = setup();
  await flush();
  assert.equal(s.requests.length, 1, "first request is still running");
  s.loginEvent();
  await flush();
  assert.equal(s.requests.length, 1, "the refresh waits for the running request");
  answer(s.requests[0], 401, null);
  await flush();
  assert.equal(s.requests.length, 2, "the queued refresh runs straight after");
  answer(s.requests[1], 200, ONE_NOTIFICATION);
  await flush();
  assert.match(s.list.innerHTML, /Your order has shipped/, "the final state shows the list");
});

test("returning to the page reloads the list, including after a logged-out load", async () => {
  const s = setup();
  await flush();
  answer(s.requests[0], 401, null);
  await flush();
  s.focus();
  await flush();
  assert.equal(s.requests.length, 2, "focus retries after a 401");
});

test("account.js announces a successful in-page login to the other panels", () => {
  const dispatch = accountSrc.indexOf('new CustomEvent("rabbora:login")');
  const show = accountSrc.indexOf("showAccountView(data.user, true);");
  assert.ok(dispatch > 0, "account.js dispatches rabbora:login");
  assert.ok(show > 0 && show < dispatch, "the event comes after the account view is shown");
});