// 2026-11-24：**总览布局、协作空间与详情**（用户任务清单图1–13 的可回归部分）。
//
// 这一组钉子只钉"能自动判定"的那几条，目测类（盖槽露边、阴影浓淡）由浏览器验收截图负责：
//   ① 图1–4：右侧面板标题不再叫「会话协作空间」；两个子页在嵌入态收掉自己的页头；
//      子页导航用页面 URL 拼绝对地址（不再写死 dsh-app://app，避免 not found）；
//   ② 图13：新建项目是与项目卡同层的卡片按钮；图10：已终结区排在「＋」之后；
//   ③ 详情：`/hub/post` 回 `info`（状态 / 材料位置 / 任职记录 / 缺项原因），旧岗位缺文件时
//      给出原因且"可安全补齐"只在项目根已确认时成立；
//   ④ 协作空间页把账本 `/state` 叠到快照上：状态过滤与补节点都在页面内完成，不改快照。
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { runInNewContext } from 'node:vm'

import { deskRouteDefs, buildHubPostInfo } from '../lib/adapters/dsh/desk.js'
import { readBook } from '../lib/core/posts.js'
import { progressFileStem } from '../lib/core/post-context.js'

let passed = 0
const ok = (cond, message) => {
  assert.ok(cond, message)
  passed += 1
}
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const spaceDir = path.join(here, '..', 'space')
const readPage = (name) => fs.readFileSync(path.join(spaceDir, name), 'utf8')

/* 1. 页面静态契约（图1–4 / 10 / 13） */
{
  const hub = readPage('hub.html')
  const topo = readPage('topology.html')
  const net = readPage('network.html')

  ok(hub.includes('<h2 class="pane-title">协作空间</h2>'), '总览右侧面板标题是「协作空间」')
  ok(!topo.includes('<b>会话协作空间</b>') && !net.includes('<b>会话协作空间</b>'),
    '两个子页不再各自画一遍「会话协作空间」标题（图2 两个同名标题）')
  ok(/\.embed \.brand,\.embed \.tabs/.test(topo) && !/\.embed \.brand span\{display:none\}/.test(topo),
    '拓扑页嵌入态整块收掉页头（不只是收窄）')
  ok(/\.embed \.brand,\.embed \.tabs/.test(net), '网络页嵌入态同样收掉页头')
  ok(!net.includes('.embed .brand span{display:none}'), '网络页不再保留那条只藏副标题的旧规则')

  /* 导航：只要 http(s) 来源就用它拼绝对地址；不再因为 origin 读作 'null' 退到 dsh-app://app */
  for (const [name, page] of [['topology.html', topo], ['network.html', net]]) {
    ok(/if \(o && o !== 'null' && o !== undefined\) \{ window\.__ORIGIN = o; return; \}/.test(page) ||
      page.includes("if (o && o !== 'null' && o !== undefined) { window.__ORIGIN = o; return; }"),
    `${name} 的基址优先用真实 origin`)
    ok(!/window\.__ORIGIN = \(o && o !== 'null'[^;]*dsh-app:\/\/app/.test(page),
      `${name} 不再把 http 来源降级成 dsh-app://app（图4 not found）`)
  }
  ok(topo.includes('a.href = abs(m[1]);') && topo.includes("const abs = (p) => (ORIGIN ? ORIGIN + '/api/dsh-domain-bridge/hub/view/' : '') + p;"),
    '拓扑页的视图切换用同一套绝对地址')

  ok(hub.includes('data-tip="新建项目（与项目卡同层的一张空卡）"') && hub.includes('.card-new{'),
    '新建项目是一张与项目卡同层的卡片按钮（图13）')
  const domainsSection = hub.slice(hub.indexOf('function domainsSection(c)'), hub.indexOf('function detailHtml(c)'))
  ok(domainsSection.indexOf('data-hub-action="post"') < domainsSection.indexOf('const tomb = tombsHtml(c)'),
    '已终结区排在「＋新岗位」之后（图10）')

  /* 协作空间：把账本叠到快照上，状态过滤与补节点都在页面内 */
  ok(topo.includes("fetch(url, { cache: 'no-store' })") && topo.includes('/api/dsh-domain-bridge/state'),
    '拓扑页读账本投影 /state')
  ok(topo.includes('function applyLedgerNodes()') && topo.includes('function rebuildScene()'),
    '快照里没有的岗位按账本补节点，快照本身不改')
  ok(topo.includes("if (postStateOn.size) {") && topo.includes('function liveRowOfNode(n)'),
    '「岗位（账本）」状态过滤生效')
  ok(topo.includes("dCard('岗位（账本）'") && topo.includes('四段正文（职责 / 项目共同目标 / 本岗长期目标 / 短期任务）'),
    '详情卡里有账本状态，并说明四段正文去哪儿看')

  /* 2026-11-24 verification N1：账本补出来的节点必须进入层内打包，否则没有 pos、也没有 layerNo，
     draw() 每帧读 n.pos[0] 抛 "Cannot read properties of undefined (reading '0')"，整图停在最后一帧。
     根因是打包表在脚本加载时只扫一遍 NODES —— 那时账本还没回来。这里锁住四条：
       ① 打包表是能重建的（byLevel/packItems/RETIRED_NODES/PROJECT_GROUPS 都可重新赋值）；
       ② rebuildScene() 之后重算打包；
       ③ 画之前对 pos 做防御（缺 pos 跳过并计数，不许整帧崩）；
       ④ 补出来的**边**也要带 id（drawEdges 用 e.id 决定弯曲方向）。 */
  ok(/let RETIRED_NODES = \[\]/.test(topo) && /let PROJECT_GROUPS = \[\]/.test(topo) &&
    /const byLevel = \{ 1: \[\], 2: \[\], 3: \[\], 4: \[\] \}/.test(topo),
    'N1：层内打包表是可重建的（不是加载时冻住的常量）')
  ok(/function rebuildPacks\(\)/.test(topo) && /function rebuildGroups\(\)/.test(topo),
    'N1：rebuildPacks()/rebuildGroups() 负责把「场景 → 分层 → 打包 → 分组」一条链重算')
  {
    const scene = topo.slice(topo.indexOf('function rebuildScene()'), topo.indexOf('function rebuildScene()') + 1200)
    ok(/rebuildPacks\(\);/.test(scene), 'N1：rebuildScene() 内必须重算打包（否则账本节点进不了层）')
    ok(!/NODES = merged\.nodes;\s*(?![\s\S]*rebuildPacks)/.test(scene), 'N1：重建场景的那几行不许漏掉 rebuildPacks')
  }
  ok(/function nodePos\(n\)/.test(topo) && /LIVE\.unpositioned\.add/.test(topo),
    'N1：draw 前有 pos 防御层，并且把没定位的节点记下来（不静默吞）')
  {
    const drawFn = topo.slice(topo.indexOf('function draw()'), topo.indexOf('function neighbor(id)'))
    ok(!/screenAt\(n\.pos\[0\]/.test(drawFn), 'N1：draw() 不再直接下标读 n.pos（这是崩溃那一行）')
    ok(/const pos = nodePos\(n\)/.test(drawFn), 'N1：draw() 走 nodePos() 取位置')
  }
  ok(/ledger-e:contains:/.test(topo) && /ledger-e:holds:/.test(topo),
    'N1：账本补出来的边带 id（drawEdges 用 e.id 定弯曲方向，没有 id 会当场抛）')
  ok(/typeof e\.id === 'string' \? e\.id : ''/.test(topo), 'N1：drawEdges 对缺 id 的边有兜底')

  /* 2026-11-25 用户定案（Demo 前缺陷④）：**取消跨视图映射**，两张图各自独立。
     以前这里锁的是"改成 postMessage 让外层切视图"（N2 的修法）；现在那条通道整体下线，
     所以断言反过来钉：**不许**再有 space-goto / focus 透传 / 跨视图卡，否则回归会静默把映射加回来。
     同时必须保住"各图自己"的能力：拓扑的选中回传（左栏联动）、主题切换、视图分段按钮。 */
  {
    /* 只查**可执行的代码形态**，不查注释：移除说明本身要写在注释里（不然下一个人会加回来）。 */
    ok(!/dCard\('跨视图映射'/.test(topo), '④ 拓扑详情里不再生成「跨视图映射」卡片')
    ok(!/在网络视图查看 ' \+/.test(topo), '④ 拓扑里不再生成「在网络视图查看」入口')
    ok(!/parent\.postMessage\(\{ type: 'space-goto'/.test(topo), '④ 拓扑不再发 space-goto 让外层切视图')
    ok(!/d\.type === 'space-goto'\)/.test(hub), '④ hub 不再处理 space-goto（视图切换只听用户点分段按钮）')
    ok(!/frameUrlFor\(view, o\.focus\)/.test(hub) && !/'\&focus='/.test(hub), '④ 外层不再把 focus 传进 iframe 地址')
    ok(/frameUrlFor\(view\)/.test(hub) && /embed=1&panels=none&theme=/.test(hub),
      '④ 各层地址仍带 embed/panels/theme（嵌好的那一帧，不是完整子页）')
    /* 各图自身能力不能跟着映射一起被删掉 */
    ok(/parent\.postMessage\(\{ type: 'space-select'/.test(topo), '④ 拓扑的选中回传仍在（左栏 ↔ 拓扑 同语义联动）')
    ok(/parent\.postMessage\(\{ type: 'space-select'/.test(net), '④ 文件图自己的选中回传仍在')
    ok(/setTheme/.test(hub) && /setTheme/.test(net), '④ 公共主题切换仍在（不因取消映射而坏）')
  }
  /* 2026-11-25 缺口②：文件三维图展开/折叠必须"控件 ↔ 内容"对应：
     展开后要留下可见的组框（不然 130 个点里看不出哪几个是一组的），并且能点框收回。 */
  {
    ok(/function drawClusters\(/.test(net) && /c\._bbox = \{/.test(net),
      '② 展开态画出组框（_bbox），不是把簇直接抹掉')
    ok(/function expandedClusterBoxAt\(/.test(net), '② 有组框命中函数（点框收回）')
    ok(/expandedClusters\.delete\(boxHit\.id\)/.test(net), '② 点组框只收回这一组')
    /* 组框只在"没点到节点"时生效：点具体文件/机制必须永远先出详情（复验要求保底）。 */
    ok(/const nodeHit = id && !String\(id\)\.startsWith\('cluster:'\) \? id : null/.test(net) &&
      /if \(nodeHit\) \{[\s\S]{0,200}?\} else if \(boxHit\) \{/.test(net),
      '② 点节点优先出详情，组框只吃节点之外的空白')
    ok(net.indexOf('if (nodeHit) {') < net.indexOf('} else if (boxHit) {'),
      '② 节点命中排在组框命中之前')
    /* 展开/折叠不重解层间距：否则整层被平移，用户点的圆和展开出来的内容对不上。 */
    ok(/let gapFrozenForExpand = false/.test(net) && /if \(gapFrozenForExpand\) \{/.test(net),
      '② 展开折叠期间冻结层间距（不移动整层）')
    /* 复验补的边界：组框可见性必须与绘制同一判据，且每帧清掉旧几何。 */
    ok(/function clusterBoxVisible\(/.test(net) && /return typeOn\.has\(ctKey\(c\.no\)\)/.test(net),
      '② 组框可见性判据与 drawClusters 一致（看层是否可见）')
    ok(/if \(!clusterBoxVisible\(c\)\) continue/.test(net), '② 命中时走同一可见判据（不认看不见的框）')
    ok(/for \(const c of CLUSTERS\) c\._bbox = null;/.test(net), '② 每帧先清空旧框几何（不留隐形点击区）')
    ok(/for \(let i = CLUSTERS\.length - 1; i >= 0; i--\)/.test(net),
      '② 组框相交时取后画的那个（与画面一致、结果唯一）')
  }
  /* 2026-11-25 复验：候选生成器**不许**把任何实例的 /state 冻结进共用快照。
     体系拓扑必须由页面运行时构建；生成器只产文件三维图。 */
  {
    const gen = fs.readFileSync(path.join(spaceDir, '..', 'scripts', 'build-space-data.mjs'), 'utf8')
    ok(!/fetch\(\s*STATE_URL/.test(gen), '候选生成器不再拉 /state（不冻结任何实例状态）')
    ok(/if \(argv\.includes\('--state-url'\)\)/.test(gen), '候选生成器显式拒绝 --state-url（防止下一个人又用它补显示）')
    ok(/topology: \{\s*nodes: \[\],\s*edges: \[\]/.test(gen), '候选里 views.topology 恒为空（外壳兼容）')
    /* 只查**代码**，不查注释：那次纠正的来龙去脉必须写在注释里（否则下一个人会把 --state-url 加回来）。 */
    const genCode = gen.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
    ok(!/p\.root|d\.note|sessionId: d\.sessionId/.test(genCode), '生成器代码里不再写项目根 / 岗位备注 / 会话标识')
    /* 页面侧：空底图必须能初始化，不许提前 return */
    ok(!/toast\('未读到 space\.data\.js（页面通过 <script src> 加载数据）', true\);\s*\n\s*draw\(\); kick\(\); return;/.test(topo),
      '拓扑 boot() 不再因为缺/空快照提前 return（空底图也要初始化布局与工具栏）')
    ok(/function ensureLiveCanBeBase\(/.test(topo) && /UNTITLED_SNAPSHOT/.test(topo),
      '空底图走"账本即底图"这条路')
    ok(/selNodeBySid:/.test(topo), '拓扑提供按会话现场定位（左栏 ↔ 拓扑联动不再依赖旧快照 id）')
    /* verification 复验问题 2：短号必须能匹配完整 id（两边归一化后再比，不能直接 startsWith）。 */
    ok(/const keyNorm = norm\(key\)/.test(topo) && /s === keyNorm/.test(topo),
      '短号与完整 id 归一化后比对（sess-44444444 ↔ session-44444444-…）')
    /* verification 复验问题 1：退役岗位要从底图里**剔掉**（只做加法会让旧节点永远留下）。 */
    ok(/terminatedKeys/.test(topo) && /terminatedNames/.test(topo), '读 domainState.terminated 收退役名单')
    ok(/baseRaw\.filter\(isRetiredPostNode\)/.test(topo), '按退役名单从底图里剔掉岗位节点')
    /* 2026-11-26 DEF-2：/state.posts 里带 state=terminated 的行不得进"补节点"路径。
       byKey 只装活动行；终结行进 terminatedRows，只用于计数。 */
    ok(/LIVE\.terminatedRows = new Map\(\)/.test(topo), 'LIVE 有独立的终结行账（terminatedRows）')
    ok(/String\(row\.state \|\| ''\) === 'terminated'\) LIVE\.terminatedRows\.set\(String\(row\.postId \|\| k\), row\)[\s\S]{0,40}else LIVE\.byKey\.set\(k, row\)/.test(topo.replace(/\n\s*/g, ' ')),
      '按状态分流：终结行不进 byKey（补节点只认活动行）')
    ok(!/for \(const row of LIVE\.extra \|\| \[\]\)/.test(topo), '补岗位不再是"extra 全补"，避免终结行被带回来')
    const counter = topo.match(/function countTerminatedPosts\(activeByKey, records\) \{[\s\S]*?\r?\n\}/)?.[0]
    ok(Boolean(counter), '拓扑提供可单独验证的终结计数')
    const count = runInNewContext('(' + counter + ')')
    const key = 'demo:同名岗位'
    const oldPost = { key, postId: 'demo:p1' }
    const otherPost = { key, postId: 'demo:p2' }
    const activePosts = new Map([[key, { key, postId: 'demo:p3' }]])
    ok(count(activePosts, [oldPost, oldPost, otherPost, { key }]) === 2,
      '两路重复记同一个 ID 时只计一次，同名重开后保留两个不同 ID 的旧岗位')
    ok(count(new Map([[key, oldPost]]), [oldPost, otherPost, { key: 'demo:旧格式' }, { key: 'demo:旧格式' }]) === 2,
      '同 ID 的活动行优先，只有岗位键的旧投影仍可去重计数')
    ok(/retiredIds\.size \? baseRaw\.filter/.test(topo), '剔节点时连带剔掉相连的边')
    /* 收尾修复：S 可能为 null（space.data.js 404），任何地方都不许直接摸 S.generatedAt。 */
    ok(!/S\.generatedAt/.test(topo.replace(/\/\*[\s\S]*?\*\//g, '')),
      '代码里不再直接读 S.generatedAt（快照 404 时 S 是 null，会当场抛）')
    ok(/const SNAPSHOT_META/.test(topo) && /snapGeneratedAt/.test(topo), '元数据统一走 SNAPSHOT_META / snapGeneratedAt()')
    ok(/实时 \/state/.test(topo), '没有快照时状态栏如实显示"实时 /state"')
    ok(!/window\.__errors\.push\('space\.data\.js 未就绪/.test(topo),
      '快照 404 不写进错误通道（那是预期的资源响应，不是脚本异常）')
    ok(/sessionId: sid \}/.test(topo), '拓扑回传选中时带上 sessionId（左栏才能对上自己的槽）')
    ok(/boxAt:|clusters: \(\) => CLUSTERS\.map/.test(net), '② 暴露只读的组框自检入口（验收用）')
  }

  /* 2026-11-24 verification N3：左栏首屏被草稿图吃掉（岗位卡整段在视口外，看着像没数据）。
     两个根因都要锁住，否则回归会静默：
       ① **样式块被自己的注释截断**：样式元素是 raw text，注释里写出结束标签字样会当场结束它，
          后面的规则（.pane-bd / .draft / 槽模型）全部变成页面上的纯文字。现在 require 每个
          style 块内部都不得出现 style 标签字样，且开闭数量必须成对。
       ② **草稿层的高度依赖链**：内容层由自己内容定高，百分比/钉边都会塌成一条；
          现在由 fitDraft() 按栏客户区实测校正，CSS 只留一版视口兜底。 */
  {
    const opens = (hub.match(/<style[^>]*>/g) || []).length
    const closes = (hub.match(/<\/style>/g) || []).length
    ok(opens === closes && opens > 0, `N3：样式块开闭成对（open=${opens} close=${closes}）`)
    const blocks = [...hub.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/g)].map((m) => m[1])
    ok(blocks.length === opens, 'N3：切出来的样式块数量与开始标签一致（没有块被截断而漏掉）')
    ok(blocks.every((b) => !/<\/?style/i.test(b)), 'N3：样式块内部不得出现 style 标签字样（否则当场截断）')
    ok(blocks.every((b) => !/<\/style/i.test(b)), 'N3：样式块内部不得出现结束标签字样')
  }
  ok(/\.pane-bd-in > \.draft\{position:absolute/.test(hub), 'N3：草稿层用子代选择器定位（作用域清楚）')
  ok(/\.pane-bd-in > \.draft\{[^}]*top:0px/.test(hub) || /\.pane-bd-in > \.draft\{[^}]*top:-14px/.test(hub),
    'N3：草稿层有明确的上边定位（不留 inset:auto 随内容流）')
  ok(!/\.pane-bd-in\{[^}]*min-height:100%/.test(hub),
    'N3：内容层不许用 min-height:100%（.pane-bd 是 auto 高度滚动容器，会撑成 2 倍内容高把岗位卡顶走）')
  ok(/function fitDraft\(\)/.test(hub) && /paper\.style\.height = bd\.clientHeight/.test(hub),
    'N3：fitDraft() 用栏客户区实测高度铺满草稿层')
  ok(/window\.addEventListener\('resize', fitDraft\)/.test(hub), 'N3：视口变化后重算草稿层（不回归窄视口）')
  ok(!/\.pane-bd-in > #cards\{/.test(hub),
    'N3：#cards 不是内容层的子元素，那条 flex 规则是无效残留（已删）')
}

/* 2. 详情 info：岗位台收敛进来的那部分（真实账本 + 真实文件） */
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hub-layout-'))
  const projectRoot = path.join(root, 'demo-project')
  fs.mkdirSync(path.join(projectRoot, 'progress'), { recursive: true })
  fs.writeFileSync(path.join(projectRoot, 'PROJECT.md'), ['# demo', '', '## 项目共同目标', '', '跑通样本。', ''].join('\n'), 'utf8')
  fs.writeFileSync(
    path.join(projectRoot, 'progress', `${progressFileStem('demo:worker')}.md`),
    ['post-id: demo:worker', '', '## 本岗长期目标', '', '长期。', '', '## 短期任务', '', '- 干活', ''].join('\n'),
    'utf8',
  )
  const home = path.join(root, 'home')
  const stateDir = path.join(home, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const at = new Date().toISOString()
  const OWNER = 'session-22222222-2222-2222-2222-222222222222'
  const posts = {
    'demo:worker': {
      postId: 'demo:worker', name: 'worker', project: 'demo', layer: 'domain', revision: 3, ownerSessionId: OWNER,
      note: '跑流水线。', since: at, history: [
        { at, sessionId: OWNER, from: null, to: OWNER, reason: 'claim', operationId: 'seed-1' },
      ],
    },
    // 旧岗位：账本里有、工作文件从来没建过（"旧岗位缺文件"）
    'demo:oldjob': {
      postId: 'demo:oldjob', name: 'oldjob', project: 'demo', layer: 'domain', revision: 5, ownerSessionId: null,
      note: '老岗位。', since: null, history: [
        { at, sessionId: 'session-33333333-3333-3333-3333-333333333333', from: null, to: 'session-33333333-3333-3333-3333-333333333333', reason: 'claim', operationId: 'seed-2' },
        { at, sessionId: 'session-33333333-3333-3333-3333-333333333333', from: 'session-33333333-3333-3333-3333-333333333333', to: null, reason: 'release', operationId: 'seed-3' },
      ],
    },
  }
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify({
    schemaVersion: 2, updatedAt: at, seq: 1, posts, bootstrappedAt: at,
    projects: { demo: { projectId: 'prj-demo', name: 'demo', createdAt: at, createdBy: 'human:local', aliases: [], root: projectRoot.replace(/\\/g, '/').toLowerCase(), skeleton: { root: '', projectFile: 'PROJECT.md', source: 'confirmed' } } },
    bindings: {},
  }, null, 2), 'utf8')

  const deps = { config: { stateDir, home } }
  const route = deskRouteDefs({ ...deps, ctx: { get: (name) => (name === 'connection' ? { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } : null) } })
    .find((def) => def.path.endsWith('/hub/post'))
  async function get(postId, revision) {
    const res = { writeHead(s) { this.status = s }, end(b) { this.body = JSON.parse(b) } }
    await route.handler({ method: 'GET', url: `${route.path}?${new URLSearchParams({ postId, revision: String(revision) })}`, headers: { host: '127.0.0.1:9832' } }, res)
    return res
  }

  const worker = await get('demo:worker', 3)
  ok(worker.status === 200 && worker.body.info, '详情回执带 info')
  const info = worker.body.info
  ok(info.state === 'staffed' && info.layerWord === '普通' && info.revision === 3, 'status: 状态 / 层级 / 版本来自账本')
  ok(info.ownerSessionId === OWNER && info.history.length >= 1, 'status: 现任与任职记录一起给出')
  ok(info.materials.projectGoal === 'PROJECT.md#项目共同目标' && /^progress\/[0-9a-f]+\.md#本岗长期目标$/.test(info.materials.longTerm),
    'materials: 只给项目内相对位置')
  ok(info.files.work.status === 'present' && info.files.work.canCreate === false, 'materials: 文件已就位时不给"补建"')
  ok(info.files.project.exists === true, 'materials: PROJECT.md 是否存在如实给出')
  ok(!/[A-Za-z]:[\\/]/.test(JSON.stringify(info)), 'info 里没有盘符绝对路径')

  const old = await get('demo:oldjob', 5)
  const oldInfo = old.body.info
  ok(oldInfo.files.work.status === 'missing' && oldInfo.files.work.canCreate === true,
    '旧岗位缺文件：状态 missing 且"可安全补齐"（项目根已确认）')
  ok(/还没建立/.test(oldInfo.files.work.why || ''), '旧岗位缺文件要说清原因，不是一句"暂无"')
  ok(oldInfo.gaps.some((gap) => gap.code === 'post-file-missing'), '缺文件同时进 gaps（人话原因）')
  ok(oldInfo.history.map((step) => step.reason).join('|') === 'release|claim', '任职记录按时间倒序给出（含认领与退出）')

  /* 项目根未知时：清楚说明"定位不到"，不给补建（不猜路径）。 */
  const blind = buildHubPostInfo(
    { revision: 1, duty: { text: '' }, project: { projectFile: null, projectFileExists: false, sections: {} }, own: { status: 'missing', path: null, relPath: 'progress/x.md', gaps: [] }, gaps: [] },
    { postId: 'x:y', project: 'x', layer: 'domain', revision: 1, ownerSessionId: null, history: [] },
    null,
  )
  ok(blind.files.work.canCreate === false && /项目根/.test(blind.files.work.why || ''), '项目根未知时不给补建，并说明原因')

  fs.rmSync(root, { recursive: true, force: true })
}

/* 3. 日常桌面四项修复（2026-11-25）：弹窗关闭键 / 外层阴影 / 在岗片厚度 / 拓扑跳变 */
{
  const hub = readPage('hub.html')
  const topo = readPage('topology.html')

  /* 项1：关闭按钮固定在顶部、正文独占滚动、滚条隐藏但滚动照常 */
  ok(/\.post-details\{[\s\S]*?overflow:hidden[\s\S]*?display:flex;flex-direction:column/.test(hub),
    '项1：弹窗本身不再滚动（overflow:hidden + 纵向 flex），改为头部固定 + 正文滚动')
  ok(/\.post-details-head\{[\s\S]*?flex:none/.test(hub), '项1：头部 flex:none，不参与滚动（滚到底也看得见关闭键）')
  ok(/\.post-details-body\{[\s\S]*?overflow:auto/.test(hub), '项1：正文区是唯一的滚动容器')
  ok(/\.post-details-body\{[\s\S]*?scrollbar-width:none/.test(hub) &&
    /\.post-details-body::-webkit-scrollbar\{width:0;height:0;display:none\}/.test(hub),
    '项1：隐藏正文的可见滚动条（Firefox scrollbar-width + WebKit 伪元素两条都写）')
  ok(!/scrollbar-width:none[^}]*overflow:hidden/.test(hub), '项1：隐藏滚条不等于禁滚（容器仍是 overflow:auto）')
  ok(/id="post-details-body" tabindex="0"/.test(hub), '项1：正文可聚焦（键盘用户能用方向键/PageDown 滚动）')
  ok(/detailBody\.scrollTop = 0/.test(hub), '项1：每次打开从正文顶部开始（换容器后要显式归零）')

  /* 项2：只降外层卡阴影，内层会话片与凹槽不动 */
  {
    const darkCard = (hub.match(/--shadow-card:([^;]+);/g) || []);
    ok(darkCard.length >= 2, '项2：两个主题各有一档 --shadow-card')
    /* 工作树里内层那两档是收敛好的三段式，绝不能被顺手下调 */
    ok(/--shadow-slot:0 1px 1px rgba\(0,0,0,\.4\), 0 3px 6px -2px rgba\(0,0,0,\.5\), 0 12px 20px -14px rgba\(0,0,0,\.75\)/.test(hub),
      '项2：暗色内层 --shadow-slot 保持原样（不被项2 顺手削弱）')
    ok(/--shadow-slot:0 1px 2px rgba\(60,60,70,\.16\), 0 6px 14px -5px rgba\(60,60,70,\.26\), 0 18px 28px -18px rgba\(60,60,70,\.42\)/.test(hub),
      '项2：亮色内层 --shadow-slot 保持原样')
  }

  /* 项3：在岗会话片加厚度；空槽的凹陷感不动 */
  ok(/\.slot\[data-sid\]:not\(\.is-vacant\):not\(\.is-terminated\)\{/.test(hub),
    '项3：在岗片按 data-sid 判定（data-state 是窗口状态 on/off，不是在岗/空缺）')
  ok(!/\[data-state="staffed"\]/.test(hub), '项3：不许再出现 data-state="staffed"（那个值不存在，写了等于不生效）')
  ok(/--shadow-slot-up:/.test(hub) && /--shadow-slot-up-main:/.test(hub), '项3：在岗片有独立的一档"厚度"阴影')
  ok(/--slot-glow:/.test(hub) && /--slot-shade:/.test(hub), '项3：顶面高光 + 底面暗边（模拟物理厚度）')
  ok(/\.post-slot \.slot\[data-sid\]:not\(\.is-vacant\)/.test(hub),
    '项3：托盘内的同名规则也要补（否则被 .post-slot .slot 的权重盖住）')
  ok(/\.post-slot \.slot\.is-vacant\{background:none;border-color:transparent;box-shadow:none\}/.test(hub),
    '项3：空槽仍是 box-shadow:none（凹陷感靠 .post-slot 的内阴影，不许被填平）')
  ok(/\.slot-empty\{[\s\S]*?box-shadow:inset 0 1px 2px/.test(hub), '项3：.slot-empty 保持内凹阴影')

  /* 项4：拓扑跳变的根因与三道修法 */
  ok(/function nodesOfPostRow\(row\)\{?[\s\S]{0,400}?const base = snapshotNodes\(\);/.test(topo) ||
    /function nodesOfPostRow\(row\) \{[\s\S]{0,600}?const base = snapshotNodes\(\)/.test(topo),
    '项4：判"快照里有没有这个岗"必须只查快照节点（拿含 ledger 的 NODES 判会自我循环 ⇒ 每轮在两套数之间跳）')
  {
    const fn = topo.slice(topo.indexOf('function nodesOfPostRow'), topo.indexOf('function rebuildLiveIndex'))
    ok(!/NODES\.find/.test(fn), '项4：nodesOfPostRow 内不许再直接查 NODES（那是振荡源）')
  }
  ok(/function resyncScene\(\)/.test(topo) && /if \(sig === LIVE\.sceneSig\) return false/.test(topo),
    '项4：场景重建幂等（数据没变不重建，避免每 5s 抖一下、丢掉用户的视角与选择）')
  ok(/LIVE\.status = 'failed'[\s\S]{0,400}?图保持上一次成功的样子/.test(topo) ||
    /图保持上一次成功的样子/.test(topo),
    '项4：短时失败如实标 failed 且保留上一张图（不退回"只有快照"）')
  ok(!/LIVE\.status = LIVE\.status === 'loading' \? 'ok' : LIVE\.status/.test(topo),
    '项4：失败不许被 finally 悄悄改回 ok（否则用户对那一轮一无所知）')
  {
    const exp = topo.slice(topo.indexOf('window.__space = {'), topo.indexOf('window.__space = {') + 900)
    ok(/get NODES\(\) \{ return NODES; \}/.test(exp), '项4：__space.NODES 用 getter（否则外部永远读到启动那份旧数组）')
    ok(/get EDGES\(\) \{ return EDGES; \}/.test(exp) && /get byId\(\) \{ return byId; \}/.test(exp),
      '项4：EDGES / byId 同样是 getter')
  }
}

/* 4. 卡片质感二次调整（2026-11-25 用户反馈"在岗卡偏厚、上沿高亮抢眼、空槽显浅"）
   参照图是**细边缘 + 柔和下投影**，不是"更重的立体"。这里把四项口径钉死，
   防止以后又有人把高光/描边调回去。 */
{
  const hub = readPage('hub.html')

  /* ① 上沿不再抢眼：高光收淡、顶边描边回到统一那档 */
  ok(/--slot-glow:rgba\(255,255,255,\.02\)/.test(hub), '质感：暗色顶面高光收到 .02（原来的 .10 在深底上很跳）')
  ok(/--slot-glow:rgba\(255,255,255,\.45\)/.test(hub), '质感：亮色顶面高光从纯白收到 .45')
  ok((hub.match(/--slot-lip-strong:var\(--slot-lip\);/g) || []).length === 2,
    '质感：两个主题的上沿描边都退回统一 --slot-lip（不再单独加强）')

  /* ② 投影减轻：段数与数值都不能回到"三段厚重" */
  ok(/--shadow-slot-up:0 1px 1px rgba\(0,0,0,\.22\), 0 2px 4px -1px rgba\(0,0,0,\.18\)/.test(hub),
    '质感：暗色在岗片投影只剩两段且明显变轻（去掉远景扩散那一段）')
  ok(/--shadow-slot-up:0 1px 2px rgba\(60,60,70,\.09\), 0 3px 7px -3px rgba\(60,60,70,\.12\)/.test(hub),
    '质感：亮色在岗片投影同步减轻')
  ok(/--slot-shade:rgba\(0,0,0,\.12\)/.test(hub) && /--slot-shade:rgba\(60,60,70,\.07\)/.test(hub),
    '质感：底面暗边也收淡（下沿不再叠层）')

  /* ③ 空槽适度加深：托盘与 .slot-empty 都走同一个变量，且比原来的 .10 深 */
  ok(/--slot-inset-deep:inset 0 1px 3px rgba\(0,0,0,\.26\)/.test(hub), '质感：暗色空槽内凹加深到 .26')
  ok(/--slot-inset-deep:inset 0 1px 3px rgba\(60,60,70,\.16\)/.test(hub), '质感：亮色空槽内凹加深到 .16')
  ok(/\.post-slot\{[\s\S]{0,300}?box-shadow:var\(--slot-inset-deep/.test(hub), '质感：托盘凹槽用加深后的内阴影')
  ok(/\.slot-empty\{[\s\S]{0,300}?box-shadow:var\(--slot-inset-deep/.test(hub), '质感：.slot-empty 用加深后的内阴影')
  ok(!/box-shadow:inset 0 1px 2px rgba\(0,0,0,\.10\)/.test(hub), '质感：老的浅内阴影不再直接写死（必须走变量）')

  /* ④ 这一轮不改的东西：布局尺寸、外层卡阴影、内层槽阴影 */
  ok(/--shadow-card:0 1px 1px rgba\(0,0,0,\.45\)/.test(hub), '质感：外层卡阴影保持上一轮"降 25%"的结果，不被本轮再动')
  ok(/\.post-slot\{[\s\S]{0,200}?padding:1px/.test(hub), '质感：托盘内边距（卡片尺寸/盖槽关系）不变')
}

/* 5. 在岗卡顶边（2026-11-25 最后一笔）：**只改亮色**——亮色用低对比度暗线，暗色保持原来的亮线。
   只改颜色；边宽 1px、阴影、内高光、空槽、外层卡一律不动。 */
{
  const hub = readPage('hub.html')
  ok(/--slot-top-line:rgba\(70,70,78,\.26\)/.test(hub), '顶边：亮色用中性灰 rgba(70,70,78,.26)（不用纯黑，免得发脏）')
  ok(/--slot-top-line:var\(--slot-lip\)/.test(hub), '顶边：暗色取回 --slot-lip（保持原来的亮线，用户明确要求不变）')
  ok(!/--slot-top-line:rgba\(0,0,0/.test(hub), '顶边：暗色不许再设暗线（那是上一版误改）')
  ok(/\.slot\[data-sid\]:not\(\.is-vacant\):not\(\.is-terminated\)\{[\s\S]{0,200}?border-top-color:var\(--slot-top-line/.test(hub),
    '顶边：在岗卡选择器取 --slot-top-line')
  ok(!/border-top-color:var\(--slot-lip-strong/.test(hub), '顶边：不再回退到 --slot-lip-strong')
  {
    const start = hub.indexOf('.slot[data-sid]:not(.is-vacant):not(.is-terminated){')
    const sel = hub.slice(start, start + 420)
    ok(!/border-top-width|border-top:/.test(sel), '顶边：不动边宽（仍是 .slot 那一条 1px 边框）')
    ok(/var\(--shadow-slot-up\)/.test(sel), '顶边：阴影仍是本轮收薄后的那一档，没退回旧投影')
  }
}

/* 6. 负责人卡提亮（2026-11-25）：在岗片底色改用主岗那一档，投影不动
   用户口径："只改亮度，不用更厚的投影"；卡头是标准，不是被改对象。 */
{
  const hub = readPage('hub.html')
  const start = hub.indexOf('.slot[data-sid]:not(.is-vacant):not(.is-terminated){')
  /* 只取这一条规则本身（到它的收尾大括号为止），别把紧随其后的卡头规则算进来 */
  const sel = hub.slice(start, hub.indexOf('}', start) + 1)
  ok(/background:var\(--slot-main\)/.test(sel), '提亮：在岗片底色取 --slot-main（与主岗卡同一档）')
  ok(/var\(--shadow-slot-up\)/.test(sel), '提亮：投影仍用 --shadow-slot-up')
  ok(!/--shadow-slot-up-main/.test(sel), '提亮：不许改成更厚的 --shadow-slot-up-main（用户明确说不用）')
  ok(/border-top-color:var\(--slot-top-line/.test(sel), '提亮：顶边仍是上一轮定稿的 --slot-top-line，不受影响')
  /* 卡头规则不许被带上 background（它本来就是 --slot-main，重复也算"碰了"） */
  const mainSel = hub.slice(hub.indexOf('.slot[data-sid].is-main:not(.is-vacant),'), hub.indexOf('.slot[data-sid].is-main:not(.is-vacant),') + 300)
  ok(!/background:var\(--slot-main\)/.test(mainSel), '提亮：卡头规则里不许重复写 background（卡头不动）')
  /* 空槽 / 终结槽 / 外层面板阴影：口径不变 */
  ok(/\.post-slot \.slot\.is-vacant\{background:none;border-color:transparent;box-shadow:none\}/.test(hub), '提亮：空槽规则原样')
  ok(/--shadow-card:0 1px 1px rgba\(0,0,0,\.45\)/.test(hub), '提亮：外层卡阴影原样')
}

/* 7. 主岗卡"点开后再点收不起来"（2026-11-25 用户报 bug）
   根因：左栏点击 .hd 里的 .slot 时，同一个点击会先被业务监听收起卡片，再被"点会话联动右栏"
   的监听转发给右栏；右栏子页回传 space-select，外层那段逻辑发现卡是收起的就自动展开它 ——
   于是收起被立刻撤销。修法：左栏自己发起的选中，回传只做高亮，不改展开状态。 */
{
  const hub = readPage('hub.html')
  ok(/let selfSelecting = false;/.test(hub), '收起 bug：有"这次选中是我自己发起的"标记')
  ok(/selfSelecting = true;/.test(hub), '收起 bug：左栏发起选中时打标记')
  ok(/const fromSelf = selfSelecting;/.test(hub) && /selfSelecting = false;/.test(hub),
    '收起 bug：回传时读取并复位标记（只消费一次，不会一直压住右栏联动）')
  ok(/if \(fromSelf\) return;/.test(hub), '收起 bug：自己发起的回传不再改展开状态')
  /* 右栏点名联动的能力必须还在 */
  {
    const msg = hub.slice(hub.indexOf("if (d.type !== 'space-select') return;"), hub.indexOf("if (d.type !== 'space-select') return;") + 900)
    ok(/card\.classList\.add\('open'\)/.test(msg), '收起 bug：右栏点名的自动展开仍保留（没把功能删掉）')
  }
  /* 展开/收起本身仍由 .hd 点击驱动 */
  ok(/c\.open = !c\.open;/.test(hub), '收起 bug：.hd 点击的切换逻辑本身未改')
}

console.log(`[hub-layout-detail] 用例 ${passed} 条全部通过`)