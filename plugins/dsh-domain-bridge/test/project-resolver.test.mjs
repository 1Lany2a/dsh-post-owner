/**
 * project-resolver.js（「cwd ⇒ 项目」的唯一解析入口）自测套件 —— 迁移阶梯**阶段 2** 的判据。
 *
 * 权力：只验证 `lib/core/project-resolver.js` 的对外契约（绑定优先 / cwd 兜底 / 有歧义不许换尺子 /
 *       对账字段的三种取值）。不测、也不改任何其他模块。
 * 依赖：`node:assert/strict`、`node:fs`（只读本模块源码做"零宿主"自检）、`../lib/core/project-resolver.js`。
 * 可改状态：无。全部纯函数 + 内存账本，不需要临时目录，不碰盘、不建目录。
 *
 * 为什么这些是硬需求（阶段 2 一次上线会直接影响权限判定）：
 *   ① `bindings` 一旦生效，"这个会话属于哪个项目"从"猜目录名"变成"读声明"。
 *      声明错了的后果不是显示错，是**权限判到别的项目上**。
 *   ② 所以三条保险必须机械可验：绑定优先、cwd 兜底（没有声明 ≠ 声明错了）、
 *      有声明但读不懂时**拒绝解析**（绝不悄悄换尺子）。
 *   ③ 对账字段（`agree`）三值语义要钉死：`true`/`false` 是真比对，`null` 是"没声明、谈不上"。
 *      把 `null` 混成 `false` 会让"还没开始用绑定"看起来像"绑定全错了"。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  CWD_FALLBACK_REASONS,
  PROJECT_SOURCES,
  describeResolution,
  projectNameOf,
  resolveProject,
} from '../lib/core/project-resolver.js'

let passed = 0
let failed = 0
const failures = []

function ok(cond, message) {
  assert.ok(cond, message)
}
function eq(actual, expected, message) {
  assert.deepEqual(actual, expected, message)
}
async function kase(id, title, fn) {
  try {
    await fn()
    passed += 1
    console.log(`  ✓ ${id} ${title}`)
  } catch (error) {
    failed += 1
    failures.push(`${id} ${title} :: ${error && error.message ? error.message : String(error)}`)
    console.log(`  ✗ ${id} ${title} :: ${error && error.message ? error.message : String(error)}`)
  }
}

// ── 夹具 ────────────────────────────────────────────────────────────────────
const PRJ_MISAS = {
  projectId: 'prj-1',
  name: 'misas',
  createdAt: '2026-11-01T00:00:00.000Z',
  createdBy: 'session-a',
  aliases: [],
}
const PRJ_ASR = {
  projectId: 'prj-2',
  name: 'asr',
  createdAt: '2026-11-01T00:00:00.000Z',
  createdBy: 'session-a',
  aliases: [],
}
const binding = (id, projectId, path) => ({
  bindingId: id,
  projectId,
  path,
  pathKind: 'win32',
  createdAt: '2026-11-01T00:00:00.000Z',
  createdBy: 'session-a',
  removedAt: null,
  removedBy: null,
  reason: null,
  viaSymlink: false,
})

/** 一本最小账本（只有身份段，没有岗位——本套件不测岗位）。 */
function bookOf(projects, bindings) {
  return {
    schemaVersion: 2,
    systemId: 'sys-1',
    projects: projects || {},
    bindings: bindings || {},
    posts: {},
  }
}

const BOOK_BOUND = bookOf(
  { 'prj-1': PRJ_MISAS, 'prj-2': PRJ_ASR },
  {
    'bnd-1': binding('bnd-1', 'prj-1', 'd:/xiangmu/misas'),
    'bnd-2': binding('bnd-2', 'prj-2', 'd:/xiangmu/misas/asr'),
  },
)

console.log('[project-resolver] 阶段 2：绑定优先 / cwd 兜底 / 有歧义不许换尺子')

// ══════════════════════════════════════════ A. 常量与形状
await kase(1, 'PROJECT_SOURCES 恰好三值；CWD_FALLBACK_REASONS 只含"还没有声明"那几种', () => {
  eq([...PROJECT_SOURCES], ['binding', 'cwd', 'unresolved'], 'A1 来源只有三值（机器面只认这三个字面量）')
  // ⚠️ 这三个是"没有声明"（可以兜底）；`binding-conflict` / `unknown-project` / `invalid-path` /
  //    `book-unreadable` **绝不能**出现在这里 —— 它们是"有声明但读不懂"，兜底就等于换尺子。
  eq(
    [...CWD_FALLBACK_REASONS].sort(),
    ['no-bindings', 'no-book', 'unbound-path'].sort(),
    'A2 兜底白名单只有三种"没有声明"',
  )
  ok(!CWD_FALLBACK_REASONS.includes('binding-conflict'), 'A3 冲突不许兜底')
  ok(!CWD_FALLBACK_REASONS.includes('unknown-project'), 'A4 指向坏项目不许兜底')
  ok(!CWD_FALLBACK_REASONS.includes('book-unreadable'), 'A5 账本读不懂不许兜底')
})

// ══════════════════════════════════════════ B. 绑定优先
await kase(2, '绑定命中 ⇒ source:binding，且最长祖先胜出（子项目不被子目录吞掉）', () => {
  const top = resolveProject(BOOK_BOUND, 'D:\\xiangmu\\misas')
  eq(top.ok, true, 'B1 命中')
  eq(top.project, 'misas', 'B2 项目名来自绑定')
  eq(top.projectId, 'prj-1', 'B3 projectId 一并给出（GUI 与审计都用它）')
  eq(top.source, 'binding', 'B4 来源标 binding')

  const sub = resolveProject(BOOK_BOUND, 'D:\\xiangmu\\misas\\asr')
  eq(sub.project, 'asr', 'B5 子目录命中更长的祖先（asr），不是父项目 misas')

  const deep = resolveProject(BOOK_BOUND, 'D:\\xiangmu\\misas\\asr\\sub\\dir')
  eq(deep.project, 'asr', 'B6 再深的子目录仍归 asr（按段级祖先）')
})

await kase(3, '绑定的**路径写法差异**不影响命中（盘符大小写 / 反斜杠 / 末尾分隔符）', () => {
  for (const cwd of ['d:/xiangmu/misas', 'D:/xiangmu/misas/', 'd:\\xiangmu\\misas', 'D:\\XIANGMU\\MISAS\\']) {
    const r = resolveProject(BOOK_BOUND, cwd)
    eq(r.source, 'binding', `B7 「${cwd}」应命中绑定`)
    eq(r.project, 'misas', `B8 「${cwd}」应归 misas`)
  }
})

// ══════════════════════════════════════════ C. cwd 兜底（今天的主路径）
await kase(4, '没有绑定覆盖 ⇒ 退回 cwd 目录名（source:cwd）——这是今天真实账本走的唯一一条路', () => {
  const noBindings = bookOf({ 'prj-1': PRJ_MISAS }, {})
  const r = resolveProject(noBindings, 'D:\\xiangmu\\tixiweihu')
  eq(r.ok, true, 'C1 兜底仍算"解析成功"')
  eq(r.project, 'tixiweihu', 'C2 目录名小写（与 projectOfCwd 同一口径）')
  eq(r.source, 'cwd', 'C3 来源标 cwd')
  eq(r.projectId, null, 'C4 兜底时没有 projectId（目录名不是项目身份）')
  eq(r.reason, 'cwd-fallback', 'C5 理由可辨')
})

await kase(5, '账本不存在（null）⇒ 仍然兜底，理由 no-book；不是"拒绝"', () => {
  const r = resolveProject(null, 'D:\\xiangmu\\misas')
  eq(r.ok, true, 'C6 全新体系 / 纯 CLI 目录不该被卡住')
  eq(r.project, 'misas', 'C7 照常推目录名')
  eq(r.source, 'cwd', 'C8 来源 cwd')
  eq(r.reason, 'cwd-fallback', 'C9 理由走兜底，不是 unresolved')
})

await kase(6, 'cwd 为空 / 非法 ⇒ unresolved，且绝不凭空造项目名', () => {
  for (const cwd of [null, undefined, '', '   ', 123, {}]) {
    const r = resolveProject(BOOK_BOUND, cwd)
    eq(r.ok, false, `C10 cwd=${JSON.stringify(cwd)} 应解析失败`)
    eq(r.project, null, `C11 cwd=${JSON.stringify(cwd)} 不得造出项目名`)
    eq(r.source, 'unresolved', 'C12 来源标 unresolved')
  }
})

// ══════════════════════════════════════════ D. 有歧义时不许换尺子（阶段 2 最危险的一段）
await kase(7, '绑定**冲突** ⇒ 拒绝解析（source:unresolved），不退回目录名', () => {
  const conflicting = bookOf(
    { 'prj-1': PRJ_MISAS, 'prj-2': PRJ_ASR },
    {
      'bnd-1': binding('bnd-1', 'prj-1', 'd:/xiangmu/misas'),
      'bnd-2': binding('bnd-2', 'prj-2', 'd:/xiangmu/misas'),
    },
  )
  const r = resolveProject(conflicting, 'D:\\xiangmu\\misas')
  eq(r.ok, false, 'D1 冲突必须拒绝，而不是挑一个')
  eq(r.project, null, 'D2 不得给出项目')
  eq(r.source, 'unresolved', 'D3 来源 unresolved')
  eq(r.reason, 'binding-conflict', 'D4 理由原样透出（调用方要能报给人看）')
})

await kase(8, '绑定指向**不存在的项目** ⇒ 拒绝解析，不退回目录名', () => {
  const orphan = bookOf(
    { 'prj-1': PRJ_MISAS },
    { 'bnd-9': binding('bnd-9', 'prj-missing', 'd:/xiangmu/misas') },
  )
  const r = resolveProject(orphan, 'D:\\xiangmu\\misas')
  eq(r.ok, false, 'D5 指向坏项目要拒绝')
  eq(r.project, null, 'D6 不得给出项目')
  eq(r.reason, 'unknown-project', 'D7 理由 unknown-project')
})

await kase(9, '账本**存在却读不懂**（bookError 有值）⇒ 拒绝解析，不拿 cwd 蒙过去', () => {
  const r = resolveProject(null, 'D:\\xiangmu\\misas', { bookError: 'LEDGER_CORRUPTED' })
  eq(r.ok, false, 'D8 损坏的账本不该让任何人悄悄换一把尺子')
  eq(r.source, 'unresolved', 'D9 来源 unresolved')
  eq(r.reason, 'book-unreadable', 'D10 理由可辨（与"没有账本"区分开）')
  eq(r.bookError, 'LEDGER_CORRUPTED', 'D11 bookError 原样透出给 GUI / 回执')
})

await kase(10, '已解绑（removedAt 非空）的条目不算绑定 ⇒ 退回 cwd；不会"复活"', () => {
  const removed = binding('bnd-1', 'prj-1', 'd:/xiangmu/misas')
  removed.removedAt = '2026-11-02T00:00:00.000Z'
  removed.removedBy = 'session-b'
  removed.reason = '换项目'
  const book = bookOf({ 'prj-1': PRJ_MISAS }, { 'bnd-1': removed })
  const r = resolveProject(book, 'D:\\xiangmu\\misas')
  eq(r.source, 'cwd', 'D12 解绑后走兜底')
  eq(r.project, 'misas', 'D13 兜底恰好同名（巧合，不是复活）')
  eq(r.projectId, null, 'D14 关键：projectId 必须为 null —— 证明没认那条已解绑的绑定')
})

// ══════════════════════════════════════════ E. 对账字段的三种取值（阶段 3 的开关依据）
await kase(11, 'agree 三值语义：true 一致 / false 真差异 / null 没声明谈不上', () => {
  // 一致：绑定说 misas，目录名也是 misas
  const agree = resolveProject(BOOK_BOUND, 'D:\\xiangmu\\misas')
  eq(agree.reconcile.agree, true, 'E1 两路一致 ⇒ true')

  // 真差异：绑定把它绑到 asr，但目录名是 misas ⇒ 以绑定为准，同时记 false
  const differ = bookOf({ 'prj-2': PRJ_ASR }, { 'bnd-x': binding('bnd-x', 'prj-2', 'd:/xiangmu/misas') })
  const diff = resolveProject(differ, 'D:\\xiangmu\\misas')
  eq(diff.source, 'binding', 'E2 有差异时**仍然以绑定为准**（这是阶段 2 的定义）')
  eq(diff.project, 'asr', 'E3 项目取自绑定')
  eq(diff.reconcile.agree, false, 'E4 差异记为 false')
  eq(diff.reconcile.bindingProject, 'asr', 'E5 绑定侧结论入账')
  eq(diff.reconcile.cwdProject, 'misas', 'E6 cwd 侧结论入账')
  ok(String(diff.reconcile.detail).includes('不一致'), 'E7 差异要在 detail 里说人话')

  // 没声明：没有绑定 ⇒ null（不是 false —— 否则"还没开始用绑定"看起来像"绑定全错"）
  const noDecl = resolveProject(bookOf({ 'prj-1': PRJ_MISAS }, {}), 'D:\\xiangmu\\misas')
  eq(noDecl.reconcile.agree, null, 'E8 没声明 ⇒ null，不是 false')
})

await kase(12, '「绑定有、cwd 推不出」也算真差异（false）—— 这正是子目录/空 cwd 的现实场景', () => {
  const r = resolveProject(BOOK_BOUND, '')
  // cwd 为空时绑定也命中不了 ⇒ 先确认这条路径是 unresolved；再用一个 cwd 推不出项目的场景
  eq(r.ok, false, 'E9 空 cwd 直接 unresolved')
  // 造一个"cwd 是盘根"的场景：盘根 basename 为空 ⇒ projectOfCwd 给 null，但绑定仍然命中
  const atRoot = bookOf({ 'prj-1': PRJ_MISAS }, { 'bnd-r': binding('bnd-r', 'prj-1', 'd:/') })
  const rr = resolveProject(atRoot, 'D:\\')
  eq(rr.source, 'binding', 'E10 盘根也能被显式绑定命中')
  eq(rr.reconcile.cwdProject, null, 'E11 目录名推不出项目')
  eq(rr.reconcile.agree, false, 'E12 绑定有、cwd 没有 ⇒ 记真差异 false')
})

// ══════════════════════════════════════════ F. 幂等 / 不改入参 / 纯函数
await kase(13, '纯函数：同一输入连调 3 次结果深等；入参账本一个字节没改', () => {
  const snapshot = JSON.stringify(BOOK_BOUND)
  const a = resolveProject(BOOK_BOUND, 'D:\\xiangmu\\misas\\asr')
  const b = resolveProject(BOOK_BOUND, 'D:\\xiangmu\\misas\\asr')
  const c = resolveProject(BOOK_BOUND, 'D:\\xiangmu\\misas\\asr')
  eq(JSON.stringify(a), JSON.stringify(b), 'F1 第一次与第二次逐字相同')
  eq(JSON.stringify(b), JSON.stringify(c), 'F2 第二次与第三次逐字相同')
  eq(JSON.stringify(BOOK_BOUND), snapshot, 'F3 入参账本未被修改（改入参会污染事务）')
})

await kase(14, 'projectNameOf 与 resolveProject 同一次判定（不是第二套逻辑）', () => {
  eq(projectNameOf(BOOK_BOUND, 'D:\\xiangmu\\misas\\asr'), 'asr', 'F4 命中绑定')
  eq(projectNameOf(bookOf({}, {}), 'D:\\xiangmu\\tixiweihu'), 'tixiweihu', 'F5 走兜底')
  eq(projectNameOf(BOOK_BOUND, null), null, 'F6 失败回 null')
})

await kase(15, 'describeResolution 只给一句话，三种来源都能说清', () => {
  ok(describeResolution(resolveProject(BOOK_BOUND, 'D:\\xiangmu\\misas')).includes('绑定表'), 'F7 binding')
  ok(describeResolution(resolveProject(null, 'D:\\xiangmu\\x')).includes('目录名'), 'F8 cwd')
  ok(describeResolution(resolveProject(BOOK_BOUND, '')).includes('未知'), 'F9 unresolved')
})

// ══════════════════════════════════════════ G. 零宿主（它必须能进内核）
await kase(16, '只依赖 node: 与本仓 core 纯件；零 ctx / 零 @deepseek-ai / 零 process.cwd', () => {
  const file = new URL('../lib/core/project-resolver.js', import.meta.url)
  const txt = fs.readFileSync(file, 'utf8')
  const specs = [...txt.matchAll(/from '([^']+)'/g)].map((m) => m[1])
  eq(specs.sort(), ['./bindings.js', './identity.js', './posts.js', './shared.js'].sort(), 'G1 只 import 四个 core 纯件（shared.js 只为 stateRoot 的默认目录解析）')
  for (const spec of specs) {
    ok(spec.startsWith('node:') || spec.startsWith('./'), `G2 「${spec}」不许是宿主或上层路径`)
    ok(!spec.includes('adapters/'), `G3 「${spec}」不许反向 import adapters`)
  }
  // 只扫**可执行行**：头注释里写"不碰 ctx"是元信息，不是违规。
  const live = txt.split(/\r?\n/).filter((line) => {
    const s = line.trim()
    if (!s) return false
    if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*') || s.startsWith('*/')) return false
    return true
  })
  const liveText = live.join('\n')
  ok(!/\bctx\b/.test(liveText), 'G4 可执行行里没有 ctx')
  ok(!/@deepseek-ai/.test(liveText), 'G5 没有 @deepseek-ai')
  ok(!/process\.cwd/.test(liveText), 'G6 没有 process.cwd（cwd 只能由调用方注入）')
  ok(!/process\.env/.test(liveText), 'G7 没有 process.env')
})

console.log(`[project-resolver] 用例 ${passed + failed} → PASS ${passed} / FAIL ${failed}`)
if (failed) {
  for (const line of failures) console.log(`  - ${line}`)
  process.exitCode = 1
}
