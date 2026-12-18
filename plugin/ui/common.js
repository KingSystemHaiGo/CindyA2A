'use strict';
// Shared page-side bridge (mainView / panel / settings).
// Pages never call Node directly: they talk to main.js over BroadcastChannel.
(function () {
  var CHANNEL = 'cindy-a2a-ui';
  var seq = 0;
  var pending = new Map();
  var stateListeners = [];
  var routineListeners = [];
  var errorListeners = [];
  var lastState = null;
  var bus = null;
  try { bus = new BroadcastChannel(CHANNEL); } catch (e) { bus = null; }

  var PAGE_LANG_AT_LOAD = document.documentElement.lang || 'en';
  var currentLang = PAGE_LANG_AT_LOAD;
  var localeResolved = false;

  // Host contract: uiLocale ?? locale is the only source of truth (no browser-language guess).
  // Bundled resources are zh-CN / en only; any other locale falls back to English.
  function resolveHostLang(raw) {
    var s = String(raw == null ? '' : raw).toLowerCase();
    if (s.indexOf('zh') === 0) return 'zh-CN';
    return 'en';
  }
  function isZh() {
    return resolveHostLang(currentLang).toLowerCase().indexOf('zh') === 0;
  }
  // Read /app-context once, synchronously, so pages pick the host language before painting.
  (function readHostLocaleSync() {
    try {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', '/app-context', false);
      xhr.send(null);
      if (xhr.status >= 200 && xhr.status < 300) {
        var parsed = JSON.parse(xhr.responseText || '{}');
        var ctx = (parsed && (parsed.context || parsed)) || {};
        var raw = ctx.uiLocale || ctx.locale || null;
        if (raw) {
          currentLang = resolveHostLang(raw);
          document.documentElement.lang = currentLang;
          localeResolved = true;
        }
      }
    } catch (e) { /* old host without /app-context: keep page language */ }
  })();
  function applyHostLocale(raw) {
    if (!raw) return;
    var lang = resolveHostLang(raw);
    var previous = currentLang;
    currentLang = lang;
    document.documentElement.lang = lang;
    if (localeResolved && previous !== lang) {
      // Page text was built for the old language: reload once so every page re-renders consistently.
      try {
        var key = 'cindy-a2a-locale-reload';
        if (sessionStorage.getItem(key) !== lang) {
          sessionStorage.setItem(key, lang);
          location.reload();
        }
      } catch (e) { /* ignore */ }
    }
    localeResolved = true;
  }

  function request(action, payload, timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (!bus) { reject(new Error('BroadcastChannel unavailable')); return; }
      var reqId = 'ui_' + (++seq) + '_' + Math.random().toString(16).slice(2);
      var timer = setTimeout(function () {
        if (pending.has(reqId)) {
          pending.delete(reqId);
          reject(new Error('UI request timeout: ' + action));
        }
      }, timeoutMs || 15000);
      pending.set(reqId, { resolve: resolve, reject: reject, timer: timer });
      bus.postMessage({ type: 'ui/request', reqId: reqId, action: action, payload: payload || {} });
    });
  }

  if (bus) {
    bus.onmessage = function (ev) {
      var msg = ev && ev.data;
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ui/response') {
        var p = pending.get(msg.reqId);
        if (!p) return;
        clearTimeout(p.timer);
        pending.delete(msg.reqId);
        if (msg.ok) p.resolve(msg.result);
        else {
          var err = new Error(msg.error || 'UI action failed');
          err.code = msg.code;
          p.reject(err);
        }
        return;
      }
      if (msg.type === 'state') {
        lastState = msg;
        if (msg.ui_locale) applyHostLocale(msg.ui_locale);
        stateListeners.forEach(function (fn) { try { fn(msg); } catch (e) { /* ignore */ } });
        return;
      }
      if (msg.type === 'locale') {
        applyHostLocale(msg.lang || msg.locale);
        return;
      }
      if (msg.type === 'worker-error') {
        errorListeners.forEach(function (fn) { try { fn(msg.message); } catch (e) { /* ignore */ } });
        return;
      }
      if (msg.type === 'confirm-fallback') {
        try { showToast(msg.message || (isZh() ? '本机确认弹窗不可用，已暂停且未做任何更改' : 'Native confirmation unavailable; nothing changed')); } catch (e) { /* ignore */ }
      }
    };
  }

  async function wake() {
    try { await fetch('/wake'); } catch (e) { /* main may already be running */ }
  }

  var ICON_SHAPES = {
    plus: '<path d="M5 12h14"/><path d="M12 5v14"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    settings: '<path d="M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z"/><circle cx="12" cy="12" r="3"/>',
    'user-plus': '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M19 8v6"/><path d="M22 11h-6"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    'user-minus': '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 11h-6"/>',
    'chevron-right': '<path d="m9 18 6-6-6-6"/>',
    'chevron-down': '<path d="m6 9 6 6 6-6"/>',
    hash: '<path d="M4 9h16"/><path d="M4 15h16"/><path d="M10 3 8 21"/><path d="m16 3-2 18"/>',
    'book-open': '<path d="M12 7v14"/><path d="M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"/>',
    'check-square': '<path d="m9 11 3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',
    pause: '<rect x="6" y="4" width="4" height="16" rx="1"/><rect x="14" y="4" width="4" height="16" rx="1"/>',
    play: '<path d="M6 3 20 12 6 21 6 3Z"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M10 11v6"/><path d="M14 11v6"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    'refresh-cw': '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M16 16h5v5"/>',
    'arrow-up-right': '<path d="M7 7h10v10"/><path d="M7 17 17 7"/>',
    'folder-plus': '<path d="M12 10v6"/><path d="M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
    check: '<path d="M20 6 9 17l-5-5"/>'
  };
  function icon(name, size) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('width', String(size || 16));
    svg.setAttribute('height', String(size || 16));
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.75');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('class', 'icon');
    svg.innerHTML = ICON_SHAPES[name] || ICON_SHAPES.plus;
    return svg;
  }

  var toastTimer = null;
  function showToast(text) {
    var n = document.getElementById('settings-toast');
    if (!n) {
      n = document.createElement('div');
      n.id = 'settings-toast';
      n.className = 'save-toast';
      n.setAttribute('role', 'status');
      document.body.appendChild(n);
    }
    n.textContent = String(text || '');
    n.classList.add('visible');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { n.classList.remove('visible'); }, 1500);
  }

  window.GuildUI = {
    isZh: isZh,
    icon: icon,
    showToast: showToast,
    iconNames: Object.keys(ICON_SHAPES),
    wake: wake,
    request: request,
    onState: function (fn) { stateListeners.push(fn); if (lastState) fn(lastState); },
    onRoutine: function (fn) { routineListeners.push(fn); },
    onError: function (fn) { errorListeners.push(fn); },
    getLastState: function () { return lastState; },
    esc: function (v) { return String(v == null ? '' : v); },
    el: function (tag, attrs, children) {
      var node = document.createElement(tag);
      if (attrs) {
        Object.keys(attrs).forEach(function (k) {
          if (k === 'text') node.textContent = attrs[k];
          else if (k === 'className') node.className = attrs[k];
          else if (k === 'disabled') node.disabled = !!attrs[k];
          else if (k === 'checked') node.checked = !!attrs[k];
          else if (k.indexOf('on') === 0 && typeof attrs[k] === 'function') node.addEventListener(k.slice(2).toLowerCase(), attrs[k]);
          else if (attrs[k] !== undefined && attrs[k] !== null) node.setAttribute(k, String(attrs[k]));
        });
      }
      (children || []).forEach(function (c) {
        if (c === null || c === undefined) return;
        node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
      });
      return node;
    },
    initPage: async function () {
      await wake();
      request('state/full', {}).then(function (res) {
        var msg;
        if (res && res.snapshot) {
          msg = { type: 'state', snapshot: res.snapshot, routine: res.routine || null, companions: res.companions || null, targets: res.targets || null, host_devices: res.host_devices || null, ui_locale: res.ui_locale || null };
        } else if (res) {
          msg = { type: 'state', snapshot: res, routine: null, companions: null, ui_locale: null };
        } else return;
        if (msg.ui_locale) applyHostLocale(msg.ui_locale);
        lastState = msg;
        stateListeners.forEach(function (fn) { try { fn(msg); } catch (e) { /* ignore */ } });
      }).catch(function () { /* main may still be booting; state broadcast will follow */ });
    }
  };
})();
