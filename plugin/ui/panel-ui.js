'use strict';
(function () {
  var U = window.GuildUI;
  var zh = U.isZh();
  function $(id) { return document.getElementById(id); }
  if (!zh) {
    $('panel-connection').textContent = 'Connection: idle';
    $('panel-quests').textContent = 'Active quests: 0';
    $('panel-inbox').textContent = 'Pending: 0';
    $('panel-routine').textContent = 'Auto-wake: unbound';
    $('panel-open-main').textContent = 'Open Partner Guild';
  }
  function render(msg) {
    if (!msg || !msg.snapshot) return;
    var snap = msg.snapshot;
    var conn = snap.connection || {};
    $('panel-connection').textContent = (zh ? '连接：' : 'Connection: ') + (conn.state || 'disconnected');
    $('panel-conn-dot').className = 'dot ' + (conn.state === 'connected' ? 'ok' : '');
    var activeQuests = (snap.quests || []).filter(function (q) { return !q.aborted; }).length;
    $('panel-quests').textContent = (zh ? '攻坚中：' : 'Active quests: ') + activeQuests;
    var pending = (snap.inbox && snap.inbox.pending_count) || 0;
    $('panel-inbox').textContent = (zh ? '待办：' : 'Pending: ') + pending;
    var routine = (msg && msg.routine) || snap.routine || {};
    $('panel-routine').textContent = (zh ? '自动唤醒：' : 'Auto-wake: ') + (routine.listening ? 'listening' : (routine.status || 'unbound'));
  }
  U.onState(render);
  U.onError(function (e) { $('panel-connection').textContent = 'Error: ' + e; });
  $('panel-open-main').addEventListener('click', function () {
    U.request('state/snapshot', {}).catch(function () {});
  });
  U.initPage();
})();
