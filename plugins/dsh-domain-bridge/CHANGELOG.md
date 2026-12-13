# 变更日志

只记录**已经落在代码里的改动**。旧版（0.8.x 及更早）的整份历史归档在 `docs/legacy/CHANGELOG-v0.8.md`，本文件不重写那段历史。

## 1.1.1

### 2026-12-13 桌面兼容修订

- 通过 DSH 0.3.0-rc.1 路由提供的已认证身份校验通信和岗位管理权限，保留旧版宿主的认证方式。
- 在消息与事件面板管理项目内推送关系，切换来源项目后重新核对该项目的管理权限和拓扑。
- 在工作台查看审批与提问，按项目设置处理方式。保留已合入的 DSH 和 Codex 主动投递修复。

### 初版

- DSH 可通过一个配置项托管本机通信内核。桌面负责端口、令牌和进程生命周期。
- 文件三维图等待包内图数据加载后再初始化，可在工作台及本地打开。
- 修正三个通信工具的 JSON Schema。必填字段由外层对象声明，分页上下限使用标准字段，避免严格模型接口拒绝整轮请求。

## 1.1.0

- 同包交付岗位治理、独立通信服务、DSH 适配器与通信工作台。
- 按项目拓扑传递岗位消息，支持发送确认、转投、投递证据与接收方确认。
- 工作事件、挂钩通知、跨项目披露、任务依赖和产物版本进入同一套协作流程。
- 选定项目可委托原生提问与沙箱审批。实例租约与日志对账覆盖宿主接管。
- 工作台默认左侧岗位状态占三分之一。体系拓扑在顶层显示体系并连到各项目。

## 1.0.1（2026-11-29）

- 体系总览新增项目材料入口、项目阶段目标和岗位任职历史，并改进桌面会话选择器。
- 拓扑图直接展示体系和项目主岗的任职信息，普通岗位和会话继续分层显示。文件三维图在缺少图数据时给出明确提示。
- 项目资料支持分段保存。项目成员可记录变更和岗位工作断点，项目主或体系主可按权限补记验收。

## 1.0.0 候选工作树整理（2026-11-22）

- 总览和快捷菜单共用宿主操作窗口，岗位写入由执行会话提交并按命令事件核对。岗位台继续承载授权详情与分段保存。
- 清出已撤下的旧菜单生成器、换届向导及对应测试，保留 `/run` 的查询兼容以及写入拒绝检查。
- 更新项目和空间资产入口，源码回归覆盖当前总览动作与状态投影。

## 1.0.0 发布候选文档收尾（2026-11-18，只改文档）

**主题：包内 README 与实装对齐**——安装方式、命令/工具数量、告示板（`board.json`）与旧版行为都按**实装**写，不再留 0.9 时代的说法。

### 文档

- `README.md`：
  - **安装**：发布包用 `dsh plugin --profile <p> add <tgz>`，`add link:<dir>` 降为开发调试；写清**包里有什么 / 没什么**（`files` 字段，60 个文件；`test/`、`scripts/`、旧版 `space/*` 页面、`wizard.js`、`client.js` 不进包）；新增验收第一步 `/health` 看 10 条命令。
  - **命令**：`10 条`（`/desk` 起头）；新增「旧版行为（已下线）」块，点名 `/register` `/release` `/retire` `/deretire` `/transfer` `/unpost` `/spawn` `/newpost` `/initialize` `/menu` `/handoff-wizard*` 与界面直办写。
  - **工具**：`12 个`；新增旧域名（`send_to_domain` / `list_domain_queue` / `withdraw_domain_message` / `retire_domain` / `deretire_domain` / `register_domain`）的下线说明，并给出实装核对方式（启动日志那行 `loaded v1.0.0 (tools: …)`）。
  - **告示板**：`state/board.json` 形状、`recent[]` 取最近 20 条、日志本体是 **`state/ledger/<YYYY-MM-DD>.jsonl`**；明确「旧文档里的 `state/events.jsonl` 1.0 不写不读」、`board-outbox` 队列已移除、没有 `/board` 命令。
  - **路由**：15 条（菜单 4 + 旧版工作台 6 + 岗位台 5），岗位台详情/保存要宿主签发的会话票。
  - **已知限制**：第 1/3/4/7/10 条按实装重写（10 条命令；`--to new` 已实现；12 工具/10 命令；包内只带岗位台页面、`/hub` 回提示页；`claim` 拦保留身份已收口 2026-11-15）。
- `space/README.md`：顶部加「旧版文档」标识——旧版体系工作台页面不随包发布。
- `cordis.patch.yml`：安装注释改成发布包优先。

### 影响面

- **只改文档**：`lib/**` 与 `bin/**` 一个字节没动，业务逻辑与公开契约不变，V34 的业务回归证据继续有效。

## 1.0.0 保存不再无限等（2026-11-17 深夜，未发布）

**主题：受控保存与详情读取对宿主执行器的调用**必须有上限**——一个请求不能因为执行器不回话就永远停在页面上。**

### 修复

- **`lib/adapters/dsh/desk.js`**：新增 `executeToolBounded()`，`tools.execute(board)`（读）与
  `tools.execute(desk_save_segment)`（写）都改走它，默认上限 8 秒（`deps.toolWaitMs` 可覆盖，测试用）。
  超时回 `TRUSTED_EXECUTOR_TIMEOUT`：读入口如实说"这次没读到正文"；写入口回 **HTTP 504**、
  `wrote:null`，文案写明**"超时 ≠ 没写"**（执行器可能仍在跑/已落盘），要求先刷新核对、要重试就用**同一个操作号**。
  定时器**故意不 unref**：它是"请求一定会结束"的唯一保证。
- **`space/desk.html`**：所有取数走新的 `fetchJson(url, options, timeoutMs)`（详情/概况 12 秒、保存 20 秒，
  `AbortController`）。浏览器对"服务端不回"没有内置超时，没有这一层一个卡住的请求会把后续轮询一起拖住；
  现在超时也回一句能执行的话（`CLIENT_TIMEOUT`：先刷新看落盘没有，别直接重试）。保存超时分支
  **保持编辑器与草稿原样**，并把当前操作号写进提示（同号重试不会重复落盘）。

### 测试

- `test/desk.test.mjs` 127 → 132：执行器永不回话时，读入口回 `TRUSTED_EXECUTOR_TIMEOUT`、写入口回 504
  且**文件摘要不变**、两者都在上限内结束。

## 1.0.0 前端收口（2026-11-17 晚，未发布）

**主题：岗位台页面读写**不再从请求里认身份**——宿主承认的连接 + 宿主在会话里签发的授权票 + 活 Agent，三步同一个门。**

### 新增

- **`/desk` 命令（会话授权票）**：宿主的会话执行上下文里签发一张 15 分钟的票（`dkt_` + 24 字节随机数，落在 `<stateDir>/desk-tickets.json`）。票绑的是宿主注入的 `invocation.agent.id`，页面伪造不出来。`--for <nonce>` 让页面用一次性 nonce 取票（`GET /api/dsh-domain-bridge/desk/ticket`）；不带 `--for` 就把票放进可点开的链接里。命令面 9 → 10 条。
- **`lib/adapters/dsh/desk-auth.js`**：页面读写的**共用门**。顺序固定：`ctx.connection.requestRejection`（宿主 Host/Origin + 浏览器凭据校验）→ 票绑会话 → `agents.get` 活 Agent。拿得到 `admit()` 的 Peer 就把 `peerId / principal` 记进回执（宿主只承认 `owner` 一种主体）。
- **取票路由 `/desk/ticket`**：nonce 一次性；没签过的 nonce 回 `TICKET_PENDING`，取过的回 `TICKET_CLAIMED`。

### 变更

- **`/desk/post` 与 `/desk/segment` 走同一个门**。没票 / 票过期 / 票绑的不是这条会话 / 宿主不承认连接，一律 403 且**回执里没有岗位正文**；写入口额外保证零写入。
- **`/desk/me`（概况）保留，但也要宿主承认连接**，并在回执里带 `auth.capability`（页面据此知道"详情要票"）。
- 页面（`space/desk.html`）：票放 `sessionStorage`，读到地址栏的票后立刻 `replaceState` 抹掉；嵌入宿主时自己生成 nonce、执行 `/desk --for <nonce>`、取票后再读详情；没票时详情区显示"需要授权"卡片（可复制的 `/desk` 命令 + 重试），概况照常显示。

## 1.0.0 后端补办（2026-11-16 晚，未发布）

**主题：按架构复核的失败项补齐——纳管回执、新建换任的顺序与重放、公开面收口。**

### 修复

- **`/project check` 列全两处 `PROJECT.md` 并标用途**：根上有 `PROJECT.md` 时不再短路成一份。候选清单给出相对位置、大小、`指针` / `正文` / `占位` / `待人工判断` 四种用途线索（只认**标题**，不认正文里顺口提到的词），账本已确认的那一处带 ✔。
- **`/project link` 回执印账本实际保存的位置**：原来用命令入参重新解析、且读不到账本 ⇒ 不管 `--project-file` 指到哪都印 `<root>/PROJECT.md`。现在重读账本、按 `projects[].root` + `skeleton` 回显，并附**登记前后材料摘要**（同尺子量两遍，证明只记账、没动文件）。
- **`/handoff --to new` 顺序重排（B4）**：权限 / 空岗 / 已终结 / 过期版本 / 活动交接窗口一律在**建会话之前**判；提交用**创建前**读到的那段任职（岗位 id + 版本 + 现任）复校，不再建完重读版本。
- **同一请求只建一次会话**：新增 `lib/core/handoff-create-memo.js` —— `<stateDir>/creates/<operationId>.json` 记"这条请求建过哪条会话"。重放直接回旧回执（不建、不换、不发摘要）；建会话成功而提交失败时重试**复用**已建会话。
- **`--expected-revision`**：`/handoff` 接受调用方自带的预期版本，不符即判"请求已过期"（在建会话之前）。

### 公开面收口（B7）

- 撤下 `/menu`（旧命令别名表）与 `/handoff-wizard`、`/handoff-wizard/data`、`/handoff-wizard/run`（旧向导）。本插件注册的 HTTP 路由从 15 条降到 **11 条**（本插件 4 + 工作台 7）。〔2026-11-18 更正：工作台实际是 6 条路由（`/hub` + 5 个 `/hub/view/*`），当时的“7”是笔误；1.0.0 收尾时的准确总数见本文最上方条目。〕
- `package.json` 去掉 `dsh.client` 段与 `exports["./client"]`，并用 `!lib/client.js`、`!lib/adapters/dsh/wizard.js` 把两个旧前端文件排除出包；文件本身保留在仓库（前端阶段重做界面时参考）。
- `clean-gate` 支持 `!` 排除项（原来只跳过、不剔除），扫描面 55 → 54 个文件、**零命中**。

## 1.0.0 后端批次（2026-11-16，未发布）

**主题：把「任职与退出」之后的三段链路接通——项目纳管与材料、岗位正文与任务记录、接任与投递。**

### 新增

- **`/project`（三动作分开）**：`check` 只读核对项目根 / 骨架 / 候选；`link` 由有权者**显式确认**项目根与 `PROJECT.md` 相对位置，**只写项目记录**（项目根下文件字节不变）；`fill` 在确认位置补缺失（`PROJECT.md` / `提案\` / `.gitignore` 条目）。
- **`/context` + `board({postId})`**：共用 `lib/core/post-context.js` 一条读取路径，返回职责（账本）、项目共同目标（已确认 `PROJECT.md`）、本岗长期目标与短期任务（项目根 `progress/<postId 的 UTF-8 小写十六进制>.md`）、各自来源与缺项。现任 / 体系主 / 同项目项目主可读；无岗、前任、他岗拒绝。
- **`/duty` + `set_duty` 工具**：显式维护账本 `post.note`。要求管理权限（现任本人不行）、`expectedRevision`、无活动交接窗口；正文相同 ⇒ `changed:false` 不涨版本。
- **`/handoff <岗位> --to new [--cwd] [--title]`**：先建会话、再提交一次归属、最后交付摘要，三步分别回报；建会话失败不动账本；建会话期间换人则拒绝按旧期望提交并提示复用已建会话。
- **任后上下文交付**：`claim` / `handoff` 提交成功后自动交付（`inline` / `queued` / `failed` / `skipped`）；交付前**重查账本**，重放与无变更不再投递；交付失败不影响已提交的归属。
- **`rememberProjectFacts()` 的 `stateDir` 解析**：空 `stateDir` 按 `stateRoot()` 落到 `<bridge home>/state`（部署配置通常不写这个键；此前真机上"记账"必然失败）。

### 变更

- **默认项目骨架收窄**：知识库（`KNOWLEDGE.md` / `KNOWLEDGE\`）与 `projectlog\` 退出默认初始化与检查；`changelog\` 仍属项目自己的变更记录。旧文件保留、明确引用仍可读。
- **`/project fill` 不覆盖已确认位置**：骨架来自账本时只补文件、不改记录（此前一次补全会把子目录位置改回项目根）。
- **命令面 6 → 9 条**（`/context` `/project` `/duty`），工具面 11 → 12 个（`set_duty`）。
- **`/post` 的命名提示**：用 `<项目>:project` 开出来的是普通岗（项目主岗的保留名是 `main`），回执显式点一句。

### 修复

- 真机验收抓到的三处：`rememberProjectFacts` 空 `stateDir` 失败；`/project fill` 覆盖已确认骨架；`/project fill` 回执读不存在的内部字段（`projectEntries`）导致"什么都没报"。
- 岗位工作记录落到骨架根而不是项目根时，读取端现在**明确报** `post-file-wrong-location` 并给出正确绝对路径（不静默忽略，也不去读那份文件）。

## 1.0.0（未发布）

**主题：从「域可达层」重构为「岗位治理」。** 身份单位从「域」换成「岗位（post）」，真值从两本旧账换成一本新账，治理入口收成五条原语，三个入口（工具 / 斜杠命令 / CLI）共用同一份实现。

### 新增

- **五条原语**：`post`（开岗）/ `claim`（认领）/ `handoff`（交接）/ `release`（退役）/ `terminate`（终结）。全部权限语义只有一份实现（`lib/core/primitives.js`）。三条检验：`release` 一个业务参数都不需要；每条原语只改一个状态、只在真值文件上替换一次；没有任何原语带 `force`。
- **账本 v2**：`state/posts.json`（`schemaVersion: 2`）成为唯一真值，含 `seq` 分配器、`revision` 乐观锁、`lastOperationId` 幂等键、`history` 历任链与墓碑三件套。一个会话最多占一个未终结岗位；`postId` 永不复用；`name` 在未终结集合内唯一（终结后可复用）。
- **版本闸**：`schemaVersion` 比本插件认识的新时回 `SCHEMA_TOO_NEW` 并拒绝解析，不猜着解析。
- **告示板（`board` 工具）**：按账本 + 事件流派生 `state/board.json`（岗位表三态 + 计数 + 最近 20 条事件摘要），~~待投通知落 `state/board-outbox.jsonl`~~（**该能力已于 2026-11-06 移除**：那条链路从来没有生产者，`state/board-outbox.jsonl` 一次都没被创建过，见 F6。告示板现在**只**是派生视图。）
- **安全日志**：`state/security.jsonl` 只记三类事件（`deny` / `privilege` / `integrity`）；只在 state 目录已存在时写，`securityLog:false` 可整族关掉。写日志失败不改变原语结果。
- **CLI**：`bin/post-owner.mjs`，命令 `status` / `post` / `claim` / `handoff` / `release` / `terminate` / `doctor` / `backup` / `repair` / `migrate`。CLI 不再自己实现「读整本 → 改 → 固定名 tmp → rename」，只调同一份原语与跨进程锁；`migrate` 默认 dry-run，写盘要 `--apply --confirm YES-MIGRATE`。
- **命令别名表**：旧命令名保留可用，但回执头部带「已废弃 → 请改用 X」横幅，不静默转调。

### 变更

- **工具面收敛到 11 个**：五条原语 + `board` + `send` + `create_domain_session` + `list_models` + `set_model` + `set_default_model`。旧的域时代工具不再按原样注册；`send` 与 `claim` 以 1.0 的新定义重新出现。
- **命令层走独立通道**：命令不再往旧工具字典里塞近名键（「同名不同物」正是重构前的坑），而是直接调用五原语，一处管住全部命令的退役闸与审计留痕。
- **权限判定只看账本**：代认领 / 代交接 / 代退役 / 终结都按账本里的岗位推导（system / 同项目 main），cwd 只当「没给 project 时的默认值」，不参与权限判定。
- **拒绝路径零业务写盘**：确定性拒绝在拿锁之前返回，不写账本、不写事件流，连状态目录都不创建。

### 修复

- **`/newpost` 的判据读错了账**：它原先去 `domains.json`（在任声明册）判断"这个岗位在不在、有没有人"，而真值在 `posts.json`。后果是账本里明明摆着一个空岗，`/newpost` 却回「没有这个岗位」——建会话因此永远不触发。现改为读 `posts.json`；顺带不再传已废弃的 `claim:true`（1.0 建会话不记账）。
  钉子：`command-ledger.test.mjs` 的 **N1**（成功路径必须真的建会话且回执点名会话 id）、**N1c**（岗已有负责人必须被拒，`create` 一次都不许调）。
- **`VERSION` 与包版本对齐**：`shared.js` 从 `0.8.19` 提到 `1.0.0`；插件加载日志改为**逐条点名**当前 11 个工具（原来打印的是已下线的旧工具名，模型/人照着念都会念错）。

### 发布面（干净门禁）

- **包名 `dsh-post-owner`、版本 `1.0.0`**；`bin/` 进发布白名单（`npx dsh-post-owner status` 可用）。
- **`scripts/clean-gate.mjs`**：只扫**发布面**（`files` 白名单 + npm 必带文件，1.0 收尾后实测 **36** 个），6 条规则（盘符绝对路径 / POSIX 家目录 / 本机目录名 / 本机生成物目录 / 本机固定端口 / 凭据字面量）。命中即非零退出；`prepublishOnly` 自动跑，**发版前跑不过就发不出去**。
- **文档重写**：`README.md` / `CHANGELOG.md` 按 1.0 的代码现状重写；旧版原文归档到 `docs/legacy/`（只进仓库、不随包发布）。旧 CHANGELOG 是本机路径的重灾区，旧 README 的主要问题是过时（还在教 `/pause` `/resume` `/pause-all`、`claim_domain` / `release_domain`、`domains.json` 注册册）。
- **本机专属配置不随包发行**：`cordis.patch.yml` 的 `domainSessionPreset` 从 `'danger-full-access'` 改回 `''`（＝代码缺省 `workspace-write`）。要 `danger-full-access` 必须**这台机器自己显式写**——那是"我信任这台机器上的全部内容"的声明，不是默认值。
- **代码注释里的本机契约路径**（`commands.js` / 旧注册册模块，后者已在 1.0 收尾时整文件删除）改为指向仓库内 `docs/CONTRACT.md`；CLI 的迁移示例路径改为 `<旧账目录>/domains.json`。
- **CLI 不再自己拼 home**：`resolveDomainsFile` 改用 `shared.bridgeHome()`，与插件同一份口径（原先两处各写一份）。
- **数据目录名保持不变**（`shared.js` 的 `PLUGIN = 'dsh-domain-bridge'`）：它是 `<homedir>/.dsh/<PLUGIN>` 与路由前缀，改它等于搬家；换名是**安装期动作**（改 profile 依赖名 → 重装 → 重启），不在改代码时顺手做。

### 旧账模块整文件退役（收尾）

- **三个旧账模块连文件删除**：`declaration.js`（旧声明册读写 + 目标解析）、`registrations.js`（注册册读写）、
  `pause.js`（四级暂停）。判据只有一条：**没有任何代码再 import 它**。
  1.0 的**写点**早在前几刀清零；这次把最后的**读点**也换到账本——
  `menu.js` / `wizard.js`（身份与选项）、`send`（岗位 → 负责人）、`create_domain_session`（已有负责人提示）、
  `/state`（GUI 的唯一数据源）、`set_model` / `list_models` 的 target 解析。
- **身份出口并家**：`dutiesOf()` / `describeSelf()` / `selfDutyOf()` / `splitDomainTarget()` /
  `resolvePostByLedger()` / `projectOfCwd()` 全部住进 `identity.js`。
  旧册兜底（账本**缺席或读不懂**时读 `domains.json`）**暂时保留**：T14 迁移实跑要人确认，
  此刻删掉它，升级窗口里的老用户会集体"无岗"。
- **会话退役记录单独成模块**：`pause.js` 2,447 行 → `session-records.js` **354 行**
  （读一条 / 读全量 / 原子写 / `retireSessionAtomic`）。**文件格式与字段一个字节没改**，
  `state/domains/*.json` 的历史退役记录照旧可读。
- **通用文件系统层 `fsx.js`**：`withDomainsLock` / `writeAtomicUnique` / `withFileLock` 从
  「注册册 / 队列」里搬出来，三处共用一份（不是第二套锁）。
- **顺手修掉一个真问题**：`/state.posts[]` 以前从旧 `owners` 条目派生，所以 GUI 的「交接中」标签
  **永远拿不到 `pendingHandoff`**（只定义了渲染、没有数据）。换到账本后这个字段是真值，交接窗口第一次真的能显示。
- **删掉一次性回填** `retire-backfill.js`（2026-10-28 已执行完毕；内含本机会话 id，不该随包发行）。
- **数字**：`lib/` 32 → **30 文件**（1,112,791 → **878,886 B**，净减 228 KB）；发布面 38 → **36 文件**；
  套件 **25/25 · 1505 例**；`clean-gate` 6 规则 0 命中；
  `npm pack` 出来的 36 文件包在**全新空目录**跑 `/initialize` + 身份自举 → **VERDICT: PASS**。
- **新钉**：`T13`（三个文件必须不存在 + `lib` 里不许 import 它们 + 全库不许出现 `PAUSE_SCOPES`）；
  `D4b`（退役者的只读白名单不许再留**已下线**的工具名——原来的 D4 拿 `list_domain_sessions` 当探针，
  那工具早已下线，等于断言"一个永远调不到的工具被放行"）。

### 移除

- **「已暂停」整族能力**：设定暂停状态的工具下线（`set_domain_state`），暂停 / 恢复 / 四级作用域不再有 1.0 入口。`withdraw_domain_message` 与 `list_domain_queue` 是随暂停一起消失的能力，**没有 1.0 替代**，属有意为之，不是漏搬。
- **`force` 参数**：五条原语都不声明、也不读 `force`；`send` 的新定义也把 `force` 从入口剥掉。要换人走 `handoff`，要代操作靠权限。
- **`domain-owner.mjs` 那套平行实现**：旧 CLI 自带的写账路径退役，避免与插件侧两份实现（固定名 tmp 会静默丢写）。

### 迁移

- 旧账 `domains.json` 仍在部分命令里被读（身份摘要、目标解析），`/deretire` 仍会写一条旧账墓碑——**尚未剥离**，属过渡期兼容；真值已经是 `posts.json`。
- 用 `migrate` 可以把旧账搬进 `posts.json`：默认 dry-run 只出清单，`--apply --confirm YES-MIGRATE` 才写盘；已在账的条目会跳过。

### 已知问题

- `/handoff target=new`（以及 `target=<会话id>`）明确拒绝：换届接线未完成，回执写清「不会改身份」，不假绿。
- 斜杠命令面仍是 9 条，`board` 只有工具入口（没有 `/board`）。
- `/initialize` 只补缺失、绝不覆盖已有内容；带 `check` 只报告不写盘。
