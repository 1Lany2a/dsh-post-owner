/**
 * DSH 通信适配器 · 身份、消息形状、地址与证据匹配（纯函数，无 I/O）。
 *
 * 本模块只做三件事，且**只在这一处**做：
 *   ① 把宿主执行上下文（`exec`）翻成 `{sessionId, cwd}`——身份只认 `exec.agent.id`；
 *   ② 生成交给宿主的消息（稳定业务 ID + 真实来源 + 首行 `[msg:<id>]`）；
 *   ③ 从会话事件里找“这条消息已经进入上下文”的可见证据。
 *
 * 纪律：
 *   · 工具参数里没有 `session` / `from` / `caller`；这里也**不读**这些字段（见 assertNoIdentityArgs）。
 *   · `sessionController.prompt` 会把来源记成 `user`；首轮普通岗位消息**不用**它（见适配器注释）。
 *   · `[msg:<id>]` 是业务去重键；宿主消息 id 每次尝试不同，避免重投时撞 id。
 */

import { createHash } from 'node:crypto'

import { PLUGIN } from '../../../core/shared.js'

/** 契约 §6.1：发送策略（默认 queue）。 */
export const POLICIES = ['queue', 'wake', 'inject', 'steer', 'auto']
/** 契约 §6.1：交流意图；不决定唤醒方式。 */
export const INTENTS = ['task', 'context', 'correct', 'question', 'notice']
/** 首轮不允许出现在工具参数/请求体里的身份字段（§6.1 末条）。 */
export const IDENTITY_ARG_NAMES = ['session', 'sessionId', 'from', 'caller', 'principal', 'actor', 'worker']

const MAX_TEXT = 32_000
const SESSION_ID = /^(session-|sess-|codex-)[A-Za-z0-9-]+$/

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

/** 宿主执行上下文 → 会话身份。只认 `exec.agent.id`；拿不到就回 null，绝不编一个。 */
export function resolveSessionIdentity(exec) {
  const agent = exec && exec.agent ? exec.agent : null
  const sessionId = textOf(agent && agent.id)
  if (!sessionId) return null
  const headerCwd = textOf(agent && agent.session && agent.session.header ? agent.session.header.cwd : '')
  const cwd = textOf(agent && agent.cwd) || headerCwd || ''
  return { sessionId, cwd }
}

/** 身份参数审计：适配器忽略它们；测试用它证明 schema 与实现都没有身份入口。 */
export function identityArgsOf(args) {
  if (!args || typeof args !== 'object') return []
  return IDENTITY_ARG_NAMES.filter((name) => Object.prototype.hasOwnProperty.call(args, name))
}

/** 地址串 → 契约地址。岗位写 `项目:岗位`；会话写 `session-…` / `sess-…`。 */
export function addressOf(raw) {
  const id = textOf(raw)
  if (!id) return null
  if (SESSION_ID.test(id)) return { type: 'session', id }
  // 岗位地址必须带项目前缀；裸名首轮不接受（契约 §5.1：跨项目重名必须写全）。
  if (!id.includes(':')) return null
  const parts = id.split(':')
  if (parts.length !== 2) return null
  const [project, name] = parts
  if (!textOf(project) || !textOf(name)) return null
  return { type: 'post', id }
}

/** 发送参数的本地校验；返回 `{ok:false, reason, detail}` 时不发任何请求。 */
export function validateSendInput(input) {
  const text = textOf(input && input.text)
  if (!text) return { ok: false, reason: 'empty-text' }
  if (text.length > MAX_TEXT) return { ok: false, reason: 'text-too-long', detail: { limit: MAX_TEXT } }
  const target = addressOf(input && input.target)
  if (!target) return { ok: false, reason: 'invalid-target' }
  const intent = textOf(input && input.intent).toLowerCase() || 'task'
  if (!INTENTS.includes(intent)) return { ok: false, reason: 'invalid-intent', detail: { allowed: INTENTS } }
  const policy = textOf(input && input.policy).toLowerCase() || 'queue'
  if (!POLICIES.includes(policy)) return { ok: false, reason: 'invalid-policy', detail: { allowed: POLICIES } }
  if (policy === 'steer' && intent !== 'correct') return { ok: false, reason: 'steer-requires-correct' }
  return { ok: true, target, text, intent, policy }
}

/**
 * 宿主消息 id：同一 `(messageId, attemptId)` 必然得到同一个 UUID 形状，重投时每次尝试不同。
 * 为什么不用业务 messageId 直接当宿主 id：宿主可能对重复 id 有自己的处理；`[msg:<id>]` 才是去重键。
 */
export function hostMessageIdFor(messageId, attemptId) {
  const digest = createHash('sha256').update(`${messageId}\n${attemptId || ''}`).digest('hex')
  const s = digest.slice(0, 32)
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-5${s.slice(13, 16)}-a${s.slice(17, 20)}-${s.slice(20, 32)}`
}

/** 正文首行必须带 `[msg:<id>]`（契约 §8.4）。 */
export function buildMessageText({ messageId, text, senderSessionId, senderPostId, replyTo, routing, forwardOfMessageId }) {
  const from = senderPostId ? `岗位 ${senderPostId}` : `会话 ${senderSessionId}`
  const reply = replyTo || senderSessionId
  return [
    `[msg:${messageId}] 来自 ${from}`,
    ...(routing?.mode === 'via-project-main' ? [
      `原收件地址 ${routing.intendedTarget.id}。请项目主岗判断是否转投。转投时用 comm_send，target=${routing.intendedTarget.id}，forwardOfMessageId=${messageId}。`,
    ] : []),
    ...(forwardOfMessageId ? [`项目主岗转投，原消息 ${forwardOfMessageId}。`] : []),
    textOf(text),
    '',
    `（回复请用 comm_ack 确认；需要回信请用 comm_send，target=${reply}）`,
  ].join('\n')
}

/**
 * 交给宿主的 v4 UserMessage。形状必须完整（id/role/content/source）：
 * 宿主在会话重新加载时会校验消息身份，缺字段会让整条会话打不开（见 messaging.js 的 v4 警告）。
 * `source.kind` 用插件真实名字，不能是 `'plugin'`，也不冒充 `user`。
 */
export function buildHostMessage({ messageId, attemptId, text, senderSessionId, senderPostId, replyTo, routing, forwardOfMessageId }) {
  return {
    id: hostMessageIdFor(messageId, attemptId),
    role: 'user',
    content: [{ type: 'text', text: buildMessageText({ messageId, text, senderSessionId, senderPostId, replyTo, routing, forwardOfMessageId }) }],
    source: { kind: PLUGIN, senderSessionId: senderSessionId || null },
  }
}

function eventList(events) {
  const list = Array.isArray(events) ? events : []
  return list.map((row) => (row && row.event ? row.event : row)).filter((row) => row && typeof row === 'object')
}

/**
 * 在会话事件里找“同一条消息进入了上下文”的证据。
 * `user/message` 的 data 就是 UserMessage；优先匹配宿主 id，其次匹配 `[msg:<id>]` 标记。
 */
export function findMessageEvidence(events, { hostMessageId, messageId }) {
  const marker = `[msg:${messageId}]`
  for (const event of eventList(events)) {
    if (event.type !== 'user/message') continue
    const data = event.data || {}
    if (hostMessageId && data.id === hostMessageId) {
      return { seq: event.seq ?? null, at: event.time ?? null, matchedBy: 'message-id' }
    }
    const blocks = Array.isArray(data.content) ? data.content : []
    const text = blocks.filter((block) => block && block.type === 'text').map((block) => String(block.text ?? '')).join('\n')
    if (messageId && text.includes(marker)) {
      return { seq: event.seq ?? null, at: event.time ?? null, matchedBy: 'marker' }
    }
  }
  return null
}

/** 投递策略 → 宿主投递档。auto 由适配器先用宿主观察判档（见 delivery.js）。 */
const NOTIFICATION_MARKER = /^\[ntf:([^\]]+)\]/

export function notificationOf(job) {
  const n = job && job.notification && typeof job.notification === 'object' ? job.notification : null
  if (!n) return null
  return {
    notificationId: textOf(n.notificationId || n.id),
    eventId: textOf(n.eventId),
    hookId: textOf(n.hookId),
    eventType: textOf(n.eventType),
    disclosureId: textOf(n.disclosureId),
    stage: textOf(n.stage),
    sourceProject: textOf(n.sourceProject),
    taskId: textOf(n.taskId),
    occurredAt: textOf(n.occurredAt),
    content: textOf(n.content).toLowerCase() || 'summary',
    revoked: n.revoked === true || n.revokedAt !== undefined && n.revokedAt !== null,
    stageAllowed: n.stageAllowed === false ? false : true,
    body: n.body && typeof n.body === 'object' ? n.body : null,
    ...(Array.isArray(n.oversight?.directPostIds) ? { oversight: { directPostIds: n.oversight.directPostIds.map(textOf).filter(Boolean) } } : {}),
    ...(n.dependency?.waitId && Array.isArray(n.dependency.requirements) ? {
      dependency: {
        waitId: textOf(n.dependency.waitId),
        requirements: n.dependency.requirements.map((item) => ({ artifactId: textOf(item?.artifactId), version: textOf(item?.version) })),
      },
    } : {}),
  }
}

export function hostNotificationIdFor(notificationId, attemptId) {
  return hostMessageIdFor(`ntf:${notificationId}`, attemptId)
}

/** Metadata-only summary; body fields only when the core granted body content. */
export function buildNotificationText({ notification, replyTo }) {
  const n = notification || {}
  const lines = [`[ntf:${n.notificationId}] 来自 事件 ${n.eventType || 'unknown'}`]
  const task = n.taskId ? ` task=${n.taskId}` : ''
  lines.push(`project=${n.sourceProject || ''}${task} hook=${n.hookId || ''} event=${n.eventId || ''}`)
  if (n.disclosureId) lines.push(`disclosureId=${n.disclosureId} stage=${n.stage}`)
  if (n.occurredAt) lines.push(`occurredAt=${n.occurredAt}`)
  if (n.dependency) lines.push(`waitId=${n.dependency.waitId} readyArtifacts=${JSON.stringify(n.dependency.requirements)}`)
  if (n.oversight) {
    lines.push(`系统已为以下岗位安排投递：${n.oversight.directPostIds.join('、') || '无'}。`)
    lines.push('只在其他岗位需要知道时发消息。混合或网状项目可为今后同类事件建立挂钩。')
  }
  if (n.content === 'body' && n.body) {
    if (n.body.taskId) lines.push(`body.taskId=${n.body.taskId}`)
    if (n.body.summary) lines.push(`body.summary=${n.body.summary}`)
    if (n.body.artifactId) lines.push(`body.artifactId=${n.body.artifactId}`)
    if (n.body.version) lines.push(`body.version=${n.body.version}`)
  }
  if (replyTo) lines.push(`（事件通知；回信请用 comm_send，target=${replyTo}）`)
  return lines.join('\n')
}

export function buildHostNotification({ notification, attemptId, replyTo }) {
  const n = notification || {}
  return {
    id: hostNotificationIdFor(n.notificationId, attemptId),
    role: 'user',
    content: [{ type: 'text', text: buildNotificationText({ notification: n, replyTo }) }],
    source: {
      kind: PLUGIN,
      notificationId: n.notificationId || null,
      eventId: n.eventId || null,
      hookId: n.hookId || null,
      ...(n.disclosureId ? { disclosureId: n.disclosureId, stage: n.stage } : {}),
      ...(n.dependency ? { waitId: n.dependency.waitId } : {}),
    },
  }
}

/** Visible evidence for notifications: same host id, or trusted plugin source + first-line marker. */
export function findNotificationEvidence(events, { hostMessageId, notificationId }) {
  const marker = `[ntf:${notificationId}]`
  for (const event of eventList(events)) {
    if (event.type !== 'user/message') continue
    const data = event.data || {}
    if (hostMessageId && data.id === hostMessageId) {
      return { seq: event.seq ?? null, at: event.time ?? null, matchedBy: 'notification-id' }
    }
    const source = data.source && typeof data.source === 'object' ? data.source : {}
    if (source.kind !== PLUGIN) continue
    const blocks = Array.isArray(data.content) ? data.content : []
    const text = blocks.filter((block) => block && block.type === 'text').map((block) => String(block.text ?? '')).join('\n')
    if (notificationId && text.split('\n')[0].startsWith(marker)) {
      return { seq: event.seq ?? null, at: event.time ?? null, matchedBy: 'notification-marker' }
    }
  }
  return null
}

export function requestOf(job) {
  const r = job && job.request && typeof job.request === 'object' ? job.request : null
  if (!r) return null
  return {
    requestId: textOf(r.requestId),
    project: textOf(r.project),
    sourcePostId: textOf(r.sourcePostId),
  }
}

export function hostRequestIdFor(requestId, attemptId) {
  return hostMessageIdFor(`req:${requestId}`, attemptId)
}

export function buildRequestText({ request }) {
  const r = request || {}
  return [
    `[req:${r.requestId}] 来自 岗位 ${r.sourcePostId || 'unknown'} 的原生提问请求`,
    `project=${r.project || ''} request=${r.requestId || ''}`,
    '请项目主岗用 comm_list_requests 查看问题，处理后再用 comm_answer_request 回答。',
  ].join('\n')
}

export function buildHostRequest({ request, attemptId }) {
  return {
    id: hostRequestIdFor(request.requestId, attemptId),
    role: 'user',
    content: [{ type: 'text', text: buildRequestText({ request }) }],
    source: { kind: PLUGIN, requestId: request.requestId || null },
  }
}

export function findRequestEvidence(events, { hostMessageId, requestId }) {
  const marker = `[req:${requestId}]`
  for (const event of eventList(events)) {
    if (event.type !== 'user/message') continue
    const data = event.data || {}
    if (hostMessageId && data.id === hostMessageId) {
      return { seq: event.seq ?? null, at: event.time ?? null, matchedBy: 'request-id' }
    }
    const source = data.source && typeof data.source === 'object' ? data.source : {}
    if (source.kind !== PLUGIN) continue
    const blocks = Array.isArray(data.content) ? data.content : []
    const text = blocks.filter((block) => block && block.type === 'text').map((block) => String(block.text ?? '')).join('\n')
    if (requestId && text.split('\n')[0].startsWith(marker)) {
      return { seq: event.seq ?? null, at: event.time ?? null, matchedBy: 'request-marker' }
    }
  }
  return null
}

export const POLICY_TO_MODE = {  // queue 不唤醒：只有目标**已经在跑**时才用 followup 排进下一轮；空闲目标保持排队，走 comm_messages 领取。
  queue: 'followup',
  inject: 'inject',
  wake: 'followup',
  steer: 'steer',
}

/** auto 判档：与现有插件 `resolveAutoMode` 同口径（空闲一律 followup，失败方向永不误发 steer）。 */
export function autoModeFor({ running, intent }) {
  if (!running) return 'followup'
  if (intent === 'correct') return 'steer'
  if (intent === 'context') return 'inject'
  return 'followup'
}

/** 接收回执里回给 Agent 的可见性表述：没有证据就明说 `unavailable`，不冒充。 */
export function visibilityOf(probe) {
  if (!probe) return 'unavailable'
  if (probe.visible === true) return 'visible'
  return 'unavailable'
}
