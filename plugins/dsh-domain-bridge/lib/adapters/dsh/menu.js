/** DSH workbench routes for health, state, window focus, and session queries. */

import { spawn } from 'node:child_process'
import path from 'node:path'

import { callerCwd, COMMAND_NAMES, formatReceipt } from './commands.js'
import { hostOwnerAdmission } from './desk-auth.js'
import { buildStateSnapshot } from './state.js'
import { resolveProjectFacts } from '../../core/project-facts.js'
import { LOCAL_ACTOR_ID, readBook, resolvePost } from '../../core/posts.js'
import { claimPost } from '../../core/primitives.js'
import { isCodexThreadId } from '../codex/relay-store.js'
import { createOwnerSession, readOwnerSessionView, resolveOwnerSessionTarget } from './owner-sessions.js'
import { readPostContext } from '../../core/post-context.js'
import { stateRoot } from '../../core/shared.js'
import { buildUiOpenPayload } from '../../core/ui-open.js'
import { listProjectFiles, resolveProjectFile } from '../../core/project-files.js'
import { createProjectWithMaterials, describeOpenResult, needsWorkFile, normalizeFields, readProjectGoal, writeWorkFile } from './post-fields.js'
import { requestPostDraft } from './post-drafts.js'
import { withTenureTitle } from './session-title.js'
import { warn } from './tools.js'

const ROUTE_PREFIX = '/api/dsh-domain-bridge'

/**
 * 取服务：**先 ctx.get 再属性读**，且两条路都不许抛。
 * 属性读（`ctx.commands`）在失效的 fiber 上会直接抛 `cannot get required service … in inactive context`，
 * 而 `||` 右侧的兜底永远轮不到——v0.8.0~0.8.4 的 /run 与 /health 就是这么整个失败成 500/400 的。
 */
function serviceOf(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const viaGet = ctx.get(name)
      if (viaGet) return viaGet
    }
  } catch {
    /* fall through to the property read */
  }
  try {
    return ctx ? ctx[name] ?? null : null
  } catch {
    return null
  }
}

/**
 * 执行**一行命令**。1.0 首批（2026-11-15）起这里只有**一条**执行路径：
 *
 *   · 有活 Agent ⇒ 交给宿主 `commands.execute(agent, line, …)`，它自己记 `command/run`、
 *     自己跑 handler、自己校验命令名与参数；
 *   · 宿主返回 `undefined` ⇒ **它根本没进 handler**（命令名/语法没解析到，`commands` 侧明确
 *     记录"admission miss 不产生任何日志、不进入 handler"）⇒ 这时才允许进程内再跑一次，安全；
 *   · 宿主抛错 ⇒ **它可能已经提交**（`command/run` 已写、handler 已经动过账本）⇒ **绝不重跑**，
 *     如实回"结果未知，请核对"。
 *
 * 为什么删掉旧的两段式：旧实现是"宿主失败 ⇒ 继续走 in-process 兜底"，两段用的是**同一个**
 * operationId（菜单里是常量 `'menu'`）以外的两套身份与两套副作用。宿主其实已经把动作做了一半、
 * 我们再用进程内实现做一遍 —— 用户裁定"绝不能在同一件事上执行两遍"，这里就是那个点。
 */
async function runCommandLine(ctx, definition, agent, line, rawInput) {
  const commands = serviceOf(ctx, 'commands')
  const live = Boolean(agent && agent.id && agent.session)

  if (live && commands && typeof commands.execute === 'function') {
    let execution
    try {
      execution = await commands.execute(agent, line, [], new AbortController().signal)
    } catch (error) {
      warn(`menu: commands.execute threw for ${line}: ${error?.message || String(error)}`)
      return {
        ok: false,
        kind: 'error',
        text:
          `「${line}」在宿主里执行时抛错：结果**未知**（可能已经提交）。` +
          '先 `/status` 核对任职，再决定要不要重来——不要重复点。',
      }
    }
    if (execution && execution.result) {
      return {
        ok: execution.result.kind === 'success',
        kind: execution.result.kind,
        text: execution.result.text || '',
        commandId: execution.commandId || null,
      }
    }
    // 走到这里 = 宿主没解析到这条命令（没有进入 handler、没有副作用）⇒ 进程内兜底是安全的。
    warn(`menu: commands.execute 未解析到 ${line} ⇒ 进程内执行一次（宿主未进入 handler，无副作用）`)
  }

  // 只读命令（`/status`）在会话没有活 Agent 时也允许：它不写账本，也不需要宿主执行器。
  if (!live && definition.name !== 'status') {
    return {
      ok: false,
      kind: 'error',
      text: '这条会话现在没有活 Agent（窗口已关或刚重启过）⇒ 菜单不做写操作。请在自己的会话窗口里输入命令。',
    }
  }

  try {
    const result = await definition.handler({
      agent,
      rawInput: String(rawInput ?? ''),
      commandId: `menu-${Date.now().toString(36)}`,
    })
    return { ok: result.kind === 'success', kind: result.kind, text: result.text }
  } catch (error) {
    return { ok: false, kind: 'error', text: `菜单动作执行失败：${error?.message || String(error)}` }
  }
}

/**
 * **写入口已关闭的命令**（1.0 首批，2026-11-15 用户裁定）。
 *
 * 判定的不是"这个人有没有权力"，而是"这个入口能不能表达出是谁在操作"：
 * 旧工作台把操作者身份写进**请求体**（`sessionId` / `actorKind`），而请求体里的身份
 * 谁都能填 —— 那不是身份，那是自报。首批因此把**所有写动作**从菜单直办里摘掉，
 * 让它们只从会话命令（宿主注入 `agent.id`）、模型工具（`exec.agent.id`）和本机 CLI 走。
 *
 * 保留 `status`：只读、零写盘、不需要身份。
 */
const MENU_WRITE_COMMANDS = new Set(['post', 'claim', 'handoff', 'exit', 'terminate', 'release', 'retire', 'transfer', 'spawn', 'newpost', 'unpost', 'register', 'deretire', 'initialize'])

function closedWriteReceipt(command) {
  const name = String(command || '')
  const hint =
    name === 'exit' || name === 'release' || name === 'retire'
      ? '`/exit`（你现在持有哪个岗，就在哪个会话里发）'
      : name === 'handoff' || name === 'transfer'
        ? '`/handoff <岗位> --to <会话id>`'
        : name === 'terminate' || name === 'unpost'
          ? '`/terminate <岗位>`'
          : name === 'claim' || name === 'register'
            ? '`/claim <项目:岗位>`'
            : '`/post <项目:岗位>`'
  return {
    ok: false,
    kind: 'error',
    text:
      `「/${name}」的界面直办入口在 1.0 首批**已关闭**（改名叫 ${hint}）。` +
      '写入只从会话命令、模型工具和本机 CLI 走 —— 界面上不再有能代表某条会话写账本的按钮。' +
      '（工作台改成"填入命令"的那一版属于前端阶段。）',
  }
}

/** Execute one menu choice through the very same command definition the typed line uses. */
export async function runMenuChoice(ctx, deps, { command, sessionId, input }) {
  // 旧工作台的「查看身份」按钮这一轮仍然按 `register`（无参数）发请求，而页面是**冻结**的。
  // 这条请求是**只读**的（旧实现裸 `/register` 只列身份）⇒ 映射到 `/status`，
  // 让"查看"在工作台里继续可用；带参数的 `/register` 仍然是写动作，照样拒绝。
  const requested = String(command || '')
  const effective = requested === 'register' && !String(input || '').trim() ? 'status' : requested

  // ── 1.0 首批（2026-11-15）：**界面直办写入口关闭**。
  // 旧工作台把"谁在操作"写在请求体里（`sessionId` / `actorKind`），那只是自报，不是身份。
  // 写动作现在只从会话命令、模型工具、本机 CLI 走；这里如实拒绝，并且**一个字节都不写**。
  if (MENU_WRITE_COMMANDS.has(effective)) {
    warn(`[menu] 拒绝界面直办写命令 /${requested}（首批已关闭，改用会话命令）`)
    return closedWriteReceipt(requested)
  }
  const definition = (deps.commandDefs || []).find((item) => item.name === effective)
  if (!definition) return { ok: false, kind: 'error', text: `未知命令：${requested}` }

  let agent = null
  const agentsService = serviceOf(ctx, 'agents')
  try {
    agent = agentsService && typeof agentsService.get === 'function' ? agentsService.get(sessionId) : null
  } catch {
    agent = null
  }
  if (!agent && effective !== 'status') {
    return { ok: false, kind: 'error', text: '这条会话现在没有活 Agent（窗口已关或刚重启过）⇒ 菜单动作不执行。请在自己的窗口里操作。' }
  }
  // 只读的 `/status` 不需要活 Agent：给它一个只有 id 的最小壳，让它能回答"你现在持有什么岗位"
  // （没有 cwd 就推不出项目，所以它在回执里只说岗位、不说项目）。
  if (!agent && effective === 'status' && sessionId) agent = { id: String(sessionId) }

  const line = `/${effective}${input ? ` ${input}` : ''}`

  /* ── 2026-11-15（首批补修）：**菜单侧的旧退役门禁也停用**。
     菜单只是命令的第二个入口，判定应当只有一份（原语里的 `canManage` 按当前任职）。
     以前这里为了"防止从菜单绕过去"又判了一次退役标记——门禁停用后，这里再判就成了
     唯一一道还在按旧标记拒人的地方。 */
  return runCommandLine(ctx, definition, agent, line, input)
}

/**
 * 只接受本机 Host 头（F-11）：`127.0.0.1[:port]` / `localhost[:port]` / `[::1][:port]`。
 * IPv6 字面量在 Host 里带方括号（`[::1]:8652`）——以前只认前两种，于是从 `[::1]` 打开页面时
 * 所有 /api/dsh-domain-bridge/* 直接被 403（本机被误当成外部主机）。这里只补上 `[::1]`，
 * 其余判据不变（别的主机名一律拒绝）。
 *
 * 2026-11-17（前端阶段）：`desk.js` 的只读路由复用同一个判据，所以导出。
 */
export function localOnly(req) {
  const host = String(req.headers.host || '').trim().toLowerCase()
  if (!host) return false
  if (host === '[::1]' || host.startsWith('[::1]:')) return true
  return host.startsWith('127.0.0.1:') || host.startsWith('localhost:') || host === '127.0.0.1' || host === 'localhost'
}

/** 把 Host 头拆成「主机 + 端口」（IPv6 字面量带方括号）；拆不出来 ⇒ null。 */
function hostAndPort(rawHost) {
  const text = String(rawHost || '').trim().toLowerCase()
  if (!text) return null
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(text)
  if (!match) return null
  return { host: match[1], port: match[2] || '' }
}

/**
 * F-06（安全修复 2026-10-25）：**写端点的来源闸**。
 *
 * 为什么只校验 Host 不够：跨站页面发的 `text/plain` POST 属于 CORS「简单请求」，浏览器不预检，
 * 而 Host 头写的是**被攻击的本机服务**（127.0.0.1:2131），不是攻击者的站点 ⇒ 旧代码放行，
 * handler 真的执行一次写命令。浏览器在请求上盖的那颗章是 Origin/Referer，不是 Host。
 *
 * 只接受本机 GUI 自己的来源：
 *   · `http(s)://127.0.0.1[:port]` / `localhost` / `[::1]`，且**端口必须与这次请求的 Host 一致**
 *     （同一台机器上别的端口的页面不许冒充）；
 *   · `dsh-app://app`：桌面壳的 GUI 文档来源。客户端插件（lib/client.js）在 GUI 文档里用
 *     **相对 URL** 发 POST（同源），README 记录了 `blob:dsh-app://app` 这一环境 ⇒ 放行它。
 * 缺 Origin（老浏览器 / 非浏览器）时退而校验 Referer；**两者都缺时怎么判见下方的 writeSourceOk**
 * （本函数只负责"这个值本身是不是本机 GUI"，不管缺值）。
 */
function loopbackOriginOk(value, hostHeader) {
  const raw = String(value || '').trim()
  if (!raw) return false
  let url = null
  try {
    url = new URL(raw)
  } catch {
    // 包括 Origin: null（沙箱化/不透明来源）——跨站 iframe 也能造出这个值，绝不放行。
    return false
  }
  if (url.protocol === 'dsh-app:') return url.hostname === 'app'
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const hostname = url.hostname.toLowerCase()
  const loopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
  if (!loopback) return false
  const expected = hostAndPort(hostHeader)
  if (!expected) return false
  const defaultPort = url.protocol === 'https:' ? '443' : '80'
  return (url.port || defaultPort) === (expected.port || defaultPort)
}

/**
 * 写请求来源判定（F-06 精确口径；2026-10-25 第二轮收窄）：
 *
 *   · **有 Origin**（包括显式 `Origin: null`）⇒ 必须匹配本机回环（端口与 Host 一致）或
 *     `dsh-app://app`，否则 403。显式 `Origin: null` 仍然拒绝：那是沙箱化 iframe / 不透明来源，
 *     跨站页面也能造出这个值，不代表"没有来源"。
 *   · **没 Origin 但有 Referer** ⇒ 按 Referer 走同一套校验。
 *   · **两者都缺** ⇒ **放行**，并打一条 warn（见下）。
 *
 * 为什么"两者都缺"改成放行（旧口径是拒绝）：
 *   ① 浏览器发起的跨站写请求**必带 Origin**——CSRF 这件事本身就是浏览器发起的。所以"缺 Origin"
 *      说明这次不是浏览器跨站请求，而是 curl / 本地脚本 / 桌面壳代理把头剥了。
 *   ② 桌面壳的客户端插件（lib/client.js）在 GUI 文档里用**相对 URL** 发 POST，它到底带不带 Origin
 *      属于宿主实现细节，**不重启实测不了**。旧口径"缺 Origin 就拒"等于拿自家 GUI 赌一个没验证的
 *      假设：一旦它不带 Origin，重启后换届面板与命令菜单的所有写请求全部 403，自己把自己打死。
 *
 * 这是**精确化，不是放宽**：跨站防护由两层兜住——
 *   · 只收 application/json：浏览器非简单请求必须预检，本服务不给任何 CORS 放行头 ⇒ 预检失败，
 *     写请求根本发不出去；`text/plain` 简单请求免预检，但过不了 JSON 闸（415）。
 *   · Origin/Referer 只要出现且不是本机 GUI ⇒ 403（本函数）。
 *   浏览器跨站攻击的两条路（简单请求 / 带预检的 JSON）都被堵死，剩下"缺 Origin"的只可能是非浏览器来源。
 */
function writeSourceOk(req) {
  const headers = (req && req.headers) || {}
  const origin = headers.origin
  if (origin !== undefined && String(origin).trim() !== '') return loopbackOriginOk(origin, headers.host)
  const referer = headers.referer
  if (referer !== undefined && String(referer).trim() !== '') return loopbackOriginOk(referer, headers.host)
  // 两者都缺 ⇒ 按非浏览器来源放行；留一条 warn，事后能从日志里看出"这次没有来源章"。
  warn(`menu: 写请求无 Origin/Referer，按非浏览器来源放行（JSON 闸仍生效）：路径=${String(req.url || '')}`)
  return true
}

/** 写请求只收 application/json（允许 `; charset=…`）；别的类型一律 415。 */
function jsonContentTypeOk(req) {
  const raw = String((req && req.headers && req.headers['content-type']) || '').trim().toLowerCase()
  if (!raw) return false
  return raw.split(';')[0].trim() === 'application/json'
}

/**
 * 只有**真正会写**的方法才过新闸。GET/HEAD/OPTIONS 保持旧行为（诊断与 OPTIONS 预检不能被误拒）；
 * `req.method` 缺失的合成请求（老单测）也按非写处理，真机 HTTP 上方法永远存在。
 */
function carriesWrite(method) {
  const value = String(method || '').trim().toUpperCase()
  if (!value) return false
  return value !== 'GET' && value !== 'HEAD' && value !== 'OPTIONS'
}

/** 拒绝时只回 JSON，**绝不**碰任何写盘路径（副作用必须在 handler 之前被挡住）。 */
function rejectWrite(res, status, reason, message) {
  writeJson(res, status, { ok: false, reason, error: message })
}

/**
 * 写端点的统一入口闸（F-06）：Host（本机）→ 来源（Origin/Referer）→ Content-Type（application/json）。
 * 返回 true 才允许继续读 body / 调 handler；任何一步失败都只在 HTTP 层回绝，零副作用。
 */
export function guardWrite(req, res) {
  if (!localOnly(req)) {
    warn(`menu: 拒绝非本机写请求（Host 不是回环地址）：${String((req.headers || {}).host || '(none)')}`)
    rejectWrite(res, 403, 'local-only', '只接受本机访问（Host 不是回环地址）')
    return false
  }
  if (!carriesWrite(req.method)) return true
  if (!writeSourceOk(req)) {
    const headers = req.headers || {}
    const seen = String(headers.origin || headers.referer || '(无 Origin/Referer)')
      .replace(/[\r\n\t]/g, ' ')
      .slice(0, 160)
    warn(`menu: 拒绝跨站写请求（来源不是本机 GUI，可能是 CSRF）：来源=${seen} 路径=${String(req.url || '')}`)
    rejectWrite(res, 403, 'cross-origin-write', '写端点只接受本机 GUI 的同源请求（Origin/Referer 校验失败）')
    return false
  }
  if (!jsonContentTypeOk(req)) {
    const seen = String((req.headers || {})['content-type'] || '(none)').replace(/[\r\n\t]/g, ' ')
    warn(`menu: 拒绝非 JSON 写请求（浏览器跨站的 text/plain 简单请求会走到这里）：content-type=${seen}`)
    rejectWrite(
      res,
      415,
      'unsupported-media-type',
      '写端点只接受 application/json（可带 charset）；text/plain 等简单请求一律 415',
    )
    return false
  }
  return true
}

/** 请求体上限（字节）：超过就**停止读取并拒绝**，绝不把截断内容当合法输入（F-12）。 */
const MAX_BODY_BYTES = 65536

/**
 * Read the JSON request body.
 * 返回 `{ ok:true, body }` 或 `{ ok:false, reason, error }`。
 * F-12：以前超限时静默截断成 65536 字符再 JSON.parse ⇒ 解析成 `{}` ⇒ 回「未知命令」，
 * 调用方完全看不出真正原因。现在读到上限即停、**丢弃已读内容**，由调用方回 413 +
 * `{ok:false, reason:'body-too-large'}`。
 * 其它读取/解析失败保持旧行为：解析失败退化成空对象（命令层自己会回「未知命令」），
 * 只有 `req` 级错误才给 `body-read-failed`。
 */
export function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      if (tooLarge) return
      // 按**字节**累计（含多字节字符）：不上限换算成字符，也不在 chunk 边界上切坏一个字符。
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      size += buffer.length
      if (size > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(buffer)
    })
    req.on('end', () => {
      if (tooLarge) {
        resolve({
          ok: false,
          body: null,
          reason: 'body-too-large',
          error: `请求体超过上限（${MAX_BODY_BYTES} 字节）：已停止读取且没有把它当合法输入。`,
        })
        return
      }
      try {
        resolve({ ok: true, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'), reason: null, error: null })
      } catch {
        resolve({ ok: true, body: {}, reason: null, error: null })
      }
    })
    req.on('error', (error) => {
      resolve({ ok: false, body: null, reason: 'body-read-failed', error: error?.message || String(error) })
    })
  })
}

/** 请求体不可用时的统一回执：超限 ⇒ 413（F-12），其它读取失败 ⇒ 400。 */
export function rejectBody(res, parsed) {
  const status = parsed.reason === 'body-too-large' ? 413 : 400
  writeJson(res, status, { ok: false, reason: parsed.reason, error: parsed.error })
}

/** 统一的 JSON 回执写出（`desk.js` 也用它，保证两个路由族的回执形状一致）。 */
export function writeJson(res, status, value) {
  try {
    const body = JSON.stringify(value)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  } catch {
    try {
      res.end('{}')
    } catch {
      /* nothing left to do */
    }
  }
}

/** 活 Agent 查找（拿不到就 null，绝不抛）。表单与设置页都靠它确认"是本窗口在操作"。 */
function liveAgentOf(ctx, sessionId) {
  try {
    const agentsService = serviceOf(ctx, 'agents')
    return agentsService && typeof agentsService.get === 'function' ? agentsService.get(sessionId) : null
  } catch {
    return null
  }
}

const OWNER_POST_ACTIONS = new Map([
  ['post', 'post'], ['claim', 'claim'], ['handoff', 'handoff'], ['exit', 'release'], ['terminate', 'terminate'],
])

async function managePostAsOwner(ctx, deps, req, res, peer) {
  /* 同一个地址两种方法：**GET = 开岗表单要显示的项目现状（只读）**，POST = 岗位管理。
     这样公开路由面一条都不多——`/hub/manage` 本来就是"宿主所有者办理岗位事务"的那扇门。 */
  if (String(req.method || 'GET').toUpperCase() === 'GET') return readNewPostForm(ctx, deps, req, res, peer)
  if (!guardWrite(req, res)) return
  if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: '岗位管理只接受 POST。' })
  const admission = hostOwnerAdmission(ctx, req, peer)
  if (!admission.ok) return writeJson(res, admission.status, {
    ok: false, code: 'HOST_OWNER_REQUIRED', error: '请通过已登录的 DSH 宿主办理岗位管理操作。',
  })
  const parsed = await readBody(req)
  if (!parsed.ok) return rejectBody(res, parsed)
  const { action, postKey, postId, revision, targetSessionId, toSessionId, operationId } = parsed.body || {}
  const primitiveName = OWNER_POST_ACTIONS.get(action)
  const newProject = action === 'create-project'
  const systemClaim = action === 'claim-system'
  const codexClaim = action === 'claim-codex'
  const postDraft = action === 'draft-post'
  const createSession = action === 'claim-new' || action === 'handoff-new'
  if ((!primitiveName && !newProject && !systemClaim && !codexClaim && !postDraft && !createSession) || typeof operationId !== 'string' || !/^ui-owner-[a-z0-9-]{1,96}$/i.test(operationId)) {
    return writeJson(res, 400, { ok: false, error: '岗位管理操作或操作号无效。' })
  }
  if (postDraft) {
    const result = await requestPostDraft(ctx, deps, { postKey, brief: parsed.body.brief, operationId })
    return writeJson(res, result.code === 'INVALID_DRAFT' ? 400 : 200, result)
  }

  /* 开岗时手动填写的三处内容（9916）：职责进账本 note，另外两段进岗位工作文件。
     三者都可以留空 —— "只填岗位名"的老用法必须逐字成立。校验不过 ⇒ 400 且零写盘。 */
  const fields = normalizeFields(parsed.body || {}, newProject)
  if (!fields.ok) {
    return writeJson(res, 400, { ok: false, code: 'INVALID_FIELDS', error: `岗位内容不合法：${fields.problems.join('；')}` })
  }
  if (newProject) {
    const result = createProjectWithMaterials(deps, { name: parsed.body.name, fields, actorSessionId: LOCAL_ACTOR_ID, operationId })
    return writeJson(res, result.code === 'INVALID_PROJECT' ? 400 : 200, result)
  }
  let project = ''

  let args
  if (action === 'post') {
    if (typeof postKey !== 'string' || postKey.length > 200 || !/^[^\s:|]+:[^\s:|]+$/u.test(postKey)) {
      return writeJson(res, 400, { ok: false, error: '请输入完整的项目:岗位。' })
    }
    const [keyProject, name] = postKey.split(':')
    project = keyProject
    /* 职责就是 `openPost` 本来就在收的 `note`（`set_duty` 维护的同一字段），没有第二个字段。 */
    args = { project, name, operationId, note: fields.note, confirmReuseName: true }
  } else {
    if (typeof postId !== 'string' || postId.length > 200 || !/^[^\s:|]+:[^\s:|]+$/u.test(postId) || !Number.isSafeInteger(revision) || revision < 1) {
      return writeJson(res, 400, { ok: false, error: '岗位或版本无效，请刷新总览。' })
    }
    if (createSession) {
      const result = await createOwnerSession(ctx, deps, parsed.body)
      return writeJson(res, result.status, result.body)
    }
    const dir = stateRoot(deps.config?.stateDir)
    const ledger = dir ? readBook(dir) : null
    if (!ledger?.ok) return writeJson(res, 503, { ok: false, error: '暂时读不到岗位账本。' })
    if (codexClaim) {
      const threadId = parsed.body.threadId
      if (!isCodexThreadId(threadId) || !['project', 'domain'].includes(ledger.book?.posts[postId]?.layer)) {
        return writeJson(res, 400, { ok: false, error: '请选择项目岗位并输入完整的 Codex 聊天 ID。' })
      }
      if (!await deps.verifyCodexThread?.(threadId)) {
        return writeJson(res, 400, { ok: false, code: 'CODEX_THREAD_UNVERIFIED', error: '本机 Codex 无法验证这条聊天，请核对聊天 ID 和归档状态。' })
      }
      const result = claimPost(dir, {
        postId, targetSessionId: 'codex-' + threadId, verifiedCodexThreadId: threadId,
        expectedRevision: revision, operationId, actorSessionId: LOCAL_ACTOR_ID,
        securityEnabled: deps.config?.securityLog !== false,
      })
      /* p4：外部 Codex 会话没有 DSH Session 句柄 ⇒ 这里只会如实回 `external-session`，绝不拉活它。 */
      const titled = withTenureTitle(ctx, { stateDir: dir, kind: 'claim', receipt: result })
      if (result.ok) deps.startCodexRelay?.()
      return writeJson(res, 200, { ok: result.ok === true, text: formatReceipt(result).join('\n'), sessionTitle: titled.sessionTitle ?? null })
    }
    if (systemClaim) {
      const target = await resolveOwnerSessionTarget(ctx, deps, targetSessionId)
      if (!target.ok) return writeJson(res, 400, { ok: false, error: target.text })
      const result = claimPost(dir, {
        postId, targetSessionId: target.id, expectedRevision: revision, operationId,
        actorSessionId: LOCAL_ACTOR_ID, localMaintenance: true, securityEnabled: deps.config?.securityLog !== false,
      })
      /* p4：本机维护把体系主岗恢复给一条**已有会话**时，同样按账本时间写【在岗】标题。 */
      const titled = withTenureTitle(ctx, { stateDir: dir, kind: 'claim', receipt: result })
      return writeJson(res, 200, { ok: result.ok === true, text: formatReceipt(result).join('\n'), sessionTitle: titled.sessionTitle ?? null })
    }
    if (ledger.book?.posts[postId]?.layer === 'system') {
      return writeJson(res, 403, { ok: false, error: '体系主岗的任职管理请使用既有的专用入口。' })
    }
    args = { postId, expectedRevision: revision, operationId }
    /* DEF-4 契约（2026-11-26）：界面 `client.js` 发的是 `targetSessionId`；`toSessionId` 只属原语层，
       这里是两者的唯一转换点。claim / handoff **共用**同一道判空，且都在解析**之前**挡住——
       以前缺字段会一路走到 `resolveOwnerSessionTarget(undefined)`，回“目标会话已归档、删除或不可办理任职”，
       把“没给字段”误导成“会话坏了”（p3 就是这样误判 DEF-4 的）。
       claim-system / claim-new / handoff-new 在更早的分支各自返回，不经过这里。 */
    const wantedTarget = action === 'handoff' ? (toSessionId ?? targetSessionId) : targetSessionId
    if ((action === 'claim' || action === 'handoff') &&
      (wantedTarget === undefined || wantedTarget === null || String(wantedTarget).trim() === '')) {
      return writeJson(res, 400, {
        ok: false,
        code: 'INVALID_BODY',
        error: action === 'handoff'
          ? '缺少目标会话：handoff 需要 targetSessionId（接任会话 id）。'
          : '缺少目标会话：claim 需要 targetSessionId（认领会话 id）。',
      })
    }
    if (action === 'claim' || action === 'handoff') {
      const target = await resolveOwnerSessionTarget(ctx, deps, wantedTarget)
      if (!target.ok) return writeJson(res, 400, { ok: false, error: target.text })
      args[action === 'claim' ? 'targetSessionId' : 'toSessionId'] = target.id
    }
  }

  const primitive = deps.primitives?.[primitiveName]
  if (typeof primitive?.execute !== 'function') return writeJson(res, 503, { ok: false, error: '岗位管理暂不可用。' })
  let result
  try {
    result = await primitive.execute(args, { agent: { id: LOCAL_ACTOR_ID } })
  } catch {
    return writeJson(res, 503, { ok: false, retryable: true, error: '操作结果暂未知。可用同一操作号重试核对。' })
  }
  /* 账本这一步已经定案（成功/重放/失败），下面只谈**文件**那一步。
     两段分开汇报是这一轮的重点：用户要能看出"岗开了、职责写了，但文件没写成"。 */
  const lines = formatReceipt(result).join('\n')
  if (action !== 'post' || result?.ok !== true) {
    const payload = { ok: result?.ok === true, text: lines }
    /* p4 回执补齐（DEF-2）：普通办理路径（claim / handoff / exit）的成功回执上，
       `withTenureTitle()` 已经挂了结构化 `sessionTitle`（成功/跳过/失败原因都在里面）。
       这里只把**已经存在的字段**原样交给页面：标题没改成功时页面也能看到 reason，
       不用另造一套文案。非任职操作（post / terminate 等）根本没有这个字段 ⇒ 响应形状不变。 */
    if (result && typeof result === 'object' && Object.prototype.hasOwnProperty.call(result, 'sessionTitle')) {
      payload.sessionTitle = result.sessionTitle
    }
    return writeJson(res, 200, payload)
  }

  const openedPostId = typeof result.postId === 'string' ? result.postId : ''
  const material = needsWorkFile(fields)
    ? writeWorkFile(deps, { project, postId: openedPostId, longTerm: fields.longTerm, shortTasks: fields.shortTasks })
    : { status: 'skipped' }
  const fieldLines = describeOpenResult(fields, material)

  /* 写完立刻按**当前账本 + 已落盘文件**重读一次，把"读回来是什么"一并给页面：
     否则页面只能显示"提交成功"，而真正决定它是否可用的是详情能不能读到这三段。 */
  const reread = openedPostId ? rereadFields(deps, openedPostId) : null
  const payload = {
    ok: true,
    text: [lines, fieldLines].join('\n'),
    postId: openedPostId || null,
    fields: {
      duty: { saved: true, empty: fields.note === '' },
      longTerm: fieldState(material, fields.longTerm),
      shortTasks: fieldState(material, fields.shortTasks),
    },
    material: material && material.status ? { status: material.status, relPath: material.relPath || null, reason: material.reason || null } : null,
  }
  if (reread) payload.reread = reread
  return writeJson(res, 200, payload)
}

/** 单个文件段这次的结果（页面据它决定提示"已保存 / 文件已存在 / 没写成"）。 */
function fieldState(material, value) {
  if (!value) return { requested: false, saved: true, empty: true }
  const status = material && material.status ? material.status : 'skipped'
  return {
    requested: true,
    saved: status === 'written',
    existing: status === 'exists',
    reason: status === 'written' || status === 'exists' ? null : (material && (material.reason || status)) || 'skipped',
  }
}

/** 用宿主用户身份重读该岗的三段正文（`readPostContext` 的唯一读取路径）。失败不抛，返回 null。 */
function rereadFields(deps, postId) {
  try {
    const dir = stateRoot(deps.config?.stateDir)
    if (!dir) return null
    const ledger = readBook(dir)
    if (!ledger?.ok) return null
    const found = resolvePost(ledger.book, { postId })
    if (!found.post) return null
    const context = readPostContext({ book: ledger.book, postId, actorSessionId: LOCAL_ACTOR_ID })
    if (!context || context.ok !== true) return null
    return {
      revision: context.revision,
      duty: context.duty.text,
      longTerm: context.own.longTerm ? context.own.longTerm.text : null,
      shortTasks: context.own.shortTasks ? context.own.shortTasks.text : null,
      workFile: context.own.status,
    }
  } catch {
    return null
  }
}

/**
 * `GET /hub/newpost?project=…` —— 开岗表单要**显示**的项目现状（只读）。
 *
 * 只给三样，且都不改任何东西：
 *   · `goal`：项目现有的「项目共同目标」正文（表单把它当**只读参考**显示在下方，
 *     开岗不会写它 —— 用户明确要求避免"开岗顺手改整个项目"）；
 *   · `hasGoal`：读不到/空的时候页面要能说清"还没写"，而不是显示一个空框让人以为可以填；
 *   · `reason`：读不到的原因（项目根没确认、PROJECT.md 缺失等）。
 *
 * 门禁与 `/hub/post` 同一把尺子：本机 + 宿主承认的登录所有者。字段本身不含任何身份。
 */
async function readNewPostForm(ctx, deps, req, res, peer) {
  if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
  if (String(req.method || 'GET').toUpperCase() !== 'GET') {
    return writeJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', error: '开岗表单的现状查询只接受 GET。' })
  }
  const admission = hostOwnerAdmission(ctx || null, req, peer)
  if (!admission.ok) {
    return writeJson(res, admission.status || 403, { ok: false, code: 'HOST_OWNER_REQUIRED', error: '请通过已登录的 DSH 宿主打开体系总览。' })
  }
  let query = null
  try {
    query = new URL(String(req.url || '/'), 'http://127.0.0.1').searchParams
  } catch {
    query = new URLSearchParams()
  }
  if (query.get('view') === 'sessions' || query.get('view') === 'session-create') {
    const result = await readOwnerSessionView(ctx, deps, query)
    return writeJson(res, result.status, result.body)
  }
  const project = String(query.get('project') || '').trim()
  if (!project) return writeJson(res, 400, { ok: false, code: 'INVALID_PROJECT', error: '没有给项目名。' })
  if (!/^[^\s:|]+$/u.test(project)) return writeJson(res, 400, { ok: false, code: 'INVALID_PROJECT', error: '项目名不合法。' })
  const goal = readProjectGoal(deps, project)
  return writeJson(res, 200, {
    ok: true,
    project,
    goal: goal.goal || null,
    hasGoal: Boolean(goal.goal),
    source: goal.source || null,
    reason: goal.reason || null,
  })
}

/** Register the two routes; a missing webServer degrades to "no popup transport" (typed commands still work). */
export function registerMenuRoutes(ctx, deps) {
  const server = serviceOf(ctx, 'webServer')
  if (!server || typeof server.register !== 'function') {
    return () => {}
  }
  const disposers = []
  const register = (route) => {
    try {
      const dispose = server.register(route)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      // v0.8.5：**不再静默吞掉**。重复路由＝上一次插件实例的路由还挂在表里（旧 handler 属于失效
      // fiber），这时新路由必然挂不上，而失败是静默的——正是 /run 与 /health 长期坏掉却没人知道的原因。
      warn(
        `menu route "${route.path}" NOT registered: ${error?.message || String(error)}` +
          `（多半是上一次插件实例的同名路由还占着；那一路请求会打到旧实例上，重启 dsh 可清）`,
      )
    }
  }
  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/health`,
    handler: async (req, res) => {
      // 诊断端点**必须自证健康**：自己先抛错就等于没有诊断（真机症状是空体 400）。
      try {
        if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
        const commands = serviceOf(ctx, 'commands')
        const agentsService = serviceOf(ctx, 'agents')
        // 1.0 首批（2026-11-15）：名单来自 `commands.js` 导出的 `COMMAND_NAMES`，
        // **不再在这里手抄一份**。手抄的那一份已经错过两次（`/claim` `/transfer` 补齐、
        // 旧命令删掉后忘了跟着删），而症状都是同一种：`/health` 把真实命令报成 `false`。
        const names = [...COMMAND_NAMES]
        const present = {}
        for (const name of names) present[name] = false
        let checked = 0
        try {
          const roots = agentsService && typeof agentsService.roots === 'function' ? agentsService.roots() : []
          for (const agent of Array.isArray(roots) ? roots : []) {
            if (!agent) continue
            checked += 1
            for (const name of names) {
              try {
                const found = commands && typeof commands.find === 'function' && commands.find(agent, name)
                if (found) present[name] = true
              } catch {
                /* one agent's scope failing must not hide the others */
              }
            }
          }
        } catch {
          /* agents unavailable: report the rest honestly */
        }
        const tools = serviceOf(ctx, 'tools')
        writeJson(res, 200, {
          ok: true,
          plugin: 'dsh-domain-bridge',
          commandsRegistered: typeof commands?.register === 'function',
          /* `registered` 与 `hostCommandsPresent` 是**两件事**，别混读（2026-11-15 隔离验收踩过）：
             · `registered`   —— 本插件**声明并注册**了哪几条（事实，与有没有活会话无关）；
             · `hostCommandsPresent` —— 在**活会话的命令作用域**里能不能 find 到。
               隔离实例里可能一条活会话都没有（`agentsChecked:0`），那时它全是 false，
               意思是"没会话可查"，**不是**"没注册上"。 */
          registered: Array.isArray(deps.commandDefs) ? deps.commandDefs.map((d) => d.name) : [],
          hostCommandsPresent: present,
          agentsChecked: checked,
          toolsRegistered: Boolean(tools),
          definitions: Array.isArray(deps.commandDefs) ? deps.commandDefs.map((d) => d.name) : [],
        })
      } catch (error) {
        writeJson(res, 200, { ok: false, error: error?.message || String(error) })
      }
    },
  })
  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/run`,
    handler: async (req, res) => {
      // Check the request source before reading the body.
      if (!guardWrite(req, res)) return
      const parsed = await readBody(req)
      if (!parsed.ok) return rejectBody(res, parsed)
      const body = parsed.body
      try {
        // Resolve the named session for queries. Request fields do not grant write authority.
        const out = await runMenuChoice(ctx, deps, {
          command: String(body.command || ''),
          sessionId: String(body.sessionId || ''),
          input: body.input ?? '',
        })
        writeJson(res, 200, out)
      } catch (error) {
        // 2026-11-15（隔离实例验收教训）：这类 handler 内异常以前只进 HTTP 回执、**不进日志**，
        // 于是"日志干净"被误读成"没问题"（实际是错误被静默转成了回执）。补一条 warn。
        warn(`menu: /run 内部异常（命令=${String(body && body.command || '')}）⇒ 回错误回执：${error?.message || String(error)}`)
        writeJson(res, 200, { ok: false, kind: 'error', text: error?.message || String(error) })
      }
    },
  })
  const sessionIdQuery = (req) => {
    try {
      const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
      return String(url.searchParams.get('sessionId') || '')
    } catch {
      return ''
    }
  }
  // ── v0.8.8 只读状态快照：侧栏「会话状态」块的唯一数据源（只读、不写盘、不唤醒任何人）。
  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/state`,
    handler: async (req, res) => {
      if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
      try {
        const sessionId = sessionIdQuery(req)
        const agent = sessionId ? liveAgentOf(ctx, sessionId) : null
        const cwd = agent ? callerCwd(ctx, agent) : null
        writeJson(res, 200, buildStateSnapshot(ctx, deps, { cwd }))
      } catch (error) {
        writeJson(res, 200, { ok: false, error: error?.message || String(error) })
      }
    },
  })
  // ── v0.9.x 只读出口：新建会话的「界面该切到它」请求。
  // 客户端插件按自己的节奏轮询这一条（GET、local-only、no-store、零写盘、不唤任何人）；
  // 单文件很小，比拉整份 /state 便宜得多，所以客户端轮询走这里、不走 /state。
  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/ui-open`,
    handler: async (req, res) => {
      if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
      try {
        writeJson(res, 200, buildUiOpenPayload(deps && deps.config))
      } catch (error) {
        writeJson(res, 200, { ok: false, error: error?.message || String(error) })
      }
    },
  })
  register({ kind: 'exact', path: `${ROUTE_PREFIX}/hub/manage`, handler: (req, res, peer) => managePostAsOwner(ctx, deps, req, res, peer) })

  /* ── 2026-11-28（用户项4 / B6 补齐项3）：项目文件的受控出口 ──────────────────
     GET  /hub/project-files?project=<名>   列出受控材料（账本 / PROJECT.md / 变更记录）与实际路径
     POST /hub/open-reveal {project, kind}  在资源管理器里打开（文件：定位并选中；目录：打开目录）
     ⚠ 页面**不能传路径**：只传项目名 + 白名单种类，路径一律由服务端按**账本确认的骨架**解析。
     ⚠ 只读为主：GET 零写盘；POST 只打开资源管理器，不写账本、不写日志、不改状态。 */
  const projectEnv = (projectName) => {
    const dir = stateRoot(deps.config?.stateDir)
    let facts = null
    try {
      /* PROJECT.md 与 changelog/ 的位置必须走**账本确认的骨架**：
         `resolveProjectFacts` 会优先用账本里记的 `projects[].skeleton`，
         账本没记才做受限深度发现——这正是"PROJECT.md 在子目录"那种项目能正确取到的原因。
         上一版这里只用 `projects[].root` 拼 `PROJECT.md`，对子目录项目会**指向不存在的路径**。 */
      facts = resolveProjectFacts({ stateDir: dir, project: projectName })
    } catch (error) {
      warn(`项目材料位置解析失败（${error?.message || String(error)}）⇒ 按未确认回报`)
    }
    return { stateDir: dir, facts }
  }

  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/hub/project-files`,
    handler: async (req, res) => {
      if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
      if (req.method && req.method !== 'GET') return writeJson(res, 405, { ok: false, error: '只接受 GET' })
      try {
        const url = new URL(req.url || '/', 'http://127.0.0.1')
        const name = url.searchParams.get('project') || ''
        writeJson(res, 200, listProjectFiles(projectEnv(name), name))
      } catch (error) {
        writeJson(res, 200, { ok: false, error: error?.message || String(error) })
      }
    },
  })

  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/hub/open-reveal`,
    handler: async (req, res) => {
      if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
      if (req.method !== 'POST') return writeJson(res, 405, { ok: false, error: '只接受 POST' })
      if (!guardWrite(req, res)) return
      let body = {}
      try {
        const parsed = await readBody(req)
        if (!parsed.ok) return rejectBody(res, parsed)
        body = parsed.body || {}
      } catch (error) {
        return writeJson(res, 400, { ok: false, error: error?.message || String(error) })
      }
      const target = resolveProjectFile(projectEnv(body.project), body.project, body.kind)
      if (!target.ok) return writeJson(res, 400, { ok: false, code: 'FILE_UNAVAILABLE', error: target.error })
      try {
        /* 2026-11-28（B6 补齐项3）：文件与目录分开处理——
             文件 ⇒ `explorer /select,<path>`：打开所在文件夹并选中该文件；
             目录 ⇒ `explorer <path>`：直接打开这个目录。
             （`/select` 对目录会变成"选中目录本身"，不是"打开它"，所以必须分开。） */
        if (process.platform === 'win32') {
          const args = target.kindOf === 'dir' ? [target.path] : [`/select,${target.path}`]
          spawn('explorer.exe', args, { detached: true, stdio: 'ignore' }).unref()
        } else {
          const dir = target.kindOf === 'dir' ? target.path : path.dirname(target.path)
          spawn('xdg-open', [dir], { detached: true, stdio: 'ignore' }).unref()
        }
        return writeJson(res, 200, { ok: true, path: target.path, label: target.label, kindOf: target.kindOf })
      } catch (error) {
        return writeJson(res, 500, { ok: false, error: `无法打开文件位置：${error?.message || String(error)}` })
      }
    },
  })

  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* keep disposing the rest */
      }
    }
  }
}
