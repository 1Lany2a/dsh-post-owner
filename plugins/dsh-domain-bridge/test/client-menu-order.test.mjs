/**
 * 快捷菜单「点行错位」回归（2026-11-05 真机 bug）。
 *
 * ── 这个 bug 是什么 ──────────────────────────────────────────────
 * 点二级/一级菜单的某一行，执行的是**另一行**的命令。
 * 真机复现：一级目录点第 7 行「开一个新岗位」(post)，实际跑了 `/newpost`。
 *
 * ── 根因 ────────────────────────────────────────────────────────
 * 两条链路用的顺序不是同一个：
 *   · `filtered()`   —— 返回接口给的原始数组顺序（当时没排序）；
 *   · `renderList()` —— 用 `groupsOf()` 按 group 重排后画到屏幕上，
 *                       并给每个按钮写了一个**自增渲染游标**当 `data-index`；
 *   · `pick()`       —— 拿 `data-index` 去 `filtered()[index]` 取选项。
 * 只要 group 把行重排了（本例：目录里 `deretire` 排在 `post` 之前但同属"换届"组，
 * 聚到一起后位置全变），data-index 指向的就不是屏幕上那一行。
 *
 * ── 为什么以前的测试没抓到 ──────────────────────────────────────
 * `menu.test.mjs` 测的是**后端** buildMenuOptions 的返回值；
 * `client-auto-open.test.mjs` 测的是自动切前台。**没有任何测试覆盖"行号 ↔ 选项"的对应**。
 *
 * ── 本测试怎么做 ────────────────────────────────────────────────
 * 不复制逻辑、不 mock 掉被测代码：从 `lib/client.js` 源码里**把 `filtered()` 和
 * `groupsOf()` 两个真实函数原文切出来**，在 vm 沙箱里带真实行数据跑一遍，
 * 断言「渲染顺序里第 i 行的对象」== 「filtered() 里第 i 个对象」。
 * 这正是被破坏的那个不变量；改 `filtered()` 排序规则时它会替我们看住。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientFile = path.join(here, '..', 'lib', 'client.js')
const source = fs.readFileSync(clientFile, 'utf8')

let passed = 0
const ok = (cond, message) => {
  assert.ok(cond, message)
  passed++
}

/** 从源码里按大括号配对切出一个具名函数（含注释体）。找不到就抛——名字改了要立刻知道。 */
function sliceFunction(text, signature) {
  const start = text.indexOf(signature)
  if (start < 0) throw new Error(`client.js 里找不到 ${signature}（函数被改名/挪走了？）`)
  const open = text.indexOf('{', start)
  if (open < 0) throw new Error(`${signature} 后面没有函数体`)
  let depth = 0
  for (let i = open; i < text.length; i += 1) {
    const ch = text[i]
    if (ch === '{') depth += 1
    else if (ch === '}') {
      depth -= 1
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  throw new Error(`${signature} 的大括号没有闭合`)
}

const filteredSrc = sliceFunction(source, 'function filtered()')
const groupsOfSrc = sliceFunction(source, 'function groupsOf(rows)')

/**
 * 用真实源码起一个沙箱。`state` 是这两个函数唯一的外部依赖（client.js 里的闭包变量），
 * 所以只要给它同形状的 state 就够了，不需要 DOM / fetch。
 */
function makeSandbox(options, filter) {
  const sandbox = { state: { options, filter }, Map, Array, String, Object, Math, JSON }
  vm.createContext(sandbox)
  vm.runInContext(
    `${filteredSrc}\n${groupsOfSrc}\nthis.__filtered = filtered;\nthis.__groupsOf = groupsOf;`,
    sandbox,
  )
  return sandbox
}

/** 按 renderList 的画法把分组拉平——这就是屏幕上的顺序。 */
const renderOrder = (sandbox) => {
  const groups = sandbox.__groupsOf(sandbox.__filtered())
  const flat = []
  for (const group of groups) for (const row of group.rows) flat.push(row)
  return flat
}

/** 与真实一级目录**同一形状**的返回（组名/顺序照 2026-11-05 真机抓包，不是编的）。
 *  要点：`deretire` 在数组里排最后，但它的 group 是「换届」，与第 2 行同组
 *  ⇒ 分组渲染一定会把它提到 `post` 前面。这就是让游标错位的那一步。 */
const ROOT_OPTIONS = [
  { id: 'register', label: '身份与岗位', group: { name: 'ident', label: '身份' }, action: true, enter: true },
  { id: 'handoff', label: '让岗位换人', group: { name: 'people', label: '换届' }, action: true, enter: true },
  { id: 'release', label: '交出一个岗位', group: { name: 'leave', label: '离职' }, action: true, enter: true },
  { id: 'retire', label: '结束本会话任职', group: { name: 'leave', label: '离职' }, action: true, enter: true },
  { id: 'initialize', label: '检查 / 补全骨架', group: { name: 'setup', label: '骨架' }, action: true, enter: true },
  { id: 'post', label: '开一个新岗位', group: { name: 'vacant', label: '空岗' }, action: true, enter: true },
  { id: 'newpost', label: '新建会话并接岗', group: { name: 'vacant', label: '空岗' }, action: true, enter: true },
  { id: 'unpost', label: '终结一个空岗', group: { name: 'vacant', label: '空岗' }, action: true, enter: true },
  { id: 'deretire', label: '让某个会话退役', group: { name: 'people', label: '换届' }, action: true, enter: true },
]

// ───────────────────── 1. 核心不变量：屏幕第 i 行 === filtered() 第 i 个
{
  const sandbox = makeSandbox(ROOT_OPTIONS, '')
  const rows = sandbox.__filtered()
  const onScreen = renderOrder(sandbox)

  ok(
    onScreen.length === ROOT_OPTIONS.length,
    `一次渲染必须画出全部行（期望 ${ROOT_OPTIONS.length}，实际 ${onScreen.length}）`,
  )
  for (let i = 0; i < onScreen.length; i += 1) {
    ok(
      onScreen[i] === rows[i],
      `第 ${i} 行：屏幕上是「${onScreen[i].label}」但 filtered()[${i}] 是「${rows[i].label}」`
        + '（点这一行会执行错误的命令）',
    )
  }

  // 同一 group 的行必须连续（视觉上不该被别的组隔开）
  const seen = []
  for (const row of onScreen) {
    const name = row.group.name
    if (seen[seen.length - 1] !== name) {
      ok(!seen.includes(name), `分组「${name}」的行被拆开了（屏幕上应聚在一起）`)
      seen.push(name)
    }
  }
}

// ───────────────────── 2. 直接钉住真机那个坐标：点第 7 行必须拿到 post
{
  const sandbox = makeSandbox(ROOT_OPTIONS, '')
  const at = renderOrder(sandbox).findIndex((row) => row.label === '开一个新岗位')
  ok(at >= 0, '一级目录里必须能找到「开一个新岗位」')
  const picked = sandbox.__filtered()[at]
  ok(
    picked && picked.id === 'post',
    `真机 bug 复现点：点「开一个新岗位」那一行，实际会跑 /${picked ? picked.id : '(空)'}（必须是 post）`,
  )
}

// ───────────────────── 3. 过滤之后也不许错位
{
  const sandbox = makeSandbox(ROOT_OPTIONS, '岗')
  const rows = sandbox.__filtered()
  const onScreen = renderOrder(sandbox)
  ok(rows.length > 0 && rows.length < ROOT_OPTIONS.length, `筛选「岗」应当只剩一部分行（实际 ${rows.length}）`)
  for (let i = 0; i < onScreen.length; i += 1) {
    ok(onScreen[i] === rows[i], `筛选后第 ${i} 行错位：「${onScreen[i].label}」vs「${rows[i].label}」`)
  }
}

// ───────────────────── 4. 分组顺序不能被改成字典序（菜单会自己重排）
{
  const sandbox = makeSandbox(ROOT_OPTIONS, '')
  const names = []
  for (const group of sandbox.__groupsOf(sandbox.__filtered())) {
    if (!names.includes(group.name)) names.push(group.name)
  }
  ok(
    names[0] === 'ident' && names[1] === 'people' && names[2] === 'leave',
    `分组顺序必须按**首次出现**（实际 ${names.join(' / ')}）——按字母序会变成 dismiss/help/ident…，菜单自己重排`,
  )
}

// ───────────────────── 5. 源码层面：渲染不许再用自增游标当行号
{
  ok(
    source.includes('const at = rows.indexOf(row)'),
    '渲染时行号必须取 filtered() 的真实下标（`const at = rows.indexOf(row)`）',
  )
  ok(
    !/let cursor = 0/.test(source),
    '渲染里不许再出现自增游标 `let cursor = 0`——它和 filtered() 的顺序不是一回事，就是这次错位的根因',
  )
}

console.log(`[client-menu-order] 用例 ${passed} 条全部通过`)
