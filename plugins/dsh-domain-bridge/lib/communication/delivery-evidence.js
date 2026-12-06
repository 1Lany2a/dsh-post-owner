import { createHash } from 'node:crypto'
import { fail } from './errors.js'

export function hostMessageIdFor(messageId, attemptId) {
  const digest = createHash('sha256').update(`${messageId}\n${attemptId || ''}`).digest('hex')
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-5${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`
}

export function hostNotificationIdFor(notificationId, attemptId) {
  return hostMessageIdFor(`ntf:${notificationId}`, attemptId)
}

export function hostRequestIdFor(requestId, attemptId) {
  return hostMessageIdFor(`req:${requestId}`, attemptId)
}

export function expectedHostMessageId(job) {
  if (job.kind === 'event') return hostNotificationIdFor(job.notificationId, job.attemptId)
  if (job.kind === 'request') return hostRequestIdFor(job.requestId, job.attemptId)
  return hostMessageIdFor(job.messageId, job.attemptId)
}

export function requireDeliveryEvidence(state, evidence, expectedId) {
  if (state === 'visible' && (evidence?.kind !== 'session-log' || evidence.hostMessageId !== expectedId ||
      evidence.matchedBy !== 'host-message-id' ||
      (evidence.seq != null && (!Number.isSafeInteger(evidence.seq) || evidence.seq < 0)))) {
    fail('invalid-delivery-evidence', 400, '会话可见需要当前投递尝试的原生会话日志证据')
  }
  if (state === 'delivered' && (evidence?.kind !== 'host-call' || evidence.hostMessageId !== expectedId ||
      !['followup', 'inject', 'steer'].includes(evidence.mode))) {
    fail('invalid-delivery-evidence', 400, '宿主接受需要当前投递尝试的原生调用回执')
  }
}
