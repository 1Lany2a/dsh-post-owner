/**
 * ⚠️ 本文件属于 **L3 宿主适配层**（内核解耦 wave4，2026-11-06 从 `lib/core/` 整文件搬来）。
 *
 * 为什么它不在 core：它干的活是"用 dsh 的 sessionController / agents 造会话、拉活、接线"——
 * 全是宿主能力，一行都不是体系治理规则。它 2,522 行里 97 处碰 `ctx`，占 core 全部 ctx 触碰的 42%。
 *
 * 内核（`lib/core/`）不许 import 本文件。依赖方向只能是 adapters → core，不许反过来。
 *
 * 搬家方式：**纯移动、零逻辑改动**——只把 7 条相对 import 从 `./x.js` 改成 `../../core/x.js`，
 * 其余逐字保留。`test/session-factory-move.test.mjs` 用"剥掉 import/注释后正文逐字相等"钉着这一点。
 */
/**
 * dsh-domain-bridge — create_domain_session, wake wiring and the three model-dispatch tools.
 *
 * Split out of the single-file lib/bridge.js in v0.6.3 (pure move: no behaviour change).
 * The package entry point stays lib/bridge.js, which re-exports this module.
 */

import fs from 'node:fs'
import path from 'node:path'
import { TRACE_ID, TRACE_ID_V042, TRACE_ID_V061, loadIndex, emptyIndex, shortId, describe, dutyMap, textOf, normalizeModelConfig, isFullSessionId, isSessionIdLike, stateRoot, messageOf, dirLabelOf } from '../../core/shared.js'
import { liveTopLevel } from './host-glue.js'
import { warn, tool } from './tools.js'
import { domainEnvelope, domainMessage } from './messaging.js'
// 1.0（T16a-1 断账）：不再 import `domainAlreadyOwnedHint` / `domainOwnedOverrideHint`
// ——"建会话顺手接手/覆盖"那套话术随 `allowExistingOwner` 一起删掉了。
// 2.0（T16 收尾）：`resolveModelSessionTarget()` 也换到账本了 —— 至此本文件**一次都不读旧声明册/
// 注册册**。旧的四步解析（声明优先 → 声明的会话不在线 → 按索引标注猜人 → 多在线报警）全部下线：
// 1.0 的 `claim` 只写 `posts.json`，任何"从索引标注推断谁在岗"的路径都会给出与账本不同的第二个答案。
import { splitDomainTarget, projectFromCwd, dutiesOf, resolvePostByLedger } from '../../core/identity.js'
import { readBook, postInfo } from '../../core/posts.js'
import { buildHandoffCard, cardFromBrief, handoffTaskText } from '../../core/handoff-card.js'
// A+C（2026-11-12）：骨架位置（PROJECT.md 到底在哪）的唯一解析入口 —— 不再拼 `cwd/PROJECT.md`。
import { resolveProjectFacts } from '../../core/project-facts.js'
import { successorBrief } from '../../core/successor-text.js'

export function getSessionController(ctx) {
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get('sessionController') : undefined
    if (viaGet && typeof viaGet.create === 'function') return viaGet
  } catch {
    /* fall through to the property read */
  }
  try {
    const direct = ctx?.sessionController
    if (direct && typeof direct.create === 'function') return direct
  } catch {
    /* treat as unavailable */
  }
  return null
}

/**
 * Optional lookup of the host Workspace registry. Exactly the same contract as
 * getSessionController: NEVER hard-injected (a deployment without the service must still load),
 * resolved at call time, and a missing service degrades into an honest report.
 *
 * Evidence (dsh 0.2.0-rc.2 source, read-only):
 *   - dsh-tool-cordis/lib/types/api-catalog.js:3616 key:'workspaceRegistry' - same catalog that
 *     already lists sessionController (:1838); pinSession signature at :3669, resolveByPath at
 *     :3681.
 *   - dsh-workspace/lib/index.js:576-587 pinSession(sessionId): Promise<void> (idempotent,
 *     durable, rejects an archived or unknown session).
 *   - dsh-workspace/lib/index.js:635-638 async resolveByPath(path): Promise<Workspace|undefined>
 *     (pure read: a missing path rejects during realpath, an unowned directory returns undefined).
 * Precedent in this very profile: dsh-mnemon/lib/index.js:10142-10147 resolves it at call time
 * through `ctx.get("workspaceRegistry")` and never throws when it is absent.
 */
export function getWorkspaceRegistry(ctx) {
  const usable = (service) =>
    Boolean(service) &&
    (typeof service.pinSession === 'function' ||
      typeof service.resolveByPath === 'function' ||
      typeof service.list === 'function')
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get('workspaceRegistry') : undefined
    if (usable(viaGet)) return viaGet
  } catch {
    /* fall through to the property read */
  }
  try {
    const direct = ctx?.workspaceRegistry
    if (usable(direct)) return direct
  } catch {
    /* treat as unavailable */
  }
  return null
}

/**
 * Find the Workspace that ALREADY owns this directory. Pure read - this never calls
 * workspaceRegistry.create(), because a new workspace is prepended to the user's durable group
 * order and we are not allowed to invent a project group out of a cwd.
 *
 * `lookup` is a stable token the caller reports verbatim:
 *   resolved-by-path | resolved-from-list | no-workspace-for-path | resolve-failed |
 *   workspaceRegistry-unavailable
 */
export async function findWorkspaceFor(ctx, cwd) {
  const registry = getWorkspaceRegistry(ctx)
  if (!registry) {
    return { registry: null, workspace: null, lookup: 'workspaceRegistry-unavailable', lookupError: null }
  }
  try {
    if (typeof registry.resolveByPath === 'function') {
      const hit = await registry.resolveByPath(cwd)
      return {
        registry,
        workspace: hit || null,
        lookup: hit ? 'resolved-by-path' : 'no-workspace-for-path',
        lookupError: null,
      }
    }
    // Fallback for a build without resolveByPath: match the canonical path against list().
    let want
    try {
      want =
        typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(cwd) : fs.realpathSync(cwd)
    } catch {
      want = path.resolve(cwd)
    }
    const rows = typeof registry.list === 'function' ? registry.list() : []
    const hit = (Array.isArray(rows) ? rows : []).find((row) => row && String(row.path) === want) || null
    return {
      registry,
      workspace: hit,
      lookup: hit ? 'resolved-from-list' : 'no-workspace-for-path',
      lookupError: null,
    }
  } catch (error) {
    return { registry, workspace: null, lookup: 'resolve-failed', lookupError: messageOf(error) }
  }
}

/**
 * Tell apart the two halves of `sessionController.create()` when it throws.
 *
 * create() runs agents.ensureSession() first and workspace.attachSession() second
 * (dsh-api-session-controller/lib/index.js:697 then :701-708). The attach half throws
 * RemoteError("session/workspace-attach-failed", ...) carrying {sessionId, workspaceId} - and by
 * then the session ALREADY EXISTS. So the normal "workspaceId failed => retry with cwd" degrade
 * must NOT fire here: retrying would leave a second, orphan session behind. Detect the marker and
 * hand back whatever identity the host reported so the caller keeps the session, skips the retry
 * and reports "created but not grouped".
 *
 * Discrimination is by `code`, never by instanceof (dsh-typert-protocol/lib/types/remote-error.js:7):
 * RemoteError carries {code, details, isDSHRemoteError}. The message test is a last-resort
 * fallback for a realm that only preserved the text.
 */
export function attachFailureOf(error) {
  try {
    const code = typeof error?.code === 'string' ? error.code : ''
    const message = messageOf(error)
    const marked = code === 'session/workspace-attach-failed' || /\/workspace-attach-failed$/.test(code)
    if (!marked && !/was created but could not attach to workspace/.test(message)) return null
    const fromDetails =
      typeof error?.details?.sessionId === 'string' && error.details.sessionId ? error.details.sessionId : ''
    const fromMessage = (message.match(/session "([^"]+)" was created/) || [])[1] || ''
    return {
      sessionId: fromDetails || fromMessage || null,
      code: code || 'session/workspace-attach-failed',
      error: message,
    }
  } catch {
    return null
  }
}

/** Last path segment of a directory, for the "type it in the sidebar search box" fallback. */
export const TITLE_MAX_BYTES = 80
export const RETIRED_PREFIX = '（已退役）'
/** 「关掉这一步」的统一写法（工具参数 / 配置都认这几个词）。 */
export const OFF_SWITCHES = ['none', 'keep', 'skip']

export function offSwitch(value) {
  const text = value === undefined || value === null ? '' : String(value).trim()
  return text === '' || OFF_SWITCHES.includes(text.toLowerCase())
}

export function utf8Bytes(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

/** 压成标题能用的单行：换行折成空格、连续空白压成一个，再按字节预算截断（不切开多字节字符）。 */
export function clipToBytes(text, maxBytes) {
  const flat = String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim()
  if (!(maxBytes > 0)) return ''
  let out = ''
  let used = 0
  for (const ch of flat) {
    const size = Buffer.byteLength(ch, 'utf8')
    if (used + size > maxBytes) break
    out += ch
    used += size
  }
  return out
}

/** 本地时间戳 `2026-10-12 23:30`（不带秒：80 字节的标题里每一字节都要花在信息上）。 */
export function minuteStamp(date) {
  const two = (n) => String(n).padStart(2, '0')
  return (
    date.getFullYear() +
    '-' +
    two(date.getMonth() + 1) +
    '-' +
    two(date.getDate()) +
    ' ' +
    two(date.getHours()) +
    ':' +
    two(date.getMinutes())
  )
}

/** 形如 `[docs] 2026-10-12 23:30 · 一句话简介`：时间戳前置，简介吃剩下的字节预算。 */
export function domainSessionTitle(domain, summary, date) {
  const prefix = '[' + String(domain ?? '岗位') + '] ' + minuteStamp(date) + ' · '
  const budget = TITLE_MAX_BYTES - utf8Bytes(prefix)
  return prefix + clipToBytes(summary, budget > 4 ? budget : 0)
}

/** 主会话层的标题：`【体系】2026-10-20 23:30 · 一句话` / `【项目】…`（不写成岗位的 `[system]` 形状）。 */
export function mainLayerTitle(layer, summary, date) {
  const prefix = (layer === 'system' ? '【体系】' : '【项目】') + minuteStamp(date) + ' · '
  const budget = TITLE_MAX_BYTES - utf8Bytes(prefix)
  return prefix + clipToBytes(summary, budget > 4 ? budget : 0)
}

/** 退役/交接用的标题：标记**前置**，原标题被顶到后面（真被裁也是裁尾巴）。 */
export function retiredTitle(existing) {
  const base = clipToBytes(existing, TITLE_MAX_BYTES)
  return clipToBytes(RETIRED_PREFIX + (base ? ' ' + base : ''), TITLE_MAX_BYTES)
}

/** 从 Agent 取它背后的 Session 对象：rename/set 这些服务要的是 Session，不是 sessionId。 */
export function sessionOf(agent) {
  try {
    const session = agent?.session
    return session && typeof session === 'object' ? session : null
  } catch {
    return null
  }
}

/** 把目标解析成「仍 live 的 Agent」：给 Agent 直接用，给 id 就查（查不到 / 窗口已关 ＝ null）。 */
export function liveAgentOf(ctx, target) {
  if (target && sessionOf(target)) return target
  if (typeof target === 'string' && target) {
    try {
      const agent = ctx?.agents?.get?.(target) ?? null
      return sessionOf(agent) ? agent : null
    } catch {
      return null
    }
  }
  return null
}

/** 可选：权限档服务。契约同 getSessionController —— 不注入、调用时解析、缺失即降级。 */
export function getPermissionPresets(ctx) {
  const usable = (service) =>
    Boolean(service) && typeof service.set === 'function' && typeof service.resolve === 'function'
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get('permissionPresets') : undefined
    if (usable(viaGet)) return viaGet
  } catch {
    /* fall through to the property read */
  }
  try {
    const direct = ctx?.permissionPresets
    if (usable(direct)) return direct
  } catch {
    /* treat as unavailable */
  }
  return null
}

/** 可选：标题服务（rename 要求目标会话仍 live；调用点必须兜住它的抛错，本函数只管取服务）。 */
export function getSessionTitle(ctx) {
  const usable = (service) => Boolean(service) && typeof service.rename === 'function'
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get('sessionTitle') : undefined
    if (usable(viaGet)) return viaGet
  } catch {
    /* fall through to the property read */
  }
  try {
    const direct = ctx?.sessionTitle
    if (usable(direct)) return direct
  } catch {
    /* treat as unavailable */
  }
  return null
}

/**
 * 把某个**仍 live** 的会话标题标成「（已退役）」。硬限制：sessionTitle.rename 要求会话仍 live
 * （api-catalog.js:2409），窗口已关或 dsh 重启过就改不了 ⇒ 如实回报，**绝不为了改个标题去
 * resume/唤醒一个会话**。标记前置，超 80 字节时被裁的是尾部。本函数永不抛错。
 */
export function markRetired(ctx, target, trigger) {
  const out = { attempted: true, trigger: trigger ?? null }
  try {
    const agent = liveAgentOf(ctx, target)
    const session = sessionOf(agent)
    if (!session) {
      return {
        ...out,
        ok: false,
        reason: 'not-live',
        hint: '会话不在线（窗口已关 / dsh 重启过），不为了改标题把它唤醒。',
      }
    }
    const titles = getSessionTitle(ctx)
    if (!titles) return { ...out, ok: false, reason: 'sessionTitle-unavailable' }
    let existing = ''
    try {
      const snapshot = typeof titles.get === 'function' ? titles.get(session) : null
      existing = snapshot && typeof snapshot.title === 'string' ? snapshot.title : ''
    } catch {
      existing = ''
    }
    if (existing.includes(RETIRED_PREFIX)) {
      return { ...out, ok: true, skipped: 'already-retired', title: existing }
    }
    const next = retiredTitle(existing)
    titles.rename(session, next)
    return { ...out, ok: true, previousTitle: existing || null, title: next }
  } catch (error) {
    return { ...out, ok: false, reason: 'rename-failed', error: messageOf(error) }
  }
}

/**
 * v0.9.0（2026-10-28，D1）：「退役顺手降档」——能降就降，拿不到就如实说。
 *
 * 权限不是配置，是**会话日志里的事件**（`permission/preset` / `sandbox/mode` / `approval/policy`），
 * 写入口就是 `permissionPresets.set(session, name)`；它要一个 **Session 对象**，所以只有目标仍 live
 * 时才降得动（窗口关着 / 离线 ⇒ 拿不到句柄，如实回 `no-session-handle`）。
 *
 * ⚠️ 三个必须记住的边界：
 *   ① `read-only` 档**自带 approval=ask** ⇒ 光降 sandbox 不够，必须**同时**把 approval 压成 `never`
 *      （否则模型还能申请 escalation 让人点同意）。approval 没压下去 ⇒ 本函数**不报** `permissionDowngraded`。
 *   ② 只影响该会话**后续回合**：正在跑的那一轮不会被打断。
 *   ③ **不是硬隔离**：只约束走 ctx.fs / bash / pwsh 的工具；插件自己用 node:fs 写盘绕得过去，
 *      人也随时能手动改回来 —— 所以两道闸（core/retire.js）不能省，降档只是加成。
 *
 * 永不抛：拿不到句柄 / 服务缺失 / set 抛错都降级成 `{permissionDowngraded:false, reason, hint}`，
 * **绝不**让退役整体失败（调用方先写判据、再调本函数、最后只把结果写进回执）。
 */
export function downgradeRetiredSession(ctx, target) {
  const out = {
    attempted: true,
    permissionDowngraded: false,
    preset: null,
    approval: null,
    method: null,
    reason: null,
    error: null,
    hint: null,
  }
  try {
    const agent = liveAgentOf(ctx, target)
    const session = sessionOf(agent)
    if (!session) {
      return {
        ...out,
        reason: 'no-session-handle',
        hint:
          '拿不到目标会话的 Session 对象（窗口关着 / 已离线）⇒ 权限档没动：' +
          '**只收回了协作命令，它的写盘能力没被收回**（要收获得等它被拉活，或人在面板上手动改）。',
      }
    }

    // ── ① sandbox → read-only。首选权限档服务；部署里没配 `read-only` 档时直接写 sandbox 事件
    //      （同一个 durable representation，不是第二套机制）。
    let presetOk = false
    let presetReason = null
    let presetError = null
    const presets = getPermissionPresets(ctx)
    if (!presets) {
      presetReason = 'permissionPresets-unavailable'
    } else {
      try {
        presets.resolve('read-only')
        presets.set(session, 'read-only')
        presetOk = true
        out.preset = 'read-only'
        out.method = 'preset'
      } catch (error) {
        try {
          if (typeof session.append === 'function') {
            session.append('sandbox/mode', { mode: 'read-only' })
            presetOk = true
            out.preset = 'read-only'
            out.method = 'direct-sandbox-event'
          } else {
            presetReason = 'read-only-not-available'
          }
        } catch (inner) {
          presetReason = 'set-failed'
          presetError = messageOf(inner)
        }
      }
    }

    // ── ② approval → never（**必须**，见边界 ①）。有 `approval` 服务就用它的 setPolicy（会顺手
    //      给会话注入一条「策略已变」的消息，让模型当场看到）；没有就直接写 approval/policy 事件。
    let approvalOk = false
    let approvalReason = null
    let approvalError = null
    try {
      let approval = null
      try {
        approval = typeof ctx?.get === 'function' ? ctx.get('approval') : ctx?.approval
      } catch {
        approval = null
      }
      if (approval && typeof approval.setPolicy === 'function') {
        approval.setPolicy(agent, 'never')
        approvalOk = true
        out.approval = 'never'
      } else if (typeof session.append === 'function') {
        session.append('approval/policy', { policy: 'never' })
        approvalOk = true
        out.approval = 'never'
      } else {
        approvalReason = 'approval-unavailable'
      }
    } catch (error) {
      approvalReason = 'approval-set-failed'
      approvalError = messageOf(error)
    }

    if (presetOk && approvalOk) {
      warn(
        `[${TRACE_ID_V042}] 退役降档：${String(target)} ⇒ sandbox=read-only（${out.method}）＋ approval=never。` +
          `只影响后续回合；正在跑的那一轮不中断；人仍可手动改回。`,
      )
      return {
        ...out,
        permissionDowngraded: true,
        reason: null,
        hint:
          '已把它的权限档降到 read-only 并把 approval 压成 never（只影响**后续**回合；正在跑的那一轮不中断；' +
          '人随时能手动改回来）。⚠️ 这不是硬隔离：插件自己写盘不走会话权限档，所以命令/工具两道闸仍然有效。',
      }
    }
    const reason = presetReason || approvalReason || 'downgrade-incomplete'
    warn(`[${TRACE_ID_V042}] 退役降档失败：${String(target)} ⇒ ${reason}（退役本身照常成功，判据已写）。`)
    return {
      ...out,
      permissionDowngraded: false,
      reason,
      error: presetError || approvalError || null,
      hint:
        `权限档**没降成**（${reason}）⇒ 它的写盘能力没被收回，**只收回了协作命令**。` +
        '要收就得等它被拉活后重试，或人在面板上手动改。',
    }
  } catch (error) {
    return { ...out, reason: 'downgrade-failed', error: messageOf(error), hint: '降档整体失败（退役本身不受影响）：写盘能力没被收回，只收回了协作命令。' }
  }
}

/**
 * 找出"调用者其实想投、但它现在没有活 Agent"的那个会话 id（只给**显式 wake** 用）。
 *
 * 1.0（T17 收尾）：旧实现先读**在任声明册**（`matchDeclaration`）。声明册不再是真值，那段删掉；
 * **也不拿账本在这里补一个"岗位 → 负责人"**：显式 `wake` 的公开契约一直是
 * 「只认完整 session id」（短号拉不活），而"岗位有主但负责人离线 ⇒ 先拉活再投"是 `autoWake`/A 案
 * 那条独立路径（它自己从账本拿 ownerSessionId，不经过本函数）。在这里顺手扩一个能力＝改工具面，
 * 没被要求，所以只做减法。
 *
 * 只在这一种情况下给 id：target 本身就是**完整会话 id**（`session-<uuid>` 或裸 uuid）⇒ 原样返回。
 * ⚠️ 短号（sess-xxxxxxxx）**不能**直接 resume：`sessionController.resume` 要完整 id，喂短号会抛
 *    ApiSessionNotFound。这里**故意不猜、也不去索引里反查前缀**（避免猜错把别的会话拉起来）。
 */
export function offlineCandidateId(rawTarget) {
  const target = String(rawTarget ?? '').trim()
  if (!target) return { id: null, why: 'missing-target' }
  // 完整会话 id 形态 ⇒ 原样返回（短号 / 岗位名一律不猜）。
  if (/^(session-)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(target)) {
    return { id: target, why: 'session-id' }
  }
  return { id: null, why: 'not-a-full-session-id' }
}

// --------------------------------------------------- v0.4.1 wake wiring (the {{model}} fix)

/**
 * 可选取用一个宿主服务。与 getSessionController / getWorkspaceRegistry 同一套契约：
 * **不注入**、调用时解析、`ctx.get(name)` 优先、属性读取兜底、拿不到就是 null（绝不抛）。
 * `usable` 是「这个服务真的能用吗」的判据（判据必须是 `typeof x.method === 'function'`，
 * 不是"源码里有这个方法"——v0.3.5 的教训）。
 */
export function optionalService(ctx, name, usable) {
  try {
    const viaGet = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
    if (usable(viaGet)) return viaGet
  } catch {
    /* fall through to the property read */
  }
  try {
    const direct = ctx?.[name]
    if (usable(direct)) return direct
  } catch {
    /* treat as unavailable */
  }
  return null
}

/** 存档读取服务（`ctx.sessionQuery.readSession(id)` → `{session, inheritedEventCount, events}`）。 */
export function getSessionQuery(ctx) {
  return optionalService(ctx, 'sessionQuery', (service) => Boolean(service) && typeof service.readSession === 'function')
}

/** agent preset 服务（宿主在 resume 前就是用它 `resolve` + `mount` 把 preset 挂回去的）。 */
export function getAgentPresets(ctx) {
  return optionalService(ctx, 'agentPresets', (service) => Boolean(service) && typeof service.mount === 'function')
}

/**
 * 从**存档**里读这次拉活需要的两样东西（只读、永不抛）：
 *   - `config`：宿主尚未应用的显式模型选择，或上一次实际请求使用的模型。
 *     模型选择由 `model/selection` 记录。同一选择进入请求后，保留最后使用的选择。
 *     请求头记录的适配器默认推理强度不属于会话的显式选择。
 *   - `presetId`：存档 header 的 `agentPreset`（SessionHeader 的公开可选字段）。
 * 读不到（服务没挂 / 会话不存在 / 读失败）⇒ 一律 `source:'none'`，**不是错误**。
 */
export async function archivedWakeSources(ctx, sessionId) {
  const out = { config: null, presetId: null, source: 'none', error: null }
  const query = getSessionQuery(ctx)
  if (!query) return out
  try {
    const read = await query.readSession(sessionId)
    const events = Array.isArray(read?.events) ? read.events : []
    let pending = null
    let lastUsed = null
    for (const event of events) {
      if (event?.type === 'model/selection') {
        pending = modelSelectionOf(event.data)
      } else if (event?.type === 'request/header') {
        const header = event.data?.header
        const config = header?.config
        if (!config) continue
        const { reasoningEffort, ...route } = config
        lastUsed = modelSelectionOf(header.adapterDefaults?.reasoningEffort === true ? route : { ...route, reasoningEffort })
        if (sameModelChoice(pending, lastUsed)) pending = null
      }
    }
    out.config = pending ?? lastUsed
    out.source = pending ? 'session-selection' : lastUsed ? 'session-header' : 'none'
    const preset = read?.session?.agentPreset
    if (typeof preset === 'string' && preset.trim()) out.presetId = preset.trim()
  } catch (error) {
    out.error = messageOf(error)
  }
  return out
}

/**
 * 解析一次「拉活接线」。**分级取源，取不到就不传，绝不猜**：
 *   - `agentOptions`（必需的那半）：① `ctx.agentDefaultModel.currentSelection()` ⇒
 *     ② 存档里最近一条 `request/header` 的 config ⇒ ③ 空（`source:'none'`）。
 *   - `selection`（`setup` 里装的那半）：**② 优先于 ①** —— 与宿主的 `selectionFor()` 对齐
 *     （api-session-controller:286-298：pending → 上次请求头 → 默认选择）。这样"该会话自己上次用的
 *     模型"赢过"全局默认模型"，不会因为拉活而静默换模型。
 *   - `presetId`：存档 header 的 `agentPreset`（挂回 preset 用）。
 * 全部失败方向都是 `null`/`'none'`——本函数**永不抛错**。
 */
export async function resolveWakeWiring(ctx, sessionId) {
  let defaultSelection = null
  try {
    const picked = ctx?.agentDefaultModel?.currentSelection?.()
    if (picked && picked.provider && picked.model) {
      defaultSelection = {
        provider: String(picked.provider),
        model: String(picked.model),
        ...(picked.reasoningEffort === undefined ? {} : { reasoningEffort: picked.reasoningEffort }),
      }
    }
  } catch {
    defaultSelection = null
  }
  const archived = await archivedWakeSources(ctx, sessionId)
  const wiring = {
    agentOptions: null,
    agentOptionsSource: 'none',
    selection: archived.config ?? defaultSelection,
    selectionSource: archived.config ? archived.source : defaultSelection ? 'ctx.agentDefaultModel' : 'none',
    presetId: archived.presetId,
    archiveError: archived.error,
  }
  if (defaultSelection) {
    wiring.agentOptions = { provider: defaultSelection.provider, model: defaultSelection.model }
    wiring.agentOptionsSource = 'ctx.agentDefaultModel'
  } else if (archived.config) {
    wiring.agentOptions = { provider: archived.config.provider, model: archived.config.model }
    wiring.agentOptionsSource = 'session-header'
  }
  return wiring
}

/**
 * 复刻宿主 `installModelSelection` 的两条 waterfall（dsh-agent/lib/index.js:166-192）——
 * 只用**公开的** `agentCtx.on`，不 import 核心内部（静态包新增 import 一旦解析失败是在模块加载期抛，
 * 兜不住）。它管两件事：① 系统提示组装时把 `provider`/`model` 两个变量补上（`{{model}}` 的兜底）；
 * ② 请求路由时用选中的 provider/model 覆盖。
 * 与宿主版本的差别（刻意简化）：不装第三条 `agent/pre-step` 的「换模型通知」
 * 持久事件，也不用 assembled 快照——我们的 selection 在会话存活期内是常量，不存在并发切换。
 */
export function installWakeSelection(agentCtx, selection, preservePreparedModel = false) {
  agentCtx.on('system-prompt/assemble', async (_assembly, _context, next) => {
    const selected = selection
    const assembled = await next()
    if (selected === null || selected === undefined) return assembled
    if (preservePreparedModel && assembled.variables?.provider && assembled.variables?.model) return assembled
    return {
      ...assembled,
      variables: { ...assembled.variables, provider: selected.provider, model: selected.model },
    }
  })
  agentCtx.on('agent/request', async (_payload, next) => {
    const resolved = await next()
    if (selection === null || selection === undefined) return resolved
    if (preservePreparedModel && resolved.provider && resolved.model) return resolved
    const { reasoningEffort: _inheritedEffort, ...withoutInheritedEffort } = resolved
    return {
      ...withoutInheritedEffort,
      provider: selection.provider,
      model: selection.model,
      ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }),
    }
  })
}

/**
 * 造 `resume` 的 `setup`（best-effort，**整段 try/catch，失败只记不抛**）：
 *   ① 装模型选择（`installWakeSelection`）；② 把该会话的 preset 挂回去（`resolve` 再 `mount`）。
 * 没有可挂的东西 ⇒ 返回 `null`（回执报 `setup:'skipped'`，绝不让宿主白跑一次空回调）。
 * 抛错 ⇒ 回执报 `setup:'failed'` + `setupError`，**resume 本身照常成立**（agentOptions 那半已经够
 * 把 100ms 崩溃解掉；这一步只是"装配更完整"）。
 */
export function buildWakeSetup(ctx, wiring, setupState) {
  const wantsSelection = Boolean(wiring?.selection)
  const wantsPreset = Boolean(wiring?.presetId)
  if (!wantsSelection && !wantsPreset) return null
  return async (agentCtx) => {
    try {
      if (wantsSelection && agentCtx && typeof agentCtx.on === 'function') {
        installWakeSelection(agentCtx, wiring.selection, wiring.preservePreparedModel === true)
        setupState.selection = true
      }
      const presets = getAgentPresets(ctx)
      if (wantsPreset && presets) {
        let presetId = wiring.presetId
        if (typeof presets.resolve === 'function') {
          const resolved = await presets.resolve(presetId)
          if (resolved && resolved.id) presetId = resolved.id
        }
        await presets.mount(agentCtx, presetId)
        setupState.preset = true
      }
      setupState.status = 'applied'
    } catch (error) {
      setupState.status = 'failed'
      setupState.error = messageOf(error)
    }
  }
}

/**
 * 把一条**已存在但当前没有活 Agent** 的会话从存档里拉起来（= GUI 里"点一下才活"的那个动作）。
 *
 * 依据（dsh 0.2.0-rc.2 只读实测）：
 *   - `ctx.sessionController.resume(sessionId)`（dsh-api-session-controller/lib/index.js:377-398）：
 *     不给第二个参数时它会 `sessionQuery.observeSession(sessionId)` 读存档、再 `resumeObserved`
 *     重新组装 Agent（:399-402，要求 header.cwd 存在）；**子代理会话会被拒**
 *     （hasApiSessionSubagentOwner ⇒ ApiSessionSubagentOwnership，:401）；会话不存在抛
 *     ApiSessionNotFound（:395）；同一会话的并发 resume 有去重（:226）。
 * ⚠️ resume 只构造 Agent，**不会自己跑一轮**；但它会不会顺带处理 inbox 里堆着的待办，需要真机确认
 *     —— 探测档就是为这一条存在的。本函数只管拉活，永不抛错。
 *
 * **v0.4.1（关键）**：`wiring`（`resolveWakeWiring` 的结果）里的 `agentOptions`/`selection`/`presetId`
 *   必须一起传下去——v0.4.0 及以前这里是**裸传 `{resumeSessionId}`**，于是拉起来的会话
 *   `agent.options.model` 是 `undefined`、persona 段里的 `{{model}}` 没值 ⇒ `turn/start` 后 100ms 内
 *   `turn/end{kind:'error'}`。`gate.requireWiring=true`（＝"这次真会跑回合"）而接线又取不到时，
 *   **本函数直接拒绝拉活**（`reason:'no-wake-wiring'`，一次 `resume` 都不调）：拉起来也是 100ms 后崩，
 *   比明确不拉更糟。回执里的 `wakeWiring` 如实报「用的哪条取源 + setup 走到哪一步」。
 */
export async function resumeSession(ctx, sessionId, wiring, gate) {
  const started = Date.now()
  const setupState = { status: 'skipped', error: null, selection: false, preset: false }
  const out = {
    attempted: true,
    sessionId: sessionId ?? null,
    ok: false,
    reason: null,
    error: null,
    api: null,
    controllerFound: null,
    ms: 0,
    liveBefore: false,
    liveAfter: false,
    wakeWiring: null,
  }
  // 语义：`agentOptions` = provider/model 是**从哪条取源**来的（none = 两条都空）；
  //       `setup` = 我们真的传了那个 setup 回调、它又走到哪一步（applied/skipped/failed）。
  const wiringReceipt = () => ({
    agentOptions: wiring?.agentOptionsSource ?? 'none',
    setup: setupState.status,
    setupError: setupState.error,
  })
  if (!sessionId) {
    out.reason = 'missing-session-id'
    out.wakeWiring = wiringReceipt()
    return out
  }
  try {
    try {
      out.liveBefore = Boolean(ctx?.agents?.get?.(sessionId))
    } catch {
      out.liveBefore = false
    }
    if (out.liveBefore) {
      out.ok = true
      out.reason = 'already-live'
    } else if (!wiring?.agentOptions && gate?.requireWiring) {
      // ── v0.4.1 安全门：这次真会跑回合，可我们拼不出 provider/model ⇒ **一次都不拉**。
      out.reason = 'no-wake-wiring'
    } else {
      // ⚠️ v0.3.5 更正入口：**`ctx.agents.resume({resumeSessionId})` 才是插件这一侧可用的那个**。
      // 2026-10-12 真机探测实测：v0.3.4 用的 `sessionController.resume(sessionId)` 在插件侧**不存在**
      //（`getSessionController()` 拿到的是 `create` 可用的那个 façade，`typeof resume !== 'function'`
      // ⇒ 探测回 `resume-unsupported`）。权威依据：
      //   - api-catalog.js:196-200 `agents.resume(options: ResumeAgentOptions)`＝"Load a persisted
      //     session and resume an agent on it through the registered factory"；
      //   - ResumeAgentOptions（:6191-6192）＝ `{resumeSessionId, parentAgent?, agentOptions?, signal?, setup?}`；
      //   - 真机范本 dsh-acp/lib/index.js:714-723：`ctx.agents.resume({ resumeSessionId, agentOptions, signal, setup })`
      //     —— v0.4.0 以前这里注释写的是"不传也能拉起来"，**那句是错的**（真机 100ms 崩，见 CHANGELOG.md v0.4.1）。
      // 旧的 `sessionController.resume` 保留作第二候选（别的构建可能暴露），失败时如实回报是哪个入口。
      const agents = ctx?.agents
      if (agents && typeof agents.resume === 'function') {
        const request = { resumeSessionId: sessionId }
        if (wiring?.agentOptions) request.agentOptions = { ...wiring.agentOptions }
        const setup = buildWakeSetup(ctx, wiring, setupState)
        if (setup) request.setup = setup
        await agents.resume(request)
        out.ok = true
        out.api = 'agents.resume'
      } else {
        const controller = getSessionController(ctx)
        out.controllerFound = Boolean(controller)
        if (controller && typeof controller.resume === 'function') {
          // 这条入口**收不下** agentOptions/setup（它的签名只有 sessionId）⇒ 要跑回合时一样拒绝，
          // 不然就是"从另一个门裸拉活"，同样 100ms 崩。
          if (gate?.requireWiring) {
            out.reason = 'no-wake-wiring'
          } else {
            await controller.resume(sessionId)
            out.ok = true
            out.api = 'sessionController.resume'
          }
        } else {
          // 两个入口都不存在：**不要含糊其辞**——直接说"这台机器上没有能叫醒会话的 API"。
          out.reason = 'no-resume-api'
        }
      }
    }
  } catch (error) {
    out.ok = false
    out.reason = 'resume-failed'
    out.error = messageOf(error)
  }
  try {
    out.liveAfter = Boolean(ctx?.agents?.get?.(sessionId))
  } catch {
    out.liveAfter = false
  }
  if (out.ok && !out.liveAfter) {
    out.ok = false
    out.reason = 'resumed-but-no-agent'
  }
  out.ms = Date.now() - started
  out.wakeWiring = wiringReceipt()
  return out
}

export function modelSelectionOf(value) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const provider = textOf(value.provider)
    const model = textOf(value.model)
    if (!provider || !model) return null
    const reasoningEffort = textOf(value.reasoningEffort)
    return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
  } catch {
    return null
  }
}

/** Optional service with selectModel (the model-dispatch half of sessionController). */
export function getModelDispatchService(ctx) {
  return optionalService(ctx, 'sessionController', (service) => Boolean(service) && typeof service.selectModel === 'function')
}

/** Optional service with modelCatalog (preferred catalog source). */
export function getModelCatalogService(ctx) {
  return optionalService(ctx, 'sessionController', (service) => Boolean(service) && typeof service.modelCatalog === 'function')
}

/** Optional host global default model (read before selectModel, restored afterwards). */
export function getDefaultModelService(ctx) {
  return optionalService(
    ctx,
    'agentDefaultModel',
    (service) =>
      Boolean(service) &&
      (typeof service.currentSelection === 'function' || typeof service.saveSelection === 'function'),
  )
}

/** Optional session projections service (the `stateOf` reader; it needs a live Session OBJECT). */
export function getSessionProjections(ctx) {
  return optionalService(ctx, 'sessionProjections', (service) => Boolean(service) && typeof service.stateOf === 'function')
}

/** v0.6.1: optional per-session projection reader that takes a session ID (archived sessions included). */
export function getSessionProjectionsById(ctx) {
  return optionalService(ctx, 'sessionController', (service) => Boolean(service) && typeof service.projections === 'function')
}

/** v0.6.1: optional live-Session registry (`ctx.sessions.get(id)` - the host reads it the same way). */
export function getLiveSessions(ctx) {
  return optionalService(ctx, 'sessions', (service) => Boolean(service) && typeof service.get === 'function')
}

/** v0.6.1: the live Session OBJECT for a session id (ctx.sessions first, then the live Agent). Never throws. */
export function liveSessionObject(ctx, sessionId) {
  const id = textOf(sessionId)
  if (!id) return null
  const sessions = getLiveSessions(ctx)
  if (sessions) {
    try {
      const session = sessions.get(id)
      if (session && typeof session === 'object') return session
    } catch {
      /* fall through to the agent path */
    }
  }
  try {
    const agent = ctx?.agents && typeof ctx.agents.get === 'function' ? ctx.agents.get(id) : undefined
    const session = agent?.session
    if (session && typeof session === 'object') return session
  } catch {
    /* no live Session object for this id */
  }
  return null
}

/** Is `current` already the same choice we are about to apply (provider+model, optional effort)? */
export function sameModelChoice(current, wanted) {
  try {
    if (!current || typeof current !== 'object') return false
    if (textOf(current.provider) !== textOf(wanted.provider)) return false
    if (textOf(current.model) !== textOf(wanted.model)) return false
    const effort = textOf(wanted.reasoningEffort)
    return !effort || textOf(current.reasoningEffort) === effort
  } catch {
    return false
  }
}

/**
 * v0.6.1: strict equality of two normalized selections (`{provider, model, reasoningEffort?}`), used
 * to check what `saveSelection` actually left behind. Unlike `sameModelChoice` an ABSENT
 * reasoningEffort must match an absent one - a read-back with an extra effort is NOT the same write.
 */
export function exactModelChoice(left, right) {
  if (!left || !right) return false
  return (
    textOf(left.provider) === textOf(right.provider) &&
    textOf(left.model) === textOf(right.model) &&
    (textOf(left.reasoningEffort) || null) === (textOf(right.reasoningEffort) || null)
  )
}

/** Read the host global default once; a throw degrades to "no previous selection". */
export function currentGlobalDefault(defaults) {
  if (!defaults || typeof defaults.currentSelection !== 'function') return { raw: null, error: null }
  try {
    return { raw: defaults.currentSelection() ?? null, error: null }
  } catch (error) {
    return { raw: null, error: messageOf(error) }
  }
}

/**
 * The ONE implementation behind set_model and create_domain_session:
 *   record global default → selectModel → restore global default (only when it really differs).
 * Never throws. On host failure the host's own code (`session/writer-held`, ...) is preserved in
 * `reason`; the restore is still attempted and reported honestly in globalDefault.
 */
export async function applySessionModel(ctx, sessionId, wanted) {
  const provider = textOf(wanted?.provider)
  const model = textOf(wanted?.model)
  const reasoningEffort = textOf(wanted?.reasoningEffort)
  const out = {
    ok: false,
    sessionId: sessionId ?? null,
    applied: null,
    previous: null,
    globalDefault: { before: null, after: null, restored: false },
  }
  const dispatch = getModelDispatchService(ctx)
  if (!dispatch) {
    out.reason = 'api-unavailable'
    return out
  }
  if (!provider || !model) {
    out.reason = 'invalid-model'
    return out
  }
  const defaults = getDefaultModelService(ctx)
  const before = currentGlobalDefault(defaults)
  out.previous = modelSelectionOf(before.raw)
  out.globalDefault.before = out.previous
  if (before.error) out.globalDefault.beforeError = before.error

  const request = { sessionId, provider, model }
  if (reasoningEffort) request.reasoningEffort = reasoningEffort
  try {
    await dispatch.selectModel(request)
    out.ok = true
    out.applied = 'next-request'
  } catch (error) {
    // Keep the host failure code verbatim (`session/writer-held`, `session/not-found`, ...).
    out.reason = typeof error?.code === 'string' && error.code ? error.code : messageOf(error)
    out.error = messageOf(error)
  }

  // selectModel's background side effect (saveSelection of the new choice) is undone here.
  const mustRestore = Boolean(before.raw) && !sameModelChoice(before.raw, { provider, model, reasoningEffort })
  const chosen = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
  if (!mustRestore) {
    out.globalDefault.after = out.previous
    out.globalDefault.afterSource = before.raw ? 'unchanged' : 'no-previous'
  } else if (!defaults || typeof defaults.saveSelection !== 'function') {
    out.globalDefault.after = chosen
    out.globalDefault.afterSource = 'assumed-selected'
    out.globalDefault.error = before.error || 'agentDefaultModel-unavailable'
  } else {
    try {
      await defaults.saveSelection(before.raw)
      out.globalDefault.restored = true
      out.globalDefault.after = out.previous
      out.globalDefault.afterSource = 'restored-previous'
    } catch (error) {
      // Never pretend the restore worked: selectModel most likely left the choice as global default.
      out.globalDefault.after = chosen
      out.globalDefault.afterSource = 'assumed-selected'
      out.globalDefault.error = messageOf(error)
    }
  }
  return out
}

/**
 * 把 set_model / list_models 的 target 解析成**唯一**一个会话 id。只读、永不猜。
 *
 * 2.0（T16 收尾）：解析顺序换成 1.0 的模型——
 *   ① 完整会话 id（`session-…`）⇒ 直接用（最明确的形态，不查任何账）；
 *   ② 账本岗位（`项目:岗位` / 裸岗位名）⇒ 负责人的会话 id（**唯一真值**；
 *      空岗回 `post-vacant`、已终结回 `post-terminated`、跨项目重名回 `ambiguous-posts`）；
 *   ③ 活会话里的短号 / 片段匹配（`sess-xxxxxxxx` 或 id 片段）⇒ 唯一命中才收；
 *   ④ 都没有 ⇒ `target-unresolved`（**不再**按"索引标注"猜人）。
 *
 * 旧实现读旧声明册（`loadDeclarations` / `matchDeclaration`）、并在最后退回 `index-label`——
 * 那两步在 1.0 都会给出与账本不同的第二个答案，已整段删除。
 */
export function resolveModelSessionTarget(ctx, config, rawTarget) {
  const target = textOf(rawTarget)
  if (!target) return { ok: false, reason: 'missing-target' }
  if (isFullSessionId(target)) return { ok: true, sessionId: target, matchedBy: 'session-id', target }

  const index = loadIndex(config.indexFile)
  // 在任表只走一个出口（账本优先；账本缺席时退旧册，那是升级窗口）。
  let duties = new Map()
  try {
    duties = dutiesOf(config)
  } catch {
    duties = new Map()
  }
  let rows = []
  try {
    rows = liveTopLevel(ctx, index, duties)
  } catch {
    rows = []
  }

  // ② 账本岗位 → 负责人。会话 id 形态的 target 不参与这一步（拿去查岗位必然 miss，
  //    会把"这人不在线"错报成"这个岗位不存在"）。
  if (!isSessionIdLike(target)) {
    const bookRead = readBook(stateRoot(config.stateDir))
    if (!bookRead.ok) {
      // 账本读不懂 ⇒ 不知道岗位归谁。**不猜、也不假装岗位不存在**（与 send 的 fail-closed 同口径）。
      return { ok: false, reason: 'ledger-unreadable', error: bookRead.error }
    }
    if (bookRead.book) {
      const hit = resolvePostByLedger(bookRead.book, target)
      if (hit.status === 'ambiguous') {
        return { ok: false, reason: 'ambiguous-posts', candidates: (hit.candidates || []).map((post) => postInfo(post)) }
      }
      if (hit.status === 'terminated') {
        return { ok: false, reason: 'post-terminated', post: postInfo(hit.post) }
      }
      if (hit.status === 'hit') {
        const owner = textOf(hit.post.ownerSessionId)
        if (!owner) return { ok: false, reason: 'post-vacant', post: postInfo(hit.post) }
        return {
          ok: true,
          sessionId: owner,
          matchedBy: 'post',
          target: `${hit.post.project}:${hit.post.name}`,
          post: postInfo(hit.post),
          online: rows.some((row) => row.info.id === owner),
        }
      }
    }
  }

  // ③ 短号 / 片段：只在本轮活会话里找，唯一命中才收。
  const needle = target.toLowerCase()
  const byId = rows.filter((row) => {
    const id = String(row.info.id ?? '').toLowerCase()
    const short = String(row.info.shortId ?? '').toLowerCase()
    return (id && (id === needle || id.includes(needle))) || (short && short === needle)
  })
  if (byId.length === 1) return { ok: true, sessionId: byId[0].info.id, matchedBy: 'session-id', target }
  if (byId.length > 1) {
    return { ok: false, reason: 'ambiguous-session-id', candidates: byId.map((row) => row.info) }
  }

  return {
    ok: false,
    reason: 'target-unresolved',
    candidates: rows.map((row) => row.info),
    hint:
      `「${target}」既不是完整会话 id，也没有命中账本里的岗位 / 在线会话。` +
      `可写会话 id（session-<uuid> / sess-xxxxxxxx）或岗位键（项目:岗位 / 短名）。`,
  }
}

/** Array|map|single object -> [{id, name}] without inventing providers; junk entries are skipped. */
export function normalizeProviderRows(raw) {
  const list = Array.isArray(raw)
    ? raw
    : raw && Array.isArray(raw.providers)
      ? raw.providers
      : raw && typeof raw === 'object' && (raw.id || raw.name)
        ? [raw]
        : raw && typeof raw === 'object'
          ? Object.values(raw)
          : []
  const out = []
  for (const item of list) {
    if (typeof item === 'string') {
      const id = textOf(item)
      if (id) out.push({ id, name: id })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const id = textOf(item.id) || textOf(item.provider) || textOf(item.name)
    if (!id) continue
    out.push({ id, name: textOf(item.name) || id })
  }
  return out
}

/** Array|{models}|single model -> [{id, name, reasoning?}] preserving a JSON-safe reasoning flag. */
export function normalizeModelRows(raw) {
  const list = Array.isArray(raw)
    ? raw
    : raw && Array.isArray(raw.models)
      ? raw.models
      : raw && typeof raw === 'object' && (raw.id || raw.model || raw.name)
        ? [raw]
        : []
  const out = []
  for (const item of list) {
    if (typeof item === 'string') {
      const id = textOf(item)
      if (id) out.push({ id, name: id })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const id = textOf(item.id) || textOf(item.model) || textOf(item.name)
    if (!id) continue
    const row = { id, name: textOf(item.name) || id }
    if (item.reasoning !== undefined && item.reasoning !== null) {
      row.reasoning =
        typeof item.reasoning === 'boolean' || typeof item.reasoning === 'string'
          ? item.reasoning
          : Boolean(item.reasoning)
      if (Array.isArray(item.reasoning?.efforts)) {
        row.reasoningEfforts = item.reasoning.efforts.map((effort) => textOf(effort?.id)).filter(Boolean)
      }
    }
    out.push(row)
  }
  return out
}

/** "object" / "array" / "promise" / "null" / "string" ... - only for the diagnostic trail. */
export function rawShapeOf(value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (value && typeof value === 'object') return typeof value.then === 'function' ? 'promise' : 'object'
  return typeof value
}

/** One diagnostic line per catalog source attempt (pruned: the whole receipt must stay JSON-safe). */
export function catalogAttempt(attempts, source, state, extra) {
  const entry = { source, state }
  const note = textOf(extra)
  if (note) entry.note = note
  attempts.push(entry)
}

/**
 * Preferred source: `await ctx.sessionController.modelCatalog()`. v0.6.1 fixes the two things the
 * first real-machine run exposed:
 *   - it is ASYNC (`lib/index.js:3121` → `lib/types/catalog.js:10 buildModelCatalog`), so v0.6.0
 *     read a bare Promise and always reported `groups: []` / `routableProviders: null`;
 *   - an empty/unrecognized `groups` is NOT a usable catalog: `null` is returned so the caller can
 *     fall back to ctx.llm. A recognized-but-empty return still carries its `rawKeys` for diagnosis.
 */
export async function catalogFromController(ctx, attempts) {
  const source = 'sessionController.modelCatalog'
  const service = getModelCatalogService(ctx)
  if (!service) {
    catalogAttempt(attempts, source, 'no-service')
    return null
  }
  let raw
  try {
    raw = await service.modelCatalog()
  } catch (error) {
    catalogAttempt(attempts, source, 'threw', messageOf(error))
    return null
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    catalogAttempt(attempts, source, 'shape', rawShapeOf(raw))
    return null
  }
  const rawKeys = Object.keys(raw)
  const groups = (Array.isArray(raw.groups) ? raw.groups : []).map((group, index) => {
    const provider = textOf(group?.id) || textOf(group?.provider) || `group-${index + 1}`
    return {
      provider,
      name: textOf(group?.name) || provider,
      models: normalizeModelRows(group?.models),
    }
  })
  const failures = Array.isArray(raw.failures) ? raw.failures : null
  if (groups.length === 0) {
    catalogAttempt(attempts, source, 'empty-groups', `rawKeys=${rawKeys.join(',') || '(none)'}`)
    return {
      source,
      default: modelSelectionOf(raw.default),
      routableProviders: Array.isArray(raw.routableProviders) ? raw.routableProviders : null,
      groups: [],
      failures,
      rawKeys,
      empty: true,
    }
  }
  catalogAttempt(attempts, source, 'ok', `rawKeys=${rawKeys.join(',') || '(none)'}`)
  return {
    source,
    default: modelSelectionOf(raw.default),
    routableProviders: Array.isArray(raw.routableProviders)
      ? raw.routableProviders
      : groups.map((group) => group.provider),
    groups,
    failures,
    rawKeys,
    empty: false,
  }
}

/**
 * Fallback catalog: ctx.llm.listProviders() + listModels(provider), assembled exactly the way the
 * host's own buildModelCatalog does it (`catalog.js:11/14`) - including dropping providers that
 * expose no model at all. `listProviders()` is synchronous in the host and `listModels` is awaited;
 * both are accepted either way, and a model row may be `{id,name,reasoning?}` or a bare string.
 */
export async function catalogFromLlm(ctx, attempts) {
  const source = 'llm'
  const llm = optionalService(ctx, 'llm', (service) => Boolean(service) && typeof service.listProviders === 'function')
  if (!llm) {
    catalogAttempt(attempts, source, 'no-service')
    return null
  }
  try {
    const providers = normalizeProviderRows(await llm.listProviders())
    const groups = []
    const skipped = []
    for (const provider of providers) {
      let rawModels = []
      if (typeof llm.listModels === 'function') {
        try {
          rawModels = await llm.listModels(provider.id)
        } catch {
          rawModels = []
        }
      }
      const models = normalizeModelRows(rawModels)
      if (models.length === 0) {
        skipped.push(provider.id)
        continue
      }
      groups.push({ provider: provider.id, name: provider.name, models })
    }
    catalogAttempt(
      attempts,
      source,
      groups.length === 0 ? 'empty-groups' : 'ok',
      `providers=${providers.map((provider) => provider.id).join(',') || '(none)'}` +
        (skipped.length ? `;no-models=${skipped.join(',')}` : ''),
    )
    return {
      source,
      default: null,
      routableProviders: groups.map((group) => group.provider),
      groups,
      failures: null,
      rawKeys: providers.map((provider) => provider.id),
      empty: groups.length === 0,
    }
  } catch (error) {
    catalogAttempt(attempts, source, 'threw', messageOf(error))
    return null
  }
}

/**
 * The `session` half of list_models. v0.6.1 reads the REAL host interfaces, in order of reach:
 *   ① `ctx.sessionController.projections({sessionId}, signal)` (`lib/index.js:3280`,
 *      `@Remote('projections')` at `:2698`) → `{kind:'sequenced', asOfSeq, values}`, where
 *      `values.modelSelection` is the wire view `{lastUsed, next}` (`next` = pending ?? lastUsed).
 *      This takes a session ID and works for archived sessions too.
 *   ② the live Session OBJECT (`ctx.sessions.get(id)` - `lib/index.js:3323`; or
 *      `ctx.agents.get(id).session` - `lib/index.js:366`) + `ctx.sessionProjections.stateOf(session,
 *      'modelSelection')` → the host state `{lastUsed, pending}`. v0.6.0 passed the ID STRING here,
 *      which always threw: stateOf needs `session.header` / `session.snapshotEvents()`.
 * A resolution / read failure never turns list_models into an error - it comes back as `read`
 * (reported by the caller as `sessionRead`), so the failure mode is visible instead of silent.
 */
export async function sessionModelState(ctx, config, rawSession) {
  const target = textOf(rawSession)
  if (!target) return null
  const resolved = resolveModelSessionTarget(ctx, config, target)
  if (!resolved.ok || !resolved.sessionId) {
    return {
      read: {
        target,
        ok: false,
        reason: textOf(resolved.reason) || 'target-unresolved',
        tried: [],
        ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
      },
    }
  }
  const sessionId = resolved.sessionId
  const tried = []
  const failures = []

  // ① by-id projections: live AND archived sessions, no live Session object needed.
  const byId = getSessionProjectionsById(ctx)
  if (byId) {
    tried.push('sessionController.projections')
    const signal = typeof AbortController === 'function' ? new AbortController().signal : undefined
    if (!signal) {
      failures.push({ source: 'sessionController.projections', reason: 'no-abort-signal' })
    } else {
      try {
        const raw = await byId.projections({ sessionId }, signal)
        const wire = raw?.values?.modelSelection
        if (wire && typeof wire === 'object' && !Array.isArray(wire)) {
          return {
            session: {
              target: sessionId,
              matchedBy: resolved.matchedBy,
              lastUsed: modelSelectionOf(wire.lastUsed),
              // The wire view's `next` is the host's `pending ?? lastUsed`.
              pending: modelSelectionOf(wire.next),
              source: 'sessionController.projections',
              kind: raw.kind === 'migration-required' ? 'migration-required' : 'sequenced',
              ...(Number.isFinite(raw.asOfSeq) ? { asOfSeq: raw.asOfSeq } : {}),
            },
          }
        }
        failures.push({
          source: 'sessionController.projections',
          reason: raw === null ? 'session-not-found' : `no-modelSelection:${rawShapeOf(raw?.values?.modelSelection)}`,
        })
      } catch (error) {
        failures.push({ source: 'sessionController.projections', reason: messageOf(error) })
      }
    }
  }

  // ② a live Session object + the host projection registry.
  const projections = getSessionProjections(ctx)
  if (projections) {
    const session = liveSessionObject(ctx, sessionId)
    if (!session) {
      failures.push({ source: 'sessionProjections.stateOf', reason: 'no-live-session' })
    } else {
      tried.push('sessionProjections.stateOf')
      try {
        const state = projections.stateOf(session, 'modelSelection')
        if (state && typeof state === 'object' && !Array.isArray(state)) {
          const envelope =
            Object.prototype.hasOwnProperty.call(state, 'lastUsed') ||
            Object.prototype.hasOwnProperty.call(state, 'pending')
          return {
            session: {
              target: sessionId,
              matchedBy: resolved.matchedBy,
              lastUsed: modelSelectionOf(envelope ? state.lastUsed : state),
              pending: envelope ? modelSelectionOf(state.pending) : null,
              source: 'sessionProjections.stateOf',
            },
          }
        }
        failures.push({ source: 'sessionProjections.stateOf', reason: 'no-state' })
      } catch (error) {
        failures.push({ source: 'sessionProjections.stateOf', reason: messageOf(error) })
      }
    }
  }

  return {
    read: {
      target: sessionId,
      matchedBy: resolved.matchedBy,
      ok: false,
      reason: 'projection-unavailable',
      tried,
      ...(failures.length ? { failures } : {}),
    },
  }
}

export function buildListModelsTool(ctx, config) {
  return tool(
    'list_models',
    '**列出宿主当前可路由的模型目录**（v0.6.1 模型分派）。首选 `await ctx.sessionController.modelCatalog()`（**它是 async**；v0.6.1 修掉了 v0.6.0 少 await 导致 groups 恒空的 bug）；**groups 为空（或形状不认识）就退 `ctx.llm.listProviders()` + `listModels(provider)`**；两个来源都空 ⇒ 如实回 `{ok:true, source:"empty", groups:[], rawKeys:[…], note:"catalog-empty"}`（**不假装有内容**，rawKeys/attempts 供诊断）。`source` 如实写实际用了哪个来源（`sessionController.modelCatalog` / `llm` / `empty`）。可选 `session`：会话 id（`session-…` / `sess-…`）或岗位键（`项目:岗位` / 短名）——给了就额外读该会话的 `modelSelection` 投影（① `sessionController.projections({sessionId}, signal)`，活会话与存档会话都能读；② 退路＝活 Session 对象 + `sessionProjections.stateOf(session,"modelSelection")`），回执带 `session:{target,lastUsed,pending,source}`（`source:"sessionController.projections"` 那条路的 `pending` 是宿主 wire 视图的 `next`＝`pending ?? lastUsed`）；读不到就**不给 `session`**、改成如实报 `sessionRead:{ok:false,reason,tried,failures?}`，不报错。纯读：不改任何会话、不改全局默认。',
    {
      session: {
        type: 'string',
        description: '可选：想看它当前模型选择的会话 id（session-… / sess-…，可短号）或岗位键（项目:岗位 / 短名）。不给＝只列目录。',
      },
    },
    async (args, exec) => {
      try {
        const self = describe(exec?.agent, emptyIndex())
        const attempts = []
        const controller = await catalogFromController(ctx, attempts)
        let catalog = controller && !controller.empty ? controller : null
        if (!catalog) {
          const fallback = await catalogFromLlm(ctx, attempts)
          if (fallback && !fallback.empty) catalog = fallback
        }
        const defaults = getDefaultModelService(ctx)
        const globalDefault = modelSelectionOf(currentGlobalDefault(defaults).raw)
        const state = await sessionModelState(ctx, config, args.session)
        const sessionFields = {
          ...(state?.session ? { session: state.session } : {}),
          ...(state?.read ? { sessionRead: state.read } : {}),
        }
        // One source is the normal case; more than one means a fallback happened and the trail is
        // worth showing. Either way the empty case always carries it (that is its whole point).
        const rawKeys = controller?.rawKeys ?? []
        const showTrail = attempts.length > 1 || !catalog
        const diagnostic = showTrail ? { rawKeys, attempts } : {}
        if (!catalog) {
          return {
            ok: true,
            source: 'empty',
            default: globalDefault,
            routableProviders: null,
            groups: [],
            ...diagnostic,
            note: 'catalog-empty',
            ...sessionFields,
            self,
            hint:
              '两个目录来源都没给出可用分组：`sessionController.modelCatalog()` ' +
              '(rawKeys=' +
              (rawKeys.join(',') || '(none)') +
              ') 与 `llm.listProviders()`/`listModels()`（看 attempts 里每一步的 state）。' +
              '没有读到任何目录、也没有改任何模型。',
          }
        }
        return {
          ok: true,
          source: catalog.source,
          default: catalog.default || globalDefault,
          routableProviders: catalog.routableProviders,
          groups: catalog.groups,
          ...diagnostic,
          ...(catalog.failures && catalog.failures.length ? { failures: catalog.failures } : {}),
          ...sessionFields,
          self,
        }
      } catch (error) {
        return { ok: false, reason: 'unexpected-error', error: messageOf(error) }
      }
    },
  )
}

export function buildSetModelTool(ctx, config) {
  return tool(
    'set_model',
    '**改某个会话的模型（下一轮请求生效；跑着的 step 不换）**（v0.6.0 模型分派）。`target` 缺省＝调用者自己（拿不到调用者会话就报错要求显式传）；`target` 可写会话 id（`session-…` / `sess-…`）或岗位键（`项目:岗位` / 短名 ⇒ 走在任声明册解析成负责人会话）。执行顺序固定：**先记下宿主全局默认 → `selectModel` → 把全局默认恢复成刚记下的值**（`selectModel` 的副作用是在后台把这个选择写成全局默认）。回执如实写 `{ok, sessionId, target, applied:"next-request", previous, globalDefault:{before, after, restored}}`；恢复失败也照写 `restored:false` + 错误原因，绝不假装成功。传了 `reasoningEffort` 才一起传（不发明默认值）。`selectModel` 抛错时把宿主失败码原样带回（如 `session/writer-held`）。**子代理没有独立模型**（继承父会话实时路由），这里改不了它；本工具能改的只有会话级选择。宿主没有 `selectModel` ⇒ `{ok:false, reason:"api-unavailable"}`，不抛错。**目标是调用者自己时必须显式传 `allowSelf: true`**（否则回 `{ok:false, reason:"self-target-needs-allowSelf"}` 且一次服务都不调用）——改自己的模型会打断前缀缓存、让上下文重算，代价高，不默认允许。',
    {
      target: {
        type: 'string',
        description: '可选：会话 id（session-… / sess-…，可短号）或岗位键（项目:岗位 / 短名，解析到负责人会话）。不给＝调用者自己。',
      },
      provider: { type: 'string', description: '必填：provider id（见 list_models 的 groups[].provider）。' },
      model: { type: 'string', description: '必填：model id（见 list_models 的 groups[].models[].id）。' },
      reasoningEffort: { type: 'string', description: '可选：原样透传给 selectModel；不给就不传（不发明默认值）。' },
      allowSelf: {
        type: 'boolean',
        description:
          '可选，默认 false。当解析出来的目标是**调用者自己**时必须显式传 true 才放行——改自己的模型会打断前缀缓存、让上下文重算，属于高代价操作，不默认允许。',
      },
    },
    async (args, exec) => {
      try {
        const self = describe(exec?.agent, emptyIndex())
        const provider = textOf(args.provider)
        const model = textOf(args.model)
        const reasoningEffort = textOf(args.reasoningEffort)
        const requested = { provider, model, reasoningEffort: reasoningEffort || null }
        if (!provider || !model) {
          return {
            ok: false,
            reason: 'invalid-model',
            requested,
            self,
            hint: 'provider 与 model 都必填（都是非空字符串）。先用 list_models 看可用目录。',
          }
        }
        const rawTarget = textOf(args.target)
        let sessionId
        let targetLabel
        let matchedBy
        if (!rawTarget) {
          sessionId = self.id ?? null
          targetLabel = sessionId
          matchedBy = 'caller'
          if (!sessionId) {
            return {
              ok: false,
              reason: 'target-unknown',
              requested,
              self,
              hint: '没有传 target，也拿不到调用者自己的会话 id（exec.agent 缺失）⇒ 请显式传 target（会话 id 或岗位键）。',
            }
          }
        } else {
          const resolved = resolveModelSessionTarget(ctx, config, rawTarget)
          if (!resolved.ok) {
            return {
              ok: false,
              reason: resolved.reason,
              requested,
              ...(resolved.candidates ? { candidates: resolved.candidates } : {}),
              ...(resolved.declarations ? { declarations: resolved.declarations } : {}),
              ...(resolved.hint ? { hint: resolved.hint } : {}),
              self,
            }
          }
          sessionId = resolved.sessionId
          targetLabel = resolved.target ?? rawTarget
          matchedBy = resolved.matchedBy
        }
        // v0.6.1 硬护栏：目标是调用者自己 ⇒ 必须显式 allowSelf:true。
        // 理由（真实事故 2026-10-17）：一次"顺手验证"把主会话切到了别的模型，前缀缓存被
        // 打断、上下文要重算，代价全落在用户身上。改自己的模型永远不是顺手的事。
        if (self.id && sessionId === self.id && args.allowSelf !== true) {
          return {
            ok: false,
            reason: 'self-target-needs-allowSelf',
            sessionId,
            target: targetLabel,
            matchedBy,
            requested,
            self,
            hint: '这次要改的是**调用者自己**的会话 ⇒ 必须显式传 `allowSelf: true` 才放行（改自己的模型会打断前缀缓存、重算上下文）。要改别人的会话请显式传 target。',
          }
        }
        const applied = await applySessionModel(ctx, sessionId, { provider, model, reasoningEffort })
        const restored = applied.globalDefault?.restored === true
        const restoreNote = restored
          ? '宿主全局默认已恢复成改之前的值。'
          : applied.reason === 'api-unavailable' || applied.reason === 'invalid-model'
            ? '本次没有执行任何模型改动，全局默认没动。'
            : applied.globalDefault?.error
              ? `全局默认没能恢复（${applied.globalDefault.error}）。`
              : '全局默认本来就和这次选择相同（或没有记录到旧值），本次没有额外恢复。'
        return {
          ok: applied.ok,
          sessionId,
          target: targetLabel,
          matchedBy,
          applied: applied.ok ? 'next-request' : null,
          requested,
          previous: applied.previous,
          globalDefault: applied.globalDefault,
          self,
          ...(applied.reason ? { reason: applied.reason } : {}),
          ...(applied.error ? { error: applied.error } : {}),
          hint: applied.ok
            ? `已把 ${sessionId} 的模型改成 ${provider}/${model}：**下一轮请求生效**（正在跑的这一 step 不会换模型）。` + restoreNote
            : `模型没改成（${applied.reason}）。` + restoreNote,
        }
      } catch (error) {
        return { ok: false, reason: 'unexpected-error', error: messageOf(error) }
      }
    },
  )
}

export function buildSetDefaultModelTool(ctx) {
  return tool(
    'set_default_model',
    '**显式改宿主的全局默认模型（永不恢复）**（v0.6.1 模型分派）。这是"统一改模型入口"的**全局那一半**：语义＝`ctx.agentDefaultModel.saveSelection(next)` —— 与 `set_model`（先记 → 改 → **恢复**）**相反**，本工具就是要让新选择**留下来**。影响面：**之后新建的、且尚无会话级选择的 Agent**（新建会话，或拉活一个还没记录过模型选择的会话）；**改正在跑的会话要用 `set_model`**。实现：`typeof` 探测 `ctx.agentDefaultModel.currentSelection` / `saveSelection` → 读 `before` → `saveSelection(next)` → 读 `after`；回执 `{ok:true, before, after, source:"agentDefaultModel", note:"影响之后新建的、且尚无会话级选择的 Agent；改正在跑的会话要用 set_model"}`，并额外给 `saved`（本次请求写入的选择）、`verified`（读回来的 `after` 是否**逐字**等于 `saved`）、`applied`（`global-default` / `not-observed` / `readback-unavailable`）——因为宿主的 `saveSelection` 在没有部署配置入口（`fiber.entry === undefined`）或没有 `configEditor` 时是**静默 no-op**，所以"调成功"不等于"真写进去了"。服务不可用 ⇒ `{ok:false, reason:"api-unavailable"}`；provider/model 非法 ⇒ `{ok:false, reason:"invalid-model"}`；`saveSelection` 抛错 ⇒ 原样带回 `reason`（宿主错误码优先）+ `error`。**永不抛**。传了 `reasoningEffort` 才一起写（不发明默认值）。',
    {
      provider: { type: 'string', description: '必填：provider id（见 list_models 的 groups[].provider）。' },
      model: { type: 'string', description: '必填：model id（见 list_models 的 groups[].models[].id）。' },
      reasoningEffort: { type: 'string', description: '可选：原样透传给 saveSelection；不给就不写（不发明默认值）。' },
    },
    async (args, exec) => {
      try {
        const self = describe(exec?.agent, emptyIndex())
        const provider = textOf(args.provider)
        const model = textOf(args.model)
        const reasoningEffort = textOf(args.reasoningEffort)
        const requested = { provider, model, reasoningEffort: reasoningEffort || null }
        // 三段式审计日志（规则 vibe-audit-logger-lite）：① 入口
        warn(
          `[${TRACE_ID_V061}] 入口：set_default_model 想改全局默认为 ${provider || '(空)'}/${model || '(空)'}` +
            `${reasoningEffort ? ` (effort=${reasoningEffort})` : ''}，操作人=${self.id ?? '（未知会话）'}。`,
        )
        if (!provider || !model) {
          return {
            ok: false,
            reason: 'invalid-model',
            requested,
            self,
            hint: 'provider 与 model 都必填（都是非空字符串）。先用 list_models 看可用目录。',
          }
        }
        const defaults = optionalService(
          ctx,
          'agentDefaultModel',
          (service) => Boolean(service) && typeof service.saveSelection === 'function',
        )
        if (!defaults) {
          // ② 关键分支：服务不可用 ⇒ 一个字节都不写
          warn(`[${TRACE_ID_V061}] 分支：本进程 ctx 上没有可写的 ctx.agentDefaultModel.saveSelection() ⇒ 全局默认未改。`)
          return {
            ok: false,
            reason: 'api-unavailable',
            requested,
            self,
            hint:
              '本进程的 ctx 上没有可用的 `ctx.agentDefaultModel.saveSelection()`（这一半需要"能写"）。' +
              '没有改任何模型、也没有碰任何会话。',
          }
        }
        const before = currentGlobalDefault(defaults)
        const previous = modelSelectionOf(before.raw)
        const saved = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
        // 写入（**故意不恢复**：留下新值正是本工具的全部意义）
        await defaults.saveSelection(saved)
        const after = currentGlobalDefault(defaults)
        const current = modelSelectionOf(after.raw)
        const verified = exactModelChoice(current, saved)
        const applied = !current && !after.raw ? 'readback-unavailable' : verified ? 'global-default' : 'not-observed'
        // ③ 结果（含"写进去了没"的如实判断）
        warn(
          `[${TRACE_ID_V061}] 结果：全局默认 before=${previous ? `${previous.provider}/${previous.model}` : '（无）'}` +
            ` → after=${current ? `${current.provider}/${current.model}` : '（读不到）'}；` +
            `本次要求 ${saved.provider}/${saved.model}，verified=${verified}，applied=${applied}` +
            (before.error || after.error ? `；读回警告=${before.error || after.error}` : '') +
            (verified ? '。' : '。⚠️ 没读到与请求一致的值：宿主的 saveSelection 在无部署配置入口/无 configEditor 时是静默 no-op。'),
        )
        return {
          ok: true,
          before: previous,
          after: current,
          source: 'agentDefaultModel',
          note: '影响之后新建的、且尚无会话级选择的 Agent；改正在跑的会话要用 set_model',
          saved,
          verified,
          applied,
          ...(before.error ? { beforeError: before.error } : {}),
          ...(after.error ? { afterError: after.error } : {}),
          requested,
          self,
          hint: verified
            ? `全局默认已改成 ${saved.provider}/${saved.model}：**之后新建的、且尚无会话级选择的 Agent** 会用它；` +
              `已经在跑的会话请用 set_model。`
            : `已调用宿主 saveSelection(${saved.provider}/${saved.model})（没有抛错），但读回来的 after 与它不一致 ⇒ ` +
              `**不能确认真的写进去了**（宿主在无部署配置入口 / 无 configEditor 时会静默 no-op）。` +
              `改正在跑的会话用 set_model。`,
        }
      } catch (error) {
        // ④ 异常也要留痕
        warn(`[${TRACE_ID_V061}] 异常：set_default_model 失败=${messageOf(error)}（全局默认可能没改）。`)
        return {
          ok: false,
          reason: typeof error?.code === 'string' && error.code ? error.code : messageOf(error),
          error: messageOf(error),
        }
      }
    },
  )
}

/**
 * `brief` 参数归一化（v0.9.x）：字符串原样用；对象 JSON 化；空串/空对象/不认识的类型 ⇒ `null`（＝没传）。
 * 只做归一化，不写盘、不抛——卡片的落盘由 handoff-card.js 负责。
 */
function briefTextOf(value) {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return value.trim() ? value.trim() : null
  if (typeof value === 'object') {
    try {
      const text = JSON.stringify(value, null, 2)
      return text && text.trim() && text !== '{}' && text !== '[]' ? text : null
    } catch {
      return null
    }
  }
  return null
}

// --------------------------------------------------- G-07: identity booking + safe permissions

/** 没有可用配置时的安全缺省权限档（v0.6.4 起代码缺省就是它；G-07 起「全盘写」永不缺省给）。 */
export const FALLBACK_PERMISSION_PRESET = 'workspace-write'
/** 唯一需要人明确选择的权限档：全盘写 + 免审批。 */
export const DANGER_PERMISSION_PRESET = 'danger-full-access'

/**
 * 解析这次建会话到底给哪个权限档，并**如实标出来源**（G-07 第 2 条）：
 *   · `args.permissionPreset` 给了具体档 ⇒ `source:'explicit'`（人/调用方显式选的）；
 *   · 没给 ⇒ 部署配置 `config.domainSessionPreset`（`source:'default-config'`）；
 *   · 部署配置也没给（或给的是 ``/none/keep/skip）⇒ `source:'fallback'` + `workspace-write`。
 *
 * **安全收紧**：部署配置里写 `danger-full-access` 也**不会**被自动采用——它必须由调用方显式传
 * `permissionPreset:'danger-full-access'` 才生效（向导页里还要再勾一次二次确认）。否则一个
 * "本机配置写死了全盘写" 会让每次后台建会话都默默拿到最高权限（G-07 实测就是这个形态）。
 * 显式关掉（`''/none/keep/skip`）⇒ `preset:null`（不动宿主档），沿用 v0.3.3 语义。
 * 永不抛；返回对象全是 JSON 安全值。
 */
export function resolveCreatePermission(args, config) {
  const given = args ? args.permissionPreset : undefined
  // 用「原始值」判「配置里明确关掉了这一步」：`''/none/keep/skip` 在 v0.3.3 起就是「不动宿主档」，
  // 不能被安全缺省逻辑悄悄改成 workspace-write（那是仅适用于"没配"的兜底）。
  const configuredProvided =
    Boolean(config) && config.domainSessionPreset !== undefined && config.domainSessionPreset !== null
  const rawConfigured = configuredProvided ? String(config.domainSessionPreset) : ''
  const configured = rawConfigured.trim() || null
  if (given !== undefined && given !== null) {
    if (offSwitch(given)) {
      return {
        preset: null,
        source: 'explicit',
        configured,
        requested: false,
        danger: false,
        reason: 'skipped-by-request',
        notice: null,
      }
    }
    const preset = String(given).trim()
    return {
      preset,
      source: 'explicit',
      configured,
      requested: true,
      danger: preset === DANGER_PERMISSION_PRESET,
      reason: null,
      notice:
        preset === DANGER_PERMISSION_PRESET
          ? 'danger-full-access = 全盘写 + 免审批：调用方**显式选择**了这个档（向导页里还要再勾一次二次确认）。'
          : null,
    }
  }
  if (configuredProvided && offSwitch(rawConfigured)) {
    return {
      preset: null,
      source: 'default-config',
      configured: rawConfigured,
      requested: false,
      danger: false,
      reason: 'skipped-by-config',
      notice: `部署配置 domainSessionPreset=${rawConfigured} 明确关掉了这一步 ⇒ 不动宿主默认档。`,
    }
  }
  if (configured) {
    if (configured === DANGER_PERMISSION_PRESET) {
      return {
        preset: FALLBACK_PERMISSION_PRESET,
        source: 'fallback',
        configured,
        requested: true,
        danger: false,
        reason: null,
        notice:
          `部署配置 domainSessionPreset=${DANGER_PERMISSION_PRESET} **没有被自动采用**：全盘写必须显式选择` +
          `（向导页里还要再勾一次二次确认）。本次按 ${FALLBACK_PERMISSION_PRESET} 设。`,
      }
    }
    return {
      preset: configured,
      source: 'default-config',
      configured,
      requested: true,
      danger: false,
      reason: null,
      notice: null,
    }
  }
  return {
    preset: FALLBACK_PERMISSION_PRESET,
    source: 'fallback',
    configured,
    requested: true,
    danger: false,
    reason: null,
    notice: null,
  }
}

/** 权限来源的大白话（回执 hint 用；不改变 `permission.source` 的机器读值）。 */
export function permissionSourceWords(source) {
  if (source === 'explicit') return '你/调用方显式选的'
  if (source === 'default-config') return '部署配置 domainSessionPreset 给的'
  return '安全缺省（部署配置没给可用档、或给的是全盘写时不自动采用）'
}

/**
 * G-07 第 1 条：把**刚建出来的**会话身份写进对应的那本账（同一把锁里读-改-写，复用
 * registrations.js 的 `withDomainsLock` + `writeDomainsAtomic`，不造第二套写盘通道）：
 *   · `layer='domain'` ⇒ `owners[key]`；
 *   · `layer='project'|'system'` ⇒ `registrations[key]`。
 *
 * `force:true`（调用方传了 `allowExistingOwner:true`，换届向导就是这样）＝按既有 force 语义**接手**，
 * 前任写进 `note` 留痕；**绝不静默覆盖**。检查在写之前读同一把锁里做（写与判断原子）。
 * 回执形状固定（全是 JSON 安全值），`ok:false` 时带 `reason`/`error`/`hint`，调用方据此**绝不假装成功**。
 */
export function noBookingForCreatedSession(options = {}) {
  const what = options && typeof options === 'object' ? options : {}
  const layer = what.layer === 'system' || what.layer === 'project' ? what.layer : 'domain'
  return {
    book: layer === 'domain' ? 'owners' : 'registrations',
    layer,
    key: textOf(what.key) || null,
    sessionId: textOf(what.sessionId) || null,
    force: false,
    ok: true, // 没有失败——这是我们**故意不做**
    written: false,
    conflict: false,
    outcome: 'not-booked',
    owner: null,
    previousOwner: null,
    reason: 'session-create-does-not-book',
    error: null,
    note:
      '建会话只负责"把一条会话真的建出来"，**不记账、不改在任身份**。' +
      '岗位属于账本（posts.json）：请在新会话里走 `claim`，或由具备覆盖权限的会话代认领。',
  }
}

export function buildCreateSessionTool(ctx, config) {
  return tool(
    'create_domain_session',
    '**开一个新的顶层会话（负责人）并把一条开工任务排进去**。走宿主服务 `ctx.sessionController.create()`（dsh-api-session-controller/lib/index.js:686-714：**只要给 cwd 就够**；不给 sessionId 时宿主自己生成 `session-<uuid>`）。v0.3.2 起让这条会话**抬眼可见**：① 先按 cwd 在宿主 Workspace 注册表里找一个**已存在**的工作区（`resolveByPath`，纯读、**绝不新建分组**），命中就传 `{workspaceId}`（宿主会把它挂进那个分组），未命中或拿不到注册表就退回 v0.3.1 的 `{cwd}`；② 建完再 `pinSession(sessionId)` 把它**置顶**到它所属分组最上方（**v0.8.20 起这一步默认不做**：插件自动化建的会话全部抢占顶部位会让侧栏失去主次，只有显式 `pin:true` 才置顶）。找不到的排障顺序：那个分组若**折叠**就先点组名展开（折叠组一行都不渲染），再不行用左侧栏**搜索框输 cwd 的目录名**，或把排序方式切成「最近更新」。**本工具仍不能把它翻到前台**——宿主侧根本没有 Host→Renderer 导航通道，只能由人点一下那一条（或由渲染层客户端插件代点）。**v0.3.3 起建完还会顺手做两件事**（都能单独关掉，失败只影响那一步、不影响 `created`）：① 把沙箱/审批档设成 `permissionPreset`（不给＝部署配置 `domainSessionPreset`，没有配置就 `workspace-write`；回执的 `permission.source` 会写清 `explicit` / `default-config` / `fallback`。**G-07 安全收紧**：`danger-full-access` 永不被缺省采用，必须显式选择，向导页里还要再勾一次二次确认）；② 把标题设成 `title`（不给＝自动生成「[岗位] 2026-10-12 23:30 · 任务首句」，时间戳前置、≤80 字节；命名会 pin 标题、之后不再有 LLM 自动标题，对负责人无损失——它的首条消息是插件投递的，本来就不触发自动命名）。参数：`domain`（必填，`asr` 或 `项目:岗位`）、`task`（必填，要排给新会话的纯文本任务）、`brief?`（可选，**交接卡内容**：字符串或对象，≤2KB，落盘到 `<stateDir>/handoff/`；给了它、又没给 `task` ⇒ 任务自动变成固定短模板「核身份 → 只读这张卡 → 回报三行 → 本轮不改文件」；不给则自动从 PROJECT.md 的 §当前状态/§下一步 各前 3 条生成）、`project?`（短名 domain 时补项目；缺省用本会话 cwd 的目录名小写）、`cwd?`（新会话的工作目录；缺省用调用方会话的 cwd；相对路径会被宿主进程按自身 cwd 解析，建议给绝对路径）、`pin?`（默认 **false**；`true` = 建完置顶）、`permissionPreset?`（可选：建完立刻给这个会话设的权限档名，`read-only`／`workspace-write`／`danger-full-access`；`none`/`keep`/`skip`/空 ＝ 不动）、`title?`（可选：标题原文；`none`/`keep`/`skip`/空 ＝ 不命名）、`dryRun?`（默认 false；true 只回报"将会建哪个 cwd 的会话、排什么任务"、将设什么标题与权限档，**绝不真建**）、`agentPreset?`（可选，逐字透传给宿主的 `agentPreset`）。**v0.6.0 模型分派**：`model?`（`{provider, model, reasoningEffort?}`）＝建完立刻给新会话铺的模型（宿主 `create` 不收模型参数 ⇒ 建完调 `selectModel`）；不给＝用配置 `domainSessionModel`；都没有＝继承全局默认（保持旧行为）。铺模型同样是「先记全局默认 → 改 → 恢复」，回执带 `modelApplied:{ok, provider, model, source, error?}`；建会话本身失败时**一个模型都不改**。任何一步失败都**不抛错**，一律回报 `{created:false, reason}`。****v0.4.0 起「已暂停」｜v0.4.2 推广到四级**：目标被**任一级**按下（`scope` 取 `domain` / `session`（主＝单会话）/ `project` / `global`，**OR 叠加**）时**直接拒绝**：`created:false` / `reason=domain-paused`（冻结的历史字面量）/ `pausedScopes` / `pausedByScopes` / `scope` / `derivedState`，并且**绝不调用宿主 create**（`dryRun` 也一样，只报告"会被拒绝"）——暂停期间不新开、也不唤醒，这正是"暂停"的意义。判定**两端都查**：接收端（将新建的那个岗位键 / 它的项目 / 它的负责人会话 / global）＋发送端（本会话 / 本会话的项目 / global）。恢复后再建：`set_domain_state(scope=…, domain=…, state=active)`。暂停**不改在任身份**（声明册里 sessionId 不动）。**1.0 起本工具不再判「已有负责人」**：岗位归谁只看 `posts.json`，建会话不改变它——拿岗走 `claim` / `handoff`。',
    {
      layer: {
        type: 'string',
        description:
          "可选（v0.8.5）：这条会话属于哪一层 —— `domain`（默认，负责人）/ `project`（项目主会话）/ `system`（体系主会话）。" +
          '**主会话换届必须显式传 layer**：岗位层写 owners、主会话层写 registrations，两本账不同。' +
          '不传＝`domain`，行为与以前逐字一致。',
      },
      domain: { type: 'string', description: '岗位短名（asr）或「项目:岗位」（misas:asr）。layer=system 时用「项目:system」，layer=project 时用「项目:main」（都给短名也行，按层规整）。' },
      task: { type: 'string', description: '要排给新会话的纯文本开工任务（以完整 v4 用户消息排进它的 inbox 并唤醒它开一轮）。v0.8.4 起插件会在它前面自动加一句**身份摘要**（「你是 `<项目>:<岗位>` 的负责人」或「你要接手它、当前在任 X」），原文一字不改跟在分隔线之后——新会话第一轮就知道自己是谁，不必先点 `/register`。**显式传 task 时以你给的为准**（`brief` 只负责把卡落盘，绝不覆盖它）。' },
      brief: {
        description:
          '可选（v0.9.x「换届交接瘦身」）：**交接卡内容**——这是接任者**第一轮唯一需要读的材料**，≤2KB。' +
          '给字符串就原样落盘；给对象就 JSON 化后落盘（超 2KB 按字节截断）。落盘到 `<stateDir>/handoff/<项目-岗位>.md`（同时写一份同名 .json 机器读版本）。' +
          '**传了 brief 又没传 task** ⇒ 开工任务自动变成固定短模板（≤300 字）：「核身份 → 只读这张卡 → 回报三行 → 本轮不改文件」；传了 task 则 task 优先，brief 只落盘。' +
          '**不传 brief 也不传 task** ⇒ 自动从 cwd 的 `PROJECT.md`（§当前状态 / §下一步 各前 3 条）生成卡并套用同一份短模板；`PROJECT.md` 读不到时才回 `missing-task`。' +
          '卡片只写 `<stateDir>/handoff/`，不写 `_registry`、不写在任声明册；生成失败会如实回报并把任务退回老文案。',
      },
      model: {
        type: 'object',
        properties: {
          provider: { type: 'string', description: 'provider id（见 list_models）' },
          model: { type: 'string', description: 'model id（见 list_models）' },
          reasoningEffort: { type: 'string', description: '可选，原样透传给 selectModel' },
        },
        description:
          '可选（v0.6.0）：建完立刻给新会话铺的模型（宿主 create 不收模型参数 ⇒ 建完调 selectModel）。不给＝用配置 domainSessionModel；都没有＝继承全局默认（保持旧行为）。',
      },
      project: { type: 'string', description: '可选：domain 为短名时用它补成「项目:岗位」；不给则取本会话 cwd 的目录名小写' },
      cwd: { type: 'string', description: '可选：新会话的工作目录；不给则用调用方会话的 cwd（建议绝对路径）' },
      /* 1.0（T16a-1）：`claim` / `allowExistingOwner` / `retire` 三个键**已从 schema 删除**。
         它们描述的是"建会话顺手把身份写过去 / 顺手接手 / 顺手退役前任"，而 1.0 里
         建会话**只建会话**：拿岗走 `claim`，换人走 `handoff`，退役不是动作。
         收下参数却不生效＝骗调用者，比不提供更坏；而把"这个参数作废了"写在描述里，
         每次读工具说明的人都要先读一段历史——所以连说明都不留。 */
      /* v0.8.20：默认**不置顶**（2026-10-26 用户反馈：插件自动化建出来的会话全部顶在最上面，
         左侧栏会被这些"机器开的会话"挤满，反而找不到自己正在用的那几条）。
         置顶是"抬眼可见"的手段，不是默认礼仪；要就显式传 true。 */
      pin: { type: 'boolean', description: '默认 **false** = 不置顶（插件自动化建的会话不抢顶部位）；true = 建完把它置顶到所属分组最上方（左侧栏抬眼可见）。置顶失败不影响 created:true。' },
      dryRun: { type: 'boolean', description: 'true = 只回报将会建哪个 cwd 的会话、排什么任务，绝不真建（默认 false）' },
      agentPreset: { type: 'string', description: '可选：透传给宿主 sessionController.create 的 agentPreset（真实字段名就是 agentPreset，没有 preset 这个参数；不给则由宿主的默认 preset 决定）' },
      permissionPreset: { type: 'string', description: "可选：建完立刻把这个会话的权限档设成它（read-only / workspace-write / danger-full-access）。不给＝用配置 domainSessionPreset；部署配置也没有就按 workspace-write（回执的 permission.source 会写清是 explicit / default-config / fallback）。⚠️ G-07 起 `danger-full-access` 永不被**缺省**采用：部署配置里写它也不采用，必须由这里（或换届向导里勾选二次确认后）显式选择；给 ''/none/keep/skip ＝ 不动，保持宿主默认档。" },
      permissionPresetConfirm: { type: 'boolean', description: '可选：`danger-full-access`（全盘写 + 免审批）的二次确认标记。换届向导会在页面上要求人再勾一次；工具侧显式传 permissionPreset=danger-full-access 本身就算一次明确选择，这里传 true 时回执会记 permission.confirmed=true。' },
      title: { type: 'string', description: '可选：新会话的标题原文（会被压成单行并截到 80 字节）。不给＝自动生成「[岗位] 2026-10-12 23:30 · 任务首句」（时间戳前置）；给 \'\'/none/keep/skip ＝ 不命名，保持宿主行为。' },
    },
    async (args, exec) => {
      try {
        const self = describe(exec?.agent, emptyIndex())
        const rawDomain = String(args.domain ?? '').trim()
        if (!rawDomain) {
          return { created: false, reason: 'missing-domain', hint: 'domain 必填：短名（asr）或「项目:岗位」（misas:asr）。', self }
        }
        const task = String(args.task ?? '')
        // ── v0.9.x「换届交接瘦身」：`task` 仍然必填（建一条没有任务的空会话没有意义），但
        // `brief`（＝卡内容）或一份**可读的 PROJECT.md** 也能顶替它——两者都没有时才报
        // `missing-task`（老行为逐字不变，回执 reason 也没换名字）。
        const briefText = briefTextOf(args.brief)
        const earlyCwd = String(args.cwd ?? self.cwd ?? '').trim()
        // A+C（2026-11-12）：能不能自动出卡，判据从"cwd 里有 PROJECT.md"改成"**骨架里有没有**"
        // —— `qidongchengxu` 的 PROJECT.md 在 `model-manager-package/` 子目录里，旧判据直接判成
        // "没有骨架 ⇒ missing-task"，它的交接卡永远生成不出来。骨架位置走唯一解析入口。
        const earlyFacts = resolveProjectFacts({ cwd: earlyCwd, stateDir: config.stateDir })
        const earlyProjectFile = earlyFacts.skeleton && earlyFacts.skeleton.paths.projectFile ? earlyFacts.skeleton.paths.projectFile : ''
        const canAutoCard = Boolean(earlyProjectFile) && fs.existsSync(earlyProjectFile)
        if (!task.trim() && briefText === null && !canAutoCard) {
          return {
            created: false,
            reason: 'missing-task',
            hint:
              'task 必填：要排给新会话的纯文本任务。' +
              '（也可以传 `brief`＝交接卡内容，或让 cwd 里有一份可读的 `PROJECT.md`——插件会据此自动生成卡并套用短模板。）',
            self,
          }
        }

        // ── v0.6.0: which model should the NEW session get? explicit `model` wins, then the
        // `domainSessionModel` config, then "none" (inherit the host global default = old behaviour).
        // An explicitly malformed `model` is refused BEFORE creating anything.
        let modelWanted = null
        let modelSource = null
        if (args.model !== undefined && args.model !== null) {
          modelWanted = normalizeModelConfig(args.model)
          if (!modelWanted) {
            return {
              created: false,
              reason: 'invalid-model',
              self,
              hint: 'model 需要 {provider, model} 两个非空字符串（reasoningEffort 可选）；先用 list_models 看可用目录。',
            }
          }
          modelSource = 'explicit'
        } else if (config.domainSessionModel) {
          modelWanted = config.domainSessionModel
          modelSource = 'config'
        }

        // ── v0.8.5：**层**。以前这个工具从骨子里只认「岗位」：参数表没有层、身份摘要说
        // "你是 X 的负责人（负责人）"、认领只写 owners ⇒ 拿它做体系主换届时，新会话被告知去
        // `/register domain tixiweihu:system`，也就永远拿不到 layer:'system'（拿不到 /pause global）。
        // 现在三层：domain（默认，行为不变）/ project / system（主会话层写 registrations）。
        const rawLayer = String(args.layer ?? '').trim().toLowerCase()
        const layer = rawLayer === '' ? 'domain' : rawLayer
        if (!['domain', 'project', 'system'].includes(layer)) {
          return {
            created: false,
            reason: 'invalid-layer',
            self,
            hint: 'layer 只能是 domain / project / system（不传＝domain）。',
          }
        }
        const isMainLayer = layer !== 'domain'

        const split = splitDomainTarget(rawDomain, args.project)
        if (split.error) return { created: false, reason: 'invalid-domain', error: split.error, self }
        // 主会话层的键由层决定：体系 `<项目>:system`、项目 `<项目>:main`。
        if (isMainLayer) split.domain = layer === 'system' ? 'system' : 'main'

        let project = split.project
        let projectFrom = '参数 / 「项目:岗位」完整写法'
        if (!project) {
          // Same short-name rule as v0.2.0 claim: basename of this session's cwd, lower-cased.
          project = projectFromCwd(self.cwd)
          projectFrom = '本会话 cwd 的目录名（小写）'
          if (!project) {
            return {
              created: false,
              reason: 'project-unknown',
              hint: '岗位是短名，又推不出项目名（本会话 cwd 拿不到），请显式给 project 参数（或写「项目:岗位」）。',
              self,
            }
          }
        }
        const key = project + ':' + split.domain

        // ── v0.3.6 F1：**无论 claim 与否，先查「这个岗位已经有负责人」**，必须摆到台面上。
        // 依据：2026-10-12 给 docs 域开了第二条活会话，回执 created:true、零冲突提示，两条会话
        // 各改各的文档。旧行为只有 claim:true 才读域名册 ⇒ 不读就等于「根本不知情」。
        // 2.0（T16 收尾）：这里只读两样**活着**的东西——loadIndex（会话索引）与账本 `posts.json`。
        const index = loadIndex(config.indexFile)
        // ── 1.0（T17 收尾）：**「已有负责人」只读提示改读账本**（`posts.json` 是唯一真值）。
        // 旧实现读 owners / registrations 两本旧账；断账之后那两本已经不是真值，读它只会给出第二个答案。
        // ── F-04（鲁棒性审计 2026-10-23）：F1 闸的 fail-closed 也**换源**到账本。
        // 账本读不懂 ⇒ 不知道这个岗位归谁 ⇒ 不做所有权判断、本次**不建会话**（dryRun 同样如实拒绝）。
        // （旧行为是册子读不懂就放行第二条活会话——正是 2026-10-12 双活事故的形态。）
        // 账本文件不存在＝正常空账本，不会拦住建会话（新装/迁移前都能建）。
        const ledger = readBook(stateRoot(config.stateDir))
        if (!ledger.ok) {
          warn(
            `[${TRACE_ID}] 拒绝为 ${key} 新建会话：账本读不懂（${ledger.file}）：${ledger.error}` +
              ` ⇒ 不做所有权判断，本次建会话数=0（dryRun=${args.dryRun === true}）。`,
          )
          const refusal = {
            created: false,
            reason: 'ledger-unreadable',
            detail: ledger.error,
            key,
            file: ledger.file,
            self,
            hint:
              '账本读不懂（' + ledger.error + '）⇒ **不做所有权判断，本次没有建会话**：不知道岗位归谁，' +
              '就可能把第二条活会话建到同一个岗位上。请人工修好 ' + ledger.file + ' 再试；账本文件不存在＝正常空账本，不会被这条拦住。',
          }
          return args.dryRun === true ? { ...refusal, dryRun: true, refused: true } : refusal
        }
        const book = ledger.book
        // 在任表改为**统一出口**（1.0 起只读账本）：在线行与旧口径逐字同形，下面只用来判断"在不在线"。
        const duties = dutiesOf(config)
        let rows = []
        try {
          rows = liveTopLevel(ctx, index, duties)
        } catch {
          rows = []
        }
        // ── 1.0（T17 收尾）：这个岗位在账本里归谁？`项目:岗位`（含 `项目:system` / `项目:main`）同一个解析。
        // **只做只读提示，不据此拒绝**：1.0 建会话不记账，防"同一岗位两条活会话"的职责在 `claim`
        // （账本里岗位有人就认领不到，那是唯一入口）。空岗（ownerSessionId 为空）不算"已有负责人"。
        const ledgerPostLookup = resolvePostByLedger(book, key)
        const ledgerOwner =
          ledgerPostLookup.status === 'hit' ? String(ledgerPostLookup.post?.ownerSessionId ?? '').trim() : ''
        const legacySitting = ledgerOwner
          ? {
              key: ledgerPostLookup.post.postId ?? key,
              sessionId: ledgerOwner,
              live: rows.some((row) => String(row?.info?.id ?? '') === ledgerOwner),
              inArchive: true,
              since: ledgerPostLookup.post.since ?? null,
              source: 'ledger',
              note: '这是账本（posts.json）里记的现任负责人；本工具只做只读提示，不据此拒绝、也不改它（要看全貌用 `board`）。',
            }
          : null
        const ownership = { existingOwner: null, ...(legacySitting ? { legacyOwner: legacySitting } : {}) }
        const cwd = String(args.cwd ?? self.cwd ?? '').trim()
        if (!cwd) {
          return {
            created: false,
            reason: 'cwd-unknown',
            hint: '既没给 cwd，也拿不到调用方会话的 cwd；请显式给 cwd（绝对路径）。',
            self,
          }
        }

        // The real request field is `agentPreset` (typert.host.js:192-197) - there is no `preset`.
        const agentPreset =
          args.agentPreset === undefined || args.agentPreset === null || String(args.agentPreset).trim() === ''
            ? undefined
            : String(args.agentPreset).trim()
        const presetPart = agentPreset === undefined ? {} : { agentPreset }
        const cwdRequest = { cwd, ...presetPart }

        const replyKey = self.id ?? ''
        // ── 1.0（T16a-1 断账）：**这是新会话听到的第一句真话**，必须与"建会话不记账"一致。
        // 旧文案写「本次建会话时已把 owners 记到本会话」——在建完不再记账之后那就是**假话**，
        // 而且是会让人（和模型）按负责人口吻行事的那种假话：新会话以为自己有岗，账本里却没有它，
        // 权限判成 none、它却按负责人说话。两种语境分开说：
        //   ① 带交接卡 / `brief`（/handoff 的 prepare 用它）⇒ 你是接任者，但岗位**此刻仍归**现任；
        //   ② 裸建会话 ⇒ 你此刻**没有岗位**，要岗得自己 claim、或等人 handoff。
        const layerWordOf = (value) => (value === 'system' ? '体系主会话' : value === 'project' ? '项目主会话' : '负责人')
        const cardExpected = briefText !== null || !task.trim()
        // ── 1.0（T16a-1）时序中立：首句**不许断言一个几秒后就可能失效的时序事实**。
        // 曾经的写法是「你是接任者，岗位此刻仍归现任，要等交接确认后才转给你」——
        // 但编排的步骤是 prepare → card → ack → confirm → swap → broadcast，ack/confirm 目前是 skipped，
        // 所以新会话**被唤醒时 swap 通常已经执行完毕**。它读到"你还不是负责人、等确认"，
        // 很可能就原地等一个**永远不会来的确认**——而 `board` 里它早就是负责人了。
        // 这种坏法是**静默**的：交接全绿、owner 换了、账也对，就是没人干活。
        // 所以改成：给判断方法（board）+ 给行动指令（是你 ⇒ 直接开工；不是你 ⇒ 等消息）。
        const identityHeader = cardExpected
          ? // 文案实现只有一处：successorBrief()（见 successor-text.js 的注释：这句话分叉过两次）。
            successorBrief({ key })
          : `你此刻**没有岗位**。建会话不等于得岗：要接 \`${key}\`——空岗走 \`claim\`，有人在岗走 \`handoff\`。` +
            `岗位归谁**以 posts.json 为准**，可用 \`board\` 查。`
        // ── v0.9.x「换届交接瘦身」：开工任务配一张 ≤2KB 的交接卡（接任者第一轮**只读它**）。
        // 三条来路：① 显式 `brief` ⇒ 用它当卡内容；② 既没 task 也没 brief ⇒ 从 PROJECT.md 自动生成；
        // ③ 显式 `task` ⇒ **不生成、不覆盖**（调用方自己控制文案，例如 /handoff 已经生成过卡）。
        // dryRun 只算不写（演练承诺"不产生副作用"），但任务文本是真实的——路径就是真落盘的那个。
        const cardWrite = args.dryRun !== true
        // A+C（2026-11-12）：卡里的 `projectFile` / 候选池都按**骨架位置**取（早前那条 facts 已经算过，
        // 这里复用同一份，不再读盘第二次）。骨架没找到 ⇒ 各项退回旧口径（cwd 根）。
        const cardSkeleton = earlyFacts.skeleton || null
        const cardProjectFile = earlyProjectFile || undefined
        let handoffCard = null
        if (briefText !== null) {
          handoffCard = cardFromBrief({
            brief: briefText,
            cwd,
            projectFile: cardProjectFile,
            skeleton: cardSkeleton,
            key,
            layer,
            previousSessionId: replyKey,
            stateDir: config.stateDir,
            write: cardWrite,
          })
        } else if (!task.trim()) {
          handoffCard = buildHandoffCard({
            cwd,
            projectFile: cardProjectFile,
            skeleton: cardSkeleton,
            key,
            layer,
            previousSessionId: replyKey,
            stateDir: config.stateDir,
            write: cardWrite,
          })
        }
        let taskText = task
        if (!taskText.trim()) {
          taskText = handoffTaskText({
            layer,
            key,
            cwd,
            previousSessionId: replyKey,
            cardPath: handoffCard && handoffCard.ok === true ? handoffCard.path : null,
            cardError: handoffCard ? handoffCard.reason : 'not-generated',
          })
        }
        // 回执里报告的那一份（与 tasks 无关的排障信息：路径、字节数、来路、真写了没）。
        const handoffCardReport = handoffCard
          ? handoffCard.ok === true
            ? {
                ok: true,
                path: String(handoffCard.path ?? ''),
                jsonPath: String(handoffCard.jsonPath ?? ''),
                bytes: Number(handoffCard.bytes ?? 0),
                source: briefText !== null ? 'brief' : 'project-md',
                written: handoffCard.written === true,
              }
            : {
                ok: false,
                reason: String(handoffCard.reason || 'unknown'),
                source: briefText !== null ? 'brief' : 'project-md',
                written: false,
              }
          : null
        const envelope = domainEnvelope({
          self,
          text: `${identityHeader}\n\n---\n\n${taskText}`,
          replyKey,
          mode: 'followup',
          label: isMainLayer ? `${layerWordOf(layer)}交接任务` : '负责人开工任务',
        })
        const claimNote = `由 ${self.id ?? '未知会话'} 建会话（1.0：不记账）`

        // ── v0.3.2 step 1: which EXISTING workspace owns this cwd? Pure read, zero side effects.
        // A miss (or no registry at all) is the normal v0.3.1 path, not an error.
        const wsLookup = await findWorkspaceFor(ctx, cwd)
        const workspaceId =
          wsLookup.workspace && wsLookup.workspace.id !== undefined && wsLookup.workspace.id !== null
            ? String(wsLookup.workspace.id)
            : null
        const workspaceTitle =
          wsLookup.workspace && wsLookup.workspace.title !== undefined && wsLookup.workspace.title !== null
            ? String(wsLookup.workspace.title)
            : null

        // ── v0.3.2 step 2: workspaceId and cwd are MUTUALLY EXCLUSIVE (index.js:687) - pick one.
        // With workspaceId the host derives cwd from workspace.path (:694), which also makes the
        // attach realpath validation pass by construction (dsh-workspace/lib/index.js:111-129).
        const request = workspaceId === null ? cwdRequest : { workspaceId, ...presetPart }
        // The owner workflow creates a blank successor, then commits the assignment before prompting.
        const prepareSessionId = isFullSessionId(exec?.prepareSessionId) ? exec.prepareSessionId : null
        if (prepareSessionId) request.sessionId = prepareSessionId

        // Reported verbatim so a caller can see exactly which rung of the degrade ladder fired.
        // Every key is always present (null/boolean), so the result stays lossless JSON.
        const workspaceInfo = {
          lookup: wsLookup.lookup,
          lookupError: wsLookup.lookupError,
          id: workspaceId,
          title: workspaceTitle,
          requested: workspaceId !== null,
          attached: null,
          createFallback: false,
          createFallbackError: null,
          attachError: null,
        }
        const searchHint = `在左侧栏搜索框输入 ${dirLabelOf(cwd)}（或把排序方式切成「最近更新」）`

        // ── v0.3.3: 建完之后要做的两件事，先纯计算出「想要什么」，dryRun 也报同一份值。
        // G-07：权限档由 resolveCreatePermission 统一解析（explicit / default-config / fallback），
        // 并且 **danger-full-access 永不被缺省采用** —— 部署配置写它也一样（见该函数注释）。
        const permissionPlan = resolveCreatePermission(args, config)
        const presetWanted = permissionPlan.preset
        const titleWanted =
          args.title === undefined || args.title === null
            ? isMainLayer
              // 主会话层的默认标题不写「[system]」——那是岗位的形状，侧栏里看不出它是体系主/项目主。
              ? mainLayerTitle(layer, taskText, new Date())
              : domainSessionTitle(split.domain, taskText, new Date())
            : offSwitch(args.title)
              ? null
              : clipToBytes(args.title, TITLE_MAX_BYTES)

        if (args.dryRun === true) {
          // Rehearsal: never touches sessionController, never writes the declaration book.
          return {
            created: false,
            dryRun: true,
            ...ownership,
            wouldCreate: {
              cwd,
              project,
              projectFrom,
              domain: split.domain,
              key,
              request,
              workspace:
                workspaceId === null
                  ? { requested: false, lookup: wsLookup.lookup }
                  : { requested: true, id: workspaceId, title: workspaceTitle, lookup: wsLookup.lookup },
              sessionId: '（由宿主自动生成：session-<uuid>）',
            },
            wouldPin: args.pin === true ? { requested: true } : { requested: false },
            wouldDeliver: { mode: 'followup', envelope },
            // ── 1.0（T16a-1 断账）：演练里**不再预览一个不会发生的行为**。
            // 旧版这里报 wouldBook:{book:'owners', outcome:'claimed'}、wouldClaim:{ownerSessionId:'（新会话）'}，
            // 那是在描述"建完把身份写到新会话"——断账之后那件事**不会发生**。预览说谎比不预览更坏。
            wouldBook: {
              removed: true,
              reason: '1.0 建会话不记账：岗位不随会话到手，认领走 `claim`、换人走 `handoff`（以 posts.json 为准）。',
            },
            ...(legacySitting ? { wouldLegacy: { note: legacySitting.note, legacyOwner: legacySitting } } : {}),
            wouldSetPermission: {
              requested: presetWanted !== null,
              preset: presetWanted,
              source: permissionPlan.source,
              configured: permissionPlan.configured,
              ...(permissionPlan.notice ? { notice: permissionPlan.notice } : {}),
            },
            wouldSetModel: {
              requested: modelWanted !== null,
              source: modelSource,
              provider: modelWanted ? modelWanted.provider : null,
              model: modelWanted ? modelWanted.model : null,
              reasoningEffort: modelWanted?.reasoningEffort ?? null,
            },
            wouldTitle: { requested: titleWanted !== null, title: titleWanted },
            // v0.9.x：演练里卡是"只算不写"（written:false），但路径/字节数都是真的。
            ...(handoffCardReport ? { handoffCard: handoffCardReport } : {}),
            self,
            note: '演练：没有建会话、没有排任务、没有动在任声明册。',
          }
        }

        const controller = getSessionController(ctx)
        if (!controller) {
          return {
            created: false,
            reason: 'sessionController-unavailable',
            hint: '本进程 ctx 上没有可用的 sessionController 服务（或它没有 create 方法），无法建会话。没有建任何东西、也没有写任何文件。',
            request,
            workspace: workspaceInfo,
            ...ownership,
            self,
          }
        }

        let created
        try {
          created = await controller.create(request)
          if (workspaceId !== null) workspaceInfo.attached = true // create() ran attachSession() and returned OK
        } catch (error) {
          // ── v0.3.2 step 3/4: two failure shapes, two DIFFERENT reactions.
          // (a) The attach half failed AFTER the session was created => retrying would leave a
          //     second orphan session. Keep the identity the host reported and report honestly.
          const attachFailure = workspaceId === null ? null : attachFailureOf(error)
          if (attachFailure) {
            workspaceInfo.attached = false
            workspaceInfo.attachError = attachFailure.error
            created = attachFailure.sessionId === null ? {} : { sessionId: attachFailure.sessionId }
          } else if (workspaceId !== null && !prepareSessionId) {
            // (b) The workspaceId request failed outright (e.g. workspace/not-found) => degrade to
            //     the byte-identical v0.3.1 {cwd} request, ONCE. A second failure is final.
            workspaceInfo.attached = false
            workspaceInfo.createFallback = true
            workspaceInfo.createFallbackError = messageOf(error)
            try {
              created = await controller.create(cwdRequest)
            } catch (second) {
              return {
                created: false,
                reason: 'create-failed',
                error: messageOf(second),
                firstError: workspaceInfo.createFallbackError,
                request: cwdRequest,
                workspace: workspaceInfo,
                self,
              }
            }
          } else {
            return { created: false, reason: 'create-failed', error: messageOf(error), request, workspace: workspaceInfo, self }
          }
        }

        const sessionId =
          created && typeof created.sessionId === 'string' && created.sessionId ? created.sessionId : null
        if (!sessionId) {
          if (workspaceInfo.attachError !== null) {
            // The session exists and the host said so, but no id came back: report, NEVER rebuild.
            return {
              created: true,
              session: null,
              reason: 'created-but-workspace-attach-failed',
              error: workspaceInfo.attachError,
              request,
              workspace: workspaceInfo,
              pinned: { ok: false, reason: 'session-id-unknown' },
              self,
              hint:
                `会话已经建出来了，但宿主把它挂进工作区时失败、且错误里没带出会话 id，所以这里拿不到那一条。` +
                `它大概率落在左侧栏「未分组」里：${searchHint}。本工具不会重建会话，也不会把它翻到前台（宿主侧没有 Host→Renderer 导航通道）。`,
            }
          }
          return {
            created: false,
            reason: 'create-returned-no-session-id',
            returned: created && typeof created === 'object' ? { keys: Object.keys(created) } : { type: typeof created },
            request,
            workspace: workspaceInfo,
            self,
          }
        }

        // ── 1.0（T16a-1 断账）：**建会话不再记账**。
        // 岗位是独立于会话的实体：这个工具只负责"把一条会话真的在宿主里建出来"，认领是 `claim` 的事。
        // 以前这里写 owners / registrations（`claim:true` 更是直接改在任声明）⇒ 同一件事会有两个答案
        // （posts.json 一个、旧两本账另一个）。现在**一律不写**，并且**不许静默收下 claim:true**：
        // 回执用中性的 `booking` 投影说清"没记账"，不再单独开一段讲历史。拒绝路径零写盘这条纪律在这里同样成立。
        const booking = noBookingForCreatedSession({ layer, key, sessionId })

        // ── 1.0（T16a-1）：**"接手即退役前任"这段已删除**。
        // 退役在 1.0 里不是动作（岗位只有空 / 在岗 / 终结三态），换人走 `handoff`；
        // 建会话更不该顺手把别人的会话停掉。回执也不再带 `retire` / `retired` 两个键——
        // 收下参数却永远不生效，比不提供更坏（体系主 2026-11-02 明确否掉）。

        // ── v0.6.0: 建完立刻铺模型（同一套「先记全局默认 → selectModel → 恢复」）。创建本身
        // 失败时根本走不到这里；这一步失败只影响 modelApplied，不影响 created。
        let modelApplied = null
        if (modelWanted) {
          const applied = await applySessionModel(ctx, sessionId, modelWanted)
          modelApplied = {
            ok: applied.ok,
            provider: modelWanted.provider,
            model: modelWanted.model,
            source: modelSource,
            ...(modelWanted.reasoningEffort ? { reasoningEffort: modelWanted.reasoningEffort } : {}),
            ...(applied.ok ? {} : { error: applied.reason || applied.error || 'model-not-applied' }),
            ...(applied.error && applied.reason ? { detail: applied.error } : {}),
            previous: applied.previous,
            globalDefault: applied.globalDefault,
          }
        }

        let agent = null
        try {
          agent = ctx?.agents?.get?.(sessionId) ?? null
        } catch {
          agent = null
        }
        const short = shortId(sessionId)

        // ── v0.3.2 step 5: pin the new session so a human actually SEES the row.
        // pinSession(sessionId): Promise<void> - idempotent, durable (workspace.json
        // global.pinnedSessionIds) and it pushes {type:'pinned'} to every open sidebar, so the
        // pinned row appears without a refresh. It does NOT require the session to be attached to
        // a workspace (dsh-workspace/lib/index.js:576-587), which is why this also runs on the
        // ungrouped fallback path. A failure here NEVER downgrades created:true - it only changes
        // the hint, honoring the "created is created" contract.
        const pinRequested = args.pin === true          // v0.8.20：默认不置顶（见参数描述）
        let pinned
        if (!pinRequested) {
          pinned = { ok: false, reason: 'skipped-by-request' }
        } else if (!wsLookup.registry) {
          pinned = { ok: false, reason: 'workspaceRegistry-unavailable' }
        } else if (typeof wsLookup.registry.pinSession !== 'function') {
          pinned = { ok: false, reason: 'pinSession-unsupported' }
        } else {
          try {
            await wsLookup.registry.pinSession(sessionId)
            pinned = { ok: true, reason: null }
          } catch (error) {
            // WorkspaceUnknownSessionError / WorkspaceArchivedSessionPinError land here.
            pinned = { ok: false, reason: messageOf(error) }
          }
        }

        // ── v0.3.3 step 6: 放开权限档。后台负责人无人值守，留在部署默认的 workspace-write + ask
        // 会卡在「等一个人点同意」；set() 只写这个会话的一条 permission/preset 事件并把
        // sandbox/approval 两个开关一起落定，**不动用户的全局默认**。resolve 先跑一次：未知名字
        // 在写任何东西之前就抛，不会留下半套开关。
        const liveSession = sessionOf(agent)
        // G-07：回执必须能看出「这个权限是你选的还是缺省给的」——`source` 就是那个机器读字段：
        // explicit（调用方/人显式选的）/ default-config（部署配置给的）/ fallback（安全缺省）。
        const permission = {
          requested: presetWanted !== null,
          preset: presetWanted,
          source: permissionPlan.source,
          configured: permissionPlan.configured,
        }
        if (presetWanted === DANGER_PERMISSION_PRESET) {
          permission.danger = true
          permission.confirmed = args.permissionPresetConfirm === true
          if (!permission.confirmed) {
            permission.warning =
              'danger-full-access（全盘写 + 免审批）是**显式选择**的：工具调用里传这个档本身算一次明确选择；' +
              '换届向导要求人在页面上再勾一次二次确认。'
          }
        }
        if (permissionPlan.notice) permission.notice = permissionPlan.notice
        if (presetWanted === null) {
          permission.reason = 'skipped-by-request'
        } else if (!liveSession) {
          permission.ok = false
          permission.reason = 'agent-session-unavailable'
          permission.hint = '拿不到这个会话的 Session 对象，权限档没动（它仍留在宿主默认档）。'
        } else {
          const presets = getPermissionPresets(ctx)
          if (!presets) {
            permission.ok = false
            permission.reason = 'permissionPresets-unavailable'
          } else {
            try {
              presets.resolve(presetWanted)
              presets.set(liveSession, presetWanted)
              permission.ok = true
            } catch (error) {
              permission.ok = false
              permission.reason = 'set-failed'
              permission.error = messageOf(error)
            }
          }
        }

        // ── v0.3.3 step 7: 给它一个能读的标题（时间戳前置；会 pin 标题、之后不再自动命名——见 CHANGELOG.md v0.3.3）。
        const titled = { requested: titleWanted !== null, title: titleWanted }
        if (titleWanted === null) {
          titled.reason = 'skipped-by-request'
        } else if (!liveSession) {
          titled.ok = false
          titled.reason = 'agent-session-unavailable'
        } else {
          const titles = getSessionTitle(ctx)
          if (!titles) {
            titled.ok = false
            titled.reason = 'sessionTitle-unavailable'
          } else {
            try {
              titles.rename(liveSession, titleWanted)
              titled.ok = true
            } catch (error) {
              titled.ok = false
              titled.reason = 'rename-failed'
              titled.error = messageOf(error)
            }
          }
        }

        // Enqueue the startup task with the SAME v4 shape send uses (one builder only).
        let scheduled
        if (prepareSessionId) {
          scheduled = { ok: false, reason: 'deferred-until-assignment' }
        } else if (!agent) {
          scheduled = {
            ok: false,
            reason: 'agent-not-found-after-create',
            hint: '会话建好了，但拿不到它的 Agent，任务没排进去（那条会话是空的，人可以打开后自己说第一句）。',
          }
        } else if (typeof agent.followup !== 'function') {
          scheduled = { ok: false, reason: 'followup-unsupported' }
        } else {
          try {
            const payload = domainMessage({ self, envelope })
            agent.followup(payload)
            scheduled = { ok: true, mode: 'followup', messageId: payload.id }
          } catch (error) {
            scheduled = { ok: false, reason: 'followup-failed', error: messageOf(error) }
          }
        }

        // ── 1.0（T16a-1 断账）：建会话**不记账**，这件事已经在 `booking` 那个键里说死了
        // （`written:false` + `reason:'session-create-does-not-book'`）。回执不再单独开一个
        // `claim` 段去讲"这个能力已经没有了"——那段只是历史说明，会把一屏回执的头条占掉。

        const observed = agent ? describe(agent, emptyIndex()) : null
        const taskLine = prepareSessionId
          ? '会话已准备，第一条提示词由任职入口在提交后投递。'
          : scheduled.ok
            ? `开工任务已排进去（将被唤醒开始干活）；它回话用 send，target=${replyKey}。`
            : `但开工任务没排进去（见 scheduled.reason）。`
        // v0.9.x：卡的情况必须说清楚——人要知道"接任者第一轮只会读那一个文件"。
        const cardLine = !handoffCardReport
          ? ''
          : handoffCardReport.ok
            ? `交接卡：${handoffCardReport.path}（${handoffCardReport.bytes} B，来源=${handoffCardReport.source}${handoffCardReport.written ? '' : '，演练未落盘'}）——它第一轮只读这张卡+回报，不会自己开工。`
            : `⚠️ 交接卡没生成（${handoffCardReport.reason}，来源=${handoffCardReport.source}）⇒ 开工任务退回老文案（读 PROJECT.md §当前状态/§下一步 各前 3 条）。`
        const groupLine = workspaceTitle === null ? '未分组' : workspaceTitle
        const workspaceLine =
          workspaceInfo.attached === true
            ? `已挂进工作区分组《${groupLine}》（workspaceId=${workspaceId}）：它的工作目录就是该工作区的目录，所以这次它「属于某个项目」。`
            : workspaceInfo.attachError !== null
              ? `⚠️ 会话已经建出来了，但宿主把它挂进工作区《${workspaceTitle ?? workspaceId}》时失败：${workspaceInfo.attachError} ⇒ 它这次落在左侧栏「未分组」里（按「已创建但未入组」如实回报，没有重建会话）。`
              : workspaceInfo.createFallback
                ? `⚠️ 按 workspaceId 建被宿主拒绝：${workspaceInfo.createFallbackError} ⇒ 已自动退回「只给 cwd」重试一次并成功，本次没有入组（行为回到 v0.3.1）。`
                : `这条 cwd 没有已存在的工作区分组（lookup=${workspaceInfo.lookup}），按 v0.3.1 的行为只给 cwd 建，没有入组。`
        const pinLine = pinned.ok
          ? `已把它置顶到《${groupLine}》的最上方（置顶会即时推给已打开的侧栏，不用刷新）。⚠️ 若那个分组是**折叠**的，请先点一下组名展开——折叠的分组一行都不渲染；展开后它在第 1 行（每个分组只渲染 5 条空闲行，砍的是第 6 条往后，砍不到它）。`
          : pinned.reason === 'skipped-by-request'
            ? '按默认**没有置顶**（插件建的会话不抢顶部位）；要置顶就在左侧栏点那一行「…」手动置顶。'
            : `置顶没做成（${pinned.reason}）⇒ 它不会排在分组最上方；找不到时${searchHint}。`
        const permissionLine =
          permission.ok === true
            ? `权限档已设成 ${permission.preset}（来源：${permissionSourceWords(permission.source)}${permission.source === 'explicit' ? '' : '，不是你手选的'}；只写这个会话的档，没动你的全局默认）。` +
              (permission.notice ? `⚠️ ${permission.notice}` : '')
            : permission.requested
              ? `⚠️ 权限档没设成（${permission.reason}）⇒ 它仍留在宿主默认档（workspace-write + ask）；后台无人值守时被拦可能卡住或失败关闭。`
              : `权限档按要求没动（保持宿主默认）。`
        // 1.0（T16a-1 断账）：这一行专门回答「建完会话，岗位归谁了」——答案是"没归谁，去 claim"。
        const bookingLine =
          `建会话**不记账**：岗位不随会话自动到手。` +
          `新会话要拿岗，得在它里面走 \`claim ${key ? `（${key}）` : ''}\`，或由具备覆盖权限的会话代认领。`
        const titledLine =
          titled.ok === true
            ? `标题已设为「${titled.title}」。`
            : titled.requested
              ? `⚠️ 标题没设成（${titled.reason}）。`
              : `标题按要求没动。`
        const modelLine = modelApplied
          ? modelApplied.ok
            ? `模型已铺成 ${modelApplied.provider}/${modelApplied.model}（来源：${modelApplied.source}；**下一轮请求生效**）。`
            : `⚠️ 模型没铺成（${modelApplied.error}；来源：${modelApplied.source}）⇒ 它仍用全局默认。`
          : ''
        return {
          created: true,
          session: {
            id: sessionId,
            shortId: short,
            cwd,
            project,
            projectFrom,
            layer,
            domain: split.domain,
            key,
            agentPreset: created?.agentPreset ?? agentPreset ?? null,
            topLevel: observed ? (observed.topLevel ?? null) : null,
            observedPreset: observed ? (observed.preset ?? null) : null,
            workspaceId,
            workspaceTitle,
            attachedToWorkspace: workspaceInfo.attached,
          },
          workspace: workspaceInfo,
          pinned,
          permission,
          titled,
          ...(modelApplied ? { modelApplied } : {}),
          scheduled,
          // v0.9.x：这张卡就是接任者第一轮唯一要读的材料（≤2KB）。没有卡时这里是 null，
          // 由 hint 说明为什么没生成——不假装成功。
          ...(handoffCardReport ? { handoffCard: handoffCardReport } : {}),
          // v0.8.4：随开工任务一起发出去的身份摘要（原文 task 在它之后，一字未改）。
          taskIdentity: identityHeader,
          // 1.0：`retire` / `retired` / `claim` 三个键已删除——建会话不顺手退役任何人，
          // 也不顺手把身份写过去。记账结果只剩 `booking` 一个中性投影（恒 written:false）。
          booking,
          ...ownership,
          self,
          hint:
            `新会话 ${sessionId}（短号 ${short}）已建好，工作目录 ${cwd}，岗位 ${key}。` +
            bookingLine +
            workspaceLine +
            pinLine +
            permissionLine +
            titledLine +
            modelLine +
            cardLine +
            `请到左侧会话列表点开 ${short} 那一条（本工具不会把它翻到前台：宿主侧没有 Host→Renderer 导航通道，只能人点一下，或由渲染层客户端插件代点）。` +
            taskLine,
        }
      } catch (error) {
        // Tool execution must never hard-fail the host either (P15).
        return { created: false, reason: 'unexpected-error', error: messageOf(error) }
      }
    },
  )
}

