/**
 * dsh-post-owner — 迁移（T14）：**只做 dry-run**。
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
 */

import fs from 'node:fs'
import path from 'node:path'
import { readLegacyBook, readBook, postsFile, writeBookAtomic, normalizePost } from './posts.js'

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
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
    // 已迁移过：同项目 + 同名 + 同处置形态已存在 ⇒ skipped（幂等）。
    // 幽灵岗没有"在岗负责人"可比，改用"同项目同名的墓碑已存在"来判。
    const isTerminate = Boolean(terminationOf(row.legacyKey))
    const already = Object.values(existingPosts).find((post) => {
      if (textOf(post.project) !== project) return false
      if (textOf(post.name).toLowerCase() !== textOf(row.name).toLowerCase()) return false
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
 * 实跑（**默认拒绝**）。只有 `confirm === 'YES-MIGRATE'` 才写；写入前会再算一次计划并落盘备份由调用方负责。
 * 本任务（T14）**不调用它**——只出 dry-run。
 */
export function applyMigration(domainsFile, options = {}) {
  if (options.confirm !== 'YES-MIGRATE') {
    return { ok: false, code: 'CONFIRM_REQUIRED', error: '迁移需要人显式确认（confirm:"YES-MIGRATE"）；本卡只做 dry-run', dryRun: true }
  }
  const stateDir = textOf(options.stateDir)
  if (!stateDir) return { ok: false, code: 'LEDGER_CORRUPTED', error: 'stateDir 未配置' }
  const planned = planMigration(domainsFile, { stateDir })
  if (!planned.ok) return planned
  const file = postsFile(stateDir)
  const read = readBook(stateDir)
  const book = read.ok && read.book ? read.book : { schemaVersion: 2, updatedAt: new Date().toISOString(), seq: {}, posts: {} }
  for (const row of planned.plan.posts) {
    book.posts[row.postId] = normalizePost({
      postId: row.postId,
      name: row.name,
      layer: row.layer,
      project: row.project,
      ownerSessionId: row.ownerSessionId,
      since: row.ownerSessionId ? new Date().toISOString() : null,
      by: row.ownerSessionId ? 'migration' : null,
      note: row.note,
      createdAt: new Date().toISOString(),
      createdBy: 'migration',
      revision: 1,
      lastOperationId: null,
      pendingHandoff: null,
      meta: {},
      history: [],
      terminatedAt: row.action === 'terminate' ? new Date().toISOString() : null,
      terminatedBy: row.action === 'terminate' ? 'migration' : null,
      terminateNote: row.terminateNote || null,
    })
    const m = /:p(\d+)$/.exec(row.postId)
    if (m) book.seq[row.project] = Math.max(book.seq[row.project] || 0, Number(m[1]))
  }
  book.updatedAt = new Date().toISOString()
  writeBookAtomic(file, book)
  return {
    ok: true,
    dryRun: false,
    applied: planned.plan.posts.length,
    skipped: planned.plan.skipped.length,
    counts: planned.counts,
    file,
  }
}

/** 只读摘要：给 dry-run 报告用。 */
export function migrationSummary(planResult) {
  if (!planResult || planResult.ok !== true) return '迁移计划不可用'
  const c = planResult.counts
  return `旧账 ${c.total} 条（owners ${c.legacyOwners} + registrations ${c.legacyRegistrations}）→ 计划新建 ${c.planned} 条，跳过 ${c.skipped} 条；在岗 ${c.staffed} / 空岗 ${c.vacant} / 显式终结 ${c.terminated}；层 system ${c.byLayer.system} / project ${c.byLayer.project} / domain ${c.byLayer.domain}`
}

export { LAYER_RANK }
