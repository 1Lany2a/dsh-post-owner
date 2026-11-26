import { createHash } from 'node:crypto'
import path from 'node:path'
import { LOCAL_ACTOR_ID, activePosts, readBook } from '../../core/posts.js'
import { resolveProjectOfPath } from '../../core/bindings.js'
import { createMemoFile, readCreateMemo, writeCreateMemo } from '../../core/handoff-create-memo.js'
import { resolveProjectFacts } from '../../core/project-facts.js'
import { readPostContext } from '../../core/post-context.js'
import { isFullSessionId, normalizeModelConfig, stateRoot, textOf } from '../../core/shared.js'
import { formatReceipt, handoffPreflight, resolveExistingSessionTarget } from './commands.js'
import {
  DANGER_PERMISSION_PRESET, FALLBACK_PERMISSION_PRESET, buildListModelsTool, getPermissionPresets,
  currentGlobalDefault, getDefaultModelService, getSessionController, getWorkspaceRegistry, optionalService,
  resolveCreatePermission,
} from './session-factory.js'

const pendingCreates = new Map()
const createTails = new Map()
const MAX_PROMPT_LENGTH = 12000
const noSignal = () => new AbortController().signal
const response = (status, body) => ({ status, body })
const fail = (status, code, text, extra) => response(status, { ok: false, code, error: text, text, ...extra })
const pathKey = (value) => {
  if (!value || !path.isAbsolute(value)) return ''
  const normalized = path.resolve(value)
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function readTarget(deps, postId, revision) {
  const dir = stateRoot(deps.config?.stateDir)
  const ledger = dir ? readBook(dir) : null
  if (!ledger?.ok) return fail(503, 'LEDGER_UNAVAILABLE', '暂时读不到岗位账本。')
  const post = ledger.book.posts[postId]
  if (!post || post.terminatedAt) return fail(404, 'POST_UNAVAILABLE', '岗位不存在或已终结。')
  if (post.revision !== revision) return fail(409, 'REVISION_CONFLICT', '岗位已更新，请刷新总览后重新选择。')
  return { dir, book: ledger.book, post }
}

async function hostRoster(ctx) {
  const registry = getWorkspaceRegistry(ctx)
  const controller = optionalService(ctx, 'sessionController', (service) => typeof service?.list === 'function')
  if (!controller || typeof registry?.list !== 'function') throw new Error('Host roster is unavailable')
  const [workspaces, result] = await Promise.all([registry.list(), controller.list({}, noSignal())])
  if (!Array.isArray(workspaces) || !Array.isArray(result?.items) || !Array.isArray(registry.archivedSessionIds)) {
    throw new Error('Host roster is unavailable')
  }
  const archived = new Set(registry.archivedSessionIds)
  const sessions = result.items.filter((row) => isFullSessionId(row?.sessionId) &&
    row.origin !== 'subagent' && row.archived !== true && row.deleted !== true &&
    !archived.has(row.sessionId))
  return { workspaces, sessions }
}

export async function resolveOwnerSessionTarget(ctx, deps, input) {
  // Older hosts have no complete roster. Keep their existing session resolver in use.
  if (!optionalService(ctx, 'sessionController', (service) => typeof service?.list === 'function')) {
    return resolveExistingSessionTarget(ctx, deps, input)
  }
  try {
    const roster = await hostRoster(ctx)
    const raw = textOf(input).toLowerCase()
    const matches = roster.sessions.filter((row) => isFullSessionId(raw)
      ? row.sessionId.toLowerCase() === raw
      : /^sess-[a-z0-9]+$/i.test(raw) && row.sessionId.toLowerCase().startsWith('session-' + raw.slice(5)))
    if (matches.length === 1) return { ok: true, id: matches[0].sessionId }
    return { ok: false, text: matches.length > 1
      ? '短号匹配了多个会话，请选择完整会话。'
      : '目标会话已归档、删除或不可办理任职。' }
  } catch {
    return { ok: false, text: '暂时读不到宿主会话列表。' }
  }
}

function workspaceFor({ dir, book, post }, { workspaces, sessions }, sessionId, workspaceId) {
  const byPath = (cwd) => workspaces.find((item) => pathKey(cwd) && pathKey(item.path) === pathKey(cwd))
  const workspaceOf = (row) => row && (workspaces.find((item) => item.sessionIds?.includes(row.sessionId)) || byPath(row.cwd))
  if (workspaceId) {
    const workspace = workspaces.find((item) => item.id === workspaceId)
    return workspace ? { workspace, cwd: workspace.path } : {}
  }
  const facts = resolveProjectFacts({ book, project: post.project, discover: false })
  const recorded = byPath(facts.root)
  if (recorded) return { workspace: recorded, cwd: recorded.path }
  const boundWorkspaces = workspaces.filter((item) => resolveProjectOfPath(book, item.path).project === post.project)
  if (boundWorkspaces.length === 1) return { workspace: boundWorkspaces[0], cwd: boundWorkspaces[0].path }
  const projectPosts = activePosts(book).filter((row) => row.project === post.project)
  const mainOwners = projectPosts.filter((row) => row.layer !== 'domain').map((row) => row.ownerSessionId)
  for (const id of [post.ownerSessionId, ...mainOwners, sessionId]) {
    const row = sessions.find((item) => item.sessionId === id)
    const workspace = workspaceOf(row)
    if (workspace) return { workspace, cwd: workspace.path }
    if (pathKey(row?.cwd)) return { workspace: null, cwd: row.cwd }
  }
  const memberOwners = new Set(projectPosts.filter((row) => row.layer === 'domain').map((row) => row.ownerSessionId))
  const locations = new Map()
  for (const row of sessions) {
    if (!memberOwners.has(row.sessionId)) continue
    const workspace = workspaceOf(row)
    const cwd = workspace?.path || row.cwd
    if (pathKey(cwd)) locations.set(pathKey(cwd), { workspace, cwd })
  }
  if (locations.size === 1) return locations.values().next().value
  // Material storage is never the working directory of a newly created session.
  const managedRoot = pathKey(path.join(dir, 'projects'))
  const root = pathKey(facts.root)
  const cwd = root && root !== managedRoot && !root.startsWith(managedRoot + path.sep) ? facts.root : null
  return { workspace: null, cwd }
}

function groupCandidates(roster, scope, all, book) {
  const assigned = new Set(activePosts(book).map((post) => post.ownerSessionId).filter(Boolean))
  const groups = new Map()
  const membership = new Map()
  const workspacesByPath = new Map()
  for (const workspace of roster.workspaces) {
    workspacesByPath.set(pathKey(workspace.path), workspace)
    for (const id of workspace.sessionIds || []) membership.set(id, workspace)
    if (all || workspace.id === scope.workspace?.id) {
      groups.set(workspace.id, { workspaceId: workspace.id, label: workspace.title || path.basename(workspace.path), sessions: [] })
    }
  }
  for (const row of roster.sessions) {
    if (assigned.has(row.sessionId)) continue
    const cwd = pathKey(row.cwd)
    const workspace = membership.get(row.sessionId) || (cwd ? workspacesByPath.get(cwd) : undefined)
    if (!all && (scope.workspace ? workspace?.id !== scope.workspace.id : (!cwd || cwd !== pathKey(scope.cwd)))) continue
    const key = workspace?.id || cwd
    if (!groups.has(key)) groups.set(key, { workspaceId: null, label: row.cwd || '未分组', sessions: [] })
    const title = textOf(row.title) || textOf(row.projections?.values?.sessionListMetadata?.title) ||
      textOf(row.projections?.values?.title) || row.sessionId
    groups.get(key).sessions.push({ id: row.sessionId, title })
  }
  return [...groups.values()].filter((group) => group.sessions.length)
}

async function listPresets(ctx) {
  const presets = optionalService(ctx, 'agentPresets', (service) =>
    typeof service?.remoteExportList === 'function' || typeof service?.list === 'function')
  const rows = typeof presets?.remoteExportList === 'function'
    ? (await presets.remoteExportList())?.presets
    : await presets?.list?.()
  return (Array.isArray(rows) ? rows : []).filter((row) => row.id && !row.broken)
    .map(({ id, name, isDefault }) => ({ id, name: name || id, isDefault: Boolean(isDefault) }))
}

function permissionChoices(ctx) {
  const service = getPermissionPresets(ctx)
  const rows = service?.catalog?.()?.options || []
  return rows.filter((row) => row.value).map((row) => ({
    id: row.value, name: row.name || row.value,
    requiresConfirmation: row.value === DANGER_PERMISSION_PRESET ||
      service.resolve(row.value)?.sandbox === DANGER_PERMISSION_PRESET,
  }))
}

function catalogModel(catalog, selection) {
  return catalog.groups?.find((group) => group.provider === selection?.provider)?.models
    .find((entry) => entry.id === selection.model)
}

function supportsEffort(model, effort) {
  return !effort || (model.reasoning && (!model.reasoningEfforts || model.reasoningEfforts.includes(effort)))
}

function suggestedPrompt({ book, post }) {
  const context = readPostContext({ book, postId: post.postId, actorSessionId: LOCAL_ACTOR_ID })
  const lead = post.ownerSessionId ? '请接任' : '请开始负责'
  const sections = [
    ['岗位职责', context.duty],
    ['项目共同目标', context.project?.sections?.['项目共同目标']],
    ['本岗长期目标', context.own?.longTerm],
    ['短期任务', context.own?.shortTasks],
    ...(post.layer === 'project' ? [['跨岗事项', context.project?.sections?.['跨岗事项']]] : []),
  ].filter(([, section]) => section?.text && !section.empty)
  return [
    `${lead} ${post.project}:${post.name}（${post.postId}）。请核对自己的任职，阅读已确认的岗位材料并继续有待推进的工作。`,
    ...sections.map(([label, section]) => `${label}：${section.text.trim()}`),
  ].join('\n\n').slice(0, MAX_PROMPT_LENGTH)
}

export async function readOwnerSessionView(ctx, deps, query) {
  const target = readTarget(deps, query.get('postId'), Number(query.get('revision')))
  if (target.status) return target
  try {
    const roster = await hostRoster(ctx)
    const scope = workspaceFor(target, roster, query.get('sessionId'))
    const workspaceLabel = scope.workspace?.title || scope.cwd || null
    if (query.get('view') === 'sessions') {
      return response(200, {
        ok: true, workspaceLabel,
        groups: groupCandidates(roster, scope, query.get('scope') === 'all', target.book),
      })
    }
    if (target.post.layer === 'system') return fail(403, 'AUTHORITY_DENIED', '请通过体系主岗的专用入口办理。')
    const controller = getSessionController(ctx)
    if (typeof controller?.prompt !== 'function' || typeof deps.defs?.create?.execute !== 'function') {
      return fail(503, 'SESSION_CREATE_UNAVAILABLE', '宿主暂时无法新建或投递会话。')
    }
    const [models, presets] = await Promise.all([
      buildListModelsTool(ctx, deps.config).execute({}, {}),
      listPresets(ctx),
    ])
    const configured = normalizeModelConfig(deps.config?.domainSessionModel)
    const configuredRow = configured && catalogModel(models, configured)
    const defaultModel = configuredRow && supportsEffort(configuredRow, configured.reasoningEffort)
      ? configured : (models.default || null)
    return response(200, {
      ok: true, workspaceLabel, workspaceId: scope.workspace?.id || null, workspaceCwd: scope.cwd || null,
      workspaces: roster.workspaces.map((item) => ({ id: item.id, label: item.title || item.path })),
      canCreate: Boolean(scope.cwd),
      modelGroups: (models.groups || []).map(({ provider, ...group }) => ({ id: provider, ...group })),
      defaultModel,
      presets, permissions: permissionChoices(ctx),
      firstPrompt: suggestedPrompt(target),
    })
  } catch {
    return fail(503, 'SESSION_OPTIONS_UNAVAILABLE', '暂时读不到宿主会话或新建选项。')
  }
}

function operationUuid(key) {
  const hash = createHash('sha256').update(key).digest('hex')
  return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`
}

function requestOptions(body) {
  const { firstPrompt, model, agentPreset, permissionPreset, workspaceId, sessionId } = body
  if (typeof firstPrompt !== 'string' || !firstPrompt.trim() || firstPrompt.length > MAX_PROMPT_LENGTH ||
      [agentPreset, permissionPreset, workspaceId, sessionId].some((s) => s != null && (typeof s !== 'string' || s.length > 200))) {
    return null
  }
  const normalized = model == null ? null : normalizeModelConfig(model)
  if (model != null && !normalized) return null
  return {
    firstPrompt, model: normalized, agentPreset: textOf(agentPreset), permissionPreset: textOf(permissionPreset),
    workspaceId: textOf(workspaceId), sessionId: textOf(sessionId), confirmDanger: body.confirmDanger === true,
  }
}

function setupFailure(sessionId, setupProblems) {
  return fail(409, 'SESSION_SETUP_FAILED',
    `会话 ${sessionId} 已创建（${setupProblems.join('、')}）。岗位归属未变，提示词未投递。`,
    { sessionId, setupProblems })
}

async function completePrompt(ctx, dir, operationId, memo, firstPrompt, receiptText) {
  const sessionId = memo.sessionId
  const base = { sessionId, assigned: true, replayed: !receiptText }
  if (memo.promptAccepted) {
    return response(200, { ok: true, ...base, promptAccepted: true, text: `会话 ${sessionId} 已就任，第一条提示词已排入。` })
  }
  const latest = readBook(dir)
  const active = latest.book?.posts[memo.postId]
  if (active?.ownerSessionId !== sessionId || active.revision !== memo.commitArgs.expectedRevision + 1) {
    return fail(409, 'TENURE_CHANGED', '任职已经变化，第一条提示词未排入。', base)
  }
  try {
    const controller = getSessionController(ctx)
    const prompt = await controller.prompt({
      sessionId, requestId: operationUuid(`prompt:${memo.ownerRequest}:${operationId}`),
      mode: 'queue', content: [{ type: 'text', text: firstPrompt }],
    }, noSignal())
    if (prompt?.accepted !== true) throw new Error('Prompt was not accepted')
  } catch {
    return fail(503, 'FIRST_PROMPT_PENDING', `会话 ${sessionId} 已就任，第一条提示词尚未确认。可用同一操作号重试。`,
      { ...base, retryable: true })
  }
  writeCreateMemo(dir, { ...memo, promptAccepted: true })
  return response(200, { ok: true, ...base, promptAccepted: true,
    text: `${receiptText ? receiptText + '\n' : ''}会话 ${sessionId} 已就任，第一条提示词已排入。` })
}

async function createAndAssign(ctx, deps, dir, body, options, ownerRequest) {
  const { action, postId, revision, operationId } = body
  let memo = readCreateMemo(dir, operationId)
  if (memo && memo.ownerRequest !== ownerRequest) return fail(409, 'OPERATION_MISMATCH', '这个操作号已经用于其他请求，请刷新后重试。')
  if (memo?.setupProblems?.length) return setupFailure(memo.sessionId, memo.setupProblems)
  if (memo?.stage === 'committed') return completePrompt(ctx, dir, operationId, memo, options.firstPrompt)
  const handoff = action === 'handoff-new'
  const primitive = deps.primitives?.[handoff ? 'handoff' : 'claim']
  const create = deps.defs?.create
  if (typeof primitive?.execute !== 'function' || typeof create?.execute !== 'function' ||
      typeof getSessionController(ctx)?.prompt !== 'function') return fail(503, 'SESSION_CREATE_UNAVAILABLE', '宿主暂时无法新建或投递会话。')
  const target = readTarget(deps, postId, revision)
  const latest = target.status && memo ? readBook(dir).book?.posts[postId] : null
  const alreadyAssigned = Boolean(latest && latest.ownerSessionId === memo.sessionId &&
    latest.revision === revision + 1 && latest.lastOperationId === operationId)
  if (target.status && !alreadyAssigned) return target
  if (!alreadyAssigned && target.post.layer === 'system') return fail(403, 'AUTHORITY_DENIED', '请通过体系主岗的专用入口办理。')
  if (!alreadyAssigned && handoff) {
    const pre = handoffPreflight(target.book, target.post, { actor: LOCAL_ACTOR_ID, toSessionId: memo?.sessionId })
    if (!pre.ok) return fail(409, pre.code, pre.text)
  }
  if (!alreadyAssigned && !handoff && target.post.ownerSessionId) return fail(409, 'POST_STAFFED', '岗位已有负责人，请走交接。')

  if (!memo) {
    const roster = await hostRoster(ctx)
    const scope = workspaceFor(target, roster, options.sessionId, options.workspaceId)
    if (!pathKey(scope.cwd)) return fail(400, 'WORKSPACE_REQUIRED', '请为新会话选一个工作区。')
    const selectedModel = options.model || normalizeModelConfig(deps.config?.domainSessionModel)
    if (selectedModel) {
      const catalog = await buildListModelsTool(ctx, deps.config).execute({}, {})
      const model = catalogModel(catalog, selectedModel)
      if (!model) return fail(400, 'INVALID_MODEL', '所选模型已不可用。')
      if (!supportsEffort(model, selectedModel.reasoningEffort)) {
        return fail(400, 'INVALID_REASONING_EFFORT', '所选模型不支持这个思考强度。')
      }
      const defaults = getDefaultModelService(ctx)
      if (!currentGlobalDefault(defaults).raw || typeof defaults?.saveSelection !== 'function') {
        return fail(503, 'MODEL_DEFAULT_UNAVAILABLE', '无法读取并恢复宿主默认模型，暂时不能为新会话应用指定模型。')
      }
    }
    if (options.agentPreset && !(await listPresets(ctx)).some((preset) => preset.id === options.agentPreset)) {
      return fail(400, 'INVALID_AGENT_PRESET', '所选 Agent 预设已不可用。')
    }
    const permission = getPermissionPresets(ctx)
    let preset = resolveCreatePermission({ permissionPreset: options.permissionPreset || undefined }, deps.config).preset
    if (!permission || typeof permission.resolve !== 'function') {
      return fail(503, 'PERMISSIONS_UNAVAILABLE', '无法确认并设置新会话的沙箱权限。')
    }
    let permissionSpec
    try {
      // Check the actual sandbox since deployments may name their own full-access presets.
      permissionSpec = preset ? permission.resolve(preset) : null
      if (!options.permissionPreset && (!preset || permissionSpec?.sandbox === DANGER_PERMISSION_PRESET)) {
        preset = FALLBACK_PERMISSION_PRESET
        permissionSpec = permission.resolve(preset)
      }
    } catch {
      return fail(400, 'INVALID_PERMISSION_PRESET', '所选沙箱权限已不可用。')
    }
    if (!preset || !permissionSpec) return fail(400, 'INVALID_PERMISSION_PRESET', '请选择可用的沙箱权限档。')
    if ((preset === DANGER_PERMISSION_PRESET || permissionSpec?.sandbox === DANGER_PERMISSION_PRESET) &&
        (!options.permissionPreset || !options.confirmDanger)) {
      return fail(400, 'CONFIRM_PERMISSION_PRESET', '全盘访问需要明确选择并确认。')
    }
    const id = `session-${operationUuid(`session:${createMemoFile(dir, operationId)}`)}`
    const post = target.post
    const created = await create.execute({
      layer: post.layer, domain: `${post.project}:${post.name}`, cwd: scope.cwd, task: options.firstPrompt,
      ...(options.model ? { model: options.model } : {}),
      ...(options.agentPreset ? { agentPreset: options.agentPreset } : {}),
      permissionPreset: preset, permissionPresetConfirm: options.confirmDanger,
    }, { agent: { id: LOCAL_ACTOR_ID }, prepareSessionId: id })
    if (created?.created !== true || !isFullSessionId(created.session?.id)) {
      return fail(409, 'SESSION_CREATE_FAILED', `没有提交任职。新会话准备失败（${created?.reason || '宿主未确认会话 ID'}）。`)
    }
    const sessionId = created.session.id
    const setupProblems = []
    if (sessionId !== id) setupProblems.push('宿主创建了与本次请求预期 ID 不同的会话')
    if (created.modelApplied?.ok === false) setupProblems.push('模型未应用')
    if (created.modelApplied?.globalDefault?.error) setupProblems.push('未确认已恢复宿主默认模型')
    if (created.permission?.ok !== true) setupProblems.push('沙箱权限未应用')
    if (options.agentPreset && created.session.agentPreset !== options.agentPreset) setupProblems.push('Agent 预设未应用')
    if (scope.workspace && created.session.attachedToWorkspace !== true) setupProblems.push('工作区未关联')
    const written = writeCreateMemo(dir, {
      operationId, postId, sessionId, cwd: scope.cwd, ownerRequest, setupProblems,
      commitArgs: { expectedRevision: revision, expectedOwnerSessionId: post.ownerSessionId || null },
    })
    if (setupProblems.length) return setupFailure(sessionId, setupProblems)
    if (!written.ok) return fail(503, 'SESSION_MEMO_UNAVAILABLE', `会话 ${id} 已创建，暂时无法记录。可用同一操作号重试。`,
      { sessionId: id, retryable: true })
    memo = written.memo
  }

  let receiptText = ''
  if (!alreadyAssigned) {
    const result = await primitive.execute({
      postId, operationId, ...memo.commitArgs,
      ...(handoff ? { toSessionId: memo.sessionId } : { targetSessionId: memo.sessionId }),
    }, { agent: { id: LOCAL_ACTOR_ID }, deferPostContextDelivery: true })
    receiptText = formatReceipt(result).join('\n')
    if (!result?.ok) return fail(409, result?.code || 'ASSIGNMENT_FAILED', receiptText, { sessionId: memo.sessionId })
  }
  memo = { ...memo, stage: 'committed' }
  writeCreateMemo(dir, memo)
  return completePrompt(ctx, dir, operationId, memo, options.firstPrompt, receiptText)
}

export async function createOwnerSession(ctx, deps, body) {
  const dir = stateRoot(deps.config?.stateDir)
  const options = requestOptions(body)
  if (!dir || !options) return fail(400, 'INVALID_SESSION_OPTIONS', '新会话选项或第一条提示词无效。')
  const { action, postId, revision, operationId } = body
  const ownerRequest = createHash('sha256').update(JSON.stringify({ action, postId, revision, ...options })).digest('hex')
  const key = createMemoFile(dir, operationId)
  const pending = pendingCreates.get(key)
  if (pending) return pending.ownerRequest === ownerRequest
    ? pending.result
    : fail(409, 'OPERATION_MISMATCH', '这个操作号正在执行其他请求。')
  // A second owner action waits so it preflights against the first action's committed revision
  // and observes the restored global model before applying its own session model.
  const tail = createTails.get(dir) || Promise.resolve()
  const result = tail.then(() => createAndAssign(ctx, deps, dir, body, options, ownerRequest)).catch(() =>
    fail(503, 'SESSION_CREATE_UNCERTAIN', '暂时无法确认办理结果。请用同一操作号重试核对。', { retryable: true }))
  createTails.set(dir, result)
  pendingCreates.set(key, { ownerRequest, result })
  try {
    return await result
  } finally {
    pendingCreates.delete(key)
    if (createTails.get(dir) === result) createTails.delete(dir)
  }
}
