# 变更日志

只记录**已经落在代码里的改动**。旧版（0.8.x 及更早）的整份历史归档在 `docs/legacy/CHANGELOG-v0.8.md`，本文件不重写那段历史。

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
