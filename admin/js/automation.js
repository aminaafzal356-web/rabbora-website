/*!
 * Rabbora Living — admin automation, alerts and retention (admin/automation.html)
 *   GET   /api/automation/settings | runs | alerts | customers/summary | customers/segments
 *   GET   /api/automation/customers/list?segment=&consentedOnly=true
 *   GET   /api/automation/customers/:userId/history
 *   PATCH /api/automation/settings/:ruleKey
 *   POST  /api/automation/run | runs/retry-failed | alerts/:id/acknowledge
 * No email or SMS is sent from this page.
 */
(function () {
  "use strict";

  var A = window.RabboraAdmin;
  if (!A) return;

  var STATUS_TEXT = { succeeded: "Succeeded", failed: "Failed", skipped: "Skipped",
    open: "Open", acknowledged: "Acknowledged", resolved: "Resolved" };
  var state = { segment: null };

  function $(id) { return document.getElementById(id); }
  function esc(v) { return A.escapeHtml(v == null ? "" : String(v)); }
  function gbp(n) {
    if (n === null || n === undefined) return "—";
    return "£" + Number(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function whole(n) { return n === null || n === undefined ? "—" : Number(n).toLocaleString("en-GB"); }
  function pct(n) { return n === null || n === undefined ? "—" : Number(n).toFixed(1) + "%"; }
  function when(v) {
    if (!v) return "—";
    var d = new Date(v);
    return isNaN(d.getTime()) ? esc(v) : d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  }
  function badge(text, tone) { return '<span class="rp-badge rp-badge--' + tone + '">' + esc(text) + "</span>"; }
  function toneFor(status) {
    if (status === "failed" || status === "open") return "warn";
    if (status === "succeeded" || status === "resolved" || status === "acknowledged") return "ok";
    return "neutral";
  }

  function setBox(id, status, html) { var b = $(id); b.setAttribute("data-state", status); b.innerHTML = html; }
  function loading(id) { setBox(id, "loading", '<p class="rp-state">Loading…</p>'); }
  function failed(id, r) {
    setBox(id, "error", '<p class="rp-state rp-state--error" role="alert">' +
      esc(A.errorMessage(r, "This could not be loaded. Try again.")) + "</p>");
  }
  function empty(id, msg) { setBox(id, "empty", '<p class="rp-state">' + esc(msg) + "</p>"); }

  function table(headers, rows) {
    var head = headers.map(function (h) { return "<th scope=\"col\"" + (h.num ? " class=\"rp-num\"" : "") + ">" + esc(h.label) + "</th>"; }).join("");
    var body = rows.map(function (cells) {
      return "<tr>" + cells.map(function (c) {
        var num = c && c.num;
        var html = c && typeof c === "object" && "html" in c ? c.html : esc(c && typeof c === "object" ? c.text : c);
        return "<td" + (num ? " class=\"rp-num\"" : "") + ">" + html + "</td>";
      }).join("") + "</tr>";
    }).join("");
    return '<div class="admin-table-wrap rp-table-wrap"><table class="admin-table rp-table"><thead><tr>' + head +
      "</tr></thead><tbody>" + body + "</tbody></table></div>";
  }

  // ---------- Rules ----------
  function renderRules(rules) {
    var rows = rules.map(function (r) {
      var toggle = '<button type="button" class="admin-btn admin-btn--ghost" data-rule-toggle="' + esc(r.ruleKey) + '" aria-pressed="' +
        (r.enabled ? "true" : "false") + '">' + (r.enabled ? "On" : "Off") + "</button>";
      var threshold = r.threshold === null
        ? '<span class="rp-note">' + (r.ruleKey === "low_stock" ? "Set per item on the Inventory page" : "—") + "</span>"
        : '<label class="admin-label" style="margin:0" for="thr-' + esc(r.ruleKey) + '">' + esc(r.thresholdUnit) + "</label>" +
          ' <input class="admin-input" style="width:110px;display:inline-block" type="number" id="thr-' + esc(r.ruleKey) +
          '" min="' + r.thresholdMin + '" max="' + r.thresholdMax + '" step="1" value="' + esc(r.threshold) + '" />' +
          ' <button type="button" class="admin-btn admin-btn--ghost" data-rule-save="' + esc(r.ruleKey) + '">Save</button>';
      return [
        { html: "<strong>" + esc(r.label) + "</strong><br /><span class=\"rp-note\">" + esc(r.description) + "</span>" },
        { html: toggle },
        { html: threshold }
      ];
    });
    setBox("auRules", "content", table([{ label: "Rule" }, { label: "State" }, { label: "Threshold" }], rows));
  }

  function loadRules() {
    loading("auRules");
    return A.request("/automation/settings").then(function (r) {
      if (!r.ok) return failed("auRules", r);
      renderRules(r.data.rules);
    });
  }

  function saveRule(ruleKey, body) {
    return A.request("/automation/settings/" + encodeURIComponent(ruleKey), { method: "PATCH", body: body }).then(function (r) {
      if (!r.ok) return A.flash(A.errorMessage(r, "The rule could not be saved."), "error");
      A.flash("Saved.", "success");
      loadRules();
    });
  }

  // ---------- Alerts ----------
  function loadAlerts() {
    loading("auAlerts");
    var status = $("auAlertStatus").value;
    return A.request("/automation/alerts?limit=50" + (status ? "&status=" + status : "")).then(function (r) {
      if (!r.ok) return failed("auAlerts", r);
      if (!r.data.alerts.length) return empty("auAlerts", status === "open" ? "No open alerts. Everything is within its rules." : "No alerts to show.");
      var rows = r.data.alerts.map(function (a) {
        var act = a.status === "open"
          ? '<button type="button" class="admin-btn admin-btn--ghost" data-alert-ack="' + a.id + '">Acknowledge</button>' : "";
        return [
          { text: a.ruleLabel }, { text: a.message }, { html: badge(STATUS_TEXT[a.status] || a.status, toneFor(a.status)) },
          { text: when(a.createdAt) }, { html: act }
        ];
      });
      setBox("auAlerts", "content", table([{ label: "Rule" }, { label: "Detail" }, { label: "Status" }, { label: "Raised" }, { label: "" }], rows));
    });
  }

  function acknowledge(id) {
    return A.request("/automation/alerts/" + encodeURIComponent(id) + "/acknowledge", { method: "POST" }).then(function (r) {
      if (!r.ok) return A.flash(A.errorMessage(r, "The alert could not be updated."), "error");
      A.flash("Alert acknowledged.", "success");
      loadAlerts();
    });
  }

  // ---------- Runs ----------
  function loadRuns() {
    loading("auRuns");
    var status = $("auRunStatus").value;
    return A.request("/automation/runs?limit=50" + (status ? "&status=" + status : "")).then(function (r) {
      if (!r.ok) return failed("auRuns", r);
      if (!r.data.runs.length) return empty("auRuns", "No runs yet. Press “Run checks now” to start.");
      var rows = r.data.runs.map(function (run) {
        return [
          { text: when(run.createdAt) }, { text: run.ruleKey.replace(/_/g, " ") },
          { html: badge(STATUS_TEXT[run.status] || run.status, toneFor(run.status)) },
          { text: whole(run.attempts), num: true }, { text: whole(run.alertsOpened), num: true },
          { text: whole(run.alertsResolved), num: true }, { text: run.lastError || "—" },
          { text: run.triggeredBy === "retry" ? "Retry" : "Manual" }
        ];
      });
      setBox("auRuns", "content", table([
        { label: "When" }, { label: "Rule" }, { label: "Result" }, { label: "Attempts", num: true },
        { label: "Opened", num: true }, { label: "Resolved", num: true }, { label: "Error code" }, { label: "Trigger" }
      ], rows));
    });
  }

  function runAll() {
    var button = $("auRun");
    button.disabled = true;
    A.request("/automation/run", { method: "POST" }).then(function (r) {
      if (!r.ok) return A.flash(A.errorMessage(r, "The checks could not be run."), "error");
      var failedRules = r.data.results.filter(function (x) { return x.status === "failed"; });
      var opened = r.data.results.reduce(function (s, x) { return s + (x.opened || 0); }, 0);
      A.flash(failedRules.length
        ? failedRules.length + " check(s) failed. See the run log."
        : "Checks finished. " + opened + " new alert(s).", failedRules.length ? "error" : "success");
      return Promise.all([loadAlerts(), loadRuns()]);
    }).then(function () { button.disabled = false; }, function () { button.disabled = false; });
  }

  function retryFailed() {
    A.request("/automation/runs/retry-failed", { method: "POST" }).then(function (r) {
      if (!r.ok) return A.flash(A.errorMessage(r, "The retry could not be run."), "error");
      var n = r.data.results.length;
      A.flash(n ? "Retried " + n + " failed run(s)." : "No failed runs to retry.", "success");
      return Promise.all([loadAlerts(), loadRuns()]);
    });
  }

  // ---------- Customers ----------
  function loadCustomerSummary() {
    loading("auCustSummary");
    var from = $("auFrom").value, to = $("auTo").value;
    if (!from || !to || from > to) return failed("auCustSummary", { data: { message: "Choose a valid date range." }, status: 400 });
    return A.request("/automation/customers/summary?from=" + from + "&to=" + to).then(function (r) {
      if (!r.ok) return failed("auCustSummary", r);
      var s = r.data;
      var kpi = function (label, value, note) {
        return '<div class="rp-kpi"><p class="rp-kpi__label">' + esc(label) + '</p><p class="rp-kpi__value">' + value +
          "</p>" + (note ? '<p class="rp-kpi__note">' + esc(note) + "</p>" : "") + "</div>";
      };
      setBox("auCustSummary", "content", '<div class="rp-kpi-grid">' +
        kpi("Customers", whole(s.customers), "Accounts with a paid order") +
        kpi("Repeat rate", pct(s.repeatRatePct), whole(s.repeatCustomers) + " with 2+ orders") +
        kpi("Average lifetime value", gbp(s.averageLifetimeValue), "Paid orders only") +
        kpi("Days between orders", s.averageDaysBetweenOrders === null ? "—" : String(s.averageDaysBetweenOrders), "Repeat customers, average") +
        kpi("90-day retention", pct(s.retention.retainedPct),
          whole(s.retention.retained) + " of " + whole(s.retention.eligible) + " eligible") +
        kpi("Too recent to judge", whole(s.retention.tooRecent), "First order under 90 days ago") +
        kpi("Marketing consented", whole(s.marketingConsented), "Active newsletter subscription") +
        "</div><p class=\"rp-note\">" + esc(s.definitions.retention) + " " + esc(s.definitions.ltv) + "</p>");
    });
  }

  function loadSegments() {
    loading("auSegments");
    return A.request("/automation/customers/segments").then(function (r) {
      if (!r.ok) return failed("auSegments", r);
      var rows = r.data.segments.map(function (s) {
        return [
          { html: "<strong>" + esc(s.label) + "</strong><br /><span class=\"rp-note\">" + esc(s.description) + "</span>" },
          { text: whole(s.customers), num: true }, { text: whole(s.marketingConsented), num: true },
          { html: '<button type="button" class="admin-btn admin-btn--ghost" data-segment="' + esc(s.key) + '">View customers</button>' }
        ];
      });
      setBox("auSegments", "content", table([{ label: "Segment" }, { label: "Customers", num: true },
        { label: "Marketing consented", num: true }, { label: "" }], rows));
    });
  }

  function loadSegmentList() {
    if (!state.segment) return;
    loading("auList");
    var consented = $("auConsentOnly").checked ? "&consentedOnly=true" : "";
    $("auListNote").textContent = "Showing " + state.segment.replace(/_/g, " ") + " customers. Marketing messages need consent; these are for your review and follow-up.";
    return A.request("/automation/customers/list?segment=" + state.segment + "&limit=50" + consented).then(function (r) {
      if (!r.ok) return failed("auList", r);
      if (!r.data.customers.length) return empty("auList", "No customers match this view.");
      var rows = r.data.customers.map(function (c) {
        return [
          { text: c.name }, { text: c.email }, { text: whole(c.orders), num: true }, { text: gbp(c.lifetimeValue), num: true },
          { text: when(c.lastOrderAt) },
          { html: c.marketingConsent ? badge("Consented", "ok") : badge("No consent", "neutral") },
          { html: '<button type="button" class="admin-btn admin-btn--ghost" data-history="' + c.userId + '">History</button>' }
        ];
      });
      setBox("auList", "content", table([{ label: "Customer" }, { label: "Email" }, { label: "Orders", num: true },
        { label: "Lifetime value", num: true }, { label: "Last order" }, { label: "Marketing" }, { label: "" }], rows) +
        '<p class="rp-note">Showing ' + rows.length + " of " + whole(r.data.total) + ".</p>");
    });
  }

  function loadHistory(userId) {
    $("auHistPanel").hidden = false;
    loading("auHistory");
    $("auHistPanel").scrollIntoView({ behavior: "smooth", block: "start" });
    return A.request("/automation/customers/" + encodeURIComponent(userId) + "/history").then(function (r) {
      if (!r.ok) return failed("auHistory", r);
      var h = r.data;
      var head = '<p class="rp-note"><strong>' + esc(h.customer.name) + "</strong> · " + esc(h.customer.email) +
        " · Paid orders " + whole(h.paidOrders) + " · Lifetime value " + esc(gbp(h.lifetimeValue)) + "</p>";
      if (!h.orders.length) return setBox("auHistory", "empty", head + '<p class="rp-state">No orders yet.</p>');
      var rows = h.orders.map(function (o) {
        var items = o.items.map(function (i) { return i.quantity + " × " + i.name + (i.size ? " (" + i.size + ")" : ""); }).join("; ");
        return [
          { text: o.orderNumber }, { text: when(o.placedAt) }, { text: o.status + " / " + o.paymentStatus },
          { text: items || "—" }, { text: gbp(o.total), num: true }
        ];
      });
      setBox("auHistory", "content", head + table([{ label: "Order" }, { label: "Placed" }, { label: "Status" },
        { label: "Items" }, { label: "Total", num: true }], rows));
    });
  }

  // ---------- wiring ----------
  function setDefaultRange() {
    var now = Date.now();
    $("auTo").value = new Date(now).toISOString().slice(0, 10);
    $("auFrom").value = new Date(now - 89 * 86400000).toISOString().slice(0, 10);
  }

  A.requireAdmin("automation").then(function () {
    setDefaultRange();
    loadRules();
    loadAlerts();
    loadRuns();
    loadCustomerSummary();
    loadSegments();

    $("auRun").addEventListener("click", runAll);
    $("auRetry").addEventListener("click", retryFailed);
    $("auAlertStatus").addEventListener("change", loadAlerts);
    $("auRunStatus").addEventListener("change", loadRuns);
    $("auCustForm").addEventListener("submit", function (e) { e.preventDefault(); loadCustomerSummary(); });
    $("auConsentOnly").addEventListener("change", loadSegmentList);

    // One delegated handler for every row button, so re-rendered tables keep working.
    document.addEventListener("click", function (e) {
      var t = e.target.closest ? e.target.closest("button") : null;
      if (!t) return;
      if (t.hasAttribute("data-rule-toggle")) {
        var on = t.getAttribute("aria-pressed") !== "true";
        return saveRule(t.getAttribute("data-rule-toggle"), { enabled: on });
      }
      if (t.hasAttribute("data-rule-save")) {
        var key = t.getAttribute("data-rule-save");
        var value = Number($("thr-" + key).value);
        if (!Number.isInteger(value)) return A.flash("Enter a whole number.", "error");
        return saveRule(key, { threshold: value });
      }
      if (t.hasAttribute("data-alert-ack")) return acknowledge(t.getAttribute("data-alert-ack"));
      if (t.hasAttribute("data-segment")) {
        state.segment = t.getAttribute("data-segment");
        return loadSegmentList();
      }
      if (t.hasAttribute("data-history")) return loadHistory(t.getAttribute("data-history"));
    });
  });
})();