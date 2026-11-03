/**
 * dsh-post-owner — **会话记录**存储（`<stateDir>/domains/<name>.json`，每个会话一条）。
 *
 * 这个模块在 1.0 里只剩一件事：**记录一个会话是不是退役了**。
 *   · 写：`/retire`（本人退役）与 `/deretire`（主会话代退役）走 `retireSessionAtomic()`；
 *   · 读：`retire.js` 的 `isRetired()`（命令闸 / 工具闸）与 `/state` 的历史台账走 `loadDomainStates()`。
 *
 * 2.0（T16 收尾）：本文件从 `pause.js` 里**切片搬出**（原文件 2,447 行）——
 * 「暂停」作为用户可见能力已在 1.0 下线，pause.js 里 80% 是四级暂停判定（候选键、OR 叠加、
 * 命中解释、队列排队），全都没有调用点了。留下的是真正还在跑的存储层：
 * 读一条/读全量/原子写/退役写。**行为、字段、文件格式一个字节都没改**——
 * 磁盘上已有的 `state/domains/*.json` 照旧可读，历史退役记录不会丢。
 *
 * 字段沿革（原样保留，别改）：
 *   · `paused` / `pausedAt` / `pausedBy` / `note`：v0.9.0 之前退役与暂停共用它们；
 *   · `retiredAt` / `retiredBy` / `retireNote`：D3（v0.9.0）起退役**有自己的判据**；
 *   · `retiredClearedAt/By/Note`：`/deretire` 解除退役是**追加**，不擦掉历史。
 */

import fs from 'node:fs'
import path from 'node:path'
import { SCOPE_DOMAIN, SCOPE_SESSION, stateDirs, stateFileFor, queueScopeOf, messageOf } from './shared.js'
import { withFileLock, writeAtomicUnique } from './fsx.js'

export function emptyDomainState(file) {
  return {
    scope: null,
    key: null,
    paused: false,
    pausedAt: null,
    pausedBy: null,
    note: null,
    resumedAt: null,
    resumedBy: null,
    terminatedAt: null,
    terminatedBy: null,
    // v0.9.0（2026-10-28，D3）：退役**有自己的记录**，不再靠 `paused` 事后猜。
    // 三个字段与 pausedAt/pausedBy/note 并列存在（退役时两者都写），互不覆盖。
    retiredAt: null,
    retiredBy: null,
    retireNote: null,
    // 解除退役＝**追加**这三个字段（保留 retiredAt 历史），不是擦掉退役记录。
    retiredClearedAt: null,
    retiredClearedBy: null,
    retiredClearedNote: null,
    updatedAt: null,
    file: file ?? null,
    existed: false,
    error: null,
  }
}

export function normalizeDomainState(raw, file) {
  const out = emptyDomainState(file)
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out
  out.scope = typeof raw.scope === 'string' && raw.scope ? raw.scope : null
  out.key = typeof raw.key === 'string' && raw.key ? raw.key : null
  out.paused = raw.paused === true
  out.pausedAt = typeof raw.pausedAt === 'string' ? raw.pausedAt : null
  out.pausedBy = typeof raw.pausedBy === 'string' ? raw.pausedBy : null
  out.note = typeof raw.note === 'string' ? raw.note : null
  out.resumedAt = typeof raw.resumedAt === 'string' ? raw.resumedAt : null
  out.resumedBy = typeof raw.resumedBy === 'string' ? raw.resumedBy : null
  out.terminatedAt = typeof raw.terminatedAt === 'string' ? raw.terminatedAt : null
  out.terminatedBy = typeof raw.terminatedBy === 'string' ? raw.terminatedBy : null
  // v0.9.0（D3）：以前这四个/两个字段会被归一化**静默丢掉**——退役判据就没法落地。
  // 现在原样保留（写入口径＝retireSessionAtomic / set_domain_state 的 patch）。
  out.retiredAt = typeof raw.retiredAt === 'string' && raw.retiredAt ? raw.retiredAt : null
  out.retiredBy = typeof raw.retiredBy === 'string' ? raw.retiredBy : null
  out.retireNote = typeof raw.retireNote === 'string' ? raw.retireNote : null
  out.retiredClearedAt = typeof raw.retiredClearedAt === 'string' && raw.retiredClearedAt ? raw.retiredClearedAt : null
  out.retiredClearedBy = typeof raw.retiredClearedBy === 'string' ? raw.retiredClearedBy : null
  out.retiredClearedNote = typeof raw.retiredClearedNote === 'string' ? raw.retiredClearedNote : null
  out.updatedAt = typeof raw.updatedAt === 'string' ? raw.updatedAt : null
  out.existed = true
  return out
}

/**
 * Read-only load of ONE domain's state record. Missing file / unreadable / malformed all degrade to
 * "no state record" (paused:false) **without throwing** - a broken optional store must never block
 * delivery. `error` is reported so a caller can tell "never stored" from "store is broken".
 */
/**
 * Read-only load of ONE state record, for one (key, scope) pair. Missing file / unreadable /
 * malformed all degrade to "no state record" (paused:false) **without throwing** - a broken
 * optional store must never block delivery. `error` is reported so a caller can tell "never
 * stored" from "store is broken".
 * `scope` 缺省＝按键形状判（见 queueScopeOf）；显式 scope 一律优先（global 的键 `*` 必须显式给）。
 */
export function loadDomainState(stateDir, key, scope) {
  const real = String(scope ?? '').trim().toLowerCase() || queueScopeOf(key)
  const file = stateFileFor(stateDir, key, real)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return emptyDomainState(file)
    return { ...emptyDomainState(file), error: error?.message || String(error) }
  }
  try {
    const parsed = JSON.parse(raw)
    const record = normalizeDomainState(parsed, file)
    record.key = record.key ?? String(key ?? '')
    record.scope = record.scope ?? real
    return record
  } catch (error) {
    return { ...emptyDomainState(file), existed: true, error: error?.message || String(error) }
  }
}

/**
 * 记录里可能出现的 scope 值（四级暂停时代留下的历史值；`project` / `global` 只出现在旧记录里）。
 * 认不出／缺字段 ⇒ 岗位级（v0.4.0/v0.4.1 的记录没有 scope 字段，那时只有岗位级）。
 */
const RECORD_SCOPES = [SCOPE_DOMAIN, SCOPE_SESSION, 'project', 'global']

/** 状态记录里的**真实** scope。 */
export function scopeOfRecord(record) {
  const raw = String(record?.scope ?? '').trim().toLowerCase()
  return RECORD_SCOPES.includes(raw) ? raw : SCOPE_DOMAIN
}

/** Every state record in the store, keyed by lower-cased key (legacy readers) + (scope,key) 精确表. */
export function loadDomainStates(stateDir) {
  const out = {
    dir: stateDirs(stateDir).domains,
    byKey: new Map(),
    // v0.4.2：`<scope>\u0000<key 小写>` -> 记录。跨 scope 的**同名字符串**必须能分开取，
    // 否则"哪个 scope 被按下"会被另一级的记录顶掉。
    byScopeKey: new Map(),
    entries: [],
    error: null,
    unreadable: [],
  }
  let names = []
  try {
    names = fs.readdirSync(out.dir)
  } catch (error) {
    if (!error || error.code !== 'ENOENT') out.error = error?.message || String(error)
    return out
  }
  for (const name of names.sort()) {
    if (!String(name).endsWith('.json')) continue
    const file = path.join(out.dir, name)
    let parsed
    try {
      parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    } catch {
      // 一份读不懂的状态文件不该让整店崩掉，但**也不能静默**：如实列进 unreadable，
      // 由 list_* 的 domainState.unreadableDegraded 暴露出来（降级不静默，是这插件的一贯口径）。
      out.unreadable.push(String(name))
      continue
    }
    const record = normalizeDomainState(parsed, file)
    if (!record.key) {
      out.unreadable.push(String(name))
      continue
    }
    const scope = scopeOfRecord(record)
    record.scope = scope
    out.entries.push(record)
    const lower = String(record.key).toLowerCase()
    if (!out.byKey.has(lower)) out.byKey.set(lower, record)
    out.byScopeKey.set(scope + '\u0000' + lower, record)
  }
  return out
}

/**
 * 只为这批候选键读记录（**不扫全目录**）：send / create / set / drain 这些热路径用。
 * 返回的形状与 loadDomainStates 一致（byKey / byScopeKey / entries / unreadable），
 * 这样 OR 判定与 list 路径共用同一套查找（lookupPauseRecord）。
 */

/**
 * Read-modify-write one state record under BOTH guarantees:
 *   ① 跨进程互斥：整段"读旧记录 → 合并 patch → 写新记录"在 `withFileLock(<file>.lock)` 里
 *      （锁粒度＝每个状态文件一把；`withFileLock` 就是 `fsx.js` 的 `withDomainsLock` 加一层 Windows
 *      瞬时错重试，不重造）。⚠️ 锁**不可重入**——临界区里不要再取同一把锁。
 *   ② 原子落盘：UNIQUE tmp name (`<file>.<pid>.<rand>.tmp`) + rename with retries, through
 *      `writeAtomicUnique()` from `fsx.js`（one implementation, not a second copy）。
 * A file that exists but cannot be parsed ABORTS the write - never overwrite somebody's state
 * blindly. `patch` keys are merged over the existing record（合并发生在锁内 ⇒ 看到的是最新记录）。
 */
export function writeDomainStateAtomic(stateDir, key, patch, scope) {
  const real = String(scope ?? '').trim().toLowerCase() || queueScopeOf(key)
  const file = stateFileFor(stateDir, key, real)
  // 锁粒度＝**每个状态文件一把**（`<file>.lock`），包住"读旧记录 → 合并 patch → 写新记录"整段。
  // 只锁写那一步没用：两进程都拿旧记录打底、后写覆盖先写 ⇒ 静默丢字段（审计 P1-02 第二半：
  // 2×60 次只落到 73，两边各自都回 ok:60/failed:0）。
  // 锁＝fsx.js 的 withFileLock（与 withDomainsLock 同一份实现）；**不可重入**，
  // 所以临界区本体 applyDomainStateWrite() 里不得再取锁。
  const locked = withFileLock(file, () => applyDomainStateWrite({ file, real, key, patch }))
  if (locked.ok) return locked.value
  return { ok: false, reason: locked.reason === 'locked' ? 'locked' : 'lock-failed', error: locked.error, file }
}

/** `writeDomainStateAtomic()` 的临界区本体：**只许在持锁时调用**（它自己不加锁）。 */
function applyDomainStateWrite({ file, real, key, patch }) {
  let existing = new emptyDomainState(file)
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      return { ok: false, reason: 'state-read-failed', error: error?.message || String(error), file }
    }
  }
  if (raw !== undefined) {
    try {
      existing = normalizeDomainState(JSON.parse(raw), file)
    } catch (error) {
      return { ok: false, reason: 'state-file-unreadable', error: error?.message || String(error), file }
    }
    // 防御：文件里的 scope 与本次要写的 scope 不一致 ⇒ **绝不用别人的记录打底**。
    // （v0.4.2 起非岗位级记录各有自己的文件名，正常路径撞不上；这条只挡手改/旧命名残留。）
    if (existing.existed && existing.scope && String(existing.scope).toLowerCase() !== real) {
      return {
        ok: false,
        reason: 'scope-conflict',
        error: `记录里的 scope（${existing.scope}）与本次要写的 scope（${real}）不一致`,
        file,
      }
    }
  }
  const next = {
    ...existing,
    schemaVersion: 1,
    scope: real,
    key: String(key),
    ...patch,
    // 运行期字段一律不落盘（lossless 输出用的，不是数据）。
    file: undefined,
    existed: undefined,
    error: undefined,
    updatedAt: new Date().toISOString(),
  }
  const body = JSON.stringify(next, null, 2) + '\n'
  try {
    // 唯一名 tmp（`<file>.<pid>.<rand>.tmp`）+ rename 重试 ≤10 次 × 10ms：与
    // fsx.js 的 writeAtomicUnique **同款，勿各写一套**。
    // 旧写法（固定名 `<file>.tmp` + 单次 rename）在两进程并发写同一状态文件时会 ENOENT 或
    // 静默覆盖别人的写（审计 P1-02/P2-01 已复现：120 次自增只落到 70）。
    const written = writeAtomicUnique(file, body)
    return { ok: true, file, bytes: written.bytes, record: normalizeDomainState(next, file) }
  } catch (error) {
    return { ok: false, reason: 'write-failed', error: messageOf(error), file }
  }
}

/**
 * v0.8.19（V04=B / 任务 4）：**把一条会话真正标成「退役」的唯一出口**。
 *
 * 谁走它：`claim(retire:true)` 与 `create_domain_session(retire:true)` 的**代别人退役**、
 * `/retire`（本人退役）、`/handoff … retire=now`（复用 `/retire` 同一份 handler）。
 *
 * 落盘规则刻意与 `set_domain_state(scope='session', state='paused')` **完全一致**：
 * 同一个 `writeDomainStateAtomic(stateDir, key, patch, SCOPE_SESSION)`、同一份状态文件
 * （`domains/session-k-<flat>-<sha1>.json`）、同形状的 patch（`paused` / `pausedAt` / `pausedBy` / `note`）
 * ——**不是第二套暂停实现**，所以「交接触发的退役」和「人手按下的暂停」在 list_* 里长得一模一样。
 *
 * 另外补写两个**审计字段** `terminatedAt` / `terminatedBy`（`normalizeDomainState()` 早就保留它们，
 * 不新增任何字段白名单）。⚠️ 它们只是**证据**：任何判据（`kind` / 派生状态「已终结」/ 是否在册）
 * **都不许依赖**这两个字段——判据看的是在任声明册里还有没有这条在任声明（G-01/G-06 的口径）。
 *
 * v0.9.0（2026-10-28，D3「退役有自己的记录」）：退役**不再只是暂停的另一种文案**。这条路径同时写
 * `retiredAt` / `retiredBy` / `retireNote`（与 `paused*` 并列，互不覆盖），判据
 * `isRetired()`（core/retire.js）只看它们。⚠️ 只做「暂时停用 / 停用」的路径**不要**用本函数——
 * 比如建会话写账失败时的自动停用，那只是暂停（用 `writeDomainStateAtomic` 写 paused 即可），
 * 否则会把一条只是停用的会话污染成「已退役」。
 *
 * 永不抛：会话 id 为空 ⇒ `{ok:false, reason:'no-session'}`；写盘失败 ⇒ 原样带回 reason/error；
 * 已经退役（且未解除）⇒ `{ok:true, alreadyRetired:true}` 且**不写盘**（幂等，不刷新时间戳）。
 * 绝不改在任声明册、绝不发消息、绝不叫醒任何会话（调用方自己决定通知）。
 */
export function retireSessionAtomic(stateDir, sessionId, options) {
  const what = options && typeof options === 'object' ? options : {}
  const key = String(sessionId ?? '').trim()
  const base = {
    sessionId: key || null,
    paused: false,
    pausedAt: null,
    terminatedAt: null,
    terminatedBy: null,
    // v0.9.0（D3）：退役自己的三个字段（与暂停字段并列，不覆盖）。
    retiredAt: null,
    retiredBy: null,
    retireNote: null,
    alreadyRetired: false,
    note: typeof what.note === 'string' ? what.note : null,
    file: null,
    bytes: null,
    record: null,
  }
  if (!key) {
    return { ...base, ok: false, reason: 'no-session', error: '会话 id 为空，没有可退役的对象。' }
  }
  // 幂等：**已经退役（且没被解除）就一个字节都不写**——退役者再退役一次不该刷新时间戳，
  // 也不该把「谁退的、为什么」改成第二次的文案。`/retire` 对退役者是放行的，正是靠这条不报错。
  const existing = loadDomainState(stateDir, key, SCOPE_SESSION)
  if (existing.retiredAt && !existing.retiredClearedAt) {
    return {
      ...base,
      ok: true,
      reason: null,
      alreadyRetired: true,
      paused: existing.paused,
      pausedAt: existing.pausedAt,
      terminatedAt: existing.terminatedAt,
      terminatedBy: existing.terminatedBy,
      retiredAt: existing.retiredAt,
      retiredBy: existing.retiredBy,
      retireNote: existing.retireNote,
      file: existing.file,
      record: existing,
      hint: '它本来就处于退役状态（retiredAt 已存在）⇒ 本次没有写任何文件。',
    }
  }
  const at = new Date().toISOString()
  const by = what.by === undefined || what.by === null || what.by === '' ? null : String(what.by)
  const patch = {
    // 与 set_domain_state(state='paused') 逐字同形，别在这里发明新字段名。
    paused: true,
    pausedAt: at,
    pausedBy: by,
    note: base.note,
    // 审计证据：谁、何时把它退掉的（退役动作本身才写，暂停动作不写）。
    terminatedAt: at,
    terminatedBy: by,
    // v0.9.0（D3）：判据字段——`isRetired()` 只看 `retiredAt`（＋没被 `retiredClearedAt` 解除）。
    // 解除过的会话**再退役**时，把解除标记清掉（新一轮退役），旧历史仍在本文件的历史里。
    retiredAt: at,
    retiredBy: by,
    retireNote: base.note,
    retiredClearedAt: null,
    retiredClearedBy: null,
    retiredClearedNote: null,
  }
  const written = writeDomainStateAtomic(stateDir, key, patch, SCOPE_SESSION)
  if (!written.ok) {
    return { ...base, ok: false, reason: written.reason || 'write-failed', error: written.error ?? null, file: written.file }
  }
  return {
    ...base,
    ok: true,
    reason: null,
    paused: true,
    pausedAt: at,
    terminatedAt: at,
    terminatedBy: by,
    retiredAt: at,
    retiredBy: by,
    retireNote: base.note,
    file: written.file,
    bytes: written.bytes ?? null,
    record: written.record ?? null,
  }
}
