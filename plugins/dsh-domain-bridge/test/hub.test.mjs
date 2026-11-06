// v0.8.15 工作台（hub）静态页服务 —— 白名单、本机限制、缺文件时的诚实空态。
// 不起服务器：直接拿 route handler 喂假的 req/res。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { hubFileDef, hubDirOf, hubRouteDefs, registerHubRoutes, packageSpaceDir } from '../lib/adapters/dsh/hub.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hub-'))
let passed = 0
const ok = (cond, message) => {
  assert.ok(cond, message)
  passed += 1
}

/** 假 res：把 status / headers / body 收起来，供断言。 */
function fakeRes() {
  const out = { status: null, headers: null, body: null }
  return {
    out,
    writeHead(status, headers) {
      out.status = status
      out.headers = headers || {}
    },
    end(body) {
      out.body = body === undefined ? '' : body
    },
  }
}

const LOCAL = { headers: { host: '127.0.0.1:3048' }, method: 'GET' }
const remote = (host) => ({ headers: { host }, method: 'GET' })

// 1. 白名单：只认那七个名字，别的一律 null（目录穿越在结构上不可能）
{
  for (const name of ['hub', 'network', 'topology', 'space.data.js', 'space.json', 'state.json', 'v9-tokens.css']) {
    ok(hubFileDef(name) !== null, `${name} 应在白名单里`)
  }
  for (const name of ['', '../hub.html', 'hub/../secret', 'hub.html', 'HUB', null, 'style.css']) {
    ok(hubFileDef(name) === null, `${String(name)} 不该在白名单里`)
  }
  ok(hubFileDef('hub').type.startsWith('text/html'), 'hub 的 content-type 应是 html')
  ok(hubFileDef('space.json').type.startsWith('application/json'), 'space.json 的 content-type 应是 json')
  // 严格 MIME：rel=stylesheet 发错类型会被浏览器整份丢掉（实测 cssRules=0）
  ok(hubFileDef('v9-tokens.css').type.startsWith('text/css'), 'v9-tokens.css 必须是 text/css')
}

// 2. 目录优先级：显式 spaceDir > <home>/space > 包内 space（v0.8.19 最后一级）> ''（拿不到就不猜）
{
  ok(hubDirOf({ spaceDir: 'D:\\x\\y', home: 'D:\\x' }) === 'D:\\x\\y', '显式 spaceDir 优先')
  ok(hubDirOf({}) === '', '既没 spaceDir 也没 home ⇒ 空串（不猜）')

  // ② <home>/space 里真有 hub.html ⇒ 它胜出，包内那份不许抢（既有语义不变）
  const homeA = path.join(root, 'homeA')
  fs.mkdirSync(path.join(homeA, 'space'), { recursive: true })
  fs.writeFileSync(path.join(homeA, 'space', 'hub.html'), '<!doctype html><title>home hub</title>', 'utf8')
  ok(hubDirOf({ home: homeA }) === path.join(homeA, 'space'), '缺省 <home>/space（有 hub.html 时胜出）')

  // ③ v0.8.19 / V02-B：包内 space 回退。**两条分支都用夹具无条件真跑**（P1-5）：
  //    以前这里用 `if (包内有 space/)` 决定跑哪些断言 ⇒ 仓库 50 条、部署 48 条，
  //    少掉的两条正好是"包内回退"这条新功能（部署目录没有 space/ 就跳过 = 假绿）。
  //    现在通过 `bundledSpaceDir` 注入夹具，仓库与部署跑出**相同用例数**。
  ok(
    packageSpaceDir() === path.join(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'), 'space'),
    `包内目录必须由插件根相对解析（<plugin root>/space，实际 ${packageSpaceDir()}）`,
  )
  const homeB = path.join(root, 'homeB')
  fs.mkdirSync(path.join(homeB, 'space'), { recursive: true })

  // 分支一：包内目录里有 hub.html ⇒ 回退到它，并且真的把页面发出去
  const bundledOk = path.join(root, 'bundled-ok')
  fs.mkdirSync(bundledOk, { recursive: true })
  fs.writeFileSync(path.join(bundledOk, 'hub.html'), '<!doctype html><title>bundled hub</title>', 'utf8')
  ok(
    hubDirOf({ home: homeB, bundledSpaceDir: bundledOk }) === bundledOk,
    `<home>/space 里没有 hub.html ⇒ 回退包内 space（实际 ${hubDirOf({ home: homeB, bundledSpaceDir: bundledOk })}）`,
  )
  const bundledRoutes = hubRouteDefs({ home: homeB, bundledSpaceDir: bundledOk })
  const bundledHub = fakeRes()
  await bundledRoutes.find((route) => route.path.endsWith('/hub')).handler({ ...LOCAL }, bundledHub)
  ok(bundledHub.out.status === 200, '回退到包内 space 后 /hub 必须 200')
  ok(
    String(bundledHub.out.body).includes('<title>bundled hub</title>'),
    '回退后发出的必须是包内那份真页面，而不是空态',
  )

  // 分支二：包内目录也没有 hub.html（npm 包形态：package.json 的 files 白名单不含 space/）
  //         ⇒ 保持旧语义回 <home>/space，让空态文案指向要放文件的地方
  const bundledEmpty = path.join(root, 'bundled-empty')
  fs.mkdirSync(bundledEmpty, { recursive: true })
  ok(
    hubDirOf({ home: homeB, bundledSpaceDir: bundledEmpty }) === path.join(homeB, 'space'),
    `包内没有 space ⇒ 仍回 <home>/space（旧语义，不猜；实际 ${hubDirOf({ home: homeB, bundledSpaceDir: bundledEmpty })}）`,
  )
  const emptyRoutes = hubRouteDefs({ home: homeB, bundledSpaceDir: bundledEmpty })
  const emptyHub = fakeRes()
  await emptyRoutes.find((route) => route.path.endsWith('/hub')).handler({ ...LOCAL }, emptyHub)
  ok(emptyHub.out.status === 200 && String(emptyHub.out.body).includes('待部署'), '包内缺席时应回可执行空态（200 + 待部署）')

  // 不传 override 时仍走真实的 packageSpaceDir()——生产行为一字不改（这里只断言"口径一致"，
  // 不断言那个目录到底存不存在，所以仓库/部署两支都能过）
  const defaultDir = hubDirOf({ home: homeB })
  const realBundled = (() => {
    try {
      return fs.statSync(path.join(packageSpaceDir(), 'hub.html')).isFile() ? packageSpaceDir() : path.join(homeB, 'space')
    } catch {
      return path.join(homeB, 'space')
    }
  })()
  ok(defaultDir === realBundled, `未传 override 时的回退口径必须与 packageSpaceDir() 的实际可用性一致（实际 ${defaultDir}）`)
}

// 3. 路由表：6 条 exact，路径固定（不接子路径）
{
  const routes = hubRouteDefs({ spaceDir: path.join(root, 'empty') })
  ok(routes.length === 7, `应有 7 条路由（实际 ${routes.length}）`)
  ok(
    routes.every((route) => route.kind === 'exact' && typeof route.handler === 'function'),
    '每条都必须 exact + 有 handler',
  )
  const paths = routes.map((route) => route.path).sort()
  ok(paths.includes('/api/dsh-domain-bridge/hub'), '要有 /hub')
  ok(paths.includes('/api/dsh-domain-bridge/hub/view/network'), '要有 /hub/view/network')
  ok(paths.includes('/api/dsh-domain-bridge/hub/view/topology'), '要有 /hub/view/topology')
  ok(paths.includes('/api/dsh-domain-bridge/hub/view/space.data.js'), '要有 space.data.js')
  ok(paths.includes('/api/dsh-domain-bridge/hub/view/space.json'), '要有 space.json')
  ok(!paths.some((item) => item.includes('..')), '路径里不许出现 ..')
}

const dir = path.join(root, 'space')
fs.mkdirSync(dir, { recursive: true })
const routes = hubRouteDefs({ spaceDir: dir })
const routeOf = (name) => routes.find((route) => route.path.endsWith(name === 'hub' ? '/hub' : `/view/${name}`))

// 4. 空目录：hub 回**可执行空态**（200 + 说清放什么），其它文件 404
{
  const res = fakeRes()
  await routeOf('hub').handler({ ...LOCAL }, res)
  ok(res.out.status === 200, '缺 hub.html 时仍是 200（要给人看得懂的空态）')
  ok(String(res.out.body).includes('待部署'), '空态要说明还没部署')
  ok(String(res.out.body).includes('hub.html'), '空态要点名需要哪些文件')
  ok(res.out.headers['cache-control'] === 'no-store', '一律 no-store（不然改完看不到）')

  const miss = fakeRes()
  await routeOf('network').handler({ ...LOCAL }, miss)
  ok(miss.out.status === 404, 'network.html 缺席应是 404（不是假页面）')
}

// 5. 文件就位：按白名单发出去，content-type 正确
{
  fs.writeFileSync(path.join(dir, 'hub.html'), '<!doctype html><title>hub</title>', 'utf8')
  fs.writeFileSync(path.join(dir, 'network.html'), '<!doctype html><title>net</title>', 'utf8')
  fs.writeFileSync(path.join(dir, 'space.data.js'), 'window.SPACE={}', 'utf8')
  fs.writeFileSync(path.join(dir, 'space.json'), '{"nodes":[]}', 'utf8')
  const hub = fakeRes()
  await routeOf('hub').handler({ ...LOCAL }, hub)
  ok(hub.out.status === 200 && String(hub.out.body).includes('<title>hub</title>'), '已有 hub.html 要原样发出')
  ok(String(hub.out.headers['content-type']).includes('text/html'), 'content-type 应是 html')

  const js = fakeRes()
  await routeOf('space.data.js').handler({ ...LOCAL }, js)
  ok(String(js.out.headers['content-type']).includes('javascript'), 'space.data.js 应是 javascript')
  const json = fakeRes()
  await routeOf('space.json').handler({ ...LOCAL }, json)
  ok(String(json.out.headers['content-type']).includes('application/json'), 'space.json 应是 json')

  fs.writeFileSync(path.join(dir, 'v9-tokens.css'), ':root{--accent:#6ea79a}', 'utf8')
  const css = fakeRes()
  await routeOf('v9-tokens.css').handler({ ...LOCAL }, css)
  ok(css.out.status === 200, 'v9-tokens.css 应能发出')
  ok(String(css.out.headers['content-type']).startsWith('text/css'), 'v9-tokens.css 的 content-type 必须是 text/css')
}

// 6. 本机限制 + 方法限制：跨站 / 非本机 / 非 GET 都不给文件
{
  const evil = fakeRes()
  await routeOf('hub').handler(remote('evil.example.com'), evil)
  ok(evil.out.status === 403, 'Host 不是本机 ⇒ 403')

  const post = fakeRes()
  await routeOf('hub').handler({ headers: { host: 'localhost:3048' }, method: 'POST' }, post)
  ok(post.out.status === 405, '非 GET ⇒ 405')

  const v6 = fakeRes()
  await routeOf('hub').handler(remote('[::1]:3048'), v6)
  ok(v6.out.status === 200, '[::1] 应放行（与其它路由同一口径）')
}

// 7. 没有 webServer 也不能抛（插件照常加载，只是没有工作台）
{
  const dispose = registerHubRoutes({ get: () => undefined }, { spaceDir: dir })
  ok(typeof dispose === 'function', '拿不到 webServer 也要回一个可调用的 disposer')
  const registered = []
  const ctx = {
    get: (name) => (name === 'webServer' ? { register: (route) => (registered.push(route), () => {}) } : undefined),
  }
  const dispose2 = registerHubRoutes(ctx, { spaceDir: dir })
  ok(registered.length === 7, `应注册 7 条路由（实际 ${registered.length}）`)
  dispose2()
  ok(true, 'disposer 可调用且不抛')
}

console.log(`[hub] 用例 ${passed} 条全部通过`)
fs.rmSync(root, { recursive: true, force: true })
