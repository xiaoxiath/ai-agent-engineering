# 第 6 章 执行沙箱与环境隔离（从进程到 MicroVM）

上线前夜，数据分析 Agent 的负责人自信地表示“我们全跑在 Docker 容器里，已经隔离到位”，并将生产只读数据库的连接串和 `OPENAI_API_KEY` 通过环境变量注入容器，方便 Agent 写 Python 脚本拉取数据。三天后，一位外部用户上传了带有隐藏注释的 CSV 报表，表头中夹带了一句间接 Prompt 注入。Agent 执行了一条带管道的 Shell 命令，不到两秒，容器里的 API 密钥和内部服务地址就被打包发往陌生公网域名；更严重的是，复盘时安全团队发现该宿主机上还混跑着其他租户的容器——一旦攻击者触发共享内核提权漏洞，整台物理机就会随之失守。

这个案例直指 2026 年 Agent 工程最核心的安全转折点：**一旦你决定“给 Agent 一台电脑”（执行 Shell、修改文件、安装依赖、运行脚本），你面对的就不再是普通的微服务容器编排，而是多租户不可信代码执行问题**。默认基于 `runc` 共享宿主机内核的普通 Docker 容器，已经不再是生产级安全边界。

---

## 6.1 为什么“给 Agent 一台电脑”等同于运行不可信代码

许多研发团队习惯把 Agent 当成“更聪明的业务脚本”，觉得既然提示词是自己写的，Agent 跑的代码就属于“自家可信代码”。这种假设在生产环境里极其危险，因为 Agent 执行环境同时叠加了两重失控来源。

**第一重来源是概率模型的非恶意误操作。** 哪怕没有任何外部攻击者，LLM 在排查报错、清理临时目录或编写循环脚本时，依然可能生成破坏性命令：把相对路径拼错导致删光工作区、写出死循环吃满整机内存、或者把几百兆日志一口气打印到标准输出，直接撑爆宿主机内存与后续上下文预算。

**第二重来源是间接 Prompt 注入驱动的恶意执行。** 在 2025 年 12 月发布的 *OWASP Top 10 for Agentic Applications for 2026* 中，**ASI05（Unexpected Code Execution，非预期代码执行）** 被列为自主 Agent 的十大核心风险之一 [1]。只要你的 Agent 同时具备读外部内容（网页、Issue、邮件、第三方依赖包 README）与执行代码的权力，攻击者根本不需要攻破你的防火墙——把恶意指令藏在数据里，就能借 Agent 的手在你的机器上运行任意代码。

结合 Simon Willison 提出的「致命三要素（私有数据 + 不可信内容 + 外部通信）」[2]，以及 Google DeepMind 与 ETH Zürich（Debenedetti 等，arXiv:2503.18813）在 *CaMeL*（2025）论文中指出的根源——大语言模型天然将控制流与数据流混在同一段文本上下文里处理 [3]，安全架构师必须接受一个反直觉但至关重要的前提：**不要指望靠提示词说服模型“别干坏事”，而要假设沙箱内部随时可能已经被攻击者完全接管**。

既然这么危险，能不能干脆禁止 Agent 执行代码？恰恰相反，代码执行正在成为高效 Agent 的标配。Anthropic 在 *Code execution with MCP*（2025）中展示，让 Agent 在执行环境里写代码按需组合工具并就地过滤中间数据，能大幅减轻上下文压力 [4]；Cloudflare 的 *Code Mode*（2025/2026）更把覆盖 2,500+ 端点的庞大 API 折叠为 `search()` 与 `execute()` 约 1,000 tokens，把编排逻辑下沉给动态沙箱中的 TypeScript 代码 [5]。越是离不开代码执行，隔离地基就必须打得越硬。

那么，为什么大家熟悉的普通 Docker 容器扛不住？用一句生活比喻就能讲透：**普通 Linux 容器（`namespaces` + `cgroups` + `runc`）只是给不同租客隔出了各自的房间门牌号和水电限额，但整栋公寓共用同一套地下的宿主机 Linux 内核。** 房门看着上锁了，墙体却是石膏板——只要恶意代码在容器里找到一个宿主机内核的系统调用（syscall）漏洞或错误挂载的敏感路径，就能直接穿墙提权，接管宿主机与同机所有其他租户。

---

## 6.2 隔离光谱解剖：三层递进的 OS/虚拟化边界与正交的 V8 Isolates 分支

给不可信代码划边界，工程界并没有“一刀切”的线性阶梯。面向通用 OS/POSIX 代码执行，安全边界确实呈现**三层递进加固**（OS 进程受限 → 用户态应用内核 gVisor → 硬件虚拟化 MicroVM）；但面向纯短生命周期 JS/TS/Wasm 编排，还存在一条**正交的轻量分支——V8 Isolates 边缘沙箱**（它并不是“比 MicroVM 更强的第 4 层”，而是用裁剪完整 OS 能力换取极速启动与不同攻击面的另一条路线）。选型时，必须同时看清每一类方案的**执行环境、宿主信任边界与开放能力**（见图 6-1）：

![图 6-1：执行沙箱隔离光谱：三级 OS/虚拟化递进与正交 V8 Isolates 分支](../../assets/diagrams/ch06-isolation-spectrum.svg)

### 层级 1：OS 进程受限包装与本地 OS 沙箱（本地受控开发辅助）

这是最轻的一层：不启动虚拟化，直接在宿主机进程模型之上叠加约束。需要严格区分两个子层级：仅靠应用层的**受信命令包装器（Trusted-Command Subprocess Wrapper）**——如可执行命令白名单、强制 **`shell: false`** 杜绝 Shell 元字符注入、`fs.realpath` 工作目录校验与环境变量脱敏——本质上仍在宿主机 OS UID 权限下运行，**并不是真正的文件系统监狱**；只有进一步叠加操作系统级强制访问控制（如 Linux 的 **Bubblewrap + Landlock LSM + Seccomp-BPF**，或 macOS 的 **Seatbelt**），才能在内核侧把子进程允许读写的路径、网络和系统调用收紧到最小集合。生产落地中，OpenAI Codex（`openai/codex`）[15] 采用了**「声明式命令策略（`execpolicy`）+ 沙箱优先、受阻再进程内升权（Sandboxed-First → In-Band Escalation）」**模式：命令先过允许/询问/禁止三态规则表，再默认落进断网只读或工作区受限的本地 OS 沙箱静默运行；只有当命令被沙箱挡下且确实需要突破边界（如联网拉依赖）时，才由 Agent 附带上下文理由触发人类审批——在不降低默认拒绝底线的前提下，大幅削减无意义的同步弹窗（呼应第 14 章可逆性兑换律）。

> **失效边界（严守红线）**：即便叠加了本地 OS 沙箱，该层级仍与宿主机共享同一内核；而仅靠应用层命令包装器时，若白名单放行了参数可读取任意路径的工具（如 `cat /etc/hosts`）或自带脚本/配置钩子的工具（如 `git -c`、`npm run`、`python3`），子进程依然具备宿主机当前 UID 的文件读写与网络权限。2026 年 12 月 Anthropic 针对 Claude Code 本地沙箱的实践指南进一步阐明了各项配置的实际边界 [16]：① 仅靠命令文本级的 `deny` 规则拦不住 `npm test` 里被投毒的 `node_modules` 依赖在运行期直接读取 `.env` 或 SSH 密钥并外发；开启本地沙箱后，**拦截 `.env` 仍依赖显式配置 `Read(.env)` 等文件拒绝规则**（由沙箱下沉至 OS 层对子进程强制生效），SSH 密钥虽通常默认拦截但部分桌面会话与旧版本存在例外（仍须保留 `Read(~/.ssh/**)`），严格模式则需配合 `allowUnsandboxedCommands: false`（禁止退回沙箱外重试）、`failIfUnavailable: true`（沙箱不可用则拒绝启动）以及在 `sandbox.credentials.envVars` 中逐项声明 `mode: "deny"` 才能在命令执行前剥离 Shell 导出的令牌；② **本地沙箱只能拦错、并非硬安全边界**，且默认只覆盖 Shell 子命令及其派生进程——**Agent 自身的文件工具、MCP Server 与本地 Hooks 均运行在沙箱之外**；③ 克隆下来的陌生仓库自带的 `.claude/settings.json` 可能放宽甚至关闭用户本机的沙箱配置，启动前必须先行审查；④ 会话整体仍运行在存有个人凭证与私密文件的开发机上。因此，本地 OS 沙箱**只适合开发者本机的受控单人场景**，**不可用于多租户 SaaS 生产环境或执行不可信代码**。

### 层级 2：用户态应用内核（gVisor）

如果说普通容器是“让租客直接操作宿主机内核”，那么 Google 开源的 **gVisor**（`gvisor/gvisor`）[6] 就是在容器和宿主机内核之间塞进了一道用 Go 编写的**用户态应用内核（Sentry）**。沙箱内进程发出的绝大多数 Linux 系统调用不再直达宿主机内核，而是被 gVisor 在用户态截获并自行处理，最终只有极少数受控调用才会落到宿主机内核上，显著压缩了共享内核逃逸的攻击面 [6]。

gVisor 的工程甜点在于**不强制要求宿主机开启嵌套硬件虚拟化**。在许多不支持 KVM 透传的常规公有云虚拟机实例上，你可以直接用 gVisor 强化容器隔离；同时它对 **GPU 设备挂载与 AI 算力工作负载**的适配往往比纯 MicroVM 更顺畅（例如 Modal 的沙箱隔离层就依托 gVisor 拦截系统调用并承接 GPU 负载 [6][7]）。

> **失效边界**：由于大量系统调用要经用户态拦截转发，高并发高频 syscall 密集型 I/O（例如海量小文件编译或高频网络包处理）会引入可感知的额外开销，极少数生僻的 Linux 内核特性也可能存在兼容差异；而在需要硬件级独立内核的强合规场景下，其隔离模型仍不同于独立内核 MicroVM（架构推断）。

### 层级 3：硬件虚拟化 MicroVM（Firecracker / Cloud Hypervisor / Kata）

传统虚拟机虽然提供独立内核隔离，但过去因为要模拟 BIOS、显卡、声卡等几十种老旧硬件，动辄启动几十秒、空载吃掉几百兆内存，根本撑不起按需拉起的 Agent 会话。

AWS 在 USENIX NSDI 2020 论文中发布的 **Firecracker**（`firecracker-microvm/firecracker`）[8] 打破了“强隔离与快启动不可兼得”的僵局。它基于 Linux KVM 构建极简虚拟机监控器（VMM），果断砍掉所有非必要遗留设备，只保留精简的 VirtIO 网络与块设备接口，从而为每个租户或每次 Agent 会话提供**独立的 Guest Linux 内核与硬件辅助虚拟化边界**，同时实现**亚秒级冷启动**与极低单机内存占用 [8]。同属硬件虚拟化阵营的常见组件还包括 Cloud Hypervisor 以及支持以 VM 形式运行容器镜像的 Kata Containers。

即便恶意代码在 Firecracker MicroVM 内提权拿到 `root`，甚至攻破了虚拟机内部的 Guest Linux 内核，它仍需继续跨越 **KVM 硬件虚拟化边界与极简 VMM** 这道防线。需要清醒认识的是：**没有任何隔离技术是绝对不可攻破的**——KVM 与 VMM 代码本身依然是需要持续修补的宿主信任基（TCB）；但相比所有租户共用一颗庞大宿主机 Linux 内核，MicroVM 将宿主机攻击面收敛到了极小的虚拟化接口集合，因此成为当前多租户通用 Agent 代码执行中最受青睐的强隔离路线之一。

> **失效边界**：MicroVM 依赖宿主机支持 KVM 硬件虚拟化（云上往往需要裸金属实例或支持嵌套虚拟化的特定机型），其网络编排、镜像构建和 GPU 直通运维复杂度显著高于普通容器；如果 Agent 只是为了跑 10 行过滤 JSON 的胶水代码，拉起一整台独立 Linux 内核又显得杀鸡用牛刀。

### 正交轻量分支：V8 Isolates 边缘沙箱

当 Agent 根本不需要完整的 Linux Shell、本地文件系统或 Python C 扩展，而只是运行短生命周期的 JavaScript/TypeScript 或 WebAssembly（Wasm）代码去编排 API 与过滤数据时，可以跳出“给它一台 Linux 机器”的思路，转向这条**正交的轻量运行时分支——V8 Isolates**。它在单个引擎进程内为每次执行分配隔离的内存堆与执行上下文，直接拿掉了 POSIX Shell、系统调用与本地磁盘这一整片传统 OS 攻击面。

Cloudflare 的 *Code Mode* 实践正是这一思路的典型代表：Agent 把多步骤接口编排写成一小段 TypeScript，交给动态隔离沙箱毫秒级跑完，只把精简后的最终结果返回主上下文 [5]。

> **失效边界**：千万不要把 V8 Isolates 误解为“比 MicroVM 更强的一层”。它在安全模型上只是**转换了攻击面而非消除攻击面**——历史上 **V8 JIT 编译器漏洞与内存安全缺陷**是一类典型的引擎沙箱逃逸风险（与 Firecracker 面对的 KVM/VMM 攻击面分属不同维度，线上多租户部署通常仍需叠加进程级/OS 隔离与硬件内存防护做纵深防御）。同时，它不是通用计算机环境：一旦任务需要 `git`、`gcc`、系统 CLI 工具或依赖原生 C/C++ 扩展的 Python 生态（如 Pandas、PyTorch），就必须回到 MicroVM 或 gVisor。

| 方案分类 | 执行环境 | 宿主信任边界 | 开放能力 | 代表技术与典型边界 |
| :--- | :--- | :--- | :--- | :--- |
| **OS 进程受限包装 / 本地 OS 沙箱** | 宿主机 OS 进程（共享宿主机内核） | 应用白名单 + 可选本地 LSM（Landlock / Seccomp / Seatbelt）；纯应用包装仍受宿主机 UID 权限支配 | 仅受控白名单命令（或受限目录/syscall 集） | `LocalRestrictedSandbox` + 本地 LSM；仅限开发者本机受控场景，**严禁用于多租户生产或不可信代码** |
| **用户态应用内核** | 兼容 Linux 容器用户态环境 | 用户态 Sentry 拦截并模拟大多数 syscall，缩减宿主机内核直通面 | 完整 Linux 工具链、主流多语言生态、良好 GPU 挂载支持 | Google gVisor [6]；适合无 KVM 云机与 GPU 算力沙箱，高频小文件 syscall 开销较高 |
| **硬件虚拟化 MicroVM** | 独立 Guest Linux 内核 + 极简虚拟硬件 | KVM 硬件虚拟化 + 极简 VMM（KVM/VMM 仍为需持续修补的信任基） | 完整通用 Linux、Shell、任意多语言编译与依赖安装 | AWS Firecracker [8] / Cloud Hypervisor / Kata；多租户通用代码执行首选强隔离路线之一，依赖 KVM 机型 |
| **V8 Isolates（正交轻量分支）** | 引擎内隔离堆（无完整 POSIX OS） | 引擎内存隔离 + 运行时能力白名单（需防范 V8 JIT 漏洞并辅以纵深隔离） | 仅短生命周期 JS/TS/Wasm 计算与显式注入的受控绑定 | Cloudflare Code Mode 动态沙箱 [5]；极速 API 编排与数据过滤，不适合通用 Shell 或 Python 原生生态 |

---

## 6.3 2026 主流 Agent 沙箱基础设施选型矩阵

绝大多数业务团队没必要从零手搓 KVM 调度器与快照存储。2026 年的沙箱基础设施已经分化出三条非常清晰的落地路线，选型时盯紧**隔离内核、状态暂停/恢复能力、GPU 需求与研发态持久化**四个维度即可：

- **E2B（`e2b-dev/e2b`）**：开源的 Firecracker MicroVM 代码执行沙箱运行时 [9]。除了硬件级独立内核与快速冷启动，它最受长程 Agent 欢迎的特性是**保留文件系统与内存态的暂停与恢复（Pause/Resume）持久化能力** [9][11]。想象一个需要人工审批的复杂分析任务：Agent 已经在内存里加载好数据集并跑完前三步，现在停下来等人类点“同意”；挂起后空闲期不烧算力，审批通过再尝试唤醒续跑。但要注意，官方文档明确指出了暂停持久化的工程约束 [11]：暂停并非“无限期免费的魔法内存”，而是受**显式保留期/过期策略**、暂停操作耗时与偶发失败约束；一旦底层内存态无法恢复，业务侧必须具备降级为仅恢复文件系统或重新构建运行时的兜底路径。
- **Modal（Modal Sandboxes）**：面向高弹性计算与不可信代码隔离的托管沙箱平台，底层依托 **gVisor** 在用户态接管系统调用以提供强于常规容器的隔离 [6][7]，同时原生无缝衔接弹性 **GPU 算力**与分布式执行生态。当你的 Agent 需要跑模型微调、视频帧分析、本地视觉推理或重型 Python 科学计算时，Modal 省去了自己折腾 MicroVM GPU 直通的巨大工程泥潭。
- **Daytona（`daytonaio/daytona`）**：定位于**多层级隔离的弹性研发工作空间与沙箱基础设施** [10][12]。Daytona 并非只绑定单一 Firecracker 内核，而是按隔离与启动需求分层：默认面向研发工作空间提供极速 **OCI/Linux 容器**（共享宿主机内核、可实现亚 90ms 级快速启动与持久化依赖复用）；当业务需要更严格的多租户强隔离、独立内核或保留内存态的暂停/恢复时，则提供基于硬件虚拟化、独享内核的 **VM Sandboxes** [12]。
- **2026 状态化可回滚沙箱新支线：Fly.io Sprites 与 Turso AgentFS**：面对动辄数小时的长程编码与自我试错任务，社区在 2026 年进一步演进出两类强调“廉价回滚（Ctrl+Z）”与状态可审计的原生基元——**Fly.io Sprites** [13] 基于 Firecracker MicroVM 提供持久化磁盘、闲置自动休眠缩容到零以及秒级文件系统 Checkpoint 回滚，避免 Agent 改坏环境后从零重建；**Turso AgentFS** [14] 则另辟蹊径，把 Agent 的 POSIX 文件树、KV 上下文与工具操作审计封装进单个 SQLite 文件，原生获得写时复制（CoW）隔离、SQL 可查调试与轻量化快照分叉能力（适合本地与边缘态的文件层隔离，不能替代多租户硬件虚拟化内核边界）。

| 平台 / 方案 | 底层隔离路线 | 差异化工程强项 | 状态持久化特点 | GPU 友好度 | 典型首选场景与不适用边界 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **E2B** [9][11] | Firecracker MicroVM（独立内核） | 开源可自托管、快速冷启动、支持暂停/恢复 | 支持文件系统与内存态挂起，受显式保留期及可恢复性约束 [11] | 一般（偏通用 CPU 代码沙箱） | 交互式多步通用 Agent、含人工审批停顿的任务；重度 GPU 算力负载非强项 |
| **Modal** [7] | gVisor 用户态内核 | 弹性无服务器算力、原生按需挂 GPU | 支持文件系统卷挂载与沙箱快照管理 | **极佳** | AI 推理/数据处理/音视频等 GPU 密集型 Agent；若合规硬性要求独立 Guest 内核需审慎评估 |
| **Daytona** [10][12] | 多层级：默认 OCI/Linux 容器（共享内核、亚 90ms 启动），按需可选硬件虚拟化 **VM Sandboxes**（独立内核）[12] | 兼顾极速研发工作空间与高隔离多租户 VM 切换 | 容器层强于持久化研发目录复用；VM Sandbox 支持更强隔离与内存态暂停/恢复 [12] | 视底层部署节点而定 | 自主软件工程 Agent、持续迭代 PR 修复工作流；使用默认共享内核容器时不可直接等同于硬件隔离 |
| **Fly.io Sprites** [13] | Firecracker MicroVM（独立内核） | 持久化 Linux 计算机 + 闲置缩容至零 + 秒级 Checkpoint 回滚 | 持久化卷与低开销文件系统快照回滚，适合多轮试错撤销 | 一般 | 长程自主编码、需要频繁“改错即秒级回滚”的环境探索 |
| **Turso AgentFS** [14] | 单 SQLite 文件虚拟文件系统（应用/文件层 CoW） | 文件树 + KV + 审计合一，支持 SQL 查询与写时复制分叉 | 单文件快照同步，极易跨机搬运与回放调试 | 不涉及 | 本地开发隔离、状态审计与轻量实验分叉；**非内核级隔离，多租户需叠加 VM/容器** |
| **自建混合架构（架构推断）** | Firecracker（CPU）+ gVisor（GPU） | 数据完全不出 VPC、网络与审计策略 100% 自主 | 按业务自定义快照与对象存储回收策略 | 按集群池分别调度 | 有严格金融/政企内网合规要求且具备专职基础架构团队的中大型组织；小团队切忌过早自建 |

### 沙箱生命周期的三种工程模式

选完底层引擎，紧接着就要决定**单个沙箱实例活多久**。在真实线上系统中，沙箱生命周期通常分为三种模式（工程经验）：

1. **用完即焚（Ephemeral）**：单次工具调用或单次短任务结束后立即销毁实例，彻底消除残余文件与进程污染。最适合不可信文档转换、一次性数据分析脚本与自动化评测运行。
2. **快照挂起与恢复（Pause / Resume）**：任务进入人工审批（HITL）或漫长异步等待时，将内存与磁盘状态冻结为快照并释放计算配额，恢复时续跑（如 E2B 的持久化暂停能力 [9][11] 或 Daytona 的 VM Sandboxes [12]）。工程实现上必须显式配置保留期与过期上限，并处理挂起失败及“内存态不可恢复时降级仅恢复文件系统”的异常分支。
3. **会话级持久化工作区（Persistent Workspace）**：面向连续多轮迭代的软件工程任务，保留代码仓库、构建产物与依赖缓存（如 Daytona 的持久化研发工作空间 [10][12]），避免每次改两行代码都要重新拉取依赖并编译数分钟。

图 6-2 完整串起了从冷启动/快照创建、安全执行护栏、暂停与恢复降级分支，到超时/取消触发进程组强杀的完整状态机：

![图 6-2：沙箱暂停、恢复与进程组终止状态机](../../assets/diagrams/ch06-sandbox-lifecycle.svg)

> **失效边界**：沙箱活得越久，被污染的滞留窗口就越长。如果前一次间接 Prompt 注入悄悄改写了工作区里的 `.bashrc`、Git Hook 或本地构建脚本，持久化工作区就会把攻击带入下一轮执行。因此，**严禁跨租户或跨权限等级复用同一个持久化沙箱**；遇到高风险外部输入后，应强制回滚到干净基础快照或直接重建实例（工程经验）。

---

## 6.4 凭证隔离与网络出口治理：比选内核更容易踩的致命深坑

很多团队花两个月把 Firecracker MicroVM 搭得固若金汤，结果红队演练第一天还是 5 分钟宣告沦陷——不是内核逃逸，而是工程师亲手把“金库钥匙”塞进了牢房。

**深坑一：把真实密钥通过环境变量注入沙箱。** 只要 `OPENAI_API_KEY`、`GITHUB_TOKEN`、云厂商 AK/SK 或数据库密码以明文出现在沙箱的 `process.env` 或 `~/.netrc` 里，再坚固的硬件虚拟化都救不了你。只要一次间接 Prompt 注入让 Agent 跑一句 `env` 或者把配置文件内容塞进下一次 HTTP 响应里，真实密钥就已经永久泄露。

**工程解法：受控出站代理凭证注入（Egress Proxy Credential Injection，工程经验）。** 让真实密钥**永远停留在沙箱外部的可信控制面**，并且必须把授权粒度与 TLS 机制做到位——**仅仅核对“域名 + 路径白名单”远远不够**（例如同一 GitHub API 域名下，`GET /repos/org/app` 与 `DELETE /repos/org/app` 的破坏力天差地别，且开放重定向可能把注入的凭证转送到非预期目标）：

1. **沙箱侧无密钥与零直连**：沙箱内只拿到绑定当前任务会话的无权限占位令牌（例如 `PLACEHOLDER_GITHUB_TOKEN`），且沙箱自身没有公网直连路由；
2. **HTTPS 需要 TLS 终结型代理（而非普通 TCP 透传）**：由于现代 API 全走 HTTPS，简单的 `CONNECT` 透明隧道无法查看或改写加密请求头。要在出站 HTTPS 流量中动态注入真实凭证，必须部署 **TLS 终结型出站代理（TLS-Terminating Egress Proxy）**，在沙箱根证书库中注入控制面代理签发的受信任 CA（代理侧同时严格校验上游服务真实证书，避免中间人降级）；
3. **多维最小授权 + 重定向阻断 + 脱敏审计**：出站代理按**任务身份（Task Identity）、HTTP 方法、目标域名/路径及资源与参数作用域（Resource/Parameter Scope）**逐项鉴权，**默认拒绝未经校验的 HTTP 3xx 重定向**防止凭证借跳转外泄，校验通过后才在请求头动态替换注入真实密钥并转发上游，同时仅落盘**脱敏后的审计元数据**（严禁明文记录真实凭证或敏感请求体）。

图 6-3 清晰展示了合法受控出站与间接 Prompt 注入越权拦截两条路径的完整时序：

![图 6-3：零密钥沙箱与 TLS 终结 Egress Proxy 鉴权注入时序](../../assets/diagrams/ch06-credential-egress-proxy.svg)

这样一来，即便沙箱彻底被攻陷，攻击者翻遍内存和磁盘也找不到一把真实密钥；即使他拿着占位令牌去调用授权上游，也被锁死在该任务身份允许的 HTTP 方法、资源/参数作用域、无未校验重定向与限流配额之内。

这一机制已在 2026 年主流托管云端编码会话中落地为标准产品分层：例如 Claude Code 云端环境显式将普通 `Environment variables`（仅放测试值与非敏感配置，Agent 可直接读取）与 **`Network secrets`**（真实 API Key 在 HTTP 请求离开容器之后由外部代理注入，Agent 可以调用上游接口却永远看不到密钥原文）彻底切开 [16]。但企业选型时也必须看清托管云会话的合规边界：同一篇 2026 年 12 月实践指南明确注明，其托管云端会话目前**不支持** API Key 计费直连、第三方云厂商渠道、零数据留存（Zero Data Retention, ZDR）或客户托管加密密钥（CMEK），自托管环境尚在演进阶段 [16]。这恰恰解释了为何对数据主权与 ZDR 有硬要求的企业，不能把安全边界全部外包给托管云桌面，而必须掌握本章的**自托管 MicroVM + TLS 终结出站代理**与第 12 章的协议原生网关架构。

**深坑二：放任沙箱自由访问公网与内网。** 生产沙箱的网络默认策略必须是 **Default-Deny（默认全拒绝）**，按任务白名单放行（工程经验）：

- 如果任务只是跑本地单元测试或转换本地文档，**直接断开外网（无网卡 / 仅回环）** 是成本最低、效果最好的安全措施；
- 如果任务必须拉取依赖包，只放行受控镜像源或内部制品库；
- 务必在网络层彻底封禁云主机实例元数据服务地址（如 `169.254.169.254`）与企业内网私有网段，防止沙箱被当成跳板机，借 SSRF 窃取宿主机 IAM 临时角色凭证或横向扫描内网数据库。

**深坑三：把宿主机目录直接读写挂载进沙箱。** 不少团队为了图省事，直接把宿主机工程目录以读写模式挂载进容器，让 Agent 就地修改。一旦沙箱内的脚本写入恶意符号链接（symlink）指向宿主机敏感文件，或者误删挂载点内的无关目录，隔离边界就会从文件系统侧被直接穿透。更稳妥的做法是**输入拷贝或只读挂载（Read-Only Mount），输出写入独立产出目录**；任务结束后由控制面校验产出文件的真实路径、类型与体积，过滤掉任何符号链接后再安全拷贝回业务存储（工程经验）。

**深坑四：忽略非恶意资源自爆。** 死循环、Fork 炸弹和海量输出日志同样能把生产集群打挂。必须由**沙箱外部的控制面**强制实施三项硬上限：墙上时钟超时强杀（到点直接 `SIGKILL` 回收整个进程组或销毁 MicroVM）、CPU/内存/磁盘写入配额、以及 `stdout`/`stderr` 最大字节截断上限——既防止宿主机 OOM，也防止 Agent 一次 `cat` 几十兆日志文件直接把模型上下文窗口炸穿。

**深坑五：工具进程与 Agent 共用一个命名空间，或信任工作区自写回执（执行域三分隔离，工程经验）。** 即便把真实密钥挪进了外层代理，如果承载平台专有 CLI / MCP 工具的进程与 Agent 主循环及任意 Bash 命令挤在同一个进程命名空间里，被注入的脚本仍可能直接翻看工具二进制、嗅探内部参数或伪造发布成功回执。高并发云端生产中，更稳健的格局是把执行链路劈成**「执行域三分隔离」**（注意与第 12 章的连接/编排/执行“三平面”区分，此处聚焦单次运行内的权限切分）：

| 能力与可见资源 | Agent 进程域（独立命名空间） | 工具 / MCP 进程域（兄弟命名空间） | 远端凭证代理域（独立受控服务） |
| :--- | :--- | :--- | :--- |
| 工作区文件 | 读写（`/workspace`） | 按需读写 | 无直接挂载 |
| 模型通道与会话目录 | 受控访问 | **完全不可见** | 无需访问 |
| 共享离线依赖缓存 | 按需只读/写时复制 | **完全不可见** | 无需访问 |
| 平台专有 CLI / 发布工具 | **挂载遮蔽（不可见）** | 按需只读挂载 | 无需提供 |
| 长期业务密钥与公共存储写权限 | 无 | 无（仅持单次运行令牌） | **独占持有并执行** |

落地这套三分隔离时，还要同步钉牢四条工程约束：
1. **看清兄弟命名空间的边界**：Agent 域与工具域之间虽用 Linux 命名空间（例如 Bubblewrap 配合 `--unshare-pid --unshare-net --clearenv --cap-drop ALL` 与只读挂载约束）互相遮蔽，但仍**共享宿主机内核与挂载工作区**，不能等同于两台独立 MicroVM，高危多租户仍需外层 MicroVM 兜底；
2. **运行上下文开/关与在途排空**：控制面须在沙箱启动前向远端凭证代理打开单次运行上下文，提交终态前强制关闭——关闭时**先拒绝新请求、再等待已准入的外部写操作收口**，避免任务已提交后仍有延迟写入污染公共产物（注意本地超时兜底依赖底层调用真正受时间约束，超时本身不能证明远端写入未发生）；
3. **工作区自写回执不可信**：凡是 Agent 有权写入的工作区目录里冒出的“发布成功标记文件”，都可能是模型幻觉或注入伪造的；控制面只认远端代理的受控回执与私有清单；
4. **发布遵循「资源先写、入口最后写」**：上传多文件产物时，先将哈希命名的静态资源写完并核验，再将入口清单（manifest 或入口页）放到最后写入，缩短半成品窗口（若要求严格原子版本切换，还须配合不可变版本路径与入口条件更新，并衔接第 8 章的提交顺序）。

> **一线手记（Keith）：“低权限大脑 + 高权限遥控令牌”的伪隔离陷阱**
>
> 评审 Agent 安全架构时，我最怕见到一种自以为很聪明的“两层解耦设计”：**“低权限大脑 + 高权限遥控令牌”的伪隔离陷阱。**
>
> 很多个人工作流或企业中台习惯这样设计架构：最外层放一个轻量、低成本、表面几乎没有权限的“调度大脑”，每天负责读邮件、抓网页、盯群聊消息；内层藏一台 Full-Access 全权限工作台（能改整块磁盘、跑任意 Shell、调内部工具、发对外消息），外层大脑手里握着一枚能给内层派活的遥控令牌（API Key / RPC / Webhook）。画完架构图，团队往往松一口气：“外层没有写权限，内层不直接接触外部网页，两边已经隔离到位。”
>
> 换到攻击者视角审视一遍，隐患立刻暴露：**全系统每天吞吐最多不可信外部输入（陌生邮件、第三方页面、不可信群消息）的恰恰是外层大脑，而它手里偏偏握着一条能命令全权限工作台执行的通道。** 这不是进程隔离，而是替间接 Prompt 注入搭起了一座**混淆代理人（Confused Deputy）提权跳板**。攻击者根本不需要突破内层防火墙，只要在外部网页或邮件中嵌入一段诱导指令，让外层大脑按合法格式给内层派发任务，底层 Full-Access 工作台就会照常替他翻目录、跑命令、传数据。
>
> 真正的安全边界绝不能靠“低权限前端 + 全权限后端 + 无边界信任遥控通道”的拼凑结构，必须严格落回三条铁律：**默认只读**（凡接触外部不可信内容的链路，下游绝不授发全权派活令牌，只暴露最小只读视图）；**写操作显式审批与参数强绑定**（副作用动作脱离受污染上下文，由确定性控制面弹窗给人类核验具体目标参数并签发单次授权）；**操作系统 / MicroVM 硬边界 + 无密钥沙箱**（代码执行放进独立内核或强隔离沙箱，真实凭证留在外侧 TLS 终结出站代理里——哪怕整条遥控链被打穿，攻击者照样摸不到金库钥匙）。

---

## 6.5 工程落地：用 `SandboxProvider` 解耦本地开发与生产 MicroVM

团队落地沙箱最常见的架构债务，是在业务代码里到处散落着裸调 `child_process.exec` 或写死某家云沙箱的专有 SDK——本地跑单元测试离不开外网，上线换隔离引擎又得重写半套工具层。

正确的工程抽象非常薄：在 Harness 执行层定义一个统一的 **`SandboxProvider` 接口**，把隔离等级显式写进类型契约里。本地开发与 CI 单测注入作为**受信命令包装器（Trusted-Command Subprocess Wrapper）**的 `LocalRestrictedSandbox`，生产多租户或不可信代码执行环境通过依赖注入无缝切换为 E2B / Firecracker / gVisor Provider，上层 Agent 循环和工具路由一行代码不用动。

来看本书真实可运行并经过测试验证的 [sandbox-runner.ts](../../code-examples/src/sandbox/sandbox-runner.ts)。其上游 `SandboxExecRequest`（L17–L24）与 `SandboxExecResult`（L26–L33）原生接入了 `signal?: AbortSignal`（L23）以及 `timedOut`/`aborted`/`truncated` 状态字段，直接兑现第 2 章的协作取消契约；而真正把安全红线焊进编译期与启动期的，是下面这组隔离等级接口与本地策略契约：

```ts
// 来源：code-examples/src/sandbox/sandbox-runner.ts (L35-L46)
export interface SandboxProvider {
  readonly isolationLevel: "process_restricted" | "gvisor" | "microvm";
  exec(request: SandboxExecRequest): Promise<SandboxExecResult>;
}

export interface LocalSandboxPolicy {
  readonly workspaceRoot: string;
  /** Explicit executable allowlist (never pass raw strings to `/bin/sh -c`). */
  readonly allowedCommands: readonly string[];
  /** Minimal allowlisted env keys; secrets & HOME are omitted by default. */
  readonly allowedEnvKeys?: readonly string[];
}
```

留意 L36 的 `readonly isolationLevel: "process_restricted" | "gvisor" | "microvm"`：它不是装饰字段，而是供安全策略引擎做**硬性准入校验**的抓手——例如高危工具（运行用户上传脚本、执行任意依赖安装）在注册时可以硬性要求 `provider.isolationLevel === "microvm"`，从代码启动期就杜绝“不小心把本地命令包装器配到生产环境”的低级配置事故。

在具体的 `LocalRestrictedSandbox` 实现（[sandbox-runner.ts](../../code-examples/src/sandbox/sandbox-runner.ts), L48–L186）中，最容易在真实线上踩爆的暗礁莫过于**超时/取消时孙子进程残留挂死管道**——如果只调用 `child.kill("SIGKILL")`，一旦子进程又派生出持有同一 `stdout`/`stderr` 句柄的孙子进程，父进程退出后 `close` 事件会一直挂起、超时形同虚设。为此，`spawn` 在 POSIX 平台开启 `detached: true` 让子进程成为独立进程组组长（L104），超时或 `AbortSignal` 触发时调用下面这段 `killTree()` 一次性端掉整个进程组并立即销毁管道：

```ts
// 来源：code-examples/src/sandbox/sandbox-runner.ts (L117-L132)
      const killTree = () => {
        if (child.pid !== undefined) {
          try {
            if (isPosix) process.kill(-child.pid, "SIGKILL");
            else child.kill("SIGKILL");
          } catch {
            try {
              child.kill("SIGKILL");
            } catch {
              // Already exited
            }
          }
        }
        child.stdout.destroy();
        child.stderr.destroy();
      };
```

对照图 6-2 的安全执行护栏与 [sandbox-runner.ts](../../code-examples/src/sandbox/sandbox-runner.ts) 完整源码，`LocalRestrictedSandbox` 还把另外五项用线上事故换来的硬细节收口在同一个实现中：

- **强制 `shell: false` + 参数数组传参**（L99–L105）：直接调用操作系统 `execve` 族接口，彻底绕过 `/bin/sh -c` 解析；即便参数混入 `; rm -rf /` 或 `$(curl evil.com)`，也只会被当成字面字符串。
- **`fs.realpath` 工作目录规范化**（L70–L75）：对 `this.root` 与目标 `cwd` 都做 `realpath` 解析并以 `canonicalRoot + path.sep` 判定前缀，同时拦截 `/srv/workspace-secrets` 类同前缀绕过与符号链接偷渡。
- **最小白名单环境变量清洗并默认剔除 `HOME`**（L58、L78–L82）：仅拷贝显式白名单键（默认 `PATH`、`LANG`、`NODE_ENV`），既阻断 `AWS_*`/`OPENAI_API_KEY` 等宿主密钥透传，又减少子进程顺手探测 `~/.aws`、`~/.ssh` 等本地凭证文件的风险。
- **硬上下界钳制与 `AbortSignal` 联动清理**（L84–L96、L134–L155、L179–L183）：将 `timeoutMs` 钳制在 `100 ms–120 s`、`maxBytes` 钳制在 `256 B–1 MiB`；外层取消信号与墙上时钟超时共用同一套 `killTree()` + `finish(null)` 清理路径，退出时及时移除 `abort` 监听防止内存泄漏，并通过 `close`/`exit` 双事件避免残余句柄挂死结算 Promise。
- **`StringDecoder("utf8")` 防跨块中文乱码 + `truncated` 显式反馈**（L107–L108、L139–L140、L157–L168）：直接对每个 `Buffer` 分片做 `toString("utf8")` 会把跨块边界的多字节中文腰斩成 `U+FFFD` 乱码，改用 `StringDecoder("utf8")` 缓冲未完整字节并在 `finish` 中 `.end()` 收尾即可彻底规避；输出触及字节上限（默认 `32_768 bytes`）后置位 `truncated: true`，引导上层模型改用 `head`、关键词过滤或落盘读取（呼应第 5 章的文件系统范式）。

> **失效边界**：再次重申，`LocalRestrictedSandbox` 的 `isolationLevel` 是 `"process_restricted"`——它的定位是**本地受控环境的受信命令包装器与自动化测试替身，而非 OS 文件系统监狱**。因为它依然运行在宿主机 OS UID 权限之下，无法阻挡白名单命令通过参数（如 `cat /etc/hosts`）或子命令钩子（如 `git -c`、`npm run`）访问宿主资源。只要你的产品面向多租户用户，或允许 Agent 执行不可信输入驱动的任意脚本，上线时就必须将 `SandboxProvider` 背后的实现替换为基于 Firecracker MicroVM、gVisor 或强 OS 沙箱的隔离运行时，并叠加 6.4 节的 TLS 终结型出站代理凭证注入与 Default-Deny 网络策略。

### 进阶延伸：持久交互终端（PTY）与集群调度分界

上面的 `SandboxProvider.exec` 聚焦单次受控命令执行；在长程交互式开发场景中，运行 `npm run dev` 或 `pytest --watch` 等常驻进程还需升级为**带唯一 ID、有界回滚缓冲、支持断线重连与回合末进程树回收的持久 PTY 会话**（如 Codex App Server 的 `command/exec` 与 T3 Code 的 `NodePtyAdapter`），并对超大日志实行“摘要回传 + 全量落盘”。至于当并发沙箱规模化上云后的同质预热池（Warm Pool）、工作区跨机快照恢复与孤儿回收调度，则在[第 12 章 §12.3](../part-05-eval-observability/ch12-production-platform.md)统一展开，本章聚焦守住单沙箱的隔离与凭证红线。

至此，第二部分从上下文、工具、记忆文件系统到执行沙箱，已经把单个 Agent 运转所需的“感知、记忆与手脚”全部装配完毕。当单个 Agent 面临跨越数小时的长程流程、多角色协作分工与进程崩溃恢复时，一套简单的**有界 Agent 循环**就不够用了——下一部分，我们将进入编排架构与持久化运行时的核心深水区。

> **2026 生态版本快照**
>
> 2026 年生产级 Agent 沙箱已稳定收敛为三条通用隔离主线加一条正交轻量分支：**Firecracker MicroVM**（独立 Guest Linux 内核，代表开源运行时 **E2B** 提供带保留期约束的 Pause/Resume）、**gVisor** 用户态内核（代表平台 **Modal Sandboxes**，对弹性 GPU 与无 KVM 云机友好）、**多层级研发工作空间**（**Daytona** 默认亚 90ms OCI/Linux 容器 + 按需硬件虚拟化 **VM Sandboxes**），以及专攻短生命周期 JS/TS/Wasm 编排的 **V8 Isolates**（Cloudflare Code Mode）。在产品落地层，Claude Code 2026 年底实践同时展示了本地 OS 沙箱的覆盖边界（不含宿主文件工具/MCP/Hooks）、云端 `Network secrets` 外部注入，以及托管云会话在 ZDR / CMEK / 第三方云渠道上的企业合规缺口 [16]。安全基准对齐 **OWASP Top 10 for Agentic Applications for 2026（2025-12-09）** 的 **ASI05（Unexpected Code Execution）**，零密钥沙箱 + TLS 终结 Egress Proxy + Default-Deny 网络成为多租户底线。完整参考与版本索引见 [附录 B](../../appendix/appendix-b-references.md)。

---

## 动手练习

1. **压测 `AbortSignal` 级联强杀与多字节 UTF-8 截断防乱码**：阅读 [sandbox-runner.ts](../../code-examples/src/sandbox/sandbox-runner.ts) 的进程组强杀 `killTree()`（L117–L132）与 `StringDecoder("utf8")` 分片截断逻辑（L157–L168），在 [sandbox-multiagent-runtime.test.ts](../../code-examples/tests/sandbox-multiagent-runtime.test.ts) 中新增两条回归用例：（a）用 `AbortController` 启动一个会派生孙子进程的 Node 脚本，在 `150ms` 主动触发 `abort()`，验证 `aborted === true`、`timedOut === false` 且总耗时低于 `2000ms`；（b）让子进程循环输出中文字符直到超出 `maxOutputBytes: 256`，验证 `truncated === true` 且 `stdout` 末尾不含 `\uFFFD` 乱码替换字符。运行 `cd code-examples && npm test` 确认通过。
2. **用 `isolationLevel` 焊死生产准入护栏**：参考 [sandbox-runner.ts](../../code-examples/src/sandbox/sandbox-runner.ts) 的 `SandboxProvider` 契约（L35–L38），编写一个启动期校验函数 `assertMinimumIsolation(provider, requiredLevel)`（规定 `microvm > gvisor > process_restricted`），当工具声明需要执行不可信代码时，只要传入 `LocalRestrictedSandbox` 就直接抛出明确的配置阻断错误；再在 [sandbox-multiagent-runtime.test.ts](../../code-examples/tests/sandbox-multiagent-runtime.test.ts) 中构造一个 `isolationLevel: "microvm"` 的测试替身，分别验证拦截与放行路径。
3. **亲手实测 `LocalRestrictedSandbox` 的真实失效边界**：在 [sandbox-multiagent-runtime.test.ts](../../code-examples/tests/sandbox-multiagent-runtime.test.ts) 的临时目录环境中，给 `LocalRestrictedSandbox` 放行 `process.execPath`，对比两项实测：第一，试图传入 `cwd: ".."` 时会被 `realpath` 立刻阻断；第二，但若脚本参数里直接读工作区外的另一个临时测试文件，宿主机当前 UID 仍能读出内容。基于这次实测，为你当前负责的系统写出一页“本地开发包装 → 本地 Landlock/Seatbelt → 生产 gVisor/MicroVM + TLS 终结出站代理”的切换门禁清单。

---

## 本章参考与出处

[1] OWASP GenAI Security Project (2025-12-09). *OWASP Top 10 for Agentic Applications for 2026*. https://genai.owasp.org/resource/owasp-top-10-for-agentic-applications-for-2026/ — 发布于 2025 年 12 月，定义包含 ASI05（Unexpected Code Execution）在内的自主 Agent 十大安全风险分类。

[2] Simon Willison (2025-06-16). *The lethal trifecta for AI agents: private data, untrusted content, and external communication*. https://simonwillison.net/2025/Jun/16/the-lethal-trifecta/ — 阐述私有数据、不可信内容与外部通信三者共存时导致静默数据外泄的安全威胁模型。

[3] Edoardo Debenedetti, Ilia Shumailov, Nicholas Carlini, Florian Tramèr et al. (2025-03-24). *Defeating Prompt Injections by Design*. https://arxiv.org/abs/2503.18813 — 剖析 LLM 控制流与数据流混杂导致间接 Prompt 注入的本质，并提出基于能力隔离的 CaMeL 防御架构。

[4] Anthropic (2025). *Code execution with MCP for efficient agents*. https://www.anthropic.com/research/code-execution-with-mcp — 阐述让 Agent 在代码执行环境中按需组合工具与过滤中间结果以显著降低上下文消耗的工程范式。

[5] Cloudflare (2025/2026). *Code Mode: the better way to use MCP* (https://blog.cloudflare.com/code-mode/) & *Code Mode: give agents an entire API in 1,000 tokens* (https://blog.cloudflare.com/code-mode-mcp/) — 展示将 2,500+ API 端点折叠为 `search()` 与 `execute()` 约 1,000 tokens，并通过轻量动态沙箱执行 TypeScript 代码的实践。

[6] Google. *gVisor*. https://github.com/gvisor/gvisor — Go 编写的用户态应用内核，通过拦截容器系统调用降低共享宿主机内核的逃逸风险。

[7] Modal. *Sandbox Security and Isolation — Modal Docs*. https://modal.com/docs/guide/sandbox-security-and-isolation — 官方架构文档，说明 Modal Sandboxes 依托 gVisor 在用户态处理系统调用以强化隔离，并与 Modal 弹性 GPU 算力工作负载协同运行。

[8] Alexandru Agache et al. / AWS (USENIX NSDI 2020). *Firecracker: Lightweight Virtualization for Serverless Applications*. https://www.usenix.org/conference/nsdi20/presentation/agache （开源代码：https://github.com/firecracker-microvm/firecracker ）— 提出基于 KVM 的轻量级 MicroVM 虚拟化架构，提供独立 Linux 内核硬件隔离与亚秒级冷启动。

[9] E2B. *Open-Source Firecracker Sandbox Runtime*. https://github.com/e2b-dev/e2b — 基于 Firecracker MicroVM 的开源代码执行沙箱运行时。

[10] Daytona. *Elastic Sandbox & Dev Workspace Infrastructure*. https://github.com/daytonaio/daytona — 面向持久化多语言研发工作空间与代码执行的弹性沙箱基础设施。

[11] E2B. *Sandbox Persistence — E2B Docs*. https://docs.e2b.dev/sandbox/persistence — 官方持久化文档，说明暂停/恢复（Pause/Resume）对文件系统与内存状态的保留机制、保留期及使用约束。

[12] Daytona. *Isolation — Daytona Docs*. https://www.daytona.io/docs/en/isolation/ — 官方隔离架构文档，说明 Daytona 默认提供高速 OCI/Linux 容器工作空间，并按需提供基于硬件虚拟化、独立内核的 VM Sandboxes。

[13] Fly.io (2026). *The Design & Implementation of Sprites*. https://fly.io/blog/design-and-implementation/ — 阐述基于 Firecracker MicroVM、持久化存储、闲置缩容至零与秒级文件系统 Checkpoint 回滚的持久化 Agent 沙箱架构，支撑本章 6.3 节状态化沙箱对比。

[14] Turso Database. *AgentFS (`tursodatabase/agentfs`) — SQLite-Backed Filesystem for AI Agents*. https://github.com/tursodatabase/agentfs — 将 Agent 文件树、KV 状态与操作审计封装于单 SQLite 文件并支持写时复制（CoW）隔离与快照，支撑本章 6.3 节文件层状态沙箱分析。

[15] OpenAI. *Codex CLI (`openai/codex`) — `codex-rs/execpolicy` & Local OS Sandboxing*. https://github.com/openai/codex — 官方开源编码 Agent 仓库，包含基于 Starlark 规则的声明式命令策略引擎 `execpolicy`、macOS Seatbelt / Linux Bubblewrap+Landlock+Seccomp 沙箱及受阻升权机制，支撑本章 6.2 节本地 OS 沙箱工程实践。

[16] Lydia Hallie / Anthropic (2026-12-16). *Rethinking Claude Code best practices*. https://claude.dev/blog/rethinking-claude-code-best-practices/ — 支撑第 6.2 节关于本地 OS 沙箱配置项与覆盖边界（不含文件工具/MCP/Hooks、仓库 `.claude/settings.json` 可覆盖放宽），以及第 6.4 节关于云端 `Network secrets` 出站注入与托管云会话 ZDR/CMEK 企业合规缺口的一手说明。
