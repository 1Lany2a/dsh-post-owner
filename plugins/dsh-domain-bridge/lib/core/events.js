/**
 * F1·统一事件信封（events.js）—— 双读兼容解析器 + 类型注册表 + 摘要器。
 *
 * 权力：决定"一条事件长什么样"：信封 8 键的**顺序与语义**、类型注册表 `EVENT_TYPES`、
 *       旧行（领域/运行两套 schema）到信封的**机械映射规则**，以及读侧唯一的
 *       解析 / 归一 / 分类 / 摘要出口。**不决定"要不要记事件"**（那是写侧收口的事）。
 * 依赖：只需 `node:crypto`（生成 eventId）。不 import 本仓任何模块（shared.js / tools.js 一律不许），
 *       这样它进 core 之后不会带进新的隐藏耦合。
 * 可改状态：无。本文件全是纯函数，不写盘、不读盘、不碰环境变量、不建目录。
 *
 * 背景（实测，已审计）：`state/ledger/YYYY-MM-DD.jsonl` 今天有两套 schema 混写（约 115:1）：
 *   A 领域事件  posts.js:appendEvent  14 字段，动作靠 `operationType` 标识，`kind` 白名单 7 值；
 *   B 运行事件  ledger.js:buildEvent  10 字段（+可选 detail），动作靠 `kind` + `action` 标识，白名单 4 值。
 * 冲突点：两套 `kind` 白名单不一致（A 多 kb/meeting/ticket）。本模块**都认**，统一成 7 值，
 * 认不出的落 `'work'`，并在 `payload.kindSource` 里留下 `'domain'|'runtime'` 说明它来自哪套。
 *
 * 判据必须机械、不许猜（读侧要能对 116 条混写行逐行给出同一个答案）：
 *   ① 有 `eventType` 且有 `payload` ⇒ 新信封（eventVersion 1）
 *   ② 否则有 `operationType`     ⇒ A 领域事件（eventVersion 0）
 *   ③ 否则有 `action`            ⇒ B 运行事件（eventVersion 0）
 *   ④ 都没有 / 坏 JSON / 非对象   ⇒ { ok:false }，**永不抛**
 *
 * 阈值/上限：本文件**没有新增任何阈值或上限**（不截断、不丢弃、不限制条数）。
 * 原因：解析器是证据通道，截断等于伪造证据；容量/截断属于写侧（ledger.js 的 smallDetail）
 * 的职责，读侧只做形状映射。
 */

import { randomBytes } from 'node:crypto'

/** 新行落盘的公共外壳：8 个键，**顺序即契约**（读侧按它做形状校验）。 */
export const ENVELOPE_KEYS = Object.freeze([
  'eventId',
  'eventVersion',
  'eventType',
  'occurredAt',
  'recordedAt',
  'operationId',
  'actor',
  'payload',
])

/**
 * 统一后的 `kind` 白名单：A（7 值）∪ B（4 值）= 这 7 个。
 * 两套写侧的合法值都在里面；解析时不因为"另一套不认识"就把它丢掉。
 */
export const UNIFIED_EVENT_KINDS = Object.freeze([
  'session',
  'command',
  'gui',
  'work',
  'kb',
  'meeting',
  'ticket',
])

/** 类型注册表：`eventType` → { domain, required(载荷必备键), description }。 */
export const EVENT_TYPES = Object.freeze({
  // ---- 领域（岗位治理，五原语 + 交接窗口） ----
  'post.opened': {
    domain: 'post',
    required: ['postId'],
    description: '开出一个空岗（还没有负责人）。',
  },
  'post.claimed': {
    domain: 'post',
    required: ['postId', 'newOwner'],
    description: '有人把空岗认领到自己名下。',
  },
  'post.handed': {
    domain: 'post',
    required: ['postId', 'newOwner'],
    description: '岗位从旧负责人交接给新负责人，岗位仍有人在岗。',
  },
  'post.released': {
    domain: 'post',
    required: ['postId'],
    description: '负责人把自己的岗位交出来，岗位变回空岗。',
  },
  'post.terminated': {
    domain: 'post',
    required: ['postId'],
    description: '空岗被终结成墓碑，岗位名退出活跃集合。',
  },
  'post.handoff-begun': {
    domain: 'post',
    required: ['postId', 'newOwner'],
    description: '开始一次限时交接窗口，等人接任。',
  },
  'post.handoff-withdrawn': {
    domain: 'post',
    required: ['postId'],
    description: '撤回还没走完的交接窗口，岗位仍归原负责人。',
  },
  // ---- 运行 / 交互 ----
  'session.started': {
    domain: 'session',
    required: ['sessionId'],
    description: '一个会话被拉起来并开始工作。',
  },
  'session.retired': {
    domain: 'session',
    required: ['sessionId'],
    description: '一个会话退役，交出岗位但继续存在。',
  },
  'command.invoked': {
    domain: 'command',
    required: ['action'],
    description: '有人调用了斜杠命令或工具命令。',
  },
  'gui.opened': {
    domain: 'gui',
    required: ['target'],
    description: '界面上的某个对象被打开或置前。',
  },
  'message.delivered': {
    domain: 'message',
    required: ['target'],
    description: '一条消息成功投给了目标会话或岗位。',
  },
  'message.failed': {
    domain: 'message',
    required: ['target', 'outcome'],
    description: '一条消息投递失败（目标离线或不可达）。',
  },
  'work.noted': {
    domain: 'work',
    required: ['action'],
    description: '模型干完一段活，留下一笔工作记录。',
  },
})

/** A 领域事件的 14 字段里，除 operationId / ts / kind 之外的 11 个原样进 payload。 */
const DOMAIN_PAYLOAD_KEYS = Object.freeze([
  'operationType',
  'postId',
  'postName',
  'actorSessionId',
  'asAuthority',
  'previousOwner',
  'newOwner',
  'prevRevision',
  'newRevision',
  'result',
  'reason',
])

/** `operationType` → `eventType`；认不出的落 `post.<原值>`（**不猜语义，只加前缀**）。 */
const DOMAIN_EVENT_TYPE = Object.freeze({
  post: 'post.opened',
  claim: 'post.claimed',
  handoff: 'post.handed',
  'handoff-begin': 'post.handoff-begun',
  'handoff-withdraw': 'post.handoff-withdrawn',
  release: 'post.released',
  terminate: 'post.terminated',
})

/** B 运行事件的 `kind` → `eventType` 前缀；其余 kind 落 `runtime.`。 */
const RUNTIME_PREFIX = Object.freeze({
  session: 'session',
  command: 'command',
  gui: 'gui',
  work: 'work',
})

/** 已知域（注册表自检用；也供读侧做白名单判断）。 */
export const KNOWN_DOMAINS = Object.freeze(['post', 'session', 'command', 'gui', 'message', 'work'])

/* ------------------------------------------------------------------ 小工具 */

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj, key)
}
function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function rawOrNull(value) {
  return value === undefined || value === null ? null : value
}
function messageOf(error) {
  return error && error.message ? error.message : String(error)
}
function nowIso() {
  return new Date().toISOString()
}
/** 固定键序的信封构造器：所有出口都走它，键序只在这里定义一次。 */
function envelopeOf(fields) {
  return {
    eventId: fields.eventId,
    eventVersion: fields.eventVersion,
    eventType: fields.eventType,
    occurredAt: fields.occurredAt,
    recordedAt: fields.recordedAt,
    operationId: fields.operationId,
    actor: fields.actor,
    payload: fields.payload,
  }
}
/** actor 只保留这三个键；不是对象就是 null（旧行由解析器拼，不经过这里）。 */
function normalizeActor(actor) {
  if (!isPlainObject(actor)) return null
  return {
    sessionId: rawOrNull(actor.sessionId),
    authority: rawOrNull(actor.authority),
    method: rawOrNull(actor.method),
  }
}
/** eventVersion：显式值优先（含 0），缺省按"新 1 / 旧 0"补。 */
function versionOf(src) {
  const raw = src.eventVersion
  if (raw === undefined || raw === null || raw === '') return src.legacy === true ? 0 : 1
  const n = Number(raw)
  return Number.isFinite(n) ? n : 1
}

/* ------------------------------------------------------------------ 导出 API */

/** eventId：`ev-` + 24 位十六进制（前 6 位取时间低位，便于同毫秒内大致有序）。 */
export function newEventId(nowMs) {
  const t = Number.isFinite(Number(nowMs)) && nowMs !== undefined && nowMs !== null ? Number(nowMs) : Date.now()
  const timeHex = (Math.abs(Math.floor(t)) % 0xffffff).toString(16).padStart(6, '0').slice(-6)
  const tailHex = randomBytes(9).toString('hex')
  return `ev-${timeHex}${tailHex}`
}

export function isKnownEventType(type) {
  return typeof type === 'string' && hasOwn(EVENT_TYPES, type)
}

/**
 * 造一条**新形状**事件（写侧入口）。
 *
 * - `occurredAt` 与 `recordedAt` **必须分开**：前者是"事情发生的时间"，后者是"记下来的时间"。
 *   两者不同是正常的，绝不许把它们合并成一个字段。
 * - `occurredAt_` 是签名里保留的拼写容错别名（历史调用方可能带下划线），`occurredAt` 优先。
 * - 缺 `recordedAt` 时补当前时间（这是写入口，现在就是记录时刻）；缺 `occurredAt` 才回退。
 */
export function makeEnvelope(input) {
  const src = isPlainObject(input) ? input : {}
  const occurredAt = textOf(src.occurredAt) || textOf(src.occurredAt_) || nowIso()
  const recordedAt = textOf(src.recordedAt) || nowIso()
  return envelopeOf({
    eventId: textOf(src.eventId) || newEventId(),
    eventVersion: 1,
    eventType: textOf(src.eventType) || 'unknown',
    occurredAt,
    recordedAt,
    operationId: textOf(src.operationId) || null,
    actor: normalizeActor(src.actor),
    payload: isPlainObject(src.payload) ? { ...src.payload } : {},
  })
}

/**
 * 解析一行（字符串）或一条事件对象，**永不抛**。
 *
 * @returns {{ok:boolean, event:object|null, legacy:boolean, error:string|null}}
 *   legacy=true 表示"它来自旧 schema（A 或 B），是被映射过来的"，不是"它坏了"。
 */
export function parseEventLine(raw) {
  let row = raw
  if (typeof raw === 'string') {
    const text = raw.trim()
    if (!text) return { ok: false, event: null, legacy: true, error: '事件行是空字符串' }
    try {
      row = JSON.parse(text)
    } catch (error) {
      return { ok: false, event: null, legacy: true, error: `事件行不是合法 JSON：${messageOf(error)}` }
    }
  }
  if (!isPlainObject(row)) return { ok: false, event: null, legacy: true, error: '无法识别的事件行' }
  // ① 新信封：eventType + payload 同时在场（两个条件缺一不可，否则交给下面的旧行分支）。
  if (hasOwn(row, 'eventType') && isPlainObject(row.payload)) {
    return { ok: true, event: normalizeEvent(row), legacy: false, error: null }
  }
  // ② A 领域事件：靠 operationType 认。
  if (hasOwn(row, 'operationType')) return parseDomainRow(row)
  // ③ B 运行事件：靠 action 认。
  if (hasOwn(row, 'action')) return parseRuntimeRow(row)
  // ④ 什么都不是。
  return { ok: false, event: null, legacy: true, error: '无法识别的事件行' }
}

function parseDomainRow(row) {
  const operationType = textOf(row.operationType) || 'unknown'
  const ts = textOf(row.ts) || nowIso()
  const payload = {}
  for (const key of DOMAIN_PAYLOAD_KEYS) payload[key] = hasOwn(row, key) ? row[key] : null
  // kind 两套白名单冲突：统一成 7 值；认不出的落 'work'，并标明来源是领域侧。
  const rawKind = textOf(row.kind)
  payload.kind = UNIFIED_EVENT_KINDS.includes(rawKind) ? rawKind : 'work'
  payload.kindSource = 'domain'
  return {
    ok: true,
    legacy: true,
    error: null,
    event: envelopeOf({
      eventId: newEventId(),
      eventVersion: 0,
      eventType: DOMAIN_EVENT_TYPE[operationType] || `post.${operationType}`,
      // 旧行只有一个 ts：事情发生的时间就是记下来的时间（不是"合并字段"，是旧行没区分）。
      occurredAt: ts,
      recordedAt: ts,
      operationId: textOf(row.operationId) || null,
      actor: {
        sessionId: rawOrNull(row.actorSessionId),
        authority: rawOrNull(row.asAuthority),
        method: null,
      },
      payload,
    }),
  }
}

function parseRuntimeRow(row) {
  const kind = textOf(row.kind)
  const action = textOf(row.action) || 'unknown'
  const ts = textOf(row.ts) || nowIso()
  const prefix = RUNTIME_PREFIX[kind] || 'runtime'
  const payload = {
    v: hasOwn(row, 'v') ? row.v : null,
    ts,
    kind: UNIFIED_EVENT_KINDS.includes(kind) ? kind : 'work',
    action,
    sessionId: rawOrNull(row.sessionId),
    duty: rawOrNull(row.duty),
    target: rawOrNull(row.target),
    outcome: rawOrNull(row.outcome),
    wrote: hasOwn(row, 'wrote') ? row.wrote : null,
    traceId: rawOrNull(row.traceId),
  }
  if (isPlainObject(row.detail)) payload.detail = { ...row.detail }
  payload.kindSource = 'runtime'
  return {
    ok: true,
    legacy: true,
    error: null,
    event: envelopeOf({
      eventId: newEventId(),
      eventVersion: 0,
      eventType: `${prefix}.${action}`,
      occurredAt: ts,
      recordedAt: ts,
      operationId: null,
      actor: {
        sessionId: rawOrNull(row.sessionId),
        authority: rawOrNull(row.duty),
        method: null,
      },
      payload,
    }),
  }
}

/**
 * 把任何东西**补全成信封**（幂等：已规范的再跑两次结果深度相等）。
 *
 * 注意：对**旧行对象**调用时会经 parseEventLine 映射出 eventId（每次调用 id 不同），
 * 所以读侧应先 parse 再 normalize；本函数对已解析事件是稳定幂等的。
 */
export function normalizeEvent(event) {
  const src = isPlainObject(event) ? event : {}
  // 旧行（没有 eventType）先交给解析器映射，保证 normalize 也是"什么都能吃"。
  if (!hasOwn(src, 'eventType') && (hasOwn(src, 'operationType') || hasOwn(src, 'action'))) {
    const parsed = parseEventLine(src)
    if (parsed.ok) return parsed.event
  }
  const occurredAt = textOf(src.occurredAt) || textOf(src.recordedAt) || nowIso()
  // 缺 recordedAt 时用 occurredAt 兜底（旧行本来就不区分）；不填 now，否则每次读都变、就不幂等了。
  const recordedAt = textOf(src.recordedAt) || occurredAt
  return envelopeOf({
    eventId: textOf(src.eventId) || newEventId(),
    eventVersion: versionOf(src),
    eventType: textOf(src.eventType) || 'unknown',
    occurredAt,
    recordedAt,
    operationId: textOf(src.operationId) || null,
    actor: normalizeActor(src.actor),
    payload: isPlainObject(src.payload) ? { ...src.payload } : {},
  })
}

/**
 * 三分类：`'domain' | 'runtime' | 'unknown'`。
 *
 * 判据顺序：payload.kindSource（旧行映射时打的标）→ eventType 前缀（新信封）。
 * 不认识的域一律 unknown，**不猜**。
 */
export function classifyEvent(event) {
  const src = isPlainObject(event) ? event : {}
  const payload = isPlainObject(src.payload) ? src.payload : {}
  if (payload.kindSource === 'domain') return 'domain'
  if (payload.kindSource === 'runtime') return 'runtime'
  const type = textOf(src.eventType)
  // 还没 parse 的旧行也照样能分类：判据与 parseEventLine 完全一致（不猜）。
  if (!type) {
    if (hasOwn(src, 'operationType')) return 'domain'
    if (hasOwn(src, 'action')) return 'runtime'
    return 'unknown'
  }
  const dot = type.indexOf('.')
  const head = dot === -1 ? type : type.slice(0, dot)
  if (head === 'post') return 'domain'
  if (['session', 'command', 'gui', 'message', 'work', 'runtime'].includes(head)) return 'runtime'
  return 'unknown'
}

/**
 * 给告示板（`lib/core/board.js` 的"最近事件"）用的摘要器：**按 eventType 取意**。
 *
 * 为什么需要它：board 今天按 `operationType` 取字段，运行事件根本没有这个字段
 * ⇒ 实测 `board.json` 里 11/12 行是 null。本函数只从 payload 的
 * postId / postName / newOwner / previousOwner / action / outcome 取词，
 * 拼一句中文；**任何字段缺失都用中文占位词**，绝不把 `null` 写进 summary。
 *
 * @returns {{eventType:string, ts:string|null, actorSessionId:string|null, postId:string|null, summary:string}}
 */
export function summarizeEvent(event) {
  const src = isPlainObject(event) ? event : {}
  const payload = isPlainObject(src.payload) ? src.payload : {}
  const eventType = textOf(src.eventType) || 'unknown'
  const ts = textOf(src.occurredAt) || textOf(src.recordedAt) || textOf(payload.ts) || null
  const actor = isPlainObject(src.actor) ? src.actor : {}
  const actorSessionId =
    textOf(actor.sessionId) || textOf(payload.sessionId) || textOf(payload.actorSessionId) || null
  const postId = textOf(payload.postId) || null
  return { eventType, ts, actorSessionId, postId, summary: summaryText(eventType, payload, actorSessionId, postId) }
}

function summaryText(eventType, payload, actorSessionId, postId) {
  const who = actorSessionId || '未知会话'
  const post = postId || textOf(payload.postName) || '某个岗位'
  const from = textOf(payload.previousOwner) || '原先无人'
  const to = textOf(payload.newOwner) || '无人'
  const action = textOf(payload.action) || textOf(payload.operationType) || '未命名动作'
  const outcome = textOf(payload.outcome) || textOf(payload.result) || ''
  const suffix = outcome ? `（${outcome}）` : ''
  const target = textOf(payload.target) || textOf(payload.duty) || '未注明目标'

  switch (eventType) {
    case 'post.opened':
      return `岗位 ${post} 开岗${suffix}`
    case 'post.claimed':
      return `岗位 ${post} 被 ${to === '无人' ? who : to} 认领`
    case 'post.handed':
      return `岗位 ${post} 交给了 ${to}（原负责人 ${from}）`
    case 'post.released':
      return `岗位 ${post} 由 ${from} 交出，现在空着`
    case 'post.terminated':
      return `岗位 ${post} 已终结${suffix}`
    case 'post.handoff-begun':
      return `岗位 ${post} 开始交接：${from} → ${to}`
    case 'post.handoff-withdrawn':
      return `岗位 ${post} 撤回了交接，仍由 ${from} 持有`
    case 'session.started':
      return `会话 ${actorSessionId || '未知会话'} 上线`
    case 'session.retired':
      return `会话 ${actorSessionId || '未知会话'} 退役`
    case 'command.invoked':
      return `命令 ${action} 被 ${who} 调用${suffix}`
    case 'gui.opened':
      return `${who} 打开了界面对象 ${target}`
    case 'message.delivered':
      return `消息投给了 ${target}${suffix}`
    case 'message.failed':
      return `消息投递失败：目标 ${target}${suffix}`
    case 'work.noted':
      return `${who} 记下一笔工作：${action}${suffix}`
    default:
      break
  }
  if (eventType.startsWith('post.')) return `岗位 ${post} 发生 ${eventType.slice(5)} 事件${suffix}`
  if (eventType.startsWith('session.')) return `会话 ${who} 发生 ${eventType.slice(8)} 事件${suffix}`
  if (eventType.startsWith('command.')) return `命令 ${action} 被 ${who} 调用${suffix}`
  if (eventType.startsWith('gui.')) return `${who} 打开界面对象 ${target}${suffix}`
  if (eventType.startsWith('message.')) return `消息事件 ${eventType.slice(8)}：${target}${suffix}`
  if (eventType.startsWith('work.')) return `${who} 记录工作 ${eventType.slice(5)}${suffix}`
  return `事件 ${eventType} 由 ${who} 记录${suffix}`
}
