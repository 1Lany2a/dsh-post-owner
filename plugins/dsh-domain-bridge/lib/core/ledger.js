/**
 * dsh-domain-bridge — v0.9.x「事件流」写入层（68 的一半：只写，不做派生、不开工具）。
 *
 * 为什么需要它（2026-10-28 实测缺口）：
 *   体系现在**只有状态快照、没有事件流**——`state/domains/*.json` 存的是"现在是什么样"，
 *   没有"谁在什么时候把它改成这样"。后果是具体的：
 *     · 75 要回填 14 条历史退役，只能靠 `pauseNote` 里**中文有没有写「退役」**去猜；
 *     · 16:53 有人实时改仓库树，只能靠 mtime 猜是谁；
 *     · 69 交接后该通知谁，没有可信的"最近谁动过这个岗位"。
 *   所以：**在必经写入点各追加一行 JSONL**，零 token（不调模型、不写提示词），
 *   读侧另做（只给派生摘要，不给原文）。
 *
 * 落位：`<stateDir>/ledger/YYYY-MM-DD.jsonl`，一行一条事件（**追加写，只增不改**）。
 *   · 按日分文件 ⇒ 单文件不会无限长，"读某一天"是一次顺序读；
 *   · 不做索引、不做去重：事件流的价值在"全"，派生交给读侧；
 *   · 与 `messaging.js` 的 inbox 同一种形态（一行一条 JSON），但不分配 seq——
 *     事件不需要严格总序，`ts` + 文件内追加顺序足够（同一毫秒内两条也对得上）。
 *
 * 纪律（沿用 ui-open.js 的两条）：
 *   1. **永不抛**：拿不到 stateDir / 目录不可写 / 磁盘满 ⇒ 回 `{ok:false, reason}`，
 *      调用方（工具/命令收口）**绝不因此改工具回执**——记账失败不该让一次认领变成失败。
 *   2. **不记正文**：投递消息只记 `chars`（长度），不记内容。事件流是"谁做了什么"，
 *      不是聊天记录副本（否则等于把会话内容抄第二份进盘）。
 *
 * 不做什么（写清楚，免得下一个人以为漏了）：
 *   · 不读、不汇总、不开工具——读侧是 68 的后半，另做（只读工具 `list_ledger` ＋ 索引派生）。
 *   · 不接管 `audit.jsonl`：那条老管道只有 `/pause-all` 用（至今 0 条），本模块由它**转调**过来
 *     （commands.js 的 appendAudit 改成写这里），两条并存但只有一份真值。
 */

import fs from 'node:fs'
import path from 'node:path'
import { messageOf, stateRoot } from './shared.js'

/** `kind` 只认这四个（68 的口径）：session（生命周期）/ command（斜杠命令）/ gui（界面写）/ work（模型干活）。 */
export const LEDGER_KINDS = ['session', 'command', 'gui', 'work']

/**
 * 会产生后果的工具（只读查询工具不进事件流，否则每天几千条噪声）。
 *
 * ⚠️ 1.0（T16a-1，2026-11-02）：这张表**必须跟工具面一起走**。
 * 上一版只有旧名字（`claim`/`send`/…），工具面收敛到 11 个之后，`send` 根本不在表里 ⇒
 * 12:07 那次投递**一个事件都没写**（体系主查账当场发现）。工具改名/收敛时，这张表要同步改，
 * 否则等于给审计开了个静默缺口。
 */
export const WRITE_TOOLS = new Set([
  // 五原语（1.0 唯一的治理入口）
  'post',
  'claim',
  'handoff',
  'release',
  'terminate',
  // 通讯面 + 建会话 + 模型分派
  'send',
  'create_domain_session',
  'set_model',
  'set_default_model',
])

/** 工具名 → 动作名（人读的词，别让读侧再猜一遍）。 */
const TOOL_ACTION = {
  post: 'post',
  claim: 'claim',
  handoff: 'handoff',
  release: 'release',
  terminate: 'terminate',
  create_domain_session: 'create-session',
  send: 'deliver',
  set_model: 'set-model',
  set_default_model: 'set-default-model',
}

/** 动作 → kind：生命周期动作是 session，其余工具是 work（命令/界面由各自的收口传自己的 kind）。 */
const SESSION_ACTIONS = new Set(['claim', 'release', 'set-state', 'create-session', 'retire', 'handoff', 'release-post'])

/**
 * 事件目录；解析不出 `<home>`（连 stateDir 都没有）⇒ null。
 * 与 ui-open.js 一样走 `stateRoot()`，不自己拼 home（否则又一份"体系根"实现）。
 */
export function ledgerDir(stateDir) {
  const base = stateRoot(stateDir)
  return base ? path.join(base, 'ledger') : null
}

/** `YYYY-MM-DD`（**本地时间**：人按自己的日期找"昨天那条"）。 */
export function dayStamp(date) {
  const d = date instanceof Date ? date : new Date(date === undefined ? Date.now() : date)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 某一天的事件文件绝对路径；无 stateDir ⇒ null。 */
export function ledgerFile(stateDir, date) {
  const dir = ledgerDir(stateDir)
  if (!dir) return null
  return path.join(dir, `${dayStamp(date)}.jsonl`)
}

/** traceId：一条事件一个短号（`led-<时间36>-<随机4>`），便于在别处引用/对账。 */
export function newTraceId(nowMs) {
  const t = Math.floor(nowMs === undefined ? Date.now() : nowMs).toString(36)
  const r = Math.random().toString(36).slice(2, 6).padEnd(4, '0')
  return `led-${t}-${r}`
}

/**
 * 追加**一条**事件。永不抛。
 *
 * @param stateDir 插件 config.stateDir（可空 ⇒ 回 no-state-dir，不写）
 * @param event    至少给 {action}；其余字段见 buildEvent()
 * @returns {{ok:boolean, file:string|null, traceId:string|null, bytes:number|null, error:string|null, reason?:string}}
 */
export function recordEvent(stateDir, event) {
  const traceId = event && typeof event.traceId === 'string' && event.traceId ? event.traceId : newTraceId()
  try {
    const file = ledgerFile(stateDir, event && event.ts)
    if (!file) {
      return { ok: false, file: null, traceId: null, bytes: null, error: 'stateDir 未配置', reason: 'no-state-dir' }
    }
    const line = JSON.stringify(buildEvent(event, traceId))
    fs.mkdirSync(path.dirname(file), { recursive: true })
    // 单行一次追加：NTFS 上小于 4KB 的 O_APPEND 写是原子的，两条同时写不会交错。
    // 这里**不**去抢 domains 锁——记账不能因为「有人正在改账本」就丢证据。
    fs.appendFileSync(file, line + '\n', 'utf8')
    return { ok: true, file, traceId, bytes: Buffer.byteLength(line, 'utf8'), error: null }
  } catch (error) {
    return { ok: false, file: null, traceId: null, bytes: null, error: messageOf(error), reason: 'write-failed' }
  }
}

/** 归一化一条事件：字段白名单 + 截断，保证落盘形状稳定（读侧才敢按 schema 读）。 */
export function buildEvent(event, traceId) {
  const src = event && typeof event === 'object' ? event : {}
  const kind = LEDGER_KINDS.includes(src.kind) ? src.kind : 'work'
  const out = {
    v: 1,
    ts: typeof src.ts === 'string' && src.ts ? src.ts : new Date().toISOString(),
    kind,
    action: clip(src.action, 40) || 'unknown',
    sessionId: clip(src.sessionId, 80) || null,
    duty: clip(src.duty, 120) || null,
    target: clip(src.target, 160) || null,
    outcome: clip(src.outcome, 40) || null,
    wrote: src.wrote === true ? true : src.wrote === false ? false : null,
    traceId,
  }
  if (src.detail && typeof src.detail === 'object') out.detail = smallDetail(src.detail)
  return out
}

/** detail 只留标量、最多 12 个键——事件流不是回执副本，放不下也不该放。 */
function smallDetail(detail) {
  const out = {}
  let n = 0
  for (const [k, v] of Object.entries(detail)) {
    if (n >= 12) break
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) {
      out[clip(k, 30)] = typeof v === 'string' ? clip(v, 120) : v
      n += 1
    } else if (Array.isArray(v) && v.length <= 8 && v.every((x) => ['string', 'number'].includes(typeof x))) {
      out[clip(k, 30)] = v.map((x) => (typeof x === 'string' ? clip(x, 60) : x))
      n += 1
    }
  }
  return out
}

function clip(value, max) {
  const s = value === undefined || value === null ? '' : String(value)
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/* --------------------------------------------------------------- 收口层（工具/命令） */

/**
 * 工具收口：从一次工具调用派生事件。**只读工具返回 null**（不进事件流）。
 *
 * 入参就是 `registerTool` 包装里现成的东西：`definition.name`、`callArgs`（[input, exec]）、
 * 以及 `execute()` 的回执。全部字段都按"拿不到就 null"处理，绝不因为取不到某个 id 就不记账。
 */
export function eventFromToolCall({ name, callArgs, receipt }) {
  if (!WRITE_TOOLS.has(name)) return null
  const r0 = receipt && typeof receipt === 'object' ? receipt : {}
  // ⚠️ **没写盘的调用不记账**（2026-10-28 实测教训）：`robustness` R26/R28/R29 与 `smoke` 都是既有硬契约——
  // "拒绝路径零写盘、连状态目录都不该建"。事件流若在拒绝时也追加一行，就会凭空造出
  // `<stateDir>/ledger/`，把那些契约撞红。要记"谁试过但被拒"，得先改那条契约（改严不放宽）。
  // 判据按**回执怎么说"有没有写"**，不看 `ok`：拒绝回执有三种形状
  //   ① `{outcome:'invalid', wrote:false, wroteNothing:true}`（缺 confirm）
  //   ② `{outcome:'invalid', reason:'global-key-is-star'}`（**连 wrote 都没有**）
  //   ③ `{ok:false, ...}`（闸/服务不可用）
  // ——第一版只判 `ok===false` 打空，第二版漏了 ②，R26 与 R28 各红一次。`invalid` 是这套代码里
  // 「校验没过、一个字节没写」的统一口径（pause.js 12 处 + declaration.js 5 处），按它判才不漏。
  if (r0.outcome === 'invalid' || r0.ok === false || r0.wrote === false || r0.wroteNothing === true) return null
  const input = (callArgs && callArgs[0]) || {}
  const exec = callArgs && callArgs[1]
  const sessionId = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : null
  const action = TOOL_ACTION[name] || name
  const r = receipt && typeof receipt === 'object' ? receipt : {}
  const detail = {}
  // 只挑几个"以后查账真的会用到"的标量；别把整张回执塞进来。
  for (const field of ['reason', 'scope', 'key', 'domain', 'project', 'short', 'queued', 'created', 'delivered', 'paused', 'retired']) {
    if (r[field] !== undefined && (r[field] === null || ['string', 'number', 'boolean'].includes(typeof r[field]))) {
      detail[field] = r[field]
    }
  }
  if (name === 'send') {
    // 只记长度，不记正文（事件流不是聊天记录副本）。
    detail.chars = typeof input.message === 'string' ? input.message.length : 0
    if (input.mode !== undefined) detail.mode = String(input.mode)
    // 1.0 A 案：自动拉活会真的启动一条会话，必须留痕（否则"副作用都留痕"这条就破了）。
    if (r.woke && typeof r.woke === 'object') {
      detail.wokeAttempted = r.woke.attempted === true
      detail.wokeOk = r.woke.ok === true
      if (r.woke.reason) detail.wokeReason = String(r.woke.reason)
    }
  }
  if (name === 'claim' || name === 'handoff' || name === 'release' || name === 'terminate' || name === 'post') {
    // 五原语：记下岗位键（回执里是 postId），读侧才不用靠 target 猜。
    if (r.post && r.post.postId) detail.postId = String(r.post.postId)
  }
  return {
    kind: SESSION_ACTIONS.has(action) ? 'session' : 'work',
    action,
    sessionId,
    // 岗位键：优先看回执（它会把裸短名解析成完整键），否则用入参。
    duty: r.key !== undefined ? String(r.key) : input.domain !== undefined ? String(input.domain) : null,
    target: r.target !== undefined && typeof r.target === 'string' ? r.target : input.target !== undefined ? String(input.target) : null,
    outcome: outcomeWord(r),
    wrote: r.wrote === true ? true : r.wrote === false ? false : null,
    detail,
  }
}

/** 命令收口：斜杠命令都会产生后果（连 /initialize 都写骨架），一律记。 */
export function eventFromCommandCall({ name, invocation, result }) {
  const agent = invocation && invocation.agent
  const rawInput = invocation && typeof invocation.rawInput === 'string' ? invocation.rawInput : ''
  const detail = { chars: rawInput.length }
  if (result && result.kind) detail.resultKind = String(result.kind)
  const action = name === 'pause-all' ? 'pause-all' : String(name || 'unknown')
  return {
    kind: 'command',
    action,
    sessionId: agent && agent.id ? String(agent.id) : null,
    duty: null,
    target: rawInput ? clip(rawInput, 160) : null,
    outcome: result && result.kind === 'error' ? 'error' : 'ok',
    wrote: null,
    detail,
  }
}

function outcomeWord(receipt) {
  const r = receipt && typeof receipt === 'object' ? receipt : {}
  if (r.ok === false) return r.retired === true ? 'refused-retired' : 'failed'
  if (typeof r.outcome === 'string' && r.outcome) return clip(r.outcome, 40)
  return r.ok === true ? 'ok' : null
}

/** 收口用的永不抛包装：`recordEvent` 已经永不抛，这里再兜一层（判据异常不该改回执）。 */
export function noteEvent(stateDir, event) {
  try {
    return recordEvent(stateDir, event)
  } catch (error) {
    return { ok: false, file: null, traceId: null, bytes: null, error: messageOf(error), reason: 'note-failed' }
  }
}

/* ------------------------------------------------------------------------ 读侧（最小） */

/**
 * 读侧最小实现（**给测试和诊断用，不是给模型的那个 `list_ledger` 工具**）：
 * 按日读回事件行，坏行**跳过并计数**（不因为一行坏了就整天空）。
 * 真正的读侧（派生摘要 + 只读工具）是 68 的后半，另做。
 */
export function readLedger(stateDir, options = {}) {
  const file = ledgerFile(stateDir, options.date)
  if (!file) return { ok: false, file: null, events: [], badLines: 0, error: 'stateDir 未配置', reason: 'no-state-dir' }
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    const code = error && error.code
    if (code === 'ENOENT') return { ok: true, file, events: [], badLines: 0, error: null, missing: true }
    return { ok: false, file, events: [], badLines: 0, error: messageOf(error), reason: 'read-failed' }
  }
  const events = []
  let badLines = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      if (parsed && typeof parsed === 'object') events.push(parsed)
      else badLines += 1
    } catch {
      badLines += 1
    }
  }
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : events.length
  return { ok: true, file, events: events.slice(-limit), badLines, error: null, total: events.length }
}

/** 派生摘要（只给计数与首尾时间，不给原文）——读侧对外就该长这样。 */
export function summarizeLedger(events) {
  const rows = Array.isArray(events) ? events : []
  const byAction = {}
  const byKind = {}
  const byActor = {}
  for (const e of rows) {
    const a = e && e.action ? String(e.action) : 'unknown'
    const k = e && e.kind ? String(e.kind) : 'unknown'
    const s = e && e.sessionId ? String(e.sessionId) : '(未知)'
    byAction[a] = (byAction[a] || 0) + 1
    byKind[k] = (byKind[k] || 0) + 1
    byActor[s] = (byActor[s] || 0) + 1
  }
  const stamps = rows.map((e) => (e && typeof e.ts === 'string' ? e.ts : '')).filter(Boolean).sort()
  return {
    total: rows.length,
    byAction,
    byKind,
    byActor,
    first: stamps.length ? stamps[0] : null,
    last: stamps.length ? stamps[stamps.length - 1] : null,
  }
}

export { TOOL_ACTION }
