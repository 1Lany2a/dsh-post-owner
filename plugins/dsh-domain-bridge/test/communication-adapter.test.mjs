/**
 * communication-adapter.test.mjs — DSH 通信适配器（首轮消息闭环）
 *
 * 目标：证明适配器**只**做它该做的五件事，并把“能证明/不能证明”分开：
 *   身份注入、消息 ID 与真实来源、宿主三档证据、按策略提交、重启对账。
 *
 * 全程不碰真实宿主、不连真实服务：transport 与 host 都是假件，
 * 本地尝试日志写在临时目录。失败会逐条列出，便于对照契约编号（A1–A7）。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'

import { PLUGIN } from '../lib/core/shared.js'
import {
  buildCommunicationTools,
  buildHostMessage,
  buildMessageText,
  createDshCommunicationAdapter,
  createJournal,
  findHostDeliveryEvidence,
  hostMessageIdFor,
  hostNotificationIdFor,
  normalizeCommunicationOptions,
  normalizeEndpoint,
  registerDshCommunication,
  registerQuestionDelegation,
  registerSandboxApprovalDelegation,
  resolveSessionIdentity,
  validateSendInput,
} from '../lib/adapters/dsh/communication/index.js'
import { createHttpTransport } from '../lib/adapters/dsh/communication/transport.js'

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'comm-adapter-'))
const results = []
let failed = 0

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

function tmpFile(name) {
  return path.join(tmpRoot, name, `${randomUUID()}.json`)
}

function makeTransport(handlers = {}) {
  const calls = []
  return {
    calls,
    of(op) {
      return calls.filter((row) => row.op === op)
    },
    async post(op, body) {
      const copy = body === undefined ? {} : JSON.parse(JSON.stringify(body))
      calls.push({ op, body: copy })
      const handler = handlers[op]
      if (typeof handler === 'function') return handler(copy, calls)
      if (handler && typeof handler === 'object') return JSON.parse(JSON.stringify(handler))
      if (op === 'adapter.register' || op === 'delivery.finish' || op === 'delivery.report') return { ok: true }
      throw Object.assign(new Error(`no handler for ${op}`), { code: 'not-configured', status: 404 })
    },
  }
}

function makeHost(overrides = {}) {
  const calls = { deliver: [], wake: [], read: [] }
  return {
    calls,
    journalFile: tmpFile('journal'),
    async isOnline() {
      return true
    },
    async isRunning() {
      return { running: false, evidence: '测试：空闲' }
    },
    async readEvents(sessionId) {
      calls.read.push(sessionId)
      return []
    },
    async deliver(sessionId, mode, message) {
      calls.deliver.push({ sessionId, mode, message })
      return { ok: true, reason: 'accepted-into-inbox' }
    },
    async wake(sessionId) {
      calls.wake.push(sessionId)
      return { ok: false, reason: 'no-wake-wiring', wakeWiring: { agentOptions: 'none' } }
    },
    ...overrides,
  }
}

function makeAdapter({ transport, host, generation = 'gen-1', journal = null, probeAfterDelivery = true }) {
  const book =
    journal ||
    (() => {
      const j = createJournal({ file: host.journalFile, instance: 'test-instance', generation })
      j.load()
      return j
    })()
  return createDshCommunicationAdapter({
    transport,
    host,
    instance: 'test-instance',
    generation,
    journal: book,
    warn: () => {},
    probeAfterDelivery,
  })
}

function job(overrides = {}) {
  return {
    deliveryId: 'd1',
    jobId: 'd1',
    messageId: 'msg_1',
    kind: 'message',
    attemptId: 'att1',
    lease: 'lease-1',
    policy: 'queue',
    intent: 'task',
    text: 'hello',
    targetSessionId: 'session-B',
    sender: { sessionId: 'session-A', postId: 'alpha:p2' },
    target: { type: 'session', id: 'session-B' },
    context: { postId: 'alpha:p3', tenure: 'T1' },
    ...overrides,
  }
}

function deliveryHandlers(rawJob) {
  return {
    'adapter.register': { ok: true },
    'delivery.claim': { job: rawJob },
    'delivery.start': { job: { ...rawJob, state: 'submitting' } },
    'delivery.finish': { ok: true },
    'delivery.report': { ok: true },
  }
}

// ───────────────────────────── 1. 纯函数：身份 / 地址 / 校验 / 消息形状

await scenario('F1 身份只认 exec.agent.id；没有身份不编造', async () => {
  assert.deepEqual(resolveSessionIdentity({ agent: { id: 'session-A', cwd: 'D:/w' } }), { sessionId: 'session-A', cwd: 'D:/w' })
  assert.equal(resolveSessionIdentity({}), null)
  assert.equal(resolveSessionIdentity({ agent: {} }), null)
  assert.equal(resolveSessionIdentity(null), null)
})

await scenario('F2 地址：岗位必须带项目前缀；会话 id 直投', async () => {
  const { addressOf } = await import('../lib/adapters/dsh/communication/format.js')
  assert.deepEqual(addressOf('alpha:p3'), { type: 'post', id: 'alpha:p3' })
  assert.deepEqual(addressOf('session-abc'), { type: 'session', id: 'session-abc' })
  assert.deepEqual(addressOf('sess-abc123'), { type: 'session', id: 'sess-abc123' })
  assert.equal(addressOf('p3'), null)
  assert.equal(addressOf('a:b:c'), null)
  assert.equal(addressOf(''), null)
})

await scenario('F3 发送校验：默认 queue；steer 必须 correct；正文有上限', async () => {
  const ok = validateSendInput({ target: 'alpha:p3', text: ' hi ' })
  assert.equal(ok.ok, true)
  assert.equal(ok.policy, 'queue')
  assert.equal(ok.intent, 'task')
  assert.equal(ok.text, 'hi')
  assert.equal(validateSendInput({ target: 'alpha:p3', text: 'x', policy: 'steer', intent: 'task' }).reason, 'steer-requires-correct')
  assert.equal(validateSendInput({ target: 'alpha:p3', text: 'x', policy: 'force' }).reason, 'invalid-policy')
  assert.equal(validateSendInput({ target: 'alpha:p3', text: '' }).reason, 'empty-text')
  assert.equal(validateSendInput({ target: 'p3', text: 'x' }).reason, 'invalid-target')
  assert.equal(validateSendInput({ target: 'alpha:p3', text: 'x'.repeat(32_001) }).reason, 'text-too-long')
})

await scenario('F4 消息形状：稳定 [msg:id] + 真实 source；宿主 id 每次尝试不同', async () => {
  const id1 = hostMessageIdFor('msg_1', 'att1')
  const id2 = hostMessageIdFor('msg_1', 'att2')
  assert.match(id1, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-a[0-9a-f]{3}-[0-9a-f]{12}$/)
  assert.notEqual(id1, id2)
  assert.equal(hostMessageIdFor('msg_1', 'att1'), id1)

  const msg = buildHostMessage({
    messageId: 'msg_1', attemptId: 'att1', text: '正文', senderSessionId: 'session-A', senderPostId: 'alpha:p2', replyTo: 'alpha:p2',
  })
  assert.equal(msg.id, id1)
  assert.equal(msg.role, 'user')
  assert.equal(msg.source.kind, PLUGIN)
  assert.equal(msg.source.senderSessionId, 'session-A')
  assert.notEqual(msg.source.kind, 'user')
  assert.notEqual(msg.source.kind, 'plugin')
  assert.equal(msg.content[0].type, 'text')
  assert.ok(msg.content[0].text.startsWith('[msg:msg_1] 来自 岗位 alpha:p2'))
  assert.ok(msg.content[0].text.includes('正文'))
  assert.equal(buildMessageText({ messageId: 'm', text: 't', senderSessionId: 's' }).split('\n')[0], '[msg:m] 来自 会话 s')
})

await scenario('F5 可见性证据要求当前尝试的宿主 id 和插件来源', async () => {
  const hostId = hostMessageIdFor('msg_1', 'att1')
  const byId = findHostDeliveryEvidence([
    { type: 'turn/start', seq: 1 },
    { type: 'user/message', seq: 2, time: 10, data: { id: hostId, source: { kind: PLUGIN } } },
  ], hostId)
  assert.equal(byId.matchedBy, 'host-message-id')
  assert.equal(byId.seq, 2)
  assert.equal(findHostDeliveryEvidence([
    { type: 'user/message', seq: 3, data: { id: 'other', source: { kind: PLUGIN }, content: [{ type: 'text', text: '[msg:msg_1] 正文' }] } },
    { type: 'user/message', seq: 4, data: { id: hostId, source: { kind: 'user' } } },
    { type: 'assistant/message', seq: 5, data: { id: hostId, source: { kind: PLUGIN } } },
  ], hostId), null)
})

// ───────────────────────────── 2. 发送：身份注入 + 请求体没有身份字段

await scenario('A1 发送身份来自 exec；参数里的身份字段被忽略并提示', async () => {
  const transport = makeTransport({ 'message.send': { ok: true, messageId: 'msg_9', deliveryId: 'dly_9', status: 'accepted', scope: { layer: 'project', project: 'alpha' }, resolvedTarget: { type: 'post', postId: 'alpha:p3', sessionId: 'session-B', tenure: 'T2' }, delivery: { state: 'queued', policy: 'queue' } } })
  const adapter = makeAdapter({ transport, host: makeHost() })
  const out = await adapter.send({
    exec: { agent: { id: 'session-A', cwd: 'D:/alpha' } },
    args: { target: 'alpha:p3', message: '请查收', session: 'session-EVIL', from: 'alpha:main' },
  })
  assert.equal(out.ok, true)
  assert.equal(out.messageId, 'msg_9')
  assert.equal(out.deliveryId, 'dly_9')
  assert.deepEqual(out.warnings, ['identity-argument-ignored'])
  const register = transport.of('adapter.register')[0]
  assert.equal(register.body.session, 'session-A')
  assert.equal(register.body.actor.principal.id, 'session-A')
  assert.equal(register.body.host.id, 'dsh')
  assert.equal(register.body.host.instance, 'test-instance')
  assert.equal(register.body.host.generation, 'gen-1')
  const sent = transport.of('message.send')[0].body
  assert.equal(sent.actor.principal.id, 'session-A')
  assert.equal(sent.actor.authentication.method, 'host-attested')
  assert.equal(sent.target.id, 'alpha:p3')
  assert.equal(sent.delivery.policy, 'queue')
  assert.equal(sent.replyTo, 'session-A')
  assert.equal('session' in sent, false)
  assert.equal('from' in sent, false)
  assert.equal('caller' in sent, false)
  assert.equal(JSON.stringify(sent).includes('session-EVIL'), false)
})

await scenario('A1 没有宿主身份：不发请求、不编造发件人', async () => {
  const transport = makeTransport({})
  const adapter = makeAdapter({ transport, host: makeHost() })
  const out = await adapter.send({ exec: {}, args: { target: 'alpha:p3', message: 'x' } })
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'no-host-identity')
  assert.equal(transport.calls.length, 0)
})

await scenario('A1 只有核心接受会话地址后才登记本机在线收件人', async () => {
  const transport = makeTransport({
    'message.send': (body) => {
      if (body.target.id === 'session-denied') throw Object.assign(new Error('denied'), { code: 'hybrid-link-required' })
      return { ok: true, messageId: 'msg_handoff', resolvedTarget: { type: 'session', sessionId: body.target.id } }
    },
  })
  const lookups = []
  const host = makeHost({
    findLiveSession(sessionId) {
      lookups.push(sessionId)
      return { sessionId, cwd: 'D:/alpha' }
    },
  })
  const adapter = makeAdapter({ transport, host })
  const sendTo = (target) => adapter.send({ exec: { agent: { id: 'session-A' } }, args: { target, message: 'handoff' } })
  assert.equal((await sendTo('session-denied')).reason, 'hybrid-link-required')
  assert.equal((await sendTo('session-former')).ok, true)
  assert.deepEqual(lookups, ['session-former'])
  assert.deepEqual(transport.calls.map((row) => row.op), ['adapter.register', 'message.send', 'message.send', 'adapter.register'])
  assert.equal(transport.of('adapter.register')[1].body.session, 'session-former')
})

await scenario('A1 传输失败：回诚实的 ok:false，不伪造 messageId', async () => {
  const transport = makeTransport({
    'message.send': () => {
      throw Object.assign(new Error('service down'), { code: 'transport-error', status: 0 })
    },
  })
  const adapter = makeAdapter({ transport, host: makeHost() })
  const out = await adapter.send({ exec: { agent: { id: 'session-A' } }, args: { target: 'alpha:p3', message: 'x' } })
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'transport-error')
  assert.equal(out.messageId, undefined)
})

// ───────────────────────────── 3. 策略提交：宿主档位与三档证据

await scenario('A3 queue 在跑 → followup（不唤醒）；回执 visible=unavailable', async () => {
  const raw = job({ policy: 'queue' })
  const transport = makeTransport(deliveryHandlers(raw))
  const host = makeHost({ async isRunning() { return { running: true, evidence: 'turn/start 未收尾' } } })
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.ok, true)
  assert.equal(out.mode, 'followup')
  assert.equal(host.calls.deliver.length, 1)
  assert.equal(host.calls.deliver[0].mode, 'followup')
  assert.equal(host.calls.wake.length, 0)
  assert.equal(out.visible, 'unavailable')
  const msg = host.calls.deliver[0].message
  assert.equal(msg.source.kind, PLUGIN)
  assert.ok(msg.content[0].text.startsWith('[msg:msg_1]'))
  const finish = transport.of('delivery.finish')[0].body
  assert.equal(finish.state, 'delivered')
  assert.equal(finish.evidence.kind, 'host-call')
  assert.equal(finish.evidence.mode, 'followup')
  assert.equal(finish.instance, 'test-instance')
  assert.equal(finish.generation, 'gen-1')
  assert.equal(finish.deliveryId, 'd1')
  assert.equal(transport.of('delivery.report').length, 0)
})

await scenario('A3 start 返回的新租约优先于 claim 租约', async () => {
  const raw = job({ policy: 'wake' })
  const transport = makeTransport({
    'delivery.start': { job: { ...raw, lease: 'lease-2' } },
    'delivery.finish': { ok: true },
  })
  const adapter = makeAdapter({ transport, host: makeHost() })
  await adapter.delivery.processJob('session-B', raw)
  const finish = transport.of('delivery.finish')[0].body
  assert.equal(finish.lease, 'lease-2')
})

await scenario('A3 DSH queue injects idle, background and notice messages without wake', async () => {
  for (const [intent, running] of [['task', false], ['context', true], ['notice', true]]) {
    const raw = job({ policy: 'queue', intent })
    const transport = makeTransport(deliveryHandlers(raw))
    const host = makeHost({ async isRunning() { return { running, evidence: 'fixture' } } })
    const adapter = makeAdapter({ transport, host })
    const out = await adapter.delivery.processJob('session-B', raw)
    assert.equal(out.ok, true)
    assert.equal(out.mode, 'inject')
    assert.equal(host.calls.deliver.length, 1)
    assert.equal(host.calls.wake.length, 0)
    assert.equal(transport.of('delivery.start').length, 1)
    assert.equal(transport.of('delivery.finish')[0].body.evidence.mode, 'inject')
  }
})

await scenario('A3 wake 在线 → followup；不额外唤醒', async () => {
  const raw = job({ policy: 'wake', intent: 'task' })
  const transport = makeTransport(deliveryHandlers(raw))
  const host = makeHost()
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.mode, 'followup')
  assert.equal(host.calls.deliver[0].mode, 'followup')
  assert.equal(host.calls.wake.length, 0)
})

await scenario('A3 wake 离线但拉活成功 → followup', async () => {
  const raw = job({ policy: 'wake' })
  const transport = makeTransport(deliveryHandlers(raw))
  let online = false
  const host = makeHost({
    async isOnline() {
      return online
    },
    async wake() {
      online = true
      return { ok: true, wakeWiring: { agentOptions: 'ctx.agentDefaultModel' } }
    },
  })
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.ok, true)
  assert.equal(out.mode, 'followup')
  assert.equal(host.calls.deliver[0].mode, 'followup')
})

await scenario('A3 wake 离线且无接线 → 授权后才唤醒，未交付正文时回队', async () => {
  const raw = job({ policy: 'wake' })
  const transport = makeTransport(deliveryHandlers(raw))
  const host = makeHost({ async isOnline() { return false }, async wake() {
    assert.equal(transport.of('delivery.start').length, 1)
    return { ok: false, reason: 'no-wake-wiring', wakeWiring: { agentOptions: 'none' } }
  } })
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'no-wake-wiring')
  assert.equal(host.calls.deliver.length, 0)
  const finish = transport.of('delivery.finish')[0].body
  assert.equal(finish.state, 'queued')
  assert.equal(finish.evidence.kind, 'wake-not-submitted')
  assert.deepEqual(finish.evidence.wakeWiring, { agentOptions: 'none' })
})

await scenario('A3 inject 离线 → 回队 target-offline，不唤醒', async () => {
  const raw = job({ policy: 'inject' })
  const transport = makeTransport(deliveryHandlers(raw))
  const host = makeHost({ async isOnline() { return false } })
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.reason, 'target-offline')
  assert.equal(host.calls.wake.length, 0)
  assert.equal(host.calls.deliver.length, 0)
  assert.equal(transport.of('delivery.finish')[0].body.state, 'queued')
})

await scenario('A3 a paused or incomplete release never wakes the recipient or uses claimed text', async () => {
  const raw = job({ policy: 'wake' })
  for (const [start, reason] of [
    [() => { throw Object.assign(new Error('Paused'), { code: 'delivery-paused' }) }, 'delivery-paused'],
    [{ job: { ...raw, text: undefined, state: 'submitting' } }, 'message-release-invalid'],
  ]) {
    const transport = makeTransport({ ...deliveryHandlers(raw), 'delivery.start': start })
    const host = makeHost({ async isOnline() { return false } })
    const result = await makeAdapter({ transport, host }).delivery.processJob('session-B', raw)
    assert.equal(result.reason, reason)
    assert.equal(host.calls.wake.length, 0)
    assert.equal(host.calls.deliver.length, 0)
  }
})

await scenario('A3 steer：在跑才投；不在跑回队 steer-unavailable', async () => {
  const raw = job({ policy: 'steer', intent: 'correct' })
  const okTransport = makeTransport(deliveryHandlers(raw))
  const runningHost = makeHost({ async isRunning() { return { running: true, evidence: '在跑' } } })
  const okAdapter = makeAdapter({ transport: okTransport, host: runningHost })
  const okOut = await okAdapter.delivery.processJob('session-B', raw)
  assert.equal(okOut.mode, 'steer')
  assert.equal(runningHost.calls.deliver[0].mode, 'steer')

  const idleTransport = makeTransport(deliveryHandlers(raw))
  const idleHost = makeHost({ async isRunning() { return { running: false, evidence: '空闲' } } })
  const idleAdapter = makeAdapter({ transport: idleTransport, host: idleHost })
  const idleOut = await idleAdapter.delivery.processJob('session-B', raw)
  assert.equal(idleOut.reason, 'steer-unavailable')
  assert.equal(idleHost.calls.deliver.length, 0)
  assert.equal(idleTransport.of('delivery.finish')[0].body.state, 'queued')
})

await scenario('A3 auto 判档：在跑+correct→steer；空闲→followup 且带判档依据', async () => {
  const raw = job({ policy: 'auto', intent: 'correct' })
  const transport = makeTransport(deliveryHandlers(raw))
  const host = makeHost({ async isRunning() { return { running: true, evidence: 'turn/start 未收尾' } } })
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.mode, 'steer')
  const finish = transport.of('delivery.finish')[0].body
  assert.equal(finish.evidence.runningEvidence, 'turn/start 未收尾')

  const raw2 = job({ policy: 'auto', intent: 'task' })
  const transport2 = makeTransport(deliveryHandlers(raw2))
  const host2 = makeHost()
  const adapter2 = makeAdapter({ transport: transport2, host: host2 })
  const out2 = await adapter2.delivery.processJob('session-B', raw2)
  assert.equal(out2.mode, 'followup')
})

await scenario('A2 visible：会话日志有同一消息才上报；没有证据不冒充', async () => {
  const raw = job({ policy: 'wake' })
  const expectedId = hostMessageIdFor('msg_1', 'att1')
  const transport = makeTransport(deliveryHandlers(raw))
  const host = makeHost({
    async readEvents() {
      return [{ type: 'user/message', seq: 7, time: 100, data: { id: expectedId, source: { kind: PLUGIN } } }]
    },
  })
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.visible, 'visible')
  const report = transport.of('delivery.report')[0].body
  assert.equal(report.state, 'visible')
  assert.equal(report.evidence.matchedBy, 'host-message-id')
  assert.equal(report.evidence.seq, 7)

  const transport2 = makeTransport(deliveryHandlers(raw))
  const adapter2 = makeAdapter({ transport: transport2, host: makeHost({ async readEvents() { return null } }) })
  const out2 = await adapter2.delivery.processJob('session-B', raw)
  assert.equal(out2.visible, 'unavailable')
  assert.equal(transport2.of('delivery.report').length, 0)
})

await scenario('A5 换任（真实 start 路径）：目标变了就回队，不投给旧会话', async () => {
  const claimed = job({ targetSessionId: 'session-OLD', policy: 'queue' })
  const started = job({ targetSessionId: 'session-NEW', policy: 'queue' })
  const transport = makeTransport({
    'delivery.finish': { ok: true },
    'delivery.start': { job: started },
  })
  // 目标在跑：queue 也会走到 start；换任由 start 返回 targetChanged 表达，而不是提前 queue-awaiting-turn。
  const host = makeHost({ async isRunning() { return { running: true, evidence: '在跑' } } })
  const adapter = makeAdapter({ transport, host })
  // claim 时目标还是 OLD；start 返回 NEW（服务端按最新任职解析）。
  const out = await adapter.delivery.processJob('session-OLD', claimed)
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'target-changed')
  assert.equal(host.calls.deliver.length, 0)
  assert.equal(transport.of('delivery.start').length, 1, '必须真的走到 start 才能验证换任回报')
  const finish = transport.of('delivery.finish')[0].body
  assert.equal(finish.state, 'queued')
  assert.equal(finish.evidence.kind, 'target-changed')
  assert.equal(finish.evidence.targetSessionId, 'session-NEW')
})

await scenario('A5 start 被拒（post-vacant）：落 failed，不投递', async () => {
  const raw = job({ policy: 'wake' })
  const transport = makeTransport({
    'delivery.start': () => {
      throw Object.assign(new Error('目标岗位空岗'), { code: 'post-vacant', status: 409 })
    },
    'delivery.finish': { ok: true },
  })
  const host = makeHost()
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'post-vacant')
  assert.equal(host.calls.deliver.length, 0)
  const finish = transport.of('delivery.finish')[0].body
  assert.equal(finish.state, 'failed')
  assert.equal(finish.evidence.reason, 'post-vacant')
})

await scenario('A6 非消息作业（native/host-only）：首轮明确拒绝，不冒充已投递', async () => {
  const raw = job({ kind: 'native-request', policy: 'wake' })
  const transport = makeTransport({ 'delivery.start': { job: raw }, 'delivery.finish': { ok: true } })
  const host = makeHost()
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'unsupported-job-kind:native-request')
  assert.equal(host.calls.deliver.length, 0)
  const finish = transport.of('delivery.finish')[0].body
  assert.equal(finish.state, 'failed')
  assert.equal(finish.evidence.kind, 'unsupported-job-kind')
})

await scenario('A2 关闭投递后探测时：不读日志、不猜 visible（重启对账仍可查证）', async () => {
  const raw = job({ policy: 'wake' })
  const transport = makeTransport(deliveryHandlers(raw))
  const host = makeHost()
  const adapter = makeAdapter({ transport, host, probeAfterDelivery: false })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.ok, true)
  assert.equal(out.visible, 'unavailable')
  assert.equal(host.calls.read.length, 0)
  assert.equal(transport.of('delivery.report').length, 0)
})

await scenario('A4 宿主抛错：不记 failed，记 uncertain 并保留证据（可能已被接受）', async () => {
  const raw = job({ policy: 'wake' })
  const transport = makeTransport(deliveryHandlers(raw))
  const host = makeHost({
    async deliver() {
      throw new Error('inbox write exploded after append')
    },
  })
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.state, 'uncertain')
  assert.equal(out.reason, 'host-call-failed')
  const finish = transport.of('delivery.finish')[0].body
  assert.equal(finish.state, 'uncertain')
  assert.equal(finish.evidence.kind, 'host-call-uncertain')
  assert.match(finish.evidence.error, /exploded/)
  assert.equal(adapter.journal.attempt('d1').state, 'uncertain')
  assert.equal(transport.of('delivery.report').length, 0, '不能靠 report 消除证据')
})

await scenario('A4 宿主返回未知失败：同样按 uncertain，不猜成明确拒绝', async () => {
  const raw = job({ policy: 'wake' })
  const transport = makeTransport(deliveryHandlers(raw))
  const host = makeHost({ async deliver() { return { ok: false, reason: 'mystery-failure' } } })
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.state, 'uncertain')
  const finish = transport.of('delivery.finish')[0].body
  assert.equal(finish.state, 'uncertain')
  assert.equal(finish.evidence.reason, 'mystery-failure')
  assert.equal(adapter.journal.attempt('d1').state, 'uncertain')
})

await scenario('A4 宿主拒绝：如实 failed，不写 delivered', async () => {
  const raw = job({ policy: 'wake' })
  const transport = makeTransport(deliveryHandlers(raw))
  const host = makeHost({ async deliver() { return { ok: false, reason: 'inject-unsupported' } } })
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.state, 'failed')
  assert.equal(out.reason, 'inject-unsupported')
  const finish = transport.of('delivery.finish')[0].body
  assert.equal(finish.state, 'failed')
  assert.equal(adapter.journal.attempt('d1').state, 'failed')
})

// ───────────────────────────── 4. 收件与确认

await scenario('A2 pending 收件：领取即上报 delivered（带 attemptId）；明确确认走 message.ack', async () => {
  const transport = makeTransport({
    'message.list': {
      ok: true,
      claimed: true,
      messages: [
        { messageId: 'msg_1', from: 'alpha:p2', text: '一', state: 'accepted', deliveryState: 'claimed', deliveryId: 'd1', attemptId: 'att-1', lease: 'lease-1', leaseExpiresAt: '2026-01-01T00:00:30.000Z' },
        { messageId: 'msg_2', from: 'alpha:p2', text: '二', state: 'accepted', deliveryState: 'claimed', deliveryId: 'd2', attemptId: 'att-2', lease: 'lease-2' },
      ],
    },
    'delivery.report': { ok: true },
    'message.ack': { ok: true, state: 'acknowledged' },
  })
  const adapter = makeAdapter({ transport, host: makeHost() })
  const listed = await adapter.messages({ exec: { agent: { id: 'session-B' } }, args: { pending: true } })
  assert.equal(listed.ok, true)
  assert.equal(listed.claim, true)
  assert.equal(listed.messages.length, 2)
  assert.equal(transport.of('message.list')[0].body.claim, true)
  const reports = transport.of('delivery.report')
  assert.equal(reports.length, 2)
  assert.equal(reports[0].body.deliveryId, 'd1')
  assert.equal(reports[0].body.attemptId, 'att-1')
  assert.equal(reports[0].body.sessionId, 'session-B')
  assert.equal(reports[0].body.state, 'delivered')
  assert.equal(reports[0].body.evidence.kind, 'inbox-tool')
  assert.equal(listed.warnings.length, 0)
  assert.equal(transport.of('delivery.finish').length, 0, 'report 成功时不走兜底 finish')

  const acked = await adapter.ack({ exec: { agent: { id: 'session-B' } }, args: { messageId: 'msg_1' } })
  assert.equal(acked.ok, true)
  assert.equal(acked.state, 'acknowledged')
  assert.equal(transport.of('message.ack')[0].body.actor.principal.id, 'session-B')
  const missing = await adapter.ack({ exec: { agent: { id: 'session-B' } }, args: {} })
  assert.equal(missing.reason, 'missing-message-id')
})

await scenario('A2 pending 只看不领（claim:false）：不上报、不改状态', async () => {
  const transport = makeTransport({
    'message.list': { ok: true, claimed: false, messages: [{ messageId: 'msg_1', text: 'x', deliveryId: 'd1' }] },
  })
  const adapter = makeAdapter({ transport, host: makeHost() })
  const listed = await adapter.messages({ exec: { agent: { id: 'session-B' } }, args: { pending: true, claim: false } })
  assert.equal(listed.ok, true)
  assert.equal(listed.claim, false)
  assert.equal(listed.messages[0].text, null)
  assert.equal(listed.messages[0].bodyAvailable, false)
  assert.equal(transport.of('message.list')[0].body.claim, false)
  assert.equal(transport.of('delivery.report').length, 0)
})

await scenario('A2 收件上报失败：返回 warning，保留未完成交付', async () => {
  const transport = makeTransport({
    'message.list': { ok: true, messages: [{ messageId: 'msg_1', from: 'alpha:main', text: 'x', state: 'accepted', deliveryId: 'd1', attemptId: 'att-1' }] },
    'delivery.report': () => {
      throw Object.assign(new Error('该作业由另一个适配器实例投递'), { code: 'instance-mismatch', status: 403 })
    },
  })
  const adapter = makeAdapter({ transport, host: makeHost() })
  const listed = await adapter.messages({ exec: { agent: { id: 'session-B' } }, args: { pending: true } })
  assert.equal(listed.ok, true)
  assert.equal(listed.messages.length, 0)
  assert.ok(listed.warnings.some((w) => w.startsWith('report-failed:')))
})

await scenario('A2 report 失败但有租约：用 finish 兜底收口，避免租约过期重复投递', async () => {
  const transport = makeTransport({
    'message.list': {
      ok: true,
      messages: [{ messageId: 'msg_1', text: 'x', state: 'accepted', deliveryId: 'd1', attemptId: 'att-1', lease: 'lease-1' }],
    },
    'delivery.report': () => {
      throw Object.assign(new Error('report 暂时失败'), { code: 'transport-error', status: 0 })
    },
    'delivery.finish': { ok: true },
  })
  const adapter = makeAdapter({ transport, host: makeHost() })
  const listed = await adapter.messages({ exec: { agent: { id: 'session-B' } }, args: { pending: true } })
  assert.equal(listed.ok, true)
  assert.equal(listed.messages[0].state, 'delivered')
  assert.equal(listed.warnings.length, 0)
  const finish = transport.of('delivery.finish')[0].body
  assert.equal(finish.deliveryId, 'd1')
  assert.equal(finish.lease, 'lease-1')
  assert.equal(finish.attemptId, 'att-1')
  assert.equal(finish.sessionId, 'session-B')
  assert.equal(finish.state, 'delivered')
  assert.equal(finish.evidence.kind, 'inbox-tool')
})

// ───────────────────────────── 5. 重启对账

await scenario('A7 重启（核心有 reconcile）：按上一代次逐条收口，不重投', async () => {
  const file = tmpFile('restart')
  const gen1 = createJournal({ file, instance: 'test-instance', generation: 'gen-1' })
  gen1.load()
  gen1.registerSession('session-B', 'D:/beta')
  gen1.beginAttempt({ deliveryId: 'd1', messageId: 'msg_1', sessionId: 'session-B', lease: 'lease-1', policy: 'queue', state: 'claimed', attemptId: 'att-1' })
  gen1.beginAttempt({ deliveryId: 'd2', messageId: 'msg_2', sessionId: 'session-B', lease: 'lease-2', policy: 'queue', state: 'submitting', attemptId: 'att-2', hostMessageId: 'host-2' })
  gen1.beginAttempt({ deliveryId: 'd3', messageId: 'msg_3', sessionId: 'session-B', lease: 'lease-3', policy: 'queue', state: 'submitting', attemptId: 'att-3', hostMessageId: 'host-3' })
  gen1.beginAttempt({ deliveryId: 'd4', messageId: 'msg_4', sessionId: 'session-B', lease: 'lease-4', policy: 'queue', state: 'delivered', attemptId: 'att-4', hostMessageId: 'host-4' })

  const transport = makeTransport({
    'adapter.register': { ok: true },
    'delivery.reconcile': (body) => ({
      ok: true,
      results: body.deliveries.map((row) => ({
        deliveryId: row.deliveryId,
        ok: true,
        state: row.action === 'release' ? 'queued' : row.action,
      })),
    }),
  })
  const host = makeHost({
    async readEvents(sessionId) {
      if (sessionId !== 'session-B') return []
      return [
        { type: 'user/message', seq: 11, time: 1, data: { id: 'host-2', source: { kind: PLUGIN } } },
        { type: 'user/message', seq: 12, time: 2, data: { id: 'host-4', source: { kind: PLUGIN } } },
      ]
    },
  })
  const journal = createJournal({ file, instance: 'test-instance', generation: 'gen-1' })
  journal.load()
  const adapter = makeAdapter({ transport, host, generation: 'gen-2', journal })
  const summary = await adapter.boot()
  assert.deepEqual(summary, { generation: 'gen-1', claimed: 0, visible: 2, uncertain: 1, failed: 0, released: 1, legacy: false })
  assert.equal(host.calls.deliver.length, 0, '重启不得重投')
  assert.equal(transport.of('delivery.finish').length, 0)
  assert.equal(transport.of('delivery.report').length, 0)
  const reconciled = transport.of('delivery.reconcile')[0].body
  assert.deepEqual(reconciled.deliveries.map((row) => row.action), ['release', 'visible', 'uncertain', 'visible'])
  assert.equal(reconciled.deliveries[0].attemptId, 'att-1')
  assert.equal(journal.attempt('d1').state, 'queued')
  assert.equal(journal.attempt('d2').state, 'visible')
  assert.equal(journal.attempt('d3').state, 'uncertain')
  assert.equal(journal.attempt('d4').state, 'visible')
})

await scenario('A7 重启：旧日志缺 attemptId 的条目只标 uncertain，不调 finish/report', async () => {
  const file = tmpFile('restart-no-attempt')
  const gen1 = createJournal({ file, instance: 'test-instance', generation: 'gen-1' })
  gen1.load()
  gen1.registerSession('session-B', 'D:/beta')
  gen1.beginAttempt({ deliveryId: 'd1', messageId: 'msg_1', sessionId: 'session-B', lease: 'lease-1', policy: 'queue', state: 'claimed' })

  let reconcileCalls = 0
  const transport = makeTransport({
    'adapter.register': { ok: true },
    'delivery.reconcile': () => {
      reconcileCalls += 1
      return { ok: true, results: [] }
    },
  })
  const journal = createJournal({ file, instance: 'test-instance', generation: 'gen-1' })
  journal.load()
  const adapter = makeAdapter({ transport, host: makeHost(), generation: 'gen-2', journal })
  const summary = await adapter.boot()
  assert.equal(summary.uncertain, 1)
  assert.equal(reconcileCalls, 0, '没有 attemptId 不应发 reconcile')
  assert.equal(transport.of('delivery.finish').length, 0, '旧代次不能 finish')
  assert.equal(transport.of('delivery.report').length, 0)
  assert.equal(journal.attempt('d1').state, 'uncertain')
  assert.equal(journal.attempt('d1').reason, 'missing-attempt-id')
})

await scenario('A7 重启：reconcile 传输失败只标 uncertain，不退回 finish 消除证据', async () => {
  const file = tmpFile('restart-transport')
  const gen1 = createJournal({ file, instance: 'test-instance', generation: 'gen-1' })
  gen1.load()
  gen1.registerSession('session-B', 'D:/beta')
  gen1.beginAttempt({ deliveryId: 'd1', messageId: 'msg_1', sessionId: 'session-B', lease: 'lease-1', policy: 'queue', state: 'submitting', attemptId: 'att-1', hostMessageId: 'host-1' })

  const transport = makeTransport({
    'adapter.register': { ok: true },
    'delivery.reconcile': () => {
      throw Object.assign(new Error('service down'), { code: 'transport-error', status: 0 })
    },
  })
  const journal = createJournal({ file, instance: 'test-instance', generation: 'gen-1' })
  journal.load()
  const adapter = makeAdapter({ transport, host: makeHost(), generation: 'gen-2', journal })
  const summary = await adapter.boot()
  assert.equal(summary.legacy, false)
  assert.equal(summary.uncertain, 1)
  assert.equal(transport.of('delivery.finish').length, 0)
  assert.equal(transport.of('delivery.report').length, 0)
  assert.equal(journal.attempt('d1').state, 'uncertain')
  assert.match(journal.attempt('d1').reason, /reconcile-failed/)
})

await scenario('A7 重启（核心无 reconcile）：退回 finish/report 逐条兼容，不重投', async () => {
  const file = tmpFile('restart-legacy')
  const gen1 = createJournal({ file, instance: 'test-instance', generation: 'gen-1' })
  gen1.load()
  gen1.registerSession('session-B', 'D:/beta')
  gen1.beginAttempt({ deliveryId: 'd1', messageId: 'msg_1', sessionId: 'session-B', lease: 'lease-1', policy: 'queue', state: 'claimed', attemptId: 'att-1' })
  gen1.beginAttempt({ deliveryId: 'd2', messageId: 'msg_2', sessionId: 'session-B', lease: 'lease-2', policy: 'queue', state: 'submitting', attemptId: 'att-2', hostMessageId: 'host-2' })

  const transport = makeTransport({
    'adapter.register': { ok: true },
    'delivery.reconcile': () => {
      throw Object.assign(new Error('unknown operation'), { code: 'unknown-operation', status: 404 })
    },
    'delivery.finish': { ok: true },
    'delivery.report': { ok: true },
  })
  const host = makeHost({
    async readEvents() {
      return [{ type: 'user/message', seq: 11, time: 1, data: { id: 'host-2', source: { kind: PLUGIN } } }]
    },
  })
  const journal = createJournal({ file, instance: 'test-instance', generation: 'gen-1' })
  journal.load()
  const adapter = makeAdapter({ transport, host, generation: 'gen-2', journal })
  const summary = await adapter.boot()
  assert.equal(summary.legacy, true)
  assert.equal(summary.released, 1)
  assert.equal(summary.visible, 1)
  assert.equal(host.calls.deliver.length, 0)
  assert.equal(transport.of('delivery.finish')[0].body.state, 'queued')
  assert.equal(transport.of('delivery.report')[0].body.state, 'visible')
})

await scenario('A7 uncertain 不会被 tick 领取或重投；领取前按当前代次登记', async () => {
  const file = tmpFile('tick')
  const journal = createJournal({ file, instance: 'test-instance', generation: 'gen-1' })
  journal.load()
  journal.registerSession('session-B', 'D:/beta')
  journal.beginAttempt({ deliveryId: 'd9', messageId: 'msg_9', sessionId: 'session-B', lease: 'l9', policy: 'queue', state: 'uncertain' })

  let claims = 0
  const transport = makeTransport({
    'adapter.register': { ok: true },
    'delivery.claim': () => {
      claims += 1
      return { job: null }
    },
  })
  const host = makeHost()
  const adapter = makeAdapter({ transport, host, journal })
  const tickOut = await adapter.tick()
  assert.equal(tickOut.processed, 0)
  assert.equal(claims, 1)
  assert.equal(host.calls.deliver.length, 0)
  assert.equal(transport.of('delivery.claim')[0].body.session, 'session-B')
  assert.deepEqual(transport.of('delivery.claim')[0].body.policies, ['queue', 'wake', 'inject', 'steer', 'auto'])
})

await scenario('A8 轮询覆盖后位新任，并与同时发生的工具调用共用一次登记', async () => {
  const transport = makeTransport({
    'delivery.claim': { job: null },
    'message.directory': { ok: true },
  })
  const host = makeHost({ listCurrentRoleSessions: () => [
    { sessionId: 'session-A', cwd: 'D:/alpha' },
    { sessionId: 'session-B', cwd: 'D:/alpha' },
  ] })
  const adapter = makeAdapter({ transport, host })
  await adapter.tick({ maxSessions: 1 })
  const [, directory] = await Promise.all([
    adapter.tick({ maxSessions: 1 }),
    adapter.directory({ exec: { agent: { id: 'session-B' } } }),
  ])
  assert.equal(directory.ok, true)
  assert.deepEqual(transport.of('adapter.register').map((call) => call.body.session), ['session-A', 'session-B'])
  assert.deepEqual(transport.of('delivery.claim').map((call) => call.body.session), ['session-A', 'session-B'])
})

// ───────────────────────────── 6. 传输层与注册接线

await scenario('T1 endpoint 只允许回环；HTTP 传输带令牌但错误不含令牌', async () => {
  assert.equal(normalizeEndpoint('http://127.0.0.1:17890/'), 'http://127.0.0.1:17890')
  assert.equal(normalizeEndpoint('http://localhost:17890'), 'http://localhost:17890')
  assert.throws(() => normalizeEndpoint('http://example.com:17890'), /回环/)
  assert.throws(() => normalizeEndpoint('http://user:pass@127.0.0.1:1'), /用户名/)
  assert.throws(() => normalizeEndpoint('ftp://127.0.0.1:1'), /http/)

  const calls = []
  const transport = createHttpTransport({
    endpoint: 'http://127.0.0.1:17890',
    token: 'secret-token',
    async fetchImpl(url, options) {
      calls.push({ url, options })
      return new Response(JSON.stringify({ ok: true, messageId: 'msg_1' }), { status: 200, headers: { 'content-type': 'application/json' } })
    },
  })
  const result = await transport.post('message.send', { hello: 1 })
  assert.equal(result.messageId, 'msg_1')
  assert.equal(calls[0].url, 'http://127.0.0.1:17890/v1/message.send')
  assert.equal(calls[0].options.headers.authorization, 'Bearer secret-token')
  assert.equal(calls[0].options.method, 'POST')

  const failing = createHttpTransport({
    endpoint: 'http://127.0.0.1:17890',
    token: 'secret-token',
    async fetchImpl() {
      return new Response(JSON.stringify({ ok: false, reason: 'cross-project-denied' }), { status: 403 })
    },
  })
  await assert.rejects(async () => failing.post('message.send', {}), (error) => {
    assert.equal(error.code, 'cross-project-denied')
    assert.equal(String(error.message).includes('secret-token'), false)
    return true
  })
})

await scenario('W1 部署配置：默认关闭；缺令牌/非回环明确不启动', async () => {
  assert.equal(normalizeCommunicationOptions(null), null)
  assert.equal(normalizeCommunicationOptions({}), null)
  assert.equal(normalizeCommunicationOptions({ enabled: false, endpoint: 'http://127.0.0.1:1', tokenEnv: 'T' }, { T: 'x' }), null)
  assert.equal(normalizeCommunicationOptions({ endpoint: 'http://127.0.0.1:1' }, {}).problem, 'missing-token')
  assert.equal(normalizeCommunicationOptions({ endpoint: 'http://example.com:1', tokenEnv: 'T' }, { T: 'x' }).problem, 'endpoint-not-loopback')
  const valid = normalizeCommunicationOptions({ endpoint: 'http://127.0.0.1:17890', tokenEnv: 'T', pollMs: 200 }, { T: 'x', DSH_PROFILE: 'test' })
  assert.equal(valid.endpoint, 'http://127.0.0.1:17890')
  assert.equal(valid.token, 'x')
  assert.equal(valid.instance.startsWith('dsh-'), true)
  assert.equal(valid.pollMs, 200)
  assert.equal(valid.visibleProbe, true)
  assert.equal(normalizeCommunicationOptions({ endpoint: 'http://127.0.0.1:17890', tokenEnv: 'T', visibleProbe: false }, { T: 'x' }).visibleProbe, false)
})

await scenario('W2 启用后注册工具、岗位提示和宿主提问监听', async () => {
  const calls = []
  const listeners = new Map()
  const ctx = {
    tools: { register(def) { calls.push(def.name); return () => {} } },
    get userQuestions() { throw new Error('userQuestions requires inject') },
    inject(dependencies, register) {
      assert.deepEqual(dependencies, ['userQuestions'])
      return register({ on: ctx.on, userQuestions: {} })
    },
    on(name, listener) {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
  }
  const empty = registerDshCommunication(ctx, { raw: undefined, config: { stateDir: tmpRoot } })
  assert.equal(typeof empty, 'function')
  assert.deepEqual(calls, [])
  assert.equal(listeners.size, 0)

  const rolesDir = fs.mkdtempSync(path.join(tmpRoot, 'roles-'))
  const writeOwners = (member, lead) => fs.writeFileSync(path.join(rolesDir, 'posts.json'), JSON.stringify({
    schemaVersion: 2, posts: {
      'alpha:p2': { postId: 'alpha:p2', project: 'alpha', layer: 'domain', name: 'p2', ownerSessionId: member },
      'alpha:main': { postId: 'alpha:main', project: 'alpha', layer: 'project', name: 'main', ownerSessionId: lead },
    },
  }))
  writeOwners('session-A', 'session-L')

  const dispose = registerDshCommunication(ctx, {
    raw: {
      endpoint: 'http://127.0.0.1:59999', tokenEnv: 'COMM_TEST_TOKEN', instance: 'test-instance',
      autoDeliver: false, delegateQuestionsProjects: ['alpha'], reviewUserQuestionsProjects: ['beta'],
      reviewSandboxApprovals: { alpha: { pwsh: ['workspace-write'] } },
    },
    config: { stateDir: rolesDir },
    env: { COMM_TEST_TOKEN: 'tok', DSH_PROFILE: 'test' },
    warn: () => {},
  })
  assert.equal(typeof dispose, 'function')
  assert.equal(typeof listeners.get('user-questions/request'), 'function')
  assert.equal(typeof listeners.get('approval/request'), 'function')
  assert.deepEqual(calls.sort(), [
    'comm_ack', 'comm_answer_request', 'comm_artifact', 'comm_create_event_hook', 'comm_decide_approval', 'comm_directory', 'comm_disclose_work_event',
    'comm_list_approvals', 'comm_list_post_links', 'comm_list_requests', 'comm_messages',
    'comm_publish_work_event', 'comm_revoke_event_disclosure', 'comm_revoke_event_hook', 'comm_send', 'comm_set_post_link', 'comm_task_wait',
  ])
  const listener = listeners.get('system-prompt/assemble')
  const prompt = async (id, names = calls) => {
    const agent = { id }
    const toolSet = { view: (scope) => {
      assert.equal(scope, agent)
      return new Set(names)
    } }
    const assembly = { sections: [{ name: 'existing', text: 'original' }] }
    const result = await listener(assembly, { agent, scope: agent, toolSet }, async () => assembly)
    assert.deepEqual(result.sections[0], assembly.sections[0])
    assert.equal(assembly.sections.length, 1)
    return result.sections.slice(1).map((section) => section.text).join('\n')
  }
  assert.equal(await prompt('session-N'), '')
  const ordinary = await prompt('session-A')
  assert.match(ordinary, /comm_publish_work_event.*task\.started.*task\.completed/)
  assert.match(ordinary, /comm_directory.*canMessage.*comm_send.*queue.*wake/)
  assert.doesNotMatch(ordinary, /comm_create_event_hook/)
  assert.doesNotMatch(ordinary, /comm_disclose_work_event/)
  assert.doesNotMatch(ordinary, /comm_set_post_link/)
  assert.match(await prompt('session-L'), /comm_create_event_hook/)
  assert.match(await prompt('session-L'), /comm_disclose_work_event.*comm_revoke_event_disclosure/)
  assert.match(await prompt('session-L'), /comm_list_post_links.*comm_set_post_link/)
  assert.doesNotMatch(await prompt('session-L', calls.filter((name) => name !== 'comm_send')), /comm_directory/)
  writeOwners('session-N', 'session-L')
  assert.equal(await prompt('session-A'), '')
  assert.match(await prompt('session-N'), /comm_publish_work_event/)
  dispose()
  assert.equal(listeners.size, 0)
})

await scenario('W3 JSON Schema tool requirements are declared at the object level', async () => {
  const adapter = makeAdapter({ transport: makeTransport({}), host: makeHost() })
  const definitions = buildCommunicationTools(adapter)
  function check(schema) {
    assert.equal(Object.hasOwn(schema, 'min'), false)
    assert.equal(Object.hasOwn(schema, 'max'), false)
    if (schema.required !== undefined) {
      assert.ok(Array.isArray(schema.required) && schema.required.every((key) => Object.hasOwn(schema.properties, key)))
    }
    for (const property of Object.values(schema.properties || {})) check(property)
    if (schema.items) check(schema.items)
  }
  for (const tool of definitions) check(tool.parameters)
  const byName = new Map(definitions.map((tool) => [tool.name, tool.parameters]))
  assert.deepEqual(byName.get('comm_list_requests').required, ['project'])
  assert.deepEqual(byName.get('comm_list_approvals').required, ['project'])
  assert.deepEqual(byName.get('comm_decide_approval').required, ['requestId', 'decision'])
  for (const name of ['comm_list_requests', 'comm_list_approvals']) {
    const limits = byName.get(name).properties.limit
    assert.deepEqual([limits.minimum, limits.maximum], [1, 50])
  }
})

await scenario('W3 工具 schema 没有可自报的身份字段', async () => {
  const adapter = makeAdapter({ transport: makeTransport({}), host: makeHost() })
  const defs = buildCommunicationTools(adapter)
  assert.deepEqual(defs.map((d) => d.name), [
    'comm_send', 'comm_directory', 'comm_messages', 'comm_create_event_hook', 'comm_revoke_event_hook',
    'comm_ack', 'comm_list_requests', 'comm_answer_request', 'comm_list_approvals', 'comm_decide_approval',
    'comm_publish_work_event', 'comm_disclose_work_event',
    'comm_artifact', 'comm_task_wait', 'comm_revoke_event_disclosure',
    'comm_list_post_links', 'comm_set_post_link',
  ])
  for (const def of defs) {
    const props = Object.keys(def.parameters.properties || {})
    for (const name of ['session', 'sessionId', 'from', 'caller', 'principal', 'actor', 'worker']) {
      assert.equal(props.includes(name), false, `${def.name} 不应暴露 ${name}`)
    }
  }
  const sendDef = defs.find((d) => d.name === 'comm_send')
  assert.ok(sendDef.parameters.properties.target)
  assert.ok(sendDef.parameters.properties.message)
  assert.ok(sendDef.parameters.properties.policy.enum.includes('queue'))
  assert.ok(sendDef.parameters.properties.policy.enum.includes('wake'))
  const workDef = defs.find((d) => d.name === 'comm_publish_work_event')
  assert.deepEqual(Object.keys(workDef.parameters.properties), ['eventType', 'taskId', 'summary', 'sourceMessageId', 'operationId'])
})

// ───────────────────────────── 汇总

await scenario('E1 event notification: summary metadata only, no body, no comm_ack hint', async () => {
  const notification = { notificationId: 'n1', eventId: 'e1', hookId: 'h1', eventType: 'task.blocked', sourceProject: 'alpha', taskId: 't1', occurredAt: '2026-12-01T00:00:00.000Z', content: 'summary', body: { taskId: 't1', summary: 'SECRET-BODY' } }
  const raw = job({ kind: 'event', messageId: '', policy: 'inject', notification })
  raw.state = 'submitting'
  const transport = makeTransport({ 'delivery.start': { job: raw }, 'delivery.finish': { ok: true } })
  const host = makeHost({ async readEvents() { return [] } })
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.ok, true)
  assert.equal(host.calls.deliver.length, 1)
  const message = host.calls.deliver[0].message
  const text = message.content[0].text
  assert.ok(text.startsWith('[ntf:n1]'), text)
  assert.equal(text.includes('SECRET-BODY'), false)
  assert.equal(text.includes('comm_ack'), false)
  assert.equal(message.id, hostNotificationIdFor('n1', raw.attemptId || raw.deliveryId))
  assert.equal(adapter.journal.attempt('d1').notificationId, 'n1')
  assert.equal(adapter.journal.attempt('d1').kind, 'event')
})

await scenario('E2 event notification: body mode only when granted; visible by native message ID', async () => {
  const notification = { notificationId: 'n2', eventId: 'e2', hookId: 'h2', eventType: 'task.blocked', sourceProject: 'alpha', taskId: 't2', content: 'body', body: { taskId: 't2', summary: 'ALLOWED-SUMMARY' } }
  const raw = job({ kind: 'event', messageId: '', policy: 'inject', notification })
  raw.state = 'submitting'
  const transport = makeTransport({ 'delivery.start': { job: raw }, 'delivery.finish': { ok: true }, 'delivery.report': { ok: true } })
  const host = makeHost({
    async readEvents() {
      return [{ type: 'user/message', seq: 7, data: { id: hostNotificationIdFor('n2', raw.attemptId), source: { kind: PLUGIN } } }]
    },
  })
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  const text = host.calls.deliver[0].message.content[0].text
  assert.ok(text.includes('ALLOWED-SUMMARY'))
  assert.equal(out.visible, 'visible')
  assert.equal(transport.of('delivery.report')[0].body.state, 'visible')
})

await scenario('E3 event start without explicit submitting: no host delivery, uncertain', async () => {
  const notification = { notificationId: 'n3', eventId: 'e3', hookId: 'h3', eventType: 'task.blocked', sourceProject: 'alpha' }
  const raw = job({ kind: 'event', messageId: '', policy: 'inject', notification })
  const transport = makeTransport({ 'delivery.start': { job: raw }, 'delivery.finish': { ok: true } })
  const host = makeHost()
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.state, 'uncertain')
  assert.equal(host.calls.deliver.length, 0)
  assert.equal(transport.of('delivery.finish')[0].body.state, 'uncertain')
})

await scenario('E4 event start post-vacant: claimed -> queued for next owner', async () => {
  const notification = { notificationId: 'n4', eventId: 'e4', hookId: 'h4', eventType: 'task.blocked', sourceProject: 'alpha' }
  const raw = job({ kind: 'event', messageId: '', policy: 'inject', notification })
  const transport = makeTransport({
    'delivery.start': () => {
      throw Object.assign(new Error('空岗'), { code: 'post-vacant', status: 409 })
    },
    'delivery.finish': { ok: true },
  })
  const host = makeHost()
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.queued, true)
  assert.equal(host.calls.deliver.length, 0)
  assert.equal(transport.of('delivery.finish')[0].body.state, 'queued')
})

await scenario('E5 event start says submitting but target/notification missing: no delivery', async () => {
  const notification = { notificationId: 'n5', eventId: 'e5', hookId: 'h5', eventType: 'task.blocked', sourceProject: 'alpha' }
  const raw = job({ kind: 'event', messageId: '', policy: 'inject', notification })
  raw.state = 'submitting'
  raw.targetSessionId = ''
  raw.notification = null
  const transport = makeTransport({ 'delivery.start': { job: raw }, 'delivery.finish': { ok: true } })
  const host = makeHost()
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.state, 'uncertain')
  assert.equal(host.calls.deliver.length, 0)
  assert.equal(transport.of('delivery.finish')[0].body.state, 'uncertain')
})

await scenario('H2 hook transport failure keeps the pre-generated operationId for retry', async () => {
  const transport = makeTransport({
    'hook.create': () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) },
    'hook.revoke': () => { throw Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }) },
  })
  const adapter = makeAdapter({ transport, host: makeHost() })
  const created = await adapter.createEventHook({
    exec: { agent: { id: 'session-B' } },
    args: { targetPostId: 'alpha:p3', match: { eventTypes: ['task.blocked'] } },
  })
  assert.equal(created.ok, false)
  assert.ok(created.operationId && created.operationId.startsWith('hook-'), JSON.stringify(created))
  await adapter.createEventHook({
    exec: { agent: { id: 'session-B' } },
    args: { targetPostId: 'alpha:p3', match: { eventTypes: ['task.blocked'] }, operationId: created.operationId },
  })
  assert.equal(transport.of('hook.create')[1].body.operationId, created.operationId)
  const revoked = await adapter.revokeEventHook({ exec: { agent: { id: 'session-B' } }, args: { hookId: 'hook-1' } })
  assert.equal(revoked.ok, false)
  assert.ok(revoked.operationId && revoked.operationId.startsWith('revoke-'), JSON.stringify(revoked))
})

await scenario('Q1 request job: inject notice only carries IDs, no body or ack hint', async () => {
  const req = { requestId: 'req_1', project: 'alpha', sourcePostId: 'alpha:p2' }
  const raw = job({ kind: 'request', messageId: '', policy: 'inject', request: req })
  raw.state = 'submitting'
  const transport = makeTransport({ 'delivery.start': { job: raw }, 'delivery.finish': { ok: true } })
  const host = makeHost({ async readEvents() { return [] } })
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.ok, true)
  const text = host.calls.deliver[0].message.content[0].text
  assert.ok(text.startsWith('[req:req_1]'), text)
  assert.equal(text.includes('comm_ack'), false)
  assert.equal(text.includes('selected'), false)
  assert.equal(adapter.journal.attempt('d1').kind, 'request')
  assert.equal(adapter.journal.attempt('d1').requestId, undefined)
})

await scenario('Q2 request start without submitting/request id: no host delivery', async () => {
  const req = { requestId: 'req_2', project: 'alpha', sourcePostId: 'alpha:p2' }
  const raw = job({ kind: 'request', messageId: '', policy: 'inject', request: req })
  raw.state = 'submitting'
  const transport = makeTransport({ 'delivery.start': { job: { ...raw, request: null } }, 'delivery.finish': { ok: true } })
  const host = makeHost()
  const adapter = makeAdapter({ transport, host })
  const out = await adapter.delivery.processJob('session-B', raw)
  assert.equal(out.state, 'uncertain')
  assert.equal(host.calls.deliver.length, 0)
})

await scenario('Q3 request tools: list/answer inject actor and answer shape', async () => {
  const transport = makeTransport({
    'request.list': { ok: true, requests: [] },
    'request.answer': { ok: true, requestId: 'req_3', state: 'answered' },
  })
  const adapter = makeAdapter({ transport, host: makeHost() })
  await adapter.listRequests({ exec: { agent: { id: 'session-A' } }, args: { project: 'alpha' } })
  assert.equal(transport.of('request.list')[0].body.actor.principal.id, 'session-A')
  assert.equal(transport.of('request.list')[0].body.project, 'alpha')
  const answered = await adapter.answerRequest({
    exec: { agent: { id: 'session-A' } },
    args: { requestId: 'req_3', answer: { answers: [{ id: 'q1', selected: ['Yes'] }] } },
  })
  assert.equal(answered.ok, true)
  assert.deepEqual(transport.of('request.answer')[0].body.answer, { answers: [{ id: 'q1', selected: ['Yes'] }] })
})

await scenario('Q4 question delegation: high-priority blocking path, strict unsupported shapes fail', async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'delegate-'))
  const entry = { sessionId: 'session-B', from: 'session-0', to: 'session-B', reason: 'test', operationId: 'ten-1', at: '2026-11-01T00:00:00.000Z' }
  const post = {
    postId: 'alpha:p2', name: 'p2', layer: 'domain', project: 'alpha', ownerSessionId: 'session-B',
    since: '2026-11-01T00:00:00.000Z', by: 'test', note: '', createdAt: '2026-11-01T00:00:00.000Z',
    createdBy: 'test', revision: 1, lastOperationId: 'ten-1', pendingHandoff: null, meta: {}, history: [entry],
    terminatedAt: null, terminatedBy: null, terminateNote: null,
  }
  fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: {}, posts: { 'alpha:p2': post } }))
  const listeners = []
  const ctx = { on(name, listener, options) { listeners.push({ name, listener, options }); return () => {} } }
  const source = { requestId: 'req_ok', kind: 'project-main', postId: 'alpha:main', answeredAt: '2026-12-01T00:00:00Z' }
  let opened = null
  const adapter = {
    async openQuestionRequest({ questions }) { opened = questions; return { ok: true, requestId: 'req_ok' } },
    async waitQuestionRequest() { return { ok: true, answer: { answers: [{ id: 'q1', selected: ['Yes'] }] }, answerSource: source } },
    async cancelQuestionRequest() { return { ok: true } },
  }
  const warnings = []
  const dispose = registerQuestionDelegation(ctx, { adapter, stateDir: dir, projects: ['alpha'], warn: (message) => warnings.push(message) })
  assert.equal(typeof dispose, 'function')
  assert.equal(listeners[0].name, 'user-questions/request')
  assert.equal(listeners[0].options.prepend, true)
  const transcript = []
  const request = { agent: { id: 'session-B', steer: (message) => transcript.push(message) }, questions: [{ id: 'q1', question: 'Proceed?' }] }
  const answer = await listeners[0].listener(request, () => { throw new Error('must not fall through') })
  assert.deepEqual(answer, { answers: [{ id: 'q1', selected: ['Yes'] }] })
  assert.equal(opened[0].id, 'q1')
  assert.equal(transcript[0].role, 'user')
  assert.equal(transcript[0].source.kind, PLUGIN)
  const [label, entryText] = transcript[0].content[0].text.split('\n')
  assert.match(label, /项目主岗代答/)
  assert.deepEqual(JSON.parse(entryText), { ...source, callId: null, questionIds: ['q1'] })
  assert.deepEqual(warnings, [])
  assert.deepEqual(await listeners[0].listener({ ...request, agent: { ...request.agent, steer() { throw new Error('unavailable') } } }, () => {}), answer)
  assert.equal(warnings.length, 1)
  let decision = 'reject'
  let calls = 0
  const reviewAdapter = { async reviewNativeRequest() { return decision === 'offline'
    ? { ok: false, reason: 'communication-unavailable' } : { ok: true, decision } } }
  const native = () => { calls++; return Promise.resolve({ answers: [{ id: 'q1', selected: [] }] }) }
  registerQuestionDelegation(ctx, { adapter: reviewAdapter, stateDir: dir, reviewProjects: ['alpha'] })
  const gate = listeners.at(-1).listener
  await assert.rejects(() => gate(request, native), { code: 'QUESTION_REVIEW_REJECTED' })
  assert.equal(calls, 0)
  decision = 'allow-user'
  await gate(request, native)
  assert.equal(calls, 1)
  assert.equal(transcript.length, 1, 'native human reply does not receive a delegated source annotation')
  await assert.rejects(() => gate({ ...request, wait: { timed: true, callId: 'timed' } }, native), { code: 'QUESTION_REVIEW_REQUIRES_BLOCKING' })
  registerSandboxApprovalDelegation(ctx, { adapter: reviewAdapter, stateDir: dir,
    projects: new Map([['alpha', new Map([['inert_test_tool', new Set(['workspace-write'])]])]]) })
  const sandbox = listeners.at(-1).listener
  decision = 'allow-once'
  const approved = { agent: request.agent, toolName: 'inert_test_tool', callId: 'original', signal: new AbortController().signal,
    reason: 'escalate sandbox to workspace-write: test reason' }
  assert.equal(await sandbox(approved, native), 'allowed-once')
  await sandbox({ ...approved, callId: undefined }, native)
  assert.equal(await sandbox({ ...approved, signal: AbortSignal.abort() }, native), 'cancelled')
  assert.equal(calls, 2)
  await sandbox({ ...approved, reason: 'escalate sandbox to danger-full-access: outside delegated scope' }, native)
  decision = 'offline'
  await sandbox(approved, native)
  assert.equal(calls, 4)
  decision = 'reject'
  assert.equal(await sandbox(approved, native), 'rejected')
  assert.equal(calls, 4)
  await assert.rejects(
    () => listeners[0].listener({ ...request, questions: [{ id: 'q1', question: 'Approve?', intent: { kind: 'approval' } }] }, () => {}),
    (error) => error.name === 'UserQuestionError' && error.code === 'UNSUPPORTED_QUESTION_INTENT',
  )
  await assert.rejects(
    () => listeners[0].listener({ ...request, wait: { callId: 'c1', timed: true } }, () => {}),
    (error) => error.name === 'UserQuestionError' && error.code === 'QUESTION_DELEGATION_UNAVAILABLE',
  )
})

await scenario('Q5 expired answer decision is a failure, never an empty answer batch', async () => {
  const transport = makeTransport({
    'request.get': { ok: true, requestId: 'req_x', state: 'answered', answerExpired: true, answer: null },
  })
  const adapter = makeAdapter({ transport, host: makeHost() })
  const out = await adapter.waitQuestionRequest({ exec: { agent: { id: 'session-B' } }, requestId: 'req_x', timeoutMs: 1000 })
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'answer-expired')
  assert.equal(out.answer, undefined)
})

await scenario('Q6 timed late answer: foreground NO_PROVIDER then native userQuestions.answer binds callId', async () => {
  const dir = fs.mkdtempSync(path.join(tmpRoot, 'delegate-timed-'))
  const entry = { sessionId: 'session-B', from: 'session-0', to: 'session-B', reason: 'test', operationId: 'ten-1', at: '2026-11-01T00:00:00.000Z' }
  const post = {
    postId: 'alpha:p2', name: 'p2', layer: 'domain', project: 'alpha', ownerSessionId: 'session-B',
    since: '2026-11-01T00:00:00.000Z', by: 'test', note: '', createdAt: '2026-11-01T00:00:00.000Z',
    createdBy: 'test', revision: 1, lastOperationId: 'ten-1', pendingHandoff: null, meta: {}, history: [entry],
    terminatedAt: null, terminatedBy: null, terminateNote: null,
  }
  fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: {}, posts: { 'alpha:p2': post } }))
  const listeners = []
  const ctx = { on(name, listener, options) { listeners.push({ name, listener, options }); return () => {} } }
  const nativeCalls = []
  let sourceStillCurrent = true
  let rechecks = 0
  const answer = { answers: [{ id: 'q1', selected: ['Late'] }] }
  const answerSource = { requestId: 'req_late', kind: 'project-main', postId: 'alpha:main' }
  const adapter = {
    async openQuestionRequest() { return { ok: true, requestId: 'req_timed', expiresAt: new Date(Date.now() + 300_000).toISOString() } },
    async waitQuestionRequest({ signal, expiresAt, timeoutMs }) {
      assert.ok(Date.parse(expiresAt) > Date.now() + 240_000, 'timed wait inherits the core deadline')
      assert.equal(timeoutMs, undefined)
      return await new Promise((resolve) => {
        const timer = setTimeout(() => resolve({
          ok: true, answer, answerSource,
        }), 60)
        signal?.addEventListener('abort', () => {
          clearTimeout(timer)
          resolve({ ok: false, reason: 'aborted' })
        }, { once: true })
      })
    },
    async getQuestionRequest() {
      rechecks++
      if (!sourceStillCurrent) throw Object.assign(new Error('request-source-stale'), { code: 'request-source-stale' })
      return { ok: true, state: 'answered', answer, answerSource }
    },
    async cancelQuestionRequest() { return { ok: true } },
  }
  const continuedAt = Date.now() + 40
  registerQuestionDelegation(ctx, {
    adapter, stateDir: dir, projects: ['alpha'],
    userQuestions: {
      continued() { return Date.now() >= continuedAt ? [{ callId: 'call_late', state: 'continued' }] : [] },
      answer(agent, callId, answer) { nativeCalls.push({ agent, callId, answer }); return true },
    },
  })
  const controller = new AbortController()
  controller.abort({ code: 'ASK_TIMED_OUT' })
  const request = {
    agent: { id: 'session-B', steer(message) { nativeCalls.push({ message }) } },
    questions: [{ id: 'q1', question: 'Late?' }],
    wait: { callId: 'call_late', timed: true },
    signal: controller.signal,
  }
  await assert.rejects(
    () => listeners[0].listener(request, () => {}),
    (error) => error.name === 'UserQuestionError' && error.code === 'NO_PROVIDER',
  )
  await new Promise((resolve) => setTimeout(resolve, 250))
  assert.equal(nativeCalls.length, 2)
  assert.equal(nativeCalls[0].callId, 'call_late')
  assert.deepEqual(nativeCalls[0].answer.answers, [{ id: 'q1', selected: ['Late'] }])
  assert.equal(nativeCalls[1].message.source.kind, PLUGIN)
  assert.equal(nativeCalls[1].message.source.requestId, 'req_late')
  assert.equal(JSON.parse(nativeCalls[1].message.content[0].text.split('\n')[1]).callId, 'call_late')
  assert.equal(rechecks, 1)

  sourceStillCurrent = false
  await assert.rejects(() => listeners[0].listener(request, () => {}), { code: 'NO_PROVIDER' })
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.equal(rechecks, 2, 'late native commit revalidates the source after continued is available')
  assert.equal(nativeCalls.length, 2, 'a stale source cannot submit an already-read answer')

  const cancelled = new AbortController()
  cancelled.abort({ code: 'TURN_CANCELLED' })
  await assert.rejects(
    () => listeners[0].listener({ ...request, signal: cancelled.signal }, () => {}),
    (error) => error.name === 'UserQuestionError' && error.code === 'QUESTION_DELEGATION_FAILED',
  )
  await new Promise((resolve) => setTimeout(resolve, 120))
  assert.equal(nativeCalls.length, 2, 'real cancel must not backfill or annotate')
})

await scenario('H1 hook tools: identity injected, field shape, revoke', async () => {
  const transport = makeTransport({
    'hook.create': { ok: true, hookId: 'hook-1', status: 'active' },
    'hook.revoke': { ok: true, state: 'revoked' },
  })
  const adapter = makeAdapter({ transport, host: makeHost() })
  const created = await adapter.createEventHook({
    exec: { agent: { id: 'session-B' } },
    args: { targetPostId: 'alpha:p3', match: { eventTypes: ['task.blocked'], taskIds: ['t1'] }, grant: { content: 'body', fields: ['summary'] }, policy: 'wake' },
  })
  assert.equal(created.ok, true)
  assert.equal(created.hookId, 'hook-1')
  const body = transport.of('hook.create')[0].body
  assert.equal(body.actor.principal.id, 'session-B')
  assert.equal(body.targetPostId, 'alpha:p3')
  assert.deepEqual(body.match.eventTypes, ['task.blocked'])
  assert.deepEqual(body.match.taskIds, ['t1'])
  assert.deepEqual(body.grant, { content: 'body', fields: ['summary'] })
  assert.equal(body.policy, 'wake')
  const revoked = await adapter.revokeEventHook({ exec: { agent: { id: 'session-B' } }, args: { hookId: 'hook-1' } })
  assert.equal(revoked.ok, true)
  assert.equal(revoked.state, 'revoked')
  assert.equal(transport.of('hook.revoke')[0].body.hookId, 'hook-1')
})

console.log(`\n=== communication adapter: ${results.length - failed}/${results.length} passed ===`)
if (failed > 0) {
  console.error(`${failed} scenario(s) failed`)
  process.exit(1)
}
