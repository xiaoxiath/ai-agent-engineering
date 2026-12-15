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

## 3. 代码即真相（Code as Truth）与源码收口

- 禁止在正文中手写无法编译的伪代码或 `// ... 对应实现见目录 ...` 占位符。
- 凡涉及机制实现的 TypeScript 示例，必须先落地到 `code-examples/src/` 并补充对应测试，通过以下检查后再以**精简核心契约摘录（建议单段 ≤25 行、严格与源码逐字节一致并标注行号范围）+ 相对链接指向完整源码**的形式引入章节正文：

```bash
cd code-examples
npm run typecheck
npm test
npm run test:conformance
npm run eval:offline
cd ..
node scripts/verify-book.mjs
node scripts/build-site.mjs
```

> **欢迎贡献生产失败案例**：若你在真实工程中遇到可复现的 Harness 边界事故（如上下文截断、权限泄露、缓存击穿、幂等重放等），欢迎在 `code-examples/cases/<case-name>/` 下提交最小复现目录，格式参考 [code-examples/cases/README.md](code-examples/cases/README.md)。

## 4. 图表规范（`assets/diagrams/*.svg`）与链接检查

全书正文统一采用**静态原生矢量 SVG 图**（存放于 `assets/diagrams/*.svg`，章节正文使用 `../../assets/diagrams/<name>.svg`、根目录文档使用 `assets/diagrams/<name>.svg` 引用），避免依赖第三方 Mermaid 渲染 iframe 导致的跨端字号错位与暗色主题失真。新增或修改图表须遵循以下视觉与验收标准：

- **不透明浅色圆角画布（Light / Dark 双主题兼容）**：外层底板统一使用不透明浅色背景 `fill="#FAFBFD"`、边框 `stroke="#E2E8F0"`、圆角 `rx="16"`，并补充 `role="img"` 与中文 `aria-label`，确保在 GitHub 亮色与暗色主题下均具备高对比度与一致可读性。
- **7 色语义调色板**：统一使用 7 组语义色表达层级与状态——Slate（`#475569`，基础结构/输入）、Indigo（`#4F46E5`，控制面/核心主干）、Blue（`#2563EB`，知识/协议/标准通道）、Emerald（`#059669`，验真/放行/通过）、Amber（`#D97706`，警示/HITL/边界）、Rose（`#E11D48`，硬拒绝/阻断/高危）与 Violet（`#7C3AED`，观测/账本/扩展）。
- **CJK 友好排版**：显式声明中文字体回退链（如 `'PingFang SC', 'Hiragino Sans GB', 'Microsoft YaHei', 'Noto Sans CJK SC', sans-serif`），按中文全角宽度预留充足容器边距与行高，杜绝文字截断、卡片重叠或连线穿字。
- **PR 合并前强制 `rsvg-convert` 视觉验收**：任何新增或改动后的 `.svg` 文件，合并 PR 前必须先通过 `rsvg-convert` 栅格化为 PNG（例如 `rsvg-convert -z 2 assets/diagrams/<name>.svg -o /tmp/<name>.png`）并逐张目检确认无错位、裁切或乱码。
- **Mermaid 回退约束**：章节正文优先使用静态 SVG；若在 Issue/PR 讨论或临时草图中确需使用 Mermaid，仅限 `flowchart`、`sequenceDiagram`、`stateDiagram-v2` 等稳定语法，含括号或特殊符号的节点标签须用双引号包裹、避免原始 HTML 标签，且**严禁在 `subgraph` ID 上直接连边形成循环边（cyclic edges）**。
- **站内链接检查**：站内相对路径（图表、源码、`SUMMARY.md`、`README.md`）修改后请逐项核验可解析、无死链。
