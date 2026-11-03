/**
 * 裁决 J-bootstrap（2026-11-02 用户拍板 A 案）的验收钉子。
 *
 * 规则：**空账本允许开第一个 system 岗**，四条边界一条不能少：
 *   ① 一次性 + 空账本（从未 bootstrappedAt 且零活跃岗），只对 system 层；
 *   ② 必须带 note（BOOTSTRAP_NOTE_REQUIRED，账本零写）；
 *   ③ 成功写 bootstrappedAt/By；④ 只此一次，清了岗也不许再来；且不给额外权限。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openPost, claimPost } from '../lib/core/primitives.js'
import { readBook } from '../lib/core/posts.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-bootstrap-'))
process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(ROOT, 'home')
fs.mkdirSync(process.env.DSH_DOMAIN_BRIDGE_HOME, { recursive: true })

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

let seq = 0
function caseDir() {
  const dir = path.join(ROOT, `c${++seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
function bookOf(stateDir) {
  const read = readBook(stateDir)
  return read && read.ok ? read.book : null
}
function postOf(stateDir, postId) {
  const book = bookOf(stateDir)
  return book && book.posts ? book.posts[postId] : null
}
function activeCount(stateDir) {
  const book = bookOf(stateDir)
  if (!book || !book.posts) return 0
  return Object.values(book.posts).filter((p) => !p.terminatedAt).length
}

await kase('B1', '空账本 + 有 note ⇒ 成功开 system 岗，写 bootstrappedAt', async () => {
  const stateDir = caseDir()
  const res = openPost(stateDir, { actorSessionId: 'session-b1', name: 'system', project: 'tixiweihu', note: '测试体系主' })
  assert.equal(res.ok, true, `应当成功（实际 ${res.code} ${res.message}）`)
  const post = postOf(stateDir, res.postId)
  assert.ok(post, '账本里必须真的出现这个岗位')
  assert.equal(post.layer, 'system')
  const book = bookOf(stateDir)
  assert.ok(book.bootstrappedAt, 'bootstrappedAt 必须写上')
  assert.equal(book.bootstrappedBy, 'session-b1')
})

await kase('B2', '空账本 + 无 note ⇒ 拒（BOOTSTRAP_NOTE_REQUIRED），账本零写', async () => {
  const stateDir = caseDir()
  const res = openPost(stateDir, { actorSessionId: 'session-b2', name: 'system', project: 'tixiweihu', note: '' })
  assert.equal(res.ok, false)
  assert.equal(res.code, 'BOOTSTRAP_NOTE_REQUIRED')
  const book = bookOf(stateDir)
  assert.ok(!book || !book.posts || Object.keys(book.posts).length === 0, '拒绝时账本不许有任何岗位')
})

await kase('B3', '账本已有活跃岗位 ⇒ 拒（回常规权限判定）', async () => {
  const stateDir = caseDir()
  // 先用 bootstrap 合法开第一个 system 岗
  const first = openPost(stateDir, { actorSessionId: 'session-b3', name: 'system', project: 'tixiweihu', note: '先开一个' })
  assert.equal(first.ok, true, '第一个岗应当成功')
  // 另一个会话再想开 system 岗 ⇒ 已经不是空账本，走常规权限 ⇒ 拒
  const res = openPost(stateDir, { actorSessionId: 'session-other', name: 'system2', project: 'tixiweihu', note: '想再开' })
  assert.equal(res.ok, false, '非空账本不许再走 bootstrap')
  assert.equal(res.code, 'AUTHORITY_DENIED')
  assert.equal(activeCount(stateDir), 1, '账本不许被这次拒绝改动')
})

await kase('B4', 'bootstrappedAt 已存在、活跃数归零 ⇒ 仍拒（防清空后再自封）', async () => {
  const stateDir = caseDir()
  const first = openPost(stateDir, { actorSessionId: 'session-b4', name: 'system', project: 'tixiweihu', note: '第一次' })
  assert.equal(first.ok, true)
  // 手工把唯一岗位标成已终结 ⇒ 活跃数归零，但 bootstrappedAt 还在
  const book = bookOf(stateDir)
  book.posts[first.postId].terminatedAt = new Date().toISOString()
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
  assert.equal(activeCount(stateDir), 0, '前提：活跃数已归零')
  const res = openPost(stateDir, { actorSessionId: 'session-b4', name: 'system9', project: 'tixiweihu', note: '想再自封' })
  assert.equal(res.ok, false, 'bootstrappedAt 一旦写上就不许再 bootstrap')
})

await kase('B5', 'bootstrap 成功后，同一会话再开第二个 system 岗 ⇒ 拒', async () => {
  const stateDir = caseDir()
  const first = openPost(stateDir, { actorSessionId: 'session-b5', name: 'system', project: 'tixiweihu', note: '第一个' })
  assert.equal(first.ok, true)
  const again = openPost(stateDir, { actorSessionId: 'session-b5', name: 'system', project: 'tixiweihu', note: '第二个同名' })
  assert.equal(again.ok, false, '不许通过 bootstrap 连开两个')
})

await kase('B6', '非 system 层（main / 普通名）在空账本时 ⇒ 仍走常规权限（拒）', async () => {
  const stateDir = caseDir()
  const res = openPost(stateDir, { actorSessionId: 'session-b6', name: 'asr', project: 'p', note: '想开域岗' })
  assert.equal(res.ok, false, 'bootstrap 只对 system 层生效')
  assert.equal(res.code, 'AUTHORITY_DENIED')
  assert.equal(activeCount(stateDir), 0)
})

await kase('B7', 'bootstrap 不给额外权限：开完岗后仍要 claim 才拿得到', async () => {
  const stateDir = caseDir()
  const first = openPost(stateDir, { actorSessionId: 'session-b7', name: 'system', project: 'tixiweihu', note: '开岗' })
  assert.equal(first.ok, true)
  assert.equal(postOf(stateDir, first.postId).ownerSessionId, null, 'bootstrap 开的岗必须是空岗')
  const claimed = claimPost(stateDir, { actorSessionId: 'session-b7', name: 'system', project: 'tixiweihu' })
  assert.equal(claimed.ok, true, '认领应当成功（空岗 + 无岗）')
  assert.equal(postOf(stateDir, first.postId).ownerSessionId, 'session-b7', 'claim 之后账本 owner 才等于本会话')
})

await kase('B8', 'security 留痕：bootstrap 那条打 action=bootstrap-post；普通开岗不打', async () => {
  const readSecurity = (stateDir) => {
    const file = path.join(stateDir, 'security.jsonl')
    if (!fs.existsSync(file)) return []
    return fs
      .readFileSync(file, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((line) => JSON.parse(line))
  }

  // 正向：bootstrap
  const d1 = caseDir()
  const res = openPost(d1, { actorSessionId: 'session-b8', name: 'system', project: 'tixiweihu', note: 'bootstrap 留痕' })
  assert.equal(res.ok, true)
  const events = readSecurity(d1)
  assert.ok(events.length > 0, 'security.jsonl 必须有事件')
  const boot = events.filter((e) => e.action === 'bootstrap-post')
  assert.equal(boot.length, 1, 'bootstrap 必须正好留一条 action=bootstrap-post')
  assert.equal(boot[0].actorSessionId, 'session-b8', '留痕要带调用者')

  // 负向：先 bootstrap 拿到 system 权限，再普通开一个 domain 岗 ⇒ 那条不许打 bootstrap-post
  const d2 = caseDir()
  const first = openPost(d2, { actorSessionId: 'session-b8', name: 'system', project: 'tixiweihu', note: '先开' })
  assert.equal(first.ok, true)
  const claimed = claimPost(d2, { actorSessionId: 'session-b8', name: 'system', project: 'tixiweihu' })
  assert.equal(claimed.ok, true)
  const plain = openPost(d2, { actorSessionId: 'session-b8', name: 'asr', project: 'p', note: '普通开岗' })
  assert.equal(plain.ok, true, `普通开岗应当成功（实际 ${plain.code}）`)
  const plainEvents = readSecurity(d2).filter((e) => e.action === 'bootstrap-post')
  assert.equal(plainEvents.length, 1, '只有第一条 bootstrap 能打这个标签，普通开岗一条都不许打')
})

if (process.env.KEEP_TMP !== '1') {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}
if (failures.length) {
  console.log('')
  for (const item of failures) console.log(`${item.id} ${item.title}\n  ${item.message}`)
}
console.log(`[bootstrap-post] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
