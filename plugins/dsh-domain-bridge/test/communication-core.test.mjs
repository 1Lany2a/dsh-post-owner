/**
 * communication-core.test.mjs — 通信核心首轮聚焦验证
 *
 * 覆盖契约 §16.2 C1–C6、C10 + p1 首轮复核的四条边界：
 *   R1 未投正文只归现任；已投历史保留实际接收者；确认只由真实接收/明确领取者提交。
 *   R2 claim/start/finish 核对实例、目标会话、worker、代次、当前租约；普通调用不改注册代次；
 *      report 必须同投递/同尝试/实际接收会话/当前代次；旧代次走有界窗口的 delivery.reconcile。
 *   R3 工具领取（message.list pending+claim:true）与后台 claim 互斥；pending 预览不得用于交付。
 *   R4 星形/网状属于项目层：星形普通岗之间经主岗，岗位地址与会话地址都不能绕过。
 *
 * 另含与同树 p9 适配器的进程内联调（注入 transport 直接打到核心 service）。
 * 不碰真实宿主：账本与数据库都在临时目录，时钟可注入。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

import {
  CORE_VERSION,
  createCommunicationServer,
  createCommunicationService,
  openCommunicationStore,
} from '../lib/communication/index.js'
import { normalizeJob } from '../lib/adapters/dsh/communication/delivery.js'
import { expectedHostMessageId } from '../lib/communication/delivery-evidence.js'
import { createDshCommunicationAdapter } from '../lib/adapters/dsh/communication/adapter.js'
import { appendEvent, eventFile, LOCAL_ACTOR_ID } from '../lib/core/posts.js'
import { claimPost, createProjectMain, ensureSystemPost, handoffPost, openPost, releasePost, terminatePost } from '../lib/core/primitives.js'

const results = []
let failed = 0
const BASE = Date.parse('2026-11-30T02:00:00.000Z')
const INSTANCE = 'dsh-test'

async function scenario(name, fn) {
  try {
    await fn()
    results.push(`PASS ${name}`)
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    results.push(`FAIL ${name}: ${error.message}`)
    console.error(`FAIL ${name}\n  ${error.stack || error.message}`)
  }
}

// ───────────────────────────── 测试夹具

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'comm-core-'))
}

function entry(to, from, operationId) {
  return { sessionId: to, from, to, reason: 'test', operationId, at: '2026-11-01T00:00:00.000Z' }
}

function makePost({ postId, name, layer, project, owner, tenure }) {
  return {
    postId,
    name,
    layer,
    project,
    ownerSessionId: owner,
    since: '2026-11-01T00:00:00.000Z',
    by: 'test',
    note: '',
    createdAt: '2026-11-01T00:00:00.000Z',
    createdBy: 'test',
    revision: 1,
    lastOperationId: tenure,
    pendingHandoff: null,
    meta: {},
    history: [entry(owner, 'session-0', tenure)],
    terminatedAt: null,
    terminatedBy: null,
    terminateNote: null,
  }
}

function basePosts() {
  return [
    makePost({ postId: 'alpha:main', name: 'main', layer: 'project', project: 'alpha', owner: 'session-A', tenure: 'tenure-A1' }),
    makePost({ postId: 'alpha:p2', name: 'p2', layer: 'domain', project: 'alpha', owner: 'session-B', tenure: 'tenure-B1' }),
    makePost({ postId: 'alpha:p3', name: 'p3', layer: 'domain', project: 'alpha', owner: 'session-I', tenure: 'tenure-I1' }),
    makePost({ postId: 'beta:main', name: 'main', layer: 'project', project: 'beta', owner: 'session-C', tenure: 'tenure-C1' }),
    makePost({ postId: 'beta:p4', name: 'p4', layer: 'domain', project: 'beta', owner: 'session-D', tenure: 'tenure-D1' }),
    makePost({ postId: 'org:system', name: 'system', layer: 'system', project: 'org', owner: 'session-S', tenure: 'tenure-S1' }),
  ]
}

function writeBook(dir, posts) {
  fs.writeFileSync(
    path.join(dir, 'posts.json'),
    JSON.stringify(
      { schemaVersion: 2, updatedAt: new Date().toISOString(), seq: {}, posts: Object.fromEntries(posts.map((post) => [post.postId, post])) },
      null,
      2,
    ),
  )
}

function handoff(dir, posts, postId, to, operationId) {
  const post = posts.find((row) => row.postId === postId)
  const from = post.ownerSessionId
  post.history = [...post.history, { sessionId: to, from, to, reason: 'handoff', operationId, at: new Date(BASE + 1_000).toISOString() }]
  post.ownerSessionId = to
  post.revision += 1
  writeBook(dir, posts)
}

function openStore({ dir, clock, leaseMs = 30_000, topology = 'star', meshProjects = [], hybridProjects = [], reconcileWindowMs, requestTtlMs, dbName = 'comm.sqlite' }) {
  const databaseFile = path.join(dir, 'store', dbName)
  fs.mkdirSync(path.dirname(databaseFile), { recursive: true })
  return openCommunicationStore({
    databaseFile,
    stateDir: dir,
    clock,
    leaseMs,
    topology,
    meshProjects,
    hybridProjects,
    ...(reconcileWindowMs ? { reconcileWindowMs } : {}),
    ...(requestTtlMs ? { requestTtlMs } : {}),
    hostIds: ['dsh'],
    warn: () => {},
  })
}

function sessionActor(session, generation = 'gen-1') {
  return {
    principal: { type: 'session', id: session },
    host: { id: 'dsh', instance: INSTANCE },
    authentication: { method: 'host-attested' },
    generation,
    requestId: `req-${randomUUID()}`,
  }
}

function serviceActor(generation = 'gen-1') {
  return {
    principal: { type: 'service', id: `dsh-adapter:${INSTANCE}` },
    host: { id: 'dsh', instance: INSTANCE },
    authentication: { method: 'host-attested' },
    generation,
    requestId: `req-${randomUUID()}`,
  }
}

function register(svc, session, generation = 'gen-1') {
  return svc.handle('adapter.register', {
    actor: sessionActor(session, generation),
    host: { id: 'dsh', instance: INSTANCE, generation },
    session,
    cwd: 'D:/test',
  })
}

function send(svc, session, target, text, options = {}) {
  return svc.handle('message.send', {
    actor: sessionActor(session, options.generation ?? 'gen-1'),
    operationId: options.operationId ?? `op-${randomUUID()}`,
    target,
    text,
    intent: options.intent ?? 'task',
    delivery: { policy: options.policy ?? 'queue', responseRequired: options.responseRequired === true },
    replyTo: options.replyTo ?? session,
  })
}

function callService(world, operation, body, generation = 'gen-1') {
  return world.svc.handle(operation, { actor: serviceActor(generation), ...body })
}

function claim(world, session, generation = 'gen-1') {
  return callService(
    world,
    'delivery.claim',
    { worker: 'dsh', instance: INSTANCE, generation, session, policies: ['queue', 'wake', 'inject', 'steer', 'auto'] },
    generation,
  )
}

/** 领取消息作业；顺手消费掉任职通知（notice），避免“换任后先拿到 left/joined”干扰断言。 */
function claimMessage(world, session, max = 5, generation = 'gen-1') {
  for (let index = 0; index < max; index += 1) {
    const result = claim(world, session, generation)
    if (!result.job) return null
    if (result.job.kind === 'message') return result
  }
  return null
}

/** 领取指定 kind 的作业（跳过任职通知）；用于 event 通知。 */
function claimKind(world, session, kind, max = 6, generation = 'gen-1') {
  for (let index = 0; index < max; index += 1) {
    const result = claim(world, session, generation)
    if (!result.job) return null
    if (result.job.kind === kind) return result
  }
  return null
}

/** 领完当前所有作业（含通知），返回领到的 job 列表；用于验证“领不到某类作业”。 */
function drainClaims(world, session, max = 8, generation = 'gen-1') {
  const jobs = []
  for (let index = 0; index < max; index += 1) {
    const result = claim(world, session, generation)
    if (!result.job) break
    jobs.push(result.job)
  }
  return jobs
}

function start(world, job, generation = 'gen-1') {
  return callService(
    world,
    'delivery.start',
    { worker: 'dsh', instance: INSTANCE, generation, deliveryId: job.deliveryId, lease: job.lease },
    generation,
  )
}

function hostEvidence(world, job, state, evidence) {
  if (!['delivered', 'visible'].includes(state) || evidence?.kind === 'inbox-tool') return evidence
  const row = world.store.inspect().deliveries.find(({ id }) => id === job.deliveryId)
  if (!row) return evidence
  const hostMessageId = expectedHostMessageId({
    kind: row.kind, messageId: row.message_id, requestId: row.request_id, attemptId: row.attempt_id,
    notificationId: JSON.parse(row.data || 'null')?.notification?.notificationId,
  })
  return state === 'delivered'
    ? { kind: 'host-call', mode: 'inject', hostMessageId, ...evidence }
    : { kind: 'session-log', matchedBy: 'host-message-id', seq: 1, hostMessageId, ...evidence }
}

function finish(world, job, state, evidence = null, generation = 'gen-1') {
  return callService(
    world,
    'delivery.finish',
    {
      worker: 'dsh', instance: INSTANCE, generation,
      deliveryId: job.deliveryId, lease: job.lease, attemptId: job.attemptId, sessionId: job.sessionId,
      state, evidence: hostEvidence(world, job, state, evidence),
    },
    generation,
  )
}

function report(world, job, session, state, evidence = null, generation = 'gen-1') {
  return callService(
    world,
    'delivery.report',
    {
      worker: 'dsh',
      instance: INSTANCE,
      generation,
      deliveryId: job.deliveryId,
      attemptId: job.attemptId ?? null,
      sessionId: session,
      state,
      evidence: hostEvidence(world, job, state, evidence),
    },
    generation,
  )
}

function reconcile(world, deliveries, generation = 'gen-1') {
  const receipts = deliveries.map((item) => ({ ...item, evidence: hostEvidence(world, item, item.action, item.evidence) }))
  return callService(world, 'delivery.reconcile', { worker: 'dsh', instance: INSTANCE, generation, deliveries: receipts }, generation)
}

function pending(world, session, options = {}) {
  return world.svc.handle('message.list', {
    actor: sessionActor(session),
    box: 'inbox',
    pending: true,
    claim: options.claim === true,
    limit: options.limit ?? 20,
  })
}

function expectFail(fn, reason, status) {
  try {
    fn()
  } catch (error) {
    assert.equal(error.reason, reason, `期望拒绝码 ${reason}，实际 ${error.reason || error.message}`)
    if (status !== undefined) assert.equal(error.status, status, `期望 HTTP ${status}，实际 ${error.status}`)
    assert.equal(error.zeroWrite, true, `拒绝码 ${reason} 应为零写盘`)
    return error
  }
  assert.fail(`期望拒绝 ${reason}，实际成功`)
}

function bootstrap({ posts = basePosts(), leaseMs = 30_000, topology = 'star', meshProjects = [], hybridProjects = [], reconcileWindowMs, requestTtlMs } = {}) {
  const dir = tempDir()
  writeBook(dir, posts)
  let nowMs = BASE
  const clock = () => nowMs
  let store = openStore({ dir, clock, leaseMs, topology, meshProjects, hybridProjects, reconcileWindowMs, requestTtlMs })
  let svc = createCommunicationService({ store })
  for (const session of ['session-A', 'session-B', 'session-I', 'session-C', 'session-D', 'session-S']) register(svc, session)
  return {
    dir,
    posts,
    clock,
    get store() {
      return store
    },
    get svc() {
      return svc
    },
    advance(ms) {
      nowMs += ms
    },
    reopen({ lease, mesh = meshProjects } = {}) {
      store.close()
      store = openStore({ dir, clock, leaseMs: lease ?? leaseMs, topology, meshProjects: mesh, hybridProjects, reconcileWindowMs, requestTtlMs })
      svc = createCommunicationService({ store })
      return store
    },
    register(session, generation = 'gen-1') {
      return register(svc, session, generation)
    },
    handoff(postId, to, operationId) {
      handoff(dir, posts, postId, to, operationId)
    },
    writeBook() {
      writeBook(dir, posts)
    },
    close() {
      store.close()
    },
  }
}

/** 轮询等待条件成立（真实计时器；只用于进程内联调的状态等待）。 */
async function waitFor(predicate, timeoutMs = 3_000, stepMs = 25) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < timeoutMs) {
    if (predicate()) return true
    await new Promise((resolve) => setTimeout(resolve, stepMs))
  }
  throw new Error('waitFor timeout')
}

/**
 * 用 p9 真实的 adapter（注入 transport → 核心 service，注入假 host）搭一个联调夹具。
 * 同一个 journalFile 可以被两个代次的 adapter 先后使用，用来模拟“提交中崩溃 + 新代次接管”。
 */
function createP9Harness({ world, journalFile, generation, readEvents = null, deliver = null, managedInstance = false, beforePost }) {
  const calls = { deliver: [] }
  const transport = {
    async post(operation, body) {
      beforePost?.(operation)
      return world.svc.handle(operation, body)
    },
  }
  const host = {
    journalFile,
    async isOnline() {
      return true
    },
    async isRunning() {
      return { running: false, evidence: '测试：空闲' }
    },
    async readEvents(sessionId) {
      return readEvents ? readEvents(sessionId) : []
    },
    async deliver(sessionId, mode, message) {
      calls.deliver.push({ sessionId, mode, message })
      return deliver ? deliver(sessionId, mode, message) : { ok: true }
    },
    async wake() {
      return { ok: false, reason: 'no-wake-wiring' }
    },
  }
  const adapter = createDshCommunicationAdapter({
    transport,
    host,
    instance: INSTANCE,
    generation,
    managedInstance,
    now: world.clock,
    warn: () => {},
    probeAfterDelivery: false,
  })
  return { adapter, host, calls }
}

// ───────────────────────────── C1 身份、无岗、伪造字段

await scenario('C1 身份与范围：合法项目内发送成功；无岗/未登记/伪造身份全部拒绝且零写盘', async () => {
  const world = bootstrap()
  try {
    const sent = send(world.svc, 'session-B', { type: 'post', id: 'alpha:main' }, '向主岗汇报', { operationId: 'op-c1-1' })
    assert.equal(sent.ok, true)
    assert.equal(sent.status, 'accepted')
    assert.equal(sent.scope.project, 'alpha')
    assert.equal(sent.scope.layer, 'project')
    assert.equal(sent.resolvedTarget.postId, 'alpha:main')
    assert.equal(sent.resolvedTarget.sessionId, 'session-A')
    assert.equal(sent.resolvedTarget.tenure, 'tenure-A1')
    assert.equal(sent.delivery.state, 'queued')
    const before = world.store.stats()

    // 无岗会话：登记可以，主动发送一律 no-post。
    register(world.svc, 'session-Z')
    expectFail(() => send(world.svc, 'session-Z', { type: 'post', id: 'alpha:p2' }, 'halo'), 'no-post', 403)

    // 未登记会话：连身份都过不去。
    expectFail(() => send(world.svc, 'session-unknown', { type: 'post', id: 'alpha:p2' }, 'halo'), 'session-not-registered', 403)

    // 伪造身份字段被忽略，只告警，不参与判定。
    const forged = world.svc.handle('message.send', {
      actor: sessionActor('session-B'),
      session: 'session-C',
      from: 'session-C',
      operationId: 'op-c1-forged',
      target: { type: 'post', id: 'alpha:main' },
      text: '带伪造字段的消息',
      intent: 'task',
      delivery: { policy: 'queue' },
    })
    assert.equal(forged.ok, true)
    assert.deepEqual(forged.warnings, ['identity-argument-ignored'])
    const lastMessage = world.store.inspect().messages.at(-1)
    assert.equal(lastMessage.sender_session, 'session-B')

    // 非宿主证明的 Actor：在分发层就被拒绝（与 HTTP 路径一致）。
    expectFail(
      () =>
        world.svc.handle('message.send', {
          actor: { ...sessionActor('session-B'), authentication: { method: 'unverified' } },
          operationId: 'op-c1-untrusted',
          target: { type: 'post', id: 'alpha:main' },
          text: 'x',
        }),
      'untrusted-actor',
      403,
    )

    const after = world.store.stats()
    assert.equal(after.messages - before.messages, 1, '只有带伪造字段那条合法写入')
    assert.equal(after.messages, 2)
  } finally {
    world.close()
  }
})

// ───────────────────────────── C2 分层、跨项目、星形

await scenario('C2 分层与越界：普通岗跨项目和体系层拒绝，星形目录标记主岗转投', async () => {
  const world = bootstrap()
  try {
    const zero = world.store.stats()
    expectFail(() => send(world.svc, 'session-B', { type: 'post', id: 'beta:main' }, '跨项目'), 'cross-project-denied', 403)
    expectFail(() => send(world.svc, 'session-B', { type: 'session', id: 'session-C' }, '跨项目会话'), 'cross-project-denied', 403)
    expectFail(() => send(world.svc, 'session-B', { type: 'post', id: 'org:system' }, '找体系主岗'), 'layer-denied', 403)
    assert.deepEqual(world.store.stats(), zero, '越界拒绝必须零写盘')

    const byMain = send(world.svc, 'session-A', { type: 'post', id: 'beta:main' }, '跨项目协作', { operationId: 'op-c2-main' })
    assert.equal(byMain.scope.layer, 'system')
    assert.deepEqual(byMain.resolvedTarget, { type: 'post', postId: 'beta:main' })
    const replay = send(world.svc, 'session-A', { type: 'post', id: 'beta:main' }, '跨项目协作', { operationId: 'op-c2-main' })
    assert.equal(replay.replayed, true)
    assert.deepEqual(replay.resolvedTarget, byMain.resolvedTarget)
    const routed = world.store.inspect().deliveries.find((row) => row.id === byMain.deliveryId)
    assert.equal(routed.target_session, 'session-C')
    assert.equal(routed.tenure, 'tenure-C1')

    expectFail(() => send(world.svc, 'session-A', { type: 'session', id: 'session-C' }, '直连其他项目会话'), 'cross-project-denied', 403)
    const sameProjectSession = send(world.svc, 'session-A', { type: 'session', id: 'session-B' }, '主岗直接找本项目会话', { operationId: 'op-c2-session' })
    assert.equal(sameProjectSession.scope.project, 'alpha')
    const toOwnNormal = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '主岗转达给普通岗', { operationId: 'op-c2-forward' })
    assert.equal(toOwnNormal.resolvedTarget.sessionId, 'session-I')

    const toSystem = send(world.svc, 'session-A', { type: 'post', id: 'org:system' }, '向体系主岗汇报', { operationId: 'op-c2-system' })
    assert.equal(toSystem.scope.layer, 'system')

    const systemToMain = send(world.svc, 'session-S', { type: 'post', id: 'beta:main' }, '体系层协调', { operationId: 'op-c2-sysmain' })
    assert.equal(systemToMain.scope.layer, 'system')
    expectFail(() => send(world.svc, 'session-S', { type: 'post', id: 'beta:p4' }, '直接找普通岗'), 'cross-project-denied', 403)
    expectFail(() => send(world.svc, 'session-S', { type: 'session', id: 'session-C' }, '直连主岗会话'), 'cross-project-denied', 403)

    // Directory reports the project-main hop while keeping the ordinary recipient address.
    const normalDir = world.svc.handle('message.directory', { actor: sessionActor('session-B') })
    assert.equal(normalDir.scope.project, 'alpha')
    assert.deepEqual(normalDir.posts.map((post) => post.postId).sort(), ['alpha:main', 'alpha:p2', 'alpha:p3'])
    assert.ok(!normalDir.posts.some((post) => post.postId.startsWith('beta:') || post.postId === 'org:system'))
    const normalToNormal = normalDir.posts.find((post) => post.postId === 'alpha:p3')
    assert.equal(normalToNormal.canMessage, true)
    assert.equal(normalToNormal.routing.viaPostId, 'alpha:main')
    assert.equal(normalDir.posts.find((post) => post.postId === 'alpha:main').canMessage, true)
    const sessionEntry = normalDir.sessions.find((row) => row.sessionId === 'session-I')
    assert.equal(sessionEntry.canMessage, true)
    assert.equal(sessionEntry.routing.intendedTarget.type, 'session')

    const mainDir = world.svc.handle('message.directory', { actor: sessionActor('session-A') })
    for (const postId of ['beta:main', 'org:system']) {
      const address = mainDir.posts.find((post) => post.postId === postId)
      assert.equal(address.canMessage, true)
      assert.equal(address.state, 'staffed')
      assert.equal(address.owner, null)
    }
    assert.ok(mainDir.sessions.some((row) => row.sessionId === 'session-I' && row.canMessage))
    assert.ok(!mainDir.posts.some((post) => post.postId === 'beta:p4'))
    assert.ok(!mainDir.sessions.some((row) => row.project !== 'alpha'))

    const systemDir = world.svc.handle('message.directory', { actor: sessionActor('session-S') })
    assert.equal(systemDir.scope.layer, 'system')
    assert.deepEqual(systemDir.posts.map((post) => post.postId).sort(), ['alpha:main', 'beta:main', 'org:system'])
    assert.ok(systemDir.posts.filter((post) => post.layer === 'project').every((post) => post.owner === null))
    assert.ok(systemDir.sessions.every((row) => row.sessionId === 'session-S'))
  } finally {
    world.close()
  }
})

// ───────────────────────────── R4 网状项目放行

await scenario('R4 网状属于项目层：指定 mesh 的项目内普通岗可直连（岗位/会话地址都可），其他项目仍按星形', async () => {
  const world = bootstrap({ meshProjects: ['alpha', 'org'] })
  try {
    const direct = send(world.svc, 'session-B', { type: 'post', id: 'alpha:p3' }, '网状直连岗位', { operationId: 'op-r4-1' })
    assert.equal(direct.ok, true)
    assert.equal(direct.resolvedTarget.sessionId, 'session-I')
    const directSession = send(world.svc, 'session-B', { type: 'session', id: 'session-I' }, '网状直连会话', { operationId: 'op-r4-2' })
    assert.equal(directSession.ok, true)

    const dir = world.svc.handle('message.directory', { actor: sessionActor('session-B') })
    assert.equal(dir.posts.find((post) => post.postId === 'alpha:p3').canMessage, true)
    assert.equal(dir.sessions.find((row) => row.sessionId === 'session-I').canMessage, true)

    // mesh 只对指定项目生效：beta 没有 mesh，普通岗之间仍不能直连。
    expectFail(() => send(world.svc, 'session-B', { type: 'post', id: 'beta:p4' }, '跨项目仍拒绝'), 'cross-project-denied', 403)
    expectFail(() => send(world.svc, 'session-A', { type: 'session', id: 'session-S' }, '网状不开放体系层会话地址'), 'cross-project-denied', 403)
  } finally {
    world.close()
  }
})

await scenario('R12 混合拓扑只开放主岗授权的岗位对和同岗交接会话', () => {
  const posts = basePosts()
  posts.push(makePost({ postId: 'alpha:p4', name: 'p4', layer: 'domain', project: 'alpha', owner: 'session-K', tenure: 'tenure-K1' }))
  const world = bootstrap({ posts, hybridProjects: ['alpha'] })
  try {
    register(world.svc, 'session-K')
    register(world.svc, 'session-J')
    const byPost = (id) => ({ type: 'post', id })
    const bySession = (id) => ({ type: 'session', id })
    const deliver = (from, address) => send(world.svc, from, address, 'hybrid verification')
    const pair = ['alpha:p2', 'alpha:p3']
    const settings = { project: 'alpha', postIds: pair, enabled: true }
    const set = (session, operationId, fields = {}) => world.svc.handle('post-link.set', {
      actor: sessionActor(session), operationId, ...settings, ...fields,
    })
    const directory = (session) => world.svc.handle('message.directory', { actor: sessionActor(session) })

    expectFail(() => deliver('session-B', byPost('alpha:p3')), 'hybrid-link-required', 403)
    expectFail(() => deliver('session-B', bySession('session-I')), 'hybrid-link-required', 403)
    assert.equal(directory('session-B').sessions.find((row) => row.sessionId === 'session-A').canMessage, true)
    assert.equal(deliver('session-B', bySession('session-A')).resolvedTarget.sessionId, 'session-A')
    expectFail(() => set('session-B', 'ordinary-link'), 'post-link-management-denied', 403)
    expectFail(() => set('session-C', 'foreign-link'), 'post-link-management-denied', 403)
    expectFail(() => set('session-A', 'foreign-target', { postIds: ['alpha:p2', 'beta:p4'] }), 'post-link-target-denied', 403)
    expectFail(() => world.svc.setProjectPostLink({ ...settings, operationId: 'viewer-write' }, { projects: ['alpha'], actorId: 'viewer' }), 'post-link-management-denied', 403)

    const approved = set('session-A', 'approved-link')
    assert.deepEqual(set('session-A', 'approved-link', { postIds: [...pair].reverse() }), { ...approved, replayed: true })
    assert.equal(world.svc.queryProjectPostLinks({ project: 'alpha' }, { projects: ['alpha'] }).canManage, false)
    world.svc.setProjectPostLink({ ...settings, operationId: 'second-link', postIds: ['alpha:p3', 'alpha:p4'] },
      { manageProjects: ['alpha'], actorId: 'owner' })
    assert.equal(deliver('session-B', byPost('alpha:p3')).resolvedTarget.sessionId, 'session-I')
    assert.equal(deliver('session-I', bySession('session-B')).ok, true)
    assert.equal(directory('session-B').posts.find((post) => post.postId === 'alpha:p3').canMessage, true)
    assert.equal(directory('session-B').sessions.find((row) => row.sessionId === 'session-I').canMessage, true)
    expectFail(() => deliver('session-B', byPost('alpha:p4')), 'hybrid-link-required', 403)
    expectFail(() => deliver('session-B', byPost('beta:p4')), 'cross-project-denied', 403)

    handoff(world.dir, posts, 'alpha:p3', 'session-J', 'hybrid-handoff')
    world.reopen()
    assert.equal(deliver('session-B', byPost('alpha:p3')).resolvedTarget.sessionId, 'session-J')
    const peers = directory('session-I')
    assert.deepEqual(peers.posts, [])
    assert.deepEqual(peers.sessions.map((row) => [row.sessionId, row.relationship, row.canMessage]), [['session-J', 'current', true]])
    assert.equal(directory('session-J').sessions.find((row) => row.sessionId === 'session-I').relationship, 'former')
    assert.equal(deliver('session-J', bySession('session-I')).ok, true)
    const privateMessage = deliver('session-I', bySession('session-J'))
    const persisted = world.store.inspect().messages.find((row) => row.id === privateMessage.messageId)
    assert.equal(persisted.sender_post, null)
    assert.equal(persisted.target_type, 'session')
    assert.equal(persisted.target_post, null)
    expectFail(() => deliver('session-I', byPost('alpha:p3')), 'no-post', 403)
    expectFail(() => deliver('session-I', bySession('session-B')), 'no-post', 403)

    set('session-A', 'revoke-link', { enabled: false })
    assert.equal(directory('session-B').sessions.find((row) => row.sessionId === 'session-J').reason, 'hybrid-link-required')
    expectFail(() => deliver('session-B', bySession('session-J')), 'hybrid-link-required', 403)
    assert.equal(deliver('session-I', bySession('session-J')).ok, true)
    handoff(world.dir, posts, 'beta:p4', 'session-I', 'former-joins-another-project')
    expectFail(() => deliver('session-I', bySession('session-J')), 'cross-project-denied', 403)
    assert.ok(!directory('session-J').sessions.some((row) => row.sessionId === 'session-I'))
  } finally {
    world.close()
  }
})

// ───────────────────────────── C3 幂等

await scenario('C3 幂等：同 op 同载荷回放；同 op 异载荷 409；新 op 才是新消息', async () => {
  const world = bootstrap()
  try {
    const first = send(world.svc, 'session-B', { type: 'post', id: 'alpha:main' }, 'v1', { operationId: 'op-c3-1' })
    const replay = send(world.svc, 'session-B', { type: 'post', id: 'alpha:main' }, 'v1', { operationId: 'op-c3-1' })
    assert.equal(replay.replayed, true)
    assert.equal(replay.messageId, first.messageId)
    assert.equal(world.store.stats().messages, 1)
    assert.equal(world.store.stats().deliveries, 1)

    expectFail(() => send(world.svc, 'session-B', { type: 'post', id: 'alpha:main' }, 'v2', { operationId: 'op-c3-1' }), 'operation-conflict', 409)
    assert.equal(world.store.stats().messages, 1)

    const second = send(world.svc, 'session-B', { type: 'post', id: 'alpha:main' }, 'v1', { operationId: 'op-c3-2' })
    assert.notEqual(second.messageId, first.messageId)
    assert.equal(world.store.stats().messages, 2)
  } finally {
    world.close()
  }
})

// ───────────────────────────── R1 未投正文只归现任

await scenario('R1 未投正文只归现任：换任后旧任看不到未投内容、不能确认；已投历史保留实际接收者', async () => {
  const world = bootstrap()
  try {
    // 已投：换任前已投给旧任，历史保留给实际接收者（先发先投，保证领取顺序）。
    const delivered = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '换任前已投给旧任', { operationId: 'op-r1-2' })
    const firstJob = claimMessage(world, 'session-I')
    assert.equal(firstJob.job.messageId, delivered.messageId)
    start(world, firstJob.job)
    finish(world, firstJob.job, 'delivered', { kind: 'host-call', mode: 'followup' })
    // 未投：换任前排队，换任后由新任收到。
    const queued = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '换任前还没投的正文', { operationId: 'op-r1-1' })
    world.handoff('alpha:p3', 'session-I2', 'tenure-I2')
    world.register('session-I2')

    // 旧任：收件箱/历史都不能出现未投那条的正文，也不能确认它。
    const oldInbox = world.svc.handle('message.list', { actor: sessionActor('session-I'), box: 'inbox', limit: 50 })
    assert.ok(!oldInbox.messages.some((row) => row.messageId === queued.messageId), '旧任收件箱不得出现未投正文')
    assert.ok(oldInbox.messages.some((row) => row.messageId === delivered.messageId), '已投的历史保留实际接收者')
    expectFail(
      () => world.svc.handle('message.ack', { actor: sessionActor('session-I'), messageId: queued.messageId, operationId: 'ack-r1-old' }),
      'message-not-found',
      404,
    )

    // 新任：能看到待投正文（岗位历史），但不能替旧任确认已投那条。
    const newHistory = world.svc.handle('message.list', { actor: sessionActor('session-I2'), box: 'history', limit: 50 })
    assert.ok(newHistory.messages.some((row) => row.messageId === queued.messageId), '现任应能读到岗位待投消息')
    expectFail(
      () => world.svc.handle('message.ack', { actor: sessionActor('session-I2'), messageId: delivered.messageId, operationId: 'ack-r1-new' }),
      'message-not-found',
      404,
    )

    // 旧任作为实际接收者，事后仍可确认已投那条。
    const oldAck = world.svc.handle('message.ack', { actor: sessionActor('session-I'), messageId: delivered.messageId, operationId: 'ack-r1-delivered' })
    assert.equal(oldAck.state, 'acknowledged')

    // 新任领取并投递未投那条，然后由它确认。
    const pendingItem = pending(world, 'session-I2', { claim: true }).messages.find((row) => row.messageId === queued.messageId)
    assert.ok(pendingItem)
    report(world, { deliveryId: pendingItem.deliveryId, attemptId: pendingItem.attemptId }, 'session-I2', 'delivered', { kind: 'inbox-tool' })
    const newAck = world.svc.handle('message.ack', { actor: sessionActor('session-I2'), messageId: queued.messageId, operationId: 'ack-r1-new-2' })
    assert.equal(newAck.state, 'acknowledged')
  } finally {
    world.close()
  }
})

// ───────────────────────────── R2 代次、尝试、重启对账

await scenario('R2 投递权限：代次只由 register 声明；claim/start/finish/report 核对代次与尝试；重启对账有界', async () => {
  const world = bootstrap()
  try {
    const sent = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '代次测试', { operationId: 'op-r2-1' })
    const job = claimMessage(world, 'session-I')
    assert.equal(job.job.messageId, sent.messageId)

    // 普通调用不会改注册代次；旧代次 claim 被拒。
    expectFail(() => claim(world, 'session-I', 'gen-2'), 'generation-mismatch', 409)
    assert.equal(world.store.inspect().instances.find((row) => row.instance === INSTANCE).generation, 'gen-1')

    // 声明新代次（适配器重启）后，旧代次的 claim/start/finish 都不行。
    world.register('session-I', 'gen-2')
    expectFail(() => claim(world, 'session-I', 'gen-1'), 'generation-mismatch', 409)
    expectFail(() => finish(world, job.job, 'queued', { kind: 'adapter-restart' }, 'gen-2'), 'generation-mismatch', 409)

    // 新代次通过显式重启对账释放上一代次“已领取未开始”的作业。
    const released = reconcile(world, [{ deliveryId: job.job.deliveryId, attemptId: job.job.attemptId, sessionId: 'session-I', action: 'release' }], 'gen-2')
    assert.equal(released.results[0].ok, true)
    assert.equal(released.results[0].state, 'queued')

    // 立即可以被新代次领回；对账只认上一代次，不能拿当前代次作业走对账（逐条拒绝，不整体失败）。
    const reclaimed = claimMessage(world, 'session-I', 5, 'gen-2')
    assert.equal(reclaimed.job.attempts, 2)
    const selfReconcile = reconcile(
      world,
      [{ deliveryId: reclaimed.job.deliveryId, attemptId: reclaimed.job.attemptId, sessionId: 'session-I', action: 'release' }],
      'gen-2',
    )
    assert.equal(selfReconcile.ok, true)
    assert.equal(selfReconcile.results[0].ok, false)
    assert.equal(selfReconcile.results[0].reason, 'not-restart-attempt')

    // start 后提交中失联：新代次只能用同一次尝试补证；attempt/session/代次都要对。
    start(world, reclaimed.job, 'gen-2')
    expectFail(
      () => report(world, { deliveryId: reclaimed.job.deliveryId, attemptId: job.job.attemptId }, 'session-I', 'visible', { kind: 'session-log' }, 'gen-2'),
      'attempt-mismatch',
      409,
    )
    expectFail(
      () => report(world, { deliveryId: reclaimed.job.deliveryId, attemptId: reclaimed.job.attemptId }, 'session-B', 'visible', { kind: 'session-log' }, 'gen-2'),
      'session-mismatch',
      403,
    )
    // 未先声明的新代次不能调用对账；旧代次也不能用 report 补证。
    expectFail(
      () => reconcile(world, [{ deliveryId: reclaimed.job.deliveryId, attemptId: reclaimed.job.attemptId, sessionId: 'session-I', action: 'visible', evidence: { kind: 'session-log', seq: 3 } }], 'gen-3'),
      'generation-mismatch',
      409,
    )
    expectFail(
      () => report(world, { deliveryId: reclaimed.job.deliveryId, attemptId: reclaimed.job.attemptId }, 'session-I', 'visible', { kind: 'session-log' }, 'gen-1'),
      'generation-mismatch',
      409,
    )

    // 声明 gen-3 后，上一代次（gen-2）的 submitting 作业可以在窗口内收敛。
    world.register('session-I', 'gen-3')
    const settled2 = reconcile(
      world,
      [{ deliveryId: reclaimed.job.deliveryId, attemptId: reclaimed.job.attemptId, sessionId: 'session-I', action: 'visible', evidence: { kind: 'session-log', seq: 3 } }],
      'gen-3',
    )
    assert.equal(settled2.results[0].ok, true)
    assert.equal(settled2.results[0].state, 'visible')

    // 窗口过期后不再接受补报。
    world.advance(11 * 60_000)
    expectFail(
      () => reconcile(world, [{ deliveryId: reclaimed.job.deliveryId, attemptId: reclaimed.job.attemptId, sessionId: 'session-I', action: 'failed' }], 'gen-3'),
      'reconcile-window-expired',
      403,
    )
  } finally {
    world.close()
  }
})

// ───────────────────────────── C4/C5 换任待投、已投不重发、岗位历史

await scenario('C4/C5 换任：待投由新任领取、旧任领不到；已投不重发；新负责人可读岗位历史', async () => {
  const world = bootstrap()
  try {
    // 先给旧任投一条并确认“已投不重发”的基线。
    const deliveredBefore = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '换任前已投', { operationId: 'op-c4-before' })
    const oldJob = claimMessage(world, 'session-I')
    assert.equal(oldJob.job.messageId, deliveredBefore.messageId)
    start(world, oldJob.job)
    finish(world, oldJob.job, 'delivered', { kind: 'host-call', mode: 'followup' })

    // 会话地址私聊（只归原会话，换任后新任不可见）。
    const priv = send(world.svc, 'session-A', { type: 'session', id: 'session-I' }, '只给旧任的私聊', { operationId: 'op-c4-priv' })
    const privJob = claimMessage(world, 'session-I')
    start(world, privJob.job)
    finish(world, privJob.job, 'delivered')

    // 换任前排队的一条岗位消息：换任后必须由新任领取。
    const pendingMessage = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '换任后应由新任收到', { operationId: 'op-c4-pending' })
    assert.equal(pendingMessage.delivery.state, 'queued')

    world.handoff('alpha:p3', 'session-I2', 'tenure-I2')
    world.register('session-I2')

    // 旧任：能拿到的是“你不再是负责人”的系统通知，不是那条待投消息。
    const oldClaims = []
    for (let index = 0; index < 3; index += 1) {
      const result = claim(world, 'session-I')
      if (!result.job) break
      oldClaims.push(result.job.kind)
    }
    assert.ok(oldClaims.includes('notice'), '旧任应收到 left 通知')
    assert.ok(!oldClaims.includes('message'), '旧任不得领取发给新负责人的消息')

    // 新任：先收 joined 通知，再领到待投消息；start 返回当前 tenure。
    const newClaims = []
    let messageJob = null
    for (let index = 0; index < 5 && !messageJob; index += 1) {
      const result = claim(world, 'session-I2')
      if (!result.job) break
      newClaims.push(result.job.kind)
      if (result.job.kind === 'message') messageJob = result
    }
    assert.ok(newClaims[0] === 'notice', '新任应先收到 joined 通知')
    assert.equal(messageJob.job.messageId, pendingMessage.messageId)
    assert.equal(messageJob.job.targetSessionId, 'session-I2')
    assert.equal(messageJob.job.context.tenure, 'tenure-I2')

    const started = start(world, messageJob.job)
    assert.equal(started.job.state, 'submitting')
    assert.equal(started.job.targetSessionId, 'session-I2')
    finish(world, started.job, 'delivered', { kind: 'host-call', mode: 'followup' })

    // 已投给旧任的那条不会重发给新任。
    const thirdClaim = claimMessage(world, 'session-I2')
    assert.equal(thirdClaim, null, '已 delivered 的消息不得重投')

    // 岗位历史：新负责人能看到岗位地址消息（含前任任期），但看不到旧任的会话私聊。
    const history = world.svc.handle('message.list', { actor: sessionActor('session-I2'), box: 'history', limit: 50 })
    const ids = history.messages.map((row) => row.messageId)
    assert.ok(ids.includes(deliveredBefore.messageId), '新负责人应能读到前任任期的岗位消息')
    assert.ok(ids.includes(pendingMessage.messageId))
    assert.ok(!ids.includes(priv.messageId), '会话地址私聊不得进入岗位历史')

    // 旧任离岗后：不再拥有岗位历史（会话记录仍归它自己，收件箱能看到发给它的私聊）。
    const oldHistory = world.svc.handle('message.list', { actor: sessionActor('session-I'), box: 'history', limit: 50 })
    const oldIds = oldHistory.messages.map((row) => row.messageId)
    assert.ok(!oldIds.includes(pendingMessage.messageId), '离岗后不应读到岗位消息历史')
    const oldInbox = world.svc.handle('message.list', { actor: sessionActor('session-I'), box: 'inbox', limit: 50 })
    assert.ok(oldInbox.messages.some((row) => row.messageId === priv.messageId), '会话自己的私聊仍归原会话')
    assert.ok(!oldInbox.messages.some((row) => row.messageId === pendingMessage.messageId), '未投正文不向旧任泄露')
  } finally {
    world.close()
  }
})

// ───────────────────────────── R3 工具路径与后台路径互斥

await scenario('R3 工具原子交付与后台领取互斥，回执不明只转 uncertain', async () => {
  const world = bootstrap()
  try {
    const first = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '工具路径的一条', { operationId: 'op-r3-1' })
    // 只读预览：不领取、不占租约（不得用于工具交付）。
    const preview = pending(world, 'session-I', { claim: false })
    const previewItem = preview.messages.find((row) => row.messageId === first.messageId)
    assert.ok(previewItem)
    assert.equal(previewItem.claimed, false)
    assert.equal(previewItem.lease, null)
    assert.equal(previewItem.text, null)
    assert.equal(world.store.inspect().deliveries.find((row) => row.id === first.deliveryId).state, 'queued')
    // 预览不能用于交付：没有投递尝试，report 必须被拒。
    expectFail(
      () => report(world, { deliveryId: first.deliveryId, attemptId: 'att-preview' }, 'session-I', 'delivered', { kind: 'inbox-tool' }),
      'attempt-mismatch',
      409,
    )

    // 原子领取：返回租约/尝试；后台 claim 与第二次 pending 都拿不到。
    const claimedPending = pending(world, 'session-I', { claim: true })
    const item = claimedPending.messages.find((row) => row.messageId === first.messageId)
    assert.ok(item)
    assert.equal(item.claimed, true)
    assert.ok(item.lease)
    assert.ok(item.attemptId)
    assert.equal(world.store.inspect().deliveries.find((row) => row.id === first.deliveryId).state, 'submitting')
    assert.equal(claim(world, 'session-I').job, null)
    assert.equal(pending(world, 'session-I', { claim: true }).messages.length, 0)

    // 工具交付后回报 delivered，必须带同一次尝试。
    expectFail(
      () => report(world, { deliveryId: item.deliveryId, attemptId: 'att-wrong' }, 'session-I', 'delivered', { kind: 'inbox-tool' }),
      'attempt-mismatch',
      409,
    )
    const delivered = report(world, { deliveryId: item.deliveryId, attemptId: item.attemptId }, 'session-I', 'delivered', { kind: 'inbox-tool' })
    assert.equal(delivered.job.state, 'delivered')

    // The body was released from the core. Losing its receipt must never make it claimable again.
    const second = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '领取后不回报的一条', { operationId: 'op-r3-2' })
    const item2 = pending(world, 'session-I', { claim: true }).messages.find((row) => row.messageId === second.messageId)
    assert.ok(item2)
    assert.equal(claim(world, 'session-I').job, null, '已领取的不得被后台重复领取')
    world.advance(31_000)
    assert.equal(claimMessage(world, 'session-I'), null)
    assert.equal(world.store.inspect().deliveries.find((row) => row.id === second.deliveryId).state, 'uncertain')
  } finally {
    world.close()
  }
})

// ───────────────────────────── C6 不确定投递

await scenario('C6 不确定：submitting 超时转 uncertain、不自动重投，凭证据收敛', async () => {
  const world = bootstrap()
  try {
    const sent = send(world.svc, 'session-B', { type: 'post', id: 'alpha:p2' }, '回给自己', { operationId: 'op-c6-1' })
    const job = claimMessage(world, 'session-B')
    assert.equal(job.job.messageId, sent.messageId)
    start(world, job.job)
    assert.equal(world.store.inspect().deliveries.find((row) => row.id === job.job.deliveryId).state, 'submitting')

    world.advance(31_000)
    const reclaimed = claimMessage(world, 'session-B')
    assert.equal(reclaimed, null, 'uncertain 作业不得被自动重新领取')
    const row = world.store.inspect().deliveries.find((item) => item.id === job.job.deliveryId)
    assert.equal(row.state, 'uncertain')
    assert.equal(world.store.inspect().messages.find((item) => item.id === sent.messageId).status, 'accepted')

    const receipt = () => world.svc.queryMessageDelivery({ messageId: sent.messageId }, { projects: ['alpha'] })
    assert.equal(receipt().deliveryState, 'uncertain')
    assert.deepEqual(receipt().timeline.map((event) => event.state), ['accepted', 'uncertain'])

    // 证据收敛：宿主日志证明消息进入了上下文 ⇒ visible。
    const converged = report(world, job.job, 'session-B', 'visible', { kind: 'session-log', seq: 7 })
    assert.equal(converged.job.state, 'visible')
    assert.equal(world.store.inspect().messages.find((item) => item.id === sent.messageId).status, 'visible')
    assert.deepEqual(receipt().timeline.map((event) => event.state), ['accepted', 'uncertain', 'visible'])
    expectFail(() => report(world, job.job, 'session-B', 'failed', { kind: 'x' }), 'invalid-delivery-transition', 409)
  } finally {
    world.close()
  }
})

await scenario('M1 用户网关按授权读取投递时间线，确认只能来自实际接收会话', () => {
  const world = bootstrap()
  try {
    const sent = send(world.svc, 'session-A', { type: 'session', id: 'session-B' }, 'receipt-private-content')
    const lookup = { messageId: sent.messageId }
    const grants = { projects: ['alpha'] }
    const read = () => world.svc.queryMessageDelivery(lookup, grants)
    const status = read()
    assert.equal(status.state, 'accepted')
    assert.equal(status.deliveryState, 'queued')
    assert.equal(status.historyComplete, true)
    assert.deepEqual(status.timeline, [{ state: 'accepted', recordedAt: sent.createdAt, source: 'send', evidenceKind: null }])
    for (const denied of [{ projects: ['beta'] }, { system: true }, undefined]) {
      expectFail(() => world.svc.queryMessageDelivery({ ...lookup, grants }, denied), 'message-not-found', 404)
    }
    expectFail(() => world.svc.queryMessageDelivery({ messageId: 'msg_missing' }, grants), 'message-not-found', 404)
    expectFail(() => world.svc.handle('message.delivery', { ...lookup, grants }), 'unknown-operation', 404)
    const systemMessage = send(world.svc, 'session-A', { type: 'post', id: 'beta:main' }, 'system receipt')
    expectFail(() => world.svc.queryMessageDelivery({ messageId: systemMessage.messageId }, { projects: ['alpha', 'beta'] }), 'message-not-found', 404)
    assert.deepEqual(world.svc.queryMessageDelivery({ messageId: systemMessage.messageId }, { system: true }).scope, { layer: 'system' })

    const { job } = claimMessage(world, 'session-B')
    start(world, job)
    expectFail(() => finish(world, job, 'acknowledged'), 'invalid-delivery-state', 400)
    expectFail(() => report(world, job, 'session-B', 'acknowledged'), 'invalid-delivery-state', 400)
    assert.equal(read().deliveryState, 'submitting')
    const proof = hostEvidence(world, job, 'delivered')
    const beforeProof = world.store.inspect()
    expectFail(() => finish(world, job, 'delivered', { ...proof, hostMessageId: 'previous-attempt' }),
      'invalid-delivery-evidence', 400)
    expectFail(() => report(world, job, 'session-B', 'visible', { kind: 'session-log', matchedBy: 'marker' }),
      'invalid-delivery-evidence', 400)
    assert.deepEqual(world.store.inspect(), beforeProof)
    world.advance(10)
    finish(world, job, 'delivered', proof)
    world.advance(10)
    report(world, job, 'session-B', 'visible', { kind: 'session-log', seq: 42 })
    report(world, job, 'session-B', 'visible', { kind: 'session-log', seq: 42 })
    world.advance(10)
    const acknowledge = (session, operationId) => world.svc.handle('message.ack', {
      ...lookup, actor: sessionActor(session), operationId,
    })
    expectFail(() => acknowledge('session-A', 'wrong-receiver'), 'message-not-found', 404)
    assert.equal(acknowledge('session-B', 'ack-first').state, 'acknowledged')
    assert.equal(acknowledge('session-B', 'ack-first').replayed, true)
    acknowledge('session-B', 'ack-second')

    const result = read()
    assert.equal(result.state, 'acknowledged')
    assert.equal(result.deliveryState, 'acknowledged')
    assert.deepEqual(result.timeline.map(({ state, source, evidenceKind, recordedAt }) =>
      [state, source, evidenceKind, Date.parse(recordedAt) - BASE]), [
      ['accepted', 'send', null, 0],
      ['delivered', 'finish', 'host-call', 10],
      ['visible', 'report', 'session-log', 20],
      ['acknowledged', 'ack', 'agent-ack', 30],
    ])
    assert.equal(Date.parse(result.updatedAt), BASE + 30)
    assert.ok(!JSON.stringify(result).includes(proof.hostMessageId))
    assert.doesNotMatch(JSON.stringify(result), /session-B|attemptId|lease/)
    world.reopen()
    assert.deepEqual(read(), result)
  } finally {
    world.close()
  }
})

// ───────────────────────────── 收件箱与确认

await scenario('收件箱与确认：错误会话不能确认；确认幂等；确认后不能再回退', async () => {
  const world = bootstrap()
  try {
    const sent = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '需要你确认', { operationId: 'op-ack-1' })
    // 未投递前（queued）不能确认，必须先有领取/投递尝试。
    expectFail(
      () => world.svc.handle('message.ack', { actor: sessionActor('session-I'), messageId: sent.messageId, operationId: 'ack-too-early' }),
      'message-not-found',
      404,
    )

    const item = pending(world, 'session-I', { claim: true }).messages.find((row) => row.messageId === sent.messageId)
    assert.ok(item, '待投消息应出现在服务收件箱')
    report(world, { deliveryId: item.deliveryId, attemptId: item.attemptId }, 'session-I', 'delivered', { kind: 'inbox-tool' })
    assert.equal(claimMessage(world, 'session-I'), null, '已 delivered 的不再进入领取队列')

    const ackOp = 'ack-1'
    const acked = world.svc.handle('message.ack', { actor: sessionActor('session-I'), messageId: sent.messageId, operationId: ackOp })
    assert.equal(acked.state, 'acknowledged')
    const replay = world.svc.handle('message.ack', { actor: sessionActor('session-I'), messageId: sent.messageId, operationId: ackOp })
    assert.equal(replay.replayed, true)
    assert.equal(world.store.inspect().messages.find((row) => row.id === sent.messageId).status, 'acknowledged')

    expectFail(
      () => world.svc.handle('message.ack', { actor: sessionActor('session-B'), messageId: sent.messageId, operationId: 'ack-wrong' }),
      'message-not-found',
      404,
    )
    expectFail(
      () => report(world, { deliveryId: item.deliveryId, attemptId: item.attemptId }, 'session-I', 'visible', { kind: 'late' }),
      'invalid-delivery-transition',
      409,
    )
  } finally {
    world.close()
  }
})

// ───────────────────────────── C10 重启恢复

await scenario('C10 重启：queued 保留、claimed 超时回收、submitting 转 uncertain 且不重发', async () => {
  const world = bootstrap()
  try {
    // 三条互不相同的消息：一条保持 queued、一条 claimed 不 start、一条 submitting。
    send(world.svc, 'session-B', { type: 'post', id: 'alpha:main' }, '留给 A 的 1', { operationId: 'op-c10-1' })
    send(world.svc, 'session-B', { type: 'post', id: 'alpha:main' }, '留给 A 的 2', { operationId: 'op-c10-2' })
    send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '留给 I 的 3', { operationId: 'op-c10-3' })

    const jobClaimed = claimMessage(world, 'session-A')
    const jobSubmitting = claimMessage(world, 'session-I')
    start(world, jobSubmitting.job)
    const jobQueued = world.store.inspect().deliveries.find((row) => row.state === 'queued')
    assert.ok(jobQueued)

    world.advance(31_000)
    world.reopen()
    // 回队作业有 2 秒退避（避免适配器立刻抢回同一条）：退避结束后再领取。
    world.advance(2_000)

    const states = Object.fromEntries(world.store.inspect().deliveries.map((row) => [row.id, row.state]))
    assert.equal(states[jobQueued.id], 'queued', 'queued 必须保留')
    assert.equal(states[jobClaimed.job.deliveryId], 'queued', 'claimed 超时应回收')
    assert.equal(states[jobSubmitting.job.deliveryId], 'uncertain', 'submitting 超时应转 uncertain')

    // 回收后的作业可被重新领取；uncertain 的不行。
    const reclaimed = claimMessage(world, 'session-A')
    assert.equal(reclaimed.job.deliveryId, jobClaimed.job.deliveryId)
    assert.equal(claimMessage(world, 'session-I'), null)

    // 幂等记录跨重启保留：同 op 回放不新增消息。
    const replay = send(world.svc, 'session-B', { type: 'post', id: 'alpha:main' }, '留给 A 的 1', { operationId: 'op-c10-1' })
    assert.equal(replay.replayed, true)
    assert.equal(world.store.stats().messages, 3)
  } finally {
    world.close()
  }
})

// ───────────────────────────── 账本不可读

await scenario('账本不可读：写操作 fail-closed（503），已有记录保留，健康检查如实报告', async () => {
  const world = bootstrap()
  try {
    const sent = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '账本坏之前的一条', { operationId: 'op-bad-1' })
    fs.writeFileSync(path.join(world.dir, 'posts.json'), '{ this is not json')
    const statsBefore = world.store.stats()
    expectFail(() => send(world.svc, 'session-B', { type: 'post', id: 'alpha:main' }, '坏账本后的一条'), 'ledger-unreadable', 503)
    expectFail(() => callService(world, 'delivery.claim', { worker: 'dsh', instance: INSTANCE, session: 'session-I' }), 'ledger-unreadable', 503)
    assert.deepEqual(world.store.stats(), statsBefore, '账本不可读时不得写入新记录')
    const health = world.svc.health()
    assert.equal(health.ledger, 'unreadable')
    assert.equal(health.ok, true)
    assert.ok(world.store.inspect().messages.some((row) => row.id === sent.messageId))
  } finally {
    world.close()
  }
})

// ───────────────────────────── HTTP 接口形状

await scenario('HTTP 接口：令牌、/v1 逻辑操作、字段形状与健康检查', async () => {
  const world = bootstrap()
  const token = `token-${randomUUID()}`
  const server = createCommunicationServer({
    service: world.svc,
    token,
    host: '127.0.0.1',
    port: 0,
    warn: () => {},
  })
  const listening = await server.listen()
  const post = async (op, body, { auth = token } = {}) => {
    const response = await fetch(`${listening.url}/v1/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(auth ? { authorization: `Bearer ${auth}` } : {}) },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }
  try {
    assert.throws(() => createCommunicationServer({ service: world.svc, token, host: '0.0.0.0' }), /loopback/)

    const health = await fetch(`${listening.url}/health`)
    assert.equal(health.status, 200)
    const healthBody = await health.json()
    assert.equal(healthBody.service, 'communication-core')
    assert.equal(healthBody.version, CORE_VERSION)

    const disabledUserApi = await fetch(`${listening.url}/api/v1/messages?layer=project&project=alpha`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(disabledUserApi.status, 404)

    const unauthorized = await post('message.send', { actor: sessionActor('session-B'), target: { type: 'post', id: 'alpha:main' }, text: 'x', operationId: 'op-http-0' }, { auth: null })
    assert.equal(unauthorized.status, 401)
    assert.equal(unauthorized.body.zeroWrite, true)

    const unknown = await post('message.nope', { actor: sessionActor('session-B') })
    assert.equal(unknown.status, 404)
    assert.equal(unknown.body.reason, 'unknown-operation')

    const reg = await post('adapter.register', {
      actor: sessionActor('session-I2'),
      host: { id: 'dsh', instance: INSTANCE, generation: 'gen-1' },
      session: 'session-I2',
      cwd: 'D:/test',
    })
    assert.equal(reg.status, 200)
    assert.equal(reg.body.ok, true)

    const sent = await post('message.send', {
      actor: sessionActor('session-B'),
      operationId: 'op-http-1',
      target: { type: 'post', id: 'alpha:main' },
      text: '经 HTTP 的一条',
      intent: 'task',
      delivery: { policy: 'queue', responseRequired: false },
      replyTo: 'session-B',
    })
    assert.equal(sent.status, 200)
    assert.equal(sent.body.status, 'accepted')
    assert.match(sent.body.messageId, /^msg_[0-9a-f]{24}$/)
    assert.equal(sent.body.scope.project, 'alpha')
    assert.equal(sent.body.delivery.state, 'queued')

    const claimed = await post('delivery.claim', {
      actor: serviceActor(),
      worker: 'dsh',
      instance: INSTANCE,
      generation: 'gen-1',
      session: 'session-A',
      policies: ['queue', 'wake', 'inject', 'steer', 'auto'],
    })
    assert.equal(claimed.status, 200)
    const job = claimed.body.job
    assert.equal(job.kind, 'message')
    assert.equal(job.messageId, sent.body.messageId)
    assert.ok(job.lease)
    assert.equal(job.targetSessionId, 'session-A')
    assert.equal(job.context.tenure, 'tenure-A1')

    const started = await post('delivery.start', {
      actor: serviceActor(),
      worker: 'dsh',
      instance: INSTANCE,
      generation: 'gen-1',
      deliveryId: job.deliveryId,
      lease: job.lease,
    })
    assert.equal(started.body.job.state, 'submitting')
    assert.ok(started.body.job.attemptId)

    const finished = await post('delivery.finish', {
      actor: serviceActor(),
      worker: 'dsh',
      instance: INSTANCE,
      generation: 'gen-1',
      deliveryId: job.deliveryId,
      lease: job.lease,
      state: 'delivered',
      evidence: hostEvidence(world, started.body.job, 'delivered', { mode: 'followup' }),
    })
    assert.equal(finished.body.job.state, 'delivered')

    const inbox = await post('message.list', { actor: sessionActor('session-A'), box: 'inbox', limit: 10 })
    assert.equal(inbox.status, 200)
    assert.ok(inbox.body.messages.some((item) => item.messageId === sent.body.messageId))

    const acked = await post('message.ack', { actor: sessionActor('session-A'), messageId: sent.body.messageId, operationId: 'ack-http-1' })
    assert.equal(acked.body.state, 'acknowledged')
  } finally {
    await server.close()
    world.close()
  }
})

// ───────────────────────────── p9 适配器进程内联调

await scenario('p9 联调：现有 DSH 适配器用注入 transport 打到核心，跑通发送→领取→投递→确认', async () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  const delivered = []
  const transport = {
    async post(operation, body) {
      return world.svc.handle(operation, body)
    },
  }
  const host = {
    journalFile: path.join(world.dir, 'journal', `${randomUUID()}.json`),
    async isOnline() {
      return true
    },
    async isRunning() {
      return { running: false, evidence: '测试：空闲' }
    },
    async readEvents() {
      return []
    },
    async deliver(sessionId, mode, message) {
      delivered.push({ sessionId, mode, message })
      return { ok: true, reason: 'accepted-into-inbox' }
    },
    async wake() {
      return { ok: false, reason: 'no-wake-wiring' }
    },
  }
  fs.mkdirSync(path.dirname(host.journalFile), { recursive: true })
  const adapter = createDshCommunicationAdapter({
    transport,
    host,
    instance: INSTANCE,
    generation: 'gen-1',
    warn: () => {},
    probeAfterDelivery: false,
  })
  try {
    const sent = await adapter.send({
      exec: { agent: { id: 'session-B', cwd: 'D:/test' } },
      args: { target: 'alpha:p3', message: 'p9 适配器发出的一条', policy: 'wake', intent: 'task' },
    })
    assert.equal(sent.ok, true)
    assert.equal(sent.status, 'accepted')
    assert.match(sent.messageId, /^msg_/)

    // 让目标会话出现在适配器的会话日志里（真实适配器由会话使用工具触发登记）。
    const dir = await adapter.directory({ exec: { agent: { id: 'session-I' } }, args: {} })
    assert.equal(dir.ok, true)
    assert.ok(dir.posts.some((post) => post.postId === 'alpha:p3'))

    const ticked = await adapter.tick()
    assert.ok(ticked.processed >= 1, '适配器应领取到作业')
    const coreDelivered = world.store.inspect().deliveries.find((row) => row.message_id === sent.messageId)
    assert.equal(coreDelivered.state, 'delivered')
    assert.equal(coreDelivered.target_session, 'session-I')
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].sessionId, 'session-I')
    assert.ok(delivered[0].message.content[0].text.includes(`[msg:${sent.messageId}]`))

    const acked = await adapter.ack({ exec: { agent: { id: 'session-I' } }, args: { messageId: sent.messageId } })
    assert.equal(acked.ok, true)
    assert.equal(acked.state, 'acknowledged')
    assert.equal(world.store.inspect().messages.find((row) => row.id === sent.messageId).status, 'acknowledged')

    // 核心的 job 形状能被 p9 的 normalizeJob 直接消费。
    const sent2 = await adapter.send({
      exec: { agent: { id: 'session-B', cwd: 'D:/test' } },
      args: { target: 'alpha:p3', message: '第二条', policy: 'wake' },
    })
    const claimed = claim(world, 'session-I')
    assert.equal(claimed.job.messageId, sent2.messageId)
    const normalized = normalizeJob(claimed.job)
    assert.equal(normalized.deliveryId, claimed.job.deliveryId)
    assert.equal(normalized.messageId, sent2.messageId)
    assert.equal(normalized.policy, 'wake')
    assert.equal(normalized.targetSessionId, 'session-I')
    assert.equal(normalized.postId, 'alpha:p3')
    assert.equal(normalized.tenure, 'tenure-I1')

    // 工具领取路径（p9 当前 adapter.messages 的实现）：pending 缺省 claim:true
    // → 核心原子领取 + 适配器自动 report(delivered)；已投记 delivered，随后可 ack。
    const sent3 = await adapter.send({
      exec: { agent: { id: 'session-B', cwd: 'D:/test' } },
      args: { target: 'alpha:p3', message: '工具领取的一条', policy: 'queue' },
    })
    const picked = await adapter.messages({ exec: { agent: { id: 'session-I' } }, args: { pending: true } })
    const pickedItem = picked.messages.find((row) => row.messageId === sent3.messageId)
    assert.ok(pickedItem, '工具领取应返回这条消息')
    assert.ok(pickedItem.attemptId, '工具领取必须返回 attemptId')
    assert.deepEqual(picked.warnings, [], `工具领取不应有上报失败：${JSON.stringify(picked.warnings)}`)
    assert.equal(pickedItem.state, 'delivered')
    const pickedRow = world.store.inspect().deliveries.find((row) => row.message_id === sent3.messageId)
    assert.equal(pickedRow.state, 'delivered')
    assert.equal(pickedRow.target_session, 'session-I')
    assert.equal(pickedRow.attempts, 1)
    const ack3 = await adapter.ack({ exec: { agent: { id: 'session-I' } }, args: { messageId: sent3.messageId } })
    assert.equal(ack3.state, 'acknowledged')
  } finally {
    adapter.stop?.()
    world.close()
  }
})

// ───────────────────────────── R5 会话操作的代次隔离

await scenario('R5 会话操作代次隔离：旧代次不能发/查/确认；会话需在新代次重新登记；旧代次不能复活', async () => {
  const world = bootstrap()
  try {
    // 新代次登记后，旧代次的会话操作全部被拒。
    world.register('session-A', 'gen-2')
    expectFail(
      () => send(world.svc, 'session-B', { type: 'post', id: 'alpha:main' }, '旧代次发送', { generation: 'gen-1' }),
      'generation-mismatch',
      409,
    )
    expectFail(
      () => world.svc.handle('message.list', { actor: sessionActor('session-B', 'gen-2'), box: 'inbox' }),
      'stale-session-generation',
      409,
    )

    // 会话在新代次重新登记后可用。
    world.register('session-B', 'gen-2')
    const sent = send(world.svc, 'session-B', { type: 'post', id: 'alpha:main' }, '新代次发送', { generation: 'gen-2' })
    assert.equal(sent.ok, true)
    const dir = world.svc.handle('message.directory', { actor: sessionActor('session-B', 'gen-2') })
    assert.equal(dir.scope.project, 'alpha')

    // 已被取代的旧代次不能重新登记复活，实例/会话的代次保持最新。
    expectFail(() => world.register('session-B', 'gen-1'), 'stale-generation', 409)
    const instance = world.store.inspect().instances.find((row) => row.instance === INSTANCE)
    assert.equal(instance.generation, 'gen-2')
    assert.ok(String(instance.retired).includes('gen-1'))
    assert.equal(world.store.inspect().sessions.find((row) => row.session === 'session-B').generation, 'gen-2')
  } finally {
    world.close()
  }
})

// ───────────────────────────── R6 按实际投递与任职授权查询

await scenario('R6 历史查询：实际接收人离岗后仍可读；现任可读前任以岗位身份发出的非私聊；过滤后分页', async () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  try {
    // msgX：发送时目标岗位现任是 I，换任后实际投给 I2（快照 ≠ 实际接收人）。
    const msgX = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '发给岗位、实际投给新任职', { operationId: 'op-r6-1' })
    world.advance(1_000)
    world.handoff('alpha:p3', 'session-I2', 'tenure-I2')
    world.register('session-I2')
    const job = claimMessage(world, 'session-I2')
    assert.equal(job.job.messageId, msgX.messageId)
    start(world, job.job)
    finish(world, job.job, 'delivered')

    // I2 以岗位身份发两条：一条给主岗（岗位地址，非私聊），一条私聊给 A。
    const asPost = send(world.svc, 'session-I2', { type: 'post', id: 'alpha:main' }, '前任以岗位身份发的', { operationId: 'op-r6-2' })
    world.advance(1_000)
    const priv = send(world.svc, 'session-I2', { type: 'session', id: 'session-A' }, '前任私聊', { operationId: 'op-r6-3' })
    world.advance(1_000)

    // 再换任到 I3：I2 已离岗，但作为 msgX 的实际接收人仍能读到它。
    world.handoff('alpha:p3', 'session-I3', 'tenure-I3')
    world.register('session-I3')
    const i2Inbox = world.svc.handle('message.list', { actor: sessionActor('session-I2'), box: 'inbox', limit: 50 })
    assert.ok(i2Inbox.messages.some((row) => row.messageId === msgX.messageId), '实际接收人离岗后仍应看到合法历史')

    // I3（现任）岗位历史：含发给岗位的 msgX、前任以岗位身份发出的非私聊 asPost；不含私聊 priv。
    const i3History = world.svc.handle('message.list', { actor: sessionActor('session-I3'), box: 'history', limit: 50 })
    const ids = i3History.messages.map((row) => row.messageId)
    assert.ok(ids.includes(msgX.messageId))
    assert.ok(ids.includes(asPost.messageId))
    assert.ok(!ids.includes(priv.messageId))

    // 先按任职授权过滤、再分页：最新一条是私聊（被排除），limit=1 应回上一条可见消息。
    const page = world.svc.handle('message.list', { actor: sessionActor('session-I3'), box: 'history', limit: 1 })
    assert.equal(page.messages.length, 1)
    assert.equal(page.messages[0].messageId, asPost.messageId)
  } finally {
    world.close()
  }
})

// ───────────────────────────── R7 确认来源

await scenario('R7 确认来源：后台 claim 不代表会话收到；工具领取与真实送达才可确认', async () => {
  const world = bootstrap()
  try {
    const background = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '后台领取的一条', { operationId: 'op-r7-1' })
    const claimed = claim(world, 'session-I')
    assert.equal(claimed.job.messageId, background.messageId)
    expectFail(
      () => world.svc.handle('message.ack', { actor: sessionActor('session-I'), messageId: background.messageId, operationId: 'ack-r7-bg' }),
      'message-not-found',
      404,
    )
    // 后台 claim 未 start 时不能用 finish 直接收敛。
    expectFail(() => finish(world, claimed.job, 'delivered'), 'invalid-delivery-transition', 409)
    // 开始投递（submitting）仍只证明适配器拿到了作业，不能确认。
    start(world, claimed.job)
    expectFail(
      () => world.svc.handle('message.ack', { actor: sessionActor('session-I'), messageId: background.messageId, operationId: 'ack-r7-bg-1' }),
      'message-not-found',
      404,
    )
    // 真实送达后可以确认。
    finish(world, claimed.job, 'delivered')
    const deliveredAck = world.svc.handle('message.ack', { actor: sessionActor('session-I'), messageId: background.messageId, operationId: 'ack-r7-bg-2' })
    assert.equal(deliveredAck.state, 'acknowledged')

    // The tool releases the body first and confirms its delivery before showing it to the Agent.
    const tool = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '工具领取的一条', { operationId: 'op-r7-2' })
    const item = pending(world, 'session-I', { claim: true }).messages.find((row) => row.messageId === tool.messageId)
    assert.ok(item)
    expectFail(() => world.svc.handle('message.ack', { actor: sessionActor('session-I'), messageId: tool.messageId, operationId: 'ack-r7-tool' }),
      'message-not-found', 404)
    report(world, item, 'session-I', 'delivered', { kind: 'inbox-tool' })
    const toolAck = world.svc.handle('message.ack', { actor: sessionActor('session-I'), messageId: tool.messageId, operationId: 'ack-r7-tool' })
    assert.equal(toolAck.state, 'acknowledged')
    const receipt = world.svc.queryMessageDelivery({ messageId: tool.messageId }, { projects: ['alpha'] })
    assert.deepEqual(receipt.timeline.map((event) => event.state), ['accepted', 'delivered', 'acknowledged'])

    // 工具领取的 report 失败兜底：同一租约下允许 finish(delivered)。
    const fallback = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '工具领取后 finish 兜底', { operationId: 'op-r7-3' })
    const fallbackItem = pending(world, 'session-I', { claim: true }).messages.find((row) => row.messageId === fallback.messageId)
    assert.ok(fallbackItem)
    const converged = finish(
      world, { ...fallbackItem, sessionId: 'session-I' }, 'delivered', { kind: 'inbox-tool' },
    )
    assert.equal(converged.job.state, 'delivered')
    assert.equal(world.store.inspect().messages.find((row) => row.id === fallback.messageId).status, 'delivered')
  } finally {
    world.close()
  }
})

// ───────────────────────────── R8 连续两次重启

await scenario('R8 连续两次重启：隔代（gen-1）的 submitting 作业仍可在 gen-3 窗口内对账收敛', async () => {
  const world = bootstrap()
  try {
    const sent = send(world.svc, 'session-A', { type: 'post', id: 'alpha:p3' }, '隔代恢复', { operationId: 'op-r8-1' })
    const job = claimMessage(world, 'session-I')
    assert.equal(job.job.messageId, sent.messageId)
    start(world, job.job)

    // 连续两次重启，中间不做对账：gen-1 → gen-2 → gen-3。
    world.register('session-I', 'gen-2')
    world.register('session-I', 'gen-3')
    const instance = world.store.inspect().instances.find((row) => row.instance === INSTANCE)
    assert.equal(instance.generation, 'gen-3')
    assert.ok(String(instance.retired).includes('gen-1'), 'gen-1 应进入已取代代次')

    const settled = reconcile(
      world,
      [{ deliveryId: job.job.deliveryId, attemptId: job.job.attemptId, sessionId: 'session-I', action: 'visible', evidence: { kind: 'session-log', seq: 9 } }],
      'gen-3',
    )
    assert.equal(settled.ok, true)
    assert.equal(settled.results[0].ok, true, JSON.stringify(settled.results[0]))
    assert.equal(settled.results[0].state, 'visible')
    assert.equal(world.store.inspect().messages.find((row) => row.id === sent.messageId).status, 'visible')
  } finally {
    world.close()
  }
})

// ───────────────────────────── R9/R10 p9 重启对账联调

await scenario('Managed DSH rejects overlapping owners and reconciles late native evidence after takeover', async () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  const journalFile = path.join(world.dir, 'adapter.json')
  let completeHostCall
  const acceptance = new Promise((resolve) => { completeHostCall = resolve })
  const config = { world, journalFile, managedInstance: true }
  const first = createP9Harness({ ...config, generation: 'gen-1', deliver: () => acceptance })
  let rejectReconcile = true
  const second = createP9Harness({ ...config, generation: 'gen-2', beforePost(operation) {
    if (operation === 'delivery.reconcile' && rejectReconcile) {
      rejectReconcile = false
      throw Object.assign(new Error('temporary transport failure'), { code: 'transport-error' })
    }
  } })
  const third = createP9Harness({ ...config, generation: 'gen-3' })
  let firstTick
  try {
    await first.adapter.boot()
    const sent = await first.adapter.send({ exec: { agent: { id: 'session-A' } },
      args: { target: 'alpha:p3', message: 'Native evidence after takeover', policy: 'wake' } })
    assert.equal(sent.ok, true)
    await first.adapter.ensureRegistered('session-I')
    firstTick = first.adapter.tick()
    await waitFor(() => first.calls.deliver.length === 1)
    const deliveryId = sent.deliveryId
    const before = fs.readFileSync(journalFile, 'utf8')
    await assert.rejects(second.adapter.boot(), { reason: 'instance-already-active' })
    expectFail(() => world.register('session-I', 'gen-2'), 'generation-mismatch', 409)
    assert.equal(fs.readFileSync(journalFile, 'utf8'), before)
    assert.equal(second.calls.deliver.length, 0)

    world.advance(30_001)
    world.reopen()
    await assert.rejects(second.adapter.boot(), { code: 'transport-error' })
    assert.equal(second.adapter.journal.attempt(deliveryId).state, 'submitting')
    assert.equal((await second.adapter.boot()).uncertain, 1)
    assert.equal(second.adapter.journal.attempt(deliveryId).generation, 'gen-1')
    assert.equal(first.adapter.journal.updateAttempt(deliveryId, { state: 'failed' }), false)
    assert.equal(JSON.parse(fs.readFileSync(journalFile, 'utf8')).attempts[deliveryId].state, 'uncertain')

    const data = first.calls.deliver[0].message
    const event = { type: 'user/message', seq: 9, data }
    second.adapter.delivery.observeSessionEvent('session-A', event)
    second.adapter.delivery.observeSessionEvent('session-I', { ...event, data: { ...data, source: { kind: 'user' } } })
    await second.adapter.tick()
    const state = () => world.store.inspect().deliveries.find(({ id }) => id === deliveryId).state
    assert.equal(state(), 'uncertain')
    second.adapter.delivery.observeSessionEvent('session-I', event)
    await second.adapter.tick()
    assert.equal(state(), 'visible')
    assert.equal(second.calls.deliver.length, 0)

    await second.adapter.stop()
    await third.adapter.boot()
    await assert.rejects(first.adapter.boot(), { reason: 'stale-generation' })
    assert.equal(world.store.inspect().instances.find(({ instance }) => instance === INSTANCE).generation, 'gen-3')
  } finally {
    completeHostCall({ ok: true })
    await firstTick?.catch(() => {})
    await first.adapter.stop()
    await second.adapter.stop()
    await third.adapter.stop()
    world.close()
  }
})

await scenario('R9 p9 重启对账：提交中崩溃后新代次凭宿主日志证据 reconcile 成 visible', async () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  const journalFile = path.join(world.dir, 'journal', `p9-${randomUUID()}.json`)
  fs.mkdirSync(path.dirname(journalFile), { recursive: true })
  const hang = new Promise(() => {})
  const first = createP9Harness({ world, journalFile, generation: 'gen-1', deliver: () => hang })
  try {
    const sent = await first.adapter.send({
      exec: { agent: { id: 'session-A', cwd: 'D:/test' } },
      args: { target: 'alpha:p3', message: '提交中崩溃的一条', policy: 'wake' },
    })
    assert.equal(sent.ok, true, JSON.stringify(sent))
    await first.adapter.directory({ exec: { agent: { id: 'session-I' } }, args: {} })
    const tick = first.adapter.tick()
    await waitFor(() => world.store.inspect().deliveries.some((row) => row.message_id === sent.messageId && row.state === 'submitting'))

    const hostMessage = first.calls.deliver[0]?.message
    assert.ok(hostMessage, '旧代次应已调用宿主投递')
    const evidence = [
      { type: 'user/message', seq: 5, time: Date.now(), data: hostMessage },
    ]
    const second = createP9Harness({
      world,
      journalFile,
      generation: 'gen-2',
      readEvents: (sessionId) => (sessionId === 'session-I' ? evidence : []),
    })
    const summary = await second.adapter.boot()
    assert.equal(summary.visible, 1, JSON.stringify(summary))
    const row = world.store.inspect().deliveries.find((item) => item.message_id === sent.messageId)
    assert.equal(row.state, 'visible')
    assert.equal(world.store.inspect().messages.find((item) => item.id === sent.messageId).status, 'visible')
    second.adapter.stop?.()
    void tick.catch(() => {})
  } finally {
    world.close()
  }
})

await scenario('R10 p9 重启对账：无宿主证据时 reconcile 成 uncertain，不自动重投', async () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  const journalFile = path.join(world.dir, 'journal', `p9-${randomUUID()}.json`)
  fs.mkdirSync(path.dirname(journalFile), { recursive: true })
  const hang = new Promise(() => {})
  const first = createP9Harness({ world, journalFile, generation: 'gen-1', deliver: () => hang })
  try {
    const sent = await first.adapter.send({
      exec: { agent: { id: 'session-A', cwd: 'D:/test' } },
      args: { target: 'alpha:p3', message: '提交中崩溃、无证据', policy: 'wake' },
    })
    assert.equal(sent.ok, true, JSON.stringify(sent))
    await first.adapter.directory({ exec: { agent: { id: 'session-I' } }, args: {} })
    const tick = first.adapter.tick()
    await waitFor(() => world.store.inspect().deliveries.some((row) => row.message_id === sent.messageId && row.state === 'submitting'))

    const second = createP9Harness({ world, journalFile, generation: 'gen-2', readEvents: () => [] })
    const summary = await second.adapter.boot()
    assert.equal(summary.uncertain, 1, JSON.stringify(summary))
    const row = world.store.inspect().deliveries.find((item) => item.message_id === sent.messageId)
    assert.equal(row.state, 'uncertain')
    // uncertain 不会被放回 queued，后台 tick 领不到（不自动重投）。
    assert.equal(world.store.inspect().deliveries.filter((item) => item.state === 'queued').length, 0)
    second.adapter.stop?.()
    void tick.catch(() => {})
  } finally {
    world.close()
  }
})

await scenario('R11 a deferred queue job does not block a ready wake job on a slow poll', () => {
  const world = bootstrap()
  try {
    const queued = send(world.svc, 'session-B', 'alpha:main', 'Wait for the recipient’s next turn')
    world.advance(1)
    const wake = send(world.svc, 'session-B', 'alpha:main', 'Start a turn', { policy: 'wake' })

    const first = claim(world, 'session-A').job
    assert.equal(first.messageId, queued.messageId)
    assert.equal(finish(world, first, 'queued', { kind: 'queue-awaiting-turn' }).job.state, 'queued')

    world.advance(60_000)
    const next = claim(world, 'session-A').job
    assert.equal(next.messageId, wake.messageId)
    assert.equal(next.policy, 'wake')
  } finally {
    world.close()
  }
})

await scenario('E1 kernel lifecycle events are paginated within an authorized event stream', () => {
  const world = bootstrap({ posts: [] })
  try {
    function committed(result) {
      assert.equal(result.ok, true, JSON.stringify(result))
      assert.equal(result.eventRecorded, true, JSON.stringify(result))
      return result
    }

    committed(ensureSystemPost(world.dir, { name: 'org' }))
    const alphaRoot = path.join(world.dir, 'alpha')
    const betaRoot = path.join(world.dir, 'beta')
    fs.mkdirSync(alphaRoot)
    fs.mkdirSync(betaRoot)
    const main = committed(createProjectMain(world.dir, {
      name: 'alpha', root: alphaRoot, actorSessionId: LOCAL_ACTOR_ID, operationId: 'create-alpha', fields: {},
    }))
    const beta = committed(createProjectMain(world.dir, {
      name: 'beta', root: betaRoot, actorSessionId: LOCAL_ACTOR_ID, operationId: 'create-beta', fields: {},
    }))
    committed(claimPost(world.dir, { postId: main.postId, actorSessionId: LOCAL_ACTOR_ID, targetSessionId: 'session-A' }))
    const worker = committed(openPost(world.dir, { project: 'alpha', name: 'worker', actorSessionId: 'session-A' }))
    const postId = worker.postId
    const claimed = committed(claimPost(world.dir, { postId, actorSessionId: 'session-I' }))
    const handoff = committed(handoffPost(world.dir, {
      postId, actorSessionId: 'session-I', toSessionId: 'session-I2',
      expectedRevision: claimed.revision, expectedOwnerSessionId: 'session-I', correlationId: 'handoff-flow',
    }))
    committed(releasePost(world.dir, { postId, actorSessionId: 'session-I2' }))
    committed(terminatePost(world.dir, { postId, actorSessionId: 'session-A' }))
    assert.equal(appendEvent(world.dir, { postId, operationType: 'post', result: 'denied' }).ok, true)

    const date = path.basename(eventFile(world.dir), '.jsonl')
    const scope = { layer: 'project', project: 'alpha' }
    const grants = { projects: ['alpha'], system: true }
    const firstInput = { date, scope, limit: 2 }
    const before = world.store.stats()
    const first = world.svc.queryPostEvents(firstInput, grants)
    assert.deepEqual(first.events.map((event) => event.eventType), ['post.terminated', 'post.released'])
    assert.equal(first.nextCursor, first.events[1].eventId)
    assert.deepEqual(world.svc.queryPostEvents(firstInput, grants), first)
    assert.deepEqual(world.store.stats(), before)

    committed(openPost(world.dir, { project: 'alpha', name: 'new-worker', actorSessionId: 'session-A' }))
    const second = world.svc.queryPostEvents({ ...firstInput, before: first.nextCursor }, grants)
    assert.deepEqual(second.events.map((event) => event.eventType), ['post.handed', 'post.claimed'])
    const handed = second.events[0]
    assert.equal(handed.operationId, 'handoff-flow')
    assert.equal(handed.source.tenure, handoff.operationId)
    assert.equal(handed.payload.previousOwner, 'session-I')
    assert.equal(handed.payload.newOwner, 'session-I2')
    assert.deepEqual(handed.scope, scope)

    const system = world.svc.queryPostEvents({ date, scope: { layer: 'system' } }, grants)
    assert.deepEqual(system.events.map((event) => [event.eventType, event.payload.layer]), [['post.created', 'system']])
    const betaPage = world.svc.queryPostEvents({ date, scope: { layer: 'project', project: 'beta' } }, { projects: ['beta'] })
    assert.deepEqual(betaPage.events.map((event) => event.payload.postId), [beta.postId])
    assert.throws(() => world.svc.queryPostEvents({ ...firstInput, before: betaPage.events[0].eventId }, grants), { reason: 'invalid-event-cursor' })
    assert.throws(() => world.svc.queryPostEvents({ ...firstInput, grants }), { reason: 'event-scope-denied' })
    assert.throws(() => world.svc.queryPostEvents({ date, scope: { layer: 'system' } }, { projects: ['alpha'] }), { reason: 'event-scope-denied' })
    assert.throws(() => world.svc.queryPostEvents({ ...firstInput, date: '2026-02-30' }, grants), { reason: 'invalid-event-date' })
    assert.throws(() => world.svc.handle('event.list', { actor: sessionActor('session-A'), ...firstInput }), { reason: 'unknown-operation' })

    world.reopen()
    assert.deepEqual(world.svc.queryPostEvents({ ...firstInput, before: first.nextCursor }, grants), second)
  } finally {
    world.close()
  }
})

await scenario('E2 work declarations are idempotent, scoped to the current tenure and isolated from delivery', () => {
  const world = bootstrap()
  try {
    const input = { eventType: 'task.completed', taskId: 'task-alpha-1', summary: 'Implementation finished', operationId: 'work-1' }
    const publish = (session, fields = {}) => world.svc.handle('event.publish', { actor: sessionActor(session), ...input, ...fields })
    const before = world.store.stats()
    const first = publish('session-B', { scope: { layer: 'system' }, postId: 'beta:p4', tenure: 'spoofed', authority: 'verified' })
    assert.equal(first.authority, 'declared')
    assert.deepEqual(first.scope, { layer: 'project', project: 'alpha' })
    assert.deepEqual(publish('session-B'), { ...first, replayed: true })
    assert.throws(() => publish('session-B', { summary: 'Different declaration' }), { reason: 'operation-conflict' })
    for (const eventType of ['artifact.ready', 'task.verified', 'post.handed']) {
      assert.throws(() => publish('session-B', { eventType }), { reason: 'invalid-work-event-type' })
    }
    assert.throws(() => publish('session-S'), { reason: 'work-event-project-required' })
    assert.equal(world.store.stats().deliveries, before.deliveries + 1)
    assert.equal(world.store.stats().messages, before.messages)
    assert.equal(world.store.stats().workEvents, before.workEvents + 1)

    const beta = publish('session-D', { taskId: 'task-beta-1' })
    const next = publish('session-B', { eventType: 'task.progressed', operationId: 'work-2' })
    const date = path.basename(eventFile(world.dir, new Date(first.recordedAt)), '.jsonl')
    const filter = { date, scope: first.scope, limit: 1 }
    const grants = { projects: ['alpha'], system: true }
    const page = world.svc.queryWorkEvents(filter, grants)
    assert.deepEqual(page.events.map((event) => event.eventId), [next.eventId])
    assert.equal(page.nextCursor, next.eventId)
    const older = world.svc.queryWorkEvents({ ...filter, before: page.nextCursor }, grants)
    assert.equal(older.nextCursor, null)
    assert.equal(older.events[0].eventId, first.eventId)
    assert.deepEqual(older.events[0].source, {
      kind: 'agent', authority: 'declared', postId: 'alpha:p2', sessionId: 'session-B', tenure: 'tenure-B1',
    })
    assert.deepEqual(older.events[0].payload, { taskId: input.taskId, summary: input.summary })
    assert.deepEqual(world.svc.queryWorkEvents({ ...filter, scope: { layer: 'system' } }, grants).events, [])
    assert.throws(() => world.svc.queryWorkEvents({ ...filter, before: beta.eventId }, grants), { reason: 'invalid-event-cursor' })
    assert.throws(() => world.svc.queryWorkEvents({ ...filter, scope: beta.scope }, grants), { reason: 'event-scope-denied' })
    assert.throws(() => world.svc.handle('event.list', { actor: sessionActor('session-B'), ...filter }), { reason: 'unknown-operation' })

    world.reopen()
    assert.deepEqual(world.svc.queryWorkEvents(filter, grants), page)
    assert.deepEqual(publish('session-B'), { ...first, replayed: true })
    world.handoff('alpha:p2', 'session-New', 'tenure-B2')
    world.register('session-New')
    assert.throws(() => publish('session-B', { operationId: 'work-3' }), { reason: 'work-event-project-required' })
    const successor = publish('session-New', { eventType: 'task.started' })
    assert.notEqual(successor.eventId, first.eventId)
    assert.equal(world.svc.queryWorkEvents(filter, grants).events[0].source.tenure, 'tenure-B2')
  } finally {
    world.close()
  }
})

// ───────────────────────────── H1–H8 项目层事件挂钩

await scenario('H1 项目挂钩：摘要/正文按授权生成通知，claim 返回 event job，消息箱不含事件', () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  try {
    const create = (fields) => world.svc.handle('hook.create', { actor: sessionActor('session-A'), ...fields })
    const summaryHook = create({ operationId: 'hook-1', targetPostId: 'alpha:p3', match: { eventTypes: ['task.completed'] }, grant: { content: 'summary' } })
    assert.equal(summaryHook.ok, true)
    assert.equal(summaryHook.policy, 'inject')
    assert.equal(summaryHook.status, 'active')
    assert.equal(summaryHook.grant.content, 'summary')
    assert.deepEqual(summaryHook.match, { eventTypes: ['task.completed'] })
    const replayHook = create({ operationId: 'hook-1', targetPostId: 'alpha:p3', match: { eventTypes: ['task.completed'] }, grant: { content: 'summary' } })
    assert.equal(replayHook.replayed, true)
    assert.equal(replayHook.hookId, summaryHook.hookId)
    assert.throws(
      () => create({ operationId: 'hook-1', targetPostId: 'alpha:p3', match: { eventTypes: ['task.completed'] }, grant: { content: 'body' } }),
      { reason: 'operation-conflict' },
    )
    const bodyHook = create({ operationId: 'hook-2', targetPostId: 'alpha:p3', match: { eventTypes: ['task.completed'] }, grant: { content: 'body' }, policy: 'wake' })
    assert.equal(bodyHook.policy, 'wake')

    // 普通岗、外项目主岗、仅体系主岗、体系岗位目标都不能建/代建。
    assert.throws(
      () => world.svc.handle('hook.create', { actor: sessionActor('session-B'), operationId: 'hook-deny-1', targetPostId: 'alpha:p3', match: { eventTypes: ['task.completed'] } }),
      { reason: 'hook-requires-project-main' },
    )
    assert.throws(
      () => world.svc.handle('hook.create', { actor: sessionActor('session-C'), operationId: 'hook-deny-2', targetPostId: 'alpha:p3', match: { eventTypes: ['task.completed'] } }),
      { reason: 'cross-project-denied' },
    )
    assert.throws(
      () => world.svc.handle('hook.create', { actor: sessionActor('session-S'), operationId: 'hook-deny-3', targetPostId: 'alpha:p3', match: { eventTypes: ['task.completed'] } }),
      { reason: 'cross-project-denied' },
    )
    assert.throws(
      () => world.svc.handle('hook.create', { actor: sessionActor('session-S'), operationId: 'hook-deny-4', targetPostId: 'org:system', match: { eventTypes: ['task.completed'] } }),
      { reason: 'layer-denied' },
    )
    assert.throws(
      () => create({ operationId: 'hook-deny-5', targetPostId: 'alpha:p3', match: { eventTypes: ['post.handed'] } }),
      { reason: 'invalid-hook-event-types' },
    )
    assert.throws(
      () => create({ operationId: 'hook-deny-6', targetPostId: 'alpha:p3', match: { eventTypes: ['task.completed'] }, grant: { content: 'everything' } }),
      { reason: 'invalid-grant-content' },
    )
    // 未实现的筛选/授权字段必须显式拒绝，不能静默扩大匹配或披露范围。
    assert.throws(
      () => create({ operationId: 'hook-deny-7', targetPostId: 'alpha:p3', match: { eventTypes: ['task.completed'], taskIds: ['task-1'] } }),
      { reason: 'unsupported-hook-filter' },
    )
    assert.throws(
      () => create({ operationId: 'hook-deny-8', targetPostId: 'alpha:p3', match: { eventTypes: ['task.completed'] }, grant: { content: 'summary', fields: ['taskId'] } }),
      { reason: 'unsupported-grant-field' },
    )
    // 顶层 eventTypes 兼容已移除，必须用 match.eventTypes。
    assert.throws(
      () => create({ operationId: 'hook-deny-9', targetPostId: 'alpha:p3', eventTypes: ['task.completed'] }),
      { reason: 'invalid-hook-event-types' },
    )

    create({ operationId: 'main-hook', targetPostId: 'alpha:main', match: { eventTypes: ['task.completed'] } })
    const before = world.store.stats()
    const publish = world.svc.handle('event.publish', {
      actor: sessionActor('session-B'), eventType: 'task.completed', taskId: 'task-1', summary: 'Interface done', operationId: 'ev-1',
    })
    assert.equal(publish.notifications, 3)
    assert.equal(world.store.stats().deliveries, before.deliveries + 3)
    assert.equal(world.store.stats().messages, before.messages)
    // 重复提交事件只回放，不重复生成通知。
    const replayPublish = world.svc.handle('event.publish', {
      actor: sessionActor('session-B'), eventType: 'task.completed', taskId: 'task-1', summary: 'Interface done', operationId: 'ev-1',
    })
    assert.equal(replayPublish.replayed, true)
    assert.equal(world.store.stats().deliveries, before.deliveries + 3)

    const mainJobs = drainClaims(world, 'session-A')
    assert.equal(mainJobs.length, 1)
    assert.equal(mainJobs[0].policy, 'wake')
    assert.equal(mainJobs[0].notification.hookId, undefined)
    assert.deepEqual(mainJobs[0].notification.oversight.directPostIds, ['alpha:p3'])
    assert.equal(start(world, mainJobs[0]).job.notification.eventId, publish.eventId)

    const jobs = drainClaims(world, 'session-I')
    assert.equal(jobs.length, 2)
    for (const job of jobs) {
      assert.equal(job.kind, 'event')
      assert.equal(job.messageId, '')
      assert.equal(job.targetSessionId, 'session-I')
      assert.match(job.notification.notificationId, /^ntf_[0-9a-f]{24}$/)
      assert.equal(job.notification.eventId, publish.eventId)
      assert.equal(job.notification.eventType, 'task.completed')
      assert.equal(job.notification.sourceProject, 'alpha')
      assert.equal(job.notification.taskId, 'task-1')
      assert.ok(job.notification.occurredAt)
      assert.equal(job.text, undefined)
      assert.equal(job.notification.body, undefined)
    }
    const summaryJob = jobs.find((job) => job.notification.hookId === summaryHook.hookId)
    assert.equal(summaryJob.notification.content, 'summary')
    assert.equal(summaryJob.notification.body, undefined)
    const bodyJob = jobs.find((job) => job.notification.hookId === bodyHook.hookId)
    assert.equal(bodyJob.notification.content, 'body')
    const startedBody = start(world, bodyJob).job
    assert.deepEqual(startedBody.notification.body, { taskId: 'task-1', summary: 'Interface done' })
    assert.ok(startedBody.text.includes(publish.eventId))

    // 事件通知绝不进入普通消息收件箱 / 待投领取 / 消息表。
    const inbox = world.svc.handle('message.list', { actor: sessionActor('session-I'), box: 'inbox', limit: 50 })
    assert.equal(inbox.messages.length, 0)
    assert.equal(pending(world, 'session-I').messages.length, 0)
    assert.equal(world.store.stats().messages, before.messages)
  } finally {
    world.close()
  }
})

await scenario('H2 撤销：未交给宿主的通知停止，已开始的按原证据收口，撤销后不再生成', () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  try {
    const main = { actor: sessionActor('session-A') }
    const hook = world.svc.handle('hook.create', { ...main, operationId: 'hook-1', targetPostId: 'alpha:p3', match: { eventTypes: ['task.completed'] } })
    const publish = (operationId) => world.svc.handle('event.publish', {
      actor: sessionActor('session-B'), eventType: 'task.completed', taskId: 'task-2', summary: 'second', operationId,
    })
    // 已领取并开始投递的通知：撤销不能追溯擦除。
    const first = publish('ev-1')
    assert.equal(first.notifications, 2)
    const job = claimKind(world, 'session-I', 'event')
    assert.ok(job)
    const started = start(world, job.job)
    assert.equal(started.job.state, 'submitting')
    const revoke = world.svc.handle('hook.revoke', { ...main, operationId: 'hook-revoke-1', hookId: hook.hookId })
    assert.equal(revoke.status, 'revoked')
    assert.equal(revoke.cancelledDeliveries, 0, '已开始的尝试不能被撤销擦掉')
    const delivered = finish(world, started.job, 'delivered', { kind: 'host-call' })
    assert.equal(delivered.job.state, 'delivered')
    // Revocation removes that automatic recipient while leaving project-main oversight.
    const second = publish('ev-2')
    assert.equal(second.notifications, 1)
    assert.equal(claimKind(world, 'session-I', 'event'), null)
    // 撤销历史与幂等。
    const replay = world.svc.handle('hook.revoke', { ...main, operationId: 'hook-revoke-1', hookId: hook.hookId })
    assert.equal(replay.replayed, true)
    const rows = world.store.inspect()
    assert.equal(rows.hooks.find((row) => row.id === hook.hookId).status, 'revoked')
    assert.equal(rows.hookHistory.filter((row) => row.hook_id === hook.hookId).length, 2)
    // 普通岗/外项目不能撤销。
    assert.throws(
      () => world.svc.handle('hook.revoke', { actor: sessionActor('session-B'), operationId: 'hook-revoke-deny', hookId: hook.hookId }),
      { reason: 'hook-requires-project-main' },
    )
    assert.throws(
      () => world.svc.handle('hook.revoke', { actor: sessionActor('session-C'), operationId: 'hook-revoke-deny-2', hookId: hook.hookId }),
      { reason: 'cross-project-denied' },
    )
  } finally {
    world.close()
  }
})

await scenario('H3 撤销排队中的通知：queue 事件立即失败，不进入领取', () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  try {
    const main = { actor: sessionActor('session-A') }
    const hook = world.svc.handle('hook.create', { ...main, operationId: 'hook-1', targetPostId: 'alpha:p3', match: { eventTypes: ['task.blocked'] } })
    world.svc.handle('event.publish', {
      actor: sessionActor('session-B'), eventType: 'task.blocked', taskId: 'task-3', summary: 'blocked', operationId: 'ev-1',
    })
    const queued = world.store.inspect().deliveries.filter((row) => row.hook_id === hook.hookId)
    assert.equal(queued.length, 1)
    assert.equal(queued[0].state, 'queued')
    const revoke = world.svc.handle('hook.revoke', { ...main, operationId: 'hook-revoke-1', hookId: hook.hookId })
    assert.equal(revoke.cancelledDeliveries, 1)
    const row = world.store.inspect().deliveries.find((item) => item.id === queued[0].id)
    assert.equal(row.state, 'failed')
    assert.ok(String(row.evidence).includes('hook-revoked'))
    assert.equal(claimKind(world, 'session-I', 'event'), null)

    // 已领取、还没 start 的通知：撤销时也要取消，start 不能再投递。
    const second = world.svc.handle('hook.create', { ...main, operationId: 'hook-2', targetPostId: 'alpha:p3', match: { eventTypes: ['task.blocked'] } })
    world.svc.handle('event.publish', {
      actor: sessionActor('session-B'), eventType: 'task.blocked', taskId: 'task-6', summary: 'again', operationId: 'ev-2',
    })
    const claimedJob = claimKind(world, 'session-I', 'event')
    assert.ok(claimedJob)
    const revoke2 = world.svc.handle('hook.revoke', { ...main, operationId: 'hook-revoke-2', hookId: second.hookId })
    assert.equal(revoke2.cancelledDeliveries, 1)
    assert.throws(() => start(world, claimedJob.job), { reason: 'invalid-delivery-transition' })
  } finally {
    world.close()
  }
})

await scenario('H4 换任：旧任领不到事件通知，新任职后按现任投递', () => {
  const world = bootstrap({ hybridProjects: ['alpha'] })
  try {
    const hook = world.svc.handle('hook.create', {
      actor: sessionActor('session-A'), operationId: 'hook-1', targetPostId: 'alpha:p3', match: { eventTypes: ['task.progressed'] },
    })
    assert.ok(hook.hookId)
    world.svc.handle('event.publish', {
      actor: sessionActor('session-B'), eventType: 'task.progressed', taskId: 'task-4', summary: 'moving', operationId: 'ev-1',
    })
    world.handoff('alpha:p3', 'session-I2', 'tenure-I2')
    world.register('session-I2')

    const oldJobs = drainClaims(world, 'session-I')
    assert.ok(!oldJobs.some((job) => job.kind === 'event'), '旧任不得领取发给新负责人的事件通知')
    const newJob = claimKind(world, 'session-I2', 'event')
    assert.ok(newJob)
    assert.equal(newJob.job.notification.eventType, 'task.progressed')
    assert.equal(newJob.job.targetSessionId, 'session-I2')
    assert.equal(newJob.job.context.tenure, 'tenure-I2')
  } finally {
    world.close()
  }
})

await scenario('H5 空岗：事件通知保留等待后续任职，不判失败也不投递', () => {
  const world = bootstrap({ hybridProjects: ['alpha'] })
  try {
    // 追加一个空岗 alpha:p4。
    world.posts.push({
      ...makePost({ postId: 'alpha:p4', name: 'p4', layer: 'domain', project: 'alpha', owner: 'session-0', tenure: 'tenure-P4' }),
      ownerSessionId: null,
      history: [],
      tenure: undefined,
    })
    world.writeBook()
    const hook = world.svc.handle('hook.create', {
      actor: sessionActor('session-A'), operationId: 'hook-1', targetPostId: 'alpha:p4', match: { eventTypes: ['task.started'] },
    })
    assert.ok(hook.hookId)
    const publish = world.svc.handle('event.publish', {
      actor: sessionActor('session-B'), eventType: 'task.started', taskId: 'task-5', summary: 'start', operationId: 'ev-1',
    })
    assert.equal(publish.notifications, 2)
    const queued = world.store.inspect().deliveries.find((row) => row.hook_id === hook.hookId)
    assert.equal(queued.state, 'queued')
    assert.equal(queued.target_session, null)
    assert.deepEqual(claimKind(world, 'session-A', 'event').job.notification.oversight.directPostIds, ['alpha:p4'])

    // 后续任职后可以领取。
    const post = world.posts.find((row) => row.postId === 'alpha:p4')
    post.ownerSessionId = 'session-I3'
    post.history = [entry('session-I3', 'session-X', 'tenure-I3')]
    world.writeBook()
    world.register('session-I3')
    const job = claimKind(world, 'session-I3', 'event')
    assert.ok(job)
    assert.equal(job.job.targetSessionId, 'session-I3')
  } finally {
    world.close()
  }
})

await scenario('H6 旧库迁移：保留原消息、原投递和项目挂钩', () => {
  const dir = tempDir()
  writeBook(dir, basePosts())
  const databaseFile = path.join(dir, 'legacy', 'store.sqlite')
  fs.mkdirSync(path.dirname(databaseFile), { recursive: true })
  const legacy = new DatabaseSync(databaseFile)
  try {
    legacy.exec(`
      CREATE TABLE messages (
        id TEXT PRIMARY KEY,
        scope_layer TEXT, scope_project TEXT,
        sender_session TEXT, sender_post TEXT,
        target_type TEXT, target_id TEXT,
        target_session TEXT, target_post TEXT, tenure TEXT,
        text TEXT, intent TEXT, policy TEXT, requested_policy TEXT,
        response_required INTEGER,
        correlation TEXT, reply_to TEXT, warnings TEXT,
        status TEXT, created INTEGER, updated INTEGER,
        op_principal TEXT, op_id TEXT
      );
      CREATE TABLE deliveries (
        id TEXT PRIMARY KEY,
        message_id TEXT, kind TEXT,
        scope_layer TEXT, scope_project TEXT,
        sender_session TEXT, sender_post TEXT,
        target_type TEXT, target_id TEXT,
        target_session TEXT, target_post TEXT, tenure TEXT,
        state TEXT, policy TEXT, requested_policy TEXT, intent TEXT,
        attempts INTEGER, created INTEGER, ready INTEGER, updated INTEGER,
        lease TEXT, until INTEGER, worker TEXT, instance TEXT, generation TEXT,
        attempt_id TEXT, attempt_at INTEGER, claim_source TEXT,
        evidence TEXT, text TEXT, data TEXT
      );
      CREATE TABLE hooks (
        id TEXT PRIMARY KEY, project TEXT NOT NULL, target_post TEXT NOT NULL,
        event_types TEXT NOT NULL, content TEXT NOT NULL, policy TEXT NOT NULL, status TEXT NOT NULL,
        created_by TEXT, created_tenure TEXT, created INTEGER, revoked_by TEXT, revoked_tenure TEXT,
        revoked INTEGER, revoke_operation TEXT
      );
      CREATE TABLE message_delivery_events (
        id INTEGER PRIMARY KEY, message_id TEXT NOT NULL, state TEXT NOT NULL,
        recorded INTEGER NOT NULL, source TEXT NOT NULL, evidence_kind TEXT
      );
    `)
    const stamp = BASE
    legacy.prepare(`INSERT INTO messages (id, scope_layer, scope_project, sender_session, target_type, target_id,
        target_session, target_post, tenure, text, intent, policy, requested_policy, status, created, updated)
      VALUES ('msg_legacy', 'project', 'alpha', 'session-A', 'post', 'alpha:p3', 'session-I', 'alpha:p3',
        'tenure-I1', 'legacy message', 'task', 'queue', 'queue', 'accepted', ?, ?)`).run(stamp, stamp)
    legacy.prepare(`INSERT INTO deliveries (id, message_id, kind, scope_layer, scope_project, target_type, target_id,
        target_session, target_post, tenure, state, policy, requested_policy, intent, attempts, created, ready, updated, text)
      VALUES ('dly_legacy', 'msg_legacy', 'message', 'project', 'alpha', 'post', 'alpha:p3', 'session-I',
        'alpha:p3', 'tenure-I1', 'queued', 'queue', 'queue', 'task', 0, ?, ?, ?, 'legacy message')`).run(stamp, stamp, stamp)
    legacy.prepare(`INSERT INTO hooks (id, project, target_post, event_types, content, policy, status, created)
      VALUES ('hook_legacy', 'alpha', 'alpha:p3', ?, 'summary', 'inject', 'active', ?)`).run('["task.blocked"]', stamp)
  } finally {
    legacy.close()
  }

  const store = openCommunicationStore({ databaseFile, stateDir: dir, clock: () => BASE, meshProjects: ['alpha'], hostIds: ['dsh'] })
  try {
    const before = store.inspect()
    assert.equal(before.messages.length, 1)
    assert.equal(before.messages[0].id, 'msg_legacy')
    assert.equal(before.messages[0].text, 'legacy message')
    assert.equal(before.deliveries.length, 1)
    assert.equal(before.deliveries[0].id, 'dly_legacy')
    assert.equal(before.deliveries[0].message_id, 'msg_legacy')
    const legacyReceipt = store.queryMessageDelivery({ messageId: 'msg_legacy' }, { projects: ['alpha'] })
    assert.equal(legacyReceipt.historyComplete, false)
    assert.equal(legacyReceipt.deliveryState, 'queued')
    assert.deepEqual(legacyReceipt.timeline, [
      { state: 'accepted', recordedAt: new Date(BASE).toISOString(), source: 'send', evidenceKind: null },
    ])

    // 补列 + 建索引都在打开时完成；旧行 hook_id 保持 NULL。
    const raw = new DatabaseSync(databaseFile)
    try {
      const columns = raw.prepare('PRAGMA table_info(deliveries)').all().map((row) => row.name)
      assert.ok(columns.includes('hook_id'))
      assert.ok(raw.prepare('PRAGMA table_info(message_delivery_events)').all().some((column) => column.name === 'control_details'))
      const index = raw.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='deliveries_hook'").get()
      assert.ok(index)
      const row = raw.prepare('SELECT * FROM deliveries WHERE id = ?').get('dly_legacy')
      assert.equal(row.message_id, 'msg_legacy')
      assert.equal(row.hook_id, null)
      assert.equal(row.disclosure_id, null)
      const migratedHook = raw.prepare("SELECT scope_layer, disclosure_id FROM hooks WHERE id='hook_legacy'").get()
      assert.equal(migratedHook.scope_layer, 'project')
      assert.equal(migratedHook.disclosure_id, null)
    } finally {
      raw.close()
    }

    // 迁移后挂钩功能可用，且不会动旧消息/旧投递。
    const svc = createCommunicationService({ store })
    register(svc, 'session-A')
    register(svc, 'session-B')
    const hook = svc.handle('hook.create', {
      actor: sessionActor('session-A'), operationId: 'hook-legacy-1', targetPostId: 'alpha:p3',
      match: { eventTypes: ['task.completed'] },
    })
    assert.ok(hook.hookId)
    const published = svc.handle('event.publish', {
      actor: sessionActor('session-B'), eventType: 'task.completed', taskId: 'task-legacy', summary: 'after migration', operationId: 'ev-legacy-1',
    })
    assert.equal(published.notifications, 2)
    const after = store.inspect()
    assert.equal(after.messages.length, 1)
    assert.equal(after.messages[0].id, 'msg_legacy')
    assert.equal(after.deliveries.length, 3)
    assert.equal(after.deliveries.find((item) => item.id === 'dly_legacy').message_id, 'msg_legacy')
  } finally {
    store.close()
  }
})

await scenario('H7 项目默认策略持久保存，只用于新挂钩，旧创建请求可重放', () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  try {
    const alpha = { project: 'alpha' }
    const viewer = { projects: ['alpha', 'beta'] }
    const manager = { manageProjects: ['alpha'] }
    const create = (operationId, fields = {}) => world.svc.handle('hook.create', {
      actor: sessionActor('session-A'), operationId, targetPostId: 'alpha:p3',
      match: { eventTypes: ['task.completed'] }, ...fields,
    })

    assert.deepEqual(world.svc.getProjectEventDeliveryDefaults(alpha, viewer), {
      ok: true, project: 'alpha', canManage: false, policy: 'inject', updatedAt: null, availablePolicies: ['inject', 'wake'],
    })
    expectFail(() => world.svc.getProjectEventDeliveryDefaults({ project: 'beta' }, manager), 'event-delivery-settings-denied', 403)
    expectFail(() => world.svc.setProjectEventDeliveryDefaults({ ...alpha, policy: 'wake', grants: manager }, viewer), 'event-delivery-settings-denied', 403)
    expectFail(() => world.svc.setProjectEventDeliveryDefaults({ ...alpha, policy: 'queue' }, manager), 'invalid-hook-policy', 400)
    expectFail(() => world.svc.handle('settings.event-delivery.set', { ...alpha, policy: 'wake', grants: manager }), 'unknown-operation', 404)

    const original = create('settings-before-change')
    const legacy = create('settings-legacy', { policy: 'inject' })
    const raw = new DatabaseSync(path.join(world.dir, 'store', 'comm.sqlite'))
    try {
      const { policySource, ...legacyReceipt } = legacy
      raw.prepare("UPDATE operations SET result=? WHERE operation='hook.create' AND operation_id=?")
        .run(JSON.stringify(legacyReceipt), legacy.operationId)
    } finally {
      raw.close()
    }

    const configured = world.svc.setProjectEventDeliveryDefaults({ ...alpha, policy: 'wake' }, manager)
    assert.equal(configured.policy, 'wake')
    assert.equal(configured.canManage, true)
    world.advance(1_000)
    assert.equal(world.svc.setProjectEventDeliveryDefaults({ ...alpha, policy: 'wake' }, manager).updatedAt, configured.updatedAt)
    world.reopen()
    assert.deepEqual(world.svc.getProjectEventDeliveryDefaults(alpha, manager), configured)
    assert.equal(world.svc.getProjectEventDeliveryDefaults({ project: 'beta' }, viewer).policy, 'inject')

    assert.deepEqual(create(original.operationId), { ...original, replayed: true })
    assert.equal(create(legacy.operationId).hookId, legacy.hookId)
    assert.equal(world.store.inspect().hooks.find((hook) => hook.id === original.hookId).policy, 'inject')
    const inherited = create('settings-after-change')
    assert.equal(inherited.policy, 'wake')
    assert.equal(inherited.policySource, 'project-default')
    expectFail(() => create(inherited.operationId, { policy: 'wake' }), 'operation-conflict', 409)
    const explicit = create('settings-explicit', { policy: 'inject' })
    assert.equal(explicit.policy, 'inject')
    assert.equal(explicit.policySource, 'explicit')
    assert.equal(world.svc.setProjectEventDeliveryDefaults({ ...alpha, policy: 'inject' }, manager).policy, 'inject')
  } finally {
    world.close()
  }
})

await scenario('H8 星形项目集中通知主岗，切换前的挂钩不能继续投递', () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  const create = (targetPostId, operationId) => world.svc.handle('hook.create', {
    actor: sessionActor('session-A'), targetPostId, operationId, match: { eventTypes: ['task.blocked'] },
  })
  const publish = (sessionId, operationId) => world.svc.handle('event.publish', {
    actor: sessionActor(sessionId), operationId, taskId: operationId, eventType: 'task.blocked', summary: 'Needs review',
  })
  try {
    const hook = create('alpha:p3', 'hook-before-switch')
    const beforeSubmitting = publish('session-B', 'before-submitting')
    const submitted = start(world, claimKind(world, 'session-I', 'event').job).job
    publish('session-B', 'before-claimed')
    const claimed = claimKind(world, 'session-I', 'event').job
    const beforeQueued = publish('session-B', 'before-queued')

    world.reopen({ mesh: [] })
    expectFail(() => create('alpha:p3', 'hook-new'), 'star-event-hooks-disabled', 409)
    expectFail(() => create('alpha:main', 'hook-main'), 'star-event-hooks-disabled', 409)
    expectFail(() => start(world, claimed), 'star-event-hooks-disabled', 409)
    assert.equal(finish(world, submitted, 'delivered', { kind: 'host-call' }).job.state, 'delivered')
    assert.equal(claimKind(world, 'session-I', 'event'), null)
    assert.equal(world.store.inspect().deliveries.filter((row) => row.hook_id === hook.hookId && row.state === 'failed').length, 1)

    const ordinary = publish('session-B', 'after-switch')
    assert.equal(ordinary.notifications, 1)
    const mainJobs = drainClaims(world, 'session-A')
    const mainJob = mainJobs.find((job) => job.notification?.eventId === ordinary.eventId)
    assert.equal(mainJob.policy, 'wake')
    assert.deepEqual(mainJob.notification.oversight.directPostIds, [])
    assert.deepEqual(mainJobs.find((job) => job.notification?.eventId === beforeQueued.eventId).notification.oversight.directPostIds, [])
    assert.deepEqual(mainJobs.find((job) => job.notification?.eventId === beforeSubmitting.eventId).notification.oversight.directPostIds, ['alpha:p3'])
    assert.equal(publish('session-A', 'main-event').notifications, 0)
    assert.equal(claimKind(world, 'session-I', 'event'), null)
  } finally {
    world.close()
  }
})

await scenario('D1 来源主岗批准、撤销字段级事件披露，体系流与项目流隔离', () => {
  const world = bootstrap()
  try {
    const publish = (operationId) => world.svc.handle('event.publish', {
      actor: sessionActor('session-B'), operationId, eventType: 'task.blocked', taskId: operationId, summary: 'private project details',
    })
    const first = publish('disclosure-source-1')
    const second = publish('disclosure-source-2')
    const date = path.basename(eventFile(world.dir, new Date(first.recordedAt)), '.jsonl')
    const systemQuery = { date, scope: { layer: 'system' } }
    const systemGrant = { system: true }
    const querySystem = (more) => world.svc.queryWorkEvents({ ...systemQuery, ...more }, systemGrant)
    const disclose = (session, operationId, args = {}) => world.svc.handle('event.disclose', {
      actor: sessionActor(session), operationId, eventId: first.eventId, ...args,
    })
    const revoke = (session, disclosureId, operationId) => world.svc.handle('event.disclosure.revoke', {
      actor: sessionActor(session), disclosureId, operationId,
    })
    const before = world.store.stats()
    assert.deepEqual(querySystem().events, [])
    expectFail(() => world.svc.queryWorkEvents(systemQuery, { projects: ['alpha'] }), 'event-scope-denied', 403)
    expectFail(() => disclose('session-B', 'deny-ordinary'), 'disclosure-requires-project-main', 403)
    expectFail(() => disclose('session-S', 'deny-system'), 'disclosure-requires-project-main', 403)
    expectFail(() => disclose('session-C', 'deny-foreign'), 'disclosure-source-not-found', 404)
    expectFail(() => disclose('session-A', 'deny-fields', { fields: ['*'] }), 'unsupported-disclosure-field', 400)
    expectFail(() => disclose('session-A', 'deny-filter', { targetProject: 'beta' }), 'unsupported-disclosure-option', 400)
    assert.deepEqual(world.store.stats(), before)

    const approved = disclose('session-A', 'approve-disclosure', { fields: ['taskId'] })
    assert.equal(approved.status, 'active')
    assert.deepEqual(disclose('session-A', 'approve-disclosure', { fields: ['taskId', 'taskId'] }), { ...approved, replayed: true })
    expectFail(() => disclose('session-A', 'approve-disclosure', { fields: ['summary'] }), 'operation-conflict', 409)
    expectFail(() => disclose('session-A', 'already-active'), 'disclosure-already-active', 409)
    assert.equal(world.store.stats().deliveries, before.deliveries)
    assert.equal(world.store.stats().workEvents, before.workEvents)

    const metadataOnly = disclose('session-A', 'disclose-metadata', { eventId: second.eventId })
    const page = querySystem({ limit: 1 })
    assert.equal(page.events[0].eventId, metadataOnly.disclosureId)
    assert.deepEqual(page.events[0].payload, {})
    assert.equal(page.nextCursor, metadataOnly.disclosureId)
    const disclosed = querySystem({ before: page.nextCursor }).events[0]
    assert.equal(disclosed.eventId, approved.disclosureId)
    assert.deepEqual(disclosed.scope, { layer: 'system' })
    assert.deepEqual(disclosed.source, { kind: 'disclosure', project: 'alpha', eventId: first.eventId, authority: 'declared' })
    assert.deepEqual(disclosed.payload, { taskId: 'disclosure-source-1' })
    assert.equal(disclosed.actor, undefined)
    const workspace = { date, scope: { layer: 'workspace' } }
    const both = world.svc.queryWorkEventFeed(workspace, { workspace: true, system: true, projects: ['alpha'] })
    assert.equal(both.totals.dateTotal, 2)
    assert.deepEqual(both.events.map((event) => event.eventId).sort(), [first.eventId, second.eventId].sort())
    const redacted = world.svc.queryWorkEventFeed(workspace, { workspace: true, system: true })
    assert.equal(redacted.totals.total, 2)
    assert.deepEqual(redacted.events.find((event) => event.eventId === approved.disclosureId).payload, { taskId: 'disclosure-source-1' })
    expectFail(() => world.svc.queryWorkEventFeed(workspace, { system: true }), 'event-scope-denied', 403)

    world.reopen()
    handoff(world.dir, world.posts, 'alpha:main', 'session-I', 'disclosure-main-handoff')
    expectFail(() => revoke('session-C', metadataOnly.disclosureId, 'foreign-revoke'), 'disclosure-source-not-found', 404)
    expectFail(() => revoke('session-A', metadataOnly.disclosureId, 'old-main-revoke'), 'disclosure-requires-project-main', 403)
    const withdrawn = revoke('session-I', metadataOnly.disclosureId, 'source-main-revoke')
    assert.equal(withdrawn.status, 'revoked')
    assert.deepEqual(revoke('session-I', metadataOnly.disclosureId, 'source-main-revoke'), { ...withdrawn, replayed: true })
    assert.deepEqual(querySystem().events, [disclosed])
    assert.deepEqual(querySystem({ before: page.nextCursor }).events, [disclosed])
    const projectFeed = world.svc.queryWorkEvents({ date, scope: { layer: 'project', project: 'alpha' } }, { projects: ['alpha'] })
    assert.equal(projectFeed.events.find((event) => event.eventId === second.eventId).payload.summary, 'private project details')
    const approvedSummary = disclose('session-I', 'approve-summary', { eventId: second.eventId, fields: ['summary'] })
    assert.notEqual(approvedSummary.disclosureId, metadataOnly.disclosureId)
    assert.deepEqual(querySystem().events[0].payload, { summary: 'private project details' })
  } finally {
    world.close()
  }
})

await scenario('D2 体系层与二次挂钩：从已收到的披露派生字段，绑定接收项目岗位', () => {
  const world = bootstrap()
  const operation = (name, session, input) => world.svc.handle(name, {
    ...input, actor: sessionActor(session), operationId: input.operationId ?? randomUUID(),
  })
  const systemHook = (session, targetPostId, content) => operation('hook.create', session, {
    targetPostId, scope: { layer: 'system' }, match: { eventTypes: ['task.completed'] }, grant: { content },
  })
  const forward = (session, post, disclosureId, input = {}) => operation('hook.forward', session, {
    disclosureId, targetPostId: post, ...input,
  })
  try {
    expectFail(() => systemHook('session-B', 'alpha:p2', 'body'), 'system-hook-requires-current-main', 403)
    expectFail(() => systemHook('session-A', 'beta:main', 'body'), 'system-hook-requires-current-main', 403)
    const beta = systemHook('session-C', 'beta:main', 'summary')
    assert.equal(beta.policySource, 'system-default')
    assert.deepEqual(beta.scope, { layer: 'system' })
    const system = systemHook('session-S', 'org:system', 'body')
    expectFail(() => operation('hook.revoke', 'session-A', { hookId: system.hookId }), 'system-hook-requires-current-main', 403)

    const work = operation('event.publish', 'session-B', {
      eventType: 'task.completed', taskId: 'unapproved-task', summary: 'ONLY-AUTHORISED-SUMMARY',
    })
    assert.equal(work.notifications, 1)
    assert.equal(claim(world, 'session-C').job, null)
    const request = { eventId: work.eventId, fields: ['summary'], operationId: 'disclose-1' }
    const disclosure = operation('event.disclose', 'session-A', request)
    assert.equal(disclosure.notifications, 2)
    assert.equal(operation('event.disclose', 'session-A', request).replayed, true)
    expectFail(() => forward('session-C', 'beta:p4', disclosure.disclosureId), 'disclosure-not-received', 404)
    assert.equal(claim(world, 'session-D').job, null)

    const betaJob = claimKind(world, 'session-C', 'event').job
    assert.deepEqual(betaJob.scope, { layer: 'system' })
    assert.equal(betaJob.notification.stage, 'system')
    assert.equal(betaJob.notification.disclosureId, disclosure.disclosureId)
    assert.equal(betaJob.notification.content, 'summary')
    assert.doesNotMatch(JSON.stringify(betaJob), /unapproved-task|ONLY-AUTHORISED-SUMMARY|session-B|alpha:p2/)
    start(world, betaJob)
    expectFail(() => forward('session-C', 'beta:p4', disclosure.disclosureId), 'disclosure-not-received', 404)
    finish(world, betaJob, 'delivered')
    expectFail(() => forward('session-C', 'beta:p4', disclosure.disclosureId, { grant: { content: 'body' } }), 'disclosure-body-not-received', 403)
    expectFail(() => forward('session-C', 'alpha:p3', disclosure.disclosureId), 'cross-project-denied', 403)

    const systemJob = claimKind(world, 'session-S', 'event').job
    assert.equal(systemJob.notification.body, undefined)
    assert.doesNotMatch(JSON.stringify(systemJob), /unapproved-task|session-B|alpha:p2/)
    assert.deepEqual(start(world, systemJob).job.notification.body, { summary: 'ONLY-AUTHORISED-SUMMARY' })
    finish(world, systemJob, 'delivered')
    expectFail(() => forward('session-S', 'beta:p4', disclosure.disclosureId), 'cross-project-denied', 403)

    world.handoff('beta:main', 'session-NewMain', 'new-main-received-role')
    world.register('session-NewMain')
    expectFail(() => forward('session-C', 'beta:p4', disclosure.disclosureId), 'cross-project-denied', 403)
    const forwarded = forward('session-NewMain', 'beta:p4', disclosure.disclosureId, { operationId: 'forward-1' })
    assert.equal(forwarded.notifications, 1)
    assert.equal(forward('session-NewMain', 'beta:p4', disclosure.disclosureId, { operationId: 'forward-1' }).replayed, true)
    expectFail(() => forward('session-NewMain', 'beta:p4', disclosure.disclosureId), 'disclosure-forward-already-active', 409)
    const forwardedJob = claimKind(world, 'session-D', 'event').job
    assert.deepEqual(forwardedJob.scope, { layer: 'project', project: 'beta' })
    assert.equal(forwardedJob.notification.stage, 'forwarded')
    assert.equal(forwardedJob.notification.sourceProject, 'alpha')
    assert.equal(forwardedJob.notification.disclosureId, disclosure.disclosureId)
    assert.doesNotMatch(JSON.stringify(forwardedJob), /unapproved-task|ONLY-AUTHORISED-SUMMARY|session-B|alpha:p2/)
    assert.equal(world.store.inspect().deliveries.filter((row) => row.disclosure_id === disclosure.disclosureId).length, 3)
  } finally {
    world.close()
  }
})

await scenario('D3 源头撤销同时停止两层的排队和已领取通知，保留已经开始的提交', () => {
  const world = bootstrap()
  const call = (name, session, input) => world.svc.handle(name, {
    ...input, actor: sessionActor(session), operationId: input.operationId ?? randomUUID(),
  })
  try {
    const types = { eventTypes: ['task.completed'] }
    for (const [session, post] of [['session-C', 'beta:main'], ['session-S', 'org:system'], ['session-A', 'alpha:main']]) {
      call('hook.create', session, { targetPostId: post, scope: { layer: 'system' }, match: types, grant: { content: 'body' } })
    }
    const work = call('event.publish', 'session-B', { eventType: 'task.completed', taskId: 'public-task', summary: 'public-summary' })
    const { disclosureId, notifications } = call('event.disclose', 'session-A', { eventId: work.eventId, fields: ['taskId', 'summary'] })
    assert.equal(notifications, 3)
    const beta = claimKind(world, 'session-C', 'event').job
    start(world, beta)
    finish(world, beta, 'delivered')
    const forward = call('hook.forward', 'session-C', {
      disclosureId, targetPostId: 'beta:p4', grant: { content: 'body' }, operationId: 'forward-d3',
    })
    const target = claimKind(world, 'session-D', 'event').job
    assert.equal(target.notification.hookId, forward.hookId)
    assert.equal(target.notification.body, undefined, '撤销前已领取但尚未提交的作业不释放正文')
    const system = claimKind(world, 'session-S', 'event').job
    start(world, system)

    const revoke = call('event.disclosure.revoke', 'session-A', { disclosureId })
    assert.equal(revoke.cancelledDeliveries, 2, '一条体系层排队通知和一条项目层已领取通知')
    expectFail(() => start(world, target), 'invalid-delivery-transition', 409)
    const sourceMainNotice = claimKind(world, 'session-A', 'event').job
    assert.equal(sourceMainNotice.scope.layer, 'project')
    assert.equal(sourceMainNotice.notification.disclosureId, undefined)
    assert.equal(claimKind(world, 'session-A', 'event'), null)
    expectFail(() => call('hook.forward', 'session-C', {
      disclosureId, targetPostId: 'beta:p4', grant: { content: 'body' }, operationId: 'forward-d3',
    }), 'disclosure-not-received', 404)
    assert.equal(finish(world, system, 'delivered').job.state, 'delivered')
    assert.equal(world.store.inspect().deliveries.find((row) => row.id === target.deliveryId).state, 'failed')
    const date = new Date(world.clock()).toLocaleDateString('sv-SE')
    assert.equal(world.svc.queryWorkEvents({ date, scope: { layer: 'system' } }, { system: true }).events.length, 0)
  } finally {
    world.close()
  }
})

await scenario('T1 产物精确版本与任务等待：全条件就绪后，通知随岗位换任且只生成一次', () => {
  const world = bootstrap()
  const handle = (name, session, payload) => world.svc.handle(name, {
    ...payload, actor: sessionActor(session), operationId: payload.operationId ?? randomUUID(),
  })
  const activity = (session, taskId, eventType = 'task.started') => handle('event.publish', session, { eventType, taskId, summary: 'PRIVATE-TASK-TEXT' })
  const task = (session, postId, taskId) => handle('task.get', session, { postId, taskId })
  const api = { artifactId: 'api', version: '1' }
  const nextApi = { artifactId: 'api', version: '2' }
  const schema = { artifactId: 'schema', version: '1' }
  try {
    expectFail(() => handle('artifact.register', 'session-B', { ...api, taskId: 'backend' }), 'producer-task-not-found', 404)
    activity('session-B', 'backend')
    activity('session-I', 'frontend')
    for (const address of [api, nextApi, schema]) handle('artifact.register', 'session-B', { ...address, taskId: 'backend' })
    expectFail(() => handle('artifact.get', 'session-C', api), 'artifact-not-found', 404)
    expectFail(() => handle('task.wait', 'session-C', { postId: 'alpha:p3', taskId: 'frontend' }), 'task-post-forbidden', 403)
    expectFail(() => handle('task.wait', 'session-B', { postId: 'alpha:p3', taskId: 'frontend' }), 'task-post-forbidden', 403)
    expectFail(() => handle('task.wait', 'session-I', { taskId: 'frontend', requirements: [{ artifactId: 'missing', version: '1' }] }), 'artifact-not-found', 404)

    const wait = { postId: 'alpha:p3', taskId: 'frontend', requirements: [schema, api, api], policy: 'wake', operationId: 'task-wait-test' }
    const requested = handle('task.wait', 'session-A', wait)
    assert.equal(requested.wait.state, 'waiting')
    assert.equal(requested.wait.requirements.length, 2)
    assert.equal(handle('task.wait', 'session-A', { ...wait, requirements: [api, schema] }).replayed, true)
    expectFail(() => handle('artifact.ready', 'session-A', api), 'artifact-producer-required', 403)
    activity('session-I', 'frontend', 'task.progressed')
    assert.equal(task('session-I', 'alpha:p3', 'frontend').state, 'waiting')
    assert.equal(handle('artifact.ready', 'session-B', nextApi).readyTasks, 0)
    assert.equal(handle('artifact.ready', 'session-B', api).readyTasks, 0)
    assert.equal(handle('artifact.get', 'session-I', api).artifact.state, 'ready')
    assert.equal(task('session-B', 'alpha:p2', 'backend').state, 'running')
    activity('session-B', 'backend', 'task.completed')
    assert.equal(task('session-I', 'alpha:p3', 'frontend').state, 'waiting')

    world.reopen()
    assert.equal(handle('artifact.ready', 'session-B', { ...schema, operationId: 'schema-ready' }).readyTasks, 1)
    assert.equal(handle('artifact.ready', 'session-B', { ...schema, operationId: 'schema-ready' }).replayed, true)
    assert.equal(handle('artifact.ready', 'session-B', schema).readyTasks, 0)
    assert.equal(task('session-I', 'alpha:p3', 'frontend').state, 'ready')
    const rows = world.store.inspect().deliveries.filter((row) => row.wait_id === requested.wait.waitId)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].state, 'queued')
    world.handoff('alpha:p3', 'session-NewWorker', 'new-dependency-holder')
    world.register('session-NewWorker')
    assert.equal(claimKind(world, 'session-I', 'event'), null)
    expectFail(() => task('session-I', 'alpha:p3', 'frontend'), 'task-post-forbidden', 403)
    const { job } = claimKind(world, 'session-NewWorker', 'event')
    assert.equal(job.policy, 'wake')
    assert.equal(job.notification.eventType, 'task.ready')
    assert.deepEqual(job.notification.dependency, { waitId: requested.wait.waitId, requirements: [api, schema] })
    assert.doesNotMatch(JSON.stringify(job), /PRIVATE-TASK-TEXT/)
    start(world, job)
    finish(world, job, 'visible')
    activity('session-NewWorker', 'frontend', 'task.progressed')
    assert.equal(task('session-NewWorker', 'alpha:p3', 'frontend').state, 'running')
    assert.equal(task('session-NewWorker', 'alpha:p3', 'frontend').wait.state, 'resumed')

    const date = new Date(world.clock()).toLocaleDateString('sv-SE')
    const feed = world.svc.queryWorkEvents({ date, scope: { layer: 'project', project: 'alpha' } }, { projects: ['alpha'] }).events
    assert.equal(feed.find((event) => event.eventType === 'artifact.ready')?.source.authority, 'producer')
    assert.equal(feed.filter((event) => event.eventType === 'task.ready').length, 1)
    assert.equal(feed.find((event) => event.eventType === 'task.ready')?.source.authority, 'computed')
    const traceLookup = { eventId: job.notification.eventId, scope: { layer: 'project', project: 'alpha' } }
    const grants = { projects: ['alpha'] }
    const trace = world.svc.queryWorkEventRelations(traceLookup, grants)
    assert.equal(trace.dependency.waitId, requested.wait.waitId)
    assert.deepEqual(trace.dependency.requirements, [api, schema].map((address) => ({ ...address,
      readyEventId: feed.find((event) => event.eventType === 'artifact.ready' && event.payload.artifactId === address.artifactId &&
        event.payload.version === address.version).eventId,
    })))
    assert.deepEqual(world.svc.queryWorkEventRelations({ ...traceLookup, eventId: trace.dependency.requirements[0].readyEventId }, grants).artifact, api)
    const notified = world.svc.queryWorkEventNotifications(traceLookup, grants).notifications[0]
    assert.equal(notified.waitId, requested.wait.waitId)
    assert.equal(notified.hookId, null)
  } finally {
    world.close()
  }
})

await scenario('T2 人工等待、取消未提交通知及防止循环依赖', () => {
  const world = bootstrap()
  const handle = (name, session, payload) => world.svc.handle(name, {
    ...payload, actor: sessionActor(session), operationId: payload.operationId ?? randomUUID(),
  })
  const a = { artifactId: 'A', version: '1' }
  const b = { artifactId: 'B', version: '1' }
  try {
    for (const [session, taskId, artifact] of [['session-B', 'ta', a], ['session-I', 'tb', b]]) {
      handle('event.publish', session, { eventType: 'task.started', taskId, summary: 'fixture' })
      handle('artifact.register', session, { ...artifact, taskId })
    }
    expectFail(() => handle('event.publish', 'session-B', { eventType: 'artifact.ready', taskId: 'ta', summary: 'forged' }), 'invalid-work-event-type', 400)
    expectFail(() => handle('task.wait', 'session-B', { taskId: 'ta', requirements: [a] }), 'task-self-dependency', 409)
    const first = handle('task.wait', 'session-B', { taskId: 'ta', requirements: [b] })
    expectFail(() => handle('task.wait', 'session-I', { taskId: 'tb', requirements: [a] }), 'task-dependency-cycle', 409)
    handle('task.clear-wait', 'session-B', { taskId: 'ta', waitId: first.wait.waitId })

    const manual = handle('task.wait', 'session-B', { taskId: 'independent', reason: '人工确认' })
    assert.equal(manual.wait.state, 'waiting')
    assert.equal(handle('artifact.ready', 'session-I', b).readyTasks, 0)
    assert.equal(handle('task.get', 'session-B', { taskId: 'independent' }).state, 'waiting')
    handle('task.clear-wait', 'session-B', { taskId: 'independent', waitId: manual.wait.waitId })
    assert.equal(handle('task.get', 'session-B', { taskId: 'independent' }).state, 'untracked')

    const ready = handle('task.wait', 'session-B', { taskId: 'ta', requirements: [b] })
    assert.equal(ready.wait.state, 'ready')
    const { job } = claimKind(world, 'session-B', 'event')
    expectFail(() => handle('task.clear-wait', 'session-B', { taskId: 'ta', waitId: first.wait.waitId }), 'task-wait-not-found', 404)
    handle('task.clear-wait', 'session-B', { taskId: 'ta', waitId: ready.wait.waitId })
    assert.equal(world.store.inspect().deliveries.find((row) => row.id === job.deliveryId).state, 'failed')
    expectFail(() => start(world, job), 'invalid-delivery-transition', 409)
    const latest = handle('task.wait', 'session-B', { taskId: 'ta', requirements: [b] })
    handle('event.publish', 'session-B', { eventType: 'task.blocked', taskId: 'ta', summary: 'another blocker' })
    assert.equal(handle('task.get', 'session-B', { taskId: 'ta' }).state, 'blocked')
    assert.equal(world.store.inspect().deliveries.find((row) => row.wait_id === latest.wait.waitId).state, 'failed')
  } finally {
    world.close()
  }
})

await scenario('T3 验收绑定当前完成记录，不能由普通岗声明，也不会跨任务沿用', () => {
  const world = bootstrap()
  const call = (name, session, payload) => world.svc.handle(name, {
    ...payload, actor: sessionActor(session), operationId: payload.operationId ?? randomUUID(),
  })
  const work = (eventType) => call('event.publish', 'session-B', { eventType, taskId: 'release', summary: 'work' })
  try {
    const completion = work('task.completed')
    const subject = { postId: 'alpha:p2', taskId: 'release', completionEventId: completion.eventId }
    assert.equal(call('task.get', 'session-A', subject).verification, null)
    expectFail(() => call('task.verify', 'session-B', subject), 'task-verifier-required', 403)
    expectFail(() => call('task.verify', 'session-C', subject), 'task-post-forbidden', 403)
    expectFail(() => call('event.publish', 'session-B', { eventType: 'task.verified', taskId: 'release', summary: 'forged' }), 'invalid-work-event-type', 400)
    const receipt = call('task.verify', 'session-A', { ...subject, summary: '验收备注' })
    assert.equal(receipt.verification.verifiedByPostId, 'alpha:main')
    assert.equal(receipt.verification.completionEventId, completion.eventId)
    const lookup = { eventId: receipt.verification.eventId, scope: { layer: 'project', project: 'alpha' } }
    assert.equal(world.svc.queryWorkEventRelations(lookup, { projects: ['alpha'] }).completionEventId, completion.eventId)
    assert.equal(call('task.verify', 'session-A', subject).unchanged, true)
    assert.deepEqual(call('task.get', 'session-B', subject).verification, receipt.verification)
    assert.doesNotMatch(JSON.stringify(receipt), /验收备注/)
    work('task.started')
    const next = work('task.completed')
    assert.equal(call('task.get', 'session-B', subject).verification, null)
    expectFail(() => call('task.verify', 'session-A', subject), 'task-completion-changed', 409)
    assert.notEqual(call('task.verify', 'session-A', { ...subject, completionEventId: next.eventId }).verification.eventId, receipt.verification.eventId)
  } finally {
    world.close()
  }
})

// ───────────────────────────── RQ1–RQ3 原生提问代答

await scenario('RQ1 原生提问：普通岗发起→主岗换任→新主岗列/答→来源实例读取，通知不带正文', () => {
  const world = bootstrap()
  try {
    const questions = [{ id: 'q1', question: 'Which color?', header: '颜色', options: [{ label: 'red' }, { label: 'blue' }] }]
    const open = (fields = {}) => world.svc.handle('request.open', {
      actor: sessionActor('session-B'), operationId: 'req-1', questions, ...fields,
    })
    const first = open()
    assert.equal(first.ok, true, JSON.stringify(first))
    assert.equal(first.project, 'alpha')
    assert.equal(first.state, 'pending')
    assert.ok(first.requestId.startsWith('req_'))
    assert.equal(first.expiresAt, new Date(BASE + 5 * 60_000).toISOString())
    assert.deepEqual(open(), { ...first, replayed: true })
    assert.throws(() => open({ questions: [{ id: 'q1', question: 'different' }] }), { reason: 'operation-conflict' })

    // 自报权限字段/非普通岗/体系岗一律拒绝。
    assert.throws(() => open({ operationId: 'req-spoof', project: 'beta' }), { reason: 'invalid-request-field' })
    assert.throws(() => open({ operationId: 'req-spoof2', assignee: 'session-I' }), { reason: 'invalid-request-field' })
    assert.throws(
      () => world.svc.handle('request.open', { actor: sessionActor('session-A'), operationId: 'req-main', questions }),
      { reason: 'request-project-required' },
    )
    assert.throws(
      () => world.svc.handle('request.open', { actor: sessionActor('session-S'), operationId: 'req-system', questions }),
      { reason: 'request-project-required' },
    )

    // 待办通知：只有 ID，没有问题正文/选项。
    const claimedJob = claimKind(world, 'session-A', 'request')
    assert.ok(claimedJob, '当前主岗应能领取待办通知')
    assert.equal(claimedJob.job.kind, 'request')
    assert.equal(claimedJob.job.messageId, '')
    assert.deepEqual(claimedJob.job.request, { requestId: first.requestId, project: 'alpha', sourcePostId: 'alpha:p2' })
    assert.equal(claimedJob.job.policy, 'inject')
    assert.equal(claimedJob.job.text, undefined)

    // 主岗换任后：旧主岗不能列/答，新主岗可以。
    world.handoff('alpha:main', 'session-A2', 'tenure-A2')
    world.register('session-A2')
    const listFor = (session) => world.svc.handle('request.list', { actor: sessionActor(session), project: 'alpha' })
    const answerFor = (session, operationId, answer) => world.svc.handle('request.answer', {
      actor: sessionActor(session), requestId: first.requestId, operationId, answer,
    })
    assert.throws(() => listFor('session-A'), { reason: 'request-requires-project-main' })
    assert.throws(() => answerFor('session-A', 'ans-old', { answers: [{ id: 'q1', selected: ['blue'] }] }), { reason: 'request-requires-project-main' })
    assert.throws(() => listFor('session-C'), { reason: 'cross-project-denied' })
    assert.throws(() => answerFor('session-C', 'ans-cross', { answers: [{ id: 'q1', selected: ['blue'] }] }), { reason: 'cross-project-denied' })

    const pending = listFor('session-A2')
    assert.equal(pending.requests.length, 1)
    assert.equal(pending.requests[0].requestId, first.requestId)
    assert.deepEqual(pending.requests[0].questions, questions)
    assert.equal(pending.requests[0].state, 'pending')

    assert.throws(() => answerFor('session-A2', 'ans-bad', { answers: [{ id: 'q1', selected: ['green'] }] }), { reason: 'invalid-answer' })
    const answered = answerFor('session-A2', 'ans-1', { answers: [{ id: 'q1', selected: ['blue'] }] })
    assert.equal(answered.state, 'answered')
    assert.throws(() => answerFor('session-A2', 'ans-2', { answers: [{ id: 'q1', selected: ['blue'] }] }), { reason: 'request-already-answered' })
    assert.equal(listFor('session-A2').requests.length, 0)
    assert.equal(world.store.inspect().deliveries.find((row) => row.kind === 'request').state, 'failed')

    // 来源会话（同实例、同创建代次）可以取回决定；其他会话看不到。
    const got = world.svc.handle('request.get', { actor: sessionActor('session-B'), requestId: first.requestId })
    assert.equal(got.state, 'answered')
    assert.deepEqual(got.answer.answers, [{ id: 'q1', selected: ['blue'] }])
    assert.deepEqual(got.answerSource, { requestId: first.requestId, kind: 'project-main', postId: 'alpha:main',
      tenure: 'tenure-A2', answeredAt: new Date(BASE).toISOString() })
    assert.throws(
      () => world.svc.handle('request.get', { actor: sessionActor('session-I'), requestId: first.requestId }),
      { reason: 'request-not-found' },
    )

    // 来源宿主代次被替换后，旧请求不能再执行/读取。
    world.register('session-B', 'gen-2')
    assert.throws(
      () => world.svc.handle('request.get', { actor: sessionActor('session-B', 'gen-2'), requestId: first.requestId }),
      { reason: 'request-source-stale' },
    )
  } finally {
    world.close()
  }
})

await scenario('RQ2 原生提问：超期 fail closed、取消停止待办、回答后不可撤销', () => {
  const world = bootstrap({ requestTtlMs: 60_000 })
  try {
    const questions = [{ id: 'q1', question: 'Continue?' }]
    const open = (operationId) => world.svc.handle('request.open', {
      actor: sessionActor('session-B'), operationId, questions,
    })
    const request = open('req-exp-1')
    world.advance(61_000)
    const list = world.svc.handle('request.list', { actor: sessionActor('session-A'), project: 'alpha' })
    assert.equal(list.requests.length, 0)
    assert.throws(
      () => world.svc.handle('request.answer', {
        actor: sessionActor('session-A'), requestId: request.requestId, operationId: 'ans-exp',
        answer: { answers: [{ id: 'q1', selected: [] }] },
      }),
      { reason: 'request-expired' },
    )
    assert.equal(
      world.svc.handle('request.get', { actor: sessionActor('session-B'), requestId: request.requestId }).state,
      'expired',
    )
    assert.equal(world.store.inspect().deliveries.find((row) => row.kind === 'request').state, 'failed')

    // 取消：停止未开始通知；重复取消幂等；已回答不能撤销。
    const cancelable = open('req-cancel-1')
    const cancelled = world.svc.handle('request.cancel', {
      actor: sessionActor('session-B'), requestId: cancelable.requestId, operationId: 'cancel-1',
    })
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(cancelled.cancelledDeliveries, 1)
    assert.deepEqual(
      world.svc.handle('request.cancel', { actor: sessionActor('session-B'), requestId: cancelable.requestId, operationId: 'cancel-1' }),
      { ...cancelled, replayed: true },
    )
    assert.throws(
      () => world.svc.handle('request.answer', {
        actor: sessionActor('session-A'), requestId: cancelable.requestId, operationId: 'ans-cancelled',
        answer: { answers: [{ id: 'q1', selected: [] }] },
      }),
      { reason: 'request-cancelled' },
    )
    assert.equal(
      world.svc.handle('request.get', { actor: sessionActor('session-B'), requestId: cancelable.requestId }).state,
      'cancelled',
    )

    const answered = open('req-answer-2')
    world.svc.handle('request.answer', {
      actor: sessionActor('session-A'), requestId: answered.requestId, operationId: 'ans-3',
      answer: { answers: [{ id: 'q1', selected: [], custom: 'yes' }] },
    })
    assert.throws(
      () => world.svc.handle('request.cancel', { actor: sessionActor('session-B'), requestId: answered.requestId, operationId: 'cancel-2' }),
      { reason: 'request-already-answered' },
    )
    const kept = world.svc.handle('request.get', { actor: sessionActor('session-B'), requestId: answered.requestId })
    assert.equal(kept.state, 'answered')
    assert.deepEqual(kept.answer.answers, [{ id: 'q1', selected: [], custom: 'yes' }])
    // 审计保留 open/answer。
    const audit = world.store.inspect().requestAudit.filter((row) => row.request_id === answered.requestId).map((row) => row.action)
    assert.deepEqual(audit, ['open', 'answer'])

    // 过了原答复有效期：决定与审计保留，但不再交付答案。
    world.advance(61_000)
    const expiredAnswer = world.svc.handle('request.get', { actor: sessionActor('session-B'), requestId: answered.requestId })
    assert.equal(expiredAnswer.state, 'answered')
    assert.equal(expiredAnswer.answer, undefined)
    assert.equal(expiredAnswer.answerExpired, true)
    assert.deepEqual(
      world.store.inspect().requestAudit.filter((row) => row.request_id === answered.requestId).map((row) => row.action),
      ['open', 'answer'],
    )

    // 超时后取消 fail closed。
    const timedOut = open('req-timeout-cancel')
    world.advance(61_000)
    assert.throws(
      () => world.svc.handle('request.cancel', { actor: sessionActor('session-B'), requestId: timedOut.requestId }),
      { reason: 'request-expired' },
    )
  } finally {
    world.close()
  }
})

await scenario('RQ 原生普通提问的决定绑定来源任期，同一会话重新上岗也不能续用', () => {
  const world = bootstrap()
  try {
    const { requestId } = world.svc.handle('request.open', { actor: sessionActor('session-B'), operationId: 'term-question',
      questions: [{ id: 'q', question: 'Keep the present design?' }] })
    world.handoff('alpha:p2', 'session-Else', 'question-source-leaves')
    world.handoff('alpha:p2', 'session-B', 'question-source-returns')
    assert.equal(world.svc.handle('request.list', { actor: sessionActor('session-A'), project: 'alpha' }).requests.length, 0)
    expectFail(() => world.svc.handle('request.answer', { actor: sessionActor('session-A'), requestId, operationId: 'stale-answer',
      answer: { answers: [{ id: 'q', selected: [], custom: 'Yes' }] } }), 'request-expired', 409)
  } finally { world.close() }
})

await scenario('RQ3 原生提问：输入校验与跨项目/非主岗拒绝', () => {
  const world = bootstrap()
  try {
    const handle = (session, fields) => world.svc.handle('request.open', { actor: sessionActor(session), ...fields })
    assert.throws(() => handle('session-B', { operationId: 'rq-0', questions: [] }), { reason: 'invalid-request-questions' })
    assert.throws(
      () => handle('session-B', { operationId: 'rq-1', questions: [{ id: 'q1', question: 'x', secret: 'token' }] }),
      { reason: 'invalid-request-question' },
    )
    assert.throws(
      () => handle('session-B', { operationId: 'rq-2', questions: [{ id: 'q1', question: 'x', options: [{ label: 'a' }, { label: 'a' }] }] }),
      { reason: 'invalid-request-question' },
    )
    const six = Array.from({ length: 6 }, (_, index) => ({ id: `q${index}`, question: 'x' }))
    assert.throws(() => handle('session-B', { operationId: 'rq-3', questions: six }), { reason: 'invalid-request-questions' })

    const request = handle('session-B', { operationId: 'rq-4', questions: [{ id: 'q1', question: 'x' }] })
    assert.equal(request.ok, true)
    // 非主岗列本项目 → 拒绝；外项目主岗列本项目 → 拒绝。
    assert.throws(
      () => world.svc.handle('request.list', { actor: sessionActor('session-I'), project: 'alpha' }),
      { reason: 'request-requires-project-main' },
    )
    assert.throws(
      () => world.svc.handle('request.list', { actor: sessionActor('session-C'), project: 'alpha' }),
      { reason: 'cross-project-denied' },
    )
    // 答案必须覆盖原问题。
    assert.throws(
      () => world.svc.handle('request.answer', {
        actor: sessionActor('session-A'), requestId: request.requestId, operationId: 'rq-ans', answer: { answers: [] },
      }),
      { reason: 'invalid-answer' },
    )
  } finally {
    world.close()
  }
})

await scenario('RQ4 原生提问走 /v1：open/list/answer/get 形状与令牌', async () => {
  const world = bootstrap()
  const token = `token-${randomUUID()}`
  const server = createCommunicationServer({ service: world.svc, token, host: '127.0.0.1', port: 0, warn: () => {} })
  const listening = await server.listen()
  const post = async (op, body) => {
    const response = await fetch(`${listening.url}/v1/${op}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }
  try {
    const questions = [{ id: 'q1', question: 'HTTP question', options: [{ label: 'yes' }, { label: 'no' }] }]
    const opened = await post('request.open', { actor: sessionActor('session-B'), operationId: 'rq-http-1', questions })
    assert.equal(opened.status, 200)
    assert.equal(opened.body.state, 'pending')
    assert.match(opened.body.requestId, /^req_/)
    const listed = await post('request.list', { actor: sessionActor('session-A'), project: 'alpha' })
    assert.equal(listed.body.requests.length, 1)
    assert.deepEqual(listed.body.requests[0].questions, questions)
    const answered = await post('request.answer', {
      actor: sessionActor('session-A'), requestId: opened.body.requestId, operationId: 'rq-http-ans',
      answer: { answers: [{ id: 'q1', selected: ['yes'] }] },
    })
    assert.equal(answered.body.state, 'answered')
    const got = await post('request.get', { actor: sessionActor('session-B'), requestId: opened.body.requestId })
    assert.equal(got.body.state, 'answered')
    assert.deepEqual(got.body.answer, { answers: [{ id: 'q1', selected: ['yes'] }] })
  } finally {
    await server.close()
    world.close()
  }
})

await scenario('RQ5 通知改投与重放身份：旧任领不到、新主岗接手；旧代次/旧任不能重放或取消', () => {
  const world = bootstrap()
  try {
    const questions = [{ id: 'q1', question: 'Which?', options: [{ label: 'a' }, { label: 'b' }] }]
    const open = (operationId, generation = 'gen-1') => world.svc.handle('request.open', { actor: sessionActor('session-B', generation), operationId, questions })
    const answer = (session, requestId, operationId, generation = 'gen-1') => world.svc.handle('request.answer', {
      actor: sessionActor(session, generation), requestId, operationId, answer: { answers: [{ id: 'q1', selected: ['a'] }] },
    })

    const first = open('rq5-1')
    assert.equal(answer('session-A', first.requestId, 'rq5-answer-1').state, 'answered')
    const second = open('rq5-2')

    // 通知尚未领取时换任：旧任领不到，新主岗接手同一条（改投）。
    world.handoff('alpha:main', 'session-A2', 'tenure-A2')
    world.register('session-A2')
    assert.equal(claimKind(world, 'session-A', 'request'), null)
    const redirected = claimKind(world, 'session-A2', 'request')
    assert.ok(redirected)
    assert.equal(redirected.job.request.requestId, second.requestId)
    assert.equal(redirected.job.targetSessionId, 'session-A2')

    // 旧任持旧 operationId 也不能重放已回答的决定。
    assert.throws(() => answer('session-A', first.requestId, 'rq5-answer-1'), { reason: 'request-requires-project-main' })

    // 新宿主代次不能重放旧 pending，也不能取消旧请求。
    world.register('session-B', 'gen-2')
    assert.throws(() => open('rq5-2', 'gen-2'), { reason: 'request-source-stale' })
    assert.throws(
      () => world.svc.handle('request.cancel', { actor: sessionActor('session-B', 'gen-2'), requestId: second.requestId }),
      { reason: 'request-source-stale' },
    )

    // 新代次的新请求可以只带 {actor,requestId} 取消；默认 operationId 幂等。
    const third = open('rq5-3', 'gen-2')
    assert.equal(third.state, 'pending')
    const cancelled = world.svc.handle('request.cancel', { actor: sessionActor('session-B', 'gen-2'), requestId: third.requestId })
    assert.equal(cancelled.state, 'cancelled')
    assert.equal(cancelled.cancelledDeliveries, 1)
    const replayCancel = world.svc.handle('request.cancel', { actor: sessionActor('session-B', 'gen-2'), requestId: third.requestId })
    assert.equal(replayCancel.replayed, true)
  } finally {
    world.close()
  }
})

await scenario('SC1 sender confirmation inherits session, source project, global and default', () => {
  const world = bootstrap()
  const global = { level: 'global' }
  const project = { level: 'project', project: 'alpha' }
  const session = { level: 'session', sessionId: 'session-A' }
  const admin = { manageGlobal: true, manageProjects: ['alpha'] }
  const cross = () => send(world.svc, 'session-A', 'beta:main', 'Cross-project submission')
  try {
    assert.equal(world.svc.getSendConfirmationSettings(session, admin).inheritedFrom, 'default')
    assert.equal(cross().status, 'accepted')
    expectFail(() => world.svc.setSendConfirmationSettings({ ...global, mode: 'confirm' }, { system: true }), 'send-confirmation-settings-denied', 403)
    assert.equal(world.svc.setSendConfirmationSettings({ ...global, mode: 'confirm' }, admin).inheritedFrom, 'global')
    assert.equal(cross().confirmation.inheritedFrom, 'global')
    world.svc.setSendConfirmationSettings({ ...project, mode: 'automatic' }, admin)
    assert.equal(cross().status, 'accepted')
    world.svc.setSendConfirmationSettings({ ...session, mode: 'confirm' }, admin)
    const held = cross()
    assert.equal(held.confirmation.inheritedFrom, 'session')
    assert.equal(world.svc.getSendDraft(held, { system: true }).sourceProject, 'alpha')
    expectFail(() => world.svc.getSendDraft(held, { manageProjects: ['alpha'] }), 'message-draft-not-found', 404)
    world.reopen()
    assert.equal(world.svc.getSendConfirmationSettings(session, admin).mode, 'confirm')
    world.svc.setSendConfirmationSettings({ ...session, mode: null }, admin)
    assert.equal(world.svc.getSendConfirmationSettings(session, admin).inheritedFrom, 'project')
    world.svc.setSendConfirmationSettings({ ...project, mode: null }, admin)
    assert.equal(world.svc.getSendConfirmationSettings(session, admin).inheritedFrom, 'global')
    world.svc.setSendConfirmationSettings({ ...global, mode: null }, admin)
    assert.equal(world.svc.getSendConfirmationSettings(session, admin).inheritedFrom, 'default')
    assert.equal(world.svc.getSendDraft(held, { system: true }).status, 'pending-confirmation')
  } finally {
    world.close()
  }
})

await scenario('SC2 draft approval is isolated, revisioned, persistent and enqueues exactly once after reauthorization', () => {
  const world = bootstrap({ hybridProjects: ['alpha'] })
  const reviewer = { actorId: 'fixture-user', manageProjects: ['alpha'] }
  const reader = { actorId: 'fixture-reader', projects: ['alpha'] }
  const main = sessionActor('session-A')
  try {
    world.svc.setSendConfirmationSettings({ level: 'project', project: 'alpha', mode: 'confirm' }, reviewer)
    const enqueue = (operationId, sender = 'session-B', target = 'alpha:main') => send(world.svc, sender, target, 'Original wording', { operationId })
    const held = enqueue('approval-op')
    assert.equal(held.status, 'pending-confirmation')
    assert.equal(held.deliveryId, null)
    assert.equal(held.delivery, null)
    assert.equal(enqueue('approval-op').messageId, held.messageId)
    assert.deepEqual(world.store.inspect().messages, [])
    assert.equal(claimMessage(world, 'session-A'), null)
    assert.deepEqual(pending(world, 'session-A', { claim: true }).messages, [])
    const key = { messageId: held.messageId, expectedRevision: 1 }
    assert.equal(world.svc.listSendDrafts({ project: 'alpha' }, reader).drafts[0].text, 'Original wording')
    expectFail(() => world.svc.confirmSendDraft(key, reader), 'message-draft-manage-denied', 403)
    expectFail(() => world.svc.confirmSendDraft(key, { manageProjects: ['alpha'] }), 'message-draft-manage-denied', 403)
    expectFail(() => world.svc.confirmSendDraft(key, { actorId: 'foreign', manageProjects: ['beta'] }), 'message-draft-not-found', 404)
    expectFail(() => world.svc.handle('message.confirm-send', { actor: main, ...key }), 'unknown-operation', 404)
    expectFail(() => world.svc.editSendDraft({ ...key, text: 'New wording', target: 'beta:main' }, reviewer), 'invalid-draft-field', 400)
    assert.equal(world.svc.editSendDraft({ ...key, text: 'New wording' }, reviewer).revision, 2)
    expectFail(() => world.svc.confirmSendDraft(key, reviewer), 'message-draft-revision-conflict', 409)
    world.handoff('alpha:main', 'session-J', 'approval-target-handoff')
    world.register('session-J')
    world.reopen()
    const confirm = { ...key, expectedRevision: 2 }
    const decided = world.svc.confirmSendDraft(confirm, reviewer)
    assert.equal(decided.status, 'confirmed')
    assert.equal(decided.receipt.resolvedTarget.sessionId, 'session-J')
    assert.equal(decided.receipt.status, 'accepted')
    assert.equal(world.svc.confirmSendDraft(confirm, reviewer).replayed, true)
    assert.equal(enqueue('approval-op').status, 'accepted')
    assert.equal(world.svc.pauseMessageDelivery({ messageId: held.messageId, expectedRevision: 0, operationId: 'pause-approved' }, reviewer).control.paused, true)
    assert.equal(claimMessage(world, 'session-J'), null)
    world.svc.resumeMessageDelivery({ messageId: held.messageId, expectedRevision: 1, operationId: 'resume-approved' }, reviewer)
    const job = claimMessage(world, 'session-J').job
    assert.equal(job.messageId, held.messageId)
    assert.equal(job.text, undefined)
    assert.equal(start(world, job).job.text, 'New wording')
    assert.equal(world.store.inspect().messages.length, 1)

    const rejected = enqueue('reject-op')
    const reject = { messageId: rejected.messageId, expectedRevision: 1 }
    assert.equal(world.svc.rejectSendDraft(reject, reviewer).status, 'rejected')
    assert.equal(world.svc.rejectSendDraft(reject, reviewer).replayed, true)
    assert.equal(enqueue('reject-op').status, 'rejected')
    expectFail(() => world.svc.confirmSendDraft(reject, reviewer), 'message-draft-closed', 409)

    const stale = enqueue('old-tenure')
    world.handoff('alpha:p2', 'session-K', 'approval-sender-leaves')
    world.handoff('alpha:p2', 'session-B', 'approval-sender-returns')
    assert.equal(world.svc.getSendDraft({ messageId: stale.messageId }, reviewer).review.canConfirm, false)
    expectFail(() => world.svc.confirmSendDraft({ messageId: stale.messageId, expectedRevision: 1 }, reviewer), 'message-draft-source-stale', 409)
    world.svc.setProjectPostLink({ project: 'alpha', postIds: ['alpha:p2', 'alpha:p3'], enabled: true, operationId: 'approval-link-on' }, reviewer)
    const link = enqueue('revoked-link', 'session-B', 'alpha:p3')
    world.svc.setProjectPostLink({ project: 'alpha', postIds: ['alpha:p2', 'alpha:p3'], enabled: false, operationId: 'approval-link-off' }, reviewer)
    assert.equal(world.svc.getSendDraft({ messageId: link.messageId }, reviewer).review.blockedReason, 'hybrid-link-required')
    expectFail(() => world.svc.confirmSendDraft({ messageId: link.messageId, expectedRevision: 1 }, reviewer), 'hybrid-link-required', 403)
    assert.equal(world.store.inspect().messages.length, 1)
  } finally {
    world.close()
  }
})

await scenario('A store without a topology override uses hybrid globally and for its projects', () => {
  const dir = tempDir()
  writeBook(dir, basePosts())
  const store = openCommunicationStore({ databaseFile: path.join(dir, 'default-topology.sqlite'), stateDir: dir })
  try {
    const service = createCommunicationService({ store })
    const grants = { system: true, projects: ['alpha'] }
    assert.equal(service.getTopologySettings({ level: 'global' }, grants).effectiveMode, 'hybrid')
    assert.equal(service.getTopologySettings({ level: 'project', project: 'alpha' }, grants).effectiveMode, 'hybrid')
  } finally {
    store.close()
  }
})

await scenario('Topology settings preserve startup overrides, persist scoped edits and govern new routing', () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  const project = { level: 'project', project: 'alpha' }
  const global = { level: 'global' }
  const owner = { actorId: 'fixture-user', manageGlobal: true, manageProjects: ['alpha'] }
  try {
    const initial = world.svc.getTopologySettings(project, { projects: ['alpha'] })
    assert.equal(initial.effectiveMode, 'mesh')
    assert.equal(initial.globalDefault, 'star')
    assert.equal(initial.inheritedFrom, 'deployment-project')
    assert.equal(initial.canEdit, false)
    assert.equal(send(world.svc, 'session-B', 'alpha:p3', 'Direct under deployment mesh').routing, undefined)
    expectFail(() => world.svc.setTopologySettings({ ...project, expectedRevision: 0, mode: null }, { projects: ['alpha'] }), 'topology-settings-denied', 403)
    const inherited = world.svc.setTopologySettings({ ...project, expectedRevision: 0, mode: null }, owner)
    assert.equal(inherited.effectiveMode, 'star')
    assert.equal(inherited.revision, 1)
    assert.equal(send(world.svc, 'session-B', 'alpha:p3', 'Via the current main').routing.mode, 'via-project-main')
    world.svc.setTopologySettings({ ...global, mode: 'hybrid', expectedRevision: 0 }, owner)
    expectFail(() => send(world.svc, 'session-B', 'alpha:p3', 'Hybrid requires a link'), 'hybrid-link-required', 403)
    expectFail(() => world.svc.setTopologySettings({ ...project, mode: 'mesh', expectedRevision: 0 }, owner), 'topology-revision-conflict', 409)
    world.reopen()
    assert.equal(world.svc.getTopologySettings(project, owner).effectiveMode, 'hybrid')
  } finally {
    world.close()
  }
})

await scenario('Activity cursor resumes real routing and receipt signals without replaying the baseline or drafts', () => {
  const world = bootstrap()
  const scope = { layer: 'project', project: 'alpha' }
  const owner = { actorId: 'fixture-user', manageProjects: ['alpha'] }
  const reader = { projects: ['alpha'] }
  try {
    send(world.svc, 'session-A', 'alpha:p3', 'Existing historical record')
    const boot = world.svc.queryActivity({ scope }, owner)
    assert.deepEqual(boot.entries, [])
    assert.equal(boot.baseline, true)
    const message = send(world.svc, 'session-B', 'alpha:main', 'Actual receipt')
    const job = claimMessage(world, 'session-A').job
    start(world, job)
    finish(world, job, 'delivered', { kind: 'host-call', mode: 'followup' })
    report(world, job, 'session-A', 'visible', { kind: 'session-log' })
    world.svc.handle('message.ack', { actor: sessionActor('session-A'), operationId: 'activity-ack', messageId: message.messageId })
    world.svc.setSendConfirmationSettings({ level: 'project', project: 'alpha', mode: 'confirm' }, owner)
    const draft = send(world.svc, 'session-B', 'alpha:main', 'Draft must not produce a signal')
    const event = world.svc.handle('event.publish', { actor: sessionActor('session-B'), operationId: 'activity-work',
      eventType: 'task.progressed', taskId: 'activity-fixture', summary: 'No body in the activity response' })
    const notification = claimKind(world, 'session-A', 'event').job
    start(world, notification)
    finish(world, notification, 'delivered', { kind: 'host-call', mode: 'followup' })
    send(world.svc, 'session-C', 'beta:p4', 'Another project')
    const page = world.svc.queryActivity({ scope, after: boot.cursor, limit: 2 }, owner)
    assert.equal(page.hasMore, true)
    const dispatch = page.entries[1]
    assert.deepEqual(dispatch.signals, ['dispatch'])
    assert.equal(dispatch.path.fromPostId, 'alpha:p2')
    assert.equal(dispatch.path.toPostId, 'alpha:main')
    assert.equal(dispatch.receiverSessionId, undefined)
    world.reopen()
    const tail = world.svc.queryActivity({ scope, after: page.cursor }, owner)
    assert.deepEqual(tail.entries[0].signals, ['receive'])
    assert.equal(tail.entries[0].receiverSessionId, 'session-A')
    assert.deepEqual(tail.entries[1].signals, [])
    assert.equal(tail.entries.find((entry) => entry.messageId === draft.messageId).type, 'message.changed')
    const push = tail.entries.find((entry) => entry.eventId === event.eventId && entry.type === 'event.delivery')
    assert.deepEqual(push.signals, ['dispatch'])
    assert.equal(push.notificationId, notification.notification.notificationId)
    const date = path.basename(eventFile(world.dir, new Date(event.recordedAt)), '.jsonl')
    const cards = world.svc.queryWorkEventFeed({ date, scope, postId: 'alpha:main', dispatched: true }, reader)
    assert.equal(cards.events.length, 1)
    assert.equal(cards.events[0].eventId, event.eventId)
    assert.deepEqual(cards.events[0].notificationSummary, { hookPostIds: [], dispatched: true })
    assert.equal(tail.entries.some((entry) => entry.scope.project !== 'alpha'), false)
    assert.equal(world.svc.queryActivity({ scope, after: page.cursor }, reader).entries[0].receiverSessionId, undefined)
    assert.deepEqual(world.svc.queryActivity({ scope, after: tail.cursor }, owner).entries, [])
    expectFail(() => world.svc.queryActivity({ scope: { layer: 'project', project: 'beta' }, after: tail.cursor }, { projects: ['beta'] }), 'activity-cursor-reset', 409)
  } finally {
    world.close()
  }
})

await scenario('SC3 message feed counts and pages pending drafts beyond 100, without widening workspace grants', () => {
  const world = bootstrap()
  const admin = { actorId: 'reviewer', manageProjects: ['alpha'] }
  const grants = { projects: ['alpha'], workspace: true }
  const scope = { layer: 'workspace' }
  try {
    const cross = send(world.svc, 'session-A', 'beta:main', 'System only')
    const otherProject = send(world.svc, 'session-C', 'beta:p4', 'Other project only')
    world.svc.setSendConfirmationSettings({ level: 'project', project: 'alpha', mode: 'confirm' }, admin)
    for (let index = 0; index < 103; index++) {
      send(world.svc, 'session-B', 'alpha:main', `Draft ${index}`, { operationId: `batch-draft-${index}` })
    }
    const input = { scope, includeDrafts: true, state: 'pending-confirmation', limit: 100 }
    const page = world.svc.queryMessages(input, grants)
    assert.equal(page.messages.length, 100)
    assert.deepEqual(page.totals, { messages: 0, pendingDrafts: 103, total: 103 })
    assert.equal(page.messages[0].review.canConfirm, false)
    const last = page.messages.at(-1)
    world.svc.rejectSendDraft({ messageId: last.messageId, expectedRevision: last.review.revision }, admin)
    const tail = world.svc.queryMessages({ ...input, before: page.nextCursor }, grants)
    assert.equal(tail.messages.length, 3)
    assert.equal(tail.nextCursor, null)
    assert.equal(tail.totals.total, 102)
    assert.ok(!tail.messages.some((item) => page.messages.some((previous) => previous.messageId === item.messageId)))
    const restricted = world.svc.queryMessages({ scope, includeDrafts: true }, grants)
    assert.ok(!restricted.messages.some((item) => item.messageId === cross.messageId || item.messageId === otherProject.messageId))
    assert.throws(() => world.svc.queryMessages({ ...input, before: page.nextCursor }, { ...grants, system: true }),
      { reason: 'invalid-message-cursor' })
  } finally {
    world.close()
  }
})

await scenario('TR1 received project role messages and work events can be traced in both directions without disclosing private links', () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  const project = { layer: 'project', project: 'alpha' }
  const projectGrant = { projects: ['alpha'] }
  const system = { layer: 'system' }
  const systemGrant = { system: true }
  const handle = (name, session, payload) => world.svc.handle(name, { operationId: randomUUID(), ...payload, actor: sessionActor(session) })
  const publish = (session, operationId, sourceMessageId, eventType = 'task.started') => handle('event.publish', session,
    { operationId, eventType, taskId: 'task-trace', summary: 'PRIVATE-WORK-TEXT', sourceMessageId })
  const p2 = 'alpha:p2'
  try {
    const message = send(world.svc, 'session-A', p2, 'PRIVATE-MESSAGE-TEXT')
    expectFail(() => publish('session-B', 'bad-id', 'ambiguous'), 'invalid-source-message-id', 400)
    expectFail(() => publish('session-B', 'too-early', message.messageId), 'source-message-not-found', 404)
    const delivery = claimMessage(world, 'session-B').job
    start(world, delivery)
    finish(world, delivery, 'delivered', { kind: 'host-call' })
    expectFail(() => publish('session-I', 'unrelated-post', message.messageId), 'source-message-not-found', 404)
    expectFail(() => publish('session-D', 'foreign-project', message.messageId), 'source-message-not-found', 404)
    const privateMessage = send(world.svc, 'session-A', { type: 'session', id: 'session-B' }, 'Session only')
    const privateDelivery = claimMessage(world, 'session-B').job
    start(world, privateDelivery)
    finish(world, privateDelivery, 'delivered', { kind: 'host-call' })
    expectFail(() => publish('session-B', 'private-address', privateMessage.messageId), 'source-message-not-found', 404)
    expectFail(() => world.svc.queryMessageWorkEvents({ messageId: privateMessage.messageId }, projectGrant), 'message-not-found', 404)

    const first = publish('session-B', 'start-trace', message.messageId)
    const last = publish('session-B', 'complete-trace', message.messageId, 'task.completed')
    assert.equal(publish('session-B', 'start-trace', message.messageId).replayed, true)
    expectFail(() => publish('session-B', 'start-trace', undefined), 'operation-conflict', 409)
    const detail = { eventId: first.eventId, scope: project }
    assert.equal(world.svc.getWorkEvent(detail, projectGrant).event.source.messageId, message.messageId)
    expectFail(() => world.svc.getWorkEvent({ ...detail, grants: projectGrant }, { projects: ['beta'] }), 'event-scope-denied', 403)
    assert.equal(world.svc.queryWorkEventRelations(detail, projectGrant).sourceMessageId, message.messageId)
    const reverse = { messageId: message.messageId, limit: 1 }
    const page = world.svc.queryMessageWorkEvents(reverse, projectGrant)
    assert.equal(page.events[0].eventId, last.eventId)
    assert.equal(page.nextCursor, last.eventId)
    assert.equal(world.svc.queryMessageWorkEvents({ ...reverse, before: page.nextCursor }, projectGrant).events[0].eventId, first.eventId)
    assert.doesNotMatch(JSON.stringify(page), /PRIVATE-(?:MESSAGE|WORK)-TEXT/)
    expectFail(() => world.svc.queryMessageWorkEvents(reverse, { projects: ['beta'] }), 'message-not-found', 404)
    const unrelated = publish('session-I', 'other-work', undefined)
    expectFail(() => world.svc.queryMessageWorkEvents({ ...reverse, before: unrelated.eventId }, projectGrant), 'invalid-trace-cursor', 400)

    const disclosed = handle('event.disclose', 'session-A', { eventId: first.eventId, fields: [] })
    const disclosedLookup = { eventId: disclosed.disclosureId, scope: system }
    const systemEvent = world.svc.getWorkEvent(disclosedLookup, systemGrant).event
    assert.deepEqual(systemEvent.payload, {})
    assert.doesNotMatch(JSON.stringify(systemEvent), /PRIVATE-WORK-TEXT|msg_/)
    assert.deepEqual(world.svc.queryWorkEventRelations(disclosedLookup, systemGrant), {
      ok: true, scope: system, eventId: disclosed.disclosureId, task: null, sourceEvent: { eventId: first.eventId, scope: project },
    })
    assert.equal(world.svc.queryWorkEventRelations(detail, projectGrant).disclosureId, undefined)
    assert.equal(world.svc.queryWorkEventRelations(detail, { ...projectGrant, ...systemGrant }).disclosureId, disclosed.disclosureId)
    world.handoff(p2, 'session-J', 'trace-post-handoff')
    world.register('session-J')
    expectFail(() => publish('session-J', 'previous-recipient', message.messageId), 'source-message-not-found', 404)
    world.handoff(p2, 'session-B', 'trace-original-session-returns')
    expectFail(() => publish('session-B', 'previous-tenure', message.messageId), 'source-message-not-found', 404)
    world.reopen()
    assert.equal(world.svc.queryWorkEventRelations(detail, projectGrant).sourceMessageId, message.messageId)
  } finally {
    world.close()
  }
})

await scenario('TR2 notification receipts page by event and scope, including local forwarding, without copying payload or host evidence', () => {
  const world = bootstrap({ meshProjects: ['alpha'] })
  const alpha = { layer: 'project', project: 'alpha' }
  const beta = { layer: 'project', project: 'beta' }
  const system = { layer: 'system' }
  const alphaGrant = { projects: ['alpha'] }
  const betaGrant = { projects: ['beta'] }
  const systemGrant = { system: true }
  const handle = (name, session, payload) => world.svc.handle(name, { operationId: randomUUID(), ...payload, actor: sessionActor(session) })
  try {
    for (const targetPostId of ['alpha:p2', 'alpha:p3']) {
      handle('hook.create', 'session-A', { targetPostId, match: { eventTypes: ['task.blocked'] }, grant: { content: 'body' } })
    }
    handle('hook.create', 'session-C', { scope: system, targetPostId: 'beta:main', match: { eventTypes: ['task.blocked'] } })
    const event = handle('event.publish', 'session-B', { eventType: 'task.blocked', taskId: 't', summary: 'WORK-BODY-HIDDEN-FROM-TRACE' })
    const alphaLookup = { eventId: event.eventId, scope: alpha }
    const job = claimKind(world, 'session-I', 'event').job
    start(world, job)
    const proof = hostEvidence(world, job, 'delivered')
    finish(world, job, 'delivered', proof)
    const page = world.svc.queryWorkEventNotifications({ ...alphaLookup, limit: 2 }, alphaGrant)
    const rest = world.svc.queryWorkEventNotifications({ ...alphaLookup, limit: 1, before: page.nextCursor }, alphaGrant)
    const local = [...page.notifications, ...rest.notifications]
    assert.equal(rest.nextCursor, null)
    assert.deepEqual(local.map((row) => row.targetPostId).sort(), ['alpha:main', 'alpha:p2', 'alpha:p3'])
    assert.equal(local.find((row) => row.targetPostId === 'alpha:main').stage, 'project-main')
    const receipt = local.find((row) => row.deliveryId === job.deliveryId)
    assert.equal(receipt.state, 'delivered')
    assert.equal(receipt.evidenceKind, 'host-call')
    assert.ok(!JSON.stringify(local).includes(proof.hostMessageId))
    assert.doesNotMatch(JSON.stringify(local), /WORK-BODY|session-I/)
    expectFail(() => world.svc.queryWorkEventNotifications({ ...alphaLookup, scope: beta }, betaGrant), 'event-not-found', 404)

    const disclosure = handle('event.disclose', 'session-A', { eventId: event.eventId, fields: ['taskId'] })
    const systemLookup = { eventId: disclosure.disclosureId, scope: system }
    const systemJob = claimKind(world, 'session-C', 'event').job
    start(world, systemJob)
    finish(world, systemJob, 'delivered', { kind: 'host-call' })
    const betaLookup = { ...systemLookup, scope: beta }
    expectFail(() => world.svc.queryWorkEventNotifications(betaLookup, betaGrant), 'event-not-found', 404)
    handle('hook.forward', 'session-C', { disclosureId: disclosure.disclosureId, targetPostId: 'beta:p4' })
    const forwarded = world.svc.queryWorkEventNotifications(betaLookup, betaGrant)
    assert.deepEqual(forwarded.notifications.map(({ targetPostId, stage }) => ({ targetPostId, stage })), [{ targetPostId: 'beta:p4', stage: 'forwarded' }])
    assert.deepEqual(world.svc.queryWorkEventNotifications(systemLookup, systemGrant).notifications.map((row) => row.targetPostId), ['beta:main'])
    expectFail(() => world.svc.queryWorkEventNotifications({ ...systemLookup, before: forwarded.notifications[0].deliveryId }, systemGrant), 'invalid-trace-cursor', 400)
    handle('event.disclosure.revoke', 'session-A', { disclosureId: disclosure.disclosureId })
    expectFail(() => world.svc.queryWorkEventNotifications(betaLookup, betaGrant), 'event-not-found', 404)
    expectFail(() => world.svc.queryWorkEventNotifications(systemLookup, systemGrant), 'event-not-found', 404)
    world.reopen()
    assert.equal(world.svc.queryWorkEventNotifications(alphaLookup, alphaGrant).notifications.length, 3)
  } finally {
    world.close()
  }
})

await scenario('PC1 pause fences a background lease, hides the body, survives restart, and resumes to the next holder', () => {
  const world = bootstrap()
  const grants = { actorId: 'operator', manageProjects: ['alpha'] }
  const read = { projects: ['alpha'] }
  try {
    const sent = send(world.svc, 'session-A', 'alpha:p3', 'PAUSE-BODY')
    const messageId = sent.messageId
    const input = { messageId, expectedRevision: 0, operationId: 'pause-held', reason: 'wait for review' }
    const view = () => world.svc.queryMessageDelivery({ messageId }, grants)
    assert.equal(view().control.canPause, true)
    assert.equal(world.svc.queryMessageDelivery({ messageId }, read).control.canPause, false)
    expectFail(() => world.svc.pauseMessageDelivery(input, { actorId: 'foreign', manageProjects: ['beta'] }), 'message-not-found', 404)
    const claimResult = claimMessage(world, 'session-I').job
    assert.equal(claimResult.text, undefined)
    const held = world.svc.pauseMessageDelivery(input, grants)
    assert.equal(held.control.paused, true)
    assert.equal(held.control.canResume, true)
    assert.equal(world.svc.pauseMessageDelivery(input, grants).replayed, true)
    expectFail(() => world.svc.pauseMessageDelivery({ ...input, reason: 'different' }, grants), 'operation-conflict', 409)
    expectFail(() => start(world, claimResult), 'delivery-paused', 409)
    expectFail(() => world.svc.resumeMessageDelivery({ ...input, operationId: 'stale-resume' }, grants), 'delivery-control-revision-conflict', 409)
    expectFail(() => finish(world, claimResult, 'failed'), 'lease-mismatch', 409)
    for (const box of ['inbox', 'history']) {
      const item = world.svc.handle('message.list', { actor: sessionActor('session-I'), box }).messages.find((entry) => entry.messageId === messageId)
      assert.equal(item.text, null)
      assert.equal(item.paused, true)
    }
    assert.equal(claimMessage(world, 'session-I'), null)
    assert.equal(pending(world, 'session-I', { claim: true }).messages.length, 0)
    assert.equal(pending(world, 'session-I').messages.length, 0)
    world.handoff('alpha:p3', 'session-J', 'pause-handoff')
    world.register('session-J')
    world.reopen()
    world.advance(31_000)
    assert.equal(view().control.paused, true)
    assert.equal(claimMessage(world, 'session-J'), null)
    assert.equal(world.svc.resumeMessageDelivery({ messageId, expectedRevision: 1, operationId: 'resume-held' }, grants).control.revision, 2)
    assert.equal(claimMessage(world, 'session-I'), null)
    const next = claimMessage(world, 'session-J').job
    assert.equal(next.messageId, messageId)
    assert.notEqual(next.attemptId, claimResult.attemptId)
    assert.equal(start(world, next).job.text, 'PAUSE-BODY')
    finish(world, next, 'delivered', { kind: 'host-call' })
    const timeline = view().timeline
    assert.deepEqual(timeline.map((row) => row.state), ['accepted', 'paused', 'resumed', 'delivered'])
    assert.deepEqual(timeline[1].control, { actorId: 'operator', operationId: 'pause-held', reason: 'wait for review', revision: 1 })
  } finally {
    world.close()
  }
})

await scenario('PC2 a committed pull or background release wins over pause, and a lost release does not requeue', () => {
  const world = bootstrap()
  const grants = { actorId: 'operator', manageProjects: ['alpha'] }
  const lookup = (messageId) => world.svc.queryMessageDelivery({ messageId }, grants)
  const pause = (messageId) => world.svc.pauseMessageDelivery({ messageId, expectedRevision: 0, operationId: randomUUID() }, grants)
  try {
    const pulled = send(world.svc, 'session-A', 'alpha:p3', 'RELEASED-TO-TOOL')
    const tool = pending(world, 'session-I', { claim: true }).messages[0]
    assert.equal(tool.text, 'RELEASED-TO-TOOL')
    assert.equal(lookup(pulled.messageId).control.boundary, 'handoff')
    expectFail(() => pause(pulled.messageId), 'delivery-outside-pause-boundary', 409)
    const woken = send(world.svc, 'session-A', 'alpha:p3', 'WAKE', { policy: 'wake' })
    const host = claimMessage(world, 'session-I').job
    start(world, host)
    expectFail(() => pause(woken.messageId), 'delivery-outside-pause-boundary', 409)
    expectFail(() => finish(world, host, 'queued'), 'invalid-delivery-transition', 409)
    assert.equal(finish(world, { ...host, sessionId: 'session-I' }, 'queued', { kind: 'wake-not-submitted' }).job.state, 'queued')
    assert.equal(pause(woken.messageId).control.paused, true)
    world.advance(31_000)
    assert.equal(claimMessage(world, 'session-I'), null)
    assert.equal(lookup(pulled.messageId).control.boundary, 'unknown')
    expectFail(() => pause(pulled.messageId), 'delivery-outside-pause-boundary', 409)
  } finally {
    world.close()
  }
})

await scenario('SR1 star routing gives the current project main a review hop and creates one linked outbound message only after approval', () => {
  const world = bootstrap()
  const grants = { actorId: 'reviewer', manageProjects: ['alpha'] }
  const callForward = (session, target, original, operationId = randomUUID()) => world.svc.handle('message.send', {
    actor: sessionActor(session), target, text: 'Main-approved version', forwardOfMessageId: original, operationId,
  })
  try {
    const original = send(world.svc, 'session-B', 'alpha:p3', 'Original request', { policy: 'steer', intent: 'correct' })
    assert.equal(original.resolvedTarget.postId, 'alpha:main')
    assert.deepEqual(original.routing, { mode: 'via-project-main', viaPostId: 'alpha:main',
      intendedTarget: { type: 'post', id: 'alpha:p3', postId: 'alpha:p3' }, requestedPolicy: 'steer' })
    assert.equal(original.delivery.policy, 'queue')
    assert.equal(original.delivery.downgraded, true)
    assert.equal(claimMessage(world, 'session-I'), null)
    expectFail(() => callForward('session-B', 'alpha:p3', original.messageId), 'forward-requires-project-main', 403)
    expectFail(() => callForward('session-A', 'alpha:p3', original.messageId), 'routed-message-not-found', 404)
    world.handoff('alpha:main', 'session-NewMain', 'new-star-router')
    world.register('session-NewMain')
    assert.equal(claimMessage(world, 'session-A'), null)
    const firstHop = claimMessage(world, 'session-NewMain').job
    assert.equal(firstHop.messageId, original.messageId)
    assert.equal(start(world, firstHop).job.routing.intendedTarget.id, 'alpha:p3')
    finish(world, firstHop, 'delivered', { kind: 'host-call' })
    expectFail(() => callForward('session-NewMain', 'alpha:p2', original.messageId), 'forward-target-changed', 409)
    expectFail(() => callForward('session-A', 'alpha:p3', original.messageId), 'no-post', 403)
    world.svc.setSendConfirmationSettings({ level: 'session', sessionId: 'session-NewMain', mode: 'confirm' }, grants)
    const child = callForward('session-NewMain', 'alpha:p3', original.messageId, 'star-forward-1')
    assert.equal(child.status, 'pending-confirmation')
    assert.equal(child.forwardOfMessageId, original.messageId)
    assert.equal(claimMessage(world, 'session-I'), null)
    world.svc.confirmSendDraft({ messageId: child.messageId, expectedRevision: 1 }, grants)
    world.svc.cancelMessageDelivery({ messageId: child.messageId, expectedRevision: 0, operationId: 'cancel-first-forward' }, grants)
    assert.equal(world.svc.queryMessageDelivery({ messageId: original.messageId }, grants).forwardedMessageId, undefined)
    const retry = callForward('session-NewMain', 'alpha:p3', original.messageId, 'star-forward-retry')
    world.svc.confirmSendDraft({ messageId: retry.messageId, expectedRevision: 1 }, grants)
    world.reopen()
    const secondHop = claimMessage(world, 'session-I').job
    assert.equal(secondHop.messageId, retry.messageId)
    assert.equal(start(world, secondHop).job.forwardOfMessageId, original.messageId)
    assert.equal(world.svc.queryMessageDelivery({ messageId: original.messageId }, grants).forwardedMessageId, retry.messageId)
    expectFail(() => callForward('session-NewMain', 'alpha:p3', original.messageId), 'routed-message-already-forwarded', 409)

    const bySession = send(world.svc, 'session-B', { type: 'session', id: 'session-I' }, 'Address this incumbent', { policy: 'wake' })
    assert.equal(bySession.resolvedTarget.postId, 'alpha:main')
    assert.equal(bySession.routing.intendedTarget.type, 'session')
    assert.equal(bySession.delivery.policy, 'wake')
    const sessionRequest = claimMessage(world, 'session-NewMain').job
    start(world, sessionRequest)
    finish(world, sessionRequest, 'delivered')
    world.handoff('alpha:p3', 'session-I2', 'target-session-departure')
    expectFail(() => callForward('session-NewMain', { type: 'session', id: 'session-I' }, bySession.messageId), 'forward-target-changed', 409)
  } finally {
    world.close()
  }
})

// ───────────────────────────── 汇总

await scenario('PC3 edits are fenced and cancelling or archiving preserves distinct delivery evidence', () => {
  const world = bootstrap()
  const grants = { actorId: 'operator', manageProjects: ['alpha'] }
  const scope = { layer: 'project', project: 'alpha' }
  try {
    const { svc } = world
    const sent = send(svc, 'session-A', 'alpha:p3', 'original body')
    const edit = { messageId: sent.messageId, expectedRevision: 0, operationId: 'edit-paused', text: 'edited body' }
    expectFail(() => svc.editMessageDelivery(edit, grants), 'message-edit-requires-pause', 409)
    const held = svc.pauseMessageDelivery({ ...edit, operationId: 'hold-for-edit' }, grants)
    assert.equal(held.control.canEdit, true)
    const edited = svc.editMessageDelivery({ ...edit, expectedRevision: 1 }, grants)
    assert.equal(edited.control.revision, 2)
    assert.equal(svc.editMessageDelivery({ ...edit, expectedRevision: 1 }, grants).replayed, true)
    expectFail(() => svc.resumeMessageDelivery({ ...edit, expectedRevision: 1, operationId: 'old-revision' }, grants), 'delivery-control-revision-conflict', 409)
    assert.equal(svc.getMessage({ messageId: sent.messageId }, grants).message.text, edit.text)
    svc.resumeMessageDelivery({ ...edit, expectedRevision: 2, operationId: 'release-edited' }, grants)

    const job = claimMessage(world, 'session-I').job
    assert.equal(start(world, job).job.text, edit.text)
    const remove = { messageId: sent.messageId, expectedRevision: 3, operationId: 'archive-delivered' }
    expectFail(() => svc.cancelMessageDelivery(remove, grants), 'delivery-outside-cancel-boundary', 409)
    expectFail(() => svc.archiveMessageHistory(remove, grants), 'message-not-archivable', 409)
    finish(world, job, 'delivered', { kind: 'host-call', mode: 'followup' })
    assert.equal(svc.archiveMessageHistory(remove, grants).control.archived, true)
    assert.equal(svc.getMessage(remove, grants).message.control.archived, true)
    const view = svc.queryMessageDelivery(remove, grants)
    assert.equal(view.deliveryState, 'delivered')
    assert.equal(view.actualDeliveryMethod, 'followup')
    assert.equal(view.timeline.at(-1).state, 'archived')

    const cancelled = send(svc, 'session-A', 'alpha:p3', 'undelivered body')
    const oldLease = claimMessage(world, 'session-I').job
    const cancel = { messageId: cancelled.messageId, expectedRevision: 0, operationId: 'cancel-before-start' }
    assert.equal(svc.cancelMessageDelivery(cancel, grants).control.archived, true)
    expectFail(() => start(world, oldLease), 'lease-mismatch', 409)
    assert.equal(svc.queryMessageDelivery(cancel, grants).deliveryState, 'cancelled')
    assert.equal(svc.cancelMessageDelivery(cancel, grants).replayed, true)
    assert.equal(claimMessage(world, 'session-I'), null)
    const feed = svc.queryMessages({ scope }, grants)
    assert.equal(feed.messages.some(({ messageId }) => [sent.messageId, cancelled.messageId].includes(messageId)), false)
    assert.equal(feed.totals.messages, 0)
  } finally {
    world.close()
  }
})

await scenario('Project approval settings require management rights and a current revision', () => {
  const world = bootstrap()
  const owner = { actorId: 'test-owner', manageProjects: ['alpha'], workspace: true }
  const reader = { projects: ['alpha'] }
  const input = { project: 'alpha', questions: 'user', sandbox: 'host', expectedRevision: 0 }
  try {
    assert.equal(world.svc.getApprovalSettings(input, reader).canEdit, false)
    expectFail(() => world.svc.setApprovalSettings(input, reader), 'approval-settings-denied', 403)
    const saved = world.svc.setApprovalSettings(input, owner)
    assert.equal(saved.revision, 1)
    expectFail(() => world.svc.setApprovalSettings(input, owner), 'approval-revision-conflict', 409)
    const settings = world.svc.handle('approval.settings', { actor: sessionActor('session-B') })
    assert.equal(settings.questions, 'user')
    assert.equal(settings.sandbox, 'host')
    assert.equal(settings.revision, saved.revision)
    expectFail(() => world.svc.queryUserApprovals({ layer: 'workspace' }, reader), 'approval-not-found', 404)
    assert.deepEqual(world.svc.queryUserApprovals({ layer: 'workspace' }, owner).approvals, [])
  } finally {
    world.close()
  }
})

await scenario('AP1 native approvals follow the current project lead and bind one decision to the original call', () => {
  const world = bootstrap({ requestTtlMs: 1000 })
  const call = (operation, session, input = {}) => world.svc.handle(operation, { actor: sessionActor(session), ...input })
  const open = (kind, bindingId) => call('approval.open', 'session-B', { kind, bindingId, operationId: bindingId,
    ...(kind === 'sandbox' ? { toolName: 'inert_test_tool', targetMode: 'workspace-write', reason: 'probe' } : { questions: [{ id: 'q', question: 'Review me?' }] }) })
  const decide = (session, requestId, decision, extra = {}) => call('approval.decide', session, { requestId, decision, operationId: randomUUID(), ...extra })
  const consume = (requestId, bindingId) => call('approval.consume', 'session-B', { requestId, bindingId })
  try {
    const first = open('sandbox', 'call-first')
    const workspace = { layer: 'workspace', state: 'all' }
    const listFor = project => world.svc.queryUserApprovals(workspace, { manageProjects: [project], workspace: true }).approvals
    assert.equal(listFor('alpha')[0].requestId, first.requestId)
    assert.equal(listFor('beta').length, 0)
    const notice = claimKind(world, 'session-A', 'request').job
    assert.equal(notice.request.approvalKind, 'sandbox')
    assert.doesNotMatch(JSON.stringify(notice), /inert_test_tool|probe/)
    expectFail(() => decide('session-B', first.requestId, 'allow-once'), 'request-requires-project-main', 403)
    expectFail(() => decide('session-C', first.requestId, 'allow-once'), 'cross-project-denied', 403)
    expectFail(() => decide('session-A', first.requestId, 'allow-user'), 'invalid-approval-decision', 400)
    decide('session-A', first.requestId, 'allow-once')
    expectFail(() => consume(first.requestId, 'other-call'), 'approval-binding-mismatch', 403)
    world.handoff('alpha:main', 'session-J', 'approval-lead-handoff')
    world.register('session-J')
    expectFail(() => consume(first.requestId, 'call-first'), 'approval-reviewer-changed', 409)

    const second = open('sandbox', 'call-second')
    expectFail(() => call('approval.open', 'session-B', { kind: 'sandbox', bindingId: 'call-second',
      operationId: 'different-operation', toolName: 'inert_test_tool', targetMode: 'workspace-write' }), 'approval-invocation-already-registered', 409)
    expectFail(() => decide('session-A', second.requestId, 'allow-once'), 'request-requires-project-main', 403)
    const list = call('approval.list', 'session-J', { project: 'alpha' }).approvals
    assert.deepEqual(list.map((row) => row.requestId), [second.requestId])
    assert.equal(list[0].context.toolName, 'inert_test_tool')
    decide('session-J', second.requestId, 'allow-once', { operationId: 'single-grant' })
    assert.equal(decide('session-J', second.requestId, 'allow-once', { operationId: 'single-grant' }).replayed, true)
    assert.equal(consume(second.requestId, 'call-second').decision, 'allow-once')
    expectFail(() => consume(second.requestId, 'call-second'), 'approval-not-consumable', 409)

    const question = open('user-question', 'call-question')
    assert.equal(call('request.list', 'session-J', { project: 'alpha' }).requests.length, 0)
    expectFail(() => call('request.answer', 'session-J', { requestId: question.requestId, operationId: 'wrong-entry' }),
      'request-not-found', 404)
    const answer = { answers: [{ id: 'q', selected: [], custom: 'Handled by lead' }] }
    decide('session-J', question.requestId, 'answer', { answer })
    assert.deepEqual(consume(question.requestId, 'call-question').answer, answer)
    const expired = open('user-question', 'call-expired')
    world.advance(1100)
    expectFail(() => decide('session-J', expired.requestId, 'allow-user'), 'approval-source-closed', 409)
  } finally {
    world.close()
  }
})

console.log(`\n${results.length - failed}/${results.length} scenarios passed`)
if (failed) {
  console.error(`\n${failed} scenario(s) failed`)
  process.exitCode = 1
}
