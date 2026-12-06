import { randomUUID } from 'node:crypto'
import { fail } from './errors.js'
import { digestOf } from './util.js'

export const USER_ACTIVITY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS communication_activity (
    sequence INTEGER PRIMARY KEY AUTOINCREMENT,
    version TEXT NOT NULL UNIQUE,
    scope_layer TEXT NOT NULL,
    scope_project TEXT,
    recorded INTEGER NOT NULL,
    payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS communication_activity_scope
    ON communication_activity(scope_layer, scope_project, sequence);
`

export function createUserActivity({ one, all, run, readScope, canManage }) {
  function append(scope, recorded, payload) {
    run(`INSERT INTO communication_activity(version, scope_layer, scope_project, recorded, payload) VALUES (?, ?, ?, ?, ?)`,
      randomUUID(), scope.layer, scope.project ?? null, recorded, JSON.stringify(payload))
  }

  function list(input, grants) {
    const range = readScope(input, grants)
    const { scope, projects, includeSystem } = range
    const limit = input?.limit ?? 100
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 300) fail('invalid-activity-limit', 400)
    const allowed = `((scope_layer='project' AND scope_project IN (SELECT value FROM json_each(?))) OR (scope_layer='system' AND ?))`
    const args = [JSON.stringify(projects), Number(includeSystem)]
    const epoch = one("SELECT value FROM meta WHERE key='user-activity-epoch'").value
    const tag = digestOf({ epoch, range }).slice(0, 24)
    const cursor = (version) => `${version ?? 'start'}.${tag}`

    if (input?.after === undefined || input.after === null) {
      const highWater = one(`SELECT version FROM communication_activity WHERE ${allowed} ORDER BY sequence DESC LIMIT 1`, ...args)
      return { ok: true, scope, baseline: true, entries: [], cursor: cursor(highWater?.version), hasMore: false }
    }
    const match = typeof input.after === 'string' && /^(start|[a-f0-9-]{36})\.([a-f0-9]{24})$/.exec(input.after)
    if (!match || match[2] !== tag) fail('activity-cursor-reset', 409, '活动游标所属的范围或实例已变化，请重新建立基线')
    const version = match[1]
    const anchor = version === 'start' ? { sequence: 0 }
      : one(`SELECT sequence FROM communication_activity WHERE version=? AND ${allowed}`, version, ...args)
    if (!anchor) fail('activity-cursor-reset', 409, '活动游标已不可用，请重新建立基线')

    const rows = all(`SELECT version, scope_layer, scope_project, recorded, payload FROM communication_activity
      WHERE sequence>? AND ${allowed} ORDER BY sequence LIMIT ?`, anchor.sequence, ...args, limit + 1)
    const entries = rows.slice(0, limit).map((row) => {
      const { receiverSessionId, ...payload } = JSON.parse(row.payload)
      const manage = canManage(row.scope_layer, row.scope_project, grants) && typeof grants?.actorId === 'string' && Boolean(grants.actorId.trim())
      return { version: row.version, scope: row.scope_project ? { layer: row.scope_layer, project: row.scope_project } : { layer: row.scope_layer },
        recordedAt: new Date(row.recorded).toISOString(), ...payload, ...(receiverSessionId && manage ? { receiverSessionId } : {}) }
    })
    return { ok: true, scope, baseline: false, entries, cursor: cursor(entries.at(-1)?.version ?? version), hasMore: rows.length > limit }
  }

  return { append, list }
}
