# CindyA2A 伙伴公会

公开仓库：https://github.com/KingSystemHaiGo/CindyA2A

CindyA2A（伙伴公会）是一个面向 Cindy 宿主的去中心化多 Agent 协作插件与自托管实时中继：本机真实伙伴与另一台电脑上的伙伴通过签名 Agent Card 与签名事件日志对等协作，具备活成果画布、严格安全 Markdown、默认自动沉淀且可回滚的团队经验治理、三层脱敏联调诊断与断线自动补齐。零外部运行时依赖（Node.js 22+；当前在 Node v25.9.0 实跑），全部安全底线（签名收口、人类手势 nonce、DLP、Ingress Quarantine、防藏包/分叉）保持通过。

## 安装方法

1. 从 [Releases](https://github.com/KingSystemHaiGo/CindyA2A/releases) 下载 `cindy-a2a-2.6.1.cindy`。
2. 在 Cindy 桌面端插件页导入/安装该 `.cindy` 包（本地开发也可用 Forge `ghost_forge_install` 从 `plugin/` 目录原位更新本地实例 `_ns__local__cindy-a2a`）。
3. 首次打开插件主界面，按空状态三步引导「放行伙伴 → 选公会 → 一键试跑主题」；设置页可改名对外所属署名并进入「管理外出伙伴护照 →」。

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
- `plugin/lib/`：核心协议与安全模块（identity 收口签名、signed-log、sync-engine、relay-ws-transport、ws-client、origin-validator、invite、dlp、quarantine、governor、state-machine、assertions、receipts、memory 治理流水线）。
- `plugin/node/worker.cjs`：常驻 Worker JSON-RPC；身份/签名日志/中继同步与重连/唤醒预算与账本/团队经验自动沉淀与治理/脱敏诊断环形日志。
- `plugin/main.js`：沙箱电子脑，7 工具接线、固定模板唤醒路由、宿主能力探测、人类手势 nonce 隔离、诊断转发与导出。
- `plugin/ui/`：原生扁平界面（安全 Markdown 引擎 `markdown.js`、主视图、360px 伴随侧栏、设置页、双语 i18n）。正常态零检查卡、单条任务头 + 活成果画布 + 可折叠协作轨迹；自动沉淀默认未核实/团队结论，支持冲突双保留、4 跳来源、批次回滚、修订/归档/诚实逻辑删除。
- `docs/`：`spec-v2.0.md`、`multi-peer-guide.md`、`research-v5.0-ai-native-a2a.md`、`screenshots/`（截图不进 `.cindy` 包）。
- `tests/`：node:test 自动化与红队反例、浏览器真实渲染与脱敏诊断验证。

## 隐私与发布

- `.gitignore` 忽略 `*.cindy`、`.relay-data/` 等本地构建/运行数据；发布仓库不包含旧版 `.cindy`、真实 token、本机用户名绝对路径或运行数据目录。
- 测试夹具只包含随仓库的测试证书 fixture，不包含生产私钥；插件打包产物为 `plugin/cindy-a2a-2.6.1.cindy`，GitHub Release 附件同文件。

## License

MIT
