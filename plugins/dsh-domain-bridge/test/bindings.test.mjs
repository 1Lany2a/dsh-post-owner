/**
 * bindings.js（路径 → 项目身份绑定表）的自测套件。
 *
 * 权力：只验证 `lib/core/bindings.js` 的对外契约（规范化 / 段级父子 / 最长祖先 / 冲突 / 变更 / 建议）；
 *       不测、也不改任何其他模块。
 * 依赖：`node:assert/strict`、`node:fs`（只读本模块源码做"零依赖"自检）与 `../lib/core/bindings.js`。
 * 可改状态：无。全部是纯函数 + 内存对象，不需要临时目录，不碰盘、不建目录。
 *
 * 为什么这 12 条是硬需求：今天的项目身份是从 cwd 目录名小写猜出来的，实测四类事故
 * （改名即变身份 / 同名目录撞车 / 一个项目多目录表达不了 / cwd 是子目录就推错）。
 * 这组用例把"身份来自记录下来的绑定、绝不来自目录名"钉死，并为 `d:/p/a` vs `d:/p/abc`
 * 这个字符串前缀事故原型立了回归护栏。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  BINDING_CODES,
  activeBindings,
  bindPath,
  createProject,
  emptyBindings,
  emptyProjects,
  isAncestorPath,
  newBindingId,
  newProjectId,
  normalizeBindings,
  normalizePath,
  normalizeProjects,
  resolveProjectOfPath,
  suggestBindingsFromCwd,
  unbindPath,
} from '../lib/core/bindings.js'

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
    console.log(`[PASS] ${id} ${title}`)
  } catch (error) {
    failed += 1
    failures.push({ id, title, message: String(error && error.message ? error.message : error) })
    console.log(`[FAIL] ${id} ${title} — ${error && error.message ? error.message : String(error)}`)
  }
}

/* --------------------------------------------------------------- 样本 */

const TS = '2026-11-06T02:03:04.000Z'
const TS2 = '2026-11-06T05:06:07.000Z'

/** 空账本（只有本模块负责的两段）。 */
function emptyBook() {
  return { schemaVersion: 2, posts: {}, projects: emptyProjects(), bindings: emptyBindings() }
}

/** 建一个项目，返回 { book, project }。 */
function withProject(book, name) {
  const out = createProject(book, { name, createdBy: 'session-a', now: TS })
  ok(out.ok === true, `建项目 ${name} 应成功`)
  return { book: out.book, project: out.project }
}

/** 建项目 + 绑目录，返回 { book, project, binding }。 */
function withBinding(book, { name, path, createdBy = 'session-a' }) {
  const made = withProject(book, name)
  const bound = bindPath(made.book, { path, projectId: made.project.projectId, createdBy, now: TS })
  ok(bound.ok === true, `绑目录 ${path} 到 ${name} 应成功：${bound.error || ''}`)
  return { book: bound.book, project: made.project, binding: bound.binding }
}

/* --------------------------------------------------------------- 用例 */

// 1. 规范化
await kase(1, 'normalizePath：盘符小写 / 分隔符 / 点段 / 越根消解 / UNC / 非法输入', () => {
  eq(normalizePath('D:\\P\\A\\'), { ok: true, path: 'd:/p/a', pathKind: 'win32', error: null }, 'Windows 反斜杠 + 末尾分隔符 + 大写盘符必须归一')
  eq(normalizePath('d:/p/./a/../b'), { ok: true, path: 'd:/p/b', pathKind: 'win32', error: null }, '`.` 去掉、`..` 回退一段')
  eq(normalizePath('d:/p/../../x'), { ok: true, path: 'd:/x', pathKind: 'win32', error: null }, '`..` 在根之上不许再上')
  eq(normalizePath('d:/p/../../..'), { ok: true, path: 'd:/', pathKind: 'win32', error: null }, '全部消解掉之后只剩根，根保留末尾分隔符')
  eq(normalizePath('C:/'), { ok: true, path: 'c:/', pathKind: 'win32', error: null }, '根本身保留 `c:/`')
  const unc = normalizePath('//srv/share/x')
  eq(unc.ok, true, 'UNC 必须解析成功')
  eq(unc.pathKind, 'unc', 'UNC 必须单独标记 pathKind')
  eq(unc.path, '//srv/share/x', 'UNC 规范形状保留双斜杠前缀')
  const uncDot = normalizePath('//SRV/Share/a/../b/')
  eq(uncDot.path, '//srv/share/b', 'UNC 也要消解点段并小写（共享名大小写不敏感）')
  const posix = normalizePath('/home/u/p/')
  eq(posix.pathKind, 'posix', 'posix 绝对路径单独标记')
  eq(posix.path, '/home/u/p', 'posix 末尾分隔符剥离')
  eq(normalizePath('/HOME/U'), normalizePath('/HOME/U'), 'posix 大小写敏感：两次规范化必须相同')
  eq(normalizePath('/HOME/U').path, '/HOME/U', 'posix 不许把路径小写（否则两个合法目录会被并成一个）')
  for (const bad of ['', '   ', null, undefined, 123, {}, [], 'rel/path', './rel', '../up', 'd:rel']) {
    const out = normalizePath(bad)
    eq(out.ok, false, `坏路径 ${JSON.stringify(bad)} 必须 ok:false`)
    eq(out.path, null, '失败时 path 必须是 null')
    eq(out.pathKind, null, '失败时 pathKind 必须是 null')
    ok(typeof out.error === 'string' && out.error.length > 0, '失败必须给非空 error')
  }
})

// 2. 父子按段（事故原型回归护栏）
await kase(2, 'isAncestorPath：按段比较，字符串前缀不算祖先', () => {
  eq(isAncestorPath('d:/p/a', 'd:/p/a/b'), true, '真子目录必须判 true')
  eq(isAncestorPath('d:/p/a', 'd:/p/abc'), false, '`d:/p/a` 不是 `d:/p/abc` 的祖先（字符串前缀事故原型）')
  eq(isAncestorPath('d:/p', 'd:/p'), false, '自己不是自己的祖先')
  eq(isAncestorPath('d:/p/a/b', 'd:/p/a'), false, '方向反了必须 false')
  eq(isAncestorPath('d:/p', 'd:/p/a/b'), true, '多级祖先也要 true')
  eq(isAncestorPath('d:/p/a/', 'D:/P/A/B/'), true, '两边写法不同但规范化后是父子，必须 true')
  eq(isAncestorPath('c:/p', 'd:/p/a'), false, '不同盘必须 false')
  eq(isAncestorPath('//srv/share/a', '//srv/share/a/b'), true, 'UNC 里的父子按段判')
  eq(isAncestorPath('//srv/share', '//srv/share2/x'), false, '共享名前缀不算祖先')
  eq(isAncestorPath('', 'd:/p'), false, '空祖先不许抛，直接 false')
  eq(isAncestorPath(null, 123), false, '坏入参不许抛，直接 false')
})

// 3. 最长祖先匹配
await kase(3, 'resolveProjectOfPath：最长祖先匹配（同盘两层级绑定）', () => {
  const root = withProject(emptyBook(), 'p')
  const level1 = withBinding(root.book, { name: 'pa', path: 'd:/p/a' })
  const book = level1.book
  // 现在的 book 里有两个项目（p 与 pa），但 d:/p 还没绑；补上它。
  const pProject = Object.values(normalizeProjects(book.projects)).find((project) => project.name === 'p')
  ok(Boolean(pProject), '项目 p 必须还在')
  const bound = bindPath(book, { path: 'd:/p', projectId: pProject.projectId, createdBy: 'session-a', now: TS })
  ok(bound.ok === true, '绑 d:/p 应成功')
  const out = resolveProjectOfPath(bound.book, 'd:/p/a/b')
  eq(out.ok, true, '应解析成功')
  eq(out.reason, 'ok', 'reason 必须是 ok')
  eq(out.project, 'pa', '必须命中更近的 d:/p/a，而不是 d:/p')
  eq(out.binding.path, 'd:/p/a', '命中的绑定路径必须是 d:/p/a')
  eq(out.matchedLength, 'd:/p/a'.length, 'matchedLength 必须是命中路径的长度')
  const shallow = resolveProjectOfPath(bound.book, 'd:/p/z')
  eq(shallow.project, 'p', '不在 d:/p/a 之下时回退到 d:/p 的绑定')
})

// 4. 未绑定 ⇒ 明确拒绝
await kase(4, '未绑定 ⇒ unbound-path，且绝不退回 cwd 目录名', () => {
  const made = withBinding(emptyBook(), { name: 'alpha', path: 'd:/p/a' })
  const out = resolveProjectOfPath(made.book, 'd:/nowhere')
  eq(out.ok, false, '未绑定必须 ok:false')
  eq(out.reason, 'unbound-path', 'reason 必须是 unbound-path')
  eq(out.project, null, '未绑定时 project 必须是 null（不许拿目录名凑）')
  eq(out.projectId, null, '未绑定时 projectId 必须是 null')
  eq(out.binding, null, '未绑定时 binding 必须是 null')
  eq(out.matchedLength, 0, '未命中的 matchedLength 必须是 0')
  eq(out.candidates, [], '未命中不许给候选')
  // 即使 cwd 目录名恰好与某个项目同名，也不许借它。
  const trick = resolveProjectOfPath(made.book, 'd:/somewhere/alpha')
  eq(trick.reason, 'unbound-path', '同名目录名也不许被当成绑定命中')
  eq(trick.project, null, '同名目录名不得返回项目名')
  // 非法路径单独一个 reason
  const bad = resolveProjectOfPath(made.book, 'relative/dir')
  eq(bad.reason, 'invalid-path', '相对路径必须回 invalid-path')
  eq(bad.project, null, '非法路径也必须 project:null')
})

// 5. 冲突（写侧拒绝 + 读侧报冲突）
await kase(5, '冲突：同路径绑两项目 ⇒ BINDING_CONFLICT；两条同义 binding ⇒ binding-conflict', () => {
  const a = withProject(emptyBook(), 'a')
  const b = withProject(a.book, 'b')
  const first = bindPath(b.book, { path: 'D:/P/Shared', projectId: a.project.projectId, createdBy: 's', now: TS })
  ok(first.ok === true, '第一条绑定应成功')
  const second = bindPath(first.book, { path: 'd:/p/shared/', projectId: b.project.projectId, createdBy: 's', now: TS })
  eq(second.ok, false, '同一目录绑到另一个项目必须失败')
  eq(second.code, BINDING_CODES.BINDING_CONFLICT, 'code 必须是 BINDING_CONFLICT')
  eq(second.binding.bindingId, first.binding.bindingId, '失败回执要指出撞上的那条绑定')
  eq(second.book, first.book, '失败路径必须零写入（book 原对象返回）')

  // 手工构造：两条不同写法、规范化后相同的 active binding，且指向同一项目 ⇒ 读侧必须报冲突。
  const book = {
    projects: {
      'prj-1': { projectId: 'prj-1', name: 'one', createdAt: TS, createdBy: 's', aliases: [] },
    },
    bindings: {
      'bnd-1': {
        bindingId: 'bnd-1', projectId: 'prj-1', path: 'D:/P/A', pathKind: 'win32',
        createdAt: TS, createdBy: 's', removedAt: null, removedBy: null, reason: null, viaSymlink: false,
      },
      'bnd-2': {
        bindingId: 'bnd-2', projectId: 'prj-1', path: 'd:/p/a/', pathKind: 'win32',
        createdAt: TS, createdBy: 's', removedAt: null, removedBy: null, reason: null, viaSymlink: false,
      },
    },
  }
  const out = resolveProjectOfPath(book, 'd:/p/a/b')
  eq(out.ok, false, '同义多条命中必须 ok:false')
  eq(out.reason, 'binding-conflict', 'reason 必须是 binding-conflict')
  ok(Array.isArray(out.candidates) && out.candidates.length >= 2, `candidates 至少 2 条，实际 ${JSON.stringify(out.candidates)}`)
  eq(out.project, null, '冲突时不许给出项目（不猜）')
  ok(out.candidates.includes('bnd-1') && out.candidates.includes('bnd-2'), 'candidates 要列出撞在一起的两条绑定')
})

// 6. 一个项目多目录
await kase(6, '一个项目可绑多个目录，两条都能解析到同一 projectId', () => {
  const made = withProject(emptyBook(), 'multi')
  const one = bindPath(made.book, { path: 'd:/work/multi', projectId: made.project.projectId, createdBy: 's', now: TS })
  const two = bindPath(one.book, { path: 'e:/mirror/multi', projectId: made.project.projectId, createdBy: 's', now: TS })
  ok(one.ok === true && two.ok === true, '同一项目绑两个目录都应成功')
  const r1 = resolveProjectOfPath(two.book, 'd:/work/multi/src')
  const r2 = resolveProjectOfPath(two.book, 'e:/mirror/multi/src')
  eq(r1.ok, true, '第一个目录应解析成功')
  eq(r2.ok, true, '第二个目录应解析成功')
  eq(r1.projectId, made.project.projectId, '两个目录都必须解析到同一项目')
  eq(r2.projectId, made.project.projectId, '两个目录都必须解析到同一项目')
  eq(r1.binding.bindingId === r2.binding.bindingId, false, '命中的应该是两条不同的 binding')
  eq(activeBindings(two.book.bindings).length, 2, 'activeBindings 必须看到两条')
})

// 7. unbind 保留历史
await kase(7, 'unbindPath：路径变 unbound-path，但 binding 条目还在（removedAt 非空）', () => {
  const made = withBinding(emptyBook(), { name: 'hist', path: 'd:/p/hist' })
  const before = resolveProjectOfPath(made.book, 'd:/p/hist/sub')
  eq(before.ok, true, '解绑前应解析成功')
  const out = unbindPath(made.book, { bindingId: made.binding.bindingId, removedBy: 'session-b', reason: '目录搬走了', now: TS2 })
  eq(out.ok, true, '解绑应成功')
  eq(out.binding.removedAt, TS2, 'removedAt 必须写成调用方给的时间')
  eq(out.binding.removedBy, 'session-b', 'removedBy 必须记下来')
  eq(out.binding.reason, '目录搬走了', 'reason 必须记下来')
  const raw = out.book.bindings[made.binding.bindingId]
  ok(Boolean(raw), '历史条目必须留在 book.bindings 里（不许删）')
  eq(raw.removedAt, TS2, '留在账本里的条目要有 removedAt')
  const after = resolveProjectOfPath(out.book, 'd:/p/hist/sub')
  eq(after.ok, false, '解绑后必须解析失败')
  eq(after.reason, 'unbound-path', '解绑后 reason 必须是 unbound-path')
  // 再解绑一次：幂等，不覆盖第一次的时间
  const again = unbindPath(out.book, { bindingId: made.binding.bindingId, removedBy: 'session-c', now: '2099-01-01T00:00:00.000Z' })
  eq(again.ok, true, '重复解绑必须幂等成功')
  eq(again.existing, true, '重复解绑必须标 existing:true')
  eq(again.book.bindings[made.binding.bindingId].removedAt, TS2, '第一次的 removedAt 不许被覆盖')
})

// 8. 不修改入参（事务安全）
await kase(8, '所有变更函数不改入参：调用前后 JSON 深等', () => {
  const base = withBinding(emptyBook(), { name: 'safe', path: 'd:/p/safe' })
  const snapshot = JSON.stringify(base.book)

  const other = createProject(base.book, { name: 'safe2', createdBy: 's', now: TS })
  eq(JSON.stringify(base.book), snapshot, 'createProject 不许改入参')
  ok(other.book !== base.book, 'createProject 必须返回新对象')
  ok(other.book.projects !== base.book.projects, '返回的新 book 里 projects 必须是新表')

  const bound = bindPath(base.book, { path: 'd:/p/safe2', projectId: base.project.projectId, createdBy: 's', now: TS })
  eq(JSON.stringify(base.book), snapshot, 'bindPath 不许改入参')
  ok(bound.book !== base.book, 'bindPath 必须返回新对象')
  ok(bound.book.bindings !== base.book.bindings, '返回的新 book 里 bindings 必须是新表')

  const unbound = unbindPath(base.book, { bindingId: base.binding.bindingId, removedBy: 's', now: TS })
  eq(JSON.stringify(base.book), snapshot, 'unbindPath 不许改入参')
  ok(unbound.book !== base.book, 'unbindPath 必须返回新对象')

  // 失败路径同样不许改入参
  const conflict = bindPath(base.book, { path: 'd:/p/safe', projectId: 'prj-does-not-exist', createdBy: 's', now: TS })
  eq(conflict.ok, false, '不存在的项目必须拒绝')
  eq(JSON.stringify(base.book), snapshot, '失败路径也不许改入参')
  const missing = unbindPath(base.book, { bindingId: 'bnd-nope', removedBy: 's', now: TS })
  eq(missing.ok, false, '不存在的绑定必须拒绝')
  eq(JSON.stringify(base.book), snapshot, 'unbindPath 失败路径也不许改入参')
  // 建议函数同样只读
  const suggested = suggestBindingsFromCwd(base.book, [{ cwd: 'd:/p/new', hint: 'safe' }])
  ok(Array.isArray(suggested.suggestions), '建议函数必须给数组')
  eq(JSON.stringify(base.book), snapshot, 'suggestBindingsFromCwd 不许改入参（也不许落地）')
})

// 9. 幂等
await kase(9, '幂等：bindPath 同 path 同项目 / createProject 同名', () => {
  const made = withBinding(emptyBook(), { name: 'idem', path: 'd:/p/idem' })
  const countBefore = Object.keys(made.book.bindings).length
  const again = bindPath(made.book, { path: 'D:/P/IDEM/', projectId: made.project.projectId, createdBy: 'other', now: TS2 })
  eq(again.ok, true, '重复绑定必须 ok:true')
  eq(again.existing, true, '重复绑定必须 existing:true')
  eq(again.binding.bindingId, made.binding.bindingId, '幂等必须回旧 binding')
  eq(again.book, made.book, '幂等必须零写入（book 原对象返回）')
  eq(Object.keys(again.book.bindings).length, countBefore, 'binding 条数不许变')
  eq(again.binding.createdAt, made.binding.createdAt, '旧的 createdAt 不许被新时间覆盖')
  eq(again.binding.createdBy, made.binding.createdBy, '旧的 createdBy 不许被覆盖')

  const pBefore = Object.keys(made.book.projects).length
  const dup = createProject(made.book, { name: 'idem', createdBy: 'someone-else', now: TS2 })
  eq(dup.ok, true, '同名项目重复创建必须 ok:true')
  eq(dup.existing, true, '同名项目重复创建必须 existing:true')
  eq(dup.project.projectId, made.project.projectId, '必须回同一个 projectId')
  eq(dup.book, made.book, '幂等必须零写入')
  eq(Object.keys(dup.book.projects).length, pBefore, '项目条数不许变')
  eq(dup.project.createdBy, made.project.createdBy, '旧项目的 createdBy 不许被覆盖')

  // 名里的分隔符必须拒绝（与岗位名同一套规则）
  for (const name of ['a:b', 'a/b', 'a\\b', '', '   ']) {
    const out = createProject(made.book, { name, now: TS })
    eq(out.ok, false, `非法项目名 ${JSON.stringify(name)} 必须拒绝`)
    eq(out.code, BINDING_CODES.INVALID_NAME, '非法名字的 code 必须是 INVALID_NAME')
    eq(out.book, made.book, '被拒绝时零写入')
  }
})

// 10. 坏条目丢弃
await kase(10, 'normalizeBindings / normalizeProjects：坏条目丢弃不炸', () => {
  let out
  try {
    out = normalizeBindings({
      a: null,
      b: 42,
      c: { path: '' },
      d: { bindingId: 'bnd-x', projectId: 'prj-y', path: 'd:/ok' },
    })
  } catch (error) {
    throw new Error(`normalizeBindings 抛错了：${error && error.message}`)
  }
  eq(Object.keys(out), ['bnd-x'], '只许留下唯一一条合法绑定')
  eq(out['bnd-x'].bindingId, 'bnd-x', '合法条目的 id 保留')
  eq(out['bnd-x'].projectId, 'prj-y', '合法条目的 projectId 保留')
  eq(out['bnd-x'].path, 'd:/ok', '合法条目的 path 归一后保留')
  eq(out['bnd-x'].pathKind, 'win32', '缺 pathKind 时按 path 推出来')
  eq(out['bnd-x'].removedAt, null, '缺省 removedAt 必须是 null')
  eq(out['bnd-x'].removedBy, null, '缺省 removedBy 必须是 null')
  eq(out['bnd-x'].reason, null, '缺省 reason 必须是 null')
  eq(out['bnd-x'].viaSymlink, false, '缺省 viaSymlink 必须是 false')

  // 键名兜底：条目自己没写 bindingId 时用键名
  eq(Object.keys(normalizeBindings({ 'bnd-key': { projectId: 'prj-y', path: 'd:/ok' } })), ['bnd-key'], '缺 bindingId 时用键名兜底')

  for (const bad of [null, undefined, 42, 'text', [], true]) {
    eq(normalizeBindings(bad), {}, `坏表 ${JSON.stringify(bad)} 必须回空表不抛`)
    eq(normalizeProjects(bad), {}, `坏表 ${JSON.stringify(bad)} 必须回空表不抛`)
  }
  eq(activeBindings(null), [], 'activeBindings 对 null 回空数组')
  eq(activeBindings({ 'bnd-x': { bindingId: 'bnd-x', projectId: 'prj-y', path: 'd:/ok' } }).length, 1, 'activeBindings 不看坏表')

  const projects = normalizeProjects({
    p1: null,
    p2: 'text',
    p3: { projectId: 'prj-a', name: 'good', aliases: ['x', 'x', '', 42, 'y'] },
    p4: { projectId: 'prj-b', name: '' },
  })
  eq(Object.keys(projects), ['prj-a'], '项目坏条目也只留合法的')
  eq(projects['prj-a'].aliases, ['x', 'y'], 'aliases 去重、丢掉非字符串与空串')
})

// 11. 纯账本项目（允许零目录）
await kase(11, '纯账本项目：项目存在但零目录，任何路径都 unbound-path', () => {
  const made = withProject(emptyBook(), 'no-dirs')
  eq(Object.keys(made.book.projects).length, 1, '项目必须已落地')
  eq(activeBindings(made.book.bindings).length, 0, '不许顺手绑任何目录')
  for (const path of ['d:/no-dirs', 'd:/p/no-dirs', '//srv/share/no-dirs', '/no-dirs']) {
    const out = resolveProjectOfPath(made.book, path)
    eq(out.ok, false, `${path} 必须解析失败（没有绑定就没有身份）`)
    eq(out.reason, 'unbound-path', `${path} 的 reason 必须是 unbound-path`)
    eq(out.project, null, `${path} 不许借项目名`)
  }
  // 绑一条坏路径也必须被拒绝（项目存在 ≠ 目录随便写）
  const bad = bindPath(made.book, { path: '', projectId: made.project.projectId, now: TS })
  eq(bad.ok, false, '空路径必须拒绝')
  eq(bad.code, BINDING_CODES.INVALID_PATH, '空路径的 code 必须是 INVALID_PATH')
})

// 12. 零依赖自检
await kase(12, 'bindings.js 只依赖 node:crypto（不含任何本仓 import）', () => {
  const src = fs.readFileSync(new URL('../lib/core/bindings.js', import.meta.url), 'utf8')
  const specifiers = [...src.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1])
  eq(specifiers, ['node:crypto'], '只许 import node:crypto，不许引入本仓模块（shared.js / posts.js 一律禁止）')
  ok(!/require\s*\(/.test(src), '不许出现 require()')
  ok(!/\bfrom\s+['"]\.{1,2}\//m.test(src), '不许出现相对路径 import')
})

// 13. 迁移建议只生成候选，绝不落地（额外护栏）
await kase(13, 'suggestBindingsFromCwd：只给候选，冲突如实报，不写盘/不建 binding', () => {
  const made = withBinding(emptyBook(), { name: 'known', path: 'd:/p/known' })
  const snapshot = JSON.stringify(made.book)
  const out = suggestBindingsFromCwd(made.book, [
    { cwd: 'd:/p/new1', hint: 'known' },
    { cwd: 'd:/p/new2', hint: 'brand-new' },
    { cwd: 'd:/p/known/sub', hint: 'known' },
    { cwd: 'relative/x', hint: 'known' },
    { cwd: 'd:/p/new1/sub', hint: 'other-name' },
    { cwd: 'd:/p/known/sub', hint: 'conflicting-name' },
  ])
  eq(out.ok, true, '建议必须 ok:true')
  eq(JSON.stringify(made.book), snapshot, '建议函数绝不许改账本')
  const byPath = new Map(out.suggestions.map((item) => [item.path, item]))
  eq(byPath.get('d:/p/new1').action, 'bind-existing-project', 'hint 命中已有项目时 action 必须是 bind-existing-project')
  eq(byPath.get('d:/p/new1').projectId, made.project.projectId, 'suggestion 要带上已存在项目的 id')
  eq(byPath.get('d:/p/new2').action, 'create-project', 'hint 没有对应项目时 action 必须是 create-project')
  eq(byPath.has('d:/p/known/sub'), false, '已经绑对的项目下的 cwd 不生成建议')
  ok(out.conflicts.some((item) => item.code === BINDING_CODES.INVALID_PATH), '相对路径 cwd 必须进 conflicts')
  ok(out.conflicts.some((item) => item.code === BINDING_CODES.BINDING_CONFLICT), '已绑给别的项目 / 同目录两个候选名 必须进 conflicts')
  eq(suggestBindingsFromCwd(made.book, null).ok, false, 'entries 不是数组必须 ok:false')
  eq(bindPath(made.book, { path: 'd:/p/new1', projectId: made.project.projectId, now: TS }).ok, true, '建议本身不落地，必须由人显式 bindPath 才生效')
})

// 14. id 生成器形状与唯一性（额外护栏）
await kase(14, 'newProjectId / newBindingId：前缀 + 24 位十六进制，且唯一', () => {
  const projectIds = new Set()
  const bindingIds = new Set()
  for (let i = 0; i < 300; i += 1) {
    projectIds.add(newProjectId())
    bindingIds.add(newBindingId())
  }
  eq(projectIds.size, 300, 'projectId 必须唯一')
  eq(bindingIds.size, 300, 'bindingId 必须唯一')
  for (const id of projectIds) ok(/^prj-[0-9a-f]{24}$/.test(id), `projectId 形状必须是 prj-<24 位十六进制>，实际 ${id}`)
  for (const id of bindingIds) ok(/^bnd-[0-9a-f]{24}$/.test(id), `bindingId 形状必须是 bnd-<24 位十六进制>，实际 ${id}`)
})

// 15. 软链接不跟随（额外护栏，硬规矩 7）
await kase(15, '符号链接不跟随：viaSymlink 只记录，路径按原文规范化', () => {
  const made = withProject(emptyBook(), 'linky')
  // 调用方告知"这个路径含符号链接"：本模块绝不自己去读盘解析，只把事实记下来。
  const out = bindPath(made.book, { path: 'D:/Work/LinkyLink', projectId: made.project.projectId, createdBy: 's', now: TS, viaSymlink: true })
  eq(out.ok, true, '含符号链接的路径也要能绑')
  eq(out.binding.path, 'd:/work/linkylink', '路径按原文规范化，不展开成真实目标')
  eq(out.binding.viaSymlink, true, 'viaSymlink 必须记成 true')
  const again = bindPath(made.book, { path: 'd:/work/linkylink', projectId: made.project.projectId, createdBy: 's', now: TS })
  eq(again.binding.viaSymlink, false, '缺省 viaSymlink 必须是 false（不猜）')
  // 归一化会保留这个标记（坏表里丢字段时回 false）
  eq(normalizeBindings(out.book.bindings)[out.binding.bindingId].viaSymlink, true, '归一化后 viaSymlink 仍为 true')
  eq(normalizeBindings(out.book.bindings)[out.binding.bindingId].path, 'd:/work/linkylink', '归一化后 path 仍是原文（未跟随）')
})

/* --------------------------------------------------------------- 收尾 */

console.log(`[bindings] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - #${failure.id} ${failure.title} — ${failure.message}`)
}
process.exit(failed ? 1 : 0)
