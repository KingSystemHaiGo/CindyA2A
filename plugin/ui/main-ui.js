'use strict';
(function () {
  var U = window.GuildUI;
  var zh = U.isZh();
  var TEXT = window.GuildText;
  var T = TEXT[zh ? 'zh' : 'en'];
  window.__guildTextKeys = { zh: Object.keys(TEXT.zh), en: Object.keys(TEXT.en) };
  var state = { snapshot: null, routine: {}, companions: null };
  var selectedQuestId = null;
  var activeView = 'main';
  var collapsedSquads = {};
  var constraintMode = 'constraint';
  var demoMode = false;

  function $(id) { return document.getElementById(id); }
  function setText(id, text) { var n = $(id); if (n) n.textContent = text; }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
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
      else if (k === 'open') node.open = !!attrs[k];
      else if (k.indexOf('on') === 0 && typeof attrs[k] === 'function') node.addEventListener(k.slice(2), attrs[k]);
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
    bar.textContent = msg;
    bar.classList.add('visible');
    setTimeout(function () { bar.classList.remove('visible'); bar.textContent = ''; }, 4500);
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
    if (profile && profile.companion_id && companions) comp = companions.find(function (c) { return c.id === profile.companion_id; });
    if (comp && comp.avatar) av = comp.avatar;
    var src = av && av.src ? av.src : null;
    var fallback = (av && av.fallback) || (profile && (profile.agent_name || profile.display_name)) || '伙';
    var node = el('span', { className: 'avatar ' + (sizeClass || '') });
    if (src && src.indexOf('data:image/') === 0) node.appendChild(el('img', { src: src, alt: 'avatar' }));
    else node.textContent = Array.from(String(fallback))[0] || '伙';
    return node;
  }
  function companionsFromMsg() {
    if (state.companions && Array.isArray(state.companions.companions)) return state.companions.companions;
    if (state.snapshot && Array.isArray(state.snapshot.companions)) return state.snapshot.companions;
    return [];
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
    var text = q ? (q.topic || (q.conclusion && q.conclusion.summary) || (q.draft && q.draft.goal) || T.newCollab) : T.appTitle;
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
  function renderGuilds(snap) {
    var rail = $('guild-rail-list'); clear(rail);
    var guilds = snap.guilds || [];
    guilds.forEach(function (g) {
      var active = g.id === (snap.active_guild_id || (snap.guild && snap.guild.id));
      var btn = el('button', {
        className: 'guild-icon' + (active ? ' active' : ''), title: g.name,
        onClick: function () {
          if (active) return;
          U.request('guild/switch', { guild_id: g.id }).then(function (res) {
            if (res && res.snapshot) onStateMsg({ type: 'state', snapshot: res.snapshot, routine: state.routine, companions: state.companions });
          }).catch(showError);
        }
      }, [el('span', { text: guildInitial(g.name) })]);
      btn.appendChild(el('span', { className: 'conn-pip ' + (g.connection === 'connected' ? 'connected' : (g.connection === 'local' ? 'local' : '')) }));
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
    var conn = snap.connection || {};
    var connState = conn.state || meta.connection || 'disconnected';
    setText('connection-label', connState === 'connected' ? T.connected : connState === 'local' ? T.localMode : connState === 'saved' ? T.savedRelay : T.disconnected);
    $('connection-dot').className = 'conn-dot ' + (connState === 'connected' ? 'connected' : connState === 'local' ? 'local' : '');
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
      block.appendChild(el('button', { className: 'squad-head', onClick: function () {
        collapsedSquads[squad.id] = !collapsedSquads[squad.id];
        block.classList.toggle('collapsed');
      } }, [el('span', { className: 'squad-caret', text: '▾' }), el('span', { text: squad.name })]));
      var channels = el('div', { className: 'squad-channels' });
      quests.filter(function (q) { return (q.squad_id || squads[0].id) === squad.id; }).forEach(function (q) {
        var active = activeView === 'main' && selectedQuestId === q.quest_id;
        var channelBtn = el('button', { className: 'channel-item' + (active ? ' active' : ''), onClick: function () {
          selectedQuestId = q.quest_id; activeView = 'main'; renderAll();
        } }, [
          el('span', { className: 'channel-icon', text: '#' }),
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
    var localId = snap.identity && snap.identity.member_id;
    var profile = profileForMember(snap, localId) || { display_name: '', agent_name: '', companion_id: null, avatar: { fallback: '我' } };
    setText('profile-display-name', profile.display_name || (zh ? '我' : 'Me'));
    setText('profile-agent-name', profile.agent_name || '');
    var pa = $('profile-avatar');
    var newAv = makeAvatar(profile, companionsFromMsg(), 'avatar-sm');
    if (pa) { newAv.id = 'profile-avatar'; pa.replaceWith(newAv); }
    var isAway = (snap.local_presence || 'active') === 'afk';
    var pbtn = $('presence-toggle');
    pbtn.textContent = isAway ? T.away : T.online;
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
      setText('channel-subtitle', q ? (q.topic || '') : T.emptyNoQuestDesc);
    }
    var cluster = $('members-avatar-cluster'); clear(cluster);
    var members = ((snap.guild && snap.guild.members) || []).filter(function (m) { return !m.revoked; }).slice(0, 4);
    var profiles = snap.profiles || {};
    var comps = companionsFromMsg();
    members.forEach(function (m) {
      cluster.appendChild(makeAvatar(profiles[m.member_id] || m.profile || { avatar: { fallback: '伴' } }, comps, 'avatar-sm'));
    });
    var isOpen = $('guild-app').classList.contains('members-open');
    setText('members-toggle-label', fmt('membersCount', { n: ((snap.guild && snap.guild.members) || []).length }));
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
    items.forEach(function (item) {
      var profile = item.member || profileForMember(snap, item.member_id) || { display_name: '', agent_name: '', avatar: { fallback: '伴' }, role: 'member' };
      var row = el('div', { className: 'activity-row' + (item.kind === 'pass' ? ' pass' : '') });
      row.appendChild(makeAvatar(profile, companionsFromMsg(), 'avatar-md'));
      var main = el('div', { className: 'activity-main' });
      if (item.kind !== 'pass') {
        main.appendChild(el('div', { className: 'activity-head' }, [
          el('span', { className: 'activity-name', text: profile.agent_name || '' }),
          el('span', { className: 'activity-user', text: '· ' + (profile.display_name || '') }),
          el('span', { className: 'activity-role', text: roleLabel(profile.role) }),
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
          var details = el('details', { className: 'evidence-details' });
          details.appendChild(el('summary', { text: T.verificationBasis }));
          var list = el('div', { className: 'evidence-list' });
          item.claims.forEach(function (c) {
            list.appendChild(el('div', { className: 'evidence-line' }, [
              el('span', { className: 'evidence-level', text: claimLevelLabel(c.level) }),
              el('span', { className: 'evidence-text', text: c.text || '' })
            ]));
          });
          details.appendChild(list);
          main.appendChild(details);
        }
      } else if (item.kind === 'artifact') {
        var det = el('details', { className: 'artifact-details' });
        det.appendChild(el('summary', { text: T.viewArtifact + ' · ' + (item.title || '') + ' · ' + humanSize(item.size_bytes) }));
        if (item.summary) main.appendChild(el('div', { className: 'activity-content subtle', text: item.summary }));
        if (item.content_preview) det.appendChild(el('div', { className: 'artifact-preview', text: item.content_preview }));
        main.appendChild(det);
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
      var det = el('details', { open: true });
      det.appendChild(el('summary', { text: T.viewArtifact + ' · ' + (c.artifact.title || '') + ' · ' + humanSize(c.artifact.size_bytes) }));
      if (c.artifact.summary) det.appendChild(el('div', { className: 'activity-content subtle', text: c.artifact.summary }));
      if (c.artifact.content_preview) det.appendChild(el('div', { className: 'diff-box', text: c.artifact.content_preview }));
      art.appendChild(det);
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
          U.request('quest/decision', { quest_id: q.quest_id, target: need.id, resolution: choice }).catch(showError);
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
  function renderMain(snap) {
    var guilds = snap.guilds || [];
    var qs = snap.quests || [];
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
      if (c.supersedes) card.appendChild(el('div', { className: 'kv-line', text: c.supersedes === '旧版护盾规则' ? (zh ? '替代了旧版内容' : 'Replaces an earlier version') : (zh ? '已由新版本替代之前的内容' : 'Replaces an earlier version') }));
      if (c.status === 'conflict') card.appendChild(el('div', { className: 'kv-line', text: T.conflictNote }));
      else if (c.suppressed) card.appendChild(el('div', { className: 'kv-line', text: T.supersededNote }));
      if (c.receipt) card.appendChild(el('div', { className: 'kv-line', text: T.verificationBasis + '：' + (c.receipt.rerun_command || c.receipt.type || '') }));
      if (!c.archived && !c.suppressed && c.status !== 'conflict') {
        var actions = el('div', { className: 'card-actions' });
        actions.appendChild(el('button', { className: 'primary', text: T.signoff, onClick: function () {
          U.request('memory/signoff', { card_id: c.id }).catch(showError);
        } }));
        actions.appendChild(el('button', { text: T.archive, disabled: c.status !== 'verified', onClick: function () {
          U.request('memory/archive', { card_id: c.id }).catch(showError);
        } }));
        card.appendChild(actions);
      }
      root.appendChild(card);
    });
  }
  function renderGate(snap) {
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
          U.request('adopt/confirm', { proposal_id: p.id, checked: cb.checked }).catch(showError);
        } });
        cb.addEventListener('change', function () { confirmBtn.disabled = !cb.checked; });
        var rejectBtn = el('button', { text: T.reject, onClick: function () { U.request('adopt/reject', { proposal_id: p.id }).catch(showError); } });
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
  function renderMembers(snap) {
    var profiles = snap.profiles || (snap.guild && snap.guild.member_profiles) || {};
    var members = (snap.guild && snap.guild.members) || [];
    var comps = companionsFromMsg();
    var groups = { online: $('members-online'), thinking: $('members-thinking'), away: $('members-away') };
    Object.keys(groups).forEach(function (k) { clear(groups[k]); });
    var counts = { online: 0, thinking: 0, away: 0 };
    members.forEach(function (m) {
      if (m.revoked) return;
      var p = profiles[m.member_id] || m.profile || { display_name: '', agent_name: '', avatar: { fallback: '伴' }, role: m.role, companion_id: null };
      var comp = p.companion_id ? comps.find(function (c) { return c.id === p.companion_id; }) : null;
      var group = 'online';
      if (m.status === 'afk') group = 'away';
      else if (comp && (comp.status === 'running' || (comp.activity && (comp.activity.phase === 'running' || comp.activity.phase === 'needs-interaction')))) group = 'thinking';
      counts[group]++;
      groups[group].appendChild(el('div', { className: 'member-row' }, [
        makeAvatar(p, comps),
        el('div', { className: 'member-text' }, [
          el('strong', { text: p.agent_name || '' }),
          el('span', { text: (p.display_name || '') + ' · ' + roleLabel(m.role || p.role) })
        ])
      ]));
    });
    setText('member-count-label', fmt('membersCount', { n: members.filter(function (m) { return !m.revoked; }).length }));
    if (!counts.online) groups.online.appendChild(el('div', { className: 'member-empty', text: T.noMembersOnline }));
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
    $('view-main').classList.toggle('active', activeView === 'main');
    $('view-memory').classList.toggle('active', activeView === 'memory');
    $('view-gate').classList.toggle('active', activeView === 'gate');
    if (activeView === 'main') renderMain(snap);
    else if (activeView === 'memory') renderMemory(snap);
    else renderGate(snap);
    renderMembers(snap);
  }
  function onStateMsg(msg) {
    if (!msg || !msg.snapshot) return;
    state.snapshot = msg.snapshot;
    if (msg.routine) state.routine = msg.routine;
    if (msg.companions !== undefined) state.companions = msg.companions;
    var qs = msg.snapshot.quests || [];
    if (!selectedQuestId || !qs.some(function (q) { return q.quest_id === selectedQuestId; })) {
      var preferred = qs.find(function (q) { return q.phase === 'active'; }) || qs.find(function (q) { return q.phase === 'awaiting_human'; }) || qs[0];
      selectedQuestId = preferred ? preferred.quest_id : null;
    }
    if (!state.snapshot.identity || !state.snapshot.identity.member_id) { /* still render skeleton */ }
    renderAll();
  }
  function bind() {
    document.querySelectorAll('.modal-close').forEach(function (btn) { btn.addEventListener('click', function () { closeModal(btn.getAttribute('data-close')); }); });
    document.querySelectorAll('[data-close]').forEach(function (btn) {
      if (btn.classList.contains('modal-close')) return;
      btn.addEventListener('click', function () { closeModal(btn.getAttribute('data-close')); });
    });
    document.querySelectorAll('.modal-backdrop').forEach(function (bd) { bd.addEventListener('click', function (ev) { if (ev.target === bd) bd.classList.add('hidden'); }); });
    $('open-guild-modal-btn').addEventListener('click', function () { openModal('modal-guild'); });
    $('welcome-create-btn').addEventListener('click', function () { openModal('modal-guild'); });
    $('welcome-join-btn').addEventListener('click', function () { openModal('modal-settings'); var inp = $('settings-invite-link'); if (inp) inp.focus(); });
    $('open-invite-btn').addEventListener('click', function () { openModal('modal-settings'); var inp = $('settings-invite-link'); if (inp) inp.focus(); });
    $('open-settings-btn').addEventListener('click', function () { openModal('modal-settings'); });
    $('open-quest-btn').addEventListener('click', function () { openModal('modal-quest'); setTimeout(function () { var inp = $('quest-start-input'); if (inp) inp.focus(); }, 30); });
    $('empty-start-btn').addEventListener('click', function () { openModal('modal-quest'); });
    $('open-squad-modal-btn').addEventListener('click', function () { openModal('modal-squad'); });
    $('tab-memory').addEventListener('click', function () { activeView = 'memory'; renderAll(); });
    $('tab-gate').addEventListener('click', function () { activeView = 'gate'; renderAll(); });
    $('members-toggle').addEventListener('click', function () {
      var app = $('guild-app');
      app.classList.toggle('members-open');
      renderTopbar(state.snapshot || {}, selectedQuest(state.snapshot));
    });
    $('guild-go-join-btn').addEventListener('click', function () { closeModal('modal-guild'); openModal('modal-settings'); setTimeout(function () { var inp = $('settings-invite-link'); if (inp) inp.focus(); }, 30); });
    $('create-local-guild-btn').addEventListener('click', function () {
      var name = $('new-guild-name-input').value.trim();
      if (!name) { showError(new Error(T.inputRequired)); return; }
      U.request('guild/create', { name: name }).then(function (res) {
        closeModal('modal-guild');
        if (res && res.snapshot) onStateMsg({ type: 'state', snapshot: res.snapshot, routine: state.routine, companions: state.companions });
      }).catch(showError);
    });
    $('create-squad-btn').addEventListener('click', function () {
      var name = $('new-squad-name-input').value.trim();
      if (!name) { showError(new Error(T.inputRequired)); return; }
      U.request('squad/create', { name: name }).then(function () {
        $('new-squad-name-input').value = '';
        closeModal('modal-squad');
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
      }).catch(showError);
    });
    $('quest-cancel-btn').addEventListener('click', function () { closeModal('modal-quest'); });
    $('presence-toggle').addEventListener('click', function () {
      var next = (state.snapshot && state.snapshot.local_presence === 'afk') ? 'active' : 'afk';
      U.request('presence/set', { status: next }).catch(showError);
    });
    $('btn-accept-local').addEventListener('click', function () {
      var q = selectedQuest(state.snapshot); if (!q) return;
      U.request('quest/acceptConclusion', { quest_id: q.quest_id }).catch(showError);
    });
    $('btn-save-experience').addEventListener('click', function () {
      var q = selectedQuest(state.snapshot); if (!q) return;
      U.request('quest/rememberConclusion', { quest_id: q.quest_id }).catch(showError);
    });
    $('fallback-save-btn').addEventListener('click', function () {
      var ds = $('fallback-nickname-input').value.trim();
      var an = $('fallback-agent-input').value.trim();
      if (!ds || !an) { showError(new Error(T.inputRequired)); return; }
      U.request('profile/save', { display_name: ds, agent_name: an, avatar: { src: null, fallback: Array.from(an)[0] || '伴' } }).then(function () {
        $('companions-notice').classList.add('hidden');
      }).catch(showError);
    });
    $('companions-retry-btn').addEventListener('click', function () { U.request('companions/refresh', {}).catch(showError); });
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
        U.request('quest/abort', { quest_id: q.quest_id, reason: val }).then(function () { closeModal('modal-constraint'); }).catch(showError);
      } else {
        if (!val) { showError(new Error(T.inputRequired)); return; }
        U.request('quest/constraint', { quest_id: q.quest_id, constraint: val }).then(function () { closeModal('modal-constraint'); }).catch(showError);
      }
    });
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
  if (demoMode) {
    if (params.get('members') === '1') $('guild-app').classList.add('members-open');
    var demoMsg = window.GuildDemoMessage ? window.GuildDemoMessage() : null;
    if (demoMsg) {
      onStateMsg(demoMsg);
      if (window.GuildSettingsView) window.GuildSettingsView.render(demoMsg);
    }
    if (params.get('settings') === '1') openModal('modal-settings');
  } else if (window.GuildUI && typeof window.GuildUI.initPage === 'function') {
    window.GuildUI.initPage();
  }
})();
