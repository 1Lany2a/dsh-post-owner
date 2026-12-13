/**
 * DSH 通信适配器 · 门面（Agent 工具 → 注入 transport；投递执行器 → 注入 host）
 *
 * 边界（p1 裁决）：本适配器只做四件事——
 *   ① 从真实 DSH 执行上下文取会话身份，并在服务端登记实例/会话/代次；
 *   ② 把 Agent 的消息操作与工作事件声明转成契约逻辑操作；
 *   ③ 按策略把投递作业交给宿主，并如实回报三档证据；
 *   ④ 重启后按本地尝试日志对账（claimed 放出、submitting 只查证不重投）。
 *
 * 它**不**裁决权限、**不**维护消息/事件、**不**接原生审批与事件挂钩——那些在核心（p8）。
 */

import { randomUUID } from 'node:crypto'

import { workEventDisclosureInput } from '../../../communication/event-disclosures.js'
import { workEventInput } from '../../../communication/work-events.js'
import { createDeliveryRunner, normalizeJob } from './delivery.js'
import {
  buildHostMessage,
  hostMessageIdFor,
  identityArgsOf,
  resolveSessionIdentity,
  validateSendInput,
} from './format.js'
import { createJournal } from './journal.js'

function messageOf(error) {
  return error && error.message ? String(error.message) : String(error)
}

function transportFailure(error) {
  return {
    ok: false,
    reason: (error && error.code) || 'communication-unavailable',
    detail: {
      message: messageOf(error),
      status: error && Number.isFinite(error.status) ? error.status : null,
      ...(error && error.details ? { service: error.details } : {}),
    },
  }
}

function listOf(result) {
  if (!result || typeof result !== 'object') return []
  if (Array.isArray(result.messages)) return result.messages
  if (Array.isArray(result.items)) return result.items
  return []
}

export function createDshCommunicationAdapter({
  transport,
  host,
  instance,
  generation = randomUUID(),
  stateDir = '',
  journal = null,
  now = Date.now,
  warn = () => {},
  pollMs = 1500,
  probeAfterDelivery = true,
  managedInstance = false,
} = {}) {
  if (!transport || typeof transport.post !== 'function') throw new Error('communication adapter needs an injected transport')
  if (!host || typeof host.deliver !== 'function') throw new Error('communication adapter needs an injected host')

  const log = typeof warn === 'function' ? warn : () => {}
  const book =
    journal ||
    createJournal({
      file: host.journalFile || undefined,
      instance,
      generation,
      fenced: managedInstance,
      now,
      warn: log,
    })
  if (!managedInstance && typeof book.load === 'function' && !journal) book.load()

  const registrations = new Map()
  let ownership = null
  let renewAfter = 0
  let previousJournal = null
  let managedBoot = null
  let stopped = false
  let holdsLease = false

  async function ensureOwnership(force = false) {
    if (!managedInstance) return
    if (stopped) throw Object.assign(new Error('Adapter stopped'), { code: 'adapter-stopped' })
    if (ownership) return ownership
    if (!force && now() < renewAfter) return
    ownership = (async () => {
      const started = now()
      const result = await transport.post('adapter.acquire', { actor: deliveryServiceActor(), adoptJournal: previousJournal === null })
      holdsLease = true
      if (stopped) throw Object.assign(new Error('Adapter stopped'), { code: 'adapter-stopped' })
      if (!Number.isSafeInteger(result.leaseMs) || result.leaseMs <= 0) throw new Error('Invalid adapter lease')
      if (previousJournal === null) previousJournal = book.adoptGeneration(generation, result.retired)
      renewAfter = started + Math.floor(result.leaseMs / 3)
    })()
    try { await ownership } finally { ownership = null }
  }

  function actorFor(sessionId, postAssignment) {
    return {
      principal: { type: 'session', id: sessionId },
      host: { id: 'dsh', instance },
      authentication: { method: 'host-attested', ...(postAssignment && { postAssignment }) },
      generation,
      requestId: `req-${randomUUID()}`,
    }
  }

  async function ensureRegistered(sessionId, cwd = '') {
    if (!sessionId) throw Object.assign(new Error('no-host-identity'), { code: 'no-host-identity' })
    if (managedInstance) await ensureOwnership()
    const existing = registrations.get(sessionId)
    if (existing) return existing
    const registration = (async () => {
      await transport.post('adapter.register', {
        actor: actorFor(sessionId),
        host: { id: 'dsh', instance, generation },
        session: sessionId,
        cwd: cwd || '',
      })
      try {
        book.registerSession(sessionId, cwd)
      } catch (error) {
        log(`通信适配器登记本地会话失败（不影响服务端登记）：${messageOf(error)}`)
      }
    })()
    registrations.set(sessionId, registration)
    try {
      await registration
    } catch (error) {
      registrations.delete(sessionId)
      throw error
    }
  }

  const delivery = createDeliveryRunner({
    transport, host, journal: book, instance, generation, now, warn: log, ensureRegistered, probeAfterDelivery, managedInstance,
    ensureOwnership: () => ensureOwnership(true),
  })

  function identityOf(exec) {
    return resolveSessionIdentity(exec)
  }

  /** 发送：身份只来自 exec；参数里的身份字段被忽略并如实提示。 */
  async function send({ exec, args } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    // 工具面用 `message`（与现有 send 一致）；契约与校验函数用 `text`。只在这里归一。
    const checked = validateSendInput({ ...(args || {}), text: args?.message ?? args?.text })
    if (!checked.ok) return { ok: false, ...checked, self: { sessionId: who.sessionId } }
    const ignored = identityArgsOf(args)
    try {
      await ensureRegistered(who.sessionId, who.cwd)
      const operationId = String(args?.operationId || '').trim() || `op-${randomUUID()}`
      const result = await transport.post('message.send', {
        actor: actorFor(who.sessionId, exec.postAssignment),
        operationId,
        target: checked.target,
        text: checked.text,
        intent: checked.intent,
        delivery: {
          policy: checked.policy,
          responseRequired: args?.responseRequired === true,
        },
        correlationId: args?.correlationId ? String(args.correlationId) : null,
        ...(args?.forwardOfMessageId !== undefined ? { forwardOfMessageId: args.forwardOfMessageId } : {}),
        replyTo: args?.replyTo ? String(args.replyTo) : who.sessionId,
      })
      const target = result.resolvedTarget
      if (result.ok === true && result.replayed !== true && target?.type === 'session' && target.sessionId) {
        try {
          const live = host.findLiveSession?.(target.sessionId)
          if (live?.sessionId === target.sessionId) await ensureRegistered(live.sessionId, live.cwd)
        } catch (error) {
          log(`通信适配器发现在线收件会话后登记失败：${messageOf(error)}`)
        }
      }
      const warnings = Array.isArray(result.warnings) ? [...result.warnings] : []
      if (ignored.length) warnings.push('identity-argument-ignored')
      const held = result.status === 'pending-confirmation' || result.status === 'rejected'
      return {
        ok: true,
        operationId,
        replayed: result.replayed === true,
        messageId: result.messageId || null,
        deliveryId: result.deliveryId || result.delivery?.deliveryId || null,
        status: result.status || 'accepted',
        scope: result.scope || null,
        resolvedTarget: result.resolvedTarget || null,
        delivery: held ? null : result.delivery || { state: 'unknown', policy: checked.policy },
        ...(result.confirmation ? { confirmation: result.confirmation } : {}),
        ...(result.routing ? { routing: result.routing } : {}),
        ...(result.forwardOfMessageId ? { forwardOfMessageId: result.forwardOfMessageId } : {}),
        warnings,
        self: { sessionId: who.sessionId },
        note: held ? result.note : 'accepted 只表示服务已记录并落作业；delivered/visible/acknowledged 由投递回执与接收方确认另行推进。',
      }
    } catch (error) {
      return { ...transportFailure(error), operationId: String(args?.operationId || ''), self: { sessionId: who.sessionId } }
    }
  }

  async function directory({ exec } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    try {
      await ensureRegistered(who.sessionId, who.cwd)
      const result = await transport.post('message.directory', {
        actor: actorFor(who.sessionId),
      })
      return {
        ok: true,
        scope: result.scope || null,
        posts: Array.isArray(result.posts) ? result.posts : [],
        sessions: Array.isArray(result.sessions) ? result.sessions : [],
        count: result.count || null,
        warnings: Array.isArray(result.warnings) ? result.warnings : [],
      }
    } catch (error) {
      return transportFailure(error)
    }
  }

  async function managePostLinks({ exec, args, write = false } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    const operationId = write ? String(args?.operationId ?? '').trim() || `link-${randomUUID()}` : null
    try {
      await ensureRegistered(who.sessionId, who.cwd)
      return await transport.post(write ? 'post-link.set' : 'post-link.list', {
        actor: actorFor(who.sessionId),
        project: args?.project,
        ...(write ? { operationId, postIds: args?.postIds, enabled: args?.enabled } : {}),
      })
    } catch (error) {
      return { ...transportFailure(error), ...(write ? { operationId } : {}) }
    }
  }

  async function publishWorkEvent({ exec, args } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    const operationId = args?.operationId ?? `op-${randomUUID()}`
    try {
      const input = workEventInput({ eventType: args?.eventType, taskId: args?.taskId, summary: args?.summary,
        sourceMessageId: args?.sourceMessageId, operationId })
      await ensureRegistered(who.sessionId, who.cwd)
      return await transport.post('event.publish', { actor: actorFor(who.sessionId), ...input })
    } catch (error) {
      return { ...transportFailure(error), operationId: typeof operationId === 'string' ? operationId.trim() : null }
    }
  }

  async function manageTaskDependency({ exec, args, type } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    const operations = type === 'artifact'
      ? { register: 'artifact.register', ready: 'artifact.ready', get: 'artifact.get' }
      : { wait: 'task.wait', clear: 'task.clear-wait', get: 'task.get', verify: 'task.verify' }
    const action = args?.action
    if (!Object.hasOwn(operations, action)) return { ok: false, reason: 'invalid-dependency-action' }
    const operationId = action === 'get' ? undefined : args.operationId ?? `op-${randomUUID()}`
    const { postId, taskId, artifactId, version, requirements, reason, policy, waitId, completionEventId, summary } = args
    try {
      await ensureRegistered(who.sessionId, who.cwd)
      return await transport.post(operations[action], {
        actor: actorFor(who.sessionId), operationId, postId, taskId, artifactId, version, requirements, reason, policy, waitId, completionEventId, summary,
      })
    } catch (error) {
      return { ...transportFailure(error), ...(operationId === undefined ? {} : { operationId }) }
    }
  }

  async function changeWorkEventDisclosure({ exec, args, revoke = false } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    const operationId = args?.operationId ?? `op-${randomUUID()}`
    try {
      const input = workEventDisclosureInput({ ...args, operationId }, { revoke })
      await ensureRegistered(who.sessionId, who.cwd)
      const operation = revoke ? 'event.disclosure.revoke' : 'event.disclose'
      return await transport.post(operation, { actor: actorFor(who.sessionId), ...input })
    } catch (error) {
      return { ...transportFailure(error), operationId: typeof operationId === 'string' ? operationId.trim() : null }
    }
  }

  /**
   * 收件/历史。`pending:true` 走“服务收件箱”路径：
   * 服务返回带 deliveryId 的待投消息时，适配器如实上报 delivered（宿主工具领取 = 已交给该会话）。
   * 注意：这**不是** visible——工具结果进入上下文是回合事实，不在这里冒充。
   */
  async function messages({ exec, args } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    try {
      await ensureRegistered(who.sessionId, who.cwd)
      const pending = args?.pending === true
      // The core commits the release before returning tool content. Preview is metadata only.
      const claim = pending && args?.claim !== false
      const result = await transport.post('message.list', {
        actor: actorFor(who.sessionId, exec.postAssignment),
        box: args?.box ? String(args.box) : 'inbox',
        pending,
        ...(pending ? { claim } : {}),
        limit: Number.isFinite(Number(args?.limit)) ? Math.max(1, Math.min(100, Number(args.limit))) : 20,
        before: args?.before ? String(args.before) : null,
      })
      const items = listOf(result).map((item) => ({
        messageId: String(item?.messageId || item?.id || ''),
        from: item?.from || item?.sender || null,
        to: item?.to || item?.target || null,
        text: (pending && !claim) || item?.bodyAvailable === false ? null : item?.text ?? item?.body ?? null,
        bodyAvailable: !(pending && !claim) && (item?.bodyAvailable ?? (typeof (item?.text ?? item?.body) === 'string')),
        paused: item?.paused === true,
        ...(item?.routing ? { routing: item.routing } : {}),
        ...(item?.forwardOfMessageId ? { forwardOfMessageId: item.forwardOfMessageId } : {}),
        state: item?.deliveryState || item?.state || item?.status || null,
        scope: item?.scope || null,
        createdAt: item?.createdAt || null,
        deliveryId: item?.deliveryId || null,
        attemptId: item?.attemptId || null,
        lease: item?.lease || null,
        leaseExpiresAt: item?.leaseExpiresAt || null,
      }))
      const warnings = Array.isArray(result.warnings) ? [...result.warnings] : []
      if (pending && claim) {
        for (const item of items) {
          if (!item.deliveryId) continue
          if (!item.attemptId) {
            warnings.push(`report-skipped-no-attempt:${item.messageId || '?'}`)
            continue
          }
          try {
            await transport.post('delivery.report', {
              actor: deliveryServiceActor(),
              worker: 'dsh',
              instance,
              generation,
              deliveryId: item.deliveryId,
              attemptId: item.attemptId,
              sessionId: who.sessionId,
              messageId: item.messageId,
              state: 'delivered',
              evidence: { kind: 'inbox-tool', at: now() },
            })
            item.state = 'delivered'
          } catch (error) {
            // Use the matching lease to settle a tool release if the report transport fails.
            let settled = false
            if (item.lease) {
              try {
                await transport.post('delivery.finish', {
                  actor: deliveryServiceActor(),
                  worker: 'dsh',
                  instance,
                  generation,
                  deliveryId: item.deliveryId,
                  attemptId: item.attemptId,
                  sessionId: who.sessionId,
                  lease: item.lease,
                  state: 'delivered',
                  evidence: { kind: 'inbox-tool', at: now() },
                })
                item.state = 'delivered'
                settled = true
              } catch (fallbackError) {
                warnings.push(`finish-failed:${item.messageId || '?'}`)
                log(`收件箱 delivered 兜底 finish 失败（${item.messageId || '?'}）：${messageOf(fallbackError)}`)
              }
            }
            if (!settled) {
              warnings.push(`report-failed:${item.messageId || '?'}`)
              log(`收件箱 delivered 上报失败（${item.messageId || '?'}）：${messageOf(error)}`)
            }
          }
        }
      }
      const messages = pending && claim ? items.filter((item) => item.state === 'delivered') : items
      return { ok: true, pending, claim, messages, warnings, ...(!pending && result?.nextCursor ? { nextCursor: result.nextCursor } : {}) }
    } catch (error) {
      return transportFailure(error)
    }
  }

  async function ack({ exec, args } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    const messageId = String(args?.messageId || '').trim()
    if (!messageId) return { ok: false, reason: 'missing-message-id' }
    try {
      await ensureRegistered(who.sessionId, who.cwd)
      const operationId = String(args?.operationId || '').trim() || `ack-${randomUUID()}`
      const result = await transport.post('message.ack', {
        actor: actorFor(who.sessionId, exec.postAssignment),
        messageId,
        operationId,
      })
      return {
        ok: true,
        messageId,
        operationId,
        deliveryId: result.deliveryId || null,
        state: result.state || result.status || 'acknowledged',
        replayed: result.replayed === true,
      }
    } catch (error) {
      return transportFailure(error)
    }
  }

  async function createEventHook({ exec, args } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    const targetPostId = String(args?.targetPostId || '').trim()
    const match = args?.match && typeof args.match === 'object' ? args.match : null
    const eventTypes = Array.isArray(match?.eventTypes) ? match.eventTypes.map((x) => String(x).trim()).filter(Boolean) : []
    const forward = args?.disclosureId !== undefined
    if (!targetPostId) return { ok: false, reason: 'missing-target-post-id' }
    if (!forward && !eventTypes.length) return { ok: false, reason: 'missing-event-types' }
    const policy = String(args?.policy ?? '').trim().toLowerCase()
    if (policy && !['inject', 'wake'].includes(policy)) return { ok: false, reason: 'invalid-hook-policy' }
    const grant = args?.grant && typeof args.grant === 'object' ? args.grant : null
    const operationId = String(args?.operationId || '').trim() || `hook-${randomUUID()}`
    try {
      await ensureRegistered(who.sessionId, who.cwd)
      const result = await transport.post(forward ? 'hook.forward' : 'hook.create', {
        actor: actorFor(who.sessionId),
        operationId,
        targetPostId,
        ...(args?.scope !== undefined ? { scope: args.scope } : {}),
        ...(forward ? { disclosureId: args.disclosureId } : {}),
        ...(!forward || args?.match !== undefined ? { match } : {}),
        ...(grant ? { grant } : {}),
        ...(policy ? { policy } : {}),
      })
      return {
        ok: true, operationId, hookId: result.hookId || null, targetPostId: result.targetPostId || targetPostId,
        match: result.match || { eventTypes: result.eventTypes || eventTypes }, grant: result.grant || grant,
        policy: result.policy || policy || null, policySource: result.policySource || null,
        status: result.status || 'active', replayed: result.replayed === true,
        ...(result.scope ? { scope: result.scope } : {}),
        ...(forward ? { disclosureId: result.disclosureId, notifications: result.notifications } : {}),
      }
    } catch (error) {
      return { ...transportFailure(error), operationId }
    }
  }

  async function revokeEventHook({ exec, args } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    const hookId = String(args?.hookId || '').trim()
    if (!hookId) return { ok: false, reason: 'missing-hook-id' }
    const operationId = String(args?.operationId || '').trim() || `revoke-${randomUUID()}`
    try {
      await ensureRegistered(who.sessionId, who.cwd)
      const result = await transport.post('hook.revoke', {
        actor: actorFor(who.sessionId), operationId, hookId,
      })
      return { ok: true, operationId, hookId, state: result.state || result.status || 'revoked', replayed: result.replayed === true,
        ...(result.cancelledDeliveries === undefined ? {} : { cancelledDeliveries: result.cancelledDeliveries }) }
    } catch (error) {
      return { ...transportFailure(error), operationId }
    }
  }

  async function openQuestionRequest({ exec, questions, operationId, approvalSettingsProject, approvalSettingsRevision, approvalSettingsTenure } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    if (!Array.isArray(questions) || !questions.length) return { ok: false, reason: 'empty-questions' }
    await ensureRegistered(who.sessionId, who.cwd)
    return transport.post('request.open', {
      actor: actorFor(who.sessionId),
      operationId: String(operationId || '').trim() || `question-${randomUUID()}`,
      questions,
      approvalSettingsProject,
      approvalSettingsRevision,
      approvalSettingsTenure,
    })
  }

  async function getQuestionRequest({ exec, requestId } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    await ensureRegistered(who.sessionId, who.cwd)
    return transport.post('request.get', { actor: actorFor(who.sessionId), requestId })
  }

  async function waitQuestionRequest({ exec, requestId, signal, timeoutMs, expiresAt } = {}) {
    const suppliedDeadline = Date.parse(expiresAt)
    let deadline = Math.min(Number.isFinite(suppliedDeadline) ? suppliedDeadline : Infinity,
      timeoutMs === undefined ? Infinity : Date.now() + timeoutMs)
    let delay = 250
    while (Date.now() < deadline) {
      if (signal?.aborted) return { ok: false, reason: 'aborted' }
      let result
      try {
        result = await getQuestionRequest({ exec, requestId })
      } catch (error) {
        return { ...transportFailure(error), requestId }
      }
      const state = result?.state
      const coreDeadline = Date.parse(result?.expiresAt)
      if (Number.isFinite(coreDeadline)) deadline = Math.min(deadline, coreDeadline)
      if (signal?.aborted) return { ok: false, requestId, reason: 'aborted' }
      if (state === 'answered') {
        if (Date.now() >= deadline || result.answerExpired === true || !result.answer || !Array.isArray(result.answer.answers) || !result.answer.answers.length) {
          return { ok: false, requestId, state: 'answered', reason: 'answer-expired' }
        }
        return { ok: true, requestId, state, answer: result.answer, ...(result.answerSource ? { answerSource: result.answerSource } : {}) }
      }
      if (state === 'cancelled' || state === 'expired') return { ok: false, requestId, state, reason: state }
      if (state !== 'pending' || !Number.isFinite(deadline)) return { ok: false, requestId, reason: 'invalid-request-state' }
      await new Promise((resolve) => setTimeout(resolve, Math.min(delay, Math.max(0, deadline - Date.now()))))
      delay = Math.min(delay * 2, 1500)
    }
    return { ok: false, requestId, reason: 'question-timeout' }
  }

  async function cancelQuestionRequest({ exec, requestId } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    try {
      await ensureRegistered(who.sessionId, who.cwd)
      return await transport.post('request.cancel', { actor: actorFor(who.sessionId), requestId })
    } catch (error) {
      return transportFailure(error)
    }
  }

  async function listRequests({ exec, args } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    const project = String(args?.project || '').trim()
    if (!project) return { ok: false, reason: 'missing-project' }
    try {
      await ensureRegistered(who.sessionId, who.cwd)
      const limit = Math.min(50, Math.max(1, Number(args?.limit) || 20))
      return await transport.post('request.list', { actor: actorFor(who.sessionId), project, limit })
    } catch (error) {
      return transportFailure(error)
    }
  }

  async function answerRequest({ exec, args } = {}) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    const requestId = String(args?.requestId || '').trim()
    const answers = Array.isArray(args?.answer?.answers) ? args.answer.answers : Array.isArray(args?.answers) ? args.answers : null
    if (!requestId) return { ok: false, reason: 'missing-request-id' }
    if (!answers) return { ok: false, reason: 'missing-answers' }
    try {
      await ensureRegistered(who.sessionId, who.cwd)
      return await transport.post('request.answer', {
        actor: actorFor(who.sessionId),
        operationId: String(args?.operationId || '').trim() || `answer-${randomUUID()}`,
        requestId,
        answer: { answers },
      })
    } catch (error) {
      return transportFailure(error)
    }
  }

  async function postApproval(exec, operation, fields) {
    const who = identityOf(exec)
    if (!who) return { ok: false, reason: 'no-host-identity' }
    try {
      await ensureRegistered(who.sessionId, who.cwd)
      return await transport.post(operation, { ...fields, actor: actorFor(who.sessionId) })
    } catch (error) {
      return transportFailure(error)
    }
  }

  async function reviewNativeRequest({ exec, signal, timeoutMs, ...input }) {
    const deadline = timeoutMs === undefined ? Infinity : Date.now() + timeoutMs
    if (signal?.aborted) return { ok: false, reason: 'aborted' }
    const opened = await postApproval(exec, 'approval.open', { ...input, operationId: 'native-approval-' + randomUUID() })
    if (!opened.ok || !opened.requestId) return opened
    const fields = { requestId: opened.requestId, bindingId: input.bindingId }
    let interval = 250
    let handedDecision = false
    try {
      const expires = Math.min(deadline, Date.parse(opened.expiresAt))
      while (!signal?.aborted && Date.now() < expires) {
        const current = await postApproval(exec, 'approval.get', fields)
        if (!current.ok) return current
        if (current.state === 'decided' && !signal?.aborted && Date.now() < expires) {
          const decision = await postApproval(exec, 'approval.consume', fields)
          if (decision.ok && (signal?.aborted || Date.now() >= expires)) return { ok: false, reason: 'approval-window-closed' }
          handedDecision = decision.ok
          return decision
        }
        if (current.state !== 'pending') return { ok: false, reason: current.state }
        await new Promise((resolve) => setTimeout(resolve, interval))
        interval = Math.min(interval * 2, 1500)
      }
      return { ok: false, reason: signal?.aborted ? 'aborted' : 'approval-timeout' }
    } finally {
      // Pending rows close on cancellation; already recorded decisions remain audit evidence.
      if (!handedDecision && signal?.aborted) void cancelQuestionRequest({ exec, requestId: opened.requestId }).catch(() => {})
    }
  }

  function listApprovals({ exec, args } = {}) {
    return postApproval(exec, 'approval.list', { project: args?.project, limit: args?.limit, after: args?.after, state: args?.state })
  }

  function decideApproval({ exec, args } = {}) {
    return postApproval(exec, 'approval.decide', {
      requestId: args?.requestId, decision: args?.decision, answer: args?.answer,
      operationId: args?.operationId || 'approval-decision-' + randomUUID(),
    })
  }

  function deliveryServiceActor() {
    return {
      principal: { type: 'service', id: `dsh-adapter:${instance}` },
      host: { id: 'dsh', instance },
      authentication: { method: 'host-attested' },
      generation,
      requestId: `req-${randomUUID()}`,
    }
  }

  async function tick(options) {
    if (managedInstance) {
      await ensureOwnership()
      await boot()
    }
    return delivery.tick(options)
  }

  async function boot() {
    if (!managedInstance) return delivery.boot()
    await ensureOwnership()
    managedBoot ??= delivery.boot(previousJournal).catch((error) => {
      managedBoot = null
      throw error
    })
    return managedBoot
  }

  let timer = null
  let heartbeat = null
  let inFlight = null
  let lastLeaseWarning = null
  function startLoop({ intervalMs = pollMs, autoDeliver = true } = {}) {
    if (timer || heartbeat || stopped) return () => {}
    const every = Number.isFinite(intervalMs) && intervalMs > 0 ? intervalMs : pollMs
    const warnOnce = (error) => {
      const reason = error.code || messageOf(error)
      if (reason !== lastLeaseWarning) log(`通信实例运行暂缓：${reason}`)
      lastLeaseWarning = reason
    }
    if (autoDeliver || host.codexWake) {
      timer = setInterval(() => {
        if (inFlight) return
        inFlight = tick({ autoDeliver }).then(() => { lastLeaseWarning = null }).catch(warnOnce).finally(() => { inFlight = null })
      }, every)
      timer.unref?.()
    }
    if (managedInstance) {
      heartbeat = setInterval(() => { void ensureOwnership().catch(warnOnce) }, 1000)
      heartbeat.unref?.()
    }
    return stopLoop
  }

  function stopLoop() {
    if (timer) {
      clearInterval(timer)
      timer = null
    }
    if (heartbeat) {
      clearInterval(heartbeat)
      heartbeat = null
    }
    if (managedInstance) {
      if (stopped) return
      stopped = true
      return Promise.allSettled([inFlight, managedBoot, ownership]).then(async () => {
        if (holdsLease) await transport.post('adapter.release', { actor: deliveryServiceActor() })
      }).catch((error) => log(`通信实例未主动释放，等待租约到期：${messageOf(error)}`))
    }
    try {
      book.save()
    } catch {
      /* 保存失败已在 journal 内部记过 */
    }
  }

  return {
    instance,
    generation,
    journal: book,
    delivery,
    ensureRegistered,
    send,
    publishWorkEvent,
    manageTaskDependency,
    changeWorkEventDisclosure,
    directory,
    managePostLinks,
    messages,
    ack,
    createEventHook,
    revokeEventHook,
    openQuestionRequest,
    getQuestionRequest,
    waitQuestionRequest,
    cancelQuestionRequest,
    listRequests,
    answerRequest,
    resolveApprovalSettings: ({ exec }) => postApproval(exec, 'approval.settings', {}),
    reviewNativeRequest,
    listApprovals,
    decideApproval,
    tick,
    boot,
    startLoop,
    stop: stopLoop,
    // 仅测试/诊断：证明“宿主消息 id 是可复算的，且与业务 id 分离”。
    hostMessageIdFor,
    buildHostMessage,
    normalizeJob,
  }
}
