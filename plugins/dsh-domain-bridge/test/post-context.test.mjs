/**
 * B6 + B1 的后端验收：**项目材料确认**与**岗位正文读取**（2026-11-16）。
 *
 * 判据（对应任务书第 1 段与 B6/B1 的验收标准）：
 *   · `progress/<完整 postId 的 UTF-8 小写十六进制>.md` 是唯一路径规则；文件名与文件头都要对得上；
 *   · 换工作目录、换人之后仍读**同一份**材料；读的位置只由账本里已确认的项目根决定；
 *   · 无岗 / 前任 / 他岗 / 跨项目一律拒绝，且**不返回正文**；
 *   · 缺文件（未知）与明确的「暂无任务」（空闲）分开呈现；
 *   · `/project link` **只写项目记录**（项目根下所有文件字节不变），`/project fill` 只补缺失；
 *     知识库与 projectlog 已退出默认清单；
 *   · `board({postId})` 与 `/context` 共用同一条读取路径。
 *
 * 全部在 `os.tmpdir()` 的夹具里跑；不碰真实状态目录、不碰真实项目。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  PROGRESS_DIR,
  isEmptyBody,
  isInside,
  parseProgressHeader,
  progressFileStem,
  progressRelPath,
  readPostContext,
  sectionOf,
  splitSections,
} from '../lib/core/post-context.js'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { buildCommandDefs } from '../lib/adapters/dsh/commands.js'
import { runInitialize } from '../lib/adapters/dsh/bootstrap.js'
import { rememberProjectFacts } from '../lib/core/project-facts.js'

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

const TS = '2026-11-16T01:02:03.000Z'
const tempDirs = []
function tmp(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `b1ctx-${tag}-`))
  tempDirs.push(dir)
  return dir
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}
/** 目录下所有文件的 `{相对路径: sha256}`（用来证明"一个字节都没动"）。 */
function fileHashes(root) {
  const out = {}
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(abs)
      else if (entry.isFile()) {
        out[path.relative(root, abs).replace(/\\/g, '/')] = createHash('sha256').update(fs.readFileSync(abs)).digest('hex')
      }
    }
  }
  if (fs.existsSync(root)) walk(root)
  return out
}
function postShape(o = {}) {
  return {
    name: 'x',
    layer: 'domain',
    project: 'qidongchengxu',
    ownerSessionId: null,
    since: null,
    by: null,
    note: '',
    createdAt: TS,
    createdBy: 'seed',
    revision: 1,
    lastOperationId: null,
    pendingHandoff: null,
    meta: {},
    history: [],
    terminatedAt: null,
    terminatedBy: null,
    terminateNote: null,
    ...o,
  }
}

const OWNER = 'session-owner-1'
const OTHER = 'session-other-2'
const BOSS = 'session-boss-9'
const STRANGER = 'session-stranger-3'
const HEX = Buffer.from('qidongchengxu:p1', 'utf8').toString('hex')

/**
 * 世界夹具：项目根下**两处** `PROJECT.md`（根上是指针、子目录里是真内容），
 * 岗位文件在项目根 `progress/`。账本已确认根与骨架位置（＝纳管之后的状态）。
 */
function makeWorld(tag = 'w', { confirm = true, progressBody = null, headerPostId = 'qidongchengxu:p1' } = {}) {
  const base = tmp(tag)
  const root = path.join(base, 'qidongchengxu')
  write(path.join(root, 'PROJECT.md'), '# qidongchengxu\n\n> 根目录这份是指针：材料在 `model-manager-package/` 下。\n\n## 当前状态\n\n- 指针页，不是正文。\n')
  write(
    path.join(root, 'model-manager-package', 'PROJECT.md'),
    [
      '# qidongchengxu（真内容）',
      '',
      '## 项目共同目标',
      '让旧配置在桌面端离线可回归。',
      '',
      '## 项目约束',
      '测试只用本地脱敏样例。',
      '',
      '## 跨岗事项',
      '数据岗提供样例，回归岗验证。',
      '',
    ].join('\n'),
  )
  const postFile = path.join(root, PROGRESS_DIR, `${HEX}.md`)
  write(
    postFile,
    progressBody === null
      ? [
          `post-id: ${headerPostId}`,
          '',
          '## 本岗长期目标',
          '维护可重复执行的回归用例。',
          '',
          '## 短期任务',
          '',
          '### 验证旧配置兼容',
          '- 来源：项目主岗分派',
          '- 完成标准：三份旧配置均可加载',
          '- 当前进展：已验证两份',
          '- 下一步：补跑第三份',
          '',
        ].join('\n')
      : progressBody,
  )
  const stateDir = path.join(base, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const book = {
    schemaVersion: 2,
    updatedAt: TS,
    seq: { qidongchengxu: 2, other: 1 },
    posts: {
      'qidongchengxu:system': { postId: 'qidongchengxu:system', ...postShape({ name: 'system', layer: 'system', ownerSessionId: BOSS, revision: 2 }) },
      'qidongchengxu:main': { postId: 'qidongchengxu:main', ...postShape({ name: 'project', layer: 'project', ownerSessionId: 'session-main-4', revision: 3 }) },
      'qidongchengxu:p1': {
        postId: 'qidongchengxu:p1',
        ...postShape({ name: 'p1', ownerSessionId: OWNER, revision: 7, note: '维护回归用例，遇到跨岗依赖先协调。' }),
      },
      'qidongchengxu:p2': { postId: 'qidongchengxu:p2', ...postShape({ name: 'p2', ownerSessionId: OTHER, revision: 2 }) },
      'qidongchengxu:vacant': { postId: 'qidongchengxu:vacant', ...postShape({ name: 'vacant', ownerSessionId: null, revision: 1 }) },
      'other:p1': { postId: 'other:p1', ...postShape({ name: 'p1', project: 'other', ownerSessionId: STRANGER, revision: 1 }) },
      'other:main': { postId: 'other:main', ...postShape({ name: 'project', layer: 'project', project: 'other', ownerSessionId: 'session-othermain-5', revision: 1 }) },
    },
    projects: confirm
      ? {
          'prj-qd': {
            projectId: 'prj-qd',
            name: 'qidongchengxu',
            createdAt: TS,
            createdBy: null,
            aliases: [],
            root,
            skeleton: { root: 'model-manager-package', projectFile: 'PROJECT.md' },
          },
          'prj-other': { projectId: 'prj-other', name: 'other', createdAt: TS, createdBy: null, aliases: [], root: path.join(base, 'other') },
        }
      : {},
  }
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
  return { base, root, stateDir, postFile, systemRoot: path.join(base, 'sys') }
}
const bookOf = (stateDir) => JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))

/** 假 ctx：工具层只需要 `tools.get('send')` 与 `get('agents')`。 */
function fakeCtx(sendDef = null) {
  const tools = new Map()
  if (sendDef) tools.set('send', sendDef)
  return { tools: { get: (name) => tools.get(name) || null }, get: (name) => (name === 'tools' ? { get: (n) => tools.get(n) || null } : null) }
}
const agentOf = (id, cwd) => ({ id, session: { header: { cwd } } })

/* --------------------------------------------------------------- 1. 路径与解析的纯函数 */

await kase('P1', '岗位文件名＝完整 postId 的 UTF-8 小写十六进制，不含分隔符、不随大小写归并', () => {
  eq(progressFileStem('example:p7'), '6578616d706c653a7037', 'example:p7 的编码')
  eq(progressFileStem('Example:P7'), Buffer.from('Example:P7', 'utf8').toString('hex'), '大小写不同 ⇒ 编码不同（Windows 上必须仍是两个文件）')
  ok(!PROGRESS_DIR.includes('\\') && !PROGRESS_DIR.includes('/'), '目录名不带分隔符')
  eq(progressRelPath('example:p7'), 'progress/6578616d706c653a7037.md', '相对路径以项目根为准')
  eq(progressRelPath(''), '', '空 postId 不编造路径')
})

await kase('P2', '文件头解析与章节切分：认 `post-id:`、认二级标题、区分「空」与「没这一节」', () => {
  eq(parseProgressHeader('post-id: qidongchengxu:p1\n\n## x').postId, 'qidongchengxu:p1', '正常文件头')
  eq(parseProgressHeader('post-id：qidongchengxu:p1').error, null, '中文冒号也认（手写常见）')
  eq(parseProgressHeader('# 没有头\n').error, 'header-missing', '没有文件头')
  eq(parseProgressHeader('post-id: p1').error, 'header-invalid', '没有冒号的岗位 id 判非法')
  const sections = splitSections('# 标题\n\n## 本岗长期目标\n目标正文\n\n### 子条目\n细节\n\n## 短期任务\n- 一条\n')
  eq(sections.map((s) => s.title), ['本岗长期目标', '短期任务'], '只认二级标题')
  eq(sectionOf(sections, '本岗长期目标').body, '目标正文\n\n### 子条目\n细节', '章节正文保留子条目')
  eq(sectionOf(sections, ['不存在的', '短期任务']).title, '短期任务', '按候选标题找')
  ok(isEmptyBody(''), '空白为空')
  ok(isEmptyBody('(empty)'), '(empty) 为空')
  ok(isEmptyBody('暂无'), '「暂无」为空')
  ok(isEmptyBody('<!-- 注释 -->'), '只有注释为空')
  ok(!isEmptyBody('- 一条真实任务'), '真实任务不为空')
})

await kase('P3', '路径围栏：`..` 与绝对路径都判在根外', () => {
  const root = tmp('fence')
  ok(isInside(root, path.join(root, 'progress', 'a.md')), '根内文件')
  ok(isInside(root, root), '根本身算根内')
  ok(!isInside(root, path.join(root, '..', 'x.md')), '父目录路径在根外')
  ok(!isInside(root, path.resolve(root, '..', '..', 'x.md')), '多级逃逸在根外')
  ok(!isInside('', path.join(root, 'a.md')), '没有根 ⇒ 一律不算根内')
})

/* --------------------------------------------------------------- 2. 正文读取 */

await kase('R1', '现任读自己的岗：职责来自账本、项目目标来自已确认的 PROJECT.md、任务来自 progress 文件', () => {
  const w = makeWorld('r1')
  const out = readPostContext({ stateDir: w.stateDir, postId: 'qidongchengxu:p1', actorSessionId: OWNER })
  eq(out.ok, true, `应当读成功（${out.message || ''}）`)
  eq(out.as.role, 'owner', '身份判成现任')
  eq(out.duty.text, '维护回归用例，遇到跨岗依赖先协调。', '职责取自账本 post.note')
  eq(out.duty.source, 'posts.json#post.note', '职责来源写清楚')
  eq(out.project.root, w.root.replace(/\\/g, '/').toLowerCase(), '项目根来自账本确认的 root（账本里是规范化的绝对路径）')
  ok(out.project.projectFile.endsWith(path.join('model-manager-package', 'PROJECT.md')), `项目目标文件必须是确认过的子目录那份（实际 ${out.project.projectFile}）`)
  eq(out.project.sections['项目共同目标'].text, '让旧配置在桌面端离线可回归。', '项目共同目标读到了')
  eq(out.project.sections['项目约束'].text, '测试只用本地脱敏样例。', '项目约束读到了')
  eq(out.project.legacy['当前状态'], undefined, '子目录那份没有旧章节 ⇒ legacy 为空（根指针页不该被读成正文）')
  eq(out.own.status, 'present', '岗位文件在位')
  eq(out.own.longTerm.text, '维护可重复执行的回归用例。', '本岗长期目标')
  ok(out.own.shortTasks.text.includes('验证旧配置兼容'), '短期任务保留了条目')
  eq(out.own.shortTasks.empty, false, '有任务 ⇒ 不是"暂无"')
  ok(out.summary.includes('qidongchengxu:p1') && out.summary.includes('让旧配置在桌面端离线可回归'), '摘要包含岗位与项目目标')
  ok(!out.gaps.some((g) => g.code === 'post-file-missing'), '在位的文件不该报缺失')
})

await kase('R2', '同一份材料：从项目根与从子目录开会话，读到的岗位文件是同一个绝对路径', async () => {
  const w = makeWorld('r2')
  const fromRoot = readPostContext({ stateDir: w.stateDir, postId: 'qidongchengxu:p1', actorSessionId: OWNER })
  const fromSub = readPostContext({ stateDir: w.stateDir, postId: 'qidongchengxu:p1', actorSessionId: OWNER })
  eq(fromRoot.own.path, fromSub.own.path, '两次读取的绝对路径相同（cwd 不参与定位）')
  const defs = buildCommandDefs({}, { config: { stateDir: w.stateDir }, primitives: {}, runInitialize })
  const command = defs.find((d) => d.name === 'context')
  const viaRoot = await command.handler({ agent: agentOf(OWNER, w.root), rawInput: '' })
  const viaSub = await command.handler({ agent: agentOf(OWNER, path.join(w.root, 'model-manager-package')), rawInput: '' })
  eq(viaRoot.kind, 'success', `从项目根读应成功（${viaRoot.text}）`)
  eq(viaSub.kind, 'success', `从子目录读也应成功（${viaSub.text}）`)
  const line = (text) => String(text).split('\n').find((l) => l.includes('岗位文件：'))
  eq(line(viaRoot.text), line(viaSub.text), '两个工作目录报出的岗位文件是同一行（同一份材料）')
})

await kase('R3', '权限：他岗现任 / 前任 / 无岗陌生人 / 空岗普通会话都读不到正文', () => {
  const w = makeWorld('r3')
  const other = readPostContext({ stateDir: w.stateDir, postId: 'qidongchengxu:p1', actorSessionId: OTHER })
  eq(other.ok, false, '另一个普通岗的现任不能读')
  eq(other.code, 'AUTHORITY_DENIED', '错误码')
  eq(other.duty, undefined, '拒绝时不许带正文')
  const stranger = readPostContext({ stateDir: w.stateDir, postId: 'qidongchengxu:p1', actorSessionId: STRANGER })
  eq(stranger.ok, false, '跨项目普通岗不能读')
  const vacant = readPostContext({ stateDir: w.stateDir, postId: 'qidongchengxu:vacant', actorSessionId: STRANGER })
  eq(vacant.ok, false, '空岗的正文也不给普通会话')
  ok(String(vacant.message).includes('空岗'), '空岗回执要说清是空岗')

  // 前任：换任之后原会话不再是现任
  const book = bookOf(w.stateDir)
  book.posts['qidongchengxu:p1'].ownerSessionId = OTHER
  book.posts['qidongchengxu:p1'].revision += 1
  book.posts['qidongchengxu:p2'].ownerSessionId = null
  fs.writeFileSync(path.join(w.stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
  const former = readPostContext({ stateDir: w.stateDir, postId: 'qidongchengxu:p1', actorSessionId: OWNER })
  eq(former.ok, false, '前任按原任职身份读取 ⇒ 拒绝（B1 验收：换任后旧任失去该次任职的权限）')
})

await kase('R4', '管理主体可读：体系主读普通岗；项目主读本项目；项目主读别的项目被拒', () => {
  const w = makeWorld('r4')
  const bySystem = readPostContext({ stateDir: w.stateDir, postId: 'qidongchengxu:p1', actorSessionId: BOSS })
  eq(bySystem.ok, true, '体系主可读普通岗正文')
  eq(bySystem.as.role, 'manager', '身份标成 manager')
  eq(bySystem.own.shortTasks.text.includes('验证旧配置兼容'), true, '管理者也能看到任务正文')
  const byProjectMain = readPostContext({ stateDir: w.stateDir, postId: 'qidongchengxu:p1', actorSessionId: 'session-main-4' })
  eq(byProjectMain.ok, true, '本项目项目主可读')
  const crossProject = readPostContext({ stateDir: w.stateDir, postId: 'qidongchengxu:p1', actorSessionId: 'session-othermain-5' })
  eq(crossProject.ok, false, '别的项目项目主不许读（项目层边界）')
})

await kase('R5', '文件头不符 / 缺文件 / 明确暂无任务：三种情况分开呈现', () => {
  const bad = makeWorld('r5bad', { headerPostId: 'qidongchengxu:p9' })
  const out = readPostContext({ stateDir: bad.stateDir, postId: 'qidongchengxu:p1', actorSessionId: OWNER })
  eq(out.ok, true, '职责与项目目标仍可读（不因为岗位文件坏了就整份拒绝）')
  eq(out.own.status, 'invalid', '岗位文件判为不可用')
  ok(out.gaps.some((g) => g.code === 'post-file-post-mismatch'), `必须报文件头不符（实际 ${out.gaps.map((g) => g.code).join(',')}）`)
  eq(out.own.shortTasks, null, '文件头不符时不许把别人的任务当成本岗任务')

  const missing = makeWorld('r5miss')
  fs.rmSync(missing.postFile, { force: true })
  const miss = readPostContext({ stateDir: missing.stateDir, postId: 'qidongchengxu:p1', actorSessionId: OWNER })
  eq(miss.ok, true, '缺文件不是"读失败"：职责与项目目标仍返回')
  eq(miss.own.status, 'missing', '缺文件 ⇒ missing（未知）')
  ok(miss.gaps.some((g) => g.code === 'post-file-missing'), '缺文件有明确缺项码')

  const explicitEmpty = makeWorld('r5empty', {
    progressBody: 'post-id: qidongchengxu:p1\n\n## 本岗长期目标\n（空）\n\n## 短期任务\n\n(empty)\n',
  })
  const empty = readPostContext({ stateDir: explicitEmpty.stateDir, postId: 'qidongchengxu:p1', actorSessionId: OWNER })
  eq(empty.own.shortTasks.empty, true, '明确暂无任务 ⇒ empty:true')
  ok(!empty.gaps.some((g) => g.code === 'post-file-missing'), '暂无任务不许被报成缺文件')
  ok(empty.summary.includes('暂无任务'), `摘要要写成"明确暂无任务"（实际 ${empty.summary}）`)
})

await kase('R6', '项目根未确认 / PROJECT.md 缺失：报缺项但岗位文件仍独立返回', () => {
  const w = makeWorld('r6', { confirm: false })
  const out = readPostContext({ stateDir: w.stateDir, postId: 'qidongchengxu:p1', actorSessionId: OWNER })
  eq(out.ok, true, '没有确认根时读取本身仍成立（职责在账本里）')
  eq(out.project.root, null, '没有确认根 ⇒ 项目根为 null（不猜）')
  ok(out.gaps.some((g) => g.code === 'project-root-unknown'), '明确报"项目根未知"')
  eq(out.own.status, 'missing', '没有根 ⇒ 岗位文件也无从定位（不当成"暂无任务"）')
})

await kase('R7', '旧 PROJECT.md（只有当前状态/下一步）仍读出 legacy 章节，新章节如实报缺失', () => {
  const base = tmp('r7')
  const root = path.join(base, 'legacy')
  write(path.join(root, 'PROJECT.md'), '# legacy\n\n## 当前状态\n\n- 做到哪了\n\n## 下一步\n\n- 接下来\n')
  const stateDir = path.join(base, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(
    path.join(stateDir, 'posts.json'),
    JSON.stringify({
      schemaVersion: 2,
      updatedAt: TS,
      seq: { legacy: 1 },
      posts: { 'legacy:p1': { postId: 'legacy:p1', ...postShape({ name: 'p1', project: 'legacy', ownerSessionId: OWNER }) } },
      projects: { 'prj-l': { projectId: 'prj-l', name: 'legacy', createdAt: TS, createdBy: null, aliases: [], root } },
    }),
    'utf8',
  )
  const out = readPostContext({ stateDir, postId: 'legacy:p1', actorSessionId: OWNER })
  eq(out.project.legacy['当前状态'].text, '- 做到哪了', '兼容读取「当前状态」')
  eq(out.project.legacy['下一步'].text, '- 接下来', '兼容读取「下一步」')
  eq(out.project.sections['项目共同目标'], null, '新章节没有 ⇒ null（不是空字符串）')
  ok(out.gaps.some((g) => g.code === 'project-section-missing:项目共同目标'), '缺新章节有明确缺项')
})

/* --------------------------------------------------------------- 3. 会话入口：board({postId}) 与 /context */

await kase('T1', '`board({postId})` 走同一条读取路径：现任可读、陌生人被拒、不带 postId 仍是概况', async () => {
  const w = makeWorld('t1')
  const tools = buildPostOwnerTools(fakeCtx(), { stateDir: w.stateDir })
  const asOwner = await tools.board.execute({ postId: 'qidongchengxu:p1' }, { agent: agentOf(OWNER, w.root) })
  eq(asOwner.ok, true, `现任读正文应成功（${asOwner.message}）`)
  eq(asOwner.detail.context.postId, 'qidongchengxu:p1', '返回的正文属于目标岗位')
  eq(asOwner.zeroWrite, true, '正文读取一个字节都不写')
  const asStranger = await tools.board.execute({ postId: 'qidongchengxu:p1' }, { agent: agentOf(STRANGER, w.root) })
  eq(asStranger.ok, false, '陌生人读正文被拒')
  eq(asStranger.code, 'AUTHORITY_DENIED', '拒绝码')
  const overview = await tools.board.execute({}, { agent: agentOf(STRANGER, w.root) })
  eq(overview.ok, true, '概况仍然任何会话都能看（保留 board() 原语义）')
  ok(overview.detail.board && Array.isArray(overview.detail.board.posts), '概况里有岗位表')
})

await kase('T2', '`/context` 会话命令：现任成功并给出岗位文件相对路径；无岗且没写岗位时给出下一步', async () => {
  const w = makeWorld('t2')
  const defs = buildCommandDefs({}, { config: { stateDir: w.stateDir }, primitives: {}, runInitialize })
  const command = defs.find((d) => d.name === 'context')
  const okOut = await command.handler({ agent: agentOf(OWNER, w.root), rawInput: 'qidongchengxu:p1' })
  eq(okOut.kind, 'success', `应成功（${okOut.text}）`)
  ok(String(okOut.text).includes(`progress\\${HEX}.md`) || String(okOut.text).includes(`progress/${HEX}.md`), `回执要点名岗位文件（绝对路径，实际 ${okOut.text}）`)
  const none = await command.handler({ agent: agentOf('session-nobody-7', w.root), rawInput: '' })
  eq(none.kind, 'error', '无岗且没写岗位 ⇒ 报错并说下一步')
})

/* --------------------------------------------------------------- 4. /project 材料确认与补全 */

await kase('B1', '`/project check` 只读：报根、PROJECT.md、骨架来源与候选，且一个字节都不写', async () => {
  const w = makeWorld('b1', { confirm: false })
  const before = fileHashes(w.root)
  const defs = buildCommandDefs({}, { config: { stateDir: w.stateDir, systemRoot: w.systemRoot }, primitives: {}, runInitialize })
  const command = defs.find((d) => d.name === 'project')
  const out = await command.handler({ agent: agentOf(BOSS, w.root), rawInput: 'check qidongchengxu' })
  eq(out.kind, 'success', `check 应成功（${out.text}）`)
  ok(String(out.text).includes('项目根'), '回执里报项目根')
  eq(fileHashes(w.root), before, 'check 必须一个字节都不写')
})

await kase('B2', '`/project link` 只写项目记录：确认子目录那份 PROJECT.md，项目根下所有文件字节不变', async () => {
  const w = makeWorld('b2', { confirm: false })
  const before = fileHashes(w.root)
  const postsBefore = bookOf(w.stateDir).posts
  const defs = buildCommandDefs({}, { config: { stateDir: w.stateDir, systemRoot: w.systemRoot }, primitives: {}, runInitialize })
  const command = defs.find((d) => d.name === 'project')
  const out = await command.handler({
    agent: agentOf(BOSS, w.root),
    rawInput: `link qidongchengxu --root ${w.root} --project-file model-manager-package/PROJECT.md`,
  })
  eq(out.kind, 'success', `link 应成功（${out.text}）`)
  const book = bookOf(w.stateDir)
  const entry = Object.values(book.projects || {}).find((p) => p.name === 'qidongchengxu')
  ok(entry, '项目记录已建立')
  eq(entry.root.toLowerCase(), w.root.replace(/\\/g, '/').toLowerCase(), '记下了确认的项目根（规范化后的绝对路径）')
  eq(entry.skeleton.root, 'model-manager-package', '记下了 PROJECT.md 的相对位置（目录）')
  eq(entry.skeleton.projectFile, 'PROJECT.md', '记下了文件名')
  eq(fileHashes(w.root), before, '项目根下所有文件必须一字未动（登记只写项目记录）')
  eq(book.posts, postsBefore, '岗位账本不受影响')
  // 登记之后，正文读取就该走子目录那份
  const ctx = readPostContext({ stateDir: w.stateDir, postId: 'qidongchengxu:p1', actorSessionId: OWNER })
  eq(ctx.project.sections['项目共同目标'].text, '让旧配置在桌面端离线可回归。', '登记后读到的是真内容，不是根指针')
})

await kase('B3', '`/project link` 的拒绝路径：指认不存在的 PROJECT.md / 根不存在 / 普通岗越权 —— 全部零写盘', async () => {
  const w = makeWorld('b3', { confirm: false })
  const postsBytes = fs.readFileSync(path.join(w.stateDir, 'posts.json'))
  const defs = buildCommandDefs({}, { config: { stateDir: w.stateDir, systemRoot: w.systemRoot }, primitives: {}, runInitialize })
  const command = defs.find((d) => d.name === 'project')
  const missingFile = await command.handler({
    agent: agentOf(BOSS, w.root),
    rawInput: `link qidongchengxu --root ${w.root} --project-file docs/NO-SUCH.md`,
  })
  eq(missingFile.kind, 'error', '指认不存在的 PROJECT.md ⇒ 拒绝')
  const missingRoot = await command.handler({ agent: agentOf(BOSS, w.root), rawInput: `link qidongchengxu --root ${path.join(w.base, 'not-there')}` })
  eq(missingRoot.kind, 'error', '根不存在 ⇒ 拒绝（不替人建目录）')
  const denied = await command.handler({ agent: agentOf(OWNER, w.root), rawInput: `link qidongchengxu --root ${w.root}` })
  eq(denied.kind, 'error', '普通岗现任没有项目材料维护权')
  ok(String(denied.text).includes('权限'), `回执说清是权限问题（实际 ${denied.text}）`)
  eq(fs.readFileSync(path.join(w.stateDir, 'posts.json')), postsBytes, '三次拒绝之后账本一个字节不变')
})

await kase('B4', '`/project fill`：未确认根时拒绝；确认后只补缺失（不建知识库/projectlog，不覆盖已有 PROJECT.md）', async () => {
  const w = makeWorld('b4', { confirm: false })
  const defs = buildCommandDefs({}, { config: { stateDir: w.stateDir, systemRoot: w.systemRoot }, primitives: {}, runInitialize })
  const command = defs.find((d) => d.name === 'project')
  const beforeRoot = await command.handler({ agent: agentOf(BOSS, w.root), rawInput: 'fill qidongchengxu' })
  eq(beforeRoot.kind, 'error', '没有确认根 ⇒ 不补材料（不向猜测目录写）')

  const link = await command.handler({
    agent: agentOf(BOSS, w.root),
    rawInput: `link qidongchengxu --root ${w.root} --project-file model-manager-package/PROJECT.md`,
  })
  eq(link.kind, 'success', `先确认位置（${link.text}）`)
  const realProjectMd = fs.readFileSync(path.join(w.root, 'model-manager-package', 'PROJECT.md'))
  const before = fileHashes(w.root)
  const filled = await command.handler({ agent: agentOf(BOSS, w.root), rawInput: 'fill qidongchengxu' })
  eq(filled.kind, 'success', `补全应成功（${filled.text}）`)
  eq(fs.readFileSync(path.join(w.root, 'model-manager-package', 'PROJECT.md')), realProjectMd, '已有 PROJECT.md 内容一字不改')
  // 骨架条目按**确认过的骨架根**算：`PROJECT.md` 在 `model-manager-package/`，`提案/` 也随之落在那里；
  // `.gitignore` 永远在项目根（它跟着仓库走，不跟骨架走）。
  ok(fs.statSync(path.join(w.root, 'model-manager-package', '提案')).isDirectory(), '缺失的 提案/ 被补到确认过的骨架位置')
  ok(!fs.existsSync(path.join(w.root, 'KNOWLEDGE')) && !fs.existsSync(path.join(w.root, 'KNOWLEDGE.md')), '知识库不在默认清单 ⇒ 不创建')
  ok(!fs.existsSync(path.join(w.root, 'projectlog')), 'projectlog 不在默认清单 ⇒ 不创建')
  const after = fileHashes(w.root)
  const changed = Object.keys(after).filter((rel) => before[rel] !== after[rel]).sort()
  ok(changed.every((rel) => rel.startsWith('model-manager-package/提案') || rel === '.gitignore'), `只有缺失项被创建（实际变化：${changed.join(',')}）`)
})

await kase('B5', '`/project fill` 不覆盖已确认的骨架位置（真机抓到的回归：一次补全把子目录改回根）', async () => {
  const w = makeWorld('b5', { confirm: true })
  const defs = buildCommandDefs({}, { config: { stateDir: w.stateDir, systemRoot: w.systemRoot }, primitives: {}, runInitialize })
  const command = defs.find((d) => d.name === 'project')
  const beforeEntry = Object.values(bookOf(w.stateDir).projects).find((p) => p.name === 'qidongchengxu')
  const filled = await command.handler({ agent: agentOf(BOSS, w.root), rawInput: 'fill qidongchengxu' })
  eq(filled.kind, 'success', `补全应成功（${filled.text}）`)
  const afterEntry = Object.values(bookOf(w.stateDir).projects).find((p) => p.name === 'qidongchengxu')
  eq(afterEntry.skeleton.root, 'model-manager-package', '账本里已确认的骨架位置必须原样保留')
  eq(afterEntry.skeleton.root, beforeEntry.skeleton.root, '补全前后骨架位置一致')
  // 补全按**确认过的位置**检查：子目录那份已存在 ⇒ 不新建、不改写；根上的指针页也不动。
  ok(fs.existsSync(path.join(w.root, 'model-manager-package', 'PROJECT.md')), '子目录真内容仍在')
  ok(fs.readFileSync(path.join(w.root, 'model-manager-package', 'PROJECT.md'), 'utf8').includes('让旧配置在桌面端离线可回归'), '内容未被覆盖')
})

await kase('B6', '`rememberProjectFacts` 在 `stateDir` 为空时按 `stateRoot()` 解析（真机抓到的回归：部署配置通常不写 stateDir）', async () => {
  const home = tmp('b6home')
  const prev = process.env.DSH_DOMAIN_BRIDGE_HOME
  process.env.DSH_DOMAIN_BRIDGE_HOME = home
  try {
    const out = rememberProjectFacts('', { project: 'envproj', root: path.join(home, 'proj'), source: 'confirmed', actorSessionId: BOSS })
    eq(out.ok, true, `应当写成功（${out.reason || ''} ${out.message || ''}）`)
    ok(fs.existsSync(path.join(home, 'state', 'posts.json')), '账本落在 <home>/state/posts.json')
  } finally {
    if (prev === undefined) delete process.env.DSH_DOMAIN_BRIDGE_HOME
    else process.env.DSH_DOMAIN_BRIDGE_HOME = prev
  }
})

/* --------------------------------------------------------------- 收尾 */

for (const dir of tempDirs) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
console.log(`[post-context] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed) {
  for (const f of failures) console.log(`  - ${f.id} ${f.title}：${f.message}`)
  process.exit(1)
}
