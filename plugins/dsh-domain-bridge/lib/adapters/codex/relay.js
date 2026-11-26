import { randomUUID } from 'node:crypto'
import { readBook } from '../../core/posts.js'
import { claimInboxDelivery, INBOX_DELIVERED, INBOX_FAILED, updateInboxStatus } from '../dsh/messaging.js'
import { connectAppServer } from './app-server.js'
import { boundCodexPost, pendingRelayMessages, queueRelayMessage, readRelayBinding, resolveRelayDelivery } from './relay-store.js'

const SEND = 'dsh_relay_send'
const ACK = 'dsh_relay_ack'
export const relayTools = [
  {
    name: SEND,
    description: '按岗位发送消息给当前已绑定的 DSH 协作岗位。响应为入队回执，同号重试沿用 operationId。',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['postId', 'message', 'operationId'],
      properties: { postId: { type: 'string' }, message: { type: 'string' }, operationId: { type: 'string' } },
    },
  },
  {
    name: ACK,
    description: '确认已收到本回合的 DSH 岗位消息。提供消息标识，回执只表示收到。',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['messageId'],
      properties: { messageId: { type: 'string' } },
    },
  },
]

export async function openCodexRelay({ stateDir, cwd, executable, connect = connectAppServer }) {
  const binding = readRelayBinding(stateDir)
  if (!binding || !boundCodexPost(readBook(stateDir).book, binding)) throw new Error('No current Codex relay binding')
  let running = false
  let incoming = null
  const connection = await connect({ cwd, executable, handleToolCall })

  function activeBinding() {
    const current = readRelayBinding(stateDir)
    return current?.threadId === binding.threadId && current.actorId === binding.actorId && current.postId === binding.postId
      ? current : null
  }

  function handleToolCall(call) {
    const current = activeBinding()
    if (!running || !current || call.threadId !== binding.threadId) return { ok: false, reason: 'relay-thread-not-authorized' }
    if (call.tool === SEND) return queueRelayMessage(stateDir, current, 'codex', {
      targetPostId: call.arguments?.postId, senderId: binding.actorId,
      message: call.arguments?.message, operationId: call.arguments?.operationId,
    })
    if (call.tool === ACK && incoming?.messageId === call.arguments?.messageId) {
      if (typeof call.turnId !== 'string' || !call.turnId || call.turnId !== incoming.turnId) {
        return { ok: false, reason: 'relay-turn-not-current' }
      }
      if (!incoming.receipt) {
        // A successful tool result must survive a disconnect before turn/completed.
        const at = new Date().toISOString()
        const fields = {
          deliveredAt: at, acknowledgedAt: at, deliveryThreadId: binding.threadId,
          deliveryTurnId: call.turnId, deliveryRevision: incoming.revision,
        }
        const saved = updateInboxStatus(stateDir, binding.postId, incoming.messageId, INBOX_DELIVERED, fields, incoming.claim)
        if (!saved.ok) return { ok: false, reason: 'relay-ack-not-persisted' }
        incoming.receipt = { messageId: incoming.messageId, status: INBOX_DELIVERED, ...fields }
      }
      return { ok: true, messageId: incoming.messageId }
    }
    return { ok: false, reason: 'relay-message-not-current' }
  }

  try {
    const { thread } = await connection.request('thread/resume', { threadId: binding.threadId, excludeTurns: true })
    if (thread.id !== binding.threadId || thread.ephemeral === true) throw new Error('Expected the bound persistent thread')
  } catch (error) {
    await connection.close()
    throw error
  }

  async function runTurn(text, onStarted) {
    if (running || !activeBinding()) throw new Error('Codex relay thread is busy or no longer bound')
    running = true
    try { return await connection.turn(binding.threadId, text, onStarted) }
    finally { running = false }
  }

  async function receiveNext(messageId) {
    if (running) return null
    const current = activeBinding()
    if (!current) throw new Error('Codex relay binding changed')
    const record = pendingRelayMessages(stateDir, binding.postId, 'codex').find((row) => !messageId || row.id === messageId)
    const claim = `codex:${randomUUID()}`
    if (!record || !claimInboxDelivery(stateDir, binding.postId, record.id, { by: claim }).ok) return null
    const target = resolveRelayDelivery(readBook(stateDir).book, current, record, 'codex')
    if (!target) {
      updateInboxStatus(stateDir, binding.postId, record.id, INBOX_FAILED, { failedReason: 'relay-post-unavailable' }, claim)
      return { messageId: record.id, status: INBOX_FAILED }
    }
    incoming = { messageId: record.id, revision: target.revision, claim }
    try {
      const turn = await runTurn(
        `【DSH 岗位消息 · ${record.relay.senderPostId}】\n消息标识 ${record.id}\n请先调用 ${ACK} 确认这条消息，再处理正文。\n\n${record.message}`,
        (turnId) => { incoming.turnId = turnId },
      )
      if (!incoming.receipt) throw new Error(`Codex receipt is unconfirmed for ${record.id}`)
      return { ...incoming.receipt, turnStatus: turn.status }
    } finally {
      // The claimed record remains available for reconciliation after an uncertain outcome.
      incoming = null
    }
  }

  return { threadId: binding.threadId, runTurn, receiveNext, close: connection.close }
}
