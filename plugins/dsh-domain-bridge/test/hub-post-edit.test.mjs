// 2026-11-24：**体系总览的岗位详情编辑**（详情弹窗按段保存）。
//
// 这一组钉子守的是「真实操作入口」这条验收线，而不是函数内部形状：
//   ① 已登录的宿主用户（`connection.admit()` 给出 owner）能从 `/hub/post` 读到四段正文，
//      并拿到**读版本**（职责=岗位版本，文件段=文件/章节摘要）；
//   ② 保存走**同一把门**：非 JSON 415、跨站 403、没被宿主承认 403，三种都零写盘；
//   ③ 职责交给 `setDuty()`：页面版本过期 ⇒ 409 且账本一个字节不动；同号重试回放上一次结果；
//   ④ 文件段交给 `saveSegment()`：文件/章节被别人改过 ⇒ 409 冲突 + 回当前内容，**不覆盖**；
//   ⑤ 保存成功后**重读**能读到新正文，其它章节逐字未动；
//   ⑥ 空岗（还没有岗位工作文件）也能补填：按契约建文件（`post-id:` 文件头 + 两个章节），
//      然后只改目标章节；
//   ⑦ 请求体里自报的 `sessionId` / `actor` 一律不是身份：审计记的是本机维护身份。
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { deskRouteDefs } from '../lib/adapters/dsh/desk.js'
import { readBook } from '../lib/core/posts.js'
import { progressFileStem } from '../lib/core/post-context.js'

let passed = 0
const ok = (cond, message) => {
  assert.ok(cond, message)
  passed += 1
}
const sha = (text) => crypto.createHash('sha256').update(text === undefined || text === null ? '' : String(text), 'utf8').digest('hex')

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-hub-edit-'))
const projectRoot = path.join(root, 'demo-project')
fs.mkdirSync(path.join(projectRoot, 'progress'), { recursive: true })
fs.writeFileSync(
  path.join(projectRoot, 'PROJECT.md'),
  ['# demo', '', '## 项目共同目标', '', '把样本跑通。', '', '## 项目约束', '', '不要碰生产。', ''].join('\n'),
  'utf8',
)
const p1File = path.join(projectRoot, 'progress', `${progressFileStem('demo:p1')}.md`)
const p1Original = [
  'post-id: demo:p1',
  '',
  '## 本岗长期目标',
  '',
  '让流水线每天跑一次。',
  '',
  '## 短期任务',
  '',
  '- 写脚本',
  '',
]
fs.writeFileSync(p1File, p1Original.join('\n'), 'utf8')
const p2File = path.join(projectRoot, 'progress', `${progressFileStem('demo:p2')}.md`)

const home = path.join(root, 'home')
const stateDir = path.join(home, 'state')
fs.mkdirSync(stateDir, { recursive: true })

const OWNER = 'session-22222222-2222-2222-2222-222222222222'
const SYS = 'session-11111111-1111-1111-1111-111111111111'
const terminal = new Date().toISOString()

function writeBook(posts) {
  const book = {
    schemaVersion: 2,
    updatedAt: terminal,
    seq: 1,
    posts,
    bootstrappedAt: terminal,
    projects: {
      demo: {
        projectId: 'prj-demo',
        name: 'demo',
        createdAt: terminal,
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

writeBook({
  'demo:p1': {
    postId: 'demo:p1', name: 'worker', project: 'demo', layer: 'domain',
    revision: 3, ownerSessionId: OWNER, note: '普通岗：跑流水线。', since: terminal, history: [],
  },
  // 空岗：账本里有，但岗位工作文件还没建立（“已有空岗也可补填”）。
  'demo:p2': {
    postId: 'demo:p2', name: 'spare', project: 'demo', layer: 'domain',
    revision: 1, ownerSessionId: null, note: '', since: null, history: [],
  },
  'demo:p3': {
    postId: 'demo:p3', name: 'gone', project: 'demo', layer: 'domain',
    revision: 1, ownerSessionId: null, note: '已终结', since: terminal, terminatedAt: terminal, history: [],
  },
})

const bookOf = () => readBook(stateDir).book
const fileText = () => fs.readFileSync(p1File, 'utf8')

let admission = { peer: { principal: { kind: 'owner' } } }
const config = { stateDir }
const baseDeps = { config }
const routeCtx = {
  get(name) {
    if (name === 'connection') return { admit: () => admission }
    return null
  },
}
const route = deskRouteDefs({ ...baseDeps, ctx: routeCtx }).find((def) => def.path.endsWith('/hub/post'))

function fakeRes() {
  return {
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(body) { this.body = JSON.parse(body) },
  }
}

async function getDetail(postId, revision, options = {}) {
  const query = new URLSearchParams({ postId, revision: String(revision) })
  const res = fakeRes()
  await route.handler({
    method: 'GET',
    url: `${route.path}?${query}`,
    headers: { host: options.host || '127.0.0.1:9817' },
  }, res)
  return res
}

async function save(body, options = {}) {
  const headers = {
    host: options.host || '127.0.0.1:9817',
    origin: options.origin || 'http://127.0.0.1:9817',
    'content-type': options.contentType || 'application/json',
  }
  const req = Object.assign(Readable.from([JSON.stringify(body)]), { method: 'POST', url: route.path, headers })
  const res = fakeRes()
  await route.handler(req, res)
  return res
}

/* 1. 详情：四段正文 + 各自的读版本 + 能不能改。 */
{
  const detail = await getDetail('demo:p1', 3)
  ok(detail.status === 200 && detail.body.ok === true, '宿主 owner 能读普通岗详情')
  ok(detail.body.sections.map((row) => row.key).join('|') === 'duty|projectGoal|longTerm|shortTasks',
    '四段按固定顺序给出（职责/项目共同目标/本岗长期目标/短期任务）')
  ok(detail.body.sections.map((row) => row.text).join('|') === '普通岗：跑流水线。|把样本跑通。|让流水线每天跑一次。|- 写脚本',
    '四段正文就是账本与文件里的原文')
  const [duty, project, longTerm, shortTasks] = detail.body.sections
  ok(duty.base.revision === 3, '职责的读版本是岗位版本（rev 3）')
  ok(project.base.fileSha256 === sha(fs.readFileSync(path.join(projectRoot, 'PROJECT.md'), 'utf8')),
    '项目共同目标的读版本是 PROJECT.md 的文件摘要')
  ok(longTerm.base.fileSha256 === sha(p1Original.join('\n')) && /^[0-9a-f]{64}$/.test(longTerm.base.sectionSha256),
    '本岗长期目标带文件摘要与章节摘要（保存前的基线）')
  ok(longTerm.base.fileExists === true && shortTasks.base.fileExists === true, '已有工作文件时 fileExists 为真')
  ok(detail.body.sections.every((row) => row.editable === true), '已登录宿主用户对这四段都有可提交的基线')

  const stale = await getDetail('demo:p1', 2)
  ok(stale.status === 409 && stale.body.code === 'POST_CHANGED' && !stale.body.sections, '页面版本过期时不返回正文')

  const vacant = await getDetail('demo:p2', 1)
  const vacantWork = vacant.body.sections.find((row) => row.key === 'longTerm')
  ok(vacant.status === 200 && vacantWork.base.fileExists === false && vacantWork.base.fileSha256 === sha(''),
    '空岗没有工作文件时，读版本就是“空内容”的摘要（不是跳过校验）')
  ok(vacantWork.editable === true, '空岗的本岗长期目标允许补填')

  const gone = await getDetail('demo:p3', 1)
  ok(gone.status === 409 && gone.body.code === 'POST_CHANGED', '已终结的岗位不出详情')
}

/* 2. 写闸：非 JSON / 跨站 / 没有宿主承认 —— 全部零写盘。 */
{
  const beforeBook = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const beforeFile = fileText()
  const body = { postId: 'demo:p1', revision: 3, key: 'duty', text: '不该写进去', operationId: 'ui-owner-gate-1' }
  ok((await save(body, { contentType: 'text/plain' })).status === 415, '保存入口只收 application/json')
  ok((await save(body, { origin: 'https://foreign.example' })).status === 403, '跨站来源被拒')
  ok((await save(body, { host: 'evil.example.com' })).status === 403, '非本机 Host 被拒')

  const admitted = admission
  for (const [value, status] of [[undefined, 403], [{ rejection: 401 }, 401], [{ peer: { principal: { kind: 'viewer' } } }, 403]]) {
    admission = value
    const denied = await save({ ...body, operationId: 'ui-owner-gate-2' })
    ok(denied.status === status && denied.body.code === 'HOST_OWNER_REQUIRED', '宿主没确认 owner 时保存被拒')
  }
  admission = admitted
  ok(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8') === beforeBook && fileText() === beforeFile,
    '被拒的保存请求一个字节都没写')
}

/* 3. 职责：保存成功 → 版本 +1 → 重读读到新正文；审计记本机维护身份（请求体自报的 sessionId 不算数）。 */
{
  const saved = await save({
    postId: 'demo:p1', revision: 3, key: 'duty', text: '负责把流水线跑通，边界是不碰生产。',
    operationId: 'ui-owner-duty-1', sessionId: SYS, actor: SYS,
  })
  ok(saved.status === 200 && saved.body.ok === true && saved.body.wrote === true, '职责保存成功')
  const book = bookOf()
  ok(book.posts['demo:p1'].note === '负责把流水线跑通，边界是不碰生产。' && book.posts['demo:p1'].revision === 4,
    '职责写进账本并涨一个版本（3 → 4）')
  ok(book.posts['demo:p1'].dutyUpdatedBy === 'human:local', '审计记的是本机维护身份，不是请求体里自报的会话')
  ok(saved.body.revision === 4, '回执带新版本（页面据此重建基线）')

  const reread = await getDetail('demo:p1', 4)
  ok(reread.status === 200 && reread.body.sections[0].text === '负责把流水线跑通，边界是不碰生产。',
    '已保存的职责能在同一入口重读回来')

  const replay = await save({
    postId: 'demo:p1', revision: 3, key: 'duty', text: '负责把流水线跑通，边界是不碰生产。', operationId: 'ui-owner-duty-1',
  })
  ok(replay.body.ok === true && bookOf().posts['demo:p1'].revision === 4, '同一操作号重试不会再次涨版本')
}

/* 4. 过期编辑（职责）：页面版本已经落后 ⇒ 409，账本不动。 */
{
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const stale = await save({ postId: 'demo:p1', revision: 3, key: 'duty', text: '按旧版本偷偷覆盖', operationId: 'ui-owner-duty-stale' })
  ok(stale.status === 409 && stale.body.code === 'POST_CHANGED' && stale.body.current.revision === 4,
    '按旧版本提交被拒，并回当前版本')
  ok(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8') === before, '被拒的过期编辑零写盘')
}

/* 5. 文件段冲突：别人先改过文件 ⇒ 不写并回当前内容（草稿留给页面）。 */
{
  const detail = await getDetail('demo:p1', 4)
  const longTerm = detail.body.sections.find((row) => row.key === 'longTerm')
  /* 模拟“另一个人”在保存前改了这一段。 */
  const external = fileText().replace('让流水线每天跑一次。', '让流水线每天跑一次（别人改过）。')
  fs.writeFileSync(p1File, external, 'utf8')

  const conflict = await save({
    postId: 'demo:p1', revision: 4, key: 'longTerm', text: '页面按旧版本写的目标', operationId: 'ui-owner-seg-conflict',
    expectedFileSha: longTerm.base.fileSha256, expectedSectionSha: longTerm.base.sectionSha256,
  })
  ok(conflict.status === 409 && conflict.body.code === 'VERSION_CONFLICT', '文件摘要对不上 ⇒ VERSION_CONFLICT')
  ok(conflict.body.current && conflict.body.current.text.includes('别人改过'), '冲突回执带回当前内容')
  ok(!fileText().includes('页面按旧版本写的目标') && fileText() === external, '冲突时没有覆盖别人的改动')

  /* 文件摘要对、章节摘要旧（只剩这一章被动过的情形）⇒ SECTION_CONFLICT。 */
  const sectionConflict = await save({
    postId: 'demo:p1', revision: 4, key: 'longTerm', text: '还是旧基线的目标', operationId: 'ui-owner-seg-conflict-2',
    expectedFileSha: sha(external), expectedSectionSha: longTerm.base.sectionSha256,
  })
  ok(sectionConflict.status === 409 && sectionConflict.body.code === 'SECTION_CONFLICT', '章节摘要对不上 ⇒ SECTION_CONFLICT')
  ok(fileText() === external, '章节冲突时同样零写盘')
}

/* 6. 保存成功后重读：目标章节变了，其它章节与文件头逐字未动。 */
{
  const detail = await getDetail('demo:p1', 4)
  const longTerm = detail.body.sections.find((row) => row.key === 'longTerm')
  const before = fileText()
  const saved = await save({
    postId: 'demo:p1', revision: 4, key: 'longTerm', text: '让流水线每天跑一次（新目标）。', operationId: 'ui-owner-seg-save',
    expectedFileSha: longTerm.base.fileSha256, expectedSectionSha: longTerm.base.sectionSha256,
  })
  ok(saved.status === 200 && saved.body.ok === true && saved.body.wrote === true, '文件段保存成功')
  const after = fileText()
  ok(after.includes('## 本岗长期目标') && after.includes('让流水线每天跑一次（新目标）。'), '目标章节写进去了')
  ok(after.includes('## 短期任务') && after.includes('- 写脚本') && after.startsWith('post-id: demo:p1\n'),
    '其它章节与文件头逐字未动（只改目标这一节）')
  ok(after !== before && after.length > 0, '文件确实变了')

  const reread = await getDetail('demo:p1', 4)
  ok(reread.body.sections.find((row) => row.key === 'longTerm').text === '让流水线每天跑一次（新目标）。',
    '已保存的长期目标能在同一入口重读回来')
  ok(reread.body.sections.find((row) => row.key === 'shortTasks').text === '- 写脚本', '其它段仍然读得到原值')

  const replay = await save({
    postId: 'demo:p1', revision: 4, key: 'longTerm', text: '让流水线每天跑一次（新目标）。', operationId: 'ui-owner-seg-save',
    expectedFileSha: longTerm.base.fileSha256, expectedSectionSha: longTerm.base.sectionSha256,
  })
  ok(replay.body.ok === true && replay.body.replayed === true && fileText() === after, '同一操作号重试只落盘一次')
}

/* 7. 空岗补填：还没有工作文件 ⇒ 按契约建文件（文件头 + 两个章节），再只改目标章节。 */
{
  ok(!fs.existsSync(p2File), '空岗的工作文件一开始不存在')
  const detail = await getDetail('demo:p2', 1)
  const longTerm = detail.body.sections.find((row) => row.key === 'longTerm')
  const created = await save({
    postId: 'demo:p2', revision: 1, key: 'longTerm', text: '空岗也要有长期目标。', operationId: 'ui-owner-vacant-1',
    expectedFileSha: longTerm.base.fileSha256, expectedSectionSha: longTerm.base.sectionSha256,
  })
  ok(created.status === 200 && created.body.ok === true && created.body.created === true, '空岗补填会建岗位工作文件')
  ok(fs.existsSync(p2File), '文件真的落在 contract 位置（progress/<hex>.md）')
  const text = fs.readFileSync(p2File, 'utf8')
  ok(text.startsWith('post-id: demo:p2\n') && text.includes('## 本岗长期目标') &&
    text.includes('空岗也要有长期目标。') && text.includes('## 短期任务'),
  '新建文件带 post-id 文件头与两个契约章节')

  const reread = await getDetail('demo:p2', 1)
  const rows = reread.body.sections
  ok(rows.find((row) => row.key === 'longTerm').text === '空岗也要有长期目标。', '空岗的长期目标能读回来')
  ok(rows.find((row) => row.key === 'shortTasks').empty === true, '另一节仍是“明确暂无”')

  const fillTasks = await save({
    postId: 'demo:p2', revision: 1, key: 'shortTasks', text: '- 先补职责\n- 再排任务', operationId: 'ui-owner-vacant-2',
    expectedFileSha: rows.find((row) => row.key === 'shortTasks').base.fileSha256,
    expectedSectionSha: rows.find((row) => row.key === 'shortTasks').base.sectionSha256,
  })
  ok(fillTasks.status === 200 && fillTasks.body.ok === true, '空岗的第二段也能补填（基线来自上一次重读）')
  const after = fs.readFileSync(p2File, 'utf8')
  ok(after.includes('空岗也要有长期目标。') && after.includes('- 先补职责') &&
    (after.match(/post-id: demo:p2/g) || []).length === 1, '两段并存，文件头只出现一次')

  /* 空岗补职责：账本字段，不需要工作文件。 */
  const duty = await save({ postId: 'demo:p2', revision: 1, key: 'duty', text: '补一个职责。', operationId: 'ui-owner-vacant-duty' })
  ok(duty.status === 200 && bookOf().posts['demo:p2'].note === '补一个职责。' && bookOf().posts['demo:p2'].revision === 2,
    '空岗也能补职责（账本 note）')
}

/* 8. 其它拒绝：空正文、段名不认识、已终结的岗位。 */
{
  const beforeFile = fs.readFileSync(p1File, 'utf8')
  const empty = await save({ postId: 'demo:p1', revision: 4, key: 'duty', text: '   ', operationId: 'ui-owner-empty' })
  ok(empty.status === 400 && empty.body.code === 'TEXT_EMPTY', '空正文不写（清空要显式办理）')
  const unknown = await save({ postId: 'demo:p1', revision: 4, key: 'note', text: 'x', operationId: 'ui-owner-unknown' })
  ok(unknown.status === 400 && unknown.body.code === 'SEGMENT_UNKNOWN', '不认识的段名被拒')
  const terminated = await save({ postId: 'demo:p3', revision: 1, key: 'duty', text: 'x', operationId: 'ui-owner-terminated' })
  ok(terminated.status === 409 && terminated.body.code === 'POST_TERMINATED', '已终结的岗位不能再改内容')
  const noVersion = await save({ postId: 'demo:p1', key: 'shortTasks', text: 'x', operationId: 'ui-owner-nover' })
  ok(noVersion.status === 400 && noVersion.body.code === 'INVALID_REVISION', '缺页面版本直接被拒')
  ok(fs.readFileSync(p1File, 'utf8') === beforeFile && bookOf().posts['demo:p3'].revision === 1,
    '以上拒绝路径全部零写盘')
}

console.log(`[hub-post-edit] 用例 ${passed} 条全部通过`)
fs.rmSync(root, { recursive: true, force: true })
