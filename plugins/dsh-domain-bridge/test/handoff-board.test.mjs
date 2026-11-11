/**
 * T7–T11 专项测试：交接编排六步 / 交接撤回 / 通讯放行 / 事件流接线 / 告示板。
 *
 * 验收口径（SPEC §5 T7–T11）：
 *   T7  六步（备会话→投卡→回执→旧确认→原子换人→广播）跑通，每步有事件，任一步失败不换人；
 *   T8  撤回只有 system 能发起、用 revision 判窗、原因必填、审计留痕；
 *   T9  退役/无岗会话仍可收发消息、可看告示板（闸只拦治理动作）；
 *   T10 一次交接在事件流里 6 条事件同 operationId；kind 预留 kb/meeting/ticket；
 *   T11 告示板先落盘再 inject、启动补投、投递失败留 pending。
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

// wave8 收口波之后，模块分散在 core 与 adapters/dsh。探测式加载，不写死位置。
const mod = async (name) => {
  const core = new URL(`../lib/core/${name}.js`, import.meta.url)
  const has = fs.existsSync(core)
  return import(has ? core.href : new URL(`../lib/adapters/dsh/${name}.js`, import.meta.url).href)
}
const roots = []
function mk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-t7.t11-'))
  roots.push(root)
  process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(root, 'home')
  fs.mkdirSync(path.join(root, 'home'), { recursive: true })
  return root
}
const dirOf = (root) => path.join(root, 'state')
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
    'p:p3': { postId: 'p:p3', ...postShape({ name: 'asr', project: 'p', ownerSessionId: 'session-w1' }) },
    ...extra,
  }
  fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 4 }, posts }, null, 2))
  return dir
}
function readBook(root) {
  return JSON.parse(fs.readFileSync(path.join(dirOf(root), 'posts.json'), 'utf8'))
}

try {
  const R = await mod('posts')
  const P = await mod('primitives')
  const F = await mod('handoff-flow')
  const Retire = await mod('retire')
  const B = await mod('board')
  const T = await mod('tools-v2')
  const OPS = (tag) => `op-${tag}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`

  // ══════════════════════════════ A. T7 六步跑通
  {
    const root = mk()
    const dir = seed(root)
    const seen = []
    const deps = {
      stateDir: dir,
      deliverCard: async (c) => {
        seen.push(['card', c.toSessionId])
        return { ok: true, cardPath: 'state/handoff/p-asr.md' }
      },
      awaitAck: async () => {
        seen.push(['ack'])
        return { ok: true, ack: true }
      },
      confirmOld: async () => {
        seen.push(['confirm'])
        return { ok: true, confirmed: true }
      },
      broadcast: async (c) => {
        seen.push(['broadcast', c.newOwner])
        return { ok: true, delivered: ['session-w2'] }
      },
    }
    const flow = await F.runHandoffFlow(deps, { postId: 'p:p3', toSessionId: 'session-w2', actorSessionId: 'session-w1', operationId: 'flow-t7-ok', reason: '交给 w2' })
    eq(flow.ok, true, 'A1 六步交接成功')
    eq(flow.operationId, 'flow-t7-ok', 'A2 回执带 flowId')
    eq(flow.steps.length, 6, 'A3 恰好六步')
    eq(flow.steps.map((s) => s.step).join(','), 'prepare,card,ack,confirm,swap,broadcast', 'A4 步骤顺序正确')
    eq(flow.steps.every((s) => s.ok), true, 'A5 六步全成功')
    eq(flow.detail.previousOwner, 'session-w1', 'A6 回执记前任')
    eq(flow.detail.newOwner, 'session-w2', 'A7 回执记新负责人')
    eq(readBook(root).posts['p:p3'].ownerSessionId, 'session-w2', 'A8 账本真的换人')
    eq(readBook(root).posts['p:p3'].pendingHandoff, null, 'A9 窗口已清')
    eq(seen.map((x) => x[0]).join(','), 'card,ack,confirm,broadcast', 'A10 副作用的顺序：卡→回执→确认→广播')

    // T10：六条事件同 operationId
    const events = R.readEvents(dir, { operationId: 'flow-t7-ok' }).entries
    eq(events.length, 6, 'A11 事件流里恰好六条同 operationId 的事件')
    const types = events.map((e) => e.operationType)
    eq(types.filter((t) => t.startsWith('handoff:')).length, 5, 'A12 五条步骤事件（swap 由原语事件承担）')
    eq(types.includes('handoff'), true, 'A13 换人那条事件的 operationType 是 handoff')
    eq(new Set(events.map((e) => e.operationId)).size, 1, 'A14 六条事件是同一个 operationId')
    eq(events.every((e) => e.result === 'ok'), true, 'A15 六条事件都是 ok')
  }

  // ══════════════════════════════ B. T7 任一步失败都不换人
  {
    const root = mk()
    const dir = seed(root)
    const before = JSON.stringify(readBook(root).posts['p:p3'])
    const flow = await F.runHandoffFlow(
      { stateDir: dir, deliverCard: async () => ({ ok: true }), awaitAck: async () => ({ ok: false, message: '没有回执' }) },
      { postId: 'p:p3', toSessionId: 'session-w2', actorSessionId: 'session-w1', operationId: 'flow-t7-noack' },
    )
    eq(flow.ok, false, 'B1 没有回执 ⇒ 交接失败')
    eq(flow.code, 'HANDOFF_PENDING', 'B2 错误码 HANDOFF_PENDING（还挂着）')
    eq(flow.steps.length, 3, 'B3 停在第 3 步（准备/卡/回执）')
    eq(flow.steps[2].ok, false, 'B4 回执那步标失败')
    eq(JSON.stringify(readBook(root).posts['p:p3']), before, 'B5 一个字节都没换人（窗口也没开）')
    eq(R.readEvents(dir, { operationId: 'flow-t7-noack' }).entries.length, 3, 'B6 失败流程也有三条事件（含 failed）')
  }
  {
    const root = mk()
    const dir = seed(root)
    const flow = await F.runHandoffFlow({ stateDir: dir }, { postId: 'p:p3', actorSessionId: 'session-w1', operationId: 'flow-t7-noprep' })
    eq(flow.ok, false, 'B7 没给目标、也没注入 prepare ⇒ 失败')
    eq(flow.code, 'AUTHORITY_DENIED', 'B8 错误码 AUTHORITY_DENIED（无法备会话）')
    eq(readBook(root).posts['p:p3'].ownerSessionId, 'session-w1', 'B9 岗位没动')
  }

  // ══════════════════════════════ C. T8 交接撤回
  {
    const root = mk()
    const dir = seed(root)
    const opened = P.beginHandoff(dir, { postId: 'p:p3', toSessionId: 'session-w2', actorSessionId: SYS, flowId: 'flow-w1', operationId: OPS('w-open') })
    eq(opened.ok, true, 'C1 体系主开窗口成功')
    eq(readBook(root).posts['p:p3'].pendingHandoff.flowId, 'flow-w1', 'C2 窗口记着 flowId')
    eq(readBook(root).posts['p:p3'].pendingHandoff.revision !== null, true, 'C3 窗口绑定 revision')

    const byOwner = P.withdrawHandoff(dir, { postId: 'p:p3', actorSessionId: 'session-w1', reason: '不许撤', operationId: OPS('w-owner') })
    eq(byOwner.ok, false, 'C4 非 system 不能撤回')
    eq(byOwner.code, 'AUTHORITY_DENIED', 'C5 拒绝码 AUTHORITY_DENIED')
    eq(byOwner.detail.reason, 'system-only', 'C6 理由 system-only')
    eq(readBook(root).posts['p:p3'].pendingHandoff !== null, true, 'C7 被拒后窗口还在')

    const noReason = P.withdrawHandoff(dir, { postId: 'p:p3', actorSessionId: SYS, operationId: OPS('w-noreason') })
    eq(noReason.ok, false, 'C8 原因必填')
    eq(noReason.detail.reason, 'reason-required', 'C9 理由 reason-required')

    const done = P.withdrawHandoff(dir, { postId: 'p:p3', actorSessionId: SYS, reason: '接任者不回执，撤回', operationId: OPS('w-ok') })
    eq(done.ok, true, 'C10 体系主撤回成功')
    eq(readBook(root).posts['p:p3'].pendingHandoff, null, 'C11 窗口已清')
    eq(readBook(root).posts['p:p3'].history.some((h) => h.reason === 'handoff-withdrawn'), true, 'C12 历任链留痕 handoff-withdrawn')

    const again = P.withdrawHandoff(dir, { postId: 'p:p3', actorSessionId: SYS, reason: '再撤一次', operationId: OPS('w-again') })
    eq(again.ok, false, 'C13 没有窗口了不能再撤')
    eq(again.code, 'HANDOFF_PENDING', 'C14 拒绝码 HANDOFF_PENDING')
  }
  {
    // revision 判窗：窗口打开之后有人写过账本 ⇒ 旧窗失效
    const root = mk()
    const dir = seed(root)
    P.beginHandoff(dir, { postId: 'p:p3', toSessionId: 'session-w2', actorSessionId: SYS, flowId: 'flow-w2', operationId: OPS('w2-open') })
    const book = readBook(root)
    book.posts['p:p3'].revision += 1 // 模拟另一次写入
    fs.writeFileSync(path.join(dirOf(root), 'posts.json'), JSON.stringify(book, null, 2))
    const r = P.withdrawHandoff(dir, { postId: 'p:p3', actorSessionId: SYS, reason: '窗外撤回', operationId: OPS('w2-late') })
    eq(r.ok, false, 'C15 窗口被别人写过之后失效')
    eq(r.code, 'HANDOFF_EXPIRED', 'C16 拒绝码 HANDOFF_EXPIRED')
    eq(r.detail.reason, 'window-superseded', 'C17 理由 window-superseded')
  }

  // ══════════════════════════════ D. T9 通讯放行
  {
    const root = mk()
    const dir = seed(root)
    const { retireSessionAtomic } = await mod('session-records')
    const retired = retireSessionAtomic(dir, 'session-w1', { by: 'session-sys-1', note: '演练退役' })
    eq(retired.ok, true, 'D1 造一个退役会话（状态记录）')
    const gate = (name) => Retire.toolRetireGate({ name, sessionId: 'session-w1', stateDir: dir })
    // 1.0：通讯面只剩 `send` 与 `board`（who / withdraw_domain_message / list_domain_queue 随工具面收敛下线）。
    for (const name of ['send', 'board']) {
      eq(gate(name).allow, true, `D2 退役者仍可用通讯面工具 ${name}`)
    }
    /* 2026-11-11（用户拍板「退役可逆」）：`claim` 从"被拒"改成"放行"——
       它是退役者**回到体系的唯一通道**，认领成功后由工具层写 `retiredClearedAt` 自动解除退役。
       其余治理工具仍然被拒：用户要的是"能回来干活"，不是"能绕开退役这把闸"。 */
    eq(gate('claim').allow, true, 'D3 退役者可以 claim（回归通道：认领空岗后自动解除退役）')
    eq(Retire.REENTRY_TOOL_NAMES.includes('claim'), true, 'D3b 回归通道白名单导出（可被测试/文档引用）')
    for (const name of ['handoff', 'release', 'terminate', 'post']) {
      eq(gate(name).allow, false, `D3c 退役者不能用治理工具 ${name}`)
    }
    // 2.0（T16 收尾）：只读白名单里的工具名必须**真在 1.0 工具面上**。
    // 这条原来是 `list_domain_sessions`——它随工具面收敛到 11 个已经下线，拿它做探针等于
    // 断言"一个永远调不到的工具被放行"（假绿）。改用真在面上的 `list_models`。
    eq(gate('list_models').allow, true, 'D4 只读查询仍放行')
    eq(
      Retire.READONLY_TOOL_NAMES.includes('list_domain_sessions'),
      false,
      'D4b 已下线工具名不再留在只读白名单里（不许假绿）',
    )
    eq(Retire.MESSAGING_TOOL_NAMES.includes('send'), true, 'D5 通讯白名单导出（可被测试/文档引用）')
  }

  // ══════════════════════════════ E. T10 事件流：预留 kind + 坏行容忍
  {
    const root = mk()
    const dir = stateDirFake(root)
    fs.mkdirSync(dir, { recursive: true })
    for (const kind of ['session', 'command', 'gui', 'work', 'kb', 'meeting', 'ticket']) {
      R.appendEvent(dir, { operationId: `ev-${kind}`, operationType: 'probe', kind })
    }
    const all = R.readEvents(dir).entries
    eq(all.length, 7, 'E1 七种 kind 都能落盘')
    eq(all.map((e) => e.kind).join(','), 'session,command,gui,work,kb,meeting,ticket', 'E2 预留 kind 不被改写成 work')
    eq(R.RESERVED_EVENT_KINDS.join(','), 'kb,meeting,ticket', 'E3 预留清单可导出')
    fs.appendFileSync(R.eventFile(dir), '{ 坏行\n')
    eq(R.readEvents(dir).entries.length, 7, 'E4 坏行跳过，好行照读')
    eq(R.readEvents(dir, { operationId: 'ev-kb' }).entries.length, 1, 'E5 能按 operationId 精确取')
  }

  // ══════════════════════════════ F. T11 告示板
  {
    const root = mk()
    const dir = seed(root)
    const refreshed = B.refreshBoard(dir)
    eq(refreshed.ok, true, 'F1 告示板生成成功')
    ok(fs.existsSync(B.boardFile(dir)), 'F2 board.json 已落盘')
    const board = B.readBoard(dir).board
    eq(board.counts.total, 3, 'F3 岗位数正确')
    eq(board.counts.staffed, 3, 'F4 三态计数正确')
    eq(board.posts.length, 3, 'F5 岗位表长度正确')

    // ── F6–F11（2026-11-06 重写，F6 缺陷止血）──────────────────────────────
    // 这几条原本验证的是"告示板通知队列"：publishBoard 落 outbox → drainBoard 投递 →
    // 失败留 pending → 下次补投。**那条链路从来没有生产者**：`state/board-outbox.jsonl`
    // 一次都没被创建过，`publishBoard`/`drainBoard`/`enqueueBoardNotice` 生产零调用。
    // 也就是说这些断言验的是一条**只在测试里存在**的能力——它们绿着，而线上通知照样丢。
    //
    // 现在改成**反向断言**：这些名字必须不存在。这样"谎话被删掉了"这件事本身有回归护栏，
    // 谁要是哪天把队列加回来（真加，不是假装），这几条会红，逼他同时改这里并说明重投者是谁。
    eq(typeof B.publishBoard, 'undefined', 'F6 publishBoard 已移除（生产零调用，队列链路从未接线）')
    eq(typeof B.drainBoard, 'undefined', 'F7 drainBoard 已移除（没有重投者，补投是空话）')
    eq(typeof B.enqueueBoardNotice, 'undefined', 'F8 enqueueBoardNotice 已移除（生产者从未存在）')
    eq(typeof B.boardRecipients, 'undefined', 'F9 boardRecipients 已移除（跟着队列一起走）')
    eq(typeof B.readBoardOutbox, 'undefined', 'F10 readBoardOutbox 已移除（outbox 文件从未被创建）')
    eq(typeof B.boardOutboxFile, 'undefined', 'F11 boardOutboxFile 已移除')

    // 反面对照：**活着的五个必须还在**（别把止血做成把告示板一起删了）
    eq(typeof B.boardFile, 'function', 'F11b boardFile 还在')
    eq(typeof B.buildBoard, 'function', 'F11c buildBoard 还在')
    eq(typeof B.refreshBoard, 'function', 'F11d refreshBoard 还在')
    eq(typeof B.readBoard, 'function', 'F11e readBoard 还在')

    // 无岗会话也能看告示板（T9）
    const tools = T.buildPostOwnerTools({}, { stateDir: dir })
    const seen = await tools.board.execute({}, { agent: { id: 'session-nobody' } })
    eq(seen.ok, true, 'F12 无岗会话也能看告示板')
    eq(seen.detail.board.counts.total, 3, 'F13 告示板内容正确')

    // T16a-1「收敛到 11 工具」：`board` 必须能**单独**回答"谁在岗"（who）——
    // 以前要看谁在岗得再调 `list_domain_owners` / `list_domain_sessions`；
    // 那两个工具下线后，告示板这一份就把 ownerSessionId + 三态 + 在岗起算时间一次给全。
    const byId = new Map(board.posts.map((row) => [row.postId, row]))
    eq(byId.get('p:p1').ownerSessionId, SYS, 'F14 告示板带出 p1 的负责人（who 查询）')
    eq(byId.get('p:p3').ownerSessionId, 'session-w1', 'F15 告示板带出 p3 的负责人')
    eq(
      board.posts.every(
        (row) =>
          row.state === 'staffed' &&
          Boolean(row.ownerSessionId) &&
          Object.prototype.hasOwnProperty.call(row, 'since'),
      ),
      true,
      'F16 每条岗位都带 ownerSessionId / state / since（谁 + 三态一次拿全，不用再翻账本）',
    )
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

function stateDirFake(root) {
  return path.join(root, 'state')
}

const total = pass + fail
if (fail === 0) {
  console.log(`[handoff-board] 用例 ${total} 条全部通过`)
  process.exit(0)
} else {
  console.log(`[handoff-board] 用例 ${total} 条，PASS ${pass} / FAIL ${fail}`)
  process.exit(1)
}
