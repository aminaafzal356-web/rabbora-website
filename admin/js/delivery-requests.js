/*!
 * Rabbora Living — admin: delivery requests (admin/delivery-requests.html)
 * Uses ONLY these admin endpoints (backend/routes/admin.js, behind requireAdmin):
 *   GET   /api/admin/reschedule-requests?status=
 *   POST  /api/admin/reschedule-requests/:id/decision      { decision: approve|decline, adminNote }
 *   GET   /api/admin/issues?status=
 *   PATCH /api/admin/issues/:id                            { status, adminResolution }
 *   GET   /api/admin/returns?status=
 *   PATCH /api/admin/returns/:id                           { status, adminNote, courierTrackingNumber }
 *   GET   /api/admin/orders/:id/tracking                   order, parcels (existing)
 *   GET   /api/admin/orders/:id/delivery-preferences       customer instructions (read only)
 *   GET   /api/admin/orders/:id/proofs                     proof metadata
 *   GET   /api/admin/orders/:id/parcels/:n/proof/:kind     image (with the admin login cookie)
 *   POST  /api/admin/orders/:id/parcels/:n/proof           { kind, dataUrl }
 * The backend checks every rule again (transitions, delivered-only proof, file type and size).
 * Nothing is stored in the browser. Every value from the server is escaped.
 */
(function () {
  "use strict";

  var A = window.RabboraAdmin;
  if (!A) return;
  var api = window.RabboraApi;

  var MAX_PROOF_BYTES = 2 * 1024 * 1024;
  var PROOF_TYPES = ["image/jpeg", "image/png", "image/webp"];
  var TABS = ["reschedules", "issues", "returns", "order"];

  var RESCHEDULE_LABEL = { requested: "Waiting", approved: "Approved", declined: "Declined", cancelled: "Cancelled by customer" };
  var ISSUE_LABEL = { open: "Open", in_review: "Being reviewed", resolved: "Resolved", closed: "Closed" };
  var ISSUE_NEXT = { open: ["in_review", "resolved", "closed"], in_review: ["resolved", "closed"], resolved: ["closed"], closed: [] };
  var CATEGORY_LABEL = {
    damaged: "Damaged item", missing_item: "Missing item", wrong_item: "Wrong item",
    late: "Late delivery", delivery_driver: "Delivery driver", other: "Something else"
  };
  var RETURN_TYPE_LABEL = { return: "Return for refund", replacement: "Replacement" };
  var RETURN_LABEL = {
    requested: "Requested", approved: "Approved", rejected: "Rejected", item_received: "Item received",
    refund_recorded: "Refund recorded", replacement_sent: "Replacement sent", closed: "Closed"
  };
  var RETURN_TABLE = {
    requested: ["approved", "rejected"], approved: ["item_received"], rejected: ["closed"],
    refund_recorded: ["closed"], replacement_sent: ["closed"], item_received: []
  };
  var PARCEL_LABEL = {
    order_placed: "Order received", order_confirmed: "Order confirmed", processing: "Processing", packed: "Packed",
    dispatched: "Dispatched", in_transit: "In transit", out_for_delivery: "Out for delivery",
    delivery_attempted: "Delivery attempted", delivered: "Delivered", delayed: "Delayed",
    cancelled: "Cancelled", returned: "Returned to sender"
  };

  var els = {
    tabs: document.querySelectorAll("[data-tab]"),
    rescheduleStatus: document.getElementById("drRescheduleStatus"),
    rescheduleList: document.getElementById("drRescheduleList"),
    issueStatus: document.getElementById("drIssueStatus"),
    issueList: document.getElementById("drIssueList"),
    returnStatus: document.getElementById("drReturnStatus"),
    returnList: document.getElementById("drReturnList"),
    orderForm: document.getElementById("drOrderForm"),
    orderId: document.getElementById("drOrderId"),
    orderBody: document.getElementById("drOrderBody")
  };

  var objectUrls = [];
  var currentTab = "reschedules";

  function esc(v) { return A.escapeHtml(v); }
  function when(v) { return v ? A.formatDate(v) : "—"; }
  function day(v) {
    if (!v) return "—";
    var d = new Date(String(v).length === 10 ? v + "T12:00:00" : v);
    return isNaN(d.getTime()) ? "—" : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  }
  function badge(label, tone) { return '<span class="dr-badge dr-badge--' + esc(tone) + '">' + esc(label) + "</span>"; }
  function orderLink(item) {
    if (!item.orderId) return "";
    return '<button type="button" class="admin-btn admin-btn--ghost admin-btn--sm" data-open-order="' + esc(item.orderId) + '">Open order ' + esc(item.orderNumber) + "</button>";
  }
  function setFailed(node, result, fallback) {
    node.innerHTML = '<p class="dr-error" role="alert">' + esc(A.errorMessage(result, fallback)) + "</p>";
  }

  // ---------- tabs ----------

  function showTab(name, options) {
    if (TABS.indexOf(name) === -1) return;
    currentTab = name;
    els.tabs.forEach(function (tab) {
      var active = tab.getAttribute("data-tab") === name;
      tab.setAttribute("aria-selected", active ? "true" : "false");
      tab.tabIndex = active ? 0 : -1;
    });
    TABS.forEach(function (t) {
      var panel = document.getElementById("drPanel-" + t);
      if (panel) panel.hidden = t !== name;
    });
    if (name === "reschedules") loadReschedules();
    if (name === "issues") loadIssues();
    if (name === "returns") loadReturns();
    if (name === "order" && options && options.orderId) openOrder(options.orderId);
  }

  els.tabs.forEach(function (tab) {
    tab.addEventListener("click", function () { showTab(tab.getAttribute("data-tab")); });
    tab.addEventListener("keydown", function (event) {
      if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
      var i = TABS.indexOf(tab.getAttribute("data-tab"));
      var next = TABS[(i + (event.key === "ArrowRight" ? 1 : TABS.length - 1)) % TABS.length];
      var target = document.getElementById("drTab-" + next);
      if (target) { target.focus(); showTab(next); }
    });
  });

  // ---------- date changes ----------

  function loadReschedules() {
    var status = els.rescheduleStatus.value;
    els.rescheduleList.innerHTML = '<p class="dr-muted">Loading…</p>';
    A.request("/admin/reschedule-requests" + (status ? "?status=" + encodeURIComponent(status) : "")).then(function (result) {
      if (!(result.ok && result.data)) return setFailed(els.rescheduleList, result, "We couldn't load the date changes.");
      var rows = result.data.requests || [];
      if (!rows.length) { els.rescheduleList.innerHTML = '<p class="dr-muted">Nothing to show.</p>'; return; }
      els.rescheduleList.innerHTML = rows.map(function (r) {
        var canDecide = r.status === "requested";
        return '<article class="dr-item">' +
          '<div class="dr-item__head"><h3>Parcel ' + esc(r.parcelNumber) + " · Order " + esc(r.orderNumber) + "</h3>" +
          badge(RESCHEDULE_LABEL[r.status] || r.status, r.status === "approved" ? "ok" : r.status === "requested" ? "warn" : "off") + "</div>" +
          '<p class="dr-item__meta">Requested new date: <strong>' + esc(day(r.requestedDate)) + "</strong> · Asked " + esc(when(r.createdAt)) + "</p>" +
          (r.adminNote ? '<p class="dr-item__body">Note: ' + esc(r.adminNote) + "</p>" : "") +
          (canDecide
            ? '<form class="dr-decide" data-decide="' + esc(r.id) + '">' +
                '<label class="dr-filter">Note to the customer (optional)<input type="text" name="adminNote" maxlength="500" autocomplete="off" /></label>' +
                '<div class="dr-actions">' +
                  '<button type="submit" name="decision" value="approve" class="admin-btn admin-btn--primary admin-btn--sm">Approve date</button>' +
                  '<button type="submit" name="decision" value="decline" class="admin-btn admin-btn--ghost admin-btn--sm">Decline</button>' +
                  orderLink(r) +
                "</div></form>"
            : '<div class="dr-actions">' + orderLink(r) + "</div>") +
          "</article>";
      }).join("");
    });
  }

  els.rescheduleList.addEventListener("submit", function (event) {
    var form = event.target.closest("form[data-decide]");
    if (!form) return;
    event.preventDefault();
    var button = event.submitter || form.querySelector("button[name=decision]");
    var decision = button && button.value;
    if (decision !== "approve" && decision !== "decline") return;
    var note = form.elements.adminNote.value;
    form.querySelectorAll("button").forEach(function (b) { b.disabled = true; });
    A.request("/admin/reschedule-requests/" + encodeURIComponent(form.getAttribute("data-decide")) + "/decision", {
      method: "POST",
      body: { decision: decision, adminNote: note }
    }).then(function (result) {
      if (result.ok) { A.flash(decision === "approve" ? "Date approved. The parcel's estimated date has been updated." : "Date declined.", "success"); return loadReschedules(); }
      form.querySelectorAll("button").forEach(function (b) { b.disabled = false; });
      A.flash(A.errorMessage(result, "The decision could not be saved."), "error");
    });
  });

  els.rescheduleStatus.addEventListener("change", loadReschedules);

  // ---------- issues ----------

  function loadIssues() {
    var status = els.issueStatus.value;
    els.issueList.innerHTML = '<p class="dr-muted">Loading…</p>';
    A.request("/admin/issues" + (status ? "?status=" + encodeURIComponent(status) : "")).then(function (result) {
      if (!(result.ok && result.data)) return setFailed(els.issueList, result, "We couldn't load the issues.");
      var rows = result.data.issues || [];
      if (!rows.length) { els.issueList.innerHTML = '<p class="dr-muted">No issues to show.</p>'; return; }
      els.issueList.innerHTML = rows.map(function (i) {
        var next = ISSUE_NEXT[i.status] || [];
        var options = [i.status].concat(next).map(function (s) {
          return '<option value="' + esc(s) + '"' + (s === i.status ? " selected" : "") + ">" + esc(ISSUE_LABEL[s]) + "</option>";
        }).join("");
        return '<article class="dr-item">' +
          '<div class="dr-item__head"><h3>' + esc(CATEGORY_LABEL[i.category] || i.category) +
          (i.parcelNumber ? " · Parcel " + esc(i.parcelNumber) : "") + " · Order " + esc(i.orderNumber) + "</h3>" +
          badge(ISSUE_LABEL[i.status] || i.status, i.status === "open" ? "warn" : i.status === "resolved" ? "ok" : "off") + "</div>" +
          '<p class="dr-item__meta">Reported ' + esc(when(i.createdAt)) + "</p>" +
          '<p class="dr-item__body">' + esc(i.description) + "</p>" +
          '<form class="dr-edit" data-issue="' + esc(i.id) + '">' +
            '<label class="dr-filter">Status<select name="status"' + (next.length ? "" : " disabled") + ">" + options + "</select></label>" +
            '<label class="dr-filter">Reply to the customer<textarea name="adminResolution" rows="3" maxlength="2000">' + esc(i.adminResolution || "") + "</textarea></label>" +
            '<div class="dr-actions">' +
              (next.length ? '<button type="submit" class="admin-btn admin-btn--primary admin-btn--sm">Save</button>' : '<span class="dr-muted">This issue is closed.</span>') +
              orderLink(i) +
            "</div></form></article>";
      }).join("");
    });
  }

  els.issueList.addEventListener("submit", function (event) {
    var form = event.target.closest("form[data-issue]");
    if (!form) return;
    event.preventDefault();
    var save = form.querySelector("button[type=submit]");
    if (save) save.disabled = true;
    var body = { status: form.elements.status.value, adminResolution: form.elements.adminResolution.value };
    A.request("/admin/issues/" + encodeURIComponent(form.getAttribute("data-issue")), { method: "PATCH", body: body }).then(function (result) {
      if (save) save.disabled = false;
      if (result.ok) { A.flash("Issue saved.", "success"); return loadIssues(); }
      A.flash(A.errorMessage(result, "The issue could not be saved."), "error");
    });
  });

  els.issueStatus.addEventListener("change", loadIssues);

  // ---------- returns ----------

  function loadReturns() {
    var status = els.returnStatus.value;
    els.returnList.innerHTML = '<p class="dr-muted">Loading…</p>';
    A.request("/admin/returns" + (status ? "?status=" + encodeURIComponent(status) : "")).then(function (result) {
      if (!(result.ok && result.data)) return setFailed(els.returnList, result, "We couldn't load the returns.");
      var rows = result.data.returns || [];
      if (!rows.length) { els.returnList.innerHTML = '<p class="dr-muted">Nothing to show.</p>'; return; }
      els.returnList.innerHTML = rows.map(function (r) {
        var next = r.status === "item_received"
          ? [r.requestType === "return" ? "refund_recorded" : "replacement_sent"]
          : (RETURN_TABLE[r.status] || []);
        var options = [r.status].concat(next).map(function (s) {
          return '<option value="' + esc(s) + '"' + (s === r.status ? " selected" : "") + ">" + esc(RETURN_LABEL[s]) + "</option>";
        }).join("");
        return '<article class="dr-item">' +
          '<div class="dr-item__head"><h3>' + esc(RETURN_TYPE_LABEL[r.requestType] || r.requestType) + " · Order " + esc(r.orderNumber) + "</h3>" +
          badge(RETURN_LABEL[r.status] || r.status, r.status === "closed" ? "off" : "warn") + "</div>" +
          '<p class="dr-item__meta">Requested ' + esc(when(r.createdAt)) +
          (r.courierTrackingNumber ? " · Return tracking: " + esc(r.courierTrackingNumber) : "") + "</p>" +
          '<p class="dr-item__body">' + esc(r.reason) + "</p>" +
          '<form class="dr-edit" data-return="' + esc(r.id) + '">' +
            '<label class="dr-filter">Status<select name="status"' + (next.length ? "" : " disabled") + ">" + options + "</select></label>" +
            '<label class="dr-filter">Return tracking number (optional)<input type="text" name="courierTrackingNumber" maxlength="100" value="' + esc(r.courierTrackingNumber || "") + '" autocomplete="off" /></label>' +
            '<label class="dr-filter">Note (optional)<textarea name="adminNote" rows="2" maxlength="1000">' + esc(r.adminNote || "") + "</textarea></label>" +
            '<div class="dr-actions">' +
              (next.length ? '<button type="submit" class="admin-btn admin-btn--primary admin-btn--sm">Save</button>' : '<span class="dr-muted">No further steps.</span>') +
              orderLink(r) +
            "</div></form></article>";
      }).join("");
    });
  }

  els.returnList.addEventListener("submit", function (event) {
    var form = event.target.closest("form[data-return]");
    if (!form) return;
    event.preventDefault();
    var save = form.querySelector("button[type=submit]");
    if (save) save.disabled = true;
    var body = {};
    var status = form.elements.status.value;
    var tracking = form.elements.courierTrackingNumber.value.trim();
    var note = form.elements.adminNote.value.trim();
    if (!form.elements.status.disabled && status) body.status = status;
    if (tracking) body.courierTrackingNumber = tracking;
    if (note) body.adminNote = note;
    A.request("/admin/returns/" + encodeURIComponent(form.getAttribute("data-return")), { method: "PATCH", body: body }).then(function (result) {
      if (save) save.disabled = false;
      if (result.ok) { A.flash("Return saved.", "success"); return loadReturns(); }
      A.flash(A.errorMessage(result, "The return could not be saved."), "error");
    });
  });

  els.returnStatus.addEventListener("change", loadReturns);

  // ---------- one order ----------

  function parseOrderId(raw) {
    var v = String(raw || "").trim();
    return /^[1-9][0-9]{0,9}$/.test(v) ? v : null;
  }

  function openOrder(orderId) {
    var id = parseOrderId(orderId);
    if (!id) { els.orderBody.innerHTML = '<p class="dr-error" role="alert">Enter a valid order ID.</p>'; return; }
    els.orderId.value = id;
    els.orderBody.innerHTML = '<p class="dr-muted">Loading order…</p>';
    var base = "/admin/orders/" + encodeURIComponent(id);
    Promise.all([
      A.request(base + "/tracking"),
      A.request(base + "/delivery-preferences"),
      A.request(base + "/proofs")
    ]).then(function (results) {
      if (!(results[0].ok && results[0].data && results[0].data.order)) {
        return setFailed(els.orderBody, results[0], "We couldn't find that order.");
      }
      renderOrder(id, results[0].data, results[1].ok ? results[1].data : null, results[2].ok ? (results[2].data.proofs || []) : []);
    });
  }

  function renderOrder(id, tracking, prefs, proofs) {
    revokeImages();
    var order = tracking.order;
    var parcels = tracking.parcels || [];
    var prefsHtml = prefs
      ? '<dl class="dr-facts"><div><dt>Instructions for the driver</dt><dd>' + esc(prefs.instructions || "None given") + "</dd></div>" +
        "<div><dt>Safe place</dt><dd>" + esc(prefs.safePlace || "None given") + "</dd></div>" +
        "<div><dt>Can still be changed</dt><dd>" + (prefs.editable ? "Yes" : "No, dispatched") + "</dd></div></dl>"
      : '<p class="dr-muted">Instructions are not available.</p>';
    var parcelsHtml = parcels.length
      ? '<ul class="dr-parcels">' + parcels.map(function (p) {
          return "<li>Parcel " + esc(p.parcelNumber) + " · " + esc(PARCEL_LABEL[p.status] || p.status) +
            (p.estimatedDeliveryDate ? " · Estimated " + esc(day(p.estimatedDeliveryDate)) : "") + "</li>";
        }).join("") + "</ul>"
      : '<p class="dr-muted">No parcels yet.</p>';
    var delivered = parcels.filter(function (p) { return p.status === "delivered"; });
    var proofList = proofs.length
      ? '<div class="dr-proofs">' + proofs.map(function (p, i) {
          return '<figure class="dr-proof" data-proof-index="' + i + '"><div class="dr-proof__slot"><p class="dr-muted">Loading image…</p></div>' +
            "<figcaption>" + esc(p.kind === "photo" ? "Delivery photo" : "Signature") + " · Parcel " + esc(p.parcelNumber) + "</figcaption></figure>";
        }).join("") + "</div>"
      : '<p class="dr-muted">No proof of delivery has been added for this order yet.</p>';
    var uploadHtml = delivered.length
      ? '<form class="dr-upload" id="drProofForm" novalidate>' +
          '<label class="dr-filter">Parcel<select name="parcelNumber">' + delivered.map(function (p) {
            return '<option value="' + esc(p.parcelNumber) + '">Parcel ' + esc(p.parcelNumber) + "</option>";
          }).join("") + "</select></label>" +
          '<label class="dr-filter">Type<select name="kind"><option value="photo">Delivery photo</option><option value="signature">Customer signature</option></select></label>' +
          '<label class="dr-filter">Image (JPEG, PNG or WebP, up to 2 MB)<input type="file" name="file" accept="image/jpeg,image/png,image/webp" /></label>' +
          '<p class="dr-error" id="drProofError" role="alert" hidden></p>' +
          '<div class="dr-actions"><button type="submit" class="admin-btn admin-btn--primary admin-btn--sm">Upload</button></div>' +
        "</form>"
      : '<p class="dr-muted">Proof can be added once a parcel is marked as delivered.</p>';

    els.orderBody.innerHTML =
      '<h3 class="dr-subhead">Order ' + esc(order.orderNumber) + " · " + esc(order.status) + "</h3>" +
      '<h4 class="dr-subhead">Parcels</h4>' + parcelsHtml +
      '<p class="dr-muted"><a href="orders.html">Manage parcels in Orders</a></p>' +
      '<h4 class="dr-subhead">Customer delivery instructions (read only)</h4>' + prefsHtml +
      '<h4 class="dr-subhead">Proof of delivery</h4>' + proofList + uploadHtml;

    proofs.forEach(function (p, i) { loadProofImage(id, p, i); });
    var form = document.getElementById("drProofForm");
    if (form) form.addEventListener("submit", function (event) { event.preventDefault(); uploadProof(id, form); });
  }

  function loadProofImage(orderId, proof, index) {
    var path = "/admin/orders/" + encodeURIComponent(orderId) + "/parcels/" + encodeURIComponent(proof.parcelNumber) + "/proof/" + encodeURIComponent(proof.kind);
    fetch(api.url(path), { credentials: "include", cache: "no-store" }).then(function (res) {
      if (!res.ok) throw new Error("proof");
      return res.blob();
    }).then(function (blob) {
      if (!blob.type || blob.type.indexOf("image/") !== 0) throw new Error("type");
      var url = URL.createObjectURL(blob);
      objectUrls.push(url);
      var slot = els.orderBody.querySelector('[data-proof-index="' + index + '"] .dr-proof__slot');
      if (!slot) return;
      slot.innerHTML = "";
      var img = document.createElement("img");
      img.alt = (proof.kind === "photo" ? "Delivery photo" : "Customer signature") + " for parcel " + proof.parcelNumber;
      img.src = url;
      slot.appendChild(img);
    }).catch(function () {
      var slot = els.orderBody.querySelector('[data-proof-index="' + index + '"] .dr-proof__slot');
      if (slot) slot.innerHTML = '<p class="dr-muted">This image could not be loaded.</p>';
    });
  }

  function revokeImages() {
    objectUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    objectUrls = [];
  }

  function uploadProof(orderId, form) {
    var errorBox = document.getElementById("drProofError");
    function showError(message) { errorBox.textContent = message; errorBox.hidden = false; }
    errorBox.hidden = true;
    var file = form.elements.file.files && form.elements.file.files[0];
    if (!file) return showError("Choose an image to upload.");
    if (PROOF_TYPES.indexOf(file.type) === -1) return showError("Only JPEG, PNG or WebP images can be uploaded.");
    if (file.size > MAX_PROOF_BYTES) return showError("The image is larger than 2 MB. Choose a smaller file.");
    var button = form.querySelector("button[type=submit]");
    button.disabled = true;
    var reader = new FileReader();
    reader.onerror = function () { button.disabled = false; showError("The image could not be read. Please choose it again."); };
    reader.onload = function () {
      A.request("/admin/orders/" + encodeURIComponent(orderId) + "/parcels/" + encodeURIComponent(form.elements.parcelNumber.value) + "/proof", {
        method: "POST",
        body: { kind: form.elements.kind.value, dataUrl: reader.result }
      }).then(function (result) {
        button.disabled = false;
        if (result.ok) {
          A.flash("Proof of delivery uploaded.", "success");
          return openOrder(orderId);
        }
        showError(A.errorMessage(result, "The proof could not be uploaded."));
      });
    };
    reader.readAsDataURL(file);
  }

  els.orderForm.addEventListener("submit", function (event) {
    event.preventDefault();
    openOrder(els.orderId.value);
  });

  // "Open order" buttons on the request lists.
  document.addEventListener("click", function (event) {
    var button = event.target.closest && event.target.closest("[data-open-order]");
    if (!button) return;
    showTab("order", { orderId: button.getAttribute("data-open-order") });
  });

  window.addEventListener("pagehide", revokeImages);

  A.requireAdmin("delivery-requests").then(function () {
    var params = new URLSearchParams(window.location.search);
    if (params.get("order")) {
      showTab("order", { orderId: params.get("order") });
    } else {
      showTab("reschedules");
    }
  });
})();