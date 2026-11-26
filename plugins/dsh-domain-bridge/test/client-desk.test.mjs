// 2026-11-17（前端阶段）：**客户端半边**（`lib/client.js`）——在一个假 GUI 里真跑它。
//
// 守的是四条纪律：
//   ① 三个挂载点都在：输入栏 `conversation.input.left`、浮动面板 `shell.overlay`、
//      侧栏 `sidebar.panellist` + `main` 页；
//   ② 「执行」＝把命令送进**该会话**（`session.command(line)`），不是本页自己写账本；
//      送之前必须 `sessions.retain(目标会话)`，目标不存在就如实失败、不假装成功；
//   ③ 文件段的保存走 `session.prompt([{type:'text'}], 'queue')`（由会话重读摘要后再改）；
//   ④ 消息通道只认岗位台的帧 / 同源，别处的 message 一律不理（不裸信任 postMessage）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const code = fs.readFileSync(path.join(here, '..', 'lib', 'client.js'), 'utf8')

let passed = 0
const ok = (cond, message) => {
  assert.ok(cond, message)
  passed += 1
}

const OWNER = 'session-22222222-2222-2222-2222-222222222222'
const OTHER = 'session-55555555-5555-5555-5555-555555555555'

/* ── 假 GUI：ModuleLoader + React + slots + sessions + uiWorkspace ───── */
const registrations = []
const calls = []
const listeners = []
let loaderApp = null

const fakeReact = {
  createElement(type, props, ...children) {
    return { type, props: props || {}, children }
  },
  useRef(initial) { return { current: initial === undefined ? null : initial } },
  useState(initial) { return [typeof initial === 'function' ? initial() : initial, () => {}] },
  useEffect() { return undefined },
}

const slots = {
  inject(_name, factory) { return factory() },
  register(definition, component) {
    registrations.push({ definition, component })
    return () => {}
  },
}

const known = new Set([OWNER, OTHER])
const sessions = {
  retain(sessionId) {
    calls.push(['retain', sessionId])
    if (!known.has(sessionId)) throw new Error(`sessions.retain: unknown session ${sessionId}`)
    return {
      ready: Promise.resolve({
        session: {
          async command(line) {
            calls.push(['command', sessionId, line])
            return { ok: true, value: { matched: true } }
          },
          async prompt(parts, mode) {
            calls.push(['prompt', sessionId, parts, mode])
            return { ok: true, value: { accepted: true } }
          },
        },
      }),
      release() { calls.push(['release', sessionId]) },
    }
  },
}

const workspace = { openSession(sessionId) { calls.push(['open', sessionId]) } }

const services = { slots, sessions, uiWorkspace: workspace }

const windowStub = {
  addEventListener(type, handler) { if (type === 'message') listeners.push(handler) },
  __ModuleLoader__: {
    load(mod) { loaderApp = mod.factory((name) => (name === 'react' ? fakeReact : null)); loaderApp.id = mod.id },
  },
}

const sandbox = {
  window: windowStub,
  console: { log: () => {}, warn: () => {}, error: () => {} },
  location: { origin: 'http://127.0.0.1:9999' },
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  clearInterval: () => {},
  Promise,
  URLSearchParams,
  navigator: { clipboard: null },
  document: { hidden: false, body: null, addEventListener() {} },
  require: (name) => (name === 'react' ? fakeReact : null),
}
sandbox.globalThis = sandbox
vm.runInNewContext(code.replace('    function eventEntries(source)', '    globalThis.testMenuOptions = menuOptions\n    function eventEntries(source)'), sandbox, { filename: 'client.js' })

ok(loaderApp && typeof loaderApp.apply === 'function', 'client.js 应通过 ModuleLoader 交出 apply')
ok(loaderApp.id === 'dsh-post-owner', `模块 id 必须是安装包名（实际 ${loaderApp.id}）`)

/* ── 1. 挂载点：输入栏按钮 / 浮动面板 / 侧栏入口 / 整页 ───────────────── */
{
  const ctx = {
    get(name) { return services[name] || null },
    inject(_deps, callback) { callback(this) },
    effect(run) { const dispose = run(); return typeof dispose === 'function' ? dispose : () => {} },
  }
  loaderApp.apply(ctx)
  const names = registrations.map((row) => row.definition.name)
  ok(names.includes('conversation.input.left'), '输入栏左侧要有岗位按钮（它是"当前会话"的正门）')
  ok(names.includes('shell.overlay'), '要有浮动面板（点按钮才渲染）')
  /* 2026-11-24：侧栏只剩「体系总览」一个入口——岗位台已并入总览详情，
     但 `/desk` 那一页（key = post-owner-desk）必须继续注册，旧链接与总览保存都还靠它。 */
  ok(names.includes('main'), '侧栏入口要有对应的整页视图（key 一致）')
  const sideEntries = registrations.filter((row) => row.definition.name === 'sidebar.panellist')
  ok(sideEntries.length === 1 && sideEntries[0].definition.id === 'post-owner-overview',
    '侧栏只剩「体系总览」，不再单列「岗位」')
  ok(!sideEntries.some((row) => row.definition.id === 'post-owner-desk'), '侧栏不再有岗位台图标')
  const deskPage = registrations.find((row) => row.definition.name === 'main' && row.definition.key === 'post-owner-desk')
  ok(Boolean(deskPage), '岗位台整页仍注册（/desk 兼容与受控保存后端继续复用）')

  const quick = registrations.find((row) => row.definition.name === 'conversation.input.left')
  ok(quick.definition.id === 'post-owner-desk-quick', '输入栏按钮的 id 固定（便于真机核对）')
  const overview = registrations.find((row) => row.definition.id === 'post-owner-overview')
  ok(overview && overview.definition.label() === '体系总览', '侧栏须挂载体系总览')
  ok(registrations.some((row) => row.definition.name === 'main' && row.definition.key === overview.definition.id), '体系总览须有独立整页')
}

/* ── 2. 按钮渲染 = 记住当前会话；点一下 = 打开面板 ────────────────────── */
{
  const quick = registrations.find((row) => row.definition.name === 'conversation.input.left')
  const element = quick.component({ sessionId: OWNER })
  ok(element && element.type === 'button', '按钮应渲染成 button')
  ok(element.props.title.includes('体系快捷菜单'), '输入栏按钮应说明当前会话快捷菜单')
  element.props.onClick({ preventDefault() {}, stopPropagation() {} })
}

/* ── 3. 消息通道：ping 回当前会话；exec-command 送进目标会话；exec-prompt 走 prompt ── */
async function deliver(data, options = {}) {
  const replied = []
  const event = {
    data,
    origin: options.origin || 'http://127.0.0.1:9999',
    source: options.source === undefined ? { postMessage: (payload) => replied.push(payload) } : options.source,
  }
  for (const handler of listeners) await handler(event)
  // ack 是异步回来的：等一小会儿（runCommand 里 await 了 retain/command）
  for (let i = 0; i < 20 && !replied.length; i += 1) await new Promise((resolve) => setTimeout(resolve, 5))
  return replied
}

{
  const pong = await deliver({ source: 'dsh-post-desk', type: 'ping' })
  ok(pong.length === 1 && pong[0].type === 'session' && pong[0].sessionId === OWNER,
    `ping 要回当前会话（实际 ${JSON.stringify(pong[0] || null)}）`)

  const ack = await deliver({
    source: 'dsh-post-desk',
    type: 'exec-command',
    reqId: 'r1',
    sessionId: OWNER,
    line: '/handoff demo:p1 --to session-55555555-5555-5555-5555-555555555555',
  })
  ok(ack.length === 1 && ack[0].type === 'ack' && ack[0].reqId === 'r1' && ack[0].ok === true, '命令要回 ack')
  const sent = calls.filter((row) => row[0] === 'command').pop()
  ok(sent && sent[1] === OWNER, '命令必须在**目标会话**里执行（不是本页、不是当前窗口）')
  ok(sent && sent[2].startsWith('/handoff demo:p1 --to '), `送出去的必须是那条命令（实际 ${sent && sent[2]}）`)
  ok(calls.some((row) => row[0] === 'retain' && row[1] === OWNER), '执行前要 retain 那条会话')
  ok(calls.some((row) => row[0] === 'release' && row[1] === OWNER), '执行完要 release（不长期占着）')

  const promptAck = await deliver({
    source: 'dsh-post-desk',
    type: 'exec-prompt',
    reqId: 'r2',
    sessionId: OWNER,
    text: '请只修改「短期任务」这一节……',
  })
  ok(promptAck.length === 1 && promptAck[0].ok === true, 'prompt 也要回 ack')
  const promptCall = calls.filter((row) => row[0] === 'prompt').pop()
  ok(promptCall && promptCall[1] === OWNER, 'prompt 要在目标会话里发')
  ok(Array.isArray(promptCall[2]) && promptCall[2][0].type === 'text', 'prompt 正文按宿主的结构给')
  ok(promptCall[3] === 'queue', 'prompt 用 queue（不打断正在跑的那一轮）')

  const openAck = await deliver({
    source: 'dsh-post-desk',
    type: 'open-session',
    reqId: 'r3',
    sessionId: OTHER,
  })
  ok(openAck.length === 1 && openAck[0].ok === true, '切会话的请求要回 ack')
  ok(calls.some((row) => row[0] === 'open' && row[1] === OTHER), '切会话要走 uiWorkspace.openSession')
}

/* ── 4. 失败路径：目标会话不存在 ⇒ 如实失败，不假装成功 ───────────────── */
{
  const ack = await deliver({
    source: 'dsh-post-desk',
    type: 'exec-command',
    reqId: 'r4',
    sessionId: 'session-deadbeef-0000-0000-0000-000000000000',
    line: '/exit demo:p1',
  })
  ok(ack.length === 1 && ack[0].ok === false, '目标会话打不开时 ack 必须是失败')
  ok(/unknown session|没能打开会话/.test(ack[0].text), `失败理由要能看懂（实际 ${ack[0].text}）`)
}

/* ── 5. 消息通道的闸：别的来源不许驱动本插件 ─────────────────────────── */
{
  const foreign = await deliver(
    { source: 'dsh-post-desk', type: 'exec-command', reqId: 'r5', sessionId: OWNER, line: '/exit' },
    { origin: 'https://evil.example.com' },
  )
  ok(foreign.length === 0, '非本源的 message 不许有回执、更不许执行')
  const otherSource = await deliver({ source: 'some-other-plugin', type: 'exec-command', reqId: 'r6', sessionId: OWNER, line: '/exit' })
  ok(otherSource.length === 0, '别的插件的 message 一律不理')
}

/* ── 6. 旧工作台（hub）的入口：拒绝 + 指路，绝不代跑写命令 ────────────── */
{
  const before = calls.filter((row) => row[0] === 'command').length
  const replied = await deliver({
    source: 'dsh-domain-bridge-hub',
    type: 'invoke-command',
    cmd: '/release',
    key: 'demo:p1',
    sessionId: OWNER,
    reqId: 'h1',
    input: '',
    actor: 'human',
  })
  ok(replied.length === 1, '旧工作台按钮必须收到一条回执（不能"点了没反应"）')
  ok(replied[0].source === 'dsh-domain-bridge-client' && replied[0].type === 'invoke-result', '回执按旧协议形状给')
  ok(replied[0].ok === false, '旧入口一律拒绝，不假装成功')
  ok(/岗位台/.test(replied[0].text) && /exit/.test(replied[0].text), `拒绝要把人指到新入口（实际 ${replied[0].text}）`)
  ok(calls.filter((row) => row[0] === 'command').length === before, '拒绝路径不许真的执行任何命令（零副作用）')
}

/* ── 7. 开岗表单（2026-11-23）：同一个入口能填三处内容，项目目标只读 ─────────
   这一节是**静态结构钉子**：菜单 DOM 在假 GUI 里不会真建出来（`useEffect` 是空实现），
   所以这里只钉"代码里确实是这样写的"，真机呈现与点击另在隔离实例里验。
   写清边界，避免把结构断言读成"已真机验收"。 */
{
  ok(/row\.form && typeof row\.form === 'object'/.test(code), '菜单要识别表单行（row.form）')
  ok(/function buildFormRow/.test(code), '表单要有自己的渲染函数')
  for (const [field, label] of [['note', '岗位职责'], ['longTerm', '本岗长期目标'], ['shortTasks', '短期任务']]) {
    ok(new RegExp(`addField\\('${field}', '${label}'`).test(code), `表单要收集「${label}」（字段 ${field}）`)
  }
  ok(!/ownerAction:\s*\{\s*action:\s*'post'[^}]*projectGoal/.test(code), '开普通岗不携带项目共同目标')
  ok(/action: 'create-project'[^}]*projectGoal[^}]*brief/.test(code), '新建项目随表单提交项目共同目标和接任要求')
  ok(/dbhm-form-goal/.test(code) && /只读/.test(code), '项目共同目标在表单里是只读展示')
  ok(/action: 'post', postKey, \.\.\.fields/.test(code), '提交时把三个字段一起交给同一个 ownerAction')
  ok(/runOption\(pending\)/.test(code), '表单提交走与其它动作同一条执行路径')
  ok(/HUB_URL\}\/manage\?project=/.test(code), '项目现状从 /hub/manage 的 GET 分支读（不新开公开路由）')
}

{
  const requests = []
  const vacant = { postId: 'demo:p2', key: 'demo:worker', state: 'vacant', layer: 'domain', revision: 3 }
  const staffed = { ...vacant, postId: 'demo:p3', state: 'staffed', sessionId: OWNER }
  sandbox.fetch = async (url) => {
    const request = new URL(url, 'http://127.0.0.1:9999')
    requests.push(request)
    const view = request.searchParams.get('view')
    if (request.pathname.endsWith('/state')) return { ok: true, json: async () => ({ ok: true, posts: [vacant, staffed] }) }
    if (view === 'sessions') {
      return { ok: true, json: async () => ({ ok: true, workspaceLabel: 'demo', groups: [{ label: 'demo', sessions: [{ id: OTHER, title: '执行会话' }] }] }) }
    }
    if (view === 'session-create') {
      return { ok: true, json: async () => ({ ok: true, workspaceLabel: 'demo', firstPrompt: '先核对新任权限。' }) }
    }
    return { ok: true, json: async () => ({ ok: true, goal: '共享目标', hasGoal: true }) }
  }

  const overview = { command: 'claim', sessionId: OWNER, path: [], target: { postId: vacant.postId, revision: vacant.revision, overview: true } }
  const actions = await sandbox.testMenuOptions(overview)
  ok(actions.some((row) => row.id === 'existing') && actions.some((row) => row.id === 'new'), '空岗总览提供已有和新建会话两种方式')
  ok(!actions.some((row) => row.label.includes('当前会话')), '即使宿主仍选中会话，总览也不出现本人认领')
  const quick = await sandbox.testMenuOptions({ ...overview, target: null })
  ok(quick.some((row) => row.line === '/claim demo:p2 --expected-revision 3' && !row.ownerAction), '快捷菜单保留本人按会话身份认领')

  const picker = await sandbox.testMenuOptions({ ...overview, path: ['existing'] })
  const pickerQuery = requests.at(-1).searchParams
  ok(picker[0].form.type === 'session-select' && picker[0].form.choices.groups[0].sessions[0].id === OTHER, '已有会话来源是宿主清单')
  ok(pickerQuery.get('postId') === vacant.postId && pickerQuery.get('revision') === '3' && !pickerQuery.has('sessionId'), '总览按岗位和版本读取会话，无关的已选中会话不参与')
  const handoff = await sandbox.testMenuOptions({ ...overview, command: 'handoff', path: ['new'], target: { ...overview.target, postId: staffed.postId } })
  ok(handoff[0].form.type === 'session-create' && handoff[0].form.choices.firstPrompt === '先核对新任权限。', '新建继任会话可预览宿主给出的提示词')
  const stale = await sandbox.testMenuOptions({ ...overview, path: ['new'], target: { ...overview.target, revision: 2 } })
  ok(stale[0].action === false && requests.at(-1).pathname.endsWith('/state'), '旧岗位版本停在提示，不能进入新建会话页')

  const post = await sandbox.testMenuOptions({ command: 'post', path: [], target: { project: 'demo', overview: true } })
  ok(post[0].form.project === 'demo' && !post[0].form.postKey && post[0].form.goal === '共享目标', '总览加号直接打开带项目目标的开岗表单')
  const postFromQuick = await sandbox.testMenuOptions({ command: 'post', path: ['demo:worker'] })
  ok(postFromQuick[0].form.postKey === 'demo:worker', '快捷菜单指定岗位后进入同一个内容表单')
}

console.log(`client-desk.test: 用例 ${passed} · 通过 ${passed}`)
