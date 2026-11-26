/**
 * 受控保存（V30 收口）的行为验收：**断言看文件与回执，不看措辞**。
 *
 * 钉六件事：
 *   1. 三段各自只改自己那一节，文件头与其它章节逐字不动；
 *   2. 页面读到的文件摘要过期 ⇒ 不写，回当前内容（草稿留在页面上是前端的事）；
 *   3. 章节摘要对不上 ⇒ 不写；
 *   4. 同一个 operationId 重试 ⇒ 只落盘一次（replayed）；
 *   5. 权限：现任改本岗、项目主改项目共同目标、无关会话一律拒、已终结的岗不许改；
 *   6. 并发/连点：拿着同一份旧摘要连提交两次，只成功一次。
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { progressFileStem } from '../lib/core/post-context.js'
import { fileDigestOf, parseSections, saveSegment, sectionDigestOf, spliceSection } from '../lib/adapters/dsh/desk-save.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-desk-save-'))
const projectRoot = path.join(root, 'demo')
const home = path.join(root, 'home')
const stateDir = path.join(home, 'state')
fs.mkdirSync(path.join(projectRoot, 'progress'), { recursive: true })
fs.mkdirSync(stateDir, { recursive: true })

const SYS = 'session-11111111-1111-1111-1111-111111111111'
const PM = 'session-22222222-2222-2222-2222-222222222222' // 项目主
const OWNER = 'session-33333333-3333-3333-3333-333333333333' // 本岗现任
const STRANGER = 'session-44444444-4444-4444-4444-444444444444'

const projectFile = path.join(projectRoot, 'PROJECT.md')
const workFile = path.join(projectRoot, 'progress', `${progressFileStem('demo:p1')}.md`)

const PROJECT_TEXT = ['# demo', '', '## 项目共同目标', '', '把样本跑通。', '', '## 项目约束', '', '不要碰生产。', ''].join('\n')
const WORK_TEXT = [
  '---',
  'post-id: demo:p1',
  '---',
  '',
  '## 当前状态',
  '',
  '刚接手。',
  '',
  '## 本岗长期目标',
  '',
  '让流水线每天跑一次。',
  '',
  '## 短期任务',
  '',
  '- 写脚本',
  '',
  '## 验收标准',
  '',
  '- [ ] 待验收。',
  '',
].join('\n')

fs.writeFileSync(projectFile, PROJECT_TEXT, 'utf8')
fs.writeFileSync(workFile, WORK_TEXT, 'utf8')

function writeBook(posts) {
  const book = {
    schemaVersion: 2,
    updatedAt: new Date().toISOString(),
    seq: 1,
    posts,
    bootstrappedAt: new Date().toISOString(),
    projects: {
      demo: {
        projectId: 'prj-demo',
        name: 'demo',
        createdAt: new Date().toISOString(),
        createdBy: SYS,
        aliases: [],
        root: projectRoot.replace(/\\/g, '/').toLowerCase(),
        skeleton: { root: '', projectFile: 'PROJECT.md', source: 'confirmed' },
      },
    },
    bindings: {},
  }
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
}

const now = new Date().toISOString()
writeBook({
  'demo:system': { postId: 'demo:system', name: 'system', project: 'demo', layer: 'system', revision: 2, ownerSessionId: SYS, note: '体系主', since: now, history: [] },
  'demo:main': { postId: 'demo:main', name: 'main', project: 'demo', layer: 'project', revision: 1, ownerSessionId: PM, note: '项目主', since: now, history: [] },
  'demo:p1': { postId: 'demo:p1', name: 'worker', project: 'demo', layer: 'domain', revision: 3, ownerSessionId: OWNER, note: '普通岗', since: now, history: [] },
  'demo:p2': { postId: 'demo:p2', name: 'old', project: 'demo', layer: 'domain', revision: 1, ownerSessionId: null, note: '已终结的岗', since: now, history: [], terminatedAt: now, terminatedBy: SYS, terminateNote: '演完了' },
})

const deps = { config: { stateDir, home } }
const read = (file) => fs.readFileSync(file, 'utf8')
const sha = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex')

let passed = 0
const failures = []
function ok(condition, title) {
  if (condition) {
    passed += 1
    console.log(`[PASS] ${title}`)
  } else {
    failures.push(title)
    console.log(`[FAIL] ${title}`)
  }
}
const sectionOf = (file, title) => {
  const parsed = parseSections(read(file))
  const hit = parsed.sections.find((row) => row.title === title)
  return hit || null
}

/* 1. 本岗长期目标：只改这一节，其它逐字不动 */
{
  const before = read(workFile)
  const expectedFileSha = fileDigestOf(before)
  const expectedSectionSha = sectionOf(workFile, '本岗长期目标').sha256
  const out = saveSegment(deps, {
    postId: 'demo:p1',
    segment: 'longTerm',
    text: '每天跑一次，产物写回本文件。\n第二条：只改这一节。',
    expectedFileSha,
    expectedSectionSha,
    operationId: 'op-long-1',
    sessionId: OWNER,
  })
  ok(out.ok === true && out.wrote === true, `现任保存本岗长期目标应成功（${out.code || 'ok'}）`)
  ok(out.fileSha256 === fileDigestOf(read(workFile)), '回执里的新文件摘要与盘上一致')
  const after = read(workFile)
  ok(after.startsWith(before.slice(0, before.indexOf('## 本岗长期目标'))), '文件头与前面的章节逐字未动')
  ok(after.endsWith(before.slice(before.indexOf('## 验收标准'))), '后面的章节逐字未动')
  ok(sectionOf(workFile, '本岗长期目标').trimmed.includes('第二条：只改这一节。'), '目标章节写进去了')
  ok(sectionOf(workFile, '短期任务').sha256 === sectionDigestOf('短期任务', '- 写脚本'), '别的章节摘要没变')
}

/* 2. 版本过期 ⇒ 不写，回当前内容 */
{
  const stale = fileDigestOf(WORK_TEXT) // 用最初那份摘要（已经过期）
  const before = read(workFile)
  const out = saveSegment(deps, {
    postId: 'demo:p1',
    segment: 'shortTasks',
    text: '- 新的待办',
    expectedFileSha: stale,
    expectedSectionSha: sectionOf(workFile, '短期任务').sha256,
    operationId: 'op-short-stale',
    sessionId: OWNER,
  })
  ok(out.ok === false && out.code === 'VERSION_CONFLICT', `过期摘要必须拒（${out.code}）`)
  ok(out.wrote === false && read(workFile) === before, '冲突路径文件零字节变化')
  ok(out.current && out.current.fileSha256 === fileDigestOf(before), '冲突回执带上当前文件摘要')
  ok(out.current && out.current.text.includes('- 写脚本'), '冲突回执带上当前章节内容（页面据此显示"现在是什么"）')
}

/* 3. 章节摘要对不上 ⇒ 不写 */
{
  const before = read(workFile)
  const out = saveSegment(deps, {
    postId: 'demo:p1',
    segment: 'shortTasks',
    text: '- 另一个待办',
    expectedFileSha: fileDigestOf(before),
    expectedSectionSha: 'deadbeef'.repeat(8),
    operationId: 'op-short-badsec',
    sessionId: OWNER,
  })
  ok(out.ok === false && out.code === 'SECTION_CONFLICT', `章节摘要不一致必须拒（${out.code}）`)
  ok(read(workFile) === before, '章节冲突也不动文件')
}

/* 4. 同一个 operationId 重试 ⇒ 只落盘一次 */
{
  const before = read(workFile)
  const out = saveSegment(deps, {
    postId: 'demo:p1',
    segment: 'shortTasks',
    text: '- 写脚本\n- 跑一次回归',
    expectedFileSha: fileDigestOf(before),
    expectedSectionSha: sectionOf(workFile, '短期任务').sha256,
    operationId: 'op-short-once',
    sessionId: OWNER,
  })
  ok(out.ok === true && out.wrote === true, '第一次提交成功')
  const afterFirst = read(workFile)
  const retry = saveSegment(deps, {
    postId: 'demo:p1',
    segment: 'shortTasks',
    text: '- 写脚本\n- 跑一次回归',
    expectedFileSha: before ? fileDigestOf(before) : '',
    expectedSectionSha: '',
    operationId: 'op-short-once',
    sessionId: OWNER,
  })
  ok(retry.ok === true && retry.replayed === true && retry.wrote === false, `同操作号重试应回放（${retry.code || retry.replayed}）`)
  ok(read(workFile) === afterFirst, '重试没有重复追加（文件字节不变）')
  ok((read(workFile).match(/跑一次回归/g) || []).length === 1, '内容只出现一次')
}

/* 5. 连点：拿同一份旧摘要提交两次（不同操作号）⇒ 只成功一次 */
{
  const before = read(workFile)
  const oldFileSha = fileDigestOf(before)
  const oldSectionSha = sectionOf(workFile, '短期任务').sha256
  const first = saveSegment(deps, { postId: 'demo:p1', segment: 'shortTasks', text: '- 连点一', expectedFileSha: oldFileSha, expectedSectionSha: oldSectionSha, operationId: 'op-dbl-1', sessionId: OWNER })
  const second = saveSegment(deps, { postId: 'demo:p1', segment: 'shortTasks', text: '- 连点二', expectedFileSha: oldFileSha, expectedSectionSha: oldSectionSha, operationId: 'op-dbl-2', sessionId: OWNER })
  ok(first.ok === true && first.wrote === true, '第一次成功')
  ok(second.ok === false && second.code === 'VERSION_CONFLICT', `第二次必须因版本变化被拒（${second.code}）`)
  ok(sectionOf(workFile, '短期任务').trimmed === '- 连点一', '盘上只留下第一次的内容')
}

/* 6. 权限矩阵 */
{
  const expectedFileSha = fileDigestOf(read(projectFile))
  const ownerTry = saveSegment(deps, { postId: 'demo:p1', segment: 'projectGoal', text: '现任想改项目目标', expectedFileSha, operationId: 'op-perm-1', sessionId: OWNER })
  ok(ownerTry.ok === false && ownerTry.code === 'AUTHORITY_DENIED', `现任不能改项目共同目标（${ownerTry.code}）`)
  ok(read(projectFile) === PROJECT_TEXT, '被拒路径项目文件零字节变化')

  const strangerTry = saveSegment(deps, { postId: 'demo:p1', segment: 'longTerm', text: '路人甲', expectedFileSha: fileDigestOf(read(workFile)), operationId: 'op-perm-2', sessionId: STRANGER })
  ok(strangerTry.ok === false && strangerTry.code === 'AUTHORITY_DENIED', `无关会话不能改（${strangerTry.code}）`)

  const pmTry = saveSegment(deps, { postId: 'demo:p1', segment: 'projectGoal', text: '把样本跑通。\n验收结论写进岗位工作文件。', expectedFileSha, operationId: 'op-perm-3', sessionId: PM })
  ok(pmTry.ok === true && pmTry.wrote === true, `项目主改项目共同目标应成功（${pmTry.code || 'ok'}）`)
  ok(sectionOf(projectFile, '项目共同目标').trimmed.includes('验收结论写进岗位工作文件。'), '项目共同目标写进去了')
  ok(sectionOf(projectFile, '项目约束').trimmed === '不要碰生产。', '同一文件的其它章节没动')

  const terminated = saveSegment(deps, { postId: 'demo:p2', segment: 'longTerm', text: 'x', expectedFileSha: 'x', operationId: 'op-perm-4', sessionId: SYS })
  ok(terminated.ok === false && terminated.code === 'POST_TERMINATED', `已终结的岗不能再改（${terminated.code}）`)

  const noOp = saveSegment(deps, { postId: 'demo:p1', segment: 'shortTasks', text: 'x', expectedFileSha: fileDigestOf(read(workFile)), sessionId: OWNER })
  ok(noOp.ok === false && noOp.code === 'OPERATION_ID_REQUIRED', '没有操作号不许写')
  const noVer = saveSegment(deps, { postId: 'demo:p1', segment: 'shortTasks', text: 'x', operationId: 'op-perm-5', sessionId: OWNER })
  ok(noVer.ok === false && noVer.code === 'READ_VERSION_REQUIRED', '没有读版本不许写')
}

/* 7. 章节不存在 ⇒ 追加一节，不动别人 */
{
  const file = path.join(projectRoot, 'progress', `${progressFileStem('demo:p3')}.md`)
  fs.writeFileSync(file, ['---', 'post-id: demo:p3', '---', '', '## 本岗长期目标', '', '只有长期目标。', ''].join('\n'), 'utf8')
  writeBookExtra('demo:p3')
  const before = read(file)
  const out = saveSegment(deps, {
    postId: 'demo:p3',
    segment: 'shortTasks',
    text: '- 新建的待办',
    expectedFileSha: fileDigestOf(before),
    operationId: 'op-append-1',
    sessionId: OWNER,
  })
  ok(out.ok === true && out.wrote === true && out.created === true, `缺章节时追加一节（${out.code || 'ok'}）`)
  const after = read(file)
  ok(after.startsWith(before.trimEnd()), '原有内容逐字保留在前面')
  ok(sectionOf(file, '短期任务').trimmed === '- 新建的待办', '新章节内容正确')
}

/* 8. spliceSection 单元：只换目标章节、保留 CRLF */
{
  const crlf = ['# t', '', '## A', '', 'old-a', '', '## B', '', 'old-b', ''].join('\r\n')
  const spliced = spliceSection(crlf, 'A', 'new-a')
  ok(spliced.text.includes('new-a') && !spliced.text.includes('old-a'), 'A 被替换')
  ok(spliced.text.includes('old-b'), 'B 保留')
  ok(/\r\n/.test(spliced.text) && !/[^\r]\n/.test(spliced.text), '整体保持 CRLF 行尾')
}

/* 9. 摘要口径：文件摘要**不 trim**（末尾换行算内容），章节摘要**trim**（与读取侧 sectionVersion 同一份） */
{
  const body = 'line1\nline2\n'
  ok(fileDigestOf(body) !== fileDigestOf(body.trim()), '文件摘要不能把末尾换行 trim 掉（否则读取侧与写入侧算不到一起）')
  ok(fileDigestOf(body) === sha(body), '文件摘要 = 整份文本的 sha256')
  ok(sectionDigestOf('X', ' a\n') === sectionDigestOf('X', 'a'), '章节摘要按 trim 后的正文算（两侧一致）')
}

function writeBookExtra(extraPostId) {
  const file = path.join(stateDir, 'posts.json')
  const book = JSON.parse(fs.readFileSync(file, 'utf8'))
  book.posts[extraPostId] = { postId: extraPostId, name: 'p3', project: 'demo', layer: 'domain', revision: 1, ownerSessionId: OWNER, note: '临时岗', since: now, history: [] }
  fs.writeFileSync(file, JSON.stringify(book, null, 2), 'utf8')
}

console.log(`\ndesk-save.test: 用例 ${passed + failures.length} · 通过 ${passed}${failures.length ? ` · 失败 ${failures.length}` : ''}`)
if (failures.length) process.exitCode = 1
