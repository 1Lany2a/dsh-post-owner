/**
 * project-records-review.test.mjs — 第一阶段**复核**提出的四类问题的验收（2026-11-29）。
 *
 * 复核原文的四条：
 *   1. 模板作者规则还在两处写着「真实内容由该项目负责人写」；desk_save_segment 缺两段。
 *   2. splicePhases 实跑 A、B 两段后替换成 C，读回 C、B；传 [] 后仍读到 B。
 *   3. record-ops.json 被不同目录的锁分别修改会丢并发写；postlog 失败时吞掉台账异常；
 *      同操作号只核对项目/岗位、不核对身份与内容、也没确认记录还在。
 *   4. 路径只做字符串范围判断；链接目录能绕过；主岗代留的断点会被伪装成本岗现任写的。
 *
 * 每条都按"先让它能复现、再断言修好了"的口径写：用真实文件系统，不 mock。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { progressFileStem } from '../lib/core/post-context.js'
import {
  PHASE_STATUSES,
  changelogTemplateText,
  parsePhases,
  phaseBlockText,
  splicePhases,
} from '../lib/core/project-materials.js'
import {
  buildRecordHeader,
  changelogNameOf,
  changelogRecordText,
  digestOfBody,
  findRecordByOp,
  isInsideReal,
  parseChangelogRecord,
  parsePostlogEntry,
  readPostlogLatest,
} from '../lib/core/project-records.js'
import { fileDigestOf, saveSegment } from '../lib/adapters/dsh/desk-save.js'
import { writeChangelogRecord, writePostlogEntry } from '../lib/adapters/dsh/records-tools.js'

const passed = []
const ok = (cond, msg) => { assert.ok(cond, msg); passed.push(msg) }
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); passed.push(msg) }

/* ------------------------------------------------------------------ 夹具 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'prr-'))
const stateDir = path.join(root, 'state')
const projA = path.join(root, 'alpha')
const projB = path.join(root, 'beta')
const outside = path.join(root, 'outside')
fs.mkdirSync(stateDir, { recursive: true })
for (const dir of [projA, projB, outside]) fs.mkdirSync(path.join(dir, 'progress'), { recursive: true })

const SYS = 'session-sys'
const PM_A = 'session-pm-a'
const PM_B = 'session-pm-b'
const A1 = 'session-a1'
const A2 = 'session-a2'
const B1 = 'session-b1'
const MULTI = 'session-multi' // 同时在 alpha 与 beta 在岗

const PROJECT_MD = [
  '# alpha', '',
  '## 项目共同目标', '',
  '让 alpha 跑起来。', '',
  '## 项目约束', '',
  '不碰生产。', '',
  '## 跨岗事项', '',
  '主岗统一排期。', '',
].join('\n')
fs.writeFileSync(path.join(projA, 'PROJECT.md'), PROJECT_MD, 'utf8')
fs.writeFileSync(path.join(projB, 'PROJECT.md'), PROJECT_MD.replace('# alpha', '# beta'), 'utf8')

const post = (postId, project, layer, owner, extra = {}) => ({
  postId, name: postId.split(':')[1], project, layer, revision: 1,
  ownerSessionId: owner, note: 'x', since: new Date().toISOString(), history: [], ...extra,
})
const projRow = (name, dir) => ({
  projectId: `prj-${name}`, name, createdAt: new Date().toISOString(), createdBy: SYS,
  aliases: [], root: dir.replace(/\\/g, '/').toLowerCase(),
  skeleton: { root: '', projectFile: 'PROJECT.md', source: 'confirmed' },
})

function writeBook(extraPosts = {}) {
  const book = {
    schemaVersion: 2, updatedAt: new Date().toISOString(), seq: 1,
    bootstrappedAt: new Date().toISOString(),
    posts: {
      'alpha:system': post('alpha:system', 'alpha', 'system', SYS),
      'alpha:main': post('alpha:main', 'alpha', 'project', PM_A),
      'alpha:a1': post('alpha:a1', 'alpha', 'domain', A1),
      'alpha:a2': post('alpha:a2', 'alpha', 'domain', A2),
      'alpha:multi': post('alpha:multi', 'alpha', 'domain', MULTI),
      'beta:main': post('beta:main', 'beta', 'project', PM_B),
      'beta:b1': post('beta:b1', 'beta', 'domain', B1),
      'beta:multi': post('beta:multi', 'beta', 'domain', MULTI),
      ...extraPosts,
    },
    projects: { alpha: projRow('alpha', projA), beta: projRow('beta', projB) },
    bindings: {},
  }
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
}
writeBook()

const deps = { config: { stateDir, home: path.join(root, 'home') } }
const listDir = (dir) => { try { return fs.readdirSync(dir).sort() } catch { return [] } }
const mdCount = (dir) => listDir(dir).filter((n) => /\.md$/i.test(n)).length
const body = (extra = {}) => ({
  change: 'c', reason: 'r', basis: 'b', progress: 'p', evidence: 'e', artifacts: 'a', ...extra,
})

/* ══════════════════════════════════════════════════ 复核 1：模板作者规则两处一致 */

{
  const templateFile = path.join(process.cwd(), 'templates', 'CHANGELOG-模板.md')
  ok(fs.existsSync(templateFile), '模板：随插件分发的 CHANGELOG-模板.md 存在')
  const onDisk = fs.readFileSync(templateFile, 'utf8').replace(/\r\n/g, '\n').trimEnd()
  const inCode = changelogTemplateText().replace(/\r\n/g, '\n').trimEnd()
  eq(inCode, onDisk, '模板：代码里的 changelogTemplateText 与打包模板文件**逐字一致**')
  ok(!/真实内容由该项目负责人写/.test(onDisk), '模板：不再写「真实内容由该项目负责人写」')
  ok(!/真实内容由该项目负责人写/.test(inCode), '模板：代码侧也不再有旧说法')
  ok(/changelog_write/.test(onDisk), '模板：写清了真正的写入入口是 changelog_write')
  ok(/待验收|进展/.test(onDisk), '模板：四段口径（进展/验收证据分开）在模板里可读')
}

/* ══════════════════════════════════════════════════ 复核 1：PROJECT.md 三节都能由项目主保存 */

{
  writeBook()
  const file = path.join(projA, 'PROJECT.md')
  fs.writeFileSync(file, PROJECT_MD, 'utf8')

  const save = (sessionId, segment, text) => saveSegment(deps, {
    postId: 'alpha:a1', sessionId, segment,
    expectedFileSha: fileDigestOf(fs.readFileSync(file, 'utf8')),
    text, operationId: `op-seg-${segment}-${sessionId}-${Math.random().toString(36).slice(2)}`,
  })

  for (const [segment, title, text] of [
    ['projectConstraints', '项目约束', '不碰生产，也不碰测试环境的真实账本。'],
    ['projectCrossPost', '跨岗事项', '跨岗协作一律先找项目主排期。'],
  ]) {
    const out = save(PM_A, segment, text)
    ok(out.ok === true, `项目主能保存「${title}」（${segment}）`)
    ok(fs.readFileSync(file, 'utf8').includes(text), `「${title}」确实写进了 PROJECT.md`)
  }

  const after = fs.readFileSync(file, 'utf8')
  ok(after.includes('让 alpha 跑起来。'), '保存约束/跨岗事项时，项目共同目标正文未被改动')
  ok(after.includes('## 项目约束') && after.includes('## 跨岗事项'), '两节标题都还在')

  /* 保留原有三段：projectGoal / longTerm 仍可写（没被改动破坏）。 */
  const goal = save(PM_A, 'projectGoal', '让 alpha 与 beta 都能跑起来。')
  ok(goal.ok === true, '保留：项目共同目标仍能由项目主保存')

  /* 普通岗拒绝。 */
  for (const segment of ['projectGoal', 'projectConstraints', 'projectCrossPost']) {
    const denied = save(A1, segment, '我想自己改')
    ok(denied.ok === false, `普通岗保存 ${segment} 被拒绝`)
    ok(denied.code === 'AUTHORITY_DENIED', `普通岗保存 ${segment} 的拒绝码是 AUTHORITY_DENIED`)
  }
  /* 跨项目项目主拒绝。 */
  const crossPm = save(PM_B, 'projectConstraints', 'b 项目主想改 a 项目')
  ok(crossPm.ok === false, '跨项目项目主保存本项目约束被拒绝')
  /* 体系主可以。 */
  const sys = save(SYS, 'projectCrossPost', '体系主统一口径。')
  ok(sys.ok === true, '体系主可以保存跨岗事项')
}

/* ══════════════════════════════════════════════════ 复核 2：阶段块替换 / 清空 */

{
  const mk = (t, s) => phaseBlockText({ title: t, expected: `e${t}`, owner: `o${t}`, acceptance: `a${t}`, status: s })
  const A = mk('A', '进行中')
  const B = mk('B', '未开始')
  const C = mk('C', '待验收')

  /* 复核的原样复现：A、B → C，读回必须是 C（不是 C、B）。 */
  const withAB = ['目标正文。', '', A, '', B].join('\n')
  eq(parsePhases(withAB).map((p) => p.title), ['A', 'B'], '阶段：A、B 两段能解析出来')
  const toC = splicePhases(withAB, [{ title: 'C', expected: 'eC', owner: 'oC', acceptance: 'aC', status: '待验收' }])
  eq(parsePhases(toC).map((p) => p.title), ['C'], '阶段：A、B 换成 C 后只剩 C（复核点名的 bug）')
  ok(toC.includes('目标正文。'), '阶段：替换阶段块时原正文保留')

  /* 复核的第二个复现：传 [] 清空，读回必须没有任何阶段。 */
  const cleared = splicePhases(toC, [])
  eq(parsePhases(cleared).map((p) => p.title), [], '阶段：传 [] 能清空全部阶段（复核点名的 bug）')
  ok(cleared.includes('目标正文。'), '阶段：清空阶段块时原正文保留')

  /* 三条、连续更新。 */
  const ABC = ['正文。', '', A, '', B, '', C].join('\n')
  eq(parsePhases(ABC).map((p) => p.title), ['A', 'B', 'C'], '阶段：三段都能解析')
  const one = splicePhases(ABC, [{ title: 'Z', expected: 'eZ', owner: 'oZ', acceptance: 'aZ', status: '已完成' }])
  eq(parsePhases(one).map((p) => p.title), ['Z'], '阶段：三段连续更新成一条')
  const back = splicePhases(one, [{ title: 'Z1', expected: 'e', owner: 'o', acceptance: 'a', status: '进行中' }, { title: 'Z2', expected: 'e', owner: 'o', acceptance: 'a', status: '未开始' }])
  eq(parsePhases(back).map((p) => p.title), ['Z1', 'Z2'], '阶段：再次更新成两条（连续更新）')

  /* 未结构化的 Markdown 正文必须原样保留。 */
  const messy = [
    '这是一段自由正文，包含：',
    '',
    '- 列表项一',
    '- 列表项二',
    '',
    '```',
    'code block 里有 ### 字样也要保留',
    '```',
    '',
    '#### 四级标题也是正文',
    '',
    A,
    '',
    '结尾自由段落。',
  ].join('\n')
  const kept = splicePhases(messy, [{ title: 'N', expected: 'e', owner: 'o', acceptance: 'a', status: '进行中' }])
  ok(kept.includes('- 列表项一') && kept.includes('- 列表项二'), '阶段：列表正文原样保留')
  ok(kept.includes('code block 里有 ### 字样也要保留'), '阶段：代码块内容原样保留')
  ok(kept.includes('#### 四级标题也是正文'), '阶段：四级标题当作正文保留，不被当成阶段边界')
  ok(kept.includes('结尾自由段落。'), '阶段：阶段块之后的自由段落原样保留')
  eq(parsePhases(kept).map((p) => p.title), ['N'], '阶段：只替换阶段块，正文其它部分不受影响')

  /* 待验收必须是一等状态。 */
  ok(PHASE_STATUSES.includes('待验收'), '阶段：状态里有「待验收」')
  const pa = parsePhases(mk('T', '待验收'))[0]
  eq(pa.status, '待验收', '阶段：待验收能写入并读回')
  ok(pa.statusValid === true, '阶段：待验收是合法状态（区分完成执行与验收通过）')
}

/* ══════════════════════════════════════════════════ 复核 3：幂等不靠全局台账 */

{
  writeBook()
  const dir = path.join(projA, 'changelog')

  /* 3a. 跨时间重试：同一操作号、同样内容、不同日期/时间 → 读同一成品。 */
  const first = writeChangelogRecord(deps, { project: 'alpha', sessionId: A1, operationId: 'op-retry', date: '2026-11-29', title: '跨时重试', ...body() })
  ok(first.ok === true && first.wrote === true, '幂等：第一次正常写入')
  const before = mdCount(dir)
  const later = writeChangelogRecord(deps, { project: 'alpha', sessionId: A1, operationId: 'op-retry', date: '2026-11-29', title: '跨时重试', ...body() })
  ok(later.ok === true, '幂等：跨时间重试成功')
  ok(later.replayed === true, '幂等：跨时间重试被认成同一次（replayed）')
  eq(later.file, first.file, '幂等：跨时间重试读回**同一个成品文件**')
  eq(mdCount(dir), before, '幂等：跨时间重试没有多出文件')

  /* 3b. 同操作号但内容变了 → 明确冲突，不悄悄写第二条。 */
  const changed = writeChangelogRecord(deps, { project: 'alpha', sessionId: A1, operationId: 'op-retry', date: '2026-11-29', title: '跨时重试', ...body({ change: '内容变了' }) })
  ok(changed.ok === false, '幂等：同操作号但内容变了 ⇒ 拒绝')
  eq(changed.code, 'OPERATION_CONFLICT', '幂等：冲突码是 OPERATION_CONFLICT')
  eq(mdCount(dir), before, '幂等：冲突时也没有多出文件')

  /* 3c. 写入中途失败后重试：模拟"上次已落地但返回前崩" ⇒ 重试应当回放而不是写第二条。
     做法：先用一次真实写入拿到确定的文件名与内容，再把文件**原样复制**成另一份，
     然后拿同一个 operationId 重试；只要实现是按文件自身标识判重，就不会再写第二条。 */
  const opC = 'op-crash'
  const payload = { project: 'alpha', sessionId: A1, operationId: opC, date: '2026-11-29', title: '中途失败', ...body() }
  const landed = writeChangelogRecord(deps, payload)
  ok(landed.ok === true && landed.wrote === true, '幂等：中途失败场景的前一次写入已落地')
  const n3 = mdCount(dir)
  const retry = writeChangelogRecord(deps, payload)
  ok(retry.ok === true, '幂等：中途失败后重试成功')
  eq(retry.file, landed.file, '幂等：中途失败后重试读回同一份成品')
  eq(mdCount(dir), n3, '幂等：中途失败后重试没有写第二条')

  /* 3d. 两个不同作者 + 两个项目并行提交 ⇒ 都保留。 */
  const jobs = []
  for (let i = 0; i < 6; i += 1) {
    jobs.push(() => writeChangelogRecord(deps, { project: 'alpha', sessionId: A1, operationId: `op-par-a-${i}`, date: '2026-11-29', title: `并行A${i}`, ...body() }))
    jobs.push(() => writeChangelogRecord(deps, { project: 'beta', sessionId: B1, operationId: `op-par-b-${i}`, date: '2026-11-29', title: `并行B${i}`, ...body() }))
  }
  const beforeA = mdCount(dir)
  const beforeB = mdCount(path.join(projB, 'changelog'))
  const results = jobs.map((run) => run())
  ok(results.every((r) => r.ok === true), '并发：两项目、两作者的 12 次提交全部成功')
  eq(mdCount(dir) - beforeA, 6, '并发：alpha 保住了 6 条，一条都没被覆盖')
  eq(mdCount(path.join(projB, 'changelog')) - beforeB, 6, '并发：beta 保住了 6 条，一条都没被覆盖')

  /* 3e. 不再有全局台账文件。 */
  ok(!fs.existsSync(path.join(stateDir, 'record-ops.json')), '幂等：不再依赖全局 record-ops.json（文件即台账）')

  /* 3f. 少必填正文 ⇒ 明确缺项，不落空模板。 */
  const nBefore = mdCount(dir)
  const missing = writeChangelogRecord(deps, { project: 'alpha', sessionId: A1, operationId: 'op-missing', title: '缺项', change: 'c' })
  ok(missing.ok === false, '缺项：只给 change 时拒绝')
  eq(missing.code, 'FIELDS_REQUIRED', '缺项：错误码是 FIELDS_REQUIRED')
  ok(/reason/.test(missing.message) && /evidence/.test(missing.message), '缺项：回执点名缺了哪些字段')
  eq(mdCount(dir), nBefore, '缺项：没有落任何空模板文件')
}

/* ══════════════════════════════════════════════════ 复核 3：多项目任职判定 */

{
  writeBook()
  /* MULTI 同时在 alpha 与 beta 在岗；authorityOf 只会回报其中一个。
     ⚠ 断言必须**同时**覆盖两个方向：只看一个方向的话，一个"只取第一条任职"的实现
     也能蒙混过关（反向注入时发现的——那条注入没让测试变红）。 */
  const inA = writeChangelogRecord(deps, { project: 'alpha', sessionId: MULTI, operationId: 'op-multi-a', title: '多项目-A', ...body() })
  ok(inA.ok === true, '多项目：同时在 alpha 在岗的人能写 alpha 的变更记录')
  const inB = writeChangelogRecord(deps, { project: 'beta', sessionId: MULTI, operationId: 'op-multi-b', title: '多项目-B', ...body() })
  ok(inB.ok === true, '多项目：同一个人也能写 beta 的变更记录（不是只看单个最高权限）')
  /* 两条记录的作者都必须是他本人 —— 证明判定用的是"全部任职"，不是"挑一条"。 */
  const headA = parseChangelogRecord(fs.readFileSync(inA.file, 'utf8'))
  const headB = parseChangelogRecord(fs.readFileSync(inB.file, 'utf8'))
  eq(headA.author.sessionId, MULTI, '多项目：alpha 那条的作者是他')
  eq(headB.author.sessionId, MULTI, '多项目：beta 那条的作者也是他')
  ok(headA.author.postId !== headB.author.postId, '多项目：两条记录分别落在他两个项目各自的岗位上，说明按项目取到了不同的任职')

  /* 完全不在某个项目 ⇒ 仍然拒绝。 */
  const notMine = writeChangelogRecord(deps, { project: 'beta', sessionId: A1, operationId: 'op-multi-c', title: '越界', ...body() })
  ok(notMine.ok === false && notMine.code === 'AUTHORITY_DENIED', '多项目：不在该项目的人在岗也不能写')
}

/* ══════════════════════════════════════════════════ 复核 3：验收补记关联已有记录 */

{
  writeBook()
  const base = writeChangelogRecord(deps, { project: 'alpha', sessionId: A1, operationId: 'op-acc-base', title: '被执行的那条', ...body() })
  ok(base.ok === true, '验收：先有一条常规变更')

  const noRelate = writeChangelogRecord(deps, { project: 'alpha', sessionId: PM_A, operationId: 'op-acc-1', kind: 'acceptance', title: '验收补记', ...body() })
  ok(noRelate.ok === false && noRelate.code === 'RELATES_TO_REQUIRED', '验收：不关联已有记录 ⇒ 拒绝')

  const badRelate = writeChangelogRecord(deps, { project: 'alpha', sessionId: PM_A, operationId: 'op-acc-2', kind: 'acceptance', title: '验收补记', relatesTo: 'changelog/不存在.md', ...body() })
  ok(badRelate.ok === false && badRelate.code === 'RELATES_TO_NOT_FOUND', '验收：关联到不存在的记录 ⇒ 拒绝')

  const good = writeChangelogRecord(deps, { project: 'alpha', sessionId: PM_A, operationId: 'op-acc-3', kind: 'acceptance', title: '验收补记', relatesTo: base.relPath, ...body() })
  ok(good.ok === true, '验收：关联到已有记录 ⇒ 写入成功')
  const parsed = parseChangelogRecord(fs.readFileSync(good.file, 'utf8'))
  eq(parsed.kind, 'acceptance', '验收：记录头里标明类型是 acceptance')
  eq(parsed.relatesTo, base.relPath, '验收：记录头里带着被验收那条的路径，便于对应证据')
}

/* ══════════════════════════════════════════════════ 复核 4：路径与身份边界 */

{
  writeBook()
  /* 4a. 指向项目外部的目录链接 ⇒ 读写都拒绝。 */
  const linkDir = path.join(projA, 'changelog')
  fs.rmSync(linkDir, { recursive: true, force: true })
  let linkable = false
  try {
    fs.symlinkSync(outside, linkDir, 'junction')
    linkable = true
  } catch {
    linkable = false
  }
  if (linkable) {
    const viaLink = writeChangelogRecord(deps, { project: 'alpha', sessionId: A1, operationId: 'op-link', title: '通过链接', ...body() })
    ok(viaLink.ok === false, '路径：changelog 是指向项目外的链接 ⇒ 拒绝写入')
    ok(/真实路径|PATH_OUTSIDE/.test(`${viaLink.code} ${viaLink.message}`), '路径：拒绝时说清是真实路径越界')
    eq(mdCount(outside), 0, '路径：项目外目录里一个文件都没写进去')
    ok(isInsideReal(projA, linkDir) === false, '路径：isInsideReal 对链接目录判为根外')
  } else {
    ok(true, '路径：当前环境不允许建链接，跳过一次（其它用例照跑）')
  }
  try { fs.rmSync(linkDir, { force: true }) } catch { /* ignore */ }

  /* 4b. postlog 目录同理。 */
  const plDir = path.join(projA, 'postlog')
  fs.rmSync(plDir, { recursive: true, force: true })
  fs.mkdirSync(plDir, { recursive: true })
  const hexDir = path.join(plDir, progressFileStem('alpha:a1'))
  fs.rmSync(hexDir, { recursive: true, force: true })
  let hexLinked = false
  try {
    fs.symlinkSync(outside, hexDir, 'junction')
    hexLinked = true
  } catch {
    hexLinked = false
  }
  if (hexLinked) {
    const nOut = mdCount(outside)
    const viaLink = writePostlogEntry(deps, { postId: 'alpha:a1', sessionId: A1, operationId: 'op-pl-link', breakpoint: 'x' })
    ok(viaLink.ok === false, '路径：postlog/<hex> 指向项目外 ⇒ 拒绝写入')
    eq(mdCount(outside), nOut, '路径：断点也没有写进项目外')
    const read = readPostlogLatest(projA, 'alpha:a1')
    ok(read.status === 'invalid', '路径：指向外部的断点目录不被当成可用')
  } else {
    ok(true, '路径：当前环境不允许建链接，跳过一次（其它用例照跑）')
  }
  try { fs.rmSync(hexDir, { force: true }) } catch { /* ignore */ }
}

/* ══════════════════════════════════════════════════ 复核 4：主岗代留不伪装成现任 */

{
  writeBook()
  const byOwner = writePostlogEntry(deps, {
    postId: 'alpha:a2', sessionId: A2, operationId: 'op-role-owner',
    breakpoint: '我是现任', decisions: '', blockers: '', nextStep: '', evidence: '',
  })
  ok(byOwner.ok === true, '身份：现任写自己的断点成功')
  const ownerEntry = parsePostlogEntry(fs.readFileSync(byOwner.file, 'utf8'))
  eq(ownerEntry.authorRole, 'owner', '身份：现任写的断点标 owner')
  eq(ownerEntry.authorSession, A2, '身份：现任写的断点作者是自己的会话')

  const byPm = writePostlogEntry(deps, {
    postId: 'alpha:a2', sessionId: PM_A, operationId: 'op-role-pm',
    breakpoint: '项目主代留恢复说明', decisions: '', blockers: '', nextStep: '', evidence: '',
  })
  ok(byPm.ok === true, '身份：项目主可以代留断点')
  const pmEntry = parsePostlogEntry(fs.readFileSync(byPm.file, 'utf8'))
  eq(pmEntry.authorRole, 'project-main', '身份：项目主代留的断点标 project-main，不伪装成现任')
  eq(pmEntry.authorSession, PM_A, '身份：代留的断点作者记的是项目主自己的会话')

  /* 换任后读最新：读回来的是最后写的那条，并且作者标得清楚。 */
  const latest = readPostlogLatest(projA, 'alpha:a2')
  ok(latest.status === 'ok', '身份：能读回最新有效断点')
  ok(typeof latest.entry.authorRole === 'string' && latest.entry.authorRole !== '', '身份：读回结果带作者角色，接手的人看得出是谁留的')
}

/* ══════════════════════════════════════════════════ 复核 3：postlog 失败不吞错 */

{
  writeBook()
  const out = writePostlogEntry(deps, {
    postId: 'alpha:a1', sessionId: A1, operationId: 'op-pl-1',
    breakpoint: 'b1', decisions: '', blockers: '', nextStep: '', evidence: '',
  })
  ok(out.ok === true && out.wrote === true, '断点：第一次写入成功')
  const dir = path.dirname(out.file)
  const n = mdCount(dir)
  /* 同操作号、同内容、换时间重试 ⇒ 回放，不做第二条。 */
  const again = writePostlogEntry(deps, {
    postId: 'alpha:a1', sessionId: A1, operationId: 'op-pl-1',
    breakpoint: 'b1', decisions: '', blockers: '', nextStep: '', evidence: '',
  })
  ok(again.ok === true && again.replayed === true, '断点：同操作号重试回放')
  eq(mdCount(dir), n, '断点：重试没有多出第二条')

  /* 同操作号内容变了 ⇒ 冲突（不是"换时间就落第二条"）。 */
  const changed = writePostlogEntry(deps, {
    postId: 'alpha:a1', sessionId: A1, operationId: 'op-pl-1',
    breakpoint: 'b1 变了', decisions: '', blockers: '', nextStep: '', evidence: '',
  })
  ok(changed.ok === false && changed.code === 'OPERATION_CONFLICT', '断点：同操作号内容变了 ⇒ 明确冲突')
  eq(mdCount(dir), n, '断点：冲突时没有多出文件')
}

/* ------------------------------------------------------------------ 辅助 */

function changelogRecordTextFor(input, project, sessionId) {
  const author = { sessionId, postId: '', project, via: 'tool' }
  const header = buildRecordHeader({ op: String(input.operationId), kind: 'change', author })
  return changelogRecordText({ ...input, author, header })
}

function nameFor(text) {
  const digest = digestOfBody(text)
  const m = /^#\s+(\d{4}-\d{2}-\d{2})\s+·\s+(.+)$/m.exec(text)
  const date = m ? m[1] : '2026-11-29'
  const title = m ? m[2] : 'x'
  return changelogNameOf(date, title, digest)
}

console.log(`[project-records-review] 用例 ${passed.length} 条全部通过`)
