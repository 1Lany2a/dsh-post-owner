# dsh-post-owner

**岗位治理插件（1.0.0）**：把「谁占着哪个岗位」收成**五条原语 + 一本账**。它在 DSH 宿主里注册 11 个工具、10 条斜杠命令和一支 CLI，三个入口共用**同一份**判定与写盘代码。

> 一句话：**岗位（post）是实体，会话只是「谁现在占着它」；`state/posts.json` 是唯一真值，其它都是派生视图。**

## 这是什么

- **五条原语**：`post`（开岗）/ `claim`（认领）/ `handoff`（交接）/ `release`（退役）/ `terminate`（终结）。语义只有一份实现：`lib/core/primitives.js`。
- **一本账**：`state/posts.json`（`schemaVersion: 2`）是唯一真值。工具、命令、CLI 都只通过 `lib/core/posts.js` 的 `transact()` 这一个入口改它——读、校验、写在同一互斥区间里完成。
- **身份只认宿主注入**：调用者身份取宿主的 `exec.agent.id`（`lib/core/identity.js` 的 `hostIdentity()`）。参数里的 `targetSessionId` / `toSessionId` / `session` **永远是「目标」，不是身份**；参数里塞进来那些"看起来像身份"的字段不参与判定，回执会加一句 `identityNote` 说明已忽略。
- **没有 `force`**：五条原语都不声明、也不读 `force`。代操作（代认领 / 代交接 / 代退役 / 终结）一律走权限判定。

## 安装

```bash
dsh plugin --profile <profile> add link:<package-dir>
```

dsh 会应用包内的 `cordis.patch.yml`（入口 `lib/bridge.js`）。装完重启 dsh（或重开窗口）生效。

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

**派生视图**：`state/board.json`（`schemaVersion: 1`，含 `generatedAt` / `posts[]` / `counts{total,staffed,vacant,terminated}` / `recent[]` 最近 20 条事件摘要），由 `board` 工具按账本 + 事件流重建，随时可丢可重建。**今天没有「待投通知队列」**：`state/board-outbox.jsonl` 那条链路已在 2026-11-06（F6）整体移除，因为它从来没有生产者（`publishBoard` / `drainBoard` 生产零调用、那个文件一次都没被创建过）。真正在用的通知路径是 `handoff-notice.js` 的**当场投递**，它失败时留 pending，但**当前版本没有重投者**——也就是说目标离线时那条通知就是丢了，别把它当可靠队列。要恢复排队能力，得先有真正的重投者（启动扫 + 定时扫 + 租约），那是独立的一步。

## 五条原语

入参以 `lib/core/tools-v2.js` 的声明为准。**五条的入参形状并不统一**，别照着一条推另一条：

| 原语 | 语义 | 入参 | 常见拒绝码 |
| --- | --- | --- | --- |
| `post` | 开一个**空岗**（还没有负责人） | `{name, project?, note?, confirmReuseName?, operationId?}` | `AUTHORITY_DENIED`（无覆盖项目的权限；推不出 project 时 `detail.reason:"project-required"`）、`POST_ALREADY_OCCUPIED`（`name` 已被在用岗位占用，`detail.reason:"name-taken"`）、`BOOTSTRAP_NOTE_REQUIRED`、`POST_NOT_FOUND`（名字不合法，`detail.reason:"invalid-args"`） |
| `claim` | 把当前**空着**的岗位领到某个会话名下 | `{postId?, name?, project?, targetSessionId?, expectedRevision?, operationId?}` | `POST_NOT_FOUND`、`POST_TERMINATED`、`POST_ALREADY_OCCUPIED`（`detail.reason:"occupied"`）、`SESSION_ALREADY_ASSIGNED`（目标会话已有岗，`detail.reason:"session-busy"`）、`HANDOFF_PENDING`、`REVISION_CONFLICT`、`AUTHORITY_DENIED`（代认领越权，`detail.reason:"authority"`）、`OPERATION_DUPLICATED` |
| `handoff` | 同一把锁里**换人**，岗位状态不变（仍 `staffed`） | `{postId?, name?, project?, toSessionId, reason?, expectedRevision?, operationId?}` | `HANDOFF_PENDING`（无 `toSessionId` 时 `detail.reason:"invalid-args"`）、`POST_VACANT`、`POST_TERMINATED`、`SESSION_ALREADY_ASSIGNED`（`detail.reason:"same-owner"`）、`HANDOFF_EXPIRED`、`REVISION_CONFLICT`、`AUTHORITY_DENIED` |
| `release` | 交出**自己那个**岗位，岗位留成空岗，会话继续存在 | `{postId?, operationId?}` — **只有这两项**；不传 `postId` ＝ 交出自己持有的岗 | `AUTHORITY_DENIED`（自己无岗时 `detail.reason:"no-post-held"`；既不是负责人又无覆盖权限时 `detail.reason:"authority"`；岗位本来空着时 `detail.reason:"post-vacant"`）、`POST_NOT_FOUND`、`POST_TERMINATED` |
| `terminate` | 把一个**空岗**变成墓碑：名字退出活跃集合，`postId` 永不复用 | `{postId?}` 或 `{name?, project?}`，外加 `{note?, expectedRevision?, operationId?}` | `POST_ALREADY_OCCUPIED`（还有负责人，先 `release`）、`POST_TERMINATED`、`POST_NOT_FOUND`、`AUTHORITY_DENIED`（岗位负责人不能终结；跨项目终结 `detail.reason:"cross-project"`）、`REVISION_CONFLICT` |

- `project` 不给时取**调用者 cwd 的目录名（小写）**；取不到就先要求显式传 `project`，**不拿 cwd 猜项目**，也不让 cwd 参与权限判定。
- `operationId` 是幂等键：同一个键再提交**回放上次回执**，不重新执行。
- `expectedRevision` 是乐观锁：岗位当前 `revision` 对不上就回 `REVISION_CONFLICT`。

## 工具面（11 个）

`lib/bridge.js` 只注册这 11 个（顺序即注册顺序）：

| 工具 | 面 | 作用 |
| --- | --- | --- |
| `post` / `claim` / `handoff` / `release` / `terminate` | 治理 | 五条原语，见上表 |
| `board` | 治理（只读） | 返回岗位表（三态）、计数与最近事件摘要；`refresh:true` 先按账本重建 `board.json` 再读。**任何会话都能看**（含无岗 / 已退役） |
| `send` | 通讯 | 把消息投给一个岗位或会话。身份只认宿主，**没有 `force`**；目标离线时如实报不可达 |
| `create_domain_session` | 运行 | 开一个新的顶层会话并把开工任务排进去 |
| `list_models` | 模型分派 | 列出宿主可路由的模型目录（只读） |
| `set_model` | 模型分派 | 改某个会话的模型，下一轮请求生效 |
| `set_default_model` | 模型分派 | 显式改全局默认模型（不恢复） |

旧的域时代工具面（`list_domain_sessions` / `release_domain` / `post_domain` / `list_domain_owners` 等）在 1.0 下线；`withdraw_domain_message` 与 `list_domain_queue` 是随「暂停」一起消失的能力，**没有 1.0 替代**。

## 斜杠命令

`lib/adapters/dsh/commands.js` 注册 10 条命令。命令体**只做编排**：转调同一份工具/原语实现，没有第二套逻辑。
十条都是**正常入口**，没有主次、也没有"过时"标签——回执里不会出现任何废弃横幅。

| 命令 | 作用 |
| --- | --- |
| `/register [domain <名> \| project]` | 认领岗位（走 `claim` 原语）：体系主 / 项目主 / 岗位负责人 |
| `/initialize [check]` | 生成 / 补全项目骨架（`PROJECT.md`、`KNOWLEDGE.md`、日志与提案目录等）——**只补缺失、绝不覆盖**；带 `check` 只报告、不写盘 |
| `/handoff [...]` | 交接编排：先试岗位层（换人走 `handoff` 原语），再走建会话 + 投交接卡 |
| `/post` | 开一个空岗 |
| `/spawn` | 为一个空岗**新建会话并代它认领**（三步：校验岗位 → 建会话 → `claim({targetSessionId})`；第 ③ 步失败会保留会话并明写"没给出去"） |
| `/newpost` | **`/spawn` 的别名**（保留旧名，同一份实现）：为一个空岗新建会话并代它认领 |
| `/unpost` | 终结一个空岗（走 `terminate` 原语，写墓碑） |
| `/release` | 交出一个岗位（会话继续） |
| `/retire` | 结束本会话任职：交出全部岗位 + 写退役判据 |
| `/deretire` | 主会话专用：代指定会话退役 |

### 历史对照（旧笔记 / 老文档里的写法）

这张表**只给翻旧账用**：看到老笔记里写着某个熟悉的说法、想知道它现在对应哪条命令时查一眼。
它不再出现在任何回执或菜单里——正常干活不需要读它。

| 老的叫法 | 现在的入口 | 一句话差别 |
| --- | --- | --- |
| "注册" / "认领" | `claim`（斜杠 `/register`、工具 `claim`） | 三层（system / project / domain）统一走 `claim`；账本里没这个岗就先 `post` 开岗 |
| "暂停" / "恢复" / "全部暂停" | **不存在**（1.0 下线，无替代） | 岗位只有三态：在岗 / 空缺 / 已终结 |
| "交接后顺手退役前任" | 分两步：`/handoff` 建接任者，再 `/retire` | 建会话不记账、也不替任何人退役 |
| "建会话时顺手认领"（`claim:true`） | `create_domain_session` 建会话 → 新会话里 `claim` | 建会话只管"把会话建出来"，岗位归属只看账本 |
| "退役" | `release`（原语）/ `/release`（自己）/ `/retire`（整段任职）/ `/deretire`（代别人） | 一个岗 vs 一段任职 vs 代操作，三种粒度分开 |
| "终结" | `terminate`（原语）/ `/unpost`（斜杠） | 只终结**空岗**；有负责人的岗要先 `release` |
| "在任声明册" / `domains.json` | **不存在**（1.0 断账） | 唯一真值是 `state/posts.json` |

## CLI

命令行接的是**同一套**原语与锁，不碰账本格式，也不自己实现原子写：

```bash
node bin/post-owner.mjs <status|post|claim|handoff|release|terminate|doctor|backup|repair|migrate> [--flags]
```

| flag | 说明 |
| --- | --- |
| `--state-dir <dir>` | 账本目录（缺省：`DSH_POST_OWNER_STATE_DIR` → `<home>/state`） |
| `--session <sessionId>` | 操作者身份。**写命令必填**；`status` / `doctor` / `backup` / `repair` / `migrate` 不需要 |
| `--post <postId>` | 岗位 id（`项目:p序号`） |
| `--name <name>` | 岗位名（与 `--post` 二选一） |
| `--project <project>` | 项目名（裸名消歧 / 开岗必填或可推） |
| `--to <sessionId>` | `handoff` 的接任会话 |
| `--note <text>` | 开岗说明 / 终结说明 |
| `--reason <text>` | `handoff` 原因 |
| `--operation-id <op>` | 幂等键（重试请带同一个） |
| `--expected-revision <n>` | 乐观锁 |
| `--confirm-reuse-name` | 同项目里有同名墓碑时确认新建 |
| `--json` | 只输出 JSON（默认就是 JSON） |
| `--domains <path>` / `--apply` / `--confirm YES-MIGRATE` | `migrate` 专用：旧账路径 / 真写盘 / 写盘确认口令 |
| `--target <dir>` / `--yes` | `backup` 备份目标 / `repair` 确认执行 |

退出码：`0` 成功；`1` 被拒（回执里的 `code` 说明原因）；`2` 用法错误（未写盘）。CLI 的 `--session` 只回答「我以谁的身份做」；**能不能做由账本里的岗位推导**，无岗 / 越权 / 跨项目照样被拒。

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
- 失败：`ok:false` + 固定 `code` + 人话 `message`；`detail.reason` 写真正原因。

`code` 只用固定码表（`posts.js` 的 `CODES`，**不许自造新码**）：

| code | 含义 |
| --- | --- |
| `POST_NOT_FOUND` | 岗位不存在；参数里的名字不合法也复用这个码 |
| `POST_TERMINATED` | 岗位已终结（墓碑还在，`postId` 不复用） |
| `POST_VACANT` | 空岗没有可交接的人（`detail.reason:"post-vacant"`） |
| `POST_ALREADY_OCCUPIED` | 岗位已有负责人（换人请走 `handoff`） |
| `SESSION_ALREADY_ASSIGNED` | 该会话已占着另一个岗位（一个会话最多一个岗） |
| `AUTHORITY_DENIED` | 权限不覆盖 / 拿不到身份 / 推不出项目 / 自己无岗 |
| `HANDOFF_PENDING` / `HANDOFF_EXPIRED` | 有进行中的交接窗口 / 窗口已过期 |
| `REVISION_CONFLICT` | 乐观锁版本对不上 |
| `OPERATION_DUPLICATED` | 同一个 `operationId` 已经用过（通常回放上次回执） |
| `BOOTSTRAP_NOTE_REQUIRED` | 空账本开第一个 system 岗必须带 `note` |
| `LEDGER_CORRUPTED` | 账本读不懂 / 写不进去 |
| `SCHEMA_TOO_NEW` | `schemaVersion` 比本插件认识的新，拒绝解析 |

参数类错误（缺 `project` / 缺操作人 / 引用为空）也复用最接近的前置条件码，真正原因写在 `detail.reason`，常见值：`no-actor` / `invalid-args` / `project-required` / `authority` / `occupied` / `session-busy` / `cross-project`。

## 安全边界

- **判定读账本，不读回执**：权限、归属、状态一律从 `posts.json` 现算（`authorityOf` / `coversPost` / `coversProject`），调用方自己说什么不算数。
- **拒绝路径零业务写盘**：确定性拒绝在 `transact()` 拿到锁**之前**返回——不写账本、不写事件流，连状态目录都不会被创建。
- **安全日志是证据，不是主流程**：只在 `state/security.jsonl` 记三类事件（`deny` 拒绝 / `privilege` 特权动作 / `integrity` 完整性告警），且只在 state 目录**已存在**时写；`securityLog:false` 可整族关掉。写安全日志失败**不会**把一次成功的原语变成失败，也不会把一次拒绝变成异常。
- **不硬编码凭据**：插件不读、不写、不打印任何凭据或密钥；所有路径运行期解析，包里没有本机绝对路径。

## 目录结构

```
lib/core/primitives.js       五条原语的唯一实现（全部权限语义在这里）
lib/core/posts.js            账本读写 / 跨进程锁 / 原子写 / 版本闸 / 幂等 / 回执
lib/core/board.js            告示板派生视图（**只有派生视图**，不含任何队列）
lib/core/project-resolver.js 路径 → 项目身份的唯一解析入口（绑定优先 / cwd 兜底）
lib/adapters/dsh/tools-v2.js 五条原语 + board 的宿主工具面
lib/adapters/dsh/commands.js 斜杠命令（只编排）
lib/adapters/dsh/menu.js     命令菜单（一级目录 + 二级参数）
lib/adapters/dsh/hub.js      工作台静态页服务
lib/bridge.js                插件注册入口（工具 / 命令 / 路由）
bin/post-owner.mjs           CLI（复用同一套原语）
state/                       运行期数据，默认不随包发布
```

## 已知限制

1. `/initialize` **只补缺失、绝不覆盖**已有内容；带 `check` 时只报告、一个字节都不写。
2. 旧账 **尚未剥离**：`domains.json` / `registry.json` 在部分命令里仍被读（`/register`、`/retire`、`/handoff` 的身份摘要与目标解析走 `declarations` / `registrations`），`/deretire` 仍会顺手写一条旧账墓碑。真值已经是 `posts.json`，这些读只是过渡期兼容。**`/newpost` 已改读 `posts.json`**（1.0：判据必须落在唯一真值上），所以全新安装没有旧账也能用它。
3. `/handoff target=new`（以及 `target=<会话id>`）在 1.0 里**明确拒绝**：换届接线未完成，回执写清「不会改身份」——宁可说不做，也不假绿。
4. 工具面是 11 个，**斜杠命令面是 10 条**（2026-11-09 新增 `/spawn`，`/newpost` 留作别名）：`board` 只有工具入口，没有 `/board`；`withdraw_domain_message` / `list_domain_queue` 随「暂停」一起下线，1.0 没有替代品。
5. **GUI 工作台（`space/`）不在发布包里**：`/api/<plugin>/hub` 等静态路由仍会注册，但 `space/` 没列进 `files`，从 npm 装出来的副本上那几条路由会 404。工作台由独立仓库维护，岗位治理主线与五条原语不依赖它。
6. `package.json` 的 `name` 是 `dsh-post-owner`，而**数据目录名仍是 `dsh-domain-bridge`**（`shared.js` 的 `PLUGIN`）：这是刻意保留的兼容，改它等于搬家，会让已有账本"消失"。换数据目录属于安装期动作。
7. **GUI 半（`lib/client.js`）可能运行在 `blob:dsh-app:` 文档里**：在这种文档中，相对 URL 会在**解析阶段**直接抛 `Failed to parse URL`（不是 404）。所有地址必须用 `location.origin` 拼成绝对地址——现有代码已经是这么写的，改它时别退回相对路径。
