/**
 * dsh-post-owner — 账本 v2：`state/posts.json` 是**唯一真值**（SPEC §3.1）。
 *
 * 为什么要有这一个模块（不是把旧的两本账改改就行）：
 *   0.8.19 的身份分散在 `domains.json` 的 `owners` + `registrations` 两节、`state/domains/*.json`
 *   的暂停/墓碑、以及标题前缀里。同一个会话因此能读出两三种身份答案（R13）。
 *   1.0 只保留**一本账**：岗位（post）是实体，会话只是"谁现在占着它"。
 *
 * 本模块的职责边界（写清楚，免得下一个人把业务塞进来）：
 *   · 只做「读 / 锁 / 原子写 / 版本闸 / 幂等回放 / 事件追加」——**不含任何原语语义**；
 *   · 五条原语的判定在 `primitives.js`，它只通过 `transact()` 这一个入口写盘（单写者）；
 *   · 一切拒绝路径**不写盘**（含"连状态目录都不建"）：确定性拒绝在拿到锁之前就返回。
 *
 * 数据形状（SPEC §3.1 逐字对齐）：
 *   {
 *     schemaVersion: 2,
 *     updatedAt: ISO,
 *     seq: { "<project>": <下一个序号> },      // postId 分配器（per-project，便于人读）
 *     posts: {
 *       "<project>:p<n>": {
 *         postId, name, layer:'system'|'project'|'domain', project,
 *         ownerSessionId: string|null,
 *         since: ISO|null, by: string|null, note: string,
 *         createdAt, createdBy,
 *         revision: int, lastOperationId: string|null,
 *         pendingHandoff: null|{to,by,startedAt,expiresAt},
 *         meta: {},
 *         history: [{sessionId, from, to, reason, operationId, at}],
 *         terminatedAt: null, terminatedBy: null, terminateNote: null
 *       }
 *     }
 *   }
 *
 * 三条不变量（测试直接钉它们）：
 *   1. 一个会话最多占一个**未终结**的岗位（公理二）；
 *   2. `postId` 一旦分配永不改变、永不复用（终结的岗位以墓碑留在 `posts` 里）；
 *   3. `name` 只在**未终结**的岗位集合里唯一——终结后可复用（SPEC §2.3）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { recordSecurity } from './security.js'
import { withFileLock } from './fsx.js'
import { ensureIdentity } from './ledger-identity.js'

// ---------------------------------------------------------------- 常量与错误码

export const SCHEMA_VERSION = 2
export const POSTS_FILE_NAME = 'posts.json'
export const RECENT_OPS_FILE_NAME = 'recent-ops.json'
export const LEDGER_DIR_NAME = 'ledger'
export const RECENT_OPS_MAX = 200

/** SPEC §3.4 的固定错误码。**不许自造新码**（要加先改 SPEC）。 */
export const CODES = Object.freeze({
  POST_NOT_FOUND: 'POST_NOT_FOUND',
  POST_TERMINATED: 'POST_TERMINATED',
  /**
   * 1.0（2026-11-02 体系主 nit）：**空岗与有主从此分成两个码**。
   * 以前"空岗没有可交接的人"也回 `POST_ALREADY_OCCUPIED`（名字与实际含义相反），靠
   * `detail.reason:'post-vacant'` 区分；连测试标题都照抄成「空岗 ⇒ POST_ALREADY_OCCUPIED」，
   * 说明它确实会误导读回执的人。1.0 还没有外部消费者，现在拆最便宜。
   * **兼容**：空岗仍带 `detail.reason:'post-vacant'`。
   */
  POST_VACANT: 'POST_VACANT',
  /** 裁决 J-bootstrap：空账本开第一个 system 岗必须带 note（这个岗为什么存在，是留给后人的第一句话）。 */
  BOOTSTRAP_NOTE_REQUIRED: 'BOOTSTRAP_NOTE_REQUIRED',
  POST_ALREADY_OCCUPIED: 'POST_ALREADY_OCCUPIED',
  SESSION_ALREADY_ASSIGNED: 'SESSION_ALREADY_ASSIGNED',
  AUTHORITY_DENIED: 'AUTHORITY_DENIED',
  HANDOFF_PENDING: 'HANDOFF_PENDING',
  HANDOFF_EXPIRED: 'HANDOFF_EXPIRED',
  REVISION_CONFLICT: 'REVISION_CONFLICT',
  /**
   * 1.0 首批（2026-11-15）：**预期任职不符**。
   *
   * 为什么不能只靠 `REVISION_CONFLICT`：换任后 `revision` 会变，两者常常同时成立，
   * 所以单靠版本也能挡住；但反过来说不成立 —— 一次 `release` 之后再 `claim` 回到同一个人，
   * 版本已经变了、而"上一段任职的退出请求"和现在这段任职**指向的是同一个人**，
   * 只比版本会把它报成"版本冲突"，读回执的人看不出真正的问题是"这段任职已经结束了"。
   * 分开一个码，回执才能说人话（"你预期的是 A 的那段任职，现在是 B 的"）。
   */
  STALE_HOLDER: 'STALE_HOLDER',
  OPERATION_DUPLICATED: 'OPERATION_DUPLICATED',
  LEDGER_CORRUPTED: 'LEDGER_CORRUPTED',
  SCHEMA_TOO_NEW: 'SCHEMA_TOO_NEW',
})

export const POST_LAYERS = ['system', 'project', 'domain']
export const POST_STATES = ['staffed', 'vacant', 'terminated']
/** 事件流 `kind`（SPEC §3.2）：前四个是**现在就会产出的**；后三个是**预留**（今天没有生产者，
 *  但写进来不会被改写成 `work`——预留的意思就是"将来的生产者不用再改一次白名单"）。 */
export const EVENT_KINDS = ['session', 'command', 'gui', 'work', 'kb', 'meeting', 'ticket']
export const RESERVED_EVENT_KINDS = ['kb', 'meeting', 'ticket']

const LAYER_RANK = { system: 3, project: 2, domain: 1 }
/**
 * 原子写的重试参数（唯一名 tmp + rename）。
 * **锁的重试参数不在这里** —— 锁只有一份实现，在 `fsx.js`（`LOCK_RETRIES=15` / `LOCK_WAIT_MS=20`）。
 * 本文件曾经也有一份同名常量，锁统一（F3，2026-11-06）之后成了死代码，已删：
 * 留着"看起来还有人用"的常量，比删掉更容易误导下一个人。
 */
const RENAME_RETRIES = 10
const RENAME_WAIT_MS = 10

/** 保留名 → 层。名字即层（`<项目>:system` / `<项目>:main` 是历史口径，1.0 沿用）。 */
export const RESERVED_NAMES = Object.freeze({ system: 'system', main: 'project' })

// ---------------------------------------------------------------- 保留操作者：「人」/ GUI 前端

/**
 * 保留的操作者 id：**本机维护入口**，不是账本里的任何会话（1.0 首批，2026-11-15 用户裁定）。
 *
 * 1.0 之前这里叫 `human:gui`，由 `/run` 的 `actorKind:'human'` 注入 —— 那是**前端**通道。
 * 首批把工作台直办链路整个关掉（前端冻结），于是"人"只剩一个入口：**用户在本机终端跑
 * `post-owner` CLI**。id 随之改名，因为旧名字承诺的是"GUI 里点按钮"，而那个能力已经不存在了；
 * 留着旧名字会让下一个人以为界面还能写账本。
 *
 * 三条纪律（改动它需要单独评审）：
 *   1. 它**永远不会**出现在任何岗位的 `ownerSessionId` / `history[].sessionId` 里 ——
 *      人没有"自己"，不能拥有岗位（见 `primitives.js` 的 `claimPost`：人当代认领目标就拒）；
 *   2. 它只从 **CLI**（`bin/post-owner.mjs`）注入。命令层、工具层、`/run` 一律产生不出来：
 *      会话入口的身份只认宿主注入的 `agent.id` / `exec.agent.id`；
 *   3. 它能做什么由 `authority.js` 的 `canManage()` 按动作决定，别在别处再给它加权限。
 *
 * ⚠️ 这不是鉴权：本机进程之间没有身份校验，这条通道的边界是「本机」，不是"验证过的人"。
 */
export const LOCAL_ACTOR_ID = 'human:local'

/** 是不是那个保留的本机维护 id（大小写不敏感；空值一律 false）。 */
export function isLocalActor(id) {
  return textOf(id).toLowerCase() === LOCAL_ACTOR_ID
}

// ---------------------------------------------------------------- 小工具

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function messageOf(error) {
  return error && error.message ? error.message : String(error)
}
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
function nowIso() {
  return new Date().toISOString()
}
function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, ms))
  } catch {
    const end = Date.now() + ms
    while (Date.now() < end) {
      /* 极端环境里没有 SharedArrayBuffer：退化成忙等，仅用于重试间隙 */
    }
  }
}
function stripBom(text) {
  // Windows 工具（PowerShell 5.1 / 记事本）写 UTF-8 会带 BOM；JSON.parse 见到 \uFEFF 会直接失败。
  const s = String(text ?? '')
  return s.charCodeAt(0) === 0xfeff ? s.slice(1) : s
}
function sha1(text) {
  return createHash('sha1').update(String(text)).digest('hex')
}

/**
 * 统一回执（SPEC §3.4）。成功时 `code:null`，失败时 `ok:false` + 固定码。
 * 额外字段（`replayed`/`wrote`/`zeroWrite`）只增不改，供调用方与测试核对。
 */
export function receipt(fields) {
  const src = isPlainObject(fields) ? fields : {}
  const ok = src.ok === true
  const out = {
    ok,
    code: ok ? null : src.code || CODES.LEDGER_CORRUPTED,
    message: textOf(src.message) || (ok ? 'ok' : '操作失败'),
    operationId: src.operationId ?? null,
  }
  if (src.postId !== undefined) out.postId = src.postId
  if (src.revision !== undefined) out.revision = src.revision
  if (src.detail !== undefined) out.detail = src.detail
  return out
}

// ---------------------------------------------------------------- 路径

/** `<stateDir>/posts.json`；拿不到 stateDir ⇒ null（调用方回 no-state-dir，不猜路径）。 */
export function postsFile(stateDir) {
  const root = textOf(stateDir)
  return root ? path.join(root, POSTS_FILE_NAME) : null
}
export function recentOpsFile(stateDir) {
  const root = textOf(stateDir)
  return root ? path.join(root, RECENT_OPS_FILE_NAME) : null
}
/** `state/ledger/YYYY-MM-DD.jsonl`（**本地日期**：人按自己的日期找"昨天那条"）。 */
export function eventFile(stateDir, date) {
  const root = textOf(stateDir)
  if (!root) return null
  const d = date instanceof Date ? date : new Date(date === undefined ? Date.now() : date)
  const p = (n) => String(n).padStart(2, '0')
  return path.join(root, LEDGER_DIR_NAME, `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.jsonl`)
}

// ---------------------------------------------------------------- 账本形状

export function emptyBook() {
  return { schemaVersion: SCHEMA_VERSION, updatedAt: nowIso(), seq: {}, posts: {} }
}

/** 让一条 post 具备完整字段（手改/老格式/迁移来的条目都走这里，绝不因缺字段而崩）。 */
export function normalizePost(raw, fallbackId) {
  const src = isPlainObject(raw) ? raw : {}
  const postId = textOf(src.postId) || textOf(fallbackId)
  const name = textOf(src.name) || nameFromPostId(postId)
  const project = textOf(src.project) || projectFromPostId(postId)
  const layer = POST_LAYERS.includes(src.layer) ? src.layer : layerOfName(name)
  return {
    ...src,
    postId,
    name,
    layer,
    project,
    ownerSessionId: textOf(src.ownerSessionId) || null,
    since: textOf(src.since) || null,
    by: textOf(src.by) || null,
    note: typeof src.note === 'string' ? src.note : '',
    createdAt: textOf(src.createdAt) || null,
    createdBy: textOf(src.createdBy) || null,
    revision: Number.isFinite(Number(src.revision)) ? Number(src.revision) : 1,
    lastOperationId: textOf(src.lastOperationId) || null,
    pendingHandoff: normalizePendingHandoff(src.pendingHandoff),
    meta: isPlainObject(src.meta) ? src.meta : {},
    history: Array.isArray(src.history) ? src.history.filter(isPlainObject) : [],
    terminatedAt: textOf(src.terminatedAt) || null,
    terminatedBy: textOf(src.terminatedBy) || null,
    terminateNote: typeof src.terminateNote === 'string' ? src.terminateNote : null,
  }
}

/** `pendingHandoff` 是**事实窗口**（谁发起、目标是谁、几号过期），不是状态。
 *  额外带 `revision`：窗口绑定在打开时的账本版本上（T8 用 revision 判窗）。 */
export function normalizePendingHandoff(value) {
  if (!isPlainObject(value)) return null
  const to = textOf(value.to)
  const startedAt = textOf(value.startedAt)
  if (!to || !startedAt) return null
  return {
    to,
    by: textOf(value.by) || null,
    startedAt,
    expiresAt: textOf(value.expiresAt) || null,
    revision: Number.isFinite(Number(value.revision)) ? Number(value.revision) : null,
    flowId: textOf(value.flowId) || null,
  }
}

export function normalizeBook(raw) {
  const src = isPlainObject(raw) ? raw : {}
  const book = {
    ...src,
    schemaVersion: SCHEMA_VERSION,
    updatedAt: textOf(src.updatedAt) || nowIso(),
    seq: isPlainObject(src.seq) ? { ...src.seq } : {},
    posts: {},
  }
  const posts = isPlainObject(src.posts) ? src.posts : {}
  for (const [key, value] of Object.entries(posts)) {
    const post = normalizePost(value, key)
    if (!post.postId) continue
    book.posts[post.postId] = post
  }
  // 修 seq：文件被手改过（或从别处合并）时，保证分配器不比已有序号小，绝不撞 id。
  for (const post of Object.values(book.posts)) {
    const seq = seqOfPostId(post.postId)
    if (seq === null) continue
    const current = Number(book.seq[post.project]) || 0
    if (seq >= current) book.seq[post.project] = seq + 1
  }
  return book
}

export function nameFromPostId(postId) {
  const text = textOf(postId)
  const at = text.indexOf(':')
  return at >= 0 ? text.slice(at + 1) : text
}
export function projectFromPostId(postId) {
  const text = textOf(postId)
  const at = text.indexOf(':')
  return at > 0 ? text.slice(0, at) : null
}
/** `tixiweihu:p7` → 7；不是这个形状 ⇒ null（迁移来的旧键就是 null）。 */
export function seqOfPostId(postId) {
  const m = /:p(\d+)$/.exec(textOf(postId))
  return m ? Number(m[1]) : null
}
/** 名字 → 层：`system` / `main` 是保留名，其余都是普通岗位。 */
export function layerOfName(name) {
  const clean = textOf(name).toLowerCase()
  return RESERVED_NAMES[clean] || 'domain'
}

// ---------------------------------------------------------------- 读

/**
 * 读账本。**不建目录、不加锁、不写任何东西**。
 *   · 文件不存在 ⇒ `{ok:true, book:null, exists:false}`（＝空体系，正常状态，不是错误）
 *   · JSON 读不懂/顶层不是对象 ⇒ `LEDGER_CORRUPTED`（调用方必须进只读诊断模式）
 *   · `schemaVersion > 2` ⇒ `SCHEMA_TOO_NEW`（**绝不猜着解析**，SPEC §3.5）
 */
export function readBook(stateDir) {
  const file = postsFile(stateDir)
  if (!file) return { ok: false, code: CODES.LEDGER_CORRUPTED, error: 'stateDir 未配置', book: null, file: null, exists: false }
  let raw
  try {
    raw = stripBom(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { ok: true, code: null, error: null, book: null, file, exists: false }
    }
    return { ok: false, code: CODES.LEDGER_CORRUPTED, error: messageOf(error), book: null, file, exists: true }
  }
  let json
  try {
    json = JSON.parse(raw)
  } catch (error) {
    return { ok: false, code: CODES.LEDGER_CORRUPTED, error: `账本不是合法 JSON：${messageOf(error)}`, book: null, file, exists: true }
  }
  if (!isPlainObject(json)) {
    return { ok: false, code: CODES.LEDGER_CORRUPTED, error: '账本顶层不是对象', book: null, file, exists: true }
  }
  const version = Number(json.schemaVersion)
  if (Number.isFinite(version) && version > SCHEMA_VERSION) {
    return {
      ok: false,
      code: CODES.SCHEMA_TOO_NEW,
      error: `账本 schemaVersion=${version} 比本插件认识的 ${SCHEMA_VERSION} 新：拒绝解析（绝不猜）`,
      book: null,
      file,
      exists: true,
    }
  }
  if (json.posts !== undefined && !isPlainObject(json.posts)) {
    return { ok: false, code: CODES.LEDGER_CORRUPTED, error: '账本的 posts 不是对象', book: null, file, exists: true }
  }
  return { ok: true, code: null, error: null, book: normalizeBook(json), file, exists: true }
}

/**
 * 旧格式（v1：`domains.json` 的 owners + registrations 两节）的**只读投影**。
 *
 * 只给两件事用：① T14 迁移的输入；② 迁移完成前，读侧还能如实回答"体系里现有几个岗"。
 * **不返回可写账本**（`writable:false`）——旧格式绝不允许被这套代码写回去（那条路是 CLI 的历史职责）。
 *
 * 投影规则：owners 一节 = 岗位层（layer 取 name 推，`system`/`main` 归层）；registrations 一节 =
 * 主会话层。同一个 key 两节都出现时**以 registrations 的 layer 为准**（它才带 layer 字段），
 * 但只产出一条（不制造重复岗位）。
 */
export function readLegacyBook(domainsFile) {
  const file = textOf(domainsFile)
  if (!file) return { ok: false, code: CODES.LEDGER_CORRUPTED, error: 'domainsFile 未配置', posts: [], writable: false }
  let raw
  try {
    raw = stripBom(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, code: null, error: null, posts: [], writable: false, exists: false }
    return { ok: false, code: CODES.LEDGER_CORRUPTED, error: messageOf(error), posts: [], writable: false }
  }
  let json
  try {
    json = JSON.parse(raw)
  } catch (error) {
    return { ok: false, code: CODES.LEDGER_CORRUPTED, error: `旧声明册不是合法 JSON：${messageOf(error)}`, posts: [], writable: false }
  }
  if (!isPlainObject(json)) {
    return { ok: false, code: CODES.LEDGER_CORRUPTED, error: '旧声明册顶层不是对象', posts: [], writable: false }
  }
  const owners = isPlainObject(json.owners) ? json.owners : {}
  const registrations = isPlainObject(json.registrations) ? json.registrations : {}
  const byKey = new Map()
  const put = (key, row, book) => {
    const clean = textOf(key)
    if (!clean) return
    const slot = nameFromPostId(clean)
    const layer = POST_LAYERS.includes(row.layer) ? row.layer : layerOfName(slot)
    const prev = byKey.get(clean.toLowerCase())
    // registrations 带 layer，优先；owners 先入，遇到 registrations 就覆盖成带层的那条。
    if (prev && book === 'registrations' && prev.book !== 'registrations') {
      byKey.set(clean.toLowerCase(), { ...prev, layer: row.layer || layer, book })
      return
    }
    if (prev) return
    byKey.set(clean.toLowerCase(), {
      legacyKey: clean,
      postId: clean, // 旧键**不是** postId 形状（没有 :p<n>），T14 迁移时再分配
      name: textOf(row.domain) || slot,
      layer,
      project: textOf(row.project) || projectFromPostId(clean),
      ownerSessionId: textOf(row.sessionId) || null,
      since: textOf(row.since) || null,
      by: textOf(row.by) || null,
      note: typeof row.note === 'string' ? row.note : '',
      createdAt: textOf(row.createdAt) || null,
      createdBy: textOf(row.createdBy) || null,
      revision: 0,
      lastOperationId: null,
      pendingHandoff: null,
      meta: {},
      history: [],
      terminatedAt: null,
      terminatedBy: null,
      terminateNote: null,
      legacy: true,
      book,
    })
  }
  for (const [key, row] of Object.entries(owners)) put(key, isPlainObject(row) ? row : {}, 'owners')
  for (const [key, row] of Object.entries(registrations)) put(key, isPlainObject(row) ? row : {}, 'registrations')
  return { ok: true, code: null, error: null, posts: [...byKey.values()], writable: false, exists: true }
}

// ---------------------------------------------------------------- 视图与查询

/** 岗位三态（**派生**，永不落盘）：terminated > staffed > vacant。 */
export function postState(post) {
  if (!post) return null
  if (textOf(post.terminatedAt)) return 'terminated'
  return textOf(post.ownerSessionId) ? 'staffed' : 'vacant'
}

/**
 * 岗位对外的**最小形状**（回执用；别把整条账本记录甩给调用者）。
 *
 * 2.0（T16 收尾）：原来 `declaration.js` 与 `messaging.js` 各有一份本地实现，字段完全一样。
 * 它描述的是**账本记录**的公开投影，住在账本模块里最合适；字段与旧实现逐字一致 ⇒
 * GUI / 回执的 `post.*` 契约不变。
 */
export function postInfo(post) {
  if (!post) return null
  return {
    postId: post.postId ?? null,
    name: post.name ?? null,
    project: post.project ?? null,
    layer: post.layer ?? null,
    ownerSessionId: post.ownerSessionId ?? null,
    state: postState(post),
  }
}

/** 未终结的岗位（活跃集合）：`name` 的唯一性只在它里面成立。 */
export function activePosts(book) {
  const posts = book && isPlainObject(book.posts) ? book.posts : {}
  return Object.values(posts).filter((post) => !textOf(post.terminatedAt))
}
export function terminatedPosts(book) {
  const posts = book && isPlainObject(book.posts) ? book.posts : {}
  return Object.values(posts).filter((post) => Boolean(textOf(post.terminatedAt)))
}

/** 名字查找（大小写不敏感）。`project` 给了就只在该项目里找（SPEC §2.3 裁决 J2：名字**项目内唯一**）。 */
export function findPostsByName(book, name, project) {
  const clean = textOf(name).toLowerCase()
  if (!clean) return { active: [], terminated: [] }
  const wanted = textOf(project).toLowerCase()
  const all = Object.values((book && book.posts) || {}).filter(
    (post) => !wanted || textOf(post.project).toLowerCase() === wanted,
  )
  const same = all.filter((post) => textOf(post.name).toLowerCase() === clean)
  return {
    active: same.filter((post) => !textOf(post.terminatedAt)),
    terminated: same.filter((post) => Boolean(textOf(post.terminatedAt))),
  }
}

/**
 * 解析一个岗位引用。返回 `{post, code, reason, candidates?}`；`code` 非空即"要拒绝"。
 *
 * 消歧规则（SPEC §9 裁决 J2：名字只在**项目内**唯一）：
 *   · `postId` ⇒ 精确命中，不需要项目上下文；
 *   · `name` + `project` ⇒ 该项目内查；
 *   · 裸 `name`（没给 project）⇒ 全体系找：**恰好一个**活跃候选才采用；
 *     多个候选 ⇒ `POST_NOT_FOUND` 并在 `candidates` 里列全，**绝不猜**（要求写「项目:名字」或传 project）。
 */
export function resolvePost(book, { postId, name, project } = {}) {
  const id = textOf(postId)
  if (id) {
    const post = book && book.posts ? book.posts[id] : null
    if (!post) return { post: null, code: CODES.POST_NOT_FOUND, reason: `账本里没有 ${id}` }
    if (textOf(post.terminatedAt)) return { post, code: CODES.POST_TERMINATED, reason: `岗位 ${id} 已终结` }
    return { post, code: null, reason: null }
  }
  const clean = textOf(name)
  if (!clean) return { post: null, code: CODES.POST_NOT_FOUND, reason: '没给 postId 也没给 name' }
  const wanted = textOf(project)
  const hits = findPostsByName(book, clean, wanted)
  if (hits.active.length === 1) return { post: hits.active[0], code: null, reason: null }
  if (hits.active.length > 1) {
    const candidates = hits.active.map((post) => ({ postId: post.postId, name: post.name, project: post.project, layer: post.layer }))
    return {
      post: null,
      code: CODES.POST_NOT_FOUND,
      reason:
        `裸名 ${clean} 在 ${hits.active.length} 个项目里都有：` +
        `${candidates.map((row) => `${row.project}:${row.name}`).join('、')}。` +
        '请写全「项目:名字」，或显式给 project，别让工具猜。',
      candidates,
    }
  }
  if (hits.terminated.length) {
    const last = hits.terminated[hits.terminated.length - 1]
    return {
      post: last,
      code: CODES.POST_TERMINATED,
      reason: `名字 ${clean} 的岗位已终结（要新建同名岗位请用 post 的 confirmReuseName）`,
    }
  }
  return { post: null, code: CODES.POST_NOT_FOUND, reason: `没有叫 ${clean} 的岗位${wanted ? `（项目 ${wanted}）` : ''}` }
}

/** 某个会话当前占着哪个岗位（公理二：最多一个；真出现多个时取层最高的一条并标 conflict）。 */
export function heldPostOf(book, sessionId) {
  const id = textOf(sessionId)
  if (!id) return { post: null, conflicts: [] }
  const held = activePosts(book).filter((post) => textOf(post.ownerSessionId) === id)
  if (!held.length) return { post: null, conflicts: [] }
  held.sort((a, b) => (LAYER_RANK[b.layer] || 0) - (LAYER_RANK[a.layer] || 0))
  return { post: held[0], conflicts: held.slice(1) }
}

/**
 * 权限推导（SPEC §2.5）：**由持有的岗位推导，不存独立字段**。
 * 返回 `null`（无岗＝无权限）或 `{layer, project, postId, name, human?}`。
 */
export function authorityOf(book, sessionId) {
  // ── 本机维护入口的权限：**全仓唯一一条不从账本推导出来的权限**（2026-11-15 收窄）。
  //
  // 为什么还需要这条豁免：「人」不持有任何岗位（永远不可能是 `ownerSessionId`），
  // 而 B2 要求"有权用户可代认领/代退出/换任三层岗位、可恢复空缺体系主岗"。
  // The local CLI and the authenticated workspace owner adapter may supply this reserved ID.
  // Session commands and tools still derive their callers from the host execution context.
  //
  // 为什么写成 `if` 而不是查表、也不新造 `layer:'human'`：
  //   · 写成 if —— 让人一眼看见"这里是边界"，而不是在某个表里隐形；
  //   · 不新造 layer —— 全仓有大量 `authority.layer === 'system'` 的分支，
  //     加第四个枚举值会**静默**破坏它们。
  // 语义：按 system 全通，额外带 `human:true` 供 `canManage()` 按动作收紧。
  //
  // ⚠️ 改动这一段需要单独评审：它是这套账本里唯一一处「不是从账本推出来的权限」。
  if (isLocalActor(sessionId)) {
    return { layer: 'system', project: '*', postId: null, name: '__local__', human: true }
  }
  const { post } = heldPostOf(book, sessionId)
  if (!post) return null
  return { layer: post.layer, project: post.project, postId: post.postId, name: post.name }
}

/** 能否管**这个项目**：system 全通；project 只管自己项目；domain 不管项目。 */
export function coversProject(authority, project) {
  if (!authority) return false
  if (authority.layer === 'system') return true
  if (authority.layer === 'project') return textOf(authority.project).toLowerCase() === textOf(project).toLowerCase()
  return false
}

/** 能否管**这个岗位**：system 全通；project 同项目；domain 只能是自己那个岗。 */
export function coversPost(authority, post) {
  if (!authority || !post) return false
  if (authority.layer === 'system') return true
  if (authority.layer === 'project') {
    return textOf(authority.project).toLowerCase() === textOf(post.project).toLowerCase()
  }
  return textOf(authority.postId) === textOf(post.postId)
}

/** 权威层的中文词（回执用；机器面只认 `layer` 三值）。 */
export function authorityWord(authority) {
  if (!authority) return '无岗'
  return authority.layer === 'system' ? 'system' : authority.layer === 'project' ? 'project' : 'domain'
}

// ---------------------------------------------------------------- postId 分配

/** 分配一个新的 `postId`（`<project>:p<n>`）。**只在事务内调用**。 */
export function allocatePostId(book, project) {
  const clean = textOf(project)
  if (!clean) throw new Error('allocatePostId 需要 project')
  let seq = Number(book.seq[clean])
  if (!Number.isFinite(seq) || seq < 1) seq = 1
  let candidate = `${clean}:p${seq}`
  // 防御：seq 与已有 postId 撞了就往后推（手改账本/合并过账本时才会发生）。
  while (Object.prototype.hasOwnProperty.call(book.posts, candidate)) {
    seq += 1
    candidate = `${clean}:p${seq}`
  }
  book.seq[clean] = seq + 1
  return candidate
}

// ---------------------------------------------------------------- 锁（跨进程）

/**
 * 账本级独占锁（`<stateDir>/posts.json.lock`）。**实现只有一份，就在 `fsx.js`**。
 *
 * F3（2026-11-06，锁统一）：本文件原来自己实现了一整套锁——`withBookLock` 的获取 / 重试 / 接管，
 * 外加 `lockContention` / `readLockHolder` / `pidIsDead` / `releaseLock` 四个私有函数，
 * 与 `fsx.js` 的 `withDomainsLock` / `withFileLock` 是**两份逐字重复**的实现。
 * 重复的代价已经付过一次：`fsx.js` 升级成载荷 `{pid, host, instanceId, at, schema:2}`、
 * 死锁接管前做**整包原文二次比对**、`foreign-host` 一律不接管、Windows 瞬时错有界重试之后，
 * 这里仍旧是那一套老的（只写 `{pid, at}`、释放时只比 pid）⇒ **同一把锁上跑着两套判定**，
 * 谁先进来决定了死锁到底能不能被接管、以及出事的是哪个入口。
 *
 * 现在这里只做一件事：把「账本锁」这个**业务名字**转发给 `fsx.withFileLock`。
 * 获取 / 重试 / 死锁接管 / 跨主机拒绝 / 释放全部只有 `fsx.js` 那一份；本文件不再包含任何锁算法。
 *
 * 契约**逐字不变**（外部 187 处测试与 doctor / migrate 都靠它）：
 *   · 入参 `(stateDir, fn)`，返回 `{ok, value, reason, error}`，**永不抛**；
 *   · reason 的既有字面量：`'no-state-dir'` / `'no-function'` / `'lock-failed'` / `'locked'` /
 *     `'function-threw'`。`withFileLock` 的返回形状与它逐字一致，所以这里是**纯转调**；
 *     `'foreign-host'` 是 fsx 那侧 F4 新增的一条，统一之后才会出现在本入口上——那正是
 *     「外来主机的锁不许被本机硬接管」该有的表现（老实现没有这个概念，只比 pid）。
 *
 * **不可重入**：锁内绝不许再调任何会取同一把锁的东西。`readRecentOps()` 是纯读、**不取锁**
 * （实现里只有 `readFileSync`，ENOENT 当空表，不 mkdir、不写任何东西），所以锁内调它是安全的
 * ——这也是 `transact()` 敢在锁内重读幂等表的依据。
 */
export function withBookLock(stateDir, fn) {
  const file = postsFile(stateDir)
  if (!file) return { ok: false, value: null, reason: 'no-state-dir', error: 'stateDir 未配置，无法加锁' }
  if (typeof fn !== 'function') return { ok: false, value: null, reason: 'no-function', error: '需要一个要执行的函数' }
  // 纯转发：`withFileLock(<file>, fn)` 自己拼 `<file>.lock`、自己 mkdir 父目录、自己重试 / 接管 / 释放。
  return withFileLock(file, fn)
}
// ---------------------------------------------------------------- 原子写（唯一名 tmp）

/** 唯一 tmp 名：**禁止固定名 `.tmp`**（SPEC §8：并发下会静默丢写，已复现）。 */
function tmpNameFor(target) {
  const stamp = `${process.pid}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  return `${target}.${stamp}.${os.hostname ? '' : ''}tmp`
}

/**
 * 原子写：唯一名 tmp + `rename` 重试（Windows 杀软会干扰，EACCES/EBUSY/EPERM 都重试）。
 * **故意抛错**，调用方负责转成自己的回执形状。调用约定：**必须在 `withBookLock()` 里调用**。
 */
export function writeBookAtomic(file, book) {
  return writeTextAtomic(file, `${JSON.stringify(book, null, 2)}\n`)
}

/**
 * 原子写**任意文本**（同一套唯一名 tmp + rename 重试）。
 * 给 JSONL 这类"一行一条"的文件用：它们不能用 `JSON.stringify` 整包重写，否则读侧按行解析会全挂。
 */
export function writeTextAtomic(file, body) {
  const target = textOf(file)
  if (!target) throw new Error('写入路径为空')
  const text = String(body ?? '')
  fs.mkdirSync(path.dirname(target), { recursive: true })
  const tmp = tmpNameFor(target)
  try {
    fs.writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx' })
    let lastError = null
    let renamed = false
    for (let attempt = 0; attempt <= RENAME_RETRIES && !renamed; attempt += 1) {
      if (attempt > 0) sleepSync(RENAME_WAIT_MS)
      try {
        fs.renameSync(tmp, target)
        renamed = true
      } catch (error) {
        lastError = error
      }
    }
    if (!renamed) throw lastError
    return { bytes: Buffer.byteLength(text, 'utf8') }
  } finally {
    try {
      fs.unlinkSync(tmp)
    } catch {
      /* 已经 rename 走了 / 清理失败都不掩盖原始错误 */
    }
  }
}

// ---------------------------------------------------------------- 幂等（recent-ops）

/** 读最近操作表。**不建目录**；读不懂就当空表（幂等是优化，不能让主流程失败）。 */
export function readRecentOps(stateDir) {
  const file = recentOpsFile(stateDir)
  if (!file) return { ok: false, entries: [], error: 'stateDir 未配置' }
  try {
    const json = JSON.parse(stripBom(fs.readFileSync(file, 'utf8')))
    const entries = isPlainObject(json) && Array.isArray(json.entries) ? json.entries.filter(isPlainObject) : []
    return { ok: true, entries, error: null }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, entries: [], error: null }
    return { ok: false, entries: [], error: messageOf(error) }
  }
}

function writeRecentOps(stateDir, entries) {
  const file = recentOpsFile(stateDir)
  if (!file) return { ok: false, error: 'stateDir 未配置' }
  try {
    writeBookAtomic(file, { schemaVersion: 1, updatedAt: nowIso(), entries })
    return { ok: true, error: null }
  } catch (error) {
    return { ok: false, error: messageOf(error) }
  }
}

/** 一次操作的**载荷指纹**：同一个 operationId 换了内容 ⇒ `OPERATION_DUPLICATED`。 */
export function payloadFingerprint(type, args) {
  const src = isPlainObject(args) ? args : {}
  return sha1(JSON.stringify({ type, ...src }))
}

// ---------------------------------------------------------------- 事件流追加

/**
 * 追加一条事件（SPEC §3.2 形状）。**只追加、只增不改**；不记正文。
 * 永不抛：记账失败不许把一次成功的原语变成失败（回执里带 `eventRecorded:false`）。
 */
export function appendEvent(stateDir, event) {
  const src = isPlainObject(event) ? event : {}
  const file = eventFile(stateDir, src.ts)
  if (!file) return { ok: false, error: 'stateDir 未配置', file: null }
  const line = JSON.stringify({
    operationId: textOf(src.operationId) || null,
    operationType: textOf(src.operationType) || 'unknown',
    postId: textOf(src.postId) || null,
    postName: textOf(src.postName) || null,
    actorSessionId: textOf(src.actorSessionId) || null,
    asAuthority: src.asAuthority === undefined ? null : src.asAuthority,
    previousOwner: textOf(src.previousOwner) || null,
    newOwner: textOf(src.newOwner) || null,
    ts: textOf(src.ts) || nowIso(),
    prevRevision: Number.isFinite(Number(src.prevRevision)) ? Number(src.prevRevision) : null,
    newRevision: Number.isFinite(Number(src.newRevision)) ? Number(src.newRevision) : null,
    result: textOf(src.result) || 'ok',
    reason: src.reason === undefined ? null : src.reason,
    kind: EVENT_KINDS.includes(src.kind) ? src.kind : 'work',
  })
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${line}\n`, 'utf8')
    return { ok: true, error: null, file }
  } catch (error) {
    return { ok: false, error: messageOf(error), file }
  }
}

// ---------------------------------------------------------------- 安全日志（T6）

/**
 * 记一条安全事件。**永不抛、绝不影响主流程**（安全日志是证据，不是业务）。
 * 与「拒绝零写盘」的调和：`security.js` 只在 state 目录**已存在**时写；目录不存在就跳过。
 */
function noteSecurity(stateDir, spec, kind, code, reason) {
  try {
    const event = spec && spec.securityEvent && typeof spec.securityEvent === 'object' ? spec.securityEvent : {}
    recordSecurity(
      stateDir,
      {
        kind,
        actorSessionId: event.actorSessionId ?? spec?.actorSessionId,
        asAuthority: event.asAuthority ?? null,
        targetPostId: event.targetPostId ?? spec?.postId ?? spec?.args?.postId ?? null,
        action: event.action ?? spec?.type,
        code: code ?? null,
        reason: reason ?? null,
      },
      { enabled: !(spec && spec.securityEnabled === false) },
    )
  } catch {
    /* 安全日志失败不许把一次成功的原语变成失败，也不许把一次拒绝变成异常 */
  }
}

/**
 * 特权动作判定（SPEC §3.3）：开岗 / 终结一律算；代认领 / 代退役 / 代交接 = 操作人不是当事人。
 * 判定只用回执里已有的事实（`detail.previousOwner/newOwner`），不看调用方声明。
 */
function isPrivilegedAction(type, receiptValue, actorSessionId) {
  const actor = textOf(actorSessionId)
  const detail = receiptValue && typeof receiptValue === 'object' && receiptValue.detail ? receiptValue.detail : {}
  if (type === 'post' || type === 'terminate') return true
  if (type === 'claim') return Boolean(detail.newOwner) && textOf(detail.newOwner) !== actor
  if (type === 'release') return Boolean(detail.previousOwner) && textOf(detail.previousOwner) !== actor
  if (type === 'handoff' || type === 'handoff-begin') return Boolean(detail.previousOwner) && textOf(detail.previousOwner) !== actor
  return false
}

// ---------------------------------------------------------------- 事务（唯一写入口）

/**
 * **一次幂等判定**：锁外的快速回放与锁内的第二次判定**共用这一份实现**。
 *
 * 为什么抽出来：这两处必须给出**逐字相同**的判定（同 id + 同指纹 ⇒ 回放；同 id + 不同指纹 ⇒
 * `OPERATION_DUPLICATED`）。如果各写一份，迟早会出现「锁外回放、锁内拒绝」这种自相矛盾的回执。
 *
 * @param entry        幂等表里命中的那条记录（没命中就传 undefined）
 * @param operationId  本次的 operationId
 * @param fingerprint  本次的载荷指纹
 * @returns null（没命中）｜回放回执｜拒绝回执
 */
function idempotentVerdict(entry, operationId, fingerprint) {
  if (!entry) return null
  if (textOf(entry.fingerprint) && textOf(entry.fingerprint) !== fingerprint) {
    return {
      ...receipt({
        ok: false,
        code: CODES.OPERATION_DUPLICATED,
        message: `operationId ${operationId} 已经用于另一次不同内容的操作（拒绝覆盖）`,
        operationId,
        detail: { previousType: entry.type ?? null },
      }),
      wrote: false,
      zeroWrite: true,
    }
  }
  return { ...(isPlainObject(entry.receipt) ? entry.receipt : {}), replayed: true, wrote: false, zeroWrite: true }
}

/**
 * **唯一写盘入口**：读 → 校验 → 写 在同一互斥区间里完成（SPEC §3.5）。
 *
 * 流程（顺序是刻意的，每一步都写清"为什么"）：
 *   1. 参数级拒绝（不碰盘）：没 stateDir / 没 operationId；
 *   2. **锁外快速回放**（只读 recent-ops）：同 id 且同指纹 ⇒ 直接回放，连锁都不用取。
 *      它只用于省掉一次取锁；`spec.plan` 与「拼 nextEntries」都**不用**它的结果（理由见下）；
 *   3. **锁外预演**：读账本 + `spec.plan(book)`。确定性拒绝在这里返回——保证「拒绝零写盘」，
 *      并且连状态目录都不建（`readRecentOps` / `readBook` 都是只读、ENOENT 当空，不 mkdir）；
 *   4. 拿锁 → 锁内重读账本 → **锁内重读幂等表** → **锁内第二次幂等判定** → 再 `plan` 一次
 *      （防 TOCTOU）→ 通过才写；
 *   5. 写账本（一次原子替换）→ 追加事件 → 追加 recent-ops。
 *      副作用都在**提交之后**（SPEC §3.5 事务边界）；这三步的**顺序不许反过来**：先写 recent-ops
 *      再写账本，崩在中间会留下"回放了一次根本没发生的成功"，那是比"重跑一次"坏得多的错误方向。
 *      崩在账本与 recent-ops 之间 ⇒ 重试 ⇒ 重跑一次（安全方向）。
 *
 * F2（2026-11-06，两个并发缺陷）：
 *   · **F2-a 旧快照覆写**：`recent` 以前是锁外读的，两个进程同时进来时后写者用自己那份旧 entries
 *     拼 nextEntries ⇒ 先写者的幂等记录被抹掉 ⇒ 同一个 operationId 重放时查不到 ⇒ 重复执行一次
 *     业务操作（重复开岗）。现在拼表基准是 **`inLockRecent`**（拿到锁之后重读的那一份），
 *     锁外那份只配做快速回放。
 *   · **F2-b 锁内没有第二次判定**：只把读挪进锁内，只能做到"记录不丢"；重复请求照样会被执行
 *     （锁外判定读到的是旧表）。现在锁内补了第二次判定：命中 ⇒ 回放 / 拒绝，**一个字节都不写**。
 *
 * `spec.plan(book)` 约定：返回 `{ok:true, receipt, event}`（会就地改 book），
 * 或 `{ok:false, code, message, detail}`（**绝不许改 book**）；它会被调两次（锁外预演 + 锁内重判），
 * 所以必须**幂等且无外部副作用**。
 */
export function transact(stateDir, spec) {
  const meta = isPlainObject(spec) ? spec : {}
  const operationId = textOf(meta.operationId)
  const type = textOf(meta.type) || 'unknown'
  if (!textOf(stateDir)) {
    return { ...receipt({ ok: false, code: CODES.LEDGER_CORRUPTED, message: 'stateDir 未配置，无法读写账本', operationId }), wrote: false, zeroWrite: true }
  }
  if (!operationId) {
    return { ...receipt({ ok: false, code: CODES.LEDGER_CORRUPTED, message: '缺少 operationId（幂等与审计都靠它）', operationId: null }), wrote: false, zeroWrite: true }
  }
  const fingerprint = textOf(meta.fingerprint) || payloadFingerprint(type, meta.args)

  // ── 2. 锁外快速回放：同一个 operationId 再提交 ⇒ 回放上次结果（不写盘，也不取锁）。
  //
  // 为什么保留这一次锁外读：既有契约是「拒绝路径连状态目录都不建」（posts-ledger H4）。
  // `readRecentOps` 恰好满足——只 readFileSync、ENOENT 当空表、**不 mkdir、不取锁**。
  // 为什么它**不能**用来拼 nextEntries：这是锁外快照；两个进程同时进来时，后写者会拿旧快照覆盖
  // 先写者的记录 ⇒ 幂等记录被抹掉 ⇒ 同一个 operationId 重放时查不到 ⇒ 重复执行一次业务操作（F2-a）。
  // 拼表的唯一基准只能是拿锁之后重读的那一份（见锁内 `inLockRecent`）。
  const fastRecent = readRecentOps(stateDir)
  const fastHit = fastRecent.entries.find((entry) => textOf(entry.operationId) === operationId)
  const fastVerdict = idempotentVerdict(fastHit, operationId, fingerprint)
  if (fastVerdict) return fastVerdict

  // ── 3. 锁外预演：确定性拒绝在这里结束（不建目录、不写文件）。
  const preview = readBook(stateDir)
  if (!preview.ok) {
    noteSecurity(stateDir, meta, 'integrity', preview.code, `账本不可写：${preview.error}`)
    return {
      ...receipt({
        ok: false,
        code: preview.code,
        message: `${preview.code === CODES.SCHEMA_TOO_NEW ? '账本版本过新，拒绝启动写入' : '账本读不懂，拒绝写入（进只读诊断模式）'}：${preview.error}`,
        operationId,
      }),
      wrote: false,
      zeroWrite: true,
    }
  }
  const previewBook = preview.book || emptyBook()
  const previewed = meta.plan(previewBook)
  if (!previewed || previewed.ok !== true) {
    noteSecurity(stateDir, meta, 'deny', previewed?.code || CODES.LEDGER_CORRUPTED, previewed?.message || '操作被拒绝')
    return {
      ...receipt({
        ok: false,
        code: (previewed && previewed.code) || CODES.LEDGER_CORRUPTED,
        message: (previewed && previewed.message) || '操作被拒绝',
        operationId,
        postId: previewed && previewed.postId,
        revision: previewed && previewed.revision,
        detail: previewed && previewed.detail,
      }),
      wrote: false,
      zeroWrite: true,
    }
  }

  // ── 4. 拿锁后重读重判（TOCTOU 唯一防线）+ 锁内第二次幂等判定（F2-b）。
  const locked = withBookLock(stateDir, () => {
    // a. 锁内重读账本：读不懂 ⇒ race 拒绝（锁外那份可能已经被别人改坏了）。
    const current = readBook(stateDir)
    if (!current.ok) return { ok: false, code: current.code, message: current.error, race: true }
    const book = current.book || emptyBook()

    // b. **锁内重读幂等表**（F2-a）：这是本次拼 nextEntries 的**唯一基准**。
    //    `readRecentOps` 不取锁（纯 readFileSync、ENOENT 当空、不 mkdir），所以在锁内调用安全，
    //    不会把自己等成死锁——doctor 里 `withBookLock(... selfCheck ...)` 那条既有路径同样靠这一点。
    const inLockRecent = readRecentOps(stateDir)

    // c. **锁内第二次幂等判定**（F2-b）：从锁外那次判定到现在，另一个进程完全可能已经把同一个
    //    operationId 的成功记录写进来了（锁外判定读到的是旧表）。没有这一道，重复请求就会被
    //    **再执行一次**——正是 F2 的"重复开岗"。命中 ⇒ 回放 / 拒绝，两种情况都不写盘。
    const inLockHit = inLockRecent.entries.find((entry) => textOf(entry.operationId) === operationId)
    const inLockVerdict = idempotentVerdict(inLockHit, operationId, fingerprint)
    if (inLockVerdict) {
      if (inLockVerdict.replayed === true) {
        // 回放：把上次的回执原样带回（外层统一补 replayed / wrote / zeroWrite）。
        return { ok: true, replayed: true, receipt: isPlainObject(inLockHit.receipt) ? inLockHit.receipt : {} }
      }
      // 同 id 不同内容：拒绝。**不写账本、不写事件、不写 recent-ops**。
      return { ok: false, duplicated: true, code: inLockVerdict.code, message: inLockVerdict.message, detail: inLockVerdict.detail }
    }

    // d. 锁内重判：栈外（锁外）预演之后账本可能已经变了，确定性拒绝要再判一次。
    const planned = meta.plan(book)
    if (!planned || planned.ok !== true) {
      return { ok: false, code: planned?.code || CODES.LEDGER_CORRUPTED, message: planned?.message || '操作被拒绝', race: true }
    }
    book.updatedAt = nowIso()
    // ── 阶段 1「只写不读」（2026-11-06）：每次成功写盘顺手补齐账本的三段身份 ——
    //    systemId（生成一次、永不改写）/ projects / indings。
    //    **行为逐字不变**：所有既有判定仍然走 cwd 推算；这三段今天没有任何读侧消费者。
    //    老版本插件读到新账本只会忽略它们（normalizeBook 的 {...src} 会原样保留未知顶层键）。
    ensureIdentity(book, { actorSessionId: meta.actorSessionId })
    // ── 「没有变更」：`plan()` 可以返回 `noop:true` 表示"这件事成立，但没有可写的变化"
    //    （例：无岗会话 `/exit`）。它**不是错误**，也不该产生一次写盘、一条事件、一个幂等记录：
    //    写进去就等于给账本留一条"什么也没发生"的操作，还会让"同一 operationId 重放"退化成
    //    回放一条虚假的成功。所以在这里直接返回，连 `writeBookAtomic` 都不调。
    if (planned.noop === true) {
      return { ok: true, noop: true, receipt: planned.receipt }
    }
    // ── 5. 提交：一次原子替换（真值）→ 再追加事件与操作表（可重建的记录）。
    const written = writeBookAtomic(postsFile(stateDir), book)
    const event = isPlainObject(planned.event) ? planned.event : null
    const recorded = event ? appendEvent(stateDir, { ...event, operationId: textOf(meta.correlationId) || operationId, operationType: event.operationType || type, kind: meta.kind }) : { ok: false, error: 'no-event' }
    // g. 拼表基准＝**锁内**读到的那一份（F2-a）；用锁外快照就会抹掉别人在这段时间里写进来的记录。
    const nextEntries = [
      ...inLockRecent.entries.filter((entry) => textOf(entry.operationId) !== operationId),
      { operationId, type, fingerprint, postId: planned.receipt?.postId ?? null, at: nowIso(), receipt: planned.receipt },
    ].slice(-RECENT_OPS_MAX)
    const ops = writeRecentOps(stateDir, nextEntries)
    // T6：特权动作（开岗 / 终结 / 代认领 / 代退役 / 代交接）单独留痕。
    if (isPrivilegedAction(type, planned.receipt, meta.actorSessionId)) {
      noteSecurity(
        stateDir,
        { ...meta, securityEvent: { ...(planned.event || {}), actorSessionId: planned.event?.actorSessionId ?? meta.actorSessionId } },
        'privilege',
        null,
        planned.event?.reason ?? null,
      )
    }
    return {
      ok: true,
      receipt: planned.receipt,
      bytes: written.bytes,
      eventRecorded: recorded.ok === true,
      eventError: recorded.ok === true ? null : recorded.error,
      opsRecorded: ops.ok === true,
      postId: planned.receipt?.postId ?? null,
      revision: planned.receipt?.revision ?? null,
    }
  })

  if (!locked.ok) {
    // 拿到锁之后才发现被拒（竞态）⇒ 仍不写账本；如实标 race。
    return {
      ...receipt({
        ok: false,
        code: CODES.LEDGER_CORRUPTED,
        message: `写入失败（${locked.reason}）：${locked.error}`,
        operationId,
      }),
      wrote: false,
      zeroWrite: true,
      race: true,
    }
  }
  const outcome = locked.value || {}
  // 「没有变更」：计划成立但无可写内容（见锁内那段注释）。回执如实，`wrote:false`。
  if (outcome.noop === true) {
    return { ...(isPlainObject(outcome.receipt) ? outcome.receipt : {}), wrote: false, zeroWrite: true, changed: false }
  }
  // 锁内回放：形状与锁外回放**逐字相同**（只带上次回执 + replayed / wrote / zeroWrite）。
  if (outcome.replayed === true) {
    return { ...(isPlainObject(outcome.receipt) ? outcome.receipt : {}), replayed: true, wrote: false, zeroWrite: true }
  }
  // 锁内判定发现"同 id 不同内容"：与锁外那条拒绝路径同形，且同样不写安全日志（与既有行为一致）。
  if (outcome.duplicated === true) {
    return {
      ...receipt({ ok: false, code: outcome.code, message: outcome.message, operationId, detail: outcome.detail }),
      wrote: false,
      zeroWrite: true,
    }
  }
  if (outcome.ok !== true) {
    noteSecurity(stateDir, meta, 'deny', outcome.code || CODES.LEDGER_CORRUPTED, outcome.message || '操作被拒绝')
    return {
      ...receipt({
        ok: false,
        code: outcome.code || CODES.LEDGER_CORRUPTED,
        message: outcome.message || '操作被拒绝',
        operationId,
      }),
      wrote: false,
      zeroWrite: true,
      race: outcome.race === true,
    }
  }
  return {
    ...outcome.receipt,
    wrote: true,
    zeroWrite: false,
    bytes: outcome.bytes ?? null,
    eventRecorded: outcome.eventRecorded === true,
    eventError: outcome.eventError ?? null,
    opsRecorded: outcome.opsRecorded === true,
  }
}

/**
 * 读事件（T10 的读侧）：按 `operationId` 取一条流程的全过程，或按天取。
 * 坏行跳过、缺文件当空，**永不抛**（事件流是证据，不是真值）。
 */
export function readEvents(stateDir, options = {}) {
  const opts = options && typeof options === 'object' ? options : {}
  const wanted = textOf(opts.operationId)
  const file = eventFile(stateDir, opts.date)
  if (!file) return { ok: false, entries: [], error: 'stateDir 未配置' }
  let text = ''
  try {
    text = stripBom(fs.readFileSync(file, 'utf8'))
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, entries: [], error: null }
    return { ok: false, entries: [], error: messageOf(error) }
  }
  const entries = []
  for (const line of text.split(/\r?\n/)) {
    const clean = line.trim()
    if (!clean) continue
    try {
      const row = JSON.parse(clean)
      if (!isPlainObject(row)) continue
      if (wanted && textOf(row.operationId) !== wanted) continue
      entries.push(row)
    } catch {
      /* 坏行跳过 */
    }
  }
  const limit = Number.isFinite(Number(opts.limit)) && Number(opts.limit) > 0 ? Number(opts.limit) : 0
  return { ok: true, entries: limit ? entries.slice(-limit) : entries, error: null }
}

// ---------------------------------------------------------------- 派生视图（只读）

/** 给 `/state.posts[]` 用的投影（形状与 0.8.19 的三态段兼容，只加字段）。 */
export function postsView(book) {
  const all = Object.values((book && book.posts) || {})
  return all
    .map((post) => ({
      key: post.postId, // 0.8.19 的兼容键位：GUI 与旧测试读 `key`
      postId: post.postId,
      name: post.name,
      layer: post.layer,
      project: post.project,
      inBook: true,
      state: postState(post),
      sessionId: post.ownerSessionId,
      ownerSessionId: post.ownerSessionId,
      since: post.since,
      by: post.by,
      createdAt: post.createdAt,
      createdBy: post.createdBy,
      postNote: post.note || null,
      note: post.note,
      revision: post.revision,
      pendingHandoff: post.pendingHandoff,
      history: post.history,
      terminatedAt: post.terminatedAt,
      terminatedBy: post.terminatedBy,
      terminateNote: post.terminateNote,
    }))
    .sort((a, b) => String(a.key).localeCompare(String(b.key)))
}

export function postsCountsOf(book) {
  const rows = postsView(book)
  return {
    total: rows.length,
    staffed: rows.filter((row) => row.state === 'staffed').length,
    vacant: rows.filter((row) => row.state === 'vacant').length,
    terminated: rows.filter((row) => row.state === 'terminated').length,
  }
}
