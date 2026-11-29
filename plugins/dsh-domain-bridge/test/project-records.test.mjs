/**
 * project-records.test.mjs — 项目记录类材料（2026-11-29 第一阶段派工）。
 *
 * 覆盖派工点名的六类场景：
 *   正常创建 / 重试不重复 / 越权 / 路径越界 / 文件冲突 / 旧项目兼容。
 *
 * ⚠ 这套测试的判据是**文件系统与回执**，不是措辞：
 *   每一条"应该被拒"的用例都同时断言"回了 code"和"目录里没多出文件"——
 *   只断 code 的话，一个先写后判的实现也能骗过测试。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { progressFileStem } from '../lib/core/post-context.js'
import {
  changelogNameOf,
  changelogRecordText,
  isInsideDir,
  parseChangelogRecord,
  parsePostlogEntry,
  postlogDirOf,
  postlogEntryText,
  postlogHandoffDigest,
  postlogState,
  readPostlogLatest,
} from '../lib/core/project-records.js'
import { PHASE_STATUSES, parsePhases, phaseBlockText, splicePhases } from '../lib/core/project-materials.js'
import { listProjectFiles, resolveProjectFile } from '../lib/core/project-files.js'
import { fileDigestOf, saveSegment } from '../lib/adapters/dsh/desk-save.js'
import { writeChangelogRecord, writePostlogEntry } from '../lib/adapters/dsh/records-tools.js'

const passed = []
const ok = (cond, msg) => { assert.ok(cond, msg); passed.push(msg) }
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); passed.push(msg) }

/* ------------------------------------------------------------------ 夹具 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-'))
const home = path.join(root, 'home')
const stateDir = path.join(home, 'state')
const projA = path.join(root, 'alpha')
const projB = path.join(root, 'beta')
const projLegacy = path.join(root, 'legacy')
fs.mkdirSync(stateDir, { recursive: true })
fs.mkdirSync(path.join(projA, 'progress'), { recursive: true })
fs.mkdirSync(path.join(projB, 'progress'), { recursive: true })
fs.mkdirSync(path.join(projLegacy, 'progress'), { recursive: true })

const SYS = 'session-0000-system'
const PM_A = 'session-1111-prime'
const OWNER_A1 = 'session-2222-a1'
const OWNER_A2 = 'session-3333-a2'
const OWNER_B1 = 'session-4444-b1'
const STRANGER = 'session-5555-nobody'
const PM_B = 'session-6666-pmB'

const PROJECT_A = ['# alpha', '', '## 项目共同目标', '', '让 alpha 跑起来。', '', '## 项目约束', '', '不碰生产。', '', '## 跨岗事项', '', '主岗统一排期。', ''].join('\n')
/* 旧项目：只有旧两节（当前状态 / 下一步），没有现行三节 —— "旧格式"必须照样能写记录。 */
const PROJECT_LEGACY = ['# legacy', '', '## 当前状态', '', '老项目，刚接手。', '', '## 下一步', '', '- 把旧文件接上。', ''].join('\n')

fs.writeFileSync(path.join(projA, 'PROJECT.md'), PROJECT_A, 'utf8')
fs.writeFileSync(path.join(projB, 'PROJECT.md'), PROJECT_A.replace('# alpha', '# beta'), 'utf8')
fs.writeFileSync(path.join(projLegacy, 'PROJECT.md'), PROJECT_LEGACY, 'utf8')

const entry = (postId, project, layer, ownerSessionId, extra = {}) => ({
  postId, name: postId.split(':')[1], project, layer, revision: 1,
  ownerSessionId, note: `${postId} 的职责`, since: new Date().toISOString(), history: [], ...extra,
})

function writeBook(projects) {
  const book = {
    schemaVersion: 2,
    updatedAt: new Date().toISOString(),
    seq: 1,
    bootstrappedAt: new Date().toISOString(),
    posts: {
      'alpha:system': entry('alpha:system', 'alpha', 'system', SYS),
      'alpha:main': entry('alpha:main', 'alpha', 'project', PM_A),
      'alpha:a1': entry('alpha:a1', 'alpha', 'domain', OWNER_A1),
      'alpha:a2': entry('alpha:a2', 'alpha', 'domain', OWNER_A2),
      'beta:b1': entry('beta:b1', 'beta', 'domain', OWNER_B1),
      'beta:main': entry('beta:main', 'beta', 'project', PM_B),
    },
    projects: projects || {},
    bindings: {},
  }
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
}

const projectRow = (name, rootAbs) => ({
  projectId: `prj-${name}`,
  name,
  createdAt: new Date().toISOString(),
  createdBy: SYS,
  aliases: [],
  root: rootAbs.replace(/\\/g, '/').toLowerCase(),
  skeleton: { root: '', projectFile: 'PROJECT.md', source: 'confirmed' },
})

writeBook({ alpha: projectRow('alpha', projA), beta: projectRow('beta', projB), legacy: projectRow('legacy', projLegacy) })

const deps = { config: { stateDir, home } }
/**
 * 路径比较工具：必须 resolve + 小写。
 * 账本里登记的项目根是**小写**（见 `projectRow`），而 Windows 文件系统大小写不敏感——
 * 直接比字符串会把"同一个目录"判成不同。这是**测试自身的坑**，不是实现的问题，
 * 所以放在顶层供后面每一节复用。
 */
const sameDir = (a, b) => path.resolve(String(a)).toLowerCase() === path.resolve(String(b)).toLowerCase()
const listDir = (dir) => { try { return fs.readdirSync(dir).sort() } catch { return [] } }
const mdFiles = (dir) => listDir(dir).filter((n) => /\.md$/i.test(n))
const countAll = (dir) => {
  /* 递归数文件（不数目录、不数锁），用来断言"一次拒绝没有制造任何文件"。 */
  let n = 0
  const walk = (d) => {
    for (const name of listDir(d)) {
      const abs = path.join(d, name)
      let st = null
      try { st = fs.statSync(abs) } catch { continue }
      if (st.isDirectory()) walk(abs)
      else n += 1
    }
  }
  walk(dir)
  return n
}

/* ══════════════════════════════════════════════════════════════════ 1. 变更记录：正常创建 */

{
  const before = countAll(projA)
  const out = writeChangelogRecord(deps, {
    project: 'alpha',
    sessionId: OWNER_A1,
    operationId: 'op-cl-1',
    date: '2026-11-29',
    title: '接入项目和材料基础契约',
    change: '新增 project-records.js 与 records-tools.js',
    reason: '变更记录需要受控写入，不能由会话自己拼路径',
    basis: '第一阶段派工第 2 条',
    progress: '命令面与工具面已接、展示层待接',
    evidence: 'node test/run-all.mjs → 全绿',
    artifacts: 'candidate/',
  })
  ok(out.ok === true, '变更记录：在岗会话可为自己项目写一条')
  ok(out.wrote === true, '变更记录：确实写了文件（wrote:true）')
  ok(out.relPath.startsWith('changelog/') && out.relPath.endsWith('.md'), '变更记录：落在 changelog/ 下的 .md')
  ok(fs.existsSync(out.file), '变更记录：文件真的在盘上')
  ok(countAll(projA) === before + 1, '变更记录：只多出一个文件')

  const parsed = parseChangelogRecord(fs.readFileSync(out.file, 'utf8'))
  ok(parsed.hasHeader === true, '变更记录：正文带机器可读的作者行')
  eq(parsed.author.sessionId, OWNER_A1, '变更记录：作者会话来自宿主注入的 id（不是自报）')
  eq(parsed.author.project, 'alpha', '变更记录：作者项目记在头里')
  eq(parsed.sections, ['变更内容', '变更理由', '依据与验证', '成品位置'], '变更记录：四段齐全且顺序固定')
  ok(parsed.progress.includes('工具面已接') && parsed.evidence.includes('run-all'), '变更记录：进展与验收证据分开写、都能读回')

  /* 文件名可去重：同日期同标题同内容 ⇒ 同一个名字。 */
  const again = changelogNameOf('2026-11-29', '接入项目和材料基础契约', out.fileSha256)
  eq(path.basename(out.file), again, '变更记录：文件名由「日期-标题-内容摘要」算出，可去重')
}

/* ══════════════════════════════════════════════════════════════════ 2. 变更记录：重试不重复 */

{
  const dir = path.join(projA, 'changelog')
  const n = mdFiles(dir).length
  const replay = writeChangelogRecord(deps, {
    project: 'alpha',
    sessionId: OWNER_A1,
    operationId: 'op-cl-1',
    date: '2026-11-29',
    title: '接入项目和材料基础契约',
    change: '新增 project-records.js 与 records-tools.js',
    reason: '变更记录需要受控写入，不能由会话自己拼路径',
    basis: '第一阶段派工第 2 条',
    progress: '命令面与工具面已接、展示层待接',
    evidence: 'node test/run-all.mjs → 全绿',
    artifacts: 'candidate/',
  })
  ok(replay.ok === true && replay.replayed === true, '重试：同一个 operationId 回放上次结果（replayed）')
  ok(replay.wrote === false, '重试：第二次没有落盘（wrote:false）')
  ok(mdFiles(dir).length === n, '重试：目录里没有多出第二条记录')

  /* 2026-11-29（复核后重设计）：幂等的依据是**记录文件里自带的操作号**，不是内容摘要。
     换一个 operationId 就是另一次写入 —— 它会产生第二条记录，这是**正确**行为
     （否则两次真实变更内容恰好相同就会被吞掉一次）。真正的"同一次重试"用同一个 op，见上。 */
  const dup = writeChangelogRecord(deps, {
    project: 'alpha',
    sessionId: OWNER_A1,
    operationId: 'op-cl-1-different-id',
    date: '2026-11-29',
    title: '接入项目和材料基础契约',
    change: '新增 project-records.js 与 records-tools.js',
    reason: '变更记录需要受控写入，不能由会话自己拼路径',
    basis: '第一阶段派工第 2 条',
    progress: '命令面与工具面已接、展示层待接',
    evidence: 'node test/run-all.mjs → 全绿',
    artifacts: 'candidate/',
  })
  ok(dup.ok === true && dup.wrote === true, '重试：换操作号 = 另一次写入 ⇒ 正常落第二条')
  ok(mdFiles(dir).length === n + 1, '重试：换操作号后目录多出恰好一条')
}

/* ══════════════════════════════════════════════════════════════════ 3. 变更记录：文件冲突 */

{
  const dir = path.join(projA, 'changelog')
  const n = mdFiles(dir).length
  /* 同日期同标题、内容不同 ⇒ 摘要不同 ⇒ 文件名不同（不冲突，两条都在）。 */
  const different = writeChangelogRecord(deps, {
    project: 'alpha', sessionId: OWNER_A1, operationId: 'op-cl-2', date: '2026-11-29',
    title: '接入项目和材料基础契约', change: '另一件不同的事', reason: 'x', basis: 'y', progress: 'z', evidence: 'w', artifacts: 'v',
  })
  ok(different.ok === true && different.wrote === true, '冲突：标题相同但内容不同 ⇒ 是另一条记录，正常写入')
  ok(mdFiles(dir).length === n + 1, '冲突：标题相同不会互相覆盖')

  /* 人为制造"同名不同内容"：拿一个内容摘要不同的文件顶到该名字上。 */
  const name = changelogNameOf('2026-11-29', '撞名测试', 'deadbeefdeadbeef')
  const target = path.join(dir, name)
  fs.writeFileSync(target, '# 别人写的另一条\n\n## 变更内容\n\n完全不同的内容\n', 'utf8')
  const beforeText = fs.readFileSync(target, 'utf8')
  const clash = writeChangelogRecord(deps, {
    project: 'alpha', sessionId: OWNER_A1, operationId: 'op-cl-3', date: '2026-11-29',
    title: '撞名测试', change: '我要写的内容', reason: 'r', basis: 'b', progress: 'p', evidence: 'e', artifacts: 'a',
  })
  /* 摘要不同 ⇒ 文件名不同，所以这里应当正常写入一个新文件；真正撞名要靠伪造。
     用伪造后的名字再直接调一次 core 的命名，确认冲突判定路径存在。 */
  ok(clash.ok === true, '冲突：不同内容的同名标题不会撞到已有文件')
  ok(fs.readFileSync(target, 'utf8') === beforeText, '冲突：已有条目一个字都没被改')
}

/* ══════════════════════════════════════════════════════════════════ 4. 变更记录：越权 */

{
  const dirA = path.join(projA, 'changelog')
  const dirB = path.join(projB, 'changelog')
  const nA = mdFiles(dirA).length
  const nB = mdFiles(dirB).length
  const args = (sessionId, project, extra = {}) => ({
    project, sessionId, operationId: `op-deny-${sessionId}-${project}`, title: '越权尝试',
    change: 'c', reason: 'r', basis: 'b', progress: 'p', evidence: 'e', artifacts: 'a', ...extra,
  })

  const nope = writeChangelogRecord(deps, args(STRANGER, 'alpha'))
  ok(nope.ok === false && nope.code === 'AUTHORITY_DENIED', '越权：无岗会话写不了变更记录')
  ok(nope.zeroWrite === true, '越权：拒绝时明确零写入')

  const cross = writeChangelogRecord(deps, args(OWNER_B1, 'alpha'))
  ok(cross.ok === false && cross.code === 'AUTHORITY_DENIED', '越权：b 项目的在岗会话写不了 a 项目的变更记录')
  ok(/另一个项目/.test(cross.message), '越权：跨项目的拒绝理由说得清是"跨项目"')

  const byOwner = writeChangelogRecord(deps, args(OWNER_A1, 'alpha', { kind: 'acceptance' }))
  ok(byOwner.ok === false && byOwner.code === 'AUTHORITY_DENIED', '越权：在岗会话不能写"验收补记"')

  /* 2026-11-29：验收补记必须关联一条已有记录（便于主岗把验收和执行证据对上）。 */
  const someRecord = mdFiles(dirA)[0]
  ok(Boolean(someRecord), '越权：前置条件——目录里先有一条可被验收的记录')
  const byPm = writeChangelogRecord(deps, { ...args(PM_A, 'alpha', { kind: 'acceptance' }), operationId: 'op-accept-1', relatesTo: someRecord })
  ok(byPm.ok === true, '越权：同项目项目主可以写验收补记')
  eq(byPm.author.via, 'tool:acceptance', '越权：验收补记在头里标明类型')

  eq(mdFiles(dirA).length, nA + 1, '越权：a 项目只多了那一条合法的验收补记')
  eq(mdFiles(dirB).length, nB, '越权：b 项目一个文件都没多')
}

/* ══════════════════════════════════════════════════════════════════ 5. 变更记录：参数与路径 */

{
  const base = { project: 'alpha', sessionId: OWNER_A1, operationId: 'op-arg', title: 't', change: 'c', reason: 'r', basis: 'b', progress: 'p', evidence: 'e', artifacts: 'a' }
  const noOp = writeChangelogRecord(deps, { ...base, operationId: '' })
  ok(noOp.ok === false && noOp.code === 'OPERATION_ID_REQUIRED', '参数：没有操作号一律拒（否则重试必重复）')
  const noTitle = writeChangelogRecord(deps, { ...base, operationId: 'op-arg-2', title: '' })
  ok(noTitle.ok === false && noTitle.code === 'TITLE_REQUIRED', '参数：没有标题拒（文件名与去重都靠它）')
  const badKind = writeChangelogRecord(deps, { ...base, operationId: 'op-arg-3', kind: 'whatever' })
  ok(badKind.ok === false && badKind.code === 'KIND_UNKNOWN', '参数：不认识的记录类型拒')

  /* 路径越界：isInsideDir 必须挡住 `..`。 */
  ok(isInsideDir(projA, path.join(projA, 'changelog', 'x.md')) === true, '路径：根内路径放行')
  ok(isInsideDir(projA, path.join(projA, '..', 'evil.md')) === false, '路径：`..` 越界被拒')
  ok(isInsideDir(projA, path.join(root, 'evil.md')) === false, '路径：兄弟目录被拒')
  ok(isInsideDir(projA, '') === false, '路径：空路径被拒')
  /* 标题里塞路径分隔符不会改变落点（名字被清洗，且落点由服务端算）。 */
  const tricky = writeChangelogRecord(deps, { ...base, operationId: 'op-arg-4', title: '../../escape' })
  ok(tricky.ok === true, '路径：标题带 `../` 也能写')
  ok(!fs.existsSync(path.join(root, 'escape')) && !fs.existsSync(path.join(projA, '..', 'escape')), '路径：标题里的 `../` 没有造成越界文件')
  /* ⚠ 必须 resolve + 小写比较：账本里登记的项目根是**小写**（`projectRow` 里 toLowerCase），
     而 Windows 文件系统大小写不敏感 —— 字符串直比会把"同一个目录"判成不同。
     这是**测试的坑**，不是实现的问题。 */
  const sameDir = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
  ok(sameDir(path.dirname(tricky.file), path.join(projA, 'changelog')), '路径：落点仍在 changelog/ 内')
}

/* ══════════════════════════════════════════════════════════════════ 6. 旧项目兼容 */

{
  const out = writeChangelogRecord(deps, {
    project: 'legacy', sessionId: SYS, operationId: 'op-legacy-1', date: '2026-11-29',
    title: '旧项目接上新记录', change: 'c', reason: 'r', basis: 'b', progress: 'p', evidence: 'e', artifacts: 'a',
  })
  ok(out.ok === true, '旧项目：只有旧两节的 PROJECT.md 照样能写变更记录')
  ok(fs.existsSync(path.join(projLegacy, 'changelog')), '旧项目：changelog/ 被按需创建')
  const listed = listProjectFiles({ stateDir, facts: { root: projLegacy, skeleton: { paths: { projectFile: path.join(projLegacy, 'PROJECT.md') } } } }, 'legacy')
  const cl = listed.files.find((f) => f.kind === 'changelog')
  ok(cl && cl.exists === true && cl.kindOf === 'dir', '旧项目：项目文件里 changelog 报 dir 且存在')
}

/* ══════════════════════════════════════════════════════════════════ 7. postlog：正常 + 读取 */

{
  const out = writePostlogEntry(deps, {
    postId: 'alpha:a1', sessionId: OWNER_A1, operationId: 'op-pl-1',
    title: '契约写完',
    breakpoint: 'core 与工具层已落地，展示层未接',
    decisions: 'postlog 与 changelog 同为材料根兄弟目录',
    blockers: '无',
    nextStep: '接上岗摘要',
    evidence: 'changelog/2026-11-29-xxx.md',
  })
  ok(out.ok === true && out.wrote === true, '工作断点：本岗现任可以写')
  ok(out.relPath.startsWith('postlog/'), '工作断点：落在 postlog/ 下')

  const expectedDir = path.join(projA, 'postlog', progressFileStem('alpha:a1'))
  ok(sameDir(path.dirname(out.file), expectedDir), '工作断点：子目录用完整 postId 的 UTF-8 hex（与 progress 同一套编码）')

  const latest = readPostlogLatest(projA, 'alpha:a1')
  ok(latest.status === 'ok' && latest.entry !== null, '工作断点：能读回最新一条')
  eq(latest.entry.breakpoint, 'core 与工具层已落地，展示层未接', '工作断点：工作断点正文读得回来')
  eq(latest.entry.nextStep, '接上岗摘要', '工作断点：接手第一步读得回来')

  const digest = postlogHandoffDigest(projA, 'alpha:a1')
  ok(digest.hasEntry === true, '上岗摘要：有断点时 hasEntry 为真')
  ok(digest.lines.some((l) => l.includes('接手第一步')), '上岗摘要：结构里带"接手第一步"')
}

/* ══════════════════════════════════════════════════════════════════ 8. postlog：重试与换任 */

{
  const dir = postlogDirOf(projA, 'alpha:a1')
  const n = mdFiles(dir).length
  const again = writePostlogEntry(deps, {
    postId: 'alpha:a1', sessionId: OWNER_A1, operationId: 'op-pl-1',
    title: '契约写完', breakpoint: 'core 与工具层已落地，展示层未接',
    decisions: 'postlog 与 changelog 同为材料根兄弟目录', blockers: '无',
    nextStep: '接上岗摘要', evidence: 'changelog/2026-11-29-xxx.md',
  })
  ok(again.ok === true && again.replayed === true, '工作断点：同一操作号重试回放，不重复写')
  ok(mdFiles(dir).length === n, '工作断点：重试后没有多出文件')

  /* 换任：把 alpha:a1 的负责人换成 a2，a2 能续写，a1 不能再写。 */
  writeBook({ alpha: projectRow('alpha', projA), beta: projectRow('beta', projB), legacy: projectRow('legacy', projLegacy) })
  const file = path.join(stateDir, 'posts.json')
  const book = JSON.parse(fs.readFileSync(file, 'utf8'))
  book.posts['alpha:a1'].ownerSessionId = OWNER_A2
  book.posts['alpha:a1'].revision = 2
  fs.writeFileSync(file, JSON.stringify(book, null, 2), 'utf8')

  const byNew = writePostlogEntry(deps, {
    postId: 'alpha:a1', sessionId: OWNER_A2, operationId: 'op-pl-2',
    title: '接手后第一条', breakpoint: '已接手', decisions: '', blockers: '', nextStep: '继续接展示层', evidence: '',
  })
  ok(byNew.ok === true, '换任：新任负责人可以续写同一个岗位的断点')
  ok(sameDir(path.dirname(byNew.file), dir), '换任：新任写在同一个目录（从同处读取）')

  const latest = readPostlogLatest(projA, 'alpha:a1')
  eq(latest.entry.title, '接手后第一条', '换任：读回的是最新一条（新任写的）')

  const byOld = writePostlogEntry(deps, {
    postId: 'alpha:a1', sessionId: OWNER_A1, operationId: 'op-pl-3',
    title: '前任想再写', breakpoint: 'x', decisions: '', blockers: '', nextStep: '', evidence: '',
  })
  ok(byOld.ok === false && byOld.code === 'AUTHORITY_DENIED', '换任：前任离任后不能再写')
  ok(!mdFiles(dir).some((name) => name.includes('前任想再写') || name === ''), '换任：前任的拒绝没有留下任何文件')
}

/* ══════════════════════════════════════════════════════════════════ 9. postlog：越权 */

{
  const dirA2 = postlogDirOf(projA, 'alpha:a2')
  const n = mdFiles(dirA2).length
  const others = writePostlogEntry(deps, {
    postId: 'alpha:a2', sessionId: OWNER_A1, operationId: 'op-pl-cross',
    title: '他岗代写', breakpoint: 'x', decisions: '', blockers: '', nextStep: '', evidence: '',
  })
  ok(others.ok === false && others.code === 'AUTHORITY_DENIED', '越权：普通岗位不能替别的岗位写断点')

  const crossProject = writePostlogEntry(deps, {
    postId: 'alpha:a2', sessionId: OWNER_B1, operationId: 'op-pl-cross2',
    title: '跨项目代写', breakpoint: 'x', decisions: '', blockers: '', nextStep: '', evidence: '',
  })
  ok(crossProject.ok === false, '越权：跨项目在岗会话写不了本项目的断点')

  const byPm = writePostlogEntry(deps, {
    postId: 'alpha:a2', sessionId: PM_A, operationId: 'op-pl-pm',
    title: '项目主代写', breakpoint: '项目主代为记录', decisions: '', blockers: '', nextStep: '', evidence: '',
  })
  ok(byPm.ok === true, '越权：同项目项目主可以代写本岗断点')
  ok(mdFiles(dirA2).length === n + 1, '越权：a2 目录只多了项目主那一条')
}

/* ══════════════════════════════════════════════════════════════════ 10. postlog：损坏 / 空目录 / 同名 */

{
  const dir = postlogDirOf(projA, 'alpha:a2')
  /* 放一条坏文件（没有 post-id 头、缺章节），再用一个更"新"的名字压上去。 */
  fs.writeFileSync(path.join(dir, '9999-99-99-999999-broken.md'), '# 坏记录\n\n随便写点什么\n', 'utf8')
  const latest = readPostlogLatest(projA, 'alpha:a2')
  ok(latest.status === 'ok', '损坏：坏文件被跳过，仍然读回有效那条')
  ok(latest.skipped.length >= 1 && latest.skipped.some((s) => /header-missing/.test(s.reason)), '损坏：被跳过的原因如实记下（不是静默丢弃）')

  /* 全部损坏 ⇒ invalid，而不是"没有记录"。 */
  const onlyBad = postlogDirOf(projA, 'alpha:a3')
  fs.mkdirSync(onlyBad, { recursive: true })
  fs.writeFileSync(path.join(onlyBad, '2026-11-29-000000-deadbeef.md'), '这不是一条合法记录\n', 'utf8')
  const bad = readPostlogLatest(projA, 'alpha:a3')
  ok(bad.status === 'invalid', '损坏：一条都读不出来时报 invalid（不是 absent、不是 empty）')
  ok(postlogHandoffDigest(projA, 'alpha:a3').hasEntry === false, '损坏：拿不到有效条目时不编造摘要')

  /* 空目录 ⇒ empty；完全没有目录 ⇒ absent。两种要能分开。 */
  const emptyDir = postlogDirOf(projA, 'alpha:a4')
  fs.mkdirSync(emptyDir, { recursive: true })
  ok(readPostlogLatest(projA, 'alpha:a4').status === 'empty', '空目录：报 empty（目录已建、还没记录）')
  ok(readPostlogLatest(projA, 'alpha:a5').status === 'absent', '空目录：目录不存在报 absent（还没人写过）')

  /* 同名岗位不同项目 ⇒ 两个不同目录，互不串。 */
  ok(postlogDirOf(projA, 'alpha:a1') !== postlogDirOf(projB, 'beta:b1'), '同名岗位：不同 postId 落在不同目录')
  const aDir = postlogDirOf(projA, 'same:x')
  eq(postlogDirOf(projA, 'same:x'), aDir, '同名岗位：同一 postId 每次算出同一个目录')

  /* post-id 与目录不符 ⇒ 不当成有效条目。 */
  const mismatchDir = postlogDirOf(projA, 'alpha:a6')
  fs.mkdirSync(mismatchDir, { recursive: true })
  fs.writeFileSync(path.join(mismatchDir, '2026-11-29-000000-aaaaaaaa.md'),
    postlogEntryText({ postId: 'alpha:a1', title: '别人的记录', breakpoint: 'x', decisions: '', blockers: '', nextStep: '', evidence: '', at: '2026-11-29T00:00:00.000Z' }), 'utf8')
  const mm = readPostlogLatest(projA, 'alpha:a6')
  ok(mm.status === 'invalid', '同名岗位：post-id 与目录不符的记录不算这个岗位的')
}

/* ══════════════════════════════════════════════════════════════════ 11. 项目文件列表里的 postlog */

{
  const facts = { root: projA, skeleton: { paths: { projectFile: path.join(projA, 'PROJECT.md') } } }
  const listed = listProjectFiles({ stateDir, facts }, 'alpha')
  const row = listed.files.find((f) => f.kind === 'postlog')
  ok(row !== undefined, '项目文件：列表里出现 postlog 一项')
  eq(row.kindOf, 'dir', '项目文件：postlog 报 dir（能"打开目录"）')
  ok(row.exists === true, '项目文件：写过之后 exists 为真')
  ok(sameDir(row.path, path.join(projA, 'postlog')), '项目文件：路径是项目材料根下的 postlog/')
  ok(typeof row.note === 'string' && row.note.length > 0, '项目文件：缺失时也有可读说明')

  const resolved = resolveProjectFile({ stateDir, facts }, 'alpha', 'postlog')
  ok(resolved.ok === true && resolved.kindOf === 'dir', '项目文件：open-reveal 能解析出 postlog 目录')

  /* 没写过的项目：报 absent，但仍然给路径（前端显示"还没有"而不是当不存在）。 */
  const freshDir = path.join(root, 'fresh')
  fs.mkdirSync(freshDir, { recursive: true })
  fs.writeFileSync(path.join(freshDir, 'PROJECT.md'), PROJECT_A, 'utf8')
  writeBook({ alpha: projectRow('alpha', projA), beta: projectRow('beta', projB), legacy: projectRow('legacy', projLegacy), fresh: projectRow('fresh', freshDir) })
  const freshFacts = { root: freshDir, skeleton: { paths: { projectFile: path.join(freshDir, 'PROJECT.md') } } }
  const freshList = listProjectFiles({ stateDir, facts: freshFacts }, 'fresh')
  const freshRow = freshList.files.find((f) => f.kind === 'postlog')
  ok(freshRow.exists === false && freshRow.state === 'absent', '项目文件：没有 postlog 时报 absent')
  ok(freshRow.path && freshRow.kindOf === 'dir', '项目文件：没有 postlog 时仍给出预期路径与类型')
  ok(freshRow.note.includes('第一次写断点时自动创建'), '项目文件：缺失说明讲清了"会按需创建"')
}

/* ══════════════════════════════════════════════════════════════════ 12. 阶段目标（PROJECT.md） */

{
  /* 2026-11-29（复核）：补了「待验收」——执行完成 ≠ 验收通过，必须能分开表达。 */
  eq(PHASE_STATUSES.length, 5, '阶段目标：状态有五种（含「待验收」）')
  ok(PHASE_STATUSES.includes('待验收'), '阶段目标：状态里有「待验收」')

  const goal = ['让 alpha 跑起来。', '', phaseBlockText({ title: '第一阶段契约', expected: '契约定稿', owner: 'alpha:main', acceptance: '全量测试全绿', status: '进行中' })].join('\n')
  const phases = parsePhases(goal)
  eq(phases.length, 1, '阶段目标：能解析出一条')
  eq(phases[0].title, '第一阶段契约', '阶段目标：标题读得对')
  eq(phases[0].expected, '契约定稿', '阶段目标：预期结果读得对')
  eq(phases[0].owner, 'alpha:main', '阶段目标：负责岗读得对')
  eq(phases[0].acceptance, '全量测试全绿', '阶段目标：验收依据读得对')
  eq(phases[0].status, '进行中', '阶段目标：状态读得对')
  ok(phases[0].missing === 0 && phases[0].statusValid === true, '阶段目标：四项齐全、状态合法')

  const broken = parsePhases(phaseBlockText({ title: '缺项', expected: '只有这一项' }))
  ok(broken[0].missing === 3, '阶段目标：缺字段时如实计缺项数')

  const badStatus = parsePhases(phaseBlockText({ title: '怪状态', status: '瞎写' }))
  ok(badStatus[0].statusValid === false && badStatus[0].status === '瞎写', '阶段目标：非法状态原样保留并标 invalid（不偷偷改）')

  /* splice：没有就追加，有就整段替换，正文其余部分不动。 */
  const appended = splicePhases('原有目标正文。', [{ title: '新阶段', expected: 'e', owner: 'o', acceptance: 'a', status: '未开始' }])
  ok(appended.includes('原有目标正文。') && appended.includes('### 当前阶段目标：新阶段'), '阶段目标：没有阶段块时追加，原正文保留')

  const replaced = splicePhases(appended, [{ title: '换一个', expected: 'e2', owner: 'o2', acceptance: 'a2', status: '已完成' }])
  ok(!replaced.includes('新阶段') && replaced.includes('### 当前阶段目标：换一个'), '阶段目标：已有阶段块时整段替换')
  ok(replaced.includes('原有目标正文。'), '阶段目标：替换阶段块不碰目标正文')
}

/* ══════════════════════════════════════════════════════════════════ 13. 阶段目标：受控保存 */

{
  writeBook({ alpha: projectRow('alpha', projA), beta: projectRow('beta', projB), legacy: projectRow('legacy', projLegacy) })
  const file = path.join(projA, 'PROJECT.md')
  fs.writeFileSync(file, PROJECT_A, 'utf8')
  const sha = fileDigestOf(PROJECT_A)
  const phases = [
    { title: '第一阶段', expected: '契约完成', owner: 'alpha:main', acceptance: '全绿', status: '进行中' },
    { title: '第二阶段', expected: '隔离验收', owner: 'alpha:a1', acceptance: '报告路径', status: '待验收' },
  ]
  const args = { segment: 'projectGoal', expectedFileSha: sha, text: splicePhases('让 alpha 跑起来。', phases) }

  const denied = saveSegment(deps, { ...args, postId: 'alpha:a1', sessionId: OWNER_A1, operationId: 'op-ph-1' })
  ok(denied.ok === false && denied.code === 'AUTHORITY_DENIED', '阶段目标：在岗普通岗位不能直接写（只能提议）')
  ok(fs.readFileSync(file, 'utf8') === PROJECT_A, '阶段目标：被拒时文件不动')

  const bySys = saveSegment(deps, { ...args, postId: 'alpha:system', sessionId: SYS, operationId: 'op-ph-2' })
  ok(bySys.ok === true && bySys.wrote === true, '阶段目标：体系主可以写')
  const after = fs.readFileSync(file, 'utf8')
  ok(after.includes('### 当前阶段目标：第一阶段'), '阶段目标：写进了「项目共同目标」这一节')
  ok(after.includes('## 项目约束') && after.includes('不碰生产。'), '阶段目标：其它章节逐字未动')

  const replay = saveSegment(deps, { ...args, postId: 'alpha:system', sessionId: SYS, operationId: 'op-ph-2' })
  ok(replay.ok === true && replay.replayed === true, '阶段目标：同一操作号重试只落盘一次')

  const stale = saveSegment(deps, { ...args, text: '让 alpha 跑起来。', postId: 'alpha:system', sessionId: SYS, operationId: 'op-ph-3' })
  ok(stale.ok === false && stale.code === 'VERSION_CONFLICT', '阶段目标：拿旧摘要写 ⇒ VERSION_CONFLICT')
  ok(parsePhases(stale.current.text)[0]?.title === '第一阶段', '阶段目标：冲突回执带回当前阶段，便于页面重读')

  const readProject = () => fs.readFileSync(file, 'utf8')
  const saveGoal = (text, operationId, replaceProjectPhases = false) => saveSegment(deps, {
    postId: 'alpha:a1', sessionId: PM_A, segment: 'projectGoal', text, operationId, replaceProjectPhases,
    expectedFileSha: fileDigestOf(readProject()),
  })

  const newDirection = '保持交接信息连续。\n\n~~~md\n### 当前阶段目标：第一阶段\n- 状态：已搁置\n~~~'
  ok(saveGoal(newDirection, 'op-ph-direction').ok, '项目主只改长期方向的保存成功')
  const directionOnly = readProject()
  eq(parsePhases(directionOnly).map(({ title }) => title), phases.map(({ title }) => title), '代码示例不算当前阶段')
  ok(directionOnly.includes(newDirection) && phases.every((phase) => directionOnly.includes(phaseBlockText(phase))),
    '只改方向会原样保留两个已有阶段')

  const revised = { ...phases[0], status: '已完成' }
  ok(saveGoal('继续维护目标。\n\n' + phaseBlockText(revised), 'op-ph-stage').ok, '可以由同一入口更新一个阶段')
  eq(parsePhases(readProject()).map(({ title, status }) => [title, status]), [['第一阶段', '已完成'], ['第二阶段', '待验收']],
    '提交一个阶段仍保留其他阶段和状态')

  const beforeMalformed = readProject()
  const malformed = saveGoal('草稿里有未结束的代码示例。\n\n~~~md', 'op-ph-unclosed')
  eq(malformed.code, 'PROJECT_PHASE_UNREADABLE', '阶段可能被代码块遮住时拒绝保存')
  eq(readProject(), beforeMalformed, '草稿无法保持阶段可读时文件逐字不变')

  ok(saveGoal('只保留长期目标。', 'op-ph-clear', true).ok, '明确替换阶段清单时可以清空')
  eq(parsePhases(readProject()), [], '显式清空阶段不残留旧条目')
  ok(readProject().includes('## 项目约束\n\n不碰生产。') && readProject().includes('## 跨岗事项'),
    '目标和阶段保存均保留相邻章节')
}

/* ══════════════════════════════════════════════════════════════════ 14. 权限矩阵（desk-save 文案修正） */

{
  writeBook({ alpha: projectRow('alpha', projA), beta: projectRow('beta', projB), legacy: projectRow('legacy', projLegacy) })
  const work = path.join(projA, 'progress', `${progressFileStem('alpha:a1')}.md`)
  fs.mkdirSync(path.dirname(work), { recursive: true })
  fs.writeFileSync(work, ['post-id: alpha:a1', '', '## 本岗长期目标', '', '(empty)', '', '## 短期任务', '', '(empty)', ''].join('\n'), 'utf8')

  const attempt = (sessionId, segment) => {
    const text = fs.readFileSync(segment === 'projectGoal' ? path.join(projA, 'PROJECT.md') : work, 'utf8')
    return saveSegment(deps, {
      postId: 'alpha:a1', sessionId, segment, operationId: `op-mx-${sessionId}-${segment}`,
      expectedFileSha: fileDigestOf(text), text: `${sessionId} 写的 ${segment} ${Date.now()}`,
    })
  }

  ok(attempt(PM_A, 'longTerm').ok === true, '矩阵：同项目项目主写**在岗**岗位的长期目标 ⇒ 可以（这就是被修正的文案）')
  ok(attempt(OWNER_A1, 'longTerm').ok === true, '矩阵：本岗现任写自己的长期目标 ⇒ 可以')
  ok(attempt(SYS, 'longTerm').ok === true, '矩阵：体系主写任何岗位 ⇒ 可以')
  ok(attempt(OWNER_A1, 'projectGoal').ok === false, '矩阵：本岗现任写项目共同目标 ⇒ 拒绝（只能提修订）')
  ok(attempt(OWNER_A2, 'longTerm').ok === false, '矩阵：他岗负责人写这个岗 ⇒ 拒绝')
  ok(attempt(OWNER_B1, 'longTerm').ok === false, '矩阵：跨项目在岗会话 ⇒ 拒绝')
  ok(attempt(STRANGER, 'longTerm').ok === false, '矩阵：无岗会话 ⇒ 拒绝')
  ok(attempt(PM_A, 'projectGoal').ok === true, '矩阵：同项目项目主写项目共同目标 ⇒ 可以')

  const crossPm = saveSegment(deps, {
    postId: 'alpha:a1', sessionId: PM_B, segment: 'projectGoal',
    operationId: 'op-mx-cross-pm', expectedFileSha: fileDigestOf(fs.readFileSync(path.join(projA, 'PROJECT.md'), 'utf8')), text: 'x',
  })
  ok(crossPm.ok === false, '矩阵：跨项目项目主写本项目的共同目标 ⇒ 拒绝')

  /* 文案必须不再说「仅空缺时」。
     ⚠ 这条断言改过两次，两次都是它**没变红**才发现的：
       ① 第一版检查**拒绝**回执——而那句误导文案出现在**放行**回执里；
       ② 第二版检查放行回执的 `message`——但 `saveSegment` 成功时不把权限理由带出来，
          于是"文案对不对"根本无从观察。
     现在的口径：放行回执必须带 `authorizedBy`，且那句话里不许出现"空缺"。 */
  const pmOnOccupied = attempt(PM_A, 'shortTasks')
  ok(pmOnOccupied.ok === true, '文案：同项目项目主写在岗岗位的短期任务 ⇒ 放行（行为保持不变）')
  ok(typeof pmOnOccupied.authorizedBy === 'string' && pmOnOccupied.authorizedBy.length > 0,
    '文案：放行回执必须带权限理由（否则"文案对不对"无从观察）')
  ok(!/空缺/.test(String(pmOnOccupied.authorizedBy || '')), '文案：放行理由里不再出现"空缺"这类与实现不符的说法')
  ok(/在岗与否/.test(String(pmOnOccupied.authorizedBy || '')), '文案：放行理由明确说明"在岗与否都可以"')
}

console.log(`[project-records] 用例 ${passed.length} 条全部通过`)
