/*!
 * Rabbora Living — admin: premium delivery services, ratings and SMS
 * (admin/delivery-services.html). Phase 4, features 5, 6 and 8.
 *
 * Uses ONLY these admin endpoints (backend/routes/admin.js, behind requireAdmin):
 *   GET   /api/admin/delivery-options
 *   POST  /api/admin/delivery-options                      { code, label, description, pricePence, minOrderPence, postcodePrefixes, active }
 *   PATCH /api/admin/delivery-options/:id                  { label, description, pricePence, minOrderPence, postcodePrefixes, active }
 *   GET   /api/admin/feedback?rating=&hidden=&from=&to=
 *   PATCH /api/admin/feedback/:id/visibility               { hidden }
 *   GET   /api/admin/sms                                   provider status, last 30 days, history
 *   POST  /api/admin/sms/process                           run due messages now
 *
 * Money is typed in pounds and sent as whole pence. Customer phone numbers are
 * never shown: the server returns only the last four digits.
 */
(function () {
  "use strict";

  var A = window.RabboraAdmin;
  if (!A) return;

  var STATUS_LABEL = { queued: "Queued", sent: "Sent", failed: "Failed", skipped: "Skipped", not_sent: "Not sent" };
  var REASON_LABEL = {
    sent: "Sent",
    retry_scheduled: "Will retry",
    max_attempts: "Gave up after retries",
    invalid_message: "Invalid message",
    provider_not_configured: "No SMS provider set up",
    consent_withdrawn: "Customer turned SMS off",
    no_consent: "No consent"
  };

  var els = {
    createForm: document.getElementById("dsCreateForm"),
    createError: document.getElementById("dsCreateError"),
    list: document.getElementById("dsList"),
    fbRating: document.getElementById("dsFbRating"),
    fbHidden: document.getElementById("dsFbHidden"),
    fbFrom: document.getElementById("dsFbFrom"),
    fbTo: document.getElementById("dsFbTo"),
    fbApply: document.getElementById("dsFbApply"),
    fbList: document.getElementById("dsFbList"),
    smsStatus: document.getElementById("dsSmsStatus"),
    smsProcess: document.getElementById("dsSmsProcess"),
    smsError: document.getElementById("dsSmsError"),
    smsRows: document.getElementById("dsSmsRows"),
    tabs: document.querySelectorAll("[data-ds-tab]")
  };

  function esc(v) { return A.escapeHtml(v == null ? "" : String(v)); }
  function when(v) { return v ? A.formatDate(v) : "—"; }
  function pounds(pence) { return "£" + (Number(pence) / 100).toFixed(2); }
  function fail(node, text) { node.textContent = text; node.hidden = false; }
  function clear(node) { node.textContent = ""; node.hidden = true; }

  // "4.99" -> 499. Returns null when not a sensible amount.
  function penceFrom(raw, optional) {
    var s = String(raw == null ? "" : raw).trim();
    if (s === "") return optional ? 0 : null;
    if (!/^\d{1,3}(\.\d{1,2})?$/.test(s)) return null;
    var pence = Math.round(parseFloat(s) * 100);
    return pence >= 0 && pence <= 50000 ? pence : null;
  }

  function areasFrom(raw) {
    return String(raw || "").split(",").map(function (p) { return p.trim(); }).filter(Boolean);
  }

  // ---------- delivery services ----------

  function optionCard(o) {
    return '<form class="ds-card" data-option="' + esc(o.id) + '" novalidate>' +
      '<div class="ds-card__head"><h3 class="ds-card__title">' + esc(o.label) + ' <span class="st-muted">(' + esc(o.code) + ")</span></h3>" +
      '<span class="st-badge st-badge--' + (o.active ? "ok" : "off") + '">' + (o.active ? "Active" : "Off") + "</span></div>" +
      '<label class="st-field">Name<input name="label" type="text" maxlength="80" value="' + esc(o.label) + '" /></label>' +
      '<label class="st-field">Description<input name="description" type="text" maxlength="300" value="' + esc(o.description || "") + '" /></label>' +
      '<div class="ds-row">' +
        '<label class="st-field">Price (£)<input name="price" type="text" inputmode="decimal" value="' + (o.pricePence / 100).toFixed(2) + '" /></label>' +
        '<label class="st-field">Minimum order (£)<input name="minOrder" type="text" inputmode="decimal" value="' + (o.minOrderPence / 100).toFixed(2) + '" /></label>' +
      "</div>" +
      '<label class="st-field">Postcode areas (comma separated, empty = all UK)<input name="areas" type="text" value="' + esc((o.postcodePrefixes || []).join(", ")) + '" /></label>' +
      '<label class="st-check"><input name="active" type="checkbox"' + (o.active ? " checked" : "") + " /> Active</label>" +
      '<p class="st-error" data-error role="alert" hidden></p>' +
      '<div class="st-actions"><button type="submit" class="admin-btn admin-btn--primary admin-btn--sm">Save service</button></div>' +
      "</form>";
  }

  function loadOptions() {
    els.list.innerHTML = '<p class="st-muted">Loading…</p>';
    return A.request("/admin/delivery-options").then(function (result) {
      if (!(result.ok && result.data)) {
        els.list.innerHTML = '<p class="st-error" role="alert">' + esc(A.errorMessage(result, "The services could not be loaded.")) + "</p>";
        return;
      }
      var rows = result.data.options || [];
      els.list.innerHTML = rows.length
        ? rows.map(optionCard).join("")
        : '<p class="st-muted">No delivery services yet. Create one on the left. Until one is active, none is shown to customers.</p>';
    });
  }

  function optionBody(form, withCode) {
    var price = penceFrom(form.elements.price.value, false);
    var minOrder = penceFrom(form.elements.minOrder.value, true);
    var errors = [];
    if (price === null) errors.push("Price must be an amount in pounds, for example 4.99.");
    if (minOrder === null) errors.push("Minimum order must be an amount in pounds, for example 50.");
    if (!form.elements.label.value.trim()) errors.push("Enter a name for the service.");
    if (errors.length) return { errors: errors };
    var body = {
      label: form.elements.label.value.trim(),
      description: form.elements.description.value.trim(),
      pricePence: price,
      minOrderPence: minOrder,
      postcodePrefixes: areasFrom(form.elements.areas.value),
      active: form.elements.active.checked
    };
    if (withCode) body.code = form.elements.code.value.trim();
    return { body: body };
  }

  els.createForm.addEventListener("submit", function (event) {
    event.preventDefault();
    clear(els.createError);
    var form = els.createForm;
    var built = optionBody(form, true);
    if (built.errors) return fail(els.createError, built.errors.join(" "));
    if (!/^[a-z][a-z0-9_]{1,39}$/.test(built.body.code)) {
      return fail(els.createError, "Code: lower-case letters, numbers and underscores, starting with a letter.");
    }
    var button = form.querySelector("button[type=submit]");
    button.disabled = true;
    A.request("/admin/delivery-options", { method: "POST", body: built.body }).then(function (result) {
      button.disabled = false;
      if (result.ok) { form.reset(); A.flash("Delivery service created.", "success"); return loadOptions(); }
      fail(els.createError, A.errorMessage(result, "The service could not be created."));
    });
  });

  els.list.addEventListener("submit", function (event) {
    var form = event.target.closest ? event.target.closest("form[data-option]") : null;
    if (!form) return;
    event.preventDefault();
    var error = form.querySelector("[data-error]");
    clear(error);
    var built = optionBody(form, false);
    if (built.errors) return fail(error, built.errors.join(" "));
    var button = form.querySelector("button[type=submit]");
    button.disabled = true;
    A.request("/admin/delivery-options/" + encodeURIComponent(form.getAttribute("data-option")), { method: "PATCH", body: built.body }).then(function (result) {
      button.disabled = false;
      if (result.ok) { A.flash("Delivery service saved.", "success"); return loadOptions(); }
      fail(error, A.errorMessage(result, "The service could not be saved."));
    });
  });

  // ---------- ratings ----------

  function stars(n) {
    var out = "";
    for (var i = 1; i <= 5; i++) out += i <= n ? "★" : "☆";
    return out;
  }

  function feedbackCard(f) {
    return '<article class="ds-card" data-feedback="' + esc(f.id) + '">' +
      '<div class="ds-card__head"><h3 class="ds-card__title">' + esc(stars(f.rating)) + ' <span class="st-muted">Order ' + esc(f.orderNumber) + " · Parcel " + esc(f.parcelNumber) + "</span></h3>" +
      (f.hidden ? '<span class="st-badge st-badge--off">Hidden</span>' : '<span class="st-badge st-badge--ok">Shown</span>') + "</div>" +
      (f.comment ? '<p class="st-msg__body">' + esc(f.comment) + "</p>" : '<p class="st-muted">No comment.</p>') +
      '<p class="st-muted">' + esc(when(f.createdAt)) + "</p>" +
      '<div class="st-actions"><button type="button" class="admin-btn admin-btn--ghost admin-btn--sm" data-toggle-feedback="' + esc(f.id) + '" data-hidden="' + (f.hidden ? "false" : "true") + '">' +
      (f.hidden ? "Show rating" : "Hide rating") + "</button></div></article>";
  }

  function loadFeedback() {
    var params = [];
    if (els.fbRating.value) params.push("rating=" + encodeURIComponent(els.fbRating.value));
    if (els.fbHidden.value) params.push("hidden=" + encodeURIComponent(els.fbHidden.value));
    if (els.fbFrom.value) params.push("from=" + encodeURIComponent(els.fbFrom.value));
    if (els.fbTo.value) params.push("to=" + encodeURIComponent(els.fbTo.value));
    els.fbList.innerHTML = '<p class="st-muted">Loading…</p>';
    return A.request("/admin/feedback" + (params.length ? "?" + params.join("&") : "")).then(function (result) {
      if (!(result.ok && result.data)) {
        els.fbList.innerHTML = '<p class="st-error" role="alert">' + esc(A.errorMessage(result, "The ratings could not be loaded.")) + "</p>";
        return;
      }
      var rows = result.data.feedback || [];
      els.fbList.innerHTML = rows.length ? rows.map(feedbackCard).join("") : '<p class="st-muted">No ratings match these filters.</p>';
    });
  }

  els.fbApply.addEventListener("click", loadFeedback);

  els.fbList.addEventListener("click", function (event) {
    var button = event.target.closest ? event.target.closest("[data-toggle-feedback]") : null;
    if (!button) return;
    button.disabled = true;
    A.request("/admin/feedback/" + encodeURIComponent(button.getAttribute("data-toggle-feedback")) + "/visibility", {
      method: "PATCH",
      body: { hidden: button.getAttribute("data-hidden") === "true" }
    }).then(function (result) {
      button.disabled = false;
      if (result.ok) { A.flash("Rating updated. Nothing was deleted.", "success"); return loadFeedback(); }
      A.flash(A.errorMessage(result, "The rating could not be updated."), "error");
    });
  });

  // ---------- SMS ----------

  function renderSmsStatus(status) {
    var p = status.provider || {};
    var line = p.enabled
      ? "SMS provider: " + esc(p.name) + ". Messages are sent when you run them or the scheduled job runs."
      : "SMS is off: no provider is set up" + (p.missingSettings && p.missingSettings.length ? " (missing settings: " + esc(p.missingSettings.join(", ")) + ")" : "") + ". Nothing is sent, and nothing is recorded as sent.";
    var counts = status.last30Days || {};
    var summary = Object.keys(counts).map(function (k) {
      return esc(STATUS_LABEL[k] || k) + ": " + esc(counts[k]);
    }).join(" · ") || "No messages in the last 30 days.";
    els.smsStatus.innerHTML = "<p>" + line + "</p><p class=\"st-muted\">Last 30 days — " + summary + "</p>";
  }

  function loadSms() {
    return A.request("/admin/sms").then(function (result) {
      if (!(result.ok && result.data)) return fail(els.smsError, A.errorMessage(result, "SMS history could not be loaded."));
      clear(els.smsError);
      renderSmsStatus(result.data.status || {});
      var rows = result.data.messages || [];
      els.smsRows.innerHTML = rows.length
        ? rows.map(function (m) {
            return "<tr><td>" + esc(when(m.createdAt)) + "</td><td>" + esc(m.orderNumber || "—") + "</td><td>" + esc(m.template) + "</td>" +
              "<td>" + esc(STATUS_LABEL[m.status] || m.status) + "</td><td>" + esc(REASON_LABEL[m.reason] || m.reason || "—") + "</td>" +
              "<td>" + esc(m.attempts) + "</td><td>…" + esc(m.phoneLast4) + "</td></tr>";
          }).join("")
        : '<tr><td colspan="7" class="st-muted">No SMS messages yet.</td></tr>';
    });
  }

  els.smsProcess.addEventListener("click", function () {
    clear(els.smsError);
    els.smsProcess.disabled = true;
    A.request("/admin/sms/process", { method: "POST" }).then(function (result) {
      els.smsProcess.disabled = false;
      if (!(result.ok && result.data)) return fail(els.smsError, A.errorMessage(result, "Messages could not be processed."));
      var r = result.data.result || {};
      A.flash("Run finished: " + (r.sent || 0) + " sent, " + (r.retry || 0) + " will retry, " + (r.not_sent || 0) + " not sent (no provider), " + (r.failed || 0) + " failed.", "success");
      return loadSms();
    });
  });

  // ---------- tabs ----------

  var PANELS = { services: "dsPanel-services", feedback: "dsPanel-feedback", sms: "dsPanel-sms" };
  var loadedTab = {};

  function showTab(name) {
    if (!PANELS[name]) return;
    els.tabs.forEach(function (tab) {
      var on = tab.getAttribute("data-ds-tab") === name;
      tab.setAttribute("aria-selected", on ? "true" : "false");
      tab.tabIndex = on ? 0 : -1;
    });
    Object.keys(PANELS).forEach(function (k) {
      var panel = document.getElementById(PANELS[k]);
      if (panel) panel.hidden = k !== name;
    });
    if (!loadedTab[name]) {
      loadedTab[name] = true;
      if (name === "services") loadOptions();
      if (name === "feedback") loadFeedback();
      if (name === "sms") loadSms();
    }
  }

  els.tabs.forEach(function (tab) {
    tab.addEventListener("click", function () { showTab(tab.getAttribute("data-ds-tab")); });
  });

  A.requireAdmin("delivery-services").then(function () {
    showTab("services");
  });
})();