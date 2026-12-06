import { fail } from './errors.js'

export function readableEventProjects(grants) {
  return [...new Set([...(Array.isArray(grants?.projects) ? grants.projects : []),
    ...(Array.isArray(grants?.manageProjects) ? grants.manageProjects : [])])]
}

function calendarDay(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    // The kernel journal is partitioned by the host's local calendar day.
    const date = new Date(`${value}T12:00:00`)
    const [year, month, day] = value.split('-').map(Number)
    if (date.getFullYear() === year && date.getMonth() + 1 === month && date.getDate() === day) return date
  }
  fail('invalid-event-date', 400, '请提供有效的本机日期（YYYY-MM-DD）')
}

export function authorizedScope(scope, grants) {
  if (scope?.layer === 'project' && typeof scope.project === 'string' && scope.project.trim()) {
    const project = scope.project.trim()
    if (readableEventProjects(grants).includes(project)) return { layer: 'project', project }
  } else if (scope?.layer === 'system' && scope.project == null) {
    if (grants?.system === true || grants?.manageSystem === true) return { layer: 'system' }
  } else {
    fail('invalid-event-scope', 400, '请选择项目事件流或体系事件流')
  }
  fail('event-scope-denied', 403, '无权查询这个事件流')
}

/** The caller passes grants from a trusted backend context, separate from filters. */
export function eventQueryOf(input, grants) {
  return { scope: authorizedScope(input?.scope, grants), ...eventPageOf(input) }
}

export function eventPageOf(input) {
  const day = calendarDay(input?.date)
  const limit = input?.limit ?? 20
  const before = input?.before ?? null
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('invalid-event-limit', 400, '每页事件数必须是 1 到 100 的整数')
  if (before !== null && (typeof before !== 'string' || !/^evt_[a-f0-9]{24}$/.test(before))) {
    fail('invalid-event-cursor', 400, '事件游标无效')
  }
  return { day, limit, before }
}

export function eventFeedScope(scope, grants) {
  if (scope?.layer !== 'workspace' || scope.project != null) {
    const selected = authorizedScope(scope, grants)
    return { scope: selected, projects: selected.project ? [selected.project] : [], system: selected.layer === 'system' }
  }
  if (grants?.workspace !== true) fail('event-scope-denied', 403, '无权查询整个体系的事件流')
  return { scope: { layer: 'workspace' }, projects: readableEventProjects(grants), system: grants.system === true || grants.manageSystem === true }
}
