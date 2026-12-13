/**
 * desk.js — **岗位台**（前端阶段的只读适配层）：给「我的任职 → 找到岗位 → 看详情 → 从正确会话执行操作」
 * 这一条路径提供数据面。
 *
 * 三条纪律（改动它之前先读一遍）：
 *   1. **会话侧不新开写入口**。`/desk/*` 一律只读：账本、项目根里的 PROJECT.md、岗位工作文件，
 *      外加「这个主体现在能做哪些动作」的**预判**。真正的提交仍然走会话里的九条命令
 *      （宿主注入调用主体、原语在事务内复核），或 B2 的本机维护入口。
 *      于是「浏览器提交的角色 / 所选会话」永远换不来权限。
 *      唯一的写例外是**总览详情弹窗**：`POST /hub/post` 由已登录的宿主用户办理，权限判定走
 *      `setDuty()` / `saveSegment()`（见 `hub-edit.js`），不是这里自己长出来的第二套规则。
 *   2. **详情复用 B1 的唯一读取路径**：`readPostContext`（`board({postId})`、`/context`、
 *      任后交付摘要用的是同一个函数）。这里只补三样前端需要、而读取结果里没有的东西：
 *      每个来源的内容摘要（保存前发现别人改过）、动作预判、以及「该在哪个会话里执行」。
 *   3. **http 路由只认本机**（Host 回环，与 `/state` `/health` 同一口径）。`sessionId` 是查询参数，
 *      它只表示「这个窗口现在指着哪条会话」，**不是**身份证明；动作预判按它算，提交时原语再算一遍。
 *
 * 为什么不把动作直接做成 POST：B7 已经判定「请求体里的身份不是身份」。一旦这里能写账本，
 * 浏览器提交一个 `sessionId` 就等于声明自己是谁。所以按钮的语义是**把命令送到那条会话里执行**，
 * 由宿主的命令处理器拿到真实调用主体。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

import { POST_ACTIONS, canManage } from '../../core/authority.js'
import { readPostContext } from '../../core/post-context.js'
import { LOCAL_ACTOR_ID, authorityOf, heldPostOf, readBook, resolvePost } from '../../core/posts.js'
import { stateRoot } from '../../core/shared.js'
import { packageSpaceDir } from './hub.js'
import { localOnly, writeJson } from './menu.js'
import { saveSegment, sectionDigestOf } from './desk-save.js'
import { TICKET_HEADER, claimTicket, deskAuthOf, deskConnectionOf, hostOwnerAdmission, liveAgentOf } from './desk-auth.js'
import { handleHubPostSave } from './hub-edit.js'
import { buildStateSnapshot } from './state.js'

const PREFIX = '/api/dsh-domain-bridge'

/** 本页只发的那个文件；`<home>/space/desk.html` 优先，包内 `space/desk.html` 顶上。 */
const DESK_FILE = 'desk.html'

/* ------------------------------------------------------------------ 工具 */

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

function readBody(file) {
  try {
    const buf = fs.readFileSync(file)
    return { ok: true, text: buf.toString('utf8'), bytes: buf.length, mtimeMs: fs.statSync(file).mtimeMs }
  } catch (error) {
    return { ok: false, error: (error && error.code) || String(error && error.message) }
  }
}

/**
 * 一个来源的「读版本」：内容摘要 + 修改时间。
 * 为什么要摘要而不是只留时间戳：时间只能说明「读的时候是几点」，不能说明「还是不是同一份内容」
 * （B1 评审修正第 2 条）。保存前拿它跟当前文件比一次，就能发现检查之前已经发生的修改。
 */
function sourceVersion(file) {
  if (!file) return null
  const read = readBody(file)
  if (!read.ok) return { path: file, exists: false, error: read.error }
  return {
    path: file,
    exists: true,
    sha256: crypto.createHash('sha256').update(read.text, 'utf8').digest('hex'),
    bytes: read.bytes,
    mtimeMs: Math.round(read.mtimeMs),
  }
}

function sectionVersion(title, section) {
  if (!section) return { title, present: false, sha256: null, empty: true, text: '' }
  const body = textOf(section.text)
  return {
    title,
    present: true,
    empty: section.empty === true || body === '',
    /* 正文随读版本一起给：前端要同屏显示「这一段是什么」和「我读到的是哪一版」，
       分成两次请求就会出现"显示的正文"和"摘要"来自不同时刻的裂缝。长文截断到 4000 字，
       需要全文请用来源路径（`/context` 也是这一份读取）。 */
    text: body.length > 4000 ? `${body.slice(0, 4000)}…` : body,
    truncated: body.length > 4000,
    sha256: crypto.createHash('sha256').update(`${title}\n${body}`, 'utf8').digest('hex'),
  }
}

/** 命令模板：界面照抄，不自己发明语法。
 *  2026-11-17（补证②）：**把读到的修订带进命令**。`--expected-revision` 是原语本来就支持的
 *  乐观锁，命令层现在也认它；页面看到的 `rev N` 会原样出现在命令里，不是"提交时再读一次"。 */
export function commandLines(postId, revision) {
  const rev = Number.isFinite(Number(revision)) ? Number(revision) : null
  const lock = rev === null ? ' --expected-revision <读到的版本>' : ` --expected-revision ${rev}`
  /* `--operation-id` 让"同一次操作的重试"沿用同一个操作号（原语据此只落盘一次）。 */
  const op = ' --operation-id <本次操作号>'
  return {
    status: '/status',
    context: `/context ${postId}`,
    claim: `/claim ${postId}${lock}${op}`,
    exit: `/exit ${postId}${lock}${op}`,
    exitOwn: `/exit${lock}${op}`,
    duty: `/duty ${postId} --note <职责正文>${lock}${op}`,
    handoffExisting: `/handoff ${postId} --to <接任会话id>${lock}${op}`,
    handoffNew: `/handoff ${postId} --to new --cwd <接任会话的工作目录>${lock}${op} [--title <标题>]`,
    terminate: `/terminate ${postId}${lock}${op}`,
    recoverSystem: `post-owner recover-system-post --post ${postId} --to <接任会话id>`,
  }
}

/**
 * 「这件事该在哪条会话里办」。
 *
 * 顺序：体系主岗 → 本机维护（B2：会话侧只剩「退出自己的」那一格）；
 * 否则体系主（`<项目>:system` 的现任）优先，其次本项目的项目主（`<项目>:main` 的现任）；
 * 都没有 ⇒ 没有可用会话（如实说，不退回"当前窗口"——那会把权限问题伪装成 UI 问题）。
 */
export function managerSessionOf(book, post) {
  if (!post) return { kind: 'none', sessionId: null, reason: 'no-post' }
  if (post.layer === 'system') {
    return {
      kind: 'cli',
      sessionId: null,
      reason: '体系主岗的换任/代认领只走本机维护（会话侧只能退出自己的任职）',
    }
  }
  const main = projectMainOf(book, post.project)
  if (main) return { kind: 'session', sessionId: main, reason: '项目主（本项目项目主岗现任）' }
  const system = systemMainOf(book, post.project)
  if (system) return { kind: 'session', sessionId: system, reason: '体系主（本项目体系主岗现任）' }
  return { kind: 'none', sessionId: null, reason: '账本里没有能管理这个岗位的会话（体系主岗空缺且项目主岗空缺）' }
}

/** 项目主岗（`<项目>:main`，layer=project）的现任会话；没有就 null。 */
export function projectMainOf(book, project) {
  const rows = Array.isArray(book && book.posts) ? book.posts : Object.values((book && book.posts) || {})
  const hit = rows.find(
    (row) =>
      row &&
      !row.terminatedAt &&
      textOf(row.layer) === 'project' &&
      textOf(row.project).toLowerCase() === textOf(project).toLowerCase() &&
      textOf(row.ownerSessionId),
  )
  return hit ? textOf(hit.ownerSessionId) : null
}

/** 体系主岗（`<项目>:system`，layer=system）的现任会话；没有就 null。 */
export function systemMainOf(book, project) {
  const rows = Array.isArray(book && book.posts) ? book.posts : Object.values((book && book.posts) || {})
  const hit = rows.find(
    (row) =>
      row &&
      !row.terminatedAt &&
      textOf(row.layer) === 'system' &&
      textOf(row.project).toLowerCase() === textOf(project).toLowerCase() &&
      textOf(row.ownerSessionId),
  )
  return hit ? textOf(hit.ownerSessionId) : null
}

/**
 * 动作预判。**只预判、不放宽**：每个格子都问 `canManage`（权限表的唯一落地处）或
 * 直接照原语的既有前置（空岗、已终结、进行中的交接窗口）。
 * 回执里带 `why`（为什么不行）与 `line`（要执行什么），界面照抄即可。
 */
export function actionsFor(book, post, actor) {
  const who = textOf(actor)
  const lines = commandLines(post.postId, post.revision)
  const authority = who ? authorityOf(book, who) : null
  const owner = textOf(post.ownerSessionId)
  const isOwner = who !== '' && owner === who
  const staffed = owner !== ''
  const terminated = Boolean(post.terminatedAt)
  const pending = post.pendingHandoff || null
  const pendingAlive = Boolean(pending) && (!pending.expiresAt || Date.parse(pending.expiresAt) > Date.now())
  const held = who ? heldPostOf(book, who) : null
  const holdsOther = Boolean(held && held.post && held.post.postId !== post.postId)
  const manager = managerSessionOf(book, post)

  const can = (action) => (authority ? canManage(authority, post, action, { actor: who }) : false)
  const out = (allowed, why, extra = {}) => ({ allowed, why: why || null, ...extra })

  const duty = can(POST_ACTIONS.SET_DUTY)
  const handoff = can(POST_ACTIONS.HANDOFF)
  const release = can(POST_ACTIONS.RELEASE)
  const terminate = can(POST_ACTIONS.TERMINATE)

  return {
    as: isOwner ? 'owner' : manager.sessionId && manager.sessionId === who ? 'manager' : can(POST_ACTIONS.HANDOFF) || duty ? 'manager' : 'none',
    context: out(!terminated, terminated ? `岗位 ${post.postId} 已终结，不再有分发中的工作正文` : null, { line: lines.context }),
    claim: (() => {
      if (terminated) return out(false, '岗位已终结（墓碑不再上岗）', { line: lines.claim })
      if (staffed) return out(false, `岗位现在由 ${owner} 任职（空岗才能认领）`, { line: lines.claim })
      if (pendingAlive) return out(false, `有进行中的交接（目标 ${textOf(pending.to) || '未记'}）⇒ 先等它完成或撤回`, { line: lines.claim })
      if (holdsOther) return out(false, `这条会话已经持有 ${held.post.postId}（一个会话最多一个岗位）`, { line: lines.claim })
      if (post.layer === 'system') {
        return out(false, '体系主岗的首次建制/恢复属本机维护：用 `post-owner recover-system-post`（或 CLI `claim`）', {
          line: lines.claim,
          cli: lines.recoverSystem,
          runIn: { kind: 'cli' },
        })
      }
      return out(true, null, { line: lines.claim, runIn: { kind: 'session', sessionId: who } })
    })(),
    exit: (() => {
      if (!isOwner) {
        return release
          ? out(true, null, { line: lines.exit, runIn: { kind: 'session', sessionId: who || manager.sessionId } })
          : out(false, '只有本人能退出自己的任职（代退出需要体系主或本项目项目主）', { line: lines.exit })
      }
      return out(true, null, { line: lines.exitOwn, runIn: { kind: 'session', sessionId: who } })
    })(),
    handoff: (() => {
      if (terminated) return out(false, '岗位已终结（墓碑不再换人）', { line: lines.handoffExisting })
      if (!staffed) return out(false, '空岗请用 `/claim` 上岗，不走换任', { line: lines.handoffExisting })
      if (!handoff) {
        return out(false, '换任需要体系主或本项目项目主；你自己的岗也能交给指定会话', {
          line: lines.handoffExisting,
          runIn: manager.kind === 'session' ? { kind: 'session', sessionId: manager.sessionId, why: manager.reason } : { kind: manager.kind },
        })
      }
      return out(true, null, {
        line: lines.handoffExisting,
        lineNew: lines.handoffNew,
        runIn: { kind: 'session', sessionId: who || manager.sessionId },
      })
    })(),
    duty: (() => {
      if (terminated) return out(false, '岗位已终结（不再维护职责）', { line: lines.duty })
      if (!duty) {
        return out(false, '维护职责需要体系主或本项目项目主（现任只能提修订建议）', {
          line: lines.duty,
          runIn: manager.kind === 'session' ? { kind: 'session', sessionId: manager.sessionId, why: manager.reason } : { kind: manager.kind },
        })
      }
      return out(true, null, {
        line: lines.duty,
        expectedRevision: post.revision,
        runIn: { kind: 'session', sessionId: who || manager.sessionId },
      })
    })(),
    terminate: (() => {
      if (terminated) return out(false, '岗位已终结', { line: lines.terminate })
      if (staffed) return out(false, '岗位还有人：先交接或退出，才能终结', { line: lines.terminate })
      if (!terminate) return out(false, '终结需要体系主或本项目项目主', { line: lines.terminate })
      return out(true, null, { line: lines.terminate, runIn: { kind: 'session', sessionId: who || manager.sessionId } })
    })(),
    manager,
  }
}

/* ------------------------------------------------------------------ 数据面 */

function postRow(book, post) {
  return {
    postId: post.postId,
    name: textOf(post.name),
    project: textOf(post.project),
    layer: textOf(post.layer),
    revision: post.revision,
    ownerSessionId: textOf(post.ownerSessionId) || null,
    state: textOf(post.ownerSessionId) ? 'staffed' : 'vacant',
    terminated: Boolean(post.terminatedAt),
    terminatedAt: post.terminatedAt || null,
    note: '',
    since: post.since || null,
    pendingHandoff: post.pendingHandoff || null,
  }
}

function bookOf(deps) {
  const dir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
  if (!dir) return { ok: false, error: 'stateDir-unconfigured' }
  const read = readBook(dir)
  return { ok: read && read.ok === true, book: read && read.book ? read.book : null, error: read && read.error }
}

function rowsOf(book) {
  const rows = book && book.posts ? book.posts : []
  return Array.isArray(rows) ? rows : Object.values(rows)
}

/**
 * 「我的任职」这一屏的数据：概况沿用 `/state` 的同一份投影（`buildStateSnapshot`），
 * 另外按所选会话算「我是谁 / 我持有哪些岗 / 每个岗现在能做什么」。
 */
export function buildDeskMe(ctx, deps, options = {}) {
  const sessionId = textOf(options.sessionId)
  const bookRead = bookOf(deps)
  if (!bookRead.ok) {
    return { ok: false, code: 'LEDGER_CORRUPTED', message: `读不到账本：${bookRead.error || 'unknown'}` }
  }
  const book = bookRead.book
  let overview = null
  try {
    const snapshot = buildStateSnapshot(ctx, deps, {})
    overview = {
      generatedAt: snapshot.generatedAt,
      posts: snapshot.posts || [],
      postsCounts: snapshot.postsCounts || null,
      totals: snapshot.totals || null,
      warnings: snapshot.warnings || [],
    }
  } catch (error) {
    overview = { error: (error && error.message) || String(error), posts: [], postsCounts: null, warnings: [] }
  }

  const authority = sessionId ? authorityOf(book, sessionId) : null
  const held = sessionId ? heldPostOf(book, sessionId) : null
  const rows = rowsOf(book).map((post) => ({
    ...postRow(book, post),
    actions: actionsFor(book, post, sessionId),
  }))
  const holdings = rows.filter((row) => row.ownerSessionId && row.ownerSessionId === sessionId)

  return {
    ok: true,
    at: new Date().toISOString(),
    sessionId: sessionId || null,
    identity: {
      source: 'host-injected session id（窗口所选会话）',
      note: '这不是身份证明：动作预判按它算，提交时由宿主命令主体与原语再判一遍',
    },
    me: {
      holdings: holdings.map((row) => ({
        postId: row.postId,
        name: row.name,
        project: row.project,
        layer: row.layer,
        revision: row.revision,
        since: row.since,
      })),
      heldPostId: held && held.post ? held.post.postId : null,
      conflicts: held && Array.isArray(held.conflicts) ? held.conflicts.map((row) => row.postId) : [],
      authority: authority
        ? {
            layer: textOf(authority.layer),
            project: textOf(authority.project) || null,
            postId: textOf(authority.postId) || null,
            name: textOf(authority.name) || null,
          }
        : null,
    },
    posts: rows,
    overview,
  }
}

/**
 * **读取主体从哪来**（2026-11-17 晚 V30 收口）。
 *
 * 页面能做的只有一件事：说"我这个窗口指着哪条会话"。**它不是授权依据。**
 * 真正的授权只有一条路——让宿主**自己**在一条可信执行上下文里跑读：
 *
 *   ① 取 `ctx.agents.get(sessionId)`：返回的是宿主创建并登记的 **活 Agent**（活会话表），
 *      网页拿不到、也伪造不出这样一个对象；
 *   ② 用 `ctx.tools.execute({ agent, calls:[board({postId})] })` 把读**交给这个 Agent 执行**，
 *      工具里的 `exec.agent.id` 由宿主注入 ⇒ 权限判定（现任 / 体系主 / 同项目项目主）
 *      发生在宿主侧，和会话里敲 `/context` 是同一条路；
 *   ③ 请求里的 `sessionId` 只用来指"哪条会话的视角"，拿不到活 Agent 就**不读正文**，
 *      页面退回只显示概况 + `/context` 指引（见 `TRUSTED_CONTEXT_REQUIRED`）。
 *
 * 存档目录仍然有用，但只用来解释"这条会话存在但没活着"，**不参与授权**。
 */
function sessionStoreHas(sessionId) {
  const home = textOf(process.env.DSH_HOME)
  if (!home || !sessionId) return false
  const root = path.join(home, 'sessions')
  let buckets = []
  try {
    buckets = fs.readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch {
    return false
  }
  for (const bucket of buckets) {
    const dir = path.join(root, bucket.name, sessionId)
    try {
      if (fs.statSync(dir).isDirectory()) return true
    } catch {
      /* 继续找下一个桶 */
    }
  }
  return false
}

export function resolveReadSubject(ctx, sessionId, agentOverride) {
  const id = textOf(sessionId)
  if (!id) {
    return { ok: false, code: 'SUBJECT_REQUIRED', message: '没有给会话 id：页面读取必须说明"是哪条会话在看"，否则不判权限也不返回正文' }
  }
  const agent = agentOverride || liveAgentOf(ctx, id)
  if (agent) {
    return { ok: true, sessionId: id, live: true, agent, boundBy: 'agents.get（宿主活会话表，可作执行主体）' }
  }
  if (sessionStoreHas(id)) {
    return {
      ok: false,
      code: 'TRUSTED_CONTEXT_REQUIRED',
      sessionId: id,
      live: false,
      boundBy: 'sessions 存档目录（会话存在但没活着 ⇒ 没有可信执行上下文）',
      message:
        `会话 ${id} 存在但当前没有活着的执行上下文（宿主活会话表里没有它）⇒ ` +
        '页面不能替它读正文。请在这条会话里执行 `/context <岗位>` 或调用 board({postId})，或先把它打开。',
      guidance: ['/context <岗位>', 'board({ postId })', '先在侧栏切到该会话，再刷新岗位台'],
    }
  }
  return {
    ok: false,
    code: 'SUBJECT_UNKNOWN',
    message: `会话 ${id} 不在宿主的活会话表里，也没有会话存档 ⇒ 不是本机真实会话，拒绝按它读取正文`,
  }
}

/** 取一条**活** Agent（宿主创建并登记的执行上下文）。拿不到就是拿不到，不退化成字符串。
 *  V31：实现移进 `desk-auth.js`（读、写两条路共用同一个门），这里不再自己定义一份。 */

/**
 * **宿主执行器的调用必须有上限**（V32）。
 *
 * V31 的真实桌面保存出现过「页面一直停在提交中」：同一条路由用 Node 直连 10 毫秒就回，
 * 说明 HTTP 这层没问题，卡的是 `tools.execute(...)` 把请求交给了那条会话的执行器之后**再也不回**。
 * 一条 HTTP 请求只要没有上限地等执行器，浏览器那一侧就永远拿不到结果，后面的轮询也会被堵住。
 * 所以这里统一包一层：拿不到回执就按"这次没有结果"如实回一句话，页面据此提示"先刷新看落盘没有"。
 * 上限之内仍按正常回执走；超时**不代表没写**（执行器可能还在跑），所以文案不能说"没写"。
 */
const TOOL_WAIT_MS = 8000

async function executeToolBounded(tools, input, timeoutMs) {
  const ms = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : TOOL_WAIT_MS
  let timer = null
  const expired = new Promise((resolve) => {
    timer = setTimeout(() => resolve({ __deskTimeout: true, waitedMs: ms }), ms)
    /* 故意 **不 unref**：这枚定时器是"请求一定会结束"的唯一保证；
       unref 掉以后进程里要是没有别的活句柄，await 就永远不会再有结果（真机上被监听口掩盖，测试里立刻现形）。 */
  })
  try {
    return await Promise.race([tools.execute(input), expired])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

/** 工具批次的回执里把 tool 的 payload 掏出来（不同的 executor 形状略有差别，这里容错）。 */
function payloadOfBatch(batch) {
  const first = batch && Array.isArray(batch.results) ? batch.results[0] : null
  if (!first) return null
  const candidates = [first.value, first.result && first.result.value, first.result, first]
  for (const candidate of candidates) {
    if (candidate && typeof candidate === 'object' && Object.prototype.hasOwnProperty.call(candidate, 'ok')) {
      return candidate
    }
  }
  return null
}

/**
 * **在宿主可信执行上下文里读一条岗位**（V30 收口的主路径）。
 *
 * 走的是 `tools.execute({ agent, calls:[board({postId})] })`：和会话里调 `board({postId})`
 * 完全同一条执行链（同一个 executor、同一个 `exec.agent.id`、同一份账本判权）。
 * 拿不到活 Agent ⇒ 不读正文，回 `TRUSTED_CONTEXT_REQUIRED` 让页面退回概况。
 */
export async function readPostInTrustedContext(ctx, postId, sessionId, agentOverride, waitMs) {
  const subject = resolveReadSubject(ctx, sessionId, agentOverride)
  if (subject.ok !== true) return { ok: false, subject }
  const tools = (() => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get('tools') : null
    } catch {
      return null
    }
  })()
  if (!tools || typeof tools.execute !== 'function') {
    return {
      ok: false,
      subject: { ...subject, agent: undefined },
      code: 'TRUSTED_CONTEXT_UNAVAILABLE',
      message: '宿主没有提供工具执行器（ctx.tools.execute）⇒ 页面读不到正文；请在该会话里用 /context 或 board({postId}) 打开详情。',
      guidance: ['/context <岗位>', 'board({ postId })'],
    }
  }
  let batch = null
  try {
    batch = await executeToolBounded(tools, {
      agent: subject.agent,
      calls: [
        {
          type: 'tool-call',
          id: `desk-read-${Date.now().toString(36)}`,
          name: 'board',
          arguments: JSON.stringify({ postId }),
        },
      ],
      signal: new AbortController().signal,
    }, waitMs)
  } catch (error) {
    return {
      ok: false,
      subject: { ...subject, agent: undefined },
      code: 'TRUSTED_READ_FAILED',
      message: `在可信上下文里执行 board({postId}) 失败：${(error && error.message) || String(error)}`,
      guidance: ['/context <岗位>'],
    }
  }
  if (batch && batch.__deskTimeout === true) {
    return {
      ok: false,
      subject: { ...subject, agent: undefined },
      code: 'TRUSTED_EXECUTOR_TIMEOUT',
      message:
        `宿主执行器 ${Math.round(batch.waitedMs / 1000)} 秒没有回执（这条会话的工具批次没跑完）⇒ 这次没读到正文；` +
        '不等于岗位有问题，刷新一次再看，或在这条会话里直接 board({postId})。',
      guidance: ['刷新岗位台', 'board({ postId })', '/context <岗位>'],
    }
  }
  const payload = payloadOfBatch(batch)
  if (!payload) {
    return {
      ok: false,
      subject: { ...subject, agent: undefined },
      code: 'TRUSTED_READ_FAILED',
      message: '宿主执行 board({postId}) 没有返回可识别的回执',
      guidance: ['/context <岗位>'],
    }
  }
  const context = payload.detail && payload.detail.context ? payload.detail.context : null
  return {
    ok: payload.ok === true,
    code: payload.code || null,
    message: payload.message || null,
    subject: {
      sessionId: subject.sessionId,
      live: true,
      boundBy: 'agents.get + tools.execute(board)',
      agentId: textOf(subject.agent && subject.agent.id) || subject.sessionId,
      executedAs: textOf(context && context.as && context.as.sessionId) || null,
      role: context && context.as ? context.as.role || null : null,
    },
    context,
  }
}

/**
 * 岗位工作文件里的**全部章节**（`## 标题` 约定，与 `post-context.js` 的 `splitSections` 同一条规矩）。
 *
 * 为什么要多这一步：契约规定的三段是「本岗长期目标 / 短期任务」（+ 职责、项目共同目标），
 * 但真机上**验收结论是写在「验收标准」里的**。只显示契约三段，等于把最终结论藏在界面看不到的地方
 * （2026-11-17 补证③ 实测：项目主写了验收、页面却看不到）。
 */
function workSectionsOf(file) {
  if (!file) return {}
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    return {}
  }
  const out = {}
  let current = null
  for (const line of text.split(/\r?\n/)) {
    const hit = /^##\s+(.+?)\s*$/.exec(line)
    if (hit) {
      current = hit[1]
      out[current] = []
      continue
    }
    if (current) out[current].push(line)
  }
  const shaped = {}
  for (const [title, lines] of Object.entries(out)) {
    const body = lines.join('\n').trim()
    shaped[title] = {
      title,
      text: body.length > 4000 ? `${body.slice(0, 4000)}…` : body,
      empty: body === '',
      /* 与受控写入点同一份算法（`sectionDigestOf`）：页面拿这个值去提交，写入点据此比版本。 */
      sha256: sectionDigestOf(title, body),
    }
  }
  return shaped
}

/**
 * 一个岗位的详情：正文复用 `readPostContext`（B1 唯一读取路径），
 * 补上三个来源的读版本 + 动作预判 + 该去哪个会话。
 *
 * `options.context` 给了就用它当**唯一正文来源**（那是渲染前已经由宿主可信上下文授权过的一份）；
 * 只有测试/内部调用才会不带它、自己按 `options.sessionId` 读一次（这条老路仍要求活会话）。
 */
export function buildDeskPost(ctx, deps, options = {}) {
  const postId = textOf(options.postId)
  const sessionId = textOf(options.sessionId)
  const dir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
  if (!postId) return { ok: false, code: 'POST_NOT_FOUND', message: '没有给 postId，读不了岗位正文' }
  if (!dir) return { ok: false, code: 'LEDGER_CORRUPTED', message: 'stateDir 未配置，读不到账本' }
  const authorized = options.context && typeof options.context === 'object' ? options.context : null
  const subject = options.subject || resolveReadSubject(ctx, sessionId)
  if (!authorized && subject.ok !== true) {
    return {
      ok: false,
      code: subject.code,
      message: subject.message,
      guidance: subject.guidance || null,
      sessionId: sessionId || null,
      postId,
    }
  }
  const bookRead = bookOf(deps)
  if (!bookRead.ok) return { ok: false, code: 'LEDGER_CORRUPTED', message: `读不到账本：${bookRead.error || 'unknown'}` }

  const context = authorized || readPostContext({ stateDir: dir, postId, actorSessionId: sessionId })
  if (context && context.ok === false) {
    return {
      ok: false,
      code: context.code || 'READ_FAILED',
      message: context.message,
      detail: context.detail || null,
      sessionId: sessionId || null,
      postId,
      subject,
    }
  }

  const found = resolvePost(bookRead.book, { postId: context.postId || postId })
  const post = found && found.post ? found.post : null
  if (!post) return { ok: false, code: 'POST_NOT_FOUND', message: `账本里没有 ${postId}` }

  const lines = commandLines(post.postId, post.revision)
  const dutySection = {
    title: '岗位职责',
    source: 'posts.json#post.note',
    present: textOf(context.duty && context.duty.text) !== '',
    empty: Boolean(context.duty && context.duty.empty),
    text: textOf(context.duty && context.duty.text),
    version: { sha256: crypto.createHash('sha256').update(textOf(context.duty && context.duty.text), 'utf8').digest('hex') },
  }
  const projectFile = context.project && context.project.projectFile ? context.project.projectFile : null
  const workFile = context.own && context.own.path ? context.own.path : null

  const projectSections = {}
  const projectSectionsSource = (context.project && context.project.sections) || {}
  for (const title of Object.keys(projectSectionsSource)) {
    projectSections[title] = sectionVersion(title, projectSectionsSource[title])
  }
  const legacySections = {}
  for (const title of Object.keys((context.project && context.project.legacy) || {})) {
    legacySections[title] = sectionVersion(title, context.project.legacy[title])
  }

  const workStatus = textOf(context.own && context.own.status) || 'missing'
  return {
    ok: true,
    at: new Date().toISOString(),
    sessionId: sessionId || null,
    /* 这条读取被什么绑定：活会话表 / 会话存档；权限仍只看账本。 */
    subject,
    /* V31：这次读取的**授权链**（宿主承认的连接 + 会话授权票 + 活 Agent），由路由传入。 */
    auth: options.auth || null,
    readAt: { revision: post.revision },
    post: {
      postId: post.postId,
      name: textOf(post.name),
      project: textOf(post.project),
      layer: textOf(post.layer),
      revision: post.revision,
      ownerSessionId: textOf(post.ownerSessionId) || null,
      state: textOf(post.ownerSessionId) ? 'staffed' : 'vacant',
      terminated: Boolean(post.terminatedAt),
      note: textOf(post.note),
      since: post.since || null,
      pendingHandoff: post.pendingHandoff || null,
    },
    /* 三段内容 + 项目共同目标：**分开**给，各自带来源与读版本。
       「缺文件（未知）」和「明确的暂无任务（已知空闲）」是两件事，界面必须分开展示。 */
    segments: {
      duty: dutySection,
      project: {
        name: textOf(context.project && context.project.name),
        root: context.project && context.project.root ? context.project.root : null,
        rootSource: textOf(context.project && context.project.rootSource) || 'none',
        file: projectFile,
        exists: Boolean(context.project && context.project.projectFileExists),
        sections: projectSections,
        legacy: legacySections,
        version: sourceVersion(projectFile),
        gaps: (context.project && context.project.gaps) || [],
      },
      own: {
        relPath: textOf(context.own && context.own.relPath) || null,
        path: workFile,
        status: workStatus,
        header: context.own && context.own.header ? context.own.header : null,
        longTerm: sectionVersion('本岗长期目标', context.own && context.own.longTerm),
        shortTasks: sectionVersion('短期任务', context.own && context.own.shortTasks),
        /* 契约三段之外**文件里真实存在的其它章节**（例如「验收标准」「当前状态」）：
           只读展示，让"验收结论写在哪"在界面上一眼看得见。 */
        others: workSectionsOf(workFile),
        version: sourceVersion(workFile),
        gaps: (context.own && context.own.gaps) || [],
      },
    },
    actions: actionsFor(bookRead.book, post, sessionId),
    /* 「这一段该在哪条会话里保存」。
       · 职责走岗位事务（`/duty`）⇒ 有 `set-duty` 权限的那条会话；
       · 本岗长期目标/短期任务在岗位工作文件里 ⇒ **现任**编辑自己的记录（没有现任才退到管理者）；
       · 项目共同目标在 PROJECT.md 里 ⇒ 项目主（项目管理写入口），没有项目主才退到体系主。 */
    targets: {
      duty: (() => {
        const acts = actionsFor(bookRead.book, post, sessionId)
        if (acts.duty.allowed) return { kind: 'session', sessionId: sessionId, why: '本窗口有维护职责的权限' }
        const manager = acts.manager
        return manager.kind === 'session'
          ? { kind: 'session', sessionId: manager.sessionId, why: manager.reason }
          : { kind: manager.kind, sessionId: null, why: manager.reason }
      })(),
      workFile: (() => {
        const owner = textOf(post.ownerSessionId)
        if (owner) return { kind: 'session', sessionId: owner, why: '本岗现任（岗位工作文件由现任维护）' }
        return { kind: 'none', sessionId: null, why: '空岗：没有现任能维护岗位工作文件，先 `/claim` 上岗' }
      })(),
      projectGoals: (() => {
        const main = projectMainOf(bookRead.book, post.project)
        if (main) return { kind: 'session', sessionId: main, why: '本项目项目主（PROJECT.md 由项目管理入口维护）' }
        const system = systemMainOf(bookRead.book, post.project)
        if (system) return { kind: 'session', sessionId: system, why: '体系主（本项目暂时没有项目主）' }
        return { kind: 'none', sessionId: null, why: '本项目没有项目主岗也没有体系主岗：先补一个管理入口' }
      })(),
      handoff: (() => {
        const manager = managerSessionOf(bookRead.book, post)
        return manager.kind === 'session'
          ? { kind: 'session', sessionId: manager.sessionId, why: manager.reason }
          : { kind: manager.kind, sessionId: null, why: manager.reason }
      })(),
    },
    summary: textOf(context.summary),
    gaps: context.gaps || [],
    commands: lines,
    /* 可编辑范围：界面据此决定「这一段是不是能让当前窗口改」。
       它不是授权——每一段的真正写入都在会话里由命令/工具的权限表裁决。 */
    editable: {
      duty: canManage(authorityOf(bookRead.book, sessionId), post, POST_ACTIONS.SET_DUTY, { actor: sessionId }),
      projectGoals: (() => {
        const authority = sessionId ? authorityOf(bookRead.book, sessionId) : null
        if (!authority) return false
        if (authority.layer === 'system') return true
        return (
          authority.layer === 'project' &&
          textOf(authority.project).toLowerCase() === textOf(post.project).toLowerCase()
        )
      })(),
      workFile: (() => {
        const owner = textOf(post.ownerSessionId)
        if (owner && owner === sessionId) return true
        const authority = sessionId ? authorityOf(bookRead.book, sessionId) : null
        if (!authority) return false
        if (authority.layer === 'system') return true
        return (
          authority.layer === 'project' &&
          textOf(authority.project).toLowerCase() === textOf(post.project).toLowerCase()
        )
      })(),
    },
  }
}

/* ------------------------------------------------------------------ 路由 */

/** 页面：`<home>/space/desk.html` 优先，包内 `space/desk.html` 顶上；都缺就回诚实的空态。 */
function deskHtml(config) {
  const home = textOf(config && config.home)
  const candidates = []
  if (home) candidates.push(path.join(home, 'space', DESK_FILE))
  const bundled = packageSpaceDir()
  if (bundled) candidates.push(path.join(bundled, DESK_FILE))
  for (const file of candidates) {
    try {
      const body = fs.readFileSync(file)
      return { ok: true, body, file }
    } catch {
      /* 下一个候选 */
    }
  }
  return { ok: false, body: null, file: null, tried: candidates }
}

function missingDeskHtml(tried) {
  const where = tried.length ? tried.map((file) => file.replace(/[<&]/g, '')).join('<br>') : '（没有可用目录）'
  return [
    '<!doctype html><meta charset="utf-8"><title>岗位台 · 未部署</title>',
    '<style>body{font:14px/1.7 "Microsoft YaHei UI","Segoe UI",system-ui;margin:0;background:#141416;color:#d9dfe2;',
    'display:flex;min-height:100vh;align-items:center;justify-content:center}main{max-width:660px;padding:30px 26px;',
    'background:#1b1d1f;border:1px solid rgba(255,255,255,.06);border-radius:16px}code{background:rgba(255,255,255,.06);',
    'padding:1px 5px;border-radius:4px;font:12.5px ui-monospace,Consolas,monospace}h1{font-size:17px;margin:0 0 10px}',
    'p{margin:8px 0;color:#9aa5aa}</style>',
    '<main><h1>岗位台还没部署</h1>',
    '<p>插件只负责发页面，文件本体在下面这些位置（都没找到）：</p>',
    `<p><code>${where}</code></p>`,
    '<p>数据面已就绪：<code>/api/dsh-domain-bridge/desk/me</code> 与 <code>/desk/post</code>。</p>',
    '</main>',
  ].join('')
}

function queryOf(req) {
  try {
    const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
    return url.searchParams
  } catch {
    return new URLSearchParams()
  }
}

/**
 * 把绝对路径收成「项目内相对路径」（需要分组时才用绝对路径）：
 * 页面给人看的材料位置不需要整条盘符路径，长路径还会把布局撑坏。
 */
function relToProject(context, file) {
  const path1 = textOf(file)
  if (!path1) return null
  const root = textOf(context && context.project && context.project.root)
  if (!root) return path1
  const rel = path.relative(root, path1)
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : path1
}

/**
 * 总览详情弹窗的**更多信息**（2026-11-24：岗位台与总览收敛）。
 *
 * 岗位台里对人有用的东西其实不是额外的后端接口，而是它已经拿到的这几样：
 *   · 这个岗是谁（层 / 项目 / 现任 / 版本 / 进行中的交接）；
 *   · 它平时怎么被任命（`actionsFor()` 的预判：哪一格可执行、该去哪条会话、要发什么命令）；
 *   · 它的材料在哪儿（账本职责、PROJECT.md、`progress/<hex>.md`，以及文件是否有效）；
 *   · 缺什么（`readPostContext` 的 gaps）——"文件还没建"和"明确暂无"是两回事，必须分开说。
 * 所以这里只做**投影**：内容全部来自上面那一个读取路径与权限表，不新增接口、不猜字段。
 *
 * 「安全补齐」只给一种动作：岗位工作文件**还不存在**且项目根已确认时，可以由现任/管理者
 * 用 `desk_save_segment` 建文件（`createMissing`）——那就是四段编辑里"本岗长期目标"的保存路径，
 * 页面不另开一个入口。文件头不符（invalid）、项目根未知等情况一律只说明原因，不给按钮。
 */
export function buildHubPostInfo(detail, post, targets) {
  const own = detail.own || {}
  const workStatus = textOf(own.status) || 'missing'
  const canCreate = workStatus === 'missing' && Boolean(textOf(own.path))
  const gaps = Array.isArray(detail.gaps) ? detail.gaps : []
  /* 本岗任职/交接留痕：账本里每条原语都会往 `history` 追一条（claim / handoff / release / terminate / 撤回）。
     只投影最近 12 条，按时间倒序——这是"这个岗发生过什么"，不是会话记录。 */
  const history = (Array.isArray(post && post.history) ? post.history : [])
    .filter((step) => step && typeof step === 'object')
    .slice(-12)
    .reverse()
    .map((step) => ({
      at: textOf(step.at) || null,
      reason: textOf(step.reason) || null,
      from: textOf(step.from) || null,
      to: textOf(step.to) || null,
      sessionId: textOf(step.sessionId) || null,
      operationId: textOf(step.operationId) || null,
    }))
  return {
    layer: textOf(post && post.layer) || null,
    layerWord: post ? ({ system: '体系', project: '项目', domain: '普通' }[post.layer] || post.layer) : null,
    project: textOf(post && post.project) || null,
    state: textOf(post && post.ownerSessionId) ? 'staffed' : 'vacant',
    ownerSessionId: textOf(post && post.ownerSessionId) || null,
    since: (post && post.since) || null,
    createdAt: (post && post.createdAt) || null,
    createdBy: textOf(post && post.createdBy) || null,
    revision: post ? post.revision : detail.revision,
    pendingHandoff: (post && post.pendingHandoff) || null,
    jobs: {
      duty: targets && targets.duty ? targets.duty : null,
      workFile: targets && targets.workFile ? targets.workFile : null,
      projectGoals: targets && targets.projectGoals ? targets.projectGoals : null,
    },
    files: {
      work: {
        relPath: textOf(own.relPath) || null,
        /* 只给相对路径：整条盘符路径既不必要，也会把详情布局撑坏（2026-11-24 浏览器验收）。 */
        path: relToProject(detail, own.path),
        status: workStatus,
        canCreate,
        why:
          workStatus === 'invalid'
            ? '岗位工作文件读不动（文件头不符或不属于这个岗位）：不改它，先按文件头核对归属。'
            : workStatus === 'missing' && !textOf(own.path)
              ? '项目根还没确认，定位不到岗位工作文件（不猜路径）：先在项目里确认材料根。'
              : workStatus === 'missing'
                ? '岗位工作文件还没建立（缺文件 ≠ 暂无任务）：保存「本岗长期目标」或「短期任务」时会按契约补建。'
                : null,
      },
      project: {
        path: relToProject(detail, detail.project && detail.project.projectFile),
        exists: Boolean(detail.project && detail.project.projectFileExists),
      },
    },
    /* 缺项来自 B1 的唯一读取路径；**去掉 path**：读侧用的是绝对路径，页面只需要人话原因。
       （要给路径的地方已经由 files / materials 以相对位置给出。） */
    gaps: gaps.map((gap) => ({ code: gap && gap.code ? String(gap.code) : null, message: gap && gap.message ? String(gap.message) : null })),
    history,
    commandLines: post ? commandLines(post.postId, post.revision) : null,
    /* 材料三处的相对位置（页面照抄显示，不拼绝对路径）。 */
    materials: {
      duty: 'posts.json#post.note',
      projectGoal: `${relToProject(detail, detail.project && detail.project.projectFile) || 'PROJECT.md'}#项目共同目标`,
      longTerm: `${textOf(own.relPath) || 'progress/'}#本岗长期目标`,
      shortTasks: `${textOf(own.relPath) || 'progress/'}#短期任务`,
    },
  }
}

/** 空内容的 sha256：文件还不存在时，页面读到的“版本”就是它（保存时按同一个值校验）。 */
const EMPTY_FILE_SHA = crypto.createHash('sha256').update('', 'utf8').digest('hex')

/** 整份文件的摘要（读不到 ⇒ null，不编一个假值）。 */
function fileDigest(file) {
  if (!file) return null
  try {
    return crypto.createHash('sha256').update(fs.readFileSync(file, 'utf8'), 'utf8').digest('hex')
  } catch {
    return null
  }
}

/**
 * 总览详情弹窗的四段正文 + **各自的读版本** + 这一段在页面上能不能改。
 *
 * 为什么把读版本一起给：保存时页面必须把「我读到的是哪一版」原样带回，
 * 否则 `saveSegment()` / `setDuty()` 的乐观锁就没有基线，冲突也就发现不了。
 *
 * `editable` **不是授权**，只是「这个页面有没有可提交的基线」：
 *   · 职责 → 总带岗位版本（真正的判定在 `setDuty()`）；
 *   · 项目共同目标 → 需要 PROJECT.md 已定位且可读（还没有就如实说“改不了”，不猜路径）；
 *   · 本岗两段 → 工作文件有效、或**还不存在**（允许按契约新建，用于空岗补填）；
 *     文件头属于别的岗位（`invalid`）时一律不给改——那是别人的工作记录。
 * 正文超过 4000 字时只读展示：编辑框里的截断文本写回去会吃内容。
 */
export function buildHubPostSections(detail) {
  const projectFile = detail.project && detail.project.projectFile ? detail.project.projectFile : null
  const projectExists = Boolean(detail.project && detail.project.projectFileExists)
  const projectFileSha = projectExists ? fileDigest(projectFile) : null
  const workFile = detail.own && detail.own.path ? detail.own.path : null
  const workStatus = textOf(detail.own && detail.own.status) || 'missing'
  const workFileSha = workStatus === 'present' ? fileDigest(workFile) : workFile ? EMPTY_FILE_SHA : null

  /* 职责是账本字段：空正文就是“没写”，与“写了但内容是空的”不作区分（与 `/hub/post` 老语义一致）。 */
  const dutyText = textOf(detail.duty && detail.duty.text)
  const duty = sectionVersion('岗位职责', dutyText === '' ? null : { text: dutyText, empty: false })
  const projectGoal = sectionVersion('项目共同目标', detail.project && detail.project.sections ? detail.project.sections['项目共同目标'] : null)
  const longTerm = sectionVersion('本岗长期目标', detail.own && detail.own.longTerm)
  const shortTasks = sectionVersion('短期任务', detail.own && detail.own.shortTasks)

  const row = (key, label, source, section, base, editable, why) => ({
    key,
    label,
    source,
    present: section.present !== false,
    empty: section.empty === true,
    text: section.text || '',
    truncated: section.truncated === true,
    editable: editable === true && section.truncated !== true,
    why: section.truncated === true ? '正文超过 4000 字：这个框只显示前 4000 字，写回去会吃掉后面的内容 ⇒ 请在岗位台或文件里改' : why || null,
    base,
  })

  const workWhy =
    workStatus === 'invalid'
      ? '本岗工作文件读不动（文件头不符或不是这个岗位的）：不改它'
      : !workFile
        ? '项目根还没确认，定位不到本岗工作文件（不猜路径）'
        : null
  return [
    row('duty', '岗位职责', 'posts.json#post.note', duty, { revision: detail.revision }, true, null),
    row(
      'projectGoal',
      '项目共同目标',
      `${projectFile || 'PROJECT.md'}#项目共同目标`,
      projectGoal,
      { fileSha256: projectFileSha, sectionSha256: projectGoal.sha256, fileExists: projectExists },
      Boolean(projectFileSha),
      projectFileSha ? null : '项目共同目标文件还没定位到或读不到（先确认项目根与 PROJECT.md 的位置）',
    ),
    row(
      'longTerm',
      '本岗长期目标',
      `${(detail.own && detail.own.relPath) || 'progress/'}#本岗长期目标`,
      longTerm,
      { fileSha256: workFileSha, sectionSha256: longTerm.sha256, fileExists: workStatus === 'present' },
      Boolean(workFile) && workStatus !== 'invalid',
      workWhy,
    ),
    row(
      'shortTasks',
      '短期任务',
      `${(detail.own && detail.own.relPath) || 'progress/'}#短期任务`,
      shortTasks,
      { fileSha256: workFileSha, sectionSha256: shortTasks.sha256, fileExists: workStatus === 'present' },
      Boolean(workFile) && workStatus !== 'invalid',
      workWhy,
    ),
  ]
}

export function deskRouteDefs(deps) {
  const config = (deps && deps.config) || {}
  return [
    {
      kind: 'exact',
      path: `${PREFIX}/hub/post`,
      handler: async (req, res, peer) => {
        if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
        const method = String(req.method || 'GET').toUpperCase()
        /* 同一个地址两种方法：GET = 读详情（只读），POST = 保存详情弹窗里的一段。
           写分支过 `/hub/manage` 同一把门，权限与写入规则仍在原语里（见 `hub-edit.js`）。 */
        if (method === 'POST') return handleHubPostSave(deps.ctx, deps, req, res, peer)
        if (method !== 'GET') {
          return writeJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED' })
        }
        const admission = hostOwnerAdmission(deps.ctx, req, peer)
        if (!admission.ok) return writeJson(res, admission.status, { ok: false, code: 'HOST_OWNER_REQUIRED' })

        const query = queryOf(req)
        const postId = query.get('postId') || ''
        const revision = query.get('revision') || ''
        if (!postId || !/^\d+$/.test(revision) || !Number.isSafeInteger(Number(revision))) {
          return writeJson(res, 400, { ok: false, code: 'INVALID_POST_SELECTION' })
        }
        const ledger = bookOf(deps)
        if (!ledger.ok) return writeJson(res, 503, { ok: false, code: 'LEDGER_UNAVAILABLE' })
        const target = resolvePost(ledger.book, { postId })
        if (!target.post || target.code || target.post.revision !== Number(revision)) {
          return writeJson(res, 409, { ok: false, code: 'POST_CHANGED' })
        }

        // The authenticated workspace owner can inspect any post. The maintenance identity stays on the server.
        const detail = readPostContext({ book: ledger.book, postId, actorSessionId: LOCAL_ACTOR_ID })
        if (!detail.ok) return writeJson(res, 503, { ok: false, code: 'POST_DETAILS_UNAVAILABLE' })
        /* 四段 + 读版本 + 能不能在页面上改。没有身份、没有文件绝对路径——保存靠的是岗位 id 与摘要。 */
        const sections = buildHubPostSections(detail)
        /* 更多信息（岗位台收敛进来）：层/状态/现任/版本、任职与交接留痕、材料位置、缺项与人话原因。
           只用上面同一次读取与账本行，不新开读取路径。 */
        const info = buildHubPostInfo(detail, target.post, null)
        return writeJson(res, 200, { ok: true, postId: detail.postId, revision: detail.revision, sections, info })
      },
    },
    {
      kind: 'exact',
      path: `${PREFIX}/desk`,
      handler: async (req, res) => {
        if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
        const page = deskHtml(config)
        if (!page.ok) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
          res.end(missingDeskHtml(page.tried || []))
          return
        }
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(page.body)
      },
    },
    {
      kind: 'exact',
      path: `${PREFIX}/desk/me`,
      handler: async (req, res) => {
        if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
        /* 概况也要问一句"宿主承认这个请求吗"：不承认就不给账本投影。 */
        const connection = deskConnectionOf(deps.ctx, req)
        if (connection.ok !== true) {
          return writeJson(res, connection.rejection || 403, {
            ok: false,
            code: connection.code,
            message: connection.message,
            auth: { connection, ticket: null },
          })
        }
        const query = queryOf(req)
        try {
          const me = buildDeskMe(deps.ctx, deps, { sessionId: query.get('sessionId') || '' })
          writeJson(res, 200, {
            ...me,
            /* 概况与详情之间的那条线：**详情和保存要票**，概况不要。页面据此决定显示哪种入口。 */
            auth: {
              connection,
              ticket: null,
              capability: {
                required: true,
                header: TICKET_HEADER,
                minter: '/desk',
                note: '页面只保留概况；详情与分段保存需要宿主在某条会话里签发的一次性授权票（`/desk`）。',
              },
            },
          })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'DESK_FAILED', message: (error && error.message) || String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: `${PREFIX}/desk/ticket`,
      /* 取票口：页面用自己生成的 nonce 把 `/desk --for <nonce>` 签出的票**一次性**取走。
         没有 nonce 取不到任何票；宿主不承认这个请求也取不到。 */
      handler: async (req, res) => {
        if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
        const connection = deskConnectionOf(deps.ctx, req)
        if (connection.ok !== true) {
          return writeJson(res, connection.rejection || 403, { ok: false, code: connection.code, message: connection.message })
        }
        const query = queryOf(req)
        try {
          const claimed = claimTicket(deps, { nonce: query.get('nonce') || '', sessionId: query.get('sessionId') || '' })
          writeJson(res, claimed.ok === true ? 200 : 404, { ...claimed, auth: { connection } })
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'DESK_FAILED', message: (error && error.message) || String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: `${PREFIX}/desk/post`,
      handler: async (req, res) => {
        if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
        const query = queryOf(req)
        try {
          const sessionId = query.get('sessionId') || ''
          const ticket = query.get('ticket') || textOf((req && req.headers && req.headers[TICKET_HEADER]) || '')
          /* **读正文的唯一入口也要过门**：宿主承认的连接 + 会话授权票 + 活 Agent。 */
          const auth = deskAuthOf(deps.ctx, deps, { need: 'read', req, sessionId, ticket })
          if (auth.ok !== true) {
            return writeJson(res, auth.status || 403, {
              ok: false,
              code: auth.code,
              message: auth.message,
              guidance: auth.guidance || null,
              sessionId: sessionId || null,
              postId: query.get('postId') || '',
              auth: auth.auth || null,
            })
          }
          writeJson(
            res,
            200,
            await buildDeskPostTrusted(deps.ctx, deps, {
              postId: query.get('postId') || '',
              sessionId,
              agent: auth.subject.agent,
              auth: auth.auth,
              waitMs: deps.toolWaitMs,
            }),
          )
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'DESK_FAILED', message: (error && error.message) || String(error) })
        }
      },
    },
    {
      kind: 'exact',
      path: `${PREFIX}/desk/segment`,
      /* 写入口：只接受 POST + 本机来源；主体必须是活会话（在 handleSegmentSave 里判）。 */
      handler: async (req, res) => {
        if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
        if (String(req.method || 'GET').toUpperCase() !== 'POST') {
          return writeJson(res, 405, { ok: false, code: 'METHOD_NOT_ALLOWED', message: '受控保存只接受 POST' })
        }
        try {
          const result = await handleSegmentSave(deps.ctx, deps, req)
          writeJson(res, (result && result.status) || 200, result)
        } catch (error) {
          writeJson(res, 200, { ok: false, code: 'DESK_FAILED', message: (error && error.message) || String(error) })
        }
      },
    },
  ]
}

/**
 * 路由用的入口：先在宿主可信执行上下文里读（`board({postId})` 经 `tools.execute`），
 * 再把同一份 context 交给展示层补读版本/动作/目标会话。
 */
export async function buildDeskPostTrusted(ctx, deps, options = {}) {
  const postId = textOf(options.postId)
  const sessionId = textOf(options.sessionId)
  if (!postId) return { ok: false, code: 'POST_NOT_FOUND', message: '没有给 postId，读不了岗位正文' }
  const read = await readPostInTrustedContext(ctx, postId, sessionId, options.agent || null, options.waitMs)
  if (read.ok !== true) {
    return {
      ok: false,
      code: read.code || (read.subject && read.subject.code) || 'READ_FAILED',
      message: read.message || (read.subject && read.subject.message) || '读取失败',
      guidance: read.guidance || (read.subject && read.subject.guidance) || null,
      sessionId: sessionId || null,
      postId,
      auth: options.auth || null,
      subject: read.subject ? { ...read.subject, agent: undefined } : null,
    }
  }
  return buildDeskPost(ctx, deps, {
    postId,
    sessionId,
    context: read.context,
    subject: read.subject,
    auth: options.auth || null,
  })
}

/**
 * `POST /desk/segment` —— 三个文件段的受控保存。
 *
 * 这一条是**写**入口，所以它比读更严：
 *   1. 主体必须是一条**活会话**（`agents.get`），由宿主的执行器带着 `exec.agent.id` 去跑
 *      `desk_save_segment` 工具；网页给不出活 Agent 就写不了；
 *   2. 写之前比"页面读到的文件摘要 + 章节摘要"，不一致就拒并回当前内容（草稿留在页面上）；
 *   3. `operationId` 幂等：同一次保存重试只落盘一次。
 * 这三条都在工具里，不在这一层——路由只把请求交给宿主执行器，自己不碰文件。
 */
async function handleSegmentSave(ctx, deps, req) {
  const body = await jsonBodyOf(req)
  if (!body) return { ok: false, code: 'BAD_REQUEST', message: '请求体不是合法 JSON' }
  const sessionId = textOf(body.sessionId)
  /* V31：写入口与读入口共用同一个门（宿主承认的连接 + 会话授权票 + 活 Agent）。
     票不对 ⇒ 一个字节都不写，回执里也没有文件内容。 */
  const auth = deskAuthOf(ctx, deps, {
    need: 'write',
    req,
    sessionId,
    ticket: textOf(body.ticket) || textOf((req && req.headers && req.headers[TICKET_HEADER]) || ''),
  })
  if (auth.ok !== true) {
    return {
      ok: false,
      code: auth.code,
      message: auth.message,
      guidance: auth.guidance || null,
      wrote: false,
      zeroWrite: true,
      sessionId: sessionId || null,
      auth: auth.auth || null,
      /* 门的拒绝要如实变成 HTTP 状态（GET 详情是 403；写入口同一个口径）。 */
      status: auth.status || 403,
    }
  }
  const agent = auth.subject.agent
  const tools = (() => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get('tools') : null
    } catch {
      return null
    }
  })()
  if (!tools || typeof tools.execute !== 'function') {
    return { ok: false, code: 'TRUSTED_CONTEXT_UNAVAILABLE', message: '宿主没有工具执行器，受控保存不可用' }
  }
  const args = {
    postId: textOf(body.postId),
    segment: textOf(body.segment),
    text: textOf(body.text),
    operationId: textOf(body.operationId),
    expectedFileSha: textOf(body.expectedFileSha),
    expectedSectionSha: textOf(body.expectedSectionSha),
  }
  let batch = null
  try {
    batch = await executeToolBounded(tools, {
      agent,
      calls: [
        { type: 'tool-call', id: `desk-save-${Date.now().toString(36)}`, name: 'desk_save_segment', arguments: JSON.stringify(args) },
      ],
      signal: new AbortController().signal,
    }, deps.toolWaitMs)
  } catch (error) {
    return { ok: false, code: 'TRUSTED_SAVE_FAILED', message: `受控保存执行失败：${(error && error.message) || String(error)}` }
  }
  if (batch && batch.__deskTimeout === true) {
    /* **超时 ≠ 没写**：执行器可能还在排队跑。文案必须让页面去核对，不能让它直接重试出第二份。 */
    return {
      ok: false,
      code: 'TRUSTED_EXECUTOR_TIMEOUT',
      wrote: null,
      status: 504,
      message:
        `宿主执行器 ${Math.round(batch.waitedMs / 1000)} 秒没有回执 ⇒ 这次拿不到保存结果。` +
        '它可能仍在排队/已经写进去了：先点刷新看当前内容；要重试就用同一个操作号（同号重试不会重复落盘）。',
      guidance: ['刷新岗位台看当前内容', '同一操作号重试', '在会话里看 desk_save_segment 的回执'],
      auth: auth.auth,
    }
  }
  const payload = payloadOfBatch(batch)
  if (!payload) return { ok: false, code: 'TRUSTED_SAVE_FAILED', message: '宿主没有返回可识别的保存回执' }
  /* 回执带上这次的授权链：谁承认的连接、哪张票、替哪条会话写的。 */
  return { ...payload, auth: auth.auth }
}

async function jsonBodyOf(req) {
  try {
    const chunks = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk))
    const text = Buffer.concat(chunks).toString('utf8').trim()
    if (!text) return null
    return JSON.parse(text)
  } catch {
    return null
  }
}

/** 把三条路由挂到 webServer 上；拿不到服务就安静退化（命令面照常可用）。 */
export function registerDeskRoutes(ctx, deps) {
  const server = typeof ctx?.get === 'function' ? ctx.get('webServer') : null
  if (!server || typeof server.register !== 'function') return () => {}
  const disposers = []
  for (const route of deskRouteDefs({ ...(deps || {}), ctx })) {
    try {
      const dispose = server.register(route)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      console.warn(`[dsh-domain-bridge] desk route "${route.path}" NOT registered: ${error?.message || String(error)}`)
    }
  }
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
