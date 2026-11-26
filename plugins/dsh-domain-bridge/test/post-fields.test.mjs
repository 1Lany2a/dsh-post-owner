// 2026-11-23（9916 轮）：**开空岗时手动填写岗位内容**。
//
// 用户要的是同一个开岗入口能一次写好三处内容，而不是先开空壳再回来补：
//   · 岗位职责          → 账本 `post.note`（与 `set_duty` / `/duty` 同一个字段）
//   · 本岗长期目标 / 短期任务 → 岗位工作文件 `progress/<hex>.md` 的两个章节
//
// 这一组钉子守四件事：
//   ① **只填岗位名仍然合法**（老用法逐字不变：不传三个字段 ⇒ 行为与以前一样）；
//   ② 三个字段写进去以后，能从 `/hub/post`（总览只读详情）**读回来**同样的正文；
//   ③ **未登录/不是所有者一律零写入**（账本字节不变、文件不出现）；
//   ④ **同一操作号重试只开一个岗**，且不会把岗位文件覆盖成第二份。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import { registerMenuRoutes } from '../lib/adapters/dsh/menu.js'
import { deskRouteDefs } from '../lib/adapters/dsh/desk.js'
import { loadInbox } from '../lib/adapters/dsh/messaging.js'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { claimPost, openPost } from '../lib/core/primitives.js'
import { progressFileStem } from '../lib/core/post-context.js'
import { LOCAL_ACTOR_ID, readBook } from '../lib/core/posts.js'

let passed = 0
const ok = (cond, message) => {
  assert.ok(cond, message)
  passed += 1
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-post-fields-'))
const stateDir = path.join(root, 'state')
const projectRoot = path.join(root, 'proj')
fs.mkdirSync(stateDir, { recursive: true })
fs.mkdirSync(path.join(projectRoot, 'progress'), { recursive: true })
fs.writeFileSync(
  path.join(projectRoot, 'PROJECT.md'),
  ['# demo', '', '## 项目共同目标', '', '让两个宿主的回执可重复核验。', ''].join('\n'),
  'utf8',
)

const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = root
const config = { stateDir, securityLog: false }

/* 项目根只认账本里已确认的那条：种子一个 system 岗 + 项目记录（正常体系里本来就有）。 */
const seeded = openPost(stateDir, { project: 'demo', name: 'system', note: '建立测试体系。', actorSessionId: 'session-system' })
assert.equal(seeded.ok, true, '种子体系主岗必须开得出来')
{
  const book = readBook(stateDir).book
  book.projects = {
    demo: {
      projectId: 'prj-demo', name: 'demo',
      createdAt: new Date().toISOString(), createdBy: 'session-system', aliases: [],
      root: projectRoot.replace(/\\/g, '/').toLowerCase(),
      skeleton: { root: '', projectFile: 'PROJECT.md', source: 'confirmed' },
    },
  }
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
}

const routes = new Map()
const liveAgents = new Map()
const admitted = { peer: { principal: { kind: 'owner' } } }
let admission = admitted
const ctx = {
  get(name) {
    if (name === 'webServer') return { register: (route) => { routes.set(route.path, route.handler); return () => {} } }
    if (name === 'connection') return { admit: () => admission }
    if (name === 'agents') return liveAgents
    return null
  },
}
const primitives = buildPostOwnerTools(ctx, config)
registerMenuRoutes(ctx, { config, primitives })
for (const def of deskRouteDefs({ config, ctx })) routes.set(def.path, def.handler)

const MANAGE = '/api/dsh-domain-bridge/hub/manage'
const DETAIL = '/api/dsh-domain-bridge/hub/post'
/* 表单要显示的项目现状与岗位管理**同一扇门**（同一个路由的 GET 分支），
   所以公开路由面一条都没多——`robustness` 的 R43 仍然钉着"菜单路由恰好 5 条"。 */
const NEWPOST = MANAGE

function reqOf(body, path = MANAGE, method = 'POST') {
  const stream = method === 'POST' ? Readable.from([JSON.stringify(body || {})]) : Readable.from([])
  return Object.assign(stream, {
    method,
    url: path,
    headers: { host: '127.0.0.1:9916', origin: 'http://127.0.0.1:9916', 'content-type': 'application/json' },
  })
}
function resOf() {
  return {
    writeHead(status) { this.status = status },
    end(data) { this.body = data ? JSON.parse(data) : null },
  }
}
async function manage(body) {
  const res = resOf()
  await routes.get(MANAGE)(reqOf(body), res)
  return res
}
async function detail(postId, revision) {
  const res = resOf()
  const query = new URLSearchParams({ postId, revision })
  await routes.get(DETAIL)({ headers: { host: '127.0.0.1' }, method: 'GET', url: `${DETAIL}?${query}` }, res)
  return res
}
async function newpost(project) {
  const res = resOf()
  const query = new URLSearchParams({ project })
  await routes.get(NEWPOST)({ headers: { host: '127.0.0.1' }, method: 'GET', url: `${NEWPOST}?${query}` }, res)
  return res
}
const bookOf = () => readBook(stateDir).book
const postsNamed = (name) => Object.values(bookOf().posts).filter((row) => row.name === name)

/* 1. 只填岗位名（老用法）—— 三个字段都不传，行为与以前逐字一样 */
{
  const before = JSON.stringify(bookOf())
  const res = await manage({ action: 'post', postKey: 'demo:legacy', operationId: 'ui-owner-legacy' })
  ok(res.status === 200 && res.body.ok === true, '只填岗位名必须照样开得出来')
  const post = postsNamed('legacy')[0]
  ok(post && post.note === '', '不传职责时 note 保持空串（不凭空写内容）')
  ok(!fs.existsSync(path.join(projectRoot, 'progress', `${progressFileStem(post.postId)}.md`)), '没有文件段内容时不建岗位工作文件')
  ok(res.body.fields?.longTerm?.requested === false, '回执要如实标出"文件段没要求写"')
  ok(res.body.material?.status === 'skipped', '文件那一步如实标 skipped，不假装写过')
  ok(JSON.stringify(bookOf()).length > before.length, '账本确实新增了这条岗位')
}

/* 2. 三字段写入 → 从 /hub/post 读回同样的正文 */
const DUTY = '持续负责 9916 隔离实例的前端联调与回归。'
const LONG_TERM = '每次改动都能在隔离实例里被复核一遍。'
const SHORT_TERM = '- 复查两条回投的同一聊天回执\n- 把槽位改动补进回归'
{
  const res = await manage({
    action: 'post', postKey: 'demo:filled', operationId: 'ui-owner-filled',
    note: DUTY, longTerm: LONG_TERM, shortTasks: SHORT_TERM,
  })
  ok(res.status === 200 && res.body.ok === true, '三字段开岗要成功')
  const post = postsNamed('filled')[0]
  ok(post && post.note === DUTY, '职责必须落到账本 note（与 /duty 同一字段）')

  const file = path.join(projectRoot, 'progress', `${progressFileStem(post.postId)}.md`)
  ok(fs.existsSync(file), '有文件段内容时必须建出岗位工作文件')
  const text = fs.readFileSync(file, 'utf8')
  ok(text.startsWith(`post-id: ${post.postId}`), '文件头写完整 postId（读侧靠它校验归属）')
  ok(text.includes('## 本岗长期目标') && text.includes(LONG_TERM), '长期目标章节要写入正文')
  ok(text.includes('## 短期任务') && text.includes('把槽位改动补进回归'), '短期任务章节要写入正文')
  ok(res.body.material?.status === 'written', '回执要说清文件那一步写成了')

  /* 读回来：走总览的只读详情口（登录所有者 + 账本权限） */
  const read = await detail(post.postId, post.revision)
  ok(read.status === 200 && read.body.ok === true, '开完岗后 /hub/post 要能读到详情')
  const byLabel = new Map(read.body.sections.map((section) => [section.label, section.text]))
  ok(byLabel.get('岗位职责') === DUTY, '详情里的职责要与写入的一致')
  ok(byLabel.get('本岗长期目标') === LONG_TERM, '详情里的本岗长期目标要与写入的一致')
  ok(byLabel.get('短期任务') === SHORT_TERM.split('\n').join('\n'), '详情里的短期任务要与写入的一致')
  ok(byLabel.get('项目共同目标') === '让两个宿主的回执可重复核验。', '项目共同目标仍是项目自己的值（开岗没有改它）')
  ok(res.body.reread?.longTerm === LONG_TERM, '开岗回执本身就带重读结果，页面不用再猜')
}

/* 3. 项目共同目标：开岗只读显示，不改项目文件 */
{
  const projectBefore = fs.readFileSync(path.join(projectRoot, 'PROJECT.md'), 'utf8')
  const res = await manage({
    action: 'post', postKey: 'demo:goal-safe', operationId: 'ui-owner-goal-safe',
    note: '只管这个岗。', longTerm: '保持这条只读。',
    /* 有人硬塞一个项目目标字段：不接受它，也不报错（它不在契约里，被忽略才是对的）。 */
    projectGoal: '这条不该被写进项目文件',
  })
  ok(res.status === 200 && res.body.ok === true, '多出来的字段不影响开岗')
  ok(fs.readFileSync(path.join(projectRoot, 'PROJECT.md'), 'utf8') === projectBefore, '开岗不许改 PROJECT.md 一个字节')

  const form = await newpost('demo')
  ok(form.status === 200 && form.body.ok === true, '开岗表单能读到项目现状')
  ok(form.body.hasGoal === true && form.body.goal === '让两个宿主的回执可重复核验。', '表单显示的是项目现有目标')
}

/* 4. 未登录 / 非所有者：零写入 */
{
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const filesBefore = fs.readdirSync(path.join(projectRoot, 'progress')).sort()
  for (const [value, status] of [[{ rejection: 401 }, 401], [undefined, 403], [{ peer: { principal: { kind: 'viewer' } } }, 403]]) {
    admission = value
    const res = await manage({
      action: 'post', postKey: 'demo:denied', operationId: 'ui-owner-denied-1',
      note: '不该写进去', longTerm: '也不该', shortTasks: '都不该',
    })
    ok(res.status === status && res.body.ok !== true, `宿主没确认所有者时开岗必须被拒（期望 ${status}，实际 ${res.status}）`)
  }
  const deniedForm = await newpost('demo')
  ok(deniedForm.status === 403, '未确认所有者时连项目现状都不给')
  admission = admitted
  ok(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8') === before, '被拒的开岗不许改账本一个字节')
  ok(fs.readdirSync(path.join(projectRoot, 'progress')).sort().join('|') === filesBefore.join('|'), '被拒的开岗不许新建任何岗位文件')
  ok(postsNamed('denied').length === 0, '被拒的开岗不许留下岗位')
}

/* 5. 同一操作号重试：只开一个岗，且文件不被覆盖成第二份 */
{
  const body = {
    action: 'post', postKey: 'demo:retry', operationId: 'ui-owner-retry',
    note: '重试也只该有一条。', longTerm: '目标不该被覆盖。', shortTasks: '任务不该被覆盖。',
  }
  const first = await manage(body)
  const second = await manage(body)
  ok(first.body.ok === true && second.body.ok === true, '同号重试两次都要成功（回放）')
  ok(postsNamed('retry').length === 1, `同号重试只该有一个岗位（实际 ${postsNamed('retry').length}）`)
  const post = postsNamed('retry')[0]
  const file = path.join(projectRoot, 'progress', `${progressFileStem(post.postId)}.md`)
  const text = fs.readFileSync(file, 'utf8')
  ok((text.match(/## 本岗长期目标/g) || []).length === 1, '重试不许把章节写成两份')
  ok(/重放|已经写过|没有再次写入/.test(second.body.text), `第二次回执要说明这是重放（实际：${second.body.text.split('\n')[0]}）`)
  ok(second.body.material?.reason === 'already' || /没有覆盖/.test(second.body.text), '第二次回执要说明文件没有被覆盖')
}

/* 6. 字段校验：超长 / 非文本 ⇒ 400 且零写盘 */
{
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const tooLong = await manage({ action: 'post', postKey: 'demo:toolong', operationId: 'ui-owner-toolong', note: 'x'.repeat(5000) })
  ok(tooLong.status === 400 && tooLong.body.code === 'INVALID_FIELDS', '职责超长要 400 INVALID_FIELDS（不静默截断）')
  const wrongType = await manage({ action: 'post', postKey: 'demo:wrongtype', operationId: 'ui-owner-wrongtype', longTerm: 42 })
  ok(wrongType.status === 400 && wrongType.body.code === 'INVALID_FIELDS', '非文本字段要 400')
  ok(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8') === before, '校验失败要零写盘')
  ok(postsNamed('toolong').length === 0 && postsNamed('wrongtype').length === 0, '校验失败不许留下岗位')
}

/* 7. 文件已存在时不覆盖（重试只补缺） */
{
  const postName = 'exists-first'
  const first = await manage({
    action: 'post', postKey: `demo:${postName}`, operationId: 'ui-owner-exists-1',
    longTerm: '第一次写的目标。',
  })
  ok(first.body.ok === true, '第一次开岗成功')
  const post = postsNamed(postName)[0]
  const file = path.join(projectRoot, 'progress', `${progressFileStem(post.postId)}.md`)
  /* 模拟"有人已经在这个文件里补过东西"（真实场景：继任已经在维护了） */
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('第一次写的目标。', '别人后来补的目标。'), 'utf8')
  const second = await manage({
    action: 'post', postKey: `demo:${postName}`, operationId: 'ui-owner-exists-2',
    longTerm: '第二次想覆盖的目标。',
  })
  ok(second.body.ok === false, '同名再开必须被账本拒绝（名字项目内唯一）')
  ok(fs.readFileSync(file, 'utf8').includes('别人后来补的目标。'), '被拒的重试不许覆盖已有岗位文件')
  ok(second.body.material === undefined, '被拒时不回报"文件已写"，避免误导')
}

{
  const initial = await manage({ action: 'post', postKey: 'demo:reusable', operationId: 'ui-owner-reuse-initial', longTerm: 'Previous tenure.' })
  const previous = bookOf().posts[initial.body.postId]
  const previousFile = path.join(projectRoot, 'progress', `${progressFileStem(previous.postId)}.md`)
  const previousText = fs.readFileSync(previousFile, 'utf8')
  const terminating = await manage({ action: 'terminate', postId: previous.postId, revision: previous.revision, operationId: 'ui-owner-reuse-terminate' })
  ok(terminating.body.ok, '同名新建之前旧岗已经终结')
  const request = { action: 'post', postKey: 'demo:reusable', operationId: 'ui-owner-reuse-new', note: 'New scope.', longTerm: '## Goals\nKeep receiving.', shortTasks: 'Validate first delivery.' }
  const next = await manage(request)
  ok(next.body.ok && next.body.postId !== previous.postId, '用旧岗名称开新岗须分配新的岗位标识')
  ok(!!bookOf().posts[previous.postId].terminatedAt, '历史岗位仍是已终结')
  ok(fs.readFileSync(previousFile, 'utf8') === previousText, '旧岗位文件保持原样')
  ok(next.body.reread?.longTerm === '### Goals\nKeep receiving.' && next.body.reread?.shortTasks === request.shortTasks, '表单正文的 Markdown 标题不截断材料章节')
  ok((await manage(request)).body.postId === next.body.postId, '同一个操作号重试只回放新空岗')
  ok(!(await manage({ ...request, operationId: 'ui-owner-reuse-duplicate' })).body.ok, '已有活跃同名岗仍拒绝重复开岗')
}

{
  const request = { action: 'draft-post', postKey: 'demo:reviewer', brief: '持续负责回执验收', operationId: 'ui-owner-post-draft' }
  const main = openPost(stateDir, { project: 'demo', name: 'main', actorSessionId: LOCAL_ACTOR_ID })
  ok(main.ok && (await manage(request)).body.code === 'PROJECT_MAIN_UNAVAILABLE', '主岗空缺时明确说明，手填路径继续可用')
  const sessionId = 'session-project-main'
  ok(claimPost(stateDir, { postId: main.postId, actorSessionId: LOCAL_ACTOR_ID, targetSessionId: sessionId }).ok, '项目主岗交给测试会话')
  const prompts = []
  liveAgents.set(sessionId, { followup: (message) => prompts.push(message) })
  const before = JSON.stringify(bookOf())
  admission = { rejection: 401 }
  ok((await manage(request)).status === 401 && prompts.length === 0, '未登录用户不能触发主会话起草')
  admission = admitted
  ok((await manage({ ...request, brief: 'a\nb' })).status === 400 && prompts.length === 0, '请求需要一句话')
  const sent = await manage({ ...request, targetSessionId: 'session-fabricated' })
  ok(sent.body.ok && sent.body.status === 'delivered' && sent.body.lead.sessionId === sessionId, '起草请求投递给账本里的真实主会话')
  ok(prompts.length === 1 && prompts[0].content[0].text.includes(request.brief), '主会话收到用户原句')
  ok(prompts[0].content[0].text.includes('在这条聊天中回复') && prompts[0].content[0].text.includes('请勿开岗'), '请求主会话先起草供审阅')
  ok(JSON.stringify(bookOf()) === before && postsNamed('reviewer').length === 0, '起草独立于开岗，账本不改变')
  ok((await manage(request)).body.status === 'delivered' && prompts.length === 1, '相同操作号重试复用原投递回执')
  ok((await manage({ ...request, brief: 'different' })).body.code === 'DRAFT_CONFLICT' && prompts.length === 1, '同号不同草稿拒绝再次发消息')
  ok(loadInbox(stateDir, main.postId).records.find((record) => record.id === prompts[0].id)?.deliverySessionId === sessionId, '读回真实投递状态')
}

if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome
fs.rmSync(root, { recursive: true, force: true })

console.log(`[post-fields] 用例 ${passed} 条全部通过`)
