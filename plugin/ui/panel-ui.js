'use strict';
(function () {
  var U = window.GuildUI;
  var zh = U.isZh();
  var T = (window.GuildText && window.GuildText[zh ? 'zh' : 'en']) || {};
  var state = { snapshot: null, routine: null, companions: null };
  var selectedQuestId = null;
  function $(id) { return document.getElementById(id); }
  function setText(id, text) { var n = $(id); if (n) n.textContent = text; }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function icon(name, size) { return U.icon(name, size || 14); }
  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k === 'className') n.className = attrs[k];
      else if (k === 'checked') n.checked = !!attrs[k];
      else if (k === 'disabled') n.disabled = !!attrs[k];
      else if (k.indexOf('on') === 0 && typeof attrs[k] === 'function') n.addEventListener(k.slice(2).toLowerCase(), attrs[k]);
      else if (attrs[k] !== undefined && attrs[k] !== null) n.setAttribute(k, String(attrs[k]));
    });
    (children || []).forEach(function (c) { if (c !== null && c !== undefined) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function formatTime(ts) {
    if (!ts) return '';
    var diff = Math.max(0, Date.now() - ts);
    if (diff < 60000) return (T.timeNow || 'just now');
    if (diff < 3600000) return (zh ? Math.floor(diff / 60000) + ' 分钟前' : Math.floor(diff / 60000) + 'm ago');
    var d = new Date(ts);
    return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
  }
  function makeAvatar(profile, companions, cls) {
    var av = profile && profile.avatar ? profile.avatar : null;
    var comp = null;
    if (profile && profile.companion_id && companions) comp = companions.find(function (c) { return c.id === profile.companion_id || c.companion_id === profile.companion_id; });
    if (comp && comp.avatar) av = comp.avatar;
    var node = el('span', { className: 'avatar ' + (cls || 'avatar-sm') });
    if (av && av.src && String(av.src).indexOf('data:image/') === 0) node.appendChild(el('img', { src: av.src, alt: 'avatar' }));
    else node.textContent = Array.from(String((av && av.fallback) || (profile && (profile.display_name || profile.agent_name)) || '伴'))[0] || '伴';
    return node;
  }
  function allCompanions(snap) {
    var map = {};
    var out = [];
    var host = (state.companions && state.companions.companions) || (snap && snap.companions) || [];
    host.forEach(function (c) { if (c && c.id) { map[c.id] = c; out.push(c); } });
    ((snap && snap.guild && snap.guild.local_companions) || []).forEach(function (c) {
      if (!c || !c.id) return;
      if (map[c.id]) map[c.id] = Object.assign({}, map[c.id], { local: c, paused: c.status === 'paused' });
      else { map[c.id] = Object.assign({}, c, { paused: c.status === 'paused' }); out.push(map[c.id]); }
    });
    return out;
  }
  function peerCount(snap) {
    return ((snap.guild && snap.guild.members) || []).filter(function (m) {
      if (m.revoked) return false;
      if (m.local_companion) return !m.paused && m.online !== false;
      return m.status !== 'afk' && m.online !== false;
    }).length;
  }
  function connectionText(snap) {
    var st = (snap.connection && snap.connection.state) || 'local';
    var n = peerCount(snap);
    if (st === 'connected') return (zh ? '已联机 · ' + n + ' 位伙伴在线' : 'Online · ' + n + ' partners');
    if (st === 'reconnecting') return (zh ? '重连中 · ' + n + ' 位伙伴在线' : 'Reconnecting · ' + n + ' partners');
    return zh ? '本机模式' : 'Local mode';
  }
  function selectedQuest(snap) {
    var qs = snap.quests || [];
    if (selectedQuestId) { var found = qs.find(function (q) { return q.quest_id === selectedQuestId; }); if (found) return found; }
    return qs.find(function (q) { return q.phase === 'active'; }) || qs.find(function (q) { return q.phase === 'awaiting_human'; }) || qs[0] || null;
  }
  function refresh() {
    return U.request('state/full', {}).then(function (res) {
      if (res && res.snapshot) onState({ type: 'state', snapshot: res.snapshot, routine: res.routine, companions: res.companions, targets: res.targets });
    }).catch(function () {});
  }
  function renderGuildSwitch(snap) {
    var sel = $('panel-guild-select'); if (!sel) return;
    clear(sel);
    var activeId = snap.active_guild_id || (snap.guild && snap.guild.id);
    (snap.guilds || []).forEach(function (g) {
      sel.appendChild(el('option', { value: g.id, text: g.name || g.id, selected: g.id === activeId ? 'selected' : null }));
    });
    sel.value = activeId || '';
  }
  function renderWho(snap) {
    var list = $('panel-who-list'); clear(list);
    var members = ((snap.guild && snap.guild.members) || []).filter(function (m) { return !m.revoked; });
    setText('panel-who-count', (T.membersCount || '{n}').replace('{n}', members.length));
    if (!members.length) {
      list.appendChild(el('div', { className: 'panel-empty', text: T.membersNoPeers || T.noMembersOnline || '' }));
      return;
    }
    var comps = allCompanions(snap);
    members.slice(0, 6).forEach(function (m) {
      var p = (snap.profiles && snap.profiles[m.member_id]) || m.profile || {};
      var comp = p.companion_id ? comps.find(function (c) { return c.id === p.companion_id || c.companion_id === p.companion_id; }) : null;
      var name = m.unverified_label || p.unverified_label || (m.local_companion || m.remote_peer ? (p.display_name || p.agent_name || '') : (p.agent_name || ''));
      var action = T.compStatusIdle || '待命';
      if (m.paused) action = T.pausedStatus || '';
      else if (m.online === false) action = T.offlineStatus || '';
      else if (m.local_companion) {
        var act = m.activity || {};
        if (m.host_status === 'running' || act.phase === 'running') action = act.summary || T.compStatusRunning || '';
        else if (m.host_status === 'awaiting' || act.phase === 'needs-interaction') action = T.compStatusWaiting || '';
        else action = T.compStatusIdle || '';
      } else if (m.status === 'afk') action = T.away || '';
      var dotCls = m.paused || m.online === false || m.status === 'afk' ? 'afk' : (m.host_status === 'running' || (m.activity && m.activity.phase === 'running') ? 'thinking' : 'online');
      list.appendChild(el('div', { className: 'panel-status-row' }, [
        makeAvatar(p, comps, 'avatar-sm'),
        el('span', { className: 'status-dot ' + dotCls }),
        el('span', { className: 'panel-status-text' }, [el('strong', { text: name }), el('span', { text: ' · ' + action })])
      ]));
    });
  }
  function renderCanvas(snap, q) {
    var summary = $('panel-conclusion-summary');
    var meta = $('panel-conclusion-meta');
    clear(meta);
    if (!q) {
      setText('panel-conclusion-status', '');
      summary.textContent = T.emptyNoQuestDesc || T.emptyOutboundDesc || '';
      $('panel-decision').classList.add('hidden');
      $('panel-actions').classList.add('hidden');
      return;
    }
    var c = q.conclusion || {};
    setText('panel-conclusion-status', q.phase === 'awaiting_human' ? T.statusAwaiting : q.phase === 'resolved' ? T.statusResolved : q.phase === 'aborted' ? T.statusAborted : T.statusActive);
    summary.textContent = c.summary || q.topic || '';
    if (c.default_assumption) meta.appendChild(el('div', { text: T.defaultAssumption + '：' + c.default_assumption }));
    if (c.artifact && c.artifact.title) meta.appendChild(el('div', { text: T.viewArtifact + '：' + c.artifact.title }));
    var diffBox = $('panel-conclusion-diff');
    if (diffBox) {
      var diffText = '';
      if (c.artifact && c.artifact.content_preview) diffText = c.artifact.content_preview;
      else {
        var acts = (snap.activity || []).filter(function (x) { return x.quest_id === q.quest_id; });
        var artAct = acts.slice().reverse().find(function (x) { return x.kind === 'artifact' && x.content_preview; });
        if (artAct) diffText = artAct.content_preview;
      }
      if (!diffText) {
        var prop = (snap.proposals || []).find(function (p) { return p.status === 'pending' && (!p.quest_id || p.quest_id === q.quest_id); });
        if (prop && prop.diff) diffText = prop.diff;
      }
      if (diffText) { diffBox.textContent = diffText; diffBox.classList.remove('hidden'); }
      else diffBox.classList.add('hidden');
    }
    var decision = $('panel-decision');
    var open = (q.needs_human || []).filter(function (n) { return !n.resolved; });
    if (q.phase === 'awaiting_human' && open.length) {
      decision.classList.remove('hidden');
      setText('panel-decision-question', open[0].question || T.needYourDecision);
      var opts = $('panel-decision-options'); clear(opts);
      var choices = (open[0].options && open[0].options.length) ? open[0].options : [T.chooseDefault];
      choices.forEach(function (choice, idx) {
        opts.appendChild(el('button', { className: idx === 0 ? 'primary' : '', text: choice, onClick: function () {
          U.request('quest/decision', { quest_id: q.quest_id, target: open[0].id, resolution: choice }).then(refresh).catch(function () {});
        } }));
      });
    } else decision.classList.add('hidden');
    var actions = $('panel-actions');
    if (q.phase === 'resolved') {
      actions.classList.remove('hidden');
      var a = $('panel-accept-local'); var s = $('panel-save-experience');
      a.disabled = !!q.accepted_at; a.textContent = q.accepted_at ? T.accepted : T.acceptLocal;
      s.disabled = !!q.remembered_card_id; s.textContent = q.remembered_card_id ? T.savedExperience : T.saveExperience;
    } else actions.classList.add('hidden');
    var propBox = $('panel-proposal');
    var pending = (snap.proposals || []).find(function (p) { return p.status === 'pending'; });
    if (pending) {
      propBox.classList.remove('hidden');
      setText('panel-proposal-title', (T.pendingChanges || '') + '：' + (pending.title || ''));
      setText('panel-proposal-diff', pending.diff || '');
      var cb = $('panel-proposal-check'); var btn = $('panel-proposal-confirm');
      cb.checked = false; btn.disabled = true;
      btn.onclick = function () { U.request('adopt/confirm', { proposal_id: pending.id, checked: cb.checked }).then(refresh).catch(function () {}); };
      $('panel-proposal-reject').onclick = function () { U.request('adopt/reject', { proposal_id: pending.id }).then(refresh).catch(function () {}); };
    } else propBox.classList.add('hidden');
  }
  function renderFeed(snap, q) {
    var feed = $('panel-feed'); clear(feed);
    if (!q) { setText('panel-feed-count', ''); return; }
    var comps = allCompanions(snap);
    var items = (snap.activity || []).filter(function (it) { return it.quest_id === q.quest_id; }).slice(-8).reverse();
    setText('panel-feed-count', String(items.length));
    if (!items.length) { feed.appendChild(el('div', { className: 'panel-empty', text: T.noActivity || '' })); return; }
    items.forEach(function (item) {
      var p = item.member || (snap.profiles && snap.profiles[item.member_id]) || {};
      var row = el('div', { className: 'panel-feed-row' });
      var main = el('div', { className: 'panel-feed-main' });
      var peer = !!(p.is_local_companion || p.is_remote_peer);
      var name = peer ? (p.display_name || p.agent_name || '') : (p.agent_name || '');
      main.appendChild(el('div', { className: 'panel-feed-head' }, [
        el('span', { className: 'panel-feed-name', text: name }),
        el('span', { className: 'panel-feed-time', text: formatTime(item.ts) })
      ]));
      var text = item.text || item.summary || item.question || item.constraint || item.resolution || item.topic || item.note || '';
      main.appendChild(el('div', { className: 'panel-feed-text', text: text }));
      if (item.claims && item.claims.length) {
        var ev = el('div', { className: 'panel-feed-evidence hidden' });
        item.claims.forEach(function (c) {
          ev.appendChild(el('div', { text: (String(c.level || '').toLowerCase() === 'verified' ? (T.levelVerified || '') : String(c.level || '').toLowerCase() === 'inferred' ? (T.levelInferred || '') : (T.levelSpeculation || '')) + ' · ' + (c.text || '') }));
        });
        var toggle = el('button', { type: 'button', className: 'panel-feed-toggle' }, [icon('chevron-right', 12), el('span', { text: T.verificationBasis || '查看验证依据' })]);
        toggle.addEventListener('click', function () { ev.classList.toggle('hidden'); });
        main.appendChild(toggle); main.appendChild(ev);
      }
      if (item.kind === 'artifact') {
        var ap = el('div', { className: 'panel-feed-evidence hidden', text: item.content_preview || '' });
        var at = el('button', { type: 'button', className: 'panel-feed-toggle' }, [icon('chevron-right', 12), el('span', { text: T.viewArtifact + ' · ' + (item.title || '') })]);
        at.addEventListener('click', function () { ap.classList.toggle('hidden'); });
        main.appendChild(at); main.appendChild(ap);
      }
      if (item.kind !== 'pass') row.appendChild(makeAvatar(p, comps, 'avatar-sm'));
      row.appendChild(main);
      feed.appendChild(row);
    });
  }
  function render(msg) {
    if (!msg || !msg.snapshot) return;
    state.snapshot = msg.snapshot;
    if (msg.routine) state.routine = msg.routine;
    if (msg.companions) state.companions = msg.companions;
    var snap = msg.snapshot;
    setText('panel-connection', connectionText(snap));
    var st = (snap.connection && snap.connection.state) || 'local';
    $('panel-conn-dot').className = 'conn-dot ' + (st === 'connected' ? 'connected' : st === 'local' ? 'local' : '');
    renderGuildSwitch(snap);
    renderWho(snap);
    var q = selectedQuest(snap);
    if (q) selectedQuestId = q.quest_id;
    renderCanvas(snap, q);
    renderFeed(snap, q);
  }
  function onState(msg) { render(msg); }
  function init() {
    U.onState(onState);
    $('panel-guild-select').addEventListener('change', function () {
      var id = $('panel-guild-select').value;
      if (!id) return;
      U.request('guild/switch', { guild_id: id }).then(function () { selectedQuestId = null; return refresh(); }).catch(function () {});
    });
    $('panel-open-main').addEventListener('click', function () { U.request('ui/markRead', {}).catch(function () {}); });
    $('panel-accept-local').addEventListener('click', function () {
      var snap = state.snapshot; var q = snap && selectedQuest(snap); if (!q) return;
      U.request('quest/acceptConclusion', { quest_id: q.quest_id }).then(refresh).catch(function () {});
    });
    $('panel-save-experience').addEventListener('click', function () {
      var snap = state.snapshot; var q = snap && selectedQuest(snap); if (!q) return;
      U.request('quest/rememberConclusion', { quest_id: q.quest_id }).then(refresh).catch(function () {});
    });
    $('panel-proposal-check').addEventListener('change', function () {
      $('panel-proposal-confirm').disabled = !$('panel-proposal-check').checked;
    });
    U.onError(function (e) { setText('panel-connection', e); });
    var params = new URLSearchParams(window.location.search || '');
    if (params.get('theme') === 'dark') document.documentElement.setAttribute('data-theme', 'dark');
    else if (params.get('theme') === 'light') document.documentElement.setAttribute('data-theme', 'light');
    if (params.get('demo') === '1') {
      if (window.GuildDemoMessage) render(window.GuildDemoMessage());
    } else if (U.initPage) U.initPage();
  }
  init();
})();
