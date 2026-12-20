/*!
 * Rabbora Living — account: delivery settings and SMS consent (Phase 4, features 4 and 5).
 * Lives in the "Delivery settings" tab of account.html.
 *
 * Uses ONLY the signed-in customer's own endpoints:
 *   GET  /api/customer-account/delivery-preferences
 *   PUT  /api/customer-account/delivery-preferences      { instructions, safePlace }
 *   GET  /api/customer-account/sms
 *   POST /api/customer-account/sms/consent               { phone, consent: true }
 *   POST /api/customer-account/sms/withdraw
 *
 * Saving here does not change orders that are already placed. SMS is only ever
 * turned on by the customer's own tick, and the page says plainly when SMS is not
 * set up on the server, so nothing looks sent when it is not.
 */
(function () {
  "use strict";

  var C = window.RabboraCustomer;
  if (!C) return;

  function byId(id) { return document.getElementById(id); }
  function esc(v) { return C.escapeHtml(v == null ? "" : String(v)); }

  var el = {
    tab: document.querySelector('[data-account-tab="delivery"]'),
    prefForm: byId("accountDeliveryPrefForm"),
    instructions: byId("accountDeliveryInstructions"),
    safePlace: byId("accountDeliverySafePlace"),
    prefSave: byId("accountDeliveryPrefSave"),
    prefMessage: byId("accountDeliveryPrefMessage"),
    smsStatus: byId("accountSmsStatus"),
    smsForm: byId("accountSmsForm"),
    smsPhone: byId("accountSmsPhone"),
    smsConsent: byId("accountSmsConsent"),
    smsSave: byId("accountSmsSave"),
    smsWithdraw: byId("accountSmsWithdraw"),
    smsMessage: byId("accountSmsMessage")
  };
  if (!el.prefForm || !el.smsForm) return;

  // loaded: both lists were shown successfully. loading: a request is running now.
  // A failed load is not marked as loaded, so opening the tab again tries once more.
  var loaded = false;
  var loading = false;

  function setMessage(node, text, isError) {
    node.textContent = text || "";
    node.hidden = !text;
    node.classList.toggle("is-error", !!isError);
  }

  function errorText(result, fallback) {
    if (result && result.data && Array.isArray(result.data.errors) && result.data.errors[0] && result.data.errors[0].message) {
      return result.data.errors[0].message;
    }
    if (result && result.data && result.data.message) return result.data.message;
    return fallback;
  }

  function when(value) {
    var d = value ? new Date(value) : null;
    if (!d || isNaN(d.getTime())) return "";
    return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
  }

  // The same rule the server uses (backend: smsService E164): + then 8 to 15 digits.
  var E164 = /^\+[1-9][0-9]{7,14}$/;

  // Returns the number in E.164 form, or null when it is not a valid mobile number.
  function normalisePhone(raw) {
    var compact = String(raw || "").replace(/[\s()\-]/g, "");
    return E164.test(compact) ? compact : null;
  }

  // Saved consent and an active SMS service are different things. Say both.
  function renderSms(data) {
    var lines = [];
    var serviceActive = data.providerEnabled === true;
    if (data.status === "granted") {
      lines.push("Your consent is saved for the number ending " + esc(data.phoneLast4 || "") +
        (data.consentedAt ? " (agreed " + esc(when(data.consentedAt)) + ")" : "") + ".");
    } else {
      lines.push("You have not agreed to receive SMS messages.");
    }
    if (serviceActive) {
      lines.push(data.status === "granted" ? "SMS messages are active." : "SMS messages are active for customers who agree.");
    } else {
      lines.push("The SMS service is not active yet, so no texts are being sent. Your choice is kept for when it is.");
    }
    el.smsStatus.innerHTML = lines.map(function (l) { return "<p>" + l + "</p>"; }).join("");
    el.smsWithdraw.hidden = data.status !== "granted";
    el.smsForm.hidden = data.status === "granted";
    el.smsPhone.value = "";
    el.smsConsent.checked = false;
  }

  // Each loader resolves to true when its data was shown, false otherwise.
  function loadPreferences() {
    return C.request("/customer-account/delivery-preferences").then(function (result) {
      if (!(result.ok && result.data)) {
        setMessage(el.prefMessage, "Your delivery instructions could not be loaded.", true);
        return false;
      }
      el.instructions.value = result.data.instructions || "";
      el.safePlace.value = result.data.safePlace || "";
      return true;
    });
  }

  function loadSms() {
    return C.request("/customer-account/sms").then(function (result) {
      if (!(result.ok && result.data)) {
        setMessage(el.smsMessage, "Your SMS settings could not be loaded.", true);
        return false;
      }
      renderSms(result.data);
      return true;
    });
  }

  el.prefForm.addEventListener("submit", function (event) {
    event.preventDefault();
    setMessage(el.prefMessage, "");
    el.prefSave.disabled = true;
    C.request("/customer-account/delivery-preferences", {
      method: "PUT",
      body: { instructions: el.instructions.value, safePlace: el.safePlace.value }
    }).then(function (result) {
      el.prefSave.disabled = false;
      if (result.ok) return setMessage(el.prefMessage, "Saved. This applies to new orders; orders you have already placed keep their own instructions.");
      setMessage(el.prefMessage, errorText(result, "Your instructions could not be saved."), true);
    }).catch(function () {
      el.prefSave.disabled = false;
      setMessage(el.prefMessage, "Your instructions could not be saved. Please try again.", true);
    });
  });

  el.smsForm.addEventListener("submit", function (event) {
    event.preventDefault();
    setMessage(el.smsMessage, "");
    // Checked here first so a typo never reaches the server. The server checks again.
    var phone = normalisePhone(el.smsPhone.value);
    if (!phone) {
      el.smsPhone.setAttribute("aria-invalid", "true");
      return setMessage(el.smsMessage, "Enter your mobile number in international format, for example +447700900000.", true);
    }
    if (el.smsConsent.checked !== true) {
      return setMessage(el.smsMessage, "Tick the box to agree to receive SMS messages.", true);
    }
    el.smsPhone.removeAttribute("aria-invalid");
    el.smsSave.disabled = true;
    C.request("/customer-account/sms/consent", {
      method: "POST",
      body: { phone: phone, consent: true }
    }).then(function (result) {
      el.smsSave.disabled = false;
      if (result.ok && result.data) return renderSms(result.data);
      setMessage(el.smsMessage, errorText(result, "SMS settings could not be saved."), true);
    }).catch(function () {
      el.smsSave.disabled = false;
      setMessage(el.smsMessage, "SMS settings could not be saved. Please try again.", true);
    });
  });

  el.smsWithdraw.addEventListener("click", function () {
    setMessage(el.smsMessage, "");
    el.smsWithdraw.disabled = true;
    C.request("/customer-account/sms/withdraw", { method: "POST" }).then(function (result) {
      el.smsWithdraw.disabled = false;
      if (result.ok && result.data) return renderSms(result.data);
      setMessage(el.smsMessage, errorText(result, "SMS could not be turned off. Please try again."), true);
    }).catch(function () {
      el.smsWithdraw.disabled = false;
      setMessage(el.smsMessage, "SMS could not be turned off. Please try again.", true);
    });
  });

  // Load when the tab is opened. Once both lists are shown they are not
  // fetched again; after a failed load the next opening retries.
  if (el.tab) {
    el.tab.addEventListener("click", function () {
      if (loaded || loading) return;
      loading = true;
      Promise.all([loadPreferences(), loadSms()]).then(function (results) {
        loading = false;
        loaded = results[0] === true && results[1] === true;
      }, function () {
        loading = false;
      });
    });
  }
})();