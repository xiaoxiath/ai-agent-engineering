# 《AI Agent 工程（第 2 版 / 2026）：从 Model + Harness 到生产级控制面》

> **AI Agent Engineering (v2.3.0+, 2026): From Model + Harness to Production Control Planes** · **中文** | [English](./README.en.md)

[![CI](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml)
[![Online Book](https://img.shields.io/badge/Read_Online-GitHub_Pages-2563eb.svg)](https://xiaoxiath.github.io/ai-agent-engineering/)
[![Interactive Labs](https://img.shields.io/badge/Interactive_Labs-ZH_%26_EN_Sims-0f766e.svg)](https://xiaoxiath.github.io/ai-agent-engineering/labs/)
[![English Edition](https://img.shields.io/badge/English-Full_16_Chapters-4f46e5.svg)](https://xiaoxiath.github.io/ai-agent-engineering/en/)
[![Release](https://img.shields.io/github/v/release/xiaoxiath/ai-agent-engineering?label=PDF%20%2F%20HTML)](https://github.com/xiaoxiath/ai-agent-engineering/releases/tag/v2.3.0)
[![Book License: CC BY-NC-SA 4.0](https://img.shields.io/badge/Book_License-CC%20BY--NC--SA%204.0-lightgrey.svg)](LICENSE)
[![Code License: MIT](https://img.shields.io/badge/Code_License-MIT-green.svg)](code-examples/LICENSE)

一本写给一线软件工程师与架构师的 **AI Agent 生产工程开源书**（第 1 版归档于 tag `v1-2026-03`）。
**全书约 17 万汉字，先不用信它。下面三件事，在一台装了 Node.js `>= 22` 的机器上（或直接在浏览器里）几分钟内就能自己验完。**

## 先验 3 件事，再决定读不读

| # | 验什么 | 怎么验 | 你应该看到 |
|---|---|---|---|
| ① | 同样 20 道回归题，裸循环 vs 确定性 Harness 差多少 | `npm run eval:offline` | `NaiveLoop` **20.0%** vs `GuardedHarness` **100.0%**（`pass^5`，20 题 × 5 次） |
| ② | 书里写的每条防线，是否真有代码和对抗测试兜底 | `npm test` · `npm run test:conformance` | **85 项**测试全绿；Fail-Closed 合规评分卡 **12/12 PASS**（`INV-01`..`INV-12`） |
| ③ | 不装任何东西，能不能直接摸到关键机制 | 打开 **[/labs/](https://xiaoxiath.github.io/ai-agent-engineering/labs/)**（[EN](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/)） | 零后端浏览器实验：KV Cache 成本曲线、ACL 前置 / 后置过滤对比、`pass@k` vs `pass^k` 与轨迹回放 |

```bash
git clone https://github.com/xiaoxiath/ai-agent-engineering.git
cd ai-agent-engineering/code-examples && npm ci   # 零第三方运行时依赖，仅 typescript 与 @types/node 两个开发依赖
npm run eval:offline       # ① 20 题 × 5 次离线 Harness 对照基准（无需 API Key）
npm test                   # ② 85 项测试：云端生产守卫、交互竞态、UI 投影、ACL、安全加固、SSE 网关、HTTP MCP 与端到端
npm run test:conformance   # ② 12 项 Fail-Closed 合规不变量（INV-01..INV-12）
npm run demo:interaction   # 第 14 章多端并发审批、浏览器接管 epoch、SecretRef 旁路与 Canvas 冲突演示
```

| Harness 变体 | 总体 `pass^5` | Coding 闭环 | ACL 混合检索 | 企业 HITL 安全 | 长上下文压缩 |
|---|---:|---:|---:|---:|---:|
| `NaiveLoop`（无保护基线） | **20.0%** | 40% | 20% | 20% | 0% |
| `GuardedHarness`（本书参考实现） | **100.0%** | 100% | 100% | 100% | 100% |

> **这个 100% 应该怎么读？** 20 道题为作者构造的确定性回归夹具（包含脚本化模型输出、检索权限变体以及不调用模型的上下文压缩用例），基线刻意省略对应防线。它测的不是真实模型智力或线上故障率，而是**当已知四类生产故障出现时，Harness 边界能否确定性兜住**：截断输出里的写文件调用、ACL 后置过滤挤压召回与 BM25 语料污染、污点外发绕过审批、压缩打断工具配对。四类典型故障均有独立最小复现目录，见 [code-examples/cases/](code-examples/cases/README.md)；如需接真实 API 复跑探针，运行 `OPENAI_API_KEY=... npm run eval:live`。

### 为什么它不是一篇 AI 拼凑的长文

- **正文里的代码就是仓库里的代码**：30 段源码摘录由 `scripts/verify-book.mjs` 逐字节比对源文件和行号，只改代码不改书 CI 就会失败。
- **每条事实能追到出处**：各章末引用与[附录 B](appendix/appendix-b-references.md) 的 **150 篇**一手论文、协议规范和开源源码链接一一对应并由脚本校验；435 条相对链接和 71 处行号范围逐条核验。
- **每个数字由脚本算出**：章数、字数、SVG 数、TS 行数、测试数由 `computeBookStats()` 从仓库实时计算后写入在线站。
- **每次提交跑全链路门禁**：CI 依次执行 `typecheck` → 85 项测试 → 12 项合规 → 20 题基准 → 全书校验（含 46 张中文 SVG + 12 张英文 SVG 的严格 XML 合法性与 ≥10px 字号检查，以及中/英文全站与离线 HTML 构建）。
- **推断与实测分开标注**：凡标明“工程经验”“架构推断”“教学合成场景”的段落均明示非实测内容；生态快照与多模型对抗评审记录公开收录于[附录 E](appendix/appendix-e-snapshots-and-triad.md)。

| 在线阅读 | 浏览器互动实验（中 / 英） | 离线与国际入口 |
|---|---|---|
| **[在线阅读站（推荐，同步 `main` 150 篇出处）](https://xiaoxiath.github.io/ai-agent-engineering/)**<br>16 章 + 5 篇附录 · `⌘K` 中英同义词全文检索 · 点击放大 46 张 SVG | **[中文实验室 (`/labs/`)](https://xiaoxiath.github.io/ai-agent-engineering/labs/)**<br>**[English Labs (`/en/labs/`)](https://xiaoxiath.github.io/ai-agent-engineering/en/labs/)** | **[免费下载 v2.3.0 中 / 英文纯矢量 PDF](https://github.com/xiaoxiath/ai-agent-engineering/releases/tag/v2.3.0)**（148 篇出处快照）<br>**[English Concise Edition (`/en/`, 16 Ch)](https://xiaoxiath.github.io/ai-agent-engineering/en/)** |

---

## 全书在讲什么

全书把原型脚本拆解为可验证的三层工程边界：

$$\text{Production Agent System} = \text{Model} + \text{Harness} + \text{Control Plane}$$

![生产级 Agent 三层解耦架构](assets/diagrams/ch01-three-layer-architecture.svg)

- **系统化的三层工程体系**：**6 大部分 16 章 + 5 篇附录**（约 17 万汉字），覆盖单会话 Harness 与运行中双队列引导、KV Cache 与模型选型经济学（*Cost per Solved Task*）、ACI / `TaskQuotaGuard` 并发配额与 `SKILL.md`、文件优先记忆与文档级 ACL 预过滤、MicroVM 与执行域三分隔离、只读 Subagent 与 Git Worktree、事件溯源 / 跨会话幂等账本 / 写一次不可变回调、OWASP Agentic Top 10 与致命三要素阻断、原生透传模型网关（含 413 边界与中小团队自托管代理取舍）与 Agent 上云（含 K8s WarmPool 空闲节点整理器）、MCP `2026-07-28` / A2A / ACP / AG-UI / A2UI 开放协议栈，以及人机交互工程（在场度×后果坐标系、可逆性兑换自主度、五大交互对象模型 IOM、UI 信息架构与防欺骗投影、6 类 Agent 交互方案与并发状态机）。
- **46 张中文 + 12 张英文原生矢量 SVG 架构图**：静态存放于 `assets/diagrams/` 与 `assets/diagrams-en/`，亮/暗主题均清晰可读；在线阅读站支持点击任意架构图全屏放大，中/英文离线 PDF 均纯矢量零位图嵌入。
- **配套开源工程与模板**：[code-examples/](code-examples/README.md) 包含 **25,000+ 行**零第三方运行时依赖 TypeScript 参考工程、**85 项自动化测试**（含 14 项云端生产守卫测试与 13 项交互测试，覆盖 `H01`–`H26` 共 26 项不变量）、**12 项 Fail-Closed 合规测试套件**、**4 个独立失败案例**、**5 套离线端到端实战**（含 44 行核心入门循环与多端交互竞态/视图投影演示）、一键接入真实兼容 API 的 `demo:live`、`local-first-assistant/` 个人助理模板，以及可选的 PostgreSQL 17 持久执行建表脚本。

---

## 全书目录

先读 [序言（Keith）](PREFACE.md)，完整章节与附录索引见 [SUMMARY.md](SUMMARY.md)。

| 部分 | 章节 | 解决的核心工程问题 |
|---|---|---|
| **第 1 部分：第一性原理与 Harness** | [第 1 章](chapters/part-01-foundations/ch01-model-plus-harness.md) – [第 2 章](chapters/part-01-foundations/ch02-minimal-agent-loop.md) | 何时用 Workflow 而非 Agent？如何写出防死循环、防截断写文件、支持双队列运行中引导的最小内核？ |
| **第 2 部分：上下文、工具、记忆与沙箱** | [第 3 章](chapters/part-02-context-tools-execution/ch03-context-and-kv-cache.md) – [第 6 章](chapters/part-02-context-tools-execution/ch06-sandbox-and-isolation.md) | 如何对抗 Context Rot 并保住 KV Cache 命中率？如何用 ACI、`TaskQuotaGuard`、Code Mode 与 `SKILL.md` 治理工具膨胀？混合检索 ACL 预过滤与执行域三分隔离/MicroVM 沙箱如何落地？ |
| **第 3 部分：编排、控制面与持久执行** | [第 7 章](chapters/part-03-orchestration-runtime/ch07-multi-agent-and-worktrees.md) – [第 8 章](chapters/part-03-orchestration-runtime/ch08-control-plane-and-durability.md) | 并行写入 Multi-Agent 为何极易失控？只读 Subagent + Git Worktree 如何协作？如何借事件溯源、租约围栏、跨会话幂等账本与写一次不可变回调扛过崩溃与并发收尾？ |
| **第 4 部分：安全与最小代理权** | [第 9 章](chapters/part-04-security-trust/ch09-security-and-least-agency.md) | 面对 OWASP Agentic Top 10 (2026)、致命三要素与 MCP Tool Poisoning，如何用信息流隔离、单次绑定审批与工具指纹固定守住边界？ |
| **第 5 部分：评估、观测与生产基础设施平台** | [第 10 章](chapters/part-05-eval-observability/ch10-evals-and-benchmarks.md) – [第 12 章](chapters/part-05-eval-observability/ch12-production-platform.md) | 如何用终态 Grader、`pass@k`/`pass^k` 驯服随机性？如何算清 *Cost per Solved Task* 与四档模型选型？如何落地原生透传网关、413 边界、WarmPool 空闲整理器与 Agent 上云？ |
| **第 6 部分：开放协议、交互工程与实战案例** | [第 13 章](chapters/part-06-protocols-cases/ch13-open-protocol-stack.md) – [第 16 章](chapters/part-06-protocols-cases/ch16-case-browser-and-enterprise.md) | MCP `2026-07-28` / A2A / ACP / AG-UI / A2UI 如何协同？6 类 Agent 如何做好用户交互、UI 防欺骗投影与并发接管？Coding、Browser 与企业交易型 Agent 如何组装上线？ |
| **附录 A – E** | [附录 A](appendix/appendix-a-reference-harness.md) – [附录 E](appendix/appendix-e-snapshots-and-triad.md) | 章节→源码→测试→命令索引、150 篇一手出处、生产上线检查清单、中英文术语表、生态快照与多模型对抗评审闭环 |

### 按角色推荐阅读路线

- **首次构建 Agent 的研发工程师**：第 1–4 章 → 第 6 章 → 第 10 章 → 第 14–15 章（先跑通可验证的单会话与人机交互闭环）。
- **准备推上生产环境的架构师**：第 3 章 → 第 6 章 → 第 8–12 章 → 第 14 章（持久执行、安全、评测、模型选型与成本、网关、上云与交互控制回路）→ [附录 C 检查清单](appendix/appendix-c-production-checklist.md)。
- **平台与协议集成团队**：第 4 章 → 第 7–8 章 → 第 12–14 章 + [12 项合规测试套件](code-examples/src/conformance/harness-conformance.ts)。
- **构建极简本地个人工程助理**：[序言](PREFACE.md) → 第 3 / 5 / 9 / 11 章 + [local-first-assistant 模板](code-examples/templates/local-first-assistant/AGENTS.md)。

---

## 更多常用命令

```bash
# 在 code-examples/ 中运行端到端演示与本地 MCP 实验
cd code-examples
npm run typecheck         # 严格 TypeScript 类型检查
npm run demo:minimal      # 第 2 章 44 行核心零抽象入门循环
npm run demo:interaction  # 第 14 章多端审批、浏览器接管 epoch、SecretRef 与 Canvas 冲突演示
npm run demo:coding       # 第 15 章 Coding Agent（串联 EventStore + PolicyHook + 3-trial Eval）
npm run demo:enterprise   # 第 16 章企业退款 HITL + 跨实例幂等恢复
npm run demo:mcp-lab      # 零 Mock 本地 HTTP MCP 服务端重启 + 安全暂存区审批实验
npm run mcp:server        # 启动本机 127.0.0.1 HTTP MCP 服务端（默认只读）
OPENAI_API_KEY="sk-..." npm run demo:live  # 可选：接入真实 OpenAI 兼容模型

# 在仓库根目录校验全书、构建静态阅读站或导出离线电子书
cd ..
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
