/**
 * 「断账」专项（T16a-1）：`send` 的**岗位 → 负责人**解析改以 `posts.json` 为唯一真值。
 *
 * 为什么单开一个套件（体系主 2026-11-02 点名的洞）：
 *   1.0 的 `claim` 只写 `posts.json`，**不写声明册**（primitives.js 里对 declarations/registrations 零命中）。
 *   而保留下来的 11 个工具里，`send` 的解析一直活在声明册上（bridge.js 里它是旧 `send_to_domain` 剥了 force 的壳）。
 *   于是出现一个**今天就已经存在**的洞：用 1.0 `claim` 认领的会话不会出现在声明册里，`send(项目:岗位)` 找不到人。
 *   断账（create_domain_session 不再写旧账）只会把这个洞扩大 —— 所以这一刀必须同时把 `send` 的解析搬过来。
 *
 * 这一套件钉住「账本裁决」的六种答案，且每一种都**不许猜人**：
 *   ① 有负责人且在线 ⇒ 投给他（matchedBy='ledger'）
 *   ② 空岗        ⇒ post-vacant（不投、不按索引标注找人）
 *   ③ 已终结      ⇒ post-terminated
 *   ④ 账本查不到  ⇒ post-not-found（**绝不**退回 index-label 猜人）
 *   ⑤ 裸名跨项目  ⇒ ambiguous-post + candidates
 *   ⑥ 有负责人但离线 ⇒ ledger-owner-offline（不挑索引标注的人顶上）
 * 另外三条回归：会话 id 直投优先、账本不存在 ⇒ post-not-found（不再退索引标注猜人）、
 * 账本读不懂 ⇒ ledger-unreadable（fail-closed：不猜人，也不许说成"这个岗位不存在"）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildSendTool } from '../lib/adapters/dsh/messaging.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-send-ledger-'))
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
function ok(cond, message) {
  assert.ok(cond, message)
}
function eq(actual, expected, message) {
  assert.deepEqual(actual, expected, message)
}

let seq = 0
function freshConfig(overrides = {}) {
  const dir = path.join(ROOT, `case-${++seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return {
    home: process.env.DSH_DOMAIN_BRIDGE_HOME,
    indexFile: path.join(dir, 'idx.json'), // 不存在 ⇒ 空索引
    domainsFile: path.join(dir, 'domains.json'), // 不存在 ⇒ 空声明册
    stateDir: path.join(dir, 'state'),
    ownerCli: '',
    securityLog: false,
    ...overrides,
  }
}
const postShape = (overrides = {}) => ({
  name: 'demo',
  layer: 'domain',
  project: 'p',
  ownerSessionId: null,
  since: null,
  by: null,
  note: '',
  createdAt: '2026-11-01T00:00:00.000Z',
  createdBy: 'session-seed',
  revision: 1,
  lastOperationId: null,
  pendingHandoff: null,
  meta: {},
  history: [],
  terminatedAt: null,
  terminatedBy: null,
  terminateNote: null,
  ...overrides,
})
function seedPosts(config, posts) {
  fs.mkdirSync(config.stateDir, { recursive: true })
  const book = { schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 20 }, posts }
  fs.writeFileSync(path.join(config.stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
}
/** 索引标注：「会话 id → 域」的旧映射；用来证明 1.0 不再拿它猜人。 */
function seedIndex(config, rows) {
  fs.mkdirSync(path.dirname(config.indexFile), { recursive: true })
  fs.writeFileSync(
    config.indexFile,
    JSON.stringify({ generatedAt: new Date().toISOString(), missions: rows }, null, 2),
    'utf8',
  )
}
/** 假会话：带上 id / cwd / 三个投递方法，收到就记进 sent。 */
function makeAgent(id, options = {}) {
  const sent = []
  const agent = { id, session: { header: { cwd: options.cwd ?? 'D:/proj' } }, sent }
  for (const mode of ['followup', 'steer', 'inject']) {
    agent[mode] = (payload) => {
      sent.push({ mode, payload })
      return { ok: true }
    }
  }
  return agent
}
/**
 * 假 ctx。`options` 可给：
 *   · `resume`：实现 `ctx.agents.resume({resumeSessionId})`（1.0 A 案的自动拉活要它）；
 *   · `defaultModel`：给 `ctx.agentDefaultModel.currentSelection()`（接线取源的第一条）。
 */
function ctxWith(agents, options = {}) {
  const resumeCalls = []
  const ctx = {
    tools: { register() {} },
    agents: {
      list: () => agents,
      get: (id) => agents.find((agent) => agent.id === id) || null,
      roots: () => agents,
    },
  }
  if (options.resume === 'live') {
    // 真机行为：resume 之后这条会话就"活"了（随后 agents.get 拿得到它）。
    ctx.agents.resume = async (request) => {
      resumeCalls.push(request)
      if (!agents.some((agent) => agent.id === request.resumeSessionId)) agents.push(makeAgent(request.resumeSessionId))
    }
  } else if (options.resume === 'missing') {
    // 会话不存在/存档不可恢复：宿主抛错。
    ctx.agents.resume = async (request) => {
      resumeCalls.push(request)
      throw new Error(`session ${request.resumeSessionId} not found`)
    }
  }
  if (options.defaultModel) {
    ctx.agentDefaultModel = { currentSelection: () => options.defaultModel }
  }
  ctx.__resumeCalls = resumeCalls
  return ctx
}
/** 要同时拿到 ctx（看 resume 调用次数）时用它。 */
async function sendFull(config, agents, args, sender, options = {}) {
  const ctx = ctxWith(agents, options)
  const definition = buildSendTool(ctx, config)
  const exec = { agent: sender ?? agents[0] ?? makeAgent('session-sender') }
  const out = await definition.execute(args, exec)
  return { out, ctx }
}
async function send(config, agents, args, sender) {
  return (await sendFull(config, agents, args, sender)).out
}

// ---------------------------------------------------------------- A. 账本裁决：有主且在线

await kase('A1', '只经 1.0 claim 得岗（声明册里根本没有）⇒ send 仍能解析并投递', async () => {
  const config = freshConfig()
  const owner = makeAgent('session-owner-1')
  // 关键：**不写 domains.json**（模拟"只经 claim 得岗"），只有账本。
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: owner.id, since: '2026-11-02T00:00:00.000Z' }) } })
  const out = await send(config, [owner], { target: 'p:asr', message: 'hello' })
  eq(out.delivered, true, '只经 claim 得岗的会话必须收得到（这正是断账要修的洞）')
  eq(out.matchedBy, 'ledger', '解析来源必须是账本（matchedBy=ledger）')
  eq(owner.sent.length, 1, '真的投出去了一条')
  eq(out.post.postId, 'p:p1', '回执要带岗位形状')
})

await kase('A2', '裸名也能解析（项目内唯一时）', async () => {
  const config = freshConfig()
  const owner = makeAgent('session-owner-2')
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: owner.id }) } })
  const out = await send(config, [owner], { target: 'asr', message: 'hi' })
  eq(out.delivered, true, '裸名唯一时必须能解析')
  eq(out.matchedBy, 'ledger')
})

await kase('A3', '完整 postId（p:p1）直查', async () => {
  const config = freshConfig()
  const owner = makeAgent('session-owner-3')
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: owner.id }) } })
  const out = await send(config, [owner], { target: 'p:p1', message: 'hi' })
  eq(out.delivered, true, 'postId 精确匹配必须优先')
  eq(out.matchedBy, 'ledger')
})

// ---------------------------------------------------------------- B. 账本裁决：空岗 / 终结

await kase('B1', '空岗 ⇒ post-vacant，不投、也不按索引标注找人', async () => {
  const config = freshConfig()
  // 故意放一个"索引标注写着 asr"的在线会话：旧兜底会投给他，新口径**不许**。
  const bystander = makeAgent('session-bystander')
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: null }) } })
  const out = await send(config, [bystander], { target: 'p:asr', message: 'hi' })
  eq(out.delivered, false, '空岗不能投')
  eq(out.reason, 'post-vacant', '理由必须是 post-vacant')
  eq(bystander.sent.length, 0, '不许把消息甩给"看起来像这个岗位"的在线会话')
  eq(out.post.state, 'vacant', '回执要报出岗位是空岗')
})

await kase('B2', '已终结 ⇒ post-terminated（墓碑不再收消息）', async () => {
  const config = freshConfig()
  const ghost = makeAgent('session-ghost')
  seedPosts(config, {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', terminatedAt: '2026-11-01T00:00:00.000Z', terminatedBy: 'session-sys' }) },
  })
  const out = await send(config, [ghost], { target: 'p:asr', message: 'hi' })
  eq(out.delivered, false)
  eq(out.reason, 'post-terminated')
  eq(out.post.state, 'terminated', '回执要报 terminated')
  eq(ghost.sent.length, 0)
})

// ---------------------------------------------------------------- C. 账本裁决：查不到 / 重名

await kase('C1', '账本里没有该岗位、声明册也没有 ⇒ post-not-found（**绝不**退回 index-label 猜人）', async () => {
  const config = freshConfig()
  seedPosts(config, {})
  const labeld = makeAgent('session-labeled')
  // 索引标注**明确写着**这个会话是 asr：旧兜底会投给他，1.0 **不许**。
  seedIndex(config, [{ sessionId: labeld.id, domain: 'asr' }])
  const out = await send(config, [labeld], { target: 'p:asr', message: 'hi' })
  eq(out.delivered, false, '账本没有这个岗位就不投')
  eq(out.reason, 'post-not-found', '必须是 post-not-found，而不是 index-label 猜人')
  eq(labeld.sent.length, 0, '不许按索引标注挑人')
})

await kase('C2', '裸名跨项目重名 ⇒ ambiguous-post + candidates（不替人挑）', async () => {
  const config = freshConfig()
  const a = makeAgent('session-a')
  const b = makeAgent('session-b')
  seedPosts(config, {
    'p1:asr': { postId: 'p1:asr', ...postShape({ name: 'asr', project: 'p1', ownerSessionId: a.id }) },
    'p2:asr': { postId: 'p2:asr', ...postShape({ name: 'asr', project: 'p2', ownerSessionId: b.id }) },
  })
  const out = await send(config, [a, b], { target: 'asr', message: 'hi' })
  eq(out.delivered, false)
  eq(out.reason, 'ambiguous-post')
  eq(Array.isArray(out.onlineTopLevel), true, '要给出候选')
  eq(a.sent.length + b.sent.length, 0, '两个都不许投')
})

// ---------------------------------------------------------------- D. 有主但离线

await kase('D1', 'autoWake:false ⇒ 逐字回到 ledger-owner-offline（不挑索引标注的人顶上）', async () => {
  const config = freshConfig()
  const other = makeAgent('session-other')
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: 'session-gone' }) } })
  const out = await send(config, [other], { target: 'p:asr', message: 'hi', autoWake: false })
  eq(out.delivered, false)
  eq(out.reason, 'ledger-owner-offline', '关掉自动拉活后，行为与本刀之前逐字一致')
  eq(out.post.ownerSessionId, 'session-gone', '要报出账本里的负责人，让人知道该等谁')
  eq(other.sent.length, 0)
})

// ------------------------------------------------- 1.0 A 案：自动拉活（用户拍板）
// 语义：**岗位有主但负责人离线** ⇒ 默认先拉活再投（不抢焦点）；失败如实报，不许报成已投递。

await kase('W1', 'A 案：有主 + 离线 ⇒ 先拉活再投，woke.ok/delivered/matchedBy 都对', async () => {
  const config = freshConfig()
  const bystander = makeAgent('session-bystander')
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: 'session-sleeping' }) } })
  const { out, ctx } = await sendFull(config, [bystander], { target: 'p:asr', message: 'hi' }, undefined, {
    resume: 'live',
    defaultModel: { provider: 'prov', model: 'mod' },
  })
  eq(out.delivered, true, '拉活成功后必须真的投出去')
  eq(out.matchedBy, 'ledger', '仍然是账本裁决')
  eq(out.woke.attempted, true, '回执必须报出拉活这件事')
  eq(out.woke.ok, true)
  eq(out.woke.liveBefore, false, '拉活前它确实不在线')
  eq(out.woke.liveAfter, true, '拉活后它在线了')
  eq(ctx.__resumeCalls.length, 1, '只拉了一次（不重复拉）')
  eq(ctx.__resumeCalls[0].resumeSessionId, 'session-sleeping', '拉的是账本里的那个负责人')
  ok(String(out.woke.via || '').includes('ledger-owner'), 'via 要标明这次是"账本负责人"驱动的拉活')
})

await kase('W2', 'A 案：autoWake:false ⇒ 一次 resume 都不调', async () => {
  const config = freshConfig()
  const bystander = makeAgent('session-bystander')
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: 'session-sleeping' }) } })
  const { out, ctx } = await sendFull(config, [bystander], { target: 'p:asr', message: 'hi', autoWake: false }, undefined, {
    resume: 'live',
    defaultModel: { provider: 'prov', model: 'mod' },
  })
  eq(out.delivered, false)
  eq(out.reason, 'ledger-owner-offline')
  eq(ctx.__resumeCalls.length, 0, '关掉开关就不许拉活')
})

await kase('W3', 'A 案：取不到接线 ⇒ ok:false + no-wake-wiring，**且 delivered 不得为 true**', async () => {
  const config = freshConfig()
  const bystander = makeAgent('session-bystander')
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: 'session-sleeping' }) } })
  // 不给 defaultModel（接线取源为空）⇒ 安全门拒绝裸拉。
  const { out, ctx } = await sendFull(config, [bystander], { target: 'p:asr', message: 'hi' }, undefined, { resume: 'live' })
  eq(out.delivered, false, '拉不起来就不许说投递成功')
  eq(out.reason, 'no-wake-wiring')
  eq(out.woke.ok, false)
  eq(ctx.__resumeCalls.length, 0, '拼不出 provider/model ⇒ 一次都不许裸拉')
})

await kase('W4', 'A 案：拉活成功但**绝不**写 ui-open（不许抢焦点）', async () => {
  const config = freshConfig()
  const bystander = makeAgent('session-bystander')
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: 'session-sleeping' }) } })
  const uiOpenFile = path.join(String(config.stateDir), 'ui-open.json')
  const { out } = await sendFull(config, [bystander], { target: 'p:asr', message: 'hi' }, undefined, {
    resume: 'live',
    defaultModel: { provider: 'prov', model: 'mod' },
  })
  eq(out.delivered, true)
  eq(fs.existsSync(uiOpenFile), false, 'A 案只拉活、不切前台：ui-open.json 一个字节都不许写')
})

await kase('W5', 'A 案：拉活失败（会话不存在）⇒ 如实报错，不许报成已投递', async () => {
  const config = freshConfig()
  const bystander = makeAgent('session-bystander')
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: 'session-gone' }) } })
  const { out } = await sendFull(config, [bystander], { target: 'p:asr', message: 'hi' }, undefined, {
    resume: 'missing',
    defaultModel: { provider: 'prov', model: 'mod' },
  })
  eq(out.delivered, false)
  ok(out.reason !== 'ledger-owner-offline', '不能静默退回"离线不排队"，要说出真实原因')
  eq(out.woke.ok, false)
  ok(Boolean(out.woke.error) || Boolean(out.woke.reason), '失败原因要带出来')
})

await kase('W6', 'A 案：显式 wake=probe 时**不许**插一手自动拉活（probe 的承诺是不投递）', async () => {
  const config = freshConfig()
  const bystander = makeAgent('session-bystander')
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: 'session-sleeping' }) } })
  const { out, ctx } = await sendFull(config, [bystander], { target: 'p:asr', message: 'hi', wake: 'probe' }, undefined, {
    resume: 'live',
    defaultModel: { provider: 'prov', model: 'mod' },
  })
  eq(out.delivered, false, 'probe 永远不投递')
  eq(ctx.__resumeCalls.length, 0, '自动拉活只该在 wake 未指定时发生')
})

// ---------------------------------------------------------------- E. 回归：直投与过渡窗口

await kase('E1', '会话 id 直投优先于账本（哪怕那条会话名下没有岗位）', async () => {
  const config = freshConfig()
  const free = makeAgent('session-free')
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: null }) } })
  const out = await send(config, [free], { target: 'session-free', message: 'hi' })
  eq(out.delivered, true, '按会话 id 直投必须照旧可用')
  eq(out.matchedBy, 'session-id')
})

await kase('E2', '账本不存在 ⇒ post-not-found（不再退回索引标注猜人）', async () => {
  // 1.0（T17 收尾）改口径：账本是**唯一**真值，所以"账本不存在"等于"账本里没有这个岗位" ⇒ 如实报
  // post-not-found，**不再**退回 0.8 的 index-label 兜底（那正是本刀要删的那条"猜人"路径）。
  const config = freshConfig()
  const labeld = makeAgent('session-labeled-2')
  seedIndex(config, [{ sessionId: labeld.id, domain: 'asr' }])
  // 不写 posts.json
  const out = await send(config, [labeld], { target: 'asr', message: 'hi' })
  eq(out.delivered, false, '没有账本就不投（不按索引标注猜人）')
  eq(out.reason, 'post-not-found', '必须如实报"账本里没有这个岗位"')
  eq(labeld.sent.length, 0, '索引标注写着 asr 也不许投')
})

await kase('E3', '账本读不懂 ⇒ ledger-unreadable（fail-closed，不猜人、也不假装"岗位不存在"）', async () => {
  // 旧口径：账本坏了就退回旧路径（index-label）。1.0 的解析只认账本 ⇒ 读不懂时**不知道岗位归谁**，
  // 答案只能是 fail-closed（不投递），而且理由必须与"这个岗位不存在"分开——两者排障方向完全不同。
  const config = freshConfig()
  fs.mkdirSync(config.stateDir, { recursive: true })
  fs.writeFileSync(path.join(config.stateDir, 'posts.json'), '{ this is not json', 'utf8')
  const labeld = makeAgent('session-labeled-3')
  seedIndex(config, [{ sessionId: labeld.id, domain: 'asr' }])
  const out = await send(config, [labeld], { target: 'asr', message: 'hi' })
  eq(out.delivered, false, '账本读不懂 ⇒ 不做所有权判断、不投递')
  eq(out.reason, 'ledger-unreadable', '理由必须是 ledger-unreadable（fail-closed）')
  eq(labeld.sent.length, 0, '不许按索引标注猜一个人顶上')
  ok(out.reason !== 'post-not-found', '不许把"账本坏了"说成"岗位不存在"')
})

await kase('E4', '给**离线会话 id** 投递 ⇒ 报"不在线"，不许误报成"岗位不存在"', async () => {
  // 2026-11-02 真机踩到的坑：账本裁决接管后，一个 session-id 形态的 target 被拿去查岗位，
  // 必然 miss ⇒ 回成 post-not-found + "请先 post 开岗"，把"这人不在线"说成"没这个岗位"，完全误导。
  const config = freshConfig()
  const owner = makeAgent('session-owner-9')
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: owner.id }) } })
  const out = await send(config, [owner], { target: 'session-this-one-is-offline', message: 'hi' })
  eq(out.delivered, false, '离线目标不该投出去')
  for (const wrong of ['post-not-found', 'post-vacant', 'post-terminated', 'ambiguous-post']) {
    ok(out.reason !== wrong, `会话 id 的落空理由不该是 ${wrong}（实际 ${out.reason}）`)
  }
  eq(out.reason, 'unreachable', '应当报"这个会话/岗位当前没有在线窗口"')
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
console.log(`[send-ledger] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
