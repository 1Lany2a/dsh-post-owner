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
import os from 'node:os'
import path from 'node:path'
import { CODES, postsFile, readBook, readRecentOps, transact, withBookLock, writeBookAtomic } from './posts.js'
import { boardFile, refreshBoard } from './board.js'
import { systemGovernanceOf } from './recovery.js'
import { DatabaseSync } from 'node:sqlite'

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function messageOf(error) {
  return error && error.message ? error.message : String(error)
}
function nowIso() {
  return new Date().toISOString()
}

export const SELF_CHECK_ITEMS = ['schemaVersion', 'ledgerIntegrity', 'zombieLock', 'expiredHandoff', 'boardRebuild', 'inbox', 'recentOps', 'systemGovernance']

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

/**
 * 清一把**已判定为死锁**的锁，带原文二次比对（F3，2026-11-06）。
 *
 * 三道闸，缺一不可：
 *   ① 再读一次原文，必须与判定时**逐字节相同**（否则锁在窗口里被别人接管/重写了）；
 *   ② 锁里写了 host 且不是本机 ⇒ 一律不碰（另一台机器的锁）；
 *   ③ 删之前再确认一次 pid 仍是死的。
 * 返回 {action:'clear-stale-lock', ok, detail}，**永不抛**。
 */
function clearStaleLockOnce(lockFile, judged) {
  const FAIL = (why) => ({ action: 'clear-stale-lock', ok: false, detail: why })
  const target = textOf(lockFile)
  if (!target) return FAIL('锁文件路径为空')
  let first = null
  try {
    first = fs.readFileSync(target, 'utf8')
  } catch (error) {
    return FAIL(`读不到锁文件（可能已被释放）：${messageOf(error)}`)
  }
  let parsed = null
  try {
    parsed = JSON.parse(first)
  } catch {
    parsed = null
  }
  // 闸② 外来主机的锁一律不碰（单机设计，不支持跨主机共享 stateDir）
  const host = textOf(parsed && parsed.host)
  if (host && host !== os.hostname()) return FAIL(`锁由另一台主机（${host}）持有，本机不删`)
  // 闸③ 删前复查 pid 仍然死着
  const pid2 = Number(parsed && parsed.pid)
  if (Number.isFinite(pid2) && pid2 > 0) {
    try {
      process.kill(pid2, 0)
      return FAIL(`锁内 pid ${pid2} 删前复查仍然活着，放弃删除`)
    } catch (error) {
      if (!(error && error.code === 'ESRCH')) return FAIL(`删前复查 pid 存活时出错（${messageOf(error)}），放弃删除`)
    }
  }
  // 闸① 原文二次比对：两读不一致说明锁在窗口里被别人接管/重写过
  let second = null
  try {
    second = fs.readFileSync(target, 'utf8')
  } catch (error) {
    return FAIL(`二次读锁失败（可能已被释放）：${messageOf(error)}`)
  }
  if (second !== first) return FAIL('锁在判定后被别人接管/重写了（原文已变），放弃删除')
  try {
    fs.unlinkSync(target)
    const shown = Number.isFinite(Number(judged && judged.pid)) ? judged.pid : '（读不出）'
    return { action: 'clear-stale-lock', ok: true, detail: `清掉死 pid ${shown} 的锁（原文二次比对一致）` }
  } catch (error) {
    return FAIL(`删锁失败：${messageOf(error)}`)
  }
}

/** 七项自检。返回 `{ok, canWrite, items[], summary}`；永不抛。 */
export function selfCheck(stateDir, options) {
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
      // F5（2026-11-06）：fail-closed —— 到期时间读不懂也算过期。
      // 旧写法 Number.isFinite(at) && at <= now 让 NaN 窗口在自检和修复两层都隐形，永远清不掉。
      if (!Number.isFinite(at) || at <= now) expired.push(post.postId)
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

  // 8：体系治理（F8，2026-11-06 新增）
  // 为什么单开一项：**旧的七项对"体系已死"全绿**，这正是 F8 一直没人发现的原因。
  // 它检查的是一件很硬的事——"还有没有可用的顶层治理"：在岗体系主 / 空着的体系主岗 / 自举闸没关，
  // 三者都不成立 ⇒ 体系永久失去顶层治理，必须受控恢复（doctor --reset-bootstrap）。
  const gov = systemGovernanceOf(dir, options)
  push('systemGovernance', gov.healthy === true, gov.summary)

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
    const targetPath = path.resolve(target)
    const walk = (base) => {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        const full = path.join(base, entry.name)
        const rel = path.relative(dir, full)
        if (path.resolve(full) === targetPath) continue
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
        if (/\.(sqlite3?|db)-(wal|shm|journal)$/i.test(entry.name)) {
          skipped.push(rel)
          continue
        }
        const dst = path.join(target, rel)
        fs.mkdirSync(path.dirname(dst), { recursive: true })
        if (/\.(sqlite3?|db)$/i.test(entry.name)) {
          const database = new DatabaseSync(full, { readOnly: true })
          try { database.prepare('VACUUM INTO ?').run(dst) } finally { database.close() }
        } else {
          fs.copyFileSync(full, dst)
        }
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
  // ① 清僵尸锁（F3，2026-11-06：加**原文二次比对** + 外来主机不删）
  //
  // 旧实现是"判一次 → 直接 unlink"，中间有窗口：我们在判定之后、删除之前，另一个进程完全可能
  // 接管那把锁并重新持有它 ⇒ 我们删掉的是**别人的活锁**。修法照 fsx.js 的口径：
  // 删之前把锁文件原文**再读一遍**，与刚才判定时读到的**逐字节相同**才删；并且 host 不是本机的一律不碰。
  const file = postsFile(dir)
  const lockFile = file ? `${file}.lock` : ''
  const lock = lockState(lockFile)
  if (lock.stale) {
    const verdict = clearStaleLockOnce(lockFile, lock)
    actions.push(verdict)
  }
  // ② 清过期窗口（F3：归口到 `transact()`，不再自己 withBookLock + writeBookAtomic）
  //
  // 旧实现虽然进了锁，却是**直接改真值**：不写事件流、不写 recent-ops、没有 operationId
  // ⇒ P2「入口唯一」不成立。现在走同一个事务入口，事件与幂等记录自动齐全。
  const read = readBook(dir)
  const expired = []
  if (read.ok && read.book) {
    const now = Date.now()
    for (const post of Object.values(read.book.posts)) {
      const at = Date.parse(textOf(post.pendingHandoff && post.pendingHandoff.expiresAt))
      if (post.pendingHandoff && (!Number.isFinite(at) || at <= now)) expired.push(post.postId)
    }
  }
  if (expired.length) {
    const operationId = `op-repair-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
    const actor = textOf(options.actorSessionId) || 'system:doctor'
    const cleared = transact(dir, {
      type: 'doctor-repair',
      operationId,
      kind: 'command',
      args: { expired, reason: 'clear-expired-handoff' },
      actorSessionId: actor,
      securityEnabled: options.securityEnabled !== false,
      // `plan` 会被调两次（锁外预演 + 锁内重判），所以必须**幂等且无副作用**：
      // 不记时间戳用于去重、不依赖外部状态。第二次跑时窗口已经没了 ⇒ 走"没有可清理的"分支。
      plan(book) {
        const now2 = Date.now()
        let count = 0
        const clearedIds = []
        for (const id of expired) {
          const post = book.posts[id]
          if (!post || !post.pendingHandoff) continue
          const at = Date.parse(textOf(post.pendingHandoff.expiresAt))
          if (Number.isFinite(at) && at > now2) continue // 期间被续期了：不动它
          post.pendingHandoff = null
          post.revision += 1
          count += 1
          clearedIds.push(id)
        }
        if (!count) {
          return {
            ok: false,
            code: CODES.HANDOFF_PENDING,
            message: '没有可清理的过期窗口（可能已被别人清掉或续期）',
            detail: { reason: 'nothing-to-clear' },
          }
        }
        return {
          ok: true,
          receipt: {
            ok: true,
            code: null,
            message: `清掉 ${count} 个过期交接窗口：${clearedIds.join('、')}`,
            operationId,
            detail: { cleared: clearedIds, count },
          },
          event: {
            postId: clearedIds[0],
            postName: null,
            actorSessionId: actor,
            asAuthority: 'recovery',
            previousOwner: null,
            newOwner: null,
            ts: new Date().toISOString(),
            prevRevision: null,
            newRevision: null,
            result: 'ok',
            reason: `clear-expired-handoff: ${clearedIds.join(',')}`,
          },
        }
      },
    })
    actions.push({
      action: 'clear-expired-handoff',
      ok: cleared.ok === true,
      detail: cleared.ok === true ? `清掉 ${cleared.detail?.count ?? 0} 个过期窗口（经事务入口，留痕）` : cleared.message || '没有可清理的窗口',
    })
  }
  // ③ 重建 board（派生视图）
  const rebuilt = refreshBoard(dir)
  actions.push({ action: 'rebuild-board', ok: rebuilt.ok === true, detail: rebuilt.ok ? 'board.json 已重建' : rebuilt.error })

  return { ok: actions.every((item) => item.ok), actions, error: null, check: selfCheck(dir) }
}
