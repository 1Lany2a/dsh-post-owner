/**
 * 命令层「注册路径」这条钉子的**新形状**（2026-11-15，1.0 首批用户裁定）。
 *
 * 历史：本文件原来钉的是 `/register system` / `/register project` 两条路径（2026-11-03 抓到
 * `claimViaPrimitive()` 里 `prims is not defined` 的 ReferenceError，导致命令回执
 * 「claim 原语不可用（插件未完整加载）」）。**`/register` 已从公开版删除**（函数都没了），
 * 所以那条路径的"能不能跑通"已经不是可测对象。
 *
 * 判据换成"新契约下等价的东西"，**不是删掉护栏**：
 *   ① 公开命令面恰好六条：status / post / claim / handoff / exit / terminate（`COMMAND_NAMES`
 *      与 `buildCommandDefs` 必须同答，别再各写一份）；
 *   ② 与旧 `/register` 同一类风险（"命令 handler 没真的调到原语、只回一句不可用"）现在由
 *      `/claim` 承担：**跑 `/claim` 之后必须能从 posts.json 里读到 ownerSessionId ＝ 调用者**
 *      —— 只看账本，不看回执里的词；
 *   ③ `/register`（以及另外八个旧入口）**不在命令表里**：用 `buildCommandDefs` 断言，
 *      而不是断言"文档里没写"。
 *
 * 另外顺手把六条命令真的各跑一遍（除 status 外的写命令都读账本对账），因为这条文件的
 * 原始意义就是"命令层到底有没有真的通到原语"。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCommandDefs, COMMAND_NAMES } from '../lib/adapters/dsh/commands.js'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { readBook } from '../lib/core/posts.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-register-path-'))
process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(ROOT, 'home')
fs.mkdirSync(process.env.DSH_DOMAIN_BRIDGE_HOME, { recursive: true })
const stateDir = path.join(ROOT, 'state')
const projectDir = path.join(ROOT, 'demo')
fs.mkdirSync(projectDir, { recursive: true })
fs.mkdirSync(stateDir, { recursive: true })

/** 夹具：一本只有一个体系主岗（session-boot 持有）的账 —— 让写命令有权限可走。 */
const postShape = (o = {}) => ({
  name: 'system',
  layer: 'system',
  project: 'p',
  ownerSessionId: null,
  since: null,
  by: null,
  note: '',
  createdAt: '2026-11-01T00:00:00.000Z',
  createdBy: 'session-found',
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
fs.writeFileSync(
  path.join(stateDir, 'posts.json'),
  JSON.stringify(
    {
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      seq: { p: 2 },
      posts: {
        'p:p1': { postId: 'p:p1', ...postShape({ ownerSessionId: 'session-boot', since: '2026-11-01T00:00:00.000Z' }) },
      },
    },
    null,
    2,
  ),
  'utf8',
)

const config = {
  home: process.env.DSH_DOMAIN_BRIDGE_HOME,
  stateDir,
  indexFile: path.join(ROOT, 'registry.json'),
  domainsFile: path.join(ROOT, 'domains.json'),
}
/** 假 ctx：在线会话只有 session-next 一条（`/handoff --to` 的"宿主证据"）。 */
const liveAgents = new Map()
const ctx = {
  get: (name) => (name === 'agents' ? { get: (id) => liveAgents.get(id) || null, roots: () => [...liveAgents.values()], list: () => [] } : undefined),
  agents: { get: (id) => liveAgents.get(id) || null, roots: () => [...liveAgents.values()], list: () => [] },
}
const prims = buildPostOwnerTools(ctx, config)
const defs = buildCommandDefs(ctx, { primitives: prims, prims, config, defs: {}, runInitialize: async () => ({ ok: true }) })

let passed = 0
const fails = []
function ok(cond, message) {
  if (cond) passed += 1
  else {
    fails.push(message)
    console.log(`[FAIL] ${message}`)
  }
}

/** 假 Agent：只带 id + session.header.cwd（真机形状——agent 上没有 cwd 字段）。 */
const agentFor = (id) => ({ id, session: { header: { cwd: projectDir } } })
const postOf = (postId) => (readBook(stateDir).book.posts || {})[postId] || null
const postsOf = () => Object.values(readBook(stateDir).book.posts || {})
const postByName = (name) => postsOf().find((row) => row.name === name && !row.terminatedAt) || null

async function run(name, rawInput, agent) {
  const definition = defs.find((d) => d.name === name)
  assert.ok(definition, `命令 /${name} 必须存在（命令面：${defs.map((d) => d.name).join('/')}）`)
  return definition.handler({ agent, rawInput, args: rawInput ? rawInput.split(/\s+/) : [] })
}
const textOf = (r) => String((r && r.text) || '')

// ① 公开命令面恰好十条，且 COMMAND_NAMES 与 buildCommandDefs 同答
// 2026-11-16（B6/B1）：在首批六条之外加了 `/context`（读岗位正文）、`/project`（材料确认与补缺）、
// `/duty`（显式职责维护）。三条都是新契约的入口，旧入口仍在下面这张"不许出现"的名单里。
// 2026-11-17（V31）：加 `/desk`——岗位台的会话授权票入口（不是账本写命令，权限判定仍在原语里）。
{
  const names = defs.map((d) => d.name)
  ok(JSON.stringify(names) === JSON.stringify(COMMAND_NAMES), `/buildCommandDefs 必须与 COMMAND_NAMES 一致（实际 ${names.join('/')}）`)
  ok(
    JSON.stringify(COMMAND_NAMES) ===
      JSON.stringify(['desk', 'status', 'context', 'project', 'post', 'claim', 'duty', 'handoff', 'exit', 'terminate']),
    `公开命令面必须与 COMMAND_NAMES 逐字相同（实际 ${COMMAND_NAMES.join('/')}）`,
  )
  ok(names.length === 10, `命令表恰好 10 条（实际 ${names.length}）`)

  // ③ 九个旧入口已从公开版移除（函数都没了）：命令表里一个都不许出现
  for (const gone of ['register', 'initialize', 'retire', 'release', 'transfer', 'unpost', 'spawn', 'newpost', 'deretire']) {
    ok(!names.includes(gone), `旧命令 /${gone} 不许再出现在命令表里`)
  }
  ok(!names.includes('register'), '/register 不在命令表里（本文件的旧测法已随入口下线）')
}

// ② `/claim` 必须真的把 owner 写成调用者（读 posts.json，不看回执）
{
  liveAgents.set('session-boot', agentFor('session-boot'))
  const opened = await run('post', 'p:docs --note 文档岗', agentFor('session-boot'))
  ok(opened && opened.kind === 'success', `/post 应成功（实际：${textOf(opened)}）`)
  const row = postByName('docs')
  ok(row && row.ownerSessionId === null, '/post 开的是空岗（ownerSessionId=null）')

  const claimed = await run('claim', 'p:docs', agentFor('session-clerk'))
  ok(claimed && claimed.kind === 'success', `/claim 应成功（实际：${textOf(claimed)}）`)
  ok(!/prims is not defined|不可用（插件未完整加载）/.test(textOf(claimed)), `/claim 不许回"原语不可用"：${textOf(claimed)}`)
  const claimedRow = postByName('docs')
  ok(claimedRow && claimedRow.ownerSessionId === 'session-clerk', `/claim 之后账本 ownerSessionId 必须是调用者（实际 ${claimedRow && claimedRow.ownerSessionId}）`)
}

// ①（续）只读 /status：真的读出当前任职
{
  const status = await run('status', '', agentFor('session-clerk'))
  ok(status && status.kind === 'success', `/status 应成功（实际：${textOf(status)}）`)
  ok(textOf(status).includes('p:p2'), `/status 回执必须点名会话持有的岗位（实际：${textOf(status).slice(0, 200)}）`)
}

// ①（续）/handoff：交给一条宿主已知的会话，账本对账
{
  liveAgents.set('session-next', agentFor('session-next'))
  const before = postByName('docs')
  const swapped = await run('handoff', 'p:docs --to session-next', agentFor('session-clerk'))
  ok(swapped && swapped.kind === 'success', `/handoff 应成功（实际：${textOf(swapped)}）`)
  const after = postByName('docs')
  ok(after && after.ownerSessionId === 'session-next', `/handoff 之后 owner 必须是接任会话（实际 ${after && after.ownerSessionId}）`)
  ok(after && after.revision === (before ? before.revision : -1) + 1, '换任一次 revision 恰好 +1')
}

// ①（续）/exit：裸命令退出本人（账本读回空岗）
{
  const out = await run('exit', '', agentFor('session-next'))
  ok(out && out.kind === 'success', `/exit 应成功（实际：${textOf(out)}）`)
  const row = postByName('docs')
  ok(row && row.ownerSessionId === null, `/exit 之后该岗必须是空岗（实际 ${row && row.ownerSessionId}）`)
  ok(row && row.terminatedAt === null, '退出不是终结（岗位还在）')
}

// ①（续）/terminate：终结空岗（账户里留墓碑）
{
  const out = await run('terminate', 'p:docs', agentFor('session-boot'))
  ok(out && out.kind === 'success', `/terminate 应成功（实际：${textOf(out)}）`)
  const row = postByName('docs')
  ok(row === null, '终结后名字必须退出活跃集合')
  ok(postsOf().some((p) => p.name === 'docs' && p.terminatedAt), '墓碑必须留在账本里（历史不删）')
}

// 失败路径也要说人话（旧文件那条"POST_NOT_FOUND 指路牌"，现在归 /claim）
{
  const r = await run('claim', 'p:ghost', agentFor('session-ghost'))
  ok(r && r.kind !== 'success', '/claim 认领不存在的岗必须失败')
  ok(/找不到岗位|POST_NOT_FOUND|没有叫/.test(textOf(r)), `/claim 失败要说清找不到哪个岗（实际：${textOf(r)}）`)
}

if (process.env.KEEP_TMP !== '1') {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}
console.log(`[register-path] 用例 ${passed + fails.length} 条，PASS ${passed} / FAIL ${fails.length}`)
process.exit(fails.length ? 1 : 0)
