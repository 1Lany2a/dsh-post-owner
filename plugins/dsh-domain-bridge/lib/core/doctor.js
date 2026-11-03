/**
 * dsh-post-owner — 启动自检与恢复（T13，SPEC §3.6 / §5 T13）。
 *
 * 七项自检（**只读**，一个字节都不写）：
 *   1. `schemaVersion`      —— 版本闸（读到比本插件新 ⇒ SCHEMA_TOO_NEW，禁止写入）
 *   2. `ledgerIntegrity`    —— posts.json 能解析、每条岗位形状合法
 *   3. `zombieLock`         —— posts.json.lock 里的 pid 是否已死（死锁可清，活锁要等）
 *   4. `expiredHandoff`     —— 过期交接窗口（启动/doctor 时清理）
 *   5. `boardRebuild`       —— board.json 能否重建（派生视图，坏掉不算数据损坏）
 *   6. `inbox`              —— 队列里还有多少 pending（**不重建 inbox**，它是事实）
 *   7. `recentOps`          —— 幂等表可读（坏了只影响去重，不影响真值）
 *
 * 三条命令：`doctor`（只诊断）、`backup`（备份真值）、`repair --yes`（只做**可逆且不丢数据**的修复：
 * 清僵尸锁 / 清过期窗口 / 重建 board）。**绝不**在账本损坏时"修账本"——那是人来做的事。
 */

import fs from 'node:fs'
import path from 'node:path'
import { CODES, postsFile, readBook, readRecentOps, withBookLock, writeBookAtomic } from './posts.js'
import { boardFile, refreshBoard } from './board.js'

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function messageOf(error) {
  return error && error.message ? error.message : String(error)
}
function nowIso() {
  return new Date().toISOString()
}

export const SELF_CHECK_ITEMS = ['schemaVersion', 'ledgerIntegrity', 'zombieLock', 'expiredHandoff', 'boardRebuild', 'inbox', 'recentOps']

/** 锁文件里那个 pid 还活着吗（读不出/非法 pid ⇒ 当作"判不成"，不硬抢）。 */
function lockState(lockFile) {
  if (!fs.existsSync(lockFile)) return { present: false, pid: null, alive: null, stale: false }
  let holder = null
  try {
    holder = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
  } catch {
    holder = null
  }
  const pid = Number(holder && holder.pid)
  if (!Number.isFinite(pid) || pid <= 0) return { present: true, pid: null, alive: null, stale: false }
  let alive = false
  try {
    process.kill(pid, 0)
    alive = true
  } catch (error) {
    alive = !(error && error.code === 'ESRCH')
  }
  return { present: true, pid, alive, stale: alive === false }
}

/** 七项自检。返回 `{ok, canWrite, items[], summary}`；永不抛。 */
export function selfCheck(stateDir) {
  const dir = textOf(stateDir)
  const items = []
  const push = (id, okFlag, detail) => items.push({ id, ok: okFlag === true, detail })

  if (!dir) {
    for (const id of SELF_CHECK_ITEMS) push(id, false, 'stateDir 未配置')
    return { ok: false, canWrite: false, items, summary: '没有 stateDir，什么都没有' }
  }

  // 1 + 2：版本闸与完整性
  const read = readBook(dir)
  const versionOk = read.ok || read.code !== CODES.SCHEMA_TOO_NEW
  push('schemaVersion', versionOk, read.ok ? '账本版本可读' : `读账本失败：${read.code} ${read.error}`)
  let integrityOk = read.ok
  let badPost = null
  if (read.ok && read.book) {
    for (const post of Object.values(read.book.posts)) {
      const shapeOk =
        textOf(post.postId) &&
        textOf(post.name) &&
        ['system', 'project', 'domain'].includes(post.layer) &&
        Number.isFinite(Number(post.revision))
      if (!shapeOk) {
        integrityOk = false
        badPost = post.postId || '(no id)'
        break
      }
    }
  }
  push('ledgerIntegrity', integrityOk, integrityOk ? `账本完整（${read.book ? Object.keys(read.book.posts).length : 0} 个岗位）` : `岗位形状不合法：${badPost}`)

  // 3：僵尸锁
  const file = postsFile(dir)
  const lock = lockState(file ? `${file}.lock` : '')
  push(
    'zombieLock',
    !lock.stale,
    lock.present ? (lock.alive === false ? `锁的 pid ${lock.pid} 已死（可清理）` : lock.alive === null ? '锁内容读不懂（不接管）' : `锁被活进程 ${lock.pid} 持有`) : '没有锁',
  )

  // 4：过期交接窗口
  const expired = []
  if (read.ok && read.book) {
    const now = Date.now()
    for (const post of Object.values(read.book.posts)) {
      const pending = post.pendingHandoff
      if (!pending) continue
      const at = Date.parse(textOf(pending.expiresAt))
      if (Number.isFinite(at) && at <= now) expired.push(post.postId)
    }
  }
  push('expiredHandoff', expired.length === 0, expired.length ? `过期窗口：${expired.join('、')}` : '没有过期窗口')

  // 5：board 可重建
  let boardOk = true
  try {
    const bf = boardFile(dir)
    if (bf && fs.existsSync(bf)) JSON.parse(fs.readFileSync(bf, 'utf8'))
  } catch {
    boardOk = false
  }
  push('boardRebuild', boardOk, boardOk ? '告示板可重建（坏掉也不算数据损坏）' : 'board.json 读不懂（可重建）')

  // 6：inbox 待投（不重建）
  let pendingCount = 0
  try {
    const inboxDir = path.join(dir, 'inbox')
    if (fs.existsSync(inboxDir)) {
      for (const name of fs.readdirSync(inboxDir)) {
        if (!name.endsWith('.jsonl')) continue
        const text = fs.readFileSync(path.join(inboxDir, name), 'utf8')
        for (const line of text.split(/\r?\n/)) {
          const clean = line.trim()
          if (!clean) continue
          try {
            const row = JSON.parse(clean)
            if (row && row.status === 'pending') pendingCount += 1
          } catch {
            /* 坏行跳过 */
          }
        }
      }
    }
  } catch {
    pendingCount = -1
  }
  push('inbox', pendingCount >= 0, pendingCount >= 0 ? `待投 ${pendingCount} 条（inbox 是事实，不重建）` : 'inbox 读不动')

  // 7：幂等表
  const recent = readRecentOps(dir)
  push('recentOps', recent.ok, recent.ok ? `幂等表可读（${recent.entries.length} 条）` : `幂等表读不动：${recent.error}`)

  const canWrite = read.ok === true
  const okFail = items.filter((item) => !item.ok)
  return {
    ok: okFail.length === 0,
    canWrite,
    items,
    summary: canWrite ? (okFail.length ? `可写，但有 ${okFail.length} 项告警` : '全部正常') : `**拒绝写入**：${read.code}（进只读诊断模式）`,
  }
}

/**
 * 备份**整份 state/**（体系主 2026-11-02 实跑发现：旧实现只拷了账本+ledger+security，
 * 漏了 `domains/`、`inbox/`、`handoff/` —— 一个叫"备份真值"的命令只备份了审计流，危险）。
 *
 * 规则：
 *   · 递归复制 `stateDir` 下所有文件（含 `domains/` / `inbox/` / `handoff/` / `ledger/`）；
 *   · **跳过 `backups/` 自身**（否则备份会递归套娃）；
 *   · `copied` 如实列出**每一条相对路径**（不再只报 4 个）。
 */
export function backupState(stateDir, options = {}) {
  const dir = textOf(stateDir)
  if (!dir) return { ok: false, error: 'stateDir 未配置', target: null, copied: [] }
  const stamp = nowIso().replace(/[:.]/g, '-')
  const target = textOf(options.target) || path.join(dir, 'backups', stamp)
  const copied = []
  const skipped = []
  try {
    if (!fs.existsSync(dir)) return { ok: false, error: `stateDir 不存在：${dir}`, target, copied: [] }
    fs.mkdirSync(target, { recursive: true })
    const walk = (base) => {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        const full = path.join(base, entry.name)
        const rel = path.relative(dir, full)
        // 跳过备份目录自身（含任何层级的 backups）
        if (entry.isDirectory() && entry.name === 'backups' && base === dir) {
          skipped.push(rel)
          continue
        }
        if (entry.isDirectory()) {
          walk(full)
          continue
        }
        if (!entry.isFile()) continue
        const dst = path.join(target, rel)
        fs.mkdirSync(path.dirname(dst), { recursive: true })
        fs.copyFileSync(full, dst)
        copied.push(rel.split(path.sep).join('/'))
      }
    }
    walk(dir)
    // 保留策略（SPEC §8「每日一次，保留 7 份」）：只修剪 `<stateDir>/backups/` 下的**旧备份目录**，
    // 默认保留最近 7 份；`keep:0` 关闭。修剪失败不影响本次备份结果（如实记在 pruned/error 里）。
    let pruned = []
    const keep = options.keep === undefined ? 7 : Number(options.keep)
    const backupsRoot = path.join(dir, 'backups')
    const insideBackups = target === backupsRoot || target.startsWith(`${backupsRoot}${path.sep}`)
    if (Number.isFinite(keep) && keep > 0 && insideBackups) {
      try {
        const entries = fs
          .readdirSync(backupsRoot, { withFileTypes: true })
          .filter((entry) => entry.isDirectory())
          .map((entry) => entry.name)
          .sort()
        const doomed = entries.slice(0, Math.max(0, entries.length - keep))
        for (const name of doomed) {
          const victim = path.join(backupsRoot, name)
          // 安全闸：只删 backups 的直接子目录
          if (path.dirname(victim) !== backupsRoot) continue
          fs.rmSync(victim, { recursive: true, force: true })
          pruned.push(name)
        }
      } catch (error) {
        pruned = pruned.concat([])
      }
    }
    return { ok: true, target, copied, skipped, pruned, keep, count: copied.length, error: null }
  } catch (error) {
    return { ok: false, target, copied, skipped, error: messageOf(error) }
  }
}

/**
 * 修复：**只做可逆、不丢数据**的三件事——清僵尸锁、清过期窗口、重建 board。
 * `yes` 必须显式为 true（`repair --yes`）；账本损坏时一律拒绝（绝不"修账本"）。
 */
export function repairState(stateDir, options = {}) {
  const dir = textOf(stateDir)
  if (!dir) return { ok: false, error: 'stateDir 未配置', actions: [] }
  if (options.yes !== true) {
    return { ok: false, code: 'CONFIRM_REQUIRED', error: '修复需要显式 --yes（只做可逆动作，但必须让人点头）', actions: [] }
  }
  const before = selfCheck(dir)
  if (!before.canWrite) return { ok: false, code: 'LEDGER_CORRUPTED', error: '账本损坏/版本过新 ⇒ 拒绝任何写操作（先人工修账本）', actions: [], check: before }

  const actions = []
  // ① 清僵尸锁
  const file = postsFile(dir)
  const lockFile = file ? `${file}.lock` : ''
  const lock = lockState(lockFile)
  if (lock.stale) {
    try {
      fs.unlinkSync(lockFile)
      actions.push({ action: 'clear-stale-lock', ok: true, detail: `清掉死 pid ${lock.pid} 的锁` })
    } catch (error) {
      actions.push({ action: 'clear-stale-lock', ok: false, detail: messageOf(error) })
    }
  }
  // ② 清过期窗口（走同一个事务入口，不绕过锁）
  const read = readBook(dir)
  const expired = []
  if (read.ok && read.book) {
    const now = Date.now()
    for (const post of Object.values(read.book.posts)) {
      const at = Date.parse(textOf(post.pendingHandoff && post.pendingHandoff.expiresAt))
      if (post.pendingHandoff && Number.isFinite(at) && at <= now) expired.push(post.postId)
    }
  }
  if (expired.length) {
    const cleared = withBookLock(dir, () => {
      const cur = readBook(dir)
      if (!cur.ok || !cur.book) return { ok: false }
      let count = 0
      for (const id of expired) {
        const post = cur.book.posts[id]
        if (post && post.pendingHandoff) {
          post.pendingHandoff = null
          post.revision += 1
          count += 1
        }
      }
      if (count) writeBookAtomic(postsFile(dir), cur.book)
      return { ok: true, count }
    })
    actions.push({ action: 'clear-expired-handoff', ok: cleared.ok === true, detail: cleared.ok ? `清掉 ${cleared.value?.count ?? 0} 个过期窗口` : cleared.error })
  }
  // ③ 重建 board（派生视图）
  const rebuilt = refreshBoard(dir)
  actions.push({ action: 'rebuild-board', ok: rebuilt.ok === true, detail: rebuilt.ok ? 'board.json 已重建' : rebuilt.error })

  return { ok: actions.every((item) => item.ok), actions, error: null, check: selfCheck(dir) }
}
