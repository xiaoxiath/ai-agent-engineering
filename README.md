# 《AI Agent 工程（第 2 版 / 2026）：从 Model + Harness 到生产级控制面》

> **AI Agent Engineering (2nd Edition, 2026): From Model + Harness to Production Control Planes**

[![License: CC BY-NC-SA 4.0](https://img.shields.io/badge/License-CC%20BY--NC--SA%204.0-lightgrey.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/Reference_Code-TypeScript_Strict-blue.svg)](code-examples/README.md)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-brightgreen.svg)](code-examples/package.json)

一本写给一线软件工程师与架构师的 **AI Agent 生产工程指南**。全书围绕 2026 年底业界沉淀下来的核心公式展开：

$$\text{Production Agent System} = \text{Model} + \text{Harness} + \text{Control Plane}$$

> **关于第 2 版全面重写（2026-12）**：
> 仓库旧版（已打标签归档于 `v1-2026-03`）写于 2026 年初，沿用了大量 2024–2025 年的概念分类（如 27 章百科体量、虚构架构分层、过时框架对比及未实现的占位代码）。第 2 版从零彻底重写，精炼为 **6 大部分 14 章 + 4 篇附录**，并恪守三条出版级写作准则：
> 1. **严守出处**：书中涉及的每项论文结论、基准数据、协议规范版本、安全清单与计费倍率均来自可查证的一手公开文献，章末附规范 URL；凡属工程经验与架构推断均显式标明，杜绝拍脑袋数字。
> 2. **清晰、生动、能学会**：用真实踩坑现场引出原理，讲透因果与失效边界，不堆砌空洞概念。
> 3. **代码全部实测可跑**：配套 [code-examples](code-examples/README.md) 为一套零第三方运行时依赖的渐进式 TypeScript 参考 Harness，覆盖全书 14 章核心机制，通过严格 `tsc --noEmit` 与全部 20 项自动化测试。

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

- **首次构建 Agent 的后端 / 全栈工程师**：第 1–4 章 → 第 6 章 → 第 10 章 → 第 13 章（先跑通可验证的最小单会话闭环）。
- **准备把 Agent 推上生产环境的架构师**：第 3 章（KV Cache）→ 第 6 章（沙箱）→ 第 8–11 章（持久执行、安全、评测、观测与成本）→ [附录 C 检查清单](appendix/appendix-c-production-checklist.md)。
- **平台与协议集成团队**：第 4 章（`SKILL.md` / `AGENTS.md` / Code Mode）→ 第 7–8 章（多会话控制面与框架选型）→ 第 12 章（MCP / A2A / ACP / AG-UI 协议栈）。

---

## 运行配套代码

环境仅需 **Node.js `>= 22`** 与 `git`（用于第 7 章真实的 `git worktree` 隔离测试）：

```bash
cd code-examples
npm install
npm run typecheck       # 严格 TypeScript 类型检查
npm test                # 编译并运行全部 20 项单元与端到端测试
npm run demo:coding     # 运行第 13 章 Coding Agent 闭环修复示例
npm run demo:enterprise # 运行第 14 章企业退款 HITL + 幂等恢复示例
```

详细模块映射与架构说明见 [附录 A：配套 TypeScript 参考工程指南](appendix/appendix-a-reference-harness.md)。

---

## 参与贡献

欢迎通过 Issue 或 PR 提交错误勘误、最新规范追踪与测试补充。所有内容贡献须遵循 [CONTRIBUTING.md](CONTRIBUTING.md) 中的**出处核验与测试通过**标准。

## 许可协议

本书正文采用 [CC BY-NC-SA 4.0](LICENSE) 许可协议，配套代码采用 MIT 协议思想面向学习与工程参考开放。
