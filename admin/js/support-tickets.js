/*!
 * Rabbora Living — support tickets for staff (admin/delivery-requests.html, Issues tab).
 * Phase 4, Batch 1, feature 1 (admin side). Loaded before js/delivery-requests.js.
 *
 * Uses ONLY these admin endpoints (all under requireAdmin on the server):
 *   GET    /api/admin/issues?status&category&orderId&from&to&assigned
 *   GET    /api/admin/issues/:id                       detail, thread, notes, history
 *   PATCH  /api/admin/issues/:id                       { status, adminResolution, assignedTo }
 *   POST   /api/admin/issues/:id/messages              { message, clientToken, attachments }
 *   POST   /api/admin/issues/:id/notes                 { note }   (internal, never shown to customers)
 *   GET    /api/admin/issues/:id/attachments/:attId    the image
 *   GET    /api/admin/staff-members
 *
 * Every value from the server is escaped. Internal notes are labelled as such.
 * Photos are shown through short-lived blob: links released when the view changes.
 */
(function () {
  "use strict";

  var A = window.RabboraAdmin;
  var api = window.RabboraApi;
  if (!A || !api) return;

  var STATUS_LABEL = {
    open: "Open", in_review: "In progress", awaiting_customer: "Awaiting customer",
    resolved: "Resolved", closed: "Closed"
  };
  var STATUS_TONE = { open: "warn", in_review: "warn", awaiting_customer: "alert", resolved: "ok", closed: "off" };
  var STATUS_ORDER = ["open", "in_review", "awaiting_customer", "resolved", "closed"];
  var CATEGORY_LABEL = {
    damaged: "Damaged item", missing_item: "Missing item", wrong_item: "Wrong item",
    late: "Delayed delivery", delivery_driver: "Delivery driver", failed_delivery: "Failed delivery attempt",
    missing_parcel: "Missing parcel", incorrect_delivery_info: "Incorrect delivery information", other: "General complaint"
  };
  var TYPES = ["image/jpeg", "image/png", "image/webp"];
  var MAX_FILES = 3;
  var MAX_BYTES = 2 * 1024 * 1024;
  var HISTORY_LABEL = {
    "issue.status": "Status changed",
    "issue.resolution": "Reply to customer saved",
    "issue.assign": "Assignee changed",
    "issue.reply": "Reply sent to customer",
    "issue.note": "Internal note added",
    "issue.report": "Request reported"
  };

  var els = {
    status: document.getElementById("stStatus"),
    category: document.getElementById("stCategory"),
    assigned: document.getElementById("stAssigned"),
    orderId: document.getElementById("stOrderId"),
    apply: document.getElementById("stApply"),
    list: document.getElementById("stList"),
    truncated: document.getElementById("stTruncated"),
    detail: document.getElementById("stDetail")
  };
  if (!els.list || !els.detail) return;

  var staff = [];
  var selectedId = null;
  var objectUrls = [];
  var listToken = 0;
  var detailToken = 0;

  function esc(v) { return A.escapeHtml(v == null ? "" : String(v)); }
  function when(v) { return v ? A.formatDate(v) : "—"; }
  function badge(label, tone) { return '<span class="st-badge st-badge--' + esc(tone) + '">' + esc(label) + "</span>"; }
  function token() {
    var bytes = new Uint8Array(12);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.prototype.map.call(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }
  function revokeImages() {
    objectUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    objectUrls = [];
  }
  function errorText(result, fallback) { return A.errorMessage(result, fallback); }

  // Reads the chosen photos (type and size checked here as well as on the server).
  function readImages(input) {
    var files = input && input.files ? Array.prototype.slice.call(input.files) : [];
    if (files.length > MAX_FILES) return Promise.reject(new Error("You can attach up to " + MAX_FILES + " photos."));
    return Promise.all(files.map(function (file) {
      return new Promise(function (resolve, reject) {
        if (TYPES.indexOf(file.type) === -1) return reject(new Error("Only JPEG, PNG or WebP photos can be attached."));
        if (file.size > MAX_BYTES) return reject(new Error("Each photo must be 2 MB or smaller."));
        var reader = new FileReader();
        reader.onload = function () { resolve({ dataUrl: reader.result }); };
        reader.onerror = function () { reject(new Error("The photo could not be read. Please choose it again.")); };
        reader.readAsDataURL(file);
      });
    }));
  }

  function loadImages(container) {
    Array.prototype.forEach.call(container.querySelectorAll("img[data-att-url]"), function (img) {
      fetch(api.url(img.getAttribute("data-att-url").replace(/^\/api/, "")), { credentials: "include", cache: "no-store" })
        .then(function (res) { return res.ok ? res.blob() : Promise.reject(new Error("not found")); })
        .then(function (blob) {
          var url = URL.createObjectURL(blob);
          objectUrls.push(url);
          img.src = url;
        })
        .catch(function () { img.alt = "This photo could not be shown."; });
    });
  }

  // ---------- filters ----------

  function loadStaff() {
    return A.request("/admin/staff-members").then(function (result) {
      staff = result.ok && result.data ? (result.data.staff || []) : [];
      var current = els.assigned.value;
      els.assigned.innerHTML = '<option value="">Any assignee</option><option value="unassigned">Unassigned</option>' +
        staff.map(function (s) { return '<option value="' + esc(s.id) + '">' + esc(s.name) + "</option>"; }).join("");
      els.assigned.value = current;
    });
  }

  function filterQuery() {
    var params = [];
    if (els.status.value) params.push("status=" + encodeURIComponent(els.status.value));
    if (els.category.value) params.push("category=" + encodeURIComponent(els.category.value));
    if (els.assigned.value) params.push("assigned=" + encodeURIComponent(els.assigned.value));
    var order = els.orderId.value.trim();
    if (order) params.push("orderId=" + encodeURIComponent(order));
    return params.length ? "?" + params.join("&") : "";
  }

  // ---------- list ----------

  function loadList() {
    var token = ++listToken;
    els.list.innerHTML = '<p class="st-muted">Loading…</p>';
    els.truncated.hidden = true;
    return A.request("/admin/issues" + filterQuery()).then(function (result) {
      if (token !== listToken) return;
      if (!(result.ok && result.data)) {
        els.list.innerHTML = '<p class="st-error" role="alert">' + esc(errorText(result, "We couldn't load the support requests.")) + "</p>";
        return;
      }
      var rows = result.data.issues || [];
      if (result.data.truncated) els.truncated.hidden = false;
      if (!rows.length) { els.list.innerHTML = '<p class="st-muted">No support requests match these filters.</p>'; return; }
      els.list.innerHTML = rows.map(function (i) {
        var customer = i.customer ? i.customer.name : "Customer";
        return '<button type="button" class="st-row' + (String(i.id) === String(selectedId) ? " is-selected" : "") +
          '" data-st-issue="' + esc(i.id) + '" aria-current="' + (String(i.id) === String(selectedId) ? "true" : "false") + '">' +
          '<span class="st-row__title">' + esc(CATEGORY_LABEL[i.category] || i.category) + (i.parcelNumber ? " · Parcel " + esc(i.parcelNumber) : "") + "</span>" +
          '<span class="st-row__meta">Order ' + esc(i.orderNumber) + " · " + esc(customer) + "</span>" +
          '<span class="st-row__meta">' + esc(STATUS_LABEL[i.status] || i.status) + " · " +
          esc(i.assignedTo ? i.assignedTo.name : "Unassigned") + " · Last activity " + esc(when(i.lastActivityAt)) + "</span>" +
          "</button>";
      }).join("");
    });
  }

  // ---------- detail ----------

  function statusOptions(current) {
    return STATUS_ORDER.map(function (s) {
      return '<option value="' + s + '"' + (s === current ? " selected" : "") + ">" + esc(STATUS_LABEL[s]) + "</option>";
    }).join("");
  }

  function messageHtml(m) {
    var cls = m.internal ? "st-msg st-msg--internal" : m.kind === "event" ? "st-msg st-msg--event" : m.authorRole === "customer" ? "st-msg st-msg--customer" : "st-msg st-msg--staff";
    var label = m.internal ? "Internal note (not visible to the customer)" : m.kind === "event" ? "System event" : m.authorName;
    var atts = (m.attachments || []).map(function (a) {
      return '<img class="st-att" data-att-url="' + esc(a.url) + '" alt="Photo attached to this message" width="140" height="105" />';
    }).join("");
    return '<li class="' + cls + '"><p class="st-msg__head">' + esc(label) + " · " + esc(when(m.createdAt)) + "</p>" +
      '<p class="st-msg__body">' + esc(m.body) + "</p>" + (atts ? '<div class="st-atts">' + atts + "</div>" : "") + "</li>";
  }

  function historyHtml(h) {
    var label = HISTORY_LABEL[h.action] || h.action;
    var detail = "";
    if (h.details && h.details.from && h.details.to) detail = " (" + esc(STATUS_LABEL[h.details.from] || h.details.from) + " → " + esc(STATUS_LABEL[h.details.to] || h.details.to) + ")";
    return "<li>" + esc(when(h.createdAt)) + " · " + esc(h.actorName) + " · " + esc(label) + detail + "</li>";
  }

  function renderDetail(issue) {
    var customer = issue.customer ? esc(issue.customer.name) + " (" + esc(issue.customer.email) + ")" : "Customer";
    var assignee = issue.assignedTo ? issue.assignedTo.id : "";
    var staffOptions = '<option value="">Unassigned</option>' + staff.map(function (s) {
      return '<option value="' + esc(s.id) + '"' + (String(s.id) === String(assignee) ? " selected" : "") + ">" + esc(s.name) + "</option>";
    }).join("");
    var closed = issue.status === "closed";
    els.detail.innerHTML =
      '<div class="st-detail__head">' +
        '<h3 class="st-detail__title">' + esc(CATEGORY_LABEL[issue.category] || issue.category) + (issue.parcelNumber ? " · Parcel " + esc(issue.parcelNumber) : "") + "</h3>" +
        badge(STATUS_LABEL[issue.status] || issue.status, STATUS_TONE[issue.status]) +
      "</div>" +
      '<p class="st-muted">Order ' + esc(issue.orderNumber) + " · " + customer + " · Reported " + esc(when(issue.createdAt)) + "</p>" +
      '<p class="st-detail__desc">' + esc(issue.description) + "</p>" +

      '<form class="st-form" id="stEditForm" novalidate>' +
        '<div class="st-grid">' +
          '<label class="st-field">Status<select name="status">' + statusOptions(issue.status) + "</select></label>" +
          '<label class="st-field">Assigned to<select name="assignedTo">' + staffOptions + "</select></label>" +
        "</div>" +
        '<label class="st-field">Reply to the customer (shown on their request)<textarea name="adminResolution" rows="3" maxlength="2000">' + esc(issue.adminResolution || "") + "</textarea></label>" +
        '<p class="st-error" id="stEditError" role="alert" hidden></p>' +
        '<div class="st-actions"><button type="submit" class="admin-btn admin-btn--primary admin-btn--sm">Save changes</button></div>' +
      "</form>" +

      '<h4 class="st-section">Conversation</h4>' +
      '<ol class="st-thread">' + (issue.messages || []).map(messageHtml).join("") + "</ol>" +

      (closed
        ? '<p class="st-muted">This request is closed. Reopen it by changing the status before replying.</p>'
        : '<form class="st-form" id="stReplyForm" novalidate>' +
            '<label class="st-field">Reply to the customer<textarea name="message" rows="3" maxlength="2000" placeholder="Visible to the customer."></textarea></label>' +
            '<label class="st-field">Photos (optional, up to 3)<input type="file" name="attachments" accept="image/jpeg,image/png,image/webp" multiple /></label>' +
            '<p class="st-error" id="stReplyError" role="alert" hidden></p>' +
            '<div class="st-actions"><button type="submit" class="admin-btn admin-btn--primary admin-btn--sm">Send reply</button></div>' +
          "</form>") +

      '<form class="st-form" id="stNoteForm" novalidate>' +
        '<label class="st-field">Internal note<textarea name="note" rows="2" maxlength="2000" placeholder="Staff only. The customer cannot see this."></textarea></label>' +
        '<p class="st-error" id="stNoteError" role="alert" hidden></p>' +
        '<div class="st-actions"><button type="submit" class="admin-btn admin-btn--ghost admin-btn--sm">Add internal note</button></div>' +
      "</form>" +

      '<h4 class="st-section">History</h4>' +
      '<ul class="st-history">' + ((issue.history || []).map(historyHtml).join("") || "<li>No changes yet.</li>") + "</ul>";

    loadImages(els.detail);
  }

  function showError(id, message) {
    var node = document.getElementById(id);
    if (!node) return;
    node.textContent = message;
    node.hidden = false;
  }
  function clearError(id) {
    var node = document.getElementById(id);
    if (node) { node.textContent = ""; node.hidden = true; }
  }

  function openIssue(id) {
    selectedId = id;
    var token = ++detailToken;
    revokeImages();
    els.detail.innerHTML = '<p class="st-muted">Loading…</p>';
    Array.prototype.forEach.call(els.list.querySelectorAll("[data-st-issue]"), function (row) {
      var on = row.getAttribute("data-st-issue") === String(id);
      row.classList.toggle("is-selected", on);
      row.setAttribute("aria-current", on ? "true" : "false");
    });
    return A.request("/admin/issues/" + encodeURIComponent(id)).then(function (result) {
      if (token !== detailToken) return;
      if (!(result.ok && result.data && result.data.issue)) {
        els.detail.innerHTML = '<p class="st-error" role="alert">' + esc(errorText(result, "This request could not be opened.")) + "</p>";
        return;
      }
      renderDetail(result.data.issue);
    });
  }

  // Refreshes the open request and the list (keeps the selection and scroll position).
  function refresh() {
    loadList();
    if (selectedId) return openIssue(selectedId);
  }

  // ---------- actions ----------

  els.detail.addEventListener("submit", function (event) {
    var form = event.target;
    if (!selectedId || !form || !form.id) return;
    event.preventDefault();
    var id = encodeURIComponent(selectedId);
    var button = form.querySelector("button[type=submit]");

    if (form.id === "stEditForm") {
      clearError("stEditError");
      var assigned = form.elements.assignedTo.value;
      var body = {
        status: form.elements.status.value,
        adminResolution: form.elements.adminResolution.value,
        assignedTo: assigned === "" ? null : Number(assigned)
      };
      if (button) button.disabled = true;
      A.request("/admin/issues/" + id, { method: "PATCH", body: body }).then(function (result) {
        if (button) button.disabled = false;
        if (result.ok) { A.flash("Request saved.", "success"); return refresh(); }
        showError("stEditError", errorText(result, "The request could not be saved."));
      });
      return;
    }

    if (form.id === "stReplyForm") {
      clearError("stReplyError");
      var message = form.elements.message.value.trim();
      if (!message) return showError("stReplyError", "Please write a reply before sending.");
      if (message.length > 2000) return showError("stReplyError", "Please keep the reply to 2000 characters or fewer.");
      if (button) button.disabled = true;
      readImages(form.elements.attachments).then(function (attachments) {
        return A.request("/admin/issues/" + id + "/messages", {
          method: "POST",
          body: { message: message, clientToken: token(), attachments: attachments }
        });
      }).then(function (result) {
        if (button) button.disabled = false;
        if (result.ok) { A.flash("Reply sent. The customer has been told it is ready.", "success"); return refresh(); }
        showError("stReplyError", errorText(result, "The reply could not be sent."));
      }).catch(function (err) {
        if (button) button.disabled = false;
        showError("stReplyError", err && err.message ? err.message : "The reply could not be sent.");
      });
      return;
    }

    if (form.id === "stNoteForm") {
      clearError("stNoteError");
      var note = form.elements.note.value.trim();
      if (!note) return showError("stNoteError", "Please write a note before adding it.");
      if (note.length > 2000) return showError("stNoteError", "Please keep the note to 2000 characters or fewer.");
      if (button) button.disabled = true;
      A.request("/admin/issues/" + id + "/notes", { method: "POST", body: { note: note } }).then(function (result) {
        if (button) button.disabled = false;
        if (result.ok) { A.flash("Internal note added.", "success"); return openIssue(selectedId); }
        showError("stNoteError", errorText(result, "The note could not be added."));
      });
    }
  });

  els.apply.addEventListener("click", function () { loadList(); });
  els.list.addEventListener("click", function (event) {
    var row = event.target.closest ? event.target.closest("[data-st-issue]") : null;
    if (row) openIssue(row.getAttribute("data-st-issue"));
  });
  els.orderId.addEventListener("keydown", function (event) { if (event.key === "Enter") { event.preventDefault(); loadList(); } });
  els.status.addEventListener("change", loadList);
  els.category.addEventListener("change", loadList);
  els.assigned.addEventListener("change", loadList);

  // Called by delivery-requests.js when the Issues tab opens.
  var started = false;
  function load() {
    if (started) return loadList();
    started = true;
    return loadStaff().then(loadList);
  }

  window.RabboraSupportTickets = { load: load };
})();