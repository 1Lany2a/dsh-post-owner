/**
 * 账本身份段（`systemId` / `projects` / `bindings`）的专项测试 —— 迁移阶梯**阶段 1** 的验收。
 *
 * 阶段 1 的验收只有一句话：**加了段，但行为逐字不变**。
 * 所以这个套件要同时钉住两件相反的事：
 *   · 段**真的加上了**（每次成功写盘都补齐，`systemId` 生成一次永不改写）；
 *   · 行为**真的没变**（拒绝路径仍然零写盘、权限判定仍然走 cwd、老账本照样能读能写）。
 *
 * 为什么"只写不读"也要写这么多断言：阶段 2 会把这个数据提成主口径，那时如果阶段 1 的数据是脏的
 * （比如 systemId 每次写盘都重新生成、或者 bindings 被覆盖掉），阶段 2 的对账会永远不通过，
 * 而排查起来会以为是"对账逻辑写错了"。
 *
 * 隔离纪律：每个用例一个 mkdtemp + finally 清理，绝不碰真实 state。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let pass = 0
let fail = 0
const fails = []
function ok(cond, msg) {
  if (cond) pass += 1
  else {
    fail += 1
    fails.push(msg)
    console.log(`[FAIL] ${msg}`)
  }
}
function eq(actual, expected, msg) {
  ok(actual === expected, `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}
/** 深度相等（对象/数组用；`eq` 是严格相等，{} 与 {} 会判不等） */
function deepEq(actual, expected, msg) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}

const mod = (name) => import(new URL(`../lib/core/${name}.js`, import.meta.url).href)
const roots = []
function mk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-identity-'))
  roots.push(root)
  process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(root, 'home')
  fs.mkdirSync(path.join(root, 'home'), { recursive: true })
  return root
}
function dirOf(root) {
  return path.join(root, 'state')
}
const postShape = (overrides) => ({
  name: 'demo',
  layer: 'domain',
  project: 'p',
  ownerSessionId: null,
  since: null,
  by: null,
  note: '',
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
  ...overrides,
})
const SYS = 'session-sys-1'
const MAIN = 'session-main-1'
function seed(root, extra = {}) {
  const dir = dirOf(root)
  fs.mkdirSync(dir, { recursive: true })
  const posts = {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: SYS }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
    ...extra,
  }
  fs.writeFileSync(
    path.join(dir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 3 }, posts }, null, 2),
  )
  return dir
}
function readBook(root) {
  return JSON.parse(fs.readFileSync(path.join(dirOf(root), 'posts.json'), 'utf8'))
}
function hashPosts(root) {
  return fs.readFileSync(path.join(dirOf(root), 'posts.json'))
}
let seq = 0
function OPS(tag) {
  seq += 1
  return `op-id-${tag}-${seq}`
}

try {
  const R = await mod('posts')
  const P = await mod('primitives')
  const LI = await mod('ledger-identity')

  // ══════════════════════════════════════════ A. ensureIdentity 本体
  {
    const book = { schemaVersion: 2, updatedAt: 'x', seq: {}, posts: {} }
    const out = LI.ensureIdentity(book, { actorSessionId: 'session-a', now: '2026-11-06T00:00:00.000Z' })
    eq(out, book, 'A1 ensureIdentity 就地修改并返回同一个对象（与 plan(book) 约定一致）')
    ok(/^sys-[0-9a-f]{24}$/.test(out.systemId), `A2 systemId 形状是 sys-+24 位十六进制（实际 ${out.systemId}）`)
    eq(out.systemIdCreatedAt, '2026-11-06T00:00:00.000Z', 'A3 记下生成时间')
    eq(out.systemIdCreatedBy, 'session-a', 'A4 记下是谁首次写盘时生成的')
    deepEq(out.projects, {}, 'A5 projects 补成空表')
    deepEq(out.bindings, {}, 'A6 bindings 补成空表')

    // 幂等：再调一次不许改任何东西
    const snap = JSON.stringify(out)
    LI.ensureIdentity(out, { actorSessionId: 'session-b', now: '2027-01-01T00:00:00.000Z' })
    eq(JSON.stringify(out), snap, 'A7 反复调用逐字节不变（systemId 只生成一次，creation 字段也不许被改写）')

    // 非对象不炸
    eq(LI.ensureIdentity(null), null, 'A8 null 原样返回，不抛')
    eq(LI.ensureIdentity('x'), 'x', 'A9 字符串原样返回，不抛')
    eq(LI.ensureIdentity(42), 42, 'A10 数字原样返回，不抛')
  }

  // ══════════════════════════════════════════ B. 只补不改（绝不覆盖已有值）
  {
    const book = {
      schemaVersion: 2,
      posts: {},
      systemId: 'sys-aaaaaaaaaaaaaaaaaaaaaaaa',
      systemIdCreatedAt: '2026-01-01T00:00:00.000Z',
      projects: { 'prj-1': { projectId: 'prj-1', name: 'demo', createdAt: 'x', createdBy: 'y', aliases: [] } },
      bindings: { 'bnd-1': { bindingId: 'bnd-1', projectId: 'prj-1', path: 'd:/demo', pathKind: 'win32', createdAt: 'x', createdBy: 'y', removedAt: null, removedBy: null, reason: null, viaSymlink: false } },
      someFutureKey: { keep: 'me' },
    }
    const snap = JSON.stringify(book)
    LI.ensureIdentity(book, { actorSessionId: 'session-z' })
    eq(book.systemId, 'sys-aaaaaaaaaaaaaaaaaaaaaaaa', 'B1 已有 systemId 一个字都不动')
    eq(JSON.stringify(book.projects), JSON.stringify(JSON.parse(snap).projects), 'B2 已有 projects 原样保留')
    eq(Object.keys(book.bindings).length, 1, 'B3 已有 bindings 原样保留')
    eq(JSON.stringify(book.someFutureKey), JSON.stringify({ keep: 'me' }), 'B4 未知顶层键原样保留（normalizeBook 的 {...src} 语义）')
  }

  // ══════════════════════════════════════════ C. readIdentity（只读）
  {
    const root = mk()
    const dir = seed(root)
    const before = hashPosts(root)

    const fresh = LI.readIdentity(readBook(root))
    eq(fresh.ok, true, 'C1 老账本（没有三段）也能读出结果')
    eq(fresh.systemId, null, 'C2 老账本没有 systemId ⇒ null（如实，不假装）')
    eq(fresh.counts.projects, 0, 'C3 项目数 0')
    eq(fresh.counts.bindings, 0, 'C4 绑定数 0')
    ok(before.equals(hashPosts(root)), 'C5 readIdentity 一个字节都不写')

    const bad = LI.readIdentity(null)
    eq(bad.ok, false, 'C6 null 账本 ⇒ ok:false')
    ok(String(bad.error).length > 0, 'C7 并且说清为什么')
  }

  // ══════════════════════════════════════════ D. 阶段 1 的核心：写盘时补齐，且**行为不变**
  {
    const root = mk()
    const dir = seed(root)
    const before = readBook(root)
    eq(before.systemId, undefined, 'D1 夹具：老账本确实没有 systemId')

    // 用一次真实原语触发写盘
    const opened = P.openPost(dir, { project: 'p', name: 'alpha', actorSessionId: MAIN, operationId: OPS('open') })
    eq(opened.ok, true, 'D2 开岗照常成功（行为逐字不变）')

    const after = readBook(root)
    ok(/^sys-[0-9a-f]{24}$/.test(after.systemId || ''), `D3 写盘后账本多了 systemId（实际 ${after.systemId}）`)
    deepEq(after.projects, {}, 'D4 projects 是空表（阶段 1 不建项目）')
    deepEq(after.bindings, {}, 'D5 bindings 是空表（阶段 1 不建绑定）')
    eq(Object.keys(after.posts).length, 3, 'D6 岗位照样 3 条（没被三段影响）')
    eq(after.posts['p:p1'].ownerSessionId, SYS, 'D7 原有岗位的负责人没被动过')

    const firstSystemId = after.systemId
    // 再写一次：systemId 不许变
    const second = P.openPost(dir, { project: 'p', name: 'beta', actorSessionId: MAIN, operationId: OPS('open2') })
    eq(second.ok, true, 'D8 第二次写盘成功')
    eq(readBook(root).systemId, firstSystemId, 'D9 systemId 在多轮读写之后**完全不变**（这是阶段 1 最重要的一条）')
  }

  // ══════════════════════════════════════════ E. 拒绝路径仍然零写盘（不许因为加段而建文件）
  {
    const root = mk()
    const dir = dirOf(root)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'posts.json'), '{ 坏掉的账本', 'utf8')
    const before = hashPosts(root)
    const r = P.openPost(dir, { project: 'p', name: 'x', actorSessionId: MAIN, operationId: OPS('bad') })
    eq(r.ok, false, 'E1 坏账本 ⇒ 拒绝')
    eq(r.zeroWrite, true, 'E2 标零写盘')
    ok(before.equals(hashPosts(root)), 'E3 账本字节未变（ensureIdentity 只在提交前一步，拒绝路径走不到）')
    eq(fs.existsSync(path.join(dir, 'recent-ops.json')), false, 'E4 连 recent-ops.json 都没建')

    // 空目录：拒绝路径不许建 state 目录
    const root2 = mk()
    const emptyDir = dirOf(root2)
    const r2 = P.openPost(emptyDir, { project: 'p', name: 'y', actorSessionId: 'session-nobody', operationId: OPS('nobody') })
    eq(r2.ok, false, 'E5 空账本里无岗 ⇒ 开岗被拒')
    eq(fs.existsSync(path.join(emptyDir, 'posts.json')), false, 'E6 拒绝路径连 posts.json 都不建（阶段 1 没有破坏这条契约）')
  }

  // ══════════════════════════════════════════ F. 兼容性：带三段的老账本照常可读可写
  {
    const root = mk()
    const dir = seed(root)
    // 先正常写一次，让它带上 systemId
    P.openPost(dir, { project: 'p', name: 'c1', actorSessionId: MAIN, operationId: OPS('c1') })
    const withIdentity = readBook(root)
    ok(Boolean(withIdentity.systemId), 'F1 夹具：账本已带 systemId')

    // 再读写多轮：三段不许丢、不许重复生成
    for (let i = 0; i < 3; i += 1) {
      P.openPost(dir, { project: 'p', name: `c${i + 2}`, actorSessionId: MAIN, operationId: OPS(`loop${i}`) })
    }
    const final = readBook(root)
    eq(final.systemId, withIdentity.systemId, 'F2 多轮读写后 systemId 不变')
    eq(final.systemIdCreatedBy, withIdentity.systemIdCreatedBy, 'F3 首次写入者也没被改写')
    eq(Object.keys(final.posts).length, 6, 'F4 岗位数正确（2 个夹具岗 + F1 开的 1 个 + 循环 3 个）')
  }

  // ══════════════════════════════════════════ G. reconcileProjectOfPath（阶段 2 的钩子，今天只产对照）
  {
    const book = {
      systemId: 'sys-1',
      projects: { 'prj-1': { projectId: 'prj-1', name: 'demo', createdAt: 'x', createdBy: 'y', aliases: [] } },
      bindings: {},
      posts: {},
    }
    const noBind = LI.reconcileProjectOfPath(book, 'D:\\proj\\demo', (cwd) => path.basename(cwd).toLowerCase())
    eq(noBind.agree, false, 'G1 没有绑定 ⇒ agree:false（今天 binding 侧算不出东西）')
    eq(noBind.bindingReason, 'no-bindings', 'G2 理由 no-bindings')
    eq(noBind.cwdProject, 'demo', 'G3 cwd 侧照常推出项目名')
    eq(noBind.source, 'cwd', 'G4 **判定来源仍然是 cwd**（阶段 1 不许改变判定）')

    // 加一条精确路径绑定
    const withBinding = {
      ...book,
      bindings: { 'bnd-1': { bindingId: 'bnd-1', projectId: 'prj-1', path: 'd:/proj/demo', pathKind: 'win32', createdAt: 'x', createdBy: 'y', removedAt: null, removedBy: null, reason: null, viaSymlink: false } },
    }
    const agree = LI.reconcileProjectOfPath(withBinding, 'd:/proj/demo', () => 'demo')
    eq(agree.agree, true, 'G5 绑定与 cwd 一致 ⇒ agree:true（这就是阶段 2 要的"差异清单为空"）')
    eq(agree.bindingProject, 'demo', 'G6 绑定侧算出项目名')
    eq(agree.source, 'cwd', 'G7 即便一致，来源字段仍写 cwd（切换是阶段 2 的事）')

    const disagree = LI.reconcileProjectOfPath(withBinding, 'd:/proj/other', () => 'other')
    eq(disagree.agree, false, 'G8 绑定没命中 ⇒ agree:false')
    eq(disagree.bindingReason, 'unbound-path', 'G9 理由 unbound-path（绝不退回目录名）')
  }

  // ══════════════════════════════════════════ H. 零宿主依赖（它必须能进内核）
  {
    const txt = fs.readFileSync(new URL('../lib/core/ledger-identity.js', import.meta.url), 'utf8')
    const specs = [...txt.matchAll(/from '([^']+)'/g)].map((m) => m[1])
    deepEq(specs.sort(), ['node:crypto', './bindings.js'].sort(), 'H1 只依赖 node:crypto 与 ./bindings.js')
    // 只扫**可执行行**：头注释里写"不碰 ctx"是元信息，不是违规。
    const liveCtx = txt.split(/\r?\n/).filter((line) => {
      const s = line.trim()
      if (!s) return false
      if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*') || s.startsWith('*/')) return false
      return /\bctx\b/.test(line)
    })
    deepEq(liveCtx, [], 'H2 可执行代码里一个 ctx 都不许有')
    ok(!txt.includes('process.cwd'), 'H3 不许 process.cwd')
    ok(!txt.includes('process.env'), 'H4 不许 process.env（配置解析不归它）')
  }
} catch (error) {
  fail += 1
  fails.push(`未捕获异常：${error && error.message ? error.message : String(error)}`)
  console.log(`[FAIL] 未捕获异常：${error && error.stack ? error.stack : String(error)}`)
} finally {
  for (const root of roots) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响结论 */
    }
  }
}

console.log(`[ledger-identity] 用例 ${pass + fail} 条，PASS ${pass} / FAIL ${fail}`)
if (fail) {
  console.log('失败项：')
  for (const one of fails) console.log(`  - ${one}`)
}
process.exit(fail ? 1 : 0)
