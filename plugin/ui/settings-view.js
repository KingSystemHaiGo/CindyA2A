'use strict';
(function () {
  var bound = false;
  var companions = [];
  var companionState = null;
  var lastMsg = null;
  var currentProfile = {};
  var lastSavedSettings = '';
  var projectTargets = [];
  var T = (window.GuildText && window.GuildText[(window.GuildUI && window.GuildUI.isZh && window.GuildUI.isZh()) ? 'zh' : 'en']) || {};
  var U = window.GuildUI;

  function $(id) { return document.getElementById(id); }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function setText(id, text) { var n = $(id); if (n && text !== undefined && text !== null) n.textContent = text; }
  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k === 'className') n.className = attrs[k];
      else if (k === 'onClick') n.addEventListener('click', attrs[k]);
      else if (k === 'type') n.type = attrs[k];
      else n.setAttribute(k, String(attrs[k]));
    });
    (children || []).forEach(function (c) { n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function avatarNode(comp) {
    var av = comp && comp.avatar ? comp.avatar : { src: null, fallback: '伴' };
    var n = el('span', { className: 'avatar avatar-sm' });
    if (av.src && String(av.src).indexOf('data:image/') === 0) n.appendChild(el('img', { src: av.src, alt: 'avatar' }));
    else n.textContent = Array.from(String(av.fallback || '伴'))[0] || '伴';
    return n;
  }
  function applyI18n() {
    var map = {
      'settings-page-title': T.settingsTitle,
      'settings-page-sub': T.settingsPageSub || '',
      'group-profile-title': T.settingsProfileGroup,
      'group-profile-desc': T.settingsProfileDesc,
      'label-nickname': T.settingsNickname,
      'label-partner': T.settingsOutboundLabel || '',
      'group-privacy-title': T.settingsPrivacyGroup,
      'group-privacy-desc': T.settingsPrivacyDesc,
      'label-hourly': T.settingsHourly,
      'label-interval': T.settingsInterval,
      'label-wallclock': T.settingsWallClock,
      'label-readonly': T.settingsReadOnly,
      'label-readonly-desc': T.settingsReadOnlyDesc,
      'label-sensitive': T.settingsSensitive,
      'label-sensitive-desc': T.settingsSensitiveDesc,
      'group-connection-title': T.settingsConnectionGroup,
      'group-connection-desc': T.settingsConnectionDesc,
      'label-invite': T.joinGuildTitle,
      'label-invite-desc': T.inviteConfirmHint,
      'label-autowake': T.settingsAutoWake,
      'label-autowake-desc': T.settingsAutoWakeReady,
      'label-wake-project': T.settingsWakeProject || '唤醒任务绑定项目目录',
      'label-wake-project-desc': T.settingsWakeProjectDesc || '',
      'label-wake-permission': T.settingsWakePermission || '唤醒任务权限上限',
      'label-wake-permission-desc': T.settingsWakePermissionDesc || '',
      'settings-tech-summary-label': T.techDetails,
      'settings-invite-parse-btn': T.identifyInvite,
      'settings-invite-join-btn': T.inviteJoinNow,
      'settings-invite-cancel-btn': T.cancel,
      'settings-relay-leave-btn': T.inviteLeave,
      'open-passport-from-settings': T.settingsManagePassport || '',
      'settings-modal-title': T.settingsTitle,
      'settings-companion-hint': T.settingsCompanionHint,
      'group-memory-title': T.memoryGroupTitle,
      'group-memory-desc': T.memoryGroupDesc,
      'label-memory-confirm': T.memoryConfirmLabel,
      'label-memory-confirm-desc': T.memoryConfirmDesc,
      'label-memory-scope': T.memoryScopeLabel,
      'label-memory-scope-desc': T.memoryScopeDesc,
      'settings-copy-diag-btn': T.settingsCopyDiag || ''
    };
    Object.keys(map).forEach(function (id) {
      if (!map[id] || !$(id)) return;
      var n = $(id);
      if (n.tagName === 'INPUT' || n.tagName === 'TEXTAREA') return;
      n.textContent = map[id];
    });
    var ph = { 'settings-invite-link': T.invitePlaceholder, 'settings-display-name': T.settingsNickname, 'settings-invite-code': T.techCert || '' };
    Object.keys(ph).forEach(function (id) { if ($(id) && ph[id]) $(id).placeholder = ph[id]; });
  }
  function compStatusText(c) {
    var s = String((c && c.status) || '').toLowerCase();
    if (c && c.paused) return T.pausedStatus || '';
    if (s === 'running' || s === 'thinking') return T.compStatusRunning || '';
    if (s === 'waiting' || s === 'needs-interaction' || s === 'needs_interaction') return T.compStatusWaiting || '';
    if (s === 'offline' || (c && c.online === false)) return T.offlineStatus || '';
    return T.compStatusIdle || '';
  }
  function setCompanions(msg) {
    if (msg && msg.companions) companionState = msg.companions;
    var host = (companionState && Array.isArray(companionState.companions)) ? companionState.companions
      : ((msg && msg.snapshot && Array.isArray(msg.snapshot.companions)) ? msg.snapshot.companions : []);
    var local = (msg && msg.snapshot && msg.snapshot.guild && Array.isArray(msg.snapshot.guild.local_companions))
      ? msg.snapshot.guild.local_companions : ((msg && msg.snapshot && Array.isArray(msg.snapshot.local_companions)) ? msg.snapshot.local_companions : []);
    var byId = {};
    var out = [];
    host.forEach(function (c) { if (c && c.id) { byId[c.id] = c; out.push(c); } });
    local.forEach(function (c) {
      if (!c || !c.id) return;
      if (byId[c.id]) { byId[c.id] = Object.assign({}, byId[c.id], { paused: c.status === 'paused', local: true }); return; }
      var merged = {
        id: c.id, name: c.name, description: c.description || '', companion_id: c.companion_id || c.id,
        status: c.host_status || (c.status === 'paused' ? 'paused' : 'idle'), paused: c.status === 'paused',
        online: c.online !== false, activity: c.activity || { phase: 'idle', summary: null },
        avatar: c.avatar || { src: null, fallback: '伴' }, local: true
      };
      byId[c.id] = merged; out.push(merged);
    });
    companions = out;
  }
  function renderOutboundSummary(snap) {
    var root = $('settings-companion-picker');
    if (!root) return;
    clear(root);
    var local = (snap.guild && Array.isArray(snap.guild.local_companions)) ? snap.guild.local_companions : [];
    var approved = local.filter(function (c) { return c && c.status !== 'paused'; });
    if (approved.length) {
      var text = (T.settingsOutboundReady || '{n} approved: {names}').replace('{n}', String(approved.length)).replace('{names}', approved.map(function (c) { return c.name; }).join('、'));
      root.appendChild(el('div', { className: 'outbound-summary-line', text: text }));
      var chips = el('div', { className: 'outbound-summary-chips' });
      approved.forEach(function (c) {
        chips.appendChild(el('span', { className: 'outbound-chip', text: (c.avatar && c.avatar.fallback ? c.avatar.fallback + ' · ' : '') + c.name }));
      });
      root.appendChild(chips);
    } else {
      root.appendChild(el('div', { className: 'field-hint', text: T.settingsOutboundNone || '' }));
    }
    if (companionState && companionState.available === false) {
      root.appendChild(el('div', { className: 'field-hint', text: companionState.reason === 'unsupported' ? (T.settingsCompanionUnsupported || '') : (T.settingsCompanionDenied || '') }));
    }
  }
  function profilePayload(extra) {
    var cur = currentProfile || {};
    var payload = {
      display_name: ($('settings-display-name') && $('settings-display-name').value.trim()) || cur.display_name || '我'
    };
    if (extra) Object.keys(extra).forEach(function (k) { payload[k] = extra[k]; });
    return payload;
  }
  function saveProfilePatch(extra) {
    var payload = profilePayload(extra);
    return U.request('profile/save', payload).then(function (res) {
      if (res && res.profile) currentProfile = res.profile;
      U.showToast(T.settingsSaved || T.saved || 'Saved');
      render(lastMsg);
      return res;
    }).catch(function (e) {
      U.showToast((e && e.message) || T.actionFailed || 'Failed');
    });
  }
  function gatherSettings() {
    function num(id, fallback) {
      var n = $(id); if (!n) return fallback;
      var v = Number(n.value); return Number.isFinite(v) ? v : NaN;
    }
    var hourly = num('settings-hourly', 15);
    var cooldown = num('settings-cooldown', 20);
    var wall = num('settings-wall-clock', 30);
    if (!Number.isInteger(hourly) || hourly < 1 || hourly > 200) return null;
    if (!Number.isInteger(cooldown) || cooldown < 0 || cooldown > 600) return null;
    if (!Number.isInteger(wall) || wall < 1 || wall > 1440) return null;
    var confirmCb = $('settings-memory-confirm');
    var confirmGuilds = [];
    document.querySelectorAll('#settings-memory-guilds input[type="checkbox"]:checked').forEach(function (n) { confirmGuilds.push(n.value); });
    var confirmSources = [];
    document.querySelectorAll('#settings-memory-sources input[type="checkbox"]:checked').forEach(function (n) { confirmSources.push(n.value); });
    var wakePerm = $('settings-wake-permission');
    var wakePermissionMode = (wakePerm && wakePerm.value) || 'ask';
    if (['ask', 'auto', 'bypassPermissions'].indexOf(wakePermissionMode) < 0) wakePermissionMode = 'ask';
    return {
      hourlyLimit: hourly,
      cooldownMs: cooldown * 1000,
      wallClockMs: wall * 60000,
      wakePermissionMode: wakePermissionMode,
      readOnlyWhitelist: ($('settings-whitelist') ? $('settings-whitelist').value : '').split('\n').map(function (x) { return x.trim(); }).filter(Boolean),
      bannedWords: ($('settings-banned') ? $('settings-banned').value : '').split('\n').map(function (x) { return x.trim(); }).filter(Boolean),
      memoryConfirm: {
        enabled: !!(confirmCb && confirmCb.checked),
        guilds: confirmGuilds,
        sources: confirmSources
      }
    };
  }
  function autoSaveSettings() {
    var payload = gatherSettings();
    if (!payload) { U.showToast(T.actionFailed || 'Invalid value'); return; }
    var json = JSON.stringify(payload);
    if (json === lastSavedSettings) return;
    U.request('settings/save', payload).then(function () {
      lastSavedSettings = json;
      U.showToast(T.settingsSaved || T.saved || 'Saved');
    }).catch(function (e) {
      U.showToast((e && e.message) || T.actionFailed || 'Failed');
    });
  }
  function renderMemoryConfirmScope(snap, s) {
    var isZh = U.isZh();
    var mc = (s && s.memoryConfirm) || { enabled: false, guilds: [], sources: [] };
    var cb = $('settings-memory-confirm');
    if (cb && document.activeElement !== cb) cb.checked = mc.enabled === true;
    var row = $('settings-memory-scope-row');
    if (row) row.classList.toggle('hidden', !mc.enabled);
    var guildsRoot = $('settings-memory-guilds');
    if (guildsRoot) {
      clear(guildsRoot);
      guildsRoot.appendChild(el('div', { className: 'scope-caption', text: T.memoryScopeGuildAll || (isZh ? '公会（留空=全部）' : 'Guilds (empty = all)') }));
      (snap.guilds || []).forEach(function (g) {
        var checked = (mc.guilds || []).indexOf(g.id) >= 0;
        var label = el('label', { className: 'scope-check' });
        var input = el('input', { type: 'checkbox' });
        input.value = g.id; input.checked = checked;
        input.addEventListener('change', autoSaveSettings);
        label.appendChild(input); label.appendChild(el('span', { text: g.name || g.id }));
        guildsRoot.appendChild(label);
      });
    }
    var srcRoot = $('settings-memory-sources');
    if (srcRoot) {
      clear(srcRoot);
      srcRoot.appendChild(el('div', { className: 'scope-caption', text: T.memoryScopeSourceAll || (isZh ? '来源（留空=全部）' : 'Sources (empty = all)') }));
      [['local', T.memorySourceLocal || (isZh ? '本公会协作' : 'Local guild')], ['cross_node', T.memorySourceCrossNode || (isZh ? '跨机来源' : 'Cross-node')]].forEach(function (pair) {
        var checked = (mc.sources || []).indexOf(pair[0]) >= 0;
        var label = el('label', { className: 'scope-check' });
        var input = el('input', { type: 'checkbox' });
        input.value = pair[0]; input.checked = checked;
        input.addEventListener('change', autoSaveSettings);
        label.appendChild(input); label.appendChild(el('span', { text: pair[1] }));
        srcRoot.appendChild(label);
      });
    }
  }

  function renderWakeProjectSelect(snap) {
    var sel = $('settings-wake-project');
    if (!sel) return;
    var current = snap && snap.guild && snap.guild.project_target && snap.guild.project_target.kind === 'project' ? snap.guild.project_target : null;
    var items = (projectTargets || []).slice();
    if (current && !items.some(function (x) { return x.id === current.id; })) {
      items.unshift({ kind: 'project', id: current.id, label: current.label || current.id });
    }
    if (document.activeElement !== sel) {
      clear(sel);
      sel.appendChild(el('option', { value: '', text: T.settingsWakeProjectNone || '不绑定（默认）' }));
      items.forEach(function (it) {
        var opt = el('option', { value: it.id, text: it.label || it.id });
        opt.setAttribute('data-label', it.label || it.id);
        sel.appendChild(opt);
      });
      sel.value = current ? current.id : '';
    }
  }
  function loadProjectTargets() {
    U.request('wake/projects', {}).then(function (res) {
      projectTargets = (res && Array.isArray(res.projects)) ? res.projects : [];
      if (lastMsg && lastMsg.snapshot) renderWakeProjectSelect(lastMsg.snapshot);
    }).catch(function () { /* project list is best-effort */ });
  }
  function render(msg) {
    if (!msg || !msg.snapshot) return;
    lastMsg = msg;
    var snap = msg.snapshot;
    setCompanions(msg);
    var id = snap.identity || {};
    var conn = snap.connection || {};
    var isZh = U.isZh();
    setText('settings-identity', id.fingerprint ? ((isZh ? '当前身份：' : 'Current identity: ') + id.fingerprint) : '');
    setText('settings-boundary', id.source ? ((isZh ? '密钥托管：' : 'Key storage: ') + id.source + (id.boundary ? ' · ' + id.boundary : '')) : '');
    setText('settings-pubkey', id.pubkey ? ((isZh ? '公钥：' : 'Public key: ') + id.pubkey) : '');
    setText('settings-relay', conn.relay_origin ? ((isZh ? '连接地址：' : 'Connection: ') + conn.relay_origin + (conn.spki_fingerprint ? ' · ' + conn.spki_fingerprint : '')) : '');
    setText('settings-data-dir', (isZh ? '本地数据路径：' : 'Local data path: ') + ((snap.meta && snap.meta.data_dir) || '-'));
    var routine = msg.routine || snap.routine || {};
    var rdot = $('settings-routine-dot'); if (rdot) rdot.className = 'dot' + (routine.listening ? ' ok' : '');
    setText('settings-routine-text', routine.listening ? (T.settingsAutoWakeReady || '') : (T.settingsAutoWakeUnbound || ''));
    var localId = id.member_id;
    var profile = (snap.profiles && snap.profiles[localId]) || {};
    currentProfile = profile;
    var nameInput = $('settings-display-name');
    if (nameInput && document.activeElement !== nameInput) nameInput.value = profile.display_name || '';
    if (snap.settings) {
      var s = snap.settings;
      var setVal = function (id, v) { var n = $(id); if (n && document.activeElement !== n) n.value = v; };
      setVal('settings-hourly', s.hourlyLimit || 15);
      setVal('settings-cooldown', Math.round((s.cooldownMs || 20000) / 1000));
      setVal('settings-wall-clock', Math.round((s.wallClockMs || 1800000) / 60000));
      setVal('settings-whitelist', (s.readOnlyWhitelist || []).join('\n'));
      setVal('settings-banned', (s.bannedWords || []).join('\n'));
      var permSel = $('settings-wake-permission');
      if (permSel && document.activeElement !== permSel) permSel.value = (s.wakePermissionMode && ['ask', 'auto', 'bypassPermissions'].indexOf(s.wakePermissionMode) >= 0) ? s.wakePermissionMode : 'ask';
      renderWakeProjectSelect(snap);
      renderMemoryConfirmScope(snap, s);
      if (!lastSavedSettings) {
        lastSavedSettings = JSON.stringify({
          hourlyLimit: s.hourlyLimit || 15,
          cooldownMs: s.cooldownMs || 20000,
          wallClockMs: s.wallClockMs || 1800000,
          wakePermissionMode: s.wakePermissionMode || 'ask',
          readOnlyWhitelist: s.readOnlyWhitelist || [],
          bannedWords: s.bannedWords || [],
          memoryConfirm: s.memoryConfirm || { enabled: false, guilds: [], sources: [] }
        });
      }
    }
    renderOutboundSummary(snap);
  }
  function bindInvite(opts) {
    var o = opts || {};
    var parseBtn = $(o.parseBtn); var linkInput = $(o.link); var codeInput = $(o.code);
    var confirm = $(o.confirm); var guildName = $(o.guildName); var guildAddress = $(o.guildAddress);
    var warning = $(o.warning); var joinBtn = $(o.joinBtn); var cancelBtn = $(o.cancelBtn); var leaveBtn = $(o.leaveBtn);
    var preflightBtn = $(o.preflightBtn); var preflightResult = $(o.preflightResult);
    var parsed = null;
    if (preflightBtn && linkInput) preflightBtn.addEventListener('click', function () {
      var link = linkInput.value.trim();
      var code = codeInput ? codeInput.value.trim() : '';
      if (!link) { U.showToast(T.partnerInviteNoLink || T.inputRequired || ''); return; }
      U.request('relay/preflight', { link: link, spkiFingerprint: code }).then(function (res) {
        if (!preflightResult) return;
        preflightResult.classList.remove('hidden', 'ok', 'warn', 'err');
        clear(preflightResult);
        var labels = {
          unreachable: T.preflightUnreachable || 'Address unreachable',
          certificate_error: T.preflightCertificate || 'Certificate error',
          invite_expired: T.preflightExpired || 'Invite expired',
          invite_invalid: T.preflightInvalid || 'Invite invalid',
          identity_pending: T.preflightIdentity || 'Identity pending',
          ok: T.preflightOk || 'Relay reachable'
        };
        var cat = res && res.category || (res && res.ok ? 'ok' : 'unreachable');
        var cls = cat === 'ok' || cat === 'identity_pending' ? (cat === 'identity_pending' ? 'warn' : 'ok') : 'err';
        preflightResult.classList.add(cls);
        preflightResult.setAttribute('data-category', cat);
        preflightResult.appendChild(el('strong', { text: labels[cat] || cat }));
        if (res && res.reason) preflightResult.appendChild(el('span', { text: String(res.reason) }));
        if (cat === 'identity_pending') preflightResult.appendChild(el('span', { text: T.preflightIdentityHint || '' }));
        if (res && res.origin) preflightResult.appendChild(el('span', { text: (T.relayOriginRow || 'Relay') + ': ' + res.origin }));
        if (res && res.expires_at) preflightResult.appendChild(el('span', { text: new Date(res.expires_at).toLocaleString() }));
      }).catch(function (e) {
        if (!preflightResult) return;
        preflightResult.classList.remove('hidden', 'ok', 'warn', 'err');
        preflightResult.classList.add('err');
        clear(preflightResult);
        preflightResult.appendChild(el('strong', { text: T.preflightUnreachable || 'Address unreachable' }));
        preflightResult.appendChild(el('span', { text: e && e.message ? e.message : String(e) }));
      });
    });
    if (!parseBtn || !linkInput) return;
    parseBtn.addEventListener('click', function () {
      var link = linkInput.value.trim();
      var code = codeInput ? codeInput.value.trim() : '';
      if (!link) { U.showToast(T.partnerInviteNoLink || T.inputRequired || ''); return; }
      U.request('relay/parse', { link: link, spkiFingerprint: code }).then(function (res) {
        parsed = res;
        if (confirm) confirm.classList.remove('hidden');
        if (guildName) guildName.textContent = (T.inviteParsedPrefix || '') + (res.guild_name || (U.isZh() ? '联机公会' : 'Online guild'));
        if (guildAddress) guildAddress.textContent = res.origin || '';
        if (warning) {
          if (res.warning === 'PLAINTEXT_LAN_ONLY') { warning.textContent = T.lanWarning || ''; warning.classList.add('visible'); }
          else { warning.textContent = ''; warning.classList.remove('visible'); }
        }
        if (codeInput) codeInput.classList.add('hidden');
      }).catch(function (e) {
        if (String(e.message || '').indexOf('E_SPKI_REQUIRED') >= 0 && codeInput) {
          codeInput.classList.remove('hidden');
          U.showToast(T.partnerInviteSpkiHint || e.message);
        } else U.showToast((e && e.message) || T.actionFailed || '');
      });
    });
    if (joinBtn) joinBtn.addEventListener('click', function () {
      if (!parsed) return;
      var code = codeInput ? codeInput.value.trim() : '';
      U.request('relayJoinManaged', {
        link: linkInput.value.trim(), spkiFingerprint: code
      }).then(function (res) {
        if (!res || res.ok === false) { U.showToast((res && res.message) || (res && res.errorCode) || T.actionFailed || ''); return; }
        parsed = null;
        if (confirm) confirm.classList.add('hidden');
        linkInput.value = '';
        U.showToast(T.partnerInviteSuccess || T.saved || '');
        if (typeof o.onJoined === 'function') { try { o.onJoined(); } catch (e) { /* ignore */ } }
      }).catch(function (e) { U.showToast((e && e.message) || T.actionFailed || ''); });
    });
    if (cancelBtn) cancelBtn.addEventListener('click', function () {
      parsed = null; if (confirm) confirm.classList.add('hidden');
    });
    if (leaveBtn) leaveBtn.addEventListener('click', function () {
      U.request('relay/leave', {}).then(function () { U.showToast(T.settingsSaved || T.saved || ''); }).catch(function (e) { U.showToast((e && e.message) || T.actionFailed || ''); });
    });
  }
  function init() {
    if (bound) return;
    bound = true;
    applyI18n();
    if (U && U.onState) U.onState(render);
    var nameInput = $('settings-display-name');
    if (nameInput) {
      var saveName = function () {
        var v = nameInput.value.trim();
        if (!v) { nameInput.value = (currentProfile && currentProfile.display_name) || ''; return; }
        if (currentProfile && v === currentProfile.display_name) return;
        saveProfilePatch({ display_name: v });
      };
      nameInput.addEventListener('blur', saveName);
      nameInput.addEventListener('change', saveName);
    }
    ['settings-hourly', 'settings-cooldown', 'settings-wall-clock', 'settings-whitelist', 'settings-banned'].forEach(function (id) {
      var n = $(id); if (!n) return;
      n.addEventListener('change', autoSaveSettings);
      n.addEventListener('blur', autoSaveSettings);
      if (id === 'settings-hourly' || id === 'settings-cooldown' || id === 'settings-wall-clock') n.addEventListener('input', function () { /* value applied on blur/change */ });
    });
    var permSel = $('settings-wake-permission');
    if (permSel) permSel.addEventListener('change', autoSaveSettings);
    var projSel = $('settings-wake-project');
    if (projSel) projSel.addEventListener('change', function () {
      var id = projSel.value || '';
      if (!id) {
        U.request('guild/setProjectTarget', { project: null }).then(function () { U.showToast(T.settingsSaved || T.saved || 'Saved'); }).catch(function (e) { U.showToast((e && e.message) || T.actionFailed || 'Failed'); });
        return;
      }
      var chosen = null;
      for (var i = 0; i < projectTargets.length; i++) if (projectTargets[i].id === id) { chosen = projectTargets[i]; break; }
      U.request('guild/setProjectTarget', { project: { kind: 'project', id: id, label: (chosen && chosen.label) || id } }).then(function () { U.showToast(T.settingsSaved || T.saved || 'Saved'); }).catch(function (e) { U.showToast((e && e.message) || T.actionFailed || 'Failed'); });
    });
    loadProjectTargets();
    var memConfirm = $('settings-memory-confirm');
    if (memConfirm) {
      memConfirm.addEventListener('change', function () {
        var row = $('settings-memory-scope-row');
        if (row) row.classList.toggle('hidden', !memConfirm.checked);
        autoSaveSettings();
      });
    }
    var techToggle = $('settings-tech-summary');
    var techPanel = $('settings-tech-panel');
    if (techToggle && techPanel) techToggle.addEventListener('click', function () {
      var open = techToggle.classList.toggle('open');
      techPanel.classList.toggle('hidden', !open);
      techToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    var diagBtn = $('settings-copy-diag-btn');
    if (diagBtn) diagBtn.addEventListener('click', function () {
      var preview = $('settings-diag-preview');
      var copyText = function (text) {
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(text).catch(function () { /* fallback below */ }); return; }
        } catch (e) { /* fallback */ }
        try {
          var ta = document.createElement('textarea'); ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
          document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); } catch (e2) { /* ignore */ }
          document.body.removeChild(ta);
        } catch (e3) { /* ignore */ }
      };
      U.request('diag/export', {}).then(function (res) {
        var text = JSON.stringify(res, null, 2);
        if (preview) { preview.textContent = text; preview.classList.remove('hidden'); }
        copyText(text);
        U.showToast(T.settingsDiagCopied || 'Redacted diagnostics copied');
      }).catch(function (e) {
        U.showToast((e && e.message) || T.settingsDiagFailed || 'Diagnostics export failed');
      });
    });
    var passportBtn = $('open-passport-from-settings');
    if (passportBtn) passportBtn.addEventListener('click', function () {
      window.dispatchEvent(new CustomEvent('guild-open-passport'));
      if (document.body.classList.contains('settings-view')) U.showToast(T.settingsOutboundOpenHint || 'Open the outbound partner passport from the main view');
    });
    bindInvite({
      link: 'settings-invite-link', code: 'settings-invite-code',
      parseBtn: 'settings-invite-parse-btn', confirm: 'settings-invite-confirm',
      guildName: 'settings-invite-guild-name', guildAddress: 'settings-invite-guild-address',
      warning: 'settings-invite-warning', joinBtn: 'settings-invite-join-btn',
      cancelBtn: 'settings-invite-cancel-btn', leaveBtn: 'settings-relay-leave-btn'
    });
  }
  window.GuildSettingsView = { init: init, render: render, getState: function () { return lastMsg; }, bindInvite: bindInvite, autoSaveSettings: autoSaveSettings };
})();
