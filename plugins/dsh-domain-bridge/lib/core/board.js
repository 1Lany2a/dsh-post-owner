/**
 * dsh-post-owner — 告示板（T11，SPEC §5 T11）。
 *
 * 三件事，顺序不能反：
 *   1. **先落盘**：`state/board.json` 是**派生视图**（可随时重建），由账本 + 事件流派生；
 *   2. **再落盘待投**：身份变化时，把「该通知谁」写成 `state/board-outbox.jsonl` 里的一行
 *      （`delivered:false`）——**这是事实，dsh 重启也不丢**；
 *   3. **最后 inject**：`drainBoard()` 读 pending → 投递 → 标记 `delivered`。
 *      投递失败不回滚告示板（告示板已经是事实），留 pending 等启动补投。
 *
 * 为什么必须是这个顺序：inject 在 dsh 重启时会被整体取消（SPEC §8 已知坑）。先 inject 后落盘
 * 就意味着「重启一次，通知永远丢了」；反过来则最坏是「重复投一次」，可接受。
 *
 * 纪律：本模块**永不抛**；没有 stateDir / 目录不存在 ⇒ 回 `{ok:false, reason}`，不建目录。
 */

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { postsCountsOf, postsView, readBook, readEvents, writeBookAtomic, writeTextAtomic } from './posts.js'

export const BOARD_FILE_NAME = 'board.json'
export const BOARD_OUTBOX_FILE_NAME = 'board-outbox.jsonl'
export const BOARD_SCHEMA_VERSION = 1
export const BOARD_RECENT_EVENTS = 20

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function messageOf(error) {
  return error && error.message ? error.message : String(error)
}
function nowIso() {
  return new Date().toISOString()
}
function newNoticeId() {
  return `bd-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

export function boardFile(stateDir) {
  const root = textOf(stateDir)
  return root ? path.join(root, BOARD_FILE_NAME) : null
}
export function boardOutboxFile(stateDir) {
  const root = textOf(stateDir)
  return root ? path.join(root, BOARD_OUTBOX_FILE_NAME) : null
}

/**
 * 派生告示板（**纯函数**，不写盘）：岗位表 + 三态计数 + 最近 N 条事件摘要。
 * 事件摘要**不记正文**（SPEC §3.2：投递只记 chars），只留"谁做了什么"。
 */
export function buildBoard(book, events = []) {
  const posts = postsView(book)
  const recent = (Array.isArray(events) ? events : [])
    .slice(-BOARD_RECENT_EVENTS)
    .map((row) => ({
      operationId: textOf(row.operationId) || null,
      operationType: textOf(row.operationType) || null,
      postId: textOf(row.postId) || null,
      postName: textOf(row.postName) || null,
      newOwner: textOf(row.newOwner) || null,
      ts: textOf(row.ts) || null,
      result: textOf(row.result) || null,
    }))
  return {
    schemaVersion: BOARD_SCHEMA_VERSION,
    generatedAt: nowIso(),
    posts: posts.map((row) => ({
      postId: row.postId,
      name: row.name,
      layer: row.layer,
      project: row.project,
      state: row.state,
      ownerSessionId: row.ownerSessionId,
      since: row.since,
      revision: row.revision,
      terminatedAt: row.terminatedAt,
    })),
    counts: postsCountsOf(book),
    recent,
  }
}

/** 先落盘：把派生视图写成 `board.json`（原子）。失败不抛。 */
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

/** 该通知谁：所有**活跃岗位的负责人**（可以排除发起人自己）。 */
export function boardRecipients(book, options = {}) {
  const except = new Set(
    (Array.isArray(options.except) ? options.except : options.except ? [options.except] : []).map((value) => textOf(value)),
  )
  const out = []
  for (const post of Object.values((book && book.posts) || {})) {
    const owner = textOf(post.ownerSessionId)
    if (!owner || textOf(post.terminatedAt) || except.has(owner)) continue
    if (!out.includes(owner)) out.push(owner)
  }
  return out
}

/**
 * 「先落盘再 inject」的落盘那一半：把一条待投通知追加进 outbox。
 * **目录不存在就不写**（与拒绝零写盘同一口径：这里不是拒绝，是"还没有账本"）。
 */
export function enqueueBoardNotice(stateDir, notice = {}) {
  const file = boardOutboxFile(stateDir)
  if (!file) return { ok: false, id: null, error: 'stateDir 未配置' }
  const record = {
    id: textOf(notice.id) || newNoticeId(),
    at: textOf(notice.at) || nowIso(),
    kind: textOf(notice.kind) || 'identity-change',
    action: textOf(notice.action) || null,
    postId: textOf(notice.postId) || null,
    summary: textOf(notice.summary) || null,
    recipients: Array.isArray(notice.recipients) ? notice.recipients.map((value) => textOf(value)).filter(Boolean) : [],
    delivered: false,
    deliveredAt: null,
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
    return { ok: true, id: record.id, record, error: null }
  } catch (error) {
    return { ok: false, id: record.id, error: messageOf(error) }
  }
}

/** 读 outbox（坏行跳过）。 */
export function readBoardOutbox(stateDir) {
  const file = boardOutboxFile(stateDir)
  if (!file) return { ok: false, entries: [], error: 'stateDir 未配置' }
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, entries: [], error: null }
    return { ok: false, entries: [], error: messageOf(error) }
  }
  const entries = []
  for (const line of text.split(/\r?\n/)) {
    const clean = line.trim()
    if (!clean) continue
    try {
      const row = JSON.parse(clean)
      if (row && typeof row === 'object') entries.push(row)
    } catch {
      /* 坏行跳过 */
    }
  }
  return { ok: true, entries, error: null }
}

/**
 * 投递 pending 通知（启动时也调它做「补投」）。
 * `deliver(record)` 由调用方注入（真机是 agents/inject，测试是假件）。
 * 投递成功才标 `delivered:true`；失败留 pending，下次再试。
 */
export async function drainBoard(stateDir, deliver, options = {}) {
  const read = readBoardOutbox(stateDir)
  if (!read.ok) return { ok: false, delivered: 0, failed: 0, pending: 0, error: read.error }
  const entries = read.entries
  const pending = entries.filter((row) => row && row.delivered !== true)
  if (!pending.length) return { ok: true, delivered: 0, failed: 0, pending: 0, error: null }

  let delivered = 0
  let failed = 0
  const results = []
  for (const row of pending) {
    let ok = false
    let error = null
    try {
      const out = typeof deliver === 'function' ? await deliver(row) : { ok: false, error: 'no-deliver' }
      ok = Boolean(out && out.ok === true)
      error = out && out.error ? String(out.error) : null
    } catch (err) {
      ok = false
      error = messageOf(err)
    }
    if (ok) {
      row.delivered = true
      row.deliveredAt = nowIso()
      delivered += 1
    } else {
      failed += 1
    }
    results.push({ id: row.id, ok, error })
  }
  // 标记投递状态（**按行重写**：outbox 是 JSONL，不能整包 JSON.stringify，否则读侧按行解析会全挂）
  const file = boardOutboxFile(stateDir)
  try {
    const body = entries.map((row) => JSON.stringify(row)).join('\n') + (entries.length ? '\n' : '')
    writeTextAtomic(file, body)
  } catch (error) {
    return { ok: false, delivered, failed, pending: pending.length - delivered, error: messageOf(error), results }
  }
  const stillPending = !(options && options.stop) && entries.filter((row) => row && row.delivered !== true).length
  return { ok: true, delivered, failed, pending: stillPending, error: null, results }
}

/** 身份证变化时的一步到位：落盘告示板 + 落盘待投 + 立刻尝试投递。 */
export async function publishBoard(stateDir, deps = {}) {
  const refreshed = refreshBoard(stateDir)
  const read = readBook(stateDir)
  const recipients = read.ok ? boardRecipients(read.book, { except: deps.except }) : []
  const enqueued = recipients.length
    ? enqueueBoardNotice(stateDir, {
        kind: textOf(deps.kind) || 'identity-change',
        action: textOf(deps.action) || null,
        postId: textOf(deps.postId) || null,
        summary: textOf(deps.summary) || null,
        recipients,
      })
    : { ok: true, id: null, record: null }
  const drained = typeof deps.deliver === 'function' ? await drainBoard(stateDir, deps.deliver) : { ok: true, delivered: 0, failed: 0, pending: recipients.length }
  return {
    ok: refreshed.ok && enqueued.ok,
    board: refreshed.board || null,
    noticeId: enqueued.id || null,
    recipients,
    drain: drained,
    error: refreshed.error || enqueued.error || null,
  }
}
