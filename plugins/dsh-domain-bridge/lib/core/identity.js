/**
 * dsh-post-owner — 身份层（SPEC §2.6 / §2.5）。
 *
 * 唯一一句规则：**调用者身份只认宿主注入的 `exec.agent.id`**。
 *   · 工具参数里**没有**「我是谁」这种字段；就算调用者偷偷塞一个 `session` / `sessionId` /
 *     `actorSessionId`，本层也**一个都不读**（测试里用"伪造身份无效"钉着）。
 *   · 参数里的 `targetSessionId` / `toSessionId` 永远只是**目标**（被代操作的会话），不是身份。
 *   · 权限不是独立字段，是「持有什么岗位」推导出来的（`posts.js` 的 `authorityOf`）。
 *
 * 2.0（T16 收尾）：本模块同时是**在任表的唯一出口**。原来 `dutiesOf()` / `describeSelf()` /
 * `splitDomainTarget()` / `resolvePostByLedger()` / `projectOfCwd()` 分散在 `declaration.js` 与
 * `registrations.js` 两个旧账模块里；收尾把它们并到这里 —— 旧账模块随后整文件删除，1.0 的
 * 「谁在岗」只有本模块一个读出口、`posts.json` 一个数据源。
 *
 * 业务判定在 `primitives.js`；本层不重复判一遍。
 */

import fs from 'node:fs'
import path from 'node:path'
import {
  CODES,
  authorityOf,
  coversPost,
  coversProject,
  readBook,
  readLegacyBook,
  resolvePost,
  activePosts,
} from './posts.js'
import { stateRoot, describe, dutyVerdictOf } from './shared.js'

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

/**
 * 宿主注入的身份。**这是全局唯一取"我是谁"的地方**。
 * 拿不到就回一个拒绝回执（调用方原样返回，不要继续往下走）。
 */
export function hostIdentity(exec) {
  const agent = exec && exec.agent ? exec.agent : null
  const sessionId = textOf(agent && agent.id)
  if (!sessionId) {
    return {
      ok: false,
      sessionId: null,
      cwd: null,
      receipt: {
        ok: false,
        code: CODES.AUTHORITY_DENIED,
        message: '宿主没有注入 exec.agent.id，无法确定调用者身份 ⇒ 拒绝这个写操作（不接受参数里的任何「我是谁」）',
        operationId: null,
        detail: { reason: 'no-host-identity' },
        wrote: false,
        zeroWrite: true,
      },
    }
  }
  // cwd 与 callerCwd() 同源同序（agent.cwd → session.header.cwd）。**五原语也靠它推默认项目**，
  // 所以这里少一条，工具面就会在"没有 workingDirectory 服务的宿主"上报 project-required。
  const headerCwd = textOf(agent && agent.session && agent.session.header ? agent.session.header.cwd : '')
  return { ok: true, sessionId, cwd: textOf(agent && agent.cwd) || headerCwd || null, receipt: null }
}

/** 从 cwd 推项目名（= postId 前缀）：取目录名、小写。推不出 ⇒ null（不猜）。 */
export function projectFromCwd(cwd) {
  const clean = textOf(cwd)
  if (!clean) return null
  const base = path.basename(clean.replace(/[\\/]+$/, ''))
  return base ? base.toLowerCase() : null
}

/**
 * 读账本算调用者的权限。
 * 账本读不懂 / 版本过新 ⇒ `{ok:false, code, error}`（调用方必须拒绝写入，不许"当无岗放行"）。
 * 空账本 ⇒ `{ok:true, authority:null}`（无岗＝无权限，这是正常状态）。
 */
export function authorityOfHost(stateDir, exec) {
  const who = hostIdentity(exec)
  if (!who.ok) return { ok: false, code: CODES.AUTHORITY_DENIED, error: 'no-host-identity', authority: null, sessionId: null }
  const read = readBook(stateRoot(stateDir))
  if (!read.ok) {
    return { ok: false, code: read.code, error: read.error, authority: null, sessionId: who.sessionId }
  }
  const book = read.book
  return { ok: true, code: null, error: null, authority: book ? authorityOf(book, who.sessionId) : null, sessionId: who.sessionId }
}

/**
 * 身份自检用：列举调用者"**看起来**在参数里声明了身份"的字段。
 *
 * 这些字段**不会被读取**；本函数只给工具层做"如实提示"（回执里带一句"参数里的身份被忽略"），
 * 绝不参与任何判定 —— 有了它，伪造身份既无效、又不会被静默吞掉。
 */
export const IDENTITY_LOOKING_ARGS = Object.freeze(['session', 'sessionId', 'actorSessionId', 'from', 'caller', 'self'])

export function forgedIdentityHints(args) {
  const src = args && typeof args === 'object' ? args : {}
  const hits = []
  for (const key of IDENTITY_LOOKING_ARGS) {
    if (src[key] !== undefined && src[key] !== null && src[key] !== '') hits.push(key)
  }
  return hits
}

// ------------------------------------------------------------------ 在任表（唯一读出口）

/** 体系根的唯一标记（spec §4 体系层清单第一项）。刻意不硬编码任何盘符路径。 */
const SYSTEM_ROOT_MARKER = 'SYSTEM-OVERVIEW.md'

/** `dutiesOf` 的行形状（与 0.8 的旧账行**逐字段一致**，GUI 的 `dutyDomainKey` 不换格式）。 */
function dutyRow({ key, project, domain, sessionId, since, layer }) {
  return { key, project, domain, sessionId, since: since ?? null, layer: textOf(layer) || 'domain' }
}

/** 账本 ⇒ 在任表。账本缺席/读不懂 ⇒ null（让 `dutiesOf` 走兜底或空表）。 */
function dutiesFromLedger(config) {
  let read
  try {
    read = readBook(stateRoot(config && config.stateDir))
  } catch {
    return { kind: 'broken' }
  }
  if (!read || read.ok !== true) return { kind: 'broken' }
  // 文件不存在时 readBook 回 `{ok:true, book:null}` ⇒ 这是**过渡窗口**，不是坏账本。
  if (!read.book) return { kind: 'absent' }
  const map = new Map()
  for (const post of activePosts(read.book)) {
    const sessionId = textOf(post.ownerSessionId)
    if (!sessionId) continue
    const project = textOf(post.project)
    const domain = textOf(post.name)
    if (!project || !domain) continue
    const list = map.get(sessionId) || []
    // `key` 用 `项目:岗位名`（人看的形状）；岗位的唯一 id 是 postId（`项目:pN`），不往这里放。
    list.push(dutyRow({ key: `${project}:${domain}`, project, domain, sessionId, since: post.since, layer: post.layer }))
    map.set(sessionId, list)
  }
  return { kind: 'ledger', map }
}

/**
 * 过渡窗口兜底：账本**文件还不存在**时读旧声明册 `domains.json`（0.8 → 1.0 升级的中间态）。
 *
 * 为什么保留它：1.0 的五条原语只写 `posts.json`，而 `migrate.js` 的实跑需要人显式确认
 * （`confirm:'YES-MIGRATE'`）。在迁移落盘之前，老用户的岗位只存在于旧册里——没有这段兜底，
 * 升级后所有人会突然"无岗"。**这是升级窗口，不是第二真值**：账本一旦存在就以账本为准。
 * 迁移实跑完成后（T14 收口），本函数连同 `readLegacyBook` 一起删。
 */
function dutiesFromLegacy(config) {
  const read = readLegacyBook(config && config.domainsFile)
  const map = new Map()
  if (!read || read.ok !== true || !Array.isArray(read.posts)) return map
  for (const post of read.posts) {
    const sessionId = textOf(post.ownerSessionId)
    if (!sessionId) continue
    const project = textOf(post.project)
    const domain = textOf(post.name)
    if (!project || !domain) continue
    const list = map.get(sessionId) || []
    list.push(dutyRow({ key: `${project}:${domain}`, project, domain, sessionId, since: post.since, layer: post.layer }))
    map.set(sessionId, list)
  }
  return map
}

/**
 * **在任表的唯一出口**：`sessionId -> 在任条目[]`。
 *
 * ① 账本 `posts.json` 存在且读得懂 ⇒ 唯一真值（1.0 的正常路径）。
 * ② 账本**不存在**或**读不懂** ⇒ 退回读旧册（升级窗口；见 `dutiesFromLegacy`）。
 *    为什么坏账本也退：`session-ledger.test.mjs` 的 L4 钉着这条——「账本坏了不等于没人」。
 *    迁移还没实跑（T14 要人确认）时，旧册仍是唯一可读的历史记录；此时把所有人报成"无岗"
 *    会让 GUI 的名册突然空掉，比"显示旧名单"更容易误导。写路径不受影响：`authorityOfHost()`
 *    读到坏账本一律拒写，所以这条兜底只影响**展示**，不会让坏账本变成可写的权威。
 *
 * 绝不抛。
 */
export function dutiesOf(config) {
  const fromLedger = dutiesFromLedger(config)
  if (fromLedger.kind === 'ledger') return fromLedger.map
  return dutiesFromLegacy(config)
}

/**
 * 工具回执里的 `self` 一律由它生成——`describe()` ＋ `dutiesOf()` 的同一套口径。
 * （旧调用点写 `describe(exec?.agent, emptyIndex())` 时不传在任表，`onDuty` 恒为 false。）
 */
export function describeSelf(agent, index, config) {
  return describe(agent, index, dutiesOf(config))
}

/**
 * `selfDutyOf(config, sessionId)`：**只拿得到 sessionId 时**的身份判定
 * （没有 agent 对象时用；与 `describeSelf()` 逐字同结论）。
 */
export function selfDutyOf(config, sessionId) {
  const id = String(sessionId ?? '').trim()
  if (!id) return { sessionId: null, ...dutyVerdictOf([]) }
  return { sessionId: id, ...dutyVerdictOf(dutiesOf(config).get(id) || []) }
}

/**
 * cwd ⇒ `{ project, isSystemRoot }`。项目短名沿用全体系同一口径：目录名小写（`projectFromCwd`）。
 *
 * `isSystemRoot` 的判据＝**cwd 里放着体系口径的唯一源 `SYSTEM-OVERVIEW.md`**（spec §4 的体系层清单
 * 第一项）。刻意不硬编码任何盘符路径：插件是 portable 的，机器相关的路径不许进代码。
 * 永不抛：cwd 拿不到 ⇒ `{project:null, isSystemRoot:false}`。
 */
export function projectOfCwd(cwd) {
  try {
    // 只认非空字符串：cwd 拿不到（null / undefined / 数字等）时如实回"推不出项目"，
    // 绝不把一个可疑值 String() 成项目名 —— 那会凭空造出 `<12345>:system` 这种键。
    if (typeof cwd !== 'string') return { project: null, isSystemRoot: false }
    const dir = cwd.trim()
    if (!dir) return { project: null, isSystemRoot: false }
    const base = path.basename(dir)
    const project = !base || base === '.' || base === path.sep ? null : base.toLowerCase()
    let isSystemRoot = false
    try {
      isSystemRoot = fs.existsSync(path.join(dir, SYSTEM_ROOT_MARKER))
    } catch {
      isSystemRoot = false
    }
    return { project, isSystemRoot }
  } catch {
    return { project: null, isSystemRoot: false }
  }
}

/** 名字合法性（岗位/项目/键的一段）。返回中文原因或 null。 */
export function checkName(value, label) {
  if (!value) return label + '不能为空。'
  if (value.includes(':')) return label + '里不能包含英文冒号（冒号是「项目:岗位」的分隔符）。'
  if (value.includes('/') || value.includes('\\')) return label + '里不能包含斜杠。'
  return null
}

/**
 * 拆 `"asr"` / `"misas:asr"` → `{ project, domain, key }`。
 * 裸岗位名借用 `projectArg`；两者都没有时回 `project:null, key:null`，由调用方自己推项目。
 */
export function splitDomainTarget(rawDomain, projectArg) {
  const raw = String(rawDomain ?? '').trim()
  if (!raw) return { error: '岗位不能为空。' }
  const colon = raw.indexOf(':')
  if (colon !== -1) {
    const project = raw.slice(0, colon).trim()
    const domain = raw.slice(colon + 1).trim()
    const problems = [checkName(project, '项目'), checkName(domain, '岗位')].filter(Boolean)
    if (problems.length) return { error: problems.join('；') }
    return {
      project,
      domain,
      key: project + ':' + domain,
      projectArgIgnored: Boolean(String(projectArg ?? '').trim()),
    }
  }
  const domain = raw
  const project = String(projectArg ?? '').trim()
  // Filter BEFORE the length check: an unfiltered `null` from checkName would produce
  // `{ error: '' }` — a falsy error the callers would happily ignore.
  const problems = [checkName(domain, '岗位'), project ? checkName(project, '项目') : null].filter(Boolean)
  if (problems.length) return { error: problems.join('；') }
  if (!project) return { project: null, domain, key: null }
  return { project, domain, key: project + ':' + domain }
}

/**
 * 按 target 在账本里找岗位（**不猜**）：
 *   ① 先当 postId 精确匹配（`p:p1` 这种完整键）；
 *   ② 带冒号 ⇒ 左「项目」右「名字」（`misas:asr`）；
 *   ③ 裸名 ⇒ 只按名字找；跨项目重名就返回 candidates，让调用方如实拒绝。
 * 返回 `{status:'hit'|'terminated'|'ambiguous'|'miss', post?, candidates?}`。
 */
export function resolvePostByLedger(book, rawTarget) {
  const target = textOf(rawTarget)
  if (!target || !book || !book.posts) return { status: 'miss' }
  if (book.posts[target]) {
    const post = book.posts[target]
    if (textOf(post.terminatedAt)) return { status: 'terminated', post }
    return { status: 'hit', post }
  }
  const colon = target.indexOf(':')
  const hit =
    colon === -1
      ? resolvePost(book, { name: target })
      : resolvePost(book, { name: target.slice(colon + 1), project: target.slice(0, colon) })
  if (!hit.post) {
    if (Array.isArray(hit.candidates) && hit.candidates.length) return { status: 'ambiguous', candidates: hit.candidates }
    return { status: 'miss' }
  }
  if (hit.code === CODES.POST_TERMINATED) return { status: 'terminated', post: hit.post }
  return { status: 'hit', post: hit.post }
}

/** 兼容旧口径的别名（工具层直接转发，避免每处都写 import）。 */
export { authorityOf, coversPost, coversProject }
