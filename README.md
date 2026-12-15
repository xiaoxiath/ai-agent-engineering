# 《AI Agent 工程（第 2 版 / 2026）：从 Model + Harness 到生产级控制面》

> **AI Agent Engineering (2nd Edition, 2026): From Model + Harness to Production Control Planes**

[![CI](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml)
[![Online Book](https://img.shields.io/badge/Read_Online-GitHub_Pages-2563eb.svg)](https://xiaoxiath.github.io/ai-agent-engineering/)
[![Release](https://img.shields.io/github/v/release/xiaoxiath/ai-agent-engineering?label=PDF%20%2F%20HTML)](https://github.com/xiaoxiath/ai-agent-engineering/releases)
[![Book License: CC BY-NC-SA 4.0](https://img.shields.io/badge/Book_License-CC%20BY--NC--SA%204.0-lightgrey.svg)](LICENSE)
[![Code License: MIT](https://img.shields.io/badge/Code_License-MIT-green.svg)](code-examples/LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-brightgreen.svg)](code-examples/package.json)

一本面向一线软件工程师与架构师的 **AI Agent 生产工程开源电子书**（旧版归档于 tag `v1-2026-03`）。全书围绕核心公式展开：

$$\text{Production Agent System} = \text{Model} + \text{Harness} + \text{Control Plane}$$

![生产级 Agent 三层解耦架构](assets/diagrams/ch01-three-layer-architecture.svg)

## 本书特点

- **体系精炼**：共 **6 大部分 15 章 + 4 篇附录**，覆盖单会话 Harness 与运行中引导、上下文与工具、隔离与持久执行、安全评测、模型网关与 Agent 上云平台，以及开放协议栈与端到端案例；穿插作者「一线手记」与章末动手练习。
- **图解优先**：全书配齐 **42 张原生矢量 SVG 图**（存放于 `assets/diagrams/`，静态加载并兼顾 GitHub 亮/暗主题），正文只保留最核心的接口与契约摘录。
- **严守出处**：所有论文结论、协议版本与基准数据均附一手公开链接（汇总于[附录 B](appendix/appendix-b-references.md)），时效性参数统一收拢在各章「2026 生态版本快照」；开篇故障场景为教学合成案例，工程经验与架构推断均在正文显式标注。
- **代码可实测**：[code-examples/](code-examples/README.md) 提供 15,000+ 行零第三方运行时依赖的 TypeScript 参考 Harness、**51 项自动化测试**（含文档级 ACL 预过滤与 IDF 隔离、运行中引导双队列、跨进程文件锁事件溯源与跨会话幂等账本、真实 loopback HTTP MCP Server、双上游 SSE 原生透传模型网关、4 个离线端到端案例与一键接真实模型的 `demo:live`）、`local-first-assistant/` 个人助理模板及可选 PostgreSQL 17 持久执行建表脚本。（离线测试与演示默认使用确定性 `ScriptedModelProvider` 保证可复现；填入 `OPENAI_API_KEY` 即可通过 `npm run demo:live` 接入真实兼容接口，远端 MicroVM 与分布式集群需按接口对接外部基础设施。）

---

## 全书目录

先读 [序言（Keith）](PREFACE.md)，完整章节与附录索引见 [SUMMARY.md](SUMMARY.md)。

| 部分 | 章节 | 解决的核心工程问题 |
|---|---|---|
| **第 1 部分：第一性原理与 Harness** | [第 1 章](chapters/part-01-foundations/ch01-model-plus-harness.md) – [第 2 章](chapters/part-01-foundations/ch02-minimal-agent-loop.md) | 何时该用 Workflow 而非 Agent？如何写出克制、防死循环、靠 Hook 扩展的最小内核？ |
| **第 2 部分：上下文、工具、记忆与沙箱** | [第 3 章](chapters/part-02-context-tools-execution/ch03-context-and-kv-cache.md) – [第 6 章](chapters/part-02-context-tools-execution/ch06-sandbox-and-isolation.md) | 如何对抗 Context Rot 并保住 KV Cache 命中率？如何用 ACI、Code Mode 与 `SKILL.md` 治理工具膨胀？文件系统、混合检索与 MicroVM 沙箱如何分工？ |
| **第 3 部分：编排、控制面与持久执行** | [第 7 章](chapters/part-03-orchestration-runtime/ch07-multi-agent-and-worktrees.md) – [第 8 章](chapters/part-03-orchestration-runtime/ch08-control-plane-and-durability.md) | 并行写入 Multi-Agent 为何极易翻车？如何用只读 Subagent 与 Git Worktree 隔离？如何借事件溯源、幂等日志与持久执行引擎扛过崩溃与人工审批？ |
| **第 4 部分：安全与最小代理权** | [第 9 章](chapters/part-04-security-trust/ch09-security-and-least-agency.md) | 面对 OWASP Agentic Top 10 (2026)、致命三要素与 MCP Tool Poisoning，如何用信息流隔离、工具指纹固定与策略引擎守住边界？ |
| **第 5 部分：评估、观测与生产基础设施平台** | [第 10 章](chapters/part-05-eval-observability/ch10-evals-and-benchmarks.md) – [第 12 章](chapters/part-05-eval-observability/ch12-production-platform.md) | 如何用终态 Grader、`pass@k` 与 `pass^k` 驯服随机性？如何接入 OTel 管住平方级账单？中小团队到多租户如何落地模型网关（中转代理）、Agent 上云与 Harness 灰度发布？ |
| **第 6 部分：开放协议栈与实战案例** | [第 13 章](chapters/part-06-protocols-cases/ch13-open-protocol-stack.md) – [第 15 章](chapters/part-06-protocols-cases/ch15-case-browser-and-enterprise.md) | MCP `2026-07-28`、A2A、ACP、AG-UI 与 A2UI 如何协同？Coding、Browser/Computer-Use 与企业交易型 Agent 如何组装上线？ |

### 推荐阅读路线

- **首次构建 Agent 的研发工程师**：第 1–4 章 → 第 6 章 → 第 10 章 → 第 14 章（先跑通可验证的单会话与引导闭环）。
- **准备推上生产环境的架构师**：第 3 章 → 第 6 章 → 第 8–12 章（持久执行、安全、评测、成本、模型网关、上云与灰度发布）→ [附录 C 检查清单](appendix/appendix-c-production-checklist.md)。
- **平台与协议集成团队**：第 4 章 → 第 7–8 章 → 第 12–13 章。
- **构建极简本地个人工程助理**：[序言](PREFACE.md) → 第 3 / 5 / 9 / 11 章 + [local-first-assistant 模板](code-examples/templates/local-first-assistant/AGENTS.md)。

---

## 阅读与运行

- **在线阅读站（推荐）**：访问 [xiaoxiath.github.io/ai-agent-engineering](https://xiaoxiath.github.io/ai-agent-engineering/)（带章节目录树、全书 `Cmd/Ctrl+K` 实时搜索、亮/暗主题与 42 张原生矢量图）。
- **离线电子书**：可直接在 [GitHub Releases](https://github.com/xiaoxiath/ai-agent-engineering/releases) 下载第 2 版**带侧边栏书签与目录页码的矢量 PDF** 及 **单文件离线 HTML**。
- **配套代码与本地构建**（仅需 **Node.js `>= 22`** 与 `git`，模块映射见[附录 A](appendix/appendix-a-reference-harness.md)）：

```bash
# 运行配套 TypeScript 参考工程与 51 项测试
cd code-examples && npm install
npm run typecheck       # 严格 TypeScript 类型检查
npm test                # 编译并运行全部 51 项单元、ACL、引导、安全加固、SSE 网关、HTTP MCP 与端到端测试
npm run demo:minimal    # 第 2 章零抽象 ~55 行最小 Agent 入门循环
npm run demo:coding     # 第 14 章 Coding Agent 闭环修复示例
npm run demo:enterprise # 第 15 章企业退款 HITL + 幂等恢复示例
npm run demo:mcp-lab    # 零 Mock 本地 HTTP MCP 服务端 + 重启恢复实验
npm run mcp:server      # 启动本地 127.0.0.1 HTTP MCP 服务端（默认只读）
# 可选：接入任意真实 OpenAI 兼容模型跑通只读工具闭环 + 成本核算
OPENAI_API_KEY="sk-..." npm run demo:live

# 在仓库根目录校验全书、导出电子书或构建静态阅读站
cd ..
node scripts/verify-book.mjs             # 校验源码摘录、链接、行号、42 张 SVG 与出处
node scripts/build-book.mjs              # 导出离线 HTML 与带目录书签的矢量 PDF 到 dist/（支持 --html-only）
node scripts/build-site.mjs              # 导出零依赖多页静态阅读站到 site-dist/
```

---

## 反馈与贡献

本书以开源电子书形式持续维护，欢迎提交阅读反馈、事实勘误与代码改进：

- **阅读反馈 / 勘误**：使用 [整章阅读反馈](.github/ISSUE_TEMPLATE/beta-reader-review.md) 或 [勘误与建议表单](.github/ISSUE_TEMPLATE/errata-and-feedback.yml) 开 Issue。
- **提交 PR**：请先阅读 [CONTRIBUTING.md](CONTRIBUTING.md)，确保新增事实附一手出处并通过 [CI 校验](.github/workflows/ci.yml)。

## 许可协议

书籍正文与图表采用 [CC BY-NC-SA 4.0](LICENSE)，配套代码 `code-examples/` 采用 [MIT](code-examples/LICENSE)。
