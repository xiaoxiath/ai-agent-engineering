# 目录

> **阅读建议**：本书按「单会话内核 → 上下文与执行环境 → 多 Agent 与控制面 → 安全与评估 → 生产基础设施平台 → 开放协议、交互工程与实战案例」的工程演进顺序编排。每一章都配有 [code-examples](code-examples/README.md) 中可编译、离线可复现（模型默认由确定性 `ScriptedModelProvider` 模拟，文件、进程与本地 HTTP 传输等组件真实运行，亦提供 `demo:live` 接入真实兼容模型）、已通过 65 项自动化测试、12 项 Fail-Closed 合规测试套件与 20 题对比基准集的 TypeScript 参考实现、动手练习以及经核验的一手出处。

- [序言：最好的工程决策，往往是趁早发现这行代码根本不用写](PREFACE.md)

## 第 1 部分：第一性原理与 Harness 范式

- [第 1 章：从模型竞赛到 Harness 工程](chapters/part-01-foundations/ch01-model-plus-harness.md)
- [第 2 章：最小 Agent 循环与 Harness 内核](chapters/part-01-foundations/ch02-minimal-agent-loop.md)

## 第 2 部分：上下文、工具、记忆与执行沙箱

- [第 3 章：Context Engineering 与 KV Cache 经济性](chapters/part-02-context-tools-execution/ch03-context-and-kv-cache.md)
- [第 4 章：工具系统、ACI、Code Mode 与 Agent Skills](chapters/part-02-context-tools-execution/ch04-tools-aci-and-skills.md)
- [第 5 章：记忆、检索与文件系统范式](chapters/part-02-context-tools-execution/ch05-memory-and-filesystem.md)
- [第 6 章：执行沙箱与环境隔离（从进程到 MicroVM）](chapters/part-02-context-tools-execution/ch06-sandbox-and-isolation.md)

## 第 3 部分：编排、控制面与持久执行

- [第 7 章：Multi-Agent、Subagent 与 Worktree 隔离](chapters/part-03-orchestration-runtime/ch07-multi-agent-and-worktrees.md)
- [第 8 章：Control Plane、事件溯源与持久执行](chapters/part-03-orchestration-runtime/ch08-control-plane-and-durability.md)

## 第 4 部分：安全、信任与最小代理权

- [第 9 章：Agent 安全架构、威胁模型与最小代理权](chapters/part-04-security-trust/ch09-security-and-least-agency.md)

## 第 5 部分：评估、观测与生产基础设施平台

- [第 10 章：评估体系、轨迹工程与现代基准](chapters/part-05-eval-observability/ch10-evals-and-benchmarks.md)
- [第 11 章：可观测性、运维与 Agent 经济学](chapters/part-05-eval-observability/ch11-observability-and-economics.md)
- [第 12 章：生产基础设施平台 —— 模型网关、Agent 上云与发布治理](chapters/part-05-eval-observability/ch12-production-platform.md)

## 第 6 部分：开放协议、交互工程与实战案例

- [第 13 章：2026 Agent 开放协议栈（MCP / A2A / ACP / AG-UI / A2UI）](chapters/part-06-protocols-cases/ch13-open-protocol-stack.md)
- [第 14 章：Agent 交互工程 —— 从对话框到可控的人机协作系统](chapters/part-06-protocols-cases/ch14-agent-interaction-engineering.md)
- [第 15 章：生产案例一 —— Coding Agent 与自主软件工程](chapters/part-06-protocols-cases/ch15-case-coding-agent.md)
- [第 16 章：生产案例二 —— Computer-Use、Browser 与企业级业务 Agent](chapters/part-06-protocols-cases/ch16-case-browser-and-enterprise.md)

## 附录

- [附录 A：配套 TypeScript 参考工程指南](appendix/appendix-a-reference-harness.md)
- [附录 B：全书权威参考文献与规范总索引](appendix/appendix-b-references.md)
- [附录 C：生产上线安全与可靠性检查清单](appendix/appendix-c-production-checklist.md)
- [附录 D：中英文核心术语表](appendix/appendix-d-glossary.md)
- [附录 E：2026 生态版本快照与多模型对抗协作工作法](appendix/appendix-e-snapshots-and-triad.md)
