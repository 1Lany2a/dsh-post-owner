/**
 * B4/B5 新建换任的**顺序**、拒绝副作用、重放与复用（2026-11-16 后端第二批补办）。
 *
 * 判据（对照架构复核的失败项）：
 *   · 确定无权 / 过期 / 空岗 / 已终结 / 活动交接窗口 ⇒ **在宿主建会话之前**拒绝：
 *     `create` 一次都不许被调用，账本一个字节都不许变；
 *   · 同一 `commandId` 重放 ⇒ 一次创建、一次归属提交、一次任后摘要（不再建、不再换、不再发）；
 *   · 建会话成功但提交失败 ⇒ 先查账；重试**同一条命令**复用已建的会话（不重建）；
 *   · 提交用的是**创建前**读到的那段任职（版本 + 现任），不是建完重读的版本。
 *
 * 夹具全在 `os.tmpdir()`；假 ctx 只提供 `send`（捕获投递），不碰真实宿主。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { buildCommandDefs } from '../lib/adapters/dsh/commands.js'
import { runInitialize } from '../lib/adapters/dsh/bootstrap.js'

let passed = 0
let failed = 0
const failures = []
function ok(cond, message) {
  assert.ok(cond, message)
}
function eq(actual, expected, message) {
  assert.deepEqual(actual, expected, message)
}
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

/* --------------------------------------------------------------- 夹具 */

const TS = '2026-11-16T02:03:04.000Z'
const OWNER = 'session-owner-1'
const OTHER = 'session-other-2'
const BOSS = 'session-boss-9'
const NEW_ID = 'session-new-9'
const tempDirs = []
function tmp(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `b4pre-${tag}-`))
  tempDirs.push(dir)
  return dir
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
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
    createdAt: TS,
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

function makeWorld(tag) {
  const base = tmp(tag)
  const root = path.join(base, 'p')
  write(path.join(root, 'PROJECT.md'), '# p\n\n## 项目共同目标\n\n把旧配置回归跑通。\n\n## 跨岗事项\n\n无。\n')
  const hex = Buffer.from('p:x', 'utf8').toString('hex')
  write(path.join(root, 'progress', `${hex}.md`), 'post-id: p:x\n\n## 短期任务\n\n### 跑三份旧配置\n- 下一步：补跑第三份\n')
  const stateDir = path.join(base, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const book = {
    schemaVersion: 2,
    updatedAt: TS,
    seq: { p: 6, o: 1 },
    posts: {
      'p:sys': { postId: 'p:sys', ...postShape({ name: 'system', layer: 'system', ownerSessionId: BOSS, revision: 2 }) },
      'p:x': { postId: 'p:x', ...postShape({ name: 'x', ownerSessionId: OWNER, revision: 3 }) },
      'p:y': { postId: 'p:y', ...postShape({ name: 'y', ownerSessionId: OTHER, revision: 1 }) },
      'p:z': {
        postId: 'p:z',
        ...postShape({
          name: 'z',
          ownerSessionId: OWNER,
          revision: 4,
          pendingHandoff: { to: 'session-next-8', by: OWNER, startedAt: TS, expiresAt: '2099-01-01T00:00:00.000Z', revision: 3, flowId: null },
        }),
      },
      'p:vacant': { postId: 'p:vacant', ...postShape({ name: 'vacant', revision: 1 }) },
      'p:dead': {
        postId: 'p:dead',
        ...postShape({ name: 'dead', ownerSessionId: OWNER, revision: 2, terminatedAt: TS, terminatedBy: BOSS }),
      },
    },
    projects: {
      'prj-p': { projectId: 'prj-p', name: 'p', createdAt: TS, createdBy: null, aliases: [], root, skeleton: { root: '.', projectFile: 'PROJECT.md' } },
    },
  }
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
  return { base, root, stateDir, systemRoot: path.join(base, 'sys') }
}
const bookOf = (stateDir) => JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
const postOf = (stateDir, id) => bookOf(stateDir).posts[id]
const bytesOf = (stateDir) => fs.readFileSync(path.join(stateDir, 'posts.json'))
const agentOf = (id, cwd) => ({ id, session: { header: { cwd } } })

function makeSend() {
  const calls = []
  return {
    calls,
    definition: {
      name: 'send',
      async execute(args) {
        calls.push(args)
        return { delivered: true, mode: args.mode, target: { id: args.target }, matchedBy: 'session-id' }
      },
    },
  }
}

/** 一个世界 + 可捕获的会话工厂。`createImpl` 决定建会话这一步做什么。 */
function makeRig(w, createImpl) {
  const calls = []
  const create = {
    name: 'create_domain_session',
    async execute(args, exec) {
      calls.push(args)
      if (typeof createImpl === 'function') return createImpl(args, exec, calls.length)
      return { created: true, session: { id: NEW_ID, cwd: args.cwd }, scheduled: { ok: true, mode: 'followup' } }
    },
  }
  const send = makeSend()
  const tools = new Map([['send', send.definition]])
  const agents = { get: (id) => (String(id) === 'session-next-8' ? { id: String(id), session: { header: {} } } : null) }
  const ctx = {
    tools: { get: (name) => tools.get(name) || null },
    get: (name) => {
      if (name === 'tools') return { get: (n) => tools.get(n) || null }
      if (name === 'agents') return agents
      return null
    },
  }
  const prims = buildPostOwnerTools(ctx, { stateDir: w.stateDir })
  const defs = buildCommandDefs(ctx, { config: { stateDir: w.stateDir, systemRoot: w.systemRoot }, primitives: prims, defs: { create }, runInitialize })
  return { create, calls, send, command: defs.find((d) => d.name === 'handoff'), prims }
}

/* --------------------------------------------------------------- 1. 建会话之前的拒绝 */

await kase('P1', '无权的请求在建会话**之前**被拒：create 零调用、账本零变化', async () => {
  const w = makeWorld('p1')
  const rig = makeRig(w)
  const before = bytesOf(w.stateDir)
  // `p:y` 的持有人（也是普通岗）去换 `p:x` 的任：既不是现任，也没有管理权限。
  const out = await rig.command.handler({ agent: agentOf(OTHER, w.root), rawInput: `p:x --to new --cwd ${w.root}` })
  eq(out.kind, 'error', '必须拒绝')
  ok(String(out.text).includes('拒绝交接'), `回执要说清是无权（实际 ${out.text}）`)
  ok(String(out.text).includes('没有建会话'), '回执要明说没有建会话')
  eq(rig.calls.length, 0, '被拒的请求一个会话都不许建')
  eq(bytesOf(w.stateDir), before, '账本一个字节不变')
})

await kase('P2', '过期请求（--expected-revision 不符）在建会话之前被拒', async () => {
  const w = makeWorld('p2')
  const rig = makeRig(w)
  const out = await rig.command.handler({ agent: agentOf(OWNER, w.root), rawInput: `p:x --to new --cwd ${w.root} --expected-revision 1` })
  eq(out.kind, 'error', '必须拒绝')
  ok(String(out.text).includes('请求已过期'), `回执要说清过期（实际 ${out.text}）`)
  eq(rig.calls.length, 0, '过期请求不许建会话')
  eq(postOf(w.stateDir, 'p:x').ownerSessionId, OWNER, '账本没变')
})

await kase('P3', '空岗 / 已终结 / 活动交接窗口 ⇒ 都在建会话之前拒，且回执指对下一步', async () => {
  const w = makeWorld('p3')
  const rig = makeRig(w)
  const vacant = await rig.command.handler({ agent: agentOf(BOSS, w.root), rawInput: `p:vacant --to new --cwd ${w.root}` })
  eq(vacant.kind, 'error', '空岗不能换任')
  ok(String(vacant.text).includes('/claim'), '空岗要指到 /claim')
  const dead = await rig.command.handler({ agent: agentOf(BOSS, w.root), rawInput: `p:dead --to new --cwd ${w.root}` })
  eq(dead.kind, 'error', '已终结的岗不能再换人')
  ok(String(dead.text).includes('已终结'), '回执要说清已终结')
  const windowed = await rig.command.handler({ agent: agentOf(OWNER, w.root), rawInput: `p:z --to new --cwd ${w.root}` })
  eq(windowed.kind, 'error', '有活动交接窗口时不许再开一条新建接任')
  ok(String(windowed.text).includes('进行中的交接'), '回执要说清窗口在')
  eq(rig.calls.length, 0, '三条拒绝都不许建会话')
})

/* --------------------------------------------------------------- 2. 重放：一次创建、一次提交、一次摘要 */

await kase('P4', '同一 commandId 重放：只建一次会话、只换一次人、只发一次摘要', async () => {
  const w = makeWorld('p4')
  const rig = makeRig(w)
  const invocation = { agent: agentOf(OWNER, w.root), commandId: 'cmd-p4', rawInput: `p:x --to new --cwd ${w.root}` }
  const first = await rig.command.handler(invocation)
  eq(first.kind, 'success', `第一次应成功（${first.text}）`)
  eq(postOf(w.stateDir, 'p:x').ownerSessionId, NEW_ID, '归属落到新会话')
  eq(postOf(w.stateDir, 'p:x').revision, 4, '换任恰好 +1')
  const sendsAfterFirst = rig.send.calls.length
  ok(sendsAfterFirst >= 1, '第一次要投一次摘要')

  const second = await rig.command.handler(invocation)
  eq(rig.calls.length, 1, '重放不许再建会话')
  ok(String(second.text).includes('重放'), `第二次必须说清是重放（实际 ${second.text}）`)
  eq(postOf(w.stateDir, 'p:x').revision, 4, '重放不涨版本')
  eq(postOf(w.stateDir, 'p:x').ownerSessionId, NEW_ID, '重放不再换人')
  eq(rig.send.calls.length, sendsAfterFirst, '重放不再发摘要')
})

/* --------------------------------------------------------------- 3. 提交失败：先查账、再复用 */

await kase('P5', '建会话成功但提交失败 ⇒ 先查账说清；重试同一命令复用会话（不重建）', async () => {
  const w = makeWorld('p5')
  // 建会话那几十秒里，别人改了职责（版本 +1，现任没变）⇒ 提交必然撞版本。
  const rig = makeRig(w, () => {
    const book = bookOf(w.stateDir)
    book.posts['p:x'].revision += 1
    book.posts['p:x'].note = '建会话期间别人改了职责'
    fs.writeFileSync(path.join(w.stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
    return { created: true, session: { id: NEW_ID, cwd: w.root }, scheduled: { ok: false, reason: 'followup-unsupported' } }
  })
  const first = await rig.command.handler({ agent: agentOf(OWNER, w.root), commandId: 'cmd-p5', rawInput: `p:x --to new --cwd ${w.root}` })
  eq(first.kind, 'error', '不许按旧版本提交')
  ok(String(first.text).includes('新会话已创建'), '回执要报会话已建')
  ok(String(first.text).includes(NEW_ID), '回执要给会话 id')
  ok(String(first.text).includes('复用'), '回执要提示复用')
  eq(rig.calls.length, 1, '第一次建了一次')
  eq(postOf(w.stateDir, 'p:x').ownerSessionId, OWNER, '提交失败 ⇒ 归属没变')

  const second = await rig.command.handler({ agent: agentOf(OWNER, w.root), commandId: 'cmd-p5', rawInput: `p:x --to new --cwd ${w.root}` })
  eq(second.kind, 'success', `重试应成功（${second.text}）`)
  eq(rig.calls.length, 1, '重试**不许**再建会话（复用已建的那条）')
  ok(String(second.text).includes('复用上次建的会话'), `回执要说清是复用（实际 ${second.text}）`)
  eq(postOf(w.stateDir, 'p:x').ownerSessionId, NEW_ID, '这次归属落到那条会话')
  eq(postOf(w.stateDir, 'p:x').revision, 5, '在最新版本上恰好 +1')
})

await kase('P6', '提交用的是**创建前**读到的版本：建会话期间涨版本 ⇒ 撞 REVISION_CONFLICT 而不是悄悄按新版本提交', async () => {
  const w = makeWorld('p6')
  const rig = makeRig(w, () => {
    const book = bookOf(w.stateDir)
    book.posts['p:x'].revision += 1
    fs.writeFileSync(path.join(w.stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
    return { created: true, session: { id: NEW_ID, cwd: w.root }, scheduled: {} }
  })
  const out = await rig.command.handler({ agent: agentOf(OWNER, w.root), rawInput: `p:x --to new --cwd ${w.root}` })
  eq(out.kind, 'error', '版本变了就不许按旧期望提交')
  ok(String(out.text).includes('REVISION_CONFLICT'), `回执要带真实错误码（实际 ${out.text}）`)
  ok(String(out.text).includes('本次按版本 3'), '回执要点明是按哪一版提交的')
  eq(postOf(w.stateDir, 'p:x').ownerSessionId, OWNER, '账本保持原样')
})

/* --------------------------------------------------------------- 4. 已有会话那条路也先判 */

await kase('P7', '`--to <已有会话>` 同样先判权限：无权的请求不进原语、账本零变化', async () => {
  const w = makeWorld('p7')
  const rig = makeRig(w)
  const before = bytesOf(w.stateDir)
  const out = await rig.command.handler({ agent: agentOf(OTHER, w.root), rawInput: 'p:x --to session-next-8' })
  eq(out.kind, 'error', '必须拒绝')
  ok(String(out.text).includes('拒绝交接'), '回执要说清无权')
  eq(bytesOf(w.stateDir), before, '账本一个字节不变')
})

/* --------------------------------------------------- 5. 宿主抛错：发生在提交前还是提交后 */

await kase('P8', '建会话（含任前排程/唤醒）抛错 ⇒ **提交前**：回执说清、账本零变化、一次投递都不发', async () => {
  const w = makeWorld('p8')
  const rig = makeRig(w, () => {
    throw new Error('host wake exploded')
  })
  const before = bytesOf(w.stateDir)
  const out = await rig.command.handler({ agent: agentOf(OWNER, w.root), commandId: 'cmd-p8', rawInput: `p:x --to new --cwd ${w.root}` })
  eq(out.kind, 'error', '建会话抛错必须当失败回')
  ok(String(out.text).includes('建会话抛错'), `回执要说清是建会话那一步抛的（实际 ${out.text}）`)
  ok(String(out.text).includes('没有提交任何任职变更'), '回执要明说没有提交任职')
  eq(bytesOf(w.stateDir), before, '提交前抛错 ⇒ 账本一个字节不变')
  eq(rig.send.calls.length, 0, '提交前抛错 ⇒ 不发摘要')
  eq(postOf(w.stateDir, 'p:x').ownerSessionId, OWNER, '现任还是原来那个人')
})

await kase('P9', '摘要投递抛错 ⇒ **提交后**：归属已落账 + 回执如实报 send-threw，不假装成功', async () => {
  const w = makeWorld('p9')
  const rig = makeRig(w)
  rig.send.definition.execute = async () => {
    rig.send.calls.push({ threw: true })
    throw new Error('host send exploded')
  }
  const first = await rig.command.handler({ agent: agentOf(OWNER, w.root), commandId: 'cmd-p9', rawInput: `p:x --to new --cwd ${w.root}` })
  eq(first.kind, 'success', `归属已提交 ⇒ 整体按成功回（${first.text}）`)
  ok(String(first.text).includes('② 归属提交'), '回执要报归属提交那一行')
  ok(String(first.text).includes('没送到'), `回执要如实报没送到（实际 ${first.text}）`)
  ok(String(first.text).includes('send-threw'), '原因要写清是投递抛错（send-threw）')
  eq(rig.send.calls.length, 1, '抛错前确实调过一次投递')
  eq(postOf(w.stateDir, 'p:x').ownerSessionId, NEW_ID, '归属已经落账（抛错在提交之后）')
  eq(postOf(w.stateDir, 'p:x').revision, 4, '换任恰好 +1，没有被投递失败回滚')
})

await kase('P10', '投递抛错之后**同号重试**：不重建会话、不再换人、不再投递（副作用各一次）', async () => {
  const w = makeWorld('p10')
  const rig = makeRig(w)
  let throws = 0
  rig.send.definition.execute = async () => {
    throws += 1
    rig.send.calls.push({ threw: true })
    throw new Error('host send exploded')
  }
  const invocation = { agent: agentOf(OWNER, w.root), commandId: 'cmd-p10', rawInput: `p:x --to new --cwd ${w.root}` }
  const first = await rig.command.handler(invocation)
  eq(first.kind, 'success', '第一次归属成功')
  eq(throws, 1, '第一次投递抛了一次')
  const revisionAfterFirst = postOf(w.stateDir, 'p:x').revision

  const second = await rig.command.handler(invocation)
  ok(String(second.text).includes('重放'), `重试必须说清是重放（实际 ${second.text}）`)
  eq(rig.calls.length, 1, '重试不许再建会话')
  eq(throws, 1, '重试不许再投递一次（投递失败也不会被同号重试重发）')
  eq(postOf(w.stateDir, 'p:x').ownerSessionId, NEW_ID, '不再换人')
  eq(postOf(w.stateDir, 'p:x').revision, revisionAfterFirst, '重试不涨版本')
})

for (const dir of tempDirs) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
console.log(`[handoff-preflight] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed) {
  for (const f of failures) console.log(`  - ${f.id} ${f.title}：${f.message}`)
  process.exit(1)
}
