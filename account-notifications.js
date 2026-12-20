/*!
 * Rabbora Living — customer notification centre (Phase 4, Batch 1, feature 2).
 * Lives in the Notifications tab of account.html.
 *
 * Uses ONLY the signed-in customer's own endpoints (the server returns only
 * notifications for the logged-in account):
 *   GET   /api/customer-notifications              { notifications, unreadCount }
 *   POST  /api/customer-notifications/:id/read
 *   POST  /api/customer-notifications/read-all
 *
 * Links are only followed when they are a plain path on this site
 * (for example /order-requests.html?order=12). Nothing is stored in the browser.
 */
(function () {
  "use strict";

  var C = window.RabboraCustomer;
  if (!C) return;

  var CATEGORY_LABEL = {
    order_update: "Order update",
    delivery_update: "Delivery update",
    support_ticket: "Support request",
    rescheduling: "Date change",
    return_replacement: "Return or replacement",
    feedback_reminder: "Feedback"
  };

  var el = {
    tab: document.querySelector('[data-account-tab="notifications"]'),
    panel: document.getElementById("accountPanelNotifications"),
    count: document.getElementById("accountNotifyCount"),
    list: document.getElementById("accountNotifyList"),
    readAll: document.getElementById("accountNotifyReadAll"),
    message: document.getElementById("accountNotifyMessage")
  };
  if (!el.list || !el.count) return;

  var loaded = false;
  var busy = false;
  var queued = false;

  function esc(v) { return C.escapeHtml(v == null ? "" : String(v)); }

  // Only a same-site path such as /order-requests.html?order=12 is linked.
  function safeLink(path) {
    if (typeof path !== "string") return null;
    if (!/^\/[A-Za-z0-9._~\/?=&%-]*$/.test(path) || path.indexOf("//") === 0) return null;
    return path;
  }

  function when(value) {
    var d = value ? new Date(value) : null;
    if (!d || isNaN(d.getTime())) return "";
    return d.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  function setCount(n) {
    if (n > 0) {
      el.count.textContent = n > 9 ? "9+" : String(n);
      el.count.setAttribute("aria-label", n + " unread");
      el.count.hidden = false;
    } else {
      el.count.hidden = true;
      el.count.textContent = "";
    }
    if (el.readAll) el.readAll.hidden = !(n > 0);
  }

  function setMessage(text, isError) {
    el.message.textContent = text || "";
    el.message.hidden = !text;
    el.message.classList.toggle("is-error", !!isError);
  }

  function itemHtml(n) {
    var link = safeLink(n.linkPath);
    var title = esc(n.title);
    var head = '<p class="account-notify__meta">' + esc(CATEGORY_LABEL[n.category] || "Update") +
      (n.createdAt ? " · " + esc(when(n.createdAt)) : "") + "</p>";
    var titleHtml = link
      ? '<a class="account-notify__title" href="' + esc(link) + '">' + title + "</a>"
      : '<p class="account-notify__title">' + title + "</p>";
    return '<li class="account-notify__item' + (n.isRead ? "" : " is-unread") + '" data-notification-id="' + esc(n.id) + '">' +
      head + titleHtml +
      (n.body ? '<p class="account-notify__body">' + esc(n.body) + "</p>" : "") +
      (n.isRead ? "" : '<button type="button" class="req-btn-small" data-mark-read="' + esc(n.id) + '">Mark as read</button>') +
      "</li>";
  }

  function render(data) {
    var items = data.notifications || [];
    setCount(Number(data.unreadCount) || 0);
    if (!items.length) {
      el.list.innerHTML = '<p class="account-dash__message">You have no notifications yet. We will let you know here about your orders, deliveries and support requests.</p>';
      return;
    }
    el.list.innerHTML = '<ul class="account-notify__ul">' + items.map(itemHtml).join("") + "</ul>";
  }

  // Loads the list from the server. If a request is already running, the
  // newest request is queued and runs straight after it, so a refresh
  // (for example after logging in) is never silently dropped.
  function load() {
    if (busy) {
      queued = true;
      return Promise.resolve();
    }
    busy = true;
    return C.request("/customer-notifications").then(function (result) {
      busy = false;
      if (result.status === 401) {
        loaded = false;
        el.list.innerHTML = '<p class="account-dash__message">Please log in to see your notifications.</p>';
        setCount(0);
        return;
      }
      if (!(result.ok && result.data)) {
        el.list.innerHTML = '<p class="account-dash__message">Your notifications could not be loaded right now. Please try again later.</p>';
        return;
      }
      loaded = true;
      render(result.data);
    }).catch(function () {
      busy = false;
      el.list.innerHTML = '<p class="account-dash__message">Your notifications could not be loaded right now. Please try again later.</p>';
    }).then(function () {
      if (queued) {
        queued = false;
        return load();
      }
    });
  }

  function markRead(id, button) {
    if (button) button.disabled = true;
    C.request("/customer-notifications/" + encodeURIComponent(id) + "/read", { method: "POST" }).then(function (result) {
      if (result.ok) return load();
      if (button) button.disabled = false;
      setMessage("That notification could not be updated. Please try again.", true);
    }).catch(function () {
      if (button) button.disabled = false;
      setMessage("That notification could not be updated. Please try again.", true);
    });
  }

  el.list.addEventListener("click", function (event) {
    var button = event.target.closest ? event.target.closest("[data-mark-read]") : null;
    if (!button) return;
    setMessage("");
    markRead(button.getAttribute("data-mark-read"), button);
  });

  if (el.readAll) {
    el.readAll.addEventListener("click", function () {
      el.readAll.disabled = true;
      setMessage("");
      C.request("/customer-notifications/read-all", { method: "POST" }).then(function (result) {
        el.readAll.disabled = false;
        if (result.ok) { setMessage("All notifications are marked as read."); return load(); }
        setMessage("Your notifications could not be updated. Please try again.", true);
      }).catch(function () {
        el.readAll.disabled = false;
        setMessage("Your notifications could not be updated. Please try again.", true);
      });
    });
  }

  // Load when the tab is opened, and once at start so the unread count shows.
  // Opening the tab always fetches the latest list (also after a login
  // that happened while the tab was closed, or after an earlier 401).
  if (el.tab) {
    el.tab.addEventListener("click", function () { load(); });
  }
  load();

  // account.js announces a successful in-page login; reload at once so the
  // "Please log in" message is replaced without a page refresh.
  window.addEventListener("rabbora:login", function () { load(); });

  // Refresh when the customer returns to this page (for example after reading a reply).
  window.addEventListener("focus", function () { load(); });
})();