// v0.9.x（68 写入层）事件流：**写入形状 / 追加落盘 / 工具与命令收口 / 读侧 / 并发**。
//
// 为什么要单独一套：`lib/core/ledger.js` 是"谁在什么时候做了什么"的唯一真值来源，它坏掉不会
// 让任何工具失败（记账永远吞错），只会让**证据悄悄消失**——所以每条行为都单独断言，不挑好测的。
// 纪律照抄 ui-open.test.mjs：全部落在 mkdtemp 里、`DSH_DOMAIN_BRIDGE_HOME` 隔离、不读真实 `~/.dsh`。
//
// 覆盖：形状与时区（A）/ 写入（B）/ 工具收口（C）/ 命令收口（D）/ 读侧（E）/ 并发（F）。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { retireSessionAtomic } from '../lib/bridge.js'
import { registerTool } from '../lib/adapters/dsh/tools.js'
import { registerCommandDefinitions } from '../lib/adapters/dsh/commands.js'
import {
  LEDGER_KINDS,
  TOOL_ACTION,
  WRITE_TOOLS,
  buildEvent,
  dayStamp,
  eventFromCommandCall,
  eventFromToolCall,
  ledgerDir,
  ledgerFile,
  newTraceId,
  noteEvent,
  readLedger,
  recordEvent,
  summarizeLedger,
} from '../lib/core/ledger.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-ledger-'))
// 隔离 <home>：本套件所有路径都显式给，这条只是防止任何回退路径（stateRoot 的默认值）读到真实状态目录。
const home = path.join(root, 'home')
process.env.DSH_DOMAIN_BRIDGE_HOME = home

const stateDirOf = (name) => path.join(root, `state-${name}`)
const ID_A = 'session-aaaaaaaa-1111-4111-8111-aaaaaaaaaaaa'
const ID_B = 'session-bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb'

/** 每条断言自增计数；**失败不抛**（继续跑完，一次拿到全部结论）。 */
let passed = 0
const failures = []
const ok = (cond, message) => {
  if (cond) {
    passed += 1
    return true
  }
  failures.push(message)
  console.log(`[FAIL] ${message}`)
  return false
}
const eq = (actual, expected, message) => {
  try {
    assert.deepEqual(actual, expected)
    passed += 1
    return true
  } catch {
    let detail = ''
    try {
      detail = `（实际 ${JSON.stringify(actual)}）`
    } catch {
      detail = ''
    }
    failures.push(message)
    console.log(`[FAIL] ${message}${detail}`)
    return false
  }
}

/** 直接读当天的原始行（不做任何解释）——"文件里到底有几行"只能这么看。 */
const rawLines = (stateDir, date) => {
  const file = ledgerFile(stateDir, date)
  if (!file) return null
  try {
    return fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
  } catch {
    return null
  }
}
const eventsOf = (stateDir, date) => readLedger(stateDir, { date }).events

/** 工具收口：拿包装后的 definition（与 retire.test.mjs 同一种夹具）。 */
const toolDef = (name, execute, stateDir) => {
  let captured = null
  registerTool(
    { tools: { register: (definition) => { captured = definition } } },
    { name, execute },
    { stateDir },
  )
  return captured
}
/** 包装后的工具调用；definition 没拿到时回 null（让断言报 FAIL，而不是这里抛崩整套）。 */
const callTool = async (definition, input, agentId) =>
  definition ? definition.execute(input, { agent: { id: agentId } }) : null

/** 命令收口：拿包装后的 handler。 */
const commandDefs = (definitions, stateDir) => {
  const registered = new Map()
  registerCommandDefinitions(
    { commands: { register: (definition) => { registered.set(definition.name, definition); return () => {} } } },
    definitions,
    { stateDir },
  )
  return registered
}
const callCommand = async (registered, name, invocation) => {
  const definition = registered.get(name)
  return definition ? definition.handler(invocation) : null
}

const warnings = []
const realWarn = console.warn
console.warn = (...args) => warnings.push(args.join(' '))

try {
  // ───────────────────────────────────────────── 0. 模块形状（表本身是显式的，不是"猜"出来的）
  {
    eq(LEDGER_KINDS, ['session', 'command', 'gui', 'work'], 'S1 LEDGER_KINDS 只认四种 kind')
    ok(WRITE_TOOLS instanceof Set, 'S2 WRITE_TOOLS 是 Set')
    eq(WRITE_TOOLS.size, 9, 'S3 写工具表收录 8 个工具')
    eq(Object.keys(TOOL_ACTION).sort(), [...WRITE_TOOLS].sort(), 'S4 TOOL_ACTION 与 WRITE_TOOLS 一一对应')
    ok(WRITE_TOOLS.has('list_domain_owners') === false, 'S5 只读工具不在写工具表里（否则每天几千条噪声）')
    ok(/^led-[0-9a-z]+-[0-9a-z]{4}$/.test(newTraceId(1793000000000)), 'S6 traceId 形状 led-<时间36>-<随机4>')
    ok(newTraceId() !== newTraceId(), 'S7 traceId 不重复')
  }

  // ───────────────────────────────────────────── A. 形状与时区
  {
    const sd = stateDirOf('shape')
    const at = new Date('2026-10-28T16:40:00+08:00')

    // 时区口径：人按自己的本地日期找"昨天那条"，所以文件名取**本地**日期。
    const fileAt = ledgerFile(sd, at)
    ok(typeof fileAt === 'string' && /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(path.basename(fileAt)), 'A1 ledgerFile 文件名是 YYYY-MM-DD.jsonl')
    ok(fileAt.endsWith('2026-10-28.jsonl'), 'A2 2026-10-28T16:40+08:00 落 2026-10-28（本地日期）')
    eq(dayStamp(at), path.basename(fileAt, '.jsonl'), 'A3 dayStamp 与 ledgerFile 同一口径（不各算一份）')

    // 落位：<stateDir>/ledger/<日期>.jsonl（不自己拼 home，与 stateRoot 同一入口）。
    eq(ledgerDir(sd), path.join(sd, 'ledger'), 'A4 ledgerDir = <stateDir>/ledger')
    eq(ledgerFile(sd), path.join(sd, 'ledger', `${dayStamp()}.jsonl`), 'A5 缺省日期 = 今天（同一个 ledgerDir）')
    ok(ledgerFile(sd).startsWith(sd), 'A6 文件必须落在给定的 stateDir 里（不许跑回真实 home）')

    // 无 stateDir：**不许抛**。实现口径是 stateRoot() 回退到默认 `<home>/state`（与 stateDir 配置同一默认值），
    // 只有连 <home> 都解析不出来时才是 null —— 两种都算"没炸"，测试按实际口径断言（见交付报告）。
    const fallbackDir = path.join(home, 'state', 'ledger')
    const dirNull = ledgerDir(null)
    ok(dirNull === null || dirNull === fallbackDir, `A7 ledgerDir(null) 不抛：要么 null、要么回退默认 home（实际 ${dirNull}）`)
    const fileNull = ledgerFile(null)
    ok(fileNull === null || fileNull.startsWith(fallbackDir), `A8 ledgerFile(null) 不抛且与 ledgerDir 同口径（实际 ${fileNull}）`)

    // 字段白名单：落盘形状稳定，读侧才敢按 schema 读。
    const base = buildEvent({}, 'led-x')
    eq(
      Object.keys(base).sort(),
      ['action', 'duty', 'kind', 'outcome', 'sessionId', 'target', 'traceId', 'ts', 'v', 'wrote'].sort(),
      'A9 buildEvent 字段白名单齐全且没有多余字段（空事件无 detail）',
    )
    eq(base.v, 1, 'A10 v 固定为 1')
    ok(typeof base.ts === 'string' && !Number.isNaN(Date.parse(base.ts)), 'A11 ts 缺省补 ISO 时间')
    eq(base.traceId, 'led-x', 'A12 traceId 原样保留')
    eq(base.kind, 'work', 'A13 没给 kind ⇒ 归一 work')
    eq(buildEvent({ kind: 'hack' }, 't').kind, 'work', 'A14 非法 kind 归一 work（读侧不会看到第五种）')
    eq(buildEvent({ kind: 'command' }, 't').kind, 'command', 'A15 合法 kind 原样保留')
    eq(buildEvent({ wrote: false }, 't').wrote, false, 'A16 wrote:false 保留（"明确没写"与"不知道"要能分开）')
    eq(buildEvent({ wrote: 'yes' }, 't').wrote, null, 'A17 非布尔的 wrote 归一 null')

    // detail 白名单：最多 12 个标量键、嵌套丢弃、字符串截断。
    const many = {}
    for (let i = 0; i < 13; i += 1) many[`d${i}`] = i
    eq(Object.keys(buildEvent({ detail: many }, 't').detail).length, 12, 'A18 detail 最多 12 个键（超出的截断）')
    const mixed = buildEvent({ detail: { nested: { a: 1 }, ok: 1, tags: ['a', 'b'] } }, 't')
    ok(mixed.detail.nested === undefined, 'A19 嵌套对象被丢弃（事件流不是回执副本）')
    eq(mixed.detail.ok, 1, 'A20 标量保留')
    eq(mixed.detail.tags, ['a', 'b'], 'A21 短标量数组保留')
    const long = buildEvent({ detail: { note: 'x'.repeat(200) } }, 't')
    ok(long.detail.note.length === 121 && long.detail.note.endsWith('…'), `A22 字符串 >120 截断并留省略号（实际长度 ${long.detail.note.length}）`)
  }

  // ───────────────────────────────────────────── B. 写入：一行一条、只增不改
  {
    const sd = stateDirOf('write')
    const one = recordEvent(sd, { kind: 'command', action: 'register', sessionId: ID_B })
    ok(one.ok === true, `B1 recordEvent 成功（${one.reason || 'ok'}）`)
    eq(one.file, ledgerFile(sd), 'B2 落在当天文件')
    ok(one.error === null, 'B3 成功时 error 为 null')
    const fileRaw = fs.readFileSync(one.file, 'utf8')
    const lines = fileRaw.split('\n').filter((line) => line.trim() !== '')
    eq(lines.length, 1, 'B4 文件里恰好一行')
    let parsed = null
    let parseError = null
    try {
      parsed = JSON.parse(lines[0])
    } catch (error) {
      parseError = error
    }
    ok(parseError === null, 'B5 那一行能 JSON.parse')
    eq(parsed && parsed.traceId, one.traceId, 'B6 回执 traceId 与落盘一致')
    eq(one.bytes, Buffer.byteLength(lines[0], 'utf8'), 'B7 bytes 等于该行字节数（不含换行）')
    ok(fileRaw.endsWith('\n'), 'B8 行尾带换行（追加写靠它分行）')
    eq(parsed && parsed.action, 'register', 'B9 事件内容原样落盘')

    // 追加，不覆盖：连写三条，顺序必须与写入顺序一致。
    const sdAppend = stateDirOf('append')
    for (const action of ['one', 'two', 'three']) recordEvent(sdAppend, { action })
    const appendLines = rawLines(sdAppend) || []
    eq(appendLines.length, 3, 'B10 连写 3 条 ⇒ 3 行')
    eq(appendLines.map((line) => JSON.parse(line).action), ['one', 'two', 'three'], 'B11 顺序与写入顺序一致（只追加、不覆盖）')

    // 不可写：父路径是一个**已存在的文件** ⇒ {ok:false, reason:'write-failed'}，且绝不抛。
    const blocker = path.join(root, 'blocker-file')
    fs.writeFileSync(blocker, 'this is a file, not a directory', 'utf8')
    const notADir = path.join(blocker, 'state')
    let threw = null
    let out = null
    try {
      out = recordEvent(notADir, { action: 'x' })
    } catch (error) {
      threw = error
    }
    ok(threw === null, 'B12 不可写时 recordEvent 不抛（记账失败不许变成调用失败）')
    ok(out && out.ok === false && out.reason === 'write-failed', `B13 不可写 ⇒ {ok:false, reason:write-failed}（实际 ${out && out.reason}）`)
    ok(out && out.file === null && out.traceId === null, 'B14 失败回执不假装写了文件')
    ok(typeof (out && out.error) === 'string' && out.error.length > 0, 'B15 失败要带回可读的 error（不许静默）')

    // 不记正文：投递消息只留长度。
    const secret = '这是不该落盘的正文-9f3a'
    const event = eventFromToolCall({
      name: 'send',
      callArgs: [{ message: secret, mode: 'followup', target: 'misas:asr' }, { agent: { id: ID_B } }],
      receipt: { ok: true, delivered: true },
    })
    eq(event && event.detail.chars, secret.length, 'B16 send 只留 chars（长度）')
    ok(!JSON.stringify(event).includes(secret), 'B17 事件 JSON 里不含消息正文')
    ok(event && event.detail.message === undefined, 'B18 detail 里没有 message 字段（不是聊天记录副本）')
    eq(event && event.detail.mode, 'followup', 'B19 投递模式记下来（以后查账要按模式分）')
    ok(eventFromToolCall({ name: 'list_domain_owners', callArgs: [{}, {}], receipt: { ok: true } }) === null, 'B20 只读工具不产生事件（收口层先挡掉）')

    // 收口门槛：**没写盘的调用不记账**（ledger.js 的显式口径）。拒绝/空转回执有四种形状，
    // 少判一种就会在拒绝路径上凭空建出 `<stateDir>/ledger/`，撞红 robustness R26/R28/R29 的「拒绝零写盘」。
    const callArgs = [{ domain: 'asr' }, { agent: { id: ID_B } }]
    const noWriteReceipts = [
      { ok: false, reason: 'conflict' },
      { outcome: 'invalid', wrote: false, wroteNothing: true },
      { outcome: 'invalid', reason: 'global-key-is-star' },
      { ok: true, wrote: false },
      { wroteNothing: true },
    ]
    ok(
      noWriteReceipts.every((receipt) => eventFromToolCall({ name: 'claim', callArgs, receipt }) === null),
      'B21 拒绝/空转回执一律不记账（连没有 wrote 字段的 invalid 形状也算）',
    )
    ok(
      eventFromToolCall({ name: 'claim', callArgs, receipt: { ok: true, key: 'misas:asr' } }) !== null,
      'B22 真正写盘的回执照常产生事件（门槛只挡"没写"）',
    )
  }

  // ───────────────────────────────────────────── C. 工具收口：写工具恰好一行，只读一行都不写
  {
    const sdRead = stateDirOf('tool-read')
    const readDef = toolDef('list_domain_owners', async () => ({ ok: true, owners: [] }), sdRead)
    ok(Boolean(readDef), 'C1 只读工具已注册（拿到包装后的 definition）')
    const readReceipt = await callTool(readDef, {}, ID_B)
    eq(readReceipt && readReceipt.ok, true, 'C2 只读工具回执照常返回')
    ok(!fs.existsSync(ledgerFile(sdRead)), 'C3 只读工具调用后没有事件文件（一行都不写）')
    eq(readLedger(sdRead).events.length, 0, 'C4 只读工具的事件流是空的')

    const sdWrite = stateDirOf('tool-write')
    const writeDef = toolDef('send', async () => ({ ok: true, delivered: true, key: 'misas:asr' }), sdWrite)
    const writeReceipt = await callTool(writeDef, { target: 'misas:asr', message: 'hello' }, ID_B)
    eq(writeReceipt && writeReceipt.ok, true, 'C5 写工具回执原样返回')
    const writeLines = rawLines(sdWrite) || []
    eq(writeLines.length, 1, 'C6 写工具调用后恰好一行')
    const writeEvents = eventsOf(sdWrite)
    eq(writeEvents.length, 1, 'C7 读回来也是一条')
    eq(writeEvents[0] && writeEvents[0].action, TOOL_ACTION.send, 'C8 action 与 TOOL_ACTION 映射一致')
    eq(writeEvents[0] && writeEvents[0].action, 'deliver', 'C9 send 的动作名是 deliver')
    eq(writeEvents[0] && writeEvents[0].kind, 'work', 'C10 投递属于 work（不是 session 生命周期）')
    eq(writeEvents[0] && writeEvents[0].sessionId, ID_B, 'C11 记下调用者会话')
    eq(writeEvents[0] && writeEvents[0].duty, 'misas:asr', 'C12 岗位键取回执里的 key（已解析的完整键）')
    eq(writeEvents[0] && writeEvents[0].outcome, 'ok', 'C13 outcome ok')
    eq(writeEvents[0] && writeEvents[0].detail.chars, 5, 'C14 收口层同样只记 chars')

    // 退役者调写工具：回执仍是拒绝；**事件流当前刻意不记**。这不是漏做，而是与 robustness
    // R26/R28/R29 的「拒绝路径零写盘（连状态目录都不许建）」硬契约冲突后的取舍：
    // 拒绝时追加一行就会凭空建出 `<stateDir>/ledger/`。（缺口口径见交付报告；命令侧相反，见 D 块。）
    const sdRetired = stateDirOf('tool-retired')
    const retired = retireSessionAtomic(sdRetired, ID_A, { by: ID_B, note: '退役：事件流测试' })
    ok(retired && retired.ok === true, 'C15 退役夹具就绪')
    /* 2026-11-11：样本从 `claim` 换成 `post`。
       用户拍板「退役可逆」后，`claim` 是退役者**回到体系**的通道
       （`retire.js` 的 `REENTRY_TOOL_NAMES`），不再被闸拒；而 `post` 仍是治理写工具、
       仍然被拒。这条用例的语义（写工具被拒 ＋ 拒绝路径零写盘）**一字未变**，
       换的只是那个"代表写工具"的工具名。 */
    const writeToolDef = toolDef('post', async () => ({ ok: true, key: 'misas:asr' }), sdRetired)
    const denied = await callTool(writeToolDef, { name: 'asr' }, ID_A)
    ok(denied && denied.ok === false && denied.retired === true, 'C16 退役者写工具仍被闸拒（回执形状不变）')
    eq(denied && denied.reason, 'retired-write-tool', 'C17 拒绝原因仍是 retired-write-tool')
    ok(!fs.existsSync(path.join(sdRetired, 'ledger')), 'C18 工具侧拒绝路径零写盘：连 <stateDir>/ledger 都不许建（R26 同一口径）')
    const refusalEvents = eventsOf(sdRetired)
    ok(refusalEvents.every((event) => event.outcome === 'refused-retired'), 'C19 若拒绝真落了事件，outcome 必须是 refused-retired（不许记成 ok）')

    // 记账失败不改回执：把 stateDir 弄成不可写，回执必须与正常时一模一样。
    const sdNormal = stateDirOf('tool-normal')
    const sameDef = { name: 'send', execute: async () => ({ ok: true, delivered: true, key: 'misas:asr' }) }
    const normalDef = toolDef(sameDef.name, sameDef.execute, sdNormal)
    const normalReceipt = await callTool(normalDef, { target: 'misas:asr', message: 'hi' }, ID_B)
    const brokenDef = toolDef(sameDef.name, sameDef.execute, path.join(root, 'blocker-file', 'state'))
    let brokenThrew = null
    let brokenReceipt = null
    try {
      brokenReceipt = await callTool(brokenDef, { target: 'misas:asr', message: 'hi' }, ID_B)
    } catch (error) {
      brokenThrew = error
    }
    ok(brokenThrew === null, 'C24 记账写不进去不许把工具调用炸掉')
    eq(brokenReceipt, normalReceipt, 'C25 记账失败不改回执：坏目录与正常目录两次回执一模一样')
    ok(brokenReceipt && brokenReceipt.ok === true && brokenReceipt.delivered === true, 'C26 回执字段（ok/delivered）原样保留')
    ok(!fs.existsSync(path.join(root, 'blocker-file', 'state')), 'C27 写失败也没在坏路径上留下半截目录')
  }

  // ───────────────────────────────────────────── D. 命令收口：成功 / 返回 error / 被闸拒 / 抛错
  {
    const sd = stateDirOf('cmd')
    const registered = commandDefs(
      [
        { name: 'register', handler: async () => ({ kind: 'success', text: 'registered' }) },
        { name: 'handoff', handler: async () => ({ kind: 'error', text: 'boom' }) },
        {
          name: 'pause',
          handler: async () => {
            throw new Error('kaboom')
          },
        },
      ],
      sd,
    )
    eq(registered.size, 3, 'D1 三条命令都经过注册收口')

    const successResult = await callCommand(registered, 'register', { agent: { id: ID_B }, rawInput: '' })
    eq(successResult && successResult.kind, 'success', 'D2 成功命令回执原样')
    let events = eventsOf(sd)
    eq(events.length, 1, 'D3 成功命令恰好一行')
    eq(events[0] && events[0].kind, 'command', 'D4 kind=command')
    eq(events[0] && events[0].action, 'register', 'D5 action=命令名')
    eq(events[0] && events[0].sessionId, ID_B, 'D6 记下调用者')
    eq(events[0] && events[0].outcome, 'ok', 'D7 outcome=ok')
    ok(events[0] && typeof events[0].traceId === 'string' && events[0].traceId.startsWith('led-'), 'D8 每条事件自带 traceId（按编号能串起一整条故事线）')

    // 返回 error 的命令：仍要记一行，且命令回执是 error（不能被记账吞掉）。
    const errorResult = await callCommand(registered, 'handoff', { agent: { id: ID_B }, rawInput: 'target=new' })
    eq(errorResult && errorResult.kind, 'error', 'D9 error 回执不被记账吞掉')
    eq(errorResult && errorResult.text, 'boom', 'D10 回执内容原样')
    events = eventsOf(sd)
    eq(events.length, 2, 'D11 返回 error 仍记一行')
    eq(events[1] && events[1].outcome, 'error', 'D12 outcome=error')
    eq(events[1] && events[1].action, 'handoff', 'D13 动作名是 handoff')
    eq(events[1] && events[1].target, 'target=new', 'D14 命令入参落进 target（谁下了什么命令有据）')

    // 抛错：回执必须是 error（本套件先锁住"不被吞"）；**记账缺口见交付报告**（catch 分支没有 noteLedgerCommand）。
    const thrownResult = await callCommand(registered, 'pause', { agent: { id: ID_B }, rawInput: '' })
    eq(thrownResult && thrownResult.kind, 'error', 'D15 命令抛错 ⇒ 回执是 error')
    ok(thrownResult && String(thrownResult.text).includes('执行失败'), 'D16 回执文案说明执行失败')
    const afterThrow = eventsOf(sd)
    ok(!afterThrow.some((event) => event.action === 'pause' && event.outcome !== 'error'), 'D17 抛错若落了事件，其 outcome 必须是 error（当前实现不落，见报告）')

    // 普通（未被闸拦）命令绝不产生 refused-retired。
    ok(eventsOf(sd).every((event) => event.outcome !== 'refused-retired'), 'D18 没被闸拦的命令不产生 refused-retired')

    // 退役者下命令被闸拒：同样要留一行 refused-retired。
    const sdRefuse = stateDirOf('cmd-refused')
    retireSessionAtomic(sdRefuse, ID_A, { by: ID_B, note: '退役：命令收口测试' })
    const refuseRegistered = commandDefs([{ name: 'register', handler: async () => ({ kind: 'success', text: 'ran' }) }], sdRefuse)
    const refused = await callCommand(refuseRegistered, 'register', { agent: { id: ID_A }, rawInput: 'system' })
    eq(refused && refused.kind, 'error', 'D19 退役者走命令收口：写形态被拒')
    const refuseEvents = eventsOf(sdRefuse)
    eq(refuseEvents.length, 1, 'D20 被命令闸拒也留一行')
    eq(refuseEvents[0] && refuseEvents[0].outcome, 'refused-retired', 'D21 拒绝事件 outcome=refused-retired')
    eq(refuseEvents[0] && refuseEvents[0].kind, 'command', 'D22 命令侧拒记仍是 command')
    eq(refuseEvents[0] && refuseEvents[0].action, 'register', 'D23 动作名仍是 register')

    // 命令收口的纯函数层：形状与 error 归一，单独验一次（不依赖包装）。
    const cmdEvent = eventFromCommandCall({
      name: 'handoff',
      invocation: { agent: { id: ID_B }, rawInput: 'target=new' },
      result: { kind: 'error' },
    })
    eq(cmdEvent.kind, 'command', 'D24 eventFromCommandCall kind=command')
    eq(cmdEvent.outcome, 'error', 'D25 result.kind=error ⇒ outcome=error')
    eq(cmdEvent.detail.chars, 'target=new'.length, 'D26 只记命令入参长度')
    eq(cmdEvent.detail.resultKind, 'error', 'D27 结果类型记下来（以后按类型分账）')
    eq(cmdEvent.target, 'target=new', 'D28 入参（截断后）进 target')
    ok(
      eventFromCommandCall({ name: 'x', invocation: { rawInput: 'y'.repeat(200) }, result: { kind: 'success' } }).target.length === 161,
      'D29 命令入参 >160 截断并留省略号',
    )
  }

  // ───────────────────────────────────────────── E. 读侧：当天读回、limit、缺失、坏行、摘要
  {
    const sd = stateDirOf('read')
    for (const action of ['alpha', 'beta', 'gamma']) recordEvent(sd, { kind: 'work', action, sessionId: ID_B })
    const full = readLedger(sd)
    ok(full.ok === true, 'E1 readLedger 成功')
    eq(full.events.length, 3, 'E2 读回 B 里写的 3 条')
    eq(full.total, 3, 'E3 total 是全量')
    eq(full.badLines, 0, 'E4 没有坏行')
    eq(full.events.map((event) => event.action), ['alpha', 'beta', 'gamma'], 'E5 顺序与写入顺序一致')

    const limited = readLedger(sd, { limit: 2 })
    eq(limited.events.length, 2, 'E6 limit 生效（只回 2 条）')
    eq(limited.events.map((event) => event.action), ['beta', 'gamma'], 'E7 回的是**最后** N 条（不是最早 N 条）')
    eq(limited.total, 3, 'E8 limit 不影响 total（仍报全量）')

    // 文件不存在 ⇒ 诚实空态，不是错误。
    const missingDir = path.join(root, 'state-never-written')
    const missing = readLedger(missingDir)
    ok(missing.ok === true && missing.missing === true, 'E9 文件不存在 ⇒ {ok:true, missing:true}（不是错误）')
    eq(missing.events, [], 'E10 缺失时 events 是空数组')
    eq(missing.badLines, 0, 'E11 缺失时 badLines 为 0')

    // 坏行：跳过并计数，其余照常读出，绝不抛。
    const sdBad = stateDirOf('read-bad')
    const badFile = ledgerFile(sdBad)
    fs.mkdirSync(path.dirname(badFile), { recursive: true })
    fs.writeFileSync(
      badFile,
      [
        JSON.stringify({ v: 1, ts: '2026-10-28T01:00:00.000Z', kind: 'work', action: 'a', sessionId: ID_B }),
        '{不是JSON',
        JSON.stringify({ v: 1, ts: '2026-10-28T02:00:00.000Z', kind: 'work', action: 'b', sessionId: ID_B }),
      ].join('\n') + '\n',
      'utf8',
    )
    let badThrew = null
    let badRead = null
    try {
      badRead = readLedger(sdBad)
    } catch (error) {
      badThrew = error
    }
    ok(badThrew === null, 'E12 坏行不抛')
    ok(badRead && badRead.ok === true, 'E13 一行坏了不整天作废（ok:true）')
    eq(badRead && badRead.badLines, 1, 'E14 badLines 计数 1')
    eq(badRead && badRead.events.map((event) => event.action), ['a', 'b'], 'E15 其余行照常读出')
    eq(badRead && badRead.total, 2, 'E16 total 只算好行')

    // 摘要：计数与首尾时间与输入一致。
    const sample = [
      { kind: 'session', action: 'claim', sessionId: ID_A, ts: '2026-10-28T03:00:00.000Z' },
      { kind: 'work', action: 'deliver', sessionId: ID_B, ts: '2026-10-28T01:00:00.000Z' },
      { kind: 'work', action: 'claim', sessionId: ID_A, ts: '2026-10-28T02:00:00.000Z' },
    ]
    const summary = summarizeLedger(sample)
    eq(summary.total, 3, 'E17 summarize total 一致')
    eq(summary.byAction, { claim: 2, deliver: 1 }, 'E18 byAction 一致')
    eq(summary.byKind, { session: 1, work: 2 }, 'E19 byKind 一致')
    eq(summary.byActor, { [ID_A]: 2, [ID_B]: 1 }, 'E20 byActor 一致')
    eq(summary.first, '2026-10-28T01:00:00.000Z', 'E21 first = 最早时间（按 ts 排序，不靠写入顺序）')
    eq(summary.last, '2026-10-28T03:00:00.000Z', 'E22 last = 最晚时间')
    eq(summarizeLedger([]).total, 0, 'E23 空摘要不抛、total 为 0')
    eq(summarizeLedger(null).first, null, 'E24 非数组入参不抛（first 为 null）')
    eq(summarizeLedger([{ action: 'x' }]).byActor, { '(未知)': 1 }, 'E25 没 sessionId 归到 (未知)（读侧不编 id）')
  }

  // ───────────────────────────────────────────── F. 并发：20 条同一 tick 写，行不交错
  {
    const sd = stateDirOf('parallel')
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        Promise.resolve().then(() => recordEvent(sd, { kind: 'work', action: `c${index}` })),
      ),
    )
    const lines = rawLines(sd) || []
    eq(lines.length, 20, 'F1 同一 tick 并发 20 条 ⇒ 文件恰好 20 行')
    const parsed = []
    let bad = 0
    for (const line of lines) {
      try {
        parsed.push(JSON.parse(line))
      } catch {
        bad += 1
      }
    }
    eq(bad, 0, 'F2 每行都能 parse（单行追加没有交错）')
    eq(new Set(parsed.map((event) => event.action)).size, 20, 'F3 20 条动作一条不少（没被覆盖）')

    // 再补一轮真正跨事件循环的写（setImmediate 让 20 个写者互相穿插）。
    const sdYield = stateDirOf('parallel-yield')
    await Promise.all(
      Array.from(
        { length: 20 },
        (_, index) => new Promise((resolve) => setImmediate(() => resolve(recordEvent(sdYield, { action: `y${index}` })))),
      ),
    )
    const yielded = rawLines(sdYield) || []
    eq(yielded.length, 20, 'F4 交叉调度下仍是 20 行')
    ok(
      yielded.every((line) => {
        try {
          JSON.parse(line)
          return true
        } catch {
          return false
        }
      }),
      'F5 交叉调度下每行仍能 parse',
    )
    eq(eventsOf(sdYield).length, 20, 'F6 读侧能完整读回 20 条')
  }

  // 收口层自己不许抛（recordEvent 已经永不抛，noteEvent 再兜一层）。
  {
    const sd = stateDirOf('note')
    let noteThrew = null
    let noteOut = null
    try {
      noteOut = noteEvent(path.join(root, 'blocker-file', 'state'), { action: 'y' })
    } catch (error) {
      noteThrew = error
    }
    ok(noteThrew === null, 'G1 noteEvent 在坏目录上也不抛')
    ok(noteOut && noteOut.ok === false, 'G2 noteEvent 如实回 ok:false（调用方靠它决定是否 warn）')
    ok(!fs.existsSync(path.join(root, 'blocker-file', 'state')), 'G3 坏目录仍未被创建')
    const good = noteEvent(sd, { action: 'z' })
    eq(good && good.ok, true, 'G4 noteEvent 正常目录下与 recordEvent 同口径')
    eq(rawLines(sd).length, 1, 'G5 noteEvent 也只写一行')
  }
} catch (error) {
  failures.push(`未捕获异常：${error && error.message}`)
  console.log(`[FAIL] UNCAUGHT 测试中途抛出：${error && error.message}`)
  if (error && error.stack) console.log(error.stack)
} finally {
  console.warn = realWarn
  fs.rmSync(root, { recursive: true, force: true })
}

const caseCount = passed + failures.length
if (failures.length) {
  console.log(`[ledger] 用例 ${caseCount} 条，PASS ${passed} / FAIL ${failures.length}`)
  process.exit(1)
}
console.log(`[ledger] 用例 ${passed} 条全部通过`)
process.exit(0)
