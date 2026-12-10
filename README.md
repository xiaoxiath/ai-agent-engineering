# 《AI Agent 工程（第 2 版 / 2026）：从 Model + Harness 到生产级控制面》

> **AI Agent Engineering (2nd Edition, 2026): From Model + Harness to Production Control Planes**

[![CI](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml/badge.svg)](https://github.com/xiaoxiath/ai-agent-engineering/actions/workflows/ci.yml)
[![License: CC BY-NC-SA 4.0](https://img.shields.io/badge/Book_License-CC%20BY--NC--SA%204.0-lightgrey.svg)](LICENSE)
[![Code License: MIT](https://img.shields.io/badge/Code_License-MIT-green.svg)](code-examples/LICENSE)
[![TypeScript](https://img.shields.io/badge/Reference_Code-TypeScript_Strict-blue.svg)](code-examples/README.md)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-brightgreen.svg)](code-examples/package.json)

一本写给一线软件工程师与架构师的 **AI Agent 生产工程指南**。全书围绕 2026 年底业界沉淀下来的核心公式展开：

$$\text{Production Agent System} = \text{Model} + \text{Harness} + \text{Control Plane}$$

![生产级 Agent 三层解耦架构](assets/diagrams/ch01-three-layer-architecture.svg)

> **关于第 2 版全面重写（2026-12）**：
> 仓库旧版（已打标签归档于 `v1-2026-03`）写于 2026 年初，沿用了大量 2024–2025 年的概念分类（如 27 章百科体量、虚构架构分层、过时框架对比及未实现的占位代码）。第 2 版从零彻底重写，精炼为 **6 大部分 14 章 + 4 篇附录**，并恪守四条出版级写作准则：
> 1. **严守出处**：书中涉及的每项论文结论、基准数据、协议规范版本、安全清单与计费倍率均来自可查证的一手公开文献，章末附规范 URL；凡属工程经验与架构推断均显式标明，杜绝拍脑袋数字。
> 2. **清晰、生动、能学会**：用真实踩坑现场引出原理，讲透因果与失效边界，不堆砌空洞概念。
> 3. **图解优先 + 36 张出版级高清矢量 SVG 图**：全书配齐 **36 张统一视觉规范的原生矢量 SVG 图**（覆盖架构图、流程图、时序图、状态机图与经济学对比图，统一存放于 `assets/diagrams/`），**100% 原生静态加载、不依赖第三方渲染 iframe**，并采用不透明浅色圆角画布兼顾 GitHub 亮/暗双主题阅读体验。
> 4. **源码收口 + 零 Mock 本地实测**：正文践行「**图解优先 + 源码收口**」阅读设计——只保留最关键的核心接口与契约摘录，全书穿插作者「一线手记」（含第 7 章独立实战协议），每章配有「2026 生态版本快照」与绑定实测代码的动手练习；完整可运行的零第三方运行时依赖 TypeScript 参考 Harness、**27 项自动化测试**（含真实 loopback HTTP MCP Server、SSE/Accept 互通、写前意图崩溃恢复、跨工作区隔离、服务端单次绑定授权、真实子进程重启持久化与 3 个端到端案例）、开箱即用的 `local-first-assistant/` 本地 Markdown 个人助理模板，以及可选的 PostgreSQL 17 持久执行建表脚本（`infra/docker-compose.yml` + `schema.sql` + `02-init-app-role.sh`）统一集中在 [code-examples/](code-examples/README.md) 中，严格通过 `tsc --noEmit` 与全量回归。（注：涉及网络隔离的远端 MicroVM 沙箱、分布式集群与在线真实 LLM 的生产集成仍需按接口对接外部基础设施。）

---

## 写作约定与出处说明

- **序言与一线手记**：全书 [序言（Keith）](PREFACE.md) 与各章穿插的「一线手记」均源自作者 2026 年真实工程实测与开源源码精读（已做彻底脱敏）。
- **开篇“踩坑现场”定位**：各章开篇的故障故事均为浓缩自常见生产故障模式的**教学合成场景**，旨在快速建立问题直觉，并非某单一公司的公开事故报告。
- **一手出处与版本快照解耦**：书中所有论文结论、协议规范版本、基准数据与开源项目均附可查证的一手公开链接（汇总见[附录 B](appendix/appendix-b-references.md)）；时效性强的版本号与计费参数统一收拢进各章「2026 生态版本快照」信息框，与长青工程原则分离。
- **经验与推断显式标注**：凡属缺乏公开基准支撑的工程经验值、架构权衡或趋势判断，正文均显式标注「工程经验」或「架构推断」，与一手实证数据严格区分。

---

## 全书全景

| 部分 | 章节 | 解决的核心工程问题 |
|---|---|---|
| **第 1 部分：第一性原理与 Harness** | [第 1 章](chapters/part-01-foundations/ch01-model-plus-harness.md) – [第 2 章](chapters/part-01-foundations/ch02-minimal-agent-loop.md) | 什么时候该用 Workflow 而非 Agent？如何写出克制、防死循环、靠 Hook 扩展的最小 Agent 内核？ |
| **第 2 部分：上下文、工具、记忆与沙箱** | [第 3 章](chapters/part-02-context-tools-execution/ch03-context-and-kv-cache.md) – [第 6 章](chapters/part-02-context-tools-execution/ch06-sandbox-and-isolation.md) | 如何对抗 Context Rot 并保住 KV Cache 命中率？如何用 ACI、Code Mode 与 `SKILL.md` 破解工具膨胀？文件系统与混合检索如何分工？为什么生产执行需要 MicroVM 沙箱？ |
| **第 3 部分：编排、控制面与持久执行** | [第 7 章](chapters/part-03-orchestration-runtime/ch07-multi-agent-and-worktrees.md) – [第 8 章](chapters/part-03-orchestration-runtime/ch08-control-plane-and-durability.md) | 为什么并行写入 Multi-Agent 极易翻车？如何用只读 Subagent 与 Git Worktree 隔离？长程任务如何借助事件溯源、幂等日志与持久执行引擎（Temporal / Restate / DBOS）扛过崩溃与人工审批？ |
| **第 4 部分：安全与最小代理权** | [第 9 章](chapters/part-04-security-trust/ch09-security-and-least-agency.md) | 面对 OWASP Agentic Top 10 (2026)、致命三要素（Lethal Trifecta）与 MCP Tool Poisoning，如何用 CaMeL 信息流思想、工具指纹固定与策略引擎筑牢防线？ |
| **第 5 部分：评估、观测与经济学** | [第 10 章](chapters/part-05-eval-observability/ch10-evals-and-benchmarks.md) – [第 11 章](chapters/part-05-eval-observability/ch11-observability-and-economics.md) | 如何用终态 Grader、`pass@k` 与 `pass^k` 驯服随机性？如何接入 OpenTelemetry GenAI 语义规范并用 KV Cache + 预算熔断管住平方级账单？ |
| **第 6 部分：开放协议栈与实战案例** | [第 12 章](chapters/part-06-protocols-cases/ch12-open-protocol-stack.md) – [第 14 章](chapters/part-06-protocols-cases/ch14-case-browser-and-enterprise.md) | MCP `2026-07-28`、A2A、Zed ACP 与 AG-UI 如何四层协同？Coding Agent、Browser/Computer-Use 与企业交易型 Agent 如何从零组装上线？ |

完整章节与附录索引见 [SUMMARY.md](SUMMARY.md)。

---

## 推荐阅读路线

先读 [序言（Keith）](PREFACE.md) 了解全书四条核心工程信念，再按角色进入：

- **首次构建 Agent 的后端 / 全栈工程师**：第 1–4 章 → 第 6 章 → 第 10 章 → 第 13 章（先跑通可验证的最小单会话闭环）。
- **准备把 Agent 推上生产环境的架构师**：第 3 章（KV Cache）→ 第 6 章（沙箱）→ 第 8–11 章（持久执行、安全、评测、观测与成本）→ [附录 C 检查清单](appendix/appendix-c-production-checklist.md)。
- **平台与协议集成团队**：第 4 章（`SKILL.md` / `AGENTS.md` / Code Mode）→ 第 7–8 章（多会话控制面与框架选型）→ 第 12 章（MCP / A2A / ACP / AG-UI 协议栈）。
- **用极简方式构建个人工程助理的实践者**：[序言](PREFACE.md) → 第 3 / 5 / 9 / 11 章 + 直接试用 [code-examples/templates/local-first-assistant/](code-examples/templates/local-first-assistant/AGENTS.md)。

---

## 运行配套代码

环境仅需 **Node.js `>= 22`** 与 `git`（用于第 7 章真实的 `git worktree` 隔离测试）：

```bash
cd code-examples
npm install
npm run typecheck       # 严格 TypeScript 类型检查
npm test                # 编译并运行全部 27 项单元、HTTP MCP 与端到端测试
npm run demo:coding     # 运行第 13 章 Coding Agent 闭环修复示例
npm run demo:enterprise # 运行第 14 章企业退款 HITL + 幂等恢复示例
npm run demo:mcp-lab    # 运行零 Mock 本地真实 HTTP MCP 服务端 + 重启恢复 + 暂存区审批实验
npm run mcp:server      # 启动本地 127.0.0.1 HTTP MCP 服务端（默认只读；写入需显式开启并配服务端授权）
```

详细模块映射与架构说明见 [附录 A：配套 TypeScript 参考工程指南](appendix/appendix-a-reference-harness.md)。

### 全书校验与本地 PDF / 离线 HTML 导出

仓库内置零第三方依赖的出版校验与排版脚本（均已接入 [GitHub Actions CI](.github/workflows/ci.yml)）：

```bash
node scripts/verify-book.mjs             # 校验 28/28 源码摘录、全部相对链接、行号锚点、36 张 SVG 与附录 B 1:1 出处
node scripts/build-book.mjs              # 导出离线单文件 HTML 与带 36 张矢量图的印刷级 PDF（输出到 dist/）
node scripts/build-book.mjs --html-only  # 仅导出单文件 HTML（无 Chrome/Chromium 环境适用）
```

> 也可直接从 [GitHub Releases](https://github.com/xiaoxiath/ai-agent-engineering/releases) 下载已构建好的第 2 版矢量 PDF 试读版。

---

## 参与试读与贡献（Beta Readers 招募）

本书第 2 版已进入纸质出版前公测打磨阶段，非常欢迎一线后端/前端工程师、架构师与技术负责人参与 **Beta Reader 整章试读** 或提交勘误：

- **参与整章试读反馈**：使用 [Beta Reader 试读模板](.github/ISSUE_TEMPLATE/beta-reader-review.md) 开 Issue（重点反馈“哪节卡住了、哪张图没看懂、哪道练习跑不顺”）。
- **提交勘误 / 代码与规范更新**：使用 [勘误与内容反馈表单](.github/ISSUE_TEMPLATE/errata-and-feedback.yml) 开 Issue，或按 [CONTRIBUTING.md](CONTRIBUTING.md) 中的**出处核验与测试通过**标准提交 PR。

## 许可协议

书籍正文与图表采用 [CC BY-NC-SA 4.0](LICENSE) 许可协议（见根目录 `LICENSE`），配套代码 `code-examples/` 采用 [MIT](code-examples/LICENSE) 许可协议（见 `code-examples/LICENSE`）。
