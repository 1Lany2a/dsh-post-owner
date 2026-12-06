/**
 * dsh-post-owner — 迁移（T14）：**默认只做 dry-run**。
 *
 * 体系主的硬闸：T14 只出 dry-run 清单，**不许实跑**（SPEC §7 停止点 1：动真实 state 前必须人确认）。
 * 所以本模块只提供：
 *   · `planMigration()`        —— 读旧账（owners + registrations 两节），产出**确定性的**迁移计划；
 *   · `applyMigration()`       —— 默认**拒绝执行**；只有显式传 `confirm:'YES-MIGRATE'` 才真写，
 *                                 而这个 token 由人给，不是代码自己给的。
 *
 * 计划的确定性（复跑结果一致）：
 *   · 排序：层（system → project → domain）→ 键（字典序）；
 *   · postId：按项目分配 `<project>:p<n>`，n 从 1 开始，按上面的排序递增；
 *   · 已经迁移过（posts.json 已有同项目岗位）⇒ 该条标 `skipped:true`，不重复分配。
 *
 * ── F7 修复（2026-11-06）────────────────────────────────────────────────────────
 * 旧实现的 `applyMigration` 有一个**"一次误操作 = 全部岗位清零"**的洞：
 *
 *     const read = readBook(stateDir)
 *     const book = read.ok && read.book ? read.book : { 全新空账本 }   // ← 读不懂也当空账本
 *     ... writeBookAtomic(file, book)                                // ← 整本覆盖
 *
 * 账本坏掉（`LEDGER_CORRUPTED`）或版本过新（`SCHEMA_TOO_NEW`）时，它照样拿一份空账本往下走，
 * 然后把整本覆盖掉——历史全没。而同一份代码里的 `transact()` 对同一种情况是**坚决拒写**的，
 * 两处口径相反，这才是真正的问题。另有两处配套缺陷：无锁、无备份（备份被推给调用方，而 CLI 没调）。
 *
 * 现在的三条硬规矩：
 *   ① **fail-closed**：`readBook` 只要 `ok !== true` 就原样透传错误码并拒绝，**零写盘、零建目录**。
 *      只有"文件不存在"（`ok:true && book:null`）才允许用空账本起步——与 `transact()` 一致。
 *   ② **进锁**：读 → 改 → 写在 `withBookLock` 里一次性完成，锁内**重读一次**账本（TOCTOU 唯一防线）。
 *   ③ **自动备份**：真写盘之前必须先 `backupState()`；备份失败 ⇒ 拒绝写盘（备份是前置，不是尽力而为）。
 */

import fs from 'node:fs'
import path from 'node:path'
import {
  CODES,
  readLegacyBook,
  readBook,
  postsFile,
  withBookLock,
  writeBookAtomic,
  normalizePost,
} from './posts.js'
import { backupState } from './doctor.js'

/** 审计 traceId（项目规则 vibe-audit-logger-lite）：F7 的三条分支共用它。 */
const TRACE_ID = 'bridge-decouple-1106'

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
function messageOf(error) {
  return error && error.message ? error.message : String(error)
}

/**
 * 迁移时**显式终结**的旧键（体系主 2026-11-02 指定）：
 *   `dsh-domain-role:main` 是 2026-11-02 07:11 建错会话时写进去的**幽灵岗**（会话已暂停、项目名 T16 还要更名），
 *   不许以「在岗」身份迁进新账 —— 迁成墓碑并注明原因。
 */
export const MIGRATION_TERMINATIONS = Object.freeze({
  'dsh-domain-role:main': '建错会话产生的幽灵岗，2026-11-02 作废',
})

function terminationOf(legacyKey) {
  const key = String(legacyKey ?? '')
  if (Object.prototype.hasOwnProperty.call(MIGRATION_TERMINATIONS, key)) return MIGRATION_TERMINATIONS[key]
  return null
}
const LAYER_RANK = { system: 0, project: 1, domain: 2 }

/** 产出 dry-run 计划。**不写任何文件**。 */
export function planMigration(domainsFile, options = {}) {
  const legacy = readLegacyBook(domainsFile)
  if (!legacy.ok) return { ok: false, code: legacy.code, error: legacy.error, dryRun: true, plan: null }

  const stateDir = textOf(options.stateDir)
  const existing = stateDir ? readBook(stateDir) : { ok: true, book: null, exists: false }
  const existingPosts = existing.ok && existing.book ? existing.book.posts : {}
  const warnings = []

  const rows = [...legacy.posts].sort((a, b) => {
    const ra = LAYER_RANK[a.layer] ?? 9
    const rb = LAYER_RANK[b.layer] ?? 9
    if (ra !== rb) return ra - rb
    return String(a.legacyKey).localeCompare(String(b.legacyKey))
  })

  const seq = {}
  for (const post of Object.values(existingPosts)) {
    const m = /:p(\d+)$/.exec(textOf(post.postId))
    if (m && textOf(post.project)) seq[post.project] = Math.max(seq[post.project] || 0, Number(m[1]))
  }

  const planned = []
  const skipped = []
  for (const row of rows) {
    const project = textOf(row.project)
    if (!project) {
      warnings.push(`${row.legacyKey} 没有项目名 ⇒ 跳过（不猜）`)
      skipped.push({ legacyKey: row.legacyKey, reason: 'project-missing' })
      continue
    }
    // Older migrations marked the creator but did not store the original key.
    const isTerminate = Boolean(terminationOf(row.legacyKey))
    const already = Object.values(existingPosts).find((post) => {
      if (post.meta?.migrationSource) {
        return post.meta.migrationSource.key === row.legacyKey
      }
      if (textOf(post.project) !== project) return false
      if (textOf(post.name).toLowerCase() !== textOf(row.name).toLowerCase()) return false
      if (post.layer !== row.layer) return false
      if (post.createdBy === 'migration') return true
      if (isTerminate) return Boolean(textOf(post.terminatedAt))
      return textOf(post.ownerSessionId) === textOf(row.ownerSessionId)
    })
    if (already) {
      skipped.push({ legacyKey: row.legacyKey, reason: 'already-migrated', postId: already.postId })
      continue
    }
    seq[project] = (seq[project] || 0) + 1
    const terminateNote = terminationOf(row.legacyKey)
    planned.push({
      from: row.legacyKey,
      postId: `${project}:p${seq[project]}`,
      name: row.name,
      layer: row.layer,
      project,
      // 幽灵岗：不按在岗迁，直接记墓碑（体系主 2026-11-02 指定）
      action: terminateNote ? 'terminate' : 'migrate',
      ownerSessionId: terminateNote ? null : row.ownerSessionId,
      terminateNote: terminateNote || null,
      note: row.note || '',
      legacyBook: row.book,
    })
  }

  const counts = {
    legacyOwners: legacy.posts.filter((row) => row.book === 'owners').length,
    legacyRegistrations: legacy.posts.filter((row) => row.book === 'registrations').length,
    total: legacy.posts.length,
    planned: planned.length,
    skipped: skipped.length,
    staffed: planned.filter((row) => row.action === 'migrate' && row.ownerSessionId).length,
    vacant: planned.filter((row) => row.action === 'migrate' && !row.ownerSessionId).length,
    terminated: planned.filter((row) => row.action === 'terminate').length,
    byLayer: {
      system: planned.filter((row) => row.layer === 'system').length,
      project: planned.filter((row) => row.layer === 'project').length,
      domain: planned.filter((row) => row.layer === 'domain').length,
    },
  }

  return {
    ok: true,
    dryRun: true,
    plan: { posts: planned, skipped, counts, warnings, source: textOf(domainsFile) },
    counts,
    warnings,
    error: null,
  }
}

/**
 * 实跑（**默认拒绝**）。只有 `confirm === 'YES-MIGRATE'` 才写。
 *
 * 三条硬规矩（F7，2026-11-06）：
 *   ① **fail-closed**：账本读不懂 / 版本过新 ⇒ 原样透传错误码并拒绝，**零写盘、零建目录**。
 *      只有"账本文件不存在"才允许用空账本起步（与 `transact()` 口径一致）。
 *   ② **进锁 + 锁内重读**：读 → 改 → 写在 `withBookLock` 里一次完成，防 TOCTOU。
 *   ③ **自动备份**：真写盘之前必须 `backupState()` 成功；失败 ⇒ 拒绝写盘。
 */
export function applyMigration(domainsFile, options = {}) {
  if (options.confirm !== 'YES-MIGRATE') {
    return { ok: false, code: 'CONFIRM_REQUIRED', error: '迁移需要人显式确认（confirm:"YES-MIGRATE"）；本卡只做 dry-run', dryRun: true }
  }
  const stateDir = textOf(options.stateDir)
  if (!stateDir) return { ok: false, code: CODES.LEDGER_CORRUPTED, error: 'stateDir 未配置' }

  // ── ① fail-closed：与 `transact()` 同一口径。账本读不懂就到此为止，绝不拿空账本继续。
  const probe = readBook(stateDir)
  if (!probe.ok) {
    const why =
      probe.code === CODES.SCHEMA_TOO_NEW
        ? '账本版本比本插件新（SCHEMA_TOO_NEW），拒绝迁移：绝不猜、绝不覆盖'
        : '账本读不懂，拒绝迁移：绝不拿空账本继续（与 transact 同口径）'
    return {
      ok: false,
      code: probe.code || CODES.LEDGER_CORRUPTED,
      error: `${why} —— ${probe.error}`,
      dryRun: false,
      wrote: false,
      zeroWrite: true,
      file: probe.file || null,
      traceId: TRACE_ID,
    }
  }

  const planned = planMigration(domainsFile, { stateDir })
  if (!planned.ok) return planned
  const file = postsFile(stateDir)
  if (planned.plan.posts.length === 0) {
    return { ok: true, dryRun: false, applied: 0, skipped: planned.counts.skipped, counts: planned.counts, file,
      bytes: null, backup: { ok: true, skipped: true, target: null, count: 0 }, traceId: TRACE_ID }
  }

  // ── ③ 备份必须成功才写盘。放在锁外：`backupState` 只读文件系统、不加账本锁，
  //    而 `withBookLock` 不可重入 ⇒ 放锁内也不会死锁，但锁内做一次全量目录复制会白白拉长持锁时间。
  //    代价是"备份完到拿锁之间账本可能又变了"——不要紧：备份是**回滚点**，不是快照一致性保证，
  //    锁内会重新读一次并基于最新账本改，失败时回滚拿到的就是这份备份。
  const stateDirExists = fs.existsSync(stateDir)
  const backup = stateDirExists
    ? backupState(stateDir)
    : { ok: true, skipped: true, target: null, copied: [], count: 0, error: null }
  if (!backup.ok) {
    return {
      ok: false,
      code: CODES.LEDGER_CORRUPTED,
      error: `备份失败，拒绝写盘（备份是写盘的前置，不是尽力而为）：${backup.error || '未知原因'}`,
      dryRun: false,
      wrote: false,
      zeroWrite: true,
      backup,
      traceId: TRACE_ID,
    }
  }

  // ── ② 进锁 + 锁内重读重判。
  const locked = withBookLock(stateDir, () => {
    const current = readBook(stateDir)
    if (!current.ok) {
      return { ok: false, code: current.code, error: `锁内重读账本失败：${current.error}`, race: true }
    }
    // 锁内重算计划：旧账文件可能在锁外这一小段时间里被改过（确定性计划要求基于最新输入）。
    const fresh = planMigration(domainsFile, { stateDir })
    if (!fresh.ok) return { ok: false, code: fresh.code || CODES.LEDGER_CORRUPTED, error: fresh.error || '迁移计划不可用', race: true }
    if (fresh.plan.posts.length === 0) return { ok: true, applied: 0, skipped: fresh.counts.skipped, counts: fresh.counts }
    const book = current.book || { schemaVersion: 2, updatedAt: new Date().toISOString(), seq: {}, posts: {} }
    const at = new Date().toISOString()
    for (const row of fresh.plan.posts) {
      // 已经存在的岗位绝不被迁移覆盖（迁移只新增 / 只标墓碑，不改在岗事实）。
      if (book.posts[row.postId]) continue
      book.posts[row.postId] = normalizePost({
        postId: row.postId,
        name: row.name,
        layer: row.layer,
        project: row.project,
        ownerSessionId: row.ownerSessionId,
        since: row.ownerSessionId ? at : null,
        by: row.ownerSessionId ? 'migration' : null,
        note: row.note,
        createdAt: at,
        createdBy: 'migration',
        revision: 1,
        lastOperationId: null,
        pendingHandoff: null,
        meta: { migrationSource: { book: row.legacyBook, key: row.from } },
        history: [],
        terminatedAt: row.action === 'terminate' ? at : null,
        terminatedBy: row.action === 'terminate' ? 'migration' : null,
        terminateNote: row.terminateNote || null,
      })
      const m = /:p(\d+)$/.exec(row.postId)
      if (m) book.seq[row.project] = Math.max(book.seq[row.project] || 0, Number(m[1]))
    }
    book.seq = isPlainObject(book.seq) ? book.seq : {}
    book.updatedAt = at
    const written = writeBookAtomic(file, book)
    return {
      ok: true,
      applied: fresh.plan.posts.filter((row) => Boolean(book.posts[row.postId]) && book.posts[row.postId].createdBy === 'migration').length,
      skipped: fresh.plan.skipped.length,
      counts: fresh.counts,
      bytes: written.bytes,
    }
  })

  if (!locked.ok) {
    return {
      ok: false,
      code: CODES.LEDGER_CORRUPTED,
      error: `迁移写盘失败（${locked.reason}）：${locked.error}`,
      dryRun: false,
      wrote: false,
      zeroWrite: true,
      backup,
      traceId: TRACE_ID,
    }
  }
  const outcome = locked.value || {}
  if (outcome.ok !== true) {
    return {
      ok: false,
      code: outcome.code || CODES.LEDGER_CORRUPTED,
      error: outcome.error || '迁移被拒绝',
      dryRun: false,
      wrote: false,
      zeroWrite: true,
      race: outcome.race === true,
      backup,
      traceId: TRACE_ID,
    }
  }
  return {
    ok: true,
    dryRun: false,
    applied: outcome.applied,
    skipped: outcome.skipped,
    counts: outcome.counts,
    file,
    bytes: outcome.bytes ?? null,
    backup: backup.skipped === true
      ? { ok: true, skipped: true, target: null, count: 0 }
      : { ok: true, target: backup.target, count: backup.count ?? (backup.copied || []).length },
    traceId: TRACE_ID,
  }
}

/** 只读摘要：给 dry-run 报告用。 */
export function migrationSummary(planResult) {
  if (!planResult || planResult.ok !== true) return '迁移计划不可用'
  const c = planResult.counts
  return `旧账 ${c.total} 条（owners ${c.legacyOwners} + registrations ${c.legacyRegistrations}）→ 计划新建 ${c.planned} 条，跳过 ${c.skipped} 条；在岗 ${c.staffed} / 空岗 ${c.vacant} / 显式终结 ${c.terminated}；层 system ${c.byLayer.system} / project ${c.byLayer.project} / domain ${c.byLayer.domain}`
}

export { LAYER_RANK }
