/**
 * ⚠️ 本文件属于 **L3 宿主适配层**（内核解耦 wave5，2026-11-06 从 `lib/core/` 整文件搬来）。
 *
 * 为什么它不在 core：它需要宿主能力（`ctx`），而 `lib/core/` 是**只认账本与规则**的内核。
 * 搬家方式：**纯移动、零逻辑改动**——只重写相对 import 路径，其余逐字保留。
 *
 * 依赖方向：adapters → core 允许；**core → adapters 一行都不许**。
 * 原位置 `lib/core/messaging.js` 保留了一个转发层，等最后的收口波把它删掉。
 */
/**
 * dsh-domain-bridge — send delivery and the persisted inbox queue.
 *
 * Split out of the single-file lib/bridge.js in v0.6.3 (pure move: no behaviour change).
 * The package entry point stays lib/bridge.js, which re-exports this module.
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { PLUGIN, TRACE_ID, TRACE_ID_V041, loadIndex, shortId, describe, stateDirs, stateRoot, queueScopeOf, inboxFileFor, stateFileName, isSessionIdLike, messageOf } from '../../core/shared.js'
import { liveTopLevel } from './host-glue.js'
import { warn, tool } from './tools.js'
// 唯一名 tmp + rename 重试的写盘通道：**复用 fsx.js 的那一份**（勿在本模块另写一套）。
// 固定名 `<file>.tmp` 在两进程并发重写同一队列时会静默丢写（审计 P1-02 已复现）。
// withDomainsLock：同一个模块里的跨进程 `.lock` 通道，本模块把它改名成 withFileLock 复用（见下）。
import { writeAtomicUnique, withDomainsLock, withFileLock } from '../../core/fsx.js'
// 1.0（T17 收尾）：暂停（pause.js）整族能力已下线，所以这里不再 import 暂停判定/文案函数。
// 1.0（T17 收尾）：声明册（declaration.js）的 `loadDeclarations` / `readOwnersBook` / `resolveTarget`
// 也不再 import —— `send` 的「岗位 → 负责人」只认账本（见下面的 resolveTargetByLedger）。
import { dutiesOf, describeSelf, resolvePostByLedger } from '../../core/identity.js'
import { offlineCandidateId, optionalService, resolveWakeWiring, resumeSession } from './session-factory.js'
// 1.0（T17 收尾）：`岗位 → 负责人` 的唯一真值是 `posts.json`；回执里的岗位形状用 `postInfo()`
// （统一投影，2.0 起住在 posts.js，不再本文件各留一份）。
import { readBook, postInfo } from '../../core/posts.js'

export const INBOX_PENDING = 'pending'
export const INBOX_DELIVERED = 'delivered'
export const INBOX_FAILED = 'failed'
export const INBOX_WITHDRAWN = 'withdrawn'
/**
 * F-18（2026-10-24）：`delivering` = **投递中的中间态**（租约），不是第四个终态。
 *
 * 契约变化（INV-05 必须照这个读）：终态**仍然只有** `delivered` / `failed` / `withdrawn`；
 * `delivering` 只在一段**有上限的窗口**内出现（`claimInboxDelivery()` 拿到租约 ⇒ 投递 ⇒
 * `updateInboxStatus()` 落到终态）。它存在的唯一理由是让"同一份 pending 快照被两路 drain 各投一次"
 * 变成"后到的那一路读到租约就跳过"；顺带让**崩溃**留下的记录可被下一次 drain 按 TTL 重新认领
 * （`DELIVERING_STALE_MS`，超时即视为"上一个投递者已经死了"）。
 * 因此：`pending` 计数**不再包含**正在投的那条（窗口极短）；`withdraw_domain_message` 在窗口内
 * 会回 `not-pending`（不假装撤回）；崩溃恢复由下一次 drain 负责，不靠人。
 */
export const INBOX_DELIVERING = 'delivering'

/**
 * `delivering` 租约的存活上限：**5 分钟**。超过它还没落终态 ⇒ 认定投递者已崩溃（或写终态连续失败），
 * 下一次 drain 会重新认领并重投。取值理由：一次 agent.followup/inject 是同步入队（毫秒级），
 * 5 分钟远大于任何正常投递 + 状态写盘时间，又短到不会让消息长期悬着。
 */
export const DELIVERING_STALE_MS = 5 * 60 * 1000

// 2.0（T16 收尾）：`withFileLock` 已搬到 `fsx.js`（通用文件锁，与「队列」这个业务概念无关）。
// 这里不再留第二份实现——同名函数从 fsx.js 导入即可。

/** JSONL read: one object per line; a broken line is skipped, never fatal. */
export function readInboxLines(file) {
  let text
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    return { records: [], existed: false, error: error && error.code === 'ENOENT' ? null : error?.message || String(error) }
  }
  const records = []
  let broken = 0
  for (const line of text.split('\n')) {
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const parsed = JSON.parse(trimmed)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) records.push(parsed)
      else broken++
    } catch {
      broken++
    }
  }
  return { records, existed: true, error: broken ? `${broken} 行读不懂（已跳过）` : null }
}

/**
 * F-20/F-21（2026-10-25）：给队列记录补上**文件内单调递增的 `seq`**。
 *
 * 为什么需要它：原来"最新一条"是按 `at` 字符串倒序取的，同毫秒入队时 `at` 全相等，
 * 稳定排序保留的其实是**文件行序（由旧到新）** ⇒ "最新"成了最早那条（F-21：撤错一条；
 * F-20：smoke 约 20% 概率随机变红）。
 *
 * 口径（向后兼容）：
 *   · 行里已有合法 `seq`（有限正整数）⇒ 原样信任；
 *   · 老行没有 `seq` ⇒ 用**文件内行序**补齐（第 1 行 = 1、第 2 行 = 2…），
 *     所以升级后老队列的先后关系与升级前完全一致，不丢消息、不改语义；
 *   · 混合文件（老行 + 新行）：缺 seq 的行取"上一行 seq + 1"，保证不会与已有 seq 撞号。
 * 只改内存里的副本，**不在这里写盘**（第一次 status 变更时由 rewriteInbox 顺带落盘）。
 * 返回 `{rows, lastSeq}`：`rows` 每条都带 `seq`，`lastSeq` 是文件内最大 seq（空文件 = 0）。
 */
export function assignInboxSeq(records) {
  let last = 0
  const rows = (Array.isArray(records) ? records : []).map((record) => {
    const raw = Number(record?.seq)
    const explicit = Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : null
    const seq = explicit === null ? last + 1 : explicit
    if (seq > last) last = seq
    return { ...record, seq }
  })
  return { rows, lastSeq: last }
}

/** 记录的 seq（读不懂 ⇒ 0：老行在读取时已补齐，这里只做兜底）。 */
export function inboxSeqOf(record) {
  const seq = Number(record?.seq)
  return Number.isFinite(seq) && seq > 0 ? seq : 0
}

/**
 * 队列先后顺序（「最新一条」的**唯一**口径；升序，负数表示 a 更早）。
 *
 *   · **同一个队列文件内**：只看 `seq` —— 这是唯一能区分"同毫秒"的单调量；
 *   · **跨队列**：每个文件各自从 1 递增，seq 之间没有可比性 ⇒ 先比 `at`，再比 seq、key、id
 *     兜底。兜底这几步只为"同毫秒也不再用稳定排序碰运气"，不假装跨文件有全局序号。
 *
 * 入参可以是记录本身，也可以是 `{key, record}` 包装（list_domain_queue / withdraw 用的是后者）。
 */
export function compareInboxOrder(a, b) {
  const ra = a && typeof a === 'object' && a.record ? a.record : a
  const rb = b && typeof b === 'object' && b.record ? b.record : b
  const ka = String((a && a.key) ?? ra?.key ?? '')
  const kb = String((b && b.key) ?? rb?.key ?? '')
  if (ka && kb && ka === kb) {
    const delta = inboxSeqOf(ra) - inboxSeqOf(rb)
    if (delta !== 0) return delta
  }
  const byAt = String(ra?.at ?? '').localeCompare(String(rb?.at ?? ''))
  if (byAt !== 0) return byAt
  const bySeq = inboxSeqOf(ra) - inboxSeqOf(rb)
  if (bySeq !== 0) return bySeq
  const byKey = ka.localeCompare(kb)
  if (byKey !== 0) return byKey
  return String(ra?.id ?? '').localeCompare(String(rb?.id ?? ''))
}

export function loadInbox(stateDir, key) {
  const file = inboxFileFor(stateDir, key)
  const read = readInboxLines(file)
  const { rows, lastSeq } = assignInboxSeq(read.records)
  const records = rows.map((record) => ({ ...record, key: record.key ?? String(key) }))
  return {
    file,
    existed: read.existed,
    error: read.error,
    records,
    lastSeq,
    total: records.length,
    pending: records.filter((record) => record.status === INBOX_PENDING).length,
  }
}

/**
 * Append ONE message line. `seq` 在**锁内**分配（读 max(seq) → +1 → 追加），
 * 所以两个进程/两路 drain 同时入队也不会拿到同一个号。
 *
 * 并发模型：沿用既有的**每队列文件一把锁**（`withFileLock` ⇒ `<inbox>.lock`，与
 * updateInboxStatus / claimInboxDelivery 同一个通道），不另发明计数器文件：
 *   · 每个队列文件内部独立递增 ⇒ 不需要跨进程的全局计数器，也不会有"计数器与队列不同步"的第二份真相；
 *   · 锁粒度＝单个队列，多个岗位互不拖慢；锁内只有"读一行文件 + 追加一行"（队列很小）；
 *   · 老队列不用迁移：`loadInbox()` 已按行序补齐 seq。
 * 拿不到锁 ⇒ 如实回 `{ok:false}`（绝不裸写：裸写会让两条拿到同一个 seq）。
 */
export function appendInboxRecord(stateDir, key, record, { idempotent = false } = {}) {
  const file = inboxFileFor(stateDir, key)
  const locked = withFileLock(file, () => {
    const inbox = loadInbox(stateDir, key)
    const previous = idempotent && inbox.records.find((item) => item.id === record.id)
    if (previous) {
      if (previous.from !== record.from || previous.message !== record.message || previous.replyTo !== record.replyTo) {
        return { ok: false, reason: 'operation-id-conflict' }
      }
      return { ok: true, file, record: previous, seq: previous.seq, replayed: true }
    }
    const next = { ...record, seq: inbox.lastSeq + 1 }
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, JSON.stringify(next) + '\n', 'utf8')
    return { ok: true, file, error: null, record: next, seq: next.seq }
  })
  if (locked.ok) return locked.value
  return {
    ok: false,
    file,
    reason: locked.reason === 'locked' ? 'locked' : 'lock-failed',
    error: locked.error ?? locked.reason ?? 'queue-lock-failed',
  }
}

/**
 * Rewrite the whole queue atomically (status changes only; append stays the hot path).
 * **自己不加锁**：整表替换必须与调用方的"先读"处在同一个临界区里，所以只由
 * `updateInboxStatus()` 在 `withFileLock(<inbox file>)` 内调用。裸调本函数 = 丢更新（已复现）。
 */
export function rewriteInbox(stateDir, key, records) {
  const file = inboxFileFor(stateDir, key)
  const body = records.map((record) => JSON.stringify(record)).join('\n') + (records.length ? '\n' : '')
  try {
    // 唯一名 tmp（`<file>.<pid>.<rand>.tmp`）+ rename 重试 ≤10 次 × 10ms：与
    // fsx.js 的 writeAtomicUnique **同款，勿各写一套**。
    // 旧写法（固定名 `<file>.tmp` + 单次 rename）在并发重写同一队列时会 ENOENT 或
    // 静默覆盖别人的整表（审计 P1-02 已复现）。
    const written = writeAtomicUnique(file, body)
    return { ok: true, file, bytes: written.bytes }
  } catch (error) {
    return { ok: false, file, error: messageOf(error) }
  }
}

/**
 * pending -> delivered|failed|withdrawn, in place. Returns the updated record (or a reason).
 *
 * **锁包住整段 read-modify-write**（load → 改 status → rewrite），锁粒度＝**每个队列文件一把**
 * （`<inbox>.lock`，不搞全局一把锁：多会话互不拖慢）。只锁 rewrite 无效——两个进程各拿一份旧
 * 快照、后写覆盖先写（审计 P1-02 第二半实测：40 条只落到 31，两进程各自都回 ok:20/failed:0）。
 * 拿不到锁 ⇒ 如实回 `reason:'locked'`，**绝不绕过锁裸写**。
 */
export function updateInboxStatus(stateDir, key, id, status, extra, expectedClaim) {
  const file = inboxFileFor(stateDir, key)
  const locked = withFileLock(file, () => {
    const inbox = loadInbox(stateDir, key)
    const index = inbox.records.findIndex((record) => record.id === id)
    if (index === -1) return { ok: false, reason: 'not-found', file: inbox.file }
    const before = inbox.records[index]
    if (expectedClaim && (before.status !== INBOX_DELIVERING || before.deliveringBy !== expectedClaim)) {
      return { ok: false, reason: 'claim-changed', file: inbox.file }
    }
    const next = { ...before, ...(extra || {}), status }
    inbox.records[index] = next
    const written = rewriteInbox(stateDir, key, inbox.records)
    if (!written.ok) return { ok: false, reason: 'write-failed', error: written.error, file: inbox.file }
    return { ok: true, file: inbox.file, before, record: next }
  })
  if (locked.ok) return locked.value
  return { ok: false, reason: locked.reason === 'locked' ? 'locked' : 'lock-failed', error: locked.error, file }
}

/**
 * 这条记录是不是**别人留下的、已经过期的** `delivering` 租约（＝上一个投递者崩了 / 写终态连续失败）。
 *
 * 判据只有一条：`status === 'delivering'` 且 `deliveringAt` 早于 `staleMs`（默认 5 分钟）。
 * `deliveringAt` 缺失或读不懂 ⇒ 一律当**过期**（宁可重投一次，也不让消息悬着——重复优于丢消息，
 * 与 drain 既有的 statusWriteFailures 口径一致）。
 * `status` 不是 delivering ⇒ 永远 false（pending 不是"过期租约"，它是正经的待投）。
 */
export function isStaleDelivering(record, nowMs, staleMs) {
  if (!record || record.status !== INBOX_DELIVERING) return false
  const at = Date.parse(String(record.deliveringAt ?? ''))
  if (!Number.isFinite(at)) return true
  const limit = Number.isFinite(Number(staleMs)) ? Number(staleMs) : DELIVERING_STALE_MS
  const now = Number.isFinite(Number(nowMs)) ? Number(nowMs) : Date.now()
  return now - at >= limit
}

/**
 * F-18：**原子认领**一条记录去投递（pending ⇒ delivering），锁内 read-modify-write。
 *
 * 这是"谁负责投这一条"的唯一裁决点，等价于一次 CAS：投递前先把它从 `pending` 推到 `delivering`，
 * 另一路（同进程的第二次 drain、或另一个进程的下一次 drain）再进来时读到 `delivering`/终态就
 * 回 `{ok:false, reason:'not-pending'}` —— 于是**同一条消息只会被投一次**。
 *
 * `expect` 语义（有意写死，不给调用方放宽）：
 *   · `pending`            ⇒ 认领成功；
 *   · `delivering` 且过期  ⇒ 认领成功（`reclaimed:true`，接管崩溃遗留的租约）；
 *   · `delivering` 未过期  ⇒ `not-pending`（别人正在投，别抢）；
 *   · delivered/failed/withdrawn ⇒ `not-pending`（已有终态，绝不重投）。
 *
 * 拿不到锁 ⇒ 如实回 `reason:'locked' | 'lock-failed'`，**绝不绕过锁裸写**（与 updateInboxStatus 同款）。
 * 永不抛错。
 */
export function claimInboxDelivery(stateDir, key, id, options) {
  const opts = options && typeof options === 'object' ? options : {}
  const staleMs = Number.isFinite(Number(opts.staleMs)) ? Number(opts.staleMs) : DELIVERING_STALE_MS
  const by = typeof opts.by === 'string' && opts.by ? opts.by : null
  const nowMs = Date.now()
  const file = inboxFileFor(stateDir, key)
  const locked = withFileLock(file, () => {
    const inbox = loadInbox(stateDir, key)
    const index = inbox.records.findIndex((record) => record.id === id)
    if (index === -1) return { ok: false, reason: 'not-found', file: inbox.file }
    const before = inbox.records[index]
    const reclaiming = before.status === INBOX_DELIVERING
    if (before.status !== INBOX_PENDING && !isStaleDelivering(before, nowMs, staleMs)) {
      return { ok: false, reason: 'not-pending', status: before.status ?? null, file: inbox.file }
    }
    const next = { ...before, status: INBOX_DELIVERING, deliveringAt: new Date(nowMs).toISOString(), deliveringBy: by }
    inbox.records[index] = next
    const written = rewriteInbox(stateDir, key, inbox.records)
    if (!written.ok) return { ok: false, reason: 'write-failed', error: written.error, file: inbox.file }
    return { ok: true, file: inbox.file, before, record: next, reclaimed: reclaiming }
  })
  if (locked.ok) return locked.value
  return { ok: false, reason: locked.reason === 'locked' ? 'locked' : 'lock-failed', error: locked.error, file }
}

/** Every queue file in the store, keyed by lower-cased domain key (dir read, degrades). */
export function loadInboxes(stateDir) {
  const dir = stateDirs(stateDir).inbox
  const out = { dir, byKey: new Map(), error: null, degraded: [], inferredKeys: 0, missingKeys: 0 }
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') out.error = error?.message || String(error)
    return out
  }
  for (const name of names.sort()) {
    if (!String(name).endsWith('.jsonl')) continue
    const read = readInboxLines(path.join(dir, name))
    // 有读不懂的行 ⇒ 如实列出来（降级不静默），但能读的行照样用。
    if (read.error) out.degraded.push({ file: String(name), error: read.error })
    const { rows } = assignInboxSeq(read.records)
    // F-22（2026-10-25）：缺 `key` 的行**不再静默跳过**。
    // 取舍：文件名是 `k-<sanitize 后的键>-<sha1>.jsonl`（`:`→`_`、截断 60 字符），**已经丢了原始键**，
    // 从文件名硬猜只会造出一个查不到的假键（比"看不见"更难排查）。所以这里按"能验证才补"：
    //   · 同文件里有别的行带 key，且该 key 算出来的文件名**正好等于本文件名** ⇒ 缺 key 的行归到它
    //     （记录进 degraded，`keySource:'sibling'`，回执里看得见）；
    //   · 验证不了 ⇒ 不猜，进 degraded（`keySource:null`），至少人能看见"有行没被收下"。
    let fileKey = null
    for (const record of rows) {
      const candidate = typeof record.key === 'string' && record.key ? record.key : null
      if (candidate && inboxFileNamesFor(candidate).includes(String(name))) {
        fileKey = candidate
        break
      }
    }
    let missingKey = 0
    for (const record of rows) {
      const ownKey = typeof record.key === 'string' && record.key ? record.key : null
      if (!ownKey) missingKey += 1
      const key = ownKey ?? fileKey
      if (!key) continue
      const bucket = out.byKey.get(key.toLowerCase()) || []
      bucket.push(record)
      out.byKey.set(key.toLowerCase(), bucket)
      if (!ownKey) out.inferredKeys += 1
    }
    if (missingKey) {
      out.missingKeys += missingKey
      out.degraded.push({
        file: String(name),
        error: `${missingKey} 行缺 key（${
          fileKey ? `已按同文件其它行的 key 补成 ${fileKey}` : '无法从文件名反推，已跳过'
        }）`,
        keySource: fileKey ? 'sibling' : null,
        rows: missingKey,
      })
    }
  }
  return out
}

/** 一个 key 可能对应的队列文件名（domains/inbox 两侧都用同一套命名；只用于"验证"文件名，不做反推）。 */
function inboxFileNamesFor(key) {
  const real = queueScopeOf(key)
  const scopes = new Set([real, 'domain', 'session'])
  const names = []
  for (const scope of scopes) names.push(stateFileName(key, scope) + '.jsonl')
  return names
}

/**
 * 一条被暂停拦下的消息 → 队列记录。**冻结**当时的 mode 与信封正文：恢复重投时逐字重放，
 * 不在恢复那一刻重新组信封（否则接收方看到的正文会随当天的措辞漂移）。
 * ⚠️ `content` 存的是**完整信封**（domainEnvelope 的产物），`source.kind` 由 domainMessage()
 *    在重投时重新组装为本插件名——**绝不是 'plugin'**（那会让接收方下一轮直接失败）。
 */
export function queuedRecord({ self, key, mode, envelope, text, replyTo, at, pausedByScopes }) {
  return {
    id: randomUUID(),
    at: at ?? new Date().toISOString(),
    key: String(key ?? ''),
    // v0.4.2：`scope` 记的是**这条队列所属目标自身的 scope**（岗位键 ⇒ domain；会话 id ⇒ session），
    // **不是**"当初被哪一级拦下"——能不能投只看它目标当下的 OR 判定（与由谁拦下无关）。
    // 当初的拦截级别另存 `pausedByScopes`（纯取证，不参与判定）。
    scope: queueScopeOf(key),
    from: self?.id ?? null,
    mode,
    replyTo: replyTo ?? null,
    content: String(envelope ?? ''),
    message: String(text ?? ''),
    status: INBOX_PENDING,
    pausedByScopes: Array.isArray(pausedByScopes) ? pausedByScopes : [],
    deliveredAt: null,
    failedReason: null,
    withdrawnAt: null,
    withdrawnBy: null,
  }
}

// --- derived state (算出来的；永不落盘) ---

/**
 * 派生状态：**两个轴 + 生命周期**。见 CHANGELOG.md v0.4.0 段。
 * 这是全插件**唯一**一处把两个轴揉成一个对外字符串的地方——拦截判定、list 展示、
 * 回执文案都从这里取值，避免"各处各写一套"。
 */
export function domainEnvelope({ self, text, replyKey, mode, label }) {
  const who = self?.id ?? '未知会话'
  const domains = self?.domains?.length ? `（岗位 ${self.domains.join('/')}）` : ''
  return [
    `【${label} · 来自 ${who}${domains}】`,
    String(text ?? ''),
    '',
    `（投递方式：${PLUGIN} ${mode}｜回复请用 send，target=${replyKey}）`,
  ].join('\n')
}

/**
 * Build the outbound v4 user message. The ONLY construction site in this plugin.
 *
 * ⚠️ v4 格式**拒收** `kind:'plugin'`（退役的包装形态）。用它会让**接收方会话**在下一轮
 *    直接失败："format v4 message requires a producer-owned source kind"
 *    （2026-10-10 实测踩到：发送方返回 delivered:true，接收方却连续两轮"本轮运行失败"，
 *     且因拒收发生在追加写入之前 ⇒ 接收方日志里**不留残骸**，事后极难定位）。
 *    v4 接纳规则（dsh-session-format-v3-to-v4 → message-sources.js → source()）：
 *    `kind` 必须是非空字符串、且不等于 'plugin'。这里用自己的生产者名做"直接来源"，
 *    并附结构化发件人，接收方可据此分辨"会话投的"与"人敲的"。
 * ⚠️ 必须交一条**完整的 v4 用户消息**：`id` + `role` + `content` + `source`，四个都要。
 *    官方入口（dsh-api-session-controller）是 `createUserMessage({content, source})`，
 *    来源 `@deepseek-ai/dsh-llm`：`{...input, role:'user', id: randomUUID()}` 再 deepFreeze。
 *    ⚠️ v0.1.1 只传了 `{content, source}` ⇒ **延期损坏**：当场能跑（内存里的消息不校验），
 *    但只要该会话被**重新加载**（重启 dsh / 重开窗口），核心 `adoptSessionEvent`
 *    就会拒收整条会话：「session event at seq N lacks an identified message」，
 *    表现为**会话打不开**（2026-10-10 实测污染 2 个会话：cc70bb51 seq 949/1019、
 *    817a3969 seq 42；2026-10-11 已按本形状修复这两个存档）。
 *    不 import `createUserMessage`：静态包新增顶层 import 一旦解析失败会让**宿主起不来**
 *    （体系 P15 红线：apply 抛错会让加载器硬失败）；改用 `node:crypto` 自造 id，产物与它逐字段一致。
 */
export function domainMessage({ self, envelope }) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: envelope }],
    source: { kind: PLUGIN, senderSessionId: self?.id ?? null },
  }
}

// --------------------------------------------------------------- delivery (single exit)

/**
 * 唯一的投递出口：send 与 v0.3.6 的「停机通知」都走这里，**不另造一套**。
 * `mode` 三选一（其余一律按 followup 处理，与 v0.3.3 的 else 分支一致）：
 *   steer  = 插到最近 step 边界（会唤醒）
 *   inject = 只塞上下文，不唤醒、不跑模型、零成本
 *   followup = 排一条普通下一轮 prompt 并唤醒
 * payload 必须是 domainMessage() 造出的**完整 v4 用户消息**（形状警示见 domainMessage 的注释）。
 * 本函数**不吞异常**：send 的抛错行为与 v0.3.3 逐字一致；需要降级的调用方自己包 try。
 */
export function deliverToAgent(agent, mode, payload) {
  if (mode === 'steer') {
    if (typeof agent?.steer !== 'function') return { ok: false, reason: 'steer-unsupported' }
    agent.steer(payload)
    return { ok: true, reason: null }
  }
  if (mode === 'inject') {
    if (typeof agent?.inject !== 'function') return { ok: false, reason: 'inject-unsupported' }
    agent.inject(payload)
    return { ok: true, reason: null }
  }
  if (typeof agent?.followup !== 'function') return { ok: false, reason: 'followup-unsupported' }
  agent.followup(payload)
  return { ok: true, reason: null }
}

// ---------------------------------------------- v0.9.x mode:'auto'（按 intent 自己判档）

/**
 * send 的 `mode` 新增第四档 `auto`：**插件自己判档**，调用方不必先知道对方在不在跑回合。
 *
 * 判档表（`resolveAutoMode`）：
 *   - 空闲（判不出在跑）⇒ 一律 `followup`。**刻意不用 steer**：steer 插在 step 边界上会打散前缀缓存，
 *     对一条已经停下来的会话更是毫无意义；
 *   - 在跑 + `intent='correct'` ⇒ `steer`（中途纠偏）；
 *   - 在跑 + `intent='task'`（默认）⇒ `followup`（排下一轮）；
 *   - 在跑 + `intent='context'` ⇒ `inject`（只进 inbox、不跑回合、零成本）。
 *
 * 「在不在跑」是**只读近似**（见 `isLikelyRunning`）：插件只知道在线/离线，权威状态要 harness 事件，
 * 所以这里读**会话存档尾部**。失败方向永远是"空闲"——错判成 steer 会把前缀缓存打散，错判成 followup
 * 只是多排一轮，代价小得多。为此判定**先按事件时间（其次序号）排序**（`orderEventsByTime`）：
 * 存档数组不保证有序，倒序输入曾把已收尾的回合判成在跑（实测 ASC=false / DESC=true ⇒ 误发 steer）。
 */
export const SEND_MODE_AUTO = 'auto'
/** intent 三档；不传/认不出的值一律 `'task'`（与「mode 不传＝followup」同一个口径：新参数不放严）。 */
export const SEND_INTENTS = ['correct', 'task', 'context']
/** 「最近 N 秒内还有写入」的新鲜窗口：90 s 覆盖一次带长工具调用的 step，又不至于把闲置会话当在跑。 */
export const AUTO_RUNNING_FRESH_MS = 90 * 1000
/** 出现这些事件＝回合**明显**还在推进（tool/call 之后必然还有 tool/result + 下一 step）。 */
const IN_TURN_EVENT_TYPES = new Set([
  'turn/start',
  'step/start',
  'step/end',
  'request/header',
  'assistant/attempt',
  'assistant/message',
  'tool/call',
  'tool/result',
])

export function normalizeIntent(raw) {
  const intent = String(raw ?? '').trim().toLowerCase()
  return SEND_INTENTS.includes(intent) ? intent : 'task'
}

/**
 * 事件顺序归一（P1-2）：**先排成升序再看"最后一条"**，判定不依赖读回来的数组顺序。
 *
 * 为什么要排：`classifyRunningEvidence()` 的判据是「最后一个回合有没有 `turn/end`」＋「最后一条事件是什么」，
 * 而存档/`listEvents()` 回给插件的数组**不保证有序**。实测同一份事件数组：
 * 升序 ⇒ `running:false`（正确），**倒序 ⇒ `running:true`**（把已收尾的回合判成在跑）——
 * 于是 `intent:'correct'` 会发 steer、把前缀缓存打散，正好与"失败方向永远是空闲"相反。
 *
 * 排序口径（尽量只依赖数据本身）：
 *   ① 每条都有 `time` ⇒ 按 `time` 升序；② 否则每条都有 `seq` ⇒ 按 `seq` 升序；
 *   ③ 两者都凑不齐 ⇒ **原样返回**并标 `ordered:false`（没有可比较的依据就既不猜、也不假装排过）。
 * 相等时保持读入顺序（Node 的 sort 是稳定排序）。
 */
export function orderEventsByTime(events) {
  const list = Array.isArray(events) ? events : []
  const timeOf = (event) => {
    const value = Number(event?.time)
    return Number.isFinite(value) && value > 0 ? value : null
  }
  const seqOf = (event) => {
    const value = Number(event?.seq)
    return Number.isFinite(value) ? value : null
  }
  const allTime = list.length > 0 && list.every((event) => timeOf(event) !== null)
  const allSeq = list.length > 0 && list.every((event) => seqOf(event) !== null)
  if (allTime) {
    return { events: list.slice().sort((a, b) => timeOf(a) - timeOf(b)), ordered: true, by: 'time' }
  }
  if (allSeq) {
    return { events: list.slice().sort((a, b) => seqOf(a) - seqOf(b)), ordered: true, by: 'seq' }
  }
  return { events: list, ordered: false, by: null }
}

/**
 * 纯函数：给一串**会话事件记录**（有 `{type, seq, time}` 就够）判"这个会话现在像不像在跑回合"。
 * 判据（按优先顺序）：
 *   ⓪ **先按事件时间（其次序号）排成升序**，见 `orderEventsByTime()`——倒序输入不得改变结论；
 *   ① 没有事件 ⇒ 空闲（空存档/读不到都走这里）；
 *   ② **最后一个回合已经 `turn/end`** ⇒ 空闲。哪怕它 1 秒前刚结束也照样算空闲——那是"刚跑完"，不是"还在跑"；
 *   ③ 回合没收到 `turn/end` 时：最后一条是进行中的事件类型 ⇒ 在跑；否则看新鲜窗口，
 *      最近 `freshMs` 内还有事件 ⇒ 在跑（回合开着且还在写盘）；
 *   ④ 其余一律空闲。
 * `evidence` 是给人看的一句话依据，直接进回执的 `runningEvidence`——必须让人一眼看出"为什么这么判"。
 */
export function classifyRunningEvidence(events, { now = Date.now(), freshMs = AUTO_RUNNING_FRESH_MS } = {}) {
  const raw = Array.isArray(events) ? events : []
  const windowMs = Number.isFinite(freshMs) && freshMs > 0 ? freshMs : AUTO_RUNNING_FRESH_MS
  const windowWords = `${Math.round(windowMs / 1000)} s`
  if (!raw.length) return { running: false, evidence: '存档里读不到事件（空存档或读失败）⇒ 按空闲处理' }
  const { events: list, ordered } = orderEventsByTime(raw)
  // 排不了序 ⇒ 判不出"最后一条"是谁。按"失败方向永远是空闲"处理：错判 followup 只是多排一轮，
  // 错判 steer 会把前缀缓存打散。这里必须偏向空闲，而不是拿读入顺序赌一把。
  if (!ordered) {
    return {
      running: false,
      evidence: '事件缺时间/序号，判不出先后顺序 ⇒ 按空闲处理（失败方向永远是空闲，避免误发 steer）',
    }
  }
  let openTurn = false
  for (const event of list) {
    const type = String(event?.type ?? '')
    if (type === 'turn/start') openTurn = true
    else if (type === 'turn/end') openTurn = false
  }
  const last = list[list.length - 1] ?? {}
  const lastType = String(last?.type ?? '') || '（无类型）'
  const lastTime = Number(last?.time)
  const ageMs = Number.isFinite(lastTime) && lastTime > 0 ? Math.max(0, Number(now) - lastTime) : null
  const agoWords = ageMs === null ? '时间未知' : ageMs < 1000 ? `${Math.round(ageMs)} ms 前` : `${Math.round(ageMs / 1000)} s 前`
  if (!openTurn) {
    return { running: false, evidence: `最后一个回合已收尾（没有未结束的 turn/start；最后一条=${lastType}，${agoWords}）⇒ 空闲` }
  }
  if (IN_TURN_EVENT_TYPES.has(lastType)) {
    return { running: true, evidence: `回合没收尾（turn/start 之后没有 turn/end），最后一条是 ${lastType}（${agoWords}）⇒ 在跑` }
  }
  if (ageMs !== null && ageMs <= windowMs) {
    return {
      running: true,
      evidence: `回合没收尾，最后一条是 ${lastType}（${agoWords}，落在 ${windowWords} 新鲜窗口内）⇒ 在跑`,
    }
  }
  return {
    running: false,
    evidence: `回合没收尾，但最后一条 ${lastType} 已是 ${agoWords}（超过 ${windowWords} 新鲜窗口，可能卡住或早已闲置）⇒ 按空闲处理`,
  }
}

/**
 * 只读近似：这个会话「现在像不像在跑回合」。**永不抛错**，读不到一律 `running:false`。
 * 数据源是宿主的 `sessionQuery`（纯读）：优先 `listEvents()`（轻量，只有 `{type,seq,time,surface}`），
 * 没有它就退 `readSession().events`；两个都没有 ⇒ 空闲。
 * ⚠️ 这里**不**去问 agent 对象、也**不**改任何状态：权威的"在不在跑"只有 harness 事件知道，
 *    插件侧拿到的最多是一个存档尾部的近似。
 */
export async function isLikelyRunning(ctx, sessionId, options = {}) {
  const id = String(sessionId ?? '').trim()
  if (!id) return { running: false, source: 'no-session-id', evidence: '拿不到目标会话 id ⇒ 按空闲处理' }
  const query = optionalService(
    ctx,
    'sessionQuery',
    (service) => Boolean(service) && (typeof service.listEvents === 'function' || typeof service.readSession === 'function'),
  )
  if (!query) {
    return { running: false, source: 'no-service', evidence: '没有 sessionQuery 服务（读不到存档）⇒ 按空闲处理' }
  }
  let events = null
  let source = 'listEvents'
  try {
    if (typeof query.listEvents === 'function') {
      events = await query.listEvents(id)
    } else {
      source = 'readSession'
      const snapshot = await query.readSession(id)
      events = snapshot?.events
    }
  } catch (error) {
    return { running: false, source: 'read-failed', evidence: `读会话存档失败（${messageOf(error)}）⇒ 按空闲处理` }
  }
  return { ...classifyRunningEvidence(events, options), source }
}

/** intent + 是否在跑 ⇒ 实际档位（判档表见 SEND_MODE_AUTO 的注释）。 */
export function resolveAutoMode({ intent, running }) {
  if (!running) return 'followup'
  const wanted = normalizeIntent(intent)
  if (wanted === 'correct') return 'steer'
  if (wanted === 'context') return 'inject'
  return 'followup'
}

/**
 * `mode='auto'` 的**唯一判档入口**：读一次存档近似 + 按 intent 出档，回执要的四个字段一起给。
 * 判成什么、为什么判成，全部如实写在返回值里（`resolvedBy` 只有 'auto-idle' / 'auto-running' 两种）。
 */
export async function resolveAutoDelivery(ctx, sessionId, intent) {
  const probe = await isLikelyRunning(ctx, sessionId)
  const wanted = normalizeIntent(intent)
  return {
    intent: wanted,
    resolvedMode: resolveAutoMode({ intent: wanted, running: probe.running }),
    resolvedBy: probe.running ? 'auto-running' : 'auto-idle',
    runningEvidence: probe.evidence,
  }
}

// 1.0（T17 收尾）：原本这里挂着「恢复时重投队列」的 JSDoc（它描述的函数早已删除，且是暂停能力的一部分），
// 现在只留下解析失败的理由表：1.0 没有"恢复重投"这条路，队列里也不会再有被暂停拦下的消息。
export const RESOLVE_FAILURE_HINTS = {
  'missing-target': 'target 必填：岗位（asr / misas:asr）或会话 id（sess-xxxxxxxx 或完整 id）。',
  'ambiguous-session-id': '这个 id 片段命中多个在线会话，本工具不猜：请改用**完整** session id 再发一次。',
  unreachable: '该岗位/会话当前没有在线窗口（离线不排队）。可先用 board 看谁在线。',
  // 1.0（T16a-1 断账）：岗位以 `posts.json` 为真值后的四类拒绝。
  'post-vacant': '该岗位是空岗（`ownerSessionId` 为空）：先 `claim` 再发，或直接按会话 id 投递。',
  'post-terminated': '该岗位已终结（墓碑）：名字退出活跃集合，消息不再投给任何人。',
  'post-not-found': '账本里没有这个岗位：先 `post` 开岗 + `claim` 认领；要直投某条会话请用会话 id。',
  'ambiguous-post': '裸名在多个项目里都有岗位：请写全「项目:名字」再发（本工具不猜）。',
  'ledger-owner-offline': '该岗位的负责人当前不在线（离线不排队，本工具不替你挑人）：可等它上线，或用会话 id 直投。',
  // 1.0（T17 收尾）：账本读不懂 ⇒ 不做所有权判断（fail-closed），而不是猜一个人投出去。
  'ledger-unreadable': '账本（posts.json）读不懂 ⇒ 不做所有权判断、本次不投递。请先修好账本，或按会话 id 直投。',
}

/** 1.0：由账本（posts.json）裁决出来的拒绝理由——回执要额外带上岗位形状。 */
const LEDGER_RESOLVE_REASONS = [
  'post-vacant',
  'post-terminated',
  'post-not-found',
  'ambiguous-post',
  'ledger-owner-offline',
]


/**
 * **1.0 的 target 解析器**：① 会话 id（精确/短号/片段）② 账本岗位 ③ 如实说没有。
 *
 * 与旧 `declaration.resolveTarget()` 的区别就一条：**不读旧声明册、也不按"索引标注"猜人**。
 * 旧口径的四步（声明优先 → 声明离线就报 declared-owner-offline → 没声明退回 index-label → 多在线报警）
 * 全部下线：1.0 的 `claim` 只写 `posts.json`、不写声明册，任何"从索引标注推断谁在岗"的路径都会给出
 * 与账本不同的第二个答案（体系主 2026-11-02：查不到就是查不到）。
 *
 * 保留的三条细节（都是真机踩过的坑）：
 *   ① `sess…` / `session-…` 形态的 target **不参与岗位解析**——它可能指向一条离线会话，
 *      拿去查岗位必然 miss，会把"这人不在线"错报成"这个岗位不存在"；
 *   ② 账本可读却没有这个岗位 ⇒ `post-not-found`（带 hint 指向 post + claim）；
 *   ③ 只有**在线行**里才找得到负责人；负责人不在线就如实 `ledger-owner-offline`，不挑人顶上。
 */
export function resolveTargetByLedger(rows, rawTarget, book) {
  const target = String(rawTarget ?? '').trim()
  if (!target) return { ok: false, reason: 'missing-target' }
  const needle = target.toLowerCase()
  const online = Array.isArray(rows) ? rows : []
  const candidates = online.map((row) => row.info)

  // ① 会话 id：与 v0.1 行为逐字一致（精确 / 含片段 / 短号三种命中都算）。
  const byId = online.filter((row) => {
    const id = String(row?.info?.id ?? '').toLowerCase()
    const short = String(row?.info?.shortId ?? '').toLowerCase()
    return (id && (id === needle || id.includes(needle))) || (short && short === needle)
  })
  if (byId.length === 1) return { ok: true, row: byId[0], matchedBy: 'session-id' }
  if (byId.length > 1) return { ok: false, reason: 'ambiguous-session-id', candidates: byId.map((r) => r.info) }

  // ② 会话 id 形态但不在线 ⇒ 如实报"没有在线窗口"，不把它当岗位去查（见上面细节①）。
  if (isSessionIdLike(target)) return { ok: false, reason: 'unreachable', candidates }

  // ③ 账本岗位解析（唯一真值）。账本文件不存在时 book 为 null ⇒ 一律 miss ⇒ post-not-found。
  const lookup = resolvePostByLedger(book, target)
  if (lookup.status === 'ambiguous') {
    return {
      ok: false,
      reason: 'ambiguous-post',
      candidates: lookup.candidates,
      hint: '裸名在多个项目里都有岗位：请写全「项目:名字」再发（本工具不猜）。',
    }
  }
  if (lookup.status === 'terminated') {
    return {
      ok: false,
      reason: 'post-terminated',
      post: postInfo(lookup.post),
      hint: '该岗位已**终结**（墓碑）：名字退出活跃集合，消息不再投给任何人。',
    }
  }
  if (lookup.status === 'hit') {
    const post = lookup.post
    const owner = String(post?.ownerSessionId ?? '').trim()
    if (!owner) {
      return {
        ok: false,
        reason: 'post-vacant',
        post: postInfo(post),
        hint: '该岗位是**空岗**（没有负责人）：先 `claim` 它，或直接按会话 id 投递（send 不会替你找人）。',
      }
    }
    const ownerRow = online.find((row) => String(row?.info?.id ?? '') === owner)
    if (ownerRow) return { ok: true, row: ownerRow, matchedBy: 'ledger', post: postInfo(post) }
    // 有负责人但那条会话不在线：如实拒绝（离线不排队），**不挑人顶上**。
    return {
      ok: false,
      reason: 'ledger-owner-offline',
      post: postInfo(post),
      declaredOwner: {
        sessionId: owner,
        key: post.postId ?? null,
        note: post.note ?? null,
        since: post.since ?? null,
        updatedAt: post.since ?? null,
      },
      candidates,
      hint: '该岗位的负责人（账本里的 ownerSessionId）当前不在线：离线不排队，本工具不替你挑人。',
    }
  }

  // ④ 账本里没有这个岗位：如实说没有，**绝不**按索引标注猜一个人投。
  return {
    ok: false,
    reason: 'post-not-found',
    candidates,
    hint: '账本（posts.json）里没有这个岗位 ⇒ 不按"索引标注"猜人投递。请先 `post` 开岗 + `claim` 认领。',
  }
}

export function buildSendTool(ctx, config, relay) {
  return tool(
    'send',
    '把一条消息**投递**给一个在线会话。target 填**岗位**（如 asr）或**会话 id**（sess-xxxxxxxx 或完整 id）。解析顺序（1.0：**账本 `state/posts.json` 是唯一真值**）：① 会话 id 直接寻址（matchedBy="session-id"，永远优先）；② 岗位 ⇒ 在账本里查（matchedBy="ledger"）：空岗回 post-vacant、已终结回 post-terminated、裸名跨项目重名回 ambiguous-post（带候选）、有主但负责人离线回 ledger-owner-offline（默认会按 `autoWake` 先尝试拉活再投）；③ 账本里查不到 ⇒ post-not-found。**本工具不按"索引标注"或旧声明册猜人**：查不到就是查不到，请先 `post` 开岗 + `claim` 认领。默认 mode="followup"：等于往对方窗口里放一条普通消息，会唤醒对方开一轮；mode="steer" 做中途纠偏（**只在对方真在跑时才有意义**）；mode="inject" 只塞上下文不唤醒（**＝入队：不跑回合；对方要等到"下一次有人用到它"的那一轮才会看到**）。**不确定对方在不在跑就用 mode="auto"**：插件按 intent 自己判档（离线语义不变、也不会替你唤活），判成了什么/为什么这么判在回执的 resolvedMode/resolvedBy/intent/runningEvidence 里；判档表与取舍见 mode 参数说明。**目标离线不排队、明确报不可达**；要走通离线目标必须显式传 wake，且 **wake 只认完整 session id（短号 sess-xxxxxxxx 拉不活）**。dryRun=true 只解析与回报，不真投递。wake（v0.3.4 起，**默认关**＝保持「离线不排队」）：wake 传 probe 只把目标从「存档里有、但没加载」拉活并回报结果，**不投递任何消息、不跑任何一轮**（用于真机验证）；wake 传 true **已启用（v0.3.6）**＝先拉活再投，**投下去之后发生什么取决于 mode**：mode=inject ⇒ **零成本入队**（进对方 inbox、**不跑回合**，等它下一次有人用到的那一轮才被读到，可能一直没人读）；mode=followup/steer ⇒ **真唤醒并跑一轮**（有成本、当场就动）。只有显式传 wake 才生效。⚠️ **入队不持久**：未读的 inject 消息在 **dsh 退出/重启时会被整体取消**（2026-10-12 真机：三个不同会话的待读注入在同一秒全部 `canceled`、当时没有任何 turn 启动）⇒ 要保证对方真的处理，请用 `mode=followup`。⚠️⚠️ **v0.4.1 起这个坑已修（`{{model}}` 唤醒 bug）**：v0.3.4~v0.4.0 拉活时**裸传** `{resumeSessionId}`，拉起来的会话 `agent.options.model` 是 `undefined`，而 deployment persona 段写着 `{{model}}` ⇒ `turn/start` 后 **100 ms 内** `turn/end{kind:"error"}`、什么都没干。现在拉活会把接线一起接好：**provider/model 分级取源**（① 宿主全局默认模型 `ctx.agentDefaultModel.currentSelection()` ⇒ ② 该会话存档里最近一条 `request/header` 的 config ⇒ ③ 都没有就**不传、绝不猜**），并 best-effort 装 `setup`（模型选择 + 把该会话的 agentPreset 挂回去）。**回执如实报明用了哪条路**：`wakeWiring:{agentOptions:"ctx.agentDefaultModel"|"session-header"|"none", setup:"applied"|"skipped"|"failed", setupError}`（`wake:"probe"` 也带这个字段，用来预览"真拉活会用哪条路"）。**取不到接线时绝不裸拉**：要真跑回合的档（`followup`/`steer`，即 mode≠`inject`）**一律拒绝拉活**，回 `reason:"no-wake-wiring"` + hint 指替代路（`create_domain_session`，或让人在 GUI 点开那条会话）；`mode:"inject"` 不跑回合、`wake:"probe"` 只探测，两者不受这道安全门影响。`probe` 档本来就不跑回合，所以以前也发现不了那个坑。注意：重启后「列表里有」≠「在线」，只有被「用到」的会话才有活 Agent。（1.0 起「暂停」这一族能力已整体下线：set_domain_state / /pause / /resume 都不再注册，本工具也不会因为" 目标被暂停而拒绝、降级或落盘入队。）',
    {
      target: { type: 'string', description: '岗位（asr / misas:asr / …）或会话 id（sess-xxxxxxxx 或完整 session id）' },
      message: { type: 'string', description: '要投递的正文（纯文本）' },
      mode: { type: 'string', description: 'followup（默认，普通下一轮，会唤醒对方开一轮）| steer（对方**正在跑**时中途纠偏；空闲会话用它会打散前缀缓存，别这么用）| inject（＝入队：不跑回合，消息进对方 inbox，对方"下次有人用到它"的那一轮才读到）| auto（**不确定对方在不在跑时用这个**：插件用"会话存档尾部"只读近似判断——空闲一律 followup（不用 steer）；在跑时按 intent 判档：correct⇒steer、task⇒followup、context⇒inject；读不到存档退化成 followup（安全方向）；离线仍是离线语义，auto 不会替你唤活）' },
      intent: { type: 'string', description: "只对 mode='auto' 有意义：'correct'（纠偏，判成在跑时用 steer）| 'task'（默认，派活，用 followup）| 'context'（只补上下文，判成在跑时用 inject）。不传＝'task'，认不出的值也按 'task'。" },
      dryRun: { type: 'boolean', description: 'true = 只解析目标并回报，不真投递（默认 false）' },
      wake: { type: 'string', description: "v0.3.4 起可选：'' / 'false' ＝ 不叫醒（默认，保持「离线不排队」）｜'probe' ＝ 只把目标从存档拉活并回报（不投递、不跑模型；真机验证用）｜'true' ＝ **已启用（v0.3.6）**：先拉活再投；**投后行为看 mode**——inject＝零成本入队（不跑回合，对方「下次有人用到它」的那一轮才读到，可能一直没人读），followup/steer＝真唤醒跑一轮（有成本、当场就动）。**v0.4.1**：拉活会带上接线（provider/model 分级取源 + best-effort setup），回执带 `wakeWiring` 说明用的是哪条路；**取不到接线时，会真跑回合的档一律拒绝拉活**（`reason:'no-wake-wiring'`，不会裸拉——裸拉起来 100ms 内就崩），`mode:'inject'` 与 `wake:'probe'` 不受影响。另：**wake 只认完整 session id**，短号拉不活（回 no-wake-candidate）。只有显式传才生效。" },
      autoWake: {
        type: 'boolean',
        description:
          '可选（1.0，默认 true）：**岗位有主但负责人离线时，先把它拉活再投**（不抢焦点、不写 ui-open）。' +
          '只对账本裁决出来的「岗位有主但负责人离线」生效；显式按会话 id 投递**不会**被它拉活。' +
          '传 false ＝ 本次不自动拉活，回执仍是「负责人离线」（与本刀之前逐字一致）。' +
          '拉活失败会如实回 `woke.reason`（如 no-wake-wiring），**不会**假装已投递。',
      },
      replyTo: { type: 'string', description: '可选：希望对方回复时使用的寻址键（默认自动填入本会话 id）' },
      ...(relay ? { operationId: { type: 'string', description: '跨宿主岗位消息的操作号，重试沿用同一个值。' } } : {}),
      // 1.0（T17 收尾）：1.0 没有「暂停」能力，`force`（"明知已暂停仍放行"）这个开关随之删除。
      // （bridge.js 注册层原本就把它剥掉；现在连定义都不再声明，工具面与实现一致。）
    },
    async (args, exec) => {
      const index = loadIndex(config.indexFile)
      const wantedTarget = String(args.target ?? '').trim()
      // ── 1.0（T17 收尾）：账本是**唯一**真值，一次读出、全程复用（解析 / 叫醒 / 回执都用这一份）。
      const ledger = readBook(stateRoot(config.stateDir))
      const book = ledger.ok ? ledger.book : null
      const relayed = relay?.sendToCodex(book, wantedTarget, args, exec)
      if (relayed) return relayed
      // ── F-04（鲁棒性审计 2026-10-23）：**所有权敏感路径必须 fail-closed**。
      // 判定源从旧声明册换成账本（1.0 的唯一真值）：账本读不懂 ⇒ 不知道谁在任 ⇒ 不做所有权判断、不投递。
      // 旧行为（册子读不懂时按索引标注猜一个人顶上）已随 0.8 兜底一起删除，所以这里只能拒绝。
      // target 是**会话 id 形态**时不做所有权判断，不受这条限制（否则会误伤正常直投）。
      if (!ledger.ok && wantedTarget && !isSessionIdLike(wantedTarget)) {
        warn(
          `[${TRACE_ID}] 拒绝投递：账本读不懂（${ledger.file}）：${ledger.error}` +
            ` ⇒ 不做所有权判断，target=${wantedTarget} 按 fail-closed 拒绝。`,
        )
        return {
          delivered: false,
          queued: false,
          ...(args.dryRun === true ? { dryRun: true } : {}),
          reason: 'ledger-unreadable',
          detail: ledger.error,
          target: wantedTarget,
          ledgerFile: ledger.file,
          self: describeSelf(exec?.agent, index, config),
          hint:
            '账本读不懂（' + ledger.error + '）⇒ 本次**不做所有权判断、不投递**：不知道岗位归谁，就不能猜一个人顶上。' +
            '请先人工修好 ' + ledger.file + ' 再发。账本文件不存在＝正常空账本，不会被这条拦住；按会话 id 直投（sess-… / session-…）也不受影响。',
        }
      }
      // v0.8.18（R13）：在任表统一由 dutiesOf() 产出（1.0 起只读账本 `posts.json`）。
      const duties = dutiesOf(config)
      const self = describe(exec?.agent, index, duties)

      // ── v0.9.x：`mode='auto'` 的判档。**这里只做归一化**——真正的判档要等解析出目标（拿到会话 id）之后，
      // 因为离线目标根本没有"在不在跑"可言（离线仍是离线语义，auto 也不会替人唤活）。
      // `modeRequested` 的归一化口径与 v0.3.3 逐字一致：只把 'auto' 当新值，其余原样（未知值仍落到 followup）。
      const modeRequested = String(args.mode ?? 'followup').toLowerCase()
      const intentRequested = normalizeIntent(args.intent)
      // 没投递/没判档时也要让人看见"我为什么没判"：这里统一说清"目标没在线投递"。
      const autoOfflineNote =
        modeRequested === SEND_MODE_AUTO
          ? {
              intent: intentRequested,
              resolvedMode: null,
              resolvedBy: 'offline',
              runningEvidence: '本次没有在线投递（目标离线/不可达/只探测）：不判档、也不替你唤活——wake 仍是显式参数',
            }
          : {}

      // ── 1.0（T17 收尾）：**暂停拦截整段删除**。
      // 1.0 没有「已暂停」这套能力（set_domain_state / /pause / /resume 全部下线），所以
      // 「目标被按下 ⇒ 不投递、只落盘入队、force 才放行」这条政策不再存在。
      // 现在 send 只按事实轴说话：目标在线就按 mode 投，离线就如实报离线（不排队、不替人找人）。

      // ── v0.3.4：叫醒必须发生在**解析之前**。原因：解析只在"在线行"里找目标，离线会话连
      // "目标"都算不上（直接 unreachable），岗位有主但负责人离线也直接 ledger-owner-offline ——
      // 把叫醒写在投递点等于死代码。
      const wakeRaw = String(args.wake ?? '').trim().toLowerCase()
      const wakeMode = wakeRaw === 'probe' ? 'probe' : ['true', 'yes', 'wake', 'on', '1'].includes(wakeRaw) ? 'on' : 'off'
      // v0.4.1 安全门：只有「真会跑回合」的档才强制要接线（inject 不跑回合、probe 不投递）。
      // mode 的归一化口径与 deliverToAgent 一致：steer=steer、inject=inject、其余一律 followup（跑回合）。
      // v0.9.x：`auto` 在这里**按"会跑回合"处理**（它可能解析成 steer/followup）——安全门只许更严不许更松；
      // 万一它最终解析成 inject，那也只是白要求了一次接线，不会裸拉。
      const modeEarly = modeRequested
      const wakeRunsTurn = modeEarly !== 'inject'
      // 在线行：这一轮里只有"真的拉活成功"才会改变"谁在线"（那时下面会重取）。
      let rows = liveTopLevel(ctx, index, duties)
      let woke = null
      if (wakeMode !== 'off') {
        // 1.0（T17 收尾）：叫醒候选只认完整会话 id（不再看旧声明册，见 offlineCandidateId 的注释）。
        const candidate = offlineCandidateId(args.target)
        if (candidate.id) {
          const wiring = await resolveWakeWiring(ctx, candidate.id)
          woke = await resumeSession(ctx, candidate.id, wiring, {
            requireWiring: wakeMode === 'on' && wakeRunsTurn,
          })
          woke.via = candidate.why
          // 拉活成功才值得重取在线列表（重取本身是只读但会创建对象）。
          if (woke.ok && !woke.liveBefore) rows = liveTopLevel(ctx, index, duties)
        } else {
          woke = {
            attempted: false,
            sessionId: null,
            via: candidate.why,
            ok: false,
            reason: 'no-wake-candidate',
            error: null,
            ms: 0,
            liveBefore: false,
            liveAfter: false,
            wakeWiring: { agentOptions: 'none', setup: 'skipped', setupError: null },
          }
        }
      }

      // ── v0.4.1：要真跑回合、却拼不出 provider/model ⇒ **明确拒绝拉活**，一次 resume 都不调。
      // 1.0 的 send 没有 force 开关（暂停能力已下线），这道门只拒绝、没有任何放行路径：
      // 裸拉起来 100ms 后就崩，放行等于骗人。
      if (wakeMode === 'on' && woke && woke.reason === 'no-wake-wiring') {
        warn(
          `[${TRACE_ID_V041}] 拒绝拉活：${String(args.target ?? '')} ⇒ 候选=${woke.sessionId}，mode=${modeEarly}，` +
            `接线取源=agentOptions:none；裸 resume 会在 100ms 内崩（{{model}} 无值），所以不拉。`,
        )
        return {
          delivered: false,
          reason: 'no-wake-wiring',
          target: String(args.target ?? ''),
          mode: modeEarly,
          woke,
          wakeWiring: woke.wakeWiring,
          onlineTopLevel: rows.map((row) => row.info),
          ...autoOfflineNote,
          self,
          hint:
            `**没有拉活**：这次 mode='${modeEarly}' 真会跑回合，而拉活必须先接好 provider/model —— ` +
            `否则裸 resume 起来的会话 100 ms 内就会崩（真机错误一字不差：prompt variable "{{model}}" has no ` +
            `value for this assembly (section "deployment:persona-prefix")）。这次两条取源都是空的：` +
            `① 宿主全局默认模型（ctx.agentDefaultModel.currentSelection）取不到；` +
            `② 该会话存档里也读不到最近一条 request/header 的 config。` +
            `**不能猜一个模型硬按上去** ⇒ 按规矩拒绝（拉起来也是白拉，还会把那条会话搞成"看起来在线、其实跑不动"）。` +
            `仍然可用的两条路：mode='inject'（只入队、不跑回合，可以拉）、wake='probe'（只探测、不投递）。` +
            `要真派活请改用 create_domain_session（宿主建的会话装配完整），或让人在 GUI 点开 ` +
            `${shortId(woke.sessionId) || woke.sessionId || '那条会话'}。`,
        }
      }

      // ── 1.0（T17 收尾）：解析**只看账本**。声明册参数（及 0.8 的"索引标注猜人"兜底）已整段删除，
      // 所以这里不再有"账本读不懂就退回旧顺序"的分叉：读不懂在入口就被 fail-closed 拦下了。
      let resolved = resolveTargetByLedger(rows, args.target, book)

      // ── 1.0 A 案（2026-11-02 用户拍板）：**岗位有主但负责人离线 ⇒ 默认先拉活再投**。
      // 为什么现在敢这么做：`wake:'probe'` 真机实测证明宿主本来就支持（`ctx.agents.resume()`），
      // 不需要人点窗口；"没打开的会话 = 离线 = 离线不排队"不再是必然。
      //
      // 边界（刻意收窄，别扩大）：
      //   ① 只对**账本裁决**出来的 `ledger-owner-offline` 生效（旧声明册那条 `declared-owner-offline` 已删除）；
      //   ② **显式按会话 id 投递且离线**不动——否则"随便发个 id 就把老会话拉起来"；
      //   ③ 复用 `wake:'true'` 那条实现（同一个 resolveWakeWiring + agents.resume），不另写一套；
      //   ④ **绝不切前台**：`ui-open.json` 只在 create 成功时写，这里一个字节都不碰；
      //   ⑤ `already-live` 直接复用（resumeSession 自己判，不会反复拉同一会话）；
      //   ⑥ **只在显式 wake 没被要求时**才自动拉活：`wake:'probe'` 承诺"不投递、不跑回合"，
      //      `wake:'true'` 已经自己拉过一次——两种情况都别再插一手（否则 probe 就不 probe 了）。
      const autoWakeWanted =
        wakeMode === 'off' &&
        resolved.reason === 'ledger-owner-offline' &&
        args.autoWake !== false &&
        config.autoWakeOnPostOwner !== false
      if (autoWakeWanted) {
        const ownerId = String((resolved.post && resolved.post.ownerSessionId) || '')
        const wiringAuto = await resolveWakeWiring(ctx, ownerId)
        // 与显式 wake 同一道安全门：要真跑回合却拼不出 provider/model ⇒ 一次都不拉（裸拉 100ms 内崩）。
        const wokeAuto = await resumeSession(ctx, ownerId, wiringAuto, { requireWiring: wakeRunsTurn })
        wokeAuto.via = wokeAuto.via ? `${wokeAuto.via}+ledger-owner` : 'ledger-owner'
        woke = wokeAuto
        if (wokeAuto.ok) {
          // 拉活了才重取在线行（只读，但会创建对象）—— 然后**重新解析一次**同一个 target。
          rows = liveTopLevel(ctx, index, duties)
          const again = resolveTargetByLedger(rows, args.target, book)
          if (again.ok) resolved = again
        }
        if (!resolved.ok) {
          // 拉活没成/没拉到人 ⇒ **如实报**。不许报成"已投递"，也不许静默退回"离线不排队"。
          const why = wokeAuto.ok ? 'ledger-owner-still-offline' : wokeAuto.reason || 'wake-failed'
          return {
            delivered: false,
            reason: why,
            ...(resolved.post ? { post: resolved.post } : {}),
            woke: wokeAuto,
            target: String(args.target ?? ''),
            onlineTopLevel: rows.map((row) => row.info),
            ...autoOfflineNote,
            self,
            hint:
              `该岗位有负责人（${ownerId || '未知'}），本次按 1.0 的 A 案**尝试先把它拉活再投**，但没成：${why}。` +
              (wokeAuto.reason === 'no-wake-wiring'
                ? '取不到 provider/model 接线 ⇒ 按规矩**不裸拉**（裸拉会在 100ms 内崩）；可改用 mode=inject（只入队不跑回合），或让人在 GUI 点开那条会话。'
                : '离线不排队；可重试、换人，或用 mode=inject 入队。') +
              '（传 autoWake:false 可关掉本次自动拉活。）',
          }
        }
      }

      if (wakeMode === 'probe') {
        // 探测档：只回报"能不能把它从存档拉活"，**不投递任何消息、不跑任何一轮**。
        // v0.4.1：probe **不需要接线**（不跑回合）⇒ 安全门对它不生效；但仍然如实报出
        // `wakeWiring` —— 这正是"真拉活那天会用哪条路"的预览。
        const probeWiring = woke?.wakeWiring ?? { agentOptions: 'none', setup: 'skipped', setupError: null }
        return {
          delivered: false,
          probe: true,
          target: String(args.target ?? ''),
          woke,
          wakeWiring: probeWiring,
          liveAfter: Boolean(woke && woke.liveAfter),
          resolved: resolved.ok ? resolved.row.info : null,
          resolveReason: resolved.ok ? null : resolved.reason,
          onlineTopLevel: rows.map((row) => row.info),
          ...autoOfflineNote,
          self,
          hint:
            woke && woke.ok
              ? `探测档：已从存档把 ${woke.sessionId} 拉活（**没有投递任何消息、没有跑任何一轮**）。` +
                `接线取源 agentOptions=${probeWiring.agentOptions}、setup=${probeWiring.setup}。` +
                `接着看：它是否出现在 onlineTopLevel 里、它的存档有没有新增 turn（新增＝拉活会自己干活，那样就得改成"拉活后再投"的策略）。`
              : `探测档：没能拉活（${woke ? woke.reason : 'unknown'}${woke && woke.via ? '，判定依据=' + woke.via : ''}）。常见原因：这条不是顶层会话（子代理会话会被核心直接拒：ApiSessionSubagentOwnership）、target 不是完整会话 id（短号无法直接 resume）、或它真的不存在。`,
        }
      }

      if (!resolved.ok) {
        const base = {
          delivered: false,
          reason: resolved.reason,
          ...autoOfflineNote,
          self,
        }
        // 1.0（T17 收尾）：`declared-owner-offline` / `ambiguous-declarations` 两个分支随旧声明册解析一起删除
        // —— 1.0 的解析器只从账本出结论，不可能再回这两个理由。
        // 账本口径的四类拒绝——把岗位形状带出来，让人一眼看清是"空岗/终结/不存在/重名"。
        if (LEDGER_RESOLVE_REASONS.includes(resolved.reason)) {
          return {
            ...base,
            ...(resolved.post ? { post: resolved.post } : {}),
            onlineTopLevel: resolved.candidates ?? [],
            hint: resolved.hint ?? RESOLVE_FAILURE_HINTS[resolved.reason] ?? null,
          }
        }
        return {
          ...base,
          onlineTopLevel: resolved.candidates ?? [],
          hint: RESOLVE_FAILURE_HINTS[resolved.reason] ?? null,
        }
      }

      const targetInfo = resolved.row.info
      const text = String(args.message ?? '')
      const replyKey = String(args.replyTo ?? self.id ?? '')
      // ── v0.9.x：`auto` 在这里才判——此刻才拿到**目标会话 id**。判档是只读近似，永不抛错。
      // 判成什么、为什么判成，全部进回执（resolvedMode / resolvedBy / intent / runningEvidence）。
      const autoVerdict =
        modeRequested === SEND_MODE_AUTO ? await resolveAutoDelivery(ctx, targetInfo.id, intentRequested) : null
      const mode = autoVerdict ? autoVerdict.resolvedMode : modeRequested
      const autoNote = autoVerdict
        ? {
            intent: autoVerdict.intent,
            resolvedMode: autoVerdict.resolvedMode,
            resolvedBy: autoVerdict.resolvedBy,
            runningEvidence: autoVerdict.runningEvidence,
          }
        : {}
      // Shared builder (v0.3): create_domain_session builds its startup message the same way.
      const envelope = domainEnvelope({ self, text, replyKey, mode, label: '岗位间消息' })
      const resolution = { matchedBy: resolved.matchedBy }
      // （1.0 T17）`resolution.declaration` 随旧声明册解析一起删除：1.0 只可能命中会话 id 或账本岗位。
      if (resolved.post) resolution.post = resolved.post
      if (resolved.hint) resolution.hint = resolved.hint

      if (args.dryRun === true) {
        return {
          delivered: false,
          dryRun: true,
          wouldDeliverTo: targetInfo,
          ...resolution,
          mode,
          ...autoNote,
          self,
          envelope,
        }
      }

      // 竞态兜底：解析时在线、投递那一刻已关。开了叫醒（wake='true'）就再拉一次。
      let agent = ctx?.agents?.get?.(targetInfo.id) ?? null
      let wokeAtDelivery = null
      if (!agent && wakeMode === 'on') {
        // v0.4.1：这条兜底路也要接线（否则同样裸拉 ⇒ 100ms 崩），并且同样过安全门。
        const wiringAtRace = await resolveWakeWiring(ctx, targetInfo.id)
        wokeAtDelivery = await resumeSession(ctx, targetInfo.id, wiringAtRace, { requireWiring: wakeRunsTurn })
        if (wokeAtDelivery.ok) agent = ctx?.agents?.get?.(targetInfo.id) ?? null
      }
      if (!agent) {
        // ⚠️ 没开叫醒时返回体必须与 v0.3.3 逐字一致（`woke` 只在开了叫醒时才出现）。
        return {
          delivered: false,
          reason: 'unreachable-race',
          target: targetInfo,
          ...(wokeAtDelivery ? { woke: wokeAtDelivery } : {}),
          ...autoOfflineNote,
          self,
          hint: wokeAtDelivery
            ? wokeAtDelivery.reason === 'no-wake-wiring'
              ? '解析时它还在线，投递那一刻已经没了；本来要拉活，但**拼不出 provider/model**（接线取源 none）⇒ 按规矩没有裸拉（裸拉起来 100 ms 内就崩）。离线不排队：mode=inject 可以拉、或改用 create_domain_session / 让人在 GUI 点开那条会话。'
              : '解析时它还在线，投递那一刻已经没了，再拉一次也没拉起来（原因见 woke）；离线不排队，请重试或换人。'
            : '解析时它还在线，真正投递那一刻窗口已关（竞态）；离线不排队，请重试或换人。',
        }
      }

      // Shape lives in exactly one place - see the v4 warnings on domainMessage().
      const payload = domainMessage({ self, envelope })

      // v0.3.6: 投递出口抽成共享 helper（deliverToAgent），停机通知走同一个 inject 分支。
      const attempt = deliverToAgent(agent, mode, payload)
      if (!attempt.ok) {
        return {
          delivered: false,
          reason: attempt.reason,
          target: targetInfo,
          ...autoNote,
          self,
        }
      }

      return {
        delivered: true,
        mode,
        ...resolution,
        ...autoNote,
        target: targetInfo,
        // v0.4.1: 只在这一轮**真的拉过活**（liveBefore=false 且成功）时才多这个键 ——
        // 目标本来就在线时，回执与 v0.3.6 逐字一致（一个键都不多）。
        // 1.0 A 案：自动拉活（ledger-owner-offline → 先拉活再投）也走这里；`via` 里带 ledger-owner 标记。
        ...(woke && woke.attempted && !woke.liveBefore ? { woke } : {}),
        ...(wokeAtDelivery ? { wokeAtDelivery } : {}),
        self,
        note: '已接受进对方 inbox（本调用只返回"已送达"，不会返回对方的回复；对方会另发一条消息回来）。',
      }
    },
  )
}

// ── v0.3.3 helpers: 标题 + 权限档（两个服务都按 v0.3.2 的同一套契约取用：不注入、调用时解析、
//    缺失即降级、永不抛错。依据见 CHANGELOG.md v0.3.3 段）。
