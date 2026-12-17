/*
 * Customer emails panel: tracking emails and order confirmations.
 * Shows status, attempts and the last error code. Never shows customer
 * email addresses or names. Retry is offered only where the server allows it.
 */
(function () {
  "use strict";

  var A = window.RabboraAdmin;
  var panel = document.getElementById("customerEmailsPanel");
  if (!A || !panel) return;

  var PAGE_SIZE = 25;
  var STATE_LABEL = { pending: "Pending", sent: "Sent", retried: "Retried", failed: "Failed" };
  var STATE_TONE = { pending: "warn", sent: "ok", retried: "info", failed: "danger" };
  var TYPE_LABEL = {
    dispatched: "Dispatched",
    out_for_delivery: "Out for delivery",
    delivered: "Delivered",
    order_confirmation: "Order confirmation"
  };
  var ERROR_LABEL = {
    "no-recipient": "The order has no email address.",
    "order-cancelled": "The order was cancelled or refunded, so no email is sent.",
    "not-configured": "Email is not set up on the server.",
    "EENVELOPE": "The email address was refused.",
    "interrupted": "The server stopped while sending. Retry by hand once you have checked the order.",
    "ECONNREFUSED": "The mail server could not be reached.",
    "ETIMEDOUT": "The mail server did not reply in time.",
    "ECONNRESET": "The connection to the mail server was interrupted.",
    "ESOCKET": "The connection to the mail server failed.",
    "EDNS": "The mail server address could not be looked up.",
    "send-failed": "The email could not be sent.",
    "unknown": "The error was not recognised."
  };

  var state = { filter: "all", kind: "all", offset: 0, items: [], hasMore: false, loading: false, enabled: null, note: "" };

  function esc(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function when(value) {
    if (!value) return "—";
    var d = new Date(value);
    if (isNaN(d.getTime())) return "—";
    return d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  }

  function errorText(code) {
    if (!code) return "";
    if (ERROR_LABEL[code]) return ERROR_LABEL[code];
    if (/^SMTP-4\d\d$/.test(code)) return "The mail server reported a temporary problem (" + code + ").";
    if (/^SMTP-5\d\d$/.test(code)) return "The mail server refused the message (" + code + ").";
    if (/^COURIER/.test(code)) return "Courier problem (" + code + ").";
    return "Error code: " + code + ".";
  }

  function query() {
    var params = ["limit=" + PAGE_SIZE, "offset=" + state.offset];
    if (state.filter !== "all") params.push("state=" + encodeURIComponent(state.filter));
    if (state.kind !== "all") params.push("kind=" + encodeURIComponent(state.kind));
    return "/admin/customer-emails?" + params.join("&");
  }

  function parcelLabel(item) {
    var total = item.parcelTotal ? " of " + item.parcelTotal : "";
    return "Parcel " + item.parcelNumber + total;
  }

  function itemHtml(item) {
    var key = item.kind + ":" + item.id;
    var retry = item.canRetry
      ? '<button type="button" class="admin-btn admin-btn--ghost admin-btn--sm" data-ce-retry="' + esc(key) + '">Retry now</button>'
      : "";
    var attemptsText = item.attempts + (item.attempts === 1 ? " attempt" : " attempts");
    if (item.manualRetries) attemptsText += " · " + item.manualRetries + " manual " + (item.manualRetries === 1 ? "retry" : "retries");
    var nextText = item.state === "pending" && item.nextAttemptAt ? '<p class="ce-meta">Next automatic try: ' + esc(when(item.nextAttemptAt)) + "</p>" : "";
    var errorLine = item.lastError
      ? '<p class="ce-error"><strong>Last error:</strong> ' + esc(errorText(item.lastError)) + "</p>"
      : "";
    var permanent = item.failureKind === "permanent" && item.state === "failed"
      ? '<p class="ce-meta">This email cannot be sent, so it will not be retried.</p>'
      : "";
    return (
      '<li class="ce-item" data-state="' + esc(item.state) + '">' +
        '<div class="ce-item__main">' +
          '<p class="ce-item__order">' + esc(item.orderNumber) + '</p>' +
          '<p class="ce-item__type">' + esc(TYPE_LABEL[item.emailType] || item.emailType) +
            (item.kind === "tracking" ? " · " + esc(parcelLabel(item)) : "") + "</p>" +
        "</div>" +
        '<div class="ce-item__state"><span class="ce-badge ce-badge--' + STATE_TONE[item.state] + '">' + esc(STATE_LABEL[item.state]) + "</span></div>" +
        '<div class="ce-item__detail">' +
          '<p class="ce-meta">' + esc(attemptsText) + " · Last try: " + esc(when(item.lastAttemptAt)) + "</p>" +
          (item.sentAt ? '<p class="ce-meta">Sent: ' + esc(when(item.sentAt)) + "</p>" : "") +
          nextText + errorLine + permanent +
        "</div>" +
        (retry ? '<div class="ce-item__action">' + retry + "</div>" : "") +
      "</li>"
    );
  }

  function render() {
    var root = document.getElementById("ceBody");
    var switches = document.getElementById("ceSwitches");
    if (!root) return;

    if (switches && state.enabled) {
      var t = state.enabled.tracking ? "on" : "off";
      var o = state.enabled.order ? "on" : "off";
      switches.textContent = "Tracking emails are " + t + ". Order confirmation emails are " + o + ".";
      switches.hidden = false;
    }

    document.querySelectorAll("[data-ce-state]").forEach(function (b) {
      b.setAttribute("aria-pressed", b.getAttribute("data-ce-state") === state.filter ? "true" : "false");
    });

    var parts = [];
    if (state.note) parts.push('<p class="ce-flash" role="status">' + esc(state.note) + "</p>");
    if (state.loading && !state.items.length) {
      parts.push('<p class="ce-muted" role="status">Loading emails…</p>');
    } else if (!state.items.length) {
      parts.push('<p class="ce-muted">No emails match this filter.</p>');
    } else {
      parts.push('<ul class="ce-list">' + state.items.map(itemHtml).join("") + "</ul>");
    }
    root.innerHTML = parts.join("");

    var prev = document.getElementById("cePrev");
    var next = document.getElementById("ceNext");
    if (prev) prev.disabled = state.offset === 0 || state.loading;
    if (next) next.disabled = !state.hasMore || state.loading;
  }

  function load() {
    state.loading = true;
    render();
    return A.request(query()).then(function (result) {
      state.loading = false;
      if (result.ok && result.data) {
        state.items = result.data.items || [];
        state.hasMore = !!result.data.hasMore;
        state.enabled = result.data.emailsEnabled || null;
      } else {
        state.items = [];
        state.hasMore = false;
        state.note = "The emails could not be loaded. Please try again.";
      }
      render();
    });
  }

  function retry(button) {
    var parts = button.getAttribute("data-ce-retry").split(":");
    var kind = parts[0];
    var id = parts[1];
    if (!window.confirm("Send this email now?")) return;
    button.disabled = true;
    A.request("/admin/customer-emails/" + encodeURIComponent(kind) + "/" + encodeURIComponent(id) + "/retry", { method: "POST" })
      .then(function (result) {
        if (result.ok && result.data) {
          if (result.data.outcome === "sent") {
            state.note = "Sent. The email has been handed to the mail server.";
          } else {
            var why = errorText(result.data.reason);
            var next = result.data.kind === "permanent"
              ? "Retrying will not help until the order is corrected."
              : "You can try again later.";
            state.note = "Not sent. " + why + " " + next;
          }
        } else {
          state.note = (result.data && result.data.message) || "The email could not be retried.";
        }
        return load();
      });
  }

  function setFilter(value) {
    state.filter = value;
    state.offset = 0;
    state.note = "";
    load();
  }

  panel.addEventListener("click", function (event) {
    var filter = event.target.closest && event.target.closest("[data-ce-state]");
    if (filter) return setFilter(filter.getAttribute("data-ce-state"));
    var retryButton = event.target.closest && event.target.closest("[data-ce-retry]");
    if (retryButton) return retry(retryButton);
    if (event.target.id === "cePrev") {
      state.offset = Math.max(0, state.offset - PAGE_SIZE);
      return load();
    }
    if (event.target.id === "ceNext") {
      state.offset += PAGE_SIZE;
      return load();
    }
    if (event.target.id === "ceRefresh") {
      state.note = "";
      return load();
    }
  });

  panel.addEventListener("change", function (event) {
    if (event.target && event.target.id === "ceKind") {
      state.kind = event.target.value;
      state.offset = 0;
      state.note = "";
      load();
    }
  });

  load();
})();