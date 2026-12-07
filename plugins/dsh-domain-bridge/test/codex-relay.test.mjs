import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as pause } from 'node:timers/promises'
import { claimPost, handoffPost, openPost, releasePost } from '../lib/core/primitives.js'
import { LOCAL_ACTOR_ID, readBook } from '../lib/core/posts.js'
import { openCodexRelay } from '../lib/adapters/codex/relay.js'
import { desktopThreadState } from '../lib/adapters/codex/desktop.js'
import { desktopRelayBindings, pendingRelayMessages, queueRelayMessage, readRelayBinding, relayBindingPath, resolveRelayDelivery } from '../lib/adapters/codex/relay-store.js'
import { startCodexCommunication, submitCodexCommunication } from '../lib/adapters/codex/communication.js'
import { createDshCodexRelay } from '../lib/adapters/dsh/codex-relay.js'
import { archivedWakeSources } from '../lib/adapters/dsh/session-factory.js'
import { buildSendTool, loadInbox } from '../lib/adapters/dsh/messaging.js'
import { createProjectWithMaterials } from '../lib/adapters/dsh/post-fields.js'
import { requestPostDraft } from '../lib/adapters/dsh/post-drafts.js'

const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-codex-relay-'))
const actorId = 'codex-test-owner'
const threadId = '01234567-abcd-4567-9012-1234567890ab'
const first = 'session-first-worker'
const successor = 'session-new-worker'
let cases = 0
const check = (actual, expected) => { assert.deepEqual(actual, expected); cases++ }

const system = openPost(stateDir, { actorSessionId: actorId, project: 'relay', name: 'system', note: 'Relay test' })
check(system.ok, true)
check(claimPost(stateDir, { postId: system.postId, actorSessionId: actorId, expectedRevision: system.revision }).ok, true)
const worker = openPost(stateDir, { actorSessionId: actorId, project: 'relay', name: 'worker' })
const hired = claimPost(stateDir, { postId: worker.postId, actorSessionId: actorId, targetSessionId: first, expectedRevision: worker.revision })
check(hired.ok, true)
const binding = { actorId, threadId, postId: system.postId, dshPostIds: [worker.postId] }
fs.writeFileSync(relayBindingPath(stateDir), JSON.stringify(binding))
check(readRelayBinding(stateDir), binding)

const otherProject = openPost(stateDir, { actorSessionId: actorId, project: 'other', name: 'main' })
check(otherProject.ok, true)
check(claimPost(stateDir, { postId: otherProject.postId, actorSessionId: 'session-foreign' }).ok, true)
const permissiveLegacyBinding = { ...binding, dshPostIds: [...binding.dshPostIds, otherProject.postId] }
check(queueRelayMessage(stateDir, permissiveLegacyBinding, 'codex', {
  targetPostId: otherProject.postId, senderId: actorId, message: 'Cross-project relay attempt', operationId: 'cross-project-relay',
}).reason, 'cross-project-denied')
check(loadInbox(stateDir, otherProject.postId).total, 0)

const queued = queueRelayMessage(stateDir, binding, 'codex', { targetPostId: worker.postId, senderId: actorId, message: 'Task A', operationId: 'task-a' })
check(queued.status, 'pending')
check(queueRelayMessage(stateDir, binding, 'codex', { targetPostId: worker.postId, senderId: actorId, message: 'Task A', operationId: 'task-a' }).messageId, queued.messageId)
check(queueRelayMessage(stateDir, binding, 'codex', { targetPostId: worker.postId, senderId: actorId, message: 'Different', operationId: 'task-a' }).reason, 'operation-id-conflict')
check(pendingRelayMessages(stateDir, worker.postId, 'dsh').length, 1)

const transferred = handoffPost(stateDir, { postId: worker.postId, actorSessionId: first, fromSessionId: first, toSessionId: successor, expectedRevision: hired.revision })
check(transferred.ok, true)
const [record] = pendingRelayMessages(stateDir, worker.postId, 'dsh')
check(resolveRelayDelivery(readBook(stateDir).book, binding, record, 'dsh').ownerSessionId, successor)

const received = []
const agent = { id: successor, followup: (payload) => received.push(payload) }
const ctx = { agents: { get: (id) => id === successor ? agent : null } }
const relay = createDshCodexRelay(ctx, { stateDir })
const send = buildSendTool(ctx, { stateDir }, relay)
const request = { target: system.postId, message: 'Task A result', operationId: 'task-a-reply' }
check((await send.execute(request, { agent: { id: first } })).reason, 'relay-post-not-authorized')
check((await send.execute({ ...request, dryRun: true }, { agent })).dryRun, true)
check(pendingRelayMessages(stateDir, system.postId, 'codex').length, 0)
check((await send.execute(request, { agent })).status, 'pending')
check(pendingRelayMessages(stateDir, system.postId, 'codex')[0].from, successor)

relay.start()
try {
  const until = Date.now() + 5_000
  while (!received.length && Date.now() < until) await pause(50)
  check(received.length, 1)
  check(received[0].id, queued.messageId)
  const stored = loadInbox(stateDir, worker.postId).records[0]
  check(stored.status, 'delivered')
  check(stored.deliverySessionId, successor)
  check(stored.deliveryRevision, transferred.revision)
} finally { relay.stop() }

const [inbound] = pendingRelayMessages(stateDir, system.postId, 'codex')
const turnId = 'recovered-test-turn'
let turnsStarted = 0
let disconnectAfterAck = false
const connect = async ({ handleToolCall }) => ({
  async request(method) {
    assert.equal(method, 'thread/resume')
    return { thread: { id: threadId, ephemeral: false } }
  },
  async turn(id, text, onStarted) {
    turnsStarted++
    assert.equal(id, threadId)
    assert.ok(text.includes(inbound.id) && text.includes('Task A result'))
    onStarted(turnId)
    const ack = { threadId, tool: 'dsh_relay_ack', arguments: { messageId: inbound.id } }
    check(handleToolCall({ ...ack, turnId: 'another-turn' }).ok, false)
    check(handleToolCall({ ...ack, turnId }).ok, true)
    check(loadInbox(stateDir, system.postId).records[0].status, 'delivered')
    check(handleToolCall({ ...ack, turnId }).ok, true)
    if (disconnectAfterAck) throw Error('disconnected before terminal event')
    return { id: turnId, status: 'completed' }
  },
  async close() {},
})
let consumer = await openCodexRelay({ stateDir, connect })
await consumer.close()
check(loadInbox(stateDir, system.postId).records[0].status, 'pending')
consumer = await openCodexRelay({ stateDir, connect })
disconnectAfterAck = true
await assert.rejects(consumer.receiveNext(inbound.id), /disconnected before terminal event/)
await consumer.close()
const persisted = loadInbox(stateDir, system.postId).records[0]
check(persisted.deliveryTurnId, turnId)
check(persisted.deliveryThreadId, threadId)
check(Boolean(persisted.acknowledgedAt), true)
consumer = await openCodexRelay({ stateDir, connect })
check(await consumer.receiveNext(inbound.id), null)
check(turnsStarted, 1)
await consumer.close()

const projectMain = createProjectWithMaterials({ config: { stateDir } }, {
  name: 'desktop', actorSessionId: LOCAL_ACTOR_ID, fields: {},
  operationId: 'desktop-create-project',
})
assert.equal(projectMain.ok, true, projectMain.message)
const desktopActor = 'codex-' + threadId
const desktopClaim = claimPost(stateDir, {
  actorSessionId: LOCAL_ACTOR_ID, targetSessionId: desktopActor, postId: projectMain.postId,
  expectedRevision: projectMain.revision, verifiedCodexThreadId: threadId, operationId: 'desktop-claim',
})
check(desktopClaim.ok, true)
const desktopWorker = openPost(stateDir, { actorSessionId: desktopActor, project: 'desktop', name: 'worker' })
const desktopSessionId = 'session-7755f28d-df6e-40f2-978c-d87ab1ec4607'
check(claimPost(stateDir, { actorSessionId: desktopSessionId, postId: desktopWorker.postId }).ok, true)
const [desktopBinding] = desktopRelayBindings(readBook(stateDir).book)
check(desktopBinding.dshPostIds, [desktopWorker.postId])
const withWithdrawal = readBook(stateDir).book
withWithdrawal.posts[projectMain.postId].history.push({ from: null, to: null, reason: 'handoff-withdrawn', operationId: 'withdraw' })
check(desktopRelayBindings(withWithdrawal)[0]?.operationId, 'desktop-claim')
check(queueRelayMessage(stateDir, desktopBinding, 'codex', {
  senderId: desktopActor, targetPostId: worker.postId, message: 'Outside the desktop project', operationId: 'outside',
}).reason, 'relay-post-not-authorized')

const cli = fileURLToPath(new URL('../bin/post-owner.mjs', import.meta.url))
const cliOptions = { encoding: 'utf8', env: { ...process.env, CODEX_THREAD_ID: threadId } }
const dispatch = queueRelayMessage(stateDir, desktopBinding, 'codex', {
  senderId: desktopActor, targetPostId: desktopWorker.postId, message: 'Desktop project task', operationId: 'desktop-dispatch',
})
check(dispatch.status, 'pending')
const deskDeliveries = []
const workerAgent = { id: desktopSessionId, followup: (payload) => deskDeliveries.push(payload) }
const defaultModel = { provider: 'other-provider', model: 'other-model' }
const savedModel = { provider: 'saved-provider', model: 'saved-model', reasoningEffort: 'high' }
const selectedModel = { provider: savedModel.provider, model: savedModel.model }
const nativePrepared = { ...selectedModel, reasoningEffort: 'low' }
const savedHeader = { type: 'request/header', data: { header: { config: savedModel } } }
const getArchive = (...events) => ({ readSession: async () => ({ events }) })
const headerWithDefaultEffort = { type: 'request/header', data: { header: { config: savedModel, adapterDefaults: { reasoningEffort: true } } } }
check((await archivedWakeSources({ sessionQuery: getArchive(headerWithDefaultEffort) }, desktopSessionId)).config, selectedModel)
let workerAwake = false
let resumeOptions
let effectiveRequest
let legacyRequest
const desktopCtx = {
  agentDefaultModel: { currentSelection: () => defaultModel },
  sessionQuery: getArchive(savedHeader, { type: 'model/selection', data: selectedModel }),
  agents: {
    get: (id) => workerAwake && id === desktopSessionId ? workerAgent : null,
    async resume(options) {
      resumeOptions = options
      const handlers = new Map()
      await options.setup({ on: (event, handler) => handlers.set(event, handler) })
      effectiveRequest = await handlers.get('agent/request')({}, async () => nativePrepared)
      legacyRequest = await handlers.get('agent/request')({}, async () => ({}))
      workerAwake = true
    },
  },
}
let online = false
let availability = 'available'
const desktopSubmissions = []
const desktopOptions = {
  allowLegacy: false, threadState: async (id) => id === threadId ? availability : 'missing',
  desktopSender: async () => online ? async (id, text) => {
    desktopSubmissions.push({ id, text })
    return 'accepted'
  } : null,
}
const desktopConfig = { stateDir, domainSessionModel: defaultModel }
let desktopRelay = createDshCodexRelay(desktopCtx, desktopConfig, desktopOptions)
const replyRequest = {
  target: projectMain.postId, message: 'Desktop task result', operationId: 'desktop-reply',
}
const sendFromDesktop = (request) => buildSendTool(desktopCtx, { stateDir }, desktopRelay).execute(request, { agent: workerAgent })
const reply = await sendFromDesktop(replyRequest)
check(reply.status, 'pending')
async function waitFor(checkState) {
  const deadline = Date.now() + 5_000
  while (!checkState() && Date.now() < deadline) await pause(25)
  assert.ok(checkState(), 'Desktop relay did not reach the expected state')
}
desktopRelay.resume()
try {
  await waitFor(() => deskDeliveries.length)
  check(deskDeliveries[0]?.id, dispatch.messageId)
  check(resumeOptions.resumeSessionId, desktopSessionId)
  check(resumeOptions.agentOptions, selectedModel)
  check(effectiveRequest, nativePrepared)
  check(legacyRequest, selectedModel)
  check(pendingRelayMessages(stateDir, projectMain.postId, 'codex')[0]?.id, reply.messageId)
  desktopRelay.stop()
  online = true
  desktopRelay = createDshCodexRelay(desktopCtx, desktopConfig, desktopOptions)
  desktopRelay.resume()
  await waitFor(() => desktopSubmissions.length)
  check(desktopSubmissions.length, 1)
  check(desktopSubmissions[0].id, threadId)
  check(desktopSubmissions[0].text.includes(reply.messageId + '\n\nDesktop task result'), true)
  check(loadInbox(stateDir, projectMain.postId).records[0].deliveryThreadId, threadId)
  const replay = await sendFromDesktop(replyRequest)
  check(replay, { ...reply, delivered: true, status: 'delivered', replayed: true })
  for (const finalState of ['archived', 'missing']) {
    availability = finalState
    const rejected = await sendFromDesktop({ ...replyRequest, operationId: 'desktop-' + finalState })
    const stored = () => loadInbox(stateDir, projectMain.postId).records.find((row) => row.id === rejected.messageId)
    await waitFor(() => stored()?.status === 'failed')
    check(stored().failedReason, 'codex-thread-' + finalState)
  }
  check(desktopSubmissions.length, 1)
  availability = 'available'
  const draftRequest = {
    postKey: 'desktop:design-review', brief: 'Review interface changes and keep the checklist current.',
    operationId: 'ui-owner-draft-external',
  }
  const beforeDraft = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const requested = await requestPostDraft(desktopCtx, { config: desktopConfig }, draftRequest)
  check(requested.status, 'queued')
  check(requested.lead, { kind: 'codex', postId: projectMain.postId, threadId })
  const draftInbox = () => loadInbox(stateDir, projectMain.postId).records.find((record) => record.ownerPostDraft)
  await waitFor(() => draftInbox()?.status === 'delivered')
  check(draftInbox().from, LOCAL_ACTOR_ID)
  check(draftInbox().deliveryThreadId, threadId)
  check(desktopSubmissions[1].text.startsWith('【DSH 宿主用户 · 岗位草稿】') && desktopSubmissions[1].text.includes(draftRequest.brief), true)
  check((await requestPostDraft(desktopCtx, { config: desktopConfig }, draftRequest)).status, 'delivered')
  check(desktopSubmissions.length, 2)
  check(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), beforeDraft)
} finally {
  desktopRelay.stop()
}

function threadServer(lookup) {
  return async () => ({ request: lookup, close: async () => {} })
}
check(await desktopThreadState(threadId, threadServer(async () => ({
  thread: { id: threadId, ephemeral: false, path: 'archive/archived_sessions/conversation.jsonl' },
}))), 'archived')
check(await desktopThreadState(threadId, threadServer(async () => {
  throw Object.assign(new Error('Lookup failed'), { code: 'CODEX_THREAD_NOT_FOUND' })
})), 'missing')
check(await desktopThreadState(threadId, threadServer(async () => { throw new Error('Disconnected') })), 'unavailable')

function runContent(...flags) {
  const call = spawnSync(process.execPath, [cli, 'relay-content', '--state-dir', stateDir, ...flags], cliOptions)
  assert.ifError(call.error)
  return JSON.parse(call.stdout)
}
const content = runContent()
check(content.ok, true)
check(runContent('--post', worker.postId).code, 'AUTHORITY_DENIED')
const dutyEdit = ['--segment', 'duty', '--text', 'Coordinate project delivery', '--operation-id', 'desktop-update-duty', '--expected-revision', String(content.revision)]
check(runContent(...dutyEdit).ok, true)
check(runContent(...dutyEdit).replayed, true)
const work = runContent()
check(work.duty.text, 'Coordinate project delivery')
for (const segment of ['projectGoal', 'projectConstraints', 'projectCrossPost', 'longTerm', 'shortTasks']) {
  const read = runContent()
  const versioned = read[segment]
  const edit = [
    '--segment', segment, '--text', 'Keep ' + segment + ' current', '--operation-id', 'desktop-update-' + segment,
    '--expected-revision', String(read.revision), '--expected-file-sha', versioned.fileVersion.sha256,
    '--expected-section-sha', versioned.sha256 ?? '',
  ]
  check(runContent(...edit).ok, true)
  check(runContent()[segment].text, 'Keep ' + segment + ' current')
  if (segment === 'projectGoal') {
    check(runContent(...edit).replayed, true)
    check(runContent(...edit, '--operation-id', 'desktop-stale-goal').code, 'VERSION_CONFLICT')
  }
}
const afterContentEdits = runContent()
check(afterContentEdits.projectGoal.text, 'Keep projectGoal current')
check(afterContentEdits.projectConstraints.text, 'Keep projectConstraints current')
check(afterContentEdits.projectCrossPost.text, 'Keep projectCrossPost current')

function saveRelayGoal(text, operationId, ...flags) {
  const snapshot = runContent()
  return runContent('--segment', 'projectGoal', '--text', text, '--operation-id', operationId,
    '--expected-revision', String(snapshot.revision), '--expected-file-sha', snapshot.projectGoal.fileVersion.sha256,
    '--expected-section-sha', snapshot.projectGoal.sha256, ...flags)
}
const stageBlock = '### 当前阶段目标：验证材料\n- 预期结果：交付候选\n- 负责岗：desktop:p1\n- 验收依据：回归报告\n- 状态：待验收'
check(saveRelayGoal('维护项目方向。\n\n' + stageBlock, 'desktop-add-stage').ok, true)
check(saveRelayGoal('调整长期方向。', 'desktop-edit-direction').ok, true)
check(runContent().projectGoal.text, '调整长期方向。\n\n' + stageBlock)
check(saveRelayGoal('调整长期方向。', 'desktop-clear-stage', '--replace-project-phases').ok, true)
check(runContent().projectGoal.text, '调整长期方向。')

check(releasePost(stateDir, { actorSessionId: desktopActor, postId: projectMain.postId }).ok, true)
check(claimPost(stateDir, { actorSessionId: desktopActor, postId: projectMain.postId }).ok, true)
check(desktopRelayBindings(readBook(stateDir).book).length, 0)
check(runContent().code, 'CODEX_POST_REQUIRED')
check(queueRelayMessage(stateDir, desktopBinding, 'codex', {
  senderId: desktopActor, targetPostId: desktopWorker.postId, message: 'Stale binding', operationId: 'stale',
}).reason, 'codex-binding-stale')

const uxThread = 'abcde123-1234-4567-8765-1234567890ab'
const uxActor = 'codex-' + uxThread
const currentLead = readBook(stateDir).book.posts[projectMain.postId]
check(releasePost(stateDir, { actorSessionId: desktopActor, postId: projectMain.postId }).ok, true)
const vacantLead = readBook(stateDir).book.posts[projectMain.postId]
check(claimPost(stateDir, {
  actorSessionId: LOCAL_ACTOR_ID, postId: vacantLead.postId, targetSessionId: desktopActor,
  expectedRevision: vacantLead.revision, verifiedCodexThreadId: threadId, operationId: 'desktop-bind-lead-again',
}).ok, true)
const uxPost = openPost(stateDir, { actorSessionId: desktopActor, project: currentLead.project, name: 'UIandUX' })
const uxClaim = {
  postId: uxPost.postId, targetSessionId: uxActor, expectedRevision: uxPost.revision,
  verifiedCodexThreadId: uxThread, operationId: 'desktop-bind-ux',
}
check(claimPost(stateDir, { ...uxClaim, actorSessionId: desktopActor }).ok, false)
check(claimPost(stateDir, { ...uxClaim, actorSessionId: LOCAL_ACTOR_ID }).ok, true)
const bound = desktopRelayBindings(readBook(stateDir).book)
const uxBinding = bound.find((item) => item.threadId === uxThread)
check(uxBinding.dshPostIds, [])
function uxRun(...args) {
  const call = spawnSync(process.execPath, [cli, ...args, '--state-dir', stateDir], {
    ...cliOptions, env: { ...process.env, CODEX_THREAD_ID: uxThread },
  })
  assert.ifError(call.error)
  return JSON.parse(call.stdout)
}
check(uxRun('relay-content').code, 'CODEX_POST_REQUIRED')
const sendLegacy = (from, targetPostId, message, operationId) =>
  queueRelayMessage(stateDir, from, 'codex', { senderId: from.actorId, targetPostId, message, operationId })
const uxReport = sendLegacy(uxBinding, vacantLead.postId, 'Interface inventory ready', 'ux-report')
check(uxReport.status, 'pending')
check(sendLegacy(uxBinding, desktopWorker.postId, 'Outside lead link', 'ux-denied').reason, 'relay-post-not-authorized')
const uxTask = sendLegacy(bound.find((item) => item.threadId === threadId), uxPost.postId, 'Inventory the current frontend and interfaces', 'ux-task')
check(uxTask.status, 'pending')
const uxDeliveries = []
const twoThreadRelay = createDshCodexRelay(desktopCtx, desktopConfig, {
  allowLegacy: false,
  threadState: async (id) => [threadId, uxThread].includes(id) ? 'available' : 'missing',
  desktopSender: async () => async (id, text) => { uxDeliveries.push({ id, text }); return 'accepted' },
})
twoThreadRelay.resume()
try {
  await waitFor(() => uxDeliveries.length === 2)
  check(uxDeliveries.find((row) => row.id === threadId)?.text.includes(uxReport.messageId + '\n\nInterface inventory ready'), true)
  check(uxDeliveries.find((row) => row.id === uxThread)?.text.includes(uxTask.messageId + '\n\nInventory the current frontend and interfaces'), true)
  check(loadInbox(stateDir, vacantLead.postId).records.find(({ id }) => id === uxReport.messageId).deliveryThreadId, threadId)
  check(loadInbox(stateDir, uxPost.postId).records.find(({ id }) => id === uxTask.messageId).deliveryThreadId, uxThread)
} finally {
  twoThreadRelay.stop()
}

const calls = []
const stopCommands = startCodexCommunication({ stateDir, adapter: {
  async send(request) { calls.push(request); return { ok: true, messageId: 'msg_formal' } },
} })
try {
  const args = { target: vacantLead.postId, message: 'Formal role message', operationId: 'formal-ux' }
  check(await submitCodexCommunication(stateDir, { ...uxBinding, operationId: 'prior-assignment' }, 'send', args),
    { ok: false, reason: 'codex-assignment-changed' })
  check(calls.length, 0)
  check((await submitCodexCommunication(stateDir, uxBinding, 'send', args)).messageId, 'msg_formal')
  check(calls[0].exec, { agent: { id: uxActor }, postAssignment: { postId: uxPost.postId, tenure: uxBinding.operationId } })
} finally { stopCommands() }

const pendingLegacy = sendLegacy(uxBinding, vacantLead.postId, 'Old direct traffic', 'closed-legacy')
let directAttempts = 0
const ownerOnlyRelay = createDshCodexRelay(desktopCtx, desktopConfig, {
  allowLegacy: false, allowPostMessages: false,
  threadState: async () => 'available',
  desktopSender: async () => async () => { directAttempts++; return 'accepted' },
})
ownerOnlyRelay.resume()
try {
  await new Promise((resolve) => setTimeout(resolve, 1150))
  check(directAttempts, 0)
  check(loadInbox(stateDir, vacantLead.postId).records.find(({id}) => id === pendingLegacy.messageId)?.status, 'pending')
} finally { ownerOnlyRelay.stop() }
console.log(`[codex-relay] 用例 ${cases} 条全部通过`)
