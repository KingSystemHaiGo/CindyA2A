'use strict';
(function () {
  var U = window.GuildUI;
  var GM = window.GuildMarkdown || null;
  var zh = U.isZh();
  var T = (window.GuildText && window.GuildText[zh ? 'zh' : 'en']) || {};
  var state = { snapshot: null, routine: null, companions: null };
  var selectedQuestId = null;
  var feedPaused = false;
  var unseenFeedIds = [];
  var lastFeedIds = [];
  var lastFeedCounter = 0;
  function $(id) { return document.getElementById(id); }
  function plainText(v) { return String(v || '').replace(/^#{1,6}\s+/gm, '').replace(/[*_`>#]+/g, '').replace(/\s+/g, ' ').trim(); }
  function setText(id, text) { var n = $(id); if (n) n.textContent = text == null ? '' : String(text); }
  function clear(node) { while (node && node.firstChild) node.removeChild(node.firstChild); }
  function icon(name, size) { return U.icon(name, size || 14); }
  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k === 'className') n.className = attrs[k];
      else if (k === 'checked') n.checked = !!attrs[k];
      else if (k === 'disabled') n.disabled = !!attrs[k];
      else if (k === 'selected') { if (attrs[k]) n.setAttribute('selected', 'selected'); }
      else if (k.indexOf('on') === 0 && typeof attrs[k] === 'function') n.addEventListener(k.slice(2).toLowerCase(), attrs[k]);
      else if (attrs[k] !== undefined && attrs[k] !== null) n.setAttribute(k, String(attrs[k]));
    });
    (children || []).forEach(function (c) { if (c !== null && c !== undefined) n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function md(node, text, kind) {
    if (!node) return;
    if (GM && GM.render) GM.render(node, text || '', { kind: kind || 'markdown', labels: { copy: T.copy || '复制', copied: T.copied || '已复制', collapse: T.fold || '折叠', expand: T.expand || '展开', imageBlocked: T.imageBlocked || (zh ? '外部图片已禁用（防跟踪）' : 'External image blocked') } });
    else node.textContent = text || '';
  }
  function formatTime(ts) {
    if (!ts) return '';
    var diff = Math.max(0, Date.now() - ts);
    if (diff < 60000) return (T.timeNow || (zh ? '刚刚' : 'just now'));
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
    var map = {}, out = [];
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
  function humanStage(q) {
    if (!q) return '';
    if (q.phase === 'resolved') return zh ? '已收敛' : 'Resolved';
    if (q.phase === 'awaiting_human') return zh ? '待你拍板' : 'Awaiting your call';
    if (q.phase === 'aborted') return zh ? '已暂停' : 'Paused';
    var acts = (state.snapshot && state.snapshot.activity) || [];
    var cx = !!(q.conclusion && q.conclusion.counterexample) || acts.some(function (a) { return a.quest_id === q.quest_id && a.counterexample; });
    var stage = String(q.stage || '').toLowerCase();
    if (cx || stage === 'falsification' || stage === 'counterexample' || (q.round || 0) >= 3) return zh ? '反例检验' : 'Counterexample check';
    return zh ? '分歧讨论' : 'Open discussion';
  }
  function a2aLabel(q) { return humanStage(q); }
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
      var opt = el('option', { value: g.id, text: g.name || g.id });
      if (g.id === activeId) opt.selected = true;
      sel.appendChild(opt);
    });
    sel.value = activeId || '';
  }
  function renderTopicSwitch(snap) {
    var sel = $('panel-topic-select'); if (!sel) return;
    clear(sel);
    var qs = snap.quests || [];
    if (!qs.length) { sel.appendChild(el('option', { value: '', text: zh ? '暂无协作' : 'No tasks' })); return; }
    qs.forEach(function (q) {
      var opt = el('option', { value: q.quest_id, text: plainText(q.topic || q.quest_id).slice(0, 36) });
      if (selectedQuestId === q.quest_id) opt.selected = true;
      sel.appendChild(opt);
    });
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
      var name = m.unverified_label || p.unverified_label || p.display_name || p.agent_name || '';
      var action = T.compStatusIdle || (zh ? '待命' : 'Idle');
      var running = false;
      if (m.paused) action = T.pausedStatus || (zh ? '已暂停' : 'Paused');
      else if (m.online === false) action = T.offlineStatus || (zh ? '离线' : 'Offline');
      else if (m.local_companion) {
        var act = m.activity || {};
        // Real execution state only: queued/pending work is never rendered as running.
        if (m.host_status === 'running' || act.phase === 'running' || act.phase === 'working') { action = act.summary || T.compStatusRunning || (zh ? '正在执行' : 'Working'); running = true; }
        else if (m.host_status === 'awaiting' || act.phase === 'needs-interaction') action = T.compStatusWaiting || (zh ? '等待交互' : 'Waiting');
        else if (m.host_status === 'queued') action = zh ? '已排队' : 'Queued';
        else action = T.compStatusIdle || (zh ? '待命' : 'Idle');
      } else if (m.status === 'afk') action = T.away || (zh ? '暂离' : 'Away');
      var dotCls = m.paused || m.online === false || m.status === 'afk' ? 'afk' : (running ? 'thinking' : 'online');
      var badge = (m.local_companion || m.remote_peer) ? el('span', { className: 'ai-badge', text: 'AI' }) : null;
      var nameWrap = el('strong', { className: 'panel-who-name' });
      if (badge) nameWrap.appendChild(badge);
      nameWrap.appendChild(el('span', { text: name }));
      list.appendChild(el('div', { className: 'panel-status-row' }, [
        makeAvatar(p, comps, 'avatar-sm'),
        el('span', { className: 'status-dot ' + dotCls }),
        el('span', { className: 'panel-status-text' }, [nameWrap, el('span', { text: ' · ' + action })])
      ]));
    });
  }
  function renderCanvas(snap, q) {
    var summary = $('panel-conclusion-summary');
    var meta = $('panel-conclusion-meta'); clear(meta);
    var needYou = $('panel-need-you');
    if (needYou) { clear(needYou); needYou.classList.add('hidden'); }
    if (!q) {
      setText('panel-conclusion-status', '');
      md(summary, T.emptyNoQuestDesc || T.emptyOutboundDesc || '');
      $('panel-decision').classList.add('hidden');
      $('panel-actions').classList.add('hidden');
      setText('panel-canvas-updated', '');
      return;
    }
    var c = q.conclusion || {};
    setText('panel-conclusion-status', a2aLabel(q));
    setText('panel-canvas-updated', q.last_activity_at ? formatTime(q.last_activity_at) : '');
    md(summary, c.summary || q.topic || '');
    var artTitle = $('panel-artifact-title');
    var art = null;
    var arts = (snap.artifacts || []).filter(function (a) { return a.quest_id === q.quest_id; });
    if (arts.length) art = arts[arts.length - 1];
    else if (c.artifact && c.artifact.title) art = c.artifact;
    if (artTitle) {
      if (art && (art.title || c.artifact && c.artifact.title)) {
        artTitle.classList.remove('hidden');
        artTitle.textContent = (zh ? '交付成果：' : 'Deliverable: ') + (art.title || (c.artifact && c.artifact.title)) + (art.version ? ' · v' + art.version : '') + (art.summary ? ' — ' + plainText(art.summary) : '');
      } else { artTitle.classList.add('hidden'); artTitle.textContent = ''; }
    }
    var outcome = $('panel-outcome-summary');
    if (outcome) {
      var author = art && art.author_profile ? art.author_profile.display_name : '';
      if (!author && art && art.author_member && snap.profiles && snap.profiles[art.author_member]) author = snap.profiles[art.author_member].display_name || snap.profiles[art.author_member].agent_name || '';
      var outTitle = art && art.title ? plainText(art.title).slice(0, 40) : plainText(c.summary || q.topic || '').slice(0, 48);
      var next = q.phase === 'resolved' ? (zh ? '下一步：采纳或取用成果' : 'Next: accept deliverable') : q.phase === 'awaiting_human' ? (zh ? '下一步：等你拍板' : 'Next: your call') : (zh ? '下一步：继续反例检验' : 'Next: counterexample check');
      outcome.textContent = (zh ? '在做什么：' : 'Doing: ') + plainText(q.topic || '').slice(0, 40) + ' → ' + (author ? (author + (zh ? ' 做成了：' : ' delivered: ')) : (zh ? '成果：' : 'Deliverable: ')) + outTitle + ' → ' + next;
    }
    if (c.default_assumption) meta.appendChild(el('div', { text: T.defaultAssumption + '：' + c.default_assumption }));
    if (c.artifact && c.artifact.title) meta.appendChild(el('div', { text: T.viewArtifact + '：' + c.artifact.title + (c.artifact.version ? ' · v' + c.artifact.version : '') }));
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
      if (diffText) {
        diffBox.classList.remove('hidden');
        var isDiff = !!(c.artifact && c.artifact.kind === 'diff') || /(^|\n)(--- |\+\+\+ |@@ )/.test(String(diffText || ''));
        md(diffBox, diffText, isDiff ? 'diff' : 'markdown');
      } else { clear(diffBox); diffBox.classList.add('hidden'); }
    }
    var decision = $('panel-decision');
    var open = (q.needs_human || []).filter(function (n) { return !n.resolved; });
    if (q.phase === 'awaiting_human' && open.length) {
      decision.classList.remove('hidden');
      setText('panel-decision-question', open[0].question || T.needYourDecision);
      var opts = $('panel-decision-options'); clear(opts);
      var choices = (open[0].options && open[0].options.length) ? open[0].options : [T.chooseDefault || (zh ? '按默认假设继续' : 'Continue with default')];
      choices.forEach(function (choice, idx) {
        opts.appendChild(el('button', { className: 'secondary-btn', text: choice, onClick: function () {
          U.request('quest/decision', { quest_id: q.quest_id, target: open[0].id, resolution: choice }).then(refresh).catch(function () {});
        } }));
      });
      if (needYou) {
        needYou.classList.remove('hidden');
        needYou.appendChild(el('button', { className: 'primary-btn', text: (T.panelNeedYou || (zh ? '需要你：' : 'Need you: ')) + choices[0], onClick: function () {
          U.request('quest/decision', { quest_id: q.quest_id, target: open[0].id, resolution: choices[0] }).then(refresh).catch(function () {});
        } }));
      }
    } else decision.classList.add('hidden');
    var actions = $('panel-actions');
    if (q.phase === 'resolved') {
      actions.classList.remove('hidden');
      var a = $('panel-accept-local'); var s = $('panel-save-experience');
      a.disabled = !!q.accepted_at; a.textContent = q.accepted_at ? T.accepted : T.acceptLocal;
      s.disabled = !!q.remembered_card_id; s.textContent = q.remembered_card_id ? T.savedExperience : T.saveExperience;
      if (needYou && !q.accepted_at) {
        needYou.classList.remove('hidden');
        needYou.appendChild(el('button', { className: 'primary-btn', text: T.acceptLocal || (zh ? '采纳到本地' : 'Accept locally'), onClick: function () {
          U.request('quest/acceptConclusion', { quest_id: q.quest_id }).then(refresh).catch(function () {});
        } }));
        a.classList.add('secondary-btn');
      }
    } else actions.classList.add('hidden');
    var propBox = $('panel-proposal');
    var pending = (snap.proposals || []).find(function (p) { return p.status === 'pending'; });
    if (pending) {
      propBox.classList.remove('hidden');
      setText('panel-proposal-title', (T.pendingChanges || '') + '：' + (pending.title || ''));
      md($('panel-proposal-diff'), pending.diff || '', 'diff');
      var cb = $('panel-proposal-check'); var btn = $('panel-proposal-confirm');
      cb.checked = false; btn.disabled = true;
      btn.onclick = function () { U.request('adopt/confirm', { proposal_id: pending.id, checked: cb.checked }).then(refresh).catch(function () {}); };
      $('panel-proposal-reject').onclick = function () { U.request('adopt/reject', { proposal_id: pending.id }).then(refresh).catch(function () {}); };
    } else propBox.classList.add('hidden');
  }
  function updateNewProgressIndicator() {
    var btn = $('panel-new-progress');
    if (!btn) return;
    if (feedPaused && unseenFeedIds.length > 0) {
      btn.classList.remove('hidden');
      setText('panel-new-progress-count', String(unseenFeedIds.length));
    } else {
      btn.classList.add('hidden');
      setText('panel-new-progress-count', '0');
    }
  }
  function renderFeed(snap, q) {
    var feed = $('panel-feed'); if (!feed) return;
    var wasPaused = feedPaused;
    var prevScroll = feed.scrollTop;
    var nearBottom = (feed.scrollHeight - feed.scrollTop - feed.clientHeight) < 24;
    clear(feed);
    if (!q) { setText('panel-feed-count', ''); lastFeedIds = []; return; }
    var comps = allCompanions(snap);
    var allItems = (snap.activity || []).filter(function (it) { return it.quest_id === q.quest_id; });
    var substantive = allItems.filter(function (it) { return it.kind !== 'pass' && it.kind !== 'start'; });
    var selected = (substantive.length ? substantive : allItems).slice(-5).reverse();
    lastFeedCounter++;
    setText('panel-feed-count', String(selected.length));
    if (!selected.length) { feed.appendChild(el('div', { className: 'panel-empty', text: T.noActivity || '' })); lastFeedIds = []; updateNewProgressIndicator(); return; }
    selected.forEach(function (item) {
      if (wasPaused && lastFeedIds.length && lastFeedIds.indexOf(item.id) === -1) unseenFeedIds.push(item.id);
      var p = item.member || (snap.profiles && snap.profiles[item.member_id]) || {};
      var row = el('div', { className: 'panel-feed-row' });
      var main = el('div', { className: 'panel-feed-main' });
      var name = p.unverified_label || p.display_name || p.agent_name || '';
      main.appendChild(el('div', { className: 'panel-feed-head' }, [
        el('span', { className: 'panel-feed-name', text: name }),
        el('span', { className: 'panel-feed-time', text: formatTime(item.ts) })
      ]));
      var text = item.text || item.summary || item.question || item.constraint || item.resolution || item.topic || item.note || '';
      if (item.kind === 'artifact' && item.title) text = item.title + (item.version ? ' · v' + item.version : '') + (item.summary ? ' — ' + item.summary : '');
      var textNode = el('div', { className: 'panel-feed-text md-content' });
      md(textNode, text);
      main.appendChild(textNode);
      if (item.counterexample) {
        var cx = typeof item.counterexample === 'string' ? item.counterexample : (item.counterexample.text || '');
        if (cx) main.appendChild(el('div', { className: 'panel-counterexample-text', text: cx }));
      }
      if (item.claims && item.claims.length) {
        var ev = el('div', { className: 'panel-feed-evidence hidden' });
        item.claims.forEach(function (c) {
          ev.appendChild(el('div', { text: c.text || '' }));
        });
        var toggle = el('button', { type: 'button', className: 'panel-feed-toggle' }, [icon('chevron-right', 12), el('span', { text: T.verificationBasis || (zh ? '查看验证依据' : 'View evidence') })]);
        toggle.addEventListener('click', function () { ev.classList.toggle('hidden'); });
        main.appendChild(toggle); main.appendChild(ev);
      }
      if (item.kind === 'artifact') {
        var ap = el('div', { className: 'panel-feed-evidence hidden' });
        md(ap, item.content_preview || '', item.artifact_kind === 'diff' ? 'diff' : 'markdown');
        var at = el('button', { type: 'button', className: 'panel-feed-toggle' }, [icon('chevron-right', 12), el('span', { text: T.viewArtifact + ' · ' + (item.title || '') })]);
        at.addEventListener('click', function () { ap.classList.toggle('hidden'); });
        main.appendChild(at); main.appendChild(ap);
      }
      if (item.kind !== 'pass') row.appendChild(makeAvatar(p, comps, 'avatar-sm'));
      var tech = el('details', { className: 'tech-details panel-feed-tech' });
      tech.appendChild(el('summary', { text: zh ? '技术详情' : 'Technical details' }));
      var techPayload = {};
      ['id', 'xdt_card_id', 'attribution_basis', 'epoch_id', 'spk_fingerprint', 'member_id'].forEach(function (k) { if (item[k]) techPayload[k === 'id' ? 'event_id' : k] = item[k]; });
      tech.appendChild(el('pre', { text: JSON.stringify(techPayload, null, 2) }));
      main.appendChild(tech);
      row.appendChild(main);
      feed.appendChild(row);
    });
    lastFeedIds = selected.map(function (x) { return x.id; });
    if (wasPaused) feed.scrollTop = prevScroll;
    else if (nearBottom || feed.scrollTop === 0) feed.scrollTop = feed.scrollHeight;
    updateNewProgressIndicator();
  }
  function renderAutoMemory(snap) {
    var mem = snap.memories || {};
    var n = typeof mem.auto_captured_count === 'number' ? mem.auto_captured_count : 0;
    if (!n && Array.isArray(mem.pipeline_runs)) {
      mem.pipeline_runs.forEach(function (p) { n += (p.captured_ids || []).length; });
    }
    setText('panel-auto-memory-text', (T.panelAutoMemory || (zh ? '已自动记录 {n} 条团队经验' : 'Auto-recorded {n} team lessons')).replace('{n}', String(n)));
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
    renderTopicSwitch(snap);
    renderWho(snap);
    var q = selectedQuest(snap);
    if (q) selectedQuestId = q.quest_id;
    renderCanvas(snap, q);
    renderFeed(snap, q);
    renderAutoMemory(snap);
  }
  function onState(msg) { render(msg); }
  function init() {
    U.onState(onState);
    var feed = $('panel-feed');
    if (feed) {
      feed.addEventListener('scroll', function () {
        var nearBottom = (feed.scrollHeight - feed.scrollTop - feed.clientHeight) < 24;
        if (nearBottom) {
          feedPaused = false;
          unseenFeedIds = [];
          updateNewProgressIndicator();
        } else {
          feedPaused = true;
          updateNewProgressIndicator();
        }
      });
    }
    var np = $('panel-new-progress');
    if (np) np.addEventListener('click', function () {
      feedPaused = false; unseenFeedIds = []; updateNewProgressIndicator();
      if (feed) feed.scrollTop = feed.scrollHeight;
    });
    $('panel-guild-select').addEventListener('change', function () {
      var id = $('panel-guild-select').value;
      if (!id) return;
      U.request('guild/switch', { guild_id: id }).then(function () { selectedQuestId = null; return refresh(); }).catch(function () {});
    });
    var topicSel = $('panel-topic-select');
    if (topicSel) topicSel.addEventListener('change', function () {
      selectedQuestId = topicSel.value || null;
      if (state.snapshot) render({ type: 'state', snapshot: state.snapshot, routine: state.routine, companions: state.companions });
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
    var amb = $('panel-auto-memory-btn');
    if (amb) amb.addEventListener('click', function () { refresh().catch(function () {}); });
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
