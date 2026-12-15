'use strict';
(function () {
  var bound = false;
  var settingsDirty = false;
  var profileDirty = false;
  var selectedCompanionId = null;
  var companions = [];
  var companionState = null;
  var parsedInvite = null;
  var lastMsg = null;
  var T = (window.GuildText && window.GuildText[(window.GuildUI && window.GuildUI.isZh && window.GuildUI.isZh()) ? 'zh' : 'en']) || {};

  function $(id) { return document.getElementById(id); }
  function setText(id, text) { var n = $(id); if (n) n.textContent = text; }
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
      'settings-page-title': T.settingsTitle, 'settings-page-sub': T.settingsConnectionDesc,
      'group-profile-title': T.settingsProfileGroup, 'group-profile-desc': T.settingsProfileDesc,
      'label-nickname': T.settingsNickname, 'label-partner': T.settingsChoosePartner,
      'group-privacy-title': T.settingsPrivacyGroup, 'group-privacy-desc': T.settingsPrivacyDesc,
      'label-hourly': T.settingsHourly, 'label-interval': T.settingsInterval, 'label-wallclock': T.settingsWallClock,
      'label-readonly': T.settingsReadOnly, 'label-readonly-desc': T.settingsReadOnlyDesc,
      'label-sensitive': T.settingsSensitive, 'label-sensitive-desc': T.settingsSensitiveDesc,
      'group-connection-title': T.settingsConnectionGroup, 'group-connection-desc': T.settingsConnectionDesc,
      'label-invite': T.joinGuildTitle, 'label-invite-desc': T.inviteConfirmHint,
      'label-autowake': T.settingsAutoWake, 'label-autowake-desc': T.settingsAutoWakeReady,
      'settings-tech-summary': T.techDetails, 'settings-save-profile': T.settingsSaveProfile,
      'settings-save': T.settingsSave, 'settings-invite-parse-btn': T.identifyInvite,
      'settings-invite-join-btn': T.inviteJoinNow, 'settings-invite-cancel-btn': T.cancel,
      'settings-relay-leave-btn': T.inviteLeave, 'settings-retry-companions': T.settingsRetryCompanions,
      'settings-invite-link': null, 'settings-page-title': T.settingsTitle,
      'group-profile-title': T.settingsProfileGroup, 'group-privacy-title': T.settingsPrivacyGroup,
      'group-connection-title': T.settingsConnectionGroup,
      'settings-modal-title': T.settingsTitle, 'welcome-title': T.emptyWelcomeTitle,
      'empty-quest-title': T.emptyNoQuestTitle
    };
    Object.keys(map).forEach(function (id) { if (map[id] && $(id) && $(id).tagName !== 'INPUT' && !$(id).placeholder) setText(id, map[id]); });
    var ph = { 'settings-invite-link': T.invitePlaceholder, 'settings-display-name': T.settingsNickname, 'settings-agent-name': T.settingsPartnerName };
    Object.keys(ph).forEach(function (id) { if ($(id)) $(id).placeholder = ph[id]; });
    if ($('settings-companion-hint')) $('settings-companion-hint').textContent = T.settingsCompanionHint;
  }
  function showFeedback(id, text) { var n = $(id); if (n) n.textContent = text; }
  function compStatusText(c) {
    var s = String((c && c.status) || '').toLowerCase();
    if (s === 'running' || s === 'thinking') return T.compStatusRunning || '';
    if (s === 'waiting' || s === 'needs-interaction' || s === 'needs_interaction') return T.compStatusWaiting || '';
    return T.compStatusIdle || '';
  }
  function setCompanions(msg) {
    if (msg && msg.companions) companionState = msg.companions;
    companions = (companionState && Array.isArray(companionState.companions)) ? companionState.companions
      : ((msg && msg.snapshot && Array.isArray(msg.snapshot.companions)) ? msg.snapshot.companions : []);
  }
  function renderPicker(snap) {
    var root = $('settings-companion-picker');
    if (!root) return;
    while (root.firstChild) root.removeChild(root.firstChild);
    if (!companions.length) {
      var hint = T.settingsCompanionHint || '';
      if (companionState && companionState.available === false) hint = companionState.reason === 'unsupported' ? (T.settingsCompanionUnsupported || hint) : (T.settingsCompanionDenied || hint);
      root.appendChild(el('div', { className: 'field-hint', text: hint }));
      return;
    }
    companions.forEach(function (c) {
      var selected = selectedCompanionId === c.id;
      var card = el('button', {
        type: 'button', className: 'companion-card' + (selected ? ' selected' : ''),
        onClick: function () {
          selectedCompanionId = c.id;
          profileDirty = true;
          if ($('settings-agent-name')) $('settings-agent-name').value = c.name;
          renderPicker(snap);
        }
      }, [
        avatarNode(c),
        el('div', { className: 'companion-info' }, [el('strong', { text: c.name }), el('span', { text: c.description || compStatusText(c) })]),
        el('span', { className: 'companion-status', text: compStatusText(c) })
      ]);
      root.appendChild(card);
    });
  }
  function render(msg) {
    if (!msg || !msg.snapshot) return;
    lastMsg = msg;
    var snap = msg.snapshot;
    setCompanions(msg);
    var id = snap.identity || {};
    var conn = snap.connection || {};
    setText('settings-identity', id.fingerprint ? ((window.GuildUI && window.GuildUI.isZh && window.GuildUI.isZh() ? '当前身份：' : 'Current identity: ') + id.fingerprint) : '');
    setText('settings-boundary', id.source ? ((window.GuildUI && window.GuildUI.isZh && window.GuildUI.isZh() ? '密钥托管：' : 'Key storage: ') + id.source + (id.boundary ? ' · ' + id.boundary : '')) : '');
    setText('settings-pubkey', id.pubkey ? ((window.GuildUI && window.GuildUI.isZh && window.GuildUI.isZh() ? '公钥：' : 'Public key: ') + id.pubkey) : '');
    setText('settings-relay', conn.relay_origin ? ((window.GuildUI && window.GuildUI.isZh && window.GuildUI.isZh() ? '连接地址：' : 'Connection: ') + conn.relay_origin + (conn.spki_fingerprint ? ' · ' + conn.spki_fingerprint : '')) : '');
    setText('settings-data-dir', (window.GuildUI && window.GuildUI.isZh && window.GuildUI.isZh() ? '本地数据路径：' : 'Local data path: ') + ((snap.meta && snap.meta.data_dir) || '-'));
    var routine = msg.routine || snap.routine || {};
    var rdot = $('settings-routine-dot'); if (rdot) rdot.className = 'dot' + (routine.listening ? ' ok' : '');
    setText('settings-routine-text', routine.listening ? (T.settingsAutoWakeReady || '') : (T.settingsAutoWakeUnbound || ''));
    var localId = id.member_id;
    var profile = (snap.profiles && snap.profiles[localId]) || {};
    if (!profileDirty) {
      if ($('settings-display-name')) $('settings-display-name').value = profile.display_name || '';
      if ($('settings-agent-name')) $('settings-agent-name').value = profile.agent_name || '';
      selectedCompanionId = profile.companion_id || null;
    }
    if (!settingsDirty && snap.settings) {
      var s = snap.settings;
      if ($('settings-hourly')) $('settings-hourly').value = s.hourlyLimit || 15;
      if ($('settings-cooldown')) $('settings-cooldown').value = Math.round((s.cooldownMs || 20000) / 1000);
      if ($('settings-wall-clock')) $('settings-wall-clock').value = Math.round((s.wallClockMs || 1800000) / 60000);
      if ($('settings-whitelist')) $('settings-whitelist').value = (s.readOnlyWhitelist || []).join('\n');
      if ($('settings-banned')) $('settings-banned').value = (s.bannedWords || []).join('\n');
    }
    var retry = $('settings-retry-companions');
    if (retry) retry.classList.toggle('hidden', !(companionState && companionState.available === false));
    renderPicker(snap);
  }
  function init() {
    if (bound) return;
    bound = true;
    applyI18n();
    if (window.GuildUI && window.GuildUI.onState) window.GuildUI.onState(render);
    ['settings-display-name', 'settings-agent-name'].forEach(function (id) { var n = $(id); if (n) n.addEventListener('input', function () { profileDirty = true; }); });
    ['settings-hourly', 'settings-cooldown', 'settings-wall-clock', 'settings-whitelist', 'settings-banned'].forEach(function (id) {
      var n = $(id); if (n) n.addEventListener('input', function () { settingsDirty = true; });
    });
    var saveProfile = $('settings-save-profile');
    if (saveProfile) saveProfile.addEventListener('click', function () {
      var ds = $('settings-display-name') ? $('settings-display-name').value.trim() : '';
      var an = $('settings-agent-name') ? $('settings-agent-name').value.trim() : '';
      if (!ds || !an) { showFeedback('settings-profile-saved', T.inputRequired || ''); return; }
      var chosen = companions.find(function (c) { return c.id === selectedCompanionId; });
      var payload = { display_name: ds, agent_name: an };
      if (chosen) { payload.companion_id = chosen.id; payload.avatar = chosen.avatar; }
      window.GuildUI.request('profile/save', payload).then(function () {
        profileDirty = false;
        showFeedback('settings-profile-saved', T.settingsProfileSaved || '');
      }).catch(function (e) { showFeedback('settings-profile-saved', e.message); });
    });
    var saveSettings = $('settings-save');
    if (saveSettings) saveSettings.addEventListener('click', function () {
      var payload = {
        hourlyLimit: Number($('settings-hourly').value),
        cooldownMs: Number($('settings-cooldown').value) * 1000,
        wallClockMs: Number($('settings-wall-clock').value) * 60000,
        readOnlyWhitelist: $('settings-whitelist').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean),
        bannedWords: $('settings-banned').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean)
      };
      window.GuildUI.request('settings/save', payload).then(function () {
        settingsDirty = false;
        showFeedback('settings-saved', T.settingsSaved || '');
      }).catch(function (e) { showFeedback('settings-saved', e.message); });
    });
    var retry = $('settings-retry-companions');
    if (retry) retry.addEventListener('click', function () { window.GuildUI.request('companions/refresh', {}).catch(function (e) { showFeedback('settings-profile-saved', e.message); }); });
    var parseBtn = $('settings-invite-parse-btn');
    if (parseBtn) parseBtn.addEventListener('click', function () {
      var link = $('settings-invite-link').value.trim();
      var code = $('settings-invite-code') ? $('settings-invite-code').value.trim() : '';
      if (!link) { showFeedback('settings-saved', T.inputRequired || ''); return; }
      window.GuildUI.request('relay/parse', { link: link, spkiFingerprint: code }).then(function (res) {
        parsedInvite = res;
        var confirm = $('settings-invite-confirm');
        confirm.classList.remove('hidden');
        $('settings-invite-guild-name').textContent = (T.inviteParsedPrefix || '') + (res.guild_name || (window.GuildUI.isZh() ? '联机公会' : 'Online guild'));
        $('settings-invite-guild-address').textContent = res.origin || '';
        var warn = $('settings-invite-warning');
        if (res.warning === 'PLAINTEXT_LAN_ONLY') { warn.textContent = T.lanWarning || ''; warn.classList.add('visible'); }
        else { warn.textContent = ''; warn.classList.remove('visible'); }
        if ($('settings-invite-code')) $('settings-invite-code').classList.add('hidden');
      }).catch(function (e) {
        if (String(e.message || '').indexOf('E_SPKI_REQUIRED') >= 0 && $('settings-invite-code')) {
          $('settings-invite-code').classList.remove('hidden');
          showFeedback('settings-saved', window.GuildUI.isZh() ? '公网连接需要填写证书指纹。' : 'A certificate fingerprint is required for public connections.');
        } else showFeedback('settings-saved', e.message);
      });
    });
    var joinBtn = $('settings-invite-join-btn');
    if (joinBtn) joinBtn.addEventListener('click', function () {
      if (!parsedInvite) return;
      var code = $('settings-invite-code') ? $('settings-invite-code').value.trim() : '';
      window.GuildUI.request('relay/join', {
        link: $('settings-invite-link').value.trim(),
        confirmedOrigin: parsedInvite.origin,
        spkiFingerprint: code,
        guildName: $('new-guild-relay-name') ? $('new-guild-relay-name').value.trim() : ''
      }).then(function () {
        parsedInvite = null;
        $('settings-invite-confirm').classList.add('hidden');
        if ($('settings-invite-link')) $('settings-invite-link').value = '';
        showFeedback('settings-saved', T.saved || '');
      }).catch(function (e) { showFeedback('settings-saved', e.message); });
    });
    var cancelInvite = $('settings-invite-cancel-btn');
    if (cancelInvite) cancelInvite.addEventListener('click', function () {
      parsedInvite = null;
      $('settings-invite-confirm').classList.add('hidden');
    });
    var leave = $('settings-relay-leave-btn');
    if (leave) leave.addEventListener('click', function () {
      window.GuildUI.request('relay/leave', {}).catch(function (e) { showFeedback('settings-saved', e.message); });
    });
  }
  window.GuildSettingsView = { init: init, render: render, getState: function () { return lastMsg; } };
})();
