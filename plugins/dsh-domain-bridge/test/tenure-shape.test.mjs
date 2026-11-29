/**
 * tenure-shape.test.mjs — 守住「/state.tenure 是数组，不是对象」这条契约
 *                        （2026-11-28，verification + p4 双重实测过的真实缺陷）
 *
 * 背景：`buildTenureIndex()` 返回的 `posts` / `projects` 都是**数组**。
 * hub 曾经按对象索引（`tenurePosts[postId]`）⇒ 恒 undefined ⇒
 *   ① 顶部「离岗」恒 0；
 *   ② 每个项目的「岗位会话历史」永远显示"还没有可追溯的任职变化"。
 *
 * 之前的测试全绿却抓不到，是因为**没有一条测试造过 st.tenure 夹具**。
 * 这个文件补上：用真实数组形状喂给页面里那两段取数逻辑（vm 里跑真源码），
 * 断言「离岗」能算出来、项目历史能出 N 行。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const spaceDir = path.join(here, '..', 'space')
const hub = fs.readFileSync(path.join(spaceDir, 'hub.html'), 'utf8')

const passed = []
const ok = (cond, msg) => { assert.ok(cond, msg); passed.push(msg) }
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); passed.push(msg) }
const readPage = (name) => fs.readFileSync(path.join(spaceDir, name), 'utf8')

/* ---------- 1. 契约层：后端产出确实是数组 ---------- */
{
  const { buildTenureIndex } = await import(
    new URL('../lib/core/tenure-history.js', import.meta.url).href
  )
  const index = buildTenureIndex({
    posts: {
      'alpha:p1': { postId: 'alpha:p1', project: 'alpha', name: 'p1', layer: 'domain', ownerSessionId: 'session-A', revision: 2 },
      /* ⚠ 事件形状必须是**真实形状**：`tenureEventShapeOf` 只按 `from`/`to` 判类型，
         `type` 字段不参与（p4 复核指出）。这里用 `from: 'session-B', to: null` = 离岗。 */
      'beta:p1': {
        postId: 'beta:p1', project: 'beta', name: 'p1', layer: 'domain', ownerSessionId: null, revision: 3,
        history: [{ sessionId: 'session-B', at: '2026-11-20T00:00:00.000Z', from: 'session-B', to: null }],
      },
    },
  })
  ok(Array.isArray(index.posts), '后端：tenure.posts 是数组')
  ok(Array.isArray(index.projects), '后端：tenure.projects 是数组')
  ok(index.posts.every((r) => typeof r.postId === 'string'), '后端：数组每项带 postId')
  ok(index.projects.every((r) => typeof r.project === 'string'), '后端：项目项带 project 名')
}

/* ---------- 2. 页面源码：必须按数组消费 ---------- */
{
  ok(/Array\.isArray\(tenurePosts\)/.test(hub), 'hub：识别 tenure.posts 为数组')
  ok(/Array\.isArray\(index\)/.test(hub), 'hub：识别 tenure.projects 为数组')
  /* 关键：不得不判形状就 tenurePosts[postId]（那正是离岗恒 0 的成因） */
  ok(/else if \(tenurePosts && typeof tenurePosts === 'object'\)[\s\S]{0,140}tenurePosts\[/.test(hub),
    'hub：键取值只出现在"对象形状"兜底分支里')
}

/* ---------- 3. 真跑取数逻辑：离岗要能算出来 ---------- */
const extract = (startMarker, endMarker) => {
  const i = hub.indexOf(startMarker)
  const j = hub.indexOf(endMarker, i)
  return (i >= 0 && j > i) ? hub.slice(i, j) : ''
}

/* 3a. renderProjectSessions：喂数组形状，要出 N 行 */
{
  const fn = extract('function renderProjectSessions(name, index){', '\nfunction projectFactsBodyHtml')
  ok(fn.length > 100, '能抽出 renderProjectSessions 源码')
  const ctx = {
    esc: (s) => String(s == null ? '' : s),
    pfRelTime: (iso) => (iso ? 'REL:' + String(iso).slice(0, 10) : ''),
  }
  vm.createContext(ctx)
  vm.runInContext(fn + '\nthis.__render = renderProjectSessions;', ctx)

  const indexArr = [
    { project: 'alpha', counts: {}, sessions: [{ sessionId: 'session-A', status: 'on', lastPostKey: 'alpha:p1', offAt: null }] },
    {
      project: 'beta',
      counts: {},
      sessions: [
        { sessionId: 'session-B', status: 'off', lastPostKey: 'beta:p1', offAt: '2026-11-20T00:00:00.000Z' },
        { sessionId: 'session-C', status: 'unknown', lastPostKey: 'beta:p2', offAt: null, missing: ['off-time'] },
      ],
    },
  ]
  const htmlBeta = ctx.__render('beta', indexArr)
  eq((htmlBeta.match(/<li class="pf-hist-row/g) || []).length, 2, '项目历史（数组形状）：beta 出 2 行')
  ok(htmlBeta.includes('session-B'), '项目历史：带上会话 id')
  ok(htmlBeta.includes('beta:p1'), '项目历史：带上最后任职岗位')
  ok(htmlBeta.includes('离岗时间未知'), '项目历史：unknown 如实标"离岗时间未知"，不猜时间')

  const htmlAlpha = ctx.__render('alpha', indexArr)
  eq((htmlAlpha.match(/<li class="pf-hist-row/g) || []).length, 1, '项目历史：alpha 出 1 行')
  ok(htmlAlpha.includes('在任'), '项目历史：在任者标"在任"')

  /* 反证：数组被当对象索引（旧写法）时为 undefined —— 这就是以前"永远空"的原因 */
  eq(indexArr['beta'], undefined, '反证：数组不能用项目名索引（旧写法必然 undefined）')
}

/* ---------- 4. 离岗判据：真跑页面里的那段取数代码（不是只 grep 源码） ---------- */
{
  /* 从 hub.html 里抠出"按数组 find / 对象兜底"那段，放进 vm 真跑。
     p4 复核指出：光有源码正则守着，将来有人把这段挪走，正则还能过但行为可能错。
     所以这里把判断逻辑抽成函数体执行，验证两端行为。 */
  const snippet = extract(
    'const tenurePosts = (st && st.tenure && st.tenure.posts) || null;',
    'slot.hadTenure = Boolean('
  )
  ok(snippet.length > 60, '能抽出离岗判据的取数片段')

  const body = `
    ${snippet}
    return episodesOf;
  `
  const runLookup = (st, postId) => {
    const ctx = { st, slot: { postId }, row: {}, String }
    vm.createContext(ctx)
    const fn = vm.runInContext(`(function(){ ${body} })`, ctx)
    return fn()
  }

  const arrShape = { tenure: { posts: [
    { postId: 'alpha:p1', episodes: [{ sessionId: 'x' }] },
    { postId: 'beta:p1', episodes: [{ sessionId: 'y' }, { sessionId: 'z' }] },
    { postId: 'gamma:p1', episodes: [] },
  ] } }

  const found = runLookup(arrShape, 'beta:p1')
  ok(found && found.postId === 'beta:p1', '真跑（数组形状）：按 postId 能找到 beta 的任职行')
  eq(found.episodes.length, 2, '真跑（数组形状）：beta 有 2 段任职')
  eq(runLookup(arrShape, 'gamma:p1').episodes.length, 0, '真跑（数组形状）：gamma 无任职 ⇒ 空着算空缺')
  eq(runLookup(arrShape, 'nope:p9'), null, '真跑（数组形状）：不存在的岗位 ⇒ null，不抛')

  /* 兼容分支也得真跑一遍：对象形状仍能用 */
  const objShape = { tenure: { posts: { 'alpha:p1': { postId: 'alpha:p1', episodes: [{ sessionId: 'x' }] } } } }
  ok(runLookup(objShape, 'alpha:p1')?.episodes.length === 1, '真跑（对象形状兜底）：键取值仍可用')

  eq(arrShape.tenure.posts['alpha:p1'], undefined, '反证：数组不能用 postId 索引（旧写法必然 undefined ⇒ 离岗恒 0）')
}

/* ---------- 5. 源码里不许再出现已删模块名 ---------- */
{
  ok(!/core\/tenures\.js/.test(hub), 'hub 注释里不再提已删的 lib/core/tenures.js')
  ok(!/st\.tenures\b/.test(hub), 'hub 不再读旧的 /state.tenures 字段')
}

/* ---------- 6. "读不到文件清单" ≠ "没有文件"（部署不完整时最易发生） ---------- */
{
  /* p4 的真实面板截图暴露：文件接口 404 时，页面同时显示
     "没有可展示的文件" 和 "读不到项目文件清单" —— 自相矛盾，
     把"读不到"伪装成"确实没有"。现在 files===null 表示未知，[] 才表示确实没有。 */
  ok(/files === null/.test(hub), '未知与空在渲染层分开：files===null 走"正在读取/未知"')
  ok(/!r\.ok\) throw new Error\('HTTP '/.test(hub), '非 2xx 响应视为读不到，不当成空清单')
  ok(/j\.ok !== true\) throw/.test(hub), '接口回 ok:false 同样视为读不到')
  ok(!/projectFactsBodyHtml\(name, tenures, \[\]\) \+/.test(hub),
    '读不到时不再用空数组渲染（那会同时显示"没有可展示的文件"）')

  /* 真跑渲染：null 与 [] 必须产出不同文案 */
  const fn = extract('function projectFactsBodyHtml(name, index, files){', '\nfunction cardHtml')
  ok(fn.length > 100, '能抽出 projectFactsBodyHtml 源码')
  const ctx = { esc: (s) => String(s == null ? '' : s), pfRelTime: () => '', renderProjectSessions: () => '<p class="pf-empty">无</p>' }
  vm.createContext(ctx)
  vm.runInContext(fn + '\nthis.__body = projectFactsBodyHtml;', ctx)
  const unknownHtml = ctx.__body('p', null, null)
  const emptyHtml = ctx.__body('p', null, [])
  ok(/正在读取文件清单/.test(unknownHtml), 'files===null ⇒ 显示"正在读取"，不显示"没有文件"')
  ok(!/没有可展示的文件/.test(unknownHtml), 'files===null ⇒ 绝不显示"没有可展示的文件"')
  ok(/没有可展示的文件/.test(emptyHtml), 'files===[] ⇒ 才显示"没有可展示的文件"')
}

/* ---------- 7. files 非数组也必须算"读不到"（verification 实测漏网的一种） ---------- */
{
  /* 三种失败形状：404 / ok:false / files 非数组。
     前两种走 catch；第三种以前被 `Array.isArray(j.files) ? j.files : []` 静默转成 [],
     于是走成功分支渲染成"没有可展示的文件"——把"接口返回坏数据"伪装成"确实没有"。 */
  ok(/if \(!Array\.isArray\(j\.files\)\) throw new Error/.test(hub),
    'files 非数组要抛错（不再静默转成空数组）')
  /* 只查**代码行**，不查注释：注释里保留旧写法是为了说明来龙去脉。 */
  const hubCode = hub.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  ok(!/Array\.isArray\(j\.files\) \? j\.files : \[\]/.test(hubCode),
    '不再有"非数组静默转空数组"这个分支')

  /* 真跑：把 fillProjectFacts 整个函数体抽出来，喂三种坏响应，断言都不许说"没有可展示的文件"。 */
  /* 用括号配对取完整函数体，避免固定结束标记切错导致 SyntaxError。 */
  const sliceFunction = (source, header) => {
    const i = source.indexOf(header)
    if (i < 0) return ''
    let depth = 0
    let started = false
    for (let k = i; k < source.length; k += 1) {
      const ch = source[k]
      if (ch === '{') { depth += 1; started = true } else if (ch === '}') {
        depth -= 1
        if (started && depth === 0) return source.slice(i, k + 1)
      }
    }
    return ''
  }
  const fullFill = sliceFunction(hub, 'async function fillProjectFacts(name, det){')
  ok(fullFill.length > 200, '能抽出完整的 fillProjectFacts 函数')
  const fnBody = fullFill.replace(/^async function fillProjectFacts\(name, det\)\{/, '').replace(/\}$/, '')

  const mkBox = () => ({ innerHTML: '' })
  const runWith = async (payload, { ok: rOk = true, status = 200 } = {}) => {
    const box = mkBox()
    const det = {
      querySelector: () => box,
      closest: () => null,
    }
    const ctx = {
      det,
      name: 'proj',
      DATA: [],
      esc: (s) => String(s == null ? '' : s),
      pfRelTime: () => '',
      String,
      Error,
      encodeURIComponent,
      setTimeout,
      renderProjectSessions: () => '<p class="pf-empty">无</p>',
      // projectFactsBodyHtml 用真的（从页面抽）
      fetch: async () => ({ ok: rOk, status, json: async () => payload }),
      location: { origin: 'http://x' },
    }
    /* 把页面里真实的 projectFactsBodyHtml 也塞进来 */
    const bodyFn = extract('function projectFactsBodyHtml(name, index, files){', '\nfunction cardHtml')
    const ctx2 = { esc: ctx.esc, pfRelTime: ctx.pfRelTime, renderProjectSessions: ctx.renderProjectSessions }
    vm.createContext(ctx2)
    vm.runInContext(bodyFn + '\nthis.__body = projectFactsBodyHtml;', ctx2)
    ctx.projectFactsBodyHtml = ctx2.__body

    vm.createContext(ctx)
    /* 函数体里含 await，包装时必须是 async 函数（少了这个关键字就是 SyntaxError）。 */
    const fn = vm.runInContext(`(async function(){ ${fnBody.replace(/^async function fillProjectFacts\(name, det\)\{/, '')} })`, ctx)
    await fn()
    return box.innerHTML
  }

  const bad404 = await runWith({}, { ok: false, status: 404 })
  ok(/读不到项目文件清单/.test(bad404) && !/没有可展示的文件/.test(bad404), '真跑 404：说"读不到"，不说"没有文件"')

  const badOk = await runWith({ ok: false, error: 'boom' })
  ok(/读不到项目文件清单/.test(badOk) && !/没有可展示的文件/.test(badOk), '真跑 ok:false：说"读不到"，不说"没有文件"')

  const badFiles = await runWith({ ok: true, files: 'nope' })
  ok(/读不到项目文件清单/.test(badFiles), '真跑 files 非数组：说"读不到"')
  ok(!/没有可展示的文件/.test(badFiles), '真跑 files 非数组：不许出现"没有可展示的文件"（这正是漏网的那条）')

  const good = await runWith({ ok: true, files: [] })
  ok(/没有可展示的文件/.test(good), '真跑 正常返回空数组：才显示"没有可展示的文件"')
}

console.log(`[tenure-shape] 用例 ${passed.length} 条全部通过`)
