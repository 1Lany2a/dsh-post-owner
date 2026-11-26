/**
 * B6 补办 · 「根上指针 + 子目录正文」两处候选、登记回执、材料摘要（2026-11-16）。
 *
 * 判据（对照架构复核的失败项）：
 *   · `check` 必须把**两处** `PROJECT.md` 都列出来，并说清各自用途（指针 / 正文），
 *     而不是根上有就短路成一份；
 *   · `link` 的回执必须印**账本实际保存**的相对位置（子目录就是子目录），并给出登记前后的
 *     材料摘要对照（只记账、不动文件）；
 *   · 候选探查是**只读**的，且只在显式要探查时才扫子目录（`/state` 每轮都调，不为它加全树扫描）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  materialSnapshot,
  projectFileCandidates,
  resolveProjectFacts,
} from '../lib/core/project-facts.js'
import { buildCommandDefs } from '../lib/adapters/dsh/commands.js'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { runInitialize } from '../lib/adapters/dsh/bootstrap.js'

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
    console.log(`[FAIL] ${id} ${title} — ${error && error.message ? error.message : error}`)
  }
}

/* --------------------------------------------------------------- 夹具 */

const TS = '2026-11-16T02:03:04.000Z'
const BOSS = 'session-boss-9'
const tempDirs = []
function tmp(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `b6cand-${tag}-`))
  tempDirs.push(dir)
  return dir
}
function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text, 'utf8')
}

/**
 * 真实形态：项目根上有一份**指针**，正文在 `model-manager-package/` 子目录里。
 * 根上那份是旧样例的写法（一句话指向正文），子目录那份才有「项目共同目标」。
 */
function makeSample(tag) {
  const base = tmp(tag)
  const root = path.join(base, 'qidongchengxu')
  write(
    path.join(root, 'PROJECT.md'),
    '# qidongchengxu\n\n本项目的共同目标与约束见 `model-manager-package/PROJECT.md`。\n',
  )
  write(
    path.join(root, 'model-manager-package', 'PROJECT.md'),
    '# 旧配置回归包\n\n## 项目共同目标\n\n三份脱敏旧配置都能被加载器读通。\n\n## 项目约束\n\n只用本地样例。\n\n## 跨岗事项\n\n回归岗出报告，数据岗给样例。\n',
  )
  write(path.join(root, 'model-manager-package', 'configs', 'config-a.json'), '{}\n')
  write(path.join(root, 'model-manager-package', 'src', 'check-legacy.mjs'), '// check\n')
  const stateDir = path.join(base, 'state')
  fs.mkdirSync(stateDir, { recursive: true })
  const book = {
    schemaVersion: 2,
    updatedAt: TS,
    seq: { qidongchengxu: 2 },
    posts: {
      'qidongchengxu:p1': {
        postId: 'qidongchengxu:p1',
        name: 'system',
        layer: 'system',
        project: 'qidongchengxu',
        ownerSessionId: BOSS,
        since: TS,
        by: null,
        note: '',
        createdAt: TS,
        createdBy: 'seed',
        revision: 2,
        lastOperationId: null,
        pendingHandoff: null,
        meta: {},
        history: [],
        terminatedAt: null,
      },
    },
    projects: {},
  }
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
  return { base, root, stateDir, tag }
}
const bookOf = (stateDir) => JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
const agentOf = (id, cwd) => ({ id, session: { header: { cwd } } })

function makeCommands(w) {
  const tools = new Map()
  const ctx = {
    tools: { get: (name) => tools.get(name) || null },
    get: (name) => (name === 'tools' ? { get: (n) => tools.get(n) || null } : null),
  }
  const prims = buildPostOwnerTools(ctx, { stateDir: w.stateDir })
  const defs = buildCommandDefs(ctx, { config: { stateDir: w.stateDir, systemRoot: path.join(w.base, 'sys') }, primitives: prims, defs: {}, runInitialize })
  return { project: defs.find((d) => d.name === 'project') }
}

/* --------------------------------------------------------------- 1. 候选清单 */

await kase('Q1', 'projectFileCandidates：两处都列出来，根上标"指针"、子目录标"正文"', () => {
  const w = makeSample('q1')
  const list = projectFileCandidates(w.root)
  eq(list.length, 2, `应列出两处候选（实际 ${list.map((item) => item.rel).join(',')}）`)
  const rootItem = list.find((item) => item.rel === '.')
  const subItem = list.find((item) => item.rel === 'model-manager-package')
  ok(rootItem && subItem, '两处都要在清单里')
  eq(rootItem.purpose, 'pointer', '根上那份是指针')
  ok(rootItem.purposeNote.includes('model-manager-package/PROJECT.md'), `指针要指出去哪（实际 ${rootItem.purposeNote}）`)
  eq(subItem.purpose, 'body', '子目录那份是正文')
  ok(subItem.purposeNote.includes('项目共同目标'), `正文要给出判据（实际 ${subItem.purposeNote}）`)
  ok(subItem.bookmarks === undefined, '不额外发明字段')
})

await kase('Q2', 'resolveProjectFacts：scanBelow 打开才扫子目录；不开就只有账本/标准位置那一条', () => {
  const w = makeSample('q2')
  const shallow = resolveProjectFacts({ project: 'qidongchengxu', root: w.root, discover: true })
  eq(shallow.projectFiles, [], '默认不扫（/state 每轮都调，成本要守住）')
  const deep = resolveProjectFacts({ project: 'qidongchengxu', root: w.root, discover: true, scanBelow: true })
  eq(deep.projectFiles.length, 2, '探查档要列全两处')
  ok(
    (deep.notes || []).some((note) => note.includes('两处') || note.includes('2 处')),
    `notes 要说清有歧义（实际 ${JSON.stringify(deep.notes)}）`,
  )
  // 短路仍然成立：没确认账本时骨架位置仍按"标准位置"算（根上就有），候选只是线索。
  eq(deep.skeletonSource, 'root', '骨架仍按标准位置理解')
})

await kase('Q3', 'materialSnapshot：同一份材料两次指纹一致；动一个字节就不一致', () => {
  const w = makeSample('q3')
  const a = materialSnapshot(w.root)
  const b = materialSnapshot(w.root)
  eq(a.digest, b.digest, '没动就一致')
  eq(a.files, 4, `样本有 4 个文件（实际 ${a.files}）`)
  write(path.join(w.root, 'model-manager-package', 'configs', 'config-a.json'), '{"x":1}\n')
  const c = materialSnapshot(w.root)
  ok(c.digest !== a.digest, '内容变了指纹就得变')
})

/* --------------------------------------------------------------- 2. check / link 回执 */

await kase('Q4', '/project check：回执列出两处候选及用途，并说明只是线索', async () => {
  const w = makeSample('q4')
  const cmds = makeCommands(w)
  const out = await cmds.project.handler({ agent: agentOf(BOSS, w.root), rawInput: 'check qidongchengxu' })
  eq(out.kind, 'success', `check 应成功（${out.text}）`)
  const text = String(out.text)
  ok(text.includes('PROJECT.md 候选（2 处）'), `要报两处（实际 ${text}）`)
  ok(text.includes('项目根：指针'), '根上那份标指针')
  ok(text.includes('model-manager-package/：正文'), '子目录那份标正文')
  ok(text.includes('只是**线索**'), '要说清不是判决')
  ok(text.includes('--project-file'), '要给出确认用的入口')
})

await kase('Q5', '/project link：回执印**账本实际保存**的子目录位置，并给登记前后材料摘要', async () => {
  const w = makeSample('q5')
  const cmds = makeCommands(w)
  const before = materialSnapshot(w.root)
  const out = await cmds.project.handler({
    agent: agentOf(BOSS, w.root),
    rawInput: `link qidongchengxu --root ${w.root} --project-file model-manager-package/PROJECT.md`,
  })
  eq(out.kind, 'success', `link 应成功（${out.text}）`)
  const text = String(out.text)
  ok(text.includes('model-manager-package/PROJECT.md'), `回执必须印账本存下来的相对位置（实际 ${text}）`)
  ok(!/· PROJECT\.md（账本实际保存）：PROJECT\.md/.test(text), '回执不许再指着根上那份（这正是复核失败项）')
  ok(text.includes('材料摘要（登记前后）'), '要给材料摘要对照')
  ok(text.includes('一致'), '登记只记账 ⇒ 材料必须一致')
  const after = materialSnapshot(w.root)
  eq(after.digest, before.digest, '登记没有动材料')

  // 账本里真的记下来了，再 check 一次就是"账本已确认"。
  const project = bookOf(w.stateDir).projects['prj-qidongchengxu'] || Object.values(bookOf(w.stateDir).projects)[0]
  ok(project && project.skeleton && project.skeleton.root === 'model-manager-package', `账本骨架根应是子目录（实际 ${JSON.stringify(project && project.skeleton)}）`)
  const again = await cmds.project.handler({ agent: agentOf(BOSS, w.root), rawInput: 'check qidongchengxu' })
  ok(String(again.text).includes('✔ 账本已确认'), `复查要标出账本已确认的那一处（实际 ${again.text}）`)
})

await kase('Q6', '未确认时的 check 是**只读**：跑两遍，材料与账本一个字节都不变', async () => {
  const w = makeSample('q6')
  const cmds = makeCommands(w)
  const materialBefore = materialSnapshot(w.root).digest
  const bookBefore = fs.readFileSync(path.join(w.stateDir, 'posts.json'), 'utf8')
  await cmds.project.handler({ agent: agentOf(BOSS, w.root), rawInput: 'check qidongchengxu' })
  await cmds.project.handler({ agent: agentOf(BOSS, w.root), rawInput: 'check qidongchengxu' })
  eq(materialSnapshot(w.root).digest, materialBefore, '材料没变')
  eq(fs.readFileSync(path.join(w.stateDir, 'posts.json'), 'utf8'), bookBefore, '账本没变')
})

for (const dir of tempDirs) {
  try {
    fs.rmSync(dir, { recursive: true, force: true })
  } catch {
    /* ignore */
  }
}
console.log(`[project-candidates] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed) {
  for (const f of failures) console.log(`  - ${f.id} ${f.title}：${f.message}`)
  process.exit(1)
}
