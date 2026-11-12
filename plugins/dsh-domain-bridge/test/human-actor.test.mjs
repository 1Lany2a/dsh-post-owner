/**
 * 2026-11-12「对体系」＝人直接操作：**人不借任何会话的身份**执行开岗 / 终结空岗 / 建会话认领 / 认领。
 *
 * 用户原话：「对体系」的操作不是由当前会话所调用命令并执行的，而是相当于用户直接操作，是体系的前端。
 * 改之前的真实症状：这四个动作拿卡片的 `callerSid` 当代操作人，
 * 于是**空体系（一条在岗会话都没有）界面上四个按钮全部点不动** —— 拿不到会话 id 就早退。
 *
 * 判据纪律（沿用 1.0 那套）：**只看账本与事件流，不看回执里的词**。
 *   · 成功 ⇒ `posts.json` 里真的多了/改了那一条（ownerSessionId / terminatedAt）；
 *   · 拒绝 ⇒ **账本一个字节都不变**（尤其：绝不许出现 ownerSessionId='human:gui' 的僵尸岗）；
 *   · 留痕 ⇒ 事件流里能看出这是人干的（`sessionId='human:gui'` + `detail.actorKind='human'`）。
 *
 * 用假件：假 ctx（`agents.get` 恒 null，就是"空体系"）、临时 `DSH_DOMAIN_BRIDGE_HOME`。
 * **绝不碰真实 `~/.dsh/dsh-domain-bridge`**（仓硬纪律）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCommandDefs } from '../lib/adapters/dsh/commands.js'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { runMenuChoice, registerMenuRoutes } from '../lib/adapters/dsh/menu.js'
import { HUMAN_ACTOR_ID, readBook } from '../lib/core/posts.js'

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
const textOf = (out) => String((out && out.text) || '')

/** 事件流：原语事务事件与命令留痕**落在同一批文件**（`<stateDir>/ledger/YYYY-MM-DD.jsonl`）。 */
function ledgerEvents(stateDir) {
  const dir = path.join(stateDir, 'ledger')
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const name of fs.readdirSync(dir)) {
    if (!name.endsWith('.jsonl')) continue
    for (const line of fs.readFileSync(path.join(dir, name), 'utf8').split('\n')) {
      const clean = line.trim()
      if (!clean) continue
      try {
        out.push(JSON.parse(clean))
      } catch {
        /* 坏行跳过（读侧口径：一行坏了不该整天为空） */
      }
    }
  }
  return out
}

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

/** 假的 `create_domain_session`：记下每次入参，回一个确定的新会话 id。 */
function fakeCreate(options = {}) {
  const calls = []
  const id = options.sessionId || 'session-human-made'
  return {
    calls,
    create: {
      async execute(args) {
        calls.push(args)
        if (options.throws) throw new Error(options.throws)
        return { created: true, session: { id } }
      },
    },
  }
}

/** 一条「人在界面上点了按钮」的调用（`/run` 传的就是这三个字段）。 */
const humanCall = (over = {}) => ({ sessionId: '', actorKind: 'human', ...over })

/* ------------------------------------------------------------------ ① 空体系也点得动 */

await kase('H1', '空体系（零活会话）：人可以开空岗 ⇒ ok:true，账本多一条空岗', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  const prims = primsFor(config)
  const out = await runMenuChoice(ctx, depsFor({ ctx, config, prims }), humanCall({ command: 'post', input: 'p:docs' }))
  assert.equal(out.ok, true, `空体系必须点得动（回执：${textOf(out).slice(0, 240)}）`)
  const row = postByName(stateDir, 'docs')
  assert.ok(row, '账本里必须多一条叫 docs 的岗位')
  assert.equal(row.ownerSessionId, null, '开的是**空岗**：没有负责人')
  assert.equal(row.layer, 'domain', '人开的是普通岗位（domain 层）')
  assert.equal(row.createdBy, HUMAN_ACTOR_ID, `createdBy 必须记下人（实际 ${row.createdBy}）`)
})

await kase('H2', '回归钉子：同一条命令**不带** actorKind ⇒ 仍旧「没有活 Agent」被拒（老路径逐字不变）', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  const prims = primsFor(config)
  const out = await runMenuChoice(ctx, depsFor({ ctx, config, prims }), { command: 'post', sessionId: 'session-gone', input: 'p:docs' })
  assert.equal(out.ok, false, '离线会话的老路径必须仍然拒')
  assert.match(textOf(out), /没有活 Agent/, `老文案必须还在：${textOf(out).slice(0, 200)}`)
  assert.ok(!fs.existsSync(path.join(stateDir, 'posts.json')), '被拒时不许写账本')
})

await kase('H3', '人可以终结空岗 ⇒ ok:true，账本写 terminatedAt 且 terminatedBy=human:gui', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) } })
  const prims = primsFor(config)
  const out = await runMenuChoice(ctx, depsFor({ ctx, config, prims }), humanCall({ command: 'unpost', input: 'p:asr' }))
  assert.equal(out.ok, true, `人应该能终结空岗（回执：${textOf(out).slice(0, 240)}）`)
  const row = postById(stateDir, 'p:asr')
  assert.ok(row && row.terminatedAt, '账本必须写上 terminatedAt')
  assert.equal(row.terminatedBy, HUMAN_ACTOR_ID, `terminatedBy 必须是人（实际 ${row.terminatedBy}）`)
})

/* ------------------------------------------------------------------ ② 边界一：人不能开 system 岗 */

await kase('H4', '人不能开 layer:system 的岗 ⇒ 拒绝，reason=human-cannot-post-system，账本零写入', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  const prims = primsFor(config)
  // **空账本**也要拒：人不能靠点一下按钮完成自举（自举只此一次、不可撤销）。
  const out = await runMenuChoice(ctx, depsFor({ ctx, config, prims }), humanCall({ command: 'post', input: 'p:system', input_note: '空账本' }))
  assert.equal(out.ok, false, '人开体系主岗必须被拒')
  assert.match(textOf(out), /human-cannot-post-system/, `回执必须点名 reason（实际：${textOf(out).slice(0, 260)}）`)
  assert.ok(!fs.existsSync(path.join(stateDir, 'posts.json')), '拒绝路径不许建账本（零写盘）')
})

/* ------------------------------------------------------------------ ③ 边界二：人不能当认领目标 */

await kase('H5', '人认领不带 target ⇒ 拒绝，账本一个字节都不变（绝不出现 ownerSessionId=human:gui）', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) } })
  const before = postsBytes(stateDir)
  const prims = primsFor(config)
  // 裸岗位名：人没有 cwd，所以项目只能靠账本自己解析（`bookPostByKey`，不猜）。
  const out = await runMenuChoice(ctx, depsFor({ ctx, config, prims }), humanCall({ command: 'register', input: 'domain asr' }))
  assert.equal(out.ok, false, '人不能把岗位认给自己')
  assert.match(textOf(out), /human-needs-target/, `回执必须点名 reason（实际：${textOf(out).slice(0, 300)}）`)
  assert.equal(postsBytes(stateDir), before, '拒绝路径账本必须一个字节都不变')
  assert.ok(
    !postsOf(stateDir).some((row) => row.ownerSessionId === HUMAN_ACTOR_ID),
    '账本里绝不许出现 ownerSessionId=human:gui（那是永远无人可退役的僵尸岗）',
  )
})

await kase('H6', '人认领给指定会话 ⇒ 成功，ownerSessionId 是**目标会话**（不是人）', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) } })
  const prims = primsFor(config)
  const out = await runMenuChoice(
    ctx,
    depsFor({ ctx, config, prims }),
    humanCall({ command: 'register', input: 'domain p:asr target=session-offline' }),
  )
  assert.equal(out.ok, true, `人在界面上「认领给某个会话」必须成功（回执：${textOf(out).slice(0, 300)}）`)
  assert.equal(postById(stateDir, 'p:asr').ownerSessionId, 'session-offline', 'ownerSessionId 必须是目标会话')
})

/* ------------------------------------------------------------------ ④ 边界三：人不能 register system/project */

await kase('H7', '人不能 /register system ⇒ 拒绝，文案说清"人没有自己"', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, { 'p:system': { postId: 'p:system', ...postShape({ name: 'system', layer: 'system', ownerSessionId: null }) } })
  const before = postsBytes(stateDir)
  const prims = primsFor(config)
  const out = await runMenuChoice(ctx, depsFor({ ctx, config, prims }), humanCall({ command: 'register', input: 'system' }))
  assert.equal(out.ok, false, '人不该能把自己注册成体系主')
  assert.match(textOf(out), /没有"自己"这个身份/, `文案必须解释为什么（实际：${textOf(out).slice(0, 300)}）`)
  assert.equal(postsBytes(stateDir), before, '拒绝路径账本零变化')
})

await kase('H8', '人不能 /register project ⇒ 同样拒绝（两条一起钉，别只堵一条）', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, { 'p:main': { postId: 'p:main', ...postShape({ name: 'main', layer: 'project', ownerSessionId: null }) } })
  const prims = primsFor(config)
  const out = await runMenuChoice(ctx, depsFor({ ctx, config, prims }), humanCall({ command: 'register', input: 'project p' }))
  assert.equal(out.ok, false, '人不该能把自己注册成项目主')
  assert.match(textOf(out), /把岗认给自己|没有"自己"/, `文案必须解释为什么：${textOf(out).slice(0, 300)}`)
})

/* ------------------------------------------------------------------ ⑤ 白名单：别的命令人不能代 */

await kase('H9', '非白名单命令（handoff / retire）+ 人 ⇒ 拒绝，且 handler 一次都没跑', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) } })
  const prims = primsFor(config)
  let ran = 0
  const spy = (name) => ({ name, async handler() { ran += 1; return { kind: 'success', text: 'should-not-run' } } })
  const deps = depsFor({ ctx, config, prims, defs: {} })
  // 用**替身定义**顶掉真实的 handoff/retire：判据只看"有没有被执行"，不看它内部干什么。
  deps.commandDefs = [spy('handoff'), spy('retire')]
  for (const command of ['handoff', 'retire']) {
    const out = await runMenuChoice(ctx, deps, humanCall({ command, input: 'p:asr' }))
    assert.equal(out.ok, false, `/${command} 不许被人代执行`)
    assert.match(textOf(out), /会话自己/, `回执要说明它代表会话自己：${textOf(out).slice(0, 200)}`)
  }
  assert.equal(ran, 0, `非白名单命令必须一次都没跑（实际跑了 ${ran} 次）`)
})

/* ------------------------------------------------------------------ ⑥ /spawn 的 cwd 两条来源 */

await kase('H10', '/spawn 拿不到 cwd（/run 没传、账本也没记项目根）⇒ 如实拒，create 一次都不调', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) } })
  const fake = fakeCreate()
  const prims = primsFor(config)
  const deps = depsFor({ ctx, config, prims, defs: { create: fake.create } })
  const out = await runMenuChoice(ctx, deps, humanCall({ command: 'spawn', input: 'p:asr' }))
  assert.equal(out.ok, false, '拿不到 cwd 必须拒（不许用插件自己的目录兜底）')
  assert.equal(fake.calls.length, 0, 'cwd 拿不到时一次会话都不许建')
  assert.match(textOf(out), /绝对路径/, `回执要说清缺的是项目绝对路径：${textOf(out).slice(0, 260)}`)
})

await kase('H11', '/spawn 走**账本里记的项目根**（生产主路径：客户端不传 cwd）⇒ 建会话 + 代认领成功', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  const projectDir = path.join(stateDir, 'proj-p')
  fs.mkdirSync(projectDir, { recursive: true })
  seed(
    stateDir,
    { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) } },
    { projects: { p: { projectId: 'p', name: 'p', root: projectDir } } },
  )
  const fake = fakeCreate({ sessionId: 'session-made-by-human' })
  const prims = primsFor(config)
  const out = await runMenuChoice(ctx, depsFor({ ctx, config, prims, defs: { create: fake.create } }), humanCall({ command: 'spawn', input: 'p:asr' }))
  assert.equal(out.ok, true, `账本里有项目根就该建得出来（回执：${textOf(out).slice(0, 300)}）`)
  assert.equal(fake.calls.length, 1, '必须真调一次 create_domain_session')
  /* 比大小写不敏感的绝对路径：账本里的根经过 `normalizePath()`（Windows 上统一小写、
     反斜杠），Windows 路径本来就大小写不敏感 ⇒ 这样比的是"是不是同一个目录"，不是字节。 */
  assert.equal(
    path.resolve(String(fake.calls[0].cwd || '')).toLowerCase(),
    path.resolve(projectDir).toLowerCase(),
    `create 收到的 cwd 必须是账本里记的项目根（实际 ${fake.calls[0].cwd}）`,
  )
  assert.equal(
    postById(stateDir, 'p:asr').ownerSessionId,
    'session-made-by-human',
    '账本 ownerSessionId 必须等于新建会话 id（唯一成功判据）',
  )
})

await kase('H12', '/spawn 用 /run 透传的 cwd 优先于账本 ⇒ create 收到的是它', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  const passDir = path.join(stateDir, 'passed-dir')
  fs.mkdirSync(passDir, { recursive: true })
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) } })
  const fake = fakeCreate({ sessionId: 'session-via-passthrough' })
  const prims = primsFor(config)
  const out = await runMenuChoice(
    ctx,
    depsFor({ ctx, config, prims, defs: { create: fake.create } }),
    humanCall({ command: 'spawn', input: 'p:asr', cwd: passDir }),
  )
  assert.equal(out.ok, true, `透传 cwd 必须能用（回执：${textOf(out).slice(0, 260)}）`)
  assert.equal(path.resolve(String(fake.calls[0].cwd || '')), path.resolve(passDir), '① 优先于 ②')
})

/* ------------------------------------------------------------------ ⑥ 既有保护照旧对人生效 */

await kase('H16', '既有保护：体系主岗**不可终结**——人对它点「终结空岗」也必须被拒', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, {
    // 空的体系主岗（负责人已 release）：这是"能终结吗"最危险的一种形态。
    'p:system': { postId: 'p:system', ...postShape({ name: 'system', layer: 'system', ownerSessionId: null }) },
  })
  const before = postsBytes(stateDir)
  const prims = primsFor(config)
  const out = await runMenuChoice(ctx, depsFor({ ctx, config, prims }), humanCall({ command: 'unpost', input: 'p:system' }))
  assert.equal(out.ok, false, '体系主岗不许被终结（人也不行）')
  assert.equal(postById(stateDir, 'p:system').terminatedAt, null, '墓碑不许被写出来')
  assert.equal(postsBytes(stateDir), before, '拒绝路径账本零变化')
})

await kase('H17', '既有保护：**有主岗位不可终结**——人对它点「终结空岗」必须被拒', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-holder' }) } })
  const before = postsBytes(stateDir)
  const prims = primsFor(config)
  const out = await runMenuChoice(ctx, depsFor({ ctx, config, prims }), humanCall({ command: 'unpost', input: 'p:asr' }))
  assert.equal(out.ok, false, '有负责人的岗位必须先让负责人交出，不许终结')
  assert.equal(postById(stateDir, 'p:asr').terminatedAt, null, '墓碑不许被写出来')
  assert.equal(postsBytes(stateDir), before, '拒绝路径账本零变化')
})

/* ------------------------------------------------------------------ ⑦ 留痕 */

await kase('H13', '留痕：命令事件写 sessionId=human:gui + kind=gui + actorKind=human；原语事件写 actorSessionId=human:gui', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  const prims = primsFor(config)
  const deps = depsFor({ ctx, config, prims })
  await runMenuChoice(ctx, deps, humanCall({ command: 'post', input: 'p:trace' }))

  const events = ledgerEvents(stateDir)
  const commandEvent = events.find((row) => row && row.kind === 'gui' && row.action === 'post')
  assert.ok(commandEvent, `命令留痕必须落盘（实际事件 ${events.length} 条）`)
  assert.equal(commandEvent.sessionId, HUMAN_ACTOR_ID, '命令留痕的 sessionId 必须是 human:gui')
  assert.equal(commandEvent.detail && commandEvent.detail.actorKind, 'human', "detail.actorKind 必须是 'human'")
  assert.equal(commandEvent.detail && commandEvent.detail.actorSessionId, HUMAN_ACTOR_ID, 'detail 里也要留一份')
  assert.equal(commandEvent.wrote, true, '成功的人操作要记 wrote:true')

  const postEvent = events.find((row) => row && row.operationType === 'post' && row.actorSessionId === HUMAN_ACTOR_ID)
  assert.ok(postEvent, '原语事务事件里必须能看出操作人是 human:gui')
  assert.equal(postEvent.asAuthority, 'system', '人的权限按 system 全通（asAuthority 记 system）')
  assert.equal(postEvent.result, 'ok', '原语事件结果必须是 ok')
})

await kase('H14', '账本自净：人做过开岗/终结之后，全账本没有任何一处把 human:gui 当会话写进去', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  const prims = primsFor(config)
  const deps = depsFor({ ctx, config, prims })
  await runMenuChoice(ctx, deps, humanCall({ command: 'post', input: 'p:x1' }))
  await runMenuChoice(ctx, deps, humanCall({ command: 'unpost', input: 'p:x1' }))
  await runMenuChoice(ctx, deps, humanCall({ command: 'register', input: 'domain p:x2 target=session-t1' }))
  for (const row of postsOf(stateDir)) {
    assert.notEqual(row.ownerSessionId, HUMAN_ACTOR_ID, `${row.postId} 的 ownerSessionId 不许是人`)
    assert.notEqual(row.by, HUMAN_ACTOR_ID, `${row.postId} 的 by 不许是人`)
    for (const step of row.history || []) {
      assert.notEqual(step && step.sessionId, HUMAN_ACTOR_ID, `${row.postId} 的 history 里不许记人当会话`)
    }
  }
})

/* ------------------------------------------------------------------ ⑧ 真跑 /run 路由（HTTP 层，用户诉求的正面用例） */

await kase('H15', '真跑 /run：actorKind:"human" + sessionId:"" ⇒ 200 ok:true；任意 id 冒充 human 一律不认', async () => {
  const { stateDir, config } = caseDir()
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

  const makeReq = (chunks) => {
    const handlers = {}
    const req = {
      method: 'POST',
      headers: {
        host: '127.0.0.1:2131',
        origin: 'http://127.0.0.1:2131',
        'content-type': 'application/json',
      },
      url: '/api/dsh-domain-bridge/run',
      on(event, fn) {
        handlers[event] = fn
        return req
      },
    }
    setTimeout(() => {
      for (const chunk of chunks) handlers.data?.(Buffer.from(String(chunk), 'utf8'))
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
    await routes.get('/api/dsh-domain-bridge/run')(makeReq([JSON.stringify(payload)]), res)
    return { status: res.status, body: JSON.parse(res.body || '{}') }
  }

  // ① 正面用例：**空体系** + 没有会话 id，人点一下就能开岗。
  const okRes = await post({ command: 'post', actorKind: 'human', sessionId: '', input: 'p:route' })
  assert.equal(okRes.status, 200, `HTTP 必须 200（实际 ${okRes.status}）`)
  assert.equal(okRes.body.ok, true, `空体系必须点得动（实际回执：${String(okRes.body.text || '').slice(0, 240)}）`)
  assert.ok(postByName(stateDir, 'route'), '账本里必须真的多出 route 这个岗')

  // ② 反向钉子：`actorKind` 只认字面量 'human' —— 传一个会话 id 说"我是人"不算。
  const forged = await post({ command: 'post', actorKind: 'session-abc', sessionId: '', input: 'p:forged' })
  assert.equal(forged.body.ok, false, 'actorKind 传任意 id 必须当没传（回落到按会话执行 ⇒ 空体系拒）')
  assert.match(String(forged.body.text || ''), /没有活 Agent/, '应当落到老路径的拒绝文案')
  assert.ok(!postByName(stateDir, 'forged'), '被拒的那次不许写账本')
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
