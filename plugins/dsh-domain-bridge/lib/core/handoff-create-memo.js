/**
 * handoff-create-memo.js — 「这条换任请求已经建过哪条会话」的**操作备忘**（不是账本、不是任职来源）。
 *
 * ── 为什么需要它（2026-11-16 架构复核 B4 失败项）──────────────────────────────
 * `/handoff <岗位> --to new` 的三步是"建会话 → 提交换任 → 投摘要"。宿主的建会话**不在账本事务里**，
 * 而归属提交（`handoffPost`）才带幂等键。于是同一 `commandId` 重试时：
 *   · 归属提交会被 recent-ops 回放（正确，不重复换人）；
 *   · 但**建会话已经先跑过一遍**，回放不了 ⇒ 又建一条，第二条成了没人认领的孤儿会话。
 * 复核还点到另一种形状：建会话返回后只比对负责人 id，而"同一会话离岗再上岗"id 不变 ⇒ 挡不住。
 *
 * 解法的分工（刻意这样切）：
 *   · **账本仍然是任职的唯一来源**。本文件的记录一个字段都不参与权限、版本或归属判定；
 *   · 它只回答一个问题："这个 `operationId` 上次建出来的会话是哪条？" —— 用来**复用**、**不重建**；
 *   · 记录坏了、丢了、写不进去 ⇒ 最坏结果只是多建或少复用一条会话（可被人在 `/status` 里看到），
 *     **绝不会**让归属判错。所以这里所有失败都只回 `{ok:false}`，由调用方决定怎么说。
 *
 * 落点：`<stateDir>/creates/<operationId 的安全文件名>.json`。放在状态目录里（不放手心目录、
 * 不写进包目录），与 `recent-ops.json` 同一层，升级/回退时随账本目录一起走。
 */

import fs from 'node:fs'
import path from 'node:path'

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

/** 把任意 operationId 变成安全文件名（只留 [a-z0-9._-]，其余换成 `_`，太长就截断 + 短哈希）。 */
function fileNameOf(operationId) {
  const raw = textOf(operationId).toLowerCase()
  const safe = raw.replace(/[^a-z0-9._-]/g, '_').slice(0, 96)
  let hash = 0
  for (let i = 0; i < raw.length; i += 1) hash = (hash * 31 + raw.charCodeAt(i)) >>> 0
  return `${safe || 'op'}-${hash.toString(16).padStart(8, '0')}.json`
}

/** 备忘文件路径（stateDir 解析不出来就回 null）。 */
export function createMemoFile(stateDir, operationId) {
  const dir = textOf(stateDir)
  const id = textOf(operationId)
  if (!dir || !id) return null
  return path.join(dir, 'creates', fileNameOf(id))
}

/**
 * 读这条请求的备忘。**只读、不建目录**；读不到/读不懂都回 `null`（备忘坏了不该拦住换任）。
 */
export function readCreateMemo(stateDir, operationId) {
  const file = createMemoFile(stateDir, operationId)
  if (!file) return null
  try {
    const json = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!json || typeof json !== 'object') return null
    if (textOf(json.operationId) !== textOf(operationId)) return null
    return { ...json, file }
  } catch {
    return null
  }
}

/**
 * 写/覆盖备忘。**永不抛**：写到一半失败只回 `{ok:false, error}`，调用方把它当"下次可能得多建一条"。
 *
 * `stage` 只有两个值，含义刻意很窄：
 *   · `created`   —— 会话已经建出来，归属**还没确认提交**（提交失败时留在这个档，重试会复用）；
 *   · `committed` —— 归属提交成功（重放时据此判断"不必再建、也不必再发摘要"）。
 */
export function writeCreateMemo(stateDir, memo) {
  const spec = memo && typeof memo === 'object' ? memo : {}
  const file = createMemoFile(stateDir, spec.operationId)
  if (!file) return { ok: false, error: 'no-state-dir-or-operation-id', file: null }
  const body = {
    schemaVersion: 1,
    operationId: textOf(spec.operationId),
    postId: textOf(spec.postId),
    sessionId: textOf(spec.sessionId),
    cwd: textOf(spec.cwd),
    stage: spec.stage === 'committed' ? 'committed' : 'created',
    commitArgs: spec.commitArgs && typeof spec.commitArgs === 'object' ? spec.commitArgs : null,
    ...(typeof spec.ownerRequest === 'string' ? { ownerRequest: spec.ownerRequest } : {}),
    ...(spec.promptAccepted === true ? { promptAccepted: true } : {}),
    ...(Array.isArray(spec.setupProblems) && spec.setupProblems.length ? { setupProblems: spec.setupProblems } : {}),
    createdAt: textOf(spec.createdAt) || new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    const tmp = `${file}.tmp-${process.pid}-${Date.now().toString(36)}`
    fs.writeFileSync(tmp, `${JSON.stringify(body, null, 2)}\n`, 'utf8')
    fs.renameSync(tmp, file)
    return { ok: true, error: null, file, memo: body }
  } catch (error) {
    try {
      for (const name of fs.readdirSync(path.dirname(file))) {
        if (name.startsWith(`${path.basename(file)}.tmp-`)) fs.unlinkSync(path.join(path.dirname(file), name))
      }
    } catch {
      /* 清理失败不掩盖原始错误 */
    }
    return { ok: false, error: error && error.message ? error.message : String(error), file }
  }
}
