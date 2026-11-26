import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { registerMenuRoutes } from '../lib/adapters/dsh/menu.js'
import { buildCreateSessionTool } from '../lib/adapters/dsh/session-factory.js'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { readBook } from '../lib/core/posts.js'

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-owner-sessions-'))
const firstCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-first-workspace-'))
const otherCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-other-workspace-'))
const config = { stateDir, securityLog: false }
const ids = {
  first: 'session-2aa83ed1-991a-4c39-b054-b1ae79c0b830',
  second: 'session-3aa83ed2-991a-4c39-b054-b1ae79c0b830',
  archived: 'session-4aa83ed3-991a-4c39-b054-b1ae79c0b830',
  child: 'session-5aa83ed4-991a-4c39-b054-b1ae79c0b830',
}
const workspaces = [
  { id: 'first', title: '主要工作区', path: firstCwd, sessionIds: [ids.first, ids.archived, ids.child] },
  { id: 'second', title: '另一工作区', path: otherCwd, sessionIds: [ids.second] },
]
const archived = [ids.archived]
const roster = [
  { sessionId: ids.first, cwd: firstCwd, projections: { values: { title: '离线工作会话' } } },
  { sessionId: ids.second, cwd: otherCwd, title: '另一条工作会话' },
  { sessionId: ids.archived, cwd: firstCwd },
  { sessionId: ids.child, cwd: firstCwd, origin: 'subagent' },
]
const routes = new Map()
const agents = new Map()
const calls = []
let owner = true
let defaultModel = { provider: 'opendesign', model: 'flash' }
let refusePrompt = false
let refuseModelRestore = false
const book = () => readBook(stateDir).book
const workPermissions = {
  'workspace-write': { sandbox: 'workspace-write' },
  'danger-alias': { sandbox: 'danger-full-access' },
}
const services = {
  webServer: { register(route) { routes.set(route.path, route.handler) } },
  connection: { admit: () => owner ? { peer: { principal: { kind: 'owner' } } } : { rejection: 401 } },
  workspaceRegistry: {
    list: () => workspaces, archivedSessionIds: archived, resolveByPath: (cwd) => workspaces.find((row) => row.path === cwd),
  },
  agentPresets: {
    remoteExportList: async () => ({
      presets: [{ id: 'cordis', name: 'Cordis', isDefault: true }, { id: 'broken', broken: 'unavailable' }],
    }),
  },
  agentDefaultModel: {
    currentSelection: () => defaultModel,
    saveSelection: async (value) => {
      if (refuseModelRestore) throw new Error('Global model could not be restored')
      defaultModel = value
    },
  },
  permissionPresets: {
    catalog: () => ({ options: Object.keys(workPermissions).map((value) => ({ name: value, value })) }),
    resolve: (name) => workPermissions[name],
    set: (session, name) => { calls.push({ kind: 'permission', sessionId: session.id, name }) },
  },
  sessionController: {
    list: async () => ({ items: roster }),
    modelCatalog: async () => ({
      groups: [{ id: 'opendesign', name: 'OpenDesign', models: [
        { id: 'flash', name: 'Flash', reasoning: { efforts: [{ id: 'medium' }, { id: 'high' }] } },
      ] }],
      default: defaultModel,
    }),
    create: async (request) => {
      calls.push({ kind: 'create', request })
      const id = request.sessionId
      assert.equal(typeof id, 'string')
      const workspace = workspaces.find((row) => row.id === request.workspaceId)
      agents.set(id, {
        id,
        session: { id, header: { id, cwd: workspace?.path || request.cwd } },
        followup() { assert.fail('Factory started the successor before the role was committed') },
      })
      return { sessionId: id, agentPreset: request.agentPreset }
    },
    selectModel: async (request) => { calls.push({ kind: 'model', request }); defaultModel = request },
    prompt: async (request) => {
      calls.push({ kind: 'prompt', request })
      assert.ok(Object.values(book().posts).some((post) => post.ownerSessionId === request.sessionId))
      if (refusePrompt) throw new Error('Temporary transport failure')
      return { accepted: true }
    },
  },
  agents,
}
const ctx = {
  get: (name) => services[name], agents,
  tools: {
    get(name) {
      if (name === 'send') return { execute: async () => { calls.push({ kind: 'context' }); return { delivered: true } } }
    },
  },
}
const defs = { create: buildCreateSessionTool(ctx, config) }
const primitives = buildPostOwnerTools(ctx, config)
const codexThread = 'bba83ed1-991a-4c39-b054-b1ae79c0b830'
registerMenuRoutes(ctx, { config, defs, primitives, verifyCodexThread: (id) => id === codexThread })
const routePath = '/api/dsh-domain-bridge/hub/manage'
const handle = routes.get(routePath)
const send = async (query, body) => {
  const req = Object.assign(Readable.from(body ? [JSON.stringify(body)] : []), {
    url: query ? routePath + '?' + new URLSearchParams(query) : routePath,
    method: body ? 'POST' : 'GET',
    headers: { host: '127.0.0.1:8652', origin: 'http://127.0.0.1:8652', 'content-type': 'application/json' },
  })
  const res = { writeHead(status) { this.status = status }, end(data) { this.body = JSON.parse(data) } }
  await handle(req, res)
  return res
}
const post = (body) => send(null, body)
const identity = (row) => ({ postId: row.postId, revision: row.revision })
const project = await post({ action: 'create-project', name: 'demo', operationId: 'ui-owner-project',
  note: '主岗职责', projectGoal: '协作可验证', brief: '补充规划' })
assert.equal(project.body.ok, true)
const main = book().posts[project.body.postId]
const query = { ...identity(main), sessionId: ids.first }
const chooser = { ...query, view: 'sessions' }
owner = false
assert.equal((await send(chooser)).status, 401)
owner = true
assert.deepEqual((await send(chooser)).body.groups, [
  { workspaceId: 'first', label: '主要工作区', sessions: [{ id: ids.first, title: '离线工作会话' }] },
])
assert.deepEqual((await send({ ...chooser, scope: 'all' })).body.groups.map((group) => group.sessions.map((row) => row.id)),
  [[ids.first], [ids.second]])
assert.deepEqual((await send({ ...chooser, sessionId: '' })).body.groups, [])
const form = (await send({ ...query, view: 'session-create' })).body
assert.equal(form.workspaceId, 'first')
assert.equal(form.canCreate, true)
assert.deepEqual(form.modelGroups[0].models[0].reasoningEfforts, ['medium', 'high'])
assert.equal(form.presets.length, 1)
assert.equal(form.permissions[1].requiresConfirmation, true)
assert.match(form.firstPrompt, /主岗职责/)
assert.match(form.firstPrompt, /协作可验证/)
assert.match(form.firstPrompt, /补充规划/)
assert.equal((await send({ ...query, view: 'session-create', sessionId: '' })).body.canCreate, false)
const nativePrompt = services.sessionController.prompt
services.sessionController.prompt = undefined
assert.equal((await send({ ...query, view: 'session-create' })).body.code, 'SESSION_CREATE_UNAVAILABLE')
services.sessionController.prompt = nativePrompt

const claim = {
  ...identity(main), action: 'claim-new', firstPrompt: '先复核已经保存的材料。\n第二段由用户写入。',
  workspaceId: 'first', operationId: 'ui-owner-claim-new',
  model: { provider: 'opendesign', model: 'flash', reasoningEffort: 'high' },
  agentPreset: 'cordis', permissionPreset: 'workspace-write',
}
assert.equal((await post({ ...claim, revision: main.revision + 1 })).status, 409)
assert.equal((await post({ ...claim, workspaceId: 'missing' })).body.code, 'WORKSPACE_REQUIRED')
assert.equal((await post({ ...claim, permissionPreset: 'danger-alias' })).body.code, 'CONFIRM_PERMISSION_PRESET')
assert.equal((await post({ ...claim, permissionPreset: 'missing' })).body.code, 'INVALID_PERMISSION_PRESET')
assert.equal((await post({ ...claim, agentPreset: 'broken' })).body.code, 'INVALID_AGENT_PRESET')
assert.equal((await post({ ...claim, model: { ...claim.model, provider: 'unknown' } })).body.code, 'INVALID_MODEL')
assert.equal((await post({ ...claim, model: { ...claim.model, reasoningEffort: 'unknown' } })).body.code, 'INVALID_REASONING_EFFORT')
assert.equal(calls.length, 0)

const [claimed, concurrent, conflicting] = await Promise.all([
  post(claim), post(claim), post({ ...claim, operationId: 'ui-owner-different-claim' }),
])
assert.equal(claimed.body.ok, true, claimed.body.text)
assert.equal(concurrent.body.sessionId, claimed.body.sessionId)
assert.equal(conflicting.body.code, 'REVISION_CONFLICT')
assert.deepEqual(calls.map((call) => call.kind), ['create', 'model', 'permission', 'prompt'])
assert.equal(calls[0].request.workspaceId, 'first')
assert.equal(calls[0].request.agentPreset, 'cordis')
assert.equal(calls[1].request.reasoningEffort, 'high')
assert.equal(calls[2].name, 'workspace-write')
assert.equal(calls[3].request.mode, 'queue')
assert.equal(calls[3].request.content[0].text, claim.firstPrompt)
assert.deepEqual(defaultModel, { provider: 'opendesign', model: 'flash' })
assert.equal((await post(claim)).body.replayed, true)
assert.equal((await post({ ...claim, firstPrompt: '修改后的第一条' })).body.code, 'OPERATION_MISMATCH')
assert.equal(calls.length, 4)

const current = book().posts[main.postId]
const handoff = {
  ...identity(current), action: 'handoff-new', workspaceId: 'second',
  firstPrompt: '先检查上一任的任务。', operationId: 'ui-owner-handoff-new',
}
refusePrompt = true
const pending = await post(handoff)
assert.equal(pending.body.code, 'FIRST_PROMPT_PENDING')
assert.equal(pending.body.assigned, true)
assert.equal(book().posts[main.postId].ownerSessionId, pending.body.sessionId)
assert.equal(calls.at(-3).request.workspaceId, 'second')
assert.equal(calls.at(-2).name, 'workspace-write')
const firstRequestId = calls.at(-1).request.requestId
refusePrompt = false
assert.equal((await post(handoff)).body.ok, true)
assert.equal(calls.at(-1).request.requestId, firstRequestId)
assert.equal((await post(handoff)).body.replayed, true)
assert.equal(calls.filter((call) => call.kind === 'create').length, 2)
assert.equal(calls.filter((call) => call.kind === 'prompt').length, 3)

const latest = identity(book().posts[main.postId])
assert.equal((await post({ ...latest, action: 'handoff', targetSessionId: ids.archived,
  operationId: 'ui-owner-archive' })).status, 400)
assert.equal((await post({ ...latest, action: 'handoff', targetSessionId: ids.second,
  operationId: 'ui-owner-existing' })).body.ok, true)
assert.equal(book().posts[main.postId].ownerSessionId, ids.second)
assert.equal(calls.at(-1).kind, 'context')

refuseModelRestore = true
const failedSetup = { ...claim, ...identity(book().posts[main.postId]),
  action: 'handoff-new', operationId: 'ui-owner-model-restore-failure' }
const setupFailure = await post(failedSetup)
assert.equal(setupFailure.body.code, 'SESSION_SETUP_FAILED')
assert.deepEqual(setupFailure.body.setupProblems, ['未确认已恢复宿主默认模型'])
assert.equal(book().posts[main.postId].ownerSessionId, ids.second)
assert.equal(calls.filter((call) => call.kind === 'prompt').length, 3)
assert.equal((await post(failedSetup)).body.sessionId, setupFailure.body.sessionId)
assert.equal(calls.filter((call) => call.kind === 'create').length, 3)

const openedWorker = await post({ action: 'post', postKey: 'demo:worker', operationId: 'ui-owner-open-worker' })
const worker = book().posts[openedWorker.body.postId]
assert.equal((await post({ ...identity(worker), action: 'claim', targetSessionId: ids.first,
  operationId: 'ui-owner-worker' })).body.ok, true)
assert.equal((await post({ ...identity(book().posts[main.postId]), action: 'exit', operationId: 'ui-owner-exit' })).body.ok, true)
assert.equal((await post({ ...identity(book().posts[main.postId]), action: 'claim-codex', threadId: codexThread,
  operationId: 'ui-owner-external-lead' })).body.ok, true)
const openedVacant = await post({ action: 'post', postKey: 'demo:spare', operationId: 'ui-owner-open-vacant' })
const vacant = book().posts[openedVacant.body.postId]
const vacantView = { ...identity(vacant), view: 'session-create' }
config.domainSessionModel = { provider: 'opendesign', model: 'flash', reasoningEffort: 'medium' }
const inferred = (await send(vacantView)).body
assert.equal(inferred.workspaceId, 'first')
assert.deepEqual(inferred.defaultModel, config.domainSessionModel)
const openedSecond = await post({ action: 'post', postKey: 'demo:second', operationId: 'ui-owner-open-second' })
const second = book().posts[openedSecond.body.postId]
assert.equal((await post({ ...identity(second), action: 'claim', targetSessionId: ids.second,
  operationId: 'ui-owner-second-worker' })).body.ok, true)
assert.equal((await send(vacantView)).body.canCreate, false)
console.log('[owner-sessions] 用例 64 条全部通过')
