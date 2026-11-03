/**
 * dsh-post-owner — 交接编排（T7，SPEC §5 T7）与交接撤回的编排（T8 见 primitives.withdrawHandoff）。
 *
 * 六步（每一步都往事件流追加一条，**同一个 operationId = flowId**，T10 用它一次看全流程）：
 *   1. `prepare`   备会话（复用现成的 or 建一个新的）——**注入**，本模块不碰宿主
 *   2. `card`      投交接卡（接任者第一轮只读那张纸）——注入
 *   3. `ack`       新会话回执——注入
 *   4. `confirm`   旧负责人确认——注入
 *   5. `swap`      原子换人（`handoffPost`，真写盘，唯一的业务提交）
 *   6. `broadcast` 广播（换人之后再通知，永不倒过来）——注入
 *
 * 为什么这些步骤是**注入**而不是硬编码：真机实现要碰 sessionController / agents / 投递队列，
 * 测试里要用假件验证"每一步失败都不许换人"。业务判定（权限、三态、revision）全在 `primitives.js`；
 * 本模块只负责顺序、失败中止、补偿清理与事件。
 *
 * 失败纪律：
 *   · 任何一步失败 ⇒ **不换人**，返回 `{ok:false, code, failedStep, steps}`；
 *   · 若失败发生在窗口已打开之后（只可能发生在 swap 前的最后一瞬）⇒ 补偿清掉**本流程的**窗口；
 *   · 广播失败**不回滚**换人（人已经换了，这是事实），只在回执里如实报 `broadcastOk:false`。
 */

import { appendEvent, authorityOf, coversPost, readBook, transact } from './posts.js'
import { CODES } from './posts.js'
import { beginHandoff, handoffPost } from './primitives.js'

export const HANDOFF_STEPS = ['prepare', 'card', 'ack', 'confirm', 'swap', 'broadcast']

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function nowIso() {
  return new Date().toISOString()
}
function newFlowId() {
  return `flow-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}
function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra }
}

/** 一条流程步骤事件（不进 recent-ops：它不是业务写，只是审计轨迹）。 */
function stepEvent(stateDir, flowId, step, actorSessionId, detail, result = 'ok') {
  return appendEvent(stateDir, {
    operationId: flowId,
    operationType: `handoff:${step}`,
    postId: detail && detail.postId,
    postName: detail && detail.postName,
    actorSessionId,
    asAuthority: detail && detail.asAuthority,
    previousOwner: detail && detail.previousOwner,
    newOwner: detail && detail.newOwner,
    ts: nowIso(),
    result,
    kind: 'work',
  })
}

/** 补偿：只清**本流程**打开的窗口（flowId 对不上就不动）。不是用户可见的原语。 */
function clearWindowOfFlow(stateDir, postId, flowId) {
  return transact(stateDir, {
    type: 'handoff-abort',
    operationId: `op-abort-${flowId}`,
    securityEnabled: false,
    args: { postId, flowId },
    plan(book) {
      const post = book.posts && book.posts[postId]
      if (!post || !post.pendingHandoff) return { ok: false, code: CODES.HANDOFF_PENDING, message: '没有可清理的窗口' }
      if (textOf(post.pendingHandoff.flowId) !== flowId) {
        return { ok: false, code: CODES.HANDOFF_PENDING, message: '窗口不是本流程开的，拒绝清理' }
      }
      post.pendingHandoff = null
      post.revision += 1
      return {
        ok: true,
        receipt: { ok: true, code: null, message: 'aborted window cleared', operationId: `op-abort-${flowId}`, postId, revision: post.revision },
        event: null,
      }
    },
  })
}

/**
 * 跑一次完整交接。
 *
 * @param deps  {stateDir, prepare?, deliverCard?, awaitAck?, confirmOld?, broadcast?}
 * @param args  {postId|name, project?, actorSessionId, toSessionId?, operationId?, reason?, ttlMs?, cwd?}
 */
export async function runHandoffFlow(deps, args = {}) {
  const stateDir = deps && deps.stateDir
  const actor = textOf(args.actorSessionId)
  const flowId = textOf(args.operationId) || newFlowId()
  const steps = []
  const record = (step, info) => {
    steps.push({ step, at: nowIso(), ...info })
  }

  if (!stateDir) return fail(CODES.LEDGER_CORRUPTED, 'stateDir 未配置，无法跑交接', { flowId, steps })
  if (!actor) return fail(CODES.AUTHORITY_DENIED, '没有宿主身份，拒绝交接', { flowId, steps })

  // ── 前置：读账本，确认岗位可交接、调用者有资格（判定与原语同一口径）
  const read = readBook(stateDir)
  if (!read.ok) return fail(read.code, `账本读不懂：${read.error}`, { flowId, steps })
  const book = read.book
  const post = book && book.posts ? book.posts[textOf(args.postId)] : null
  if (!post) return fail(CODES.POST_NOT_FOUND, `账本里没有岗位 ${textOf(args.postId)}`, { flowId, steps })
  if (textOf(post.terminatedAt)) return fail(CODES.POST_TERMINATED, `岗位 ${post.postId} 已终结`, { flowId, steps })
  const currentOwner = textOf(post.ownerSessionId)
  if (!currentOwner) return fail(CODES.POST_VACANT, `岗位 ${post.postId} 是空岗，没有可交接的人`, { flowId, steps, detail: { reason: 'post-vacant' } })
  const authority = authorityOf(book, actor)
  if (actor !== currentOwner && !coversPost(authority, post)) {
    return fail(CODES.AUTHORITY_DENIED, `不是 ${post.postId} 的负责人，也没有覆盖它的权限`, { flowId, steps, detail: { reason: 'authority' } })
  }

  const context = { stateDir, flowId, postId: post.postId, post, project: post.project, previousOwner: currentOwner, actorSessionId: actor, authority }
  const eventDetail = (extra = {}) => ({ postId: post.postId, postName: post.name, asAuthority: authority ? authority.layer : null, previousOwner: currentOwner, ...extra })

  // ── 1. 备会话
  let toSessionId = textOf(args.toSessionId)
  if (!toSessionId) {
    if (typeof deps.prepare !== 'function') return fail('AUTHORITY_DENIED', '没有 toSessionId，也没有注入 prepare（无法建接任会话）', { flowId, steps })
  }
  const prepared = toSessionId
    ? { ok: true, sessionId: toSessionId, reused: true }
    : await deps.prepare({ ...context, cwd: textOf(args.cwd) })
  if (!prepared || prepared.ok !== true || !textOf(prepared.sessionId)) {
    const code = (prepared && prepared.code) || 'HANDOFF_PREPARE_FAILED'
    stepEvent(stateDir, flowId, 'prepare', actor, eventDetail(), 'failed')
    record('prepare', { ok: false, code })
    return fail(code, (prepared && prepared.message) || '备会话失败', { flowId, steps })
  }
  toSessionId = textOf(prepared.sessionId)
  if (toSessionId === currentOwner) return fail(CODES.SESSION_ALREADY_ASSIGNED, '目标会话就是现任负责人，无需交接', { flowId, steps })
  stepEvent(stateDir, flowId, 'prepare', actor, eventDetail({ newOwner: toSessionId }))
  record('prepare', { ok: true, sessionId: toSessionId, reused: prepared.reused === true })

  // ── 2. 投卡
  const card = typeof deps.deliverCard === 'function'
    ? await deps.deliverCard({ ...context, toSessionId })
    : { ok: true, skipped: true }
  if (!card || card.ok !== true) {
    stepEvent(stateDir, flowId, 'card', actor, eventDetail({ newOwner: toSessionId }), 'failed')
    record('card', { ok: false })
    return fail('HANDOFF_PENDING', (card && card.message) || '投交接卡失败', { flowId, steps })
  }
  stepEvent(stateDir, flowId, 'card', actor, eventDetail({ newOwner: toSessionId }))
  record('card', { ok: true, cardPath: card.cardPath ?? null })

  // ── 3. 新会话回执
  const ack = typeof deps.awaitAck === 'function' ? await deps.awaitAck({ ...context, toSessionId }) : { ok: true, skipped: true }
  if (!ack || ack.ok !== true) {
    stepEvent(stateDir, flowId, 'ack', actor, eventDetail({ newOwner: toSessionId }), 'failed')
    record('ack', { ok: false })
    return fail('HANDOFF_PENDING', (ack && ack.message) || '接任会话没有回执', { flowId, steps, detail: { waiting: true } })
  }
  stepEvent(stateDir, flowId, 'ack', actor, eventDetail({ newOwner: toSessionId }))
  record('ack', { ok: true })

  // ── 4. 旧负责人确认
  const confirm = typeof deps.confirmOld === 'function' ? await deps.confirmOld({ ...context, toSessionId }) : { ok: true, skipped: true }
  if (!confirm || confirm.ok !== true) {
    stepEvent(stateDir, flowId, 'confirm', actor, eventDetail({ newOwner: toSessionId }), 'failed')
    record('confirm', { ok: false })
    return fail('HANDOFF_PENDING', (confirm && confirm.message) || '旧负责人没有确认', { flowId, steps, detail: { waiting: true } })
  }
  stepEvent(stateDir, flowId, 'confirm', actor, eventDetail({ newOwner: toSessionId }))
  record('confirm', { ok: true })

  // ── 5. 原子换人：先开窗口（把"新会话已回执 + 旧确认"钉成事实），再在同一把锁里换人
  const ttlMs = Number.isFinite(Number(args.ttlMs)) && Number(args.ttlMs) > 0 ? Number(args.ttlMs) : 10 * 60 * 1000
  const opened = beginHandoff(stateDir, {
    postId: post.postId,
    toSessionId,
    actorSessionId: actor,
    ttlMs,
    flowId,
    operationId: `${flowId}#window`,
    kind: 'work',
  })
  if (!opened.ok) {
    stepEvent(stateDir, flowId, 'swap', actor, eventDetail({ newOwner: toSessionId }), 'failed')
    record('swap', { ok: false, code: opened.code })
    return fail(opened.code, opened.message, { flowId, steps })
  }
  const swapped = handoffPost(stateDir, {
    postId: post.postId,
    toSessionId,
    actorSessionId: actor,
    reason: textOf(args.reason) || 'handoff',
    operationId: `${flowId}#swap`,
    correlationId: flowId,
    kind: 'work',
  })
  if (!swapped.ok) {
    clearWindowOfFlow(stateDir, post.postId, flowId)
    stepEvent(stateDir, flowId, 'swap', actor, eventDetail({ newOwner: toSessionId }), 'failed')
    record('swap', { ok: false, code: swapped.code })
    return fail(swapped.code, swapped.message, { flowId, steps })
  }
  record('swap', { ok: true, previousOwner: currentOwner, newOwner: toSessionId })

  // ── 6. 广播（换人之后；失败不回滚）
  const broadcast = typeof deps.broadcast === 'function'
    ? await deps.broadcast({ ...context, toSessionId, previousOwner: currentOwner })
    : { ok: true, skipped: true }
  const broadcastOk = Boolean(broadcast && broadcast.ok === true)
  stepEvent(stateDir, flowId, 'broadcast', actor, eventDetail({ newOwner: toSessionId }), broadcastOk ? 'ok' : 'failed')
  record('broadcast', { ok: broadcastOk, delivered: (broadcast && broadcast.delivered) ?? null })

  return {
    ok: true,
    code: null,
    message: `交接完成：${post.postId}（${post.name}）${currentOwner} → ${toSessionId}${broadcastOk ? '' : '（广播未送达，已如实记录）'}`,
    operationId: flowId,
    postId: post.postId,
    revision: swapped.revision,
    steps,
    broadcastOk,
    detail: { previousOwner: currentOwner, newOwner: toSessionId, postName: post.name, project: post.project, flowId },
  }
}
