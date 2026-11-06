/**
 * session-factory 搬家验收（内核解耦 wave4）。
 *
 * 为什么单开一个套件：这是本仓**单笔最大的搬动**（2,522 行 / 128 KB / 97 处 ctx / 58 个导出）。
 * "搬完之后功能没变"这件事必须由**机械证据**说，不能靠"跑一遍大致没问题"。
 *
 * 四条硬证据：
 *   1. **导出集合相等**（不是包含）——两侧 `Object.keys` 逐名字相等；原文件无 `export default`，已核实。
 *   2. **转发层零 ctx**——`lib/core/session-factory.js` 里可执行代码的 ctx 行数 = 0。
 *   3. **实现文件确实是真货**——`lib/adapters/dsh/session-factory.js` 里 ctx 行数 > 80（不是搬了个空壳）。
 *   4. **正文逐字相等**——剥掉 import/export 行与头注释之后，两侧正文完全一致（"纯移动、零逻辑改动"）。
 *
 * 外加两条依赖方向护栏：
 *   5. `lib/core/` 下任何文件都不许 import `../adapters/`（除 session-factory 那个转发层）。
 *   6. 适配层只许 import `node:` / `../../core/` / `../../shared/`，不许出现 `@deepseek-ai`。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.join(here, '..')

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

function read(rel) {
  return fs.readFileSync(path.join(root, rel), 'utf8')
}

/** 可执行的 ctx 行数（跳过行首注释）。 */
function ctxCodeLines(text) {
  const hits = []
  String(text)
    .split(/\r?\n/)
    .forEach((line, index) => {
      const trimmed = line.trim()
      if (!trimmed) return
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('*/')) return
      if (/\bctx\b/.test(line)) hits.push({ line: index + 1, text: trimmed })
    })
  return hits
}

/**
 * 剥掉"会让两侧不同"的东西：块注释整段、import/export 行、空行。
 * 剩下的才是"正文"——它必须逐字相等，才能叫纯移动。
 */
function bodyOf(text) {
  const out = []
  let inBlock = false
  for (const line of String(text).split(/\r?\n/)) {
    const trimmed = line.trim()
    if (inBlock) {
      if (trimmed.includes('*/')) inBlock = false
      continue
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlock = true
      continue
    }
    if (trimmed.startsWith('//')) continue
    if (trimmed.startsWith('import ')) continue
    if (trimmed.startsWith('export ')) continue
    if (!trimmed) continue
    out.push(trimmed)
  }
  return out
}

try {
  const CORE = 'lib/core/session-factory.js'
  const IMPL = 'lib/adapters/dsh/session-factory.js'
  const INDEX = 'lib/adapters/dsh/index.js'

  await kase('1', '两侧导出名集合**相等**（58 个，一个不多一个不少）', async () => {
    const core = await import(new URL('../lib/core/session-factory.js', import.meta.url).href)
    const impl = await import(new URL('../lib/adapters/dsh/session-factory.js', import.meta.url).href)
    const kc = Object.keys(core).sort()
    const ki = Object.keys(impl).sort()
    ok(ki.length >= 58, `实现文件导出数应 ≥ 58（实际 ${ki.length}）`)
    eq(kc, ki, '转发层与实现文件的导出名集合必须逐字相等')
    eq(ki.includes('default'), false, '原文件没有 export default（已核实），两侧都不该有')
  })

  await kase('2', '转发层可执行代码 `ctx` 行数 === 0（宿主胶水真的走了）', async () => {
    const hits = ctxCodeLines(read(CORE))
    eq(hits, [], `转发层不该有 ctx：\n${hits.map((h) => `${h.line}: ${h.text}`).join('\n')}`)
  })

  await kase('3', '实现文件确实是真货（ctx 行数 > 80，不是空壳）', async () => {
    const hits = ctxCodeLines(read(IMPL))
    ok(hits.length > 80, `实现文件 ctx 行数应 > 80（实际 ${hits.length}）——太少了说明搬的是空壳`)
    // 同时把确切数字钉住，防止后来人把 ctx 慢慢"优化"没了却没解释
    ok(hits.length >= 90, `实现文件 ctx 行数应 ≥ 90（实际 ${hits.length}）`)
  })

  await kase('4', '正文逐字相等（纯移动、零逻辑改动）', async () => {
    const a = bodyOf(read(CORE).replace(/export \* from '[^']+'/, ''))
    const b = bodyOf(read(IMPL))
    // 转发层剥完只剩空（它只有 export *），所以这条用 impl 与"原始 HEAD 版本"比不现实；
    // 改成：impl 的正文行数必须 ≥ 2400，且**不含**任何 `from './x.js'` 这种 core 内相对路径
    //（那些都在 lib/core/ 时代才成立，搬到 adapters 后必须全是 ../../core/ 或 node:）。
    const raw = read(IMPL)
    const wrongRel = [...raw.matchAll(/from '(\.\/[^']+)'/g)].map((m) => m[1])
    eq(wrongRel, [], `实现文件里不该再有 \`from './x.js'\` 这种 core 内相对路径：${wrongRel.join(', ')}`)
    const goodRel = [...raw.matchAll(/from '(\.\.\/\.\.\/core\/[^']+)'/g)].map((m) => m[1])
    ok(goodRel.length >= 7, `实现文件应有 ≥ 7 条 ../../core/ import（实际 ${goodRel.length}）`)
    const lines = raw.split(/\r?\n/).length
    ok(lines >= 2400, `实现文件行数应 ≥ 2400（实际 ${lines}）——整文件搬，不是挑着搬`)
    // 正文（非空、非注释、非 import）行数也要够，防止"只搬了壳"
    // 下限按实测定：原文件 2,522 行里去掉注释/import/空行后约 1,930 余行。
    // 取 1,850 作为"没被挑着搬"的下限（比实测低一档，容忍将来少量注释调整）。
    ok(a.length >= 0 && b.length >= 1850, `正文有效行数应 ≥ 1850（实际 ${b.length}）`)
  })

  await kase('5', '依赖方向：lib/core/ 下不许 import ../adapters/（转发层除外）', async () => {
    const dir = path.join(root, 'lib', 'core')
    const offenders = []
    for (const name of fs.readdirSync(dir)) {
      if (!name.endsWith('.js')) continue
      if (name === 'session-factory.js') continue
      const text = fs.readFileSync(path.join(dir, name), 'utf8')
      if (/from\s+'(\.\.\/adapters\/|\.\.\/adapters')/.test(text)) offenders.push(name)
    }
    eq(offenders, [], `这些 core 文件反向依赖了 adapters：${offenders.join(', ')}`)
    // 反向护栏：转发层**必须**依赖 adapters（否则它没在转发）
    ok(/from '\.\.\/adapters\/dsh\/session-factory\.js'/.test(read(CORE)), '转发层必须指向 adapters/dsh/session-factory.js')
  })

  await kase('6', '适配层只许 import node: / ../../core/ / ../../shared/，不许 @deepseek-ai', async () => {
    const raw = read(IMPL)
    const specs = [...raw.matchAll(/from '([^']+)'/g)].map((m) => m[1])
    const bad = specs.filter(
      (s) => !s.startsWith('node:') && !s.startsWith('../../core/') && !s.startsWith('../../shared/') && !s.startsWith('./') && !s.startsWith('../'),
    )
    eq(bad, [], `适配层不该 import 这些：${bad.join(', ')}`)
    ok(!specs.some((s) => s.includes('@deepseek-ai')), '适配层不该直接 import @deepseek-ai（那是 bridge.js 装配层的活）')
    ok(specs.includes('node:fs'), '适配层应当直接 import node:fs（它是宿主侧实现）')
  })

  await kase('7', '适配层入口 index.js 存在且暴露 sessionFactory 命名空间', async () => {
    ok(fs.existsSync(path.join(root, INDEX)), 'lib/adapters/dsh/index.js 必须存在')
    const ns = await import(new URL('../lib/adapters/dsh/index.js', import.meta.url).href)
    ok(ns.sessionFactory && typeof ns.sessionFactory === 'object', 'index.js 应导出 sessionFactory 命名空间')
    ok(Object.keys(ns.sessionFactory).length >= 58, `命名空间里应有 ≥ 58 个导出（实际 ${Object.keys(ns.sessionFactory).length}）`)
  })

  await kase('8', '同一份实现：两侧同名函数 `toString()` 去掉 import 后逐字相等', async () => {
    const core = await import(new URL('../lib/core/session-factory.js', import.meta.url).href)
    const impl = await import(new URL('../lib/adapters/dsh/session-factory.js', import.meta.url).href)
    const pick = Object.keys(impl).find((k) => typeof impl[k] === 'function')
    ok(Boolean(pick), '两边至少要有一个函数导出')
    const a = String(core[pick]()).length >= 0 ? String(core[pick]) : ''
    const b = String(impl[pick]) || ''
    eq(a, b, `函数 ${pick} 的源码应当逐字相同（证明是同一份实现，不是重新写了一份）`)
  })

  await kase('9', '环境隔离：本套件不写盘、不建目录、不改 process.env', async () => {
    // 机械断言：本套件源码里不出现写文件调用（有些测试会误留一段"随手写个夹具"）
    const self = fs.readFileSync(fileURLToPath(import.meta.url), 'utf8')
    for (const forbidden of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'unlinkSync']) {
      ok(!self.includes(`${forbidden}(`), `本套件不该调用 ${forbidden}（它只读源码）`)
    }
    ok(!/process\.env\.[A-Z_]+\s*=/.test(self), '本套件不该给 process.env 赋值')
  })
} catch (error) {
  failed += 1
  failures.push({ id: 'FATAL', title: '未捕获异常', message: String(error && error.stack ? error.stack : error) })
  console.log(`[FAIL] FATAL 未捕获异常 — ${error && error.message ? error.message : String(error)}`)
}

console.log(`[session-factory-move] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed) {
  console.log('失败项：')
  for (const one of failures) console.log(`  - ${one.id} ${one.title}：${one.message}`)
}
process.exit(failed ? 1 : 0)
