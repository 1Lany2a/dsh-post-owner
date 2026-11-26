/**
 * 退出版的版本校验（2026-11-16 收尾任务）。
 *
 * 要防的那件事：**同一个会话离岗、又重新担任同一个岗位**。这时两段任职的 `ownerSessionId`
 * 完全一样，能把它们分开的只有 `revision`。如果代退出只校验"现任是不是 A"，那么一条
 * 针对**上一段**任职的旧请求会在重新上岗后命中现任、顺利退掉**新**那段任职 —— 而且回执看不出问题。
 *
 * 所以判据是：
 *   ① 带目标的退出（工具 `release` 带 `postId` / CLI `release`）**必须带版本**；
 *      只给负责人 id 一律拒绝（`missing-expected-revision`）；
 *   ② 给了**旧的**版本 ⇒ `REVISION_CONFLICT`，且现任、版本、通知全部不动；
 *   ③ 重试沿用原版本与原 `operationId` ⇒ 幂等回放，不重新提交、不重复通知。
 *
 * 本文件同时跑**工具面**（`buildPostOwnerTools`）与**CLI 真进程**（`bin/post-owner.mjs`）。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { claimPost, releasePost } from '../lib/core/primitives.js'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.join(HERE, '..', 'bin', 'post-owner.mjs')
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-exit-tenure-'))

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

const BOSS = 'session-boss-1' // 持体系主岗 ⇒ 有代退出权限
const A = 'session-a-1' // 被代退出的会话（离岗后又重新上岗）

let seq = 0
function caseDir() {
  const dir = path.join(ROOT, `c${++seq}`, 'state')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
function postShape(o = {}) {
  return {
    name: 'x',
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
  }
}
function seed(stateDir, posts) {
  fs.writeFileSync(
    path.join(stateDir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 9 }, posts }, null, 2),
    'utf8',
  )
}
const book = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'))
const ownerOf = (dir, id) => book(dir).posts[id].ownerSessionId
const revisionOf = (dir, id) => book(dir).posts[id].revision

/** 造一个"第一段任职":A 持岗,版本 5;Boss 持体系主岗。 */
function seedFirstTenure(dir) {
  seed(dir, {
    'p:sys': { postId: 'p:sys', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: BOSS, revision: 2 }) },
    'p:x': { postId: 'p:x', ...postShape({ ownerSessionId: A, revision: 5, history: [{ sessionId: A, to: A, reason: 'claim' }] }) },
  })
}

/** 让 A 离岗（rev+1）再重新上岗（rev+1）⇒ 现任仍是 A，但已经是**第二段**任职。 */
function reincumbent(dir) {
  const out = releasePost(dir, { actorSessionId: A, operationId: 'seed-exit' })
  assert.equal(out.ok, true, `A 离岗应当成功（${out.code}）`)
  const back = claimPost(dir, { postId: 'p:x', actorSessionId: A, expectedRevision: revisionOf(dir, 'p:x'), operationId: 'seed-back' })
  assert.equal(back.ok, true, `A 重新上岗应当成功（${back.code} ${back.message}）`)
}

function fakeSend() {
  const calls = []
  return {
    calls,
    definition: {
      name: 'send',
      async execute(args) {
        calls.push({ args })
        return { ok: true, delivered: true }
      },
    },
  }
}
function toolsWith(stateDir, send) {
  const ctx = { tools: { get: (name) => (name === 'send' ? send || null : null) } }
  return buildPostOwnerTools(ctx, { stateDir })
}
const as = (id) => ({ agent: { id }, session: { header: {} } })

function runCli(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { code: 0, json: JSON.parse(stdout), stderr: '' }
  } catch (error) {
    let json = null
    try {
      json = JSON.parse(String(error.stdout || ''))
    } catch {
      json = null
    }
    return { code: error.status === undefined ? -1 : error.status, json, stderr: String(error.stderr || '') }
  }
}

// ── A. 工具面：只给负责人 id 不够

await kase('T1', '工具代退出：只给 A 的 ID、不给版本 ⇒ 拒绝（同一会话两段任职的 id 一模一样）', async () => {
  const dir = caseDir()
  seedFirstTenure(dir)
  reincumbent(dir)
  const before = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')
  const send = fakeSend()
  const tools = toolsWith(dir, send.definition)

  const r = await tools.release.execute({ postId: 'p:x', expectedOwnerSessionId: A, operationId: 'stale-id-only' }, as(BOSS))
  assert.equal(r.ok, false, '只给 id 的旧请求必须被拒')
  assert.equal(r.code, 'REVISION_CONFLICT')
  assert.equal(r.detail && r.detail.reason, 'missing-expected-revision')
  assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), before, '账本字节不变')
  assert.equal(ownerOf(dir, 'p:x'), A, '现任不变')
  assert.equal(send.calls.length, 0, '拒绝路径零通知')
})

await kase('T2', '工具代退出：给**上一段**任职的旧版本 ⇒ REVISION_CONFLICT，现任/版本不动，零通知', async () => {
  const dir = caseDir()
  seedFirstTenure(dir)
  const oldRevision = revisionOf(dir, 'p:x') // 5（第一段任职时的版本）
  reincumbent(dir)
  const before = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')
  const currentRevision = revisionOf(dir, 'p:x')
  assert.ok(currentRevision > oldRevision, '第二段任职的版本必须比第一段高')
  const send = fakeSend()
  const tools = toolsWith(dir, send.definition)

  const r = await tools.release.execute(
    { postId: 'p:x', expectedRevision: oldRevision, expectedOwnerSessionId: A, operationId: 'stale-rev' },
    as(BOSS),
  )
  assert.equal(r.ok, false, '旧版本的退出请求必须被拒')
  assert.equal(r.code, 'REVISION_CONFLICT')
  assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), before, '账本字节不变')
  assert.equal(ownerOf(dir, 'p:x'), A, '现任不变')
  assert.equal(revisionOf(dir, 'p:x'), currentRevision, '版本不变')
  assert.equal(send.calls.length, 0, '拒绝路径零通知')
})

await kase('T3', '工具代退出：拿**当前**版本重试同一次请求 ⇒ 只提交一次；同 operationId 重放不发第二次通知', async () => {
  const dir = caseDir()
  seedFirstTenure(dir)
  reincumbent(dir)
  const send = fakeSend()
  const tools = toolsWith(dir, send.definition)
  const args = { postId: 'p:x', expectedRevision: revisionOf(dir, 'p:x'), operationId: 'ok-1' }

  const first = await tools.release.execute(args, as(BOSS))
  assert.equal(first.ok, true, `带当前版本应当成功（${first.code} ${first.message}）`)
  assert.equal(ownerOf(dir, 'p:x'), null, '账本里真的腾空')
  assert.equal(send.calls.length, 1, '代退出成功发 1 条通知')
  const snapshot = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')

  const again = await tools.release.execute(args, as(BOSS))
  assert.equal(again.ok, true)
  assert.equal(again.replayed, true, '同 operationId 同载荷重放')
  assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), snapshot, '重放不再写账本')
  assert.equal(send.calls.length, 1, '**重放不许再发一次通知**')
})

// ── B. CLI 真进程：同样两条

await kase('T4', 'CLI release：只给 `--expected-owner`（无版本）⇒ 拒绝，账本不变', async () => {
  const dir = caseDir()
  seedFirstTenure(dir)
  reincumbent(dir)
  const before = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')
  const out = runCli(['release', '--state-dir', dir, '--session', BOSS, '--post', 'p:x', '--expected-owner', A])
  assert.notEqual(out.code, 0, '必须拒绝')
  assert.equal(out.json && out.json.code, 'REVISION_CONFLICT')
  assert.equal(out.json.detail && out.json.detail.reason, 'missing-expected-revision')
  assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), before, '账本字节不变')
})

await kase('T5', 'CLI release：给上一段任职的旧版本 ⇒ REVISION_CONFLICT，现任与版本不动', async () => {
  const dir = caseDir()
  seedFirstTenure(dir)
  const oldRevision = revisionOf(dir, 'p:x')
  reincumbent(dir)
  const before = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')
  const currentRevision = revisionOf(dir, 'p:x')
  const out = runCli(['release', '--state-dir', dir, '--session', BOSS, '--post', 'p:x', '--expected-revision', String(oldRevision)])
  assert.notEqual(out.code, 0, '旧版本必须拒绝')
  assert.equal(out.json && out.json.code, 'REVISION_CONFLICT')
  assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), before, '账本字节不变')
  assert.equal(ownerOf(dir, 'p:x'), A)
  assert.equal(revisionOf(dir, 'p:x'), currentRevision)
})

await kase('T6', 'CLI release：拿当前版本 + 同 operationId 重试 ⇒ 成功一次；再重试是幂等回放', async () => {
  const dir = caseDir()
  seedFirstTenure(dir)
  reincumbent(dir)
  const args = ['release', '--state-dir', dir, '--session', BOSS, '--post', 'p:x', '--expected-revision', String(revisionOf(dir, 'p:x')), '--operation-id', 'cli-ok-1']
  const first = runCli(args)
  assert.equal(first.code, 0, `第一次应当成功（${first.code} ${JSON.stringify(first.json && first.json.code)}）`)
  assert.equal(ownerOf(dir, 'p:x'), null)
  const snapshot = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')
  const again = runCli(args)
  assert.equal(again.code, 0, '重试仍然回成功（幂等）')
  assert.equal(again.json.replayed, true, '标明这是回放')
  assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), snapshot, '重放不写账本')
})

console.log(`\n[exit-tenure] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed) {
  console.log('失败项：')
  for (const f of failures) console.log(`  - ${f.id} ${f.title}\n    ${f.message}`)
  process.exitCode = 1
}
