/*!
 * Rabbora Living — My order: saved instructions, delivery service and ratings
 * (Phase 4, features 4, 6 and 8). Loaded after order-requests.js.
 *
 * Uses ONLY these customer endpoints (each one checks the order belongs to the caller):
 *   GET  /api/orders/:id/tracking                              parcels and their status
 *   GET  /api/orders/:id/delivery-preferences                   order instructions + account suggestion
 *   GET  /api/orders/:id/delivery-options                       eligible services and the current choice
 *   PUT  /api/orders/:id/delivery-options                       { optionId } or { optionId: null }
 *   GET  /api/orders/:id/parcels/:n/feedback                    can this parcel be rated, and the rating
 *   POST /api/orders/:id/parcels/:n/feedback                    { rating, comment }
 *
 * Nothing on this page is invented: a service appears only when the server
 * returns it as eligible. A saved instruction is only copied into the form when
 * the customer presses the button, and it is stored on the order only when they save.
 */
(function () {
  "use strict";

  var C = window.RabboraCustomer;
  if (!C) return;

  var orderId = new URLSearchParams(window.location.search).get("order");
  if (!/^[1-9][0-9]{0,9}$/.test(orderId || "")) return;
  var BASE = "/orders/" + encodeURIComponent(orderId);

  function byId(id) { return document.getElementById(id); }
  function esc(v) { return C.escapeHtml(v == null ? "" : String(v)); }
  function pounds(pence) { return "£" + (Number(pence) / 100).toFixed(2); }

  var el = {
    suggest: byId("reqP4Suggest"),
    suggestBody: byId("reqP4SuggestBody"),
    useSaved: byId("reqP4UseSaved"),
    options: byId("reqP4Options"),
    optionsBody: byId("reqP4OptionsBody"),
    ratings: byId("reqP4Ratings"),
    ratingsBody: byId("reqP4RatingsBody")
  };
  if (!el.suggest || !el.options || !el.ratings) return;

  var savedSuggestion = null;

  // ---------- saved instructions ----------

  function loadSuggestion() {
    return C.request(BASE + "/delivery-preferences").then(function (result) {
      if (!(result.ok && result.data)) return;
      var prefs = result.data;
      savedSuggestion = prefs.suggestion || null;
      // Only offer the suggestion when this order has none of its own yet.
      if (!savedSuggestion || prefs.updatedAt) { el.suggest.hidden = true; return; }
      el.suggestBody.innerHTML =
        "<dl class=\"p4-facts\">" +
        (savedSuggestion.instructions ? "<dt>Instructions</dt><dd>" + esc(savedSuggestion.instructions) + "</dd>" : "") +
        (savedSuggestion.safePlace ? "<dt>Safe place</dt><dd>" + esc(savedSuggestion.safePlace) + "</dd>" : "") +
        "</dl>";
      el.suggest.hidden = false;
    });
  }

  el.useSaved.addEventListener("click", function () {
    if (!savedSuggestion) return;
    var instructions = byId("reqInstructions");
    var safePlace = byId("reqSafePlace");
    if (instructions) instructions.value = savedSuggestion.instructions || "";
    if (safePlace) safePlace.value = savedSuggestion.safePlace || "";
    var save = byId("reqPrefSave");
    if (save) save.focus();
  });

  // ---------- delivery service ----------

  function renderOptions(data) {
    var offered = data.options || [];
    var selected = data.selected;
    var locked = !data.editable;
    var choices = offered.map(function (o) {
      var checked = selected && selected.id === o.id ? " checked" : "";
      return '<label class="p4-option">' +
        '<input type="radio" name="p4Option" value="' + esc(o.id) + '"' + checked + (locked ? " disabled" : "") + " />" +
        '<span class="p4-option__text"><strong>' + esc(o.label) + "</strong> · " + esc(pounds(o.pricePence)) +
        (o.description ? '<span class="req-muted"> ' + esc(o.description) + "</span>" : "") + "</span></label>";
    }).join("");

    var summary = selected
      ? '<p class="req-muted">Chosen for this order: <strong>' + esc(selected.label) + "</strong> (" + esc(pounds(selected.pricePence)) + ").</p>"
      : '<p class="req-muted">No premium delivery service is chosen for this order.</p>';

    el.optionsBody.innerHTML =
      summary +
      (offered.length
        ? '<form id="p4OptionForm" class="req-form" novalidate>' +
            '<fieldset class="p4-options"><legend class="req-muted">Choose a delivery service</legend>' +
            '<label class="p4-option"><input type="radio" name="p4Option" value=""' + (selected ? "" : " checked") + (locked ? " disabled" : "") + " />" +
            "<span>No premium service</span></label>" + choices + "</fieldset>" +
            '<p class="req-muted">This price is added to your order total. You can change it until payment starts.</p>' +
            (locked
              ? '<p class="req-muted">This order has been dispatched, so the delivery service can no longer be changed.</p>'
              : '<div class="req-actions"><button type="submit" class="btn btn--forest" id="p4OptionSave">Save delivery service</button></div>') +
            '<p class="req-field__error p4-error" id="p4OptionError" role="alert" hidden></p>' +
          "</form>"
        : '<p class="req-muted">No premium delivery service is available for this order.</p>');
    el.options.hidden = false;
  }

  function loadOptions() {
    return C.request(BASE + "/delivery-options").then(function (result) {
      if (!(result.ok && result.data)) { el.options.hidden = true; return; }
      renderOptions(result.data);
    });
  }

  el.optionsBody.addEventListener("submit", function (event) {
    if (event.target.id !== "p4OptionForm") return;
    event.preventDefault();
    var form = event.target;
    var error = byId("p4OptionError");
    var save = byId("p4OptionSave");
    var picked = form.elements.p4Option ? form.elements.p4Option.value : "";
    var body = { optionId: picked === "" ? null : Number(picked) };
    if (save) save.disabled = true;
    C.request(BASE + "/delivery-options", { method: "PUT", body: body }).then(function (result) {
      if (save) save.disabled = false;
      if (result.ok && result.data) { renderOptions(result.data); return; }
      if (error) {
        error.textContent = (result.data && result.data.message) || "The delivery service could not be saved. Please try again.";
        error.hidden = false;
      }
    }).catch(function () {
      if (save) save.disabled = false;
      if (error) { error.textContent = "The delivery service could not be saved. Please try again."; error.hidden = false; }
    });
  });

  // ---------- ratings ----------

  function ratingCard(parcelNumber, state) {
    var head = '<h3 class="req-item__title">Parcel ' + esc(parcelNumber) + "</h3>";
    if (state.feedback) {
      return '<article class="req-item">' + head +
        '<p class="p4-stars" aria-label="Your rating: ' + esc(state.feedback.rating) + ' out of 5">' + stars(state.feedback.rating) + "</p>" +
        (state.feedback.comment ? '<p class="req-item__body">' + esc(state.feedback.comment) + "</p>" : "") +
        '<p class="req-muted">Thank you for rating this delivery.</p></article>';
    }
    if (!state.canRate) return "";
    var radios = [5, 4, 3, 2, 1].map(function (n) {
      return '<input type="radio" id="p4R' + esc(parcelNumber) + "_" + n + '" name="p4Rating' + esc(parcelNumber) + '" value="' + n + '" />' +
        '<label for="p4R' + esc(parcelNumber) + "_" + n + '" title="' + n + ' star' + (n === 1 ? "" : "s") + '">★</label>';
    }).join("");
    return '<article class="req-item">' + head +
      '<form class="req-form p4-rate" data-parcel="' + esc(parcelNumber) + '" novalidate>' +
        '<fieldset class="p4-stars-input"><legend>How was this delivery? (1 to 5 stars)</legend>' +
          '<div class="p4-stars-group">' + radios + "</div></fieldset>" +
        '<div class="req-field"><label for="p4C' + esc(parcelNumber) + '">Comment (optional)</label>' +
          '<textarea id="p4C' + esc(parcelNumber) + '" maxlength="1000" rows="2"></textarea></div>' +
        '<p class="req-field__error p4-error" role="alert" hidden></p>' +
        '<div class="req-actions"><button type="submit" class="btn btn--forest">Send rating</button></div>' +
      "</form></article>";
  }

  function stars(n) {
    var out = "";
    for (var i = 1; i <= 5; i++) out += i <= n ? "★" : "☆";
    return out;
  }

  function loadRatings() {
    return C.request(BASE + "/tracking").then(function (result) {
      if (!(result.ok && result.data)) { el.ratings.hidden = true; return; }
      var delivered = (result.data.parcels || []).filter(function (p) { return p.status === "delivered"; });
      if (!delivered.length) { el.ratings.hidden = true; return; }
      return Promise.all(delivered.map(function (p) {
        return C.request(BASE + "/parcels/" + encodeURIComponent(p.parcelNumber) + "/feedback").then(function (r) {
          return { parcelNumber: p.parcelNumber, state: r.ok && r.data ? r.data : null };
        });
      })).then(function (rows) {
        var cards = rows.filter(function (r) { return r.state; }).map(function (r) { return ratingCard(r.parcelNumber, r.state); }).filter(Boolean).join("");
        el.ratingsBody.innerHTML = cards || '<p class="req-muted">You have already rated your delivered parcels. Thank you.</p>';
        el.ratings.hidden = false;
      });
    });
  }

  el.ratingsBody.addEventListener("submit", function (event) {
    var form = event.target.closest ? event.target.closest("form.p4-rate") : null;
    if (!form) return;
    event.preventDefault();
    var parcel = form.getAttribute("data-parcel");
    var checked = form.querySelector("input[type=radio]:checked");
    var error = form.querySelector(".p4-error");
    var button = form.querySelector("button[type=submit]");
    if (!checked) {
      error.textContent = "Choose a rating from 1 to 5 stars.";
      error.hidden = false;
      return;
    }
    error.hidden = true;
    button.disabled = true;
    var comment = form.querySelector("textarea").value;
    C.request(BASE + "/parcels/" + encodeURIComponent(parcel) + "/feedback", {
      method: "POST",
      body: { rating: Number(checked.value), comment: comment }
    }).then(function (result) {
      button.disabled = false;
      if (result.ok) return loadRatings();
      error.textContent = (result.data && result.data.message) || "Your rating could not be sent. Please try again.";
      error.hidden = false;
    }).catch(function () {
      button.disabled = false;
      error.textContent = "Your rating could not be sent. Please try again.";
      error.hidden = false;
    });
  });

  // Start: each section shows itself only when there is something to show.
  loadSuggestion();
  loadOptions();
  loadRatings();
})();