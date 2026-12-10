/**
 * DSH 通信适配器 · 投递执行器（claim → start → 宿主投递 → finish → 可见性核对）
 *
 * 一条投递作业的生命周期（契约 §8）：
 *
 *   claim ──► claimed ──(start)──► submitting ──(宿主调用成功)──► delivered ──► visible
 *     │          │                     │                                            │
 *     │          │                     ├─(宿主明确拒绝)──► failed
 *     │          │                     └─(抛错/未知结果)──► uncertain（保留证据，留给对账）
 *     │          └─(重启: 还没 start)──► finish(queued)，主动放出
 *     └─(重启: 已 start)──► 只查会话日志找证据，找到=visible，找不到=uncertain（绝不盲目重投）
 *
 * 策略与宿主档（首轮）：
 *   queue  → DSH 在线会话跟进或静默注入；离线回队。Codex 桌面使用原生跟进。
 *   wake   → followup（显式唤醒；只有这一档允许拉起离线会话，且必须拿到接线）
 *   inject → inject（不唤醒）
 *   steer  → steer（仅目标正在跑且 intent=correct；否则回队，不静默降级成别的档）
 *   auto   → 先用宿主观察判档，并把 runningEvidence 写进证据
 *
 * 纪律：
 *   · `delivered` 只代表宿主调用成功；`visible` 必须有会话日志证据；`acknowledged` 只能由接收方 ack。
 *   · 任何“可能已经交给宿主”的失败，都不得自动重投；交给本地日志 + 重启对账。
 */

import { randomUUID } from 'node:crypto'

import { PLUGIN } from '../../../core/shared.js'
import { autoModeFor, buildHostMessage, buildHostNotification, buildHostRequest, findHostDeliveryEvidence, hostMessageIdFor, hostNotificationIdFor, hostRequestIdFor, notificationOf, requestOf, POLICY_TO_MODE } from './format.js'

const LEASE_GUARD_MS = 5_000
const DEFAULT_POLICIES = ['queue', 'wake', 'inject', 'steer', 'auto']
const CODEX_POLICIES = ['queue', 'wake']
const CODEX_KINDS = ['message', 'event']
/** 同一条会话的轮询失败最多每 30 s 报一次，避免服务未启动时刷屏。 */
const WARN_EVERY_MS = 30_000

/**
 * 宿主**明确拒绝**的失败原因：只有这些才允许记 `failed`。
 * 其余（抛错、未知 reason、结果形状残缺）都说明“可能已经交给宿主”，必须记 `uncertain`
 * 留给对账，不能消除投递证据（p1 复核口径）。
 */
const EXPLICIT_HOST_REJECTIONS = new Set([
  'unreachable',
  'no-agent',
  'agent-missing',
  'inject-unsupported',
  'steer-unsupported',
  'followup-unsupported',
  'archived-session',
  'session-archived',
])

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

function messageOf(error) {
  return error && error.message ? String(error.message) : String(error)
}

/** 作业形状宽容化：核心字段名调整时只改这一处。 */
export function normalizeJob(raw) {
  const job = raw && typeof raw === 'object' ? raw : {}
  const delivery = job.delivery && typeof job.delivery === 'object' ? job.delivery : {}
  const target = job.target && typeof job.target === 'object' ? job.target : {}
  const sender = job.sender && typeof job.sender === 'object' ? job.sender : job.message?.sender || {}
  const message = job.message && typeof job.message === 'object' ? job.message : {}
  const policy = textOf(delivery.policy || job.policy).toLowerCase() || 'queue'
  return {
    deliveryId: textOf(job.deliveryId || job.jobId || job.id),
    jobId: textOf(job.jobId || job.deliveryId || job.id),
    kind: textOf(job.kind || delivery.kind || 'message').toLowerCase(),
    state: textOf(job.state || delivery.state).toLowerCase(),
    notification: notificationOf(job),
    request: requestOf(job),
    lease: textOf(job.lease || job.claimToken || ''),
    attemptId: textOf(job.attemptId || job.attempt || ''),
    messageId: textOf(job.messageId || message.messageId || ''),
    policy,
    requestedPolicy: textOf(delivery.requestedPolicy || job.requestedPolicy).toLowerCase() || policy,
    text: textOf(job.text ?? message.text ?? message.body ?? ''),
    intent: textOf(job.intent || message.intent).toLowerCase() || 'task',
    senderSessionId: textOf(sender.sessionId || sender.id || message.senderSessionId),
    senderPostId: textOf(sender.postId || sender.post || ''),
    replyTo: textOf(job.replyTo || message.replyTo || ''),
    targetSessionId: textOf(job.targetSessionId || target.sessionId || (target.type === 'session' ? target.id : '') || job.session || ''),
    targetPostId: textOf(target.postId || (target.type === 'post' ? target.id : '') || ''),
    postId: textOf(job.context?.postId || job.postId || ''),
    tenure: textOf(job.context?.tenure || job.tenure || ''),
    raw: job,
  }
}

export function createDeliveryRunner({
  transport,
  host,
  journal,
  worker = 'dsh',
  instance,
  generation,
  now = Date.now,
  warn = () => {},
  ensureRegistered = async () => {},
  ensureOwnership = async () => {},
  managedInstance = false,
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  probeAfterDelivery = true,
}) {
  const pendingVisibility = new Map()

  function serviceActor() {
    return {
      principal: { type: 'service', id: `dsh-adapter:${instance}` },
      host: { id: 'dsh', instance },
      authentication: { method: 'host-attested' },
      generation,
      requestId: `req-${randomUUID()}`,
    }
  }

  function base(delivery) {
    return {
      actor: serviceActor(),
      worker,
      instance,
      generation,
      deliveryId: delivery.deliveryId,
      lease: delivery.lease || undefined,
    }
  }

  async function finish(delivery, state, evidence, extra = {}) {
    try {
      const result = await transport.post('delivery.finish', {
        ...base(delivery),
        state,
        evidence: evidence || null,
        ...extra,
      })
      return { ok: true, result }
    } catch (error) {
      warn(`投递 ${delivery.deliveryId || '?'} finish(${state}) 失败：${messageOf(error)}`)
      return { ok: false, error }
    }
  }

  async function report(delivery, state, evidence) {
    try {
      const result = await transport.post('delivery.report', {
        actor: serviceActor(),
        worker,
        instance,
        generation,
        deliveryId: delivery.deliveryId,
        attemptId: delivery.attemptId || undefined,
        sessionId: delivery.targetSessionId || undefined,
        messageId: delivery.messageId || undefined,
        state,
        evidence: evidence || null,
      })
      return { ok: true, result }
    } catch (error) {
      warn(`投递 ${delivery.deliveryId || '?'} report(${state}) 失败：${messageOf(error)}`)
      return { ok: false, error }
    }
  }

  /** 只读核对：会话日志里有没有同一条消息。读不到就回 unavailable，不猜。 */
  async function probeVisible(delivery, hostMessageId) {
    try {
      const events = await host.readEvents(delivery.targetSessionId)
      if (!Array.isArray(events)) return { visible: false, available: false, reason: 'events-unavailable' }
      const hit = findHostDeliveryEvidence(events, hostMessageId)
      if (hit) return { visible: true, available: true, matchedBy: hit.matchedBy, seq: hit.seq, at: hit.at }
      return { visible: false, available: true, scanned: events.length }
    } catch (error) {
      return { visible: false, available: false, reason: messageOf(error) }
    }
  }

  function observeSessionEvent(sessionId, event) {
    if (event?.type !== 'user/message' || event.data?.source?.kind !== PLUGIN || !event.data.id) return
    const row = journal.attemptsByState(['submitting', 'delivered', 'uncertain']).find((attempt) =>
      (managedInstance || attempt.generation === generation) && attempt.sessionId === sessionId && attempt.hostMessageId === event.data.id,
    )
    if (!row?.attemptId) return
    pendingVisibility.set(row.deliveryId, {
      attemptId: row.attemptId,
      evidence: {
        kind: 'session-log', matchedBy: 'host-message-id',
        seq: event.seq ?? null, at: event.time ?? null, hostMessageId: row.hostMessageId,
      },
    })
  }

  async function sendVisibilityReceipt(delivery, evidence) {
    const result = await report(delivery, 'visible', evidence)
    if (result.ok && journal.attempt(delivery.deliveryId)?.attemptId === delivery.attemptId) {
      journal.updateAttempt(delivery.deliveryId, { state: 'visible', matchedBy: evidence.matchedBy, seq: evidence.seq })
    }
    return result
  }

  async function flushVisibilityReceipts(limit) {
    for (const [deliveryId, receipt] of [...pendingVisibility].slice(0, limit)) {
      const row = journal.attempt(deliveryId)
      pendingVisibility.delete(deliveryId)
      if (!row || row.attemptId !== receipt.attemptId) continue
      if (row.generation !== generation) {
        if (managedInstance && ['submitting', 'delivered', 'uncertain'].includes(row.state)) {
          try {
            const [result] = await reconcileAttempts([{ row, action: 'visible', evidence: receipt.evidence }])
            if (result?.ok) journal.updateAttempt(deliveryId, { state: 'visible', reason: 'restart-visible' })
          } catch (error) {
            if (!error.status || error.status === 408 || error.status === 429 || error.status >= 500) {
              pendingVisibility.set(deliveryId, receipt)
            }
          }
        }
        continue
      }
      if (row.state === 'submitting') {
        pendingVisibility.set(deliveryId, receipt)
        continue
      }
      if (!['delivered', 'uncertain'].includes(row.state)) continue
      const result = await sendVisibilityReceipt({
        deliveryId, attemptId: row.attemptId, targetSessionId: row.sessionId, messageId: row.messageId,
      }, receipt.evidence)
      const status = result.error?.status
      if (!result.ok && (!status || status === 408 || status === 429 || status >= 500)) {
        pendingVisibility.set(deliveryId, receipt)
      }
    }
  }

  async function reconcileAttempts(entries) {
    const result = await transport.post('delivery.reconcile', {
      actor: serviceActor(), worker, instance, generation,
      deliveries: entries.map(({ row, action, evidence }) => ({
        deliveryId: row.deliveryId, attemptId: row.attemptId, sessionId: row.sessionId, action,
        evidence: evidence || null,
      })),
    })
    return Array.isArray(result?.results) ? result.results : []
  }

  async function claimFor(sessionId, codexWake) {
    const result = await transport.post('delivery.claim', {
      actor: serviceActor(),
      worker,
      instance,
      generation,
      session: sessionId,
      ...(codexWake ? { policies: CODEX_POLICIES, kinds: CODEX_KINDS } : { policies: DEFAULT_POLICIES }),
    })
    return result && (result.job || result.delivery) ? result.job || result.delivery : null
  }

  async function start(delivery) {
    const result = await transport.post('delivery.start', base(delivery))
    const job = result && result.job ? result.job : result
    if (!job || typeof job !== 'object') {
      return normalizeJob({ ...delivery.raw, lease: delivery.lease })
    }
    // start 可能回一个新租约；没有新租约时才沿用 claim 的那一份。
    const merged = { ...delivery.raw, ...job }
    if (!merged.lease) merged.lease = delivery.lease
    const normalized = normalizeJob(merged)
    normalized.startRaw = job
    normalized.targetChanged = result?.targetChanged === true
    return normalized
  }

  /**
   * 处理一条已领取的作业。永不抛：所有失败都变成回执/本地状态。
   * @returns {{ok:boolean, deliveryId:string, mode?:string, state?:string, visible?:string, reason?:string}}
   */
  async function processJob(sessionId, rawJob, { codexWake = false } = {}) {
    const claimed = normalizeJob(rawJob)
    if (!claimed.deliveryId) {
      warn('领取到一条没有 deliveryId 的作业，忽略（不投递）')
      return { ok: false, deliveryId: '', reason: 'missing-delivery-id' }
    }
    journal.beginAttempt({
      deliveryId: claimed.deliveryId,
      jobId: claimed.jobId,
      messageId: claimed.messageId,
      attemptId: claimed.attemptId,
      sessionId,
      lease: claimed.lease,
      policy: claimed.policy,
      intent: claimed.intent,
      kind: claimed.kind,
      notificationId: claimed.notification ? claimed.notification.notificationId : '',
      state: 'claimed',
      startedAt: 0,
    })

    if (!['message', 'notice', 'event', 'request'].includes(claimed.kind)) {
      journal.updateAttempt(claimed.deliveryId, { state: 'unsupported', reason: `unsupported-job-kind:${claimed.kind}` })
      await finish(claimed, 'failed', { kind: 'unsupported-job-kind', jobKind: claimed.kind })
      return { ok: false, deliveryId: claimed.deliveryId, reason: `unsupported-job-kind:${claimed.kind}` }
    }

    let desktop = null
    if (codexWake) {
      const targetType = claimed.raw.target?.type
      const postBound = targetType === 'post' && claimed.targetPostId && claimed.tenure
      const explicit = claimed.targetSessionId === sessionId &&
        ((claimed.kind === 'message' && CODEX_POLICIES.includes(claimed.policy) &&
          (postBound || (targetType === 'session' && claimed.raw.target.id === sessionId))) ||
          (claimed.kind === 'event' && claimed.policy === 'wake' && postBound))
      if (explicit) {
        try {
          desktop = await host.codexWake.prepare({ sessionId, targetType, postId: claimed.targetPostId, tenure: claimed.tenure })
        } catch {
          desktop = { ok: false, reason: 'codex-desktop-unavailable' }
        }
      }
      // An older external core may ignore claim filters. Never release unrelated work to the Codex transport.
      if (!desktop?.ok) {
        const reason = desktop?.reason || 'codex-delivery-policy-unsupported'
        journal.updateAttempt(claimed.deliveryId, { state: 'queued', reason })
        await finish(claimed, 'queued', { kind: 'wake-unavailable', reason })
        return { ok: false, deliveryId: claimed.deliveryId, reason }
      }
    }

    // Probe before start. Ordinary messages can wake a session only after the core grants release.
    const targetBeforeStart = claimed.targetSessionId || sessionId
    let mode = desktop ? 'followup' : (POLICY_TO_MODE[claimed.policy] || 'inject')
    let runningEvidence = null
    if (claimed.policy === 'auto') {
      const probe = await safeRunning(targetBeforeStart)
      mode = autoModeFor({ running: probe.running, intent: claimed.intent })
      runningEvidence = probe.evidence || null
    }

    const online = Boolean(desktop) || await safeOnline(targetBeforeStart)
    // 只有显式 wake（或 auto 判成 followup）才允许拉起离线会话；queue 永远不唤醒。
    const mayWake = claimed.policy === 'wake' || claimed.policy === 'auto'
    const wakeAfterStart = !online && mayWake && mode === 'followup' && claimed.kind === 'message'
    if (!online && !wakeAfterStart) {
      if (mayWake && mode === 'followup') {
        const woke = await safeWake(targetBeforeStart)
        if (!woke.ok) {
          journal.updateAttempt(claimed.deliveryId, { state: 'queued', mode, reason: woke.reason || 'wake-unavailable' })
          await finish(claimed, 'queued', {
            kind: 'wake-unavailable', reason: woke.reason || 'wake-unavailable', wakeWiring: woke.wakeWiring || null,
          })
          return { ok: false, deliveryId: claimed.deliveryId, mode, reason: woke.reason || 'wake-unavailable' }
        }
        if (!(await safeOnline(targetBeforeStart))) {
          journal.updateAttempt(claimed.deliveryId, { state: 'queued', mode, reason: 'target-offline-after-wake' })
          await finish(claimed, 'queued', { kind: 'target-offline-after-wake' })
          return { ok: false, deliveryId: claimed.deliveryId, mode, reason: 'target-offline-after-wake' }
        }
      } else {
        const reason =
          mode === 'steer' ? 'steer-unavailable' : 'target-offline'
        journal.updateAttempt(claimed.deliveryId, { state: 'queued', mode, reason })
        await finish(claimed, 'queued', { kind: reason })
        return { ok: false, deliveryId: claimed.deliveryId, mode, reason }
      }
    }

    // Ordinary DSH messages enter the session directly without asking the model to poll.
    // An idle session, background context and notices use silent injection.
    if (!desktop && claimed.policy === 'queue') {
      const probe = await safeRunning(targetBeforeStart)
      runningEvidence = probe.evidence || runningEvidence
      mode = probe.running && !['context', 'notice'].includes(claimed.intent) ? 'followup' : 'inject'
    }

    if (mode === 'steer') {
      const probe = await safeRunning(targetBeforeStart)
      if (!probe.running) {
        journal.updateAttempt(claimed.deliveryId, { state: 'queued', mode, reason: 'steer-unavailable' })
        await finish(claimed, 'queued', { kind: 'steer-unavailable' })
        return { ok: false, deliveryId: claimed.deliveryId, mode, reason: 'steer-unavailable' }
      }
    }

    // ── 现在才 start（claimed → submitting）。
    let job
    try {
      job = await start(claimed)
    } catch (error) {
      const code = (error && error.code) || 'start-failed'
      journal.updateAttempt(claimed.deliveryId, { state: 'start-failed', error: messageOf(error) })
      // start 在事务里失败 ⇒ 作业仍是 claimed：只有“确定不可投”才落 failed，租约问题留给服务端回收。
      // 事件作业遇到空岗：保留待投给下一任（claimed→queued）；普通消息沿用 failed。
      if (code === 'post-vacant' && claimed.kind === 'event') {
        await finish(claimed, 'queued', { kind: 'event-target-vacant' })
        return { ok: false, deliveryId: claimed.deliveryId, reason: code, queued: true }
      }
      if (code === 'post-vacant' || code === 'post-terminated') {
        await finish(claimed, 'failed', { kind: 'start-rejected', reason: code })
      }
      return { ok: false, deliveryId: claimed.deliveryId, reason: code, error: messageOf(error) }
    }

    // start 之前换任：核心保持 claimed 并返回新目标，适配器回队（claimed→queued 合法）。
    const targetSessionId = job.targetSessionId || targetBeforeStart
    if (job.targetChanged || (job.targetSessionId && job.targetSessionId !== sessionId)) {
      journal.updateAttempt(claimed.deliveryId, { state: 'target-changed' })
      await finish(job, 'queued', { kind: 'target-changed', targetSessionId: job.targetSessionId })
      return { ok: false, deliveryId: job.deliveryId, reason: 'target-changed' }
    }

    // 事件作业：只认原始 start 返回。不能从 claim 旧字段补目标/正文，也不能被 start 改 kind 绕过。
    const rawStart = job.startRaw && typeof job.startRaw === 'object' ? job.startRaw : {}
    if (claimed.kind === 'message' && (rawStart.kind !== 'message' || rawStart.state !== 'submitting' ||
        rawStart.targetSessionId !== sessionId || rawStart.messageId !== claimed.messageId || rawStart.attemptId !== claimed.attemptId ||
        typeof rawStart.text !== 'string' || !rawStart.text.trim())) {
      journal.updateAttempt(claimed.deliveryId, { state: 'uncertain', reason: 'message-release-invalid' })
      await finish(job, 'uncertain', { kind: 'message-release-invalid' })
      return { ok: false, deliveryId: job.deliveryId, state: 'uncertain', reason: 'message-release-invalid' }
    }
    let eventNotification = null
    if (claimed.kind === 'event') {
      const rawState = textOf(rawStart.state).toLowerCase()
      const rawTarget = textOf(rawStart.targetSessionId || rawStart.target?.sessionId)
      const rawNotification = rawStart.notification && typeof rawStart.notification === 'object' ? rawStart.notification : null
      const claimedNotificationId = claimed.notification ? claimed.notification.notificationId : ''
      eventNotification = notificationOf({ notification: rawNotification })
      const notificationOk = Boolean(eventNotification && eventNotification.notificationId) &&
        eventNotification.notificationId === claimedNotificationId &&
        eventNotification.revoked !== true && eventNotification.stageAllowed !== false
      const targetOk = Boolean(rawTarget) && rawTarget === sessionId
      if (rawState !== 'submitting' || !targetOk || !notificationOk) {
        journal.updateAttempt(job.deliveryId, {
          state: 'uncertain',
          reason: 'event-start-not-submitting',
        })
        await finish(job, 'uncertain', {
          kind: 'event-start-not-submitting',
          startState: rawState || null,
          targetSessionId: rawTarget || null,
          notificationId: eventNotification ? eventNotification.notificationId : null,
        })
        return { ok: false, deliveryId: job.deliveryId, state: 'uncertain', reason: 'event-start-not-submitting' }
      }
    }

    let requestForHost = null
    if (claimed.kind === 'request') {
      const rawRequest = rawStart.request && typeof rawStart.request === 'object' ? rawStart.request : null
      requestForHost = requestOf({ request: rawRequest })
      const sameId = Boolean(requestForHost && requestForHost.requestId) &&
        requestForHost.requestId === (claimed.request ? claimed.request.requestId : '') &&
        requestForHost.approvalKind === claimed.request?.approvalKind &&
        textOf(rawStart.kind).toLowerCase() === 'request'
      const targetOk = Boolean(rawStart.targetSessionId) && rawStart.targetSessionId === sessionId
      if (textOf(rawStart.state).toLowerCase() !== 'submitting' || !sameId || !targetOk) {
        journal.updateAttempt(job.deliveryId, { state: 'uncertain', reason: 'request-start-invalid' })
        await finish(job, 'uncertain', { kind: 'request-start-invalid', startState: rawStart.state || null, requestId: requestForHost ? requestForHost.requestId : null })
        return { ok: false, deliveryId: job.deliveryId, state: 'uncertain', reason: 'request-start-invalid' }
      }
    }

    // start 成功 ⇒ 作业已是 submitting；从这里开始“可能已交给宿主”，只能按证据收敛。
    journal.updateAttempt(job.deliveryId, {
      state: 'submitting', mode, attemptId: job.attemptId || claimed.attemptId, lease: job.lease || claimed.lease, startedAt: now(),
    })

    if (wakeAfterStart) {
      const woke = await safeWake(targetSessionId)
      if (!woke.ok || !(await safeOnline(targetSessionId))) {
        const reason = woke.ok ? 'target-offline-after-wake' : woke.reason || 'wake-unavailable'
        const deferred = await finish(job, 'queued', { kind: 'wake-not-submitted', reason, wakeWiring: woke.wakeWiring || null }, {
          attemptId: job.attemptId, sessionId: targetSessionId,
        })
        const state = deferred.ok ? 'queued' : 'uncertain'
        journal.updateAttempt(job.deliveryId, { state, mode, reason })
        return { ok: false, deliveryId: job.deliveryId, mode, state, reason }
      }
    }

    const isEvent = claimed.kind === 'event'
    const notification = isEvent ? eventNotification : null
    const isRequest = claimed.kind === 'request'
    if (isEvent && (!notification || !notification.notificationId || notification.revoked === true || notification.stageAllowed === false)) {
      journal.updateAttempt(job.deliveryId, { state: 'failed', reason: 'event-not-deliverable' })
      await finish(job, 'failed', { kind: 'event-not-deliverable', notificationId: notification?.notificationId || null })
      return { ok: false, deliveryId: job.deliveryId, state: 'failed', reason: 'event-not-deliverable' }
    }

    const hostMessageId = isRequest
      ? hostRequestIdFor(requestForHost.requestId, job.attemptId || job.deliveryId)
      : isEvent
        ? hostNotificationIdFor(notification.notificationId, job.attemptId || job.deliveryId)
        : hostMessageIdFor(job.messageId, job.attemptId || job.deliveryId)
    const message = isRequest
      ? buildHostRequest({ request: requestForHost, attemptId: job.attemptId || job.deliveryId })
      : isEvent
        ? buildHostNotification({ notification, attemptId: job.attemptId || job.deliveryId, replyTo: job.replyTo })
        : buildHostMessage({
          messageId: job.messageId,
          attemptId: job.attemptId || job.deliveryId,
          text: job.text,
          senderSessionId: job.senderSessionId,
          senderPostId: job.senderPostId,
          replyTo: desktop ? job.senderPostId || job.replyTo : job.replyTo,
          routing: rawStart.routing,
          forwardOfMessageId: rawStart.forwardOfMessageId,
        })

    // ⚠️ 先落盘再调用宿主：从这一刻起“可能已经交给宿主”，重启只能靠证据收敛。
    try {
      await ensureOwnership()
      if (!journal.updateAttempt(job.deliveryId, {
        state: 'submitting', mode, hostMessageId, lease: job.lease || claimed.lease, startedAt: now(),
      })) throw new Error('journal-write-failed')
    } catch (error) {
      const reason = error.code || messageOf(error)
      await finish(job, 'uncertain', { kind: 'host-submission-not-started', reason })
      return { ok: false, deliveryId: job.deliveryId, mode, state: 'uncertain', reason }
    }

    let delivered
    try {
      delivered = desktop
        ? await desktop.deliver({ postId: job.targetPostId, tenure: job.tenure, messageId: job.messageId, message })
        : await host.deliver(targetSessionId, mode, message)
    } catch (error) {
      // 抛错不等于没投出去：宿主可能已经把消息放进 inbox 才报错。
      delivered = { ok: false, reason: 'host-call-failed', uncertain: true, error: messageOf(error) }
    }

    if (desktop && delivered?.notSubmitted === true) {
      const reason = delivered.reason
      const deferred = await finish(job, 'queued', { kind: 'wake-not-submitted', reason },
        { attemptId: job.attemptId, sessionId: targetSessionId })
      const state = deferred.ok ? 'queued' : 'uncertain'
      journal.updateAttempt(job.deliveryId, { state, mode, reason })
      return { ok: false, deliveryId: job.deliveryId, mode, state, reason }
    }

    if (!delivered || delivered.ok !== true) {
      const reason = (delivered && delivered.reason) || 'host-result-unknown'
      const explicit = Boolean(delivered) && delivered.ok === false && delivered.uncertain !== true &&
        EXPLICIT_HOST_REJECTIONS.has(reason)
      if (explicit) {
        journal.updateAttempt(job.deliveryId, { state: 'failed', mode, hostMessageId, reason })
        await finish(job, 'failed', { kind: 'host-rejected', mode, reason, hostMessageId })
        return { ok: false, deliveryId: job.deliveryId, mode, state: 'failed', reason }
      }
      // 不确定：宿主调用抛错/未知失败/结果残缺 ⇒ 只能按“可能已经接受”收敛。
      journal.updateAttempt(job.deliveryId, {
        state: 'uncertain', mode, hostMessageId, reason, error: delivered?.error || null,
      })
      const recorded = await finish(job, 'uncertain', {
        kind: 'host-call-uncertain', mode, hostMessageId, reason,
        error: delivered?.error || null, runningEvidence,
      })
      if (recorded.ok) journal.updateAttempt(job.deliveryId, { coreSettled: true })
      return { ok: false, deliveryId: job.deliveryId, mode, state: 'uncertain', reason }
    }

    journal.updateAttempt(job.deliveryId, { state: 'delivered', mode, hostMessageId, hostReason: delivered.reason || null })
    const recorded = await finish(job, 'delivered', {
      kind: 'host-call', mode, hostMessageId, hostReason: delivered.reason || null, runningEvidence,
    })
    if (recorded.ok) journal.updateAttempt(job.deliveryId, { coreSettled: true })

    const probe = probeAfterDelivery && !desktop
      ? await probeVisible(job, hostMessageId)
      : { visible: false, available: false, reason: 'probe-disabled' }
    if (probe.visible) {
      const evidence = {
        kind: 'session-log', matchedBy: probe.matchedBy, seq: probe.seq, at: probe.at, hostMessageId,
      }
      const result = await sendVisibilityReceipt(job, evidence)
      if (result.ok) pendingVisibility.delete(job.deliveryId)
      else pendingVisibility.set(job.deliveryId, { attemptId: job.attemptId, evidence })
    }

    return {
      ok: true,
      deliveryId: job.deliveryId,
      mode,
      state: 'delivered',
      visible: probe.visible ? 'visible' : 'unavailable',
      visibleProbe: probe,
      hostMessageId,
    }
  }

  async function safeOnline(sessionId) {
    try {
      return Boolean(await host.isOnline(sessionId))
    } catch {
      return false
    }
  }

  async function safeRunning(sessionId) {
    try {
      const probe = await host.isRunning(sessionId)
      return { running: probe?.running === true, evidence: probe?.evidence || '' }
    } catch (error) {
      return { running: false, evidence: `宿主观察失败（${messageOf(error)}）⇒ 按空闲处理` }
    }
  }

  async function safeWake(sessionId) {
    try {
      const woke = await host.wake(sessionId)
      return woke && typeof woke === 'object' ? woke : { ok: false, reason: 'wake-unavailable' }
    } catch (error) {
      return { ok: false, reason: 'wake-failed', error: messageOf(error) }
    }
  }

  let nextSession = 0
  const warnedAt = new Map()

  /** 一轮领取：合并宿主在线现任和已知会话，登记后才可以 claim。 */
  async function tick({ maxSessions = 20, maxJobs = 3, autoDeliver = true } = {}) {
    await flushVisibilityReceipts(maxJobs)
    const candidates = new Map()
    if (autoDeliver) {
      for (const row of [...journal.sessions(), ...(host.listCurrentRoleSessions?.() ?? [])]) {
        if (!row.sessionId.startsWith('codex-') && !candidates.has(row.sessionId)) candidates.set(row.sessionId, row)
      }
    }
    for (const row of host.codexWake?.sessions() ?? []) candidates.set(row.sessionId, { ...row, codexWake: true })
    const sessions = [...candidates.values()]
    if (!sessions.length) {
      nextSession = 0
      return { processed: 0 }
    }
    const stamp = now()
    for (const [key, at] of warnedAt) {
      if (stamp - at >= WARN_EVERY_MS) warnedAt.delete(key)
    }
    const noteWarn = (key, message) => {
      if (warnedAt.has(key)) return
      warnedAt.set(key, stamp)
      warn(message)
    }
    let processed = 0
    for (let visited = 0; visited < Math.min(maxSessions, sessions.length) && processed < maxJobs; visited += 1) {
      const row = sessions[nextSession % sessions.length]
      nextSession = (nextSession + 1) % sessions.length
      try {
        await ensureRegistered(row.sessionId, row.cwd)
      } catch (error) {
        noteWarn(`register:${row.sessionId}`, `会话 ${row.sessionId} 重新登记失败：${messageOf(error)}`)
        continue
      }
      let job
      try {
        job = await claimFor(row.sessionId, row.codexWake)
      } catch (error) {
        noteWarn(`claim:${row.sessionId}`, `claim 失败（${row.sessionId}）：${messageOf(error)}`)
        continue
      }
      if (!job) continue
      processed += 1
      try {
        await processJob(row.sessionId, job, { codexWake: row.codexWake })
      } catch (error) {
        warn(`投递处理异常（${row.sessionId}）：${messageOf(error)}`)
      }
      // 同一轮里不要在一条会话上连续抢占，给其他会话机会。
      await sleep(0)
    }
    return { processed }
  }

  /**
   * 重启对账（p1 复核口径）：核心提供 `delivery.reconcile`，只收口**上一代次**留下、
   * 同一实例、同一 attempt 的作业；租约模式在新代次取得租约时打开对账窗口。
   *
   *   claimed    → action=release（还没交给宿主，立即回队，不等租约）
   *   submitting → 有会话日志证据 → action=visible；没有 → action=uncertain（绝不自动重投）
   *   delivered  → 有会话日志证据 → action=visible；没有 → 保持 delivered（不动）
   *
   * 核心不支持该操作（旧版本）时退回原来的 finish/report 逐条路径。
   */
  async function boot(previous = journal.adoptGeneration(generation)) {
    const summary = { generation: previous.generation, claimed: 0, visible: 0, uncertain: 0, failed: 0, released: 0, legacy: false }
    const old = previous.attempts.filter((row) => row.generation !== generation)
    if (!old.length) return summary

    const sessions = journal.sessions()
    const entries = []
    for (const row of old) {
      if (!row.deliveryId) continue
      const delivery = {
        deliveryId: row.deliveryId,
        messageId: row.messageId,
        attemptId: row.attemptId || '',
        targetSessionId: row.sessionId,
        lease: row.lease || '',
        policy: row.policy || 'queue',
        raw: row,
      }
      if (row.state === 'claimed') {
        entries.push({ row, action: 'release', evidence: { reason: 'adapter-restart' } })
        continue
      }
      if (['submitting', 'delivered', 'uncertain'].includes(row.state)) {
        const probe = await probeVisible(delivery, row.hostMessageId)
        if (probe.visible) {
          entries.push({
            row, action: 'visible',
            evidence: { kind: 'session-log', matchedBy: probe.matchedBy, seq: probe.seq, at: probe.at, hostMessageId: row.hostMessageId },
          })
        } else if (managedInstance && row.state === 'delivered' && row.hostMessageId && row.mode) {
          entries.push({ row, action: 'delivered', evidence: { kind: 'host-call', mode: row.mode, hostMessageId: row.hostMessageId, hostReason: row.hostReason } })
        } else if (row.state === 'submitting') {
          entries.push({
            row, action: 'uncertain',
            evidence: { reason: probe.available ? 'no-visible-evidence' : 'events-unavailable', visibleProbe: probe },
          })
        }
      }
    }

    if (entries.length && (managedInstance || sessions.length)) {
      if (!managedInstance) {
        try {
          await ensureRegistered(sessions[0].sessionId, sessions[0].cwd)
        } catch (error) {
          warn(`重启对账前登记失败：${messageOf(error)}`)
        }
      }
      try {
        const valid = entries.filter((entry) => entry.row.attemptId)
        for (let offset = 0; offset < valid.length; offset += 50) {
          const batch = valid.slice(offset, offset + 50)
          const byId = new Map(batch.map((entry) => [entry.row.deliveryId, entry]))
          for (const row of await reconcileAttempts(batch)) {
            const entry = byId.get(row.deliveryId)
            if (!entry) continue
            if (row.ok) {
              journal.updateAttempt(entry.row.deliveryId, { state: row.state, reason: `reconcile-${entry.action}` })
              if (row.state === 'queued') summary.released += 1
              if (row.state === 'visible') summary.visible += 1
              if (row.state === 'uncertain') summary.uncertain += 1
              if (row.state === 'failed') summary.failed += 1
            } else {
              journal.updateAttempt(entry.row.deliveryId, {
                state: entry.row.state === 'claimed' ? 'uncertain' : entry.row.state,
                reconcileError: row.reason || 'reconcile-rejected',
              })
            }
          }
        }
        // 本地日志缺 attemptId 的旧条目无法对账（旧代次也不能 finish/report）⇒ 只标本地 uncertain。
        for (const entry of entries) {
          if (entry.row.attemptId) continue
          summary.uncertain += 1
          journal.updateAttempt(entry.row.deliveryId, { state: 'uncertain', reason: 'missing-attempt-id' })
        }
        journal.save()
        return summary
      } catch (error) {
        const code = (error && error.code) || ''
        if (managedInstance) {
          if (code !== 'reconcile-window-expired') throw error
          warn('重启对账窗口已过期，旧尝试留待人工核对。')
          return summary
        }
        if (code !== 'unknown-operation' && code !== 'not-found') {
          warn(`delivery.reconcile 失败（不重投）：${messageOf(error)}`)
          for (const entry of entries) {
            journal.updateAttempt(entry.row.deliveryId, {
              state: 'uncertain',
              reason: `reconcile-failed:${code || 'transport'}`,
            })
          }
          summary.uncertain += entries.length
          journal.save()
          return summary
        }
      }
    }

    // 兼容路径（核心没有 reconcile 时）：逐条 finish/report；失败只记录，不重投。
    summary.legacy = true
    for (const entry of entries) {
      const row = entry.row
      const delivery = {
        deliveryId: row.deliveryId,
        messageId: row.messageId,
        attemptId: row.attemptId || '',
        targetSessionId: row.sessionId,
        lease: row.lease || '',
        policy: row.policy || 'queue',
        raw: row,
      }
      if (entry.action === 'release') {
        const result = await finish(delivery, 'queued', { kind: 'adapter-restart' })
        if (result.ok) {
          summary.released += 1
          journal.updateAttempt(row.deliveryId, { state: 'queued', reason: 'adapter-restart' })
        } else {
          journal.updateAttempt(row.deliveryId, { state: 'stale', reason: `restart-${(result.error && result.error.code) || 'finish-failed'}` })
        }
      } else if (entry.action === 'visible') {
        const result = await report(delivery, 'visible', entry.evidence)
        if (result.ok) {
          summary.visible += 1
          journal.updateAttempt(row.deliveryId, { state: 'visible', reason: 'restart-visible' })
        }
      } else if (entry.action === 'uncertain') {
        summary.uncertain += 1
        journal.updateAttempt(row.deliveryId, { state: 'uncertain', reason: 'no-visible-evidence' })
      }
    }
    journal.save()
    return summary
  }

  return {
    claimFor,
    start,
    processJob,
    observeSessionEvent,
    tick,
    boot,
    probeVisible,
    finish,
    report,
    guard: LEASE_GUARD_MS,
  }
}
