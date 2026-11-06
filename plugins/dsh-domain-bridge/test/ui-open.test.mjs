// v0.9.x「新会话自动切前台」的 host 侧：待打开请求文件 + 工具收口挂点 + 只读路由 /state 出口。
//
// 为什么要单独一套：这条链路横跨三个文件（core/ui-open.js 读写、core/tools.js 收口、core/menu.js
// 路由），任何一处口径漂移都是"夹具绿、真机点不动"。这里只做**只读/落盘**的断言，不涉及 GUI
// （浏览器侧靠人点一次验收，见交付说明）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildUiOpenPayload, readUiOpen, recordUiOpen, uiOpenFile, uiOpenRequestFromReceipt } from '../lib/core/ui-open.js'
import { registerTool } from '../lib/adapters/dsh/tools.js'
import { registerMenuRoutes } from '../lib/adapters/dsh/menu.js'
import { buildStateSnapshot } from '../lib/adapters/dsh/state.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ui-open-'))
// 隔离 <home>：本套件所有路径都显式给，这条只是防止任何回退路径读到机器的真实状态目录。
process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(root, 'home')

const stateDir = path.join(root, 'state')
const domainsFile = path.join(root, 'domains.json')
const CALLER = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const CREATED = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'
const CREATED2 = 'session-cccccccc-3333-4333-8333-cccccccccccc'

let passed = 0
const ok = (cond, message) => {
  assert.ok(cond, message)
  passed++
}

// ───────────────────────────────────────────── 1. 文件读写：单条、原子、坏文件不抛
{
  ok(uiOpenFile(stateDir) === path.join(stateDir, 'ui-open.json'), '文件应落在 <stateDir>/ui-open.json')

  const empty = readUiOpen(stateDir)
  ok(empty.ok === true && empty.request === null, '没有文件时应是诚实空态（ok:true / request:null）')

  const first = recordUiOpen(stateDir, { sessionId: CREATED, by: CALLER })
  ok(first.ok === true && first.request.sessionId === CREATED, '记录第一条应成功')
  ok(typeof first.request.at === 'string' && first.request.at.length > 0, 'at 必须自动补上（客户端靠它去重）')
  ok(first.request.by === CALLER, 'by 应原样落下（谁触发的）')

  const second = recordUiOpen(stateDir, { sessionId: CREATED2, at: '2026-10-28T00:00:00.000Z', by: CREATED })
  ok(second.ok === true, '记录第二条应成功')
  const latest = readUiOpen(stateDir)
  ok(latest.request && latest.request.sessionId === CREATED2, '只留最新一条（旧请求被覆盖，不排队）')
  ok(latest.request.at === '2026-10-28T00:00:00.000Z', '显式 at 应原样保留')

  const leftover = fs.readdirSync(stateDir).filter((name) => name.endsWith('.tmp'))
  ok(leftover.length === 0, `原子写不能残留 .tmp 文件（实际 ${JSON.stringify(leftover)}）`)

  // 短号 / 占位字面量不配写盘：写进去界面也 openSession 不到，只会每 3 秒白试一次。
  const short = recordUiOpen(stateDir, { sessionId: 'sess-abc12345' })
  ok(short.ok === false && short.reason === 'invalid-session-id', '短号必须拒绝（invalid-session-id）')
  const placeholder = recordUiOpen(stateDir, { sessionId: '（由宿主自动生成：session-<uuid>）' })
  ok(placeholder.ok === false && placeholder.reason === 'invalid-session-id', '占位字面量必须拒绝')
  ok(readUiOpen(stateDir).request.sessionId === CREATED2, '被拒绝的记录不能覆盖上一条有效请求')

  // 坏文件：如实报错、绝不当成有效请求、绝不抛。
  fs.writeFileSync(uiOpenFile(stateDir), '{ this is not json', 'utf8')
  const broken = readUiOpen(stateDir)
  ok(broken.ok === false && broken.reason === 'invalid-json', '坏 JSON 应回 ok:false / invalid-json')
  ok(broken.request === null, '坏文件里的半截内容绝不能交给界面')
  const invalid = recordUiOpen(stateDir, {})
  ok(invalid.ok === false && invalid.reason === 'missing-session-id', '缺 sessionId 应拒绝写盘')
}

// ───────────────────────────────────────────── 2. 从工具回执里取会话 id（真机形状 + 各种畸形）
{
  ok(uiOpenRequestFromReceipt(null) === null, 'null 回执不产生请求')
  ok(uiOpenRequestFromReceipt({ created: false, session: { id: CREATED } }) === null, 'created:false 不产生请求')

  const real = uiOpenRequestFromReceipt({ created: true, session: { id: CREATED }, self: { id: CALLER } })
  ok(real && real.sessionId === CREATED && real.by === CALLER, '真机形状 {created:true, session:{id}, self:{id}} 应取到 id 与触发者')

  const legacy = uiOpenRequestFromReceipt({ created: true, sessionId: CREATED }, CALLER)
  ok(legacy && legacy.sessionId === CREATED && legacy.by === CALLER, '顶层 sessionId 的旧写法也要兼容，by 用兜底值')

  ok(uiOpenRequestFromReceipt({ created: true, session: null, reason: 'created-but-workspace-attach-failed' }) === null, '建了但宿主没给 id ⇒ 宁可不切，也不猜')
  ok(uiOpenRequestFromReceipt({ created: true, session: { id: '（由宿主自动生成：session-<uuid>）' } }) === null, '占位 id 不产生请求')
}

// ───────────────────────────────────────────── 3. 工具收口挂点：只有 create_domain_session 成功才落一条
{
  const make = (name, receipt) => {
    let captured = null
    registerTool(
      { tools: { register: (definition) => { captured = definition } } },
      { name, execute: async () => receipt },
      { stateDir },
    )
    return captured
  }

  // 先把状态清干净：删掉上面写坏的文件，从空态开始。
  fs.rmSync(uiOpenFile(stateDir), { force: true })
  ok(readUiOpen(stateDir).request === null, '挂点测试从空态开始')

  const create = make('create_domain_session', { created: true, session: { id: CREATED }, self: { id: CALLER } })
  const outcome = await create.execute({}, { agent: { id: CALLER } })
  ok(outcome && outcome.created === true, '挂点不许改工具回执')
  const written = readUiOpen(stateDir)
  ok(written.request && written.request.sessionId === CREATED, 'create 成功后应落下待打开请求')
  ok(written.request.by === CALLER, '触发者应写进 by')

  fs.rmSync(uiOpenFile(stateDir), { force: true })
  const failed = make('create_domain_session', { created: false, reason: 'create-failed' })
  await failed.execute({}, { agent: { id: CALLER } })
  ok(!fs.existsSync(uiOpenFile(stateDir)), 'created:false 不能留下待打开请求')

  const noId = make('create_domain_session', { created: true, session: null, reason: 'created-but-workspace-attach-failed' })
  await noId.execute({}, { agent: { id: CALLER } })
  ok(!fs.existsSync(uiOpenFile(stateDir)), 'created:true 但没有 id ⇒ 不写（不猜一个 id 去切）')

  const other = make('send_to_domain', { created: true, session: { id: CREATED } })
  await other.execute({}, { agent: { id: CALLER } })
  ok(!fs.existsSync(uiOpenFile(stateDir)), '别的工具即使回执里带 created:true 也不许触发')

  // 写盘失败绝不能把工具调用带崩（回执是契约）。
  const notADir = path.join(root, 'not-a-dir')
  fs.writeFileSync(notADir, 'this is a file, not a directory', 'utf8')
  let captured = null
  registerTool(
    { tools: { register: (definition) => { captured = definition } } },
    { name: 'create_domain_session', execute: async () => ({ created: true, session: { id: CREATED }, self: { id: CALLER } }) },
    { stateDir: notADir },
  )
  let threw = null
  let out = null
  try {
    out = await captured.execute({}, { agent: { id: CALLER } })
  } catch (error) {
    threw = error
  }
  ok(threw === null, '待打开请求写盘失败不许把工具调用炸掉')
  ok(out && out.created === true, '写盘失败时工具回执原样返回')
}

// ───────────────────────────────────────────── 4. 只读路由 GET /ui-open
{
  const routes = new Map()
  const fakeServer = {
    register(route) {
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
  }
  const routeCtx = {
    get(name) {
      if (name === 'webServer') return fakeServer
      if (name === 'agents') return { get: () => null }
      return undefined
    },
  }
  const deps = { config: { domainsFile, stateDir, autoOpenSession: true }, commandDefs: [] }
  const dispose = registerMenuRoutes(routeCtx, deps)
  ok(typeof dispose === 'function', 'registerMenuRoutes 应返回 disposer')
  ok(routes.has('/api/dsh-domain-bridge/ui-open'), '应挂上只读路由 /ui-open')

  const makeRes = () => {
    const res = { status: null, body: '', headers: null }
    res.writeHead = (status, headers) => {
      res.status = status
      res.headers = headers || null
    }
    res.end = (body) => {
      res.body = String(body ?? '')
    }
    return res
  }
  const get = async (host) => {
    const res = makeRes()
    await routes.get('/api/dsh-domain-bridge/ui-open')({ method: 'GET', url: '/api/dsh-domain-bridge/ui-open', headers: { host } }, res)
    let body = null
    try {
      body = JSON.parse(res.body)
    } catch {
      body = null
    }
    return { res, body }
  }

  recordUiOpen(stateDir, { sessionId: CREATED2, at: '2026-10-28T01:02:03.000Z', by: CALLER })
  const hit = await get('127.0.0.1:8652')
  ok(hit.res.status === 200, '本机读取应 200')
  ok(hit.body && hit.body.ok === true && hit.body.enabled === true, '默认开关为开（enabled:true）')
  ok(hit.body.uiOpen && hit.body.uiOpen.sessionId === CREATED2, '应原样返回那条待打开请求')
  ok(hit.res.headers && hit.res.headers['cache-control'] === 'no-store', '只读轮询必须 no-store（别让缓存骗过界面）')

  const evil = await get('evil.example:8652')
  ok(evil.res.status === 403, '非本机 Host 必须 403（只读也一样）')

  deps.config.autoOpenSession = false
  const off = await get('127.0.0.1:8652')
  ok(off.body && off.body.enabled === false, 'config.autoOpenSession=false ⇒ enabled:false（客户端只出提示）')
  ok(off.body.uiOpen && off.body.uiOpen.sessionId === CREATED2, '开关关掉仍要返回请求（提示里要带 id）')
  deps.config.autoOpenSession = true

  fs.writeFileSync(uiOpenFile(stateDir), 'not-json-at-all', 'utf8')
  const brokenHit = await get('127.0.0.1:8652')
  ok(brokenHit.res.status === 200, '坏文件也要 200（诚实空态，不能让轮询 500 刷屏）')
  ok(brokenHit.body && brokenHit.body.ok === true && brokenHit.body.uiOpen === null, '坏文件 ⇒ uiOpen:null')
  ok(brokenHit.body && brokenHit.body.readError === 'invalid-json', '坏文件原因要如实带回（readError）')

  dispose()
  ok(!routes.has('/api/dsh-domain-bridge/ui-open'), 'disposer 应摘掉路由')
}

// ───────────────────────────────────────────── 5. /state 带出同一条请求（只增字段，读不到不抛）
{
  fs.rmSync(uiOpenFile(stateDir), { force: true })
  const ctx = { get: () => undefined, agents: { list: () => [], get: () => null } }
  const snapshot = buildStateSnapshot(ctx, { config: { domainsFile, stateDir } })
  ok(snapshot.ok === true, '/state 快照应成功')
  ok(snapshot.uiOpen === null, '没有请求时 uiOpen 必须是 null（不是 undefined）')

  recordUiOpen(stateDir, { sessionId: CREATED, at: '2026-10-28T02:00:00.000Z', by: CALLER })
  const withOpen = buildStateSnapshot(ctx, { config: { domainsFile, stateDir } })
  ok(withOpen.uiOpen && withOpen.uiOpen.sessionId === CREATED, '/state 应带出待打开请求')
  ok(
    JSON.parse(JSON.stringify(withOpen)).uiOpen.sessionId === CREATED,
    '/state 必须能 JSON 无损往返（宿主会拒收 undefined 字段）',
  )

  fs.writeFileSync(uiOpenFile(stateDir), '{broken', 'utf8')
  const broken = buildStateSnapshot(ctx, { config: { domainsFile, stateDir } })
  ok(broken.uiOpen === null, '坏文件时 /state 的 uiOpen 为 null')
  ok(
    Array.isArray(broken.warnings) && broken.warnings.some((line) => line.includes('待打开会话请求')),
    '坏文件必须在 warnings 里留一行原因（不许静默）',
  )

  const payload = buildUiOpenPayload({ stateDir, autoOpenSession: true })
  ok(payload.ok === true && payload.uiOpen === null && payload.readError === 'invalid-json', 'payload 与路由同一口径')
}

console.log(`[ui-open] 用例 ${passed} 条全部通过`)
