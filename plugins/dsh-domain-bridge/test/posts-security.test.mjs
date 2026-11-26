/**
 * T6 安全通道专项测试 —— `state/security.jsonl`（拒绝 / 特权 / 完整性三类）。
 *
 * 验收口径（SPEC §5 T6 + §3.3）：
 *   · 拒绝**能查到**（安全日志有 deny 行：谁、对哪个岗位、什么动作、什么错误码）；
 *   · 业务**零写盘**（拒绝时 posts.json 与事件流一个字节不动）；
 *   · 与「拒绝零写盘」调和：**state 目录不存在时安全日志也不写**（连目录都不建）；
 *   · 特权动作（开岗 / 终结 / 代认领 / 代退役 / 代交接）单独记 privilege；
 *   · 完整性告警（账本损坏 / 版本过新）记 integrity；
 *   · 可以整个关掉（`securityEnabled:false`）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

let pass = 0
let fail = 0
const fails = []
function ok(cond, msg) {
  if (cond) pass += 1
  else {
    fail += 1
    fails.push(msg)
    console.log(`[FAIL] ${msg}`)
  }
}
function eq(actual, expected, msg) {
  ok(actual === expected, `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}

const mod = (name) => import(new URL(`../lib/core/${name}.js`, import.meta.url).href)
const roots = []
function mk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-posts-sec-'))
  roots.push(root)
  process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(root, 'home')
  fs.mkdirSync(path.join(root, 'home'), { recursive: true })
  return root
}
function dirOf(root) {
  return path.join(root, 'state')
}
const postShape = (overrides) => ({
  name: 'demo',
  layer: 'domain',
  project: 'p',
  ownerSessionId: null,
  since: null,
  by: null,
  note: '',
  createdAt: '2026-11-01T00:00:00.000Z',
  createdBy: 'session-seed',
  revision: 1,
  lastOperationId: null,
  pendingHandoff: null,
  meta: {},
  history: [],
  terminatedAt: null,
  terminatedBy: null,
  terminateNote: null,
  ...overrides,
})
const SYS = 'session-sys-1'
const MAIN = 'session-main-1'
function seed(root, extra = {}) {
  const dir = dirOf(root)
  fs.mkdirSync(dir, { recursive: true })
  const posts = {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: SYS }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
    ...extra,
  }
  fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 3 }, posts }, null, 2))
  return dir
}
function readBook(root) {
  return JSON.parse(fs.readFileSync(path.join(dirOf(root), 'posts.json'), 'utf8'))
}
function hashTree(dir) {
  const out = {}
  const walk = (base) => {
    let entries = []
    try {
      entries = fs.readdirSync(base, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(base, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) out[path.relative(dir, full)] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
    }
  }
  walk(dir)
  return out
}
function businessHash(root) {
  const tree = hashTree(dirOf(root))
  const out = {}
  for (const [name, hash] of Object.entries(tree)) {
    if (name === 'security.jsonl') continue
    out[name] = hash
  }
  return JSON.stringify(out)
}

try {
  const R = await mod('posts')
  const S = await mod('security')
  const P = await mod('primitives')
  const OPS = (tag) => `op-${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`

  // ── A. 拒绝写 deny；业务零写盘
  {
    const root = mk()
    seed(root)
    const before = businessHash(root)
    const r = P.claimPost(dirOf(root), { postId: 'p:p99', actorSessionId: 'session-w1', operationId: OPS('deny') })
    eq(r.ok, false, 'A1 认领不存在的岗位 ⇒ 拒绝')
    eq(businessHash(root), before, 'A2 业务真值一字节不动（拒绝零写盘）')
    const sec = S.readSecurity(dirOf(root))
    eq(sec.ok, true, 'A3 安全日志可读')
    eq(sec.entries.length, 1, 'A4 恰好一条安全事件')
    const row = sec.entries[0]
    eq(row.kind, 'deny', 'A5 kind=deny')
    eq(row.code, 'POST_NOT_FOUND', 'A6 记下错误码')
    eq(row.actorSessionId, 'session-w1', 'A7 记下调用者身份（来自宿主/参数）')
    eq(row.action, 'claim', 'A8 记下动作')
    eq(row.targetPostId, 'p:p99', 'A9 记下目标岗位')
    ok(typeof row.ts === 'string' && row.ts.length > 0, 'A10 带时间戳')
  }

  // ── B. state 目录不存在 ⇒ 安全日志也不写（连目录都不建）
  {
    const root = mk()
    const r = P.openPost(dirOf(root), { project: 'p', name: 'x', actorSessionId: 'session-nobody', operationId: OPS('nodir') })
    eq(r.ok, false, 'B1 空体系里无岗开岗 ⇒ 拒绝')
    ok(!fs.existsSync(dirOf(root)), 'B2 拒绝路径连 state 目录都不建')
    ok(!fs.existsSync(S.securityFile(dirOf(root))), 'B3 安全日志文件也不存在')
    const direct = S.recordSecurity(dirOf(root), { kind: 'deny', action: 'x' })
    eq(direct.skipped, true, 'B4 recordSecurity 在目录不存在时跳过')
    ok(!fs.existsSync(dirOf(root)), 'B5 跳过时也不建目录')
  }

  // ── C. 特权动作记 privilege；普通动作不记
  {
    const root = mk()
    seed(root)
    const opened = P.openPost(dirOf(root), { project: 'p', name: 'priv', actorSessionId: MAIN, operationId: OPS('p-open') })
    eq(opened.ok, true, 'C1 开岗成功')
    let rows = S.readSecurity(dirOf(root)).entries
    eq(rows.filter((row) => row.kind === 'privilege').length, 1, 'C2 开岗记一条 privilege')
    eq(rows.find((row) => row.kind === 'privilege').action, 'post', 'C3 特权事件动作是 post')

    // 自己认领：不是特权
    const selfClaim = P.claimPost(dirOf(root), { postId: opened.postId, actorSessionId: 'session-w1', operationId: OPS('p-self') })
    eq(selfClaim.ok, true, 'C4 自己认领成功')
    rows = S.readSecurity(dirOf(root)).entries
    eq(rows.filter((row) => row.kind === 'privilege').length, 1, 'C5 自己认领**不**记特权')

    // 代认领：是特权
    const vacant = P.openPost(dirOf(root), { project: 'p', name: 'priv2', actorSessionId: MAIN, operationId: OPS('p-open2') })
    const delegated = P.claimPost(dirOf(root), { postId: vacant.postId, targetSessionId: 'session-w3', actorSessionId: MAIN, operationId: OPS('p-deleg') })
    eq(delegated.ok, true, 'C6 代认领成功')
    rows = S.readSecurity(dirOf(root)).entries
    eq(rows.filter((row) => row.kind === 'privilege').length, 3, 'C7 开岗×2 + 代认领 ⇒ 三条特权')
    eq(rows.filter((row) => row.kind === 'privilege' && row.action === 'claim').length, 1, 'C8 代认领那条动作是 claim')

    // 代退役：是特权；自己退役：不是
    const delegatedRelease = P.releasePost(dirOf(root), { postId: vacant.postId, expectedRevision: (readBook(root).posts[vacant.postId] || {}).revision, actorSessionId: MAIN, operationId: OPS('p-rel-deleg') })
    eq(delegatedRelease.ok, true, 'C9 代退役成功')
    rows = S.readSecurity(dirOf(root)).entries
    eq(rows.filter((row) => row.kind === 'privilege' && row.action === 'release').length, 1, 'C10 代退役记 privilege')
    const selfRelease = P.releasePost(dirOf(root), { actorSessionId: 'session-w1', operationId: OPS('p-rel-self') })
    eq(selfRelease.ok, true, 'C11 自己退役成功')
    rows = S.readSecurity(dirOf(root)).entries
    eq(rows.filter((row) => row.kind === 'privilege' && row.action === 'release').length, 1, 'C12 自己退役不记特权')

    // 终结：是特权
    const term = P.terminatePost(dirOf(root), { postId: vacant.postId, actorSessionId: MAIN, operationId: OPS('p-term') })
    eq(term.ok, true, 'C13 终结成功')
    rows = S.readSecurity(dirOf(root)).entries
    eq(rows.filter((row) => row.kind === 'privilege' && row.action === 'terminate').length, 1, 'C14 终结记 privilege')
  }

  // ── D. 完整性告警：账本损坏 / 版本过新
  {
    const root = mk()
    seed(root)
    fs.writeFileSync(path.join(dirOf(root), 'posts.json'), '{ 坏掉的账本')
    const before = fs.readFileSync(path.join(dirOf(root), 'posts.json'))
    const r = P.openPost(dirOf(root), { project: 'p', name: 'x', actorSessionId: MAIN, operationId: OPS('corrupt') })
    eq(r.ok, false, 'D1 坏账本 ⇒ 拒绝写入')
    eq(r.code, 'LEDGER_CORRUPTED', 'D2 拒绝码 LEDGER_CORRUPTED')
    ok(before.equals(fs.readFileSync(path.join(dirOf(root), 'posts.json'))), 'D3 坏账本一字节不动')
    const rows = S.readSecurity(dirOf(root)).entries
    eq(rows.filter((row) => row.kind === 'integrity').length, 1, 'D4 记一条 integrity')
    eq(rows.find((row) => row.kind === 'integrity').code, 'LEDGER_CORRUPTED', 'D5 integrity 带错误码')
  }
  {
    const root = mk()
    seed(root)
    fs.writeFileSync(path.join(dirOf(root), 'posts.json'), JSON.stringify({ schemaVersion: 9, posts: {} }))
    const r = P.openPost(dirOf(root), { project: 'p', name: 'x', actorSessionId: MAIN, operationId: OPS('toonew') })
    eq(r.code, 'SCHEMA_TOO_NEW', 'D6 版本过新 ⇒ SCHEMA_TOO_NEW')
    const rows = S.readSecurity(dirOf(root)).entries
    eq(rows.filter((row) => row.kind === 'integrity' && row.code === 'SCHEMA_TOO_NEW').length, 1, 'D7 版本过新也记 integrity')
  }

  // ── E. 可整族关闭
  {
    const root = mk()
    seed(root)
    P.claimPost(dirOf(root), { postId: 'p:p99', actorSessionId: 'session-w1', operationId: OPS('off'), securityEnabled: false })
    ok(!fs.existsSync(S.securityFile(dirOf(root))), 'E1 securityEnabled:false ⇒ 一条都不写')
    P.claimPost(dirOf(root), { postId: 'p:p98', actorSessionId: 'session-w1', operationId: OPS('on') })
    ok(fs.existsSync(S.securityFile(dirOf(root))), 'E2 恢复默认后又能写')
  }

  // ── F. 读侧：坏行跳过、limit 生效、只追加
  {
    const root = mk()
    const dir = seed(root)
    S.recordSecurity(dir, { kind: 'deny', action: 'a1' })
    fs.appendFileSync(S.securityFile(dir), '{ 坏行\n')
    S.recordSecurity(dir, { kind: 'deny', action: 'a2' })
    const read = S.readSecurity(dir)
    eq(read.ok, true, 'F1 坏行不让整个文件读失败')
    eq(read.entries.length, 2, 'F2 坏行被跳过，好行照读')
    eq(S.readSecurity(dir, { limit: 1 }).entries.length, 1, 'F3 limit 生效')
    eq(S.readSecurity(dir, { limit: 1 }).entries[0].action, 'a2', 'F4 limit 取最近')
    eq(fs.readFileSync(S.securityFile(dir), 'utf8').trim().split('\n').length, 3, 'F5 只追加：三行都在（含坏行）')
  }

  // ── G. 统一错误码：deny 行里的 code 必须是 SPEC §3.4 那 11 个之一
  {
    const allowed = new Set(Object.values(R.CODES))
    const root = mk()
    seed(root)
    // 三条**真的会被拒**的动作（2026-11-15 更新第三条：无岗 /exit 现在是"成功但没变化"，
    // 不再产生 deny 记录；换成"项目主代退出体系主岗"——B2 收紧后必拒的那一格）。
    P.claimPost(dirOf(root), { postId: 'p:p99', actorSessionId: 'session-w1', operationId: OPS('g1') })
    P.terminatePost(dirOf(root), { postId: 'p:p2', actorSessionId: MAIN, operationId: OPS('g2') })
    P.releasePost(dirOf(root), { postId: 'p:p1', actorSessionId: MAIN, operationId: OPS('g3') })
    const rows = S.readSecurity(dirOf(root)).entries.filter((row) => row.kind === 'deny')
    ok(rows.length >= 3, `G1 至少三条拒绝留痕（实际 ${rows.length}）`)
    for (const row of rows) ok(allowed.has(row.code), `G2 错误码 ${row.code} 在 SPEC 固定清单内`)
  }
} catch (error) {
  fail += 1
  fails.push(`未捕获异常：${error && error.message ? error.message : String(error)}`)
  console.log(`[FAIL] 未捕获异常：${error && error.stack ? error.stack : String(error)}`)
} finally {
  for (const root of roots) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

const total = pass + fail
if (fail === 0) {
  console.log(`[posts-security] 用例 ${total} 条全部通过`)
  process.exit(0)
} else {
  console.log(`[posts-security] 用例 ${total} 条，PASS ${pass} / FAIL ${fail}`)
  process.exit(1)
}
