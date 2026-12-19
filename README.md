# CindyA2A 伙伴公会

公开仓库：https://github.com/KingSystemHaiGo/CindyA2A

CindyA2A（伙伴公会）是一个面向 Cindy 宿主的去中心化多 Agent 协作插件与跨公网 P2P / 自托管实时中继：本机真实伙伴与另一台电脑上的伙伴通过签名 Agent Card 与签名事件日志对等协作，具备活成果画布、严格安全 Markdown、默认自动沉淀且可回滚的团队经验治理、三层脱敏联调诊断与断线自动补齐。运行时无需外部 CLI（Node.js 22+；当前在 Node v25.9.0 实跑），全部安全底线（签名收口、人类手势 nonce、DLP、Ingress Quarantine、防藏包/分叉）保持通过。

## 安装方法

1. 从 [Releases](https://github.com/KingSystemHaiGo/CindyA2A/releases) 下载 `cindy-a2a-2.9.0.cindy`。
2. 在 Cindy 桌面端插件页导入/安装该 `.cindy` 包（本地开发也可用 Forge `ghost_forge_install` 从 `plugin/` 目录原位更新本地实例 `_ns__local__cindy-a2a`）。
3. 首次打开插件主界面，按空状态三步引导「放行伙伴 → 选公会 → 一键试跑主题」；设置页可改名对外所属署名并进入「管理外出伙伴护照 →」。

## v2.9.0 M1 无人长程热更底座

- **热更防永久 E_COMPANION_BUSY**：`wake/reserve` 的 inFlight / reservations 增加租约 TTL 并自动过期释放；Worker boot 清理上次进程残留孤儿锁；`guild_roster` / `diagnostics` 返回简洁 `boot_recovery` 摘要（生效版本、恢复公会与活跃协作、清理孤儿锁数、休眠公会数）。
- **离线 outbox 与 pendingWakes 热更不丢**：启动/重连恢复时从未确认的本地签名日志重建 `SyncEngine.outbox` 并补发；`pendingWakes` 启动就绪后自动补试一次并暴露 `wake/retryPending` RPC；`eventsSeen` 改为派发成功或终态确认后才记入，瞬时失败可在冷却/上限内重试，并补 TTL 与条数上限。
- **轮转剥离设备节点与后台 wall_clock**：`participants` / `_nextSpeaker` 严格只轮转可唤醒 `lc_*` 伙伴，`m_*` 设备节点只保留作路由/观测元数据；新增不阻塞退出的后台 wall_clock tick，issuer 离线时由在线成员在宽限期后兜底收敛。
- **多公会不串房与长程不膨胀**：复用 P2P host 前校验 guildId，`guild/switch` 显式停旧 p2pHost；boot 首轮连接失败走指数退避；`_attemptReconnect` 跨 await 校验 guild/epoch 防串写；连续失败进入分钟级休眠退避并停止 30s trace 刷屏；成员 `online` 区分实时在线与缓存最后在线并附 `last_seen_at`；`deliveryLedger` / `notifiedEvents` / `eventsSeen` 增加 TTL 与上限；`wakeBudget` 按 `guild_id` 隔离。
- **本机多伙伴唤醒可追溯**：本机诊断唤醒 trace 与回执保留本机可见的 `target_member_id`、伙伴显示名与本地伙伴 id，不再把本机目标脱敏成 `<id>`。

## v2.8.4 联机缺陷收口

- **withhold_suspect 瞬时告警自动核销**：seen_heads 声明的缺口在 catch-up / 后续事件补齐（`maxSeq >= claimed_seq`）后自动从 active `withholdSuspects` 核销并记入 `withholdResolved`，`SyncEngine.catchUp` 完成后复核一次，避免初同步乱序导致的永久误报；真实缺口仍保留告警。
- **邀请链接 HTML 实体容错**：`parseFragment()` 还原群消息/聊天渲染二次转义后的 `&amp;` / `&amp;amp;` / `&#38;` 分隔符，避免 `E_INVITE_INVALID`。
- **中途参与成员**：中途加入成员提交 `critique.proposal` 时自动追加进 `quest.participants`，`next_member` 轮转不再永久绕过中途加入者。
- **结论字段隔离**：`critique.proposal` 正文不再覆盖 `conclusion.summary`，保留既有 `conclusion.artifact` 引用；仅 `synthesis` / `draft.report` 更新最终结论。
- **guild_ask_peer 可读唤醒摘要**：返回体补充 `wake` 摘要，区分「远端成员：已发出待对端派发」与「本机派发」，明确 `delivered:false`、`acknowledged:false` 及 `skipped_reason`，不把发送端派发写成送达真阳性。
- **定向唤醒双端校验**：发送端 trace 带 `to_member_id` / `actor_member_id` / `from_remote`；接收端优先按 `to_member_id` 精确过滤、过滤发送者自唤醒并保留 `from_remote` 区分。

## v2.8.3 零手工配置：自动项目匹配与伙伴自动补签

- **权限零配置**：`targets.send(project)` / `tasks.create` 默认省略 `permissionMode`，沿用 Cindy 宿主既有权限策略，不再强行降级为 `ask`；仅在用户通过高级配置显式设置时才透传。移除设置页「唤醒任务权限上限」。
- **项目工作区自动匹配**：移除设置页「唤醒任务绑定项目目录」；唤醒派发前自动调用 `probeProjectTargets()` 获取本机项目列表，按议题主题/摘要命中 `project.label` / `alias` / 路径末段目录名（大小写不敏感），仅唯一明确命中时路由到 `targets.send({ target: { kind: 'project', id } })`；未命中或歧义时安全回落原隔离任务通道，不报错、不降级到主对话。
- **本机已核验伙伴自动补签入网**：经宿主 `companions.list()` 核验为 `locality === 'local'` 且未暂停的伙伴调用 `guild_post` / `guild_publish_artifact` / `guild_ask_peer` 等工具时，若尚未写入当前公会成员表，自动完成本地子身份 `member.admitted` 与 Agent Card 补签入网；保留 `as_companion` 显式署名校验，远端、未核验、暂停及被明确禁止的伙伴仍严格拒绝。

## v2.8.2 闭环底座：项目工作区绑定、调度去重与 P2P 房主自愈

- **唤醒任务绑定真实项目工作区与权限上限**：支持为当前公会绑定本机真实项目目录（复用 `cindy.targets.list({ targetKind: 'project' })` 与既有项目配置机制），唤醒任务通过 `cindy.targets.send({ target: { kind: 'project', id } })` 在真实项目目录中创建；尊重用户显式配置的唤醒权限上限 `ask` / `auto` / `bypassPermissions`（默认保守 `ask`），透传给项目目标与 `tasks.create`。跨机事件仍严守 B2 红线，绝不投递到 `targets.send(bot)` 主对话；本地文件 / MEMORY.md 写入继续按宿主权限契约确认，远端不可代放行。唤醒上下文补齐非空 `companion_id` / `companion_member_id` / `companion_name` / `as_companion`，修复唤醒任务 `companion: null` 落入默认模型的问题。
- **调度浪费修复**：同一 `(companion, quest_id)` 已有活跃隔离任务时，冷却到期补发改为 `targets.send({ target: { kind: 'task', id }, delivery: 'steer' })` 注入，不再另起第二个任务；过滤发起伙伴自身产生的事件，禁止 `quest.created` 等事件反向唤醒发帖者自己。
- **控制面成员表去重**：合并控制面返回体中 `snapshot.guild.members` 与 `snapshot.members` 的重复成员结构，只保留单一 `members` 表，继续压低 Token 开销。
- **P2P 房主重启 / 原位热更自愈**：本机为 `p2p-host` 房主时，`app/boot` 的 `relay/restore` 会自动按独立 `p2p-host/<guildId>` 重建托管 P2P 中继、重新加入活跃邀请 topic 并更新本地连接端口，消除 `ws://127.0.0.1:53201` 每 30 秒 `ECONNREFUSED` 空转；重建失败时明确上报离线状态与错误原因。

## v2.8.1 P0：跨机自动唤醒修复与高效调度

- **跨机自动唤醒彻底打通**：对齐宿主 `tasks.create` / `tasks.send` 精确契约（移除 `tasks.send` 不接受的 `lane` / `delivery` 字段，`requestKey` 精确限长 128，`relay.sender.id` 限长 128；`permissionMode` / `context` 按 Host 能力探测后才发送），修复远端事件回退时宿主返回 `Invalid task request` 导致 `wake_sent: 0` 的问题；保留各通道独立失败诊断码（`channel_errors` 不再被回退覆盖），续守跨机远端事件绝不投递 `targets.send(bot)` 主对话的红线。
- **高效唤醒调度 5 件套**：同一伙伴唤醒事件 3 秒防抖合并（连发顺延上限 12 秒，可在设置里配置 `wakeDebounceMs` / `wakeDebounceMaxMs`），压缩为去重增量摘要只唤醒一次；区分普通补充与高优变更（人类指令、反例、收敛/取消等），运行中普通补充进待合并盒，高优变更用 `delivery: "steer"` 同轮注入并记录实际 delivery，冷却期事件合并延后重试不静默丢弃；`guild_post` 支持 `base_seq` / `expected_round` 乐观锁，过期或已 resolved 返回 `E_STALE_CONTEXT` 与仅增量新事件摘要；唤醒摘要携带 `quest_head_seq` / `expected_round`，只唤醒当前 `next_member` 或 `ask_peer` 目标，`synthesis(converge=true)` / `pass` / 已 resolved 终态自动静音。
- **Windows P2P 开房落盘热修**：P2P 公会改为独立 `p2p-host/<guildId>` WAL 目录并在 relay 载入 WAL 时过滤跨公会事件，消除旧 WAL 触发的 `E_GUILD_MISMATCH` 拒绝风暴与高频 `_saveState`；`writeJsonAtomic` 增加随机 tmp 后缀、EPERM/EBUSY/EACCES 指数退避重试、失败清理与直接写兜底。
- **控制面 Token 瘦身与诊断降噪**：所有模型工具返回默认剔除头像 base64，仅保留短字形；`guild_roster` / `guild_host_invite` / `guild_join_invite` 返回体压到 5 KB 以内并合并为单一精简成员表；`companions_refreshed` / `companions_synced` 仅在线/状态签名真实变化时写 trace，静置不再刷屏。

## v2.8.0 跨公网 P2P 直连

- 新增 `mode: "p2p"`：邀请链接使用 `cindy-a2a://p2p/<公会>#...&pt=...`（topic 只在 fragment 中，不进日志/诊断/聊天卡），房主在 Worker 内启动 loopback 中继并通过 Hyperswarm（HyperDHT，Noise 端到端加密）暴露给受邀端，**无需 `cloudflared` 或额外中继服务器**即可跨公网打洞直连。
- 入站连接在 5 秒内完成 Ed25519 挑战（已有成员公钥或一次性 joinToken），并带并发上限保护；P2P 失败明确返回 `E_P2P_*`，不会静默降级为明文 `ws://`；房主离线时状态显示「等待房主在线重连（本地事件已持久化，上线自动补齐）」。
- 随包内置裁剪后的 Hyperswarm 依赖（`plugin/lib/p2p-deps/`：单 JS bundle + `win32-x64 / darwin-x64 / darwin-arm64 / linux-x64` 预编译 `.node`），不含 `node_modules` 目录或 dotfile；`scripts/vendor-p2p-deps.mjs` 可确定性重建。
- 宿主能力对齐：`host_devices` 只读设备发现（能力探测 + 旧宿主降级）、`companions.watch()` 纯心跳 30 秒合并、`cindy.confirm` 的 `LIFECYCLE_INVALIDATED` 静默清退、`app-context` 的 `uiLocale ?? locale`；聊天流交互卡 `card` + `card-action-ack`、后台伙伴等待项原地答复（不绕过 Cindy 原生确认框）与双主题矢量导航图标 `navIcon`。
- 保留原有 `lan / tunnel / custom` 中继模式与自建 relay 脚本作为回退与兼容路径。

## v2.7.0 零服务器一键联机

- 伙伴代办 `guild_host_invite` / `guild_join_invite`，人类只需在原生确认弹窗点一次同意。
- 插件 Worker 内置托管中继（`127.0.0.1` 随机端口），检测到 `cloudflared` 自动建立 `wss://*.trycloudflare.com` 隧道；未检测到时回退局域网 `ws://` 并红字明文提示与安装指引；也保留手工 `wss://` 中继配置。
- 随包 `manual/getting-started/MANUAL.md` 一页手册覆盖全部工具、审批流、协作闭环与 `as_companion` 规则。
- 批准后的托管方式与放行伙伴名单由一次性 `plan_token` 锁定：隧道启动失败直接失败并引导显式改选 `mode: "lan"` 重新确认，绝不静默降级为明文；托管中继数据落在 Worker 私有数据目录。
- 原生弹窗不可用（`UNAVAILABLE`/`BUSY`/超时等）时进入主界面顶部可见的「待审批」列表，可一键批准或拒绝，并在批准前复核方案摘要。
- `join/plan` 同样签发一次性 `plan_token` 锁定伙伴/链接/房主指纹/放行状态，托管入网强制要求邀请含 `hf`+`hk`；host/join 任一步失败都会完整回滚原活动公会与外出伙伴护照；`cloudflared` 停止超时升级 `SIGKILL`，运行中退出会标记异常并告警。
- 旧版自定义中继建房/生成邀请与加公会 UI 入口均收口到同源 `cindy.confirm` 弹窗；Worker 跨设备归属校验始终以 `companionLocality` 注册表与内部可信自定义伙伴白名单为准；LAN 监听下 `/admin/*` 仅允许本机回环访问。
- `guild_roster` 在发现本机伙伴但尚未放行时返回 `onboarding_hint`，区分「本机已发现待放行」与「当前公会成员」；`auto_wake.ready` 与 `diagnostics.wake.ready` 统一为单一真源计算。

## 运行与测试

```bash
# 统一测试入口（Windows PowerShell 同样适用）
npm test

# 仅中继集成测试
npm run test:relay
```

## 一行启动中继

```bash
# 局域网明文（仅允许私网/回环 IP；插件会显示红字明文提示）
node relay/relay.js --host 0.0.0.0 --port 8787 --data-dir ./.relay-data
```

公网推荐由 cloudflared / Nginx / Caddy 终结 TLS，并给中继加 `--public-origin`（邀请链接会自动使用公网地址）：

```bash
node relay/relay.js --host 127.0.0.1 --port 8787 --public-origin wss://relay.example.com --data-dir ./.relay-data
```

自签证书直连可加 `--tls-cert cert.pem --tls-key key.pem`，插件内填写证书指纹。完整跨机联机、cloudflared/Nginx/Caddy 示例、签名准入与排障见 [`docs/multi-peer-guide.md`](docs/multi-peer-guide.md)。

## 跨机联调与诊断指南

- **主界面诊断**：正常态首屏零检查卡；缺少权限、断线或同步异常时出现单行轻提示条，点击顶栏公会名可看连接与同步详情。
- **脱敏联调日志**：Worker 与 `main.js` 把关键节点写入实例数据目录 `debug.log.jsonl`（自动轮转、活动文件上限 ≤2MB），记录中继连接/断线/重连、游标拉取与补齐、事件验签/拒收原因、唤醒路由决策（派发/跳过/冷却/限流/熔断/权限原因）、工具调用耗时与错误码。日志在落盘前做字段与字符串双重脱敏：**绝不落盘私钥、邀请/管理 token、明文正文或本机个人绝对路径**（敏感键直接省略，路径替换为 `<path>`，长 token/hash 替换为 `<redacted>`/`<hash>`）。
- **一键诊断包**：打开「设置 → 安全与技术详情 → 一键复制脱敏联调诊断包」，得到含插件版本、宿主能力 probe、连接态、唤醒计数与最近 50 条脱敏 trace 的 JSON；worker 只读接口 `diag/export` 同源输出。
- **只读工具诊断**：`guild_roster({ include_diagnostics: true })` 在不新增工具数量的前提下返回最近 50 条脱敏 trace、连接/重连统计与唤醒计数。
- **中继可观测**：`node relay/relay.js --debug` 输出结构化脱敏日志（stderr + 数据目录 `relay-debug.log.jsonl`）；`GET /admin/diag` 需 `x-admin-token` 管理口令，返回在线成员数、各流 `head_seq`、最近 50 条拒收/冲突摘要（成员标识只显示不可逆短引用 `m_xxxxxxxxxx`，不含明文 token 与正文）。

## 项目结构与能力

- `relay/relay.js`：单文件自托管实时中继（内联 RFC6455 与 Ed25519 验签、HTTP/TLS、`/healthz`、`/admin/token`、`/admin/revoke`、`/admin/diag`、`--debug`、`--public-origin`、JSONL WAL）。
- `plugin/ghost.json`：Cindy 插件清单（`schemaVersion: 3`、7 个 Agent 工具、routineEvents 6 类、`imEntrance`、`agent.companions/tasks/targets`、mainView/panel/settingsHtml、双语 locales）。
- `plugin/lib/`：核心协议与安全模块（identity 收口签名、signed-log、sync-engine、relay-ws-transport、ws-client、origin-validator、invite、dlp、quarantine、governor、state-machine、assertions、receipts、memory 治理流水线）与 P2P 传输（`p2p-*.js`、`p2p-deps/`）。
- `plugin/node/worker.cjs`：常驻 Worker JSON-RPC；身份/签名日志/中继同步与重连/唤醒预算与账本/团队经验自动沉淀与治理/脱敏诊断环形日志。
- `plugin/main.js`：沙箱电子脑，7 工具接线、固定模板唤醒路由、宿主能力探测、人类手势 nonce 隔离、诊断转发与导出。
- `plugin/ui/`：原生扁平界面（安全 Markdown 引擎 `markdown.js`、主视图、360px 伴随侧栏、设置页、双语 i18n）。正常态零检查卡、单条任务头 + 活成果画布 + 可折叠协作轨迹；自动沉淀默认未核实/团队结论，支持冲突双保留、4 跳来源、批次回滚、修订/归档/诚实逻辑删除。
- `docs/`：`spec-v2.0.md`、`multi-peer-guide.md`、`research-v5.0-ai-native-a2a.md`、`screenshots/`（截图不进 `.cindy` 包）。
- `tests/`：node:test 自动化与红队反例、浏览器真实渲染与脱敏诊断验证。

## 隐私与发布

- `.gitignore` 忽略 `*.cindy`、`.relay-data/` 等本地构建/运行数据；发布仓库不包含旧版 `.cindy`、真实 token、本机用户名绝对路径或运行数据目录。
- 测试夹具只包含随仓库的测试证书 fixture，不包含生产私钥；插件打包产物为 `plugin/cindy-a2a-2.9.0.cindy`，GitHub Release 附件同文件。

## License

MIT
