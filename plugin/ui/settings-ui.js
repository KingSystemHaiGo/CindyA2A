'use strict';
(function () {
  var U = window.GuildUI;
  var zh = U.isZh();
  function $(id) { return document.getElementById(id); }
  var dirty = false;
  U.onState(function (msg) {
    if (!msg || !msg.snapshot) return;
    var snap = msg.snapshot;
    var id = snap.identity || {};
    $('settings-identity').textContent = id.fingerprint
      ? ((zh ? '成员 ' : 'Member ') + id.member_id + ' · ' + id.algorithm + ' · ' + id.fingerprint)
      : (zh ? '尚未初始化身份' : 'Identity not initialized yet');
    $('settings-boundary').textContent = (zh ? '私钥托管：' : 'Key storage: ') + (id.source || '-') + (id.boundary ? ' · ' + id.boundary : '');
    $('settings-pubkey').textContent = id.pubkey ? ((zh ? '公钥：' : 'Public key: ') + id.pubkey) : '';
    $('settings-data-dir').textContent = (zh ? '实例数据目录：' : 'Instance data dir: ') + ((snap.meta && snap.meta.data_dir) || '-');
    var conn = snap.connection || {};
    $('settings-relay').textContent = conn.relay_origin
      ? ('origin: ' + conn.relay_origin + ' · SPKI: ' + (conn.spki_fingerprint || '-') + ' · ' + (conn.state || 'disconnected'))
      : (zh ? '未固定中继' : 'No pinned relay');
    var routine = (msg && msg.routine) || snap.routine || {};
    $('settings-routine').textContent = (zh ? '自动唤醒：' : 'Auto-wake: ') + (routine.listening ? 'listening' : (routine.status || 'unbound'));
    if (!dirty && snap.settings) {
      $('settings-hourly').value = snap.settings.hourlyLimit;
      $('settings-banned').value = (snap.settings.bannedWords || []).join('\n');
    }
  });
  $('settings-hourly').addEventListener('input', function () { dirty = true; });
  $('settings-banned').addEventListener('input', function () { dirty = true; });
  $('settings-save').addEventListener('click', function () {
    U.request('settings/save', {
      hourlyLimit: Number($('settings-hourly').value),
      bannedWords: $('settings-banned').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean),
    }).then(function () {
      dirty = false;
      $('settings-saved').textContent = zh ? '已保存' : 'Saved';
    }).catch(function (e) { $('settings-saved').textContent = e.message; });
  });
  U.onError(function (e) { $('settings-saved').textContent = e.message; });
  U.initPage();
})();
