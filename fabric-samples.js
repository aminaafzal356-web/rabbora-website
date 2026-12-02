(function () {
  "use strict";

  var state = {
    wishlist: new Set(),
    cartCount: 0
  };

  function qs(selector, scope) {
    return (scope || document).querySelector(selector);
  }

  function qsa(selector, scope) {
    return Array.prototype.slice.call((scope || document).querySelectorAll(selector));
  }

  function hasWishlistStore() {
    return !!(window.RabboraWishlist && typeof window.RabboraWishlist.toggle === "function");
  }

  function updateWishlistCount() {
    var countEl = document.getElementById("wishlistCount");
    var count = hasWishlistStore() ? window.RabboraWishlist.count() : state.wishlist.size;
    if (countEl) countEl.textContent = String(count);

    var headerBtn = document.getElementById("wishlistBtn");
    if (headerBtn) {
      headerBtn.setAttribute("aria-label", "Wishlist, " + count + " items");
    }
  }

  function initWishlist() {
    // Loud, one-time diagnostic: if wishlist-data.js didn't load on
    // this page, every wishlist click below silently falls back to an
    // in-memory Set that never survives a refresh or shows up on
    // wishlist.html. Say so clearly in the console right away instead
    // of failing quietly.
    if (!hasWishlistStore()) {
      console.error(
        "[Rabbora Wishlist] window.RabboraWishlist is not available on this page. " +
        "Wishlist saves will NOT persist (in-memory fallback only) until this is fixed. " +
        "Check that <script src=\"wishlist-data.js\"></script> is present on this page, " +
        "loads before this script, and returns 200 (not 404) — open the Network tab and reload."
      );
    }

    // Reflect any previously-saved wishlist state on every heart
    // already rendered on this page (e.g. after a refresh).
    if (hasWishlistStore()) {
      window.RabboraWishlist.syncButtons(document);
    }

    document.addEventListener("click", function (event) {
      var btn = event.target.closest(".product-card__wishlist");
      if (!btn) return;

      var card = btn.closest(".product-card");
      var productId = card ? (card.dataset.productId || card.dataset.slug) : null;
      var isPressed = btn.getAttribute("aria-pressed") === "true";

      if (hasWishlistStore() && productId) {
        var product = window.RabboraWishlist.fromCard(card, productId);
        var result = window.RabboraWishlist.toggle(product);
        btn.setAttribute("aria-pressed", String(result.added));
        btn.setAttribute("aria-label", result.added ? "Remove from wishlist" : "Add to wishlist");
      } else {
        // Defensive fallback so the heart still responds even if the
        // shared wishlist store failed to load — state just won't
        // persist in that case.
        btn.setAttribute("aria-pressed", String(!isPressed));
        btn.setAttribute("aria-label", isPressed ? "Add to wishlist" : "Remove from wishlist");
        if (productId) {
          if (isPressed) {
            state.wishlist.delete(productId);
          } else {
            state.wishlist.add(productId);
          }
        }
      }

      updateWishlistCount();
    });

    var headerWishlistBtn = document.getElementById("wishlistBtn");
    if (headerWishlistBtn) {
      headerWishlistBtn.addEventListener("click", function () {
        window.location.href = "wishlist.html";
      });
    }

    // Keep the header count and any hearts on this page in sync when
    // the wishlist changes elsewhere — another tab, or wishlist.html
    // removing an item.
    if (hasWishlistStore()) {
      window.addEventListener(window.RabboraWishlist.EVENT_NAME, function () {
        updateWishlistCount();
        window.RabboraWishlist.syncButtons(document);
      });
    }
  }

  function hasCartStore() {
    return !!(window.RabboraCart && typeof window.RabboraCart.count === "function");
  }

  function updateCartCount() {
    var countEl = document.getElementById("cartCount");
    var count = hasCartStore() ? window.RabboraCart.count() : 0;
    if (countEl) countEl.textContent = String(count);

    var headerBtn = document.getElementById("cartBtn");
    if (headerBtn) {
      headerBtn.setAttribute("aria-label", "Shopping cart, " + count + " items");
    }
  }

  function initCart() {
    var cartBtn = document.getElementById("cartBtn");
    var cartCountEl = document.getElementById("cartCount");
    if (!cartBtn || !cartCountEl) return;

    updateCartCount();

    if (hasCartStore()) {
      window.addEventListener(window.RabboraCart.EVENT_NAME, updateCartCount);
    }

    cartBtn.addEventListener("click", function () {
      window.location.href = "cart.html";
    });
  }

  function initDesktopDropdown() {
    var toggle = document.getElementById("bedFramesToggle");
    var dropdownWrap = toggle ? toggle.closest(".has-dropdown") : null;
    if (!toggle || !dropdownWrap) return;

    var closeTimer = null;

    function openDropdown() {
      if (closeTimer) {
        clearTimeout(closeTimer);
        closeTimer = null;
      }
      dropdownWrap.classList.add("is-open");
      toggle.setAttribute("aria-expanded", "true");
    }

    function closeDropdownNow() {
      dropdownWrap.classList.remove("is-open");
      toggle.setAttribute("aria-expanded", "false");
    }

    function closeDropdownSoon() {
      closeTimer = setTimeout(closeDropdownNow, 150);
    }

    dropdownWrap.addEventListener("mouseenter", openDropdown);
    dropdownWrap.addEventListener("mouseleave", closeDropdownSoon);

    toggle.addEventListener("click", function (event) {
      event.preventDefault();
      var isOpen = dropdownWrap.classList.contains("is-open");
      if (isOpen) {
        closeDropdownNow();
      } else {
        openDropdown();
      }
    });

    toggle.addEventListener("focus", openDropdown);

    dropdownWrap.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        closeDropdownNow();
        toggle.focus();
      }
    });

    document.addEventListener("click", function (event) {
      if (!dropdownWrap.contains(event.target)) {
        closeDropdownNow();
      }
    });
  }

  function initMobileNav() {
    var hamburgerBtn = document.getElementById("hamburgerBtn");
    var closeBtn = document.getElementById("mobileNavClose");
    var overlay = document.getElementById("mobileNavOverlay");
    var drawer = document.getElementById("mobileNav");

    if (!hamburgerBtn || !drawer || !overlay) return;

    function openDrawer() {
      drawer.classList.add("is-open");
      overlay.classList.add("is-visible");
      drawer.setAttribute("aria-hidden", "false");
      hamburgerBtn.setAttribute("aria-expanded", "true");
      document.body.style.overflow = "hidden";
    }

    function closeDrawer() {
      drawer.classList.remove("is-open");
      overlay.classList.remove("is-visible");
      drawer.setAttribute("aria-hidden", "true");
      hamburgerBtn.setAttribute("aria-expanded", "false");
      document.body.style.overflow = "";
    }

    hamburgerBtn.addEventListener("click", openDrawer);
    overlay.addEventListener("click", closeDrawer);
    if (closeBtn) closeBtn.addEventListener("click", closeDrawer);

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && drawer.classList.contains("is-open")) {
        closeDrawer();
      }
    });

    // Close drawer automatically if resized up to desktop breakpoint.
    window.addEventListener("resize", function () {
      if (window.innerWidth >= 1024 && drawer.classList.contains("is-open")) {
        closeDrawer();
      }
    });
  }

  function initMobileAccordion() {
    var accordions = qsa(".mobile-accordion");

    accordions.forEach(function (accordion) {
      var toggleBtn = qs(".mobile-accordion__toggle", accordion);
      if (!toggleBtn) return;

      toggleBtn.addEventListener("click", function () {
        var isOpen = accordion.classList.contains("is-open");
        accordion.classList.toggle("is-open", !isOpen);
        toggleBtn.setAttribute("aria-expanded", String(!isOpen));
        toggleBtn.setAttribute("aria-label", (!isOpen ? "Collapse" : "Expand") + " Bed Frames");
      });
    });
  }

  function buildSearchIndex() {
    return (typeof GLOBAL_SEARCH_INDEX !== "undefined") ? GLOBAL_SEARCH_INDEX : [];
  }

  var SEARCH_INDEX = buildSearchIndex();

  var SEARCH_RESULTS_LIMIT = 8;

  function formatPrice(value) {
    return "\u00A3" + value;
  }

  function searchProducts(query) {
    var normalized = query.trim().toLowerCase();
    if (!normalized) return [];

    return SEARCH_INDEX.filter(function (item) {
      var haystack = (item.name + " " + item.category + " " + (item.keywords || "")).toLowerCase();
      return haystack.indexOf(normalized) !== -1;
    }).slice(0, SEARCH_RESULTS_LIMIT);
  }

  function createSuggestionItem(item) {
    var suggestion = document.createElement("a");
    suggestion.className = "search-suggestion";
    suggestion.href = item.url;
    suggestion.setAttribute("role", "option");
    var imageHtml = item.image
      ? '<img src="' + item.image + '" alt="" loading="lazy" width="48" height="48" />'
      : "";
    var priceHtml = (item.price !== null && item.price !== undefined)
      ? '<span class="search-suggestion__price">' + formatPrice(item.price) + "</span>"
      : "";
    suggestion.innerHTML =
      '<span class="search-suggestion__image">' + imageHtml + "</span>" +
      '<span class="search-suggestion__body">' +
        '<span class="search-suggestion__name">' + item.name + "</span>" +
        '<span class="search-suggestion__category">' + item.category + "</span>" +
        priceHtml +
      "</span>";
    return suggestion;
  }

  function initMainNavReveal() {
    var nav = document.querySelector(".main-nav");
    if (!nav) return;

    var TOP_HOTSPOT_PX = 30;
    var desktopQuery = window.matchMedia("(min-width: 1024px)");
    var isNavHidden = false;

    function show() {
      isNavHidden = false;
      nav.classList.remove("is-nav-hidden");
    }

    function hide() {
      if (!desktopQuery.matches) return;
      isNavHidden = true;
      nav.classList.add("is-nav-hidden");
    }

    function handleScroll() {
      if (window.scrollY <= 0) {
        // Back at the very top: always visible, and stays visible.
        show();
      } else {
        hide();
      }
    }

    document.addEventListener("mousemove", function (event) {
      if (event.clientY <= TOP_HOTSPOT_PX) show();
    });

    window.addEventListener("scroll", handleScroll, { passive: true });

    function handleViewportChange(event) {
      if (!event.matches) show();
    }
    desktopQuery.addEventListener
      ? desktopQuery.addEventListener("change", handleViewportChange)
      : desktopQuery.addListener(handleViewportChange);
  }

  function initSearchCategoryMenu() {
    var toggle = document.getElementById("searchCategoryToggle");
    var list = document.getElementById("searchCategoryList");
    if (!toggle || !list) return;

    // Guard against this running twice (e.g. if some other script also
    // calls it, or DOMContentLoaded fires more than once) — without this,
    // a second run would bind duplicate click/outside-click listeners,
    // which makes the dropdown open on one click and instantly re-close
    // itself, or need two clicks to respond.
    if (toggle.dataset.navMenuInitialized === "true") return;
    toggle.dataset.navMenuInitialized = "true";

    function close() {
      list.classList.remove("is-open");
      list.setAttribute("data-state", "closed");
      toggle.setAttribute("aria-expanded", "false");
    }
    function open() {
      list.classList.add("is-open");
      list.setAttribute("data-state", "open");
      toggle.setAttribute("aria-expanded", "true");
    }

    // Force a clean closed state the moment this runs, regardless of
    // whatever class the element already had — covers the browser
    // restoring a page from back/forward cache mid-open, or any other
    // script having touched this element before this one runs.
    close();

    toggle.addEventListener("click", function (event) {
      event.stopPropagation();
      if (list.classList.contains("is-open")) { close(); } else { open(); }
    });

    document.addEventListener("click", function (event) {
      if (!list.contains(event.target) && event.target !== toggle) close();
    });

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape") close();
    });

    // Belt-and-suspenders: if the page is restored from bfcache (e.g. via
    // the browser's back button), force it closed again rather than trust
    // whatever state the cached DOM snapshot happened to be in.
    window.addEventListener("pageshow", function (event) {
      if (event.persisted) close();
    });
  }

  function initHeaderSearch() {
    var form = document.getElementById("searchForm");
    var input = document.getElementById("search-input");
    var suggestionsPanel = document.getElementById("searchSuggestions");
    var mobileToggle = document.getElementById("mobileSearchToggle");

    if (!form || !input || !suggestionsPanel) return;

    function openSuggestions() {
      suggestionsPanel.hidden = false;
      input.setAttribute("aria-expanded", "true");
    }

    function closeSuggestions() {
      suggestionsPanel.hidden = true;
      input.setAttribute("aria-expanded", "false");
    }

    function renderResults(query) {
      var results = searchProducts(query);
      suggestionsPanel.innerHTML = "";

      if (!query.trim()) {
        closeSuggestions();
        return;
      }

      if (results.length === 0) {
        var empty = document.createElement("p");
        empty.className = "search-suggestions__empty";
        empty.textContent = "No products found for \u201c" + query.trim() + "\u201d.";
        suggestionsPanel.appendChild(empty);
        openSuggestions();
        return;
      }

      var fragment = document.createDocumentFragment();
      results.forEach(function (product) {
        fragment.appendChild(createSuggestionItem(product));
      });
      suggestionsPanel.appendChild(fragment);

      var viewAll = document.createElement("button");
      viewAll.type = "submit";
      viewAll.className = "search-suggestions__viewall";
      viewAll.textContent = "View all results for \u201c" + query.trim() + "\u201d";
      suggestionsPanel.appendChild(viewAll);

      openSuggestions();
    }

    input.addEventListener("input", function () {
      renderResults(input.value);
    });

    input.addEventListener("focus", function () {
      if (input.value.trim()) renderResults(input.value);
    });

    // Enter key (and the search icon button, which is type="submit")
    // both land here — re-run the search rather than reloading the page.
    form.addEventListener("submit", function (event) {
      event.preventDefault();
      renderResults(input.value);
    });

    document.addEventListener("click", function (event) {
      if (!form.contains(event.target)) {
        closeSuggestions();
      }
    });

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        closeSuggestions();
      }
    });

    // Mobile search toggle: repositions the same search form into a
    // full-width overlay panel beneath the header (see CSS), rather
    // than duplicating the search markup for small screens.
    if (mobileToggle) {
      mobileToggle.addEventListener("click", function () {
        var isActive = form.classList.contains("is-mobile-active");
        form.classList.toggle("is-mobile-active", !isActive);
        mobileToggle.setAttribute("aria-expanded", String(!isActive));
        if (!isActive) {
          input.focus();
        } else {
          closeSuggestions();
        }
      });
    }
  }

  function initFooterYear() {
    var yearEl = document.getElementById("footerYear");
    if (yearEl) yearEl.textContent = String(new Date().getFullYear());
  }

  var FABRIC_MAX_SELECTION = 4;

  function initFabricSwatches() {
    var grid = document.getElementById("fabricGrid");
    if (!grid) return;

    var statusEl = document.getElementById("fabricSelectionStatus");
    var limitMessageEl = document.getElementById("fabricLimitMessage");
    var swatches = qsa(".fabric-swatch", grid);
    var selected = [];
    var limitTimer = null;

    // If a swatch is already marked as selected in the HTML (the
    // default fabric shown when the page loads), reflect that in the
    // selection state so the counter/form list match what's on screen.
    swatches.forEach(function (btn) {
      if (btn.getAttribute("aria-pressed") === "true") {
        selected.push(btn.dataset.fabric);
      }
    });

    function updateStatus() {
      if (statusEl) {
        statusEl.textContent = selected.length + " / " + FABRIC_MAX_SELECTION + " Samples Selected";
      }
    }

    function showLimitMessage() {
      if (!limitMessageEl) return;
      limitMessageEl.hidden = false;
      if (limitTimer) clearTimeout(limitTimer);
      limitTimer = setTimeout(function () {
        limitMessageEl.hidden = true;
      }, 2800);
    }

    function syncFormFields() {
      var listEl = document.getElementById("fabricFormSelectedList");
      var inputEl = document.getElementById("fabric-samples");

      if (listEl) {
        listEl.innerHTML = "";
        if (selected.length === 0) {
          var empty = document.createElement("li");
          empty.className = "fabric-form__selected-empty";
          empty.textContent = "No samples selected yet — choose up to 4 above.";
          listEl.appendChild(empty);
        } else {
          selected.forEach(function (name) {
            var item = document.createElement("li");
            item.textContent = "\u2713 " + name;
            listEl.appendChild(item);
          });
        }
      }

      if (inputEl) {
        inputEl.value = selected.join(", ");
      }
    }

    function selectSwatch(btn, name) {
      // True multi-select: up to FABRIC_MAX_SELECTION (4) fabrics can be
      // selected at once. Selecting a new one never clears existing
      // selections — it's only blocked once the limit is reached.
      if (selected.length >= FABRIC_MAX_SELECTION) {
        showLimitMessage();
        return;
      }
      selected.push(name);
      btn.setAttribute("aria-pressed", "true");
      updateStatus();
      syncFormFields();
    }

    function deselectSwatch(btn, name) {
      var index = selected.indexOf(name);
      if (index !== -1) selected.splice(index, 1);
      btn.setAttribute("aria-pressed", "false");
      updateStatus();
      syncFormFields();
    }

    swatches.forEach(function (btn) {
      btn.addEventListener("click", function () {
        var name = btn.dataset.fabric;
        var isSelected = btn.getAttribute("aria-pressed") === "true";
        if (isSelected) {
          deselectSwatch(btn, name);
        } else {
          selectSwatch(btn, name);
        }
      });
    });

    // After a request is saved, the form asks for every swatch to be
    // cleared (see initFabricForm).
    document.addEventListener("rabbora:fabric-samples-reset", function () {
      selected = [];
      swatches.forEach(function (btn) {
        btn.setAttribute("aria-pressed", "false");
      });
      updateStatus();
      syncFormFields();
    });

    updateStatus();
    syncFormFields();
  }

  function initFabricForm() {
    var form = document.getElementById("fabricSamplesForm");
    var messageEl = document.getElementById("fabricFormMessage");
    if (!form || !messageEl) return;

    var emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

    // The message sits under the submit button, at the bottom of a long
    // form. After a send, move the customer to it (and focus it for screen
    // readers), otherwise the result can be below the fold on a phone.
    messageEl.setAttribute("tabindex", "-1");
    function revealMessage() {
      try {
        messageEl.focus({ preventScroll: true });
      } catch (err) {
        messageEl.focus();
      }
      if (typeof messageEl.scrollIntoView === "function") {
        messageEl.scrollIntoView({ behavior: "smooth", block: "center" });
      }
    }

    form.addEventListener("submit", function (event) {
      event.preventDefault();
      messageEl.classList.remove("is-error", "is-success");

      var samplesInput = document.getElementById("fabric-samples");
      var requiredFields = qsa("[required]", form);
      var firstInvalid = null;

      requiredFields.forEach(function (field) {
        var valid = field.value.trim() !== "";
        if (field.type === "email" && valid) {
          valid = emailPattern.test(field.value.trim());
        }
        field.setAttribute("aria-invalid", valid ? "false" : "true");
        if (!valid && !firstInvalid) firstInvalid = field;
      });

      if (firstInvalid) {
        if (firstInvalid === samplesInput) {
          messageEl.textContent = "Please select at least one fabric sample above.";
        } else {
          messageEl.textContent = "Please complete all required fields correctly.";
        }
        messageEl.classList.add("is-error");
        if (firstInvalid === samplesInput) {
          var grid = document.getElementById("fabricGrid");
          if (grid) grid.scrollIntoView({ behavior: "smooth", block: "start" });
        } else {
          firstInvalid.focus();
        }
        return;
      }

      submitRequest();
    });

    // ---- Real submission: POST /api/fabric-samples ----
    // "Thanks" is shown only after the backend confirms the request is
    // saved in the database. The button is locked while sending, so a
    // double click can't send the request twice (the backend also
    // ignores an identical request sent again within 2 minutes).
    var submitBtn = qs(".fabric-form__submit", form);
    var submitLabel = submitBtn ? submitBtn.textContent : "";
    var sending = false;
    var api = window.RabboraApi && typeof window.RabboraApi.request === "function" ? window.RabboraApi : null;
    var FIELD_INPUTS = {
      name: "fabric-name",
      email: "fabric-email",
      phone: "fabric-phone",
      postcode: "fabric-postcode",
      address: "fabric-address",
      notes: "fabric-notes",
      selectedFabrics: "fabric-samples"
    };

    function setSending(isSending) {
      sending = isSending;
      if (!submitBtn) return;
      submitBtn.disabled = isSending;
      submitBtn.setAttribute("aria-busy", String(isSending));
      submitBtn.textContent = isSending ? "Sending\u2026" : submitLabel;
    }

    function showError(text) {
      messageEl.textContent = text;
      messageEl.classList.remove("is-success");
      messageEl.classList.add("is-error");
      revealMessage();
    }

    function submitRequest() {
      if (sending) return;
      if (!api) {
        showError("We can't send your request right now. Please try again later.");
        return;
      }

      var samplesInput = document.getElementById("fabric-samples");
      var fabrics = (samplesInput ? samplesInput.value : "")
        .split(",")
        .map(function (name) { return name.trim(); })
        .filter(Boolean);
      var consent = document.getElementById("fabric-marketing-consent");

      var payload = {
        name: document.getElementById("fabric-name").value.trim(),
        email: document.getElementById("fabric-email").value.trim(),
        phone: document.getElementById("fabric-phone").value.trim(),
        postcode: document.getElementById("fabric-postcode").value.trim(),
        address: document.getElementById("fabric-address").value.trim(),
        notes: document.getElementById("fabric-notes").value.trim(),
        selectedFabrics: fabrics,
        marketingConsent: !!(consent && consent.checked)
      };

      setSending(true);
      messageEl.textContent = "";

      api.request("/fabric-samples", { method: "POST", body: payload }).then(function (result) {
        setSending(false);

        if (result.ok && result.data && result.data.success) {
          form.reset();
          document.dispatchEvent(new CustomEvent("rabbora:fabric-samples-reset"));
          qsa("[aria-invalid]", form).forEach(function (field) {
            field.setAttribute("aria-invalid", "false");
          });
          messageEl.textContent = "Thank you! Your fabric sample request has been submitted successfully. " +
            "Our team will process your request shortly." +
            (result.data.requestId ? " Your reference is #" + result.data.requestId + "." : "");
          messageEl.classList.remove("is-error");
          messageEl.classList.add("is-success");
          revealMessage();
          return;
        }

        if (result.status === 400 && result.data && Array.isArray(result.data.errors) && result.data.errors.length) {
          var first = null;
          result.data.errors.forEach(function (err) {
            var input = document.getElementById(FIELD_INPUTS[err.field] || "");
            if (input) {
              input.setAttribute("aria-invalid", "true");
              if (!first) first = input;
            }
          });
          showError(result.data.errors[0].message || "Please complete all required fields correctly.");
          if (first && first.type !== "hidden") first.focus();
          return;
        }

        if (result.status === 0) {
          showError("We can't reach our server right now. Please check your connection and try again.");
        } else if (result.status === 429) {
          showError((result.data && result.data.message) || "Too many requests. Please wait a few minutes and try again.");
        } else {
          showError("Sorry \u2014 we couldn't save your request. Please try again in a moment.");
        }
      });
    }
  }

  function initScrollReveal() {
    var targets = qsa(".reveal");
    if (targets.length === 0) return;

    if (!("IntersectionObserver" in window)) {
      targets.forEach(function (el) {
        el.classList.add("is-visible");
      });
      return;
    }

    var observer = new IntersectionObserver(
      function (entries) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            observer.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.15 }
    );

    targets.forEach(function (el) {
      observer.observe(el);
    });
  }


  var FABRIC_CATALOG = [
    { slug: "plush-grey", name: "Plush Grey" },
    { slug: "plush-silver", name: "Plush Silver" },
    { slug: "plush-steel", name: "Plush Steel" },
    { slug: "plush-cream", name: "Plush Cream" },
    { slug: "plush-beige", name: "Plush Beige" },
    { slug: "plush-black", name: "Plush Black" },
    { slug: "plush-pink", name: "Plush Pink" },
    { slug: "plush-mustard", name: "Plush Mustard" },
    { slug: "plush-green", name: "Plush Green" },
    { slug: "plush-turquoise", name: "Plush Turquoise" },
    { slug: "plush-royal-blue", name: "Plush Royal Blue" },
    { slug: "plush-white", name: "Plush White" },
    { slug: "plush-baby-pink", name: "Plush Baby Pink" },
    { slug: "plush-ice-silver", name: "Plush Ice Silver" },
    { slug: "plush-pebble", name: "Plush Pebble" },
    { slug: "plush-mocca", name: "Plush Mocca" },
    { slug: "plush-emerald-green", name: "Plush Emerald Green" },
    { slug: "plush-duck-egg", name: "Plush Duck Egg" },
    { slug: "plush-camel", name: "Plush Camel" },
    { slug: "plush-teal", name: "Plush Teal" },
    { slug: "plush-plum", name: "Plush Plum" },
    { slug: "coniston-charcoal", name: "Coniston Charcoal" },
    { slug: "coniston-almond", name: "Coniston Almond" },
    { slug: "coniston-armour", name: "Coniston Armour" },
    { slug: "coniston-emerald", name: "Coniston Emerald" },
    { slug: "coniston-pink", name: "Coniston Pink" },
    { slug: "coniston-blue", name: "Coniston Blue" },
    { slug: "naples-silver", name: "Naples Silver" },
    { slug: "naples-steel", name: "Naples Steel" },
    { slug: "naples-black", name: "Naples Black" },
    { slug: "naples-ivory", name: "Naples Ivory" },
    { slug: "naples-pearl-blue", name: "Naples Pearl Blue" },
    { slug: "naples-cream", name: "Naples Cream" },
    { slug: "naples-sand", name: "Naples Sand" },
    { slug: "naples-mink", name: "Naples Mink" },
    { slug: "naples-seal-grey", name: "Naples Seal Grey" },
    { slug: "naples-slate-grey", name: "Naples Slate Grey" },
    { slug: "naples-charcoal", name: "Naples Charcoal" },
    { slug: "naples-blue", name: "Naples Blue" },
    { slug: "naples-plum", name: "Naples Plum" },
    { slug: "crushed-velvet-silver", name: "Crushed Velvet Silver" },
    { slug: "crushed-velvet-black", name: "Crushed Velvet Black" },
    { slug: "crushed-velvet-cream", name: "Crushed Velvet Cream" },
    { slug: "crushed-velvet-mink", name: "Crushed Velvet Mink" },
    { slug: "crushed-velvet-white", name: "Crushed Velvet White" },
    { slug: "crushed-velvet-grey", name: "Crushed Velvet Grey" },
    { slug: "crushed-velvet-camel", name: "Crushed Velvet Camel" },
    { slug: "crushed-velvet-gold", name: "Crushed Velvet Gold" },
    { slug: "crushed-velvet-teal", name: "Crushed Velvet Teal" },
    { slug: "crushed-velvet-denim", name: "Crushed Velvet Denim" },
    { slug: "crushed-velvet-hot-pink", name: "Crushed Velvet Hot Pink" },
    { slug: "crushed-velvet-purple", name: "Crushed Velvet Purple" },
    { slug: "crushed-velvet-plum", name: "Crushed Velvet Plum" },
    { slug: "crushed-velvet-baby-pink", name: "Crushed Velvet Baby Pink" },
    { slug: "chenille-cream", name: "Chenille Cream" },
    { slug: "chenille-mink", name: "Chenille Mink" },
    { slug: "chenille-chocolate", name: "Chenille Chocolate" },
    { slug: "chenille-steel", name: "Chenille Steel" },
    { slug: "chenille-charcoal", name: "Chenille Charcoal" },
    { slug: "chenille-duck-egg", name: "Chenille Duck Egg" },
    { slug: "chenille-teal", name: "Chenille Teal" },
    { slug: "chenille-purple", name: "Chenille Purple" },
    { slug: "chenille-plum", name: "Chenille Plum" },
    { slug: "chenille-red", name: "Chenille Red" },
    { slug: "chenille-black", name: "Chenille Black" },
    { slug: "linoso-sand", name: "Linoso Sand" },
    { slug: "linoso-silver", name: "Linoso Silver" },
    { slug: "linoso-slate-grey", name: "Linoso Slate Grey" },
    { slug: "linoso-charcoal", name: "Linoso Charcoal" },
    { slug: "linoso-truffle", name: "Linoso Truffle" },
    { slug: "linoso-black", name: "Linoso Black" },
    { slug: "linoso-midnight-blue", name: "Linoso Midnight Blue" },
    { slug: "linoso-plum", name: "Linoso Plum" },
    { slug: "boucle-granite", name: "Boucle Granite" },
    { slug: "boucle-dove", name: "Boucle Dove" },
    { slug: "boucle-ivory", name: "Boucle Ivory" },
    { slug: "boucle-truffle", name: "Boucle Truffle" },
    { slug: "grey-naples", name: "Grey Naples" },
    { slug: "sand-naples", name: "Sand Naples" },
    { slug: "silver-naples", name: "Silver Naples" },
    { slug: "black-naples", name: "Black Naples" },
    { slug: "brown-naples", name: "Brown Naples" },
    { slug: "cream-naples", name: "Cream Naples" },
    { slug: "dove", name: "Dove" },
    { slug: "ivory", name: "Ivory" },
    { slug: "latte", name: "Latte" },
    { slug: "mink", name: "Mink" },
    { slug: "truffle", name: "Truffle" },
    { slug: "saffron", name: "Saffron" },
    { slug: "powder", name: "Powder" },
    { slug: "sky", name: "Sky" },
    { slug: "marine", name: "Marine" },
    { slug: "marble-oatmeal", name: "Marble Oatmeal" },
    { slug: "marble-platinum", name: "Marble Platinum" },
    { slug: "marble-silver", name: "Marble Silver" }
  ];

  function bbMoney(v) {
    return "\u00A3" + v.toFixed(2);
  }

  function bbStars(n) {
    return "\u2605".repeat(n) + "\u2606".repeat(5 - n);
  }

  function sfMoney(v) {
    return "\u00A3" + v.toFixed(2);
  }

  function sfStars(n) {
    return "\u2605".repeat(n) + "\u2606".repeat(5 - n);
  }

  function mtMoney(v) {
    return "\u00A3" + v.toFixed(2);
  }

  function mtStars(n) {
    return "\u2605".repeat(n) + "\u2606".repeat(5 - n);
  }

  function initMattressHelp() {
    var cards = qsa(".mt-help-card");
    if (cards.length === 0) return;

    cards.forEach(function (card) {
      var toggle = qs(".mt-help-card__toggle", card);
      if (!toggle) return;

      toggle.addEventListener("click", function () {
        var isOpen = card.classList.contains("is-open");
        card.classList.toggle("is-open", !isOpen);
        toggle.setAttribute("aria-expanded", String(!isOpen));
      });
    });
  }

  function obMoney(v) {
    return "\u00A3" + v.toFixed(2);
  }

  function obStars(n) {
    return "\u2605".repeat(n) + "\u2606".repeat(5 - n);
  }

  function sdMoney(v) {
    return "\u00A3" + v.toFixed(2);
  }

  function sdStars(n) {
    return "\u2605".repeat(n) + "\u2606".repeat(5 - n);
  }

  function initStorageDrawersFaq() {
    var items = qsa(".sd-faq-item");
    if (items.length === 0) return;

    items.forEach(function (item) {
      var toggle = qs(".sd-faq-item__toggle", item);
      if (!toggle) return;
      toggle.addEventListener("click", function () {
        var isOpen = item.classList.contains("is-open");
        item.classList.toggle("is-open", !isOpen);
        toggle.setAttribute("aria-expanded", String(!isOpen));
      });
    });
  }

  document.addEventListener("DOMContentLoaded", function () {
    initMainNavReveal();
    initWishlist();
    initCart();
    initDesktopDropdown();
    initSearchCategoryMenu();
    initHeaderSearch();
    initMobileNav();
    initMobileAccordion();
    initFooterYear();
    updateWishlistCount();
    initFabricSwatches();
    initFabricForm();
    initScrollReveal();
    initMattressHelp();
    initStorageDrawersFaq();
  });
})();