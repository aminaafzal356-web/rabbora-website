/*!
 * Rabbora Living — My order: delivery, issues and returns (order-requests.html)
 *
 * Opened from My Account with ?order=<id>. Uses ONLY the customer endpoints
 * (all need the login cookie and check that the order belongs to the caller):
 *   GET   /api/orders/:id/tracking                          order, parcels, progress
 *   GET   /api/orders/:id/delivery-preferences              instructions
 *   PUT   /api/orders/:id/delivery-preferences              { instructions, safePlace }
 *   GET   /api/orders/:id/reschedule-requests
 *   POST  /api/orders/:id/parcels/:n/reschedule-requests    { requestedDate, customerNote }
 *   POST  /api/orders/:id/reschedule-requests/:rid/cancel
 *   GET   /api/orders/:id/issues
 *   POST  /api/orders/:id/issues                            { category, description, parcelNumber }
 *   GET   /api/orders/:id/returns
 *   POST  /api/orders/:id/returns                           { requestType, reason }
 *   GET   /api/orders/:id/proofs                            proof metadata (no images)
 *   GET   /api/orders/:id/parcels/:n/proof/:kind            the image (fetched with the login cookie)
 *   GET   /api/orders/:id/parcels/:n/location               live position (courier data only)
 *
 * Nothing private is written to localStorage or sessionStorage. Every value
 * from the server is escaped before it is shown. Images are shown through
 * short-lived blob: links that are released when the page changes.
 * The backend checks every rule again; the checks here only help the customer.
 */
(function () {
  "use strict";

  var api = window.RabboraApi;
  var C = window.RabboraCustomer;
  if (!api || !C) return;

  var ORDER_ID = parseOrderId(new URLSearchParams(window.location.search).get("order"));
  var BASE = "/orders/" + ORDER_ID;
  var state = { tracking: null, prefs: null, reschedules: [], issues: [], returns: [], proofs: [] };
  var objectUrls = [];

  var PARCEL_CLOSED = ["delivered", "cancelled", "returned"];
  var RESCHEDULE_LABEL = { requested: "Waiting for us", approved: "Approved", declined: "Not approved", cancelled: "Cancelled" };
  var RESCHEDULE_TONE = { requested: "warn", approved: "done", declined: "alert", cancelled: "closed" };
  var ISSUE_LABEL = { open: "Open", in_review: "In progress", awaiting_customer: "Awaiting your reply", resolved: "Resolved", closed: "Closed" };
  var ISSUE_TONE = { open: "warn", in_review: "warn", awaiting_customer: "alert", resolved: "done", closed: "closed" };
  var CATEGORY_LABEL = {
    damaged: "Damaged item", missing_item: "Missing item", wrong_item: "Wrong item",
    late: "Delayed delivery", delivery_driver: "Delivery driver", failed_delivery: "Failed delivery attempt",
    missing_parcel: "Missing parcel", incorrect_delivery_info: "Incorrect delivery information", other: "General complaint"
  };
  var RETURN_TYPE_LABEL = { return: "Return for a refund", replacement: "Replacement" };
  var RETURN_LABEL = {
    requested: "Requested", approved: "Approved: please send the item back", rejected: "Not approved",
    item_received: "Item received", refund_recorded: "Refund recorded", replacement_sent: "Replacement sent", closed: "Closed"
  };
  var RETURN_TONE = { requested: "warn", approved: "warn", rejected: "alert", item_received: "warn", refund_recorded: "done", replacement_sent: "done", closed: "closed" };

  var el = {
    title: byId("reqTitle"), sub: byId("reqSub"), flash: byId("reqFlash"),
    parcels: byId("reqParcels"), proofs: byId("reqProofs"), maps: byId("reqMaps"),
    prefForm: byId("reqPrefForm"), prefNote: byId("reqPrefNote"),
    instructions: byId("reqInstructions"), safePlace: byId("reqSafePlace"), prefSave: byId("reqPrefSave"),
    rescheduleForm: byId("reqRescheduleForm"), rescheduleParcel: byId("reqRescheduleParcel"),
    rescheduleDate: byId("reqRescheduleDate"), rescheduleNote: byId("reqRescheduleNote"),
    rescheduleSave: byId("reqRescheduleSave"), rescheduleList: byId("reqRescheduleList"),
    issueForm: byId("reqIssueForm"), issueCategory: byId("reqIssueCategory"), issueParcel: byId("reqIssueParcel"),
    issueDescription: byId("reqIssueDescription"), issueSave: byId("reqIssueSave"), issueList: byId("reqIssueList"),
    returnForm: byId("reqReturnForm"), returnType: byId("reqReturnType"), returnReason: byId("reqReturnReason"),
    returnSave: byId("reqReturnSave"), returnList: byId("reqReturnList"), returnNote: byId("reqReturnNote")
  };

  function byId(id) { return document.getElementById(id); }

  function parseOrderId(raw) {
    return raw && /^[1-9][0-9]{0,9}$/.test(raw) ? raw : null;
  }

  function esc(v) { return C.escapeHtml(v); }

  function badge(label, tone) {
    return '<span class="req-badge req-badge--' + esc(tone || "") + '">' + esc(label) + "</span>";
  }

  function showFlash(message, isError) {
    el.flash.textContent = message;
    el.flash.classList.toggle("is-error", !!isError);
    el.flash.hidden = false;
  }

  function clearFlash() { el.flash.hidden = true; el.flash.textContent = ""; }

  function fail(result, fallback) {
    showFlash(C.errorMessage(result, fallback), true);
  }

  // Field errors from the server, shown under the matching field.
  function showFieldErrors(form, result) {
    form.querySelectorAll(".req-field").forEach(function (field) {
      var msg = field.querySelector("[data-error]");
      field.classList.remove("is-invalid");
      if (msg) { msg.hidden = true; msg.textContent = ""; }
    });
    var errors = C.fieldErrors(result) || {};
    var first = null;
    Object.keys(errors).forEach(function (key) {
      var field = form.querySelector('.req-field[data-field="' + key + '"]');
      if (!field) return;
      field.classList.add("is-invalid");
      var msg = field.querySelector("[data-error]");
      if (msg) { msg.textContent = errors[key]; msg.hidden = false; }
      if (!first) first = field;
    });
    if (first) { var input = first.querySelector("input, select, textarea"); if (input) input.focus(); }
    return Object.keys(errors).length > 0;
  }

  function clearFieldErrors(form) {
    form.querySelectorAll(".req-field").forEach(function (field) {
      field.classList.remove("is-invalid");
      var msg = field.querySelector("[data-error]");
      if (msg) { msg.hidden = true; msg.textContent = ""; }
    });
  }

  function parcelName(n) { return "Parcel " + n; }

  // Local date as YYYY-MM-DD, offset by days.
  function ymd(offsetDays) {
    var d = new Date();
    d.setDate(d.getDate() + offsetDays);
    var m = String(d.getMonth() + 1), day = String(d.getDate());
    return d.getFullYear() + "-" + (m.length < 2 ? "0" + m : m) + "-" + (day.length < 2 ? "0" + day : day);
  }

  function dateText(value) {
    if (!value) return "";
    return C.formatDate(String(value).length === 10 ? value + "T12:00:00" : value);
  }

  // ---------- loading ----------

  function setLoadingFailed(result) {
    if (result && result.status === 401) {
      el.sub.innerHTML = 'Your session has ended. <a href="login.html?next=' + encodeURIComponent("order-requests.html?order=" + ORDER_ID) + '">Log in again</a> to see this order.';
    } else if (result && result.status === 404) {
      el.sub.textContent = "We couldn't find this order in your account.";
    } else {
      el.sub.textContent = C.errorMessage(result, "We couldn't load this order right now. Please try again later.");
    }
    ["parcels", "proofs", "maps", "rescheduleList", "issueList", "returnList"].forEach(function (k) {
      el[k].innerHTML = '<p class="req-muted">Not available.</p>';
    });
  }

  // Loads (or reloads) the page. It does not clear the message: a success message
  // from the action that caused the reload must stay visible.
  function load() {
    if (!ORDER_ID) {
      el.sub.textContent = "Open this page from My Account, choose an order, and then select Delivery, issues and returns.";
      return;
    }
    el.sub.textContent = "Loading your order…";
    return Promise.all([
      C.request(BASE + "/tracking"),
      C.request(BASE + "/delivery-preferences"),
      C.request(BASE + "/reschedule-requests"),
      C.request(BASE + "/issues"),
      C.request(BASE + "/returns"),
      C.request(BASE + "/proofs")
    ]).then(function (results) {
      if (!(results[0].ok && results[0].data && results[0].data.order)) {
        setLoadingFailed(results[0]);
        return;
      }
      state.tracking = results[0].data;
      state.prefs = results[1].ok ? results[1].data : null;
      state.reschedules = results[2].ok ? (results[2].data.requests || []) : [];
      state.issues = results[3].ok ? (results[3].data.issues || []) : [];
      state.returns = results[4].ok ? (results[4].data.returns || []) : [];
      state.proofs = results[5].ok ? (results[5].data.proofs || []) : [];
      renderAll();
    }).catch(function () {
      setLoadingFailed(null);
    });
  }

  // ---------- rendering ----------

  function renderAll() {
    var order = state.tracking.order;
    var parcels = state.tracking.parcels || [];
    document.title = "Order " + order.orderNumber + " | Rabbora Living";
    el.title.textContent = "Order " + order.orderNumber;
    el.sub.textContent = order.statusLabel + " · " + parcels.length + (parcels.length === 1 ? " parcel" : " parcels");
    renderParcels(parcels);
    renderProofs(parcels);
    renderMaps(parcels);
    renderPreferences();
    renderReschedules(parcels);
    renderIssues(parcels);
    renderReturns(order);
  }

  function renderParcels(parcels) {
    if (!parcels.length) {
      el.parcels.innerHTML = '<p class="req-muted">Your parcels will appear here once they are booked.</p>';
      return;
    }
    el.parcels.innerHTML = parcels.map(function (p) {
      var meta = [];
      if (p.courier && p.courier.name) meta.push("Courier: " + (p.courier.name === "other" && p.courier.otherName ? p.courier.otherName : p.courier.name));
      if (p.trackingNumber) meta.push("Tracking number: " + p.trackingNumber);
      if (p.estimatedDeliveryDate) meta.push("Estimated delivery: " + dateText(p.estimatedDeliveryDate));
      if (p.deliveredAt) meta.push("Delivered: " + dateText(p.deliveredAt));
      return '<article class="req-item">' +
        '<div class="req-item__head"><h3 class="req-item__title">' + esc(parcelName(p.parcelNumber)) + "</h3>" +
        badge(p.statusLabel || p.status, p.status === "delivered" ? "done" : "warn") + "</div>" +
        (meta.length ? '<p class="req-item__meta">' + meta.map(esc).join(" · ") + "</p>" : "") +
        "</article>";
    }).join("");
  }

  function revokeImages() {
    objectUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    objectUrls = [];
  }

  function renderProofs(parcels) {
    revokeImages();
    if (!state.proofs.length) {
      el.proofs.innerHTML = '<p class="req-muted">No proof of delivery has been added yet.</p>';
      return;
    }
    var KIND = { photo: "Delivery photo", signature: "Signature" };
    el.proofs.innerHTML = state.proofs.map(function (p, i) {
      return '<figure class="req-proof" data-proof-index="' + i + '">' +
        '<div class="req-proof__slot" aria-busy="true"><p class="req-muted">Loading image…</p></div>' +
        '<figcaption>' + esc(KIND[p.kind] || p.kind) + " · " + esc(parcelName(p.parcelNumber)) +
        (p.createdAt ? " · " + esc(dateText(p.createdAt)) : "") + "</figcaption></figure>";
    }).join("");
    state.proofs.forEach(function (p, i) {
      var path = BASE + "/parcels/" + encodeURIComponent(p.parcelNumber) + "/proof/" + encodeURIComponent(p.kind);
      fetch(api.url(path), { credentials: "include", cache: "no-store" }).then(function (res) {
        if (!res.ok) throw new Error("proof");
        return res.blob();
      }).then(function (blob) {
        if (!blob.type || blob.type.indexOf("image/") !== 0) throw new Error("type");
        var url = URL.createObjectURL(blob);
        objectUrls.push(url);
        var fig = el.proofs.querySelector('[data-proof-index="' + i + '"] .req-proof__slot');
        if (!fig) return;
        var img = document.createElement("img");
        img.alt = (p.kind === "photo" ? "Delivery photo" : "Customer signature") + " for " + parcelName(p.parcelNumber);
        img.src = url;
        fig.setAttribute("aria-busy", "false");
        fig.innerHTML = "";
        fig.appendChild(img);
      }).catch(function () {
        var fig = el.proofs.querySelector('[data-proof-index="' + i + '"] .req-proof__slot');
        if (fig) { fig.setAttribute("aria-busy", "false"); fig.innerHTML = '<p class="req-muted">This image could not be loaded right now.</p>'; }
      });
    });
  }

  function renderMaps(parcels) {
    var eligible = parcels.filter(function (p) { return p.liveMap === true && p.status === "out_for_delivery"; });
    if (!eligible.length) {
      el.maps.innerHTML = '<p class="req-muted">A live map appears here when a parcel is out for delivery and your courier shares its verified location. No position is shown otherwise.</p>';
      return;
    }
    el.maps.innerHTML = eligible.map(function (p) {
      return '<article class="req-item"><div class="req-item__head"><h3 class="req-item__title">' + esc(parcelName(p.parcelNumber)) +
        '</h3></div><div class="req-item__actions"><button type="button" class="req-btn-small" data-map-parcel="' + esc(p.parcelNumber) +
        '" aria-expanded="false">Show live map</button></div><div class="req-map-body" hidden></div></article>';
    }).join("");
  }

  function renderPreferences() {
    var prefs = state.prefs;
    if (!prefs) {
      el.prefNote.textContent = "Delivery instructions are not available right now.";
      el.prefForm.hidden = true;
      return;
    }
    el.instructions.value = prefs.instructions || "";
    el.safePlace.value = prefs.safePlace || "";
    el.instructions.disabled = !prefs.editable;
    el.safePlace.disabled = !prefs.editable;
    el.prefSave.disabled = !prefs.editable;
    el.prefNote.textContent = prefs.editable
      ? "Tell us where to leave the parcel or how to reach you. You can change these until the order is dispatched."
      : "This order has been dispatched, so these instructions can no longer be changed.";
  }

  function renderReschedules(parcels) {
    var open = parcels.filter(function (p) { return PARCEL_CLOSED.indexOf(p.status) === -1; });
    if (!open.length) {
      el.rescheduleParcel.innerHTML = "";
      el.rescheduleForm.hidden = true;
    } else {
      el.rescheduleForm.hidden = false;
      el.rescheduleParcel.innerHTML = open.map(function (p) {
        return '<option value="' + esc(p.parcelNumber) + '">' + esc(parcelName(p.parcelNumber) + " · " + p.statusLabel) + "</option>";
      }).join("");
      el.rescheduleDate.min = ymd(1);
      el.rescheduleDate.max = ymd(30);
    }
    if (!state.reschedules.length) {
      el.rescheduleList.innerHTML = '<p class="req-muted">You have not asked for any date changes.</p>';
      return;
    }
    el.rescheduleList.innerHTML = state.reschedules.map(function (r) {
      return '<article class="req-item"><div class="req-item__head"><h4 class="req-item__title">' + esc(parcelName(r.parcelNumber)) +
        " · " + esc(dateText(r.requestedDate)) + "</h4>" + badge(RESCHEDULE_LABEL[r.status] || r.status, RESCHEDULE_TONE[r.status]) + "</div>" +
        (r.adminNote ? '<p class="req-item__body">' + esc(r.adminNote) + "</p>" : "") +
        (r.status === "requested"
          ? '<div class="req-item__actions"><button type="button" class="req-btn-small" data-cancel-reschedule="' + esc(r.id) + '">Cancel this request</button></div>'
          : "") + "</article>";
    }).join("");
  }

  function renderIssues(parcels) {
    var options = '<option value="">The whole order</option>' + parcels.map(function (p) {
      return '<option value="' + esc(p.parcelNumber) + '">' + esc(parcelName(p.parcelNumber)) + "</option>";
    }).join("");
    el.issueParcel.innerHTML = options;
    if (!state.issues.length) {
      el.issueList.innerHTML = '<p class="req-muted">You have not reported any problems for this order.</p>';
      return;
    }
    el.issueList.innerHTML = state.issues.map(function (i) {
      return '<article class="req-item"><div class="req-item__head"><h4 class="req-item__title">' + esc(CATEGORY_LABEL[i.category] || i.category) +
        (i.parcelNumber ? " · " + esc(parcelName(i.parcelNumber)) : "") + "</h4>" +
        badge(ISSUE_LABEL[i.status] || i.status, ISSUE_TONE[i.status]) + "</div>" +
        '<p class="req-item__meta">Reported ' + esc(dateText(i.createdAt)) + "</p>" +
        '<p class="req-item__body">' + esc(i.description) + "</p>" +
        (i.adminResolution ? '<p class="req-item__body"><strong>Our reply:</strong> ' + esc(i.adminResolution) + "</p>" : "") +
        '<div class="req-item__actions"><button type="button" class="req-btn-small" data-open-issue="' + esc(i.id) + '">Open conversation</button></div>' +
        "</article>";
    }).join("");
  }

  function renderReturns(order) {
    var delivered = order.status === "delivered";
    el.returnForm.hidden = !delivered;
    el.returnNote.textContent = delivered
      ? "Returns can be requested within 30 days of delivery. Only one return or replacement can be open at a time."
      : "Returns and replacements open once your order has been delivered.";
    if (!state.returns.length) {
      el.returnList.innerHTML = '<p class="req-muted">You have no returns or replacements for this order.</p>';
      return;
    }
    el.returnList.innerHTML = state.returns.map(function (r) {
      return '<article class="req-item"><div class="req-item__head"><h4 class="req-item__title">' + esc(RETURN_TYPE_LABEL[r.requestType] || r.requestType) +
        "</h4>" + badge(RETURN_LABEL[r.status] || r.status, RETURN_TONE[r.status]) + "</div>" +
        '<p class="req-item__meta">Requested ' + esc(dateText(r.createdAt)) +
        (r.courierTrackingNumber ? " · Return tracking number: " + esc(r.courierTrackingNumber) : "") + "</p>" +
        '<p class="req-item__body">' + esc(r.reason) + "</p>" +
        (r.adminNote ? '<p class="req-item__body"><strong>Our note:</strong> ' + esc(r.adminNote) + "</p>" : "") +
        "</article>";
    }).join("");
  }

  // ---------- actions ----------

  function setBusy(button, busy, idle) {
    button.disabled = busy;
    button.textContent = busy ? "Saving…" : idle;
  }

  el.prefForm.addEventListener("submit", function (event) {
    event.preventDefault();
    clearFlash();
    clearFieldErrors(el.prefForm);
    setBusy(el.prefSave, true, "Save instructions");
    C.request(BASE + "/delivery-preferences", {
      method: "PUT",
      body: { instructions: el.instructions.value, safePlace: el.safePlace.value }
    }).then(function (result) {
      setBusy(el.prefSave, false, "Save instructions");
      if (result.ok) { showFlash("Your delivery instructions have been saved."); return load(); }
      if (!showFieldErrors(el.prefForm, result)) fail(result, "We couldn't save your instructions.");
    });
  });

  el.rescheduleForm.addEventListener("submit", function (event) {
    event.preventDefault();
    clearFlash();
    clearFieldErrors(el.rescheduleForm);
    var parcel = el.rescheduleParcel.value;
    setBusy(el.rescheduleSave, true, "Request new date");
    C.request(BASE + "/parcels/" + encodeURIComponent(parcel) + "/reschedule-requests", {
      method: "POST",
      body: { requestedDate: el.rescheduleDate.value, customerNote: el.rescheduleNote.value }
    }).then(function (result) {
      setBusy(el.rescheduleSave, false, "Request new date");
      if (result.ok) { el.rescheduleDate.value = ""; el.rescheduleNote.value = ""; showFlash("Thank you. We will confirm your new date soon."); return load(); }
      if (!showFieldErrors(el.rescheduleForm, result)) fail(result, "We couldn't send your request.");
    });
  });

  el.issueForm.addEventListener("submit", function (event) {
    event.preventDefault();
    clearFlash();
    clearFieldErrors(el.issueForm);
    setBusy(el.issueSave, true, "Send report");
    var body = {
      category: el.issueCategory.value,
      description: el.issueDescription.value,
      clientToken: window.RabboraOrderSupport.token()
    };
    if (el.issueParcel.value) body.parcelNumber = Number(el.issueParcel.value);
    var photos = byId("reqIssueImages");
    window.RabboraOrderSupport.readImages(photos).then(function (attachments) {
      if (attachments.length) body.attachments = attachments;
      return C.request(BASE + "/issues", { method: "POST", body: body });
    }).then(function (result) {
      setBusy(el.issueSave, false, "Send report");
      if (result.ok) {
        el.issueForm.reset();
        showFlash("Thank you. We have received your report and will reply here.");
        return load();
      }
      if (!showFieldErrors(el.issueForm, result)) fail(result, "We couldn't send your report.");
    }).catch(function (err) {
      setBusy(el.issueSave, false, "Send report");
      showFlash(err && err.message ? err.message : "We couldn't send your report.", true);
    });
  });

  // A reply or status change made in the thread: refresh the list so the badge is current.
  document.addEventListener("rabbora:issue-changed", function () { load(); });

  el.returnForm.addEventListener("submit", function (event) {
    event.preventDefault();
    clearFlash();
    clearFieldErrors(el.returnForm);
    setBusy(el.returnSave, true, "Send request");
    C.request(BASE + "/returns", {
      method: "POST",
      body: { requestType: el.returnType.value, reason: el.returnReason.value }
    }).then(function (result) {
      setBusy(el.returnSave, false, "Send request");
      if (result.ok) { el.returnForm.reset(); showFlash("Your request has been sent. We will update its progress here."); return load(); }
      if (!showFieldErrors(el.returnForm, result)) fail(result, "We couldn't send your request.");
    });
  });

  // One delegated handler for buttons inside the lists.
  document.addEventListener("click", function (event) {
    var cancel = event.target.closest && event.target.closest("[data-cancel-reschedule]");
    if (cancel) {
      clearFlash();
      cancel.disabled = true;
      C.request(BASE + "/reschedule-requests/" + encodeURIComponent(cancel.getAttribute("data-cancel-reschedule")) + "/cancel", { method: "POST" })
        .then(function (result) {
          if (result.ok) { showFlash("Your date request has been cancelled."); return load(); }
          cancel.disabled = false;
          fail(result, "We couldn't cancel this request.");
        });
      return;
    }
    var mapButton = event.target.closest && event.target.closest("[data-map-parcel]");
    if (mapButton) showMap(mapButton);
  });

  function showMap(button) {
    var body = button.parentNode.parentNode.querySelector(".req-map-body");
    if (!body) return;
    if (!body.hidden) {
      body.hidden = true;
      body.innerHTML = "";
      button.setAttribute("aria-expanded", "false");
      return;
    }
    body.hidden = false;
    button.setAttribute("aria-expanded", "true");
    if (!window.RabboraParcelMap) {
      body.innerHTML = '<p class="req-muted">The map is not available on this page.</p>';
      return;
    }
    body.innerHTML = '<p class="req-muted">Loading map…</p>';
    var number = encodeURIComponent(button.getAttribute("data-map-parcel"));
    C.request(BASE + "/parcels/" + number + "/location").then(function (result) {
      if (!body.isConnected) return;
      if (!(result.ok && result.data && result.data.success)) {
        body.innerHTML = '<p class="req-muted">' + esc(C.errorMessage(result, "We couldn't load the map right now.")) + "</p>";
        return;
      }
      if (!result.data.available) {
        body.innerHTML = '<p class="req-muted">' + esc(result.data.message || "") + "</p>";
        return;
      }
      return window.RabboraParcelMap.show(body, result.data.position);
    }).catch(function () {
      if (body.isConnected) body.innerHTML = '<p class="req-muted">We couldn\'t load the map right now. Please try again later.</p>';
    });
  }

  window.addEventListener("pagehide", revokeImages);
  load();
})();