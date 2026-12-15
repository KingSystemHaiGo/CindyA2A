'use strict';
(function () {
  var U = window.GuildUI;
  var zh = U.isZh();
  var T = zh ? {
    title: '伙伴公会', quests: '攻坚', memory: '原子记忆', gate: '门禁与采纳',
    draftTitle: '10 秒发题', draftLabel: '用一句大白话描述要攻坚的目标', draftBtn: '起草四要素锚点',
    confirm: '确认锁死并发车', cancel: '取消草稿',
    inbox: '待处理事件（actionable inbox）', continue: '一键继续',
    members: '成员状态', l0: 'L0 目录（≤2KB）', cards: 'L1 原子卡片',
    signoff: '人类签字晋升', archive: '封入 L2', reject: '驳回', adopt: '确认采纳（已勾选）',
    noQuests: '暂无议题。', noInbox: '暂无待处理事件。', noMembers: '暂无成员。',
    noCards: '暂无卡片。', noProposals: '暂无待采纳提案。', noArtifacts: '暂无产物。',
    listening: '监听状态：listening（自动唤醒已就绪）', notListening: '监听状态：未绑定自动化',
    decision: '拍板', constraint: '补约束', abort: '一键急停', needHuman: '请求人类拍板',
    saveSettings: '保存门禁配置', parseInvite: '解析邀请链接', joinRelay: '固定并加入', leaveRelay: '离开中继',
    relayNotPinned: '当前固定中继：未固定',
  } : {
    title: 'Partner Guild', quests: 'Quests', memory: 'Atomic Memory', gate: 'Gate & Adopt',
    draftTitle: '10-second quest draft', draftLabel: 'Describe the goal in one plain sentence', draftBtn: 'Draft 4-part anchor',
    confirm: 'Confirm lock & start', cancel: 'Cancel draft',
    inbox: 'Actionable inbox', continue: 'Continue',
    members: 'Members', l0: 'L0 index (<=2KB)', cards: 'L1 atomic cards',
    signoff: 'Human signoff promote', archive: 'Seal to L2', reject: 'Reject', adopt: 'Confirm adopt (checked)',
    noQuests: 'No quests yet.', noInbox: 'No actionable events.', noMembers: 'No members yet.',
    noCards: 'No cards yet.', noProposals: 'No pending proposals.', noArtifacts: 'No artifacts yet.',
    listening: 'Listening: auto-wake ready', notListening: 'Listening: automation not bound',
    decision: 'Decide', constraint: 'Add constraint', abort: 'Abort quest', needHuman: 'Ask human',
    saveSettings: 'Save gate settings', parseInvite: 'Parse invite', joinRelay: 'Pin & join', leaveRelay: 'Leave relay',
    relayNotPinned: 'Pinned relay: none',
  };
  var currentDraft = null;
  var parsedInvite = null;
  var settingsDirty = false;
  var els = {};

  function $(id) { return document.getElementById(id); }
  function applyI18n() {
    $('page-title').textContent = T.title;
    $('tab-quests').textContent = T.quests;
    $('tab-memory').textContent = T.memory;
    $('tab-gate').textContent = T.gate;
    $('quest-draft-title').textContent = T.draftTitle;
    $('quest-draft-label').textContent = T.draftLabel;
    $('quest-draft-btn').textContent = T.draftBtn;
    $('anchor-confirm-btn').textContent = T.confirm;
    $('anchor-cancel-btn').textContent = T.cancel;
    $('save-settings-btn').textContent = T.saveSettings;
    $('parse-invite-btn').textContent = T.parseInvite;
    $('join-relay-btn').textContent = T.joinRelay;
    $('leave-relay-btn').textContent = T.leaveRelay;
    var h3s = document.querySelectorAll('.card h3');
    var mapping = {
      '实时战局': zh ? '实时战局' : 'Live quests',
      '待处理事件（actionable inbox）': T.inbox,
      '成员状态': T.members,
      'L0 目录（≤2KB）': T.l0,
      'L1 原子卡片': T.cards,
    };
    h3s.forEach(function (h) { if (mapping[h.textContent]) h.textContent = mapping[h.textContent]; });
  }

  function showError(e) {
    var bar = $('alerts-bar');
    bar.textContent = (e && e.message) ? e.message : String(e);
    bar.classList.add('visible');
  }

  function updateAlerts(snap) {
    var a = snap.alerts || {};
    var lines = [];
    if (a.frozen) lines.push('EQUIVOCATION/FROZEN: ' + (a.freeze_reason || 'frozen'));
    if (a.withhold_suspect && a.withhold_suspect.length) lines.push('WITHHOLD_SUSPECT: 中继疑似藏包 / relay withholding (' + a.withhold_suspect.length + ')');
    if (a.equivocation && a.equivocation.length) lines.push('EQUIVOCATION: 同 seq 双签名证据已落盘，等待人类裁决 (' + a.equivocation.length + ')');
    if (a.gap_detected && a.gap_detected.length) lines.push('GAP_DETECTED: ' + a.gap_detected.map(function (g) { return g.member_id + '#' + g.from_seq + '-' + g.to_seq; }).join(', '));
    var bar = $('alerts-bar');
    if (lines.length) {
      bar.textContent = lines.join('\n');
      bar.classList.add('visible');
    } else if (!bar.dataset.errorLock) {
      bar.textContent = '';
      bar.classList.remove('visible');
    }
  }

  function renderStatus(snap, msg) {
    var conn = snap.connection || {};
    var connPill = $('conn-pill');
    connPill.textContent = (zh ? '连接：' : 'Connection: ') + (conn.state || 'disconnected') + (conn.guild_id ? ' · ' + conn.guild_id : '');
    connPill.className = 'pill ' + (conn.state === 'connected' ? 'ok' : (conn.state === 'connecting' ? 'warn' : ''));
    var id = snap.identity || {};
    var idPill = $('identity-pill');
    idPill.textContent = id.fingerprint ? ((zh ? '身份：' : 'Identity: ') + id.member_id + ' · ' + id.fingerprint.slice(0, 12) + ' · ' + (id.source || '')) : (zh ? '身份：初始化中' : 'Identity: initializing');
    idPill.title = id.boundary || '';
    $('member-pill').textContent = (zh ? '成员：' : 'Members: ') + ((snap.guild && snap.guild.members) ? snap.guild.members.length : 0);
    var routine = (msg && msg.routine) || snap.routine || {};
    var rs = $('routine-status');
    rs.innerHTML = '';
    rs.appendChild(U.el('span', { className: 'dot ' + (routine.listening ? 'ok' : '') }));
    rs.appendChild(document.createTextNode(routine.listening ? T.listening : T.notListening));
    rs.className = 'pill ' + (routine.listening ? 'ok' : '');
    $('relay-pinned-info').textContent = conn.relay_origin
      ? (zh ? '当前固定中继：' : 'Pinned relay: ') + conn.relay_origin + (conn.spki_fingerprint ? ' · SPKI ' + conn.spki_fingerprint : '')
      : T.relayNotPinned;
    $('gate-identity-boundary').textContent = (zh ? '身份密钥托管：' : 'Identity key storage: ') + (id.source || '-') + (id.boundary ? ' · ' + id.boundary : '');
    $('gate-data-dir').textContent = (zh ? '实例数据目录：' : 'Instance data dir: ') + ((snap.meta && snap.meta.data_dir) || '-');
  }

  function renderMembers(snap) {
    var root = $('member-list');
    root.innerHTML = '';
    var members = (snap.guild && snap.guild.members) || [];
    if (!members.length) { root.appendChild(U.el('p', { className: 'muted', text: T.noMembers })); return; }
    members.forEach(function (m) {
      root.appendChild(U.el('div', { className: 'row' }, [
        U.el('strong', { text: m.member_id }),
        U.el('span', { className: 'badge', text: m.role }),
        U.el('span', { className: 'badge ' + (m.status === 'active' ? 'verified' : 'draft'), text: m.status }),
        m.revoked ? U.el('span', { className: 'badge conflict', text: 'revoked' }) : null,
        U.el('span', { className: 'muted', text: 'pk:' + m.pubkey_fingerprint }),
      ]));
    });
  }

  function renderQuests(snap) {
    var root = $('quest-list');
    root.innerHTML = '';
    var quests = snap.quests || [];
    if (!quests.length) { root.appendChild(U.el('p', { className: 'muted', text: T.noQuests })); return; }
    quests.forEach(function (q) {
      var card = U.el('div', { className: 'card' });
      card.appendChild(U.el('h3', { text: q.quest_id + ' · ' + q.phase + (q.stage ? ' / ' + q.stage : '') }));
      card.appendChild(U.el('div', { className: 'status-strip' }, [
        U.el('span', { className: 'pill', text: (zh ? '轮次 ' : 'Round ') + q.rounds_used + '/' + q.round_budget }),
        U.el('span', { className: 'pill', text: (zh ? '盲提交 ' : 'Commits ') + q.commits_count + ' · ' + (zh ? '揭示 ' : 'Reveals ') + q.reveals_count + ' / ' + ((q.participants || []).length || '-') }),
        U.el('span', { className: 'pill', text: (zh ? '截止 ' : 'Deadline ') + (q.deadline_at ? new Date(q.deadline_at).toLocaleTimeString() : '-') }),
        U.el('span', { className: 'pill', text: (zh ? '发言人位 ' : 'Next speaker ') + (q.next_member || '-') }),
      ]));
      if (q.anchor) {
        card.appendChild(U.el('p', { className: 'muted', text: (zh ? '锚点：' : 'Anchor: ') + q.anchor.goal + ' | ' + q.anchor.done_criteria }));
      }
      if (q.claims && q.claims.length) {
        var dist = q.assertion_summary || {};
        card.appendChild(U.el('p', { className: 'muted', text: (zh ? '断言分布 V/I/S：' : 'Claims V/I/S: ') + (dist.VERIFIED || 0) + '/' + (dist.INFERRED || 0) + '/' + (dist.SPECULATION || 0) }));
      }
      if (q.epoch_id) card.appendChild(U.el('p', { className: 'muted', text: 'L0 Epoch: ' + q.epoch_id + (q.wall_clock_expired ? ' · wall-clock expired' : '') }));
      var needs = q.needs_human || [];
      needs.forEach(function (n) {
        var resolved = !!n.resolved;
        var row = U.el('div', { className: 'row' });
        row.appendChild(U.el('span', { text: '[NEED_HUMAN] ' + (n.question || n.id) + (resolved ? ' ✓ ' + n.resolved : '') }));
        if (!resolved) {
          var decInput = U.el('input', { placeholder: zh ? '拍板结论' : 'Resolution' });
          decInput.style.maxWidth = '220px';
          var decBtn = U.el('button', { className: 'primary', text: T.decision, onClick: function () {
            U.request('quest/decision', { quest_id: q.quest_id, target: n.id, resolution: decInput.value }).catch(showError);
          } });
          row.appendChild(decInput); row.appendChild(decBtn);
        }
        card.appendChild(row);
      });
      if (!q.aborted) {
        var constraintInput = U.el('input', { placeholder: zh ? '补充约束内容' : 'New constraint' });
        constraintInput.style.maxWidth = '240px';
        var constraintBtn = U.el('button', { text: T.constraint, onClick: function () {
          if (!constraintInput.value.trim()) { showError(new Error('constraint is empty')); return; }
          U.request('quest/constraint', { quest_id: q.quest_id, constraint: constraintInput.value }).catch(showError);
        } });
        var abortBtn = U.el('button', { className: 'danger', text: T.abort, onClick: function () {
          U.request('quest/abort', { quest_id: q.quest_id, reason: 'human abort' }).catch(showError);
        } });
        var needInput = U.el('input', { placeholder: zh ? '需要人类拍板的问题' : 'Question for human' });
        needInput.style.maxWidth = '240px';
        var needBtn = U.el('button', { text: T.needHuman, onClick: function () {
          if (!needInput.value.trim()) { showError(new Error('question is empty')); return; }
          U.request('quest/needHuman', { quest_id: q.quest_id, question: needInput.value }).catch(showError);
        } });
        card.appendChild(U.el('div', { className: 'row' }, [needInput, needBtn]));
        card.appendChild(U.el('div', { className: 'row' }, [constraintInput, constraintBtn, abortBtn]));
      }
      root.appendChild(card);
    });
  }

  function renderInbox(snap) {
    var root = $('inbox-list');
    root.innerHTML = '';
    var items = (snap.inbox && snap.inbox.items) || [];
    var pending = items.filter(function (x) { return x.status === 'pending' || x.status === 'failed' || x.status === 'notified'; });
    if (!pending.length) { root.appendChild(U.el('p', { className: 'muted', text: T.noInbox })); return; }
    pending.forEach(function (item) {
      var row = U.el('div', { className: 'row' });
      row.appendChild(U.el('span', { text: '[' + item.status + '] ' + item.type + ' · ' + (item.quest_id || '-') + ' · ' + item.subject }));
      var btn = U.el('button', { text: T.continue, onClick: function () {
        U.request('inbox/continue', { event_id: item.event_id }).catch(showError);
      } });
      row.appendChild(btn);
      root.appendChild(row);
    });
  }

  function renderMemory(snap) {
    var l0root = $('l0-index');
    l0root.innerHTML = '';
    var l0 = snap.memories && snap.memories.l0;
    if (!l0 || !l0.entries || !l0.entries.length) {
      l0root.appendChild(U.el('p', { className: 'muted', text: l0 && l0.error ? l0.error : (zh ? '暂无已验证索引。' : 'No verified index entries.') }));
    } else {
      l0root.appendChild(U.el('div', { className: 'muted', text: (zh ? '字节：' : 'Bytes: ') + l0.bytes + ' · rev ' + l0.revision }));
      l0.entries.forEach(function (e) {
        l0root.appendChild(U.el('div', { className: 'row' }, [
          U.el('strong', { text: e.subject_key }),
          U.el('span', { text: e.summary }),
          U.el('span', { className: 'muted', text: e.id }),
        ]));
      });
    }
    var root = $('memory-cards');
    root.innerHTML = '';
    var cards = (snap.memories && snap.memories.cards) || [];
    if (!cards.length) { root.appendChild(U.el('p', { className: 'muted', text: T.noCards })); return; }
    cards.forEach(function (c) {
      var card = U.el('div', { className: 'card' });
      card.appendChild(U.el('h3', {}, [
        U.el('span', { text: c.subject_key + ' ' }),
        U.el('span', { className: 'badge ' + (c.status === 'verified' ? 'verified' : (c.status === 'conflict' || c.status === 'superseded' ? 'conflict' : 'draft')), text: c.status }),
        U.el('span', { className: 'badge ' + (c.verification_level === 'verified' ? 'verified' : (c.verification_level === 'local_verified' ? 'local_verified' : 'draft')), text: c.verification_level || 'none' }),
      ]));
      card.appendChild(U.el('p', { text: c.text }));
      card.appendChild(U.el('p', { className: 'muted', text: 'applies_when: ' + c.applies_when + ' | not_for: ' + c.not_for }));
      if (c.status === 'conflict') {
        card.appendChild(U.el('p', { className: 'muted', text: zh ? '冲突待人类裁决：同 subject_key 存在不同已验证内容（已追加 suppression delta，读取层拒读）' : 'Conflict pending human adjudication: different verified content for the same subject_key (suppression delta appended; reads refused).' }));
      } else if (c.suppressed) {
        card.appendChild(U.el('p', { className: 'muted', text: zh ? '已失效/被替代（suppression）' : 'Suppressed / superseded' }));
      }
      card.appendChild(U.el('p', { className: 'muted', text: 'id: ' + c.id + ' · rev ' + c.revision + (c.supersedes ? ' · supersedes ' + c.supersedes : '') + (c.archived ? ' · L2 archived (read-only)' : '') }));
      if (c.receipt) {
        card.appendChild(U.el('p', { className: 'muted', text: (zh ? '回执：' : 'Receipt: ') + c.receipt.type + ' · ' + (c.receipt.rerun_command || '') + ' · ' + (c.receipt.test_names ? c.receipt.test_names.join(',') : '') }));
      }
      if (!c.archived && !c.suppressed && c.status !== 'conflict') {
        var row = U.el('div', { className: 'row' });
        row.appendChild(U.el('button', { className: 'primary', text: T.signoff, onClick: function () {
          U.request('memory/signoff', { card_id: c.id }).catch(showError);
        } }));
        row.appendChild(U.el('button', { text: T.archive, disabled: c.status !== 'verified', onClick: function () {
          U.request('memory/archive', { card_id: c.id }).catch(showError);
        } }));
        card.appendChild(row);
      }
      root.appendChild(card);
    });
  }

  function renderGate(snap) {
    if (!settingsDirty && snap.settings) {
      var s = snap.settings;
      $('setting-partners').value = (s.partners || []).join(', ');
      $('setting-hourly-limit').value = s.hourlyLimit;
      $('setting-cooldown').value = s.cooldownMs;
      $('setting-whitelist').value = (s.readOnlyWhitelist || []).join('\n');
      $('setting-banned-words').value = (s.bannedWords || []).join('\n');
      $('setting-wall-clock').value = s.wallClockMs || 1800000;
      $('setting-blind-timeout').value = s.blindTimeoutMs || 600000;
    }
    if (!currentDraft) {
      var draftQuest = (snap.quests || []).find(function (q) { return q.phase === 'anchor_draft' && q.draft; });
      if (draftQuest) {
        currentDraft = { quest_id: draftQuest.quest_id, anchor: draftQuest.draft };
        var a = draftQuest.draft;
        $('anchor-goal').value = a.goal || '';
        $('anchor-in-scope').value = a.in_scope || '';
        $('anchor-out-of-scope').value = a.out_of_scope || '';
        $('anchor-done-criteria').value = a.done_criteria || '';
        $('anchor-form').classList.remove('hidden');
      }
    }
    var root = $('proposals-list');
    root.innerHTML = '';
    var props = snap.proposals || [];
    if (!props.length) { root.appendChild(U.el('p', { className: 'muted', text: T.noProposals })); return; }
    props.forEach(function (p) {
      var card = U.el('div', { className: 'card' });
      card.appendChild(U.el('h3', { text: p.title + ' · ' + p.status }));
      var dist = p.assertion_distribution || {};
      card.appendChild(U.el('p', { className: 'muted', text: 'source: ' + p.source + ' · hash: ' + p.hash + ' · artifact: ' + (p.artifact_id || '-') + ' · V/I/S: ' + (dist.VERIFIED || 0) + '/' + (dist.INFERRED || 0) + '/' + (dist.SPECULATION || 0) }));
      card.appendChild(U.el('pre', { className: 'diff', text: p.diff }));
      if (p.status === 'pending') {
        var cb = U.el('input', { type: 'checkbox', checked: false });
        cb.style.width = 'auto';
        var confirmBtn = U.el('button', { className: 'primary', text: T.adopt, disabled: true, onClick: function () {
          U.request('adopt/confirm', { proposal_id: p.id, checked: cb.checked }).catch(showError);
        } });
        cb.addEventListener('change', function () { confirmBtn.disabled = !cb.checked; });
        var rejectBtn = U.el('button', { className: 'danger', text: T.reject, onClick: function () {
          U.request('adopt/reject', { proposal_id: p.id }).catch(showError);
        } });
        card.appendChild(U.el('div', { className: 'row' }, [
          U.el('label', {}, [cb, document.createTextNode(' ' + (zh ? '我已核对 diff 与哈希，确认采纳' : 'I reviewed the diff and hash, confirm adoption'))]),
          confirmBtn, rejectBtn,
        ]));
      }
      root.appendChild(card);
    });
    var aroot = $('artifacts-list');
    aroot.innerHTML = '';
    var arts = snap.artifacts || [];
    if (!arts.length) { aroot.appendChild(U.el('p', { className: 'muted', text: T.noArtifacts })); return; }
    arts.forEach(function (a) {
      aroot.appendChild(U.el('div', { className: 'row' }, [
        U.el('strong', { text: a.artifact_id }),
        U.el('span', { text: a.title }),
        U.el('span', { className: 'muted', text: a.kind + ' · ' + a.hash.slice(0, 16) + ' · ' + a.size_bytes + 'B' }),
      ]));
    });
  }

  function render(msg) {
    if (!msg || !msg.snapshot) return;
    var snap = msg.snapshot;
    try {
      renderStatus(snap, msg);
      updateAlerts(snap);
      renderMembers(snap);
      renderQuests(snap);
      renderInbox(snap);
      renderMemory(snap);
      renderGate(snap);
    } catch (e) { showError(e); }
  }

  function bind() {
    document.querySelectorAll('.tab-btn').forEach(function (btn) {
      btn.addEventListener('click', function () {
        var tab = btn.getAttribute('data-tab');
        document.querySelectorAll('.tab-btn').forEach(function (b) { b.classList.toggle('active', b === btn); });
        document.querySelectorAll('.section').forEach(function (sec) { sec.classList.toggle('active', sec.id === 'tab-panel-' + tab); });
      });
    });
    $('quest-draft-btn').addEventListener('click', function () {
      var text = $('quest-draft-input').value.trim();
      if (!text) { showError(new Error(zh ? '请先输入一句目标描述' : 'Enter a goal sentence first')); return; }
      U.request('quest/draft', { text: text }).then(function (res) {
        currentDraft = res;
        $('anchor-goal').value = res.anchor.goal;
        $('anchor-in-scope').value = res.anchor.in_scope;
        $('anchor-out-of-scope').value = res.anchor.out_of_scope;
        $('anchor-done-criteria').value = res.anchor.done_criteria;
        $('anchor-form').classList.remove('hidden');
      }).catch(showError);
    });
    $('anchor-cancel-btn').addEventListener('click', function () {
      currentDraft = null;
      $('anchor-form').classList.add('hidden');
    });
    $('anchor-confirm-btn').addEventListener('click', function () {
      if (!currentDraft) { showError(new Error('no draft')); return; }
      var anchor = {
        goal: $('anchor-goal').value.trim(),
        in_scope: $('anchor-in-scope').value.trim(),
        out_of_scope: $('anchor-out-of-scope').value.trim(),
        done_criteria: $('anchor-done-criteria').value.trim(),
      };
      var budget = Number($('round-budget').value || 6);
      var wallClockMs = Number($('anchor-wall-clock-min').value || 30) * 60000;
      U.request('quest/confirmAnchor', { quest_id: currentDraft.quest_id, anchor: anchor, round_budget: budget, wall_clock_ms: wallClockMs }).then(function () {
        currentDraft = null;
        $('anchor-form').classList.add('hidden');
      }).catch(showError);
    });
    $('parse-invite-btn').addEventListener('click', function () {
      var link = $('invite-link').value.trim();
      var spki = $('invite-spki').value.trim();
      U.request('relay/parse', { link: link, spkiFingerprint: spki }).then(function (res) {
        parsedInvite = res;
        $('invite-parsed').textContent = 'origin: ' + res.origin + ' · guild: ' + res.guild_id + ' · spki: ' + (res.spki_fingerprint || '-') + ' · token: ' + res.join_token_masked;
        $('confirm-origin-input').value = '';
        var warn = $('relay-warning');
        if (res.warning === 'PLAINTEXT_LAN_ONLY') {
          warn.textContent = '警告：明文 ws:// 仅限字面量私网/回环 IP；同网段可窥听 token 与事件，请仅在可信局域网使用。';
          warn.classList.add('visible');
        } else {
          warn.textContent = '';
          warn.classList.remove('visible');
        }
      }).catch(showError);
    });
    $('join-relay-btn').addEventListener('click', function () {
      var link = $('invite-link').value.trim();
      var spki = $('invite-spki').value.trim();
      var confirmed = $('confirm-origin-input').value.trim();
      var createBox = $('create-guild-checkbox');
      var payload = { link: link, confirmedOrigin: confirmed, spkiFingerprint: spki };
      if (createBox && createBox.checked) payload.createGuild = true;
      U.request('relay/join', payload).catch(showError);
    });
    $('leave-relay-btn').addEventListener('click', function () {
      U.request('relay/leave', {}).catch(showError);
    });
    $('save-settings-btn').addEventListener('click', function () {
      var payload = {
        partners: $('setting-partners').value.split(',').map(function (x) { return x.trim(); }).filter(Boolean),
        hourlyLimit: Number($('setting-hourly-limit').value),
        cooldownMs: Number($('setting-cooldown').value),
        readOnlyWhitelist: $('setting-whitelist').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean),
        bannedWords: $('setting-banned-words').value.split('\n').map(function (x) { return x.trim(); }).filter(Boolean),
        wallClockMs: Number($('setting-wall-clock').value),
        blindTimeoutMs: Number($('setting-blind-timeout').value),
      };
      U.request('settings/save', payload).then(function () { settingsDirty = false; }).catch(showError);
    });
    ['setting-partners', 'setting-hourly-limit', 'setting-cooldown', 'setting-whitelist', 'setting-banned-words', 'setting-wall-clock', 'setting-blind-timeout'].forEach(function (id) {
      $(id).addEventListener('input', function () { settingsDirty = true; });
    });
    U.onError(showError);
    U.onState(function (msg) { render(msg); });
    var markRead = function () {
      if (document.visibilityState === 'hidden') return;
      U.request('ui/markRead', {}).catch(function () {});
    };
    window.addEventListener('focus', markRead);
    document.addEventListener('visibilitychange', markRead);
    setTimeout(markRead, 300);
  }

  applyI18n();
  bind();
  U.initPage();
})();
