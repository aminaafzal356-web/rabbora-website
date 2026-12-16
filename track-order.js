/*!
 * Rabbora Living — Track Your Order (track-order.html)
 * ---------------------------------------------------------------
 * POST /api/track-order { orderNumber, email }
 * The server checks both values together and gives the same answer for a
 * wrong order number, a wrong email, or both. This file only checks the
 * format (so the customer gets quick feedback), shows what the server
 * sends, and escapes all text before it goes into the page.
 *
 * Needs api-config.js (window.RabboraApi) loaded before this file.
 * Nothing is saved in the browser.
 */
(function () {
  "use strict";

  var ORDER_NUMBER_PATTERN = /^RB\d{6}-\d{1,10}$/;
  var EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  var NOT_FOUND_MESSAGE = "We couldn't find an order with those details. Check the order number and email address and try again.";

  var api = window.RabboraApi && typeof window.RabboraApi.request === "function" ? window.RabboraApi : null;

  // Wording for every status the server can send (same codes as the backend).
  var PARCEL_LABELS = {
    order_placed: "Order received",
    order_confirmed: "Confirmed",
    processing: "Processing",
    packed: "Packed",
    dispatched: "Dispatched",
    in_transit: "In transit",
    out_for_delivery: "Out for delivery",
    delivery_attempted: "Delivery attempted",
    delivered: "Delivered",
    delayed: "Delayed",
    cancelled: "Cancelled",
    returned: "Returned to sender"
  };

  var ORDER_LABELS = {
    pending: "Received",
    confirmed: "Confirmed",
    processing: "Processing",
    shipped: "Shipped",
    delivered: "Delivered",
    cancelled: "Cancelled",
    refunded: "Refunded"
  };

  // The journey shown as steps on each parcel, in order.
  var STAGES = [
    "order_placed",
    "order_confirmed",
    "processing",
    "packed",
    "dispatched",
    "in_transit",
    "out_for_delivery",
    "delivered"
  ];

  var CLOSED_NOTES = {
    cancelled: "This parcel has been cancelled.",
    returned: "This parcel has been returned to sender."
  };

  // Shown above the stages for parcels that need attention.
  var ATTENTION_NOTES = {
    delivery_attempted: "A delivery was attempted but could not be completed. Contact us if you have questions about the next delivery.",
    delayed: "This parcel is delayed. Contact us if you have questions."
  };

  var MANUAL_TRACKING_NOTE = "Tracking updates are added manually by Rabbora. Please check back for the latest delivery information.";

  var MONTHS = ["January", "February", "March", "April", "May", "June", "July",
    "August", "September", "October", "November", "December"];

  var form = document.getElementById("trackForm");
  if (!form) return;

  var orderInput = document.getElementById("trackOrderNumber");
  var emailInput = document.getElementById("trackEmail");
  var submitButton = document.getElementById("trackSubmit");
  var statusEl = document.getElementById("trackStatus");
  var results = document.getElementById("trackResults");
  var busy = false;
  // The order number and email of the last successful lookup. Kept only in
  // memory for the map button; never stored in the browser.
  var lastLookup = null;

  var FIELDS = {
    orderNumber: { input: orderInput, error: document.getElementById("trackOrderNumberError") },
    email: { input: emailInput, error: document.getElementById("trackEmailError") }
  };

  // ---------- helpers ----------

  function esc(text) {
    return String(text === null || text === undefined ? "" : text).replace(/[&<>"']/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c];
    });
  }

  function isHttpsLink(value) {
    return typeof value === "string" && /^https:\/\/[^\s]+$/i.test(value);
  }

  // Dates arrive as "2026-12-01" or "2026-12-01T14:30:00" (the server's own
  // clock, with no time zone), so they are read as written, not converted.
  function dayText(value) {
    var m = /^(\d{4})-(\d{2})-(\d{2})/.exec(value || "");
    if (!m) return "";
    return parseInt(m[3], 10) + " " + MONTHS[parseInt(m[2], 10) - 1] + " " + m[1];
  }

  function timeText(value) {
    var m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(value || "");
    if (!m) return "";
    return dayText(value) + ", " + m[4] + ":" + m[5];
  }

  function plural(count, word) {
    return count === 1 ? word : word + "s";
  }

  function toneOf(status) {
    if (status === "delivered") return "done";
    if (status === "cancelled" || status === "returned" || status === "refunded") return "closed";
    return "active";
  }

  // ---------- messages and states ----------

  function setStatus(text, kind) {
    statusEl.textContent = text || "";
    statusEl.classList.remove("is-error", "is-success");
    if (kind) statusEl.classList.add("is-" + kind);
  }

  function setBusy(isBusy) {
    busy = isBusy;
    submitButton.disabled = isBusy;
    submitButton.setAttribute("aria-busy", String(isBusy));
    submitButton.textContent = isBusy ? "Checking…" : "Track Order";
    results.setAttribute("aria-busy", String(isBusy));
  }

  function showFieldErrors(errors) {
    var first = null;
    Object.keys(FIELDS).forEach(function (field) {
      var message = errors[field] || "";
      FIELDS[field].error.textContent = message;
      FIELDS[field].input.setAttribute("aria-invalid", message ? "true" : "false");
      if (message && !first) first = FIELDS[field].input;
    });
    if (first) first.focus();
  }

  function loadingHtml() {
    return '<div class="track-loading" role="status">' +
      '<span class="track-spinner" aria-hidden="true"></span>' +
      "<span>Looking up your order…</span>" +
      "</div>";
  }

  function clearResults() {
    results.innerHTML = "";
  }

  function showError(message) {
    results.innerHTML = '<div class="track-error" role="alert"><p>' + esc(message) + "</p></div>";
  }

  // ---------- building the answer ----------

  function progressSentence(pr) {
    if (!pr || pr.parcelCount === 0) {
      return "Your order has been received. Shipment details will appear here once your parcels have been recorded.";
    }
    if (pr.allDelivered) {
      return "All " + pr.parcelCount + " " + plural(pr.parcelCount, "parcel") + " delivered.";
    }
    var parts = [];
    if (pr.delivered) {
      parts.push(pr.delivered + " of " + pr.parcelCount + " " + plural(pr.parcelCount, "parcel") + " delivered.");
    }
    if (pr.open) parts.push(pr.open + " still to be delivered.");
    if (pr.cancelled) parts.push(pr.cancelled + " cancelled.");
    if (pr.returned) parts.push(pr.returned + " returned.");
    return parts.join(" ");
  }

  // Where a parcel sits on the stage list. An attempted delivery is still
  // "out for delivery"; a delayed parcel is shown at its last normal stage.
  function stageForDisplay(p) {
    if (p.status === "delivery_attempted") return "out_for_delivery";
    if (p.status === "delayed") {
      var last = (p.events || []).filter(function (e) { return STAGES.indexOf(e.status) !== -1; })[0];
      return last ? last.status : "";
    }
    return p.status;
  }

  function stagesHtml(status) {
    var current = STAGES.indexOf(status);
    var items = STAGES.map(function (code, i) {
      var cls = i < current ? "is-done" : (i === current ? "is-current" : "is-upcoming");
      return '<li class="track-stage ' + cls + '"' + (i === current ? ' aria-current="step"' : "") + ">" +
        '<span class="track-stage__dot" aria-hidden="true"></span>' +
        '<span class="track-stage__label">' + esc(PARCEL_LABELS[code]) + "</span>" +
        "</li>";
    }).join("");
    return '<ol class="track-stages" aria-label="Parcel progress">' + items + "</ol>";
  }

  function timelineHtml(events) {
    if (!events || !events.length) {
      return '<p class="track-muted">No updates have been recorded for this parcel yet.</p>';
    }
    var items = events.map(function (e, i) {
      return '<li class="track-timeline__item' + (i === 0 ? " is-latest" : "") + '">' +
        '<span class="track-timeline__dot" aria-hidden="true"></span>' +
        '<p class="track-timeline__top">' +
        '<span class="track-timeline__status">' + esc(e.statusLabel) + "</span>" +
        '<time class="track-timeline__time" datetime="' + esc(e.occurredAt) + '">' + esc(timeText(e.occurredAt)) + "</time>" +
        "</p>" +
        (e.location ? '<p class="track-timeline__place">' + esc(e.location) + "</p>" : "") +
        (e.description ? '<p class="track-timeline__text">' + esc(e.description) + "</p>" : "") +
        "</li>";
    }).join("");
    return '<ol class="track-timeline">' + items + "</ol>";
  }

  function factHtml(label, valueHtml) {
    return "<div><dt>" + esc(label) + "</dt><dd>" + valueHtml + "</dd></div>";
  }

  function parcelHtml(p, total) {
    var number = Number(p.parcelNumber);
    var closed = p.status === "cancelled" || p.status === "returned";
    var courierText = p.courier.otherName ? esc(p.courier.otherName) : esc(p.courier.name);
    var trackingNumber = p.trackingNumber ? esc(p.trackingNumber) : "Not yet available";
    var trackingLink = isHttpsLink(p.trackingUrl)
      ? '<a href="' + esc(p.trackingUrl) + '" target="_blank" rel="noopener noreferrer">Track with the courier</a>'
      : "";

    var facts = factHtml("Courier", courierText) +
      factHtml("Tracking number", trackingNumber);
    if (p.dispatchedAt) facts += factHtml("Dispatched", esc(dayText(p.dispatchedAt)));
    if (p.estimatedDeliveryDate) facts += factHtml("Estimated delivery", esc(dayText(p.estimatedDeliveryDate)));
    if (p.deliveredAt) facts += factHtml("Delivered", esc(dayText(p.deliveredAt)));

    return '<section class="track-parcel" aria-labelledby="parcel-' + number + '">' +
      '<header class="track-parcel__head">' +
      '<h3 class="track-parcel__title" id="parcel-' + number + '">Parcel ' + number +
      (total > 1 ? " of " + total : "") + "</h3>" +
      '<span class="track-badge track-badge--' + toneOf(p.status) + '">' + esc(p.statusLabel) + "</span>" +
      "</header>" +
      (closed
        ? '<p class="track-closed">' + esc(CLOSED_NOTES[p.status]) + " Contact us if you have any questions.</p>"
        : (ATTENTION_NOTES[p.status] ? '<p class="track-closed">' + esc(ATTENTION_NOTES[p.status]) + "</p>" : "") +
          stagesHtml(stageForDisplay(p))) +
      '<dl class="track-facts">' + facts + "</dl>" +
      (trackingLink ? '<p class="track-parcel__link">' + trackingLink + "</p>" : "") +
      // The map is offered only when the courier's live location feed is verified (p.liveMap)
      // and the parcel is out for delivery. It loads only when the customer opens it.
      (p.status === "out_for_delivery" && p.liveMap === true
        ? '<div class="track-map-block">' +
            '<button type="button" class="btn btn--outline-forest track-map__open" data-map-parcel="' + number +
            '" aria-expanded="false">Show map of last recorded position</button>' +
            '<div class="track-map__body" hidden></div>' +
          "</div>"
        : "") +
      '<h4 class="track-subhead">Tracking history</h4>' +
      timelineHtml(p.events) +
      "</section>";
  }

  function render(data) {
    var order = data.order;
    var parcels = data.parcels || [];
    var html = '<article class="track-summary" aria-labelledby="trackOrderTitle">' +
      '<p class="track-summary__eyebrow">Your order</p>' +
      '<h2 class="track-summary__title" id="trackOrderTitle" tabindex="-1">' + esc(order.orderNumber) + "</h2>" +
      '<dl class="track-summary__facts">' +
      factHtml("Placed", esc(dayText(order.placedAt))) +
      factHtml("Order status", '<span class="track-badge track-badge--' + toneOf(order.status) + '">' + esc(order.statusLabel) + "</span>") +
      "</dl>" +
      '<p class="track-summary__progress">' + esc(progressSentence(data.progress)) + "</p>" +
      "</article>";

    html += parcels.map(function (p) { return parcelHtml(p, parcels.length); }).join("");

    if (!parcels.length) {
      html += '<div class="track-empty"><p>Your order has been received. Shipment details will appear here once your parcels have been recorded.</p></div>';
    }

    if (parcels.length) html += '<p class="track-manual">' + esc(MANUAL_TRACKING_NOTE) + "</p>";
    html += '<p class="track-help">Questions about your order? <a href="contact.html">Contact us</a>.</p>';

    results.innerHTML = html;
    var heading = document.getElementById("trackOrderTitle");
    if (heading) heading.focus();
  }

  // ---------- form ----------

  function validate(orderNumber, email) {
    var errors = {};
    if (!orderNumber) {
      errors.orderNumber = "Please enter your order number.";
    } else if (orderNumber.length > 30 || !ORDER_NUMBER_PATTERN.test(orderNumber)) {
      errors.orderNumber = "Please check your order number. It starts with RB and is shown in your confirmation email.";
    }
    if (!email) {
      errors.email = "Please enter the email address used for this order.";
    } else if (email.length > 254 || !EMAIL_PATTERN.test(email)) {
      errors.email = "Please enter a valid email address.";
    }
    return errors;
  }

  function failed(result) {
    if (result.status === 400 && result.data && Array.isArray(result.data.errors)) {
      var fieldErrors = {};
      result.data.errors.forEach(function (e) {
        if (e && e.field && !fieldErrors[e.field]) fieldErrors[e.field] = e.message;
      });
      showFieldErrors(fieldErrors);
      setStatus("Please check the highlighted fields.", "error");
      clearResults();
      return;
    }
    var message;
    if (result.status === 404) {
      message = (result.data && result.data.message) || NOT_FOUND_MESSAGE;
    } else if (result.status === 429) {
      message = "Too many attempts. Please wait a few minutes and try again.";
    } else if (result.status === 0) {
      message = "We can't reach our system right now. Please check your connection and try again.";
    } else {
      message = "Something went wrong. Please try again in a moment.";
    }
    setStatus("", "");
    showError(message);
  }

  form.addEventListener("submit", function (event) {
    event.preventDefault();
    if (busy) return;

    var orderNumber = orderInput.value.trim().toUpperCase();
    var email = emailInput.value.trim().toLowerCase();
    var errors = validate(orderNumber, email);
    showFieldErrors(errors);
    if (Object.keys(errors).length) {
      setStatus("Please check the highlighted fields.", "error");
      clearResults();
      return;
    }
    if (!api) {
      setStatus("We can't check your order right now. Please try again later.", "error");
      return;
    }

    setStatus("", "");
    setBusy(true);
    results.innerHTML = loadingHtml();

    api.request("/track-order", {
      method: "POST",
      body: { orderNumber: orderNumber, email: email }
    }).then(function (result) {
      setBusy(false);
      if (result.ok && result.data && result.data.success) {
        setStatus("Your order details are below.", "success");
        lastLookup = { orderNumber: orderNumber, email: email };
        render(result.data);
        return;
      }
      failed(result);
    });
  });

  // ---------- live delivery map ----------
  // Opens the map for one parcel. The position is fetched only now, and the
  // map library loads only now. A second click hides the map again.
  function showMapFor(button) {
    var block = button.parentNode;
    var body = block.querySelector(".track-map__body");
    if (!body || !lastLookup || !api) return;

    if (!body.hidden) {
      body.hidden = true;
      button.setAttribute("aria-expanded", "false");
      return;
    }
    body.hidden = false;
    button.setAttribute("aria-expanded", "true");
    body.innerHTML = '<p class="track-muted">Loading map…</p>';

    api.request("/track-order/location", {
      method: "POST",
      body: {
        orderNumber: lastLookup.orderNumber,
        email: lastLookup.email,
        parcelNumber: Number(button.getAttribute("data-map-parcel"))
      }
    }).then(function (result) {
      if (!(result.ok && result.data && result.data.success)) {
        body.innerHTML = '<p class="track-muted">' + esc(
          (result.data && result.data.message) || "We couldn't load the map right now. Please try again later."
        ) + "</p>";
        return;
      }
      if (!result.data.available) {
        body.innerHTML = '<p class="track-muted">' + esc(result.data.message) + "</p>";
        return;
      }
      return window.RabboraParcelMap.show(body, result.data.position);
    }).catch(function () {
      body.innerHTML = '<p class="track-muted">We couldn\'t load the map right now. Please try again later.</p>';
    });
  }

  results.addEventListener("click", function (event) {
    var target = event.target;
    var button = target && target.closest ? target.closest("[data-map-parcel]") : null;
    if (!button) return;
    if (!window.RabboraParcelMap) {
      var body = button.parentNode.querySelector(".track-map__body");
      if (body) body.innerHTML = '<p class="track-muted">The map is not available on this page.</p>';
      return;
    }
    showMapFor(button);
  });

  // Clear a field's message as soon as the customer edits it.
  [orderInput, emailInput].forEach(function (input) {
    input.addEventListener("input", function () {
      var field = input === orderInput ? "orderNumber" : "email";
      FIELDS[field].error.textContent = "";
      input.setAttribute("aria-invalid", "false");
    });
  });

})();