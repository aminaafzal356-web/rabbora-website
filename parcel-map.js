// Rabbora Living — the live delivery map helper (Phase 2, feature 1).
//
// The map is offered only for a parcel whose courier location feed is verified
// (the server sends liveMap: true). Nothing here loads until a customer opens a
// map: window.RabboraParcelMap.load() is called from the "Show map" button only.
//
// Libraries:
//   * Leaflet 1.9.4 from cdnjs. Both files are pinned with Subresource Integrity
//     (SRI). The browser refuses a file that does not match these hashes.
//     The hashes were computed from the leaflet 1.9.4 npm release (dist/leaflet.css
//     and dist/leaflet.js). To check the cdnjs copy before go-live, run on any
//     machine with internet access:
//       curl -s https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.js | openssl dgst -sha256 -binary | openssl base64 -A
//     and the same for leaflet.css. The output must equal the value below.
//     If it does not, the browser refuses the file and the map does not load.
//   * Map tiles from OpenStreetMap (https://tile.openstreetmap.org).
//
// OpenStreetMap tile usage policy, as applied here:
//   * Interactive viewing only. Leaflet requests only the tiles in the view,
//     keepBuffer is 0 so no extra tiles are fetched around the view, and nothing
//     is prefetched or saved for offline use.
//   * Attribution is always shown on the map (the Leaflet attribution control).
//   * The browser sends a Referer (the site's own address). Do not add a
//     Referrer-Policy that removes it. Browsers set their own User-Agent, which
//     this helper cannot change.
//   * Retina tiles are not requested (detectRetina: false), which halves the load.
//   * OpenStreetMap says heavy or inappropriate use may be blocked without
//     notice, and gives no service guarantee. If traffic grows, move the tiles to
//     a commercial or self-hosted provider before that point.
(function (global) {
  "use strict";

  var LEAFLET_CSS = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.css";
  var LEAFLET_CSS_SRI = "sha256-p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=";
  var LEAFLET_JS = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.js";
  var LEAFLET_JS_SRI = "sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=";
  var TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";
  var TILE_ATTRIBUTION =
    '&copy; <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer">OpenStreetMap</a> contributors';

  var pending = null;

  // Loads the Leaflet stylesheet and script once. Resolves with window.L.
  function load() {
    if (global.L) return Promise.resolve(global.L);
    if (pending) return pending;
    pending = new Promise(function (resolve, reject) {
      function fail() {
        pending = null;
        reject(new Error("The map library could not be loaded."));
      }
      var link = document.createElement("link");
      link.rel = "stylesheet";
      link.href = LEAFLET_CSS;
      link.integrity = LEAFLET_CSS_SRI;
      link.crossOrigin = "anonymous";
      link.referrerPolicy = "strict-origin-when-cross-origin";
      link.onerror = fail;
      document.head.appendChild(link);

      var script = document.createElement("script");
      script.src = LEAFLET_JS;
      script.integrity = LEAFLET_JS_SRI;
      script.crossOrigin = "anonymous";
      script.referrerPolicy = "strict-origin-when-cross-origin";
      script.async = true;
      script.onload = function () {
        if (global.L) resolve(global.L);
        else fail();
      };
      script.onerror = fail;
      document.head.appendChild(script);
    });
    return pending;
  }

  function timeText(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return "";
    return d.toLocaleString("en-GB", {
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    });
  }

  // Draws the map into `container` for one position: { latitude, longitude, recordedAt }.
  // The marker is a plain circle, so no marker image has to load.
  function show(container, position) {
    return load().then(function (L) {
      container.innerHTML = "";

      var canvas = document.createElement("div");
      canvas.className = "track-map__canvas";
      canvas.setAttribute("role", "img");
      canvas.setAttribute("aria-label", "Map showing the last recorded position of your parcel");
      container.appendChild(canvas);

      var center = [position.latitude, position.longitude];
      var map = L.map(canvas, { scrollWheelZoom: false });
      L.tileLayer(TILE_URL, {
        maxZoom: 19,
        keepBuffer: 0,
        detectRetina: false,
        attribution: TILE_ATTRIBUTION
      }).addTo(map);
      map.setView(center, 15);
      L.circleMarker(center, {
        radius: 9,
        color: "#1f3d2e",
        weight: 3,
        fillColor: "#b08a5a",
        fillOpacity: 0.9
      }).addTo(map);

      var note = document.createElement("p");
      note.className = "track-map__note";
      var when = timeText(position.recordedAt);
      note.textContent = "Last recorded position" + (when ? ", " + when : "") +
        ". Positions can be a few minutes old and may not be exact.";
      container.appendChild(note);

      // The map was drawn while hidden, so it needs its size once it is visible.
      setTimeout(function () { map.invalidateSize(); }, 0);
      return map;
    });
  }

  global.RabboraParcelMap = { load: load, show: show };
})(window);