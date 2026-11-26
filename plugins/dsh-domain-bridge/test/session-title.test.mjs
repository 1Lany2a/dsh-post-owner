/**
 * p4（2026-11-25）：任职状态标题（【在岗】/【离岗】）回归。
 *
 * 需求口径：
 *   · 认领成功 ⇒ 标题 = `【在岗】岗位名 认领时间 · 原会话名`；
 *   · 退出成功 ⇒ 标题 = `【离岗】岗位名 退出时间`（替换显示标题）；
 *   · 换任 ⇒ 前任离岗、继任在岗各更新一次（同一笔账本事件）；
 *   · 时间取**账本事件时间**（`post.history[].at`），不是重试时的当前时间；
 *   · 只加回执字段，不改账本结论；拒绝/回放/无变更不猜、不改、不覆盖；
 *   · 会话离线、标题服务缺失、外部 Codex 会话 ⇒ 如实跳过，不唤醒、不抛错。
 *
 * 这一套走的是**真实路径**：
 *   ① 真原语（`core/primitives.js`）+ 真工具面（`buildPostOwnerTools`）；
 *   ② 真命令面（`buildCommandDefs` 的 `/claim` `/exit`）——命令层调的就是同一份工具定义；
 *   ③ 真菜单路由（`registerMenuRoutes` 的 claim-system / claim-codex 两条直调原语的入口）；
 *   ④ 假的是**宿主边界**（`agents` / `sessionTitle` 服务），账本一律落在本用例自己的临时目录。
 *
 * 隔离：每个用例一个 `os.tmpdir()` 下的独立 stateDir，绝不读写真账本。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { buildCommandDefs } from '../lib/adapters/dsh/commands.js'
import { registerMenuRoutes } from '../lib/adapters/dsh/menu.js'
import { claimPost, openPost, releasePost } from '../lib/core/primitives.js'
import { LOCAL_ACTOR_ID, readBook } from '../lib/core/posts.js'
import { minuteStamp } from '../lib/adapters/dsh/session-factory.js'
import {
  OFF_DUTY_PREFIX,
  ON_DUTY_PREFIX,
  applyTenureTitle,
  offDutyTitle,
  onDutyTitle,
  originalNameOf,
  tenureEventOf,
  withTenureTitle,
} from '../lib/adapters/dsh/session-title.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-session-title-'))
const BOSS = 'session-boss-0001' // 持体系主岗：可代认领 / 代退出
const A = 'session-437bc88f-b00f-4daa-a9a6-2182b21e95ab' // 被代认领 / 换任 / 退出的当事会话
const B = 'session-5798c4d7-3c78-42fa-b999-527f81eeebaa' // 换任的继任者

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
  const dir = path.join(ROOT, `c${++seq}`, 'state')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

function postShape(overrides = {}) {
  return {
    name: 'asr',
    layer: 'domain',
    project: 'demo',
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
    ...overrides,
  }
}

function seed(stateDir, posts) {
  fs.writeFileSync(
    path.join(stateDir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { demo: 20 }, posts }, null, 2),
    'utf8',
  )
}

function seedStaffed(stateDir, { owner = A, revision = 3, since = '2026-11-20T01:02:03.000Z', history } = {}) {
  seed(stateDir, {
    'demo:sys': { postId: 'demo:sys', ...postShape({ name: 'system', layer: 'system', ownerSessionId: BOSS, since, revision: 2 }) },
    'demo:asr': {
      postId: 'demo:asr',
      ...postShape({
        ownerSessionId: owner,
        since,
        revision,
        history: history || [{ sessionId: owner, from: null, to: owner, reason: 'claim', operationId: 'seed-claim', at: since }],
      }),
    },
  })
}

function seedVacant(stateDir, name = 'asr') {
  seed(stateDir, {
    'demo:sys': { postId: 'demo:sys', ...postShape({ name: 'system', layer: 'system', ownerSessionId: BOSS, revision: 2 }) },
    [`demo:${name}`]: { postId: `demo:${name}`, ...postShape({ name, revision: 4 }) },
  })
}

const book = (dir) => JSON.parse(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'))
const historyOf = (dir, postId) => book(dir).posts[postId].history
const entryOf = (dir, postId, operationId) =>
  [...historyOf(dir, postId)].reverse().find((row) => row && row.operationId === operationId) || null
const stampOf = (iso) => minuteStamp(new Date(iso))
const as = (id) => ({ agent: { id, session: { header: { cwd: 'D:/isolated-demo' } } } })

/** 只放一个体系主岗（BOSS 持有）——用于让 `openPost` 真跑岗位名规则。 */
function seedSystemOnly(stateDir) {
  seed(stateDir, {
    'demo:sys': { postId: 'demo:sys', ...postShape({ name: 'system', layer: 'system', ownerSessionId: BOSS, revision: 2 }) },
  })
}

/** 放一个"名字由本用例指定"的岗位（可直接是 64 字符）。 */
function seedNamedPost(stateDir, name, { owner = null, revision = 3, since = '2026-11-20T01:02:03.000Z' } = {}) {
  seed(stateDir, {
    'demo:sys': { postId: 'demo:sys', ...postShape({ name: 'system', layer: 'system', ownerSessionId: BOSS, revision: 2 }) },
    [`demo:${name}`]: {
      postId: `demo:${name}`,
      ...postShape({
        name,
        ownerSessionId: owner,
        since: owner ? since : null,
        revision,
        history: owner
          ? [{ sessionId: owner, from: null, to: owner, reason: 'claim', operationId: 'seed-named-claim', at: since }]
          : [],
      }),
    },
  })
}

/** 标题不变量：≤80 字节、合法 UTF-8、整段完整时间在、前缀只有一层、没有半截分隔符。 */
function assertTitleInvariants(title, prefix, stamp, { withOriginal }) {
  assert.ok(Buffer.byteLength(title, 'utf8') <= 80, `标题必须 ≤80 字节（实际 ${Buffer.byteLength(title, 'utf8')}：${title}）`)
  assert.equal(Buffer.from(title, 'utf8').toString('utf8'), title, '必须是合法 UTF-8')
  assert.ok(!title.includes('\uFFFD'), '不许切坏多字节字符')
  assert.equal((title.match(/【在岗】/gu) || []).length + (title.match(/【离岗】/gu) || []).length, 1, `只许一层状态前缀（实际 ${title}）`)
  assert.ok(title.startsWith(prefix), `必须以 ${prefix} 开头（实际 ${title}）`)
  assert.ok(title.includes(` ${stamp}`), `完整日期时间 ${stamp} 必须保留（实际 ${title}）`)
  if (withOriginal) {
    const parts = title.split(' · ')
    assert.equal(parts.length, 2, `分隔符必须完整且只出现一次（实际 ${title}）`)
    assert.ok(parts[1].length > 0, '分隔符后面必须有原名（不许半个分隔符）')
    assert.ok(title.includes(` ${stamp} · `), `时间与分隔符必须连续（实际 ${title}）`)
  } else {
    assert.ok(!title.includes(' · '), `没有原名时不许出现分隔符（实际 ${title}）`)
    assert.ok(title.endsWith(` ${stamp}`), `没有原名时时间必须在末尾（实际 ${title}）`)
  }
  const nameStart = prefix.length
  assert.ok(title.length > nameStart + stamp.length, '岗位名至少保留一部分')
}

/**
 * 假宿主：只做两件事——按 id 给 live Agent、按 Session 对象读写标题。
 * 这样测试覆盖的是**插件的行为**，宿主标题服务本身由真实 DSH 的隔离实跑验证。
 */
function fakeHost(options = {}) {
  const agents = new Map()
  const renames = []
  const sessionTitle = {
    get(session) {
      if (options.getThrows) throw new Error('get exploded')
      return typeof session.title === 'string' ? { title: session.title, source: { kind: 'user' } } : undefined
    },
    rename(session, title) {
      if (options.renameThrows) throw new Error('rename exploded (session not live)')
      renames.push({ sessionId: session.id, title, previousTitle: session.title ?? null })
      session.title = title
      return { title }
    },
  }
  const agentsService = { get: (id) => agents.get(id) || null }
  const ctx = {
    get(name) {
      if (name === 'agents') return agentsService
      if (name === 'sessionTitle') return options.titleServiceOff === true ? undefined : sessionTitle
      return undefined
    },
    agents: agentsService,
    sessionTitle: options.titleServiceOff === true ? undefined : sessionTitle,
  }
  return {
    ctx,
    renames,
    addAgent(id, title) {
      const session = { id, title, header: { cwd: 'D:/isolated-demo' } }
      agents.set(id, { id, session, cwd: 'D:/isolated-demo' })
      return session
    },
    removeAgent(id) {
      agents.delete(id)
    },
    titleOf(id) {
      return agents.get(id)?.session?.title
    },
  }
}

function toolsFor(host, stateDir) {
  return buildPostOwnerTools(host.ctx, { stateDir, securityLog: false })
}

/**
 * 岗位台真实入口（`POST /api/dsh-domain-bridge/hub/manage`）的最小夹具：
 * 宿主所有者已登录、本机来源；`services` 用来模拟 sessionController / workspaceRegistry。
 */
function menuHarness(host, stateDir, services = {}) {
  const config = { stateDir, securityLog: false }
  const routes = new Map()
  const routeCtx = {
    ...host.ctx,
    get(name) {
      if (name === 'webServer') return { register(route) { routes.set(route.path, route.handler) } }
      if (name === 'connection') return { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
      if (Object.prototype.hasOwnProperty.call(services, name)) return services[name]
      return host.ctx.get(name)
    },
  }
  const primitives = buildPostOwnerTools(routeCtx, config)
  registerMenuRoutes(routeCtx, { config, primitives, verifyCodexThread: async () => true })
  const route = routes.get('/api/dsh-domain-bridge/hub/manage')
  assert.equal(typeof route, 'function', '菜单路由必须注册上')

  async function manage(body) {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      url: '/api/dsh-domain-bridge/hub/manage',
      headers: { host: '127.0.0.1:8652', origin: 'http://127.0.0.1:8652', 'content-type': 'application/json' },
    })
    const res = {
      writeHead(status) { this.status = status },
      end(data) { this.body = JSON.parse(data) },
    }
    await route(req, res)
    return res
  }
  return { config, routeCtx, primitives, route, manage }
}

/** 建体系主岗 + 若干空普通岗（全部走真原语）。 */
function openMenuPosts(stateDir, names) {
  const system = openPost(stateDir, { project: 'demo', name: 'system', note: '回执补齐测试。', actorSessionId: 'session-system' })
  assert.equal(system.ok, true, `开体系主岗：${system.code || system.message}`)
  assert.equal(claimPost(stateDir, { postId: system.postId, actorSessionId: 'session-system', expectedRevision: system.revision }).ok, true)
  const posts = {}
  for (const name of names) {
    const opened = openPost(stateDir, { project: 'demo', name, actorSessionId: 'session-system', operationId: `seed-${name}` })
    assert.equal(opened.ok, true, `开岗 ${name}：${opened.code || opened.message}`)
    posts[name] = opened.postId
  }
  return { system: system.postId, posts }
}

// ── A. 认领：自身、宿主代领、新建后认领（同一份工具定义） ────────────────────────────────

await kase('ST1', '自己认领：标题=【在岗】岗位名 账本认领时间 · 原会话名；回执的 ok/wrote 不被标题改动', async () => {
  const dir = caseDir()
  seedVacant(dir)
  const host = fakeHost()
  host.addAgent(A, '原来的会话名')
  const tools = toolsFor(host, dir)

  const r = await tools.claim.execute({ postId: 'demo:asr', operationId: 'op-claim-self' }, as(A))
  assert.equal(r.ok, true, `认领应当成功（${r.code || ''} ${r.message || ''}）`)
  assert.equal(r.wrote, true)
  assert.equal(book(dir).posts['demo:asr'].ownerSessionId, A, '账本归属已写')

  const at = entryOf(dir, 'demo:asr', 'op-claim-self').at
  assert.equal(r.sessionTitle.at, at, '标题时间必须取账本事件时间')
  assert.equal(r.sessionTitle.ok, true)
  assert.equal(r.sessionTitle.results.length, 1)
  assert.equal(r.sessionTitle.results[0].sessionId, A)
  const expected = `${ON_DUTY_PREFIX}asr ${stampOf(at)} · 原来的会话名`
  assert.equal(r.sessionTitle.results[0].title, expected)
  assert.equal(host.titleOf(A), expected, '宿主标题真的被改成了目标形状')
  assert.equal(host.renames.length, 1)
  assert.ok(Buffer.byteLength(expected, 'utf8') <= 80, '标题不超过 80 字节')
})

await kase('ST2', '宿主代领：标题写在**被指派会话**上；操作者自己的标题不动', async () => {
  const dir = caseDir()
  seedVacant(dir, 'worker')
  const host = fakeHost()
  host.addAgent(BOSS, '体系主的窗口')
  host.addAgent(A, '接活的窗口')
  const tools = toolsFor(host, dir)

  const r = await tools.claim.execute({ postId: 'demo:worker', targetSessionId: A, operationId: 'op-claim-proxy' }, as(BOSS))
  assert.equal(r.ok, true, `代认领应当成功（${r.code || r.message}）`)
  const at = entryOf(dir, 'demo:worker', 'op-claim-proxy').at
  assert.equal(host.titleOf(A), `${ON_DUTY_PREFIX}worker ${stampOf(at)} · 接活的窗口`)
  assert.equal(host.titleOf(BOSS), '体系主的窗口', '操作者的标题必须原样不动')
  assert.equal(host.renames.length, 1)
})

await kase('ST3', '新建后认领（claim-new / handoff-new 的同一提交）：新会话拿到【在岗】标题', async () => {
  const dir = caseDir()
  seedVacant(dir)
  const host = fakeHost()
  host.addAgent(LOCAL_ACTOR_ID, '宿主用户')
  const fresh = 'session-fresh-0001'
  host.addAgent(fresh, '【岗位】seed · 第一条提示词')
  const tools = toolsFor(host, dir)

  // owner-sessions.js 的 createAndAssign 正是这样调用：LOCAL_ACTOR_ID + targetSessionId=新建的那条。
  const r = await tools.claim.execute(
    { postId: 'demo:asr', targetSessionId: fresh, expectedRevision: 4, operationId: 'op-claim-new' },
    { agent: { id: LOCAL_ACTOR_ID }, deferPostContextDelivery: true },
  )
  assert.equal(r.ok, true, `新建后认领应当成功（${r.code || r.message}）`)
  const title = host.titleOf(fresh)
  assert.ok(title.startsWith(`${ON_DUTY_PREFIX}asr `), `新会话应拿到在岗标题（实际 ${title}）`)
  assert.ok(title.includes('第一条提示词'), '原会话名（新建时给的摘要）要保留')
})

// ── B. 时间：账本事件时间，不是重试时刻 ─────────────────────────────────────────────────

await kase('ST4', '手写一段旧事件时间：标题显示的是账本里的时间（2026-11-20 09:02），不是现在', async () => {
  const dir = caseDir()
  seedVacant(dir)
  const receipt = {
    ok: true,
    wrote: true,
    operationId: 'op-old-event',
    postId: 'demo:asr',
    detail: { name: 'asr', newOwner: A, previousOwner: null },
  }
  // 账本里这条事件是 2026-11-20T01:02:03.000Z（东八区 09:02）
  seed(dir, {
    'demo:asr': {
      postId: 'demo:asr',
      ...postShape({
        ownerSessionId: A,
        since: '2026-11-20T01:02:03.000Z',
        revision: 5,
        history: [{ sessionId: A, from: null, to: A, reason: 'claim', operationId: 'op-old-event', at: '2026-11-20T01:02:03.000Z' }],
      }),
    },
  })
  const host = fakeHost()
  host.addAgent(A, '老窗口')
  const report = applyTenureTitle(host.ctx, { stateDir: dir, kind: 'claim', receipt })
  assert.equal(report.ok, true)
  assert.equal(report.shownAt, stampOf('2026-11-20T01:02:03.000Z'))
  assert.equal(host.titleOf(A), `${ON_DUTY_PREFIX}asr ${stampOf('2026-11-20T01:02:03.000Z')} · 老窗口`)
  assert.notEqual(report.shownAt, minuteStamp(new Date()), '不能退化成当前时间')
})

await kase('ST5', '同号重放：不再改标题、不重复 rename；回执写明 replayed（不拿重试时刻覆盖）', async () => {
  const dir = caseDir()
  seedVacant(dir)
  const host = fakeHost()
  host.addAgent(A, '原窗口')
  const tools = toolsFor(host, dir)
  const args = { postId: 'demo:asr', operationId: 'op-replay' }

  const first = await tools.claim.execute(args, as(A))
  assert.equal(first.ok, true)
  const titleAfterFirst = host.titleOf(A)
  const ledgerBytes = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')

  const again = await tools.claim.execute(args, as(A))
  assert.equal(again.ok, true)
  assert.equal(again.replayed, true)
  assert.equal(again.sessionTitle.attempted, false)
  assert.equal(again.sessionTitle.reason, 'replayed')
  assert.equal(host.renames.length, 1, '重放不得再改一次标题')
  assert.equal(host.titleOf(A), titleAfterFirst)
  assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), ledgerBytes, '重放不写账本')
})

// ── C. 退出与换任：当事会话都跟着任职变 ─────────────────────────────────────────────────

await kase('ST6', '退出：标题被换成【离岗】岗位名 退出时间（不再保留原会话名）', async () => {
  const dir = caseDir()
  seedStaffed(dir)
  const host = fakeHost()
  host.addAgent(A, `${ON_DUTY_PREFIX}asr 2026-11-20 09:02 · 原来的会话名`)
  const tools = toolsFor(host, dir)

  const r = await tools.release.execute({ operationId: 'op-release-self' }, as(A))
  assert.equal(r.ok, true, `退出应当成功（${r.code || r.message}）`)
  const at = entryOf(dir, 'demo:asr', 'op-release-self').at
  const expected = `${OFF_DUTY_PREFIX}asr ${stampOf(at)}`
  assert.equal(host.titleOf(A), expected)
  assert.ok(!host.titleOf(A).includes('原来的会话名'), '离岗标题按用户要求替换显示标题')
  assert.equal(r.sessionTitle.at, at)
})

await kase('ST7', '换任：前任=【离岗】、继任=【在岗】；两边用同一笔账本事件时间', async () => {
  const dir = caseDir()
  seedStaffed(dir)
  const host = fakeHost()
  host.addAgent(A, '前任窗口')
  host.addAgent(B, '继任窗口')
  const tools = toolsFor(host, dir)

  const r = await tools.handoff.execute({ postId: 'demo:asr', toSessionId: B, expectedRevision: 3, operationId: 'op-handoff' }, as(A))
  assert.equal(r.ok, true, `换任应当成功（${r.code || r.message}）`)
  const at = entryOf(dir, 'demo:asr', 'op-handoff').at
  assert.equal(host.titleOf(A), `${OFF_DUTY_PREFIX}asr ${stampOf(at)}`)
  assert.equal(host.titleOf(B), `${ON_DUTY_PREFIX}asr ${stampOf(at)} · 继任窗口`)
  const byRole = Object.fromEntries(r.sessionTitle.results.map((row) => [row.role, row]))
  assert.equal(byRole.previousOwner.sessionId, A)
  assert.equal(byRole.newOwner.sessionId, B)
  assert.equal(r.sessionTitle.at, at)
  assert.equal(host.renames.length, 2)
})

await kase('ST8', '换任时前任离线：继任照常更新，前任如实报 not-live；账本结论不受影响', async () => {
  const dir = caseDir()
  seedStaffed(dir)
  const host = fakeHost()
  host.addAgent(B, '继任窗口') // A 不在线
  const tools = toolsFor(host, dir)

  const r = await tools.handoff.execute({ postId: 'demo:asr', toSessionId: B, expectedRevision: 3, operationId: 'op-handoff-offline' }, as(A))
  assert.equal(r.ok, true, '账本换任仍然成功')
  assert.equal(book(dir).posts['demo:asr'].ownerSessionId, B)
  assert.equal(host.titleOf(B).startsWith(ON_DUTY_PREFIX), true)
  const byRole = Object.fromEntries(r.sessionTitle.results.map((row) => [row.role, row]))
  assert.equal(byRole.previousOwner.ok, false)
  assert.equal(byRole.previousOwner.reason, 'not-live')
  assert.equal(r.sessionTitle.ok, false, '有一边没改成就如实报 false')
})

// ── D. 拒绝与无变更：一个字节都不许动 ───────────────────────────────────────────────────

await kase('ST9', '被拒的重复认领：没有 sessionTitle 字段、没有 rename、账本字节不变', async () => {
  const dir = caseDir()
  seedStaffed(dir) // A 已持岗
  const host = fakeHost()
  host.addAgent(A, '已在岗')
  host.addAgent(B, '想抢岗')
  const tools = toolsFor(host, dir)
  const before = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')

  const r = await tools.claim.execute({ postId: 'demo:asr', operationId: 'op-claim-occupied' }, as(B))
  assert.equal(r.ok, false)
  assert.equal(r.code, 'POST_ALREADY_OCCUPIED')
  assert.equal('sessionTitle' in r, false, '拒绝回执不许出现标题字段（出现就像"我们考虑过改标题"）')
  assert.equal(host.renames.length, 0)
  assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), before)
})

await kase('ST10', '无岗退出（noop）：如实报没变更，不改标题、不写账本', async () => {
  const dir = caseDir()
  seedVacant(dir)
  const host = fakeHost()
  host.addAgent(A, '无岗窗口')
  const tools = toolsFor(host, dir)
  const before = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')

  const r = await tools.release.execute({ operationId: 'op-release-noop' }, as(A))
  assert.equal(r.ok, true)
  assert.equal(r.wrote, false)
  assert.equal(r.detail.changed, false)
  assert.equal(r.sessionTitle.attempted, false)
  assert.equal(r.sessionTitle.reason, 'no-change')
  assert.equal(host.renames.length, 0)
  assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), before)
})

// ── E. 旧前缀、自定义标题、字节预算 ─────────────────────────────────────────────────────

await kase('ST11', '不叠加旧状态前缀：上一版是【离岗】就认作"没有名字"，重新认领只写一层【在岗】', async () => {
  // 原会话名的取法：离岗标题不带名字；在岗标题只取 `· ` 后面那段；旧退役前缀保留名字。
  assert.equal(originalNameOf(`${OFF_DUTY_PREFIX}asr 2026-01-01 00:00`), '')
  assert.equal(originalNameOf(`${ON_DUTY_PREFIX}asr 2026-01-01 00:00 · 真实名字`), '真实名字')
  assert.equal(originalNameOf(`${ON_DUTY_PREFIX}asr 2026-01-01 00:00`), '')
  assert.equal(originalNameOf(`${ON_DUTY_PREFIX}${OFF_DUTY_PREFIX}两层`), '', '嵌套状态前缀里没有真实名字')
  assert.equal(originalNameOf('（已退役） 两层'), '两层')
  // 岗位名自带 ` · ` 时，只认"时间 + 完整分隔符"后面的原名，不把名字/旧时间当原名。
  assert.equal(originalNameOf(`${ON_DUTY_PREFIX}前端 · 回归 2026-01-01 00:00`), '')
  assert.equal(originalNameOf(`${ON_DUTY_PREFIX}前端 · 回归 2026-01-01 00:00 · 窗口`), '窗口')
  assert.equal(originalNameOf('（已退役） 旧名字'), '旧名字')
  assert.equal(originalNameOf('普通名字'), '普通名字')

  const dir = caseDir()
  seedVacant(dir)
  const host = fakeHost()
  host.addAgent(A, `${OFF_DUTY_PREFIX}asr 2026-01-01 00:00`)
  const tools = toolsFor(host, dir)
  const r = await tools.claim.execute({ postId: 'demo:asr', operationId: 'op-prefix' }, as(A))
  assert.equal(r.ok, true)
  const at = entryOf(dir, 'demo:asr', 'op-prefix').at
  const title = host.titleOf(A)
  assert.equal(title, `${ON_DUTY_PREFIX}asr ${stampOf(at)}`, '离岗信息不该被当成名字带过来')
  assert.equal((title.match(/【在岗】/gu) || []).length, 1, `只许有一层【在岗】（实际 ${title}）`)
  assert.ok(!title.includes(OFF_DUTY_PREFIX), `旧【离岗】不许残留（实际 ${title}）`)
})

await kase('ST11b', '再次上岗：上一版在岗标题里的"真实名字"要保留，岗位名与旧时间不许叠成名字', async () => {
  const dir = caseDir()
  seedVacant(dir)
  const host = fakeHost()
  host.addAgent(A, `${ON_DUTY_PREFIX}asr 2026-01-01 00:00 · 真实名字`)
  const tools = toolsFor(host, dir)
  const r = await tools.claim.execute({ postId: 'demo:asr', operationId: 'op-prefix-again' }, as(A))
  assert.equal(r.ok, true)
  const at = entryOf(dir, 'demo:asr', 'op-prefix-again').at
  const title = host.titleOf(A)
  assert.equal(title, `${ON_DUTY_PREFIX}asr ${stampOf(at)} · 真实名字`)
  assert.equal((title.match(/【在岗】/gu) || []).length, 1)
  assert.ok(!title.includes('2026-01-01'), '旧状态时间不许被当成名字带进新标题')
})

await kase('ST12', '自定义标题：认领后作为「原会话名」保留在【在岗】标题里', async () => {
  const dir = caseDir()
  seedVacant(dir)
  const host = fakeHost()
  host.addAgent(A, '我的自定义-回归窗口')
  const tools = toolsFor(host, dir)
  await tools.claim.execute({ postId: 'demo:asr', operationId: 'op-custom' }, as(A))
  assert.ok(host.titleOf(A).endsWith(' · 我的自定义-回归窗口'), `自定义标题要保留（实际 ${host.titleOf(A)}）`)
})

await kase('ST13', '超长原会话名：裁到 80 字节以内，不切坏中文、不丢前缀和岗位名', async () => {
  const dir = caseDir()
  seedVacant(dir)
  const host = fakeHost()
  const long = '很长的会话名字'.repeat(40)
  host.addAgent(A, long)
  const tools = toolsFor(host, dir)
  const r = await tools.claim.execute({ postId: 'demo:asr', operationId: 'op-long' }, as(A))
  assert.equal(r.ok, true)
  const title = host.titleOf(A)
  const bytes = Buffer.byteLength(title, 'utf8')
  assert.ok(bytes <= 80, `标题必须 ≤80 字节（实际 ${bytes}）`)
  assert.ok(title.startsWith(`${ON_DUTY_PREFIX}asr `), '前缀与岗位名优先保留')
  assert.ok(!title.includes('\uFFFD'), '不许切坏多字节字符')
  assert.equal(Buffer.from(title, 'utf8').toString('utf8'), title, '必须是合法 UTF-8')
})

// ── F. 宿主降级与外部会话 ───────────────────────────────────────────────────────────────

await kase('ST14', '标题服务不可用：认领仍成功、账本照写，sessionTitle 如实报 unavailable', async () => {
  const dir = caseDir()
  seedVacant(dir)
  const host = fakeHost({ titleServiceOff: true })
  host.addAgent(A, '窗口')
  const tools = toolsFor(host, dir)

  const r = await tools.claim.execute({ postId: 'demo:asr', operationId: 'op-no-service' }, as(A))
  assert.equal(r.ok, true)
  assert.equal(r.wrote, true)
  assert.equal(book(dir).posts['demo:asr'].ownerSessionId, A)
  assert.equal(r.sessionTitle.ok, false)
  assert.equal(r.sessionTitle.reason, 'sessionTitle-unavailable')
})

await kase('ST15', 'rename 抛错（会话此刻其实不 live）：回执不变，错误只落在 sessionTitle 里', async () => {
  const dir = caseDir()
  seedVacant(dir)
  const host = fakeHost({ renameThrows: true })
  host.addAgent(A, '窗口')
  const tools = toolsFor(host, dir)

  const r = await tools.claim.execute({ postId: 'demo:asr', operationId: 'op-rename-throws' }, as(A))
  assert.equal(r.ok, true)
  assert.equal(r.wrote, true)
  assert.equal(r.sessionTitle.ok, false)
  assert.equal(r.sessionTitle.reason, 'rename-failed')
  assert.match(r.sessionTitle.error, /rename exploded/)
})

await kase('ST16', '外部 Codex 会话：不找 DSH 句柄、不拉活，如实报 external-session', async () => {
  const dir = caseDir()
  seedVacant(dir, 'main')
  const host = fakeHost()
  host.addAgent(BOSS, '宿主用户')
  const tools = toolsFor(host, dir)
  const codexTarget = 'codex-01234567-abcd-4567-9012-1234567890ab'

  const r = await tools.claim.execute(
    { postId: 'demo:main', targetSessionId: codexTarget, operationId: 'op-codex' },
    as(BOSS),
  )
  // demo:main 是普通岗，代认领需要一个能管它的主体：BOSS 持体系主岗，允许。
  assert.equal(r.ok, true, `代认领应当成功（${r.code || r.message}）`)
  assert.equal(book(dir).posts['demo:main'].ownerSessionId, codexTarget)
  assert.equal(r.sessionTitle.ok, false)
  assert.equal(r.sessionTitle.reason, 'external-session')
  assert.equal(host.renames.length, 0)
})

await kase('ST17', '取不到账本事件时间（history 无 operationId 且岗位已空）：跳过，不用当前时间顶替', async () => {
  const dir = caseDir()
  seed(dir, {
    'demo:asr': {
      postId: 'demo:asr',
      ...postShape({ ownerSessionId: null, revision: 9, history: [{ sessionId: A, from: A, to: null, reason: 'release', at: '2026-11-01T00:00:00.000Z' }] }),
    },
  })
  const host = fakeHost()
  host.addAgent(A, '窗口')
  const receipt = { ok: true, wrote: true, operationId: 'op-unknown-time', postId: 'demo:asr', detail: { name: 'asr', previousOwner: A, newOwner: null } }
  const report = applyTenureTitle(host.ctx, { stateDir: dir, kind: 'release', receipt })
  assert.equal(report.ok, false)
  assert.equal(report.reason, 'event-time-missing')
  assert.equal(host.renames.length, 0, '宁可不改，也不拿"现在"冒充实发时间')
})

await kase('ST18', '并发：两个会话同时抢同一个空岗 ⇒ 只有一个成功、只改一条标题', async () => {
  const dir = caseDir()
  seedVacant(dir)
  const host = fakeHost()
  host.addAgent(A, 'A 窗口')
  host.addAgent(B, 'B 窗口')
  const tools = toolsFor(host, dir)

  const [ra, rb] = await Promise.all([
    tools.claim.execute({ postId: 'demo:asr', operationId: 'op-race-a' }, as(A)),
    tools.claim.execute({ postId: 'demo:asr', operationId: 'op-race-b' }, as(B)),
  ])
  const wins = [ra, rb].filter((row) => row.ok === true)
  assert.equal(wins.length, 1, `只能有一个成功（实际 ${wins.length}）`)
  assert.equal(host.renames.length, 1, '只有胜者的标题被改')
  assert.equal(book(dir).posts['demo:asr'].ownerSessionId, host.renames[0].sessionId)
})

// ── G. 真实命令面：/claim 与 /exit 走同一份工具定义 ─────────────────────────────────────

await kase('ST19', '/claim 命令：真实命令定义 → 工具 → 标题；/exit 再换成【离岗】', async () => {
  const dir = caseDir()
  seedVacant(dir)
  const host = fakeHost()
  host.addAgent(A, '命令窗口')
  const tools = toolsFor(host, dir)
  const defs = buildCommandDefs(host.ctx, { config: { stateDir: dir, securityLog: false }, primitives: tools })
  const claimDef = defs.find((row) => row.name === 'claim')
  const exitDef = defs.find((row) => row.name === 'exit')

  const claimed = await claimDef.handler({
    rawInput: 'demo:asr',
    commandId: 'cmd-claim-1',
    agent: { id: A, session: { header: { cwd: 'D:/isolated-demo' } } },
  })
  assert.equal(claimed.kind, 'success', claimed.text)
  const at = entryOf(dir, 'demo:asr', 'cmd-claim-1').at
  assert.equal(host.titleOf(A), `${ON_DUTY_PREFIX}asr ${stampOf(at)} · 命令窗口`)

  const exited = await exitDef.handler({
    rawInput: '',
    commandId: 'cmd-exit-1',
    agent: { id: A, session: { header: { cwd: 'D:/isolated-demo' } } },
  })
  assert.equal(exited.kind, 'success', exited.text)
  const releasedAt = entryOf(dir, 'demo:asr', 'cmd-exit-1').at
  assert.equal(host.titleOf(A), `${OFF_DUTY_PREFIX}asr ${stampOf(releasedAt)}`)
})

// ── H. 真实菜单路由：claim-system / claim-codex 两条直调原语的入口 ─────────────────────────

await kase('ST20', '菜单路由 claim-system：恢复体系主岗时给目标会话写【在岗】；claim-codex 如实跳过', async () => {
  const stateDir = caseDir()
  const config = { stateDir, securityLog: false }
  const host = fakeHost()
  host.addAgent(B, '接体系的窗口')
  let verifiedThreads = 0
  const threadId = '01234567-abcd-4567-9012-1234567890ab'
  const routes = new Map()
  const routeCtx = {
    ...host.ctx,
    get(name) {
      if (name === 'webServer') return { register(route) { routes.set(route.path, route.handler) } }
      if (name === 'connection') return { admit: () => ({ peer: { principal: { kind: 'owner' } } }) }
      return host.ctx.get(name)
    },
  }
  const primitives = buildPostOwnerTools(routeCtx, config)
  registerMenuRoutes(routeCtx, {
    config,
    primitives,
    verifyCodexThread: async (id) => {
      verifiedThreads += 1
      return id === threadId
    },
  })
  const route = routes.get('/api/dsh-domain-bridge/hub/manage')
  assert.equal(typeof route, 'function', '菜单路由必须注册上')

  const system = openPost(stateDir, { project: 'demo', name: 'system', note: '建立测试体系。', actorSessionId: 'session-system' })
  assert.equal(system.ok, true)
  assert.equal(claimPost(stateDir, { postId: system.postId, actorSessionId: 'session-system', expectedRevision: system.revision }).ok, true)
  // 项目主岗要在体系主还在岗时开出来（开项目岗需要覆盖项目的权限）。
  const codexMain = openPost(stateDir, { project: 'demo', name: 'main', actorSessionId: 'session-system' })
  assert.equal(codexMain.ok, true)
  const releasedSystem = releasePost(stateDir, { actorSessionId: 'session-system', postId: system.postId })
  assert.equal(releasedSystem.ok, true)

  async function manage(body) {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      url: '/api/dsh-domain-bridge/hub/manage',
      headers: { host: '127.0.0.1:8652', origin: 'http://127.0.0.1:8652', 'content-type': 'application/json' },
    })
    const res = {
      writeHead(status) { this.status = status },
      end(data) { this.body = JSON.parse(data) },
    }
    await route(req, res)
    return res
  }

  const systemRecovery = await manage({
    action: 'claim-system',
    postId: system.postId,
    revision: book(stateDir).posts[system.postId].revision,
    targetSessionId: B,
    operationId: 'ui-owner-system-recovery',
  })
  assert.equal(systemRecovery.body.ok, true, systemRecovery.body.text)
  assert.ok(book(stateDir).posts[system.postId].ownerSessionId === B)
  assert.equal(systemRecovery.body.sessionTitle.ok, true)
  assert.ok(host.titleOf(B).startsWith(`${ON_DUTY_PREFIX}system `), `体系主岗也要有在岗标题（实际 ${host.titleOf(B)}）`)

  const codexClaim = await manage({
    action: 'claim-codex',
    threadId,
    postId: codexMain.postId,
    revision: book(stateDir).posts[codexMain.postId].revision,
    operationId: 'ui-owner-claim-codex',
  })
  assert.equal(codexClaim.body.ok, true, codexClaim.body.text)
  assert.equal(verifiedThreads, 1)
  assert.equal(codexClaim.body.sessionTitle.ok, false)
  assert.equal(codexClaim.body.sessionTitle.reason, 'external-session')
  assert.equal(host.renames.length, 1, 'Codex 那条一次标题都没改')
})

// ── I. 派生函数本身（纯函数，便于 p3 单独复验） ─────────────────────────────────────────

await kase('ST21', '标题构造：格式、时间显示、80 字节上限、空原会话名', async () => {
  const at = new Date('2026-11-25T14:46:00.000Z') // 东八区 22:46
  assert.equal(onDutyTitle('asr', at, ''), `${ON_DUTY_PREFIX}asr 2026-11-25 22:46`)
  assert.equal(onDutyTitle('asr', at, '原名字'), `${ON_DUTY_PREFIX}asr 2026-11-25 22:46 · 原名字`)
  assert.equal(offDutyTitle('asr', at), `${OFF_DUTY_PREFIX}asr 2026-11-25 22:46`)
  assert.ok(Buffer.byteLength(onDutyTitle('asr', at, '名'.repeat(100)), 'utf8') <= 80)
})

await kase('ST22', 'tenureEventOf：按 operationId 从 history 找时间；缺失时不给假时间', async () => {
  const dir = caseDir()
  seedStaffed(dir)
  const receipt = { ok: true, operationId: 'seed-claim', postId: 'demo:asr', detail: { name: 'asr', newOwner: A } }
  const event = tenureEventOf(dir, receipt, A)
  assert.equal(event.ok, true)
  assert.equal(event.at, '2026-11-20T01:02:03.000Z')

  const missing = tenureEventOf(dir, { ok: true, operationId: 'never-happened', postId: 'demo:asr' }, A)
  assert.equal(missing.ok, false)
  assert.equal(missing.reason, 'event-time-missing')
})

await kase('ST23', 'withTenureTitle：拒绝回执原样返回（连字段都不加），成功回执只增字段', async () => {
  const dir = caseDir()
  const host = fakeHost()
  const rejected = { ok: false, code: 'AUTHORITY_DENIED', message: 'no', wrote: false }
  assert.equal(withTenureTitle(host.ctx, { stateDir: dir, kind: 'claim', receipt: rejected }), rejected)

  seedVacant(dir)
  host.addAgent(A, '窗口')
  const tools = toolsFor(host, dir)
  const r = await tools.claim.execute({ postId: 'demo:asr', operationId: 'op-fields' }, as(A))
  assert.equal(r.ok, true)
  assert.equal(r.wrote, true)
  assert.equal(r.zeroWrite, false)
  assert.equal(typeof r.sessionTitle, 'object')
})

// ── J. 64 字符岗位名（core 上限）：时间必须完整，名字与原名按预算裁 ─────────────────────

await kase('ST24', '64 个 ASCII 岗位名：认领标题保留完整日期时间，岗位名从尾巴裁', async () => {
  const dir = caseDir()
  seedSystemOnly(dir)
  const longName = 'A'.repeat(64)
  const opened = openPost(dir, { project: 'demo', name: longName, actorSessionId: BOSS, operationId: 'seed-long-ascii' })
  assert.equal(opened.ok, true, `core 应接受 64 字符岗位名（${opened.code || opened.message}）`)
  assert.equal(opened.detail.name, longName)

  const host = fakeHost()
  host.addAgent(A, '')
  const tools = toolsFor(host, dir)
  const r = await tools.claim.execute({ postId: opened.postId, operationId: 'op-long-ascii' }, as(A))
  assert.equal(r.ok, true, `认领应当成功（${r.code || r.message}）`)

  const at = entryOf(dir, opened.postId, 'op-long-ascii').at
  const stamp = stampOf(at)
  const title = host.titleOf(A)
  assertTitleInvariants(title, ON_DUTY_PREFIX, stamp, { withOriginal: false })
  assert.ok(title.startsWith(`${ON_DUTY_PREFIX}${'A'.repeat(10)}`), `岗位名从头保留（实际 ${title}）`)
  assert.ok(!title.includes(longName), '超预算的岗位名必须被裁')
})

await kase('ST25', '64 个中文岗位名：认领标题保留完整日期时间，不切坏汉字', async () => {
  const dir = caseDir()
  seedSystemOnly(dir)
  const longName = '岗'.repeat(64)
  const opened = openPost(dir, { project: 'demo', name: longName, actorSessionId: BOSS, operationId: 'seed-long-cjk' })
  assert.equal(opened.ok, true, `core 应接受 64 个中文岗位名（${opened.code || opened.message}）`)

  const host = fakeHost()
  host.addAgent(A, '')
  const tools = toolsFor(host, dir)
  const r = await tools.claim.execute({ postId: opened.postId, operationId: 'op-long-cjk' }, as(A))
  assert.equal(r.ok, true, `认领应当成功（${r.code || r.message}）`)

  const at = entryOf(dir, opened.postId, 'op-long-cjk').at
  const stamp = stampOf(at)
  const title = host.titleOf(A)
  assertTitleInvariants(title, ON_DUTY_PREFIX, stamp, { withOriginal: false })
  assert.ok(title.startsWith(`${ON_DUTY_PREFIX}岗岗`), `岗位名从头保留（实际 ${title}）`)
  assert.ok(!title.includes(longName), '超预算的岗位名必须被裁')
})

await kase('ST26', '64 中文岗位名 + 64 中文原会话名：两者都裁，时间与分隔符完整，没有半个分隔符', async () => {
  const dir = caseDir()
  seedSystemOnly(dir)
  const longName = '岗'.repeat(64)
  const longOriginal = '原'.repeat(64)
  const opened = openPost(dir, { project: 'demo', name: longName, actorSessionId: BOSS, operationId: 'seed-long-cjk-orig' })
  assert.equal(opened.ok, true)

  const host = fakeHost()
  host.addAgent(A, longOriginal)
  const tools = toolsFor(host, dir)
  const r = await tools.claim.execute({ postId: opened.postId, operationId: 'op-long-cjk-orig' }, as(A))
  assert.equal(r.ok, true, `认领应当成功（${r.code || r.message}）`)

  const at = entryOf(dir, opened.postId, 'op-long-cjk-orig').at
  const stamp = stampOf(at)
  const title = host.titleOf(A)
  assertTitleInvariants(title, ON_DUTY_PREFIX, stamp, { withOriginal: true })
  assert.ok(title.startsWith(`${ON_DUTY_PREFIX}岗`), `岗位名从头保留（实际 ${title}）`)
  assert.ok(!title.includes(longName) && !title.includes(longOriginal), '岗位名与原名都必须按预算裁剪')
  assert.ok(!title.endsWith(' · ') && !title.includes(' ·  · '), '不许出现半个或重复的分隔符')
})

await kase('ST27', '64 中文岗位名的退出标题（离岗）：名字被裁但完整日期时间保留', async () => {
  const dir = caseDir()
  const longName = '岗'.repeat(64)
  seedNamedPost(dir, longName, { owner: A })
  const host = fakeHost()
  host.addAgent(A, `${ON_DUTY_PREFIX}岗 2026-11-20 09:02`)
  const tools = toolsFor(host, dir)

  const r = await tools.release.execute({ operationId: 'op-long-release' }, as(A))
  assert.equal(r.ok, true, `退出应当成功（${r.code || r.message}）`)
  const at = entryOf(dir, `demo:${longName}`, 'op-long-release').at
  const stamp = stampOf(at)
  const title = host.titleOf(A)
  assertTitleInvariants(title, OFF_DUTY_PREFIX, stamp, { withOriginal: false })
  assert.ok(title.startsWith(`${OFF_DUTY_PREFIX}岗岗`), `岗位名从头保留（实际 ${title}）`)
  assert.ok(!title.includes(longName), '离岗标题里的长岗位名同样要裁')
})

await kase('ST28', '长岗位名重领（退出→再认领）：时间完整、只一层【在岗】、不叠旧状态', async () => {
  const dir = caseDir()
  const longName = 'A'.repeat(64)
  seedNamedPost(dir, longName, { owner: A })
  const host = fakeHost()
  host.addAgent(A, '窗口')
  const tools = toolsFor(host, dir)
  const postId = `demo:${longName}`

  const released = await tools.release.execute({ operationId: 'op-long-rel-again' }, as(A))
  assert.equal(released.ok, true, `先退出（${released.code || released.message}）`)
  const reclaimed = await tools.claim.execute({ postId, operationId: 'op-long-reclaim' }, as(A))
  assert.equal(reclaimed.ok, true, `再认领（${reclaimed.code || reclaimed.message}）`)

  const at = entryOf(dir, postId, 'op-long-reclaim').at
  const stamp = stampOf(at)
  const title = host.titleOf(A)
  assertTitleInvariants(title, ON_DUTY_PREFIX, stamp, { withOriginal: false })
  assert.ok(!title.includes(OFF_DUTY_PREFIX), `旧【离岗】不许残留（实际 ${title}）`)
  assert.equal((title.match(/【在岗】/gu) || []).length, 1)
})

await kase('ST29', '64 ASCII 岗位名 + 64 ASCII 原会话名：分隔符完整、原名有份额、UTF-8 合法', async () => {
  const dir = caseDir()
  seedSystemOnly(dir)
  const longName = 'B'.repeat(64)
  const longOriginal = 'C'.repeat(64)
  const opened = openPost(dir, { project: 'demo', name: longName, actorSessionId: BOSS, operationId: 'seed-long-ascii-orig' })
  assert.equal(opened.ok, true)

  const host = fakeHost()
  host.addAgent(A, longOriginal)
  const tools = toolsFor(host, dir)
  const r = await tools.claim.execute({ postId: opened.postId, operationId: 'op-long-ascii-orig' }, as(A))
  assert.equal(r.ok, true, `认领应当成功（${r.code || r.message}）`)

  const at = entryOf(dir, opened.postId, 'op-long-ascii-orig').at
  const stamp = stampOf(at)
  const title = host.titleOf(A)
  assertTitleInvariants(title, ON_DUTY_PREFIX, stamp, { withOriginal: true })
  assert.ok(/^【在岗】B+ \d{4}-\d{2}-\d{2} \d{2}:\d{2} · C+$/u.test(title), `形状必须是"名字 + 时间 + · + 原名"（实际 ${title}）`)
})

await kase('ST30', '短名字逐字不变；64 字符名字的纯函数输出把时间放在末尾（无原名时无分隔符）', async () => {
  const date = new Date('2026-11-26T09:44:00+08:00')
  const stamp = stampOf(date.toISOString())
  // 短名字：与旧实现逐字一致
  assert.equal(onDutyTitle('asr', date, ''), `${ON_DUTY_PREFIX}asr ${stamp}`)
  assert.equal(onDutyTitle('asr', date, '原名字'), `${ON_DUTY_PREFIX}asr ${stamp} · 原名字`)
  assert.equal(offDutyTitle('asr', date), `${OFF_DUTY_PREFIX}asr ${stamp}`)
  // 无原名：80 字节里固定部分 29 字节（【在岗】12 + 空格 1 + 时间 16）⇒ 岗位名正好 51 个 ASCII
  assert.equal(onDutyTitle('A'.repeat(64), date, ''), `${ON_DUTY_PREFIX}${'A'.repeat(51)} ${stamp}`)
  assert.equal(offDutyTitle('A'.repeat(64), date), `${OFF_DUTY_PREFIX}${'A'.repeat(51)} ${stamp}`)
  // 只有空白"原名" ⇒ 视为没有，不能留半个分隔符
  assert.equal(onDutyTitle('A'.repeat(64), date, '   '), `${ON_DUTY_PREFIX}${'A'.repeat(51)} ${stamp}`)
})

await kase('ST31', '岗位名自带 ` · `：重领时不会把旧时间/名字当原会话名叠进新标题', async () => {
  const dir = caseDir()
  const dottedName = '前端 · 回归'
  seedVacant(dir, dottedName)
  const host = fakeHost()
  // 模拟"上一段在岗标题没被退出覆盖"（例如退出时会话离线）：旧解析会把 `回归 2026-11-20 09:02` 当原名。
  host.addAgent(A, `${ON_DUTY_PREFIX}${dottedName} 2026-11-20 09:02`)
  const tools = toolsFor(host, dir)
  const r = await tools.claim.execute({ postId: `demo:${dottedName}`, operationId: 'op-dotted' }, as(A))
  assert.equal(r.ok, true, `认领应当成功（${r.code || r.message}）`)

  const at = entryOf(dir, `demo:${dottedName}`, 'op-dotted').at
  const stamp = stampOf(at)
  const title = host.titleOf(A)
  assert.equal(title, `${ON_DUTY_PREFIX}${dottedName} ${stamp}`)
  assert.ok(!title.includes('2026-11-20'), '旧时间不许被当成名字叠进新标题')
  assert.equal((title.match(/【在岗】/gu) || []).length, 1)
  assert.ok(Buffer.byteLength(title, 'utf8') <= 80)
})

await kase('ST32', '岗位台普通办理（claim/handoff/exit）：回执带结构化 sessionTitle；post/terminate 不带', async () => {
  const dir = caseDir()
  const host = fakeHost()
  host.addAgent(A, 'A 窗口')
  host.addAgent(B, 'B 窗口')
  const harness = menuHarness(host, dir)
  const opened = openMenuPosts(dir, ['worker', 'trash'])
  const worker = opened.posts.worker
  const trash = opened.posts.trash

  const claimed = await harness.manage({
    action: 'claim', postId: worker, revision: 1, targetSessionId: A, operationId: 'ui-owner-p4-plain-claim',
  })
  assert.equal(claimed.body.ok, true, JSON.stringify(claimed.body))
  assert.equal(typeof claimed.body.sessionTitle, 'object')
  assert.equal(claimed.body.sessionTitle.ok, true)
  assert.equal(claimed.body.sessionTitle.kind, 'claim')
  assert.equal(claimed.body.sessionTitle.results[0].sessionId, A)
  assert.ok(claimed.body.sessionTitle.results[0].title.startsWith(ON_DUTY_PREFIX))
  assert.ok(claimed.body.text.includes('已认领岗位'), '账本回执文案不变')
  assert.ok(!claimed.body.text.includes('sessionTitle'), '结构化字段不进 text')
  assert.equal(host.titleOf(A).startsWith(ON_DUTY_PREFIX), true)

  const revAfterClaim = book(dir).posts[worker].revision
  const handed = await harness.manage({
    action: 'handoff', postId: worker, revision: revAfterClaim, targetSessionId: B, operationId: 'ui-owner-p4-plain-handoff',
  })
  assert.equal(handed.body.ok, true, handed.body.text)
  assert.equal(handed.body.sessionTitle.ok, true)
  const byRole = Object.fromEntries(handed.body.sessionTitle.results.map((row) => [row.role, row]))
  assert.equal(byRole.previousOwner.sessionId, A)
  assert.equal(byRole.newOwner.sessionId, B)
  assert.ok(byRole.previousOwner.title.startsWith(OFF_DUTY_PREFIX))
  assert.ok(byRole.newOwner.title.startsWith(ON_DUTY_PREFIX))

  const revAfterHandoff = book(dir).posts[worker].revision
  const exited = await harness.manage({
    action: 'exit', postId: worker, revision: revAfterHandoff, operationId: 'ui-owner-p4-plain-exit',
  })
  assert.equal(exited.body.ok, true, exited.body.text)
  assert.equal(exited.body.sessionTitle.ok, true)
  assert.equal(exited.body.sessionTitle.results[0].sessionId, B)
  assert.equal(exited.body.sessionTitle.results[0].role, 'released')
  assert.ok(exited.body.sessionTitle.results[0].title.startsWith(OFF_DUTY_PREFIX))
  assert.equal(book(dir).posts[worker].ownerSessionId, null, '账本结果不变')

  // 非任职操作：响应形状保持原样（没有 sessionTitle 字段）
  const terminated = await harness.manage({
    action: 'terminate', postId: trash, revision: 1, operationId: 'ui-owner-p4-plain-terminate',
  })
  assert.equal(terminated.body.ok, true, terminated.body.text)
  assert.equal('sessionTitle' in terminated.body, false, 'terminate 不该凭空多一个标题字段')

  const posted = await harness.manage({ action: 'post', postKey: 'demo:fresh', operationId: 'ui-owner-p4-plain-post' })
  assert.equal(posted.body.ok, true, JSON.stringify(posted.body))
  assert.equal('sessionTitle' in posted.body, false, 'post 的响应形状也不该变')
})

await kase('ST33', '岗位台普通办理：目标会话未加载时账本仍成功，回执带 reason=not-live；重放与拒绝路径兼容', async () => {
  const dir = caseDir()
  const host = fakeHost()
  host.addAgent(A, 'A 窗口') // B 故意不加载
  const sessions = [A, B]
  const harness = menuHarness(host, dir, {
    sessionController: { list: async () => ({ items: sessions.map((sessionId) => ({ sessionId, origin: 'user' })) }) },
    workspaceRegistry: {
      list: async () => [{ id: 'w1', path: 'D:/isolated-demo', sessionIds: sessions }],
      archivedSessionIds: [],
    },
  })
  const opened = openMenuPosts(dir, ['worker'])
  const worker = opened.posts.worker
  const body = {
    action: 'claim', postId: worker, revision: 1, targetSessionId: B, operationId: 'ui-owner-p4-unloaded-claim',
  }

  const claimed = await harness.manage(body)
  assert.equal(claimed.body.ok, true, JSON.stringify(claimed.body))
  assert.equal(book(dir).posts[worker].ownerSessionId, B, '账本归属照样写成功')
  assert.equal(typeof claimed.body.sessionTitle, 'object')
  assert.equal(claimed.body.sessionTitle.ok, false)
  assert.equal(claimed.body.sessionTitle.reason, 'not-live')
  assert.equal(claimed.body.sessionTitle.results[0].sessionId, B)
  assert.equal(claimed.body.sessionTitle.results[0].reason, 'not-live')
  assert.ok(claimed.body.text.includes('已认领岗位'), '失败原因不篡改账本回执文案')
  assert.equal(host.renames.length, 0, '离线会话一次标题都没改')

  const ledgerBytes = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')
  const replay = await harness.manage(body)
  assert.equal(replay.body.ok, true)
  assert.equal(replay.body.sessionTitle.reason, 'replayed', '重放不重复改标题')
  assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), ledgerBytes, '重放不写账本')

  const rejected = await harness.manage({
    action: 'claim', postId: worker, revision: book(dir).posts[worker].revision, targetSessionId: A,
    operationId: 'ui-owner-p4-unloaded-rejected',
  })
  assert.equal(rejected.body.ok, false)
  assert.equal('sessionTitle' in rejected.body, false, '拒绝回执不许出现标题字段')
  assert.equal(host.renames.length, 0)
})

await kase('ST34', 'handoff 到已有会话（toSessionId）：前任离岗/继任在岗双标题，时间取该笔账本事件且 ≤80 字节', async () => {
  const dir = caseDir()
  seedStaffed(dir)
  const host = fakeHost()
  host.addAgent(A, 'A 窗口')
  host.addAgent(B, 'B 窗口')
  const tools = toolsFor(host, dir)

  const r = await tools.handoff.execute(
    { postId: 'demo:asr', toSessionId: B, expectedRevision: 3, operationId: 'op-handoff-existing-b' },
    as(A),
  )
  assert.equal(r.ok, true, `已有会话换任应当成功（${r.code || r.message}）`)
  assert.equal(book(dir).posts['demo:asr'].ownerSessionId, B, '账本归属已换到 B')

  const at = entryOf(dir, 'demo:asr', 'op-handoff-existing-b').at
  const stamp = stampOf(at)
  const titleA = host.titleOf(A)
  const titleB = host.titleOf(B)
  assert.equal(titleA, `${OFF_DUTY_PREFIX}asr ${stamp}`)
  assert.equal(titleB, `${ON_DUTY_PREFIX}asr ${stamp} · B 窗口`)
  assert.equal(r.sessionTitle.at, at, '标题时间必须取这笔 handoff 的账本事件时间')
  assert.equal(r.sessionTitle.results.length, 2)
  const byRole = Object.fromEntries(r.sessionTitle.results.map((row) => [row.role, row]))
  assert.equal(byRole.previousOwner.sessionId, A)
  assert.equal(byRole.newOwner.sessionId, B)
  assert.ok(byRole.previousOwner.title.includes(` ${stamp}`) && byRole.newOwner.title.includes(` ${stamp}`), '两条都用同一账本时间')
  assert.ok(Buffer.byteLength(titleA, 'utf8') <= 80, '前任标题 ≤80 字节')
  assert.ok(Buffer.byteLength(titleB, 'utf8') <= 80, '继任标题 ≤80 字节')
  assert.equal((titleA.match(/【离岗】/gu) || []).length, 1)
  assert.equal((titleB.match(/【在岗】/gu) || []).length, 1)
  assert.equal(host.renames.length, 2)
})

await kase('ST35', 'handoff 拒绝路径：目标已占别的岗 / 版本不符 ⇒ 一条标题都不写、账本不变', async () => {
  // ① 目标 B 已经占着另一个岗
  {
    const dir = caseDir()
    seed(dir, {
      'demo:sys': { postId: 'demo:sys', ...postShape({ name: 'system', layer: 'system', ownerSessionId: BOSS, revision: 2 }) },
      'demo:asr': {
        postId: 'demo:asr',
        ...postShape({
          name: 'asr', ownerSessionId: A, since: '2026-11-20T01:02:03.000Z', revision: 3,
          history: [{ sessionId: A, from: null, to: A, reason: 'claim', operationId: 'seed-a', at: '2026-11-20T01:02:03.000Z' }],
        }),
      },
      'demo:other': {
        postId: 'demo:other',
        ...postShape({
          name: 'other', ownerSessionId: B, since: '2026-11-20T02:00:00.000Z', revision: 2,
          history: [{ sessionId: B, from: null, to: B, reason: 'claim', operationId: 'seed-b', at: '2026-11-20T02:00:00.000Z' }],
        }),
      },
    })
    const host = fakeHost()
    host.addAgent(A, 'A 窗口')
    host.addAgent(B, 'B 窗口')
    const tools = toolsFor(host, dir)
    const before = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')

    const r = await tools.handoff.execute(
      { postId: 'demo:asr', toSessionId: B, expectedRevision: 3, operationId: 'op-handoff-busy' },
      as(A),
    )
    assert.equal(r.ok, false, '目标占着别的岗时必须拒绝')
    assert.equal(r.code, 'SESSION_ALREADY_ASSIGNED')
    assert.equal('sessionTitle' in r, false, '拒绝回执没有标题字段')
    assert.equal(host.renames.length, 0, '拒绝时一条标题都不许写')
    assert.equal(host.titleOf(A), 'A 窗口')
    assert.equal(host.titleOf(B), 'B 窗口')
    assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), before, '账本字节不变')
  }

  // ② 版本不符（页面读到的是旧版本）
  {
    const dir = caseDir()
    seedStaffed(dir) // 当前 rev 3
    const host = fakeHost()
    host.addAgent(A, 'A 窗口')
    host.addAgent(B, 'B 窗口')
    const tools = toolsFor(host, dir)
    const before = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')

    const r = await tools.handoff.execute(
      { postId: 'demo:asr', toSessionId: B, expectedRevision: 2, operationId: 'op-handoff-stale' },
      as(A),
    )
    assert.equal(r.ok, false, '版本不符时必须拒绝')
    assert.equal(r.code, 'REVISION_CONFLICT')
    assert.equal('sessionTitle' in r, false, '拒绝回执没有标题字段')
    assert.equal(host.renames.length, 0, '拒绝时一条标题都不许写')
    assert.equal(book(dir).posts['demo:asr'].ownerSessionId, A, '现任不变')
    assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), before, '账本字节不变')
  }
})

console.log(`\n[session-title] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
console.log(`[session-title] 隔离根目录：${ROOT}`)
if (failed) {
  console.log('失败项：')
  for (const f of failures) console.log(`  - ${f.id} ${f.title}\n    ${f.message}`)
  process.exitCode = 1
}
