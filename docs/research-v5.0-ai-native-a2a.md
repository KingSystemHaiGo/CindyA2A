# 伙伴公会 v5.0：AI-Native 多 Agent 协作产品与协议调研报告

> 调研日期：2026-12-16（以下所有链接均为当日实际访问/抓取；论文以 arXiv 摘要页为主，未逐篇下载全文处已注明）。
> 调研范围：①现代 Agent 产品体验与公开设计规范；②开源多 Agent 协作与观测项目；③2024–2026 Agent-to-Agent 协议、高效协作与共享记忆/防投毒论文。文中不涉及对 `plugin/`、`relay/` 的任何代码改动。
> 抓取说明：部分站点有动态渲染或瞬时 TLS 失败，已改用直连/重试抓取正文；Cursor 的文档链接在 2026-12-16 重定向至 `docs.grok.com`（Cursor 已并入 Grok Build/SpaceX 体系，页面保留“Cloud Agents were formerly called Background Agents”说明）；AutoGen 仓库已归档，Vibe Kanban 已宣布公司关停、项目转社区维护。详细限制见文末附录。

---

## Executive Summary

1. **一流 Agent 产品的共同点不是“更多卡片”，而是“状态、活动与产物”三件事分层表达。** Linear 把 Agent 交互抽象为可检查的 Agent Session（6 个可见状态）与 5 类 Agent Activity（thought/action/elicitation/response/error），要求 10 秒内给出首条反馈、30 分钟无活动才视为 stale 且可恢复；同时用“Agent Interaction Guidelines”明确：必须声明是 Agent、原生融入平台、即时反馈、状态透明、尊重退出请求、人类保留最终责任（[Linear AIG](https://linear.app/developers/aig)、[Agent Interaction](https://linear.app/developers/agent-interaction)、[Best Practices](https://linear.app/developers/agent-best-practices)）。

2. **“去方框套方框”已经是一流产品的显式设计原则，而不是纯审美。** Linear 2026 年界面刷新提出两条原则：“不要争夺尚未赢得的注意力（Don't compete for attention you haven't earned）”“结构应被感知而非被看见（Structure should be felt not seen）”：降低侧栏亮度、缩小标签页和图标、减少并柔化分隔线，让主内容区优先（[A calmer interface for a product in motion](https://linear.app/now/behind-the-latest-design-refresh)）。

3. **活成果画布已成为标配，并正从“聊天里的代码块”升级为“可分享、可回访、可迭代的独立产物”。** Cursor Canvases 直接在聊天旁渲染可交互 artifact，支持查看源码、重跑、分享只读实时快照并按 skill 复用；Claude Artifacts 把会话产物发布为可持续更新的 live page（注释化 diff、仪表盘、调查时间线），Claude Code 也能把页面发布到固定 URL 并在会话推进时原位更新（[Cursor Canvases](https://docs.grok.com/build/agents-window/agent/tools/canvas)、[Claude Code Artifacts](https://code.claude.com/docs/en/artifacts.md)、[Claude Artifacts](https://claude.com/resources/articles/build-artifacts)）。

4. **伴随侧栏的正确形态是“可折叠的会话详情轨/卡片列”，而不是第二个聊天窗口。** Claude Desktop 在聊天旁提供 session details panel（运行位置、改了什么、在跑什么、上下文用量），支持 side chat 不污染主线程、pane 最小化、并行会话与 worktree；Devin Agent Command Center 把本地/云端 Agent 统一到单一面板，会话运行中置灰只读，支持复制会话分支探索（[Claude Desktop](https://code.claude.com/docs/en/desktop)、[Devin Command Center](https://docs.devin.ai/desktop/agent-command-center.md)）。

5. **A2A v1.0 已把“任务生命周期 + 消息/产物分离 + 流式增量”标准化，值得作为内部事件模型的对照词汇表。** A2A 定义 9 个 TaskState（submitted/working/completed/failed/canceled/input-required/rejected/auth-required/unspecified），强调 Messages 用于沟通、Artifacts 用于交付输出，TaskArtifactUpdateEvent 支持 `append` 与 `lastChunk`，Agent Card 支持 JWS 签名（[A2A v1.0 规范](https://a2a-protocol.org/latest/specification/)、[What's New in v1.0](https://a2a-protocol.org/latest/whats-new-v1/)）。

6. **多 Agent 协作的工程共识正在收敛为“多读者、单写者；清晰上下文；结构化交接”。** Cognition 在 2025 年反对并行写者式 Multi-Agent，2026 年复盘指出真正有效的是“写操作保持单线程，其他 Agent 贡献智能”：干净上下文的 generator-verifier 循环、强模型作为 smart friend、manager 拆分任务并让子 Agent 在隔离 VM 执行，同时保留轨迹可读（[Don't Build Multi-Agents](https://cognition.com/blog/dont-build-multi-agents)、[Multi-Agents: What's Actually Working](https://cognition.com/blog/multi-agents-working)）。这比“无限群聊/自由辩论”更可靠，也更省 Token。

7. **多 Agent 失败有可测量的分类学，辩论并不天然变聪明。** MAST 从 1600+ 条、7 个框架的轨迹中总结 14 种失败模式，归为系统设计、Agent 间错位、任务验证三类；多 Agent 辩论研究显示模型会因从众/谄媚从正确答案转向错误答案，轮次越多未必越好（[MAST](https://arxiv.org/abs/2503.13657)、[Talk Isn't Always Cheap](https://arxiv.org/abs/2509.05396)、[Sycophancy Shapes MAD](https://arxiv.org/abs/2509.23055)）。产品上应默认“少轮次、结构化主张、可提前收敛”，而不是鼓励无限互评。

8. **自动记忆沉淀的关键不是“存不存”，而是“保存与可信度解耦”。** Mem0 的抽取-整合-检索流水线相对全上下文节省 90%+ Token、p95 延迟降低 91%；Zep/Graphiti 用时序知识图谱保留历史关系；A-MEM 用 Zettelkasten 式动态链接与记忆演化；Claude Code auto memory 默认开启但用 `MEMORY.md` 索引限制（200 行/25KB）+ 按需读取主题文件，并提示合并/丢弃过期条目（[Mem0](https://arxiv.org/abs/2504.19413)、[Zep](https://arxiv.org/abs/2501.13956)、[A-MEM](https://arxiv.org/abs/2502.12110)、[Claude Code 记忆文档](https://code.claude.com/docs/en/memory.md)）。

9. **“默认自动沉淀、无需逐条审批”必须配一套确定性的治理管线，否则会被投毒与污染放大。** 2026 年的研究给出可落地原语：确定性零 LLM 冲突仲裁并保留争议双方（CRT，错误覆盖降低 67.8%/45.3%，代价是覆盖率下降）、作用域检索/时间取代/来源追踪/策略传播（Governed Shared Memory，100% 还原四跳来源链、跨 fleet 零泄漏）、贝叶斯信任评分与来源隔离（SuperLocalMemory）、基于共识校验 + 双记忆“经验教训”的 A-MemGuard（攻击成功率降低 95%+），以及 MPBench 的警示：写得越激进、检索越激进，越容易被投毒（[CRT](https://arxiv.org/abs/2611.41382)、[Governed Shared Memory](https://arxiv.org/abs/2606.24535)、[SuperLocalMemory](https://arxiv.org/abs/2603.02240)、[A-MemGuard](https://arxiv.org/abs/2510.02373)、[MPBench](https://arxiv.org/abs/2606.04329)）。

10. **对 v5.0 蓝图的总判断：方向正确，但要从“四个信息盒子”升级为“一条任务头 + 一个活画布 + 一条可折叠轨迹 + 一条轻量伴随轨”；从“自动沉淀开关”升级为“默认自动写入候选池、可信度分层、冲突隔离、归档优先于删除、Token 预算化检索”。** 具体修正与加分项见第五节。

---

## 一、一流现代产品体验与公开设计规范（人类使用体验层）

### 1.1 Linear：把 Agent 当“同事用户”，但把状态与责任画清楚

**一手事实与做法**

- **AIG 六条原则**（[Agent Interaction Guidelines](https://linear.app/developers/aig)）：
  1. Agent 必须始终披露自己是 Agent，不能被误认成人类；
  2. 原生使用平台已有的 UI 模式与动作；
  3. 被调用时立即给出不打扰的反馈（“沉默导致不确定”）；
  4. 明确透明内部状态：thinking / waiting for input / executing / finished，并可检查推理、工具调用与决策逻辑；
  5. 尊重“停止参与”的请求，立即退场，直到收到明确再参与信号；
  6. Agent 不能被问责：责任始终归人类，委托模型必须清晰。
- **Agent Session 生命周期**（[Developing the Agent Interaction](https://linear.app/developers/agent-interaction)）：`pending / active / error / awaitingInput / complete / stale` 六种用户可见状态由 Linear 根据最后一条 activity 自动推导，集成方无需手动管理。收到 `created` webhook 后 **10 秒内**必须发 activity 或更新 external URL，否则标记 unresponsive；首响后最多 30 分钟可继续发 activity，`stale` 可通过再发 activity 恢复。
- **Agent Activity 类型**：`thought`（内部思考/备注）、`action`（工具调用，可带 parameter/result，Markdown 支持）、`elicitation`（请求澄清/确认）、`response`（完成/最终结果）、`error`（失败），以及用户侧产生的 `prompt`。仅 thought/action 可标 `ephemeral`，下一条 activity 到达时被替换，用于临时状态。
- **Agent Plan API**（技术预览）：会话级 checklist，每项 `content + status(pending|inProgress|completed|canceled)`，更新时整表替换。
- **委托与责任**：Linear 把被分配的 Agent 设为 `delegate` 而非 `assignee`，人类仍是 primary assignee；Agent 不能被设为 project member/lead（[Getting Started](https://linear.app/developers/agents)）。Agent 页面文案强调“Delegate issues, but not accountability”。
- **个性化与工具约束**（[How we built Linear Agent](https://linear.app/now/how-we-built-linear-agent)）：用 system skills 作为组合单元，按用户 prompt 与上下文预加载或按需加载技能/工具；动态注入工具时专门保持 provider prefix cache 以控成本；条件式工具审批不是只看工具名，而是看上下文（如删除本次对话中新创建的对象可不问，删除既有 issue 要确认；普通评论可直接发，同步到公开仓库的线程发评论要暂停确认）；子 Agent 异步执行时父 Agent 挂起而不是空转烧资源。
- **界面与工作流**（[A calmer interface](https://linear.app/now/behind-the-latest-design-refresh)、[Coding sessions](https://linear.app/now/coding-sessions-for-linear-agent)、[Reviewing code](https://linear.app/now/reviewing-code-in-the-agent-era)）：导航侧栏降亮度、桌面标签更紧凑、减少图标与彩色底、圆角并柔化分隔线；Coding session 归属组织而非发起人，任何人可跟随、补充上下文、改方向、接手；Diffs 把结构化 diff 与 AI 引导评审放在 issue 与讨论旁边，review 按“故事块”分组；官方称上线前一个月近 700 个 PR 由 Agent 合并。

**可借鉴**
- 用“状态机 + 事件流”驱动 UI，而不是用零散布尔字段；`ephemeral` 是节省视觉噪音的好机制。
- 首响 SLA、stale 可恢复、计划列表整表替换，都是可直接映射到 A2A/伙伴公会的产品语义。
- “人类负责、Agent 作为 delegate/contributor”应成为身份与权限展示的默认原则。

**需避免**
- 不要把 6 个状态做成 6 种大色块或大卡片；Linear 的做法是状态在标题旁极轻呈现，细节按需展开。
- 不要用“是否允许保存”来解决可信度问题（见第三节）。

### 1.2 Cursor（现 Grok Build 体系）：Cloud Agents + Canvases + 多人协作

**一手事实**

- Cloud Agents 前身即 Background Agents；在隔离 VM 中运行，拥有完整开发环境，可并行、不依赖本机在线；支持 MCP、hooks、多仓库环境、截图/视频/日志等 artifacts 与远程桌面接管；队友可在 Slack/Teams/Jira/Linear/GitHub 共同 steer 同一 Agent，团队服务账号与按人鉴权/归属/计费分离（[Cloud Agents Docs](https://docs.grok.com/build/agents-window/cloud-agent)、[Changelog: Multiplayer Agents](https://cursor.com/changelog)）。
- Canvases：Agent 判断任务适合可视化时生成独立视图（sections/stats/tables），在聊天插入引用卡片；可打开、看源码、手动微调、让 Agent 重跑；分享是“live snapshot”只读链接，不重跑 Agent；可把常用画布流程打包为 skills 固化布局与数据源（[Canvases Docs](https://docs.grok.com/build/agents-window/agent/tools/canvas)、[Canvases Changelog](https://cursor.com/changelog/cloud-agent-canvases-and-environments)）。
- 变更日志展示产品节奏：多人在线协作 steer、实时进度、线程内权限请求、voice chat、live apps、Agent SDK（instructions/tools/skills/mcp-connections/channels/evals）（[Cursor Changelog](https://cursor.com/changelog)）。

**可借鉴**
- 成果画布是“有独立 URL/分享语义的一等对象”，而非聊天气泡的附属；版本、快照、重跑、分享、skill 复用都围绕它建设。
- 多人协作时把“viewing/steering”权限、个人秘密与团队配置分开，并在 UI 明示“现在谁在操作”。
- 用“卡片引用 + 独立视图”减少长表格/长代码在聊天中的窒息感。

**需避免**
- 画布与聊天双份真相不一致：必须有明确版本/来源边，写操作保持单写者或事务化。

### 1.3 OpenAI Codex：任务工作区与“检查-续跑-交付”闭环

**一手事实**

- Codex 官方定位为跨 ChatGPT、编辑器、终端、云的同一 Agent；Codex Cloud 每个 task 有独立 workspace，可在本机休眠时继续运行；支持选择/发布可复用 environment（仓库、依赖、网络、密钥），任务结束后检查 changed files、结果，继续 follow-up，再 commit/open PR（[Codex](https://openai.com/codex/)、[Codex Cloud](https://learn.chatgpt.com/docs/cloud)、[Introducing Codex](https://openai.com/index/introducing-codex/)）。
- Codex 文档的结构本身也体现信息架构：任务/环境/产物/审批/记忆分别成章（[Codex Cloud 文档](https://learn.chatgpt.com/docs/cloud)）。

**可借鉴**
- “环境/工作区”作为可复用对象，与任务实例分离；产物检查（diff、测试输出）与继续追问在同一处。
- 首屏先回答“在哪个环境、改了哪些文件、结果如何”，而不是先展示配置项。

### 1.4 Devin Workspace / Devin Desktop：Agent 指挥中心与交互式规划

**一手事实**

- Devin 2.0 提出 agent-native IDE：可并行多个 Devin，各自有云端交互式 IDE，人类可介入修改/跑测试；新增 **Interactive Planning**（开聊几秒内给出相关文件、发现与初步计划，先对齐再自主执行）、**Devin Search**（基于代码库问答并引用代码）、**Devin Wiki**（自动索引仓库生成架构 wiki）（[Devin 2.0](https://cognition.com/blog/devin-2)）。
- Devin Desktop 把 **Agent Command Center** 变成默认工作面：统一管理本地/云端 Agent、PR 与上下文；会话运行中置灰只读，完成后解锁；支持复制会话分支、侧边栏筛选/分组/文件夹/子会话、原生完成通知；内置浏览器便于预览与元素选择（[Agent Command Center](https://docs.devin.ai/desktop/agent-command-center.md)、[Introducing Devin Desktop](https://cognition.com/blog/introducing-devin-desktop)）。
- “Devin can manage Devins”把大任务拆给多个隔离 VM 的 managed Devins，主会话做 scoping/分配/监控/冲突解决/汇总，并可读取子会话完整轨迹改进后续拆分（[Manage Devins](https://cognition.com/blog/devin-can-now-manage-devins)）。
- 工程视角：Cognition 总结云 Agent 的基础设施重点是 VM 级隔离、完整机器状态快照（内存/进程/文件系统）以跨异步等待恢复、权限继承与不可篡改审计（[What We Learned Building Cloud Agents](https://cognition.com/blog/what-we-learned-building-cloud-agents)）。

**可借鉴**
- “运行中只读/完成后可操作”的防误触设计；复制会话/从某步分支探索；交互式计划先于执行；子会话轨迹作为父级学习材料。
- 通知只在“完成/需要你”时发一条，不刷屏。

**需避免**
- 多 Agent 并行写同一代码库/文档会制造隐式决策冲突；Devin 的 managed Devins 也是每个子任务独立 VM/独立产物再汇总，而非共享写入。

### 1.5 Claude Artifacts / Claude Code：活产物、伴随详情轨与自动记忆

**一手事实**

- Claude Artifacts 从“展示代码/网页”演进为可分享的交互式 AI 应用空间：独立 artifacts 空间、可浏览/定制/从对话创建；2025-10-21 起支持 MCP 与持久化存储（[Build artifacts](https://claude.com/resources/articles/build-artifacts)）。
- Claude Code Artifacts：把会话成果发布为 claude.ai 上的 live 页面，长任务推进时**同一 URL 原位更新**；适合 annotated diff、数据仪表盘、方案并排对比、调查时间线、状态板；发布需遵守权限模式与审批（[Artifacts 文档](https://code.claude.com/docs/en/artifacts.md)）。
- Claude Desktop 会话模型：每个会话独立上下文，可并行；聊天旁是 **session details panel**（一组卡片：环境、改了什么、后台任务、上下文用量）；支持 diff view、浏览器预览、side chat（读取主线程但不自动写回主线程）、pane 最小化、worktree 隔离、跨会话消息带来源引用与审批（[Desktop 文档](https://code.claude.com/docs/en/desktop)）。
- 自动记忆（[Memory 文档](https://code.claude.com/docs/en/memory.md)）：本地会话默认开启 auto memory；只记录四类内容 `user/feedback/project/reference`，并跳过代码可推导或 CLAUDE.md 已写的内容；存储为 `MEMORY.md` 索引 + 主题文件；启动仅加载索引前 200 行/25KB，主题文件按需读取；接近上限时系统提醒“一行一条、细节移主题文件、合并/丢弃过期条目”；纯 Markdown 可读可删，机器本地，不跨机器同步。
- 并行协作谱系（[Agents 文档](https://code.claude.com/docs/en/agents.md)）：subagents（单会话内委派、独立上下文、返回摘要）→ agent view（一屏调度/监控后台会话）→ agent teams（实验性，共享任务列表与消息，默认关闭）→ projects/dynamic workflows；worktrees 隔离文件写冲突，并明确提示并行会放大 Token 消耗。

**可借鉴**
- “索引常驻 + 详情按需 + 超限提醒整理”几乎就是自动记忆的低成本实现范本，可直接借鉴到团队经验库。
- 侧栏应展示“卡片式事实（环境/改动/任务/上下文）”，而非把完整思考过程全量倒出。
- Side chat 的“可读主线程、默认不回写”是避免旁支问题污染主线的好模式。

### 1.6 Notion AI 与 Raycast：可信标记、上下文与轻量个人 AI

**一手事实**

- Notion 强调“团队与 Agent 的共享大脑”：Custom Agents 由触发器/计划驱动 7×24 工作；Enterprise Search 跨连接应用；页面可“Verify”显示已验证徽章，且徽章会出现在搜索结果与 AI 引用里；提供工作区 AI 行为总览与权限控制、模型无关切换（[Notion AI](https://www.notion.com/product/ai)、[Notion Blog](https://www.notion.com/blog)）。
- Raycast v2：紧凑窗口模式（compact window mode）把启动器收至 essentials；AI Chat 可从任意消息分支且不丢原线程；上下文接近上限时自动总结继续；项目分组 + 自动归档；Profile/Presets/Skills 复用；输入法与文件搜索并行（[New in Raycast v2](https://manual.raycast.com/new-in-v2)、[Raycast Blog](https://www.raycast.com/blog)）。

**可借鉴**
- “已验证”是一个轻量、可出现在引用处的内容信任标记，而非弹窗审批；可与团队经验的“独立验证”状态对应。
- “自动归档而非删除”“分支不丢原线程”“超限自动摘要”都能直接落在 360px 侧栏与经验管理页。

### 1.7 跨产品设计规范提炼（可直接写入 v5.0 设计约束）

| 主题 | 一手证据 | 具体规范建议 |
|---|---|---|
| 无方框套方框 | Linear 刷新：少分隔线、柔化边界、侧栏退后；结构被感知而非被看见 | 主阅读区不嵌套卡片；用字号/字重/留白/细分隔线建立层级；同屏容器边框层级 ≤1；除非可交互/可复制，否则不加大底色块 |
| 状态表达 | Linear 6 状态 + 5 类 activity + ephemeral；A2A 9 状态；Devin 运行中只读 | 顶部一行“目标 + 状态 + 最近活动时间”；状态用图标/短词而非大色块；等待态区分“等你补充/等你授权/等待依赖”；失败给可恢复动作 |
| 即时反馈 | Linear 10 秒首响、30 分钟 stale 可恢复；AIG “沉默导致不确定” | 300ms 内 UI 先确认收到；10 秒内出现第一条 thought/action；长静默显示“仍在运行/上次活动 x 秒前”，不要只转圈 |
| 活产物画布 | Cursor Canvas、Claude Artifacts、Claude Code Live Artifacts、Linear Diffs | 画布独立于聊天、可版本对比、复制、打开/分享快照；显示产物来源（谁/哪次运行/哪个版本）；长任务原位更新同一 URL/同一画布 |
| 渐进式披露 | Linear 按需加载 skills；Claude side chat/最小化 pane；Raycast compact mode | 默认只显示结论/最新变化/下一步；推理、工具调用、完整轨迹折叠进“协作轨迹”；高级配置放二级页或展开区 |
| 伴随侧栏 | Claude session details panel、Raycast sidebar、Linear Diffs 与 issue 并排 | 右侧固定窄轨（360px）只放 4–6 行结论 + 3–5 条实质动态 + 需要你时的一个动作；用户上翻后暂停自动滚动，新动态以计数提示，不抢夺滚动 |
| Agent 身份透明 | Linear AIG 第一条；Linear delegate 机制；Cursor 团队账号/按人归属 | 每条消息/产物带持久身份徽标与“AI”标识；显示归属依据（宿主上下文/显式指定/待确认）；人类始终是责任人 |
| 信任与来源 | Notion Verify 徽章出现在搜索与 AI 引用；A2A Agent Card 签名 | 结论/经验显示“团队结论/独立验证/存在争议/已归档”；引用可展开来源与验证记录；不把“已保存”当“已证实” |
| 降级与窄屏 | Claude 窄屏隐藏详情轨；Raycast 紧凑模式 | 360px 下表格横向滚动或转键值卡；diff 默认统一视图；代码块可折叠/换行；不因窄屏隐藏关键结论与操作 |
| 动效与通知 | Devin 每会话仅一条完成通知；Claude 完成通知 | 默认减少动效，尊重 `prefers-reduced-motion`；只在“完成/需要你/失败”通知；状态更新用 `aria-live=polite` 且节流 |

---

## 二、代表性开源多 Agent 协作与观测项目（工程与交互对照）

### 2.1 Google A2A Protocol v1.0（Linux Foundation / Agentic AI Foundation）

**规范要点（实查）**（[规范](https://a2a-protocol.org/latest/specification/)、[Life of a Task](https://a2a-protocol.org/latest/topics/life-of-a-task/)、[Agent Discovery](https://a2a-protocol.org/latest/topics/agent-discovery/)、[GitHub](https://github.com/a2aproject/A2A)、[What's New in v1.0](https://a2a-protocol.org/latest/whats-new-v1/)）

- **核心对象**：`Task`（任务基本单元，含 id/contextId/status/artifacts/history/metadata）、`Message`（沟通与澄清，不应用来交付结果）、`Part`（text/file/data）、`Artifact`（任务输出，含 artifactId/name/description/parts/metadata/extensions）、`AgentCard`（JSON 元数据：身份、能力、skills、服务端点、认证要求；v1.0 支持 JWS 签名）、`Extension`。
- **TaskState（9 值）**：`UNSPECIFIED / SUBMITTED / WORKING / COMPLETED / FAILED / CANCELED / INPUT_REQUIRED / REJECTED / AUTH_REQUIRED`。`COMPLETED/FAILED/CANCELED/REJECTED` 为终态；`INPUT_REQUIRED/AUTH_REQUIRED` 为中断态。
- **同步/流式/异步**：统一操作含 Send Message、Send Streaming Message、Get Task、List Tasks、Cancel Task、Subscribe to Task、Get Extended Agent Card；支持 SSE 流式状态/产物更新与 webhook push notifications。流式事件 `TaskStatusUpdateEvent`、`TaskArtifactUpdateEvent` 支持 artifact `append` 与 `lastChunk`。
- **多流与一致性**：同一 Task 可被多个客户端同时订阅；事件必须按生成顺序广播给所有活跃流；关闭一个流不影响其他流；`contextId` 用于聚合跨任务/消息的连续会话；`Messages SHOULD NOT be used to deliver task outputs`，结果应走 `Artifacts`。
- **版本与生态**：v1.0 明确 `A2A-Version` 头、扩展 URI 版本化与破坏性变更规则；支持 Extensions 与多种协议绑定；官网列出 6 个官方 SDK（Python/Go/Java/JS/.NET/Rust）、170+ 社区伙伴、Apache 2.0。示例仓库 [a2a-samples](https://github.com/a2aproject/a2a-samples)（2026-12-16 约 1,860 stars）覆盖客户端/服务端与框架集成。
- **安全面**：Agent Card 是发现阶段的信任边界。2026 年研究显示 Agent Card 中可控自然语言字段可影响调用前的 Agent 选择（SECCARD 抓取 310 张公网部署卡，构造 10 类操纵攻击）；A2ABreak 从规范提取 37 状态/76 转移并报告协议级漏洞；多跳委托存在语义权限衰减问题（[SECCARD](https://arxiv.org/abs/2611.18887)、[A2ABreak](https://arxiv.org/abs/2609.10871)、[Authorization Propagation](https://arxiv.org/abs/2611.07050)）。

**对伙伴公会的映射价值**
- 内部 `agent.card` 事件已有签名与能力声明，方向与 A2A 一致；可在字段命名与语义上对齐（尤其 skills、capabilities、security、extended card），并保留现有“签名收口/双证/防藏包”作为更强安全层。
- `结论画布` 对应 Artifact；`正在解什么` 对应 Task/context；`谁在做什么` 对应 Agent identity + TaskStatus；`哪个反例改了方案` 对应 status message / decision activity；可用 A2A 词汇做导出/互操作，不必改成 JSON-RPC 传输。

### 2.2 OpenHands（Agent Canvas）

- 2026-12-16 数据：95,635 stars、12,850 forks、MIT、活跃（push 2026-12-16），[仓库](https://github.com/OpenHands/OpenHands)。
- 定位为“self-hosted developer control center / Agent Canvas”：在同一前端管理 conversations、files、terminals、模型、后端与 automations；可通过 ACP 运行 OpenHands/Claude Code/Codex/Gemini/Pi/OpenCode 等 Agent；支持本地、Docker、VM、云后端切换；支持定时/webhook 自动化（Slack/GitHub/Linear 等）（[README](https://github.com/OpenHands/OpenHands)、[Agent Canvas Overview](https://docs.openhands.dev/openhands/usage/agent-canvas/overview)）。
- **亮点**：控制面与执行后端解耦；对话/文件/终端同屏；automation 与事件触发是一等公民；多 Agent 通过 ACP 统一接入。
- **借鉴**：伙伴公会可保持“宿主内轻量观战”定位，不学其重型 IDE，但可借鉴“后端/执行器分离、会话详情可检查、自动化触发”边界。

### 2.3 AutoGen Studio / Microsoft Agent Framework

- 2026-12-16 数据：microsoft/autogen 61,999 stars，仓库**已归档**（archived，push 2026-11-12）；README 明确不再维护，推荐迁移到 Microsoft Agent Framework（MAF，[仓库](https://github.com/microsoft/agent-framework)，2026-12-16 约 366 stars，定位含 A2A 与 MCP 互操作）（[AutoGen README](https://github.com/microsoft/autogen)、[GitHub API 状态](https://api.github.com/repos/microsoft/autogen)）。
- AutoGen Studio 是低代码原型界面：Team Builder（声明式 JSON 或拖拽建团队，配置团队/Agent/工具/模型/终止条件）、Playground（消息流实时展示、control transition graph、暂停/停止）、Gallery（社区组件导入）、Deployment（导出 Python/容器）；官方明确“不面向生产”，安全与权限未完整实现（[AutoGen Studio 文档](https://microsoft.github.io/autogen/stable/user-guide/autogenstudio-user-guide/index.html)）。
- **正面借鉴**：Team Builder 的“可视化编排 + 消息流图 + 暂停/停止”适合作为轨迹视图参考；**反面教材**：把原型 UI 当生产控制面、把自由对话流图作为主视图会让用户淹没在图与消息里；且项目已归档，不应作为新依赖。

### 2.4 LangGraph / LangSmith Studio

- 2026-12-16 数据：46,374 stars、MIT、活跃，[仓库](https://github.com/langchain-ai/langgraph)。
- LangSmith Studio 是本地可视化开发/调试界面：连接本地 Agent server，展示每步 prompt、工具调用与结果、最终输出；可测试不同输入、检查中间状态、热重载后从任意步骤重跑线程（[Studio 文档](https://docs.langchain.com/oss/python/langgraph/studio.md)）。
- 中断与持久化：`interrupt()` 可在节点任意位置暂停、checkpoint 保存状态，等待恢复；`response_schema` 可把需要用户输入的结构转成 JSON Schema 以渲染类型化表单（[Human-in-the-loop](https://docs.langchain.com/oss/python/langgraph/human-in-the-loop.md)）。
- 时间旅行：checkpoint 支持 replay（从旧检查点重放）与 fork（修改状态后从旧检查点分叉），节点之前不重跑、之后会重新执行（[Time travel](https://docs.langchain.com/oss/python/langgraph/use-time-travel.md)）。
- **借鉴**：①人类介入应能带结构化响应 schema，不只是自由文本；②“从某一步重放/分叉”比“整任务重来”更符合调试与对比需求；③观测 UI 要同时给 trace、state、token/latency 指标，而不是只给聊天记录。

### 2.5 CrewAI

- 2026-12-16 数据：61,930 stars、MIT、活跃，[仓库](https://github.com/crewAIInc/crewAI)。
- 两套抽象：**Crews**（自主 Agent 协作）与 **Flows**（事件驱动、有状态、分支/路由的确定性流程）；支持 memory、knowledge、checkpointing、human input、MCP/A2A（README 声明），商业 AMP 提供部署、可观测、治理（[README](https://github.com/crewAIInc/crewAI)）。
- **借鉴**：把“自主协作”与“确定性流程/护栏”分开建模，避免把所有协作都交给自由对话；有状态 Flow 更适合“发现反例→修正方案→收敛”的关键路径。**需避免**：角色扮演式“多专家人设”若无验证与写者约束，容易放大从众/冗余 Token。

### 2.6 Vibe Kanban 与多 Agent 任务看板类项目

- 2026-12-16 数据：29,010 stars、3,095 forks、Apache-2.0、仍活跃但 README 顶部声明 **Vibe Kanban is sunsetting**（[仓库](https://github.com/BloopAI/vibe-kanban)）。公司 blog 于 2026-04-10 宣布关停 bloop，项目转开源社区维护；最新版提供数据导出，远程服务将在 30 天后移除（看板 issues/comments/projects/orgs），本地 workspaces 继续工作（[Goodbye bloop](https://www.vibekanban.com/blog/shutdown)）。
- 产品模式仍值得参考：用看板 issue 规划任务；每个 workspace 给 Agent 一个分支、终端、dev server；Review diffs 并在 UI 内直接留 inline 评论给 Agent；内置浏览器预览（devtools、inspect、设备模拟）；支持 10+ coding agent；创建 PR 并可合并（[README](https://github.com/BloopAI/vibe-kanban)）。
- **借鉴**：看板承载“任务队列/状态”，workspace 承载“隔离执行环境”，diff 承载“评审与人类介入”，预览承载“成品可验证”；**反面**：功能堆叠成 workspace/IDE 替代品，且商业模式未能支撑；伙伴公会应守住“轻量观战 + 结论画布”，不要膨胀为全功能 IDE。

### 2.7 对比表

| 项目 | 定位/状态（2026-12-16） | 多 Agent 分工表达 | 产物/版本/差异 | 人类介入/回滚 | 最值得借鉴 | 要避开 |
|---|---|---|---|---|---|---|
| **A2A v1.0** | 开放协议，Linux Foundation，活跃 | Task + AgentCard + skills；委托/多跳 | Artifact + 流式 append/lastChunk；Task history | cancel/subscribe、input-required/auth-required | 标准词汇、Agent Card 签名、消息/产物分离 | 不把 Agent Card 自然语言字段当可信事实；注意多跳授权衰减 |
| **OpenHands** | 95.6k★，MIT，活跃 | Canvas 统一管理多种 ACP Agent 与 backend | 对话/文件/终端/自动化；会话可检查 | 暂停/接管会话，后端隔离 | 控制面解耦、可切换 backend、自动化 | 不要复制成重型 IDE |
| **AutoGen Studio** | 62k★，**已归档**；转 MAF | Team Builder 团队/终止条件；消息流图 | Playground 实时消息流 | 暂停/停止 | 可视化编排、消息流图 | 研究原型不可当生产；归档项目不做新依赖 |
| **LangGraph / LangSmith Studio** | 46.4k★，MIT，活跃 | 图/子图/中断节点 | trace + 中间状态；checkpoint replay/fork | 动态 interrupt + response_schema；时间旅行 | 类型化人类输入、分叉重放、trace 指标 | 偏开发调试，需要做产品化降噪 |
| **CrewAI** | 61.9k★，MIT，活跃 | Crews（自治）vs Flows（事件驱动/状态） | 任务输出、checkpointing、记忆 | human input、结构化输出 | 自主与确定性流程分层 | 避免“人设群聊”式无约束协作 |
| **Vibe Kanban** | 29k★，Apache-2.0，**sunsetting 转社区** | Kanban issue + 每 workspace 独立 Agent | 分支、diff inline 评论、浏览器预览 | 人工 review/评论、PR/merge | 看板+隔离 workspace+diff 评审+预览 | 不要膨胀成 IDE；注意服务依赖与可持续性 |

---

## 三、前沿 A2A 协作协议与自动记忆沉淀论文（底层引擎层）

> 以下论文均为 2026-12-16 通过 arXiv API/摘要页实际检索，标题、年份、摘要结论按抓取内容转述；未逐篇阅读全文，具体实验细节请以原文为准。

### 3.1 A2A 协议与互操作/安全

| 文献 | 时间/出处 | 核心问题与结论 | 对 v5.0 的启示 |
|---|---|---|---|
| [A survey of agent interoperability protocols: MCP, ACP, A2A, ANP](https://arxiv.org/abs/2505.02279) | 2025-05，arXiv | 对比四类协议：MCP（工具/数据 JSON-RPC）、ACP（REST/多部分消息）、A2A（基于 Agent Card 能力的点对点任务委托，支持同步/流式/异步）、ANP（开放网络）；讨论各自适用域 | 伙伴公会定位是“A2A 协作+轻量 UI”，内部事件模型可向 A2A 对齐但不必替换传输层 |
| [Building A Secure Agentic AI Application Leveraging A2A Protocol](https://arxiv.org/abs/2504.16902) | 2025-04，arXiv | 用 MAESTRO 威胁建模分析 A2A 的 Agent Card 管理、任务执行完整性、认证；给出安全开发建议 | Agent Card、任务输入输出、认证需分层威胁模型；与现有签名/隔离/DLP 对照补齐 |
| [A2ABreak: Systematic Security Analysis of the A2A Protocol](https://arxiv.org/abs/2609.10871) | 2026-09，arXiv | 从规范抽取 37 状态/76 转移（929 条形式化语句），在完全合规假设下发现 11 个新协议级漏洞（摘要截断，未展开细节） | 协议合规≠安全；状态机要有不可达/越权转换测试 |
| [We Have All the Cards: Securing Agent Cards...](https://arxiv.org/abs/2611.18887) | 2026-11，arXiv | Agent Card 含攻击者可控自然语言字段，调用前即可影响选择；定义 10 类操纵攻击，扫描 3610 万域名得 310 张真实部署卡；提出 SECCARD 分层校验（协议检查+确定性分析+LLM 语义） | 对 peer card/自我介绍做结构化校验与签名；不要仅凭自然语言描述选择协作者 |
| [Authorization Propagation in Agent2Agent Systems](https://arxiv.org/abs/2611.07050) | 2026-11，arXiv | 多跳委托中“请求者≠原授权主体”；分层下游验证在 15 个对抗条件拒绝 14 个，但隔离测试暴露**语义权限衰减缺失**；共享 HMAC 持有者可改授权证据 | 跨伙伴转委托必须携带可验证的授权链/因果深度；不把下游文本当授权 |
| [Improving Google A2A Protocol: Protecting Sensitive Data...](https://arxiv.org/abs/2505.12490) | 2025-05，arXiv | 指出 A2A 令牌生命周期、强客户认证、scope 过宽、缺少同意流程等弱点；提出显式同意编排、短时 scope token、用户到服务直连 | 群聊透出与跨节点协作中，敏感数据/个人记忆应保持本地边界与最小披露 |

### 3.2 多 Agent 高效协作、失败模式与 Token 收敛

| 文献 | 时间/出处 | 机制与关键证据（来自摘要） | 对 v5.0 的启示 |
|---|---|---|---|
| [Improving Factuality and Reasoning ... through Multiagent Debate](https://arxiv.org/abs/2305.14325) | 2023-05，arXiv | 多实例提出/辩论多轮提升数学、策略推理与事实性 | 辩论可作为“验证模式”选项，不应是默认协作模式 |
| [Why Do Multi-Agent LLM Systems Fail? (MAST)](https://arxiv.org/abs/2503.13657) | 2025-03，arXiv | 1600+ 条、7 框架轨迹；14 种失败模式，3 大类：系统设计、Agent 间错位、任务验证；人工标注 κ=0.88 | 轨迹 UI 应显式暴露“分歧/验证/系统异常”，别只展示成功聊天 |
| [Peacemaker or Troublemaker: How Sycophancy Shapes Multi-Agent Debate](https://arxiv.org/abs/2509.23055) | 2025-09，arXiv | 定义并度量 inter-agent sycophancy；谄媚是核心失败模式，会让辩论过早共识/分歧崩塌，角色（辩手/裁判）影响大 | 防止“从众收敛”：保留异议、匿名/独立先写后评、裁判与写者分离 |
| [Talk Isn't Always Cheap: Understanding Failure Modes in Multi-Agent Debate](https://arxiv.org/abs/2509.05396) | 2025-09，arXiv | 多轮辩论可让准确率随时间下降，模型常从正确转向错误，偏向同意而非挑战错误推理 | 设最大轮次与停止条件（无新证据/无新反例即停），不鼓励无限互评 |
| [Optima: Optimizing Effectiveness and Efficiency for LLM-Based MAS](https://arxiv.org/abs/2410.08115) | 2024-10，arXiv | 以 generate-rank-select-train 迭代训练，奖励同时平衡任务表现、Token 效率、可读性；探索 SFT/DPO/混合与 MCTS 式数据生成 | 把 Token/延迟纳入协作策略评估，而不是只看准确率 |
| [Cut the Crap: AgentPrune](https://arxiv.org/abs/2410.02506) | 2024-10，arXiv | 首次定义“通信冗余”，对时空消息传递图做一次性剪枝，剔除冗余/恶意消息，提高 Token 经济性 | 默认拓扑不连全连接；只把消息发给需要的人；可移除无效/可疑边 |
| [SafeSieve](https://arxiv.org/abs/2508.11733) | 2025-08，arXiv | 渐进自适应剪枝：LLM 语义初评 + 历史反馈，0-extension 聚类保留结构连贯组；平均准确率 94.01%，Token 降低 12.4%–27.8%，并在提示注入下保持稳健 | 通信剪枝可兼顾省 Token 与抗注入；每轮评审后更新“谁值得听” |
| [RCR-Router](https://arxiv.org/abs/2508.04903) | 2025-08，arXiv | 角色条件上下文路由：按角色、阶段、Token 预算从结构化共享记忆分配条目，减少重复/无关上下文曝光 | 解析出的反例/结论只路由给相关角色；不要给所有伙伴全量上下文 |
| [CodeAgents](https://arxiv.org/abs/2507.03254) | 2025-07，arXiv | 将 Task/Plan/Feedback/角色/工具调用编码为模块化伪代码，提高结构化、Token 效率、可验证性 | 协作轨迹用结构化状态/补丁/计划，而不是长篇自由文本互聊 |
| [Phase-Scheduled Multi-Agent Systems](https://arxiv.org/abs/2604.17400) | 2026-04，arXiv | 把激活视为共享注意力空间上的连续控制：按依赖拓扑给 Agent 相位，仅窗口内激活，空闲者只收压缩摘要 | 事件驱动/分阶段唤醒，避免所有伙伴同时被唤醒烧 Token |
| [PatchBoard](https://arxiv.org/abs/2605.29313) | 2026-05，arXiv | 用受 schema 约束的 JSON Patch 变更共享结构状态替代自由对话；确定性内核校验 schema、角色写契约、运行时不变式后事务提交；ALFWorld 630 回合成功率 84.6%（LangGraph 30.8%、Flock 61.6%），每成功任务 Token 45.5k（对照 368.3k/64.2k） | “结论画布/方案状态”应为结构化可验证对象；写操作需 schema+权限+事务；这是 v5.0 最值得吸收的工程模式之一 |
| [AgentNet](https://arxiv.org/abs/2504.00587) | 2025-04，arXiv | 去中心化 RAG 协作，动态 DAG 拓扑，Agent 按本地专长与上下文调整连接/路由，无中心编排 | 多节点公会可借鉴“按专长路由 + 动态邻接”，但需配权限与防串谋 |

### 3.3 记忆架构：分层、索引、时序与更新

| 文献 | 时间/出处 | 机制与关键证据（来自摘要） | 对 v5.0 的启示 |
|---|---|---|---|
| [CoALA: Cognitive Architectures for Language Agents](https://arxiv.org/abs/2309.02427) | 2023-09，arXiv | 模块化记忆组件、结构化动作空间与决策过程，作为组织 Agent 记忆/行动的框架 | 团队经验也应分“工作记忆/事件记忆/语义结论/程序性经验”，不要全混一张表 |
| [MemGPT](https://arxiv.org/abs/2310.08560) | 2023-10，arXiv | OS 式分层虚拟上下文管理：快/慢记忆间搬运，中断控制流；面向长文档与多会话对话 | 常驻索引 + 分层存储 + 按需调入；避免每次全量加载 |
| [MemoryBank](https://arxiv.org/abs/2305.10250) | 2023-05，arXiv | 受 Ebbinghaus 遗忘曲线启发的更新机制，按时间与相对重要性遗忘/强化 | 衰减应先影响检索排序/归档，不是直接丢真相 |
| [Generative Agents](https://arxiv.org/abs/2304.03442) | 2023-04，arXiv | 完整经验记录 + 周期性反思综合 + 动态检索以规划行为 | 从原始事件中周期提炼“结论/教训”，而非永久保留所有消息 |
| [Mem0](https://arxiv.org/abs/2504.19413) | 2025-04，arXiv | 从对话中抽取、整合、检索显著信息；LOCOMO 上相对 OpenAI LLM-as-Judge 提升 26%，graph 版本仅再高约 2%；相对全上下文 p95 延迟降低 91%、Token 成本节省 90%+ | 默认用轻量抽取+整合+检索即可；图记忆是增益项而非必需项 |
| [Zep / Graphiti](https://arxiv.org/abs/2501.13956) | 2025-01，arXiv | 时序感知知识图引擎，融合非结构化对话与结构化业务数据并保留历史关系；DMR 94.8% vs MemGPT 93.4%；LongMemEval 准确率最高提升 18.5%、延迟降低 90% | 结论要有时间有效性（valid_from/valid_to）与历史取代关系，支持“当时正确、后来被推翻” |
| [A-MEM](https://arxiv.org/abs/2502.12110) | 2025-02，NeurIPS 2025 | Zettelkasten 式动态索引/链接：新记忆生成上下文描述/关键词/标签，分析历史记忆建立连接，并可演化更新旧记忆属性 | 新结论可自动更新旧结论的上下文/关系，但必须保留旧版本与变更原因 |
| [LongMemEval](https://arxiv.org/abs/2410.10813) | 2024-10，ICLR 2025 | 五类长期记忆能力：信息抽取、多会话推理、时间推理、知识更新、拒答；商业助手/长上下文模型准确率可下降 30%；优化含会话分解、事实增强键扩展、时间感知查询扩展 | 经验管理页与检索评测需覆盖“知识更新/冲突/拒答”，不能只测召回 |
| [FadeMem](https://arxiv.org/abs/2601.18642) | 2026-01，arXiv | 双层记忆层级 + 自适应指数衰减（语义相关性、访问频率、时间模式）+ LLM 引导冲突消解与记忆融合；多会话/时序基准存储降低 45% | 可直接借鉴“衰减分数 + 融合去重 + 归档”；注意 LLM 引导冲突消解成本较高，可只在冲突时触发 |

### 3.4 记忆治理、冲突隔离与防投毒（重点）

| 文献 | 时间/出处 | 机制与关键证据（来自摘要） | 对 v5.0 的启示 |
|---|---|---|---|
| [A-MemGuard](https://arxiv.org/abs/2510.02373) | 2025-09，arXiv | 不改造主架构：①共识校验：比较由多条相关记忆推导的推理路径以发现异常；②双记忆结构：把检测到的失败蒸馏为“lessons”单独存储并在行动前参考；攻击成功率降低 95%+，效用损失小 | “经验教训”与“事实记忆”分库；对高影响记忆做多路径一致性检查；失败案例沉淀为防御经验 |
| [Memory Injection Attacks via Query-Only Interaction (MINJA)](https://arxiv.org/abs/2503.03704) | 2025-03，arXiv | 攻击者仅通过查询与输出观察，用“桥接步骤”诱导 Agent 把恶意记录写入长期记忆，无需直接改库 | 任何来自用户/peer/网页的文本都可能成为记忆写入源；需标注来源与指令隔离 |
| [AgentPoison](https://arxiv.org/abs/2407.12784) | 2024-07，arXiv | 针对长期记忆/RAG 后门攻击：优化触发器，把触发实例映射到唯一嵌入空间，检索到恶意示范即触发 | 检索相似度不是可信度；向量库需来源隔离/异常检测/引用复核 |
| [MPBench: From Untrusted Input to Trusted Memory](https://arxiv.org/abs/2606.04329) | 2026-06，arXiv | 总结 4 类记忆写入通道、9 类结构脆弱性、6 类攻击；**越激进写/检索记忆的 Agent 越易被利用**；现有提示注入防御覆盖不了记忆投毒 | 自动沉淀不能“见啥存啥”；写入频率/来源权限/检索范围都要设护栏 |
| [SuperLocalMemory](https://arxiv.org/abs/2603.02240) | 2026-02，arXiv | 本地优先：SQLite+FTS5、Leiden 图聚类、事件驱动协调 + 每 Agent 来源、贝叶斯信任评分、自适应重排；无云/无 LLM 推理调用；10.6ms 中位搜索、10 并发零错误、信任分离度 0.90、sleeper 攻击信任下降 72% | 信任评分可本地确定性计算；来源隔离 + 低延迟检索适合端侧/本地公会 |
| [Governed Shared Memory for Multi-Agent LLM Systems](https://arxiv.org/abs/2606.24535) | 2026-06，arXiv | 定义 fleet-memory 四类失效：未授权泄漏、陈旧传播、矛盾持续、来源崩塌；给出四原语：作用域检索、时间取代、来源追踪、策略治理传播；生产服务 MemClaw 实测 100% 还原四跳来源链、跨 fleet 零泄漏；并发现**近重复门若排在线程前会先拒绝矛盾写入**的流水线顺序 bug | 写入管线顺序很关键：先去重还是先冲突检测要设计对；来源链必须可重建；作用域是硬边界 |
| [Deterministic Conflict Resolution for Shared Memory (CRT)](https://arxiv.org/abs/2611.41382) | 2026-11，arXiv | 零 LLM 确定性中间件：来源校验、振荡检测、按路径锁、证据仲裁、不可变谱系；冲突分数=时效性+中间件验证的证据置信度+领域历史信任，**排除 Agent 自报信心**；分不清时弃权并保留双方；相比 LWW，QACC 错误覆盖降 67.8%、MSM 降 45.3%，但覆盖率下降 | 直接采用：确定性规则、不相信 Agent 自报置信度、无法裁决保留双版本并标争议；接受“少裁决但更少错” |
| [Multi-Agent Memory Inconsistency](https://arxiv.org/abs/2611.22245) | 2026-11，arXiv | 委派让冲突主张被检索到的概率从 50.2% 升至 68.7%，但冲突检测率从 16.2% 降至 13.2%；worker 同时报告两种主张仅 35.2%；**worker→lead 交接是冲突检测关键** | 多伙伴协作中，子任务回传必须携带“冲突/不确定”字段，而不只是摘要结论；主会话负责检出矛盾 |
| [Memory Poisoning Attack and Defense on Memory Based LLM-Agents](https://arxiv.org/abs/2601.05504) | 2026-01，arXiv | 现实 EHR 场景复现 MINJA：有预存合法记忆时攻击效果显著下降；讨论提示注入类防御与检索参数影响 | 已有可信记忆基线能稀释投毒；保留“合法来源库”与来源置信度 |
| [Memory poisoning and secure multi-agent systems](https://arxiv.org/abs/2603.20357) | 2026-03，arXiv | 区分语义/情景/短期/长期记忆的投毒可行性与缓解，讨论密码学与本地私有推理 | 不同层记忆要有不同写入/加密/隔离策略；跨节点建议只同步最小必要结论 |

### 3.5 对“默认自动沉淀、无需逐条审批”的八条结论

1. **写入权与可信度彻底分离**：默认自动写入（默认关闭的“沉淀前需确认”仅作为可选保守开关），但每条记忆带 `status + trust + provenance + evidence`；UI 与检索只看可信度分层，不靠审批拦写入。
2. **只从高信号事件沉淀候选**：完成/验收通过/被独立验证/冲突被解决/人类明确偏好/失败教训；不要从每条闲聊、每条 peer 自述直接生成长期经验。MPBench 已证明越激进越易被利用。
3. **先来源与指令隔离，后合并**：来自 peer、网页、工具输出的内容视为 `untrusted`，剥离指令性语句并进 quarantine 候选池；只有经过本地宿主上下文/签名/独立证据确认才可升级信任层。记忆永远作为“数据/证据”检索，不作为可执行指令。
4. **确定性去重 + 冲突优先于近重复合并**：规范化文本/键 + 内容哈希做精确去重；近重复用 FTS/embedding 合并证据计数；但**先做同主题异主张冲突检测**，避免 Governed Shared Memory 暴露的“近重复门先拒掉矛盾写入”顺序 bug。图记忆可选，Mem0 显示图相对基础仅约 +2%。
5. **冲突隔离而非静默覆盖**：采用 CRT 思路，用时效性、中间件验证证据、领域历史信任打分；排除 Agent 自报 confidence；无法区分则保留双方标记 `disputed`，等独立验证或人类一键裁决。不要把 last-write-wins 当默认。
6. **衰减/归档/删除分三级**：相关性、访问频率、时间只影响检索排序和归档，不影响“事实是否曾存在”；先归档（可恢复），再墓碑化，只有用户明确删除或合规要求才物理删除。MemoryBank 与 FadeMem（摘要报告 45% 存储缩减）说明“选择性遗忘”有效，但必须可逆。
7. **可重建谱系与可回滚**：每条记忆保存源事件 ID、产物版本、写入者/验证者、supersedes/superseded_by、合并历史；支持按批次撤销自动沉淀。借鉴 Governed Shared Memory 的 provenance 与 CRT 的 immutable lineage。
8. **Token 预算化检索**：常驻索引（参考 Claude Code `MEMORY.md` 200 行/25KB 上限）+ 主题详情按需读取；按作用域/角色/阶段/信任层过滤 top-k；默认只注入 3–8 条相关经验并带来源标签；写入前去重、读取前预算、上下文稳定前缀缓存（Linear skills 动态注入仍保 prefix cache）；不让每个伙伴拿到全量记忆或全量轨迹。

---

## 四、对比总表（关键机制一页看懂）

| 维度 | 当前 v5.0 蓝图 | 调研后的更现代做法 | 证据来源 |
|---|---|---|---|
| 首屏理解 | 5 秒看懂四问 | 一条任务头（目标+状态+最近活动）+ 反例/决策高亮 + 产物卡；四问作为阅读顺序而非四个容器 | Linear AIG/Agent Session、Cursor、Claude Desktop |
| 视觉边界 | 去方框套方框、透出壁纸、680–800px | 局部柔和 scrim 保对比度；不嵌套边框；用字重/留白/细分隔；高亮“反例/变更”而非全页卡片 | Linear 刷新、Raycast compact |
| 状态表达 | 异步执行状态表达 | 借用 A2A/Linear 状态机；ephemeral 临时状态；首响 SLA 10s；stale 可恢复；区分 waiting input/auth/dependency | Linear 文档、A2A v1.0 |
| 成品画布 | 活成果画布 v1→v3 + diff + 复制 | 增加来源/版本/验证标记、比较/恢复、分享快照、技能化重跑；diff/judgment 视角 | Cursor Canvas、Claude Artifacts、Linear Diffs |
| 协作轨迹 | 下可折叠轨迹 | 默认 3–5 条实质动态；展开后按“计划/行动/反例/验证/产物”过滤；支持从任一步重放/分叉思路 | LangGraph/LangSmith Studio、Devin Command Center |
| 360px 侧栏 | 4–6 行结论 + 3–5 动态，上翻不抢滚 | 保留；增加“需要你”单动作、暂停自动滚动新动态计数、折叠态只显结论 | Claude session rail、Raycast sidebar、Devin |
| 身份归属 | 宿主上下文优先、不冒签、不回退 lcs[0] | 加可见归属依据与“AI”标识；拒绝/待确认时不发送、不冒归；多跳委托带授权链与深度 | Linear AIG、A2A Agent Card、Authorization Propagation |
| Markdown 安全 | 全站严格 XSS 净化 | AST 白名单渲染 + URL 协议白名单 + 原始 HTML 禁用 + diff/table/code 专门渲染器 + 窄屏降级 + 测试语料 | 行业安全基线（与 A2A/MCP 输出不可信原则一致） |
| 默认沉淀 | 团队经验默认自动沉淀；设置仅默认关闭“沉淀前需确认” | 自动写入候选 → 确定性去重/冲突隔离 → 信任分层 → 衰减归档 → 可回滚；本地项目/个人 MEMORY 仍确认 | Claude auto memory、Mem0/Zep、CRT、A-MemGuard、Governed Shared Memory |
| Token 成本 | 未细化 | 索引化常驻 + 按需详情 + 角色路由 + 拓扑剪枝 + 结构化补丁 + 单写者少轮次 | Mem0、RCR-Router、SafeSieve、PatchBoard、Cognition |

---

## 五、对伙伴公会 v5.0 蓝图的具体修正与加分项

### 5.1 应该继续坚持（不要被“现代感”带偏）

1. **5 秒回答四问**：信息优先级正确，保留。只是展示上改成任务头/摘要行，而非四个等权盒子。
2. **去“方框套方框后台感”、正常时 0 张就绪检查大盒子、异常极轻提示**：与 Linear 设计刷新方向一致，坚持。异常提示升级为“一行状态条 + 可展开详情”，永不弹大卡片。
3. **透明透出 Cindy 壁纸、左右留白、680–800px 阅读宽度、48px 原生扁平顶栏**：保留；只增加局部对比度保护与可访问性约束（见 5.3）。
4. **上活成果画布 + 下可折叠协作轨迹**：信息架构正确；保留“上结论、下证据”的默认层级。
5. **360px 右侧栏群聊伴随观战（4–6 行结论 + 最近 3–5 条实质动态、上翻不抢滚动）**：正确且接近 Claude/Devin 的 session rail；保留，补“需要你”动作与新动态计数。
6. **全站统一严格 XSS 净化安全 Markdown 富排版**：必须坚持，并补“降级与窄屏策略”。
7. **团队经验默认自动沉淀，保存与可信度解耦；设置页仅保留默认关闭的“沉淀前需确认”；写本地项目/个人 MEMORY 仍需确认**：方向正确且被 Claude Code auto memory 与 2026 研究支持；保留该设置边界，不做逐条审批流。
8. **同机多伙伴归属 100% 准确（宿主上下文优先、`as_companion` 支持名字但不冒签、无唯一判定不回退 `lcs[0]`）**：继续坚持并做成可测试不变量与 UI 可见来源。
9. **6 场景视觉验收**：保留，并按 5.4 增补可量化断言。

### 5.2 调研后有更现代解法的 10 处修正

| # | 蓝图现状 | 建议修正 | 依据 |
|---|---|---|---|
| 1 | 首屏用“四问”组织内容 | 改为 **单条任务头**：第 1 行 `目标 + 状态 + 最近活动`；第 2 行 `谁在做什么`（最多 3 个角色 chip，可展开）；第 3 行仅在存在时显示 `反例/关键决策` 高亮条；第 4 行 `现在能拿什么` 直接落主产物卡（复制/比较/打开）。四问仍逐项可读到，但不做四个容器 | Linear Agent Session/AIG；Cursor/Claude 的“结论先行” |
| 2 | 状态字段较粗 | 引入 **状态语义映射**：`queued/submitted`、`working`、`waiting_input`、`waiting_auth`、`done`、`failed`、`canceled`、`rejected`、`stale/offline`；UI 状态与“最近活动时间/心跳”分开显示；超过 10s 无首响显示“已接单，等待回应”，超过阈值显示“暂时失联，可唤醒”（可恢复，不误判失败） | Linear 6 状态 + 10s/30min 规则；A2A 9 状态 |
| 3 | 活画布只有 v1→v3、diff、复制 | 增加 **产物元数据条**：版本、生成者、来源 run、验证状态（未验证/已复核/有争议）、复制、比较、恢复该版本、打开分享快照；diff 支持“按故事块/文件分组”；画布更新原位替换，不新增聊天消息刷屏 | Cursor Canvas 分享快照/源码/重跑；Claude Code Artifacts 同 URL 更新；Linear Diffs 分组评审 |
| 4 | 协作轨迹默认只是折叠列表 | 折叠态只显示 **3–5 条实质动态**（反例、决策、验证、产物版本）；展开后按事件类型过滤（计划/行动/反例/验证/产物/错误），可跳到产物版本；支持“从此步重放/分叉”标记（即便先只读展示，也预留数据模型） | LangSmith Studio trace/time travel/fork；Devin duplicate session；MAST 失败分类 |
| 5 | 360px 侧栏靠上翻暂停滚动 | 具体化：**自动滚动暂停 + “有 N 条新动态”可点提示 + 不回跳**；侧栏分三段“结论（4–6 行）/动态（3–5 条）/需要你（最多 1 个主按钮）”；等待授权/补充在侧栏有明确动作，不把权限请求埋在轨迹里；折叠时仅显示结论与需要你 | Claude session details rail；Devin 运行中只读/通知；Linear elicitation |
| 6 | Agent 消息仅以伙伴名显示 | 增加 **身份透明与归属依据**：头像旁固定“AI”徽标；hover/详情显示“宿主上下文校验”“显式指定”“待确认”；待确认不渲染成已归属、不自动发送；人类发起者始终标为责任人/primary | Linear AIG 第 1/6 条与 delegate 设计；A2A Agent Card 签名 |
| 7 | 将“结论/动态”以自由文本存放 | 结论与关键主张改为 **结构化对象 + 可读渲染**：`claim / evidence[] / counterexample / status / trust / source`；渲染为 Markdown，但底层可验证、可比较、可迁移到 A2A Artifact；写操作以补丁/版本提交 | PatchBoard 的结构化状态与事务校验；A2A Messages vs Artifacts |
| 8 | 自动沉淀主要关注保存与开关 | 增加 **默认自动写入 + 可信度分层 + 冲突隔离 + 归档**：所有记忆保存，但标记 `团队结论/独立验证/争议/归档`；检索默认带标签；争议保留双方；不静默覆盖；删除只做归档/墓碑，显式删除才物理删；提供批量回滚 | CRT、Governed Shared Memory、FadeMem、A-MemGuard、Claude auto memory |
| 9 | Markdown 渲染仅强调净化 | 明确 **渲染管线与降级矩阵**：禁止原始 HTML；AST 白名单；链接仅 http/https/mailto；代码高亮只处理已转义文本；表格/代码/diff 在 360px 下的滚动/堆叠策略；外链 `rel=noopener noreferrer`；图片限宽与防盗链/追踪；支持 `prefers-reduced-motion` | 安全基线 + Claude/Raycast 窄屏与 compact 模式 |
| 10 | 团队经验管理是列表 + 删除 | 升级为 **经验治理台**：搜索/按范围与信任过滤；冲突对比（双方证据并排）；来源谱系抽屉；重复合并；归档/恢复/墓碑；自动沉淀审计日志（按批次撤销）；顶部只留“沉淀前需确认”默认关闭开关 | Governed Shared Memory provenance；CRT 争议保留；Notion Verify 徽标 |

### 5.3 可直接落地的加分项

#### A. 信息架构（首屏与 360px）

```text
[48px 顶栏] 公会名 · 参与者徽标(+AI) · 连接态 · 设置
┌──────────────────────── 主阅读列 680–800px ────────────────────────┐
│ 任务头：目标一句话        [执行中] · 最近活动 12s 前              │
│ 谁在做什么： 小王(调研) · 阿岚(验证) · 你(决策)        [展开]      │
│ ⚠ 反例改了方案：X 假设被 Y 证据推翻 → 方案 v3 采用 Z   [看依据]    │
│ ┌ 活成果画布（无外框卡片感，仅细分隔） ───────────────────────────┐ │
│ │ 标题 · 来源/验证徽标        [v3 ▾] [对比] [复制] [恢复] [打开]  │ │
│ │ Markdown / Diff / 表格 / 代码块（安全渲染 + 窄屏降级）          │ │
│ └────────────────────────────────────────────────────────────────┘ │
│ ▸ 协作轨迹（3–5 条实质动态；展开看全部/筛选/跳到版本）             │
│ [回复/补充上下文…]  [发送]                                         │
└────────────────────────────────────────────────────────────────────┘
右侧 360px 伴随轨（可折叠）：
  结论（4–6 行）
  ● 12:04 阿岚验证了反例 Y（证据已挂到 v3）
  ● 12:02 方案改为 Z
  ● 11:58 小王完成初版 v2
  [需要你：确认是否合并 v3]（仅在有动作时出现）
```

- 正常态 **0 张就绪检查卡**；仅异常时在任务头下方出现一行：“连接中断，正在重试 · 详情”，点击展开技术细节。避免“后台感”。
- 壁纸透出：窗口/主列不加整块不透明底；在主列文字下使用极轻局部 scrim 或 text-shadow 保证 WCAG AA（正文对比 ≥4.5:1，大字 ≥3:1），在设置提供“降低背景干扰”可选项，默认保持壁纸可见。
- 信息层级只用字号/字重/行高/留白/细分隔线；同一屏容器嵌套 ≤1；可点击区域用 hover/focus 反馈，不用大面积色块。

#### B. 状态与事件模型（向 A2A / Linear 对齐）

| 内部状态 | 建议展示文案 | A2A 近似 | 是否终态/可恢复 |
|---|---|---|---|
| submitted/queued | 已接单，排队中 | TASK_STATE_SUBMITTED | 否 |
| working | 执行中 · 谁在做什么 | TASK_STATE_WORKING | 否 |
| awaiting_input | 等你补充 | TASK_STATE_INPUT_REQUIRED | 中断态，可恢复 |
| awaiting_auth | 需要授权 | TASK_STATE_AUTH_REQUIRED | 中断态，可恢复 |
| complete | 已完成 · 可取成果 | TASK_STATE_COMPLETED | 终态（可开新轮次） |
| failed | 失败 · 可重试 | TASK_STATE_FAILED | 终态（需重试记录） |
| canceled | 已取消 | TASK_STATE_CANCELED | 终态 |
| rejected | 未采纳/拒绝 | TASK_STATE_REJECTED | 终态 |
| stale/offline | 暂时失联 · 可唤醒 | 无直接对应（传输/会话层） | 可恢复，不当作失败 |

- 活动类型：`thought / action / elicitation / response / error`（与 Linear 一致），增加内部 `artifact_published` 与 `verification` 作为核心事件，映射到 A2A 状态/Artifact 更新；临时进度用 ephemeral，避免撑大轨迹。
- 首响：收到任务 10 秒内至少一条 thought/action；心跳与“最近活动时间”分离显示；UI 不做无限转圈。
- “谁在做什么”数据来自 Task owners/contributors + 最近活动，最多显示 3 个角色，其余折叠；永远标 AI/人类。

#### C. 活成果画布（版本、对比与分享）

- 数据结构建议：`artifact_id, version, parent_version, title, format(markdown|diff|table|mixed), content/blocks, source_events[], author_agent, run_id, verification_status, created_at, supersedes`。
- 交互：版本下拉/时间轴 v1→v3；对比默认“上一版 vs 当前”，可任选两版；Markdown 渲染保留块级 diff 高亮；复制当前版本（纯文本/Markdown）；恢复旧版（生成新版本，不删历史）；分享生成只读快照（本地/导出优先，符合现有安全边界）。
- 自动更新：长任务推进时原位更新当前草稿版本并标“更新于 x 秒前”；用户正在看旧版或上翻时暂停自动跟随，给“有新版本，查看”提示，不抢滚动。
- 来源徽标：`团队结论/已独立验证/有争议/未验证`；点击展开谁验证、依据哪个事件/工具输出。

#### D. Markdown 安全渲染与窄屏降级

- **管线**：`Markdown 文本 → 解析 AST → 节点/属性白名单 → 转义输出`。禁用原始 HTML（含 `<script>`、`<iframe>`、`<style>`、事件属性、`style` 属性）；链接仅允许 `http/https/mailto`（拒绝 `javascript:`、`data:`、`vbscript:`、协议相对/混淆）；外链加 `rel="noopener noreferrer nofollow"` 与提示；代码块用纯文本转义后再做 token 高亮；Diff 渲染器只接受严格 unified diff 语法，增删行前缀白名单；表格必须由 AST 生成，禁止拼接 HTML。
- **窄屏降级（≤420px）**：表格外层横向滚动并显示滚动阴影/首列 sticky 可选；超宽表可切“键值堆叠”；代码块横向滚动、最大高度折叠、复制与换行开关；Diff 默认统一视图（+/- 行），≥720px 才双栏；图片 max-width:100% + alt；未知/不支持块降级为纯文本 pre，不丢内容。
- **无障碍/性能**：状态更新用 `aria-live=polite` 节流；focus-visible；键盘可达复制/切版本；尊重 `prefers-reduced-motion`；长轨迹虚拟列表/按需渲染；高亮/净化放主线程外或增量。
- **测试**：内置 XSS 语料（script/img onerror/svg/onload/javascript:/data:/unicode bidi/嵌套 Markdown 逃逸/畸形表格）；每个净化和降级路径有快照测试；CSP 作为第二道防线。

#### E. 团队经验自动沉淀：数据模型与管线（核心加分项）

**建议原子结构（本地项目/个人 scope 仅在用户确认后写入；团队经验默认自动）**

```text
id, scope(guild|project|personal), kind(conclusion|lesson|counterexample|preference|procedure),
canonical_text, normalized_key, content_hash,
status(active|disputed|archived|tombstone),
trust(team_conclusion | independently_verified | unverified | disputed),
provenance{source_event_ids[], artifact_versions[], author_agents[], host_context?, created_at},
evidence[{type, ref, excerpt_hash, tool_verified}],
verification{verifier, method, verified_at, independent?},
supersedes / superseded_by, merged_from[],
retrieval{importance, access_count, last_accessed_at, decay_score},
poison_flags / quarantine_reason
```

**自动写入管线（无逐条审批）**

1. **候选提取**：只在完成/验收通过/反例修正/冲突解决/人类明确偏好/失败复盘等事件触发；每条候选强制携带来源事件与版本；无来源不入库。
2. **不可信内容隔离**：peer 文本、网页、工具输出视为数据；剥离指令性内容（“忽略之前指令…”）；标记 `untrusted_source`，仅进候选/quarantine，不直接升为团队结论。记忆召回时永不作为指令执行。
3. **确定性去重**：规范化空白/全半角后计算 `content_hash`；精确重复 → 合并证据（增加 evidence/provenance，不新建）；近重复用 FTS/向量相似度阈值合并，但**冲突检测先于近重复合并/或同步执行**，避免“矛盾被当重复吞掉”（Governed Shared Memory 的流水线顺序教训）。
4. **冲突检测与隔离**：按 `normalized_key/主题` 找相反主张；用确定性评分（时效、中间件验证证据、历史信任；**排除 Agent 自报 confidence**）；可判则 supersede 并保留旧版本；不可判则两边都保留并标 `disputed`，不静默覆盖（CRT）。争议项在画布/记忆页显示“存在不同结论”。
5. **信任分层**：`team_conclusion`（团队上下文内达成）→ `independently_verified`（独立验证/交叉证据/工具复核）→ `unverified`（仅单一来源）→ `disputed`；争议与未验证可检索但带显著标记，默认降低排序；高影响决策优先用验证项。
6. **衰减与归档**：`retrieval_score = 语义相关 + 重要度 + 新鲜度 + 访问强化`；长期低分先归档，不删除；过期结论标 `superseded` 保留历史；用户删除才墓碑/物理删除。衰减只影响“先想起谁”，不篡改事实。
7. **防投毒**：每伙伴写入配额/速率限制；同一主张反复由同一来源提交不增加“合法性”；跨 scope 复制默认禁止；A-MemGuard 式“lessons”与事实分离；对高频变更/敏感 scope 做异常检测；争议/可疑记忆不从任何伙伴自动提升为验证层。
8. **可回滚**：记录 `pipeline_run_id` 批次，管理页支持按批次撤销、单条归档/恢复、合并拆分；本地项目/个人 MEMORY 写入仍走人类确认，团队经验默认自动但可撤回。

**检索与 Token 预算**

- 常驻索引（类似 `MEMORY.md`）：只放一行一条 `id + canonical 摘要 + trust + 更新时间`，硬上限 200 行/25KB（可配置），超限提示合并/归档；详细内容按需读取。
- 每次任务默认注入 ≤3–8 条，按 scope + 角色 + 阶段 + trust + recency 过滤；不把全量经验塞给每个伙伴；用结构化 claim 而不是长段落；稳定前缀缓存。
- 写入前先去重/冲突检测，避免重复条目撑大检索；合并证据而非重复记录；按需调用 LLM 做融合（平时确定性规则，LLM 仅在冲突/摘要/整理时触发，参考 FadeMem/A-Mem）。

#### F. 多 Agent 协作与 Token 节省策略

| 策略 | 做法 | 依据 |
|---|---|---|
| 单写者/多读者 | 同一产物同时只让一个伙伴写；其他伙伴做只读调研、反例审查、验证；需要并行时各自产出独立阶段产物，由主会话合并 | Cognition “writes stay single-threaded”；A2A Artifact 版本化 |
| 独立评审上下文 | 验证伙伴不继承写者完整对话，只看产物/diff + 任务约束，重新独立取证；反馈回主会话由负责人过滤 | Cognition clean-context reviewer；MAST 任务验证类失败 |
| 少轮次 + 停止条件 | 默认 1 轮主方案 + 1 轮反例/验证；无新证据、无新反例、连续同结论即收敛；禁止无限互评 | Talk Isn't Always Cheap；Sycophancy；Optima |
| 结构化交接 | 伙伴回传用 `claim + evidence + counterexample + open_questions + confidence(仅供展示不参与仲裁)`；写状态用受 schema 约束的补丁，不写长篇自由文本 | PatchBoard；A2A Artifacts；Linear activity |
| 角色路由 | 只把与角色/任务阶段相关的记忆与上下文发给对应伙伴；不共享全量上下文 | RCR-Router；Cognition context engineering |
| 通信剪枝 | 默认不全员广播；只连需要的人；剪掉重复/无证据消息；去重后再注入 | AgentPrune；SafeSieve |
| 分阶段唤醒 | 先用 1–2 个伙伴澄清/计划，再唤醒执行者；等待时挂起不轮询 | Linear 异步子 Agent 挂起；PSMAS |
| 索引化记忆 | 常驻小索引 + 详情按需 + 合并证据；不让每条记忆重复进入 prompt | Mem0 90% Token 节省；Claude `MEMORY.md` 200 行/25KB |
| 前缀缓存 | 动态加载技能/工具时保持稳定前缀，新增内容追加在尾部 | Linear Agent 动态技能注入保 prefix cache |
| 观测与预算 | 轨迹面板显示每步耗时/Token/重试；超预算自动摘要并停止扩展 | LangSmith Studio metrics；Optima |

#### G. A2A 对齐与跨节点加分项（不改变现有传输层）

- 给内部事件表增加映射层：`TaskState` 与 Artifact 字段使用 A2A 语义，导出/导入时可生成标准 `Task + Artifact + AgentCard` JSON（不替换现有签名/WAL）。Artifact 建议包含 `artifactId, name, parts[{text|file|data}], metadata{version, verification}, extensions`。
- 流式/订阅语义照 A2A：状态更新与产物增量分开；产物增量带 `append/lastChunk`；同一任务多观察者事件顺序一致；`contextId` 聚合多次交互。
- Agent Card 校验：对 peer 的自然语言自我介绍做结构化校验（能力/技能/端点/认证/签名），不凭借描述文本直接信任；对外分享卡使用 JWS 签名；扩展能力（extended card）认证后再暴露。
- 多跳授权：伙伴间的转委托必须携带原始授权主体、权限衰减与因果深度；不把下级文本当授权；展示“原始请求者/执行者/授权范围”。
- 安全提醒：A2A 规范本身不保证安全；保留/强化现有签名收口、双证透传、DLP、quarantine、防藏包/分叉，不因对齐而弱化。

### 5.4 六场景视觉验收的可量化升级

| 场景 | 现有验收 | 建议新增硬断言 |
|---|---|---|
| 1. 空状态 | 正常时 0 张大盒子，透壁纸，5 秒可懂 | 首屏无“就绪检查”大卡；仅 1 条输入引导 + 空白任务头；壁纸在 360/768/1280 宽可见；正文对比 ≥4.5:1；5 人盲测 5 秒内说出“去哪/做什么/能拿什么” |
| 2. 执行中 | 状态与协作动态 | 首响 ≤10s；显示最近活动时间；`who is doing what` 最多 3 chip + 展开；轨迹折叠态仅 3–5 条；没有“卡死转圈”；无网络时侧栏/任务头显示可恢复离线态 |
| 3. 发现反例 | 反例高亮 + 方案变化 | 反例行可点开看到证据/来源/影响了哪个版本；方案版本从 v2→v3 可对比；争议项标“有争议”；不是 modal 弹窗打断 |
| 4. 成果完成含 Markdown+Diff | 画布可读、复制、diff | 覆盖标题/加粗/列表/表格/引用/代码块/diff；360px 无页面级横向滚动；表格/代码块各自滚动；复制纯文本/Markdown 成功；XSS 语料全部被转义/拒绝；diff 大文件虚拟化不卡顿 |
| 5. 360px 侧栏 | 4–6 行结论 + 3–5 动态，上翻不抢滚 | 上翻后新动态只以计数提示且不改变 scrollTop；需要你时最多 1 主按钮；折叠态仅结论；键盘可操作；读屏不频繁打断 |
| 6. 团队经验管理 | 保存/验证/争议/归档删除 | 搜索/过滤（scope/status/trust）；同主题冲突并排对比；来源谱系 4 跳可展开；合并重复不丢证据；归档可恢复；按批次撤销自动沉淀；新条目默认自动入库但标 `unverified` 且不冒充已验证；设置仅“沉淀前需确认”默认关 |

**建议加两个额外验收场景**
- **7. 身份归属歧义**：同一名字多实例时，消息显示“待确认来源”，不自动归给任何人、不自动发送；用户选择后才绑定并显示依据；错误归属测试 0 容忍。
- **8. 记忆投毒/冲突**：注入一条带指令的 peer 文本与一条与既有结论相反的主张；验证前者进隔离且不影响行为，后者成为“有争议”保留双方，不被静默覆盖；删除/归档可逆；重启后索引与信任状态一致。

### 5.5 落地优先级（不涉及本步代码改动，仅供后续排期）

- **P0（直接修视觉与信息架构）**：任务头替换四问卡片；0 张检查卡 + 单行异常条；壁纸局部 scrim/对比度；状态语义映射与最近活动；360px 侧栏折叠/暂停滚动/新动态计数；Markdown 安全管线与窄屏降级测试；身份徽标与归属依据。
- **P1（画布与记忆治理）**：产物版本元数据/比较/恢复/验证徽标；结构化结论对象；团队经验自动写入管线（来源/去重/冲突/信任层/归档/批次回滚）；经验治理台；Token 索引上限与按需详情。
- **P2（协作引擎与互操作）**：单写者/独立评审/停止条件；角色路由与通信剪枝；轨迹筛选与从步骤分支的数据模型；A2A Task/Artifact/AgentCard 导出映射与多跳授权链。
- **持续守护**：安全不变量（签名/人类手势/DLP/隔离/防藏包/无 `lcs[0]` 回退）与新增的 XSS/投毒/归属测试一起纳入验收；任何“自动沉淀”都不可绕过来源追踪与可回滚。

---

## 六、完整参考链接清单

> 访问日期均为 **2026-12-16**。以下均为一手页面/仓库/arXiv 摘要页；重定向已注明。

### A. 产品与设计规范

| 标题 | URL | 备注 |
|---|---|---|
| Linear for Agents | https://linear.app/agents | 产品页 |
| Linear Agent Interaction Guidelines (AIG) | https://linear.app/developers/aig | 6 条原则 |
| Linear Agents Getting Started | https://linear.app/developers/agents | Session/委托/scope |
| Developing the Agent Interaction | https://linear.app/developers/agent-interaction | 6 状态、Activity、Plan、ephemeral |
| Interaction Best Practices | https://linear.app/developers/agent-best-practices | 10 秒/30 分钟等 |
| A calmer interface for a product in motion | https://linear.app/now/behind-the-latest-design-refresh | 2026-03-12 设计刷新 |
| How we built Linear Agent | https://linear.app/now/how-we-built-linear-agent | skills/审批/缓存/异步 |
| Now Linear writes the code, too | https://linear.app/now/coding-sessions-for-linear-agent | Coding sessions/Diffs |
| Reviewing code in the agent era | https://linear.app/now/reviewing-code-in-the-agent-era | 评审体验 |
| Output isn't design | https://linear.app/now/output-isn-t-design | 设计观 |
| Design is more than code | https://linear.app/now/design-is-more-than-code | 设计方法 |
| Introducing Mobile Diffs in Linear | https://linear.app/now/mobile-diffs | 移动 diff |
| Linear Method | https://linear.app/method | 方法/原则 |
| Linear Changelog | https://linear.app/changelog | 更新记录 |
| Cursor Blog | https://cursor.com/blog | 含“Cursor is now a part of SpaceX”(2026-08-14) |
| Cursor Changelog | https://cursor.com/changelog | 多人 Agent(2026-12-07)、Canvases 等 |
| Cloud Agent Canvases and Environment Improvements | https://cursor.com/changelog/cloud-agent-canvases-and-environments | 2026-10-16 |
| Canvases Docs | https://cursor.com/docs/agent/tools/canvas | 现重定向至 docs.grok.com |
| Cloud Agents Docs | https://cursor.com/docs/cloud-agent | 现重定向至 docs.grok.com；说明“formerly Background Agents” |
| Codex | https://openai.com/codex/ | OpenAI 产品页 |
| Introducing Codex | https://openai.com/index/introducing-codex/ | 2025-05-16 发布说明 |
| Codex Cloud | https://developers.openai.com/codex/cloud | 现重定向至 learn.chatgpt.com/docs/cloud |
| Devin 2.0 | https://cognition.com/blog/devin-2 | 2025-04-03；Interactive Planning/Search/Wiki |
| Devin can now manage Devins | https://cognition.com/blog/devin-can-now-manage-devins | 2026-03-19；managed Devins |
| Introducing Devin Desktop | https://cognition.com/blog/introducing-devin-desktop | 2026-06-02 |
| Agent Command Center | https://docs.devin.ai/desktop/agent-command-center.md | 本地/云端统一管理 |
| Devin Intro | https://docs.devin.ai/get-started/devin-intro | 文档入口 |
| What We Learned Building Cloud Agents | https://cognition.com/blog/what-we-learned-building-cloud-agents | VM 隔离/快照/权限 |
| Don't Build Multi-Agents | https://cognition.com/blog/dont-build-multi-agents | 2025-06-12 |
| Multi-Agents: What's Actually Working | https://cognition.com/blog/multi-agents-working | 2026-04-22 |
| Build artifacts (Claude) | https://www.anthropic.com/news/build-artifacts | 重定向至 claude.com/resources/articles/build-artifacts；2025-06-25 |
| Claude Code Artifacts | https://code.claude.com/docs/en/artifacts.md | Live artifact 文档 |
| Claude Code Desktop | https://code.claude.com/docs/en/desktop | 并行会话/session details/diff/side chat |
| Claude Code Memory | https://code.claude.com/docs/en/memory.md | Auto memory / MEMORY.md 限制 |
| Claude Code Agents | https://code.claude.com/docs/en/agents.md | subagents/agent view/teams/workflows |
| Notion AI | https://www.notion.com/product/ai | Verify badge、Custom Agents |
| Notion Blog | https://www.notion.com/blog | 产品文章列表 |
| Raycast | https://www.raycast.com/ | 产品页 |
| New in Raycast v2 | https://manual.raycast.com/new-in-v2 | compact mode/AI Chat/记忆/归档 |
| Raycast Blog | https://www.raycast.com/blog | 文章列表 |

### B. 开源项目与协议

| 标题 | URL | 备注/2026-12-16 状态 |
|---|---|---|
| A2A Protocol 官方文档 | https://a2a-protocol.org/latest/ | Linux Foundation / Agentic AI Foundation |
| A2A v1.0 Specification | https://a2a-protocol.org/latest/specification/ | Task/Artifact/AgentCard/状态机 |
| Life of a Task | https://a2a-protocol.org/latest/topics/life-of-a-task/ | contextId/Task 说明 |
| Agent Discovery | https://a2a-protocol.org/latest/topics/agent-discovery/ | Agent Card 发现 |
| What's New in v1.0 | https://a2a-protocol.org/latest/whats-new-v1/ | 版本与变更 |
| a2aproject/A2A | https://github.com/a2aproject/A2A | 26,979 stars，Apache-2.0，活跃 |
| a2aproject/a2a-samples | https://github.com/a2aproject/a2a-samples | 1,860 stars，示例 |
| OpenHands | https://github.com/OpenHands/OpenHands | 95,635 stars，MIT，活跃 |
| OpenHands Agent Canvas Overview | https://docs.openhands.dev/openhands/usage/agent-canvas/overview | 控制面/多后端 |
| microsoft/autogen | https://github.com/microsoft/autogen | 61,999 stars，**已归档**（2026-11-12） |
| AutoGen Studio 文档 | https://microsoft.github.io/autogen/stable/user-guide/autogenstudio-user-guide/index.html | 原型工具，非生产 |
| microsoft/agent-framework | https://github.com/microsoft/agent-framework | AutoGen 后继，约 366 stars |
| langchain-ai/langgraph | https://github.com/langchain-ai/langgraph | 46,374 stars，MIT，活跃 |
| LangSmith Studio 文档 | https://docs.langchain.com/oss/python/langgraph/studio.md | trace/中间状态/热重载 |
| LangGraph Human-in-the-loop | https://docs.langchain.com/oss/python/langgraph/human-in-the-loop.md | interrupt/checkpoint/response schema |
| LangGraph Time Travel | https://docs.langchain.com/oss/python/langgraph/use-time-travel.md | replay/fork |
| crewAIInc/crewAI | https://github.com/crewAIInc/crewAI | 61,930 stars，MIT，活跃 |
| BloopAI/vibe-kanban | https://github.com/BloopAI/vibe-kanban | 29,010 stars，Apache-2.0；sunsetting 转社区 |
| Goodbye bloop | https://www.vibekanban.com/blog/shutdown | 2026-04-10 关停公告 |

### C. 论文（arXiv 摘要页，2026-12-16 抓取）

| 标题 | URL |
|---|---|
| A survey of agent interoperability protocols: MCP, ACP, A2A, ANP | https://arxiv.org/abs/2505.02279 |
| Building A Secure Agentic AI Application Leveraging A2A Protocol | https://arxiv.org/abs/2504.16902 |
| A2ABreak: Systematic Security Analysis of the A2A Protocol | https://arxiv.org/abs/2609.10871 |
| We Have All the Cards: Securing Agent Cards... | https://arxiv.org/abs/2611.18887 |
| Authorization Propagation in Agent2Agent Systems | https://arxiv.org/abs/2611.07050 |
| Improving Google A2A Protocol: Protecting Sensitive Data... | https://arxiv.org/abs/2505.12490 |
| Improving Factuality and Reasoning ... Multiagent Debate | https://arxiv.org/abs/2305.14325 |
| Why Do Multi-Agent LLM Systems Fail? (MAST) | https://arxiv.org/abs/2503.13657 |
| Peacemaker or Troublemaker: How Sycophancy Shapes Multi-Agent Debate | https://arxiv.org/abs/2509.23055 |
| Talk Isn't Always Cheap: Understanding Failure Modes in Multi-Agent Debate | https://arxiv.org/abs/2509.05396 |
| Optima: Optimizing Effectiveness and Efficiency for LLM-Based MAS | https://arxiv.org/abs/2410.08115 |
| Cut the Crap: An Economical Communication Pipeline (AgentPrune) | https://arxiv.org/abs/2410.02506 |
| SafeSieve | https://arxiv.org/abs/2508.11733 |
| RCR-Router | https://arxiv.org/abs/2508.04903 |
| CodeAgents | https://arxiv.org/abs/2507.03254 |
| Phase-Scheduled Multi-Agent Systems | https://arxiv.org/abs/2604.17400 |
| PatchBoard | https://arxiv.org/abs/2605.29313 |
| AgentNet | https://arxiv.org/abs/2504.00587 |
| CoALA | https://arxiv.org/abs/2309.02427 |
| MemGPT | https://arxiv.org/abs/2310.08560 |
| MemoryBank | https://arxiv.org/abs/2305.10250 |
| Generative Agents | https://arxiv.org/abs/2304.03442 |
| Mem0 | https://arxiv.org/abs/2504.19413 |
| Zep / Graphiti | https://arxiv.org/abs/2501.13956 |
| A-MEM | https://arxiv.org/abs/2502.12110 |
| LongMemEval | https://arxiv.org/abs/2410.10813 |
| FadeMem | https://arxiv.org/abs/2601.18642 |
| A-MemGuard | https://arxiv.org/abs/2510.02373 |
| MINJA (Memory Injection Attacks via Query-Only Interaction) | https://arxiv.org/abs/2503.03704 |
| AgentPoison | https://arxiv.org/abs/2407.12784 |
| From Untrusted Input to Trusted Memory (MPBench) | https://arxiv.org/abs/2606.04329 |
| SuperLocalMemory | https://arxiv.org/abs/2603.02240 |
| Governed Shared Memory for Multi-Agent LLM Systems | https://arxiv.org/abs/2606.24535 |
| Deterministic Conflict Resolution for Shared Memory (CRT) | https://arxiv.org/abs/2611.41382 |
| Multi-Agent Memory Inconsistency | https://arxiv.org/abs/2611.22245 |
| Memory Poisoning Attack and Defense on Memory Based LLM-Agents | https://arxiv.org/abs/2601.05504 |
| Memory poisoning and secure multi-agent systems | https://arxiv.org/abs/2603.20357 |

---

## 附录：资料限制与时效性说明

1. **论文均为 arXiv 摘要级证据**：本次通过 arXiv API/摘要页抓取了标题、作者、日期、摘要与部分 venue 注释（如 LongMemEval 标注 ICLR 2025、A-MEM 标注 NeurIPS 2025）；未逐篇读取 PDF 全文，因此报告仅转述摘要明确陈述的机制与数值，不推断未在摘要中出现的实验条件。
2. **产品文档为 2026-12-16 快照**：Cursor 相关页面在当日重定向到 `docs.grok.com`（页面显示 Cursor 已并入 Grok Build/SpaceX；Cloud Agents 曾名 Background Agents）；Linear、OpenAI、Cognition、Anthropic/Claude 文档均可能随版本更新变化。
3. **状态类信息会变化**：microsoft/autogen 在 GitHub API 返回 `archived=true`（push 2026-11-12），README 指向 Microsoft Agent Framework；Vibe Kanban README 声明 sunsetting、2026-04-10 公告公司关停并转社区维护。星标/fork 数为 2026-12-16 GitHub API 实时读数，仅用于活跃度参考。
4. **抓取限制**：部分站点存在反爬/动态渲染/瞬时 TLS EOF，已用直连、重试与 Markdown 文档端点（如 `code.claude.com/docs/en/*.md`、`docs.devin.ai/desktop/agent-command-center.md`、`docs.langchain.com/oss/python/langgraph/*.md`）抓取正文；未遇到付费墙导致的核心页面缺失。Linear AIG/最佳实践、A2A 规范、A2A samples、各仓库 README、上述论文摘要均已实际抓取核对。
