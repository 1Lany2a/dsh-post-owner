import { fail } from './errors.js'
import { requireText } from './util.js'

export const WORK_EVENT_TYPES = Object.freeze(['task.started', 'task.progressed', 'task.blocked', 'task.completed'])
export const HOOK_EVENT_TYPES = Object.freeze([...WORK_EVENT_TYPES, 'artifact.ready', 'task.ready', 'task.verified'])
export const MAX_WORK_SUMMARY = 4_000

export function workEventInput(input) {
  const { eventType, taskId, summary, operationId, sourceMessageId } = input ?? {}
  if (!WORK_EVENT_TYPES.includes(eventType)) {
    fail('invalid-work-event-type', 400, '请提交任务开始、进展、受阻或完成声明')
  }
  if (sourceMessageId !== undefined && (typeof sourceMessageId !== 'string' || !/^msg_[a-f0-9]{24}$/.test(sourceMessageId))) {
    fail('invalid-source-message-id', 400, '来源消息 ID 必须是通信服务分配的 messageId')
  }
  return {
    eventType,
    taskId: requireText(typeof taskId === 'string' ? taskId : null, 'taskId', 200),
    summary: requireText(typeof summary === 'string' ? summary : null, 'summary', MAX_WORK_SUMMARY),
    operationId: requireText(typeof operationId === 'string' ? operationId : null, 'operationId', 200),
    ...(sourceMessageId === undefined ? {} : { sourceMessageId }),
  }
}
