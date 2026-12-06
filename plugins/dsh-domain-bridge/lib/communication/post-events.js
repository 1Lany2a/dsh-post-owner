import { parseEventLine } from '../core/events.js'
import { isLocalActor, readEvents } from '../core/posts.js'
import { fail } from './errors.js'
import { eventFeedScope, eventPageOf } from './event-query.js'
import { readLedger } from './ledger.js'
import { stableId, textOf } from './util.js'

const LIFECYCLE_TYPES = new Map([
  ['post.opened', 'post.created'],
  ['post.create-project-main', 'post.created'],
  ['post.provision-system-post', 'post.created'],
  ['post.created', 'post.created'],
  ['post.claimed', 'post.claimed'],
  ['post.handed', 'post.handed'],
  ['post.released', 'post.released'],
  ['post.terminated', 'post.terminated'],
])

function projectEvent(row, book, projects, system) {
  const { event } = parseEventLine(row)
  const type = LIFECYCLE_TYPES.get(event?.eventType)
  if (!type || event.payload.result !== 'ok' || !Number.isFinite(Date.parse(row.ts ?? row.occurredAt))) return null

  const post = book.byId.get(event.payload.postId)
  if (!post) return null
  if (post.layer === 'system' ? !system : !projects.has(post.project)) return null
  const scope = post.layer === 'system' ? { layer: 'system' } : { layer: 'project', project: post.project }

  const { occurredAt, recordedAt, operationId } = event
  const previousOwner = textOf(event.payload.previousOwner) || null
  const newOwner = textOf(event.payload.newOwner) || null
  const prevRevision = Number.isSafeInteger(event.payload.prevRevision) ? event.payload.prevRevision : null
  const newRevision = Number.isSafeInteger(event.payload.newRevision) ? event.payload.newRevision : null
  const assignment = newOwner && (type === 'post.claimed' || type === 'post.handed')
    ? post.history?.find((entry) => entry.at === occurredAt && entry.to === newOwner && (entry.from ?? null) === previousOwner)
    : null
  const actorId = textOf(event.actor?.sessionId)

  return {
    eventId: stableId('evt_', [post.postId, type, operationId, occurredAt, prevRevision, newRevision, previousOwner, newOwner]),
    eventVersion: 1,
    eventType: type,
    occurredAt,
    recordedAt,
    scope,
    source: { kind: 'kernel', postId: post.postId, sessionId: null, tenure: textOf(assignment?.operationId) || null },
    operationId,
    actor: actorId ? { principal: { type: isLocalActor(actorId) ? 'human' : 'session', id: actorId } } : null,
    payload: {
      postId: post.postId,
      name: textOf(event.payload.postName) || post.name,
      layer: post.layer,
      project: post.project,
      previousOwner,
      newOwner,
      prevRevision,
      newRevision,
    },
  }
}

/** The caller passes grants from a trusted backend context, separate from filters. */
export function queryPostEvents(stateDir, input, grants) {
  const { scope, projects, system } = eventFeedScope(input?.scope, grants)
  const { day, limit, before } = eventPageOf(input)
  const journal = readEvents(stateDir, { date: day })
  if (!journal.ok) fail('event-journal-unreadable', 503, '岗位事件日志暂不可读')
  const book = readLedger(stateDir)
  const allowedProjects = new Set(projects)
  const events = []
  const seen = new Set()
  let cursorFound = before === null
  let nextCursor = null
  let dateTotal = 0
  for (let index = journal.entries.length - 1; index >= 0; index -= 1) {
    const event = projectEvent(journal.entries[index], book, allowedProjects, system)
    if (!event || seen.has(event.eventId)) continue
    seen.add(event.eventId)
    dateTotal++
    if (!cursorFound) {
      cursorFound = event.eventId === before
      continue
    }
    if ((input.eventType && event.eventType !== input.eventType) || (input.postId && event.source.postId !== input.postId) || input.dispatched === true) continue
    if (events.length === limit) {
      nextCursor = events.at(-1).eventId
      continue
    }
    events.push(event)
  }
  if (!cursorFound) fail('invalid-event-cursor', 400, '事件游标不在当前日期和范围内')
  return { ok: true, date: input.date, scope, events, nextCursor, totals: { dateTotal } }
}
