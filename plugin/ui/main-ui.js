'use strict';
(function () {
  var U = window.GuildUI;
  var zh = U.isZh();
  var TEXT = window.GuildText;
  var T = TEXT[zh ? 'zh' : 'en'];
  window.__guildTextKeys = { zh: Object.keys(TEXT.zh), en: Object.keys(TEXT.en) };
  var state = { snapshot: null, routine: {}, companions: null };
  var selectedGuildId = null;
  var selectedQuestId = null;
  var activeView = 'quests';
  var collapsedSquads = {};
  var currentDraft = null;
  var questDraftDismissed = false;
  var parsedInvite = null;
  var settingsDirty = false;
  var selectedCompanionId = null;
  var constraintMode = 'constraint';
  var settingsModalDirty = false;
  var demoMode = false;

  function $(id) { return document.getElementById(id); }
  function esc(v) { return String(v == null ? '' : v); }
  function el(tag, attrs, children) {
    var node = document.createElement(tag);
    if (attrs) {
      Object.keys(attrs).forEach(function (k) {
        if (k === 'text') node.textContent = attrs[k];
        else if (k === 'className') node.className = attrs[k];
        else if (k === 'disabled') node.disabled = !!attrs[k];
        else if (k === 'checked') node.checked = !!attrs[k];
        else if (k === 'html') node.innerHTML = attrs[k];
        else if (k.indexOf('on') === 0 && typeof attrs[k] === 'function') node.addEventListener(k.slice(2), attrs[k]);
        else if (attrs[k] !== undefined && attrs[k] !== null) node.setAttribute(k, String(attrs[k]));
      });
    }
    (children || []).forEach(function (c) {
      if (c === null || c === undefined) return;
      node.appendChild(typeof c === 'string' ? document.createTextNode(c) : c);
    });
    return node;
  }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function showError(e) {
    var bar = $('alerts-bar');
    var msg = (e && e.message) ? e.message : String(e || T.errorGeneric);
    bar.textContent = msg;
    bar.classList.add('visible');
    bar.dataset.errorLock = '1';
    setTimeout(function () {
      if (bar.dataset.errorLock === '1') { bar.dataset.errorLock = ''; renderAlerts(state.snapshot); }
    }, 5000);
  }
  function openModal(id) { var m = $(id); if (m) m.classList.remove('hidden'); }
  function closeModal(id) { var m = $(id); if (m) m.classList.add('hidden'); }
  function applyI18n() {
    document.documentElement.lang = zh ? 'zh-CN' : 'en';
    document.querySelector('#tab-memory .channel-name').textContent = T.memory;
    document.querySelector('#tab-gate .channel-name').textContent = T.gate;
    document.getElementById('open-quest-btn').textContent = T.newQuest;
    document.getElementById('open-invite-btn').title = T.createGuild;
    document.getElementById('open-guild-modal-btn').title = T.createGuild;
    document.getElementById('open-settings-btn').title = T.settingsTitle;
    document.getElementById('presence-toggle').textContent = T.online;
    document.getElementById('btn-constraint-modal').textContent = T.addConstraint;
    document.getElementById('btn-abort-modal').textContent = T.abort;
    document.querySelector('.spectator-note span:last-child').textContent = T.spectator;
    document.querySelector('#modal-quest h2').textContent = T.draftTitle;
    document.querySelector('label[for="quest-draft-input"]').textContent = T.draftLabel;
    document.getElementById('quest-draft-btn').textContent = T.draftBtn;
    document.getElementById('anchor-confirm-btn').textContent = T.confirmAnchor;
    document.getElementById('anchor-cancel-btn').textContent = T.cancel;
    document.getElementById('guild-modal-title').textContent = T.createGuild;
    document.querySelector('#modal-guild .modal-section h3').textContent = T.createGuild;
    document.getElementById('create-local-guild-btn').textContent = T.createLocal;
    document.querySelectorAll('#modal-guild .modal-section h3')[1].textContent = T.joinTitle;
    document.getElementById('parse-invite-btn').textContent = T.parseInvite;
    document.getElementById('join-relay-btn').textContent = T.joinRelay;
    document.getElementById('leave-relay-btn').textContent = T.leaveRelay;
    document.getElementById('relay-pinned-info').textContent = T.relayNotPinned;
    document.querySelector('label[for="confirm-origin-input"]').textContent = T.originTyped;
    document.querySelector('#modal-settings h2').textContent = T.settingsTitle;
    document.getElementById('save-profile-btn').textContent = T.saveProfile;
    document.getElementById('save-settings-btn').textContent = T.saveSettings;
    document.querySelector('#tech-details summary').textContent = T.techSummary;
    document.getElementById('companions-retry-btn').textContent = T.retryCompanions;
    document.getElementById('fallback-save-btn').textContent = T.saveProfile;
    document.getElementById('constraint-submit-btn').textContent = T.constraintSubmit;
    document.querySelector('#modal-squad h2').textContent = T.squads;
    document.getElementById('create-squad-btn').textContent = T.createLocal;
    document.getElementById('btn-constraint-modal').textContent = T.addConstraint;
    document.getElementById('btn-abort-modal').textContent = T.abort;
    var l0title = document.querySelector('#view-memory .card-head h2'); if (l0title) l0title.textContent = T.l0Title;
    var l0meta = document.getElementById('l0-meta'); if (l0meta) l0meta.textContent = T.l0Meta;
    var artHead = document.querySelector('#view-gate .artifacts-card .card-head h2'); if (artHead) artHead.textContent = T.artifactsTitle;
  }
  function roleLabel(role) { return role === 'founder' ? T.founder : role === 'admin' ? T.admin : T.member; }
  function formatTime(ts) {
    if (!ts) return '';
    var diff = Math.max(0, Date.now() - ts);
    if (diff < 5000) return zh ? '刚刚' : 'just now';
    if (diff < 60000) return zh ? Math.floor(diff / 1000) + ' 秒前' : Math.floor(diff / 1000) + 's ago';
    if (diff < 3600000) return zh ? Math.floor(diff / 60000) + ' 分钟前' : Math.floor(diff / 60000) + 'm ago';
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
  function makeAvatar(profile, companions, sizeClass) {
    var av = profile && profile.avatar ? profile.avatar : null;
    var comp = null;
    if (profile && profile.companion_id && companions) comp = companions.find(function (c) { return c.id === profile.companion_id; });
    if (comp && comp.avatar) av = comp.avatar;
    var src = av && av.src ? av.src : null;
    var fallback = (av && av.fallback) || (profile && (profile.agent_name || profile.display_name)) || '伙';
    var node = el('span', { className: 'avatar ' + (sizeClass || '') });
    if (src && src.indexOf('data:image/') === 0) {
      node.appendChild(el('img', { src: src, alt: 'avatar' }));
    } else {
      node.textContent = Array.from(String(fallback))[0] || '伙';
    }
    return node;
  }
  function companionFor(profile, companions) {
    if (!profile || !profile.companion_id || !companions) return null;
    return companions.find(function (c) { return c.id === profile.companion_id; }) || null;
  }
  function profileForMember(snap, memberId) {
    if (!snap) return null;
    if (snap.profiles && snap.profiles[memberId]) return snap.profiles[memberId];
    var m = ((snap.guild && snap.guild.members) || []).find(function (x) { return x.member_id === memberId; });
    return (m && m.profile) || null;
  }
  function companionsFromMsg() {
    if (state.companions && Array.isArray(state.companions.companions)) return state.companions.companions;
    if (state.snapshot && Array.isArray(state.snapshot.companions)) return state.snapshot.companions;
    return [];
  }
  function selectedQuest(snap) {
    if (!snap) return null;
    var qs = snap.quests || [];
    return qs.find(function (q) { return q.quest_id === selectedQuestId; }) || qs[0] || null;
  }
  function questChannelName(q) {
    var text = (q.anchor && q.anchor.goal) || (q.draft && q.draft.goal) || (zh ? '新攻坚' : 'New quest');
    return Array.from(String(text)).slice(0, 18).join('');
  }
  function phaseInfo(q) {
    if (q.phase === 'blind_commit' || q.phase === 'blind_reveal') return { label: T.phaseBlind, cls: 'blind' };
    if (q.phase === 'critique') return { label: T.phaseCritique, cls: 'critique' };
    if (q.phase === 'awaiting_human' || q.phase === 'draft_report' || q.phase === 'frozen') return { label: T.phaseHuman, cls: 'human' };
    if (q.phase === 'ready_for_adopt' || q.phase === 'closed') return { label: T.phaseDone, cls: 'done' };
    if (q.phase === 'aborted') return { label: zh ? '已急停' : 'Aborted', cls: 'human' };
    return { label: T.phaseDraft, cls: '' };
  }
  function renderGuilds(snap) {
    var rail = $('guild-rail-list');
    clear(rail);
    var guilds = snap.guilds || [{ id: snap.active_guild_id || (snap.guild && snap.guild.id) || 'local', name: (snap.guild && snap.guild.name) || T.title, connection: (snap.connection && snap.connection.state) || 'local', unread: snap.unread_count || 0 }];
    guilds.forEach(function (g) {
      var active = g.id === (snap.active_guild_id || (snap.guild && snap.guild.id));
      var btn = el('button', {
        className: 'guild-icon' + (active ? ' active' : ''),
        title: g.name,
        onClick: function () {
          if (active) return;
          U.request('guild/switch', { guild_id: g.id }).then(function (res) {
            if (res && res.snapshot) render({ type: 'state', snapshot: res.snapshot, routine: state.routine, companions: state.companions });
          }).catch(showError);
        }
      }, [el('span', { text: guildInitial(g.name) })]);
      var pip = el('span', { className: 'conn-pip ' + (g.connection === 'connected' ? 'connected' : (g.connection === 'local' ? 'local' : '')) });
      btn.appendChild(pip);
      if (g.unread > 0) btn.appendChild(el('span', { className: 'unread-pip', text: g.unread > 9 ? '9+' : String(g.unread) }));
      rail.appendChild(btn);
    });
  }
  function renderHeaderAndSquads(snap) {
    var g = snap.guild || {};
    var activeId = snap.active_guild_id || g.id;
    var guildMeta = (snap.guilds || []).find(function (x) { return x.id === activeId; }) || {};
    var guildName = g.name || guildMeta.name || T.title;
    $('active-guild-name').textContent = guildName;
    $('active-guild-mark').textContent = guildInitial(guildName);
    var conn = snap.connection || {};
    var connState = conn.state || guildMeta.connection || 'disconnected';
    var connLabel = connState === 'connected' ? T.connectedMode : (connState === 'local' ? T.localMode : (connState === 'saved' ? T.savedMode : T.disconnectedMode));
    $('connection-label').textContent = connLabel;
    $('connection-dot').className = 'conn-dot ' + (connState === 'connected' ? 'connected' : (connState === 'local' ? 'local' : ''));
    $('relay-pinned-info').textContent = conn.relay_origin ? ((zh ? '当前固定中继：' : 'Pinned relay: ') + conn.relay_origin) : T.relayNotPinned;

    var squads = (g.squads || guildMeta.squads || [{ id: 'sq_default', name: '核心小组' }]);
    var squadRoot = $('squad-list');
    clear(squadRoot);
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
      } }, [el('span', { className: 'squad-caret', text: '▾' }), el('span', { text: squad.name })]);
      block.appendChild(head);
      var channels = el('div', { className: 'squad-channels' });
      var squadQuests = quests.filter(function (q) { return (q.squad_id || squads[0].id) === squad.id; });
      squadQuests.forEach(function (q) {
        var pi = phaseInfo(q);
        var item = el('button', {
          className: 'channel-item' + (selectedQuestId === q.quest_id ? ' active' : ''),
          onClick: function () { selectedQuestId = q.quest_id; activeView = 'quests'; renderState(); }
        }, [
          el('span', { className: 'channel-icon', text: '#' }),
          el('span', { className: 'channel-name', text: questChannelName(q) }),
          el('span', { className: 'phase-badge ' + pi.cls, text: pi.label })
        ]);
        channels.appendChild(item);
      });
      if (!squadQuests.length) channels.appendChild(el('div', { className: 'member-empty', text: zh ? '暂无攻坚频道' : 'No quest channels yet' }));
      block.appendChild(channels);
      squadRoot.appendChild(block);
    });
    $('memory-count').textContent = String((snap.memories && snap.memories.cards || []).length);
    $('proposal-count').textContent = String((snap.proposals || []).filter(function (p) { return p.status === 'pending'; }).length);
    $('tab-memory').classList.toggle('active', activeView === 'memory');
    $('tab-gate').classList.toggle('active', activeView === 'gate');
    // profile strip
    var localId = snap.identity && snap.identity.member_id;
    var profile = profileForMember(snap, localId) || { display_name: zh ? '我' : 'Me', agent_name: T.profileFallback, avatar: { fallback: '我' }, companion_id: null };
    $('profile-display-name').textContent = profile.display_name;
    $('profile-agent-name').textContent = profile.agent_name;
    var pa = $('profile-avatar'); clear(pa);
    var av = makeAvatar(profile, companionsFromMsg(), 'avatar-sm');
    pa.replaceWith(av);
    av.id = 'profile-avatar';
    var presenceBtn = $('presence-toggle');
    var isAfk = (snap.local_presence || 'active') === 'afk';
    presenceBtn.textContent = isAfk ? T.afk : T.online;
    presenceBtn.classList.toggle('afk', isAfk);
  }
  function renderAlerts(snap) {
    if (!snap) return;
    var bar = $('alerts-bar');
    if (bar.dataset.errorLock === '1') return;
    var a = snap.alerts || {};
    var lines = [];
    if (a.frozen) lines.push((zh ? '议题已冻结：' : 'Guild frozen: ') + (a.freeze_reason || 'equivocation'));
    if (a.withhold_suspect && a.withhold_suspect.length) lines.push((zh ? '检测到中继疑似藏包，已自动请求补齐。' : 'Possible relay withholding detected; catching up.'));
    if (a.equivocation && a.equivocation.length) lines.push((zh ? '检测到同序号双签名分叉证据，相关议题已冻结待人工裁决。' : 'Equivocation evidence detected; related quest frozen for human review.'));
    if (a.gap_detected && a.gap_detected.length) lines.push((zh ? '部分历史事件存在缺口，正在补齐。' : 'History gap detected; catching up.'));
    if (lines.length) { bar.textContent = lines.join('\n'); bar.classList.add('visible'); }
    else { bar.textContent = ''; bar.classList.remove('visible'); }
  }
  function renderHourglass(snap, q) {
    var segs = ['seg-divergence', 'seg-falsification', 'seg-convergence'].map(function (id) { return $(id); });
    var stage = q && q.stage;
    if (!q || !q.anchor) {
      $('hourglass-stage').textContent = T.stageWaiting;
      $('hourglass-round').textContent = '';
      segs.forEach(function (s) { s.classList.remove('active'); });
      return;
    }
    var activeIdx = stage === 'divergence' ? 0 : stage === 'falsification' ? 1 : stage === 'convergence' ? 2 : -1;
    segs.forEach(function (s, i) { s.classList.toggle('active', i === activeIdx); });
    $('hourglass-stage').textContent = stage === 'divergence' ? T.stageDivergence : stage === 'falsification' ? T.stageFalsification : stage === 'convergence' ? T.stageConvergence : (q.phase === 'awaiting_human' ? T.phaseHuman : T.stageWaiting);
    $('hourglass-round').textContent = q.round_budget ? ((zh ? '第 ' : 'Round ') + Math.max(1, q.rounds_used || 0) + ' / ' + q.round_budget) : '';
  }
  function claimEl(claim) {
    var level = claim.level || 'SPECULATION';
    return el('div', { className: 'claim-item' }, [
      el('span', { className: 'level-badge ' + level, text: level }),
      el('span', { text: claim.text || '' })
    ]);
  }
  function activityCard(item, snap) {
    var companions = companionsFromMsg();
    var profile = item.member || profileForMember(snap, item.member_id) || { display_name: zh ? '成员' : 'Member', agent_name: zh ? '伙伴' : 'Partner', avatar: { fallback: '伙' }, role: 'member' };
    var card = el('article', { className: 'activity-card ' + (item.kind || '').replace(/_/g, '-') });
    card.appendChild(makeAvatar(profile, companions, 'avatar-lg'));
    var main = el('div', { className: 'activity-main' });
    var head = el('div', { className: 'activity-head' }, [
      el('span', { className: 'activity-name', text: profile.agent_name || T.profileFallback }),
      el('span', { className: 'activity-user', text: '· ' + (profile.display_name || (zh ? '成员' : 'Member')) }),
      el('span', { className: 'role-badge ' + (profile.role || 'member'), text: roleLabel(profile.role) }),
      el('span', { className: 'activity-time', text: formatTime(item.ts) })
    ]);
    main.appendChild(head);
    if (item.kind === 'blind_commit') {
      main.appendChild(el('div', { className: 'activity-title' }, [el('span', { className: 'lock-icon', text: '🔒' }), el('span', { text: T.blindCommitTitle })]));
      main.appendChild(el('div', { className: 'activity-text muted', text: T.blindCommitBody }));
    } else if (item.kind === 'blind_reveal') {
      main.appendChild(el('div', { className: 'activity-title', text: '✦ ' + T.blindRevealTitle }));
      main.appendChild(el('div', { className: 'activity-text', text: item.content || '' }));
    } else if (item.kind === 'blind_unlocked') {
      main.appendChild(el('div', { className: 'activity-title', text: T.blindUnlockedTitle }));
    } else if (item.kind === 'critique' || item.kind === 'synthesis') {
      main.appendChild(el('div', { className: 'activity-title', text: item.kind === 'critique' ? T.critiqueTitle : T.synthesisTitle }));
      main.appendChild(el('div', { className: 'activity-text', text: item.text || '' }));
      if (item.claims && item.claims.length) {
        var claims = el('div', { className: 'claims' });
        item.claims.forEach(function (c) { claims.appendChild(claimEl(c)); });
        main.appendChild(claims);
      }
    } else if (item.kind === 'pass') {
      main.appendChild(el('div', { className: 'activity-text', text: T.passPrefix + ' · ' + (item.note || '') }));
    } else if (item.kind === 'need_human') {
      main.appendChild(el('div', { className: 'activity-title', text: T.needHuman }));
      main.appendChild(el('div', { className: 'activity-text', text: item.question || '' }));
      if (item.resolved) {
        main.appendChild(el('div', { className: 'need-resolved', text: T.resolved + '：' + (item.resolution || '') }));
      } else {
        var input = el('input', { placeholder: zh ? '输入你的拍板结论' : 'Type your decision' });
        var btn = el('button', { className: 'mini-primary', text: T.decide, onClick: function () {
          var val = input.value.trim();
          if (!val) { showError(new Error(T.inputRequired)); return; }
          U.request('quest/decision', { quest_id: item.quest_id, target: item.need_id, resolution: val }).catch(showError);
        } });
        main.appendChild(el('div', { className: 'need-inline' }, [input, btn]));
      }
    } else if (item.kind === 'human_decision') {
      main.appendChild(el('div', { className: 'activity-title', text: T.decisionTitle }));
      main.appendChild(el('div', { className: 'activity-text', text: item.resolution || '' }));
    } else if (item.kind === 'human_constraint') {
      main.appendChild(el('div', { className: 'activity-title', text: T.constraintTitleCard }));
      main.appendChild(el('div', { className: 'activity-text', text: item.constraint || '' }));
    } else if (item.kind === 'artifact') {
      var summary = el('summary');
      summary.appendChild(el('span', { text: '📎 ' + (item.title || T.artifactTitle) }));
      summary.appendChild(el('span', { className: 'muted', text: ' · ' + humanSize(item.size_bytes) }));
      if (item.summary) summary.appendChild(el('span', { className: 'muted', text: ' · ' + item.summary }));
      var details = el('details', { className: 'artifact-details' }, [summary]);
      if (item.content_preview) details.appendChild(el('div', { className: 'artifact-preview', text: item.content_preview }));
      main.appendChild(details);
    } else if (item.kind === 'ask_peer') {
      var targetProfile = profileForMember(snap, item.to_member_id);
      main.appendChild(el('div', { className: 'activity-title', text: T.askTitle + ' · ' + ((targetProfile && targetProfile.agent_name) || (zh ? '伙伴' : 'Partner')) }));
      main.appendChild(el('div', { className: 'activity-text', text: item.question || '' }));
    } else if (item.kind === 'draft_report') {
      main.appendChild(el('div', { className: 'activity-title', text: T.draftReportTitle }));
      main.appendChild(el('div', { className: 'activity-text', text: item.summary || '' }));
    } else if (item.kind === 'quest_abort') {
      main.appendChild(el('div', { className: 'activity-title', text: zh ? '议题已急停' : 'Quest aborted' }));
      main.appendChild(el('div', { className: 'activity-text', text: item.reason || '' }));
    } else {
      main.appendChild(el('div', { className: 'activity-title', text: item.title || item.kind || '' }));
      if (item.text || item.content) main.appendChild(el('div', { className: 'activity-text', text: item.text || item.content }));
    }
    card.appendChild(main);
    return card;
  }
  function renderStage(snap) {
    var q = selectedQuest(snap);
    if (q) selectedQuestId = q.quest_id;
    $('channel-title').textContent = q ? questChannelName(q) : T.title;
    $('channel-goal').textContent = q && q.anchor ? q.anchor.goal : (zh ? '选择或发起一个攻坚频道，伙伴们会自动协作。' : 'Pick or start a quest channel and partners will collaborate.');
    var badges = $('channel-badges'); clear(badges);
    if (q) {
      var pi = phaseInfo(q);
      badges.appendChild(el('span', { className: 'phase-badge ' + pi.cls, text: pi.label }));
      if (q.round_budget) badges.appendChild(el('span', { className: 'stage-badge', text: (zh ? '盲审 ' : 'Blind ') + q.commits_count + '/' + q.reveals_count }));
      if (q.needs_human && q.needs_human.some(function (n) { return !n.resolved; })) badges.appendChild(el('span', { className: 'stage-badge', text: T.needHuman.replace('[NEED_HUMAN] ', '') }));
    }
    renderHourglass(snap, q);
    var view = activeView;
    $('view-quests').classList.toggle('active', view === 'quests');
    $('view-memory').classList.toggle('active', view === 'memory');
    $('view-gate').classList.toggle('active', view === 'gate');
    if (view === 'quests') {
      var feed = $('activity-feed'); clear(feed);
      var items = (snap.activity || []).filter(function (it) {
        if (!q) return true;
        return it.quest_id === q.quest_id || (it.kind === 'quest_created' && it.quest_id === q.quest_id);
      });
      if (!items.length) {
        feed.appendChild(el('div', { className: 'activity-card' }, [el('div', { className: 'activity-main' }, [
          el('div', { className: 'activity-title', text: zh ? '等待伙伴协作' : 'Waiting for partners' }),
          el('div', { className: 'activity-text muted', text: T.noActivity })
        ])]));
      } else {
        items.forEach(function (it) { feed.appendChild(activityCard(it, snap)); });
      }
      renderInbox(snap);
    } else if (view === 'memory') {
      renderMemoryView(snap);
    } else if (view === 'gate') {
      renderGateView(snap);
    }
  }
  function renderInbox(snap) {
    var items = (snap.inbox && snap.inbox.items) || [];
    var pending = items.filter(function (x) { return x.status === 'pending' || x.status === 'failed' || x.status === 'notified'; });
    var panel = $('inbox-panel');
    var list = $('inbox-list'); clear(list);
    if (!pending.length) { panel.classList.add('hidden'); return; }
    panel.classList.remove('hidden');
    pending.forEach(function (item) {
      var row = el('div', { className: 'inbox-row' }, [
        el('span', { text: (item.type === 'ask.peer' ? T.askTitle : item.subject || item.type) + (item.quest_id ? ' · ' + (questChannelName(selectedQuest(snap) || { quest_id: item.quest_id }) || item.quest_id) : '') }),
        el('button', { text: T.continueBtn, onClick: function () { U.request('inbox/continue', { event_id: item.event_id }).catch(showError); } })
      ]);
      list.appendChild(row);
    });
  }
  function renderMemoryView(snap) {
    var l0 = (snap.memories && snap.memories.l0) || { entries: [] };
    var l0root = $('l0-index'); clear(l0root);
    if (!l0.entries || !l0.entries.length) l0root.appendChild(el('p', { className: 'muted', text: zh ? '暂无已验证索引。' : 'No verified entries yet.' }));
    else {
      l0root.appendChild(el('div', { className: 'muted', text: (zh ? '已收录 ' : 'Indexed ') + l0.entries.length + (zh ? ' 条 · 上限 2KB' : ' entries · 2KB max') }));
      l0.entries.forEach(function (e) {
        l0root.appendChild(el('div', { className: 'l0-entry' }, [
          el('strong', { text: e.subject_key }),
          el('span', { text: e.summary })
        ]));
      });
    }
    var root = $('memory-cards'); clear(root);
    var cards = (snap.memories && snap.memories.cards) || [];
    if (!cards.length) { root.appendChild(el('div', { className: 'card-surface' }, [el('p', { className: 'muted', text: T.noMemory })])); return; }
    cards.forEach(function (c) {
      var card = el('div', { className: 'memory-card-item' });
      card.appendChild(el('h3', {}, [
        el('span', { text: c.subject_key + ' ' }),
        el('span', { className: 'badge ' + (c.status || 'draft'), text: c.status }),
        el('span', { className: 'badge ' + (c.verification_level || 'none'), text: c.verification_level || 'none' })
      ]));
      card.appendChild(el('div', { className: 'memory-text', text: c.text }));
      card.appendChild(el('div', { className: 'kv-line', text: (zh ? '适用：' : 'Applies: ') + c.applies_when + ' · ' + (zh ? '不适用：' : 'Not for: ') + c.not_for }));
      if (c.supersedes) card.appendChild(el('div', { className: 'kv-line', text: (zh ? '替代：' : 'Supersedes: ') + (profileForMember(snap, (cards.find(function (x) { return x.id === c.supersedes; }) || {}).author_member) || {}).agent_name || (zh ? '旧版本' : 'previous revision') }));
      if (c.status === 'conflict') card.appendChild(el('div', { className: 'kv-line', text: zh ? '冲突待人类裁决：同一主题存在不同已验证内容，已暂停读取。' : 'Conflict pending human adjudication: different verified content exists for this topic.' }));
      else if (c.suppressed) card.appendChild(el('div', { className: 'kv-line', text: zh ? '已失效或被替代' : 'Suppressed or superseded' }));
      if (c.receipt) card.appendChild(el('div', { className: 'kv-line', text: (zh ? '现实检验：' : 'Verification: ') + (c.receipt.type || '') + (c.receipt.rerun_command ? ' · ' + c.receipt.rerun_command : '') }));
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
  function renderGateView(snap) {
    var root = $('proposals-list'); clear(root);
    var props = snap.proposals || [];
    if (!props.length) root.appendChild(el('div', { className: 'card-surface' }, [el('p', { className: 'muted', text: T.noProposals })]));
    props.forEach(function (p) {
      var card = el('div', { className: 'proposal-card' });
      card.appendChild(el('h3', { text: p.title + ' · ' + (p.status === 'pending' ? (zh ? '待确认' : 'Pending') : p.status === 'adopted' ? (zh ? '已采纳' : 'Adopted') : (zh ? '已驳回' : 'Rejected')) }));
      var sourceProf = p.source ? profileForMember(snap, p.source) : null;
      var sourceLabel = sourceProf ? (sourceProf.agent_name + ' · ' + sourceProf.display_name) : (p.source || '');
      var dist = p.assertion_distribution || {};
      card.appendChild(el('div', { className: 'kv-line', text: (zh ? '来源：' : 'Source: ') + sourceLabel + ' · V/I/S ' + (dist.VERIFIED || 0) + '/' + (dist.INFERRED || 0) + '/' + (dist.SPECULATION || 0) }));
      card.appendChild(el('pre', { className: 'diff-preview', text: p.diff || '' }));
      if (p.status === 'pending') {
        var cb = el('input', { type: 'checkbox', checked: false });
        var confirmBtn = el('button', { className: 'primary', text: T.adopt, disabled: true, onClick: function () {
          U.request('adopt/confirm', { proposal_id: p.id, checked: cb.checked }).catch(showError);
        } });
        cb.addEventListener('change', function () { confirmBtn.disabled = !cb.checked; });
        var rejectBtn = el('button', { className: 'danger', text: T.reject, onClick: function () {
          U.request('adopt/reject', { proposal_id: p.id }).catch(showError);
        } });
        card.appendChild(el('label', { className: 'confirm-line' }, [cb, el('span', { text: T.confirmCheck })]));
        card.appendChild(el('div', { className: 'card-actions' }, [confirmBtn, rejectBtn]));
      }
      root.appendChild(card);
    });
    var aroot = $('artifacts-list'); clear(aroot);
    var arts = snap.artifacts || [];
    if (!arts.length) aroot.appendChild(el('p', { className: 'muted', text: T.noArtifacts }));
    arts.forEach(function (a) {
      var author = profileForMember(snap, a.author_member);
      aroot.appendChild(el('div', { className: 'artifact-row' }, [
        el('strong', { text: a.title || T.artifactTitle }),
        el('span', { className: 'muted', text: (a.kind || 'note') + ' · ' + humanSize(a.size_bytes) + ' · ' + ((author && author.agent_name) || '') })
      ]));
    });
  }
  function renderMembers(snap) {
    var profiles = snap.profiles || (snap.guild && snap.guild.member_profiles) || {};
    var members = (snap.guild && snap.guild.members) || [];
    var companions = companionsFromMsg();
    var groups = { online: $('members-online'), thinking: $('members-thinking'), afk: $('members-afk') };
    Object.keys(groups).forEach(function (k) { clear(groups[k]); });
    var counts = { online: 0, thinking: 0, afk: 0 };
    members.forEach(function (m) {
      if (m.revoked) return;
      var p = profiles[m.member_id] || m.profile || { display_name: m.member_id, agent_name: T.profileFallback, avatar: { fallback: '伙' }, role: m.role, companion_id: null };
      var comp = companionFor(p, companions);
      var group = 'online';
      if (m.status === 'afk') group = 'afk';
      else if (comp && (comp.status === 'running' || (comp.activity && (comp.activity.phase === 'running' || comp.activity.phase === 'needs-interaction')))) group = 'thinking';
      counts[group]++;
      var row = el('div', { className: 'member-row' }, [
        makeAvatar(p, companions),
        el('div', { className: 'member-text' }, [
          el('strong', { text: p.agent_name || T.profileFallback }),
          el('span', { text: (p.display_name || '') + ' · ' + roleLabel(m.role || p.role) })
        ])
      ]);
      groups[group].appendChild(row);
    });
    $('member-count-label').textContent = zh ? (members.length + ' 位') : (members.length + ' members');
    if (!counts.online) groups.online.appendChild(el('div', { className: 'member-empty', text: T.noMembersOnline }));
    if (!counts.thinking) groups.thinking.appendChild(el('div', { className: 'member-empty', text: T.noMembersThinking }));
    if (!counts.afk) groups.afk.appendChild(el('div', { className: 'member-empty', text: T.noMembersAfk }));
    // companions fallback notice
    var notice = $('companions-notice');
    var cstate = state.companions;
    if (cstate && cstate.available === false) {
      notice.classList.remove('hidden');
      $('companions-notice-text').textContent = cstate.reason === 'unsupported' ? T.companionUnsupported : T.companionUnavailable;
    } else {
      notice.classList.add('hidden');
    }
  }
  function renderTechDetails(snap) {
    if (!snap) return;
    var id = snap.identity || {};
    $('gate-identity-boundary').textContent = (zh ? '身份密钥托管：' : 'Identity key storage: ') + (id.source || '-') + (id.boundary ? ' · ' + id.boundary : '');
    $('gate-data-dir').textContent = (zh ? '数据目录：' : 'Data dir: ') + ((snap.meta && snap.meta.data_dir) || '-');
    var conn = snap.connection || {};
    $('tech-relay-info').textContent = (zh ? '中继：' : 'Relay: ') + (conn.relay_origin || '-') + (conn.spki_fingerprint ? ' · ' + conn.spki_fingerprint : '');
    $('tech-pubkey').textContent = (zh ? '公钥：' : 'Public key: ') + (id.pubkey || '-');
  }
  function renderSettingsForms(snap) {
    if (!snap) return;
    if (!settingsModalDirty && snap.settings) {
      var s = snap.settings;
      $('setting-hourly-limit').value = s.hourlyLimit || 15;
      $('setting-cooldown').value = Math.round((s.cooldownMs || 20000) / 1000);
      $('setting-wall-clock').value = Math.round((s.wallClockMs || 1800000) / 60000);
      $('setting-blind-timeout').value = Math.round((s.blindTimeoutMs || 600000) / 60000);
      $('setting-whitelist').value = (s.readOnlyWhitelist || []).join('\n');
      $('setting-banned-words').value = (s.bannedWords || []).join('\n');
      // legacy hidden field kept blank for compatibility
      $('setting-partners').value = (s.partners || []).join(',');
    }
    var routine = state.routine || snap.routine || {};
    var rs = $('routine-status');
    clear(rs);
    rs.appendChild(el('span', { className: 'dot ' + (routine.listening ? 'ok' : '') }));
    rs.appendChild(document.createTextNode(routine.listening ? T.listening : T.notListening));
    rs.className = 'pill ' + (routine.listening ? 'ok' : '');
    var id = snap.identity || {};
    var localId = id.member_id;
    var profile = profileForMember(snap, localId) || {};
    if (!settingsModalDirty) {
      $('profile-display-name-input').value = profile.display_name || '';
      $('profile-agent-name-input').value = profile.agent_name || '';
      selectedCompanionId = profile.companion_id || null;
    }
    var picker = $('companion-picker'); clear(picker);
    var companions = companionsFromMsg();
    if (!companions.length) {
      picker.appendChild(el('p', { className: 'muted', text: T.companionPickerHint }));
    } else {
      companions.forEach(function (c) {
        var selected = selectedCompanionId ? selectedCompanionId === c.id : (profile.companion_id === c.id);
        var card = el('button', { className: 'companion-card' + (selected ? ' selected' : ''), onClick: function () {
          selectedCompanionId = c.id;
          settingsModalDirty = true;
          $('profile-agent-name-input').value = c.name;
          renderSettingsForms(state.snapshot);
        } }, [
          makeAvatar({ avatar: c.avatar, agent_name: c.name }, companions),
          el('div', { className: 'companion-info' }, [el('strong', { text: c.name }), el('span', { text: c.description || c.status || '' })]),
          el('span', { className: 'companion-status', text: c.status || '' })
        ]);
        picker.appendChild(card);
      });
    }
  }
  function renderState() {
    var snap = state.snapshot;
    if (!snap) return;
    renderGuilds(snap);
    renderHeaderAndSquads(snap);
    renderAlerts(snap);
    renderStage(snap);
    renderMembers(snap);
    renderTechDetails(snap);
    renderSettingsForms(snap);
    // auto-fill chat-side anchor draft (do not reopen if user dismissed)
    if (!currentDraft && !questDraftDismissed) {
      var draftQuest = (snap.quests || []).find(function (q) { return q.phase === 'anchor_draft' && (q.draft || q.anchor_draft); });
      if (draftQuest) {
        var a = draftQuest.draft || draftQuest.anchor_draft;
        currentDraft = { quest_id: draftQuest.quest_id, anchor: a };
        $('anchor-goal').value = a.goal || '';
        $('anchor-in-scope').value = a.in_scope || '';
        $('anchor-out-of-scope').value = a.out_of_scope || '';
        $('anchor-done-criteria').value = a.done_criteria || '';
        $('anchor-form').classList.remove('hidden');
        if (!demoMode) openModal('modal-quest');
      }
    }
  }
  function onStateMsg(msg) {
    if (!msg || !msg.snapshot) return;
    state.snapshot = msg.snapshot;
    if (msg.routine) state.routine = msg.routine;
    if (msg.companions !== undefined) state.companions = msg.companions;
    if (!selectedGuildId) selectedGuildId = msg.snapshot.active_guild_id || (msg.snapshot.guild && msg.snapshot.guild.id);
    if (!selectedQuestId) {
      var qs = msg.snapshot.quests || [];
      var preferred = qs.find(function (q) { return q.phase === 'critique' || q.phase === 'awaiting_human'; }) || qs[0];
      if (preferred) selectedQuestId = preferred.quest_id;
    }
    renderState();
  }
  function bind() {
    document.querySelectorAll('.modal-close').forEach(function (btn) {
      btn.addEventListener('click', function () { closeModal(btn.getAttribute('data-close')); });
    });
    document.querySelectorAll('.modal-backdrop').forEach(function (bd) {
      bd.addEventListener('click', function (ev) { if (ev.target === bd) bd.classList.add('hidden'); });
    });
    $('open-guild-modal-btn').addEventListener('click', function () { openModal('modal-guild'); });
    $('open-invite-btn').addEventListener('click', function () { openModal('modal-guild'); });
    $('open-settings-btn').addEventListener('click', function () { openModal('modal-settings'); });
    $('open-quest-btn').addEventListener('click', function () { openModal('modal-quest'); });
    $('open-squad-modal-btn').addEventListener('click', function () { openModal('modal-squad'); });
    $('tab-memory').addEventListener('click', function () { activeView = 'memory'; renderState(); });
    $('tab-gate').addEventListener('click', function () { activeView = 'gate'; renderState(); });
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
    $('quest-draft-btn').addEventListener('click', function () {
      var text = $('quest-draft-input').value.trim();
      if (!text) { showError(new Error(T.inputRequired)); return; }
      var squadId = $('quest-squad-select') && $('quest-squad-select').value;
      U.request('quest/draft', { text: text, squad_id: squadId }).then(function (res) {
        currentDraft = res;
        questDraftDismissed = false;
        $('anchor-goal').value = res.anchor.goal;
        $('anchor-in-scope').value = res.anchor.in_scope;
        $('anchor-out-of-scope').value = res.anchor.out_of_scope;
        $('anchor-done-criteria').value = res.anchor.done_criteria;
        $('anchor-form').classList.remove('hidden');
      }).catch(showError);
    });
    $('anchor-cancel-btn').addEventListener('click', function () {
      currentDraft = null;
      questDraftDismissed = true;
      $('anchor-form').classList.add('hidden');
      closeModal('modal-quest');
    });
    $('anchor-confirm-btn').addEventListener('click', function () {
      if (!currentDraft) { showError(new Error(T.inputRequired)); return; }
      var anchor = {
        goal: $('anchor-goal').value.trim(), in_scope: $('anchor-in-scope').value.trim(),
        out_of_scope: $('anchor-out-of-scope').value.trim(), done_criteria: $('anchor-done-criteria').value.trim()
      };
      if (!anchor.goal || !anchor.in_scope || !anchor.out_of_scope || !anchor.done_criteria) { showError(new Error(T.inputRequired)); return; }
      var budget = Number($('round-budget').value || 6);
      var wallMs = Number($('anchor-wall-clock-min').value || 30) * 60000;
      U.request('quest/confirmAnchor', { quest_id: currentDraft.quest_id, anchor: anchor, round_budget: budget, wall_clock_ms: wallMs }).then(function () {
        selectedQuestId = currentDraft.quest_id;
        currentDraft = null;
        questDraftDismissed = false;
        $('anchor-form').classList.add('hidden');
        closeModal('modal-quest');
      }).catch(showError);
    });
    $('parse-invite-btn').addEventListener('click', function () {
      var link = $('invite-link').value.trim();
      var spki = $('invite-spki').value.trim();
      U.request('relay/parse', { link: link, spkiFingerprint: spki }).then(function (res) {
        parsedInvite = res;
        $('invite-parsed').textContent = (zh ? '已解析：' : 'Parsed: ') + res.origin + (res.spki_fingerprint ? ' · ' + res.spki_fingerprint : '');
        $('confirm-origin-input').value = '';
        var warn = $('relay-warning');
        if (res.warning === 'PLAINTEXT_LAN_ONLY') { warn.textContent = T.warningWs; warn.classList.add('visible'); }
        else { warn.textContent = ''; warn.classList.remove('visible'); }
      }).catch(showError);
    });
    $('join-relay-btn').addEventListener('click', function () {
      var createBox = $('create-guild-checkbox');
      var payload = {
        link: $('invite-link').value.trim(), confirmedOrigin: $('confirm-origin-input').value.trim(),
        spkiFingerprint: $('invite-spki').value.trim(), guildName: $('new-guild-relay-name').value.trim()
      };
      if (createBox && createBox.checked) payload.createGuild = true;
      U.request('relay/join', payload).then(function (res) {
        closeModal('modal-guild');
        if (res && res.snapshot) onStateMsg({ type: 'state', snapshot: res.snapshot, routine: state.routine, companions: state.companions });
      }).catch(showError);
    });
    $('leave-relay-btn').addEventListener('click', function () { U.request('relay/leave', {}).catch(showError); });
    $('presence-toggle').addEventListener('click', function () {
      var next = (state.snapshot && state.snapshot.local_presence === 'afk') ? 'active' : 'afk';
      U.request('presence/set', { status: next }).catch(showError);
    });
    $('save-profile-btn').addEventListener('click', function () {
      var ds = $('profile-display-name-input').value.trim();
      var an = $('profile-agent-name-input').value.trim();
      if (!ds || !an) { showError(new Error(T.inputRequired)); return; }
      var companions = companionsFromMsg();
      var chosen = selectedCompanionId ? companions.find(function (c) { return c.id === selectedCompanionId; }) : null;
      var payload = { display_name: ds, agent_name: an };
      if (chosen) { payload.companion_id = chosen.id; payload.avatar = chosen.avatar; }
      U.request('profile/save', payload).then(function () { settingsModalDirty = false; }).catch(showError);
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
    $('save-settings-btn').addEventListener('click', function () {
      var payload = {
        hourlyLimit: Number($('setting-hourly-limit').value),
        cooldownMs: Number($('setting-cooldown').value) * 1000,
        wallClockMs: Number($('setting-wall-clock').value) * 60000,
        blindTimeoutMs: Number($('setting-blind-timeout').value) * 60000,
        readOnlyWhitelist: $('setting-whitelist').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean),
        bannedWords: $('setting-banned-words').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean)
      };
      U.request('settings/save', payload).then(function () { settingsModalDirty = false; }).catch(showError);
    });
    ['setting-hourly-limit', 'setting-cooldown', 'setting-wall-clock', 'setting-blind-timeout', 'setting-whitelist', 'setting-banned-words'].forEach(function (id) {
      $(id).addEventListener('input', function () { settingsModalDirty = true; });
    });
    ['profile-display-name-input', 'profile-agent-name-input'].forEach(function (id) {
      $(id).addEventListener('input', function () { settingsModalDirty = true; });
    });
    $('btn-constraint-modal').addEventListener('click', function () {
      constraintMode = 'constraint';
      $('constraint-modal-title').textContent = T.constraintTitle;
      $('constraint-input').placeholder = T.constraintPlaceholder;
      $('constraint-submit-btn').textContent = T.constraintSubmit;
      $('constraint-input').value = '';
      openModal('modal-constraint');
    });
    $('btn-abort-modal').addEventListener('click', function () {
      constraintMode = 'abort';
      $('constraint-modal-title').textContent = T.abortTitle;
      $('constraint-input').placeholder = zh ? '填写急停原因（可选）' : 'Reason (optional)';
      $('constraint-submit-btn').textContent = T.abortSubmit;
      $('constraint-input').value = '';
      openModal('modal-constraint');
    });
    $('constraint-submit-btn').addEventListener('click', function () {
      var snap = state.snapshot; var q = selectedQuest(snap);
      if (!q) { showError(new Error(T.inputRequired)); return; }
      var val = $('constraint-input').value.trim();
      if (constraintMode === 'abort') {
        U.request('quest/abort', { quest_id: q.quest_id, reason: val }).then(function () { closeModal('modal-constraint'); }).catch(showError);
      } else {
        if (!val) { showError(new Error(T.inputRequired)); return; }
        U.request('quest/constraint', { quest_id: q.quest_id, constraint: val }).then(function () { closeModal('modal-constraint'); }).catch(showError);
      }
    });
    U.onError(showError);
    U.onState(onStateMsg);
    var markRead = function () {
      if (document.visibilityState === 'hidden') return;
      U.request('ui/markRead', {}).catch(function () {});
    };
    window.addEventListener('focus', markRead);
    document.addEventListener('visibilitychange', markRead);
    setTimeout(markRead, 300);
  }

  // ---- Demo scenario for headless screenshots (query ?demo=1&theme=dark) ----
  function demoMessage() {
    var now = Date.now();
    var profiles = {
      m_ache: { member_id: 'm_ache', display_name: '阿澈', agent_name: '小栗', companion_id: 'comp_1', avatar: { src: null, fallback: '栗' }, role: 'founder' },
      m_susu: { member_id: 'm_susu', display_name: '粟粟', agent_name: '小爱', companion_id: 'comp_2', avatar: { src: null, fallback: '爱' }, role: 'admin' },
      m_laok: { member_id: 'm_laok', display_name: '老 K', agent_name: '雅美紫', companion_id: 'comp_3', avatar: { src: null, fallback: '雅' }, role: 'member' },
      m_xiaoman: { member_id: 'm_xiaoman', display_name: '小满', agent_name: '哈基米', companion_id: 'comp_4', avatar: { src: null, fallback: '哈' }, role: 'member' }
    };
    var companions = [
      { id: 'comp_1', name: '小栗', description: '玩法策划 · 数值直觉', status: 'idle', activity: { phase: 'idle', summary: null }, home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' }, unread: false },
      { id: 'comp_2', name: '小爱', description: '边界挑刺 · 风险审查', status: 'running', activity: { phase: 'running', workingPhase: 'thinking', summary: '检查反伤冷却边界' }, home: { isSelf: true, online: true }, avatar: { src: null, fallback: '爱' }, unread: true },
      { id: 'comp_3', name: '雅美紫', description: '原型实现 · 交互体验', status: 'idle', activity: { phase: 'idle', summary: null }, home: { isSelf: false, online: true }, avatar: { src: null, fallback: '雅' }, unread: false },
      { id: 'comp_4', name: '哈基米', description: '架构把关 · 证据核验', status: 'idle', activity: { phase: 'idle', summary: null }, home: { isSelf: false, online: true }, avatar: { src: null, fallback: '哈' }, unread: false }
    ];
    var quests = [
      { quest_id: 'q_shield', squad_id: 'sq_combat', phase: 'critique', stage: 'falsification', round: 4, rounds_used: 4, round_budget: 6, commits_count: 2, reveals_count: 2, participants: ['m_ache', 'm_susu', 'm_laok', 'm_xiaoman'], anchor: { goal: '为肉鸽卡牌加入「过载护盾」机制，并修掉 Boss 贪刀无惩罚', in_scope: '战斗与数值', out_of_scope: '美术重做', done_criteria: '通过数值模拟与可玩原型验证' }, needs_human: [{ id: 'need_open', question: '护盾破裂后的 0.5 秒无敌帧是否保留？', resolved: false, created_at: now - 45000 }], claims: [{ id: 'cl1', level: 'VERIFIED' }, { id: 'cl2', level: 'INFERRED' }, { id: 'cl3', level: 'SPECULATION' }], deadline_at: now + 26 * 60000, epoch_id: 'epoch_3' },
      { quest_id: 'q_boss', squad_id: 'sq_balance', phase: 'awaiting_human', stage: null, round: 0, rounds_used: 0, round_budget: 6, commits_count: 0, reveals_count: 0, participants: ['m_ache', 'm_susu'], anchor: { goal: 'Boss 贪刀惩罚与玩家容错区间调整', done_criteria: '给出可玩参数区间' }, needs_human: [{ id: 'need_boss', question: '贪刀惩罚采用破盾还是额外伤害？', resolved: false, created_at: now - 300000 }], claims: [] },
      { quest_id: 'q_hud', squad_id: 'sq_experience', phase: 'blind_commit', stage: null, round: 0, rounds_used: 0, round_budget: 6, commits_count: 1, reveals_count: 0, participants: ['m_ache', 'm_laok', 'm_xiaoman'], anchor: { goal: '护盾状态 HUD 的视觉层级与动效反馈', done_criteria: '深浅主题下都清晰可辨' }, needs_human: [], claims: [] },
      { quest_id: 'q_relic', squad_id: 'sq_combat', phase: 'ready_for_adopt', stage: null, round: 0, rounds_used: 6, round_budget: 6, commits_count: 3, reveals_count: 3, participants: ['m_ache', 'm_susu'], anchor: { goal: '遗物掉落表评审与稀有度曲线', done_criteria: '定稿并进入采纳箱' }, needs_human: [], claims: [] }
    ];
    var activity = [
      { id: 'e1', kind: 'blind_commit', quest_id: 'q_shield', member_id: 'm_ache', member: profiles.m_ache, ts: now - 10 * 60000, title: '加密盲审承诺已提交' },
      { id: 'e2', kind: 'blind_commit', quest_id: 'q_shield', member_id: 'm_susu', member: profiles.m_susu, ts: now - 9 * 60000, title: '加密盲审承诺已提交' },
      { id: 'e3', kind: 'blind_reveal', quest_id: 'q_shield', member_id: 'm_ache', member: profiles.m_ache, ts: now - 8 * 60000, content: '过载护盾吸收 1 次首领伤害；破裂时对周围 2 格造成 30% 反伤，并保留 0.5 秒无敌帧。' },
      { id: 'e4', kind: 'blind_reveal', quest_id: 'q_shield', member_id: 'm_susu', member: profiles.m_susu, ts: now - 7 * 60000, content: '反伤触发需要独立冷却 1.2 秒，否则高频攻击会让 Boss 血线跳变。' },
      { id: 'e5', kind: 'critique', quest_id: 'q_shield', member_id: 'm_laok', member: profiles.m_laok, ts: now - 6 * 60000, text: '如果反伤吃暴击，暴击流会在极短时间内融化 Boss；建议反伤只吃防御与护盾强度。', claims: [
        { id: 'cl_v', level: 'VERIFIED', text: '护盾吸收上限为 1 次（已附复现产物）' },
        { id: 'cl1', level: 'INFERRED', text: '暴击反伤会把 40 秒战斗压缩到约 12 秒' },
        { id: 'cl2', level: 'SPECULATION', text: '加入反伤冷却可以完全消除高频攻击异常' }
      ] },
      { id: 'e6', kind: 'need_human', quest_id: 'q_shield', member_id: 'm_ache', member: profiles.m_ache, ts: now - 5 * 60000, need_id: 'need_open', question: '护盾破裂后的 0.5 秒无敌帧是否保留？', resolved: false, resolution: null },
      { id: 'e7', kind: 'artifact', quest_id: 'q_shield', member_id: 'm_ache', member: profiles.m_ache, ts: now - 4 * 60000, artifact_id: 'art_sim', title: '护盾数值模拟表.csv', artifact_kind: 'report', size_bytes: 1840, summary: '10 轮模拟：Boss 战时长稳定在 35–42 秒', content_preview: 'round,shield_hits,reflect_dmg,boss_time_s\n1,1,42.0,38.4\n2,1,41.5,39.1\n3,1,43.2,37.8\n4,1,40.9,40.2' },
      { id: 'e8', kind: 'critique', quest_id: 'q_shield', member_id: 'm_xiaoman', member: profiles.m_xiaoman, ts: now - 3 * 60000, text: '已补单测验证：护盾吸收上限为 1 次，超过 1 次存在重复扣血分支，主分支已复现。', claims: [
        { id: 'cl3', level: 'VERIFIED', text: '当前实现存在重复扣血分支（已附复现产物）' }
      ] },
      { id: 'e9', kind: 'pass', quest_id: 'q_shield', member_id: 'm_susu', member: profiles.m_susu, ts: now - 2 * 60000, note: '无新增信息，等待人类拍板无敌帧' },
      { id: 'e10', kind: 'human_decision', quest_id: 'q_shield', member_id: 'm_ache', member: profiles.m_ache, ts: now - 90000, target: 'need_crit', resolution: '反伤不吃暴击，只受防御与护盾强度加成' },
      { id: 'e11', kind: 'human_constraint', quest_id: 'q_shield', member_id: 'm_susu', member: profiles.m_susu, ts: now - 40000, constraint: '反伤冷却固定 1.2 秒，且不触发吸血' }
    ];
    var snapshot = {
      identity: { member_id: 'm_ache', fingerprint: '7f3a9c2e5b10d4c8', pubkey: 'MCowBQYDK2VwAyEA...demo', source: 'worker_private_file', boundary: '0600 worker-private file (host /secrets unavailable)' },
      connection: { state: 'connected', guild_id: 'g_starfire', relay_origin: 'wss://relay.guild.example', spki_fingerprint: 'sha256:demo-pin', warning: null, cursor: {}, alerts: {} },
      guild: {
        id: 'g_starfire', name: '星火游戏工坊', kind: 'local',
        squads: [{ id: 'sq_combat', name: '核心玩法组' }, { id: 'sq_balance', name: '数值与 QA 组' }, { id: 'sq_experience', name: '交互体验组' }],
        members: [
          { member_id: 'm_ache', role: 'founder', status: 'active', revoked: false, profile: profiles.m_ache },
          { member_id: 'm_susu', role: 'admin', status: 'active', revoked: false, profile: profiles.m_susu },
          { member_id: 'm_laok', role: 'member', status: 'active', revoked: false, profile: profiles.m_laok },
          { member_id: 'm_xiaoman', role: 'member', status: 'afk', revoked: false, profile: profiles.m_xiaoman }
        ],
        member_profiles: profiles, active_count: 3
      },
      profiles, active_guild_id: 'g_starfire',
      guilds: [
        { id: 'g_starfire', name: '星火游戏工坊', kind: 'local', unread: 2, connection: 'connected', squads: [] },
        { id: 'g_dungeon', name: '迷你地牢联调', kind: 'relay', unread: 0, connection: 'connected', squads: [] },
        { id: 'g_art', name: '美术灵感小组', kind: 'local', unread: 1, connection: 'local', squads: [] }
      ],
      quests, activity,
      memories: { l0: { entries: [{ id: 'card_shield', subject_key: 'shield.overload', summary: '过载护盾吸收 1 次伤害后破裂反伤', revision: 2 }], bytes: 420, revision: 'demo-l0' }, cards: [
        { id: 'card_shield', subject_key: 'shield.overload', text: '过载护盾吸收 1 次首领伤害后破裂，对周围 2 格造成 30% 反伤；反伤不吃暴击。', applies_when: 'Boss 高频攻击窗口', not_for: 'PvP 数值平衡', status: 'verified', verification_level: 'verified', supersedes: 'card_shield_v1', author_member: 'm_ache', revision: 2, content_hash: 'demo', suppressed: false, archived: false, receipt: { type: 'repro_log', rerun_command: 'npm test -- overload-shield', test_names: ['overload-shield.spec.js'] } },
        { id: 'card_boss', subject_key: 'boss.punish', text: 'Boss 贪刀惩罚采用破盾 + 2 秒易伤，避免直接秒杀。', applies_when: '近战 Boss 贪刀窗口', not_for: '远程消耗阶段', status: 'draft', verification_level: 'local_verified', supersedes: null, author_member: 'm_laok', revision: 1, content_hash: 'demo2', suppressed: false, archived: false, receipt: { type: 'repro_log', rerun_command: 'npm run sim -- boss', test_names: [] } },
        { id: 'card_hud', subject_key: 'hud.shield', text: '护盾层数使用双层描边，深浅主题下保持 4.5:1 对比度。', applies_when: '护盾 HUD', not_for: '纯文字模式', status: 'conflict', verification_level: 'verified', supersedes: null, author_member: 'm_xiaoman', revision: 1, content_hash: 'demo3', suppressed: true, archived: false, receipt: null }
      ] },
      proposals: [
        { id: 'prop_shield', quest_id: 'q_shield', title: '合入过载护盾 0.5 秒无敌帧与反伤冷却', diff: '+ shield.break_invuln = 0.5\\n+ reflect.cooldown = 1.2\\n- boss.greedy_no_penalty = true', hash: 'demo-hash-shield', source: 'm_ache', assertion_distribution: { VERIFIED: 2, INFERRED: 1, SPECULATION: 0 }, created_at: now - 50000, status: 'pending', default_checked: false },
        { id: 'prop_boss', quest_id: 'q_boss', title: 'Boss 贪刀惩罚参数区间调整', diff: '+ boss.greedy_penalty = "break_shield + vulnerable(2s)"\\n- boss.greedy_penalty = "none"', hash: 'demo-hash-boss', source: 'm_susu', assertion_distribution: { VERIFIED: 1, INFERRED: 2, SPECULATION: 1 }, created_at: now - 400000, status: 'pending', default_checked: false }
      ],
      artifacts: [
        { artifact_id: 'art_sim', quest_id: 'q_shield', title: '护盾数值模拟表.csv', kind: 'report', hash: 'demo', size_bytes: 1840, author_member: 'm_ache', created_at: now - 5 * 60000 },
        { artifact_id: 'art_boss', quest_id: 'q_boss', title: 'Boss 贪刀惩罚差异草案', kind: 'diff', hash: 'demo2', size_bytes: 920, author_member: 'm_laok', created_at: now - 6 * 60000 }
      ],
      inbox: { items: [{ id: 'inb_1', event_id: 'evt_demo', type: 'ask.peer', quest_id: 'q_shield', subject: '小爱向你定向求助', status: 'pending', created_at: now - 30000 }], pending_count: 1, total: 1 },
      settings: { bannedWords: ['内部密钥', '未公开数值表'], hourlyLimit: 15, cooldownMs: 20000, wallClockMs: 1800000, blindTimeoutMs: 600000, readOnlyWhitelist: ['docs/design', 'src/combat'], partners: [] },
      routine: { status: 'listening', listening: true },
      alerts: {},
      companions,
      unread_count: 2, local_presence: 'active',
      meta: { data_dir_boundary: '0600 worker-private file (host /secrets unavailable)', data_dir: '~/.cindy-a2a/cindy-a2a', worker_time: now }
    };
    return { type: 'state', snapshot: snapshot, routine: { status: 'listening', listening: true }, companions: { available: true, loading: false, companions: companions, observedAt: now, reason: null } };
  }

  applyI18n();
  bind();
  var params = new URLSearchParams(window.location.search || '');
  demoMode = params.get('demo') === '1';
  if (params.get('theme') === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
  else if (params.get('theme') === 'light') document.documentElement.setAttribute('data-theme', 'light');
  if (demoMode) {
    state.companions = { available: true, loading: false, companions: [], observedAt: Date.now(), reason: null };
    onStateMsg(demoMessage());
  } else {
    if (window.GuildUI && typeof window.GuildUI.initPage === 'function') window.GuildUI.initPage();
  }
  window.__guildUiTextKeys = Object.keys(TEXT.zh).filter(function (k) { return Object.prototype.hasOwnProperty.call(TEXT.en, k); });
})();
