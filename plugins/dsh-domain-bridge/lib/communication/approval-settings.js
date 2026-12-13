import { fail } from './errors.js'
import { requireText } from './util.js'

export const APPROVAL_SETTINGS_SCHEMA = `
  CREATE TABLE IF NOT EXISTS project_approval_settings (
    project TEXT PRIMARY KEY,
    questions TEXT CHECK(questions IN ('user', 'delegate', 'review')),
    sandbox TEXT CHECK(sandbox IN ('host', 'review')),
    revision INTEGER NOT NULL,
    updated_by TEXT NOT NULL
  );
`

const QUESTION_MODES = ['user', 'delegate', 'review']
const SANDBOX_MODES = ['host', 'review']

export function createApprovalSettings({ one, run, snapshot }) {
  function forProject(project) {
    const row = one('SELECT questions, sandbox, revision FROM project_approval_settings WHERE project=?', project)
    return { questions: row?.questions ?? null, sandbox: row?.sandbox ?? null, revision: row?.revision ?? 0 }
  }

  function access(input, grants, write = false) {
    const project = requireText(input?.project, 'project', 200)
    const canEdit = Array.isArray(grants?.manageProjects) && grants.manageProjects.includes(project) &&
      typeof grants.actorId === 'string' && Boolean(grants.actorId.trim())
    const canRead = Array.isArray(grants?.projects) && grants.projects.includes(project)
    if (!canEdit && (write || !canRead)) {
      fail('approval-settings-denied', 403, '无权访问该项目的审批模式')
    }
    if (!snapshot().active.some((post) => post.layer !== 'system' && post.project === project)) {
      fail('project-not-found', 404, '找不到该项目')
    }
    const current = forProject(project)
    const view = { ok: true, project, canEdit, ...current, questionModes: QUESTION_MODES, sandboxModes: SANDBOX_MODES }
    if (!write) return view

    const { questions, sandbox, expectedRevision } = input
    if ((questions !== null && !QUESTION_MODES.includes(questions)) ||
        (sandbox !== null && !SANDBOX_MODES.includes(sandbox))) {
      fail('invalid-approval-mode', 400, '请选择支持的审批模式或继承部署设置')
    }
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) fail('invalid-approval-revision', 400)
    if (expectedRevision !== current.revision) {
      fail('approval-revision-conflict', 409, '审批模式已变化，请读取最新设置', { details: view })
    }
    if (questions === current.questions && sandbox === current.sandbox) return view
    const revision = current.revision + 1
    run(`INSERT INTO project_approval_settings (project, questions, sandbox, revision, updated_by)
         VALUES (?, ?, ?, ?, ?) ON CONFLICT(project) DO UPDATE SET questions=excluded.questions,
         sandbox=excluded.sandbox, revision=excluded.revision, updated_by=excluded.updated_by`,
    project, questions, sandbox, revision, grants.actorId.trim())
    return { ...view, questions, sandbox, revision }
  }

  return { forProject, access }
}
