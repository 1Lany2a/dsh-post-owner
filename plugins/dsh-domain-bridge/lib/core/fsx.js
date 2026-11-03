/**
 * dsh-post-owner — 本插件唯一的「进程间锁 + 唯一名 tmp」写盘通道。
 *
 * 2.0（T16 收尾）从 `registrations.js` **原样搬出**：这两个函数从来不属于「注册册」这个业务概念，
 * 它们是通用的文件系统原语（`withDomainsLock` 锁 `<file>.lock`，`writeAtomicUnique` 写任意文件）。
 * 搬家不改语义、不改签名、不改返回键——只是让它们不再被一个待删的旧账模块挟持。
 *
 * 为什么这么写（2026-10-19 调研实测）：
 *   · 固定名 `<file>.tmp` 在并发下会**静默丢写**（A 报成功、内容却被 B 冲掉，已复现）；
 *   · `wx` 独占锁文件是 Windows 上实测可用的原子获取（第二次必 EEXIST）；
 *   · `renameSync` 在 Windows 上会被杀软/索引器干扰（EACCES/EBUSY/EPERM）⇒ 必须重试。
 *
 * **永不抛**：`withDomainsLock` 回 `{ok, value, reason, error}`。
 * 唯一例外是 `writeAtomicUnique()`——它是字节级写入器，**故意抛错**（成功回 `{bytes}`），
 * 让每个写盘器各自决定怎么回报。
 */

import fs from 'node:fs'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { messageOf } from './shared.js'
import { warn } from './tools.js'

/** 审计 traceId（项目规则 vibe-audit-logger-lite）：抢锁接管与写失败共用它。 */
const TRACE_ID = 'bridge-s04-1019'

const LOCK_RETRIES = 15
const LOCK_WAIT_MS = 20
const RENAME_RETRIES = 10
const RENAME_WAIT_MS = 10

function plainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 锁里的 pid 还活着吗？`process.kill(pid, 0)` 抛 `ESRCH` = 死锁（可接管）。
 * pid 读不出 / 非正数（如 0 = 进程组）⇒ 一律当作"活着"：**读不懂的锁绝不接管**，
 * 宁可如实报 locked 让人来处理，也不去删一把不认识的锁。
 */
function pidIsDead(pid) {
  const n = Number(pid)
  if (!Number.isInteger(n) || n <= 0) return false
  try {
    process.kill(n, 0)
    return false
  } catch (error) {
    return error?.code === 'ESRCH'
  }
}

let sleepView = null

/**
 * 同步睡眠。**必须是同步的**：所有读-改-写路径都在同步链里（没有 await），
 * 把锁改成 async 会把所有调用方一起改掉。
 * 优先 Atomics.wait（不烧 CPU）；SharedArrayBuffer/Atomics 不可用时退化为忙等兜底。
 */
function sleepSync(ms) {
  if (!(ms > 0)) return
  try {
    if (!sleepView) sleepView = new Int32Array(new SharedArrayBuffer(4))
    Atomics.wait(sleepView, 0, 0, ms)
    return
  } catch {
    /* 兜底：下面的忙等 */
  }
  const end = Date.now() + ms
  while (Date.now() < end) {
    /* 兜底忙等：正常路径不会走到这里 */
  }
}

/** 唯一名 tmp：`<file>.<pid>.<rand>.tmp`（固定名会被并发写踩，实测已复现）。 */
function tmpNameFor(file) {
  let rand
  try {
    rand = randomBytes(4).toString('hex')
  } catch {
    rand = Math.random().toString(16).slice(2, 10)
  }
  return `${file}.${process.pid}.${rand}.tmp`
}

// ------------------------------------------------------------------ 锁

/**
 * 独占锁：锁文件 `<file>.lock`，`fs.writeFileSync(lock, JSON.stringify({pid, at}), {flag:'wx'})`。
 * `EEXIST` ⇒ 最多重试 15 次 × 20ms；**超时未获锁**时若锁内 pid 已死 ⇒ 删锁重试一次，否则
 * `{ok:false, reason:'locked'}`（绝不硬写）。
 *
 * 可重入性：**不可重入**（同一进程对同一个文件嵌套调用会等到超时；本插件自己不会嵌套）。
 * `fn` 抛错 ⇒ 如实回 `{ok:false, error}`，锁照样在 `finally` 里释放。
 */
export function withDomainsLock(domainsFile, fn) {
  const file = String(domainsFile ?? '')
  if (!file) return { ok: false, value: null, reason: 'no-file', error: '在任声明册路径为空，无法加锁。' }
  if (typeof fn !== 'function') {
    return { ok: false, value: null, reason: 'no-function', error: 'withDomainsLock 需要一个要执行的函数。' }
  }
  const lockFile = file + '.lock'
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
  } catch (error) {
    return { ok: false, value: null, reason: 'lock-failed', error: messageOf(error) }
  }

  const payload = JSON.stringify({ pid: process.pid, at: new Date().toISOString() })
  let acquired = false
  let lastError = null
  for (let attempt = 0; attempt <= LOCK_RETRIES && !acquired; attempt++) {
    if (attempt > 0) sleepSync(LOCK_WAIT_MS)
    try {
      fs.writeFileSync(lockFile, payload, { flag: 'wx' })
      acquired = true
    } catch (error) {
      if (!lockContention(error, lockFile)) {
        return { ok: false, value: null, reason: 'lock-failed', error: messageOf(error) }
      }
      lastError = error
    }
  }

  if (!acquired) {
    const holder = readLockHolder(lockFile)
    if (holder && pidIsDead(holder.pid)) {
      // 死锁接管：**只重试一次**（spec §2.3）。接管前先按内容确认：拿到的还是刚才那把锁。
      warn(`${`[${TRACE_ID}] `}在任声明册锁：锁内 pid ${holder.pid} 已死 ⇒ 删锁重试一次（${lockFile}）`)
      try {
        const again = readLockHolder(lockFile)
        if (again && String(again.pid) === String(holder.pid) && pidIsDead(again.pid)) fs.unlinkSync(lockFile)
      } catch {
        /* 已经没了/删不掉：下面那次 wx 会如实失败 */
      }
      try {
        fs.writeFileSync(lockFile, payload, { flag: 'wx' })
        acquired = true
      } catch (error) {
        lastError = error
      }
    }
    if (!acquired) {
      return {
        ok: false,
        value: null,
        reason: 'locked',
        error:
          `等待锁超时（${LOCK_RETRIES} 次 × ${LOCK_WAIT_MS}ms），锁内 pid ${holder?.pid ?? '（读不出）'} 仍活着：` +
          `${messageOf(lastError)}（${lockFile}）`,
      }
    }
  }

  try {
    const value = fn()
    return { ok: true, value: value === undefined ? null : value, error: null }
  } catch (error) {
    return { ok: false, value: null, reason: 'function-threw', error: messageOf(error) }
  } finally {
    releaseLock(lockFile, payload)
  }
}

/** Windows 特例 + 正常争用：只有"确认锁在那儿"才当成抢不到，其它 IO 错误一律如实失败。 */
function lockContention(error, lockFile) {
  if (!error) return false
  if (error.code === 'EEXIST') return true
  // 宿主的 dsh-atomic-write 同样处理这条：Windows 上 `wx` 撞上别人持有的锁可能报 EPERM/EACCES。
  if (error.code === 'EPERM' || error.code === 'EACCES') {
    try {
      return fs.existsSync(lockFile)
    } catch {
      return false
    }
  }
  return false
}

function readLockHolder(lockFile) {
  try {
    const json = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
    return plainObject(json) ? json : null
  } catch {
    return null
  }
}

/** 只删自己的锁：内容已经变了 ⇒ 说明锁被（接管后）别人重新持有，绝不删别人的。 */
function releaseLock(lockFile, payload) {
  try {
    if (fs.readFileSync(lockFile, 'utf8') !== payload) return
    fs.unlinkSync(lockFile)
  } catch {
    /* 锁已经不在了：正常路径 */
  }
}

/**
 * 跨进程 `.lock` 通道（读-改-写热路径用）。**就是上面那个 `withDomainsLock` 加了 Windows 瞬时错重试**，
 * 所以它住在这里、和 `withDomainsLock` 同一份实现——不是第二套锁。
 *
 * 契约（与 `withDomainsLock` 逐字相同）：回 `{ok, value, reason, error}`，**永不抛**；
 * `fn` 抛错 ⇒ `{ok:false, reason:'function-threw'}`，锁照样在 finally 释放。
 * **不可重入**：同一进程对同一个文件嵌套取锁会等到超时（15 次 × 20ms ⇒ `reason:'locked'`），
 * 所以处理函数体内**绝不允许**再取同一把锁（见 updateInboxStatus / writeDomainStateAtomic）。
 */
export function withFileLock(file, fn) {
  let locked = withDomainsLock(file, fn)
  // Windows 实测补丁：`wx` 撞上"对方**刚**删掉的那把锁"时报 EPERM/EACCES，而 lockContention()
  // 只在"此刻还看得见锁文件"时才算争用 ⇒ 极小概率把一次正常争用误判成 `lock-failed`
  // （2×20 条队列实测遇到 1/40：EPERM … open '<inbox>.lock'）。这里只对**这一类瞬时 IO 错**
  // 做有界重试（≤3 次 × 25ms）；锁的实现/语义仍是上面那一份，没有第二套。
  for (let attempt = 0; attempt < 3 && !locked.ok && locked.reason === 'lock-failed' && transientLockError(locked.error); attempt++) {
    sleepSync(25)
    locked = withDomainsLock(file, fn)
  }
  return locked
}

/** 只认 Windows 上"抢锁时目录项正在变"这一类瞬时错误（EPERM/EACCES/EBUSY）；别的错照实回。 */
function transientLockError(error) {
  return /EPERM|EACCES|EBUSY/i.test(String(error ?? ''))
}

// ------------------------------------------------------------------ 写盘（唯一名 tmp）

/**
 * 字节级原子写入：唯一名 tmp + `rename` 重试（≤10 次 × 10ms）+ `finally` 删自己的 tmp。
 * **故意抛错**（成功回 `{bytes}`），调用方负责转成自己的回执形状。
 * 调用约定：**必须在 `withDomainsLock()` 里调用**（本函数自己不加锁）。
 */
export function writeAtomicUnique(file, body) {
  const target = String(file ?? '')
  if (!target) throw new Error('写入路径为空。')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = tmpNameFor(target)
  try {
    fs.writeFileSync(tmp, body, { encoding: 'utf8', flag: 'wx' })
    let lastError = null
    let renamed = false
    for (let attempt = 0; attempt <= RENAME_RETRIES && !renamed; attempt++) {
      if (attempt > 0) sleepSync(RENAME_WAIT_MS)
      try {
        fs.renameSync(tmp, target)
        renamed = true
      } catch (error) {
        lastError = error
      }
    }
    if (!renamed) throw lastError
    return { bytes: Buffer.byteLength(body, 'utf8') }
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* 已经 rename 走了 / 清理失败都不掩盖原始错误 */
    }
  }
}
