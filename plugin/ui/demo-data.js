'use strict';
(function () {
  window.GuildDemoMessage = function () {
    var now = Date.now();
    var companions = [
      { id: 'comp_1', name: '小栗', description: '玩法策划 · 数值直觉', status: 'idle', activity: { phase: 'idle', summary: null }, home: { isSelf: true, online: true }, avatar: { src: null, fallback: '栗' }, unread: false },
      { id: 'comp_2', name: '小爱', description: '边界挑刺 · 风险审查', status: 'running', activity: { phase: 'running', workingPhase: 'thinking', summary: '核对冷却与吸血交互' }, home: { isSelf: true, online: true }, avatar: { src: null, fallback: '爱' }, unread: true },
      { id: 'comp_3', name: '雅美紫', description: '原型实现 · 交互体验', status: 'idle', activity: { phase: 'idle', summary: null }, home: { isSelf: false, online: true }, avatar: { src: null, fallback: '雅' }, unread: false },
      { id: 'comp_4', name: '哈基米', description: '架构把关 · 证据核验', status: 'idle', activity: { phase: 'idle', summary: null }, home: { isSelf: false, online: true }, avatar: { src: null, fallback: '哈' }, unread: false }
    ];
    var localCompanions = [
      { id: 'comp_1', companion_id: 'comp_1', member_id: 'lc_demo_1', name: '小栗', description: '玩法策划 · 数值直觉', role: 'member', status: 'active', source: 'cindy', avatar: { src: null, fallback: '栗' }, online: true, host_status: 'idle', activity: { phase: 'idle', workingPhase: null, summary: null }, added_at: now - 3600000, updated_at: now - 60000 },
      { id: 'comp_2', companion_id: 'comp_2', member_id: 'lc_demo_2', name: '小爱', description: '边界挑刺 · 风险审查', role: 'member', status: 'active', source: 'cindy', avatar: { src: null, fallback: '爱' }, online: true, host_status: 'running', activity: { phase: 'running', workingPhase: 'thinking', summary: '核对冷却与吸血交互' }, added_at: now - 3000000, updated_at: now - 30000 }
    ];
    var localProfiles = {
      lc_demo_1: { member_id: 'lc_demo_1', display_name: '小栗', agent_name: '玩法策划 · 数值直觉', companion_id: 'comp_1', avatar: { src: null, fallback: '栗' }, role: 'member', is_local_companion: true, description: '玩法策划 · 数值直觉', online: true },
      lc_demo_2: { member_id: 'lc_demo_2', display_name: '小爱', agent_name: '边界挑刺 · 风险审查', companion_id: 'comp_2', avatar: { src: null, fallback: '爱' }, role: 'member', is_local_companion: true, description: '边界挑刺 · 风险审查', online: true },
      lc_demo_3: { member_id: 'lc_demo_3', display_name: '雅美紫', agent_name: '原型实现 · 交互体验', companion_id: 'comp_3', avatar: { src: null, fallback: '雅' }, role: 'member', is_remote_peer: true, description: '原型实现 · 交互体验', online: true },
      lc_demo_4: { member_id: 'lc_demo_4', display_name: '哈基米', agent_name: '架构把关 · 证据核验', companion_id: 'comp_4', avatar: { src: null, fallback: '哈' }, role: 'member', is_local_companion: true, description: '架构把关 · 证据核验', online: true }
    };
    var ownerProfile = { member_id: 'm_ache', display_name: '阿澈', agent_name: '小栗', companion_id: 'comp_1', avatar: { src: null, fallback: '栗' }, role: 'member' };
    var profiles = Object.assign({ m_ache: ownerProfile }, localProfiles);
    var agentCards = localCompanions.map(function (lc, idx) {
      return {
        card_id: 'card_demo_' + (idx + 1), agent_id: lc.member_id, companion_id: lc.companion_id,
        name: lc.name, specialty: lc.description, description: lc.description,
        avatar_glyph: lc.avatar.fallback, owner_member_id: 'm_ache', owner_fingerprint: '7f3a9c2e',
        state: 'active', updated_at: now - 60000, local: true
      };
    });
    var passport = [
      { companion_id: 'comp_1', allowed: true, guild_ids: ['g_starfire', 'g_dungeon'], name: '小栗', description: '玩法策划 · 数值直觉', avatar_glyph: '栗', source: 'cindy', updated_at: now - 60000, agent_card: agentCards[0] },
      { companion_id: 'comp_2', allowed: true, guild_ids: ['g_starfire'], name: '小爱', description: '边界挑刺 · 风险审查', avatar_glyph: '爱', source: 'cindy', updated_at: now - 30000, agent_card: agentCards[1] },
      { companion_id: 'comp_3', allowed: false, guild_ids: [], name: '雅美紫', description: '原型实现 · 交互体验', avatar_glyph: '雅', source: 'cindy', updated_at: now - 120000, agent_card: null },
      { companion_id: 'comp_4', allowed: false, guild_ids: [], name: '哈基米', description: '架构把关 · 证据核验', avatar_glyph: '哈', source: 'cindy', updated_at: now - 180000, agent_card: null }
    ];
    var quests = [
      {
        quest_id: 'q_shield', squad_id: 'sq_combat', topic: '为肉鸽卡牌加入「过载护盾」机制，并修掉 Boss 贪刀没惩罚',
        phase: 'active', stage: 'falsification', round: 4, rounds_used: 4, round_budget: 6,
        participants: ['lc_demo_1', 'lc_demo_2', 'lc_demo_3', 'lc_demo_4'], needs_human: [],
        conclusion: {
          summary: '默认采用「护盾吸收 1 次伤害后破裂并反伤」方案：反伤只受防御与护盾强度加成，冷却 1.2 秒；Boss 贪刀在破盾后追加 2 秒易伤。',
          artifact: {
            artifact_id: 'art_diff', title: '过载护盾与贪刀惩罚改动草案', kind: 'diff',
            summary: '10 轮模拟：Boss 战时长稳定在 35–42 秒',
            content_preview: '+ shield.break_invuln = 0.5\n+ reflect.cooldown = 1.2\n+ boss.greedy_penalty = "break_shield + vulnerable(2s)"\n- boss.greedy_penalty = "none"',
            size_bytes: 2140, hash: 'demo-hash'
          },
          default_assumption: '反伤不吃暴击，护盾破裂后保留 0.5 秒无敌帧',
          alternatives: ['备选 A：反伤吃半额暴击，但冷却延长到 2 秒', '备选 B：取消无敌帧，改为护盾吸收 2 次伤害'],
          status: 'active', pending_decision: null, updated_at: now - 60000
        },
        claims: [], deadline_at: now + 26 * 60000, epoch_id: 'epoch_2', accepted_at: null, remembered_card_id: null
      },
      {
        quest_id: 'q_boss', squad_id: 'sq_balance', topic: 'Boss 贪刀惩罚与玩家容错区间调整',
        phase: 'awaiting_human', stage: null, round: 3, rounds_used: 3, round_budget: 6,
        participants: ['lc_demo_1', 'lc_demo_2'],
        needs_human: [{ id: 'need_boss', question: '贪刀惩罚采用破盾还是额外伤害？', options: ['破盾 + 2 秒易伤', '直接追加一次额外伤害'], resolved: false, created_at: now - 300000 }],
        conclusion: { summary: '当前默认采用「破盾 + 2 秒易伤」，等待你确认惩罚方式。', artifact: null, default_assumption: '破盾 + 2 秒易伤', alternatives: ['备选：直接追加一次额外伤害'], status: 'needs_human', pending_decision: { need_id: 'need_boss', question: '贪刀惩罚采用破盾还是额外伤害？', options: ['破盾 + 2 秒易伤', '直接追加一次额外伤害'] }, updated_at: now - 120000 },
        claims: [], deadline_at: now + 40 * 60000, epoch_id: 'epoch_1'
      },
      {
        quest_id: 'q_hud', squad_id: 'sq_ux', topic: '护盾状态在界面上的层级与反馈',
        phase: 'resolved', stage: null, round: 6, rounds_used: 6, round_budget: 6,
        participants: ['lc_demo_1', 'lc_demo_3'], needs_human: [],
        conclusion: { summary: '已收敛：护盾层数使用双层描边，破裂时 0.2 秒柔和淡出；深浅主题下对比度均达标。', artifact: null, default_assumption: '采用双层描边方案', alternatives: ['备选：单层描边加数字角标'], status: 'ready', pending_decision: null, updated_at: now - 600000 },
        claims: [], deadline_at: now - 600000, epoch_id: 'epoch_0'
      }
    ];
    var activity = [
      { id: 'e1', kind: 'start', quest_id: 'q_shield', member_id: 'lc_demo_1', member: localProfiles.lc_demo_1, ts: now - 12 * 60000, title: '发起协作', topic: '为肉鸽卡牌加入「过载护盾」机制，并修掉 Boss 贪刀没惩罚' },
      { id: 'e2', kind: 'critique', quest_id: 'q_shield', member_id: 'lc_demo_3', member: localProfiles.lc_demo_3, ts: now - 10 * 60000, text: '如果反伤吃暴击，暴击流会在极短时间内融化 Boss；建议反伤只吃防御与护盾强度。', claims: [
        { id: 'cl_v', level: 'verified', text: '护盾吸收上限为 1 次，已通过复现验证' },
        { id: 'cl_i', level: 'inferred', text: '暴击反伤会把 40 秒战斗压缩到约 12 秒' },
        { id: 'cl_s', level: 'speculation', text: '延长反伤冷却可能改善高频攻击下的表现' }
      ] },
      { id: 'e3', kind: 'artifact', quest_id: 'q_shield', member_id: 'lc_demo_1', member: localProfiles.lc_demo_1, ts: now - 8 * 60000, artifact_id: 'art_sim', title: '护盾数值模拟表.csv', artifact_kind: 'report', size_bytes: 1840, summary: '10 轮模拟：Boss 战时长稳定在 35–42 秒', content_preview: 'round,shield_hits,reflect_dmg,boss_time_s\n1,1,42.0,38.4\n2,1,41.5,39.1\n3,1,43.2,37.8\n4,1,40.9,40.2' },
      { id: 'e4', kind: 'synthesis', quest_id: 'q_shield', member_id: 'lc_demo_2', member: localProfiles.lc_demo_2, ts: now - 6 * 60000, text: '综合两轮方案：反伤不吃暴击，冷却固定 1.2 秒且不触发吸血；贪刀惩罚采用破盾后 2 秒易伤。', claims: [
        { id: 'cl_syn', level: 'inferred', text: '该组合可以把 Boss 战时长稳定在 35–42 秒' }
      ] },
      { id: 'e5', kind: 'pass', quest_id: 'q_shield', member_id: 'lc_demo_4', member: localProfiles.lc_demo_4, ts: now - 4 * 60000, note: '无新增信息' },
      { id: 'e6', kind: 'human_constraint', quest_id: 'q_shield', member_id: 'lc_demo_2', member: localProfiles.lc_demo_2, ts: now - 3 * 60000, constraint: '反伤冷却固定 1.2 秒，且不触发吸血' },
      { id: 'e7', kind: 'critique', quest_id: 'q_shield', member_id: 'lc_demo_1', member: localProfiles.lc_demo_1, ts: now - 90000, text: '已把默认假设写进结论画布：反伤不吃暴击、保留 0.5 秒无敌帧；另附两套备选说明供比较。', claims: [] },
      { id: 'e8', kind: 'need_human', quest_id: 'q_boss', member_id: 'lc_demo_4', member: localProfiles.lc_demo_4, ts: now - 300000, question: '贪刀惩罚采用破盾还是额外伤害？', options: ['破盾 + 2 秒易伤', '直接追加一次额外伤害'], resolved: false },
      { id: 'e9', kind: 'human_decision', quest_id: 'q_hud', member_id: 'lc_demo_1', member: localProfiles.lc_demo_1, ts: now - 660000, resolution: '采用双层描边方案' }
    ];
    var snapshot = {
      identity: { member_id: 'm_ache', fingerprint: '7f3a9c2e5b10d4c8', pubkey: 'MCowBQYDK2VwAyEA...demo', algorithm: 'Ed25519', source: '本机安全文件', boundary: '仅本机可读' },
      connection: { state: 'connected', guild_id: 'g_starfire', relay_origin: 'ws://192.168.1.20:8787', spki_fingerprint: null, warning: 'PLAINTEXT_LAN_ONLY', reconnecting: false, cursor: {}, alerts: {} },
      guild: {
        id: 'g_starfire', name: '星火游戏工坊', kind: 'relay',
        squads: [{ id: 'sq_combat', name: '核心玩法组' }, { id: 'sq_balance', name: '数值与体验组' }, { id: 'sq_ux', name: '交互体验组' }],
        members: [
          { member_id: 'lc_demo_1', role: 'member', status: 'active', revoked: false, profile: localProfiles.lc_demo_1, local_companion: true, companion_id: 'comp_1', description: '玩法策划 · 数值直觉', paused: false, online: true, source: 'cindy', host_status: 'idle', activity: { phase: 'idle', summary: null } },
          { member_id: 'lc_demo_2', role: 'member', status: 'active', revoked: false, profile: localProfiles.lc_demo_2, local_companion: true, companion_id: 'comp_2', description: '边界挑刺 · 风险审查', paused: false, online: true, source: 'cindy', host_status: 'running', activity: { phase: 'running', workingPhase: 'thinking', summary: '核对冷却与吸血交互' } }
        ],
        member_profiles: profiles, local_companions: localCompanions, agent_cards: agentCards, active_count: 2
      },
      profiles, local_companions: localCompanions, agent_cards: agentCards, passport,
      active_guild_id: 'g_starfire',
      guilds: [
        { id: 'g_starfire', name: '星火游戏工坊', kind: 'relay', unread: 2, connection: 'connected', squads: [] },
        { id: 'g_dungeon', name: '迷你地牢联调', kind: 'relay', unread: 0, connection: 'connected', squads: [] },
        { id: 'g_art', name: '美术灵感小组', kind: 'local', unread: 1, connection: 'local', squads: [] }
      ],
      quests, activity,
      memories: {
        l0: { entries: [{ id: 'card_shield', subject_key: '过载护盾', summary: '过载护盾吸收 1 次伤害后破裂并反伤', revision: 2 }], bytes: 380, revision: 'demo-rel' },
        cards: [
          { id: 'card_shield', subject_key: '护盾规则', text: '过载护盾吸收 1 次首领伤害后破裂，对周围 2 格造成 30% 反伤；反伤不吃暴击。', applies_when: 'Boss 高频攻击窗口', not_for: 'PvP 数值平衡', status: 'verified', verification_level: 'verified', supersedes: '旧版护盾规则', author_member: 'lc_demo_1', revision: 2, content_hash: 'demo', suppressed: false, archived: false, receipt: { type: '复现记录', rerun_command: '团队复跑验证通过', test_names: ['护盾数值模拟'] } },
          { id: 'card_boss', subject_key: '贪刀惩罚', text: 'Boss 贪刀惩罚采用破盾 + 2 秒易伤，避免直接秒杀。', applies_when: '近战 Boss 贪刀窗口', not_for: '远程消耗阶段', status: 'draft', verification_level: 'local_verified', supersedes: null, author_member: 'lc_demo_4', revision: 1, content_hash: 'demo2', suppressed: false, archived: false, receipt: { type: '本地复现', rerun_command: '待其他成员复跑', test_names: [] } },
          { id: 'card_hud', subject_key: '护盾界面', text: '护盾层数使用双层描边，深浅主题下保持清晰对比度。', applies_when: '护盾状态展示', not_for: '纯文字模式', status: 'conflict', verification_level: 'verified', supersedes: null, author_member: 'lc_demo_3', revision: 1, content_hash: 'demo3', suppressed: true, archived: false, receipt: null }
        ]
      },
      proposals: [
        { id: 'prop_shield', quest_id: 'q_shield', title: '合入过载护盾 0.5 秒无敌帧与反伤冷却', diff: '+ shield.break_invuln = 0.5\n+ reflect.cooldown = 1.2\n- boss.greedy_no_penalty = true', hash: 'demo-hash-shield', source: 'lc_demo_1', assertion_distribution: { verified: 2, inferred: 1, speculation: 0 }, created_at: now - 50000, status: 'pending', default_checked: false },
        { id: 'prop_boss', quest_id: 'q_boss', title: 'Boss 贪刀惩罚参数区间调整', diff: '+ boss.greedy_penalty = "break_shield + vulnerable(2s)"\n- boss.greedy_penalty = "none"', hash: 'demo-hash-boss', source: 'lc_demo_2', assertion_distribution: { verified: 1, inferred: 2, speculation: 1 }, created_at: now - 400000, status: 'pending', default_checked: false }
      ],
      artifacts: [
        { artifact_id: 'art_sim', quest_id: 'q_shield', title: '护盾数值模拟表.csv', kind: '报告', hash: 'demo', size_bytes: 1840, author_member: 'lc_demo_1', created_at: now - 8 * 60000 },
        { artifact_id: 'art_boss', quest_id: 'q_boss', title: 'Boss 贪刀惩罚差异草案', kind: '改动', hash: 'demo2', size_bytes: 920, author_member: 'lc_demo_4', created_at: now - 10 * 60000 }
      ],
      inbox: { items: [], pending_count: 0, total: 0 },
      settings: { bannedWords: ['内部密钥', '未公开数值表'], hourlyLimit: 15, cooldownMs: 20000, wallClockMs: 1800000, readOnlyWhitelist: ['docs/design', 'src/combat'], partners: [] },
      routine: { status: 'listening', listening: true },
      alerts: {}, companions, unread_count: 2, local_presence: 'active',
      demo_relay_invite: {
        ok: true, hosted: true, connected: true,
        link: 'http://192.168.1.20:8787/j/g_starfire#demo-invite-token&g=' + encodeURIComponent('星火游戏工坊') + '&fp=9f3a1c7e5b2d4a80&iv=inv_demo_001&in=demo-nonce-001&ex=' + (now + 86400000),
        origin: 'ws://192.168.1.20:8787', http_origin: 'http://192.168.1.20:8787',
        guild_id: 'g_starfire', guild_name: '星火游戏工坊', guild_fingerprint: '9f3a1c7e5b2d4a80',
        invite_id: 'inv_demo_001', invite_nonce: 'demo-nonce-001', expires_at: now + 86400000,
        join_token_masked: 'dem…en', warning: 'PLAINTEXT_LAN_ONLY', plaintext_lan: true
      },
      meta: { data_dir_boundary: '仅本机可读', data_dir: '~/.cindy-a2a/cindy-a2a', worker_time: now }
    };
    return { type: 'state', snapshot: snapshot, routine: { status: 'listening', listening: true }, companions: { available: true, loading: false, companions: companions, observedAt: now, reason: null }, targets: { available: true, reason: null } };
  };
})();
