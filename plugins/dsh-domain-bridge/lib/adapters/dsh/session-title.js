/**
 * 任职状态标题（【在岗】/【离岗】）—— **只属于 DSH 适配层**的标题副作用。
 *
 * 用户口径（2026-11-25 p4）：
 *   · 认领成功 ⇒ 当事会话标题 = `【在岗】岗位名 认领时间 · 原会话名`；
 *   · 退出成功 ⇒ 当事会话标题 = `【离岗】岗位名 退出时间`（用离岗信息**替换**显示标题）；
 *   · 换任 ⇒ 前任按离岗、继任按在岗**各更新一次**（同一笔账本事件）；
 *   · 时间一律取**账本里那次事件的时间**（`post.history[].at`），不是"现在"——
 *     否则同一个 operationId 重试时会把标题时间改成重试时刻，看起来像又发生了一次。
 *
 * 为什么放在这里、而不是 core：
 *   · `core/posts.js` 只认账本与规则，不认识宿主会话，也不该认识「标题」这个展示概念；
 *   · `sessionTitle` 是 DSH 宿主服务（`@deepseek-ai/dsh-session-title`），
 *     它只接受**仍 live** 的 Session 对象（`rename()` 内部会核对 `ctx.sessions.get(id) === session`），
 *     窗口关了 / 进程重启过就改不了。本模块沿用 `markRetired()` 的既有纪律：
 *     **绝不为了改个标题去 resume / 唤醒会话**，拿不到句柄就如实回报。
 *
 * 三条硬边界（改这里之前先读）：
 *   ① **账本结论永远优先**：本模块只往回执上**加** `sessionTitle` 字段，
 *      绝不改 `ok` / `wrote` / `replayed`；自己抛错也只在字段里写原因。
 *   ② **不做第二个写入口**：标题只能通过 `sessionTitle.rename()` 改，
 *      不直接往会话日志写事件、不改 `header.title`。
 *   ③ **幂等**：同一个 operationId 的重放不再改标题（避免把用户后来手动改的名字又盖回去），
 *      重放回执里如实写 `reason:'replayed'`。
 *
 * 失败形状（never throw）：`{ attempted, ok:false, reason, ... }`，reason 取值——
 *   `not-live` / `external-session` / `sessionTitle-unavailable` / `rename-failed` /
 *   `ledger-unavailable` / `event-time-missing` / `internal-error` / `replayed` / `no-write`。
 */

import { readBook } from '../../core/posts.js'
import { stateRoot, textOf } from '../../core/shared.js'
import { warn } from './tools.js'
import {
  RETIRED_PREFIX,
  TITLE_MAX_BYTES,
  clipToBytes,
  getSessionTitle,
  liveAgentOf,
  minuteStamp,
  sessionOf,
  utf8Bytes,
} from './session-factory.js'

/** 在岗前缀（唯一源：本文件）。 */
export const ON_DUTY_PREFIX = '【在岗】'
/** 离岗前缀（唯一源：本文件）。 */
export const OFF_DUTY_PREFIX = '【离岗】'

const STATE_PREFIXES = [ON_DUTY_PREFIX, OFF_DUTY_PREFIX]
/** 状态与时间之间的固定分隔；只在"原名真的写出来"时出现。 */
const SEPARATOR = ' · '
const SEPARATOR_BYTES = utf8Bytes(SEPARATOR)
/** 原名至少要能留下 2 个汉字（6 字节）；再少就等于没写，不如把字节留给岗位名。 */
const ORIGINAL_RESERVE_FLOOR = 6
/**
 * 旧状态前缀也要剥：1.0 之前 `markRetired()` 会写「（已退役）」。
 * 让它在 `【在岗】…` 后面再出现一次，就是把两个时代的状态叠在一句话里。
 */
const LEGACY_PREFIXES = [RETIRED_PREFIX]

const TRACE = 'session-title'

function messageOf(error) {
  return error && error.message ? error.message : String(error)
}

/** 在岗标题：`【在岗】岗位名 YYYY-MM-DD HH:MM · 原会话名`（岗位名/原名超预算时裁尾巴，时间永远完整）。 */
export function onDutyTitle(postName, date, originalTitle) {
  return composeTenureTitle(ON_DUTY_PREFIX, postName, date, originalTitle)
}

/**
 * 标题的统一拼装：**先保状态、空格、完整时间，再分配岗位名与原会话名**。
 *
 * 为什么不能像旧实现那样"整串剪到 80 字节"：core 允许 64 字符岗位名（`checkPostName`），
 * 64 个中文就是 192 字节 —— 整串一剪，先被剪掉的恰好是尾巴上的**日期时间**，
 * 于是标题变成"有状态、有半个岗位名、没有时间"。这里把固定部分先扣掉：
 *   · `【在岗】`/`【离岗】` 前缀；
 *   · 前缀与时间之间的一个空格；
 *   · 完整的 `YYYY-MM-DD HH:MM`（宿主既有显示约定，不裁）。
 * 剩下的字节才给岗位名与可选原名；分隔符 ` · ` 只在**原名真的会写出来**时才出现，
 * 不会留下半截分隔符，也不会把 UTF-8 字符剪成两半（复用 `clipToBytes`）。
 *
 * 原名存在时给它留一份"最多三分之一、至少 6 字节（2 个汉字）"的预算；岗位名是主身份，
 * 拿剩下的。岗位名很短时原名自动拿全部剩余 —— 短名字的输出与旧实现逐字一致。
 */
function composeTenureTitle(prefix, postName, date, originalTitle) {
  const stamp = minuteStamp(date)
  const name = textOf(postName) || '岗位'
  const original = originalNameOf(originalTitle)
  const headBytes = utf8Bytes(prefix) + 1 + utf8Bytes(stamp)
  if (!original) {
    return prefix + clipToBytes(name, TITLE_MAX_BYTES - headBytes) + ' ' + stamp
  }
  const spare = TITLE_MAX_BYTES - headBytes - SEPARATOR_BYTES
  const originalNeed = utf8Bytes(original)
  const originalReserve = spare >= ORIGINAL_RESERVE_FLOOR * 2
    ? Math.min(originalNeed, Math.max(ORIGINAL_RESERVE_FLOOR, Math.floor(spare / 3)))
    : 0
  const clippedName = clipToBytes(name, Math.max(0, spare - originalReserve))
  const leftForOriginal = TITLE_MAX_BYTES - headBytes - utf8Bytes(clippedName) - SEPARATOR_BYTES
  const clippedOriginal = leftForOriginal > 0 ? clipToBytes(original, leftForOriginal) : ''
  const head = prefix + clippedName + ' ' + stamp
  return clippedOriginal ? head + SEPARATOR + clippedOriginal : head
}

/**
 * 从「上一版显示标题」里取出**真正的原会话名**（不是上一版状态）。
 *
 * 规则：
 *   · 普通/自定义标题 ⇒ 原样保留；
 *   · 我们自己写过的 `【在岗】岗位 时间 · 名字` ⇒ **从右往左认整段语法**：
 *     只有 `时间 · ` 这个"时间 + 完整分隔符"出现过，它后面的才是原名。这样岗位名里
 *     自带 ` · `（例如 `前端 · 回归`）也不会被误当成原名，更不会把上一版时间叠成名字；
 *   · `【离岗】岗位 时间` 或没有 `· 名字` 的在岗标题 ⇒ 没有名字可留，回空串
 *     （离岗标题按用户要求就是"离岗信息替换显示标题"，它不带名字，不该被当成名字带去下一段任职）；
 *   · 旧时代的 `（已退役） 名字` ⇒ 前缀去掉，后面的名字保留。
 */
export function originalNameOf(title) {
  let out = textOf(title)
  for (let guard = 0; guard < 8; guard += 1) {
    const prefix = [...STATE_PREFIXES, ...LEGACY_PREFIXES].find((candidate) => out.startsWith(candidate))
    if (!prefix) break
    const body = out.slice(prefix.length).replace(/^\s+/u, '')
    if (prefix === ON_DUTY_PREFIX) {
      const marked = body.match(/ \d{4}-\d{2}-\d{2} \d{2}:\d{2} · ([\s\S]+)$/u)
      out = marked ? marked[1] : ''
    } else if (prefix === OFF_DUTY_PREFIX) {
      out = ''
    } else {
      out = body
    }
  }
  return out.trim()
}

/** 离岗标题：`【离岗】岗位名 YYYY-MM-DD HH:MM`（按用户要求替换显示标题，不拼原会话名；时间永远完整）。 */
export function offDutyTitle(postName, date) {
  return composeTenureTitle(OFF_DUTY_PREFIX, postName, date, '')
}

/** 账本时间是 ISO 字符串；解析不了就回 null（**绝不拿当前时间顶替**）。 */
export function dateOfLedgerTime(value) {
  const text = textOf(value)
  if (!text) return null
  const ms = Date.parse(text)
  return Number.isFinite(ms) ? new Date(ms) : null
}

/**
 * 从账本里取**这次操作真正发生的时间**。
 *
 * 读 `posts.json` 而不是回执：原语回执里没有 `at`（release 还会把 `post.since` 清空），
 * 而 `history` 里每条都带 `operationId` 与 `at` —— 它同时满足"事件时间"和"重放可复现"。
 *
 * @param {string} stateDir
 * @param {object} receipt 成功的原语回执（要 operationId / postId）
 * @param {string} expectedOwner 这段任职的负责人（claim/handoff 是新任、release 是前任）
 * @returns {{ok:true, at:string, postName:string}|{ok:false, reason:string, error?:string}}
 */
export function tenureEventOf(stateDir, receipt, expectedOwner) {
  const dir = textOf(stateDir)
  if (!dir) return { ok: false, reason: 'ledger-unavailable', error: 'stateDir 未配置' }
  const postId = textOf(receipt && receipt.postId)
  if (!postId) return { ok: false, reason: 'ledger-unavailable', error: '回执里没有 postId' }
  let read = null
  try {
    read = readBook(dir)
  } catch (error) {
    return { ok: false, reason: 'ledger-unavailable', error: messageOf(error) }
  }
  if (!read || read.ok !== true) {
    return { ok: false, reason: 'ledger-unavailable', error: (read && read.error) || '账本读不出来' }
  }
  const post = read.book && read.book.posts ? read.book.posts[postId] : null
  if (!post) return { ok: false, reason: 'ledger-unavailable', error: `账本里没有 ${postId}` }

  const operationId = textOf(receipt && receipt.operationId)
  const history = Array.isArray(post.history) ? post.history : []
  let hit = null
  if (operationId) {
    for (let index = history.length - 1; index >= 0; index -= 1) {
      const row = history[index]
      if (row && typeof row === 'object' && textOf(row.operationId) === operationId) {
        hit = row
        break
      }
    }
  }
  if (hit && textOf(hit.at)) return { ok: true, at: textOf(hit.at), postName: textOf(post.name) }

  /* 旧账本的 history 可能**整段**没有 operationId（本文件上线前写的）：
     只有在这种情况下，才拿"当前负责人所持任职的起点"当事件时间；
     现代账本每条都有 operationId ⇒ 查不到就是查不到，**不拿别的任职顶替**（否则一条错号请求
     会把标题时间写成当前这段任职的开始时间）。release 永远不适用（岗位已空、`since` 已清）。 */
  const historyCarriesOperationIds = history.some((row) => row && typeof row === 'object' && textOf(row.operationId))
  const owner = textOf(expectedOwner)
  if (!historyCarriesOperationIds && owner && textOf(post.ownerSessionId) === owner && textOf(post.since)) {
    return { ok: true, at: textOf(post.since), postName: textOf(post.name) }
  }
  return { ok: false, reason: 'event-time-missing', error: `history 里找不到 operationId=${operationId || '(空)'}` }
}

function isExternalSessionId(sessionId) {
  // Codex 会话由 Codex 宿主自己命名，DSH 这边没有它的 Session 对象（也不该去拉活它）。
  return /^codex-/i.test(textOf(sessionId))
}

/**
 * 给一条会话写标题。**永不抛**。
 *
 * @param {object} ctx 插件 ctx（只经 `getSessionTitle()` / `liveAgentOf()` 取服务与会话）
 * @param {object} input { sessionId, at:Date, postName, kind:'on'|'off', trigger, operationId }
 */
export function titleOneSession(ctx, input = {}) {
  const sessionId = textOf(input.sessionId)
  const out = { sessionId: sessionId || null, kind: input.kind === 'off' ? 'off' : 'on', attempted: true }
  if (!sessionId) return { ...out, ok: false, reason: 'not-live', hint: '回执里没有可更新的会话 id。' }
  if (isExternalSessionId(sessionId)) {
    return { ...out, ok: false, reason: 'external-session', hint: '外部 Codex 会话没有 DSH Session 句柄，标题只能在 Codex 侧改。' }
  }
  const agent = liveAgentOf(ctx, sessionId)
  const session = sessionOf(agent)
  if (!session) {
    return {
      ...out,
      ok: false,
      reason: 'not-live',
      hint: '会话当前不在线（窗口已关 / 宿主重启过）；不为了改标题把它唤醒，标题留待它下次被认领/退出时再更新。',
    }
  }
  const titles = getSessionTitle(ctx)
  if (!titles) return { ...out, ok: false, reason: 'sessionTitle-unavailable', hint: '宿主没有提供 sessionTitle 服务。' }

  let previousTitle = ''
  if (typeof titles.get === 'function') {
    try {
      const snapshot = titles.get(session)
      previousTitle = snapshot && typeof snapshot.title === 'string' ? snapshot.title : ''
    } catch {
      // 读不到旧标题不影响写入：在岗标题只是少拼一段「原会话名」。
      previousTitle = ''
    }
  }
  const nextTitle = out.kind === 'off'
    ? offDutyTitle(input.postName, input.at)
    : onDutyTitle(input.postName, input.at, previousTitle)
  if (previousTitle === nextTitle) {
    return { ...out, ok: true, skipped: 'already-set', previousTitle: previousTitle || null, title: nextTitle }
  }
  try {
    titles.rename(session, nextTitle)
  } catch (error) {
    return { ...out, ok: false, reason: 'rename-failed', error: messageOf(error), previousTitle: previousTitle || null }
  }
  return { ...out, ok: true, previousTitle: previousTitle || null, title: nextTitle }
}

/**
 * 按一次**成功的**任职变更更新当事会话标题。
 *
 * `kind`：`claim`（新岗位）、`handoff`（前任离岗 + 继任在岗）、`release`（退出）。
 * 时间来自账本事件；拿不到事件时间就跳过（reason='event-time-missing'），不用当前时间代替。
 */
export function applyTenureTitle(ctx, options = {}) {
  const report = { attempted: true, kind: textOf(options.kind) || null, results: [] }
  try {
    const receipt = options.receipt
    if (!receipt || receipt.ok !== true) return { attempted: false, reason: 'not-a-success' }
    const detail = receipt.detail && typeof receipt.detail === 'object' ? receipt.detail : {}
    const postName = textOf(detail.name)
    const previousOwner = textOf(detail.previousOwner)
    const newOwner = textOf(detail.newOwner)
    const kind = report.kind

    const expectedOwner = kind === 'release' ? previousOwner : newOwner
    const event = tenureEventOf(options.stateDir, receipt, expectedOwner)
    if (event.ok !== true) {
      warn(`[${TRACE}] traceId=${textOf(receipt.operationId) || 'none'} 跳过：取不到账本事件时间（${event.reason}${event.error ? '：' + event.error : ''}）⇒ 标题不动，账本结论不受影响。`)
      return { ...report, ok: false, reason: event.reason, error: event.error || null }
    }
    const at = dateOfLedgerTime(event.at)
    if (!at) return { ...report, ok: false, reason: 'event-time-missing', error: `账本时间解析不了：${event.at}` }
    const postTitleName = postName || event.postName || '岗位'

    const targets = []
    if (kind === 'release') {
      targets.push({ kind: 'off', sessionId: previousOwner, role: 'released' })
    } else if (kind === 'handoff') {
      if (previousOwner) targets.push({ kind: 'off', sessionId: previousOwner, role: 'previousOwner' })
      if (newOwner) targets.push({ kind: 'on', sessionId: newOwner, role: 'newOwner' })
    } else {
      if (newOwner) targets.push({ kind: 'on', sessionId: newOwner, role: 'newOwner' })
    }
    if (!targets.length) return { ...report, ok: false, reason: 'not-live', hint: '这次变更没有可更新的当事会话。' }

    warn(`[${TRACE}] traceId=${textOf(receipt.operationId) || 'none'} 入口：${kind} 成功（${receipt.postId || postTitleName}）⇒ 按账本时间 ${event.at}（显示 ${minuteStamp(at)}）更新 ${targets.length} 条会话标题。`)
    for (const target of targets) {
      const row = titleOneSession(ctx, {
        sessionId: target.sessionId,
        kind: target.kind,
        at,
        postName: postTitleName,
        operationId: receipt.operationId,
      })
      report.results.push({ ...row, role: target.role })
      if (row.ok === true && row.skipped === 'already-set') {
        warn(`[${TRACE}] traceId=${textOf(receipt.operationId) || 'none'} ${target.sessionId}（${target.role}）标题已经是目标形状 ⇒ 不重复写。`)
      } else if (row.ok === true) {
        warn(`[${TRACE}] traceId=${textOf(receipt.operationId) || 'none'} ${target.sessionId}（${target.role}）标题已更新：${row.previousTitle || '(空)'} → ${row.title}`)
      } else {
        warn(`[${TRACE}] traceId=${textOf(receipt.operationId) || 'none'} ${target.sessionId}（${target.role}）标题没改：${row.reason}${row.error ? '（' + row.error + '）' : ''}`)
      }
    }
    const summary = {
      ...report,
      ok: report.results.every((row) => row.ok === true),
      at: event.at,
      shownAt: minuteStamp(at),
      postName: postTitleName,
    }
    // 单条会话（认领/退出）失败时把原因顶到报告一层，读回执的人不用再翻 results。
    if (summary.results.length === 1 && summary.results[0].ok !== true) {
      summary.reason = summary.results[0].reason
      if (summary.results[0].error) summary.error = summary.results[0].error
    }
    return summary
  } catch (error) {
    warn(`[${TRACE}] traceId=${textOf(options && options.receipt && options.receipt.operationId) || 'none'} 异常：标题副作用内部出错（${messageOf(error)}）⇒ 只记在回执字段里，账本结论不变。`)
    return { attempted: true, ok: false, reason: 'internal-error', error: messageOf(error), results: report.results }
  }
}

/**
 * 给一次原语回执挂上 `sessionTitle` 字段（**只加字段**，不改账本结论）。
 *
 * 调用点约定：只在原语**成功之后立刻**调用（同一轮同步代码里，不给别的请求插队的机会），
 * 拒绝/回放/无变更一律原样返回或只挂一个"为什么没改"。
 */
export function withTenureTitle(ctx, options = {}) {
  const receipt = options.receipt
  try {
    if (!receipt || typeof receipt !== 'object' || receipt.ok !== true) return receipt
    if (receipt.replayed === true) {
      return { ...receipt, sessionTitle: { attempted: false, reason: 'replayed', hint: '同号重放：账本没有再变，标题也不再改（避免盖掉用户后来手动改的名字）。' } }
    }
    if (receipt.wrote !== true) {
      const changed = receipt.detail && receipt.detail.changed === false
      return { ...receipt, sessionTitle: { attempted: false, reason: changed ? 'no-change' : 'no-write', hint: '这次操作没有写账本，没有任职变化可反映到标题上。' } }
    }
    const stateDir = textOf(options.stateDir) || stateRoot(options.config && options.config.stateDir)
    return { ...receipt, sessionTitle: applyTenureTitle(ctx, { kind: options.kind, receipt, stateDir }) }
  } catch (error) {
    // 连 withTenureTitle 自己都不许把回执变坏：原字段一个不动，只补一行原因。
    return { ...(receipt && typeof receipt === 'object' ? receipt : {}), sessionTitle: { attempted: false, reason: 'internal-error', error: messageOf(error) } }
  }
}
