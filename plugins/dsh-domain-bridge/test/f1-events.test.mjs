/**
 * F1 统一事件信封（events.js）的自测套件。
 *
 * 权力：只验证 `lib/core/events.js` 的对外契约（信封形状 / 双读兼容 / 分类 / 摘要 / 注册表）；
 *       不测、也不改任何其他模块。
 * 依赖：`node:assert/strict`、`node:fs`（只读本模块源码做"零外部依赖"自检）与 `../lib/core/events.js`。
 * 可改状态：无。只读、只在内存里断言，不写盘、不建目录。
 *
 * 为什么这 11 条是硬需求：账本目录里两套 schema 混写（115:1），读侧今天按旧字段取意，
 * 实测 board.json 的"最近事件"11/12 行是 null。这组用例钉住"新行能往返、旧行能读懂、
 * 坏行不炸、摘要不再出 null"。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  ENVELOPE_KEYS,
  EVENT_TYPES,
  KNOWN_DOMAINS,
  UNIFIED_EVENT_KINDS,
  classifyEvent,
  isKnownEventType,
  makeEnvelope,
  newEventId,
  normalizeEvent,
  parseEventLine,
  summarizeEvent,
} from '../lib/core/events.js'

let passed = 0
let failed = 0
const failures = []

function ok(cond, message) {
  assert.ok(cond, message)
}
function eq(actual, expected, message) {
  assert.deepEqual(actual, expected, message)
}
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
function hasChinese(text) {
  return /[\u4e00-\u9fa5]/.test(String(text || ''))
}
function noNullWord(text) {
  return !String(text || '').toLowerCase().includes('null')
}

/* --------------------------------------------------------------- 样本 */

const TS = '2026-11-06T01:02:03.000Z'

/** A 领域事件旧行：posts.js:appendEvent 逐字的 14 个字段。kind 用 'meeting'（只有 A 白名单有它）。 */
const DOMAIN_ROW = {
  operationId: 'op-domain-1',
  operationType: 'claim',
  postId: 'demo:p1',
  postName: 'demo',
  actorSessionId: 'session-a',
  asAuthority: 'system',
  previousOwner: null,
  newOwner: 'session-x',
  ts: TS,
  prevRevision: 1,
  newRevision: 2,
  result: 'ok',
  reason: null,
  kind: 'meeting',
}

/** B 运行事件旧行：ledger.js:buildEvent 逐字的 10 个字段 + detail。kind 用 'command'。 */
const RUNTIME_ROW = {
  v: 1,
  ts: TS,
  kind: 'command',
  action: 'deliver',
  sessionId: 'session-b',
  duty: 'p:asr',
  target: 'p:ui',
  outcome: 'ok',
  wrote: true,
  traceId: 'led-abc-1234',
  detail: { chars: 42, model: 'x' },
}

/** 新信封样本（运行类）。 */
const NEW_EVENT = makeEnvelope({
  eventId: 'ev-000000000000000000000001',
  eventType: 'message.delivered',
  occurredAt: TS,
  recordedAt: '2026-11-06T01:02:09.500Z',
  operationId: 'op-new-1',
  actor: { sessionId: 'session-c', authority: 'domain', method: 'tool' },
  payload: { target: 'p:ui', outcome: 'ok', wrote: true },
})

/** 未知事件类型的新形状行（不在注册表里）。 */
const UNKNOWN_TYPE_EVENT = makeEnvelope({
  eventId: 'ev-000000000000000000000002',
  eventType: 'experiment.tried',
  occurredAt: TS,
  recordedAt: TS,
  operationId: null,
  actor: null,
  payload: { note: '测试用未知类型', nested: { a: 1 } },
})

/* --------------------------------------------------------------- 用例 */

// 1. 新信封往返
await kase(1, '新信封 JSON 往返逐字段相等（legacy:false）', () => {
  const line = JSON.stringify(NEW_EVENT)
  const out = parseEventLine(line)
  ok(out.ok === true, '新信封必须解析成功')
  ok(out.legacy === false, '新信封 legacy 必须是 false')
  eq(out.error, null, '成功时 error 应为 null')
  eq(out.event.eventId, NEW_EVENT.eventId, 'eventId 应保持不变')
  eq(out.event.eventVersion, 1, 'eventVersion 应为 1')
  eq(out.event.eventType, NEW_EVENT.eventType, 'eventType 应保持不变')
  eq(out.event.occurredAt, NEW_EVENT.occurredAt, 'occurredAt 应保持不变')
  eq(out.event.recordedAt, NEW_EVENT.recordedAt, 'recordedAt 应保持不变')
  eq(out.event.operationId, NEW_EVENT.operationId, 'operationId 应保持不变')
  eq(out.event.actor, NEW_EVENT.actor, 'actor 三个键应逐字保持')
  eq(out.event.payload, NEW_EVENT.payload, 'payload 应逐字保持')
})

// 2. 领域旧行解析
await kase(2, '领域旧行（14 字段）映射为 post.claimed，legacy:true / eventVersion:0', () => {
  const out = parseEventLine(JSON.stringify(DOMAIN_ROW))
  ok(out.ok === true, '领域旧行必须解析成功')
  eq(out.legacy, true, '领域旧行 legacy 必须是 true')
  eq(out.event.eventVersion, 0, '领域旧行 eventVersion 必须是 0')
  eq(out.event.eventType, 'post.claimed', 'claim 必须映射为 post.claimed')
  eq(out.event.payload.newOwner, 'session-x', 'payload.newOwner 必须原样保留')
  eq(out.event.actor.sessionId, DOMAIN_ROW.actorSessionId, 'actor.sessionId 必须等于 actorSessionId')
  eq(out.event.actor.authority, 'system', 'actor.authority 必须等于 asAuthority')
  eq(out.event.actor.method, null, '旧行没有 method，必须为 null')
  eq(out.event.occurredAt, TS, 'occurredAt 必须取旧行的 ts')
  eq(out.event.recordedAt, TS, 'recordedAt 必须取旧行的 ts（旧行只有一个 ts）')
  eq(out.event.operationId, 'op-domain-1', 'operationId 必须保留')
  eq(out.event.payload.kind, 'meeting', 'A 白名单里的 meeting 必须被认下来')
  eq(out.event.payload.kindSource, 'domain', 'kindSource 必须标明来自领域侧')
  eq(out.event.payload.result, 'ok', 'result 必须原样进 payload')
  eq(out.event.payload.prevRevision, 1, 'prevRevision 必须是数字而非被字符串化')
  ok(!Object.prototype.hasOwnProperty.call(out.event.payload, 'ts'), 'ts 不进 payload（已在信封上）')
  ok(!Object.prototype.hasOwnProperty.call(out.event.payload, 'operationId'), 'operationId 不进 payload')
})

// 3. 运行旧行解析
await kase(3, '运行旧行（10 字段）映射为 command.deliver，wrote 保留 boolean', () => {
  const out = parseEventLine(JSON.stringify(RUNTIME_ROW))
  ok(out.ok === true, '运行旧行必须解析成功')
  eq(out.legacy, true, '运行旧行 legacy 必须是 true')
  eq(out.event.eventVersion, 0, '运行旧行 eventVersion 必须是 0')
  eq(out.event.eventType, 'command.deliver', 'kind=command 必须以 command. 为前缀')
  eq(out.event.payload.wrote, true, 'payload.wrote 必须是 boolean true，不是字符串')
  ok(typeof out.event.payload.wrote === 'boolean', 'wrote 的类型必须是 boolean')
  eq(out.event.actor.sessionId, 'session-b', 'actor.sessionId 必须取 sessionId')
  eq(out.event.actor.authority, 'p:asr', 'actor.authority 必须取 duty')
  eq(out.event.payload.traceId, 'led-abc-1234', 'traceId 必须原样进 payload')
  eq(out.event.payload.detail.chars, 42, 'detail 必须随 payload 带出')
  eq(out.event.payload.kindSource, 'runtime', 'kindSource 必须标明来自运行侧')
  eq(out.event.occurredAt, TS, 'occurredAt 必须取 ts')
})

// 4. 混排分类
await kase(4, '混排分类：classifyEvent 计数正确', () => {
  const rows = [NEW_EVENT, DOMAIN_ROW, RUNTIME_ROW, UNKNOWN_TYPE_EVENT, makeEnvelope({ eventType: 'post.opened' })]
  const counts = { domain: 0, runtime: 0, unknown: 0, bad: 0 }
  for (const row of rows) {
    const out = parseEventLine(row)
    if (!out.ok) {
      counts.bad += 1
      continue
    }
    const kind = classifyEvent(out.event)
    ok(['domain', 'runtime', 'unknown'].includes(kind), `分类必须是三值之一，实际 ${kind}`)
    counts[kind] += 1
  }
  eq(counts, { domain: 2, runtime: 2, unknown: 1, bad: 0 }, '分类计数必须精确')
  eq(classifyEvent(DOMAIN_ROW), 'domain', '未解析的旧领域行也应能分类（operationType 路径）')
  eq(classifyEvent(RUNTIME_ROW), 'runtime', '未解析的旧运行行也应能分类（action 路径）')
  eq(classifyEvent({}), 'unknown', '空对象必须回 unknown')
  eq(classifyEvent(null), 'unknown', 'null 必须回 unknown，不许抛')
})

// 5. 坏行：全部 ok:false 且不抛
await kase(5, '坏行（非 JSON / 空对象 / null / 数字 / 空串）全部 ok:false 且不抛', () => {
  const bads = ['not json', '{}', 'null', 42, '']
  const seen = []
  for (const raw of bads) {
    let out
    try {
      out = parseEventLine(raw)
    } catch (error) {
      throw new Error(`解析 ${JSON.stringify(raw)} 时抛错了：${error && error.message}`)
    }
    ok(out.ok === false, `坏行 ${JSON.stringify(raw)} 必须 ok:false`)
    eq(out.event, null, '坏行不给 event')
    eq(out.legacy, true, '坏行 legacy 必须是 true')
    ok(typeof out.error === 'string' && out.error.length > 0, '坏行必须给出非空 error')
    seen.push(out.error)
  }
  ok(seen.length === 5, '五条坏行都要有结果')
  // 额外的边界：数组 / undefined / 只有 eventType 没有 payload（半个新形状）
  for (const raw of [[], undefined, { eventType: 'post.opened' }, { payload: {} }]) {
    const out = parseEventLine(raw)
    ok(out.ok === false, `半形状 ${JSON.stringify(raw)} 必须 ok:false（判据要机械）`)
  }
})

// 6. 未知事件类型
await kase(6, '未知事件类型：仍解析成功、注册表判 false、payload 原文保留', () => {
  const out = parseEventLine(JSON.stringify(UNKNOWN_TYPE_EVENT))
  ok(out.ok === true, '未知类型仍必须解析成功')
  eq(out.legacy, false, '它是新形状，legacy 必须是 false')
  eq(out.event.eventType, 'experiment.tried', 'eventType 原样保留')
  eq(isKnownEventType('experiment.tried'), false, '注册表必须判 false')
  eq(out.event.payload, { note: '测试用未知类型', nested: { a: 1 } }, 'payload 原文必须保留')
  ok(isKnownEventType('post.claimed') === true, '注册表里的类型必须判 true')
  ok(isKnownEventType('') === false && isKnownEventType(null) === false, '非字符串必须判 false')
})

// 7. normalizeEvent 幂等
await kase(7, 'normalizeEvent 对已规范事件幂等（跑两次深度相等）', () => {
  const once = normalizeEvent(NEW_EVENT)
  const twice = normalizeEvent(once)
  const third = normalizeEvent(twice)
  eq(twice, once, '第二次必须与第一次深度相等')
  eq(third, once, '第三次也必须相等（不许累积变化）')
  eq(Object.keys(once), [...ENVELOPE_KEYS], '归一后键序必须等于 ENVELOPE_KEYS')
  // 旧行也能 normalize（先 parse 后形状一致）
  const legacyOnce = normalizeEvent(DOMAIN_ROW)
  const legacyTwice = normalizeEvent(legacyOnce)
  eq(legacyTwice.eventType, 'post.claimed', '旧行归一后 eventType 必须正确')
  eq(legacyTwice.eventVersion, 0, '旧行归一后 eventVersion 保持 0（不伪装成新行）')
  eq(legacyTwice.actor.sessionId, 'session-a', '旧行归一后 actor 必须正确')
})

// 8. occurredAt 与 recordedAt 不许合并
await kase(8, 'occurredAt !== recordedAt 时两者都保留', () => {
  const out = parseEventLine(NEW_EVENT)
  ok(out.event.occurredAt !== out.event.recordedAt, '样本里两者本来就不同')
  eq(out.event.occurredAt, TS, 'occurredAt 不得被记录时间覆盖')
  eq(out.event.recordedAt, '2026-11-06T01:02:09.500Z', 'recordedAt 不得被发生时间覆盖')
  const normalized = normalizeEvent(NEW_EVENT)
  eq(normalized.occurredAt, TS, '归一后 occurredAt 仍是发生时间')
  eq(normalized.recordedAt, '2026-11-06T01:02:09.500Z', '归一后 recordedAt 仍是记录时间')
  const made = makeEnvelope({ eventType: 'work.noted', occurredAt: TS, recordedAt: '2026-11-06T09:00:00.000Z' })
  ok(made.occurredAt !== made.recordedAt, 'makeEnvelope 也不许把两者合成一个')
})

// 9. 摘要器对全部样本都给非空中文且不含 null
await kase(9, 'summarizeEvent 对全部样本回非空中文 summary 且不含 null', () => {
  const samples = [
    NEW_EVENT,
    DOMAIN_ROW,
    RUNTIME_ROW,
    UNKNOWN_TYPE_EVENT,
    makeEnvelope({ eventType: 'post.handed', occurredAt: TS, payload: { postId: 'demo:p1', previousOwner: 'session-a', newOwner: 'session-x' } }),
    makeEnvelope({ eventType: 'post.released', occurredAt: TS, payload: { postId: 'demo:p1', previousOwner: 'session-a' } }),
    makeEnvelope({ eventType: 'post.terminated', occurredAt: TS, payload: { postId: 'demo:p1' } }),
    makeEnvelope({ eventType: 'post.handoff-begun', occurredAt: TS, payload: { postId: 'demo:p1', newOwner: 'session-x' } }),
    makeEnvelope({ eventType: 'post.handoff-withdrawn', occurredAt: TS, payload: { postId: 'demo:p1' } }),
    makeEnvelope({ eventType: 'post.opened', occurredAt: TS, payload: { postId: 'demo:p2' } }),
    makeEnvelope({ eventType: 'session.started', occurredAt: TS, actor: { sessionId: 'session-d' }, payload: {} }),
    makeEnvelope({ eventType: 'session.retired', occurredAt: TS, actor: { sessionId: 'session-d' }, payload: {} }),
    makeEnvelope({ eventType: 'command.invoked', occurredAt: TS, actor: { sessionId: 'session-d' }, payload: { action: 'claim' }, }),
    makeEnvelope({ eventType: 'gui.opened', occurredAt: TS, payload: { target: 'board' } }),
    makeEnvelope({ eventType: 'message.failed', occurredAt: TS, payload: { target: 'p:ui', outcome: 'offline' } }),
    makeEnvelope({ eventType: 'work.noted', occurredAt: TS, payload: { action: 'build' } }),
    makeEnvelope({ eventType: 'post.custom-thing', occurredAt: TS, payload: { postId: 'demo:p3' } }),
    makeEnvelope({ eventType: 'runtime.mystery', occurredAt: TS, payload: {} }),
    // 最坏的输入：完全空的事件，摘要仍必须是中文句子
    {},
    null,
  ]
  for (const sample of samples) {
    let summary
    try {
      summary = summarizeEvent(sample)
    } catch (error) {
      throw new Error(`summarizeEvent 抛错了：${error && error.message}`)
    }
    ok(typeof summary.summary === 'string' && summary.summary.length > 0, 'summary 必须是非空字符串')
    ok(hasChinese(summary.summary), `summary 必须含中文：${summary.summary}`)
    ok(noNullWord(summary.summary), `summary 不许出现 null 字样：${summary.summary}`)
    ok(typeof summary.eventType === 'string' && summary.eventType.length > 0, 'eventType 必须非空')
    for (const key of ['eventType', 'ts', 'actorSessionId', 'postId', 'summary']) {
      ok(Object.prototype.hasOwnProperty.call(summary, key), `摘要必须带 ${key} 键`)
    }
  }
  const handed = summarizeEvent(makeEnvelope({
    eventType: 'post.handed',
    occurredAt: TS,
    payload: { postId: 'demo:p1', previousOwner: 'session-a', newOwner: 'session-x' },
  }))
  eq(handed.postId, 'demo:p1', '摘要要能按 eventType 取到 postId')
  ok(handed.summary.includes('demo:p1') && handed.summary.includes('session-x'), '交接摘要要写出岗位与新负责人')
})

// 10. 注册表自检
await kase(10, 'EVENT_TYPES 自检：required/domain/description 与必覆盖的 14 个类型', () => {
  const mustHave = [
    'post.opened',
    'post.claimed',
    'post.handed',
    'post.released',
    'post.terminated',
    'post.handoff-begun',
    'post.handoff-withdrawn',
    'session.started',
    'session.retired',
    'command.invoked',
    'gui.opened',
    'message.delivered',
    'message.failed',
    'work.noted',
  ]
  for (const type of mustHave) ok(isKnownEventType(type), `注册表必须覆盖 ${type}`)
  for (const [type, spec] of Object.entries(EVENT_TYPES)) {
    ok(Array.isArray(spec.required) && spec.required.length > 0, `${type} 的 required 必须是非空数组`)
    ok(KNOWN_DOMAINS.includes(spec.domain), `${type} 的 domain 必须在已知域里，实际 ${spec.domain}`)
    ok(typeof spec.description === 'string' && spec.description.trim().length > 0, `${type} 的 description 必须非空`)
    ok(hasChinese(spec.description), `${type} 的 description 必须是中文一句话`)
    ok(type.includes('.'), `${type} 必须形如 <域>.<动作>`)
  }
  ok(Object.keys(EVENT_TYPES).length >= mustHave.length, '注册表条目数不得少于必覆盖类型数')
})

// 11. 信封键序
await kase(11, '信封键序深度等于 ENVELOPE_KEYS', () => {
  const made = makeEnvelope({
    eventType: 'work.noted',
    occurredAt: TS,
    recordedAt: TS,
    operationId: 'op-1',
    actor: { sessionId: 's', authority: 'system', method: 'tool' },
    payload: { action: 'build' },
  })
  eq(Object.keys(made), [...ENVELOPE_KEYS], 'makeEnvelope 键序必须精确等于 ENVELOPE_KEYS')
  eq(ENVELOPE_KEYS, [
    'eventId',
    'eventVersion',
    'eventType',
    'occurredAt',
    'recordedAt',
    'operationId',
    'actor',
    'payload',
  ], 'ENVELOPE_KEYS 的 8 个键与顺序是契约')
  // 归一/解析出来的形状也要同一个键序（否则读侧按序读会错位）
  eq(Object.keys(normalizeEvent(made)), [...ENVELOPE_KEYS], 'normalizeEvent 键序必须一致')
  eq(Object.keys(parseEventLine(JSON.stringify(made)).event), [...ENVELOPE_KEYS], 'parseEventLine 键序必须一致')
  eq(Object.keys(parseEventLine(DOMAIN_ROW).event), [...ENVELOPE_KEYS], '旧行映射后的键序也必须一致')
})

// 12. kind 白名单合并（额外护栏）
await kase(12, 'kind 两套白名单都认，认不出的落 work 且留 kindSource', () => {
  eq([...UNIFIED_EVENT_KINDS], ['session', 'command', 'gui', 'work', 'kb', 'meeting', 'ticket'], '统一白名单必须是 7 值')
  for (const kind of ['kb', 'meeting', 'ticket']) {
    const out = parseEventLine({ ...DOMAIN_ROW, kind })
    eq(out.event.payload.kind, kind, `A 侧的 ${kind} 必须被认下来`)
  }
  const weirdDomain = parseEventLine({ ...DOMAIN_ROW, kind: 'not-a-kind' })
  eq(weirdDomain.event.payload.kind, 'work', '认不出的领域 kind 必须落 work')
  eq(weirdDomain.event.payload.kindSource, 'domain', '落 work 时仍要标明来源是领域侧')
  const weirdRuntime = parseEventLine({ ...RUNTIME_ROW, kind: 'weird' })
  eq(weirdRuntime.event.payload.kind, 'work', '认不出的运行 kind 必须落 work')
  eq(weirdRuntime.event.payload.kindSource, 'runtime', '落 work 时仍要标明来源是运行侧')
  eq(parseEventLine({ ...RUNTIME_ROW, kind: 'gui' }).event.eventType, 'gui.deliver', 'gui 前缀必须对')
  eq(parseEventLine({ ...RUNTIME_ROW, kind: 'session' }).event.eventType, 'session.deliver', 'session 前缀必须对')
  eq(parseEventLine({ ...RUNTIME_ROW, kind: 'work' }).event.eventType, 'work.deliver', 'work 前缀必须对')
  eq(parseEventLine({ ...RUNTIME_ROW, kind: 'kb' }).event.eventType, 'runtime.deliver', 'kb 不属于运行前缀，落 runtime.')
  // operationType 未知 ⇒ post.<原值>
  const unknownOp = parseEventLine({ ...DOMAIN_ROW, operationType: 'pause-all' })
  eq(unknownOp.event.eventType, 'post.pause-all', '未知 operationType 必须映射成 post.<原值>')
  // 事件 id 生成器：形状与唯一性
  const ids = new Set()
  for (let i = 0; i < 200; i += 1) ids.add(newEventId(1700000000000 + i))
  eq(ids.size, 200, 'eventId 必须唯一')
  for (const id of ids) ok(/^ev-[0-9a-f]{24}$/.test(id), `eventId 形状必须是 ev-<24 位十六进制>，实际 ${id}`)
})

// 13. 零外部依赖（额外护栏）
await kase(13, 'events.js 只依赖 node:crypto（不含任何本仓 import）', () => {
  const src = fs.readFileSync(new URL('../lib/core/events.js', import.meta.url), 'utf8')
  const specifiers = [...src.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1])
  eq(specifiers, ['node:crypto'], '只许 import node:crypto，不许引入本仓模块（shared.js / tools.js 一律禁止）')
  ok(!/require\s*\(/.test(src), '不许出现 require()')
})

/* --------------------------------------------------------------- 收尾 */

console.log(`[f1-events] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - #${failure.id} ${failure.title} — ${failure.message}`)
}
process.exit(failed ? 1 : 0)
