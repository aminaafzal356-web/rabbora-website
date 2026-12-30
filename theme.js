/* ==========================================================================
   Rabbora Living – theme switcher
   - Three themes: Emerald Gold (default), Ivory Champagne, Silver Platinum
   - Choice is stored in localStorage under "rabbora-theme" (try/catch guarded)
   - Desktop (≥1024px): switcher sits at the right of the announcement bar
   - Mobile/tablet (<1024px): switcher sits in the mobile menu drawer
   - Keyboard: Arrow keys, Home and End move the selection (radiogroup pattern)
   ========================================================================== */
(function () {
  'use strict';

  var STORAGE_KEY = 'rabbora-theme';
  var DEFAULT_THEME = 'emerald-gold';
  var THEMES = [
    { id: 'emerald-gold', label: 'Emerald Gold' },
    { id: 'ivory-champagne', label: 'Ivory Champagne' },
    { id: 'silver-platinum', label: 'Silver Platinum' }
  ];

  var root = document.documentElement;
  var liveRegion = null;

  function isKnown(id) {
    for (var i = 0; i < THEMES.length; i++) {
      if (THEMES[i].id === id) return true;
    }
    return false;
  }

  function readStored() {
    try {
      var v = window.localStorage.getItem(STORAGE_KEY);
      return isKnown(v) ? v : null;
    } catch (e) {
      return null;
    }
  }

  function writeStored(id) {
    try {
      window.localStorage.setItem(STORAGE_KEY, id);
    } catch (e) {
      /* storage unavailable (private mode, blocked) – theme still applies */
    }
  }

  function labelFor(id) {
    for (var i = 0; i < THEMES.length; i++) {
      if (THEMES[i].id === id) return THEMES[i].label;
    }
    return THEMES[0].label;
  }

  function syncButtons(id) {
    var buttons = document.querySelectorAll('.theme-switcher__btn');
    for (var i = 0; i < buttons.length; i++) {
      var checked = buttons[i].getAttribute('data-theme-id') === id;
      buttons[i].setAttribute('aria-checked', checked ? 'true' : 'false');
      buttons[i].setAttribute('tabindex', checked ? '0' : '-1');
    }
  }

  function applyTheme(id, options) {
    var opts = options || {};
    if (!isKnown(id)) id = DEFAULT_THEME;
    root.setAttribute('data-theme', id);
    syncButtons(id);
    if (opts.persist) writeStored(id);
    if (opts.announce && liveRegion) {
      liveRegion.textContent = 'Theme set to ' + labelFor(id) + '.';
    }
  }

  function currentTheme() {
    return root.getAttribute('data-theme') || DEFAULT_THEME;
  }

  function buildGroup(groupId, labelId) {
    var group = document.createElement('div');
    group.className = 'theme-switcher';
    group.setAttribute('role', 'radiogroup');
    group.setAttribute('aria-labelledby', labelId);

    for (var i = 0; i < THEMES.length; i++) {
      var t = THEMES[i];
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'theme-switcher__btn';
      btn.setAttribute('role', 'radio');
      btn.setAttribute('data-theme-id', t.id);
      btn.setAttribute('aria-checked', 'false');
      btn.setAttribute('tabindex', '-1');

      var swatch = document.createElement('span');
      swatch.className = 'theme-switcher__swatch theme-switcher__swatch--' + t.id;
      swatch.setAttribute('aria-hidden', 'true');

      var text = document.createElement('span');
      text.textContent = t.label;

      btn.appendChild(swatch);
      btn.appendChild(text);
      group.appendChild(btn);
    }
    return group;
  }

  function buildLabel(id) {
    var label = document.createElement('span');
    label.className = 'theme-switcher__label';
    label.id = id;
    label.textContent = 'Theme';
    return label;
  }

  function onGroupKeydown(event) {
    var key = event.key;
    var buttons = Array.prototype.slice.call(event.currentTarget.querySelectorAll('.theme-switcher__btn'));
    var index = buttons.indexOf(event.target);
    if (index === -1) return;
    var next = null;
    if (key === 'ArrowRight' || key === 'ArrowDown') next = (index + 1) % buttons.length;
    else if (key === 'ArrowLeft' || key === 'ArrowUp') next = (index - 1 + buttons.length) % buttons.length;
    else if (key === 'Home') next = 0;
    else if (key === 'End') next = buttons.length - 1;
    if (next === null) return;
    event.preventDefault();
    var id = buttons[next].getAttribute('data-theme-id');
    applyTheme(id, { persist: true, announce: true });
    buttons[next].focus();
  }

  function onGroupClick(event) {
    var btn = event.target.closest ? event.target.closest('.theme-switcher__btn') : null;
    if (!btn) return;
    var id = btn.getAttribute('data-theme-id');
    applyTheme(id, { persist: true, announce: true });
  }

  function mount(container, asListItem, className, labelId) {
    var wrapper = document.createElement(asListItem ? 'li' : 'div');
    wrapper.className = className;
    var label = buildLabel(labelId);
    var group = buildGroup(labelId + '-group', labelId);
    group.addEventListener('keydown', onGroupKeydown);
    group.addEventListener('click', onGroupClick);
    wrapper.appendChild(label);
    wrapper.appendChild(group);
    container.appendChild(wrapper);
  }

  function init() {
    var stored = readStored();
    applyTheme(stored || currentTheme(), { persist: false, announce: false });

    liveRegion = document.createElement('div');
    liveRegion.className = 'theme-switcher__status';
    liveRegion.setAttribute('role', 'status');
    liveRegion.setAttribute('aria-live', 'polite');
    document.body.appendChild(liveRegion);

    var announcement = document.querySelector('.announcement-bar');
    var mainList = document.querySelector('.main-nav__list');
    var drawerList = document.querySelector('.mobile-nav__list');

    if (announcement) {
      mount(announcement, false, 'theme-switcher-item--desktop', 'theme-switcher-label-desktop');
    } else if (mainList) {
      mount(mainList, true, 'theme-switcher-item--desktop', 'theme-switcher-label-desktop');
    }

    if (drawerList) {
      mount(drawerList, true, 'theme-switcher-item--drawer', 'theme-switcher-label-drawer');
    }

    syncButtons(currentTheme());
  }

  // Cross-tab sync: a change in another tab applies here without writing back
  window.addEventListener('storage', function (event) {
    if (event.key !== STORAGE_KEY) return;
    var id = isKnown(event.newValue) ? event.newValue : DEFAULT_THEME;
    applyTheme(id, { persist: false, announce: false });
  });

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})();