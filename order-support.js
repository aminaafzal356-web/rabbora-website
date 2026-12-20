/*!
 * Rabbora Living — support requests on My order (Phase 4, Batch 1, feature 1).
 * Loaded by order-requests.html before order-requests.js.
 *
 * Shows one request with its thread, lets the customer reply, and lets the
 * customer attach up to three photos. Uses ONLY these customer endpoints
 * (each checks the order belongs to the caller):
 *   GET   /api/orders/:id/issues/:issueId                         the thread
 *   POST  /api/orders/:id/issues/:issueId/messages                { message, clientToken, attachments }
 *   GET   /api/orders/:id/issues/:issueId/attachments/:attachmentId   the image (login cookie)
 *
 * Internal notes never reach the page. Every value from the server is escaped.
 * Images are shown through short-lived blob: links released when the thread closes.
 * Photos are checked here for type and size only to help the customer; the
 * server checks the file bytes again.
 */
(function () {
  "use strict";

  var api = window.RabboraApi;
  var C = window.RabboraCustomer;
  if (!api || !C) return;

  var MAX_FILES = 3;
  var MAX_BYTES = 2 * 1024 * 1024;
  var TYPES = ["image/jpeg", "image/png", "image/webp"];
  var objectUrls = [];
  var current = null;

  function byId(id) { return document.getElementById(id); }

  var el = {
    card: byId("reqThreadCard"),
    title: byId("reqThreadTitle"),
    status: byId("reqThreadStatus"),
    thread: byId("reqThread"),
    closedNote: byId("reqThreadClosed"),
    replyForm: byId("reqReplyForm"),
    replyText: byId("reqReplyText"),
    replyImages: byId("reqReplyImages"),
    replyError: byId("reqReplyError"),
    replySave: byId("reqReplySave"),
    close: byId("reqThreadClose"),
    list: byId("reqIssueList")
  };
  if (!el.card || !el.thread) return;

  function esc(v) { return C.escapeHtml(v == null ? "" : String(v)); }

  // A random token for each submit, so a double click or a retry does not make a second record.
  function token() {
    var bytes = new Uint8Array(12);
    if (window.crypto && window.crypto.getRandomValues) window.crypto.getRandomValues(bytes);
    else for (var i = 0; i < bytes.length; i++) bytes[i] = Math.floor(Math.random() * 256);
    return Array.prototype.map.call(bytes, function (b) { return ("0" + b.toString(16)).slice(-2); }).join("");
  }

  function readOne(file) {
    return new Promise(function (resolve, reject) {
      if (TYPES.indexOf(file.type) === -1) return reject(new Error("Only JPEG, PNG or WebP photos can be attached."));
      if (file.size > MAX_BYTES) return reject(new Error("Each photo must be 2 MB or smaller."));
      var reader = new FileReader();
      reader.onload = function () { resolve({ dataUrl: reader.result }); };
      reader.onerror = function () { reject(new Error("The photo could not be read. Please choose it again.")); };
      reader.readAsDataURL(file);
    });
  }

  // Turns the chosen photos into { dataUrl } objects. Resolves to [] when none.
  function readImages(input) {
    var files = input && input.files ? Array.prototype.slice.call(input.files) : [];
    if (files.length > MAX_FILES) return Promise.reject(new Error("You can attach up to " + MAX_FILES + " photos."));
    return Promise.all(files.map(readOne));
  }

  function when(value) {
    var d = value ? new Date(value) : null;
    if (!d || isNaN(d.getTime())) return "";
    return d.toLocaleString("en-GB", { day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" });
  }

  function errorText(result, fallback) {
    if (result && result.data && Array.isArray(result.data.errors) && result.data.errors[0] && result.data.errors[0].message) {
      return result.data.errors[0].message;
    }
    if (result && result.data && result.data.message) return result.data.message;
    return fallback;
  }

  function revokeImages() {
    objectUrls.forEach(function (u) { URL.revokeObjectURL(u); });
    objectUrls = [];
  }

  // Loads each attached photo with the login cookie, then shows it as a blob: link.
  function loadImages(container) {
    var images = container.querySelectorAll("img[data-att-url]");
    Array.prototype.forEach.call(images, function (img) {
      fetch(api.url(img.getAttribute("data-att-url")), { credentials: "include", cache: "no-store" })
        .then(function (res) { return res.ok ? res.blob() : Promise.reject(new Error("not found")); })
        .then(function (blob) {
          var url = URL.createObjectURL(blob);
          objectUrls.push(url);
          img.src = url;
        })
        .catch(function () { img.alt = "This photo could not be shown."; img.classList.add("ost-att--failed"); });
    });
  }

  function messageHtml(m) {
    if (m.kind === "event") {
      return '<li class="ost-event"><span>' + esc(m.body) + (m.createdAt ? " · " + esc(when(m.createdAt)) : "") + "</span></li>";
    }
    var mine = m.from === "customer";
    var attachments = (m.attachments || []).map(function (a) {
      return '<img class="ost-att" data-att-url="' + esc(a.url) + '" alt="Photo you attached to this message" width="160" height="120" />';
    }).join("");
    return '<li class="ost-msg ' + (mine ? "ost-msg--you" : "ost-msg--support") + '">' +
      '<p class="ost-msg__head">' + (mine ? "You" : "Rabbora Living support") + (m.createdAt ? " · " + esc(when(m.createdAt)) : "") + "</p>" +
      '<p class="ost-msg__body">' + esc(m.body) + "</p>" +
      (attachments ? '<div class="ost-atts">' + attachments + "</div>" : "") +
      "</li>";
  }

  function render(issue) {
    el.title.textContent = (issue.categoryLabel || "Request") + (issue.parcelNumber ? " · Parcel " + issue.parcelNumber : "");
    el.status.textContent = issue.statusLabel || issue.status;
    el.status.className = "ost-status ost-status--" + issue.status;
    el.thread.innerHTML = (issue.messages || []).map(messageHtml).join("") ||
      '<li class="req-muted">There are no messages yet.</li>';
    el.replyForm.hidden = !issue.canReply;
    el.closedNote.hidden = !!issue.canReply;
    loadImages(el.thread);
  }

  function showError(message) {
    el.replyError.textContent = message;
    el.replyError.hidden = false;
  }

  function clearError() {
    el.replyError.textContent = "";
    el.replyError.hidden = true;
  }

  function changed() {
    document.dispatchEvent(new CustomEvent("rabbora:issue-changed", { detail: { orderId: current && current.orderId } }));
  }

  function open(orderId, issueId) {
    current = { orderId: orderId, issueId: issueId };
    el.card.hidden = false;
    el.thread.innerHTML = '<li class="req-muted">Loading&hellip;</li>';
    el.replyForm.hidden = true;
    el.closedNote.hidden = true;
    clearError();
    revokeImages();
    C.request("/orders/" + encodeURIComponent(orderId) + "/issues/" + encodeURIComponent(issueId)).then(function (result) {
      if (!(result.ok && result.data && result.data.issue)) {
        el.thread.innerHTML = '<li class="req-muted">' + esc(errorText(result, "This request could not be opened.")) + "</li>";
        return;
      }
      render(result.data.issue);
    }).catch(function () {
      el.thread.innerHTML = '<li class="req-muted">This request could not be opened. Please try again.</li>';
    });
    if (el.card.scrollIntoView) el.card.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  function closeThread() {
    current = null;
    revokeImages();
    el.card.hidden = true;
  }

  el.replyForm.addEventListener("submit", function (event) {
    event.preventDefault();
    if (!current) return;
    clearError();
    var text = el.replyText.value.trim();
    if (!text) return showError("Please write a message before sending.");
    if (text.length > 2000) return showError("Please keep your message to 2000 characters or fewer.");
    el.replySave.disabled = true;
    readImages(el.replyImages).then(function (attachments) {
      return C.request("/orders/" + encodeURIComponent(current.orderId) + "/issues/" + encodeURIComponent(current.issueId) + "/messages", {
        method: "POST",
        body: { message: text, clientToken: token(), attachments: attachments }
      });
    }).then(function (result) {
      el.replySave.disabled = false;
      if (result.ok && result.data && result.data.issue) {
        el.replyText.value = "";
        el.replyImages.value = "";
        render(result.data.issue);
        changed();
        return;
      }
      showError(errorText(result, "Your message could not be sent. Please try again."));
    }).catch(function (err) {
      el.replySave.disabled = false;
      showError(err && err.message ? err.message : "Your message could not be sent. Please try again.");
    });
  });

  // Opening a request from the list.
  if (el.list) {
    el.list.addEventListener("click", function (event) {
      var button = event.target.closest ? event.target.closest("[data-open-issue]") : null;
      if (!button) return;
      var orderId = new URLSearchParams(window.location.search).get("order");
      if (!/^[1-9][0-9]{0,9}$/.test(orderId || "")) return;
      open(orderId, button.getAttribute("data-open-issue"));
    });
  }
  el.close.addEventListener("click", closeThread);

  window.RabboraOrderSupport = { readImages: readImages, token: token, open: open, closeThread: closeThread };
})();