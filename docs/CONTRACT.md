# CONTRACT.md — GUI ↔ 插件契约冻结（施工卡 T0）

> 依据：`dsh-domain-bridge@0.8.19` 源码 + 本机部署实测，2026-11-02。
> 本文件是 **T15（GUI 适配）的输入**，也是 v1.0.0 重构期间「不许无声改语义」的依据。
> 冲突时以 `D:\xiangmu\_pages\体系重构-SPEC.md` 为准；本文件记录的是**现状事实**。

---

## 0. 一句话

`/api/dsh-domain-bridge/*` 下的路由与 JSON 字段是**跨仓契约**：GUI 在插件之外独立维护。
v1.0.0 只允许**新增字段**与**本文件 §4 列出的改名/删除**，其余一律按「只加不改」处理。

---

## 1. 消费者清单（谁在读）

| # | 消费者 | 位置 | 读什么 | 备注 |
|---|---|---|---|---|
| A | **生产 GUI（用户真正看到的）** | `C:\Users\ilanyaa\.dsh\dsh-domain-bridge\space\hub.html`（126,667 B，2026-10-29） | `GET /state` + `postMessage` → 宿主客户端 | 有「岗位槽 / 墓碑 / 认领 / 填入」全套交互；会 **dispatch 命令** |
| B | 仓库自带回退 GUI | `plugins/dsh-domain-bridge/space/hub.html`（72,471 B） | `GET /state`（只读展示） | 只**复制**命令、不 dispatch；比 A 旧一版，二者**未同步**（见 R1） |
| C | 拓扑 / 三维网络 | `space/topology.html`、`space/network.html` | **不读 `/state`**：读 `space.data.js` / `space.json` 静态快照 | 与岗位账本无耦合，本轮不动 |
| D | 宿主客户端插件 | `lib/client.js` | `GET /ui-open`（每 3 s 轮询）；接收 A 的 `invoke-command`，按 `HUB_INVOKE` 执行 `/cmd` | 自动切前台、换届面板、命令菜单 |
| E | 宿主 HTTP 路由 | `lib/core/menu.js` | `/health` `/menu` `/run` `/state` `/ui-open` `/handoff-wizard{,/data,/run}` | 全部 local-only；`/run` 是唯一写端点 |

GUI 位置优先级（`lib/core/hub.js` `hubDirOf`）：`config.spaceDir` → `<home>/space` → 包内 `space/` → `''`。
**当前命中的是 ②**，所以 A 才是生产契约；B 只在 npm 装包（包里没有 `space/`）或换机首启时顶上。

---

## 2. `/state` 契约（唯一数据面）

`GET /api/dsh-domain-bridge/state?sessionId=<可选>` → `buildStateSnapshot()`（`lib/core/state.js:353`）。
只读、零写盘、不唤醒任何人。

### 2.1 顶层字段

| 字段 | 类型 | 现有语义 | 谁在读 | v1.0.0 处置 |
|---|---|---|---|---|
| `ok` | boolean | 恒 `true`（读失败也回 `ok:true` + warnings） | A、B | 保留 |
| `plugin` | string | 插件版本（`VERSION`） | A（页脚）、B | 保留 |
| `generatedAt` | ISO string | 快照生成时刻 | A、B | 保留 |
| `reads` | object | `{domainsFile, stateDir?, indexFile}` 真正读过的路径 | 无（GUI 不读） | 改为 `{postsFile, stateDir?, indexFile}` |
| `posts` | array | **派生**的三态岗位段（status 由 owners 条目 + 墓碑推出） | **无（A/B 都不读）** | **语义升级为账本真值**（见 §2.6，T15 改读它） |
| `postsCounts` | object | `{total, staffed, vacant, terminated}` | 无 | 保留（随 `posts` 一起被读） |
| `freshness` | object | `{indexAt, domainsMtime}` | 无 | `domainsMtime` → `postsMtime` |
| `totals` | object | 12 个计数，含 `paused` / `retiredCount` / `pausedCount` | B 仅用 `totals.live` 等少数；A 不读 | **删 `paused*`**（T12）；`domains`→`posts` |
| `systems` | array | 体系主会话行（`sessionRow`） | A、B | 保留 |
| `projects` | array | 项目卡（含 `domains[]` 岗位行） | A、B | 保留；`domains[]` 语义改为「该项目的岗位」 |
| `sessions` | array | 全部会话行（注册册 + 岗位合并） | A、B | 保留（字段见 §2.2） |
| `history` | array | **session 级暂停记录**集合（G-06 起分 `kind:'retired'\|'paused'`） | A、B | **T12 后语义更换**：改为「交出/终结留痕」（见 R5） |
| `historyCounts` | object | `{total, retired, paused}` | 无（A 自己算） | 保留 `{total, released, terminated}` |
| `records` | object | `{handoff, changelog, projectlog, projectlogProject, index, domains}` 绝对路径或 null | A、B | `domains` → `posts` |
| `domainState` | object | 目前只有 `{terminated[], terminatedCount}`（墓碑） | A（空缺槽） | 保留，字段改名随 §2.5 |
| `uiOpen` | object\|null | 最近一条「界面该切到这条新会话」请求 | 无（client 走独立路由） | 保留 |
| `caller` | object | `{cwd, project}` | 无 | 保留 |
| `warnings` | string[] | 降级提示（读不懂册子、坏队列行…） | 无（CLI/人读） | 保留，措辞随新词表 |

### 2.2 `sessions[]`（A 的会话片）

| 字段 | 类型 | 语义 | v1.0.0 |
|---|---|---|---|
| `id` | string | 完整 sessionId | 保留 |
| `short` | string | 短号（`session-xxxxxxxx`） | 保留 |
| `layer` | `'system'\|'project'\|'domain'` | 身份层 | 保留 |
| `key` | string | 岗位键 / 注册键 | 保留（值改由 `postId` 派生） |
| `project` / `domain` | string | 归属项目 / 岗位名 | 保留 |
| `online` | boolean | 宿主里是否有活 Agent | 保留 |
| `paused` | boolean | 四级暂停 OR 叠加后的有效状态 | **T12 删除** |
| `pausedScopes` / `pausedByScopes` | array | 哪几级被按下、谁按的 | **T12 删除** |
| `pending` | number | 该会话/岗位键的待投消息数 | 保留 |
| `model` | string | 模型标注 | 保留 |
| `lastActivity` | number\|null | 索引里的 `lastActivity` | 保留 |
| `title` / `titleSource` | string | 会话标题 | 保留 |
| `postState` | — | **新增**：`staffed\|vacant\|terminated` | T2 起提供 |

### 2.3 `projects[]` 与 `projects[].domains[]`

| 字段 | 类型 | 语义 | v1.0.0 |
|---|---|---|---|
| `name` | string | 项目名（= `postId` 前缀，**不是实体**） | 保留 |
| `isSystem` | boolean | 是否有 `<项目>:system` | 保留 |
| `system` | object\|null | `{key, sessionId, short}` | 保留 |
| `main` | object\|null | `{key, sessionId, short, online, paused, since, note, pending}` | 保留（`paused` 删） |
| `domains[]` | array | `{key, domain, sessionId, short, online, paused, pending, since, note, lastActivity}` | 保留（`paused` 删，**加 `postId`/`state`**） |
| `adoption` | `'system'\|'adopted'\|'adopted-offline'\|'unregistered'` | 接入状态 | 保留 |
| `group` | string | 分组（体系 / 已接入 / 未接入） | 保留 |
| `root` / `hasProjectFile` / `sources` / `nested` | mixed | 项目根线索 | 保留 |
| `current` | boolean | 是否调用方 cwd 所在项目 | 保留 |

### 2.4 `history[]`（A 的「停用台账」）

| 字段 | 语义 | v1.0.0 |
|---|---|---|
| `sessionId` / `short` | 目标会话 | 保留 |
| `retiredAt` | **记录落盘时间**（不是判定时间） | 改名 `releasedAt`（T2 起双写，T15 切） |
| `pausedAt` / `pausedBy` / `note` | 暂停留痕 | **T12 删除** |
| `kind` | `'retired'\|'paused'` | 改为 `'released'\|'terminated'` |
| `kindSource` / `inBook` / `bookSource` / `retirementEvidence` | 判据来源 | 保留（改名随账本） |
| `project` / `key` / `domain` / `projectSource` | 结构化归属 | 保留 |
| `dutyConflict` / `dutyMatches` / `dutyDomainKey` | 两本账分叉告警 | **删除**（只有一本账了） |
| `title` / `titleSource` | 标题 | 保留 |

### 2.5 `domainState.terminated[]`（墓碑 → 空缺槽）

A 只读 `key` 与 `terminatedAt`（`hub.html:1929-1935`）；条目现有形状
`{key, scope:'domain', terminatedAt, terminatedBy, pausedWhenTerminated, pending, state}`。
v1.0.0：`pausedWhenTerminated` 删；其余保留；`state` 恒 `'terminated'`。

### 2.6 `posts[]`（v1.0.0 的新契约落点，当前无人读）

现在由 `state.js:781-837` 从 owners 条目派生：

```
{ key, inBook, project, domain, state:'staffed|vacant|terminated', sessionId,
  since, createdAt, createdBy, postNote, vacatedAt, vacatedBy,
  hasPostRecord, terminatedAt, terminatedBy }
```

v1.0.0 必须改为**账本 `state/posts.json` 的直接投影**，并新增：

| 新字段 | 语义 |
|---|---|
| `postId` | 永久身份（`<project>:p<n>` 或 `<project>:<name>`，见 §3.1 SPEC） |
| `name` | 可改的名字（只在活跃集合里唯一） |
| `layer` | `'system'\|'project'\|'domain'` |
| `revision` | 乐观锁版本 |
| `pendingHandoff` | `null` 或 `{to, by, startedAt, expiresAt}` |
| `history` | 历任链（`[{sessionId, from, to, reason, operationId}]`） |

**T15 必须把 A 的 `mapState` 从「`projects[].domains[]` + `domainState.terminated`」改为「`posts[]` 为准」**，
否则「空岗 / 已终结 / 历任」在新账本下会显示不全（现在的 `domains[]` 只有「在册且有人」的行）。

---

## 3. 命令面

### 3.1 已注册的斜杠命令（`lib/core/commands.js` `buildCommandDefs`，9 条）

`/register` `/initialize` `/handoff` `/retire` `/release`
`/post` `/newpost` `/unpost` `/deretire`

（`buildCommandDefs` 返回数组逐条点名这 9 个。`/pause` `/resume` `/pause-all` 已随 T12 删除。
`/register` `/newpost` `/unpost` `/retire` `/deretire` 在 1.0 是**别名**：`COMMAND_ALIASES`（同文件）
一张表经 `applyCommandAliases` 套上去，回执头部带「已废弃 → 请改用 X」横幅，命令本身仍可用。）

### 3.2 GUI 会 dispatch 的命令（经 `postMessage` → `client.js` → `/run`）

生产 GUI 白名单 `HUB_UI`（`hub.html:2101`，9 条）：
`/handoff` `/pause` `/resume` `/retire` `/register` `/pause-all` `/post` `/newpost` `/unpost`

`client.js` 侧 `HUB_INVOKE`（`client.js:2444-2456`，12 条）：
`/handoff` `/pause` `/resume` `/retire` `/release` `/register` `/pause-all` `/post` `/newpost` `/unpost`

（T12 后需同步：`/pause` `/pause-all` 已删；**实测 2026-11-02**：该对象只剩 8 条 —— `/handoff` `/resume` `/retire` `/release` `/register` `/post` `/newpost` `/unpost`，`/resume` 仍在映射里但命令层已不注册。上一行「12 条」是 T12 前的旧记账。）

调用形状（`hub.html:2119-2128`）：

```js
{ source:'dsh-domain-bridge-hub', type:'invoke-command',
  cmd:'/post', key:'proj:docs', sessionId:'session-…', reqId:'hq…', input:'proj:docs' }
```

`input` 非空 ⇒ client 直接执行 `/cmd <input>`（不弹面板）；`input` 空 ⇒ 打开面板/菜单。
回执：`{ source:'dsh-domain-bridge-client', type:'invoke-result', reqId, ok, text }`；
另有 `type:'sessions-result'`（认领面板要完整会话列表）与 `type:'list-sessions'`（反向查询）。

GUI 实际发出的 `input` 形状（`hub.html:2227-2292`）：

| 动作 | cmd | input | 目标 sessionId |
|---|---|---|---|
| 新建空岗 | `/post` | `项目:岗位` | 调用方 |
| 现有会话认领空岗 | `/register` | `domain <岗位名>` | 被认领会话 |
| 新建会话并认领 | `/register` | `domain <岗位名>` | 新会话 |
| 终结空岗 | `/unpost` | `项目:岗位` | 调用方 |
| 新岗位（预留） | `/newpost` | `项目:岗位` | 调用方 |
| 退役会话 | `/retire` | 空 | 该会话 |

其余按钮走 `data-cmd` 的**复制**语义（不执行），例如 `/handoff <岗位键>`、`/retire`、`/adopt <项目> --dry-run`。

### 3.3 菜单选项 → `/run` 的形状

`POST /run {command, sessionId, input}`（`menu.js:846-866`）。`command` 是不带 `/` 的命令名，
`input` 是斜杠命令后面的原始尾巴（例如 `domain misas:asr`）。菜单 id 与 `rawInput` **必须一致**，
因为点击是把 id 原样拼成 `/release <岗位键>` 再交给宿主执行。

### 3.4 v1.0.0 命令映射（T15 依据）

| 旧命令 | 新归属 | 说明 |
|---|---|---|
| `/post` | **保留** | = 五原语 `post`（开空岗） |
| `/register ... domain <名>` | 改为 `/claim` | 认领空岗（`claim`）。`/register` 仅保留 `system\|project` 两档 |
| `/handoff` | **保留** | 五原语 `handoff`（同一把锁里换人） |
| `/retire` | 改为 `/release` | = 交出**唯一**那个岗；「退役」不再是动作 |
| `/release` | **保留** | 同上（`/retire` 作为别名保留一个版本，提示改口） |
| `/unpost` | 改为 `/terminate` | 空岗 → 已终结（墓碑）；要求岗位为空 + authority |
| `/newpost` | **删除** | 「预留空岗」= 直接 `/post`，第二原语不成立 |
| `/deretire` | **删除** | 「复业」= 认领空岗，不需要解除标记 |
| `/pause` `/resume` `/pause-all` | **删除**（T12） | 政策轴整族移除 |
| `/initialize` | **保留** | 运行骨架，与岗位无关 |
| `/adopt` | **现状即不存在** | GUI 的「接入」复制一条未注册命令（见 R7） |

---

## 4. 「只加不改」条款

1. **允许新增**：任何字段、任何新路由。GUI 对未知字段必须继续无视。
2. **允许按 §4.1 映射改名**：旧名与新名**双写一个版本**（T2→T15 期间），T15 切完再删旧名。
3. **不允许**：删掉 GUI 仍在读的字段而不给过渡期；同一字段名改变语义。
4. **不允许**：改 `/state` 的 `ok/generatedAt/plugin` 三件套语义（GUI 的存活判据就是 `ok===true`）。
5. `/run` 与 `/menu` 的请求/响应外壳（`{ok, kind, text}`）冻结。
6. 路由路径与 MIME 类型冻结（`hub.js` 白名单 7 个名字；`text/css` 必须严格，否则整份样式被丢）。

### 4.1 改名/删除总表（过渡期双写）

| 旧 | 新 | 生效卡 |
|---|---|---|
| `reads.domainsFile` | `reads.postsFile` | T2 |
| `freshness.domainsMtime` | `freshness.postsMtime` | T2 |
| `records.domains` | `records.posts` | T2 |
| `totals.domains` | `totals.posts` | T2 |
| `history[].retiredAt` | `history[].releasedAt` | T2 |
| `history[].kind: retired\|paused` | `released\|terminated` | T2/T12 |
| `history[].{pausedAt,pausedBy,duty*}` | 删除 | T12 |
| `sessions[].paused` / `pausedScopes` / `pausedByScopes` | 删除 | T12 |
| `projects[].main.paused` / `domains[].paused` | 删除 | T12 |
| `totals.{paused,retiredCount,pausedCount}` | 删除 | T12 |
| `domainState.terminated[].pausedWhenTerminated` | 删除 | T12 |
| `posts[].key` | `posts[].postId` + `posts[].name` | T2 |
| `posts[].inBook` / `hasPostRecord` | 删除（账本即真值） | T2 |

---

### 4.2 审计事件纪律：**只写不改、不许补造**（2026-11-02 体系主裁决）

账本（`state/ledger/YYYY-MM-DD.jsonl`、`state/security.jsonl`）是**证据**，不是叙事。

1. **事件只在调用当时产生**。写入点在工具/命令收口里（`tools.js` / `commands.js` → `ledger.js`），
   没有第二条写入口。
2. **事后不得补造**。不许为了"让账本好看/对得上"手写一行事件；不许把缺失的调用"补记"成已发生。
   一旦允许补造，账本就从证据退化成叙事，之后任何一次"查不到"都不能再当结论用。
3. **事后不得改写**。只增不改；要纠正就在新事件里写明纠正关系（`operationId` 串起来），不回头改旧行。
4. **缺失就如实说缺失**——报告与文档里必须写成：
   「**该次调用未留痕**，原因：<X>，起始版本：<Y>」，
   而不是含糊成"应该有/我查一下"。
   实例（2026-11-02）：12:07 那次 `send` 未留痕，原因＝注册名改成 `send` 后没进 `WRITE_TOOLS`，
   起始版本＝修复合入（`WRITE_TOOLS` 换成 1.0 的 9 个写工具）之后。
5. **"改了"分三层，报结论要写清是哪一层**：① 磁盘绿（文件改了）／② 测试绿（测的是磁盘代码）／
   ③ 进程在跑（活进程真的按新代码行为）。①② **不等于** ③——插件代码只在宿主加载 profile 时进内存。
   要断言实时效果，必须给真机证据（账本行+traceId / 真回执 / 真实文件前后哈希），
   或明写「**重启后生效，尚未在活进程验证**」。待验清单见 `docs/重启后待验.md`。
6. **多行 JS 一律写 `.mjs` 落盘再 `node file.mjs`**（2026-11-02 定）。`node -e` 只允许
   **单行、纯 ASCII、无引号嵌套**。这不是风格：PowerShell 对引号/中文/括号的处理会让 `-e` 随机崩，
   本轮为此翻车 5 次（改代码切片、诊断脚本各中招）。环境事实——写成规矩比记住它管用。

---

### 4.3 宁可拒绝，不可假绿（2026-11-02 体系主裁决）

**回执是这套体系里唯一的"结论面"。** 一旦绿话可以是假的，所有"看回执判断"的纪律全部失效。

1. **不能用"间接信号"当"已发生"的证据**。判据必须是**真值面上的变化**：
   账本里的 `ownerSessionId`、`claim.written === true`、`handoffPost` 的回执——不是 `outcome` 字段的某个字符串。
2. **接线未完成时，明确拒绝**，不要保留一条"看起来能用、实际不改身份"的旧路径。
   拒绝文案必须说清三件事：**为什么拒**、**本命令做了什么**（通常是什么都没做）、**替代入口是什么**。
3. **危险动作要单独拦**。例：`/handoff target=new` 的 `retire=now` 会在"没换人"时执行 `retireSelf`，
   把岗位变成空岗 ⇒ 必须在执行退役**之前**就被拒绝（钉子：`tool-surface-text` T6 扫源码锚点）。
4. **假绿比报错危险**：报错会有人去查，假绿不会。所以宁可让用户看到一条红，也不要看到一条假的绿。

实例（2026-11-02，已修）：`/handoff target=new` 的 `ownerChanged` 判据是
`created.claim.outcome !== 'conflict'`；断账后 `outcome` 恒为 `'deprecated'` ⇒ **恒真** ⇒
打印「在任身份已转给新会话」而账本一个字节没变。修法：判据改 `claim.written === true`；
该路径在正式接线前**整体拒绝**；钉子 `tool-surface-text` T5/T6 盯住这两点。

---

## 5. 风险与未决（送体系主；SPEC §7 停止点 6 的输入）

| # | 风险 | 证据 | 建议 |
|---|---|---|---|
| R1 | **两份 GUI 不同步**：生产 126 KB（会 dispatch）/ 仓库 72 KB（只复制）。改 `space/` 不会改到用户看到的页面 | `hubDirOf` 优先 `<home>/space`；`hub.test.mjs` 只测路由，不测内容 | T15 明确「改部署副本为准」，并在 T16 把仓库副本同步成同一版 |
| R2 | **GUI 有「兼任」交互，与新公理二（一个会话最多一个岗位）直接冲突** | `hub.html:684, 966-1000, 1917`：`extraDomains`、「兼任 · 另挂 X」、「释放该会话持有的全部 N 个岗位」 | T15 删兼任 UI；数据层保证 `SESSION_ALREADY_ASSIGNED` |
| R3 | **R26/R28/R29 不是通用「拒绝零写盘」契约，而是 `set_domain_state(scope=global)` 的 confirm 专属** | `robustness.test.mjs:1009,1054,1062` | 字面三条随 T12 删除，但**原则**必须以新名字重新钉在五原语上（T3/T6 各一组） |
| R4 | `client.js` 的 `HUB_INVOKE` 收 `/release`，但 GUI `HUB_UI` 不含它 ⇒ `/release` 没有面板入口 | `client.js:2449` vs `hub.html:2101` | v1.0.0 把 `/release` 加进 `HUB_UI`（T15） |
| R5 | GUI 三态着色依赖 `paused`；T12 删掉后「已暂停」列/配色会失去数据源 | `hub.html:1881, 1987` | T15 用 `posts[].state` 换三态词：`staffed` / `vacant` / `terminated` |
| R6 | `posts[]` 段已存在但**没有任何 GUI 读它**；它现在是从 owners 派生的，不是账本 | `state.js:781`；`hub.html` 无 `posts` 引用 | T2 起让它成为真值投影；T15 改为以它为准 |
| R7 | GUI 的「接入」按钮复制 `/adopt <项目> --dry-run`，**`/adopt` 从未注册**（点开卡里会提示"命令不存在"） | `grep name:'adopt' lib/` → 无命中；`hub.html:1959-1963` | 记录为既有缺陷；不属本轮范围，T15 顺手修或明确保留 |
| R8 | `history` 现在的定义是「session 级暂停记录集合」，而 T12 后不再有暂停 ⇒ `history` 必须重新定义（建议：交出/终结留痕，来源改为账本 `history[]`） | `state.js:594`；`retire.test.mjs` 189 例依赖它 | T2 设计账本时把 `history[]` 定为投影源，T12 换实现、T15 换文案 |

---

## 6. 验收（T0）

- [x] 消费者清单成文（本文 §1，5 个消费者）
- [x] `/state` 字段表（§2，顶层 17 + 6 组子字段）
- [x] 命令面清单与映射（§3）
- [x] 「只加不改」条款（§4）
- [x] 未决项列出（§5，8 条）
- [x] 未改任何代码（本卡只读）

### 4.4 命令层调用五原语前必须贴参数表（2026-11-02 定）

命令层任何调用 `prims.*` 的地方，合入前必须逐条贴出 `tools-v2.js` 里该原语的参数表
（**含行号**），并注明本次传的每个键。**贴不出来不许合。**

**为什么**：2026-11-02 一天内，凭"同类工具应该一样"推断，产出 **7 个 bug**：

| 命令 | 传了什么 | v2 实际收 | 后果 |
|---|---|---|---|
| `/register domain` | `{name:'p:asr'}` | `{name, project}` | 丢 project ⇒ 永远 POST_NOT_FOUND |
| `/post` | `{key}` | `{name, project}` | name 为空 |
| `/post` 回执 | 读 `outcome` | 回 `{ok}` | 账本成了、命令报错 |
| `/release` | `{domain}` → 又改 `{name,project}` | `{postId}` | **两个都不认 ⇒ 退错人** |
| `/retire` | 同上 | `{postId}` | 同上 |
| `/retire` 闸门 | 读 `domains.json` | 真值在 `posts.json` | 恒回"你没岗"，从不释放 |
| `releaseReceipt` | 读 `outcome/lifecycle/queue` | v2 一个都没有 | 真退成功也报"未交出"（假红） |

**同族不同形，且没有规律**：`claim`/`post` 收 `{name, project}`；`release` 只收 `{postId}`；
`terminate` **两种都收**；`handoff` 又是另一套。唯一可靠的做法是逐条读 `tools-v2.js`。

### 4.6 报"绿"前必须四步分离（2026-11-02 定）

**改完 → 同步 → 再跑 → 再报。跑测试的循环里不许出现 `Copy-Item`。**

**为什么**：2026-11-02 出现过一次"20 分钟内同一棵树从 25/25 跳到 24/25"——
因为一边跑测试一边同步文件，测量到的是**中间态**。那种绿没有意义，比红更危险。

**配套（同一天定的 §4.5）**：改函数的两个必检点
- ① 动手前：`grep -n "function <名字>"`，贴出起止行；
- ② 收工前：再打一次"函数名 → 行号范围 → 关键符号命中情况"，与①对照；
  对不上 ⇒ 这次改动无效，**回滚重来**。

**关键符号要用完整调用式**（`prims.terminate.execute`），不能用裸词——
`includes('terminate')` 会命中字段名 `terminatedAt`，`includes('claim')` 会命中 `claim_domain`。
**子串匹配会让人一边自证一边自欺。**
