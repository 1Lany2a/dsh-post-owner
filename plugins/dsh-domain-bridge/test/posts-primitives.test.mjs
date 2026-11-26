/**
 * 五条原语（`lib/core/primitives.js`）专项测试 —— 施工卡 T3 的验收。
 *
 * 钉住 SPEC §2.4 的三条检验 + §2.5 的权限表 + §4.7 的「拒绝零写盘」：
 *   1. `release` 一个业务参数都不需要；
 *   2. 每条原语只改一个状态（revision 恰好 +1、history 恰好 +1）；
 *   3. 没有任何原语带 `force`；
 *   4. 无岗 / 越权 / 跨项目 / 空岗终结 / 已占用 一律**零写盘**；
 *   5. 一个会话最多一个岗位（公理二）、postId 永不复用、name 只在活跃集合里唯一（§2.3）。
 *
 * 夹具：直接落一本账（模拟 T14 迁移后的初始状态：`p:system` + `p:main` 两个岗），
 * 因为「谁有权开第一个岗」这个问题在 1.0 里由迁移回答，不由原语回答。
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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-posts-prim-'))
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
const SYS = 'session-sys-1'
const MAIN = 'session-main-1'

/** 落一本带 system + main 的账（项目 p）。 */
function seed(root, extra = {}) {
  const dir = dirOf(root)
  fs.mkdirSync(dir, { recursive: true })
  const posts = {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: SYS }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
    ...extra,
  }
  const book = { schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 3 }, posts }
  fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify(book, null, 2))
  return dir
}
function readBook(root) {
  return JSON.parse(fs.readFileSync(path.join(dirOf(root), 'posts.json'), 'utf8'))
}
function onePost(root, postId) {
  return readBook(root).posts[postId]
}
/** 业务真值目录树哈希。`security.jsonl` 是 T6 的安全留痕（SPEC §3.3：拒绝时也写、只在 state 目录已存在时写），
 *  不属于业务真值，因此排除在"零写盘"之外。 */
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
      else if (entry.isFile() && entry.name !== 'security.jsonl') out[path.relative(dir, full)] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
    }
  }
  walk(dir)
  return out
}
/** 断言"这次调用没写盘"：目录树哈希不变（目录压根不存在也算）。 */
function zeroWrite(root, fn) {
  const dir = dirOf(root)
  const before = fs.existsSync(dir) ? JSON.stringify(hashTree(dir)) : '∅'
  const result = fn()
  const after = fs.existsSync(dir) ? JSON.stringify(hashTree(dir)) : '∅'
  return { result, unchanged: before === after }
}

try {
  const P = await mod('primitives')
  const R = await mod('posts')
  const { openPost, claimPost, handoffPost, releasePost, terminatePost, beginHandoff } = P
  const OPS = (tag) => `op-${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`

  // ══════════════════════════════════════════ A. post 开岗
  {
    const root = mk()
    const dir = seed(root)

    // A1 没有身份
    {
      const { result, unchanged } = zeroWrite(root, () => openPost(dir, { project: 'p', name: 'x' }))
      eq(result.ok, false, 'A1 没有操作人 ⇒ 拒绝')
      eq(result.code, R.CODES.AUTHORITY_DENIED, 'A2 拒绝码 AUTHORITY_DENIED')
      eq(unchanged, true, 'A3 拒绝零写盘')
    }

    // A4 无岗会话开岗（连状态目录都不该被动到——这里目录已存在，验字节不变）
    {
      const { result, unchanged } = zeroWrite(root, () => openPost(dir, { project: 'p', name: 'x', actorSessionId: 'session-nobody' }))
      eq(result.ok, false, 'A4 无岗会话不能开岗')
      eq(result.code, R.CODES.AUTHORITY_DENIED, 'A5 无岗 ⇒ AUTHORITY_DENIED')
      eq(unchanged, true, 'A6 无岗拒绝零写盘')
    }

    // A7 项目主开普通岗
    const opened = openPost(dir, { project: 'p', name: 'demo', actorSessionId: MAIN, note: '演示岗', operationId: OPS('open') })
    eq(opened.ok, true, 'A7 项目主开普通岗成功')
    eq(opened.postId, 'p:p3', 'A8 新 postId 按项目序号分配')
    eq(opened.revision, 1, 'A9 新岗位 revision=1')
    const demo = onePost(root, 'p:p3')
    eq(demo.name, 'demo', 'A10 名字落盘')
    eq(demo.layer, 'domain', 'A11 普通名 ⇒ domain 层')
    eq(demo.ownerSessionId, null, 'A12 开岗建的是空岗')
    eq(demo.note, '演示岗', 'A13 开岗说明落盘')
    eq(demo.createdBy, MAIN, 'A14 记开岗人')
    eq(opened.detail.state, 'vacant', 'A15 回执里是空岗')

    // A16 同 operationId 重放：不产生第二个岗
    const replay = openPost(dir, { project: 'p', name: 'demo', actorSessionId: MAIN, note: '演示岗', operationId: opened.operationId })
    eq(replay.ok, true, 'A16 同 operationId 重放成功')
    eq(replay.replayed, true, 'A17 重放标记')
    eq(Object.keys(readBook(root).posts).length, 3, 'A18 重放不新增岗位')

    // A19 不同 operationId 但同名 ⇒ POST_ALREADY_OCCUPIED（名字在活跃集合里唯一）
    {
      const { result, unchanged } = zeroWrite(root, () => openPost(dir, { project: 'p', name: 'demo', actorSessionId: MAIN, operationId: OPS('dup') }))
      eq(result.ok, false, 'A19 同名再开 ⇒ 拒绝')
      eq(result.code, R.CODES.POST_ALREADY_OCCUPIED, 'A20 拒绝码 POST_ALREADY_OCCUPIED')
      eq(result.detail.reason, 'name-taken', 'A21 理由 name-taken')
      eq(unchanged, true, 'A22 同名拒绝零写盘')
    }

    // A23 名字非法
    {
      const r = openPost(dir, { project: 'p', name: 'a:b', actorSessionId: MAIN, operationId: OPS('badname') })
      eq(r.ok, false, 'A23 名字带冒号 ⇒ 拒绝')
      eq(r.detail.reason, 'invalid-args', 'A24 理由 invalid-args（不自造错误码）')
    }

    // A25 岗位负责人不能开岗
    {
      const claim = claimPost(dir, { name: 'demo', actorSessionId: 'session-w1', operationId: OPS('claim-demo') })
      eq(claim.ok, true, 'A25 先让 w1 认领 demo（为后面的越权用例准备）')
      const { result, unchanged } = zeroWrite(root, () => openPost(dir, { project: 'p', name: 'evil', actorSessionId: 'session-w1', operationId: OPS('evil') }))
      eq(result.ok, false, 'A26 岗位负责人不能开新岗')
      eq(result.code, R.CODES.AUTHORITY_DENIED, 'A27 拒绝码 AUTHORITY_DENIED')
      eq(unchanged, true, 'A28 越权拒绝零写盘')
    }

    // A29 只有 system 能开 system 岗；项目主开 system 岗要被拒
    {
      const { result, unchanged } = zeroWrite(root, () => openPost(dir, { project: 'q', name: 'system', actorSessionId: MAIN, operationId: OPS('sysbyprop') }))
      eq(result.ok, false, 'A29 项目主不能开 system 岗')
      eq(result.code, R.CODES.AUTHORITY_DENIED, 'A30 拒绝码 AUTHORITY_DENIED')
      eq(unchanged, true, 'A31 拒绝零写盘')
    }

    // A32 体系主能跨项目开岗
    {
      const r = openPost(dir, { project: 'q', name: 'asr', actorSessionId: SYS, operationId: OPS('sys-q') })
      eq(r.ok, true, 'A32 体系主跨项目开岗成功')
      eq(r.postId, 'q:p1', 'A33 新项目从 p1 开始（postId 带项目前缀，不撞）')
    }

    // A34 缺 project
    {
      const r = openPost(dir, { name: 'noproj', actorSessionId: SYS, operationId: OPS('noproj') })
      eq(r.ok, false, 'A34 缺 project ⇒ 拒绝')
      eq(r.detail.reason, 'no-project', 'A35 理由 no-project')
    }
  }

  // A36-A40 终结后同名复用：默认不复活，显式 confirmReuseName 才新建
  {
    const root = mk()
    const dir = seed(root)
    openPost(dir, { project: 'p', name: 'reuse', actorSessionId: MAIN, operationId: OPS('reuse-open') })
    const postId = readBook(root).posts['p:p3'].postId
    terminatePost(dir, { postId, actorSessionId: MAIN, operationId: OPS('reuse-term') })

    const { result, unchanged } = zeroWrite(root, () => openPost(dir, { project: 'p', name: 'reuse', actorSessionId: MAIN, operationId: OPS('reuse-again') }))
    eq(result.ok, false, 'A36 终结后同名再开 ⇒ 默认拒绝（不自动复活）')
    eq(result.code, R.CODES.POST_TERMINATED, 'A37 拒绝码 POST_TERMINATED')
    eq(result.detail.reason, 'name-terminated', 'A38 理由 name-terminated')
    eq(unchanged, true, 'A39 拒绝零写盘')

    const again = openPost(dir, { project: 'p', name: 'reuse', actorSessionId: MAIN, confirmReuseName: true, operationId: OPS('reuse-confirmed') })
    eq(again.ok, true, 'A40 显式 confirmReuseName ⇒ 新建同名岗位成功')
    ok(again.postId !== postId, 'A41 新岗位拿到**新的** postId（身份不复用）')
    eq(readBook(root).posts[postId].terminatedAt === null, false, 'A42 旧墓碑仍在账本里（历史不删）')
  }

  // A43-A50 名字只在「项目内」唯一（SPEC §9 裁决 J2）：跨项目允许同名，裸名歧义拒绝
  {
    const root = mk()
    const dir = seed(root)
    const a = openPost(dir, { project: 'p', name: 'ui', actorSessionId: MAIN, operationId: OPS('j2-p') })
    eq(a.ok, true, 'A43 p 项目开 ui 成功')
    const b = openPost(dir, { project: 'q', name: 'ui', actorSessionId: SYS, operationId: OPS('j2-q') })
    eq(b.ok, true, 'A44 q 项目也能开同名 ui（跨项目允许同名）')
    eq(readBook(root).posts['q:p1'].name, 'ui', 'A45 两条同名岗位各自独立')

    const dup = zeroWrite(root, () => openPost(dir, { project: 'p', name: 'ui', actorSessionId: MAIN, operationId: OPS('j2-dup') }))
    eq(dup.result.ok, false, 'A46 同项目内同名仍然拒绝')
    eq(dup.result.code, R.CODES.POST_ALREADY_OCCUPIED, 'A47 拒绝码 POST_ALREADY_OCCUPIED')
    eq(dup.result.detail.reason, 'name-taken', 'A48 理由 name-taken')
    eq(dup.unchanged, true, 'A49 拒绝零写盘')

    // 裸名歧义：claim 不带 project ⇒ 拒绝并列出候选（不猜）
    const ambiguous = zeroWrite(root, () => claimPost(dir, { name: 'ui', actorSessionId: 'session-wx', operationId: OPS('j2-amb') }))
    eq(ambiguous.result.ok, false, 'A50 裸名在两个项目都有 ⇒ 拒绝')
    eq(ambiguous.result.detail.reason, 'not-found', 'A51 归到"找不到"而非乱猜')
    eq(ambiguous.unchanged, true, 'A52 拒绝零写盘')

    // p 的 ui 终结后，p 内复名仍需 confirmReuseName；q 的 ui 完全不受影响
    terminatePost(dir, { postId: a.postId, actorSessionId: MAIN, operationId: OPS('j2-term') })
    const reuseNo = openPost(dir, { project: 'p', name: 'ui', actorSessionId: MAIN, operationId: OPS('j2-reuse-no') })
    eq(reuseNo.code, R.CODES.POST_TERMINATED, 'A53 同项目内已终结的名字仍需 confirmReuseName')
    const reuseYes = openPost(dir, { project: 'p', name: 'ui', actorSessionId: MAIN, confirmReuseName: true, operationId: OPS('j2-reuse-yes') })
    eq(reuseYes.ok, true, 'A54 显式 confirmReuseName 后可在该项目内复用名字')
    ok(reuseYes.postId !== a.postId, 'A55 新岗位新 postId（身份不复用）')
  }

  // ══════════════════════════════════════════ B. claim 认领
  {
    const root = mk()
    const dir = seed(root)
    const vacant = openPost(dir, { project: 'p', name: 'vac', actorSessionId: MAIN, operationId: OPS('v-open') })
    eq(vacant.ok, true, 'B1 准备一个空岗')

    const claimed = claimPost(dir, { postId: vacant.postId, actorSessionId: 'session-w1', operationId: OPS('c1') })
    eq(claimed.ok, true, 'B2 w1 认领空岗成功')
    eq(claimed.revision, 2, 'B3 认领后 revision=2（恰好 +1）')
    const post = onePost(root, vacant.postId)
    eq(post.ownerSessionId, 'session-w1', 'B4 负责人落盘')
    eq(post.history.length, 1, 'B5 history 恰好 +1 条')
    eq(post.history[0].reason, 'claim', 'B6 history 记 claim')
    eq(claimed.detail.state, 'staffed', 'B7 回执三态 staffed')

    // B8 已被占
    {
      const { result, unchanged } = zeroWrite(root, () => claimPost(dir, { postId: vacant.postId, actorSessionId: 'session-w2', operationId: OPS('c2') }))
      eq(result.ok, false, 'B8 已有负责人的岗位不能再认领')
      eq(result.code, R.CODES.POST_ALREADY_OCCUPIED, 'B9 拒绝码 POST_ALREADY_OCCUPIED')
      eq(result.detail.reason, 'occupied', 'B10 理由 occupied')
      eq(unchanged, true, 'B11 拒绝零写盘')
    }

    // B12 同一会话不能占第二个岗（公理二）
    const vacant2 = openPost(dir, { project: 'p', name: 'vac2', actorSessionId: MAIN, operationId: OPS('v2-open') })
    {
      const { result, unchanged } = zeroWrite(root, () => claimPost(dir, { postId: vacant2.postId, actorSessionId: 'session-w1', operationId: OPS('c3') }))
      eq(result.ok, false, 'B12 已持岗的会话不能认领第二个岗')
      eq(result.code, R.CODES.SESSION_ALREADY_ASSIGNED, 'B13 拒绝码 SESSION_ALREADY_ASSIGNED')
      eq(result.detail.heldPostId, vacant.postId, 'B14 回执指出它现在占着哪个岗')
      eq(unchanged, true, 'B15 拒绝零写盘')
    }

    // B16 按名字认领（不看 postId）
    {
      const r = claimPost(dir, { name: 'vac2', actorSessionId: 'session-w2', operationId: OPS('c4') })
      eq(r.ok, true, 'B16 按名字认领成功')
      eq(r.postId, vacant2.postId, 'B17 命中正确岗位')
    }

    // B18 不存在的岗位
    {
      const { result, unchanged } = zeroWrite(root, () => claimPost(dir, { postId: 'p:p99', actorSessionId: 'session-w3', operationId: OPS('c5') }))
      eq(result.ok, false, 'B18 不存在 ⇒ 拒绝')
      eq(result.code, R.CODES.POST_NOT_FOUND, 'B19 拒绝码 POST_NOT_FOUND')
      eq(unchanged, true, 'B20 拒绝零写盘')
    }

    // B21 代认领：项目主给 w3 认领
    const vacant3 = openPost(dir, { project: 'p', name: 'vac3', actorSessionId: MAIN, operationId: OPS('v3-open') })
    {
      const r = claimPost(dir, { postId: vacant3.postId, targetSessionId: 'session-w3', actorSessionId: MAIN, operationId: OPS('c6') })
      eq(r.ok, true, 'B21 项目主可代认领（代操作靠 authority，不靠 force）')
      eq(r.detail.newOwner, 'session-w3', 'B22 负责人是目标会话而不是操作人')
    }

    // B23 代认领越权：岗位负责人替别人认领
    const vacant4 = openPost(dir, { project: 'p', name: 'vac4', actorSessionId: MAIN, operationId: OPS('v4-open') })
    {
      const { result, unchanged } = zeroWrite(root, () => claimPost(dir, { postId: vacant4.postId, targetSessionId: 'session-w9', actorSessionId: 'session-w1', operationId: OPS('c7') }))
      eq(result.ok, false, 'B23 岗位负责人不能代别人认领')
      eq(result.code, R.CODES.AUTHORITY_DENIED, 'B24 拒绝码 AUTHORITY_DENIED')
      eq(unchanged, true, 'B25 拒绝零写盘')
    }

    // B26 revision 乐观锁
    {
      const { result, unchanged } = zeroWrite(root, () => claimPost(dir, { postId: vacant4.postId, actorSessionId: 'session-w4', expectedRevision: 99, operationId: OPS('c8') }))
      eq(result.ok, false, 'B26 revision 对不上 ⇒ 拒绝')
      eq(result.code, R.CODES.REVISION_CONFLICT, 'B27 拒绝码 REVISION_CONFLICT')
      eq(unchanged, true, 'B28 拒绝零写盘')
    }
  }

  // ══════════════════════════════════════════ C. 交接窗口 + handoff
  {
    const root = mk()
    const dir = seed(root)
    const post = openPost(dir, { project: 'p', name: 'hand', actorSessionId: MAIN, operationId: OPS('h-open') })
    claimPost(dir, { postId: post.postId, actorSessionId: 'session-w1', operationId: OPS('h-claim') })

    // C1 窗口目标不对 ⇒ HANDOFF_PENDING
    const begin = beginHandoff(dir, { postId: post.postId, toSessionId: 'session-w2', actorSessionId: MAIN, ttlMs: 60000, operationId: OPS('h-begin') })
    eq(begin.ok, true, 'C1 体系/项目主能发起交接窗口')
    {
      const { result, unchanged } = zeroWrite(root, () => handoffPost(dir, { postId: post.postId, toSessionId: 'session-w3', actorSessionId: MAIN, operationId: OPS('h-mismatch') }))
      eq(result.ok, false, 'C2 窗口目标不一致 ⇒ 拒绝')
      eq(result.code, R.CODES.HANDOFF_PENDING, 'C3 拒绝码 HANDOFF_PENDING')
      eq(result.detail.pendingTo, 'session-w2', 'C4 回执说出窗口的真实目标')
      eq(unchanged, true, 'C5 拒绝零写盘')
    }

    // C6 未过期窗口挡住认领。真实形状：有人发起过交接、随后岗位被 release 成了空岗
    //    （release 不清窗口——窗口是"给某个目标留的门"），这时别人来认领必须被挡住。
    {
      const stranded = openPost(dir, { project: 'p', name: 'stranded', actorSessionId: MAIN, operationId: OPS('h-str-open') })
      claimPost(dir, { postId: stranded.postId, actorSessionId: 'session-w4', operationId: OPS('h-str-claim') })
      // 直接落一个"空岗 + 未过期窗口"的形状（release 之后崩溃/中断就会留下它）
      const book = readBook(root)
      book.posts[stranded.postId].ownerSessionId = null
      book.posts[stranded.postId].pendingHandoff = {
        to: 'session-w6',
        by: MAIN,
        startedAt: new Date().toISOString(),
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }
      fs.writeFileSync(path.join(dirOf(root), 'posts.json'), JSON.stringify(book, null, 2))
      const { result, unchanged } = zeroWrite(root, () => claimPost(dir, { postId: stranded.postId, actorSessionId: 'session-w4', operationId: OPS('h-claim-blocked') }))
      eq(result.ok, false, 'C6 未过期交接窗口挡住认领（即使岗位是空的）')
      eq(result.code, R.CODES.HANDOFF_PENDING, 'C7 拒绝码 HANDOFF_PENDING')
      eq(unchanged, true, 'C8 拒绝零写盘')

      // C8b 窗口过期后照样能认领，并顺手把过期窗口清掉
      const book2 = readBook(root)
      book2.posts[stranded.postId].pendingHandoff.expiresAt = '2020-01-01T00:00:00.000Z'
      fs.writeFileSync(path.join(dirOf(root), 'posts.json'), JSON.stringify(book2, null, 2))
      const revived = claimPost(dir, { postId: stranded.postId, actorSessionId: 'session-w4', operationId: OPS('h-claim-expired') })
      eq(revived.ok, true, 'C8b 过期窗口不挡认领')
      eq(revived.detail.clearedExpiredHandoff, true, 'C8c 过期窗口在认领时被清掉')
      eq(onePost(root, stranded.postId).pendingHandoff, null, 'C8d 账本里窗口确实清空了')
    }

    // C9 窗口内交接成功
    const swapped = handoffPost(dir, { postId: post.postId, toSessionId: 'session-w2', actorSessionId: MAIN, operationId: OPS('h-swap') })
    eq(swapped.ok, true, 'C9 窗口内交接成功')
    eq(swapped.detail.previousOwner, 'session-w1', 'C10 回执记前任')
    eq(swapped.detail.newOwner, 'session-w2', 'C11 回执记新负责人')
    const after = onePost(root, post.postId)
    eq(after.ownerSessionId, 'session-w2', 'C12 账本已换人')
    eq(after.pendingHandoff, null, 'C13 交接完成后窗口清空')
    eq(after.revision, 4, 'C14 revision 逐次 +1（1 开岗 → 2 认领 → 3 开窗口 → 4 交接）')
    eq(after.history.length, 2, 'C15 history 恰好两条')
    eq(after.history[1].from, 'session-w1', 'C16 history 记 from')
    eq(after.history[1].to, 'session-w2', 'C17 history 记 to')

    // C18 交给同一个人
    {
      const { result, unchanged } = zeroWrite(root, () => handoffPost(dir, { postId: post.postId, toSessionId: 'session-w2', actorSessionId: MAIN, operationId: OPS('h-same') }))
      eq(result.ok, false, 'C18 交给现任负责人 ⇒ 拒绝')
      eq(result.code, R.CODES.SESSION_ALREADY_ASSIGNED, 'C19 拒绝码 SESSION_ALREADY_ASSIGNED')
      eq(unchanged, true, 'C20 拒绝零写盘')
    }

    // C21 交给一个已经占着别的岗的会话（换人这一步）
    const other = openPost(dir, { project: 'p', name: 'other', actorSessionId: MAIN, operationId: OPS('h-other') })
    claimPost(dir, { postId: other.postId, actorSessionId: 'session-w3', operationId: OPS('h-other-claim') })
    {
      const { result, unchanged } = zeroWrite(root, () => handoffPost(dir, { postId: post.postId, toSessionId: 'session-w3', actorSessionId: MAIN, operationId: OPS('h-busy') }))
      eq(result.ok, false, 'C21 目标会话已有岗 ⇒ 拒绝')
      eq(result.code, R.CODES.SESSION_ALREADY_ASSIGNED, 'C22 拒绝码 SESSION_ALREADY_ASSIGNED')
      eq(result.detail.heldPostId, other.postId, 'C23 回执指出它占着哪个岗')
      eq(unchanged, true, 'C24 拒绝零写盘')
    }

    // C22b 同一个目标，**开窗口这一步也必须拒**（2026-11-08 用户口径）：
    //   交接传递的是岗位及其之上的工作状态 ⇒ 接任会话必须是干净的。
    //   以前只有 handoffPost 查这件事，beginHandoff 不查 ⇒ 窗口能开、卡会投给那个会话并唤醒它、
    //   界面显示"交接进行中"，直到最后 swap 才报失败。用户原话：这会导致交接混乱。
    {
      const { result, unchanged } = zeroWrite(root, () =>
        beginHandoff(dir, { postId: post.postId, toSessionId: 'session-w3', actorSessionId: MAIN, ttlMs: 60000, operationId: OPS('h-begin-busy') }),
      )
      eq(result.ok, false, 'C22b 开窗口时目标已有岗 ⇒ 拒绝（fail fast，不等到 swap）')
      eq(result.code, R.CODES.SESSION_ALREADY_ASSIGNED, 'C22c 拒绝码与 handoffPost 逐字相同')
      eq(result.detail.reason, 'session-busy', 'C22d 理由 session-busy')
      eq(result.detail.heldPostId, other.postId, 'C22e 回执指出它占着哪个岗')
      eq(unchanged, true, 'C22f 拒绝零写盘（窗口没被打开）')
    }
    // C22g 反向：干净目标的窗口照常能开（别把这条约束做成过度收紧）
    //   ⚠️ 必须用**另一个岗位**做对照：在 `post` 上开窗口会把后面的 C25/C27 全部堵成
    //   HANDOFF_PENDING（一个岗位同时只允许一个有效窗口）——那会让这三条用例假红。
    {
      const freePost = openPost(dir, { project: 'p', name: 'free', actorSessionId: MAIN, operationId: OPS('h-free') })
      claimPost(dir, { postId: freePost.postId, actorSessionId: 'session-w8', operationId: OPS('h-free-claim') })
      const clean = beginHandoff(dir, { postId: freePost.postId, toSessionId: 'session-clean-1', actorSessionId: MAIN, ttlMs: 60000, operationId: OPS('h-begin-clean') })
      eq(clean.ok, true, 'C22g 目标没有岗位 ⇒ 窗口照常打开')
      const after = readBook(root)
      eq(after.posts[freePost.postId].pendingHandoff.to, 'session-clean-1', 'C22h 窗口目标正确')
    }

    // C25 前任自己交接（self-handoff）：不需要额外 authority
    {
      const r = handoffPost(dir, { postId: post.postId, toSessionId: 'session-w5', actorSessionId: 'session-w2', operationId: OPS('h-self'), reason: '自己交给别人' })
      eq(r.ok, true, 'C25 现任负责人可以自己交接')
      eq(r.detail.previousOwner, 'session-w2', 'C26 前任正确')
    }

    // C27 无关的岗位负责人代交接 ⇒ 拒绝
    {
      const { result, unchanged } = zeroWrite(root, () => handoffPost(dir, { postId: post.postId, toSessionId: 'session-w6', actorSessionId: 'session-w1', operationId: OPS('h-unauth') }))
      eq(result.ok, false, 'C27 既不是现任也不是主管 ⇒ 拒绝交接')
      eq(result.code, R.CODES.AUTHORITY_DENIED, 'C28 拒绝码 AUTHORITY_DENIED')
      eq(unchanged, true, 'C29 拒绝零写盘')
    }

    // C30 空岗交接（没人可交）
    const emptyPost = openPost(dir, { project: 'p', name: 'nobody', actorSessionId: MAIN, operationId: OPS('h-nobody') })
    {
      const { result, unchanged } = zeroWrite(root, () => handoffPost(dir, { postId: emptyPost.postId, toSessionId: 'session-w7', actorSessionId: MAIN, operationId: OPS('h-empty') }))
      eq(result.ok, false, 'C30 空岗交接 ⇒ 拒绝')
      eq(result.code, R.CODES.POST_VACANT, 'C31 拒绝码 POST_VACANT（空岗专用码）')
      eq(result.detail.reason, 'post-vacant', 'C32 理由 post-vacant')
      eq(unchanged, true, 'C33 拒绝零写盘')
    }
  }

  // C34 过期窗口：过期即拒，且不写盘
  {
    const root = mk()
    const dir = seed(root)
    const post = openPost(dir, { project: 'p', name: 'exp', actorSessionId: MAIN, operationId: OPS('e-open') })
    claimPost(dir, { postId: post.postId, actorSessionId: 'session-w1', operationId: OPS('e-claim') })
    // 直接塞一个已过期的窗口（模拟"昨天发起的交接，今天才点确认"）
    const book = readBook(root)
    book.posts[post.postId].pendingHandoff = { to: 'session-w2', by: MAIN, startedAt: '2026-01-01T00:00:00.000Z', expiresAt: '2026-01-02T00:00:00.000Z' }
    fs.writeFileSync(path.join(dirOf(root), 'posts.json'), JSON.stringify(book, null, 2))
    const { result, unchanged } = zeroWrite(root, () => handoffPost(dir, { postId: post.postId, toSessionId: 'session-w2', actorSessionId: MAIN, operationId: OPS('e-swap') }))
    eq(result.ok, false, 'C34 过期窗口 ⇒ 拒绝')
    eq(result.code, R.CODES.HANDOFF_EXPIRED, 'C35 拒绝码 HANDOFF_EXPIRED')
    eq(result.detail.expiredAt, '2026-01-02T00:00:00.000Z', 'C36 回执说出过期时间')
    eq(unchanged, true, 'C37 拒绝零写盘')
  }

  // ══════════════════════════════════════════ D. release 退役
  {
    const root = mk()
    const dir = seed(root)
    const post = openPost(dir, { project: 'p', name: 'rel', actorSessionId: MAIN, operationId: OPS('r-open') })
    claimPost(dir, { postId: post.postId, actorSessionId: 'session-w1', operationId: OPS('r-claim') })

    // D1 检验 1：release 一个业务参数都不需要
    const released = releasePost(dir, { actorSessionId: 'session-w1', operationId: OPS('r1') })
    eq(released.ok, true, 'D1 release 只需要操作人 + operationId（零业务参数）')
    eq(released.postId, post.postId, 'D2 交出的就是自己那个岗')
    const afterRelease = onePost(root, post.postId)
    eq(afterRelease.ownerSessionId, null, 'D3 交出后是空岗')
    eq(afterRelease.since, null, 'D4 since 清空')
    eq(afterRelease.terminatedAt, null, 'D5 退役不是终结（岗位还在）')
    eq(afterRelease.revision, 3, 'D6 revision 恰好 +1')
    eq(afterRelease.history[afterRelease.history.length - 1].reason, 'release', 'D7 history 记 release')

    // D8 再 release（2026-11-15 起）：手上没岗 ⇒ **成功但没有变更**，零写盘、零错误
    {
      const { result, unchanged } = zeroWrite(root, () => releasePost(dir, { actorSessionId: 'session-w1', operationId: OPS('r2') }))
      eq(result.ok, true, 'D8 无岗可交 ⇒ 如实报告无变更（不再是错误）')
      eq(result.code, null, 'D9 无变更的回执码是 null')
      eq(result.detail.reason, 'no-post-held', 'D10 理由仍是 no-post-held')
      eq(result.detail.changed, false, 'D10b changed=false')
      eq(unchanged, true, 'D11 无变更零写盘')
    }

    // D12 代退役：项目主可以；无关岗位负责人不行
    claimPost(dir, { postId: post.postId, actorSessionId: 'session-w2', operationId: OPS('r-claim2') })
    {
      const { result, unchanged } = zeroWrite(root, () => releasePost(dir, { postId: post.postId, expectedRevision: onePost(root, post.postId).revision, actorSessionId: 'session-w1', operationId: OPS('r-byworker') }))
      eq(result.ok, false, 'D12 无关岗位负责人不能代退役')
      eq(result.code, R.CODES.AUTHORITY_DENIED, 'D13 拒绝码 AUTHORITY_DENIED')
      eq(unchanged, true, 'D14 拒绝零写盘')
    }
    const delegated = releasePost(dir, { postId: post.postId, expectedRevision: onePost(root, post.postId).revision, actorSessionId: MAIN, operationId: OPS('r-bymain') })
    eq(delegated.ok, true, 'D15 项目主可代退役（特权动作，走 authority）')
    eq(delegated.detail.previousOwner, 'session-w2', 'D16 回执记被退役的人')

    // D17 对空岗 release（显式给 postId）⇒ 拒绝但码是 AUTHORITY_DENIED（前置条件不成立）
    {
      const { result, unchanged } = zeroWrite(root, () => releasePost(dir, { postId: post.postId, expectedRevision: onePost(root, post.postId).revision, actorSessionId: MAIN, operationId: OPS('r-empty') }))
      eq(result.ok, false, 'D17 空岗没有可退役的人')
      eq(result.detail.reason, 'post-vacant', 'D18 理由 post-vacant')
      eq(unchanged, true, 'D19 拒绝零写盘')
    }

    // D20 复业：退役后同一个岗可以被别人再认领（不需要解除任何标记）
    const reClaim = claimPost(dir, { postId: post.postId, actorSessionId: 'session-w7', operationId: OPS('r-reclaim') })
    eq(reClaim.ok, true, 'D20 退役后空岗可再认领（复业＝认领空岗）')
    eq(reClaim.postId, post.postId, 'D21 认领的是同一个岗（postId 不变）')

    // D22 历史里历任都在
    const chain = onePost(root, post.postId).history.map((h) => h.reason)
    eq(chain.join(','), 'claim,release,claim,release,claim', 'D22 历任链完整（claim/release/claim/release/claim）')
  }

  // ══════════════════════════════════════════ E. terminate 终结
  {
    const root = mk()
    const dir = seed(root)
    const post = openPost(dir, { project: 'p', name: 'term', actorSessionId: MAIN, operationId: OPS('t-open') })

    // E1 有人时不能终结
    claimPost(dir, { postId: post.postId, actorSessionId: 'session-w1', operationId: OPS('t-claim') })
    {
      const { result, unchanged } = zeroWrite(root, () => terminatePost(dir, { postId: post.postId, actorSessionId: MAIN, operationId: OPS('t-occupied') }))
      eq(result.ok, false, 'E1 有负责人的岗位不能终结')
      eq(result.code, R.CODES.POST_ALREADY_OCCUPIED, 'E2 拒绝码 POST_ALREADY_OCCUPIED')
      eq(result.detail.reason, 'occupied', 'E3 理由 occupied')
      eq(unchanged, true, 'E4 拒绝零写盘')
    }

    // E5 空岗后，岗位负责人（domain 层）不能终结
    releasePost(dir, { actorSessionId: 'session-w1', operationId: OPS('t-release') })
    {
      const { result, unchanged } = zeroWrite(root, () => terminatePost(dir, { postId: post.postId, actorSessionId: 'session-w1', operationId: OPS('t-bydomain') }))
      eq(result.ok, false, 'E5 岗位负责人不能终结岗位')
      eq(result.code, R.CODES.AUTHORITY_DENIED, 'E6 拒绝码 AUTHORITY_DENIED')
      eq(unchanged, true, 'E7 拒绝零写盘')
    }

    // E8 项目主终结空岗
    const terminated = terminatePost(dir, { postId: post.postId, actorSessionId: MAIN, note: '不该再存在', operationId: OPS('t1') })
    eq(terminated.ok, true, 'E8 项目主终结空岗成功')
    const tomb = onePost(root, post.postId)
    ok(typeof tomb.terminatedAt === 'string' && tomb.terminatedAt.length > 0, 'E9 写 terminatedAt')
    eq(tomb.terminatedBy, MAIN, 'E10 记 terminatedBy')
    eq(tomb.terminateNote, '不该再存在', 'E11 记终结说明')
    eq(tomb.revision, 4, 'E12 revision 恰好 +1')
    eq(R.postState(tomb), 'terminated', 'E13 三态 terminated')
    // E14 名字退出活跃集合
    eq(R.findPostsByName(readBook(root), 'term').active.length, 0, 'E14 名字退出活跃集合（找不到活跃同名岗）')
    eq(R.findPostsByName(readBook(root), 'term').terminated.length, 1, 'E15 墓碑还在（历史不删）')

    // E16 二次终结
    {
      const { result, unchanged } = zeroWrite(root, () => terminatePost(dir, { postId: post.postId, actorSessionId: MAIN, operationId: OPS('t2') }))
      eq(result.ok, false, 'E16 已终结 ⇒ 拒绝')
      eq(result.code, R.CODES.POST_TERMINATED, 'E17 拒绝码 POST_TERMINATED')
      eq(unchanged, true, 'E18 拒绝零写盘')
    }

    // E19 终结的岗不能被认领
    {
      const { result, unchanged } = zeroWrite(root, () => claimPost(dir, { postId: post.postId, actorSessionId: 'session-w8', operationId: OPS('t-claim-dead') }))
      eq(result.ok, false, 'E19 已终结的岗不能认领')
      eq(result.code, R.CODES.POST_TERMINATED, 'E20 拒绝码 POST_TERMINATED')
      eq(unchanged, true, 'E21 拒绝零写盘')
    }

    // E22 跨项目终结：p 的项目主不能终结 q 的岗
    const qPost = openPost(dir, { project: 'q', name: 'qpost', actorSessionId: SYS, operationId: OPS('t-q') })
    {
      const { result, unchanged } = zeroWrite(root, () => terminatePost(dir, { postId: qPost.postId, actorSessionId: MAIN, operationId: OPS('t-cross') }))
      eq(result.ok, false, 'E22 项目主不能终结别的项目的岗')
      eq(result.code, R.CODES.AUTHORITY_DENIED, 'E23 拒绝码 AUTHORITY_DENIED')
      eq(unchanged, true, 'E24 拒绝零写盘')
    }
    // E25 体系主可以
    eq(terminatePost(dir, { postId: qPost.postId, actorSessionId: SYS, operationId: OPS('t-q-sys') }).ok, true, 'E25 体系主可跨项目终结')
  }

  // ══════════════════════════════════════════ H. 「人」＝本机维护入口（`human:local`，2026-11-15 收窄）
  //
  // 旧语义（2026-11-12）里「人」是 `human:gui`（GUI 前端通道）。用户裁定后这条通道**已删**：
  // 命令层/工具层/界面都产生不出操作者 id，只剩本机 CLI（`bin/post-owner.mjs`）能造出
  // `human:local`。原语层因此只保留两条边界，并且**都要显式参数**：
  //   ① 人不能当认领目标（不指定 target 就会写出 ownerSessionId='human:local' 的僵尸岗）；
  //   ② 既有空缺体系主岗**只有** `localMaintenance:true` + 预期版本这一条恢复路径。
  // 旧 id `human:gui` 在新语义下**不特殊**：它就是一个不存在的会话（authorityOf 回 null）。
  {
    const root = mk()
    const dir = seed(root)
    const LOCAL = R.LOCAL_ACTOR_ID
    eq(typeof LOCAL, 'string', 'H0 posts.js 必须导出 LOCAL_ACTOR_ID（旧名 HUMAN_ACTOR_ID 已删）')
    eq(R.isLocalActor(LOCAL), true, 'H0b 本机维护 id 被 isLocalActor 认出')
    eq(R.isLocalActor('human:gui'), false, 'H0c 旧 id human:gui 不再特殊')

    // H1 人不能把岗位认到自己名下（缺 target）
    {
      const vacant = openPost(dir, { project: 'p', name: 'human-target', actorSessionId: MAIN, operationId: OPS('h-open') })
      eq(vacant.ok, true, 'H1 准备一个空岗')
      const { result, unchanged } = zeroWrite(root, () => claimPost(dir, { postId: vacant.postId, actorSessionId: LOCAL, operationId: OPS('h1-notarget') }))
      eq(result.ok, false, 'H1b 「人」不带 target ⇒ 拒绝（人不是账本里的会话）')
      eq(result.code, R.CODES.AUTHORITY_DENIED, 'H1c 拒绝码 AUTHORITY_DENIED')
      eq(result.detail.reason, 'human-needs-target', 'H1d 理由 human-needs-target')
      eq(unchanged, true, 'H1e 拒绝零写盘')
      // ① 旧 id `human:gui` **不再特殊**：它不推导出任何权限（authorityOf 回 null），
      //    所以它走不到"人"这条专条上；它之所以拿不到岗位，是因为没人能把它当身份注入，
      //    而不是因为原语又给它开了一条特例。这就是"通道已删"在原语层的等价判据。
      eq(R.authorityOf(readBook(root), 'human:gui'), null, 'H1f 旧 id human:gui 不再从账本/豁免里推出任何权限')
      eq(R.authorityOf(readBook(root), LOCAL).human, true, 'H1g 本机维护 id 是唯一带 human 豁免的操作者')
      eq(
        Object.values(readBook(root).posts).some((row) => row.ownerSessionId === LOCAL),
        false,
        'H1h 账本里绝不许出现 ownerSessionId=human:local（没人能退出它的僵尸岗）',
      )
    }

    // H2 人代认领普通岗：显式 target 才认，owner 是目标会话（不是人）
    {
      const vacant = openPost(dir, { project: 'p', name: 'human-deleg', actorSessionId: MAIN, operationId: OPS('h2-open') })
      const r = claimPost(dir, {
        postId: vacant.postId,
        targetSessionId: 'session-picked-by-human',
        actorSessionId: LOCAL,
        operationId: OPS('h2-claim'),
      })
      eq(r.ok, true, 'H2 本机维护可代认领普通岗（显式 target）')
      eq(onePost(root, vacant.postId).ownerSessionId, 'session-picked-by-human', 'H2b owner 是目标会话，不是 human:local')
      eq(onePost(root, vacant.postId).by, LOCAL, 'H2c by 记发起者（本机维护）')
    }

    // H3 既有空缺体系主岗：三条路分开验（本机维护恢复 / 普通会话 / 旧 id）
    {
      const SYS_VACANT = 'p:p8'
      const book = readBook(root)
      book.posts[SYS_VACANT] = {
        postId: SYS_VACANT,
        ...postShape({
          name: 'ledger-system',
          layer: 'system',
          project: 'p',
          ownerSessionId: null,
          createdBy: 'session-founder',
          revision: 5,
          // 有过首任 ⇒ 已不是"首次建制"，普通会话再也不能自领
          history: [{ sessionId: 'session-old-sys', from: null, to: 'session-old-sys', reason: 'claim', operationId: 'op-old', at: '2026-11-02T00:00:00.000Z' }],
        }),
      }
      fs.writeFileSync(path.join(dirOf(root), 'posts.json'), JSON.stringify(book, null, 2))

      // ① 本机维护，但**缺 localMaintenance 标记** ⇒ 拒绝
      {
        const { result, unchanged } = zeroWrite(root, () =>
          claimPost(dir, { postId: SYS_VACANT, targetSessionId: 'session-next-sys', actorSessionId: LOCAL, expectedRevision: 5, operationId: OPS('h3-noflag') }),
        )
        eq(result.ok, false, 'H3 本机维护缺 localMaintenance 标记 ⇒ 拒绝')
        eq(result.code, R.CODES.AUTHORITY_DENIED, 'H3b 拒绝码 AUTHORITY_DENIED')
        eq(result.detail.reason, 'local-recover-flag-required', 'H3c 理由 local-recover-flag-required')
        eq(unchanged, true, 'H3d 拒绝零写盘')
      }
      // ② 带标记但缺预期版本 ⇒ 拒绝（REVISION_CONFLICT 那一格）
      {
        const { result, unchanged } = zeroWrite(root, () =>
          claimPost(dir, { postId: SYS_VACANT, targetSessionId: 'session-next-sys', actorSessionId: LOCAL, localMaintenance: true, operationId: OPS('h3-norev') }),
        )
        eq(result.ok, false, 'H3e 本机维护恢复必须带预期版本')
        eq(result.code, R.CODES.REVISION_CONFLICT, 'H3f 拒绝码 REVISION_CONFLICT')
        eq(result.detail.reason, 'local-recover-needs-revision', 'H3g 理由 local-recover-needs-revision')
        eq(unchanged, true, 'H3h 拒绝零写盘')
      }
      // ③ 预期版本过期 ⇒ 拒绝
      {
        const { result, unchanged } = zeroWrite(root, () =>
          claimPost(dir, { postId: SYS_VACANT, targetSessionId: 'session-next-sys', actorSessionId: LOCAL, localMaintenance: true, expectedRevision: 1, operationId: OPS('h3-stalerev') }),
        )
        eq(result.ok, false, 'H3i 预期版本对不上 ⇒ 拒绝')
        eq(result.code, R.CODES.REVISION_CONFLICT, 'H3j 拒绝码 REVISION_CONFLICT')
        eq(unchanged, true, 'H3k 拒绝零写盘')
      }
      // ④ 旧 id human:gui 走同一条路 ⇒ 不特殊，按"没有权限的陌生人"拒
      {
        const { result, unchanged } = zeroWrite(root, () =>
          claimPost(dir, { postId: SYS_VACANT, targetSessionId: 'session-next-sys', actorSessionId: 'human:gui', localMaintenance: true, expectedRevision: 5, operationId: OPS('h3-oldgui') }),
        )
        eq(result.ok, false, 'H3l 旧 id human:gui 不再是特权操作者')
        eq(result.code, R.CODES.AUTHORITY_DENIED, 'H3m 拒绝码 AUTHORITY_DENIED')
        eq(unchanged, true, 'H3n 拒绝零写盘')
      }
      // ⑤ 普通会话自领既有空缺体系主岗 ⇒ 拒绝（旧实现"谁都能一步拿全局权限"那条洞）
      {
        const { result, unchanged } = zeroWrite(root, () =>
          claimPost(dir, { postId: SYS_VACANT, actorSessionId: 'session-climber', operationId: OPS('h3-climb') }),
        )
        eq(result.ok, false, 'H3o 普通会话不能自领既有空缺体系主岗')
        eq(result.code, R.CODES.AUTHORITY_DENIED, 'H3p 拒绝码 AUTHORITY_DENIED')
        eq(result.detail.reason, 'system-claim-denied', 'H3q 理由 system-claim-denied')
        eq(unchanged, true, 'H3r 拒绝零写盘')
      }
      // ⑥ 本机维护 + localMaintenance + 预期版本 ⇒ 唯一合法的恢复路径
      const recovered = claimPost(dir, {
        postId: SYS_VACANT,
        targetSessionId: 'session-restored-sys',
        actorSessionId: LOCAL,
        localMaintenance: true,
        expectedRevision: 5,
        operationId: OPS('h3-recover'),
      })
      eq(recovered.ok, true, 'H3s 本机维护可恢复既有空缺体系主岗')
      eq(onePost(root, SYS_VACANT).ownerSessionId, 'session-restored-sys', 'H3t 体系主岗恢复给目标会话（不是人）')
      eq(onePost(root, SYS_VACANT).revision, 6, 'H3u revision 恰好 +1')
    }

    // H4 人不能开体系主岗（自举也不许：自举只此一次，不能靠"本机维护"点出来）
    {
      const fresh = mk()
      const freshDir = dirOf(fresh)
      const { result, unchanged } = zeroWrite(fresh, () =>
        openPost(freshDir, { project: 'p', name: 'system', note: '空账本', actorSessionId: R.LOCAL_ACTOR_ID, operationId: OPS('h4-open') }),
      )
      eq(result.ok, false, 'H4 本机维护不能开体系主岗')
      eq(result.code, R.CODES.AUTHORITY_DENIED, 'H4b 拒绝码 AUTHORITY_DENIED')
      eq(result.detail.reason, 'human-cannot-post-system', 'H4c 理由 human-cannot-post-system')
      eq(unchanged, true, 'H4d 拒绝零写盘（连目录都不建）')
    }
  }

  // ══════════════════════════════════════════ F. 空账本 / 缺 stateDir
  {
    const root = mk()
    const dir = dirOf(root)
    // 空体系里没有 system 岗 ⇒ 谁都开不了岗（bootstrap 由迁移负责，不由原语负责）
    const { result, unchanged } = zeroWrite(root, () => openPost(dir, { project: 'p', name: 'x', actorSessionId: 'session-any', operationId: OPS('f1') }))
    eq(result.ok, false, 'F1 空账本里无岗 ⇒ 开岗被拒（没有 genesis 后门）')
    eq(result.code, R.CODES.AUTHORITY_DENIED, 'F2 拒绝码 AUTHORITY_DENIED')
    eq(unchanged, true, 'F3 拒绝零写盘（连目录都不建）')
    const noDir = openPost('', { project: 'p', name: 'x', actorSessionId: SYS, operationId: OPS('f2') })
    eq(noDir.ok, false, 'F4 没有 stateDir ⇒ 拒绝（不猜路径）')
    eq(noDir.zeroWrite, true, 'F5 拒绝零写盘')
  }

  // ══════════════════════════════════════════ G. 属性测试：200 例随机序列
  {
    const root = mk()
    const dir = seed(root)
    const workers = ['session-w1', 'session-w2', 'session-w3']
    const actors = [MAIN, MAIN, SYS, 'session-w1', 'session-w2', 'session-w3']
    let seedValue = 20261102
    const rnd = () => {
      seedValue = (seedValue * 1103515245 + 12345) & 0x7fffffff
      return seedValue / 0x7fffffff
    }
    const pick = (list) => list[Math.floor(rnd() * list.length)]
    const names = ['a1', 'a2', 'a3', 'a4']

    let violations = 0
    const failCase = (i, message) => {
      violations += 1
      if (violations <= 5) console.log(`  [属性] 第 ${i} 步违反：${message}`)
    }

    for (let i = 0; i < 200; i += 1) {
      const bookBefore = readBook(root)
      const revBefore = new Map(Object.entries(bookBefore.posts).map(([id, post]) => [id, post.revision]))
      const histBefore = new Map(Object.entries(bookBefore.posts).map(([id, post]) => [id, post.history.length]))
      const idsBefore = Object.keys(bookBefore.posts).sort().join(',')
      const idsBeforeSet = new Set(Object.keys(bookBefore.posts))
      const fileBefore = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')
      const op = Math.floor(rnd() * 5)
      const actor = pick(actors)
      const opId = `op-prop-${i}`
      const active = R.activePosts(bookBefore)
      const aPost = active.length ? pick(active) : null

      let result
      if (op === 0) {
        result = openPost(dir, { project: pick(['p', 'q']), name: pick(names), actorSessionId: actor, confirmReuseName: true, operationId: opId })
      } else if (op === 1) {
        result = aPost ? claimPost(dir, { postId: aPost.postId, actorSessionId: actor, operationId: opId }) : { ok: false }
      } else if (op === 2) {
        result = aPost ? handoffPost(dir, { postId: aPost.postId, toSessionId: pick(workers), actorSessionId: actor, operationId: opId }) : { ok: false }
      } else if (op === 3) {
        result = releasePost(dir, { postId: aPost ? aPost.postId : undefined, actorSessionId: actor, operationId: opId })
      } else {
        result = aPost ? terminatePost(dir, { postId: aPost.postId, actorSessionId: actor, operationId: opId }) : { ok: false }
      }

      const bookAfter = readBook(root)

      // 不变量 1：失败 ⇒ 文件一个字节不变
      if (!result || result.ok !== true) {
        if (fs.readFileSync(path.join(dir, 'posts.json'), 'utf8') !== fileBefore) failCase(i, '被拒绝的操作改了账本')
      }
      // 不变量 2：postId 只增不减（墓碑不删）
      const idsAfter = new Set(Object.keys(bookAfter.posts))
      for (const id of idsBeforeSet) if (!idsAfter.has(id)) failCase(i, `岗位 ${id} 从账本消失`)
      // 不变量 3：一个会话最多占一个活跃岗
      const holders = new Map()
      for (const post of Object.values(bookAfter.posts)) {
        const owner = post.ownerSessionId || null
        if (!owner || post.terminatedAt) continue
        if (holders.has(owner)) failCase(i, `会话 ${owner} 同时占着两个岗`)
        holders.set(owner, post.postId)
      }
      // 不变量 4：活跃集合里 **项目内** name 唯一（大小写不敏感；跨项目允许同名 —— 裁决 J2）
      const nameSeen = new Map()
      for (const post of R.activePosts(bookAfter)) {
        const key = `${String(post.project).toLowerCase()}::${String(post.name).toLowerCase()}`
        if (nameSeen.has(key)) failCase(i, `项目 ${post.project} 内活跃岗位名重复：${post.name}`)
        nameSeen.set(key, post.postId)
      }
      // 不变量 5：revision 只增；history 只增
      for (const [id, post] of Object.entries(bookAfter.posts)) {
        if (!revBefore.has(id)) continue
        if (post.revision < revBefore.get(id)) failCase(i, `岗位 ${id} revision 回退`)
        if ((post.history || []).length < (histBefore.get(id) ?? 0)) failCase(i, `岗位 ${id} history 变短`)
      }
      // 不变量 6：成功 ⇒ 恰好一个岗位 revision +1、history +1
      if (result && result.ok === true && result.postId && revBefore.has(result.postId)) {
        const post = bookAfter.posts[result.postId]
        if (post.revision !== revBefore.get(result.postId) + 1) failCase(i, `成功操作后 revision 不是恰好 +1`)
        if ((post.history || []).length !== (histBefore.get(result.postId) ?? 0) + 1) failCase(i, '成功操作后 history 不是恰好 +1')
      }
      // 不变量 7：id 集合只可能新增
      const added = Object.keys(bookAfter.posts).filter((id) => !idsBeforeSet.has(id))
      if (added.length > 1) failCase(i, '一次操作新增了多个岗位')
      ok(violations === 0, `G${i + 1} 第 ${i + 1} 步属性检查（7 条不变量）`)
      if (violations > 0) break
    }
    eq(violations, 0, 'G-final 200 例属性测试：7 条不变量全过')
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

const total = pass + fail
if (fail === 0) {
  console.log(`[posts-primitives] 用例 ${total} 条全部通过`)
  process.exit(0)
} else {
  console.log(`[posts-primitives] 用例 ${total} 条，PASS ${pass} / FAIL ${fail}`)
  process.exit(1)
}
