/**
 * picker-theme.test.mjs — 会话选择器与下拉主题（2026-11-28 返修项 1、2）
 *
 * 这两条都是**在 68/68 全绿时仍然存在**的缺陷，只有真浏览器交互才看得见：
 *   ① 原生 <select> 的弹层在刷新列表时必然收起 ⇒ 换成自绘 listbox；
 *   ② `html[data-theme="dark"]` 在真宿主里永不成立（宿主给 body 加 data-ds-dark-theme）
 *      ⇒ color-scheme 恒为 light，深色下列表还是白底。
 *
 * 本文件做的是**源码契约 + 行为逻辑**两层断言（真浏览器验证见交接文档里的截图与实测记录）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientPath = path.join(here, '..', 'lib', 'client.js')
const src = fs.readFileSync(clientPath, 'utf8')

const passed = []
const ok = (cond, msg) => { assert.ok(cond, msg); passed.push(msg) }
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); passed.push(msg) }

/* ---------- 1. 主题判据必须是宿主真实属性 ---------- */
{
  ok(!/html\[data-theme="dark"\] \.dbhm-form-input/.test(src),
    '主题：不再用 html[data-theme="dark"]（真宿主里 html 没有这个属性，永远匹配不到）')
  ok(/body\[data-ds-dark-theme\] \.dbhm-form-input\[data-field="agentPreset"\]/.test(src),
    '主题：深色判据用 body[data-ds-dark-theme]（与宿主其它主题样式一致）')
  ok(/\.dbhp-host\[data-dbhp-theme="dark"\] \.dbhm-form-input\[data-field="agentPreset"\]/.test(src),
    '主题：同时支持 .dbhp-host[data-dbhp-theme="dark"]')

  /* 新会话表单里所有同类下拉都必须覆盖，不能只修 Agent 预设 */
  for (const field of ['model', 'agentPreset', 'permissionPreset', 'workspaceId', 'targetSessionId', 'reasoningEffort']) {
    ok(src.includes(`body[data-ds-dark-theme] .dbhm-form-input[data-field="${field}"]`),
      `主题：${field} 也跟随宿主深色`)
  }
}

/* ---------- 2. 会话选择器不能再依赖原生 <select> ---------- */
{
  ok(/function buildSessionPicker\(/.test(src), '选择器：存在自绘 listbox 实现')
  ok(!/appendFormField\(wrap, 'targetSessionId', handoff \? '继任会话' : '认领会话', \{ select: true \}\)/.test(src),
    '选择器：认领/交接不再用原生 select（原生弹层刷新必收起，做不成"原地展开"）')
  ok(/role', 'listbox'|setAttribute\('role', 'listbox'\)/.test(src), '选择器：弹层有 role=listbox')
  ok(/aria-expanded/.test(src), '选择器：按钮带 aria-expanded')
  ok(/aria-selected/.test(src), '选择器：选项带 aria-selected')

  /* 值载体：沿用表单统一取值约定，提交逻辑不用改；视觉选中与提交态同源 */
  ok(/holder\.dataset\.act = 'form-field'/.test(src) && /holder\.dataset\.field = 'targetSessionId'/.test(src),
    '选择器：值写进 [data-act="form-field"][data-field="targetSessionId"]，提交逻辑不变')

  /* 关键：加载时**不能**关闭弹层，也不能 disable 按钮 */
  const i = src.indexOf('async function loadAllSessions()')
  const body = src.slice(i, i + 1800)
  ok(!/close\(/.test(body.split('} catch')[0]), '选择器：加载过程不关闭弹层')
  ok(!/btn\.disabled\s*=/.test(body), '选择器：加载过程不禁用按钮（禁用会让弹层收起）')

  /* 失败可重试：必须把哨兵项放回来，否则"可再点一次"是空话 */
  ok(/renderList\(keepGroups, \{ expanded: false, note:/.test(src),
    '选择器：失败后用 expanded:false 重渲染，把「列出 DSH 宿主所有会话」放回来供重试')
}

/* ---------- 3. 真跑选择器组件的行为（不用浏览器，用最小 DOM 桩） ---------- */
{
  /* 从 client.js 里抽出 buildSessionPicker 整个函数体（先跳参数列表再配平大括号） */
  const sliceFn = (source, prefix) => {
    const i = source.indexOf(prefix)
    if (i < 0) return ''
    const parenStart = source.indexOf('(', i)
    let pd = 0
    let afterParams = -1
    for (let k = parenStart; k < source.length; k += 1) {
      const ch = source[k]
      if (ch === '(') pd += 1
      else if (ch === ')') { pd -= 1; if (pd === 0) { afterParams = k; break } }
    }
    const braceStart = source.indexOf('{', afterParams)
    let depth = 0
    for (let k = braceStart; k < source.length; k += 1) {
      const ch = source[k]
      if (ch === '{') depth += 1
      else if (ch === '}') { depth -= 1; if (depth === 0) return source.slice(i, k + 1) }
    }
    return ''
  }
  const fnText = sliceFn(src, 'function buildSessionPicker(')
  ok(fnText.length > 2000, `选择器：能抽出完整实现（${fnText.length} 字节）`)

  /* 最小 DOM 桩：够跑状态机（打开/刷新/选中/失败重试）。
     ⚠ el() 与 document.createElement 必须产出**同一种节点**，否则组件的
       `root.isConnected` 判断会失效、renderList 提前 return（我第一版就栽在这）。 */
  const makeDom = () => {
    const mk = (tag) => {
      const node = {
        tag, children: [], parent: null, dataset: {}, attrs: {}, listeners: {}, hidden: false,
        className: '', textContent: '', value: '', type: '', id: '', scrollTop: 0,
        classList: {
          _s: new Set(),
          add(c) { this._s.add(c) }, remove(c) { this._s.delete(c) },
          contains(c) { return this._s.has(c) }, toggle(c, on) { if (on) this._s.add(c); else this._s.delete(c) },
        },
        append(...kids) { for (const k of kids) { k.parent = node; node.children.push(k) } },
        insertBefore(k, ref) { const i = node.children.indexOf(ref); k.parent = node; node.children.splice(i < 0 ? node.children.length : i, 0, k) },
        replaceChildren(...kids) { node.children = []; node.append(...kids) },
        remove() { if (node.parent) node.parent.children = node.parent.children.filter((x) => x !== node) },
        setAttribute(k, v) { node.attrs[k] = String(v) }, getAttribute(k) { return node.attrs[k] },
        removeAttribute(k) { delete node.attrs[k] }, hasAttribute(k) { return k in node.attrs },
        addEventListener(t, f) { (node.listeners[t] = node.listeners[t] || []).push(f) },
        removeEventListener() {},
        click() { (node.listeners.click || []).forEach((f) => f({ preventDefault() {}, target: node })) },
        focus() {}, getBoundingClientRect() { return { top: 0, bottom: 0 } },
        querySelector() { return null },
        get isConnected() { let p = node; while (p.parent) p = p.parent; return p === rootEl },
      }
      return node
    }
    const rootEl = mk('div')
    return { mk, rootEl }
  }

  const { mk, rootEl } = makeDom()
  const documentStub = {
    createElement: (tag) => mk(tag),
    addEventListener() {}, removeEventListener() {},
  }
  const ctx = {
    document: documentStub,
    /* 与 document.createElement 用同一个 mk，保证节点类型一致 */
    el(tag, className, text) {
      const n = mk(tag)
      if (className) n.className = className
      if (text !== undefined) n.textContent = String(text)
      return n
    },
    shortId: (id) => String(id || '').slice(0, 8),
    Math, String, Array, Promise, Error, Object,
  }
  vm.createContext(ctx)
  vm.runInContext(fnText + '\nthis.__build = buildSessionPicker;', ctx)

  const GROUP_ONE = [{ label: '当前工作区', sessions: [{ id: 'session-aaa', title: '会话甲' }] }]
  const GROUP_TWO = [{ label: '当前工作区', sessions: [{ id: 'session-aaa', title: '会话甲' }, { id: 'session-bbb', title: '会话乙' }] }]

  let submitBlocked = true
  let fail = false
  let loads = 0
  const picker = ctx.__build({
    label: '认领会话',
    loadAll: async () => { loads += 1; if (fail) throw new Error('模拟失败'); return { groups: GROUP_TWO } },
    onSubmitStateChange: (blocked) => { submitBlocked = blocked },
  })
  rootEl.append(picker.node)
  picker.refresh(GROUP_ONE, { expanded: false })

  eq(picker.value(), '', '真跑：初始未选中（不能拿第一项冒充）')
  eq(submitBlocked, true, '真跑：未选中时提交禁用')

  /* 打开弹层 */
  picker.open()
  const optsOf = (n) => {
    const out = []
    const walk = (x) => {
      if (!x || !x.children) return
      if (x.className && x.className.includes('dbhm-pick-opt')) out.push(x)
      x.children.forEach(walk)
    }
    walk(n)
    return out
  }
  eq(optsOf(picker.node).length, 2, '真跑：初始 1 条会话 + 1 条「列出全部」')

  /* 选会话 ⇒ 值写入、提交解禁 */
  const optA = optsOf(picker.node).find((o) => o.dataset.id === 'session-aaa')
  optA.click()
  eq(picker.value(), 'session-aaa', '真跑：选中后值写入')
  eq(submitBlocked, false, '真跑：选中后提交解禁（不允许"看着选中、提交仍禁用"）')

  /* 失败路径：弹层不关、哨兵项回来、可重试。
     ⚠ 点哨兵的 handler 内部是 `void loadAllSessions()`（不返回 Promise），
       所以这里必须给微任务一个机会跑完，不能点完立刻断言（我第一版就栽在这）。 */
  const tick = () => new Promise((r) => setTimeout(r, 0))
  picker.open()
  fail = true
  const sentinel = optsOf(picker.node).find((o) => o.dataset.id === '$all')
  ok(Boolean(sentinel), '真跑：展开前存在「列出全部」哨兵项')
  sentinel.listeners.click[0]({ preventDefault() {}, target: sentinel })
  await tick(); await tick()
  eq(loads, 1, '真跑：失败路径确实发起了加载')
  eq(picker.value(), 'session-aaa', '真跑：失败不影响已选值')
  const afterFail = optsOf(picker.node)
  ok(afterFail.some((o) => o.dataset.id === '$all'), '真跑：失败后哨兵项仍在（否则"可再点一次"是空话）')

  /* 重试成功 */
  fail = false
  const retry = afterFail.find((o) => o.dataset.id === '$all')
  retry.listeners.click[0]({ preventDefault() {}, target: retry })
  await tick(); await tick()
  eq(loads, 2, '真跑：重试确实又发了一次加载')
  eq(optsOf(picker.node).length, 2, '真跑：重试成功后列表补齐 2 条')
  eq(picker.value(), 'session-aaa', '真跑：重试后已选值保持')
}

/* ---------- 4. 弹窗内布局与焦点（2026-11-28 返修 2.1/2.2，项目主真实鼠标实测） ---------- */
{
  /* ① 浮层不能再固定向下开、盖住 .dbhm-foot。
     项目主实测：「列出全部」中心点命中 .dbhm-foot，要先滚父级 22px 才点得到。 */
  ok(/const placePop = \(\) => \{/.test(src), '布局：存在 placePop() 按父级可视区计算位置')
  ok(/spaceBelow|spaceAbove/.test(src), '布局：按按钮上下剩余空间决定方向')
  ok(/root\.dataset\.dir = dir/.test(src), '布局：方向写进 data-dir（up 时贴按钮上沿）')
  ok(/--dbhm-pick-max/.test(src), '布局：高度写进 --dbhm-pick-max，由 max-height 消费')
  /* 方向不再靠 CSS 的 [data-dir="up"] 改 bottom（那样会和内联 top 打架），
     改由 placePop() 显式算 top；data-dir 仍保留供样式/调试识别。 */
  ok(/root\.dataset\.dir = dir/.test(src) && /pop\.style\.top = /.test(src),
    '布局：方向由 JS 决定并写进内联 top')
  ok(!/max-height:236px;overflow:auto/.test(src),
    '布局：不再写死 236px（那是被底栏遮挡的直接原因）')
  /* 只压 max-height 不够：向上翻时内容仍会越过父级上沿被裁掉，
     必须把算好的 top 显式写进内联样式并夹进 [host.top, host.bottom]。 */
  ok(/pop\.style\.top = `\$\{Math\.round\(top\)\}px`/.test(src),
    '布局：显式设置浮层 top（向上翻时夹进父级可视区，不只靠 max-height）')
  ok(/limitTop|limitBottom/.test(src), '布局：同时约束父级上沿与下沿')

  /* ② 鼠标触发刷新后焦点要回到按钮，否则方向键/Enter 没人接 */
  const iLoad = src.indexOf('async function loadAllSessions()')
  const loadBody = src.slice(iLoad, iLoad + 2600)
  ok(/if \(root\.dataset\.open === 'true'\) btn\.focus\(\)/.test(loadBody),
    '焦点：刷新前后都把焦点放回按钮（仅在弹层仍开着时）')
  ok(loadBody.indexOf('btn.focus()') < loadBody.indexOf('const expanded = await loadAll()'),
    '焦点：刷新**前**就先放回按钮（因为 mousedown 已经让 activeElement 掉到 body）')

  /* ③ 真实鼠标点中浮层空白处（选项之间的缝 / 内边距）不能"点了没反应" */
  ok(/pop\.addEventListener\('click'/.test(src), '命中：浮层上有空白点击兜底')
  ok(/e\.target !== pop/.test(src), '命中：只处理"直接点在浮层容器上"的情况（不抢选项自己的 click）')

  /* ④ 既有行为不能被破坏 */
  ok(/if \(opt\.sentinel\) \{ void loadAllSessions\(\); return \}/.test(src), '行为：哨兵项仍然触发加载而不是被当成选中')
  ok(/close\(true\)/.test(src), '行为：选中后关闭并把焦点还给按钮')
  ok(/if \(e\.key === 'Tab'\) close\(false\)/.test(src), '行为：Tab 关闭弹层并把焦点交还外层（不吞按键）')
}

console.log(`[picker-theme] 用例 ${passed.length} 条全部通过`)
