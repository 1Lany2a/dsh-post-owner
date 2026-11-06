/**
 * 钉子：`/register system` 与 `/register project` 必须真的能走通（2026-11-03 抓到的 ReferenceError）。
 *
 * 症状：命令回执「claim 原语不可用（插件未完整加载），无法注册岗位。」
 * 根因：`claimViaPrimitive()` 引用了 `registerCommand()` 函数体内的局部变量 `prims`，
 * 而它自己在模块作用域 ⇒ `prims is not defined` ⇒ ReferenceError。
 * 与 commands.js:832 那条老注释（/retire 的 `prims is not defined`）是同一类 bug，
 * 那次修了 /retire，漏了这一处；两条"注册"路径因此从来没真正跑通过。
 *
 * 为什么以前的测试没红：没有一条用例执行过 `/register system` / `/register project` 的**成功路径**
 * （账本里没有空岗时它回 POST_NOT_FOUND，也是失败路径）。
 * 本套件直接给一个 system 空岗，跑这两条，断言账本真的被认领。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCommandDefs } from '../lib/adapters/dsh/commands.js'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { readBook } from '../lib/core/posts.js'
import { openPost } from '../lib/core/primitives.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-register-path-'))
process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(ROOT, 'home')
fs.mkdirSync(process.env.DSH_DOMAIN_BRIDGE_HOME, { recursive: true })
const stateDir = path.join(ROOT, 'state')
const projectDir = path.join(ROOT, 'demo')
fs.mkdirSync(projectDir, { recursive: true })

const config = {
  home: process.env.DSH_DOMAIN_BRIDGE_HOME,
  stateDir,
  indexFile: path.join(ROOT, 'registry.json'),
  domainsFile: path.join(ROOT, 'domains.json'),
}
const ctx = { get: () => undefined, agents: { get: () => null, list: () => [] } }
const prims = buildPostOwnerTools(ctx, config)
const defs = buildCommandDefs(ctx, { primitives: prims, prims, config, defs: {}, runInitialize: async () => ({ ok: true }) })

let passed = 0
const fails = []
function ok(cond, message) {
  if (cond) passed += 1
  else {
    fails.push(message)
    console.log(`[FAIL] ${message}`)
  }
}

/** 假 Agent：只带 id + session.header.cwd（真机形状——agent 上没有 cwd 字段）。 */
const agentFor = (id) => ({ id, session: { header: { cwd: projectDir } } })

async function run(name, rawInput, agent) {
  const definition = defs.find((d) => d.name === name)
  assert.ok(definition, `命令 ${name} 必须存在`)
  return definition.handler({ agent, rawInput, args: rawInput ? rawInput.split(/\s+/) : [] })
}

// ① /register system：账本里先有一个空 system 岗，认领必须成功
//    （空账本要先用 bootstrap 规则开第一个 system 岗：必须带 note，见 primitives.js）
{
  const boot = openPost(stateDir, {
    name: 'system',
    project: 'demo',
    note: '空账本自举：第一个体系主岗',
    actorSessionId: 'session-boot',
    kind: 'work',
  })
  ok(boot.ok === true, `夹具：bootstrap 开 system 岗应成功（实际 ${boot.message}）`)
  const r1 = await run('register', 'system --confirm', agentFor('session-sys'))
  ok(r1 && r1.kind === 'success', `/register system 应成功（实际：${r1 && r1.text}）`)
  ok(!/prims is not defined|不可用（插件未完整加载）/.test(r1.text || ''), `/register system 不许回"原语不可用"：${r1.text}`)
  const book = readBook(stateDir)
  const owned = Object.values(book.book.posts).filter((p) => p.ownerSessionId === 'session-sys')
  ok(owned.length === 1, `/register system 之后账本里应有 1 个岗归它（实际 ${owned.length}）`)
}

// ② /register project：先开一个空的 main 岗，再用另一个会话认领
{
  const opened = openPost(stateDir, {
    name: 'main',
    project: 'demo',
    note: '项目主岗',
    actorSessionId: 'session-sys',
    kind: 'work',
  })
  ok(opened.ok === true, `夹具：开 main 岗应成功（实际 ${opened.message}）`)
  const r2 = await run('register', 'project', agentFor('session-proj'))
  ok(r2 && r2.kind === 'success', `/register project 应成功（实际：${r2 && r2.text}）`)
  ok(!/prims is not defined/.test(r2.text || ''), `/register project 不许回 ReferenceError 文案：${r2.text}`)
  const book = readBook(stateDir)
  const main = Object.values(book.book.posts).find((p) => p.name === 'main')
  ok(main && main.ownerSessionId === 'session-proj', `/register project 之后 main 岗应归 session-proj（实际 ${main && main.ownerSessionId}）`)
}

// ③ 失败路径也要说人话（账本里没有那个岗）：POST_NOT_FOUND 的指路牌
{
  const r3 = await run('register', 'domain ghost', agentFor('session-ghost'))
  ok(r3 && /先开岗|没有叫 ghost|POST_NOT_FOUND/.test(r3.text || ''), `/register domain 不存在的岗要回 claim 的原话（POST_NOT_FOUND 指路牌）`)
}

if (process.env.KEEP_TMP !== '1') {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}
console.log(`[register-path] 用例 ${passed + fails.length} 条，PASS ${passed} / FAIL ${fails.length}`)
process.exit(fails.length ? 1 : 0)
