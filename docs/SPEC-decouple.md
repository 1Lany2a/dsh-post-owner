# SPEC · 体系内核解耦施工规格（v1.0）

> 状态：**施工中**。作者：体系主会话。日期：2026-11-06。
> 来源：`D:\xiangmu\提案\提案2026-11-05-内核解耦.md`（v0.2，982 行）＋ 本轮两份行级审计（`D:\dsh\Generated\2026-11-06\decouple\audit\`）。
> 本文件是**施工期间的唯一口径**。任何与该提案冲突之处，以本文件的"已拍板"段落为准（并注明为什么改）。

---

## 〇、一句话

**把已经干净的 15 个纯内核文件正式认定为内核，把 13 个触宿主文件降级为适配层；先修 8 个能让数据出错的前置缺陷，再动目录。**

顺序不可颠倒：**缺陷先于架构**。架构改造会新增调用者（CLI adapter、假 harness-b、契约测试），新增调用者会把"单机看不出来的并发问题"全部激活。先修口子、再开流量。

---

## 一、验收口径（五级，与提案 §10.2 一致，此处只钉机械判据）

| 等级 | 机械判据（可脚本检查，必须全绿） |
|---|---|
| **L1 代码独立** | `lib/core/**` 深搜：`\bctx\b` 代码行 = **0**；`@deepseek-ai` import = **0**；`process.cwd` = **0**；`process.env` 只在允许白名单（`lib/shared/config.js` + `bin/` 适配器）；`import` 不得出现 `../adapters/` |
| **L2 数据独立** | 账本含 `systemId`；在 `~/.dsh` 之外的空目录初始化体系，走完整生命周期，关掉 dsh 后用纯 CLI 重开该目录，数据/事件/权限全部可读；拷到另一份干净环境再读一遍 |
| **L3 运行独立** | CLI 五原语 + bindings 管理 + 交接全套跑通（今天五原语已过） |
| **L4 接口独立** | 同一输入从 `dsh` / `cli` / `harness-b` 三个 Adapter 进入，业务结论**逐字相同**；拒绝路径**零写盘** |
| **L5 宿主独立** | 假 `harness-b` 适配器（纯内存、无网络、无 fs）跑通全套契约测试，**`lib/core/` 改动行数 = 0** |

**L1 与 L5 是本次的硬闸门。** L1 可脚本化（见 §9 `tools/check-core-isolation.mjs`）；L5 靠"改 core 之前先跑、改 core 就红"的 diff 断言。

---

## 二、最终目录布局（目标态）

```
lib/
  core/                        ← L1+L2：内核。零 ctx / 零 @deepseek-ai / 零 process.cwd / 零 process.env
    posts.js                   账本、事务、锁、幂等、原子写、事件追加
    primitives.js              五原语 + 交接窗
    identity.js                身份翻译与在任表（**只吃 actor 字符串，不碰 exec**）
    authority.js               【新】authorityOf / coversProject / coversPost / 四档权限
    bindings.js                【新】路径 ↔ projectId 绑定解析
    projects.js                【新】projects 段 + systemId
    events.js                  【新】事件信封 + 类型注册表 + 双读兼容解析器
    board.js                   派生告示板（只读派生，永不成为第二真值）
    inbox.js                   【新】inbox 记录的纯存储层（从 messaging.js 切出）
    doctor.js                  自检与可逆修复
    migrate.js                 旧账迁移（fail-closed）
    fsx.js                     通用 fs 原语：锁 + 唯一名 tmp + fsync
    security.js                安全日志
    handoff-card.js            交接卡渲染
    handoff-flow.js            交接六步流程（状态持久化）
    session-records.js         会话记录（派生/历史）
    retire.js                  退役闸（命令/工具的形状判定）
    successor-text.js          继任文案
    ui-open.js                 「记待打开会话」的请求记录（纯数据）
  adapters/
    dsh/                       ← L3：把 dsh 能力翻译成内核调用
      index.js                 【新】adapter 对象（resolveActor/capabilities/lifecycle）
      actor.js                 【新】exec → ActorContext（唯一取 exec.agent.id 的地方）
      session-factory.js       用 dsh 建会话（2,523 行，整文件搬）
      tools.js                 工具注册桥（ctx.tools / harness）
      tools-v2.js              工具定义
      commands.js              斜杠命令
      menu.js                  命令菜单路由
      hub.js                   HTTP 静态路由
      state.js                 /state GUI 契约
      wizard.js                向导数据
      bootstrap.js             /initialize 模板落地
      messaging.js             站内投递（把 inbox.js 之上那层吃掉）
      handoff-notice.js        交接通知投递
      handoff-wiring.js        交接编排接线
    cli/
      index.js                 【新】CLI adapter（身份 = 操作者声明，标 cli-claim）
    harness-b/
      index.js                 【新】纯内存假适配器（L5 验收用，生产不加载）
  shared/                      ← 两侧都可用的通用件
    config.js                  bridgeHome / resolveRuntime / stateRoot / stateDirs（只读配置）
    text.js                    textOf / messageOf / plainObject / nowIso / shortId 等
    paths.js                   路径规范化（bindings 用）
  bridge.js                    包入口：装配 adapter + 注册工具/命令/路由
  client.js                    前端（不动）
```

**关于 `lib/core/` 这个名字**：今天 `lib/core/` 里装的是"全部 28 个文件"，改造后它只剩 19 个，且一个都不能碰宿主。**目录名不变、内容变纯**——这样 187 处测试 import 路径不用全改。

---

## 三、模块所有权表（每个文件必须写进头注释）

格式固定三行，缺一项即视为未完成：

```
权力：<它拥有些什么决定权>
依赖：<它需要外部提供什么能力>
可改状态：<它允许写哪些文件/哪些字段>
```

`lib/core/**` 的 `依赖` 一栏**只许出现**：`node:` 内置模块、`lib/core/**`、`lib/shared/**`。
出现 `ctx` / `@deepseek-ai` / `adapters/` / `exec` 即判违规（`tools/check-core-isolation.mjs` 会红）。

---

## 四、ActorContext（内核唯一认可的身份形状）

```js
ActorContext = {
  principal: { type: 'session' | 'cli' | 'automation', id: string | null },
  host:      { id: 'dsh' | 'cli' | 'harness-b', instanceId: string },
  authentication: { method: 'host-attested' | 'cli-claim' | 'unverified', credentialId: string | null },
  cwd: string | null,          // 只喂 bindings 解析，**永不参与权限判定**
  requestId: string | null,
}
// 刻意不含 postId：岗位不被信任地声明，只能由内核从账本算出来。
```

**信任档与放行规则（内核强制，不靠适配层自觉）**：

| method | 放行条件 | 被拒时的回执 |
|---|---|---|
| `host-attested` | 放行 | — |
| `cli-claim` | 仅当 `host.id === 'cli'` 且进程无第二个体系写者（单机单用户） | `AUTHORITY_DENIED` + `detail.reason:'untrusted-claim'` |
| `unverified` | **一律拒绝** | `AUTHORITY_DENIED` + 零写盘 |

**内核每次权限敏感操作都从账本重算 authority**，今天已成立（`transact()` 锁外预演 + 锁内重判 + `authorityOf` 每次现算，零缓存）。改造只做一件事：把"取 identity"从 `tools-v2.js` / `commands.js` 里拔出来，收到 `adapters/dsh/actor.js` 一处。

**兼容层（过渡期必须保留）**：内核原语的入参从 `actorSessionId: string` 改为 `actor: ActorContext` 会波及全部 187 处测试。做法：
- 内核接受 `actor`，**也接受** `actorSessionId`（自动包成 `{principal:{type:'session',id}, authentication:{method:'host-attested'}}` 并标 `legacyActor:true` 写入事件）；
- 过渡期结束后（阶梯 5）再删兼容。

---

## 五、Adapter 契约

```js
Adapter = {
  host: 'dsh' | 'cli' | 'harness-b',
  // 唯一入口：把宿主对象翻译成已验证的 ActorContext，或如实回"解析不出"
  resolveActor(hostCtx, exec) -> { ok, actor } | { ok:false, reason },
  // 宿主能力（都是"请求"，不是"命令"）
  createSession(req)          -> { ok, sessionId } | { ok:false, reason },
  deliver(target, msg)        -> { ok, delivered } | { ok:false, reason },
  isAlive(sessionId)          -> boolean,
  // 生命周期
  start(), stop(),
}
```

**硬规矩**：内核只依赖这个形状，不认识 `dsh`。适配层**不许**直接调 `writeBookAtomic` / 不抢账本锁 / 不自己拼 `state/posts.json` 路径。

---

## 六、事件信封（F1）

**两种事件不是同一种事件的两种实现**，是两类：`posts.js` 那套是**领域事件**（岗位状态变更），`ledger.js` 那套是**运行/交互事件**（会话、命令、界面、投递）。硬塞进同一套业务字段会把语义压扁。

**公共外壳**（落盘的新行必须有这 8 个键）：

```js
{
  eventId: 'ev-<uuid>',        // 全局唯一
  eventVersion: 1,
  eventType: 'post.claimed',   // 命名空间：<域>.<动作>
  occurredAt: ISO,             // 事情什么时候发生
  recordedAt: ISO,             // 什么时候记下来（两者不同是正常的，别合并）
  operationId: string | null,  // 幂等 + 审计关联
  actor: { sessionId, authority, method } | null,
  payload: { ... },            // 分类载荷，各域自定义
}
```

**注册表**：`lib/core/events.js` 导出 `EVENT_TYPES`（`{ 'post.claimed': {domain:'post', required:['postId','newOwner']}, ... }`）。校验可扩展；未知类型**不拒绝**（前向兼容），但落 `eventType:'unknown'` 并记 `payload.raw`。

**双读兼容**：
- 旧行（无 `eventId`）= 14 字段的领域事件或 10 字段的运行事件，解析器按"有 `operationType` 当领域、有 `action` 当运行"判；
- `readEvents()` 返回**统一信封形状**，旧行补 `eventVersion: 0` 并标 `legacy:true`；
- **不迁移旧行**（它们是对既成事实的记载，改写就是伪造）。

**`buildBoard` 的最近事件摘要改按 `eventType` 取**——这正是它今天大半为 `null` 的原因（它按 `operationType` 取，而运行事件没有这个字段）。

---

## 七、数据模型（bindings / projects / systemId）

`posts.json` 顶层新增三段，`schemaVersion` **保持 2**（不升版本先加段，理由见提案 §7.2 / D2=A）：

```js
{
  schemaVersion: 2,
  systemId: "sys-<uuid>",       // 体系身份，删除 dsh/重装/换机都不变
  projects: {
    "prj-<uuid>": { projectId, name, createdAt, createdBy, aliases: [] }
  },
  bindings: {
    "bnd-<uuid>": { bindingId, projectId, path, pathKind, createdAt, createdBy,
                    removedAt: null, removedBy: null, reason: null, viaSymlink: false }
  },
  posts: { ... }                 // 不变
}
```

**bindings 解析规则（`lib/core/bindings.js`）**：
1. 路径规范化：盘符小写、分隔符统一 `/`、`..` 消解、末尾分隔符剥离、UNC 单独标记、符号链接**不跟随**（记原始路径 + `viaSymlink:true`）。
2. **最长祖先匹配**，且**按路径段比**（`D:/p/a` 与 `D:/p/abc` 不许互相前缀命中）。
3. 多个同级匹配 ⇒ **拒绝解析并报 `BINDING_CONFLICT`**，不猜。
4. 一个目录只能绑一个项目；一个项目可绑多个目录。
5. 允许**无目录的纯账本项目**。
6. 未绑定 ⇒ 回 `{ok:false, reason:'unbound-path'}`，**绝不悄悄退回 cwd 目录名**。

**过渡期（阶梯 2）**：`bindings` 优先、cwd 兜底，两路结果**逐项对账**，差异非空即不许进下一阶段。

---

## 八、8 个前置缺陷的修法（本轮的施工内容）

| # | 一行修法 | 验收用例 |
|---|---|---|
| **F8** | `terminate` 读 `post.layer` 做保护（system 层不许普通终结）；`claim` 给**自己**认领 system 层空岗时要求覆盖权限；`bootstrappedAt` 加受控重置入口（CLI 显式 `--reset-bootstrap`，留审计）；`doctor` 加自检项 `systemGovernance` | 三步正常操作后体系仍可治理 |
| **F7** | `applyMigration` 三件事：`read.ok` 假 ⇒ 直接拒（与 `transact()` 同口径）；进 `withBookLock`；`--apply` 前后自动 `backupState` | 坏账本 + `--apply` ⇒ 拒绝且零写盘、账本字节不变 |
| **F1** | 统一信封 + 类型注册表 + 双读兼容 | 旧行能读出、新行能写出、混排能正确分类 |
| **F6** | **先 B 后 A**：删掉 `publishBoard`/`drainBoard`/`claimInboxDelivery` 三条生产零调用的死代码与其谎言注释；`appendInboxRecord` 明确只做审计留痕；文档写清"今天不排队" | 仓库里不再有"落盘 pending 等它上线"的话；inbox 语义在 README 里如实 |
| **F4** | 合并成**一套**锁（`fsx.js` 为唯一实现，`posts.js` 改为转调）；payload 加 `host`/`instanceId`；死锁接管加**全量 payload 二次比对**；**不加 TTL**（TTL 会引入双写者反例，已论证） | 跨进程互斥、死 pid 接管、活 pid 超时、只删自己的锁 |
| **F3** | `migrate` / `doctor.repair` 全部归口到受控写入口（写事件 + operationId）；`doctor` 删锁加二次比对 | `grep` 结果只剩 `posts.js` 一处 `writeBookAtomic` 调用点 |
| **F2** | `readRecentOps` 挪进锁内；**补锁内第二次幂等判定**（今天完全没有）；淘汰规则保持 `slice(-200)` | 并发写不丢幂等记录；重复 operationId 在锁内也被拒 |
| **F5** | `handoffPost` 校验 `pendingHandoff.revision !== null && pending.revision !== post.revision - 1`（与 `withdrawHandoff` 同口径）；`isExpired` 改 **fail-closed**（解析不出 ⇒ 视为过期）；`doctor` 同步改 fail-closed；`handoff-flow` 的 `steps` 持久化进账本 `handoffFlow` 段；`clearWindowOfFlow` 返回值必须被消费 | 坏 `expiresAt` ⇒ 视为过期；`revision` 不匹配 ⇒ 拒绝换人；进程崩溃后流程可续 |

**施工顺序（含依赖）**：
```
F8 ─┐
F7 ─┼─→ F1 ─→ F6 ─→ F4 ─→ F3 ─→ F2 ─→ F5 ─→ 架构改造（§二）
    │                  ↑
    └── F4 必须在 F3/F2/F5 之前：后三者都要"在锁里做事"，先修再换锁＝二次返工
```

---

## 九、纪律（每个工作包都必须遵守）

1. **只改 `D:\xiangmu\dsh-domain-role-decouple\`**。绝不碰 `D:\xiangmu\dsh-domain-role\`（主树）与 `D:\dsh-data\plugins\`（部署树）。
2. **每改一处，`node test/run-all.mjs` 必须仍然全绿**（基线：29 套件 / 1585 用例）。改测试可以，但必须在 projectlog 里写清"哪条断言为什么必须改"。
3. **不许降低断言强度来换绿**。放宽一条断言要在 projectlog 里单独列一行，说明"放宽后仍然守住的是什么"。
4. **每完成一个工作包**，在 `plugins/dsh-domain-bridge/projectlog/` 写一份实现记录（三段式：改了什么 / 为什么 / 影响），带 `TraceID`。
5. **新增阈值/上限必须单独拎出来报批**（硬门槛规则），不许夹在实现里默认通过。今天已存在的门槛（`RECENT_OPS_MAX=200`、`HANDOFF_CARD_MAX_BYTES=2048`、`LOCK_RETRIES=15`、`BACKUP_KEEP=7`、锁等待 300ms）**保持不变**，动它们要单独说明。
6. **`lib/core/` 里绝不出现 `ctx`**。搬文件时只要发现"这个纯内核文件 import 了一个碰 ctx 的文件"，先把被 import 的那段拆出来（已知案例：`fsx.js → tools.js` 只为拿 `warn`）。
7. **日志（vibe-audit-logger-lite）**：涉及业务判断的改动要写三段式日志（入口 / 分支 / 结果与异常），沿用项目已有的 `TRACE_ID` 体系；本轮统一用 `TRACE_ID_DECOUPLE = 'bridge-decouple-1106'`。

---

## 十、工作包与文件所有权（避免撞车）

| WP | 内容 | 独占写入范围 | 依赖 |
|---|---|---|---|
| **A** | F8 体系自我保护 | `lib/core/primitives.js`（仅 terminate / claim / bootstrap 区）、`test/f8-*.test.mjs` | — |
| **B** | F7 迁移 fail-closed | `lib/core/migrate.js`、`bin/post-owner.mjs`、`test/f7-*.test.mjs` | — |
| **C** | F1 事件信封 + F6 消息止血 | `lib/core/events.js`(新)、`lib/core/posts.js`(仅 appendEvent/readEvents 区)、`lib/core/ledger.js`、`lib/core/board.js`、`test/f1-*.test.mjs`、`test/f6-*.test.mjs` | — |
| **D** | F4 一套锁 + F3 归口 + F2 幂等进锁 | `lib/core/fsx.js`、`lib/core/posts.js`(仅锁/recent-ops/transact 区)、`lib/core/doctor.js`、`test/f4-*.test.mjs`、`test/f2-*.test.mjs`、`test/f3-*.test.mjs` | C 已合入 |
| **E** | F5 交接窗 | `lib/core/primitives.js`（仅 handoff 区）、`lib/core/handoff-flow.js`、`test/f5-*.test.mjs` | A、D 已合入 |
| **F** | 架构改造（§二目录搬 + ActorContext + 三适配器） | `lib/**` 新目录、`lib/bridge.js`、`test/contract-*.test.mjs` | E 已合入 |
| **G** | 验收脚本 + 隔离实例真机 | `plugin/tools/check-core-isolation.mjs`、`test/l5-*.test.mjs` | F |

**并行规则**：同一轮里两个 WP 的写入范围**不许相交**；相交的必须串行（D 在 C 后，E 在 A、D 后）。

---

## 十一、已拍板的决策（本轮按此执行，不再等）

提案 §十三 的 D1–D10 用户尚未逐条拍，但"先把内核解耦做了"是明确指令。按**推荐项**执行，并记录理由：

| # | 取值 | 一句话理由 |
|---|---|---|
| **D1** | **A 的数据面 + C 的兼容面**：岗位新增 `layer` 显式 + `projectId`（system 岗为 `null`）作为**身份字段**；`postId` **本轮不改格式**（仍是 `<project>:p<n>`） | 不透明 ID 要动 10 处命中 + 187 处测试断言，与 F8 同时做风险叠加。数据面先立，字符串面下一轮 |
| **D2** | A：不升 `schemaVersion`，先加段 | 升版本会让还没升级的实例立刻 `SCHEMA_TOO_NEW` 拒写 |
| **D3** | A：`tixiweihu` 是普通项目，system 岗不属于任何项目（`projectId:null`） | 体系身份不该挂在项目上 |
| **D4** | A：首次注册时问一次 | 只在真用到时问，零批量作业 |
| **D5** | A：`--session` + operator 标记（`authentication.method:'cli-claim'`） | 承认 CLI 是"人自己操作"，留痕不冒充 |
| **D6** | A：先做库，CLI 是第一个消费者 | 参照文档也倾向这个；过早做服务要引入进程管理与鉴权 |
| **D7** | A：`session-factory.js` 整文件搬出 core | 它是纯 L3，占 core 全部 ctx 触碰的 42% |
| **D8** | 按 §八 的施工顺序 | F4 必须早于 F3/F2/F5 |
| **D9** | A：按需补绑定（不批量导入 workspace.json） | 批量导入等于把宿主运行态提升成身份源，与解耦目标冲突 |
| **D10** | **B 先 A 后**：先删死代码承认"今天不排队"，再议复活队列 | 今天的行为已经等价于 B；先把谎话删掉比补代码快 |

**前提闸门（§14）尚未全过，处理方式**：
- 前提 6（旧版本副本）：worktree 已建 `feat/kernel-decouple`，旧版本即为 `f6ca6d1`，双版本矩阵**可跑**（`git worktree add ... f6ca6d1`）。
- 前提 3（非人自动调 CLI）：本轮**先按"没有"实现**，在 §12 记一条待核。
- 前提 4（6 个月内是否上第二个 Harness）：按"假适配器验证架构"执行，L5 用内存实现。

---

## 十二、本轮明确不做（写下来免得被当成漏做）

1. `postId` 改不透明全局 ID（D1 的字符串面）——下一轮。
2. 阶段 4「system 岗全局唯一」——**必须等 F8 的正规退役路径跑通并验证后**。
3. 阶段 5「删除 cwd 兜底」——必须先有 D9 的补绑定工具。
4. 分布式锁 / fencing token——单机场景不做过早设计。
5. `messaging.js` 切成四块——本轮只切出 `core/inbox.js`（纯存储层），其余整体搬进 adapter。
6. GUI/前端（`client.js`）不改。
