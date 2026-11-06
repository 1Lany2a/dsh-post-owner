/**
 * dsh-post-owner — 告示板（T11，SPEC §5 T11）。
 *
 * 一句话：本文件只做一件事 —— 把**账本 + 事件流**现算成 `state/board.json` 这份**派生视图**，
 * 再让调用方读回来。它不排队、不投递、不拥有任何状态。
 *
 * 如实说明（2026-11-06，F6 止血；拍板 D10「先 B 后 A」里的 B）：
 *
 *   1. **告示板是派生视图，永远不是第二真值。**
 *      `state/board.json` 由 `posts.json` + `ledger/YYYY-MM-DD.jsonl` 现算，可随时删、随时重建
 *      （`doctor.repairState` 重建的就是它）。任何"改岗位状态"的动作只走 `primitives.js` 的账本事务，
 *      绝不经过本文件；GUI 与 `board` 工具读到的是投影，不是可写账本。
 *
 *   2. **今天没有「待投队列」。**
 *      历史设计是三步：① 落盘 board.json → ② 把「该通知谁」写进 `state/board-outbox.jsonl`
 *      → ③ `drainBoard()` 投递。实测（已审计）：第 ②③ 步**从来没有任何生产者** ——
 *      `state/board-outbox.jsonl` 一次都没被创建过，`publishBoard` / `drainBoard` 在生产代码里的调用点数 = 0，
 *      回执里的待投数字永远是 0（它描述的那个队列根本不存在）。
 *      所以这条链路**已整体移除**：`publishBoard` / `drainBoard` / `enqueueBoardNotice` /
 *      `boardRecipients` / `readBoardOutbox` / `boardOutboxFile` / `BOARD_OUTBOX_FILE_NAME`
 *      都不再导出、也不再留在本文件里。留着它比删掉更危险：它会让下一个读代码的人以为通知在排队。
 *
 *   3. **真正在用的通知路径是 `lib/core/handoff-notice.js`，而且是「当场投递」。**
 *      `appendInboxRecord` 先落盘 → `deliverToAgent(followup)` 真唤醒 → 成功标 `delivered`，
 *      失败（对方离线 / 刚好关窗）**留 pending**。**当前版本里没有重投者**：没有启动扫、没有定时扫、
 *      没有租约认领，那条 pending 会一直躺着。所以目标离线时通知**等于丢失**；
 *      回执里的 `outcome:'queued'` 只是如实描述「它躺在 inbox 里」，不是「稍后会送」。
 *
 *   4. **要恢复排队能力，得先有真正的重投者**（启动扫 + 定时扫 + `claimInboxDelivery` 租约认领 + 终态回写），
 *      那是独立的一步（D10 的 A），不是在这里补两行。
 *
 * 纪律：本模块**永不抛**（派生视图坏了就降级，绝不让 GUI / doctor 因为一条坏事件整块崩掉）；
 *       没有 stateDir / 目录不存在 ⇒ 回 `{ok:false, error}`，不建目录。
 */

import fs from 'node:fs'
import path from 'node:path'
import { parseEventLine, summarizeEvent } from './events.js'
import { postsCountsOf, postsView, readBook, readEvents, writeBookAtomic } from './posts.js'

export const BOARD_FILE_NAME = 'board.json'
export const BOARD_SCHEMA_VERSION = 1
export const BOARD_RECENT_EVENTS = 20

/** 一条事件读不懂时的降级文案（中文占位，永远不含 `null` 字样）。 */
const BAD_EVENT_SUMMARY = '一条读不懂的事件'

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function messageOf(error) {
  return error && error.message ? error.message : String(error)
}
function nowIso() {
  return new Date().toISOString()
}
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
function emptyCounts() {
  return { total: 0, staffed: 0, vacant: 0, terminated: 0 }
}

export function boardFile(stateDir) {
  const root = textOf(stateDir)
  return root ? path.join(root, BOARD_FILE_NAME) : null
}

/* ---------------------------------------------------------------- 最近事件摘要 */

/**
 * 旧字段（`operationId` / `operationType` / `postName` / `newOwner` / `result`）**原样保留**，
 * 因为 GUI 可能还在读它们（`gui-contract` 会核对回执/界面形状）。新行从 payload 里取，旧行从行上取。
 */
function legacyFieldsOf(row, event) {
  const safe = isPlainObject(row) ? row : {}
  const payload = isPlainObject(event && event.payload) ? event.payload : {}
  return {
    operationId: textOf(safe.operationId) || textOf(event && event.operationId) || null,
    operationType: textOf(safe.operationType) || textOf(payload.operationType) || null,
    postName: textOf(safe.postName) || textOf(payload.postName) || null,
    newOwner: textOf(safe.newOwner) || textOf(payload.newOwner) || null,
    result: textOf(safe.result) || textOf(payload.result) || null,
  }
}

/**
 * 一条事件的摘要。**永不抛**；读不懂 ⇒ 回 `null`，由调用方降级。
 *
 * 为什么要有 `/null/i` 兜底：`summarizeEvent`（events.js）已经保证任何缺失字段都用中文占位词，
 * 但 board 是派生视图、读数被 GUI 直接渲染 —— 只要摘要里出现 `null` 字样，人看到的就是今天的病。
 * 所以这里再做一次机械过滤：宁可降级成「一条读不懂的事件」，也不把 `null` 端到用户面前。
 */
function summaryFieldsOf(event) {
  const out = summarizeEvent(event)
  const summary = textOf(out && out.summary)
  if (!summary || /null/i.test(summary)) return null
  return {
    eventType: textOf(out.eventType) || 'unknown',
    ts: textOf(out.ts) || null,
    actorSessionId: textOf(out.actorSessionId) || null,
    postId: textOf(out.postId) || null,
    summary,
  }
}

/** 读不懂的那一条：形状与正常条目**一致**（不多不少），只是内容降级。 */
function badRecentEntry(row) {
  const safe = isPlainObject(row) ? row : {}
  return {
    eventType: 'unknown',
    ts: textOf(safe.ts) || textOf(safe.occurredAt) || null,
    actorSessionId: null,
    postId: null,
    summary: BAD_EVENT_SUMMARY,
    operationId: textOf(safe.operationId) || null,
    operationType: textOf(safe.operationType) || null,
    postName: textOf(safe.postName) || null,
    newOwner: textOf(safe.newOwner) || null,
    result: textOf(safe.result) || null,
  }
}

/**
 * 最近事件的一行。**任何输入都不许炸**：`null` / `'not json'` / `{}` / 数字 / 数组
 * 一律经 `parseEventLine` 判死，再降级成 `badRecentEntry`。
 */
function recentEntryOf(row) {
  try {
    const parsed = parseEventLine(row)
    if (!parsed || parsed.ok !== true || !parsed.event) return badRecentEntry(row)
    const merged = summaryFieldsOf(parsed.event)
    if (!merged) return badRecentEntry(row)
    return { ...legacyFieldsOf(row, parsed.event), ...merged }
  } catch {
    return badRecentEntry(row)
  }
}

/** 岗位表的只读投影；坏 book 回空数组（派生视图不因为账本形状怪就炸）。 */
function safePostsOf(book) {
  try {
    return postsView(book)
      .filter((row) => isPlainObject(row))
      .map((row) => ({
        postId: row.postId,
        name: row.name,
        layer: row.layer,
        project: row.project,
        state: row.state,
        ownerSessionId: row.ownerSessionId,
        since: row.since,
        revision: row.revision,
        terminatedAt: row.terminatedAt,
      }))
  } catch {
    return []
  }
}

function safeCountsOf(book) {
  try {
    const counts = postsCountsOf(book)
    return {
      total: Number(counts.total) || 0,
      staffed: Number(counts.staffed) || 0,
      vacant: Number(counts.vacant) || 0,
      terminated: Number(counts.terminated) || 0,
    }
  } catch {
    return emptyCounts()
  }
}

/**
 * 派生告示板（**纯函数**，不写盘、**不修改传入的 book**）：岗位表 + 三态计数 + 最近 N 条事件摘要。
 * 事件摘要**不记正文**（SPEC §3.2：投递只记 chars），只留"谁做了什么"。
 *
 * 摘要走 `events.js` 的 `summarizeEvent()`（按 `eventType` 取意，两套旧 schema 都能读懂），
 * 并保留旧的 5 个字段做兼容。**永不抛**：任何一条坏事件只影响它自己那一行。
 */
export function buildBoard(book, events = []) {
  const rows = Array.isArray(events) ? events : []
  let recent = []
  try {
    recent = rows.slice(-BOARD_RECENT_EVENTS).map((row) => recentEntryOf(row))
  } catch {
    recent = []
  }
  return {
    schemaVersion: BOARD_SCHEMA_VERSION,
    generatedAt: nowIso(),
    posts: safePostsOf(book),
    counts: safeCountsOf(book),
    recent,
  }
}

/** 先落盘：把派生视图写成 `board.json`（原子）。失败不抛；账本坏了就**不写**。 */
export function refreshBoard(stateDir, options = {}) {
  const file = boardFile(stateDir)
  if (!file) return { ok: false, board: null, error: 'stateDir 未配置' }
  const read = readBook(stateDir)
  if (!read.ok) return { ok: false, board: null, error: `账本读不懂：${read.error}`, code: read.code }
  const events = readEvents(stateDir, { limit: BOARD_RECENT_EVENTS }).entries
  const board = buildBoard(read.book, events)
  try {
    // 复用账本的原子写（唯一名 tmp + rename 重试），不另造一套。
    fs.mkdirSync(path.dirname(file), { recursive: true })
    writeBookAtomic(file, { ...board, ...(options.extra && typeof options.extra === 'object' ? options.extra : {}) })
    return { ok: true, board, file, error: null }
  } catch (error) {
    return { ok: false, board, error: messageOf(error), file }
  }
}

/** 读回告示板（只读；坏文件当"还没生成"，不抛）。 */
export function readBoard(stateDir) {
  const file = boardFile(stateDir)
  if (!file) return { ok: false, board: null, error: 'stateDir 未配置' }
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'))
    return { ok: true, board: json, error: null, file }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, board: null, error: null, file }
    return { ok: false, board: null, error: messageOf(error), file }
  }
}
