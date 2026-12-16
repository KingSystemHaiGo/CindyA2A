# CindyA2A 伙伴公会 — v5.0 / 2.5.0（M3.9 AI-Native 界面 + 安全 Markdown + 自动沉淀与经验治理）

本仓库对应已封板的《CindyA2A 伙伴公会 P1+P2 技术契约 v2.0（终稿）》（`docs/spec-v2.0.md`），并已完成 M3.6 v3.0 流程瘦身、M3.7 v2.2 多伙伴产品化、M3.8 v2.4 去中心化/外部联机/安全唤醒，以及 M3.9 v2.5 / v5.0 AI-Native 升级：正常态零就绪检查卡、单行异常提示与顶栏连接详情、三步空状态引导；主舞台为「单条任务头（目标 + A2A 9 态映射 + 最近活动 + 最多 3 个 AI 身份芯片）→ 活成果画布（安全 Markdown、版本 v1→v3、来源/验证徽标、Diff 对比、复制与恢复）→ 可折叠协作轨迹（真实执行态、反例高亮、6 行折叠）」；全站共享严格 AST/Token 白名单的 `plugin/ui/markdown.js`，严禁原始 HTML、脚本与事件属性，链接仅放行 http/https/mailto，外部图片默认不加载；360px 伴随侧栏提供 Markdown 结论、3–5 条实质动态、最多 1 个「需要你」主按钮、上翻暂停自动滚动与「有新进展」计数，并在 320/360/420px 零页面横向溢出；团队经验默认自动沉淀为未核实团队结论/参考并记录 `pipeline_run_id` 与 4 跳来源链，保存与可信度解耦，独立复跑或跨信任域复核才进入高优精简索引（200 行/25KB），支持投毒隔离、冲突双方保留、确定性裁决、批次回滚级联、4 跳谱系、修订、归档恢复、诚实逻辑删除与跨机删除标记同步；同机多伙伴严格归属（宿主上下文 / 显式 `as_companion` 名称或 ID，绝不冒签首位，重名/缺失/越权拒绝，历史归属标来源待核实，同机伙伴属同一信任域不能互相充当独立复核）；协议输出映射 A2A v1.0 9 态与 Task/Artifact/AgentCard。全部安全底线（签名收口、人类手势、DLP、隔离、防藏包/分叉、L0/L1/Epoch）保持通过。

## 目录结构

```text
CindyA2A/
├─ docs/
│  └─ spec-v2.0.md                 # 封板终稿全文
├─ relay/
│  └─ relay.js                     # 单脚本自托管实时中继（RFC6455 + HTTP/TLS + /healthz + JSONL WAL）
├─ plugin/
│  ├─ lib/
│  │  ├─ jcs.js                    # JCS 确定性规范化与 sha256
│  │  ├─ identity.js               # Ed25519 零手填密钥、域分离、signEvent 收口、人类手势 nonce
│  │  ├─ origin-validator.js       # 动态 origin 校验（ws 私网/回环、wss SPKI 指纹、禁元数据/链路本地/组播）
│  │  ├─ invite.js                 # 邀请链接本地解析（fragment 携带一次性 token）
│  │  ├─ ws-client.js              # 零依赖 RFC6455 客户端 + SPKI 固定 + 禁重定向/DNS 重绑定校验
│  │  ├─ signed-log.js             # Local-First 签名追加日志、gap_detected、equivocation、seen_heads、日志包
│  │  ├─ relay-ws-transport.js     # TransportAdapter：RelayWsTransport
│  │  ├─ loopback-transport.js     # TransportAdapter：LoopbackTransport（测试/协议解耦）
│  │  ├─ sync-engine.js            # 断线游标补齐、outbox、冲突双证拉取、WITHHOLD_SUSPECT 修复
│  │  ├─ dlp.js                    # Egress DLP（归一化/解码/高熵豁免/分片复检）
│  │  ├─ quarantine.js             # Ingress Quarantine
│  │  ├─ governor.js               # 配额/冷却/因果深度/idle_suspect→AFK/法定人数
│  │  ├─ state-machine.js          # v3.0 状态机 reducer（直接协作、三段轮次、硬阻塞一键决定、自动收敛）
│  │  ├─ assertions.js             # 三级断言硬校验
│  │  ├─ receipts.js               # verification_receipt 绑定校验与双轨晋升
│  │  └─ memory.js                 # L0/L1/L2 原子记忆、治理流水线、Epoch 冻结、suppression delta
│  ├─ node/
│  │  ├─ identity-store.js         # 宿主 /secrets 优先，回落 Worker 私有 0600 文件
│  │  └─ index.js                  # Node 侧核心聚合导出
├─ tests/                       # node:test 自动化测试（含红队反例与 v3.0 静态断言）
├─ docs/screenshots/            # 无头 Chrome 真实渲染截图（不打进 .cindy 包，含 v5 6 场景）
├─ package.json                    # 根级统一 `npm test`
└─ README.md
```

## 运行

要求 Node.js ≥ 22（本仓库在 Node v25.9.0 实跑），**零外部运行时依赖**。

```bash
# 统一测试入口
npm test

# 仅中继集成测试
npm run test:relay

# 启动中继（局域网明文，仅字面量私网/回环 IP）
node relay/relay.js --host 0.0.0.0 --port 8787 --data-dir ./.relay-data

# 公网反代：cloudflared / Nginx / Caddy 后追加 --public-origin wss://relay.example.com
node relay/relay.js --host 127.0.0.1 --port 8787 --public-origin wss://relay.example.com --data-dir ./.relay-data

# 自签 TLS 直连场景
node relay/relay.js --host 0.0.0.0 --port 8787 --tls-cert cert.pem --tls-key key.pem --data-dir ./.relay-data
```

中继启动时打印 `admin_token`。用一次性 token 邀请成员：

```bash
curl -X POST http://127.0.0.1:8787/admin/token \
  -H "x-admin-token: <admin_token>" -H "content-type: application/json" \
  -d '{"member_id":"m_xxx","ttl_ms":86400000}'
# 邀请链接：http(s)://<relay>/j/<guild_fp>#<join_token>
# 仅在插件 Gate & Adopt 中解析，不打开中继网页
```

## 关键设计取舍

1. **中继单脚本、零外部依赖**：`relay/relay.js` 自带最小 RFC6455 帧解析与内联 Ed25519 验签，不 require `plugin/`，可单独拷走部署。持久化为追加 JSONL WAL（`fs.appendFileSync` 同步顺序写入）；零数据库，单进程。`join_token` 只存 sha256 哈希，首次 `hello` 消费时先写 WAL `token_consumed` 再更新内存，一次性/24h 过期/吊销；会话重连使用哈希持久化的 session token + challenge 签名。
2. **中继零信任与双证透传**：中继只接受已签名且验签通过的事件；按 `(member_id, seq)` 幂等去重，重复返回 `duplicate`；同 `seq` 不同内容不覆盖、不裁决，两份都写入流并广播，`ack` 返回 `conflict`。客户端不轻信口头 `CONFLICT`，同步引擎会把两份已签名事件都交给本地日志落盘为 `equivocation` 证据并冻结。
3. **零依赖 RFC6455 客户端**：`ws-client.js` 自行实现握手、掩码帧、ping/pong/close，并在 TLS 连接上先校验 SPKI SHA-256 指纹再发 HTTP Upgrade；不实现重定向（3xx 直接拒），DNS 只解析一次且每个地址都经过禁用地址校验，连接直接指向已校验 IP，防 DNS rebinding。
4. **签名能力严格收口**：`Identity` 没有任何 `signRaw/signDigest/signBytes` 方法，只暴露域分离的 `signHelloChallenge` / `signReceipt` / `signBundle` / `signEvent`。`signEvent` 依次做类型白名单、结构化字段校验（拒绝 Buffer/Uint8Array 以及 `raw`/`digest` 等字段）、DLP（签名即加密前）、JCS、域前缀再签名；`Agent` 表面通过 `signEventAsAgent` 硬拒绝 `human_*`。人类事件必须消耗 `mainView` 签发、绑定 `payload_hash` 的一次性 nonce。
5. **events 链与游标**：`event_id = sha256(guild_id|member_id|seq|content_hash)`；`prev_hash` 链接上一事件 `event_id`（seq 1 为 64 个 `0`）；`gap_detected` 由缺失区间实时计算并显式暴露；离线日志包 `exportBundle/importBundle` 带签名信封，逐条验签/验链，导入顺序 admissions 优先、其余按 member/seq 排序。
6. **`seen_heads` 防藏包**：事件携带本机已知 head 映射，收到后交叉比对，发现“别人见过、自己未见”即记录 `WITHHOLD_SUSPECT` 并调度 `pull` 修复；真实中继测试用可配置 `streamVisible` 模拟保留策略隐藏，验证 A 能检出 B 流被藏。
7. **DLP 归一化/解码/高熵豁免**：NFKC、去零宽、空白/分隔符压缩、base64/hex/percent/HTML 实体/`\x`/`\u` 解码（递归 2 层）；对压缩后文本匹配禁用词，破解空格/连字符/零宽拆分；公开的 64 位 sha256 / 43 位 base64url 高熵标识在密钥启发式扫描中豁免，但显式密钥模式仍命中；`scanFragments` 对分片拼接复检。
8. **中继限制**：默认每成员每分钟 120 次发布（可配）、最大帧 1 MiB、最大事件 128 KiB（可配），超限返回 `E_RATE_LIMITED (retryable)` 或 `E_FRAME_TOO_LARGE`。每流内存保留窗口默认 1 万条，超出只裁剪内存回放窗口（WAL 保留全量），旧缺口会以 `gap_detected` 暴露并可用签名日志包补齐。
9. **v3.0 精简协作流**：取消盲审与四要素锁死表单；一句主题即进入 active 协作，结论画布承载 summary / artifact / default_assumption / alternatives[]；只有真正硬阻塞才进入 awaiting_human 并给出最多 4 个一键选项；轮次耗尽或截止时间到达自动收敛。全部安全不变量与防藏包/分叉验证保持不变。

## 自动化测试覆盖

`npm test` 当前 **51/51 通过（0 fail / 0 skipped）**，覆盖：

- 双节点经真实本地中继收发 ≤2s、`/healthz`、WAL 中 token 只存哈希；
- 断线 50 条事件重连按游标补齐 50/50，零丢包零重复、链与签名全通过；
- 离线签名日志包导出/导入、重复导入幂等、篡改/改包签名拒绝、缺失区间 `gap_detected`；
- `WITHHOLD_SUSPECT` 中继藏包检测、同 seq 双签名 `equivocation` 双证落盘冻结；
- 伪造 `human.decision`、套签任意 digest、raw bytes、未授权 `human_*` 全拒；手势 nonce 一次性/绑定 payload_hash/过期；
- 公网明文 `ws://`、云元数据 IP（含映射形式）、链路本地/组播全拒；wss 必须带 SPKI 指纹且 TLS 实连校验匹配/不匹配（随仓自签证书 fixture，无 openssl 依赖、零 skipped）；DNS rebinding（公网域名解析到内网/回环/混合答案）在连接前拒绝；
- 一次性 token 重放、过期、吊销、公钥冲突全拒；入会公钥绑定、墓碑/吊销；成员 `role` 持久化，仅 founder/admin 可准入/吊销他人，普通成员越权拉人/踢人被拒且仅可自墓碑；
- 吊销按 `revoked_at_seq`/生效时间区分历史与新增：断网节点重连后补拉吊销前历史事件通过验签与链校验、零 gap，吊销后新事件仍被拒；
- DLP 正反例（直写、零宽/全角/分隔符混淆、base64/percent/hex 解码、密钥模式、分片复检、高熵公开摘要豁免）；明确密钥/绝对路径/JWT 规则先于高熵豁免（43 位 base64url 的 `sk-`/`ghp_` 密钥仍命中），覆盖 `C:\Users\...`、UNC、`/Users/`、`/home/`、`AppData`；
- 状态机 12/6 轮沙漏、收敛段新提案 `E_PHASE_CLOSED`、`pass` 不耗预算、预算耗尽转 `draft_report`、人类加轮一次；
- 断言三级校验、回执绑定与双轨晋升（作者自签 `human_signoff` 仅 `local_verified`，不进共享 L0，非作者同维度比对才共享 `verified`）、原子记忆 L0 2KB 溢出拒绝、Epoch 冻结与 suppression delta、`subject_key` 冲突、`supersedes`、L2 只读；
- 配额/冷却/因果深度/idle_suspect→AFK/法定人数人工选项/Ingress Quarantine；
- 术语扫描（全仓文本文件零违规）。

## M2B（插件接线 + mainView + routineEvents + Forge 打包实装）

在 M2A 引擎层之上完成插件体：

- `plugin/ghost.json`：`schemaVersion: 3`、`id: cindy-a2a`、`minCindyVersion: 0.1.184`（本机 Cindy 实测版本）、`launch: resident`、`node.entry: node/worker.cjs`（`lifecycle: resident`）、`secretBindings.identity_key`、7 类 `routineEvents`、`mainView`（`globe` / `preferredIcon: workflow`）、`panel`、`badge`、`settingsHtml`、`en` / `zh-CN` locales、7 个 Agent 工具声明；不写死静态 `network.hosts`。
- `plugin/node/worker.cjs`：JSON-RPC 2.0 stdio 常驻工作进程，接通身份、签名日志、DLP、状态机、断言/回执、原子记忆、配额/隔离/中继同步；持久化 `state.json` / 私有身份文件；提供 7 个工具方法、主视图状态与人类手势动作 RPC、actionable inbox、7 类 routineEvents 通知。兼容 Cindy 宿主以 `createRequire(entry)(entry)` 加载入口（非 `require.main`）的启动方式。
- `plugin/main.js`：沙箱电子脑；工具面严格收口 `guild_roster / guild_publish_artifact / guild_read_artifact / guild_post / guild_ask_peer / guild_propose_adopt / guild_memory`，不暴露任何 `human_*` 事件或手势 nonce；`mainView` 人类点击时在 main.js 内生成一次性手势 nonce（30s 有效、绑定 payload_hash、单次消耗）；`routine-request` 发布引用型事件并回写 inbox 投递结果；`BroadcastChannel` 实时推 UI 状态，无手动刷新按钮。
- `plugin/main.html` + `ui/` + `panel.html` + `settings.html`：三页签主视图（攻坚 / 原子记忆 / 门禁与采纳）、轻状态 panel、最小设置页；深浅色主题变量/壁纸透明底；`en` / `zh-CN` 文案；默认不勾选的采纳确认与逐字 origin 固定确认、明文 `ws://` 红字告警、自动化 3 步绑定图示与 `listening` 状态灯、身份密钥托管边界展示。
- 测试：新增 `tests/m2b.test.js`（manifest/locales/UI 静态合规、身份双路径、工具参数校验与 DLP、7 类 routineEvents 字段、inbox 重启持久化与继续、main.js 工具接线与手势隔离、worker 真实中继接入）。
- Forge 实装：已执行 `ghost_forge_pack(intent=check)` → 打包 `plugin/cindy-a2a-2.0.0.cindy` → `ghost_forge_install`（`namespace: local`，`enabled: true`）。实测结论：宿主 `node.secretBindings` 在凭证未预置时会拦截绑定方法（“需要先配置凭证”），无法静默保存首次生成的私钥；按契约回落为 Worker 私有 0600 文件（`~/.cindy-a2a/identity_key`），身份来源标记为 `worker_private_file`，边界在 Gate & Adopt / 设置页展示，全程无手填 Setup 卡。已通过 `ghost_call` 实测 `guild_roster`、`guild_memory put/search` 正常，数据在更新后保留。

运行全部测试（Windows 默认 PowerShell）：

```powershell
Set-Location '<repo-root>'
npm test   # tests 51 / pass 51 / fail 0 / skipped 0
```


## M3（P2 全量接线 + 跨节点同步 + 干净打包）

- **跨节点同步与远端 routineEvents**：`worker.cjs` 的 `_absorbRemoteEvent` 接通 `anchor.locked / quest.created / blind.commit / blind.reveal / blind.unlocked / critique.proposal / synthesis / pass / need.human / human.decision / human.constraint / quest.abort / draft.report / ask.peer / artifact.published / adopt.proposed / memory.put / memory.verify` 全量事件并推进本地状态机；远端事件按触发矩阵写入 `actionable inbox`，永不回发给发布者；`round.advanced` 只唤醒 `next_member`，`ask.peer` 只唤醒目标成员。唤醒包 `attrs` 带 `next_action`、完整 Quest 状态快照与 `suppressed_card_ids`。
- **P2 工具**：`guild_post` 扩展 `anchor_draft`（聊天侧 10 秒发题四要素草稿，仅草稿，锁死仍强制 mainView 人类手势确认）、`blind_commit / blind_reveal / blind_unlocked`（commit 明文与 nonce 仅留本机，签名事件只含 commitment；到齐或超时自动解锁）、`need_human`、`claims` 三级断言硬校验（无证据 VERIFIED / 他人 SPECULATION 无新证据升格 / evidence digest 不符全部拒收）；沙漏 6 轮默认 + wall-clock 截止可配置，超时自动 `draft.report` 转 `awaiting_human` 并触发 `human.needed`。
- **安全边界**：`guild_memory(op:"verify")` 对外部回执强验 `memberPubkeys[signer_member_id] === receipt.signer` 且签名成员未吊销/未 tombstone；`guild_read_artifact` 与对端内容统一过 `IngressQuarantine`，干净内容以 `<untrusted_peer_content>` 包装并返回 `untrusted:true`，疑似注入/密钥返回 `quarantined:true` 且不回传正文；`main.js` 接通 `badge` 未读计数（inbox 待办/待采纳/[NEED_HUMAN]）与 mainView 聚焦/可见时 `ui/markRead` 清零。
- **原子记忆 Epoch**：`anchor.locked` 自动冻结 L0 Epoch 快照；冲突/替代追加不可删减 `suppression` delta，`memory.get` 同步拒读失效卡，唤醒包 attrs 列出失效卡 ID；`mainView` 补齐盲审 commit/reveal 进度、冲突状态与 supersedes 展示。
- **数据目录隔离**：Worker 数据目录优先读 `CINDY_A2A_DATA_DIR`，否则按宿主注入的 `CINDY_GHOST_INSTANCE_ID / CINDY_INSTANCE_ID / CINDY_OWNER_ID / CINDY_GHOST_ID` 派生 `~/.cindy-a2a/<scope>/` 独立子目录；Gate 与设置页展示实际路径。
- **干净打包**：`tests/` 已整体移到仓库根级，`plugin/` 仅保留运行必需文件；`.cindy` 内无 `tests/`、无 fixture、无测试 PEM 私钥（测试内直接审计 ZIP 中央目录与插件树）。新增 `tests/m3.test.js` 6 个用例覆盖双 Worker 真实中继端到端 P2 闭环、聊天侧草稿入口、盲审超时解锁、回执/吊销/quarantine/badge 安全反例、记忆双轨/冲突/Epoch 与打包/数据目录隔离。
- **重新打包**：`ghost_forge_pack` 生成 `plugin/cindy-a2a-2.0.0.cindy`；如宿主可用则 `ghost_forge_install` 原位更新 `local` 实例并实测工具。


## M3.5（产品级四栏 UI + 多公会/分组 + 真实伙伴名片）

- **真实伙伴接入**：`ghost.json` 声明 `"agent": { "companions": true }`（其余 schemaVersion 3 / node / routineEvents / mainView / panel / badge / settingsHtml / locales / 7 tools 保持不变）；`main.js` 在 `typeof cindy.companions?.list === 'function'` 时调用 `list()` / `avatar({companionId})` / `watch()` 并把真实伙伴姓名、头像、简介与实时状态同步给 Worker/UI，监听 `companions-changed` 去抖刷新；旧宿主或 `PERMISSION_DENIED` 时优雅降级为引导 + 昵称/伙伴名手动输入。
- **多公会数据模型**：Worker 持久化 `guilds[]`（本地/联机公会、独立事件日志/记忆/议题/提案/收件箱上下文）、`squads[]` 分组、`quests[]` 攻坚频道与成员名片（`display_name` / `agent_name` / `companion_id` / `avatar` / `role`）；支持 `guild/create`（本地）、`guild/switch`、`squad/create`、`guild/setProfile`、`presence/set`；旧单公会 `state.json` 自动迁移为 `我的公会` + 默认分组，历史记忆/事件保留。
- **结构化活动流**：Worker `activity[]` 按时间序输出 `blind_commit` 加密盲审卡、`blind_reveal` 翻牌卡、`critique/synthesis` 断言语义卡（VERIFIED/INFERRED/SPECULATION）、`pass` 轻提示、`need_human` 决策卡、`human_decision`/`human_constraint`、`artifact` 折叠预览等，全部附成员名片。
- **Discord 风格四栏主视图**：`plugin/main.html` + `plugin/ui/main.css` + `plugin/ui/main-ui.js` 重做为 68px 公会轨 / 248px 分组与频道栏 / 自适应主舞台 / 220px 成员与伙伴栏（窄屏自动折叠）；主舞台含频道顶栏、沙漏进度条、伙伴实时活动流、[NEED_HUMAN] 内联拍板卡、只读观战条（补充约束/急停），无人类聊天输入；原子记忆库与待采纳提案箱高质感卡片；设置弹窗含真实伙伴点选、秒/分钟友好单位、可折叠「安全与技术详情」收纳原始技术值。`panel.html`/`settings.html` 同步重做；`en` / `zh-CN` 文案字典键完全对齐（`ui/i18n.js`）。
- **演示与截图**：`main.html?demo=1&theme=light|dark` 仅演示模式注入多公会 + 分组 + 4 位伙伴示例场景，不影响正常连接逻辑；无头 Chrome 渲染 1440×900 截图保存于 `docs/screenshots/main-light.png`、`main-dark.png`（仓库根 `docs/` 下，不进 `.cindy`）。
- **测试**：新增 `tests/m35.test.js` 4 个用例覆盖多公会/分组/名片/同伴同步/隔离与旧数据迁移、结构化活动流、main.js 真实伙伴同步与降级、UI/i18n 静态合规与截图/打包审计；共 51 用例全绿。`.cindy` 包内零 `tests/`、零 `fixtures`、零 `screenshots`、零测试 PEM 私钥。
