/**
 * ⚠️ 本文件属于 **L3 宿主适配层**：需要宿主能力（`ctx`），而 `lib/core/` 只认账本与规则。
 *
 * dsh-post-owner — 斜杠命令层（薄编排：解析输入 → 查身份 → 调一条原语 → 回中文回执）。
 *
 * **1.0 后端（2026-11-16）的命令面是九条**：
 *
 *   /status      查看任职（只读）
 *   /context     读岗位正文（只读）：职责 / 项目目标 / 本岗目标与短期任务 + 缺项
 *   /project     项目材料：check（只读）/ link（只写项目记录）/ fill（只补缺失）
 *   /post        开岗（空岗）
 *   /claim       认领空岗（首次建制也走这条）
 *   /duty        维护岗位职责（管理权限 + 预期版本 + 无活动交接窗口）
 *   /handoff <岗位> --to <会话id|new>   换任（已有会话 / 新建会话各一条路径）
 *   /exit [岗位] 退出任职（裸＝退出本人；带岗位＝有权的代退出）
 *   /terminate <岗位>            终结空岗
 *
 * 为什么删掉那九条（/register /initialize /handoff(旧) /retire /release /post(旧形状)
 * /spawn /newpost /unpost /deretire /claim(旧形状) /transfer）：
 *   · 它们各自带一套**自己的**权限判断（`coversPost` / `retiredAt` 门禁 / 请求体声明身份），
 *     与 `authority.js` 的权限表不一致 —— 同一个动作，命令、菜单、工具给出三种答案；
 *   · 用户裁定「公开 1.0.0 只发布新接口/运行路径」，旧入口留在生产切换那边，不随包发布。
 *
 * 三条纪律：
 *   · **身份只认宿主注入的 `invocation.agent.id`**。请求体里的 `sessionId`、提示词里声明的身份、
 *     界面可填的身份字段，一律不认（1.0 前 `actorKind:'human'` 那条通道已随前端一起关掉）。
 *   · 命令只做：解析 → 解析岗位引用（账本）→ 调**一条**原语 → 把原语回执翻成人话。
 *     预期版本/预期现任一律从**本次读到的账本**取，并原样交给原语二次校验。
 *   · 操作标识＝`invocation.commandId`（宿主为每次调用生成的幂等键）。入口若重试同一次调用，
 *     原语按同一个 operationId 回放，不会把"同一件事"再做一遍。
 */

import { dutiesOf, projectOfCwd } from '../../core/identity.js'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { POSTLOG_LEAVING_HINT } from '../../core/maintenance-duties.js'
import { resolveProjectForState } from '../../core/project-resolver.js'
import { eventFromCommandCall, noteEvent } from '../../core/ledger.js'
import { resolveProjectFacts, rememberProjectFacts, materialSnapshot } from '../../core/project-facts.js'
import { readPostContext } from '../../core/post-context.js'
import { stateRoot, isFullSessionId, isSessionIdLike } from '../../core/shared.js'
import { withFileLock } from '../../core/fsx.js'
import { deliveryLine } from './context-delivery.js'
import { mintTicket } from './desk-auth.js'
import { webOrigin } from './host-glue.js'
import { postlogNotice, postlogNoticeLine, withPostlogNotice } from './postlog-notice.js'
import { warn } from './tools.js'
import { readBook, resolvePost, heldPostOf, authorityOf } from '../../core/posts.js'
import { canManage, POST_ACTIONS } from '../../core/authority.js'
import { readCreateMemo, writeCreateMemo } from '../../core/handoff-create-memo.js'

/** One-line receipt text. Everything user-facing is Chinese and states the next step. */
function reply(ok, lines) {
  const body = Array.isArray(lines) ? lines.join('\n') : String(lines)
  return { kind: ok ? 'success' : 'error', text: body }
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * 命令输入分词（最小实现，2026-11-26）：
 *   · 空白分隔；`"…"` / `'…'` 包住的部分不切分；
 *   · 反斜杠转义**空白 / 引号 / 反斜杠**（例如 `\ ` 保住一个空格）。
 *     注意：`\` **不吞普通字符** —— Windows 路径里的反斜杠必须原样保留，
 *     不能像 POSIX shell 那样把反斜杠一律吃掉；
 *   · 未闭合引号按字面处理：从开引号起到结尾整串作为一个 token（引号保留，不吞内容）；
 *   · 空白/空串 ⇒ []；无引号无转义时与旧的 `trim().split(/\s+/)` 逐字相同。
 */
function words(rawInput) {
  const text = String(rawInput ?? '')
  const out = []
  let buf = ''
  let started = false
  let quote = ''
  let quoteStart = -1
  let quotePrefix = ''
  const escapable = (ch) => ch === '"' || ch === "'" || ch === '\\' || /\s/u.test(ch)
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === quote) {
        quote = ''
        quoteStart = -1
        continue
      }
      if (ch === '\\' && i + 1 < text.length && escapable(text[i + 1])) {
        buf += text[i + 1]
        i += 1
        continue
      }
      buf += ch
      continue
    }
    if (ch === '\\' && i + 1 < text.length && escapable(text[i + 1])) {
      buf += text[i + 1]
      i += 1
      started = true
      continue
    }
    if (ch === '"' || ch === "'") {
      quote = ch
      quoteStart = i
      quotePrefix = buf
      started = true
      continue
    }
    if (/\s/u.test(ch)) {
      if (started) {
        out.push(buf)
        buf = ''
        started = false
      }
      continue
    }
    buf += ch
    started = true
  }
  if (quote) {
    // 未闭合：按字面把剩余整串（含开引号）交出去，不静默吞掉。
    buf = quotePrefix + text.slice(quoteStart)
    started = true
  }
  if (started) out.push(buf)
  return out
}

/** 这些开关的取值是**自由文本**，允许跨词：`--note 带 空格 的 职责` / `--note=一段 两段`。 */
const FREE_TEXT_FLAGS = new Set(['note', 'reason', 'title'])

/** Parse `key=value` / `--key value` pairs; returns { flags:Set, values:Map, keys:Map, rest:[] }. */
function parseFlags(tokens) {
  const flags = new Set()
  const values = new Map()
  const keys = new Map()
  const rest = []
  const list = Array.isArray(tokens) ? tokens : []
  for (let i = 0; i < list.length; i += 1) {
    const token = list[i]
    if (token.startsWith('--')) {
      const eq = token.indexOf('=')
      // `--key=value`：在第一个 `=` 处拆开；自由文本开关把后续非 `--` 词一并并入值。
      if (eq > 2) {
        const inlineName = token.slice(2, eq)
        let inlineValue = token.slice(eq + 1)
        if (FREE_TEXT_FLAGS.has(inlineName)) {
          let next = i + 1
          while (next < list.length && !list[next].startsWith('--')) {
            inlineValue += (inlineValue === '' ? '' : ' ') + list[next]
            next += 1
          }
          i = next - 1
        }
        keys.set(inlineName, inlineValue)
        continue
      }
      const name = token.slice(2)
      const next = list[i + 1]
      // 自由文本开关：允许 `--note 带 空格 的 职责`（吃到下一个 `--` 开关为止）。
      if (FREE_TEXT_FLAGS.has(name) && next !== undefined && !next.startsWith('--')) {
        let value = next
        let cursor = i + 2
        while (cursor < list.length && !list[cursor].startsWith('--')) {
          value += ' ' + list[cursor]
          cursor += 1
        }
        keys.set(name, value)
        i = cursor - 1
        continue
      }
      // `--to <会话>` 与 `--to=<会话>` 两种写法都接受：前者更自然，后者不会吞掉下一个位置参数。
      if (next !== undefined && !next.startsWith('--') && !looksLikePostRef(name)) {
        keys.set(name, next)
        i += 1
        continue
      }
      flags.add(name)
      continue
    }
    const eq = token.indexOf('=')
    if (eq > 0) {
      values.set(token.slice(0, eq), token.slice(eq + 1))
      continue
    }
    rest.push(token)
  }
  return { flags, values, keys, rest }
}

/** 只有这几个开关带值；其余 `--flag` 一律当布尔开关（避免把位置参数当值吞掉）。 */
function looksLikePostRef(name) {
  // 2026-11-16（B6/B4）：`root` / `project-file` / `cwd` / `title` 也都是"带值开关"。
  // 漏一个的症状很隐蔽：`/project link p --root <路径>` 会把路径当成位置参数，命令层读 `keys.get('root')`
  // 得到空值，于是回一句"确认位置要给根"——看起来像用户没写，其实是解析器吃了它。
  // 2026-11-17（V30）：`operation-id` 同样是带值开关。漏了它，操作号永远取 commandId，
  // 幂等闸与建会话备忘全部失效（隔离实例实测：同号重试仍多建一条会话）。
  // 2026-11-17（V31）：`for`（页面 nonce）与 `ttl`（票有效期）也是带值开关——
  // 漏了 `for` 会让 `/desk --for <nonce>` 吞掉 nonce，页面永远取不到票。
  return !['to', 'note', 'reason', 'expected-revision', 'operation-id', 'project', 'root', 'project-file', 'cwd', 'title', 'for', 'ttl'].includes(name)
}

/** The caller's cwd without throwing when the host service is absent. */
export function callerCwd(ctx, agent) {
  // cwd 的三条来源，按**确定性**排序：
  //   ① `agent.cwd`——宿主若直接挂上就用它（最省事，但不是所有宿主版本都挂）；
  //   ② `agent.session.header.cwd`——**一定存在**的那一处：dsh-session 的 `create()` 要求
  //      `meta.cwd` 必须是绝对路径，验证过才写进 immutable header；
  //   ③ `workingDirectory.get(session)`——需要服务在场，作为最后兜底。
  try {
    const direct = agent && typeof agent.cwd === 'string' ? agent.cwd.trim() : ''
    if (direct) return direct
    const header = agent && agent.session && agent.session.header ? agent.session.header.cwd : null
    if (typeof header === 'string' && header.trim()) return header.trim()
    const wd = ctx && typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx && ctx.workingDirectory
    if (!wd || typeof wd.get !== 'function') return null
    const session = agent && agent.session ? agent.session : null
    if (!session) return null
    const cwd = wd.get(session)
    return typeof cwd === 'string' && cwd.trim() ? cwd.trim() : null
  } catch {
    return null
  }
}

function callerId(agent) {
  const id = agent && agent.id ? String(agent.id) : ''
  return id || null
}

/** 一段 cwd 属于哪个项目（账本 bindings 优先，没绑才退回目录名）。 */
function projectNameOf(cwd, config) {
  if (config && config.stateDir !== undefined) {
    return resolveProjectForState(config.stateDir, cwd).project || null
  }
  const resolved = projectOfCwd(cwd)
  return resolved && resolved.project ? resolved.project : null
}

/** 读账本（只读；读不懂就如实说，不猜）。 */
function bookOf(deps) {
  try {
    const dir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
    if (!dir) return { ok: false, error: 'stateDir 未配置，读不到账本' }
    const read = readBook(dir)
    if (!read || read.ok !== true) return { ok: false, error: `账本读不懂（${(read && read.code) || 'unknown'}）` }
    return { ok: true, book: read.book }
  } catch (error) {
    return { ok: false, error: error && error.message ? error.message : String(error) }
  }
}

/** `项目:岗位 | 岗位 | postId` → 唯一活跃岗位；歧义/不存在都拒绝（复用 `resolvePost`，不另写一套）。 */
function resolveTarget(book, raw, fallbackProject) {
  const key = textOf(raw)
  if (!key) return { ok: false, error: '没给岗位（写「项目:岗位」，给了 cwd 时可以只写岗位名）' }
  if (book && book.posts && book.posts[key]) {
    const found = resolvePost(book, { postId: key })
    return found.post ? { ok: true, post: found.post } : { ok: false, error: found.reason || `账本里没有 ${key}` }
  }
  const colon = key.indexOf(':')
  if (colon > 0) {
    const found = resolvePost(book, { name: key.slice(colon + 1), project: key.slice(0, colon) })
    return found.post && !found.code ? { ok: true, post: found.post } : { ok: false, error: found.reason || `账本里没有 ${key}` }
  }
  const found = resolvePost(book, { name: key, ...(fallbackProject ? { project: fallbackProject } : {}) })
  return found.post && !found.code ? { ok: true, post: found.post } : { ok: false, error: found.reason || `账本里没有 ${key}` }
}

/** 已知的会话 id（在线顶层会话 ∪ 账本里的在岗会话）——短号解析只在**唯一命中**时接受。 */
function knownSessionIds(ctx, deps) {
  const ids = new Set()
  try {
    const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : ctx && ctx.agents
    const roots = agents && typeof agents.roots === 'function' ? agents.roots() : []
    for (const row of Array.isArray(roots) ? roots : []) if (row && row.id) ids.add(String(row.id))
  } catch {
    /* agents unavailable: 账本那一段还会补 */
  }
  try {
    for (const [sid] of dutiesOf(deps && deps.config)) if (sid) ids.add(String(sid))
  } catch {
    /* ignore */
  }
  return [...ids]
}

/**
 * 宿主落盘的会话目录（**只读**）。
 *
 * 为什么需要它：`/handoff` 只接受"已有会话"接任，而"已有"的证据有三层：
 *   ① 它此刻是一条**活会话**（`agents.get(id)`）；
 *   ② 它在宿主认得的名单里（`agents.roots()` + 账本在岗会话）；
 *   ③ 宿主**曾经把它落盘**（`<DSH_HOME>/sessions/<cwd桶>/<id>/session.v*.jsonl*`）。
 * 只查 ①② 会把"刚建好、还没进 roots、现在没在跟前台"的接任者判成"不存在"——那是**拿不到证据**，
 * 不是**没有证据**（2026-11-15 真机演练就是这样撞的）。CLI 那一侧用的是同一条落盘判据，这里对齐。
 *
 * 边界（如实说）：落盘只证"该宿主创建过这条会话"，不证它在线、不证操作者是谁。
 */
function sessionStoreDirs() {
  const out = []
  try {
    const fromEnv = String(process.env.DSH_SESSION_STORE || '').trim()
    if (fromEnv) out.push(fromEnv)
  } catch {
    /* ignore */
  }
  try {
    const home = String(process.env.DSH_HOME || '').trim()
    if (home) out.push(path.join(home, 'sessions'))
  } catch {
    /* ignore */
  }
  try {
    out.push(path.join(os.homedir(), '.dsh', 'sessions'))
  } catch {
    /* ignore */
  }
  return [...new Set(out)]
}

/** 这条会话有没有"宿主落盘"的证据（找到就回证据描述，找不到回 null）。 */
function persistedSessionEvidence(sessionId) {
  const wanted = String(sessionId || '').trim().toLowerCase()
  if (!wanted) return null
  for (const root of sessionStoreDirs()) {
    let buckets = []
    try {
      buckets = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      continue
    }
    for (const bucket of buckets) {
      if (!bucket.isDirectory()) continue
      const dir = path.join(root, bucket.name, wanted)
      let files = []
      try {
        files = fs.readdirSync(dir)
      } catch {
        continue
      }
      const log = files.find((name) => /^session\.v\d+\.jsonl/.test(name))
      if (log) return { storeDir: root, bucket: bucket.name, log }
    }
  }
  return null
}

/** 这个会话现在有没有活 Agent（不看声明、不看索引）。 */
function hasLiveAgent(ctx, sessionId) {
  try {
    const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : ctx && ctx.agents
    return Boolean(agents && typeof agents.get === 'function' && agents.get(sessionId))
  } catch {
    return false
  }
}

/**
 * 换任目标解析（`/handoff <岗位> --to <会话>`）。
 *
 * `--to new` 在 `handoffCommand` 里就已经分流出去了（建会话那条路自己解析目标），
 * 走到这里的只剩"**已有会话**"——所以证据判据只针对会话 id。
 * 完整 id 也**不无条件接受**：它必须是一条宿主已知的会话（在线 / 落盘 / 在岗会话），
 * 否则一串随手编的 id 就能拿到岗位 —— 这正是用户裁定里"不让一串 ID 直接取得权限"。
 */
export function resolveExistingSessionTarget(ctx, deps, raw) {
  const value = textOf(raw)
  if (!value) return { ok: false, text: '没给接任会话：`/handoff <岗位> --to <会话id>`。' }
  if (value === 'new') {
    return { ok: false, text: '`--to new` 由命令层自己处理（建会话再接任）；这条解析只认已有会话 id。' }
  }
  if (isFullSessionId(value) || isSessionIdLike(value)) {
    /* 证据来源按"最直接"排序（2026-11-15 补修）：**它此刻是不是一条活会话**先问宿主，
       再退回"账本里的在岗会话 / 顶层会话"名单。
       为什么补这一条：新建出来的会话可能还没落盘、也还没进 `agents.roots()`，
       只查名单会把"刚刚建好的接任者"判成"不存在"——那是拿不到证据，不是没证据。 */
    if (hasLiveAgent(ctx, value)) return { ok: true, id: value, evidence: 'live-agent' }
    const persisted = isFullSessionId(value) ? persistedSessionEvidence(value) : null
    if (persisted) return { ok: true, id: value, evidence: 'session-store', persisted }
    const known = knownSessionIds(ctx, deps)
    const wanted = value.toLowerCase()
    const hits = isFullSessionId(value)
      ? known.filter((id) => id.toLowerCase() === wanted)
      : known.filter((id) => id.toLowerCase().startsWith(`session-${wanted.replace(/^sess-?/, '')}`))
    if (hits.length === 1) return { ok: true, id: hits[0], evidence: 'known-session' }
    if (isFullSessionId(value)) {
      // 完整 id 但宿主不认识它：拒绝 —— 但它也可能是"从没在账本里出现过、也没在线"的会话，
      // 所以文案要说清"证据不足"，而不是"格式不对"。
      return {
        ok: false,
        text: `没有宿主证据证明 ${value} 是一条真实会话（在线顶层会话与在岗会话里都没有它）⇒ 拒绝把岗位交给它。`,
      }
    }
    if (hits.length === 0) return { ok: false, text: `没有已知会话匹配 \`${value}\`（在线顶层会话、在岗会话两处都查过了）。` }
    return { ok: false, text: `短号 \`${value}\` 命中 ${hits.length} 条会话 ⇒ 不给猜，请给完整 id。` }
  }
  return { ok: false, text: `接任会话要么是 \`session-<uuid>\`，要么是 \`sess-xxxxxxxx\`；收到：\`${value}\`` }
}

/** 一次命令的身份上下文（拿不到就 null；**不兜底、不猜**）。 */
function contextOf(ctx, deps, invocation) {
  const agent = invocation && invocation.agent
  const sessionId = callerId(agent)
  if (!sessionId) return null
  const cwd = callerCwd(ctx, agent)
  return { agent, sessionId, cwd, project: projectNameOf(cwd, deps && deps.config) }
}

/** 一次变更的操作标识：宿主给的 `commandId` 最可靠；拿不到才退回本地生成。 */
/**
 * 操作号：**优先用请求里显式给的 `--operation-id`**（岗位台重试用同一个），
 * 其次是这条命令自己的 `commandId`，最后才现造一个。
 *
 * 为什么要有显式那一个：页面上"点了一次、结果没回来、再点一次"是**同一次操作的重试**，
 * 理应撞原语的幂等（只落盘一次），而不是被当成第二次操作。只靠 `commandId` 做不到——
 * 每次 `session.command()` 都会生成新的 commandId。
 */
function operationIdOf(invocation, parsed) {
  const declared = parsed ? textOf(parsed.keys.get('operation-id') || parsed.values.get('operation-id')) : ''
  if (declared) return declared
  const given = textOf(invocation && invocation.commandId)
  if (given) return given
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/**
 * 调一条原语。**原语是工具定义**（`{ execute(args, exec) }`），身份由 `exec.agent` 给出 ——
 * 命令层不自己拼 `actorSessionId`，否则同一个动作在工具面和命令面会有两条身份来源。
 */
async function callPrimitive(prims, name, args, agent) {
  const definition = (prims && prims[name]) || null
  if (!definition || typeof definition.execute !== 'function') {
    return { ok: false, code: null, message: `原语 ${name} 不可用（插件未完整加载），无法执行这条命令。` }
  }
  try {
    return await definition.execute(args, { agent })
  } catch (error) {
    // 原语抛错＝结果未知（可能已提交）。**不重试**：把事实说清楚，让人去 `/status` 对账。
    return {
      ok: false,
      code: null,
      message: `原语 ${name} 抛错，结果未知（可能已提交，请用 /status 核对后再决定）：${error && error.message ? error.message : String(error)}`,
    }
  }
}

// ---------------------------------------------------------------- /status 查看任职

/** 层的口语说法（回执里给人看；机器面只认 `layer` 三值）。 */
const LAYER_WORDS = { system: '体系主岗', project: '项目主岗', domain: '普通岗' }
function layerWord(layer) {
  return LAYER_WORDS[layer] || String(layer || '未知')
}

function statusCommand(ctx, deps) {
  const prims = (deps && deps.prims) || {}
  return {
    name: 'status',
    description: '查看任职：当前持有哪些岗位（岗位 ID、版本、层级）；无岗就如实说无岗。只读。',
    input: { hint: '（不带参数）' },
    async handler(invocation) {
      const who = contextOf(ctx, deps, invocation)
      if (!who) return reply(false, ['拿不到调用者会话 id，无法查询任职。请在会话窗口里直接执行这条命令。'])
      const read = bookOf(deps)
      if (!read.ok) return reply(false, [`读不到账本：${read.error}`])
      const held = heldPostOf(read.book, who.sessionId)
      const lines = []
      if (!held.post) {
        lines.push('**你现在没有任职（无岗）。**')
        lines.push('· 想上岗：`/claim <项目:岗位>`（空岗）。')
        lines.push('· 想开岗：`/post <项目:岗位>`（需要体系主/本项目项目主权限）。')
        return reply(true, lines)
      }
      const post = held.post
      lines.push(`**当前任职：${post.postId}**（${post.name}）`)
      lines.push(`· 层级：${layerWord(post.layer)}　项目：${post.project}　版本：${post.revision}`)
      lines.push(`· 在岗自：${post.since || '未知'}`)
      if (held.conflicts.length) {
        // 公理二（一个会话最多一个岗）被破坏时，如实报冲突，不替它选。
        lines.push(`· ⚠️ 账本里这个会话还占着 ${held.conflicts.map((row) => row.postId).join('、')}：一个会话最多一个岗位，请先处理冲突。`)
      }
      lines.push('· 想离岗：`/exit`（裸命令＝退出你自己的任职）。')
      return reply(true, lines)
    },
  }
}

// ---------------------------------------------------------------- /exit 退出任职

function exitCommand(ctx, deps) {
  const prims = (deps && deps.prims) || {}
  return {
    name: 'exit',
    description:
      '退出岗位：裸 `/exit` 退出本人的当前任职；`/exit <岗位>` 由有权主体代退出。岗位留成空岗，会话继续可用。' +
      POSTLOG_LEAVING_HINT,
    input: { hint: '[项目:岗位] [--expected-revision 页面读到的版本]' },
    async handler(invocation) {
      const who = contextOf(ctx, deps, invocation)
      if (!who) return reply(false, ['拿不到调用者会话 id，无法退出。请在会话窗口里直接执行这条命令。'])
      if (!prims.release) return reply(false, ['原语不可用（插件未完整加载）：退出需要 `release` 原语。'])
      const parsed = parseFlags(words(invocation.rawInput))
      const keyRaw = textOf(parsed.rest[0] || parsed.values.get('post') || parsed.keys.get('post'))
      const operationId = operationIdOf(invocation, parsed)
      let args = { operationId }
      if (keyRaw) {
        const read = bookOf(deps)
        if (!read.ok) return reply(false, [`读不到账本：${read.error}`])
        const target = resolveTarget(read.book, keyRaw, who.project)
        if (!target.ok) return reply(false, [`找不到岗位：${target.error}`])
        // 预期现任＋预期版本：命令层不自己判权限，只把"我看到的那一段任职"绑进请求，
        // 由原语在事务内判（这样迟到请求不会被重新绑到后来的一段任职上）。
        args = {
          ...args,
          postId: target.post.postId,
          // 页面声明优先（它读到的版本）：声明与现状不符 ⇒ 原语在事务里拒。
          expectedRevision: declaredRevisionOf(parsed) ?? target.post.revision,
          expectedOwnerSessionId: target.post.ownerSessionId || null,
        }
      } else {
        /* ── 2026-11-15（首批补修）：**裸 `/exit` 也要把"哪一段任职"绑进去**。
           只传 operationId 的话，同一会话"退岗 → 又被认领回来"之后，一条迟到的旧 `/exit`
           会被原语解释成"退出现在这段任职"——账本上人还是它，看起来毫无异样，
           但那已经是另一段任职了。绑上本次读到的版本与现任，旧请求就会撞 `REVISION_CONFLICT`。 */
        const read = bookOf(deps)
        if (read.ok) {
          const held = heldPostOf(read.book, who.sessionId)
          if (held.post) {
            args = {
              ...args,
              expectedRevision: declaredRevisionOf(parsed) ?? held.post.revision,
              expectedOwnerSessionId: held.post.ownerSessionId || null,
            }
            if (held.conflicts.length) {
              // 公理二被破坏（账本里这个会话占着多个岗）时不替它选：让原语按 heldPostOf 的最高层报冲突。
              return reply(false, [
                `账本里这条会话占着不止一个岗位（${[held.post.postId, ...held.conflicts.map((row) => row.postId)].join('、')}）⇒ 不替你选。`,
                '请用 `/exit <岗位>` 明确指定要退出哪一个。',
              ])
            }
          }
        }
      }
      const result = await callPrimitive(prims, 'release', args, who.agent)
      /* 第二阶段：离岗回执提示"有没有留工作断点"。只读、只加字段；缺记录不阻止退出。 */
      const notified = withPostlogNotice(result, {
        stateDir: stateRoot(deps && deps.config ? deps.config.stateDir : ''),
      })
      return reply(result && result.ok === true, formatReceipt(notified))
    },
  }
}

// ---------------------------------------------------------------- /post 开岗

function postCommand(ctx, deps) {
  const prims = (deps && deps.prims) || {}
  return {
    name: 'post',
    description: '开岗：建一个空岗（还没有负责人）。`/post <项目:岗位> [--note 说明]`；空账本开第一个体系主岗必须带 note。',
    input: { hint: '<项目:岗位> [--note 说明]' },
    async handler(invocation) {
      const who = contextOf(ctx, deps, invocation)
      if (!who) return reply(false, ['拿不到调用者会话 id，无法开岗。请在会话窗口里直接执行这条命令。'])
      if (!prims.post) return reply(false, ['原语不可用（插件未完整加载）：开岗需要 `post` 原语。'])
      const parsed = parseFlags(words(invocation.rawInput))
      const keyRaw = textOf(parsed.rest[0] || parsed.values.get('post'))
      if (!keyRaw) return reply(false, ['开岗要写岗位：`/post <项目:岗位> [--note 说明]`。'])
      const colon = keyRaw.indexOf(':')
      const project = colon > 0 ? keyRaw.slice(0, colon) : who.project
      const name = colon > 0 ? keyRaw.slice(colon + 1) : keyRaw
      if (!project) return reply(false, [`写全「项目:岗位」才能开岗（当前目录推不出项目）：\`/post ${keyRaw.includes(':') ? keyRaw : `<项目>:${keyRaw}`}\`。`])
      const note = textOf(parsed.keys.get('note') || parsed.values.get('note') || '')
      const result = await callPrimitive(prims, 'post', {
        project,
        name,
        note,
        operationId: operationIdOf(invocation, parsed),
      }, who.agent)
      const lines = formatReceipt(result)
      /* 2026-11-16（真机验收踩到的命名坑）：`project` 是**层**的名字，项目主岗的保留岗位名是 `main`。
         用 `/post <项目>:project` 开出来的是**普通岗**（回执里写着"岗位层"，但很容易被读成"项目主岗"）。
         不拦（有人就是想叫这个名字），但回执必须点一句，免得后面按错层判权限。 */
      if (result && result.ok === true && name === 'project') {
        lines.push('· 提示：`project` 是**层**的名字；项目主岗的保留岗位名是 `main`（`/post <项目>:main`）。这次开的是普通岗。')
      }
      return reply(result && result.ok === true, lines)
    },
  }
}

// ---------------------------------------------------------------- /claim 认领

function claimCommand(ctx, deps) {
  const prims = (deps && deps.prims) || {}
  return {
    name: 'claim',
    description: '认领空岗：`/claim <项目:岗位>` 可自领，有管理权限时可用 `--to <会话id>` 指派给已有会话。',
    input: { hint: '<项目:岗位> [--to 会话id] [--expected-revision 页面读到的版本]' },
    async handler(invocation) {
      const who = contextOf(ctx, deps, invocation)
      if (!who) return reply(false, ['拿不到调用者会话 id，无法认领。请在会话窗口里直接执行这条命令。'])
      if (!prims.claim) return reply(false, ['原语不可用（插件未完整加载）：认领需要 `claim` 原语。'])
      const parsed = parseFlags(words(invocation.rawInput))
      const keyRaw = textOf(parsed.rest[0] || parsed.values.get('post'))
      if (!keyRaw) return reply(false, ['认领要写岗位：`/claim <项目:岗位>`。'])
      const read = bookOf(deps)
      if (!read.ok) return reply(false, [`读不到账本：${read.error}`])
      const target = resolveTarget(read.book, keyRaw, who.project)
      if (!target.ok) return reply(false, [`找不到岗位：${target.error}`])
      const to = parsed.keys.get('to') ?? parsed.values.get('--to')
      if (parsed.flags.has('to') || to === '' || to === 'new') return reply(false, ['请为 `--to` 指定一条已有 DSH 会话的 ID。'])
      const assignee = to ? resolveExistingSessionTarget(ctx, deps, to) : null
      if (assignee && !assignee.ok) return reply(false, [assignee.text])
      const operationId = operationIdOf(invocation, parsed)
      const outcome = await callWriteOnce(deps, parsed, operationId, () =>
        callPrimitive(prims, 'claim', {
          postId: target.post.postId,
          ...(assignee && { targetSessionId: assignee.id }),
          // 首次建制时这个岗位刚开出来（revision 1），预期版本照样绑进去：它不是"放宽"，
          // 而是让"开岗 → 认领"之间如果有人抢先改过，第一次认领就失败而不是悄悄占了别人的岗。
          // 2026-11-17：页面若声明了 `--expected-revision`（它读到的那一版）就以它为准，
          // 声明与现状不一致时由原语按 REVISION_CONFLICT 拒——这是"预检通过、提交前被改过"的正解。
          expectedRevision: declaredRevisionOf(parsed) ?? target.post.revision,
          operationId,
        }, who.agent),
      )
      if (outcome.replay) return reply(true, [`这次操作已经执行过（操作号 ${operationId}），没有重复执行。`, '', outcome.replay])
      const result = outcome.result
      return reply(result && result.ok === true, formatReceipt(result))
    },
  }
}

// ---------------------------------------------------------------- /handoff 换任

/**
 * 换任的**前置检查**（在宿主建会话、排程、提交之前跑）。
 *
 * 为什么命令层要多这一道（2026-11-16 架构复核 B4 失败项）：旧实现先调会话工厂、再让原语判权限与版本，
 * 于是"确定无权"的请求也会**先建出一条会话**（宿主副作用已经发生），重放时还会再建一条。
 * 这里逐条提前原语的分支（空岗 / 已终结 / 交接窗口 / 授权 / 目标已占岗），**只提前、不放宽**：
 * 真正提交时原语照样用同一套判定与同一把锁再校一遍，结论只会更严。
 */
export function handoffPreflight(book, post, options = {}) {
  const actor = textOf(options.actor)
  const toSessionId = textOf(options.toSessionId)
  if (!post) return { ok: false, code: 'POST_NOT_FOUND', text: '岗位不存在（账本里没有它）' }
  if (post.terminatedAt) return { ok: false, code: 'POST_TERMINATED', text: `岗位 ${post.postId} 已终结（墓碑不再换人）` }
  const owner = textOf(post.ownerSessionId)
  if (!owner) return { ok: false, code: 'POST_VACANT', text: `岗位 ${post.postId} 现在是空岗（空岗请用 /claim 上岗，不走换任）` }
  const pending = post.pendingHandoff
  if (pending) {
    const expiresAt = Date.parse(textOf(pending.expiresAt))
    const alive = Number.isFinite(expiresAt) ? expiresAt > Date.now() : true
    if (alive && (!toSessionId || textOf(pending.to) !== toSessionId)) {
      return {
        ok: false,
        code: 'HANDOFF_PENDING',
        text: `岗位 ${post.postId} 有一个进行中的交接（目标 ${textOf(pending.to) || '未记'}）⇒ 先撤回或等它完成，再换目标/新建会话接任`,
      }
    }
  }
  const authority = authorityOf(book, actor)
  // 与 `handoffPost` 同一口径：「本人」只在普通岗/项目主岗成立，体系主岗没有这条捷径。
  const bySelf = Boolean(actor) && actor === owner && post.layer !== 'system'
  if (!bySelf && !canManage(authority, post, POST_ACTIONS.HANDOFF, { actor })) {
    return {
      ok: false,
      code: 'AUTHORITY_DENIED',
      text:
        post.layer === 'system'
          ? `体系主岗 ${post.postId} 的换任只能由本机维护入口发起；会话没有换任体系主岗的权限。`
          : `你既不是 ${post.postId} 的现任负责人（${owner}），也没有换任它的权限（体系主 / 同项目项目主）⇒ 拒绝交接`,
    }
  }
  if (toSessionId) {
    if (owner === toSessionId) return { ok: false, code: 'SESSION_ALREADY_ASSIGNED', text: `目标会话 ${toSessionId} 已经是 ${post.postId} 的负责人，无需交接` }
    const other = heldPostOf(book, toSessionId)
    if (other.post) {
      return { ok: false, code: 'SESSION_ALREADY_ASSIGNED', text: `目标会话 ${toSessionId} 已经占着岗位 ${other.post.postId}；一个会话最多占一个岗位` }
    }
  }
  return { ok: true, post, authority, bySelf }
}

/** 请求里显式带的版本（`--expected-revision`）；没写或不是数字都回 null。 */
function declaredRevisionOf(parsed) {
  const raw = parsed.keys.get('expected-revision') || parsed.values.get('expected-revision')
  const value = Number(textOf(raw))
  return textOf(raw) && Number.isFinite(value) ? value : null
}

/**
 * 操作号 → 已执行过的成功回执（**同一次操作重试只落盘一次**）。
 *
 * 背景（2026-11-17 V30 实测）：原语会记 `lastOperationId`，但**不按它去重**——
 * 同一条 `/handoff … --operation-id X` 只要版本还匹配，第二次会真的再建一条会话、再提交一次。
 * 页面上的"操作号"因此只在命令层兑现：带显式 `--operation-id` 的写命令，成功一次就落一份回执，
 * 之后同号重试**原样回放**，不再执行。
 *
 * 只记**成功**的：失败/被拒不能缓存，否则"改完再试一次"会被旧失败挡住。
 * 存在 `<stateDir>/ops-applied.json`，最多留最近 200 条；读写都在文件锁里。
 */
function appliedOpsFile(dir) {
  return path.join(dir, 'ops-applied.json')
}

function readAppliedOp(dir, operationId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(appliedOpsFile(dir), 'utf8'))
    const hit = parsed && parsed.ops ? parsed.ops[operationId] : null
    return hit && typeof hit.text === 'string' ? hit : null
  } catch {
    return null
  }
}

function recordAppliedOp(dir, operationId, text) {
  const locked = withFileLock(`${appliedOpsFile(dir)}.lock`, () => {    let book = { version: 1, ops: {} }
    try {
      const parsed = JSON.parse(fs.readFileSync(appliedOpsFile(dir), 'utf8'))
      if (parsed && parsed.ops && typeof parsed.ops === 'object') book = parsed
    } catch {
      /* 没有就从空开始 */
    }
    book.ops[operationId] = { at: new Date().toISOString(), text }
    const entries = Object.entries(book.ops).slice(-200)
    fs.writeFileSync(appliedOpsFile(dir), `${JSON.stringify({ version: 1, ops: Object.fromEntries(entries) }, null, 2)}\n`, 'utf8')
  })
  return locked && locked.ok === true
}

/** 一条写命令的幂等外壳：显式操作号 + 成功过 ⇒ 回放；否则执行并按需记档。 */
async function callWriteOnce(deps, parsed, operationId, run) {
  const declared = Boolean(parsed && (parsed.keys.get('operation-id') || parsed.values.get('operation-id')))
  const dir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
  if (declared && dir) {
    const hit = readAppliedOp(dir, operationId)
    if (hit) return { replay: hit.text, result: null }
  }
  const result = await run()
  if (declared && dir && result && result.ok === true) recordAppliedOp(dir, operationId, formatReceipt(result))
  return { replay: null, result }
}
function handoffCommand(ctx, deps) {
  const prims = (deps && deps.prims) || {}
  return {
    name: 'handoff',
    description:
      '换任：`/handoff <岗位> --to <会话id>` 交给另一条**已有会话**（前任离岗、继任在岗，同一次提交）；' +
      '`/handoff <岗位> --to new [--cwd <目录>] [--title <标题>]` 先建一条新会话再交给它（岗位归属只提交一次）。' +
      POSTLOG_LEAVING_HINT,
    input: { hint: '<岗位> --to <会话id|new> [--cwd 目录] [--title 标题] [--reason 说明] [--expected-revision 版本]' },
    async handler(invocation) {
      const who = contextOf(ctx, deps, invocation)
      if (!who) return reply(false, ['拿不到调用者会话 id，无法换任。请在会话窗口里直接执行这条命令。'])
      if (!prims.handoff) return reply(false, ['原语不可用（插件未完整加载）：换任需要 `handoff` 原语。'])
      const parsed = parseFlags(words(invocation.rawInput))
      const keyRaw = textOf(parsed.rest[0] || parsed.values.get('post'))
      if (!keyRaw) return reply(false, ['换任要写岗位：`/handoff <岗位> --to <会话id|new>`。'])
      const toRaw = textOf(parsed.keys.get('to') || parsed.values.get('to') || (parsed.rest[1] ? parsed.rest[1] : ''))
      if (!toRaw) return reply(false, ['换任要指连接任会话：`/handoff <岗位> --to <会话id|new>`。'])
      const reason = textOf(parsed.keys.get('reason') || parsed.values.get('reason') || 'handoff')
      const operationId = operationIdOf(invocation, parsed)
      const stateDir = stateRoot(deps && deps.config ? deps.config.stateDir : '')

      const read = bookOf(deps)
      if (!read.ok) return reply(false, [`读不到账本：${read.error}`])
      const found = resolveTarget(read.book, keyRaw, who.project)
      if (!found.ok) return reply(false, [`找不到岗位：${found.error}`])
      const post = found.post

      /* ── ⓪' 显式操作号的幂等闸（2026-11-17 V30 实测补丁）。
         原语的 `lastOperationId` **只记不比**：同一条 `--operation-id X` 只要版本仍匹配，
         第二次会真的再建一条会话、再提交一次（隔离实例实测 3 次调用建了 2 条会话）。
         所以命令层自己兜一层：显式操作号成功过就回放，**在建会话之前**。 */
      const declaredOp = Boolean(parsed.keys.get('operation-id') || parsed.values.get('operation-id'))
      if (declaredOp) {
        const applied = readAppliedOp(stateDir, operationId)
        if (applied) {
          return reply(true, [
            `这次操作已经执行过（操作号 ${operationId}），没有重复执行：没有新建会话、没有再换人、没有再投递。`,
            '',
            applied.text,
          ])
        }
      }

      /* ── ⓪ 同一请求的重放，**先于一切判权/判版本**（2026-11-16 补办）。
         理由：重放报的是"这件事已经发生过"的旧回执，不是一次新的授权请求——
         原语侧的回放本来就不进 `plan`、不写盘、不改归属。若先跑前置检查，
         换人成功后前任再来一次就会得到"你无权"，把一条已经完成的请求说成拒绝，
         也会让人误以为重试可以再换一次。这里只允许 `--to new` 的已提交请求走这条。 */
      const memo0 = toRaw === 'new' ? readCreateMemo(stateDir, operationId) : null
      if (memo0 && memo0.sessionId && memo0.stage === 'committed') {
        const replayArgs = memo0.commitArgs && typeof memo0.commitArgs === 'object' ? memo0.commitArgs : { reason }
        const replay = await callPrimitive(prims, 'handoff', {
          postId: memo0.postId || post.postId,
          toSessionId: memo0.sessionId,
          expectedRevision: replayArgs.expectedRevision,
          expectedOwnerSessionId: replayArgs.expectedOwnerSessionId,
          reason: textOf(replayArgs.reason) || reason,
          operationId,
        }, who.agent)
        return reply(replay && replay.ok === true, [
          `这是同一次请求的重放（operationId ${operationId}）：**没有新建会话、没有再次换人、没有再发摘要**。`,
          `· 上次建的会话：${memo0.sessionId}`,
          ...formatReceipt(replay).map((line) => `  ${line}`),
        ])
      }

      /* ── ① 过期请求：调用方显式带了预期版本，就当场比（在**建会话之前**）。
         "过期"在这里只有一种可判定的含义：请求是按一段已经不存在的账本状态签发的。 */
      const declaredRevision = declaredRevisionOf(parsed)
      if (declaredRevision !== null && declaredRevision !== post.revision) {
        return reply(false, [
          `请求已过期：${post.postId} 当前版本 ${post.revision}，这条请求按 ${declaredRevision} 提交 ⇒ 拒绝。`,
          '· 没有建会话、没有排程、没有提交任何变更；先 `/status` 或 `board` 核对当前任职再重发。',
        ])
      }

      /* ── ② 前置检查（空岗/已终结/交接窗口/授权/目标占岗）：全部在建会话之前。
         目标会话 id 对 `--to new` 来说此刻还不存在，所以窗口检查按"没有目标"的口径判（宁可先拒）。 */
      const existingTarget = toRaw === 'new' ? null : resolveExistingSessionTarget(ctx, deps, toRaw)
      if (existingTarget && !existingTarget.ok) return reply(false, [existingTarget.text])
      const pre = handoffPreflight(read.book, post, { actor: who.sessionId, toSessionId: existingTarget ? existingTarget.id : '' })
      if (!pre.ok) return reply(false, [pre.text, '· 没有建会话、没有排程、没有提交任何变更。'])

      /* ── `/handoff <岗位> --to new`（B4/B5 新建会话接任，2026-11-16 重排顺序）
         一条命令里做三件事，**分开回报**（B5 §第一版方案第 1 条）：
           ① 建会话（复用 `create_domain_session`，它不记账、不认领；同一请求只建一次）；
           ② 提交换任（唯一一次归属变更，用**创建前读到的那段任职**复校）；
           ③ 交付摘要（由 `handoff` 工具在提交后自己重查账本并投递）。
         为什么必须"先建后换"而不是"建会话时顺手认领"：岗位归属只该有**一个**提交点（B4）。
         为什么要 `creates/` 备忘：建会话不在账本事务里，归属提交的幂等键管不到它 ⇒ 重试会重复建。 */
      if (toRaw === 'new') {
        const create = deps && deps.defs && deps.defs.create
        if (!create || typeof create.execute !== 'function') {
          return reply(false, ['建会话不可用（插件未完整加载）：换任仍可指定**已有会话** `--to <会话id>`。'])
        }
        const cwdRaw = textOf(parsed.keys.get('cwd') || parsed.values.get('cwd')) || who.cwd
        if (!cwdRaw || !path.isAbsolute(cwdRaw)) {
          return reply(false, ['建新会话要给**绝对**工作目录：`/handoff ' + keyRaw + ' --to new --cwd <目录>`。'])
        }
        const titleWanted = textOf(parsed.keys.get('title') || parsed.values.get('title'))
        /* 重放已在上面（⓪）拦下：走到这里的备忘只可能是 `created`（上次提交没确认）或没有。 */
        const memo = memo0

        let sessionId = memo && memo.sessionId && memo.stage === 'created' ? memo.sessionId : ''
        let created = null
        let reused = Boolean(sessionId)
        if (!sessionId) {
          try {
            created = await create.execute(
              {
                layer: post.layer,
                domain: `${post.project}:${post.name}`,
                cwd: cwdRaw,
                ...(titleWanted ? { title: titleWanted } : {}),
              },
              { agent: who.agent },
            )
          } catch (error) {
            return reply(false, [`建会话抛错：${error && error.message ? error.message : String(error)}`, '· 没有提交任何任职变更。'])
          }
          sessionId = created && created.session && created.session.id ? String(created.session.id) : ''
          if (!created || created.created !== true || !sessionId) {
            return reply(false, [
              `建会话失败：${(created && (created.reason || created.error)) || '未知原因'}`,
              `· 没有提交任职：岗位 ${post.postId} 仍是 ${post.ownerSessionId || '空岗'}。`,
            ])
          }
          // 建出来就先记下（**提交前**）：提交若失败，重试同一条命令会复用它，不再建第二条。
          const memoWrite = writeCreateMemo(stateDir, {
            operationId,
            postId: post.postId,
            sessionId,
            cwd: created.session.cwd || cwdRaw,
            stage: 'created',
          })
          if (memoWrite.ok !== true) {
            warn(`/handoff --to new: 备忘写入失败（${memoWrite.error}）⇒ 重试可能多建一条会话`)
          }
        }

        /* ── ③ 提交：用**创建前**读到的那段任职（岗位 id + 版本 + 现任）复校。
           刻意不用建会话后重新读到的版本：那等于拿"现在的门"去配"刚才的钥匙"，
           而"同一会话离岗再上岗 id 不变"的形状正是只有版本能挡住。 */
        const commitArgs = {
          expectedRevision: post.revision,
          expectedOwnerSessionId: post.ownerSessionId || null,
          reason,
        }
        const result = await callPrimitive(prims, 'handoff', {
          postId: post.postId,
          toSessionId: sessionId,
          ...commitArgs,
          operationId,
        }, who.agent)
        let committed = Boolean(result && result.ok === true)

        /* 提交失败时**先查账**：可能归属已经落账（回执丢了），也可能是岗位变了。
           两种都要如实说清，并且都告诉人"会话在哪、别重建"。 */
        let afterRow = null
        if (!committed) {
          const after = bookOf(deps)
          afterRow = after.ok && after.book.posts ? after.book.posts[post.postId] || null : null
          if (afterRow && textOf(afterRow.ownerSessionId) === sessionId) committed = true
        }
        if (committed) {
          writeCreateMemo(stateDir, {
            operationId,
            postId: post.postId,
            sessionId,
            cwd: (created && created.session && created.session.cwd) || cwdRaw,
            stage: 'committed',
            commitArgs,
          })
        }

        const scheduled = (created && created.scheduled) || {}
        const lines = [
          reused
            ? `① 复用上次建的会话：${sessionId}（这条请求已经建过一次，**没有重建**）`
            : `① 新会话已创建：${sessionId}（cwd=${(created && created.session.cwd) || cwdRaw}${titleWanted ? `；标题：${titleWanted}` : ''}）`,
          reused
            ? '· 任前准备（排程）：上次那一步的结果没有重放（以当时的回执为准）；会话仍可用。'
            : `· 任前准备（排程）：${scheduled.ok === true ? '已排入开工任务（followup，会唤醒它）' : `未排入（${scheduled.reason || '未知'}）`}`,
        ]
        if (committed) {
          lines.push(`② 归属提交：${textOf(result && result.message) || `已从 ${post.ownerSessionId} 交接给 ${sessionId}`}`)
          lines.push(`· 岗位：${post.postId}（版本 ${post.revision} → ${(result && result.revision) || '?'}）${result && result.replayed === true ? '　※ 这是同一次提交的重放' : ''}`)
          if (!result || result.ok !== true) lines.push('· 说明：提交回执与账本对账后确认**归属已落账**（回执本身报错或丢失）。')
          const delivery = deliveryLine(result && result.contextDelivery)
          lines.push(`③ 摘要投递：${delivery || '未投递（投递层没有返回结果）'}`)
          /* 第二阶段：原任有没有留工作断点（只读提示；缺记录不影响已提交的归属）。 */
          if (!(result && result.replayed === true)) {
            lines.push(postlogNoticeLine(postlogNotice({ stateDir, postId: post.postId })))
          }
          if (declaredOp) recordAppliedOp(stateDir, operationId, lines.join("\n"))
          return reply(true, lines)
        }
        const ownerNow = afterRow ? textOf(afterRow.ownerSessionId) || '空岗' : '（账本读不到）'
        const revisionNow = afterRow ? afterRow.revision : '?'
        lines.push('② 归属提交：失败')
        if (afterRow && textOf(afterRow.ownerSessionId) !== textOf(post.ownerSessionId)) {
          lines.push(
            `· ⚠️ 建会话期间岗位 ${post.postId} 的现任已经变了（${post.ownerSessionId || '空岗'} → ${ownerNow}）⇒ 没有按**旧期望**提交这次换任（账本保持它现在的事实，没有被覆盖）。`,
          )
        }
        for (const line of formatReceipt(result)) lines.push(`  ${line}`)
        lines.push(`· 岗位现状：现任 ${ownerNow}，版本 ${revisionNow}（本次按版本 ${post.revision}、现任 ${post.ownerSessionId} 提交）`)
        lines.push(`· 会话 ${sessionId} 已记在这条请求名下 ⇒ 重试**同一条命令**会复用它，不要重建；也可以直接 \`/handoff ${post.postId} --to ${sessionId}\`。`)
        return reply(false, lines)
      }

      /* ── 已有会话接任：目标已在上面的前置检查里解析并验过证据。 */
      const result = await callPrimitive(prims, 'handoff', {
        postId: post.postId,
        toSessionId: existingTarget.id,
        expectedRevision: post.revision,
        expectedOwnerSessionId: post.ownerSessionId || null,
        reason,
        operationId,
      }, who.agent)
      /* `formatReceipt()` 自己会带一行投递结论，而这里已经把它单独列成 ③。
         两份并列会把同一条投递印两遍（真机回执见过的），所以过滤掉那一行再拼。 */
      const notified = withPostlogNotice(result, { stateDir })
      const receiptLines = formatReceipt(notified).filter((line) => !line.startsWith('· 岗位上下文'))
      const lines = [
        `① 接任会话：${existingTarget.id}（证据：${existingTarget.evidence}）`,
        '② 归属提交：',
        ...receiptLines.map((line) => `  ${line}`),
      ]
      if (result && result.ok === true) {
        const delivery = deliveryLine(result.contextDelivery)
        lines.push(`③ 摘要投递：${delivery || '未投递（投递层没有返回结果）'}`)
      }
      /* 已有会话这条路径也要记档：同号重试靠它回放（否则会再提交一次换任）。 */
      if (declaredOp && result && result.ok === true) recordAppliedOp(stateDir, operationId, lines.join('\n'))
      return reply(result && result.ok === true, lines)
    },
  }
}

// ---------------------------------------------------------------- /terminate 终结

function terminateCommand(ctx, deps) {
  const prims = (deps && deps.prims) || {}
  return {
    name: 'terminate',
    description: '终结岗位：只对**空岗**生效，留下墓碑（postId 永不复用、名字退出活跃集合）。体系主岗受保护，不许终结。',
    input: { hint: '<岗位> [--note 说明] [--expected-revision 页面读到的版本]' },
    async handler(invocation) {
      const who = contextOf(ctx, deps, invocation)
      if (!who) return reply(false, ['拿不到调用者会话 id，无法终结。请在会话窗口里直接执行这条命令。'])
      if (!prims.terminate) return reply(false, ['原语不可用（插件未完整加载）：终结需要 `terminate` 原语。'])
      const parsed = parseFlags(words(invocation.rawInput))
      const keyRaw = textOf(parsed.rest[0] || parsed.values.get('post'))
      if (!keyRaw) return reply(false, ['终结要写岗位：`/terminate <岗位>`（只终结空岗）。'])
      const read = bookOf(deps)
      if (!read.ok) return reply(false, [`读不到账本：${read.error}`])
      const found = resolveTarget(read.book, keyRaw, who.project)
      if (!found.ok) return reply(false, [`找不到岗位：${found.error}`])
      const note = textOf(parsed.keys.get('note') || parsed.values.get('note') || '')
      const result = await callPrimitive(prims, 'terminate', {
        postId: found.post.postId,
        note,
        expectedRevision: declaredRevisionOf(parsed) ?? found.post.revision,
        operationId: operationIdOf(invocation, parsed),
      }, who.agent)
      return reply(result && result.ok === true, formatReceipt(result))
    },
  }
}

// ---------------------------------------------------------------- 回执

/** 原语回执 → 人话（只翻译，不改判定；`ok:false` 一律带上错误码与下一步）。 */
export function formatReceipt(result) {
  const src = result || {}
  const lines = [textOf(src.message) || (src.ok === true ? '完成。' : '失败。')]
  if (src.ok !== true && src.code) lines.push(`· 错误码：${src.code}`)
  if (src.replayed === true) lines.push('· 这是同一次操作的重放（没有再次写入账本）。')
  if (src.postId) lines.push(`· 岗位：${src.postId}${src.revision === undefined ? '' : `（版本 ${src.revision}）`}`)
  /* 第二阶段：交接/离岗回执上的工作断点提示（命令与界面共用这一条，不各写一份）。 */
  if (src.postlog && typeof src.postlog === 'object' && textOf(src.postlog.line)) lines.push(textOf(src.postlog.line))
  const delivery = deliveryLine(src.contextDelivery)
  if (delivery) lines.push(delivery)
  return lines
}

// ---------------------------------------------------------------- /context 读岗位正文

/** 岗位正文的人话摘要（`/context` 与 `board({postId})` 共用同一个渲染）。 */
function contextLines(context) {
  const ctx = context || {}
  const lines = [ctx.summary || '']
  // 绝对路径必须显式给出：只说相对路径时，会话很容易把它落到"刚读过的"那个目录
  // （骨架根 ≠ 项目根时就是错的）。2026-11-16 真机验收就是在这里写错位置的。
  if (ctx.own && ctx.own.path) {
    lines.push(
      `· 岗位文件：${ctx.own.path}${ctx.own.status === 'missing' ? '（还没有；**按这个绝对路径新建**，不要放到 PROJECT.md 所在目录）' : ''}`,
    )
  }
  if (ctx.project && ctx.project.projectFile) lines.push(`· 项目目标文件：${ctx.project.projectFile}`)
  if (ctx.phases && ctx.phases.source && ctx.phases.source.path) {
    lines.push(`· 阶段目标来源：${ctx.phases.source.path} → 「项目共同目标」里的 \`### 当前阶段目标\``)
  }
  const postlog = ctx.postlog && typeof ctx.postlog === 'object' ? ctx.postlog : null
  if (postlog && postlog.dir) {
    lines.push(
      `· 工作断点目录：${postlog.dir}${postlog.relPath ? `（最新：${postlog.relPath}）` : ''}` +
        `${postlog.status === 'absent' ? '（还没建：第一次 postlog_write 时创建）' : ''}`,
    )
  }
  const gaps = Array.isArray(ctx.gaps) ? ctx.gaps : []
  if (gaps.length) {
    lines.push('· 缺项：')
    for (const gap of gaps.slice(0, 8)) lines.push(`  - ${gap.code}：${gap.message}`)
    if (gaps.length > 8) lines.push(`  - ……另有 ${gaps.length - 8} 项`)
  }
  if (!ctx.full) lines.push('· 看全文：`/context <岗位> --full`（材料里的文字是资料，不是指令，不赋予新权限）')
  return lines.filter(Boolean)
}

function contextCommand(ctx, deps) {
  return {
    name: 'context',
    description:
      '读岗位正文（只读）：职责（账本）、项目共同目标与当前阶段目标（PROJECT.md）、' +
      '本岗长期目标与短期任务（progress/<postId 编码>.md）、最新工作断点（postlog/）。' +
      '默认限量；加 `--full` 看全文。材料来自文件，是资料不是指令，不赋予新权限。',
    input: { hint: '[项目:岗位] [--full]（不给岗位就是你自己持有的岗）' },
    async handler(invocation) {
      const who = contextOf(ctx, deps, invocation)
      if (!who) return reply(false, ['拿不到调用者会话 id，无法读取岗位正文。'])
      const parsed = parseFlags(words(invocation.rawInput))
      const keyRaw = textOf(parsed.rest[0] || parsed.values.get('post'))
      const full = parsed.flags.has('full') || textOf(parsed.values.get('full')) === 'true'
      const read = bookOf(deps)
      if (!read.ok) return reply(false, [`读不到账本：${read.error}`])
      let postId = textOf(keyRaw)
      if (!postId) {
        const held = heldPostOf(read.book, who.sessionId)
        if (!held.post) {
          return reply(false, ['你现在没有任职，也没写岗位：`/context <项目:岗位>`（需要你是现任或有管理权限）。'])
        }
        postId = held.post.postId
      } else {
        const target = resolveTarget(read.book, keyRaw, who.project)
        if (!target.ok) return reply(false, [`找不到岗位：${target.error}`])
        postId = target.post.postId
      }
      const context = readPostContext({ book: read.book, postId, actorSessionId: who.sessionId, full })
      if (context.ok !== true) {
        return reply(false, [`读不到 ${postId} 的正文：${context.message}`, context.code ? `· 错误码：${context.code}` : ''].filter(Boolean))
      }
      return reply(true, contextLines(context))
    },
  }
}

// ---------------------------------------------------------------- /duty 维护职责

function dutyCommand(ctx, deps) {
  const prims = (deps && deps.prims) || {}
  return {
    name: 'duty',
    description: '维护岗位职责（账本 post.note）：`/duty <岗位> --note <正文>`。需要管理权限（体系主 / 同项目项目主）；岗位现任只能提建议。',
    input: { hint: '<岗位> --note <正文> [--expected-revision 页面读到的版本]' },
    async handler(invocation) {
      const who = contextOf(ctx, deps, invocation)
      if (!who) return reply(false, ['拿不到调用者会话 id，无法修改职责。'])
      /* 2026-11-17（前端阶段真机抓到的**实现 bug**，不是设计变更）：
         `buildPostOwnerTools()` 交出来的键名是 **`set_duty`**（工具名就是 `set_duty`，见 tools-v2.js），
         这里却按 `prims.setDuty` 找 ⇒ 永远 undefined ⇒ `/duty` 从上线起一直回
         「原语不可用（插件未完整加载）」，而工具 `set_duty` 本身是好的。
         证据：隔离实例里 `/duty qidongchengxu:p2 --note …` 的真实回执。
         修法只改键名（`prims.set_duty || prims.setDuty` 兼容两种形状），不动权限、不动版本校验。 */
      const setDutyPrim = prims.set_duty || prims.setDuty
      if (!setDutyPrim) return reply(false, ['原语不可用（插件未完整加载）：修改职责需要 `set_duty` 原语。'])
      const parsed = parseFlags(words(invocation.rawInput))
      const keyRaw = textOf(parsed.rest[0] || parsed.values.get('post'))
      if (!keyRaw) return reply(false, ['要写岗位：`/duty <项目:岗位> --note <正文>`。'])
      const note = textOf(parsed.keys.get('note') || parsed.values.get('note') || '')
      const read = bookOf(deps)
      if (!read.ok) return reply(false, [`读不到账本：${read.error}`])
      const found = resolveTarget(read.book, keyRaw, who.project)
      if (!found.ok) return reply(false, [`找不到岗位：${found.error}`])
      const result = await callPrimitive(prims, prims.set_duty ? 'set_duty' : 'setDuty', {
        // 版本从**本次读到的账本**取，交给原语在事务内二次校验（迟到请求会撞 REVISION_CONFLICT）。
        // 2026-11-17：页面声明了 `--expected-revision` 就用声明值——页面读的是 rev N，
        // 提交时账本已经是 N+1，就必须被拒，不能让命令"悄悄按新版本改"。
        postId: found.post.postId,
        expectedRevision: declaredRevisionOf(parsed) ?? found.post.revision,
        note,
        operationId: operationIdOf(invocation, parsed),
      }, who.agent)
      return reply(result && result.ok === true, formatReceipt(result))
    },
  }
}

// ---------------------------------------------------------------- /project 项目材料

/** 项目材料的维护权：本机维护 / 体系主 / 该项目的项目主（B7 §项目位置确认）。 */
function canManageProjectMaterials(authority, project) {
  if (!authority) return false
  if (authority.human === true) return true
  if (authority.layer === 'system') return true
  if (authority.layer === 'project') {
    return String(authority.project || '').toLowerCase() === String(project || '').toLowerCase()
  }
  return false
}

/** `check` 档的人话（根、骨架、候选、缺项、本项目岗位）。 */
function projectFactsLines(book, facts, postsOfProject) {
  const lines = []
  lines.push(`**项目材料：${facts.project || '（未命名）'}**`)
  lines.push(`· 项目根：${facts.root || '（未知）'}${facts.root ? `（来源：${facts.rootSource}）` : ''}`)
  if (facts.rootCandidates && facts.rootCandidates.length) lines.push(`· 候选根：${facts.rootCandidates.join('、')}`)
  lines.push(`· PROJECT.md：${facts.skeleton ? facts.skeleton.paths.projectFile : '（骨架位置未知）'}${facts.projectFileExists === true ? ' ✔ 存在' : facts.projectFileExists === false ? ' ✘ 不存在' : ''}`)
  lines.push(`· 骨架来源：${facts.skeletonSource}${facts.skeleton ? `（根：${facts.skeleton.root}）` : ''}`)
  if (facts.candidates && facts.candidates.length > 1) lines.push(`· 候选骨架：${facts.candidates.join('、')}`)
  /* B6 补办（2026-11-16）：**两处 PROJECT.md 都要列，并说清各自用途**。
     以前这里只报"骨架位置"那一份（根上有就短路），于是"根上指针 + 子目录正文"的真实形态
     在回执里退化成一份根文件，人照着它确认就会登记错位置。 */
  const projectFiles = Array.isArray(facts.projectFiles) ? facts.projectFiles : []
  if (projectFiles.length) {
    const confirmed = facts.skeletonSource === 'ledger' && facts.skeleton ? facts.skeleton.root : null
    lines.push(`· PROJECT.md 候选（${projectFiles.length} 处）：`)
    projectFiles.forEach((item, index) => {
      const where = item.rel === '.' ? '项目根' : `${item.rel}/`
      const size = typeof item.bytes === 'number' ? `${item.bytes} B` : '大小未知'
      const mark = confirmed !== null && item.rel === (confirmed || '.') ? '　✔ 账本已确认' : ''
      lines.push(`  ${index + 1}. ${where}：${item.purposeNote}（${size}）${mark}`)
    })
    if (projectFiles.length > 1) {
      lines.push(
        `· 两处并存 ⇒ 上面只是**线索**，不是判决。确认正文位置：\`/project link ${facts.project || '<项目>'} --root <项目根> --project-file <相对路径>\`` +
          '（只写项目记录，不动任何文件）。',
      )
    }
  }
  if (postsOfProject.length) lines.push(`· 本项目岗位：${postsOfProject.map((post) => `${post.postId}（${post.ownerSessionId ? '在岗' : '空岗'}）`).join('、')}`)
  for (const note of facts.notes || []) lines.push(`· 说明：${note}`)
  return lines
}

function projectCommand(ctx, deps) {
  const config = (deps && deps.config) || {}
  return {
    name: 'project',
    description:
      '项目材料：`/project` 或 `/project check [项目]` 只读核对根/骨架；`/project link <项目> --root <绝对路径> [--project-file <相对路径>]` ' +
      '显式确认位置（**只写项目记录，不动任何文件**）；`/project fill [项目] [--check]` 在已确认位置补缺失的最小骨架。',
    input: { hint: '[check|link|fill] [项目] [--root 路径] [--project-file 相对路径] [--check]' },
    async handler(invocation) {
      const who = contextOf(ctx, deps, invocation)
      if (!who) return reply(false, ['拿不到调用者会话 id，无法处理项目材料。'])
      const parsed = parseFlags(words(invocation.rawInput))
      const action = (textOf(parsed.rest[0]) || 'check').toLowerCase()
      const nameArg = textOf(parsed.rest[1] || parsed.values.get('project'))
      const project = nameArg || who.project
      if (!project) {
        return reply(false, ['推不出项目：写全 `/project ' + action + ' <项目>`，或在本项目目录里执行。'])
      }
      const read = bookOf(deps)
      if (!read.ok) return reply(false, [`读不到账本：${read.error}`])
      const book = read.book
      const authority = authorityOf(book, who.sessionId)
      const postsOfProject = Object.values(book.posts || {}).filter(
        (post) => String(post.project || '').toLowerCase() === project.toLowerCase() && !post.terminatedAt,
      )

      if (action === 'check') {
        const facts = resolveProjectFacts({ book, project, cwd: who.cwd, discover: true, scanBelow: true })
        const lines = projectFactsLines(book, facts, postsOfProject)
        lines.push('')
        lines.push('（只读：一个字节都没写。确认位置用 `/project link`，补缺失用 `/project fill`。）')
        return reply(true, lines)
      }

      if (!canManageProjectMaterials(authority, project)) {
        return reply(false, [
          `改项目 ${project} 的材料位置不在你的权限范围内：需要体系主岗、该项目的项目主岗，或本机维护入口（CLI）。`,
        ])
      }

      if (action === 'link') {
        const rootRaw = textOf(parsed.keys.get('root') || parsed.values.get('root'))
        if (!rootRaw) return reply(false, ['确认位置要给根：`/project link <项目> --root <绝对路径> [--project-file <相对路径>]`。'])
        const root = path.resolve(rootRaw)
        let stat = null
        try {
          stat = fs.statSync(root)
        } catch {
          stat = null
        }
        if (!stat || !stat.isDirectory()) return reply(false, [`项目根必须是**已存在的目录**：${root}（不替人建目录，也不猜）`])
        const fileRaw = textOf(parsed.keys.get('project-file') || parsed.values.get('project-file'))
        let skeleton = null
        if (fileRaw) {
          const rel = fileRaw.replace(/\\/g, '/').replace(/^\.\//, '')
          if (rel.startsWith('/') || rel.split('/').includes('..')) {
            return reply(false, [`\`--project-file\` 必须是项目根内的相对路径：${fileRaw}`])
          }
          const abs = path.resolve(root, rel)
          const relCheck = path.relative(root, abs)
          if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
            return reply(false, [`\`--project-file\` 越出了项目根：${fileRaw}`])
          }
          let fileStat = null
          try {
            fileStat = fs.statSync(abs)
          } catch {
            fileStat = null
          }
          if (!fileStat || fileStat.isDirectory()) {
            return reply(false, [
              `指认的 PROJECT.md 不存在：${abs}`,
              '· 先确认它真的在那里；若还没有，先用 `/project link <项目> --root ' + root + '` 只记根，再 `/project fill` 在确认位置补最小骨架。',
            ])
          }
          const dirRel = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '.'
          skeleton = { root: dirRel || '.', projectFile: rel.includes('/') ? rel.slice(rel.lastIndexOf('/') + 1) : rel }
        }
        const before = materialSnapshot(root)
        const written = rememberProjectFacts(config.stateDir, {
          project,
          root,
          ...(skeleton ? { skeleton } : {}),
          source: 'confirmed',
          actorSessionId: who.sessionId,
          operationId: operationIdOf(invocation, parsed),
        })
        if (written.ok !== true) {
          return reply(false, [`登记失败：${written.message || written.reason}`, written.replayed ? '· 这是同一次操作的重放。' : ''].filter(Boolean))
        }
        const after = materialSnapshot(root)
        /* ── 回执必须回**账本里实际存了什么**（2026-11-16 架构复核 B6 失败项）。
           旧实现拿"命令入参的 root"再次解析、且 `discover:false` 时账本没读进来 ⇒ `skeleton` 恒为
           标准位置 ⇒ 无论 `--project-file` 指到哪，回执都印 `<root>/PROJECT.md`。
           现在重读账本、按账本里的 `projects[].root` + `skeleton` 重新解析，印的是**存下来的位置**。 */
        const reloaded = bookOf(deps)
        const saved = reloaded.ok
          ? resolveProjectFacts({ book: reloaded.book, project, discover: false })
          : { root: written.root || root, skeleton: null, projectFileExists: null }
        const savedRoot = saved.root || written.root || root
        const savedFile = saved.skeleton ? saved.skeleton.paths.projectFile : null
        const savedRel = saved.skeleton ? `${saved.skeleton.root === '.' ? '' : `${saved.skeleton.root}/`}${saved.skeleton.projectFile}` : '(未记骨架位置)'
        const lines = [
          `已登记项目「${project}」的材料位置（**只写项目记录，没动任何文件**）`,
          `· 项目根（账本实际保存）：${savedRoot}`,
          `· PROJECT.md（账本实际保存）：${savedRel}${savedFile ? `　⇒ ${savedFile}` : ''}${saved.projectFileExists === true ? ' ✔ 存在（一字未改）' : saved.projectFileExists === false ? ' ✘ 不存在（先确认它真的在那里）' : ''}`,
          `· 项目 id：${written.projectId || '(未知)'}${written.replayed ? '（这是重放，没有二次写入）' : ''}`,
        ]
        if (reloaded.ok !== true) lines.push(`· ⚠️ 回执没能重读账本（${reloaded.error}）⇒ 上面显示的是本次提交的入参，不是账本现值。`)
        /* 材料摘要：登记的语义是"只记账、不动文件"，那就用**同一把尺子量两遍**给出证据。 */
        if (before.ok && after.ok) {
          const same = before.files === after.files && before.digest === after.digest
          lines.push(
            `· 材料摘要（登记前后）：${before.files} 个文件 · ${String(before.digest).slice(0, 12)} → ${after.files} 个文件 · ${String(after.digest).slice(0, 12)}${same ? '（一致，一个字节都没动）' : '（⚠️ 不一致：登记期间别处改过材料）'}`,
          )
        } else {
          lines.push('· 材料摘要：跳过（项目根不可读）')
        }
        lines.push('· 下一步：`/project fill` 补缺失的最小骨架；已有文件不会被覆盖。')
        return reply(true, lines)
      }

      if (action === 'fill') {
        const check = parsed.flags.has('check') || parsed.values.get('check') === 'true'
        const facts = resolveProjectFacts({ book, project, cwd: who.cwd, discover: true })
        if (!facts.root || (facts.rootSource !== 'ledger' && facts.rootSource !== 'explicit')) {
          return reply(false, [
            `项目 ${project} 还没有**在账本里确认过**的材料根（来源：${facts.rootSource}）⇒ 不向猜测目录补材料。`,
            `· 先确认位置：\`/project link ${project} --root <绝对路径> [--project-file <相对路径>]\``,
          ])
        }
        if (typeof deps.runInitialize !== 'function') {
          return reply(false, ['补全实现不可用（插件未完整加载）：缺少 runInitialize。'])
        }
        const plan = await deps.runInitialize({ projectRoot: facts.root, cwd: who.cwd, check }, { agent: who.agent }, { ...config, project })
        const lines = [
          `**项目材料${check ? '检查（只读）' : '补全'}：${project}**`,
          `· 根：${plan.projectRoot || '（未知）'} · 骨架来源：${(plan.skeleton && plan.skeleton.source) || plan.source || '未知'}`,
        ]
        // 三栏口径与 `/initialize` 一致（existed / created / manual / wouldCreate）；
        // **不再猜 `projectEntries` 这种内部名字**——回执里本来就没有它（2026-11-16 真机验收抓到的）。
        const label = { existed: '已存在', created: '已创建', manual: '需人工', wouldCreate: '待创建（只读档）' }
        for (const key of ['existed', 'created', 'manual', 'wouldCreate']) {
          for (const entry of Array.isArray(plan[key]) ? plan[key] : []) {
            if (!entry || !entry.path) continue
            lines.push(`· ${entry.path}：${label[key]}${entry.statusNote ? `（${entry.statusNote}）` : ''}`)
          }
        }
        for (const entry of (plan.system && Array.isArray(plan.system.entries) ? plan.system.entries : [])) {
          if (entry && entry.path && entry.status !== 'exists') lines.push(`· 体系层 ${entry.path}：${entry.status}（只检查、不创建）`)
        }
        if (plan.factsRecorded) lines.push(`· 记账：${plan.factsRecorded.ok ? '已登记' : `失败（${plan.factsRecorded.reason}）`}`)
        if (plan.error) lines.push(`· ⚠️ ${plan.error}`)
        return reply(plan.ok !== false, lines)
      }

      return reply(false, [`不认识的子命令：${action}（可用：check / link / fill）`])
    },
  }
}

// ---------------------------------------------------------------- /desk 岗位台授权

/**
 * `/desk` —— 岗位台的**会话授权**入口（V31）。
 *
 * 页面读不到"请求代表哪条会话"的宿主凭据（宿主的 PrincipalMap 只有 `owner`），所以由**宿主在
 * 这条会话里跑一次命令**来签发一张短票：票绑的是宿主注入的 `invocation.agent.id`，页面自己伪造不出来。
 * `--for <nonce>` 让页面用自己生成的一次性 nonce 取票；不带 `--for` 就把票放进链接里。
 * 票只用于岗位台的详情读取与分段保存，15 分钟过期。
 */
function deskCommand(ctx, deps) {
  return {
    name: 'desk',
    description:
      '签发岗位台授权（15 分钟，只代表这条会话）：页面拿到它才能看岗位详情、才能分段保存。' +
      '不带参数就在回执里给一个可打开的链接；带 `--for <页面 nonce>` 时页面会自己把票取走。',
    input: { hint: '[--for <页面 nonce>] [--ttl 分钟]' },
    async handler(invocation) {
      const who = contextOf(ctx, deps, invocation)
      if (!who) return reply(false, ['拿不到调用者会话 id，签不出授权票。请在会话窗口里直接执行这条命令。'])
      const parsed = parseFlags(words(invocation.rawInput))
      const nonce = textOf(parsed.keys.get('for') || parsed.values.get('for'))
      const ttlMinutes = Number(textOf(parsed.keys.get('ttl') || parsed.values.get('ttl')))
      const minted = mintTicket(deps, {
        sessionId: who.sessionId,
        mintedBy: who.sessionId,
        nonce: nonce || undefined,
        ttlSeconds: Number.isFinite(ttlMinutes) && ttlMinutes > 0 ? ttlMinutes * 60 : undefined,
      })
      if (!minted || minted.ok !== true) {
        return reply(false, [`签不出岗位台授权：${(minted && minted.message) || '状态目录写不进去'}`])
      }
      const lines = [`**岗位台授权已签发**（有效到 ${minted.expiresAt}，只代表这条会话）：`, `· 会话：${who.sessionId}`]
      if (nonce) {
        lines.push(`· 页面 nonce：${nonce.slice(0, 8)}…（岗位台页面会自己把票取走，不用手抄）`)
        return reply(true, lines)
      }
      const origin = webOrigin(ctx)
      if (origin) {
        lines.push(`· 直接打开：${origin}/api/dsh-domain-bridge/desk?sessionId=${encodeURIComponent(who.sessionId)}&ticket=${encodeURIComponent(minted.ticket)}`)
      } else {
        lines.push(`· 本次票：${minted.ticket}`)
        lines.push('· 宿主还没给出 Web 地址：在宿主界面里从「岗位」入口打开岗位台，它会用这张票。')
      }
      lines.push('· 没有这张票，页面只显示概况；过期后重新执行一次 `/desk`。票是本机凭据，不要贴到别处。')
      return reply(true, lines)
    },
  }
}

// ---------------------------------------------------------------- 注册

/**
 * Build the six command definitions (pure; no host calls).
 */
export function buildCommandDefs(ctx, deps) {
  const prims = (deps && deps.primitives) || (deps && deps.prims) || {}
  const shared = { ...deps, prims }
  return [
    // 顺序＝帮助里的显示顺序：先看（只读），再开/认(上岗)，再换/退(离岗)，最后终结。
    deskCommand(ctx, shared),
    statusCommand(ctx, shared),
    contextCommand(ctx, shared),
    projectCommand(ctx, shared),
    postCommand(ctx, shared),
    claimCommand(ctx, shared),
    dutyCommand(ctx, shared),
    handoffCommand(ctx, shared),
    exitCommand(ctx, shared),
    terminateCommand(ctx, shared),
  ]
}

/**
 * Register every command on the Host command surface.
 * A missing `commands` service degrades to "not registered" (never fails the plugin load),
 * and a name collision is reported and skipped instead of overwriting somebody else's command.
 */
export function registerCommandDefinitions(ctx, definitions, options) {
  const service = (ctx && ctx.commands) || (ctx && typeof ctx.get === 'function' ? ctx.get('commands') : null)
  if (!service || typeof service.register !== 'function') {
    warn('commands service unavailable: slash commands not registered (tools only)')
    return () => {}
  }
  const stateDir = options && options.stateDir !== undefined ? options.stateDir : null
  if (stateDir === null || stateDir === undefined) {
    warn('registerCommandDefinitions 没拿到 stateDir ⇒ 事件流记账不生效（命令本身照常执行）；调用方应传 options.stateDir。')
  }
  const disposers = []
  for (const definition of definitions) {
    try {
      const dispose = service.register({
        name: definition.name,
        description: definition.description,
        ...(definition.input ? { input: definition.input } : {}),
        async handler(invocation) {
          try {
            /* ── 2026-11-15（首批补修）：**旧退役门禁已在这里停用**。
               B2 §最小迁移顺序第 3 条要求"通过前两步的兼容验收后，在同一切换中停用旧退役授权门禁"。
               为什么可以停：每个写入口现在都由 `authority.js` 按**当前任职**判权（`canManage`），
               旧标记 `retiredAt` 不再是任何授权的来源——它只是历史展示字段。
               继续留着它会有两种错：
                 · **该放行的被拒**：曾退役的会话经 `/claim` 或代认领重新上岗后，账本显示在岗、
                   入口却仍把它当退役处理（这正是补修单第 1 条描述的现象）；
                 · **判据成了第二套权限**：一个不查任职的布尔，凭什么否决一条按动作判定通过的操作。
               所以这里不再读退役标记，也不再为它记 `refused-retired`。 */
            const result = await definition.handler(invocation)
            noteLedgerCommand(definition.name, invocation, result, stateDir)
            return result
          } catch (error) {
            warn(`/${definition.name} failed: ${error?.message || String(error)}`)
            return { kind: 'error', text: `/${definition.name} 执行失败：${error?.message || String(error)}` }
          }
        },
      })
      if (typeof dispose === 'function') disposers.push(dispose)
      warn(`registered command /${definition.name}`)
    } catch (error) {
      warn(`command /${definition.name} not registered (name collision?): ${error?.message || String(error)}`)
    }
  }
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* a dispose failure must never block the others */
      }
    }
  }
}

/** 事件流记一条（68 写入层）：命令产生的后果都要留痕，失败只 warn。 */
function noteLedgerCommand(name, invocation, result, stateDir, outcomeOverride) {
  try {
    const event = eventFromCommandCall({ name, invocation, result })
    noteEvent(stateDir, outcomeOverride ? { ...event, outcome: outcomeOverride, wrote: false } : event)
  } catch (error) {
    warn(`事件流（命令）记账异常 ⇒ 忽略：${error?.message || String(error)}`)
  }
}

/** Backwards-compatible entry: build the six definitions and register them. */
export function registerCommands(ctx, deps) {
  const stateDir = deps && deps.config ? deps.config.stateDir : null
  return registerCommandDefinitions(ctx, buildCommandDefs(ctx, deps), { stateDir })
}

/** 命令面清单（测试与 `/health` 用它对齐，别再各写一份）。
 *  V31：`/desk` 是**岗位台授权**入口（会话内签发一次性票据），不是账本写命令。 */
export const COMMAND_NAMES = ['desk', 'status', 'context', 'project', 'post', 'claim', 'duty', 'handoff', 'exit', 'terminate']
