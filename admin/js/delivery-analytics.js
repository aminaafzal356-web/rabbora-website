/*!
 * Rabbora Living — admin: delivery analytics (admin/delivery-analytics.html)
 * Uses ONE admin endpoint (backend/routes/admin.js, behind requireAdmin):
 *   GET /api/admin/delivery-analytics?from=YYYY-MM-DD&to=YYYY-MM-DD
 * The numbers come straight from the database. A rate with nothing to divide
 * is shown as "No data", never as 0%. Every value is escaped before it is shown.
 */
(function () {
  "use strict";

  var A = window.RabboraAdmin;
  if (!A) return;

  var els = {
    form: document.getElementById("daForm"),
    from: document.getElementById("daFrom"),
    to: document.getElementById("daTo"),
    reset: document.getElementById("daReset"),
    error: document.getElementById("daError"),
    range: document.getElementById("daRange"),
    totals: document.getElementById("daTotals"),
    rates: document.getElementById("daRates"),
    courier: document.getElementById("daCourier"),
    issues: document.getElementById("daIssues"),
    returns: document.getElementById("daReturns"),
    reschedules: document.getElementById("daReschedules"),
    defs: document.getElementById("daDefs")
  };

  var ISSUE_LABEL = { damaged: "Damaged item", missing_item: "Missing item", wrong_item: "Wrong item", late: "Late delivery", delivery_driver: "Delivery driver", other: "Something else" };
  var ISSUE_STATUS = { open: "Open", in_review: "Being reviewed", resolved: "Resolved", closed: "Closed" };
  var RETURN_TYPE = { return: "Returns for refund", replacement: "Replacements" };
  var RETURN_STATUS = { requested: "Requested", approved: "Approved", rejected: "Rejected", item_received: "Item received", refund_recorded: "Refund recorded", replacement_sent: "Replacement sent", closed: "Closed" };
  var RESCHEDULE_STATUS = { requested: "Waiting", approved: "Approved", declined: "Declined", cancelled: "Cancelled by customer" };
  var TOTAL_LABELS = [
    ["parcels", "Parcels"], ["delivered", "Delivered"], ["onTime", "On time"], ["late", "Late"],
    ["deliveredNoEstimate", "Delivered, no estimate"], ["returned", "Returned"], ["cancelled", "Cancelled"], ["open", "Still in progress"]
  ];

  function esc(v) { return A.escapeHtml(v); }
  function num(v) { return Number(v || 0).toLocaleString("en-GB"); }
  function pct(v) { return v === null || v === undefined ? "No data" : v.toFixed(1) + "%"; }
  function dateOf(ymd) {
    var d = new Date(ymd + "T12:00:00");
    return isNaN(d.getTime()) ? ymd : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  }
  function countList(map, labels) {
    var keys = Object.keys(map || {});
    if (!keys.length) return '<p class="dr-muted">None in this period.</p>';
    return '<ul class="dr-bars">' + keys.map(function (k) {
      return "<li><span>" + esc(labels[k] || k) + "</span><strong>" + num(map[k]) + "</strong></li>";
    }).join("") + "</ul>";
  }

  function tableRows(report) {
    var rows = report.byCourier || [];
    if (!rows.length) return '<p class="dr-muted">No parcels were placed in this period.</p>';
    return '<table class="dr-table"><thead><tr><th scope="col">Courier</th><th scope="col">Parcels</th><th scope="col">Delivered</th>' +
      '<th scope="col">On time</th><th scope="col">Late</th><th scope="col">On-time rate</th><th scope="col">Success rate</th></tr></thead><tbody>' +
      rows.map(function (r) {
        return "<tr><td>" + esc(r.courierCode) + "</td><td>" + num(r.parcels) + "</td><td>" + num(r.delivered) + "</td><td>" + num(r.onTime) +
          "</td><td>" + num(r.late) + "</td><td>" + pct(r.onTimeRate) + "</td><td>" + pct(r.successRate) + "</td></tr>";
      }).join("") + "</tbody></table>";
  }

  function render(report) {
    var t = report.totals;
    els.range.textContent = "Orders placed from " + dateOf(report.range.from) + " to " + dateOf(report.range.to) + ".";
    els.totals.innerHTML = TOTAL_LABELS.map(function (pair) {
      return '<div class="dr-kpi"><p class="dr-kpi__label">' + esc(pair[1]) + '</p><p class="dr-kpi__value">' + num(t[pair[0]]) + "</p></div>";
    }).join("") + '<div class="dr-kpi"><p class="dr-kpi__label">Average days to deliver</p><p class="dr-kpi__value">' +
      (t.averageDaysToDeliver === null ? "No data" : esc(String(t.averageDaysToDeliver))) + "</p></div>";
    els.rates.innerHTML =
      '<div class="dr-kpi"><p class="dr-kpi__label">Success rate</p><p class="dr-kpi__value">' + pct(report.rates.successRate) + "</p></div>" +
      '<div class="dr-kpi"><p class="dr-kpi__label">On-time rate</p><p class="dr-kpi__value">' + pct(report.rates.onTimeRate) + "</p></div>";
    els.courier.innerHTML = tableRows(report);
    els.issues.innerHTML = '<p class="dr-kpi__label">Total: ' + num(report.issues.total) + "</p>" +
      "<h3 class=\"dr-subhead\">By reason</h3>" + countList(report.issues.byCategory, ISSUE_LABEL) +
      "<h3 class=\"dr-subhead\">By status</h3>" + countList(report.issues.byStatus, ISSUE_STATUS);
    var returnTypes = report.returns || {};
    var keys = Object.keys(returnTypes);
    els.returns.innerHTML = keys.length
      ? keys.map(function (type) {
          return "<h3 class=\"dr-subhead\">" + esc(RETURN_TYPE[type] || type) + " · " + num(returnTypes[type].total) + "</h3>" +
            countList(returnTypes[type].byStatus, RETURN_STATUS);
        }).join("")
      : '<p class="dr-muted">None in this period.</p>';
    els.reschedules.innerHTML = countList(report.reschedules, RESCHEDULE_STATUS);
    var d = report.definitions;
    els.defs.innerHTML = [
      ["Which orders are counted", d.rangeBasis],
      ["Success rate", d.successRate],
      ["On-time rate", d.onTimeRate],
      ["Average days to deliver", d.averageDaysToDeliver],
      ["Late", "Delivered after the estimated date."],
      ["Delivered, no estimate", "Delivered, but no estimated date was set, so it is not counted as on time or late."]
    ].map(function (pair) {
      return "<div><dt>" + esc(pair[0]) + "</dt><dd>" + esc(pair[1]) + "</dd></div>";
    }).join("");
  }

  function load(query) {
    els.error.hidden = true;
    els.range.textContent = "Loading…";
    var qs = query ? "?" + query : "";
    A.request("/admin/delivery-analytics" + qs).then(function (result) {
      if (!(result.ok && result.data && result.data.totals)) {
        els.range.textContent = "";
        els.error.textContent = A.errorMessage(result, "The figures could not be loaded.");
        els.error.hidden = false;
        return;
      }
      render(result.data);
    });
  }

  els.form.addEventListener("submit", function (event) {
    event.preventDefault();
    var params = [];
    if (els.from.value) params.push("from=" + encodeURIComponent(els.from.value));
    if (els.to.value) params.push("to=" + encodeURIComponent(els.to.value));
    load(params.join("&"));
  });

  els.reset.addEventListener("click", function () {
    els.from.value = "";
    els.to.value = "";
    load("");
  });

  A.requireAdmin("delivery-analytics").then(function () { load(""); });
})();