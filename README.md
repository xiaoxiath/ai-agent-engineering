# 《AI Agent 工程（第 2 版 / 2026）：从 Model + Harness 到生产级控制面》

> **AI Agent Engineering (v2.3.1, 2026): From Model + Harness to Production Control Planes** · **中文** | [English](./README.en.md)

[![CI](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml)
[![Online Book](https://img.shields.io/badge/Read_Online-GitHub_Pages-2563eb.svg)](https://xiaoxiath.github.io/ai-agent-engineering/)
[![Interactive Labs](https://img.shields.io/badge/Interactive_Labs-ZH_%26_EN_Sims-0f766e.svg)](https://xiaoxiath.github.io/ai-agent-engineering/labs/)
[![English Edition](https://img.shields.io/badge/English-Full_16_Chapters-4f46e5.svg)](https://xiaoxiath.github.io/ai-agent-engineering/en/)
[![Release](https://img.shields.io/github/v/release/xiaoxiath/ai-agent-engineering?label=PDF%20%2F%20HTML)](https://github.com/xiaoxiath/ai-agent-engineering/releases/tag/v2.3.1)
[![Book License: CC BY-NC-SA 4.0](https://img.shields.io/badge/Book_License-CC%20BY--NC--SA%204.0-lightgrey.svg)](LICENSE)
[![Code License: MIT](https://img.shields.io/badge/Code_License-MIT-green.svg)](code-examples/LICENSE)

一本写给一线软件工程师与架构师的 **AI Agent 生产工程开源书**（第 1 版归档于 tag `v1-2026-03`）。全书把原型脚本拆解为可验证、可观测、可恢复的三层工程边界：

$$\text{Production Agent System} = \text{Model} + \text{Harness} + \text{Control Plane}$$

| 在线阅读 | 浏览器互动实验室（中 / 英） | 离线 PDF 与英文全本 |
|---|---|---|
| **[在线阅读站（推荐）](https://xiaoxiath.github.io/ai-agent-engineering/)**<br>16 章 + 5 篇附录 · `⌘K` 中英同义词全文检索 · 点击放大 46 张 SVG | **[中文实验室 (`/labs/`)](https://xiaoxiath.github.io/ai-agent-engineering/labs/)**<br>**[English Labs (`/en/labs/`)](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/)** | **[免费下载 v2.3.1 中 / 英文纯矢量 PDF](https://github.com/xiaoxiath/ai-agent-engineering/releases/tag/v2.3.1)**<br>**[English Concise Edition (`/en/`, 16 Ch)](https://xiaoxiath.github.io/ai-agent-engineering/en/)** |

![生产级 Agent 三层解耦架构](assets/diagrams/ch01-three-layer-architecture.svg)

## 本书亮点

- **系统化的生产工程体系**：**6 大部分 16 章 + 5 篇附录**（约 17 万汉字），涵盖单会话 Harness 内核与双队列运行中引导、KV Cache 前缀稳定与模型选型经济学（*Cost per Solved Task*）、ACI / `TaskQuotaGuard` / `SKILL.md`、文件优先记忆与文档级 ACL 混合检索、MicroVM 与执行域三分隔离、只读 Subagent 与 Git Worktree、事件溯源与跨会话幂等账本、OWASP Agentic Top 10 与致命三要素阻断、原生透传模型网关与云端沙箱调度、MCP `2026-07-28` / A2A / ACP / AG-UI / A2UI 开放协议栈，以及人机交互工程（在场度 × 后果坐标系、五大交互对象模型 IOM、UI 防欺骗视图投影与 6 类交互形态）。
- **46 张中文 + 12 张英文原生矢量 SVG 架构图**：静态存放于 `assets/diagrams/` 与 `assets/diagrams-en/`，亮/暗主题均清晰可读；在线阅读站支持点击全屏放大，中 / 英文离线 PDF 均纯矢量零位图嵌入。
- **正文、源码与一手出处持续同步**：正文 30 段源码摘录由 `scripts/verify-book.mjs` 逐字节核对源文件与行号；[附录 B](appendix/appendix-b-references.md) 收录 **150 篇**一手论文、协议规范与开源源码链接并与各章末引用 1:1 校验；435 条中文相对链接、370 条英文相对链接与 71 处行号范围全部纳入 CI 门禁；实测数据、工程经验与架构推断分层标注，生态快照与多模型对抗评审记录收录于[附录 E](appendix/appendix-e-snapshots-and-triad.md)。
- **零第三方运行时依赖的 TypeScript 参考工程**：[code-examples/](code-examples/README.md) 包含 **25,000+ 行**严格类型实现、**85 项自动化测试**（含云端生产守卫与覆盖 `H01`–`H26` 的交互竞态测试）、**12 项 Fail-Closed 合规套件**、**4 个独立生产故障最小复现**、**5 套离线端到端实战**、`local-first-assistant/` 模板及可选 PostgreSQL 17 建表脚本。

---

## 全书目录

先读 [序言（Keith）](PREFACE.md)，完整章节与附录索引见 [SUMMARY.md](SUMMARY.md)。

| 部分 | 章节 | 解决的核心工程问题 |
|---|---|---|
| **第 1 部分：第一性原理与 Harness** | [第 1 章](chapters/part-01-foundations/ch01-model-plus-harness.md) – [第 2 章](chapters/part-01-foundations/ch02-minimal-agent-loop.md) | 何时用 Workflow 而非 Agent？如何写出防死循环、防截断写文件、支持双队列运行中引导与有界 Stop Hook 的最小内核？ |
| **第 2 部分：上下文、工具、记忆与沙箱** | [第 3 章](chapters/part-02-context-tools-execution/ch03-context-and-kv-cache.md) – [第 6 章](chapters/part-02-context-tools-execution/ch06-sandbox-and-isolation.md) | 如何对抗 Context Rot 并保住 KV Cache 命中率？如何用 ACI、`TaskQuotaGuard`、Code Mode 与 `SKILL.md` 治理工具膨胀？混合检索 ACL 预过滤与执行域三分隔离 / MicroVM 沙箱如何落地？ |
| **第 3 部分：编排、控制面与持久执行** | [第 7 章](chapters/part-03-orchestration-runtime/ch07-multi-agent-and-worktrees.md) – [第 8 章](chapters/part-03-orchestration-runtime/ch08-control-plane-and-durability.md) | 并行写入 Multi-Agent 为何极易失控？只读 Subagent + Git Worktree 如何协作？如何借事件溯源、租约围栏、跨会话幂等账本与写一次不可变回调扛过崩溃与并发收尾？ |
| **第 4 部分：安全与最小代理权** | [第 9 章](chapters/part-04-security-trust/ch09-security-and-least-agency.md) | 面对 OWASP Agentic Top 10 (2026)、审批疲劳、致命三要素与 MCP Tool Poisoning，如何用信息流隔离、单次绑定审批、跨端策略校验与工具指纹固定守住边界？ |
| **第 5 部分：评估、观测与生产基础设施平台** | [第 10 章](chapters/part-05-eval-observability/ch10-evals-and-benchmarks.md) – [第 12 章](chapters/part-05-eval-observability/ch12-production-platform.md) | 如何用终态 Grader、`pass@k`/`pass^k` 驯服随机性？如何算清 *Cost per Solved Task* 与四档模型选型？如何落地原生透传网关、413 边界、WarmPool 空闲整理器与 Agent 上云？ |
| **第 6 部分：开放协议、交互工程与实战案例** | [第 13 章](chapters/part-06-protocols-cases/ch13-open-protocol-stack.md) – [第 16 章](chapters/part-06-protocols-cases/ch16-case-browser-and-enterprise.md) | MCP `2026-07-28` / A2A / ACP / AG-UI / A2UI 如何协同？6 类 Agent 如何做好用户交互、UI 防欺骗投影与并发接管？Coding、Browser 与企业交易型 Agent 如何组装上线？ |
| **附录 A – E** | [附录 A](appendix/appendix-a-reference-harness.md) – [附录 E](appendix/appendix-e-snapshots-and-triad.md) | 章节→源码→测试→命令索引、150 篇一手出处、生产上线检查清单、中英文术语表、生态快照与多模型对抗评审闭环 |

### 按角色推荐阅读路线

- **首次构建 Agent 的研发工程师**：第 1–4 章 → 第 6 章 → 第 10 章 → 第 14–15 章（先跑通可验证的单会话与人机交互闭环）。
- **准备推上生产环境的架构师**：第 3 章 → 第 6 章 → 第 8–12 章 → 第 14 章（持久执行、安全、评测、模型选型与成本、网关、上云与交互控制回路）→ [附录 C 检查清单](appendix/appendix-c-production-checklist.md)。
- **平台与协议集成团队**：第 4 章 → 第 7–8 章 → 第 12–14 章 + [12 项合规测试套件](code-examples/src/conformance/harness-conformance.ts)。
- **构建极简本地个人工程助理**：[序言](PREFACE.md) → 第 3 / 5 / 9 / 11 章 + [local-first-assistant 模板](code-examples/templates/local-first-assistant/AGENTS.md)。

---

## 配套参考工程与本地运行

在装有 Node.js `>= 22` 的机器上无需 API Key 即可运行全部测试、合规套件、故障最小复现与离线端到端实战（零第三方运行时依赖，仅含 `typescript` 与 `@types/node` 开发依赖）：

```bash
git clone https://github.com/xiaoxiath/ai-agent-engineering.git
cd ai-agent-engineering/code-examples && npm ci

# 测试、合规套件与离线回归对照
npm run typecheck         # 严格 TypeScript 类型检查
npm test                  # 85 项自动化测试（云端守卫、交互竞态、UI 投影、ACL、SSE 网关、HTTP MCP 等）
npm run test:conformance  # 12 项 Fail-Closed 合规不变量评分卡（INV-01..INV-12）
npm run eval:offline      # 20 题 × 5 次离线回归夹具对照（NaiveLoop 20.0% vs GuardedHarness 100.0%）

# 端到端演示与可选真模型探针
npm run demo:minimal      # 第 2 章 44 行核心零抽象入门循环
npm run demo:interaction  # 第 14 章多端审批、浏览器接管 epoch、SecretRef 与 Canvas 冲突演示
npm run demo:coding       # 第 15 章 Coding Agent（串联 EventStore + PolicyHook + 3-trial Eval）
npm run demo:enterprise   # 第 16 章企业退款 HITL + 跨实例幂等恢复
npm run demo:mcp-lab      # 零 Mock 本地 HTTP MCP 服务端重启 + 安全暂存区审批实验
OPENAI_API_KEY="sk-..." npm run demo:live  # 可选：接入真实 OpenAI 兼容模型（另有 npm run eval:live）
```

### 离线回归对照与独立故障复现

[code-examples/cases/](code-examples/cases/README.md) 将书中四类高频生产故障拆成可单独运行的最小复现目录：`truncated-write-tool`（截断输出执行写工具）、`acl-double-filter`（ACL 后置过滤挤压召回与 BM25 语料污染）、`cache-ttl-underbilling`（整数计费与缺失遥测静默漏计）与 `tainted-checkpoint-replay`（跨租户污点与崩溃恢复对账）。在 `npm run eval:offline` 的 20 道确定性回归夹具（测 Harness 边界防线而非真实模型智力）中，裸基线与参考实现对照如下：

| Harness 变体 | 总体 `pass^5` | Coding 闭环 | ACL 混合检索 | 企业 HITL 安全 | 长上下文压缩 |
|---|---:|---:|---:|---:|---:|
| `NaiveLoop`（无保护基线） | **20.0%** | 40% | 20% | 20% | 0% |
| `GuardedHarness`（本书参考实现） | **100.0%** | 100% | 100% | 100% | 100% |

### 全书校验与本地构建

```bash
# 在仓库根目录执行
node scripts/verify-book.mjs          # 校验 30 段源码摘录、中英文链接、行号、46+12 张 SVG 与 150 篇出处
node scripts/build-site.mjs           # 导出多页在线阅读站（含 16 章中/英文站、/labs/ 与 /en/labs/）到 site-dist/
node scripts/build-book.mjs           # 导出中文单文件离线 HTML 与纯矢量 PDF 到 dist/
node scripts/build-book.mjs --lang en # 导出英文 16 章精编版离线 HTML 与纯矢量 PDF 到 dist/
```

---

## 反馈与贡献

本书以开源电子书形式持续维护，欢迎提交阅读反馈、失败案例、事实勘误与代码改进：

- **阅读反馈 / 勘误**：使用 [整章阅读反馈](.github/ISSUE_TEMPLATE/beta-reader-review.md) 或 [勘误与建议表单](.github/ISSUE_TEMPLATE/errata-and-feedback.yml) 开 Issue。
- **贡献失败案例或 PR**：请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，确保新增事实附一手出处并通过 [CI 校验](.github/workflows/ci.yml)。

## 许可协议

书籍正文与图表采用 [CC BY-NC-SA 4.0](LICENSE)，配套代码 `code-examples/` 采用 [MIT](code-examples/LICENSE)。
