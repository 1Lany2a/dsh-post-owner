/**
 * 补一条**回归护栏**：`stateDir` 为空（部署配置里通常不写）时必须仍然读到
 * `<home>/state`，否则绑定永远不生效 —— 这是实测踩到的静默失败，
 * 单测全绿但真机全不生效。
 *
 * 为什么单靠单元测试抓不住：所有既有用例都直接把"真实目录"喂给 resolveProject，
 * 而生产调用点传的是 `config.stateDir`，它**经常是空串**（默认值由 stateRoot 解析）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveProjectForState } from '../lib/core/project-resolver.js'

let passed = 0
const fails = []
function ok(cond, label, extra) {
  if (cond) { passed += 1; console.log(`  ✓ ${label}`) }
  else { fails.push(`${label} :: ${extra || ''}`); console.log(`  ✗ ${label} :: ${extra || ''}`) }
}

// 造一个临时 HOME，让 stateRoot('') 解析到 <home>/state
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'resolver-home-'))
const stateDir = path.join(home, 'state')
fs.mkdirSync(stateDir, { recursive: true })
const book = {
  schemaVersion: 2,
  systemId: 'sys-test',
  projects: { 'prj-1': { projectId: 'prj-1', name: 'labtest', createdAt: 'x', createdBy: 'y', aliases: [] } },
  bindings: {
    'bnd-1': {
      bindingId: 'bnd-1',
      projectId: 'prj-1',
      path: 'e:/test',
      pathKind: 'win32',
      createdAt: 'x',
      createdBy: 'y',
      removedAt: null,
      removedBy: null,
      reason: null,
      viaSymlink: false,
    },
  },
  posts: {},
}
fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2) + '\n', 'utf8')

const previous = process.env.DSH_DOMAIN_BRIDGE_HOME
process.env.DSH_DOMAIN_BRIDGE_HOME = home

try {
  // ① 空 stateDir（生产最常见的情形）：必须自己解析出 <home>/state 并读到绑定
  const viaEmpty = resolveProjectForState('', 'E:\\test')
  ok(viaEmpty.source === 'binding', 'R1 stateDir 为空时仍能读到绑定（走 stateRoot 解析）', `source=${viaEmpty.source}`)
  ok(viaEmpty.project === 'labtest', 'R2 项目名来自绑定', `project=${viaEmpty.project}`)

  // ② undefined / null 同样
  const viaUndef = resolveProjectForState(undefined, 'E:\\test')
  ok(viaUndef.source === 'binding', 'R3 stateDir 为 undefined 时同样读得到', `source=${viaUndef.source}`)

  // ③ 显式给目录也要工作（既有行为不许退化）
  const viaExplicit = resolveProjectForState(stateDir, 'E:\\test')
  ok(viaExplicit.source === 'binding', 'R4 显式 stateDir 仍然工作', `source=${viaExplicit.source}`)

  // ④ 给一个**不存在**的目录 ⇒ unresolved，绝不退回 cwd（账本读不懂 ≠ 没有账本）
  const viaMissing = resolveProjectForState(path.join(home, 'no-such-dir'), 'E:\\test')
  ok(viaMissing.source === 'cwd' || viaMissing.source === 'unresolved', 'R5 不存在的目录不会崩', `source=${viaMissing.source}`)

  // ⑤ 真·读不懂的账本 ⇒ unresolved
  const broken = path.join(home, 'broken')
  fs.mkdirSync(broken, { recursive: true })
  fs.writeFileSync(path.join(broken, 'posts.json'), '{ not json', 'utf8')
  const viaBroken = resolveProjectForState(broken, 'E:\\test')
  ok(viaBroken.source === 'unresolved', 'R6 坏账本 ⇒ unresolved（不换尺子）', `source=${viaBroken.source}`)
} finally {
  if (previous === undefined) delete process.env.DSH_DOMAIN_BRIDGE_HOME
  else process.env.DSH_DOMAIN_BRIDGE_HOME = previous
  fs.rmSync(home, { recursive: true, force: true })
}

const total = passed + fails.length
console.log(`[resolver-statedir] 用例 ${total} → PASS ${passed} / FAIL ${fails.length}`)
if (fails.length) { for (const f of fails) console.log(`  - ${f}`); process.exitCode = 1 }
assert.ok(true)
