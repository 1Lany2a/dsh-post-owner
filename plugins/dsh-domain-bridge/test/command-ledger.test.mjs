/**
 * 体系主 2026-11-02 第 5 条验收：**断言看账本，不看回执里的词**。
 *
 * 每个命令跑完都读 `posts.json`：
 *   /register domain 成功 ⇒ 该岗 ownerSessionId ＝ 本会话
 *   /release 成功        ⇒ 该岗 ownerSessionId 变空
 *   /post   成功         ⇒ 账本多出该岗、且 ownerSessionId 为空
 * 不等即红。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCommandDefs } from '../lib/adapters/dsh/commands.js'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cmd-ledger-'))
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
function caseDir() {
  const dir = path.join(ROOT, `c${++seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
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
function seed(stateDir, posts) {
  fs.writeFileSync(
    path.join(stateDir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 20 }, posts }, null, 2),
    'utf8',
  )
}
function ownerOf(stateDir, postId) {
  const raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
  const row = raw.posts && raw.posts[postId]
  return row ? row.ownerSessionId : undefined
}
function postOf(stateDir, postId) {
  const raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
  return (raw.posts || {})[postId] || null
}
function findPostByName(stateDir, name) {
  const raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
  return Object.values(raw.posts || {}).find((row) => row.name === name && !row.terminatedAt) || null
}
function hasPost(stateDir, postId) {
  const raw = JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
  return Boolean(raw.posts && raw.posts[postId])
}

/** 真原语 + 假 ctx：只要不真的去建会话/发消息，五原语都能跑。 */
function makeDefs(stateDir) {
  const ctx = { tools: { register() {} } }
  const config = { stateDir, domainsFile: path.join(stateDir, 'domains.json') }
  const primitives = buildPostOwnerTools(ctx, config)
  const defs = buildCommandDefs(ctx, { config, defs: {}, primitives })
  return { ctx, config, defs }
}
/**
 * 调用者的 cwd 必须指向**项目目录本身**（目录名＝项目名）：
 * 原语用 projectFromCwd(cwd) 推项目，推不出就直接 projectRequired() 拒，
 * 根本进不到业务逻辑——这是测试环境问题，不是命令 bug（体系主 2026-11-02 定位）。
 */
function invFor(stateDir) {
  const projectDir = path.join(stateDir, 'p')
  fs.mkdirSync(projectDir, { recursive: true })
  return (rawInput, id) => ({
    agent: { id, cwd: projectDir, session: { header: { cwd: projectDir } } },
    cwd: projectDir,
    rawInput,
    args: [],
  })
}
const textOf = (r) => (typeof r === 'string' ? r : String((r && r.text) || ''))

await kase('L1', '/register domain asr 成功后：posts.json 里该岗 ownerSessionId ＝ 本会话', async () => {
  const stateDir = caseDir()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape() } })
  const { defs } = makeDefs(stateDir)
  const cmd = defs.find((d) => d.name === 'register')
  const out = await cmd.handler(invFor(stateDir)('domain p:asr', 'session-l1'))
  console.log('  回执首行：', textOf(out).split('\n').slice(0, 3).join(' / '))
  assert.equal(ownerOf(stateDir, 'p:asr'), 'session-l1', '账本里 ownerSessionId 必须等于本会话')
})

await kase('L2', '/release 成功后：该岗 ownerSessionId 变空', async () => {
  const stateDir = caseDir()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-l2', since: '2026-11-01T00:00:00.000Z' }) } })
  const { defs } = makeDefs(stateDir)
  const cmd = defs.find((d) => d.name === 'release')
  await cmd.handler(invFor(stateDir)('p:asr', 'session-l2'))
  assert.equal(ownerOf(stateDir, 'p:asr'), null, '账本里该岗必须变成空岗')
})

await kase('L3', '/post 成功后：账本多出该岗，且 ownerSessionId 为空', async () => {

  const stateDir = caseDir()
  // 开岗需要覆盖该项目的权限：先让本会话是体系主（seed 一条 system 岗位归它）。
  seed(stateDir, {
    'tixiweihu:p1': {
      postId: 'tixiweihu:p1',
      ...postShape({ name: 'system', layer: 'system', project: 'tixiweihu', ownerSessionId: 'session-l3' }),
    },
  })
  const { defs } = makeDefs(stateDir)
  const cmd = defs.find((d) => d.name === 'post')
  await cmd.handler(invFor(stateDir)('asr', 'session-l3'))
  // postId 由 allocatePostId 生成（形如 p:p20），不是「项目:岗位」——按**名字**找，不硬编码 id。
  const created = findPostByName(stateDir, 'asr')
  assert.ok(created, '账本里必须真的多出这个岗位（按名字找）')
  assert.equal(created.ownerSessionId, null, '新开的岗必须是空岗')
})

await kase('L4', '/release <别人的岗>：退的是**它**，不是我自己（命门）', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    // A 持有 X（被释放的目标）
    'p:x1': { postId: 'p:x1', ...postShape({ name: 'x', layer: 'domain', project: 'p', ownerSessionId: 'session-A' }) },
    // B（调用者）持有 Y，且有 system 权限 ⇒ 能代退役
    'tixiweihu:p1': { postId: 'tixiweihu:p1', ...postShape({ name: 'system', layer: 'system', project: 'tixiweihu', ownerSessionId: 'session-B' }) },
    'p:y1': { postId: 'p:y1', ...postShape({ name: 'y', layer: 'domain', project: 'p', ownerSessionId: 'session-B' }) },
  })
  const { defs } = makeDefs(stateDir)
  const cmd = defs.find((d) => d.name === 'release')
  const out = await cmd.handler(invFor(stateDir)('p:x', 'session-B'))
  console.log('  回执首行：', String(out && out.text ? out.text : out).split('\n')[0].slice(0, 100))

  const x = postOf(stateDir, 'p:x1')
  const y = postOf(stateDir, 'p:y1')
  assert.equal(x.ownerSessionId, null, 'X 必须被交出来（这是调用者要求释放的那个）')
  assert.equal(y.ownerSessionId, 'session-B', '**Y 必须还在 B 名下**——退错人就是这个断言红')
})

await kase('L5', '/release 回执：成功必须出现「已交出」，失败不许出现（假红防线）', async () => {
  // 成功一侧
  const okDir = caseDir()
  seed(okDir, {
    'p:asr': { postId: 'p:asr', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: 'session-l5' }) },
  })
  const okDefs = makeDefs(okDir).defs
  const okOut = await okDefs.find((d) => d.name === 'release').handler(invFor(okDir)('p:asr', 'session-l5'))
  const okText = String(okOut && okOut.ok === false ? okOut.text || '' : okOut && okOut.text) || ''
  assert.match(okText, /已交出/, '成功回执必须写「已交出」（v2 的 ok:true 分支）')

  // 失败一侧：目标不存在 ⇒ 不许说已交出
  const badDir = caseDir()
  seed(badDir, {})
  const badDefs = makeDefs(badDir).defs
  const badOut = await badDefs.find((d) => d.name === 'release').handler(invFor(badDir)('p:nope', 'session-l5'))
  const badText = String(badOut && badOut.text) || ''
  assert.ok(!/已交出/.test(badText), `失败回执不许出现「已交出」（实际：${badText.slice(0, 80)}）`)
})

await kase('L4b', '/retire：交出 posts.json 里我持有的岗 ⇒ owner 变空', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:asr': { postId: 'p:asr', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: 'session-l4b' }) },
  })
  const { defs } = makeDefs(stateDir)
  const out = await defs.find((d) => d.name === 'retire').handler(invFor(stateDir)('', 'session-l4b'))
  const text = String(out && out.text ? out.text : out)
  assert.equal(
    postOf(stateDir, 'p:asr').ownerSessionId,
    null,
    `/retire 后该岗必须变空岗\n回执：${text.slice(0, 200)}`,
  )
})

await kase('L4c', '/unpost：终结空岗后 posts.json 的 terminatedAt 非空、owner 为 null', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:asr': { postId: 'p:asr', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: null }) },
    'tixiweihu:p1': {
      postId: 'tixiweihu:p1',
      ...postShape({ name: 'system', layer: 'system', project: 'tixiweihu', ownerSessionId: 'session-l4c' }),
    },
  })
  const { defs } = makeDefs(stateDir)
  const out = await defs.find((d) => d.name === 'unpost').handler(invFor(stateDir)('p:asr', 'session-l4c'))
  const text = String(out && out.text ? out.text : out)
  const row = postOf(stateDir, 'p:asr')
  assert.ok(row.terminatedAt, `账本里必须写 terminatedAt\n回执：${text.slice(0, 200)}`)
  assert.equal(row.ownerSessionId, null, '终结的必须是空岗')
})

await kase('L4d', '/unpost 有负责人的岗 ⇒ 拒绝，且 posts.json 不变（负向命门）', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:asr': { postId: 'p:asr', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: 'session-someone' }) },
    'tixiweihu:p1': {
      postId: 'tixiweihu:p1',
      ...postShape({ name: 'system', layer: 'system', project: 'tixiweihu', ownerSessionId: 'session-l4d' }),
    },
  })
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const { defs } = makeDefs(stateDir)
  await defs.find((d) => d.name === 'unpost').handler(invFor(stateDir)('p:asr', 'session-l4d'))
  const after = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  assert.equal(after, before, '有负责人的岗被拒绝时，账本必须一个字节都不变')
  assert.ok(!postOf(stateDir, 'p:asr').terminatedAt, '不许写 terminatedAt')
})

await kase('N1', '/newpost 成功 ⇒ 真的建了会话，且回执点名会话 id（防"换心"无人发现）', async () => {
  // 体系主定位：N1 之前红在 mainOnlyDenial —— 无岗会话本来就不该开新会话（判据是对的）。
  // 所以测试要先把调用者造成主会话（bootstrap + claim），再跑 /newpost。
  // 1.0 定位（2026-11-02 晚）：第二层红在**判据读错账**——`/newpost` 读 `domains.json` 判"有没有这个岗位"，
  // 而真值在 `posts.json` ⇒ 账本里明明开了空岗，它照旧回「没有这个岗位」。命令层已改读真值。
  const stateDir = caseDir()
  seed(stateDir, {})
  const ctx = { tools: { register() {} } }
  const config = { stateDir, domainsFile: path.join(stateDir, 'domains.json') }
  const primitives = buildPostOwnerTools(ctx, config)
  const projDir = path.join(stateDir, 'p')
  fs.mkdirSync(projDir, { recursive: true })
  const agent = { id: 'session-n1', cwd: projDir, session: { header: { cwd: projDir } } }

  const b = await primitives.post.execute({ name: 'system', project: 'p', note: 'N1 bootstrap' }, { agent })
  assert.equal(b.ok, true, `bootstrap 应当成功（${b.code} ${b.message}）`)
  const c = await primitives.claim.execute({ name: 'system', project: 'p' }, { agent })
  assert.equal(c.ok, true, `认领应当成功（${c.code} ${c.message}）`)
  const t = await primitives.post.execute({ name: 'asr', project: 'p', note: 'n1-target' }, { agent })
  assert.equal(t.ok, true, `开目标岗应当成功（${t.code} ${t.message}）`)

  let createCalls = 0
  let createArgs = null
  const defs = {
    create: {
      execute: async (args) => {
        createCalls += 1
        createArgs = args
        // 与真 `create_domain_session` 的成功回执同形状（`session-factory.js` 成功分支是 `created:true`）。
        return { created: true, sessionId: 'session-new-n1', session: { id: 'session-new-n1' } }
      },
    },
  }
  const commands = buildCommandDefs(ctx, { config, defs, primitives })
  const out = await commands.find((d) => d.name === 'newpost').handler(invFor(stateDir)('p:asr', 'session-n1'))
  const text = String(out && out.text ? out.text : out)
  assert.ok(createCalls >= 1, `/newpost 必须真的去建会话（create=${createCalls}）\n回执：${text.slice(0, 240)}`)
  // 判据二：成功回执必须点名新建出来的会话 id（"建了但没说"是另一种假绿）。
  assert.ok(text.includes('session-new-n1'), `/newpost 回执要点名新会话 id\n回执：${text.slice(0, 240)}`)
  // 判据三：不许再传已废弃的 `claim:true`（1.0 建会话不记账）。
  assert.equal(createArgs && createArgs.claim, undefined, '/newpost 不许再传已废弃的 claim:true')
})

await kase('N1b', '无岗会话跑 /newpost ⇒ 必须被拒，且 create 一次都没调（负向）', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:asr': { postId: 'p:asr', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: null }) },
  })
  let createCalls = 0
  const ctx = { tools: { register() {} } }
  const config = { stateDir, domainsFile: path.join(stateDir, 'domains.json') }
  const primitives = buildPostOwnerTools(ctx, config)
  const defs = {
    create: {
      execute: async () => {
        createCalls += 1
        return { ok: true, sessionId: 'session-should-not-exist' }
      },
    },
  }
  const commands = buildCommandDefs(ctx, { config, defs, primitives })
  await commands.find((d) => d.name === 'newpost').handler(invFor(stateDir)('p:asr', 'session-nobody'))
  assert.equal(createCalls, 0, '无岗会话不许建会话（mainOnlyDenial 应当先拒）')
})

await kase('N1c', '空岗已有负责人跑 /newpost ⇒ 必须被拒，且 create 一次都没调（负向：不许按旧账再建第二条会话）', async () => {
  // 判据来源：命令层改建账后，"这个岗有没有人"必须看 `posts.json`。
  // 反向风险：若仍旧账 `domains.json`（本机那份里没有这个岗）⇒ 会再建一条会话，
  // 同一岗位出现两条"负责人"候选。这条断言就是钉这个洞。
  const stateDir = caseDir()
  seed(stateDir, {})
  const ctx = { tools: { register() {} } }
  const config = { stateDir, domainsFile: path.join(stateDir, 'domains.json') }
  const primitives = buildPostOwnerTools(ctx, config)
  const projDir = path.join(stateDir, 'p')
  fs.mkdirSync(projDir, { recursive: true })
  const agent = { id: 'session-n1c', cwd: projDir, session: { header: { cwd: projDir } } }
  // 顺序很重要：账本必须**先空**才允许开第一个 system 岗（J-bootstrap），所以先自举再开目标岗。
  const b = await primitives.post.execute({ name: 'system', project: 'p', note: 'N1c bootstrap' }, { agent })
  assert.equal(b.ok, true, `bootstrap 应当成功（${b.code} ${b.message}）`)
  const c = await primitives.claim.execute({ name: 'system', project: 'p' }, { agent })
  assert.equal(c.ok, true, `认领应当成功（${c.code} ${c.message}）`)
  const t = await primitives.post.execute({ name: 'asr', project: 'p', note: 'n1c-target' }, { agent })
  assert.equal(t.ok, true, `开目标岗应当成功（${t.code} ${t.message}）`)
  const otherAgent = { id: 'session-other-owner', cwd: projDir, session: { header: { cwd: projDir } } }
  const oc = await primitives.claim.execute({ name: 'asr', project: 'p' }, { agent: otherAgent })
  assert.equal(oc.ok, true, `另一个会话认领目标岗应当成功（${oc.code} ${oc.message}）`)

  let createCalls = 0
  const defs = {
    create: {
      execute: async () => {
        createCalls += 1
        return { created: true, sessionId: 'session-should-not-exist', session: { id: 'session-should-not-exist' } }
      },
    },
  }
  const commands = buildCommandDefs(ctx, { config, defs, primitives })
  const out = await commands.find((d) => d.name === 'newpost').handler(invFor(stateDir)('p:asr', 'session-n1c'))
  const text = String(out && out.text ? out.text : out)
  assert.equal(createCalls, 0, `有负责人的岗不许新建会话（create=${createCalls}）\n回执：${text.slice(0, 240)}`)
})

await kase('D1', '/deretire 代退役 ⇒ 账本里目标会话的岗位**真的**变空（旧写法只改旧册、回执照打成功）', async () => {
  // 判据来源：`/deretire` 以前是"删旧册 owners + 写旧墓碑"，`posts.json` 一个字节都不动。
  // 这条断言只读账本：岗的主人不是目标会话了才算数。
  const stateDir = caseDir()
  seed(stateDir, {})
  const ctx = { tools: { register() {} } }
  const config = { stateDir, domainsFile: path.join(stateDir, 'domains.json') }
  const primitives = buildPostOwnerTools(ctx, config)
  const projDir = path.join(stateDir, 'p')
  fs.mkdirSync(projDir, { recursive: true })
  const boss = { id: 'session-boss', cwd: projDir, session: { header: { cwd: projDir } } }
  assert.equal((await primitives.post.execute({ name: 'system', project: 'p', note: 'D1 bootstrap' }, { agent: boss })).ok, true)
  assert.equal((await primitives.claim.execute({ name: 'system', project: 'p' }, { agent: boss })).ok, true)
  assert.equal((await primitives.post.execute({ name: 'asr', project: 'p', note: 'd1-target' }, { agent: boss })).ok, true)
  const victim = { id: 'session-victim', cwd: projDir, session: { header: { cwd: projDir } } }
  assert.equal((await primitives.claim.execute({ name: 'asr', project: 'p' }, { agent: victim })).ok, true)
  const claimed = findPostByName(stateDir, 'asr')
  assert.equal(claimed && claimed.ownerSessionId, 'session-victim', '前置：目标会话应当占着这个岗')

  const defs = buildCommandDefs(ctx, { config, defs: {}, primitives })
  const out = await defs.find((d) => d.name === 'deretire').handler(invFor(stateDir)('session-victim 主会话测试', 'session-boss'))
  const text = String(out && out.text ? out.text : out)
  const after = findPostByName(stateDir, 'asr')
  assert.equal(after && after.ownerSessionId, null, `代退役后账本里该岗必须变空\n回执：${text.slice(0, 300)}`)
})

await kase('D2', '/retire 不再写旧账 domains.json（旧账剥离：第四个写点）', async () => {
  // 判据：旧账文件的**字节**必须一个不变。这条能变红——把 removeRegistration 加回去就红。
  const stateDir = caseDir()
  seed(stateDir, {
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-l6', since: '2026-11-01T00:00:00.000Z' }) },
  })
  const domainsFile = path.join(stateDir, 'domains.json')
  fs.writeFileSync(
    domainsFile,
    JSON.stringify(
      {
        version: 2,
        owners: { 'p:asr': { sessionId: 'session-l6', since: '2026-11-01T00:00:00.000Z' } },
        registrations: { 'p:asr': { sessionId: 'session-l6', layer: 'domain', since: '2026-11-01T00:00:00.000Z' } },
      },
      null,
      2,
    ),
    'utf8',
  )
  const before = fs.readFileSync(domainsFile, 'utf8')
  const { defs } = makeDefs(stateDir)
  const out = await defs.find((d) => d.name === 'retire').handler(invFor(stateDir)('D2 测试退役', 'session-l6'))
  const text = String(out && out.text ? out.text : out)
  assert.equal(ownerOf(stateDir, 'p:asr'), null, `退役必须真的交出账本里的岗\n回执：${text.slice(0, 300)}`)
  assert.equal(fs.readFileSync(domainsFile, 'utf8'), before, '退役不许再写旧账：domains.json 必须一个字节都不变')
})

await kase('D3', 'config.stateDir 为空串时，命令层读账本必须过 stateRoot（否则误判「账本里没有岗位」）', async () => {
  // 真机模拟抓到的缺陷（2026-11-07）：
  //   部署配置里 `stateDir` 通常是**空串**，实际目录由 `stateRoot()` 补成 `<home>/state`。
  //   原语写盘走 stateRoot 解析后的目录，命令层却有函数拿裸 `config.stateDir` 拼路径 ⇒
  //   空串时直接 return null/[] ⇒ 账本明明有行，命令回「账本里没有岗位」。
  //   真机表现：/post 开岗成功、账本里就有那一行，紧接着 /unpost 却说"没有这个岗位"。
  //
  // 判据：**不传 stateDir**（留空串），账本放到 DSH_DOMAIN_BRIDGE_HOME 默认的 state 目录。
  //   修复前：/newpost、/unpost 都会说"账本里没有岗位"；
  //   修复后：它们必须认出这个岗（这里是"已经有负责人"这条更靠后的判据）。
  const homeState = path.join(process.env.DSH_DOMAIN_BRIDGE_HOME, 'state')
  fs.mkdirSync(homeState, { recursive: true })
  seed(homeState, {
    // 操作者先得是主会话（否则会先撞权限闸，测不到"读账本"这条判据）
    'p:system': {
      postId: 'p:system',
      ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: 'session-d3-actor', since: '2026-11-01T00:00:00.000Z' }),
    },
    'p:asr': {
      postId: 'p:asr',
      ...postShape({ ownerSessionId: 'session-d3-owner', since: '2026-11-01T00:00:00.000Z' }),
    },
  })
  const ctx = { tools: { register() {} } }
  // ⚠️ 故意不给 stateDir（部署配置的真实形态就是空串/缺键）
  const config = { domainsFile: path.join(homeState, 'domains.json') }
  const primitives = buildPostOwnerTools(ctx, config)
  const defs = buildCommandDefs(ctx, { config, defs: {}, primitives })
  const inv = invFor(homeState)

  const newpostOut = textOf(await defs.find((d) => d.name === 'newpost').handler(inv('p:asr', 'session-d3-actor')))
  assert.ok(
    !newpostOut.includes('账本里没有岗位'),
    `/newpost 不许在 stateDir 为空串时误判"账本里没有岗位"\n回执：${newpostOut.slice(0, 300)}`,
  )

  // /unpost 是这条缺陷**最直接的证据**：它必须先按 key 找到那一行（resolvePostIdByKey）、
  // 再交给 terminate。修复前这里回「账本里没有岗位」；修复后必须认出它、并如实说"还有负责人"。
  const unpostOut = textOf(await defs.find((d) => d.name === 'unpost').handler(inv('p:asr', 'session-d3-actor')))
  assert.ok(
    !unpostOut.includes('账本里没有岗位'),
    `/unpost 不许在 stateDir 为空串时误判"账本里没有岗位"\n回执：${unpostOut.slice(0, 300)}`,
  )
  assert.ok(
    unpostOut.includes('负责人') || unpostOut.includes('post-staffed'),
    `/unpost 应当认出这个岗**有负责人**（说明它真的读到了账本那一行）\n回执：${unpostOut.slice(0, 300)}`,
  )
})

if (process.env.KEEP_TMP !== '1') {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}
if (failures.length) {
  console.log('')
  for (const item of failures) console.log(`${item.id} ${item.title}\n  ${item.message}`)
}
console.log(`[command-ledger] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
