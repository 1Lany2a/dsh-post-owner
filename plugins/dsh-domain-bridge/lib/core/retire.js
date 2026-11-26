/**
 * dsh-domain-bridge — 退役**历史投影**（2026-11-15 首批起不再是一道门禁）。
 *
 * 1.0 首批之前，这个模块还负责"两道闸"：`commandRetireGate()` / `toolRetireGate()`，
 * 用来拦"已退役会话"的命令与工具。B2 §最小迁移顺序第 3 条要求在同一切换里**停用旧退役授权门禁**，
 * 理由是每个写入口现在都由 `authority.js` 的 `canManage()` 按**当前任职**判权：
 *   · 旧标记继续生效 ⇒ 曾退役的会话经 `/claim` 或代认领重新上岗后，账本显示在岗、入口却仍按退役拒人；
 *   · 两道闸也从来不是安全边界（只覆盖插件介导路径，拦不住宿主自己 resume 或别的插件直接调服务）。
 *
 * 现在这里只剩**读**：把会话状态记录里的退役字段投影出来，供 `/state` 的历史展示使用。
 *   · 它**不参与任何判定**——谁能不能做什么，只看账本里的任职（`authorityOf` → `canManage`）；
 *   · 它**只读**，不写任何文件（写入仍走 `session-records.js` 的 `writeDomainStateAtomic()`）。
 *
 * 依赖刻意压到最低：只依赖 shared.js 的路径函数（不 import session-records.js，避免成环）。
 */

import fs from 'node:fs'
import { stateFileFor, SCOPE_SESSION } from './shared.js'

/**
 * 读一条 session 状态记录（**只读、永不抛**）。
 *
 * 刻意不复用 `loadDomainState()`：那一个在 session-records.js 里，而它 → fsx.js → tools.js → 本模块，
 * 互相 import 会成环。这里只需要 6 个退役字段，代价是多读一次 JSON —— 换来的是没有环。
 * 字段形状与 `normalizeDomainState()` 保持同名（那边是写入口径）。
 */
export function readSessionRecord(stateDir, sessionId) {
  const out = { ok: false, file: null, existed: false, record: null, error: null }
  const key = String(sessionId ?? '').trim()
  if (!key) return { ...out, error: 'empty-session-id' }
  let file
  try {
    file = stateFileFor(stateDir, key, SCOPE_SESSION)
  } catch (error) {
    return { ...out, error: error?.message || String(error) }
  }
  out.file = file
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return out
    return { ...out, error: error?.message || String(error) }
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...out, existed: true, error: 'not-an-object' }
    }
    out.ok = true
    out.existed = true
    out.record = {
      retiredAt: typeof parsed.retiredAt === 'string' && parsed.retiredAt ? parsed.retiredAt : null,
      retiredBy: typeof parsed.retiredBy === 'string' && parsed.retiredBy ? parsed.retiredBy : null,
      retireNote: typeof parsed.retireNote === 'string' ? parsed.retireNote : null,
      retiredClearedAt: typeof parsed.retiredClearedAt === 'string' && parsed.retiredClearedAt ? parsed.retiredClearedAt : null,
      retiredClearedBy: typeof parsed.retiredClearedBy === 'string' && parsed.retiredClearedBy ? parsed.retiredClearedBy : null,
      retiredClearedNote: typeof parsed.retiredClearedNote === 'string' ? parsed.retiredClearedNote : null,
    }
    return out
  } catch (error) {
    return { ...out, existed: true, error: error?.message || String(error) }
  }
}

/**
 * 历史投影：这条会话**曾经**是退役状态吗（`retiredAt` 有值且没被解除）。
 *
 * ⚠️ 这不是权限判据。2026-11-15 起没有任何入口按它拒人（旧闸已删）；保留它是因为
 * `/state` 与历史台账仍要显示"这段记录存在过"，而且旧状态文件里这些字段不会凭空消失。
 * 读不到 / 读不懂 ⇒ `false`（展示用途，缺数据就当没有）。
 */
export function isRetired(stateDir, sessionId) {
  return retiredStateOf(readSessionRecord(stateDir, sessionId)).retired
}

/** `retiredAt` / `retiredClearedAt` → 退役历史事实（readSessionRecord 的纯函数投影）。 */
export function retiredStateOf(read) {
  const record = read && read.record ? read.record : null
  const retiredAt = record?.retiredAt ?? null
  const clearedAt = record?.retiredClearedAt ?? null
  return {
    retired: Boolean(retiredAt) && !clearedAt,
    retiredAt,
    retiredBy: record?.retiredBy ?? null,
    retireNote: record?.retireNote ?? null,
    retiredClearedAt: clearedAt,
    retiredClearedBy: record?.retiredClearedBy ?? null,
    retiredClearedNote: record?.retiredClearedNote ?? null,
  }
}
