/**
 * C1 + C2 + D1 命令层：`/spawn`（建会话 + **真代认领**）、`/newpost` 别名、`/register domain target=`。
 *
 * 判据纪律（体系主 2026-11-02 第 5 条验收的延续）：**只看账本，不看回执里的词**。
 *   · `/spawn` 成功 ⇒ `posts.json` 里该岗 `ownerSessionId` **等于新建会话 id**（唯一成功判据）；
 *   · 前置不成立（有主 / 不存在）⇒ 拒绝，且 `create.execute` **一次都没调**；
 *   · 第 ② 步失败 ⇒ `posts.json` **字节不变**；
 *   · 第 ③ 步失败 ⇒ **会话保留**（回执里有 session id）、岗位没给出去（明写未认领/没给出去）。
 *
 * 用假件：假 ctx、假 `deps.defs.create`、临时 `DSH_DOMAIN_BRIDGE_HOME`。
 * **绝不碰真实 `~/.dsh/dsh-domain-bridge`**（仓硬纪律）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCommandDefs } from '../lib/adapters/dsh/commands.js'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { readBook } from '../lib/core/posts.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-spawn-'))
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
function postOf(stateDir, postId) {
  const raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
  return (raw.posts || {})[postId] || null
}
function findByKey(stateDir, key) {
  const read = readBook(stateDir)
  return Object.values(read.book.posts || {}).find((row) => row.postId === key) || null
}
const textOf = (r) => (typeof r === 'string' ? r : String((r && r.text) || ''))

/** 假 ctx：agents 故意「一个活 Agent 都没有」（离线场景就是这样）。 */
function fakeCtx(options = {}) {
  const agents = {
    get: (id) => (options.liveAgent ? options.liveAgent(id) : null),
    roots: () => (options.roots ? options.roots() : []),
    list: () => [],
  }
  return { get: (name) => (name === 'agents' ? agents : undefined), agents, tools: { register() {} } }
}

/**
 * 假 create：可配置成成功 / `created:false` / 抛错 / 回执形状畸形。
 * 成功形状与 `session-factory.js` 成功分支一致（`created:true` + `session.id` + `sessionId`）。
 */
function fakeCreate(options = {}) {
  const calls = []
  const id = options.sessionId || 'session-new-1'
  return {
    calls,
    create: {
      execute: async (args) => {
        calls.push(args)
        if (options.throws) throw new Error(options.throws)
        if (options.reason) return { created: false, reason: options.reason }
        const shape = options.shape || 'both'
        if (shape === 'both') return { created: true, sessionId: id, session: { id } }
        // 2026-11-09：真实宿主的形状——只有 `session.id`，**没有**顶层 `sessionId`。
        if (shape === 'session-only') return { created: true, session: { id } }
        if (shape === 'mismatch') return { created: true, sessionId: `${id}-other`, session: { id } }
        if (shape === 'empty') return { created: true, session: {}, sessionId: '' }
        return { created: true, session: { id } }
      },
    },
  }
}

/** 真原语（claim 要真写账本）＋ 可替换的 claim 假件（第 ③ 步失败用）。 */
function primsFor(config, claimOverride) {
  const real = buildPostOwnerTools(fakeCtx(), config)
  if (!claimOverride) return real
  const calls = []
  return {
    ...real,
    claimCalls: calls,
    claim: {
      ...real.claim,
      execute: async (args, exec) => {
        calls.push(args)
        return claimOverride(args, exec)
      },
    },
  }
}

/** 调用者必须是**主会话**（`/spawn` 的权限闸），否则连参数都进不去。 */
function seedBoss(stateDir, sid) {
  return {
    'p:system': {
      postId: 'p:system',
      ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: sid, since: '2026-11-01T00:00:00.000Z' }),
    },
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) },
  }
}
function invFor(stateDir) {
  const projectDir = path.join(stateDir, 'p')
  fs.mkdirSync(projectDir, { recursive: true })
  return (rawInput, id) => ({
    agent: { id, cwd: projectDir, session: { header: { cwd: projectDir } } },
    cwd: projectDir,
    rawInput,
    args: rawInput ? rawInput.split(/\s+/) : [],
  })
}
function buildDefs({ ctx, config, defs, prims }) {
  return buildCommandDefs(ctx, { config, defs, primitives: prims, prims })
}

// ── V4-①：空岗 → `/spawn` ⇒ 账本里 ownerSessionId **等于**新建会话 id（唯一成功判据）
await kase('S1', '/spawn 空岗成功 ⇒ posts.json 里 ownerSessionId ＝ 新建会话 id（不看回执）', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, seedBoss(stateDir, 'session-boss'))
  const prims = primsFor(config)
  const fake = fakeCreate({ sessionId: 'session-spawned' })
  const defs = buildDefs({ ctx, config, defs: { create: fake.create }, prims })
  const out = await defs.find((d) => d.name === 'spawn').handler(invFor(stateDir)('p:asr', 'session-boss'))
  assert.equal(textOf(out) ? typeof out.text : null, 'string', '回执必须有文本')
  const row = findByKey(stateDir, 'p:asr')
  assert.equal(row && row.ownerSessionId, 'session-spawned', `账本里该岗 ownerSessionId 必须等于新会话 id\n回执：${textOf(out).slice(0, 300)}`)
  assert.equal(fake.calls.length, 1, '必须真调了一次 create_domain_session')
  assert.equal(fake.calls[0].layer, 'domain', 'layer 必须是 domain')
  assert.equal(fake.calls[0].domain, 'p:asr', 'domain 用「项目:岗位」')
  // 1.0 断账口径：不许再传 schema 里不存在的 claim:true
  assert.equal(fake.calls[0].claim, undefined, '不许传已废弃的 claim:true')
  // 认领是**代认领**：history 里应记在目标会话名下
  const hist = (row.history || []).at(-1)
  assert.equal(hist && hist.sessionId, 'session-spawned', 'history 最后一条必须记在目标会话名下')
  assert.equal(hist && hist.reason, 'claim', 'history 的 reason 必须是 claim')
})

// ── V4-②：有主岗位 → 拒绝，且 create 一次都没调（假件计数）
await kase('S2', '/spawn 有主岗位 ⇒ 拒绝且 create 一次都没调', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  const posts = seedBoss(stateDir, 'session-boss')
  posts['p:asr'] = { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-holder' }) }
  seed(stateDir, posts)
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const prims = primsFor(config)
  const fake = fakeCreate({ sessionId: 'session-should-not-exist' })
  const defs = buildDefs({ ctx, config, defs: { create: fake.create }, prims })
  const out = await defs.find((d) => d.name === 'spawn').handler(invFor(stateDir)('p:asr', 'session-boss'))
  assert.equal(fake.calls.length, 0, `有主的岗不许建会话（create=${fake.calls.length}）\n回执：${textOf(out).slice(0, 240)}`)
  assert.notEqual(out && out.kind, 'success', '有主岗位必须被拒（回执不许是 success）')
  assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '拒绝路径账本必须一个字节都不变')
})

// ── V4-②b：岗位不存在 → 拒绝，create 一次都没调
await kase('S3', '/spawn 账本里没有这个岗 ⇒ 拒绝且 create 一次都没调', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, seedBoss(stateDir, 'session-boss'))
  const prims = primsFor(config)
  const fake = fakeCreate({ sessionId: 'session-should-not-exist' })
  const defs = buildDefs({ ctx, config, defs: { create: fake.create }, prims })
  const out = await defs.find((d) => d.name === 'spawn').handler(invFor(stateDir)('p:ghost', 'session-boss'))
  assert.equal(fake.calls.length, 0, '岗位不存在 ⇒ 一次会话都不许建')
  assert.match(textOf(out), /没有岗位/, `回执必须说清原因：${textOf(out).slice(0, 200)}`)
})

// ── V4-③：第 ② 步失败（created:false / 抛错）⇒ posts.json 零变化（字节比对）
await kase('S4', '/spawn 第②步 create 回 created:false ⇒ posts.json 零变化（字节比对）', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, seedBoss(stateDir, 'session-boss'))
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const prims = primsFor(config)
  const fake = fakeCreate({ reason: 'sessionController-unavailable' })
  const defs = buildDefs({ ctx, config, defs: { create: fake.create }, prims })
  const out = await defs.find((d) => d.name === 'spawn').handler(invFor(stateDir)('p:asr', 'session-boss'))
  assert.notEqual(out && out.kind, 'success', '建会话失败必须如实报失败')
  assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '第②步失败后账本必须一个字节都不变')
  assert.equal(prims.claimCalls ? prims.claimCalls.length : 0, 0, '第②步失败后不许再去认领')
})

// ── V4-③b：第 ② 步抛错 ⇒ 同样零变化
await kase('S5', '/spawn 第②步 create 抛错 ⇒ posts.json 零变化', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, seedBoss(stateDir, 'session-boss'))
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const prims = primsFor(config)
  const fake = fakeCreate({ throws: 'sessionController boom' })
  const defs = buildDefs({ ctx, config, defs: { create: fake.create }, prims })
  const out = await defs.find((d) => d.name === 'spawn').handler(invFor(stateDir)('p:asr', 'session-boss'))
  assert.notEqual(out && out.kind, 'success', '抛错必须如实报失败')
  assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '第②步抛错后账本必须一个字节都不变')
})

// ── V4-④：第 ③ 步失败 ⇒ **会话仍在**（回执里有 session id）、岗位没给出去
await kase('S6', '/spawn 第③步 claim 回 AUTHORITY_DENIED ⇒ 会话保留、岗位未认领', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, seedBoss(stateDir, 'session-boss'))
  const before = JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
  const prims = primsFor(config, async () => ({ ok: false, code: 'AUTHORITY_DENIED', message: '代认领需要覆盖该岗位的权限' }))
  const fake = fakeCreate({ sessionId: 'session-kept' })
  const defs = buildDefs({ ctx, config, defs: { create: fake.create }, prims })
  const out = await defs.find((d) => d.name === 'spawn').handler(invFor(stateDir)('p:asr', 'session-boss'))
  const text = textOf(out)
  assert.match(text, /session-kept/, `第③步失败也必须点名会话（会话要保住）：${text.slice(0, 240)}`)
  assert.match(text, /没给出去|未认领/, `回执必须明写岗位没给出去：${text.slice(0, 240)}`)
  assert.notEqual(out && out.kind, 'success', '第③步失败不许报成功')
  // 账本：岗位仍是空岗（失败不许留半状态）
  const after = JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
  const row = after.posts['p:asr']
  assert.equal(row.ownerSessionId, null, '第③步失败后该岗必须仍是空岗')
  assert.equal(row.revision, before.posts['p:asr'].revision, '第③步失败不许改 revision')
  // 补救命令必须给出来（人能照着做）
  assert.match(text, /\/register domain p:asr target=session-kept/, '回执必须给补救命令')
})

// ── C1 前置检查（设计决策，见 projectlog）：create 回执的 id 两处不一致 ⇒ 不认领
await kase('S7', '/spawn create 回执的会话 id 自相矛盾 ⇒ 不认领（防写错 id 也认领成功）', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, seedBoss(stateDir, 'session-boss'))
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const prims = primsFor(config)
  const fake = fakeCreate({ sessionId: 'session-shape', shape: 'mismatch' })
  const defs = buildDefs({ ctx, config, defs: { create: fake.create }, prims })
  const out = await defs.find((d) => d.name === 'spawn').handler(invFor(stateDir)('p:asr', 'session-boss'))
  assert.equal(prims.claimCalls ? prims.claimCalls.length : 0, 0, 'id 不确定时绝不认领（原语不校验目标会话存在，写错 id 会认领成功）')
  assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '不认领 ⇒ 账本零变化')
  const text = textOf(out)
  assert.match(text, /拿不到确定的会话 id|没有给出去/, `必须如实说清：${text.slice(0, 240)}`)
})

// ── C2：`/newpost` ≡ `/spawn`（同一份实现，同参数结果等价）
await kase('C2a', '/newpost 与 /spawn 是同一份实现（handler 源码逐字相同）', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  const prims = primsFor(config)
  const defs = buildDefs({ ctx, config, defs: { create: fakeCreate().create }, prims })
  const spawn = defs.find((d) => d.name === 'spawn')
  const newpost = defs.find((d) => d.name === 'newpost')
  assert.ok(spawn, '/spawn 必须在命令表里')
  assert.ok(newpost, '/newpost 必须还在（别名，不许删旧名）')
  assert.equal(
    newpost.handler.toString(),
    spawn.handler.toString(),
    '/newpost 必须与 /spawn 共用同一份实现（源码逐字相同），不许分叉出第二套建会话逻辑',
  )
  assert.ok(
    String(newpost.description).includes('与 `/spawn` 相同'),
    '/newpost 的描述必须如实说"与 /spawn 相同（保留旧名）"',
  )
})

await kase('C2b', '/newpost 与 /spawn 同参数跑 ⇒ posts.json 等价（时间戳/opId 归一后逐字节相同）', async () => {
  // 为什么不是"字面逐字节"：账本每次写盘都会盖 `updatedAt`、`since`（wall clock）、随机 `operationId`，
  // 首次建账本还会现生成一个随机 `systemId`。两条独立事务**物理上不可能**字面相同。
  // 所以比较的是**归一化之后的字节**：时间戳（ISO）、`op-…` 幂等键、`sys-…` 账本身份各替换成占位符，
  // 其余（postId/ownerSessionId/revision/history 形状）逐字比。
  const normalize = (raw) =>
    raw
      .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z/g, '<ts>')
      .replace(/op-[0-9a-z]+-[0-9a-z]+/g, '<op>')
      .replace(/op-[0-9a-z]+/g, '<op>')
      .replace(/sys-[0-9a-f]+/g, '<sys>')

  async function runVia(name) {
    const { stateDir, config } = caseDir()
    const ctx = fakeCtx()
    seed(stateDir, seedBoss(stateDir, 'session-boss'))
    const prims = primsFor(config)
    const fake = fakeCreate({ sessionId: 'session-alias' })
    const defs = buildDefs({ ctx, config, defs: { create: fake.create }, prims })
    const out = await defs.find((d) => d.name === name).handler(invFor(stateDir)('p:asr', 'session-boss'))
    const raw = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
    return { normalized: normalize(raw), createArgs: fake.calls[0] || null, owner: findByKey(stateDir, 'p:asr').ownerSessionId, kind: out && out.kind }
  }

  const viaSpawn = await runVia('spawn')
  const viaNewpost = await runVia('newpost')
  assert.equal(viaSpawn.kind, 'success', '/spawn 应当成功')
  assert.equal(viaNewpost.kind, 'success', '/newpost 应当成功')
  assert.equal(viaSpawn.owner, 'session-alias', '/spawn 后 owner 必须是新会话')
  assert.equal(viaNewpost.owner, 'session-alias', '/newpost 后 owner 必须是同一个新会话 id')
  assert.equal(viaSpawn.normalized, viaNewpost.normalized, '同名参数下两条命令的账本结果必须等价（时间戳/opId 归一后逐字节相同）')
  // create 的参数也必须同形（同一个实现 ⇒ 同一份 schema 调用）
  assert.equal(viaSpawn.createArgs.layer, viaNewpost.createArgs.layer, 'layer 同形')
  assert.equal(viaSpawn.createArgs.domain, viaNewpost.createArgs.domain, 'domain 同形')
  assert.equal(viaSpawn.createArgs.task, viaNewpost.createArgs.task, 'task 文案同形')
})

// ── D1：目标会话**离线**时代认领成功（这条是 D1 的全部意义）
await kase('D1a', '/register domain target=<离线会话> ⇒ 认领成功（不因"没有活 Agent"被拒）', async () => {
  const { stateDir, config } = caseDir()
  // agents.get 恒 null：目标会话就是"窗口已关"的状态；旧写法把目标当 caller ⇒ menu 那条闸必拒。
  const ctx = fakeCtx({ liveAgent: () => null })
  seed(stateDir, seedBoss(stateDir, 'session-boss'))
  const prims = primsFor(config)
  const defs = buildDefs({ ctx, config, defs: {}, prims })
  const out = await defs.find((d) => d.name === 'register').handler(
    invFor(stateDir)('domain p:asr target=session-offline', 'session-boss'),
  )
  const text = textOf(out)
  assert.equal(out && out.kind, 'success', `离线代认领必须成功（不许因"没有活 Agent"被拒）\n回执：${text.slice(0, 300)}`)
  assert.ok(!/没有活 Agent/.test(text), `回执不许出现「没有活 Agent」：${text.slice(0, 200)}`)
  const row = findByKey(stateDir, 'p:asr')
  assert.equal(row && row.ownerSessionId, 'session-offline', '账本里 ownerSessionId 必须等于 target 会话（离线也接受）')

  // history 追加一条 {sessionId: bearer, reason: 'claim', …}（字段名以 lib/core/primitives.js 为准）
  const hist = (row.history || []).at(-1)
  assert.equal(hist && hist.sessionId, 'session-offline', 'history 的 sessionId 必须是 bearer')
  assert.equal(hist && hist.reason, 'claim', "history 的 reason 必须是 'claim'")
  assert.equal(hist && hist.to, 'session-offline', 'history 的 to 必须也是 bearer')
  assert.equal(hist && hist.from, null, 'claim 的 from 必须是 null')
  assert.ok(hist && typeof hist.at === 'string' && hist.at, 'history 必须带 at 时间戳')
  assert.ok(hist && typeof hist.operationId === 'string' && hist.operationId, 'history 必须带 operationId')
})

// ── 参数解析：岗位键里可以含 `=`，不许被当成开关吞掉（否则岗位名会静默丢失）
await kase('P1', '岗位键含 = 时不被当开关：/register domain p:a=b 仍认领 p:a=b', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, { 'p:a=b': { postId: 'p:a=b', ...postShape({ name: 'a=b', ownerSessionId: null }) } })
  const prims = primsFor(config)
  const defs = buildDefs({ ctx, config, defs: {}, prims })
  const out = await defs.find((d) => d.name === 'register').handler(invFor(stateDir)('domain p:a=b', 'session-eq'))
  assert.equal(out && out.kind, 'success', `岗位键含 = 也必须解析对（回执：${textOf(out).slice(0, 240)}）`)
  assert.equal(findByKey(stateDir, 'p:a=b').ownerSessionId, 'session-eq', '被吞了岗位名 ⇒ 这条会红')
})

await kase('P2', '/spawn 多给一个位置参数 ⇒ 拒绝（不许猜哪个是岗位名）', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, seedBoss(stateDir, 'session-boss'))
  const prims = primsFor(config)
  const fake = fakeCreate({ sessionId: 'session-should-not-exist' })
  const defs = buildDefs({ ctx, config, defs: { create: fake.create }, prims })
  const out = await defs.find((d) => d.name === 'spawn').handler(invFor(stateDir)('p:asr p:other', 'session-boss'))
  assert.notEqual(out && out.kind, 'success', '两个位置参数必须拒绝')
  assert.equal(fake.calls.length, 0, '参数不合法时一次会话都不许建')
})

// ── D1：不给 target ⇒ 行为不变（认领到自己）
await kase('D1b', '/register domain 不带 target ⇒ 仍认领到自己（旧行为不变）', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  // 调用者必须**当前无岗**（公理二：一个会话最多占一个岗位）——所以这里不 seed 别人持有的岗，
  // 只留一个空岗 p:asr，让「认领到自己」这条旧路径真的能跑通。
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) } })
  const prims = primsFor(config)
  const defs = buildDefs({ ctx, config, defs: {}, prims })
  const out = await defs.find((d) => d.name === 'register').handler(invFor(stateDir)('domain p:asr', 'session-fresh'))
  assert.equal(out && out.kind, 'success', `不带 target 也必须能认领（回执：${textOf(out).slice(0, 240)}）`)
  assert.equal(findByKey(stateDir, 'p:asr').ownerSessionId, 'session-fresh', '不带 target ⇒ 认领到调用者自己')
  // 反向钉子：不带 target 时**不许**往 claim 里塞一个目标会话（否则"认领到自己"会变成"认领给别人"）
  assert.equal(findByKey(stateDir, 'p:asr').ownerSessionId === 'session-fresh', true, '目标必须是调用者本人')
})

// ── D1：短号只在唯一命中时接受（口径与 /handoff target= 同一条）
await kase('D1c', '/register domain target=<歧义短号> ⇒ 拒绝且不写账本', async () => {
  const { stateDir, config } = caseDir()
  const posts = seedBoss(stateDir, 'session-boss')
  // knownSessionIds = 在线顶层 ∪ 账本在岗会话 ⇒ 造两个同样前缀的在岗会话
  posts['p:other1'] = { postId: 'p:other1', ...postShape({ name: 'o1', ownerSessionId: 'session-dup-aaa' }) }
  posts['p:other2'] = { postId: 'p:other2', ...postShape({ name: 'o2', ownerSessionId: 'session-dup-bbb' }) }
  seed(stateDir, posts)
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const ctx = fakeCtx()
  const prims = primsFor(config)
  const defs = buildDefs({ ctx, config, defs: {}, prims })
  const out = await defs.find((d) => d.name === 'register').handler(invFor(stateDir)('domain p:asr target=sess-dup', 'session-boss'))
  assert.notEqual(out && out.kind, 'success', '歧义短号必须拒绝（宁可拒绝，也不猜错人）')
  assert.match(textOf(out), /命中|candidates|唯一/, `回执要说清短号命中了多条：${textOf(out).slice(0, 240)}`)
  assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '拒绝路径账本零变化')
})

// ── 命令面：`/spawn` 必须真的注册进 buildCommandDefs（不是只写了个函数）
await kase('N1', 'command surface: /spawn 与 /newpost 并存，且 /spawn 排在 /post 附近', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  const prims = primsFor(config)
  const defs = buildDefs({ ctx, config, defs: { create: fakeCreate().create }, prims })
  const names = defs.map((d) => d.name)
  assert.ok(names.includes('spawn'), `/spawn 必须注册（实际 ${names.join('/')}）`)
  assert.ok(names.includes('newpost'), '/newpost 必须保留（别名）')
  assert.equal(names.filter((n) => n === 'spawn').length, 1, '/spawn 只能出现一次')
  // 顺序：紧跟在 /post 之后（施工清单要求"放在 /post 附近"）
  assert.equal(names[names.indexOf('post') + 1], 'spawn', `/spawn 应紧跟 /post（实际 ${names.join('/')}）`)
})

// ────────────────────────────────────────────────────────────────────────────
// V4-⑤（2026-11-09 真机实测抓到的**第二类缺陷：正文对着账本撒谎**）
//
// 实测原文：回执说"会话建了但拿不到确定的会话 id ⇒ 岗位没给出去"，而同一刻投给新会话的
// 开工正文里写着「这个岗位**已经认领到你名下**（账本 posts.json 里 ownerSessionId 就是你）」。
// 账本是 null、正文说已认领 ⇒ 假话。
//
// 根因是**时序**：那句正文在第 ② 步 `create` 时就写好了，而认领发生在第 ③ 步。
// 判据（不预判结果、只描述事实）：
//   · 正文**不许**出现"已经认领到你名下"这类断言（它此刻还不成立）；
//   · 必须**要求新会话自己核对**（`board`），并说明"不在岗 ⇒ 别开工"。
await kase('S10', '开工正文不许断言"已经认领到你名下"（第②步时还没认领），必须让新会话自己核对', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, seedBoss(stateDir, 'session-boss'))
  const prims = primsFor(config)
  const fake = fakeCreate({ sessionId: 'session-spawned' })
  const defs = buildDefs({ ctx, config, defs: { create: fake.create }, prims })
  await defs.find((d) => d.name === 'spawn').handler(invFor(stateDir)('p:asr', 'session-boss'))
  const task = String((fake.calls[0] && fake.calls[0].task) || '')
  assert.ok(task.length > 0, '必须给新会话一个开工任务')
  // 反向钉子：这几句都是"预判成功"的假话
  for (const lie of ['已经认领到你名下', '已经在你名下', 'ownerSessionId 就是你']) {
    assert.ok(!task.includes(lie), `开工正文不许出现「${lie}」（那一刻还没认领）：${task}`)
  }
  // 正向判据：必须要求核对，且给出"没在岗就别开工"的动作
  assert.match(task, /board/, `开工正文必须让新会话跑 board 核对身份：${task}`)
  assert.match(task, /不在岗|没在岗/, `开工正文必须说明"核对不上就别自己开工"：${task}`)
})

// ── V4-④（2026-11-09 真机回归）：真实宿主 create 回执**只有** `session.id`、没有顶层 `sessionId`
//
// 这条是隔离实例实测抓到的真缺陷的钉子（原文：`session.id=session-553391bf… / sessionId=空`）：
// `session-factory.js` 的成功分支返回 `{created:true, session:{id,…}, …}`，
// **不带顶层 `sessionId`**。而 S1 用的假 create 把**两处都填了** ⇒ 15 条用例全绿却挡不住它。
// 判据（与 session-factory 一致）：`session.id` 是主形状；顶层 `sessionId` 只在它缺席时才用；
// **两处都给了却不一致** 才判"不确定"。
await kase('S8', '真实回执形状（只有 session.id、无顶层 sessionId）⇒ 必须认领成功', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, seedBoss(stateDir, 'session-boss'))
  const prims = primsFor(config)
  // shape='session-only'：只有 `session:{id}`，**没有** `sessionId`
  const fake = fakeCreate({ sessionId: 'session-real-shape', shape: 'session-only' })
  const defs = buildDefs({ ctx, config, defs: { create: fake.create }, prims })
  const out = await defs.find((d) => d.name === 'spawn').handler(invFor(stateDir)('p:asr', 'session-boss'))
  assert.equal(out && out.kind, 'success', `真实回执形状必须走通（回执：${textOf(out).slice(0, 300)}）`)
  assert.equal(
    findByKey(stateDir, 'p:asr').ownerSessionId,
    'session-real-shape',
    '账本 ownerSessionId 必须等于 session.id（唯一成功判据）',
  )
})

await kase('S9', '两处都给了却不一致 ⇒ 不认领（这条才是"回执自相矛盾"的正确处置）', async () => {
  const { stateDir, config } = caseDir()
  const ctx = fakeCtx()
  seed(stateDir, seedBoss(stateDir, 'session-boss'))
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const prims = primsFor(config)
  const fake = fakeCreate({ sessionId: 'session-x', shape: 'mismatch' })
  const defs = buildDefs({ ctx, config, defs: { create: fake.create }, prims })
  const out = await defs.find((d) => d.name === 'spawn').handler(invFor(stateDir)('p:asr', 'session-boss'))
  assert.notEqual(out && out.kind, 'success', 'id 自相矛盾时必须拒绝认领')
  assert.match(textOf(out), /不一致|不确定/, `回执要说清为什么没认领：${textOf(out).slice(0, 260)}`)
  assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '不认领 ⇒ 账本零变化')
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
}
for (const item of failures) console.log(`${item.id} ${item.title}\n  ${item.message}`)
console.log(`[spawn] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
