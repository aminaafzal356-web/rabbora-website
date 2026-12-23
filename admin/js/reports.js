/*!
 * Rabbora Living — admin sales, profit and inventory reports (admin/reports.html)
 *   GET /api/reports/summary | trend | products | best-sellers | categories
 *                             | payments | delivery | inventory-valuation | supplier-costs
 *   GET /api/reports/export?type=…  (CSV download)
 *   GET /api/reports/methodology
 *   GET /api/categories             (category filter)
 * Charts are plain inline SVG: no external script is loaded.
 */
(function () {
  "use strict";

  var A = window.RabboraAdmin;
  if (!A) return;

  var MAX_ROWS = 100;
  var LABELS = { day: "Day", week: "Week", month: "Month", year: "Year" };
  var state = { sort: "revenue" };

  function $(id) { return document.getElementById(id); }
  function esc(v) { return A.escapeHtml(v == null ? "" : String(v)); }
  function gbp(n) {
    if (n === null || n === undefined) return "—";
    var v = Number(n);
    return (v < 0 ? "−" : "") + "£" + Math.abs(v).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  }
  function pct(n) { return n === null || n === undefined ? "—" : Number(n).toFixed(1) + "%"; }
  function whole(n) { return n === null || n === undefined ? "—" : Number(n).toLocaleString("en-GB"); }
  function iso(ms) { return new Date(ms).toISOString().slice(0, 10); }

  function query(params) {
    var parts = [];
    Object.keys(params).forEach(function (k) {
      if (params[k] !== "" && params[k] !== null && params[k] !== undefined) {
        parts.push(encodeURIComponent(k) + "=" + encodeURIComponent(params[k]));
      }
    });
    return parts.length ? "?" + parts.join("&") : "";
  }

  // ---------- section states: loading, empty, error, content ----------
  function setBox(id, status, html) {
    var box = $(id);
    box.setAttribute("data-state", status);
    box.innerHTML = html;
  }
  function loading(id) { setBox(id, "loading", '<p class="rp-state">Loading…</p>'); }
  function failed(id, r) {
    setBox(id, "error", '<p class="rp-state rp-state--error" role="alert">' +
      esc(A.errorMessage(r, "This could not be loaded. Try again.")) + "</p>");
  }
  function empty(id, message) { setBox(id, "empty", '<p class="rp-state">' + esc(message) + "</p>"); }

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

  function badge(text, tone) { return '<span class="rp-badge rp-badge--' + tone + '">' + esc(text) + "</span>"; }
  function costStatus(p) {
    if (p.costComplete) return badge("Complete", "ok");
    return badge(whole(p.incompleteCostLines) + " line(s) with no recorded cost", "warn");
  }

  // ---------- SVG bar chart: revenue by period ----------
  function barChart(points) {
    var W = 640, H = 200, P = 30;
    var max = Math.max.apply(null, [1].concat(points.map(function (p) { return p.revenue; })));
    var slot = (W - P * 2) / points.length;
    var bars = points.map(function (p, i) {
      var h = (p.revenue / max) * (H - P * 2);
      var x = P + i * slot + slot * 0.15;
      var y = H - P - h;
      return '<rect class="rp-bar" x="' + x.toFixed(1) + '" y="' + y.toFixed(1) + '" width="' + (slot * 0.7).toFixed(1) +
        '" height="' + h.toFixed(1) + '"><title>' + esc(p.periodStart) + ": " + esc(gbp(p.revenue)) + "</title></rect>";
    }).join("");
    var first = points[0].periodStart, last = points[points.length - 1].periodStart;
    return '<figure class="rp-chart"><svg viewBox="0 0 ' + W + " " + H + '" role="img" aria-label="Revenue by ' +
      esc(LABELS[$("rpPeriod").value].toLowerCase()) + ', highest ' + esc(gbp(max)) + '">' +
      '<line class="rp-axis" x1="' + P + '" y1="' + (H - P) + '" x2="' + (W - P) + '" y2="' + (H - P) + '"/>' +
      '<text class="rp-axis-label" x="' + P + '" y="' + (H - 8) + '">' + esc(first) + "</text>" +
      '<text class="rp-axis-label" x="' + (W - P) + '" y="' + (H - 8) + '" text-anchor="end">' + esc(last) + "</text>" +
      '<text class="rp-axis-label" x="' + (P - 4) + '" y="' + (P + 4) + '" text-anchor="end">' + esc(gbp(max)) + "</text>" +
      bars + "</svg><figcaption>Revenue per " + esc(LABELS[$("rpPeriod").value].toLowerCase()) + " (completed sales only).</figcaption></figure>";
  }

  // ---------- renderers ----------
  function renderSummary(s, products) {
    var sales = s.sales;
    var t = products.totals;
    var kpi = function (label, value, note) {
      return '<div class="rp-kpi"><p class="rp-kpi__label">' + esc(label) + '</p><p class="rp-kpi__value">' + value +
        "</p>" + (note ? '<p class="rp-kpi__note">' + esc(note) + "</p>" : "") + "</div>";
    };
    var html = [
      kpi("Revenue", esc(gbp(sales.revenue)), "Completed sales, incl. VAT"),
      kpi("Completed orders", whole(sales.orders), "Paid, not cancelled or refunded"),
      kpi("Average order value", esc(gbp(sales.averageOrderValue)), sales.orders ? "Revenue ÷ completed orders" : "No completed orders"),
      kpi("Units sold", whole(sales.unitsSold)),
      kpi("Products revenue", esc(gbp(sales.products)), "Before shipping and discounts"),
      kpi("Shipping", esc(gbp(sales.shipping))),
      kpi("Discounts", esc(gbp(sales.discounts))),
      kpi("Refunded", esc(gbp(s.refunded.value)), whole(s.refunded.orders) + " order(s), not in revenue"),
      kpi("Cancelled", esc(gbp(s.cancelled.value)), whole(s.cancelled.orders) + " order(s), not in revenue"),
      kpi("Awaiting payment", esc(gbp(s.awaitingPayment.value)), whole(s.awaitingPayment.orders) + " order(s), not in revenue"),
      kpi("Gross profit", t.grossProfit === null ? "—" : esc(gbp(t.grossProfit)),
        t.costComplete ? "Gross margin " + pct(t.grossMarginPct) : "Only lines with a recorded cost (" + whole(t.incompleteCostLines) + " without)"),
      kpi("Net profit", "Not available", s.netProfit.reason)
    ].join("");
    setBox("rpSummary", "content", '<div class="rp-kpi-grid">' + html + "</div>");
  }

  function renderTrend(data) {
    if (!data.points.length) return empty("rpTrend", "No orders in this range.");
    var rows = data.points.map(function (p) {
      return [p.periodStart, { text: whole(p.orders), num: true }, { text: gbp(p.revenue), num: true },
        { text: p.grossProfit === null ? "—" : gbp(p.grossProfit), num: true },
        { text: whole(p.refundedOrders), num: true }, { text: whole(p.cancelledOrders), num: true }];
    });
    setBox("rpTrend", "content", barChart(data.points) + table([
      { label: "Period starting" }, { label: "Completed orders", num: true }, { label: "Revenue", num: true },
      { label: "Gross profit*", num: true }, { label: "Refunded", num: true }, { label: "Cancelled", num: true }
    ], rows) + '<p class="rp-note">* Gross profit counts only lines with a recorded cost.</p>');
  }

  function renderProducts(data) {
    if (!data.products.length) return empty("rpProducts", "No completed sales for these filters.");
    var rows = data.products.map(function (p) {
      return [
        { text: p.name }, { text: p.category }, { text: whole(p.units), num: true },
        { text: gbp(p.revenue), num: true }, { text: p.cost === null ? "—" : gbp(p.cost), num: true },
        { text: p.grossProfit === null ? "—" : gbp(p.grossProfit), num: true },
        { text: pct(p.grossMarginPct), num: true }, { html: costStatus(p) }
      ];
    });
    setBox("rpProducts", "content", table([
      { label: "Product" }, { label: "Category" }, { label: "Units", num: true }, { label: "Revenue", num: true },
      { label: "Recorded cost", num: true }, { label: "Gross profit", num: true }, { label: "Margin", num: true },
      { label: "Cost data" }
    ], rows) + '<p class="rp-note">Costs are the unit costs recorded when stock was received. Nothing is estimated.</p>');
  }

  function renderBest(data) {
    if (!data.products.length) return empty("rpBest", "No sales yet in this range.");
    var rows = data.products.map(function (p, i) {
      return [{ text: String(i + 1) }, { text: p.name }, { text: whole(p.units), num: true }, { text: gbp(p.revenue), num: true }];
    });
    setBox("rpBest", "content", table([
      { label: "#" }, { label: "Product" }, { label: "Units", num: true }, { label: "Revenue", num: true }
    ], rows));
  }

  function renderCategories(data) {
    if (!data.categories.length) return empty("rpCategories", "No completed sales in this range.");
    var rows = data.categories.map(function (c) {
      return [{ text: c.category }, { text: whole(c.units), num: true }, { text: gbp(c.revenue), num: true },
        { text: c.grossProfit === null ? "—" : gbp(c.grossProfit), num: true }, { text: pct(c.grossMarginPct), num: true }];
    });
    setBox("rpCategories", "content", table([
      { label: "Category" }, { label: "Units", num: true }, { label: "Revenue", num: true },
      { label: "Gross profit", num: true }, { label: "Margin", num: true }
    ], rows));
  }

  function renderPayments(data) {
    if (!data.methods.length) return empty("rpPayments", "No completed sales in this range.");
    var rows = data.methods.map(function (m) {
      return [{ text: m.label }, { text: whole(m.orders), num: true }, { text: gbp(m.revenue), num: true }];
    });
    setBox("rpPayments", "content", table([
      { label: "Method" }, { label: "Orders", num: true }, { label: "Revenue", num: true }
    ], rows) + '<p class="rp-note">Orders paid without a Stripe payment record are counted separately, not guessed.</p>');
  }

  function renderDelivery(data) {
    var d = data.delivery;
    if (!d.shipments) return empty("rpDelivery", "No shipments for completed orders in this range.");
    var row = function (label, value) { return "<tr><th scope=\"row\">" + esc(label) + '</th><td class="rp-num">' + value + "</td></tr>"; };
    setBox("rpDelivery", "content", '<div class="admin-table-wrap"><table class="admin-table rp-table"><tbody>' +
      row("Parcels", whole(d.shipments)) +
      row("Delivered", whole(d.delivered)) +
      row("Still open", whole(d.open)) +
      row("Returned", whole(d.returned)) +
      row("On time (vs estimate)", d.onTimeRatePct === null ? "—" : pct(d.onTimeRatePct) + " of " + whole(d.onTimeBasis)) +
      row("Average hours, dispatch to delivery", d.averageHoursDispatchToDelivery === null ? "—" : Number(d.averageHoursDispatchToDelivery).toFixed(1)) +
      "</tbody></table></div>");
  }

  function renderInventory(data) {
    var summary = '<div class="rp-kpi-grid">' +
      '<div class="rp-kpi"><p class="rp-kpi__label">Tracked items</p><p class="rp-kpi__value">' + whole(data.trackedItems) + "</p></div>" +
      '<div class="rp-kpi"><p class="rp-kpi__label">Units in stock</p><p class="rp-kpi__value">' + whole(data.unitsInStock) + "</p></div>" +
      '<div class="rp-kpi"><p class="rp-kpi__label">Valued at recorded cost</p><p class="rp-kpi__value">' + esc(gbp(data.valuedAtCost)) + "</p></div>" +
      '<div class="rp-kpi"><p class="rp-kpi__label">Stock with no recorded cost</p><p class="rp-kpi__value">' + whole(data.itemsWithStockNoCost) + " item(s)</p></div>" +
      "</div>";
    if (!data.items.length) return setBox("rpInventory", "empty", summary + '<p class="rp-state">No active stock items.</p>');
    var shown = data.items.slice(0, MAX_ROWS);
    var rows = shown.map(function (i) {
      return [{ text: i.name + (i.variant ? " · " + i.variant : "") }, { text: i.sku || "—" }, { text: whole(i.stock), num: true },
        { text: i.unitCost === null ? "—" : gbp(i.unitCost), num: true },
        { text: i.value === null ? "No recorded cost" : gbp(i.value), num: true }];
    });
    var note = data.items.length > MAX_ROWS
      ? '<p class="rp-note">Showing the first ' + MAX_ROWS + " of " + whole(data.items.length) + " items. Download the CSV for all of them.</p>" : "";
    setBox("rpInventory", "content", summary + table([
      { label: "Product" }, { label: "SKU" }, { label: "Stock", num: true }, { label: "Unit cost", num: true }, { label: "Value", num: true }
    ], rows) + note);
  }

  function renderSuppliers(data) {
    if (!data.suppliers.length) return empty("rpSuppliers", "No goods received in this range.");
    var rows = data.suppliers.map(function (s) {
      return [{ text: s.supplier }, { text: whole(s.deliveries), num: true }, { text: whole(s.unitsReceived), num: true }, { text: gbp(s.cost), num: true }];
    });
    setBox("rpSuppliers", "content", table([
      { label: "Supplier" }, { label: "Deliveries", num: true }, { label: "Units received", num: true }, { label: "Cost received", num: true }
    ], rows));
  }

  function renderMethodology(list) {
    $("rpMethodology").innerHTML = list.map(function (m) { return "<li>" + esc(m) + "</li>"; }).join("");
  }

  // ---------- loading ----------
  function currentRange() {
    var from = $("rpFrom").value, to = $("rpTo").value;
    if (!from || !to) { A.flash("Choose both dates.", "error"); return null; }
    if (from > to) { A.flash("The end date must be on or after the start date.", "error"); return null; }
    return { from: from, to: to };
  }

  function guard(id, r, render) {
    if (!r.ok) return failed(id, r);
    try { render(r.data); } catch (e) { failed(id, { data: null, status: 0 }); }
  }

  function loadProducts(range) {
    loading("rpProducts");
    return A.request("/reports/products" + query({ from: range.from, to: range.to, sort: state.sort,
      categoryId: $("rpCategory").value, limit: 50 })).then(function (r) {
      guard("rpProducts", r, function (data) {
        renderProducts(data);
      });
      return r;
    });
  }

  function loadAll() {
    var range = currentRange();
    if (!range) return;
    var common = query({ from: range.from, to: range.to });
    var categoryId = $("rpCategory").value;
    ["rpSummary", "rpTrend", "rpBest", "rpCategories", "rpPayments", "rpDelivery", "rpSuppliers"].forEach(loading);

    var summaryP = A.request("/reports/summary" + common);
    var productsP = A.request("/reports/products" + query({ from: range.from, to: range.to, sort: state.sort, categoryId: categoryId, limit: 50 }));
    var trendP = A.request("/reports/trend" + query({ from: range.from, to: range.to, period: $("rpPeriod").value }));
    var bestP = A.request("/reports/best-sellers" + common);
    var catsP = A.request("/reports/categories" + common);
    var payP = A.request("/reports/payments" + common);
    var delP = A.request("/reports/delivery" + common);
    var supP = A.request("/reports/supplier-costs" + common);

    Promise.all([summaryP, productsP]).then(function (both) {
      var s = both[0], p = both[1];
      if (!s.ok || !p.ok) {
        failed("rpSummary", s.ok ? p : s);
      } else {
        try { renderSummary(s.data, p.data); } catch (e) { failed("rpSummary", { data: null, status: 0 }); }
      }
      guard("rpProducts", p, renderProducts);
    });
    trendP.then(function (r) { guard("rpTrend", r, renderTrend); });
    bestP.then(function (r) { guard("rpBest", r, renderBest); });
    catsP.then(function (r) { guard("rpCategories", r, renderCategories); });
    payP.then(function (r) { guard("rpPayments", r, renderPayments); });
    delP.then(function (r) { guard("rpDelivery", r, renderDelivery); });
    supP.then(function (r) { guard("rpSuppliers", r, renderSuppliers); });
    // The product table reloads on its own sort change; it has its own state.
  }

  function loadValuation() {
    loading("rpInventory");
    return A.request("/reports/inventory-valuation").then(function (r) { guard("rpInventory", r, renderInventory); });
  }

  function loadCategories() {
    return A.request("/categories").then(function (r) {
      if (!r.ok || !r.data || !Array.isArray(r.data.categories)) return;
      var select = $("rpCategory");
      r.data.categories.forEach(function (c) {
        var o = document.createElement("option");
        o.value = String(c.id);
        o.textContent = c.name;
        select.appendChild(o);
      });
    });
  }

  function loadMethodology() {
    return A.request("/reports/methodology").then(function (r) {
      if (r.ok && r.data && Array.isArray(r.data.methodology)) renderMethodology(r.data.methodology);
      else $("rpMethodology").innerHTML = "<li>The methodology could not be loaded.</li>";
    });
  }

  // ---------- CSV export (cookie session, same origin rules as the other calls) ----------
  function exportCsv() {
    var range = currentRange();
    if (!range) return;
    var type = $("rpExportType").value;
    var button = $("rpExport");
    var note = $("rpExportNote");
    var url = window.RabboraApi.url("/reports/export" + query({ type: type, from: range.from, to: range.to,
      categoryId: type === "products" ? $("rpCategory").value : "" }));
    button.disabled = true;
    note.textContent = "Preparing the file…";
    fetch(url, { credentials: "include" }).then(function (res) {
      if (!res.ok) throw new Error("status " + res.status);
      return res.blob();
    }).then(function (blob) {
      var a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "rabbora-" + type + "-" + range.from + "-to-" + range.to + ".csv";
      document.body.appendChild(a);
      a.click();
      setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
      note.textContent = "Download started. Uses the date range above.";
    }).catch(function () {
      note.textContent = "The file could not be downloaded. Check the date range and try again.";
    }).then(function () { button.disabled = false; });
  }

  // ---------- start ----------
  function setRange(days) {
    var now = Date.now();
    $("rpTo").value = iso(now);
    $("rpFrom").value = iso(now - (days - 1) * 86400000);
  }

  A.requireAdmin("reports").then(function () {
    setRange(30);
    $("rpFilters").addEventListener("submit", function (e) { e.preventDefault(); loadAll(); });
    $("rpLast30").addEventListener("click", function () { setRange(30); loadAll(); });
    $("rpPeriod").addEventListener("change", loadAll);
    $("rpCategory").addEventListener("change", loadAll);
    $("rpSort").addEventListener("change", function () {
      state.sort = $("rpSort").value;
      var range = currentRange();
      if (range) loadProducts(range);
    });
    $("rpExport").addEventListener("click", exportCsv);
    loadCategories();
    loadMethodology();
    loadValuation();
    loadAll();
  });
})();