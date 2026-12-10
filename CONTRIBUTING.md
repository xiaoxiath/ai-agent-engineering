# 贡献指南（Contributing）

感谢你参与《AI Agent 工程（第 2 版 / 2026）》的共建。为了让本书持续保持出版级可信度与可读性，所有 PR 均须满足以下四条硬标准：

## 1. 严格出处与事实核验

- **禁止无依据数字**：任何性能提升百分比、Token 倍率、延迟指标、基准题量或计费倍率，必须直接引用一手权威出处（论文 arXiv/会议原文、厂商官方工程博客或文档、开放标准规范、RFC、OWASP/CNCF/AAIF 官方页面），并附可直接访问的规范 URL（Canonical URL）。
- **区分事实与经验**：作者或社区的工程经验、启发式阈值（如"默认最大步数取 12 步"）须明确标注「工程经验」或「架构推断」，不得包装为公开实验结论。
- **同步总索引**：新增重要外部参考文献时，请同时更新所在章节的「本章参考与出处」及 [附录 B](appendix/appendix-b-references.md)。

## 2. 清晰、克制、面向实战的文风

- 优先用真实生产问题引出架构设计，避免空泛宏观叙事与套话。
- 每一项模式或工具选型都应说明**适用前提**与**失效边界（什么时候不该用它）**。
- 术语拼写请与 [附录 D：中英文核心术语表](appendix/appendix-d-glossary.md) 保持一致。

## 3. 代码即真相（Code as Truth）

- 禁止在正文中手写无法编译的伪代码或 `// ... 对应实现见目录 ...` 占位符。
- 凡涉及机制实现的 TypeScript 示例，必须先落地到 `code-examples/src/` 并补充对应测试，通过以下检查后再摘录进章节正文：

```bash
cd code-examples
npm run typecheck
npm test
```

## 4. 图表与链接检查

- Mermaid 图表仅使用 `flowchart`、`sequenceDiagram`、`stateDiagram-v2` 等主流稳定语法；含括号或特殊符号的节点标签须用双引号包裹，避免使用原始 HTML 标签。
- 站内相对链接与章节编号修改后请同步检查 [SUMMARY.md](SUMMARY.md) 与 [README.md](README.md)。
