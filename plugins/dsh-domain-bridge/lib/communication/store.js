/**
 * 通信核心 · 持久化与业务逻辑（SQLite / WAL，本机单文件）
 *
 * 本文件是**权威服务实现**，契约见 COMMUNICATION-CONTRACT.md v0.1 与
 * COMMUNICATION-INTEGRATION-DECISIONS.md。消息闭环：
 *   身份/层级路由 → 消息与投递作业落库 → 适配器发现目标会话领取（claim）→ 开始投递（start）
 *   → 回执收敛（finish / report）→ 接收方显式确认（ack）。
 *
 * 与旧原型的关键差异（p7 §16.4 的 P0 缺口）：
 *   · G1 claim 必须匹配**解析后的目标会话**（worker/instance/lease 只是第二道锁），任意会话领不走别人的作业；
 *   · G2 发送者必须有当前任职（无岗一律 `no-post`），身份只来自适配器登记的会话；
 *   · G3 项目层/体系层/跨项目/星形会话地址全部在核心裁决（access.js），越界零写盘；
 *   · G4 新负责人可读岗位地址消息历史（`message.list box=history`），会话私聊仍只归原会话；
 *   · G6 `start` 返回租约与 attemptId，`finish` 用同一租约收敛，`report` 在租约结束后仍可凭证据推进；
 *   · G9 `accepted` 与 `delivered` 分开记：宿主证据只由适配器回填，核心不替它声明。
 *
 * 崩溃语义（契约 §8.2 / §9.4）：
 *   `claimed` 超时 → 回 `queued`（未交给宿主，可安全重试）；
 *   `submitting` 超时 → `uncertain`（宿主可能已经收下，**绝不自动重投**）。
 */

import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

import { accessOf, addressOf, authorizeTarget, canMessage, DEFAULT_TOPOLOGY, handoffPeers, identityArgumentsOf, mainPostOf, senderPostOf, TOPOLOGIES } from './access.js'
import { expectedHostMessageId, requireDeliveryEvidence } from './delivery-evidence.js'
import { fail, isCommError } from './errors.js'
import { WORK_EVENT_DISCLOSURE_FIELDS, workEventDisclosureInput } from './event-disclosures.js'
import { eventQueryOf } from './event-query.js'
import { readLedger, sessionContextOf, tenureOf } from './ledger.js'
import { createManagementQuery } from './management.js'
import { queryPostEvents } from './post-events.js'
import { createSendConfirmation, SEND_CONFIRMATION_SCHEMA } from './send-confirmation.js'
import { createTopologySettings, TOPOLOGY_SETTINGS_SCHEMA } from './topology-settings.js'
import { createApprovalSettings, APPROVAL_SETTINGS_SCHEMA } from './approval-settings.js'
import { createUserActivity, USER_ACTIVITY_SCHEMA } from './user-activity.js'
import { queryWorkEventFeed } from './work-event-feed.js'
import { createTaskDependencies, TASK_DEPENDENCY_SCHEMA } from './task-dependencies.js'
import { digestOf, requireText, stableId, textOf } from './util.js'
import { HOOK_EVENT_TYPES, workEventInput } from './work-events.js'
import { createWorkEventTrace, WORK_EVENT_TRACE_SCHEMA } from './work-event-trace.js'

export const CORE_VERSION = '0.1.0'
export const DEFAULT_LEASE_MS = 30_000
export const DEFAULT_RETRY_MS = 2_000
export const DEFAULT_INSTANCE_ACTIVE_MS = 30_000
export const DEFAULT_REQUEST_TTL_MS = 5 * 60_000
export const MAX_REQUEST_QUESTIONS = 5
export const MAX_QUESTION_TEXT = 2_000
export const MAX_QUESTION_DETAIL = 4_000
export const MAX_QUESTION_HEADER = 200
export const MAX_QUESTION_OPTIONS = 20
export const MAX_OPTION_LABEL = 200
export const MAX_OPTION_DESCRIPTION = 1_000
export const MAX_ANSWER_CUSTOM = 2_000
export const MAX_TEXT = 32_000
export const POLICIES = ['queue', 'wake', 'inject', 'steer', 'auto']
export const INTENTS = ['task', 'context', 'correct', 'question', 'notice']
export const FINISH_STATES = ['queued', 'delivered', 'visible', 'failed', 'uncertain']
export const REPORT_STATES = ['delivered', 'visible', 'failed', 'uncertain']
const RECEIPT_EVIDENCE = new Set(['host-call', 'inbox-tool', 'session-log', 'restart-reconcile', 'agent-ack'])
/** 已能证明“宿主接受了这条消息”的状态（低于它的状态不向旧任泄露正文）。 */
const DELIVERED_STATES = ['delivered', 'visible', 'acknowledged']
/** 消息记录状态；`failed`/`cancelled` 单独处理，不参与单调递增比较。 */
const MESSAGE_RANK = { accepted: 0, delivered: 1, visible: 2, acknowledged: 3 }
const TERMINAL_MESSAGE = ['failed', 'cancelled']
/** `finish` 的合法转移（`report` 另有更宽的同向集合，见 REPORT_FROM）。 */
const FINISH_FROM = {
  queued: [],
  claimed: ['queued', 'failed'],
  submitting: ['delivered', 'visible', 'failed', 'uncertain'],
  uncertain: ['delivered', 'visible', 'failed'],
  delivered: ['visible'],
  visible: [],
  acknowledged: [],
  failed: [],
}
/**
 * `report` 不持租约，只接受“凭证据向前推进”：
 * 工具领取在有效租约内可以直接到 delivered。其他上报按投递阶段向前推进。
 */
const REPORT_FROM = {
  queued: ['failed'],
  claimed: ['delivered', 'failed'],
  submitting: ['delivered', 'visible', 'failed', 'uncertain'],
  uncertain: ['delivered', 'visible', 'failed'],
  delivered: ['visible'],
  visible: [],
  acknowledged: [],
  failed: [],
}

function parseJson(text, fallback = null) {
  if (!text) return fallback
  try {
    return JSON.parse(text)
  } catch {
    return fallback
  }
}

function iso(ms) {
  return Number.isFinite(Number(ms)) ? new Date(Number(ms)).toISOString() : null
}

function scopeOf(layer, project) {
  return project ? { layer, project } : { layer }
}

export function openCommunicationStore({
  databaseFile,
  stateDir,
  clock = Date.now,
  leaseMs = DEFAULT_LEASE_MS,
  retryMs = DEFAULT_RETRY_MS,
  instanceActiveMs = DEFAULT_INSTANCE_ACTIVE_MS,
  topology = DEFAULT_TOPOLOGY,
  meshProjects = [],
  hybridProjects = [],
  reconcileWindowMs = 10 * 60_000,
  requestTtlMs = DEFAULT_REQUEST_TTL_MS,
  hostIds = ['dsh'],
  warn = () => {},
} = {}) {
  if (!databaseFile) throw new Error('openCommunicationStore needs a databaseFile')
  if (!stateDir) throw new Error('openCommunicationStore needs a stateDir (岗位账本所在目录)')

  const now = () => Number(clock())
  const mesh = new Set(meshProjects.map((project) => String(project)))
  const hybrid = new Set(hybridProjects.map((project) => String(project)))
  if (!TOPOLOGIES.includes(topology)) throw new Error(`Unknown project topology: ${topology}`)
  if ([...hybrid].some((project) => mesh.has(project))) throw new Error('A project cannot be both mesh and hybrid')
  const db = new DatabaseSync(databaseFile)
  db.exec(`
    PRAGMA busy_timeout = 5000;
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
    CREATE TABLE IF NOT EXISTS instances (
      instance TEXT PRIMARY KEY, host TEXT, worker TEXT, generation TEXT,
      retired TEXT, registered INTEGER, last_seen INTEGER, lease_until INTEGER
    );
    CREATE TABLE IF NOT EXISTS sessions (
      session TEXT PRIMARY KEY, instance TEXT, generation TEXT, cwd TEXT,
      project TEXT, registered INTEGER, last_seen INTEGER
    );
    CREATE TABLE IF NOT EXISTS operations (
      principal TEXT, operation TEXT, operation_id TEXT, fingerprint TEXT, result TEXT, created INTEGER,
      PRIMARY KEY (principal, operation, operation_id)
    );
    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      scope_layer TEXT, scope_project TEXT,
      sender_session TEXT, sender_post TEXT,
      target_type TEXT, target_id TEXT,
      target_session TEXT, target_post TEXT, tenure TEXT,
      text TEXT, intent TEXT, policy TEXT, requested_policy TEXT,
      response_required INTEGER,
      correlation TEXT, reply_to TEXT, warnings TEXT,
      status TEXT, created INTEGER, updated INTEGER,
      op_principal TEXT, op_id TEXT
    );
    CREATE INDEX IF NOT EXISTS messages_inbox ON messages(target_session, created);
    CREATE INDEX IF NOT EXISTS messages_post ON messages(target_post, created);
    CREATE INDEX IF NOT EXISTS messages_sender ON messages(sender_session, created);
    CREATE INDEX IF NOT EXISTS messages_scope_created ON messages(scope_layer, scope_project, created DESC, id DESC);
    CREATE TABLE IF NOT EXISTS deliveries (
      id TEXT PRIMARY KEY,
      message_id TEXT, kind TEXT,
      scope_layer TEXT, scope_project TEXT,
      sender_session TEXT, sender_post TEXT,
      target_type TEXT, target_id TEXT,
      target_session TEXT, target_post TEXT, tenure TEXT,
      state TEXT, policy TEXT, requested_policy TEXT, intent TEXT,
      attempts INTEGER, created INTEGER, ready INTEGER, updated INTEGER,
      lease TEXT, until INTEGER, worker TEXT, instance TEXT, generation TEXT,
      attempt_id TEXT, attempt_at INTEGER, claim_source TEXT,
      hook_id TEXT,
      request_id TEXT,
      disclosure_id TEXT,
      wait_id TEXT,
      evidence TEXT, text TEXT, data TEXT
    );
    CREATE INDEX IF NOT EXISTS deliveries_state ON deliveries(state, ready, created);
    CREATE INDEX IF NOT EXISTS deliveries_session ON deliveries(target_session, state);
    CREATE INDEX IF NOT EXISTS deliveries_message ON deliveries(message_id, created);
    CREATE TABLE IF NOT EXISTS message_delivery_events (
      id INTEGER PRIMARY KEY,
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      state TEXT NOT NULL,
      recorded INTEGER NOT NULL,
      source TEXT NOT NULL,
      evidence_kind TEXT,
      control_details TEXT,
      delivery_method TEXT
    );
    CREATE INDEX IF NOT EXISTS message_delivery_events_order ON message_delivery_events(message_id, id);
    CREATE TABLE IF NOT EXISTS message_delivery_pauses (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
      paused INTEGER NOT NULL CHECK(paused IN (0, 1)),
      revision INTEGER NOT NULL,
      updated INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS message_body_revisions (
      message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
      revision INTEGER NOT NULL,
      previous_text TEXT NOT NULL,
      PRIMARY KEY (message_id, revision)
    );
    CREATE TABLE IF NOT EXISTS message_history_archives (
      message_id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE
    );
    CREATE TABLE IF NOT EXISTS cursors (post TEXT PRIMARY KEY, position INTEGER, signature TEXT);
    CREATE TABLE IF NOT EXISTS work_events (
      position INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      project TEXT NOT NULL,
      recorded INTEGER NOT NULL,
      envelope TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS work_events_day ON work_events(project, recorded);
    CREATE TABLE IF NOT EXISTS work_event_archives (
      event_id TEXT PRIMARY KEY,
      archived INTEGER NOT NULL,
      actor_id TEXT NOT NULL,
      operation_id TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS post_links (
      project TEXT NOT NULL,
      left_post TEXT NOT NULL,
      right_post TEXT NOT NULL,
      enabled INTEGER NOT NULL CHECK (enabled IN (0, 1)),
      updated INTEGER NOT NULL,
      PRIMARY KEY (left_post, right_post)
    );
    CREATE INDEX IF NOT EXISTS post_links_project ON post_links(project, enabled);
    CREATE TABLE IF NOT EXISTS work_event_disclosures (
      position INTEGER PRIMARY KEY,
      id TEXT NOT NULL UNIQUE,
      source_event_id TEXT NOT NULL REFERENCES work_events(id),
      source_project TEXT NOT NULL,
      recorded INTEGER NOT NULL,
      revoked INTEGER,
      envelope TEXT NOT NULL
    );
    CREATE UNIQUE INDEX IF NOT EXISTS work_event_disclosures_active_source
      ON work_event_disclosures(source_event_id) WHERE revoked IS NULL;
    CREATE INDEX IF NOT EXISTS work_event_disclosures_day ON work_event_disclosures(recorded);
    CREATE TABLE IF NOT EXISTS hooks (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      scope_layer TEXT NOT NULL DEFAULT 'project',
      disclosure_id TEXT,
      target_post TEXT NOT NULL,
      event_types TEXT NOT NULL,
      content TEXT NOT NULL,
      policy TEXT NOT NULL,
      status TEXT NOT NULL,
      created_by TEXT,
      created_tenure TEXT,
      created INTEGER,
      revoked_by TEXT,
      revoked_tenure TEXT,
      revoked INTEGER,
      revoke_operation TEXT
    );
    CREATE INDEX IF NOT EXISTS hooks_project ON hooks(project, status);
    CREATE INDEX IF NOT EXISTS hooks_target ON hooks(target_post, status);
    CREATE TABLE IF NOT EXISTS project_event_delivery_defaults (
      project TEXT PRIMARY KEY,
      policy TEXT NOT NULL CHECK (policy IN ('inject', 'wake')),
      updated INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS hook_history (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      hook_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor_session TEXT,
      actor_tenure TEXT,
      operation_id TEXT,
      at INTEGER NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS hook_history_hook ON hook_history(hook_id, id);
    CREATE TABLE IF NOT EXISTS requests (
      id TEXT PRIMARY KEY,
      project TEXT NOT NULL,
      source_post TEXT NOT NULL,
      source_session TEXT NOT NULL,
      source_instance TEXT NOT NULL,
      source_generation TEXT NOT NULL,
      target_post TEXT NOT NULL,
      questions TEXT NOT NULL,
      state TEXT NOT NULL,
      created INTEGER NOT NULL,
      expires INTEGER NOT NULL,
      answered INTEGER,
      answered_by TEXT,
      answered_tenure TEXT,
      answer TEXT,
      cancelled INTEGER,
      cancelled_by TEXT,
      cancelled_tenure TEXT,
      closed_reason TEXT,
      approval_kind TEXT,
      approval_context TEXT,
      host_call TEXT,
      source_tenure TEXT,
      consumed INTEGER
    );
    CREATE INDEX IF NOT EXISTS requests_project ON requests(project, state, expires);
    CREATE INDEX IF NOT EXISTS requests_source ON requests(source_session, created);
    CREATE TABLE IF NOT EXISTS request_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      request_id TEXT NOT NULL,
      action TEXT NOT NULL,
      actor_session TEXT,
      actor_tenure TEXT,
      operation_id TEXT,
      at INTEGER NOT NULL,
      detail TEXT
    );
    CREATE INDEX IF NOT EXISTS request_audit_request ON request_audit(request_id, id);
    ${TASK_DEPENDENCY_SCHEMA}
    ${SEND_CONFIRMATION_SCHEMA}
    ${TOPOLOGY_SETTINGS_SCHEMA}
    ${APPROVAL_SETTINGS_SCHEMA}
    ${USER_ACTIVITY_SCHEMA}
    ${WORK_EVENT_TRACE_SCHEMA}
  `)

  // 已有库先补列再建索引（否则启动即失败）。
  // 检查 + ALTER + 建索引放进同一个 BEGIN IMMEDIATE 事务：两个进程并发启动时只有一个改列，
  // 另一个等锁后看到列已存在，不会重复 ALTER。只加列、不改旧行。
  transaction(() => {
    const instanceColumns = db.prepare('PRAGMA table_info(instances)').all().map((row) => row.name)
    if (!instanceColumns.includes('lease_until')) db.exec('ALTER TABLE instances ADD COLUMN lease_until INTEGER')
    db.exec(`DROP INDEX IF EXISTS deliveries_star_forward;
      CREATE UNIQUE INDEX IF NOT EXISTS deliveries_active_star_forward ON deliveries(json_extract(data, '$.forwardOfMessageId'))
      WHERE kind='message' AND state NOT IN ('failed', 'cancelled') AND json_valid(data)
        AND json_extract(data, '$.forwardOfMessageId') IS NOT NULL`)
    db.prepare("INSERT OR IGNORE INTO meta(key, value) VALUES ('user-activity-epoch', ?)").run(randomUUID())
    const deliveryEventColumns = db.prepare('PRAGMA table_info(message_delivery_events)').all().map((row) => row.name)
    if (!deliveryEventColumns.includes('control_details')) db.exec('ALTER TABLE message_delivery_events ADD COLUMN control_details TEXT')
    if (!deliveryEventColumns.includes('delivery_method')) db.exec('ALTER TABLE message_delivery_events ADD COLUMN delivery_method TEXT')
    const columns = db.prepare('PRAGMA table_info(deliveries)').all().map((row) => row.name)
    if (!columns.includes('hook_id')) db.exec('ALTER TABLE deliveries ADD COLUMN hook_id TEXT')
    if (!columns.includes('request_id')) db.exec('ALTER TABLE deliveries ADD COLUMN request_id TEXT')
    if (!columns.includes('disclosure_id')) db.exec('ALTER TABLE deliveries ADD COLUMN disclosure_id TEXT')
    if (!columns.includes('wait_id')) db.exec('ALTER TABLE deliveries ADD COLUMN wait_id TEXT')
    const hookColumns = db.prepare('PRAGMA table_info(hooks)').all().map((row) => row.name)
    if (!hookColumns.includes('scope_layer')) db.exec("ALTER TABLE hooks ADD COLUMN scope_layer TEXT NOT NULL DEFAULT 'project'")
    if (!hookColumns.includes('disclosure_id')) db.exec('ALTER TABLE hooks ADD COLUMN disclosure_id TEXT')
    const requestColumns = db.prepare('PRAGMA table_info(requests)').all().map((row) => row.name)
    for (const [column, type] of Object.entries({
      approval_kind: 'TEXT', approval_context: 'TEXT', host_call: 'TEXT', source_tenure: 'TEXT', consumed: 'INTEGER',
    })) {
      if (!requestColumns.includes(column)) db.exec('ALTER TABLE requests ADD COLUMN ' + column + ' ' + type)
    }
    db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS request_host_call ON requests
      (source_instance, source_generation, source_session, approval_kind, host_call) WHERE approval_kind IS NOT NULL`)
    db.exec('CREATE INDEX IF NOT EXISTS deliveries_hook ON deliveries(hook_id, state)')
    db.exec('CREATE INDEX IF NOT EXISTS deliveries_request ON deliveries(request_id, state)')
    db.exec('CREATE INDEX IF NOT EXISTS deliveries_disclosure ON deliveries(disclosure_id, scope_layer, target_post, state)')
    db.exec('CREATE INDEX IF NOT EXISTS deliveries_wait ON deliveries(wait_id, state) WHERE wait_id IS NOT NULL')
    db.exec(`CREATE INDEX IF NOT EXISTS hooks_active_scope ON hooks(scope_layer, project, status) WHERE disclosure_id IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS hooks_active_forward ON hooks(disclosure_id, target_post)
      WHERE disclosure_id IS NOT NULL AND status='active'`)
  })

  const statements = new Map()
  function statement(sql) {
    if (!statements.has(sql)) statements.set(sql, db.prepare(sql))
    return statements.get(sql)
  }
  const one = (sql, ...args) => statement(sql).get(...args)
  const all = (sql, ...args) => statement(sql).all(...args)
  const run = (sql, ...args) => statement(sql).run(...args)

  function transaction(callback, { write = true } = {}) {
    let begun = false
    try {
      db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
      begun = true
      const result = callback()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        if (begun) db.exec('ROLLBACK')
      } catch {
        /* 回滚失败不掩盖原错误 */
      }
      if (error?.code === 'ERR_SQLITE_ERROR' && (error.errcode & 255) === 5) {
        fail('database-busy', 503, '通信数据库正忙，请沿用原操作号重试', { zeroWrite: true })
      }
      throw error
    }
  }

  const snapshot = () => readLedger(stateDir)
  const approvalSettings = createApprovalSettings({ one, run, snapshot })
  const topologySettings = createTopologySettings({ one, run, now, snapshot, deployedDefault: topology,
    deployedOverride: (project) => hybrid.has(project) ? 'hybrid' : mesh.has(project) ? 'mesh' : null })
  const topologyOf = topologySettings.modeOf
  const activity = createUserActivity({ one, all, run, readScope: userMessageScope, canManage: canManageDelivery })

  function postsLinked(first, second) {
    const [left, right] = [first, second].sort()
    return Boolean(one('SELECT 1 AS active FROM post_links WHERE left_post=? AND right_post=? AND enabled=1', left, right))
  }

  function knownProject(sessionId) {
    const row = one('SELECT project FROM sessions WHERE session = ?', sessionId)
    return row?.project || null
  }

  function touchInstance(instance) {
    // 普通调用只续活，**绝不改写注册代次**：代次只能由 adapter.register 声明（重启对账的唯一入口）。
    run('UPDATE instances SET last_seen = ? WHERE instance = ?', now(), instance)
  }

  function touchSession(sessionId) {
    run('UPDATE sessions SET last_seen = ? WHERE session = ?', now(), sessionId)
  }

  /** session 主体：会话必须由某个已登记实例代表（身份只来自适配器，不来自请求体）。 */
  function requireSessionActor(actor, { touch = true } = {}) {
    if (actor.type !== 'session') fail('invalid-principal', 401, '该操作只接受会话主体')
    if (hostIds.length && !hostIds.includes(actor.hostId)) fail('host-not-allowed', 403, `不认识的宿主：${actor.hostId}`)
    const row = one('SELECT * FROM sessions WHERE session = ?', actor.id)
    if (!row) {
      fail('session-not-registered', 403, '会话尚未向通信服务登记', {
        hint: '适配器必须先调用 adapter.register，核心不接受请求体自报的会话身份',
      })
    }
    if (actor.instance && row.instance && row.instance !== actor.instance) {
      fail('session-instance-mismatch', 403, '该会话登记在另一个适配器实例上')
    }
    const instance = one('SELECT * FROM instances WHERE instance = ?', row.instance || actor.instance)
    if (!instance) fail('instance-not-registered', 403, '适配器实例未登记')
    // 会话操作同样按代次隔离：旧适配器进程不能在实例重启后继续用旧代次发/查/确认。
    requireGeneration(instance, actor)
    if (textOf(row.generation) !== textOf(actor.generation)) {
      fail('stale-session-generation', 409, '该会话没有在当前适配器代次重新登记', {
        hint: '适配器重启后要对每个会话重新 adapter.register；旧代次的会话操作会被拒绝',
        details: { sessionGeneration: textOf(row.generation) || null, presented: textOf(actor.generation) || null },
      })
    }
    if (touch) {
      touchInstance(instance.instance)
      touchSession(actor.id)
    }
    return { row, instance }
  }

  /** 投递类操作必须来自**当前注册代次**；旧代次只能走 delivery.reconcile。 */
  function requireGeneration(instanceRow, actor) {
    const current = textOf(instanceRow.generation)
    const presented = textOf(actor.generation)
    if (!current || presented !== current) {
      fail('generation-mismatch', 409, '调用代次与该实例当前注册代次不一致', {
        hint: 'DSH 适配器重启后先取得实例租约；未完成的旧代次作业用 delivery.reconcile 收口',
        details: { current, presented: presented || null },
      })
    }
    if (instanceRow.lease_until != null && Number(instanceRow.lease_until) <= now()) {
      fail('instance-lease-inactive', 409, '适配器实例租约已结束，请先重新取得当前代次的实例租约')
    }
  }

  function requireWorker(instanceRow, worker) {
    const registered = textOf(instanceRow.worker) || 'dsh'
    if (worker !== registered) {
      fail('worker-mismatch', 403, `worker 与该实例登记值不一致（登记为 ${registered}）`)
    }
  }

  /** service 主体：投递类操作（claim/start/finish/report/reconcile）。 */
  function requireServiceActor(actor, input) {
    if (actor.type !== 'service') fail('service-actor-required', 403, '投递类操作只接受 service 主体')
    if (hostIds.length && !hostIds.includes(actor.hostId)) fail('host-not-allowed', 403, `不认识的宿主：${actor.hostId}`)
    const instance = requireText(input?.instance, 'instance', 128)
    if (actor.instance && actor.instance !== instance) {
      fail('actor-instance-mismatch', 403, 'actor.host.instance 与请求的 instance 不一致')
    }
    const row = one('SELECT * FROM instances WHERE instance = ?', instance)
    if (!row) fail('instance-not-registered', 403, `适配器实例未登记：${instance}`)
    touchInstance(instance)
    const worker = textOf(input?.worker) || textOf(row.worker) || 'dsh'
    requireWorker(row, worker)
    return { instance, row, worker, generation: actor.generation }
  }

  // ───────────────────────────── 适配器登记

  function instanceLease(actor, release = false, adoptJournal = false) {
    if (actor.type !== 'service') fail('service-actor-required', 403, '实例租约只接受 service 主体')
    if (hostIds.length && !hostIds.includes(actor.hostId)) fail('host-not-allowed', 403)
    const instance = requireText(actor.instance, 'host.instance', 128)
    const generation = requireText(actor.generation, 'generation', 128)
    const stamp = now()
    const current = one('SELECT * FROM instances WHERE instance=?', instance)
    if (current && current.host !== actor.hostId) fail('actor-instance-mismatch', 403)
    if (release) {
      const changed = run('UPDATE instances SET lease_until=-1 WHERE instance=? AND generation=? AND lease_until>=0', instance, generation)
      return { ok: true, released: Boolean(changed.changes) }
    }
    const retired = parseJson(current?.retired, []) || []
    const same = current?.generation === generation
    if (retired.includes(generation) || (same && current.lease_until === -1)) fail('stale-generation', 409)
    const previousUntil = current?.lease_until ?? (Number(current?.last_seen) + instanceActiveMs)
    if (current && !same && previousUntil > stamp) {
      fail('instance-already-active', 409, '另一个宿主进程仍持有该通信实例', { details: { expiresAt: iso(previousUntil) } })
    }
    const until = stamp + instanceActiveMs
    if (same) {
      run('UPDATE instances SET lease_until=?, last_seen=? WHERE instance=?', until, stamp, instance)
    } else {
      if (current?.generation) retired.push(current.generation)
      run(`INSERT INTO instances(instance,host,worker,generation,retired,registered,last_seen,lease_until) VALUES (?,?,?,?,?,?,?,?)
           ON CONFLICT(instance) DO UPDATE SET generation=excluded.generation, retired=excluded.retired,
             registered=excluded.registered, last_seen=excluded.last_seen, lease_until=excluded.lease_until`,
      instance, actor.hostId, current?.worker || 'dsh', generation, JSON.stringify(retired), stamp, stamp, until)
    }
    return { ok: true, instance, generation, leaseMs: instanceActiveMs, expiresAt: iso(until), ...(adoptJournal ? { retired } : {}) }
  }

  function register(actor, input) {
    if (actor.type !== 'session') fail('invalid-principal', 401, 'adapter.register 只接受会话主体')
    if (hostIds.length && !hostIds.includes(actor.hostId)) fail('host-not-allowed', 403, `不认识的宿主：${actor.hostId}`)
    const session = requireText(input?.session, 'session', 200)
    if (session !== actor.id) fail('identity-mismatch', 403, '登记会话与 actor 身份不一致（身份只来自适配器）')
    const instance = requireText(actor.instance, 'host.instance', 128)
    const generation = textOf(actor.generation)
    if (!generation) {
      fail('generation-missing', 400, 'adapter.register 必须带实例代次（generation）', {
        hint: '代次用于隔离适配器重启前后的调用；没有代次无法登记',
      })
    }
    const stamp = now()
    const previousInstance = one('SELECT * FROM instances WHERE instance = ?', instance)
    if (previousInstance?.lease_until != null) {
      requireGeneration(previousInstance, actor)
      touchInstance(instance)
    } else if (!previousInstance) {
      run('INSERT INTO instances (instance, host, worker, generation, retired, registered, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)',
        instance, actor.hostId || 'dsh', 'dsh', generation, '[]', stamp, stamp)
    } else {
      const currentGeneration = textOf(previousInstance.generation)
      const retired = parseJson(previousInstance.retired, []) || []
      if (generation === currentGeneration) {
        // 同代次重复登记只续活，不刷新对账窗口。
        run('UPDATE instances SET host=?, worker=?, last_seen=? WHERE instance=?',
          actor.hostId || previousInstance.host || 'dsh',
          textOf(previousInstance.worker) || 'dsh',
          stamp,
          instance)
      } else if (retired.includes(generation)) {
        // 已被取代的旧代次不能重新登记后“复活”并取代新代次。
        fail('stale-generation', 409, '这个实例代次已经被更新的代次取代，不能重新登记', {
          hint: '旧适配器进程应退出；只有最新代次能代表该实例。重复登记请带当前代次',
          details: { current: currentGeneration || null, presented: generation, retired: retired.slice(-5) },
        })
      } else {
        const nextRetired = [...retired, currentGeneration].filter(Boolean)
        run('UPDATE instances SET host=?, worker=?, generation=?, retired=?, registered=?, last_seen=? WHERE instance=?',
          actor.hostId || previousInstance.host || 'dsh',
          textOf(previousInstance.worker) || 'dsh',
          generation,
          JSON.stringify(nextRetired),
          stamp,
          stamp,
          instance)
      }
    }

    // 业务上下文：账本坏了也允许登记（登记是服务内部写，不是协作写），只把上下文留空。
    let context = null
    try {
      context = sessionContextOf(snapshot(), session)
    } catch (error) {
      warn(`adapter.register 读账本失败（允许登记，上下文留空）：${error?.reason || error?.message || error}`)
    }
    const previous = one('SELECT * FROM sessions WHERE session = ?', session)
    if (previous && previous.instance !== instance) {
      const owner = one('SELECT generation, lease_until FROM instances WHERE instance=?', previous.instance)
      const active = owner?.lease_until == null
        ? Number(previous.last_seen) > stamp - instanceActiveMs
        : owner.generation === previous.generation && owner.lease_until > stamp
      if (active) {
        fail('session-already-managed', 409, '该会话正由另一个活跃适配器实例管理', {
          hint: '等旧实例退出或租约到期后重试',
        })
      }
    }
    run(`INSERT INTO sessions (session, instance, generation, cwd, project, registered, last_seen)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(session) DO UPDATE SET instance=excluded.instance, generation=excluded.generation,
           cwd=excluded.cwd, project=COALESCE(excluded.project, sessions.project), last_seen=excluded.last_seen`,
    session, instance, actor.generation, textOf(input?.cwd).slice(0, 1_000), context?.project ?? null, now(), now())

    return {
      ok: true,
      instance,
      generation: actor.generation || null,
      session,
      context: context
        ? {
            postId: context.postId,
            project: context.project,
            name: context.name,
            layer: context.layer,
            tenure: context.tenure,
            posts: context.posts,
          }
        : null,
      note: '登记只证明“这个实例代表这个会话”；权限仍由每次写操作时的账本任职判定。',
    }
  }

  function unregister(actor, input) {
    requireSessionActor(actor)
    snapshot()
    const session = requireText(input?.session, 'session', 200)
    if (session !== actor.id) fail('identity-mismatch', 403)
    const changes = run('DELETE FROM sessions WHERE session = ? AND instance = ?', session, actor.instance).changes
    return { ok: true, unregistered: Boolean(changes) }
  }

  // ───────────────────────────── 发送

  const sendConfirmation = createSendConfirmation({ one, all, run, now, submit: confirmPreparedSend, validate: preparedSendRoute,
    onChange: (scope, recorded, messageId, state) => activity.append(scope, recorded, { type: 'message.changed', messageId, state }) })

  function publicSendReceipt(receipt) {
    if (receipt.scope?.layer !== 'system' || receipt.resolvedTarget?.type !== 'post') return receipt
    return { ...receipt, resolvedTarget: { type: 'post', postId: receipt.resolvedTarget.postId } }
  }

  function messageText(value) {
    const text = textOf(value)
    if (!text) fail('empty-text', 400, '消息正文不能为空')
    if (text.length > MAX_TEXT) fail('text-too-long', 400, `消息正文超过 ${MAX_TEXT} 字符`)
    return text
  }

  function sendRoute(book, access, authorized) {
    const { scope, target: resolved, routing } = authorized
    const senderPost = Object.hasOwn(authorized, 'senderPostId') ? authorized.senderPostId : senderPostOf(access, scope)
    const post = book.byId.get(senderPost)
    const peer = senderPost ? null : handoffPeers(book, access.sessionId, topologyOf).find((entry) => entry.sessionId === resolved.sessionId)
    return {
      scope, resolved, routing, senderPost, sourceProject: post?.layer === 'system' ? null : post?.project ?? scope.project ?? null,
      tenure: tenureOf(post ?? peer?.post), handoffPost: peer?.post.postId ?? null,
    }
  }

  function authorizeSend(book, access, target) {
    return authorizeTarget({ book, access, target, topologyOf, knownProject, postsLinked })
  }

  function verifyForward(book, access, route, messageId) {
    if (!messageId) return
    const main = route.scope.layer === 'project' ? mainPostOf(book, route.scope.project) : null
    if (main?.ownerSessionId !== access.sessionId || main.postId !== route.senderPost || route.routing) {
      fail('forward-requires-project-main', 403, '只有接收该转投请求的项目主岗现任可以转投')
    }
    const parent = deliveryOfMessage(messageId)
    const original = parent && parseJson(parent.data, {})?.routing
    if (original?.mode !== 'via-project-main' || parent.scope_project !== main.project || parent.target_post !== main.postId ||
        !DELIVERED_STATES.includes(parent.state)) {
      fail('routed-message-not-found', 404, '当前主岗尚未收到该转投请求')
    }
    const { intendedTarget } = original
    if (route.resolved.type !== intendedTarget.type || route.resolved.id !== intendedTarget.id ||
        (intendedTarget.type === 'session' && route.resolved.postId !== intendedTarget.postId)) {
      fail('forward-target-changed', 409, '原指定目标已变化，不能沿用该转投请求')
    }
    const forwarded = one(`SELECT message_id, state FROM deliveries WHERE kind='message'
      AND state NOT IN ('failed', 'cancelled') AND json_valid(data) AND json_extract(data, '$.forwardOfMessageId')=?`, messageId)
    if (forwarded) {
      fail('routed-message-already-forwarded', 409, '该请求已有一条生效的转投消息', {
        details: { forwardedMessageId: forwarded.message_id, state: forwarded.state },
      })
    }
  }

  function messageLedger(actor) {
    const book = snapshot()
    if (actor.postAssignment !== undefined) {
      const post = book.byId.get(actor.postAssignment?.postId)
      const tenure = actor.postAssignment?.tenure
      if (!post || post.terminatedAt || post.ownerSessionId !== actor.id || typeof tenure !== 'string' || !tenure ||
          tenureOf(post) !== tenure || post.meta?.codexRelay?.operationId !== tenure) {
        fail('codex-assignment-changed', 409, 'Codex 岗位任期已变化')
      }
    }
    return book
  }

  function send(actor, input) {
    requireSessionActor(actor)
    const book = messageLedger(actor)
    const access = accessOf(book, actor.id)
    const target = addressOf(input?.target)
    const handoff = access.posts.length ? null : authorizeSend(book, access, target)

    const text = messageText(input?.text)
    const intent = textOf(input?.intent).toLowerCase() || 'task'
    if (!INTENTS.includes(intent)) fail('invalid-intent', 400, `不认识的 intent：${intent}`, { zeroWrite: true })
    const policy = textOf(input?.delivery?.policy || input?.policy).toLowerCase() || 'queue'
    if (!POLICIES.includes(policy)) fail('invalid-policy', 400, `不认识的投递策略：${policy}`, { zeroWrite: true })
    if (policy === 'steer' && intent !== 'correct') {
      fail('steer-requires-correct', 400, 'steer 只允许用于 intent=correct 的纠偏', { zeroWrite: true })
    }
    const operationId = requireText(input?.operationId, 'operationId', 200)
    const replyTo = input?.replyTo ? textOf(input.replyTo).slice(0, 256) : null
    const correlationId = input?.correlationId ? textOf(input.correlationId).slice(0, 256) : null
    const responseRequired = input?.delivery?.responseRequired === true || input?.responseRequired === true
    const forwardOfMessageId = input?.forwardOfMessageId
    if (forwardOfMessageId !== undefined && (typeof forwardOfMessageId !== 'string' || !/^msg_[a-f0-9]{24}$/.test(forwardOfMessageId))) {
      fail('invalid-forward-message-id', 400, '请指定需要转投的消息 ID')
    }

    const principalKey = `session:${actor.id}`
    const fields = { target, text, intent, policy, responseRequired, correlationId, replyTo, forwardOfMessageId }
    const fingerprint = digestOf(fields)
    const existing = one('SELECT * FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principalKey, 'message.send', operationId)
    if (existing) {
      const equivalentTargets = [input.target]
      if (addressOf(target.id).type === target.type) equivalentTargets.push(target.id)
      if (existing.fingerprint !== fingerprint && !equivalentTargets.some((legacyTarget) =>
        existing.fingerprint === digestOf({ ...fields, target: legacyTarget }))) {
        fail('operation-conflict', 409, '同一 operationId 携带了不同载荷', {
          hint: '重试请沿用原载荷；内容不同请换新的 operationId',
        })
      }
      const replayed = parseJson(existing.result, {})
      const decision = replayed.status === 'pending-confirmation' ? sendConfirmation.receipt(replayed.messageId) : null
      return publicSendReceipt({ ...replayed, ...decision, replayed: true })
    }

    const route = sendRoute(book, access, handoff ?? authorizeSend(book, access, target))
    const { scope, senderPost, sourceProject, tenure, handoffPost, routing } = route
    verifyForward(book, access, route, forwardOfMessageId)
    const messageId = stableId('msg_', [scope.layer, scope.project ?? 'system', actor.id, operationId])
    const warnings = identityArgumentsOf(input).length ? ['identity-argument-ignored'] : []
    const payload = {
      messageId, sessionId: actor.id, target, operationId, scope, senderPost, sourceProject, tenure, handoffPost,
      principalKey, text, intent, policy, responseRequired, correlationId, replyTo, warnings, routing, forwardOfMessageId,
    }
    const confirmation = sendConfirmation.effective(sourceProject, actor.id)
    let result
    if (confirmation.mode === 'confirm') {
      sendConfirmation.hold(payload)
      result = publicSendReceipt({
        ok: true, messageId, operationId, replayed: false, status: 'pending-confirmation', scope,
        resolvedTarget: payload.target.type === 'post' ? { type: 'post', postId: payload.target.id } : { type: 'session', sessionId: payload.target.id },
        confirmation: { mode: confirmation.mode, inheritedFrom: confirmation.inheritedFrom },
        ...(routing ? { routing } : {}), ...(forwardOfMessageId ? { forwardOfMessageId } : {}),
        deliveryId: null, delivery: null, warnings, createdAt: iso(now()),
        note: '等待用户确认发送，尚未创建投递作业。',
      })
    } else {
      result = enqueueMessage(payload, route)
    }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principalKey, 'message.send', operationId, fingerprint, JSON.stringify(result), now())
    return result
  }

  function preparedSendRoute(payload) {
    const book = snapshot()
    const access = accessOf(book, payload.sessionId)
    const route = sendRoute(book, access, authorizeSend(book, access, payload.target))
    if (route.senderPost !== payload.senderPost || route.sourceProject !== payload.sourceProject ||
        route.tenure !== payload.tenure || route.handoffPost !== payload.handoffPost) {
      fail('message-draft-source-stale', 409, '草稿的发送身份或任期已变化，请重新提交')
    }
    if (route.scope.layer !== payload.scope.layer || route.scope.project !== payload.scope.project ||
        digestOf(route.routing) !== digestOf(payload.routing)) {
      fail('message-draft-route-changed', 409, '草稿的通信路由已变化，请拒绝旧草稿后重新发送')
    }
    verifyForward(book, access, route, payload.forwardOfMessageId)
    return route
  }

  function confirmPreparedSend(payload) {
    return enqueueMessage(payload, preparedSendRoute(payload))
  }

  function enqueueMessage(payload, { resolved, routing }) {
    const { messageId, operationId, scope, senderPost, sessionId, principalKey, text, intent, policy: requestedPolicy,
      responseRequired, correlationId, replyTo, warnings, forwardOfMessageId } = payload
    const policy = routing && requestedPolicy !== 'wake' ? 'queue' : requestedPolicy
    const routeData = routing ? { routing: { ...routing, requestedPolicy } } : forwardOfMessageId ? { forwardOfMessageId } : null
    const deliveryId = stableId('dly_', [messageId])
    // 只有“岗位地址”消息才带 target_post；会话地址消息归会话私有，不进入岗位历史（契约 §14.3）。
    const targetPost = resolved.type === 'post' ? resolved.postId : null
    const targetTenure = resolved.type === 'post' ? resolved.tenure : null
    const created = now()

    run(`INSERT INTO messages (id, scope_layer, scope_project, sender_session, sender_post, target_type, target_id,
           target_session, target_post, tenure, text, intent, policy, requested_policy, response_required,
           correlation, reply_to, warnings, status, created, updated, op_principal, op_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?, ?, ?)`,
    messageId, scope.layer, scope.project ?? null, sessionId, senderPost, resolved.type, resolved.id,
    resolved.sessionId, targetPost, targetTenure, text, intent, policy, requestedPolicy, responseRequired ? 1 : 0,
    correlationId, replyTo, JSON.stringify(warnings), created, created, principalKey, operationId)

    run(`INSERT INTO deliveries (id, message_id, kind, scope_layer, scope_project, sender_session, sender_post,
           target_type, target_id, target_session, target_post, tenure, state, policy, requested_policy, intent,
           attempts, created, ready, updated, evidence, text, data)
         VALUES (?, ?, 'message', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'queued', ?, ?, ?, 0, ?, ?, ?, NULL, ?, ?)`,
    deliveryId, messageId, scope.layer, scope.project ?? null, sessionId, senderPost,
    resolved.type, resolved.id, resolved.sessionId, targetPost, targetTenure,
    policy, requestedPolicy, intent, created, created, created, text, routeData ? JSON.stringify(routeData) : null)
    recordMessageDelivery(messageId, 'accepted', created, 'send')

    return publicSendReceipt({
      ok: true,
      operationId,
      replayed: false,
      messageId,
      deliveryId,
      status: 'accepted',
      scope,
      resolvedTarget: {
        type: resolved.type,
        ...(resolved.type === 'post' ? { postId: resolved.postId, tenure: resolved.tenure } : {}),
        sessionId: resolved.sessionId,
      },
      delivery: { state: 'queued', policy, requestedPolicy, downgraded: policy !== requestedPolicy,
        reason: policy !== requestedPolicy ? 'star-first-hop-queue' : null },
      ...(routeData ?? {}),
      warnings,
      createdAt: iso(created),
      note: 'accepted 只表示服务已记录并落投递作业；delivered/visible/acknowledged 由适配器回执与接收方确认推进。',
    })
  }

  function sendConfirmationSettings(input, grants, write = false) {
    const level = input?.level
    if (!['global', 'project', 'session'].includes(level)) fail('invalid-send-confirmation-level', 400)
    const sessionId = level === 'session' ? requireText(input?.sessionId, 'sessionId', 200) : null
    let project = level !== 'global' && input?.project !== undefined ? requireText(input.project, 'project', 200) : null
    if (level === 'project' && !project) fail('invalid-send-confirmation-project', 400)

    const manageProject = (name) => Array.isArray(grants?.manageProjects) && grants.manageProjects.includes(name)
    const readProject = (name) => manageProject(name) || (Array.isArray(grants?.projects) && grants.projects.includes(name))
    if (project && !(write ? manageProject(project) : readProject(project))) fail('send-confirmation-settings-denied', 403)
    const book = level !== 'global' ? snapshot() : null
    let systemSession = false
    if (sessionId) {
      const posts = book.byOwner.get(sessionId) ?? []
      systemSession = posts.some((post) => post.layer === 'system')
      const currentProjects = [...new Set(posts.filter((post) => post.layer !== 'system').map((post) => post.project))]
      if (!posts.length) {
        const formerProject = knownProject(sessionId)
        if (formerProject && book.active.some((post) => post.project === formerProject && post.layer !== 'system')) currentProjects.push(formerProject)
      }
      if (currentProjects.length > 1 && !project) fail('send-confirmation-project-required', 400)
      project ??= currentProjects[0] ?? null
      if ((project && !currentProjects.includes(project)) || (!project && !systemSession)) fail('send-confirmation-session-not-found', 404)
      if (write && currentProjects.some((name) => !manageProject(name))) fail('send-confirmation-settings-denied', 403)
      if (!write && currentProjects.length > 1 && currentProjects.some((name) => !readProject(name))) fail('send-confirmation-settings-denied', 403)
    }
    const canManage = level === 'global' ? grants?.manageGlobal === true
      : (!project || manageProject(project)) && (!systemSession || grants?.manageSystem === true)
    const canRead = level === 'global' ? canManage || grants?.system === true
      : (!project || readProject(project)) && (!systemSession || grants?.manageSystem === true || grants?.system === true)
    if ((write && !canManage) || (!write && !canRead)) fail('send-confirmation-settings-denied', 403)
    if (level === 'project' && !book.active.some((post) => post.project === project && post.layer !== 'system')) fail('project-not-found', 404)
    if (write) sendConfirmation.setSetting(level, sessionId ?? project ?? '', input.mode)
    return { ok: true, level, project, sessionId, canManage, ...sendConfirmation.effective(project, sessionId) }
  }

  // ───────────────────────────── 工作事件

  const workEventTrace = createWorkEventTrace({ one, all, receiptEvidenceKinds: RECEIPT_EVIDENCE })
  const readTrace = (callback) => (input, grants) => transaction(() => callback(input, grants), { write: false })

  function getWorkEvent(input, grants) {
    const result = workEventTrace.get(input, grants)
    const archived = one('SELECT archived FROM work_event_archives WHERE event_id=?', result.event.eventId)
    const actorId = textOf(grants?.actorId)
    return { ...result, control: {
      archived: Boolean(archived),
      archivedAt: archived ? iso(archived.archived) : null,
      canArchive: Boolean(actorId && !archived && canManageDelivery(result.scope.layer, result.scope.project, grants)),
    } }
  }

  function archiveWorkEvent(input, grants) {
    const { scope, event, control } = getWorkEvent(input, grants)
    const actorId = textOf(grants?.actorId)
    if (!actorId || !canManageDelivery(scope.layer, scope.project, grants)) fail('event-archive-denied', 403, '需要该事件范围的管理权限')
    if (input?.confirmed !== true) fail('event-archive-confirmation-required', 400, '请确认从工作台移除此事件')
    const operationId = requireText(input?.operationId, 'operationId', 200)
    const operation = 'event.archive'
    const principal = 'user:' + actorId
    const eventId = event.eventId
    const fingerprint = digestOf({ scope, eventId })
    const existing = one('SELECT fingerprint, result FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principal, operation, operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('operation-conflict', 409, '同一操作号的事件范围或 ID 不同')
      return { ...JSON.parse(existing.result), replayed: true }
    }

    const stamp = now()
    if (control.canArchive) {
      run('INSERT INTO work_event_archives (event_id, archived, actor_id, operation_id) VALUES (?, ?, ?, ?)',
        eventId, stamp, actorId, operationId)
      activity.append(scope, stamp, { type: 'event.changed', eventId, eventType: event.eventType, state: 'archived' })
    }
    const result = { ok: true, scope, eventId, operationId, changed: control.canArchive, replayed: false,
      control: { archived: true, archivedAt: control.archivedAt ?? iso(stamp), canArchive: false } }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principal, operation, operationId, fingerprint, JSON.stringify(result), stamp)
    return result
  }

  function validateSourceMessage(sourceMessageId, post, sessionId) {
    const message = one(`SELECT id FROM messages WHERE id=? AND scope_layer='project' AND scope_project=?
      AND target_type='post' AND target_id=?`, sourceMessageId, post.project, post.postId)
    const delivery = message ? deliveryOfMessage(sourceMessageId) : null
    if (!delivery || delivery.target_post !== post.postId || delivery.target_session !== sessionId || delivery.tenure !== tenureOf(post) ||
        !DELIVERED_STATES.includes(delivery.state)) {
      fail('source-message-not-found', 404, '在当前岗位实际收到的项目消息中找不到此消息')
    }
  }

  function publishWorkEvent(actor, input) {
    requireSessionActor(actor)
    const { eventType, taskId, summary, operationId, sourceMessageId } = workEventInput(input)
    const book = snapshot()
    const posts = (book.byOwner.get(actor.id) ?? []).filter((post) => post.layer === 'domain' || post.layer === 'project')
    if (posts.length !== 1 || !posts[0].project) {
      fail('work-event-project-required', 403, '发布工作事件需要唯一的当前项目岗位')
    }
    const [post] = posts
    const scope = { layer: 'project', project: post.project }
    const tenure = tenureOf(post)
    const principalKey = `session:${actor.id}`
    const fingerprint = digestOf({ eventType, taskId, summary, project: post.project, postId: post.postId, tenure, sourceMessageId })
    const existing = one('SELECT fingerprint, result FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principalKey, 'event.publish', operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('operation-conflict', 409, '同一 operationId 的内容或任期已变化')
      return { ...JSON.parse(existing.result), replayed: true }
    }
    if (sourceMessageId) validateSourceMessage(sourceMessageId, post, actor.id)

    const eventId = stableId('evt_', ['event.publish', actor.id, operationId])
    const recorded = now()
    const recordedAt = iso(recorded)
    const event = {
      eventId, eventVersion: 1, eventType, occurredAt: recordedAt, recordedAt, scope,
      source: { kind: 'agent', authority: 'declared', postId: post.postId, sessionId: actor.id, tenure,
        ...(sourceMessageId ? { messageId: sourceMessageId } : {}) },
      operationId,
      actor: { principal: { type: 'session', id: actor.id }, host: { id: actor.hostId } },
      payload: { taskId, summary },
    }
    const result = { ok: true, operationId, replayed: false, eventId, eventType, scope, authority: 'declared', recordedAt }
    run('INSERT INTO work_events (id, project, recorded, envelope) VALUES (?, ?, ?, ?)',
      eventId, post.project, recorded, JSON.stringify(event))
    activity.append(scope, recorded, { type: 'event.changed', eventId, eventType, state: 'recorded' })
    if (sourceMessageId) {
      run('INSERT INTO work_event_message_sources (event_id, message_id) VALUES (?, ?)', eventId, sourceMessageId)
      result.sourceMessageId = sourceMessageId
    }
    tasks.recordTaskActivity(post, taskId, eventType)
    // 发布、幂等记录与挂钩通知在同一事务：事件落库成功才会产生通知，重试回放不会重复生成。
    const notifications = enqueueEventNotifications(book, event, post.project)
    result.notifications = notifications
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principalKey, 'event.publish', operationId, fingerprint, JSON.stringify(result), recorded)
    return result
  }

  function dependencyContext(actor, input, allowProjectMain = false) {
    requireSessionActor(actor)
    const book = snapshot()
    const posts = (book.byOwner.get(actor.id) ?? []).filter((post) => post.layer === 'domain' || post.layer === 'project')
    const post = input?.postId === undefined ? (posts.length === 1 ? posts[0] : null)
      : book.byId.get(requireText(input.postId, 'postId', 200))
    const authorityPost = post && ((allowProjectMain && posts.find((item) => item.layer === 'project' && item.project === post.project)) ||
      posts.find((item) => item.postId === post.postId))
    if (!post?.project || !['domain', 'project'].includes(post.layer) || post.terminatedAt || !authorityPost) {
      fail('task-post-forbidden', 403, '指定当前担任的项目岗位；项目主岗也可管理本项目任务')
    }
    return { actor, book, post, authorityPost }
  }

  function appendDependencyEvent(context, eventType, payload, identity, stamp, postId) {
    const { book, post, actor } = context
    const eventId = stableId('evt_', [eventType, identity])
    const recordedAt = iso(stamp)
    const sources = {
      'artifact.ready': () => ({ kind: 'producer', authority: 'producer', postId, sessionId: actor.id, tenure: tenureOf(post) }),
      'task.ready': () => ({ kind: 'dependency', authority: 'computed', postId }),
      'task.verified': () => ({ kind: 'verification', authority: 'project-main', postId, sessionId: actor.id,
        tenure: tenureOf(post), verifierPostId: context.authorityPost.postId, verifierTenure: tenureOf(context.authorityPost) }),
    }
    const event = {
      eventId, eventVersion: 1, eventType, occurredAt: recordedAt, recordedAt,
      scope: { layer: 'project', project: post.project },
      source: sources[eventType](),
      payload,
    }
    run('INSERT INTO work_events (id, project, recorded, envelope) VALUES (?, ?, ?, ?)', eventId, post.project, stamp, JSON.stringify(event))
    activity.append(event.scope, stamp, { type: 'event.changed', eventId, eventType, state: 'recorded' })
    enqueueEventNotifications(book, event, post.project)
    return event
  }

  function queryWorkEvents(input, grants) {
    const { scope, day, limit, before } = eventQueryOf(input, grants)
    const tomorrow = new Date(day)
    tomorrow.setDate(tomorrow.getDate() + 1)
    const start = day.setHours(0, 0, 0, 0)
    const end = tomorrow.setHours(0, 0, 0, 0)
    const system = scope.layer === 'system'
    const table = system ? 'work_event_disclosures' : 'work_events'
    const dateRange = system ? 'recorded>=? AND recorded<?' : 'project=? AND recorded>=? AND recorded<?'
    const range = system ? [start, end] : [scope.project, start, end]
    const cursor = before === null ? null : one(
      `SELECT position FROM ${table} WHERE ${dateRange} AND id=?`, ...range, before,
    )
    if (before !== null && !cursor) fail('invalid-event-cursor', 400, '事件游标不在当前日期和范围内')
    const position = cursor?.position ?? null
    const visible = system ? ' AND revoked IS NULL' : ''
    const rows = all(`SELECT envelope FROM ${table} WHERE ${dateRange}${visible}
      AND (? IS NULL OR position<?) ORDER BY position DESC LIMIT ?`, ...range, position, position, limit + 1)
    const events = rows.slice(0, limit).map((row) => JSON.parse(row.envelope))
    const nextCursor = rows.length > limit ? events.at(-1).eventId : null
    return { ok: true, date: input.date, scope, events, nextCursor }
  }

  function changeWorkEventDisclosure(actor, input, { revoke = false, grants = null } = {}) {
    if (!grants) requireSessionActor(actor)
    const parsed = workEventDisclosureInput(input, { revoke })
    const book = snapshot()
    const access = grants ? null : accessOf(book, actor.id)
    if (access && !access.mainProjects.size) fail('disclosure-requires-project-main', 403, '只有来源项目当前主岗可以管理事件披露')
    const disclosure = revoke ? one('SELECT id, source_event_id, source_project, revoked FROM work_event_disclosures WHERE id=?', parsed.disclosureId) : null
    const sourceEventId = revoke ? disclosure?.source_event_id : parsed.eventId
    const source = revoke ? null : one('SELECT project, envelope FROM work_events WHERE id=?', sourceEventId)
    const sourceProject = revoke ? disclosure?.source_project : source?.project
    if (!sourceProject || !(grants ? canManageDelivery('project', sourceProject, grants) : access.mainProjects.has(sourceProject))) {
      fail('disclosure-source-not-found', 404, '在当前主岗负责的项目内找不到此记录')
    }

    const { operationId } = parsed
    const operation = revoke ? 'event.disclosure.revoke' : 'event.disclose'
    const principal = grants ? 'user:' + actor.id : 'session:' + actor.id
    const fingerprint = digestOf(parsed)
    const existing = one('SELECT fingerprint, result FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principal, operation, operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('operation-conflict', 409, '同一 operationId 的披露请求不同')
      return { ...JSON.parse(existing.result), replayed: true }
    }

    const stamp = now()
    const result = { ok: true, operationId, replayed: false, sourceEventId, sourceProject }
    if (revoke) {
      let cancelledDeliveries = 0
      if (disclosure.revoked === null) {
        run('UPDATE work_event_disclosures SET revoked=? WHERE id=?', stamp, disclosure.id)
        activity.append({ layer: 'system' }, stamp, { type: 'event.changed', eventId: disclosure.id, state: 'revoked' })
        cancelledDeliveries = cancelEventNotifications('disclosure_id', disclosure.id, 'disclosure-revoked')
      }
      Object.assign(result, { disclosureId: disclosure.id, status: 'revoked', revokedAt: iso(disclosure.revoked ?? stamp), cancelledDeliveries })
    } else {
      if (one('SELECT id FROM work_event_disclosures WHERE source_event_id=? AND revoked IS NULL', sourceEventId)) {
        fail('disclosure-already-active', 409, '这条工作事件已有生效的体系层披露')
      }
      const original = JSON.parse(source.envelope)
      if (parsed.fields.some((field) => !Object.hasOwn(original.payload, field))) {
        fail('disclosure-field-unavailable', 400, '该事件不包含请求披露的字段')
      }
      const disclosureId = stableId('evt_', [operation, grants ? principal : actor.id, operationId])
      const recordedAt = iso(stamp)
      const scope = { layer: 'system' }
      const envelope = {
        eventId: disclosureId, eventVersion: 1, eventType: original.eventType,
        occurredAt: original.occurredAt, recordedAt, scope,
        source: { kind: 'disclosure', project: sourceProject, eventId: sourceEventId, authority: original.source.authority },
        fields: parsed.fields,
        payload: Object.fromEntries(parsed.fields.map((field) => [field, original.payload[field]])),
      }
      run('INSERT INTO work_event_disclosures (id, source_event_id, source_project, recorded, envelope) VALUES (?, ?, ?, ?, ?)',
        disclosureId, sourceEventId, sourceProject, stamp, JSON.stringify(envelope))
      activity.append(scope, stamp, { type: 'event.changed', eventId: disclosureId, eventType: original.eventType, state: 'recorded' })
      const notifications = enqueueEventNotifications(book, envelope, null, disclosureId)
      Object.assign(result, { disclosureId, status: 'active', scope, fields: parsed.fields, recordedAt, notifications })
    }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principal, operation, operationId, fingerprint, JSON.stringify(result), stamp)
    return result
  }

  // ───────────────────────────── 事件挂钩

  const HOOK_CONTENTS = ['summary', 'body']
  const HOOK_POLICIES = ['inject', 'wake']
  const HOOK_MATCH_KEYS = ['eventTypes']
  const HOOK_GRANT_KEYS = ['content']

  function hookRow(id) {
    return one('SELECT * FROM hooks WHERE id = ?', id)
  }

  function hookHistoryOf(hookId) {
    return all('SELECT * FROM hook_history WHERE hook_id = ? ORDER BY id', hookId).map((row) => ({
      action: row.action,
      actor: row.actor_session || null,
      tenure: row.actor_tenure || null,
      operationId: row.operation_id || null,
      at: iso(row.at),
    }))
  }

  /** 项目层挂钩只能由该项目当前主岗创建/撤销；普通岗、外项目、仅体系主岗都不行。 */
  function requireProjectMain(book, access, project) {
    if (!access.projects.includes(project)) {
      fail('cross-project-denied', 403, '不能为其他项目创建或撤销挂钩', {
        hint: '项目层挂钩只能由该项目当前项目主岗操作',
      })
    }
    const main = (book.byOwner.get(access.sessionId) ?? []).find(
      (post) => post.layer === 'project' && post.project === project,
    )
    if (!main) {
      fail('hook-requires-project-main', 403, '只有本项目当前项目主岗可以创建或撤销挂钩', {
        hint: '同项目普通岗、其他项目主岗、仅体系主岗都不能代替本项目主岗',
      })
    }
    return main
  }

  function hookTargetPost(book, input, isAllowed = () => true) {
    const raw = textOf(input?.targetPostId) || textOf(input?.target?.id)
    if (!raw) fail('invalid-hook-target', 400, '请提供挂钩目标岗位（targetPostId）')
    const post = book.byId.get(raw)
    if (!post || !isAllowed(post)) fail('post-not-found', 404, '在授权范围内找不到目标岗位')
    if (post.terminatedAt) fail('post-terminated', 409, `岗位 ${raw} 已终结`)
    return post
  }

  function hookOwner(book, access, post, layer) {
    if (layer === 'system') {
      if (!['project', 'system'].includes(post.layer) || post.ownerSessionId !== access.sessionId) {
        fail('system-hook-requires-current-main', 403, '体系层挂钩只能绑定调用方当前担任的主岗')
      }
      return post
    }
    if (post.layer === 'system') fail('layer-denied', 403, '项目层挂钩只绑定项目岗位')
    return requireProjectMain(book, access, post.project)
  }

  function hookEventTypes(input) {
    // 本轮只支持 match.eventTypes；未实现的筛选必须显式拒绝，不能静默忽略后扩大匹配范围。
    const match = input?.match
    if (!match || typeof match !== 'object' || Array.isArray(match)) {
      fail('invalid-hook-event-types', 400, '请用 match.eventTypes 提供匹配的工作事件类型', {
        hint: '本轮只支持 match.eventTypes；顶层 eventTypes 兼容已移除',
      })
    }
    const unsupported = Object.keys(match).filter((key) => !HOOK_MATCH_KEYS.includes(key))
    if (unsupported.length) {
      fail('unsupported-hook-filter', 400, `暂不支持的挂钩筛选：${unsupported.join(', ')}`, {
        hint: '本轮只支持 match.eventTypes（不支持 taskIds/sourceProjects 等筛选）',
        details: { unsupported },
      })
    }
    const raw = Array.isArray(match.eventTypes) ? match.eventTypes : []
    const types = [...new Set(raw.map((type) => textOf(type)).filter(Boolean))]
    if (!types.length) fail('invalid-hook-event-types', 400, '请至少选择一个工作事件类型')
    for (const type of types) {
      if (!HOOK_EVENT_TYPES.includes(type)) fail('invalid-hook-event-types', 400, `不支持的挂钩事件类型：${type}`)
    }
    return types
  }

  function notificationOf(event, hook, disclosureId) {
    const fields = !disclosureId && event.eventType === 'artifact.ready'
      ? [...WORK_EVENT_DISCLOSURE_FIELDS, 'artifactId', 'version'] : WORK_EVENT_DISCLOSURE_FIELDS
    const body = Object.fromEntries(fields
      .filter((field) => Object.hasOwn(event.payload, field)).map((field) => [field, event.payload[field]]))
    const content = hook.content === 'body' && Object.keys(body).length ? 'body' : 'summary'
    const notification = {
      notificationId: stableId('ntf_', [event.eventId, hook.id]),
      eventId: event.eventId,
      hookId: hook.id,
      eventType: event.eventType,
      sourceProject: event.source.project ?? event.scope.project,
      ...(Object.hasOwn(body, 'taskId') ? { taskId: body.taskId } : {}),
      occurredAt: event.occurredAt,
      content,
      ...(disclosureId ? { disclosureId, stage: hook.scope_layer === 'system' ? 'system' : 'forwarded' } : {}),
    }
    if (content === 'body') notification.body = body
    return notification
  }

  function enqueueEventNotification(event, hook, post, { disclosureId = null, dependency = null, oversight = null, forwardingPostId = null } = {}) {
    const notification = notificationOf(event, hook, disclosureId)
    if (dependency) {
      delete notification.hookId
      notification.dependency = dependency
    }
    if (oversight) {
      delete notification.hookId
      notification.oversight = oversight
    }
    const deliveryId = stableId('dly_', ['event', notification.notificationId])
    const stamp = now()
    const owner = post.ownerSessionId || null
    const tenure = owner ? tenureOf(post) : null
    const task = notification.taskId ? `｜任务 ${notification.taskId}` : ''
    const head = `工作事件 ${notification.eventType}｜项目 ${notification.sourceProject}${task}｜事件 ${notification.eventId}｜${notification.occurredAt}`
    const summary = notification.body?.summary
    const changed = run(`INSERT OR IGNORE INTO deliveries (id, message_id, kind, hook_id, disclosure_id, wait_id, scope_layer, scope_project,
           sender_session, sender_post, target_type, target_id, target_session, target_post, tenure, state, policy,
           requested_policy, intent, attempts, created, ready, updated, evidence, text, data)
         VALUES (?, NULL, 'event', ?, ?, ?, ?, ?, ?, ?, 'post', ?, ?, ?, ?, 'queued', ?, ?, 'notice', 0, ?, ?, ?, NULL, ?, ?)`,
    deliveryId, dependency || oversight ? null : hook.id, disclosureId, dependency?.waitId ?? null,
    hook.scope_layer, hook.scope_layer === 'project' ? hook.project : null,
    disclosureId ? null : event.source.sessionId || null, disclosureId ? null : event.source.postId || null,
    hook.target_post, owner, hook.target_post, tenure, hook.policy, hook.policy,
    stamp, stamp, stamp, summary ? `${head}\n${summary}` : head, JSON.stringify({ notification, ...(forwardingPostId ? { forwardingPostId } : {}) }))
    return Number(changed.changes)
  }

  /**
   * 为一条项目工作事件生成待投通知：每个 (eventId, hookId) 最多一条，notificationId 稳定。
   * 目标岗位空岗时仍落 queued，等后续任职；终结岗位不再投递。
   */
  function enqueueEventNotifications(book, event, project, disclosureId = null) {
    const isProjectEvent = event.scope.layer === 'project'
    const hooks = isProjectEvent && topologyOf(project) === 'star' ? [] : all(
      `SELECT * FROM hooks WHERE scope_layer=? AND (? IS NULL OR project=?)
        AND disclosure_id IS NULL AND status='active' ORDER BY created, id`, event.scope.layer, project, project,
    )
    const main = isProjectEvent ? mainPostOf(book, project) : null
    const wakeMain = main && event.eventType !== 'task.ready' && event.source.postId !== main.postId && event.source.verifierPostId !== main.postId &&
      (!event.source.sessionId || event.source.sessionId !== main.ownerSessionId)
    const directPosts = new Set()
    if (event.eventType === 'task.ready' && project) directPosts.add(event.source.postId)
    let created = 0
    for (const hook of hooks) {
      let types
      try {
        types = JSON.parse(hook.event_types)
      } catch {
        continue
      }
      if (!Array.isArray(types) || !types.includes(event.eventType)) continue
      const post = book.byId.get(hook.target_post)
      if (!post || post.terminatedAt) continue
      if (wakeMain && post.postId === main.postId) continue
      directPosts.add(post.postId)
      created += enqueueEventNotification(event, hook, post, { disclosureId })
    }
    if (wakeMain) {
      created += enqueueEventNotification(event, {
        id: `project-main:${main.postId}`, project, scope_layer: 'project', target_post: main.postId, content: 'body', policy: 'wake',
      }, main, { oversight: { directPostIds: [...directPosts].sort() } })
    }
    return created
  }

  function cancelEventNotifications(column, id, reason, source = reason) {
    const rows = all(`SELECT * FROM deliveries WHERE kind='event' AND ${column}=? AND state IN ('queued','claimed')`, id)
    for (const row of rows) applyDeliveryState(row, 'failed', { evidence: { reason }, source })
    return rows.length
  }

  const tasks = createTaskDependencies({
    one, all, run, now, appendEvent: appendDependencyEvent,
    notifyReady(book, wait, event, requirements) {
      const post = book.byId.get(wait.post_id)
      if (!post || post.terminatedAt) return
      const delivery = { id: wait.id, target_post: post.postId, scope_layer: 'project', project: wait.project,
        content: 'summary', policy: wait.policy }
      enqueueEventNotification(event, delivery, post, { dependency: { waitId: wait.id, requirements } })
    },
    cancelNotice: (waitId) => cancelEventNotifications('wait_id', waitId, 'task-wait-closed'),
  })

  function requireReceivedDisclosure(disclosureId, main, content) {
    const disclosure = one('SELECT source_project, envelope FROM work_event_disclosures WHERE id=? AND revoked IS NULL', disclosureId)
    const received = disclosure && disclosure.source_project !== main.project && one(`SELECT data FROM deliveries
      WHERE disclosure_id=? AND scope_layer='system' AND target_post=? AND kind='event' AND state IN ('delivered','visible')
      ORDER BY CASE WHEN json_extract(data, '$.notification.content')='body' THEN 0 ELSE 1 END, created, id LIMIT 1`,
    disclosureId, main.postId)
    if (!received) fail('disclosure-not-received', 404, '本项目主岗没有收到这条仍生效的外部披露')
    const notification = JSON.parse(received.data).notification
    if (content === 'body' && !notification.body) {
      fail('disclosure-body-not-received', 403, '本项目主岗仅收到披露摘要，不能挂钩正文')
    }
    return {
      ...JSON.parse(disclosure.envelope),
      payload: notification.body ?? (notification.taskId ? { taskId: notification.taskId } : {}),
    }
  }

  function projectEventDeliveryDefaults(project) {
    const row = one('SELECT policy, updated FROM project_event_delivery_defaults WHERE project = ?', project)
    return { policy: row?.policy ?? 'inject', updatedAt: row ? iso(row.updated) : null }
  }

  function requireEventDeliverySettingsAccess(input, grants, write = false) {
    const project = requireText(input?.project, 'project', 200)
    const canManage = Array.isArray(grants?.manageProjects) && grants.manageProjects.includes(project)
    const canRead = Array.isArray(grants?.projects) && grants.projects.includes(project)
    if (!canManage && (write || !canRead)) fail('event-delivery-settings-denied', 403, '无权访问该项目的事件投递设置')
    if (!snapshot().active.some((post) => post.project === project && post.layer !== 'system')) {
      fail('project-not-found', 404, '找不到该项目')
    }
    return { project, canManage }
  }

  function getProjectEventDeliveryDefaults(input, grants) {
    const access = requireEventDeliverySettingsAccess(input, grants)
    return { ok: true, ...access, ...projectEventDeliveryDefaults(access.project), availablePolicies: [...HOOK_POLICIES] }
  }

  function setProjectEventDeliveryDefaults(input, grants) {
    const access = requireEventDeliverySettingsAccess(input, grants, true)
    const { project } = access
    const policy = textOf(input?.policy)
    if (!HOOK_POLICIES.includes(policy)) fail('invalid-hook-policy', 400, '挂钩投递策略只能是 inject 或 wake')
    run(`INSERT INTO project_event_delivery_defaults (project, policy, updated) VALUES (?, ?, ?)
         ON CONFLICT (project) DO UPDATE SET policy=excluded.policy, updated=excluded.updated
         WHERE project_event_delivery_defaults.policy <> excluded.policy`, project, policy, now())
    return { ok: true, ...access, ...projectEventDeliveryDefaults(project), availablePolicies: [...HOOK_POLICIES] }
  }

  function createHook(actor, input, forward = false, grants = null) {
    if (!grants) requireSessionActor(actor)
    const book = snapshot()
    const scope = input?.scope
    const layer = scope === undefined ? 'project' : scope?.layer
    if ((scope !== undefined && (!scope || typeof scope !== 'object' || Array.isArray(scope) ||
      Object.keys(scope).some((key) => key !== 'layer'))) || !['project', 'system'].includes(layer) || (forward && layer !== 'project')) {
      fail('invalid-hook-scope', 400, '挂钩范围只能是 project 或 system；二次挂钩只在项目层')
    }
    if ((!forward && input?.disclosureId !== undefined) || (forward && input?.match !== undefined)) {
      fail('invalid-forward-hook', 400, '二次挂钩通过 hook.forward 指定单条 disclosureId，不使用事件筛选')
    }
    const post = hookTargetPost(book, input, (target) => !grants || canManageDelivery(layer, target.project, grants))
    let main
    if (grants) {
      if (layer === 'system' && !['system', 'project'].includes(post.layer)) fail('layer-denied', 403)
      if (layer === 'project' && post.layer === 'system') fail('layer-denied', 403)
      main = forward ? requestMainPost(book, post.project) : null
    } else {
      main = hookOwner(book, accessOf(book, actor.id), post, layer)
    }
    if (!forward && layer === 'project' && topologyOf(post.project) === 'star') {
      fail('star-event-hooks-disabled', 409, '星形项目由项目主岗接收工作事件，不能创建项目内事件挂钩')
    }
    const grant = input?.grant && typeof input.grant === 'object' && !Array.isArray(input.grant) ? input.grant : {}
    const unsupportedGrant = Object.keys(grant).filter((key) => !HOOK_GRANT_KEYS.includes(key))
    if (unsupportedGrant.length) {
      fail('unsupported-grant-field', 400, `暂不支持的授权字段：${unsupportedGrant.join(', ')}`, {
        hint: '本轮只支持 grant.content（summary/body）',
        details: { unsupported: unsupportedGrant },
      })
    }
    const content = textOf(grant.content) || 'summary'
    if (!HOOK_CONTENTS.includes(content)) fail('invalid-grant-content', 400, 'grant.content 只能是 summary 或 body')
    const disclosureId = forward ? requireText(input?.disclosureId, 'disclosureId', 200) : null
    const disclosure = forward ? requireReceivedDisclosure(disclosureId, main, content) : null
    const eventTypes = disclosure ? [disclosure.eventType] : hookEventTypes(input)
    const requestedPolicy = textOf(input?.policy) || null
    if (requestedPolicy && !HOOK_POLICIES.includes(requestedPolicy)) fail('invalid-hook-policy', 400, '挂钩投递策略只能是 inject 或 wake')
    const operationId = requireText(input?.operationId, 'operationId', 200)
    const principalKey = grants ? 'user:' + actor.id : 'session:' + actor.id
    const auditActor = grants ? principalKey : actor.id
    const operation = forward ? 'hook.forward' : 'hook.create'
    const request = {
      targetPostId: post.postId, match: { eventTypes }, content, policy: requestedPolicy, project: post.project,
      ...(layer === 'system' ? { layer } : {}), ...(disclosureId ? { disclosureId } : {}),
    }
    const fingerprint = digestOf(request)
    const existing = one('SELECT fingerprint, result FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principalKey, operation, operationId)
    if (existing) {
      const result = JSON.parse(existing.result)
      // Older receipts fingerprinted an omitted policy as inject.
      const matchesLegacyDefault = requestedPolicy === null && result.policySource === undefined &&
        existing.fingerprint === digestOf({ ...request, policy: 'inject' })
      if (existing.fingerprint !== fingerprint && !matchesLegacyDefault) fail('operation-conflict', 409, '同一 operationId 的挂钩内容不同')
      return { ...result, replayed: true }
    }
    if (disclosureId && one("SELECT id FROM hooks WHERE disclosure_id=? AND target_post=? AND status='active'", disclosureId, post.postId)) {
      fail('disclosure-forward-already-active', 409, '这条披露已有面向该岗位的生效挂钩')
    }
    const policy = requestedPolicy ?? (layer === 'system' ? 'inject' : projectEventDeliveryDefaults(post.project).policy)
    const policySource = requestedPolicy !== null ? 'explicit' : layer === 'system' ? 'system-default' : 'project-default'
    const eventTypesKey = JSON.stringify([...eventTypes].sort())
    const duplicate = !disclosureId && all(`SELECT id, event_types, created FROM hooks WHERE scope_layer=? AND project=?
      AND target_post=? AND content=? AND policy=? AND disclosure_id IS NULL AND status='active' ORDER BY created, id`,
    layer, post.project, post.postId, content, policy).find((row) => JSON.stringify(parseJson(row.event_types, []).sort()) === eventTypesKey)
    const identity = [post.project, post.postId, eventTypes, content, policy, auditActor, operationId]
    if (layer === 'system' || disclosureId) identity.push(layer, disclosureId)
    const hookId = duplicate?.id ?? stableId('hook_', identity)
    const created = now()
    const tenure = tenureOf(main)
    if (!duplicate) {
      run(`INSERT OR IGNORE INTO hooks (id, project, scope_layer, disclosure_id, target_post, event_types, content, policy, status,
           created_by, created_tenure, created) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
    hookId, post.project, layer, disclosureId, post.postId, JSON.stringify(eventTypes), content, policy, auditActor, tenure, created)
      run(`INSERT INTO hook_history (hook_id, action, actor_session, actor_tenure, operation_id, at, detail)
         VALUES (?, 'create', ?, ?, ?, ?, ?)`,
    hookId, auditActor, tenure, operationId, created,
      JSON.stringify({ eventTypes, content, policy, policySource, targetPostId: post.postId, layer, disclosureId }))
      activity.append(scopeOf(layer, layer === 'project' ? post.project : null), created, { type: 'hook.changed', hookId, state: 'active' })
    }
    const result = {
      ok: true,
      operationId,
      replayed: false,
      hookId,
      project: post.project,
      targetPostId: post.postId,
      match: { eventTypes },
      grant: { content },
      policy,
      policySource,
      status: 'active',
      createdAt: iso(duplicate?.created ?? created),
      ...(duplicate ? { reused: true } : {}),
      ...(layer === 'system' ? { scope: { layer } } : {}),
      ...(disclosureId ? { disclosureId, scope: { layer, project: post.project },
        notifications: enqueueEventNotification(disclosure, hookRow(hookId), post, { disclosureId, forwardingPostId: main.postId }) } : {}),
      note:
        content === 'summary'
          ? '只投递事件摘要（事件 ID、类型、来源项目、任务标识与时间）。'
          : '投递已授权的结构化载荷（taskId、summary）。',
    }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principalKey, operation, operationId, fingerprint, JSON.stringify(result), created)
    return result
  }

  function revokeHook(actor, input, grants = null) {
    if (!grants) requireSessionActor(actor)
    const hookId = requireText(input?.hookId, 'hookId', 200)
    const hook = hookRow(hookId)
    if (!hook) fail('hook-not-found', 404, '没有这个挂钩')
    let main
    if (grants) {
      if (!canManageDelivery(hook.scope_layer, hook.project, grants)) fail('hook-not-found', 404)
    } else {
      const book = snapshot()
      const access = accessOf(book, actor.id)
      main = hook.scope_layer === 'system' ? hookOwner(book, access, hookTargetPost(book, { targetPostId: hook.target_post }), 'system')
        : requireProjectMain(book, access, hook.project)
    }
    const operationId = requireText(input?.operationId, 'operationId', 200)
    const principalKey = grants ? 'user:' + actor.id : 'session:' + actor.id
    const auditActor = grants ? principalKey : actor.id
    const fingerprint = digestOf({ hookId })
    const existing = one('SELECT fingerprint, result FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principalKey, 'hook.revoke', operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('operation-conflict', 409, '同一 operationId 的撤销对象不同')
      return { ...JSON.parse(existing.result), replayed: true }
    }
    const stamp = now()
    const tenure = tenureOf(main)
    let cancelled = 0
    if (hook.status === 'active') {
      run("UPDATE hooks SET status='revoked', revoked_by=?, revoked_tenure=?, revoked=?, revoke_operation=? WHERE id=?",
        auditActor, tenure, stamp, operationId, hookId)
      // 只停止“还没交给宿主”的通知：queued 与 claimed（已领取未 start）都取消；
      // submitting/delivered 等已开始的尝试保持原状，不能追溯擦除。
      cancelled = cancelEventNotifications('hook_id', hookId, 'hook-revoked', 'hook-revoke')
      run(`INSERT INTO hook_history (hook_id, action, actor_session, actor_tenure, operation_id, at, detail)
           VALUES (?, 'revoke', ?, ?, ?, ?, ?)`,
      hookId, auditActor, tenure, operationId, stamp, JSON.stringify({ cancelled, targetPostId: hook.target_post }))
      activity.append(scopeOf(hook.scope_layer, hook.scope_layer === 'project' ? hook.project : null), stamp, { type: 'hook.changed', hookId, state: 'revoked' })
    }
    const result = {
      ok: true,
      operationId,
      replayed: false,
      hookId,
      project: hook.project,
      targetPostId: hook.target_post,
      status: 'revoked',
      cancelledDeliveries: cancelled,
      revokedAt: iso(hook.status === 'active' ? stamp : hook.revoked),
      note: '撤销只停止尚未交给宿主的通知；已开始的投递按原证据收口，不能追溯擦除。',
    }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principalKey, 'hook.revoke', operationId, fingerprint, JSON.stringify(result), stamp)
    return result
  }

  // ───────────────────────────── 项目岗位直连授权

  function listPostLinks(project) {
    const links = all('SELECT * FROM post_links WHERE project=? AND enabled=1 ORDER BY left_post, right_post', project)
      .map((row) => ({ postIds: [row.left_post, row.right_post], updatedAt: iso(row.updated) }))
    return { ok: true, project, topology: topologyOf(project), links }
  }

  function setPostLink(book, project, principal, input) {
    const ids = input?.postIds
    if (!Array.isArray(ids) || ids.length !== 2 || ids.some((id) => typeof id !== 'string')) {
      fail('invalid-post-link', 400, '请选择两个不同的本项目普通岗位')
    }
    const [left, right] = ids.map((id) => id.trim()).sort()
    if (!left || left === right || typeof input?.enabled !== 'boolean') fail('invalid-post-link', 400, '请提供两个不同岗位和 enabled')
    const enabled = input.enabled
    for (const id of [left, right]) {
      const post = book.byId.get(id)
      if (post?.project !== project || post?.layer !== 'domain' || (enabled && post.terminatedAt)) {
        fail('post-link-target-denied', 403, '直连授权仅适用于本项目普通岗位')
      }
    }
    const operationId = requireText(input?.operationId, 'operationId', 200)
    const fingerprint = digestOf({ project, postIds: [left, right], enabled })
    const existing = one('SELECT fingerprint, result FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principal, 'post-link.set', operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('operation-conflict', 409, '同一操作号的直连设置不同')
      return { ...JSON.parse(existing.result), replayed: true }
    }
    const stamp = now()
    run(`INSERT INTO post_links (project, left_post, right_post, enabled, updated) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (left_post, right_post) DO UPDATE SET enabled=excluded.enabled, updated=excluded.updated
         WHERE post_links.enabled <> excluded.enabled`, project, left, right, Number(enabled), stamp)
    const row = one('SELECT updated FROM post_links WHERE left_post=? AND right_post=?', left, right)
    const result = { ok: true, project, postIds: [left, right], enabled, operationId, replayed: false, updatedAt: iso(row.updated) }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principal, 'post-link.set', operationId, fingerprint, JSON.stringify(result), stamp)
    return result
  }

  function managePostLinks(actor, input, write = false) {
    requireSessionActor(actor)
    const book = snapshot()
    const project = requireText(input?.project, 'project', 200)
    if (!accessOf(book, actor.id).mainProjects.has(project)) {
      fail('post-link-management-denied', 403, '只有本项目当前主岗可以管理岗位直连')
    }
    return write ? setPostLink(book, project, `session:${actor.id}`, input) : listPostLinks(project)
  }

  function userPostLinks(input, grants, write = false) {
    const project = requireText(input?.project, 'project', 200)
    const canManage = Array.isArray(grants?.manageProjects) && grants.manageProjects.includes(project)
    const canRead = Array.isArray(grants?.projects) && grants.projects.includes(project)
    if (!canManage && (write || !canRead)) fail('post-link-management-denied', 403, '此账号无权访问该项目的岗位直连')
    const book = snapshot()
    if (!book.active.some((post) => post.project === project && post.layer !== 'system')) fail('project-not-found', 404, '找不到该项目')
    if (!write) return { ...listPostLinks(project), canManage }
    const actorId = requireText(grants?.actorId, 'actorId', 200)
    return setPostLink(book, project, `user:${actorId}`, input)
  }

  // ───────────────────────────── 原生提问（项目主岗代答，第一小步）

  const REQUEST_FORBIDDEN_FIELDS = [
    'project', 'assignee', 'intent', 'sourcePostId', 'sourceSessionId', 'targetPostId', 'targetSessionId',
    'target', 'sourcePost', 'sourceSession', 'sessionId', 'principal', 'state', 'expiresAt',
    'instance', 'generation', 'worker', 'host', 'hostId',
  ]
  const REQUEST_QUESTION_KEYS = ['id', 'question', 'detail', 'header', 'options', 'multiSelect']
  const REQUEST_OPTION_KEYS = ['label', 'description']
  const REQUEST_ANSWER_KEYS = ['id', 'selected', 'custom']

  function requestRow(id) {
    return one('SELECT * FROM requests WHERE id = ?', id)
  }

  function auditRequest(requestId, action, actorSession, tenure, operationId, detail) {
    const recorded = now()
    run(`INSERT INTO request_audit (request_id, action, actor_session, actor_tenure, operation_id, at, detail)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
    requestId, action, actorSession || null, tenure || null, operationId || null, recorded, detail ? JSON.stringify(detail) : null)
    const row = one('SELECT project, approval_kind FROM requests WHERE id=?', requestId)
    if (row?.approval_kind) {
      activity.append({ layer: 'project', project: row.project }, recorded,
        { type: 'approval.changed', requestId, kind: row.approval_kind, state: action })
    }
  }

  /** 来源必须是唯一普通岗位会话；项目只从账本反推，拒绝请求体自报。 */
  function requestSource(book, actor) {
    const posts = (book.byOwner.get(actor.id) ?? []).filter((post) => post.layer === 'domain')
    if (posts.length !== 1 || !posts[0].project) {
      fail('request-project-required', 403, '发起原生提问需要唯一的当前普通岗位', {
        hint: '项目归属由账本里的普通岗位反推；不接受自报 project',
      })
    }
    return posts[0]
  }

  function requestMainPost(book, project) {
    const main = book.active.find((post) => post.layer === 'project' && post.project === project)
    if (!main) fail('project-main-missing', 409, `项目 ${project} 没有可用的项目主岗`)
    return main
  }

  function requireRequestMain(book, access, project) {
    const own = book.byOwner.get(access.sessionId) ?? []
    const main = own.find((post) => post.layer === 'project' && post.project === project)
    if (main) return main
    if (own.some((post) => post.layer === 'project')) {
      fail('cross-project-denied', 403, '不能查看或回答其他项目的原生提问')
    }
    fail('request-requires-project-main', 403, '只有本项目当前项目主岗能查看或回答原生提问', {
      hint: '普通岗、离任旧主岗、仅体系主岗都不能代答',
    })
  }

  function requestSourceStale(row, book = snapshot()) {
    const instance = one('SELECT * FROM instances WHERE instance = ?', row.source_instance)
    if (!instance || textOf(instance.generation) !== row.source_generation) return true
    const session = one('SELECT * FROM sessions WHERE session = ?', row.source_session)
    if (!session || session.instance !== row.source_instance || textOf(session.generation) !== row.source_generation) return true
    const post = book.byId.get(row.source_post)
    if (!post || post.terminatedAt || post.layer !== 'domain' || post.ownerSessionId !== row.source_session) return true
    if (row.source_tenure != null) return tenureOf(post) !== row.source_tenure
    return Date.parse(post.since) > Number(row.created)
  }

  function rejectRequestFields(input) {
    const bad = REQUEST_FORBIDDEN_FIELDS.filter((key) => input?.[key] !== undefined)
    if (bad.length) {
      fail('invalid-request-field', 403, `不接受自报的权限/身份字段：${bad.join(', ')}`, {
        hint: '项目、主岗、目标、代次都由服务从账本与适配器登记推导',
        details: { fields: bad },
      })
    }
  }

  function requestQuestions(input) {
    const list = input?.questions
    if (!Array.isArray(list) || list.length < 1 || list.length > MAX_REQUEST_QUESTIONS) {
      fail('invalid-request-questions', 400, `questions 需为 1 到 ${MAX_REQUEST_QUESTIONS} 条`)
    }
    const ids = new Set()
    return list.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) {
        fail('invalid-request-question', 400, '每个问题必须是对象')
      }
      const unsupported = Object.keys(item).filter((key) => !REQUEST_QUESTION_KEYS.includes(key))
      if (unsupported.length) {
        fail('invalid-request-question', 400, `问题里不支持的字段：${unsupported.join(', ')}`, {
          details: { unsupported },
        })
      }
      const id = requireText(item.id, 'question.id', 100)
      if (ids.has(id)) fail('invalid-request-question', 400, `问题 id 重复：${id}`)
      ids.add(id)
      const question = requireText(item.question, 'question.question', MAX_QUESTION_TEXT)
      const detail = item.detail == null ? null : requireText(item.detail, 'question.detail', MAX_QUESTION_DETAIL)
      const header = item.header == null ? null : requireText(item.header, 'question.header', MAX_QUESTION_HEADER)
      const multiSelect = item.multiSelect === true
      let options = null
      if (item.options != null) {
        if (!Array.isArray(item.options) || item.options.length < 1 || item.options.length > MAX_QUESTION_OPTIONS) {
          fail('invalid-request-question', 400, `选项需为 1 到 ${MAX_QUESTION_OPTIONS} 个`)
        }
        const labels = new Set()
        options = item.options.map((option) => {
          if (!option || typeof option !== 'object' || Array.isArray(option)) {
            fail('invalid-request-question', 400, '每个选项必须是对象')
          }
          const unsupportedOption = Object.keys(option).filter((key) => !REQUEST_OPTION_KEYS.includes(key))
          if (unsupportedOption.length) {
            fail('invalid-request-question', 400, `选项里不支持的字段：${unsupportedOption.join(', ')}`)
          }
          const label = requireText(option.label, 'option.label', MAX_OPTION_LABEL)
          if (labels.has(label)) fail('invalid-request-question', 400, `选项 label 重复：${label}`)
          labels.add(label)
          const description = option.description == null
            ? null
            : requireText(option.description, 'option.description', MAX_OPTION_DESCRIPTION)
          return description ? { label, description } : { label }
        })
      }
      return {
        id,
        question,
        ...(detail ? { detail } : {}),
        ...(header ? { header } : {}),
        ...(options ? { options } : {}),
        ...(multiSelect ? { multiSelect: true } : {}),
      }
    })
  }

  function requestAnswers(input, questions) {
    const raw = input?.answers
    if (!Array.isArray(raw) || raw.length !== questions.length) {
      fail('invalid-answer', 400, `需要提交 ${questions.length} 条与原问题一一对应的答案`)
    }
    const byId = new Map(questions.map((question) => [question.id, question]))
    const seen = new Set()
    const answers = raw.map((item) => {
      if (!item || typeof item !== 'object' || Array.isArray(item)) fail('invalid-answer', 400, '每条答案必须是对象')
      const unsupported = Object.keys(item).filter((key) => !REQUEST_ANSWER_KEYS.includes(key))
      if (unsupported.length) fail('invalid-answer', 400, `答案里不支持的字段：${unsupported.join(', ')}`)
      const id = requireText(item.id, 'answer.id', 100)
      const question = byId.get(id)
      if (!question || seen.has(id)) fail('invalid-answer', 400, `答案 id 不对应原问题或重复：${id}`)
      seen.add(id)
      if (item.selected != null && !Array.isArray(item.selected)) fail('invalid-answer', 400, 'selected 必须是字符串数组')
      const selected = (item.selected ?? []).map((choice) => requireText(choice, 'answer.selected', MAX_OPTION_LABEL))
      const labels = new Set((question.options ?? []).map((option) => option.label))
      if (!labels.size) {
        if (selected.length) fail('invalid-answer', 400, `问题 ${id} 没有选项，selected 必须为空`)
      } else {
        for (const choice of selected) {
          if (!labels.has(choice)) fail('invalid-answer', 400, `问题 ${id} 的答案不在选项内：${choice}`)
        }
        if (!question.multiSelect && selected.length > 1) fail('invalid-answer', 400, `问题 ${id} 是单选`)
      }
      const custom = item.custom == null ? null : requireText(item.custom, 'answer.custom', MAX_ANSWER_CUSTOM)
      return { id, selected, ...(custom ? { custom } : {}) }
    })
    if (seen.size !== questions.length) fail('invalid-answer', 400, '答案没有覆盖全部原问题')
    return answers
  }

  function closeRequestDeliveries(requestId, reason, source) {
    let cancelled = 0
    for (const row of all("SELECT * FROM deliveries WHERE kind = 'request' AND request_id = ? AND state IN ('queued','claimed')", requestId)) {
      applyDeliveryState(row, 'failed', { evidence: { reason }, source })
      cancelled += 1
    }
    return cancelled
  }

  /** 超期或来源实例/代次已被替换：pending 请求 fail closed，并取消未开始的通知。 */
  function expireRequests(nowMs, book = snapshot()) {
    let expired = 0
    for (const row of all("SELECT * FROM requests WHERE state = 'pending'")) {
      const reason = Number(row.expires) <= nowMs ? 'expired' : requestSourceStale(row, book) ? 'source-stale' : null
      if (!reason) continue
      const changed = run("UPDATE requests SET state='expired', closed_reason=? WHERE id=? AND state='pending'",
        reason, row.id)
      if (!changed.changes) continue
      closeRequestDeliveries(row.id, reason, 'request-expire')
      auditRequest(row.id, 'expire', null, null, null, { reason })
      expired += 1
    }
    return expired
  }

  function openRequest(actor, input, approval = null) {
    const { row: sessionRow } = requireSessionActor(actor)
    rejectRequestFields(input)
    const book = snapshot()
    const source = requestSource(book, actor)
    if (input?.approvalSettingsRevision !== undefined) {
      const current = approvalSettings.forProject(source.project)
      if (input.approvalSettingsRevision !== current.revision || input.approvalSettingsProject !== source.project ||
          input.approvalSettingsTenure !== tenureOf(source)) {
        fail('approval-policy-changed', 409, '发起审批前，项目设置或来源岗位任期已变化')
      }
    }
    const main = requestMainPost(book, source.project)
    if (main.ownerSessionId === actor.id) fail(approval ? 'approval-self-review-forbidden' : 'request-self-review-forbidden', 403)
    const questions = approval?.kind === 'sandbox' ? [] : requestQuestions(input)
    const operationId = requireText(input?.operationId, 'operationId', 200)
    const principalKey = `session:${actor.id}`
    const sourceTenure = tenureOf(source)
    const operation = approval ? 'approval.open' : 'request.open'
    const fingerprint = digestOf({ project: source.project, sourcePostId: source.postId, questions,
      ...(approval ? { approval, sourceTenure } : {}) })
    const existing = one('SELECT fingerprint, result FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principalKey, operation, operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('operation-conflict', 409, '同一 operationId 的提问内容不同')
      // 重放也要求来自原来源实例/代次：新宿主不能拿旧 pending。
      expireRequests(now(), book)
      const replay = JSON.parse(existing.result)
      const replayRow = requestRow(replay.requestId)
      if (
        !replayRow ||
        replayRow.source_session !== actor.id ||
        replayRow.source_instance !== sessionRow.instance ||
        textOf(replayRow.source_generation) !== textOf(actor.generation) ||
        requestSourceStale(replayRow, book)
      ) {
        fail('request-source-stale', 409, '原提问的宿主实例/代次已被替换，不能重放旧 pending', {
          hint: '请用新的 operationId 在当前代次重新发起提问',
        })
      }
      if (replayRow.state !== 'pending') {
        fail(
          replayRow.state === 'expired' ? 'request-expired' : 'request-not-pending',
          409,
          `原提问当前状态是 ${replayRow.state}，不能按 pending 重放`,
        )
      }
      return { ...replay, replayed: true }
    }
    if (approval && one(`SELECT id FROM requests WHERE source_instance=? AND source_generation=? AND source_session=?
      AND approval_kind=? AND host_call=?`, sessionRow.instance, textOf(actor.generation), actor.id, approval.kind, approval.bindingId)) {
      fail('approval-invocation-already-registered', 409, '该原生调用已有审批记录')
    }
    const requestId = stableId('req_', approval ? [actor.id, operationId, operation] : [actor.id, operationId])
    const created = now()
    const expires = created + requestTtlMs
    const deliveryId = stableId('dly_', ['request', requestId])
    const targetSession = main.ownerSessionId || null
    const targetTenure = targetSession ? tenureOf(main) : null
    const requestData = { requestId, project: source.project, sourcePostId: source.postId, ...(approval ? { approvalKind: approval.kind } : {}) }
    run(`INSERT INTO requests (id, project, source_post, source_session, source_instance, source_generation,
           target_post, questions, state, created, expires, approval_kind, approval_context, host_call, source_tenure)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?)`,
    requestId, source.project, source.postId, actor.id, sessionRow.instance, textOf(actor.generation),
    main.postId, JSON.stringify(questions), created, expires, approval?.kind ?? null,
    approval ? JSON.stringify(approval.context) : null, approval?.bindingId ?? null, sourceTenure)
    // 通知载荷只有 ID：问题正文只在 request.list/answer 的主岗通道里出现。
    run(`INSERT INTO deliveries (id, message_id, kind, request_id, scope_layer, scope_project, sender_session, sender_post,
           target_type, target_id, target_session, target_post, tenure, state, policy, requested_policy, intent,
           attempts, created, ready, updated, evidence, text, data)
         VALUES (?, NULL, 'request', ?, 'project', ?, ?, ?, 'post', ?, ?, ?, ?, 'queued', ?, ?, 'question',
           0, ?, ?, ?, NULL, ?, ?)`,
    deliveryId, requestId, source.project, actor.id, source.postId, main.postId, targetSession, main.postId,
    targetTenure, approval ? 'wake' : 'inject', approval ? 'wake' : 'inject', created, created, created,
    approval ? '待处理原生审批 ' + requestId : '待答原生提问 ' + requestId, JSON.stringify({ request: requestData }))
    auditRequest(requestId, 'open', actor.id, sourceTenure, operationId, {
      sourcePostId: source.postId, targetPostId: main.postId, questionCount: questions.length, ...(approval ? { kind: approval.kind } : {}),
    })
    const result = {
      ok: true,
      operationId,
      replayed: false,
      requestId,
      project: source.project,
      state: 'pending',
      expiresAt: iso(expires),
    }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principalKey, operation, operationId, fingerprint, JSON.stringify(result), created)
    return result
  }

  function listRequests(actor, input) {
    requireSessionActor(actor)
    const project = requireText(input?.project, 'project', 200)
    const book = snapshot()
    const access = accessOf(book, actor.id)
    requireRequestMain(book, access, project)
    expireRequests(now(), book)
    const limit = Math.max(1, Math.min(50, Number(input?.limit) || 20))
    const rows = all("SELECT * FROM requests WHERE project = ? AND approval_kind IS NULL AND state = 'pending' AND expires > ? ORDER BY created, rowid LIMIT ?",
      project, now(), limit)
    return {
      ok: true,
      requests: rows.map((row) => ({
        requestId: row.id,
        project: row.project,
        sourcePostId: row.source_post,
        questions: JSON.parse(row.questions),
        state: row.state,
        expiresAt: iso(row.expires),
      })),
    }
  }

  function answerRequest(actor, input) {
    requireSessionActor(actor)
    const book = snapshot()
    const access = accessOf(book, actor.id)
    return recordRequestAnswer(input, (row) => {
      const main = requireRequestMain(book, access, row.project)
      return { principal: 'session:' + actor.id, id: actor.id, tenure: tenureOf(main) }
    })
  }

  function requestUserScope(project, grants) {
    if (!Array.isArray(grants?.manageProjects) || !grants.manageProjects.includes(project)) {
      fail('request-not-found', 404, '在授权范围内找不到此项目的提问')
    }
  }

  function userRequestItem(row, stamp, book = snapshot()) {
    const expired = row.state === 'pending' && (Number(row.expires) <= stamp || requestSourceStale(row, book))
    return {
      requestId: row.id,
      project: row.project,
      kind: 'question',
      sourcePostId: row.source_post,
      questions: JSON.parse(row.questions),
      state: expired ? 'expired' : row.state,
      createdAt: iso(row.created),
      expiresAt: iso(row.expires),
      canAnswer: !expired && row.state === 'pending',
      ...(row.answered == null ? {} : { answeredAt: iso(row.answered) }),
    }
  }

  function queryUserRequests(input, grants) {
    const project = requireText(input?.project, 'project', 200)
    requestUserScope(project, grants)
    const limit = input?.limit ?? 20
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) fail('invalid-request-limit', 400)
    const stamp = now()
    const book = snapshot()
    const rows = all(`SELECT r.* FROM requests r
      JOIN instances i ON i.instance=r.source_instance AND i.generation=r.source_generation
      JOIN sessions s ON s.session=r.source_session AND s.instance=r.source_instance AND s.generation=r.source_generation
      WHERE r.project=? AND r.approval_kind IS NULL AND r.state='pending' AND r.expires>? ORDER BY r.created, r.id`, project, stamp)
      .filter((row) => !requestSourceStale(row, book))
    return { ok: true, project, requests: rows.slice(0, limit).map((row) => userRequestItem(row, stamp, book)), hasMore: rows.length > limit }
  }

  function getUserRequest(input, grants) {
    const row = requestRow(requireText(input?.requestId, 'requestId', 200))
    if (!row || row.approval_kind) fail('request-not-found', 404, '在授权范围内找不到此提问')
    requestUserScope(row.project, grants)
    return { ok: true, request: userRequestItem(row, now()) }
  }

  function answerUserRequest(input, grants) {
    return recordRequestAnswer(input, (row) => {
      requestUserScope(row.project, grants)
      const id = 'user:' + requireText(grants.actorId, 'actorId', 200)
      return { principal: id, id, tenure: null }
    })
  }

  function recordRequestAnswer(input, resolveReviewer) {
    const requestId = requireText(input?.requestId, 'requestId', 200)
    const operationId = requireText(input?.operationId, 'operationId', 200)
    const fingerprint = digestOf({ requestId, answer: input?.answer ?? null })
    const row = requestRow(requestId)
    if (!row || row.approval_kind) fail('request-not-found', 404, '没有这个原生提问')
    const { principal: principalKey, id: reviewer, tenure } = resolveReviewer(row)
    const existing = one('SELECT fingerprint, result FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principalKey, 'request.answer', operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('operation-conflict', 409, '同一 operationId 的答案不同')
      return { ...JSON.parse(existing.result), replayed: true }
    }
    expireRequests(now())
    const fresh = requestRow(requestId)
    if (fresh.state === 'answered') fail('request-already-answered', 409, '这个提问已经有决定了')
    if (fresh.state === 'cancelled') fail('request-cancelled', 409, '这个提问已取消')
    if (fresh.state === 'expired') fail('request-expired', 409, '这个提问已过期', {
      hint: '超期 fail closed；请让来源岗位重新发起',
    })
    if (fresh.state !== 'pending') fail('request-not-pending', 409, `提问当前状态是 ${fresh.state}`)
    const questions = JSON.parse(fresh.questions)
    const answers = requestAnswers(input?.answer, questions)
    const stamp = now()
    const changed = run(`UPDATE requests SET state='answered', answered=?, answered_by=?, answered_tenure=?, answer=?
         WHERE id=? AND state='pending'`, stamp, reviewer, tenure, JSON.stringify({ answers }), requestId)
    if (!changed.changes) fail('request-already-answered', 409, '这个提问已经被并发处理')
    closeRequestDeliveries(requestId, 'answered', 'request-answer')
    auditRequest(requestId, 'answer', reviewer, tenure, operationId, { answerCount: answers.length })
    const result = {
      ok: true,
      operationId,
      replayed: false,
      requestId,
      state: 'answered',
      answeredAt: iso(stamp),
      note: 'answered 只表示通信核心已记录决定；不代表来源会话已经拿到答复。',
    }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principalKey, 'request.answer', operationId, fingerprint, JSON.stringify(result), stamp)
    return result
  }

  function sourceIdentityOf(row, actor) {
    if (!row || row.source_session !== actor.id) fail('request-not-found', 404, '没有这个原生提问')
    const instance = one('SELECT * FROM instances WHERE instance = ?', row.source_instance)
    const session = one('SELECT * FROM sessions WHERE session = ?', row.source_session)
    const actorInstance = textOf(actor.instance)
    const actorGeneration = textOf(actor.generation)
    const stale = !instance ||
      textOf(instance.generation) !== row.source_generation ||
      !session ||
      session.instance !== row.source_instance ||
      textOf(session.generation) !== row.source_generation ||
      actorInstance !== row.source_instance ||
      actorGeneration !== row.source_generation
    if (stale) {
      fail('request-source-stale', 409, '原提问宿主实例/代次已被替换，不能读取或取消这个请求', {
        hint: '旧请求不会执行到新的主岗决定上；请让来源岗位在新代次重新发起',
        details: { sourceInstance: row.source_instance, sourceGeneration: row.source_generation },
      })
    }
  }

  function getRequest(actor, input) {
    requireSessionActor(actor)
    expireRequests(now())
    const row = requestRow(requireText(input?.requestId, 'requestId', 200))
    if (row?.approval_kind) fail('request-not-found', 404, '没有这个原生提问')
    sourceIdentityOf(row, actor)
    const result = { ok: true, requestId: row.id, state: row.state, expiresAt: iso(row.expires) }
    if (row.state === 'answered') {
      result.answeredAt = iso(row.answered)
      // 决定已记录、审计保留，但过了原答复有效期就不再交付答案。
      if (now() >= Number(row.expires) || requestSourceStale(row)) {
        result.answerExpired = true
      } else {
        const answer = parseJson(row.answer, { answers: [] }) || { answers: [] }
        result.answer = { answers: answer.answers ?? [] }
        result.answerSource = questionAnswerSource(row)
      }
    }
    return result
  }

  function questionAnswerSource(row) {
    if (!row.answered_by) return null
    return {
      requestId: row.id,
      kind: row.answered_by.startsWith('user:') ? 'workspace-owner' : 'project-main',
      ...(row.answered_tenure ? { postId: row.target_post, tenure: row.answered_tenure } : {}),
      answeredAt: iso(row.answered),
    }
  }

  function cancelRequest(actor, input) {
    requireSessionActor(actor)
    const requestId = requireText(input?.requestId, 'requestId', 200)
    // 最初约定允许只带 {actor,requestId}；缺省 operationId 由 requestId 确定，重试天然幂等。
    const operationId = textOf(input?.operationId) || `request.cancel:${requestId}`
    expireRequests(now())
    const row = requestRow(requestId)
    // 先验证原宿主/实例/代次：旧代次和其他会话不能触发重放或取消。
    sourceIdentityOf(row, actor)
    if (row.state === 'answered' || row.state === 'decided') fail('request-already-answered', 409, '已记录的决定不能撤销')
    if (row.state === 'expired') fail('request-expired', 409, '请求已过期，不能取消')
    const principalKey = `session:${actor.id}`
    const fingerprint = digestOf({ requestId })
    const existing = one('SELECT fingerprint, result FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principalKey, 'request.cancel', operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('operation-conflict', 409, '同一 operationId 的取消对象不同')
      return { ...JSON.parse(existing.result), replayed: true }
    }
    const stamp = now()
    const tenure = tenureOf(requireSourcePost(row))
    if (row.state === 'cancelled') {
      const unchanged = {
        ok: true, operationId, replayed: false, requestId, state: 'cancelled',
        cancelledAt: iso(row.cancelled), cancelledDeliveries: 0, unchanged: true,
      }
      run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
        principalKey, 'request.cancel', operationId, fingerprint, JSON.stringify(unchanged), stamp)
      return unchanged
    }
    const cancelled = closeRequestDeliveries(requestId, 'cancelled', 'request-cancel')
    run(`UPDATE requests SET state='cancelled', cancelled=?, cancelled_by=?, cancelled_tenure=? WHERE id=? AND state='pending'`,
      stamp, actor.id, tenure, requestId)
    auditRequest(requestId, 'cancel', actor.id, tenure, operationId, { cancelledDeliveries: cancelled })
    const result = {
      ok: true,
      operationId,
      replayed: false,
      requestId,
      state: 'cancelled',
      cancelledAt: iso(stamp),
      cancelledDeliveries: cancelled,
      note: '取消只停止未开始的待办通知；已记录的决定不能追溯撤销。',
    }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principalKey, 'request.cancel', operationId, fingerprint, JSON.stringify(result), stamp)
    return result
  }

  function requireSourcePost(row) {
    const book = snapshot()
    const post = book.byId.get(row.source_post)
    if (!post) fail('request-source-post-missing', 409, '原提问岗位已不存在')
    return post
  }

  function resolveApprovalSettings(actor) {
    requireSessionActor(actor, { touch: false })
    const book = snapshot()
    const source = requestSource(book, actor)
    return { ok: true, project: source.project, tenure: tenureOf(source), ...approvalSettings.forProject(source.project) }
  }

  function openApproval(actor, input) {
    const kind = input?.kind
    if (!['sandbox', 'user-question'].includes(kind)) fail('invalid-approval-kind', 400)
    if (typeof input?.bindingId !== 'string') fail('invalid-approval-binding', 400)
    const bindingId = requireText(input.bindingId, 'bindingId', 256)
    const context = {}
    if (kind === 'sandbox') {
      if (typeof input?.toolName !== 'string' || input.questions !== undefined) fail('invalid-approval-context', 400)
      context.toolName = requireText(input.toolName, 'toolName', 120)
      if (!['workspace-write', 'danger-full-access'].includes(input.targetMode)) fail('invalid-approval-context', 400)
      context.targetMode = input.targetMode
      if (input.reason !== undefined) {
        if (typeof input.reason !== 'string') fail('invalid-approval-context', 400)
        context.reason = requireText(input.reason, 'reason', 1000)
      }
    } else if (input?.toolName !== undefined || input?.reason !== undefined || input?.targetMode !== undefined) {
      fail('invalid-approval-context', 400)
    }
    return openRequest(actor, input, { kind, bindingId, context })
  }

  function approvalRow(input) {
    const row = requestRow(requireText(input?.requestId, 'requestId', 200))
    if (!row?.approval_kind) fail('approval-not-found', 404, '找不到该原生审批')
    return row
  }

  function approvalSourceCurrent(row, book) {
    return !requestSourceStale(row, book)
  }

  function approvalReviewerCurrent(row, book) {
    if (row.answered_tenure == null) return true
    const main = book.byId.get(row.target_post)
    return main?.ownerSessionId === row.answered_by && !main.terminatedAt && tenureOf(main) === row.answered_tenure
  }

  function approvalItem(row, book, stamp) {
    const expired = ['pending', 'decided'].includes(row.state) && row.consumed == null &&
      (stamp >= row.expires || !approvalSourceCurrent(row, book) || !approvalReviewerCurrent(row, book))
    const state = expired && row.state === 'pending' ? 'expired' : row.state
    return {
      requestId: row.id, kind: row.approval_kind, scope: { layer: 'project', project: row.project },
      sourcePostId: row.source_post, targetPostId: row.target_post, state, expiresAt: iso(row.expires),
      createdAt: iso(row.created), canDecide: state === 'pending',
      ...(row.approval_kind === 'sandbox' ? { context: JSON.parse(row.approval_context) } : { questions: JSON.parse(row.questions) }),
      ...(row.answered != null ? { decision: parseJson(row.answer)?.decision, decidedAt: iso(row.answered), decidedBy: row.answered_by } : {}),
      ...(row.consumed != null ? { consumedAt: iso(row.consumed) } : {}),
      ...(expired && row.state === 'decided' ? { decisionExpired: true } : {}),
    }
  }

  function projectApprovalView(row, book, stamp) {
    const item = approvalItem(row, book, stamp)
    const canMatchNative = row.approval_kind === 'user-question' && item.decision === 'allow-user' &&
      row.consumed != null && approvalSourceCurrent(row, book)
    return { ...item, handling: { kind: 'workbench' }, requiresUserAttention: false,
      ...(canMatchNative && row.host_call ? { nativeBinding: { sessionId: row.source_session, callId: row.host_call } } : {}) }
  }

  function queryApprovals(input, projects, book, owner = false) {
    const limit = input?.limit ?? 20
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) fail('invalid-request-limit', 400)
    const state = input?.state ?? 'pending'
    if (!['pending', 'decided', 'cancelled', 'expired', 'all'].includes(state)) fail('invalid-approval-state', 400)
    const projectSet = JSON.stringify(projects)
    const where = 'project IN (SELECT value FROM json_each(?)) AND approval_kind IS NOT NULL'
    const cursor = input?.after == null ? null : one(`SELECT id, created FROM requests WHERE ${where} AND id=?`,
      projectSet, requireText(input.after, 'after', 200))
    if (input?.after != null && !cursor) fail('invalid-approval-cursor', 400)
    const stamp = now()
    const recentFirst = owner && state === 'all'
    const order = recentFirst ? 'DESC' : 'ASC'
    const operator = recentFirst ? '<' : '>'
    const coarseState = state === 'all' ? null : state === 'expired' ? 'pending' : state
    const rows = statement(`SELECT * FROM requests WHERE ${where}
      AND (? IS NULL OR (created,id)${operator}(?,?))
      AND (? IS NULL OR state=? OR (?='expired' AND state='expired'))
      ORDER BY created ${order},id ${order}`).iterate(projectSet, cursor?.created ?? null, cursor?.created ?? null,
      cursor?.id ?? null, coarseState, coarseState, state)
    const items = []
    for (const row of rows) {
      const item = owner ? projectApprovalView(row, book, stamp) : approvalItem(row, book, stamp)
      if (state !== 'all' && item.state !== state) continue
      items.push(item)
      if (items.length > limit) break
    }
    const approvals = items.slice(0, limit)
    return { ok: true, approvals, nextCursor: items.length > limit ? approvals.at(-1).requestId : null }
  }

  function listApprovals(actor, input) {
    requireSessionActor(actor, { touch: false })
    const project = requireText(input?.project, 'project', 200)
    const book = snapshot()
    requireRequestMain(book, accessOf(book, actor.id), project)
    return { ...queryApprovals(input, [project], book), project }
  }

  function approvalUserScope(project, grants) {
    if (!Array.isArray(grants?.manageProjects) || !grants.manageProjects.includes(project)) fail('approval-not-found', 404)
  }

  function queryUserApprovals(input, grants) {
    if (input?.layer === 'workspace') {
      if (input.project != null) fail('invalid-approval-scope', 400)
      if (grants?.workspace !== true) fail('approval-not-found', 404)
      const projects = Array.isArray(grants.manageProjects) ? grants.manageProjects : []
      return { ...queryApprovals(input, projects, snapshot(), true), scope: { layer: 'workspace' } }
    }
    if (input?.layer != null && input.layer !== 'project') fail('invalid-approval-scope', 400)
    const project = requireText(input?.project, 'project', 200)
    approvalUserScope(project, grants)
    return { ...queryApprovals(input, [project], snapshot(), true), project, scope: { layer: 'project', project } }
  }

  function getUserApproval(input, grants) {
    const row = approvalRow(input)
    approvalUserScope(row.project, grants)
    const audit = all('SELECT action, actor_session, at FROM request_audit WHERE request_id=? ORDER BY id', row.id)
      .map((entry) => ({ action: entry.action, actorId: entry.actor_session, at: iso(entry.at) }))
    return { ok: true, approval: projectApprovalView(row, snapshot(), now()), audit }
  }

  function decideApproval(actor, input) {
    requireSessionActor(actor)
    const row = approvalRow(input)
    const book = snapshot()
    const main = requireRequestMain(book, accessOf(book, actor.id), row.project)
    if (row.source_session === actor.id) fail('approval-self-review-forbidden', 403)
    return recordApprovalDecision(row, input, book, 'session:' + actor.id, actor.id, tenureOf(main))
  }

  function decideUserApproval(input, grants) {
    const row = approvalRow(input)
    approvalUserScope(row.project, grants)
    const principal = 'user:' + requireText(grants.actorId, 'actorId', 200)
    return recordApprovalDecision(row, input, snapshot(), principal, principal, null)
  }

  function recordApprovalDecision(row, input, book, principal, reviewer, tenure) {
    const operationId = requireText(input?.operationId, 'operationId', 200)
    const decision = input?.decision
    const allowed = row.approval_kind === 'sandbox' ? ['allow-once', 'reject'] : ['allow-user', 'reject', 'answer']
    if (!allowed.includes(decision) || (decision !== 'answer' && input.answer !== undefined)) fail('invalid-approval-decision', 400)
    const answer = decision === 'answer' ? { answers: requestAnswers(input.answer, JSON.parse(row.questions)) } : null
    const fingerprint = digestOf({ requestId: row.id, decision, answer })
    const existing = one('SELECT fingerprint, result FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principal, 'approval.decide', operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('operation-conflict', 409, '同一操作号的审批内容不同')
      return { ...JSON.parse(existing.result), replayed: true }
    }
    const stamp = now()
    if (stamp >= row.expires || !approvalSourceCurrent(row, book)) fail('approval-source-closed', 409, '原生调用已过期或来源任期已改变')
    if (row.state !== 'pending') fail('approval-not-pending', 409, '已有决定或原调用已关闭')
    run(`UPDATE requests SET state='decided', answered=?, answered_by=?, answered_tenure=?, answer=?
      WHERE id=? AND state='pending'`, stamp, reviewer, tenure, JSON.stringify({ decision, ...(answer ? { answer } : {}) }), row.id)
    closeRequestDeliveries(row.id, 'decided', 'approval-decision')
    auditRequest(row.id, 'decide', reviewer, tenure, operationId, { decision })
    const result = { ok: true, requestId: row.id, operationId, state: 'decided', decision, decidedAt: iso(stamp), replayed: false }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principal, 'approval.decide', operationId, fingerprint, JSON.stringify(result), stamp)
    return result
  }

  function approvalForHost(actor, input, consume = false) {
    requireSessionActor(actor, { touch: consume })
    const row = approvalRow(input)
    sourceIdentityOf(row, actor)
    if (input.bindingId !== row.host_call) fail('approval-binding-mismatch', 403)
    const stamp = now()
    const book = snapshot()
    if (stamp >= row.expires || !approvalSourceCurrent(row, book)) fail('approval-source-closed', 409)
    const result = { ok: true, requestId: row.id, state: row.state, expiresAt: iso(row.expires) }
    if (!consume) return result
    if (row.state !== 'decided' || row.consumed != null) fail('approval-not-consumable', 409)
    if (!approvalReviewerCurrent(row, book)) fail('approval-reviewer-changed', 409, '审批后项目主岗已换任，原决定不会交给宿主')
    run('UPDATE requests SET consumed=? WHERE id=? AND consumed IS NULL', stamp, row.id)
    auditRequest(row.id, 'consume', actor.id, row.source_tenure, null, { kind: row.approval_kind })
    const decision = JSON.parse(row.answer)
    return { ...result, ...decision, consumedAt: iso(stamp),
      ...(decision.decision === 'answer' ? { answerSource: questionAnswerSource(row) } : {}) }
  }

  // ───────────────────────────── 目录

  function directory(actor) {
    requireSessionActor(actor)
    const book = snapshot()
    const access = accessOf(book, actor.id)
    const peers = handoffPeers(book, actor.id, topologyOf)
    if (!access.posts.length && !peers.length) fail('no-post', 403, '无岗会话没有可查看的目录')
    const routing = { book, access, topologyOf, knownProject, postsLinked, peers }

    const ownProjects = new Set(access.projects)
    const listedPosts = book.active
      .filter((post) => {
        if (post.layer === 'system') return access.canSystem
        return ownProjects.has(post.project) || (access.canSystem && post.layer === 'project')
      })
      .sort((left, right) => {
        const ownLeft = ownProjects.has(left.project) ? 0 : 1
        const ownRight = ownProjects.has(right.project) ? 0 : 1
        return ownLeft - ownRight || String(left.postId).localeCompare(String(right.postId))
      })

    const sessionsSeen = new Set()
    const posts = []
    const sessions = []
    const addSession = (sessionId, post, relationship) => {
      if (!sessionId || sessionsSeen.has(sessionId)) return
      sessionsSeen.add(sessionId)
      const verdict = canMessage({ ...routing, target: { type: 'session', id: sessionId } })
      const registered = one('SELECT last_seen FROM sessions WHERE session = ?', sessionId)
      const fresh = registered && now() - Number(registered.last_seen) < 120_000
      sessions.push({
        type: 'session', sessionId, project: post.project, postId: post.postId,
        relationship, presence: fresh ? 'online' : 'unknown', deliverable: verdict.ok, canMessage: verdict.ok, reason: verdict.reason,
        ...(verdict.routing ? { routing: verdict.routing } : {}),
      })
    }
    for (const post of listedPosts) {
      const verdict = canMessage({ ...routing, target: { type: 'post', id: post.postId } })
      const mayListSession = post.layer === 'system' ? access.systemProjects.has(post.project) : ownProjects.has(post.project)
      posts.push({
        type: 'post',
        postId: post.postId,
        project: post.project,
        name: post.name,
        layer: post.layer,
        state: post.ownerSessionId ? 'staffed' : 'vacant',
        owner: mayListSession && post.ownerSessionId
          ? { sessionId: post.ownerSessionId, tenure: tenureOf(post) }
          : null,
        canMessage: verdict.ok,
        reason: verdict.reason,
        ...(verdict.routing ? { routing: verdict.routing } : {}),
      })
      if (mayListSession) addSession(post.ownerSessionId, post, 'current')
    }
    for (const peer of peers) addSession(peer.sessionId, peer.post, peer.relationship)

    let scope
    if (access.systemProjects.size && !access.mainProjects.size) scope = { layer: 'system' }
    else {
      const handoffProjects = [...new Set(peers.map((peer) => peer.post.project))]
      scope = { layer: 'project', project: [...access.mainProjects][0] ?? access.projects[0] ?? (handoffProjects.length === 1 ? handoffProjects[0] : null) }
    }

    return { ok: true, scope, posts, sessions, count: { posts: posts.length, sessions: sessions.length } }
  }

  // ───────────────────────────── 收件箱 / 历史

  function deliveryOfMessage(messageId) {
    return one('SELECT * FROM deliveries WHERE message_id = ? ORDER BY created LIMIT 1', messageId)
  }

  function messageRouteMetadata(row) {
    const data = parseJson(row?.data, {}) || {}
    return {
      ...(data.routing ? { routing: data.routing } : {}),
      ...(data.forwardOfMessageId ? { forwardOfMessageId: data.forwardOfMessageId } : {}),
    }
  }

  function actualDeliveryMethod(evidence, claimSource) {
    if (evidence?.kind === 'inbox-tool' && claimSource === 'tool') return 'inbox-tool'
    if (evidence?.kind === 'host-call' && ['followup', 'inject', 'steer'].includes(evidence.mode)) {
      return evidence.mode === 'followup' && evidence.hostReason === 'codex-desktop-accepted' ? 'codex-desktop' : evidence.mode
    }
    return null
  }

  function recordMessageDelivery(messageId, state, recorded, source, evidenceKind = null, control = null, method = null) {
    const kind = RECEIPT_EVIDENCE.has(evidenceKind) ? evidenceKind : null
    run(`INSERT INTO message_delivery_events (message_id, state, recorded, source, evidence_kind, control_details, delivery_method)
         VALUES (?, ?, ?, ?, ?, ?, ?)`, messageId, state, recorded, source, kind, control ? JSON.stringify(control) : null, method)
    if (['accepted', 'paused', 'resumed', 'edited', 'cancelled', 'archived'].includes(state)) {
      const message = one('SELECT scope_layer, scope_project FROM messages WHERE id=?', messageId)
      activity.append(scopeOf(message.scope_layer, message.scope_project), recorded, { type: 'message.changed', messageId, state })
    }
  }

  function canManageDelivery(layer, project, grants) {
    return layer === 'system' ? grants?.manageSystem === true
      : layer === 'project' && Array.isArray(grants?.manageProjects) && grants.manageProjects.includes(project)
  }

  function canReadMessageScope(layer, project, grants) {
    return canManageDelivery(layer, project, grants) || (layer === 'system' ? grants?.system === true
      : layer === 'project' && Array.isArray(grants?.projects) && grants.projects.includes(project))
  }

  function queryPostHooks(input, grants) {
    const postId = requireText(input?.postId, 'postId', 200)
    const book = snapshot()
    const post = book.byId.get(postId)
    const layer = post?.layer === 'system' ? 'system' : 'project'
    if (!post || post.terminatedAt || !canReadMessageScope(layer, post.project, grants)) {
      fail('post-hooks-not-found', 404, '在授权范围内找不到此岗位')
    }

    const projectMain = layer === 'project' ? mainPostOf(book, post.project) : null
    const projectHooksEnabled = layer === 'project' && topologyOf(post.project) !== 'star'
    const rows = all(`SELECT h.id, h.project, h.scope_layer, h.target_post, h.event_types, h.disclosure_id,
        d.envelope AS disclosure_envelope FROM hooks h
      LEFT JOIN work_event_disclosures d ON d.id=h.disclosure_id AND d.revoked IS NULL
      WHERE h.status='active' AND (h.target_post=? OR (h.scope_layer='project' AND h.project=?))
      ORDER BY h.created,h.id`, postId, layer === 'project' ? post.project : null)
    const relations = []
    for (const row of rows) {
      const target = book.byId.get(row.target_post)
      if (!target || target.terminatedAt) continue
      const { id: hookId, disclosure_id: disclosureId, target_post: targetPostId } = row
      const to = { postId: targetPostId }
      if (row.scope_layer === 'system') {
        if (targetPostId === postId && canReadMessageScope('system', null, grants)) {
          relations.push({ hookId, direction: 'in', kind: 'system', from: { system: true }, to,
            eventTypes: parseJson(row.event_types, []), disclosureId: null })
        }
        continue
      }
      if (row.project !== post.project || layer !== 'project') continue
      if (disclosureId) {
        if (!projectMain || !row.disclosure_envelope) continue
        const eventType = parseJson(row.disclosure_envelope)?.eventType
        const relation = { hookId, kind: 'forwarded', from: { postId: projectMain.postId }, to,
          eventTypes: eventType ? [eventType] : [], disclosureId }
        if (targetPostId === postId) relations.push({ ...relation, direction: 'in' })
        if (projectMain.postId === postId && targetPostId !== postId) relations.push({ ...relation, direction: 'out' })
        continue
      }
      if (!projectHooksEnabled) continue
      const relation = { hookId, kind: 'project', to, eventTypes: parseJson(row.event_types, []), disclosureId: null }
      if (targetPostId === postId) relations.push({ ...relation, direction: 'in', from: { project: post.project } })
      else relations.push({ ...relation, direction: 'out', from: { postId } })
    }
    return { ok: true, postId, relations }
  }

  const queryManagement = createManagementQuery({ one, all, canRead: canReadMessageScope, canManage: canManageDelivery })

  function managementActor(grants) {
    const id = typeof grants?.actorId === 'string' ? grants.actorId.trim() : ''
    if (!id) fail('management-scope-denied', 403)
    return { id }
  }

  function userMessageItem(row, grants) {
    const canManage = canManageDelivery(row.scope_layer, row.scope_project, grants) && typeof grants?.actorId === 'string' && Boolean(grants.actorId.trim())
    const hasReceiverEvidence = ['visible', 'acknowledged'].includes(row.delivery_state) ||
      (row.delivery_state === 'delivered' && row.delivery_claim_source === 'tool')
    return {
      messageId: row.id,
      kind: row.draft_revision == null ? 'message' : 'draft',
      scope: scopeOf(row.scope_layer, row.scope_project),
      from: { postId: row.sender_post ?? null, sessionId: row.sender_session ?? null },
      to: { type: row.target_type, id: row.target_id, postId: row.target_post ?? null,
        sessionId: canManage && hasReceiverEvidence ? row.recipient_session ?? null : null },
      state: row.status,
      deliveryState: row.delivery_state ?? null,
      received: hasReceiverEvidence,
      paused: Boolean(row.paused),
      intent: row.intent,
      policy: row.policy,
      responseRequired: Boolean(row.response_required),
      summary: row.summary ?? '',
      cardAt: iso(row.card_at),
      createdAt: iso(row.created),
      updatedAt: iso(Math.max(row.updated ?? row.created, row.delivery_updated ?? 0, row.pause_updated ?? 0)),
      control: messageDeliveryControl(row, canManage),
      ...(row.draft_revision == null ? {} : { review: sendConfirmation.draftReview(row.draft_revision, row.status, canManage) }),
    }
  }

  const userMessageFrom = `FROM messages m
    LEFT JOIN deliveries d ON d.id=(SELECT id FROM deliveries WHERE message_id=m.id ORDER BY created, id LIMIT 1)
    LEFT JOIN message_delivery_pauses p ON p.message_id=m.id
    LEFT JOIN pending_message_sends origin ON origin.id=m.id AND origin.state='confirmed'
    LEFT JOIN message_history_archives a ON a.message_id=m.id`
  const userMessageColumns = `m.id, m.scope_layer, m.scope_project, m.sender_post, m.sender_session, m.target_type,
    m.target_id, m.target_post, m.status, m.intent, m.policy, m.response_required, m.created, m.updated,
    COALESCE(d.target_session, m.target_session) AS recipient_session, d.state AS delivery_state, d.updated AS delivery_updated,
    p.paused, p.revision AS pause_revision, p.updated AS pause_updated, d.claim_source AS delivery_claim_source,
    COALESCE(origin.created, m.created) AS card_at, substr(m.text, 1, 160) AS summary, NULL AS draft_revision,
    a.message_id IS NOT NULL AS archived`

  const userDraftColumns = `id, scope_layer, CASE WHEN scope_layer='project' THEN source_project END AS scope_project,
    json_extract(payload, '$.senderPost') AS sender_post, json_extract(payload, '$.sessionId') AS sender_session,
    json_extract(payload, '$.target.type') AS target_type, json_extract(payload, '$.target.id') AS target_id,
    CASE WHEN json_extract(payload, '$.target.type')='post' THEN json_extract(payload, '$.target.id') END AS target_post,
    state AS status, json_extract(payload, '$.intent') AS intent, json_extract(payload, '$.policy') AS policy,
    json_extract(payload, '$.responseRequired') AS response_required, created, updated,
    CASE WHEN json_extract(payload, '$.target.type')='session' THEN json_extract(payload, '$.target.id') END AS recipient_session,
    NULL AS delivery_state, NULL AS delivery_updated, 0 AS paused, NULL AS pause_revision, NULL AS pause_updated,
    NULL AS delivery_claim_source, created AS card_at, substr(json_extract(payload, '$.text'), 1, 160) AS summary, revision AS draft_revision,
    0 AS archived`

  function userMessageScope(input, grants) {
    const layer = input?.scope?.layer
    const rawProject = input?.scope?.project
    if (!['project', 'system', 'workspace'].includes(layer) || (layer !== 'project' && rawProject != null) ||
      (layer === 'project' && (typeof rawProject !== 'string' || !rawProject.trim()))) {
      fail('invalid-message-scope', 400, '请选择项目、体系层或整个体系的消息流')
    }
    if (layer === 'workspace') {
      if (grants?.workspace !== true) fail('message-scope-denied', 403, '无权查询整个体系的消息流')
      const projects = [...new Set([grants.projects, grants.manageProjects].flatMap((items) => Array.isArray(items) ? items : []))].sort()
      const includeSystem = canReadMessageScope('system', null, grants)
      return { scope: { layer }, projects, includeSystem }
    }
    const project = layer === 'project' ? requireText(rawProject, 'scope.project', 200) : null
    if (!canReadMessageScope(layer, project, grants)) fail('message-scope-denied', 403, '无权查询该消息流')
    return { scope: scopeOf(layer, project), projects: project ? [project] : [], includeSystem: layer === 'system' }
  }

  function queryMessages(input, grants) {
    const range = userMessageScope(input, grants)
    const { scope, projects, includeSystem } = range
    const limit = input?.limit ?? 20
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('invalid-message-limit', 400, '每页消息数必须为 1 到 100 的整数')
    if (input?.includeDrafts != null && typeof input.includeDrafts !== 'boolean') fail('invalid-message-filter', 400)
    const includeDrafts = input?.includeDrafts === true || input?.state === 'pending-confirmation'
    const args = []
    const clauses = []
    const filters = {}
    const canFilterRecipient = typeof grants?.actorId === 'string' && Boolean(grants.actorId.trim())
    const managedProjects = canFilterRecipient && Array.isArray(grants?.manageProjects) ? grants.manageProjects : []
    const receiverFilter = `(recipient_session = ? AND
      (delivery_state IN ('visible', 'acknowledged') OR (delivery_state='delivered' AND delivery_claim_source='tool')) AND
      ((scope_layer='project' AND scope_project IN (SELECT value FROM json_each(?))) OR (scope_layer='system' AND ?)))`
    for (const [key, column] of [
      ['fromPostId', 'sender_post'], ['fromSessionId', 'sender_session'], ['toPostId', 'target_post'],
      ['state', 'status'], ['deliveryState', 'delivery_state'], ['intent', 'intent'],
      ['postId', 'sender_post = ? OR target_post'],
    ]) {
      if (input?.[key] == null) continue
      const value = requireText(input[key], key, 200)
      filters[key] = value
      clauses.push(`(${column} = ?)`)
      args.push(value)
      if (key === 'postId') args.push(value)
    }
    for (const key of ['toSessionId', 'sessionId']) {
      if (input?.[key] == null) continue
      const value = requireText(input[key], key, 200)
      filters[key] = value
      if (key === 'sessionId') args.push(value)
      clauses.push(key === 'sessionId' ? `(sender_session=? OR ${receiverFilter})` : receiverFilter)
      args.push(value, JSON.stringify(managedProjects), Number(canFilterRecipient && grants?.manageSystem === true))
    }
    if (input?.receipt != null) {
      if (!['confirmed', 'unconfirmed'].includes(input.receipt)) fail('invalid-message-filter', 400, '接收确认筛选值无效')
      filters.receipt = input.receipt
      clauses.push(input.receipt === 'confirmed' ? "status='acknowledged'" : "status NOT IN ('acknowledged', 'pending-confirmation')")
    }
    const cursorScope = digestOf({ range, filters, includeDrafts }).slice(0, 24)
    if (input?.before != null) {
      const before = requireText(input.before, 'before', 250)
      const [id, signature, ...extra] = before.split('.')
      if ((signature !== undefined && signature !== cursorScope) || extra.length) fail('invalid-message-cursor', 400, '消息游标不属于当前范围或筛选')
      const cursor = one(`SELECT m.scope_layer, m.scope_project, COALESCE(origin.created, m.created) AS card_at
        FROM messages m LEFT JOIN pending_message_sends origin ON origin.id=m.id AND origin.state='confirmed' WHERE m.id=?`, id)
        ?? (includeDrafts && one(`SELECT scope_layer, CASE WHEN scope_layer='project' THEN source_project END AS scope_project,
          created AS card_at FROM pending_message_sends WHERE id=?`, id))
      const allowed = cursor && (cursor.scope_layer === 'system' ? includeSystem :
        cursor.scope_layer === 'project' && projects.includes(cursor.scope_project))
      if (!allowed) fail('invalid-message-cursor', 400, '消息分页游标不属于所选消息流')
      clauses.push('(card_at, id) < (?, ?)')
      args.push(cursor.card_at, id)
    }

    const allowedRange = (layer, project) => `((${layer}='project' AND ${project} IN (SELECT value FROM json_each(?))) OR (${layer}='system' AND ?))`
    const rangeArgs = [JSON.stringify(projects), Number(includeSystem)]
    const messageRange = `${allowedRange('m.scope_layer', 'm.scope_project')}
      AND NOT EXISTS (SELECT 1 FROM message_history_archives WHERE message_id=m.id)`
    const draftRange = allowedRange('scope_layer', 'source_project')
    const draftWhere = `WHERE state='pending-confirmation' AND ${draftRange}`
    const messageTotal = one(`SELECT count(*) AS count FROM messages m WHERE ${messageRange}`, ...rangeArgs).count
    const draftTotal = one(`SELECT count(*) AS count FROM pending_message_sends ${draftWhere}`, ...rangeArgs).count
    const drafts = includeDrafts ? `UNION ALL SELECT ${userDraftColumns} FROM pending_message_sends ${draftWhere}` : ''
    const rows = all(`WITH feed AS (SELECT ${userMessageColumns} ${userMessageFrom} WHERE ${messageRange} ${drafts})
      SELECT * FROM feed ${clauses.length ? `WHERE ${clauses.join(' AND ')}` : ''} ORDER BY card_at DESC, id DESC LIMIT ?`,
    ...rangeArgs, ...(includeDrafts ? rangeArgs : []), ...args, limit + 1)
    const messages = rows.slice(0, limit).map((row) => userMessageItem(row, grants))
    return { ok: true, scope, messages, totals: { messages: messageTotal, pendingDrafts: draftTotal, total: messageTotal + draftTotal },
      nextCursor: rows.length > limit ? `${messages.at(-1).messageId}.${cursorScope}` : null }
  }

  function getMessage(input, grants) {
    const messageId = requireText(input?.messageId, 'messageId', 200)
    const row = one(`SELECT ${userMessageColumns}, m.text, m.reply_to, m.correlation, m.requested_policy, d.data
      ${userMessageFrom} WHERE m.id=?`, messageId)
    if (!row || !canReadMessageScope(row.scope_layer, row.scope_project, grants)) {
      fail('message-not-found', 404, '在授权范围内找不到此消息')
    }
    return { ok: true, message: { ...userMessageItem(row, grants), text: row.text, replyTo: row.reply_to ?? null,
      correlationId: row.correlation ?? null, requestedPolicy: row.requested_policy ?? row.policy, ...messageRouteMetadata(row) } }
  }

  function messageDeliveryControl(row, canManage) {
    const { delivery_state: state, delivery_claim_source: claimSource } = row
    const paused = Boolean(row.paused)
    let boundary = 'closed'
    if (state === 'queued' || (state === 'claimed' && claimSource === 'background')) boundary = 'core'
    if (state === 'submitting' || (state === 'claimed' && claimSource !== 'background')) boundary = 'handoff'
    if (state === 'uncertain') boundary = 'unknown'
    if (state === 'delivered') boundary = claimSource === 'tool' ? 'receiver' : 'host'
    if (state === 'visible' || state === 'acknowledged') boundary = 'receiver'
    const archived = Boolean(row.archived)
    return {
      paused, revision: row.pause_revision ?? 0, updatedAt: row.pause_updated == null ? null : iso(row.pause_updated), boundary,
      canPause: canManage && !paused && boundary === 'core', canResume: canManage && paused && boundary === 'core',
      canEdit: canManage && paused && state === 'queued',
      canCancel: canManage && boundary === 'core',
      canArchive: canManage && !archived && ['failed', 'cancelled', ...DELIVERED_STATES].includes(state),
      archived,
    }
  }

  function changeMessageDelivery(input, grants, action) {
    const messageId = requireText(input?.messageId, 'messageId', 200)
    const actorId = requireText(typeof grants?.actorId === 'string' ? grants.actorId : null, 'actorId', 200)
    const operationId = requireText(input?.operationId, 'operationId', 200)
    const expectedRevision = input?.expectedRevision
    if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) fail('invalid-control-revision', 400)
    const reason = input?.reason == null ? null : requireText(typeof input.reason === 'string' ? input.reason : null, 'reason', 1000)
    const text = action === 'edit' ? messageText(typeof input.text === 'string' ? input.text : null) : null
    const row = one(`SELECT m.scope_layer, m.scope_project, d.id AS delivery_id, d.state AS delivery_state,
        m.text, a.message_id IS NOT NULL AS archived,
        d.claim_source AS delivery_claim_source, p.paused, p.revision AS pause_revision, p.updated AS pause_updated
      FROM messages m JOIN deliveries d ON d.message_id=m.id AND d.kind='message'
      LEFT JOIN message_history_archives a ON a.message_id=m.id
      LEFT JOIN message_delivery_pauses p ON p.message_id=m.id WHERE m.id=?`, messageId)
    if (!row || !canManageDelivery(row.scope_layer, row.scope_project, grants)) fail('message-not-found', 404, '在授权范围内找不到此消息')
    const principal = `user:${actorId}`
    const operation = 'message.delivery-control'
    const toggle = action === 'pause' || action === 'resume'
    const paused = action === 'pause'
    const fingerprint = digestOf(toggle ? { messageId, paused, expectedRevision, reason } : { messageId, action, expectedRevision, reason, text })
    const existing = one('SELECT fingerprint, result FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principal, operation, operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('operation-conflict', 409, '同一操作号的投递控制参数已变化')
      return { ...JSON.parse(existing.result), replayed: true }
    }

    let control = messageDeliveryControl(row, true)
    if (control.revision !== expectedRevision) fail('delivery-control-revision-conflict', 409, '请刷新投递控制状态后重试', { details: control })
    if (toggle && control.boundary !== 'core') {
      fail('delivery-outside-pause-boundary', 409, '核心已经无法保证暂停该次投递', { details: control })
    }
    if (action === 'edit' && !control.canEdit) fail('message-edit-requires-pause', 409, '只能编辑已在内核暂停的消息', { details: control })
    if (action === 'cancel' && !control.canCancel) fail('delivery-outside-cancel-boundary', 409, '投递已越过内核撤回边界', { details: control })
    if (action === 'archive' && !control.canArchive && !control.archived) {
      fail('message-not-archivable', 409, '只能归档投递已结束或已由宿主接受的消息', { details: control })
    }
    const changed = toggle ? control.paused !== paused
      : action === 'edit' ? row.text !== text
        : action === 'archive' ? !control.archived : true
    const stamp = now()
    if (changed) {
      const revision = control.revision + 1
      const nextPaused = toggle ? paused : action !== 'cancel' && control.paused
      let deliveryState = row.delivery_state
      let archive = control.archived
      run(`INSERT INTO message_delivery_pauses (message_id, paused, revision, updated) VALUES (?, ?, ?, ?)
           ON CONFLICT(message_id) DO UPDATE SET paused=excluded.paused, revision=excluded.revision, updated=excluded.updated`,
      messageId, Number(nextPaused), revision, stamp)
      if ((paused && row.delivery_state === 'claimed') || action === 'cancel') {
        deliveryState = action === 'cancel' ? 'cancelled' : 'queued'
        run(`UPDATE deliveries SET state=?, lease=NULL, until=NULL, worker=NULL, instance=NULL, generation=NULL,
             attempt_id=NULL, attempt_at=NULL, claim_source=NULL, updated=? WHERE id=?`, deliveryState, stamp, row.delivery_id)
      }
      if (action === 'edit') {
        run('INSERT INTO message_body_revisions (message_id, revision, previous_text) VALUES (?, ?, ?)', messageId, revision, row.text)
        run('UPDATE messages SET text=?, updated=? WHERE id=?', text, stamp, messageId)
        run('UPDATE deliveries SET text=?, updated=? WHERE id=?', text, stamp, row.delivery_id)
      }
      if (action === 'cancel') run("UPDATE messages SET status='cancelled', updated=? WHERE id=?", stamp, messageId)
      if (action === 'archive' || action === 'cancel') {
        run('INSERT INTO message_history_archives (message_id) VALUES (?)', messageId)
        archive = true
      }
      const state = { pause: 'paused', resume: 'resumed', edit: 'edited', cancel: 'cancelled', archive: 'archived' }[action]
      recordMessageDelivery(messageId, state, stamp, 'user-control', null, { actorId, operationId, reason, revision })
      control = messageDeliveryControl({ ...row, delivery_state: deliveryState, archived: archive, paused: nextPaused,
        pause_revision: revision, pause_updated: stamp }, true)
    }
    const result = { ok: true, messageId, operationId, changed, replayed: false, control }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principal, operation, operationId, fingerprint, JSON.stringify(result), stamp)
    return result
  }

  function queryMessageDelivery(input, grants) {
    const messageId = requireText(input?.messageId, 'messageId', 200)
    // One read snapshot for the current states and their timeline, including across processes.
    const rows = all(`SELECT m.scope_layer, m.scope_project, m.status, m.created, m.updated,
          d.id AS delivery_id, d.state AS delivery_state, d.updated AS delivery_updated, d.claim_source AS delivery_claim_source,
          d.target_session AS delivery_recipient, d.evidence AS delivery_evidence,
          d.data, (SELECT f.message_id FROM deliveries f WHERE f.kind='message'
            AND f.state NOT IN ('failed', 'cancelled') AND json_valid(f.data)
            AND json_extract(f.data, '$.forwardOfMessageId')=m.id) AS forwarded_message_id,
          p.paused, p.revision AS pause_revision, p.updated AS pause_updated, a.message_id IS NOT NULL AS archived,
          e.state AS event_state, e.recorded, e.source, e.evidence_kind, e.control_details, e.delivery_method
        FROM messages m
        LEFT JOIN deliveries d ON d.id=(SELECT id FROM deliveries WHERE message_id=m.id ORDER BY created, id LIMIT 1)
        LEFT JOIN message_delivery_pauses p ON p.message_id=m.id
        LEFT JOIN message_history_archives a ON a.message_id=m.id
        LEFT JOIN message_delivery_events e ON e.message_id=m.id
        WHERE m.id=? ORDER BY e.id`, messageId)
    const current = rows[0]
    const canManage = Boolean(current && canManageDelivery(current.scope_layer, current.scope_project, grants))
    const allowed = current && canReadMessageScope(current.scope_layer, current.scope_project, grants)
    if (!allowed) fail('message-not-found', 404, '在授权范围内找不到此消息')
    const canControl = canManage && typeof grants?.actorId === 'string' && Boolean(grants.actorId.trim())

    const timeline = rows.filter((row) => row.event_state).map((row) => ({
      state: row.event_state, recordedAt: iso(row.recorded), source: row.source, evidenceKind: row.evidence_kind,
      ...(row.control_details ? { control: parseJson(row.control_details) } : {}),
      ...(row.delivery_method ? { actualDeliveryMethod: row.delivery_method } : {}),
    }))
    const historyComplete = timeline[0]?.state === 'accepted'
    if (!historyComplete) {
      timeline.unshift({ state: 'accepted', recordedAt: iso(current.created), source: 'send', evidenceKind: null })
    }
    const evidence = parseJson(current.delivery_evidence)?.last
    const recordedMethod = timeline.findLast((entry) => entry.actualDeliveryMethod)?.actualDeliveryMethod
    const method = recordedMethod ?? (DELIVERED_STATES.includes(current.delivery_state) && DELIVERED_STATES.includes(evidence?.state)
      ? actualDeliveryMethod(evidence.value, current.delivery_claim_source) : null)
    const receiverKnown = ['visible', 'acknowledged'].includes(current.delivery_state) ||
      (current.delivery_state === 'delivered' && method === 'inbox-tool')
    return {
      ok: true,
      messageId,
      scope: scopeOf(current.scope_layer, current.scope_project),
      state: current.status,
      deliveryId: current.delivery_id ?? null,
      deliveryState: current.delivery_state ?? null,
      actualDeliveryMethod: method,
      received: receiverKnown,
      receiverSessionId: canControl && receiverKnown ? current.delivery_recipient : null,
      ...messageRouteMetadata(current),
      ...(current.forwarded_message_id ? { forwardedMessageId: current.forwarded_message_id } : {}),
      updatedAt: iso(current.delivery_updated ?? current.updated),
      control: messageDeliveryControl(current, canControl),
      historyComplete,
      timeline,
    }
  }

  function messageItem(row, sessionId) {
    const delivery = deliveryOfMessage(row.id)
    const bodyAvailable = row.sender_session === sessionId || DELIVERED_STATES.includes(delivery?.state)
    return {
      messageId: row.id,
      from: { sessionId: row.sender_session || null, postId: row.sender_post || null },
      to:
        row.target_type === 'post'
          ? { type: 'post', id: row.target_id, sessionId: delivery?.target_session ?? row.target_session }
          : { type: 'session', id: row.target_id },
      text: bodyAvailable ? row.text : null,
      bodyAvailable,
      ...messageRouteMetadata(delivery),
      paused: Boolean(one('SELECT paused FROM message_delivery_pauses WHERE message_id=?', row.id)?.paused),
      intent: row.intent,
      policy: row.policy,
      state: row.status,
      deliveryState: delivery?.state ?? null,
      deliveryId: delivery?.id ?? null,
      scope: scopeOf(row.scope_layer, row.scope_project),
      replyTo: row.reply_to || null,
      correlationId: row.correlation || null,
      createdAt: iso(row.created),
    }
  }

  function list(actor, input) {
    requireSessionActor(actor)
    const book = messageLedger(actor)
    const access = accessOf(book, actor.id)
    // 无岗/离岗会话仍能读**自己会话地址**的收发记录（契约 §4.3 末行、§14.3「旧任保留会话记录」）；
    // 岗位历史那部分由 postIds 决定，无岗时为空，自然不会泄露前任岗位消息。
    const box = textOf(input?.box) || 'inbox'
    if (!['inbox', 'history'].includes(box)) fail('invalid-box', 400, `不认识的收件箱：${box}`)
    const limit = Math.max(1, Math.min(100, Number(input?.limit) || 20))
    if (input?.pending === true) return pendingList(book, access, limit, input?.claim === true, actor)

    const postIds = JSON.stringify(access.postIds)
    const postTarget = "m.target_type='post' AND m.target_id IN (SELECT value FROM json_each(?))"
    const visible = box === 'inbox'
      ? `(${postTarget}) OR (m.target_type='session' AND m.target_id=?) OR
         EXISTS (SELECT 1 FROM deliveries d WHERE d.message_id=m.id AND d.target_session=?
           AND d.state IN ('delivered','visible','acknowledged'))`
      : `(${postTarget}) OR m.sender_session=? OR (m.target_type='post' AND m.sender_post IN (SELECT value FROM json_each(?)))`
    const args = [postIds, actor.id, box === 'inbox' ? actor.id : postIds]
    let anchor = null
    if (input?.before != null) {
      const before = requireText(input.before, 'before', 200)
      anchor = one(`SELECT m.created, m.id FROM messages m WHERE (${visible}) AND m.id=?`, ...args, before)
      if (!anchor) fail('invalid-message-cursor', 400, '消息游标不在当前收件范围内')
    }
    const pageSize = Math.trunc(limit)
    const rows = all(`SELECT m.* FROM messages m WHERE (${visible})
      AND (? IS NULL OR m.created<? OR (m.created=? AND m.id>?))
      ORDER BY m.created DESC, m.id LIMIT ?`, ...args, anchor?.created ?? null, anchor?.created ?? null,
    anchor?.created ?? null, anchor?.id ?? null, pageSize + 1)
    const messages = rows.slice(0, pageSize).map((row) => messageItem(row, actor.id))
    return { ok: true, box, pending: false, scope: access.projects.length ? { layer: 'project', project: access.projects[0] } : null,
      messages, count: messages.length, nextCursor: rows.length > pageSize ? messages.at(-1).messageId : null }
  }

  // Tool retrieval releases the body in the same transaction that enters submitting.
  // A preview releases only metadata. A release with no receipt expires to uncertain.
  function pendingList(book, access, limit, claim, actor) {
    let leaseOwner = null
    if (claim) {
      const registered = one('SELECT * FROM sessions WHERE session = ?', access.sessionId)
      const instanceRow = registered ? one('SELECT * FROM instances WHERE instance = ?', registered.instance) : null
      if (!registered || !instanceRow) fail('session-not-registered', 403, '会话未登记，不能用工具领取')
      leaseOwner = { instance: registered.instance, generation: textOf(actor.generation), worker: textOf(instanceRow.worker) || 'dsh' }
    }
    const rows = all(`SELECT * FROM deliveries d WHERE state='queued' AND kind='message' AND ready<=?
      AND NOT EXISTS (SELECT 1 FROM message_delivery_pauses p WHERE p.message_id=d.message_id AND p.paused=1)
      ORDER BY created, rowid`, now())
    const messages = []
    for (const row of rows) {
      if (messages.length >= limit) break
      const resolved = resolveDeliveryTarget(book, row)
      if (resolved.terminal) {
        if (claim) failDelivery(row, resolved.reason, 'list')
        continue
      }
      if (resolved.session !== access.sessionId) continue
      let delivery = row
      if (claim) {
        const nowMs = now()
        const lease = randomUUID()
        const attemptId = stableId('att_', [row.id, Number(row.attempts) + 1])
        const changed = run(
          `UPDATE deliveries SET state='submitting', target_session=?, target_post=?, tenure=?, lease=?, until=?,
             worker=?, instance=?, generation=?, attempts=attempts+1, attempt_id=?, attempt_at=?, claim_source='tool', updated=?
           WHERE id=? AND state='queued'`,
          resolved.session, resolved.postId, resolved.tenure, lease, nowMs + leaseMs,
          leaseOwner.worker, leaseOwner.instance, leaseOwner.generation, attemptId, nowMs, nowMs, row.id,
        )
        if (!changed.changes) continue
        delivery = deliveryRow(row.id)
      }
      const message = one('SELECT * FROM messages WHERE id = ?', row.message_id)
      messages.push({
        messageId: row.message_id,
        deliveryId: row.id,
        from: { sessionId: row.sender_session || null, postId: row.sender_post || null },
        to:
          row.target_type === 'post'
            ? { type: 'post', id: row.target_id, sessionId: resolved.session }
            : { type: 'session', id: row.target_id },
        text: claim ? row.text : null,
        bodyAvailable: claim,
        ...messageRouteMetadata(delivery),
        intent: row.intent,
        policy: row.policy,
        state: message?.status ?? 'accepted',
        deliveryState: delivery.state,
        pending: true,
        claimed: claim,
        lease: claim ? delivery.lease : null,
        attemptId: claim ? delivery.attempt_id : null,
        leaseExpiresAt: claim ? iso(delivery.until) : null,
        scope: scopeOf(row.scope_layer, row.scope_project),
        createdAt: iso(row.created),
      })
    }
    return { ok: true, box: 'inbox', pending: true, claimed: claim === true, messages, count: messages.length }
  }

  // ───────────────────────────── 明确确认

  /**
   * 确认只能由“真实送达”或“明确的工具领取”产生（p1 复核口径）：
   *   · delivered/visible/acknowledged：宿主已接收/已进入上下文/已确认；
   *   · claimed 且 claim_source=tool：接收方通过 comm_messages 工具明确领取了这条；
   *   · 单纯的后台 claim（claim_source=background）或 submitting 不代表会话已收到，不能确认。
   * 仅凭“当前任职”或“发送时快照”同样不能确认。
   */
  function acknowledge(actor, input) {
    requireSessionActor(actor)
    messageLedger(actor)
    const operationId = requireText(input?.operationId, 'operationId', 200)
    const messageId = requireText(input?.messageId, 'messageId', 200)
    const principalKey = `session:${actor.id}`
    const fingerprint = digestOf({ messageId })
    const existing = one('SELECT * FROM operations WHERE principal=? AND operation=? AND operation_id=?',
      principalKey, 'message.ack', operationId)
    if (existing) {
      if (existing.fingerprint !== fingerprint) fail('operation-conflict', 409, '同一 operationId 的确认对象不同')
      return { ...parseJson(existing.result, {}), replayed: true }
    }
    const message = one('SELECT * FROM messages WHERE id = ?', messageId)
    const delivery = message ? deliveryOfMessage(messageId) : null
    // 不是“真实送达/工具领取”给本会话的就当作不存在（不泄露存在性）。
    const receiver = Boolean(
      delivery &&
        delivery.target_session === actor.id &&
        (DELIVERED_STATES.includes(delivery.state) ||
          (delivery.state === 'claimed' && delivery.claim_source === 'tool' && Number(delivery.until) > now())),
    )
    if (!message || !receiver) {
      fail('message-not-found', 404, '没有已送达/已由工具领取给本会话的这条消息', {
        hint: '后台 claim 或 submitting 只证明适配器拿到了作业，不代表会话收到；确认需 delivered 或工具明确领取',
      })
    }
    if (TERMINAL_MESSAGE.includes(message.status)) fail('message-not-acknowledgeable', 409, '消息已失败或撤回，不能确认')
    const created = now()
    run("UPDATE messages SET status='acknowledged', updated=? WHERE id=?", created, messageId)
    if (delivery.state !== 'acknowledged') {
      run("UPDATE deliveries SET state='acknowledged', updated=?, until=?, evidence=? WHERE id=?",
        created, created, JSON.stringify({ kind: 'agent-ack', sessionId: actor.id, operationId, at: created }), delivery.id)
      recordMessageDelivery(messageId, 'acknowledged', created, 'ack', 'agent-ack', null,
        delivery.claim_source === 'tool' ? 'inbox-tool' : null)
      recordDeliveryActivity(delivery, 'acknowledged', created, { kind: 'agent-ack' })
    }
    const result = {
      ok: true,
      messageId,
      deliveryId: delivery?.id ?? null,
      state: 'acknowledged',
      status: 'acknowledged',
      replayed: false,
    }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principalKey, 'message.ack', operationId, fingerprint, JSON.stringify(result), created)
    return result
  }

  // ───────────────────────────── 投递作业

  function deliveryRow(id) {
    return one('SELECT * FROM deliveries WHERE id = ?', id)
  }

  function resolveDeliveryTarget(book, row) {
    if (row.target_type === 'post') {
      const post = book.byId.get(row.target_id)
      if (!post) return { terminal: 'failed', reason: 'post-not-found' }
      if (post.terminatedAt) return { terminal: 'failed', reason: 'post-terminated' }
      if (!post.ownerSessionId) return { terminal: 'failed', reason: 'post-vacant' }
      return { session: post.ownerSessionId, postId: post.postId, tenure: tenureOf(post) }
    }
    return { session: row.target_id, postId: row.target_post || null, tenure: row.tenure || null }
  }

  function eventDeliveryBlocker(row) {
    if (row.kind !== 'event') return null
    if (row.wait_id) return one("SELECT 1 FROM task_waits WHERE id=? AND state='ready'", row.wait_id) ? null : 'task-wait-closed'
    if (row.scope_layer === 'project' && !row.hook_id && !row.disclosure_id && parseJson(row.data)?.notification?.oversight) return null
    if (!row.hook_id || hookRow(row.hook_id)?.status !== 'active') return 'hook-revoked'
    if (row.scope_layer === 'project' && !row.disclosure_id && topologyOf(row.scope_project) === 'star') {
      return 'star-event-hooks-disabled'
    }
    if (row.disclosure_id && !one('SELECT 1 FROM work_event_disclosures WHERE id=? AND revoked IS NULL', row.disclosure_id)) {
      return 'disclosure-revoked'
    }
    return null
  }

  function jobOf(row, releaseBody = false) {
    const data = parseJson(row.data, {}) || {}
    const notification = data.notification ? { ...data.notification } : null
    if (notification && !releaseBody) {
      delete notification.body
      delete notification.summary
    }
    const scope = scopeOf(row.scope_layer, row.scope_project)
    const targetPostId = row.target_type === 'post' ? row.target_id : row.target_post || null
    const oversight = data.notification?.oversight
    if (oversight?.directPostIds?.length && scope.layer === 'project' && topologyOf(scope.project) === 'star') {
      // Keep prior handoffs and task readiness, but drop hooks blocked by the topology change.
      const routedPosts = new Set(all(`SELECT DISTINCT target_post FROM deliveries
        WHERE kind='event' AND scope_layer='project' AND scope_project=?
          AND CASE WHEN json_valid(data) THEN json_extract(data, '$.notification.eventId') END = ?
          AND (state IN ('submitting', 'delivered', 'visible', 'uncertain')
            OR (wait_id IS NOT NULL AND state IN ('queued', 'claimed')))`,
      scope.project, data.notification.eventId).map((delivery) => delivery.target_post))
      oversight.directPostIds = oversight.directPostIds.filter((postId) => routedPosts.has(postId))
    }
    return {
      ok: true,
      job: {
        deliveryId: row.id,
        jobId: row.id,
        messageId: row.message_id ?? '',
        attemptId: row.attempt_id || '',
        lease: row.lease || null,
        kind: row.kind,
        policy: row.policy,
        requestedPolicy: row.requested_policy || row.policy,
        intent: row.intent || 'task',
        ...(releaseBody ? { text: row.text || '' } : {}),
        sender: { sessionId: row.sender_session || null, postId: row.sender_post || null },
        target:
          row.target_type === 'post'
            ? { type: 'post', id: row.target_id, postId: row.target_id, sessionId: row.target_session || null }
            : { type: 'session', id: row.target_id, sessionId: row.target_session || row.target_id },
        targetSessionId: row.target_session || null,
        targetPostId,
        context: { postId: targetPostId ?? data.postId ?? null, tenure: row.tenure || null },
        scope,
        state: row.state,
        attempts: Number(row.attempts) || 0,
        createdAt: iso(row.created),
        ...(row.kind === 'message' ? messageRouteMetadata(row) : {}),
        ...(row.kind === 'notice'
          ? { change: data.change || null, notice: { postId: data.postId || null, operationId: data.operationId || null } }
          : {}),
        ...(row.kind === 'event' && notification ? { notification } : {}),
        ...(row.kind === 'request' && data.request ? { request: data.request } : {}),
      },
    }
  }

  function bumpMessageStatus(messageId, state) {
    const message = one('SELECT * FROM messages WHERE id = ?', messageId)
    if (!message) return null
    if (state === 'failed') {
      if (message.status === 'accepted') run("UPDATE messages SET status='failed', updated=? WHERE id=?", now(), messageId)
      return one('SELECT * FROM messages WHERE id = ?', messageId)
    }
    if (TERMINAL_MESSAGE.includes(message.status)) return message
    if ((MESSAGE_RANK[state] ?? -1) <= (MESSAGE_RANK[message.status] ?? -1)) return message
    run('UPDATE messages SET status=?, updated=? WHERE id=?', state, now(), messageId)
    return one('SELECT * FROM messages WHERE id = ?', messageId)
  }

  function applyDeliveryState(row, state, { evidence = null, source = 'finish', backoff = true } = {}) {
    const stamp = now()
    const evidenceRow = {
      ...(parseJson(row.evidence, {}) || {}),
      last: { source, state, at: stamp, ...(evidence ? { value: evidence } : {}) },
    }
    if (state === 'queued') {
      if (source === 'finish' && row.lease) evidenceRow.last.leaseDigest = digestOf(row.lease)
      run("UPDATE deliveries SET state='queued', ready=?, updated=?, lease=NULL, until=NULL, claim_source=NULL, evidence=? WHERE id=?",
        stamp + (backoff ? retryMs : 0), stamp, JSON.stringify(evidenceRow), row.id)
    } else {
      run('UPDATE deliveries SET state=?, updated=?, until=?, evidence=? WHERE id=?',
        state, stamp, state === 'uncertain' ? Number(row.until) || stamp : stamp, JSON.stringify(evidenceRow), row.id)
    }
    if (row.message_id) {
      const message = bumpMessageStatus(row.message_id, state)
      if (message && row.state !== state && REPORT_STATES.includes(state)) {
        const method = DELIVERED_STATES.includes(state) ? actualDeliveryMethod(evidence, row.claim_source) : null
        recordMessageDelivery(row.message_id, state, stamp, source, evidence?.kind, null, method)
      }
    }
    if (row.state !== state && REPORT_STATES.includes(state)) recordDeliveryActivity(row, state, stamp, evidence)
  }

  function recordDeliveryActivity(row, state, recorded, evidence) {
    if (row.kind !== 'message' && row.kind !== 'event') return
    const scope = scopeOf(row.scope_layer, row.scope_project)
    const notification = row.kind === 'event' ? parseJson(row.data)?.notification : null
    if (row.kind === 'event' && !notification) return

    const method = DELIVERED_STATES.includes(state) ? actualDeliveryMethod(evidence, row.claim_source)
      ?? (state === 'acknowledged' && row.claim_source === 'tool' ? 'inbox-tool' : null) : null
    const kind = RECEIPT_EVIDENCE.has(evidence?.kind) ? evidence.kind : null
    const received = (state === 'visible' && (kind === 'session-log' || kind === 'restart-reconcile')) ||
      (state === 'acknowledged' && kind === 'agent-ack') || (state === 'delivered' && method === 'inbox-tool')
    const dispatched = received || (state === 'delivered' && kind === 'host-call')
    const signals = []
    if (dispatched && !DELIVERED_STATES.includes(row.state)) signals.push('dispatch')
    const alreadyReceived = ['visible', 'acknowledged'].includes(row.state) || (row.state === 'delivered' && row.claim_source === 'tool')
    if (received && !alreadyReceived) signals.push('receive')

    const path = { fromPostId: row.sender_post ?? (notification?.stage === 'forwarded' ? parseJson(row.data)?.forwardingPostId ?? null : null), toPostId: row.target_post,
      toAddressType: row.target_type, ...(row.kind === 'message' ? messageRouteMetadata(row) : {}) }
    if (path.routing) path.routing = { mode: path.routing.mode, viaPostId: path.routing.viaPostId }
    activity.append(scope, recorded, { type: `${row.kind}.delivery`, state, deliveryId: row.id,
      ...(notification ? { eventId: notification.eventId, notificationId: notification.notificationId, sourceProject: notification.sourceProject }
        : { messageId: row.message_id }),
      evidenceKind: kind, actualDeliveryMethod: method, signals, path, ...(received ? { receiverSessionId: row.target_session } : {}) })
  }

  function failDelivery(row, reason, source) {
    applyDeliveryState(row, 'failed', { evidence: { reason }, source })
  }

  function expire(nowMs, book = snapshot()) {
    expireRequests(nowMs, book)
    for (const row of all("SELECT * FROM deliveries WHERE state='claimed' AND until IS NOT NULL AND until <= ?", nowMs)) {
      if (row.claim_source === 'tool') {
        // Earlier versions released the body while the job was still claimed.
        applyDeliveryState(row, 'uncertain', { evidence: { reason: 'legacy-tool-release-timeout' }, source: 'expire' })
        continue
      }
      // 租约到期说明适配器已经失联：作业从未交给宿主，可立即回队（不退避，避免每次 claim 都被推后 2 秒）。
      applyDeliveryState(row, 'queued', { evidence: { reason: 'lease-expired' }, source: 'expire', backoff: false })
    }
    for (const row of all("SELECT * FROM deliveries WHERE state='submitting' AND until IS NOT NULL AND until <= ?", nowMs)) {
      applyDeliveryState(row, 'uncertain', { evidence: { reason: 'submission-timeout', until: row.until }, source: 'expire' })
    }
  }

  // ───────────────────────────── 任职变更通知（换任连续性）

  function notice(post, session, change, key, tenure) {
    if (!session || session === 'human:local') return
    const noticeId = stableId('ntc_', ['notice', post.postId, session, change, key])
    const text =
      change === 'joined'
        ? `你已成为岗位 ${post.postId} 的现任负责人（tenure ${tenure}）。岗位消息会按新任职继续投递；旧任不再收到该岗位的后续消息。`
        : `岗位 ${post.postId} 已更换负责人（此前由你会话担任）。岗位消息将不再投递给你的会话。`
    run(`INSERT OR IGNORE INTO deliveries (id, message_id, kind, scope_layer, scope_project, sender_session, sender_post,
           target_type, target_id, target_session, target_post, tenure, state, policy, requested_policy, intent,
           attempts, created, ready, updated, evidence, text, data)
         VALUES (?, ?, 'notice', 'project', ?, NULL, NULL, 'session', ?, ?, ?, ?, 'queued', 'inject', 'inject', 'notice',
           0, ?, ?, ?, NULL, ?, ?)`,
    noticeId, noticeId, post.project, session, session, post.postId, tenure,
    now(), now(), now(), text,
    JSON.stringify({ postId: post.postId, name: post.name, change, operationId: key, tenure }))
  }

  /** 按 `history` 增量生成任职通知；首次启动**只建游标**，不群发历史（契约 §14.5）。 */
  function syncLedger(book) {
    const initialized = one("SELECT value FROM meta WHERE key='baseline'")?.value === '1'
    if (!initialized) {
      for (const post of book.posts) {
        const history = post.history ?? []
        run('INSERT INTO cursors (post, position, signature) VALUES (?, ?, ?) ON CONFLICT(post) DO UPDATE SET position=excluded.position, signature=excluded.signature',
          post.postId, history.length, history.length ? digestOf(history.at(-1)) : null)
      }
      run("INSERT INTO meta (key, value) VALUES ('baseline', '1') ON CONFLICT(key) DO UPDATE SET value='1'")
      return { baseline: true, notices: 0 }
    }
    let created = 0
    for (const post of book.posts) {
      const history = post.history ?? []
      const cursor = one('SELECT * FROM cursors WHERE post = ?', post.postId)
      const matches = !cursor
        ? history.length === 0
        : Number(cursor.position) === 0 || digestOf(history[Number(cursor.position) - 1]) === cursor.signature
      let offset = matches ? Number(cursor?.position ?? 0) : 0
      if (offset > history.length) offset = 0
      for (let index = offset; index < history.length; index += 1) {
        const entry = history[index]
        if (!entry || !entry.from || entry.from === entry.to) continue
        const key = String(entry.operationId ?? digestOf([post.postId, index, entry]))
        notice(post, entry.from, 'left', key, null)
        // joined 的 tenure 用这次换任自己的 operationId（核心停机期间连续换任也不会算错任期）。
        notice(post, entry.to, 'joined', key, key)
        created += 2
      }
      if (post.ownerSessionId && offset === history.length && !cursor) {
        // 建立 baseline 之后新开的岗位：history 可能为空，但有现任 ⇒ 给现任一条 joined 通知。
        notice(post, post.ownerSessionId, 'joined', String(post.since || post.postId), tenureOf(post))
        created += 1
      }
      run('INSERT INTO cursors (post, position, signature) VALUES (?, ?, ?) ON CONFLICT(post) DO UPDATE SET position=excluded.position, signature=excluded.signature',
        post.postId, history.length, history.length ? digestOf(history.at(-1)) : null)
    }
    return { baseline: false, notices: created }
  }

  // ───────────────────────────── 领取 / 开始 / 收敛 / 上报

  function claim(actor, input) {
    const { instance, worker, row: instanceRow } = requireServiceActor(actor, input)
    requireGeneration(instanceRow, actor)
    const session = requireText(input?.session, 'session', 200)
    const sessionRow = one('SELECT * FROM sessions WHERE session = ?', session)
    if (!sessionRow) fail('session-not-registered', 403, `会话未登记：${session}`)
    if (sessionRow.instance !== instance) fail('session-instance-mismatch', 403, '该会话由另一个适配器实例登记')

    const book = snapshot()
    expire(now(), book)
    syncLedger(book)
    const nowMs = now()
    const filters = [
      [input?.policies, POLICIES, 'invalid-claim-policies'],
      [input?.kinds, ['message', 'notice', 'event', 'request'], 'invalid-claim-kinds'],
    ].map(([requested, allowed, error]) => {
      if (requested === undefined) return JSON.stringify(allowed)
      if (!Array.isArray(requested) || !requested.length || requested.length > allowed.length ||
          requested.some((item) => !allowed.includes(item))) fail(error, 400)
      return JSON.stringify(requested)
    })
    // A backoff defers the job's queue position. Lease recovery keeps its original position.
    const candidates = all(
      `SELECT * FROM deliveries d WHERE state='queued' AND ready <= ?
       AND policy IN (SELECT value FROM json_each(?)) AND kind IN (SELECT value FROM json_each(?))
       AND NOT EXISTS (SELECT 1 FROM message_delivery_pauses p WHERE p.message_id=d.message_id AND p.paused=1)
       ORDER BY CASE kind WHEN 'notice' THEN 0 ELSE 1 END,
         CASE WHEN ready > updated THEN ready ELSE created END, created, rowid`,
      nowMs, ...filters,
    )
    for (const row of candidates) {
      const eventBlocker = eventDeliveryBlocker(row)
      if (eventBlocker) {
        failDelivery(row, eventBlocker, 'claim')
        continue
      }
      if (row.kind === 'request') {
        const request = row.request_id ? requestRow(row.request_id) : null
        if (!request || request.state !== 'pending') {
          failDelivery(row, 'request-closed', 'claim')
          continue
        }
      }
      const resolved = resolveDeliveryTarget(book, row)
      if (resolved.terminal) {
        // 事件/原生提问通知绑定岗位：空岗时保留等待后续任职，不判失败；岗位终结才失败。
        if ((row.kind === 'event' || row.kind === 'request') && resolved.reason === 'post-vacant') continue
        failDelivery(row, resolved.reason, 'claim')
        continue
      }
      if (resolved.session !== session) continue
      const lease = randomUUID()
      const attemptId = stableId('att_', [row.id, Number(row.attempts) + 1])
      const changed = run(
        `UPDATE deliveries SET state='claimed', target_session=?, target_post=?, tenure=?, lease=?, until=?,
           worker=?, instance=?, generation=?, attempts=attempts+1, attempt_id=?, attempt_at=?, claim_source='background', updated=?
         WHERE id=? AND state='queued'`,
        resolved.session, resolved.postId, resolved.tenure, lease, nowMs + leaseMs,
        worker, instance, actor.generation, attemptId, nowMs, nowMs, row.id,
      )
      if (!changed.changes) continue
      return jobOf(deliveryRow(row.id))
    }
    return { ok: true, job: null }
  }

  function verifyLease(row, worker, instance, lease) {
    const presented = textOf(lease)
    if (!presented || row.worker !== worker || row.instance !== instance || row.lease !== presented) {
      fail('lease-mismatch', 409, '租约不匹配：只有领取该作业的实例、在同一租约内才能继续', {
        hint: '租约过期或已被回收时，请等它回到 queued 后重新领取',
      })
    }
  }

  /** 已领取的作业绑定在“领取时的代次”上：新代次不能直接 start/finish/report，要走重启对账。 */
  function requireAttemptGeneration(row, actor) {
    const attemptGeneration = textOf(row.generation)
    if (attemptGeneration && attemptGeneration !== textOf(actor.generation)) {
      fail('generation-mismatch', 409, '该投递尝试属于上一个适配器代次', {
        hint: '重启后请用 delivery.reconcile 收口旧代次的作业；当前代次只处理自己领取的作业',
        details: { attemptGeneration, presented: textOf(actor.generation) || null },
      })
    }
  }

  function start(actor, input) {
    const { instance, worker, row: instanceRow } = requireServiceActor(actor, input)
    requireGeneration(instanceRow, actor)
    const row = deliveryRow(requireText(input?.deliveryId, 'deliveryId', 200))
    if (!row) fail('delivery-not-found', 404, '没有这个投递作业')
    if (row.message_id && one('SELECT 1 FROM message_delivery_pauses WHERE message_id=? AND paused=1', row.message_id)) {
      fail('delivery-paused', 409, '消息投递已暂停')
    }
    verifyLease(row, worker, instance, input?.lease)
    requireAttemptGeneration(row, actor)
    if (row.state !== 'claimed') fail('invalid-delivery-transition', 409, `作业当前状态是 ${row.state}，不能开始投递`)
    if (Number(row.until) <= now()) fail('lease-expired', 409, '租约已过期，请等作业回到 queued 后重新领取')
    const eventBlocker = eventDeliveryBlocker(row)
    if (eventBlocker === 'star-event-hooks-disabled') {
      fail(eventBlocker, 409, '当前项目为星形拓扑，这条挂钩通知不能投递')
    }
    if (eventBlocker) {
      fail(eventBlocker, 409, '该挂钩或原始披露已撤销，通知不再投递')
    }
    const book = snapshot()
    if (row.kind === 'request') {
      const request = row.request_id ? requestRow(row.request_id) : null
      if (!request || request.state !== 'pending' || Number(request.expires) <= now() || requestSourceStale(request, book)) {
        fail('request-closed', 409, '原生提问已不在待答状态，不能再投递通知', {
          hint: '已回答/取消/过期/来源代次失效的请求不再投递；作业会在租约到期回队后被跳过',
        })
      }
    }

    const resolved = resolveDeliveryTarget(book, row)
    if (resolved.terminal) {
      // 下面的 fail 会回滚本事务，这里不写 failed；作业会在租约到期回队后由下一次 claim 统一判失败并落库。
      fail(resolved.reason, 409, `投递目标已不可用（${resolved.reason}）`, {
        hint: '不要投给已经空岗/终结的岗位；作业会在租约到期后回到队列并被标记失败',
      })
    }
    if (resolved.session !== row.target_session || resolved.tenure !== row.tenure) {
      // 领取后到开始前换任：不投给已经离任的人；作业留在 claimed，由适配器 finish(queued) 放回队列。
      run('UPDATE deliveries SET target_session=?, target_post=?, tenure=?, updated=? WHERE id=?',
        resolved.session, resolved.postId, resolved.tenure, now(), row.id)
      return { ...jobOf(deliveryRow(row.id)), targetChanged: true, requeued: false }
    }
    run("UPDATE deliveries SET state='submitting', until=?, updated=? WHERE id=?", now() + leaseMs, now(), row.id)
    return jobOf(deliveryRow(row.id), true)
  }

  function finish(actor, input) {
    const { instance, worker, row: instanceRow } = requireServiceActor(actor, input)
    requireGeneration(instanceRow, actor)
    const row = deliveryRow(requireText(input?.deliveryId, 'deliveryId', 200))
    if (!row) fail('delivery-not-found', 404, '没有这个投递作业')
    requireAttemptGeneration(row, actor)
    const state = textOf(input?.state)
    if (!FINISH_STATES.includes(state)) fail('invalid-delivery-state', 400, `不认识的投递状态：${state}`)
    const lease = textOf(input?.lease)
    if (row.state === 'queued' && state === 'queued' && row.instance === instance && row.worker === worker && lease &&
        parseJson(row.evidence)?.last?.leaseDigest === digestOf(lease)) return { ...jobOf(row), unchanged: true }
    verifyLease(row, worker, instance, lease)
    if (row.state === state) return { ...jobOf(row), unchanged: true }
    const codexFollowup = String(row.target_session || '').startsWith('codex-') &&
      ((row.kind === 'message' && row.policy === 'queue') || (row.kind === 'event' && row.policy === 'wake'))
    const wakePolicy = ['message', 'request'].includes(row.kind) && ['wake', 'auto'].includes(row.policy)
    const wakeDeferred = (wakePolicy || codexFollowup) && row.claim_source === 'background' &&
      row.state === 'submitting' && state === 'queued' && input?.evidence?.kind === 'wake-not-submitted' &&
      row.attempt_id === input?.attemptId && row.target_session === input?.sessionId && Number(row.until) > now()
    if (state === 'delivered' && (row.state === 'claimed' || (row.state === 'submitting' && row.claim_source === 'tool'))) {
      requireInboxReceipt(row, input)
    } else if (!wakeDeferred && !(FINISH_FROM[row.state] ?? []).includes(state)) {
      fail('invalid-delivery-transition', 409, `投递状态不能从 ${row.state} 变为 ${state}`, {
        hint:
          row.state === 'claimed' && row.claim_source !== 'tool'
            ? '后台领取的作业必须先 delivery.start 再 finish；工具领取（pending+claim）才允许直接用 finish 兜底'
            : null,
      })
    }
    validateDeliveryReceipt(row, state, input)
    applyDeliveryState(row, state, { evidence: input?.evidence ?? null, source: 'finish' })
    return jobOf(deliveryRow(row.id))
  }

  function requireInboxReceipt(row, input) {
    if (row.claim_source !== 'tool' || input?.evidence?.kind !== 'inbox-tool') {
      fail('invalid-delivery-transition', 409, '只有工具领取可以直接确认送达')
    }
    if (row.target_session !== textOf(input?.sessionId)) fail('session-mismatch', 403, '接收会话与工具领取不一致')
    if (row.attempt_id !== textOf(input?.attemptId)) fail('attempt-mismatch', 409, '投递尝试与工具领取不一致')
    if (Number(row.until) <= now()) fail('lease-expired', 409, '工具领取租约已过期')
  }

  function validateHostEvidence(row, state, evidence) {
    if (!['delivered', 'visible'].includes(state)) return
    requireDeliveryEvidence(state, evidence, expectedHostMessageId({ kind: row.kind, attemptId: row.attempt_id,
      messageId: row.message_id, requestId: row.request_id, notificationId: parseJson(row.data)?.notification?.notificationId }))
  }

  function validateDeliveryReceipt(row, state, input) {
    if (state === 'delivered' && row.claim_source === 'tool') requireInboxReceipt(row, input)
    else validateHostEvidence(row, state, input?.evidence)
  }

  /**
   * 租约结束后的补证（p1 复核口径）：
   *   · 必须来自**当前注册代次**、同一实例；
   *   · 必须与同一投递、同一次尝试（attemptId）相符；
   *   · 会话必须是该作业的**实际接收会话**（不按“当前任职”推断）；
   *   · 旧代次/旧尝试的补证走 `delivery.reconcile`，两者不混用。
   */
  function report(actor, input) {
    const { instance, row: instanceRow } = requireServiceActor(actor, input)
    requireGeneration(instanceRow, actor)
    let row = input?.deliveryId ? deliveryRow(requireText(input.deliveryId, 'deliveryId', 200)) : null
    if (!row && input?.messageId) row = deliveryOfMessage(textOf(input.messageId))
    if (!row) fail('delivery-not-found', 404, '没有这个投递作业')
    if (row.instance && row.instance !== instance) fail('instance-mismatch', 403, '该作业由另一个适配器实例投递，当前实例不能上报')
    requireAttemptGeneration(row, actor)
    const sessionId = requireText(input?.sessionId, 'sessionId', 200)
    if (row.target_session !== sessionId) {
      fail('session-mismatch', 403, '上报会话不是该作业的实际接收会话', {
        hint: '不能凭“当前任职”替另一条会话上报旧投递；换任后未投的作业由 claim/start 重新解析',
      })
    }
    const presentedAttempt = textOf(input?.attemptId)
    if (!row.attempt_id) {
      fail('attempt-mismatch', 409, '该作业还没有投递尝试，不能用 report 补证', {
        hint: '先用 delivery.claim（后台）或 message.list(pending:true, claim:true)（工具）领取，再带 attemptId 上报',
      })
    }
    if (presentedAttempt !== row.attempt_id) {
      fail('attempt-mismatch', 409, '上报的 attemptId 与该作业当前尝试不一致', {
        hint: '请用领取/工具领取返回的 attemptId；每次领取都是新尝试',
        details: { expected: row.attempt_id, presented: presentedAttempt || null },
      })
    }

    const state = textOf(input?.state)
    if (!REPORT_STATES.includes(state)) fail('invalid-delivery-state', 400, `不认识的投递状态：${state}`)
    if (row.state === state) return { ...jobOf(row), unchanged: true }
    if (state === 'delivered' && (row.state === 'claimed' || (row.state === 'submitting' && row.claim_source === 'tool'))) requireInboxReceipt(row, input)
    if (!(REPORT_FROM[row.state] ?? []).includes(state)) {
      fail('invalid-delivery-transition', 409, `投递状态不能从 ${row.state} 变为 ${state}（上报只允许向前推进）`)
    }
    validateDeliveryReceipt(row, state, input)
    applyDeliveryState(row, state, { evidence: input?.evidence ?? null, source: 'report' })
    return jobOf(deliveryRow(row.id))
  }

  /**
   * 显式重启对账授权（p1 复核口径）：新代次登记后，在一个**有界窗口**内，
   * 只能收口**同一实例的上一代次**留下的作业；必须逐条带 attemptId 与实际接收会话。
   *   · action=release：仅 claimed（还没交给宿主）→ queued，立即可被新代次领取；
   *   · action=delivered|visible|failed|uncertain：只按证据向前收敛（不能确认 ack）。
   * 窗口过期、代次不符、尝试不符、会话不符、非上一代次的作业，逐条拒绝且不写盘。
   */
  function reconcile(actor, input) {
    const { instance, row: instanceRow, generation } = requireServiceActor(actor, input)
    requireGeneration(instanceRow, actor)
    const openedAt = Number(instanceRow.registered) || 0
    if (now() - openedAt > reconcileWindowMs) {
      fail('reconcile-window-expired', 403, '重启对账窗口已过期', {
        hint: '只有适配器刚声明新代次后的有限时间内可以收口上一代次的作业；过期请在宿主侧人工核对',
        details: { openedAt: iso(openedAt), windowMs: reconcileWindowMs },
      })
    }
    const items = Array.isArray(input?.deliveries) ? input.deliveries : []
    if (!items.length || items.length > 50) fail('invalid-value', 400, 'deliveries 必须是 1..50 条')
    // 允许收口的是本实例**已被取代的任一历史代次**（含连续多次重启），不是“任意非当前代次”。
    const retired = (parseJson(instanceRow.retired, []) || []).map((item) => textOf(item)).filter(Boolean)

    const results = []
    for (const item of items) {
      const audit = { deliveryId: item?.deliveryId ?? null }
      try {
        const deliveryId = requireText(item?.deliveryId, 'deliveryId', 200)
        const row = deliveryRow(deliveryId)
        if (!row) fail('delivery-not-found', 404, '没有这个投递作业')
        if (row.instance !== instance) fail('instance-mismatch', 403, '该作业不属于当前适配器实例')
        if (row.generation === generation) {
          fail('not-restart-attempt', 409, '该作业属于当前代次，请用 finish/report 收口，不要走重启对账')
        }
        if (!retired.includes(textOf(row.generation))) {
          fail('generation-mismatch', 409, '该作业的代次不属于本实例已登记的历史', {
            details: { attemptGeneration: textOf(row.generation) || null, retired: retired.slice(-5) },
          })
        }
        const attemptId = requireText(item?.attemptId, 'attemptId', 200)
        if (row.attempt_id !== attemptId) fail('attempt-mismatch', 409, 'attemptId 与该作业当前尝试不一致')
        const sessionId = requireText(item?.sessionId, 'sessionId', 200)
        if (row.target_session !== sessionId) fail('session-mismatch', 403, '会话不是该作业的实际接收会话')

        const action = textOf(item?.action)
        if (action === 'release') {
          if (row.state !== 'claimed' || row.claim_source === 'tool') {
            fail('invalid-delivery-transition', 409, '只有未发布正文的后台领取可以回队')
          }
          applyDeliveryState(row, 'queued', {
            evidence: { reason: 'adapter-restart', recoveredFrom: row.generation },
            source: 'reconcile',
            backoff: false,
          })
          results.push({ ...audit, ok: true, state: 'queued' })
          continue
        }
        if (!['delivered', 'visible', 'failed', 'uncertain'].includes(action)) {
          fail('invalid-action', 400, `不认识的重启对账动作：${action}`)
        }
        if (row.state === action) {
          results.push({ ...audit, ok: true, state: row.state, unchanged: true })
          continue
        }
        if (row.state === 'claimed' ? action !== 'failed' : !(REPORT_FROM[row.state] ?? []).includes(action)) {
          fail('invalid-delivery-transition', 409, `投递状态不能从 ${row.state} 变为 ${action}`)
        }
        validateHostEvidence(row, action, item?.evidence)
        const proof = item?.evidence
        applyDeliveryState(row, action, {
          evidence: { ...(proof && typeof proof === 'object' ? proof : {}), kind: 'restart-reconcile', proofKind: proof?.kind, recoveredFrom: row.generation },
          source: 'reconcile',
        })
        results.push({ ...audit, ok: true, state: action })
      } catch (error) {
        if (!isCommError(error)) throw error
        results.push({ ...audit, ok: false, reason: error?.reason || 'error', status: error?.status ?? null, message: error?.message || null })
      }
    }
    return { ok: true, instance, generation, window: { openedAt: iso(openedAt), expiresAt: iso(openedAt + reconcileWindowMs) }, results }
  }

  // ───────────────────────────── 健康 / 同步 / 诊断

  function health() {
    let ledger = 'ok'
    let error = null
    try {
      snapshot()
    } catch (cause) {
      ledger = cause?.reason === 'ledger-unreadable' ? 'unreadable' : 'error'
      error = cause?.reason || 'error'
    }
    return {
      ok: true,
      service: 'communication-core',
      version: CORE_VERSION,
      ledger,
      ledgerError: error,
      topology: topologyOf(null),
      now: iso(now()),
    }
  }

  function sync() {
    return transaction(() => syncLedger(snapshot()))
  }

  function stats() {
    const count = (table) => Number(one(`SELECT COUNT(*) AS n FROM ${table}`).n)
    return {
      messages: count('messages'),
      deliveries: count('deliveries'),
      workEvents: count('work_events'),
      workEventDisclosures: count('work_event_disclosures'),
      hooks: count('hooks'),
      hookHistory: count('hook_history'),
      requests: count('requests'),
      requestAudit: count('request_audit'),
      operations: count('operations'),
      sessions: count('sessions'),
      instances: count('instances'),
      byDeliveryState: Object.fromEntries(
        all('SELECT state, COUNT(*) AS n FROM deliveries GROUP BY state').map((row) => [row.state, Number(row.n)]),
      ),
    }
  }

  // 启动时：回收过期租约；账本可读就建/推进游标（首次只建 baseline，不发历史任职通知）。
  try {
    transaction(() => expire(now()))
    syncLedger(snapshot())
  } catch (error) {
    warn(`通信核心启动同步未完成（服务仍可用，写操作会按账本不可读拒绝）：${error?.reason || error?.message || error}`)
  }

  let closed = false
  return {
    acquireInstance: (actor, input) => transaction(() => instanceLease(actor, false, input?.adoptJournal === true)),
    releaseInstance: (actor) => transaction(() => instanceLease(actor, true)),
    register: (actor, input) => transaction(() => register(actor, input)),
    unregister: (actor, input) => transaction(() => unregister(actor, input)),
    send: (actor, input) => transaction(() => send(actor, input)),
    publishWorkEvent: (actor, input) => transaction(() => publishWorkEvent(actor, input)),
    registerArtifact: (actor, input) => transaction(() => tasks.registerArtifact(dependencyContext(actor, input), input)),
    markArtifactReady: (actor, input) => transaction(() => tasks.markArtifactReady(dependencyContext(actor, input), input)),
    getArtifact: (actor, input) => transaction(() => tasks.getArtifact(dependencyContext(actor, input, true), input)),
    waitForTask: (actor, input) => transaction(() => tasks.waitForTask(dependencyContext(actor, input, true), input)),
    clearTaskWait: (actor, input) => transaction(() => tasks.clearWait(dependencyContext(actor, input, true), input)),
    getTask: (actor, input) => transaction(() => tasks.getTask(dependencyContext(actor, input, true), input)),
    verifyTask: (actor, input) => transaction(() => tasks.verifyTask(dependencyContext(actor, input, true), input)),
    discloseWorkEvent: (actor, input) => transaction(() => changeWorkEventDisclosure(actor, input)),
    revokeWorkEventDisclosure: (actor, input) => transaction(() => changeWorkEventDisclosure(actor, input, { revoke: true })),
    createHook: (actor, input) => transaction(() => createHook(actor, input)),
    forwardDisclosure: (actor, input) => transaction(() => createHook(actor, input, true)),
    revokeHook: (actor, input) => transaction(() => revokeHook(actor, input)),
    openRequest: (actor, input) => transaction(() => openRequest(actor, input)),
    listRequests: (actor, input) => transaction(() => listRequests(actor, input)),
    answerRequest: (actor, input) => transaction(() => answerRequest(actor, input)),
    queryUserRequests: (input, grants) => transaction(() => queryUserRequests(input, grants), { write: false }),
    getUserRequest: (input, grants) => transaction(() => getUserRequest(input, grants), { write: false }),
    answerUserRequest: (input, grants) => transaction(() => answerUserRequest(input, grants)),
    getRequest: (actor, input) => transaction(() => getRequest(actor, input)),
    cancelRequest: (actor, input) => transaction(() => cancelRequest(actor, input)),
    openApproval: (actor, input) => transaction(() => openApproval(actor, input)),
    listApprovals: (actor, input) => transaction(() => listApprovals(actor, input), { write: false }),
    decideApproval: (actor, input) => transaction(() => decideApproval(actor, input)),
    getApprovalForHost: (actor, input) => transaction(() => approvalForHost(actor, input), { write: false }),
    consumeApproval: (actor, input) => transaction(() => approvalForHost(actor, input, true)),
    queryUserApprovals: (input, grants) => transaction(() => queryUserApprovals(input, grants), { write: false }),
    getUserApproval: (input, grants) => transaction(() => getUserApproval(input, grants), { write: false }),
    decideUserApproval: (input, grants) => transaction(() => decideUserApproval(input, grants)),
    directory: (actor) => transaction(() => directory(actor)),
    postLinkList: (actor, input) => transaction(() => managePostLinks(actor, input)),
    postLinkSet: (actor, input) => transaction(() => managePostLinks(actor, input, true)),
    queryProjectPostLinks: (input, grants) => userPostLinks(input, grants),
    setProjectPostLink: (input, grants) => transaction(() => userPostLinks(input, grants, true)),
    list: (actor, input) => transaction(() => list(actor, input)),
    getTopologySettings: (input, grants) => transaction(() => topologySettings.settings(input, grants), { write: false }),
    setTopologySettings: (input, grants) => transaction(() => topologySettings.settings(input, grants, true)),
    resolveApprovalSettings: (actor) => transaction(() => resolveApprovalSettings(actor), { write: false }),
    getApprovalSettings: (input, grants) => transaction(() => approvalSettings.access(input, grants), { write: false }),
    setApprovalSettings: (input, grants) => transaction(() => approvalSettings.access(input, grants, true)),
    getSendConfirmationSettings: (input, grants) => transaction(() => sendConfirmationSettings(input, grants)),
    setSendConfirmationSettings: (input, grants) => transaction(() => sendConfirmationSettings(input, grants, true)),
    listSendDrafts: sendConfirmation.list,
    getSendDraft: sendConfirmation.get,
    editSendDraft: (input, grants) => transaction(() => sendConfirmation.change(input, grants, 'edit', messageText)),
    confirmSendDraft: (input, grants) => transaction(() => sendConfirmation.change(input, grants, 'confirm')),
    rejectSendDraft: (input, grants) => transaction(() => sendConfirmation.change(input, grants, 'reject')),
    queryMessages: (input, grants) => transaction(() => queryMessages(input, grants), { write: false }),
    queryActivity: (input, grants) => transaction(() => activity.list(input, grants), { write: false }),
    getMessage,
    queryMessageDelivery,
    pauseMessageDelivery: (input, grants) => transaction(() => changeMessageDelivery(input, grants, 'pause')),
    resumeMessageDelivery: (input, grants) => transaction(() => changeMessageDelivery(input, grants, 'resume')),
    editMessageDelivery: (input, grants) => transaction(() => changeMessageDelivery(input, grants, 'edit')),
    cancelMessageDelivery: (input, grants) => transaction(() => changeMessageDelivery(input, grants, 'cancel')),
    archiveMessageHistory: (input, grants) => transaction(() => changeMessageDelivery(input, grants, 'archive')),
    queryPostEvents: (input, grants) => queryPostEvents(stateDir, input, grants),
    queryWorkEvents,
    queryWorkEventFeed: readTrace((input, grants) => queryWorkEventFeed(input, grants, { one, all })),
    getWorkEvent: readTrace(getWorkEvent),
    archiveWorkEvent: (input, grants) => transaction(() => archiveWorkEvent(input, grants)),
    queryWorkEventRelations: readTrace(workEventTrace.queryRelations),
    queryWorkEventNotifications: readTrace(workEventTrace.queryNotifications),
    queryMessageWorkEvents: readTrace(workEventTrace.queryMessageEvents),
    queryManagement: readTrace(queryManagement),
    queryPostHooks: readTrace(queryPostHooks),
    createUserHook: (input, grants) => transaction(() => createHook(managementActor(grants), input, input?.disclosureId !== undefined, grants)),
    revokeUserHook: (input, grants) => transaction(() => revokeHook(managementActor(grants), input, grants)),
    createUserDisclosure: (input, grants) => transaction(() => changeWorkEventDisclosure(managementActor(grants), input, { grants })),
    revokeUserDisclosure: (input, grants) => transaction(() => changeWorkEventDisclosure(managementActor(grants), input, { revoke: true, grants })),
    getProjectEventDeliveryDefaults,
    setProjectEventDeliveryDefaults: (input, grants) => transaction(() => setProjectEventDeliveryDefaults(input, grants)),
    acknowledge: (actor, input) => transaction(() => acknowledge(actor, input)),
    claim: (actor, input) => transaction(() => claim(actor, input)),
    start: (actor, input) => transaction(() => start(actor, input)),
    finish: (actor, input) => transaction(() => finish(actor, input)),
    report: (actor, input) => transaction(() => report(actor, input)),
    reconcile: (actor, input) => transaction(() => reconcile(actor, input)),
    sync,
    expire: () => transaction(() => expire(now())),
    health,
    stats,
    revision: () => Number(one("SELECT COALESCE(MAX(updated), 0) AS n FROM deliveries").n),
    close: () => {
      if (closed) return
      closed = true
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
      } catch {
        /* checkpoint 失败不影响关闭 */
      }
      db.close()
    },
    // 供测试/诊断：不经过事务的只读快照。
    inspect: () => ({
      messages: all('SELECT * FROM messages ORDER BY created').map((row) => ({ ...row })),
      deliveries: all('SELECT * FROM deliveries ORDER BY created').map((row) => ({ ...row })),
      sessions: all('SELECT * FROM sessions').map((row) => ({ ...row })),
      instances: all('SELECT * FROM instances').map((row) => ({ ...row })),
      hooks: all('SELECT * FROM hooks ORDER BY created').map((row) => ({ ...row })),
      hookHistory: all('SELECT * FROM hook_history ORDER BY id').map((row) => ({ ...row })),
      requests: all('SELECT * FROM requests ORDER BY created').map((row) => ({ ...row })),
      requestAudit: all('SELECT * FROM request_audit ORDER BY id').map((row) => ({ ...row })),
    }),
  }
}
