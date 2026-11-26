import { randomUUID } from 'node:crypto'
import { draftLeadOf, ownerDraftTarget, queueOwnerPostDraft } from '../codex/relay-store.js'
import { findPostsByName, readBook } from '../../core/posts.js'
import { checkPostName } from '../../core/primitives.js'
import { stateRoot } from '../../core/shared.js'
import { resolveRelayWakeWiring } from './codex-relay.js'
import { claimInboxDelivery, deliverToAgent, domainMessage, INBOX_DELIVERED, INBOX_FAILED, updateInboxStatus } from './messaging.js'
import { optionalService, resumeSession } from './session-factory.js'

const draftError = (code, text) => ({ ok: false, code, text })

function draftSent(lead, status) {
  const place = lead.kind === 'codex' ? '项目主的 Codex 聊天' : '项目主的 DSH 会话'
  const delivery = status === 'delivered' ? '起草请求已送达。' : '起草请求已排队。'
  return { ok: true, lead, status, text: `${delivery}在${place}查看草稿，确认后填回本表单并提交。` }
}

async function sendNativeDraft(ctx, config, dir, record) {
  const key = record.key
  const id = record.id
  const lease = 'owner-draft-' + randomUUID()
  // A native followup could have been accepted before the receipt was written.
  const claimed = claimInboxDelivery(dir, key, id, { by: lease, staleMs: Number.MAX_SAFE_INTEGER })
  if (!claimed.ok) return { status: claimed.status, reason: claimed.reason }
  const getCurrent = () => ownerDraftTarget(readBook(dir).book, record)
  const finish = (status, fields) => {
    const result = updateInboxStatus(dir, key, id, status, fields, lease)
    return result.ok ? { status, reason: fields.failedReason } : { reason: 'receipt-write-failed' }
  }

  try {
    let target = getCurrent()
    if (!target) return finish(INBOX_FAILED, { failedReason: 'project-main-changed' })
    const agents = optionalService(ctx, 'agents', (service) => typeof service?.get === 'function')
    let agent = agents?.get(target.ownerSessionId)
    if (!agent && config.autoWakeOnPostOwner !== false) {
      const wiring = await resolveRelayWakeWiring(ctx, config, target.ownerSessionId)
      const woke = await resumeSession(ctx, target.ownerSessionId, wiring, { requireWiring: true })
      if (!woke.ok) return finish(INBOX_FAILED, { failedReason: woke.reason || 'dsh-unavailable' })
      target = getCurrent()
      agent = target && agents?.get(target.ownerSessionId)
    }
    if (!agent) return finish(INBOX_FAILED, { failedReason: target ? 'dsh-unavailable' : 'project-main-changed' })
    const payload = domainMessage({ self: { id: record.from }, envelope: `【DSH 宿主用户 · 岗位草稿】\n\n${record.content}` })
    payload.id = id
    const sent = deliverToAgent(agent, 'followup', payload)
    if (!sent.ok) return finish(INBOX_FAILED, { failedReason: sent.reason })
    return finish(INBOX_DELIVERED, {
      deliveredAt: new Date().toISOString(), deliverySessionId: target.ownerSessionId, deliveryRevision: target.revision,
    })
  } catch {
    return { reason: 'delivery-unconfirmed' }
  }
}

export async function requestPostDraft(ctx, deps, { postKey, brief, operationId }) {
  const instruction = typeof brief === 'string' ? brief.trim() : ''
  if (typeof postKey !== 'string' || postKey.length > 200 || !/^[^\s:|]+:[^\s:|]+$/u.test(postKey) ||
      !instruction || instruction.length > 1000 || /[\r\n]/.test(instruction)) {
    return draftError('INVALID_DRAFT', '请输入有效的岗位名和一句不超过 1000 字的职责范围。')
  }
  const [project, name] = postKey.split(':')
  const nameError = checkPostName(name)
  if (nameError) return draftError('INVALID_DRAFT', nameError)
  const config = deps.config ?? {}
  const dir = stateRoot(config.stateDir)
  const ledger = dir && readBook(dir)
  if (!ledger?.ok) return draftError('LEDGER_UNAVAILABLE', '暂时读不到岗位账本。')
  if (findPostsByName(ledger.book, name, project).active.length > 0) {
    return draftError('POST_ALREADY_OCCUPIED', '项目里已有这个在用岗位。可以打开岗位详情修改内容。')
  }
  const lead = draftLeadOf(ledger.book, project)
  if (!lead?.ownerSessionId) return draftError('PROJECT_MAIN_UNAVAILABLE', '该项目没有在任主会话。可以先手动填写。')
  const message = [
    `请为 ${lead.project}:${name} 起草岗位内容，在这条聊天中回复以下三段，供用户审阅填回开岗表单。`,
    '岗位职责：持续负责的范围和边界。',
    '本岗长期目标：这个岗位持续要达成的结果。',
    '短期任务：当前可以执行和验证的事项。',
    '这是一份草稿。请勿开岗、修改文件、调整项目共同目标或再转交。',
    `用户描述：${instruction}`,
  ].join('\n')
  const queued = queueOwnerPostDraft(dir, ledger.book, lead, message, operationId)
  if (!queued.ok) {
    if (queued.reason === 'unsupported-project-main') return draftError('PROJECT_MAIN_UNAVAILABLE', '该主会话目前没有可用的投递方式。')
    if (queued.reason === 'operation-id-conflict') return draftError('DRAFT_CONFLICT', '该操作号已有不同的起草请求。请重新提交。')
    return draftError('DRAFT_QUEUE_UNAVAILABLE', '起草请求无法排入消息队列。')
  }
  if (!ownerDraftTarget(ledger.book, queued.record)) return draftError('PROJECT_MAIN_CHANGED', '项目主会话已更换，请重新发送起草请求。')

  const target = queued.binding
    ? { kind: 'codex', postId: lead.postId, threadId: queued.binding.threadId }
    : { kind: 'dsh', postId: lead.postId, sessionId: lead.ownerSessionId }
  if (queued.record.status === INBOX_DELIVERED) return draftSent(target, 'delivered')
  if (queued.record.status === INBOX_FAILED) return draftError('DRAFT_DELIVERY_FAILED', '上次起草请求投递失败。可以重新发送。')
  if (queued.binding) {
    deps.startCodexRelay?.()
    return draftSent(target, 'queued')
  }
  const sent = await sendNativeDraft(ctx, config, dir, queued.record)
  if (sent.status === INBOX_DELIVERED) return draftSent(target, 'delivered')
  if (sent.status === INBOX_FAILED) return draftError('DRAFT_DELIVERY_FAILED', '主会话暂不可达。打开主会话后可以重新发送。')
  return { ...draftError('DRAFT_DELIVERY_UNCONFIRMED', '暂时无法确认起草请求是否送达。请先到主会话核对。'), retryable: true }
}
