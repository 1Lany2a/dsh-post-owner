/**
 * 本机维护 CLI（`bin/post-owner.mjs`）的行为验收（2026-11-15 首批补修）。
 *
 * 三条判据，全部**真跑进程**（不是调函数）：
 *
 *   C1 `recover-system-post` 能办"既有空缺体系主岗"：给一个**真实存在**的会话持久化目录 + 预期版本 ⇒ 成功；
 *      回执要写清"证据只到「曾由该宿主落盘」"这一层，不许暗示"已确认在线/操作者是谁"。
 *   C2 同一动作的证据不足（会话目录里没有它）⇒ 拒绝，且账本零变化。
 *   C3 普通命令不接受保留身份 `--session human:local`（用法错误、退出码 2、不写盘）。
 *   C4 `release` 必须带预期任职（`--expected-revision` 或 `--expected-owner`），否则拒绝。
 *
 * 为什么值得单独一套：CLI 是**本机维护权限**的唯一来源（`human:local` 只由它产生），
 * 而它跑在宿主进程之外 —— 宿主侧的 `ctx` 查询一条都用不了，判定必须由账本 + 持久化目录自己完成。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const CLI = path.join(HERE, '..', 'bin', 'post-owner.mjs')
const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cli-recover-'))

let passed = 0
let failed = 0
const failures = []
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

/** 跑一次 CLI，回 `{code, json}`（stdout 是 JSON；用法错误进 stderr + 退出码 2）。 */
function run(args) {
  try {
    const stdout = execFileSync(process.execPath, [CLI, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    return { code: 0, json: JSON.parse(stdout), stderr: '' }
  } catch (error) {
    const stdout = String(error.stdout || '')
    let json = null
    try {
      json = JSON.parse(stdout)
    } catch {
      json = null
    }
    return { code: error.status === undefined ? -1 : error.status, json, stderr: String(error.stderr || '') }
  }
}

let seq = 0
function caseDir() {
  const dir = path.join(ROOT, `c${++seq}`, 'state')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
/** 造一个"宿主落过盘"的会话目录：`<store>/<桶>/<sessionId>/session.v3.jsonl.zstd`。 */
function makeSessionStore(storeDir, sessionId, { withLog = true } = {}) {
  const dir = path.join(storeDir, '--demo-project--', sessionId)
  fs.mkdirSync(dir, { recursive: true })
  if (withLog) fs.writeFileSync(path.join(dir, 'session.v3.jsonl.zstd'), 'stub', 'utf8')
  return storeDir
}
function seedBook(stateDir, posts) {
  fs.writeFileSync(
    path.join(stateDir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 9 }, posts }, null, 2),
    'utf8',
  )
}
function postShape(o = {}) {
  return {
    name: 'system',
    layer: 'system',
    project: 'p',
    ownerSessionId: null,
    since: null,
    by: null,
    note: '',
    createdAt: '2026-11-01T00:00:00.000Z',
    createdBy: 'session-boot',
    revision: 1,
    lastOperationId: null,
    pendingHandoff: null,
    meta: {},
    history: [{ sessionId: 'session-old-holder', to: 'session-old-holder', reason: 'claim' }],
    terminatedAt: null,
    terminatedBy: null,
    terminateNote: null,
    ...o,
  }
}
const owner = (stateDir, postId) => JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')).posts[postId].ownerSessionId

await kase('C1', 'recover-system-post：既有空缺体系主岗 + 目标有落盘证据 + 预期版本 ⇒ 成功并保留原岗', async () => {
  const stateDir = caseDir()
  seedBook(stateDir, { 'p:p1': { postId: 'p:p1', ...postShape({ revision: 4 }) } })
  const store = makeSessionStore(path.join(ROOT, 'store-c1'), 'session-rescue')
  const out = run(['recover-system-post', '--state-dir', stateDir, '--post', 'p:p1', '--to', 'session-rescue', '--expected-revision', '4', '--session-store', store])
  assert.equal(out.code, 0, `应当成功（退出码 ${out.code}，stderr=${out.stderr}，回执=${JSON.stringify(out.json)}）`)
  assert.equal(out.json.ok, true, `回执 ok（${out.json.code} ${out.json.message}）`)
  assert.equal(owner(stateDir, 'p:p1'), 'session-rescue', '账本里必须真的换人')
  assert.equal(out.json.detail.entry, 'local-maintenance', '回执要标明走了本机维护入口')
  assert.equal(out.json.detail.targetEvidence.proves, 'persisted-by-host', '证据强度只能承诺到"曾由该宿主落盘"')
  assert.match(String(out.json.message), /曾由该宿主落盘/, '文案要写清证据边界')
})

await kase('C10', '不可用的体系主岗由本机显式结束任期，再恢复原岗位', async () => {
  const stateDir = caseDir()
  seedBook(stateDir, { 'p:p1': { postId: 'p:p1', ...postShape({ revision: 4, ownerSessionId: 'session-missing' }) } })
  const store = makeSessionStore(path.join(ROOT, 'store-c10'), 'session-rescue')
  const inspection = run(['governance', '--state-dir', stateDir, '--session-store', store])
  assert.equal(inspection.json.detail.reason, 'staffed-owner-missing')
  assert.equal(inspection.json.detail.healthy, false)
  const args = ['release-stale-system-post', '--state-dir', stateDir, '--post', 'p:p1', '--expected-owner', 'session-missing',
    '--reason', 'host session removed', '--confirm', 'RELEASE-STALE-SYSTEM-POST']
  assert.equal(run([...args, '--expected-revision', '3']).json.code, 'REVISION_CONFLICT')
  assert.equal(owner(stateDir, 'p:p1'), 'session-missing')
  const released = run([...args, '--expected-revision', '4'])
  assert.equal(released.json.ok, true, released.json.message)
  assert.equal(owner(stateDir, 'p:p1'), null)
  assert.equal(run(['recover-system-post', '--state-dir', stateDir, '--post', 'p:p1', '--to', 'session-rescue',
    '--expected-revision', '5', '--session-store', store]).json.ok, true)
  assert.equal(owner(stateDir, 'p:p1'), 'session-rescue')
})

await kase('C2', 'recover-system-post：目标会话没有落盘证据 ⇒ 拒绝，账本零变化', async () => {
  const stateDir = caseDir()
  seedBook(stateDir, { 'p:p1': { postId: 'p:p1', ...postShape({ revision: 4 }) } })
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const store = makeSessionStore(path.join(ROOT, 'store-c2'), 'session-other')
  const out = run(['recover-system-post', '--state-dir', stateDir, '--post', 'p:p1', '--to', 'session-imaginary', '--expected-revision', '4', '--session-store', store])
  assert.notEqual(out.code, 0, '必须拒绝（非零退出码）')
  assert.equal(out.json && out.json.ok, false)
  assert.equal(out.json.detail.reason, 'target-unverified', '理由 target-unverified')
  assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '拒绝路径账本字节不变')
})

await kase('C3', '普通命令不接受保留身份 --session human:local（用法错误、退出码 2）', async () => {
  const stateDir = caseDir()
  seedBook(stateDir, { 'p:p2': { postId: 'p:p2', ...postShape({ name: 'asr', layer: 'domain', project: 'p' }) } })
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const out = run(['claim', '--state-dir', stateDir, '--post', 'p:p2', '--to', 'session-x', '--session', 'human:local'])
  assert.equal(out.code, 2, `用法错误退出码应为 2（实际 ${out.code}）`)
  assert.match(out.stderr, /human:local/, '错误信息要点名保留身份')
  assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '用法错误不写盘')
})

await kase('C4', 'release 必须带 `--expected-revision`（只给 --expected-owner 也不够），否则拒绝', async () => {
  const stateDir = caseDir()
  seedBook(stateDir, { 'p:p2': { postId: 'p:p2', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: 'session-holder' }) } })
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const out = run(['release', '--state-dir', stateDir, '--session', 'session-holder'])
  assert.notEqual(out.code, 0, '缺少预期任职必须拒绝')
  assert.equal(out.json.detail.reason, 'missing-expected-revision')
  assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '拒绝路径账本不变')

  // 只给 --expected-owner（同一会话离岗再上岗时 id 相同）⇒ 仍然必须拒绝
  const ownerOnly = run(['release', '--state-dir', stateDir, '--session', 'session-holder', '--expected-owner', 'session-holder'])
  assert.notEqual(ownerOnly.code, 0, '只给负责人 id 不够：两段任职的 id 一模一样')
  assert.equal(ownerOnly.json.detail.reason, 'missing-expected-revision')
  assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '拒绝路径账本仍不变')

  // 带上版本 ⇒ 成功
  const okOut = run(['release', '--state-dir', stateDir, '--session', 'session-holder', '--expected-revision', '1'])
  assert.equal(okOut.code, 0, `带预期版本应当成功（${okOut.code} ${JSON.stringify(okOut.json)}）`)
  assert.equal(owner(stateDir, 'p:p2'), null)
})

await kase('C5', 'CLI release：`--expected-revision` 非法（非正整数）发起**本人退出** ⇒ 拒绝，账本不变', async () => {
  const stateDir = caseDir()
  seedBook(stateDir, {
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: 'session-holder', revision: 3 }) },
  })
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  /* 这条防的是"看起来给了版本、其实一个字节都没校验"：
     `Number('abc')` 是 NaN，原语又把它归一成 null（＝没给版本）；
     而**本人退出**那条判据（postId 缺省）根本不看版本 —— 命令就会带着一个从没校验过的值跑完。
     所以 CLI 入口必须先按正整数拦下来。 */
  for (const bad of ['abc', '', '0', '-2', '1.5', '1e3', ' 2x']) {
    const out = run(['release', '--state-dir', stateDir, '--session', 'session-holder', '--expected-revision', bad])
    assert.notEqual(out.code, 0, `非法版本 ${JSON.stringify(bad)} 必须拒绝（退出码 ${out.code}）`)
    assert.equal(out.json && out.json.ok, false, `非法版本 ${JSON.stringify(bad)} 回执 ok=false`)
    const reason = out.json && out.json.detail && out.json.detail.reason
    assert.ok(
      reason === 'invalid-expected-revision' || reason === 'missing-expected-revision',
      `理由要写清是版本不合法/缺失（实际 ${reason}）`,
    )
    assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, `非法版本 ${JSON.stringify(bad)} 账本字节不变`)
    assert.equal(owner(stateDir, 'p:p2'), 'session-holder', '本人仍在岗（没有被"顺手退出"）')
  }

  // 对照：合法正整数照常成功，证明上面拒的是"值"，不是命令本身。
  const good = run(['release', '--state-dir', stateDir, '--session', 'session-holder', '--expected-revision', '3'])
  assert.equal(good.code, 0, `合法版本应当成功（${good.code}）`)
  assert.equal(owner(stateDir, 'p:p2'), null, '合法请求把岗腾空')
})

console.log(`\n[cli-recover] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed) {
  console.log('失败项：')
  for (const f of failures) console.log(`  - ${f.id} ${f.title}\n    ${f.message}`)
  process.exitCode = 1
}
