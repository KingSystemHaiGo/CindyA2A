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

  function isZh() {
    var lang = (document.documentElement.lang || navigator.language || 'en').toLowerCase();
    return lang.indexOf('zh') === 0;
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
        stateListeners.forEach(function (fn) { try { fn(msg); } catch (e) { /* ignore */ } });
        return;
      }
      if (msg.type === 'worker-error') {
        errorListeners.forEach(function (fn) { try { fn(msg.message); } catch (e) { /* ignore */ } });
      }
    };
  }

  async function wake() {
    try { await fetch('/wake'); } catch (e) { /* main may already be running */ }
  }

  window.GuildUI = {
    isZh: isZh,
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
          else if (k.indexOf('on') === 0 && typeof attrs[k] === 'function') node.addEventListener(k.slice(2), attrs[k]);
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
          msg = { type: 'state', snapshot: res.snapshot, routine: res.routine || null, companions: res.companions || null };
        } else if (res) {
          msg = { type: 'state', snapshot: res, routine: null, companions: null };
        } else return;
        lastState = msg;
        stateListeners.forEach(function (fn) { try { fn(msg); } catch (e) { /* ignore */ } });
      }).catch(function () { /* main may still be booting; state broadcast will follow */ });
    }
  };
})();
