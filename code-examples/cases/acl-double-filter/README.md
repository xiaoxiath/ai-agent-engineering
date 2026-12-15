# 案例 1：ACL 混合检索二次过滤掩盖词法召回失效（`acl-double-filter`）

- **关联章节**：第 5 章 §5.5 · **对应不变量**：`INV-04`
- **最小反例**：文档 `{ id: "err-40p01", text: "PostgreSQL deadlock 40P01", embedding: [0, 1], allowedPrincipals: ["role:eng"] }`，查询词 `"40P01"`，查询向量 `[1, 0]`（与文档正交），调用方主体 `"role:eng"`。
- **典型错误写法**：`hybridSearchRRF` 先 `filterAuthorizedDocs(docs, principal)`，随后调用 `bm25Rank(authorized, query)` 忘了透传 `principal`——而 `bm25Rank` 内部再次执行 `filterAuthorizedDocs(authorized, undefined)`，把所有带 `allowedPrincipals` 的合法文档全部从 BM25 分支过滤成空集。若测试中查询向量恰好与文档同向，稠密向量分支的命中会彻底掩盖词法召回失效。
- **修复不变量**：抽出只接收已鉴权文档的内部函数 `bm25RankAuthorized()`（见 `src/memory/hybrid-search.ts`），保证 ACL 预过滤只执行一次，且纯词法命中返回 `1/(rrfK+1)`、双路命中返回 `2/(rrfK+1)`。
- **验证命令**：
  ```bash
  cd code-examples && npm test -- --test-name-pattern="hybridSearchRRF enforces document-level ACL"
  ```
