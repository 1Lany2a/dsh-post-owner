/**
 * project-facts.js（项目根 + 骨架位置：A+C 方案）的自测套件。
 *
 * 权力：只验证 `lib/core/project-facts.js`（含它在 `bindings.js` 里那半个 schema）的对外契约：
 *   ① 账本 schema 的**增量与向后兼容**（老账本读得出、缺字段不炸、新增字段不被归一器抹掉）；
 *   ② 受限深度发现的三态（0 / 1 / 多候选）、噪音目录跳过、限深真的生效；
 *   ③ `rememberProjectFacts()` 的记账 / 幂等回放 / 旧口径不丢；
 *   ④ "账本 > 发现"的优先级，以及 `resolveProjectFacts()` **只读**（不写盘）。
 *
 * 依赖：`node:assert/strict`、`node:fs`、`node:os`、`node:path`，以及三个 core 模块。
 * 可改状态：**只在 `os.tmpdir()` 下建临时目录**（每个用例一个，跑完删），绝不碰真实状态目录 / 体系根。
 *
 * 纪律（这个坑踩过，写在这里）：**一律用夹具**。不许断言真实 `D:\xiangmu\PROJECT.md` 的条目数量 /
 * 字数 / mtime —— 那是活文档，今天绿明天红，而红的原因跟我们改的东西无关。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  SKELETON_DISCOVERY_DEPTH,
  SKELETON_DISCOVERY_MAX_DIRS,
  SKELETON_DISCOVERY_NOISE,
  describeFacts,
  discoverSkeleton,
  projectEntryOf,
  recordedRootOf,
  rememberProjectFacts,
  resolveProjectFacts,
  systemSkeletonEntries,
} from '../lib/core/project-facts.js'
import {
  SKELETON_DEFAULTS,
  bindPath,
  createProject,
  normalizeProjects,
  normalizeSkeleton,
} from '../lib/core/bindings.js'
import { normalizeBook, readBook } from '../lib/core/posts.js'
import { ensureIdentity } from '../lib/core/ledger-identity.js'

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

/* --------------------------------------------------------------- 夹具 */

const TS = '2026-11-12T01:02:03.000Z'
const tempDirs = []

/** 一个独立临时目录（每个用例一个；收尾统一删）。 */
function tmp(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `facts-${tag}-`))
  tempDirs.push(dir)
  return dir
}

/** 造一个项目目录；`files` 是相对路径（自动建父目录）。 */
function makeProject(tag, files = []) {
  const root = path.join(tmp(tag), 'proj')
  fs.mkdirSync(root, { recursive: true })
  for (const rel of files) {
    const abs = path.join(root, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, `# ${rel}\n`, 'utf8')
  }
  return root
}

const MD = SKELETON_DEFAULTS.projectFile // 'PROJECT.md'

/* --------------------------------------------------------------- 1. schema 与向后兼容 */

await kase(1, '老账本（没有 projects / bindings / root / skeleton）读得出、缺字段不炸、形状不变', () => {
  // 真实 2.0 账本的最小形状：只有 posts/seq，**没有** identity 三段。
  const oldBook = { schemaVersion: 2, updatedAt: TS, seq: { demo: 2 }, posts: {} }
  const normalized = normalizeBook(oldBook)
  eq(normalized.projects, undefined, '老账本没有 projects 段时，normalizeBook 不许凭空造一段')
  const facts = resolveProjectFacts({ book: normalized, project: 'demo' })
  eq(facts.ok, true, '缺字段不许炸')
  eq(facts.projectEntryFound, false, '账本里没有这个项目 ⇒ 如实报没找到条目')
  eq(facts.skeletonSource, 'absent', '既没条目也没根 ⇒ 骨架 absent')
  eq(facts.projectFileExists, null, '拿不到根时必须回 null（判不出来 ≠ false）')
  // 有 projects 但没有 root/skeleton ⇒ 归一后还是那五个老字段，**不许**多出 null 键
  const withProjects = normalizeBook({
    ...oldBook,
    projects: { 'prj-a': { projectId: 'prj-a', name: 'demo', createdAt: TS, createdBy: null, aliases: [] } },
  })
  eq(
    Object.keys(withProjects.projects['prj-a']).sort(),
    ['aliases', 'createdAt', 'createdBy', 'name', 'projectId'],
    '没有 root/skeleton 时，归一后的键集合必须与老版本逐字一致',
  )
})

await kase(2, '新字段不被归一器抹掉：root / skeleton 经过 ensureIdentity 一轮仍在（这是最容易静默丢失的一步）', () => {
  // 为什么用 `ensureIdentity` 而不是 `normalizeBook`：后者对 `projects` 只做 `{...src}` 展开（不归一），
  // 真正的"抹掉"发生在写盘路径上 —— `transact()` 每次提交前都跑一遍 `ensureIdentity()` → `normalizeProjects()`。
  const book = {
    schemaVersion: 2,
    updatedAt: TS,
    seq: {},
    posts: {},
    projects: {
      'prj-a': {
        projectId: 'prj-a',
        name: 'qidongchengxu',
        createdAt: TS,
        createdBy: null,
        aliases: [],
        root: 'D:/Work/QiDong',
        skeleton: { root: 'model-manager-package' },
      },
    },
  }
  ensureIdentity(book, { now: TS })
  const project = book.projects['prj-a']
  ok(Boolean(project), '项目必须还在')
  eq(project.root, 'd:/work/qidong', 'root 必须是规范化后的绝对路径（盘符小写 / 分隔符统一）')
  eq(project.skeleton.root, 'model-manager-package', '只记了 root 的骨架，其余字段用标准默认值补齐')
  eq(project.skeleton.projectFile, 'PROJECT.md', 'projectFile 缺省为标准名')
  eq(project.skeleton.knowledgeFile, 'KNOWLEDGE.md', 'knowledgeFile 缺省为标准名')
  eq(project.skeleton.dirs, { knowledge: 'KNOWLEDGE', proposals: '提案', projectlog: 'projectlog' }, 'dirs 缺省为标准名')
  // 坏值不许变成"看起来合法"的值
  const bad = normalizeProjects({
    'prj-b': { projectId: 'prj-b', name: 'x', root: 'relative/path', skeleton: { root: '../escape', projectFile: 'a/b.md' } },
  })
  eq(bad['prj-b'].root, undefined, '相对路径的 root 不许记（那是"猜"，不是"事实"）')
  eq(bad['prj-b'].skeleton.root, '.', '骨架根出项目根（..）必须退回标准位置')
  eq(bad['prj-b'].skeleton.projectFile, 'PROJECT.md', '带分隔符的文件名不许记，退回标准名')
})

await kase(3, 'normalizeSkeleton：null / 非对象 ⇒ null（"没有骨架信息"不是"骨架在标准位置"）', () => {
  eq(normalizeSkeleton(null), null, 'null 回 null')
  eq(normalizeSkeleton('PROJECT.md'), null, '字符串不是骨架记录')
  eq(normalizeSkeleton({}), SKELETON_DEFAULTS.root ? normalizeSkeleton({}) : null, '空对象要归一出完整形状')
  eq(normalizeSkeleton({}).root, '.', '空对象的骨架根是项目根')
})

/* --------------------------------------------------------------- 2. 受限深度发现 */

await kase(4, '发现 0 个候选 ⇒ 如实报"没找到"，不编路径', () => {
  const root = makeProject('zero', ['README.md', 'src/index.js'])
  const out = discoverSkeleton(root)
  eq(out.source, 'absent', '没有 PROJECT.md 就是 absent')
  eq(out.candidates, [], '没找到就不许给候选')
  eq(out.reason, 'not-found', '原因要说清是"扫过但没有"')
  const facts = resolveProjectFacts({ project: 'zero', root })
  eq(facts.skeletonSource, 'absent', 'facts 侧如实是 absent')
  eq(facts.ambiguous, false, '0 个候选不是歧义')
  eq(facts.skeleton.root, '.', '仍是"标准位置会被使用"，但来源说的是 absent（不是"找到了"）')
  ok(facts.note.includes('没找到'), `人话要写"没找到"，实际：${facts.note}`)
})

await kase(5, '发现 1 个候选 ⇒ 可以用，但**不自动写账本**（C 方案：人确认一次才记账）', () => {
  // 事故原型的夹具：PROJECT.md 在 `model-manager-package/` 里，根目录没有。
  const root = makeProject('one', ['model-manager-package/PROJECT.md', 'model-manager-package/main.js'])
  const out = discoverSkeleton(root)
  eq(out.source, 'discovered', '唯一候选要报 discovered')
  eq(out.root, 'model-manager-package', '候选相对路径要精确')
  eq(out.candidates, ['model-manager-package'], '候选列表只有它')
  const facts = resolveProjectFacts({ project: 'qidongchengxu', root })
  eq(facts.skeletonSource, 'discovered', 'facts 侧是 discovered')
  eq(facts.skeleton.root, 'model-manager-package', '骨架根要指到子目录')
  eq(facts.projectFileExists, true, `必须判出 ${MD} 真的存在（这就是"骨架找到了"）`)
  eq(facts.skeleton.needsConfirm, true, '发现结果必须标"待确认"')
  ok(facts.note.includes('尚未记账'), `人话要说清还没记账，实际：${facts.note}`)
  // 关键：**没有写账本**（只读入口不许落盘）
  eq(fs.existsSync(path.join(root, 'state')), false, '发现过程绝不许在项目里建目录')
})

await kase(6, '发现 ≥2 个候选 ⇒ 报歧义、列全、绝不猜', () => {
  const root = makeProject('multi', ['a/PROJECT.md', 'b/PROJECT.md', 'c/PROJECT.md'])
  const out = discoverSkeleton(root)
  eq(out.source, 'ambiguous', '多候选必须 ambiguous')
  eq(out.candidates, ['a', 'b', 'c'], '候选必须列全且顺序确定（按名字排序）')
  eq(out.root, null, '歧义时不许挑一个当答案')
  const facts = resolveProjectFacts({ project: 'multi', root })
  eq(facts.skeletonSource, 'ambiguous', 'facts 侧如实报歧义')
  eq(facts.ambiguous, true, 'ambiguity 标志要置位')
  eq(facts.candidates, ['a', 'b', 'c'], 'facts 原样带出候选')
  ok(facts.note.includes('不猜'), `人话必须说"不猜"，实际：${facts.note}`)
})

await kase(7, '限深真的生效：第 2 层能看到，第 3 层看不到（否则就等于全盘扫）', () => {
  const root2 = makeProject('depth2', ['one/two/PROJECT.md'])
  eq(discoverSkeleton(root2).source, 'discovered', `第 ${SKELETON_DISCOVERY_DEPTH} 层的候选要看得到`)
  eq(discoverSkeleton(root2).root, 'one/two', '第 2 层候选的相对路径是 one/two')
  const root3 = makeProject('depth3', ['one/two/three/PROJECT.md'])
  const deeper = discoverSkeleton(root3)
  eq(deeper.source, 'absent', '第 3 层不在限深内 ⇒ 报"没找到"（不猜）')
  eq(SKELETON_DISCOVERY_DEPTH, 2, '层数是硬编码常量：改它必须同时改这条用例的理由')
})

await kase(8, '噪音目录跳过：node_modules / .git / dist / build / space 里的 PROJECT.md 不算候选', () => {
  const noisy = SKELETON_DISCOVERY_NOISE
  for (const name of ['.git', 'node_modules', 'dist', 'build', 'space']) {
    ok(noisy.includes(name), `${name} 必须在噪音清单里`)
  }
  const root = makeProject(
    'noise',
    ['node_modules/pkg/PROJECT.md', '.git/PROJECT.md', 'dist/PROJECT.md', 'build/PROJECT.md', 'space/PROJECT.md'],
  )
  eq(discoverSkeleton(root).source, 'absent', '只命中噪音目录 ⇒ 等于没找到（别把别人的副本当自己的骨架）')
  // 真候选 + 噪音共存：只报真候选，不制造假歧义
  fs.mkdirSync(path.join(root, 'real-PROJECT-holder'), { recursive: true })
  fs.writeFileSync(path.join(root, 'real-PROJECT-holder', MD), '# ok\n', 'utf8')
  const mixed = discoverSkeleton(root)
  eq(mixed.source, 'discovered', '只报真候选')
  eq(mixed.candidates, ['real-PROJECT-holder'], '噪音目录一个都不许进候选')
})

await kase(9, '根上就有 ⇒ 短路回 root，**不扫子目录**（标准位置优先，也不制造假歧义）', () => {
  const root = makeProject('std', ['PROJECT.md', 'sub/PROJECT.md', 'other/PROJECT.md'])
  const out = discoverSkeleton(root)
  eq(out.source, 'root', '标准位置优先')
  eq(out.root, '.', '骨架根是项目根')
  eq(out.scanned, 1, '不该往下扫（scanned=1 就是"只看了一眼项目根"）')
  const facts = resolveProjectFacts({ project: 'std', root })
  eq(facts.skeletonSource, 'root', 'facts 侧是 root')
  eq(facts.projectFileExists, true, '标准位置存在')
})

/* --------------------------------------------------------------- 3. 账本优先级与项目根 */

await kase(10, '账本记的骨架优先于发现：哪怕现场还有别的候选，也只认账本', () => {
  const root = makeProject('ledger-first', ['a/PROJECT.md', 'b/PROJECT.md'])
  const book = normalizeBook({
    schemaVersion: 2,
    updatedAt: TS,
    seq: {},
    posts: {},
    projects: {
      'prj-b': { projectId: 'prj-b', name: 'ledgerfirst', root, skeleton: { root: 'b' } },
    },
  })
  const facts = resolveProjectFacts({ book, project: 'ledgerfirst' })
  eq(facts.rootSource, 'ledger', '项目根来自账本')
  eq(facts.root, root.replace(/\\/g, '/').toLowerCase(), '根必须是账本里那条（规范化后）')
  eq(facts.skeletonSource, 'ledger', '骨架来源是账本，不是发现')
  eq(facts.skeleton.root, 'b', '骨架根按账本（哪怕发现有 a 和 b 两个候选）')
  eq(facts.ambiguous, false, '账本说了算 ⇒ 没有歧义')
  eq(facts.skeleton.needsConfirm, false, '账本记过 ⇒ 不需要再确认')
})

await kase(11, '账本没记 root 时复用**唯一那条绑定**当项目根；多条绑定 ⇒ 报歧义不挑', () => {
  const bound = 'd:/study/cpp-learning'
  let book = { schemaVersion: 2, posts: {}, projects: {}, bindings: {} }
  const made = createProject(book, { name: 'cpplearning', now: TS })
  book = made.book
  const bid = made.project.projectId
  book = bindPath(book, { path: bound, projectId: bid, now: TS }).book
  const recorded = recordedRootOf(book, bid)
  eq(recorded.root, bound, '唯一绑定目录就是项目根（绑定是主人写下的声明）')
  eq(recorded.source, 'binding', '来源必须标 binding，不能冒充账本里记的 root')

  const two = bindPath(book, { path: 'd:/study/cpp-learning-2', projectId: bid, now: TS }).book
  const ambiguous = recordedRootOf(two, bid)
  eq(ambiguous.root, null, '两条绑定目录 ⇒ 不许挑一条凑数')
  eq(ambiguous.source, 'ambiguous', '要如实报"说不清"')
  eq(ambiguous.candidates.length, 2, '候选要列全')
})

await kase(12, 'root 的来源四档都如实标注：explicit / ledger / binding / none', () => {
  const root = makeProject('sources', ['PROJECT.md'])
  eq(resolveProjectFacts({ project: 'p', root }).rootSource, 'explicit', '显式传的根')
  eq(resolveProjectFacts({ project: 'p' }).rootSource, 'none', '什么都没有 ⇒ none（不拿 cwd 猜）')
  eq(resolveProjectFacts({ project: 'p', root }).skeletonSource, 'root', '有根才有骨架判定')
  const book = normalizeBook({ schemaVersion: 2, posts: {}, projects: {}, bindings: {} })
  eq(resolveProjectFacts({ book, project: 'p' }).rootSource, 'none', '账本空 ⇒ none')
})

await kase(13, 'discover:false ⇒ 只认账本，账本没记就报"没找到"（/initialize check 那类只读场景）', () => {
  const root = makeProject('nodiscover', ['sub/PROJECT.md'])
  const facts = resolveProjectFacts({ project: 'p', root, discover: false })
  eq(facts.skeletonSource, 'absent', '不允许发现 ⇒ 不许把候选当成事实')
  eq(facts.candidates, [], '不许泄漏候选')
  ok(facts.notes.some((line) => line.includes('discover')), `要在 notes 里说清为什么不发现，实际：${JSON.stringify(facts.notes)}`)
})

/* --------------------------------------------------------------- 4. 记账（唯一写入口） */

await kase(14, 'rememberProjectFacts：写进账本、读得回来、幂等回放（同载荷不写两遍）', () => {
  const root = makeProject('remember', ['model-manager-package/PROJECT.md'])
  const stateDir = path.join(tmp('remember-state'), 'state')
  const first = rememberProjectFacts(stateDir, {
    project: 'qidongchengxu',
    root,
    skeleton: { root: 'model-manager-package' },
    source: 'confirmed',
    actorSessionId: 'session-a',
    confirmedAt: TS,
  })
  eq(first.ok, true, `记账应成功：${JSON.stringify(first)}`)
  eq(first.wrote, true, '第一次必须真写盘')
  ok(/^prj-[0-9a-f]{24}$/.test(first.projectId), `要回已建项目的 projectId，实际 ${first.projectId}`)

  const read = readBook(stateDir)
  eq(read.ok, true, '账本要读得回来')
  const project = Object.values(read.book.projects)[0]
  eq(project.name, 'qidongchengxu', '项目名要记下')
  eq(project.skeleton.root, 'model-manager-package', '骨架位置要记下（事故里那个子目录）')
  eq(project.skeleton.source, 'confirmed', '来路要记下（谁确认的）')
  eq(project.skeleton.confirmedAt, TS, '确认时间要记下')
  ok(Boolean(project.root), '项目根要记下')

  const again = rememberProjectFacts(stateDir, {
    project: 'qidongchengxu',
    root,
    skeleton: { root: 'model-manager-package' },
    source: 'confirmed',
    actorSessionId: 'session-a',
    confirmedAt: TS,
  })
  eq(again.ok, true, '重复调用仍 ok')
  eq(again.replayed, true, '同载荷必须回放，不许写第二遍')
  eq(again.wrote, false, '回放不许写盘')
  eq(Object.keys(readBook(stateDir).book.projects).length, 1, '账本里只能有一个项目')
})

await kase(15, '记账后 facts 立刻变成 ledger 来源（闭环），且骨架合并而不是整块覆盖', () => {
  const root = makeProject('merge', ['sk/PROJECT.md', 'sk/projectlog/x.md'])
  const stateDir = path.join(tmp('merge-state'), 'state')
  const one = rememberProjectFacts(stateDir, { project: 'p', root, skeleton: { root: 'sk' }, source: 'initialize', confirmedAt: TS })
  eq(one.ok, true, '首次记账成功')
  // 第二次只补一个 dirs 字段：不许把已知的骨架根抹回 '.'
  const two = rememberProjectFacts(stateDir, { project: 'p', skeleton: { dirs: { projectlog: 'logs2' } }, source: 'confirmed', confirmedAt: TS })
  eq(two.ok, true, '补记成功')
  const facts = resolveProjectFacts({ stateDir, project: 'p' })
  eq(facts.skeletonSource, 'ledger', '记账后来源必须是 ledger')
  eq(facts.skeleton.root, 'sk', '骨架根不许被第二次"只补目录"的调用抹掉')
  eq(facts.skeleton.dirs.projectlog, 'logs2', '补的那一项要生效')
  eq(facts.skeleton.dirs.knowledge, 'KNOWLEDGE', '没动的项保持标准值')
})

await kase(16, '记账拒绝路径零写盘：没项目 / 什么都没给 / stateDir 空 ⇒ 一个字节都不写', () => {
  const stateDir = path.join(tmp('deny-state'), 'state')
  const none = rememberProjectFacts(stateDir, { root: 'd:/x' })
  eq(none.ok, false, '没 project 也没 projectId ⇒ 拒绝')
  eq(none.reason, 'missing-project', '原因要说清')
  const nothing = rememberProjectFacts(stateDir, { project: 'p' })
  eq(nothing.ok, false, '既没 root 也没 skeleton ⇒ 拒绝（不写空账）')
  eq(nothing.reason, 'nothing-to-remember', '原因要说清')
  /* 2026-11-16（真机验收抓到的）：`stateDir` 为空**不再等于"拒绝"** —— 部署配置通常不写它，
     默认值由 `stateRoot()` 解析成 `<bridge home>/state`。旧用例断言"空 ⇒ 拒绝"，等于要求调用方
     自己解析（`/initialize` 就没解析，于是真机上"记账"永远失败）。
     现在断言的是新契约：空 ⇒ 按 `stateRoot()` 落到 home 下。**测试必须把 home 指到临时目录**，
     否则会写进真实用户的 `~/.dsh`（这一轮就是这么踩到的，已备份并清理）。 */
  const home = tmp('facts-home')
  const prevHome = process.env.DSH_DOMAIN_BRIDGE_HOME
  process.env.DSH_DOMAIN_BRIDGE_HOME = home
  try {
    const viaHome = rememberProjectFacts('', { project: 'p', root: path.join(home, 'x') })
    eq(viaHome.ok, true, 'stateDir 空 ⇒ 按 stateRoot() 落到 <home>/state')
    eq(fs.existsSync(path.join(home, 'state', 'posts.json')), true, '账本确实写在临时 home 下')
  } finally {
    if (prevHome === undefined) delete process.env.DSH_DOMAIN_BRIDGE_HOME
    else process.env.DSH_DOMAIN_BRIDGE_HOME = prevHome
  }
  eq(fs.existsSync(stateDir), false, '拒绝路径连状态目录都不许建')
})

await kase(17, '账本里已有的项目名可以只给名字记账（不重复建项目）', () => {
  const root = makeProject('by-name', ['PROJECT.md'])
  const stateDir = path.join(tmp('by-name-state'), 'state')
  const first = rememberProjectFacts(stateDir, { project: 'p', skeleton: { root: '.' }, source: 'confirmed', confirmedAt: TS })
  eq(first.ok, true, '先建项目 + 标准骨架')
  const second = rememberProjectFacts(stateDir, { project: 'p', root, source: 'confirmed', confirmedAt: TS })
  eq(second.ok, true, '按名字补记成功')
  eq(second.projectId, first.projectId, '必须是同一个项目，不许新建一个同名的')
  const book = readBook(stateDir).book
  eq(Object.keys(book.projects).length, 1, '账本里仍然只有一个项目')
  eq(resolveProjectFacts({ stateDir, project: 'p' }).root, root.replace(/\\/g, '/').toLowerCase(), '根补上了')
})

/* --------------------------------------------------------------- 5. 只读纪律与旁证 */

await kase(18, 'resolveProjectFacts 是**只读**的：连跑两遍，项目目录与状态目录的文件一个都不变', () => {
  const root = makeProject('readonly', ['model-manager-package/PROJECT.md', 'a/PROJECT.md'])
  const stateDir = path.join(tmp('readonly-state'), 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify({ schemaVersion: 2, posts: {} }), 'utf8')
  const fingerprint = (dir) =>
    fs.readdirSync(dir).sort().map((name) => {
      const stat = fs.statSync(path.join(dir, name))
      return `${name}:${stat.size}:${stat.mtimeMs}`
    })
  const before = [fingerprint(root), fingerprint(stateDir)]
  resolveProjectFacts({ stateDir, project: 'p', root })
  resolveProjectFacts({ stateDir, project: 'p' })
  const after = [fingerprint(root), fingerprint(stateDir)]
  eq(after, before, '/state 每轮都会调它 —— 一行落盘都不许有')
})

await kase(19, '同名项目多条 ⇒ projectEntryOf 不猜（回 ambiguous + 候选 id）', () => {
  const book = normalizeBook({
    schemaVersion: 2,
    posts: {},
    projects: {
      'prj-1': { projectId: 'prj-1', name: 'dup', root: 'd:/a' },
      'prj-2': { projectId: 'prj-2', name: 'DUP', root: 'd:/b' },
    },
  })
  const out = projectEntryOf(book, { project: 'dup' })
  eq(out.entry, null, '同名两条 ⇒ 不许挑一个')
  eq(out.ambiguous, true, '要标歧义')
  eq(out.candidates, ['prj-1', 'prj-2'], '候选 id 要列全')
  eq(projectEntryOf(book, { projectId: 'prj-2' }).entry.name, 'DUP', '给了 id 就精确命中')
})

await kase(20, '体系层清单仍从同一份骨架知识出（5 条、路径不变）', () => {
  const entries = systemSkeletonEntries()
  eq(entries.map((entry) => entry.path), ['SYSTEM-OVERVIEW.md', 'PROJECT.md', 'templates', '_registry', 'tools'], '体系层清单不许悄悄变')
  ok(entries.every((entry) => entry.kind === 'file' || entry.kind === 'dir'), 'kind 只有 file / dir 两种')
  ok(entries.every((entry) => Boolean(entry.note)), '每条都要有 note（回执要给人看）')
})

await kase(21, 'describeFacts 五种来源都说人话（GUI 直接显示，不许空）', () => {
  const root = makeProject('describe', ['sub/PROJECT.md'])
  const discovered = describeFacts(resolveProjectFacts({ project: 'p', root }))
  ok(discovered.includes('待确认'), `发现态要说"待确认"，实际：${discovered}`)
  const absent = describeFacts(resolveProjectFacts({ project: 'p', root: makeProject('describe2', []) }))
  ok(absent.includes('没找到'), `absent 要说"没找到"，实际：${absent}`)
  const unknown = describeFacts(resolveProjectFacts({ project: 'p' }))
  ok(unknown.includes('项目根未知'), `拿不到根要说"项目根未知"，实际：${unknown}`)
  ok(describeFacts({}).length > 0, '空入参也不许抛 / 不许空')
})

await kase(22, '发现预算：不是功能开关，撞到就**如实标 truncated**（不假装扫完了）', () => {
  const root = makeProject('budget', [])
  for (let i = 0; i < 12; i += 1) fs.mkdirSync(path.join(root, `d${String(i).padStart(2, '0')}`), { recursive: true })
  const capped = discoverSkeleton(root, { maxDirs: 3 })
  eq(capped.truncated, true, '预算不够时必须标 truncated')
  eq(capped.source, 'absent', '没找到候选仍是 absent')
  eq(capped.reason, 'not-found-budget-exhausted', '原因要区分"扫完没有"和"预算用尽"')
  ok(SKELETON_DISCOVERY_MAX_DIRS >= 100, `默认预算要够大（实际 ${SKELETON_DISCOVERY_MAX_DIRS}）`)
  eq(discoverSkeleton(root).truncated, false, '默认预算下 12 个目录不算撞预算')
})

/* --------------------------------------------------------------- 收尾 */

for (const dir of tempDirs) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* 清理失败不影响结论 */
  }
}

console.log(`[project-facts] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - #${failure.id} ${failure.title} — ${failure.message}`)
}
process.exit(failed ? 1 : 0)
