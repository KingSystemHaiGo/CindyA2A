'use strict';
(function () {
  var U = window.GuildUI;
  var zh = U.isZh();
  var T = zh ? {
    title: '伙伴公会', conn: '连接：本地模式', quests: '攻坚中：0', pending: '待办：0', routine: '自动唤醒：未绑定',
    open: '打开伙伴公会', noPartners: '尚未连接伙伴', online: '在线', thinking: '思考中', afk: '暂离'
  } : {
    title: 'Partner Guild', conn: 'Connection: local', quests: 'Active quests: 0', pending: 'Pending: 0', routine: 'Auto-wake: unbound',
    open: 'Open Partner Guild', noPartners: 'No partners connected', online: 'Online', thinking: 'Thinking', afk: 'Away'
  };
  function $(id) { return document.getElementById(id); }
  var t = document.title;
  if (!zh) {
    document.title = T.title;
    $('panel-quests').textContent = T.quests;
    $('panel-inbox').textContent = T.pending;
    $('panel-routine').textContent = T.routine;
    $('panel-open-main').title = T.open;
  }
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
    var node = el('span', { className: 'avatar avatar-sm' });
    if (av.src && String(av.src).indexOf('data:image/') === 0) node.appendChild(el('img', { src: av.src, alt: 'avatar' }));
    else node.textContent = Array.from(String(av.fallback || '伴'))[0] || '伴';
    return node;
  }
  function render(msg) {
    if (!msg || !msg.snapshot) return;
    var snap = msg.snapshot;
    var g = snap.guild || {};
    var guildName = g.name || T.title;
    $('panel-guild-name').textContent = guildName;
    $('panel-guild-mark').textContent = Array.from(guildName)[0] || '公';
    var conn = snap.connection || {};
    var st = conn.state || 'local';
    var connText = st === 'connected' ? (zh ? '联机中' : 'Connected') : st === 'local' ? (zh ? '本地模式' : 'Local mode') : (zh ? '未连接' : 'Disconnected');
    $('panel-connection').textContent = connText;
    $('panel-conn-dot').className = 'conn-dot ' + (st === 'connected' ? 'connected' : st === 'local' ? 'local' : '');
    var quests = (snap.quests || []).filter(function (q) { return !q.aborted && q.phase !== 'closed'; }).length;
    $('panel-quests').textContent = (zh ? '攻坚中：' : 'Active quests: ') + quests;
    var pending = (snap.inbox && snap.inbox.pending_count) || 0;
    $('panel-inbox').textContent = (zh ? '待办：' : 'Pending: ') + pending;
    var routine = (msg && msg.routine) || snap.routine || {};
    $('panel-routine').textContent = (zh ? '自动唤醒：' : 'Auto-wake: ') + (routine.listening ? (zh ? '已就绪' : 'Ready') : (zh ? '未绑定' : 'Unbound'));
    var partnersRoot = $('panel-partners'); while (partnersRoot.firstChild) partnersRoot.removeChild(partnersRoot.firstChild);
    var members = ((g.members || []).filter(function (m) { return !m.revoked; })).slice(0, 4);
    var companions = (msg.companions && msg.companions.companions) || snap.companions || [];
    if (!members.length) partnersRoot.appendChild(el('div', { className: 'panel-muted', text: T.noPartners }));
    members.forEach(function (m) {
      var p = (snap.profiles && snap.profiles[m.member_id]) || m.profile || { agent_name: zh ? '伙伴' : 'Partner', display_name: zh ? '成员' : 'Member', avatar: { fallback: '伴' } };
      var comp = companions.find(function (c) { return c.id === p.companion_id; });
      var statusText = m.status === 'afk' ? T.afk : (comp && (comp.status === 'running' || (comp.activity && comp.activity.phase === 'running'))) ? T.thinking : T.online;
      partnersRoot.appendChild(el('div', { className: 'panel-partner-row' }, [
        avatar(p, companions),
        el('span', { className: 'name', text: p.agent_name || T.noPartners }),
        el('span', { className: 'panel-muted', text: (p.display_name || '') + ' · ' + statusText })
      ]));
    });
  }
  U.onState(render);
  U.onError(function (e) { $('panel-connection').textContent = e; });
  $('panel-open-main').addEventListener('click', function () { U.request('state/snapshot', {}).catch(function () {}); });
  U.initPage();
})();
