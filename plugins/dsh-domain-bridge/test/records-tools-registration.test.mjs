/**
 * records-tools-registration.test.mjs — 受控写入工具的**注册面**验证（2026-11-29 第一阶段）。
 *
 * 为什么单独一套：`project-records.test.mjs` 直接调用函数，验证的是"逻辑对不对"；
 * 但派工的关键承诺是「作者由**宿主身份**确定，不接受自报」。那件事只在**工具注册面**上成立——
 * 只有当 `exec.agent.id` 真的被接到 `sessionId` 上、参数里的同名项真被忽略时才算数。
 *
 * 这里用一个假的 `ctx.tools` 捕获注册进来的定义，然后：
 *   ① 断言两个工具都注册上了；
 *   ② 故意在 args 里塞 `sessionId: '我是别人'`，确认它被**忽略**、真正生效的是 `exec.agent.id`；
 *   ③ 断言没有 `sessionId` 这个参数入口（工具 schema 里不许有）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { progressFileStem } from '../lib/core/post-context.js'
import { registerRecordsTools } from '../lib/adapters/dsh/records-tools.js'

const passed = []
const ok = (cond, msg) => { assert.ok(cond, msg); passed.push(msg) }
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); passed.push(msg) }

/* ------------------------------------------------------------------ 夹具 */

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rr-'))
const stateDir = path.join(root, 'state')
const projRoot = path.join(root, 'delta')
fs.mkdirSync(stateDir, { recursive: true })
fs.mkdirSync(path.join(projRoot, 'progress'), { recursive: true })
fs.writeFileSync(path.join(projRoot, 'PROJECT.md'), '# delta\n\n## 项目共同目标\n\n跑通。\n', 'utf8')

const SYS = 'session-sys'
const OWNER = 'session-owner'
const STRANGER = 'session-stranger'

fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify({
  schemaVersion: 2,
  updatedAt: new Date().toISOString(),
  seq: 1,
  bootstrappedAt: new Date().toISOString(),
  posts: {
    'delta:d1': {
      postId: 'delta:d1', name: 'd1', project: 'delta', layer: 'domain', revision: 1,
      ownerSessionId: OWNER, note: 'x', since: new Date().toISOString(), history: [],
    },
  },
  projects: {
    delta: {
      projectId: 'prj-delta', name: 'delta', createdAt: new Date().toISOString(), createdBy: SYS,
      aliases: [], root: projRoot.replace(/\\/g, '/').toLowerCase(),
      skeleton: { root: '', projectFile: 'PROJECT.md', source: 'confirmed' },
    },
  },
  bindings: {},
}, null, 2), 'utf8')

/* 假 ctx：捕获注册进来的工具定义。 */
const registered = []
const ctx = {
  get(name) {
    if (name !== 'tools') return null
    return {
      register(definition) {
        registered.push(definition)
        return () => {}
      },
    }
  },
}
const deps = { config: { stateDir, home: path.join(root, 'home') } }
const dispose = registerRecordsTools(ctx, deps)

/* ------------------------------------------------------------------ 断言 */

{
  ok(registered.length === 2, `注册：两个工具都注册上了（实际 ${registered.length}）`)
  const names = registered.map((d) => d.name).sort()
  eq(names, ['changelog_write', 'postlog_write'], '注册：工具名就是 changelog_write / postlog_write')

  for (const def of registered) {
    ok(typeof def.execute === 'function', `注册：${def.name} 有 execute`)
    const schema = def.parameters || def.inputSchema || {}
    const props = schema.properties || {}
    ok(!('sessionId' in props), `注册：${def.name} 的参数里**没有** sessionId（身份不接受自报）`)
  }
}

const changelogTool = registered.find((d) => d.name === 'changelog_write')
const postlogTool = registered.find((d) => d.name === 'postlog_write')

{
  /* 正常：exec.agent.id = OWNER ⇒ 作者是 OWNER。 */
  const out = await changelogTool.execute({
    project: 'delta',
    title: '注册面验证',
    change: 'c', reason: 'r', basis: 'b', progress: 'p', evidence: 'e', artifacts: 'a',
    operationId: 'op-reg-1',
  }, { agent: { id: OWNER } })
  ok(out.ok === true && out.wrote === true, '执行：工具能用 exec.agent.id 的身份正常写')

  const text = fs.readFileSync(out.file, 'utf8')
  ok(text.includes(`author-session:${OWNER}`), '执行：落盘正文里的作者 = exec.agent.id')
}

{
  /* 关键：args 里伪造 sessionId 必须无效。 */
  const forged = await changelogTool.execute({
    project: 'delta',
    title: '伪造身份尝试',
    change: 'c', reason: 'r', basis: 'b', progress: 'p', evidence: 'e', artifacts: 'a',
    operationId: 'op-reg-2',
    sessionId: SYS,
  }, { agent: { id: OWNER } })
  ok(forged.ok === true, '身份：在岗者带伪造 sessionId 仍能写（被忽略，按真实身份放行）')
  const text = fs.readFileSync(forged.file, 'utf8')
  ok(text.includes(`author-session:${OWNER}`), '身份：正文里的作者仍是真实 exec.agent.id，不是伪造值')
  ok(!text.includes(`author-session:${SYS}`), '身份：伪造的 sessionId 没有混进记录头')
}

{
  /* 无身份的 stranger 想借 args 冒充 OWNER ⇒ 必须被拒。 */
  const nope = await changelogTool.execute({
    project: 'delta',
    title: '冒充',
    change: 'c', reason: 'r', basis: 'b', progress: 'p', evidence: 'e', artifacts: 'a',
    operationId: 'op-reg-3',
    sessionId: OWNER,
  }, { agent: { id: STRANGER } })
  ok(nope.ok === false && nope.code === 'AUTHORITY_DENIED', '身份：无岗会话在 args 里写别人的 id 也过不去')
  ok(nope.zeroWrite === true, '身份：拒绝时零写入')
}

{
  /* 没有 exec / 没有 agent ⇒ 当作没身份，拒绝而不是崩。 */
  const bare = await changelogTool.execute({
    project: 'delta', title: 't', change: 'c', reason: 'r', basis: 'b', progress: 'p', evidence: 'e',
    artifacts: 'a', operationId: 'op-reg-4',
  }, undefined)
  ok(bare.ok === false && bare.code === 'SUBJECT_REQUIRED', '身份：拿不到 exec.agent.id 时拒（不假装成功）')
}

{
  const out = await postlogTool.execute({
    postId: 'delta:d1',
    title: '注册面验证',
    breakpoint: '工具面已验',
    decisions: 'd', blockers: 'b', nextStep: 'n', evidence: 'e',
    operationId: 'op-reg-5',
  }, { agent: { id: OWNER } })
  ok(out.ok === true && out.wrote === true, '执行：postlog_write 能正常写')
  const expectedDir = path.join(projRoot, 'postlog', progressFileStem('delta:d1'))
  eq(path.resolve(path.dirname(out.file)).toLowerCase(), path.resolve(expectedDir).toLowerCase(),
    '执行：断点落在项目材料根的 postlog/<hex>/ 下')
}

{
  /* 别人代写本岗断点 ⇒ 拒。 */
  const other = await postlogTool.execute({
    postId: 'delta:d1', title: 'x', breakpoint: 'x', decisions: '', blockers: '', nextStep: '', evidence: '',
    operationId: 'op-reg-6',
  }, { agent: { id: STRANGER } })
  ok(other.ok === false && other.code === 'AUTHORITY_DENIED', '执行：无岗会话写不了别人的断点')
}

{
  ok(typeof dispose === 'function', '注册：返回可卸载函数')
  dispose()
}

console.log(`[records-tools-registration] 用例 ${passed.length} 条全部通过`)
