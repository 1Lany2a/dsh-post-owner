/**
 * B1 职责维护 + 任后上下文交付 + 新建会话接任（2026-11-16）。
 *
 * 判据：
 *   · `set_duty` 走同一把事务锁：管理权限、预期版本、活动交接窗口三条前置；现任本人不行；
 *     正文相同 ⇒ `changed:false`、不涨版本；
 *   · 任职提交成功后**自动交付**上下文：本人 `inline`、他人 `queued`（inject + 不唤醒）、
 *     发送失败 `failed` 但归属照旧、重放/无变更 `skipped`；
 *   · `/handoff <岗位> --to new` 先建会话再**一次**提交换任；建会话失败不动账本；
 *     建会话期间岗位换人 ⇒ 不按旧期望提交，并明确"会话已建好可复用"。
 *
 * 夹具全在 `os.tmpdir()`：假 ctx 只提供 `tools.get('send')`（捕获调用），不碰真实宿主。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { buildCommandDefs } from '../lib/adapters/dsh/commands.js'
import { runInitialize } from '../lib/adapters/dsh/bootstrap.js'
import { setDuty } from '../lib/core/primitives.js'
import { deliverPostContext } from '../lib/adapters/dsh/context-delivery.js'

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
const OWNER = 'session-a-1'
const OTHER = 'session-b-2'
const BOSS = 'session-boss-9'
const PMAIN = 'session-pmain-5'
const tempDirs = []
function tmp(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `b1del-${tag}-`))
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

/** 一个带项目根（含 progress 文件）的世界：交付摘要能真的从材料生成。 */
function makeWorld(tag = 'w', { pending = null } = {}) {
  const base = tmp(tag)
  const root = path.join(base, 'p')
  write(path.join(root, 'PROJECT.md'), '# p\n\n## 项目共同目标\n\n把旧配置回归跑通。\n\n## 项目约束\n\n只用本地样例。\n\n## 跨岗事项\n\n无。\n')
  const hex = Buffer.from('p:x', 'utf8').toString('hex')
  write(
    path.join(root, 'progress', `${hex}.md`),
    'post-id: p:x\n\n## 本岗长期目标\n\n维护回归用例。\n\n## 短期任务\n\n### 验证旧配置兼容\n- 完成标准：三份旧配置均可加载\n- 下一步：补跑第三份\n',
  )
  const stateDir = path.join(base, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const book = {
    schemaVersion: 2,
    updatedAt: TS,
    seq: { p: 4, o: 1 },
    posts: {
      'p:sys': { postId: 'p:sys', ...postShape({ name: 'system', layer: 'system', ownerSessionId: BOSS, revision: 2 }) },
      'p:main': { postId: 'p:main', ...postShape({ name: 'project', layer: 'project', ownerSessionId: PMAIN, revision: 2 }) },
      'p:x': {
        postId: 'p:x',
        ...postShape({ name: 'x', ownerSessionId: OWNER, revision: 3, note: '旧职责：只做回归。' }),
      },
      'p:y': { postId: 'p:y', ...postShape({ name: 'y', ownerSessionId: OTHER, revision: 1 }) },
      'p:z': {
        postId: 'p:z',
        ...postShape({
          name: 'z',
          ownerSessionId: OWNER,
          revision: 4,
          ...(pending
            ? { pendingHandoff: { to: 'session-next-8', by: OWNER, startedAt: TS, expiresAt: '2099-01-01T00:00:00.000Z', revision: 3, flowId: null } }
            : {}),
        }),
      },
      'p:vacant': { postId: 'p:vacant', ...postShape({ name: 'vacant', revision: 1 }) },
      'o:main': { postId: 'o:main', ...postShape({ name: 'project', layer: 'project', project: 'o', ownerSessionId: 'session-omain-6', revision: 1 }) },
      'o:x': { postId: 'o:x', ...postShape({ name: 'x', project: 'o', ownerSessionId: OTHER, revision: 1 }) },
    },
    projects: {
      'prj-p': { projectId: 'prj-p', name: 'p', createdAt: TS, createdBy: null, aliases: [], root, skeleton: { root: '.', projectFile: 'PROJECT.md' } },
      'prj-o': { projectId: 'prj-o', name: 'o', createdAt: TS, createdBy: null, aliases: [], root: path.join(base, 'o') },
    },
  }
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
  return { base, root, stateDir, systemRoot: path.join(base, 'sys') }
}
const bookOf = (stateDir) => JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
const postOf = (stateDir, id) => bookOf(stateDir).posts[id]
const bytesOf = (stateDir) => fs.readFileSync(path.join(stateDir, 'posts.json'))

/** 捕获式假 send：记录每次调用，按 `behaviour` 决定回执。 */
function makeSend(behaviour = 'delivered') {
  const calls = []
  return {
    calls,
    definition: {
      name: 'send',
      async execute(args) {
        calls.push(args)
        if (behaviour === 'throw') throw new Error('host dispatch exploded')
        if (behaviour === 'reject') return { delivered: false, reason: 'unreachable-race', target: args.target }
        return { delivered: true, mode: args.mode, target: { id: args.target }, matchedBy: 'session-id' }
      },
    },
  }
}
function fakeCtx(sendDef = null) {
  const tools = new Map()
  if (sendDef) tools.set('send', sendDef)
  const get = (name) => tools.get(name) || null
  return { tools: { get }, get: (name) => (name === 'tools' ? { get } : null) }
}
const agentOf = (id, cwd) => ({ id, session: { header: { cwd } } })

/* --------------------------------------------------------------- 1. 职责维护（set_duty） */

await kase('D1', '体系主改普通岗职责：版本 +1、正文落账本、留操作痕迹', () => {
  const w = makeWorld('d1')
  const out = setDuty(w.stateDir, {
    postId: 'p:x',
    note: '新职责：维护回归用例，并协调数据岗。',
    expectedRevision: 3,
    actorSessionId: BOSS,
    operationId: 'op-d1',
  })
  eq(out.ok, true, `应成功（${out.code || ''} ${out.message || ''}）`)
  const row = postOf(w.stateDir, 'p:x')
  eq(row.note, '新职责：维护回归用例，并协调数据岗。', '职责写进 post.note')
  eq(row.revision, 4, '版本 +1')
  eq(row.dutyUpdatedBy, BOSS, '记下是谁改的')
  ok(row.dutyUpdatedAt, '记下时间')
  ok(!Array.isArray(row.history) || row.history.length === 0, '改职责不许往任职历史里塞条目')
})

await kase('D2', '现任本人改自己的职责 ⇒ 拒绝（B1 D2：负责人只能提建议），账本零变化', () => {
  const w = makeWorld('d2')
  const before = bytesOf(w.stateDir)
  const out = setDuty(w.stateDir, { postId: 'p:x', note: '我给自己加个权限', expectedRevision: 3, actorSessionId: OWNER, operationId: 'op-d2' })
  eq(out.ok, false, '本人不行')
  eq(out.code, 'AUTHORITY_DENIED', '拒绝码')
  ok(String(out.message).includes('负责人只能提修订建议'), '回执要说清边界')
  eq(bytesOf(w.stateDir), before, '拒绝路径零写盘')
})

await kase('D3', '版本过期 / 缺版本 ⇒ 拒绝且账本不变；同一正文再提交 ⇒ changed:false 不涨版本', () => {
  const w = makeWorld('d3')
  const before = bytesOf(w.stateDir)
  const stale = setDuty(w.stateDir, { postId: 'p:x', note: 'x', expectedRevision: 2, actorSessionId: BOSS, operationId: 'op-d3a' })
  eq(stale.ok, false, '旧版本拒绝')
  eq(stale.code, 'REVISION_CONFLICT', '冲突码')
  const missing = setDuty(w.stateDir, { postId: 'p:x', note: 'x', actorSessionId: BOSS, operationId: 'op-d3b' })
  eq(missing.ok, false, '缺版本拒绝')
  eq(missing.detail.reason, 'missing-expected-revision', '说清缺的是哪一项')
  eq(bytesOf(w.stateDir), before, '两次拒绝之后账本一个字节不变')
  const same = setDuty(w.stateDir, { postId: 'p:x', note: '旧职责：只做回归。', expectedRevision: 3, actorSessionId: BOSS, operationId: 'op-d3c' })
  eq(same.ok, true, '正文相同是成功回执（不是错误）')
  eq(same.detail.changed, false, 'changed:false')
  eq(postOf(w.stateDir, 'p:x').revision, 3, '不涨版本')
})

await kase('D4', '有活动交接窗口时改职责 ⇒ 拒绝（HANDOFF_PENDING），窗口与版本都不动', () => {
  const w = makeWorld('d4', { pending: true })
  const before = bytesOf(w.stateDir)
  const out = setDuty(w.stateDir, { postId: 'p:z', note: '窗口期间改职责', expectedRevision: 4, actorSessionId: BOSS, operationId: 'op-d4' })
  eq(out.ok, false, '窗口内拒绝')
  eq(out.code, 'HANDOFF_PENDING', '交接窗口码')
  eq(out.detail.reason, 'handoff-window-active', '原因写清')
  eq(bytesOf(w.stateDir), before, '零写盘（窗口与版本都没动）')
})

await kase('D5', '主会话可以更新本岗职责，其他体系主岗仍需本机维护', () => {
  const w = makeWorld('d5')
  const byPmain = setDuty(w.stateDir, { postId: 'p:y', note: '本项目项目主改的', expectedRevision: 1, actorSessionId: PMAIN, operationId: 'op-d5a' })
  eq(byPmain.ok, true, `项目主改本项目普通岗应成功（${byPmain.code}）`)
  const cross = setDuty(w.stateDir, { postId: 'o:x', note: '越界', expectedRevision: 1, actorSessionId: PMAIN, operationId: 'op-d5b' })
  eq(cross.ok, false, '别的项目不许改')
  const ownProjectPost = setDuty(w.stateDir, { postId: 'p:main', note: '协调项目执行与验收', expectedRevision: 2, actorSessionId: PMAIN, operationId: 'op-d5c' })
  eq(ownProjectPost.ok, true, '项目主可维护本岗职责')
  const before = bytesOf(w.stateDir)
  const byProject = setDuty(w.stateDir, { postId: 'p:sys', note: '项目主尝试修改体系主职责', expectedRevision: 2, actorSessionId: PMAIN, operationId: 'op-d5d' })
  eq(byProject.code, 'AUTHORITY_DENIED', '同项目项目主也不能修改体系主的职责')
  eq(bytesOf(w.stateDir), before, '越层拒绝零写盘')
  const input = { postId: 'p:sys', note: '协调跨项目交付与验收', expectedRevision: 2, actorSessionId: BOSS, operationId: 'op-d5e' }
  const systemPost = setDuty(w.stateDir, input)
  eq(systemPost.ok, true, '体系主可维护本岗职责')
  eq(systemPost.revision, 3, '职责更新递增岗位版本')
  const after = bytesOf(w.stateDir)
  const replay = setDuty(w.stateDir, input)
  eq(replay.ok, true, '同一操作号重试返回成功')
  eq(bytesOf(w.stateDir), after, '重试零写盘')
  const byHuman = setDuty(w.stateDir, { postId: 'p:sys', note: '本机维护改的体系主岗职责', expectedRevision: 3, actorSessionId: 'human:local', operationId: 'op-d5f' })
  eq(byHuman.ok, true, '本机维护可以更新')
})

/* --------------------------------------------------------------- 2. 上下文交付 */

await kase('E1', '自认领 ⇒ 上下文随回执 inline（不额外发消息）', async () => {
  const w = makeWorld('e1')
  const send = makeSend()
  const tools = buildPostOwnerTools(fakeCtx(send.definition), { stateDir: w.stateDir })
  const out = await tools.claim.execute({ postId: 'p:vacant' }, { agent: agentOf('session-c-3', w.root) })
  eq(out.ok, true, `认领应成功（${out.code} ${out.message}）`)
  eq(out.contextDelivery.status, 'inline', '本人认领 ⇒ 摘要随回执')
  ok(String(out.contextDelivery.summary).includes('p:vacant'), '摘要里有岗位')
  eq(send.calls.length, 0, 'inline 不额外发消息（不多花一次唤醒）')
})

await kase('E2', '代认领 ⇒ 摘要以 inject + 不唤醒投给继任者（queued）', async () => {
  const w = makeWorld('e2')
  const send = makeSend()
  const tools = buildPostOwnerTools(fakeCtx(send.definition), { stateDir: w.stateDir })
  const out = await tools.claim.execute({ postId: 'p:vacant', targetSessionId: 'session-new-7' }, { agent: agentOf(BOSS, w.root) })
  eq(out.ok, true, `代认领应成功（${out.code} ${out.message}）`)
  eq(out.contextDelivery.status, 'queued', '宿主收下 ⇒ queued')
  eq(out.contextDelivery.target, 'session-new-7', '投给继任者')
  eq(send.calls.length, 1, '只投一次')
  eq(send.calls[0].mode, 'inject', '被动补充用 inject')
  eq(send.calls[0].autoWake, false, '不唤醒（仅指定 inject 不足以保证不唤醒）')
  ok(String(send.calls[0].message).includes('不是授权凭据'), '投递文案要说明它不是授权凭据')
})

await kase('E3', '投递失败 / 抛错 ⇒ failed，但归属照旧提交（ok:true、账本已变）', async () => {
  for (const behaviour of ['reject', 'throw']) {
    const w = makeWorld(`e3${behaviour}`)
    const send = makeSend(behaviour)
    const tools = buildPostOwnerTools(fakeCtx(send.definition), { stateDir: w.stateDir })
    const out = await tools.claim.execute({ postId: 'p:vacant', targetSessionId: 'session-new-7' }, { agent: agentOf(BOSS, w.root) })
    eq(out.ok, true, `${behaviour}：归属仍然成功`)
    eq(out.contextDelivery.status, 'failed', `${behaviour}：交付失败如实报`)
    ok(['unreachable-race', 'send-threw'].includes(out.contextDelivery.reason), `${behaviour}：原因可辨认（${out.contextDelivery.reason}）`)
    eq(postOf(w.stateDir, 'p:vacant').ownerSessionId, 'session-new-7', `${behaviour}：账本归属不受交付失败影响`)
  }
})

await kase('E4', '重放同一次认领 ⇒ 不再投递（skipped:replayed），send 总共只调一次', async () => {
  const w = makeWorld('e4')
  const send = makeSend()
  const tools = buildPostOwnerTools(fakeCtx(send.definition), { stateDir: w.stateDir })
  const args = { postId: 'p:vacant', targetSessionId: 'session-new-7', operationId: 'op-e4' }
  const first = await tools.claim.execute(args, { agent: agentOf(BOSS, w.root) })
  eq(first.ok, true, '第一次成功')
  const second = await tools.claim.execute(args, { agent: agentOf(BOSS, w.root) })
  eq(second.replayed, true, '第二次是重放')
  eq(second.contextDelivery.status, 'skipped', '重放不再交付')
  eq(second.contextDelivery.reason, 'replayed', '原因')
  eq(send.calls.length, 1, '整轮只投了一次（重放不重复发摘要）')
})

await kase('E5', '交付的跳过分支：任职又变了 / 空岗 / 没有变更 —— 三者都不发', async () => {
  const w = makeWorld('e5')
  const send = makeSend()
  const cfg = { stateDir: w.stateDir }
  const changed = await deliverPostContext({ ctx: fakeCtx(send.definition), config: cfg, exec: { agent: agentOf(BOSS, w.root) }, actorSessionId: BOSS, postId: 'p:x', operationId: 'op-e5a', expectOwner: OTHER })
  eq(changed.status, 'skipped', '提交后任职已变 ⇒ 跳过')
  eq(changed.reason, 'tenure-changed', '原因')
  const vacant = await deliverPostContext({ ctx: fakeCtx(send.definition), config: cfg, exec: { agent: agentOf(BOSS, w.root) }, actorSessionId: BOSS, postId: 'p:vacant', operationId: 'op-e5b', expectOwner: '' })
  eq(vacant.reason, 'post-vacant', '空岗 ⇒ 跳过')
  const noChange = await deliverPostContext({ ctx: fakeCtx(send.definition), config: cfg, exec: { agent: agentOf(BOSS, w.root) }, actorSessionId: BOSS, postId: 'p:x', operationId: 'op-e5c', changed: false })
  eq(noChange.reason, 'no-change', '没有变更 ⇒ 跳过')
  eq(send.calls.length, 0, '三次跳过都不发消息')
})

await kase('E6', '换任 ⇒ 摘要从原材料即时生成投给继任（含进展与下一步）', async () => {
  const w = makeWorld('e6')
  const send = makeSend()
  const tools = buildPostOwnerTools(fakeCtx(send.definition), { stateDir: w.stateDir })
  const out = await tools.handoff.execute({ postId: 'p:x', toSessionId: 'session-next-8' }, { agent: agentOf(OWNER, w.root) })
  eq(out.ok, true, `换任应成功（${out.code} ${out.message}）`)
  eq(out.contextDelivery.status, 'queued', '摘要入队')
  eq(postOf(w.stateDir, 'p:x').ownerSessionId, 'session-next-8', '账本现任已换')
  const message = String(send.calls[0].message)
  ok(message.includes('补跑第三份'), '摘要带上了短期任务里的下一步（从文件即时生成）')
  ok(message.includes('旧职责：只做回归。'), '摘要带上了账本里的职责')
})

/* --------------------------------------------------------------- 3. /handoff --to new */

function makeCommands(w, { create } = {}) {
  const send = makeSend()
  const tools = buildPostOwnerTools(fakeCtx(send.definition), { stateDir: w.stateDir })
  const defs = buildCommandDefs({}, {
    config: { stateDir: w.stateDir, systemRoot: w.systemRoot },
    primitives: tools,
    defs: create ? { create } : {},
    runInitialize,
  })
  return { defs, tools, send, command: defs.find((d) => d.name === 'handoff') }
}
const NEW_ID = 'session-new-9'

await kase('F1', '`--to new`：先建会话、再一次提交换任、分开回报（创建 / 归属 / 投递）', async () => {
  const w = makeWorld('f1')
  const calls = []
  const create = {
    name: 'create_domain_session',
    async execute(args) {
      calls.push(args)
      return { created: true, session: { id: NEW_ID, cwd: args.cwd }, scheduled: { ok: true, mode: 'followup' } }
    },
  }
  const { command } = makeCommands(w, { create })
  const out = await command.handler({ agent: agentOf(OWNER, w.root), rawInput: `p:x --to new --cwd ${w.root} --title 接任者` })
  eq(out.kind, 'success', `应成功（${out.text}）`)
  eq(calls.length, 1, '只建一次会话')
  eq(calls[0].cwd, w.root, 'cwd 透传')
  eq(calls[0].domain, 'p:x', '建会话目标是这个岗位')
  eq(calls[0].title, '接任者', '标题透传')
  const row = postOf(w.stateDir, 'p:x')
  eq(row.ownerSessionId, NEW_ID, '归属只提交一次，落到新会话')
  eq(row.revision, 4, '换任一次恰好 +1')
  ok(String(out.text).includes('① 新会话已创建'), '回执分开报"创建"')
  ok(String(out.text).includes('② 归属提交'), '回执分开报"归属提交"')
  ok(String(out.text).includes('岗位上下文'), '回执分开报"摘要投递"')
})

await kase('F2', '建会话失败 ⇒ 不提交任何归属变更（账本字节不变）', async () => {
  const w = makeWorld('f2')
  const before = bytesOf(w.stateDir)
  const create = { name: 'create_domain_session', async execute() { return { created: false, reason: 'workspace-not-writable' } } }
  const { command } = makeCommands(w, { create })
  const out = await command.handler({ agent: agentOf(OWNER, w.root), rawInput: `p:x --to new --cwd ${w.root}` })
  eq(out.kind, 'error', '应失败')
  ok(String(out.text).includes('workspace-not-writable'), '回执带真实原因')
  eq(bytesOf(w.stateDir), before, '账本一个字节不变')
})

await kase('F3', '建会话期间岗位换人 ⇒ 不按旧期望提交，并说明"会话已建好可复用"', async () => {
  const w = makeWorld('f3')
  const create = {
    name: 'create_domain_session',
    async execute() {
      // 模拟"建会话这几十秒里别人换走了这个岗"
      const book = bookOf(w.stateDir)
      book.posts['p:x'].ownerSessionId = OTHER
      book.posts['p:x'].revision += 1
      fs.writeFileSync(path.join(w.stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
      return { created: true, session: { id: NEW_ID, cwd: w.root }, scheduled: { ok: false, reason: 'followup-unsupported' } }
    },
  }
  const { command } = makeCommands(w, { create })
  const out = await command.handler({ agent: agentOf(OWNER, w.root), rawInput: `p:x --to new --cwd ${w.root}` })
  eq(out.kind, 'error', '不许按过期的期望提交')
  ok(String(out.text).includes('现任已经变了'), `回执要说清换人（实际 ${out.text}）`)
  ok(String(out.text).includes('复用'), '回执要提示复用已建好的会话')
  eq(postOf(w.stateDir, 'p:x').ownerSessionId, OTHER, '账本保持"别人换走"的事实，没有被覆盖')
})

/* --------------------------------------------------------------- 收尾 */

for (const dir of tempDirs) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
console.log(`[delivery-duty] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed) {
  for (const f of failures) console.log(`  - ${f.id} ${f.title}：${f.message}`)
  process.exit(1)
}
