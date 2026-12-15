'use strict';
(function () {
  var U = window.GuildUI;
  var zh = U.isZh();
  var T = (window.GuildText && window.GuildText[zh ? 'zh' : 'en']) || {};
  function $(id) { return document.getElementById(id); }
  if (T.appTitle) document.title = zh ? '公会状态' : 'Guild Status';
  if (T.openMembers) $('panel-open-main').title = T.openMembers;
  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k === 'className') n.className = attrs[k];
      else n.setAttribute(k, String(attrs[k]));
    });
    (children || []).forEach(function (c) { n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function avatar(profile, companions) {
    var comp = profile && profile.companion_id && companions ? companions.find(function (c) { return c.id === profile.companion_id; }) : null;
    var av = (comp && comp.avatar) || (profile && profile.avatar) || { src: null, fallback: '伴' };
    var n = el('span', { className: 'avatar avatar-sm' });
    if (av.src && String(av.src).indexOf('data:image/') === 0) n.appendChild(el('img', { src: av.src, alt: 'avatar' }));
    else n.textContent = Array.from(String(av.fallback || '伴'))[0] || '伴';
    return n;
  }
  function render(msg) {
    if (!msg || !msg.snapshot) return;
    var snap = msg.snapshot;
    var g = snap.guild || {};
    var guildName = g.name || T.appTitle || '伙伴公会';
    $('panel-guild-name').textContent = guildName;
    $('panel-guild-mark').textContent = Array.from(guildName)[0] || '公';
    var conn = snap.connection || {};
    var st = conn.state || 'local';
    var isZh = zh;
    var connText = st === 'connected' ? (T.connected || 'Connected') : st === 'local' ? (T.localMode || 'Local mode') : (T.disconnected || 'Disconnected');
    $('panel-connection').textContent = connText;
    $('panel-conn-dot').className = 'conn-dot ' + (st === 'connected' ? 'connected' : st === 'local' ? 'local' : '');
    var quests = (snap.quests || []).filter(function (q) { return !q.aborted && q.phase !== 'resolved'; }).length;
    $('panel-quests').textContent = (isZh ? '进行中：' : 'Active: ') + quests;
    var pendingProps = (snap.proposals || []).filter(function (p) { return p.status === 'pending'; }).length;
    $('panel-changes').textContent = (isZh ? '待确认：' : 'Pending: ') + pendingProps;
    var needs = (snap.quests || []).reduce(function (n, q) { return n + (q.needs_human || []).filter(function (x) { return !x.resolved; }).length; }, 0);
    $('panel-inbox').textContent = (isZh ? '待决定：' : 'Decisions: ') + needs;
    var routine = msg.routine || snap.routine || {};
    $('panel-routine').textContent = (isZh ? '自动响应：' : 'Auto-response: ') + (routine.listening ? (T.settingsAutoWakeReady || '').split(/[，,]/)[0] : (isZh ? '未绑定' : 'Unbound'));
    var rdot = $('panel-routine-dot'); if (rdot) rdot.className = 'dot' + (routine.listening ? ' ok' : '');
    var partnersRoot = $('panel-partners'); while (partnersRoot.firstChild) partnersRoot.removeChild(partnersRoot.firstChild);
    var members = ((g.members || []).filter(function (m) { return !m.revoked; })).slice(0, 4);
    var companions = (msg.companions && msg.companions.companions) || snap.companions || [];
    var local = (g.local_companions || []).slice();
    companions = companions.concat(local.map(function (c) { return Object.assign({}, c, { id: c.id, companion_id: c.companion_id || c.id, name: c.name, avatar: c.avatar }); }));
    if (!members.length) partnersRoot.appendChild(el('div', { className: 'panel-muted', text: isZh ? '尚未连接伙伴' : 'No partners connected' }));
    members.forEach(function (m) {
      var p = (snap.profiles && snap.profiles[m.member_id]) || m.profile || { agent_name: isZh ? '伙伴' : 'Partner', display_name: isZh ? '成员' : 'Member', avatar: { fallback: '伴' } };
      var comp = companions.find(function (c) { return c.id === p.companion_id || c.companion_id === p.companion_id; });
      var isLocal = !!m.local_companion;
      var statusText = isLocal
        ? (m.paused ? (T.pausedStatus || (isZh ? '已暂停' : 'Paused')) : (m.online === false ? (T.offlineStatus || (isZh ? '离线' : 'Offline')) : (m.host_status === 'running' ? (T.thinkingGroup || 'Thinking') : (T.online || 'Online'))))
        : (m.status === 'afk' ? (T.away || 'Away') : (comp && (comp.status === 'running' || (comp.activity && comp.activity.phase === 'running'))) ? (T.thinkingGroup || 'Thinking') : (T.online || 'Online'));
      partnersRoot.appendChild(el('div', { className: 'panel-partner-row' }, [
        avatar(p, companions),
        el('span', { className: 'name', text: isLocal ? (p.display_name || p.agent_name || '') : (p.agent_name || '') }),
        el('span', { className: 'panel-muted', text: (isLocal ? (m.description || p.description || '') : (p.display_name || '')) + ' · ' + statusText })
      ]));
    });
  }
  U.onState(render);
  U.onError(function (e) { $('panel-connection').textContent = e; });
  $('panel-open-main').addEventListener('click', function () { U.request('ui/markRead', {}).catch(function () {}); });
  U.initPage();
})();
