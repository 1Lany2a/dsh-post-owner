// v0.8.15 工作台（hub）静态页服务 —— 白名单、本机限制、缺文件时的诚实空态。
// 不起服务器：直接拿 route handler 喂假的 req/res。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Script, runInNewContext } from 'node:vm'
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

// 1. 白名单：未知资源一律返回 null。
{
  for (const name of ['hub', 'network', 'topology', 'space.data.js', 'space.json', 'state.json', 'v9-tokens.css', 'communication.css', 'communication.js']) {
    ok(hubFileDef(name) !== null, `${name} 应在白名单里`)
  }
  for (const name of ['', '../hub.html', 'hub/../secret', 'hub.html', 'HUB', null, 'style.css']) {
    ok(hubFileDef(name) === null, `${String(name)} 不该在白名单里`)
  }
  ok(hubFileDef('hub').type.startsWith('text/html'), 'hub 的 content-type 应是 html')
  ok(hubFileDef('space.json').type.startsWith('application/json'), 'space.json 的 content-type 应是 json')
  // 严格 MIME：rel=stylesheet 发错类型会被浏览器整份丢掉（实测 cssRules=0）
  ok(hubFileDef('v9-tokens.css').type.startsWith('text/css'), 'v9-tokens.css 必须是 text/css')
  ok(hubFileDef('communication.css').type.startsWith('text/css'), '通信样式必须是 text/css')
  ok(hubFileDef('communication.js').type.startsWith('text/javascript'), '通信脚本必须是 text/javascript')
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

// 3. 资源路由均为 exact，且路径固定。
{
  const routes = hubRouteDefs({ spaceDir: path.join(root, 'empty') })
  ok(routes.length === 9, `应有 9 条路由（实际 ${routes.length}）`)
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
  ok(registered.length === 9, `应注册 9 条路由（实际 ${registered.length}）`)
  dispose2()
  ok(true, 'disposer 可调用且不抛')
}

// The overview delegates mutations to the same host dialog as the shortcut menu.
{
  const page = fs.readFileSync(path.join(packageSpaceDir(), 'hub.html'), 'utf8')
  for (const [, body] of page.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)) new Script(body)
  const template = page.slice(page.indexOf('const ICON ='), page.indexOf('function terminatedSlotHtml('))
  const post = { postId: 'demo:p2', revision: 7, domain: 'demo:worker', name: 'worker', kind: '岗位' }
  const render = (slot) => runInNewContext(template + '\npostSlotHtml({}, slot)', { slot: { ...post, ...slot } })
  const staffed = render({ sid: 'session-123', sessionId: 'session-123', state: 'off' })
  const vacant = render({ vacant: true, layer: 'domain' })
  const systemVacant = render({ vacant: true, layer: 'system', main: true })
  const actions = (markup) => [...markup.matchAll(/data-hub-action="([^"]+)"([^>]*)>/g)]
  ok(actions(staffed).map((button) => button[1]).join(',') === 'handoff,exit', '在任卡只提供换任与退出写操作')
  ok(actions(vacant).map((button) => button[1]).join(',') === 'claim,terminate', '空岗才提供认领与终结')
  ok(actions(systemVacant).map((button) => button[1]).join(',') === 'claim', '空缺体系主岗不提供终结')
  ok([...actions(staffed), ...actions(vacant)].every((button) => button[2].includes('data-post="demo:p2"') && button[2].includes('data-revision="7"')),
    '每个岗位写入口必须携带岗位 ID 和页面版本')
  ok([staffed, vacant].every((markup) => markup.includes('data-post-slot="demo:p2"') && markup.includes('data-hub-detail="demo:p2"')),
    '两种状态共用同一岗位槽并提供详情')
  ok(staffed.includes('data-open-incumbent="session-123"') && !vacant.includes('data-open-incumbent'), '仅现任 DSH 会话可以直接打开')
  ok(page.includes('openPostAction?.({'), '总览只能把操作目标交给宿主')
  ok(!/list-sessions|planAction|hub-action-form/.test(page), '总览不应保留旧认领或提交路径')
  ok(page.includes('/api/dsh-domain-bridge/state'), '总览应直连只读的 /state')
  /* 2026-11-24：详情弹窗要能按段保存，所以页面第一次有了写请求。它只许打**这一个**
     host-owner 端点（`POST /hub/post`，JSON），不直连岗位台的受控写入口、也不自己写账本。 */
  /* 2026-11-28（用户项4）：页面新增第二处写请求 `POST /hub/open-reveal`——
     它只**打开文件所在位置**，不写账本、不写状态，且和后端一样只接受
     「项目名 + 白名单种类」（页面**不能传路径**）。所以口径调整为：
       · 每处写请求都必须走 JSON 且带 content-type；
       · 写请求只许打总览自己的两个端点（/hub/post 详情段保存、/hub/open-reveal 打开文件位置）；
       · 仍然**不许**直连岗位台的受控写入口。 */
  const posts = page.match(/method:\s*'POST'/g) || []
  ok(posts.length === 2, `页面恰好两处写请求（详情段保存 + 打开文件位置），实际 ${posts.length}`)
  ok((page.match(/headers:\s*\{ 'content-type': 'application\/json' \}/g) || []).length >= 2,
    '每处写请求都走 JSON')
  ok(page.includes('fetch(POST_DETAILS_URL, {') && page.includes('/hub/open-reveal') &&
    !page.includes('/desk/segment') && !page.includes('/desk/post'),
    '写请求只打总览自己的端点，不直连岗位台入口')
  ok((page.match(/\$\{postDetailsButton\(s\)\}/g) || []).length === 2, '现任和空岗都提供直接打开详情的入口')
  ok(page.includes('/api/dsh-domain-bridge/hub/post') && page.includes('new URLSearchParams({ postId, revision })') &&
    page.includes("'未找到已填写的内容'"), '总览按岗位版本直接读取详情，正文以文本渲染')
  /* 详情弹窗的按段编辑：四段都能开编辑器；保存带回读版本与同一个操作号；冲突不关框、保存后重读。 */
  ok(page.includes('data-pd-edit') && page.includes('data-pd-save') && page.includes('data-pd-cancel'),
    '详情弹窗提供按段编辑入口（编辑 / 保存 / 取消）')
  ok(page.includes('id="post-details-info"') && page.includes('function renderDetailInfo'),
    '详情里有「更多信息」（岗位台收敛进来的状态 / 材料 / 记录）')
  /* 2026-11-24 布局验收（用户图1–13）：右侧标题不再和子页重名；在任卡盖住凹槽；
     新建项目与项目卡同层；已终结区在「＋」之后。 */
  ok(page.includes('<h2 class="pane-title">协作空间</h2>') && !page.includes('>会话协作空间<'),
    '右侧面板标题叫「协作空间」，不再与子页的「会话协作空间」重名')
  ok(page.includes('.post-slot > .slot{margin:-2px') && page.includes('data-tip="新建项目（与项目卡同层的一张空卡）"'),
    '在任卡盖住凹槽；新建项目是一张同层的卡')
  ok(page.indexOf('data-hub-action="post"') < page.indexOf('tombsHtml(c)') || page.includes('const tomb = tombsHtml(c);\n  if (tomb) kids.push(tomb);'),
    '已终结区排在「＋」之后')
  ok(page.includes('payload.expectedFileSha = (section.base && section.base.fileSha256)') &&
    page.includes('payload.expectedSectionSha = (section.base && section.base.sectionSha256)') &&
    page.includes('operationId: detailEditing.opId'), '保存时带回页面读到的文件/章节摘要与同一个操作号')
  ok(page.includes("result.code === 'VERSION_CONFLICT' || result.code === 'SECTION_CONFLICT'") &&
    page.includes('await reloadDetail(nextRevision, null)') && page.includes('await reloadDetail(nextRevision, key)'),
    '冲突时保留草稿并换基线，保存成功后按新版本重读')
}

console.log(`[hub] 用例 ${passed} 条全部通过`)
fs.rmSync(root, { recursive: true, force: true })
