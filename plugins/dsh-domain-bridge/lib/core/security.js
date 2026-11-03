/**
 * dsh-post-owner — 安全日志（SPEC §3.3 / T6）。
 *
 * 只在三类时机写 `state/security.jsonl`（一行一条 JSON，只追加）：
 *   1. `deny`      被拒绝的操作（越权 / 跨项目 / 伪造身份 / 前置条件不成立）；
 *   2. `privilege` 特权动作（开岗 / 终结 / 代认领 / 代退役 / 代交接）；
 *   3. `integrity` 完整性告警（账本损坏、版本不匹配）。
 *
 * 与「拒绝路径零业务写盘」的调和（SPEC §3.3 写死的四条）：
 *   · 拒绝**不写账本、不写事件流**（业务真值零变化）；
 *   · 安全日志**只在 state 目录已存在时写**——目录不存在就什么都不写（连目录都不建）；
 *   · 可以在配置里整个关掉（`securityLog:false` ⇒ `securityEnabled:false`）。
 *
 * 纪律：**永不抛**。安全日志是证据，不是主流程；写不进去（盘满/无权限）只回 `{ok:false}`，
 * 绝不让一次成功的原语因此变成失败，也绝不让一次拒绝变成异常。
 */

import fs from 'node:fs'
import path from 'node:path'

export const SECURITY_FILE_NAME = 'security.jsonl'
export const SECURITY_KINDS = ['deny', 'privilege', 'integrity']

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function messageOf(error) {
  return error && error.message ? error.message : String(error)
}

/** `<stateDir>/security.jsonl`；没有 stateDir ⇒ null（不猜路径）。 */
export function securityFile(stateDir) {
  const root = textOf(stateDir)
  return root ? path.join(root, SECURITY_FILE_NAME) : null
}

/**
 * 追加一条安全事件。**永不抛**。
 *
 * @param stateDir 账本目录（**必须已存在**；不存在就跳过，绝不 mkdir）
 * @param event    `{kind, actorSessionId, asAuthority, targetPostId, action, code, reason}`
 * @param options  `{enabled?:boolean}`（false ⇒ 整个关掉）
 */
export function recordSecurity(stateDir, event, options = {}) {
  const enabled = !(options && options.enabled === false)
  if (!enabled) return { ok: true, skipped: true, reason: 'disabled', file: null }
  const file = securityFile(stateDir)
  if (!file) return { ok: false, skipped: true, reason: 'no-state-dir', error: 'stateDir 未配置', file: null }
  // 与拒绝零写盘调和：目录不存在 ⇒ 什么都不写（连目录都不建）。
  try {
    if (!fs.existsSync(textOf(stateDir))) {
      return { ok: true, skipped: true, reason: 'state-dir-absent', file }
    }
  } catch (error) {
    return { ok: false, skipped: true, reason: 'stat-failed', error: messageOf(error), file }
  }

  const src = event && typeof event === 'object' ? event : {}
  const row = {
    ts: textOf(src.ts) || new Date().toISOString(),
    kind: SECURITY_KINDS.includes(src.kind) ? src.kind : 'deny',
    actorSessionId: textOf(src.actorSessionId) || null,
    asAuthority: src.asAuthority === undefined ? null : src.asAuthority,
    targetPostId: textOf(src.targetPostId) || null,
    action: textOf(src.action) || 'unknown',
    code: textOf(src.code) || null,
    reason: textOf(src.reason) || null,
  }
  try {
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8')
    return { ok: true, skipped: false, file, row }
  } catch (error) {
    return { ok: false, skipped: false, error: messageOf(error), file }
  }
}

/** 读安全日志（诊断 / 测试用）。坏行跳过，绝不抛。 */
export function readSecurity(stateDir, options = {}) {
  const file = securityFile(stateDir)
  if (!file) return { ok: false, entries: [], error: 'stateDir 未配置' }
  const limit = Number.isFinite(Number(options.limit)) && Number(options.limit) > 0 ? Number(options.limit) : 0
  try {
    const text = fs.readFileSync(file, 'utf8')
    const entries = []
    for (const line of text.split(/\r?\n/)) {
      const clean = line.trim()
      if (!clean) continue
      try {
        const row = JSON.parse(clean)
        if (row && typeof row === 'object') entries.push(row)
      } catch {
        /* 坏行跳过：日志不是真值，不能因为它读不动就整体失败 */
      }
    }
    return { ok: true, entries: limit ? entries.slice(-limit) : entries, error: null }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, entries: [], error: null }
    return { ok: false, entries: [], error: messageOf(error) }
  }
}
