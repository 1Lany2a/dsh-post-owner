/**
 * F8（体系自我毁灭）+ F5（交接窗）专项测试 —— 2026-11-06 内核解耦第一波止血。
 *
 * 钉住这些事：
 *   A. **体系主岗不许终结**（没有开关、没有例外）；
 *   B. **不许靠 claim 一步拿到体系主岗**（除非空体系 / 自己开的岗 / 已有覆盖权限）；
 *   C. **受控恢复 `resetBootstrap` 只在"确实失去顶层治理"时放行**，其余一律拒；
 *   D. **体检能看见 F8**（而旧的七项自检对同一种状况全绿 —— 这条差异就是它之前没人发现的原因）；
 *   E. **F5**：交接窗绑 revision（旧窗被顶掉后不许换人）+ `expiresAt` 读不懂一律视为过期。
 *
 * 为什么 A/B/C 要一起测：F8 是"两步正常操作 = 不可恢复"的缺陷。
 * 只堵口子不留活路 ⇒ 已经踩坑的体系救不回来；只留活路不堵口子 ⇒ 活路本身就是后门。
 *
 * 隔离纪律：每个用例一个 `mkdtemp` 临时目录 + `finally` 清理；绝不落到真实的 `~/.dsh/dsh-domain-bridge`。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-f8-'))
  roots.push(root)
  process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(root, 'home')
  fs.mkdirSync(path.join(root, 'home'), { recursive: true })
  return root
}
function dirOf(root) {
  return path.join(root, 'state')
}
function postShape(overrides) {
  return {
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
  }
}
/** 落一本带 system + main 的账（项目 p）。`bootstrappedAt` 默认写上（模拟"自举已经发生过"）。 */
function seed(root, extra = {}) {
  const dir = dirOf(root)
  fs.mkdirSync(dir, { recursive: true })
  const posts = {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: SYS }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
    ...extra,
  }
  const book = {
    schemaVersion: 2,
    updatedAt: new Date().toISOString(),
    seq: { p: 3 },
    bootstrappedAt: '2026-10-01T00:00:00.000Z',
    bootstrappedBy: SYS,
    posts,
  }
  fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify(book, null, 2))
  return dir
}
function writeBook(root, book) {
  fs.writeFileSync(path.join(dirOf(root), 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
}
function readBook(root) {
  return JSON.parse(fs.readFileSync(path.join(dirOf(root), 'posts.json'), 'utf8'))
}
function hashPosts(root) {
  return fs.readFileSync(path.join(dirOf(root), 'posts.json'))
}
const SYS = 'session-sys-1'
const MAIN = 'session-main-1'
let seq = 0
function OPS(tag) {
  seq += 1
  return `op-f8-${tag}-${seq}`
}

try {
  const R = await mod('posts')
  const P = await mod('primitives')
  const REC = await mod('recovery')
  const D = await mod('doctor')

  // ══════════════════════════════════════════ A. terminate 不许终结体系主岗
  {
    const root = mk()
    const dir = seed(root)
    // 复现 F8 的第一步：体系主 release 自己的岗（这一步必须仍然合法）
    const released = P.releasePost(dir, { actorSessionId: SYS, operationId: OPS('a-release-sys') })
    eq(released.ok, true, 'A1 体系主可以 release 自己的岗（这一步本身必须仍然合法）')
    eq(released.detail.newOwner, null, 'A2 release 之后岗变成空岗')

    // 第二步：任一项目主去终结那个空着的体系主岗 ⇒ 必须被拒
    const before = hashPosts(root)
    const killed = P.terminatePost(dir, { postId: 'p:p1', actorSessionId: MAIN, note: '顺手清掉', operationId: OPS('a-kill-sys') })
    eq(killed.ok, false, 'A3 项目主不能终结空着的体系主岗（F8 的核心闸）')
    eq(killed.code, R.CODES.AUTHORITY_DENIED, 'A4 拒绝码 AUTHORITY_DENIED')
    eq(killed.detail && killed.detail.reason, 'system-protected', 'A5 理由 system-protected')
    ok(/release-stale-system-post.*recover-system-post/.test(String(killed.message)), 'A6 拒绝文案指路到受控恢复命令')
    ok(before.equals(hashPosts(root)), 'A7 拒绝零写盘（账本一个字节都不变）')

    // 体系主自己也不能终结（此刻它已经没岗，闸仍在）
    const selfKill = P.terminatePost(dir, { postId: 'p:p1', actorSessionId: SYS, operationId: OPS('a-kill-self') })
    eq(selfKill.ok, false, 'A8 体系主自己也不能终结体系主岗')

    // **没有逃生开关**：即便显式传 confirmKillSystem 也一律拒绝。
    // 刻意的设计——任何能从命令行走的开关都会被脚本化，立刻退化成"运维一句话清空顶层治理"。
    const forced = P.terminatePost(dir, { postId: 'p:p1', actorSessionId: SYS, note: '硬来', confirmKillSystem: true, operationId: OPS('a-kill-confirmed') })
    eq(forced.ok, false, 'A9 显式 confirmKillSystem 也不放行（没有逃生开关）')
    eq(forced.detail && forced.detail.reason, 'system-protected', 'A10 拒绝理由仍是 system-protected')
    eq(R.postState(readBook(root).posts['p:p1']), 'vacant', 'A11 体系主岗仍是空岗，没有被弄成墓碑')

    // 非 system 层的普通岗不受这条闸影响（别把保护做成"什么都终结不了"）
    const root2 = mk()
    const dir2 = seed(root2)
    const plain = P.openPost(dir2, { project: 'p', name: 'plain', actorSessionId: MAIN, operationId: OPS('a-open-plain') })
    eq(plain.ok, true, 'A12 夹具：项目主能开普通岗')
    const plainTerm = P.terminatePost(dir2, { postId: plain.postId, actorSessionId: MAIN, operationId: OPS('a-kill-plain') })
    eq(plainTerm.ok, true, 'A13 普通岗照常可以终结（闸只保护 system 层）')
  }

  // ══════════════════════════════════════════ B. claim 不再是"一步拿全局权限"的免检通道
  {
    const root = mk()
    const dir = seed(root)
    // 攻击链第一步（合法）：体系主 release 自己的岗
    P.releasePost(dir, { actorSessionId: SYS, operationId: OPS('b-release-sys') })
    // 此刻 main 岗还被人占着 ⇒ 体系里**有人**，所以"空体系"豁免不成立
    const grabbed = P.claimPost(dir, { postId: 'p:p1', actorSessionId: 'session-stranger', operationId: OPS('b-grab') })
    eq(grabbed.ok, false, 'B1 陌生会话不能靠 claim 直接拿走体系主岗')
    eq(grabbed.code, R.CODES.AUTHORITY_DENIED, 'B2 拒绝码 AUTHORITY_DENIED')
    eq(grabbed.detail && grabbed.detail.reason, 'system-claim-denied', 'B3 理由 system-claim-denied')
    ok(/recover-system-post/.test(String(grabbed.message)), 'B4 拒绝文案指路到本机维护恢复命令（post-owner recover-system-post）')

    // 项目主也不行（它不是体系主，claim 体系主岗同样是越级）
    const byMain = P.claimPost(dir, { postId: 'p:p1', actorSessionId: MAIN, operationId: OPS('b-main') })
    eq(byMain.ok, false, 'B5 项目主也不能 claim 体系主岗')

    // 代认领路径不受这条闸影响（target ≠ actor，走 coversPost，与 F8 无关）
    const root2 = mk()
    const dir2 = seed(root2, {
      'p:p4': { postId: 'p:p4', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: null }) },
    })
    const delegated = P.claimPost(dir2, { postId: 'p:p4', targetSessionId: 'session-w9', actorSessionId: MAIN, operationId: OPS('b-deleg') })
    eq(delegated.ok, true, 'B6 代认领普通岗照常可以（F8 的闸只管"给自己认领体系主岗"）')

    // **空体系豁免**：账本里一个在岗岗位都没有时，claim 体系主岗必须放行
    //（bootstrap / `/register system` 赖以成立的路径，不能被 F8 的闸一起堵掉）
    const root3 = mk()
    const dir3 = dirOf(root3)
    fs.mkdirSync(dir3, { recursive: true })
    writeBook(root3, {
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      seq: { p: 2 },
      posts: { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: null, createdBy: 'session-boot' }) } },
    })
    const bootClaim = P.claimPost(dir3, { postId: 'p:p1', actorSessionId: 'session-boot', operationId: OPS('b-boot-claim') })
    eq(bootClaim.ok, true, 'B7 全新体系（零在岗）里认领体系主岗照常放行（bootstrap 路径没被堵）')

    // **开岗者豁免**：岗是这个人开的（createdBy 相符）⇒ 放行，即便体系里已经有人在岗
    const root4 = mk()
    const dir4 = seed(root4, {
      'p:p9': { postId: 'p:p9', ...postShape({ name: 'system-x', layer: 'system', project: 'p', ownerSessionId: null, createdBy: 'session-boot' }) },
    })
    const created = P.claimPost(dir4, { postId: 'p:p9', actorSessionId: 'session-boot', operationId: OPS('b-created-claim') })
    eq(created.ok, true, 'B8 开这个岗的人可以认领自己开的体系主岗（createdBy 豁免成立）')

    const root5 = mk()
    const dir5 = seed(root5, {
      'p:p9': { postId: 'p:p9', ...postShape({ name: 'system-y', layer: 'system', project: 'p', ownerSessionId: null, createdBy: 'session-elsewhere' }) },
    })
    const other = P.claimPost(dir5, { postId: 'p:p9', actorSessionId: 'session-other', operationId: OPS('b-other-claim') })
    eq(other.ok, false, 'B9 别的人不能（createdBy 豁免只对开岗人本人有效）')
  }

  // ══════════════════════════════════════════ C. 受控恢复：只在真的没有顶层治理时放行
  {
    // C1-C4 正常体系（有在岗体系主）⇒ 一律拒绝
    const root = mk()
    const dir = seed(root)
    const refused = REC.resetBootstrap(dir, { actorSessionId: SYS, reason: '试试看', confirm: REC.RESET_BOOTSTRAP_CONFIRM })
    eq(refused.ok, false, 'C1 有在岗体系主时重置自举闸 ⇒ 拒绝（否则就是绕过权限的后门）')
    eq(refused.detail && refused.detail.reason, 'system-still-staffed', 'C2 理由 system-still-staffed')

    const inspectFine = REC.inspectBootstrapReset(dir)
    eq(inspectFine.allowed, false, 'C3 预检同样回 allowed:false')
    eq(inspectFine.staffed.length, 1, 'C4 预检指出那个在岗体系主')

    // C5-C10 参数级拒绝：零写盘
    const before = hashPosts(root)
    const noConfirm = REC.resetBootstrap(dir, { actorSessionId: SYS, reason: '有原因但没确认' })
    eq(noConfirm.ok, false, 'C5 缺 confirm ⇒ 拒绝')
    eq(noConfirm.detail && noConfirm.detail.reason, 'confirm-required', 'C6 理由 confirm-required')
    const wrongConfirm = REC.resetBootstrap(dir, { actorSessionId: SYS, reason: '确认词大小写不对', confirm: 'reset-bootstrap' })
    eq(wrongConfirm.ok, false, 'C7 confirm 大小写不对 ⇒ 拒绝（字面量不许宽松）')
    const noReason = REC.resetBootstrap(dir, { actorSessionId: SYS, reason: '  ', confirm: REC.RESET_BOOTSTRAP_CONFIRM })
    eq(noReason.ok, false, 'C8 没原因 ⇒ 拒绝')
    const noActor = REC.resetBootstrap(dir, { reason: '没身份', confirm: REC.RESET_BOOTSTRAP_CONFIRM })
    eq(noActor.ok, false, 'C9 没操作者身份 ⇒ 拒绝')
    ok(before.equals(hashPosts(root)), 'C10 以上四次拒绝全部零写盘')

    // C11-C27 真·失去治理 ⇒ 放行，并留全审计
    // 夹具说明：体系主岗已不可能被原语终结，所以"失去治理"的账本只能来自
    // 迁移 / 手改 / 恢复旧备份 —— 这三种正是 `resetBootstrap` 要救的场景，用手改复现是对的。
    const root2 = mk()
    const dir2 = seed(root2)
    const lostBook = readBook(root2)
    lostBook.posts['p:p1'].terminatedAt = '2026-11-05T00:00:00.000Z'
    lostBook.posts['p:p1'].terminatedBy = SYS
    lostBook.posts['p:p1'].terminateNote = '模拟误操作留下的墓碑'
    lostBook.posts['p:p1'].ownerSessionId = null
    writeBook(root2, lostBook)
    eq(R.postState(readBook(root2).posts['p:p1']), 'terminated', 'C11 夹具：账本里确实留下一块体系主岗墓碑（复现 F8 的最终态）')

    const inspectLost = REC.inspectBootstrapReset(dir2)
    eq(inspectLost.allowed, true, 'C12 体系确实失去顶层治理 ⇒ 预检放行')
    eq(inspectLost.terminated.length, 1, 'C13 预检指出那个墓碑')

    const reset = REC.resetBootstrap(dir2, {
      actorSessionId: 'session-operator',
      reason: '误把体系主岗终结成墓碑，需要重建顶层治理',
      confirm: REC.RESET_BOOTSTRAP_CONFIRM,
      operationId: OPS('c-reset'),
    })
    eq(reset.ok, true, 'C14 受控重置成功')
    eq(reset.detail && reset.detail.bootstrapResetCount, 1, 'C15 重置次数记 1')
    eq(reset.detail && reset.detail.wasBootstrappedAt, '2026-10-01T00:00:00.000Z', 'C16 回执写明被清掉的是哪次自举')
    const bookAfter = readBook(root2)
    eq(bookAfter.bootstrappedAt, null, 'C17 账本里自举闸已清空')
    eq(bookAfter.bootstrappedBy, null, 'C18 bootstrappedBy 也清空')
    eq(bookAfter.bootstrapResetBy, 'session-operator', 'C19 落盘记录谁重置的')
    ok(/误把体系主岗终结/.test(String(bookAfter.bootstrapResetReason)), 'C20 落盘记录原因原文')
    eq(bookAfter.bootstrapResetCount, 1, 'C21 落盘记录累计次数')

    const events = R.readEvents(dir2, {}).entries
    const resetEvents = events.filter((row) => row && row.operationType === 'bootstrap-reset')
    eq(resetEvents.length >= 1, true, 'C22 事件流里留下 bootstrap-reset 这一条')
    eq(resetEvents[resetEvents.length - 1].asAuthority, 'recovery', 'C23 事件标明这是恢复动作')

    // 旧岗是墓碑 ⇒ 同名新开必须显式 confirmReuseName（这是既有的"名字不自动复活"规则，
    // 与 F8 无关；重置自举闸并不会替你复活名字）。
    const reborn = P.openPost(dir2, { project: 'p', name: 'system', actorSessionId: 'session-operator', note: '重建顶层治理', confirmReuseName: true, operationId: OPS('c-reborn') })
    eq(reborn.ok, true, 'C24 重置之后可以重新开体系主岗（同名需 confirmReuseName，与 F8 无关）')
    ok(reborn.postId !== 'p:p1', 'C25 新岗是新 postId（旧的墓碑永不复用）')
    ok(Boolean(readBook(root2).bootstrappedAt), 'C26 新一次自举重新把闸关上（自举仍然只此一次）')

    // C27-C28 闸本来就开着 ⇒ 重置没有意义，如实拒绝
    const root6 = mk()
    const dir6 = seed(root6)
    const openBook = readBook(root6)
    openBook.bootstrappedAt = null
    openBook.bootstrappedBy = null
    openBook.posts['p:p1'].terminatedAt = '2026-11-05T00:00:00.000Z'
    openBook.posts['p:p1'].ownerSessionId = null
    writeBook(root6, openBook)
    const already = REC.resetBootstrap(dir6, { actorSessionId: 'session-operator', reason: '闸本来就是开的', confirm: REC.RESET_BOOTSTRAP_CONFIRM })
    eq(already.ok, false, 'C27 闸本来就开着时重置 ⇒ 拒绝')
    eq(already.detail && already.detail.reason, 'nothing-to-reset', 'C28 理由 nothing-to-reset')
  }

  // ══════════════════════════════════════════ D. 体检：差异护栏（旧自检看不见 F8）
  {
    const root = mk()
    const dir = seed(root)
    const lostBook = readBook(root)
    lostBook.posts['p:p1'].terminatedAt = '2026-11-05T00:00:00.000Z'
    lostBook.posts['p:p1'].terminatedBy = SYS
    lostBook.posts['p:p1'].ownerSessionId = null
    writeBook(root, lostBook)

    const gov = REC.systemGovernanceOf(dir)
    eq(gov.healthy, false, 'D1 体系被弄死之后，新体检如实报 healthy:false')
    eq(gov.reason, 'lost', 'D2 理由 lost')
    ok(/reset-bootstrap/.test(String(gov.summary)), 'D3 体检文案指路到受控恢复命令')
    eq(gov.terminated.length, 1, 'D4 列出那个墓碑')

    // 差异护栏：**除了新加的 systemGovernance，其余七项对同一种状况仍然全绿**
    // —— 这条差异正是 F8 之前一直没人发现的原因；同时它证明新的第八项确实在干活。
    const old = D.selfCheck(dir)
    const items = old.items || []
    const govItem = items.find((item) => item.id === 'systemGovernance')
    const others = items.filter((item) => item.id !== 'systemGovernance')
    eq(others.length, 7, 'D5 其余七项仍在（顺序与名字都是原来那七个）')
    eq(others.every((item) => item.ok === true), true, 'D6 旧七项对"体系已死"全绿（这正是 F8 之前没人发现的原因）')
    ok(Boolean(govItem), 'D7 新加的 systemGovernance 项存在')
    eq(govItem && govItem.ok, false, 'D8 新加的那一项如实报红')
    ok(/reset-bootstrap/.test(String(govItem && govItem.detail)), 'D9 那一项的 detail 指路到受控恢复命令')
    eq(old.ok, false, 'D10 selfCheck 总体结论为 false（八项里有一项红）')
    eq(old.canWrite, true, 'D11 仍然 canWrite:true —— 账本本身没坏，坏的是治理链路（这个区分很重要）')

    // 新体检在健康时也不许误报
    const root2 = mk()
    eq(REC.systemGovernanceOf(seed(root2), { ownerEvidence: () => ({ live: true }) }).healthy, true, 'D7 已确认现任可用时体检不误报')
    eq(REC.systemGovernanceOf(dirOf(mk())).healthy, true, 'D8 全新体系（账本不存在）算健康')
    eq(REC.systemGovernanceOf(dirOf(mk())).reason, 'fresh', 'D9 全新体系的理由码是 fresh')
  }

  // ══════════════════════════════════════════ E. F5：交接窗按 revision 绑 + fail-closed
  {
    // E3-E5 旧窗被顶掉后不许换人。
    // 说明：**没有任何原语会在保留窗口的同时推高该岗 revision**（release 会先把岗变空岗、
    // 于是更早的 POST_VACANT 先拦住），所以这条防线针对的是手改账本 / 迁移 / 未来的新操作。
    // 用直接改账本的方式复现，正是它要防的输入。
    const root = mk()
    const dir = seed(root)
    const post = P.openPost(dir, { project: 'p', name: 'win', actorSessionId: MAIN, operationId: OPS('e-open') })
    P.claimPost(dir, { postId: post.postId, actorSessionId: 'session-w1', operationId: OPS('e-claim') })
    const begin = P.beginHandoff(dir, { postId: post.postId, toSessionId: 'session-w2', actorSessionId: MAIN, ttlMs: 60000, operationId: OPS('e-begin') })
    eq(begin.ok, true, 'E1 开一个交接窗口')
    const winBook = readBook(root)
    eq(winBook.posts[post.postId].pendingHandoff.revision, 2, 'E2 窗口绑定在打开时的 revision 上')

    // 模拟"窗口打开之后账本又被写过"：把该岗 revision 推高，窗口原样留着
    winBook.posts[post.postId].revision += 1
    writeBook(root, winBook)
    const drifted = P.handoffPost(dir, { postId: post.postId, toSessionId: 'session-w2', actorSessionId: MAIN, operationId: OPS('e-swap-stale') })
    eq(drifted.ok, false, 'E3 窗口被 revision 漂移顶掉之后，拿旧窗换人必须被拒（F5 核心）')
    eq(drifted.code, R.CODES.HANDOFF_EXPIRED, 'E4 拒绝码 HANDOFF_EXPIRED')
    eq(drifted.detail && drifted.detail.reason, 'window-superseded', 'E5 理由 window-superseded')

    // E6-E7 fail-closed：expiresAt 读不懂 ⇒ 视为已过期（旧实现是 fail-open）
    const root2 = mk()
    const dir2 = seed(root2)
    const p2 = P.openPost(dir2, { project: 'p', name: 'bad', actorSessionId: MAIN, operationId: OPS('e2-open') })
    P.claimPost(dir2, { postId: p2.postId, actorSessionId: 'session-w1', operationId: OPS('e2-claim') })
    for (const bad of ['', 'not-a-date', '2026-13-45', null, undefined]) {
      const book = readBook(root2)
      book.posts[p2.postId].pendingHandoff = {
        to: 'session-w2',
        by: MAIN,
        startedAt: '2026-01-01T00:00:00.000Z',
        expiresAt: bad,
        revision: book.posts[p2.postId].revision,
      }
      writeBook(root2, book)
      const r = P.handoffPost(dir2, { postId: p2.postId, toSessionId: 'session-w2', actorSessionId: MAIN, operationId: OPS(`e2-bad-${String(bad)}`) })
      eq(r.ok, false, `E6 到期时间读不懂（${JSON.stringify(bad)}）⇒ 视为已过期，拒绝换人`)
      eq(r.code, R.CODES.HANDOFF_EXPIRED, `E7 拒绝码是 HANDOFF_EXPIRED（${JSON.stringify(bad)}）`)
    }

    // E8 合法的未过期窗口照常放行（别把 fail-closed 做成"什么都拒"）
    const root3 = mk()
    const dir3 = seed(root3)
    const p3 = P.openPost(dir3, { project: 'p', name: 'good', actorSessionId: MAIN, operationId: OPS('e3-open') })
    P.claimPost(dir3, { postId: p3.postId, actorSessionId: 'session-w1', operationId: OPS('e3-claim') })
    P.beginHandoff(dir3, { postId: p3.postId, toSessionId: 'session-w2', actorSessionId: MAIN, ttlMs: 60000, operationId: OPS('e3-begin') })
    const goodSwap = P.handoffPost(dir3, { postId: p3.postId, toSessionId: 'session-w2', actorSessionId: MAIN, operationId: OPS('e3-swap') })
    eq(goodSwap.ok, true, 'E8 合法窗口内的交接照常成功')

    // E9 历史窗口（无 revision 字段）不因 F5 被一刀切拒掉
    const root4 = mk()
    const dir4 = seed(root4)
    const p4 = P.openPost(dir4, { project: 'p', name: 'legacy', actorSessionId: MAIN, operationId: OPS('e4-open') })
    P.claimPost(dir4, { postId: p4.postId, actorSessionId: 'session-w1', operationId: OPS('e4-claim') })
    const book4 = readBook(root4)
    book4.posts[p4.postId].pendingHandoff = {
      to: 'session-w2',
      by: MAIN,
      startedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
      // 刻意不带 revision：模拟旧版本写下的窗口
    }
    writeBook(root4, book4)
    const legacySwap = P.handoffPost(dir4, { postId: p4.postId, toSessionId: 'session-w2', actorSessionId: MAIN, operationId: OPS('e4-swap') })
    eq(legacySwap.ok, true, 'E9 没有 revision 字段的历史窗口不做 revision 判定（靠过期时间兜底）')

    // E10 过期窗口挡住认领（认领侧也走同一个 isExpired）
    const root5 = mk()
    const dir5 = seed(root5)
    const p5 = P.openPost(dir5, { project: 'p', name: 'stranded', actorSessionId: MAIN, operationId: OPS('e5-open') })
    const book5 = readBook(root5)
    book5.posts[p5.postId].pendingHandoff = { to: 'session-w2', by: MAIN, startedAt: '2026-01-01T00:00:00.000Z', expiresAt: 'garbage' }
    writeBook(root5, book5)
    const claimAfterBad = P.claimPost(dir5, { postId: p5.postId, actorSessionId: 'session-w7', operationId: OPS('e5-claim') })
    eq(claimAfterBad.ok, true, 'E10 坏到期时间的窗口不再永久卡住认领（fail-closed = 视为过期）')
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
      /* 清理失败不影响结论 */
    }
  }
}

console.log(`[f8-selfdefense] 用例 ${pass + fail} 条，PASS ${pass} / FAIL ${fail}`)
if (fail) {
  console.log('失败项：')
  for (const one of fails) console.log(`  - ${one}`)
}
process.exit(fail ? 1 : 0)
