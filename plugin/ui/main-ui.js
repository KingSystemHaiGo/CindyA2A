'use strict';
(function () {
  var U = window.GuildUI;
  var GM = window.GuildMarkdown || null;
  var zh = U.isZh();
  var TEXT = window.GuildText;
  var T = TEXT[zh ? 'zh' : 'en'];
  var state = { snapshot: null, routine: {}, companions: null, targets: null, host_devices: null };
  var artifactSelection = { familyId: null, artifactId: null, userPicked: false, compare: false };
  var trackFilter = 'substantive';
  var trackExpanded = false;
  var whoExpanded = false;
  var counterexampleOpen = false;
  var lastAutoMemoryCount = null;
  var memorySearch = '';
  var memoryFilter = { status: '', trust: '', scope: '', includeQuarantined: false };
  var memoryEditId = null;
  var anomalyAction = null;
  var demoMode = false;
  var selectedQuestId = null;
  var activeView = 'main';
  var collapsedSquads = {};
  var constraintMode = 'constraint';
  var partnersTab = 'companions';
  var partnersGuideText = null;
  var partnersCustomOpen = false;
  var busyCompanions = {};
  var busyPassport = {};
  var relayInviteResult = null;
  var inviteBound = false;
  var passportInviteBound = false;

  function $(id) { return document.getElementById(id); }
  function setText(id, text) { var n = $(id); if (n && text !== undefined && text !== null) n.textContent = text; }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function plainText(v) { return String(v || '').replace(/^#{1,6}\s+/gm, '').replace(/[*_`>#]+/g, '').replace(/\s+/g, ' ').trim(); }
  function mdRender(node, text, kind) {
    if (!node) return;
    if (GM && typeof GM.render === 'function') {
      GM.render(node, text == null ? '' : String(text), {
        kind: kind || 'markdown',
        labels: {
          copy: zh ? '复制' : 'Copy', copied: zh ? '已复制' : 'Copied',
          collapse: zh ? '折叠' : 'Collapse', expand: zh ? '展开' : 'Expand',
          imageBlocked: zh ? '外部图片已禁用（防跟踪）' : 'External image blocked'
        }
      });
    } else node.textContent = text == null ? '' : String(text);
  }
  function icon(name, size) { return U.icon(name, size || 16); }
  function fmt(key, params) {
    var s = T[key] || '';
    if (params) Object.keys(params).forEach(function (k) { s = s.replace('{' + k + '}', String(params[k])); });
    return s;
  }
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'text') node.textContent = attrs[k];
      else if (k === 'className') node.className = attrs[k];
      else if (k === 'disabled') node.disabled = !!attrs[k];
      else if (k === 'checked') node.checked = !!attrs[k];
      else if (k === 'aria-expanded' || k === 'aria-label' || k === 'aria-pressed' || k.indexOf('data-') === 0) node.setAttribute(k, String(attrs[k]));
      else if (k.indexOf('on') === 0 && typeof attrs[k] === 'function') node.addEventListener(k.slice(2).toLowerCase(), attrs[k]);
      else if (attrs[k] !== undefined && attrs[k] !== null) node.setAttribute(k, String(attrs[k]));
    });
    (children || []).forEach(function (c) {
      if (c === null || c === undefined) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }
  function openModal(id) { var m = $(id); if (m) m.classList.remove('hidden'); }
  function closeModal(id) { var m = $(id); if (m) m.classList.add('hidden'); }
  function showError(e) {
    var bar = $('alerts-bar');
    var msg = (e && e.message) ? e.message : T.actionFailed;
    if (bar) { bar.textContent = msg; bar.classList.add('visible'); setTimeout(function () { bar.classList.remove('visible'); bar.textContent = ''; }, 4500); }
    if (U.showToast) U.showToast(msg);
  }
  function formatTime(ts) {
    if (!ts) return '';
    var diff = Math.max(0, Date.now() - ts);
    if (diff < 5000) return T.timeNow;
    if (diff < 60000) return fmt('secondsAgo', { n: Math.floor(diff / 1000) });
    if (diff < 3600000) return fmt('minutesAgo', { n: Math.floor(diff / 60000) });
    var d = new Date(ts);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }
  function humanSize(n) {
    if (!n) return '0 B';
    if (n < 1024) return n + ' B';
    if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1024 / 1024).toFixed(1) + ' MB';
  }
  function guildInitial(name) { return Array.from(String(name || '公').trim())[0] || '公'; }
  function roleLabel(role) { return role === 'founder' ? T.roleFounder : role === 'admin' ? T.roleAdmin : T.roleMember; }
  function statusLabel(status) {
    if (status === 'verified') return T.memStatusVerified || (zh ? '已验证' : 'Verified');
    if (status === 'conflict') return T.memStatusConflict || (zh ? '有争议' : 'Conflicted');
    if (status === 'disputed') return T.memoryStatusDisputed || (zh ? '有争议' : 'Disputed');
    if (status === 'superseded') return T.memStatusSuperseded || (zh ? '已被替代' : 'Superseded');
    if (status === 'archived') return T.memoryStatusArchived || (zh ? '已归档' : 'Archived');
    if (status === 'quarantined') return T.memoryStatusQuarantined || (zh ? '已隔离' : 'Quarantined');
    if (status === 'tombstone') return T.memoryStatusTombstone || (zh ? '已删除标记' : 'Deleted marker');
    return T.memStatusDraft || (zh ? '未核实' : 'Unverified');
  }
  function trustLabel(trust) {
    if (trust === 'independently_verified') return T.memoryTrustVerified || (zh ? '已独立验证' : 'Independently verified');
    if (trust === 'team_conclusion') return T.memoryTrustTeam || (zh ? '团队结论' : 'Team conclusion');
    if (trust === 'unverified') return T.memoryTrustUnverified || (zh ? '仅作参考' : 'Reference only');
    if (trust === 'disputed') return T.memoryTrustDisputed || (zh ? '有争议' : 'Disputed');
    return T.memoryTrustTeam || (zh ? '团队结论' : 'Team conclusion');
  }
  function artifactKindLabel(kind) {
    var k = String(kind || '').toLowerCase();
    if (k === 'note') return zh ? '笔记' : 'Note';
    if (k === 'diff') return zh ? '差异' : 'Diff';
    if (k === 'report') return zh ? '报告' : 'Report';
    if (k === 'code') return zh ? '代码' : 'Code';
    if (k === 'other') return zh ? '其他' : 'Other';
    return k || (zh ? '笔记' : 'Note');
  }
  function humanStageLabel(q) {
    if (!q) return '';
    if (q.phase === 'aborted') return zh ? '已暂停' : 'Paused';
    if (q.phase === 'resolved') return zh ? '已收敛' : 'Resolved';
    if (q.phase === 'awaiting_human') return zh ? '待你拍板' : 'Awaiting your call';
    var acts = (state.snapshot && state.snapshot.activity) || [];
    var hasCx = !!(q.conclusion && q.conclusion.counterexample) || acts.some(function (a) { return a.quest_id === q.quest_id && a.counterexample; });
    var stage = String(q.stage || '').toLowerCase();
    if (hasCx || stage === 'falsification' || stage === 'counterexample' || (q.round || 0) >= 3) return zh ? '反例检验' : 'Counterexample check';
    return zh ? '分歧讨论' : 'Open discussion';
  }
  function a2aStateLabel(q) {
    if (!q) return '';
    if (q.phase === 'resolved') return zh ? '已收敛 · 可取成果' : 'Resolved · deliverables ready';
    if (q.phase === 'awaiting_human') return zh ? '待你拍板' : 'Awaiting your call';
    if (q.phase === 'aborted') return zh ? '已暂停' : 'Paused';
    var st = q.a2a_state || 'working';
    if (st === 'failed') return zh ? '失败 · 可重试' : 'Failed';
    if (st === 'auth_required') return zh ? '需要授权' : 'Auth required';
    if (st === 'rejected') return zh ? '未采纳' : 'Rejected';
    return humanStageLabel(q);
  }
  function levelLabel(level) {
    if (level === 'verified') return T.memStatusVerified;
    if (level === 'local_verified') return T.memLevelLocal;
    return T.memLevelNone;
  }
  function claimLevelLabel(level) {
    var l = String(level || '').toLowerCase();
    if (l === 'verified') return T.levelVerified;
    if (l === 'inferred') return T.levelInferred;
    return T.levelSpeculation;
  }
  function makeAvatar(profile, companions, sizeClass) {
    var av = profile && profile.avatar ? profile.avatar : null;
    var comp = null;
    if (profile && profile.companion_id && companions) comp = companions.find(function (c) { return c.id === profile.companion_id || c.companion_id === profile.companion_id; });
    if (comp && comp.avatar) av = comp.avatar;
    var src = av && av.src ? av.src : null;
    var fallback = (av && av.fallback) || (profile && (profile.agent_name || profile.display_name)) || '伙';
    var node = el('span', { className: 'avatar ' + (sizeClass || '') });
    if (src && String(src).indexOf('data:image/') === 0) node.appendChild(el('img', { src: src, alt: 'avatar' }));
    else node.textContent = Array.from(String(fallback))[0] || '伙';
    return node;
  }
  function hostCompanions() {
    if (state.companions && Array.isArray(state.companions.companions)) return state.companions.companions;
    if (state.snapshot && Array.isArray(state.snapshot.companions)) return state.snapshot.companions;
    return [];
  }
  function localCompanions(snap) {
    snap = snap || state.snapshot;
    if (!snap) return [];
    return (snap.guild && Array.isArray(snap.guild.local_companions)) ? snap.guild.local_companions
      : (Array.isArray(snap.local_companions) ? snap.local_companions : []);
  }
  function passportEntries(snap) {
    snap = snap || state.snapshot;
    return (snap && Array.isArray(snap.passport)) ? snap.passport : [];
  }
  function companionLocality(c) {
    if (!c) return 'unverified';
    if (c.locality === 'local' || c.locality === 'remote' || c.locality === 'unverified') return c.locality;
    if (c.home && typeof c.home.isSelf === 'boolean') return c.home.isSelf ? 'local' : 'remote';
    if (c.local && c.local.locality) return c.local.locality;
    if (c.passport && c.passport.locality) return c.passport.locality;
    if (c.source === 'custom' || (c.local && c.local.source === 'custom') || (c.passport && c.passport.source === 'custom')) return 'local';
    return 'unverified';
  }
  function companionDeviceName(c) {
    if (!c) return '';
    return c.device_name || c.deviceName || (c.home && c.home.deviceName) || (c.local && c.local.device_name) || (c.passport && c.passport.device_name) || '';
  }
  function hostDeviceName() {
    var snap = state.snapshot || {};
    return (snap.device_env && snap.device_env.device_label) || (state.companions && state.companions.device_name) || '';
  }
  function allCompanions(snap) {
    var map = {};
    var out = [];
    var isConfirmedLocality = function (v) { return v === 'local' || v === 'remote'; };
    var push = function (c, extra) {
      if (!c || !c.id) return;
      var ex = extra || {};
      if (map[c.id]) {
        var cur = map[c.id];
        var patch = Object.assign({}, ex);
        // Never downgrade a host-confirmed locality/device name with unsynced/empty local fields.
        if (patch.locality === 'unverified' && isConfirmedLocality(cur.locality)) delete patch.locality;
        if (Object.prototype.hasOwnProperty.call(patch, 'device_name') && !patch.device_name && cur.device_name) delete patch.device_name;
        if (Object.prototype.hasOwnProperty.call(patch, 'wrong_device')) patch.wrong_device = cur.wrong_device === true || patch.wrong_device === true;
        Object.assign(cur, patch);
        return;
      }
      var next = Object.assign({}, c, ex);
      if (!next.locality && next.home && typeof next.home.isSelf === 'boolean') next.locality = next.home.isSelf ? 'local' : 'remote';
      map[c.id] = next;
      out.push(next);
    };
    hostCompanions().forEach(function (c) { push(c, { source: c.source || 'cindy' }); });
    passportEntries(snap).forEach(function (e) {
      if (!e || !e.companion_id) return;
      var ploc = e.locality || (e.source === 'custom' ? 'local' : 'unverified');
      var passportExtra = { passport: e, wrong_device: e.wrong_device === true || e.device_unverified === true };
      if (isConfirmedLocality(ploc)) passportExtra.locality = ploc;
      if (e.device_name) passportExtra.device_name = e.device_name;
      push({
        id: e.companion_id, companion_id: e.companion_id, name: e.name || '伙伴',
        description: e.description || '', role: 'member', source: e.source || 'cindy',
        avatar: { src: null, fallback: e.avatar_glyph || Array.from(String(e.name || '伴'))[0] || '伴' },
        online: true, status: 'idle', passport: e,
        locality: ploc,
        device_name: e.device_name || null,
        wrong_device: e.wrong_device === true || e.device_unverified === true
      }, passportExtra);
    });
    localCompanions(snap).forEach(function (c) {
      var existing = map[c.id];
      var lloc = c.locality || (c.source === 'custom' ? 'local' : 'unverified');
      var localExtra = {
        local: c,
        paused: c.status === 'paused',
        wrong_device: (existing && existing.wrong_device === true) || c.wrong_device === true || c.device_unverified === true
      };
      if (isConfirmedLocality(lloc)) localExtra.locality = lloc;
      if (c.device_name) localExtra.device_name = c.device_name;
      if (!existing) {
        localExtra.locality = lloc;
        localExtra.device_name = c.device_name || null;
      }
      push({
        id: c.id, companion_id: c.companion_id || c.id, name: c.name, description: c.description || '',
        role: c.role || 'member', source: c.source || 'custom', avatar: c.avatar || { src: null, fallback: '伴' },
        online: c.online !== false, status: c.host_status || (c.status === 'paused' ? 'paused' : 'idle'),
        paused: c.status === 'paused', local: c,
        locality: lloc,
        device_name: c.device_name || null,
        wrong_device: c.wrong_device === true || c.device_unverified === true
      }, localExtra);
    });
    return out;
  }
  function splitCompanions(snap) {
    var groups = { all: [], local: [], remote: [], unverified: [] };
    allCompanions(snap).forEach(function (c) {
      groups.all.push(c);
      var loc = companionLocality(c);
      if (loc === 'local') groups.local.push(c);
      else if (loc === 'remote') groups.remote.push(c);
      else groups.unverified.push(c);
    });
    return groups;
  }
  function deviceRetryError(code) {
    if (code === 'E_REMOTE_COMPANION_NOT_LOCAL') return T.errRemoteCompanionNotLocal || '';
    if (code === 'E_COMPANION_DEVICE_UNVERIFIED') return T.errCompanionDeviceUnverified || '';
    return '';
  }
  function retryCompanionDevices() {
    return U.request('companions/refresh', {}).then(function () { return refreshSnapshot(); }).catch(showError);
  }
  function buildRemoteDeviceSection(groups, options) {
    options = options || {};
    var nodes = [];
    if (groups.remote.length) {
      var remoteWrap = el('div', { className: 'device-section remote-device-section' });
      remoteWrap.appendChild(el('div', { className: 'device-group-title', text: T.otherDevicePartners || '其他设备上的伙伴' }));
      groups.remote.forEach(function (c) {
        var device = companionDeviceName(c) || T.otherDeviceUnknown || '其他设备';
        var online = c.online !== false && !c.paused;
        var row = el('div', { className: 'device-row' + (options.rowClass ? (' ' + options.rowClass) : '') + (c.wrong_device ? ' wrong-device' : ''), 'data-companion-id': c.id });
        row.appendChild(makeAvatar(c, groups.all, 'avatar-sm'));
        var main = el('div', { className: 'device-row-main' }, [
          el('strong', { text: c.name || '' }),
          el('span', { className: 'device-row-meta', text: device + ' · ' + (online ? (T.onlineStatus || '在线') : (T.offlineStatus || '离线')) }),
          el('span', { className: 'device-row-hint', text: fmt('otherDeviceHint', { device: device }) })
        ]);
        row.appendChild(main);
        if (c.wrong_device) {
          main.appendChild(el('span', { className: 'wrong-device-tag', text: T.wrongDeviceTag || '' }));
          if (typeof options.onRemoveWrong === 'function') {
            row.appendChild(el('button', {
              type: 'button', className: 'secondary-btn device-remove-btn', text: T.removeFromThisDevice || T.removePartner || '',
              onClick: function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); options.onRemoveWrong(c); }
            }));
          }
        }
        remoteWrap.appendChild(row);
      });
      nodes.push(remoteWrap);
    }
    if (groups.unverified.length) {
      var unWrap = el('div', { className: 'device-section companions-notice unverified-device-section' });
      unWrap.appendChild(el('p', { text: fmt('deviceUnverifiedTitle', { n: groups.unverified.length }) }));
      unWrap.appendChild(el('p', { className: 'field-hint', text: T.deviceUnverifiedHint || '' }));
      groups.unverified.forEach(function (c) {
        var row = el('div', { className: 'device-row unverified', 'data-companion-id': c.id });
        row.appendChild(makeAvatar(c, groups.all, 'avatar-sm'));
        row.appendChild(el('div', { className: 'device-row-main' }, [
          el('strong', { text: c.name || '' }),
          el('span', { className: 'device-row-meta', text: companionDeviceName(c) || (T.deviceUnverifiedLabel || '归属待核验') })
        ]));
        unWrap.appendChild(row);
      });
      unWrap.appendChild(el('div', { className: 'inline-actions' }, [
        el('button', { type: 'button', className: 'secondary-btn device-retry-btn', text: T.retryDeviceCheck || '', onClick: function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); retryCompanionDevices(); } })
      ]));
      nodes.push(unWrap);
    }
    return nodes;
  }
  function removeWrongDeviceCompanion(c) {
    var req = c.local
      ? U.request('partners/removeLocal', { id: c.id })
      : U.request('passport/set', { companion_id: c.id, allowed: false, guild_ids: [] });
    req.then(function () { return refreshSnapshot(); }).then(function () { if (U.showToast) U.showToast(T.saved || ''); }).catch(showError);
  }
  function profileForMember(snap, memberId) {
    if (!snap) return null;
    if (snap.profiles && snap.profiles[memberId]) return snap.profiles[memberId];
    var m = ((snap.guild && snap.guild.members) || []).find(function (x) { return x.member_id === memberId; });
    return (m && m.profile) || null;
  }
  function selectedQuest(snap) {
    if (!snap) return null;
    var qs = snap.quests || [];
    return qs.find(function (q) { return q.quest_id === selectedQuestId; }) || qs[0] || null;
  }
  function questName(q) {
    var text = q ? (q.topic || (q.conclusion && q.conclusion.summary) || T.newCollab) : T.appTitle;
    return Array.from(plainText(text)).slice(0, 18).join('');
  }
  function phaseText(q) {
    if (!q) return '';
    return humanStageLabel(q);
  }
  function conclusionStatusText(q) {
    if (!q) return '';
    if (q.phase === 'aborted') return T.statusAborted || (zh ? '已暂停' : 'Paused');
    if (q.phase === 'resolved') {
      if (q.accepted_at) return T.statusAccepted || (zh ? '已采纳' : 'Accepted');
      if (q.remembered_card_id) return T.statusSaved || (zh ? '已保存' : 'Saved');
      return T.statusResolved || (zh ? '已收敛' : 'Resolved');
    }
    if (q.phase === 'awaiting_human') return T.statusAwaiting || (zh ? '待你拍板' : 'Awaiting your call');
    return humanStageLabel(q);
  }
  function compStatusText(c) {
    if (c && c.paused) return T.pausedStatus || '';
    var s = String((c && (c.status || c.host_status)) || '').toLowerCase();
    if (s === 'paused') return T.pausedStatus || '';
    if (s === 'running' || s === 'thinking') return T.compStatusRunning || '';
    if (s === 'waiting' || s === 'needs-interaction' || s === 'needs_interaction') return T.compStatusWaiting || '';
    if (s === 'offline' || (c && c.online === false)) return T.offlineStatus || '';
    return T.compStatusIdle || '';
  }
  function peerCount(snap) {
    var members = (snap && snap.guild && snap.guild.members) || [];
    return members.filter(function (m) {
      if (m.revoked) return false;
      if (m.local_companion) return !m.paused && m.online !== false;
      return m.status !== 'afk' && m.online !== false;
    }).length;
  }
  function connectionLabel(snap) {
    var conn = (snap && snap.connection) || {};
    var st = conn.state || 'local';
    var n = peerCount(snap);
    if (st === 'connected') return { state: 'connected', label: fmt('connectionOnline', { n: n }) };
    if (st === 'reconnecting') return { state: 'reconnecting', label: fmt('connectionReconnecting', { n: n }) };
    if (st === 'local') return { state: 'local', label: n > 0 ? fmt('connectionLocal', { n: n }) : T.connectionLocalEmpty };
    if (st === 'saved') return { state: 'saved', label: T.savedRelay };
    return { state: 'disconnected', label: T.disconnected };
  }
  function refreshSnapshot() {
    return U.request('state/full', {}).then(function (res) {
      if (res && res.snapshot) onStateMsg({ type: 'state', snapshot: res.snapshot, routine: res.routine || state.routine, companions: res.companions || state.companions, targets: res.targets || state.targets });
      return res;
    }).catch(function (e) { showError(e); });
  }
  function makeCollapse(labelText, panelNode, openByDefault) {
    var wrap = el('div', { className: 'collapse-wrap' });
    var btn = el('button', { type: 'button', className: 'collapse-toggle', 'aria-expanded': openByDefault ? 'true' : 'false' }, [icon('chevron-right', 16), el('span', { text: labelText })]);
    panelNode.classList.add('collapse-panel');
    if (openByDefault) btn.classList.add('open'); else panelNode.classList.add('hidden');
    btn.addEventListener('click', function () {
      var open = btn.classList.toggle('open');
      panelNode.classList.toggle('hidden', !open);
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
    });
    wrap.appendChild(btn); wrap.appendChild(panelNode);
    return wrap;
  }
  function applyStaticI18n() {
    var map = {
      'outbound-quick-title': T.passportQuickTitle,
      'topic-quick-title': T.topicQuickTitle,
      'topic-game-title': T.topicGameTitle, 'topic-game-desc': T.topicGameDesc,
      'topic-bug-title': T.topicBugTitle, 'topic-bug-desc': T.topicBugDesc,
      'topic-memory-title': T.topicMemoryTitle, 'topic-memory-desc': T.topicMemoryDesc,
      'empty-quest-title': T.emptyOutboundTitle, 'empty-quest-desc': T.emptyOutboundDesc,
      'empty-start-btn': T.newCollab,
      'passport-strip-title': T.passportStripTitle,
      'passport-modal-title': T.passportModalTitle,
      'passport-title': T.passportTitle, 'passport-desc': T.passportDesc,
      'relay-title': T.relayTitle, 'relay-desc': T.relayDesc,
      'relay-origin-label': T.relayOriginLabel, 'relay-admin-label': T.relayAdminLabel,
      'relay-spki-label': T.relaySpkiLabel, 'relay-host-btn': T.relayHostBtn,
      'relay-managed-host-btn': T.relayManagedHostBtn || T.relayHostBtn,
      'relay-p2p-host-btn': T.relayP2pHostBtn || T.relayManagedHostBtn || T.relayHostBtn,
      'relay-managed-stop-btn': T.relayManagedStopBtn || '',
      'relay-managed-desc': T.relayManagedDesc || '',
      'relay-mint-invite-btn': T.relayMintBtn, 'relay-join-title': T.relayJoinTitle,
      'relay-copy-btn': T.relayCopyLink, 'relay-copy-text-btn': T.relayCopyText,
      'passport-invite-parse-btn': T.identifyInvite,
      'passport-invite-preflight-btn': T.relayPreflightBtn,
      'passport-invite-join-btn': T.inviteJoinNow, 'passport-invite-cancel-btn': T.cancel,
      'passport-relay-leave-btn': T.inviteLeave,
      'passport-retry-btn': T.settingsRetryCompanions,
      'gate-wake-title': T.gateWakeTitle, 'gate-wake-probe-btn': T.gateProbeBtn,
      'gate-pending-title': T.gatePendingTitle,
      'relay-revoke-btn': T.relayRevokeInvite
    };
    Object.keys(map).forEach(function (id) { if (map[id]) setText(id, map[id]); });
    var extraMap = {
      'empty-step-passport-title': T.emptyStepPassportTitle,
      'empty-step-passport-desc': T.emptyStepPassportDesc,
      'empty-step-guild-title': T.emptyStepGuildTitle,
      'empty-step-guild-desc': T.emptyStepGuildDesc,
      'empty-step-topic-title': T.emptyStepTopicTitle,
      'empty-step-topic-desc': T.emptyStepTopicDesc,
      'task-who-label': T.taskWhoLabel,
      'task-counterexample-title': T.taskCounterexampleTitle,
      'connection-detail-title': T.connectionDetailsTitle,
      'connection-detail-open': T.connectionOpenPassport, 'connection-detail-probe': T.connectionProbe,
      'canvas-label': T.liveCanvasTitle,
      'artifact-compare-btn': T.artifactCompare, 'artifact-copy-btn': T.artifactCopy, 'artifact-restore-btn': T.artifactRestore,
      'track-heading': T.trackTitle, 'track-toggle': T.trackTitle,
      'memory-search': undefined,
      'memory-include-quarantined-label': T.memoryShowQuarantined,
      'memory-honest-note': T.memoryHonestNote,
      'memory-pipelines-title': T.memoryPipelinesTitle,
      'memory-candidates-title': T.memoryCandidatesTitle,
      'memory-conflicts-title': T.memoryConflictsTitle,
      'l0-title': T.memoryL0Title,
      'l0-meta': T.memoryL0Meta,
      'memory-edit-title': T.memoryEditTitle,
      'memory-edit-text-label': T.memoryEditText,
      'memory-edit-applies-label': T.memoryEditApplies,
      'memory-edit-notfor-label': T.memoryEditNotFor,
      'memory-edit-save': T.memoryEditSave,
      'group-memory-title': T.memoryGroupTitle,
      'group-memory-desc': T.memoryGroupDesc,
      'label-memory-confirm': T.memoryConfirmLabel,
      'label-memory-confirm-desc': T.memoryConfirmDesc,
      'label-memory-scope': T.memoryScopeLabel,
      'label-memory-scope-desc': T.memoryScopeDesc
    };
    Object.keys(extraMap).forEach(function (id) { if (extraMap[id] !== undefined) setText(id, extraMap[id]); });
    if ($('memory-search')) $('memory-search').placeholder = T.memorySearchPlaceholder || (zh ? '搜索经验、主题或来源' : 'Search experience, topic or source');
    if ($('manage-partners-topbar-btn')) $('manage-partners-topbar-btn').textContent = zh ? '伙伴与联机' : 'Partners & relay';
    if ($('open-passport-topbar-btn')) $('open-passport-topbar-btn').textContent = T.passportStripTitle || '';
    if ($('passport-invite-link')) $('passport-invite-link').placeholder = T.invitePlaceholder || '';
    if ($('relay-admin-input')) $('relay-admin-input').placeholder = zh ? '启动中继时打印的 admin_token' : 'admin_token printed when relay starts';
    if ($('relay-managed-guild-input')) $('relay-managed-guild-input').placeholder = T.relayManagedGuildPlaceholder || '';
  }
  function renderGuilds(snap) {
    var rail = $('guild-rail-list'); clear(rail);
    var guilds = snap.guilds || [];
    guilds.forEach(function (g) {
      var active = g.id === (snap.active_guild_id || (snap.guild && snap.guild.id));
      var btn = el('button', {
        className: 'guild-icon' + (active ? ' active' : ''), title: g.name,
        onClick: function () {
          if (active) return;
          U.request('guild/switch', { guild_id: g.id }).then(refreshSnapshot).catch(showError);
        }
      }, [el('span', { text: guildInitial(g.name) })]);
      btn.appendChild(el('span', { className: 'conn-pip ' + (g.connection === 'connected' || g.connection === 'reconnecting' ? 'connected' : (g.connection === 'local' ? 'local' : '')) }));
      if (g.unread > 0) btn.appendChild(el('span', { className: 'unread-pip', text: g.unread > 9 ? '9+' : String(g.unread) }));
      rail.appendChild(btn);
    });
  }
  function renderSidebar(snap) {
    var g = snap.guild || {};
    var activeId = snap.active_guild_id || g.id;
    var meta = (snap.guilds || []).find(function (x) { return x.id === activeId; }) || {};
    var guildName = g.name || meta.name || T.appTitle;
    setText('active-guild-name', guildName);
    setText('active-guild-mark', guildInitial(guildName));
    var info = connectionLabel(snap);
    setText('connection-label', info.label);
    $('connection-dot').className = 'conn-dot ' + info.state;
    setText('topbar-connection-label', info.label);
    $('topbar-connection-dot').className = 'conn-dot ' + info.state;
    var squads = g.squads || meta.squads || [{ id: 'sq_default', name: T.squads }];
    var squadRoot = $('squad-list'); clear(squadRoot);
    var quests = snap.quests || [];
    var select = $('quest-squad-select');
    if (select) {
      clear(select);
      squads.forEach(function (s) { select.appendChild(el('option', { value: s.id, text: s.name })); });
    }
    squads.forEach(function (squad) {
      var block = el('div', { className: 'squad-block' + (collapsedSquads[squad.id] ? ' collapsed' : '') });
      var head = el('button', { className: 'squad-head', onClick: function () {
        collapsedSquads[squad.id] = !collapsedSquads[squad.id];
        block.classList.toggle('collapsed');
      } }, [el('span', { className: 'squad-caret' }, [icon('chevron-right', 14)]), el('span', { text: squad.name })]);
      block.appendChild(head);
      var channels = el('div', { className: 'squad-channels' });
      quests.filter(function (q) { return (q.squad_id || squads[0].id) === squad.id; }).forEach(function (q) {
        var active = activeView === 'main' && selectedQuestId === q.quest_id;
        var channelBtn = el('button', { className: 'channel-item' + (active ? ' active' : ''), onClick: function () {
          selectedQuestId = q.quest_id; activeView = 'main'; renderAll();
        } }, [
          el('span', { className: 'channel-icon' }, [icon('hash', 16)]),
          el('span', { className: 'channel-name', text: questName(q) }),
          el('span', { className: 'phase-text' + (q.phase === 'awaiting_human' ? ' awaiting' : ''), text: phaseText(q) })
        ]);
        channels.appendChild(channelBtn);
      });
      block.appendChild(channels);
      squadRoot.appendChild(block);
    });
    setText('memory-count', String((snap.memories && snap.memories.cards || []).length));
    setText('proposal-count', String((snap.proposals || []).filter(function (p) { return p.status === 'pending'; }).length));
    $('tab-memory').classList.toggle('active', activeView === 'memory');
    $('tab-gate').classList.toggle('active', activeView === 'gate');
    var outboundCount = localCompanions(snap).filter(function (c) { return c.status !== 'paused'; }).length;
    setText('passport-strip-count', fmt('passportStripCount', { n: outboundCount }));
  }
  function renderTopbar(snap, q) {
    if (activeView === 'memory') {
      setText('channel-title', T.teamMemory);
      setText('channel-subtitle', T.memoryIndexMeta);
    } else if (activeView === 'gate') {
      setText('channel-title', T.pendingChanges);
      setText('channel-subtitle', T.proposalsDesc);
    } else {
      var guildTitle = (snap.guild && snap.guild.name) || T.appTitle;
      setText('channel-title', guildTitle);
      setText('channel-subtitle', zh ? '伙伴自动协作 · 人类保留决策与责任' : 'Peer auto-collaboration · humans keep decisions and responsibility');
    }
    var cluster = $('members-avatar-cluster'); clear(cluster);
    var members = ((snap.guild && snap.guild.members) || []).filter(function (m) { return !m.revoked; }).slice(0, 4);
    var profiles = snap.profiles || {};
    var comps = allCompanions(snap);
    members.forEach(function (m) {
      cluster.appendChild(makeAvatar(profiles[m.member_id] || m.profile || { avatar: { fallback: '伴' } }, comps, 'avatar-sm'));
    });
    setText('members-toggle-label', fmt('membersCount', { n: ((snap.guild && snap.guild.members) || []).filter(function (m) { return !m.revoked; }).length }));
    var isOpen = $('guild-app').classList.contains('members-open');
    $('members-toggle').title = isOpen ? T.closeMembers : T.openMembers;
    $('members-toggle').setAttribute('aria-label', $('members-toggle').title);
  }
  function renderTaskHeader(snap, q) {
    var c = q.conclusion || {};
    setText('task-goal', plainText(q.topic || c.summary || ''));
    var st = $('task-status');
    if (st) st.textContent = a2aStateLabel(q);
    var lastAt = q.last_activity_at || (snap.activity || []).filter(function (x) { return x.quest_id === q.quest_id; }).reduce(function (m, x) { return Math.max(m, x.ts || 0); }, 0);
    setText('task-last-activity', lastAt ? (zh ? '最近活动 ' : 'Last activity ') + formatTime(lastAt) : '');
    var members = (((snap.guild && snap.guild.members) || []).filter(function (m) { return !m.revoked; }));
    var comps = allCompanions(snap);
    var who = [];
    var localMembers = members.filter(function (m) { return m.local_companion; }).slice().sort(function (a, b) {
      var ra = (a.host_status === 'running' || (a.activity && a.activity.phase === 'running')) ? 0 : 1;
      var rb = (b.host_status === 'running' || (b.activity && b.activity.phase === 'running')) ? 0 : 1;
      return ra - rb;
    });
    localMembers.forEach(function (m) {
      var p = (snap.profiles && snap.profiles[m.member_id]) || m.profile || {};
      var comp = p.companion_id ? comps.find(function (x) { return x.id === p.companion_id || x.companion_id === p.companion_id; }) : null;
      var actText = compStatusText(comp || m);
      if (m.host_status === 'running' || (m.activity && m.activity.phase === 'running')) actText = (m.activity && m.activity.summary) || T.compStatusRunning || (zh ? '正在执行' : 'Working');
      var localDev = m.wrong_device ? (m.device_label || T.wrongDeviceTag || (zh ? '设备异常' : 'Wrong device')) : (T.deviceLocal || '本机');
      who.push({ id: m.member_id, name: m.unverified_label || p.unverified_label || p.display_name || p.agent_name || m.member_id, role: (actText || (zh ? '待命' : 'Idle')) + ' · ' + localDev, isAI: true, basis: 'local_child' });
    });
    members.filter(function (m) { return m.remote_peer; }).slice(0, 3).forEach(function (m) {
      var p = m.profile || (snap.profiles && snap.profiles[m.member_id]) || {};
      var remoteDev = p.device_label || m.device_label || companionDeviceName(m) || (zh ? '其他设备' : 'Other device');
      var remotePlatform = p.platform || m.platform;
      who.push({ id: m.member_id, name: m.unverified_label || p.unverified_label || p.display_name || p.agent_name || m.member_id, role: (p.description || (zh ? '远端伙伴' : 'Remote peer')) + ' · ' + remoteDev + (remotePlatform ? (' · ' + remotePlatform) : ''), isAI: true, basis: 'signed_agent_card' });
    });
    var humanAct = (snap.activity || []).some(function (a) { return a.member && a.member.is_human; });
    if (humanAct) who.push({ id: 'human', name: zh ? '你' : 'You', role: zh ? '决策/责任人' : 'Owner', isAI: false, basis: 'human_surface' });
    var chips = $('task-who'); clear(chips);
    var shown = whoExpanded ? who : who.slice(0, 3);
    shown.forEach(function (w) {
      chips.appendChild(el('span', { className: 'who-chip' + (w.isAI ? ' ai' : ''), title: w.basis }, [
        w.isAI ? el('span', { className: 'ai-badge', text: 'AI' }) : null,
        el('strong', { text: w.name }),
        el('span', { text: w.role })
      ]));
    });
    var toggle = $('task-who-toggle');
    if (toggle) {
      toggle.classList.toggle('hidden', who.length <= 3);
      toggle.textContent = whoExpanded ? (zh ? '收起' : 'Collapse') : (zh ? '展开' : 'Expand');
    }
    var all = $('task-who-all');
    if (all) {
      all.classList.toggle('hidden', !whoExpanded || who.length <= 3);
      clear(all);
      who.slice(3).forEach(function (w) {
        all.appendChild(el('span', { className: 'who-chip' + (w.isAI ? ' ai' : ''), title: w.basis }, [
          w.isAI ? el('span', { className: 'ai-badge', text: 'AI' }) : null,
          el('strong', { text: w.name }),
          el('span', { text: w.role })
        ]));
      });
    }
    var cxBox = $('task-counterexample');
    var cxText = '';
    var cxSource = null;
    if (c.counterexample && c.counterexample.text) { cxText = c.counterexample.text; cxSource = c.counterexample; }
    else {
      var acts = (snap.activity || []).filter(function (x) { return x.quest_id === q.quest_id && x.counterexample; });
      if (acts.length) {
        var last = acts[acts.length - 1];
        cxText = typeof last.counterexample === 'string' ? last.counterexample : (last.counterexample.text || '');
        cxSource = { text: cxText, by: last.member_id, event_id: last.id, ts: last.ts };
      }
    }
    if (cxBox) {
      if (cxText) {
        cxBox.classList.remove('hidden');
        setText('task-counterexample-text', cxText);
        var evBox = $('task-counterexample-evidence');
        if (evBox) {
          evBox.classList.toggle('hidden', !counterexampleOpen);
          clear(evBox);
          evBox.appendChild(el('div', { className: 'kv-line', text: (zh ? '来源：' : 'Source: ') + naturalMemberName(snap, cxSource && cxSource.by) }));
          var cp = cxSource && cxSource.text ? cxSource.text : cxText;
          evBox.appendChild(el('div', { className: 'md-content', text: cp }));
          if (cxSource && cxSource.event_id) {
            var cxTech = el('details', { className: 'tech-details' });
            cxTech.appendChild(el('summary', { text: zh ? '技术详情' : 'Technical details' }));
            cxTech.appendChild(el('pre', { text: JSON.stringify({ event_id: cxSource.event_id, epoch_id: q.epoch_id || null, attribution_basis: 'counterexample' }, null, 2) }));
            evBox.appendChild(cxTech);
          }
        }
      } else {
        cxBox.classList.add('hidden');
        var evBox2 = $('task-counterexample-evidence'); if (evBox2) evBox2.classList.add('hidden');
      }
    }
  }

  function lineDiff(oldText, newText) {
    var a = String(oldText || '').split('\n');
    var b = String(newText || '').split('\n');
    var m = a.length, n = b.length;
    if (m * n > 400000) return b.map(function (l) { return '+ ' + l; }).join('\n');
    var dp = [];
    for (var i = 0; i <= m; i++) dp.push(new Array(n + 1).fill(0));
    for (var ii = m - 1; ii >= 0; ii--) for (var jj = n - 1; jj >= 0; jj--) dp[ii][jj] = a[ii] === b[jj] ? dp[ii + 1][jj + 1] + 1 : Math.max(dp[ii + 1][jj], dp[ii][jj + 1]);
    var out = [];
    var x = 0, y = 0;
    while (x < m && y < n) {
      if (a[x] === b[y]) { out.push(' ' + a[x]); x++; y++; }
      else if (dp[x + 1][y] >= dp[x][y + 1]) { out.push('- ' + a[x]); x++; }
      else { out.push('+ ' + b[y]); y++; }
    }
    while (x < m) out.push('- ' + a[x++]);
    while (y < n) out.push('+ ' + b[y++]);
    return out.join('\n');
  }

  function artifactForQuest(snap, q, c) {
    var arts = (snap.artifacts || []).filter(function (a) { return a.quest_id === q.quest_id; });
    arts.sort(function (a, b) { return (a.version || 1) - (b.version || 1) || (a.created_at || 0) - (b.created_at || 0); });
    var currentId = artifactSelection.artifactId || (c.artifact && c.artifact.artifact_id) || (arts.length ? arts[arts.length - 1].artifact_id : null);
    var current = arts.find(function (a) { return a.artifact_id === currentId; }) || arts[arts.length - 1] || null;
    if (!current && c.artifact && c.artifact.title) {
      current = { artifact_id: c.artifact.artifact_id || c.artifact.title, quest_id: q.quest_id, title: c.artifact.title, kind: c.artifact.kind, summary: c.artifact.summary, content: c.artifact.content_preview || c.artifact.content || '', version: c.artifact.version || 1, verification_status: 'unverified' };
    }
    return { arts: arts, current: current };
  }

  function copyTextSafe(text, okMsg) {
    var done = function () { if (U.showToast) U.showToast(okMsg || T.saved || ''); };
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) { navigator.clipboard.writeText(String(text)).then(done).catch(done); return; }
    } catch (e) { /* ignore */ }
    try {
      var ta = document.createElement('textarea'); ta.value = String(text); ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); try { document.execCommand('copy'); } catch (e2) { /* ignore */ }
      document.body.removeChild(ta);
    } catch (e3) { /* ignore */ }
    done();
  }

  function appendActivityTech(main, item) {
    var details = el('details', { className: 'tech-details activity-tech' });
    details.appendChild(el('summary', { text: zh ? '技术详情（复制/排错）' : 'Technical details' }));
    var payload = {
      event_id: item.id || null,
      xdt_card_id: item.xdt_card_id || null,
      attribution_basis: item.attribution_basis || item.basis || null,
      epoch_id: item.epoch_id || (state.snapshot && state.snapshot.quests && (state.snapshot.quests.find(function (x) { return x.quest_id === item.quest_id; }) || {}).epoch_id) || null,
      spk_fingerprint: item.spk_fingerprint || null,
      member_id: item.member_id || null,
      node_id: item.node_id || item.device_id || null
    };
    var clean = {};
    Object.keys(payload).forEach(function (k) { if (payload[k] !== null && payload[k] !== undefined && payload[k] !== '') clean[k] = payload[k]; });
    details.appendChild(el('pre', { className: 'activity-tech-json', text: JSON.stringify(clean, null, 2) }));
    details.appendChild(el('button', { type: 'button', className: 'text-btn', text: zh ? '复制技术详情' : 'Copy technical details', onClick: function () { copyTextSafe(JSON.stringify(clean, null, 2), zh ? '已复制技术详情' : 'Copied'); } }));
    main.appendChild(details);
  }
  function renderActivity(snap, q) {
    var feed = $('activity-feed'); clear(feed);
    if (!q) return;
    var allItems = (snap.activity || []).filter(function (it) { return it.quest_id === q.quest_id; });
    setText('track-count', allItems.length + (zh ? ' 条' : ' items'));
    if (!allItems.length) {
      feed.appendChild(el('div', { className: 'empty-state', style: 'padding:24px 0' }, [el('p', { text: T.noActivity || '' })]));
      return;
    }
    var items = allItems.slice();
    if (trackFilter === 'substantive') {
      items = items.filter(function (it) { return ['critique', 'synthesis', 'artifact', 'need_human', 'human_decision', 'human_constraint', 'draft_report', 'quest_abort'].indexOf(it.kind) >= 0; });
      if (!items.length) items = allItems;
    } else if (trackFilter === 'counterexample') {
      items = items.filter(function (it) { return !!it.counterexample || (it.claims || []).some(function (c) { return /counter|反例/i.test(String(c.text || '')); }); });
    } else if (trackFilter === 'artifact') {
      items = items.filter(function (it) { return it.kind === 'artifact'; });
    } else if (trackFilter === 'decision') {
      items = items.filter(function (it) { return ['human_decision', 'human_constraint', 'need_human'].indexOf(it.kind) >= 0; });
    }
    var foldedCount = 0;
    if (!trackExpanded && trackFilter === 'substantive' && items.length > 5) {
      foldedCount = items.length - 5;
      items = items.slice(-5);
    }
    var comps = allCompanions(snap);
    items.forEach(function (item) {
      var profile = item.member || profileForMember(snap, item.member_id) || { display_name: '', agent_name: '', avatar: { fallback: '伴' }, role: 'member' };
      if (!profile.unverified_label && item.member_id && snap.guild && Array.isArray(snap.guild.members)) {
        var dupM = snap.guild.members.find(function (x) { return x.member_id === item.member_id && x.unverified_label; });
        if (dupM) { profile = Object.assign({}, profile, { unverified_label: dupM.unverified_label }); }
      }
      var isCx = !!item.counterexample;
      var row = el('div', { className: 'activity-row' + (item.kind === 'pass' ? ' pass' : '') + (isCx ? ' counterexample-row' : '') });
      row.appendChild(makeAvatar(profile, comps, 'avatar-md'));
      var main = el('div', { className: 'activity-main' });
      if (item.kind !== 'pass') {
        var peerActor = !profile.is_human && !!(profile.is_local_companion || profile.is_remote_peer || profile.is_ai);
        var name = profile.unverified_label || (profile.is_human ? (profile.display_name || (zh ? '你' : 'You')) : (profile.display_name || profile.agent_name || naturalMemberName(snap, item.member_id)));
        var sub = profile.is_human ? (zh ? '责任人' : 'Owner') : (profile.description || profile.agent_name || '');
        var actDev = null;
        if (!profile.is_human) {
          var devLabel = profile.locality === 'local' || profile.is_local_companion ? (T.deviceLocal || (zh ? '本机' : 'This device')) : (profile.device_label || companionDeviceName(profile) || null);
          if (devLabel) actDev = devLabel + (profile.platform ? (' · ' + profile.platform) : '');
        }
        main.appendChild(el('div', { className: 'activity-head' }, [
          peerActor ? el('span', { className: 'ai-badge', text: 'AI' }) : null,
          el('span', { className: 'activity-name', text: name }),
          el('span', { className: 'activity-user', text: sub ? ('· ' + sub) : '' }),
          el('span', { className: 'activity-role', text: item.provenance_unverified ? (zh ? '来源待核实' : 'Unverified source') : (peerActor ? (T.rolePeer || (zh ? '对等伙伴' : 'Peer')) : roleLabel(profile.role)) }),
          actDev ? el('span', { className: 'activity-device', text: actDev }) : null,
          el('span', { className: 'activity-time', text: formatTime(item.ts) })
        ]));
      } else {
        main.appendChild(el('div', { className: 'activity-head' }, [el('span', { className: 'activity-time', text: formatTime(item.ts) })]));
      }
      if (item.kind === 'start') {
        main.appendChild(el('div', { className: 'activity-kind', text: T.startKind || (zh ? '发起协作' : 'Started') }));
        var startText = el('div', { className: 'activity-content md-content' });
        mdRender(startText, fmt('startMessage', { topic: item.topic || '' }));
        main.appendChild(startText);
      } else if (item.kind === 'critique' || item.kind === 'synthesis') {
        if (item.kind === 'synthesis') main.appendChild(el('div', { className: 'activity-kind', text: T.synthesisKind || (zh ? '收敛方案' : 'Synthesis') }));
        if (item.counterexample) {
          var cxVal = typeof item.counterexample === 'string' ? item.counterexample : (item.counterexample.text || item.counterexample.summary || '');
          main.appendChild(el('div', { className: 'activity-counterexample' }, [el('span', { className: 'counterexample-bar' }), el('div', {}, [el('strong', { text: zh ? '反例修正：' : 'Counterexample: ' }), el('span', { text: cxVal })])]));
        }
        if (item.text) {
          var content = el('div', { className: 'activity-content md-content' });
          mdRender(content, item.text);
          var lineCount = String(item.text).split('\n').length;
          if (lineCount > 6) {
            content.classList.add('clamped-lines');
            var more = el('button', { type: 'button', className: 'text-btn activity-more', text: zh ? '展开全部' : 'Show all', onClick: function () {
              var clamped = content.classList.toggle('clamped-lines');
              more.textContent = clamped ? (zh ? '展开全部' : 'Show all') : (zh ? '收起' : 'Collapse');
            } });
            main.appendChild(content); main.appendChild(more);
          } else main.appendChild(content);
        }
        if (item.counterexample) {
          var evWrap = el('div', { className: 'activity-cx-evidence hidden' });
          var cxRef = typeof item.counterexample === 'object' ? item.counterexample : { text: item.counterexample };
          evWrap.appendChild(el('div', { text: (zh ? '来源：' : 'Source: ') + naturalMemberName(snap, (cxRef && cxRef.by) || item.member_id) }));
          if (cxRef.ref) evWrap.appendChild(el('div', { text: plainText(cxRef.ref) }));
          (item.claims || []).forEach(function (c) { evWrap.appendChild(el('div', { text: c.text || '' })); });
          var cxToggle = el('button', { type: 'button', className: 'text-btn', text: zh ? '展开复现依据' : 'Show evidence', onClick: function () { evWrap.classList.toggle('hidden'); } });
          main.appendChild(cxToggle); main.appendChild(evWrap);
        }
        if (item.claims && item.claims.length) {
          var list = el('div', { className: 'evidence-list' });
          item.claims.forEach(function (c) {
            list.appendChild(el('div', { className: 'evidence-line' }, [
              el('span', { className: 'evidence-level', text: claimLevelLabel(c.level) }),
              el('span', { className: 'evidence-text', text: c.text || '' })
            ]));
          });
          main.appendChild(makeCollapse(T.verificationBasis || (zh ? '查看验证依据' : 'View evidence'), list, false));
        }
      } else if (item.kind === 'artifact') {
        if (item.summary) main.appendChild(el('div', { className: 'activity-content subtle', text: item.summary }));
        var artBody = el('div', { className: 'artifact-preview md-content' });
        mdRender(artBody, item.content_preview || '', item.artifact_kind === 'diff' ? 'diff' : 'markdown');
        main.appendChild(makeCollapse((T.viewArtifact || (zh ? '查看产物' : 'View artifact')) + ' · ' + (item.title || '') + (item.version ? ' v' + item.version : '') + ' · ' + humanSize(item.size_bytes), artBody, false));
      } else if (item.kind === 'pass') {
        main.appendChild(el('div', { className: 'activity-content', text: T.passKind || (zh ? '无新增信息' : 'No new info') }));
      } else if (item.kind === 'need_human') {
        main.appendChild(el('div', { className: 'activity-kind', text: T.needDecisionKind || (zh ? '等待拍板' : 'Needs decision') }));
        main.appendChild(el('div', { className: 'activity-content', text: item.question || '' }));
        if (item.resolved) main.appendChild(el('div', { className: 'need-row-line', text: (T.decisionKind || (zh ? '已决定' : 'Decision')) + '：' + item.resolution }));
      } else if (item.kind === 'human_decision') {
        main.appendChild(el('div', { className: 'activity-kind', text: T.decisionKind || (zh ? '人类拍板' : 'Decision') }));
        main.appendChild(el('div', { className: 'activity-content', text: item.resolution || '' }));
      } else if (item.kind === 'human_constraint') {
        main.appendChild(el('div', { className: 'activity-kind', text: T.constraintKind || (zh ? '补充要求' : 'Constraint') }));
        main.appendChild(el('div', { className: 'activity-content', text: item.constraint || '' }));
      } else if (item.kind === 'ask_peer') {
        main.appendChild(el('div', { className: 'activity-kind', text: (T.askPeerKind || (zh ? '求助伙伴' : 'Asked peer')) }));
        main.appendChild(el('div', { className: 'activity-content', text: item.question || '' }));
      } else if (item.kind === 'draft_report') {
        main.appendChild(el('div', { className: 'activity-content subtle', text: item.summary || T.resolvedMessage || '' }));
      } else if (item.kind === 'quest_abort') {
        main.appendChild(el('div', { className: 'activity-content subtle', text: T.abortedMessage || '' }));
      } else {
        var fallback = el('div', { className: 'activity-content md-content' });
        mdRender(fallback, item.text || item.title || '');
        main.appendChild(fallback);
      }
      appendActivityTech(main, item);
      row.appendChild(main);
      feed.appendChild(row);
    });
    if (foldedCount > 0) {
      feed.appendChild(el('button', { className: 'text-btn track-more', text: (zh ? '展开更早的 ' : 'Show earlier ') + foldedCount + (zh ? ' 条动态' : ' updates'), onClick: function () { trackExpanded = true; renderActivity(snap, q); } }));
    } else if (trackExpanded && allItems.length > 5) {
      feed.appendChild(el('button', { className: 'text-btn track-more', text: zh ? '收起轨迹' : 'Collapse trail', onClick: function () { trackExpanded = false; renderActivity(snap, q); } }));
    }
  }


  function artifactKindKey(a) {
    var k = String((a && (a.kind || a.artifact_kind)) || '').toLowerCase();
    var name = String((a && (a.filename || a.name || a.title)) || '').toLowerCase();
    if (/\.(html?|htm)$/.test(name)) return 'html';
    if (/\.(apk|exe|msi|dmg|pkg|deb|rpm|zip|tar|gz|7z)$/.test(name)) return 'package';
    if (k === 'html' || k === 'web' || k === 'webpage' || k === 'site') return 'html';
    if (/apk|exe|binary|package|installer|zip|archive/.test(k)) return 'package';
    if (k === 'code') return 'code';
    if (k === 'diff') return 'diff';
    if (k === 'report' || k === 'doc' || k === 'document') return 'markdown';
    return 'markdown';
  }
  function safePreviewHtml(content) {
    return String(content == null ? '' : content)
      .replace(/<script[\s\S]*?<\/script>/gi, '')
      .replace(/\son[a-z]+\s*=\s*(".*?"|'.*?'|[^\s>]+)/gi, '')
      .replace(/javascript:/gi, '');
  }
  function renderCodeView(container, content, isDiff) {
    var pre = el('pre', { className: 'artifact-code', id: 'artifact-content' });
    var lines = String(content == null ? '' : content).split('\n');
    if (lines.length > 2000) lines = lines.slice(0, 2000);
    lines.forEach(function (line, idx) {
      var cls = 'code-line';
      var shown = line;
      if (/^\s*\+/.test(line) || /^\+/.test(line)) cls += ' diff-add';
      else if (/^\s*-/.test(line) || /^-/.test(line)) cls += ' diff-del';
      else if (/^@@/.test(line)) cls += ' diff-hunk';
      if (isDiff && !/^(\+|-|@@|\s)/.test(shown)) cls += ' diff-ctx';
      pre.appendChild(el('span', { className: cls, 'data-line': String(idx + 1), text: shown + '\n' }));
    });
    container.appendChild(pre);
  }
  function renderPrimaryArtifact(box, snap, q, current, c) {
    clear(box);
    var kindKey = artifactKindKey(current);
    var title = plainText(current.title || (c.artifact && c.artifact.title) || T.artifactKind || '');
    var summary = plainText(current.summary || (c.artifact && c.artifact.summary) || '');
    var content = current.content || (c.artifact && (c.artifact.content_preview || c.artifact.content)) || '';
    var head = el('div', { className: 'artifact-hero-head' });
    head.appendChild(el('strong', { className: 'artifact-hero-title', text: title || (zh ? '当前成果' : 'Current deliverable') }));
    head.appendChild(el('span', { className: 'artifact-kind-pill', text: artifactKindLabel(current.kind || kindKey) }));
    if (summary) head.appendChild(el('p', { className: 'artifact-hero-summary', text: summary }));
    box.appendChild(head);
    var isCode = kindKey === 'code' || kindKey === 'diff';
    if (kindKey === 'html') {
      var wrap = el('div', { className: 'artifact-html-preview' });
      var frame = el('iframe', { className: 'artifact-html-frame', sandbox: '', title: zh ? '网页成果安全预览' : 'Safe HTML preview' });
      frame.setAttribute('sandbox', '');
      wrap.appendChild(frame);
      box.appendChild(wrap);
      setTimeout(function () { try { frame.srcdoc = safePreviewHtml(content); } catch (e) { /* ignore */ } }, 0);
      var openBtn = el('button', { type: 'button', className: 'secondary-btn', text: zh ? '打开网页成果' : 'Open deliverable', onClick: function () {
        try {
          var blob = new Blob([safePreviewHtml(content)], { type: 'text/html;charset=utf-8' });
          var url = URL.createObjectURL(blob);
          window.open(url, '_blank', 'noopener');
          setTimeout(function () { try { URL.revokeObjectURL(url); } catch (e) { /* ignore */ } }, 60000);
        } catch (e) { window.open('data:text/html;charset=utf-8,' + encodeURIComponent(safePreviewHtml(content)), '_blank', 'noopener'); }
      } });
      box.appendChild(el('div', { className: 'artifact-actions' }, [openBtn]));
    } else if (kindKey === 'package') {
      var hash = current.sha256 || current.hash || current.content_hash || current.checksum || (c.artifact && c.artifact.hash) || '—';
      var grid = el('div', { className: 'artifact-package-meta' });
      [
        [zh ? '名称' : 'Name', title || '—'],
        [zh ? '类型' : 'Type', artifactKindLabel(current.kind || kindKey) + (current.filename ? ' · ' + current.filename : '')],
        [zh ? '摘要' : 'Summary', summary || plainText(content).slice(0, 160) || '—'],
        [zh ? '校验值' : 'Checksum', String(hash)]
      ].forEach(function (pair) {
        grid.appendChild(el('div', { className: 'artifact-package-row' }, [el('span', { className: 'artifact-package-key', text: pair[0] }), el('span', { className: 'artifact-package-val', text: pair[1] })]));
      });
      box.appendChild(grid);
      if (content) {
        var pv = el('details', { className: 'artifact-details' });
        pv.appendChild(el('summary', { text: zh ? '查看产物文本内容' : 'View deliverable text' }));
        var pre = el('pre', { className: 'artifact-text', id: 'artifact-content', text: String(content).slice(0, 4000) });
        pv.appendChild(pre);
        box.appendChild(pv);
      }
      var acceptBtn = el('button', { type: 'button', className: 'primary', id: 'artifact-accept-btn', text: zh ? '一键采纳' : 'Accept', onClick: function () {
        var target = $('btn-accept-local'); if (target && !target.disabled) target.click();
        else U.request('quest/acceptConclusion', { quest_id: q.quest_id }).then(refreshSnapshot).catch(showError);
      } });
      var copyHash = el('button', { type: 'button', className: 'secondary-btn', id: 'artifact-copy-checksum-btn', text: zh ? '复制校验值' : 'Copy checksum', onClick: function () { copyTextSafe(String(hash), zh ? '已复制校验值' : 'Checksum copied'); } });
      box.appendChild(el('div', { className: 'artifact-actions' }, [acceptBtn, copyHash]));
    } else if (isCode) {
      renderCodeView(box, content, kindKey === 'diff');
      box.appendChild(el('div', { className: 'artifact-actions' }, [
        el('button', { type: 'button', className: 'secondary-btn', text: zh ? '复制代码 / 差异' : 'Copy code / diff', onClick: function () { copyTextSafe(String(content), zh ? '已复制代码 / 差异' : 'Copied'); } })
      ]));
    } else {
      var body = el('div', { className: 'artifact-markdown md-content', id: 'artifact-content' });
      mdRender(body, content, 'markdown');
      box.appendChild(body);
    }
    var tech = el('details', { className: 'tech-details artifact-tech' });
    tech.appendChild(el('summary', { text: zh ? '技术详情（校验/排错/复制）' : 'Technical details' }));
    var meta = {
      artifact_id: current.artifact_id || null,
      kind: current.kind || kindKey,
      version: current.version || 1,
      sha256: current.sha256 || current.hash || current.content_hash || current.checksum || null,
      author_member: current.author_member || null,
      size_bytes: current.size_bytes || (String(content).length)
    };
    tech.appendChild(el('pre', { className: 'artifact-tech-json', text: JSON.stringify(meta, null, 2) }));
    tech.appendChild(el('button', { type: 'button', className: 'text-btn', text: zh ? '复制技术详情' : 'Copy technical details', onClick: function () { copyTextSafe(JSON.stringify(meta, null, 2), zh ? '已复制技术详情' : 'Copied'); } }));
    box.appendChild(tech);
  }
  function humanOutcomeSummary(snap, q, current) {
    var c = q.conclusion || {};
    var topic = plainText(q.topic || c.summary || '').slice(0, 48);
    var author = '';
    if (current) {
      author = (current.author_profile && (current.author_profile.display_name || current.author_profile.name)) || naturalMemberName(snap, current.author_member || '');
      if (!author || author === (zh ? '伙伴' : 'Partner')) author = '';
    }
    if (!author && c.counterexample && c.counterexample.by) author = naturalMemberName(snap, c.counterexample.by);
    var outcome = '';
    if (current) outcome = plainText(current.title || '').slice(0, 40);
    if (!outcome && q.phase === 'resolved') outcome = plainText(c.summary || '').slice(0, 56);
    if (!outcome) outcome = plainText(c.summary || q.topic || '').slice(0, 56);
    var nextStep = q.phase === 'resolved'
      ? (q.accepted_at ? (zh ? '已采纳，可查看或取用成果' : 'Accepted; view or take the deliverable') : (zh ? '下一步：查看并采纳成果' : 'Next: review and accept the deliverable'))
      : q.phase === 'awaiting_human'
        ? (zh ? '下一步：等你拍板' : 'Next: awaiting your decision')
        : (zh ? '下一步：继续反例检验与收敛' : 'Next: counterexample checks and convergence');
    var whoPart = author ? (author + (zh ? ' 做成了：' : ' delivered: ')) : (zh ? '当前成果：' : 'Deliverable: ');
    return (zh ? '在做什么：' : 'Doing: ') + topic + ' → ' + whoPart + (outcome || (zh ? '进行中' : 'In progress')) + ' → ' + nextStep;
  }
  function renderCanvas(snap, q) {
    var c = q.conclusion || {};
    setText('canvas-label', zh ? '成果与交付' : 'Deliverables');
    setText('conclusion-status', conclusionStatusText(q));
    var art = artifactForQuest(snap, q, c);
    var current = art.current;
    setText('human-outcome-summary', humanOutcomeSummary(snap, q, current));
    var artBox = $('conclusion-artifact');
    var versionSel = $('artifact-version-select');
    var compareBtn = $('artifact-compare-btn');
    var copyBtn = $('artifact-copy-btn');
    var restoreBtn = $('artifact-restore-btn');
    var diffView = $('artifact-diff-view');
    var badges = $('artifact-meta-badges'); clear(badges);
    var provenance = $('canvas-provenance');
    if (current) {
      artBox.classList.remove('hidden');
      if (versionSel) {
        clear(versionSel);
        var versions = art.arts.length ? art.arts : [current];
        versions.forEach(function (v) {
          var opt = el('option', { value: v.artifact_id, text: 'v' + (v.version || 1) + (v.title ? ' · ' + v.title : '') });
          if (v.artifact_id === current.artifact_id) opt.selected = true;
          versionSel.appendChild(opt);
        });
        versionSel.classList.remove('hidden');
        versionSel.value = current.artifact_id;
      }
      if (compareBtn) compareBtn.classList.toggle('hidden', art.arts.length < 2);
      if (copyBtn) copyBtn.classList.remove('hidden');
      if (restoreBtn) restoreBtn.classList.toggle('hidden', art.arts.length < 2);
      var srcProfile = current.author_profile || profileForMember(snap, current.author_member);
      var authorName = (srcProfile && (srcProfile.display_name || srcProfile.agent_name)) || naturalMemberName(snap, current.author_member);
      badges.appendChild(el('span', { className: 'artifact-badge version', text: 'v' + (current.version || 1) + (current.parent_version ? ' ← v' + current.parent_version : '') }));
      badges.appendChild(el('span', { className: 'artifact-badge trust', text: current.verification_status === 'verified' ? (zh ? '已独立验证' : 'Independently verified') : (zh ? '未核实' : 'Unverified') }));
      if (authorName) badges.appendChild(el('span', { className: 'artifact-badge source', text: (zh ? '来源 ' : 'By ') + authorName }));
      if (current.kind) badges.appendChild(el('span', { className: 'artifact-badge kind', text: artifactKindLabel(current.kind) }));
      var latest = art.arts.length ? art.arts[art.arts.length - 1] : current;
      if (artifactSelection.userPicked && latest && latest.artifact_id !== current.artifact_id) {
        badges.appendChild(el('span', { className: 'artifact-badge new-version', text: (zh ? '有新版本 v' : 'New version v') + (latest.version || 1), onClick: function () {
          artifactSelection = { familyId: latest.family_id || null, artifactId: latest.artifact_id, userPicked: false, compare: false };
          renderCanvas(snap, q);
        } }));
      }
      renderPrimaryArtifact(artBox, snap, q, current, c);
      if (diffView) {
        if (artifactSelection.compare && art.arts.length >= 2) {
          var idx = art.arts.findIndex(function (v) { return v.artifact_id === current.artifact_id; });
          var prev = idx > 0 ? art.arts[idx - 1] : art.arts[0];
          var diffText = lineDiff(prev.content || '', current.content || '');
          diffView.classList.remove('hidden');
          clear(diffView);
          diffView.appendChild(el('div', { className: 'field-hint', text: 'v' + (prev.version || 1) + ' → v' + (current.version || 1) }));
          var diffBody = el('div', { className: 'md-content' });
          mdRender(diffBody, diffText, 'diff');
          diffView.appendChild(diffBody);
        } else { diffView.classList.add('hidden'); clear(diffView); }
      }
      if (provenance) provenance.textContent = (current.family_id ? (zh ? '可比较版本' : 'Comparable versions') : '');
    } else {
      artBox.classList.add('hidden');
      if (versionSel) { versionSel.classList.add('hidden'); clear(versionSel); }
      if (compareBtn) compareBtn.classList.add('hidden');
      if (copyBtn) copyBtn.classList.add('hidden');
      if (restoreBtn) restoreBtn.classList.add('hidden');
      if (diffView) { diffView.classList.add('hidden'); clear(diffView); }
      if (provenance) provenance.textContent = '';
      badges.appendChild(el('span', { className: 'artifact-badge version', text: zh ? '进行中草稿' : 'Draft in progress' }));
    }
    mdRender($('conclusion-summary'), c.summary || q.topic || '');
    var defRow = $('conclusion-default-row');
    if (c.default_assumption) { defRow.classList.remove('hidden'); setText('default-label', T.defaultAssumption || (zh ? '默认采用' : 'Default')); setText('conclusion-default', c.default_assumption); }
    else defRow.classList.add('hidden');
    var altRow = $('conclusion-alternatives-row');
    var altList = $('conclusion-alternatives'); clear(altList);
    if (c.alternatives && c.alternatives.length) {
      altRow.classList.remove('hidden');
      setText('alternatives-label', T.alternatives || (zh ? '备选说明' : 'Alternatives'));
      c.alternatives.forEach(function (a) { altList.appendChild(el('li', { text: a })); });
    } else altRow.classList.add('hidden');
    var decisionBar = $('decision-bar');
    var openNeeds = (q.needs_human || []).filter(function (n) { return !n.resolved; });
    if (q.phase === 'awaiting_human' && openNeeds.length) {
      var need = openNeeds[0];
      decisionBar.classList.remove('hidden');
      setText('decision-question', need.question || T.needYourDecision || '');
      var opts = $('decision-options'); clear(opts);
      var choices = (need.options && need.options.length) ? need.options : [T.chooseDefault || (zh ? '按默认假设继续' : 'Continue with default')];
      choices.forEach(function (choice, idx) {
        var label = typeof choice === 'string' ? choice : (choice && (choice.label || choice.text || choice.title)) || String(choice);
        opts.appendChild(el('button', { className: 'decision-option-card' + (idx === 0 ? ' primary' : ''), text: label, onClick: function () {
          U.request('quest/decision', { quest_id: q.quest_id, target: need.id, resolution: label }).then(refreshSnapshot).catch(showError);
        } }));
      });
    } else decisionBar.classList.add('hidden');
    var actions = $('conclusion-actions');
    if (q.phase === 'resolved') {
      actions.classList.remove('hidden');
      var accept = $('btn-accept-local');
      var save = $('btn-save-experience');
      accept.disabled = !!q.accepted_at;
      accept.textContent = q.accepted_at ? (T.accepted || (zh ? '已采纳' : 'Accepted')) : (T.acceptLocal || (zh ? '采纳到本地' : 'Accept locally'));
      save.disabled = !!q.remembered_card_id;
      save.textContent = q.remembered_card_id ? (T.savedExperience || (zh ? '已保存' : 'Saved')) : (T.saveExperience || (zh ? '存入团队经验' : 'Save experience'));
      setText('conclusion-action-status', q.accepted_at ? (T.accepted || '') : (q.remembered_card_id ? (T.savedExperience || '') : ''));
    } else actions.classList.add('hidden');
  }


  function isInActiveGuild(snap, c) {
    var activeId = snap.active_guild_id || (snap.guild && snap.guild.id);
    return localCompanions(snap).some(function (lc) { return lc.id === c.id && lc.status !== 'paused' || (lc.id === c.id); })
      && (passportEntries(snap).some(function (e) { return e.companion_id === c.id && e.allowed && (e.guild_ids || []).indexOf(activeId) >= 0; }) || localCompanions(snap).some(function (lc) { return lc.id === c.id; }));
  }
  function renderAnomalyBar(snap) {
    var bar = $('anomaly-bar');
    if (!bar) return;
    var aw = snap.auto_wake || {};
    var conn = snap.connection || {};
    var alerts = conn.alerts || {};
    var needsPerm = !!aw.needs_permission_confirm || !!(state.targets && state.targets.needs_permission_confirm);
    var errCode = aw.last_error_code || aw.probe_error_code || (state.targets && state.targets.lastErrorCode) || null;
    var pending = Array.isArray(aw.pending) ? aw.pending.length : 0;
    var syncBad = !!(alerts.frozen || (alerts.equivocation && alerts.equivocation.length) || (alerts.withhold_suspect && alerts.withhold_suspect.length) || (alerts.gap_detected && alerts.gap_detected.length) || (alerts.validation_errors && alerts.validation_errors.length));
    var netBad = conn.state === 'reconnecting' || (conn.state === 'disconnected' && !!conn.relay_origin);
    var show = needsPerm || !!errCode || pending > 0 || syncBad || netBad;
    if (!show) { bar.classList.add('hidden'); anomalyAction = null; return; }
    bar.classList.remove('hidden', 'warn', 'err');
    if (needsPerm || errCode || syncBad) bar.classList.add('err'); else bar.classList.add('warn');
    var msg = '';
    if (needsPerm) { msg = zh ? '自动响应权限不足，需要重新确认后伙伴才能继续被唤醒。' : 'Auto-response permission is missing; re-confirm so partners can be woken.'; anomalyAction = 'probe'; }
    else if (errCode) { msg = (zh ? '最近一次唤醒未送达 · ' : 'Last wake was not delivered · ') + errCode + (pending ? (zh ? ' · 已进入待确认队列' : ' · queued for review') : ''); anomalyAction = 'gate'; }
    else if (netBad) { msg = conn.state === 'reconnecting' ? (zh ? '连接中断，正在自动重试。' : 'Connection interrupted; retrying automatically.') : (zh ? '外部联机已断开。' : 'External relay disconnected.'); anomalyAction = 'connection'; }
    else if (syncBad) { msg = zh ? '同步出现异常，请查看连接详情。' : 'Sync anomaly detected; open connection details.'; anomalyAction = 'connection'; }
    else if (pending > 0) { msg = zh ? '有唤醒请求待确认，可在待确认修改中处理。' : 'Wake requests await confirmation in pending changes.'; anomalyAction = 'gate'; }
    setText('anomaly-text', msg);
    var btn = $('anomaly-action');
    if (btn) btn.textContent = anomalyAction === 'probe' ? (zh ? '重新检测权限' : 'Re-check permission') : (anomalyAction === 'gate' ? (zh ? '去处理' : 'Review') : (zh ? '查看详情' : 'Details'));
  }

  function renderPendingApprovals(snap) {
    var bar = $('pending-approvals-bar');
    if (!bar) return;
    var list = (snap && Array.isArray(snap.pending_approvals)) ? snap.pending_approvals : [];
    clear(bar);
    if (!list.length) { bar.classList.add('hidden'); return; }
    bar.classList.remove('hidden');
    bar.appendChild(el('strong', { className: 'pending-approvals-title', text: (T.pendingApprovalsTitle || (zh ? '待审批' : 'Pending approval')) + ' (' + list.length + ')' }));
    list.forEach(function (item) {
      var row = el('div', { className: 'pending-approval-item', 'data-approval-id': item.id || '' });
      row.appendChild(el('span', { className: 'pending-approval-text', text: (item.summary || item.kind || '') + (item.error_code ? ' · ' + item.error_code : '') }));
      var approveBtn = el('button', {
        type: 'button', className: 'primary-btn', text: T.pendingApprovalApprove || (zh ? '批准' : 'Approve'),
        onClick: function () {
          U.request('confirmApprovals/approve', { id: item.id }).then(function (res) {
            if (!res || res.ok === false) { showError(new Error((res && res.message) || (res && res.errorCode) || T.actionFailed || '')); return; }
            if (U.showToast) U.showToast(T.pendingApprovalApproved || T.saved || '');
            refreshSnapshot();
          }).catch(showError);
        }
      });
      var rejectBtn = el('button', {
        type: 'button', text: T.pendingApprovalReject || (zh ? '拒绝' : 'Reject'),
        onClick: function () {
          U.request('confirmApprovals/reject', { id: item.id }).then(function (res) {
            if (!res || res.ok === false) { showError(new Error((res && res.message) || (res && res.errorCode) || T.actionFailed || '')); return; }
            if (U.showToast) U.showToast(T.pendingApprovalRejected || T.saved || '');
            refreshSnapshot();
          }).catch(showError);
        }
      });
      row.appendChild(approveBtn);
      row.appendChild(rejectBtn);
      bar.appendChild(row);
    });
  }

  function renderConnectionDetails(snap) {
    var body = $('connection-detail-body'); if (!body) return;
    clear(body);
    var conn = snap.connection || {};
    var aw = snap.auto_wake || {};
    var st = conn.state || 'local';
    var labels = { local: zh ? '本机模式' : 'Local mode', connected: zh ? '已联机' : 'Connected', reconnecting: zh ? '重连中' : 'Reconnecting', disconnected: zh ? '未连接' : 'Disconnected' };
    var activeMeta = (snap.guilds || []).find(function (g) { return g.id === (snap.active_guild_id || (snap.guild && snap.guild.id)); }) || {};
    var lt = snap.link_trust || {};
    var ltSettings = snap.settings || {};
    var ltMode = lt.mode || ltSettings.linkTrustMode || 'confirm_each';
    var ltModeText = ltMode === 'trusted_hosts' ? (zh ? '受信任房主免确认' : 'Trusted hosts') : (ltMode === 'autonomous' ? (zh ? '无人值守全权托管' : 'Autonomous') : (zh ? '每次确认' : 'Confirm each time'));
    var ltTrusted = Array.isArray(lt.trusted_host_fingerprints) ? lt.trusted_host_fingerprints : (Array.isArray(ltSettings.trustedHostFingerprints) ? ltSettings.trustedHostFingerprints : []);
    var ltAudit = Array.isArray(lt.recent_audit) ? lt.recent_audit.slice(-3).reverse() : [];
    var ltAuditText = ltAudit.length ? ltAudit.map(function (r) { return (r.action === 'host' ? (zh ? '开房' : 'Host') : (zh ? '入网' : 'Join')) + ':' + (r.guild_name || r.guild_id || '') + '[' + r.approval + ']'; }).join(' | ') : (zh ? '暂无' : 'None');
    var rows = [
      [zh ? '连接状态' : 'Connection', labels[st] || st],
      [zh ? '当前公会' : 'Guild', ((snap.guild && snap.guild.name) || '') + (activeMeta.archived ? (zh ? '（已归档 · 休眠只读）' : ' (archived, read-only)') : '')],
      [zh ? '联机授权模式' : 'Link trust mode', ltModeText + (ltTrusted.length ? (' · ' + ltTrusted.length + (zh ? ' 个受信任房主' : ' trusted hosts')) : '')],
      [zh ? '最近自主联机' : 'Recent autonomous links', ltAuditText],
      [zh ? '在线伙伴' : 'Online peers', String(peerCount(snap))],
      [zh ? '中继地址' : 'Relay', conn.relay_origin || (zh ? '未配置（本机使用）' : 'Not configured (local)')],
      [zh ? '自动响应' : 'Auto response', aw.ready ? (zh ? '可用' : 'Ready') : (aw.needs_permission_confirm ? (zh ? '需重新确认权限' : 'Permission re-confirm needed') : (zh ? '受限' : 'Limited'))],
      [zh ? '最近投递通道' : 'Last channel', aw.last_channel || (zh ? '尚未投递' : 'None yet')],
      [zh ? '最近错误' : 'Last error', aw.last_error_code || aw.probe_error_code || (zh ? '无' : 'None')],
      [zh ? '待确认唤醒' : 'Pending wakes', String(aw.pending_count || 0)],
      [zh ? '最近重试' : 'Last retry', conn.last_reconnect_error || (zh ? '无' : 'None')],
      [zh ? '同步告警' : 'Sync alerts', ((conn.alerts && conn.alerts.validation_errors) || []).length ? String(conn.alerts.validation_errors.length) + (zh ? ' 条' : ' items') : (zh ? '无' : 'None')]
    ];
    rows.forEach(function (r) {
      body.appendChild(el('div', { className: 'connection-detail-row' }, [el('span', { className: 'connection-detail-key', text: r[0] }), el('span', { className: 'connection-detail-val', text: r[1] })]));
    });
  }


  function renderOutboundQuick(snap) {
    var list = $('outbound-quick-list'); if (!list) return;
    clear(list);
    var outCount = localCompanions(snap).filter(function (c) { return c.status !== 'paused' && c.wrong_device !== true && c.device_unverified !== true; }).length;
    setText('outbound-quick-count', fmt('passportOutboundCount', { n: outCount }));
    var hostName = hostDeviceName();
    setText('outbound-quick-title', hostName ? fmt('localPartnersWithDevice', { device: hostName }) : (T.passportQuickTitle || ''));
    var stepPassport = $('empty-step-passport'); if (stepPassport) stepPassport.classList.toggle('done', outCount > 0);
    var stepGuild = $('empty-step-guild'); if (stepGuild) stepGuild.classList.toggle('done', (snap.guilds || []).length > 0);
    var groups = splitCompanions(snap);
    var choices = groups.all;
    if (!groups.all.length) {
      list.appendChild(el('div', { className: 'field-hint', text: T.passportNoCompanions || '' }));
      return;
    }
    var activeId = snap.active_guild_id || (snap.guild && snap.guild.id);
    groups.local.forEach(function (c) {
      if (c.source === 'custom' && !localCompanions(snap).some(function (lc) { return lc.id === c.id; })) return;
      var selected = localCompanions(snap).some(function (lc) { return lc.id === c.id && lc.wrong_device !== true && lc.device_unverified !== true; });
      var row = el('div', { className: 'outbound-quick-row', 'data-companion-id': c.id });
      row.appendChild(makeAvatar(c, choices, ''));
      row.appendChild(el('div', { className: 'quick-text' }, [
        el('strong', { text: c.name || '' }),
        el('span', { text: c.description || compStatusText(c) })
      ]));
      row.appendChild(el('button', {
        type: 'button', className: 'partner-toggle' + (selected ? ' on' : ''),
        'aria-pressed': selected ? 'true' : 'false', 'aria-label': selected ? (T.removePartner || '') : (T.passportAllow || ''),
        title: selected ? (T.removePartner || '') : (T.passportAllow || ''),
        onClick: function (ev) {
          if (ev && ev.stopPropagation) ev.stopPropagation();
          togglePassportForGuild(c, activeId, !selected);
        }
      }));
      list.appendChild(row);
    });
    buildRemoteDeviceSection(groups, { onRemoveWrong: removeWrongDeviceCompanion }).forEach(function (node) { list.appendChild(node); });
  }


  function renderMain(snap) {
    var guilds = snap.guilds || [];
    var q = selectedQuest(snap);
    if (q) selectedQuestId = q.quest_id;
    var welcome = $('welcome-empty');
    var emptyQuest = $('empty-quest');
    var workspace = $('quest-workspace');
    var hint = $('memory-auto-hint');
    if (!guilds.length) {
      welcome.classList.remove('hidden'); emptyQuest.classList.add('hidden'); workspace.classList.add('hidden');
      if (hint) hint.classList.add('hidden');
      return;
    }
    welcome.classList.add('hidden');
    if (!q) {
      emptyQuest.classList.remove('hidden'); workspace.classList.add('hidden');
      if (hint) hint.classList.add('hidden');
      renderOutboundQuick(snap);
      return;
    }
    emptyQuest.classList.add('hidden'); workspace.classList.remove('hidden');
    renderTaskHeader(snap, q);
    renderCanvas(snap, q);
    renderActivity(snap, q);
    var mem = snap.memories || {};
    var count = 0;
    if (Array.isArray(mem.pipeline_runs)) mem.pipeline_runs.forEach(function (p) { count += (p.captured_ids || []).length; });
    if (!count && typeof mem.auto_captured_count === 'number') count = mem.auto_captured_count;
    var autoHint = $('memory-auto-hint');
    if (autoHint) {
      if (count > 0) {
        autoHint.classList.remove('hidden');
        setText('memory-auto-hint-btn', (zh ? '已自动记录 ' : 'Auto-recorded ') + count + (zh ? ' 条团队经验 · 查看' : ' team lessons · View'));
      } else autoHint.classList.add('hidden');
    }
  }


  function naturalMemberName(snap, memberId) {
    if (!memberId) return zh ? '本机署名' : 'Local attribution';
    var p = (snap.profiles && snap.profiles[memberId]) || null;
    if (!p && snap.guild && Array.isArray(snap.guild.members)) {
      var m = snap.guild.members.find(function (x) { return x.member_id === memberId; });
      if (m && m.profile) p = m.profile;
    }
    if (!p && snap.guild && Array.isArray(snap.guild.local_companions)) {
      var lc = snap.guild.local_companions.find(function (c) { return c.member_id === memberId; });
      if (lc) p = { display_name: lc.name };
    }
    if (p) return p.display_name || p.agent_name || (zh ? '伙伴' : 'Partner');
    return memberId === (snap.identity && snap.identity.member_id) ? (zh ? '本机署名' : 'Local attribution') : (zh ? '伙伴' : 'Partner');
  }
  function prettyKey(key) {
    var s = String(key || '');
    s = s.replace(/^(topic|quest|memory)[:_]/i, '');
    return plainText(s) || (zh ? '未命名主题' : 'Untitled topic');
  }
  function triggerLabel(t) {
    var k = String(t || 'auto');
    if (k === 'quest_resolved') return zh ? '协作收敛' : 'Resolved quest';
    if (k === 'counterexample') return zh ? '反例修正' : 'Counterexample fix';
    if (k === 'conflict_resolved') return zh ? '冲突解决' : 'Conflict resolved';
    return zh ? '自动沉淀' : 'Auto capture';
  }
  function pipelineStatusLabel(s) {
    if (s === 'completed') return zh ? '已完成' : 'Completed';
    if (s === 'rolled_back') return zh ? '已撤销' : 'Rolled back';
    if (s === 'pending_confirmation') return zh ? '待确认' : 'Pending confirmation';
    if (s === 'rejected') return zh ? '已忽略' : 'Dismissed';
    return zh ? '处理中' : 'Processing';
  }
  function memorySingleBadge(c) {
    if (c.status === 'tombstone') return { cls: 'danger', text: T.memoryStatusTombstone || (zh ? '已逻辑删除' : 'Deleted marker') };
    if (c.status === 'quarantined' || c.quarantine_reason) return { cls: 'danger', text: T.memoryQuarantinedInjection || (zh ? '隔离：疑似指令注入' : 'Quarantined: suspected injection') };
    if (c.status === 'disputed' || c.status === 'conflict') return { cls: 'trust-disputed', text: T.memoryTrustDisputed || (zh ? '有争议' : 'Disputed') };
    if (c.status === 'verified' && c.verification_level === 'verified' || c.trust === 'independently_verified') return { cls: 'trust-independently_verified', text: T.memoryTrustVerified || (zh ? '已独立验证' : 'Independently verified') };
    if (c.trust === 'unverified' || c.reference_only || c.cross_node) return { cls: 'trust-unverified', text: T.memoryTrustUnverified || (zh ? '仅作参考' : 'Reference only') };
    return { cls: 'trust-team_conclusion', text: T.memoryTrustTeam || (zh ? '团队结论' : 'Team conclusion') };
  }
  function questTopicName(snap, questId) {
    var q = (snap.quests || []).find(function (x) { return x.quest_id === questId; });
    return q ? plainText(q.topic || questId).slice(0, 24) : (zh ? '当前协作' : 'Current quest');
  }
  function renderMemory(snap) {
    var mem = snap.memories || {};
    var l0 = mem.l0 || { entries: [] };
    var l0root = $('l0-index'); clear(l0root);
    setText('l0-meta', l0.entries ? ((zh ? '精简索引 · ' : 'Concise index · ') + l0.entries.length + ' / ' + ((mem.l0_limits && mem.l0_limits.max_lines) || 200)) : (zh ? '精简索引 · 自动保持最新' : 'Concise index'));
    if (!l0.entries || !l0.entries.length) l0root.appendChild(el('div', { className: 'l0-entry' }, [el('span', { text: zh ? '暂无高优索引条目；独立复核或复跑后会进入这里' : 'No high-trust index entries yet' })]));
    else l0.entries.forEach(function (e) {
      l0root.appendChild(el('div', { className: 'l0-entry' }, [el('strong', { text: prettyKey(e.subject_key) }), el('span', { text: e.summary })]));
    });
    // Pipelines & auto-capture audit with batch rollback.
    var pipeRoot = $('memory-pipelines'); clear(pipeRoot);
    var pipes = mem.pipeline_runs || [];
    setText('memory-pipelines-count', String(pipes.length));
    if (!pipes.length) pipeRoot.appendChild(el('div', { className: 'field-hint', text: zh ? '协作完成后会自动生成沉淀批次。' : 'Auto-capture batches appear when collaborations resolve.' }));
    pipes.slice(0, 12).forEach(function (pr) {
      var row = el('div', { className: 'memory-pipeline-row' });
      row.appendChild(el('div', { className: 'memory-pipeline-main' }, [
        el('strong', { text: triggerLabel(pr.trigger) }),
        el('span', { className: 'field-hint', text: formatTime(pr.created_at) + ' · ' + questTopicName(snap, pr.quest_id) + ' · ' + pipelineStatusLabel(pr.status) + ' · ' + (pr.captured_ids || []).length + (zh ? ' 条' : ' entries') })
      ]));
      if ((pr.captured_ids || []).length && pr.status !== 'rolled_back') {
        row.appendChild(el('button', { className: 'text-btn', text: zh ? '撤销本批' : 'Rollback batch', onClick: function () {
          U.request('memory/rollback', { pipeline_run_id: pr.run_id }).then(refreshSnapshot).catch(showError);
        } }));
      } else if (pr.status === 'rolled_back') row.appendChild(el('span', { className: 'badge', text: zh ? '已撤销' : 'Rolled back' }));
      pipeRoot.appendChild(row);
    });
    // Pending candidates (only when confirm-before-save is on)
    var candRoot = $('memory-candidates'); clear(candRoot);
    var cands = (mem.candidates || []).filter(function (c) { return c.status === 'pending'; });
    setText('memory-candidates-count', String(cands.length));
    if (!cands.length) candRoot.classList.add('hidden'); else {
      candRoot.classList.remove('hidden');
      cands.forEach(function (ca) {
        var row = el('div', { className: 'memory-candidate-row' });
        row.appendChild(el('div', { className: 'memory-candidate-main' }, [
          el('strong', { text: triggerLabel(ca.trigger) }),
          el('span', { className: 'field-hint', text: (ca.candidates || []).map(function (c) { return prettyKey(c.subject_key); }).join(' · ') })
        ]));
        row.appendChild(el('button', { className: 'primary', text: T.memoryConfirmSave || (zh ? '确认入库' : 'Confirm save'), onClick: function () {
          U.request('memory/candidateConfirm', { run_id: ca.run_id }).then(refreshSnapshot).catch(showError);
        } }));
        row.appendChild(el('button', { className: 'text-btn', text: T.memoryIgnore || (zh ? '忽略' : 'Ignore'), onClick: function () {
          U.request('memory/candidateReject', { run_id: ca.run_id }).then(refreshSnapshot).catch(showError);
        } }));
        candRoot.appendChild(row);
      });
    }
    // Conflict comparison side-by-side.
    var confRoot = $('memory-conflicts'); clear(confRoot);
    var cards = mem.cards || [];
    var groups = mem.conflicts || [];
    setText('memory-conflicts-count', String(groups.length));
    if (!groups.length) confRoot.appendChild(el('div', { className: 'field-hint', text: zh ? '暂无同主题争议。' : 'No conflicting conclusions.' }));
    else groups.slice(0, 6).forEach(function (grp) {
      var group = el('div', { className: 'memory-conflict-group' });
      group.appendChild(el('div', { className: 'memory-conflict-key', text: prettyKey(grp.normalized_key) }));
      var pair = el('div', { className: 'memory-conflict-pair' });
      grp.card_ids.forEach(function (id) {
        var c = cards.find(function (x) { return x.id === id; }); if (!c) return;
        var cxText = el('div', { className: 'md-content' });
        mdRender(cxText, c.text || '');
        pair.appendChild(el('div', { className: 'memory-conflict-side' }, [
          el('div', { className: 'memory-conflict-trust', text: T.memoryTrustDisputed || (zh ? '有争议' : 'Disputed') }),
          cxText,
          el('div', { className: 'field-hint', text: (c.applies_when || '') + ' · ' + (zh ? '作者 ' : 'By ') + naturalMemberName(snap, c.author_member) })
        ]));
      });
      group.appendChild(pair);
      confRoot.appendChild(group);
    });
    // Governance filtered cards.
    var root = $('memory-cards'); clear(root);
    var q = String(memorySearch || '').trim().toLowerCase();
    var filtered = cards.filter(function (c) {
      if (memoryFilter.status && c.status !== memoryFilter.status) return false;
      if (memoryFilter.trust && (c.trust || '') !== memoryFilter.trust) return false;
      if (memoryFilter.scope && (c.scope || 'guild') !== memoryFilter.scope) return false;
      if (!memoryFilter.includeQuarantined && (c.status === 'quarantined' || c.quarantine_reason)) return false;
      if (q && !((c.text || '') + ' ' + (c.subject_key || '') + ' ' + (c.author_member || '')).toLowerCase().includes(q)) return false;
      return true;
    });
    if (!filtered.length) { root.appendChild(el('div', { className: 'empty-state' }, [el('h2', { text: T.noMemoryTitle || (zh ? '暂无经验条目' : 'No experience entries') }), el('p', { text: T.noMemoryDesc || '' })])); return; }
    filtered.forEach(function (c) {
      var card = el('div', { className: 'memory-card-item' });
      var badge = memorySingleBadge(c);
      card.appendChild(el('div', { className: 'memory-badges' }, [el('span', { className: 'badge memory-single-badge ' + badge.cls, text: badge.text })]));
      var textNode = el('div', { className: 'memory-text md-content' });
      mdRender(textNode, c.text || '');
      card.appendChild(textNode);
      card.appendChild(el('div', { className: 'kv-line', text: T.appliesWhen + (zh ? '：' : ': ') + (c.applies_when || '') + ' · ' + T.notFor + (zh ? '：' : ': ') + (c.not_for || '') }));
      if (c.revised_from) card.appendChild(el('div', { className: 'kv-line', text: zh ? '已生成新修订版' : 'New revision available' }));
      if (c.supersedes) card.appendChild(el('div', { className: 'kv-line', text: zh ? '替代了旧版内容' : 'Replaces an earlier version' }));
      if (c.status === 'conflict' || c.status === 'disputed') card.appendChild(el('div', { className: 'kv-line', text: T.conflictNote || (zh ? '存在不同结论，双方保留待裁决' : 'Different conclusions preserved side by side') }));
      if (c.status === 'tombstone') card.appendChild(el('div', { className: 'kv-line', text: zh ? '已逻辑删除并同步删除标记（不承诺物理销毁远端副本）' : 'Logically deleted and marker synced' }));
      if (c.quarantine_reason) card.appendChild(el('div', { className: 'kv-line', text: zh ? '检测到疑似指令注入内容，已隔离且不会影响伙伴行为。' : 'Suspected instruction injection quarantined; it cannot affect partner behavior.' }));
      if (c.receipt) card.appendChild(el('div', { className: 'kv-line', text: T.verificationBasis + (zh ? '：' : ': ') + (c.receipt.rerun_command || c.receipt.type || '') }));
      // 4-hop provenance expandable
      if (c.provenance && (Array.isArray(c.provenance.hops) ? c.provenance.hops.length : 0)) {
        var provBox = el('div', { className: 'memory-provenance hidden' });
        c.provenance.hops.slice(0, 8).forEach(function (h) {
          provBox.appendChild(el('div', { text: (h.hop || '') + '. ' + (h.kind || '') + ' · ' + (h.from || '') + ' → ' + (h.to || '') + ' · ' + (h.ref || '') }));
        });
        (c.evidence || []).slice(0, 6).forEach(function (ev) {
          provBox.appendChild(el('div', { className: 'field-hint', text: (zh ? '依据：' : 'Evidence: ') + ev.type + ' · ' + ev.ref + (ev.tool_verified ? (zh ? ' · 工具复核' : ' · tool verified') : '') }));
        });
        var provToggle = el('button', { type: 'button', className: 'text-btn memory-provenance-toggle', text: T.memoryShowProvenance || (zh ? '展开 4 跳来源' : 'Show 4-hop provenance'), onClick: function () { provBox.classList.toggle('hidden'); } });
        card.appendChild(provToggle); card.appendChild(provBox);
      }
      var actions = el('div', { className: 'card-actions memory-light-actions' });
      var isVerified = (c.verification_level === 'verified' || c.trust === 'independently_verified') && c.status === 'verified';
      if (!c.archived && !c.suppressed && c.status !== 'tombstone') {
        if (!isVerified) actions.appendChild(el('button', { className: 'memory-light-action', text: zh ? '标记已验证' : 'Mark verified', onClick: function () {
          U.request('memory/signoff', { card_id: c.id }).then(refreshSnapshot).catch(showError);
        } }));
        actions.appendChild(el('button', { className: 'memory-light-action', text: T.memoryEdit || (zh ? '编辑' : 'Edit'), onClick: function () {
          memoryEditId = c.id;
          $('memory-edit-id').value = c.id;
          $('memory-edit-text').value = c.text || '';
          $('memory-edit-applies').value = c.applies_when || '';
          $('memory-edit-notfor').value = c.not_for || '';
          openModal('modal-memory-edit');
        } }));
        actions.appendChild(el('button', { className: 'memory-light-action', text: T.archive || (zh ? '归档' : 'Archive'), onClick: function () {
          U.request('memory/archive', { card_id: c.id }).then(refreshSnapshot).catch(showError);
        } }));
        actions.appendChild(el('button', { className: 'memory-light-action danger-text', text: T.memoryDelete || (zh ? '删除' : 'Delete'), onClick: function () {
          U.request('memory/delete', { card_id: c.id, reason: 'user_delete' }).then(function () { if (U.showToast) U.showToast(zh ? '已隐藏并同步删除标记（不承诺物理销毁远端副本）' : 'Hidden and deletion marker synced'); return refreshSnapshot(); }).catch(showError);
        } }));
      }
      if (c.archived && !c.suppressed) {
        actions.appendChild(el('button', { className: 'memory-light-action', text: T.memoryRestore || (zh ? '恢复归档' : 'Restore'), onClick: function () {
          U.request('memory/restore', { card_id: c.id }).then(refreshSnapshot).catch(showError);
        } }));
      }
      if (actions.childNodes.length) card.appendChild(actions);
      root.appendChild(card);
    });
  }


  function renderGate(snap) {
    var aw = snap.auto_wake || {};
    var banner = $('gate-wake-banner');
    if (banner) {
      var pending = Array.isArray(aw.pending) ? aw.pending : [];
      var needsPerm = !!aw.needs_permission_confirm;
      var code = aw.last_error_code || aw.probe_error_code || (state.targets && state.targets.lastErrorCode) || null;
      var show = needsPerm || !!code || pending.length > 0 || aw.ready === false;
      if (show) {
        banner.classList.remove('hidden', 'warn', 'err');
        banner.classList.add(needsPerm || code ? 'err' : 'warn');
        var reasonParts = [];
        if (needsPerm) reasonParts.push(T.gateWakePermission || '');
        else if (aw.ready === false && !code) reasonParts.push(T.readyAutowakeOff || '');
        if (code) reasonParts.push(fmt('gateWakeErr', { code: code }));
        if (pending.length) reasonParts.push(fmt('readyAutowakePending', { n: pending.length }));
        setText('gate-wake-reason', reasonParts.join(' · '));
        setText('gate-wake-hint', needsPerm ? (T.gateWakeHint || '') : (aw.permission_hint || ''));
      } else banner.classList.add('hidden');
      var plist = $('gate-pending-list'); clear(plist);
      setText('gate-pending-count', String(pending.length));
      if (!pending.length) plist.appendChild(el('div', { className: 'kv-line', text: T.gatePendingEmpty || '' }));
      pending.forEach(function (item) {
        var row = el('div', { className: 'wake-pending-item' });
        row.appendChild(el('div', { className: 'wake-pending-main' }, [
          el('strong', { text: (item.companion_name || item.companion_id || '') }),
          el('span', { text: fmt('gatePendingReason', { reason: item.reason || item.channel_attempted || '', code: item.error_code || '' }) }),
          el('span', { text: formatTime(item.created_at) })
        ]));
        var actions = el('div', { className: 'wake-pending-actions' });
        actions.appendChild(el('button', { className: 'text-btn primary-text', text: zh ? '重试' : 'Retry', onClick: function () {
          U.request('wake/retryPending', { id: item.id, limit: 1 }).then(function () { return refreshSnapshot(); }).then(function () {
            if (U.showToast) U.showToast(zh ? '已重新投递待续唤醒' : 'Pending wake retried');
          }).catch(showError);
        } }));
        actions.appendChild(el('button', { className: 'text-btn', text: zh ? '忽略' : 'Ignore', onClick: function () {
          U.request('wake/dismissPending', { id: item.id }).then(refreshSnapshot).catch(showError);
        } }));
        row.appendChild(actions);
        plist.appendChild(row);
      });
    }
    var root = $('proposals-list'); clear(root);
    var props = snap.proposals || [];
    if (!props.length) root.appendChild(el('div', { className: 'empty-state', style: 'padding:32px 16px' }, [el('h2', { text: T.noProposals }), el('p', { text: T.proposalsDesc })]));
    props.forEach(function (p) {
      var card = el('div', { className: 'proposal-card' });
      var statusText = p.status === 'pending' ? (zh ? '待确认' : 'Pending') : p.status === 'adopted' ? (zh ? '已采纳' : 'Adopted') : (zh ? '已忽略' : 'Ignored');
      card.appendChild(el('h3', { text: p.title + ' · ' + statusText }));
      var source = p.source ? profileForMember(snap, p.source) : null;
      var dist = p.assertion_distribution || {};
      var v = dist.verified !== undefined ? dist.verified : (dist.VERIFIED || 0);
      var i = dist.inferred !== undefined ? dist.inferred : (dist.INFERRED || 0);
      var s = dist.speculation !== undefined ? dist.speculation : (dist.SPECULATION || 0);
      card.appendChild(el('div', { className: 'kv-line', text: T.sourceLabel + '：' + (source ? (source.agent_name + ' · ' + source.display_name) : '') + ' · ' + T.distributionLabel + '：' + T.levelVerified + ' ' + v + ' / ' + T.levelInferred + ' ' + i + ' / ' + T.levelSpeculation + ' ' + s }));
      card.appendChild(el('pre', { className: 'diff-preview', text: p.diff || '' }));
      if (p.status === 'pending') {
        var cb = el('input', { type: 'checkbox', checked: false });
        var confirmBtn = el('button', { className: 'primary', text: T.adopt, disabled: true, onClick: function () {
          U.request('adopt/confirm', { proposal_id: p.id, checked: cb.checked }).then(refreshSnapshot).catch(showError);
        } });
        cb.addEventListener('change', function () { confirmBtn.disabled = !cb.checked; });
        var rejectBtn = el('button', { text: T.reject, onClick: function () { U.request('adopt/reject', { proposal_id: p.id }).then(refreshSnapshot).catch(showError); } });
        card.appendChild(el('label', { className: 'confirm-line' }, [cb, el('span', { text: T.confirmCheck })]));
        card.appendChild(el('div', { className: 'card-actions' }, [confirmBtn, rejectBtn]));
      }
      root.appendChild(card);
    });
    var aroot = $('artifacts-list'); clear(aroot);
    var arts = snap.artifacts || [];
    if (!arts.length) aroot.appendChild(el('div', { className: 'kv-line', text: T.noProposals }));
    arts.forEach(function (a) {
      var author = profileForMember(snap, a.author_member);
      aroot.appendChild(el('div', { className: 'artifact-row' }, [
        el('strong', { text: a.title || T.artifactKind }),
        el('span', { className: 'kv-line', text: (a.kind || '') + ' · ' + humanSize(a.size_bytes) + ' · ' + ((author && (author.agent_name + ' · ' + author.display_name)) || '') })
      ]));
    });
  }
  function interactionKindLabel(kind) {
    if (kind === 'question') return zh ? '等你回答' : 'Waiting for an answer';
    if (kind === 'permission') return zh ? '等你允许工具' : 'Waiting for tool approval';
    if (kind === 'plan') return zh ? '等你审阅计划' : 'Waiting for plan review';
    return zh ? '等你确认' : 'Waiting for you';
  }
  function openCompanionInteraction(companionId, ref) {
    var payload = { companionId: companionId };
    if (ref) payload.interactionRef = ref;
    return U.request('companions/open', payload).catch(showError);
  }
  function finishInteractionAnswer() {
    if (U.showToast) U.showToast(zh ? '已提交' : 'Submitted');
    U.request('companions/refresh', {}).then(function () { return refreshSnapshot(); }).catch(function () {});
  }
  function renderInteractionForm(detail, acts, companionId, ref, interaction) {
    clear(detail); clear(acts);
    detail.classList.remove('hidden');
    if (!interaction || typeof interaction !== 'object') {
      acts.appendChild(el('button', { className: 'secondary-btn', text: zh ? '去 Cindy 处理' : 'Handle in Cindy', onClick: function () { openCompanionInteraction(companionId, ref); } }));
      return;
    }
    var kind = interaction.kind;
    if (kind === 'question') {
      var questions = Array.isArray(interaction.questions) ? interaction.questions : [];
      var inputs = [];
      questions.slice(0, 4).forEach(function (q) {
        var qBox = el('div', { className: 'interaction-question' });
        if (q.header) qBox.appendChild(el('div', { className: 'interaction-qhead', text: String(q.header) }));
        qBox.appendChild(el('div', { className: 'interaction-qtext', text: String(q.question || '') }));
        var picked = [];
        var optWrap = el('div', { className: 'interaction-options' });
        (Array.isArray(q.options) ? q.options : []).slice(0, 8).forEach(function (o) {
          var btn = el('button', { className: 'chip-btn', text: String(o.label || ''), 'aria-pressed': 'false', title: o.description || '' });
          btn.addEventListener('click', function () {
            if (q.multiSelect) {
              var at = picked.indexOf(o.label);
              if (at >= 0) picked.splice(at, 1); else picked.push(o.label);
              btn.setAttribute('aria-pressed', picked.indexOf(o.label) >= 0 ? 'true' : 'false');
            } else {
              picked = picked.length && picked[0] === o.label ? [] : [o.label];
              Array.prototype.forEach.call(optWrap.children, function (c) { c.setAttribute('aria-pressed', c === btn && picked.length ? 'true' : 'false'); });
            }
          });
          optWrap.appendChild(btn);
        });
        if (optWrap.children.length) qBox.appendChild(optWrap);
        var free = el('textarea', { className: 'interaction-input', rows: '2', placeholder: zh ? '补充回答（可选）' : 'Your answer (optional)' });
        qBox.appendChild(free);
        inputs.push({ picked: function () { return picked.slice(); }, free: free });
        detail.appendChild(qBox);
      });
      acts.appendChild(el('button', { className: 'primary-btn', text: zh ? '提交回答' : 'Send answer', onClick: function () {
        var answers = inputs.map(function (x) { var text = (x.free.value || '').trim(); var one = { choices: x.picked() }; if (text) one.text = text; return one; });
        if (!answers.length || answers.some(function (a) { return !a.choices.length && !a.text; })) {
          if (U.showToast) U.showToast(zh ? '先选择或填写回答' : 'Choose or type an answer first');
          return;
        }
        U.request('companions/answer', { companionId: companionId, interactionRef: ref, answer: { kind: 'question', answers: answers } })
          .then(function () { finishInteractionAnswer(); }).catch(showError);
      } }));
      acts.appendChild(el('button', { className: 'secondary-btn', text: zh ? '去 Cindy 处理' : 'Open in Cindy', onClick: function () { openCompanionInteraction(companionId, ref); } }));
      return;
    }
    if (kind === 'permission' || kind === 'plan') {
      var body = el('pre', { className: 'interaction-preview', text: String(kind === 'plan' ? (interaction.plan || '') : (interaction.preview || '')).slice(0, 1200) });
      detail.appendChild(body);
      // Host contract: allowHere=false or other can only be handled in Cindy itself.
      if (interaction.allowHere !== true) {
        acts.appendChild(el('button', { className: 'primary-btn', text: zh ? '去 Cindy 里允许' : 'Allow in Cindy', onClick: function () { openCompanionInteraction(companionId, ref); } }));
        acts.appendChild(el('button', { className: 'secondary-btn', text: zh ? '拒绝' : 'Deny', onClick: function () {
          U.request('companions/answer', { companionId: companionId, interactionRef: ref, answer: { kind: kind, decision: 'deny' } })
            .then(function () { finishInteractionAnswer(); }).catch(showError);
        } }));
        return;
      }
      var feedback = el('textarea', { className: 'interaction-input', rows: '2', placeholder: zh ? '修改意见（拒绝计划时可选）' : 'Feedback (optional when denying a plan)' });
      if (kind === 'plan') detail.appendChild(feedback);
      // The allow button asks the host to show its own native confirmation; we never draw a second dialog.
      acts.appendChild(el('button', { className: 'primary-btn', text: zh ? '允许' : 'Allow', onClick: function () {
        U.request('companions/answer', { companionId: companionId, interactionRef: ref, answer: { kind: kind, decision: 'allow' } })
          .then(function (res) {
            if (res && res.answered) finishInteractionAnswer();
            else if (U.showToast) U.showToast(zh ? '已取消，未允许' : 'Cancelled; nothing allowed');
          }).catch(showError);
      } }));
      acts.appendChild(el('button', { className: 'secondary-btn', text: zh ? '拒绝' : 'Deny', onClick: function () {
        var ans = { kind: kind, decision: 'deny' };
        var fb = (feedback.value || '').trim();
        if (fb) ans.feedback = fb;
        U.request('companions/answer', { companionId: companionId, interactionRef: ref, answer: ans })
          .then(function () { finishInteractionAnswer(); }).catch(showError);
      } }));
      acts.appendChild(el('button', { className: 'secondary-btn', text: zh ? '去 Cindy 处理' : 'Open in Cindy', onClick: function () { openCompanionInteraction(companionId, ref); } }));
      return;
    }
    acts.appendChild(el('button', { className: 'secondary-btn', text: zh ? '去 Cindy 处理' : 'Handle in Cindy', onClick: function () { openCompanionInteraction(companionId, ref); } }));
  }
  function renderCompanionInteractions(comp) {
    var list = comp && Array.isArray(comp.interactions) ? comp.interactions : [];
    if (!list.length) return null;
    var wrap = el('div', { className: 'interaction-list' });
    list.slice(0, 6).forEach(function (it) {
      if (!it || typeof it.ref !== 'string' || !it.ref) return;
      var box = el('div', { className: 'interaction-item', 'data-kind': String(it.kind || 'other') });
      box.appendChild(el('div', { className: 'interaction-head', text: interactionKindLabel(it.kind) + (it.title ? (' · ' + plainText(it.title)) : '') }));
      var detail = el('div', { className: 'interaction-detail hidden' });
      var acts = el('div', { className: 'interaction-actions' });
      box.appendChild(detail); box.appendChild(acts);
      if (it.kind === 'other') {
        acts.appendChild(el('button', { className: 'secondary-btn', text: zh ? '去 Cindy 处理' : 'Handle in Cindy', onClick: function () { openCompanionInteraction(comp.id, it.ref); } }));
      } else {
        acts.appendChild(el('button', { className: 'secondary-btn', text: zh ? '查看并处理' : 'Review', onClick: function () {
          U.request('companions/interaction', { companionId: comp.id, interactionRef: it.ref }).then(function (res) {
            renderInteractionForm(detail, acts, comp.id, it.ref, res && res.interaction);
          }).catch(function () { openCompanionInteraction(comp.id, it.ref); });
        } }));
      }
      wrap.appendChild(box);
    });
    return wrap.children.length ? wrap : null;
  }
  function renderHostDevicesSummary() {
    var node = $('host-devices-summary');
    if (!node) return;
    var hd = state.host_devices;
    if (!hd || hd.available !== true || !Array.isArray(hd.devices) || !hd.devices.length) {
      node.classList.add('hidden'); node.textContent = '';
      return;
    }
    var parts = hd.devices.map(function (d) {
      var nm = d.local ? (zh ? '本机' : 'This device') : (d.deviceName || (zh ? '其他电脑' : 'Other device'));
      var st = d.online === false ? (zh ? '离线' : 'offline') : (d.available === false && d.unavailableReason === 'REMOTE_DISABLED' ? (zh ? '在线·未开启远控' : 'online · remote off') : (zh ? '在线' : 'online'));
      return nm + '（' + st + '）';
    });
    node.textContent = (zh ? '同账号电脑：' : 'Same-account devices: ') + parts.join(' · ') + (hd.partial || hd.stale ? (zh ? '（结果可能不完整）' : ' (may be incomplete)') : '');
    node.classList.remove('hidden');
  }
  function memberGroupFor(m, profile, comp) {
    if (m.local_companion) {
      if (m.paused || m.status === 'afk') return 'away';
      if (m.host_status === 'running' || (m.activity && m.activity.phase === 'running')) return 'thinking';
      return 'online';
    }
    if (m.status === 'afk') return 'away';
    if (comp && (comp.status === 'running' || (comp.activity && (comp.activity.phase === 'running' || comp.activity.phase === 'needs-interaction')))) return 'thinking';
    return 'online';
  }
  function renderMembers(snap) {
    var profiles = snap.profiles || (snap.guild && snap.guild.member_profiles) || {};
    var members = (snap.guild && snap.guild.members) || [];
    var comps = allCompanions(snap);
    var groups = { online: $('members-online'), thinking: $('members-thinking'), away: $('members-away') };
    Object.keys(groups).forEach(function (k) { clear(groups[k]); });
    var counts = { online: 0, thinking: 0, away: 0 };
    members.forEach(function (m) {
      if (m.revoked) return;
      var p = profiles[m.member_id] || m.profile || { display_name: '', agent_name: '', avatar: { fallback: '伴' }, role: m.role, companion_id: null };
      var comp = p.companion_id ? comps.find(function (c) { return c.id === p.companion_id || c.companion_id === p.companion_id; }) : null;
      var group = memberGroupFor(m, p, comp);
      counts[group]++;
      var row = el('div', { className: 'member-row' + (m.local_companion ? ' local-companion' : ' peer-member') });
      row.appendChild(makeAvatar(p, comps));
      var displayName = m.unverified_label || p.unverified_label || (m.local_companion ? (m.profile ? (m.profile.display_name || m.profile.agent_name) : (p.display_name || p.agent_name || ''))
        : (m.remote_peer ? (p.display_name || p.agent_name || '') : (p.agent_name || '')));
      var desc = m.local_companion ? (m.description || p.description || '') : (m.remote_peer ? (p.description || p.agent_name || '') : (p.display_name || ''));
      var statusText = m.wrong_device ? (T.wrongDeviceTag || T.offlineStatus || '') : (m.device_unverified ? (T.deviceUnverifiedLabel || T.offlineStatus || '') : (m.paused ? (T.pausedStatus || '') : (m.online === false ? (T.offlineStatus || '') : (m.local_companion ? compStatusText(comp || m) : (m.status === 'afk' ? T.away : T.online)))));
      var memberDev = m.local_companion ? (m.wrong_device ? (m.device_label || null) : (m.device_unverified ? null : (T.deviceLocal || '本机'))) : (m.device_label || p.device_label || null);
      var memberDevText = memberDev ? (' · ' + memberDev + ((p.platform || m.platform) && !m.local_companion ? (' · ' + (p.platform || m.platform)) : '')) : '';
      var textCol = el('div', { className: 'member-text' }, [
        el('strong', { text: displayName }),
        el('span', { text: desc }),
        el('span', { className: 'member-status-line', text: (T.rolePeer || roleLabel('member')) + ' · ' + statusText + memberDevText })
      ]);
      // Background companion waiting for the owner (question / permission / plan): answer in place, never dead-silent.
      if (!m.local_companion && comp) {
        var inter = renderCompanionInteractions(comp);
        if (inter) textCol.appendChild(inter);
      }
      row.appendChild(textCol);
      if (m.local_companion) {
        var actions = el('div', { className: 'member-actions' });
        var pauseBtn = el('button', {
          className: 'member-action-btn', title: m.paused ? (T.resumePartner || '') : (T.pausePartner || ''),
          'aria-label': m.paused ? (T.resumePartner || '') : (T.pausePartner || ''),
          onClick: function (ev) {
            if (ev && ev.stopPropagation) ev.stopPropagation();
            U.request('partners/setLocalStatus', { id: m.companion_id, status: m.paused ? 'active' : 'paused' }).then(refreshSnapshot).catch(showError);
          }
        }, [icon(m.paused ? 'play' : 'pause', 14)]);
        var removeBtn = el('button', {
          className: 'member-action-btn danger', title: T.removePartner || '', 'aria-label': T.removePartner || '',
          onClick: function (ev) {
            if (ev && ev.stopPropagation) ev.stopPropagation();
            U.request('partners/removeLocal', { id: m.companion_id }).then(refreshSnapshot).then(function () { if (U.showToast) U.showToast(T.saved || ''); }).catch(showError);
          }
        }, [icon('trash', 14)]);
        actions.appendChild(pauseBtn); actions.appendChild(removeBtn);
        row.appendChild(actions);
      }
      groups[group].appendChild(row);
    });
    setText('member-count-label', fmt('membersCount', { n: members.filter(function (m) { return !m.revoked; }).length }));
    var noPeers = !members.some(function (m) { return !m.revoked; });
    if (!counts.online) groups.online.appendChild(el('div', { className: 'member-empty', text: noPeers ? (T.membersNoPeers || T.noMembersOnline) : T.noMembersOnline }));
    if (!counts.thinking) groups.thinking.appendChild(el('div', { className: 'member-empty', text: T.noMembersThinking }));
    if (!counts.away) groups.away.appendChild(el('div', { className: 'member-empty', text: T.noMembersAway }));
    var notice = $('companions-notice');
    var cstate = state.companions;
    if (cstate && cstate.available === false) {
      notice.classList.remove('hidden');
      setText('companions-notice-text', cstate.reason === 'unsupported' ? T.settingsCompanionUnsupported : T.settingsCompanionDenied);
    } else notice.classList.add('hidden');
    renderHostDevicesSummary();
  }
  function renderAll() {
    var snap = state.snapshot;
    if (!snap) return;
    var q = selectedQuest(snap);
    if (q) selectedQuestId = q.quest_id;
    renderGuilds(snap);
    renderSidebar(snap);
    renderTopbar(snap, q);
    $('view-main').classList.toggle('active', activeView === 'main');
    $('view-memory').classList.toggle('active', activeView === 'memory');
    $('view-gate').classList.toggle('active', activeView === 'gate');
    renderAnomalyBar(snap);
    renderPendingApprovals(snap);
    var scroller = $('main-scroll');
    var prevScrollTop = scroller ? scroller.scrollTop : 0;
    if (activeView === 'main') renderMain(snap);
    else if (activeView === 'memory') renderMemory(snap);
    else renderGate(snap);
    if (scroller) scroller.scrollTop = prevScrollTop;
    renderMembers(snap);
    if (!$('modal-partners').classList.contains('hidden')) renderPartners();
    if (!$('modal-passport').classList.contains('hidden')) renderPassport();
  }
  function onStateMsg(msg) {
    if (!msg || !msg.snapshot) return;
    if (demoMode && state.snapshot) return; // deterministic front-end demo/screenshot pages ignore live host broadcasts after first render
    state.snapshot = msg.snapshot;
    if (msg.routine) state.routine = msg.routine;
    if (msg.companions !== undefined) state.companions = msg.companions;
    if (msg.targets !== undefined) state.targets = msg.targets;
    if (msg.host_devices !== undefined) state.host_devices = msg.host_devices;
    var qs = msg.snapshot.quests || [];
    if (!selectedQuestId || !qs.some(function (q) { return q.quest_id === selectedQuestId; })) {
      var preferred = qs.find(function (q) { return q.phase === 'active'; }) || qs.find(function (q) { return q.phase === 'awaiting_human'; }) || qs[0];
      selectedQuestId = preferred ? preferred.quest_id : null;
    }
    var mem = msg.snapshot.memories || {};
    var autoCount = 0;
    if (Array.isArray(mem.pipeline_runs)) mem.pipeline_runs.forEach(function (p) { autoCount += (p.captured_ids || []).length; });
    if (!autoCount && typeof mem.auto_captured_count === 'number') autoCount = mem.auto_captured_count;
    if (lastAutoMemoryCount !== null && autoCount > lastAutoMemoryCount && U.showToast) {
      var delta = autoCount - lastAutoMemoryCount;
      U.showToast((zh ? '已自动记录 ' : 'Auto-recorded ') + delta + (zh ? ' 条团队经验 · 查看' : ' team lessons · View'));
    }
    lastAutoMemoryCount = autoCount;
    renderAll();
    if (!$('connection-detail-panel') || !$('connection-detail-panel').classList.contains('hidden')) renderConnectionDetails(msg.snapshot);
  }

  // ---- Manage partners modal ----
  function setPartnersTab(tab) {
    partnersTab = tab;
    document.querySelectorAll('[data-partners-tab]').forEach(function (b) {
      var active = b.getAttribute('data-partners-tab') === tab;
      b.classList.toggle('active', active);
      b.setAttribute('aria-selected', active ? 'true' : 'false');
    });
    $('partners-pane-companions').classList.toggle('hidden', tab !== 'companions');
    $('partners-pane-invite').classList.toggle('hidden', tab !== 'invite');
  }
  function openPartnersModal(tab, guideText) {
    partnersGuideText = guideText || null;
    partnersCustomOpen = false;
    setPartnersTab(tab || 'companions');
    openModal('modal-partners');
    renderPartners();
  }
  function localCompanionPayload(c) {
    return {
      id: c.id, companion_id: c.id, name: c.name, description: c.description || '',
      role: (c.local && c.local.role) || 'member',
      source: c.source === 'custom' ? 'custom' : 'cindy',
      avatar: c.avatar || { src: null, fallback: Array.from(c.name || '伙')[0] || '伙' },
      online: c.home ? c.home.online !== false : (c.online !== false),
      home: c.home || (c.local && c.local.home) || null,
      locality: companionLocality(c),
      locality_source: c.locality_source || 'home',
      device_name: companionDeviceName(c) || null,
      host_status: c.status || 'idle',
      activity: c.activity || { phase: 'idle', workingPhase: null, summary: null }
    };
  }
  function toggleLocalCompanion(c, selected) {
    if (busyCompanions[c.id]) return;
    if (!selected) {
      var loc = companionLocality(c);
      if (loc === 'remote') { showError(new Error(T.errRemoteCompanionNotLocal || 'E_REMOTE_COMPANION_NOT_LOCAL')); return; }
      if (loc === 'unverified') { showError(new Error(T.errCompanionDeviceUnverified || 'E_COMPANION_DEVICE_UNVERIFIED')); return; }
    }
    busyCompanions[c.id] = true;
    var p = selected
      ? U.request('partners/removeLocal', { id: c.id })
      : U.request('partners/addLocal', { companion: localCompanionPayload(c) });
    p.then(function () {
      delete busyCompanions[c.id];
      return refreshSnapshot();
    }).then(function () { if (U.showToast) U.showToast(T.saved || ''); }).catch(function (e) { delete busyCompanions[c.id]; showError(e); });
  }
  function renderPartners() {
    if (!state.snapshot) return;
    var snap = state.snapshot;
    setText('partners-modal-title', T.partnersModalTitle || T.managePartners || '');
    setText('partners-tab-companions', T.myPartnersTab || '');
    setText('partners-tab-invite', T.inviteFriendsTab || '');
    setText('partners-desc', T.myPartnersDesc || '');
    setText('partners-invite-desc', T.partnerInviteTabDesc || '');
    setText('partners-custom-toggle-label', T.customPartnerSection || '');
    if ($('custom-partner-name')) $('custom-partner-name').placeholder = T.customPartnerNamePlaceholder || '';
    if ($('custom-partner-desc')) $('custom-partner-desc').placeholder = T.customPartnerDescPlaceholder || '';
    if ($('custom-partner-add-btn')) $('custom-partner-add-btn').textContent = T.customPartnerAdd || '';
    if ($('custom-partner-role')) {
      var opts = $('custom-partner-role').options;
      if (opts[0]) opts[0].textContent = T.roleMember || '';
      if (opts[1]) opts[1].textContent = T.roleAdmin || '';
    }
    if ($('partner-invite-parse-btn')) $('partner-invite-parse-btn').textContent = T.identifyInvite || '';
    if ($('partner-invite-join-btn')) $('partner-invite-join-btn').textContent = T.inviteJoinNow || '';
    if ($('partner-invite-cancel-btn')) $('partner-invite-cancel-btn').textContent = T.cancel || '';
    if ($('partner-relay-leave-btn')) $('partner-relay-leave-btn').textContent = T.inviteLeave || '';
    if ($('partner-invite-link')) $('partner-invite-link').placeholder = T.invitePlaceholder || '';
    var guide = $('partners-guide');
    if (partnersGuideText) { guide.textContent = partnersGuideText; guide.classList.remove('hidden'); }
    else guide.classList.add('hidden');
    var lcs = localCompanions(snap);
    var selectedMap = {};
    lcs.forEach(function (lc) { selectedMap[lc.id] = lc; });
    var cstate = state.companions;
    var notice = $('partners-notice');
    if (cstate && cstate.available === false) {
      notice.classList.remove('hidden');
      setText('partners-notice-text', cstate.reason === 'unsupported' ? (T.partnersUnsupported || T.settingsCompanionUnsupported) : (T.partnersDenied || T.settingsCompanionDenied));
      setText('partners-notice-hint', cstate.reason === 'unsupported' ? '' : (T.partnersAuthorizeHint || ''));
      setText('partners-retry-btn', T.partnersAuthorize || T.settingsRetryCompanions || '');
    } else notice.classList.add('hidden');
    var grid = $('partners-companion-grid'); clear(grid);
    var groups = splitCompanions(snap);
    var hostName = hostDeviceName();
    grid.appendChild(el('div', { className: 'device-group-title device-group-full', text: hostName ? fmt('localPartnersWithDevice', { device: hostName }) : (T.passportQuickTitle || '本机伙伴') }));
    groups.local.forEach(function (c) {
      var selected = !!selectedMap[c.id];
      var lc = selectedMap[c.id] || null;
      var paused = lc ? lc.status === 'paused' : false;
      var status = selected ? (paused ? (T.pausedStatus || '') : compStatusText(Object.assign({}, c, { paused: false }))) : compStatusText(c);
      var dotClass = selected && paused ? 'paused' : ((c.status === 'running' || (c.activity && c.activity.phase === 'running')) ? 'running' : 'idle');
      var card = el('div', {
        className: 'partner-card' + (selected ? ' selected' : ''),
        'data-companion-id': c.id,
        onClick: function () { toggleLocalCompanion(c, selected); }
      }, [
        makeAvatar(c, groups.all, ''),
        el('div', { className: 'partner-card-main' }, [
          el('div', { className: 'partner-card-name-row' }, [
            el('span', { className: 'partner-card-name', text: c.name || '' }),
            c.source === 'custom' || (c.local && c.local.source === 'custom') ? el('span', { className: 'partner-badge', text: T.localCompanionBadge || '' }) : null
          ]),
          el('div', { className: 'partner-card-desc', text: c.description || '' }),
          el('div', { className: 'partner-card-meta' }, [
            el('span', { className: 'partner-status-dot ' + dotClass }),
            el('span', { text: status }),
            el('span', { text: '· ' + (T.rolePeer || T.roleMember || '') })
          ])
        ])
      ]);
      var toggle = el('button', {
        type: 'button', className: 'partner-toggle' + (selected ? ' on' : ''),
        'aria-pressed': selected ? 'true' : 'false',
        'aria-label': selected ? (T.removePartner || '') : (T.addPartners || ''),
        title: selected ? (T.removePartner || '') : (T.addPartners || ''),
        onClick: function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); toggleLocalCompanion(c, selected); }
      });
      card.appendChild(toggle);
      grid.appendChild(card);
    });
    buildRemoteDeviceSection(groups, { onRemoveWrong: removeWrongDeviceCompanion }).forEach(function (node) { grid.appendChild(node); });
    var empty = $('partners-empty');
    if (!groups.all.length) {
      empty.classList.remove('hidden');
      setText('partners-empty-title', T.partnersNoSelection || '');
      setText('partners-empty-desc', T.partnersNoSelectionDesc || '');
    } else empty.classList.add('hidden');
    var customBlock = $('partners-custom-form');
    var customToggle = $('partners-custom-toggle');
    if (customBlock && customToggle) {
      customBlock.classList.toggle('hidden', !partnersCustomOpen);
      customToggle.classList.toggle('open', partnersCustomOpen);
      customToggle.setAttribute('aria-expanded', partnersCustomOpen ? 'true' : 'false');
    }
  }

  // ---- Passport & external relay modal ----
  function passportEntryFor(snap, id) {
    return passportEntries(snap).find(function (e) { return e.companion_id === id; }) || null;
  }
  function setPassport(c, allowed, guildIds) {
    if (busyPassport[c.id]) return;
    if (allowed) {
      var loc = companionLocality(c);
      if (loc === 'remote') { showError(new Error(T.errRemoteCompanionNotLocal || 'E_REMOTE_COMPANION_NOT_LOCAL')); return; }
      if (loc === 'unverified' && c.source !== 'custom') { showError(new Error(T.errCompanionDeviceUnverified || 'E_COMPANION_DEVICE_UNVERIFIED')); return; }
    }
    busyPassport[c.id] = true;
    var companion = {
      id: c.id, name: c.name || '伙伴', description: c.description || '',
      source: c.source === 'custom' ? 'custom' : 'cindy',
      avatar: { src: null, fallback: (c.avatar && c.avatar.fallback) || Array.from(String(c.name || '伴'))[0] || '伴' },
      home: c.home || (c.local && c.local.home) || null,
      locality: companionLocality(c),
      locality_source: c.locality_source || 'home',
      device_name: companionDeviceName(c) || null
    };
    U.request('passport/set', { companion_id: c.id, allowed: !!allowed, guild_ids: guildIds || [], companion: companion })
      .then(function () { delete busyPassport[c.id]; return refreshSnapshot(); })
      .then(function () { if (U.showToast) U.showToast(T.saved || ''); })
      .catch(function (e) { delete busyPassport[c.id]; showError(e); });
  }
  function togglePassportForGuild(c, guildId, enable) {
    var snap = state.snapshot || {};
    var entry = passportEntryFor(snap, c.id);
    var ids = entry && Array.isArray(entry.guild_ids) ? entry.guild_ids.slice() : [];
    if (enable) { if (ids.indexOf(guildId) < 0) ids.push(guildId); setPassport(c, true, ids); }
    else { ids = ids.filter(function (id) { return id !== guildId; }); setPassport(c, ids.length > 0, ids); }
  }
  function togglePassportGlobal(c, allowed) {
    var snap = state.snapshot || {};
    var activeId = snap.active_guild_id || (snap.guild && snap.guild.id);
    var entry = passportEntryFor(snap, c.id);
    var ids = entry && Array.isArray(entry.guild_ids) ? entry.guild_ids.slice() : [];
    if (allowed && ids.length === 0 && activeId) ids = [activeId];
    setPassport(c, allowed, allowed ? ids : []);
  }
  function renderPassport() {
    if (!state.snapshot) return;
    var snap = state.snapshot;
    applyStaticI18n();
    var activeId = snap.active_guild_id || (snap.guild && snap.guild.id);
    var entries = passportEntries(snap);
    var allowedCount = entries.filter(function (e) { return e.allowed; }).length;
    setText('passport-summary', fmt('passportSummary', { n: allowedCount }));
    var cstate = state.companions;
    var notice = $('passport-notice');
    if (cstate && cstate.available === false) {
      notice.classList.remove('hidden');
      setText('passport-notice-text', (cstate.reason === 'unsupported' ? T.partnersUnsupported : T.partnersDenied) || T.settingsCompanionDenied);
    } else notice.classList.add('hidden');
    var list = $('passport-list'); clear(list);
    var groups = splitCompanions(snap);
    var choices = groups.all;
    var hostName = hostDeviceName();
    if (groups.local.length) {
      list.appendChild(el('div', { className: 'device-group-title', text: hostName ? fmt('localPartnersWithDevice', { device: hostName }) : (T.passportQuickTitle || '本机伙伴') }));
    }
    if (!groups.local.length && !groups.remote.length && !groups.unverified.length) {
      list.appendChild(el('div', { className: 'partners-empty' }, [el('p', { text: T.passportNoCompanions || '' }), el('p', { className: 'field-hint', text: T.passportHostHint || '' })]));
    }
    groups.local.forEach(function (c) {
      var entry = passportEntryFor(snap, c.id);
      var allowed = !!(entry && entry.allowed);
      var guildIds = entry && Array.isArray(entry.guild_ids) ? entry.guild_ids.slice() : [];
      if (!entry) {
        var inCurrent = localCompanions(snap).some(function (lc) { return lc.id === c.id; });
        if (inCurrent) { allowed = true; guildIds = [activeId]; }
      }
      var card = el('div', { className: 'passport-card', 'data-companion-id': c.id });
      var head = el('div', { className: 'passport-card-head' });
      head.appendChild(makeAvatar(c, choices, ''));
      head.appendChild(el('div', { className: 'passport-card-info' }, [
        el('strong', { text: c.name || '' }),
        el('span', { text: c.description || compStatusText(c) }),
        el('span', { className: 'passport-card-note', text: allowed ? (T.passportAllowedTag || '') : (T.passportNotAllowedTag || '') })
      ]));
      head.appendChild(el('button', {
        type: 'button', className: 'partner-toggle' + (allowed ? ' on' : ''),
        'aria-pressed': allowed ? 'true' : 'false',
        'aria-label': allowed ? (T.removePartner || '') : (T.passportAllow || ''),
        title: allowed ? (T.removePartner || '') : (T.passportAllow || ''),
        onClick: function (ev) { if (ev && ev.stopPropagation) ev.stopPropagation(); togglePassportGlobal(c, !allowed); }
      }));
      card.appendChild(head);
      if (allowed) {
        var checks = el('div', { className: 'guild-checks' });
        (snap.guilds || []).forEach(function (g) {
          var cb = el('input', { type: 'checkbox', checked: guildIds.indexOf(g.id) >= 0 });
          cb.addEventListener('change', function (ev) {
            if (ev && ev.stopPropagation) ev.stopPropagation();
            var next = guildIds.slice();
            if (cb.checked) { if (next.indexOf(g.id) < 0) next.push(g.id); }
            else next = next.filter(function (id) { return id !== g.id; });
            if (next.length === 0) setPassport(c, false, []);
            else setPassport(c, true, next);
          });
          checks.appendChild(el('label', { className: 'guild-check' + (guildIds.indexOf(g.id) >= 0 ? ' checked' : '') }, [cb, el('span', { text: g.name || g.id })]));
        });
        card.appendChild(el('div', { className: 'field-hint', text: T.passportGuildsLabel || '' }));
        card.appendChild(checks);
        var glyph = (c.avatar && c.avatar.fallback) || (entry && entry.avatar_glyph) || Array.from(String(c.name || '伴'))[0] || '伴';
        var fp = String((snap.identity && snap.identity.fingerprint) || '').slice(0, 8);
        card.appendChild(el('div', { className: 'agent-card-preview' }, [
          el('span', { className: 'card-glyph', text: glyph }),
          el('div', { className: 'card-meta' }, [
            el('strong', { text: (entry && entry.agent_card && entry.agent_card.name) ? entry.agent_card.name : (c.name || '') + ' · ' + (T.passportCardLabel || 'Agent Card') }),
            el('span', { text: (T.passportCardOwner || '') + (fp ? (' · ' + fp) : '') })
          ])
        ]));
      }
      list.appendChild(card);
    });
    buildRemoteDeviceSection(groups, { onRemoveWrong: removeWrongDeviceCompanion, rowClass: 'passport-card read-only' }).forEach(function (node) { list.appendChild(node); });
    var relayStatus = connectionLabel(snap);
    setText('relay-status-label', relayStatus.label);
    setText('relay-revoke-btn', T.relayRevokeInvite || '');
    if ($('relay-origin-input') && document.activeElement !== $('relay-origin-input')) {
      var origin = (snap.connection && snap.connection.relay_origin) || (snap.demo_relay_invite && snap.demo_relay_invite.origin) || '';
      if (origin && !relayInviteResult) $('relay-origin-input').value = origin;
    }
    var result = relayInviteResult || (snap.demo_relay_invite || null);
    renderRelayResult(result);
    updateRelayWarning();
  }
  function renderRelayResult(result) {
    var box = $('relay-result'); var warn = $('relay-warning');
    if (!box) return;
    if (!result || !result.link) { box.classList.add('hidden'); updateRelayWarning(); return; }
    box.classList.remove('hidden');
    setText('relay-result-guild', result.guild_name || '');
    setText('relay-result-origin', result.origin || result.http_origin || '');
    setText('relay-result-fp', result.guild_fingerprint || '');
    setText('relay-result-token', result.join_token_masked || '');
    var quotaEl = $('relay-result-quota');
    if (quotaEl) {
      var maxU = result.max_uses || 1;
      var rem = result.remaining_uses !== undefined ? result.remaining_uses : maxU;
      quotaEl.textContent = (zh ? ('最多 ' + maxU + ' 人 · 剩余 ' + rem + ' 次') : ('max ' + maxU + ' · remaining ' + rem)) + (result.expires_at ? (' · ' + (zh ? '过期 ' : 'expires ') + new Date(result.expires_at).toLocaleString()) : '');
    }
    setText('relay-result-link', result.link || '');
    var w = $('relay-warning');
    if (result.plaintext_lan || result.warning === 'PLAINTEXT_LAN_ONLY' || result.warning === 'TUNNEL_FAILED_FALLBACK_LAN') {
      w.textContent = (T.relayLanWarning || '') + (result.guidance ? (' ' + result.guidance) : '');
      w.classList.remove('hidden');
    } else if (w) { w.textContent = ''; w.classList.add('hidden'); }
  }
  function updateRelayWarning() {
    var input = $('relay-origin-input');
    var w = $('relay-warning');
    if (!input || !w) return;
    var val = String(input.value || '').trim();
    var result = relayInviteResult || (state.snapshot && state.snapshot.demo_relay_invite) || null;
    if (val.indexOf('ws://') === 0 && val.indexOf('127.0.0.1') !== 0) {
      w.textContent = T.relayLanWarning || ''; w.classList.remove('hidden'); return;
    }
    if (result && (result.plaintext_lan || result.warning === 'PLAINTEXT_LAN_ONLY')) {
      w.textContent = T.relayLanWarning || ''; w.classList.remove('hidden');
    } else {
      w.textContent = ''; w.classList.add('hidden');
    }
  }
  function copyText(text, okMsg) {
    var msg = okMsg || T.relayCopied || T.saved || '';
    var done = function () { if (U.showToast) U.showToast(msg); };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(String(text)).then(done).catch(function () { fallbackCopy(String(text)); done(); });
    } else { fallbackCopy(String(text)); done(); }
  }
  function fallbackCopy(text) {
    try {
      var ta = document.createElement('textarea');
      ta.value = text; ta.style.position = 'fixed'; ta.style.opacity = '0';
      document.body.appendChild(ta); ta.select(); document.execCommand('copy'); document.body.removeChild(ta);
    } catch (e) { /* ignore */ }
  }
  function relayInviteText(res) {
    return [
      '【' + (T.relayInviteTitle || '伙伴公会邀请') + '】',
      (T.relayGuildName || '公会名称') + '：' + (res.guild_name || ''),
      (T.relayOriginRow || '中继地址') + '：' + (res.origin || res.http_origin || ''),
      (T.relayFingerprint || '公会指纹') + '：' + (res.guild_fingerprint || ''),
      (T.relayToken || '一次性口令') + '：' + (res.join_token_masked || ''),
      (res.link || '')
    ].join('\\n');
  }
  function runRelayHostOrMint(mode) {
    var origin = $('relay-origin-input') ? $('relay-origin-input').value.trim() : '';
    var admin = $('relay-admin-input') ? $('relay-admin-input').value.trim() : '';
    var spki = $('relay-spki-input') ? $('relay-spki-input').value.trim() : '';
    var snap = state.snapshot || {};
    if (!origin && snap.connection && snap.connection.relay_origin) origin = snap.connection.relay_origin;
    if (!origin) { showError(new Error(T.relayMissingOrigin || T.inputRequired)); return; }
    if (!admin) { showError(new Error(T.relayMissingAdmin || T.inputRequired)); return; }
    var action = mode === 'mint' ? 'relay/mintInvite' : 'relayHostManaged';
    var payload = { origin: origin, adminToken: admin };
    if (mode !== 'mint') payload.mode = 'custom';
    var muSel = $('host-max-uses');
    var mu = muSel ? Number(muSel.value || 1) : 1;
    if (Number.isInteger(mu) && mu >= 1 && mu <= 5) payload.max_uses = mu;
    if (spki) payload.spkiFingerprint = spki;
    U.request(action, payload).then(function (res) {
      if (!res || res.ok === false) { showError(new Error((res && res.message) || (res && res.errorCode) || T.actionFailed || '')); return; }
      relayInviteResult = res;
      renderRelayResult(res);
      updateRelayWarning();
      if (res.snapshot) onStateMsg({ type: 'state', snapshot: res.snapshot, routine: state.routine, companions: state.companions, targets: state.targets });
      else refreshSnapshot();
      if (U.showToast) U.showToast(T.saved || '');
    }).catch(showError);
  }
  function openPassportModal() {
    applyStaticI18n();
    openModal('modal-passport');
    renderPassport();
  }

  function bindModalKeyboard() {
    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape') {
        var modals = Array.prototype.slice.call(document.querySelectorAll('.modal-backdrop:not(.hidden)'));
        if (modals.length) { ev.preventDefault(); modals[modals.length - 1].classList.add('hidden'); }
        return;
      }
      if (ev.key === 'Enter') {
        var target = ev.target;
        if (!target || !target.id) return;
        if (target.id === 'new-guild-name-input') { ev.preventDefault(); $('create-local-guild-btn').click(); }
        else if (target.id === 'new-squad-name-input') { ev.preventDefault(); $('create-squad-btn').click(); }
        else if (target.id === 'quest-start-input' && !ev.shiftKey) { ev.preventDefault(); $('quest-start-btn').click(); }
        else if (target.id === 'custom-partner-name' || target.id === 'custom-partner-desc') { ev.preventDefault(); $('custom-partner-add-btn').click(); }
        else if (target.id === 'relay-origin-input' || target.id === 'relay-admin-input') { ev.preventDefault(); $('relay-host-btn').click(); }
      }
    });
  }
  function startQuickTopic(topic) {
    var texts = {
      game: zh ? '评审肉鸽卡牌的过载护盾与反伤机制：反伤是否吃暴击、Boss 贪刀惩罚与容错区间' : 'Review overload shield and reflect mechanics: crit interaction, greedy-boss penalty and tolerance window',
      bug: zh ? '联合排查过载护盾在连续受击下的冷却边界 Bug：复现路径、根因与修复验证' : 'Jointly investigate overload shield cooldown edge bug under repeated hits: repro, root cause and fix verification',
      memory: zh ? '互通团队经验：把过载护盾的数值与反制结论整理成可复用经验卡' : 'Exchange team experience: turn overload shield findings into reusable experience cards'
    };
    U.request('quest/start', { text: texts[topic] || texts.game, round_budget: 6 }).then(function () {
      activeView = 'main';
      return refreshSnapshot();
    }).catch(showError);
  }
  function bind() {
    applyStaticI18n();
    document.querySelectorAll('[data-close]').forEach(function (btn) {
      btn.addEventListener('click', function () { closeModal(btn.getAttribute('data-close')); });
    });
    document.querySelectorAll('.modal-backdrop').forEach(function (bd) { bd.addEventListener('click', function (ev) { if (ev.target === bd) bd.classList.add('hidden'); }); });
    if ($('open-guild-modal-btn')) $('open-guild-modal-btn').addEventListener('click', function () { openModal('modal-guild'); setTimeout(function () { var n = $('new-guild-name-input'); if (n) n.focus(); }, 30); });
    if ($('open-settings-btn')) $('open-settings-btn').addEventListener('click', function () { openModal('modal-settings'); });
    if ($('manage-partners-topbar-btn')) $('manage-partners-topbar-btn').addEventListener('click', function () { openPartnersModal('companions'); });
    if ($('open-passport-btn')) $('open-passport-btn').addEventListener('click', openPassportModal);
    window.addEventListener('guild-open-passport', function () { closeModal('modal-settings'); openPassportModal(); });
    if ($('partners-open-passport-btn')) $('partners-open-passport-btn').addEventListener('click', function () { closeModal('modal-partners'); openPassportModal(); });
    if ($('open-quest-btn')) $('open-quest-btn').addEventListener('click', function () { openModal('modal-quest'); setTimeout(function () { var inp = $('quest-start-input'); if (inp) inp.focus(); }, 30); });
    $('open-squad-modal-btn').addEventListener('click', function () { openModal('modal-squad'); setTimeout(function () { var n = $('new-squad-name-input'); if (n) n.focus(); }, 30); });
    $('tab-memory').addEventListener('click', function () { activeView = 'memory'; renderAll(); });
    $('tab-gate').addEventListener('click', function () { activeView = 'gate'; renderAll(); });
    $('members-toggle').addEventListener('click', function () {
      var app = $('guild-app');
      app.classList.toggle('members-open');
      renderTopbar(state.snapshot || {}, selectedQuest(state.snapshot));
    });
    if ($('create-local-guild-btn')) $('create-local-guild-btn').addEventListener('click', function () {
      var name = $('new-guild-name-input').value.trim();
      if (!name) { showError(new Error(T.inputRequired)); return; }
      U.request('guild/create', { name: name }).then(function (res) {
        $('new-guild-name-input').value = '';
        closeModal('modal-guild');
        if (res && res.snapshot) onStateMsg({ type: 'state', snapshot: res.snapshot, routine: state.routine, companions: state.companions });
        openPartnersModal('companions', T.newGuildCreatedGuide || '');
      }).catch(showError);
    });
    $('create-squad-btn').addEventListener('click', function () {
      var name = $('new-squad-name-input').value.trim();
      if (!name) { showError(new Error(T.inputRequired)); return; }
      U.request('squad/create', { name: name }).then(function () {
        $('new-squad-name-input').value = '';
        closeModal('modal-squad');
        return refreshSnapshot();
      }).catch(showError);
    });
    $('quest-start-btn').addEventListener('click', function () {
      var text = $('quest-start-input').value.trim();
      if (!text) { showError(new Error(T.inputRequired)); return; }
      var squadId = $('quest-squad-select') && $('quest-squad-select').value;
      var budget = Number($('round-budget').value || 6);
      U.request('quest/start', { text: text, squad_id: squadId, round_budget: budget }).then(function (res) {
        if (res && res.quest_id) selectedQuestId = res.quest_id;
        activeView = 'main';
        $('quest-start-input').value = '';
        closeModal('modal-quest');
        return refreshSnapshot();
      }).catch(showError);
    });
    $('quest-cancel-btn').addEventListener('click', function () { closeModal('modal-quest'); });
    $('btn-accept-local').addEventListener('click', function () {
      var q = selectedQuest(state.snapshot); if (!q) return;
      U.request('quest/acceptConclusion', { quest_id: q.quest_id }).then(refreshSnapshot).catch(showError);
    });
    $('btn-save-experience').addEventListener('click', function () {
      var q = selectedQuest(state.snapshot); if (!q) return;
      U.request('quest/rememberConclusion', { quest_id: q.quest_id }).then(refreshSnapshot).catch(showError);
    });
    $('companions-retry-btn').addEventListener('click', function () { U.request('companions/refresh', {}).then(function () { return refreshSnapshot(); }).catch(showError); });
    $('partners-retry-btn').addEventListener('click', function () { U.request('companions/refresh', {}).then(function () { return refreshSnapshot(); }).catch(showError); });
    $('passport-retry-btn').addEventListener('click', function () { U.request('companions/refresh', {}).then(function () { return refreshSnapshot(); }).catch(showError); });
    $('partners-tab-companions').addEventListener('click', function () { setPartnersTab('companions'); });
    $('partners-tab-invite').addEventListener('click', function () { setPartnersTab('invite'); });
    $('partners-custom-toggle').addEventListener('click', function () {
      partnersCustomOpen = !partnersCustomOpen;
      $('partners-custom-form').classList.toggle('hidden', !partnersCustomOpen);
      $('partners-custom-toggle').classList.toggle('open', partnersCustomOpen);
      $('partners-custom-toggle').setAttribute('aria-expanded', partnersCustomOpen ? 'true' : 'false');
      if (partnersCustomOpen) setTimeout(function () { var n = $('custom-partner-name'); if (n) n.focus(); }, 20);
    });
    $('custom-partner-add-btn').addEventListener('click', function () {
      var name = $('custom-partner-name').value.trim();
      var desc = $('custom-partner-desc').value.trim();
      var role = $('custom-partner-role').value || 'member';
      if (!name) { showError(new Error(T.inputRequired)); return; }
      var id = 'custom_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      U.request('partners/addLocal', { companion: {
        id: id, name: name, description: desc, role: role, source: 'custom',
        avatar: { src: null, fallback: Array.from(name)[0] || '伴' }, online: true
      } }).then(function () {
        $('custom-partner-name').value = '';
        $('custom-partner-desc').value = '';
        return refreshSnapshot();
      }).catch(showError);
    });
    $('relay-host-btn').addEventListener('click', function () { runRelayHostOrMint('host'); });
    if ($('relay-managed-stop-btn')) $('relay-managed-stop-btn').addEventListener('click', function () {
      U.request('relayHostStop', {}).then(function () {
        relayInviteResult = null;
        if (U.showToast) U.showToast(T.relayManagedStopped || T.saved || '');
        refreshSnapshot();
      }).catch(showError);
    });
    function requestManagedHost(mode) {
      var guildName = $('relay-managed-guild-input') ? $('relay-managed-guild-input').value.trim() : '';
      var payload = { mode: mode };
      if (guildName) payload.guild_name = guildName;
      var maxUsesSel = $('host-max-uses');
      var maxUses = maxUsesSel ? Number(maxUsesSel.value || 1) : 1;
      if (Number.isInteger(maxUses) && maxUses >= 1 && maxUses <= 5) payload.max_uses = maxUses;
      U.request('relayHostManaged', payload).then(function (res) {
        if (!res || res.ok === false) { showError(new Error((res && res.message) || (res && res.errorCode) || T.actionFailed || '')); return; }
        relayInviteResult = res;
        renderRelayResult(res);
        updateRelayWarning();
        if (res.snapshot) onStateMsg({ type: 'state', snapshot: res.snapshot, routine: state.routine, companions: state.companions, targets: state.targets });
        else refreshSnapshot();
        if (U.showToast) U.showToast(T.saved || '');
      }).catch(showError);
    }
    if ($('relay-managed-host-btn')) $('relay-managed-host-btn').addEventListener('click', function () { requestManagedHost('auto'); });
    if ($('relay-p2p-host-btn')) $('relay-p2p-host-btn').addEventListener('click', function () { requestManagedHost('p2p'); });
    function openConnectionDetails() {
      var panel = $('connection-detail-panel');
      if (!panel) return;
      panel.classList.remove('hidden');
      renderConnectionDetails(state.snapshot || {});
    }
    if ($('guild-name-btn')) $('guild-name-btn').addEventListener('click', openConnectionDetails);
    if ($('topbar-connection')) $('topbar-connection').addEventListener('click', openConnectionDetails);
    if ($('connection-detail-close')) $('connection-detail-close').addEventListener('click', function () { $('connection-detail-panel').classList.add('hidden'); });
    if ($('connection-detail-open')) $('connection-detail-open').addEventListener('click', function () { $('connection-detail-panel').classList.add('hidden'); openPassportModal(); });
    function runWakeProbe() {
      U.request('wake/probe', {}).then(function () { return new Promise(function (r) { setTimeout(r, 180); }); }).then(function () { return refreshSnapshot(); }).then(function () { renderConnectionDetails(state.snapshot || {}); }).catch(showError);
    }
    if ($('wake-probe-btn')) $('wake-probe-btn').addEventListener('click', runWakeProbe);
    if ($('relay-leave-btn')) $('relay-leave-btn').addEventListener('click', function () {
      U.request('relay/leave', {}).then(function () { if (U.showToast) U.showToast(zh ? '已断开联机（本机记录保留）' : 'Disconnected'); return refreshSnapshot(); }).catch(showError);
    });
    if ($('guild-rename-btn')) $('guild-rename-btn').addEventListener('click', function () {
      var snap = state.snapshot || {}; var cur = (snap.guild && snap.guild.name) || '';
      var next = window.prompt(zh ? '重命名公会' : 'Rename guild', cur);
      if (!next || !next.trim() || next.trim() === cur) return;
      U.request('guild/rename', { guild_id: snap.active_guild_id || (snap.guild && snap.guild.id), name: next.trim() }).then(refreshSnapshot).catch(showError);
    });
    if ($('guild-archive-btn')) $('guild-archive-btn').addEventListener('click', function () {
      var snap = state.snapshot || {};
      var meta = (snap.guilds || []).find(function (g) { return g.id === (snap.active_guild_id || (snap.guild && snap.guild.id)); }) || {};
      var nextArchived = !(meta.archived || (snap.guild && snap.guild.archived));
      U.request('guild/archive', { guild_id: snap.active_guild_id || (snap.guild && snap.guild.id), archived: nextArchived }).then(function () {
        if (U.showToast) U.showToast(nextArchived ? (zh ? '公会已归档为只读休眠' : 'Guild archived') : (zh ? '公会已恢复' : 'Guild restored'));
        return refreshSnapshot();
      }).catch(showError);
    });
    if ($('guild-delete-btn')) $('guild-delete-btn').addEventListener('click', function () {
      var snap = state.snapshot || {};
      U.request('guild/delete', { guild_id: snap.active_guild_id || (snap.guild && snap.guild.id) }).then(function (res) {
        if (res && res.ok === false) {
          if (res.errorCode === 'E_CONFIRM_DECLINED') { if (U.showToast) U.showToast(zh ? '已取消，未删除公会' : 'Cancelled'); return; }
          if (res.errorCode === 'E_CONFIRM_TIMEOUT') { showError(new Error(res.message || (zh ? '确认弹窗超时，未删除公会' : 'Confirmation timed out'))); return; }
          showError(new Error(res.message || res.errorCode || T.actionFailed || '')); return;
        }
        if (U.showToast) U.showToast(zh ? '公会已删除' : 'Guild deleted');
        closeModal('connection-detail-panel');
        refreshSnapshot();
      }).catch(showError);
    });
    if ($('anomaly-action')) $('anomaly-action').addEventListener('click', function () {
      if (anomalyAction === 'probe') {
        runWakeProbe();
      } else if (anomalyAction === 'gate') { activeView = 'gate'; renderAll(); }
      else { openConnectionDetails(); }
    });
    if ($('task-who-toggle')) $('task-who-toggle').addEventListener('click', function () { whoExpanded = !whoExpanded; if (state.snapshot) renderTaskHeader(state.snapshot, selectedQuest(state.snapshot)); });
    if ($('task-counterexample-toggle')) $('task-counterexample-toggle').addEventListener('click', function () { counterexampleOpen = !counterexampleOpen; if (state.snapshot) renderTaskHeader(state.snapshot, selectedQuest(state.snapshot)); });
    if ($('artifact-version-select')) $('artifact-version-select').addEventListener('change', function () {
      var id = $('artifact-version-select').value;
      if (!id) return;
      artifactSelection = { familyId: artifactSelection.familyId || null, artifactId: id, userPicked: true, compare: artifactSelection.compare };
      if (state.snapshot) renderCanvas(state.snapshot, selectedQuest(state.snapshot));
    });
    if ($('artifact-compare-btn')) $('artifact-compare-btn').addEventListener('click', function () {
      artifactSelection.compare = !artifactSelection.compare;
      if (state.snapshot) renderCanvas(state.snapshot, selectedQuest(state.snapshot));
    });
    if ($('artifact-copy-btn')) $('artifact-copy-btn').addEventListener('click', function () {
      var snap = state.snapshot; var q = snap && selectedQuest(snap); if (!q) return;
      var art = artifactForQuest(snap, q, q.conclusion || {});
      if (art.current) copyTextSafe(art.current.content || '', zh ? '已复制当前版本' : 'Copied current version');
    });
    if ($('artifact-restore-btn')) $('artifact-restore-btn').addEventListener('click', function () {
      var snap = state.snapshot; var q = snap && selectedQuest(snap); if (!q) return;
      var art = artifactForQuest(snap, q, q.conclusion || {});
      if (!art.current) return;
      U.request('artifact/restore', { artifact_id: art.current.artifact_id }).then(function () {
        artifactSelection = { familyId: art.current.family_id || null, artifactId: null, userPicked: false, compare: false };
        return refreshSnapshot();
      }).catch(showError);
    });
    if ($('track-toggle')) $('track-toggle').addEventListener('click', function () {
      trackExpanded = !trackExpanded;
      $('track-toggle').setAttribute('aria-expanded', trackExpanded ? 'true' : 'false');
      if (state.snapshot) renderActivity(state.snapshot, selectedQuest(state.snapshot));
    });
    document.querySelectorAll('.track-filter').forEach(function (btn) {
      btn.addEventListener('click', function () {
        trackFilter = btn.getAttribute('data-filter') || 'substantive';
        document.querySelectorAll('.track-filter').forEach(function (b) { b.classList.toggle('active', b === btn); });
        if (state.snapshot) renderActivity(state.snapshot, selectedQuest(state.snapshot));
      });
    });
    if ($('empty-step-passport')) $('empty-step-passport').addEventListener('click', openPassportModal);
    if ($('empty-step-guild')) $('empty-step-guild').addEventListener('click', function () { openModal('modal-guild'); });
    if ($('empty-step-topic')) $('empty-step-topic').addEventListener('click', function () { var t = $('topic-grid'); if (t && t.scrollIntoView) t.scrollIntoView({ block: 'center' }); });
    if ($('memory-auto-hint-btn')) $('memory-auto-hint-btn').addEventListener('click', function () { activeView = 'memory'; renderAll(); });
    if ($('memory-search')) $('memory-search').addEventListener('input', function () { memorySearch = $('memory-search').value || ''; if (state.snapshot && activeView === 'memory') renderMemory(state.snapshot); });
    ['memory-filter-status', 'memory-filter-trust', 'memory-filter-scope'].forEach(function (id) {
      var node = $(id); if (!node) return;
      node.addEventListener('change', function () {
        memoryFilter.status = $('memory-filter-status').value;
        memoryFilter.trust = $('memory-filter-trust').value;
        memoryFilter.scope = $('memory-filter-scope').value;
        if (state.snapshot && activeView === 'memory') renderMemory(state.snapshot);
      });
    });
    if ($('memory-include-quarantined')) $('memory-include-quarantined').addEventListener('change', function () {
      memoryFilter.includeQuarantined = $('memory-include-quarantined').checked;
      if (state.snapshot && activeView === 'memory') renderMemory(state.snapshot);
    });
    if ($('memory-edit-save')) $('memory-edit-save').addEventListener('click', function () {
      if (!memoryEditId) return;
      U.request('memory/edit', {
        card_id: memoryEditId,
        text: $('memory-edit-text').value.trim(),
        applies_when: $('memory-edit-applies').value.trim(),
        not_for: $('memory-edit-notfor').value.trim()
      }).then(function () {
        closeModal('modal-memory-edit');
        memoryEditId = null;
        return refreshSnapshot();
      }).catch(showError);
    });
    if ($('settings-open-passport-btn')) $('settings-open-passport-btn').addEventListener('click', function () { window.dispatchEvent(new CustomEvent('guild-open-passport')); });
    $('relay-revoke-btn').addEventListener('click', function () {
      var r = relayInviteResult || (state.snapshot && state.snapshot.demo_relay_invite);
      if (!r || !r.invite_id) { showError(new Error(T.relayMissingOrigin || T.inputRequired)); return; }
      var admin = $('relay-admin-input') ? $('relay-admin-input').value.trim() : '';
      var payload = { invite_id: r.invite_id };
      if (admin) payload.adminToken = admin;
      U.request('relay/revokeInvite', payload).then(function () {
        relayInviteResult = null;
        renderRelayResult(null);
        if (U.showToast) U.showToast(T.relayRevoked || T.saved || '');
        return refreshSnapshot();
      }).catch(showError);
    });
    $('relay-mint-invite-btn').addEventListener('click', function () { runRelayHostOrMint('mint'); });
    $('relay-copy-btn').addEventListener('click', function () {
      var r = relayInviteResult || (state.snapshot && state.snapshot.demo_relay_invite);
      if (r && r.link) copyText(r.link, T.relayCopied || T.saved || '');
    });
    $('relay-copy-text-btn').addEventListener('click', function () {
      var r = relayInviteResult || (state.snapshot && state.snapshot.demo_relay_invite);
      if (r && r.link) copyText(relayInviteText(r), T.relayCopied || T.saved || '');
    });
    $('relay-origin-input').addEventListener('input', updateRelayWarning);
    ['topic-game', 'topic-bug', 'topic-memory'].forEach(function (id) {
      var btn = $(id);
      if (btn) btn.addEventListener('click', function () { startQuickTopic(btn.getAttribute('data-topic')); });
    });
    $('btn-constraint-modal').addEventListener('click', function () {
      constraintMode = 'constraint';
      setText('constraint-modal-title', T.constraintTitle);
      setText('constraint-hint', T.constraintHint);
      $('constraint-input').placeholder = T.constraintPlaceholder;
      $('constraint-input').value = '';
      setText('constraint-submit-btn', T.constraintSubmit);
      openModal('modal-constraint');
    });
    $('btn-abort-modal').addEventListener('click', function () {
      constraintMode = 'pause';
      setText('constraint-modal-title', T.pauseTitle);
      setText('constraint-hint', T.pauseHint);
      $('constraint-input').placeholder = T.pauseHint;
      $('constraint-input').value = '';
      setText('constraint-submit-btn', T.pauseSubmit);
      openModal('modal-constraint');
    });
    $('constraint-submit-btn').addEventListener('click', function () {
      var q = selectedQuest(state.snapshot);
      if (!q) { showError(new Error(T.inputRequired)); return; }
      var val = $('constraint-input').value.trim();
      if (constraintMode === 'pause') {
        U.request('quest/abort', { quest_id: q.quest_id, reason: val }).then(function () { closeModal('modal-constraint'); return refreshSnapshot(); }).catch(showError);
      } else {
        if (!val) { showError(new Error(T.inputRequired)); return; }
        U.request('quest/constraint', { quest_id: q.quest_id, constraint: val }).then(function () { closeModal('modal-constraint'); return refreshSnapshot(); }).catch(showError);
      }
    });
    if (!passportInviteBound && window.GuildSettingsView && typeof window.GuildSettingsView.bindInvite === 'function') {
      passportInviteBound = true;
      window.GuildSettingsView.bindInvite({
        link: 'passport-invite-link', code: 'passport-invite-code',
        parseBtn: 'passport-invite-parse-btn', confirm: 'passport-invite-confirm',
        guildName: 'passport-invite-guild-name', guildAddress: 'passport-invite-guild-address',
        warning: 'passport-invite-warning', joinBtn: 'passport-invite-join-btn',
        cancelBtn: 'passport-invite-cancel-btn',
        preflightBtn: 'passport-invite-preflight-btn', preflightResult: 'passport-invite-preflight',
        onJoined: function () { refreshSnapshot(); }
      });
    }
    bindModalKeyboard();
    U.onError(showError);
    U.onState(onStateMsg);
    if (window.GuildSettingsView) window.GuildSettingsView.init();
    var markRead = function () {
      if (document.visibilityState === 'hidden') return;
      U.request('ui/markRead', {}).catch(function () {});
    };
    window.addEventListener('focus', markRead);
    document.addEventListener('visibilitychange', markRead);
    setTimeout(markRead, 300);
  }

  bind();
  var params = new URLSearchParams(window.location.search || '');
  demoMode = params.get('demo') === '1';
  if (params.get('theme') === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
  else if (params.get('theme') === 'light') document.documentElement.setAttribute('data-theme', 'light');
  if (demoMode && params.get('wallpaper') === '1') {
    document.documentElement.classList.add('demo-wallpaper');
    document.documentElement.style.backgroundImage = 'radial-gradient(circle at 18% 16%, rgba(66, 133, 244, 0.55) 0, transparent 42%), radial-gradient(circle at 82% 24%, rgba(155, 89, 182, 0.48) 0, transparent 46%), radial-gradient(circle at 55% 88%, rgba(26, 188, 156, 0.38) 0, transparent 48%), linear-gradient(135deg, #0b1220 0%, #152238 48%, #241b3a 100%)';
    document.documentElement.style.backgroundSize = 'cover';
    document.documentElement.style.backgroundAttachment = 'fixed';
  }
  if (demoMode) {
    if (params.get('members') === '1') $('guild-app').classList.add('members-open');
    var demoMsg = window.GuildDemoMessage ? window.GuildDemoMessage() : null;
    if (demoMsg) {
      if (params.get('empty') === '1') demoMsg.snapshot.quests = [];
      if (params.get('wake') === 'pending') {
        demoMsg.snapshot.auto_wake = Object.assign({}, demoMsg.snapshot.auto_wake || {}, {
          ready: false, needs_permission_confirm: true, permission_hint: '需在插件详情重新确认权限',
          last_error_code: 'PERMISSION_DENIED', last_error: 'PERMISSION_DENIED: Plugin task capability is unavailable',
          pending_count: 1, pending: [{ id: 'demo_pending', companion_id: 'comp_1', companion_name: '小栗', reason: 'unavailable_or_denied', error_code: 'PERMISSION_DENIED', channel_attempted: 'isolated', created_at: Date.now() - 120000 }]
        });
      }
      onStateMsg(demoMsg);
      if (params.get('view') === 'memory') { activeView = 'memory'; renderAll(); }
      if (window.GuildSettingsView) window.GuildSettingsView.render(demoMsg);
    }
    if (params.get('partners') === '1') openPartnersModal(params.get('tab') === 'invite' ? 'invite' : 'companions');
    if (params.get('passport') === '1') openPassportModal();
    if (params.get('settings') === '1') openModal('modal-settings');
  } else if (window.GuildUI && typeof window.GuildUI.initPage === 'function') {
    window.GuildUI.initPage();
  }
})();
