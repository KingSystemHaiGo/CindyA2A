'use strict';
(function () {
  var U = window.GuildUI;
  var zh = U.isZh();
  var TEXT = window.GuildText;
  var T = TEXT[zh ? 'zh' : 'en'];
  var state = { snapshot: null, routine: {}, companions: null, targets: null };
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
    if (status === 'verified') return T.memStatusVerified;
    if (status === 'conflict') return T.memStatusConflict;
    if (status === 'superseded') return T.memStatusSuperseded;
    return T.memStatusDraft;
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
  function allCompanions(snap) {
    var map = {};
    var out = [];
    var push = function (c, extra) {
      if (!c || !c.id) return;
      if (map[c.id]) { map[c.id] = Object.assign({}, map[c.id], extra || {}); return; }
      map[c.id] = Object.assign({}, c, extra || {});
      out.push(map[c.id]);
    };
    hostCompanions().forEach(function (c) { push(c, { source: c.source || 'cindy' }); });
    passportEntries(snap).forEach(function (e) {
      if (!e || !e.companion_id) return;
      push({
        id: e.companion_id, companion_id: e.companion_id, name: e.name || '伙伴',
        description: e.description || '', role: 'member', source: e.source || 'cindy',
        avatar: { src: null, fallback: e.avatar_glyph || Array.from(String(e.name || '伴'))[0] || '伴' },
        online: true, status: 'idle', passport: e
      });
    });
    localCompanions(snap).forEach(function (c) {
      push({
        id: c.id, companion_id: c.companion_id || c.id, name: c.name, description: c.description || '',
        role: c.role || 'member', source: c.source || 'custom', avatar: c.avatar || { src: null, fallback: '伴' },
        online: c.online !== false, status: c.host_status || (c.status === 'paused' ? 'paused' : 'idle'),
        paused: c.status === 'paused', local: c
      }, { local: c, paused: c.status === 'paused' });
    });
    return out;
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
    return Array.from(String(text)).slice(0, 18).join('');
  }
  function phaseText(q) {
    if (!q) return '';
    if (q.phase === 'awaiting_human') return T.statusAwaiting;
    if (q.phase === 'resolved') return T.statusResolved;
    if (q.phase === 'aborted') return T.statusAborted;
    return T.statusActive;
  }
  function conclusionStatusText(q) {
    if (!q) return '';
    if (q.phase === 'aborted') return T.statusAborted;
    if (q.phase === 'resolved') {
      if (q.accepted_at) return T.statusAccepted;
      if (q.remembered_card_id) return T.statusSaved;
      return T.statusResolved;
    }
    if (q.phase === 'awaiting_human') return T.statusAwaiting;
    return T.statusActive;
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
      'relay-mint-invite-btn': T.relayMintBtn, 'relay-join-title': T.relayJoinTitle,
      'relay-copy-btn': T.relayCopyLink, 'relay-copy-text-btn': T.relayCopyText,
      'passport-invite-parse-btn': T.identifyInvite,
      'passport-invite-preflight-btn': T.relayPreflightBtn,
      'passport-invite-join-btn': T.inviteJoinNow, 'passport-invite-cancel-btn': T.cancel,
      'passport-relay-leave-btn': T.inviteLeave,
      'passport-retry-btn': T.settingsRetryCompanions,
      'readiness-title': T.readinessTitle,
      'ready-passport-label': T.readyPassport, 'ready-autowake-label': T.readyAutowake, 'ready-relay-label': T.readyRelay,
      'ready-passport-action': T.readyPassportAction, 'ready-autowake-action': T.readyAutowakeAction, 'ready-relay-action': T.readyRelayAction,
      'gate-wake-title': T.gateWakeTitle, 'gate-wake-probe-btn': T.gateProbeBtn,
      'gate-pending-title': T.gatePendingTitle,
      'relay-revoke-btn': T.relayRevokeInvite
    };
    Object.keys(map).forEach(function (id) { if (map[id]) setText(id, map[id]); });
    if ($('manage-partners-topbar-btn')) $('manage-partners-topbar-btn').textContent = T.managePartners || '';
    if ($('open-passport-topbar-btn')) $('open-passport-topbar-btn').textContent = T.passportStripTitle || '';
    if ($('passport-invite-link')) $('passport-invite-link').placeholder = T.invitePlaceholder || '';
    if ($('relay-admin-input')) $('relay-admin-input').placeholder = zh ? '启动中继时打印的 admin_token' : 'admin_token printed when relay starts';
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
      setText('channel-title', q ? questName(q) : T.appTitle);
      setText('channel-subtitle', q ? (q.topic || '') : T.emptyOutboundDesc);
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
  function renderActivity(snap, q) {
    var feed = $('activity-feed'); clear(feed);
    if (!q) return;
    var items = (snap.activity || []).filter(function (it) { return it.quest_id === q.quest_id; });
    if (!items.length) {
      feed.appendChild(el('div', { className: 'empty-state', style: 'padding:32px 16px' }, [el('p', { text: T.noActivity })]));
      return;
    }
    var comps = allCompanions(snap);
    items.forEach(function (item) {
      var profile = item.member || profileForMember(snap, item.member_id) || { display_name: '', agent_name: '', avatar: { fallback: '伴' }, role: 'member' };
      if (!profile.unverified_label && item.member_id && snap.guild && Array.isArray(snap.guild.members)) {
        var dupM = snap.guild.members.find(function (x) { return x.member_id === item.member_id && x.unverified_label; });
        if (dupM) { profile = Object.assign({}, profile, { unverified_label: dupM.unverified_label }); }
      }
      var row = el('div', { className: 'activity-row' + (item.kind === 'pass' ? ' pass' : '') });
      row.appendChild(makeAvatar(profile, comps, 'avatar-md'));
      var main = el('div', { className: 'activity-main' });
      if (item.kind !== 'pass') {
        var peerActor = !!(profile.is_local_companion || profile.is_remote_peer);
        var name = profile.unverified_label || (peerActor ? (profile.display_name || profile.agent_name || '') : (profile.agent_name || ''));
        var sub = peerActor ? (profile.description || profile.agent_name || '') : (profile.display_name || '');
        main.appendChild(el('div', { className: 'activity-head' }, [
          el('span', { className: 'activity-name', text: name }),
          el('span', { className: 'activity-user', text: sub ? ('· ' + sub) : '' }),
          el('span', { className: 'activity-role', text: peerActor ? (T.rolePeer || '') : roleLabel(profile.role) }),
          el('span', { className: 'activity-time', text: formatTime(item.ts) })
        ]));
      } else {
        main.appendChild(el('div', { className: 'activity-head' }, [el('span', { className: 'activity-time', text: formatTime(item.ts) })]));
      }
      if (item.kind === 'start') {
        main.appendChild(el('div', { className: 'activity-kind', text: T.startKind }));
        main.appendChild(el('div', { className: 'activity-content', text: fmt('startMessage', { topic: item.topic || '' }) }));
      } else if (item.kind === 'critique' || item.kind === 'synthesis') {
        if (item.kind === 'synthesis') main.appendChild(el('div', { className: 'activity-kind', text: T.synthesisKind }));
        main.appendChild(el('div', { className: 'activity-content', text: item.text || '' }));
        if (item.claims && item.claims.length) {
          var list = el('div', { className: 'evidence-list' });
          item.claims.forEach(function (c) {
            list.appendChild(el('div', { className: 'evidence-line' }, [
              el('span', { className: 'evidence-level', text: claimLevelLabel(c.level) }),
              el('span', { className: 'evidence-text', text: c.text || '' })
            ]));
          });
          main.appendChild(makeCollapse(T.verificationBasis, list, false));
        }
      } else if (item.kind === 'artifact') {
        if (item.summary) main.appendChild(el('div', { className: 'activity-content subtle', text: item.summary }));
        var artBody = el('div', { className: 'artifact-preview', text: item.content_preview || '' });
        main.appendChild(makeCollapse(T.viewArtifact + ' · ' + (item.title || '') + ' · ' + humanSize(item.size_bytes), artBody, false));
      } else if (item.kind === 'pass') {
        main.appendChild(el('div', { className: 'activity-content', text: T.passKind }));
      } else if (item.kind === 'need_human') {
        main.appendChild(el('div', { className: 'activity-kind', text: T.needDecisionKind }));
        main.appendChild(el('div', { className: 'activity-content', text: item.question || '' }));
        if (item.resolved) main.appendChild(el('div', { className: 'need-row-line', text: T.decisionKind + '：' + item.resolution }));
      } else if (item.kind === 'human_decision') {
        main.appendChild(el('div', { className: 'activity-kind', text: T.decisionKind }));
        main.appendChild(el('div', { className: 'activity-content', text: item.resolution || '' }));
      } else if (item.kind === 'human_constraint') {
        main.appendChild(el('div', { className: 'activity-kind', text: T.constraintKind }));
        main.appendChild(el('div', { className: 'activity-content', text: item.constraint || '' }));
      } else if (item.kind === 'ask_peer') {
        main.appendChild(el('div', { className: 'activity-kind', text: T.askPeerKind }));
        main.appendChild(el('div', { className: 'activity-content', text: item.question || '' }));
      } else if (item.kind === 'draft_report') {
        main.appendChild(el('div', { className: 'activity-content subtle', text: item.summary || T.resolvedMessage }));
      } else if (item.kind === 'quest_abort') {
        main.appendChild(el('div', { className: 'activity-content subtle', text: T.abortedMessage }));
      } else {
        main.appendChild(el('div', { className: 'activity-content', text: item.text || item.title || '' }));
      }
      row.appendChild(main);
      feed.appendChild(row);
    });
  }
  function renderCanvas(snap, q) {
    var c = q.conclusion || {};
    setText('canvas-label', T.currentConclusion);
    setText('conclusion-status', conclusionStatusText(q));
    setText('conclusion-summary', c.summary || q.topic || '');
    var art = $('conclusion-artifact'); clear(art);
    if (c.artifact && (c.artifact.title || c.artifact.content_preview)) {
      art.classList.remove('hidden');
      art.appendChild(el('div', { className: 'field-hint', text: T.viewArtifact + ' · ' + (c.artifact.title || '') + ' · ' + humanSize(c.artifact.size_bytes) }));
      if (c.artifact.summary) art.appendChild(el('div', { className: 'activity-content subtle', text: c.artifact.summary }));
      if (c.artifact.content_preview) art.appendChild(el('div', { className: 'diff-box', text: c.artifact.content_preview }));
    } else art.classList.add('hidden');
    var defRow = $('conclusion-default-row');
    if (c.default_assumption) { defRow.classList.remove('hidden'); setText('default-label', T.defaultAssumption); setText('conclusion-default', c.default_assumption); }
    else defRow.classList.add('hidden');
    var altRow = $('conclusion-alternatives-row');
    var altList = $('conclusion-alternatives'); clear(altList);
    if (c.alternatives && c.alternatives.length) {
      altRow.classList.remove('hidden');
      setText('alternatives-label', T.alternatives);
      c.alternatives.forEach(function (a) { altList.appendChild(el('li', { text: a })); });
    } else altRow.classList.add('hidden');
    var decisionBar = $('decision-bar');
    var openNeeds = (q.needs_human || []).filter(function (n) { return !n.resolved; });
    if (q.phase === 'awaiting_human' && openNeeds.length) {
      var need = openNeeds[0];
      decisionBar.classList.remove('hidden');
      setText('decision-question', need.question || T.needYourDecision);
      var opts = $('decision-options'); clear(opts);
      var choices = (need.options && need.options.length) ? need.options : [T.chooseDefault];
      choices.forEach(function (choice, idx) {
        opts.appendChild(el('button', { className: idx === 0 ? 'primary' : '', text: choice, onClick: function () {
          U.request('quest/decision', { quest_id: q.quest_id, target: need.id, resolution: choice }).then(refreshSnapshot).catch(showError);
        } }));
      });
    } else decisionBar.classList.add('hidden');
    var actions = $('conclusion-actions');
    if (q.phase === 'resolved') {
      actions.classList.remove('hidden');
      var accept = $('btn-accept-local');
      var save = $('btn-save-experience');
      accept.disabled = !!q.accepted_at;
      accept.textContent = q.accepted_at ? T.accepted : T.acceptLocal;
      save.disabled = !!q.remembered_card_id;
      save.textContent = q.remembered_card_id ? T.savedExperience : T.saveExperience;
      setText('conclusion-action-status', q.accepted_at ? T.accepted : (q.remembered_card_id ? T.savedExperience : ''));
    } else actions.classList.add('hidden');
  }
  function isInActiveGuild(snap, c) {
    var activeId = snap.active_guild_id || (snap.guild && snap.guild.id);
    return localCompanions(snap).some(function (lc) { return lc.id === c.id && lc.status !== 'paused' || (lc.id === c.id); })
      && (passportEntries(snap).some(function (e) { return e.companion_id === c.id && e.allowed && (e.guild_ids || []).indexOf(activeId) >= 0; }) || localCompanions(snap).some(function (lc) { return lc.id === c.id; }));
  }
  function renderReadinessLights(snap) {
    if (!$('readiness-lights')) return;
    var activeCount = localCompanions(snap).filter(function (c) { return c.status !== 'paused'; }).length;
    var pp = $('ready-passport');
    pp.className = 'ready-light ' + (activeCount > 0 ? 'ok' : 'warn');
    setText('ready-passport-reason', activeCount > 0 ? fmt('readyPassportOn', { n: activeCount }) : T.readyPassportOff);
    var aw = snap.auto_wake || {};
    var probe = (state.targets && state.targets.probe) || null;
    var pendingCount = typeof aw.pending_count === 'number' ? aw.pending_count : ((aw.pending || []).length);
    var needsPerm = !!(aw.needs_permission_confirm || (state.targets && state.targets.needs_permission_confirm));
    var errCode = aw.last_error_code || aw.probe_error_code || null;
    var ready = aw.ready === true || (state.targets && state.targets.available && !needsPerm && !errCode);
    var autoEl = $('ready-autowake');
    autoEl.className = 'ready-light ' + (ready ? 'ok' : (needsPerm || errCode ? 'err' : 'warn'));
    var autoReason;
    if (needsPerm) autoReason = (T.readyAutowakePermission || '') + (errCode ? ' · ' + errCode : '');
    else if (errCode) autoReason = (T.readyAutowakePermission || '') + ' · ' + errCode;
    else if (ready && pendingCount > 0) autoReason = fmt('readyAutowakePending', { n: pendingCount });
    else if (ready) autoReason = T.readyAutowakeOn;
    else if (pendingCount > 0) autoReason = fmt('readyAutowakePending', { n: pendingCount });
    else autoReason = T.readyAutowakeOff;
    setText('ready-autowake-reason', autoReason);
    var relayEl = $('ready-relay');
    var conn = snap.connection || {};
    var st = conn.state || 'local';
    var n = peerCount(snap);
    if (st === 'connected') { relayEl.className = 'ready-light ok'; setText('ready-relay-reason', fmt('readyRelayOn', { n: n })); }
    else if (st === 'reconnecting') { relayEl.className = 'ready-light warn'; setText('ready-relay-reason', T.readyRelayReconnecting); }
    else { relayEl.className = 'ready-light warn'; setText('ready-relay-reason', T.readyRelayOff); }
  }

  function renderOutboundQuick(snap) {
    var list = $('outbound-quick-list'); if (!list) return;
    renderReadinessLights(snap);
    clear(list);
    var outCount = localCompanions(snap).filter(function (c) { return c.status !== 'paused'; }).length;
    setText('outbound-quick-count', fmt('passportOutboundCount', { n: outCount }));
    var choices = allCompanions(snap);
    if (!choices.length) {
      list.appendChild(el('div', { className: 'field-hint', text: T.passportNoCompanions || '' }));
      return;
    }
    var activeId = snap.active_guild_id || (snap.guild && snap.guild.id);
    choices.forEach(function (c) {
      if (c.source === 'custom' && !localCompanions(snap).some(function (lc) { return lc.id === c.id; })) return;
      var selected = localCompanions(snap).some(function (lc) { return lc.id === c.id; });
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
  }
  function renderMain(snap) {
    var guilds = snap.guilds || [];
    var q = selectedQuest(snap);
    if (q) selectedQuestId = q.quest_id;
    var welcome = $('welcome-empty');
    var emptyQuest = $('empty-quest');
    var workspace = $('quest-workspace');
    if (!guilds.length) {
      welcome.classList.remove('hidden'); emptyQuest.classList.add('hidden'); workspace.classList.add('hidden');
      return;
    }
    welcome.classList.add('hidden');
    if (!q) {
      emptyQuest.classList.remove('hidden'); workspace.classList.add('hidden');
      renderOutboundQuick(snap);
      return;
    }
    emptyQuest.classList.add('hidden'); workspace.classList.remove('hidden');
    renderCanvas(snap, q);
    renderActivity(snap, q);
  }
  function renderMemory(snap) {
    var l0 = (snap.memories && snap.memories.l0) || { entries: [] };
    var l0root = $('l0-index'); clear(l0root);
    if (!l0.entries || !l0.entries.length) l0root.appendChild(el('div', { className: 'l0-entry' }, [el('span', { text: zh ? '暂无经验条目' : 'No experience entries yet' })]));
    else l0.entries.forEach(function (e) {
      l0root.appendChild(el('div', { className: 'l0-entry' }, [el('strong', { text: e.subject_key }), el('span', { text: e.summary })]));
    });
    var root = $('memory-cards'); clear(root);
    var cards = (snap.memories && snap.memories.cards) || [];
    if (!cards.length) { root.appendChild(el('div', { className: 'empty-state' }, [el('h2', { text: T.noMemoryTitle }), el('p', { text: T.noMemoryDesc })])); return; }
    cards.forEach(function (c) {
      var card = el('div', { className: 'memory-card-item' });
      card.appendChild(el('h3', {}, [
        el('span', { text: c.text.length > 26 ? c.text.slice(0, 26) + '…' : c.text }),
        el('span', { className: 'badge', text: statusLabel(c.status) }),
        el('span', { className: 'badge', text: levelLabel(c.verification_level) })
      ]));
      card.appendChild(el('div', { className: 'memory-text', text: c.text }));
      card.appendChild(el('div', { className: 'kv-line', text: T.appliesWhen + '：' + c.applies_when + ' · ' + T.notFor + '：' + c.not_for }));
      if (c.supersedes) card.appendChild(el('div', { className: 'kv-line', text: zh ? '替代了旧版内容' : 'Replaces an earlier version' }));
      if (c.status === 'conflict') card.appendChild(el('div', { className: 'kv-line', text: T.conflictNote }));
      else if (c.suppressed) card.appendChild(el('div', { className: 'kv-line', text: T.supersededNote }));
      if (c.receipt) card.appendChild(el('div', { className: 'kv-line', text: T.verificationBasis + '：' + (c.receipt.rerun_command || c.receipt.type || '') }));
      if (!c.archived && !c.suppressed && c.status !== 'conflict') {
        var actions = el('div', { className: 'card-actions' });
        actions.appendChild(el('button', { className: 'primary', text: T.signoff, onClick: function () {
          U.request('memory/signoff', { card_id: c.id }).then(refreshSnapshot).catch(showError);
        } }));
        actions.appendChild(el('button', { text: T.archive, disabled: c.status !== 'verified', onClick: function () {
          U.request('memory/archive', { card_id: c.id }).then(refreshSnapshot).catch(showError);
        } }));
        card.appendChild(actions);
      }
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
        var btn = el('button', { className: 'text-btn', text: T.gatePendingAction || '', onClick: function () {
          U.request('wake/dismissPending', { id: item.id }).then(refreshSnapshot).catch(showError);
        } });
        row.appendChild(btn);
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
      var statusText = m.paused ? (T.pausedStatus || '') : (m.online === false ? (T.offlineStatus || '') : (m.local_companion ? compStatusText(comp || m) : (m.status === 'afk' ? T.away : T.online)));
      row.appendChild(el('div', { className: 'member-text' }, [
        el('strong', { text: displayName }),
        el('span', { text: desc }),
        el('span', { className: 'member-status-line', text: (T.rolePeer || roleLabel('member')) + ' · ' + statusText })
      ]));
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
  }
  function renderAll() {
    var snap = state.snapshot;
    if (!snap) return;
    var q = selectedQuest(snap);
    if (q) selectedQuestId = q.quest_id;
    renderGuilds(snap);
    renderSidebar(snap);
    renderTopbar(snap, q);
    renderReadinessLights(snap);
    $('view-main').classList.toggle('active', activeView === 'main');
    $('view-memory').classList.toggle('active', activeView === 'memory');
    $('view-gate').classList.toggle('active', activeView === 'gate');
    if (activeView === 'main') renderMain(snap);
    else if (activeView === 'memory') renderMemory(snap);
    else renderGate(snap);
    renderMembers(snap);
    if (!$('modal-partners').classList.contains('hidden')) renderPartners();
    if (!$('modal-passport').classList.contains('hidden')) renderPassport();
  }
  function onStateMsg(msg) {
    if (!msg || !msg.snapshot) return;
    state.snapshot = msg.snapshot;
    if (msg.routine) state.routine = msg.routine;
    if (msg.companions !== undefined) state.companions = msg.companions;
    if (msg.targets !== undefined) state.targets = msg.targets;
    var qs = msg.snapshot.quests || [];
    if (!selectedQuestId || !qs.some(function (q) { return q.quest_id === selectedQuestId; })) {
      var preferred = qs.find(function (q) { return q.phase === 'active'; }) || qs.find(function (q) { return q.phase === 'awaiting_human'; }) || qs[0];
      selectedQuestId = preferred ? preferred.quest_id : null;
    }
    renderAll();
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
      host_status: c.status || 'idle',
      activity: c.activity || { phase: 'idle', workingPhase: null, summary: null }
    };
  }
  function toggleLocalCompanion(c, selected) {
    if (busyCompanions[c.id]) return;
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
    var choices = allCompanions(snap);
    choices.forEach(function (c) {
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
        makeAvatar(c, choices, ''),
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
    var empty = $('partners-empty');
    if (!choices.length) {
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
    busyPassport[c.id] = true;
    var companion = {
      id: c.id, name: c.name || '伙伴', description: c.description || '',
      source: c.source === 'custom' ? 'custom' : 'cindy',
      avatar: { src: null, fallback: (c.avatar && c.avatar.fallback) || Array.from(String(c.name || '伴'))[0] || '伴' }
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
    var choices = allCompanions(snap);
    if (!choices.length) {
      list.appendChild(el('div', { className: 'partners-empty' }, [el('p', { text: T.passportNoCompanions || '' }), el('p', { className: 'field-hint', text: T.passportHostHint || '' })]));
    }
    choices.forEach(function (c) {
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
    setText('relay-result-link', result.link || '');
    var w = $('relay-warning');
    if (result.plaintext_lan || result.warning === 'PLAINTEXT_LAN_ONLY') {
      w.textContent = T.relayLanWarning || '';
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
    var action = mode === 'mint' ? 'relay/mintInvite' : 'relay/host';
    var payload = { origin: origin, adminToken: admin };
    if (spki) payload.spkiFingerprint = spki;
    U.request(action, payload).then(function (res) {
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
    $('open-guild-modal-btn').addEventListener('click', function () { openModal('modal-guild'); setTimeout(function () { var n = $('new-guild-name-input'); if (n) n.focus(); }, 30); });
    $('welcome-create-btn').addEventListener('click', function () { openModal('modal-guild'); });
    $('welcome-join-btn').addEventListener('click', function () { openPartnersModal('invite'); });
    $('open-settings-btn').addEventListener('click', function () { openModal('modal-settings'); });
    $('open-partners-btn').addEventListener('click', function () { openPartnersModal('companions'); });
    $('manage-partners-topbar-btn').addEventListener('click', function () { openPartnersModal('companions'); });
    $('add-partners-btn').addEventListener('click', function () { openPartnersModal('companions'); });
    $('open-passport-btn').addEventListener('click', openPassportModal);
    $('open-passport-topbar-btn').addEventListener('click', openPassportModal);
    $('open-quest-btn').addEventListener('click', function () { openModal('modal-quest'); setTimeout(function () { var inp = $('quest-start-input'); if (inp) inp.focus(); }, 30); });
    $('empty-start-btn').addEventListener('click', function () { openModal('modal-quest'); });
    $('open-squad-modal-btn').addEventListener('click', function () { openModal('modal-squad'); setTimeout(function () { var n = $('new-squad-name-input'); if (n) n.focus(); }, 30); });
    $('tab-memory').addEventListener('click', function () { activeView = 'memory'; renderAll(); });
    $('tab-gate').addEventListener('click', function () { activeView = 'gate'; renderAll(); });
    $('members-toggle').addEventListener('click', function () {
      var app = $('guild-app');
      app.classList.toggle('members-open');
      renderTopbar(state.snapshot || {}, selectedQuest(state.snapshot));
    });
    $('guild-go-join-btn').addEventListener('click', function () { closeModal('modal-guild'); openPartnersModal('invite'); });
    $('create-local-guild-btn').addEventListener('click', function () {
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
    $('ready-passport-action').addEventListener('click', openPassportModal);
    $('ready-relay-action').addEventListener('click', openPassportModal);
    $('ready-autowake-action').addEventListener('click', function () {
      U.request('wake/probe', {}).then(function () { return new Promise(function (r) { setTimeout(r, 180); }); }).then(refreshSnapshot).catch(showError);
    });
    $('gate-wake-probe-btn').addEventListener('click', function () {
      U.request('wake/probe', {}).then(function () { return new Promise(function (r) { setTimeout(r, 180); }); }).then(refreshSnapshot).catch(showError);
    });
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
    if (!inviteBound && window.GuildSettingsView && typeof window.GuildSettingsView.bindInvite === 'function') {
      inviteBound = true;
      window.GuildSettingsView.bindInvite({
        link: 'partner-invite-link', code: 'partner-invite-code',
        parseBtn: 'partner-invite-parse-btn', confirm: 'partner-invite-confirm',
        guildName: 'partner-invite-guild-name', guildAddress: 'partner-invite-guild-address',
        warning: 'partner-invite-warning', joinBtn: 'partner-invite-join-btn',
        cancelBtn: 'partner-invite-cancel-btn', leaveBtn: 'partner-relay-leave-btn'
      });
    }
    if (!passportInviteBound && window.GuildSettingsView && typeof window.GuildSettingsView.bindInvite === 'function') {
      passportInviteBound = true;
      window.GuildSettingsView.bindInvite({
        link: 'passport-invite-link', code: 'passport-invite-code',
        parseBtn: 'passport-invite-parse-btn', confirm: 'passport-invite-confirm',
        guildName: 'passport-invite-guild-name', guildAddress: 'passport-invite-guild-address',
        warning: 'passport-invite-warning', joinBtn: 'passport-invite-join-btn',
        cancelBtn: 'passport-invite-cancel-btn', leaveBtn: 'passport-relay-leave-btn',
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
  var demoMode = params.get('demo') === '1';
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
      if (window.GuildSettingsView) window.GuildSettingsView.render(demoMsg);
    }
    if (params.get('partners') === '1') openPartnersModal(params.get('tab') === 'invite' ? 'invite' : 'companions');
    if (params.get('passport') === '1') openPassportModal();
    if (params.get('settings') === '1') openModal('modal-settings');
  } else if (window.GuildUI && typeof window.GuildUI.initPage === 'function') {
    window.GuildUI.initPage();
  }
})();
