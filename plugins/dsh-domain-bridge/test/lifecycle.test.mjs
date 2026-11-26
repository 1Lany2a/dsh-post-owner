/**
 * **任职生命周期**（1.0 首批新形状，2026-11-15）。
 *
 * 本文件原先是「/run 与 /health 坏掉时不静默」的护栏（v0.8.5），它测的是
 * "命令服务缺位时回落到进程内 handler" —— 那条回落**已删**（现在 /run 只有一条执行路径，
 * 宿主抛错就如实回"结果未知"）。路由注册/重复路由/失效 ctx 那三条已由
 * `robustness.test.mjs`（R43/R44/R48）与 `menu.test.mjs` 分别钉住，不在这里重复。
 *
 * 现在它钉的是**一套任职从生到死**的形状，每一步都读 `posts.json` 对账（不看回执里的词）：
 *
 *   开岗（空岗）→ 认领 → 换任 → 退出（岗位留成空岗）→ 终结（墓碑）
 *
 * 外加 B2「第一版权限表」里最容易退化的四格（用户 2026-11-15 口径）：
 *   · 体系主岗的**换任**一律拒绝（在任体系主自己挑继任也不行），只有本机维护能做；
 *   · 体系主**退出自己的岗**仍然允许（岗位变空岗，不是终结）；
 *   · 体系主**不能代退出别人的体系主岗**（别人的岗归用户管），本机维护可以；
 *   · 体系主岗**永远不许终结**（墓碑不可复活），连本机维护也不行。
 *
 * 隔离：全部用临时目录 + `DSH_DOMAIN_BRIDGE_HOME`，绝不碰真实 `~/.dsh/dsh-domain-bridge`。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  claimPost,
  handoffPost,
  openPost,
  releasePost,
  terminatePost,
} from '../lib/core/primitives.js'
import { LOCAL_ACTOR_ID, activePosts, findPostsByName, postState, readBook } from '../lib/core/posts.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-life-'))
process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(ROOT, 'home')
fs.mkdirSync(process.env.DSH_DOMAIN_BRIDGE_HOME, { recursive: true })

let passed = 0
const fails = []
function ok(cond, message) {
  if (cond) passed += 1
  else {
    fails.push(message)
    console.log(`[FAIL] ${message}`)
  }
}
function eq(actual, expected, message) {
  ok(actual === expected, `${message}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}

let seq = 0
function caseDir() {
  const dir = path.join(ROOT, `c${++seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
const bookOf = (stateDir) => readBook(stateDir).book
const postOf = (stateDir, postId) => (bookOf(stateDir).posts || {})[postId] || null
const stateOf = (stateDir, postId) => postState(postOf(stateDir, postId))
const postsBytes = (stateDir) => fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')

const SYS = 'session-founder'
const WORKER = 'session-worker'
const HEIR = 'session-heir'
const SECOND = 'session-second'

// ══════════════════════════════════════════ 主链：开岗 → 认领 → 换任 → 退出 → 终结
{
  const dir = caseDir()

  // ① 开岗：空账本自举第一个体系主岗 —— 必须带 note（它是留给后人的第一句话）
  {
    const noNote = openPost(dir, { project: 'p', name: 'system', actorSessionId: SYS, operationId: 'op-l1-nonote' })
    eq(noNote.ok, false, 'L1 空账本开体系主岗缺 note ⇒ 拒绝')
    eq(noNote.code, 'BOOTSTRAP_NOTE_REQUIRED', 'L2 拒绝码 BOOTSTRAP_NOTE_REQUIRED')
    ok(!fs.existsSync(path.join(dir, 'posts.json')), 'L3 拒绝路径不建账本')

    const opened = openPost(dir, { project: 'p', name: 'system', note: '建制：第一个体系主岗', actorSessionId: SYS, operationId: 'op-l1-open' })
    eq(opened.ok, true, 'L4 带 note ⇒ 自举成功')
    eq(opened.revision, 1, 'L5 新岗位 revision=1')
    const sys = bookOf(dir).posts['p:p1']
    ok(sys && sys.ownerSessionId === null, 'L6 开岗建的是空岗')
    eq(sys && sys.layer, 'system', 'L7 名字 system ⇒ 体系主岗')
    eq(sys && sys.createdBy, SYS, 'L8 记开岗人')
    eq(stateOf(dir, 'p:p1'), 'vacant', 'L9 三态 vacant')
    ok(typeof bookOf(dir).bootstrappedAt === 'string' && bookOf(dir).bootstrappedAt, 'L10 自举闸落盘（只此一次）')
  }

  // ② 认领：首次建制 = 开岗人自己认领（history 为空 + createdBy === actor）
  {
    const claimed = claimPost(dir, { postId: 'p:p1', actorSessionId: SYS, operationId: 'op-l1-claim' })
    eq(claimed.ok, true, 'L11 开岗人可完成首次认领')
    eq(postOf(dir, 'p:p1').ownerSessionId, SYS, 'L12 账本 ownerSessionId ＝ 认领会话')
    eq(postOf(dir, 'p:p1').revision, 2, 'L13 revision 恰好 +1')
    eq(stateOf(dir, 'p:p1'), 'staffed', 'L14 三态 staffed')
    eq((postOf(dir, 'p:p1').history || []).at(-1).reason, 'claim', 'L15 history 记 claim')
  }

  // ③ 开普通岗 → 别人认领（一个会话最多一个岗：认领人当时无岗）
  {
    const opened = openPost(dir, { project: 'p', name: 'docs', note: '文档岗', actorSessionId: SYS, operationId: 'op-l1-open-docs' })
    eq(opened.ok, true, 'L16 体系主开普通岗成功')
    eq(postOf(dir, 'p:p2').layer, 'domain', 'L17 普通名 ⇒ domain 层')
    const claimed = claimPost(dir, { postId: 'p:p2', actorSessionId: WORKER, operationId: 'op-l1-claim-docs' })
    eq(claimed.ok, true, 'L18 普通会话认领空岗成功')
    eq(postOf(dir, 'p:p2').ownerSessionId, WORKER, 'L19 owner ＝ 认领人')
  }

  // ④ 换任：前任离岗、继任在岗，**同一次提交**里完成（岗位状态不变）
  {
    const before = postOf(dir, 'p:p2')
    const swapped = handoffPost(dir, { postId: 'p:p2', toSessionId: HEIR, actorSessionId: WORKER, reason: '自己交给继任', operationId: 'op-l1-handoff' })
    eq(swapped.ok, true, 'L20 现任可把岗位交给继任')
    eq(swapped.detail.previousOwner, WORKER, 'L21 回执记前任')
    eq(swapped.detail.newOwner, HEIR, 'L22 回执记继任')
    const after = postOf(dir, 'p:p2')
    eq(after.ownerSessionId, HEIR, 'L23 账本已换人')
    eq(after.revision, before.revision + 1, 'L24 换任一次 revision 恰好 +1')
    eq(stateOf(dir, 'p:p2'), 'staffed', 'L25 换任不改三态（仍 staffed）')
    const last = (after.history || []).at(-1)
    eq(last && last.from, WORKER, 'L26 history 记 from')
    eq(last && last.to, HEIR, 'L27 history 记 to')
    eq(last && last.reason, '自己交给继任', 'L28 history 记 reason')
  }

  // ⑤ 退出：岗位留成空岗，会话继续可用；history 记 release
  {
    const released = releasePost(dir, { actorSessionId: HEIR, operationId: 'op-l1-release' })
    eq(released.ok, true, 'L29 持岗会话可退出（零业务参数）')
    eq(released.postId, 'p:p2', 'L30 交出的就是自己那个岗')
    const row = postOf(dir, 'p:p2')
    eq(row.ownerSessionId, null, 'L31 交出后是空岗')
    eq(row.terminatedAt, null, 'L32 退出不是终结（岗位还在）')
    eq(stateOf(dir, 'p:p2'), 'vacant', 'L33 三态 vacant')
    eq((row.history || []).at(-1).reason, 'release', 'L34 history 记 release')
    // 无岗再退出（2026-11-15 起）：如实报告"没有变更"，不再是错误、也不写盘
    const bytes = postsBytes(dir)
    const again = releasePost(dir, { actorSessionId: HEIR, operationId: 'op-l1-release-again' })
    eq(again.ok, true, 'L35 无岗再退出 ⇒ ok:true（报告无变更，不是错误）')
    eq(again.detail.changed, false, 'L36 changed=false')
    eq(again.detail.reason, 'no-post-held', 'L37 理由 no-post-held')
    eq(postsBytes(dir), bytes, 'L38 无变更零写盘')
  }

  // ⑥ 终结：空岗 → 墓碑（名字退出活跃集合、postId 不复用）
  {
    const terminated = terminatePost(dir, { postId: 'p:p2', actorSessionId: SYS, note: '文档岗撤销', operationId: 'op-l1-terminate' })
    eq(terminated.ok, true, 'L39 体系主可终结空岗')
    const tomb = postOf(dir, 'p:p2')
    ok(typeof tomb.terminatedAt === 'string' && tomb.terminatedAt, 'L40 写 terminatedAt')
    eq(tomb.terminatedBy, SYS, 'L41 记 terminatedBy')
    eq(tomb.terminateNote, '文档岗撤销', 'L42 记终结说明')
    eq(stateOf(dir, 'p:p2'), 'terminated', 'L43 三态 terminated')
    eq(findPostsByName(bookOf(dir), 'docs').active.length, 0, 'L44 名字退出活跃集合')
    eq(findPostsByName(bookOf(dir), 'docs').terminated.length, 1, 'L45 墓碑留在账本里（历史不删）')
    // 墓碑不可复活：同名再开必须显式 confirmReuseName（防"清空再自封"）
    const reopen = openPost(dir, { project: 'p', name: 'docs', actorSessionId: SYS, operationId: 'op-l1-reopen' })
    eq(reopen.code, 'POST_TERMINATED', 'L46 同名再开默认拒绝（不自动复活）')
    const reopened = openPost(dir, { project: 'p', name: 'docs', actorSessionId: SYS, confirmReuseName: true, operationId: 'op-l1-reopen-confirmed' })
    eq(reopened.ok, true, 'L47 显式 confirmReuseName ⇒ 可新建同名岗位')
    ok(reopened.postId !== 'p:p2', 'L48 新岗位是新 postId（身份不复用）')
  }

  // ⑦ 整条链的历任记录完整（一条不丢、顺序不乱）
  {
    const chain = (postOf(dir, 'p:p2').history || []).map((step) => step.reason)
    eq(chain.join(','), 'claim,自己交给继任,release,terminate', 'L49 岗位历任链完整（含终结那一步）')
    eq(activePosts(bookOf(dir)).some((row) => row.postId === 'p:p2'), false, 'L50 墓碑不在活跃集合里')
  }
}

// ══════════════════════════════════════════ B2 权限表的四格（体系主岗）
{
  const dir = caseDir()
  eq(openPost(dir, { project: 'p', name: 'system', note: '建制', actorSessionId: SYS, operationId: 'op-l2-open' }).ok, true, 'L51 夹具：自举体系主岗')
  eq(claimPost(dir, { postId: 'p:p1', actorSessionId: SYS, operationId: 'op-l2-claim' }).ok, true, 'L52 夹具：首次建制由开岗人认领')

  // 第二本 / 第三本体系主岗（体系主可以再开；用来验"别人的体系主岗"）
  const q = openPost(dir, { project: 'q', name: 'system', actorSessionId: SYS, operationId: 'op-l2-open-q' })
  eq(q.ok, true, 'L53 体系主可开第二本体系主岗')
  const r = openPost(dir, { project: 'r', name: 'system', actorSessionId: SYS, operationId: 'op-l2-open-r' })
  eq(r.ok, true, 'L54 体系主可开第三本体系主岗')

  // 让 q 岗先有首任（首次建制归开岗人）——SYS 得先腾出自己手上的 p:p1
  eq(releasePost(dir, { actorSessionId: SYS, operationId: 'op-l2-free' }).ok, true, 'L55 夹具：SYS 先退出 p:p1（腾出手）')
  eq(claimPost(dir, { postId: q.postId, actorSessionId: SYS, operationId: 'op-l2-claim-q' }).ok, true, 'L56 夹具：q 岗首次认领给 SYS')
  // 本机维护把 q 岗换给 SECOND ⇒ 从此 q 是"别人的体系主岗"
  const granted = handoffPost(dir, { postId: q.postId, toSessionId: SECOND, actorSessionId: LOCAL_ACTOR_ID, reason: '本机维护指派', operationId: 'op-l2-grant-q' })
  eq(granted.ok, true, 'L57 本机维护可换任体系主岗（这是唯一合法路径）')
  eq(postOf(dir, q.postId).ownerSessionId, SECOND, 'L58 q 岗现任是 SECOND')
  // SYS 再拿一本自己的（r 岗从未有人担任 ⇒ 首次建制仍归开岗人）
  eq(claimPost(dir, { postId: r.postId, actorSessionId: SYS, operationId: 'op-l2-claim-r' }).ok, true, 'L59 SYS 认领 r 岗（首次建制）')

  // ① 体系主换任：**一律拒绝**（在任者自己挑继任也不行）
  {
    const bytes = postsBytes(dir)
    const own = handoffPost(dir, { postId: r.postId, toSessionId: HEIR, actorSessionId: SYS, operationId: 'op-l2-handoff-own' })
    eq(own.ok, false, 'L60 体系主不能换任自己的体系主岗（哪怕发起人就是现任）')
    eq(own.code, 'AUTHORITY_DENIED', 'L61 拒绝码 AUTHORITY_DENIED')
    eq(postsBytes(dir), bytes, 'L62 拒绝零写盘')
    const other = handoffPost(dir, { postId: q.postId, toSessionId: HEIR, actorSessionId: SYS, operationId: 'op-l2-handoff-other' })
    eq(other.ok, false, 'L63 体系主不能换任别人的体系主岗')
    eq(other.code, 'AUTHORITY_DENIED', 'L64 拒绝码 AUTHORITY_DENIED')
    eq(postOf(dir, q.postId).ownerSessionId, SECOND, 'L65 别人的任职纹丝不动')
  }

  // ② 体系主不能代退出别人的体系主岗；本机维护可以
  {
    const bytes = postsBytes(dir)
    const out = releasePost(dir, { postId: q.postId, actorSessionId: SYS, operationId: 'op-l2-release-other' })
    eq(out.ok, false, 'L66 体系主不能代退出别人的体系主岗')
    eq(out.code, 'AUTHORITY_DENIED', 'L67 拒绝码 AUTHORITY_DENIED')
    eq(postOf(dir, q.postId).ownerSessionId, SECOND, 'L68 别人的任职纹丝不动')
    eq(postsBytes(dir), bytes, 'L69 拒绝零写盘')
    const local = releasePost(dir, {
      postId: q.postId,
      actorSessionId: LOCAL_ACTOR_ID,
      // 代退出必须带"我看到的是哪一段任职"（2026-11-15 补修）：认人 + 认版本都带上。
      expectedOwnerSessionId: SECOND,
      expectedRevision: postOf(dir, q.postId).revision,
      operationId: 'op-l2-release-local',
    })
    eq(local.ok, true, 'L70 本机维护可代退出体系主岗')
    eq(postOf(dir, q.postId).ownerSessionId, null, 'L71 岗位变空岗（不是终结）')
  }

  // ③ 体系主**退出自己的岗**仍然允许；但退出之后不能再自领（已有首任）
  {
    const out = releasePost(dir, { actorSessionId: SYS, operationId: 'op-l2-release-self' })
    eq(out.ok, true, 'L72 体系主可退出自己的岗')
    eq(postOf(dir, r.postId).ownerSessionId, null, 'L73 岗位变空岗')
    eq(postOf(dir, r.postId).terminatedAt, null, 'L74 退出不是终结')
    ok(typeof bookOf(dir).bootstrappedAt === 'string' && bookOf(dir).bootstrappedAt, 'L75 自举闸不清（不许"清空再自封"）')
    const bytes = postsBytes(dir)
    const climb = claimPost(dir, { postId: r.postId, actorSessionId: SYS, operationId: 'op-l2-climb' })
    eq(climb.ok, false, 'L76 既有空缺体系主岗不许普通会话自领（含原开岗人）')
    eq(climb.code, 'AUTHORITY_DENIED', 'L77 拒绝码 AUTHORITY_DENIED')
    eq(climb.detail.reason, 'system-claim-denied', 'L78 理由 system-claim-denied')
    eq(postsBytes(dir), bytes, 'L79 拒绝零写盘')
  }

  // ④ 体系主岗永远不许终结（空岗也不行；本机维护也不行）
  {
    const bytes = postsBytes(dir)
    const bySystem = terminatePost(dir, { postId: r.postId, actorSessionId: SYS, operationId: 'op-l2-term-sys' })
    eq(bySystem.ok, false, 'L80 体系主岗不许终结')
    eq(bySystem.code, 'AUTHORITY_DENIED', 'L81 拒绝码 AUTHORITY_DENIED')
    eq(bySystem.detail.reason, 'system-protected', 'L82 理由 system-protected')
    const byLocal = terminatePost(dir, { postId: r.postId, actorSessionId: LOCAL_ACTOR_ID, operationId: 'op-l2-term-local' })
    eq(byLocal.ok, false, 'L83 本机维护也不许终结体系主岗')
    eq(postOf(dir, r.postId).terminatedAt, null, 'L84 墓碑不许被写出来')
    eq(postsBytes(dir), bytes, 'L85 拒绝零写盘')
  }
}

// ══════════════════════════════════════════ 拒绝路径：没有人能用"预期版本"越过前置条件
{
  const dir = caseDir()
  openPost(dir, { project: 'p', name: 'system', note: '建制', actorSessionId: SYS, operationId: 'op-l3-open' })
  claimPost(dir, { postId: 'p:p1', actorSessionId: SYS, operationId: 'op-l3-claim' })
  openPost(dir, { project: 'p', name: 'vac', note: '', actorSessionId: SYS, operationId: 'op-l3-open2' })
  const bytes = postsBytes(dir)
  const out = releasePost(dir, { postId: 'p:p2', actorSessionId: SYS, operationId: 'op-l3-release-vacant' })
  eq(out.ok, false, 'L80 空岗没有可退出的人 ⇒ 拒绝')
  eq(out.code, 'POST_VACANT', 'L81 拒绝码 POST_VACANT')
  eq(postsBytes(dir), bytes, 'L82 拒绝零写盘')
  // 五条原语都没有 force 参数（SPEC §2.4 的检验 3）
  for (const fn of [openPost, claimPost, handoffPost, releasePost, terminatePost]) {
    ok(!String(fn).includes('force'), `L83 原语 ${fn.name} 不许带 force 参数`)
  }
}

if (process.env.KEEP_TMP !== '1') {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}
const total = passed + fails.length
if (fails.length) {
  console.log('')
  console.log('--- 失败明细 ---')
  for (const item of fails) console.log(`  ${item}`)
  console.log(`[lifecycle] 用例 ${total} 条，PASS ${passed} / FAIL ${fails.length}`)
  process.exit(1)
}
console.log(`[lifecycle] 用例 ${total} 条全部通过`)
