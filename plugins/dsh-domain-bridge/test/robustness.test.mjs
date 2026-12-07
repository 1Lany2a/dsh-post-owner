/**
 * dsh-domain-bridge — 鲁棒性回归套件（第 2 轮，2026-10-25）
 *
 * 为什么单独一套：`run-all.mjs` 里的 9 个套件覆盖的是"每条分支能跑通 + 无损 JSON"，
 * 但它们各自只钉自己那块。上一轮（2026-10-24）的 48 条鲁棒性用例住在审计产物目录里，
 * 不进仓库、不随每次提交跑。这一套把**本轮新增的风险面**固化成仓库内可复跑的用例：
 *
 *   A. hub 白名单路由（R01–R10）：只允许本机 / 非 GET 405 / 缺 hub 回 200 可执行空态 /
 *      其它缺文件 404 / v9-tokens.css 必须 text/css / 无 webServer 只降级不抛。
 *   B. blob 文档环境（R11–R15）：`blob:` 里相对 URL 在**解析阶段**就抛错（不是 404）⇒ 页面与
 *      GUI 侧必须用 `location.origin` 拼绝对地址；空态 HTML 与 client.js 都不许出现裸相对 URL。
 *   C. 四级暂停 + 队列（R16–R30）：domain/session/project/global 的键解析、OR 叠加、拦截入队、
 *      list_domain_queue 只读、withdraw_domain_message（按 id / 只给 domain / 别人的要 force）、
 *      global 的 confirm 防误触（缺了必须拒绝且**零写盘**）。
 *   C2. 队列一致性（R53–R57，F-20/F-21/F-22/F-23）：同毫秒入队按 `seq` 定"最新"、
 *      老队列（无 seq）按行序兼容、缺 key 的行不静默跳过、暂停回执的 pending 口径写明。
 *   D. mode:'auto' 判档（R31–R42）：纯函数真值表、90 s 新鲜窗口、读不到存档退化 followup、
 *      端到端四档（followup/steer/inject/离线）、不传 mode 的回执向后兼容。
 *   E. HTTP 写面（R43–R48）：8 条菜单/向导路由、Host 矩阵、**F-06 已修**（Origin/Referer 来源闸
 *      + 只收 application/json ⇒ 跨站简单请求在 handler 之前被 403/415，零副作用）、body 上限 413。
 *   F. 不变式（R49–R52）：12 工具 / 15 路由 / 版本三处一致、隔离纪律（不碰真实 state 与插件包目录）、
 *      发布硬规则（**F-15 已修**：R51 改成正向断言——可执行代码里零盘符硬编码）、坏目录 500 不抛。
 *   G. F-06 口径精确化（R58–R59，2026-10-25 第二轮）：写端点「缺 Origin 且缺 Referer」不再是拒绝理由
 *      （浏览器跨站写请求必带 Origin；缺来源＝非浏览器来源）⇒ 由 JSON 闸兜底放行（R58），
 *      但放行缺 Origin **不会**顺带放行 text/plain 简单请求（R59 仍是 415 + 零副作用）。
 *   H. R13 身份口径统一（R60–R63，2026-10-25）：同一会话在四个工具（list_domain_sessions /
 *      send_to_domain / list_domain_queue / withdraw_domain_message）里的 `self` 必须**逐字同答案**；
 *      覆盖"只写 owners（CLI 交接）/ 只登记在注册册 / 两账都没命中 / 两账命中不同 key（必须报同一份冲突清单）"。
 *
 * 结果口径（与报告 §C 一致）：
 *   - `[PASS]`：断言全过。
 *   - `[KNOWN-FAIL]`：**产品缺陷现状固定**。用例断言"缺陷仍然存在"，所以套件保持绿色；
 *     一旦有人修好，这条会**变红**，逼着把分类从 KNOWN 拿掉（不允许静默腐烂）。
 *     本轮 **0 条**：F-15（R51 硬编码体系根）已修 ⇒ 由 KNOWN 转为 PASS（正向断言：可执行代码
 *     零盘符命中、缺省＝未配置）。**KNOWN 名单为空**，不是"1 条现状固定"。
 *
 * 隔离纪律：所有 fixture 都在 `os.tmpdir()` 下；`DSH_DOMAIN_BRIDGE_HOME` 指向临时目录；
 * 每个 mount 都显式给 `stateDir`/`indexFile`/`domainsFile`；不联网、不建真会话、不改产品代码。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.dirname(here)

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-robustness-r2-'))
/** 绝不让任何一次 mount 落到真实 `<home>/state`（run-all 也会设，但单独跑本套件时得靠自己）。 */
process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(ROOT, 'home')

/** 动态 import：必须在上面的 env 与临时根就位**之后**加载产品（模块求值期就可能读 HOME）。 */
const mod = await import(new URL('../lib/bridge.js', import.meta.url).href)
const hubMod = await import(new URL('../lib/adapters/dsh/hub.js', import.meta.url).href)
const menuMod = await import(new URL('../lib/adapters/dsh/menu.js', import.meta.url).href)
const messagingMod = await import(new URL('../lib/adapters/dsh/messaging.js', import.meta.url).href)
const sharedMod = await import(new URL('../lib/core/shared.js', import.meta.url).href)
const bootstrapMod = await import(new URL('../lib/adapters/dsh/bootstrap.js', import.meta.url).href)
const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))

/** 产品在跑的时候会 warn 一堆分支日志；本套件只关心结果，输出保持干净。 */
const realWarn = console.warn
console.warn = () => {}

const ID = {
  A: 'session-11111111-1111-4111-8111-111111111111',
  B: 'session-22222222-2222-4222-8222-222222222222',
  S: 'session-99999999-9999-4999-8999-999999999999',
}
const PROJECT = 'misas'
const FIXTURE_CWD = path.join(ROOT, 'projects', PROJECT)

/**
 * R50 用：真实运行期目录。**只读它的路径，绝不写它**。
 *
 * 2026-11-02 换掉了原来的取证方式（原来是对整棵树拍内容快照、结束时再拍一张比对）。
 * 旧做法**不可靠**：真实的 state 不是死文件——bridge 自己在跑，每次岗位间消息投递
 * 都会往 `state/ledger/<日期>.jsonl` 追加一条 `kind:work` 事件（真实记账里
 * 2026-11-02 00:36–00:40 能数到 6 条，正好覆盖体系主那次"跑一半随机红"的窗口）。
 * 只要"拍快照"与"比对"之间那几百毫秒里有任何一次真实投递，旧断言就红——
 * 红的是**别人在正常干活**，不是我们写坏了东西。这类红最坏：它教人开始忽略红灯。
 *
 * 新做法只回答一个问题：**本套件有没有往真实 state 写东西**。套件跑起来之前
 * 给 fs 的写入口套一层记录器，目标落在真实 state 目录里就记一笔。这样
 * "我们碰没碰真数据"与"别人有没有在动真数据"彻底分开，断言变成确定性的。
 */
const REAL_STATE = path.join(os.homedir(), '.dsh', 'dsh-domain-bridge', 'state')
const realStateWrites = []
function recordRealStateWrite(api, target) {
  if (typeof target !== 'string' && !Buffer.isBuffer(target)) return
  let resolved = ''
  try {
    resolved = path.resolve(String(target))
  } catch {
    return
  }
  const prefix = REAL_STATE.toLowerCase()
  const lower = resolved.toLowerCase()
  if (lower === prefix || lower.startsWith(`${prefix}${path.sep}`)) realStateWrites.push(`${api} ${resolved}`)
}
const GUARDED_WRITE_APIS = [
  'writeFileSync',
  'appendFileSync',
  'mkdirSync',
  'rmSync',
  'rmdirSync',
  'unlinkSync',
  'renameSync',
  'copyFileSync',
  'truncateSync',
]
for (const api of GUARDED_WRITE_APIS) {
  const original = fs[api]
  if (typeof original !== 'function') continue
  fs[api] = function guardedWrite(...args) {
    recordRealStateWrite(api, args[0])
    // rename/copy 的目的地同样算一次写（"挪进真实 state"和"直接写进去"是一回事）。
    if (api === 'renameSync' || api === 'copyFileSync') recordRealStateWrite(api, args[1])
    return original.apply(fs, args)
  }
}
{
  // openSync 只读打开不算写：按 flags 判断（r+ / w / a / x 才算写意图）。
  const originalOpen = fs.openSync
  fs.openSync = function guardedOpen(target, flags, ...rest) {
    const text = typeof flags === 'string' ? flags : ''
    if (/[wa+]/.test(text)) recordRealStateWrite('openSync', target)
    return originalOpen.call(fs, target, flags, ...rest)
  }
}
const PLUGIN_STATE_EXISTED_AT_START = fs.existsSync(path.join(pluginDir, 'state'))

// ------------------------------------------------------------------ 小工具

function ok(cond, message) {
  assert.ok(cond, message)
}
function eq(actual, expected, message) {
  assert.deepEqual(actual, expected, message)
}
function tmpDir(name) {
  const dir = path.join(ROOT, 'tmp', name)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}

/**
 * R51 用：把注释从 JS 源码里剔掉，字符串内容保留。
 * 为什么要剔：产品代码里"刻意不硬编码某路径"这类**注释**是合规的（它没有运行时语义），
 * 只有**可执行代码**里的盘符字面量才算 F-15。逐字符状态机（代码 / 行注释 / 块注释 /
 * 单引号 / 双引号 / 模板串），足够覆盖本仓库的写法，不追求通用 JS 解析器。
 */
function codeWithoutComments(source) {
  let out = ''
  let state = 'code'
  for (let i = 0; i < source.length; i++) {
    const ch = source[i]
    const next = source[i + 1]
    if (state === 'code') {
      if (ch === '/' && next === '/') {
        state = 'line'
        i++
        continue
      }
      if (ch === '/' && next === '*') {
        state = 'block'
        i++
        continue
      }
      if (ch === "'" || ch === '"' || ch === '`') state = ch
      out += ch
      continue
    }
    if (state === 'line') {
      if (ch === '\n') {
        state = 'code'
        out += ch
      }
      continue
    }
    if (state === 'block') {
      if (ch === '*' && next === '/') {
        state = 'code'
        i++
      }
      continue
    }
    // 字符串 / 模板串：原样保留（里面的盘符路径同样是硬编码），转义对整对跳过。
    if (ch === '\\') {
      out += ch + (next ?? '')
      i++
      continue
    }
    if (ch === state) state = 'code'
    out += ch
  }
  return out
}

/**
 * 工具回执必须**无损 JSON**：不能有 undefined / 函数 / 符号 / bigint / NaN / ±Infinity / -0 /
 * Date / Map / Set / 非纯对象。宿主对这类返回值的报错不点名字段（2026-10-11 真机教训），
 * 所以这里是逐层深扫，不是抽查 key。
 */
function scanLossless(value, trail) {
  const at = trail || '$'
  if (value === null) return
  const type = typeof value
  if (type === 'string' || type === 'boolean') return
  if (type === 'number') {
    if (!Number.isFinite(value)) throw new Error(`${at} 不是有限数字（${String(value)}）`)
    if (Object.is(value, -0)) throw new Error(`${at} 是 -0（JSON 会写成 0，回执不再无损）`)
    return
  }
  if (type === 'undefined') throw new Error(`${at} 是 undefined（工具回执必须无损 JSON）`)
  if (type === 'function' || type === 'symbol' || type === 'bigint') throw new Error(`${at} 是 ${type}`)
  if (Array.isArray(value)) {
    value.forEach((item, index) => scanLossless(item, `${at}[${index}]`))
    return
  }
  if (type === 'object') {
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) {
      throw new Error(`${at} 不是纯对象（${proto?.constructor?.name || 'unknown'}）`)
    }
    for (const key of Object.keys(value)) {
      if (value[key] === undefined) throw new Error(`${at}.${key} 是 undefined`)
      scanLossless(value[key], `${at}.${key}`)
    }
    return
  }
  throw new Error(`${at} 的类型不支持：${type}`)
}

/** 假 res：把 status / headers / body 收起来供断言（与 hub.test.mjs 同一手法）。 */
function fakeRes() {
  const out = { status: null, headers: {}, body: null }
  return {
    out,
    writeHead(status, headers) {
      out.status = status
      out.headers = headers || {}
    },
    end(body) {
      out.body = body === undefined || body === null ? '' : body
    },
  }
}

/**
 * 假 req：handler 会同步挂 data/end 监听，所以用 setImmediate 在下一拍再喂 body。
 * v0.8.17（F-06 修复）：默认带**同源 Origin**——写端点现在校验来源，台面上的 fixture 不该缺这颗章；
 * 专门测拒绝路径的用例显式传 origin/contentType（R45/R47）。
 */
function fakeReq({ method = 'GET', host = '127.0.0.1:2131', origin = 'http://127.0.0.1:2131', url = '/', body = '{}', contentType = 'application/json' } = {}) {
  const handlers = { data: [], end: [], error: [] }
  const req = {
    method,
    url,
    headers: { host, ...(origin ? { origin } : {}), ...(contentType ? { 'content-type': contentType } : {}) },
    on(event, fn) {
      ;(handlers[event] ||= []).push(fn)
      return req
    },
  }
  setImmediate(() => {
    if (method !== 'GET' && method !== 'HEAD' && body !== null) {
      for (const fn of handlers.data) fn(Buffer.from(body, 'utf8'))
    }
    for (const fn of handlers.end) fn()
  })
  return req
}

function makeAgent(id, options = {}) {
  const sent = []
  const agent = { id, session: { header: { cwd: options.cwd === undefined ? FIXTURE_CWD : options.cwd } }, sent }
  for (const name of options.methods === undefined ? ['followup', 'steer', 'inject'] : options.methods) {
    agent[name] = (payload) => sent.push({ mode: name, payload })
  }
  return agent
}

function owner(project, domain, sessionId) {
  return { project, domain, sessionId, since: '2026-10-10T00:00:00.000Z', by: null, note: '' }
}

let bookSeq = 0
function bookFile(name, owners) {
  const file = path.join(ROOT, 'books', `${++bookSeq}-${name}.json`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), owners }, null, 2) + '\n', 'utf8')
  return file
}

let indexSeq = 0
function indexFileWith(missions) {
  const file = path.join(ROOT, 'idx', `${++indexSeq}.json`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify({ generatedAt: new Date().toISOString(), missions }, null, 2) + '\n', 'utf8')
  return file
}

let mountSeq = 0
/** 挂一次插件：所有路径都显式落到临时根，服务全用假实现。 */
function mount(options = {}) {
  const registered = new Map()
  const agents = options.agents ?? []
  const agentsService = {
    list: () => agents,
    get: (id) => agents.find((agent) => agent.id === id) || null,
    roots: () => agents,
  }
  const ctx = { tools: { register: (definition) => registered.set(definition.name, definition) }, agents: agentsService }
  for (const name of [
    'sessionQuery',
    'commands',
    'webServer',
    'sessionController',
    'llm',
    'agentDefaultModel',
    'agentPresets',
    'sessionProjections',
    'sessionTitle',
    'permissionPresets',
  ]) {
    if (options[name] !== undefined) ctx[name] = options[name]
  }
  const config = {
    home: path.join(ROOT, 'home'),
    indexFile: options.indexFile ?? indexFileWith([]),
    domainsFile: options.domainsFile ?? bookFile('empty', {}),
    stateDir: options.stateDir ?? path.join(ROOT, 'state', `m${++mountSeq}`),
    ownerCli: path.join(ROOT, 'tools', 'domain-owner.mjs'),
    ...(options.config || {}),
  }
  mod.default.apply(ctx, config)
  return { ctx, registered, config }
}

/** 所有工具回执的留档：R42 统一做 JSON round-trip 无损校验。 */
const receipts = []
async function call(m, toolName, args = {}, exec = {}, label = toolName) {
  // Legacy delivery behavior is exercised directly after the tool left the public registry.
  const definition = toolName === 'send' ? messagingMod.buildSendTool(m.ctx, m.config) : m.registered.get(toolName)
  ok(Boolean(definition), `${label}：工具 ${toolName} 没注册`)
  const out = await definition.execute(args, exec)
  scanLossless(out, `${label}.<result>`)
  receipts.push({ label, out })
  return out
}

// ------------------------------------------------------------------ 用例登记

const CASES = []
function kase(id, title, fn, options = {}) {
  CASES.push({ id, title, fn, known: options.known === true })
}

// ================================================================ A. hub 白名单路由

const HUB_NAMES = ['hub', 'network', 'topology', 'space.data.js', 'space.json', 'state.json', 'v9-tokens.css', 'communication.css', 'communication.js']

kase('R01', 'hub 路由表只注册预期的 exact 路径', async () => {
  const dir = tmpDir('hub-empty')
  const routes = hubMod.hubRouteDefs({ spaceDir: dir })
  eq(routes.length, HUB_NAMES.length, '路由数应与白名单一致')
  ok(
    routes.every((route) => route.kind === 'exact' && typeof route.handler === 'function'),
    '每条都必须 exact + 有 handler',
  )
  const paths = routes.map((route) => route.path).sort()
  const expected = [
    '/api/dsh-domain-bridge/hub',
    '/api/dsh-domain-bridge/hub/view/network',
    '/api/dsh-domain-bridge/hub/view/state.json',
    '/api/dsh-domain-bridge/hub/view/space.data.js',
    '/api/dsh-domain-bridge/hub/view/space.json',
    '/api/dsh-domain-bridge/hub/view/topology',
    '/api/dsh-domain-bridge/hub/view/v9-tokens.css',
    '/api/dsh-domain-bridge/hub/view/communication.css',
    '/api/dsh-domain-bridge/hub/view/communication.js',
  ].sort()
  eq(paths, expected, '路由路径集合变了（新增/改名都要同步改测试）')
  ok(!paths.some((item) => item.includes('..')), '路径里不许出现 ..')
})

kase('R02', 'hub 白名单只认预期文件名', async () => {
  for (const name of HUB_NAMES) ok(hubMod.hubFileDef(name) !== null, `${name} 应在白名单里`)
  for (const name of ['', '../hub.html', 'hub/../secret', 'hub.html', 'HUB', null, undefined, 'style.css', 'hub/network', 'space.data.js.map']) {
    ok(hubMod.hubFileDef(name) === null, `${String(name)} 不该在白名单里`)
  }
})

kase('R03', 'hub 路由对非本机 Host 一律返回 403', async () => {
  const dir = tmpDir('hub-local')
  const routes = hubMod.hubRouteDefs({ spaceDir: dir })
  for (const route of routes) {
    const res = fakeRes()
    await route.handler({ headers: { host: 'evil.example.com' }, method: 'GET' }, res)
    eq(res.out.status, 403, `${route.path} 非本机应 403`)
    ok(!String(res.out.body).includes('<!doctype'), `${route.path} 不许给页面内容`)
  }
})

kase('R04', 'hub 路由对非 GET 请求一律返回 405', async () => {
  const dir = tmpDir('hub-method')
  const routes = hubMod.hubRouteDefs({ spaceDir: dir })
  for (const route of routes) {
    for (const method of ['POST', 'PUT', 'DELETE']) {
      const res = fakeRes()
      await route.handler({ headers: { host: 'localhost:3048' }, method }, res)
      eq(res.out.status, 405, `${route.path} ${method} 应 405`)
    }
  }
})

kase('R05', '缺 hub.html ⇒ /hub 回 200 + 可执行空态（说清放哪、放什么）', async () => {
  const dir = tmpDir('hub-placeholder')
  const routes = hubMod.hubRouteDefs({ spaceDir: dir })
  const hub = routes.find((route) => route.path.endsWith('/hub'))
  const res = fakeRes()
  await hub.handler({ headers: { host: '127.0.0.1:2131' }, method: 'GET' }, res)
  eq(res.out.status, 200, '缺文件也必须是 200（部署没完成时需要看得懂的空态，不是 500）')
  const html = String(res.out.body)
  ok(html.includes('待部署'), '空态要说清"还没部署"')
  for (const name of ['hub.html', 'network.html', 'topology.html', 'space.data.js', 'space.json']) {
    ok(html.includes(name), `空态要点名需要的文件：${name}`)
  }
  ok(html.includes('spaceDir'), '空态要说清怎么换目录')
})

kase('R06', '缺失的工作台附属资源返回 404 并标识文件名', async () => {
  const dir = tmpDir('hub-missing')
  const routes = hubMod.hubRouteDefs({ spaceDir: dir })
  for (const name of HUB_NAMES.filter((item) => item !== 'hub')) {
    const route = routes.find((item) => item.path.endsWith(`/view/${name}`))
    const res = fakeRes()
    await route.handler({ headers: { host: '127.0.0.1:2131' }, method: 'GET' }, res)
    eq(res.out.status, 404, `${name} 缺席应是 404（不是假页面）`)
    ok(String(res.out.body).includes(`missing: ${hubMod.hubFileDef(name).file}`), `${name} 的 404 应点名文件`)
  }
})

kase('R07', '工作台资源保留原内容与对应 MIME 类型', async () => {
  const dir = tmpDir('hub-filled')
  const contents = {
    hub: '<!doctype html><title>hub</title>',
    network: '<!doctype html><title>net</title>',
    topology: '<!doctype html><title>topo</title>',
    'space.data.js': 'window.SPACE={}',
    'space.json': '{"nodes":[]}',
    'state.json': '{"ok":true}',
    'v9-tokens.css': ':root{--accent:#6ea79a}',
    'communication.css': '.communication-panel{display:grid}',
    'communication.js': 'window.dshCommunicationView={}',
  }
  for (const [name, body] of Object.entries(contents)) {
    fs.writeFileSync(path.join(dir, hubMod.hubFileDef(name).file), body, 'utf8')
  }
  const routes = hubMod.hubRouteDefs({ spaceDir: dir })
  for (const name of HUB_NAMES) {
    const route = routes.find((item) => (name === 'hub' ? item.path.endsWith('/hub') : item.path.endsWith(`/view/${name}`)))
    const res = fakeRes()
    await route.handler({ headers: { host: '127.0.0.1:2131' }, method: 'GET' }, res)
    eq(res.out.status, 200, `${name} 应能发出`)
    eq(String(res.out.body), contents[name], `${name} 应原样发出`)
    eq(res.out.headers['content-type'], hubMod.hubFileDef(name).type, `${name} 的 content-type 必须与白名单一致`)
  }
  const css = routes.find((route) => route.path.endsWith('/view/v9-tokens.css'))
  const res = fakeRes()
  await css.handler({ headers: { host: '127.0.0.1:2131' }, method: 'GET' }, res)
  ok(String(res.out.headers['content-type']).startsWith('text/css'), '严格 MIME：rel=stylesheet 发错类型会被浏览器整份丢掉')
})

kase('R08', 'hub 资源的响应头带 no-store 和 nosniff', async () => {
  const dir = tmpDir('hub-headers')
  for (const name of HUB_NAMES) fs.writeFileSync(path.join(dir, hubMod.hubFileDef(name).file), 'x', 'utf8')
  const routes = hubMod.hubRouteDefs({ spaceDir: dir })
  for (const route of routes) {
    const res = fakeRes()
    await route.handler({ headers: { host: '127.0.0.1:2131' }, method: 'GET' }, res)
    eq(res.out.headers['cache-control'], 'no-store', `${route.path} 必须 no-store（不然改完看不到）`)
    eq(res.out.headers['x-content-type-options'], 'nosniff', `${route.path} 必须 nosniff`)
  }
})

kase('R09', '缺少 webServer 时可降级，注册成功后可撤销所有路由', async () => {
  const noServer = hubMod.registerHubRoutes({ get: () => undefined }, { spaceDir: tmpDir('hub-noserver') })
  ok(typeof noServer === 'function', '拿不到服务也要回一个可调用的 disposer')
  noServer()
  const emptyCtx = hubMod.registerHubRoutes({}, {})
  ok(typeof emptyCtx === 'function', 'ctx 什么都没有也不能抛')
  emptyCtx()

  const registered = []
  const disposed = []
  const server = {
    register(route) {
      registered.push(route)
      return () => disposed.push(route.path)
    },
  }
  const dispose = hubMod.registerHubRoutes({ get: (name) => (name === 'webServer' ? server : undefined) }, { spaceDir: tmpDir('hub-register') })
  eq(registered.length, HUB_NAMES.length, '应注册所有白名单路由')
  dispose()
  eq(disposed.length, HUB_NAMES.length, '应撤销所有已注册路由')
})

kase('R10', '既没 spaceDir 也没 home ⇒ 回空态；有 home 但 <home>/space 里没 hub.html ⇒ 回退包内 space', async () => {
  eq(hubMod.hubDirOf({}), '', "两样都没有 ⇒ 空串（不猜）")
  // v0.8.19 / V02-B：<home>/space 缺席时最后一级回退到包内 <plugin root>/space；
  // 包内也没有（npm 包形态，files 白名单不含 space/）才回到 <home>/space 走空态。
  const bundled = hubMod.packageSpaceDir()
  let bundledUsable = false
  try {
    bundledUsable = fs.statSync(path.join(bundled, 'hub.html')).isFile()
  } catch {
    bundledUsable = false
  }
  const expected = bundledUsable ? bundled : path.join(ROOT, 'h', 'space')
  eq(hubMod.hubDirOf({ home: path.join(ROOT, 'h') }), expected, '缺省 <home>/space（缺席时回退包内 space）')
  const routes = hubMod.hubRouteDefs({})
  const hub = routes.find((route) => route.path.endsWith('/hub'))
  const res = fakeRes()
  await hub.handler({ headers: { host: '127.0.0.1:2131' }, method: 'GET' }, res)
  eq(res.out.status, 200, '拿不到目录也只能给空态（不许 500）')
  ok(String(res.out.body).includes('未配置 spaceDir'), '空态要说清"连目录都没配置"')
})

kase('R52', 'spaceDir 不可读（同名目录）⇒ 500 unreadable，且不抛；路径是普通文件时按缺文件处理', async () => {
  // ① `<dir>/hub.html` 是个**目录** ⇒ Windows 报 EISDIR（不是 ENOENT）⇒ 必须 500 且点名 unreadable。
  const dir = tmpDir('hub-weird')
  fs.mkdirSync(path.join(dir, 'hub.html'))
  fs.mkdirSync(path.join(dir, 'network.html'))
  const routes = hubMod.hubRouteDefs({ spaceDir: dir })
  for (const route of routes.filter((item) => item.path.endsWith('/hub') || item.path.endsWith('/view/network'))) {
    const res = fakeRes()
    await route.handler({ headers: { host: '127.0.0.1:2131' }, method: 'GET' }, res)
    eq(res.out.status, 500, `${route.path} 不可读时应 500（不是谎称 404，也不是假空态）`)
    ok(String(res.out.body).startsWith('unreadable:'), 'body 应明说 unreadable')
  }

  // ② spaceDir 本身是个**普通文件**：Windows 下读 `<file>/hub.html` 报 ENOENT（不是 ENOTDIR），
  //    于是走的是"缺文件"那条诚实分支：/hub 给可执行空态、其它 404。这是平台语义，不是缺陷。
  const fileAsDir = path.join(tmpDir('hub-weird2'), 'not-a-dir')
  fs.writeFileSync(fileAsDir, 'i am a file', 'utf8')
  const routes2 = hubMod.hubRouteDefs({ spaceDir: fileAsDir })
  const hub = fakeRes()
  await routes2.find((route) => route.path.endsWith('/hub')).handler({ headers: { host: '127.0.0.1:2131' }, method: 'GET' }, hub)
  eq(hub.out.status, 200, 'Windows 的 ENOENT 语义下 /hub 仍是可执行空态')
  ok(String(hub.out.body).includes('待部署'), '空态内容照旧')
  const net = fakeRes()
  await routes2.find((route) => route.path.endsWith('/view/network')).handler({ headers: { host: '127.0.0.1:2131' }, method: 'GET' }, net)
  eq(net.out.status, 404, '其它文件照旧 404')
})

// ================================================================ B. blob 文档环境

kase('R11', 'blob 文档里相对 URL 是**解析阶段**抛错（TypeError），不是 404', async () => {
  const base = 'blob:dsh-app://app/index.html'
  let thrown = null
  try {
    // eslint-disable-next-line no-new
    new URL('/api/dsh-domain-bridge/hub', base)
  } catch (error) {
    thrown = error
  }
  ok(thrown instanceof TypeError, `blob 下解析相对 URL 必须抛 TypeError（实际 ${String(thrown)}）`)
  ok(/invalid url|failed to parse/i.test(String(thrown.message)), `错误文案应指向解析失败（实际：${thrown.message}）`)

  let fetchError = null
  try {
    // 相对 URL 在 fetch 里同样是解析期失败；这里不会产生任何网络请求。
    await fetch('/api/dsh-domain-bridge/hub')
  } catch (error) {
    fetchError = error
  }
  ok(fetchError instanceof TypeError, `fetch 相对 URL 必须解析失败（实际 ${String(fetchError)}）`)
  ok(/failed to parse url/i.test(String(fetchError.message)), `真机实测文案是 "Failed to parse URL from …"（实际：${fetchError.message}）`)
})

kase('R12', '同一个相对路径在 http 页面里却能解析（所以 blob 是特例，不是路由缺失）', async () => {
  eq(new URL('/api/dsh-domain-bridge/hub', 'http://127.0.0.1:2131/hub').href, 'http://127.0.0.1:2131/api/dsh-domain-bridge/hub', 'http 下应能拼出绝对地址')
  eq(new URL('http://127.0.0.1:2131/api/dsh-domain-bridge/hub').pathname, '/api/dsh-domain-bridge/hub', '绝对地址不受 base 影响')
})

kase('R13', '插件自己产出的空态 HTML 不含任何相对 URL（放进 blob 也不会坏）', async () => {
  const routes = hubMod.hubRouteDefs({ spaceDir: tmpDir('hub-blob') })
  const hub = routes.find((route) => route.path.endsWith('/hub'))
  const res = fakeRes()
  await hub.handler({ headers: { host: '127.0.0.1:2131' }, method: 'GET' }, res)
  const html = String(res.out.body)
  const patterns = [
    { re: /src\s*=\s*["']\/(?!\/)/, what: 'src="/…"' },
    { re: /href\s*=\s*["']\/(?!\/)/, what: 'href="/…"' },
    { re: /fetch\s*\(\s*["']\//, what: "fetch('/…')" },
    { re: /fetch\s*\(\s*`\//, what: 'fetch(`/…`)' },
  ]
  for (const { re, what } of patterns) ok(!re.test(html), `空态里不许出现相对 URL：${what}`)
})

kase('R14', 'GUI 侧（client.js）所有 /api URL 都走 location.origin，没有裸相对路径', async () => {
  const source = fs.readFileSync(path.join(pluginDir, 'lib', 'client.js'), 'utf8')
  ok(!/(fetch|src\s*=|href\s*=)\s*\(?\s*['"]\/api/.test(source), 'client.js 不许裸用相对 /api 路径（blob 面板会解析失败）')
  ok(/location\.origin/.test(source), 'client.js 必须用 location.origin 拼绝对地址')
  const hubLines = source.split(/\r?\n/).filter((line) => line.includes('/desk') && !/^\s*(?:\/\/|\*)/.test(line))
  ok(hubLines.length > 0, '应能找到岗位台页面（/desk）的地址拼装行')
  ok(hubLines.length === 0 || source.includes('location.origin'), '岗位台地址必须由 location.origin 拼')
  ok(/return `\$\{origin\}\$\{DESK_URL\}/.test(source) || /location\.origin/.test(source), '岗位台 iframe 的 src 必须是绝对地址')
})

kase('R15', 'README 记录 blob 硬约束（blob: / Failed to parse URL / location.origin）', async () => {
  const readme = fs.readFileSync(path.join(pluginDir, 'README.md'), 'utf8')
  ok(readme.includes('blob:dsh-app'), 'README 应写明侧栏面板可能是 blob 文档')
  ok(readme.includes('Failed to parse URL'), 'README 应写明真机实测的报错文案')
  ok(readme.includes('location.origin'), 'README 应给出正确做法')
})

// ================================================================ C. 四级暂停 + 队列

// RETIRED (T16a-1): R22 —— list_domain_queue（暂停队列只读视图）随「暂停」下线：暂停能力在 T12+ 整体移除，队列查询没有承接者。
// 接手者：无（能力取消，不是改名）。历史请看 git 或 test/_retired/README.md 的口径说明。

// RETIRED (T16a-1): R25 —— withdraw_domain_message（撤回队列里的一条）随「暂停」下线：没有队列就没有"撤回"，不是漏搬。
// 接手者：无（能力取消，不是改名）。历史请看 git 或 test/_retired/README.md 的口径说明。

// RETIRED (T16a-1): R53 —— 同毫秒入队的 seq 补齐逻辑属于队列实现；队列随「暂停」下线。
// 接手者：无（能力取消，不是改名）。历史请看 git 或 test/_retired/README.md 的口径说明。

// RETIRED (T16a-1): R55 —— 缺 key 时按同文件反推属于队列实现；队列随「暂停」下线。
// 接手者：无（能力取消，不是改名）。历史请看 git 或 test/_retired/README.md 的口径说明。

// RETIRED (T16a-1): R56 —— 缺 key 且无法反推时的 degraded 报告属于队列实现；队列随「暂停」下线。
// 接手者：无（能力取消，不是改名）。历史请看 git 或 test/_retired/README.md 的口径说明。

kase('R31', 'resolveAutoMode 真值表：空闲一律 followup；在跑按 intent 判档', async () => {
  const table = [
    { running: false, intent: 'correct', want: 'followup' },
    { running: false, intent: 'task', want: 'followup' },
    { running: false, intent: 'context', want: 'followup' },
    { running: true, intent: 'correct', want: 'steer' },
    { running: true, intent: 'task', want: 'followup' },
    { running: true, intent: 'context', want: 'inject' },
    { running: true, intent: undefined, want: 'followup' },
    { running: true, intent: 'bogus', want: 'followup' },
  ]
  for (const row of table) {
    eq(messagingMod.resolveAutoMode({ intent: row.intent, running: row.running }), row.want, `running=${row.running} intent=${String(row.intent)} 应判 ${row.want}`)
  }
})

kase('R32', 'normalizeIntent：三档原样、其余一律 task（新参数不放严）', async () => {
  eq(messagingMod.SEND_INTENTS, ['correct', 'task', 'context'], 'intent 只有三档')
  for (const value of ['correct', 'CORRECT', ' task ', 'context']) {
    ok(messagingMod.SEND_INTENTS.includes(messagingMod.normalizeIntent(value)), `${value} 应归一成三档之一`)
  }
  eq(messagingMod.normalizeIntent('correct'), 'correct', '大小写/空白应被归一')
  for (const value of [undefined, null, '', 'bogus', 42, {}]) {
    eq(messagingMod.normalizeIntent(value), 'task', `${String(value)} 应退回 task`)
  }
})

kase('R33', 'classifyRunningEvidence：空⇒空闲；最后 turn/end⇒空闲；回合没完+tool/call⇒在跑', async () => {
  const now = Date.now()
  const idleEmpty = messagingMod.classifyRunningEvidence([], { now })
  eq(idleEmpty.running, false, '空存档 ⇒ 空闲')
  ok(String(idleEmpty.evidence).includes('空闲'), 'evidence 要说清"为什么这么判"')

  const justEnded = messagingMod.classifyRunningEvidence(
    [
      { type: 'turn/start', time: now - 5000 },
      { type: 'tool/call', time: now - 4000 },
      { type: 'turn/end', time: now - 1000 },
    ],
    { now },
  )
  eq(justEnded.running, false, '最后一个回合已收尾 ⇒ 空闲（1 秒前刚跑完也不算在跑）')

  const inTurn = messagingMod.classifyRunningEvidence(
    [
      { type: 'turn/start', time: now - 5000 },
      { type: 'tool/call', time: now - 3000 },
    ],
    { now },
  )
  eq(inTurn.running, true, '回合没收尾 + 最后一条是 tool/call ⇒ 在跑')
  ok(String(inTurn.evidence).includes('tool/call'), 'evidence 应点名最后一条事件类型')
})

kase('R34', '90 s 新鲜窗口：回合没完但最后一条超过窗口 ⇒ 按空闲处理', async () => {
  const now = Date.now()
  const fresh = messagingMod.classifyRunningEvidence(
    [
      { type: 'turn/start', time: now - 60000 },
      { type: 'custom/unknown', time: now - 3000 },
    ],
    { now },
  )
  eq(fresh.running, true, '回合没收尾且 3 s 前还有写入 ⇒ 在跑')
  const stale = messagingMod.classifyRunningEvidence(
    [
      { type: 'turn/start', time: now - 200000 },
      { type: 'custom/unknown', time: now - 100000 },
    ],
    { now },
  )
  eq(stale.running, false, '超过 90 s 新鲜窗口 ⇒ 按空闲处理（失败方向永远是空闲）')
  ok(String(stale.evidence).includes('90'), 'evidence 要说出窗口大小')
  eq(messagingMod.AUTO_RUNNING_FRESH_MS, 90000, '新鲜窗口常量应为 90 s')
})

kase('R34b', 'P1-2 顺序无关：同一份事件数组升序/降序/乱序，结论必须相同（改前倒序会把闲置判成在跑）', async () => {
  const now = Date.now()
  const ended = [
    { type: 'turn/start', time: now - 9000, seq: 1 },
    { type: 'assistant/message', time: now - 8000, seq: 2 },
    { type: 'turn/end', time: now - 7000, seq: 3 },
  ]
  const inTurn = [
    { type: 'turn/start', time: now - 5000, seq: 1 },
    { type: 'tool/call', time: now - 2000, seq: 2 },
  ]
  const reversed = (rows) => rows.slice().reverse()
  const shuffled = (rows) => [rows[1], ...rows.slice(2), rows[0]]
  for (const [label, rows] of [['已收尾', ended], ['回合开着', inTurn]]) {
    const asc = messagingMod.classifyRunningEvidence(rows, { now })
    const desc = messagingMod.classifyRunningEvidence(reversed(rows), { now })
    const mix = messagingMod.classifyRunningEvidence(shuffled(rows), { now })
    eq(desc.running, asc.running, `${label}：倒序输入结论必须与升序相同`)
    eq(mix.running, asc.running, `${label}：乱序输入结论必须与升序相同`)
  }
  eq(
    messagingMod.classifyRunningEvidence(reversed(ended), { now }).running,
    false,
    '倒序的"已收尾"不得被判成在跑（改前实测 running=true ⇒ intent=correct 就发 steer、打散前缀缓存）',
  )
  eq(messagingMod.classifyRunningEvidence(reversed(inTurn), { now }).running, true, '倒序的"回合开着"仍要判在跑')
  eq(
    messagingMod.classifyRunningEvidence([{ type: 'turn/end', seq: 3 }, { type: 'turn/start', seq: 1 }], { now }).running,
    false,
    '没有 time 时按 seq 排：倒序也不得判成在跑',
  )
  const unordered = messagingMod.classifyRunningEvidence([{ type: 'turn/start' }, { type: 'turn/end' }], { now })
  eq(unordered.running, false, '既没 time 也没 seq ⇒ 判不出先后，按空闲处理（失败方向永远是空闲）')
  ok(String(unordered.evidence).includes('空闲'), '排不了序时必须说清"为什么按空闲处理"')
})

kase('R35', 'isLikelyRunning：无服务/读失败⇒空闲；readSession 回退可用；永不抛', async () => {
  const none = await messagingMod.isLikelyRunning({}, ID.A)
  eq(none.running, false, '没有 sessionQuery ⇒ 空闲')
  eq(none.source, 'no-service', 'source 应如实说 no-service')

  const noId = await messagingMod.isLikelyRunning({}, '')
  eq(noId.running, false, '拿不到会话 id ⇒ 空闲')

  const throwing = {
    async listEvents() {
      throw new Error('boom')
    },
  }
  const failed = await messagingMod.isLikelyRunning({ get: (name) => (name === 'sessionQuery' ? throwing : undefined) }, ID.A)
  eq(failed.running, false, '读存档失败 ⇒ 空闲（永不抛）')
  eq(failed.source, 'read-failed', 'source 应如实说 read-failed')

  const viaRead = {
    async readSession() {
      return { events: [{ type: 'turn/start', time: Date.now() }, { type: 'tool/call', time: Date.now() }] }
    },
  }
  const fell = await messagingMod.isLikelyRunning({ get: (name) => (name === 'sessionQuery' ? viaRead : undefined) }, ID.A)
  eq(fell.running, true, 'listEvents 缺席时应退 readSession().events 并判为在跑')
  eq(fell.source, 'readSession', 'source 应说 readSession')
})

/** 端到端用的假存档：只实现 listEvents（最轻的那条路）。 */
function sessionQueryWithEvents(events) {
  return { async listEvents() { return events } }
}

kase('R36', '端到端：auto + 空闲 ⇒ 实际用 followup（不用 steer，避免打散前缀缓存）', async () => {
  const now = Date.now()
  const agent = makeAgent(ID.A)
  const out = await call(
    mount({ agents: [agent], sessionQuery: sessionQueryWithEvents([{ type: 'turn/start', time: now - 5000 }, { type: 'turn/end', time: now - 3000 }]) }),
    'send',
    { target: ID.A, message: '排下一轮', mode: 'auto', intent: 'correct' },
    { agent: makeAgent(ID.S) },
    'R36/send',
  )
  eq(out.delivered, true, '应真的投出去')
  eq(out.mode, 'followup', '空闲 ⇒ followup')
  eq(out.resolvedMode, 'followup', 'resolvedMode 应回显')
  eq(out.resolvedBy, 'auto-idle', 'resolvedBy 应是 auto-idle')
  eq(out.intent, 'correct', 'intent 应回显（即使被降级成 followup）')
  eq(agent.sent.length, 1, '应投 1 条')
  eq(agent.sent[0].mode, 'followup', '实际调用的是 followup')
  ok(String(out.runningEvidence).includes('空闲'), 'runningEvidence 要说清依据')
})

kase('R37', '端到端：auto + 在跑 + correct ⇒ 实际用 steer', async () => {
  const now = Date.now()
  const agent = makeAgent(ID.A)
  const out = await call(
    mount({ agents: [agent], sessionQuery: sessionQueryWithEvents([{ type: 'turn/start', time: now - 5000 }, { type: 'tool/call', time: now - 3000 }]) }),
    'send',
    { target: ID.A, message: '这里改一下', mode: 'auto', intent: 'correct' },
    { agent: makeAgent(ID.S) },
    'R37/send',
  )
  eq(out.delivered, true, '应投出去')
  eq(out.mode, 'steer', '在跑 + correct ⇒ steer')
  eq(out.resolvedBy, 'auto-running', 'resolvedBy 应是 auto-running')
  eq(agent.sent[0].mode, 'steer', '实际调用的是 steer')
})

kase('R38', '端到端：auto + 在跑 + context ⇒ 实际用 inject（零成本入队）', async () => {
  const now = Date.now()
  const agent = makeAgent(ID.A)
  const out = await call(
    mount({ agents: [agent], sessionQuery: sessionQueryWithEvents([{ type: 'turn/start', time: now - 5000 }, { type: 'tool/call', time: now - 3000 }]) }),
    'send',
    { target: ID.A, message: '只补上下文', mode: 'auto', intent: 'context' },
    { agent: makeAgent(ID.S) },
    'R38/send',
  )
  eq(out.delivered, true, '应投出去')
  eq(out.mode, 'inject', '在跑 + context ⇒ inject')
  eq(agent.sent[0].mode, 'inject', '实际调用的是 inject')
})

kase('R39', '向后兼容：不传 mode 的回执**不含** auto 字段（与旧版逐字一致）', async () => {
  const agent = makeAgent(ID.A)
  const out = await call(mount({ agents: [agent] }), 'send', { target: ID.A, message: '普通投递' }, { agent: makeAgent(ID.S) }, 'R39/send')
  eq(out.mode, 'followup', '不传 mode ⇒ followup')
  for (const key of ['resolvedMode', 'resolvedBy', 'intent', 'runningEvidence']) {
    eq(Object.prototype.hasOwnProperty.call(out, key), false, `不传 mode 时回执不该多 ${key}`)
  }
})

kase('R40', '端到端：auto + 离线 ⇒ 不投递、不唤活、resolvedBy=offline / resolvedMode=null', async () => {
  const agentDefaultModel = {
    currentSelection: () => ({ provider: 'p', model: 'm' }),
    saveSelection: () => {},
  }
  const out = await call(
    mount({ agents: [], agentDefaultModel }),
    'send',
    { target: ID.A, message: '离线目标', mode: 'auto', intent: 'correct' },
    { agent: makeAgent(ID.S) },
    'R40/send',
  )
  eq(out.delivered, false, '离线不投递')
  eq(out.resolvedBy, 'offline', 'resolvedBy 应是 offline')
  eq(out.resolvedMode, null, '离线没有"在不在跑"可言 ⇒ resolvedMode=null')
  eq(typeof out.reason, 'string', '必须给出明确的 reason（不能含糊成 unreachable）')
  eq(Object.prototype.hasOwnProperty.call(out, 'woke'), false, '没开 wake ⇒ 回执不该出现 woke（不替你唤活）')
  const stateDir = path.join(ROOT, 'state', 'r40')
  eq(fs.existsSync(path.join(stateDir, 'inbox')), false, '离线不排队：不该产生队列文件')
})

kase('R42', '本轮所有工具回执都无损 JSON（逐层深扫 + JSON round-trip）', async () => {
  ok(receipts.length >= 5, `本轮应留档至少 5 份回执（实际 ${receipts.length}）`)
  for (const { label, out } of receipts) {
    scanLossless(out, label)
    eq(JSON.parse(JSON.stringify(out)), out, `${label} 的回执 JSON round-trip 后必须完全相等`)
  }
})

// ================================================================ E. HTTP 写面（F-06 已修）

function menuFixture(options = {}) {
  const registered = []
  const disposed = []
  const sideEffects = []
  const agents = options.agents ?? []
  const commandDefs = [
    {
      name: 'pause',
      handler: async (opts) => {
        sideEffects.push(opts)
        return { kind: 'success', text: '已暂停（fixture）' }
      },
    },
  ]
  const server = {
    register(route) {
      registered.push(route)
      return () => disposed.push(route.path)
    },
  }
  const services = {
    webServer: server,
    commands: { register: () => () => {}, find: () => null },
    agents: { list: () => agents, roots: () => agents, get: (id) => agents.find((item) => item.id === id) || null },
  }
  const ctx = { get: (name) => services[name], ...services }
  const deps = {
    config: { home: path.join(ROOT, 'home') },
    defs: {},
    runInitialize: async () => ({ ok: true }),
    commandDefs,
  }
  const dispose = menuMod.registerMenuRoutes(ctx, deps)
  return { registered, disposed, sideEffects, dispose }
}

kase('R43', '菜单路由恰好 7 条 exact，含宿主用户岗位管理；旧菜单别名与向导路由必须不在', async () => {
  const fixture = menuFixture()
  const paths = fixture.registered.map((route) => route.path).sort()
  /* 2026-11-28（用户项4）：新增两条项目文件的受控出口——
     GET  project-files（列出账本 / PROJECT.md / CHANGELOG.md 的实际路径）
     POST open-reveal  （在资源管理器里定位白名单文件，**只接受项目名+种类，不接受路径**）。 */
  const expected = [
    '/api/dsh-domain-bridge/health',
    '/api/dsh-domain-bridge/hub/manage',
    '/api/dsh-domain-bridge/hub/open-reveal',
    '/api/dsh-domain-bridge/hub/project-files',
    '/api/dsh-domain-bridge/run',
    '/api/dsh-domain-bridge/state',
    '/api/dsh-domain-bridge/ui-open',
  ].sort()
  eq(paths, expected, '菜单路由集合变了')
  for (const gone of ['/api/dsh-domain-bridge/menu', '/api/dsh-domain-bridge/handoff-wizard', '/api/dsh-domain-bridge/handoff-wizard/data', '/api/dsh-domain-bridge/handoff-wizard/run']) {
    ok(!paths.includes(gone), `${gone} 必须不再注册（旧公开面已收口）`)
  }
  ok(fixture.registered.every((route) => route.kind === 'exact'), '每条都必须 exact')
  fixture.dispose()
  eq(fixture.disposed.length, expected.length, 'disposer 应撤掉所有路由')
})

kase('R44', '菜单路由对非本机 Host 一律返回 403', async () => {
  const fixture = menuFixture({ agents: [makeAgent(ID.A)] })
  for (const route of fixture.registered) {
    const res = fakeRes()
    await route.handler(fakeReq({ method: 'GET', host: 'evil.example.com', url: route.path }), res)
    eq(res.out.status, 403, `${route.path} 非本机应 403`)
  }
})

kase('R45', 'F-06 修复：跨站 Origin 的 POST /run 在 handler 之前 403，且零副作用', async () => {
  const fixture = menuFixture({ agents: [makeAgent(ID.A)] })
  const run = fixture.registered.find((route) => route.path.endsWith('/run'))
  const res = fakeRes()
  await run.handler(
    fakeReq({
      method: 'POST',
      host: '127.0.0.1:2131',
      origin: 'http://evil.example.com',
      url: '/api/dsh-domain-bridge/run',
      body: JSON.stringify({ command: 'pause', sessionId: ID.A, input: 'self' }),
    }),
    res,
  )
  // 旧行为：只校验 Host ⇒ 跨站简单请求照样打到 handler（F-06）。现在来源闸先拒。
  eq(res.out.status, 403, `跨站写必须 403（实际 ${res.out.status}）`)
  const payload = JSON.parse(String(res.out.body))
  eq(payload.ok, false, '拒绝体必须是 ok:false')
  eq(payload.reason, 'cross-origin-write', '拒绝原因必须明确（cross-origin-write）')
  eq(fixture.sideEffects.length, 0, '被拒绝的跨站请求不许产生任何副作用')
})

kase('R46', '对照组：同源 Origin 与桌面 dsh-app://app 的 POST /run 都照旧执行', async () => {
  // 同源（浏览器 GUI）与 dsh-app://app（桌面壳里的客户端插件）都必须向后兼容。
  for (const origin of ['http://127.0.0.1:2131', 'dsh-app://app']) {
    const fixture = menuFixture({ agents: [makeAgent(ID.A)] })
    const run = fixture.registered.find((route) => route.path.endsWith('/run'))
    const res = fakeRes()
    await run.handler(
      fakeReq({
        method: 'POST',
        host: '127.0.0.1:2131',
        origin,
        url: '/api/dsh-domain-bridge/run',
        body: JSON.stringify({ command: 'pause', sessionId: ID.A, input: 'self' }),
      }),
      res,
    )
    eq(res.out.status, 200, `来源「${origin}」应放行（实际 ${res.out.status}）`)
    eq(fixture.sideEffects.length, 1, `来源「${origin}」应执行一次`)
  }
})

kase('R47', 'F-06 修复：text/plain 免预检也过不去 —— 跨站 403、同源非 JSON 415，均零副作用', async () => {
  const fixture = menuFixture({ agents: [makeAgent(ID.A)] })
  const run = fixture.registered.find((route) => route.path.endsWith('/run'))

  // ① 跨站 + text/plain（CORS 简单请求，浏览器不预检）：来源闸先拦，根本读不到 body。
  const cross = fakeRes()
  await run.handler(
    fakeReq({
      method: 'POST',
      host: '127.0.0.1:2131',
      origin: 'http://evil.example.com',
      contentType: 'text/plain;charset=UTF-8',
      url: '/api/dsh-domain-bridge/run',
      body: JSON.stringify({ command: 'pause', sessionId: ID.A, input: 'self' }),
    }),
    cross,
  )
  eq(cross.out.status, 403, `跨站 text/plain 必须 403（实际 ${cross.out.status}）`)
  eq(JSON.parse(String(cross.out.body)).reason, 'cross-origin-write', '拒绝原因应为 cross-origin-write')
  eq(fixture.sideEffects.length, 0, '跨站请求不许有副作用')

  // ② 同源但 content-type 不是 JSON ⇒ 415（挡住"用简单请求伪装成本机页面"的路子）。
  const wrongType = fakeRes()
  await run.handler(
    fakeReq({
      method: 'POST',
      host: '127.0.0.1:2131',
      origin: 'http://127.0.0.1:2131',
      contentType: 'text/plain;charset=UTF-8',
      url: '/api/dsh-domain-bridge/run',
      body: JSON.stringify({ command: 'pause', sessionId: ID.A, input: 'self' }),
    }),
    wrongType,
  )
  eq(wrongType.out.status, 415, `同源非 JSON 必须 415（实际 ${wrongType.out.status}）`)
  eq(JSON.parse(String(wrongType.out.body)).reason, 'unsupported-media-type', '拒绝原因应为 unsupported-media-type')
  eq(fixture.sideEffects.length, 0, '非 JSON 写请求同样不许有副作用')
  eq(
    Object.prototype.hasOwnProperty.call(cross.out.headers, 'access-control-allow-origin'),
    false,
    '响应没有 ACAO：跨站读不到结果，而且现在连副作用都没有',
  )
})

kase('R48', 'body 边界：超 64 KB ⇒ 413 body-too-large；坏 JSON ⇒ 空对象不当合法命令', async () => {
  const fixture = menuFixture({ agents: [makeAgent(ID.A)] })
  const run = fixture.registered.find((route) => route.path.endsWith('/run'))

  const huge = fakeRes()
  await run.handler(
    fakeReq({ method: 'POST', host: '127.0.0.1:2131', url: '/api/dsh-domain-bridge/run', body: 'x'.repeat(70000) }),
    huge,
  )
  eq(huge.out.status, 413, '超过上限应 413（不是静默截断成空对象）')
  const hugeBody = JSON.parse(String(huge.out.body))
  eq(hugeBody.reason, 'body-too-large', "reason 应为 body-too-large")
  eq(fixture.sideEffects.length, 0, '被拒绝的请求不许产生副作用')

  const broken = fakeRes()
  await run.handler(
    fakeReq({ method: 'POST', host: '127.0.0.1:2131', url: '/api/dsh-domain-bridge/run', body: 'not json at all' }),
    broken,
  )
  eq(broken.out.status, 200, '坏 JSON 退化成空对象，由命令层回"未知命令"')
  eq(JSON.parse(String(broken.out.body)).ok, false, '空对象不该被执行成成功命令')
  eq(fixture.sideEffects.length, 0, '坏 JSON 不许产生副作用')
})

// ================================================================ F. 不变式

kase('R50', '隔离纪律：不碰真实 state、不往插件包目录写运行期数据', async () => {
  if (!PLUGIN_STATE_EXISTED_AT_START) {
    eq(fs.existsSync(path.join(pluginDir, 'state')), false, '运行期数据不得写进插件包目录')
  }
  // 自检：检测器本身必须先被证明会命中，否则"零命中"只说明检测器坏了（R51 同理）。
  eq(fs.writeFileSync.name, 'guardedWrite', '记录器没装上：fs.writeFileSync 还是原函数（断言会变成永远为真）')
  const baseline = realStateWrites.length
  recordRealStateWrite('self-check', path.join(REAL_STATE, 'probe-not-written'))
  eq(realStateWrites.length, baseline + 1, '检测器自检失败：真实 state 下的路径没被识别成写')
  realStateWrites.splice(baseline, 1) // 自检不留痕
  eq(realStateWrites, [], `本套件不许往真实 state 写任何东西（命中：${realStateWrites.join(' | ') || '无'}）`)
  // 本套件自己的 home 也必须落在临时根里。
  ok(String(process.env.DSH_DOMAIN_BRIDGE_HOME).startsWith(ROOT), 'DSH_DOMAIN_BRIDGE_HOME 必须指向临时根')
})

kase('R51', 'F-15 已修：产品代码（可执行部分）里检测不到盘符硬编码', async () => {
  // 检测器自己也不许写死机器路径：用片段拼出正则。
  const segment = ['xiang', 'mu'].join('')
  // 盘符字面量的判据：字母前不紧挨字母（排除 http:// 这类协议）+ 一个字母 + 冒号 +
  // 一两个分隔符 + 一个路径字符（也认反斜杠转义的写法）。注释先剔掉：注释里
  // 说"不要硬编码某路径"是合规的，只有可执行代码里的盘符字面量才算 F-15。
  const machinePath = new RegExp(`(?:^|[^A-Za-z])[A-Za-z]:[\\\\/]{1,2}(?=[A-Za-z0-9_.'"])`)
  // 检测器自检：样例必须命中、URL 协议必须不命中——否则"零命中"可能只是检测器坏了。
  ok(machinePath.test(['Q:', '\\', 'sample-root'].join('')), '检测器自检失败：样例盘符路径未命中')
  ok(!machinePath.test('http://127.0.0.1:2131'), '检测器不该把 URL 协议误判成盘符路径')

  const offenders = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.js')) {
        const code = codeWithoutComments(fs.readFileSync(full, 'utf8'))
        if (machinePath.test(code)) offenders.push(path.relative(pluginDir, full).replace(/\\/g, '/'))
      }
    }
  }
  walk(path.join(pluginDir, 'lib'))
  eq(offenders, [], `产品代码可执行部分不许有盘符硬编码（命中：${offenders.join(', ') || '无'}）`)

  // 上一轮唯一被点名的文件：连注释一起干净，而且那个盘符缺省常量已经删掉。
  // wave8 收口波：core 的转发层已删，直接读实现文件
  const bootstrapText = fs.readFileSync(path.join(pluginDir, 'lib/adapters/dsh/bootstrap.js'), 'utf8')
  ok(!bootstrapText.includes(['D:', '\\', segment].join('')), 'bootstrap.js 里不许再出现本机体系根字样（注释也不行）')
  eq(bootstrapMod.DEFAULT_SYSTEM_ROOT, undefined, '盘符缺省常量 DEFAULT_SYSTEM_ROOT 必须删掉（缺省＝未配置）')

  // 配置链（高→低）：显式 config.systemRoot > DSH_SYSTEM_ROOT > <home>/config.json > ''（未配置）。
  const savedRootEnv = process.env.DSH_SYSTEM_ROOT
  const explicitRoot = path.join(ROOT, 'sys-explicit')
  const envRoot = path.join(ROOT, 'sys-env')
  try {
    process.env.DSH_SYSTEM_ROOT = envRoot
    eq(bootstrapMod.resolveSystemRoot({ systemRoot: explicitRoot }), path.resolve(explicitRoot), '显式 config.systemRoot 必须赢过环境变量')
    eq(bootstrapMod.resolveSystemRoot({}), path.resolve(envRoot), '没有显式配置时 DSH_SYSTEM_ROOT 生效')
    delete process.env.DSH_SYSTEM_ROOT
    eq(bootstrapMod.resolveSystemRoot({}), '', '三处都没有值 ⇒ 空字符串（未配置），绝不猜盘符路径')
  } finally {
    if (savedRootEnv === undefined) delete process.env.DSH_SYSTEM_ROOT
    else process.env.DSH_SYSTEM_ROOT = savedRootEnv
  }
})

// ================================================================ G. F-06 口径精确化（缺 Origin）

kase(
  'R58',
  'F-06 精确口径：无 Origin 无 Referer + application/json + 回环 Host ⇒ 放行且恰好执行一次',
  async () => {
    // 这条用例的唯一目的是**防止将来有人把「两者都缺」改回拒绝**。
    // 口径理由：浏览器发起的跨站写请求必带 Origin（CSRF 本来就是浏览器发起的），所以缺来源章
    // 说明这不是浏览器跨站请求（curl / 本地脚本 / 把 Origin 剥掉的桌面壳代理）。桌面壳客户端插件
    // （lib/client.js）用相对 URL 发 POST，到底带不带 Origin 在不重启的前提下无法实测——旧口径
    // 「缺 Origin 就拒」会让重启后的换届面板与命令菜单全部 403，等于自家客户端被自己打死。
    const fixture = menuFixture({ agents: [makeAgent(ID.A)] })
    const run = fixture.registered.find((route) => route.path.endsWith('/run'))
    const res = fakeRes()
    await run.handler(
      fakeReq({
        method: 'POST',
        host: '127.0.0.1:2131',
        // fakeReq 只在 origin 为真值时才写这个头，也不写 Referer ⇒ 请求里两个来源章都缺。
        origin: null,
        url: '/api/dsh-domain-bridge/run',
        body: JSON.stringify({ command: 'pause', sessionId: ID.A, input: 'self' }),
      }),
      res,
    )
    eq(res.out.status, 200, `缺 Origin/Referer 的非浏览器写请求应放行（实际 ${res.out.status}）`)
    const payload = JSON.parse(String(res.out.body))
    eq(payload.ok, true, '放行就必须真的执行（不是"放行但回失败"）')
    eq(payload.kind, 'success', `回执 kind 应为 success（实际 ${String(payload.kind)}）`)
    eq(fixture.sideEffects.length, 1, '必须恰好执行一次')
  },
)

kase(
  'R59',
  'F-06 精确口径：无 Origin 无 Referer + text/plain ⇒ 415 且零副作用（放行缺来源不顺带放行简单请求）',
  async () => {
    // 缺 Origin 放行的前提是 JSON 闸还在：浏览器跨站的 text/plain 是免预检的简单请求，
    // 它同样缺不了 Origin（浏览器会给它盖上外站的 Origin）——但即便有人把 Origin 剥掉，
    // 也必须卡在 content-type 这一层，否则"放宽缺 Origin"就成了"放宽简单请求"。
    const fixture = menuFixture({ agents: [makeAgent(ID.A)] })
    const run = fixture.registered.find((route) => route.path.endsWith('/run'))
    const res = fakeRes()
    await run.handler(
      fakeReq({
        method: 'POST',
        host: '127.0.0.1:2131',
        origin: null,
        contentType: 'text/plain;charset=UTF-8',
        url: '/api/dsh-domain-bridge/run',
        body: JSON.stringify({ command: 'pause', sessionId: ID.A, input: 'self' }),
      }),
      res,
    )
    eq(res.out.status, 415, `缺来源的 text/plain 必须 415（实际 ${res.out.status}）`)
    eq(JSON.parse(String(res.out.body)).reason, 'unsupported-media-type', '拒绝原因应为 unsupported-media-type')
    eq(fixture.sideEffects.length, 0, '被 415 挡下的请求不许产生任何副作用')
  },
)

// ================================================================ H. R13 身份口径统一（2026-10-25）
//
// 缺陷（R13）：同一个会话在同一插件里给出**两种身份答案**。实测：`tixiweihu:test` 用 CLI
// `node tools/domain-owner.mjs claim test --session <新会话> --force` 交接（CLI 只写 owners，
// 不写 registrations）后，`list_domain_sessions` 说 `self.onDuty:true`，
// `list_domain_queue` / `withdraw_domain_message` 说 `self.onDuty:false`。
// 根因：identity 的 `self` 各算一份——pause.js 的两处 `describe(exec?.agent, emptyIndex())` 压根没传在任表
// （onDuty 恒 false），send_to_domain 的主路径只并了 owners。修法：判定收敛到
// `dutiesOf()` / `dutyVerdictOf()` / `describeSelf()` 一个出口，**两只账都读**。
// 下面四条用例锁的就是"四个工具逐字同答案"，以及两账冲突时必须**照实报冲突**（不静默挑一个）。

/** Write a legacy registry fixture with a top-level registrations section. */
function bookFileWithRegistrations(name, owners, registrations) {
  const file = bookFile(name, owners)
  const doc = JSON.parse(fs.readFileSync(file, 'utf8'))
  doc.registrations = registrations
  fs.writeFileSync(file, JSON.stringify(doc, null, 2) + '\n', 'utf8')
  return file
}

function registrationRecord(key, layer, project, domain, sessionId) {
  return { key, layer, project, domain, sessionId, since: '2026-10-21T00:00:00.000Z', by: null, title: '', note: '' }
}

/**
 * 取 R13 的四个工具回执。四者都是只读或不写盘的调用方式，所以同一本册子可以连跑：
 *   list_domain_sessions {} / send_to_domain dryRun / list_domain_queue {} / withdraw_domain_message 缺参（invalid 回执也带 self）。
 * target 一律用**完整会话 id** 直投：R13 测的是 `self`，不该被"声明的目标解析"干扰。
 */
async function receiptsOfFourTools(agent, label, extra = {}) {
  const m = mount({ agents: [agent], ...extra })
  return {
    list_domain_sessions: await call(m, 'list_domain_sessions', {}, { agent }, `${label}/list_domain_sessions`),
    send_to_domain: await call(
      m,
      'send',
      { target: ID.A, message: 'R13 身份口径用例（dryRun，不投递）', dryRun: true },
      { agent },
      `${label}/send_to_domain`,
    ),
    list_domain_queue: await call(m, 'list_domain_queue', {}, { agent }, `${label}/list_domain_queue`),
    withdraw_domain_message: await call(m, 'withdraw_domain_message', {}, { agent }, `${label}/withdraw_domain_message`),
  }
}

/** 四个工具 `self` 上**必须逐字相同**的那几个字段。 */
function pickDuty(self) {
  return {
    onDuty: self.onDuty,
    dutyDomain: self.dutyDomain,
    dutyDomainKey: self.dutyDomainKey,
    dutyDomainKeys: self.dutyDomainKeys,
    dutyLayer: self.dutyLayer,
    dutyLayers: self.dutyLayers,
    dutyConflict: self.dutyConflict,
  }
}

/** 断言四个工具的 self 身份**逐字相同**，返回那一份判定（后续用例继续断言它的内容）。 */
function assertSameIdentity(receipts, label) {
  const names = Object.keys(receipts)
  const first = pickDuty(receipts[names[0]].self)
  for (const name of names.slice(1)) {
    eq(pickDuty(receipts[name].self), first, `${label}：${name} 的 self 身份与 ${names[0]} 不一致（R13 复现）`)
  }
  return first
}

kase('R60', '1.0 身份口径：send 的 self 与 board 的在岗视图来自同一份 posts.json', async () => {
  // 1.0 替身：旧 R13 钉的是"四个工具 self 逐字一致"，那四个工具已经下线。
  // 现在能回答"我在不在岗"的只有两处：send 回执里的 self、board 里的 ownerSessionId。
  // 它们必须同源——否则又是"两个答案"。
  const stateDir = path.join(ROOT, 'state', `r13-${Math.random().toString(36).slice(2, 8)}`)
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(
    path.join(stateDir, 'posts.json'),
    JSON.stringify({
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      seq: { p: 3 },
      posts: {
        'p:p1': {
          postId: 'p:p1',
          name: 'asr',
          layer: 'domain',
          project: 'p',
          ownerSessionId: ID.S,
          since: '2026-11-02T00:00:00.000Z',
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
        },
      },
    }),
    'utf8',
  )
  const m = mount({ stateDir, agents: [makeAgent(ID.S), makeAgent(ID.C)] })
  const board = await call(m, 'board', { refresh: true }, { agent: makeAgent(ID.S) }, 'r60/board')
  eq(board.ok, true, 'R60/a board 要能用')
  const row = (board.detail.board.posts || []).find((item) => item.postId === 'p:p1')
  ok(Boolean(row), 'R60/b board 里要有 p:p1')
  eq(row.ownerSessionId, ID.S, 'R60/c board 说这个岗位归 S')
  const sent = await call(m, 'send', { target: 'p:asr', message: 'hi', dryRun: true }, { agent: makeAgent(ID.S) }, 'r60/send')
  eq(sent.delivered, false, 'R60/d dryRun 不真投')
  eq(sent.wouldDeliverTo.id, ID.S, 'R60/e send 解析出来的收件人也必须是 S（与 board 同源）')
  eq(sent.self.onDuty, true, 'R60/f S 自己就是负责人')
})

kase('R61', '1.0 身份口径：无岗会话 send 不报错，self.onDuty=false 且账本里的岗位照旧可投', async () => {
  const stateDir = path.join(ROOT, 'state', `r13-${Math.random().toString(36).slice(2, 8)}`)
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(
    path.join(stateDir, 'posts.json'),
    JSON.stringify({
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      seq: { p: 2 },
      posts: {
        'p:p2': {
          postId: 'p:p2',
          name: 'asr',
          layer: 'domain',
          project: 'p',
          ownerSessionId: ID.A,
          since: '2026-11-02T00:00:00.000Z',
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
        },
      },
    }),
    'utf8',
  )
  const m = mount({ stateDir, agents: [makeAgent(ID.A), makeAgent(ID.C)] })
  const out = await call(m, 'send', { target: 'p:asr', message: 'hi', dryRun: true }, { agent: makeAgent(ID.C) }, 'r61/send')
  eq(out.self.onDuty, false, 'R61/a C 没有岗位 ⇒ onDuty=false')
  eq(out.self.dutyDomainKeys, [], 'R61/b 无岗就是空清单，不是 null')
  eq(out.delivered, false, 'R61/c dryRun 不投')
  eq(out.wouldDeliverTo.id, ID.A, 'R61/d 但岗位照旧解析到账本里的负责人 A（发送者无岗不影响投递）')
})

kase('R49', '接线不变式：未启用通信内核时无发送工具，岗位工具仍完整', async () => {
  const m = mount({})
  const SURFACE = [
    'post',
    'claim',
    'handoff',
    'release',
    'terminate',
    'set_duty',
    'board',
    'create_domain_session',
    'list_models',
    'set_model',
    'set_default_model',
  ]
  eq(m.registered.size, 11, `应有 11 个工具（实际 ${m.registered.size}：${[...m.registered.keys()].sort().join(', ')}）`)
  eq([...m.registered.keys()].sort(), [...SURFACE].sort(), '工具面必须与本轮清单逐字一致')
  for (const name of SURFACE) {
    const props = m.registered.get(name).parameters?.properties || {}
    ok(!Object.prototype.hasOwnProperty.call(props, 'force'), `v1.0 工具 ${name} 不许有 force 参数`)
  }
  // 下线的 8 个旧名字：它们的能力各有接手者（见 bridge.js 的 TOOL_SURFACE 注释），
  // 但**不能再注册**——否则模型会继续按旧故事调用。
  for (const gone of [
    'list_domain_sessions',
    'send',
    'send_to_domain',
    'claim_domain',
    'release_domain',
    'post_domain',
    'list_domain_owners',
    'withdraw_domain_message',
    'list_domain_queue',
  ]) {
    ok(!m.registered.has(gone), `1.0 起旧工具 ${gone} 必须不再注册`)
  }
  ok(!m.registered.has('set_domain_state'), 'T12 起 set_domain_state 必须不再注册（暂停能力下线）')
  ok(!m.registered.has('create_domain_session_pending'), '不存在这个工具（防手滑写错名字让断言假过）')
})
// ------------------------------------------------------------------ 跑

let passed = 0
let failed = 0
let knownPassed = 0
const failures = []

for (const item of CASES) {
  try {
    await item.fn()
    passed += 1
    if (item.known) knownPassed += 1
    console.log(`[${item.known ? 'KNOWN-FAIL' : 'PASS'}] ${item.id} ${item.title}`)
  } catch (error) {
    failed += 1
    failures.push({ id: item.id, title: item.title, message: String(error && error.message ? error.message : error) })
    console.log(`[FAIL] ${item.id} ${item.title} — ${error && error.message ? error.message : String(error)}`)
  }
}

console.warn = realWarn
if (failures.length) {
  console.log('')
  console.log('--- 失败明细 ---')
  for (const item of failures) console.log(`${item.id} ${item.title}\n  ${item.message}`)
}
if (knownPassed > 0) {
  console.log('')
  console.log(`[注意] ${knownPassed} 条 KNOWN-FAIL 是**产品缺陷现状固定**（当前名单应为空），不是修复证明。`)
}
console.log(`[robustness] 用例 ${CASES.length} 条，PASS ${passed - knownPassed} / KNOWN-FAIL ${knownPassed} / FAIL ${failed}`)

if (process.env.KEEP_TMP !== '1') {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}
process.exitCode = failed ? 1 : 0
