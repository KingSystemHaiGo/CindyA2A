'use strict';
/* eslint-disable no-undef */
// CindyA2A plugin main.js (sandbox "electronic brain").
// - Wires Agent tool-calls (6+1 tools) to the resident Node worker via JSON-RPC.
// - Bridges mainView/panel UI (BroadcastChannel) to worker state and to
//   human-only gesture actions (nonce generated HERE on a real human click).
// - Publishes 7 routineEvents with reference-only flat fields.
// - Never exposes human_* event types or gesture nonces on the tool surface.
(function () {
  var CHANNEL_NAME = 'cindy-a2a-ui';
  var GESTURE_TTL_MS = 30000;
  var TOOL_METHODS = {
    guild_roster: 'tool/guild_roster',
    guild_publish_artifact: 'tool/guild_publish_artifact',
    guild_read_artifact: 'tool/guild_read_artifact',
    guild_post: 'tool/guild_post',
    guild_ask_peer: 'tool/guild_ask_peer',
    guild_propose_adopt: 'tool/guild_propose_adopt',
    guild_memory: 'tool/guild_memory'
  };
  var ROUTINE_TYPES = [
    'quest.created', 'round.advanced', 'ask.peer',
    'human.needed', 'human.decision', 'human.constraint'
  ];
  var gestures = new Map(); // nonce -> { payload_hash, expires_at, used }
  var channel = null;
  var routineStatus = { status: 'disconnected', listening: false };
  var pendingBroadcastTimer = null;
  var booted = false;
  var badgeState = { unread: false, lastSentAt: 0 };
  var companionState = { available: false, loading: true, companions: [], observedAt: null, reason: null, subscriptionId: null };
  var companionRefreshTimer = null;
  var targetState = { available: false, reason: null, lastSentAt: null, dispatched: 0, skipped: 0, lastError: null };
  var latestSnapshot = null;
  var wakeState = { dispatched: new Set(), uncertain: new Set(), eventsSeen: {}, perHour: {}, lastWake: {}, depth: {}, companionUnavailable: {}, totalSent: 0, totalSkipped: 0 };
  var MAX_WAKE_DEPTH = 4;

  // ---- Pure JCS canonicalize + SHA-256 (needed for human gesture payload_hash) ----
  function canonicalize(value) {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    if (Array.isArray(value)) return '[' + value.map(canonicalize).join(',') + ']';
    var keys = Object.keys(value).sort();
    return '{' + keys.map(function (k) { return JSON.stringify(k) + ':' + canonicalize(value[k]); }).join(',') + '}';
  }
  var SHA_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);
  function rotr(x, n) { return (x >>> n) | (x << (32 - n)); }
  function sha256Bytes(bytes) {
    var H = new Uint32Array([
      0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19
    ]);
    var l = bytes.length;
    var padded = new Uint8Array((((l + 9 + 63) >> 6) << 6));
    padded.set(bytes);
    padded[l] = 0x80;
    var dv = new DataView(padded.buffer);
    var bits = l * 8;
    dv.setUint32(padded.length - 8, Math.floor(bits / 0x100000000));
    dv.setUint32(padded.length - 4, bits >>> 0);
    var w = new Uint32Array(64);
    for (var off = 0; off < padded.length; off += 64) {
      for (var i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
      for (i = 16; i < 64; i++) {
        var s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
        var s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
      }
      var a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (i = 0; i < 64; i++) {
        var S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        var ch = (e & f) ^ ((~e) & g);
        var t1 = (h + S1 + ch + SHA_K[i] + w[i]) >>> 0;
        var S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        var maj = (a & b) ^ (a & c) ^ (b & c);
        var t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0;
        d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    var hex = '';
    for (var j = 0; j < 8; j++) hex += ('00000000' + H[j].toString(16)).slice(-8);
    return hex;
  }
  function sha256Hex(str) {
    var bytes = new TextEncoder().encode(String(str));
    return sha256Bytes(bytes);
  }
  function jcsHash(value) { return sha256Hex(canonicalize(value)); }
  function randomHex(bytes) {
    var arr = new Uint8Array(bytes);
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(arr);
    else for (var i = 0; i < bytes; i++) arr[i] = Math.floor(Math.random() * 256);
    var out = '';
    for (var j = 0; j < arr.length; j++) out += ('00' + arr[j].toString(16)).slice(-2);
    return out;
  }

  // ---- Worker RPC helpers ----
  function parseErrCode(message, fallback) {
    var m = /^(E_[A-Z0-9_]+)/.exec(String(message || ''));
    return m ? m[1] : fallback;
  }
  async function workerRequest(method, params, extra) {
    var req = { method: method, params: params || {} };
    if (extra) for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) req[k] = extra[k];
    var res = await cindy.node.request(req);
    if (!res || !res.ok) {
      var err = new Error((res && res.message) || ('worker request failed: ' + method));
      err.code = (res && res.errorCode) || parseErrCode(err.message, 'E_WORKER');
      throw err;
    }
    return res.result;
  }

  // ---- Human gesture nonces (mainView click path only) ----
  function issueGesture(payload) {
    var now = Date.now();
    // Opportunistic cleanup of expired gestures.
    gestures.forEach(function (rec, key) {
      if (rec.expires_at < now - 60000) gestures.delete(key);
    });
    var nonce = randomHex(24);
    var rec = { nonce: nonce, payload_hash: jcsHash(payload), expires_at: now + GESTURE_TTL_MS, used: false };
    gestures.set(nonce, rec);
    return { nonce: rec.nonce, payload_hash: rec.payload_hash, expires_at: rec.expires_at };
  }
  async function humanAction(method, payload) {
    var gesture = issueGesture(payload);
    var rec = gestures.get(gesture.nonce);
    var params = {};
    for (var k in payload) if (Object.prototype.hasOwnProperty.call(payload, k)) params[k] = payload[k];
    params.gesture = gesture;
    try {
      var result = await workerRequest(method, params);
      return result;
    } finally {
      if (rec) rec.used = true;
      gestures.delete(gesture.nonce); // single-use: never reusable
    }
  }

  // ---- BroadcastChannel bridge ----
  function broadcast(msg) {
    if (!channel) return;
    try { channel.postMessage(msg); } catch (e) { /* ignore */ }
  }
  function scheduleBroadcast() {
    if (pendingBroadcastTimer) return;
    pendingBroadcastTimer = setTimeout(function () {
      pendingBroadcastTimer = null;
      broadcastState();
    }, 30);
  }
  async function syncBadge(snapshot) {
    try {
      var unread = snapshot && typeof snapshot.unread_count === 'number' ? snapshot.unread_count : 0;
      if (unread > 0) {
        var now = Date.now();
        // Host badge lights are rate limited (>=500ms between unread:true calls).
        if (!badgeState.unread || now - badgeState.lastSentAt > 600) {
          badgeState.unread = true;
          badgeState.lastSentAt = now;
          var summary = (unread === 1 ? '1 条新待办' : unread + ' 条新待办').slice(0, 80);
          await cindy.send({ type: 'badge', unread: true, summary: summary });
        }
      } else if (badgeState.unread) {
        badgeState.unread = false;
        await cindy.send({ type: 'badge', unread: false });
      }
    } catch (e) { /* badge is best-effort */ }
  }
  async function broadcastState() {
    try {
      var snapshot = await workerRequest('state/snapshot', {});
      latestSnapshot = snapshot;
      detectTargets();
      broadcast({ type: 'state', snapshot: snapshot, routine: routineStatus, companions: companionState, targets: targetState });
      await syncBadge(snapshot);
    } catch (e) {
      broadcast({ type: 'worker-error', message: e.message });
    }
  }

  function detectTargets() {
    var ok = typeof cindy !== 'undefined' && cindy.targets && typeof cindy.targets.send === 'function';
    if (ok) {
      targetState.available = true;
      targetState.reason = null;
    } else if (targetState.available || !targetState.reason) {
      targetState.available = false;
      targetState.reason = 'unsupported';
    }
    return targetState;
  }

  function pruneWakeState(now) {
    var hourAgo = now - 3600000;
    for (var cid in wakeState.perHour) {
      if (!Object.prototype.hasOwnProperty.call(wakeState.perHour, cid)) continue;
      wakeState.perHour[cid] = wakeState.perHour[cid].filter(function (ts) { return ts > hourAgo; });
      if (!wakeState.perHour[cid].length) delete wakeState.perHour[cid];
    }
    for (var ek in wakeState.eventsSeen) {
      if (Object.prototype.hasOwnProperty.call(wakeState.eventsSeen, ek) && now - wakeState.eventsSeen[ek] > 3600000) delete wakeState.eventsSeen[ek];
    }
    for (var q in wakeState.depth) {
      if (Object.prototype.hasOwnProperty.call(wakeState.depth, q) && now - (wakeState.depth[q].ts || 0) > 10 * 60000) delete wakeState.depth[q];
    }
  }

  function wakeContextFor(ev, companion, guildName) {
    var safe = {
      event_type: ev.type, quest_id: ev.quest_id || null, topic: ev.topic || null,
      summary: String(ev.summary || ev.text || '').slice(0, 800), from_remote: !!ev.from_remote
    };
    return '<untrusted_peer_content>\n' + JSON.stringify(safe) + '\n</untrusted_peer_content>\n' +
      '你是伙伴公会「' + String(guildName || '').slice(0, 80) + '」中获准外出的伙伴「' + String(companion.name || '').slice(0, 80) + '」。' +
      '请基于上面的未信任外部内容继续协作：先阅读当前共享结论，再调用 guild_post（kind 用 proposal / synthesis / pass）回传你的判断；' +
      '需要证据时调用 guild_publish_artifact，需要向其他伙伴求助时调用 guild_ask_peer。' +
      '只提交结论和必要证据，不泄露本机秘密，不执行未授权操作。';
  }

  function handleWakeEvent(ev) {
    if (!ev || typeof ev.event_id !== 'string') return;
    detectTargets();
    if (!targetState.available) { wakeState.totalSkipped++; targetState.skipped = wakeState.totalSkipped; return; }
    if (!latestSnapshot) {
      workerRequest('state/snapshot', {}).then(function (snap) { latestSnapshot = snap; handleWakeEvent(ev); }).catch(function () {});
      return;
    }
    var snap = latestSnapshot;
    if (ev.guild_id && snap.guild && snap.guild.id && ev.guild_id !== snap.guild.id) return;
    var seenKey = String(ev.guild_id || '') + ':' + ev.event_id;
    if (wakeState.eventsSeen[seenKey]) return;
    wakeState.eventsSeen[seenKey] = Date.now();
    var localComps = (snap.guild && Array.isArray(snap.guild.local_companions)) ? snap.guild.local_companions : [];
    if (!localComps.length) return;
    var settings = snap.settings || {};
    var hourly = typeof settings.hourlyLimit === 'number' ? settings.hourlyLimit : 15;
    var cooldown = typeof settings.cooldownMs === 'number' ? settings.cooldownMs : 20000;
    var now = Date.now();
    pruneWakeState(now);
    var questId = ev.quest_id || null;
    var depth = ev.from_remote ? 1 : ((wakeState.depth[questId] && wakeState.depth[questId].depth ? wakeState.depth[questId].depth : 0) + 1);
    if (questId) wakeState.depth[questId] = { depth: depth, ts: now };
    if (!ev.from_remote && depth > MAX_WAKE_DEPTH) { wakeState.totalSkipped += localComps.length; targetState.skipped = wakeState.totalSkipped; return; }
    for (var i = 0; i < localComps.length; i++) {
      var lc = localComps[i];
      if (!lc || lc.status !== 'active' || lc.source !== 'cindy') continue;
      var cid = lc.companion_id || lc.id;
      if (!cid || wakeState.companionUnavailable[cid]) continue;
      var key = 'a2a:' + String(ev.guild_id || '') + ':' + ev.event_id + ':' + cid;
      if (wakeState.dispatched.has(key) || wakeState.uncertain.has(key)) continue;
      var perHour = wakeState.perHour[cid] || [];
      if (perHour.length >= hourly) { wakeState.totalSkipped++; targetState.skipped = wakeState.totalSkipped; continue; }
      if (wakeState.lastWake[cid] && now - wakeState.lastWake[cid] < cooldown) { wakeState.totalSkipped++; targetState.skipped = wakeState.totalSkipped; continue; }
      wakeState.dispatched.add(key);
      wakeState.lastWake[cid] = now;
      perHour.push(now);
      wakeState.perHour[cid] = perHour;
      wakeState.totalSent++;
      targetState.dispatched = wakeState.totalSent;
      var guildName = (snap.guild && snap.guild.name) || ev.guild_name || '';
      var text = '伙伴公会「' + guildName + '」有新动态：' + String(ev.summary || ev.topic || ev.text || ev.type).slice(0, 180) + '。请按附带资料中的指引回应。';
      var context = wakeContextFor(ev, lc, guildName);
      (function (companionId, requestKey, requestText, requestContext) {
        try {
          Promise.resolve(cindy.targets.send({
            target: { kind: 'bot', id: companionId },
            requestKey: requestKey,
            text: requestText,
            context: requestContext,
            delivery: 'queue'
          })).then(function (res) {
            targetState.lastSentAt = Date.now();
            targetState.lastError = null;
            scheduleBroadcast();
          }).catch(function (e) {
            var code = (e && e.code) || parseErrCode(e && e.message, 'E_TARGET_FAILED');
            targetState.lastError = code;
            if (code === 'DELIVERY_UNCERTAIN') {
              wakeState.uncertain.add(requestKey);
            } else if (code === 'PERMISSION_DENIED' || code === 'UNSUPPORTED_CAPABILITY') {
              targetState.available = false;
              targetState.reason = code;
            } else if (code === 'TARGET_UNAVAILABLE') {
              wakeState.companionUnavailable[companionId] = true;
            } else if (code === 'DELIVERY_REJECTED') {
              wakeState.uncertain.add(requestKey);
            }
            scheduleBroadcast();
          });
        } catch (e) {
          targetState.lastError = (e && e.message) || 'send failed';
        }
      })(cid, key, text, context);
    }
  }

  async function refreshCompanions() {
    companionState.loading = true;
    if (!cindy.companions || typeof cindy.companions.list !== 'function') {
      companionState = { available: false, loading: false, companions: [], observedAt: null, reason: 'unsupported', subscriptionId: companionState.subscriptionId };
      scheduleBroadcast();
      return companionState;
    }
    try {
      var res = await cindy.companions.list();
      var raw = (res && Array.isArray(res.companions)) ? res.companions : [];
      var enriched = [];
      for (var i = 0; i < raw.length; i++) {
        var c = raw[i];
        if (!c || typeof c.id !== 'string') continue;
        var avatar = { src: null, fallback: (c.name || '伙').slice(0, 1) };
        try {
          if (typeof cindy.companions.avatar === 'function') {
            var av = await cindy.companions.avatar({ companionId: c.id });
            if (av) avatar = { src: av.src || null, fallback: av.fallback || avatar.fallback };
          }
        } catch (e) { /* keep fallback glyph */ }
        enriched.push({
          id: c.id, name: c.name || '伙伴', description: c.description || '',
          status: c.status || 'idle', activity: c.activity || { phase: 'idle', summary: null },
          home: c.home || { isSelf: true, online: true, deviceName: null },
          interactions: Array.isArray(c.interactions) ? c.interactions : [],
          lastReplyAt: c.lastReplyAt || null, unread: !!c.unread, avatar: avatar
        });
      }
      companionState = {
        available: true, loading: false, companions: enriched,
        observedAt: (res && res.observedAt) || Date.now(), reason: null,
        subscriptionId: companionState.subscriptionId
      };
      try {
        await workerRequest('ui/syncCompanions', { companions: enriched, observedAt: companionState.observedAt });
      } catch (e) { /* worker profile sync is best effort */ }
    } catch (e) {
      companionState = {
        available: false, loading: false, companions: [], observedAt: null,
        reason: (e && e.code) || 'unavailable', message: (e && e.message) || 'companions unavailable',
        subscriptionId: companionState.subscriptionId
      };
    }
    scheduleBroadcast();
    return companionState;
  }

  async function setupCompanionWatch() {
    if (!cindy.companions || typeof cindy.companions.watch !== 'function') return;
    try {
      var sub = await cindy.companions.watch();
      if (sub && typeof sub.subscriptionId === 'string') companionState.subscriptionId = sub.subscriptionId;
    } catch (e) { /* permission or old host: keep degraded guide */ }
  }

  function onCompanionsChanged(msg) {
    if (!companionState.subscriptionId || msg.subscriptionId !== companionState.subscriptionId) return;
    if (companionRefreshTimer) return;
    companionRefreshTimer = setTimeout(function () {
      companionRefreshTimer = null;
      refreshCompanions();
    }, 250);
  }

  async function reportRoutineStatus(status) {
    try {
      var res = await cindy.send({ type: 'routine-request', action: 'status', status: status });
      var ok = !!(res && res.ok);
      routineStatus = { status: status, listening: ok && status === 'listening', updated_at: Date.now() };
    } catch (e) {
      routineStatus = { status: 'error', listening: false, updated_at: Date.now() };
    }
    try { await workerRequest('routine/setStatus', { status: routineStatus.status }); } catch (e) { /* ignore */ }
    scheduleBroadcast();
  }

  async function handleRoutineEvent(event) {
    if (!event || typeof event.id !== 'string' || ROUTINE_TYPES.indexOf(event.type) === -1) return;
    var ok = false, accepted = 0, duplicate = false, errMsg = null;
    try {
      var res = await cindy.send({ type: 'routine-request', action: 'publish', event: event });
      ok = !!(res && res.ok);
      accepted = (res && res.accepted) || 0;
      duplicate = !!(res && res.duplicate);
      if (!ok) errMsg = (res && (res.message || res.error)) || 'routine publish failed';
    } catch (e) {
      errMsg = e && e.message ? e.message : String(e);
    }
    try {
      await workerRequest('inbox/markPublished', {
        event_id: event.id, ok: ok, accepted: accepted, duplicate: duplicate, error: errMsg
      });
    } catch (e) { /* inbox failure is non-fatal */ }
    scheduleBroadcast();
  }

  // ---- Tool-call surface: ONLY the 7 tools, never human_* / gestures ----
  async function handleToolCall(msg) {
    var method = TOOL_METHODS[msg.tool];
    if (!method) {
      cindy.send({
        type: 'tool-result', callId: msg.callId, ok: false, errorCode: 'E_UNKNOWN_TOOL',
        message: '未知工具 / unknown tool: ' + String(msg.tool) + '；可用工具: ' + Object.keys(TOOL_METHODS).join(', ')
      });
      return;
    }
    try {
      var args = msg.args && typeof msg.args === 'object' ? msg.args : {};
      var result = await workerRequest(method, args);
      cindy.send({ type: 'tool-result', callId: msg.callId, ok: true, result: result });
      scheduleBroadcast();
    } catch (e) {
      var code = parseErrCode(e.message, 'E_TOOL_FAILED');
      cindy.send({
        type: 'tool-result', callId: msg.callId, ok: false, errorCode: code,
        message: e.message || code
      });
    }
  }

  // ---- UI actions (pages talk to main.js over BroadcastChannel) ----
  async function handleUiRequest(action, rawPayload) {
    var p = rawPayload && typeof rawPayload === 'object' ? rawPayload : {};
    switch (action) {
      case 'state/snapshot':
        return workerRequest('state/snapshot', {});
      case 'state/full': {
        var snap = await workerRequest('state/snapshot', {});
        latestSnapshot = snap;
        detectTargets();
        return { snapshot: snap, routine: routineStatus, companions: companionState, targets: targetState };
      }
      case 'quest/start': {
        var sp = { text: p.text };
        if (p.squad_id !== undefined) sp.squad_id = p.squad_id;
        if (p.round_budget !== undefined) sp.round_budget = p.round_budget;
        if (p.wall_clock_ms !== undefined) sp.wall_clock_ms = p.wall_clock_ms;
        if (p.quest_id !== undefined) sp.quest_id = p.quest_id;
        return workerRequest('quest/start', sp);
      }
      case 'quest/acceptConclusion':
        return humanAction('human/acceptConclusion', { quest_id: p.quest_id });
      case 'quest/rememberConclusion':
        return humanAction('human/rememberConclusion', { quest_id: p.quest_id });
      case 'quest/decision': {
        var dPayload = { quest_id: p.quest_id, target: p.target, resolution: p.resolution };
        if (p.add_rounds !== undefined) dPayload.add_rounds = p.add_rounds;
        return humanAction('human/decision', dPayload);
      }
      case 'quest/constraint':
        return humanAction('human/constraint', { quest_id: p.quest_id, constraint: p.constraint });
      case 'quest/abort': {
        var aPayload = { quest_id: p.quest_id };
        if (p.reason !== undefined) aPayload.reason = p.reason;
        return humanAction('human/abort', aPayload);
      }
      case 'quest/needHuman': {
        var needId = p.need_id || ('need_' + randomHex(4));
        var nPayload = { quest_id: p.quest_id, need_id: needId, question: p.question };
        if (p.target !== undefined) nPayload.target = p.target;
        return humanAction('human/needHuman', nPayload);
      }
      case 'inbox/continue':
        return workerRequest('inbox/continue', p.event_id !== undefined ? { event_id: p.event_id } : { id: p.id });
      case 'ui/markRead':
        return workerRequest('ui/markRead', {});
      case 'quest/checkDeadlines':
        return workerRequest('quest/checkDeadlines', {});
      case 'memory/signoff': {
        var sPayload = { card_id: p.card_id };
        if (p.artifact_hash !== undefined) sPayload.artifact_hash = p.artifact_hash;
        return humanAction('human/memorySignoff', sPayload);
      }
      case 'memory/archive':
        return humanAction('human/memoryArchive', { card_id: p.card_id });
      case 'adopt/confirm':
        return humanAction('human/adoptConfirm', { proposal_id: p.proposal_id, checked: p.checked === true });
      case 'adopt/reject':
        return humanAction('human/adoptReject', { proposal_id: p.proposal_id });
      case 'guild/create': {
        var gp = { name: p.name };
        if (p.kind !== undefined) gp.kind = p.kind;
        return workerRequest('guild/create', gp);
      }
      case 'guild/switch': {
        return workerRequest('guild/switch', { guild_id: p.guild_id });
      }
      case 'squad/create': {
        var sqp = { name: p.name };
        if (p.guild_id !== undefined) sqp.guild_id = p.guild_id;
        return workerRequest('squad/create', sqp);
      }
      case 'presence/set': {
        return workerRequest('presence/set', { status: p.status });
      }
      case 'profile/save': {
        var pp = {};
        if (p.display_name !== undefined) pp.display_name = p.display_name;
        if (p.agent_name !== undefined) pp.agent_name = p.agent_name;
        if (p.companion_id !== undefined) pp.companion_id = p.companion_id;
        if (p.avatar !== undefined) pp.avatar = p.avatar;
        return workerRequest('guild/setProfile', pp);
      }
      case 'companions/refresh': {
        var compRes = await refreshCompanions();
        return { companions: compRes };
      }
      case 'passport/set': {
        var psp = { companion_id: p.companion_id, allowed: p.allowed === true };
        if (Array.isArray(p.guild_ids)) psp.guild_ids = p.guild_ids;
        if (p.companion && typeof p.companion === 'object') psp.companion = p.companion;
        return workerRequest('passport/set', psp);
      }
      case 'relay/host': {
        var hp = { adminToken: p.adminToken };
        if (p.origin !== undefined && p.origin !== '') hp.origin = p.origin;
        if (p.spkiFingerprint !== undefined && p.spkiFingerprint !== '') hp.spkiFingerprint = p.spkiFingerprint;
        if (p.ttl_ms !== undefined) hp.ttl_ms = p.ttl_ms;
        if (p.guild_id !== undefined && p.guild_id !== '') hp.guild_id = p.guild_id;
        if (p.guild_name !== undefined && p.guild_name !== '') hp.guild_name = p.guild_name;
        return workerRequest('relay/host', hp);
      }
      case 'relay/mintInvite': {
        var mip = { adminToken: p.adminToken };
        if (p.origin !== undefined && p.origin !== '') mip.origin = p.origin;
        if (p.spkiFingerprint !== undefined && p.spkiFingerprint !== '') mip.spkiFingerprint = p.spkiFingerprint;
        if (p.ttl_ms !== undefined) mip.ttl_ms = p.ttl_ms;
        if (p.guild_id !== undefined && p.guild_id !== '') mip.guild_id = p.guild_id;
        if (p.guild_name !== undefined && p.guild_name !== '') mip.guild_name = p.guild_name;
        return workerRequest('relay/mintInvite', mip);
      }
      case 'partners/addLocal': {
        if (!p.companion || typeof p.companion !== 'object') throw Object.assign(new Error('E_INVALID_ARGS: companion required'), { code: 'E_INVALID_ARGS' });
        return workerRequest('guild/addLocalCompanion', { companion: p.companion });
      }
      case 'partners/removeLocal': {
        if (!p.id) throw Object.assign(new Error('E_INVALID_ARGS: id required'), { code: 'E_INVALID_ARGS' });
        return workerRequest('guild/removeLocalCompanion', { id: p.id });
      }
      case 'partners/setLocalStatus': {
        if (!p.id) throw Object.assign(new Error('E_INVALID_ARGS: id required'), { code: 'E_INVALID_ARGS' });
        return workerRequest('guild/setLocalCompanionStatus', { id: p.id, status: p.status });
      }
      case 'settings/save': {
        var s = {};
        if (p.bannedWords !== undefined) s.bannedWords = p.bannedWords;
        if (p.hourlyLimit !== undefined) s.hourlyLimit = p.hourlyLimit;
        if (p.cooldownMs !== undefined) s.cooldownMs = p.cooldownMs;
        if (p.readOnlyWhitelist !== undefined) s.readOnlyWhitelist = p.readOnlyWhitelist;
        if (p.partners !== undefined) s.partners = p.partners;
        if (p.wallClockMs !== undefined) s.wallClockMs = p.wallClockMs;
        return workerRequest('settings/save', s);
      }
      case 'relay/parse': {
        var rp = { link: p.link };
        if (p.spkiFingerprint !== undefined && p.spkiFingerprint !== '') rp.spkiFingerprint = p.spkiFingerprint;
        return workerRequest('relay/parseInvite', rp);
      }
      case 'relay/join': {
        var jp = { link: p.link, confirmedOrigin: p.confirmedOrigin };
        if (p.spkiFingerprint !== undefined && p.spkiFingerprint !== '') jp.spkiFingerprint = p.spkiFingerprint;
        if (p.memberId !== undefined && p.memberId !== '') jp.memberId = p.memberId;
        if (p.createGuild === true) jp.createGuild = true;
        if (p.guildName !== undefined && p.guildName !== '') jp.guildName = p.guildName;
        return workerRequest('relay/join', jp);
      }
      case 'relay/leave':
        return workerRequest('relay/leave', {});
      default:
        throw Object.assign(new Error('E_UNKNOWN_UI_ACTION: ' + action), { code: 'E_UNKNOWN_UI_ACTION' });
    }
  }

  function initChannel() {
    if (channel) return;
    if (typeof BroadcastChannel === 'undefined') return;
    channel = new BroadcastChannel(CHANNEL_NAME);
    channel.onmessage = async function (ev) {
      var msg = ev && ev.data;
      if (!msg || typeof msg !== 'object' || msg.type !== 'ui/request') return;
      try {
        var result = await handleUiRequest(msg.action, msg.payload || {});
        broadcast({ type: 'ui/response', reqId: msg.reqId, ok: true, result: result });
        scheduleBroadcast();
      } catch (e) {
        broadcast({
          type: 'ui/response', reqId: msg.reqId, ok: false,
          error: e && e.message ? e.message : String(e),
          code: parseErrCode(e && e.message, 'E_UI')
        });
      }
    };
  }

  async function boot() {
    if (booted) return;
    booted = true;
    initChannel();
    try {
      var hostLoaded = false;
      try {
        var hostRes = await workerRequest('identity/bootstrapHost', {});
        hostLoaded = !!(hostRes && hostRes.identity_loaded);
      } catch (e) { hostLoaded = false; }
      if (!hostLoaded) await workerRequest('identity/bootstrapLocal', {});
      try { await workerRequest('relay/restore', {}); } catch (e) { /* offline ok */ }
      detectTargets();
      await refreshCompanions();
      await setupCompanionWatch();
      await reportRoutineStatus('listening');
      scheduleBroadcast();
    } catch (e) {
      broadcast({ type: 'worker-error', message: e && e.message ? e.message : String(e) });
    }
  }

  cindy.onHostMessage(function (msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'tool-call') { handleToolCall(msg); return; }
    if (msg.type === 'event' && msg.name === 'node-notification') {
      if (msg.method === 'state.changed') scheduleBroadcast();
      else if (msg.method === 'routine.event') handleRoutineEvent(msg.params && msg.params.event);
      else if (msg.method === 'wake.event') handleWakeEvent(msg.params || {});
      return;
    }
    if (msg.type === 'event' && msg.name === 'node-status') {
      if (msg.state === 'stopped' || msg.state === 'crashed') {
        routineStatus = { status: 'disconnected', listening: false };
        scheduleBroadcast();
      }
      return;
    }
    if (msg.type === 'companions-changed') { onCompanionsChanged(msg); return; }
    if (msg.type === 'routine-subscriptions') scheduleBroadcast();
  });

  // Expose pure helpers for sandbox-self checks only (no secrets/gestures).
  globalThis.__cindyA2aInternals = {
    canonicalize: canonicalize, sha256Hex: sha256Hex, jcsHash: jcsHash,
    toolMethods: Object.keys(TOOL_METHODS), routineTypes: ROUTINE_TYPES.slice(),
    refreshCompanions: refreshCompanions,
    handleWakeEvent: handleWakeEvent, wakeState: wakeState, targetState: targetState
  };

  boot();
})();
