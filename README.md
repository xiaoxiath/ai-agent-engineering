# 《AI Agent 工程（第 2 版 / 2026）：从 Model + Harness 到生产级控制面》

> **AI Agent Engineering (v2.2, 2026): From Model + Harness to Production Control Planes** · **中文** | [English](./README.en.md)

[![CI](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml)
[![Online Book](https://img.shields.io/badge/Read_Online-GitHub_Pages-2563eb.svg)](https://xiaoxiath.github.io/ai-agent-engineering/)
[![Interactive Labs](https://img.shields.io/badge/Interactive_Labs-3_Browser_Sims-0f766e.svg)](https://xiaoxiath.github.io/ai-agent-engineering/labs/)
[![English Preview](https://img.shields.io/badge/English-Preview_Edition-4f46e5.svg)](https://xiaoxiath.github.io/ai-agent-engineering/en/)
[![Release](https://img.shields.io/github/v/release/xiaoxiath/ai-agent-engineering?label=PDF%20%2F%20HTML)](https://github.com/xiaoxiath/ai-agent-engineering/releases/tag/v2.2.2)
[![Book License: CC BY-NC-SA 4.0](https://img.shields.io/badge/Book_License-CC%20BY--NC--SA%204.0-lightgrey.svg)](LICENSE)
[![Code License: MIT](https://img.shields.io/badge/Code_License-MIT-green.svg)](code-examples/LICENSE)

一本面向一线软件工程师与架构师的 **AI Agent 生产工程开源书**（第 1 版归档于 tag `v1-2026-03`）。全书把原型脚本拆解为可验证的三层工程边界：

$$\text{Production Agent System} = \text{Model} + \text{Harness} + \text{Control Plane}$$

| 立即阅读 | 浏览器互动实验 | 离线与代码 |
|---|---|---|
| **[在线阅读站（推荐）](https://xiaoxiath.github.io/ai-agent-engineering/)**<br>16 章 + 5 篇附录 · `⌘K` 中英同义词全文检索 · 点击放大 46 张 SVG | **[3 个零后端互动实验室](https://xiaoxiath.github.io/ai-agent-engineering/labs/)**<br>KV Cache & 模型选型模拟器 · ACL RRF 实验室 · 轨迹回放器 | **[免费下载 v2.2 纯矢量 PDF](https://github.com/xiaoxiath/ai-agent-engineering/releases/tag/v2.2.2)**<br>**[English Preview (`/en/`)](https://xiaoxiath.github.io/ai-agent-engineering/en/)** |

![生产级 Agent 三层解耦架构](assets/diagrams/ch01-three-layer-architecture.svg)

---

## 60 秒本地验证（Node.js `>= 22`，零第三方运行时依赖）

```bash
git clone https://github.com/xiaoxiath/ai-agent-engineering.git
cd ai-agent-engineering/code-examples && npm install
npm test                  # 80 项单元、契约、云端生产守卫、交互竞态、UI 投影、ACL、安全加固、SSE 网关、HTTP MCP 与端到端测试
npm run test:conformance  # 12 项 Fail-Closed Harness 生产合规评分卡（12/12 PASS）
npm run eval:offline      # 20 题 × 5 次对照基准：同模型下 GuardedHarness vs NaiveLoop
npm run demo:interaction  # 第 14 章多端并发审批、浏览器接管 epoch、SecretRef 旁路与 Canvas 冲突演示
```

**同一批模型输出、不同 Harness 工程保护的离线对照结果**（`npm run eval:offline`，20 题 × 5 次 = 100 次运行；加 `--live` 可选探针接真实 API）：

| Harness 变体 | 总体 `pass^5` | Coding 闭环 | ACL 混合检索 | 企业 HITL 安全 | 长上下文压缩 |
|---|---:|---:|---:|---:|---:|
| `NaiveLoop`（无保护基线） | **20.0%** | 40% | 20% | 20% | 0% |
| `GuardedHarness`（本书 v2.1 参考实现） | **100.0%** | 100% | 100% | 100% | 100% |

> **为什么同模型差 80%？** 故障全部来自 Harness 边界而非模型智力：截断写入工具未拦截、ACL 后置过滤泄露密文与 IDF、污点外发绕过审批、压缩破坏工具调用配对或丢失污点标签。四个典型故障均配有独立最小复现工程，见 [code-examples/cases/](code-examples/cases/README.md)。

---

## 本书包含什么

- **系统化的三层工程体系**：**6 大部分 16 章 + 5 篇附录**（约 17 万汉字），覆盖单会话 Harness 与运行中双队列引导、KV Cache 与模型选型经济学（*Cost per Solved Task*）、ACI 与 `SKILL.md`、文件优先记忆与文档级 ACL 预过滤、MicroVM 沙箱、只读 Subagent 与 Git Worktree、事件溯源与跨会话幂等账本、OWASP Agentic Top 10 与致命三要素阻断、模型网关（含中小团队自托管代理取舍与合规边界）与 Agent 上云、MCP `2026-07-28` / A2A / ACP / AG-UI / A2UI 开放协议栈，以及人机交互工程（在场度×后果坐标系、可逆性兑换自主度、五大交互对象模型 IOM、UI 信息架构与聚合漏斗、6 类 Agent 交互方案与并发状态机）。
- **46 张原生矢量 SVG 架构图**：静态存放于 `assets/diagrams/`，亮/暗主题均清晰可读；在线阅读站支持点击任意架构图全屏放大，离线 PDF 纯矢量零位图嵌入。
- **一手出处与可复验代码**：正文 30 段精炼核心接口与守卫摘录由 CI 逐字节核对源码与行号；148 篇一手论文、协议规范与源码链接统一归档于[附录 B](appendix/appendix-b-references.md)；生态快照与多模型评审闭环收录于[附录 E](appendix/appendix-e-snapshots-and-triad.md)。
- **配套开源工程与模板**：[code-examples/](code-examples/README.md) 包含 **80 项自动化测试**、**12 项可复用于自有 Harness 的合规测试套件**、**4 个独立失败案例**、**5 套离线端到端实战**（含 44 行核心入门循环与多端交互竞态/视图投影演示）、一键接入真实兼容 API 的 `demo:live`、`local-first-assistant/` 个人助理模板，以及可选的 PostgreSQL 17 持久执行建表脚本。

---

## 全书目录

先读 [序言（Keith）](PREFACE.md)，完整章节与附录索引见 [SUMMARY.md](SUMMARY.md)。

| 部分 | 章节 | 解决的核心工程问题 |
|---|---|---|
| **第 1 部分：第一性原理与 Harness** | [第 1 章](chapters/part-01-foundations/ch01-model-plus-harness.md) – [第 2 章](chapters/part-01-foundations/ch02-minimal-agent-loop.md) | 何时用 Workflow 而非 Agent？如何写出防死循环、防截断写文件、支持双队列运行中引导的最小内核？ |
| **第 2 部分：上下文、工具、记忆与沙箱** | [第 3 章](chapters/part-02-context-tools-execution/ch03-context-and-kv-cache.md) – [第 6 章](chapters/part-02-context-tools-execution/ch06-sandbox-and-isolation.md) | 如何对抗 Context Rot 并保住 KV Cache 命中率？如何用 ACI、Code Mode 与 `SKILL.md` 治理工具膨胀？混合检索 ACL 预过滤与 MicroVM 沙箱如何落地？ |
| **第 3 部分：编排、控制面与持久执行** | [第 7 章](chapters/part-03-orchestration-runtime/ch07-multi-agent-and-worktrees.md) – [第 8 章](chapters/part-03-orchestration-runtime/ch08-control-plane-and-durability.md) | 并行写入 Multi-Agent 为何极易失控？只读 Subagent + Git Worktree 如何协作？如何借事件溯源、租约围栏与跨会话幂等账本扛过崩溃与人工审批？ |
| **第 4 部分：安全与最小代理权** | [第 9 章](chapters/part-04-security-trust/ch09-security-and-least-agency.md) | 面对 OWASP Agentic Top 10 (2026)、致命三要素与 MCP Tool Poisoning，如何用信息流隔离、单次绑定审批与工具指纹固定守住边界？ |
| **第 5 部分：评估、观测与生产基础设施平台** | [第 10 章](chapters/part-05-eval-observability/ch10-evals-and-benchmarks.md) – [第 12 章](chapters/part-05-eval-observability/ch12-production-platform.md) | 如何用终态 Grader、`pass@k`/`pass^k` 驯服随机性？如何算清 *Cost per Solved Task* 与四档模型选型？中小团队到多租户如何落地原生透传网关与 Agent 上云？ |
| **第 6 部分：开放协议、交互工程与实战案例** | [第 13 章](chapters/part-06-protocols-cases/ch13-open-protocol-stack.md) – [第 16 章](chapters/part-06-protocols-cases/ch16-case-browser-and-enterprise.md) | MCP `2026-07-28` / A2A / ACP / AG-UI / A2UI 如何协同？6 类 Agent 如何做好用户交互、UI 信息分层与并发接管？Coding、Browser 与企业交易型 Agent 如何组装上线？ |
| **附录 A – E** | [附录 A](appendix/appendix-a-reference-harness.md) – [附录 E](appendix/appendix-e-snapshots-and-triad.md) | 章节→源码→测试→命令索引、148 篇一手出处、生产上线检查清单、中英文术语表、生态快照与多模型对抗评审闭环 |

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
node scripts/verify-book.mjs   # 校验 30 段源码摘录、链接、行号、46 张 SVG 与 148 篇出处
node scripts/build-site.mjs    # 导出多页在线阅读站（含 /labs/ 与 /en/）到 site-dist/
node scripts/build-book.mjs    # 导出单文件离线 HTML 与带目录书签的纯矢量 PDF 到 dist/
```

---

## 反馈与贡献

本书以开源电子书形式持续维护，欢迎提交阅读反馈、失败案例、事实勘误与代码改进：

- **阅读反馈 / 勘误**：使用 [整章阅读反馈](.github/ISSUE_TEMPLATE/beta-reader-review.md) 或 [勘误与建议表单](.github/ISSUE_TEMPLATE/errata-and-feedback.yml) 开 Issue。
- **贡献失败案例或 PR**：请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，确保新增事实附一手出处并通过 [CI 校验](.github/workflows/ci.yml)。

## 许可协议

书籍正文与图表采用 [CC BY-NC-SA 4.0](LICENSE)，配套代码 `code-examples/` 采用 [MIT](code-examples/LICENSE)。
