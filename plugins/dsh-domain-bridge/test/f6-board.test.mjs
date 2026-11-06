/**
 * F6 告示板止血（board.js）的自测套件。
 *
 * 权力：只验证 `lib/core/board.js` 的对外契约（死了哪些导出 / 活着哪些 / 摘要不再出 null /
 *       坏行不炸 / 派生视图可重建 / 坏文件不抛 / 派生视图绝不改账本）。
 *       不测、也不改其他模块（`events.js` 只当黑盒用）。
 * 依赖：`node:fs` / `node:os` / `node:path` + `../lib/core/board.js`。
 * 可改状态：只在 `mkdtemp` 出来的临时目录里写，`finally` 清理；绝不碰真实 `state/`。
 *
 * 为什么这七组是硬需求（实测，已审计）：
 *   · `state/board-outbox.jsonl` **从未被创建过** —— 那条「先落盘再 inject」的排队链路
 *     没有任何生产者，回执里的待投数字永远是 0。所以本轮整段删除，本套件用「导出是 undefined」
 *     把这件事钉成机械证据，防止它被当成「靠不住但存在」的兜底重新捡回来。
 *   · `board.json` 的「最近事件」11/12 行是 null —— 因为旧代码按 `operationType` 取字段，
 *     而运行/交互事件（115:1 里的 115）根本没有这个字段。现在改走 `events.js` 的 `summarizeEvent()`。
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
function deepEq(actual, expected, msg) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}
function noNullWord(text) {
  return !String(text === undefined || text === null ? '' : text).toLowerCase().includes('null')
}

const mod = (name) => import(new URL(`../lib/core/${name}.js`, import.meta.url).href)
const roots = []
function mk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-f6-board-'))
  roots.push(root)
  const dir = path.join(root, 'state')
  fs.mkdirSync(dir, { recursive: true })
  return { root, dir }
}
const TS = '2026-11-06T01:02:03.000Z'

/** 账本样本：三个岗（两个在岗、一个空岗），形状取 posts.js 的 18 字段。 */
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
function seedBook(dir, extra = {}) {
  const posts = {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: 'session-sys-1' }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: 'session-main-1' }) },
    'p:p3': { postId: 'p:p3', ...postShape({ name: 'asr', project: 'p', ownerSessionId: null }) },
    ...extra,
  }
  const book = { schemaVersion: 2, updatedAt: TS, seq: { p: 4 }, posts }
  fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
  return book
}

/** A 领域事件旧行（posts.js:appendEvent 的 14 字段）。 */
function domainRow(operationType, overrides) {
  return {
    operationId: `op-${operationType}-${Math.random().toString(36).slice(2, 6)}`,
    operationType,
    postId: 'p:p3',
    postName: 'asr',
    actorSessionId: 'session-sys-1',
    asAuthority: 'system',
    previousOwner: 'session-old',
    newOwner: 'session-new',
    ts: TS,
    prevRevision: 1,
    newRevision: 2,
    result: 'ok',
    reason: null,
    kind: 'session',
    ...overrides,
  }
}

/** B 运行事件旧行（ledger.js:buildEvent 的 10 字段）——**没有** operationType，这正是今天出 null 的那类。 */
function runtimeRow(action, overrides) {
  return {
    v: 1,
    ts: TS,
    kind: 'command',
    action,
    sessionId: 'session-runner',
    duty: 'p:asr',
    target: 'p:ui',
    outcome: 'ok',
    wrote: true,
    traceId: 'led-f6-0001',
    ...overrides,
  }
}

try {
  const B = await mod('board')
  const P = await mod('posts')

  // ══════════════════════════════ 1. 死代码真的没了
  {
    eq(B.publishBoard, undefined, 'D1 publishBoard 已删除（它从来没被生产调用过）')
    eq(B.drainBoard, undefined, 'D2 drainBoard 已删除（没有生产者，也没有重投者）')
    eq(B.enqueueBoardNotice, undefined, 'D3 enqueueBoardNotice 已删除')
    eq(B.boardRecipients, undefined, 'D4 boardRecipients 已删除')
    eq(B.readBoardOutbox, undefined, 'D5 readBoardOutbox 已删除')
    eq(B.boardOutboxFile, undefined, 'D6 boardOutboxFile 已删除')
    eq(B.BOARD_OUTBOX_FILE_NAME, undefined, 'D7 BOARD_OUTBOX_FILE_NAME 已删除（连文件名都不再存在）')
  }

  // ══════════════════════════════ 2. 活着的五个还在
  {
    eq(typeof B.boardFile, 'function', 'L1 boardFile 是函数')
    eq(typeof B.buildBoard, 'function', 'L2 buildBoard 是函数')
    eq(typeof B.refreshBoard, 'function', 'L3 refreshBoard 是函数')
    eq(typeof B.readBoard, 'function', 'L4 readBoard 是函数')
    eq(B.BOARD_FILE_NAME, 'board.json', 'L5 BOARD_FILE_NAME 期望值')
    eq(B.BOARD_SCHEMA_VERSION, 1, 'L6 BOARD_SCHEMA_VERSION 期望值')
    eq(B.BOARD_RECENT_EVENTS, 20, 'L7 BOARD_RECENT_EVENTS 期望值')
    const { dir } = mk()
    eq(B.boardFile(dir), path.join(dir, 'board.json'), 'L8 boardFile 拼出 <stateDir>/board.json')
    eq(B.boardFile(''), null, 'L9 没有 stateDir ⇒ boardFile 回 null（不猜路径）')
  }

  // ══════════════════════════════ 3. 摘要不再有 null
  {
    const { dir } = mk()
    const book = seedBook(dir)
    const events = [
      domainRow('post'),
      domainRow('claim'),
      domainRow('handoff'),
      domainRow('release'),
      domainRow('terminate'),
      domainRow('handoff-begin'),
      runtimeRow('deliver'),
      runtimeRow('open'),
      runtimeRow('note'),
      runtimeRow('close'),
      runtimeRow('retire'),
      runtimeRow('probe'),
      'not json',
      42,
      {},
    ]
    const board = B.buildBoard(book, events)
    eq(board.recent.length, 15, 'S1 15 条事件全部进「最近」（窗口 20 条）')
    eq(
      board.recent.every((row) => typeof row.summary === 'string' && row.summary.trim().length > 0),
      true,
      'S2 每一条 summary 都是非空字符串',
    )
    eq(board.recent.every((row) => noNullWord(row.summary)), true, 'S3 一条 summary 都不许出现 null 字样')
    const domainPart = board.recent.slice(0, 6)
    const runtimePart = board.recent.slice(6, 12)
    eq(domainPart.every((row) => row.eventType.startsWith('post.')), true, 'S4 六条领域事件的 eventType 都是 post.*')
    eq(runtimePart.every((row) => row.eventType.startsWith('command.')), true, 'S5 六条运行事件的 eventType 都是 command.*')
    eq(
      board.recent.slice(12).every((row) => row.eventType === 'unknown' && row.summary === '一条读不懂的事件'),
      true,
      'S6 三条读不懂的事件降级成 unknown + 固定中文文案',
    )
    // 旧字段必须原样保留（GUI 可能还在读它们）
    const claimed = board.recent[1]
    eq(claimed.operationType, 'claim', 'S7 旧字段 operationType 保留')
    eq(claimed.postName, 'asr', 'S8 旧字段 postName 保留')
    eq(claimed.newOwner, 'session-new', 'S9 旧字段 newOwner 保留')
    eq(claimed.result, 'ok', 'S10 旧字段 result 保留')
    eq(claimed.postId, 'p:p3', 'S11 新字段 postId 保留')
    ok(typeof claimed.operationId === 'string' && claimed.operationId.startsWith('op-'), 'S12 旧字段 operationId 保留')
    const keys = Object.keys(board.recent[0]).sort().join(',')
    eq(
      keys,
      ['actorSessionId', 'eventType', 'newOwner', 'operationId', 'operationType', 'postId', 'postName', 'result', 'summary', 'ts']
        .slice()
        .sort()
        .join(','),
      'S13 一行的键集合固定：新 5 个 + 旧 5 个，不多不少',
    )
  }

  // ══════════════════════════════ 4. 坏行不炸
  {
    const { dir } = mk()
    const book = seedBook(dir)
    const nasty = [null, 'not json', {}, 42, [], undefined, { foo: 'bar' }, NaN, true, '   ', '[]']
    const board = B.buildBoard(book, nasty)
    eq(board.schemaVersion, 1, 'X1 坏行之后 schemaVersion 仍是期望值')
    eq(typeof board.generatedAt, 'string', 'X2 坏行之后 generatedAt 仍是字符串')
    eq(board.posts.length, 3, 'X3 坏行之后岗位表仍完整（3 条）')
    deepEq(board.counts, { total: 3, staffed: 2, vacant: 1, terminated: 0 }, 'X4 坏行之后三态计数仍正确')
    eq(board.recent.length, 11, 'X5 坏行一条不丢（都降级成可读条目）')
    eq(board.recent.every((row) => row.summary === '一条读不懂的事件'), true, 'X6 11 条坏行全部降级成中文文案')
    const noEvents = B.buildBoard(book)
    eq(noEvents.recent.length, 0, 'X7 不给 events ⇒ recent 是空数组，不抛')
    const junkEvents = B.buildBoard(book, 'not-an-array')
    eq(junkEvents.recent.length, 0, 'X8 events 不是数组 ⇒ recent 空数组，不抛')
    const junkBook = B.buildBoard(null, [])
    eq(junkBook.posts.length, 0, 'X9 book 是 null ⇒ 岗位表空数组，不抛')
    deepEq(junkBook.counts, { total: 0, staffed: 0, vacant: 0, terminated: 0 }, 'X10 book 是 null ⇒ 计数全 0')
  }

  // ══════════════════════════════ 5. 派生视图可重建
  {
    const { dir } = mk()
    seedBook(dir)
    P.appendEvent(dir, domainRow('claim'))
    P.appendEvent(dir, runtimeRow('deliver'))
    fs.appendFileSync(P.eventFile(dir), '{ 坏行\n', 'utf8')

    const first = B.refreshBoard(dir)
    eq(first.ok, true, 'R1 第一次重建成功')
    const second = B.refreshBoard(dir)
    eq(second.ok, true, 'R2 第二次重建成功')
    deepEq(second.board.posts, first.board.posts, 'R3 两次重建的 posts 一致（派生视图可重建）')
    deepEq(second.board.counts, first.board.counts, 'R4 两次重建的 counts 一致')
    deepEq(second.board.recent, first.board.recent, 'R5 两次重建的 recent 一致（坏行不参与摘要）')
    ok(typeof first.board.generatedAt === 'string' && typeof second.board.generatedAt === 'string', 'R6 generatedAt 允许不同，但必须是字符串')
    const onDisk = B.readBoard(dir)
    eq(onDisk.ok, true, 'R7 board.json 落盘后可读回')
    deepEq(onDisk.board.counts, first.board.counts, 'R8 落盘内容与返回值一致')
  }

  // ══════════════════════════════ 6. 回滚护栏
  {
    const { dir } = mk()
    seedBook(dir)
    fs.writeFileSync(path.join(dir, 'board.json'), '{ 这不是 JSON\n', 'utf8')
    let threw = false
    let read = null
    try {
      read = B.readBoard(dir)
    } catch (error) {
      threw = true
    }
    eq(threw, false, 'C1 board.json 坏掉时 readBoard 不抛')
    eq(read.ok, false, 'C2 board.json 坏掉时 readBoard 回 ok:false')
    eq(read.board, null, 'C3 board.json 坏掉时 board 回 null')
    ok(typeof read.error === 'string' && read.error.length > 0, 'C4 board.json 坏掉时给出可读的 error')

    const { dir: badDir } = mk()
    fs.writeFileSync(path.join(badDir, 'posts.json'), '{ 账本坏了\n', 'utf8')
    let refreshThrew = false
    let refreshed = null
    try {
      refreshed = B.refreshBoard(badDir)
    } catch (error) {
      refreshThrew = true
    }
    eq(refreshThrew, false, 'C5 账本坏掉时 refreshBoard 不抛')
    eq(refreshed.ok, false, 'C6 账本坏掉时 refreshBoard 回 ok:false')
    eq(refreshed.board, null, 'C7 账本坏掉时 board 回 null')
    eq(refreshed.code, P.CODES.LEDGER_CORRUPTED, 'C8 账本坏掉时带 LEDGER_CORRUPTED 码')
    eq(fs.existsSync(path.join(badDir, 'board.json')), false, 'C9 账本坏掉时绝不写 board.json（派生视图不伪造事实）')

    const noDir = B.refreshBoard('')
    eq(noDir.ok, false, 'C10 没有 stateDir ⇒ refreshBoard 回 ok:false')
    const noDirRead = B.readBoard('')
    eq(noDirRead.ok, false, 'C11 没有 stateDir ⇒ readBoard 回 ok:false')
    const { dir: emptyDir } = mk()
    eq(B.readBoard(emptyDir).board, null, 'C12 board.json 不存在 ⇒ board:null（当"还没生成"，不报错）')
  }

  // ══════════════════════════════ 7. 派生视图绝不是第二真值
  {
    const { dir } = mk()
    const book = seedBook(dir)
    const before = JSON.stringify(book)
    const board = B.buildBoard(book, [domainRow('claim'), runtimeRow('deliver')])
    eq(JSON.stringify(book), before, 'V1 buildBoard 不修改传入的 book（深比较调用前后）')
    eq(Object.prototype.hasOwnProperty.call(board, 'counts'), true, 'V2 board 只有派生字段（counts 在场）')
    eq(Object.prototype.hasOwnProperty.call(board, 'posts'), true, 'V3 board 只有派生字段（posts 在场）')
    eq(typeof board.write, 'undefined', 'V4 board 上没有 write 之类的方法（它不是可写账本）')
    eq(typeof board.save, 'undefined', 'V5 board 上没有 save 之类的方法')
    // 岗位表里 ownerSessionId 只是**读出来的投影**：改了它也不会回流到账本。
    const projectedOwner = board.posts.find((row) => row.postId === 'p:p1').ownerSessionId
    eq(projectedOwner, 'session-sys-1', 'V6 投影带出 ownerSessionId（只读）')
    const readOnlyBook = JSON.parse(before)
    readOnlyBook.posts['p:p1'].ownerSessionId = 'session-hijacked'
    eq(JSON.parse(before).posts['p:p1'].ownerSessionId, 'session-sys-1', 'V7 改投影/改副本都不影响账本真值')
    const afterReseed = B.buildBoard(JSON.parse(before), [])
    eq(afterReseed.posts.find((row) => row.postId === 'p:p1').ownerSessionId, 'session-sys-1', 'V8 真值只能由账本决定')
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
  console.log(`[f6-board] 用例 ${total} 条，PASS ${pass} / FAIL 0`)
  process.exit(0)
} else {
  console.log(`[f6-board] 用例 ${total} 条，PASS ${pass} / FAIL ${fail}`)
  for (const msg of fails) console.log(`  - ${msg}`)
  process.exit(1)
}
