/*!
 * Rabbora Living — order shipments (admin/orders.html, Part 2).
 * Opened by the "Manage shipments" buttons in orders.js. Uses ONLY the
 * Part 1 admin endpoints (backend/routes/admin.js, behind requireAdmin):
 *   GET   /api/admin/couriers
 *   GET   /api/admin/orders/:orderId/tracking
 *   POST  /api/admin/orders/:orderId/parcels                    { courierCode, courierOtherName, trackingNumber,
 *                                                                 trackingUrl, estimatedDeliveryDate, deliveryNotes }
 *   PATCH /api/admin/orders/:orderId/parcels/:parcelId          the same fields (the status is NOT changed here)
 *   POST  /api/admin/orders/:orderId/parcels/:parcelId/status   { status, description, location }
 *   POST  /api/admin/orders/:orderId/parcels/:parcelId/events   { description, location }
 * The backend checks every rule again (409 for closed orders and
 * impossible status moves). The checks here only help the admin.
 * After a status change it sends "rabbora:order-tracking-changed" so the
 * order list and the open order stay in step.
 */
(function () {
  "use strict";

  var A = window.RabboraAdmin;
  var panel = document.getElementById("shipmentPanel");
  if (!A || !panel) return;

  // Same parcel statuses as backend/services/orderTrackingService.js.
  var STATUSES = [
    { code: "order_placed", label: "Order received", tone: "neutral" },
    { code: "order_confirmed", label: "Order confirmed", tone: "neutral" },
    { code: "processing", label: "Processing", tone: "neutral" },
    { code: "packed", label: "Packed", tone: "neutral" },
    { code: "dispatched", label: "Dispatched", tone: "warn" },
    { code: "in_transit", label: "In transit", tone: "warn" },
    { code: "out_for_delivery", label: "Out for delivery", tone: "warn" },
    { code: "delivery_attempted", label: "Delivery attempted", tone: "danger" },
    { code: "delivered", label: "Delivered", tone: "ok" },
    { code: "delayed", label: "Delayed", tone: "danger" },
    { code: "cancelled", label: "Cancelled", tone: "off" },
    { code: "returned", label: "Returned to sender", tone: "danger" }
  ];
  var STATUS_BY_CODE = {};
  STATUSES.forEach(function (s) { STATUS_BY_CODE[s.code] = s; });

  // The normal journey, in order. Cancelled and returned are not on it.
  var STAGES = ["order_placed", "order_confirmed", "processing", "packed", "dispatched", "in_transit", "out_for_delivery", "delivered"];

  var ORDER_LABELS = { pending: "Pending", confirmed: "Confirmed", processing: "Processing", shipped: "Shipped", delivered: "Delivered", cancelled: "Cancelled", refunded: "Refunded" };
  var ORDER_TONE = { pending: "warn", confirmed: "neutral", processing: "neutral", shipped: "ok", delivered: "ok", cancelled: "off", refunded: "off" };
  var CLOSED_ORDER = ["cancelled", "refunded"];
  var TRACKING_NUMBER_PATTERN = /^[A-Z0-9-]{4,40}$/;

  var state = {
    orderId: null,
    orderNumber: "",
    orderStatus: "",
    closed: false,
    parcels: [],
    progress: null,
    couriers: null,
    loading: false,
    loadError: "",
    showNew: false,
    flash: null,
    requestId: 0
  };

  // ---------------------------------------------------------------
  // Rules (same as the backend; used only to guide the admin)
  // ---------------------------------------------------------------

  function stageRank(code) {
    return STAGES.indexOf(code);
  }

  // Returns null when a parcel may move from `from` to `to`, otherwise the reason.
  // Guidance only: the server applies the same rules and has the final say.
  // For a delayed parcel the server knows the last stage, so this does not
  // block a resume; the server will reject an impossible one.
  function transitionProblem(from, to) {
    if (!STATUS_BY_CODE[to]) return "Choose a valid status.";
    if (from === to) return "The parcel is already in this status.";
    if (from === "cancelled" || from === "returned") return "This parcel is closed, so its status cannot change.";
    if (to === "delayed") return from === "delivered" ? "A delivered parcel cannot be marked delayed." : null;
    if (to === "cancelled") {
      return stageRank(from === "delivery_attempted" ? "out_for_delivery" : from) <= stageRank("processing")
        ? null : "A parcel can only be cancelled before it is dispatched.";
    }
    if (to === "returned") {
      return from === "delivered" || from === "delivery_attempted" ? null
        : "A parcel can only be marked returned after it is delivered or a delivery was attempted.";
    }
    if (to === "delivery_attempted") {
      return from === "out_for_delivery" || from === "delayed" ? null
        : "A delivery can only be attempted while the parcel is out for delivery.";
    }
    if (from === "delayed") return null;
    if (from === "delivery_attempted" && to === "out_for_delivery") return null;
    var fromRank = from === "delivery_attempted" ? stageRank("out_for_delivery") : stageRank(from);
    if (stageRank(to) <= fromRank) return "A parcel cannot move backwards.";
    return null;
  }

  function isRealDate(value) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    var d = new Date(value + "T00:00:00Z");
    return !isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
  }

  function isHttpsLink(value) {
    if (value.length > 500) return false;
    try {
      var url = new URL(value);
      return url.protocol === "https:" && !url.username && !url.password;
    } catch (err) {
      return false;
    }
  }

  function findCourier(code) {
    var list = state.couriers || [];
    for (var i = 0; i < list.length; i++) if (list[i].code === code) return list[i];
    return null;
  }

  // Field messages for the parcel form (keys are the field names).
  function validateParcel(v) {
    var errors = {};
    if (!v.courierCode || !findCourier(v.courierCode)) errors.courierCode = "Choose a courier from the list.";
    if (v.courierCode === "other" && (!v.courierOtherName || v.courierOtherName.length > 100)) {
      errors.courierOtherName = "Enter the courier name (up to 100 characters).";
    }
    if (v.trackingNumber && !TRACKING_NUMBER_PATTERN.test(v.trackingNumber.toUpperCase())) {
      errors.trackingNumber = "Use 4 to 40 letters, numbers or hyphens.";
    }
    if (v.trackingUrl && !isHttpsLink(v.trackingUrl)) errors.trackingUrl = "Use a full https:// link.";
    if (v.estimatedDeliveryDate && !isRealDate(v.estimatedDeliveryDate)) errors.estimatedDeliveryDate = "Use a real date.";
    if (v.deliveryNotes && v.deliveryNotes.length > 500) errors.deliveryNotes = "Use at most 500 characters.";
    return errors;
  }

  // Body sent to the backend. An empty text field clears that value.
  function parcelBody(v) {
    return {
      courierCode: v.courierCode,
      courierOtherName: v.courierCode === "other" ? v.courierOtherName : "",
      trackingNumber: v.trackingNumber.toUpperCase(),
      trackingUrl: v.trackingUrl,
      estimatedDeliveryDate: v.estimatedDeliveryDate,
      deliveryNotes: v.deliveryNotes
    };
  }

  // ---------------------------------------------------------------
  // Small view helpers
  // ---------------------------------------------------------------

  function esc(value) {
    return A.escapeHtml(value);
  }

  function statusBadge(code) {
    var s = STATUS_BY_CODE[code];
    if (!s) return '<span class="admin-badge admin-badge--neutral">' + esc(code) + "</span>";
    return '<span class="admin-badge admin-badge--' + s.tone + '">' + esc(s.label) + "</span>";
  }

  function orderBadge(code) {
    return '<span class="admin-badge admin-badge--' + (ORDER_TONE[code] || "neutral") + '">' + esc(ORDER_LABELS[code] || code) + "</span>";
  }

  function dayLabel(value) {
    if (!value) return "";
    var d = new Date(value + "T12:00:00");
    return isNaN(d.getTime()) ? value : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  }

  function dateTime(value) {
    return value ? A.formatDate(value) : "";
  }

  function readValues(form) {
    var out = {};
    var fields = form.querySelectorAll("[name]");
    for (var i = 0; i < fields.length; i++) out[fields[i].name] = String(fields[i].value || "").trim();
    return out;
  }

  // One labelled field. Errors are shown in .admin-error (see A.showErrors).
  function fieldHtml(name, id, label, control, hint, wrapClass, hidden) {
    return (
      '<div class="admin-field ' + (wrapClass || "") + '" data-field="' + name + '"' + (hidden ? " hidden" : "") + ">" +
        '<label class="admin-label" for="' + id + '">' + esc(label) + "</label>" +
        control +
        (hint ? '<span class="admin-hint">' + esc(hint) + "</span>" : "") +
        '<span class="admin-error" hidden></span>' +
      "</div>"
    );
  }

  function courierSelect(id, selected) {
    var options = '<option value="">Choose a courier…</option>' + (state.couriers || []).map(function (c) {
      return '<option value="' + esc(c.code) + '"' + (c.code === selected ? " selected" : "") + ">" + esc(c.name) + "</option>";
    }).join("");
    return '<select class="admin-input" id="' + id + '" name="courierCode">' + options + "</select>";
  }

  function textInput(id, name, value, max, attrs) {
    return '<input class="admin-input" id="' + id + '" name="' + name + '" type="text" maxlength="' + max + '" value="' + esc(value || "") + '" ' + (attrs || "") + " />";
  }

  // The "courier name" field only shows for the Other courier.
  function otherField(prefix, value, hidden) {
    return fieldHtml("courierOtherName", prefix + "-other", "Courier name", textInput(prefix + "-other", "courierOtherName", value, 100, 'autocomplete="off"'), "Required for Other: the name of the courier.", "ot-other", hidden);
  }

  // ---------------------------------------------------------------
  // Panel content
  // ---------------------------------------------------------------

  function headHtml() {
    return (
      '<div class="ot-head">' +
        '<div class="ot-head__text">' +
          '<p class="admin-eyebrow">Shipments</p>' +
          '<h2 class="admin-panel__title ot-head__title" id="otTitle" tabindex="-1">Order ' + esc(state.orderNumber || "") + " " +
            (state.orderStatus ? orderBadge(state.orderStatus) : "") + "</h2>" +
          '<p class="admin-hint">An order can have several parcels. Each parcel has its own courier, tracking number and history.</p>' +
          '<p class="ot-notice" role="note"><strong>Tracking updates are added manually.</strong> There is no live courier feed. ' +
            "A parcel shows only the statuses staff record here, and customers see the same updates on their tracking page.</p>" +
        "</div>" +
        '<div class="ot-head__actions">' +
          '<button type="button" class="admin-btn admin-btn--primary" data-ot="new"' + (state.closed || state.loading || state.loadError ? " disabled" : "") +
            ' aria-expanded="' + (state.showNew ? "true" : "false") + '">Add shipment</button>' +
          '<button type="button" class="admin-btn admin-btn--ghost" data-ot="close">Close</button>' +
        "</div>" +
      "</div>"
    );
  }

  function flashHtml() {
    var f = state.flash;
    return (
      '<p class="admin-flash ot-flash' + (f ? " admin-flash--" + f.kind : "") + '" data-ot-flash role="status" aria-live="polite"' +
        (f ? "" : " hidden") + ">" + (f ? esc(f.text) : "") + "</p>"
    );
  }

  function closedNoticeHtml() {
    if (!state.closed) return "";
    return (
      '<p class="ot-notice" role="note">This order is ' + esc((ORDER_LABELS[state.orderStatus] || state.orderStatus).toLowerCase()) +
      ". New parcels can’t be added and parcel statuses can’t change. Tracking history can still be read.</p>"
    );
  }

  function summaryHtml(p) {
    var items = [
      ["Parcels", p.parcelCount],
      ["Delivered", p.delivered],
      ["Open", p.open],
      ["Cancelled", p.cancelled],
      ["Returned", p.returned]
    ];
    return (
      '<dl class="ot-summary">' + items.map(function (item) {
        return '<div class="ot-summary__item"><dt>' + esc(item[0]) + '</dt><dd>' + esc(item[1]) + "</dd></div>";
      }).join("") + "</dl>"
    );
  }

  function newFormHtml() {
    return (
      '<section class="ot-new" aria-labelledby="otNewTitle">' +
        '<form class="ot-form" data-ot-form="create" novalidate>' +
          '<h3 class="ot-subhead" id="otNewTitle">New shipment</h3>' +
          '<div class="ot-form__grid">' +
            fieldHtml("courierCode", "ot-new-courier", "Courier", courierSelect("ot-new-courier", ""), "") +
            otherField("ot-new", "", true) +
            fieldHtml("trackingNumber", "ot-new-tracking", "Tracking number", textInput("ot-new-tracking", "trackingNumber", "", 40, 'autocomplete="off" placeholder="e.g. AB123456789GB"'), "Optional now. Letters, numbers and hyphens, 4 to 40 characters.") +
            fieldHtml("trackingUrl", "ot-new-url", "Tracking link", textInput("ot-new-url", "trackingUrl", "", 500, 'inputmode="url" placeholder="https://"'), "Optional. Must start with https://") +
            fieldHtml("estimatedDeliveryDate", "ot-new-date", "Estimated delivery date", '<input class="admin-input" id="ot-new-date" name="estimatedDeliveryDate" type="date" />', "Optional.") +
            fieldHtml("deliveryNotes", "ot-new-notes", "Delivery notes", '<textarea class="admin-textarea" id="ot-new-notes" name="deliveryNotes" rows="2" maxlength="500"></textarea>', "Optional. Up to 500 characters.", "admin-field--wide") +
          "</div>" +
          '<p class="ot-hint">The dispatch date is recorded automatically when the parcel status changes to Dispatched.</p>' +
          '<div class="ot-form__actions">' +
            '<button type="submit" class="admin-btn admin-btn--primary">Save shipment</button>' +
            '<button type="button" class="admin-btn admin-btn--ghost" data-ot="cancel-new">Cancel</button>' +
          "</div>" +
        "</form>" +
      "</section>"
    );
  }

  function statusOptions(current) {
    return '<option value="">Choose a status…</option>' + STATUSES.map(function (s) {
      var problem = transitionProblem(current, s.code);
      return '<option value="' + s.code + '"' + (problem ? ' disabled title="' + esc(problem) + '"' : "") + ">" + esc(s.label) + "</option>";
    }).join("");
  }

  function statusFormHtml(p) {
    var id = "ot-" + p.id;
    return (
      '<form class="ot-form ot-form--status" data-ot-form="status" data-parcel="' + p.id + '" novalidate>' +
        '<div class="ot-form__grid">' +
          fieldHtml("status", id + "-status", "Update status", '<select class="admin-input" id="' + id + '-status" name="status">' + statusOptions(p.status) + "</select>", "Greyed-out options can’t be chosen from the current status.") +
          fieldHtml("description", id + "-desc", "Note for the history (optional)", textInput(id + "-desc", "description", "", 300, 'autocomplete="off"'), "") +
          fieldHtml("location", id + "-loc", "Location (optional)", textInput(id + "-loc", "location", "", 120, 'autocomplete="off"'), "") +
        "</div>" +
        '<div class="ot-form__actions"><button type="submit" class="admin-btn admin-btn--primary">Save status</button></div>' +
      "</form>"
    );
  }

  function detailsFormHtml(p) {
    var id = "ot-" + p.id + "-edit";
    var courierCode = p.courier.code;
    return (
      '<form class="ot-form" data-ot-form="details" data-parcel="' + p.id + '" novalidate>' +
        '<div class="ot-form__grid">' +
          fieldHtml("courierCode", id + "-courier", "Courier", courierSelect(id + "-courier", courierCode), "") +
          otherField(id, p.courier.otherName || "", courierCode !== "other") +
          fieldHtml("trackingNumber", id + "-tracking", "Tracking number", textInput(id + "-tracking", "trackingNumber", p.trackingNumber || "", 40, 'autocomplete="off"'), "Clear the box to remove the number.") +
          fieldHtml("trackingUrl", id + "-url", "Tracking link", textInput(id + "-url", "trackingUrl", p.trackingUrl || "", 500, 'inputmode="url"'), "Must start with https://. Clear the box to remove it.") +
          fieldHtml("estimatedDeliveryDate", id + "-date", "Estimated delivery date", '<input class="admin-input" id="' + id + '-date" name="estimatedDeliveryDate" type="date" value="' + esc(p.estimatedDeliveryDate || "") + '" />', "") +
          fieldHtml("deliveryNotes", id + "-notes", "Delivery notes", '<textarea class="admin-textarea" id="' + id + '-notes" name="deliveryNotes" rows="2" maxlength="500">' + esc(p.deliveryNotes || "") + "</textarea>", "", "admin-field--wide") +
        "</div>" +
        '<div class="ot-form__actions"><button type="submit" class="admin-btn admin-btn--primary">Save details</button></div>' +
      "</form>"
    );
  }

  function noteFormHtml(p) {
    var id = "ot-" + p.id + "-note";
    return (
      '<form class="ot-form" data-ot-form="note" data-parcel="' + p.id + '" novalidate>' +
        '<div class="ot-form__grid">' +
          fieldHtml("description", id + "-desc", "Note", textInput(id + "-desc", "description", "", 300, 'autocomplete="off" placeholder="e.g. Left with neighbour"'), "Required. Up to 300 characters.") +
          fieldHtml("location", id + "-loc", "Location (optional)", textInput(id + "-loc", "location", "", 120, 'autocomplete="off"'), "") +
        "</div>" +
        '<div class="ot-form__actions"><button type="submit" class="admin-btn admin-btn--primary">Add note</button></div>' +
      "</form>"
    );
  }

  function factsHtml(p) {
    var link = p.trackingUrl && isHttpsLink(p.trackingUrl)
      ? '<a href="' + esc(p.trackingUrl) + '" target="_blank" rel="noopener noreferrer">Open courier tracking<span class="admin-sr"> (opens in a new tab)</span></a>'
      : '<span class="admin-muted">No link</span>';
    var courier = esc(p.courier.name) + (p.courier.otherName ? " (" + esc(p.courier.otherName) + ")" : "");
    return (
      '<dl class="ot-facts">' +
        "<div><dt>Courier</dt><dd>" + courier + "</dd></div>" +
        "<div><dt>Tracking number</dt><dd>" + (p.trackingNumber ? '<span class="admin-mono">' + esc(p.trackingNumber) + "</span>" : '<span class="admin-muted">Not added yet</span>') + "</dd></div>" +
        "<div><dt>Tracking link</dt><dd>" + link + "</dd></div>" +
        "<div><dt>Estimated delivery</dt><dd>" + (p.estimatedDeliveryDate ? esc(dayLabel(p.estimatedDeliveryDate)) : '<span class="admin-muted">—</span>') + "</dd></div>" +
        "<div><dt>Dispatched</dt><dd>" + (p.dispatchedAt ? esc(dateTime(p.dispatchedAt)) : '<span class="admin-muted">—</span>') + "</dd></div>" +
        "<div><dt>Delivered</dt><dd>" + (p.deliveredAt ? esc(dateTime(p.deliveredAt)) : '<span class="admin-muted">—</span>') + "</dd></div>" +
        (p.deliveryNotes ? '<div class="ot-facts__wide"><dt>Delivery notes</dt><dd>' + esc(p.deliveryNotes) + "</dd></div>" : "") +
      "</dl>"
    );
  }

  function timelineHtml(events) {
    if (!events || !events.length) return '<p class="ot-muted">No history yet.</p>';
    return (
      '<ol class="ot-timeline">' + events.map(function (e) {
        return (
          '<li class="ot-timeline__item">' +
            '<span class="ot-timeline__dot" aria-hidden="true"></span>' +
            '<div class="ot-timeline__body">' +
              '<div class="ot-timeline__top">' + statusBadge(e.status) +
                '<time class="ot-timeline__time" datetime="' + esc(e.occurredAt || "") + '">' + esc(dateTime(e.occurredAt)) + "</time></div>" +
              (e.description ? '<p class="ot-timeline__text">' + esc(e.description) + "</p>" : "") +
              (e.location ? '<p class="ot-timeline__meta">Location: ' + esc(e.location) + "</p>" : "") +
              (e.source === "courier_api"
                ? '<p class="ot-timeline__meta"><span class="ot-source ot-source--courier">From courier</span> Received automatically from the courier.</p>'
                : '<p class="ot-timeline__meta"><span class="ot-source ot-source--manual">Entered manually</span> ' + (e.createdBy == null ? "Recorded by staff." : "Added by a staff member.") + "</p>") +
            "</div>" +
          "</li>"
        );
      }).join("") + "</ol>"
    );
  }

  // Plain wording for why a courier is not checked automatically.
  var COURIER_REASON = {
    "manual-only": "This courier has no automatic tracking. Updates are entered manually.",
    "switched-off": "Automatic courier tracking is switched off for this courier. Updates are entered manually.",
    "credentials-missing": "Courier credentials are not set up yet. Updates are entered manually.",
    "endpoint-missing": "The courier connection is not set up yet. Updates are entered manually.",
    "not-confirmed": "The courier connection has not been confirmed yet. Updates are entered manually."
  };

  function courierHtml(p) {
    return (
      '<p class="ot-muted">Courier tracking is <strong>not active</strong> for this parcel, so every update here is entered by staff.</p>' +
      '<div class="ot-courier-check">' +
        '<button type="button" class="admin-btn admin-btn--ghost admin-btn--sm" data-ot="courier-sync" data-parcel-id="' + esc(p.id) + '">Check courier for updates</button>' +
        '<p class="ot-muted ot-courier-check__note" id="ot-courier-note-' + esc(p.id) + '" role="status"></p>' +
      "</div>"
    );
  }

  function courierSyncMessage(result) {
    if (result.mode === "courier" && result.error) {
      return "The courier could not be reached (" + result.error + "). Nothing was changed. Try again later.";
    }
    if (result.mode === "courier") {
      return "Courier checked: " + (result.stored || 0) + " new update(s) added" + (result.skipped ? ", " + result.skipped + " skipped" : "") + ".";
    }
    return COURIER_REASON[result.reason] || "Courier tracking is not active. Updates are entered manually.";
  }

  function parcelHtml(p) {
    var closedParcel = p.status === "cancelled" || p.status === "returned";
    var statusPart;
    if (state.closed) {
      statusPart = '<p class="ot-muted">The order is closed, so this parcel’s status is locked.</p>';
    } else if (closedParcel) {
      statusPart = '<p class="ot-muted">This parcel is closed, so its status can’t change.</p>';
    } else {
      statusPart = statusFormHtml(p);
    }
    return (
      '<article class="ot-parcel" aria-labelledby="ot-parcel-' + p.id + '-title">' +
        '<header class="ot-parcel__head">' +
          '<div><h3 class="ot-parcel__title" id="ot-parcel-' + p.id + '-title">Parcel ' + esc(p.parcelNumber) + "</h3>" +
          '<p class="ot-parcel__courier">' + esc(p.courier.name) + "</p></div>" +
          statusBadge(p.status) +
        "</header>" +
        factsHtml(p) +
        '<div class="ot-parcel__section"><h4 class="ot-subhead">Update status</h4>' + statusPart + "</div>" +
        '<details class="ot-disclosure"><summary>Edit shipment details</summary>' + detailsFormHtml(p) + "</details>" +
        '<details class="ot-disclosure"><summary>Add a tracking note</summary>' + noteFormHtml(p) + "</details>" +
        '<div class="ot-parcel__section"><h4 class="ot-subhead">Courier updates</h4>' + courierHtml(p) + "</div>" +
        '<div class="ot-parcel__section"><h4 class="ot-subhead">Tracking history</h4>' + timelineHtml(p.events) + "</div>" +
      "</article>"
    );
  }

  function emptyHtml() {
    return (
      '<div class="ot-empty">' +
        '<p class="ot-empty__title">No shipments yet</p>' +
        '<p class="ot-muted">Add the first parcel when the order is packed or sent.</p>' +
      "</div>"
    );
  }

  function bodyHtml() {
    // First load: a spinner. Later reloads keep the shipments on screen and
    // show a small note, so nothing blanks out after a save.
    if (state.loading && !state.progress) {
      return '<p class="ot-loading" role="status"><span class="ot-spinner" aria-hidden="true"></span>Loading shipments…</p>';
    }
    if (state.loadError) {
      return (
        '<div class="ot-error" role="alert"><p>' + esc(state.loadError) + "</p>" +
        '<button type="button" class="admin-btn admin-btn--ghost admin-btn--sm" data-ot="retry">Try again</button></div>'
      );
    }
    var parts = [];
    if (state.loading) {
      parts.push('<p class="ot-loading ot-loading--inline" role="status"><span class="ot-spinner" aria-hidden="true"></span>Refreshing…</p>');
    }
    if (state.progress) parts.push(summaryHtml(state.progress));
    if (state.showNew && !state.closed) parts.push(newFormHtml());
    if (!state.parcels.length) {
      parts.push(emptyHtml());
    } else {
      parts.push('<div class="ot-parcels">' + state.parcels.map(parcelHtml).join("") + "</div>");
    }
    return parts.join("");
  }

  function render() {
    if (!state.orderId) {
      panel.innerHTML = "";
      return;
    }
    panel.innerHTML = headHtml() + flashHtml() + closedNoticeHtml() + bodyHtml();
  }

  // Shows a message without redrawing the forms, so typed text is kept.
  function setFlash(text, kind) {
    state.flash = text ? { text: text, kind: kind || "info" } : null;
    var el = panel.querySelector("[data-ot-flash]");
    if (!el) {
      render();
      return;
    }
    el.className = "admin-flash ot-flash" + (state.flash ? " admin-flash--" + state.flash.kind : "");
    el.textContent = state.flash ? state.flash.text : "";
    el.hidden = !state.flash;
  }

  // ---------------------------------------------------------------
  // Loading
  // ---------------------------------------------------------------

  function load() {
    if (!state.orderId) return Promise.resolve();
    var orderId = state.orderId;
    var request = ++state.requestId;
    state.loading = true;
    state.loadError = "";
    render();

    var couriersCall = state.couriers ? Promise.resolve(null) : A.request("/admin/couriers");
    var trackingCall = A.request("/admin/orders/" + encodeURIComponent(orderId) + "/tracking");

    return Promise.all([couriersCall, trackingCall]).then(function (results) {
      if (request !== state.requestId || orderId !== state.orderId) return;
      var couriersResult = results[0];
      var trackingResult = results[1];

      if (couriersResult && couriersResult.ok && couriersResult.data && Array.isArray(couriersResult.data.couriers)) {
        state.couriers = couriersResult.data.couriers;
      }
      if (trackingResult.ok && trackingResult.data && trackingResult.data.order) {
        var t = trackingResult.data;
        state.orderNumber = t.order.orderNumber;
        state.orderStatus = t.order.status;
        state.closed = CLOSED_ORDER.indexOf(t.order.status) !== -1;
        state.parcels = t.parcels || [];
        state.progress = t.progress || null;
      } else {
        state.loadError = A.errorMessage(trackingResult, "Shipments could not be loaded.");
      }
      if (!state.couriers && !state.loadError) {
        state.loadError = A.errorMessage(couriersResult, "The courier list could not be loaded.");
      }
      state.loading = false;
      render();
    });
  }

  function open(orderId) {
    if (state.orderId !== orderId) {
      state.showNew = false;
      state.flash = null;
      state.parcels = [];
      state.progress = null;
      state.orderNumber = "";
      state.orderStatus = "";
    }
    state.orderId = orderId;
    panel.hidden = false;
    load().then(function () {
      var title = document.getElementById("otTitle");
      if (title) title.focus({ preventScroll: true });
    });
    panel.scrollIntoView({ block: "start", behavior: "smooth" });
  }

  function close() {
    state.orderId = null;
    state.requestId += 1;
    state.flash = null;
    state.showNew = false;
    panel.hidden = true;
    panel.innerHTML = "";
  }

  function notifyOrderChanged() {
    var event;
    try {
      event = new CustomEvent("rabbora:order-tracking-changed", { detail: { orderId: state.orderId } });
    } catch (err) {
      event = document.createEvent("CustomEvent");
      event.initCustomEvent("rabbora:order-tracking-changed", false, false, { orderId: state.orderId });
    }
    window.dispatchEvent(event);
  }

  // A 409 means the order or parcel changed on the server: reload to match it.
  function failed(form, result, fallback) {
    A.showErrors(form, A.fieldErrors(result));
    setFlash(A.errorMessage(result, fallback), "error");
    if (result.status === 409) load();
  }

  function setBusy(form, busy) {
    var button = form.querySelector('button[type="submit"]');
    if (button) button.disabled = busy;
  }

  // ---------------------------------------------------------------
  // Saving
  // ---------------------------------------------------------------

  function base() {
    return "/admin/orders/" + encodeURIComponent(state.orderId);
  }

  // Asks the courier for updates on one parcel. Says plainly when nothing was checked.
  function courierSync(button) {
    var parcelId = button.getAttribute("data-parcel-id");
    var note = document.getElementById("ot-courier-note-" + parcelId);
    button.disabled = true;
    A.request(base() + "/parcels/" + encodeURIComponent(parcelId) + "/courier-sync", { method: "POST" }).then(function (result) {
      button.disabled = false;
      if (note) note.textContent = result.ok && result.data ? courierSyncMessage(result.data) : "The courier check could not be run.";
      if (result.ok && result.data && result.data.mode === "courier" && !result.data.error) load();
    });
  }

  function saveNew(form) {
    var v = readValues(form);
    if (!A.showErrors(form, validateParcel(v))) return;
    setBusy(form, true);
    A.request(base() + "/parcels", { method: "POST", body: parcelBody(v) }).then(function (result) {
      if (result.ok && result.data && result.data.parcel) {
        state.showNew = false;
        state.flash = { text: "Shipment added as parcel " + result.data.parcel.parcelNumber + ".", kind: "success" };
        load();
        notifyOrderChanged();
        return;
      }
      setBusy(form, false);
      failed(form, result, "The shipment could not be saved.");
    });
  }

  function saveDetails(form) {
    var v = readValues(form);
    if (!A.showErrors(form, validateParcel(v))) return;
    var parcelId = form.getAttribute("data-parcel");
    setBusy(form, true);
    A.request(base() + "/parcels/" + encodeURIComponent(parcelId), { method: "PATCH", body: parcelBody(v) }).then(function (result) {
      if (result.ok && result.data && result.data.parcel) {
        state.flash = { text: "Shipment details saved for parcel " + result.data.parcel.parcelNumber + ".", kind: "success" };
        load();
        return;
      }
      setBusy(form, false);
      failed(form, result, "The shipment details could not be saved.");
    });
  }

  function saveStatus(form) {
    var v = readValues(form);
    var parcelId = form.getAttribute("data-parcel");
    var current = null;
    state.parcels.forEach(function (p) { if (String(p.id) === parcelId) current = p; });
    var errors = {};
    if (!v.status) {
      errors.status = "Choose a status.";
    } else if (current) {
      var problem = transitionProblem(current.status, v.status);
      if (problem) errors.status = problem;
    }
    if (v.description.length > 300) errors.description = "Use at most 300 characters.";
    if (v.location.length > 120) errors.location = "Use at most 120 characters.";
    if (!A.showErrors(form, errors)) return;

    if (v.status === "cancelled" && !window.confirm("Cancel this parcel? The order will not be cancelled, and no stock or payment changes are made.")) return;
    if (v.status === "returned" && !window.confirm("Mark this parcel as returned? No refund is made and no stock is put back.")) return;

    setBusy(form, true);
    A.request(base() + "/parcels/" + encodeURIComponent(parcelId) + "/status", {
      method: "POST",
      body: { status: v.status, description: v.description, location: v.location }
    }).then(function (result) {
      if (result.ok && result.data && result.data.parcel) {
        var text = "Parcel " + result.data.parcel.parcelNumber + " is now " + (STATUS_BY_CODE[v.status] ? STATUS_BY_CODE[v.status].label.toLowerCase() : v.status) + ".";
        if (result.data.order && result.data.order.changed) {
          text += " The order is now " + (ORDER_LABELS[result.data.order.status] || result.data.order.status).toLowerCase() + ".";
        }
        state.flash = { text: text, kind: "success" };
        load();
        notifyOrderChanged();
        return;
      }
      setBusy(form, false);
      failed(form, result, "The status could not be changed.");
    });
  }

  function saveNote(form) {
    var v = readValues(form);
    var errors = {};
    if (!v.description) errors.description = "Write a short note.";
    else if (v.description.length > 300) errors.description = "Use at most 300 characters.";
    if (v.location.length > 120) errors.location = "Use at most 120 characters.";
    if (!A.showErrors(form, errors)) return;
    var parcelId = form.getAttribute("data-parcel");
    setBusy(form, true);
    A.request(base() + "/parcels/" + encodeURIComponent(parcelId) + "/events", {
      method: "POST",
      body: { description: v.description, location: v.location }
    }).then(function (result) {
      if (result.ok && result.data && result.data.event) {
        state.flash = { text: "Note added to the tracking history.", kind: "success" };
        load();
        return;
      }
      setBusy(form, false);
      failed(form, result, "The note could not be added.");
    });
  }

  // ---------------------------------------------------------------
  // Events
  // ---------------------------------------------------------------

  // "Manage shipments" buttons, in the order list and in the order details.
  document.addEventListener("click", function (event) {
    var opener = event.target.closest && event.target.closest("[data-manage-shipments]");
    if (!opener) return;
    var id = parseInt(opener.getAttribute("data-manage-shipments"), 10);
    if (id) open(id);
  });

  panel.addEventListener("click", function (event) {
    var button = event.target.closest && event.target.closest("[data-ot]");
    if (!button) return;
    var action = button.getAttribute("data-ot");
    if (action === "close") {
      close();
    } else if (action === "new") {
      state.showNew = true;
      render();
      var first = document.getElementById("ot-new-courier");
      if (first) first.focus();
    } else if (action === "cancel-new") {
      state.showNew = false;
      render();
    } else if (action === "retry") {
      load();
    } else if (action === "courier-sync") {
      courierSync(button);
    }
  });

  // Show or hide the "courier name" field when the courier changes.
  panel.addEventListener("change", function (event) {
    var target = event.target;
    if (!target || target.name !== "courierCode") return;
    var form = target.closest("form");
    var wrap = form && form.querySelector(".ot-other");
    if (wrap) wrap.hidden = target.value !== "other";
  });

  panel.addEventListener("submit", function (event) {
    var form = event.target;
    var kind = form.getAttribute && form.getAttribute("data-ot-form");
    if (!kind) return;
    event.preventDefault();
    if (kind === "create") saveNew(form);
    else if (kind === "details") saveDetails(form);
    else if (kind === "status") saveStatus(form);
    else if (kind === "note") saveNote(form);
  });
})();