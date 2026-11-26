import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { claimPost, openPost } from '../lib/core/primitives.js'
import { connectAppServer } from '../lib/adapters/codex/app-server.js'
import { openCodexRelay, relayTools } from '../lib/adapters/codex/relay.js'
import { pendingRelayMessages, readRelayBinding, relayBindingPath } from '../lib/adapters/codex/relay-store.js'
import { loadInbox } from '../lib/adapters/dsh/messaging.js'

const [phase, runDirectory, sessionId] = process.argv.slice(2)
assert.ok(['prepare', 'verify', 'recheck'].includes(phase) && path.isAbsolute(runDirectory ?? ''), 'Expected prepare|verify|recheck and an isolated run directory')
const stateDir = path.join(runDirectory, 'home', 'state')
const cwd = path.join(runDirectory, 'project')
const executable = process.env.DSH_TEST_CODEX_EXECUTABLE || undefined
const proofFile = path.join(runDirectory, 'relay-proof.json')
const project = 'relaypilot'

function assertReceipt(receipt) {
  assert.equal(receipt.ok, true, receipt.message)
  return receipt
}

if (phase === 'prepare') {
  assert.match(sessionId ?? '', /^session-[a-f0-9-]{36}$/i)
  assert.ok(!fs.existsSync(path.join(stateDir, 'posts.json')), 'Use a fresh isolated ledger')
  const server = await connectAppServer({ cwd, executable })
  let thread
  try {
    ({ thread } = await server.request('thread/start', {
      cwd, dynamicTools: relayTools, ephemeral: false, approvalPolicy: 'never', sandbox: 'read-only',
    }))
    await server.request('thread/name/set', { threadId: thread.id, name: 'DSH 9916 连续收件联调' })
  } finally { await server.close() }
  const actorId = `codex-${thread.id}`
  const system = assertReceipt(openPost(stateDir, {
    project, name: 'system', actorSessionId: actorId,
    note: '负责跨宿主协作的方向、岗位分工和交付验收。分派工作时明确目标、约束和完成标准，由负责人选择方案与步骤。按用户指示维护本岗职责及目标和项目共同目标。',
    operationId: 'relay-pilot-post-codex',
  }))
  assertReceipt(claimPost(stateDir, {
    postId: system.postId, actorSessionId: actorId, expectedRevision: system.revision, operationId: 'relay-pilot-claim-codex',
  }))
  const worker = assertReceipt(openPost(stateDir, {
    project, name: 'worker', actorSessionId: actorId,
    note: '负责 DSH 侧跨宿主协作验证，包括任务接收、执行回执、常见故障排查和验收记录。自行安排职责范围内的验证工作，遇到跨岗问题时与主会话协调。',
    operationId: 'relay-pilot-post-dsh',
  }))
  assertReceipt(claimPost(stateDir, {
    postId: worker.postId, actorSessionId: actorId, targetSessionId: sessionId, expectedRevision: worker.revision, operationId: 'relay-pilot-claim-dsh',
  }))
  const binding = { actorId, threadId: thread.id, postId: system.postId, dshPostIds: [worker.postId] }
  fs.writeFileSync(relayBindingPath(stateDir), `${JSON.stringify(binding, null, 2)}\n`, { flag: 'wx' })
  console.log(JSON.stringify({ ...binding, dshSessionId: sessionId }))
} else {
  const baseUrl = 'http://127.0.0.1:9916/api/dsh-domain-bridge'
  const state = await (await fetch(`${baseUrl}/state`)).json()
  assert.equal(state.ok, true)
  assert.equal(path.resolve(state.reads.stateDir), path.resolve(stateDir), '9916 must be using the pilot ledger')
  assert.ok(!fs.existsSync(proofFile), 'Preserve existing proof')
  const binding = readRelayBinding(stateDir)
  assert.ok(binding)
  const [workerPostId] = binding.dshPostIds
  const relay = phase === 'verify' ? await openCodexRelay({ stateDir, cwd, executable }) : null
  const runs = []
  try {
    for (const [task, values, expected] of [['relay-pilot-a', '19 + 23', '42'], ['relay-pilot-b', '53 - 6', '47']]) {
      const expectedReturn = `${task} result=${expected}`
      if (phase === 'recheck') {
        const outbound = loadInbox(stateDir, workerPostId).records.find((record) => record.relay?.operationId === task)
        const inbound = loadInbox(stateDir, binding.postId).records.find((record) => record.message === expectedReturn)
        assert.equal(outbound?.status, 'delivered')
        assert.equal(inbound?.status, 'delivered')
        assert.equal(inbound.deliveryThreadId, binding.threadId)
        assert.ok(inbound.acknowledgedAt && inbound.deliveryTurnId)
        runs.push({ task, expectedReturn, outbound: {
          messageId: outbound.id, operationId: task, postId: workerPostId,
          sessionId: outbound.deliverySessionId, revision: outbound.deliveryRevision, status: outbound.status,
        }, inbound: {
          messageId: inbound.id, status: inbound.status, deliveryThreadId: inbound.deliveryThreadId,
          deliveryTurnId: inbound.deliveryTurnId, deliveryRevision: inbound.deliveryRevision,
          acknowledgedAt: inbound.acknowledgedAt, postId: binding.postId, operationId: inbound.relay.operationId,
        } })
        continue
      }
      const assignment = `隔离投递验收 ${task}。调用 board 确认你是 ${workerPostId}。计算 ${values}，然后调用 send，target=${binding.postId}，mode=followup，operationId=${task}-return，message 文本为 ${task} result=加减运算的数字结果。收到回执后结束。只使用 board 和 send。`
      const turn = await relay.runTurn(`这是 9916 隔离验收。只调用 dsh_relay_send 一次，三个参数如下。收到回执后结束。${JSON.stringify({ postId: workerPostId, operationId: task, message: assignment })}`)
      assert.equal(turn.status, 'completed')
      const outbound = loadInbox(stateDir, workerPostId).records.find((record) => record.relay?.operationId === task)
      assert.ok(outbound, `Codex did not enqueue ${task}`)
      const until = Date.now() + 110_000
      while (!pendingRelayMessages(stateDir, binding.postId, 'codex').some((row) => row.message === expectedReturn)) {
        const current = loadInbox(stateDir, workerPostId).records.find((record) => record.id === outbound.id)
        assert.notEqual(current.status, 'failed', `DSH post delivery failed: ${current.failedReason}`)
        if (Date.now() > until) throw Error(`No exact DSH reply for ${task}; outgoing status ${current.status}`)
        await pause(500)
      }
      const expectedRecord = pendingRelayMessages(stateDir, binding.postId, 'codex').find((row) => row.message === expectedReturn)
      const inbound = await relay.receiveNext()
      assert.equal(inbound?.messageId, expectedRecord.id)
      assert.equal(inbound.status, 'delivered')
      assert.equal(inbound.deliveryThreadId, binding.threadId)
      const delivered = loadInbox(stateDir, workerPostId).records.find((record) => record.id === outbound.id)
      assert.equal(delivered.status, 'delivered')
      runs.push({ task, expectedReturn, outbound: {
        messageId: delivered.id, operationId: task, postId: workerPostId,
        sessionId: delivered.deliverySessionId, revision: delivered.deliveryRevision, status: delivered.status,
      }, inbound: { ...inbound, postId: binding.postId, operationId: expectedRecord.relay.operationId } })
      console.log(JSON.stringify(runs.at(-1)))
    }
  } finally { await relay?.close() }

  const reader = await connectAppServer({ cwd, executable })
  try {
    await reader.request('thread/read', { threadId: binding.threadId })
    const turns = await reader.request('thread/turns/list', { threadId: binding.threadId, limit: 12 })
    for (const { inbound, expectedReturn } of runs) {
      const persisted = turns.data.find((turn) => turn.id === inbound.deliveryTurnId)
      assert.equal(persisted?.status, 'completed')
      const items = await reader.request('thread/items/list', { threadId: binding.threadId, turnId: persisted.id, limit: 30 })
      const contents = items.data.map((row) => row.item)
      assert.ok(contents.some((item) => item.type === 'userMessage' && JSON.stringify(item).includes(expectedReturn)))
      assert.ok(contents.some((item) => item.type === 'dynamicToolCall' && item.tool === 'dsh_relay_ack' &&
        item.success === true && item.arguments?.messageId === inbound.messageId))
    }
  } finally { await reader.close() }
  fs.writeFileSync(proofFile, `${JSON.stringify({ port: 9916, threadId: binding.threadId, runs, historyVerified: true }, null, 2)}\n`, { flag: 'wx' })
  console.log(JSON.stringify({ port: 9916, threadId: binding.threadId, delivered: runs.length, historyVerified: true }))
}
