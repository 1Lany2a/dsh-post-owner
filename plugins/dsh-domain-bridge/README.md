# dsh-post-owner

**1.1.1 · DSH 岗位治理与通信**

本插件提供岗位治理、桌面工作台和独立通信服务。宿主命令、工具与本机 CLI 共用岗位账本。消息、事件、投递回执及审批记录由通信内核保存。 [桌面部署手册](lib/communication/DESKTOP-DEPLOY.md)

| npm | 包名 / Package | 用途 / Usage |
| --- | --- | --- |
| **当前版本 / Latest** | [`dsh-post-owner`](https://www.npmjs.com/package/dsh-post-owner) | 新安装和升级请使用此包。Use this package for installs and upgrades. |
| 已弃用 / Deprecated | [`dsh-domain-bridge`](https://www.npmjs.com/package/dsh-domain-bridge) | 仅保留历史版本。Historical releases only. |

从旧包迁移时，请保留项目数据，先停用旧插件，再启用新插件。

When migrating, keep your project data and disable the old plugin before enabling the new one.

[![DSH 岗位体系动态预览 · DSH Post Owner in action](https://raw.githubusercontent.com/1Lany2a/dsh-post-owner/v1.1.1/docs/img/overview.gif)](https://github.com/1Lany2a/dsh-post-owner/releases/download/v1.1.1/dsh-post-owner-final3-en.mp4)

**[下载完整演示视频 · Download the full demo](https://github.com/1Lany2a/dsh-post-owner/releases/download/v1.1.1/dsh-post-owner-final3-en.mp4)** · English · 1:08 · MP4 · 1080p60 · 175 MB

## 这是什么

- **五条原语**：`post`（开岗）/ `claim`（认领）/ `handoff`（交接）/ `release`（退出任职）/ `terminate`（终结）。语义只有一份实现：`lib/core/primitives.js`。
- **一本账**：`state/posts.json`（`schemaVersion: 2`）是唯一真值。工具、命令、CLI 都只通过 `lib/core/posts.js` 的 `transact()` 这一个入口改它——读、校验、写在同一互斥区间里完成。
- **身份只认宿主注入**：工具与命令的调用者身份取宿主的 `exec.agent.id`（`lib/core/identity.js` 的 `hostIdentity()`）。参数里的 `targetSessionId` / `toSessionId` / `session` **永远是「目标」，不是身份**；参数里塞进来那些"看起来像身份"的字段不参与判定（工具面还会在回执里加一句 `identityNote` 说明已忽略）。（CLI 没有宿主注入，所以它用 `--session` 显式声明"我以谁的身份做"——那是 CLI 独有的入口参数，见「CLI」一节。）
- **没有 `force`**：五条原语都不声明、也不读 `force`。代操作（代认领 / 换任 / 代退出 / 终结）一律走权限判定。

## 三层：体系 / 项目 / 岗位

开篇那句"岗位是实体"只说了一半。真实的形状是**三层**，`layer` 字段就是这三层的唯一表达：

| 层 | `layer` | 岗位键 | 是什么 |
| --- | --- | --- | --- |
| **体系** | `system` | `<名>:system` | 顶层机构。管它下面所有项目、所有岗位 |
| **项目** | `project` | `<项目>:main` | 挂在体系下的工作单元。管本项目内的所有岗位 |
| **岗位** | `domain` | `<项目>:pN` | 最小实体。只能管它自己 |

**层级形态**——体系卡与项目卡**平级**，各自下面直接挂岗位：

```
【体系】xx
│
├【岗位】xx
└【岗位】xx

【项目】xx
│
├【岗位】xx
└【岗位】xx
```

三条配套口径，读界面或改界面都按这个来：

1. **体系卡与项目卡平级**——不存在"体系卡包着项目卡"，它们是同一层的兄弟卡片。
2. **岗位按 `layer` 归卡**——`domain` 岗挂到它 `project` 字段指向的那张卡下面；体系自身的岗位挂在体系卡下面。
3. **不存在"项目主副槽"**——项目主（`layer='project'`）自己就是一张项目卡的头，不是体系卡里的一个槽。

> ⚠️ **别把体系当成"项目的一种"。** 三层是并列的三种 `layer`，不是"项目 + 两种项目"。`layer` 已完整表达三层，任何把它压平成"两类卡片"的写法都是降级（已记进「已知架构债务」第 1 条）。

**公理二**：一个会话最多占**一个**未终结岗位。所以"某个会话同时是体系主和项目主"在账本里**不可能成立**——它要么占这一层，要么占那一层；换层要先 `release` 或 `handoff` 原岗。

## 安装

安装前请完全退出 DSH 桌面端。以下命令使用桌面配置，其他配置请替换 `desktop`。

```bash
# Install from npm
dsh plugin --profile desktop add dsh-post-owner@1.1.1

# Or install the downloaded release archive
dsh plugin --profile desktop add ./dsh-post-owner-1.1.1.tgz
```

dsh 会应用包内的 `cordis.patch.yml`（入口 `lib/bridge.js`）。装完**重启 dsh**（或重开窗口）生效；验收时先看两件事：

```bash
# 宿主进程里注册了 10 条命令、且没有旧命令残留
curl -s http://127.0.0.1:<port>/api/dsh-domain-bridge/health
```

安装包由 `package.json` 的 `files` 决定，包含宿主接线、独立通信服务、岗位台、协作工作台及通信面板的静态资源。在 DSH 宿主补丁为 `domain-bridge` 配置 `communication.managed: true` 后重启，即可由桌面启动本机通信。独立部署可使用 `node bin/comm-service.mjs --help` 查看参数。通信接口和权限见 [通信契约](lib/communication/INTERFACE.md)。

安装后通过 `/api/dsh-domain-bridge/hub` 打开工作台。正式安装包已经包含文件三维图页面和生成数据。使用 `spaceDir` 覆盖包内目录时，需在该目录同时部署页面、样式和脚本。[空间资产清单](space/README.md)

全新安装**不需要任何外部台账**：`indexFile` / `domainsFile` 留空即可，两个文件不存在时按「0 个岗位」降级运行，不报错（见「状态目录与配置」）。

## 账本：`state/posts.json`

```jsonc
{
  "schemaVersion": 2,
  "updatedAt": "ISO 时间",
  "seq": { "<project>": 3 },            // postId 分配器：按项目递增，便于人读
  "posts": { "<project>:p<n>": { /* 岗位 */ } }
}
```

岗位对象的字段（`lib/core/posts.js` 文件头逐字定义）：

| 字段 | 说明 |
| --- | --- |
| `postId` | `项目:p序号`。一旦分配**永不改变、永不复用** |
| `name` / `project` / `layer` | 岗位名 / 所属项目 / 层级（`system` \| `project` \| `domain`） |
| `ownerSessionId` | 当前负责人会话 id；`null` ＝ 空岗 |
| `since` / `by` / `note` | 从何时、由谁、为什么（说明文字长期保留） |
| `createdAt` / `createdBy` | 开岗时间与开岗者 |
| `revision` / `lastOperationId` | 乐观锁版本号 / 最后一次操作的幂等键 |
| `pendingHandoff` | `null` 或 `{to, by, startedAt, expiresAt}`：进行中的交接窗口 |
| `history` | 历任链 `[{sessionId, from, to, reason, operationId, at}]` |
| `meta` | 预留扩展位 |
| `terminatedAt` / `terminatedBy` / `terminateNote` | 墓碑三件套（非空即已终结） |
| `bootstrappedAt` / `bootstrappedBy` | 只在账本级出现一次：第一个 system 岗的开岗记录 |

**三种状态是派生的，不落盘**（`postState()`）：

| 状态 | 判定 |
| --- | --- |
| `staffed` | `terminatedAt` 为空且 `ownerSessionId` 非空 |
| `vacant` | `terminatedAt` 为空且 `ownerSessionId` 为 `null` |
| `terminated` | `terminatedAt` 非空（墓碑留在 `posts` 里） |

三条不变量（测试直接钉住）：

1. 一个会话最多占**一个**未终结岗位；
2. `postId` 一旦分配永不改变、永不复用；
3. `name` 只在**未终结**的岗位集合里唯一——终结后可复用（要传 `confirmReuseName:true`）。

**版本闸**：读到 `schemaVersion > 2` 时**拒绝解析**，回 `SCHEMA_TOO_NEW`，绝不猜着解析。

**派生视图（告示板）**：`state/board.json`，形状 `{schemaVersion:1, generatedAt, posts[], counts{total,staffed,vacant,terminated}, recent[]}`。它由 `board` 工具按**账本 + 活动日志**重建（`refresh:true` 先重建再读），随时可丢可重建，**不是第二本账**。

- **`recent[]` 取活动日志里最近 20 条**（`BOARD_RECENT_EVENTS = 20`，`lib/core/board.js`）；日志本体是 **`state/ledger/<YYYY-MM-DD>.jsonl`**（按本机日期分文件，`lib/core/posts.js` 的 `eventFile()`）。
- 旧文档里出现过 `state/events.jsonl` 这个路径——**1.0 不写也不读它**，活动只落在 `state/ledger/` 下；回退/快照核对时看的是后者。
- **旧版行为（已下线）**：`state/board-outbox.jsonl` 的「待投通知队列」在 2026-11-06（F6）整体移除——它从来没有生产者（`publishBoard` / `drainBoard` 零调用，文件一次都没被创建过），**1.0 没有队列、没有重投者**。真正在用的交付路径是 **`lib/adapters/dsh/context-delivery.js` 的 `deliverPostContext`**（任职提交之后由 `lib/adapters/dsh/tools-v2.js` 调用）；`handoff-notice.js` 的 `broadcastLeadChange` **没有任何调用点**，它是旧广播层，别把它当现状。交付失败只留回执说明，目标离线时那条通知就是丢了，别把它当可靠队列。要恢复排队能力得先有真正的重投者（启动扫 + 定时扫 + 租约），那是独立的一步。
- **告示板的工具入口是 `board`，没有 `/board` 命令**：只读看板用 `board`；`board({postId})` 读的是岗位正文（见「工具面」）。

## 五条原语

入参以 `lib/core/tools-v2.js` 的声明为准。**五条的入参形状并不统一**，别照着一条推另一条：

| 原语 | 语义 | 入参 | 常见拒绝码 |
| --- | --- | --- | --- |
| `post` | 开一个**空岗**（还没有负责人） | `{name, project?, note?, confirmReuseName?, operationId?}` | `AUTHORITY_DENIED`（无覆盖项目的权限；推不出 project 时工具层 `detail.reason:"project-required"`、原语 `"no-project"`；人开体系岗 `"human-cannot-post-system"`）、`POST_ALREADY_OCCUPIED`（`name` 已被在用岗位占用，`detail.reason:"name-taken"`）、`POST_TERMINATED`（同名墓碑，要 `confirmReuseName`）、`BOOTSTRAP_NOTE_REQUIRED`、`POST_NOT_FOUND`（名字不合法，`detail.reason:"invalid-args"`） |
| `claim` | 把当前**空着**的岗位领到某个会话名下 | `{postId?, name?, project?, targetSessionId?, expectedRevision?, operationId?}` | `POST_NOT_FOUND`、`POST_TERMINATED`、`POST_ALREADY_OCCUPIED`（`detail.reason:"occupied"`）、`SESSION_ALREADY_ASSIGNED`（目标会话已有岗，`detail.reason:"session-busy"`）、`HANDOFF_PENDING`、`REVISION_CONFLICT`、`AUTHORITY_DENIED`（代认领越权，`detail.reason:"authority"`）、`OPERATION_DUPLICATED` |
| `handoff` | 同一把锁里**换人**，岗位状态不变（仍 `staffed`） | `{postId?, name?, project?, toSessionId, reason?, expectedRevision?, expectedOwnerSessionId?, operationId?}` | `HANDOFF_PENDING`（无 `toSessionId` 时 `detail.reason:"invalid-args"`）、`POST_VACANT`、`POST_TERMINATED`、`SESSION_ALREADY_ASSIGNED`（`detail.reason:"same-owner"`）、`HANDOFF_EXPIRED`、`REVISION_CONFLICT`、`STALE_HOLDER`（预期现任不是当前负责人）、`AUTHORITY_DENIED`（**体系主岗换任会话侧一律拒绝**；首批没有可执行入口，见「按动作授权」） |
| `release` | 交出**自己那个**岗位，岗位留成空岗，会话继续存在 | `{postId?, expectedRevision, expectedOwnerSessionId?, operationId?}` — 不传 `postId` ＝ 交出自己持有的岗（工具自己绑定当前版本）；**带 `postId` 必须给 `expectedRevision`** | **无岗时不是错误**：`ok:true` + `detail.changed:false`（`detail.reason:"no-post-held"`），零写盘。**代退出（带 `postId` 且不是本人）必须给出预期版本或预期现任**，两样都没给 ⇒ `REVISION_CONFLICT`（`detail.reason:"missing-precondition"`）。其余：`AUTHORITY_DENIED`（既不是负责人又无代退出权限）、`POST_VACANT`、`POST_NOT_FOUND`、`POST_TERMINATED`、`STALE_HOLDER`、`REVISION_CONFLICT` |
| `terminate` | 把一个**空岗**变成墓碑：名字退出活跃集合，`postId` 永不复用 | `{postId?}` 或 `{name?, project?}`，外加 `{note?, expectedRevision?, operationId?}` | `AUTHORITY_DENIED`（**体系主岗一律不许终结**，`detail.reason:"system-protected"`；岗位负责人不能终结；项目主不能终结项目主岗；跨项目 `detail.reason:"cross-project"`）、`POST_ALREADY_OCCUPIED`（还有负责人，先 `release`）、`POST_TERMINATED`、`POST_NOT_FOUND`、`REVISION_CONFLICT` |

- `project` 不给时取**调用者 cwd 的目录名（小写）**；取不到就先要求显式传 `project`，**不拿 cwd 猜项目**，也不让 cwd 参与权限判定。
- `operationId` 是幂等键：同一个键再提交**回放上次回执**，不重新执行。
- **受控变更一律带预期任职**：`expectedRevision`（版本）是**必需**的锁，`expectedOwnerSessionId`（现任）只是**附加**校验；两个都给时都要对，分别回 `REVISION_CONFLICT` / `STALE_HOLDER`。两个值都进载荷指纹——同一个 `operationId` 换了载荷会被 `OPERATION_DUPLICATED` 拒绝，而不是当成"同一件事重试"。
- 五个工具**都没有 `force`**：不是隐藏，是压根不声明。
- **谁必须显式给版本**（2026-11-16 收尾）：`/exit <岗位>`、工具 `release` 带 `postId`、CLI `release` 一律要带 `expectedRevision` / `--expected-revision`；**只给负责人 id 不够**——同一会话离岗再上岗时两段任职的 id 一模一样，只有版本能分开。裸 `/exit` 与不带 `postId` 的工具调用自己绑定"我当前那个岗"的版本与现任；工具 `release` 不带 `postId` 时会先读一次账本把版本/现任绑进请求。代退出少了预期，就只会被理解成"动现在那个人的岗"——那正是旧请求退掉继任者的路径。

## 工具面（12 个）

`lib/bridge.js` 只注册这 12 个（顺序即注册顺序）：

| 工具 | 面 | 作用 |
| --- | --- | --- |
| `create_domain_session` | 运行 | 开一个新的顶层会话并把开工任务排进去 |
| `list_models` | 模型分派 | 列出宿主可路由的模型目录（只读） |
| `set_model` | 模型分派 | 改某个会话的模型，下一轮请求生效 |
| `set_default_model` | 模型分派 | 显式改全局默认模型（不恢复） |
| `post` / `claim` / `handoff` / `release` / `terminate` | 治理 | 五条原语，见上表 |
| `set_duty` | 治理 | 维护岗位职责（账本 `post.note`）：管理权限（体系主 / 同项目项目主 / 本机维护）+ **必须带 `expectedRevision`**；有活动交接窗口时拒绝；现任本人不行（只能提建议）。正文相同 ⇒ `changed:false`，不写盘 |
| `board` | 治理（只读） | 返回岗位表（三态）、计数与最近事件摘要；`refresh:true` 先按**账本 + 活动日志**重建 `board.json` 再读。**任何会话都能看**（含无岗 / 已退役）。给 `postId` ＝ 读**那个岗位的正文**（职责 / 项目共同目标 / 本岗长期目标与短期任务 + 来源与缺项）；只对现任与有权管理它的主体开放，与 `/context` 共用 `lib/core/post-context.js` 一条读取路径 |
| `comm_send` | 通讯 | 内核已启用时注册。按当前任职和拓扑判权，持久化消息并返回正式消息 ID |

旧的域时代工具面（`list_domain_sessions` / `release_domain` / `post_domain` / `list_domain_owners` 等）在 1.0 下线；`withdraw_domain_message` 与 `list_domain_queue` 是随「暂停」一起消失的能力，**没有 1.0 替代**。

**旧版行为（已下线，别再照旧文档写）**：`send_to_domain` 的 v4 信封、`list_domain_queue` / `withdraw_domain_message`（暂停与队列）、`retire_domain` / `deretire_domain`（退役不是 1.0 的动作）、`register_domain`（认领改走 `claim`）。实装核对方式：宿主启动日志会打一行 `loaded v1.0.0 (tools: …)`，里面正好是上表这 12 个；`/health` 报的是**命令面**（10 条），工具面不在 HTTP 上暴露。

## 斜杠命令（10 条）

`lib/adapters/dsh/commands.js` 注册 10 条命令，`COMMAND_NAMES` 是唯一名单（`/health` 也从它取名字，不另抄一份）。命令体**只做编排**：解析输入 → 解析岗位引用 → 调**一条**原语 → 把原语回执翻成人话，没有第二套权限判断。身份只认宿主注入的 `invocation.agent.id`。

| 命令 | 作用 | 参数 | 前置 | 回执要点 |
| --- | --- | --- | --- | --- |
| `/desk` | 给**岗位台页面**签一张会话授权票（15 分钟，只代表这条会话） | `[--for <页面 nonce>] [--ttl 分钟]` | 能在自己的会话里执行（票绑宿主注入的会话 id） | 带 nonce ⇒ 页面用 `GET /api/dsh-domain-bridge/desk/ticket` 一次性取票；不带 ⇒ 回执里给可点开的 `…/desk?sessionId=…&ticket=…` 链接。**没有票，页面只显示概况**；详情与分段保存一律 403 |
| `/status` | 只读查看当前任职 | 无 | 能拿到调用者会话 id（在自己的会话窗口里执行） | 有岗：岗位 ID、名字、层级、项目、版本、在岗自；无岗：明写「你现在没有任职（无岗）」并给出 `/claim`、`/post` 两个下一步；账本里同一会话占着多个岗时单列「冲突」，不替你选 |
| `/post` | 开一个**空岗**（还没有负责人） | `<项目:岗位> [--note 说明]` | 体系主 / 本项目项目主；**空账本自举**另算：开第一个体系主岗必须带 `note`，且不能由 `human:local`（本机维护）来开 | 成功带 `postId` 与 `revision`；项目内已有同名活跃岗 ⇒ `POST_ALREADY_OCCUPIED`；同名墓碑还在 ⇒ `POST_TERMINATED`（命令层没有 `confirmReuseName` 参数，要复用旧名请走工具或 CLI 的 `--confirm-reuse-name`） |
| `/context` | 读岗位正文（**只读**） | `[项目:岗位]`（不给＝你自己持有的岗） | 现任，或有管理权限的主体（体系主 / 同项目项目主） | 返回职责（账本）、项目共同目标（已确认的 `PROJECT.md`）、本岗长期目标与短期任务（项目根 `progress/<postId 十六进制>.md`）、各自来源与缺项；**岗位文件的绝对路径会显式给出**（骨架根 ≠ 项目根时也不至于写错位置）；缺文件（未知）与「明确暂无任务」分开显示 |
| `/project` | 项目材料：确认位置 / 补缺失 | `/project [check] [项目]`、`/project link <项目> --root <绝对路径> [--project-file <相对路径>]`、`/project fill [项目] [--check]` | 只读档任何人可跑；`link` / `fill` 需要体系主、该项目项目主或本机维护 | `check` 一个字节都不写；`link` **只写项目记录**（项目根下所有文件字节不变）；`fill` 只补缺失（`PROJECT.md` / `提案\` / `.gitignore` 标准条目），**知识库与 projectlog 已退出默认清单**；已确认过的骨架位置不会被一次补全改回根目录 |
| `/claim` | 认领空岗（**首次建制也走这条**） | `<项目:岗位>` | 岗位存在、未终结、当前空缺；代认领要覆盖该岗位的权限 | 命令层把**本次读到的** `expectedRevision` 一起交下去，开岗与认领之间被改过就失败而不是悄悄占岗；被占用 / 有交接窗口 / 版本不符都拒绝；**提交成功后自动交付岗位上下文**（本人 `inline`，代认领 `queued`） |
| `/duty` | 维护岗位职责（账本 `post.note`） | `<岗位> --note <正文>` | 体系主 / 同项目项目主 / 本机维护；**岗位现任本人不行**；必须没有活动交接窗口 | 版本从本次读到的账本取并在事务内二次校验；正文相同 ⇒ `changed:false` 不涨版本；改职责**不写任职历史** |
| `/handoff` | 换任：前任离岗、继任在岗，同一次提交 | `<岗位> --to <会话id> [--reason 说明]`<br>`<岗位> --to new [--cwd <目录>] [--title <标题>]` | 岗位有人；`--to <会话id>` 的接任者必须是**宿主已知的已有会话**（在线 / 顶层 / 在岗 / 曾落盘，四层证据）；`--to new` 先建会话再提交 | 成功带岗位与 `revision`；**创建、归属提交、摘要投递分别回报**（`① 新会话已创建` / `② 换任提交` / 岗位上下文）；建会话失败 ⇒ 不动账本；建会话期间岗位换人 ⇒ 拒绝按旧期望提交，并提示复用已建好的会话；认不出的 id、短号命中多条一律拒绝；预期版本与预期现任一起交给原语二次校验 |
| `/exit` | 退出任职：岗位留成空岗，会话继续可用 | 裸 `/exit` ＝ 退出本人的当前任职；`/exit <岗位>` ＝ 有权的代退出 | 裸：不需要业务参数（命令层自动把**本次读到的**版本与现任绑进去）；带岗位：体系主 / 同项目项目主（在岗者只能退出自己的岗），同样自动绑定 | 裸 `/exit` 在**无岗**时回 **`ok:true` + `detail.changed:false`（没有发生变更）**，不是错误、也不写盘；账本里同一会话占着多个岗时**拒绝并要你用 `/exit <岗位>` 指定**；绑定的预期对不上回 `STALE_HOLDER` / `REVISION_CONFLICT` |
| `/terminate` | 终结一个**空岗**，写墓碑 | `<岗位> [--note 说明]` | 岗位必须为空；体系主可管普通岗与项目主岗，项目主只能管**本项目普通岗**；**体系主岗一律不许终结** | 墓碑留在账本里、`postId` 永不复用、名字退出活跃集合；还有负责人 ⇒ 先 `/exit`；体系主岗 ⇒ `AUTHORITY_DENIED`（`detail.reason:"system-protected"`） |

### 旧名对照

老笔记、旧提示词、历史消息里出现下面这些旧命令名时，查这一行就知道现在走哪条。这张表**只给翻旧账用**，正常干活不需要读它。

| 旧命令 | 新入口 | 说明 |
| --- | --- | --- |
| `/register`（查任职） | `/status` | 只读查询当前任职 |
| `/register`（认领） | `/claim` | 认领空岗；首次建制也走这条 |
| `/release` / `/retire` | `/exit` | 交出本人当前那个岗位，岗位留成空岗、会话继续可用；`/retire` 里那套「撤注册 + 暂停 + 降权限档 + 改标题」不随首批发布 |
| `/transfer` | `/handoff` | 换任；`--to` 接已有会话，`--to new` 先建会话再交接 |
| `/unpost` | `/terminate` | 终结空岗（写墓碑） |
| `/spawn` / `/newpost` | `/handoff <岗位> --to new` | 「建新会话并接岗」现在只有这一条路径（会话创建发生在换任编排里）；`create_domain_session` 工具仍只建会话、不记账 |
| `/initialize` | `/project check` → `/project link` → `/project fill` | 拆成三个可分别核对的动作：只读探查 / 只记位置 / 只补缺失；`/deretire` 没有替代（退役不是 1.0 的动作） |

**旧版行为（1.0.0 已下线，别再按旧文档执行）**：`/register`、`/release`、`/retire`、`/deretire`、`/transfer`、`/unpost`、`/spawn`、`/newpost`、`/initialize`、`/menu`、`/handoff-wizard*` **都不再注册**（请求就是 404/未知命令）；工作台的界面直办写命令（`POST /api/dsh-domain-bridge/run`）只放行只读的 `/status`，写命令一律 `ok:false`。命令面就是上表这 **10 条**，`/health` 报的也是这 10 条。

更早的旧口径（不是命令名，但老文档里常见）：

| 老的叫法 | 现在 | 一句话差别 |
| --- | --- | --- |
| "暂停" / "恢复" / "全部暂停" | **不存在**（1.0 下线，无替代） | 岗位只有三态：在岗 / 空缺 / 已终结 |
| "在任声明册" / `domains.json` | 不再是真值 | 唯一真值是 `state/posts.json`；旧册只在账本缺席或读不懂时当升级窗口兜底 |
| "建会话时顺手认领" | 两步分开 | 建会话只管"把会话建出来"，岗位归属只看账本；首批 `/handoff` 只接已有会话 |

### 按动作授权（`lib/core/authority.js` 的 `canManage()`）

同一个主体对同一个岗位，**换任可以、终结不可以**——所以判定必须把动作带进来，不能只答"覆盖不覆盖"。

| 动作（`POST_ACTIONS`） | 体系主 | 项目主 | 普通 / 无岗会话 |
| --- | --- | --- | --- |
| `claim-self` 本人认领 | 见首次建制判定（`claimPost` 单独判体系岗） | 空岗可自领 | 空岗可自领（明确指定岗位） |
| `claim-delegate` 代认领 | 普通岗 + 项目主岗 | 本项目普通岗 | 否 |
| `handoff` 换任 | 普通岗 + 项目主岗 | 本项目普通岗；自己的项目主岗 | 自己的岗 |
| `release` 退出 / 代退出 | 普通岗 + 项目主岗；自己的体系主岗 | 本项目普通岗；自己的岗 | 自己的岗 |
| `terminate` 终结 | 普通岗 + 项目主岗 | 本项目普通岗 | 否 |
| `set-duty` 改职责 | 普通岗 + 项目主岗 | 本项目普通岗 + 自己的项目主岗 | **否**（现任只能提修订建议） |

### 岗位正文：存在哪、谁能读（B1/B6，2026-11-16）

| 内容 | 位置 | 读取校验 |
| --- | --- | --- |
| 岗位职责与自主边界 | 账本 `posts.json` 的 `post.note` | 结构化字段，读账本即得 |
| 项目共同目标 / 约束 / 跨岗事项 | 账本确认过的 `projects[].root` 下的 `PROJECT.md`（位置由 `projects[].skeleton` 记） | 路径必须落在项目根内；旧 `## 当前状态` / `## 下一步` 仍兼容读取 |
| 本岗长期目标与短期任务 | **项目根** `progress/<完整 postId 的 UTF-8 小写十六进制>.md` | 文件名与文件头 `post-id:` 必须同时对上；越界、文件头不符、缺文件分别报不同的缺项 |

三个入口共用 `lib/core/post-context.js` 这一条路径：`board({postId})`、`/context`、任后交付摘要。默认只对**现任**与**有权管理该岗位的主体**（体系主 / 同项目项目主）开放；无岗、前任、他岗一律拒绝且不返回正文。缺文件（未知）与文件里写明 `(empty)`（明确暂无任务）是两件事，回执分开显示。

体系主岗现任可先退出，再由本机维护认领空缺岗位。若现任会话已不可用，先用 `governance` 和宿主确认现任会话状态。由本机维护执行 `release-stale-system-post --post <岗位ID> --expected-owner <原会话ID> --expected-revision <版本> --reason <原因> --confirm RELEASE-STALE-SYSTEM-POST`，再按新版本执行 `recover-system-post`。应急退出保留岗位与任期历史。

四条口径：

1. **开岗不走这张表**：`openPost` 自己判层——体系岗要体系主；项目主岗要体系主或该项目的项目主；普通岗要体系主或本项目的项目主。空账本自举另算（见下节）。
2. 表只回答"能不能"：空岗 / 有主、`revision`、交接窗口都归原语判，`canManage()` 不做前置检查。
3. 它**不认会话 id**：身份先由 `authorityOf()` 解析成 `{layer, project, postId, human?}` 再传进来。
4. 体系主岗有一条**不走这张表**的硬拦：`terminatePost` 里"体系主岗永远不许终结"，没有开关、没有例外。

### 本机维护：恢复空缺体系主岗

体系主岗只有两条路，别混：

1. **首次建制**：空账本里开第一个体系主岗（必须带 `note`），由**开岗的那条会话**在它还没有首任时完成认领。`human:local` 不能开体系岗，界面上也没有这个按钮。
2. **曾经有人担任过的空缺体系主岗**：只走本机维护 `recover-system-post`；普通会话再认领会回 `AUTHORITY_DENIED`（`detail.reason:"system-claim-denied"`）。

```bash
node bin/post-owner.mjs recover-system-post \
  --state-dir <账本目录> \
  --post <项目>:system \
  --to <接任会话id> \
  --expected-revision <版本>
```

三条纪律（缺一条就拒绝，且零写盘）：

1. **目标会话必须有存在性证据**：CLI 在 `<session-store>/<cwd 桶>/<sessionId>/session.v<N>.jsonl*` 里查（含压缩形态，例如 `session.v4.jsonl.zstd`；只认日志本体）；查不到就回 `AUTHORITY_DENIED`（`detail.reason:"target-unverified"`），并提示用 `--session-store <dir>` 指目录。一串编出来的 id 换不到体系权限。
2. **必须带 `--expected-revision`**：岗位在"人看图 → 敲参数"之间可能已经变了。缺它直接回 `REVISION_CONFLICT`（`detail.reason:"missing-expected-revision"`），版本对不上同样拒绝。
3. **身份固定为 `human:local` + `localMaintenance` 标记，且形状钉死**：原语只放行**既有（有过首任）、空缺、未终结的体系主岗**这一种形状；目标不是体系岗、还有负责人、或从没有过首任 ⇒ `AUTHORITY_DENIED`（`detail.reason:"local-recover-shape"`）。岗位还有负责人另会撞 `POST_ALREADY_OCCUPIED`；缺 `localMaintenance` 标记的请求 ⇒ `AUTHORITY_DENIED`（`detail.reason:"local-recover-flag-required"`）。

普通命令**不接受** `--session human:local`（CLI 直接按用法错误退出）：本机维护只开"恢复空缺体系主岗"这一条，别把它当通用代操作通道。给普通岗做代认领请用 `claim --to <会话>`，走正常的动作授权。

**它证明不了什么**：证明不了目标会话在线、证明不了没被归档，也证明不了"操作者是谁"。这条通道的边界是「本机」，不是"验证过的人"。

### 前端直办写入口已关闭

工作台 / 命令菜单的 `POST /api/dsh-domain-bridge/run` **只放行只读命令**（`/status`）。任何写命令一律回 `ok:false`，文案写明"界面直办入口在 1.0 首批已关闭"，并指路到会话命令；一个字节都不写。

- 请求体里的 `sessionId` **不是身份**：它只用来指到某条活会话（`/status` 在窗口关掉时也能用一个只有 id 的最小壳查岗位）。`actorKind` 那条"这一次是人在点"的通道**整个删掉**了。
- 工作台里裸 `register`（无参数）被映射成只读的 `/status`，所以"查看身份"还能用；带参数的 `/register` 仍算写动作、照样拒绝。
- 写入只剩三个入口：会话命令（宿主注入 `agent.id`）、模型工具（`exec.agent.id`）、本机 CLI（只有 `recover-system-post` 用保留身份 `human:local`，普通 CLI 命令拒绝它）。
- 换任从工作台卡片或快捷菜单进入同一个宿主操作窗口。宿主在实际会话中执行 `/handoff`，界面按命令回执核对结果。

### 身份通道：`human:local` 只由本机 CLI 产生

- 保留的操作者 id 是 **`human:local`**（`lib/core/posts.js` 的 `LOCAL_ACTOR_ID`），含义是"用户在本机终端跑 `post-owner` CLI"。
- **只有本机 CLI 能把它作为操作者身份产生**：命令层、工具层、HTTP 路由都产生不出来——它们的身份只认宿主注入的 `agent.id` / `exec.agent.id`。
- `openPost` 拒绝它开体系主岗；`claimPost` 在它当操作者时拒绝把岗认给自己（必须显式 `targetSessionId`）。
- **保留身份不能当被指派的目标（已收口 2026-11-15）**：`claim` 拒绝 `targetSessionId: human:local`，回 `AUTHORITY_DENIED` + `detail.reason:"target-is-reserved-identity"`（判据在原语 `claimPost`，CLI/工具/别的插件都绕不过）。
- 本机维护可用 `recover-system-post` 代认领既有空缺体系主岗，也可用 `release-stale-system-post` 结束不可用会话的任期。两个入口都核对预期版本，体系主岗继续保留。
- ⚠️ 这不是鉴权：本机进程之间没有身份校验，这条通道的边界是「本机」。

## CLI

命令行接的是**同一套**原语与锁，不碰账本格式，也不自己实现原子写：

```bash
node bin/post-owner.mjs <post|claim|handoff|release|terminate|status|recover-system-post> [--flags]
# 另一组维护子命令：doctor | backup | repair | migrate | reset-bootstrap | governance
```

| flag | 说明 |
| --- | --- |
| `--state-dir <dir>` | 账本目录（缺省：`DSH_POST_OWNER_STATE_DIR` → `<home>/state`） |
| `--session <sessionId>` | 操作者身份。**写命令必填**；`status` / `doctor` / `backup` / `repair` / `migrate` / `governance` 不需要。`recover-system-post` 不需要它：身份固定为 `human:local` |
| `--post <postId>` | 岗位 id（`项目:p序号`）；`recover-system-post` 用它指定 `<项目>:system` |
| `--name <name>` | 岗位名（与 `--post` 二选一） |
| `--project <project>` | 项目名（裸名消歧 / 开岗必填或可推） |
| `--to <sessionId>` | `handoff` 的接任会话 / `claim` 的代认领目标 / `recover-system-post` 的恢复目标 |
| `--note <text>` | 开岗说明 / 终结说明 |
| `--reason <text>` | `handoff` 原因（`reset-bootstrap` 也用它写原因） |
| `--operation-id <op>` | 幂等键（重试请带同一个） |
| `--expected-revision <n>` | 预期版本，**必须是正整数**（`abc` / `0` / `1.5` / `1e3` 一律拒绝，`detail.reason:"invalid-expected-revision"`，不落盘）。**真的生效**：`release` / `terminate` / `handoff` / `recover-system-post` 都拿它做版本校验，对不上回 `REVISION_CONFLICT` |
| `--expected-owner <sid>` | 预期现任（**附加**校验）。两个都给时都要对；对不上回 `STALE_HOLDER`。**不能拿它顶替版本**：同一会话离岗再上岗时 id 相同 |
| `--session-store <dir>` | 会话持久化目录（默认 `$DSH_HOME/sessions` 或 `~/.dsh/sessions`）——用来证明"目标会话确实存在"，找不到就拒绝 |
| `--confirm-reuse-name` | 同项目里有同名墓碑时确认新建 |
| `--json` | 只输出 JSON（默认就是 JSON） |
| `--domains <path>` / `--apply` | `migrate` 专用：旧账路径 / 真写盘（默认只 dry-run） |
| `--confirm <token>` | 写盘确认口令：`migrate --apply` 要 `YES-MIGRATE`，`reset-bootstrap` 要 `RESET-BOOTSTRAP` |
| `--target <dir>` / `--yes` | `backup` 备份目标 / `repair` 确认执行 |

`recover-system-post` 办理空缺体系主岗代认领，参数为 `--post <岗位ID> --to <会话id> --expected-revision <n>`。`claim`、`handoff` 和 `recover-system-post` 在写盘前检查目标会话的落盘证据（见 `--session-store`）。`governance` 的 `staffed-unverified` 表示仍需向宿主核实现任可用性，`staffed-owner-missing` 表示在所选会话目录中找不到记录。

普通命令传 `--session human:local` 会按用法错误退出。`release` 必须带 `--expected-revision`，缺它回 `REVISION_CONFLICT`（`detail.reason:"missing-expected-revision"`）。

`reset-bootstrap` 是另一条受控恢复：清掉自举闸、让体系能重新开第一个体系主岗，需要 `--session`、`--reason` 与 `--confirm RESET-BOOTSTRAP`，只在裸终端能走（工具面与斜杠命令里没有它）。

CLI 的 `--session` 只回答「我以谁的身份做」；**能不能做由账本里的岗位推导**（`canManage()`），无岗 / 越权 / 跨项目照样被拒。

退出码：`0` 成功；`1` 被拒（回执里的 `code` 说明原因）；`2` 用法错误（未写盘）。

## 状态目录与配置

- `<home>` ＝ `DSH_DOMAIN_BRIDGE_HOME`，没设就是 `<homedir>/.dsh/dsh-domain-bridge`。
- `stateDir` 缺省 `<home>/state`（运行期数据不放在包目录里：升级/重装会丢，且一份安装不能同时服务两台机器）。

`indexFile` / `domainsFile` / `ownerCli` 四级解析：部署配置 → `<home>/config.json` → 环境变量 → `<home>` 下的默认文件名。

| 键 | 部署配置（`cordis.patch.yml`） | `<home>/config.json` | 环境变量 | 默认 |
| --- | --- | --- | --- | --- |
| `indexFile`（只读：会话 id → 岗位标注） | `indexFile:` | `indexFile` | `DSH_DOMAIN_BRIDGE_INDEX` | `<home>/registry.json` |
| `domainsFile`（旧账：在任声明册） | `domainsFile:` | `domainsFile` | `DSH_DOMAIN_BRIDGE_DOMAINS` | `<home>/domains.json` |
| `ownerCli`（外部 CLI 的文案提示，可空） | `ownerCli:` | `ownerCli` | `DSH_DOMAIN_BRIDGE_OWNER_CLI` | 空 ⇒ 文案只写裸脚本名 |

其余运行开关（同样来自部署配置，写 `<home>/config.json` 也可以）：

| 键 | 缺省 | 说明 |
| --- | --- | --- |
| `stateDir` | `<home>/state` | 账本 + 派生视图 + 安全日志的落盘目录 |
| `domainSessionPreset` | 空（不设） | `create_domain_session` 建完给新会话设的权限档；写 `''` / `none` 即关掉这一步 |
| `securityLog` | 开 | 写 `false` 才关：关掉后一条安全日志都不写，也不创建目录 |
| `autoWakeOnPostOwner` | 开 | 岗位有主但负责人离线时，`send` 先拉活再投；写 `false` 回到「离线不排队」 |
| `autoOpenSession` | 开 | 后台建好的会话是否在界面上自动切到前台；写 `false` 只出可点提示 |

**全新安装不需要任何外部台账**：`cordis.patch.yml` 里 `indexFile` / `domainsFile` 都是 `''`，按上表四级链解析；两个文件**读不到或格式坏掉一律静默降级**（当成「没有岗位标注 / 没有人认领」），不抛错、不影响投递。想给某台机器钉死路径，写 `<home>/config.json`，**别改** `cordis.patch.yml`。

## 回执与错误码

统一信封（`lib/core/posts.js` 的 `receipt()`）：

```
{ ok, code, message, operationId, postId?, revision?, detail? }
```

- 成功：`ok:true`、`code:null`，另带 `postId` / `revision` / `detail`；真写了盘还带 `wrote:true, zeroWrite:false`（幂等回放是 `replayed:true`）。
- **成功但没有变更**：`release` 在无岗时回 `ok:true` + `detail.changed:false`（"没有发生变更"），零写盘、不报错——这不是失败分支。
- 失败：`ok:false` + 固定 `code` + 人话 `message`；`detail.reason` 写真正原因。

`code` 只用固定码表（`posts.js` 的 `CODES`，**不许自造新码**）：

| code | 含义 |
| --- | --- |
| `POST_NOT_FOUND` | 岗位不存在；参数里的名字不合法也复用这个码 |
| `POST_TERMINATED` | 岗位已终结（墓碑还在，`postId` 不复用） |
| `POST_VACANT` | 空岗没有可交接 / 可退出的人（`detail.reason:"post-vacant"`） |
| `POST_ALREADY_OCCUPIED` | 岗位已有负责人（换人请走 `handoff`） |
| `SESSION_ALREADY_ASSIGNED` | 该会话已占着另一个岗位（一个会话最多一个岗） |
| `AUTHORITY_DENIED` | 权限不覆盖 / 拿不到身份 / 推不出项目 / 代操作越权（**无岗退出不再报它**：那是 `ok:true` + `detail.changed:false`） |
| `HANDOFF_PENDING` / `HANDOFF_EXPIRED` | 有进行中的交接窗口 / 窗口已过期 |
| `REVISION_CONFLICT` | 乐观锁版本对不上（`expectedRevision` 不符，或本机恢复缺了预期版本） |
| `STALE_HOLDER` | 你预期的那段任职已经结束了：岗位现任不是 `expectedOwnerSessionId`（`detail.reason:"stale-holder"`） |
| `OPERATION_DUPLICATED` | 同一个 `operationId` 已经用过（通常回放上次回执） |
| `BOOTSTRAP_NOTE_REQUIRED` | 空账本开第一个 system 岗必须带 `note` |
| `LEDGER_CORRUPTED` | 账本读不懂 / 写不进去 |
| `SCHEMA_TOO_NEW` | `schemaVersion` 比本插件认识的新，拒绝解析 |

参数类错误（缺 `project` / 缺操作人 / 引用为空）也复用最接近的前置条件码，真正原因写在 `detail.reason`，常见值：`no-actor` / `invalid-args` / `no-project`（原语）/ `project-required`（工具层）/ `authority` / `occupied` / `session-busy` / `post-vacant` / `cross-project` / `stale-holder` / `system-protected` / `no-post-held` / `missing-precondition`（代退出缺预期任职）/ `target-unverified` / `local-recover-flag-required` / `local-recover-shape` / `human-cannot-post-system`。

## 宿主所有者接口：`/hub/manage`

体系总览的卡片操作全走这条路由（`POST`，只认宿主所有者会话）。**两个字段名最容易搞混，这里定死**：

| 动作 | 必需字段 | 目标会话 / 备注 |
| --- | --- | --- |
| `claim` | `action, postId, revision, operationId, targetSessionId` | 目标会话＝`targetSessionId` |
| `handoff` | `action, postId, revision, operationId, targetSessionId` | 同上，也兼容 `toSessionId` |
| `claim-system` | `action, postId, revision, operationId, targetSessionId` | 只办**既有、空缺**的体系主岗 |
| `claim-codex` | `action, postId, revision, operationId, threadId` | 宿主用户可指派已验证的 Codex 聊天认领空缺项目主岗或普通岗；体系主岗不支持 |
| `claim-new` / `handoff-new` | `action, postId, revision, operationId, firstPrompt`（必填，≤12000 字符） | 服务端先建会话再提交；可选 `model` / `agentPreset` / `permissionPreset` / `workspaceId` / `confirmDanger`（`confirmDanger:true` 是对**全盘权限档**的二次确认） |
| `exit` / `terminate` | `action, postId, revision, operationId` | 不需要目标会话 |
| `post` | `action, postKey, operationId`（可带 `note`） | 不开会话 |
| `create-project` | `action, name, operationId`（可带三段内容字段） | 写到状态目录的 `projects/<项目名>/` |
| `draft-post` | `action, operationId`（可带 `postKey` / `brief`） | **只起草回执，不写账本** |

规则：

1. **`targetSessionId` 是接口字段**，`toSessionId` 只属原语层（`menu.js` 解析后转换）。2026-11-26 那次 DEF-4「P0 阻断」就是把这两个名字写反造成的——用 `toSessionId` 打接口会 400。
2. **缺目标会话** ⇒ `400 {code:'INVALID_BODY'}`，文案指明缺哪个字段，**零写盘**；不会再回「目标会话已归档、删除或不可办理任职」（那句会把"没给字段"误导成"会话坏了"）。
3. **`operationId` 形状**：`^ui-owner-[a-z0-9-]{1,96}$`，**带 `i` 标志 ⇒ 大小写不敏感**，后缀 1–96 位。缺了或形状不对 ⇒ 400。
4. **体系主岗一律走专用入口**：普通 `claim` / `handoff` 回 403，`claim-new` / `handoff-new` 同样回 403（在 `createOwnerSession` 里按 `layer` 拦）；`claim-system` 只用于恢复**既有空缺**的体系主岗。

## 安全边界

- **判定读账本，不读回执**：权限、归属、状态一律从 `posts.json` 现算（`authorityOf` / `coversPost` / `coversProject`），调用方自己说什么不算数。
- **拒绝路径零业务写盘**：确定性拒绝在 `transact()` 拿到锁**之前**返回——不写账本、不写事件流，连状态目录都不会被创建。
- **安全日志是证据，不是主流程**：只在 `state/security.jsonl` 记三类事件（`deny` 拒绝 / `privilege` 特权动作 / `integrity` 完整性告警），且只在 state 目录**已存在**时写；`securityLog:false` 可整族关掉。写安全日志失败**不会**把一次成功的原语变成失败，也不会把一次拒绝变成异常。
- **不硬编码凭据**：插件不读、不写、不打印任何凭据或密钥；所有路径运行期解析，包里没有本机绝对路径。
- **本机之间没有鉴权（如实说）**：插件总共注册 **15 条 HTTP 路由**——菜单面 4 条（`health` / `run` / `state` / `ui-open`）+ 旧版工作台 6 条（`/hub` 与 5 个 `/hub/view/*`）+ 岗位台 5 条（`desk` / `desk/me` / `desk/ticket` / `desk/post` / `desk/segment`）。其中能执行命令的只剩 `/run`，而它**只放行只读的 `/status`**；岗位台的详情与受控保存额外要**宿主签发的会话票**（15 分钟，一次性取走），没票一律 403 且零写入。旧命令别名表 `/menu` 与旧换届向导的三条路由（`/handoff-wizard`、`/handoff-wizard/data`、`/handoff-wizard/run`）已随 1.0.0 候选收口**整体撤下**。其余端点只做「Host 回环 + Origin/Referer 回环 + 只收 `application/json`」，缺 Origin/Referer 时放行（见 `menu.js` 的 `writeSourceOk`）。
  这套东西挡的是**浏览器跨站**（CSRF），**不是**身份校验：同机进程能伪造任何 HTTP 头，会话 id 从 `/state`（本机就放行）就能拿到。
  所以这些端点的边界是**「本机」**这两个字——**不是"验证过的人"**。别给这些端点加一次性 token 了事：那挡不住 `curl`，只会增加复杂度。


## 目录结构

```
lib/core/primitives.js       五条原语的唯一实现（全部权限语义在这里）
lib/core/authority.js        按动作的权限表 `canManage()`：谁能对哪个岗位做什么（零依赖）
lib/core/posts.js            账本读写 / 跨进程锁 / 原子写 / 版本闸 / 幂等 / 回执 / `LOCAL_ACTOR_ID`
lib/core/board.js            告示板派生视图（**只有派生视图**，不含任何队列）
lib/core/project-resolver.js 路径 → 项目身份的唯一解析入口（绑定优先 / cwd 兜底）
lib/adapters/dsh/tools-v2.js 五条原语 + set_duty + board 的宿主工具面
lib/adapters/dsh/commands.js 十条斜杠命令（只编排）
lib/adapters/dsh/desk.js     岗位台页面 + 5 条受控路由（详情/取票/受控保存；读写都要宿主签发的会话票）
lib/adapters/dsh/desk-auth.js 会话授权票（签发 / 一次性取票 / 校验 / 共用门 / 审计日志）
lib/adapters/dsh/desk-save.js 文件段的受控写入工具 `desk_save_segment`（版本比对 + 段内替换 + 幂等）
lib/adapters/dsh/menu.js     只读路由（`/health` `/run` `/state` `/ui-open`；`/menu` 与旧向导已撤下）
lib/adapters/dsh/hub.js      工作台及视图（`/hub` 和 `/hub/view/*`），支持部署目录覆盖包内静态资源
lib/bridge.js                插件注册入口（12 个工具 / 10 条命令 / 15 条路由）
bin/post-owner.mjs           CLI（复用同一套原语；`human:local` 的唯一来源）
lib/client.js                客户端插件（**进包并加载**：`package.json` 的 `dsh.client` 声明 web 平台；岗位台复用它的宿主接线——`exec-command` / `open-session` 都从这里走）
space/desk.html              岗位台页面
space/hub.html 等           已打包的协作工作台、拓扑及通信面板资源
state/                       运行期数据，默认不随包发布
```

路由共 15 条：菜单面 4（`health` / `run` / `state` / `ui-open`）+ 旧版工作台 6（`/hub` 与 5 个 `view/*`）+ 岗位台 5（`desk` / `desk/me` / `desk/ticket` / `desk/post` / `desk/segment`）。岗位台这 5 条只认本机回环，且详情与受控保存必须带宿主签发的会话票（`/desk` 命令签发，15 分钟）。

## 已知架构债务

这一节**记债，不记功劳**。六条里 **4 条仍存在**（1 / 3 / 5 / 6），**2 条已收口**（2 / 4，留档说明为什么不再算债）。每条给出「现象 / 证据 / 为什么会腐化 / 演化方向」，供做决定时对照。不粉饰，也不写"未来会更好"。

### 1. `isSystem` 布尔把体系降格成"项目的一种"｜抽象泄露

- **现象**：`layer` 已经完整表达三层（`system` / `project` / `domain`），但生成 GUI 状态时又额外算了一个布尔 `isSystem`，把三层压平成"体系卡 + 项目卡"两类。
- **证据**：`lib/adapters/dsh/state.js:520` `isSystem: isSystemProject`；判定在同文件 `:454-476`——对每个项目行分别查 `<名>:main` 与 `<名>:system`，没查到 system 在任行时再补查账本里**未终结**的 `system` 岗（`Boolean(systemReg) || Boolean(systemPostInLedger)`）。
- **为什么会腐化**：布尔一旦出现，下游所有渲染都得"先问 `isSystem` 再分支"。每加一种层级维度（比如以后要区分"子体系"），都得再加一个布尔，分支数指数上涨。这就是**用布尔去编码一个枚举**——`layer` 本来就是那个枚举。
- **演化方向**：把卡片生成改成**按 `layer` 分派**，而不是"先算 isSystem 再 if/else"。`isSystem` 只作为派生视图里的一个**显示用**字段保留，不参与结构决策。

### 2（已收口）. `hub.html` 的 `projMain` 第二主槽补丁

- **现象（当时）**：体系卡里硬塞了第二个主槽来放"项目主会话"，因为有段时间"项目主在界面上无处可去"。
- **现状**：已删除，不留过渡代码——`space/hub.html` 里只剩解释性注释（`:2247`、`:2359` 明确写「`projMain` 那种第二主槽不恢复」），没有构造与渲染代码。
- **为什么留档**：它是第 1 条的下游症状，而"再塞一个槽"是被用户否掉的路。留着这条，是为了让下一个人看到"项目主没地方放"时**先改卡片模型**，别再补第二个槽。

### 3. 旧账 `domains.json` 仍在读｜迁移未收口

- **现象**：`posts.json` 是唯一真值，但账本文件**还不存在**时，仍会去读旧声明册 `domains.json` 兜底。
- **证据**：`lib/core/identity.js:150-165` `dutiesFromLegacy()` → `readLegacyBook(config.domainsFile)`；入口在 `:179-183` 的 `dutiesOf()`（账本读得到就用账本，否则退回旧册），`:142-149` 的注释写明"升级窗口，不是第二真值"。
- **为什么会腐化**：**降级条件清楚、删除计划也写了，但删掉的日期没写死**。这类"临时兜底"最典型的结局是变成永久——只要还有一个人没跑迁移，就不敢删；而"还剩几个人没迁"这件事**没有任何地方在数**。它不是"两本账并存"（那种更严重），是"**一本账已经把另一本吃掉了，但尸体的手还没松**"。
- **演化方向**：给一个**可观测的收口判据**（例如 `doctor` 报"旧册里还有几条在任记录"），数字归零即可删 `dutiesFromLegacy` + `readLegacyBook`。判据要能被机器跑，不能靠"感觉差不多了"。

> 另：命令层现在只有 `/handoff` 还会间接触达旧册——它把「在线顶层会话 ∪ `dutiesOf()` 里的在岗会话」当作"已知会话"，旧册只在账本缺席或读不懂时进入这份名单。`/register`、`/retire`、`/deretire` 连同它们对 `declarations` / `registrations` 的读写都随首批移出公开版。

### 4（已收口）. 公理二与文案/实现不一致｜文档说谎

- **现象（当时）**：文档与回执长期写"交出**全部**岗位"，而公理二是"一个会话最多占**一个**未终结岗位"；`/retire` 的实现里也确实遍历了一个集合。
- **现状**：`/retire` 与那段 `ownedPostsInBook()` + `for (const row of domains)` 遍历随 1.0 首批删除；`/exit` 只处理**一个**岗位——裸命令遇到账本里同一会话占着多个岗时会拒绝并要你指定，`/exit <岗位>` 只退指定的那一个，`/status` 把冲突单独列出来。文案已统一成"交出它那个岗位"。
- **为什么留档**：防御性代码赚到了正确性，却在可读性上付了账——"既然要遍历，那就能有多个"这种反向推论已经害过人。**别再把"全部岗位"写回来。**

### 5. 体系借项目名存身｜隐式耦合

- **现象**：体系层岗位的 `project` 字段**也是一个项目名**，`postId` 的格式是 `<项目>:pN`——也就是说**体系必须"长得像一个项目"才能被存下来**。
- **证据**：真实账本里 `tixiweihu:p1` 的 `layer=system`、`name=system`，而 `project` 字段值仍是 `tixiweihu`；岗位键的组装在 `lib/adapters/dsh/state.js:454-457` 用 `<名>:system` / `<名>:main` 这一套**项目名拼接**的规则去查体系岗。
- **为什么会腐化**：`project` 这个字段承担了两个语义——"我属于哪个项目"和"我的键前缀是什么"。体系岗借用了后者却并不真有"所属项目"。一旦将来要支持**多个体系**或**体系不属于任何项目**，`project` 字段会立刻说不清；而所有按 `project` 分组的代码（GUI 卡片、绑定表、暂停的项目级判定）都会跟着错。
- **演化方向**：短期**明确写进文档**：体系岗的 `project` 只是键前缀，不表示归属；判定"这岗归哪一层"一律看 `layer`，**永不看 `project`**。长期若要支持多体系，`project` 需要与"键前缀"解耦。

### 6. 「这是不是体系」有三套判据，互不校验｜多真值 ＋ 名字即权限

- **现象**：同一个问题——"这个岗位 / 这个目录算不算体系"——在三个地方各答一次，判据互不相同，而且**谁也不读谁**。
- **证据**：

  | # | 判据 | 位置 | 回答方式 |
  | --- | --- | --- | --- |
  | 1 | 岗位名 → 层 | `lib/core/posts.js:109` `RESERVED_NAMES = { system:'system', main:'project' }`，配合 `:303 layerOfName()` | 岗位**叫 `system`** 就拿到体系层权限 |
  | 2 | 有没有 system 岗 | `lib/adapters/dsh/state.js:520` `isSystem: isSystemProject` | 账本里有未终结的 `<项目>:system` 岗 ⇒ 这个项目在界面上被当成"体系" |
  | 3 | cwd 有没有那个文件 | `lib/core/identity.js:221` `isSystemRoot = existsSync(dir/SYSTEM-OVERVIEW.md)` | 目录里放着 `SYSTEM-OVERVIEW.md` ⇒ 算体系根 |

- **为什么会腐化**：三套判据**会实际分叉**，不是理论担忧——
  - 目录里有 `SYSTEM-OVERVIEW.md`、但这个项目没开 `system` 岗 ⇒ 判据 3 说"是"，判据 2 说"不是"；
  - 开了 `system` 岗、但那个目录里没有该文件 ⇒ 判据 2 说"是"，判据 3 说"不是"；
  - 把岗位从 `system` 改名成别的 ⇒ **判据 1 直接改变了权限层**，而 2、3 完全不知情，也不会有任何告警。

  更根子的是判据 1 的性质：**名字即权限**。层级没有显式声明，它藏在岗位名的字符串里。改名是件看起来无害的事，在这里等于改权限。这类耦合最难发现，因为**代码里没有一行写着"名字决定权限"**——它是 `RESERVED_NAMES` 这张小表加上一次 `toLowerCase()` 查表造成的。
- **演化方向**：定一个**单一判据**。当前账本里 `layer` 已经是显式字段（建岗时 `primitives.js` 的 `openPost` 就写入 `post.layer`，`posts.js:449` 原样投影出来），应当以它为准；判据 1 退化为"**开岗时**从名字推默认 layer"的便利，落盘后一律读 `post.layer`、不再回查名字；判据 2 与 3 降级为**提示**（"这个目录看起来像体系根，要开体系岗吗"），不参与任何结构判定。配套在 `doctor` 里加一条**一致性检查**：三套判据结论不同的岗位 / 项目逐个列出，归零才算收口。

---

## 已知限制

1. **旧命令名一个都不在 1.0 里**：`/initialize` 拆成 `/project check|link|fill`；`/spawn` / `/newpost` 并进 `/handoff <岗位> --to new`；`/deretire` 没有替代（退役不是 1.0 的动作）。**公开命令面是 10 条**（`/desk` `/status` `/context` `/project` `/post` `/claim` `/duty` `/handoff` `/exit` `/terminate`），`/health` 报的也是这 10 条。
2. 旧账 **尚未剥离**：账本不存在或读不懂时，`dutiesOf()`（`lib/core/identity.js`）仍会退回读 `domains.json` 当升级窗口兜底；`/handoff` 的「已知会话」名单也因此可能包含旧册里的在岗会话。真值已经是 `posts.json`，这些读只是过渡期兼容。
3. ~~`/handoff --to new` 在首批里明确拒绝~~ **已实现（2026-11-17 起）**：先建会话、再提交归属，`① 新会话已创建 / ② 归属提交 / ③ 摘要投递` 分开回报；建会话失败 ⇒ 不动账本；提交失败 ⇒ 先查账，并提示复用已建好的会话。旧文档里"只支持已有会话"的说法作废。
4. 工具面 **12 个**、斜杠命令面 **10 条**：`board` 只有工具入口，**没有 `/board` 命令**；`withdraw_domain_message` / `list_domain_queue` 随「暂停」一起下线，1.0 没有替代品。
5. **旧退役标记不再是门禁**（2026-11-15 首批补修）：`retire.js` 只剩读（`retiredStateOf` / `isRetired`），
   命令侧与工具侧的两道闸已删除；谁能不能做什么只看**当前任职**（`authorityOf` → `canManage`）。
   历史状态文件里的 `retiredAt` / `retiredClearedAt` 字段仍然保留，用于 `/state` 的历史展示。
6. **本机维护能力只办一件事**：`recover-system-post` 只接受"既有（有过首任）、空缺、未终结的体系主岗"；
   普通 CLI 命令不接受 `--session human:local`。要代认领普通岗/项目主岗，用 `claim --to <会话>`（正常代认领，不走维护徽章）。
7. **部署目录优先**：如果实例配置了 `spaceDir`，工作台从该目录取文件。升级时同时更新自定义目录的静态资源，或改用包内资源。缺失文件三维图数据时，可用仓库的 `scripts/build-space-data.mjs` 生成数据。
8. `package.json` 的 `name` 是 `dsh-post-owner`，而**数据目录名仍是 `dsh-domain-bridge`**（`shared.js` 的 `PLUGIN`）：这是刻意保留的兼容，改它等于搬家，会让已有账本"消失"。换数据目录属于安装期动作。
9. **GUI 半（`lib/client.js`）可能运行在 `blob:dsh-app:` 文档里**：在这种文档中，相对 URL 会在**解析阶段**直接抛 `Failed to parse URL`（不是 404）。所有地址必须用 `location.origin` 拼成绝对地址——现有代码已经是这么写的，改它时别退回相对路径。
10. ~~`claim` 的 `targetSessionId` 还没拦保留 id~~ **已收口（2026-11-15 首批补修）**：`claim` 现在拒绝把岗位认给保留身份 `human:local`（含别的会话代认领时把它当目标），回 `AUTHORITY_DENIED` + `detail.reason:"target-is-reserved-identity"`，零写盘。判据在**原语层**（`claimPost`），不是只挡 CLI——工具与别的插件绕不过去。
