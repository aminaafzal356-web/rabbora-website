/*!
 * Rabbora Living — admin suppliers & purchasing (admin/purchasing.html)
 *   GET/POST        /api/purchasing/suppliers, /suppliers/:id, PATCH, PUT /suppliers/:id/products
 *   GET/POST        /api/purchasing/orders, /orders/:id, PATCH, POST submit | confirm | cancel | receipts
 *   GET/POST        /api/purchasing/invoices
 *   GET             /api/purchasing/report
 *   GET             /api/inventory (tracked stock records to order)
 * Money is entered in pounds and sent as pounds; the server stores pence.
 */
(function () {
  "use strict";

  var A = window.RabboraAdmin;
  if (!A) return;

  var STATUS = {
    draft: ["Draft", "neutral"], submitted: ["Submitted", "warn"], confirmed: ["Confirmed", "ok"],
    partially_received: ["Partially received", "warn"], received: ["Received", "ok"], cancelled: ["Cancelled", "off"]
  };

  var state = { tab: "orders", orders: [], suppliers: [], invoices: [], inventory: null, loaded: {} };
  var el = {
    tabs: document.querySelectorAll("[data-pp-tab]"),
    editor: document.getElementById("ppEditor"),
    poSearch: document.getElementById("poSearch"), poStatus: document.getElementById("poStatus"),
    poRows: document.getElementById("poRows"), poCount: document.getElementById("poCount"),
    poNew: document.getElementById("poNew"),
    supSearch: document.getElementById("supSearch"), supActive: document.getElementById("supActive"),
    supRows: document.getElementById("supRows"), supCount: document.getElementById("supCount"),
    supNew: document.getElementById("supNew"),
    invRows: document.getElementById("invRows"), invCount: document.getElementById("invCount"),
    invNew: document.getElementById("invNew"),
    repForm: document.getElementById("repForm"), repFrom: document.getElementById("repFrom"),
    repTo: document.getElementById("repTo"), repRows: document.getElementById("repRows")
  };

  function esc(v) { return A.escapeHtml(v == null ? "" : String(v)); }
  function money(v) { return v == null ? "—" : "£" + Number(v).toFixed(2); }
  function date(v) { return v ? esc(String(v).slice(0, 10)) : "—"; }
  function badge(status) {
    var s = STATUS[status] || [status, "neutral"];
    return '<span class="admin-badge admin-badge--' + s[1] + '">' + esc(s[0]) + "</span>";
  }
  function clientKey() {
    if (window.crypto && window.crypto.randomUUID) return window.crypto.randomUUID();
    return "k-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12);
  }
  function panelTitle(title) {
    return '<div class="admin-panel__head"><h2 class="admin-panel__title">' + esc(title) + "</h2>" +
      '<button type="button" class="admin-btn admin-btn--ghost admin-btn--sm" data-close>Close</button></div>';
  }
  function openEditor(html) {
    el.editor.innerHTML = html;
    el.editor.hidden = false;
    el.editor.scrollIntoView({ block: "start", behavior: "smooth" });
  }
  function closeEditor() { el.editor.hidden = true; el.editor.innerHTML = ""; }
  function loadingIn(target) { target.innerHTML = '<tr><td colspan="9" class="admin-empty">Loading…</td></tr>'; }
  function failedIn(target, result, fallback) {
    target.innerHTML = '<tr><td colspan="9" class="admin-empty">' + esc(A.errorMessage(result, fallback)) + "</td></tr>";
  }
  function whole(v) { return /^\d+$/.test(String(v || "").trim()) ? parseInt(v, 10) : null; }
  function pounds(v) {
    var t = String(v || "").trim();
    if (!/^\d+(\.\d{1,2})?$/.test(t)) return null;
    return parseFloat(t);
  }

  // Tracked stock records, used by every purchase line and supplier price.
  function trackedItems() {
    if (state.inventory) return Promise.resolve(state.inventory);
    return A.request("/inventory").then(function (r) {
      state.inventory = r.ok && r.data && Array.isArray(r.data.items) ? r.data.items.filter(function (i) { return i.isActive; }) : [];
      return state.inventory;
    });
  }
  function itemLabel(i) {
    return i.productName + (i.sizeLabel ? " — " + i.sizeLabel : " (whole product)") + " · " + i.sku;
  }

  // ---------- tabs ----------

  function showTab(name) {
    state.tab = name;
    closeEditor();
    el.tabs.forEach(function (t) {
      var on = t.getAttribute("data-pp-tab") === name;
      t.setAttribute("aria-selected", on ? "true" : "false");
      t.tabIndex = on ? 0 : -1;
    });
    ["orders", "suppliers", "invoices", "report"].forEach(function (n) {
      document.getElementById("ppPanel-" + n).hidden = n !== name;
    });
    if (name === "orders") loadOrders();
    if (name === "suppliers") loadSuppliers();
    if (name === "invoices") loadInvoices();
    if (name === "report") loadReport();
  }

  // ---------- purchase orders list ----------

  function loadOrders() {
    loadingIn(el.poRows);
    var p = new URLSearchParams({ limit: "50" });
    if (el.poStatus.value) p.set("status", el.poStatus.value);
    if (el.poSearch.value.trim()) p.set("search", el.poSearch.value.trim());
    return A.request("/purchasing/orders?" + p.toString()).then(function (r) {
      if (!r.ok) return failedIn(el.poRows, r, "Purchase orders could not be loaded.");
      state.orders = r.data.orders;
      el.poCount.textContent = r.data.total + (r.data.total === 1 ? " purchase order" : " purchase orders");
      el.poRows.innerHTML = state.orders.length ? state.orders.map(function (o, i) {
        return "<tr><td data-label=\"PO\" class=\"admin-mono\">" + esc(o.poNumber) + "</td>" +
          '<td data-label="Supplier">' + esc(o.supplierName) + "</td>" +
          '<td data-label="Status">' + badge(o.status) + "</td>" +
          '<td data-label="Total">' + money(o.total) + "</td>" +
          '<td data-label="Expected">' + date(o.expectedDate) + "</td>" +
          '<td data-label="Created">' + date(o.createdAt) + "</td>" +
          '<td class="admin-row-actions"><button type="button" class="admin-btn admin-btn--ghost admin-btn--sm" data-po="' + o.id + '">Open</button></td></tr>';
      }).join("") : '<tr><td colspan="7" class="admin-empty">No purchase orders match.</td></tr>';
    });
  }

  // ---------- purchase order: create or edit a draft ----------

  function lineRow(index, line, items) {
    var options = '<option value="">Choose a stock record…</option>' + items.map(function (i) {
      return '<option value="' + i.id + '"' + (line && String(line.inventoryId) === String(i.id) ? " selected" : "") + ">" + esc(itemLabel(i)) + "</option>";
    }).join("");
    return '<div class="pp-line" data-line="' + index + '">' +
      '<div class="admin-field"><label class="admin-label">Product</label><select class="admin-input" data-f="item">' + options + "</select></div>" +
      '<div class="admin-field"><label class="admin-label">Quantity</label><input class="admin-input" data-f="qty" inputmode="numeric" value="' + esc(line ? line.qty : "") + '" /></div>' +
      '<div class="admin-field"><label class="admin-label">Unit cost (£)</label><input class="admin-input" data-f="cost" inputmode="decimal" placeholder="Supplier price if blank" value="' + esc(line ? line.cost : "") + '" /></div>' +
      '<button type="button" class="admin-btn admin-btn--ghost admin-btn--sm" data-remove-line="' + index + '">Remove</button></div>';
  }

  function openOrderForm(existing) {
    Promise.all([trackedItems(), A.request("/purchasing/suppliers?active=true&limit=100")]).then(function (res) {
      var items = res[0];
      var sup = res[1];
      if (!sup.ok) return A.flash(A.errorMessage(sup, "Suppliers could not be loaded."), "error");
      var lines = existing ? existing.lines.map(function (l) {
        return { inventoryId: l.inventoryItemId, qty: l.quantityOrdered, cost: l.unitCost };
      }) : [{ inventoryId: "", qty: "", cost: "" }];
      var supOptions = '<option value="">Choose a supplier…</option>' + sup.data.suppliers.map(function (s) {
        return '<option value="' + s.id + '"' + (existing && existing.supplierId === s.id ? " selected" : "") + ">" + esc(s.name) + "</option>";
      }).join("");
      openEditor(
        panelTitle(existing ? "Edit draft " + existing.poNumber : "New purchase order") +
        '<form id="poForm" novalidate>' +
          '<div class="admin-grid">' +
            '<div class="admin-field" data-field="supplierId"><label class="admin-label" for="poSupplier">Supplier</label>' +
              '<select class="admin-input" id="poSupplier" name="supplierId"' + (existing ? " disabled" : "") + ">" + supOptions + "</select>" +
              '<p class="admin-error" role="alert" hidden></p></div>' +
            '<div class="admin-field" data-field="expectedDate"><label class="admin-label" for="poExpected">Expected date</label>' +
              '<input class="admin-input" id="poExpected" name="expectedDate" type="date" value="' + esc(existing ? (existing.expectedDate || "").slice(0, 10) : "") + '" />' +
              '<p class="admin-error" role="alert" hidden></p></div>' +
            '<div class="admin-field" data-field="supplierReference"><label class="admin-label" for="poRef">Supplier reference (optional)</label>' +
              '<input class="admin-input" id="poRef" name="supplierReference" maxlength="80" value="' + esc(existing ? existing.supplierReference || "" : "") + '" />' +
              '<p class="admin-error" role="alert" hidden></p></div>' +
          "</div>" +
          '<div class="admin-field" data-field="notes"><label class="admin-label" for="poNotes">Notes (optional)</label>' +
            '<textarea class="admin-input" id="poNotes" name="notes" rows="2" maxlength="2000">' + esc(existing ? existing.notes || "" : "") + "</textarea>" +
            '<p class="admin-error" role="alert" hidden></p></div>' +
          '<h3 class="pp-subhead">Products</h3>' +
          '<p class="admin-hint">Only products with stock tracking on can be ordered. Leave the unit cost blank to use the supplier\'s recorded price. A price is never guessed.</p>' +
          '<div id="poLines"></div>' +
          '<div class="admin-actions"><button type="button" class="admin-btn admin-btn--ghost admin-btn--sm" id="poAddLine">Add product</button></div>' +
          '<p class="admin-error" id="poLinesError" role="alert" hidden></p>' +
          '<div class="admin-actions"><button type="submit" class="admin-btn admin-btn--primary">' + (existing ? "Save draft" : "Create draft") + "</button>" +
            '<button type="button" class="admin-btn admin-btn--ghost" data-close>Cancel</button></div>' +
        "</form>"
      );
      var draft = lines;
      function drawLines() {
        document.getElementById("poLines").innerHTML = draft.map(function (l, i) { return lineRow(i, l, items); }).join("");
      }
      function readLines() {
        return Array.prototype.map.call(document.querySelectorAll("#poLines .pp-line"), function (row) {
          return {
            inventoryId: row.querySelector('[data-f="item"]').value,
            qty: row.querySelector('[data-f="qty"]').value.trim(),
            cost: row.querySelector('[data-f="cost"]').value.trim()
          };
        });
      }
      drawLines();
      document.getElementById("poAddLine").addEventListener("click", function () { draft = readLines(); draft.push({ inventoryId: "", qty: "", cost: "" }); drawLines(); });
      el.editor.addEventListener("click", function (ev) {
        var rm = ev.target.closest("[data-remove-line]");
        if (!rm) return;
        draft = readLines();
        draft.splice(Number(rm.getAttribute("data-remove-line")), 1);
        if (!draft.length) draft.push({ inventoryId: "", qty: "", cost: "" });
        drawLines();
      });

      document.getElementById("poForm").addEventListener("submit", function (ev) {
        ev.preventDefault();
        var form = ev.currentTarget;
        var errors = {};
        var rows = readLines();
        var outLines = [];
        rows.forEach(function (r) {
          if (!r.inventoryId && !r.qty && !r.cost) return;
          var q = whole(r.qty);
          if (!r.inventoryId) errors.lines = "Choose a product on every line.";
          else if (q === null || q < 1 || q > 100000) errors.lines = "Enter a whole quantity of 1 or more on every line.";
          var line = { inventoryItemId: parseInt(r.inventoryId, 10), quantity: q };
          if (r.cost) {
            var c = pounds(r.cost);
            if (c === null) errors.lines = "Unit costs must be an amount in pounds, e.g. 12.50.";
            else line.unitCost = c;
          }
          outLines.push(line);
        });
        if (!outLines.length) errors.lines = "Add at least one product.";
        var body = {
          expectedDate: form.elements.expectedDate.value || null,
          supplierReference: form.elements.supplierReference.value.trim() || null,
          notes: form.elements.notes.value.trim() || null
        };
        if (!existing) {
          body.supplierId = parseInt(form.elements.supplierId.value, 10) || null;
          if (!body.supplierId) errors.supplierId = "Choose a supplier.";
        }
        var linesError = document.getElementById("poLinesError");
        linesError.hidden = !errors.lines;
        linesError.textContent = errors.lines || "";
        var fieldErrs = Object.assign({}, errors);
        delete fieldErrs.lines;
        if (!A.showErrors(form, fieldErrs) || errors.lines) return;
        body.lines = outLines;
        var submit = form.querySelector('[type="submit"]');
        submit.disabled = true;
        var req = existing
          ? A.request("/purchasing/orders/" + existing.id, { method: "PATCH", body: body })
          : A.request("/purchasing/orders", { method: "POST", body: body });
        req.then(function (r) {
          submit.disabled = false;
          if (r.ok && r.data && r.data.order) {
            A.flash("Saved " + r.data.order.poNumber + " as a draft.", "success");
            return openOrder(r.data.order.id).then(loadOrders);
          }
          A.showErrors(form, A.fieldErrors(r));
          A.flash(A.errorMessage(r, "The purchase order could not be saved."), "error");
        });
      });
    });
  }

  // ---------- purchase order: detail and actions ----------

  function openOrder(id) {
    return A.request("/purchasing/orders/" + id).then(function (r) {
      if (!r.ok) return A.flash(A.errorMessage(r, "The purchase order could not be loaded."), "error");
      renderOrder(r.data.order);
    });
  }

  function renderOrder(o) {
    var canEdit = o.status === "draft";
    var canSubmit = o.status === "draft" && o.lines.length > 0;
    var canConfirm = o.status === "submitted";
    var canReceive = o.status === "confirmed" || o.status === "partially_received";
    var canCancel = ["draft", "submitted", "confirmed"].indexOf(o.status) !== -1 && !o.lines.some(function (l) { return l.quantityReceived > 0; });
    var lines = o.lines.map(function (l) {
      return "<tr><td data-label=\"Product\">" + esc(l.productName) + (l.sizeLabel ? " — " + esc(l.sizeLabel) : "") +
        (l.supplierSku ? '<br><small class="admin-muted admin-mono">' + esc(l.supplierSku) + "</small>" : "") + "</td>" +
        '<td data-label="Ordered">' + l.quantityOrdered + "</td>" +
        '<td data-label="Received">' + l.quantityReceived + "</td>" +
        '<td data-label="Due">' + l.quantityOutstanding + "</td>" +
        '<td data-label="Unit cost">' + money(l.unitCost) + "</td>" +
        '<td data-label="Line total">' + money(l.lineTotal) + "</td></tr>";
    }).join("");
    var receipts = o.receipts.length ? o.receipts.map(function (rc) {
      return "<li>" + date(rc.receivedAt) + (rc.deliveryReference ? " · delivery " + esc(rc.deliveryReference) : "") +
        (rc.note ? " · " + esc(rc.note) : "") + " — " + rc.lines.reduce(function (n, x) { return n + x.quantity; }, 0) + " units</li>";
    }).join("") : '<li class="admin-muted">No deliveries recorded yet.</li>';
    var invoices = o.invoices.length ? o.invoices.map(function (i) {
      return "<li>" + esc(i.invoiceNumber) + " · " + date(i.invoiceDate) + " · " + money(i.amount) + "</li>";
    }).join("") : '<li class="admin-muted">No invoices recorded.</li>';
    var receiveRows = o.lines.filter(function (l) { return l.quantityOutstanding > 0; }).map(function (l) {
      return '<div class="admin-field"><label class="admin-label" for="rq_' + l.id + '">' + esc(l.productName) +
        (l.sizeLabel ? " — " + esc(l.sizeLabel) : "") + " (due " + l.quantityOutstanding + ")</label>" +
        '<input class="admin-input" id="rq_' + l.id + '" data-line-id="' + l.id + '" data-max="' + l.quantityOutstanding +
        '" inputmode="numeric" placeholder="0" /><p class="admin-error" role="alert" hidden></p></div>';
    }).join("");

    openEditor(
      panelTitle(o.poNumber + " · " + (o.supplierName || "")) +
      '<div class="pp-summary"><div>' + badge(o.status) + "</div>" +
        "<div><span class=\"admin-muted\">Total</span> <strong>" + money(o.total) + "</strong></div>" +
        "<div><span class=\"admin-muted\">Expected</span> " + date(o.expectedDate) + "</div>" +
        "<div><span class=\"admin-muted\">Supplier ref.</span> " + esc(o.supplierReference || "—") + "</div></div>" +
      (o.notes ? '<p class="admin-hint">' + esc(o.notes) + "</p>" : "") +
      '<div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Product</th><th>Ordered</th><th>Received</th><th>Due</th><th>Unit cost</th><th>Line total</th></tr></thead><tbody>' + lines + "</tbody></table></div>" +
      '<div class="pp-two"><div><h3 class="pp-subhead">Deliveries</h3><ul class="pp-list">' + receipts + "</ul></div>" +
      '<div><h3 class="pp-subhead">Invoices</h3><ul class="pp-list">' + invoices + "</ul></div></div>" +
      '<div class="admin-actions">' +
        (canEdit ? '<button type="button" class="admin-btn admin-btn--ghost" data-act="edit">Edit draft</button>' : "") +
        (canSubmit ? '<button type="button" class="admin-btn admin-btn--primary" data-act="submit">Submit to supplier</button>' : "") +
        (canConfirm ? '<button type="button" class="admin-btn admin-btn--primary" data-act="confirm">Mark as confirmed</button>' : "") +
        (canReceive ? '<button type="button" class="admin-btn admin-btn--primary" data-act="receive">Record a delivery</button>' : "") +
        (canCancel ? '<button type="button" class="admin-btn admin-btn--danger-ghost" data-act="cancel">Cancel order</button>' : "") +
      "</div>" +
      '<div id="poActionArea"></div>'
    );

    el.editor.onclick = function (ev) {
      var b = ev.target.closest("[data-act]");
      if (!b) return;
      var act = b.getAttribute("data-act");
      var area = document.getElementById("poActionArea");
      if (act === "edit") return openOrderForm(o);
      if (act === "submit") return confirmThen("Submit this order to the supplier? Lines can no longer be changed.", function () {
        return A.request("/purchasing/orders/" + o.id + "/submit", { method: "POST" }).then(afterAction("Order submitted."));
      });
      if (act === "cancel") return confirmThen("Cancel this purchase order? This cannot be undone.", function () {
        return A.request("/purchasing/orders/" + o.id + "/cancel", { method: "POST" }).then(afterAction("Order cancelled."));
      });
      if (act === "confirm") {
        area.innerHTML = '<form id="confirmForm" class="pp-inline" novalidate><div class="admin-field" data-field="supplierReference"><label class="admin-label" for="cfRef">Supplier order reference (optional)</label>' +
          '<input class="admin-input" id="cfRef" name="supplierReference" maxlength="80" /><p class="admin-error" role="alert" hidden></p></div>' +
          '<div class="admin-actions"><button type="submit" class="admin-btn admin-btn--primary">Confirm order</button></div></form>';
        document.getElementById("confirmForm").addEventListener("submit", function (ev2) {
          ev2.preventDefault();
          var f = ev2.currentTarget;
          A.request("/purchasing/orders/" + o.id + "/confirm", { method: "POST", body: { supplierReference: f.elements.supplierReference.value.trim() || null } })
            .then(afterAction("Order confirmed."));
        });
      }
      if (act === "receive") {
        if (!receiveRows) return;
        area.innerHTML = '<form id="receiveForm" novalidate><h3 class="pp-subhead">Record a delivery</h3>' +
          '<p class="admin-hint">Enter only what arrived in this delivery. Stock goes up once for each quantity you enter. Leave a line blank if nothing arrived for it.</p>' +
          '<div class="admin-grid">' + receiveRows +
          '<div class="admin-field" data-field="deliveryReference"><label class="admin-label" for="rcRef">Delivery note reference (optional)</label><input class="admin-input" id="rcRef" name="deliveryReference" maxlength="80" /><p class="admin-error" role="alert" hidden></p></div>' +
          '<div class="admin-field" data-field="note"><label class="admin-label" for="rcNote">Note (optional)</label><input class="admin-input" id="rcNote" name="note" maxlength="500" /><p class="admin-error" role="alert" hidden></p></div>' +
          "</div>" +
          '<p class="admin-error" id="rcLinesError" role="alert" hidden></p>' +
          '<div class="admin-actions"><button type="submit" class="admin-btn admin-btn--primary">Record delivery</button></div></form>';
        var key = clientKey();
        document.getElementById("receiveForm").addEventListener("submit", function (ev2) {
          ev2.preventDefault();
          var f = ev2.currentTarget;
          var errs = {};
          var lines = [];
          Array.prototype.forEach.call(f.querySelectorAll("[data-line-id]"), function (input) {
            var raw = input.value.trim();
            if (!raw) return;
            var q = whole(raw);
            var max = Number(input.getAttribute("data-max"));
            if (q === null || q < 1) errs[input.id] = "Enter a whole number of 1 or more.";
            else if (q > max) errs[input.id] = "Only " + max + " still due.";
            else lines.push({ lineId: parseInt(input.getAttribute("data-line-id"), 10), quantity: q });
          });
          var linesError = document.getElementById("rcLinesError");
          if (!lines.length && !Object.keys(errs).length) { linesError.hidden = false; linesError.textContent = "Enter a quantity for at least one product."; return; }
          linesError.hidden = true;
          Array.prototype.forEach.call(f.querySelectorAll("[data-line-id]"), function (input) {
            var p = input.closest(".admin-field");
            var msg = p && p.querySelector(".admin-error");
            if (msg) { msg.hidden = !errs[input.id]; msg.textContent = errs[input.id] || ""; }
          });
          if (Object.keys(errs).length) return;
          var submit = f.querySelector('[type="submit"]');
          submit.disabled = true;
          A.request("/purchasing/orders/" + o.id + "/receipts", { method: "POST", body: {
            clientKey: key,
            deliveryReference: f.elements.deliveryReference.value.trim() || null,
            note: f.elements.note.value.trim() || null,
            lines: lines
          } }).then(function (r) {
            submit.disabled = false;
            if (r.ok) {
              key = clientKey();
              A.flash("Delivery recorded. Stock has been updated.", "success");
              return renderOrder(r.data.order) || loadOrders();
            }
            A.flash(A.errorMessage(r, "The delivery could not be recorded."), "error");
          });
        });
      }
    };
  }

  function confirmThen(message, run) {
    if (!window.confirm(message)) return;
    run();
  }

  function afterAction(message) {
    return function (r) {
      if (r.ok && r.data && r.data.order) {
        A.flash(message, "success");
        renderOrder(r.data.order);
        loadOrders();
        return;
      }
      A.flash(A.errorMessage(r, "That action could not be completed."), "error");
    };
  }

  // ---------- suppliers ----------

  function loadSuppliers() {
    loadingIn(el.supRows);
    var p = new URLSearchParams({ limit: "100" });
    if (el.supActive.value) p.set("active", el.supActive.value);
    if (el.supSearch.value.trim()) p.set("search", el.supSearch.value.trim());
    return A.request("/purchasing/suppliers?" + p.toString()).then(function (r) {
      if (!r.ok) return failedIn(el.supRows, r, "Suppliers could not be loaded.");
      state.suppliers = r.data.suppliers;
      el.supCount.textContent = r.data.total + (r.data.total === 1 ? " supplier" : " suppliers");
      el.supRows.innerHTML = state.suppliers.length ? state.suppliers.map(function (s) {
        return "<tr><td data-label=\"Supplier\"><strong>" + esc(s.name) + "</strong></td>" +
          '<td data-label="Contact">' + esc(s.contactName || "—") + (s.email ? '<br><small class="admin-muted">' + esc(s.email) + "</small>" : "") + "</td>" +
          '<td data-label="Account ref.">' + esc(s.accountReference || "—") + "</td>" +
          '<td data-label="Status">' + (s.isActive ? '<span class="admin-badge admin-badge--ok">Active</span>' : '<span class="admin-badge admin-badge--neutral">Switched off</span>') + "</td>" +
          '<td class="admin-row-actions"><button type="button" class="admin-btn admin-btn--ghost admin-btn--sm" data-sup="' + s.id + '">Edit</button></td></tr>';
      }).join("") : '<tr><td colspan="5" class="admin-empty">No suppliers yet. Add the businesses you buy from.</td></tr>';
    });
  }

  function supplierFields(s) {
    s = s || {};
    function f(name, label, value, attrs) {
      return '<div class="admin-field" data-field="' + name + '"><label class="admin-label" for="sf_' + name + '">' + label + "</label>" +
        '<input class="admin-input" id="sf_' + name + '" name="' + name + '" value="' + esc(value) + '" ' + (attrs || "") + " />" +
        '<p class="admin-error" role="alert" hidden></p></div>';
    }
    return f("name", "Business name", s.name, 'maxlength="120" required') +
      f("contactName", "Contact name", s.contactName, 'maxlength="120"') +
      f("email", "Email", s.email, 'maxlength="254" type="email"') +
      f("phone", "Phone", s.phone, 'maxlength="30"') +
      f("accountReference", "Your account reference", s.accountReference, 'maxlength="80"') +
      f("paymentTerms", "Payment terms", s.paymentTerms, 'maxlength="120"');
  }

  function openSupplierForm(existing) {
    var s = existing || {};
    openEditor(
      panelTitle(existing ? "Edit " + existing.name : "Add supplier") +
      '<form id="supForm" novalidate><div class="admin-grid">' + supplierFields(s) + "</div>" +
      '<div class="admin-field" data-field="address"><label class="admin-label" for="sf_address">Address</label><textarea class="admin-input" id="sf_address" name="address" rows="2" maxlength="500">' + esc(s.address || "") + '</textarea><p class="admin-error" role="alert" hidden></p></div>' +
      '<div class="admin-field" data-field="notes"><label class="admin-label" for="sf_notes">Notes</label><textarea class="admin-input" id="sf_notes" name="notes" rows="2" maxlength="2000">' + esc(s.notes || "") + '</textarea><p class="admin-error" role="alert" hidden></p></div>' +
      '<label class="admin-check"><input type="checkbox" name="isActive"' + (existing && !existing.isActive ? "" : " checked") + " /><span>Active (can be ordered from)</span></label>" +
      '<div class="admin-actions"><button type="submit" class="admin-btn admin-btn--primary">' + (existing ? "Save supplier" : "Add supplier") + "</button>" +
        '<button type="button" class="admin-btn admin-btn--ghost" data-close>Cancel</button></div></form>' +
      (existing ? '<div id="supPrices"></div>' : "")
    );
    var form = document.getElementById("supForm");
    form.addEventListener("submit", function (ev) {
      ev.preventDefault();
      var body = {};
      ["name", "contactName", "email", "phone", "accountReference", "paymentTerms", "address", "notes"].forEach(function (k) {
        body[k] = form.elements[k].value.trim() || null;
      });
      body.isActive = form.elements.isActive.checked;
      if (!body.name) return A.showErrors(form, { name: "Enter the business name." });
      var req = existing
        ? A.request("/purchasing/suppliers/" + existing.id, { method: "PATCH", body: body })
        : A.request("/purchasing/suppliers", { method: "POST", body: body });
      req.then(function (r) {
        if (r.ok && r.data && r.data.supplier) {
          A.flash("Supplier saved.", "success");
          if (existing) return openSupplier(existing.id).then(loadSuppliers);
          return openSupplier(r.data.supplier.id).then(loadSuppliers);
        }
        A.showErrors(form, A.fieldErrors(r));
        A.flash(A.errorMessage(r, "The supplier could not be saved."), "error");
      });
    });
    if (existing) renderSupplierPrices(existing);
  }

  function openSupplier(id) {
    return A.request("/purchasing/suppliers/" + id).then(function (r) {
      if (!r.ok) return A.flash(A.errorMessage(r, "The supplier could not be loaded."), "error");
      openSupplierForm(r.data.supplier);
    });
  }

  function renderSupplierPrices(s) {
    trackedItems().then(function (items) {
      var rows = s.products.length ? s.products.map(function (p) {
        return "<tr><td>" + esc(p.productName) + (p.sizeLabel ? " — " + esc(p.sizeLabel) : "") + "</td>" +
          '<td class="admin-mono">' + esc(p.supplierSku || "—") + "</td><td>" + money(p.unitCost) + "</td></tr>";
      }).join("") : '<tr><td colspan="3" class="admin-empty">No prices recorded yet.</td></tr>';
      var options = '<option value="">Choose a stock record…</option>' + items.map(function (i) {
        return '<option value="' + i.id + '">' + esc(itemLabel(i)) + "</option>";
      }).join("");
      document.getElementById("supPrices").innerHTML =
        '<h3 class="pp-subhead">Prices from this supplier</h3>' +
        '<div class="admin-table-wrap"><table class="admin-table"><thead><tr><th>Product</th><th>Supplier SKU</th><th>Unit cost</th></tr></thead><tbody>' + rows + "</tbody></table></div>" +
        '<form id="priceForm" class="pp-inline" novalidate><div class="admin-grid">' +
          '<div class="admin-field" data-field="productItem"><label class="admin-label" for="pfItem">Product</label><select class="admin-input" id="pfItem" name="productItem">' + options + '</select><p class="admin-error" role="alert" hidden></p></div>' +
          '<div class="admin-field" data-field="supplierSku"><label class="admin-label" for="pfSku">Supplier SKU (optional)</label><input class="admin-input" id="pfSku" name="supplierSku" maxlength="64" /><p class="admin-error" role="alert" hidden></p></div>' +
          '<div class="admin-field" data-field="unitCost"><label class="admin-label" for="pfCost">Unit cost (£)</label><input class="admin-input" id="pfCost" name="unitCost" inputmode="decimal" /><p class="admin-error" role="alert" hidden></p></div>' +
        '</div><div class="admin-actions"><button type="submit" class="admin-btn admin-btn--primary">Save price</button></div></form>';
      document.getElementById("priceForm").addEventListener("submit", function (ev) {
        ev.preventDefault();
        var f = ev.currentTarget;
        var errs = {};
        var item = items.filter(function (i) { return String(i.id) === f.elements.productItem.value; })[0];
        var cost = pounds(f.elements.unitCost.value);
        if (!item) errs.productItem = "Choose a product.";
        if (cost === null) errs.unitCost = "Enter a price in pounds, e.g. 129.00.";
        if (!A.showErrors(f, errs)) return;
        A.request("/purchasing/suppliers/" + s.id + "/products", { method: "PUT", body: {
          productId: item.productId,
          productVariantId: item.productVariantId || null,
          supplierSku: f.elements.supplierSku.value.trim() || null,
          unitCost: cost
        } }).then(function (r) {
          if (r.ok && r.data && r.data.supplier) {
            A.flash("Price saved.", "success");
            return openSupplier(s.id);
          }
          A.showErrors(f, A.fieldErrors(r));
          A.flash(A.errorMessage(r, "The price could not be saved."), "error");
        });
      });
    });
  }

  // ---------- invoices ----------

  function loadInvoices() {
    loadingIn(el.invRows);
    return A.request("/purchasing/invoices?limit=100").then(function (r) {
      if (!r.ok) return failedIn(el.invRows, r, "Invoices could not be loaded.");
      state.invoices = r.data.invoices;
      el.invCount.textContent = r.data.total + (r.data.total === 1 ? " invoice" : " invoices");
      el.invRows.innerHTML = state.invoices.length ? state.invoices.map(function (i) {
        return "<tr><td data-label=\"Invoice\" class=\"admin-mono\">" + esc(i.invoiceNumber) + "</td>" +
          '<td data-label="Supplier">' + esc(i.supplierName) + "</td>" +
          '<td data-label="PO">' + esc(i.poNumber || "—") + "</td>" +
          '<td data-label="Invoice date">' + date(i.invoiceDate) + "</td>" +
          '<td data-label="Due">' + date(i.dueDate) + "</td>" +
          '<td data-label="Amount">' + money(i.amount) + "</td></tr>";
      }).join("") : '<tr><td colspan="6" class="admin-empty">No supplier invoices recorded.</td></tr>';
    });
  }

  function openInvoiceForm() {
    A.request("/purchasing/suppliers?limit=100").then(function (r) {
      if (!r.ok) return A.flash(A.errorMessage(r, "Suppliers could not be loaded."), "error");
      var opts = '<option value="">Choose a supplier…</option>' + r.data.suppliers.map(function (s) {
        return '<option value="' + s.id + '">' + esc(s.name) + "</option>";
      }).join("");
      openEditor(
        panelTitle("Record a supplier invoice") +
        '<form id="invForm" novalidate><div class="admin-grid">' +
          '<div class="admin-field" data-field="supplierId"><label class="admin-label" for="ivSup">Supplier</label><select class="admin-input" id="ivSup" name="supplierId">' + opts + '</select><p class="admin-error" role="alert" hidden></p></div>' +
          '<div class="admin-field" data-field="purchaseOrderId"><label class="admin-label" for="ivPo">Purchase order (optional)</label><input class="admin-input" id="ivPo" name="purchaseOrderId" inputmode="numeric" placeholder="Order id" /><p class="admin-error" role="alert" hidden></p></div>' +
          '<div class="admin-field" data-field="invoiceNumber"><label class="admin-label" for="ivNo">Invoice number</label><input class="admin-input" id="ivNo" name="invoiceNumber" maxlength="80" /><p class="admin-error" role="alert" hidden></p></div>' +
          '<div class="admin-field" data-field="invoiceDate"><label class="admin-label" for="ivDate">Invoice date</label><input class="admin-input" id="ivDate" name="invoiceDate" type="date" /><p class="admin-error" role="alert" hidden></p></div>' +
          '<div class="admin-field" data-field="dueDate"><label class="admin-label" for="ivDue">Due date (optional)</label><input class="admin-input" id="ivDue" name="dueDate" type="date" /><p class="admin-error" role="alert" hidden></p></div>' +
          '<div class="admin-field" data-field="amount"><label class="admin-label" for="ivAmt">Amount (£, including VAT as invoiced)</label><input class="admin-input" id="ivAmt" name="amount" inputmode="decimal" /><p class="admin-error" role="alert" hidden></p></div>' +
        '</div><div class="admin-field" data-field="notes"><label class="admin-label" for="ivNotes">Notes (optional)</label><input class="admin-input" id="ivNotes" name="notes" maxlength="500" /><p class="admin-error" role="alert" hidden></p></div>' +
        '<div class="admin-actions"><button type="submit" class="admin-btn admin-btn--primary">Record invoice</button>' +
          '<button type="button" class="admin-btn admin-btn--ghost" data-close>Cancel</button></div></form>'
      );
      document.getElementById("invForm").addEventListener("submit", function (ev) {
        ev.preventDefault();
        var f = ev.currentTarget;
        var errs = {};
        var supplierId = whole(f.elements.supplierId.value);
        var po = f.elements.purchaseOrderId.value.trim();
        var amt = pounds(f.elements.amount.value);
        if (!supplierId) errs.supplierId = "Choose a supplier.";
        if (po && whole(po) === null) errs.purchaseOrderId = "Enter the purchase order number, or leave it blank.";
        if (!f.elements.invoiceNumber.value.trim()) errs.invoiceNumber = "Enter the invoice number from the supplier.";
        if (!f.elements.invoiceDate.value) errs.invoiceDate = "Choose the invoice date.";
        if (amt === null) errs.amount = "Enter the amount in pounds, e.g. 240.00.";
        if (!A.showErrors(f, errs)) return;
        var body = {
          supplierId: supplierId,
          purchaseOrderId: po ? whole(po) : null,
          invoiceNumber: f.elements.invoiceNumber.value.trim(),
          invoiceDate: f.elements.invoiceDate.value,
          dueDate: f.elements.dueDate.value || null,
          amount: amt,
          notes: f.elements.notes.value.trim() || null
        };
        A.request("/purchasing/invoices", { method: "POST", body: body }).then(function (res) {
          if (res.ok) {
            A.flash("Invoice recorded.", "success");
            closeEditor();
            return loadInvoices();
          }
          A.showErrors(f, A.fieldErrors(res));
          A.flash(A.errorMessage(res, "The invoice could not be recorded."), "error");
        });
      });
    });
  }

  // ---------- report ----------

  function loadReport() {
    var p = new URLSearchParams();
    if (el.repFrom.value) p.set("from", el.repFrom.value);
    if (el.repTo.value) p.set("to", el.repTo.value);
    loadingIn(el.repRows);
    return A.request("/purchasing/report?" + p.toString()).then(function (r) {
      if (!r.ok) return failedIn(el.repRows, r, "The report could not be loaded.");
      var rows = r.data.report.suppliers;
      el.repRows.innerHTML = rows.length ? rows.map(function (s) {
        return "<tr><td data-label=\"Supplier\">" + esc(s.supplierName) + (s.active ? "" : ' <small class="admin-muted">(off)</small>') + "</td>" +
          '<td data-label="Orders">' + s.orders + "</td>" +
          '<td data-label="On time">' + (s.onTimeRate == null ? "—" : s.onTimeRate + "%") + "</td>" +
          '<td data-label="Units ordered">' + s.unitsOrdered + "</td>" +
          '<td data-label="Units received">' + s.unitsReceived + "</td>" +
          '<td data-label="Fill rate">' + (s.fillRate == null ? "—" : s.fillRate + "%") + "</td>" +
          '<td data-label="Ordered">' + money(s.orderedValue) + "</td>" +
          '<td data-label="Received">' + money(s.receivedValue) + "</td>" +
          '<td data-label="Invoiced">' + money(s.invoicedValue) + "</td></tr>";
      }).join("") : '<tr><td colspan="9" class="admin-empty">No suppliers yet.</td></tr>';
    });
  }

  // ---------- events ----------

  el.tabs.forEach(function (t) {
    t.addEventListener("click", function () { showTab(t.getAttribute("data-pp-tab")); });
  });
  var timer = null;
  el.poSearch.addEventListener("input", function () { window.clearTimeout(timer); timer = window.setTimeout(loadOrders, 300); });
  el.poStatus.addEventListener("change", loadOrders);
  el.poNew.addEventListener("click", function () { openOrderForm(null); });
  el.poRows.addEventListener("click", function (ev) {
    var b = ev.target.closest("[data-po]");
    if (b) openOrder(Number(b.getAttribute("data-po")));
  });
  el.supSearch.addEventListener("input", function () { window.clearTimeout(timer); timer = window.setTimeout(loadSuppliers, 300); });
  el.supActive.addEventListener("change", loadSuppliers);
  el.supNew.addEventListener("click", function () { openSupplierForm(null); });
  el.supRows.addEventListener("click", function (ev) {
    var b = ev.target.closest("[data-sup]");
    if (b) openSupplier(Number(b.getAttribute("data-sup")));
  });
  el.invNew.addEventListener("click", openInvoiceForm);
  el.repForm.addEventListener("change", loadReport);
  el.editor.addEventListener("click", function (ev) { if (ev.target.closest("[data-close]")) closeEditor(); });

  A.requireAdmin("purchasing").then(function () {
    showTab("orders");
  });
})();