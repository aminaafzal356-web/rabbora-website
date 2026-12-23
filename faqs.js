(function () {
  "use strict";

  function qs(selector, scope) {
    return (scope || document).querySelector(selector);
  }

  function qsa(selector, scope) {
    return Array.prototype.slice.call((scope || document).querySelectorAll(selector));
  }

  function escapeHtml(value) {
    var div = document.createElement("div");
    div.textContent = value == null ? "" : String(value);
    return div.innerHTML;
  }

  /**
   * ===========================================================
   * DATA
   * ===========================================================
   * Every answer below is written as genuinely neutral, factual
   * wording — nothing here invents a return window, delivery
   * guarantee, refund timeframe, payment provider, warranty
   * term, tracking system, or fee that isn't already established
   * elsewhere in the project. Where an exact business detail
   * isn't confirmed, the answer says so plainly rather than
   * making one up. This structure (id/category/question/answer)
   * is what makes it easy to swap in real, final copy later
   * without touching any rendering logic below.
   */

  var CATEGORIES = [
    { id: "all", label: "All" },
    { id: "orders", label: "Orders" },
    { id: "products", label: "Products" },
    { id: "delivery", label: "Delivery" },
    { id: "returns", label: "Returns & Refunds" },
    { id: "payments", label: "Payments" },
    { id: "account", label: "Account" },
    { id: "tracking", label: "Order Tracking" },
    { id: "warranty", label: "Warranty" },
    { id: "care", label: "Care & Support" }
  ];

  var CATEGORY_LABELS = CATEGORIES.reduce(function (map, cat) {
    map[cat.id] = cat.label;
    return map;
  }, {});

  var FAQ_ITEMS = [
    {
      id: "orders-place",
      category: "orders",
      question: "How do I place an order?",
      answer: "Browse our collection, choose the options that suit your space, and add the item to your basket. From there you can review your order and proceed to checkout whenever you're ready.",
      popular: true
    },
    {
      id: "orders-change",
      category: "orders",
      question: "Can I change my order after placing it?",
      answer: "If you need to make a change after placing an order, please contact us as soon as possible and our team will do what they can to help."
    },
    {
      id: "orders-status",
      category: "orders",
      question: "How can I check my order status?",
      answer: "Yes. You can check your order progress at any time on our Track Your Order page, using the order number from your confirmation email and the email address you used to order. Signed-in customers can also view their orders and delivery tracking from their account area."
    },
    {
      id: "products-dimensions",
      category: "products",
      question: "Where can I find product dimensions?",
      answer: "Every product page includes the dimensions for that item. If a size you need isn't listed, get in touch and we'll help confirm the details.",
      popular: true
    },
    {
      id: "products-colours",
      category: "products",
      question: "Are product colours available in different options?",
      answer: "Many of our pieces are available in a choice of colours or fabrics — you'll find the available options on the individual product page."
    },
    {
      id: "products-size",
      category: "products",
      question: "How do I choose the right size?",
      answer: "Compare the product's listed dimensions against the space you have available, and check the \u201cWill It Fit?\u201d guidance on our Delivery page for tips on doorways, stairs and access."
    },
    {
      id: "delivery-how",
      category: "delivery",
      question: "How does delivery work?",
      answer: "Once your order is confirmed, it's prepared with care and then dispatched to you. You can find a full walkthrough of the process on our Delivery Information page.",
      popular: true
    },
    {
      id: "delivery-dispatch",
      category: "delivery",
      question: "How will I know when my order is dispatched?",
      answer: "Once your order has been dispatched, its details are recorded on our Track Your Order page. Enter your order number and email address there to see the latest information available. Dispatch details are not always shown straight away, so please check back if you don't see them yet."
    },
    {
      id: "delivery-track",
      category: "delivery",
      question: "Can I track my Rabbora Living order?",
      answer: "Yes. Our online Order Tracking facility lets you check your order progress and view the delivery updates we have recorded. You can use the Track Your Order page at any time."
    },
    {
      id: "delivery-how-track",
      category: "delivery",
      question: "How can I track my order?",
      answer: "Visit our Track Your Order page and enter the order number from your confirmation email, along with the email address you used when you ordered. Your order progress and any recorded delivery updates will be shown there."
    },
    {
      id: "delivery-track-info",
      category: "delivery",
      question: "What information do I need to track my order?",
      answer: "You will need the order number from your confirmation email. It starts with RB and looks like RB261202-1001. You will also need the email address you used when placing the order, as both details are required to view your tracking information."
    },
    {
      id: "delivery-track-when",
      category: "delivery",
      question: "When will my tracking information become available?",
      answer: "Your order status is available as soon as your order is placed. Parcel, courier and tracking details are added once they have been recorded, which happens as your order progresses towards dispatch. A tracking number is not available for every order straight away, so some details may appear over time."
    },
    {
      id: "delivery-courier",
      category: "delivery",
      question: "Where can I find my courier tracking details?",
      answer: "Where a courier and tracking number have been recorded, they appear on the Track Your Order page with a link to the courier's own tracking website. Signed-in customers can also see them in their account area, under the relevant order."
    },
    {
      id: "delivery-not-updated",
      category: "delivery",
      question: "What should I do if my tracking information has not updated?",
      answer: "Updates are recorded by our team as your order progresses, so there can be gaps between them. Please check back later. If nothing has changed after a reasonable time, or you need an update sooner, please get in touch through our Contact Us page and we will be happy to help."
    },
    {
      id: "delivery-after-dispatch",
      category: "delivery",
      question: "What happens after my order has been dispatched?",
      answer: "Once your order has been dispatched, its progress is recorded on the Track Your Order page. You can follow it there as it moves through the stages, from dispatched and in transit to out for delivery and delivered. If you have any questions about your delivery, our team is happy to help."
    },
    {
      id: "delivery-delivered",
      category: "delivery",
      question: "How can I find out whether my order has been delivered?",
      answer: "Once delivery has been recorded, your order will show as Delivered on the Track Your Order page. If you are signed in, you will see the same information in your account area."
    },
    {
      id: "delivery-contact",
      category: "delivery",
      question: "Who should I contact if I need help with my delivery?",
      answer: "For help with your delivery, please contact our customer support team through the Contact Us page. Have your order number to hand so we can find your order quickly."
    },
    {
      id: "delivery-before",
      category: "delivery",
      question: "What should I do before my furniture arrives?",
      answer: "It's worth measuring your entrance, checking stairways and lift access, and clearing space in the room beforehand — our Delivery page has a full preparation checklist.",
      popular: true
    },
    {
      id: "returns-request",
      category: "returns",
      question: "How do I request a return?",
      answer: "You can start a return request through our Returns &amp; Refunds page, or by getting in touch with our team directly."
    },
    {
      id: "returns-damaged",
      category: "returns",
      question: "What happens if my furniture arrives damaged?",
      answer: "If your furniture arrives damaged, please contact us as soon as possible with details and, where possible, photos, and we'll help put it right."
    },
    {
      id: "returns-refunds",
      category: "returns",
      question: "How are refunds handled?",
      answer: "For a change-of-mind return, we refund you within 14 days after we receive the goods back, or after you provide evidence that you have sent them back, whichever is earlier. For faulty goods, we refund you within 14 days of agreeing that you are entitled to a refund. Refunds are paid using the same method as your original payment, and card refund timing depends on your bank. Full details are on our Returns &amp; Refunds page."
    },
    {
      id: "returns-exchange",
      category: "returns",
      question: "Can I request an exchange?",
      answer: "Our Returns &amp; Refunds page does not currently describe an exchange process. For questions about changing an item, please contact our team and we'll help you with the options available."
    },
    {
      id: "payments-methods",
      category: "payments",
      question: "Which payment methods are available?",
      answer: "Payment methods are shown at checkout, including Visa, Mastercard, Apple Pay and Google Pay. If you have a specific question about payment options, our team can confirm what's available."
    },
    {
      id: "payments-when",
      category: "payments",
      question: "When is payment taken?",
      answer: "Payment timing is confirmed as part of the checkout process for your order."
    },
    {
      id: "payments-secure",
      category: "payments",
      question: "Is my payment information secure?",
      answer: "Payment information is handled through our checkout process. If you have specific security questions, our team is happy to talk you through it."
    },
    {
      id: "account-create",
      category: "account",
      question: "How do I create an account?",
      answer: "You can create an account from the Create Account page — it only takes a moment and lets you track orders and save your wishlist.",
      popular: true
    },
    {
      id: "account-forgot",
      category: "account",
      question: "I forgot my password. What should I do?",
      answer: "Use the Forgot Password page to request a password reset, and follow the instructions from there."
    },
    {
      id: "account-update",
      category: "account",
      question: "How do I update my account details?",
      answer: "You can review and update your account details from your account area once you're logged in."
    },
    {
      id: "care-furniture",
      category: "care",
      question: "How should I care for my furniture?",
      answer: "Care requirements vary by material and fabric — check the product page for your specific piece, or contact us if you'd like guidance."
    },
    {
      id: "care-contact",
      category: "care",
      question: "How can I contact Rabbora Living?",
      answer: "You can reach our team any time through the Contact Us page."
    },
    {
      id: "orders-cancel",
      category: "orders",
      question: "How do I cancel an order?",
      answer: "If you have changed your mind, you may be able to cancel within 14 days of receiving your goods. Made-to-order items are not automatically excluded, but items made to your specification or clearly personalised are. Our Returns &amp; Refunds page explains the position in full. To cancel, please contact our team using the details on our Contact Us page."
    },
    {
      id: "orders-confirmation",
      category: "orders",
      question: "Will I receive an order confirmation?",
      answer: "Yes. After you place an order, you will receive an order confirmation email. It includes your order number, which you can use to track your order."
    },
    {
      id: "delivery-areas",
      category: "delivery",
      question: "Where do you deliver?",
      answer: "We offer free UK delivery on bed frames. Delivery to your postcode is confirmed by our team, so please contact us to confirm delivery to your area before you order. You can find more on our Delivery Information page."
    },
    {
      id: "delivery-home",
      category: "delivery",
      question: "Do I need to be home for delivery?",
      answer: "In most cases, yes. Someone should be available to receive the delivery. We'll confirm what is needed for your specific order."
    },
    {
      id: "delivery-rapid",
      category: "delivery",
      question: "What are Rapid Delivery beds?",
      answer: "Rapid Delivery beds are handmade bed frames selected for faster dispatch on selected sizes and fabrics. You can see the Rapid Delivery collection on our Rapid Delivery Beds page."
    },
    {
      id: "tracking-guest",
      category: "tracking",
      question: "Can I track my order without an account?",
      answer: "Yes. Use the Track Your Order page with the order number from your confirmation email and the email address you used to order."
    },
    {
      id: "tracking-account",
      category: "tracking",
      question: "Can I track an order from my account?",
      answer: "Yes. If you are signed in, you can view your orders and the delivery tracking for each one from your account area."
    },
    {
      id: "tracking-delay",
      category: "tracking",
      question: "Why might tracking updates take time?",
      answer: "Tracking details are added as your order moves through processing and dispatch, and they depend on the courier information we receive. Updates are not live GPS, so some stages may take time to appear."
    },
    {
      id: "products-ottoman",
      category: "products",
      question: "What is an ottoman storage bed?",
      answer: "An ottoman bed has a slatted base with easy lift access to storage underneath. You can see the options on our Slatted Ottoman Storage page."
    },
    {
      id: "products-solid-base",
      category: "products",
      question: "What is a solid base bed?",
      answer: "Solid base ottomans have a reinforced solid base for maximum support. You can see the options on our Solid Ottoman Storage page."
    },
    {
      id: "products-custom",
      category: "products",
      question: "Can I choose a custom fabric or size?",
      answer: "Some products offer custom fabric, colour or size options. You can see which options are available on each product page. Whether a custom selection can be cancelled depends on our Returns &amp; Refunds page."
    },
    {
      id: "products-assembly",
      category: "products",
      question: "Is assembly available?",
      answer: "Where assembly is offered for a product, it appears as an option on that product's page, with its price."
    },
    {
      id: "mattress-types",
      category: "products",
      question: "What types of mattress do you offer?",
      answer: "We offer pocket spring, memory foam, hybrid and orthopaedic mattresses. Memory foam contours to the body and reduces motion transfer between sleeping partners. Pocket spring mattresses use individually wrapped coils for even support across the sleep surface. Each product page shows the details for that mattress."
    },
    {
      id: "mattress-fit",
      category: "products",
      question: "Will a mattress fit my bed frame?",
      answer: "Please check the mattress size against the dimensions of your bed frame on its product page before you order. If you are unsure, contact our team."
    },
    {
      id: "payments-failed",
      category: "payments",
      question: "What happens if my payment does not go through?",
      answer: "If a payment does not go through, you will see a message at checkout. You can try again, or contact our team for help."
    },
    {
      id: "returns-change-of-mind",
      category: "returns",
      question: "Can I return an item because I have changed my mind?",
      answer: "For online and other distance orders, you can cancel within 14 days of receiving your goods without giving a reason, unless an exception applies. Our Returns &amp; Refunds page explains how to return goods and how refunds are made."
    },
    {
      id: "returns-bespoke",
      category: "returns",
      question: "Can I cancel a bespoke or personalised item?",
      answer: "Items genuinely made to your specification or clearly personalised are excluded from the 14-day cancellation right. Made-to-order items are not automatically excluded, so please check our Returns &amp; Refunds page or contact us if you are unsure."
    },
    {
      id: "returns-faulty",
      category: "returns",
      question: "What if my product is faulty?",
      answer: "If a product is faulty, you have rights under the Consumer Rights Act 2015, including a right to reject within 30 days of delivery. Please contact our team with your order number and details of the fault."
    },
    {
      id: "warranty-coverage",
      category: "warranty",
      question: "What does the warranty cover?",
      answer: "Every bed frame and mattress we sell is backed by a 24-month warranty covering defects in materials and workmanship from the date of purchase. Bedding, electrical components and accessories are covered only where this is expressly stated on the product page. Our <a href=\"warranty.html\">warranty page</a> has the full details."
    },
    {
      id: "warranty-report",
      category: "warranty",
      question: "How do I report a product fault?",
      answer: "Please contact our team with your order number, a description of the fault and photographs where possible. Our team will confirm the next steps for your claim."
    },
    {
      id: "warranty-claim",
      category: "warranty",
      question: "How do I make a warranty claim?",
      answer: "Contact our team with your order number and details of the fault, and we will confirm how to proceed with your claim. You can find more information on our warranty page."
    }
  ];

  // Resolve a couple of answers to real, existing routes rather than
  // leaving plain text — done here (once) instead of duplicating link
  // markup throughout the data above.
  var LINK_REPLACEMENTS = {
    "delivery-how": { text: "Delivery Information page", href: "delivery.html" },
    "delivery-before": { text: "Delivery page", href: "delivery.html" },
    "returns-request": { text: "Returns &amp; Refunds page", href: "returns.html" },
    "returns-refunds": { text: "Returns &amp; Refunds page", href: "returns.html" },
    "account-create": { text: "Create Account page", href: "register.html" },
    "account-forgot": { text: "Forgot Password page", href: "forget-password.html" },
    "care-contact": { text: "Contact Us page", href: "contact.html" },
    "orders-status": { text: "Track Your Order page", href: "track-order.html" },
    "delivery-dispatch": { text: "Track Your Order page", href: "track-order.html" },
    "delivery-track": { text: "Track Your Order page", href: "track-order.html" },
    "delivery-how-track": { text: "Track Your Order page", href: "track-order.html" },
    "delivery-courier": { text: "Track Your Order page", href: "track-order.html" },
    "delivery-after-dispatch": { text: "Track Your Order page", href: "track-order.html" },
    "delivery-delivered": { text: "Track Your Order page", href: "track-order.html" },
    "delivery-not-updated": { text: "Contact Us page", href: "contact.html" },
    "delivery-contact": { text: "Contact Us page", href: "contact.html" },
    "orders-cancel": { text: "Returns &amp; Refunds page", href: "returns.html" },
    "delivery-areas": { text: "Delivery Information page", href: "delivery.html" },
    "delivery-rapid": { text: "Rapid Delivery Beds page", href: "rapid-delivery-beds.html" },
    "tracking-guest": { text: "Track Your Order page", href: "track-order.html" },
    "products-ottoman": { text: "Slatted Ottoman Storage page", href: "ottoman-beds.html" },
    "products-solid-base": { text: "Solid Ottoman Storage page", href: "solid-base-ottomans.html" },
    "products-custom": { text: "Returns &amp; Refunds page", href: "returns.html" },
    "returns-change-of-mind": { text: "Returns &amp; Refunds page", href: "returns.html" },
    "returns-bespoke": { text: "Returns &amp; Refunds page", href: "returns.html" }
  };

  function resolvedAnswer(item) {
    var link = LINK_REPLACEMENTS[item.id];
    if (!link) return item.answer;
    return item.answer.replace(link.text, '<a href="' + link.href + '">' + link.text + '</a>');
  }

  var ICONS = {
    orders: '<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><path d="M2.5 6.5L10 2.5l7.5 4v7L10 17.5l-7.5-4v-7z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
    products: '<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><rect x="3" y="4" width="14" height="12" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M6 8h8M6 11.5h5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>',
    delivery: '<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><path d="M1.5 5h9v8h-9zM10.5 8.5h4l3 3V13h-7z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>',
    returns: '<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><path d="M4 10a6 6 0 0 1 10.2-4.2M16 10a6 6 0 0 1-10.2 4.2" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M14.6 3.4v3h-3M5.4 16.6v-3h3" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    payments: '<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><rect x="2.5" y="5" width="15" height="10.5" rx="1.4" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M2.5 8.3h15" stroke="currentColor" stroke-width="1.4"/></svg>',
    account: '<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="6.5" r="3.2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M3.5 17c1.2-3.4 4-5 6.5-5s5.3 1.6 6.5 5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>',
    care: '<svg width="18" height="18" viewBox="0 0 20 20" aria-hidden="true"><path d="M10 17s-6.5-3.9-8.2-8.1C.6 6 2 3 5.1 3c1.9 0 3.4 1.1 4.9 3 1.5-1.9 3-3 4.9-3 3.1 0 4.5 3 3.3 5.9C16.5 13.1 10 17 10 17z" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linejoin="round"/></svg>'
  };

  // New categories reuse the existing delivery and care icons.
  ICONS.tracking = ICONS.delivery;
  ICONS.warranty = ICONS.care;

  var state = {
    activeCategory: "all",
    searchTerm: ""
  };

  function renderCategories() {
    var container = document.getElementById("faqCategories");
    if (!container) return;

    var html = CATEGORIES.map(function (cat) {
      var pressed = cat.id === state.activeCategory;
      return (
        '<button type="button" class="faq-category-btn" data-category="' + escapeHtml(cat.id) + '" aria-pressed="' + pressed + '">' +
          escapeHtml(cat.label) +
        '</button>'
      );
    }).join("");

    container.innerHTML = html;
  }

  function renderPopular() {
    var container = document.getElementById("faqPopularGrid");
    if (!container) return;

    var popularItems = FAQ_ITEMS.filter(function (item) {
      return item.popular;
    });

    var html = popularItems.map(function (item) {
      return (
        '<button type="button" class="faq-popular-card faq-reveal" data-popular-link="' + escapeHtml(item.id) + '">' +
          '<span class="faq-popular-card__icon">' + (ICONS[item.category] || "") + '</span>' +
          '<span class="faq-popular-card__text">' + escapeHtml(item.question) + '</span>' +
        '</button>'
      );
    }).join("");

    container.innerHTML = html;
  }

  function buildFaqItemHtml(item) {
    return (
      '<div class="faq-item" id="faq-item-' + escapeHtml(item.id) + '" data-faq-id="' + escapeHtml(item.id) + '" data-category="' + escapeHtml(item.category) + '">' +
        '<span class="faq-item__category">' + escapeHtml(CATEGORY_LABELS[item.category] || item.category) + '</span>' +
        '<button type="button" class="faq-item__toggle" id="faq-toggle-' + escapeHtml(item.id) + '" aria-expanded="false" aria-controls="faq-panel-' + escapeHtml(item.id) + '">' +
          '<span>' + escapeHtml(item.question) + '</span>' +
          '<svg width="16" height="16" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 2v12M2 8h12" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>' +
        '</button>' +
        '<div class="faq-item__panel" id="faq-panel-' + escapeHtml(item.id) + '" role="region" aria-labelledby="faq-toggle-' + escapeHtml(item.id) + '">' +
          '<div class="faq-item__panel-inner">' +
            '<p>' + resolvedAnswer(item) + '</p>' +
          '</div>' +
        '</div>' +
      '</div>'
    );
  }

  function renderFaqList() {
    var container = document.getElementById("faqList");
    if (!container) return;

    var html = FAQ_ITEMS.map(buildFaqItemHtml).join("");
    container.innerHTML = html;
  }

  function matchesSearch(item, term) {
    if (!term) return true;
    var haystack = (
      item.question + " " + item.answer + " " + (CATEGORY_LABELS[item.category] || item.category)
    ).toLowerCase();
    return haystack.indexOf(term.toLowerCase()) !== -1;
  }

  function applyFilters() {
    var listEl = document.getElementById("faqList");
    var noResultsEl = document.getElementById("faqNoResults");
    var countEl = document.getElementById("faqResultsCount");
    if (!listEl || !noResultsEl) return;

    var visibleCount = 0;

    FAQ_ITEMS.forEach(function (item) {
      var el = document.getElementById("faq-item-" + item.id);
      if (!el) return;

      var categoryMatches = state.activeCategory === "all" || item.category === state.activeCategory;
      var searchMatches = matchesSearch(item, state.searchTerm);
      var shouldShow = categoryMatches && searchMatches;

      if (shouldShow) {
        visibleCount++;
        el.hidden = false;
        el.classList.remove("is-filtering-out");
      } else {
        el.hidden = true;
        el.classList.remove("is-filtering-out");
      }
    });

    noResultsEl.hidden = visibleCount > 0;
    listEl.hidden = visibleCount === 0;

    if (countEl) {
      countEl.textContent = visibleCount === 0
        ? "No questions found."
        : visibleCount + " question" + (visibleCount === 1 ? "" : "s") + " shown.";
    }
  }

  function initCategoryFilter() {
    var container = document.getElementById("faqCategories");
    if (!container) return;

    container.addEventListener("click", function (event) {
      var btn = event.target.closest(".faq-category-btn");
      if (!btn) return;

      state.activeCategory = btn.getAttribute("data-category");
      qsa(".faq-category-btn", container).forEach(function (otherBtn) {
        otherBtn.setAttribute("aria-pressed", String(otherBtn === btn));
      });

      applyFilters();
    });
  }

  function initSearch() {
    var input = document.getElementById("faqSearchInput");
    var clearBtn = document.getElementById("faqSearchClear");
    if (!input) return;

    input.addEventListener("input", function () {
      state.searchTerm = input.value.trim();
      if (clearBtn) clearBtn.classList.toggle("is-visible", state.searchTerm.length > 0);
      applyFilters();
    });

    if (clearBtn) {
      clearBtn.addEventListener("click", function () {
        input.value = "";
        state.searchTerm = "";
        clearBtn.classList.remove("is-visible");
        applyFilters();
        input.focus();
      });
    }
  }

  function initNoResultsReset() {
    var resetBtn = document.getElementById("faqNoResultsReset");
    var input = document.getElementById("faqSearchInput");
    var clearBtn = document.getElementById("faqSearchClear");
    var categoriesContainer = document.getElementById("faqCategories");
    if (!resetBtn) return;

    resetBtn.addEventListener("click", function () {
      state.searchTerm = "";
      state.activeCategory = "all";
      if (input) input.value = "";
      if (clearBtn) clearBtn.classList.remove("is-visible");
      if (categoriesContainer) {
        qsa(".faq-category-btn", categoriesContainer).forEach(function (btn) {
          btn.setAttribute("aria-pressed", String(btn.getAttribute("data-category") === "all"));
        });
      }
      applyFilters();
      if (input) input.focus();
    });
  }

  function openFaqItem(id) {
    var item = document.getElementById("faq-item-" + id);
    var toggle = document.getElementById("faq-toggle-" + id);
    if (!item || !toggle) return;

    // Close any other open item first, matching the single-open
    // accordion behaviour used elsewhere.
    qsa(".faq-item.is-open").forEach(function (openItem) {
      if (openItem !== item) {
        openItem.classList.remove("is-open");
        var openToggle = qs(".faq-item__toggle", openItem);
        if (openToggle) openToggle.setAttribute("aria-expanded", "false");
      }
    });

    item.classList.add("is-open");
    toggle.setAttribute("aria-expanded", "true");
  }

  function initAccordion() {
    var list = document.getElementById("faqList");
    if (!list) return;

    list.addEventListener("click", function (event) {
      var toggle = event.target.closest(".faq-item__toggle");
      if (!toggle) return;

      var item = toggle.closest(".faq-item");
      var isOpen = item.classList.contains("is-open");

      qsa(".faq-item", list).forEach(function (otherItem) {
        if (otherItem !== item) {
          otherItem.classList.remove("is-open");
          var otherToggle = qs(".faq-item__toggle", otherItem);
          if (otherToggle) otherToggle.setAttribute("aria-expanded", "false");
        }
      });

      item.classList.toggle("is-open", !isOpen);
      toggle.setAttribute("aria-expanded", String(!isOpen));
    });
  }

  function initPopularLinks() {
    var container = document.getElementById("faqPopularGrid");
    if (!container) return;

    container.addEventListener("click", function (event) {
      var card = event.target.closest("[data-popular-link]");
      if (!card) return;

      var id = card.getAttribute("data-popular-link");

      // Make sure the category filter and search state don't hide the
      // target item before we try to scroll to and open it.
      state.activeCategory = "all";
      state.searchTerm = "";
      var input = document.getElementById("faqSearchInput");
      var clearBtn = document.getElementById("faqSearchClear");
      if (input) input.value = "";
      if (clearBtn) clearBtn.classList.remove("is-visible");
      var categoriesContainer = document.getElementById("faqCategories");
      if (categoriesContainer) {
        qsa(".faq-category-btn", categoriesContainer).forEach(function (btn) {
          btn.setAttribute("aria-pressed", String(btn.getAttribute("data-category") === "all"));
        });
      }
      applyFilters();

      var target = document.getElementById("faq-item-" + id);

      // Open the item first — this must succeed regardless of whether
      // smooth-scrolling is available, so a user's click always does
      // the one thing that matters most: reveal the answer.
      openFaqItem(id);

      if (target && typeof target.scrollIntoView === "function") {
        try {
          target.scrollIntoView({ behavior: "smooth", block: "center" });
        } catch (err) {
          // Some environments don't support the options object form —
          // fall back to the no-argument call rather than losing the
          // scroll entirely.
          try {
            target.scrollIntoView();
          } catch (err2) {
            // Scrolling isn't essential — the item is already open.
          }
        }
      }
    });
  }

  function initHeroParticles() {
    var container = document.getElementById("faqHeroParticles");
    if (!container) return;

    var reduceMotion = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if (reduceMotion) return;

    var particleCount = 8;
    var positions = [
      { top: "12%", left: "10%" }, { top: "20%", left: "84%" },
      { top: "66%", left: "6%" }, { top: "74%", left: "90%" },
      { top: "8%", left: "48%" }, { top: "84%", left: "44%" },
      { top: "40%", left: "4%" }, { top: "46%", left: "94%" }
    ];

    var fragment = document.createDocumentFragment();
    for (var p = 0; p < particleCount; p++) {
      var particle = document.createElement("span");
      particle.className = "faq-hero__particle";
      var pos = positions[p % positions.length];
      particle.style.top = pos.top;
      particle.style.left = pos.left;
      particle.style.setProperty("--particle-size", (2 + (p % 2)) + "px");
      particle.style.setProperty("--particle-duration", (12 + p * 1.1) + "s");
      particle.style.setProperty("--particle-delay", (p * -1.9) + "s");
      fragment.appendChild(particle);
    }
    container.appendChild(fragment);
  }

  function initScrollReveal() {
    var revealTargets = qsa(".faq-reveal");

    if (!("IntersectionObserver" in window)) {
      revealTargets.forEach(function (el) { el.classList.add("is-visible"); });
      return;
    }

    var observer = new IntersectionObserver(
      function (entries, obs) {
        entries.forEach(function (entry) {
          if (entry.isIntersecting) {
            entry.target.classList.add("is-visible");
            obs.unobserve(entry.target);
          }
        });
      },
      { threshold: 0.15, rootMargin: "0px 0px -8% 0px" }
    );

    revealTargets.forEach(function (el) {
      observer.observe(el);
    });
  }

  function initFaqPage() {
    renderCategories();
    renderPopular();
    renderFaqList();
    applyFilters();

    initCategoryFilter();
    initSearch();
    initNoResultsReset();
    initAccordion();
    initPopularLinks();
    initHeroParticles();
    initScrollReveal();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", initFaqPage);
  } else {
    initFaqPage();
  }
})();