/**
 * ② prepare 真接线（T16a-1）：`handoff-flow` 的六步接上**真** `create_domain_session` 与 `send`。
 *
 * 这套用例只证明 **② 层**（磁盘上的代码行为）：真调建会话、真投卡、失败不换人。
 * 真机效果（新会话真的被建出来、真的读到卡）在重启后的活进程里验 —— 见 `docs/DEVELOPER-GUIDE.md`。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { runHandoffWithDeps, runDomainPostHandoff } from '../lib/adapters/dsh/handoff-wiring.js'
import { readBook } from '../lib/core/posts.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-handoff-wiring-'))
process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(ROOT, 'home')
fs.mkdirSync(process.env.DSH_DOMAIN_BRIDGE_HOME, { recursive: true })

let passed = 0
let failed = 0
const failures = []
async function kase(id, title, fn) {
  try {
    await fn()
    passed += 1
    console.log(`[PASS] ${id} ${title}`)
  } catch (error) {
    failed += 1
    failures.push({ id, title, message: String(error && error.message ? error.message : error) })
    console.log(`[FAIL] ${id} ${title} — ${error && error.message ? error.message : String(error)}`)
  }
}
function eq(a, b, m) {
  assert.deepEqual(a, b, m)
}
function ok(c, m) {
  assert.ok(c, m)
}

let seq = 0
const postShape = (o = {}) => ({
  name: 'asr',
  layer: 'domain',
  project: 'p',
  ownerSessionId: null,
  since: null,
  by: null,
  note: '',
  createdAt: '2026-11-01T00:00:00.000Z',
  createdBy: 'seed',
  revision: 1,
  lastOperationId: null,
  pendingHandoff: null,
  meta: {},
  history: [],
  terminatedAt: null,
  terminatedBy: null,
  terminateNote: null,
  ...o,
})
function caseDir() {
  const dir = path.join(ROOT, `c${++seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return { stateDir: dir, config: { stateDir: dir } }
}
function seed(stateDir, posts) {
  fs.writeFileSync(
    path.join(stateDir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 20 }, posts }, null, 2),
    'utf8',
  )
}
function ownerOf(stateDir, postId) {
  const read = readBook(stateDir)
  return read.book && read.book.posts && read.book.posts[postId] ? read.book.posts[postId].ownerSessionId : null
}
/** 假 defs：create 回一条新会话；send 记账；都可配置成失败。 */
function fakeDefs(options = {}) {
  const calls = { create: [], send: [] }
  return {
    calls,
    create: {
      execute: async (args) => {
        calls.create.push(args)
        if (options.createFails) return { created: false, reason: 'sessionController-unavailable' }
        return {
          created: true,
          session: { id: options.sessionId || 'session-new-1' },
          handoffCard: { ok: true, path: 'C:/tmp/handoff-card.md', bytes: 512 },
          claim: { deprecated: true, wrote: false },
        }
      },
    },
    send: {
      execute: async (args) => {
        calls.send.push(args)
        if (options.sendFails) return { delivered: false, reason: 'unreachable' }
        return { delivered: true, mode: args.mode }
      },
    },
  }
}

await kase('H1', '成功路径：真建会话 → 真投卡 → 换人（六步全跑，owner 变了）', async () => {
  const { stateDir, config } = caseDir()
  seed(stateDir, { 'p:p1': { postId: 'p:p1', ...postShape({ ownerSessionId: 'session-old' }) } })
  const defs = fakeDefs()
  const flow = await runHandoffWithDeps(
    { ctx: {}, config, defs, actorAgent: { id: 'session-old', session: { header: { cwd: 'D:/proj' } } } },
    { postId: 'p:p1', actorSessionId: 'session-old', cwd: 'D:/proj' },
  )
  eq(flow.ok, true, `流程应当成功（实际：${flow.code || ''} ${flow.message || ''}）`)
  eq(ownerOf(stateDir, 'p:p1'), 'session-new-1', '换人之后 ownerSessionId 必须是新会话')
  eq(defs.calls.create.length, 1, 'prepare 必须真调了一次 create_domain_session')
  eq(defs.calls.send.length, 1, '卡必须真投了一次')
  eq(defs.calls.send[0].target, 'session-new-1', '卡投给新会话')
  eq(defs.calls.send[0].mode, 'followup', 'followup ⇒ 它会真的被唤醒去读')
  const steps = (flow.steps || []).map((s) => s.step)
  for (const step of ['prepare', 'card', 'ack', 'confirm', 'swap', 'broadcast']) {
    ok(steps.includes(step), `steps 里必须有 ${step}（实际 ${steps.join(',')}）`)
  }
})

await kase('H2', '建会话失败 ⇒ 不换人，failedStep=prepare', async () => {
  const { stateDir, config } = caseDir()
  seed(stateDir, { 'p:p1': { postId: 'p:p1', ...postShape({ ownerSessionId: 'session-old' }) } })
  const defs = fakeDefs({ createFails: true })
  const flow = await runHandoffWithDeps({ ctx: {}, config, defs }, { postId: 'p:p1', actorSessionId: 'session-old', cwd: 'D:/proj' })
  eq(flow.ok, false, '建会话失败就必须失败')
  eq((flow.steps || []).at(-1).step, 'prepare', '失败步骤要如实报 prepare')
  eq((flow.steps || []).at(-1).ok, false, 'prepare 那一步必须标 ok:false')
  eq(ownerOf(stateDir, 'p:p1'), 'session-old', '失败绝不能换人')
  eq(defs.calls.send.length, 0, '备会话都没成，不许再投卡')
})

await kase('H3', '投卡失败 ⇒ 不换人，且本流程开的窗口被补偿清掉', async () => {
  const { stateDir, config } = caseDir()
  seed(stateDir, { 'p:p1': { postId: 'p:p1', ...postShape({ ownerSessionId: 'session-old' }) } })
  const defs = fakeDefs({ sendFails: true })
  const flow = await runHandoffWithDeps({ ctx: {}, config, defs }, { postId: 'p:p1', actorSessionId: 'session-old', cwd: 'D:/proj' })
  eq(flow.ok, false, '投卡失败就必须失败')
  eq((flow.steps || []).at(-1).step, 'card', '失败步骤要如实报 card')
  eq((flow.steps || []).at(-1).ok, false, 'card 那一步必须标 ok:false')
  eq(ownerOf(stateDir, 'p:p1'), 'session-old', '失败绝不能换人')
  const read = readBook(stateDir)
  eq(read.book.posts['p:p1'].pendingHandoff, null, '补偿要把本流程开的窗口清掉（否则岗位被卡死在半交接）')
})

await kase('H4', '空岗 ⇒ 没有可交接的人（POST_VACANT）', async () => {
  const { stateDir, config } = caseDir()
  seed(stateDir, { 'p:p1': { postId: 'p:p1', ...postShape({ ownerSessionId: null }) } })
  const defs = fakeDefs()
  const flow = await runHandoffWithDeps({ ctx: {}, config, defs }, { postId: 'p:p1', actorSessionId: 'session-x', cwd: 'D:/proj' })
  eq(flow.ok, false)
  eq(flow.code, 'POST_VACANT')
  eq(defs.calls.create.length, 0, '前置就被拒，一次会话都不许建')
})

await kase('H5', '越权（非负责人且无覆盖权限）⇒ AUTHORITY_DENIED，不换人', async () => {
  const { stateDir, config } = caseDir()
  seed(stateDir, { 'p:p1': { postId: 'p:p1', ...postShape({ ownerSessionId: 'session-old' }) } })
  const defs = fakeDefs()
  const flow = await runHandoffWithDeps({ ctx: {}, config, defs }, { postId: 'p:p1', actorSessionId: 'session-stranger', cwd: 'D:/proj' })
  eq(flow.ok, false)
  eq(flow.code, 'AUTHORITY_DENIED')
  eq(ownerOf(stateDir, 'p:p1'), 'session-old')
  eq(defs.calls.create.length, 0, '越权时不许先建会话（否则白烧一条会话）')
})

await kase('H6', '给新会话的 brief 必须是"接任者、不是负责人"（与断账后的首句同口径）', async () => {
  const { stateDir, config } = caseDir()
  seed(stateDir, { 'p:p1': { postId: 'p:p1', ...postShape({ ownerSessionId: 'session-old' }) } })
  const defs = fakeDefs()
  await runHandoffWithDeps({ ctx: {}, config, defs }, { postId: 'p:p1', actorSessionId: 'session-old', cwd: 'D:/proj' })
  const brief = String(defs.calls.create[0].brief || '')
  // 时序中立 + 条件化行动指令（体系主 2026-11-02）：绝对化的"不要开工"会让换届净结果
  // 变成一个被要求别干活的负责人（swap 紧随 card 之后，此后没人再通知它"你已经是负责人"）。
  ok(brief.includes('已经完成'), `brief 必须承认"交接可能已完成"（实际：${brief.slice(0, 160)}）`)
  ok(brief.includes('board'), 'brief 必须给判断方法：先看 board 的 ownerSessionId')
  ok(brief.includes('已经在岗'), 'brief 必须给"是你就开工"的行动指令')
  ok(!brief.includes('不要开工') || brief.includes('不是你'), '不许把"不要开工"写成无条件指令')
  ok(!brief.includes('已把 owners 记到本会话'), 'brief 不许重复那句假话')
  eq(defs.calls.create[0].domain, 'p:asr', 'domain 用「项目:岗位」')
  eq(defs.calls.create[0].layer, 'domain', 'layer 透传')
})

await kase('H7', '命令层入口 runDomainPostHandoff：找到岗位 ⇒ handled:true 并跑完流程', async () => {
  const { stateDir, config } = caseDir()
  seed(stateDir, { 'p:p1': { postId: 'p:p1', ...postShape({ ownerSessionId: 'session-old' }) } })
  const defs = fakeDefs()
  const outcome = await runDomainPostHandoff({ ctx: {}, config, defs, key: 'p:asr', actorSessionId: 'session-old', cwd: 'D:/proj' })
  eq(outcome.handled, true, '账本里有这个岗位 ⇒ 命令层必须走编排')
  eq(outcome.ok, true, `流程应当成功（实际 ${outcome.code || ''} ${outcome.message || ''}）`)
  eq(outcome.toSessionId, 'session-new-1', '要报出接任会话')
  eq(ownerOf(stateDir, 'p:p1'), 'session-new-1', '岗位必须真的换人')
})

await kase('H8', '命令层入口：账本里没有这个岗位 ⇒ handled:false（落回旧路径，不假装处理了）', async () => {
  const { stateDir, config } = caseDir()
  seed(stateDir, {})
  const defs = fakeDefs()
  const outcome = await runDomainPostHandoff({ ctx: {}, config, defs, key: 'p:asr', actorSessionId: 'session-old', cwd: 'D:/proj' })
  eq(outcome.handled, false, '没有岗位就必须交回命令层，不许静默当成成功')
  eq(outcome.reason, 'no-such-post')
  eq(defs.calls.create.length, 0, '一次会话都不许建')
})

// ---------------------------------------------------------------- 收尾

if (process.env.KEEP_TMP !== '1') {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

if (failures.length) {
  console.log('')
  console.log('--- 失败明细 ---')
  for (const item of failures) console.log(`${item.id} ${item.title}\n  ${item.message}`)
}
console.log(`[handoff-wiring] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
