import { TOPOLOGIES } from './access.js'
import { fail } from './errors.js'
import { requireText } from './util.js'

export const TOPOLOGY_SETTINGS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS project_topology_settings (
    project TEXT PRIMARY KEY,
    mode TEXT CHECK(mode IN ('star', 'mesh', 'hybrid')),
    revision INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    updated_by TEXT NOT NULL
  );
`

export function createTopologySettings({ one, run, now, snapshot, deployedDefault, deployedOverride }) {
  const find = (project) => one('SELECT mode, revision, updated FROM project_topology_settings WHERE project=?', project)

  function effective(project) {
    const global = find('')
    const globalDefault = global?.mode ?? deployedDefault
    const stored = project ? find(project) : global
    const projectOverride = !project ? null : stored ? stored.mode : deployedOverride(project)
    return { stored, globalDefault, globalSource: global?.mode ? 'global' : 'deployment', projectOverride,
      effectiveMode: projectOverride ?? globalDefault,
      inheritedFrom: projectOverride ? (stored ? 'project' : 'deployment-project') : global?.mode ? 'global' : 'deployment' }
  }

  function settings(input, grants, write = false) {
    const { level, mode, expectedRevision } = input ?? {}
    if (!['global', 'project'].includes(level) || (level === 'global' && input.project != null)) {
      fail('invalid-topology-scope', 400, '请选择全局或单项目拓扑')
    }
    const project = level === 'project' ? requireText(typeof input.project === 'string' ? input.project : null, 'project', 200) : ''
    const manage = project ? Array.isArray(grants?.manageProjects) && grants.manageProjects.includes(project)
      : grants?.manageGlobal === true
    const read = manage || (project ? Array.isArray(grants?.projects) && grants.projects.includes(project) : grants?.system === true)
    const canEdit = manage && typeof grants?.actorId === 'string' && Boolean(grants.actorId.trim())
    if ((write && !canEdit) || !read) fail('topology-settings-denied', 403, '无权访问该拓扑设置')
    if (project && !snapshot().posts.some((post) => post.layer !== 'system' && post.project === project)) {
      fail('project-not-found', 404, '找不到该项目')
    }
    const view = () => {
      const { stored, ...resolved } = effective(project)
      return { ok: true, level, project: project || null, ...resolved, configuredMode: stored?.mode ?? null,
        revision: stored?.revision ?? 0, updatedAt: stored ? new Date(stored.updated).toISOString() : null,
        allowedModes: [...TOPOLOGIES], canEdit }
    }
    if (!write) return view()
    if (mode !== null && !TOPOLOGIES.includes(mode)) fail('invalid-topology-mode', 400, '请选择支持的拓扑或清除覆盖')
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) fail('invalid-topology-revision', 400)
    const current = view()
    if (current.revision !== expectedRevision) fail('topology-revision-conflict', 409, '拓扑配置已变化，请读取最新版本', { details: current })
    if (mode === current.configuredMode && !(project && current.inheritedFrom === 'deployment-project')) return current
    run(`INSERT INTO project_topology_settings(project, mode, revision, updated, updated_by) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project) DO UPDATE SET mode=excluded.mode, revision=excluded.revision, updated=excluded.updated,
         updated_by=excluded.updated_by`, project, mode, current.revision + 1, now(), grants.actorId.trim())
    return view()
  }

  return { modeOf: (project) => effective(project).effectiveMode, settings }
}
