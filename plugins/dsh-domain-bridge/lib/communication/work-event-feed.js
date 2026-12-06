import { eventFeedScope, eventPageOf } from './event-query.js'
import { fail } from './errors.js'
import { requireText } from './util.js'

export function queryWorkEventFeed(input, grants, { one, all }) {
  const { scope, projects, system } = eventFeedScope(input?.scope, grants)
  const { day, limit, before } = eventPageOf(input)
  const start = day.setHours(0, 0, 0, 0)
  const end = day.setDate(day.getDate() + 1)
  const projectKeys = JSON.stringify(projects)
  const feed = `WITH projects AS (SELECT value AS name FROM json_each(?)), visible AS (
    SELECT id, recorded, 'project' AS layer, project, envelope FROM work_events WHERE project IN (SELECT name FROM projects)
    UNION ALL
    SELECT published.id, published.recorded, 'system', NULL, published.envelope FROM work_event_disclosures AS published
    WHERE ? AND published.revoked IS NULL
      AND NOT EXISTS(SELECT 1 FROM work_events AS original WHERE original.id=published.source_event_id
        AND original.project IN (SELECT name FROM projects))
  )`
  const range = [projectKeys, Number(system)]
  const dayClause = 'recorded>=? AND recorded<?'
  const activeCard = 'NOT EXISTS (SELECT 1 FROM work_event_archives a WHERE a.event_id=v.id)'
  const total = one(`${feed} SELECT count(*) AS n FROM visible v WHERE ${activeCard}`, ...range).n
  const dateTotal = one(`${feed} SELECT count(*) AS n FROM visible v WHERE ${activeCard} AND ${dayClause}`, ...range, start, end).n
  const clauses = [dayClause, activeCard]
  const params = [start, end]
  const sameEvent = `d.kind='event' AND json_valid(d.data) AND json_extract(d.data, '$.notification.eventId')=v.id
    AND d.scope_layer=v.layer AND d.scope_project IS v.project`
  if (input.eventType != null) {
    clauses.push("json_extract(v.envelope, '$.eventType')=?")
    params.push(requireText(input.eventType, 'eventType', 120))
  }
  if (input.postId != null) {
    const postId = requireText(input.postId, 'postId', 200)
    clauses.push(`(json_extract(v.envelope, '$.source.postId')=? OR EXISTS(SELECT 1 FROM deliveries d WHERE ${sameEvent} AND d.target_post=?))`)
    params.push(postId, postId)
  }
  const pushed = `EXISTS(SELECT 1 FROM deliveries d WHERE ${sameEvent} AND d.state IN ('delivered','visible','acknowledged'))`
  if (input.dispatched != null) {
    if (typeof input.dispatched !== 'boolean') fail('invalid-event-filter', 400)
    clauses.push(input.dispatched ? pushed : `NOT ${pushed}`)
  }

  if (before) {
    const anchor = one(`${feed} SELECT recorded,id FROM visible WHERE ${dayClause} AND id=?`, ...range, start, end, before)
    if (!anchor) fail('invalid-event-cursor', 400, '事件游标不在当前日期和授权范围内')
    clauses.push('(v.recorded,v.id)<(?,?)')
    params.push(anchor.recorded, anchor.id)
  }
  const rows = all(`${feed} SELECT v.* FROM visible v WHERE ${clauses.join(' AND ')} ORDER BY v.recorded DESC,v.id DESC LIMIT ?`,
    ...range, ...params, limit + 1)
  const page = rows.slice(0, limit)
  const byId = new Map(page.map((row) => [row.id, { hookPostIds: new Set(), dispatched: false }]))
  if (page.length) {
    const selected = page.map(({ id, layer, project }) => ({ id, layer, project }))
    const deliveries = all(`WITH selected AS (SELECT json_extract(value,'$.id') AS id,
      json_extract(value,'$.layer') AS layer,json_extract(value,'$.project') AS project FROM json_each(?))
      SELECT v.id,d.target_post,d.hook_id,d.state FROM selected v JOIN deliveries d ON ${sameEvent}`, JSON.stringify(selected))
    for (const delivery of deliveries) {
      const summary = byId.get(delivery.id)
      if (delivery.hook_id && delivery.target_post) summary.hookPostIds.add(delivery.target_post)
      if (['delivered', 'visible', 'acknowledged'].includes(delivery.state)) summary.dispatched = true
    }
  }

  return { ok: true, scope, date: input.date, totals: { total, dateTotal }, events: page.map((row) => {
    const summary = byId.get(row.id)
    return { ...JSON.parse(row.envelope), notificationSummary: { hookPostIds: [...summary.hookPostIds].sort(), dispatched: summary.dispatched } }
  }), nextCursor: rows.length > limit ? page.at(-1).id : null }
}
