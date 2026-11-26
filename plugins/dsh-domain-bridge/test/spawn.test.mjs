/**
 * 「建会话 + 代认领」那一批入口**已移出公开版**（2026-11-15，1.0 首批用户裁定）。
 *
 * 本文件原来钉的是 `/spawn`（建会话 + 真代认领）与它的别名 `/newpost`，共 18 条用例。
 * 这两条命令**函数都没了**（不是"忘了注册"），所以旧的"回执/账本等价"判据没有可测对象。
 * 按纪律：**不整文件删**，把能力分成两层，留下还能钉的部分——
 *
 *   (a) 命令面：`buildCommandDefs` 里没有 spawn / newpost，也没有任何"建会话"命令；
 *   (b) **原语级保证**（旧文件真正在保护的东西，与命令生死无关）：只有空岗能认领、有主不能认领、
 *       一个会话最多一个岗、代认领给离线会话成立、拒绝路径零写盘；
 *   (c) 建会话能力**仍在（但只在工具面）**：`create_domain_session` 只建会话、**不再顺手认领**
 *       （1.0 把 schema 里的 `claim` / `allowExistingOwner` / `retire` 三个键删了）。
 *       ——这条对应旧文件第 ③ 步"建完再认领"的语义：能力还在，但不再是同一步。
 *
 * 判据纪律（沿用旧文件）：**只看账本，不看回执里的词**；拒绝路径账本一个字节都不变。
 * 用假件：假 ctx、临时 `DSH_DOMAIN_BRIDGE_HOME`。**绝不碰真实 `~/.dsh/dsh-domain-bridge`**。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { buildCommandDefs, COMMAND_NAMES } from '../lib/adapters/dsh/commands.js'
import { buildCreateSessionTool } from '../lib/adapters/dsh/session-factory.js'
import { claimPost } from '../lib/core/primitives.js'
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
function postsBytes(stateDir) {
  return fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
}
/** 假 ctx：agents 故意「一个活 Agent 都没有」（离线场景就是这样）。 */
function fakeCtx() {
  const agents = { get: () => null, roots: () => [], list: () => [] }
  return { get: (name) => (name === 'agents' ? agents : undefined), agents, tools: { register() {} } }
}
/** 主会话（`session-boss`）持体系主岗 + 一个空岗 —— 旧文件的夹具形状，原语层照用。 */
function seedBoss() {
  return {
    'p:system': {
      postId: 'p:system',
      ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: 'session-boss', since: '2026-11-01T00:00:00.000Z' }),
    },
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: null }) },
  }
}

// ── (a) 命令面：spawn / newpost 已不在公开版（不是"忘了注册"）
await kase('N1', 'command surface: buildCommandDefs 里没有 spawn / newpost，也没有任何建会话命令', async () => {
  const { config } = caseDir()
  const ctx = fakeCtx()
  const prims = buildPostOwnerTools(ctx, config)
  const defs = buildCommandDefs(ctx, { config, prims, primitives: prims, defs: {} })
  const names = defs.map((d) => d.name)
  assert.equal(
    names.join('/'),
    COMMAND_NAMES.join('/'),
    `命令表必须与 COMMAND_NAMES 同答（实际 ${names.join('/')}）`,
  )
  for (const gone of ['spawn', 'newpost']) {
    assert.equal(names.includes(gone), false, `/${gone} 已移出公开版（函数都删了），命令表里不许再有它`)
  }
  // "建会话"这条能力没有独立命令入口：`/handoff <岗位> --to new` 是唯一的新建接任路径，
  // 它的会话创建发生在换任编排里（`create_domain_session`），不是一个可单独调用的斜杠命令。
  for (const maybe of ['create', 'session', 'new-session', 'newpost', 'spawn']) {
    assert.equal(names.includes(maybe), false, `命令表里不许出现建会话入口 /${maybe}`)
  }
  assert.equal(names.length, 10, `公开命令面恰好九条（实际 ${names.length}：${names.join('/')}）`)
})

// ── (b) 原语级保证①：只有空岗能认领；认领之后 owner 就是目标会话（旧 S1/S8 的等价判据）
await kase('N2', '空岗认领 ⇒ posts.json 里 ownerSessionId ＝ 目标会话 id（唯一成功判据）', async () => {
  const { stateDir } = caseDir()
  seed(stateDir, seedBoss())
  const out = claimPost(stateDir, { postId: 'p:asr', actorSessionId: 'session-new-1', operationId: 'op-n2' })
  assert.equal(out.ok, true, `空岗认领应成功（实际：${out.message}）`)
  const row = postOf(stateDir, 'p:asr')
  assert.equal(row.ownerSessionId, 'session-new-1', '账本 ownerSessionId 必须等于认领会话 id')
  assert.equal(row.revision, 2, '认领一次 revision 恰好 +1')
  const hist = (row.history || []).at(-1)
  assert.equal(hist && hist.sessionId, 'session-new-1', 'history 最后一条记在目标会话名下')
  assert.equal(hist && hist.reason, 'claim', 'history 的 reason 必须是 claim')
})

// ── (b) 原语级保证②：有主岗位不能认领（旧 S2 的等价判据：拒绝 + 账本零字节变化）
await kase('N3', '有主岗位 ⇒ 拒绝认领，账本一个字节都不变', async () => {
  const { stateDir } = caseDir()
  const posts = seedBoss()
  posts['p:asr'] = { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-holder' }) }
  seed(stateDir, posts)
  const before = postsBytes(stateDir)
  const out = claimPost(stateDir, { postId: 'p:asr', actorSessionId: 'session-other', operationId: 'op-n3' })
  assert.equal(out.ok, false, '有主的岗不许再认领')
  assert.equal(out.code, 'POST_ALREADY_OCCUPIED', '拒绝码 POST_ALREADY_OCCUPIED')
  assert.equal(out.detail.reason, 'occupied', '理由 occupied')
  assert.equal(postsBytes(stateDir), before, '拒绝路径账本必须一个字节都不变')
})

// ── (b) 原语级保证③：岗位不存在 ⇒ 拒绝（旧 S3 的等价判据）
await kase('N4', '岗位不存在 ⇒ 拒绝认领且零写盘（旧 /spawn 的"路径不存在"那一格）', async () => {
  const { stateDir } = caseDir()
  seed(stateDir, seedBoss())
  const before = postsBytes(stateDir)
  const out = claimPost(stateDir, { postId: 'p:ghost', actorSessionId: 'session-x', operationId: 'op-n4' })
  assert.equal(out.ok, false, '不存在的岗必须拒绝')
  assert.equal(out.code, 'POST_NOT_FOUND', '拒绝码 POST_NOT_FOUND')
  assert.equal(postsBytes(stateDir), before, '拒绝路径账本零变化')
})

// ── (b) 原语级保证④：一个会话最多一个岗（公理二；旧文件用 /spawn 建的会话验过一次）
await kase('N5', '一个会话最多一个岗：已持岗的会话再认领第二个空岗 ⇒ 拒绝且账本零变化', async () => {
  const { stateDir } = caseDir()
  const posts = seedBoss()
  posts['p:other'] = { postId: 'p:other', ...postShape({ name: 'other', ownerSessionId: null }) }
  seed(stateDir, posts)
  const first = claimPost(stateDir, { postId: 'p:asr', actorSessionId: 'session-one', operationId: 'op-n5a' })
  assert.equal(first.ok, true, '先认领第一个空岗')
  const before = postsBytes(stateDir)
  const second = claimPost(stateDir, { postId: 'p:other', actorSessionId: 'session-one', operationId: 'op-n5b' })
  assert.equal(second.ok, false, '已持岗的会话不许再认领第二个岗')
  assert.equal(second.code, 'SESSION_ALREADY_ASSIGNED', '拒绝码 SESSION_ALREADY_ASSIGNED')
  assert.equal(second.detail.heldPostId, 'p:asr', '回执指出它现在占着哪个岗')
  assert.equal(postsBytes(stateDir), before, '拒绝路径账本零变化')
})

// ── (b) 原语级保证⑤：代认领给**离线**会话成立（旧 D1a 的全部意义：不因"没有活 Agent"被拒）
await kase('N6', '代认领给离线会话 ⇒ 成功，owner 是那条离线会话（不看它现在有没有活 Agent）', async () => {
  const { stateDir } = caseDir()
  seed(stateDir, seedBoss())
  const out = claimPost(stateDir, {
    postId: 'p:asr',
    targetSessionId: 'session-offline',
    actorSessionId: 'session-boss',
    operationId: 'op-n6',
  })
  assert.equal(out.ok, true, `离线代认领必须成功（实际：${out.message}）`)
  const row = postOf(stateDir, 'p:asr')
  assert.equal(row.ownerSessionId, 'session-offline', 'owner 必须等于目标会话（离线也接受）')
  assert.equal(row.by, 'session-boss', 'by 记发起者（代认领不是"认给自己"）')
  const hist = (row.history || []).at(-1)
  assert.equal(hist && hist.to, 'session-offline', 'history 的 to 是目标会话')
  assert.equal(hist && hist.from, null, 'claim 的 from 必须是 null')
})

// ── (c) 建会话能力仍在工具面，但**不再顺手认领**（旧 /spawn 第 ③ 步已从 schema 删除）
await kase('N7', 'create_domain_session：只建会话，schema 里没有 claim / allowExistingOwner / retire', async () => {
  const { config } = caseDir()
  const tool = buildCreateSessionTool(fakeCtx(), config)
  assert.ok(tool && tool.name === 'create_domain_session', 'create_domain_session 必须仍在工具面（建会话能力没被删）')
  const props = (tool.parameters && tool.parameters.properties) || {}
  for (const gone of ['claim', 'allowExistingOwner', 'retire']) {
    assert.equal(Object.prototype.hasOwnProperty.call(props, gone), false, `schema 里不许再留 ${gone}（建会话不认领、不接手、不退役）`)
  }
  assert.equal(Object.prototype.hasOwnProperty.call(props, 'domain'), true, 'domain 仍是必填参数（工具仍在）')
  // 机械证据：没有 domain 时它在**建会话之前**就返回，不碰账本、不碰宿主
  const out = await tool.execute({ domain: '' }, { agent: { id: 'session-boss' } })
  assert.equal(out && out.created, false, '缺 domain ⇒ created:false（不猜岗位）')
  assert.equal(out.reason, 'missing-domain', `reason 必须是 missing-domain（实际 ${out && out.reason}）`)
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
  console.log('--- 失败明细 ---')
  for (const item of failures) console.log(`${item.id} ${item.title}\n  ${item.message}`)
}
console.log(`[spawn] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
