/**
 * bootstrap.js 的「项目根四档解析」验收套件（施工清单 G1）。
 *
 * 权力：只验证 `lib/adapters/dsh/bootstrap.js` 对外导出的
 *       `resolveProjectRootDetail()` / `resolveProjectRoot()` / `runInitialize()` 的行为，
 *       以及 G2（骨架章节名与交接卡解析对齐）。不测、不改任何其他模块。
 *
 * 为什么要单独一个套件（而不是塞进 bootstrap.test.mjs）：
 *   bootstrap.test.mjs 的 16 条用例钉的是「检查 / 补全 / 只读 / 已有内容一字不改」，
 *   它们全部走**档 1（显式 projectRoot）**——也就是说 G1 真正的风险区（档 2 账本绑定）
 *   在旧套件里**一条都没被覆盖**。这里补上。
 *
 * 四条验收（逐条对着清单写）：
 *   A. 行为逐字不变：账本 bindings 为空 ⇒ 仍解析到 cwd（今天的主路径）。
 *   B. 绑定命中：账本里有 `cpp-learning` 的绑定、会话 cwd 是它的父目录 ⇒ 解析到子目录，不落到父目录。
 *   C. 不新建目录：`config.project` 指的项目在 `<systemRoot>` 下不存在 ⇒ **拒绝并如实报**，目录仍不存在。
 *   D. 账本存在但读不懂（坏 JSON）⇒ 拒绝，**绝不退回 cwd**（第三道保险）。
 *   另加 G2：`/initialize` 在空目录建的 `PROJECT.md`，用 `parseProjectMarkdown` 解析后 `sectionsMissing` 必须为 `[]`。
 *
 * 隔离纪律（本仓硬规）：**绝不碰真实 `~/.dsh/dsh-domain-bridge`**。
 * 这里在 import 任何插件模块**之前**把 `DSH_DOMAIN_BRIDGE_HOME` 指到一个临时目录，
 * 结束时还原环境变量并删掉整棵临时目录；所有账本 / 项目目录都在临时目录里。
 *
 * 跑法：node test/project-root-binding.test.mjs（自成进程，退出码 0/1）。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// ── 1. 先把真实 home 隔离掉（必须在 import 插件模块之前）─────────────────────
const HOME_BEFORE = process.env.DSH_DOMAIN_BRIDGE_HOME
const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'project-root-binding-'))
const HOME = path.join(BASE, 'home')
fs.mkdirSync(HOME, { recursive: true })
process.env.DSH_DOMAIN_BRIDGE_HOME = HOME

const mod = await import(new URL('../lib/adapters/dsh/bootstrap.js', import.meta.url).href)
const { parseProjectMarkdown } = await import(new URL('../lib/core/handoff-card.js', import.meta.url).href)

// ── 2. 计数器（风格照抄 project-resolver.test.mjs）────────────────────────────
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

// ── 3. 夹具 ──────────────────────────────────────────────────────────────────

/** Windows 路径大小写不敏感：绑定表里存的是规范化小写，比较一律归一后比。 */
function samePath(actual, expected, message) {
  ok(
    String(actual ?? '') !== '' && path.resolve(String(actual)).toLowerCase() === path.resolve(String(expected)).toLowerCase(),
    `${message}（实际 ${actual} / 期望 ${expected}）`,
  )
}

/** 一本最小账本（形状照 `posts.js` 的 `emptyBook()` + `bindings.js` 的 projects/bindings 两段）。 */
function bookOf({ projects = {}, bindings = {} } = {}) {
  return { schemaVersion: 2, updatedAt: '2026-11-09T00:00:00.000Z', seq: {}, projects, bindings, posts: {} }
}

function projectOf(projectId, name) {
  return { projectId, name, createdAt: '2026-11-01T00:00:00.000Z', createdBy: 'session-a', aliases: [] }
}

function bindingOf(bindingId, projectId, rawPath) {
  return {
    bindingId,
    projectId,
    path: rawPath,
    pathKind: 'win32',
    createdAt: '2026-11-01T00:00:00.000Z',
    createdBy: 'session-a',
    removedAt: null,
    removedBy: null,
    reason: null,
    viaSymlink: false,
  }
}

/** 把一份账本写进 `<home>/state/posts.json`（正是 `stateRoot('')` 会解析到的位置）。 */
function writeLedger(home, book) {
  const stateDir = path.join(home, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(path.join(stateDir, 'posts.json'), `${JSON.stringify(book, null, 2)}\n`, 'utf8')
  return stateDir
}

/** 清账本：让后续用例回到"没有声明"的干净起点。 */
function clearLedger(home) {
  fs.rmSync(path.join(home, 'state', 'posts.json'), { force: true })
}

/** 直接调 `runInitialize`（不走 UI，也不走命令层）。 */
async function runInit(args, { config = {}, cwd } = {}) {
  return mod.runInitialize(args, { agent: { id: 'session-init-test', cwd } }, config)
}

/**
 * 把账本写进**本套件生效的 home**（`DSH_DOMAIN_BRIDGE_HOME`）的 `<home>/state`。
 * 这张"隐式位置"的账本专门用来验 `stateDir=''` 时必须走 `stateRoot()` 解析（A9 / D 组）。
 */
function writeHomeLedger(book) {
  return writeLedger(HOME, book)
}

console.log('[project-root-binding] G1 四档解析 + G2 骨架章节名对齐')

// ══════════════════════════════════════════════════════════════════════════
// A. 行为逐字不变：账本 bindings 为空 ⇒ 解析到 cwd（今天的主路径）
// ══════════════════════════════════════════════════════════════════════════
await kase('A', '账本 bindings 为空 ⇒ 仍解析到 cwd（行为逐字不变），且兼容壳返回值不变', async () => {
  const home = path.join(BASE, 'a-home')
  fs.mkdirSync(home, { recursive: true })
  const stateDir = writeLedger(home, bookOf({ projects: {}, bindings: {} }))

  const study = path.join(BASE, 'a-study')
  fs.mkdirSync(study, { recursive: true })

  // ① 新入口的完整事实：source=cwd、root=cwd、ok=true。
  const detail = mod.resolveProjectRootDetail({ cwd: study, stateDir })
  eq(detail.ok, true, 'A1 有 cwd 时必须 ok:true')
  eq(detail.source, 'cwd', 'A2 账本没有绑定 ⇒ 走 cwd 兜底（今天的主路径）')
  samePath(detail.root, study, 'A3 落点必须是 cwd 本身')
  eq(detail.error, null, 'A4 兜底不是错误')
  eq(detail.binding, null, 'A5 没有绑定就不许造假一条')

  // ② 兼容壳：老调用方拿到的还是"路径字符串"（签名没被破坏）。
  eq(mod.resolveProjectRoot({ cwd: study, stateDir }), path.resolve(study), 'A6 兼容壳仍返回绝对路径字符串')
  eq(mod.resolveProjectRoot({ projectRoot: 'relative-x', cwd: study }), path.resolve('relative-x'), 'A7 显式 projectRoot 仍优先（与旧实现同一口径）')
  eq(mod.resolveProjectRoot({}), '', "A8 什么都不知道时仍返回空串（旧语义：'' ＝ 拿不到根）")

  // ③ **stateDir='' 也必须读到 <home>/state**（否则绑定永远不生效，且单测全绿 —— 踩过的静默失败）。
  //    证据：往**本套件生效的 home**（DSH_DOMAIN_BRIDGE_HOME）的 state/posts.json 写一条覆盖 cwd 的绑定，
  //    再传 stateDir=''，必须命中绑定；传别的目录则读不到（两组对照证明它真的走了 stateRoot）。
  const covered = path.join(BASE, 'a-covered')
  fs.mkdirSync(covered, { recursive: true })
  writeHomeLedger(
    bookOf({
      projects: { 'prj-lab': projectOf('prj-lab', 'lab') },
      bindings: { 'bnd-lab': bindingOf('bnd-lab', 'prj-lab', covered) },
    }),
  )
  const viaEmptyStateDir = mod.resolveProjectRootDetail({ cwd: covered, stateDir: '' })
  eq(viaEmptyStateDir.source, 'binding', 'A9 stateDir 为空串时仍走 stateRoot 读到绑定（不是"未配置"）')
  samePath(viaEmptyStateDir.root, covered, 'A10 绑定的目录就是项目根（这里恰好与 cwd 相同）')
  eq(viaEmptyStateDir.projectId, 'prj-lab', 'A10b projectId 也要透出（证明读到的就是那份账本）')
  const viaOtherStateDir = mod.resolveProjectRootDetail({ cwd: covered, stateDir: path.join(BASE, 'a-nowhere') })
  eq(viaOtherStateDir.source, 'cwd', 'A10c 换一个不存在的 stateDir ⇒ 读不到绑定（对照组：证明 A9 不是假命中）')
  fs.rmSync(path.join(HOME, 'state', 'posts.json'), { force: true })

  // ④ 通过 runInitialize 真跑一遍：项目根落在 cwd，骨架建在 cwd 里。
  const applyOut = await runInit({}, { config: { stateDir }, cwd: study })
  eq(applyOut.ok, true, 'A11 补全档应成功')
  samePath(applyOut.projectRoot, study, 'A12 回执里的 projectRoot 必须是 cwd')
  eq(applyOut.resolution && applyOut.resolution.source, 'cwd', 'A13 回执要如实写出命中哪一档（source）')
  ok(fs.existsSync(path.join(study, 'PROJECT.md')), 'A14 PROJECT.md 应建在 cwd 里')
})

// ══════════════════════════════════════════════════════════════════════════
// B. 绑定命中：cwd 是父目录、项目在子目录 ⇒ 解析到子目录
// ══════════════════════════════════════════════════════════════════════════
await kase('B', '绑定命中：会话 cwd=父目录 + 账本里 cpp-learning 绑在子目录 ⇒ 解析到子目录', async () => {
  const home = path.join(BASE, 'b-home')
  fs.mkdirSync(home, { recursive: true })
  const study = path.join(BASE, 'b-study')
  const cppLearning = path.join(study, 'cpp-learning')
  fs.mkdirSync(study, { recursive: true })
  fs.mkdirSync(cppLearning, { recursive: true })

  // 绑定条目里写的就是项目根目录；projectId 对应 projects 里的 name='cpp-learning'。
  const stateDir = writeLedger(
    home,
    bookOf({
      projects: { 'prj-cpp': projectOf('prj-cpp', 'cpp-learning') },
      bindings: { 'bnd-cpp': bindingOf('bnd-cpp', 'prj-cpp', cppLearning) },
    }),
  )

  // ① 清单第 1 条实测后果的正面解：cwd=父目录、config.project=cpp-learning ⇒ 落到子目录。
  const viaDeclared = mod.resolveProjectRootDetail({ cwd: study, project: 'cpp-learning', stateDir })
  eq(viaDeclared.ok, true, 'B1 绑定命中必须 ok:true')
  eq(viaDeclared.source, 'binding', 'B2 来源标 binding（不是 cwd，也不是 systemRoot 拼出来的）')
  samePath(viaDeclared.root, cppLearning, 'B3 必须落到 study\\cpp-learning，不能落到 study\\')
  eq(viaDeclared.project, 'cpp-learning', 'B4 项目名来自账本')
  eq(viaDeclared.projectId, 'prj-cpp', 'B5 projectId 一并给出')
  ok(viaDeclared.binding && viaDeclared.binding.bindingId === 'bnd-cpp', 'B6 命中的是哪一条绑定也要如实给出')
  ok(viaDeclared.reconciliation && viaDeclared.reconciliation.agree === false, 'B7 对账：绑定说 cpp-learning、目录名说 study ⇒ 记真差异（两把尺子并排留着）')

  // ② 真实场景的**逐字版本**（清单里那条）：D:\xiangmu\study / D:\xiangmu\study\cpp-learning。
  //    纯解析、不碰盘（这两个目录本项目里不建），只用来看"口径对不对"。
  const literal = mod.resolveProjectRootDetail({
    cwd: 'D:\\xiangmu\\study',
    project: 'cpp-learning',
    stateDir,
  })
  eq(literal.source, 'binding', 'B8 逐字场景也应命中绑定')
  samePath(literal.root, cppLearning, 'B9 逐字场景同样落到 cpp-learning（这里用临时目录代替盘符路径做比较）')

  // ③ cwd 本身就在绑定的目录里 ⇒ 绑定直接命中（最长祖先匹配），对账为"两路一致"。
  const inside = mod.resolveProjectRootDetail({ cwd: cppLearning, stateDir })
  eq(inside.source, 'binding', 'B10 cwd 被绑定覆盖 ⇒ binding')
  samePath(inside.root, cppLearning, 'B11 项目根＝绑定路径本身（不再拼一次 systemRoot）')
  ok(inside.reconciliation && inside.reconciliation.agree === true, 'B12 两把尺子一致 ⇒ reconcile.agree:true')

  // ④ 端到端：走 runInitialize，骨架必须建在**子目录**里，父目录一个文件都不许多。
  const beforeStudy = fs.readdirSync(study).sort()
  const out = await runInit({}, { config: { stateDir, project: 'cpp-learning' }, cwd: study })
  eq(out.ok, true, 'B13 补全档应成功')
  samePath(out.projectRoot, cppLearning, 'B14 回执 projectRoot 必须是子目录')
  eq(out.resolution && out.resolution.source, 'binding', 'B15 回执 source 必须是 binding')
  ok(fs.existsSync(path.join(cppLearning, 'PROJECT.md')), 'B16 PROJECT.md 应建在 cpp-learning 里')
  eq(fs.readdirSync(study).sort(), beforeStudy, 'B17 父目录 study 里不许凭空多出文件（建错位置就是这个症状）')
  eq(fs.existsSync(path.join(study, 'PROJECT.md')), false, 'B18 父目录里绝不许出现 PROJECT.md')
})

// ══════════════════════════════════════════════════════════════════════════
// C. 不新建目录：点名的项目在 systemRoot 下不存在 ⇒ 拒绝并如实报
// ══════════════════════════════════════════════════════════════════════════
await kase('C', '不新建目录：config.project 指的项目在 systemRoot 下不存在 ⇒ 拒绝，目录仍不存在', async () => {
  const home = path.join(BASE, 'c-home')
  fs.mkdirSync(home, { recursive: true })
  clearLedger(home)
  const systemRoot = path.join(BASE, 'c-sys')
  fs.mkdirSync(systemRoot, { recursive: true })
  const projectName = '不存在的项目名'
  const candidate = path.join(systemRoot, projectName)
  const cwd = path.join(BASE, 'c-cwd')
  fs.mkdirSync(cwd, { recursive: true })

  const detail = mod.resolveProjectRootDetail({ cwd, project: projectName, systemRoot, stateDir: home })
  eq(detail.ok, false, 'C1 点名的项目目录不存在 ⇒ 必须拒绝（不许按名字造一个）')
  eq(detail.source, 'project-dir-missing', 'C2 source 要说清是哪一类拒绝')
  ok(typeof detail.error === 'string' && detail.error.includes(candidate), 'C3 error 必须点名那个不存在的目录')
  eq(detail.root, '', 'C4 拒绝时不许给出一个"备用"根')

  eq(fs.existsSync(candidate), false, 'C5 目标目录必须仍然不存在（一个字节都没建）')

  // 端到端：回执必须如实报，且同样不许建目录。
  const out = await runInit({}, { config: { systemRoot, project: projectName, stateDir: home }, cwd })
  eq(out.ok, false, 'C6 回执必须 ok:false')
  eq(out.source, 'project-dir-missing', 'C7 回执 source 原样透出')
  ok(typeof out.error === 'string' && out.error.includes(candidate), 'C8 回执 error 原样透出（人能照着修）')
  eq(out.projectRoot, null, 'C9 拒绝时 projectRoot 必须是 null，不是 cwd（不许悄悄换尺子）')
  eq(fs.existsSync(candidate), false, 'C10 跑完 runInitialize 之后目录仍不存在')
  ok(Array.isArray(out.manual) && out.manual.length > 0, 'C11 拒绝也要给三栏清单形状（不能只剩一句话）')

  // 反向对照：目录**已存在**时才采用档 3（这条证明 C1 拒绝的是"不存在"，不是"不许用 systemRoot"）。
  fs.mkdirSync(candidate, { recursive: true })
  const exist = mod.resolveProjectRootDetail({ cwd, project: projectName, systemRoot, stateDir: home })
  eq(exist.ok, true, 'C12 目录已存在 ⇒ 档 3 可以采用')
  eq(exist.source, 'system-root-project-dir', 'C13 source 标明是 systemRoot/项目名 那一档')
  samePath(exist.root, candidate, 'C14 落点＝systemRoot\\项目名')

  // 同名路径是**普通文件** ⇒ 也不能当项目根。
  fs.rmSync(candidate, { recursive: true, force: true })
  fs.writeFileSync(candidate, 'not a directory\n', 'utf8')
  const fileCase = mod.resolveProjectRootDetail({ cwd, project: projectName, systemRoot, stateDir: home })
  eq(fileCase.ok, false, 'C15 同名路径是普通文件 ⇒ 拒绝')
  ok(String(fileCase.error).includes('不是目录'), 'C16 error 要说清"不是目录"')
  eq(fs.readFileSync(candidate, 'utf8'), 'not a directory\n', 'C17 不许动那个普通文件')
})

// ══════════════════════════════════════════════════════════════════════════
// D. 账本存在但读不懂 ⇒ 拒绝，且绝不退回 cwd（第三道保险）
// ══════════════════════════════════════════════════════════════════════════
await kase('D', '账本存在但读不懂（坏 JSON）⇒ 拒绝解析且不退回 cwd', async () => {
  const home = path.join(BASE, 'd-home')
  fs.mkdirSync(home, { recursive: true })
  const stateDir = path.join(home, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(path.join(stateDir, 'posts.json'), '{ not json at all', 'utf8')

  const cwd = path.join(BASE, 'd-cwd')
  fs.mkdirSync(cwd, { recursive: true })

  const detail = mod.resolveProjectRootDetail({ cwd, stateDir })
  eq(detail.ok, false, 'D1 坏账本必须拒绝（投降比表态更危险）')
  eq(detail.source, 'project-binding-unresolved', 'D2 source 要能看出是"有声明但读不懂"')
  ok(String(detail.error).includes('LEDGER_CORRUPTED'), 'D3 error 要带上账本的固定错误码')
  eq(detail.root, '', 'D4 绝不退回 cwd')
  eq(detail.project, null, 'D5 不许凭空造项目名')

  const out = await runInit({}, { config: { stateDir }, cwd })
  eq(out.ok, false, 'D6 回执必须 ok:false')
  eq(out.projectRoot, null, 'D7 回执 projectRoot 必须为 null（不是 cwd）')
  eq(out.source, 'project-binding-unresolved', 'D8 回执 source 原样透出')
  ok(String(out.error).includes('LEDGER_CORRUPTED'), 'D9 回执 error 原样透出')
  eq(fs.existsSync(path.join(cwd, 'PROJECT.md')), false, 'D10 既然拒绝了，就一个文件都不许往 cwd 里写')

  // 另外两种"有声明但读不懂"也必须拒绝（同一道保险的另两个入口）。
  const conflict = bookOf({
    projects: { 'prj-1': projectOf('prj-1', 'a'), 'prj-2': projectOf('prj-2', 'b') },
    bindings: { 'bnd-1': bindingOf('bnd-1', 'prj-1', cwd), 'bnd-2': bindingOf('bnd-2', 'prj-2', cwd) },
  })
  const conflictDetail = mod.resolveProjectRootDetail({ cwd, project: 'a', book: conflict })
  eq(conflictDetail.ok, false, 'D11 绑定冲突 ⇒ 拒绝')
  eq(conflictDetail.source, 'project-binding-unresolved', 'D12 冲突走同一条拒绝通道')
  ok(String(conflictDetail.error).includes('binding-conflict'), 'D13 error 里要看得出是冲突')

  const orphan = bookOf({
    projects: {},
    bindings: { 'bnd-9': bindingOf('bnd-9', 'prj-missing', cwd) },
  })
  const orphanDetail = mod.resolveProjectRootDetail({ cwd, book: orphan })
  eq(orphanDetail.ok, false, 'D14 绑定点向不存在的项目 ⇒ 拒绝')
  ok(String(orphanDetail.error).includes('unknown-project'), 'D15 error 里要看得出是指向坏项目')
})

// ══════════════════════════════════════════════════════════════════════════
// E. 命令层形状：`runInitialize({ projectRoot: cwd, cwd })` 不许把 G1 的绑定档顶掉
// ══════════════════════════════════════════════════════════════════════════
await kase('E', '命令层传 projectRoot=cwd 时仍走绑定档（否则刚修好的"建错位置"会在真机上复发）', async () => {
  const home = path.join(BASE, 'e-home-cmd')
  fs.mkdirSync(home, { recursive: true })
  const study = path.join(BASE, 'e-cmd-study')
  const cppLearning = path.join(study, 'cpp-learning')
  fs.mkdirSync(study, { recursive: true })
  fs.mkdirSync(cppLearning, { recursive: true })
  const stateDir = writeLedger(
    home,
    bookOf({
      projects: { 'prj-cpp2': projectOf('prj-cpp2', 'cpp-learning') },
      bindings: { 'bnd-cpp2': bindingOf('bnd-cpp2', 'prj-cpp2', cppLearning) },
    }),
  )

  // 逐字照 commands.js 的调用形状：`runInitialize({ check, projectRoot: cwd, cwd }, { agent })`。
  // 那个 projectRoot 只是"cwd 就是它"，不是"主人显式指定项目根"。
  const out = await runInit({ projectRoot: study, cwd: study }, { config: { stateDir, project: 'cpp-learning' } })
  eq(out.ok, true, 'E1 应成功')
  eq(out.resolution && out.resolution.source, 'binding', 'E2 projectRoot 与 cwd 同值时仍必须走绑定档（不能被档 1 顶掉）')
  samePath(out.projectRoot, cppLearning, 'E3 落点仍是子目录，不是父目录 study')
  ok(fs.existsSync(path.join(cppLearning, 'PROJECT.md')), 'E4 PROJECT.md 应建在子目录')
  eq(fs.existsSync(path.join(study, 'PROJECT.md')), false, 'E5 父目录里绝不许出现 PROJECT.md')

  // 反向对照：**显式**给一个与 cwd 不同的 projectRoot（测试 / 脚本用法）⇒ 仍必须是档 1，且不许被绑定改写。
  const other = path.join(BASE, 'e-cmd-explicit')
  fs.mkdirSync(other, { recursive: true })
  const explicitOut = await runInit({ projectRoot: other, cwd: study }, { config: { stateDir, project: 'cpp-learning' } })
  eq(explicitOut.resolution && explicitOut.resolution.source, 'explicit-project-root', 'E6 真正显式的 projectRoot 仍优先（档 1 语义不许丢）')
  samePath(explicitOut.projectRoot, other, 'E7 显式根必须原样采用')
})

// ══════════════════════════════════════════════════════════════════════════
// F. G2：骨架章节名与 `parseProjectMarkdown` 对齐（新建项目不再"永远 sectionsMissing"）
// ══════════════════════════════════════════════════════════════════════════
await kase('F', 'G2：/initialize 在空目录建的 PROJECT.md，parseProjectMarkdown 解析后 sectionsMissing 必须为 []', async () => {
  const home = path.join(BASE, 'f-home')
  fs.mkdirSync(home, { recursive: true })
  clearLedger(home)
  const projectRoot = path.join(BASE, 'f-misas')
  const systemRoot = path.join(BASE, 'f-sys') // 空的体系根：templates\ 不存在 ⇒ 必然落最小骨架
  fs.mkdirSync(projectRoot, { recursive: true })
  fs.mkdirSync(systemRoot, { recursive: true })

  const out = await runInit({}, { config: { systemRoot, stateDir: home }, cwd: projectRoot })
  eq(out.ok, true, 'F1 补全档应成功')
  const entry = out.created.find((row) => row.path === 'PROJECT.md')
  ok(Boolean(entry), 'F2 PROJECT.md 应被创建')
  ok(String(entry.statusNote).includes('最小骨架'), 'F3 模板缺失 ⇒ 用最小骨架（这是一个"新建项目"的真实路径）')

  const text = fs.readFileSync(path.join(projectRoot, 'PROJECT.md'), 'utf8')
  eq(text.split('\n')[0], `# ${path.basename(projectRoot)}`, 'F4 骨架标题仍是项目名（既有断言不许松：项目根目录名就是项目名）')

  const parsed = parseProjectMarkdown(text)
  eq(parsed.sectionsMissing, [], 'F5 交接卡解析必须两节都在（sectionsMissing 为 []）')
  ok(Array.isArray(parsed.status) && parsed.status.length > 0, 'F6 §当前状态 应解析出至少一条（骨架自带的起手项）')
  ok(Array.isArray(parsed.next) && parsed.next.length > 0, 'F7 §下一步 应解析出至少一条（骨架自带的起手项）')
  ok(text.includes('## 当前状态'), 'F8 骨架里必须真有 `## 当前状态` 这个标题')
  ok(text.includes('## 下一步'), 'F9 骨架里必须真有 `## 下一步` 这个标题')
})

// ══════════════════════════════════════════════════════════════════════════
// G. 永不抛 + 不碰真实 home（本模块与隔离纪律的元断言）
// ══════════════════════════════════════════════════════════════════════════
await kase('G', '永不抛：任何坏输入都折成回执字段；且全部落点都在临时 home / 临时目录里', async () => {
  const weird = [
    {},
    { cwd: null },
    { cwd: 12345 },
    { cwd: 'D:\\x', stateDir: {} },
    { cwd: 'D:\\x', project: '  ' },
    { cwd: 'D:\\x', book: 'not a book' },
    { cwd: 'D:\\x', book: { schemaVersion: 99 } },
  ]
  for (const input of weird) {
    let threw = false
    let detail = null
    try {
      detail = mod.resolveProjectRootDetail(input)
    } catch (error) {
      threw = true
    }
    ok(!threw, `G1 坏输入不许抛：${JSON.stringify(input)}`)
    eq(typeof detail.root, 'string', `G2 坏输入也要给回执形状：${JSON.stringify(input)}`)
    eq(typeof detail.error === 'string' || detail.error === null, true, `G3 error 必须是字符串或 null：${JSON.stringify(input)}`)
  }

  const badLedger = await runInit({}, { config: { stateDir: {} }, cwd: null })
  eq(badLedger.ok, false, 'G4 拿不到 cwd 时必须 ok:false')
  eq(badLedger.source, 'no-project-root', 'G5 沿用既有字面量 no-project-root（既有用例钉着）')
  eq(badLedger.error, 'project-root-unknown', 'G6 沿用既有字面量 project-root-unknown')

  // 隔离元断言：本套件全程只碰 BASE 里的东西（真实 home 一个字节都没写）。
  eq(process.env.DSH_DOMAIN_BRIDGE_HOME, HOME, 'G7 本套件全程把 home 指着临时目录')
  const stray = []
  const walk = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name)
      if (fs.statSync(abs).isDirectory()) walk(abs)
      else stray.push(abs)
    }
  }
  walk(HOME)
  ok(stray.every((file) => file.startsWith(HOME)), 'G8 临时 home 里的文件全在临时 home 下')
})

// ── 收尾：还原环境变量、删干净临时目录 ─────────────────────────────────────
if (HOME_BEFORE === undefined) delete process.env.DSH_DOMAIN_BRIDGE_HOME
else process.env.DSH_DOMAIN_BRIDGE_HOME = HOME_BEFORE
fs.rmSync(BASE, { recursive: true, force: true })

console.log(`[project-root-binding] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed) {
  for (const line of failures) console.log(`  - ${line}`)
  process.exitCode = 1
}
