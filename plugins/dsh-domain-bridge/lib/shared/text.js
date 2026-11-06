/**
 * dsh-domain-bridge — 纯文本/形状小工具（内核层，零宿主）。
 *
 * 从 `lib/core/shared.js` 拆出（v1.0 内核解耦 wave3）：**纯移动，零逻辑改动**。
 * 这里只放**零宿主依赖**的常量与纯函数：
 *   · 包名 / 版本 / 审计 traceId / scope 字面量；
 *   · 文本与 id 小工具（textOf / shortId / messageOf / dirLabelOf / isFullSessionId / isSessionIdLike）；
 *   · 落盘文件名与队列分片（safeKeyName / stateFileName / stateFileFor / queueScopeOf / inboxFileFor）；
 *   · 索引与在任判定（loadIndex / emptyIndex / dutyMap / dutyBookOf / dutyVerdictOf / describe）。
 *
 * 红线：**不许** import 宿主 SDK（没有宿主上下文对象、不读环境变量）。
 * 允许 `node:fs` / `node:path` / `node:crypto`（纯 Node 标准库）。
 *
 * 注意（**故意的**循环 import）：本文件要 `./config.js` 的 `stateDirs()`
 * （`stateFileFor()` / `inboxFileFor()` 拿它拼目录），而 `config.js` 反过来要本文件的
 * `textOf()` / `PLUGIN`。ESM 支持这种环：两个方向的引用**只出现在函数体里**、模块求值期
 * 一次都不调用，所以无论先 import 哪一个都能正常求值
 * （`test/shared-split.test.mjs` 用子进程把「先 text 后 config」与「先 config 后 text」两种顺序都验了）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { stateDirs } from './config.js'

/**
 * 包名在 1.0 改成 `dsh-post-owner`，但 **`PLUGIN` 故意留在旧值**：
 * 它是**数据目录名**（`<homedir>/.dsh/<PLUGIN>`）与路由前缀 `/api/<PLUGIN>/*`，
 * 改它等于搬家——老用户已有的 `state/posts.json` 会被留在旧目录里，看起来像"账本空了"。
 * 换名属于**安装期动作**（改 profile 依赖名 → 重装 → 重启），不在改代码时顺手做。
 */
export const PLUGIN = 'dsh-domain-bridge'
export const VERSION = '1.0.0'
/**
 * v0.3.6 审计 traceId（项目规则 vibe-audit-logger-lite）：本次三处行为日志共用它，
 * 完整故事线落在 projectlog/2026-10-12-域桥v0.3.6-F1F2F4交接防混乱.md。
 */
export const TRACE_ID = 'bridge-v036-1012'
/** v0.4.0 审计 traceId（同上规则）：暂停/入队/恢复重投/撤回的行为日志共用它。 */
export const TRACE_ID_V040 = 'bridge-v040-1013'
/** v0.4.1 审计 traceId（同上规则）：拉活接线解析/拒绝拉活/恢复时尝试唤醒共用它。 */
export const TRACE_ID_V041 = 'bridge-v041-1013'
/** v0.4.2 审计 traceId（同上规则）：四级暂停的 OR 判定/global 防误触/恢复重评共用它。 */
export const TRACE_ID_V042 = 'bridge-v042-1014'
/** v0.6.1 审计 traceId（同上规则）：全局默认模型的读写（set_default_model 入口/结果）共用它。 */
export const TRACE_ID_V061 = 'bridge-v061-1017'

// --------------------------------------------------------------- 会话记录的 scope 字面量

/**
 * 会话记录里**可能出现过**的 scope 字面量——只用于**读历史记录**（`state/domains/*.json`）。
 *
 * 1.0 起「暂停」作为用户可见能力已下线：`set_domain_state`、四级暂停判定、派生五态都不在了。
 * 但磁盘上的历史记录里仍写着 `domain|session|project|global` 之一，`scopeOfRecord()` 必须认得，
 * 认不出就一律当岗位级（老格式：v0.4.0/v0.4.1 只有岗位级，记录里没有 scope 字段）。
 * 机器面字面量只能是这两个名字（其余两种只作为历史值出现在判断里，不导出常量）。
 */
export const SCOPE_DOMAIN = 'domain'
export const SCOPE_SESSION = 'session'


export function loadIndex(indexFile) {
  const empty = { generatedAt: null, bySession: new Map(), error: null }
  try {
    const text = fs.readFileSync(indexFile, 'utf8')
    const json = JSON.parse(text)
    const bySession = new Map()
    for (const mission of json.missions || []) {
      const sid = mission.sessionId
      if (!sid) continue
      const entry = bySession.get(sid) || { domains: new Set(), missions: [] }
      if (mission.domain) entry.domains.add(String(mission.domain))
      entry.missions.push({
        number: mission.number ?? null,
        status: mission.status ?? null,
        feature: mission.feature ?? null,
      })
      bySession.set(sid, entry)
    }
    return { generatedAt: json.generatedAt ?? null, bySession, error: null }
  } catch (error) {
    return { ...empty, error: error?.message || String(error) }
  }
}

export function emptyIndex() {
  return { generatedAt: null, bySession: new Map(), error: null }
}

/** 索引里的短名口径：session-<uuid> → sess-<uuid 前 8 位>（与 _registry\INDEX.md 一致）。 */
export function shortId(id) {
  if (typeof id !== 'string') return null
  const stripped = id.replace(/^session-/, '')
  return `sess-${stripped.slice(0, 8)}`
}

/**
 * v0.8.18（R13）：一条在任条目属于**哪本账**。`book` 标签由 `dutiesOf()`（identity.js）打上；
 * 没打标签的老调用点（直接传 `dutyMap(declarations)`）按 layer 反推：
 *   · `layer:'project'` / `'system'` ⇒ 注册册（registrations 节，主会话层）；
 *   · 其余（含没有 layer 的 owners 条目）⇒ domains 册（owners 节，岗位层）。
 */
export function dutyBookOf(entry) {
  const book = String(entry?.book ?? '').trim().toLowerCase()
  if (book === 'owners' || book === 'registrations') return book
  const layer = String(entry?.layer ?? '').trim().toLowerCase()
  return layer === 'project' || layer === 'system' ? 'registrations' : 'owners'
}

/**
 * v0.8.18（R13）：**在任判定只有一个出口**。
 *
 * 修的是什么：同一个会话在不同工具里曾给出两种身份答案（2026-10-25 `tixiweihu:test` 实测——
 * CLI 交接只写 `owners`，`list_domain_sessions` 说 `onDuty:true`，而 `list_domain_queue` /
 * `withdraw_domain_message` 说 `onDuty:false`）。根因不是"哪本账对"，而是**有调用点压根没传在任表**、
 * 有调用点只并了其中一本账。现在：两只账（owners + registrations）由 `dutiesOf()` 并成**同一张表**，
 * 表里每条都带 `book` / `layer`，判定只在这里做一次。
 *
 * 冲突口径（不静默挑一个）：命中来自**两本账**且**指向不同 key** ⇒ `dutyConflict:true`，
 * `dutyMatches` 列出全部命中；`dutyDomainKey` / `dutyDomain` 只是"第一条"的顺位展示，不是裁决。
 * 同一本账里持有多个岗位（`dutyDomainKeys` 多条）是正常状态，不算冲突。
 */
export function dutyVerdictOf(dutyList) {
  const list = Array.isArray(dutyList) ? dutyList.filter((item) => item && item.key !== undefined && item.key !== null) : []
  const matches = list.map((item) => {
    const book = dutyBookOf(item)
    const layer = item.layer ?? (book === 'owners' ? 'domain' : null)
    return {
      key: item.key,
      layer,
      book,
      project: item.project ?? null,
      domain: item.domain ?? null,
      sessionId: item.sessionId ?? null,
      since: item.since ?? null,
    }
  })
  const keys = []
  const layers = []
  const books = []
  for (const match of matches) {
    if (!keys.includes(match.key)) keys.push(match.key)
    if (match.layer !== null && match.layer !== undefined && !layers.includes(match.layer)) layers.push(match.layer)
    if (!books.includes(match.book)) books.push(match.book)
  }
  const first = matches[0] ?? null
  return {
    onDuty: matches.length > 0,
    dutyDomain: first ? first.domain : null,
    dutyDomainKey: first ? first.key : null,
    dutyDomainKeys: keys,
    dutyLayer: first ? first.layer : null,
    dutyLayers: layers,
    dutyMatches: matches,
    dutyConflict: keys.length > 1 && books.length > 1,
  }
}

/** One row per live top-level session: index labels + whether it holds an on-duty declaration. */
export function describe(agent, index, duties) {
  try {
    const header = agent?.session?.header || {}
    const idx = index || emptyIndex()
    const entry = idx.bySession ? idx.bySession.get(agent?.id) : null
    const dutyList = duties && agent?.id ? duties.get(agent.id) : null
    return {
      id: agent?.id ?? null,
      shortId: shortId(agent?.id),
      domains: entry ? [...entry.domains] : [],
      missions: entry ? entry.missions.map((m) => m.number).filter(Boolean) : [],
      ...dutyVerdictOf(dutyList),
      cwd: header.cwd ?? null,
      preset: header.agentPreset ?? null,
      topLevel: header.parentSession === undefined,
      origin: header.origin ?? null,
      seeded: header.isSeeded ?? null,
    }
  } catch (error) {
    return { id: agent?.id ?? null, shortId: shortId(agent?.id), error: error?.message || String(error) }
  }
}

// --------------------------------------------------------------- declaration book (domains.json)

/**
 * Read-only load of the declaration book. Missing file, unreadable file, malformed JSON and
 * wrong shapes all degrade to "no declaration" without throwing (the CLI treats a missing
 * file the same way: "nobody claimed anything", not an error).
 */
export function dutyMap(declarations) {
  const map = new Map()
  for (const entry of declarations?.entries || []) {
    const sid = entry.sessionId
    if (!sid) continue
    const list = map.get(sid) || []
    list.push(entry)
    map.set(sid, list)
  }
  return map
}

export function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * `项目:岗位` -> one safe FILE NAME. Windows forbids `:` in file names, and a raw key could carry
 * separators or a `..` climb, so: keep [a-z0-9_.-], drop leading dots, cap at 60 chars, and append
 * a short sha1 of the raw key so two different keys can never collide on the same file.
 */
export function safeKeyName(key) {
  const raw = String(key ?? '').toLowerCase().trim()
  const flat = raw.replace(/[^a-z0-9_.-]+/g, '_').replace(/^[._-]+/, '').slice(0, 60)
  let hash = 'hashless'
  try {
    hash = createHash('sha1').update(raw, 'utf8').digest('hex').slice(0, 8)
  } catch {
    hash = 'hashless'
  }
  return 'k-' + (flat || 'domain') + '-' + hash
}

export function stateFileFor(stateDir, key, scope) {
  return path.join(stateDirs(stateDir).domains, stateFileName(key, scope) + '.json')
}

/**
 * 一个 key 属于哪个 scope？**只按键形状判**（用来给落盘文件分命名空间）：
 *   `session-<uuid>` ⇒ session；其余（含 `项目:岗位` 与保留键 `*`）⇒ domain。
 * 可判的依据：键的唯一产地——session 键是从宿主拿到的完整会话 id（一律 `session-` 开头），
 * 岗位键一律 `项目:岗位`；队列只按这两类**被投递目标自身的键**分片（v0.4.2 冻结口径），
 * 所以"键形状 ⇒ scope"在本插件里是单向可判的。显式给 scope 的地方一律以显式值为准。
 */
export function queueScopeOf(key) {
  return /^session-/.test(String(key ?? '').trim().toLowerCase()) ? SCOPE_SESSION : SCOPE_DOMAIN
}

/**
 * 落盘文件名：**一 scope 一键一文件**（v0.4.2）。
 *   · domain 级**沿用 v0.4.1 的 `k-<flat>-<sha1>`**（历史状态文件不能因为升级失联）；
 *   · 其余三级加 scope 前缀（`session-k-…` / `project-k-…` / `global-k-…`）
 *     ⇒ 同一个 key 字符串出现在两个 scope 下也**结构上不可能**互相覆盖。
 *   （这条是刻意的加强：数量级上几乎不会撞，但"撞了会静默覆盖别人的记录"是不该留的失败模式。）
 */
export function stateFileName(key, scope) {
  const base = safeKeyName(key)
  const real = String(scope ?? '').trim().toLowerCase() || SCOPE_DOMAIN
  return real === SCOPE_DOMAIN ? base : `${real}-${base}`
}

export function inboxFileFor(stateDir, key, scope) {
  const real = String(scope ?? '').trim().toLowerCase() || queueScopeOf(key)
  return path.join(stateDirs(stateDir).inbox, stateFileName(key, real) + '.jsonl')
}

/** The empty/unknown state record: every key always present, so results stay lossless JSON. */
export function isFullSessionId(value) {
  return /^session-[0-9a-z-]+$/i.test(String(value ?? '').trim())
}

/** 看起来是在说会话（`sess-…` / `session-…`）——用来决定"这里要不要报 unresolved"。 */
export function isSessionIdLike(value) {
  return /^sess/i.test(String(value ?? '').trim())
}

export function messageOf(error) {
  try {
    return error?.message || String(error)
  } catch {
    return 'unknown error'
  }
}

/**
 * The one and only envelope builder for everything this plugin delivers.
 * send and create_domain_session BOTH go through here - never paste a second copy,
 * because the footer is the receiver's only built-in reply instruction.
 */
export function dirLabelOf(value) {
  try {
    const text = String(value ?? '').replace(/[\\/]+$/, '')
    return path.basename(text) || text
  } catch {
    return String(value ?? '')
  }
}
