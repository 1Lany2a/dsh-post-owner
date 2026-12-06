import { fail } from './errors.js'
import { digestOf, requireText } from './util.js'

const stamp = (value) => value == null ? null : new Date(value).toISOString()

const resources = {
  hooks: {
    table: 'hooks', order: 'created',
    scope: (layer) => layer === 'system' ? ["scope_layer='system'", []] : ["scope_layer='project' AND project=?", ['project']],
    view: (row) => ({
      hookId: row.id, targetPostId: row.target_post, disclosureId: row.disclosure_id,
      match: { eventTypes: JSON.parse(row.event_types) }, grant: { content: row.content }, policy: row.policy,
      state: row.status, createdAt: stamp(row.created), revokedAt: stamp(row.revoked),
    }),
  },
  disclosures: {
    table: 'work_event_disclosures', order: 'recorded',
    scope: (layer) => layer === 'system' ? ['1=1', []] : ['source_project=?', ['project']],
    view: (row) => {
      const data = JSON.parse(row.envelope)
      return { disclosureId: row.id, sourceEventId: row.source_event_id, sourceProject: row.source_project,
        eventType: data.eventType, fields: data.fields, state: row.revoked == null ? 'active' : 'revoked',
        recordedAt: stamp(row.recorded), revokedAt: stamp(row.revoked) }
    },
  },
  'task-waits': {
    table: 'task_waits', order: 'created',
    scope: (layer) => layer === 'project' ? ['project=?', ['project']] : null,
    view: (row, all) => ({
      waitId: row.id, postId: row.post_id, taskId: row.task_id, state: row.state, reason: row.reason, policy: row.policy,
      readyEventId: row.ready_event, createdAt: stamp(row.created), updatedAt: stamp(row.updated),
      requirements: all(`SELECT a.artifact_id AS artifactId, a.version, a.ready_event AS readyEventId
        FROM task_wait_requirements r JOIN artifacts a ON r.artifact=a.id WHERE r.wait_id=?
        ORDER BY a.artifact_id,a.version`, row.id),
    }),
  },
  artifacts: {
    table: 'artifacts', order: 'registered',
    scope: (layer) => layer === 'project' ? ['project=?', ['project']] : null,
    view: (row) => ({
      recordId: row.id, artifactId: row.artifact_id, version: row.version, producerPostId: row.producer_post, taskId: row.task_id,
      state: row.ready == null ? 'registered' : 'ready', registeredAt: stamp(row.registered),
      readyAt: stamp(row.ready), readyEventId: row.ready_event,
    }),
  },
}

export function createManagementQuery({ one, all, canRead, canManage }) {
  return function query(input, grants) {
    if (!Object.hasOwn(resources, input?.resource)) fail('management-resource-not-found', 404)
    const { table, order, scope: rule, view } = resources[input.resource]
    const layer = input?.scope?.layer
    const project = input?.scope?.project
    if ((layer !== 'project' || typeof project !== 'string' || !project.trim()) && (layer !== 'system' || project != null)) {
      fail('invalid-management-scope', 400)
    }
    const scope = layer === 'project' ? { layer, project: requireText(project, 'project', 200) } : { layer }
    const range = rule(layer)
    if (!range) fail('invalid-management-scope', 400)
    if (!canRead(layer, scope.project, grants)) fail('management-scope-denied', 403)
    const [condition, parameters] = range
    const args = parameters.map((name) => scope[name])
    const canEdit = canManage(layer, scope.project, grants) && typeof grants?.actorId === 'string' && Boolean(grants.actorId.trim())
    const itemOf = (row) => ({
      ...view(row, all),
      ...(input.resource === 'hooks' ? { canRevoke: canEdit && row.status === 'active' } : {}),
      ...(input.resource === 'disclosures' ? { canRevoke: row.revoked == null && !!grants?.actorId &&
        canManage('project', row.source_project, grants) } : {}),
    })
    if (input.id !== undefined) {
      const row = one(`SELECT * FROM ${table} WHERE ${condition} AND id=?`, ...args, requireText(input.id, 'id', 200))
      if (!row) fail('management-record-not-found', 404)
      return { ok: true, scope, resource: input.resource, item: itemOf(row) }
    }
    const limit = input.limit ?? 20
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('invalid-management-limit', 400)
    const tag = digestOf({ scope, resource: input.resource }).slice(0, 24)
    let anchor = null
    if (input.before != null) {
      const [id, suffix, extra] = requireText(input.before, 'before', 300).split('.')
      if (!id || suffix !== tag || extra !== undefined) fail('invalid-management-cursor', 400)
      anchor = one(`SELECT ${order} AS timestamp,id FROM ${table} WHERE ${condition} AND id=?`, ...args, id)
      if (!anchor) fail('invalid-management-cursor', 400)
    }
    const rows = all(`SELECT * FROM ${table} WHERE ${condition}
      AND (? IS NULL OR (${order},id)<(?,?)) ORDER BY ${order} DESC,id DESC LIMIT ?`,
    ...args, anchor?.timestamp ?? null, anchor?.timestamp ?? null, anchor?.id ?? null, limit + 1)
    const page = rows.slice(0, limit)
    return { ok: true, scope, resource: input.resource, items: page.map(itemOf),
      nextCursor: rows.length > limit ? page.at(-1).id + '.' + tag : null }
  }
}
