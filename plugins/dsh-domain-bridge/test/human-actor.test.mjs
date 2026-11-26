/**
 * 「人」这条通道**已关闭**（2026-11-15，1.0 首批用户裁定）—— 本文件从"人点得动"翻成"通道已关闭"。
 *
 * 旧语义（2026-11-12）：界面用 `actorKind:'human'` + `sessionId:''` 自称"用户本人"，
 * 插件把它映射成保留操作者 `human:gui`，按 system 全通，于是空体系里四个按钮点得动。
 * 用户裁定后这条通道**整条删掉**：
 *   · `/run` 不再接受 `actorKind:'human'`（请求体里的身份＝自报，不是身份）；
 *   · 界面直办写入口一律关闭（`MENU_WRITE_COMMANDS`）——写只从会话命令、模型工具、本机 CLI 走；
 *   · 保留操作者 id 从 `human:gui` 收窄为 `human:local`，**只有本机 CLI**（bin/post-owner.mjs）能产生；
 *     `authorityOf()` 只对它一个人给豁免。
 *
 * 判据纪律（沿用旧文件）：**只看账本与文件字节，不看回执里的词**。
 *   成功 ⇒ posts.json 真的变了；拒绝 ⇒ **一个字节都不变**（尤其：绝不许出现 ownerSessionId=human:*）。
 *
 * 五条钉子（与施工卡一一对应）：
 *   ① `authorityOf(book,'human:gui')` 必须回 null（旧 id 不再特殊）；
 *   ② `runMenuChoice` 对写命令一律 `ok:false` 且文案含「已关闭」，且 handler 一次都没跑；
 *   ③ 裸 `register`（无参数）映射到只读 `/status`；
 *   ④ 带参数的 `register` 仍拒绝（不能借"映射到 status"把写动作洗白）；
 *   ⑤ `human:local` 只能通过原语 + `localMaintenance` 恢复体系主岗（可直接调 core 原语验证）。
 *
 * 用假件：假 ctx（`agents.get` 恒 null ＝ 空体系）、临时 `DSH_DOMAIN_BRIDGE_HOME`。
 * **绝不碰真实 `~/.dsh/dsh-domain-bridge`**（仓硬纪律）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCommandDefs } from '../lib/adapters/dsh/commands.js'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { runMenuChoice, registerMenuRoutes } from '../lib/adapters/dsh/menu.js'
import { LOCAL_ACTOR_ID, authorityOf, isLocalActor, readBook } from '../lib/core/posts.js'
import { claimPost } from '../lib/core/primitives.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-human-actor-'))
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

/* ------------------------------------------------------------------ 夹具 */

let seq = 0
function caseDir() {
  const dir = path.join(ROOT, `c${++seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return { stateDir: dir, config: { stateDir: dir } }
}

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

/** 写一本账（`extra` 直接把 `projects` 之类整段塞进去）。 */
function seed(stateDir, posts, extra = {}) {
  fs.writeFileSync(
    path.join(stateDir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 20 }, posts, ...extra }, null, 2),
    'utf8',
  )
}

const bookOf = (stateDir) => readBook(stateDir).book
const postsOf = (stateDir) => Object.values(bookOf(stateDir).posts || {})
const postById = (stateDir, postId) => (bookOf(stateDir).posts || {})[postId] || null
const postByName = (stateDir, name) => postsOf(stateDir).find((row) => row.name === name && !row.terminatedAt) || null
const postsBytes = (stateDir) => fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
const ledgerExists = (stateDir) => fs.existsSync(path.join(stateDir, 'ledger'))
const textOf = (out) => String((out && out.text) || '')

/** 假 ctx：`agents.get` 恒 null ＝ **空体系**（一条活 Agent 都没有）。 */
function fakeCtx() {
  const agents = { get: () => null, roots: () => [], list: () => [] }
  return { get: (name) => (name === 'agents' ? agents : undefined), agents }
}

function primsFor(config) {
  return buildPostOwnerTools(fakeCtx(), config)
}

/** 与真实接线同形：`buildCommandDefs` 拿 `primitives`，`runMenuChoice` 拿 `commandDefs`+`config`。 */
function depsFor({ ctx, config, prims, defs = {} }) {
  const commandDefs = buildCommandDefs(ctx, { config, defs, primitives: prims, prims })
  return { config, defs, prims, commandDefs }
}

/** 一条「测试替身」命令定义：用来证明"handler 一次都没跑"。 */
function spyDefs(counter) {
  return ['status', 'post', 'claim', 'handoff', 'exit', 'terminate', 'release', 'retire', 'spawn', 'newpost', 'unpost', 'register', 'deretire', 'initialize'].map((name) => ({
    name,
    async handler() {
      counter.ran += 1
      return { kind: 'success', text: 'should-not-run' }
    },
  }))
}

/* ------------------------------------------------------------------ ① 旧 id 不再特殊 */

await kase('H1', "authorityOf(book,'human:gui') 必须回 null；本机维护 id 是唯一的 human 豁免", async () => {
  const { stateDir } = caseDir()
  seed(stateDir, {
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-holder' }) },
    'p:sys': { postId: 'p:sys', ...postShape({ name: 'system', layer: 'system', ownerSessionId: 'session-sys' }) },
  })
  const book = bookOf(stateDir)
  assert.equal(authorityOf(book, 'human:gui'), null, '旧 id human:gui 不许再推出任何权限（它现在就是一个不存在的会话）')
  assert.equal(isLocalActor('human:gui'), false, 'human:gui 不再是"本机操作者"')
  const local = authorityOf(book, LOCAL_ACTOR_ID)
  assert.ok(local && local.human === true, '本机维护 id 才带 human 豁免')
  assert.equal(local.layer, 'system', '豁免按 system 全通，再交给 canManage 按动作收紧')
  assert.equal(isLocalActor(LOCAL_ACTOR_ID), true, 'LOCAL_ACTOR_ID 被 isLocalActor 认出')
})

/* ------------------------------------------------------------------ ② 写命令一律「已关闭」 */

await kase('H2', 'runMenuChoice 对写命令一律 ok:false + 文案含「已关闭」，且 handler 零次执行、账本零字节变化', async () => {
  const { stateDir, config } = caseDir()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) } })
  const before = postsBytes(stateDir)
  const counter = { ran: 0 }
  const ctx = fakeCtx()
  const prims = primsFor(config)
  const deps = depsFor({ ctx, config, prims })
  // 用替身定义顶掉真实命令：本用例只问"入口有没有被执行"，不问命令内部干什么。
  deps.commandDefs = spyDefs(counter)

  for (const command of ['post', 'claim', 'handoff', 'exit', 'terminate', 'release', 'retire', 'spawn', 'newpost', 'unpost', 'deretire', 'initialize']) {
    const out = await runMenuChoice(ctx, deps, { command, sessionId: 'session-any', input: 'p:asr' })
    assert.equal(out && out.ok, false, `/${command} 的界面直办必须关闭`)
    assert.match(textOf(out), /已关闭/, `/${command} 的回执必须明写「已关闭」：${textOf(out).slice(0, 200)}`)
  }
  assert.equal(counter.ran, 0, `已关闭的写命令必须一次都没跑（实际跑了 ${counter.ran} 次）`)
  assert.equal(postsBytes(stateDir), before, '拒绝路径账本必须一个字节都不变')
  assert.equal(ledgerExists(stateDir), false, '拒绝路径不许落下命令事件（没执行就没有留痕）')
})

/* ------------------------------------------------------------------ ③ 裸 register → 只读 status */

await kase('H3', '裸 register（无参数）映射到只读 /status：ok:true、零写盘、不需活 Agent', async () => {
  const { stateDir, config } = caseDir()
  seed(stateDir, {})
  const before = postsBytes(stateDir)
  const ctx = fakeCtx() // 空体系：没有活 Agent
  const prims = primsFor(config)
  const out = await runMenuChoice(ctx, depsFor({ ctx, config, prims }), { command: 'register', sessionId: 'session-viewer', input: '' })
  assert.equal(out.ok, true, `裸 register 必须映射到只读 status 并成功（实际：${textOf(out).slice(0, 240)}）`)
  assert.ok(!/已关闭/.test(textOf(out)), '裸 register 是只读查看，不该回「已关闭」')
  assert.match(textOf(out), /无岗|任职/, `回执必须是一条真正的任职查询（实际：${textOf(out).slice(0, 240)}）`)
  assert.equal(postsBytes(stateDir), before, '只读映射不许写账本')
  assert.equal(ledgerExists(stateDir), false, '只读映射不许落事件')
})

/* ------------------------------------------------------------------ ④ 带参数 register 仍拒绝 */

await kase('H4', '带参数的 register 仍是写动作 ⇒ ok:false +「已关闭」，账本零变化', async () => {
  const { stateDir, config } = caseDir()
  seed(stateDir, {
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) },
    'p:sys': { postId: 'p:sys', ...postShape({ name: 'system', layer: 'system', ownerSessionId: null }) },
  })
  const before = postsBytes(stateDir)
  const counter = { ran: 0 }
  const ctx = fakeCtx()
  const prims = primsFor(config)
  const deps = depsFor({ ctx, config, prims })
  deps.commandDefs = spyDefs(counter)
  for (const input of ['domain asr', 'domain p:asr target=session-x', 'system', 'project p', '--confirm']) {
    const out = await runMenuChoice(ctx, deps, { command: 'register', sessionId: 'session-any', input })
    assert.equal(out.ok, false, `register ${input} 必须被拒`)
    assert.match(textOf(out), /已关闭/, `register ${input} 必须回「已关闭」：${textOf(out).slice(0, 200)}`)
  }
  assert.equal(counter.ran, 0, 'handler 一次都没跑')
  assert.equal(postsBytes(stateDir), before, '拒绝路径账本零变化')
  assert.ok(!postsOf(stateDir).some((row) => /^human:/.test(String(row.ownerSessionId || ''))), '账本里绝不许出现 ownerSessionId=human:*')
})

/* ------------------------------------------------------------------ ⑤ human:local 只能靠原语 + localMaintenance 恢复体系主岗 */

await kase('H5', 'human:local：不能当认领目标；既有空缺体系主岗只有 localMaintenance 一条恢复路径', async () => {
  const { stateDir } = caseDir()
  seed(stateDir, {
    'p:sys': {
      postId: 'p:sys',
      ...postShape({
        name: 'system',
        layer: 'system',
        project: 'p',
        ownerSessionId: null,
        revision: 4,
        createdBy: 'session-founder',
        history: [{ sessionId: 'session-old', from: null, to: 'session-old', reason: 'claim', operationId: 'op-old', at: '2026-11-02T00:00:00.000Z' }],
      }),
    },
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) },
  })

  // 人不能把岗位认到自己名下（不指定 target 就会写出没人能退役的僵尸岗）
  {
    const before = postsBytes(stateDir)
    const r = claimPost(stateDir, { postId: 'p:asr', actorSessionId: LOCAL_ACTOR_ID, operationId: 'op-h5-notarget' })
    assert.equal(r.ok, false, 'human:local 不许把岗位认给自己')
    assert.equal(r.detail.reason, 'human-needs-target', '理由 human-needs-target')
    assert.equal(postsBytes(stateDir), before, '拒绝路径账本零变化')
  }

  // 体系主岗：缺 localMaintenance 标记 ⇒ 拒绝（这是"通道已关"的等价判据：普通调用者连标记都没有）
  {
    const before = postsBytes(stateDir)
    const r = claimPost(stateDir, {
      postId: 'p:sys',
      targetSessionId: 'session-next-sys',
      actorSessionId: LOCAL_ACTOR_ID,
      expectedRevision: 4,
      operationId: 'op-h5-noflag',
    })
    assert.equal(r.ok, false, '缺 localMaintenance ⇒ 拒绝')
    assert.equal(r.code, 'AUTHORITY_DENIED', '拒绝码 AUTHORITY_DENIED')
    assert.equal(r.detail.reason, 'local-recover-flag-required', '理由 local-recover-flag-required')
    assert.equal(postsBytes(stateDir), before, '拒绝路径账本零变化')
  }

  // 唯一合法路径：human:local + target + localMaintenance + 预期版本
  const recovered = claimPost(stateDir, {
    postId: 'p:sys',
    targetSessionId: 'session-restored',
    actorSessionId: LOCAL_ACTOR_ID,
    localMaintenance: true,
    expectedRevision: 4,
    operationId: 'op-h5-recover',
  })
  assert.equal(recovered.ok, true, `本机维护恢复应成功（实际：${recovered.message}）`)
  const row = postById(stateDir, 'p:sys')
  assert.equal(row.ownerSessionId, 'session-restored', 'owner 是目标会话（不是 human:local）')
  assert.equal(row.by, LOCAL_ACTOR_ID, 'by 记发起者（本机维护）')
  assert.equal(row.revision, 5, 'revision 恰好 +1')
})

/* ------------------------------------------------------------------ ⑥ HTTP 入口：actorKind:'human' 不再是身份 */

await kase("H6", "真跑 /run：actorKind:'human' 不再产生身份 —— 写命令回「已关闭」、只读命令照跑、账本零写盘", async () => {
  const { stateDir, config } = caseDir()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) } })
  const before = postsBytes(stateDir)
  const ctx = fakeCtx()
  const prims = primsFor(config)
  const deps = depsFor({ ctx, config, prims })

  const routes = new Map()
  const fakeServer = { register: (route) => (routes.set(route.path, route.handler), () => routes.delete(route.path)) }
  const routeCtx = {
    get(name) {
      if (name === 'webServer') return fakeServer
      if (name === 'agents') return { get: () => null, roots: () => [] }
      return undefined
    },
  }
  registerMenuRoutes(routeCtx, deps)

  const makeReq = (payload) => {
    const handlers = {}
    const req = {
      method: 'POST',
      headers: { host: '127.0.0.1:2131', origin: 'http://127.0.0.1:2131', 'content-type': 'application/json' },
      url: '/api/dsh-domain-bridge/run',
      on(event, fn) {
        handlers[event] = fn
        return req
      },
    }
    setTimeout(() => {
      handlers.data?.(Buffer.from(JSON.stringify(payload), 'utf8'))
      handlers.end?.()
    }, 0)
    return req
  }
  const makeRes = () => {
    const res = { status: null, body: '' }
    res.writeHead = (status) => {
      res.status = status
    }
    res.end = (body) => {
      res.body = String(body ?? '')
    }
    return res
  }
  const post = async (payload) => {
    const res = makeRes()
    await routes.get('/api/dsh-domain-bridge/run')(makeReq(payload), res)
    return { status: res.status, body: JSON.parse(res.body || '{}') }
  }

  // ① 旧通道：`actorKind:'human'` + 空 sessionId + 写命令 ⇒ 拒绝（不再"点一下就开岗"）
  const closed = await post({ command: 'post', actorKind: 'human', sessionId: '', input: 'p:route' })
  assert.equal(closed.status, 200, `HTTP 仍是 200（拒绝是业务回执，不是协议错）`)
  assert.equal(closed.body.ok, false, '写命令必须被拒')
  assert.match(String(closed.body.text || ''), /已关闭/, `必须回「已关闭」：${String(closed.body.text || '').slice(0, 200)}`)
  assert.equal(postByName(stateDir, 'route'), null, '账本里不许出现 route 这个岗')
  assert.equal(postsBytes(stateDir), before, '拒绝路径账本一个字节都不变')

  // ② 只读命令照跑：映射到 status 时必须给出真正的任职回答（空体系 ⇒ 无岗）
  const read = await post({ command: 'register', actorKind: 'human', sessionId: 'session-viewer', input: '' })
  assert.equal(read.status, 200, '只读请求 200')
  assert.equal(read.body.ok, true, `只读请求应成功（实际：${String(read.body.text || '').slice(0, 200)}）`)
  assert.match(String(read.body.text || ''), /无岗|任职/, '必须是真正的任职查询回执')
  assert.equal(postsBytes(stateDir), before, '只读请求也不许写账本')
})

/* ------------------------------------------------------------------ 收尾 */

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
console.log(`[human-actor] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
