/**
 * ⚠️ 本文件属于 **L3 宿主适配层**（内核解耦 wave5，2026-11-06 从 `lib/core/` 整文件搬来）。
 *
 * 为什么它不在 core：它需要宿主能力（`ctx`），而 `lib/core/` 是**只认账本与规则**的内核。
 * 搬家方式：**纯移动、零逻辑改动**——只重写相对 import 路径，其余逐字保留。
 *
 * 依赖方向：adapters → core 允许；**core → adapters 一行都不许**。
 * 原位置 `lib/core/tools-v2.js` 保留了一个转发层，等最后的收口波把它删掉。
 */
/**
 * dsh-post-owner — 五条原语的**宿主工具面**（T4）。
 *
 * 这一层只做四件事，业务判定全在 `primitives.js`：
 *   1. 取身份：`hostIdentity(exec)` —— **只认 `exec.agent.id`**；
 *   2. 补上下文：没给 project 时用调用者 cwd 的目录名（推不出就让原语拒绝，不猜路径）；
 *   3. 把参数**白名单**转发给原语（参数里出现 `force` / `session` 一律不进业务层）；
 *   4. 统一回执（`ok/code/message/operationId/postId/revision` + `wrote/zeroWrite`）。
 *
 * 为什么工具名是 `post`/`claim`/`handoff`/`release`/`terminate`（而不是 `*_domain`）：
 *   SPEC §2.4 的五条原语就是这五个词；1.0 的身份单位是「岗位」不是「域」，
 *   旧工具（`post_domain` / `claim` / `release_domain` …）随 T12/T16 退役，这里不沿用旧名。
 *
 * **没有任何 `force` 参数**（不是隐藏，是压根不声明、也不读）：代操作靠 authority——
 *   代认领/代交接/代退役/终结都走 `primitives.js` 的权限判定；无岗会话只能认领空岗。
 */

import { tool, warn } from './tools.js'
import { hostIdentity, projectFromCwd, forgedIdentityHints } from '../../core/identity.js'
import { resolveProjectForState } from '../../core/project-resolver.js'
import { claimPost, handoffPost, openPost, releasePost, terminatePost } from '../../core/primitives.js'
import { readBoard, refreshBoard } from '../../core/board.js'
import { stateRoot, SCOPE_SESSION } from '../../core/shared.js'
// 2026-11-11「退役可逆」：认领成功后要清退役标记。判据（retire.js 的 `retiredStateOf`）
// 与写入口（session-records.js 的原子写）**都复用现成的**，工具层只做"把两件事接起来"。
import { readSessionRecord, retiredStateOf } from '../../core/retire.js'
import { writeDomainStateAtomic } from '../../core/session-records.js'

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

/** 参数里若出现"看起来像身份"的字段，回执里如实说一句（但不参与任何判定）。 */
function identityNote(args) {
  const hits = forgedIdentityHints(args)
  return hits.length
    ? `（注意：参数里的 ${hits.join(' / ')} **不是身份**，已忽略；身份只认宿主注入的 exec.agent.id）`
    : ''
}

/**
 * J12（SPEC §9）：cwd 只能当"没给 project 时的默认值"，**绝不参与权限判定**。
 * 推不出项目时写操作要求显式传 project —— 不许拿 cwd 猜。
 */
function projectRequired() {
  return {
    ok: false,
    code: 'AUTHORITY_DENIED',
    message: '推不出项目：这个操作需要显式传 `project`（cwd 只当默认值，不参与权限判定，也不拿它猜项目）',
    operationId: null,
    detail: { reason: 'project-required' },
    wrote: false,
    zeroWrite: true,
  }
}

/** 把原语回执补上"身份来自哪里"的说明（只加字段，不改判定）。 */
function withIdentityNote(result, args) {
  const note = identityNote(args)
  if (!note || !result || typeof result !== 'object') return result
  return { ...result, identityNote: note }
}

/**
 * 退役可逆（2026-11-11 用户拍板）：退役者**认领成功**后自动解除退役。
 *
 * 为什么放在工具层而不是 `core/primitives.js`：`claimPost` 只认账本，不该知道
 * "会话状态文件"这种东西（core 层连 `session-records.js` 都不 import，见 `retire.js` 头注释）。
 * 工具层是宿主适配层，正好夹在"账本变了"和"会话状态要跟着变"之间。
 *
 * 三条判据全中才写（缺一都不写，也不报错）：
 *   ① 这次 claim 真的成功了（回执 `ok`）；
 *   ② 认领的**目标会话就是调用者自己**——代别人认领不许动别人的退役状态；
 *   ③ 它当前处于"生效中的退役"（`retiredAt` 有值且没被 `retiredClearedAt` 解除过）。
 * 已经解除过的不再写：幂等，不刷新时间戳。
 *
 * 写失败**绝不**把一次成功的认领变成失败（账本已经变了）：如实挂 `reentry` 字段，
 * 让人看见"岗位拿到了、但闸仍按退役算"。
 */
function clearRetiredAfterSelfClaim(receipt, sessionId, stateDir) {
  if (!receipt || receipt.ok !== true) return receipt
  const detail = receipt.detail || {}
  const newOwner = textOf(detail.newOwner)
  const actor = textOf(sessionId)
  if (!newOwner || !actor || newOwner !== actor) return receipt
  const read = readSessionRecord(stateDir, actor)
  if (!retiredStateOf(read).retired) return receipt
  const at = new Date().toISOString()
  let written = null
  try {
    written = writeDomainStateAtomic(
      stateDir,
      actor,
      {
        retiredClearedAt: at,
        retiredClearedBy: actor,
        retiredClearedNote: '认领岗位后自动回到体系（退役可逆，2026-11-11）',
      },
      SCOPE_SESSION,
    )
  } catch (error) {
    warn(`[retire-reentry] traceId=${textOf(receipt.operationId) || 'none'} 异常：清 ${actor} 的退役标记时抛错（${error && error.message ? error.message : String(error)}）；岗位已认领成功，闸仍按退役算。`)
    return { ...receipt, reentry: { retiredCleared: false, reason: 'threw', error: error && error.message ? error.message : String(error) } }
  }
  if (written && written.ok) {
    warn(`[retire-reentry] traceId=${textOf(receipt.operationId) || 'none'} 结果：${actor} 认领成功后退役标记已解除（retiredClearedAt=${at}）。`)
    return { ...receipt, reentry: { retiredCleared: true, retiredClearedAt: at } }
  }
  warn(`[retire-reentry] traceId=${textOf(receipt.operationId) || 'none'} 异常：${actor} 的退役标记**没清掉**（${(written && written.reason) || 'unknown'}）；岗位已认领成功，但闸仍按退役算。`)
  return { ...receipt, reentry: { retiredCleared: false, reason: (written && written.reason) || 'unknown' } }
}

// ---------------------------------------------------------------- D2：代退役后的 inject 通知

/**
 * D2（2026-11-09）：**代退役之后，被释放的那条会话得知道自己的岗位没了。**
 *
 * 为什么只做 `inject`、为什么失败必须如实报、为什么不补发：
 *   · `inject` 对离线目标**不排队**（`messaging.js:1067` 那一段：没 agent ⇒ `unreachable-race`，
 *     一个字节都不写）⇒ 投递失败就是"没送到"，回执不许写成成功。
 *   · 插件里**没有重投 worker**（`core/board.js:29` 自己点名这条）⇒ 这里**不做** pending 补发、
 *     不写补发队列：写一个没人 drain 的队列，只会让下一个人以为通知"会补上"。
 *   · best-effort：投递失败/抛错**绝不影响原语回执**（账本已经改了，`ok` 仍是 true）。
 *
 * `send` 用**现成那一份**：① 宿主注册表 `ctx.tools.get('send')`（bridge 已经把 1.0 的 send 注在那儿）；
 * ② 退路 `config.defs.send`（命令层拿的是同一份实现）。两条都拿不到 ⇒ `send-unavailable`，不抛。
 */
const RELEASE_NOTIFY_MODE = 'inject'
const RELEASE_NOTIFY_TRACE = 'd2-release-notify'

/** 取现成的 `send` 定义。**永不抛**：拿不到就回 null，由调用方如实写 `send-unavailable`。 */
function findSendDefinition(ctx, config) {
  try {
    const fromCtx = ctx && ctx.tools && typeof ctx.tools.get === 'function' ? ctx.tools.get('send') : null
    if (fromCtx && typeof fromCtx.execute === 'function') return fromCtx
  } catch (error) {
    warn(`[${RELEASE_NOTIFY_TRACE}] 从宿主工具表取 send 失败 ⇒ 试 config.defs：${error && error.message ? error.message : String(error)}`)
  }
  try {
    const fromDefs = config && config.defs && config.defs.send
    if (fromDefs && typeof fromDefs.execute === 'function') return fromDefs
  } catch (error) {
    warn(`[${RELEASE_NOTIFY_TRACE}] 从 config.defs 取 send 失败 ⇒ 视为 send 不可用：${error && error.message ? error.message : String(error)}`)
  }
  return null
}

/**
 * 给一次**成功的** `release` 回执补 `notify`（只增字段，不改 `ok` / `wrote` / 账本结论）。
 *
 * 判"是不是代退役"的口径：用**回执里的 `detail.previousOwner`**（`primitives.js:610` 就是
 * 改之前记下的原负责人），与调用者 id 不同 ⇒ 代退役；相同 ⇒ 自己交出自己 ⇒ **一次都不发**。
 * 刻意**不**在调用前再读一遍账本：那次读与事务之间是 TOCTOU 窗口，且会让"拒绝路径零写盘"
 * 之外多一条可失败路径；回执字段本身就是同一个事务里记下的前值。
 */
async function withReleaseNotify(receipt, { ctx, config, exec, actorSessionId }) {
  // 拒绝路径**零通知**：没成功就一个 send 都不许试（回执原样返回，多一个键都不加）。
  if (!receipt || receipt.ok !== true) return receipt
  const detail = (receipt && receipt.detail) || {}
  const previousOwner = textOf(detail.previousOwner)
  const actor = textOf(actorSessionId)

  // 自己交出自己（含 `/release` 不带 postId 的常态路径）：不发、也不假装发过。
  if (!previousOwner || previousOwner === actor) {
    return { ...receipt, notify: { attempted: false, reason: 'self-release' } }
  }

  const send = findSendDefinition(ctx, config)
  if (!send) {
    warn(`[${RELEASE_NOTIFY_TRACE}] traceId=${textOf(receipt.operationId) || 'none'} 代退役 ${previousOwner} 的通知**没发**：拿不到 send 定义。`)
    return { ...receipt, notify: { attempted: false, reason: 'send-unavailable' } }
  }

  const key = detail.name && detail.project ? `${textOf(detail.project)}:${textOf(detail.name)}` : textOf(detail.name) || textOf(receipt.postId)
  // 操作人写调用者会话 id（不用昵称/标题：那些是不可控文本，会进别人的上下文）。
  const message = `你的岗位 ${key} 已被 ${actor} 释放，你现在没有岗位。`
  warn(`[${RELEASE_NOTIFY_TRACE}] traceId=${textOf(receipt.operationId) || 'none'} 入口：代退役 ${previousOwner} 的 ${key} ⇒ inject 通知（mode=${RELEASE_NOTIFY_MODE}）。`)

  try {
    const result = await send.execute({ target: previousOwner, mode: RELEASE_NOTIFY_MODE, message }, exec)
    const delivered = Boolean(result && result.delivered === true)
    if (delivered) {
      warn(`[${RELEASE_NOTIFY_TRACE}] traceId=${textOf(receipt.operationId) || 'none'} 结果：通知已进 ${previousOwner} 的 inbox（inject，不唤醒）。`)
      return { ...receipt, notify: { attempted: true, delivered: true, target: previousOwner, mode: RELEASE_NOTIFY_MODE } }
    }
    // 必须说清的坑：离线目标 inject 不排队 ⇒ 这里是"真的没送到"，不是"稍后会送"。
    const reason = textOf(result && result.reason) || 'not-delivered'
    warn(
      `[${RELEASE_NOTIFY_TRACE}] traceId=${textOf(receipt.operationId) || 'none'} 结果：通知**没送到** ${previousOwner}（reason=${reason}）。` +
        '离线不排队、也**没有重投 worker** ⇒ 这条通知不会补发；账本变化照常成立。',
    )
    return { ...receipt, notify: { attempted: true, delivered: false, target: previousOwner, mode: RELEASE_NOTIFY_MODE, reason } }
  } catch (error) {
    // best-effort：send 抛错不许把 release 变成崩溃，也不许吞掉原因。
    const msg = error && error.message ? error.message : String(error)
    warn(`[${RELEASE_NOTIFY_TRACE}] traceId=${textOf(receipt.operationId) || 'none'} 异常：send 抛错 ⇒ 按"没送到"记，release 回执照常返。原因=${msg}`)
    return {
      ...receipt,
      notify: { attempted: true, delivered: false, target: previousOwner, mode: RELEASE_NOTIFY_MODE, reason: 'send-threw', error: msg },
    }
  }
}

/**
 * 建五个工具定义。返回 `{ post, claim, handoff, release, terminate }`（`bridge.js` 统一注册）。
 */
export function buildPostOwnerTools(ctx, config) {
  const stateDir = () => stateRoot(config && config.stateDir)
  // T6：安全日志可以整族关掉（配置里 `securityLog:false`）；默认开。
  const securityEnabled = !(config && config.securityLog === false)

  // ── 迁移阶梯阶段 2（2026-11-07）：cwd ⇒ 项目的解析从"目录名小写"升级为
  //   「账本里的 bindings 优先、没绑才退回目录名」。三条保险见 project-resolver.js 头注释；
  //   今天真实账本的 bindings 是空表 ⇒ 全部走兜底 ⇒ 行为逐字不变。
  //   显式传 project 的优先级**最高**（它本来就压过 cwd，也不该被绑定改掉）。
  const resolveProject = (args, cwd) => textOf(args.project) || resolveProjectForState(stateDir(), cwd).project

  return {
    post: tool(
      'post',
      '**开岗**（五原语之一）：在项目里建一个**空岗**（还没有负责人）。' +
        '身份只认宿主注入的会话；开岗需要覆盖该项目的权限（持 system 岗，或持该项目的 main 岗）。' +
        '岗位名在**项目内**唯一；名字若在**同项目**里被终结过，要传 `confirmReuseName:true` 才新建。' +
        '**没有 force 参数**：拒绝路径零写盘。',
      {
        name: { type: 'string', description: '岗位名（如 ui / asr）；不含冒号与斜杠' },
        project: { type: 'string', description: '项目名（postId 前缀）。不给就取调用者 cwd 的目录名（小写）；推不出会被拒。' },
        note: { type: 'string', description: '开岗说明：这个岗位为什么存在、管什么（会长期保留）' },
        confirmReuseName: { type: 'boolean', description: '同项目里有同名岗位被终结过时，true＝确认新建一个新的（旧的是墓碑，postId 不复用）' },
        operationId: { type: 'string', description: '幂等键。重试请带同一个；重复提交会回放上次结果而不是再执行一次' },
      },
      async (args, exec) => {
        const who = hostIdentity(exec)
        if (!who.ok) return who.receipt
        const src = args || {}
        if (!resolveProject(src, who.cwd)) return projectRequired()
        return withIdentityNote(
          openPost(stateDir(), {
            name: src.name,
            project: resolveProject(src, who.cwd),
            note: src.note,
            confirmReuseName: src.confirmReuseName === true,
            actorSessionId: who.sessionId,
            operationId: src.operationId,
            kind: 'work',
            securityEnabled,
          }),
          src,
        )
      },
    ),

    claim: tool(
      'claim',
      '**认领**（五原语之一）：把当前**空着**的岗位领到自己名下。' +
        '前置：岗位存在、未终结、当前无负责人、没有未过期的交接窗口、**你自己当前无岗**（一个会话最多一个岗位）。' +
        '代认领（`targetSessionId` 是别人）需要覆盖该岗位的权限（system / 同项目 main）。' +
        '岗位已有负责人时一律拒绝——换人请走 `handoff`，没有 force。',
      {
        postId: { type: 'string', description: '岗位 id（`项目:p序号`）；与 name 二选一，优先用它' },
        name: { type: 'string', description: '岗位名；跨项目重名时必须同时给 project' },
        project: { type: 'string', description: '名字所在项目（消歧用）；不给就取调用者 cwd 的目录名' },
        targetSessionId: { type: 'string', description: '代认领：把岗位领到这个会话名下（需要权限）；不给＝领给自己' },
        expectedRevision: { type: 'number', description: '乐观锁：岗位当前 revision 不等于它时拒绝（REVISION_CONFLICT）' },
        operationId: { type: 'string', description: '幂等键' },
      },
      async (args, exec) => {
        const who = hostIdentity(exec)
        if (!who.ok) return who.receipt
        const src = args || {}
        if (!textOf(src.postId) && !resolveProject(src, who.cwd)) return projectRequired()
        const receipt = claimPost(stateDir(), {
          postId: src.postId,
          name: src.name,
          project: resolveProject(src, who.cwd),
          targetSessionId: src.targetSessionId,
          expectedRevision: src.expectedRevision,
          actorSessionId: who.sessionId,
          operationId: src.operationId,
          kind: 'work',
          securityEnabled,
        })
        // 退役可逆：自己认领成功后自动解除退役（判据与写入口都在现成模块里）。
        return withIdentityNote(clearRetiredAfterSelfClaim(receipt, who.sessionId, stateDir()), src)
      },
    ),

    handoff: tool(
      'handoff',
      '**交接**（五原语之一）：同一把锁里把岗位从旧负责人换给新负责人，**岗位状态不变**（仍有人在岗）。' +
        '前置：岗位存在且有人、目标会话当前无岗、目标不是现任负责人。' +
        '授权：**现任负责人自己**可以交接；其他人必须持覆盖该岗位的权限（system / 同项目 main）。' +
        '有进行中的交接窗口时，目标必须与窗口一致、且窗口未过期。**没有 force。**',
      {
        postId: { type: 'string', description: '岗位 id；与 name 二选一' },
        name: { type: 'string', description: '岗位名' },
        project: { type: 'string', description: '项目名（消歧/缺省取 cwd）' },
        toSessionId: { type: 'string', description: '接任会话 id（目标，不是身份）' },
        reason: { type: 'string', description: '交接原因（写进历任链，可选）' },
        expectedRevision: { type: 'number', description: '乐观锁' },
        operationId: { type: 'string', description: '幂等键' },
      },
      async (args, exec) => {
        const who = hostIdentity(exec)
        if (!who.ok) return who.receipt
        const src = args || {}
        if (!textOf(src.postId) && !resolveProject(src, who.cwd)) return projectRequired()
        return withIdentityNote(
          handoffPost(stateDir(), {
            postId: src.postId,
            name: src.name,
            project: resolveProject(src, who.cwd),
            toSessionId: src.toSessionId,
            reason: src.reason,
            expectedRevision: src.expectedRevision,
            actorSessionId: who.sessionId,
            operationId: src.operationId,
            kind: 'work',
            securityEnabled,
          }),
          src,
        )
      },
    ),

    release: tool(
      'release',
      '**退役**（五原语之一）：交出**你自己那个岗位**，岗位留成空岗，会话继续存在、仍能收发消息。' +
        '**一个业务参数都不需要**（不传 postId 就是交出自己的岗）。' +
        '传 postId ＝ 代退役，需要覆盖该岗位的权限（system / 同项目 main）。**没有 force。**',
      {
        postId: { type: 'string', description: '代退役时指定岗位 id；不传＝交出自己当前持有的岗位' },
        operationId: { type: 'string', description: '幂等键' },
      },
      async (args, exec) => {
        const who = hostIdentity(exec)
        if (!who.ok) return who.receipt
        const src = args || {}
        const receipt = withIdentityNote(
          releasePost(stateDir(), {
            postId: src.postId,
            actorSessionId: who.sessionId,
            operationId: src.operationId,
            kind: 'work',
            securityEnabled,
          }),
          src,
        )
        // D2：只给**成功**回执补 notify；拒绝回执原样返回（拒绝路径零通知、零写盘）。
        return withReleaseNotify(receipt, { ctx, config, exec, actorSessionId: who.sessionId })
      },
    ),

    terminate: tool(
      'terminate',
      '**终结**（五原语之一）：把一个**空岗**变成墓碑——名字退出活跃集合，`postId` 永不复用，历史留档。' +
        '前置：岗位必须为空（还有人必须先把岗交出来）；需要覆盖该项目的权限（system / 同项目 main）。' +
        '岗位负责人不能终结岗位。**没有 force。**',
      {
        postId: { type: 'string', description: '岗位 id；与 name 二选一' },
        name: { type: 'string', description: '岗位名' },
        project: { type: 'string', description: '项目名（消歧/缺省取 cwd）' },
        note: { type: 'string', description: '终结说明（写进墓碑，长期保留）' },
        expectedRevision: { type: 'number', description: '乐观锁' },
        operationId: { type: 'string', description: '幂等键' },
      },
      async (args, exec) => {
        const who = hostIdentity(exec)
        if (!who.ok) return who.receipt
        const src = args || {}
        if (!textOf(src.postId) && !resolveProject(src, who.cwd)) return projectRequired()
        return withIdentityNote(
          terminatePost(stateDir(), {
            postId: src.postId,
            name: src.name,
            project: resolveProject(src, who.cwd),
            note: src.note,
            expectedRevision: src.expectedRevision,
            actorSessionId: who.sessionId,
            operationId: src.operationId,
            kind: 'work',
            securityEnabled,
          }),
          src,
        )
      },
    ),

    // T11：告示板（只读视图 + 可按需重建）。无岗/退役会话也能看（T9）。
    board: tool(
      'board',
      '**看告示板**（T11）：返回全体系岗位表（三态）、计数与最近事件摘要。' +
        '只读；`refresh:true` 时先按账本重建 `board.json` 再读。**任何会话都能看**（含无岗/退役）。',
      {
        refresh: { type: 'boolean', description: 'true＝先按当前账本重建告示板文件再读（默认只读现有文件，没有就重建）' },
      },
      async (args, exec) => {
        const who = hostIdentity(exec)
        if (!who.ok) return who.receipt
        const src = args || {}
        const dir = stateDir()
        const existing = readBoard(dir)
        const result = src.refresh === true || !existing.board ? refreshBoard(dir) : { ok: true, board: existing.board, error: null }
        // F6（2026-11-06）：**删掉了 `pendingNotices` 字段。**
        // 它原来读的是 `state/board-outbox.jsonl`，而那个文件**从来没有被任何生产者创建过**
        // （`publishBoard`/`enqueueBoardNotice` 生产零调用）⇒ 这个字段**永远是 0**。
        // 一个永远为 0 的"待投通知数"不是无害的装饰：它会让读回执的人以为"通知在排队，会有人投"，
        // 而真相反过来——`handoff-notice.js` 投不出去时留的 pending **没有任何重投者**，通知已经永久丢了。
        // 与其留一个说假话的数字，不如让这个字段不存在（回执里没有它 ⇒ 没人会误读它）。
        return {
          ok: result.ok === true,
          code: result.ok === true ? null : 'LEDGER_CORRUPTED',
          message: result.ok === true ? '告示板已就绪' : `告示板生成失败：${result.error}`,
          operationId: null,
          detail: { board: result.board || null },
          wrote: result.ok === true && src.refresh === true,
          zeroWrite: !(src.refresh === true),
        }
      },
    ),
  }
}

/**
 * 1.0 工具面清单（顺序即注册顺序）。
 * 五条身份原语 + 两个运行面工具（`send` 在 bridge 里从旧投递包装出来，`board` 在这里）。
 * J11（SPEC §9）：5 是「身份/治理工具」的数量，不是插件工具总数。
 */
export const POST_OWNER_TOOL_NAMES = ['post', 'claim', 'handoff', 'release', 'terminate', 'board']
