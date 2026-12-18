# 附录 E：2026 生态版本快照与多模型对抗协作工作法

本书正文刻意将**长青的工程第一性原理**与**易变的生态版本号**解耦：正文只讲不随框架换代失效的工程边界，而截至 **2026 年 12 月**的生态版本基线、社区热门项目坐标以及作者在研发与审稿中沉淀的**多模型异构对抗协作工作法（Triad Adversarial Review）**集中收口于本附录，便于按季度独立滚动更新，而不必反复重写正文。

---

## E.1 2026 年底 Agent 基础设施与协议生态版本快照

> 注：下表仅作 **2026-12 时点坐标**，所有规范链接见 [附录 B](appendix-b-references.md)；标注「提案/预览/演变中」的条目在正式选型前请核对官方最新文档。

| 赛道 | 代表规范 / 项目 | 2026-12 状态与关键坐标 | 一句话定位 |
|---|---|---|---|
| **薄 Harness / SDK** | `earendil-works/pi`、Claude Agent SDK、OpenAI Agents SDK、Vercel AI SDK、Pydantic AI、LangGraph、Mastra | 成熟可用 | 优先薄循环透明可控；仅在显式多分支审批图时上状态图框架 |
| **工具与通信协议** | MCP `2026-07-28`（默认无状态 Streamable HTTP + `Mcp-Method` 路由头）、A2A v1.0、ACP、AG-UI、A2UI | MCP / A2A 规范演进中；AG-UI / A2UI 快速落地 | 按数据面（MCP）、跨组织委派（A2A）、编辑器接入（ACP）、前端状态流（AG-UI / A2UI）分层选型 |
| **代码隔离与云沙箱** | Firecracker MicroVM、E2B、Modal、Daytona、Cloudflare Workers/Containers、Fly.io Sprites、Turso AgentFS | 生产可用 / 部分演进中 | 本地开发用 Worktree + 进程限权；多租户/不可信代码一律进 MicroVM + 零凭证 Egress Proxy |
| **持久执行引擎** | Temporal、Restate、DBOS、Cloudflare Workflows | 生产成熟 | 长任务休眠、崩溃重放与幂等副作用统一托管给持久执行引擎，不在教学脚本里手写分布式调度 |
| **原生透传模型网关** | New API、Bifrost、LiteLLM、Envoy Agent Router（演进中）、Amazon Bedrock Gateway（预览） | 选型分档明确 | 个人直连 → 中小团队单机代理（严守官方 API/团队计划 ToS）→ 对外多租户高可用集群 |
| **安全与观测标准** | OWASP Top 10 for Agentic Applications (2026)、OpenTelemetry GenAI Semantic Conventions（Development） | 行业通用参考 | Fail-Closed 策略引擎 + 单调污点追踪 + `gen_ai.*` 统一 Span 与成本账本 |
| **长时自治编码实践快照** | Claude Code（2026-08 Auto mode 实验；2026-12 长时会话最佳实践：`/doctor prompt-audit`、`.claude/hooks/on-stop.sh` `exit 2`、`Network secrets`、`Projects` Beta、`REVIEW.md`） | 2026-12 产品实践坐标（具体命令/Beta 形态易变） | 提炼跨代定律：提示词衰减审计、概率分类器 ≠ 安全边界、跨形态策略漂移靠远端 CI/`CODEOWNERS` 兜底、Review-Fix 回路须硬封顶 |

---

## E.2 多模型异构对抗评审工作法（Triad Adversarial Review）

在研发核心安全策略、持久化存储、并发锁与协议解析代码时，**同模型自审天然存在盲区**：哪怕新开对话窗口让同一款模型“扮演严格架构师审查自己刚写的代码”，底层仍共享相同训练分布与偏好，很容易放过隐蔽的竞态与编码碰撞，只给出客套点评。

**异构对抗评审（Triad Adversarial Review）**是一种面向人类工程师与研发团队的**人机协同审稿/审码工作法**（而非线上多 Agent 自动运行架构），通过把不同训练谱系的前沿模型/编码代理（例如 **Gemini + Claude + Codex**）摆上同一张盲审桌，用彼此不同的推理侧重击穿单模型盲区：

1. **并行只读盲审（Parallel Read-Only Blind Review）**：将待审 Diff、关联源码与核心不变量并行分发给三方。所有评审者一律只读、绝不改代码，且**彼此看不见其他评审者的意见**，避免首位发言者锚定全场。
2. **严苛证据契约（零客套格式）**：每条问题必须同时给出 **`file:line` 精确锚点 + 可复现反例输入 + 严重级别（P0 / P1 / P2）+ 最小修复思路**。拒收拿不出具体反例的泛泛担忧。
3. **窄化分歧表决（`A / B + 一句话硬理由`）**：对于确定性缺陷有反例就直接修；遇到架构权衡（如向后兼容 vs 破坏性清理），严禁放任多模型连续辩论消耗上下文，由人类或主协调者收敛为干净的二选一命题限时定音。
4. **硬终止条件与人工终裁出口**：定点复审最多 **2–3 轮**并设明确评审预算上限；带实证的 P0/P1 `NO-GO` 可阻断合并，但达到轮次/预算上限仍未全票收敛或出现无反例误报时，**立即交由人类工程师终裁**，防止陷入无限拉锯。

### 为什么单模型自审容易放过“跨编码碰撞”

以本书事件库升级过程中遇到的一次真实边界问题为例：当把事件日志文件名从旧版编码迁移到大小写不敏感磁盘安全的 `hex` 编码时，单模型自查多次均认为“两种编码互不干扰”，而异构盲审直接给出了精确反例——`base64url("wO4") === hex("Ѐ") === "d080"`。如果不加版本互斥前缀（`v2.`），两个毫不相干的会话就会写进同一个磁盘文件。类似地，异构盲审还抓出了混合检索中的二次 ACL 过滤导致合法文档丢失词法召回的隐藏回归（见 [cases/acl-double-filter/](../code-examples/cases/acl-double-filter/README.md)）。

**投入边界（工程经验）**：异构对抗评审消耗多倍算力，只适合用在**安全策略、持久化账本、并发锁、网关/协议解析与关键架构决策**上；日常改文案、补注释或小需求不必动用。
