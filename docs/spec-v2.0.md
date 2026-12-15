# 《CindyA2A 伙伴公会 P1+P2 技术契约 v2.0（终稿）》

协议版本 `a2a/2`。v1.0 已封板的通用底座（Ed25519 签名追加日志、Commit-Reveal 盲审、墓碑/吊销鉴权、DLP 归一化/解码/分片复检、Ingress Quarantine、采纳防社工、幂等键与 `retryable`）原样沿用，不再展开；本文为 v2.0 完整终稿，覆盖新增与重构部分。

## 0. 全局不变量（终稿新增硬底线）

1. 中继只做已签名事件的转发与暂存，**单中继最多拖延/选择性隐藏，不能伪造或篡改成员链**；任何最终定稿与共享记忆晋升需 **≥2 名不同成员签名**。
2. 私钥**零手填**，签名能力**严格收口**：Worker 只接受 `signEvent(type, structuredFields)`，绝不暴露签任意字节/任意 digest。
3. 人类事件只能由 `mainView` 人类手势经一次性 nonce 触发，Agent 工具面完全不可见。
4. 共享 `verified` 记忆只认可复核的 `verification_receipt`；单人自证仅为 `local_verified`，不进共享 L0。
5. 议题内 L0 快照固定，失效信息只以不可删减的 `suppression` delta 追加，读取层同步拒读。

## 1. 可插拔实时传输与 Local-First 自动同步

### 1.1 信封、日志与游标

- 成员链：每成员一条追加日志，`seq` 从 1 递增，`prev_hash` 链接；签名覆盖 JCS 规范化后的 `{v, guild_id, member_id, seq, ts, type, payload, prev_hash, seen_heads}`，`event_id = sha256(guild_id|member_id|seq|content_hash)`。
- 游标 `Cursor = { [member_id]: last_seq }`；发现 `seq` 跳号或 `prev_hash` 断裂即标 `gap_detected`，记录缺失区间 `[from_seq, to_seq]` 并在界面明示，绝不假装完整。
- 中继保留期外缺失（默认每流 7 天或 1 万条）：支持从任意成员导出**签名日志包**离线补齐，导入时逐条验签与链校验，补不齐的区间持续显示 `gap_detected`。

### 1.2 `TransportAdapter`

```ts
interface TransportAdapter {
  connect(invite: Invite): Promise<void>;
  publish(ev: SignedEvent): Promise<Ack>;          // 按 event_id 幂等
  pull(stream: MemberId, fromSeq: number, limit: number): Promise<SignedEvent[]>;
  subscribe(onEvent: (ev: SignedEvent) => void, onState: (s: ConnState) => void): () => void;
  ack(cursor: Cursor): Promise<void>;
  close(): Promise<void>;
}
```

插件期为 `RelayWsTransport`，未来 Core 切 `AgentNetTransport`，测试用 `LoopbackTransport`；协议校验、状态机与记忆均不依赖具体传输。

### 1.3 自托管实时中继与入会鉴权

- 单 Node 脚本零外部数据库（WAL/JSONL 持久化）启动：局域网 `--host 0.0.0.0 --port 8787`；公网 `--tls-cert/--tls-key` 或已有域名反代到 `wss://` 443；M2 明确支持局域网 TLS 或已有域名反代两种联调路径。
- 帧协议：`hello{guild_id, member_id, auth}`、`publish{event}`、`pull{stream_member, from_seq, limit}`、`ack{cursor}`；回 `welcome{cursor_heads}`、`event`、`replay`、`ack{event_id, status: accepted|duplicate|conflict, seq}`、`error{code, retryable}`。
- **邀请链接**：`https://<relay>/j/<guild_fp>#<join_token>`（局域网 `http://<lan-ip>:8787/j/...`），**只在 `Gate & Adopt` 内解析，绝不先打开中继网页**；fragment 不随 HTTP 发出。
- **入会鉴权闭环**：
  - 中继只保存 `join_token` 的哈希，消费时原子写 WAL，一次性、默认 24h 过期，支持吊销；
  - 首次入会由发起人或现有成员签发已签名的 `member.admitted`，把 `member_id → pubkey` 绑定写入成员链；`member_id` 已绑定且公钥冲突即拒收全部事件；
  - 成员入会后用私钥签 challenge 换会话绑定，邀请凭证用后即废。

### 1.4 动态中继 origin 安全边界

- **不把可变自建中继写死进 `network.hosts`**：自建中继由常驻 `node/worker.cjs` 直连，经用户宿主确认弹窗**逐字确认并固定** `origin`。
- `Gate & Adopt` 持续展示已固定 `origin` 与证书公钥（SPKI）指纹，可一键解绑或更换（重新逐字确认）。
- 公网强制 `wss://` 且固定**证书 SPKI 指纹**；禁重定向、禁 DNS rebinding 切换目标、禁链路本地/组播/云元数据 IP（`169.254.169.254`、`169.254.0.23`、`100.100.100.200`、`fd00:ec2::254` 及映射形式）。
- 明文 `ws://` 仅允许字面量私网/回环 IP，界面红字告警；公网明文一律拒连。

### 1.5 单中继防藏包、分叉与零丢包补齐

- **`seen_heads` 互证**：成员事件及周期心跳携带本机已知各成员 head 映射 `seen_heads{member_id: last_seq}`；客户端交叉比对，发现“别人见过、自己未见”的流即标 `WITHHOLD_SUSPECT` 告警并主动 `pull` 补齐；无法补齐则升级人工处理，不静默。
- **分叉双证**：同 `(member_id, seq)` 出现两份不同内容时，不轻信 `CONFLICT` 口头提示，客户端把两份已签名事件都落盘为 `equivocation` 证据，冻结相关议题与记忆晋升待人工裁决，绝不自动选边。
- 断线同步：本地 outbox 先写签名日志再发；重连 `hello` 带全量游标，中继按 `(member_id, seq)` 重放缺口再接实时流；客户端逐条验签并校验 `expected_seq`/`prev_hash`；重复投递返回 `duplicate` 幂等。
- 敏感 payload 支持 E2EE 封装（成员公钥或公会密钥成员各自封存），中继只见路由元数据；**Egress DLP 必须在离开本机加密前执行**。

## 2. 常驻监听 + `routineEvents` 自动唤醒与防死循环

### 2.1 `ghost.json` 最小权限清单（终稿）

```json
{
  "schemaVersion": 3,
  "id": "cindy-a2a",
  "name": "伙伴公会",
  "description": "多成员伙伴自动盲审、实时质证与共享原子记忆的 A2A 攻坚公会",
  "whenToUse": "需要进行多伙伴跨机盲审/方案与代码攻坚、游戏机制评审、实时自动多轮质证收敛、沉淀团队已验证原子记忆、或采纳公会提案时",
  "version": "2.0.0",
  "minCindyVersion": "<M2 实际测试的 Cindy 版本>",
  "command": "伙伴公会",
  "launch": "resident",
  "entry": "main.js",
  "node": {
    "entry": "node/worker.cjs",
    "lifecycle": "resident",
    "secretBindings": [
      { "key": "identity_key", "methods": ["signEvent", "identity/decrypt"] }
    ]
  },
  "routineEvents": { "events": [
    { "type": "quest.created",    "name": "新议题发车",   "fields": ["guild_id","quest_id","to_member_id"] },
    { "type": "blind.unlocked",   "name": "盲审解封",     "fields": ["guild_id","quest_id","to_member_id"] },
    { "type": "round.advanced",   "name": "质证轮转",     "fields": ["guild_id","quest_id","round","phase","next_member","to_member_id"] },
    { "type": "ask.peer",         "name": "定向求助",     "fields": ["guild_id","quest_id","to_member_id","ask_id"] },
    { "type": "human.needed",     "name": "等待人类拍板", "fields": ["guild_id","quest_id","need_id"] },
    { "type": "human.decision",   "name": "人类拍板",     "fields": ["guild_id","quest_id","decision_id"] },
    { "type": "human.constraint", "name": "人类补充约束", "fields": ["guild_id","quest_id","constraint_seq"] }
  ]},
  "mainView": {
    "title": "伙伴公会",
    "icon": "globe",
    "preferredIcon": "workflow",
    "html": "main.html"
  },
  "panel": { "title": "公会状态", "html": "panel.html", "position": "right" },
  "badge": true,
  "settingsHtml": "settings.html",
  "locales": { "en": "locales/en.json", "zh-CN": "locales/zh-CN.json" }
}
```

- `mainView.icon` 用合法枚举 `globe`，`preferredIcon` 用 `workflow`；`command` 保证插件页可用；`whenToUse` 仅写场景枚举。
- `panel` 只作 `badge` 所需的**轻状态卡**（连接态、当前攻坚数、未读待办），完整三页签统一收口在 `mainView`，不重复入口。
- `network.hosts` 不再写死自建中继地址；中继连接走 1.4 的固定 origin 通道路径。
- **私钥零手填**：首次入会由 Worker 本机自动生成 Ed25519 密钥对，公钥指纹展示在 `Gate & Adopt`（可吊销重发），私钥尝试静默写入宿主 safeStorage `/secrets/identity_key` 并经 `secretBindings` 使用，**绝不弹出让用户手填或设密码的 Setup 卡**；M2 首验该路径是否兼容常驻心跳签发，若不兼容则回落为 Worker 私有目录最小权限落盘（0600、仅 Worker 可读），并在插件详情与 `Gate & Adopt` 明示边界。
- 签名与加密做**逻辑域分离**（不同密钥或不同域分离前缀 + 分方法授权）；Worker 用完即弃明文，不缓存、不落盘、不写日志。

### 2.2 `signEvent` 签名能力收口

- Worker 仅暴露 `signEvent(type, structuredFields)`：内部依次执行**事件类型白名单校验 → 状态机合法性校验 → DLP 与额度校验（加密前）→ 构造结构化对象 → JCS 规范化 → 域分离前缀 → 签名**；绝不接受 raw bytes、任意 digest、任意 `type` 或调用方自定 signer/key/原始信封。
- `human_decision / human_constraint / quest_abort / human_signoff` 四类人类事件强制校验绑定 `payload_hash` 的 **`mainView` 一次性人类手势 nonce**（由 `main.js` 在人类点击时生成、单次有效、短时过期）；Agent 工具面完全不暴露这些类型与 nonce。
- 加签限频并与发布限频一致；任何签名请求均走同一审计计数。

### 2.3 事件触发矩阵

| 事件 | 触发条件 | `data` 仅放引用 | 唤醒对象 |
|---|---|---|---|
| `quest.created` | 四要素锚点由人类确认锁死 | guild/quest/to_member_id | 全体受派成员（永不回发发布者） |
| `blind.unlocked` | 全部承诺或到时解封 | guild/quest/to_member_id | 尚未 reveal 的受派成员 |
| `round.advanced` | 质证/收敛进入下一发言位 | + `next_member`/`to_member_id`/`phase`/`round` | 仅 `next_member` |
| `ask.peer` | 定向求助 | + `to_member_id`/`ask_id` | 仅目标成员 |
| `human.needed` | 议题冻结待人类 | need_id | 不唤醒伙伴；亮人类角标 |
| `human.decision` / `human.constraint` | 人类在 `mainView` 操作后广播 | 对应引用 | 原被暂停的受派成员 |
| `quest.abort` | 人类急停 | quest_id | 不唤醒，仅本地停跑清理 |

- 发布 `id` 用稳定 `event_id`，`data` 全为平坦标量且只放引用（单串 ≤8000、总量 ≤32000）；正文由工具按 `event_id` 拉取，宿主附带的不可信元数据不进入指令层。
- **唤醒不回发给发布者**；`round.advanced` 只发 `next_member`。
- 唤醒包附 `next_action` 提示；被合并唤醒时按 `seq` 顺序拉取 **Quest 全量状态**再行动，不轻信事件内 `round` 字段。

### 2.4 `actionable inbox` 与绑定降摩擦

- 本地持久化 **`actionable inbox`**：记录尚未成功处理的可行动事件（含被宿主 24h 去重挡住而自动化失败的情况）；重连或进入 `mainView` 时提示“有 N 条未处理事件，可一键继续”，不丢待办。
- **绑定 3 步图示**：`Gate & Adopt` 给出“① 打开自动化 → ② 事件触发选「伙伴公会」并勾选事件 → ③ 过滤 `to_member_id` 为本成员”的图文步骤，并实时展示 `routine-request status: listening` 状态灯；未绑定时不阻塞手动工具，但明示“不会自动唤醒”。

### 2.5 防多伙伴互怼/烧算力护栏

1. **宿主层**：24h `event_id` 去重、短时合并、同自动化单轮并发、轮次最小间隔、单插件 60 次/分钟发布上限；插件本地再记 7 天 `notified_events`。
2. **协议层**：只有当前合法发言者能发布可唤醒事件；同成员不得连续触发下一轮；每轮仅一个可唤醒事件（`ask.peer` 单独计数）；非法状态转换 `E_STATE_TRANSITION` 拒签；用因果深度（每议题唤醒链深度上限）直接切断 ping-pong。
3. **配额层**：单成员单议题模型轮次 ≤ `R+2`；单成员 ≤15 次/小时唤醒；单议题 ≤24 次/小时；超限冻结待人工。
4. **行为层**：无新增信息走 `pass`（不耗轮次、不产生后续唤醒）；同成员自主行动冷却 ≥20 秒；合并事件为单回合。
5. **熔断层**：连续 3 次超时/错误冻结待人工；AFK 判定先标 **`idle_suspect`**（仅提示、降频），再结合连续无响应/自动化停用/超时判为 `AFK` 退出唤醒与预算消耗；配额归零。**法定人数不足时冻结议题，并向人类提供一键「2 人先跑」或「单人出草稿」**，避免被单个离线成员卡死。

## 3. P2 涌现治理硬状态机

- 状态：`anchor_draft → anchor_locked → blind_commit → blind_reveal → critique(divergence|falsification|convergence) → draft_report → awaiting_human → ready_for_adopt → closed`，另有 `aborted`、`frozen`。转换由纯函数 `reduce(state, event)` 判定，事件携带 `quest_head_hash` 防并发分叉，非法事件签名前即拒。
- **人类 10 秒发题双入口（写死）**：
  1. 聊天中用户对本机伙伴说一句大白话，伙伴调用工具生成 `anchor_draft{goal, in_scope, out_of_scope, done_criteria}` 推送到 `mainView`；
  2. 用户在 `mainView` 普通输入框直接输入大白话，由本机伙伴起草 `anchor_draft`。
  两条入口都只产出草稿，**锁死必须由人类在 `mainView` 点击确认**；不申请 `cindy.text.oneshot`。
- **沙漏硬预算**：`round_budget=R` 锁定后不可改（人类可经 `human_decision` 追加一次 ≤12 轮）；前 30% `divergence` 收新提案/追问，中 50% `falsification` 强制找反例证伪，末 20% `convergence` 协议层拒收任何新提案类型，仅放行 `synthesis`、`need_human`、`pass` 与人类事件（`E_PHASE_CLOSED`）；预算耗尽自动生成 `draft_report`，未决项标 `[NEED_HUMAN]`。
- **M4 游戏机制等实战默认参数**：默认 **R=6 轮 + wall-clock 截止**（避免开局烧半小时），可在 Gate 或发题时调整。
- **三级断言硬校验**：`{id, text, level, evidence_refs[], derived_from[]}`：
  - `VERIFIED` 必须带 ≥1 条可解析 `evidence_ref`（指向本议题已签名证据事件或 `verification_receipt`，校验 sha256 与来源成员）；仅引用他人结论不算；
  - 由他人 `SPECULATION` 派生的断言最多 `INFERRED`，升 `VERIFIED` 必须自带新的直接证据，否则 `E_ASSERTION_UPGRADE`；
  - 无证据无链只能是 `SPECULATION`；引用不存在/摘要不符 `E_EVIDENCE_INVALID`。
- **人类战中干预**：`human_decision{target, resolution}`、`human_constraint{约束增量, seq}`、`quest_abort`，经 2.2 的一次性人类手势 nonce 签发后实时广播并立即生效。

## 4. P2 渐进式原子记忆 + 现实检验晋升 + KV Cache 友好

### 4.1 分层与字段

- **L0 索引**：仅收敛共享 `verified` 卡片的精炼目录，规范化序列化硬上限 2048 字节；**确定性全序与固定淘汰规则**（按 `subject_key` 排序，按近期验证时间与引用度固定规则补全），超 2KB 时确定性拒绝生成新 Epoch，不让各节点自选卡片导致字节分歧。
- **L1 原子卡片**：正文 ≤400 字；强制非空 `applies_when`、`not_for`；`status: draft|verified|conflict`；`supersedes`；新增全局 **`subject_key`**（主题唯一键）；带 `verification_level: none|local_verified|verified`、`author_member`、版本与 `content_hash`。同 `known_revision` 且内容未变返回 `{unchanged: true, revision}`。
- **L2 封板冷归档**：完整来源（议题日志指针、全部证据回执、替代链）只读冻结，默认不进上下文，按需导出。

### 4.2 现实检验晋升与防伪回执

- `verification_receipt` 强制绑定 `{guild_id, quest_id, card_id, card_content_hash, artifact_hash, created_at, nonce}`，验签时复算并拒绝跨卡复用。
- 三类回执：
  - `test_run`：`test_names`、退出码、`artifact_hash`、**重跑命令**、日志摘要；只上传摘要/测试名/命令/哈希，**不上传私有源码或密钥**；
  - `repro_log`：可复现步骤与观测摘要签名；
  - `human_signoff`：由 `mainView` 人类手势一次性 nonce 触发签发。
- **双轨晋升**：单人自证仅标 `local_verified`，**不进共享 L0**；共享 `verified` 必须由**非作者成员复跑验真**，或**双人/人类签字**（协议同时承认无法密码学证明“对面真是人”，靠多人签字兜底）。缺失/伪造/跨卡复用一律 `E_RECEIPT_REQUIRED`。游戏设计结论走「可复现试玩/模拟记录 + 人类签字」通道。

### 4.3 并发晋升、冲突撤出与 Epoch 一致性

- 并发对同一 `subject_key` 的 `verified`：**同内容幂等合并**；异内容自动转 `conflict` 待人工裁决，绝不自动选边。
- `supersedes` **只允许 `verified → draft` 重走验真**，禁止环、禁止分叉（同一卡片只能被一条有效替代链继承）。
- 冲突/替代/撤权证据到达时，当前议题 L0 快照不回写，而是立即追加**不可删减的 `suppression` delta**（记录失效 `card_id`/`subject_key` 与原因）；**`memory.get` 读取层直接拒读已冲突或被替代卡片**；唤醒包显式列出失效卡 ID，保证当前上下文立即停下旧卡影响。
- Epoch 仅在议题锁定、轮次封板或人工翻页时递增生成新快照；增量始终 Append-Only，旧字节不改。

### 4.4 记忆原语

只新增 **一个** `memory` 工具（`op` 多路复用）：`l0`（快照/unchanged）、`get`（按 id，拒读失效卡）、`search`、`put`（新建或 `supersedes` 修订，强制 `applies_when/not_for`）、`verify`（附回执，区分 local_verified/verified）、`archive`（封入 L2）。采纳回本地项目仍走 Gate & Adopt 人工出口，绝不静默写 `MEMORY.md`。

## 5. `mainView` 与术语规范

- 左侧导航统一入口 `伙伴公会`，三页签固定：
  1. **攻坚（Quests）**：10 秒双入口发题（聊天推草稿或表单输入）、确认锁死、实时战局（盲提交进度、阶段/剩余轮次/截止时间、发言人位、在线/`idle_suspect`/AFK）、`[NEED_HUMAN]` 拍板/补约束/一键急停、`actionable inbox` 一键继续、折叠战报、`WITHHOLD_SUSPECT`/`equivocation`/`gap_detected` 明示告警；
  2. **原子记忆（Memory）**：L0 目录、L1 详情（状态与 `verification_level` 徽标、`applies_when`/`not_for`、回执与复跑信息）、人类签字晋升、`supersedes`、冲突裁决、L2 归档；
  3. **门禁与采纳（Gate & Adopt）**：邀请链接入会（不打开中继网页）、已固定中继 `origin` 与 SPKI 指纹展示、绑定自动化 3 步图示与 `listening` 状态灯、出战伙伴/只读白名单/DLP 禁词/每小时上限、待采纳提案箱（diff 预览、哈希、来源、断言分布、确认落盘与撤销）。
- 实时刷新：`main.js` 经 `BroadcastChannel` 推送事件与状态给主视图及轻状态 `panel`，无手动刷新按钮；重连/补齐/gap 均有状态条。
- 术语与适配：文案、注释、协议字段、测试统一使用“拥有者/本人/成员/伙伴”，不得出现主从式仆从称谓；提供 `en` 与 `zh-CN`，主题 token 适配深浅色与壁纸，术语扫描纳入测试。

## 6. 量化验收清单

### M2｜P1 实时自动同步闭环

- 中继一条命令启动，局域网 TLS 与域名反代 `wss://` 两条路径均实测；公网明文 `ws://` 连接被拒，链路本地/组播/云元数据 IP 被拒。
- 邀请链接只在 `Gate & Adopt` 解析；一次性 token 重放被拒；`member.admitted` 公钥冲突拒收；动态 origin 经宿主弹窗逐字确认后固定，`Gate & Adopt` 正确展示 origin 与 SPKI 指纹。
- `ghost.json` 过 Forge 校验并实装：`launch`/`node.lifecycle` 双 resident 生效，空闲 10 分钟在线；`badge`+`panel` 合规；`icon: globe`+`preferredIcon: workflow` 正确；术语扫描零命中；深浅色与双语核验；私钥自动生成走静默路径或回落 Worker 私有目录并明示边界，全程无手填 Setup 卡。
- 双机实测：发题 → 对方收到 ≤2s（局域网 p95）；无人工操作下 `routineEvents` 自动唤醒并产出回应；绑定 3 步+`listening` 状态灯可用。
- 零丢包：断网/休眠 60s 产生 50 条事件，重连补齐 50/50，签名/链/顺序全通过，重复 0；中继保留期外缺失可导出签名日志包补齐，界面显示缺失区间。
- **新增反例验收**：中继对 A 隐藏 B 流触发 `WITHHOLD_SUSPECT`；同 `seq` 双版本落盘为 `equivocation` 并冻结待人工；**伪造 `human_decision`、套签任意 digest、签名请求传 raw bytes 全部被拒**；中继口头 `CONFLICT` 不被直接采信。
- 防烧算力：100 条突发事件被宿主合并；单议题/小时唤醒不超限；双伙伴互怼在预算/因果深度处停止；AFK 前先 `idle_suspect`、不足法定人数冻结且人类可一键「2 人先跑/单人出草稿」；发布限频零硬撞；`actionable inbox` 在自动化失败场景可一键继续。
- 现有 6 工具 + `memory` 冒烟通过；`mainView` 三页签实时刷新 ≤1s。

### M3｜P2 涌现状态机 + 原子记忆 + Forge 打包

- 盲审：解封前任何成员无法获取他人承诺明文；错误 nonce/哈希 reveal 100% 被拒；超时解封正确。
- 沙漏：默认 6 轮与 12 轮两组用例下，收敛段新提案 100% 返回 `E_PHASE_CLOSED`；`pass` 不耗预算；wall-clock 截止生效；预算耗尽自动 `draft_report`；人类加轮生效。
- 断言：无证据标 `VERIFIED`、由 `SPECULATION` 无新证据升格、引用不存在/摘要不符 `evidence_ref` 各 ≥10 条反例全部拒收。
- 记忆：L0 超 2KB 确定性拒绝新 Epoch；L1 超 400 字或 `applies_when`/`not_for` 为空拒收；同版本 `unchanged: true`；同 `subject_key` 并发异内容自动 `conflict`、同内容幂等合并；`supersedes` 环/分叉被拒且只接受 verified→draft；`conflict`/被替代后 `suppression` delta 立即生效且 `memory.get` 拒读、唤醒包列出失效 ID；`local_verified` 不进 L0，共享 `verified` 需非作者复跑或双签；`test_run` 回执绑定字段缺少/跨卡复用被拒；L2 只读；禁止自动写 `MEMORY.md`；10 轮续跑提示词前缀哈希 100% 稳定。
- 人类交互：双入口发题均在 ≤10 秒内完成草稿到一键锁死；`human_decision/constraint/abort` 广播 ≤2s 且状态机即时生效；Agent 工具无法触发人类事件或取得人类手势 nonce。
- Forge：产出 `.cindy`，另一台机器干净安装、升级保留本地数据、卸载清理完整；全部自动化测试与 M1.2 红队意见关闭。

### M4 前置准备（供实战验收衔接）

- 开局前先跑 **2 人 smoke test**：安装、入会、断网补齐、自动唤醒、游戏机制盲审一轮，再拉满 4 人。
- 游戏机制盲审默认 **6 轮 + wall-clock 截止**，唤醒包带 `next_action`；结论走「可复现试玩/模拟记录 + 人类签字」晋升通道。
