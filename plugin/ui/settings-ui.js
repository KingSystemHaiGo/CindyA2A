'use strict';
(function () {
  var U = window.GuildUI;
  var zh = U.isZh();
  var T = zh ? {
    hint: '点选一位真实 Cindy 伙伴作为你的出战伙伴；暂无授权时可手动填写昵称与伙伴名。',
    saveProfile: '保存名片', save: '保存门禁配置', saved: '已保存', profileSaved: '名片已保存',
    routine: '自动唤醒：', ready: '已就绪', unbound: '未绑定', tech: '安全与技术详情',
    unavailable: '当前宿主暂未开放伙伴读取，可手动填写昵称与伙伴名继续使用。'
  } : {
    hint: 'Pick a real Cindy companion as your active partner; type a nickname and partner name when unavailable.',
    saveProfile: 'Save profile', save: 'Save gate settings', saved: 'Saved', profileSaved: 'Profile saved',
    routine: 'Auto-wake: ', ready: 'Ready', unbound: 'Unbound', tech: 'Security & technical details',
    unavailable: 'Companions are not available or not authorized; type a nickname and partner name to continue.'
  };
  function $(id) { return document.getElementById(id); }
  var dirty = false;
  var profileDirty = false;
  var selectedCompanionId = null;
  var companions = [];
  function el(tag, attrs, children) {
    var n = document.createElement(tag);
    if (attrs) Object.keys(attrs).forEach(function (k) {
      if (k === 'text') n.textContent = attrs[k];
      else if (k === 'className') n.className = attrs[k];
      else if (k === 'onClick') n.addEventListener('click', attrs[k]);
      else n.setAttribute(k, String(attrs[k]));
    });
    (children || []).forEach(function (c) { n.appendChild(typeof c === 'string' ? document.createTextNode(c) : c); });
    return n;
  }
  function avatar(comp) {
    var av = comp && comp.avatar ? comp.avatar : { src: null, fallback: '伴' };
    var n = el('span', { className: 'avatar avatar-sm' });
    if (av.src && String(av.src).indexOf('data:image/') === 0) n.appendChild(el('img', { src: av.src, alt: 'avatar' }));
    else n.textContent = Array.from(String(av.fallback || '伴'))[0] || '伴';
    return n;
  }
  if (!zh) {
    $('settings-companion-hint').textContent = T.hint;
    $('settings-save-profile').textContent = T.saveProfile;
    $('settings-save').textContent = T.save;
    $('settings-routine').textContent = T.routine + T.unbound;
    document.querySelector('#settings-tech-details summary').textContent = T.tech;
  }
  function renderPicker(snap) {
    var root = $('settings-companion-picker'); while (root.firstChild) root.removeChild(root.firstChild);
    if (!companions.length) { root.appendChild(el('p', { className: 'panel-muted', text: (stateUnavailable() ? T.unavailable : T.hint) })); return; }
    companions.forEach(function (c) {
      var selected = selectedCompanionId === c.id;
      root.appendChild(el('button', { className: 'companion-card' + (selected ? ' selected' : ''), onClick: function () {
        selectedCompanionId = c.id;
        profileDirty = true;
        $('settings-agent-name').value = c.name;
        renderPicker(snap);
      } }, [
        avatar(c),
        el('div', { className: 'companion-info' }, [el('strong', { text: c.name }), el('span', { text: c.description || c.status || '' })]),
        el('span', { className: 'companion-status', text: c.status || '' })
      ]));
    });
  }
  var lastSnap = null;
  var companionUnavailable = false;
  function stateUnavailable() { return companionUnavailable; }
  U.onState(function (msg) {
    if (!msg || !msg.snapshot) return;
    var snap = msg.snapshot; lastSnap = snap;
    if (msg.companions) {
      companionUnavailable = msg.companions.available === false;
      companions = Array.isArray(msg.companions.companions) ? msg.companions.companions : [];
    } else {
      companions = snap.companions || [];
    }
    var id = snap.identity || {};
    $('settings-identity').textContent = id.fingerprint ? ((zh ? '成员 ' : 'Member ') + id.member_id + ' · ' + (id.algorithm || 'Ed25519') + ' · ' + id.fingerprint) : (zh ? '尚未初始化身份' : 'Identity not initialized');
    $('settings-boundary').textContent = (zh ? '私钥托管：' : 'Key storage: ') + (id.source || '-') + (id.boundary ? ' · ' + id.boundary : '');
    $('settings-pubkey').textContent = id.pubkey ? ((zh ? '公钥：' : 'Public key: ') + id.pubkey) : '';
    var conn = snap.connection || {};
    $('settings-relay').textContent = conn.relay_origin ? ((zh ? '中继：' : 'Relay: ') + conn.relay_origin + ' · ' + (conn.state || '')) : (zh ? '未固定中继' : 'No pinned relay');
    $('settings-data-dir').textContent = (zh ? '实例数据目录：' : 'Instance data dir: ') + ((snap.meta && snap.meta.data_dir) || '-');
    var routine = (msg.routine) || snap.routine || {};
    $('settings-routine').textContent = T.routine + (routine.listening ? T.ready : T.unbound);
    var localId = id.member_id;
    var profile = (snap.profiles && snap.profiles[localId]) || {};
    if (!profileDirty) {
      $('settings-display-name').value = profile.display_name || '';
      $('settings-agent-name').value = profile.agent_name || '';
      selectedCompanionId = profile.companion_id || null;
    }
    if (!dirty && snap.settings) {
      var s = snap.settings;
      $('settings-hourly').value = s.hourlyLimit || 15;
      $('settings-cooldown').value = Math.round((s.cooldownMs || 20000) / 1000);
      $('settings-wall-clock').value = Math.round((s.wallClockMs || 1800000) / 60000);
      $('settings-blind-timeout').value = Math.round((s.blindTimeoutMs || 600000) / 60000);
      $('settings-banned').value = (s.bannedWords || []).join('\n');
    }
    renderPicker(snap);
  });
  ['settings-display-name', 'settings-agent-name'].forEach(function (id) { $(id).addEventListener('input', function () { profileDirty = true; }); });
  ['settings-hourly', 'settings-cooldown', 'settings-wall-clock', 'settings-blind-timeout', 'settings-banned'].forEach(function (id) {
    $(id).addEventListener('input', function () { dirty = true; });
  });
  $('settings-save-profile').addEventListener('click', function () {
    var ds = $('settings-display-name').value.trim();
    var an = $('settings-agent-name').value.trim();
    if (!ds || !an) { $('settings-profile-saved').textContent = zh ? '请填写昵称与伙伴名' : 'Fill nickname and partner name'; return; }
    var chosen = companions.find(function (c) { return c.id === selectedCompanionId; });
    var payload = { display_name: ds, agent_name: an };
    if (chosen) { payload.companion_id = chosen.id; payload.avatar = chosen.avatar; }
    U.request('profile/save', payload).then(function () {
      profileDirty = false;
      $('settings-profile-saved').textContent = T.profileSaved;
    }).catch(function (e) { $('settings-profile-saved').textContent = e.message; });
  });
  $('settings-save').addEventListener('click', function () {
    U.request('settings/save', {
      hourlyLimit: Number($('settings-hourly').value),
      cooldownMs: Number($('settings-cooldown').value) * 1000,
      wallClockMs: Number($('settings-wall-clock').value) * 60000,
      blindTimeoutMs: Number($('settings-blind-timeout').value) * 60000,
      bannedWords: $('settings-banned').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean)
    }).then(function () {
      dirty = false;
      $('settings-saved').textContent = T.saved;
    }).catch(function (e) { $('settings-saved').textContent = e.message; });
  });
  U.onError(function (e) { $('settings-saved').textContent = e.message; });
  U.initPage();
})();
