/**
 * 首批验收（2026-11-15，用户裁定）：**按动作授权 / 预期任职 / 重放 / 首次建制 / 体系主岗恢复**。
 *
 * 这份文件守的是三条最容易"看起来对、实际放水"的规则：
 *
 *   ① **按动作授权**（B2 第一版权限表）：同一个主体对同一个岗位，换任可以做、终结不可以。
 *      旧实现只有 `coversPost()`（覆盖不覆盖），于是项目主的"覆盖本项目"能代退出体系主岗。
 *   ② **预期任职**：迟到的旧请求不许影响继任者。两条判据分开 —— `expectedOwnerSessionId` 对不上
 *      是 `STALE_HOLDER`（"你看到的那段任职已经结束了"），`expectedRevision` 对不上是
 *      `REVISION_CONFLICT`。两个都给时都要对。
 *   ③ **首次建制 ≠ 既有空缺恢复**：空账本里"开岗的人完成第一次认领"是正常路径；
 *      一个**曾经有人担任过**的体系主岗空缺，只能由本机维护入口（`human:local` + `localMaintenance`）
 *      带预期版本恢复。旧的 `createdBy` 无条件放行、以及"体系里一个人都不在岗就随谁领"这两条都已删除。
 *
 * 教训（写在这里防回归）：只测"前任换人后已经无权"是**不够**的 —— 那条会掩盖版本保护的缺失，
 * 因为换人后旧请求本来就会被权限拒掉。必须用**仍然有权**的主体提交**过期**的请求。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CODES, readBook } from '../lib/core/posts.js'
import { claimPost, handoffPost, openPost, releasePost, terminatePost } from '../lib/core/primitives.js'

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

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-authority-'))
let seq = 0
function caseDir() {
  const dir = path.join(ROOT, `c${++seq}`, 'state')
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
function op(tag) {
  return `op-${tag}-${Math.random().toString(36).slice(2, 8)}`
}
function book(dir) {
  const read = readBook(dir)
  assert.equal(read.ok, true, `账本读不懂：${read.error}`)
  return read.book
}
function owner(dir, postId) {
  const row = book(dir).posts[postId]
  return row ? row.ownerSessionId : undefined
}

/**
 * 一个"三层都在"的账本：
 *   p1 = 体系主岗（session-sys）
 *   p2 = 项目主岗 project=p（session-pm）
 *   p3 = 普通岗 project=p（session-dom）
 *   q1 = 另一个项目的普通岗（session-other）
 */
function seedThreeLayers(dir) {
  const posts = {
    'p:p1': { postId: 'p:p1', name: 'system', layer: 'system', project: 'p', ownerSessionId: 'session-sys', since: '2026-11-01T00:00:00.000Z', revision: 5, history: [{ sessionId: 'session-sys', to: 'session-sys', reason: 'claim' }], pendingHandoff: null, meta: {}, terminatedAt: null, createdBy: 'session-boot' },
    'p:p2': { postId: 'p:p2', name: 'main', layer: 'project', project: 'p', ownerSessionId: 'session-pm', since: '2026-11-01T00:00:00.000Z', revision: 2, history: [{ sessionId: 'session-pm', to: 'session-pm', reason: 'claim' }], pendingHandoff: null, meta: {}, terminatedAt: null, createdBy: 'session-boot' },
    'p:p3': { postId: 'p:p3', name: 'ui', layer: 'domain', project: 'p', ownerSessionId: 'session-dom', since: '2026-11-01T00:00:00.000Z', revision: 3, history: [{ sessionId: 'session-dom', to: 'session-dom', reason: 'claim' }], pendingHandoff: null, meta: {}, terminatedAt: null, createdBy: 'session-boot' },
    'q:p1': { postId: 'q:p1', name: 'asr', layer: 'domain', project: 'q', ownerSessionId: 'session-other', since: '2026-11-01T00:00:00.000Z', revision: 1, history: [{ sessionId: 'session-other', to: 'session-other', reason: 'claim' }], pendingHandoff: null, meta: {}, terminatedAt: null, createdBy: 'session-boot' },
  }
  fs.writeFileSync(
    path.join(dir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 9, q: 9 }, posts }, null, 2),
    'utf8',
  )
}

await kase('A1', '项目主代退出**本项目普通岗** ⇒ 允许', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const r = releasePost(dir, { actorSessionId: 'session-pm', postId: 'p:p3', expectedRevision: 3, expectedOwnerSessionId: 'session-dom', operationId: op('a1') })
  assert.equal(r.ok, true, `应当允许（${r.code} ${r.message}）`)
  assert.equal(owner(dir, 'p:p3'), null)
  assert.equal(r.detail.releasedBy, 'delegate', '要如实标明代退出')
})

await kase('A2', '项目主代退出**别的项目**普通岗 ⇒ 拒绝（跨项目）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const r = releasePost(dir, { actorSessionId: 'session-pm', postId: 'q:p1', operationId: op('a2') })
  assert.equal(r.ok, false)
  assert.equal(r.code, CODES.AUTHORITY_DENIED)
  assert.equal(owner(dir, 'q:p1'), 'session-other', '账本不许变')
})

await kase('A3', '项目主代退出**体系主岗** ⇒ 拒绝（B2 收紧的那一格；旧 coversPost 放行）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const r = releasePost(dir, { actorSessionId: 'session-pm', postId: 'p:p1', operationId: op('a3') })
  assert.equal(r.ok, false, '项目主不许动体系主岗')
  assert.equal(r.code, CODES.AUTHORITY_DENIED)
  assert.equal(owner(dir, 'p:p1'), 'session-sys', '账本不许变')
})

await kase('A4', '项目主把**体系主岗**换给别人 ⇒ 拒绝', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const r = handoffPost(dir, { actorSessionId: 'session-pm', postId: 'p:p1', toSessionId: 'session-new', operationId: op('a4') })
  assert.equal(r.ok, false)
  assert.equal(r.code, CODES.AUTHORITY_DENIED)
  assert.equal(owner(dir, 'p:p1'), 'session-sys')
})

await kase('A5', '项目主终结自己的**项目主岗** ⇒ 拒绝（清一层治理归体系主/本地维护）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  // 先把项目主岗腾空（由体系主代退出），再让原项目主去终结它。
  const vacate = releasePost(dir, { actorSessionId: 'session-sys', postId: 'p:p2', expectedRevision: 2, operationId: op('a5-vacate') })
  assert.equal(vacate.ok, true, `腾空应当成功（${vacate.code} ${vacate.message}）`)
  const r = terminatePost(dir, { actorSessionId: 'session-pm', postId: 'p:p2', operationId: op('a5') })
  assert.equal(r.ok, false, '项目主不许终结项目主岗')
  assert.equal(r.code, CODES.AUTHORITY_DENIED)
})

await kase('A6', '体系主换任**体系主岗** ⇒ 拒绝（B2：体系主岗换任由有权用户发起）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const r = handoffPost(dir, { actorSessionId: 'session-sys', postId: 'p:p1', toSessionId: 'session-new', operationId: op('a6') })
  assert.equal(r.ok, false)
  assert.equal(r.code, CODES.AUTHORITY_DENIED)
  assert.match(r.message, /本机维护|换任/, '文案要指明体系主岗换任归本机维护')
})

await kase('A7', '体系主代退出**另一个体系主岗** ⇒ 拒绝；本机维护代退出 ⇒ 允许（岗位因此空缺）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  // 造第二个体系主岗：直写账本（会话侧已经不能开/领第二体系主岗，这正是 A9 的结论）。
  const raw = JSON.parse(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'))
  raw.posts['r:p1'] = {
    postId: 'r:p1',
    name: 'system',
    layer: 'system',
    project: 'r',
    ownerSessionId: 'session-sys2',
    since: '2026-11-01T00:00:00.000Z',
    revision: 1,
    history: [{ sessionId: 'session-sys2', to: 'session-sys2', reason: 'claim' }],
    pendingHandoff: null,
    meta: {},
    terminatedAt: null,
    createdBy: 'session-boot',
  }
  fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify(raw, null, 2), 'utf8')

  // B2：体系主只可代退出普通岗/项目主岗；**其他体系主岗由用户管理**。
  const denied = releasePost(dir, { actorSessionId: 'session-sys', postId: 'r:p1', expectedRevision: 1, operationId: op('a7-denied') })
  assert.equal(denied.ok, false, '体系主不许代退出别的体系主岗')
  assert.equal(denied.code, CODES.AUTHORITY_DENIED)
  assert.equal(owner(dir, 'r:p1'), 'session-sys2')

  // 本机维护入口可以（有权用户代退出三层岗位的指定任职）。
  const byUser = releasePost(dir, { actorSessionId: 'human:local', postId: 'r:p1', expectedRevision: 1, expectedOwnerSessionId: 'session-sys2', operationId: op('a7-local') })
  assert.equal(byUser.ok, true, `本机维护应当可以（${byUser.code} ${byUser.message}）`)
  assert.equal(owner(dir, 'r:p1'), null, '岗位因此空缺')
})

await kase('A8', '无岗会话认领**普通空岗** ⇒ 允许（B2：无岗可自领明确指定的普通空岗）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const vacate = releasePost(dir, { actorSessionId: 'session-dom', postId: 'p:p3', expectedRevision: 3, operationId: op('a8-vacate') })
  assert.equal(vacate.ok, true)
  const r = claimPost(dir, { actorSessionId: 'session-nobody', postId: 'p:p3', operationId: op('a8') })
  assert.equal(r.ok, true, `无岗自领普通空岗应当允许（${r.code} ${r.message}）`)
  assert.equal(owner(dir, 'p:p3'), 'session-nobody')
})

await kase('A9', '无岗会话认领**曾经有人在任的体系主岗** ⇒ 拒绝，并指路本机维护', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  // 体系主离岗（自己的岗，合法）
  const leave = releasePost(dir, { actorSessionId: 'session-sys', expectedRevision: 5, operationId: op('a9-leave') })
  assert.equal(leave.ok, true, `体系主退出自己的岗应当允许（${leave.code} ${leave.message}）`)
  // 此刻账本里还有项目主/普通岗在岗（不是"空体系"），一个陌生会话想直接领体系主岗
  const r = claimPost(dir, { actorSessionId: 'session-nobody', postId: 'p:p1', operationId: op('a9') })
  assert.equal(r.ok, false, '既有空缺体系主岗不许由普通会话自领')
  assert.equal(r.code, CODES.AUTHORITY_DENIED)
  assert.match(r.message, /recover-system-post/, '必须指路到本机维护恢复命令（recover-system-post）')
})

await kase('A10', '首次建制：空账本开体系主岗 → 开岗的人完成首任认领 ⇒ 允许；离岗后**同一个创建者**再领 ⇒ 拒绝', async () => {
  const dir = caseDir()
  const opened = openPost(dir, { actorSessionId: 'session-boot', project: 'p', name: 'system', note: '第一次建制', operationId: op('a10-open') })
  assert.equal(opened.ok, true, `空账本开体系主岗应当成功（${opened.code} ${opened.message}）`)
  const first = claimPost(dir, { actorSessionId: 'session-boot', postId: opened.postId, operationId: op('a10-claim') })
  assert.equal(first.ok, true, `首任认领应当成功（${first.code} ${first.message}）`)
  assert.equal(owner(dir, opened.postId), 'session-boot')

  const leave = releasePost(dir, { actorSessionId: 'session-boot', operationId: op('a10-leave') })
  assert.equal(leave.ok, true, `离岗应当成功（${leave.code} ${leave.message}）`)
  const again = claimPost(dir, { actorSessionId: 'session-boot', postId: opened.postId, operationId: op('a10-again') })
  assert.equal(again.ok, false, '曾经有人在任 ⇒ 创建者也不能自行夺回（旧 createdBy 无条件放行已删除）')
  assert.equal(again.code, CODES.AUTHORITY_DENIED)
})

await kase('A11', '过期请求：换人之后，仍有权限的主体提交"预期旧任"的退出 ⇒ STALE_HOLDER，账本不变', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  // 项目主把普通岗换给 session-new（合法的换任）
  const swap = handoffPost(dir, { actorSessionId: 'session-pm', postId: 'p:p3', toSessionId: 'session-new', expectedRevision: 3, expectedOwnerSessionId: 'session-dom', operationId: op('a11-swap') })
  assert.equal(swap.ok, true, `换任应当成功（${swap.code} ${swap.message}）`)
  const revisionAfterSwap = book(dir).posts['p:p3'].revision
  // 项目主**现在仍然有权**（本项目项目主），但它手上的请求基于旧任 session-dom
  const stale = releasePost(dir, { actorSessionId: 'session-pm', postId: 'p:p3', expectedOwnerSessionId: 'session-dom', expectedRevision: revisionAfterSwap, operationId: op('a11-stale') })
  assert.equal(stale.ok, false, '过期请求必须拒绝')
  assert.equal(stale.code, CODES.STALE_HOLDER)
  assert.equal(owner(dir, 'p:p3'), 'session-new', '继任者不受影响')
})

await kase('A12', '同一会话重新上岗后，收到**上一段任职**的退出请求 ⇒ 拒绝（预期版本/预期现任），账本不变', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const firstTenure = book(dir).posts['p:p3'].revision
  // 它先离岗（自己的岗）
  const leave = releasePost(dir, { actorSessionId: 'session-dom', expectedRevision: firstTenure, operationId: op('a12-leave') })
  assert.equal(leave.ok, true, `离岗应当成功（${leave.code} ${leave.message}）`)
  // 又被项目主认领回来（同一会话，新的一段任职）
  const back = claimPost(dir, { actorSessionId: 'session-pm', targetSessionId: 'session-dom', postId: 'p:p3', operationId: op('a12-back') })
  assert.equal(back.ok, true, `代认领应当成功（${back.code} ${back.message}）`)
  // 现在把**第一段任职**的退出请求原样再发一次（带的是旧版本）
  const replay = releasePost(dir, { actorSessionId: 'session-dom', expectedRevision: firstTenure, operationId: op('a12-old') })
  assert.equal(replay.ok, false, '上一段任职的请求不许退掉新的一段')
  assert.equal(replay.code, CODES.REVISION_CONFLICT)
  assert.equal(owner(dir, 'p:p3'), 'session-dom', '注意：人还是它，但**任职是新的那一段**，这条请求不许生效')

  // 而"预期现任写错"的时间：按第二段版本发、却写第一段的现任 ⇒ 同样拒绝
  const currentRevision = book(dir).posts['p:p3'].revision
  const wrongOwner = releasePost(dir, { actorSessionId: 'session-dom', expectedRevision: currentRevision, expectedOwnerSessionId: 'session-ghost', operationId: op('a12-owner') })
  assert.equal(wrongOwner.ok, false)
  assert.equal(wrongOwner.code, CODES.STALE_HOLDER)
  assert.equal(owner(dir, 'p:p3'), 'session-dom')
})

await kase('A13', '重放：同一 operationId + 同一载荷 ⇒ 回原结果，账本不再变化', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const operationId = op('a13')
  const args = { actorSessionId: 'session-dom', expectedRevision: 3, operationId }
  const first = releasePost(dir, args)
  assert.equal(first.ok, true, `第一次应当成功（${first.code} ${first.message}）`)
  const snapshot = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')
  const second = releasePost(dir, args)
  assert.equal(second.ok, true, '重放要回成功')
  assert.equal(second.replayed, true, '必须标明这是重放')
  assert.equal(second.wrote, false, '重放不许再写盘')
  assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), snapshot, '重放后账本字节必须不变')
})

await kase('A14', '同一 operationId + 不同载荷（改了预期版本）⇒ OPERATION_DUPLICATED，账本不变', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const operationId = op('a14')
  const first = releasePost(dir, { actorSessionId: 'session-dom', expectedRevision: 3, operationId })
  assert.equal(first.ok, true, `第一次应当成功（${first.code} ${first.message}）`)
  const snapshot = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')
  const second = releasePost(dir, { actorSessionId: 'session-dom', expectedRevision: 2, operationId })
  assert.equal(second.ok, false)
  assert.equal(second.code, CODES.OPERATION_DUPLICATED, '同一操作标识换载荷必须拒绝，不能当成"重试"')
  assert.equal(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), snapshot)
})

await kase('A15', '本机维护恢复：既有空缺体系主岗 + 预期版本 + localMaintenance ⇒ 成功保留原岗位与历史', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const leave = releasePost(dir, { actorSessionId: 'session-sys', expectedRevision: 5, operationId: op('a15-leave') })
  assert.equal(leave.ok, true, `体系主离岗应当成功（${leave.code} ${leave.message}）`)
  const vacantRevision = book(dir).posts['p:p1'].revision
  const before = book(dir).posts['p:p1']

  // 缺 expectedRevision ⇒ 拒绝（"人看图 → 敲参数"之间岗位可能已经变了）
  const noRevision = claimPost(dir, { actorSessionId: 'human:local', targetSessionId: 'session-rescue', postId: 'p:p1', localMaintenance: true, operationId: op('a15-norev') })
  assert.equal(noRevision.ok, false, '不带预期版本的恢复必须拒绝')
  assert.equal(noRevision.code, CODES.REVISION_CONFLICT)

  // 不带 localMaintenance ⇒ 拒绝（本机维护标记是这条路径唯一的口令）
  const noFlag = claimPost(dir, { actorSessionId: 'human:local', targetSessionId: 'session-rescue', postId: 'p:p1', expectedRevision: vacantRevision, operationId: op('a15-noflag') })
  assert.equal(noFlag.ok, false, '没有 localMaintenance 标记的"人"不许动体系主岗')
  assert.equal(noFlag.code, CODES.AUTHORITY_DENIED)

  // 正路
  const recovered = claimPost(dir, { actorSessionId: 'human:local', targetSessionId: 'session-rescue', postId: 'p:p1', expectedRevision: vacantRevision, localMaintenance: true, operationId: op('a15') })
  assert.equal(recovered.ok, true, `本机维护恢复应当成功（${recovered.code} ${recovered.message}）`)
  const after = book(dir).posts['p:p1']
  assert.equal(after.ownerSessionId, 'session-rescue')
  assert.equal(after.postId, 'p:p1', '必须保留原岗位 id')
  assert.equal(after.name, 'system', '必须保留原岗位名/职责')
  assert.deepEqual(after.history.slice(0, before.history.length), before.history, '必须保留原历史（只在末尾追加）')
  assert.ok(after.history.length > before.history.length, '必须追加一条任职变更')
  assert.equal(after.revision, vacantRevision + 1)
})

await kase('A16', '本机维护入口不许把体系主岗**认给自己**（人不是会话，会写出僵尸岗）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const leave = releasePost(dir, { actorSessionId: 'session-sys', expectedRevision: 5, operationId: op('a16-leave') })
  assert.equal(leave.ok, true)
  const r = claimPost(dir, { actorSessionId: 'human:local', postId: 'p:p1', localMaintenance: true, expectedRevision: book(dir).posts['p:p1'].revision, operationId: op('a16') })
  assert.equal(r.ok, false)
  assert.equal(r.detail && r.detail.reason, 'human-needs-target', '必须要求显式 targetSessionId')
  assert.equal(owner(dir, 'p:p1'), null, '不许写出 human:local 当负责人')
})

await kase('A17', '带**旧退役标记**的会话重新持岗后，按当前任职可以退出（旧标记不再是权限）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  // 造一个"曾经退役"的状态记录（旧门禁的判据就是它）
  const { retireSessionAtomic } = await import('../lib/core/session-records.js')
  const retired = retireSessionAtomic(dir, 'session-dom', { by: 'session-sys', note: '演练：旧标记' })
  assert.equal(retired.ok, true, '退役记录应当写入')

  // 它仍然持着 p:p3（账本说了算），按当前任职退出自己那个岗 ⇒ 允许
  const r = releasePost(dir, { actorSessionId: 'session-dom', operationId: op('a17') })
  assert.equal(r.ok, true, `旧标记不该拦人（${r.code} ${r.message}）`)
  assert.equal(owner(dir, 'p:p3'), null, '账本照常把岗腾空')
})

await kase('A18', '带旧退役标记但**无岗**的会话去代退出别人的岗 ⇒ 仍然 AUTHORITY_DENIED（越权照旧被拒）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const { retireSessionAtomic } = await import('../lib/core/session-records.js')
  retireSessionAtomic(dir, 'session-nobody', { by: 'session-sys', note: '演练：无岗' })
  const r = releasePost(dir, { actorSessionId: 'session-nobody', postId: 'p:p3', expectedOwnerSessionId: 'session-dom', operationId: op('a18') })
  assert.equal(r.ok, false, '无岗就是无管理权，旧标记帮不了它')
  assert.equal(r.code, CODES.AUTHORITY_DENIED)
  assert.equal(owner(dir, 'p:p3'), 'session-dom')
})

await kase('A19', '本机维护标记指向**普通岗** ⇒ 拒绝（维护权限只办既有空缺体系主岗）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const vacant = releasePost(dir, { actorSessionId: 'session-dom', operationId: op('a19-vacate') })
  assert.equal(vacant.ok, true)
  const revision = book(dir).posts['p:p3'].revision
  const r = claimPost(dir, { actorSessionId: 'human:local', targetSessionId: 'session-new', postId: 'p:p3', expectedRevision: revision, localMaintenance: true, operationId: op('a19') })
  assert.equal(r.ok, false, '普通岗不走恢复通道')
  assert.equal(r.code, CODES.AUTHORITY_DENIED)
  assert.equal(r.detail && r.detail.reason, 'local-recover-shape')
  assert.equal(owner(dir, 'p:p3'), null, '账本不许变')
})

await kase('A20', '本机维护标记指向**从未有首任**的体系主岗 ⇒ 拒绝（那是首次建制，不走恢复）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  // 开一个新的体系主岗（还没有人担任过）
  const opened = openPost(dir, { actorSessionId: 'session-sys', project: 'r', name: 'system', note: '第二体系', operationId: op('a20-open') })
  assert.equal(opened.ok, true, `开岗应当成功（${opened.code} ${opened.message}）`)
  const r = claimPost(dir, { actorSessionId: 'human:local', targetSessionId: 'session-new', postId: opened.postId, expectedRevision: opened.revision, localMaintenance: true, operationId: op('a20') })
  assert.equal(r.ok, false, '没做过首任的岗属于首次建制，不由本机恢复代劳')
  assert.equal(r.detail && r.detail.reason, 'local-recover-shape')
  assert.equal(owner(dir, opened.postId), null)
})

await kase('A21', '本机维护恢复：目标已有人 ⇒ 拒绝（"空缺"是硬条件）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const r = claimPost(dir, { actorSessionId: 'human:local', targetSessionId: 'session-new', postId: 'p:p1', expectedRevision: 5, localMaintenance: true, operationId: op('a21') })
  assert.equal(r.ok, false)
  assert.equal(r.detail && r.detail.reason, 'local-recover-shape')
  assert.equal(owner(dir, 'p:p1'), 'session-sys')
})

await kase('A22', '保留身份 `human:local` 不能当**认领目标**（否则账本里会出现"人"持有岗位）', async () => {
  const dir = caseDir()
  seedThreeLayers(dir)
  const revision = book(dir).posts['p:p3'].revision
  const r = claimPost(dir, {
    actorSessionId: 'human:local',
    targetSessionId: 'human:local',
    postId: 'p:p3',
    expectedRevision: revision,
    operationId: op('a22'),
  })
  assert.equal(r.ok, false, '不能把岗认给保留身份')
  assert.equal(r.code, CODES.AUTHORITY_DENIED)
  assert.equal(r.detail && r.detail.reason, 'target-is-reserved-identity')
  assert.equal(owner(dir, 'p:p3'), 'session-dom', '账本不许出现 human:local 当负责人')
})

console.log(`\n[authority] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed) {
  console.log('失败项：')
  for (const f of failures) console.log(`  - ${f.id} ${f.title}\n    ${f.message}`)
  process.exitCode = 1
}
