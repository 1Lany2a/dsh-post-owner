import { fail } from './errors.js'
import { authorizedScope, readableEventProjects } from './event-query.js'

const EVENT_ID = /^evt_[a-f0-9]{24}$/
const MESSAGE_ID = /^msg_[a-f0-9]{24}$/
const DELIVERY_ID = /^dly_[a-f0-9]{24}$/
const eventDeliveryFilter = `kind='event' AND json_valid(data) AND json_extract(data, '$.notification.eventId')=?
  AND scope_layer=? AND scope_project IS ?`

export const WORK_EVENT_TRACE_SCHEMA = `
  CREATE TABLE IF NOT EXISTS work_event_message_sources (
    event_id TEXT PRIMARY KEY REFERENCES work_events(id),
    message_id TEXT NOT NULL REFERENCES messages(id)
  );
  CREATE INDEX IF NOT EXISTS work_event_message_sources_message ON work_event_message_sources(message_id, event_id);
  CREATE INDEX IF NOT EXISTS task_waits_trace_event ON task_waits(ready_event) WHERE ready_event IS NOT NULL;
  CREATE INDEX IF NOT EXISTS deliveries_event_trace
    ON deliveries(json_extract(data, '$.notification.eventId'), scope_layer, scope_project, created DESC, id DESC)
    WHERE kind='event' AND json_valid(data);
`

const recordedAt = (value) => new Date(value).toISOString()

function objectId(value, pattern, reason) {
  if (typeof value !== 'string' || !pattern.test(value)) fail(reason, 400)
  return value
}

function pageOf(input, pattern) {
  const limit = input?.limit ?? 20
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('invalid-trace-limit', 400)
  const before = input?.before == null ? null : objectId(input.before, pattern, 'invalid-trace-cursor')
  return { limit, before }
}

export function createWorkEventTrace({ one, all, receiptEvidenceKinds }) {
  function findEvent(eventId, scope) {
    const row = scope.layer === 'system'
      ? one('SELECT envelope FROM work_event_disclosures WHERE id=? AND revoked IS NULL', eventId)
      : one('SELECT envelope FROM work_events WHERE id=? AND project=?', eventId, scope.project)
    return row ? JSON.parse(row.envelope) : null
  }

  function eventOf(input, grants) {
    const scope = authorizedScope(input?.scope, grants)
    const eventId = objectId(input?.eventId, EVENT_ID, 'invalid-event-id')
    const event = findEvent(eventId, scope)
    if (!event) fail('event-not-found', 404, '在授权的工作事件流中找不到此事件')
    return { scope, event }
  }

  function queryRelations(input, grants) {
    const { scope, event } = eventOf(input, grants)
    const { eventId, eventType, source, payload } = event
    const task = payload.taskId ? { taskId: payload.taskId, ...(scope.layer === 'project' && { postId: source.postId }) } : null
    const result = { ok: true, scope, eventId, task }
    if (scope.layer === 'system') {
      return { ...result, sourceEvent: { eventId: source.eventId, scope: { layer: 'project', project: source.project } } }
    }

    const message = one('SELECT message_id FROM work_event_message_sources WHERE event_id=?', eventId)
    if (message) result.sourceMessageId = message.message_id
    if (eventType === 'task.verified') result.completionEventId = payload.completionEventId
    if (eventType === 'artifact.ready') result.artifact = { artifactId: payload.artifactId, version: payload.version }
    if (eventType === 'task.ready') {
      const wait = one('SELECT id FROM task_waits WHERE project=? AND ready_event=?', scope.project, eventId)
      if (wait) {
        const requirements = all(`SELECT a.artifact_id, a.version, a.ready_event FROM task_wait_requirements r
          JOIN artifacts a ON a.id=r.artifact WHERE r.wait_id=? AND a.project=? ORDER BY a.artifact_id, a.version`, wait.id, scope.project)
        result.dependency = {
          waitId: wait.id,
          requirements: requirements.map((row) => ({ artifactId: row.artifact_id, version: row.version, readyEventId: row.ready_event })),
        }
      }
    }
    if (grants?.system === true) {
      const disclosure = one('SELECT id FROM work_event_disclosures WHERE source_event_id=? AND revoked IS NULL', eventId)
      if (disclosure) result.disclosureId = disclosure.id
    }
    return result
  }

  function queryNotifications(input, grants) {
    const scope = authorizedScope(input?.scope, grants)
    const eventId = objectId(input?.eventId, EVENT_ID, 'invalid-event-id')
    const { limit, before } = pageOf(input, DELIVERY_ID)
    const keys = [eventId, scope.layer, scope.project ?? null]
    const event = findEvent(eventId, scope)
    // A receiving project may inspect its own forwarded jobs by disclosure ID while the disclosure is active.
    const forwarded = !event && scope.layer === 'project' && one(`SELECT 1 FROM deliveries
      WHERE ${eventDeliveryFilter} AND disclosure_id=? AND EXISTS (
        SELECT 1 FROM work_event_disclosures WHERE id=? AND revoked IS NULL) LIMIT 1`, ...keys, eventId, eventId)
    if (!event && !forwarded) fail('event-not-found', 404, '在授权的工作事件流中找不到此事件')
    const cursor = before && one(`SELECT created, id FROM deliveries WHERE ${eventDeliveryFilter} AND id=?`, ...keys, before)
    if (before && !cursor) fail('invalid-trace-cursor', 400, '通知游标不属于该事件和范围')
    const rows = all(`SELECT id, sender_post, target_post, state, policy, attempts, created, updated, evidence, data
      FROM deliveries WHERE ${eventDeliveryFilter} AND (? IS NULL OR (created,id)<(?,?))
      ORDER BY created DESC, id DESC LIMIT ?`, ...keys, cursor?.created ?? null, cursor?.created ?? null, before, limit + 1)
    const notifications = rows.slice(0, limit).map((row) => {

      const { notification: info, forwardingPostId } = JSON.parse(row.data)
      let kind = null
      if (row.evidence) {
        try { kind = JSON.parse(row.evidence)?.last?.value?.kind ?? null } catch { /* Old rows may lack structured evidence. */ }
      }
      return {
        notificationId: info.notificationId, deliveryId: row.id, targetPostId: row.target_post,
        hookId: info.hookId ?? null, waitId: info.dependency?.waitId ?? null,
        stage: info.stage ?? (info.oversight ? 'project-main' : 'project'), content: info.content,
        state: row.state, policy: row.policy, attempts: row.attempts,
        sourcePostId: scope.layer === 'project' ? (info.stage === 'forwarded' ? forwardingPostId ?? null : row.sender_post ?? null) : null,
        createdAt: recordedAt(row.created), updatedAt: recordedAt(row.updated), evidenceKind: receiptEvidenceKinds.has(kind) ? kind : null,
      }
    })
    return { ok: true, scope, eventId, notifications, nextCursor: rows.length > limit ? notifications.at(-1).deliveryId : null }
  }

  function queryMessageEvents(input, grants) {
    const messageId = objectId(input?.messageId, MESSAGE_ID, 'invalid-message-id')
    const { limit, before } = pageOf(input, EVENT_ID)
    const message = one("SELECT scope_project FROM messages WHERE id=? AND scope_layer='project' AND target_type='post'", messageId)
    if (!message || !readableEventProjects(grants).includes(message.scope_project)) {
      fail('message-not-found', 404, '在授权范围内找不到可查询关联的岗位消息')
    }
    const cursor = before && one(`SELECT e.position FROM work_event_message_sources l JOIN work_events e ON e.id=l.event_id
      WHERE l.message_id=? AND e.project=? AND e.id=?`, messageId, message.scope_project, before)
    if (before && !cursor) fail('invalid-trace-cursor', 400, '事件游标不属于该消息')
    const position = cursor?.position ?? null
    const rows = all(`SELECT e.envelope FROM work_event_message_sources l JOIN work_events e ON e.id=l.event_id
      WHERE l.message_id=? AND e.project=? AND (? IS NULL OR e.position<?) ORDER BY e.position DESC LIMIT ?`,
    messageId, message.scope_project, position, position, limit + 1)
    const events = rows.slice(0, limit).map((row) => {
      const { eventId, eventType, source, payload, recordedAt } = JSON.parse(row.envelope)
      return { eventId, eventType, postId: source.postId, taskId: payload.taskId, recordedAt }
    })
    return { ok: true, scope: { layer: 'project', project: message.scope_project }, messageId, events,
      nextCursor: rows.length > limit ? events.at(-1).eventId : null }
  }

  return {
    get: (input, grants) => ({ ok: true, ...eventOf(input, grants) }),
    queryRelations,
    queryNotifications,
    queryMessageEvents,
  }
}
