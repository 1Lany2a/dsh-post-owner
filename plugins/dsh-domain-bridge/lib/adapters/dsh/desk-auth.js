/**
 * desk-auth.js — 岗位台页面读写的**共用授权**（2026-11-17 晚 V31 收口）。
 *
 * 上一轮的问题：`/desk/post?sessionId=…` 与 `POST /desk/segment` 直接从请求里拿 `sessionId`，
 * 再按它去 `agents.get()` 找活 Agent。**账本判权是对的**（判权在工具里，主体由宿主注入），
 * 但"这个请求凭什么代表这条会话"没有任何宿主侧的环节：本机任何一个进程都能写一个 id 进来。
 *
 * 这一层把三件事串起来，两条路由（读详情 / 受控保存）**共用同一个门**：
 *
 *   ① **宿主承认这个请求**：`ctx.connection.requestRejection()` —— 宿主的 Host/Origin 检查 +
 *      浏览器签发凭据校验；不承认就是 401/403，回执里没有正文。拿得到 `admit()` 的 Peer 就把
 *      `peerId / principal` 记进回执（宿主只承认一种主体：`owner`）。
 *   ② **宿主签发"这条会话授权了这次页面读写"**：`/desk` 命令在**某条会话的执行上下文里**被宿主执行，
 *      由宿主注入的 `exec.agent.id` 决定票绑哪条会话。页面手里没有这张票，就只能看概况；
 *      票有有效期（默认 15 分钟），页面拿不到、也伪造不出第二条来源。
 *   ③ **活 Agent + 工具内判权**：`agents.get()` 拿活 Agent，`tools.execute()` 带着它跑
 *      `board({postId})` / `desk_save_segment`——账本权限（现任 / 体系主 / 同项目项目主）仍在工具里判。
 *
 * 为什么不是"会话级凭据"：宿主的 `PrincipalMap` 只有 `owner` 一种主体，HTTP 层没有"这条请求代表
 * 哪条会话"的凭据。所以这里不假装有，而是用**宿主自己跑出来的票**把请求和会话绑起来；
 * 票失效或没有票时，页面退回只读概况 + 会话入口，读写路由在服务端直接收口。
 *
 * 票的形态：`dkt_<32 位 base64url>`，落在 `<stateDir>/desk-tickets.json`。页面可以带 `--for <nonce>`
 * 在会话里签票，再用 `GET /desk/ticket?nonce=…` **一次性**取走（nonce 只存在于页面内存里）；
 * 也可以直接点 `/desk` 回执里的链接（票在地址栏里，页面读完立刻从地址栏抹掉）。
 */
import crypto from 'node:crypto'
import path from 'node:path'
import fs from 'node:fs'

import { stateRoot, textOf } from '../../core/shared.js'
import { withFileLock } from '../../core/fsx.js'

/** 票的有效期：15 分钟。够一次核验，过期就得回会话里再签一次。 */
export const TICKET_TTL_SECONDS = 15 * 60
/** 页面把票放在这个请求头里（写入口也接受请求体里的同名字段）。 */
export const TICKET_HEADER = 'x-dsh-desk-ticket'
/** 账上最多留多少张票（过期即清，这只是防无限增长）。 */
const MAX_TICKETS = 40

function ticketsFile(deps) {
  return path.join(stateRoot(deps && deps.config ? deps.config.stateDir : ''), 'desk-tickets.json')
}

function readStore(deps) {
  try {
    const parsed = JSON.parse(fs.readFileSync(ticketsFile(deps), 'utf8'))
    if (parsed && typeof parsed === 'object' && parsed.tickets && typeof parsed.tickets === 'object') {
      return { version: 1, tickets: parsed.tickets }
    }
  } catch {
    /* 没有账就是空账 */
  }
  return { version: 1, tickets: {} }
}

function writeStore(deps, store) {
  const now = Date.now()
  const rows = Object.values(store.tickets || {}).filter((row) => row && Date.parse(row.expiresAt) > now)
  rows.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
  const next = { version: 1, tickets: Object.fromEntries(rows.slice(0, MAX_TICKETS).map((row) => [row.ticket, row])) }
  const file = ticketsFile(deps)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  return next
}

/** 改账（只在这把锁里写）：签票、取票、记一次使用都走它。 */
function mutateStore(deps, mutate) {
  const file = ticketsFile(deps)
  const locked = withFileLock(`${file}.lock`, () => {
    const store = readStore(deps)
    const outcome = mutate(store)
    if (outcome && outcome.persist) writeStore(deps, store)
    return outcome ? outcome.value : null
  })
  if (!locked || locked.ok !== true) {
    return { ok: false, code: 'TICKET_STORE_BUSY', message: `授权票的账现在拿不到锁（${(locked && locked.reason) || 'unknown'}）` }
  }
  return locked.value
}

/** `dkt_` + 24 字节随机数：网页拿不到生成器，猜不出来。 */
function newTicketValue() {
  return `dkt_${crypto.randomBytes(24).toString('base64url')}`
}

/**
 * 签一张票。**只有宿主能在某条会话的执行上下文里调到它**（命令层用 `invocation.agent.id` 当
 * `mintedBy`），页面自己签不出来。
 */
export function mintTicket(deps, options = {}) {
  const sessionId = textOf(options.sessionId)
  if (!sessionId) return { ok: false, code: 'SUBJECT_REQUIRED', message: '没有会话 id：票必须绑一条会话，签不出来' }
  const ttl = Number(options.ttlSeconds)
  const seconds = Number.isFinite(ttl) && ttl > 0 ? Math.min(Math.floor(ttl), 3600) : TICKET_TTL_SECONDS
  const nonce = textOf(options.nonce) || null
  const mintedBy = textOf(options.mintedBy) || sessionId
  const now = Date.now()
  const ticket = newTicketValue()
  const row = {
    ticket,
    sessionId,
    mintedBy,
    nonce,
    createdAt: new Date(now).toISOString(),
    expiresAt: new Date(now + seconds * 1000).toISOString(),
    claimedAt: null,
    uses: 0,
    lastUsedAt: null,
  }
  const written = mutateStore(deps, (store) => {
    /* 同一条会话 + 同一个 nonce 重复签发：以最新一张为准，旧的直接作废（页面只会取一张）。 */
    if (nonce) {
      for (const [key, value] of Object.entries(store.tickets)) {
        if (value && value.nonce === nonce && value.sessionId === sessionId) delete store.tickets[key]
      }
    }
    store.tickets[ticket] = row
    return { persist: true, value: { ok: true } }
  })
  if (!written || written.ok !== true) {
    return { ok: false, code: written && written.code ? written.code : 'TICKET_STORE_FAILED', message: (written && written.message) || '签不出票：状态目录写不进去' }
  }
  return { ok: true, ticket, sessionId, mintedBy, nonce, expiresAt: row.expiresAt, ttlSeconds: seconds }
}

/** 页面凭 nonce 把票取走（**一次性**）：票只写给知道 nonce 的那个页面。 */
export function claimTicket(deps, options = {}) {
  const nonce = textOf(options.nonce)
  const wantSession = textOf(options.sessionId)
  if (!nonce) return { ok: false, code: 'NONCE_REQUIRED', message: '取票需要页面自己生成的 nonce（先执行 `/desk --for <nonce>`）' }
  return mutateStore(deps, (store) => {
    const rows = Object.values(store.tickets || {}).filter((row) => row && row.nonce === nonce)
    if (!rows.length) {
      return {
        persist: false,
        value: {
          ok: false,
          code: 'TICKET_PENDING',
          message: '还没看到这个 nonce 对应的授权票：在那条会话里执行 `/desk --for ' + nonce.slice(0, 8) + '…`，或稍等一下再刷新。',
        },
      }
    }
    const row = rows.find((item) => !wantSession || item.sessionId === wantSession) || null
    if (!row) {
      return { persist: false, value: { ok: false, code: 'TICKET_SESSION_MISMATCH', message: '这个 nonce 的票不属于这条会话' } }
    }
    if (Date.parse(row.expiresAt) <= Date.now()) {
      delete store.tickets[row.ticket]
      return { persist: true, value: { ok: false, code: 'TICKET_EXPIRED', message: '这张授权票已经过期：在同一条会话里重新执行一次 `/desk`' } }
    }
    if (row.claimedAt) {
      return {
        persist: false,
        value: {
          ok: false,
          code: 'TICKET_CLAIMED',
          message: '这张票已经被取走过了（票只能取一次）：在同一条会话里重新执行 `/desk` 再取一张。',
        },
      }
    }
    row.claimedAt = new Date().toISOString()
    return { persist: true, value: { ok: true, ticket: row.ticket, sessionId: row.sessionId, expiresAt: row.expiresAt, mintedBy: row.mintedBy } }
  })
}

/**
 * 校验页面带来的票：存在、没过期、绑的是这条会话。**不改账**（读不需要一次性）。
 * 写入口在同一张票上继续走工具里的幂等（`operationId`），所以票不需要"用一次就作废"。
 */
export function verifyTicket(deps, options = {}) {
  const ticket = textOf(options.ticket)
  const sessionId = textOf(options.sessionId)
  if (!ticket) {
    return {
      ok: false,
      code: 'SESSION_CAPABILITY_REQUIRED',
      message:
        '这个请求没有带会话授权票 ⇒ 不返回岗位正文、也不写文件。' +
        '在那条会话里执行 `/desk`（页面会自动取票），或点 `/desk` 回执里的链接再打开本页。',
      guidance: ['/desk', '在要看的会话里执行 /desk，点回执里的链接', '页面只保留概况：岗位表 + 我的任职'],
    }
  }
  const store = readStore(deps)
  const row = store.tickets[ticket]
  if (!row) {
    return {
      ok: false,
      code: 'TICKET_INVALID',
      message: '这张授权票不属于本机（或已经被清理）：在那条会话里重新执行 `/desk` 取一张新的。',
      guidance: ['/desk'],
    }
  }
  if (Date.parse(row.expiresAt) <= Date.now()) {
    return { ok: false, code: 'TICKET_EXPIRED', message: `这张票 ${row.expiresAt} 已经过期：在那条会话里重新执行 \`/desk\`。`, guidance: ['/desk'] }
  }
  if (sessionId && row.sessionId !== sessionId) {
    return {
      ok: false,
      code: 'TICKET_SESSION_MISMATCH',
      message: `这张票是给会话 ${String(row.sessionId).slice(0, 12)}… 的，不是现在请求里这条会话 ⇒ 拒绝。`,
      guidance: ['在要看的会话里执行 /desk'],
    }
  }
  return { ok: true, ticket: row.ticket, sessionId: row.sessionId, mintedBy: row.mintedBy, expiresAt: row.expiresAt }
}

/** 记一次使用（只记账，不改授权结论；失败不影响请求）。 */
export function noteTicketUse(deps, ticket) {
  const value = textOf(ticket)
  if (!value) return
  try {
    mutateStore(deps, (store) => {
      const row = store.tickets[value]
      if (!row) return { persist: false, value: null }
      row.uses = (Number(row.uses) || 0) + 1
      row.lastUsedAt = new Date().toISOString()
      return { persist: true, value: null }
    })
  } catch {
    /* 记账失败不影响这次请求 */
  }
}

/** 宿主承认过的连接（`requestRejection` + 尽力拿 `admit` 的 Peer 身份）。 */
export function deskConnectionOf(ctx, req) {
  const connection = safeGet(ctx, 'connection')
  if (!connection || typeof connection.requestRejection !== 'function') {
    /* 宿主没有连接服务（单测 / 极简宿主）：退回本机回环口径，并在回执里说清楚。 */
    return { ok: true, hostChecked: false, boundBy: 'loopback（宿主没有 connection 服务）', peerId: null, principal: null }
  }
  const headers = (req && req.headers) || {}
  let rejection
  try {
    rejection = connection.requestRejection({ headers })
  } catch {
    rejection = undefined
  }
  if (rejection === 401 || rejection === 403) {
    return {
      ok: false,
      hostChecked: true,
      rejection,
      code: 'REQUEST_NOT_TRUSTED',
      message:
        `宿主不承认这个请求（${rejection}）：岗位台的读写只接受本机浏览器带着宿主签发凭据发起的请求。` +
        '请从宿主界面里打开岗位台。',
    }
  }
  let peerId = null
  let principal = null
  let admission = null
  try {
    if (typeof connection.admit === 'function') {
      const admitted = connection.admit({ headers })
      if (admitted && admitted.peer) {
        peerId = textOf(admitted.peer.id) || null
        principal = admitted.peer.principal ? textOf(admitted.peer.principal.kind) || null : null
        admission = 'peer'
      } else if (admitted && admitted.rejection) {
        admission = `rejected:${admitted.rejection}`
      }
    }
  } catch {
    admission = 'unavailable'
  }
  return {
    ok: true,
    hostChecked: true,
    boundBy: peerId
      ? 'connection.requestRejection + admit（宿主承认的 owner peer）'
      : 'connection.requestRejection（宿主承认的浏览器凭据）',
    peerId,
    principal,
    admission,
  }
}

/** Require a positive owner admission for workspace operations. */
export function hostOwnerAdmission(ctx, req, peer) {
  try {
    // DSH 0.3 supplies the authenticated peer as a separate route argument.
    // Only 0.2 routes without a peer need the legacy admission service.
    const admitted = peer === undefined
      ? safeGet(ctx, 'connection')?.admit?.({ headers: req.headers })
      : { peer }
    if (admitted?.rejection === 401 || admitted?.peer?.signal?.aborted) return { ok: false, status: 401 }
    if (!admitted?.rejection && admitted?.peer?.principal?.kind === 'owner') return { ok: true }
  } catch {
    // Missing or unavailable admission supplies no owner identity.
  }
  return { ok: false, status: 403 }
}

/** 取活 Agent（宿主创建并登记的执行上下文）；拿不到就是拿不到，不退化成字符串。 */
export function liveAgentOf(ctx, sessionId) {
  const id = textOf(sessionId)
  if (!id) return null
  try {
    const agents = safeGet(ctx, 'agents')
    if (!agents || typeof agents.get !== 'function') return null
    return agents.get(id) || null
  } catch {
    return null
  }
}

/**
 * **共用门**：读详情与受控保存都走它。
 *
 * 顺序固定：宿主承认请求 → 票绑会话 → 活 Agent。任何一步不过都**不碰正文/不碰文件**，
 * 回执只带码和指引（拒绝时没有岗位内容）。
 */
export function deskAuthOf(ctx, deps, options = {}) {
  const need = options.need === 'write' ? 'write' : 'read'
  const connection = deskConnectionOf(ctx, options.req)
  if (connection.ok !== true) {
    noteDeskAuth(deps, { need, code: connection.code, sessionId: textOf(options.sessionId), connection, ok: false })
    return { ok: false, code: connection.code, status: connection.rejection || 403, message: connection.message, auth: { connection, ticket: null } }
  }
  const sessionId = textOf(options.sessionId)
  if (!sessionId) {
    return {
      ok: false,
      code: 'SUBJECT_REQUIRED',
      status: 403,
      message: '没有给会话：页面读写必须说明"是哪条会话授权了这次请求"（会话 id 只用于定位，授权看票）。',
      auth: { connection, ticket: null },
    }
  }
  const ticket = verifyTicket(deps, { ticket: options.ticket, sessionId })
  if (ticket.ok !== true) {
    noteDeskAuth(deps, { need, code: ticket.code, sessionId, connection, ok: false })
    return {
      ok: false,
      code: ticket.code,
      status: 403,
      message: ticket.message,
      guidance: ticket.guidance || ['/desk'],
      auth: { connection, ticket: null },
    }
  }
  const agent = liveAgentOf(ctx, sessionId)
  if (!agent) {
    noteDeskAuth(deps, { need, code: 'TRUSTED_CONTEXT_REQUIRED', sessionId, connection, ok: false })
    return {
      ok: false,
      code: 'TRUSTED_CONTEXT_REQUIRED',
      status: 403,
      message:
        `会话 ${sessionId} 现在没有活着的执行上下文（宿主活会话表里没有它）⇒ 不能代表它读正文/写文件。` +
        '先把它打开（或在里面执行 `/context <岗位>`），再刷新岗位台。',
      guidance: ['/context <岗位>', '先在侧栏切到该会话，再刷新岗位台'],
      auth: { connection, ticket: { expiresAt: ticket.expiresAt } },
    }
  }
  noteTicketUse(deps, ticket.ticket)
  noteDeskAuth(deps, { need, code: 'ok', sessionId, connection, ok: true, ticket })
  const subject = {
    sessionId,
    agent,
    peerId: connection.peerId,
    principal: connection.principal,
    boundBy: `授权票(${ticket.expiresAt}) + ${connection.boundBy} + agents.get`,
    ticket: { expiresAt: ticket.expiresAt, mintedBy: ticket.mintedBy },
  }
  return {
    ok: true,
    subject,
    auth: {
      connection,
      ticket: { expiresAt: ticket.expiresAt, mintedBy: ticket.mintedBy, sessionId },
    },
  }
}

/** 审计留痕（JSONL）：每读写判定一条，**不记完整票**（票是凭据，只留前 8 位）。 */
export function noteDeskAuth(deps, entry) {
  try {
    const dir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
    if (!dir) return
    const line = {
      at: new Date().toISOString(),
      need: entry.need || 'read',
      ok: entry.ok === true,
      code: entry.code || null,
      sessionId: entry.sessionId || null,
      peerId: entry.connection ? entry.connection.peerId || null : null,
      principal: entry.connection ? entry.connection.principal || null : null,
      hostChecked: entry.connection ? entry.connection.hostChecked === true : false,
      ticket: entry.ticket && entry.ticket.ticket ? `${String(entry.ticket.ticket).slice(0, 8)}…` : null,
      expiresAt: entry.ticket ? entry.ticket.expiresAt || null : null,
    }
    fs.mkdirSync(dir, { recursive: true })
    fs.appendFileSync(path.join(dir, 'desk-auth.log'), `${JSON.stringify(line)}\n`, 'utf8')
  } catch {
    /* 审计写不进去不影响请求 */
  }
}

function safeGet(ctx, name) {
  try {
    return ctx && typeof ctx.get === 'function' ? ctx.get(name) : null
  } catch {
    return null
  }
}
