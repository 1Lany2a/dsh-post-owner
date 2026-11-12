// v0.8.0 popup menus — host-side option building and the "no live agent" guard.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildMenuOptions, runMenuChoice, registerMenuRoutes } from '../lib/adapters/dsh/menu.js'
import { wizardData } from '../lib/adapters/dsh/wizard.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-menu-'))
const domainsFile = path.join(root, 'domains.json')
const cwd = path.join(root, 'tixiweihu')
fs.mkdirSync(cwd, { recursive: true })
const stateDir = path.join(root, 'state')
const postsPath = path.join(stateDir, 'posts.json')

/**
 * 2.0（T16 收尾）：夹具从"旧声明册 owners"改成**直接写账本**。
 * 语义保持不变：同一个「项目:岗位」只有一条岗位，换人＝改 ownerSessionId（不是新建一条）。
 */
let postSeq = 0
function seedPost({ project, name, layer = 'domain', ownerSessionId = null, postId = null }) {
  fs.mkdirSync(stateDir, { recursive: true })
  let book
  try {
    book = JSON.parse(fs.readFileSync(postsPath, 'utf8'))
  } catch {
    book = { schemaVersion: 2, updatedAt: new Date().toISOString(), seq: {}, posts: {} }
  }
  book.posts = book.posts && typeof book.posts === 'object' ? book.posts : {}
  book.seq = book.seq && typeof book.seq === 'object' ? book.seq : {}
  const existing = Object.values(book.posts).find(
    (post) => post && post.project === project && post.name === name && !post.terminatedAt,
  )
  const id = postId || (existing && existing.postId) || `${project}:p${++postSeq}`
  const base = existing || {
    postId: id,
    createdAt: '2026-11-01T00:00:00.000Z',
    createdBy: 'session-seed',
    revision: 0,
    lastOperationId: null,
    pendingHandoff: null,
    meta: {},
    history: [],
    terminatedAt: null,
    terminatedBy: null,
    terminateNote: null,
  }
  book.posts[id] = {
    ...base,
    postId: id,
    name,
    layer,
    project,
    ownerSessionId: ownerSessionId || null,
    since: ownerSessionId ? base.since || new Date().toISOString() : base.since || null,
    by: null,
    note: base.note || '',
    revision: (base.revision || 0) + 1,
  }
  fs.writeFileSync(postsPath, JSON.stringify(book, null, 2) + '\n', 'utf8')
}
seedPost({ project: 'qidongchengxu', name: 'asr', ownerSessionId: 'session-owner0001' })

const config = { domainsFile, stateDir }
const deps = { config, commandDefs: [] }
const ctx = { get: () => undefined, agents: { get: () => null } }
const sessionId = 'session-menu0001'
let passed = 0
const ok = (cond, message) => { assert.ok(cond, message); passed++ }

// 1. 2026-11-11（用户）：「查看身份与所在岗位」是**纯只读面板** —— 一行可执行动作都不许有。
//    以前这里挂着 `system` / `project` / `domain <key>` 三个可执行 id，点下去真的会认领，
//    于是"查看身份"里混进了写操作。认领改走 `/claim`，换人走 `/handoff`。
{
  const out = buildMenuOptions(ctx, deps, { command: 'register', sessionId, cwd })
  ok(out.ok === true, 'register menu 应成功')
  const ids = out.options.map((o) => String(o.id ?? ''))
  ok(ids.every((id) => id === ''), `register 每行 id 都必须为空（不许有可执行认领行），实际 ${ids.join('/')}`)
  ok(!out.options.some((o) => o.confirmation), 'register 不再有任何确认弹层（它是只读的，不做写操作）')
  ok(out.options.some((o) => String(o.label).includes('体系主')), 'register 仍要显示体系层谁在任')
  ok(out.options.some((o) => String(o.label).includes('项目主')), 'register 仍要显示项目层谁在任')
  const ownedRow = out.options.find((o) => String(o.label).includes('qidongchengxu:asr'))
  ok(!!ownedRow && ownedRow.action === false, '已在任的岗位应显示为不可点的一行')
  ok(out.options.every((o) => typeof o.label === 'string' && o.label.length > 0), '每个选项都要有 label')
}

// 2. 1.0（2026-11-03）：`/pause` / `/resume` / `/pause-all` 三条命令已随「暂停」能力一起下线
// ⇒ 菜单必须回 unknown-command，一行可点选项都不给（静默给空菜单会让人以为面板坏了）。
{
  for (const command of ['pause', 'resume', 'pause-all']) {
    const out = buildMenuOptions(ctx, deps, { command, sessionId, cwd })
    ok(out.ok === false, `${command} 菜单应已下线（ok 必须 false）`)
    ok(String(out.error).startsWith('unknown-command'), `${command} 菜单应回 unknown-command（实际 ${out.error}）`)
    ok(out.options.length === 0, `${command} 菜单不能再给任何可点行`)
  }
}

// 2b. v0.8.5（菜单 A）：所有行都要带分组标题，且除「新岗位」那条提示外都是可直接执行的动作
{
  // v1.3（2026-11-07 快捷菜单适配）：菜单面从五条扩到**八条**。
  // 新补的三条（newpost / unpost / deretire）形状都是"拿一个已存在的岗位键当唯一参数"，
  // 所以菜单能完整覆盖：每行 id 就是岗位键，/run 原样拼成 `/<命令> <岗位键>`。
  // **/post 仍然不在这一列**：它要一个"还不存在的岗位名"，菜单无从选择（见 menu.js 的同名注释）。
  // 2026-11-12：**/handoff 也移出这一列**——交接不再有 /menu 多级分支，它在一级目录里
  //   声明 `openPanel:'handoff'`，由客户端直接呼出换届面板（同一实例），所以这里没有"菜单面"。
  for (const command of ['register', 'initialize', 'retire', 'release', 'newpost', 'unpost', 'deretire']) {
    const out = buildMenuOptions(ctx, deps, { command, sessionId, cwd })
    ok(out.ok === true, `${command} 菜单应成功`)
    ok(out.options.length > 0, `${command} 菜单不能为空`)
    ok(out.options.every((o) => o.group && typeof o.group.label === 'string'), `${command} 每一行都要有分组标题`)
  }
}

// 2c. v1.3：三条新菜单面的**判据**必须与命令层一致（列出来的每一行都得真能执行）
{
  // 建一本独立账本，用完删掉——不许污染上面那份夹具。
  const setupBook = (rows) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-menu2c-'))
    const book = { schemaVersion: 2, updatedAt: new Date().toISOString(), seq: {}, posts: {} }
    rows.forEach((row, index) => {
      const id = `${row.project}:p${index + 1}`
      book.posts[id] = {
        postId: id,
        name: row.name,
        layer: 'domain',
        project: row.project,
        ownerSessionId: row.ownerSessionId || null,
        since: null,
        createdAt: '2026-11-01T00:00:00.000Z',
        createdBy: 'session-seed',
        revision: 0,
        lastOperationId: null,
        pendingHandoff: null,
        meta: {},
        history: [],
        terminatedAt: null,
        terminatedBy: null,
        terminateNote: null,
      }
    })
    fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify(book, null, 2) + '\n', 'utf8')
    return { dir, deps2: { config: { domainsFile, stateDir: dir }, commandDefs: [] } }
  }

  const mixed = setupBook([
    { project: 'demo', name: 'docs' }, // 空岗
    { project: 'demo', name: 'ui', ownerSessionId: 'session-other0001' }, // 有人在任
  ])
  try {
    const np = buildMenuOptions(ctx, mixed.deps2, { command: 'newpost', sessionId, cwd })
    ok(np.ok === true, '2c-1 newpost 菜单应成功')
    ok(np.options.some((o) => o.id === 'demo:docs'), '2c-2 newpost 要列出空岗 demo:docs')
    ok(!np.options.some((o) => o.id === 'demo:ui'), '2c-3 newpost 不许列出有人持有的岗位')
    ok(np.options.every((o) => o.group && typeof o.group.label === 'string'), '2c-4 newpost 每行都要有分组标题')

    const up = buildMenuOptions(ctx, mixed.deps2, { command: 'unpost', sessionId, cwd })
    ok(up.options.some((o) => o.id === 'demo:docs'), '2c-5 unpost 要列出空岗')
    ok(!up.options.some((o) => o.id === 'demo:ui'), '2c-6 unpost 不许列出有人持有的岗位')
    ok(up.options.every((o) => o.confirmation), '2c-7 unpost 每一行都必须带确认（不可逆动作）')

    const dr = buildMenuOptions(ctx, mixed.deps2, { command: 'deretire', sessionId, cwd })
    ok(dr.options.some((o) => o.id === 'demo:ui'), '2c-8 deretire 要列出别人持有的岗位')
    ok(!dr.options.some((o) => o.id === 'demo:docs'), '2c-9 deretire 不许列出空岗（没人可退）')
    ok(dr.options.every((o) => o.confirmation), '2c-10 deretire 每一行都必须带确认')
  } finally {
    fs.rmSync(mixed.dir, { recursive: true, force: true })
  }

  // 全空时三条都要给"没有可做的"提示行，而不是给一排点不动的假选项。
  const empty = setupBook([])
  try {
    for (const command of ['newpost', 'unpost', 'deretire']) {
      const out = buildMenuOptions(ctx, empty.deps2, { command, sessionId, cwd })
      ok(out.ok === true, `2c-11 ${command} 空账本时菜单仍应成功`)
      ok(out.options.length === 1, `2c-12 ${command} 空账本时只给一行提示（实际 ${out.options.length}）`)
      ok(out.options[0].id === '', `2c-13 ${command} 提示行 id 必须为空（否则会被当成可执行项）`)
    }
  } finally {
    fs.rmSync(empty.dir, { recursive: true, force: true })
  }
}

// 3. 1.0：菜单/健康检查的命令名单必须与 `buildCommandDefs` 的命令表逐字对齐
//   （原来那份名单还挂着 pause / resume / pause-all ⇒ /health 里那三项永远 false，反而掩盖真问题）。
//   2026-11-09（施工清单 C1/C2）：加了 `/spawn`（建会话 + 真代认领），`/newpost` 保留成它的别名
//   ⇒ 命令面从九条变**十条**。这条断言**没有放宽**：它比的是"两份名单逐字相同"，
//   只是把"九"这个数字换成"十"（数字本身不是判据，"名单一致"才是）。
{
  const { buildCommandDefs } = await import('../lib/adapters/dsh/commands.js')
  const real = buildCommandDefs({}, { config, primitives: {}, commandDefs: [] }).map((def) => def.name).sort()
  /* 2026-11-11：命令面从十条变**十二条**（补 `/claim` `/transfer` —— 菜单早就有这两个
     入口、命令层却没有，从菜单点进去必然失败）。
     这条断言**没有放宽**：判据是"两份名单逐字相同"，数字只是跟着名单走。 */
  ok(real.length === 12, `真实命令表应是十二条（实际 ${real.length}：${real.join('/')}）`)
  // 反向钉子：新增的两条必须在里面（防止"数量对了但补错了命令"）。
  ok(real.includes('claim'), '命令表里必须有 /claim（认领空岗，菜单一级目录有入口）')
  ok(real.includes('transfer'), '命令表里必须有 /transfer（直接换人，菜单一级目录有入口）')
  // 反向钉子：新增的 `/spawn` 必须在里面，而且别名 `/newpost` 也还在（C2 的口径是"并存"不是"替换"）。
  ok(real.includes('spawn'), '命令表里必须有 /spawn（施工清单 C1）')
  ok(real.includes('newpost'), '/newpost 必须保留成 /spawn 的别名（施工清单 C2）')
  const source = fs.readFileSync(new URL('../lib/adapters/dsh/menu.js', import.meta.url), 'utf8')
  const match = /const names = \[([^\]]+)\]/.exec(source)
  ok(!!match, '/health 的命令名单应能在 menu.js 里找到（格式变了就同步改这条）')
  const healthNames = match
    ? match[1]
        .split(',')
        .map((item) => item.trim().replace(/^'|'$/g, ''))
        /* 名单是**多行**数组（十个名字一行放不下）⇒ 捕获组尾部会带一个缩进空串。
           这里滤掉空串是**解析修正**，不是放宽：空串不是命令名，参与比较只会制造假差异。 */
        .filter(Boolean)
        .sort()
    : []
  ok(
    JSON.stringify(healthNames) === JSON.stringify(real),
    `/health 的命令名单必须与 buildCommandDefs 逐字对齐（名单 ${healthNames.join('/')} vs 真实 ${real.join('/')}）`,
  )
}

// 4. retire is confirmable and initialize/handoff expose their choices
{
  ok(buildMenuOptions(ctx, deps, { command: 'retire', sessionId, cwd }).options[0].confirmation, '退役必须带确认')
  ok(buildMenuOptions(ctx, deps, { command: 'initialize', sessionId, cwd }).options.some((o) => o.id === 'check'), 'initialize 应有 check')
  /* 2026-11-12（用户）：交接不再走 /menu 多级菜单 —— 它由一级目录的 `openPanel` 声明
     直接呼出换届面板（与 /handoff、hub「交接」同一个实例）。所以这里改成钉"它确实不再是
     一条菜单分支"，而不是原来那句"应给出两档以上"。 */
  ok(buildMenuOptions(ctx, deps, { command: 'handoff', sessionId, cwd }).ok === false, 'handoff 不再是 /menu 的多级分支（交接走面板）')
}

// 5. identity-aware details come from the duty table（本夹具还没有账本 ⇒ 由 dutiesOf 的旧册兜底读出）
{
  seedPost({ project: 'tixiweihu', name: 'system', layer: 'system', ownerSessionId: sessionId })
  const out = buildMenuOptions(ctx, deps, { command: 'retire', sessionId, cwd })
  // 2026-11-11：退役不再「撤注册 / 暂停 / 降权限」（那些能力已下线或按用户拍板移除）。
  // 这条钉的是"文案如实"：只交出一个岗位、不降沙箱。
  ok(
    out.options[0].detail.includes('交出它那个岗位') && out.options[0].detail.includes('不降沙箱'),
    `退役文案必须如实（实际：${out.options[0].detail}）`,
  )
}

// 6. unknown command and offline session
{
  ok(buildMenuOptions(ctx, deps, { command: 'nope', sessionId, cwd }).ok === false, '未知命令应报错')
  const withDef = { ...deps, commandDefs: [{ name: 'register', async handler() { return { kind: 'success', text: 'should-not-run' } } }] }
  const run = await runMenuChoice(ctx, withDef, { command: 'register', sessionId, input: '' })
  ok(run.ok === false && run.text.includes('没有活 Agent'), '会话离线时菜单动作应拒绝')
}

// 7. 2026-11-11（用户）：register 不再有"成为体系主"这类写入口 ⇒ 也不再有二次确认。
//    这一条同时钉住「有 / 没有 SYSTEM-OVERVIEW.md 都不改变它是只读面板」。
{
  fs.writeFileSync(path.join(cwd, 'SYSTEM-OVERVIEW.md'), '# marker\n', 'utf8')
  const out = buildMenuOptions(ctx, deps, { command: 'register', sessionId, cwd })
  ok(out.options.every((o) => !o.confirmation), 'register 任何情况下都不再有确认弹层（它是只读的）')
  ok(out.options.every((o) => String(o.id ?? '') === ''), 'register 任何情况下都不再带可执行 id')
  ok(out.options.some((o) => String(o.label).includes('体系主')), '体系层这一行仍然要在（只读显示谁在任）')
}

// 8. 1.0（2026-11-03）：菜单与换届向导的身份都只从 `dutiesOf(config)` 来 —— 源码里不许再直接读旧账
{
  const FORBIDDEN = ['readRegistrations', 'identityOf', 'loadDeclarations', 'loadDomainStates']
  const strip = (raw) =>
    raw
      .split('\n')
      .filter((line) => {
        const t = line.trim()
        return t !== '' && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
      })
      .join('\n')
  for (const file of ['menu.js', 'wizard.js']) {
    // wave5（2026-11-06）：menu.js / wizard.js 已整文件搬去 L3 适配层，源码扫描要跟着走。
    const live = strip(fs.readFileSync(new URL(`../lib/adapters/dsh/${file}`, import.meta.url), 'utf8'))
    const hits = FORBIDDEN.filter((name) => new RegExp(`\\b${name}\\s*\\(`).test(live))
    ok(hits.length === 0, `${file} 不许再直接读旧账（发现：${hits.join(' / ')}）——身份只走 dutiesOf(config)`)
    ok(live.includes('dutiesOf('), `${file} 必须仍从 dutiesOf(config) 取身份`)
  }

  // 向导的层级来自同一张在任表（此时账本还没有 posts.json ⇒ dutiesOf 用旧册兜底读出体系那一条）。
  const wizard = await wizardData(ctx, deps, { sessionId, cwd })
  ok(wizard.ok === true, '向导数据应返回成功')
  ok(
    wizard.layers.length === 1 && wizard.layers[0].key === 'tixiweihu:system' && wizard.layers[0].layer === 'system',
    `向导的层级必须来自在任表（实际 ${JSON.stringify(wizard.layers)}）`,
  )
  ok(
    wizard.defaultLayer.layer === 'system' && wizard.defaultLayer.key === 'tixiweihu:system',
    '默认层级必须与在任表的层级/键一致',
  )
}

// 9. 2026-11-12（用户）：交接**不再自己造一套多级 UI** —— 快捷菜单、`/handoff` 裸命令、
//    hub「交接」按钮三个入口共用同一个换届面板实例（`@handoff-panel` 那段手风琴）。
//    实现机制：一级目录里那一行声明 `openPanel:'handoff'`，客户端见字段就调面板入口，
//    不拉 `/menu` 的二级。所以原来断言"①预设 → ②退役屏 / 逐项设置逐屏"的那几条必须改：
//    多级分支已经整段删掉，`/menu?command=handoff` 回 unknown-command。
{
  const root9 = buildMenuOptions(ctx, deps, { command: '', sessionId, cwd })
  const entry = root9.options.find((o) => o && o.openPanel === 'handoff')
  ok(!!entry, '9-1 一级目录里必须有声明 openPanel:handoff 的「交接」项')
  ok(entry.id === 'handoff' && entry.action === true, '9-2 该项仍可点、id 仍是命令名（客户端拿它记日志）')
  ok(
    entry.enter !== true,
    '9-3 openPanel 项**不是**"进下一级"（进了就会去拉已删除的二级分支）',
  )
  ok(
    root9.options.every((o) => !(o && o.openPanel && o.enter === true)),
    '9-4 任何 openPanel 行都不许同时带 enter:true（两种入口互斥）',
  )

  const built = buildMenuOptions(ctx, deps, { command: 'handoff', sessionId, cwd })
  ok(built.ok === false, '9-5 /menu?command=handoff 不再返回多级菜单（分支已删）')
  ok(String(built.error || '').startsWith('unknown-command'), `9-6 应如实回 unknown-command（实际 ${built.error}）`)
  ok(
    Array.isArray(built.options) && built.options.every((o) => !Array.isArray(o.path)),
    '9-7 响应里不许再残留多级 path（旧面板的①→⑥ 屏必须真的没了）',
  )
  ok(
    !/command\s*===\s*'handoff'/.test(fs.readFileSync(new URL('../lib/adapters/dsh/menu.js', import.meta.url), 'utf8')),
    '9-8 menu.js 里 handoff 多级分支必须整段删除（不是停用、不是绕开）',
  )

  /* 客户端那一半：声明字段得有消费者，否则"带字段"只是装饰。 */
  const client = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  ok(
    client.includes('function openDeclaredPanel(option)') &&
      (client.match(/openDeclaredPanel\(option\)/g) || []).length >= 3,
    '9-9 客户端必须有 openDeclaredPanel，并且在"点击"和"Enter/Tab"两条入口都拦住它',
  )
  ok(
    /openPanel:\s*\(panel, sessionId\)/.test(client),
    '9-10 菜单宿必须把面板入口接上（openPanel:(panel, sessionId)=>…），否则字段没人消费',
  )
}
// 10. v1.2（2026-10-29 奥卡姆）：别人在任时不再提供「接手」，只显示谁在任、换人走 /handoff
{
  seedPost({ project: 'tixiweihu', name: 'system', layer: 'system', ownerSessionId: 'session-other0001' })
  const out = buildMenuOptions(ctx, deps, { command: 'register', sessionId, cwd })
  const sys = out.options.find((o) => String(o.label).includes('体系主'))
  ok(!!sys, 'register 菜单应有体系层那一行')
  ok(sys.id === '', `register 的每一行都不可点（id 空，实际 ${sys.id}）`)
  ok(!out.options.some((o) => String(o.id).includes('takeover')), '不应再有 takeover 行')
  const projRow = out.options.find((o) => String(o.label).includes('项目主'))
  ok(!!projRow, '项目层那一行仍要在')
  ok(projRow.id === '' && projRow.action === false, 'register 里项目层也是只读行（认领走 /claim）')
}

// 11. F-11 / F-12：真跑 registerMenuRoutes 注册的 handler —— Host 闸（IPv6 本机）与请求体上限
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
  const dispose = registerMenuRoutes(routeCtx, deps)
  ok(typeof dispose === 'function', 'registerMenuRoutes 应返回 disposer')
  ok(routes.has('/api/dsh-domain-bridge/menu') && routes.has('/api/dsh-domain-bridge/run'), '菜单路由应挂上 menu/run')

  const makeReq = (host, chunks) => {
    const handlers = {}
    const req = {
      headers: { host },
      url: '/',
      on(event, fn) {
        handlers[event] = fn
        return req
      },
    }
    // 像真的流一样：订阅完成后才吐数据。
    setTimeout(() => {
      for (const chunk of chunks) handlers.data?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
      handlers.end?.()
    }, 0)
    return req
  }
  const makeRes = () => {
    const res = { status: null, body: '' }
    res.writeHead = (status) => {
      res.status = status
    }
    res.end = (body) => {
      res.body = String(body ?? '')
    }
    return res
  }
  const post = async (path, host, bodyText) => {
    const res = makeRes()
    await routes.get(path)(makeReq(host, [bodyText]), res)
    return res
  }

  const small = JSON.stringify({ command: 'register', sessionId })
  for (const host of ['127.0.0.1:8652', 'localhost:8652', '[::1]:8652', '[::1]']) {
    const res = await post('/api/dsh-domain-bridge/menu', host, small)
    ok(res.status === 200, `F-11：本机 Host「${host}」应放行（实际 ${res.status}）`)
  }
  for (const host of ['evil.example:8652', '192.168.1.5:8652', 'localhost.attacker.example:8652', '']) {
    const res = await post('/api/dsh-domain-bridge/menu', host, small)
    ok(res.status === 403, `F-11：非本机 Host「${host}」必须拒绝（实际 ${res.status}）`)
  }

  const big = JSON.stringify({ command: 'register', sessionId, pad: 'x'.repeat(70000) })
  const tooLarge = await post('/api/dsh-domain-bridge/menu', '127.0.0.1:8652', big)
  ok(tooLarge.status === 413, `F-12：>64KB 请求体应回 413（实际 ${tooLarge.status}）`)
  let rejected = null
  try {
    rejected = JSON.parse(tooLarge.body)
  } catch {
    rejected = null
  }
  ok(
    rejected && rejected.ok === false && rejected.reason === 'body-too-large',
    'F-12：应明确回 ok:false + reason:body-too-large',
  )
  ok(!String(tooLarge.body).includes('unknown-command'), 'F-12：不能把截断内容当命令解析成「未知命令」')

  const runTooLarge = await post('/api/dsh-domain-bridge/run', '127.0.0.1:8652', big)
  ok(runTooLarge.status === 413, '/run 也必须回 413（三条读 body 的路由同一口径）')

  // 正常大小的请求体不受影响（别把上限做成"一律拒绝"）。
  const nearLimit = JSON.stringify({ command: 'register', sessionId, pad: '' })
  const nearRes = await post('/api/dsh-domain-bridge/menu', '127.0.0.1:8652', nearLimit)
  ok(nearRes.status === 200, '正常大小的请求体不受影响')

  dispose()
  ok(!routes.has('/api/dsh-domain-bridge/menu'), 'disposer 应摘掉路由')
}

// 12. v0.8.20 /release 菜单：只列**我持有的**岗位，文案说清「只交出这个岗位，会话继续」，且 id 就是可执行的岗位键
{
  seedPost({ project: 'qidongchengxu', name: 'docs', ownerSessionId: sessionId })

  const out = buildMenuOptions(ctx, deps, { command: 'release', sessionId, cwd })
  ok(out.ok === true, 'release 菜单应成功')
  const ids = out.options.map((o) => o.id)
  ok(ids.includes('qidongchengxu:docs'), 'release 菜单要列出我持有的岗位，且 id 就是能直接执行的岗位键')
  ok(!ids.includes('qidongchengxu:asr'), '别人的岗位不出现在「交出」清单里（只能交自己持有的）')
  const row = out.options.find((o) => o.id === 'qidongchengxu:docs')
  ok(row.label.includes('交出'), '行文案要说清这是在「交出」一个岗位')
  ok(row.detail.includes('会话继续'), '行详情必须写清「只交出这个岗位，会话继续」')
  ok(row.confirmation && row.confirmation.confirmLabel, '交出任在声明是写盘动作，必须带二次确认')
  ok(out.options.every((o) => o.group && typeof o.group.label === 'string'), 'release 每一行都要有分组标题')

  // 一个岗位都没持有时：只给一行只读提示，不留空白菜单
  const none = buildMenuOptions(ctx, deps, { command: 'release', sessionId: 'session-nobody0001', cwd })
  ok(none.ok === true && none.options.length === 1 && none.options[0].id === '', '没有可交出的岗位时应给一行只读提示')

  // 菜单执行路径必须把岗位键原样带给 /release（id === 命令的 rawInput）
  const seen = []
  const withRelease = {
    ...deps,
    commandDefs: [
      {
        name: 'release',
        async handler(invocation) {
          seen.push(invocation.rawInput)
          return { kind: 'success', text: 'release-fake-receipt' }
        },
      },
    ],
  }
  const runCtx = { get: (name) => (name === 'agents' ? { get: (id) => ({ id, session: { header: {} } }) } : undefined) }
  const run = await runMenuChoice(runCtx, withRelease, { command: 'release', sessionId, input: 'qidongchengxu:docs' })
  ok(run.ok === true, '菜单点「交出」应执行成功')
  ok(seen.length === 1 && seen[0] === 'qidongchengxu:docs', `菜单执行路径必须把岗位键带给 /release（实际 ${JSON.stringify(seen)}）`)
}

// 13. 1.0 真值优先级：账本 `posts.json` 一存在，菜单/向导就**只认账本**（旧册里的行一律不再参与）。
//   这是「换数据源」最该钉死的一条：此时旧册里仍有 tixiweihu:system / qidongchengxu:docs，
//   若菜单还读它，面板就会显示出账本里已经不存在的身份。
{
  const ledgerStateDir = path.join(root, 'state-ledger')
  fs.mkdirSync(ledgerStateDir, { recursive: true })
  const book = {
    schemaVersion: 2,
    updatedAt: new Date().toISOString(),
    seq: {},
    posts: {
      'tixiweihu:p1': { name: 'ops', layer: 'domain', project: 'tixiweihu', ownerSessionId: sessionId, since: '2026-11-01T00:00:00.000Z' },
      'tixiweihu:p2': { name: 'system', layer: 'system', project: 'tixiweihu', ownerSessionId: 'session-other0001', since: '2026-11-01T00:00:00.000Z' },
      'other:p1': { name: 'asr', layer: 'domain', project: 'other', ownerSessionId: 'session-other0001', since: '2026-11-01T00:00:00.000Z' },
    },
  }
  fs.writeFileSync(path.join(ledgerStateDir, 'posts.json'), JSON.stringify(book, null, 2) + '\n', 'utf8')
  const ledgerDeps = { ...deps, config: { ...config, stateDir: ledgerStateDir } }

  const register = buildMenuOptions(ctx, ledgerDeps, { command: 'register', sessionId, cwd })
  const ids = register.options.map((o) => o.id)
  ok(register.options.some((o) => String(o.label).includes('tixiweihu:ops')), '账本里我持有的岗位必须出现（只读显示）')
  ok(!register.options.some((o) => String(o.label).includes('qidongchengxu:docs')), '旧册里我的岗位在账本存在时**不许**再出现（账本优先）')
  ok(ids.every((id) => String(id ?? '') === ''), 'register 全部行都不可点（2026-11-11 起它是纯只读面板）')
  ok(
    register.options.some((o) => String(o.label).includes('other:asr')),
    '别人在任的岗位只显示谁在任',
  )
  ok(ids.every((id) => String(id ?? '') === ''), '账本里的体系主是别人 ⇒ 这一行也不可点（register 不提供认领）')

  const release = buildMenuOptions(ctx, ledgerDeps, { command: 'release', sessionId, cwd })
  ok(
    release.options.map((o) => o.id).join('|') === 'tixiweihu:ops',
    `交出清单只该有账本里我持有的那个岗位（实际 ${release.options.map((o) => o.id).join('|')}）`,
  )

  const wizard = await wizardData(ctx, ledgerDeps, { sessionId, cwd })
  ok(
    wizard.layers.length === 1 && wizard.layers[0].key === 'tixiweihu:ops' && wizard.layers[0].layer === 'domain',
    `向导层级必须只来自账本（实际 ${JSON.stringify(wizard.layers)}）`,
  )
  ok(wizard.defaultLayer.layer === 'domain', '默认层级按账本层级走（这里是岗位层）')
}

// 14. v1.4（2026-11-07）快捷菜单一级目录 + `action` 字段 + `/post` 分支补齐
//   钉死四件事，都是这一版**新增的契约**：
//     ① `command` 为空 ⇒ 返回一级目录（不能是 unknown-command）；
//     ② 每行都有布尔 `action`，能区分"只读信息"和"真能点的动作"；
//     ③ 一级目录每行带 `enter:true`（点它＝进下一级，不是执行）；
//     ④ 以前回 unknown-command 的 `/post` 现在也有菜单面（全只读，因为岗位名还不存在）。
//
//   背景：这套快捷菜单（一级目录 + 底部按钮）原先只在主干的未提交工作区里，
//   内核解耦分支上一直没有 ⇒ 隔离实例里"没有快捷菜单"。这条用例是并进来时补的护栏。
{
  const quickStateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-menu-quick-'))
  const seed = (posts) => {
    const book = { schemaVersion: 2, updatedAt: new Date().toISOString(), seq: {}, posts: {} }
    for (const [key, row] of Object.entries(posts)) {
      const [project, name] = key.split(':')
      book.posts[key] = {
        postId: key,
        name,
        layer: name === 'system' ? 'system' : name === 'main' ? 'project' : 'domain',
        project,
        ownerSessionId: row.ownerSessionId ?? null,
        since: '2026-11-01T00:00:00.000Z',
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
      }
    }
    fs.writeFileSync(path.join(quickStateDir, 'posts.json'), JSON.stringify(book, null, 2) + '\n', 'utf8')
    return { config: { domainsFile, stateDir: quickStateDir }, commandDefs: [] }
  }

  const quickDeps = seed({
    'demo:main': { ownerSessionId: sessionId },
    'demo:free': {}, // 空岗
    'demo:taken': { ownerSessionId: 'session-other0002' },
  })
  // 账本里真实存在、且**还在用**（未终结）的岗位键。14-15 用它判定"这一行的 id 是不是死入口"。
  const activeKeys = ['demo:main', 'demo:free', 'demo:taken']

  try {
    // ① 一级目录
    const rootMenu = buildMenuOptions(ctx, quickDeps, { command: '', sessionId, cwd })
    ok(rootMenu.ok === true, `14-1 空 command 必须返回一级目录，不能是 unknown-command（实际 ${rootMenu.error || 'ok'}）`)
    ok(rootMenu.level === 'root', '14-2 一级目录要带 level:root（客户端靠它区分目录与参数菜单）')
    ok(rootMenu.options.length >= 5, `14-3 一级目录至少列出 5 条有菜单分支的命令（实际 ${rootMenu.options.length}）`)
    ok(
      rootMenu.options.every((o) =>
        o.openPanel
          ? o.action === true && Boolean(o.id)
          : o.enter === true && o.action === true && Boolean(o.id),
      ),
      '14-4 一级目录每行要么是「进下一级」(enter:true + 非空 id)，要么是「直接呼出面板」(openPanel + 非空 id)',
    )
    ok(
      rootMenu.options.every((o) => o.group && typeof o.group.label === 'string'),
      '14-5 一级目录每行都要有分组标题',
    )
    ok(
      rootMenu.options.every((o) => Number.isInteger(o.count) && o.count >= 0),
      '14-6 一级目录每行都要带 count（客户端拿它显示"几项"）',
    )
    const rootIds = rootMenu.options.map((o) => o.id)
    /* 2026-11-11：一级目录按用户"九条清单"重排（`对会话` / `对体系` 两个分组），
       **不再列「交出一个岗位」**——用户明确要求 `release` 与 `retire` 收敛成同一个退出动作，
       菜单只留「退役」这一条入口。`release` 本身没下线：斜杠 `/release`、工具 `release`、
       以及它的菜单分支（"没有可交出的岗位"提示行）都还在，分支由下面 14-9 单独钉住。
       ⇒ 所以这里不再要求 `release` 出现在**目录**里；要求的是"目录不许缺关键入口"。 */
    ok(
      rootIds.includes('post') && rootIds.includes('deretire'),
      `14-7 一级目录必须包含关键入口 post / deretire（实际 ${rootIds.join('/')}）`,
    )
    // 目录**不许**藏 unterminated 的幽灵项：每条 id 必须真能进下一级（不是拍脑袋写死的清单）
    // 2026-11-12：声明 `openPanel` 的行没有二级菜单可探（它直接呼出面板），
    //   所以从"必须有菜单分支"这条判据里排除，改由下面 14-8b 单独钉它的形状。
    const notActuallyBuilt = rootMenu.options
      .filter((o) => !o.openPanel)
      .map((o) => o.id)
      .filter((id) => {
        const probe = buildMenuOptions(ctx, quickDeps, { command: id, sessionId, cwd })
        return !probe || probe.ok !== true
      })
    ok(notActuallyBuilt.length === 0, `14-8 目录里的每条命令都必须真有菜单分支（这些没有：${notActuallyBuilt.join('/') || '无'}）`)
    /* openPanel 行不是幽灵项，但也不能是"挂个空字段糊弄前端"：
       面板名必须非空、带徽标（客户端靠徽标告诉人"点它开面板，不是进二级"）。 */
    const panelRows = rootMenu.options.filter((o) => o.openPanel)
    ok(
      panelRows.length > 0 &&
        panelRows.every((o) => typeof o.openPanel === 'string' && o.openPanel.length > 0 && Boolean(o.badge)),
      `14-8b openPanel 行必须声明非空面板名并带徽标（实际 ${JSON.stringify(panelRows.map((o) => o.openPanel))}）`,
    )

    // ② action 字段：只读行必须 action:false（不能被当成可点）
    const releaseNone = buildMenuOptions(ctx, quickDeps, { command: 'release', sessionId: 'session-nobody0002', cwd })
    ok(
      releaseNone.options.length === 1 && releaseNone.options[0].action === false,
      '14-9 「没有可交出的岗位」是纯提示行 ⇒ action 必须 false（不能让人以为点得动）',
    )
    const retireMenu = buildMenuOptions(ctx, quickDeps, { command: 'retire', sessionId, cwd })
    ok(
      retireMenu.options[0].id === '' && retireMenu.options[0].action === true,
      '14-10 「退役当前会话」id 空但**有动作** ⇒ action 必须 true（这正是加这个字段的原因）',
    )
    const initMenu = buildMenuOptions(ctx, quickDeps, { command: 'initialize', sessionId, cwd })
    ok(
      initMenu.options.filter((o) => o.id === '').every((o) => o.action === true),
      '14-11 「补全骨架」是裸命令（id 空）但真有动作 ⇒ action 必须 true',
    )

    // ③ 空岗提示行：三种场景都必须 action:false（跳过它们，游标不该停在死行上）
    for (const command of ['newpost', 'unpost', 'deretire']) {
      const menu = buildMenuOptions(ctx, quickDeps, { command, sessionId, cwd })
      const hint = menu.options.find((o) => o.id === '')
      if (hint) ok(hint.action === false, `14-12 ${command} 的提示行必须是 action:false（实际 ${hint.action}）`)
    }

    // ④ `/post` 分支：不再 unknown-command。
    //
    // ★ 2026-11-11 用户拍板收窄本条 ★
    // 原断言＝「每一行都必须 action:false 且 id 空」，理由是"菜单给不出岗位名，给个能点的
    // id 只会点了必错"。这条在「开新岗位」合并后**过时了**：合并后的二级里有「接已有空岗」，
    // 它用的是账本里**真实存在的岗位 key**（如 demo-project:p3），点了会真成功，不是死入口。
    // 收窄后的判据仍然守住原意——**凡是"没有真实对象可指"的行，一律不许可点**：
    //   · id 为空 ⇒ 必须是 action:false（纯说明行）
    //   · id 非空 ⇒ 必须是账本里真实存在的岗位 key（否则仍是"点了必错"）
    const postMenu = buildMenuOptions(ctx, quickDeps, { command: 'post', sessionId, cwd })
    ok(postMenu.ok === true, '14-13 /post 现在必须有菜单分支（以前 unknown-command）')
    ok(postMenu.options.length > 0, '14-14 /post 至少给一条"怎么用"的说明行')
    const realKeys = new Set(activeKeys)
    const deadPostRows = postMenu.options.filter((o) => {
      const hasId = Boolean(o.id)
      if (!hasId) return o.action !== false          // 空 id 却可点 ⇒ 死入口
      return o.action !== true || !realKeys.has(o.id) // 有 id 但不可点、或 id 不是真实岗位 ⇒ 死入口
    })
    ok(
      deadPostRows.length === 0,
      `14-15 /post 的每一行要么是不可点的说明行，要么指向账本里真实存在的岗位（死入口：${deadPostRows.map((o) => o.id || o.label).join('/') || '无'}）`,
    )
    ok(
      postMenu.options.some((o) => String(o.label).includes('demo')),
      '14-16 /post 要把账本里已有的项目列出来（省得打字前先查一遍）',
    )
  } finally {
    fs.rmSync(quickStateDir, { recursive: true, force: true })
  }

  // 账本读不懂时不能把整个菜单炸掉：一级目录与 /post 都要能出来
  const brokenDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-menu-broken-'))
  fs.writeFileSync(path.join(brokenDir, 'posts.json'), '{not json', 'utf8')
  const brokenDeps = { config: { domainsFile, stateDir: brokenDir }, commandDefs: [] }
  try {
    const brokenRoot = buildMenuOptions(ctx, brokenDeps, { command: '', sessionId, cwd })
    ok(brokenRoot.ok === true && Array.isArray(brokenRoot.options), '14-17 账本坏了，一级目录也要能出来（菜单不该跟着崩）')
    const brokenPost = buildMenuOptions(ctx, brokenDeps, { command: 'post', sessionId, cwd })
    ok(brokenPost.ok === true, '14-18 账本坏了，/post 也要回 ok 的空态，而不是抛错')
    const brokenNewpost = buildMenuOptions(ctx, brokenDeps, { command: 'newpost', sessionId, cwd })
    ok(brokenNewpost.ok === true, '14-19 账本坏了，/newpost 也要回 ok 的空态')
  } finally {
    fs.rmSync(brokenDir, { recursive: true, force: true })
  }
}

console.log(`[menu] 用例 ${passed} 条全部通过`)