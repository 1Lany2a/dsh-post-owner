/**
 * dsh-post-owner — 本插件**唯一**的「进程间锁 + 唯一名 tmp」写盘通道。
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
 *
 * F4（2026-11-06）：本文件是**唯一**的 `.lock` 实现，载荷升到 schema 2，并修掉两个实测缺口：
 *   · pid 复用（Windows 很常见）⇒ 老实现只比 pid，「死锁接管」永远接不上，每次 transact 等满
 *     300ms 后报 `LEDGER_CORRUPTED`，只能人工 `doctor repair`；
 *     现在锁里带 `host` / `instanceId`，接管时**整包原文二次比对**（见 `reclaimDeadLock`）。
 *   · 隐藏耦合：本文件是**纯内核**（不碰 ctx），所以**只 import** `node:fs` / `node:path` /
 *     `node:crypto` / `node:os` 与 `./shared.js` 的 `messageOf`；告警用模块内的 `warn()`。
 *
 * 为什么**不加 TTL**（设计文档已论证，别重新引入）：TTL 会造出
 * 「持有者卡顿 → TTL 到期 → 别人抢到 → 持有者恢复继续写」的**双写者**反例，
 * 比"卡住等人工/接管"危险得多。跨主机也一样：单机设计，不共享 stateDir，**不接管**。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomBytes } from 'node:crypto'
import { messageOf } from './shared.js'

/** 审计 traceId（项目规则 vibe-audit-logger-lite）：抢锁接管与写失败共用它。 */
const TRACE_ID = 'bridge-s04-1019'

const LOCK_RETRIES = 15
const LOCK_WAIT_MS = 20
const RENAME_RETRIES = 10
const RENAME_WAIT_MS = 10

/** 锁载荷版本：1 = 旧锁（只有 `{pid, at}`，没有 `schema`），2 = 带 host/instanceId。 */
const LOCK_SCHEMA = 2

/**
 * 本机主机名（模块加载时取一次）。拿不到 ⇒ `''`，此时**不判 foreign**（宁可不接管也不误杀本机锁）。
 */
const LOCAL_HOST = (() => {
  try {
    return String(os.hostname() || '')
  } catch {
    return ''
  }
})()

/**
 * 本进程的稳定随机 id（模块加载时生成一次，不是每次取锁都换）。
 * 用来区分「同一个 pid 的不同进程实例」——Windows 上 pid 复用极常见，
 * 只有 `at` 相同还不够（同一毫秒可能撞），加上它接管判定才站得住。
 */
const INSTANCE_ID = (() => {
  try {
    return `inst-${randomBytes(4).toString('hex')}`
  } catch {
    return `inst-${Math.random().toString(16).slice(2, 10).padEnd(8, '0')}`
  }
})()

/**
 * 模块内告警（**替代原先从 `tools.js` 引入的 `warn`**）。
 * `tools.js` 是碰 ctx 的宿主文件，fsx.js 是纯内核——那条 import 是隐藏耦合，已经删掉。
 * 输出形状与 `tools.warn()` 一致（一行带 traceId 前缀的中文告警），只是前缀换成 traceId。
 * 告警永远不是失败点，所以自己也不许抛。
 */
function warn(message) {
  try {
    console.error(`[dsh-domain-bridge][${TRACE_ID}] ${message}`)
  } catch {
    /* 连 console 都不该成为失败点 */
  }
}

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

/** 本次取锁要写进去的那一包原文（**整包字符串**：释放时按它做整包比对）。 */
function lockPayload() {
  return JSON.stringify({
    pid: process.pid,
    host: LOCAL_HOST,
    instanceId: INSTANCE_ID,
    at: new Date().toISOString(),
    schema: LOCK_SCHEMA,
  })
}

// ------------------------------------------------------------------ 锁

/**
 * 独占锁：锁文件 `<file>.lock`，`fs.writeFileSync(lock, payload, {flag:'wx'})`。
 * `EEXIST` ⇒ 最多重试 15 次 × 20ms；**超时未获锁**时走 `reclaimDeadLock()`：
 * 只接管「本机 + pid 已死 + 两次读取原文逐字节相等」的锁，否则
 * `{ok:false, reason:'locked'}`（绝不硬写）、跨主机的锁回 `{ok:false, reason:'foreign-host'}`。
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

  const payload = lockPayload()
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
    const reclaim = reclaimDeadLock(lockFile, payload)
    if (reclaim.code === 'taken') {
      acquired = true
    } else if (reclaim.code === 'foreign-host') {
      return { ok: false, value: null, reason: 'foreign-host', error: reclaim.error }
    } else if (reclaim.code === 'changed' || reclaim.code === 'vanished') {
      // 原文不一致（或锁在两次读取之间消失）⇒ **绝不删**。但老实现（以及现在的实现）在这条路径上
      // 还会再试一次 wx：尝试创建本身不动别人的锁，锁还在就照样 EEXIST ⇒ 如实报 locked；
      // 锁刚好被正常释放时就顺势拿到（这是老实现就有的好性质，保留）。
      try {
        fs.writeFileSync(lockFile, payload, { flag: 'wx' })
        acquired = true
      } catch {
        /* 锁确实还在别人手里：按 locked 回报 */
      }
      if (!acquired) {
        return {
          ok: false,
          value: null,
          reason: 'locked',
          error:
            reclaim.code === 'vanished'
              ? `等待锁超时（${LOCK_RETRIES} 次 × ${LOCK_WAIT_MS}ms）后准备接管，但锁在两次读取之间消失`
                + `（期间被别人释放/接管）⇒ 放弃接管（${lockFile}）`
              : `等待锁超时（${LOCK_RETRIES} 次 × ${LOCK_WAIT_MS}ms）后准备接管，但两次读取的锁原文不一致`
                + `（期间被别人接管/重写）⇒ 放弃接管：${reclaim.error}（${lockFile}）`,
        }
      }
    } else if (reclaim.code === 'write-failed') {
      // 死锁已删，但重新 wx 时被第三方抢先 ⇒ 如实报 locked（**绝不**再删一次）。
      return {
        ok: false,
        value: null,
        reason: 'locked',
        error:
          `等待锁超时（${LOCK_RETRIES} 次 × ${LOCK_WAIT_MS}ms），删掉 pid ${reclaim.pid ?? '（读不出）'} 的死锁后`
          + `重新抢锁失败（已被别人抢先/目录项不可写）：${reclaim.error}（${lockFile}）`,
      }
    }
    if (!acquired) {
      // 剩下两种：`alive`（pid 还活着）与 `unreadable`（坏 JSON / 读不出 pid）。
      // 两种都**绝不删**，只是 error 文案要讲清是哪一种——排障的人一眼能分辨。
      return {
        ok: false,
        value: null,
        reason: 'locked',
        error:
          reclaim.code === 'unreadable'
            ? `等待锁超时（${LOCK_RETRIES} 次 × ${LOCK_WAIT_MS}ms），锁内容读不懂（坏 JSON / 不是对象）`
              + `⇒ 不接管、绝不删：${messageOf(lastError)}（${lockFile}）`
            : `等待锁超时（${LOCK_RETRIES} 次 × ${LOCK_WAIT_MS}ms），锁内 pid ${reclaim.pid ?? '（读不出）'} 仍活着：`
              + `${messageOf(lastError)}（${lockFile}）`,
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

/**
 * 超时后的**死锁接管**。返回 `{code, pid?, error?}`，`code` 取值：
 *   `taken`       已删掉死锁并重新抢到（调用方置 acquired）
 *   `foreign-host` 锁由另一台主机持有 ⇒ **一律不接管**（单机设计，不支持跨主机共享 stateDir）
 *   `changed`     二次比对不一致 ⇒ 放弃删除，按 `locked` 回报
 *   `vanished`    重读时锁已经不在了（别人正常释放）⇒ 不删任何东西，直接再试一次 `wx`
 *   `alive`       pid 还活着 ⇒ 按 `locked` 回报
 *   `unreadable`  读不懂 / 已经不在了 ⇒ 按 `locked` 回报，**绝不删**
 *   `write-failed` 删掉了却没能重新抢到（有人抢先）⇒ 按 `locked` 回报
 *
 * 核心正确性要求在**二次比对**：先记下第一次读到的**整包原文**，删除前**重读一次**，
 * 两次原文逐字节相等、且 pid 仍然已死、且仍不是外来主机，才允许 `unlinkSync`。
 * 只比 pid 不够：pid 会被复用，而「我读到一把死锁 → 等我删时它已被别人接管并重新持有」
 * 这种窗口必须被原文比对挡住。
 */
function reclaimDeadLock(lockFile, payload) {
  const first = readLockRaw(lockFile)
  const holder = parseLockText(first)
  if (!holder) return { code: 'unreadable', pid: null }
  if (isForeignHost(holder)) {
    return {
      code: 'foreign-host',
      pid: holder.pid,
      error:
        `锁由另一台主机（host=${holder.host}）持有，本机（host=${LOCAL_HOST || '未知'}）不接管`
        + '（单机设计，不支持跨主机共享 stateDir）',
    }
  }
  if (!pidIsDead(holder.pid)) return { code: 'alive', pid: holder.pid }

  // 二次比对：**删除前重读整包原文**，逐字节相等才动手。
  const second = readLockRaw(lockFile)
  if (second === null) {
    // 锁在两次读取之间消失了（持有者正常释放）⇒ 不删任何东西，交给调用方再试一次 wx。
    return { code: 'vanished', pid: holder.pid }
  }
  if (second !== first) {
    return {
      code: 'changed',
      pid: holder.pid,
      error: `第一次读到 pid=${holder.pid} 的锁，删除前重读已不同（两次读取的锁原文不一致：被改写/被接管）`,
    }
  }
  const again = parseLockText(second)
  if (!again) return { code: 'changed', pid: holder.pid, error: '删除前重读的锁内容已读不懂' }
  if (isForeignHost(again)) {
    return {
      code: 'foreign-host',
      pid: again.pid,
      error: `重读时发现锁由另一台主机（host=${again.host}）持有，本机不接管（单机设计）`,
    }
  }
  if (!pidIsDead(again.pid)) return { code: 'changed', pid: again.pid, error: '删除前重读的锁 pid 已复活' }

  // 走到这里：本机 + pid 已死 + 两次原文逐字节相等 ⇒ 可以接管。
  warn(
    `在任声明册锁：锁内 pid ${holder.pid}（schema ${holder.schema}${holder.instanceId ? ` / ${holder.instanceId}` : ''}）`
      + ` 已死且两次读取一致 ⇒ 删锁重试一次（${lockFile}）`,
  )
  let unlinked = true
  let unlinkError = null
  try {
    fs.unlinkSync(lockFile)
  } catch (error) {
    // 删不掉（被占/已消失）：不当作接管成功，但下面仍试一次 wx——
    // 若锁刚好被主人正常释放了，这一下就正常拿到；否则 wx 会 EEXIST/EPERM ⇒ 如实失败。
    unlinked = false
    unlinkError = error
  }
  try {
    fs.writeFileSync(lockFile, payload, { flag: 'wx' })
    return { code: 'taken', pid: holder.pid }
  } catch (error) {
    return {
      code: 'write-failed',
      pid: holder.pid,
      error: unlinked
        ? `死锁已删，但重新抢锁失败：${messageOf(error)}`
        : `死锁删不掉（${messageOf(unlinkError)}），重新抢锁也失败：${messageOf(error)}`,
    }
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

/** 读锁文件**原文**（utf8）。读不到/读失败 ⇒ `null`（调用方一律按"不接管"处理）。 */
function readLockRaw(lockFile) {
  try {
    return fs.readFileSync(lockFile, 'utf8')
  } catch {
    return null
  }
}

/**
 * 把锁原文解析成**规范化**的持有者视图（向后兼容旧锁）：
 *   · 旧锁只有 `{pid, at}`，没有 `schema` / `host` / `instanceId` ⇒ 视为 `schema:1`、本机、无实例 id；
 *   · 解析不出来（坏 JSON / 不是对象）⇒ `null`，调用方**绝不接管**。
 */
function parseLockText(text) {
  if (typeof text !== 'string' || !text) return null
  let json
  try {
    json = JSON.parse(text)
  } catch {
    return null
  }
  if (!plainObject(json)) return null
  return {
    pid: json.pid,
    host: typeof json.host === 'string' && json.host ? json.host : null,
    instanceId: typeof json.instanceId === 'string' && json.instanceId ? json.instanceId : null,
    schema: Number.isInteger(json.schema) && json.schema > 0 ? json.schema : 1,
  }
}

/**
 * 是不是"别的机器"的锁？旧锁没有 `host` ⇒ 视为本机（向后兼容线上可能残留的旧锁）；
 * 本机 hostname 取不到（`LOCAL_HOST === ''`）⇒ 也不判外来（宁可不接管也不误杀）。
 */
function isForeignHost(holder) {
  if (!holder || !holder.host) return false
  if (!LOCAL_HOST) return false
  return holder.host !== LOCAL_HOST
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
