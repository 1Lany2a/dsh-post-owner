/**
 * ⚠️ 本文件属于 **L3 宿主适配层**（内核解耦 wave5，2026-11-06 从 `lib/core/` 整文件搬来）。
 *
 * 为什么它不在 core：它需要宿主能力（`ctx`），而 `lib/core/` 是**只认账本与规则**的内核。
 * 搬家方式：**纯移动、零逻辑改动**——只重写相对 import 路径，其余逐字保留。
 *
 * 依赖方向：adapters → core 允许；**core → adapters 一行都不许**。
 * 原位置 `lib/core/state.js` 保留了一个转发层，等最后的收口波把它删掉。
 */
/**
 * dsh-post-owner — read-only state snapshot (the GUI block's one data source).
 *
 * Why this file exists: the sidebar block wants "体系 / 项目 / 主会话 / 负责人 / 历史 / 记录" in one
 * payload. Every piece already exists in some book (the ledger, the session-retirement records, inbox
 * queues, the index snapshot) but nothing joins them. This module joins them **read-only**:
 *   · it never writes a file, never calls a model, never wakes a session;
 *   · every missing input degrades to an empty list + a `warnings` line, never to an exception;
 *   · the GUI is a shell: it renders this, it does not re-derive state (same rule as `_pages`).
 *
 * Contract (frozen): `GET /api/dsh-domain-bridge/state` -> buildStateSnapshot(ctx, deps)
 *
 * 2.0（T16 收尾）：**数据源只剩两处**——账本 `state/posts.json`（岗位/在任/墓碑的唯一真值）与
 * 会话退役记录 `state/domains/*.json`（`/retire` 写的，历史台账的唯一来源）。
 * 旧版还读 `domains.json` 的 owners / registrations 两节；1.0 里那些节**没有任何代码再写**，
 * 读它们等于给 GUI 一份冻结的旧名单（新建会话一个都不会出现在里面）——那正是这次收尾要拆的东西。
 *
 * v0.8.18（G-01 / G-06）：`history` 每条行**只增字段、不改旧字段**——
 *   · `kind:'retired'|'paused'` + `kindSource`：暂停（可恢复）与退役（终局）分家；
 *   · `project` / `key` / `domain` / `projectSource`：结构化归属，推不出就是 null + `unresolved`；
 *   · `title` / `titleSource`：只从结构化来源取，读不到就 null；
 *   · 顶部 `historyCounts` 与 `totals.retiredCount` / `totals.pausedCount` 是同一份数的两种给法。
 *
 * v0.8.19（退役判据统一，2026-10-25 主会话拍板）：`kind` 的**唯一依据**改成**结构判据**
 *   ——「这个 sessionId 还有没有在任岗位」（没有＝退役，终局；有＝暂停，可恢复）。
 *   标题前缀 / `terminatedAt` / `retired:true` / `retiredAt` 全部
 *   **降级为审计证据**（照实读进 `retirementEvidence`，不再影响 kind）。
 *
 * v0.8.20（P1-1 / P1-3，2026-10-25 独立复核）：本文件**不再自己拼两本账**——
 *   · 归属（`project`/`key`/`domain`/`projectSource`）与「在不在册」都改成调 `dutiesOf(config)` +
 *     `dutyVerdictOf()`（identity.js / shared.js 的**同一份**实现）。
 *   · 体系根改成 `resolveSystemRoot(config)`（bootstrap.js → shared.js 的 `configuredSystemRoot`：
 *     config > `DSH_SYSTEM_ROOT` > `<home>/config.json`），删掉本地 `dirname(dirname(domainsFile))`
 *     推导；`records.projectlog` 的项目名也不再写死（推不出就是 null）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { VERSION, shortId, textOf, stateRoot, dutyVerdictOf } from '../../core/shared.js'
import { dutiesOf, projectOfCwd } from '../../core/identity.js'
import { resolveSystemRoot } from './bootstrap.js'
// T12 收尾：这里原来还 import 了四级暂停轴的六个判定积木（pauseCandidatesForSession /
// pauseCandidatesGlobal / pauseHitsOfMap / pausedScopesOf / pausedByScopesOf /
// projectOfSessionDeclarations）——它们唯一的调用点是已删除的死函数 `sessionPauseState()`。
// 「暂停」作为用户可见能力已在 1.0 下线，/state 不再派生任何暂停状态。
// 2.0（T16 收尾）：暂停能力下线后，存储层只剩**会话退役记录**（`/retire` 写的那条 session 级记录；
// `retire.js` 的 `isRetired()` 读它）。这里只取"全量列出"这一件事。
import { loadDomainStates } from '../../core/session-records.js'
import { activePosts, readBook, terminatedPosts, postState } from '../../core/posts.js'
import { buildTenureIndex } from '../../core/tenure-history.js'
import { resolveProject } from '../../core/project-resolver.js'
// A+C（2026-11-12）：骨架位置（项目根 + PROJECT.md 在哪、怎么来的）的唯一解析入口。
import { resolveProjectFacts } from '../../core/project-facts.js'
import { readIdentity } from '../../core/ledger-identity.js'
import { boundCodexPost, desktopRelayBindings, readRelayBinding } from '../codex/relay-store.js'
import { loadInboxes } from './messaging.js'
import { readUiOpen } from '../../core/ui-open.js'
// 「（已退役）」这个前缀的**唯一源**在 session-factory（markRetired 就是写它）；
// 这里直接 import，绝不另抄一份字符串——判据要跟写侧的约定逐字同一份。
import { RETIRED_PREFIX, getSessionTitle } from './session-factory.js'

// T12 收尾：原来的「在线·已暂停」「离线·已暂停」两个常量随暂停能力一起删了——
// 1.0 的状态只有「在线/离线」×「活动」，没有第三种可恢复态。
const STATE_ONLINE_ACTIVE = '在线·活动'
const STATE_OFFLINE_ACTIVE = '离线·活动'

/** Index snapshot is ~600 KB; re-parsing it per request would be silly. Cache by (mtime, size). */
let indexCache = { file: null, mtimeMs: 0, size: 0, doc: null }

function readIndex(file) {
  const target = textOf(file)
  if (!target) return null
  try {
    const stat = fs.statSync(target)
    if (indexCache.file === target && indexCache.mtimeMs === stat.mtimeMs && indexCache.size === stat.size) {
      return indexCache.doc
    }
    const doc = JSON.parse(fs.readFileSync(target, 'utf8'))
    indexCache = { file: target, mtimeMs: stat.mtimeMs, size: stat.size, doc }
    return doc
  } catch {
    return null
  }
}

/** Live agents by session id (the only truthful "online" signal: an in-process Agent exists). */
function liveAgents(ctx) {
  const out = new Map()
  try {
    const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : ctx && ctx.agents
    const roots = agents && typeof agents.roots === 'function' ? agents.roots() : []
    for (const agent of Array.isArray(roots) ? roots : []) {
      if (agent && agent.id) out.set(String(agent.id), agent)
    }
  } catch {
    /* no agents service: everything reads as offline, which is honest */
  }
  return out
}

function existsSyncSafe(file) {
  try {
    return Boolean(file) && fs.existsSync(file)
  } catch {
    return false
  }
}

function cleanProjectName(value) {
  const name = textOf(value).toLowerCase()
  if (!name || name === '.' || name === '..') return null
  // 目录名里出现路径分隔符或盘符 ⇒ 不是项目名，别拿它当键。
  if (/[\\/]/.test(name) || /^[a-z]:$/.test(name)) return null
  return name
}

/** 活 Agent 的 cwd（拿不到就是 null；绝不猜）。只有在线会话才有活 Agent。 */
function cwdOfAgent(agent) {
  try {
    const cwd = agent?.session?.header?.cwd
    return typeof cwd === 'string' && cwd.trim() ? cwd.trim() : null
  } catch {
    return null
  }
}

/**
 * 一条历史行的**结构化归属**（G-01）：`project` / `key` / `domain` 只从结构里推，
 * **绝不**拿 `note` 的自由文本猜项目。
 *
 * 为什么：`space/hub.html` 以前用 `String(h.note).includes(项目名)` 猜归属，于是同一个 sessId
 * 会同时出现在两张卡上、三处计数互相打架（2026-10-25 test 域实测）。归属必须是数据面给的结构化字段。
 *
 * v0.8.20（P1-1）：判定**不再自己拼两本账**，只吃 `dutyVerdictOf(dutiesOf(config).get(sessionId))`
 * 的结论（与 `list_domain_*` / `selfDutyOf` 同一份实现）：
 *   ① 在册（owners / registrations）⇒ 用 `dutyMatches` 的**第一条**，而 `dutiesOf()` 保证 owners 先入
 *      ⇒ 冲突时 owners 优先；
 *   ② 两本账指向**不同 key** ⇒ `projectSource:'conflict'` + `dutyConflict:true` + `dutyMatches` 全量，
 *      不与其它工具分叉（改前这里报 registration 且不报冲突，别处报 owners + dutyConflict=true）；
 *   ③ 都不在册 ⇒ 会话 cwd 所属项目（`session-cwd`）；再推不出 ⇒ `null` + `unresolved`。
 * 注：`key` 只在能拿到「项目:岗位」时给（硬凑 `<项目>:main` 会凭空造出一个不存在的槽位）。
 */
function ownershipOfHistorySession({ verdict, cwdHint }) {
  const matches = Array.isArray(verdict?.dutyMatches) ? verdict.dutyMatches : []
  const chosen = matches.find((match) => cleanProjectName(match.project)) || null
  const base = {
    dutyConflict: verdict?.dutyConflict === true,
    dutyMatches: matches,
    dutyDomainKey: verdict?.dutyDomainKey ?? null,
  }
  if (chosen) {
    return {
      project: cleanProjectName(chosen.project),
      key: textOf(chosen.key) || null,
      domain: textOf(chosen.domain) || null,
      projectSource: base.dutyConflict ? 'conflict' : chosen.book === 'owners' ? 'owners' : 'registration',
      ...base,
    }
  }
  if (cwdHint) {
    const project = cleanProjectName(projectOfCwd(cwdHint).project)
    if (project) return { project, key: null, domain: null, projectSource: 'session-cwd', ...base }
  }
  return { project: null, key: null, domain: null, projectSource: 'unresolved', ...base }
}

/**
 * 标题：只从**结构化来源**取，读不到就是 `null`（绝不用 `note` 猜）。
 *   ① 活 Agent 的 `session.header.title`（宿主把标题投影到 header 上时才有）；
 *   ② 可选的 `sessionTitle` 服务的 `get(session).title`（就是 `markRetired()` 用的那个服务）；
 *   ③ 注册册那一行登记时记下的 `title`。
 * 刻意**不读会话存档**（`<home>/sessions/**` 是 zstd 压缩日志，路径也不在插件配置里）：
 * 离线会话的标题一律如实给 null + `titleSource:'unresolved'`，而不是编一个出来。
 */
function titleOfHistorySession({ titles, agent, registrationTitle }) {
  const headerTitle = textOf(agent?.session?.header?.title)
  if (headerTitle) return { title: headerTitle, titleSource: 'agent-header' }
  const session = agent?.session
  if (session && titles && typeof titles.get === 'function') {
    try {
      const snapshot = titles.get(session)
      const title = textOf(snapshot?.title)
      if (title) return { title, titleSource: 'session-title-service' }
    } catch {
      /* 服务坏了 / 不支持按对象取 ⇒ 如实当"读不到"，不猜 */
    }
  }
  const registered = textOf(registrationTitle)
  if (registered) return { title: registered, titleSource: 'registration' }
  return { title: null, titleSource: 'unresolved' }
}

/**
 * 退役的**审计证据**（v0.8.19 起**不再参与 `kind` 判定**，只原样带出去给人看）。
 *
 * 历史包袱：这四样以前就是 `kind` 的全部判据，可真机 12 条历史一条都没命中——`/retire` 从来不写
 * 标题前缀、也不写 `terminatedAt` ⇒ 12 条全判成 paused、retiredCount=0，和 GUI 的 12 条退役打架。
 * 现在 `kind` 只认结构事实（见 `inBookOfHistorySession()`），这些字段降级成"写侧到底写了什么"的旁证：
 *   ① 记录里 `retired === true`（前向兼容：`normalizeDomainState()` 会丢掉它，留着不碍事）；
 *   ② 记录里 `retiredAt`（v0.9.0 起 `normalizeDomainState()` **保留**它，是 `/retire` 与交接退役的正式判据）；
 *   ③ 记录里 `terminatedAt`（归一化后保留的生命周期字段）；
 *   ④ 标题以 `RETIRED_PREFIX`（「（已退役）」）开头——`markRetired()` 的既有写法。
 * **不许**据此改 kind：有证据也不能把在册会话说成终局；没证据也不能把不在册的留痕说成可恢复。
 */
function retirementEvidenceOf(record, title) {
  const evidence = []
  if (record && record.retired === true) evidence.push('record-retired-flag')
  if (textOf(record?.retiredAt)) evidence.push('record-retired-at')
  if (textOf(record?.terminatedAt)) evidence.push('record-terminated-at')
  const flat = textOf(title).trim()
  if (flat && flat.startsWith(RETIRED_PREFIX)) evidence.push('title-prefix')
  return evidence
}

/**
 * 「这一行还在不在册」——v0.8.19 起 `kind` 的**唯一判据**。
 *
 * 在册＝registrations（项目/体系主会话登记）或 owners（在任声明）里还能按 sessionId 找到它。
 *   · 在册 ⇒ `paused`：暂停是**可恢复**的政策轴，`/resume` 能抬起来；
 *   · 不在册 ⇒ `retired`：注册已撤 / 岗位已释放，这条 history 是**终局**留痕。
 *
 * 为什么以"册子"而不是"GUI 的 sessions[]"为准：`sessions[]` 本来就是这两本册子拼出来的
 * （见 buildStateSnapshot 里 bySession 的两次填充），两者口径等价；直接查册子少一层间接，
 * 也不会因为某条会话暂时没进 sessions 就误判终局。
 *
 * v0.8.20（P1-1）：改吃 `dutyVerdictOf()` 的结论（`onDuty` / `dutyMatches[].book`），
 * 与归属判定共用同一份 verdict——不再自己写"两本账非空"的第二种判法。
 */
function inBookOfHistorySession(verdict) {
  const matches = Array.isArray(verdict?.dutyMatches) ? verdict.dutyMatches : []
  const hasRegistration = matches.some((match) => match.book === 'registrations')
  const hasOwners = matches.some((match) => match.book === 'owners')
  const books = [hasRegistration ? 'registration' : null, hasOwners ? 'owners' : null].filter(Boolean)
  return { inBook: Boolean(verdict?.onDuty), bookSource: books.length ? books.join('+') : null }
}

/**
 * One session row. `pending` counts queue records whose key matches either the domain key or the
 * session id (the queue keys by *the target's own key*, so a domain session can be counted twice).
 *
 * 2.0（T16 收尾）：暂停能力下线后，这一行只描述「在线/离线 + 层 + 持有哪个岗位」；
 * `paused*` 那几个字段是为 GUI 契约**冻结**的常量（形状不改），不是算出来的。
 * 参数里的 `states` / `book` / `ctx` 已经没人用（它们是旧暂停判定的输入），一并去掉。
 */
function sessionRow({ sessionId, projects, layer, key, project, domain, live, lastActivity, missionCount, pendingByKey }) {
  const id = String(sessionId || '')
  const online = live.has(id)
  // T12：「暂停」作为用户可见能力已下线 —— 以下 paused* 字段**恒为 false/null/[]**（CONTRACT §5：
  // 形状先保留，T15 再删字段）。历史暂停记录不再参与任何派生；真正的状态只有「在线/离线」。
  const paused = false
  const hits = []
  const own = null
  const domainKey = domain && project ? `${project}:${domain}` : null
  const pending =
    (pendingByKey.get(id.toLowerCase()) || 0) + (domainKey ? pendingByKey.get(domainKey.toLowerCase()) || 0 : 0)
  return {
    id,
    short: shortId(id),
    layer,
    key: key || domainKey || null,
    project: project || null,
    domain: domain || null,
    role:
      layer === 'system'
        ? '体系主会话'
        : layer === 'project'
          ? '项目主会话'
          : domain
            ? `负责人 · ${domain}`
            : '会话',
    online,
    paused,
    state: online ? STATE_ONLINE_ACTIVE : STATE_OFFLINE_ACTIVE,
    pausedAt: own?.pausedAt || null,
    pausedBy: own?.pausedBy || null,
    pausedNote: own?.pauseNote || null,
    // T12：字段保留恒空（CONTRACT §5 冻结），T15 再删。
    pausedScopes: [],
    pausedByScopes: hits,
    pausedDomains: [],
    pending,
    lastActivity: lastActivity.get(id) || null,
    missions: missionCount.get(id) || 0,
    // 只读投影：模型不在索引里，这里如实给 null（GUI 不许编）
    model: null,
    preset: null,
    projects,
  }
}

/**
 * 嵌套项目根分组：`study\cpp-learning` 属于 `study`。
 * 判据＝另一条项目根是本条的前缀路径（逐段比、忽略大小写），取**最长**的那个当父。
 * 找不到父 ⇒ null（顶层项目）。GUI 靠这个把「学科」折进「study」下面，别把 20+ 张卡一次铺开。
 */
function groupOfRow(row, projectNames) {
  if (!row || !row.root) return null
  const parts = String(row.root).split(/[\\/]+/).filter(Boolean)
  let best = null
  for (const other of projectNames.values()) {
    if (!other || other === row || !other.root) continue
    const prefix = String(other.root).split(/[\\/]+/).filter(Boolean)
    if (prefix.length >= parts.length) continue
    const matches = prefix.every((part, index) => String(part).toLowerCase() === String(parts[index] || '').toLowerCase())
    if (matches && (!best || prefix.length > best.length)) best = { name: other.name, length: prefix.length }
  }
  return best ? best.name : null
}

/**
 * The whole snapshot. Pure read: no writes, no host mutation, no model call.
 * `opts.cwd` is the caller's working directory (used to mark "this project" in the GUI).
 */
export function buildStateSnapshot(ctx, deps, opts = {}) {
  const config = (deps && deps.config) || {}
  const warnings = []

  // ── 2.0（T16 收尾）：/state 的数据源只剩两处，且都**还在被写**：
  //   ① 账本 `state/posts.json` —— 岗位 / 在任 / 墓碑的唯一真值（`posts.js`）；
  //   ② 会话记录 `state/domains/*.json` —— `/retire` 写的退役记录，历史台账的唯一来源。
  // 旧版这里还读 `domains.json` 的 owners / registrations 两节。1.0 里**没有任何代码再写它们**，
  // 继续读等于给 GUI 一份冻结的旧名单（新建的会话一个都不会出现在里面）。
  const bookRead = readBook(stateRoot(config.stateDir))
  if (!bookRead.ok) warnings.push(`账本读不懂（${bookRead.error}）⇒ 名册与岗位段会按"空账本"呈现；先跑 doctor 修账本`)
  const book = bookRead.ok ? bookRead.book : null

  // 在任表只走一个出口；它内部账本优先，账本缺席才退旧册（升级窗口）。
  let duties = new Map()
  try {
    duties = dutiesOf(config)
  } catch (error) {
    warnings.push(`在任表读取失败（${error?.message || String(error)}）⇒ 名册按"无岗"呈现，先修册子`)
  }
  const dutyRows = [...duties.values()].flat()

  let states = null
  let sessionRecords = []
  try {
    states = loadDomainStates(config.stateDir)
    sessionRecords = (states && Array.isArray(states.entries) ? states.entries : []).filter((row) => row && row.paused === true)
    if (states && states.error) warnings.push(`会话记录读不懂（${states.error}）`)
  } catch (error) {
    warnings.push(`会话记录读取失败（${error?.message || String(error)}）`)
  }

  const pendingByKey = new Map()
  let inbox = null
  try {
    inbox = loadInboxes(config.stateDir)
    for (const [key, rows] of inbox.byKey) {
      const count = rows.filter((row) => row && row.status === 'pending').length
      if (count) pendingByKey.set(key, count)
    }
    if (inbox.error) warnings.push(`队列目录读不懂（${inbox.error}）`)
    // F-08：坏行 / 不可读文件以前被静默丢掉（totals.pending 少计、warnings 空）。
    // 这里复用 loadInboxes() 已有的 degraded 信息，一行一条进 warnings；
    // pending 仍只统计能读的行（坏行没有状态可依，硬凑数字就是编），这句说明跟着一起给。
    for (const item of Array.isArray(inbox.degraded) ? inbox.degraded : []) {
      warnings.push(
        `队列文件 ${item.file} 有读不懂的行或读不动（${item.error}）⇒ 能读的行照常统计，` +
          '坏行/整个文件**没有**计入 pending（pending 只数能读的行）；请人工看一眼这个文件',
      )
    }
  } catch (error) {
    warnings.push(`队列读取失败（${error?.message || String(error)}）`)
  }

  const index = readIndex(config.indexFile)
  const lastActivity = new Map()
  const missionCount = new Map()
  // 离线会话没有活 Agent ⇒ 拿不到它的 cwd，但索引里每条使命都带着它当时的工作目录
  // （`project` / `projectPath`，`groupedBy:'cwd'`）。这是"会话 cwd 所属项目"的离线线索，
  // 也是 G-01 归属推断的第三级（推不出就 null，不猜）。
  const cwdHints = new Map()
  for (const mission of (index && Array.isArray(index.missions) ? index.missions : [])) {
    const sid = textOf(mission && mission.sessionId)
    if (!sid) continue
    missionCount.set(sid, (missionCount.get(sid) || 0) + 1)
    const at = Number(mission && mission.lastActivity)
    if (Number.isFinite(at) && at > (lastActivity.get(sid) || 0)) lastActivity.set(sid, at)
    const hint = textOf(mission && (mission.project ?? mission.projectPath))
    if (hint && !cwdHints.has(sid)) cwdHints.set(sid, hint)
  }

  const live = liveAgents(ctx)
  const callerCwd = textOf(opts.cwd) || null
  // 阶段 2：callerProject 走同一份解析（绑定优先、cwd 兜底），并把"来源"一起记下来
  // —— GUI 要能看出"这个项目名是绑定给的还是目录名猜的"。
  const callerResolution = callerCwd ? resolveProject(book, callerCwd) : null
  const callerProject = callerResolution && callerResolution.ok ? callerResolution.project : null
  // A+C（2026-11-12）：调用方那个项目的「事实」（项目根 + 骨架位置）只算一次；
  // 项目行里同名的直接复用 —— 发现要读盘，别在同一个快照里算两遍。
  const callerFacts = callerCwd ? resolveProjectFacts({ book, cwd: callerCwd }) : null

  // ── 会话行：**只有一张表**（在任表）。同一个 sessionId 持有多个岗位时合并成一条、多项目并进 `projects`。
  const bySession = new Map()
  for (const row of dutyRows) {
    const id = String(row.sessionId || '')
    if (!id) continue
    if (!bySession.has(id)) {
      bySession.set(
        id,
        sessionRow({
          sessionId: id,
          projects: row.project ? [row.project] : [],
          layer: row.layer,
          key: row.key,
          project: row.project,
          domain: row.domain,
          live,
          lastActivity,
          missionCount,
          pendingByKey,
        }),
      )
    } else if (row.project) {
      const entry = bySession.get(id)
      if (!entry.projects.includes(row.project)) entry.projects.push(row.project)
    }
  }

  // ── 项目：注册册 ∪ 在任声明 ∪ 索引项目根（索引才是"老项目"被发现的地方）
  const projectNames = new Map()
  const touch = (name, source) => {
    const clean = cleanProjectName(name)
    if (!clean) return
    const row = projectNames.get(clean) || { name: clean, sources: [], root: null, nested: false }
    if (!row.sources.includes(source)) row.sources.push(source)
    projectNames.set(clean, row)
  }
  for (const row of dutyRows) touch(row.project, 'duty')
  const mainPostsByProject = new Map()
  for (const post of activePosts(book)) {
    if (post.layer === 'domain') continue
    const name = cleanProjectName(post.project)
    touch(name, 'post')
    const previous = mainPostsByProject.get(name) || {}
    mainPostsByProject.set(name, { ...previous, [post.layer]: post })
  }
  const roots = index && Array.isArray(index.projectRoots) ? index.projectRoots : []
  const rootDepth = (value) => String(value).split(/[\\/]+/).filter(Boolean).length
  for (const root of roots) {
    const name = path.basename(String(root))
    touch(name, 'index')
    const row = projectNames.get(String(name).toLowerCase())
    if (row && !row.root) row.root = String(root)
  }
  for (const row of projectNames.values()) {
    row.nested = Boolean(row.root) && rootDepth(row.root) > 2
  }

  const projects = [...projectNames.values()]
    .map((row) => {
      const head = mainPostsByProject.get(row.name)
      const mainReg = dutyRows.find((item) => item.layer === 'project' && cleanProjectName(item.project) === row.name) || null
      const systemReg = dutyRows.find((item) => item.layer === 'system' && cleanProjectName(item.project) === row.name) || null
      /* 2026-11-12（用户真机撞到，是真 bug）：**体系身份不能挂在"有人占着 system 岗"上**。
         原来 `isSystem = Boolean(systemReg)`，而 `systemReg` 来自在任表（只有在任的行）——
         于是把 system 岗的负责人清空、或那个人退役，这个项目立刻从"体系"掉成"未接入项目"，
         岗位槽整块消失。体系是**结构**不是**某个人**：账本里只要还有未终结的 `system` 岗，
         这个项目就是体系；有没有人在任是另一回事（那由岗位行的三态表达）。 */
      const isSystemProject = Boolean(systemReg || head?.system)
      const domains = dutyRows
        .filter((item) => item.layer === 'domain' && String(item.project || '').toLowerCase() === row.name)
        .map((item) => {
          const id = String(item.sessionId || '')
          return {
            key: item.key,
            domain: item.domain,
            sessionId: id,
            short: shortId(id),
            online: live.has(id),
            paused: false, // T12：暂停能力已下线（字段保留恒 false，T15 删）
            pending: pendingByKey.get(String(item.key).toLowerCase()) || 0,
            since: item.since || null,
            note: item.note || '',
            lastActivity: lastActivity.get(id) || null,
          }
        })
        .sort((a, b) => String(a.key).localeCompare(String(b.key)))
      const main = mainReg
        ? {
            key: mainReg.key,
            sessionId: String(mainReg.sessionId || ''),
            short: shortId(mainReg.sessionId),
            online: live.has(String(mainReg.sessionId || '')),
            paused: false, // T12：同上
            since: mainReg.since || null,
            note: mainReg.note || '',
            pending: pendingByKey.get(String(mainReg.key).toLowerCase()) || 0,
          }
        : null
      const root = row.root || null
      /* ── 骨架位置（A+C，2026-11-12，只读）─────────────────────────────────────────
         以前这里只有 `hasProjectFile = existsSync(root/PROJECT.md)`，于是"根目录没有 PROJECT.md"
         就等于"未接入"——真实事故里 `qidongchengxu` 的 PROJECT.md 在 `model-manager-package/`
         子目录，岗位槽整块消失。现在：
           · **接入与否**只看在任表（`adoption`，system 岗 / `<项目>:main`），与骨架无关；
           · **骨架齐不齐**由 `skeleton` 这一段如实说：在哪、怎么来的（账本 / 发现 / 标准位置 / 没找到）、
             有没有歧义。`/initialize` 会把这次用的位置记进账本，GUI 下次看到的就是 `ledger`。
         `facts` 是**只读**的（不写账本、不建目录）—— `/state` 每秒被轮询，绝不能在这里落盘。 */
      // `rootHint`（不是 `root`）：索引里的项目根只是宿主运行态的投影——账本里记的那条才说了算。
      const facts = callerFacts && callerProject && callerProject === row.name ? callerFacts : resolveProjectFacts({ book, project: row.name, rootHint: root, rootHintSource: 'index', cwd: callerCwd })
      return {
        name: row.name,
        isSystem: isSystemProject,
        system: systemReg
          ? { key: systemReg.key, sessionId: String(systemReg.sessionId || ''), short: shortId(systemReg.sessionId) }
          : null,
        main,
        domains,
        // 接入状态：**纯结构判据**——有人在账本里占着 <项目>:main 才算接入（体系项目另有 system 岗）。
        // ⚠️ 它**不看** PROJECT.md 在不在：骨架文件能被搬走，岗位结构不会。这两件事以前被混成一件，
        // 就是"资格整块消失"那类事故的根。
        adoption: isSystemProject ? 'system' : main?.online ? 'adopted' : main || head?.project ? 'adopted-offline' : 'unregistered',
        group: groupOfRow(row, projectNames),
        root: facts.root || root,
        // 项目根是靠哪一档拿到的：explicit / ledger / binding / cwd / none / ambiguous（说不清就不给路径）。
        rootSource: facts.rootSource,
        // 骨架位置（GUI 直接显示这一段，别再自己拼路径）：
        //   source='ledger'     账本记的（最可信）
        //   source='root'       标准位置（项目根）就有，没记账
        //   source='discovered' 折叠深度发现所得，**还没记账、要人确认一次**
        //   source='ambiguous'  多个候选 ⇒ 不猜（candidates 列全）
        //   source='absent'     没找到
        skeleton: {
          root: facts.skeleton ? facts.skeleton.root : null,
          projectFile: facts.skeleton ? facts.skeleton.projectFile : null,
          projectFilePath: facts.skeleton ? facts.skeleton.paths.projectFile : null,
          knowledgeFile: facts.skeleton ? facts.skeleton.knowledgeFile : null,
          dirs: facts.skeleton ? facts.skeleton.dirs : null,
          source: facts.skeletonSource,
          ambiguous: facts.ambiguous === true,
          needsConfirm: Boolean(facts.skeleton && facts.skeleton.needsConfirm),
          candidates: facts.candidates,
          note: facts.note,
        },
        // 只表达「**骨架文件**找没找到」（null＝项目根都没拿到，判不出来）。**不参与 adoption**。
        hasProjectFile: facts.projectFileExists,
        sources: row.sources,
        nested: row.nested,
        current: callerProject ? callerProject === row.name : false,
      }
    })
    .sort((a, b) => {
      // 当前项目 → 体系 → 已接入 → 未接入；同组按名字
      const rank = (row) => (row.current ? 0 : row.adoption === 'system' || row.isSystem ? 1 : row.adoption.startsWith('adopted') ? 2 : 3)
      const diff = rank(a) - rank(b)
      return diff !== 0 ? diff : a.name.localeCompare(b.name)
    })

  // ── 历史：session 级暂停记录是**用户可见台账**，但「暂停」≠「退役」（G-06）——
  // 暂停可恢复、退役是终局，两者必须分家：每条行给 `kind:'retired'|'paused'`，并分别计数。
  // v0.8.19：分家的**唯一判据**是「这个 sessionId 还在不在册」（registrations / owners），
  // 与 `space/hub.html` 同一口径；标题、terminatedAt 等只进 `retirementEvidence` 供审计。
  // 归属（`project` / `key`）走结构化推断（G-01），不再让 GUI 拿 note 文本猜项目。
  // 按 sessionId 归并在任条目（历史行的标题兜底与归属推断都会用到）。
  const dutyRowsBySession = new Map()
  for (const row of dutyRows) {
    const id = textOf(row.sessionId)
    if (!id) continue
    const list = dutyRowsBySession.get(id) || []
    list.push(row)
    dutyRowsBySession.set(id, list)
  }
  const titles = getSessionTitle(ctx)
  // "在册却不在暂停集合里"的异常 sessionId（判据自检用；正常应当始终为空）。
  const outOfLedgerAnomalies = []
  // 两本账指向不同 key 的会话（owner 优先，但必须让人看见这个分叉）。
  const conflictSessions = []
  const history = sessionRecords
    .filter((row) => row.scope === 'session')
    .map((record) => {
      const sessionId = String(record.key)
      const agent = live.get(sessionId) || null
      const sessionDuties = dutyRowsBySession.get(sessionId) || []
      // 同一份 verdict 同时喂归属与「在不在册」——两处结论不会再分叉。
      const verdict = dutyVerdictOf(duties.get(sessionId) || [])
      const ownership = ownershipOfHistorySession({
        verdict,
        // 在线会话用活 Agent 的 cwd（最准）；离线才退回索引里那条 cwd 线索。
        cwdHint: cwdOfAgent(agent) || cwdHints.get(sessionId) || null,
      })
      if (ownership.dutyConflict) conflictSessions.push(sessionId)
      const { title, titleSource } = titleOfHistorySession({
        titles,
        agent,
        // 账本没有"登记时记下的标题"这一列（那是旧注册册的字段）；读不到就如实 null，
        // 由 titleOfHistorySession 退回活 Agent 的标题，再不行给 null（GUI 显示短号）。
        registrationTitle: '',
      })
      const signals = retirementEvidenceOf(record, title)
      // v0.8.19：kind 只看结构（是否还在册）；标题/终止标记只进 retirementEvidence 供审计。
      const book = inBookOfHistorySession(verdict)
      // 在册却没有 paused:true 的记录 —— history 的定义就是"session 级暂停记录集合"，
      // 所以这不该发生；真发生了仍按在册判「暂停」，但必须留一条异常给人看。
      if (book.inBook && record.paused !== true) outOfLedgerAnomalies.push(sessionId)
      return {
        // ── 旧字段：一个都不少、含义不变（GUI 与老测试都在读）──
        sessionId,
        short: shortId(sessionId),
        // ⚠️ `retiredAt` 保持原语义＝**这条记录落盘的时间**（不是"判定为退役的时间"）；
        // 要判断这一行到底是退役还是暂停请看 `kind`，要暂停时间看新增的 `pausedAt`。
        retiredAt: record.pausedAt || null,
        by: record.pausedBy || null,
        note: record.note || record.pauseNote || '',
        online: live.has(sessionId),
        // ── 新增：暂停 / 退役分家（G-06）──
        // kindSource 现在说明的是**结构化判据**本身：`not-in-book`（不在册⇒退役）/`in-book`（在册⇒暂停）。
        kind: book.inBook ? 'paused' : 'retired',
        kindSource: book.inBook ? 'in-book' : 'not-in-book',
        // v0.8.19 新增（只增字段）：判据的结构事实 + 降级成审计的旧信号。
        inBook: book.inBook,
        bookSource: book.bookSource,
        retirementEvidence: signals,
        pausedAt: record.pausedAt || null,
        // ── 新增：结构化归属（G-01）──
        project: ownership.project,
        key: ownership.key,
        domain: ownership.domain,
        projectSource: ownership.projectSource,
        // v0.8.20：与 `dutiesOf()+dutyVerdictOf()` 逐字同一份结论（冲突时 owners 优先，但如实标出来）。
        dutyConflict: ownership.dutyConflict,
        dutyMatches: ownership.dutyMatches,
        dutyDomainKey: ownership.dutyDomainKey,
        title,
        titleSource,
      }
    })
    .sort((a, b) => String(b.retiredAt || '').localeCompare(String(a.retiredAt || '')))
  // 计数同源：`retired + paused === history.length`，同一条记录绝不会两头都算。
  const retiredCount = history.filter((row) => row.kind === 'retired').length
  const historyCounts = { total: history.length, retired: retiredCount, paused: history.length - retiredCount }
  // 降级不静默（与 F-08 同一口径）：
  //   ① 册子读不懂 ⇒ "在不在册"判不出来，历史行会**一律落退役**（retired 计数虚高）。这是判据的
  //      根，必须喊出来，否则 GUI 会把"读不到册子"显示成"全都退役了"。
  //   ② 在册却不在"暂停记录集合"里（不该发生）⇒ 已按在册判 paused，但要指出来让人查。
  //   ③ 标题读不到只影响显示（GUI 退回短号），不影响 kind——如实说清，别让人以为判据靠标题。
  if (!bookRead.ok) {
    warnings.push(
      '账本读不懂 ⇒「这个 sessionId 还有没有岗位」判不出来，history 会一律按「已退役」呈现' +
        '（退役计数会虚高）。先跑 doctor 修账本；判据不读标题、也不读终止标记。',
    )
  }
  // ④ 两本账指向不同 key（P1-1）：owners 优先，但这是**分叉事实**，必须喊出来，
  //    否则 GUI 只看到一条干净的归属、没人知道另一本账里还写着另一个身份。
  if (conflictSessions.length) {
    warnings.push(
      `历史里有 ${conflictSessions.length} 条会话在两本账（owners / registrations）里指向不同 key：` +
        `${conflictSessions.slice(0, 5).join('、')}${conflictSessions.length > 5 ? ' 等' : ''}。` +
        '归属按已定口径取 owners（projectSource=conflict、dutyConflict=true，全量见 dutyMatches），请人工核对后清掉多余的那条。',
    )
  }
  if (outOfLedgerAnomalies.length) {    warnings.push(
      `历史里有 ${outOfLedgerAnomalies.length} 条在册会话的 session 级暂停记录没有 paused:true（异常）：` +
        `${outOfLedgerAnomalies.slice(0, 5).join('、')}${outOfLedgerAnomalies.length > 5 ? ' 等' : ''}。` +
        '仍按在册判「已暂停」，但请人工看一眼这些记录。',
    )
  }
  const untitled = history.filter((row) => row.title === null)
  if (untitled.length) {
    warnings.push(
      `历史里有 ${untitled.length} 条记录读不到标题（会话离线 / 宿主没投影标题）⇒ 标题留空、GUI 只显示短号；` +
        'kind 只按「是否在册」判定，与标题无关（标题前缀即便写着「（已退役）」也只进 retirementEvidence）。',
    )
  }

  // ── 记录入口：只给存在的路径，不存在就是 null（GUI 不显示死链）
  // v0.8.20（P1-3）：体系根**不再自己推**（旧写法 `dirname(dirname(domainsFile))` 是第二份实现，
  // 与 config.systemRoot / DSH_SYSTEM_ROOT / <home>/config.json 那三处可能指向两棵树）。
  // 现在只走 `resolveSystemRoot(config)`（bootstrap.js → shared.js 的 configuredSystemRoot，唯一出口）；
  // 未配置 ⇒ ''，这里如实当"不知道"，不猜任何路径。
  const registryDir = textOf(config.domainsFile) ? path.dirname(textOf(config.domainsFile)) : null
  const systemRoot = resolveSystemRoot(config) || null
  // 项目名**不许写死**（旧代码写死 `tixiweihu`）：只从调用方 cwd 所属项目推，推不出就 null。
  const projectlogProject = callerProject || null
  // A+C（2026-11-12）：projectlog 的位置**优先听骨架**（它可能被锁在子目录里，例如骨架在
  // `model-manager-package/`），拿不到才退回旧口径 `<体系根>/<项目名>/projectlog`。
  // 旧口径留着是因为它覆盖"骨架还没记、项目根本来就在体系根下"这个常态，删掉等于制造死链。
  const skeletonProjectlog = callerFacts && callerFacts.skeleton ? callerFacts.skeleton.paths.projectlogDir : null
  const projectlogDir = skeletonProjectlog
    ? skeletonProjectlog
    : systemRoot && projectlogProject
      ? path.join(systemRoot, projectlogProject, 'projectlog')
      : null
  const records = {
    handoff: registryDir && existsSyncSafe(path.join(registryDir, 'handoff.json')) ? path.join(registryDir, 'handoff.json') : null,
    changelog:
      systemRoot && existsSyncSafe(path.join(systemRoot, 'templates', 'SYSTEM-changelog.md'))
        ? path.join(systemRoot, 'templates', 'SYSTEM-changelog.md')
        : null,
    projectlog: projectlogDir && existsSyncSafe(projectlogDir) ? projectlogDir : null,
    // 只增字段：GUI 想知道这条路径是"哪个项目"的 projectlog（null＝推不出，别显示死链）。
    projectlogProject,
    index: index && existsSyncSafe(config.indexFile) ? config.indexFile : null,
    domains: existsSyncSafe(config.domainsFile) ? config.domainsFile : null,
  }

  // v0.9.x（只增字段）：界面该切到哪条新会话——host 记的「待打开请求」（core/ui-open.js）。
  // 读不到 / 文件坏掉 ⇒ uiOpen:null + warnings 一行原因；面板轮询不能因为这一格变红。
  let uiOpen = null
  try {
    const pending = readUiOpen(config.stateDir)
    uiOpen = pending.request
    if (!pending.ok && pending.reason !== 'state-dir-unavailable') {
      warnings.push(
        `待打开会话请求读不懂（${pending.reason}${pending.error ? '：' + pending.error : ''}）⇒ 这一格留空，不猜`,
      )
    }
  } catch (error) {
    warnings.push(`待打开会话请求读取失败（${error?.message || String(error)}）`)
  }

  const systemRows = dutyRows
    .filter((row) => row.layer === 'system')
    .map((row) =>
      sessionRow({
        sessionId: row.sessionId,
        projects: [row.project],
        layer: 'system',
        key: row.key,
        project: row.project,
        domain: row.domain,
        live,
        lastActivity,
        missionCount,
        pendingByKey,
      }),
    )

  const sessions = [...bySession.values()]
  // F-10：`reads.stateDir` 以前是 `config.stateDir || null`，而配置里通常**不写** stateDir
  // （默认值 `<home>/state` 由 stateRoot() 解析）⇒ 字段恒为 null。这里报**真正读盘用的那个目录**
  // （与 loadDomainStates/loadInboxes 内部同一口径）；真解析不出来就省略该字段，不拿 null 冒充。
  const resolvedStateDir = stateRoot(config.stateDir)
  const reads = { domainsFile: config.domainsFile || null }
  if (resolvedStateDir) reads.stateDir = resolvedStateDir
  reads.indexFile = config.indexFile || null

  /* F-11（v0.8.20）：把「已终结（墓碑）」清单也放进 /state。
   *
   * 为什么必须加：会话状态面板要能显示"A 岗位曾有人、现在空着"的空缺槽，而墓碑只落在状态目录里，
   * 面板走 HTTP、读不到磁盘。以前 /state 不含这个字段 ⇒ 面板的"墓碑派生空缺槽"在**生产上永远为空**
   * （夹具里塞了 terminated[] 才显得能用），属于"夹具绿、真机死"。
   * 2.0（T16 收尾）：来源已换成账本（判据与 postState() 同一份），不再复用旧 pause.js 的派生实现。
   */
  let domainState = { terminated: [], terminatedCount: 0 }
  try {
    // 2.0（T16 收尾）：墓碑不再从 `state/domains/*.json` 的 terminatedAt 派生，直接读账本。
    // 账本里"已终结"就是 `terminatedAt` 有值（`postState()` 同一判据），且**一直在写**——
    // 旧派生要"墓碑 ∧ 当前无人负责"，还得跟旧册比对，正是两个真值的典型症状。
    const terminated = terminatedPosts(book).map((post) => {
      const key = `${post.project}:${post.name}`
      return {
        key,
        postId: post.postId,
        scope: 'domain',
        terminatedAt: post.terminatedAt ?? null,
        terminatedBy: post.terminatedBy ?? null,
        terminateNote: post.terminateNote ?? null,
        pending: (inbox?.byKey.get(key.toLowerCase()) || []).filter((item) => item.status === 'pending').length,
        state: 'terminated',
      }
    })
    domainState = { terminated, terminatedCount: terminated.length }
  } catch (error) {
    warnings.push(`墓碑清单生成失败（${error?.message || String(error)}）⇒ 空缺槽这一格留空，不猜`)
  }

  // ── 67（岗位与会话解耦）：**岗位段**（三态）。以前 /state 只给"会话行 + 墓碑空缺槽"，
  // 岗位自己没有一个能独立存在的表；解耦后岗位可以是空岗，面板必须能看见"有这个岗、只是没人"。
  // 三态判据（与 release/claim 的落盘口径严格对齐）：
  //   staffed    ＝ sessionId 有值（有人在任）
  //   vacant     ＝ sessionId 为空，但有 createdAt（这岗位存在过，现在空着）
  //   terminated ＝ 状态目录里有 terminatedAt 墓碑（曾经终结过；可能同时又是个空岗）
  // 只读，绝不改任何文件；算不出就留空 + warnings 说一句，不让面板变红。
  let posts = []
  try {
    const relayBinding = readRelayBinding(stateRoot(config.stateDir))
    const codexPostIds = new Set(desktopRelayBindings(book).map((binding) => binding.postId))
    if (relayBinding) codexPostIds.add(boundCodexPost(book, relayBinding)?.postId)
    // 2.0（T16 收尾）：三态岗位表就是账本本身。旧版从 owners 条目 + 墓碑联合派生，
    // 还带一个 `hasPostRecord`（猜"这条是不是老格式"）——账本里 `createdAt` 是真字段，不用猜。
    for (const post of Object.values((book && book.posts) || {})) {
      posts.push({
        // `key` 是**人看的岗位键**（`项目:名字`）：GUI 的槽位以它为键（`postsOfProject` 按它匹配）；
        // 岗位的内部唯一 id 另给 `postId`（`项目:pN`）。两者刻意不混。
        key: `${post.project}:${post.name}`,
        postId: post.postId,
        name: post.name,
        layer: post.layer,
        ...(post.meta?.projectMain === true && { projectMain: true }),
        inBook: true,
        project: post.project ?? null,
        domain: post.name ?? null,
        state: postState(post),
        sessionId: post.ownerSessionId || null,
        ...(codexPostIds.has(post.postId) && { host: 'codex' }),
        since: post.since ?? null,
        createdAt: post.createdAt ?? null,
        createdBy: post.createdBy ?? null,
        // Preserve the overview field shape. The duty body is returned by authorized detail reads.
        postNote: null,
        note: '',
        revision: post.revision == null ? 0 : post.revision,
        // T15（1.0 契约）：交接窗口（`/handoff` 写进账本）——GUI 靠它渲染「交接中」。
        pendingHandoff: post.pendingHandoff ?? null,
        terminatedAt: post.terminatedAt ?? null,
        terminatedBy: post.terminatedBy ?? null,
      })
    }
    posts.sort((a, b) => String(a.key).localeCompare(String(b.key)))
  } catch (error) {
    warnings.push(`岗位段生成失败（${error?.message || String(error)}）⇒ 这一格留空，不猜`)
  }

  /* 2026-11-28（用户项4）：**岗位任职历史**——由 session-title 岗（p4）的
     `lib/core/tenure-history.js` 从账本直接回放（纯读、无宿主依赖），这里只负责挂到 /state。
     供首页「项目详情」展示「会话 + 最后任职岗位 + 离岗时间」，以及岗位三态里的「离岗」。
     ⚠ 数据源是账本任职事件，**不是** state.history（那是 session 级暂停/退役记录，
       时间戳是记录落盘时间，不是离岗事件时间——正是要换掉的那份证据源）。 */
  let tenure = null
  try {
    tenure = buildTenureIndex(book)
    for (const w of (tenure && Array.isArray(tenure.warnings) ? tenure.warnings : [])) warnings.push(w)
  } catch (error) {
    warnings.push(`任职历史生成失败（${error?.message || String(error)}）⇒ 项目详情里的历史留空`)
  }

  return {
    ok: true,
    plugin: VERSION,
    generatedAt: new Date().toISOString(),
    reads,
    posts,
    tenure,
    postsCounts: {
      total: posts.length,
      staffed: posts.filter((row) => row.state === 'staffed').length,
      vacant: posts.filter((row) => row.state === 'vacant').length,
      terminated: posts.filter((row) => row.state === 'terminated').length,
    },
    freshness: {
      indexAt: index && index.generatedAt ? index.generatedAt : null,
      domainsMtime: (() => {
        try {
          return fs.statSync(config.domainsFile).mtime.toISOString()
        } catch {
          return null
        }
      })(),
    },
    totals: {
      sessions: sessions.length,
      live: live.size,
      // 旧名"domains"＝**岗位数量**（GUI 语义没变），来源换成就地账本里的 domain 层岗位。
      domains: posts.filter((row) => row.layer === 'domain').length,
      // ⚠️ 旧口径**不变**：`paused` ＝ 状态目录里**所有级别**（岗位/会话/项目/全局）的暂停记录数。
      paused: 0, // T12：暂停能力已下线
      // G-06 新增：历史行按 kind 分开计数。`pausedCount` 只数「历史行被判为暂停」的条数，
      // 与上面那个跨级别的 `paused` **不是一回事**（也别拿它当"被暂停的会话数"）。
      retiredCount: historyCounts.retired,
      pausedCount: 0, // T12：暂停能力已下线
      projects: projects.length,
      unregistered: projects.filter((row) => row.adoption === 'unregistered').length,
      pending: [...pendingByKey.values()].reduce((sum, value) => sum + value, 0),
      missions: index && index.counts && Number(index.counts.missions) ? Number(index.counts.missions) : null,
    },
    systems: systemRows,
    projects,
    sessions,
    history,
    // 与 totals.retiredCount / totals.pausedCount **同一份数**（同一个 derivation）：
    // 历史台账的权威口径放这儿，GUI 用哪一处都不会数出两个结果。
    historyCounts,
    records,
    // 墓碑（已终结的岗位）：面板据此渲染"空缺槽"（虚线＋填入）。只增字段，不改任何既有字段语义。
    domainState,
    // v0.9.x（只增字段）：最近一条「界面该切到这条新会话」请求（null＝没有/读不到）。
    uiOpen,
    caller: {
      cwd: callerCwd,
      project: callerProject,
      // 阶段 2 新增（只增字段）：项目名从哪来 + 两路对账结论。
      // GUI 据此提示"绑定与目录名不一致"，也是阶段 3 删兜底前的观测窗口。
      projectSource: callerResolution ? callerResolution.source : null,
      reconcile: callerResolution ? callerResolution.reconcile : null,
    },
    // 阶段 2 新增（只增字段）：账本身份段现状（systemId / projects / bindings 条数）。
    // 只读投影，**不改账本**；账本读不懂时 ok:false + error。
    identity: (() => {
      const view = readIdentity(book)
      return {
        ok: view.ok,
        systemId: view.systemId,
        systemIdCreatedAt: view.systemIdCreatedAt,
        counts: view.counts,
        error: view.error,
      }
    })(),
    warnings,
  }
}
