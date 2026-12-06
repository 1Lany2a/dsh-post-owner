import { fail } from './errors.js'
import { requireText } from './util.js'

export const WORK_EVENT_DISCLOSURE_FIELDS = Object.freeze(['taskId', 'summary'])

export function workEventDisclosureInput(input, { revoke = false } = {}) {
  const idKey = revoke ? 'disclosureId' : 'eventId'
  const allowedKeys = revoke ? ['actor', 'operationId', idKey] : ['actor', 'operationId', idKey, 'fields']
  if (Object.keys(input ?? {}).some((key) => !allowedKeys.includes(key))) {
    fail('unsupported-disclosure-option', 400, '披露请求包含未支持的字段')
  }
  const id = typeof input?.[idKey] === 'string' ? input[idKey].trim() : ''
  if (!/^evt_[a-f0-9]{24}$/.test(id)) fail('invalid-disclosure-event-id', 400, `${idKey} 格式无效`)
  const operationId = requireText(typeof input?.operationId === 'string' ? input.operationId : null, 'operationId', 200)
  if (revoke) return { disclosureId: id, operationId }

  const fields = input?.fields === undefined ? [] : input.fields
  if (!Array.isArray(fields) || fields.some((field) => !WORK_EVENT_DISCLOSURE_FIELDS.includes(field))) {
    fail('unsupported-disclosure-field', 400, '可披露的工作事件字段为 taskId 和 summary')
  }
  return { eventId: id, operationId, fields: WORK_EVENT_DISCLOSURE_FIELDS.filter((field) => fields.includes(field)) }
}
