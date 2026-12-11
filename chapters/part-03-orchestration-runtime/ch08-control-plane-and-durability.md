# 第 8 章 Control Plane、事件溯源与持久执行

周五下午五点，企业级售后退款 Agent 接到一笔 180 美元的破损赔付工单。它老老实实查完订单、通过财务规则校验、调通支付网关打出了退款，正准备给客户发一封确认邮件时，所在 Kubernetes Pod 触发内存上限被 OOMKill 杀掉。三十秒后，消息队列把同一条未确认消费的工单重新投递到新启动的 Pod——新进程对刚才发生的一切毫无记忆，从头把对话重跑了一遍：不仅把之前十几轮上下文重新烧了一遍 Token，还向支付网关又发了一次 180 美元的退款请求。周一早上，财务拿着重复打款对账单直接推开了研发办公室的门。

这起事故里，大模型没有产生幻觉，提示词也没有写错。出错的是架构假设：**把一个必须跨越故障、超时和人工审批的长程分布式事务，硬塞进了一个易逝的内存 `while` 循环里。** 单次循环（Harness）只负责跑完内存里的一轮推理与工具调用；当 Agent 需要跨几小时甚至几天执行、扛住宿主机重启并保证资金与数据操作绝不重放时，你真正需要的是**控制面（Control Plane）与持久执行（Durable Execution）**。

---

## 8.1 为什么长程 Agent 本质上是分布式系统

本地写原型时，你把 `runAgentLoop` 跑在终端里，十秒钟返回结果，一切看起来像普通函数调用。可只要放进真实生产环境、把步数拉长、接上真实业务 API，三条冷酷的分布式系统物理定律会立刻找上门。

### 第一定律：乘性失败率（Multiplicative Failure Rate）

单看每一步的可靠性，95% 似乎挺体面——包括模型偶发的限流超时、JSON 参数格式轻微漂移、下游数据库抖动和第三方 API 502。但长程 Agent 是一条串联电路，任何一步断开，整个无保护循环就前功尽弃。

在**理想化独立步骤模型（工程估算）**下，假设每一步独立成功的概率为 $p = 0.95$，连续跑 $n$ 步全部一次过关的概率服从指数衰减：

$$P(\text{连续 } n \text{ 步全成功}) = p^n$$

把具体数字代进去，反直觉的现实立刻显现：

- 连续 **6 步**：$0.95^6 \approx 0.7351$（成功率已跌至约 **73.5%**，平均每 4 次任务就有 1 次半路折戟）
- 连续 **12 步**：$0.95^{12} \approx 0.5404$（接近抛硬币）
- 连续 **20 步**：$0.95^{20} \approx 0.3585$（近三分之二的任务会在半途失败）

真实生产中各步并不严格统计独立，上述 $p^n$ 仅作直觉估算；但在实证评测里，多轮工具交互的可靠性退化同样严峻。与单次长链路估算互补，τ-bench 提出了 `pass^k` 指标——它衡量的并非单次任务内的步骤数 $n$，而是**同一任务在独立重复 $k$ 次试验中全部成功的概率**，专门用于刻画多轮工具交互在重复执行下的一致性衰减 [1]；Anthropic 的 Agent 评测方法论也强调，必须结合 `pass@k` 与 `pass^k` 共同刻画 Agent 行为的固有随机性 [2]。无论从单次长链路故障累积还是跨次执行一致性来看，结论完全一致：没有**步骤级检查点与定向恢复**，把任务从 3 步拉长到 15 步，本质上是在制造一台故障放大器。

### 第二定律：崩溃重跑击穿 Token 预算与缓存

在传统 Web 服务里，一次 HTTP 请求失败重跑的代价往往是几毫秒 CPU。但在长程 Agent 里，第 15 步崩溃后如果因为没做状态持久化而从第 1 步重来，前面 14 步累计的数万 Token 推理轨迹、工具查询结果与多轮思考全都要重新花钱买一遍。

更隐蔽的损失发生在 KV Cache 上。Manus 团队在其生产复盘中指出，保持仅追加历史与高 KV Cache 命中率是长程 Agent 压低延迟和成本的命脉 [3]。以 Anthropic 官方 Prompt Caching 计费规则为例：缓存命中读取（Cache Read）仅需基准输入价的 **0.1×**，而 5 分钟 TTL 的缓存写入需要 **1.25×**、1 小时 TTL 写入需要 **2×** [4]。如果一次人工审批让会话休眠了几小时，恢复时跨过缓存有效期原本就需要重新预热前缀；若此时还因为缺少持久化检查点而重跑前面所有步骤，你付出的就是“全量重算 + 全量重建缓存”的双重惩罚。

### 第三定律：非幂等副作用在重试时变成灾难

重试只对**纯计算**或**只读查询**安全。查询一次订单状态（`lookup_order`）跑三遍无伤大雅，但调用支付退款（`issue_refund`）、发送客户邮件（`send_email`）、创建云主机或变更生产库表，一旦落子便不可逆转。

在分布式系统工程里有一句铁律：**没有幂等键（Idempotency Key）与持久化结果账本的重试，不是高可用，而是自动化事故制造机。**

---

## 8.2 Harness 与 Control Plane 的职责解耦

既然单次循环扛不住长程故障，解法不是把 `agent-loop.ts` 改写成几千行充斥着数据库连接和 MQ 消费者的怪物，而是做一次干脆的**关注点分离**。

打个比方：**Agent Harness 是飞机的发动机**，专注把单次会话内的推理、上下文组装、工具执行和 Hook 拦截高效、确定地转起来；**Control Plane 是机场塔台加黑匣子**，负责调度成千上万个并发会话的起降、把每一步事件写进持久日志、在人工审批时冻结并释放计算进程、等审批信号回来再从任意健康节点无缝续飞，同时把实时进度推送给多个前端界面。

| 职责维度 | Agent Harness（执行内核，第 1–4 章） | Control Plane（生产级控制面，本章） |
|---|---|---|
| 生命周期 | 单次运行（Run）或单段无中断执行窗口，随时可被安全销毁 | 跨小时、跨天甚至跨周的完整会话与业务事务生命周期 |
| 状态存放 | 内存中的当前 `messages`、临时步数与本次调用签名 | 持久化追加写事件日志、检查点快照、幂等副作用账本 |
| 故障处理 | 捕获单次工具异常转为模型可读错误信息、触发死循环熔断 | 宿主进程崩溃后从最近检查点自动拉起或重放，避免重烧 Token |
| 人工介入（HITL） | `preToolUse` Hook 返回 `ask_human`，优雅退出主循环 | 落盘挂起状态、释放 Worker 算力、路由审批卡片并接收回调信号 |
| 协议与前端流 | 向进程内 `EventBus` 发射结构化 `AgentEvent` | 通过 AG-UI（SSE/WebSocket）[5] 推送多端增量状态，对接无状态 MCP 异步任务 [12] |
| 水平扩展方式 | 无状态 Worker 池，按 CPU/并发请求随时扩缩容 | 统一调度层 + 持久化状态存储 + 会话级并发锁 |

这张分工图也解释了为什么 2026 年的开放协议标准不约而同地走向**无状态化与流式事件解耦**：MCP `2026-07-28` 规范移除了强绑定单机的有状态会话握手，推进无状态 Streamable HTTP 并新增异步任务扩展（`io.modelcontextprotocol/tasks`）[12]；前端交互层的 **AG-UI 协议** 把 Agent 执行过程标准化为可重连的增量事件流 [5]。只有当 Harness Worker 本身完全无状态、随时可以被杀掉并由另一台机器接手时，整套控制面才能真正弹性运转（如图 8-1 所示）：

![图 8-1：生产级 Agent Control Plane 拓扑与崩溃安全存储架构](../../assets/diagrams/ch08-control-plane-topology.svg)

---

## 8.3 事件溯源与幂等副作用日志：用真实代码看穿持久执行内核

很多工程师一听到“持久执行（Durable Execution）”“确定性重放（Deterministic Replay）”就觉得深不可测。其实拨开各种商业引擎的外壳，底层真正起决定作用的就两张账本：

1. **追加写事件日志（Append-Only Event Log）**：记录“这个会话每一步究竟发生了什么”，只追加不覆盖，成为审计、实时推送和故障复盘的单一事实源。
2. **检查点与幂等副作用账本（Checkpoint + Idempotent Effect Journal）**：在关键边界（尤其是人工审批挂起前和不可逆外部写操作前后）把已确认状态落盘，确保重放时**已经发生过的副作用直接读账本返回，绝不执行第二次**。

### 机制一：追加写事件溯源（`JsonlEventStore`）

回忆第 2 章我们在 `code-examples/src/core/events.ts` 里定义的统一事件流：`run_started`、`step_started`、`model_responded`、`tool_call_started`、`tool_call_blocked`、`tool_call_completed`、`context_compacted`、`run_finished`。Harness 只管把事件丢进 `EventBus`，完全不关心下游是谁。

控制面只需订阅同一个 `EventBus`，把每条事件按严格递增序号追加写进持久化日志。本书配套工程的崩溃安全实现位于 [event-store.ts](../../code-examples/src/runtime/event-store.ts)（完整 163 行，配合图 8-1 底部存储层结构阅读），它落下了四个生产级硬细节，也划清了日志的能力边界：

- **不相交 `v2.<hex>` 命名空间 + 逐条验权旧日志迁移 + 未换行半行原子裁切 + 会话级写串行队列**：`fileFor()`（L32–L37）采用带 `v2.` 命名空间前缀的无损小写 **`hex` 编码**（`v2.${hex}.events.jsonl`，因 `.` 不在 `base64url` 字符集中，在数学上与任何旧 `base64url` 文件名完全不相交）生成日志文件名，不仅杜绝 `a.b` 与 `a_b` 撞文件，更彻底消除了 macOS APFS / Windows 等**大小写不敏感文件系统**上的命名碰撞（若用含大小写字母的 `base64url`，不同 `sessionId` 如 `AbC` 与 `abc` 仍可能在大小写不敏感磁盘上互相覆盖）；同时 `readVerifiedRaw()`（L80–L106）在升级迁移场景下支持平滑回读旧 `base64url` 文件，但会逐条校验全部记录的 `event.sessionId === sessionId`（若混入其他会话记录则 Fail-Closed 报错拒绝迁移），绝不在大小写不敏感卷上跨会话误读。每次在串行写队列内调用 `append()`（L138–L156）时，都会先执行 `recoverSession()`（L124–L136）核验磁盘完整性并回读最新 `seq`（即便是同一存活实例遇到外部磁盘损坏也会立即拒绝追加）：不仅从磁盘回读最后一条有效事件的 `seq`（避免游标重置为 `[1, 1]` 破坏前端续传），还会**在追加任何新事件之前**，通过 `atomicWrite()`（L108–L121，临时文件 + `handle.sync()` + 原子 `rename`）将旧文件迁移至 `hex` 路径、把崩溃遗留的**未以 `\n` 结尾**的截断半行（torn trailing line）原子裁切干净并补齐末尾换行，防止新事件黏在残缺行尾污染后续日志；同时借助 `writeChains` 保证同一会话并发写入严格串行不交错（上述重启递增 `seq`、未换行半行裁切、完整坏行报错、旧日志迁移与大小写不敏感隔离均已在 [sandbox-multiagent-runtime.test.ts](../../code-examples/tests/sandbox-multiagent-runtime.test.ts) 中通过专项测试验证）。
- **Fail-Closed 读取与按换行位置严格判定损坏**：`readAll()`（L158–L162）与 `parseRawLog()`（L44–L78）仅在文件尚不存在（`ENOENT`）时返回空数组，权限或 I/O 故障直接向上抛出；解析 JSONL 时，**按原始换行位置严格判定**，仅容忍**最后一行且未以 `\n` 结尾**的骤停截断半行——一旦遇到**已以换行符结尾但 JSON 无效**的记录（即使其后还跟有尾随空格）或中间行损坏，无论是 `readAll()` 还是 `recoverSession()` 都会立即抛出带行号的明确错误，绝不静默丢弃损坏记录。
- **明确日志边界——结构化事件审计与 UI 流重放源**：前端断线重连时只需带着本地最后收到的 `seq` 拉取增量事件即可无缝补齐对话与工具进度，直接喂给 AG-UI 流适配器 [5]（参见第 15 章 [enterprise-agent-demo.ts](../../code-examples/src/examples/enterprise-agent-demo.ts) 中 `EventBus` 同时驱动 `JsonlEventStore` 与 `createAgUiTranslator` 的联动）。同时需明确 `JsonlEventStore` 承载的是**结构化事件审计与 UI 流重放**——例如 `model_responded` 事件按设计仅保存 `contentPreview` 预览与 Token `usage`，而不落盘完整的原始 Prompt 与模型回复全文（避免日志膨胀与敏感内容过度留存）；若需做 100% 确定性的离线 LLM 回放排障，应在 Provider 层单独录制脱敏后的完整请求/响应夹具，再喂给 `ScriptedModelProvider`。
- **集群演进边界（架构推断）**：`JsonlEventStore` 适用于单节点演示与本地代理；部署到多副本集群时，必须将其替换为支持原子自增序号或乐观锁的共享存储（例如 PostgreSQL `events(session_id, seq)` 唯一索引表、Kafka/NATS 日志流，或后文持久引擎自带的 History Store），并在写入前校验 `sessionId` 级独占租约，防止双活 Worker 交错写入。

---

### 机制二：检查点挂起与幂等键防重放（`durable-runner.ts`）

解决“重启不丢历史”还只走了一半，真正拦住开头那起“180 美元退两次”事故的，是**原子检查点快照与幂等副作用执行器**（完整实现见 [durable-runner.ts](../../code-examples/src/runtime/durable-runner.ts)）。图 8-2 展示了会话在正常运行、人工挂起、崩溃重启与双写窗口下的完整状态流转：

![图 8-2：持久执行生命周期状态机与双写窗口等效一次语义](../../assets/diagrams/ch08-durable-state-machine.svg)

下面只摘取 [durable-runner.ts](../../code-examples/src/runtime/durable-runner.ts) 中决定崩溃安全与去重语义的两段最关键代码。第一段是 `FileCheckpointStore.save()`（L44–L60），通过“随机临时文件 + `handle.sync()` 刷盘 + 原子 `rename`”保证检查点落盘绝不留下半截损坏 JSON：

```ts
// 来源: code-examples/src/runtime/durable-runner.ts (L44–L60)
  /** Atomic write: write to temp file, flush to disk (`sync`), then atomically rename. */
  async save(cp: SessionCheckpoint): Promise<void> {
    await mkdir(this.dir, { recursive: true });
    const target = this.pathFor(cp.sessionId);
    const tmp = `${target}.${randomUUID()}.tmp`;
    const handle = await open(tmp, "w");
    try {
      await handle.writeFile(JSON.stringify(cp, null, 2), "utf8");
      await handle.sync();
    } catch (err) {
      await handle.close();
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
    await handle.close();
    await rename(tmp, target);
  }
```

第二段是 `executeIdempotentEffect()`（L91–L129）挂载到 `sessionId` 级串行锁链 `inflightLocks`（L101–L102 `const lockKey = fallbackCheckpoint.sessionId`）之后的临界区核心（L104–L122）——先从磁盘重载最新检查点再判断是否命中账本，避免陈旧内存快照穿透去重或覆盖并发兄弟结果：

```ts
// 来源: code-examples/src/runtime/durable-runner.ts (L104–L122)
  const run = prev.then(async () => {
    const latest = (await store.load(fallbackCheckpoint.sessionId)) ?? fallbackCheckpoint;
    const cached = latest.completedEffects[idempotencyKey];
    if (cached) {
      return { result: cached, replayed: true, checkpoint: latest };
    }

    const freshResult = await effectFn();
    const updated: SessionCheckpoint = {
      ...latest,
      completedEffects: {
        ...latest.completedEffects,
        [idempotencyKey]: freshResult,
      },
      updatedAt: new Date().toISOString(),
    };
    await store.save(updated);
    return { result: freshResult, replayed: false, checkpoint: updated };
  });
```

盯紧 [durable-runner.ts](../../code-examples/src/runtime/durable-runner.ts) 与图 8-2 如何把四个最容易线上出事故的脆弱环节一一封死：

1. **无碰撞 `v2.<hex>` 命名 + 原子落盘 + Fail-Closed 读取**：`FileCheckpointStore.pathFor()`（L33–L37）与 `JsonlEventStore` 一样采用带 `v2.` 前缀的无损小写 **`hex` 编码**（`v2.${hex}.checkpoint.json`），与旧 `base64url` 文件完全不相交并在 macOS APFS / Windows 大小写不敏感文件系统上杜绝碰撞；`save()`（L44–L60）刷盘后原子 `rename`；对应地，`load()`（L62–L81）坚持 **Fail-Closed** 原则——**仅在 `ENOENT`（首次运行尚无文件）时返回 `null`**（回读旧 `base64url` 文件时同样严格核验 `parsed.sessionId === sessionId`），若磁盘 JSON 损坏或读取异常立刻抛出，绝不静默返回 `null` 而把 `completedEffects` 账本抹零造成重复打款。
2. **零资源占用的跨进程 HITL + 批次预授权无残留**：在 [agent-loop.ts](../../code-examples/src/core/agent-loop.ts)（L246–L301）中，面对模型单轮吐出的多个工具调用，主循环先在 **Phase A 对整批调用跑完 `preToolUse` 预授权**——只要任一不可逆工具（如 `issue_refund`）返回 `ask_human`，循环就立刻发射 `tool_call_blocked` 事件并以 `interrupted_for_approval` 干净终止，**确保同批次的兄弟副作用工具一个都没提前执行**。Control Plane 把 `status: "waiting_human_approval"`、截去未执行轮次后的 `messages` 与真实捕获的 `pendingToolCall` 原子落盘后，**当前 Worker 进程就可以彻底释放内存甚至原地缩容关机**。哪怕审批主管第二天早上才点下“同意”，全新拉起的 Worker 调用 `storeB.load(sessionId)` 即可无损续接。
3. **会话级串行合并 + 磁盘重载防穿透（以及多副本边界）**：在 `executeIdempotentEffect`（L91–L129）里，`inflightLocks` 直接按 **`sessionId` 粒度**（L101 `const lockKey = fallbackCheckpoint.sessionId`）对同一会话的所有检查点更新串行排队，且进入临界区后先调用 `store.load(...)` 从磁盘重读最新检查点再判断是否已执行并合并写回——这样不仅防止同键并发或陈旧内存快照穿透去重，更确保**同一会话内两个不同幂等键的并发副作用**能安全依次合并、绝不互相覆盖对方的 `completedEffects` 记录。需要诚实界定其适用范围：这种本地文件 + 进程内锁适用于单节点/串行重放缓存；**多副本生产集群必须替换为共享数据库的原子占坑（atomic claim / 唯一约束表），配合下游 API 的 `Idempotency-Key` 透传，并对超时未知结果补齐交易状态查询对账（reconciliation query）**。
4. **不可变业务请求键与双进程 HITL 端到端闭环**：在 [enterprise-agent-demo.ts](../../code-examples/src/examples/enterprise-agent-demo.ts)（完整两阶段闭环见 L64–L270，第 15 章将端到端演练）中，`issue_refund` 工具以**不可变业务请求单号** `refund-req:${String(args.requestId)}`（如 `refund-req:REQ-9042`，而**不能**把可变金额拼进键里，否则参数微调就会绕过去重）作为 `idempotencyKey` 调用 `executeIdempotentEffect`。第一阶段（进程 A：`storeA`、`eventStoreA`、`busA`）触发 `tool_call_blocked`（`requiresApproval: true`）后，有状态翻译器 `createAgUiTranslator("run-phase-1")` 自动发射符合 AG-UI 1.0 规范的 `interrupt` 结局，控制面截去未执行轮次并将真实捕获的 `pendingToolCall` 原子落盘；审批通过后，模拟重启的新进程实例 B（`storeB`、`eventStoreB`）从磁盘加载检查点、签发绑定具体参数的一次性 `ApprovalGrant`，再经 `runAgentLoop` 完整走过策略门禁与事件总线完成退款；最后新实例 C（`storeC`）在断言 `run2.stopReason === "completed"` 且 `refundKey` 已落盘后，以**故意抛错的守卫回调**调用 `executeIdempotentEffect` 并校验 `replayCheck.replayed === true`——从结构上证明故障重投绝不会触发第二次真实扣款。上述契约分别由 [end-to-end-cases.test.ts](../../code-examples/tests/end-to-end-cases.test.ts)（断言 `refundExecutions === 1`、`finalCheckpointStatus === "completed"`）与 [sandbox-multiagent-runtime.test.ts](../../code-examples/tests/sandbox-multiagent-runtime.test.ts)（覆盖跨重启递增 `seq`、半行裁切、`hex` 隔离与同会话异键并发合并 `charge:req-2` / `charge:req-3`）持续守护。

不过，老练的分布式系统工程师看到 [durable-runner.ts](../../code-examples/src/runtime/durable-runner.ts) L111–L120 一定会追问一个尖锐问题：**如果 `effectFn()` 刚刚把钱退给了支付网关，还没来得及执行 L120 `await store.save(updated)`，机器就在外部动作完成至本地检查点原子落盘之间断电了怎么办？**

问得好——这正是图 8-2 底部标注的经典 **Dual-Write（双写）崩溃窗口**。靠本地账本自己永远无法 100% 消灭外部动作完成至本地检查点原子落盘之间的不确定性，所以生产级资金与发信工具必须遵守一条双保险规矩（**工程经验**）：**控制面采用「本地至少一次执行 + 幂等去重（At-Least-Once + Deduplication）」，同时把同一个不可变业务 `idempotencyKey` 原封不动透传给下游支付/邮件/工单 API 的 `Idempotency-Key` 请求头（或在下游不支持幂等头、请求超时结果未知时，通过交易状态查询接口先对账再决定是否补发）。** 这样即便在双写窗口内宕机，重启重投到达下游时也能由下游同键去重并返回原交易回执，从而实现真正的端到端**「等效一次（Effectively-Once）」**语义。

---

## 8.4 2026 持久执行引擎全景与选型矩阵

理解了事件溯源与幂等账本的原理，你就看穿了 2026 年主流持久执行引擎各自在解决什么问题——它们不是玄学，只是把上面这套“日志 + 账本 + 崩溃拉起 + 定时休眠”做成了不同运维重量的工业级基础设施。

### 1. LangGraph Checkpointers：图级状态快照，但不管“拉起死进程”

LangGraph 通过 Checkpointer（如 PostgresSaver）在每个状态图超步（super-step）/ 节点边界自动落盘快照，并用 `interrupt()` 原语把人工审批挂起写得极其优雅 [6]。但很多团队上线后才踩到一个经典认知坑：**LangGraph Checkpointer 默认只是一个状态持久化层，而不是分布式进程调度器。**

如果运行 LangGraph 的 Python/Node 宿主进程在执行某个耗时工具节点时突然 OOM 崩掉，数据库里确实躺着上一个超步的快照，但 Checkpointer 自己**不会主动把挂掉的进程拉起来、也不会自动调度另一台机器接着跑完剩下的边**——你还得自己配外部任务队列、心跳检测与死信重投。这也是 Temporal 与 LangGraph 官方推出集成插件的重要互补场景之一 [8]。

### 2. Temporal：事件溯源与确定性重放的工业级标杆

Temporal（`temporalio/temporal` 及 `temporalio/sdk-typescript` 等多语言 SDK）是目前企业级持久执行事实上的重型标杆 [7]。它把代码严格拆成两层：

- **Workflow（编排逻辑）**：必须完全**确定性**——崩溃后新 Worker 通过拉取服务端持久化的事件历史（Event History）从头重放（Deterministic Replay），瞬间把内存变量和调用栈恢复到断点，跳过已经记录结果的步骤。
- **Activity（外部交互与副作用）**：所有大模型 API 调用、工具执行、数据库写入都放进 Activity，享有独立的超时配置、心跳上报与指数退避自动重试。

更重要的是，Temporal 官方文档（2026 年 11 月持续更新）已在其 Python SDK 中提供处于公测阶段（Public Preview）的 `temporalio-langgraph` 集成插件 [8]，同时支持 LangGraph 的 Graph API（`StateGraph`）与 Functional API（`@entrypoint` / `@task`），允许逐个节点声明 `"execute_in": "activity"` 并配置超时与重试策略 [8]。这意味着你可以用 LangGraph 写清晰的业务图编排，把跨进程崩溃恢复、长周期等待和自动重试交给 Temporal 兜底。

代价也很直白：你需要运维或采购 Temporal 集群/云服务，而且团队必须严守 Workflow 确定性纪律——所有直接外部网络 I/O、数据库写入及依赖实时时钟的外部副作用都必须放进 Activity（说明：Temporal TypeScript SDK 会在其 Workflow 隔离沙箱内为 `Date.now()`、`Math.random()` 提供确定性重放替代实现，但这只保障时间/随机值的可重放性，绝不意味着可以把裸网络请求或外部墙钟副作用直接写进 Workflow；而在未做沙箱拦截的语言或破坏确定性的代码路径下，重放仍会触发非确定性错误）。

### 3. Restate：单二进制 Rust 引擎 + Virtual Objects

如果你认可 Temporal 的持久执行理念，却对运维整套多组件分布式编排集群望而却步，**Restate**（`restatedev/restate`）是 2026 年极具吸引力的现代替代方案 [9]。它以单个 Rust 二进制运行，将所有执行步骤写入内置日志实现精确重放；它最契合 Agent 场景的杀手锏是 **Virtual Objects（虚拟对象 / Actor 隔离）**——把每个 `sessionId` 映射为一个带键值的 Virtual Object，同一会话并发涌入的变更类请求（用户追问、工具回调、审批状态变更）通过 **独占处理器（Exclusive Handler）** 自动按单键串行排队，天然消灭并发修改会话状态的竞态条件；而只读状态查询则可通过 **共享处理器（Shared Handler）** 并发执行，不会阻塞写队列 [9]。

### 4. DBOS：零额外集群，直接长在现有关系型数据库上

许多中小型团队的真实痛点是：“我们已经有高可用 PostgreSQL 了，千万别让我再多维护一套消息队列和调度集群！” **DBOS** 精准切中了这个需求 [10]：它以轻量库形式嵌入你的应用进程，直接利用现有数据库事务日志持久化每一步的输入输出与检查点——其中 TypeScript SDK（`dbos-inc/dbos-transact-ts`）使用 **PostgreSQL** 作为系统数据库，而 Python SDK（`dbos-transact`）同时支持 PostgreSQL 与 SQLite。进程重启后自动扫表续跑未完成的工作流，几乎零新增基础设施心智负担 [10]。代价是高并发吞吐上限与多区域全局调度能力受制于底层关系型数据库本身。

### 5. Cloudflare Workflows：边缘无服务器长休眠工作流

如果你的 Agent 本身就跑在 Serverless / 边缘架构上，且充斥着“跑两秒、等人类审批 24 小时、再跑三秒”的稀疏长尾任务，**Cloudflare Workflows**（运行于 Cloudflare Workers 之上）提供了极为清爽的云原生原语 [11]：用 `step.do()` 声明自带自动重试的持久步骤，用 `step.waitForEvent()` 原生休眠等待外部审批或 Webhook 回调（支持持续数分钟、数小时乃至数周的持久化休眠，休眠期无需常驻容器）[11]。它的边界同样明显：受限于 Cloudflare Workers 边缘运行时（非完整 Linux 容器、不宜直接塞重型本地沙箱），且存在较强的云平台绑定。

---

### 横向选型矩阵

| 引擎 / 方案 | 核心持久机制 | 宿主崩溃自动拉起 | 额外基础设施负担 | 最契合的 Agent 场景 | 明显短板与避坑点 |
|---|---|---|---|---|---|
| **自建事件日志 + 幂等表**（如 `event-store.ts` + `durable-runner.ts` 接 Postgres） | 业务数据库状态表 + 幂等账本 + 外部任务队列 | 需配合队列重试自行实现 | 极低（复用现有 DB） | 步数少、审批分支简单的内部业务 Agent | 随着定时超时、子工作流嵌套增多，会不知不觉重写半个 Temporal |
| **LangGraph Checkpointers** [6] | 图超步（super-step）/ 节点边界状态快照 + `interrupt()` | **默认不自动拉起**（需配合外部调度或 Temporal 插件 [8]） | 低（Postgres/SQLite） | 已有 LangGraph 状态图、以人工中断交互为主的应用 | 别把“存了快照”误当成“进程崩了会自动续跑” |
| **Temporal**（含 Python 公测 LangGraph 插件）[7][8] | 事件溯源历史 + 确定性重放 + Activity 隔离 | **原生强保证** | 高（独立集群或 Temporal Cloud） | 金融交易、跨天多步骤企业流程、大规模多语言调度 | 团队必须守住 Workflow 确定性规范，且初期运维门槛较高 |
| **Restate** [9] | 日志化步骤重放 + Virtual Objects（独占处理器单键串行 / 共享处理器并发只读） | **原生强保证** | 中低（单二进制 Rust 引擎） | 高并发多会话、频繁遭遇用户连发追问与审批竞态的在线 Agent | 社区体量较 Temporal 更年轻，需评估团队对新运行时的接受度 |
| **DBOS** [10] | 复用现有数据库事务日志记录步骤（TS SDK 用 Postgres；Python SDK 支持 Postgres/SQLite） | **原生支持**（应用重启自动恢复） | 极低（嵌入式库，零新集群） | 已有成熟 Postgres 运维体系、拒绝新增中间件的后端团队 | 超高并发写入时易与主业务库争抢数据库 IOPS |
| **Cloudflare Workflows** [11] | 边缘持久 `step.do()` + 长周期 `step.waitForEvent()` | **原生托管** | 极低（全托管 Serverless） | 事件驱动、超长审批休眠、零服务器运维的边缘 AI 应用 | 强绑定 Cloudflare 生态，重型本地工具仍需外接独立沙箱 |

---

### 什么时候**不需要**引入 Temporal（或任何重型持久引擎）

架构评审会上最容易犯的错，是把“以后可能遇到长程任务”当成“第一周就必须搭高可用 Temporal 集群”的理由。守住下面三条务实边界，能省下团队大半年的无效基建折腾（**工程经验**）：

1. **同步短会话直接跳过持久引擎**：单轮对话在几秒到一两分钟内结束、全部工具都是只读查询、用户正盯着屏幕等流式输出——这种场景遇到超时，让前端点一次重试的成本远低于引入确定性重放框架。
2. **先治“幂等病”，再买“引擎药”**：哪怕上了 Temporal，如果你的退款工具没有透传业务 `Idempotency-Key`，在 Activity 超时边缘依然可能重复扣款。**先把高危工具改造成端到端幂等，再用 DBOS 或一张 Postgres 状态表跑通前 100 个真实生产工单**；等你亲眼看到跨天定时休眠、海量并发重试或跨团队编排成了瓶颈，再平滑迁向 Temporal 或 Restate。
3. **别把持久执行与上下文压缩混为一谈**：持久引擎只保证“崩溃后状态不丢、副作用不重放”，它不会替你缩减膨胀到 20 万 Token 的消息列表。把第 3 章的上下文压缩放进确定性边界（保存压缩后的快照，而非每次重放重做摘要），控制面才能真正又稳又省钱（架构推断）。

---

## 8.5 开源源码级对照：单会话 DAG 家谱树 × 多会话事件溯源控制面

纸上谈兵容易显得抽象，把两类 2026 年极具代表性的开源实现摆在一起对比——**Pi**（`earendil-works/pi`，commit `cb45898`，极简单会话 Agent Harness）[13] 与 **T3 Code**（`pingdotgg/t3code`，commit `42444929`，多 Provider 并发 Agent Control Plane）[14]——能把本章所有原则瞬间具象成可复用的架构蓝图（如图 8-3 所示）：

![图 8-3：Pi 单会话极简 Harness vs T3 Code 多 Provider 控制面源码对照](../../assets/diagrams/ch08-pi-vs-t3code-architecture.svg)

1. **单会话持久化用「树形 JSONL」，多会话控制面用「事件溯源 + Outbox」**
   - 在单会话 Harness（Pi，commit `cb45898`）里，整段会话被存成只追加、不原地修改的 **DAG 树形 JSONL**（每条记录带 `id` 与 `parentId`）：用户分叉重试、做上下文压缩、甚至隐藏出错的一轮，都只需向文件尾追加新节点，发给模型前再按当前叶节点动态投影出干净消息流 [13]。
   - 在多会话 Control Plane（T3 Code，commit `42444929`）里，核心采用经典的 **SQLite Event Sourcing + Transactional Outbox** 劈开“记账”与“干脏活”：纯内存决策器完成裁决后，在单个 SQLite 事务内原子写入幂等回执、事件、投影与 Outbox 任务；同时将副作用清晰分为两类——崩溃后即失效的**进程绑定副作用**（如活跃子进程流）与崩溃后可安全重排的**可重放副作用**，避免重启时产生幽灵操作 [14]。
2. **回滚铁律：Provider-First（先回滚对话记忆，再还原磁盘快照）**
   - 如果用户要把一次跑歪的 Coding Agent 会话回退到 3 步之前，顺序千万不能反。先还原磁盘文件再回滚 Agent 会话时，一旦第二步失败，就会酿成“磁盘已经退回旧代码、模型脑子里还记着新修改”的时空错乱。T3 Code（`apps/server/src/vcs/GitVcsDriver.ts`）采用 **Provider-First 回滚顺序**——先回滚 Provider 线程记忆，再恢复隐藏 Git Ref 检查点快照（通过隔离 `GIT_INDEX_FILE` 依次执行 `write-tree` + `commit-tree` + `update-ref` 写入隐藏 Ref，完全不污染用户暂存区与提交历史），并配合路径包含级读写锁防止重叠工作区并发踩踏 [14]。
3. **高频流式输出与远程控制的工程底线**
   - **子进程 JSONL 分帧避坑**：控制面通过 stdio 管道驱动 Harness 子进程时，切忌直接套用 Node 原生 `readline`——它默认把合法的 Unicode 行分隔符 `U+2028` / `U+2029` 当成换行切碎一条完整 JSON 帧；Pi（参见 `packages/coding-agent/test/rpc-jsonl.test.ts` 的专项分帧测试）与 T3 Code 均刻意实现严格按 `\n` 切分的 LF-JSONL 分帧器 [13][14]。
   - **旁路数据库 + 背压熔断**：当多个并发 Agent 疯狂吐出构建日志与 Markdown Token 时，实时终端输出流应**彻底旁路关系型数据库**，在内存里做短窗口合并（Coalescing）并对慢客户端设置硬字节上限熔断，防止单个卡顿的前端把整个控制面拖到 OOM [14]。
   - **控制面与数据面分离**：若提供手机/Web 远程控制本地开发机上的 Agent，应把控制发现面与加密数据通道（如 WireGuard / Tailscale 或按需隧道）解耦，避免让中心转发服务器替所有用户中转海量终端输出与代码 Diff 流量 [14]。
4. **运行中指令投递状态机与多 Provider 能力协商**
   - 当控制面同时纳管 Codex、Claude Code、Pi 与 OpenCode 等异构运行时，“用户在执行中途发来一条纠偏指令”绝不能写死成一套逻辑。T3 Code（commit `42444929`，`CommandPolicy.ts`）把控制面投递抽象为 **`thread → run → attempt → provider turn`** 四层模型，并先查 **`CommandPolicyCapability`**（涵盖 `active_steering`、`queued_messages`、`interrupt_restart_steering`、`native_fork`、`rollback_snapshot` 等能力声明），再把策略与能力分两步裁决 [14]：
     - **路由优先级**：已有活跃 turn 时优先 **`active_steering`**（Codex 用 `turn/steer` + `expectedTurnId` 乐观锁，Claude 用先登记 `pendingSteers` 再 `offer` + 回显确认，OpenCode v2 用稳定 inbox ID），次选排队，**最后才走 `interrupt_restart`**——因为中断重启不仅损失已生成的流式上下文，还会**直接杀掉该 turn 下正在跑的原生 Subagent**；走 `interrupt_restart` 时则在投影里新建 `attemptOrdinal + 1`，原轨迹完整留存审计。
     - **三条高频并发竞态红线**：① **`/compact` 压缩期间严禁插队**（强制排队为独立后续 turn）；② **目标 turn 在命令落库后、adapter 投递前恰好自然结束**，控制面必须识别拒收并用原 `messageId` 与确定性命令 ID 自动改投新轮，避免用户指令人间蒸发；③ **中断 RPC 返回 ≠ 旧 turn 已经终止**，重启必须等待旧 turn/attempt 投影真正退出运行态后再启动新 attempt，否则新旧事件流会互相踩踏。
   - 当这套控制面进一步迁往云端多机调度时，检查点还需与工作区增量快照绑定并配合优雅排水与孤儿回收，我们将在[第 12 章 §12.3](../part-05-eval-observability/ch12-production-platform.md)继续沿这条主线收口。

> **一线手记（Keith）：凌晨 3 点无人值守切流的 5 道确定性保险与租约围栏**
>
> 真正考验 Control Plane 功力的，不是白天盯着终端跑 Demo，而是你敢不敢把一项自动变更任务排在凌晨 3 点定时执行、然后关灯去睡觉。踩过几次半夜告警后，我给自己立了五条死规矩，全是不靠模型“自觉”的确定性保险：
>
> 1. **切开“接单”“跑完”与“真生效”**：异步接口回一个 HTTP `202` 只代表队列接单了，不代表落盘成功，更不代表线上流量切过去了。控制面必须把内部任务状态（`accepted / running / succeeded / failed / blocked`）与外部业务 `live` 状态彻底劈开——执行器喊一句“成功”不算数，只有独立健康探针回读线上路由真生效，才允许推进到 `live`。
> 2. **用单调 `lease_epoch` 租约围栏挡死僵尸 Worker**：分布式定时任务最阴险的故障不是进程挂了，而是老 Worker 卡死（GC 停顿或网络抖动）导致租约超时、新 Worker 接管重跑之后，老进程突然缓过气来继续往库里盖终态。解决办法很硬核也很朴素——在检查点表里挂一个单调递增的 **`lease_epoch`**，每次抢占租约原子加一，Worker 每次落盘检查点或写终态都必须在 `WHERE session_id = $1 AND lease_epoch = $expected_epoch` 里做 CAS 校验，影响行数为 `0` 就立刻自杀退出。配套生产参考建表脚本可直接参考 [schema.sql](../../code-examples/infra/schema.sql) 与环回启动配置 [docker-compose.yml](../../code-examples/infra/docker-compose.yml)。
> 3. **宿主超时绝不等于远端动作撤回**：Node.js 里 `AbortController` 触发超时，只是把宿主这边的等待句柄剪断了，已经发出去的底层指令（比如无头浏览器的 CDP 点击提交，或已经落到网关的写请求）并不会跟着时光倒流。超时分支必须显式确认底层资源释放、先查远端状态再决定是否幂等补偿，绝不能当无事发生。
> 4. **给半夜自动切流上齐前置保险**：切流前先打一份加密冷备快照（留好一键回退路）；所有关联子进程收口进单一进程组，清理时整组回收不留孤儿；任何高风险自动动作默认 **`fail-closed`**——拿不准、探针超时或前置校验缺数据，宁可挂在 `blocked` 等天亮人来点确认，绝不硬着头皮切流。
> 5. **崩溃副作用先分类再重排**：这一点和上文 `pingdotgg/t3code@42444929` 在 Transactional Outbox 里做的崩溃分类不谋而合——像活跃子进程流、浏览器会话句柄这类 **`PROCESS_BOUND`** 副作用，宿主机一旦崩掉就直接作废丢弃；只有严格满足幂等契约的 **`REPLAY_SAFE`** 任务，才在进程重启后重新入队投递 [14]。把这两类切干净，重启时才不会冒出一堆没人认领的幽灵操作。

到这里，我们已经把 Agent 的“大脑循环（第 1–4 章）”“记忆与沙箱（第 5–6 章）”以及“多 Agent 隔离与持久控制面（第 7–8 章）”彻底组装成形。但如果放任这样一个具备持久化执行力和外部写权限的 Agent 直接面对真实互联网数据，一封夹带恶意指令的客户邮件就可能让它悄悄把内部机密发往黑客服务器。接下来进入第四篇，我们直面生产落地的底线命题——安全、最小代理权与信任边界。

---

> **2026 生态版本快照**
>
> - **长期不变的持久执行不变量**：乘性失败率、追加写事件日志、原子刷盘检查点（临时文件 + `fsync` + `rename`）、端到端不可变业务幂等键、单调 `lease_epoch` 租约围栏、Provider-First 回滚顺序，以及 `PROCESS_BOUND` / `REPLAY_SAFE` 副作用分流，都属于分布式系统的基础约束，不随编排框架更迭而失效。
> - **2026 年末生态锚点**：本章选型对照与源码案例锚定于 2026 年末的公开版本——包括 Temporal Python SDK 公测的 `temporalio-langgraph` 插件、Restate 单二进制 Rust Virtual Objects、DBOS（`dbos-transact-ts` / `dbos-transact`）、Cloudflare Workflows、LangGraph Checkpointers、MCP `2026-07-28` 无状态 Streamable HTTP 与异步任务扩展、AG-UI 1.0，以及 `earendil-works/pi@cb45898` 与 `pingdotgg/t3code@42444929`。选型落地前请对照各项目最新发版说明，全书权威出处统一索引见 [附录 B](../../appendix/appendix-b-references.md)。

---

## 动手练习

1. **真实跨 OS 子进程重启与断尾截断演练**：进入 `code-examples/` 运行 `npm test`，重点阅读并单跑 [zero-mock-mcp-lab.test.ts](../../code-examples/tests/zero-mock-mcp-lab.test.ts)（L799–L979）里用独立 Node.js 子进程落盘检查点与前两条事件、再由父进程重启续写第 3 条事件（验证 `seq` 严格递增为 `[1, 2, 3]`）的真实跨进程用例。随后基于 [event-store.ts](../../code-examples/src/runtime/event-store.ts) 手动向生成的 `v2.<hex>.events.jsonl` 末尾分别写入“不带 `\n` 的半截 JSON”和“带 `\n` 的损坏 JSON”，调用 `append()` 与 `readAll()`，亲眼验证“未换行断尾自动原子裁切、完整坏行 Fail-Closed 报错”的边界。
2. **亲手复现双写崩溃窗口与端到端幂等**：基于 [durable-runner.ts](../../code-examples/src/runtime/durable-runner.ts) 的 `executeIdempotentEffect()` 写一个小型测试夹具——模拟支付网关已扣款记账，但在 `store.save(updated)` 落盘前人为抛出断电异常；接着新建一个 `FileCheckpointStore` 实例重跑同一请求，对比“下游不做幂等去重”与“透传不可变业务 `requestId` 由下游同键去重”两种做法下的真实扣款次数，切身体会 At-Least-Once 如何收束为端到端 Effectively-Once。
3. **在本地 PostgreSQL 上实测 `lease_epoch` 租约围栏**：按 [docker-compose.yml](../../code-examples/infra/docker-compose.yml) 启动仅监听 `127.0.0.1:5432` 的 PostgreSQL 17 容器（自动执行 [schema.sql](../../code-examples/infra/schema.sql) 初始化 `agent_events`、`agent_checkpoints` 与 `idempotent_effects` 三张表）。开两个 `psql` 终端分别扮演 Worker A（拿到 `lease_epoch = 1`）与租约过期后接管的 Worker B（CAS 递增为 `lease_epoch = 2`），验证当僵尸 Worker A 带着 `WHERE session_id = 's-demo' AND lease_epoch = 1` 试图回写终态时，数据库返回 `UPDATE 0`，彻底保住 Worker B 的新状态。

---

## 本章参考与出处

[1] Shunyu Yao et al. (2024-06-17). *τ-bench: A Benchmark for Tool-Agent-User Interaction in Real-World Domains*. https://arxiv.org/abs/2406.12045 — 提出衡量同一多轮工具交互任务在独立重复 $k$ 次试验中全部成功概率的 `pass^k` 指标，揭示 Agent 重复执行一致性的衰减问题。

[2] Anthropic (2026). *Demystifying evals for AI agents*. https://www.anthropic.com/research/demystifying-evals-for-ai-agents — 总结 Agent 评测方法论，指出需结合 `pass@k` 与 `pass^k` 刻画随机性与连续执行稳定性。

[3] Yichao "Peak" Ji / Manus (2025-07). *Context Engineering for AI Agents: Lessons from Building Manus*. https://manus.im/blog/Context-Engineering-for-AI-Agents-Lessons-from-Building-Manus — 强调维持仅追加历史与高 KV Cache 命中率对长程 Agent 成本与延迟的核心影响。

[4] Anthropic. *Prompt caching — Claude Platform Docs*. https://platform.claude.com/docs/en/build-with-claude/prompt-caching — 明确官方缓存计费规则（缓存读取 0.1×、5 分钟 TTL 写入 1.25×、1 小时 TTL 写入 2×），支撑长休眠审批与崩溃重跑的成本分析。

[5] Agent-User Interaction (AG-UI) Protocol. https://docs.ag-ui.com/introduction — 标准化 Agent Control Plane 与前端 UI 间的实时双向事件流（SSE/WebSocket）、工具进度与状态增量同步。

[6] LangChain. *LangGraph*. https://github.com/langchain-ai/langgraph — 提供图级状态持久化 Checkpointer 与 `interrupt()` 人机协同挂起/恢复原语。

[7] Temporal. *Durable Execution Engine & TypeScript SDK*. https://github.com/temporalio/temporal & https://github.com/temporalio/sdk-typescript — 基于事件溯源历史、确定性重放与 Activity 隔离的企业级持久执行引擎。

[8] Temporal (updated 2026-11-23). *LangGraph integration — Temporal Python SDK Documentation*. https://docs.temporal.io/develop/python/integrations/langgraph — 官方 Python SDK 公测集成插件 `temporalio-langgraph` 文档，支持将 LangGraph `StateGraph` 与 Functional API 节点包装为具备自动重试、超时与崩溃恢复能力的 Temporal Activity。

[9] Restate. *Durable Execution with Virtual Objects*. https://github.com/restatedev/restate — 基于单二进制 Rust 引擎与 Virtual Objects Actor 模型实现日志化持久执行，通过独占处理器提供单键串行并发控制、共享处理器支持并发只读查询。

[10] DBOS. *Transactional Durable Execution (`dbos-transact-ts`)*. https://github.com/dbos-inc/dbos-transact-ts — 以嵌入式库复用现有数据库事务日志记录检查点，无需部署独立编排集群（TypeScript SDK 使用 PostgreSQL 作为系统库，Python `dbos-transact` 支持 PostgreSQL 与 SQLite）。

[11] Cloudflare (updated 2026-11-30). *Cloudflare Workflows Documentation*. https://developers.cloudflare.com/workflows/ — 运行于 Cloudflare Workers 的边缘持久工作流文档，提供 `step.do()` 自动重试步骤与跨小时/跨周休眠的 `step.waitForEvent()` 原语。

[12] Model Context Protocol Specification (`2026-07-28`). https://modelcontextprotocol.io/specification/2026-07-28 — 2026-07-28 版推进无状态 Streamable HTTP 与异步任务扩展（`io.modelcontextprotocol/tasks`），天然契合无状态 Harness Worker 与 Control Plane 的水平解耦。

[13] Mario Zechner / Earendil Works. *Pi Coding Agent (`earendil-works/pi`, commit `cb45898`)*. https://github.com/earendil-works/pi — 开源极简 Agent Harness，支撑第 8.5 节关于单会话 DAG 树形 JSONL 持久化与严格 LF-JSONL 管道分帧（`packages/coding-agent/test/rpc-jsonl.test.ts`）的源码级对照。

[14] Ping Labs. *T3 Code (`pingdotgg/t3code`, commit `42444929`)*. https://github.com/pingdotgg/t3code — 开源多 Provider Agent Control Plane，支撑第 8.5 节关于 SQLite 事件溯源、Transactional Outbox、借助隔离 `GIT_INDEX_FILE` + `write-tree` + `commit-tree` + `update-ref` 写入隐藏 Git Ref 检查点（`apps/server/src/vcs/GitVcsDriver.ts`）、Provider-First 回滚及流式背压熔断的源码级对照。
