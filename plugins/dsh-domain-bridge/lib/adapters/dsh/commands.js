/**
 * ⚠️ 本文件属于 **L3 宿主适配层**（内核解耦 wave5，2026-11-06 从 `lib/core/` 整文件搬来）。
 *
 * 为什么它不在 core：它需要宿主能力（`ctx`），而 `lib/core/` 是**只认账本与规则**的内核。
 * 搬家方式：**纯移动、零逻辑改动**——只重写相对 import 路径，其余逐字保留。
 *
 * 依赖方向：adapters → core 允许；**core → adapters 一行都不许**。
 * 原位置 `lib/core/commands.js` 保留了一个转发层，等最后的收口波把它删掉。
 */
/**
 * dsh-post-owner — 斜杠命令层（薄编排：解析输入 → 查身份 → 调一条原语 → 回中文回执）。
 *
 * Design rule (frozen contract: `docs/CONTRACT.md` §3，仓库内文档):
 *   a command only parses the typed line, checks the caller's identity, calls ONE existing tool
 *   definition, and returns a Chinese receipt. It never re-implements governance.
 *   **判定读账本（`state/posts.json`），不读回执、不读旧账。**
 *
 * Registered commands: /register /initialize /handoff /retire /release /post /newpost /unpost /deretire
 * All of them are HOST commands (ctx.commands.register): the line is executed by the Host, never sent
 * to the model, and the invocation carries the calling Agent.
 */

import fs from 'node:fs'
import path from 'node:path'
// 2.0（T16 收尾）：身份相关的纯函数统一从 identity.js 取（旧账模块正在删）。
// 1.0（旧账剥离）：命令层只留 `dutiesOf` 一个身份出口（它内部：账本优先、旧账仅在账本缺席时兜底）。
// 以前这里还 import 了 loadDeclarations / identityOf / readRegistrations / listRegistrations —— 全删了。
import { dutiesOf, describeSelf, splitDomainTarget, projectOfCwd } from '../../core/identity.js'
import { resolveProjectForState } from '../../core/project-resolver.js'
import { retireSessionAtomic } from '../../core/session-records.js'
import { sessionOf, markRetired, minuteStamp } from './session-factory.js'
import { commandRetireGate, splitArgv } from '../../core/retire.js'
import { eventFromCommandCall, noteEvent } from '../../core/ledger.js'
import { stateRoot, isFullSessionId, isSessionIdLike, messageOf, emptyIndex, shortId } from '../../core/shared.js'
import { webOrigin } from './host-glue.js'
import { warn } from './tools.js'
import { buildHandoffCard, handoffTaskText } from '../../core/handoff-card.js'
// A+C（2026-11-12）：骨架位置的唯一解析入口（交接卡 / projectlog 都按它取）。
import { resolveProjectFacts } from '../../core/project-facts.js'
// 2026-11-12「对体系」＝人直接操作：保留操作者 id 只有一个定义（在 core/posts.js），
// 命令层只是把它当 `agent.id` 注入；`readBook` / `resolvePost` 给「人」补项目上下文用
// （人没有 cwd，推不出项目；**但绝不猜**——裸名跨项目命中时按账本的消歧规则拒绝）。
import { HUMAN_ACTOR_ID, readBook, resolvePost } from '../../core/posts.js'
import { broadcastLeadChange, summarizeBroadcast } from './handoff-notice.js'
// 1.0（T16a-1 ②）：岗位交接走六步编排（prepare → card → ack → confirm → swap → broadcast）。
import { runDomainPostHandoff } from './handoff-wiring.js'

const HANDOFF_DEFAULTS = {
  model: { provider: 'wb', model: 'cn:deepseek-v4.1-flash' },
  presets: { system: 'cordis', project: 'standard', domain: 'standard' },
  permission: { system: 'danger-full-access', project: 'workspace-write', domain: 'danger-full-access' },
}

/**
 * v0.8.20 `/release` 的审计 trace（三段式：入口 / 分支 / 结果 / 异常）。
 * 形如 `bridge-v061-1017` 的既有约定：`bridge-v<版本>-<月日>`，出问题按这串一搜就是整条故事线。
 */
const TRACE_ID_RELEASE = 'bridge-v0820-1026'

/**
 * 交接默认标题：`【体系】2026-10-22 19:48 · tixiweihu:system 接任`。
 * v0.8.9：把时间戳放回来——v0.8.5 改「按层建会话」时默认标题被简化成 `【体系】<键> 接任`，
 * 时间戳丢了，侧栏里连着几次换届看不出先后（用户 2026-10-22 报的 bug）。
 * 这里是**唯一**一处拼默认标题：`/handoff` 命令行与分步表单都从它取，不会再分叉。
 */
export function defaultHandoffTitle(layer, key, date = new Date()) {
  const prefix = layer === 'system' ? '【体系】' : layer === 'project' ? '【项目】' : '【岗位】'
  return `${prefix}${minuteStamp(date)} · ${key} 接任`
}

/** One-line receipt text. Everything user-facing is Chinese and states the next step. */
function reply(ok, lines) {
  const body = Array.isArray(lines) ? lines.join('\n') : String(lines)
  return { kind: ok ? 'success' : 'error', text: body }
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Split a command tail into whitespace-separated words (no quoting support needed here). */
function words(rawInput) {
  return textOf(rawInput).split(/\s+/).filter(Boolean)
}

/** Parse `key=value` pairs; returns { flags:Set, values:Map, rest:[] }. */
function parseFlags(tokens) {
  const flags = new Set()
  const values = new Map()
  const rest = []
  for (const token of tokens) {
    if (token.startsWith('--')) {
      flags.add(token.slice(2))
      continue
    }
    const eq = token.indexOf('=')
    if (eq > 0) {
      values.set(token.slice(0, eq), token.slice(eq + 1))
      continue
    }
    rest.push(token)
  }
  return { flags, values, rest }
}

/** The caller's cwd without throwing when the host service is absent. */
export function callerCwd(ctx, agent) {
  // cwd 的三条来源，按**确定性**排序：
  //   ① `agent.cwd`——宿主若直接挂上就用它（最省事，但不是所有宿主版本都挂）；
  //   ② `agent.session.header.cwd`——**一定存在**的那一处：dsh-session 的 `create()` 要求
  //      `meta.cwd` 必须是绝对路径，验证过才写进 immutable header。
  //      （2026-11-03 隔离 GUI 实测：只有 ①③ 时 `/initialize` 报「拿不到 cwd」——
  //       沙箱 profile 里 `ctx.get('workingDirectory')` 拿不到服务，而 ① 在真机 Agent 上本来就没有。
  //       同一份代码在真实宿主上能跑，纯粹因为那边服务在 ⇒ 少这一条就是"换台机器就坏"。）
  //   ③ `workingDirectory.get(session)`——需要服务在场，作为最后兜底。
  try {
    const direct = agent && typeof agent.cwd === 'string' ? agent.cwd.trim() : ''
    if (direct) return direct
    const header = agent && agent.session && agent.session.header ? agent.session.header.cwd : null
    if (typeof header === 'string' && header.trim()) return header.trim()
    const wd = ctx && typeof ctx.get === 'function' ? ctx.get('workingDirectory') : ctx && ctx.workingDirectory
    if (!wd || typeof wd.get !== 'function') return null
    const session = sessionOf(agent)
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

/* ------------------------------------------------------------------ 「人」操作（2026-11-12） */

/**
 * 「对体系」的动作 = **用户本人在界面上点的按钮**，不借任何会话的身份。
 *
 * 用户原话：「对体系的操作不是由当前会话所调用命令并执行的，而是相当于用户直接操作，是体系的前端」。
 * 改之前这四个动作拿卡片的 `callerSid` 当代操作人 ⇒ 空体系（一条活的在岗会话都没有）**完全点不动**。
 *
 * 判定只认**字面量** `'human'`（`/run` 的 `actorKind`）：不接受任何自报的会话 id ——
 * 人的身份由常量 `HUMAN_ACTOR_ID` 给出，不由请求体给出。
 *
 * ⚠️ 这不是鉴权：本机进程之间没有身份校验，这些端点的边界是「本机」，不是"验证过的人"。
 */
function humanOpOf(invocation) {
  return Boolean(invocation && invocation.actorKind === 'human')
}

/**
 * 「人」的最小 agent 壳。原语只读 `agent.id`（⇒ `hostIdentity()` ⇒ `args.actorSessionId`），
 * 权限则来自 `posts.js` 的 `authorityOf()` 里那**唯一一条**豁免。
 * 故意只给 `id`：人没有 session / cwd / header，给假的反而会让下游判据失真。
 */
function humanAgent() {
  return { id: HUMAN_ACTOR_ID }
}

/**
 * 「人」操作要用的 cwd。**只有两个来源，按确定性排序；拿不到就回 null（不猜、不兜底）**：
 *   ① `invocation.cwd` —— `/run` 透传（GUI 知道那个项目在哪个目录时走这条）；
 *   ② 账本里这个项目的根（`resolveProjectFacts`：ledger / binding 说了算，索引投影不算）。
 *
 * 为什么**不许**用插件自己的 cwd 兜底：`/spawn` 会拿它建一条**真会话**，
 * 兜错了就是把会话建进插件目录，而新会话的第一条任务还会指向错的项目。
 * 也因此 `/post` `/unpost` 在人操作时要求写全「项目:岗位」——人没有"当前会话"，推不出项目。
 */
function humanCwdOf(invocation, deps, project) {
  const given = textOf(invocation && invocation.cwd)
  if (given) return given
  const name = textOf(project)
  if (!name) return null
  try {
    const facts = resolveProjectFacts({ stateDir: deps && deps.config ? deps.config.stateDir : '', project: name })
    return textOf(facts && facts.root) || null
  } catch {
    return null
  }
}

/**
 * 账本里按「项目:岗位 | 岗位 | postId」找**未终结**的岗位行；裸名跨项目命中 ⇒ **不猜**，回原因。
 *
 * 只有「人」的 `/register domain` 用它：那条路本来只给岗位短名（界面上就是短名），
 * 而有会话的老路径靠 `who.cwd` 推项目；人没有 cwd ⇒ 唯一的项目来源是账本自己。
 * 消歧规则复用 `resolvePost()`（与五原语**逐字同一份**），不在命令层另写一套。
 */
function bookPostByKey(deps, key) {
  try {
    const raw = textOf(key)
    if (!raw) return { ok: false, error: '岗位名是空的' }
    const stateDir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
    if (!stateDir) return { ok: false, error: 'stateDir 未配置，读不到账本' }
    const read = readBook(stateDir)
    if (!read || read.ok !== true) return { ok: false, error: `账本读不懂（${(read && read.code) || 'unknown'}）` }
    const colon = raw.indexOf(':')
    const found = colon > 0
      ? resolvePost(read.book, { name: raw.slice(colon + 1), project: raw.slice(0, colon) })
      : resolvePost(read.book, { name: raw })
    if (!found.post) return { ok: false, error: found.reason || `账本里没有 ${raw}` }
    return { ok: true, post: found.post }
  } catch (error) {
    return { ok: false, error: messageOf(error) }
  }
}

/**
 * 一段 cwd 属于哪个项目（**迁移阶梯阶段 2**：账本里的 bindings 优先，没绑才退回目录名）。
 *
 * 为什么要 config：解析要看账本里的绑定表，光有 cwd 不够。
 * 拿不到 config（老调用形状）时退回纯 cwd 推算，**口径仍然正确**——
 * 今天真实账本的 bindings 是空表，两条路同结论。
 */
function projectNameOf(cwd, config) {
  if (config && config.stateDir !== undefined) {
    return resolveProjectForState(config.stateDir, cwd).project || null
  }
  const resolved = projectOfCwd(cwd)
  return resolved && resolved.project ? resolved.project : null
}

/**
 * 1.0（2026-11-02 旧账剥离）：**在任表只有一本账**——`dutiesOf(config)`（内部就是 `posts.json`，
 * 只在账本缺席/读不懂时才退回旧两本册子）。命令层这些"我持有哪几个岗"的读取一律走它。
 *
 * 旧写法 `ownedDomains(domainsFile, sessionId)` 直接读 `domains.json` 的 owners；
 * 那本册子早就跟账本不同步，读它只会给出**错的答案**（`/release` 曾因此退错人）。
 */
function ownedPostsOf(deps, sessionId) {
  try {
    const list = dutiesOf(deps && deps.config).get(String(sessionId)) || []
    return list.filter((row) => row && row.layer === 'domain')
  } catch {
    return []
  }
}

/** 全体系里短名＝这个的全部在任岗位（跨项目，只读；用于把"我明明有 asr"这类错觉解释清楚）。 */
function postsByShortName(deps, short) {
  const wanted = String(short || '').trim().toLowerCase()
  if (!wanted) return []
  const out = []
  try {
    for (const list of dutiesOf(deps && deps.config).values()) {
      for (const row of list) if (String(row.domain || '').toLowerCase() === wanted) out.push(row)
    }
  } catch {
    /* 读不到就当没有：这是提示信息，不是判定 */
  }
  return out
}

function identitySummary(deps, sessionId, cwd) {
  const rows = (() => {
    try {
      return dutiesOf(deps && deps.config).get(String(sessionId)) || []
    } catch {
      return []
    }
  })()
  const domains = rows.filter((row) => row && row.layer === 'domain')
  const project = projectNameOf(cwd, deps && deps.config)
  const systemRoot = projectOfCwd(cwd).isSystemRoot
  const layerWords = {
    system: '体系主会话',
    project: '项目主会话',
    domain: '负责人',
  }
  const roles = rows.map((role) => `${layerWords[role.layer] || role.layer}（${role.key}）`)
  return { identity: { roles: rows }, domains, project, systemRoot, roles }
}

/* ------------------------------------------------------------------ /register */

function registerCommand(ctx, deps) {
  const { config, defs } = deps
  // 1.0：五原语走独立通道（defs 里那几个同名键是旧实现，写 domains.json）
  const prims = (deps && deps.prims) || {}
  return {
    name: 'register',
    description: '认领岗位：体系主 / 项目主 / 空岗负责人（底层＝`claim` 原语；不带参数＝只看当前身份与可选项）',
    input: { hint: 'system | project [项目名] | domain <岗位>' },
    async handler(invocation) {
      /* ── 2026-11-12「人」分支：`/run` 传了 `actorKind:'human'` 就是人在界面上点的按钮。
         人的身份＝常量 `human:gui`（不是任何一个会话）；下面每一处 `{ agent }` 用的都是这个壳。
         人没有"自己"：`/register system` 与 `/register project` 是**把岗认给自己**，人不适用，明确拒。 */
      const humanOp = humanOpOf(invocation)
      const agent = humanOp ? humanAgent() : invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法注册。请在会话窗口里直接执行这条命令。'])

      const cwd = humanOp ? humanCwdOf(invocation, deps, null) : callerCwd(ctx, agent)
      const tokens = words(invocation.rawInput)
      // v1.2（2026-10-29 奥卡姆）：删除「强制接手 / 代退役」——不再接受 takeover / --retire。
      if (tokens.some((t) => t === 'takeover' || t === '--takeover' || t === 'retire' || t === '--retire')) {
        return reply(false, [
          '❌ 不再支持 `takeover` / `--retire`（强制接手、代退役已移除）。',
          '· 换人：走 `/handoff`（正规换届，必须新建会话接班）。',
          '· 退役：由现任会话自己 `/retire`；空岗终结用 `/unpost`。',
        ])
      }
      // 1.0（旧账剥离）：身份与"我持有哪几个岗"一律从 `dutiesOf(config)` 出（账本在前、旧册只兜底）。
      // 以前这里还读 `domains.json` 的 registrations 打"册子读不懂"警告——那本册子已经不是真值了，
      // 继续读它只会让人以为它还算数。
      const summary = identitySummary(deps, sessionId, cwd)

      if (tokens.length === 0) {
        // 「人」没有身份可列：不要拿会话那套文案（"当前身份 / 持有的岗位"）糊他。
        if (humanOp) {
          return reply(true, [
            '**你是「人」（GUI 前端）**，不是账本里的任何会话 —— 所以没有"当前身份"可列。',
            '',
            '**你能做的只有一条**：',
            '· `/register domain <项目:岗位> target=<会话id>`　把某个**空岗**认给某个会话（人不能把岗位认给自己）。',
            '',
            '**你不能做**：`/register system` / `/register project` —— 那两条是「把岗认给自己」，',
            '而人没有"自己"这个身份；体系主 / 项目主岗要在相应会话里注册。',
          ])
        }
        const lines = []
        lines.push(`**当前身份**：${summary.roles.length ? summary.roles.join('、') : '未注册任何身份'}`)
        lines.push(`**cwd**：${cwd || '(取不到)'}　**项目名**：${summary.project || '(推不出)'}`)
        if (!cwd) lines.push('⚠️ 拿不到 cwd ⇒ 注册会失败。请确认这条命令是在一个有工作目录的会话里执行。')
        lines.push(summary.domains.length
          ? `**持有的岗位**：${summary.domains.map((row) => row.key).join('、')}`
          : '**持有的岗位**：无')
        lines.push('')
        lines.push('**你现在能做什么**：')
        lines.push('· `/register system`　注册为**体系主会话**（cwd 应含体系口径源 SYSTEM-OVERVIEW.md；新建体系根时加 `--confirm`）')
        lines.push('· `/register project [项目名]`　注册为**项目主会话**（默认用 cwd 目录名；骨架还没建也能先注册，之后再 `/initialize`）')
        lines.push('· `/register domain <岗位>`　认领一个**空岗**（岗位已有人时不可认领；换人走 `/handoff`；退役由本人 `/retire`）')
        lines.push('· `/handoff`　把职责交给新建会话　·　`/release <项目:岗位>`　只交出岗位（会话继续在岗）　·　`/retire`　结束整个会话的任职（交出它那个岗位 + 撤注册 + session 暂停 + 改标题）')
        return reply(true, lines)
      }

      const layer = tokens[0].toLowerCase()
      /* ── 边界③（2026-11-12）：**「人」不能 `/register system` / `/register project`**。
         这两条的全部含义是「把这个岗认给**我自己**」，而人没有"自己"这个身份——
         人既不是账本里的会话，也不该因为"在这台机器上点了一下"就变成体系主。
         所以在命令层直接拒，并给出去处（体系主/项目主在自己的会话里注册）。
         注意：**拒在这两条分支之前**，不依赖 `!cwd` 之类的副作用兜住 —— 那样会给
         "碰巧有 cwd 就放行"留下一条缝。 */
      if (humanOp && (layer === 'system' || layer === 'project')) {
        return reply(false, [
          `❌ 「人」不能 \`/register ${layer}\`：这两条是**把岗认给自己**，而人没有"自己"这个身份。`,
          '· 人不是账本里的会话，不能持有任何岗位（否则会写出永远没人能退役的僵尸岗）。',
          '· 体系主岗是**建制**，要在体系主/项目主会话里注册；界面上人能做的是「把空岗认给某个会话」：',
          '  `/register domain <项目:岗位> target=<会话id>`。',
        ])
      }
      if (layer === 'system') {
        if (!cwd) return reply(false, ['拿不到 cwd，无法判断体系根。'])
        const project = projectNameOf(cwd, config)
        if (!project) return reply(false, ['推不出项目名（cwd 是盘根或取不到）⇒ 生成不了注册键。请在有目录名的会话里执行。'])
        // 顺序约定：注册在前、初始化在后。缺 SYSTEM-OVERVIEW.md 时不再拒绝（那正是"新体系根还没建骨架"
        // 的正常状态），改成要一次显式确认——自封体系主是高权限动作，值得按一下；但卡住流程不值得。
        const isSystemRoot = projectOfCwd(cwd).isSystemRoot
        const confirm = tokens.slice(1).some((token) => token === '--confirm' || token === 'confirm')
        if (!isSystemRoot && !confirm) {
          return reply(false, [
            `cwd 里没有体系口径源 SYSTEM-OVERVIEW.md：${cwd}`,
            '若这就是新建的体系根（骨架还没建），确认一次即可注册：',
            '· `/register system --confirm`　（该文件**不会**被自动创建：`/initialize` 只建项目骨架，体系层文件要人手补或从模板拷）',
            '若走错目录了，请到体系根目录下的会话里执行，或改用 `/register project`。',
          ])
        }
        // ── 1.0（T16a-1，体系主 2026-11-02 第四轮）：**三层统一走 claim 原语**。
        // claim 本来就支持 system/project 层（posts.json 里就有这两种层的岗位）；
        // 之前那版"另两层拒绝"只是接线没到位时的临时措施，不该固化进 1.0。
        return claimViaPrimitive(deps, { name: 'system', project }, agent)
      }

      if (layer === 'project') {
        const positional = tokens.slice(1).filter((token) => !token.startsWith('--') && token !== 'confirm')
        const project = (positional[0] || projectNameOf(cwd, config) || '').toLowerCase()
        if (!project) return reply(false, ['推不出项目名：cwd 拿不到，也没传项目名。用法：`/register project <项目名>`。'])
        // 注册在前、初始化在后：不再要求项目根先有 PROJECT.md（新目录默认是空的）。
        // 仍保留「把 cwd 规整到项目根」——防止在子目录里注册，键必须落在项目根目录名下。
        const root = (cwd && path.basename(cwd).toLowerCase() === project ? cwd : maybeProjectRoot(cwd, project)) || cwd
        // 1.0（体系主第四轮）：三层统一走 claim 原语。
        return claimViaPrimitive(deps, { name: 'main', project }, agent)
      }

      if (layer === 'domain') {
        // D1（2026-11-09）：`/register domain <岗位> [target=<会话id>]`。
        // 为什么需要 target：hub 的「找会话认领」要替**另一个**会话认领，而原语 `claim` 早就支持
        // `targetSessionId`（代认领，authority 由 `coversPost` 判）。旧实现只能"认领到自己"，
        // 于是 hub 那侧只能把**目标会话当成 caller** 去派发 `/register domain X` —— 目标窗口没开时
        // `menu.js` 的「这条会话现在没有活 Agent」直接把它拒掉（离线必失败）。
        // 现在给 target：命令层只解析出会话 id，授权仍由原语判（**不在命令层再实现一遍 coversPost**）。
        const parsed = parsePostArgs(tokens.slice(1), ['target'])
        const target = parsed.positional[0]
        if (!target) {
          return reply(false, ['用法：`/register domain <岗位> [target=<会话id>]`（认领一个空岗，或替某个会话代认领）。',
            '想看现有岗位：用 `board` 工具，或在会话里问一句「列出在岗岗位」。'])
        }
        if (parsed.unknown.length) {
          return reply(false, [
            `❌ 不认识的参数：${parsed.unknown.join('、')}`,
            '用法：`/register domain <岗位> [target=<会话id>]`',
          ])
        }
        if (!defs || !prims.claim) return reply(false, ['claim 原语不可用（插件未完整加载），岗位注册暂不可用。'])
        // target 解析口径复用 `resolveSessionTarget`（与 `/handoff target=` 同一条）：
        // · 完整 id ⇒ **原样接受，不要求它在在线**（离线会话照样接身份——这正是本条的**全部意义**）；
        // · 短号 ⇒ 只在 knownSessionIds 里**唯一命中**时接受（宁可拒绝，也不猜错人）。
        let claimedFor = null
        const rawTarget = textOf(parsed.values.get('target'))
        if (rawTarget) {
          const resolved = resolveSessionTarget(ctx, deps, rawTarget)
          if (!resolved.ok) {
            const lines = [resolved.text]
            if (resolved.candidates && resolved.candidates.length) {
              lines.push(`· 候选：${resolved.candidates.slice(0, 8).map((id) => `\`${id}\``).join('、')}`)
            }
            lines.push('· 完整会话 id（`session-<uuid>`）即使目标**离线**也会被接受。')
            return reply(false, lines)
          }
          claimedFor = resolved.id
        }
        // v1.2：认领只走 claim（空岗才成；有人则 conflict）。不再传 force/retire。
        // 1.0：target 可能是「项目:岗位」——直接当 name 传会丢项目，claim 会按 cwd 猜错项目。
        const colon = String(target).indexOf(':')
        let baseArgs =
          colon > 0
            ? { name: target.slice(colon + 1), project: target.slice(0, colon) }
            : { name: target }
        /* 2026-11-12「人」补项目上下文：界面上点「认领」送来的就是**岗位短名**，而有会话的老路径
           靠 `who.cwd` 把项目补出来 —— 人没有 cwd。所以这里唯一的项目来源是账本自己，
           且**不猜**：裸名跨项目命中时 `bookPostByKey` 直接回"写全「项目:岗位」"。
           人还是不带 target ⇒ 认领必然被原语拒（边界②），这里不用重复判。 */
        if (humanOp && colon <= 0) {
          const looked = bookPostByKey(deps, target)
          if (!looked.ok) {
            return reply(false, [
              `❌ 认不了 \`${target}\`：${looked.error}`,
              '· 「人」没有会话目录（cwd），推不出项目 ⇒ 请写全「项目:岗位」，例如 `/register domain tixiweihu:asr target=<会话id>`。',
            ])
          }
          baseArgs = { name: looked.post.name, project: looked.post.project }
        }
        const claimArgs = claimedFor ? { ...baseArgs, targetSessionId: claimedFor } : baseArgs
        const result = await prims.claim.execute(claimArgs, { agent })
        // 2026-11-03：回执的 ok **必须跟着原语走**。以前这里写死 `reply(true, …)`，
        // 于是 `claim` 回 POST_NOT_FOUND / POST_ALREADY_STAFFED 时，命令依然报"成功"，
        // 只是因为下面把整个 JSON 摊给人看，才没被当成假绿（错误码藏在正文里）。
        const succeeded = result && result.ok === true
        return reply(succeeded, [
          `**岗位注册回执**（原样来自 claim 原语${succeeded ? '' : '，**这次没成功**'}）`,
          '```json',
          JSON.stringify(result, null, 2),
          '```',
        ])
      }

      return reply(false, [`不认识的层级：\`${layer}\``, '可选：`system` / `project` / `domain`。不带参数执行 `/register` 看当前身份。'])
    },
  }
}

/**
 * 1.0（T16a-1，体系主 2026-11-02 第四轮）：`/register` 三层的**统一出口**。
 *
 * 为什么不再是"system/project 拒绝"：`claim` 原语本来就支持这两层（`posts.json` 里就有
 * `layer:system` / `layer:project` 的岗位）；拒绝只是接线没到位时的临时措施，固化进 1.0 会留下
 * "同一个命令四种说法"。
 *
 * 账本里没有这个岗位 ⇒ 说真话：**先 post 开岗，再 claim**（这是 claim 的正常前置，
 * 不是"接线未完成"）。
 */
async function claimViaPrimitive(deps, { name, project }, agent) {
  // ⚠️ 2026-11-03：这里原来写的是 `const claim = defs && prims.claim ? … : null`——
  // 而 `prims` 是 `registerCommand()` **函数体内**的局部变量（`const prims = deps.prims`），
  // 本函数在模块作用域，读到的 `prims` 是 undefined ⇒ **ReferenceError** ⇒ 被 apply / 命令闸的
  // try-catch 吞成一句警告。后果：`/register system` 与 `/register project` 两条路**从来没跑通过**
  // （与 832 行那条老注释是同一类 bug，那次修的是 /retire，漏了这一处）。
  // 现在自己取一次：`deps.prims` 优先（新通道），`deps.primitives` 兜底（老调用形状）。
  const prims = (deps && (deps.prims || deps.primitives)) || {}
  const claim = prims.claim || null
  if (!claim || typeof claim.execute !== 'function') {
    return reply(false, ['claim 原语不可用（插件未完整加载），无法注册岗位。'])
  }
  const result = await claim.execute({ name, project }, { agent })
  const code = result && result.code ? String(result.code) : ''
  if (code === 'POST_NOT_FOUND') {
    return reply(false, [
      `❌ 账本里还没有 \`${project}:${name}\` 这个岗位 ⇒ **先开岗，再认领**。`,
      `· ① 先 \`post\` 开岗：\`post(name='${name}', project='${project}')\``,
      `· ② 再 \`claim\` 认领同一个岗位（空岗才能认领）。`,
    ])
  }
  return reply(true, ['**岗位注册回执**（来自 claim 原语）', '```json', JSON.stringify(result, null, 2), '```'])
}


/**
 * 1.0：把「项目:岗位 / 岗位 / postId」解析成账本里的 **postId**。
 * v2 的 release / terminate 只认 postId；传 name/project 会被忽略，
 * 而 release 的 postId=undefined 意味着"交出我自己"——那会退错人。
 */

/** 1.0：从 posts.json 读某会话**当前持有**的活跃岗位（旧账 ownedDomains 已不适用）。 */
function ownedPostsInBook(deps, sessionId) {
  try {
    // ⚠️ 必须过 `stateRoot()`：部署配置里 `stateDir` 通常是**空串**（默认值由 `stateRoot` 补成
    // `<home>/state`）。原语写盘走的是 stateRoot 解析后的目录，这里若拿裸 config.stateDir，
    // 空串会让本函数直接 return [] ⇒ 账本明明有行、命令却说"你没有岗位"。
    // 这是本轮真机模拟抓到的缺陷（开岗成功、/unpost 却说"账本里没有岗位"）。
    const stateDir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
    if (!stateDir) return []
    const file = path.join(stateDir, 'posts.json')
    if (!fs.existsSync(file)) return []
    const book = JSON.parse(fs.readFileSync(file, 'utf8'))
    return Object.values((book && book.posts) || {})
      .filter((row) => !row.terminatedAt && row.ownerSessionId === sessionId)
      .map((row) => ({ key: row.postId, name: row.name, project: row.project }))
  } catch {
    return []
  }
}

/**
 * 在 `posts.json` 里按 key 找**未终结**的岗位行：`postId` 精确 > 「项目:岗位」> 裸名。
 * 找不到（含账本不存在 / 读不懂 / 已终结）一律回 `null`——命令层据此如实回绝，绝不猜。
 *
 * 为什么命令层要自己读账本：v2 原语只回回执，而 `/newpost` 在**调原语之前**就要判断
 * 「这个岗存在吗、有人吗」，否则会白建一个会话。读的是真值文件（不是回执、不是旧账）。
 */
function findActivePostByKey(deps, key) {
  try {
    const raw = String(key || '').trim()
    if (!raw) return null
    // ⚠️ 同 ownedPostsInBook：必须过 `stateRoot()`，否则部署配置里 stateDir 为空串时
    // 这里会把"账本里有这个岗"误判成"没有"，命令层随即回绝（真机已踩）。
    const stateDir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
    if (!stateDir) return null
    const file = path.join(stateDir, 'posts.json')
    if (!fs.existsSync(file)) return null
    const book = JSON.parse(fs.readFileSync(file, 'utf8'))
    const posts = Object.values((book && book.posts) || {}).filter((row) => !row.terminatedAt)
    const exact = posts.find((row) => row.postId === raw)
    if (exact) return exact
    const colon = raw.indexOf(':')
    if (colon > 0) {
      const project = raw.slice(0, colon).toLowerCase()
      const name = raw.slice(colon + 1)
      return (
        posts.find((row) => String(row.name) === name && String(row.project || '').toLowerCase() === project) ||
        null
      )
    }
    return posts.find((row) => String(row.name) === raw) || null
  } catch {
    return null
  }
}

function resolvePostIdByKey(deps, key) {
  const hit = findActivePostByKey(deps, key)
  return hit ? hit.postId : null
}

function maybeProjectRoot(cwd, project) {
  if (!cwd) return null
  const candidate = path.join(path.dirname(cwd), project)
  return fs.existsSync(candidate) ? candidate : null
}

/* --------------------------------------------------------------- /initialize */

function initializeCommand(ctx, deps) {
  return {
    name: 'initialize',
    description: '生成或补全运行骨架（默认只补不改；加 check＝只报告不写盘）',
    input: { hint: 'check' },
    async handler(invocation) {
      const agent = invocation && invocation.agent
      const cwd = callerCwd(ctx, agent)
      const check = words(invocation.rawInput).includes('check')
      if (!cwd) return reply(false, ['拿不到 cwd，无法判断要初始化哪个目录。'])
      let runInitialize = deps.runInitialize
      if (typeof runInitialize !== 'function') {
        return reply(false, ['初始化器未加载（bootstrap.js 不可用）。'])
      }
      // cwd 是本命令从 workingDirectory 服务解析出来的（**Agent 对象不带 cwd**）⇒ 必须显式传进去，
      // 否则初始化器认为「拿不到项目根」，把整份清单都报成需人工（真机症状：`待人工: [object Object]`×6）。
      const result = await runInitialize({ check, projectRoot: cwd, cwd }, { agent }, deps.config)
      const target = result.projectRoot || cwd
      const lines = [`**${check ? '检查' : '补全'}结果**：${target}`]
      // 回执条目是对象（{path,kind,status,statusNote}）：只取 path，直接 join 对象会变成 [object Object]。
      const namesOf = (rows) => (Array.isArray(rows) ? rows : [])
        .map((row) => (row && typeof row === 'object' ? String(row.path ?? '') : String(row)))
        .filter(Boolean)
      const push = (label, rows) => {
        const names = namesOf(rows)
        if (names.length) lines.push(`· ${label}：${names.join('、')}`)
      }
      push('已存在', result.existed)
      push('已创建', result.created)
      push('待人工', result.manual)
      if (result.system) lines.push(`· 体系层：${result.system.ok ? '齐全' : `缺 ${(result.system.missing || []).join('、')}`}`)
      if (check) push('将会创建', result.wouldCreate)
      if (!result.ok) {
        lines.push(
          result.error === 'project-root-unknown'
            ? `⚠️ 没能开工：拿不到可用的项目根目录（cwd=${cwd}）`
            : `⚠️ 没能开工：${result.error || '未知原因'}`,
        )
      }
      if (result.hint) lines.push('', result.hint)
      return reply(true, lines)
    },
  }
}

/* ----------------------------------------------------------------- /handoff */

/**
 * 交接默认任务文案（v0.9.x「换届交接瘦身」）。
 *
 * 实测口径（不用重新调研）：换届首轮 94~100% 的时间是模型时延，每一步固定 30~40k token 是
 * 工具 schema；**有「开局只读、先别改文件」禁令的首轮只有 3~11 步，没有禁令的那次 66 步 / 585 秒**。
 * 所以默认文案改成**固定短模板（≤300 字）**：核身份 → 只读一张 ≤2KB 的交接卡 → 回报三行 →
 * 本轮不改文件。卡由 `handoff-card.js` 生成（`/handoff` 调用点先生成再把路径填进来）；
 * 卡生成失败时退回老文案，并在开头如实写失败原因。
 *
 * 历史包袱（v0.8.5 修过、仍然有效）：`_registry\` 只有**体系根**才有，独立项目根是
 * `/initialize` 建的骨架 ⇒ 老文案里那句「这个目录没有体系交接包、不用去找」只属于**回退分支**，
 * 不再出现在正常路径上（正常路径根本不让人去读那些大文件）。
 */
export function defaultHandoffTask(args = {}) {
  return handoffTaskText(args)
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
  // 旧账剥离：以前这里并旧册 registrations + owners；1.0 只有账本说了算。
  try {
    for (const [sid] of dutiesOf(deps && deps.config)) if (sid) ids.add(String(sid))
  } catch {
    /* ignore */
  }
  return [...ids]
}

/**
 * 会话目标解析（v0.8.7 `target=<现存会话>` 用）：
 *   · 完整 id（`session-<uuid>`）⇒ 原样接受，**不要求它现在在线**（离线会话也能接身份，只是拿不到活 Agent）；
 *   · 短号 `sess-xxxxxxxx` / 片段 ⇒ 只在**唯一命中**一条已知会话时接受（宁可拒绝，也不猜错人）。
 */
function resolveSessionTarget(ctx, deps, raw) {
  const value = textOf(raw)
  if (!value) return { ok: false, text: 'target 为空：要么 `target=new`（新建），要么给一个会话 id。' }
  if (isFullSessionId(value)) return { ok: true, id: value.trim() }
  if (isSessionIdLike(value)) {
    const prefix = `session-${value.trim().toLowerCase().replace(/^sess-?/, '')}`
    const hits = knownSessionIds(ctx, deps).filter((id) => id.toLowerCase().startsWith(prefix))
    if (hits.length === 1) return { ok: true, id: hits[0] }
    if (hits.length === 0) return { ok: false, text: `没有已知会话匹配 \`${value}\`（在线顶层会话、注册册、在任声明三处都查过了）。`, candidates: [] }
    return { ok: false, text: `短号 \`${value}\` 命中 ${hits.length} 条会话 ⇒ 不给猜，请给完整 id。`, candidates: hits }
  }
  return {
    ok: false,
    text: `target 要么是 \`new\`，要么是会话 id（\`session-<uuid>\` 或 \`sess-xxxxxxxx\`）；收到：\`${value}\``,
  }
}

/** 某个会话属于哪个项目（注册册 → 在线 cwd；推不出就 null）。权限闸用它判"项目主能不能动这个会话"。 */
function projectOfSession(ctx, deps, sessionId) {
  // 旧账剥离：项目归属先看账本（dutiesOf），推不出再看在线 cwd。
  try {
    const role = (dutiesOf(deps && deps.config).get(String(sessionId)) || []).find((row) => row.project)
    if (role) return String(role.project).toLowerCase()
  } catch {
    /* fall through to cwd */
  }
  try {
    const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : ctx && ctx.agents
    const agent = agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
    if (agent) {
      const project = projectNameOf(callerCwd(ctx, agent))
      if (project) return project
    }
  } catch {
    /* treat as unknown */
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
 * `/handoff target=<会话id>`：把**在任身份**交给一个已经存在的会话。
 * 只写注册册（体系/项目两层）；岗位层归 owners，注册册不碰（不造第二本台账）。
 * 刻意**不唤醒**目标会话：唤醒语义属于 send(wake=…)，交接不该顺手叫醒别人。
 */
async function handoffToExisting({ ctx, deps, agent, sessionId, identity, role, layer, key, target, retireNow, title }) {
  const resolved = resolveSessionTarget(ctx, deps, target)
  if (!resolved.ok) {
    const lines = [resolved.text]
    if (resolved.candidates && resolved.candidates.length) {
      lines.push(`· 候选：${resolved.candidates.slice(0, 8).map((id) => `\`${id}\``).join('、')}`)
    }
    lines.push('· 也可以 `target=new` 新建一条接班会话。')
    return reply(false, lines)
  }
  const targetId = resolved.id
  if (targetId === sessionId) {
    return reply(false, ['target 就是你自己 ⇒ 不用交接。要刷新在岗时间请裸跑 `/register`。'])
  }
  if (layer === 'domain') {
    return reply(false, [
      `岗位层（\`${key}\`）的负责人写在**在任声明**（owners）里，注册册只管体系/项目两层 ⇒ 这里不能直接转给别的会话。`,
      `· 岗位层的换人请用 \`handoff\` 工具（账本原语），不要再用 \`/register domain\`。`,
      '· 体系主 / 项目主的交接用 `target=<会话id>` 可以。',
    ])
  }
  if (targetId === sessionId) {
    return reply(false, ['target 就是你自己 ⇒ 不用交接。要刷新在岗时间请裸跑 `/register`。'])
  }

  // ── 1.0（T16a-1）：**这条路径也是假绿**（体系主 2026-11-02 第三轮）。
  // 旧实现 upsertRegistration(..., {force:true}) 只写 domains.json，不碰 posts.json，
  // 却打印「交接完成：在任身份已转给 X」。账本一个字没变 ⇒ 拒绝。
  // 正式接法：走 handoffPost（账本原语）；在那之前**不许**假装交接成功。
  return reply(false, [
    `❌ 1.0 交接接线未完成：\`/handoff target=${targetId}\` 现在**不会改身份**，所以本命令拒绝执行。`,
    `· 请用 \`handoff\` 工具（账本原语，会真的换人）；主会话层暂无替代入口。`,
    '· 本命令**没有**写任何账本、没有改任何身份、没有执行退役。',
  ])
  // 1.0：旧路径已整段删除（见上面的 return 拒绝）。不再保留不可达代码。
}

function handoffCommand(ctx, deps) {
  return {
    name: 'handoff',
    description: '开一个接班会话并转移职责（默认按参数表：体系 cordis / 项目 standard / 岗位 standard）',
    input: { hint: '[wizard] | [key=<你持有的身份键>] [model=provider/id] [preset=<id>] [perm=<档>] [target=new|<会话id>] [title=文字] [task=文字] [retire=now]' },
    async handler(invocation) {
      const agent = invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法交接。'])
      const cwd = callerCwd(ctx, agent)
      const parsed = parseFlags(words(invocation && invocation.rawInput))
      // v0.8.7：分步表单（`/handoff wizard` 打开的本地页面）把结构化参数直接交进来，
      // 与命令行**共用这一份实现**——不写第二套建会话逻辑。
      const given = (invocation && invocation.params) || {}
      const param = (name) =>
        given[name] !== undefined && given[name] !== null ? given[name] : parsed.values.get(name)
      /* G-07：危险档的"人已确认"必须一路传到 create_domain_session。
       * 两个字段名都认（向导页送 permConfirm、应用内面板送 permissionPresetConfirm），
       * 只有真收到 true 才往下传；缺省一律不带，绝不替人预填。 */
      const permConfirmed = given.permConfirm === true || given.permissionPresetConfirm === true

      // 分步表单入口：只回一个本地页面地址，不建任何东西（宿主弹窗壳不支持链式多级，所以"多级"落在这里）。
      if (parsed.rest[0] === 'wizard' || parsed.flags.has('wizard')) {
        const origin = webOrigin(ctx)
        if (!origin) {
          return reply(false, [
            '拿不到宿主 Web 端口 ⇒ 打不开分步表单。',
            '可以直接用命令行参数：`/handoff model=provider/id preset=<id> perm=<档>`。',
          ])
        }
        const url = `${origin}/api/dsh-domain-bridge/handoff-wizard?sessionId=${encodeURIComponent(sessionId)}`
        return reply(true, [
          '**分步设置交接参数**（一步步选，最后确认才建）：',
          '',
          url,
          '',
          '· 页面上能改：层级（只能在你**真持有**的身份里选）、模式、模型、权限档、标题、开工任务、建完是否顺手退役你。',
          '· 表单只在 127.0.0.1 上可访问；它调的还是同一条交接实现，不是第二套。',
        ])
      }

      // 旧账剥离：可选身份一律来自账本（dutiesOf）。
      const identity = { roles: dutiesOf(deps.config).get(String(sessionId)) || [] }
      // 层与键：默认按当前身份的第一条；`key=` 只允许在**你真持有**的身份里选（不许替别人的键做主）。
      // 优先取**非岗位层**（体系/项目）——一个会话可能同时持有在任声明，而岗位交接不走注册册（见下方拒绝分支）。
      const mainRoles = identity.roles.filter((row) => row.layer !== 'domain')
      const wantedKey = textOf(param('key'))
      let role = mainRoles.length ? mainRoles[0] : identity.roles.length ? identity.roles[0] : null
      if (wantedKey) {
        role = identity.roles.find((row) => String(row.key).toLowerCase() === wantedKey.toLowerCase()) || null
        if (!role) {
          return reply(false, [
            `你并不持有 \`${wantedKey}\` 这个身份 ⇒ 不能拿它去交接。`,
            `· 你现在持有：${identity.roles.map((row) => row.key).join('、') || '（没有任何注册身份）'}`,
          ])
        }
      }
      const layer = role ? role.layer : 'project'
      const key = role ? role.key : `${projectNameOf(cwd) || 'unknown'}:main`

      const modelValue = textOf(param('model')) || null
      let model = null
      if (modelValue) {
        const slash = modelValue.indexOf('/')
        if (slash <= 0) return reply(false, [`model 要写成 provider/model，例如 \`wb/cn:deepseek-v4.1-flash\`；收到：${modelValue}`])
        model = { provider: modelValue.slice(0, slash), model: modelValue.slice(slash + 1) }
      }
      const preset = textOf(param('preset')) || HANDOFF_DEFAULTS.presets[layer] || 'standard'
      // v0.8.5：权限档**默认跟随部署配置**（config.domainSessionPreset），不再在这里硬编码
      // danger-full-access —— 硬编码会悄悄盖掉 v0.6.4 把默认收窄到 workspace-write 的安全意图。
      const perm = textOf(param('perm')) || null
      const target = textOf(param('target')) || 'new'
      const retireNow = String(param('retire') ?? '') === 'now' || parsed.flags.has('retire-now')
      const title = textOf(param('title')) || defaultHandoffTitle(layer, key)

      // v0.8.7：**交给一个已经开着的会话**。v1 以前这里直接拒绝（"只能新建"），
      // 于是"换届给已存在的窗口"这条最自然的路被堵死——只能先 retire 再让对方自己 /register。
      if (!/^new$/i.test(target)) {
        return handoffToExisting({ ctx, deps, agent, sessionId, identity, role, layer, key, target, retireNow, title })
      }
      // ── 1.0（T16a-1 ②）：**判据是"账本里有没有这个岗位"，不是层**（体系主 2026-11-02 纠正）。
      // 我原先写 `layer === 'domain'` 切错了维度：`posts.json` 里 system / project 层的岗位同样存在
      // （`tixiwei:p1` 就是 layer=system），`runDomainPostHandoff` 本身也从来不限层（它按 key 查账本、按 post.layer 取层）。
      // 结果最常用的"主会话换届"原样留着假绿。现在：查到岗位 ⇒ 一律走编排；查不到 ⇒ 下面明确拒绝（绝不落回会打印"已转给"的旧路）。
      if (deps.config) {
        const outcome = await runDomainPostHandoff({
          ctx,
          config: deps.config,
          defs: deps.defs,
          actorAgent: agent,
          key,
          actorSessionId: sessionId,
          cwd,
          // 调用方要求的真实语义必须透传（少一个就是静默丢一条配置）。
          createExtras: {
            agentPreset: preset,
            ...(perm ? { permissionPreset: perm } : {}),
            ...(permConfirmed ? { permissionPresetConfirm: true } : {}),
            ...(model ? { model } : {}),
            title,
          },
        })
        if (outcome.handled) {
          const stepsLine = (outcome.steps || []).map((step) => `${step.step}=${step.ok === true ? 'ok' : 'FAIL'}`).join(' → ')
          if (outcome.ok) {
            return reply(true, [
              `✅ 交接完成：\`${key}\` 已转给新会话。`,
              `· 步骤：${stepsLine}`,
              `· 新负责人：${outcome.toSessionId || '（见回执）'}`,
              '· 卡已投给新会话；它会被唤醒读卡并回报三行（确认之前它仍不是负责人）。',
            ])
          }
          return reply(false, [
            `❌ 交接没有完成（${outcome.code || 'unknown'}${outcome.message ? `：${outcome.message}` : ''}）`,
            `· 步骤：${stepsLine || '（没有走到任何一步）'}`,
            '· 岗位**没有换人**；按失败步骤排查后重试。',
          ])
        }
        // handled=false（账本里没有这个岗位 / 账本读不懂）⇒ 落到下面这段"拒绝"，不再走内联建会话。
      }

      // ── 1.0（T16a-1）：**宁可拒绝，不可假绿**（体系主 2026-11-02 阻断）。
      // 走到这里 = `target=new` 且没被岗位层编排接住（主会话层，或账本里没有这个岗位）。
      // 断账之后 `booking.written` 恒为 `false`（建会话不记账），旧判据「没冲突就算换人成功」**恒真**，
      // 于是回执会打印「在任身份已转给新会话」——而 `posts.json` 的 ownerSessionId 一个字节都没变。
      // 假绿比报错危险得多：报错会有人去查，假绿不会。所以正式接线完成前**直接拒绝**。
      // `retire=now` 尤其要拦：旧路径会在"没换人"的情况下执行 retireSelf，把岗位变成空岗。
      return reply(false, [
        '❌ 1.0 换届接线未完成：`/handoff target=new` 现在**不会改身份**，所以本命令拒绝执行（不是失败，是不做）。',
        '· 岗位层请改用 `handoff` 工具：它已接六步编排（prepare → card → swap），真的会换人。',
        '· 主会话层（system / project）暂无替代入口——等接线完成，**别用旧路径绕过**。',
        retireNow ? '· ⚠️ 你传的 `retire=now` 也被拦下：它会在没换人的情况下把岗位变空（最坏的一种）。' : '',
        '· 本命令**没有**建会话、没有改身份、没有执行退役。',
      ].filter(Boolean))
      /* eslint-disable no-unreachable */
      if (!deps.defs || !deps.defs.create) return reply(false, ['create 工具不可用（插件未完整加载），无法新建接班会话。'])

      // ── v0.9.x「换届交接瘦身」：先把**一张 ≤2KB 的交接卡**生成好，再把它的路径填进固定短模板。
      // 只写 `<stateDir>/handoff/`（不碰 `_registry`、不碰在任声明册、不碰 projectlog）；生成失败不抛错——
      // 退回老文案，并在文案开头与回执里如实写"卡为什么没生成"。
      const previousSessionId = sessionId
      let handoffCard
      try {
        // A+C（2026-11-12）：卡按**骨架位置**读 PROJECT.md（它可能被锁在子目录里，例如
        // `model-manager-package/`）；骨架没找到才退回 `<cwd>/PROJECT.md`（旧行为）。
        const cardFacts = resolveProjectFacts({ cwd, stateDir: deps.config ? deps.config.stateDir : undefined })
        handoffCard = buildHandoffCard({
          stateDir: deps.config ? deps.config.stateDir : undefined,
          cwd,
          projectFile: cardFacts.skeleton && cardFacts.skeleton.paths.projectFile ? cardFacts.skeleton.paths.projectFile : undefined,
          skeleton: cardFacts.skeleton || null,
          key,
          layer,
          previousSessionId,
        })
      } catch (error) {
        handoffCard = { ok: false, reason: messageOf(error), path: null, bytes: 0 }
      }
      const cardPath = handoffCard && handoffCard.ok === true ? handoffCard.path : null
      // 显式传 `task=` 时**以用户给的为准**（绝不覆盖）；没给才用短模板。
      const task =
        textOf(param('task')) ||
        defaultHandoffTask({
          layer,
          key,
          cwd,
          previousSessionId,
          cardPath,
          cardError: handoffCard ? handoffCard.reason : null,
        })
      const created = await deps.defs.create.execute(
        {
          // v0.8.5：**按层建会话**。以前这里把体系/项目键当岗位塞进 domain 参数、又不传 claim，
          // 于是新会话收到的身份摘要是「你被指派到 X，要接任就 /register domain X」——
          // 主会话换届被当成了负责人换届。layer 让工厂按层选账本、按层出文案。
          layer,
          domain: key,
          task,
          agentPreset: preset,
          ...(perm ? { permissionPreset: perm } : {}),
        /* 与上面 permConfirmed 配套：没有这一行，宿主侧 G-07 门会用"没确认"再拒一次。 */
        ...(permConfirmed ? { permissionPresetConfirm: true } : {}),
          ...(model ? { model } : {}),
          title,
          // 1.0（T16a-1 断账）：只传"怎么建这条会话"的参数。建会话**不记账**，
          // 所以 `claim` / `allowExistingOwner` 这类"顺便把身份写过去"的键一个都不传——
          // 它们在工具 schema 里已经不存在，传了只会是一段没人读的死参数。
        },
        { agent },
      )
      const lines = ['**交接回执**（来自 create_domain_session）', '```json', JSON.stringify(created, null, 2), '```']
      // v0.9.x：回执里点名这张卡（字节数也报），并把"接任者第一轮只读它"讲清楚——
      // 否则人以为跟自己有关，其实它只读+回报，不会自己开工。
      // 交接没建成时卡确实已经写出来了，但**没人读**——照实说，不让一句漂亮话盖住失败。
      const cardBuilt = handoffCard && handoffCard.ok === true
      const sessionBuilt = created && created.created === true
      lines.push(
        '',
        cardBuilt
          ? `· 交接卡：${handoffCard.path}（${handoffCard.bytes} B）——点开后它只读+回报，不会自己开工。` +
            (sessionBuilt ? '' : '（⚠️ 本次交接没建成会话，这张卡暂时没人读。）')
          : `· ⚠️ 交接卡没生成（${(handoffCard && handoffCard.reason) || 'unknown'}）⇒ 接任者退回读 PROJECT.md §当前状态/§下一步 各前 3 条。`,
      )
      // ── 1.0（T16a-1）：`ownerChanged` 判据**已删除**（体系主 2026-11-02 第 2 条要求）。
      // 任何"已转给"话术都不许再由 claim 段推断——"现在归谁"只能来自**账本重读**，
      // 而且这条路径已经不可达（上面无条件拒绝）。要恢复这条路径，必须让"归谁"从 posts.json 读。
      lines.push(
        '',
        '· 新窗口要你自己在左侧栏点开：宿主没有 Host→前台 的导航通道。',
      )
      // ── 1.0（T16a-1）：**这里以下的代码已经不可达**（上面已经无条件 return 拒绝）。
      // 保留它们只是为了让 T16b 的删除 diff 可读；**t16b 必须整段删掉**（含下面的退役块）。
      // 特别注意：`retireNow` 的退役块已随拒绝一起**移除**——它原本会在"没换人"的情况下
      // 执行 `deps.retireSelf`，把岗位变成空岗（体系主 2026-11-02 点名的最坏一档）。
      let handoffNotice = null
      if (created && created.created === true) {
        {
          /* 2026-11-11（用户）：release 与 retire 收敛之后，**交接成功即自动退役前任**。
             「交接成功后就退役」那个附加选项已删——不用在"选谁接任"之前先答一次"要不要退役"。
             自动退役在本块末尾执行（见下面 retireSelf 那段），失败只报警、不回滚接任者。 */
          lines.push('', '· 交接成功 ⇒ **前任自动退役**（不用再手动 `/retire`）。')
        }
        // v0.8.13（用户第 61 条）：交接前后流程固化成清单。回执是**旧 lead 当场看的那一屏**，
        // 所以把最容易漏的一步放在这里点名——实测漏了它就是"负责人回报投给旧 lead、悬空"。
        lines.push(
          '',
          '· **交接清单**（交接前 4 步 / 接班第一轮 3 步）：见交接卡底部，以及体系根 `templates\\dispatch-template.md` 的「交接前后流程」节。',
          '· 交接后插件会**自动**给同项目在跑负责人广播「lead 换成谁了」（落盘+followup，不用再手发 inject），它们会把回报投给新 lead。',
        )
        // ── 69「交接后通知在跑的人」：交接（建新会话）成功后向同项目在跑负责人广播。
        //    挂在这里＝「create 返回成功」这一刻；对 /handoff target=new 而言就是 create/claim 收尾。
        //    永不抛、零收件人零写盘、拒绝分支绝不会走到这里。口径＝A：岗位层也广播。
        try {
          handoffNotice = broadcastLeadChange({
            ctx,
            config: deps.config,
            key,
            newOwnerSessionId: (created.session && created.session.id) || created.sessionId || null,
            predecessorSessionId: sessionId,
            duties: dutiesOf(deps.config),
            layer,
          })
        } catch (error) {
          handoffNotice = { error: messageOf(error) }
        }
        const noticeLine = summarizeBroadcast(handoffNotice)
        if (noticeLine) lines.push('', noticeLine)

        /* ── 2026-11-11（用户拍板）：交接建成功后**自动退役前任**，不再问、不再留选项。
           口径与收敛后一致：交出它那个岗位 + 写 retiredAt，**不降沙箱**（沙箱是另一个域）。
           建会话失败走不到这里 ⇒ 失败什么都不做，前任仍在任（那是正确的兜底）。 */
        let autoRetired = null
        try {
          autoRetired = await deps.retireSelf({ agent, rawInput: '交接成功，前任自动退役' })
        } catch (error) {
          autoRetired = { ok: false, error: messageOf(error) }
        }
        if (autoRetired && autoRetired.ok === true) {
          lines.push('', '· **前任已退役**：岗位已交出、退役记录已写。要回来再认领一个空岗就行。')
        } else {
          const why = (autoRetired && (autoRetired.error || autoRetired.code || autoRetired.message)) || '未知原因'
          lines.push(
            '',
            `· ⚠️ 自动退役**没成功**（${why}）——接任者已经建好，但你仍在任。请手动跑一次 \`/retire\`，别让它悬着。`,
          )
        }
      }
      const receipt = reply(true, lines)
      if (handoffNotice && handoffNotice.counts && handoffNotice.counts.total > 0) receipt.handoffNotice = handoffNotice
      return receipt
    },
  }
}

/* ------------------------------------------------------------------ /retire */

function retireCommand(ctx, deps) {
  return {
    name: 'retire',
    description: '结束当前会话的任职：交出它那个岗位 + 写退役判据 + 标题加「（已退役）」（不降沙箱、不删任何历史；再认领一个空岗就自动回来）',
    input: { hint: '[原因]' },
    async handler(invocation) {
      const agent = invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法退役。'])
      const reason = textOf(invocation.rawInput) || '人工退役（/retire）'
      // ── 1.0（2026-11-02 旧账剥离）：**不再撤旧账注册**。
      // 以前这里读 `domains.json` 的 registrations 并逐条 `removeRegistration()`——
      // 那是第三本账的写点：真值已经是 `posts.json`，再改旧账只会让两本书继续各说各话。
      // 旧册里那条记录留着也没关系：身份判定（`dutiesOf`）早已改读账本，不看它。
      const lines = []

      // 1.0（体系主 2026-11-02）：**别再问旧账** ownedDomains(domains.json)——1.0 的岗在 posts.json 里，
      // 旧账看不见 ⇒ 恒回"你没有持有任何岗位"，于是 /retire 从不释放任何东西。
      const domains = ownedPostsInBook(deps, sessionId)
      // 1.0（体系主 2026-11-02）：**「退役完成」这五个字只能由账本变化的布尔量把关。**
      // 之前这段的 `released` 只被 push 进 lines，从没影响后续分支 ⇒ 岗没交出去也照打"退役完成"。
      // 更早还因为 `prims is not defined` 被 try/catch 吞掉 ⇒ **这段代码从未真正执行过**，而所有测试全绿。
      let releasedOk = domains.length === 0 // 本来就没岗，也算正常结束
      let releasedErr = null
      if (domains.length && deps.prims && deps.prims.release) {
        for (const row of domains) {
          // /retire 是"交出自己名下的岗" ⇒ v2 release 一个业务参数都不传。
          const released = await deps.prims.release.execute({}, { agent })
          if (released && released.ok === true) releasedOk = true
          else releasedErr = released
          lines.push(
            `· 岗位 ${row.key}：${released && released.ok === true ? '已交出' : (released && (released.code || released.message)) || '未知'}`,
          )
        }
      } else if (!domains.length) {
        lines.push('· 你没有持有任何岗位（不需要释放）')
      }
      if (!releasedOk) {
        return reply(false, [
          `❌ 退役**没完成**：岗位没交出去（${(releasedErr && (releasedErr.code || releasedErr.message)) || '?'}）。`,
          '· 账本没有变化，会话仍在岗。',
        ])
      }

      let st = null
      try {
        // v0.8.19（V04=B / 任务 4）：退役写盘统一走 retireSessionAtomic()——与
        // set_domain_state(scope='session') 同一份实现/同一份状态文件，另外补 terminatedAt/terminatedBy
        // 两个**审计字段**（只当证据，判据仍看「在不在册」）。
        // v0.9.0（D3）：同一条记录里再写 retiredAt/retiredBy/retireNote —— 退役自此**有自己的判据**；
        // 已经退役（且未解除）时它是幂等的，**一个字节都不写**（不刷新时间戳）。
        const at = new Date().toISOString()
        st = retireSessionAtomic(deps.config.stateDir, sessionId, {
          by: sessionId,
          // 落盘字段名是 `note`（normalizeDomainState 只认它）；写成 pauseNote 会**读不回来**——
          // 那是输出名。v0.8.5 修：以前 /retire 写的退役原因在 list_* 里一直是空的。
          note: `退役：${reason}`,
        })
        lines.push(
          st && st.ok
            ? st.alreadyRetired
              ? `· 它本来就已退役（retiredAt=${st.retiredAt}，by ${st.retiredBy || '?'}）⇒ 本次没有改写退役记录`
              : `· 已退役：retiredAt=${st.retiredAt || at}、pausedAt=${st.pausedAt || at}、` +
                `审计字段 terminatedAt=${st.terminatedAt || at}、terminatedBy=${st.terminatedBy || sessionId}`
            : `· 退役判据写入失败：${(st && st.error) || '?'}`,
        )
      } catch (error) {
        lines.push(`· 退役判据写入失败：${error?.message || String(error)}`)
      }

      /* 2026-11-11（用户拍板「退役不降沙箱」）：这里原来会把会话降到 `read-only` +
         `approval:never`。**去掉了** —— 体系权限（岗位带来的治理权）和沙箱权限是两个域，
         退役只该收回前者；替人关掉写盘能力属于越域。
         退役判据 `retiredAt` 仍然写（上面那段是闸的依据），治理命令仍然被拦，
         但退役者的文件读写能力由它自己的沙箱档决定，不由体系代关。
         配套口径：再认领一个空岗就自动回来（不需要谁批准）。 */

      // 宿主现已支持会话自己改标题：退役时把自己标成（已退役），下一个窗口一眼能认出来。
      try {
        const retired = markRetired(ctx, agent, 'retire-command')
        lines.push(retired && retired.ok ? '· 标题已加「（已退役）」' : `· 标题未改：${(retired && (retired.reason || retired.hint)) || '未知原因'}`)
      } catch (error) {
        lines.push(`· 标题未改：${error?.message || String(error)}`)
      }

      lines.unshift(
        st && st.alreadyRetired
          ? `**你已经退役**（幂等：本次没有改动任何账）：${sessionId}`
          : `**退役完成**：${sessionId}`,
      )
      lines.push('', '⚠️ 退役≠删除：岗位墓碑、注册历史、会话存档都还在；要找回这个窗口需要人工点开。')
      return reply(true, lines)
    },
  }
}

/* ----------------------------------------------------------------- /release */

/**
 * `/release <项目:岗位>` —— **只交出自己持有的那一个岗位**（会话继续在岗）。
 *
 * 为什么需要它（线上事故的根因）：`release_domain` 一直只有工具入口，面板上"只交出一个岗位"无路可走，
 * 只能用 `/retire`——而 `/retire` 是**会话级**的（交出它那个岗位 + 撤注册 + session 级暂停 + 标题加
 * 「（已退役）」）。只想让出一个岗位的人，被它顺手把整个窗口也退了。
 *
 * 契约（与其余命令一致）：解析一行、挡住明显错误、调**一个**已有工具定义（release_domain）、
 * 把结果翻成中文回执；不重写治理逻辑、不 force、不猜人。
 * 与 `/retire` 的边界：本命令**不撤注册、不按 session 暂停、不改标题**。
 */
function releaseCommand(ctx, deps) {
  return {
    name: 'release',
    description: '只交出自己持有的一个岗位（写墓碑；不撤注册、不按会话暂停、不改标题——会话继续在岗）',
    input: { hint: '<项目:岗位> | <岗位>' },
    async handler(invocation) {
      const agent = invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法交出岗位。请在会话窗口里直接执行这条命令。'])

      const tokens = words(invocation.rawInput)
      const cwd = callerCwd(ctx, agent)
      const project = projectNameOf(cwd)
      const mine = ownedPostsInBook(deps, sessionId)

      // 裸跑 `/release` ＝ 只读一屏（菜单里"没有可交出的岗位"那一行也走这里）。
      if (tokens.length === 0) {
        return reply(true, [
          `**你持有的岗位**：${mine.length ? mine.map((row) => `\`${row.key}\``).join('、') : '无'}`,
          `**用法**：\`/release <项目:岗位>\`（也接受纯岗位名，项目取 cwd 目录名小写：${project || '(推不出)'}）`,
          '· 只交出**这一个**岗位：写墓碑（terminatedAt / terminatedBy），**不撤注册、不按会话暂停、不改标题**——会话继续在岗。',
          '· 要结束整个会话（交出它那个岗位 + 撤注册 + session 级暂停 + 标题加「（已退役）」）用 `/retire`。',
        ])
      }
      // 一次只处理一个键：多余参数**不忽略**（这是删在任声明的动作，宁可拒绝也不猜）。
      if (tokens.length > 1) {
        return reply(false, [
          '用法：`/release <项目:岗位>`　一次只交出一个岗位。',
          `收到的：\`${tokens.join(' ')}\``,
          '· 要连任职一起结束（撤注册 + 暂停 + 降权限档）用 `/retire`。',
        ])
      }
      // 纯岗位名：按调用者 cwd 推项目（与 `/register domain` / claim 同一口径）。
      const raw = tokens[0]
      const derivedKey = !raw.includes(':') && project ? `${project}:${raw}` : null
      const key = derivedKey || raw
      // 短名可能还落在**别的项目**的同名岗位上（"我明明有 asr" 的错觉多半来自这里）：
      // 只读出来给人看，**一个都不碰**——别人的声明不归本命令管。
      const sameShort = derivedKey
        ? postsByShortName(deps, raw).filter((row) => String(row.key).toLowerCase() !== derivedKey.toLowerCase())
        : []
      if (!deps.defs || !deps.prims.release) {
        return reply(false, ['release_domain 不可用（插件未完整加载），岗位交不出去。'])
      }
      warn(
        `[${TRACE_ID_RELEASE}] 入口：/release 交出岗位 key=${key}（原始输入 ${raw}${derivedKey ? '，纯岗位名按 cwd 推项目' : ''}）` +
          `操作人=${sessionId}；只允许释放自己持有的岗位，不 force。`,
      )
      let result
      try {
        // 1.0（体系主 2026-11-02）：v2 release 只认 **postId**（不认 name/project/domain）。
        // 传 undefined ⇒ releasePost 走"交出自己当前持有的岗"分支，
        // 于是 /release <别人的岗> 会把**自己的岗**退掉、别人的纹丝不动，回执还报成功。
        // 所以必须先把 key 解析成 postId。
        const targetPostId = resolvePostIdByKey(deps, key)
        if (!targetPostId) {
          return reply(false, [`❌ 账本里找不到岗位 ${key}，无法释放（不会动你自己的岗）。`])
        }
        result = await deps.prims.release.execute({ postId: targetPostId }, { agent })
      } catch (error) {
        warn(`[${TRACE_ID_RELEASE}] 异常：release_domain 执行失败 key=${key} 操作人=${sessionId} ⇒ ${messageOf(error)}；按失败回报。`)
        return reply(false, [
          `❌ 交不出去：release_domain 执行失败（${messageOf(error)}）。`,
          '· 无法确认在任声明册有没有被改动 ⇒ 用 `/register` 核对一次当前身份，再决定要不要重跑。',
        ])
      }
      return releaseReceipt({ result, key, raw, derivedKey, sessionId, mine, sameShort })
    },
  }
}

/**
 * 把 `release_domain` 的回执翻成中文一屏：**只报事实**，失败一律说清是哪一种失败。
 * 三条硬规矩：① 别人的岗位只报"谁持有 + 本命令不 force"；② 一句话都不许把失败说成成功；
 * ③ 成功时明确列出"没做"的三件事（撤注册 / session 暂停 / 改标题）。
 */
function releaseReceipt({ result, key, raw, derivedKey, sessionId, mine, sameShort }) {
  // ── 1.0（体系主 2026-11-02）：v2 `release` 的回执契约是
  //    `{ok, code, message, postId, revision, detail:{name,project,layer,state,previousOwner,newOwner}}`。
  //    旧实现读 outcome / lifecycle / postStillExists / queue / holders / keys —— v2 **一个都没有**，
  //    于是 5 个分支全不命中、只剩 unknown ⇒ **真退成功了也报"未交出"**（假红，会让人重跑）。
  //    这里按 v2 契约整段重写，旧字段一个不引用。
  const detail = (result && result.detail) || {}
  if (result && result.ok === true) {
    const releasedKey =
      detail.name && detail.project ? `${detail.project}:${detail.name}` : detail.name || key
    const lines = [
      `✅ 已交出岗位：**${releasedKey}**`,
      `· 会话：${sessionId}——**会话继续在岗**：没有按 session 级暂停、注册没有撤、标题没有改。`,
      '· 岗位**仍在**：已留成「空岗」（无人负责），开岗记录保留——下一个负责人 `claim` 就是「填入」，不用重新开岗。',
      '',
      '· 这个岗位现在无主：换人可让新负责人 `claim` 认领。',
      '· 要连会话一起收掉用 `/retire`。',
    ]
    warn(`[${TRACE_ID_RELEASE}] 结果：已交出 ${releasedKey}（操作人=${sessionId}）。`)
    return reply(true, lines)
  }

  const code = (result && result.code) || 'unknown'
  const reason = detail.reason || ''
  const why =
    {
      'no-actor': '拿不到调用者身份（宿主没注入会话 id）。',
      'no-post-held': '你当前没有持有任何岗位。',
      authority: `你没有权限交出 ${key}（既不是负责人，也没有覆盖该岗位的权限）。`,
      'post-vacant': `${key} 现在是空岗，没有可交出的负责人。`,
      'not-found': `账本里没有 ${key} 这个岗位。`,
      terminated: `${key} 已经终结了。`,
    }[reason] ||
    (result && result.message) ||
    `未知失败（code=${code}）`
  warn(
    `[${TRACE_ID_RELEASE}] 分支：未交出 ${key}（code=${code}${reason ? '/' + reason : ''}，操作人=${sessionId}）；本命令不 force、不猜人。`,
  )
  return reply(false, [`❌ 交不出去：${why}`, `· code=${code}${reason ? ` / reason=${reason}` : ''}`])
}

/* ------------------------------------------------- /claim 与 /transfer（2026-11-11） */

/**
 * 2026-11-11（用户九条清单）：菜单一级目录里早就有「认领岗位」和「让岗位换人」两个入口，
 * 但命令层一直没有对应的 `/claim` / `/transfer` ⇒ 从菜单点进去**执行失败**（死入口）。
 * 这两条命令补的就是那个缺口。两者都只做编排：业务判定一律落在 `primitives.js`
 * （`claimPost` / `handoffPost`），命令层不重写治理逻辑、不 force、不猜人。
 *
 * 退役者可执行 `/claim`（`retire.js` 的 `REENTRY_COMMAND_NAMES`）——认领成功后
 * 由 `tools-v2.js` 的 claim handler 自动写 `retiredClearedAt`，不需要第二个人批准。
 */
const TRACE_ID_CLAIM = 'bridge-claim-1111'
const TRACE_ID_TRANSFER = 'bridge-transfer-1111'

/**
 * 读账本里的**未终结**岗位行（可带过滤）。读不到一律回 `[]`：命令层据此如实回绝，绝不猜。
 *
 * ⚠️ 必须过 `stateRoot()`：部署配置里 `stateDir` 通常是空串（默认值由 `stateRoot` 补成
 * `<home>/state`）。拿裸 `config.stateDir` 会让本函数恒回 `[]` —— 账本明明有行、命令却说"没有"。
 * 这是本文件 `ownedPostsInBook` / `findActivePostByKey` 都已经踩过的同一个坑，别再踩第三次。
 */
function ledgerPosts(deps, predicate) {
  try {
    const stateDir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
    if (!stateDir) return []
    const file = path.join(stateDir, 'posts.json')
    if (!fs.existsSync(file)) return []
    const book = JSON.parse(fs.readFileSync(file, 'utf8'))
    const keyed = Object.values((book && book.posts) || {})
      .filter((row) => row && !row.terminatedAt)
      .map((row) => ({
        key: `${row.project}:${row.name}`,
        name: row.name,
        project: row.project,
        layer: row.layer,
        postId: row.postId,
        owner: row.ownerSessionId || null,
      }))
    return typeof predicate === 'function' ? keyed.filter(predicate) : keyed
  } catch {
    return []
  }
}

/** 会话 id 的显示短号：直接用 `shared.js` 的 `shortId`（`session-<uuid>` → `sess-<前 8 位>`）。
 *  不要自己 `slice(0,13)` —— 那会把手写的 id 截成 `session-sim-c` 这种不可辨的碎片。 */
function shortSid(id) {
  return shortId(id) || String(id || '')
}

/**
 * `/claim [<项目:岗位> | <岗位>]` —— 把一个**空岗**认领到自己名下。
 *
 * 与 `/register` 的分工：`/register` 是"在 cwd 对应的项目里认领/登记身份"（参数是 `domain <名>`），
 * `/claim` 是**按岗位键精确认领账本里已有的空岗**（不推 cwd、不猜项目）。两者最终都落到
 * 同一个 `claimPost`，没有第二套判定。
 */
function claimCommand(ctx, deps) {
  return {
    name: 'claim',
    description: '把一个**空岗**认领到自己名下（裸跑＝列出所有空岗；退役者认领成功后自动回到体系）',
    input: { hint: '<项目:岗位> | <岗位>　（留空 ＝ 列出所有空岗）' },
    async handler(invocation) {
      const agent = invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法认领。请在会话窗口里直接执行这条命令。'])

      const tokens = words(invocation.rawInput)
      const cwd = callerCwd(ctx, agent)
      const project = projectNameOf(cwd)

      if (tokens.length === 0) {
        const vacant = ledgerPosts(deps, (row) => !row.owner)
        return reply(true, [
          `**可认领的空岗**：${vacant.length ? vacant.map((row) => `\`${row.key}\``).join('、') : '无'}`,
          `**用法**：\`/claim <项目:岗位>\`（也接受纯岗位名，项目取 cwd 目录名小写：${project || '(推不出)'}）`,
          '· 只能认领**空岗**；有人担任的岗位要换人请走 `/transfer`。',
          '· 一个会话最多占一个岗位：你还占着别的岗位时会被拒，先 `/release` 再认领。',
        ])
      }
      if (tokens.length > 1) {
        return reply(false, [
          '用法：`/claim <项目:岗位>`　一次只认领一个岗位。',
          `收到的：\`${tokens.join(' ')}\``,
        ])
      }

      const raw = tokens[0]
      // 纯岗位名：按调用者 cwd 推项目（与 `/release` / claim 同一口径）。
      const derivedKey = !raw.includes(':') && project ? `${project}:${raw}` : null
      const key = derivedKey || raw
      // 只依赖**真正要用的那个原语**：`deps.defs` 是旧工具面，这两条新命令一次都不碰它。
      // （照抄 `/release` 的 `!deps.defs` 会多一条与实现无关的前置，把"原语其实在"报成
      //  "工具不可用"——真机验证时就这么误报过一次。）
      if (!deps.prims || !deps.prims.claim) {
        return reply(false, ['claim 原语不可用（插件未完整加载），认领不了。'])
      }
      const targetPostId = resolvePostIdByKey(deps, key)
      if (!targetPostId) {
        return reply(false, [`❌ 账本里找不到岗位 ${key}，无法认领（不会动你自己的岗）。`])
      }
      warn(`[${TRACE_ID_CLAIM}] 入口：/claim 认领 key=${key} postId=${targetPostId} 操作人=${sessionId}`)

      let result
      try {
        result = await deps.prims.claim.execute({ postId: targetPostId }, { agent })
      } catch (error) {
        warn(`[${TRACE_ID_CLAIM}] 异常：claim 执行失败 key=${key} 操作人=${sessionId} ⇒ ${messageOf(error)}；按失败回报。`)
        return reply(false, [
          `❌ 认领失败：claim 执行抛错（${messageOf(error)}）。`,
          '· 无法确认账本有没有被改动 ⇒ 用 `/register` 核对一次当前身份，再决定要不要重跑。',
        ])
      }
      return claimReceipt({ result, key, sessionId })
    },
  }
}

/** `/claim` 的回执：成功报岗位键与"回来"的事实，失败按 `code` + `detail.reason` 说清是哪一种。 */
function claimReceipt({ result, key, sessionId }) {
  const detail = (result && result.detail) || {}
  if (result && result.ok === true) {
    const claimedKey =
      detail.name && detail.project ? `${detail.project}:${detail.name}` : detail.name || key
    const lines = [
      `✅ 已认领岗位：**${claimedKey}**`,
      `· 会话：${sessionId}`,
      '· 这个岗位现在归你；想只放手岗位用 `/release`，想整个退出体系用 `/retire`。',
    ]
    // 退役者认领成功后会被工具层自动解除退役（`tools-v2.js` 的 claim handler）。
    // 这里只在**回执里真的带了 reentry 字段**时才说，不猜。
    if (result.reentry && result.reentry.retiredCleared === true) {
      lines.push('· 你的退役标记已自动清掉——你已经回到体系，不再是退役状态。')
    }
    warn(`[${TRACE_ID_CLAIM}] 结果：已认领 ${claimedKey}（操作人=${sessionId}）。`)
    return reply(true, lines)
  }

  const code = (result && result.code) || 'unknown'
  const reason = detail.reason || ''
  const why =
    {
      'no-actor': '拿不到调用者身份（宿主没注入会话 id）。',
      'not-found': `账本里没有 ${key} 这个岗位。`,
      'invalid-args': '参数不合法（岗位名 / 项目名没给对）。',
      terminated: `${key} 已经终结了（墓碑还在，postId 不复用）。`,
      occupied: `${key} 现在有负责人（${shortSid(detail.owner)}）；要换人请走 \`/transfer\`。`,
      'session-busy': `你还占着岗位 ${detail.heldPostId || '（账本里另有一个）'}；一个会话最多占一个岗位，先 \`/release\` 再认领。`,
      'handoff-pending': `这个岗有一个进行中的交接（目标 ${shortSid(detail.to)}），先撤回或等它结束。`,
      authority: '代认领需要覆盖该岗位的权限（体系主 / 同项目项目主）。',
      'system-claim-denied':
        '体系主岗不许由普通会话直接认领（它会带来全局权限）。只有开这个岗的人、或已持有体系主权限的人能认领。',
    }[reason] ||
    (result && result.message) ||
    `未知失败（code=${code}）`
  warn(`[${TRACE_ID_CLAIM}] 分支：未认领 ${key}（code=${code}${reason ? '/' + reason : ''}，操作人=${sessionId}）；不 force、不猜人。`)
  return reply(false, [`❌ 认领不了：${why}`, `· code=${code}${reason ? ` / reason=${reason}` : ''}`])
}

/**
 * `/transfer <项目:岗位> [目标会话id]` ／ `/transfer by-session <来源会话id> [目标会话id]`
 *
 * 语义＝把**某个在任岗位**直接换给指定会话：不建新会话、不开交接窗口、不改标题。
 * 底层就是 `handoffPost`（**已有的换人原语**），命令层没有第二套换人逻辑。
 *
 * 两个视角对应菜单里的两个入口（用户九条清单里它们分属两处）：
 *   · 「让岗位换人」   ＝ 先选**岗位**，再选目标会话 → `/transfer <岗位键> <目标>`
 *   · 「让某个会话交接」＝ 先选**来源会话**，再选目标会话 → `/transfer by-session <来源> <目标>`
 *     （内部把来源会话换算成它持有的岗位，再走同一条路）
 *
 * ⚠️ 菜单是两级导航，选完岗位就拿不到"再选一个会话"的机会了 —— 所以只给一个参数时，
 * 本命令**不执行**，而是回一屏"还差目标会话 id"的用法说明。这样点下去不会失败，
 * 也不会被猜成"转给某个默认会话"。
 */
function transferCommand(ctx, deps) {
  return {
    name: 'transfer',
    description: '把某个**在任岗位**直接换给指定会话（不建新会话、不开交接窗口；底层就是 handoff 原语）',
    input: { hint: '<项目:岗位> [目标会话id]　|　by-session <来源会话id> [目标会话id]　（留空 ＝ 列在任岗位）' },
    async handler(invocation) {
      const agent = invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法换人。请在会话窗口里直接执行这条命令。'])

      const tokens = words(invocation.rawInput)
      const cwd = callerCwd(ctx, agent)
      const project = projectNameOf(cwd)
      const staffed = ledgerPosts(deps, (row) => Boolean(row.owner))

      // 裸跑：列在任岗位（菜单里"没有在任岗位"那行也走这里）。
      if (tokens.length === 0) {
        return reply(true, [
          `**在任岗位**：${staffed.length ? staffed.map((row) => `\`${row.key}\`（负责人 ${shortSid(row.owner)}）`).join('、') : '无'}`,
          '**用法**：`/transfer <项目:岗位> <目标会话id>`',
          '· 也可以按**来源会话**换人：`/transfer by-session <来源会话id> <目标会话id>` —— 自动查出它持有的岗位。',
          '· 目标会话必须**没有**在任岗位（一个会话最多占一个岗位，公理二）。',
          '· 这里是"换人"：不建新会话、不开交接窗口、不改标题。要**建一条新会话**接任请用 `/handoff`。',
        ])
      }

      const bySession = String(tokens[0]).toLowerCase() === 'by-session'
      const args = bySession ? tokens.slice(1) : tokens
      if (args.length > 2) {
        return reply(false, [
          bySession
            ? '用法：`/transfer by-session <来源会话id> <目标会话id>`'
            : '用法：`/transfer <项目:岗位> <目标会话id>`',
          `收到的：\`${tokens.join(' ')}\``,
        ])
      }

      // ── 解析"要换哪个岗位"
      let key = null
      let heldBySource = null
      if (bySession) {
        const source = args[0]
        if (!source) {
          return reply(false, [
            '用法：`/transfer by-session <来源会话id> <目标会话id>`',
            `· 来源会话现在持有的岗位：${staffed.length ? staffed.map((row) => `\`${row.key}\`（${shortSid(row.owner)}）`).join('、') : '（没有任何人在任）'}`,
          ])
        }
        heldBySource = staffed.filter((row) => String(row.owner) === String(source))
        if (!heldBySource.length) {
          return reply(false, [`❌ 会话 ${shortSid(source)} 现在没有在任岗位，没有可交接的东西。`])
        }
        if (heldBySource.length > 1) {
          // 公理二下不该发生；真发生了就如实报，不替人挑一个。
          return reply(false, [
            `❌ 会话 ${shortSid(source)} 账本里挂着 ${heldBySource.length} 个岗位（违反"一个会话最多一个岗位"）⇒ 不替它挑，请逐条用 \`/transfer <岗位键> <目标>\`。`,
            `· 分别是：${heldBySource.map((row) => `\`${row.key}\``).join('、')}`,
          ])
        }
        key = heldBySource[0].key
      } else {
        const raw = args[0]
        const derivedKey = !raw.includes(':') && project ? `${project}:${raw}` : null
        key = derivedKey || raw
      }

      const targetPostId = resolvePostIdByKey(deps, key)
      if (!targetPostId) {
        return reply(false, [`❌ 账本里找不到岗位 ${key}，无法换人。`])
      }

      // ── 缺目标会话：**不执行**，回一屏可操作的用法（见函数头注释：菜单是两级导航）。
      //    但先分清"这岗位是空岗"——空岗没有可换的人，必须直接指路 `/claim`；
      //    只回一句"还差目标会话 id"会让人以为填个 id 就能转。
      if (args.length < 2) {
        const row = staffed.find((item) => item.key === key) || null
        if (!row) {
          return reply(false, [
            `❌ ${key} 现在是**空岗**，没有可换的人。`,
            `· 空岗请用 \`/claim ${key}\` 认领（认领即写账本）。`,
            '· 本次**没有改任何账**。',
          ])
        }
        return reply(true, [
          `**还差一个目标会话 id**：\`/transfer ${bySession ? `by-session ${args[0]}` : key} <目标会话id>\``,
          `· 岗位 \`${key}\` 现在的负责人：${shortSid(row.owner)}`,
          '· 目标会话 id 可以在这条会话的卡片/面板上看到（形如 `session-xxxxxxxx`）。',
          '· 本次**没有改任何账**。',
        ])
      }

      const to = String(args[1])
      if (!isFullSessionId(to)) {
        return reply(false, [
          `❌ 目标会话 id 看起来不像完整会话 id：\`${to}\``,
          '· 需要完整 id（`session-…`），不接受昵称或短号——换人写的是账本里的负责人字段，写错了就是脏数据。',
        ])
      }
      // 同 `/claim`：只判真正要用的那个原语，不看旧工具面 `deps.defs`。
      if (!deps.prims || !deps.prims.handoff) {
        return reply(false, ['handoff 原语不可用（插件未完整加载），换不了人。'])
      }

      warn(
        `[${TRACE_ID_TRANSFER}] 入口：/transfer 换人 key=${key} postId=${targetPostId} → ${to}` +
          `${bySession ? '（by-session 视角）' : ''} 操作人=${sessionId}`,
      )
      let result
      try {
        result = await deps.prims.handoff.execute(
          { postId: targetPostId, toSessionId: to, reason: 'transfer 命令（直接换人）' },
          { agent },
        )
      } catch (error) {
        warn(`[${TRACE_ID_TRANSFER}] 异常：handoff 执行失败 key=${key} → ${to} ⇒ ${messageOf(error)}；按失败回报。`)
        return reply(false, [
          `❌ 换不了人：handoff 执行抛错（${messageOf(error)}）。`,
          '· 无法确认账本有没有被改动 ⇒ 用 `/register` 或面板核对一次负责人。',
        ])
      }
      return transferReceipt({ result, key, to, sessionId })
    },
  }
}

/** `/transfer` 的回执：成功说清"换了谁、没做什么"，失败按 `code` + `detail.reason` 归类。 */
function transferReceipt({ result, key, to, sessionId }) {
  const detail = (result && result.detail) || {}
  if (result && result.ok === true) {
    const movedKey =
      detail.name && detail.project ? `${detail.project}:${detail.name}` : detail.name || key
    const previous = detail.previousOwner || null
    warn(`[${TRACE_ID_TRANSFER}] 结果：${movedKey} 已换给 ${shortSid(to)}（原负责人 ${shortSid(previous) || '无'}，操作人=${sessionId}）。`)
    return reply(true, [
      `✅ 已换人：**${movedKey}** → \`${to}\``,
      `· 原负责人：${previous ? `\`${previous}\`` : '无'}——**不会被退役**，它只是不再担任这个岗位（可能因此变成无岗）。`,
      '· 没做的事：没有建新会话、没有开交接窗口、没有改任何标题。',
      '· 岗位仍在同一层（`layer` 不变），权限跟着岗位走。',
    ])
  }

  const code = (result && result.code) || 'unknown'
  const reason = detail.reason || ''
  const why =
    {
      'no-actor': '拿不到调用者身份（宿主没注入会话 id）。',
      'not-found': `账本里没有 ${key} 这个岗位。`,
      terminated: `${key} 已经终结了。`,
      'post-vacant': `${key} 现在**是空岗**，没有可交接的人——空岗请用 \`/claim\` 认领。`,
      'same-owner': `目标会话 \`${to}\` 已经是 ${key} 的负责人，不用换。`,
      'session-busy': `目标会话 \`${to}\` 已经占着别的岗位；一个会话最多一个岗位（公理二），先让那边 \`/release\`。`,
      'handoff-pending': '这个岗有进行中的交接窗口，且目标与窗口不一致；先撤回再换。',
      'window-expired': '这个岗的交接窗口已过期，要重来请重新发起。',
      'window-target-mismatch': '这个岗有一个进行中的交接，目标是另一个人；先撤回再换目标。',
      'window-superseded': '交接窗口打开后账本又被改过 ⇒ 旧窗失效，请重新发起。',
      authority: `你没有权限给 ${key} 换人（既不是现任负责人，也没有覆盖该岗位的权限）。`,
      'invalid-args': '目标会话 id 不合法。',
    }[reason] ||
    (result && result.message) ||
    `未知失败（code=${code}）`
  warn(`[${TRACE_ID_TRANSFER}] 分支：未换人 ${key}（code=${code}${reason ? '/' + reason : ''}，操作人=${sessionId}）；不 force、不猜人。`)
  return reply(false, [`❌ 换不了人：${why}`, `· code=${code}${reason ? ` / reason=${reason}` : ''}`])
}

/**
 * 68 写入层：命令收口记账（9 条命令的唯一出口）。
 *
 * 与工具侧（tools.js 的 noteLedgerTool）同一套口径：一次调用追加一行，
 * **记账失败只 warn，绝不改命令回执**。`outcomeOverride` 只给"被闸拒"那条用。
 */
function noteLedgerCommand(name, invocation, result, stateDir, outcomeOverride) {
  try {
    const event = eventFromCommandCall({ name, invocation, result })
    noteEvent(stateDir, outcomeOverride ? { ...event, outcome: outcomeOverride, wrote: false } : event)
  } catch (error) {
    warn(`事件流（命令）记账异常 ⇒ 忽略：${error?.message || String(error)}`)
  }
}

/**
 * `/pause-all` 的审计行。**保持原契约**（`<stateDir>/audit.jsonl`，`commands.test.mjs` 有"审计必须落盘"的断言），
 * 并在 v0.9.x（68）里**另外**往事件流追加一条同义事件。
 *
 * 为什么不直接改道到 ledger：那会改掉一条既有契约（测试当场就抓到了）。批 1 的口径是
 * **只加不改**——两条并存、audit.jsonl 仍是 /pause-all 的正式审计；等 68 的读侧做完、
 * 由用户拍板"审计统一到事件流"再撤旧的那条（届时改测试是有意识的改严，不是偷偷放宽）。
 */
function appendAudit(config, record) {
  try {
    const dir = stateRoot(config.stateDir)
    fs.mkdirSync(dir, { recursive: true })
    const file = path.join(dir, 'audit.jsonl')
    fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...record }) + '\n', 'utf8')
    // 68：同一条动作也进事件流（失败只 warn，不影响上面的正式审计）。
    noteEvent(config && config.stateDir, {
      kind: 'command',
      action: (record && record.action) || 'audit',
      sessionId: record && record.by ? String(record.by) : null,
      duty: record && record.key ? String(record.key) : null,
      target: record && record.scope ? String(record.scope) : null,
      outcome: 'ok',
      wrote: true,
      detail: record && record.reason ? { reason: String(record.reason) } : undefined,
    })
    return { ok: true, file }
  } catch (error) {
    return { ok: false, error: error?.message || String(error) }
  }
}

/* ---------------------------------------- /post /newpost /unpost（67 空岗，2026-10-29） */

const TRACE_ID_POSTCMD = 'bridge-v100-1029'

/**
 * C1（2026-11-09）：`/spawn` 与 `/register domain` 共用的**位置参数 + 具名开关**解析。
 *
 * 为什么不用现成的 `parseFlags()`：它把所有含 `=` 的 token 都当 `key=value`，
 * 于是**第一个位置参数**（岗位键）如果本身含 `=`（`p:a=b`，岗位名允许这个字符）会被拆成开关，
 * 岗位名就被悄悄吞掉了。这里的规则更窄、更可预测：
 *   · `allowed` 里的名字做 `name=value`（`value` 可含 `=`，按第一个 `=` 切），位置不限；
 *   · 第一个**不是已知开关**的位置参数整块保留（不做任何拆分）⇒ 岗位键永远不会被吞；
 *   · 其余 `k=v`、`--flag` 一律进 `unknown`（命令层据此报错，不静默忽略）。
 */
function parsePostArgs(tokens, allowed) {
  const values = new Map()
  const unknown = []
  const positional = []
  for (const token of tokens) {
    if (token.startsWith('--')) {
      unknown.push(token)
      continue
    }
    const eq = token.indexOf('=')
    const name = eq > 0 ? token.slice(0, eq) : ''
    if (name && allowed.includes(name)) {
      values.set(name, token.slice(eq + 1))
      continue
    }
    if (eq > 0 && positional.length) {
      unknown.push(name)
      continue
    }
    positional.push(token)
  }
  return { positional, values, unknown }
}

/** 把一条命令尾解析成「项目:岗位」：完整写法直接用；短名用项目名（cwd basename）兜。 */
function resolvePostKey(rawInput, cwd) {
  return resolvePostKeyFromTokens(words(rawInput), cwd)
}

/**
 * C1（2026-11-09）：同一份解析，**入参改成 token 数组**——`/spawn` 带 `key=value` 参数，
 * 不能再用 `words(rawInput)` 数 token（`model=wb/x` 会被当成第二个岗位名而报"要且只要一个"）。
 * 语义与旧 `resolvePostKey` 逐字一致（`/post` `/newpost` 仍走上面那个包装）。
 */
function resolvePostKeyFromTokens(tokens, cwd) {
  if (tokens.length !== 1) return { error: '要且只要一个岗位名（例如 `/post tixiweihu:docs` 或 `/post docs`）。' }
  const split = splitDomainTarget(tokens[0], projectNameOf(cwd) || undefined)
  if (split.error) return { error: split.error }
  if (!split.project) return { error: '岗位名是短名但推不出项目（本会话 cwd 拿不到）⇒ 请写「项目:岗位」。' }
  return { key: split.project + ':' + split.domain, project: split.project, domain: split.domain }
}

/** 开岗 / 终结空岗只允许**主会话**（体系主 / 项目主）。返回 {denial} 或 {self}。 */
function mainOnlyDenial(agent, config, actionWord) {
  const self = describeSelf(agent, emptyIndex(), config)
  const layers = Array.isArray(self && self.dutyLayers) ? self.dutyLayers : []
  if (layers.includes('system') || layers.includes('project')) return { self, denial: null }
  return {
    self,
    denial: reply(false, [
      `❌ 「${actionWord}」是**主会话**的动作（体系主 :system 或项目主 :main），岗位负责人不能做。`,
      layers.length ? `· 你现在是 layer=(${layers.join('/')})。` : '· 你现在没有在任身份。',
      '· 需要的话让体系主/项目主来做。',
    ]),
  }
}

function postCommand(ctx, deps) {
  return {
    name: 'post',
    description: '开一个**空岗**（只建岗位、不指定负责人）；之后由会话认领（/register）或新建会话认领（/newpost）',
    input: { hint: '<项目:岗位> | <岗位>' },
    async handler(invocation) {
      /* 2026-11-12「人」分支：人不经 `mainOnlyDenial`（那条问的是"你是不是某个主会话"，
         而人的权限来自 `authorityOf()` 的唯一豁免，不来自在任表）；人也没有 cwd，
         所以要求写全「项目:岗位」——**不替人猜项目名**。 */
      const humanOp = humanOpOf(invocation)
      const agent = humanOp ? humanAgent() : invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法开岗。'])
      if (!humanOp) {
        const { denial } = mainOnlyDenial(agent, deps.config, '开岗')
        if (denial) return denial
      }
      const cwd = humanOp ? humanCwdOf(invocation, deps, null) : callerCwd(ctx, agent)
      const r = resolvePostKey(invocation && invocation.rawInput, cwd)
      if (r.error) {
        if (humanOp) {
          return reply(false, [
            '用法（人操作）：`/post <项目:岗位>`　—— **必须写全项目名**。',
            '· 人没有"当前会话"，推不出项目；拿不到 cwd 也不会替你猜项目名。',
            `· ${r.error}`,
          ])
        }
        return reply(false, ['用法：`/post <项目:岗位>`（或纯岗位名，项目取你 cwd 目录名）。', `· ${r.error}`])
      }
      if (!deps.defs || !deps.prims.post) return reply(false, ['post_domain 工具不可用（插件未完整加载）。'])
      warn(`[${TRACE_ID_POSTCMD}] 入口：/post 开空岗 key=${r.key} 操作人=${sessionId}`)
      let res
      try {
        // 1.0（体系主 2026-11-02）：v2 `post` 的签名是 `{name, project, …}`，**没有 `key`**。
        // 传 `{key}` ⇒ `name` 是 undefined ⇒ layerOfName(undefined)='domain' ⇒ 要么被拒、要么建出无名岗。
        // 这和 `/register domain` 丢项目是同一类 bug：命令层按旧工具的参数形状调新原语。
        const colon = String(r.key).indexOf(':')
        const postArgs =
          colon > 0
            ? { name: String(r.key).slice(colon + 1), project: String(r.key).slice(0, colon) }
            : { name: String(r.key) }
        res = await deps.prims.post.execute(postArgs, { agent })
      } catch (error) {
        warn(`[${TRACE_ID_POSTCMD}] 异常：/post 开空岗 key=${r.key} ⇒ ${messageOf(error)}`)
        return reply(false, [`❌ 开岗失败：post_domain 抛错（${messageOf(error)}）。`])
      }
      // 1.0（体系主 2026-11-02）：v2 `post` 的回执是 `{ok, code, message, postId}`，**没有 `outcome`**。
      // 旧代码只认 `outcome === 'posted'` ⇒ 账本明明开成功了，命令却回「开岗没成功（outcome=?）」。
      // 这是第三个"按旧工具形状读新原语回执"的 bug（前两个：/register 丢 project、/post 传 key）。
      // 1.0：v2 openPost 只回 {ok, code, message, postId, revision, detail}——没有 outcome、没有 annotated-*。
      const outcome = res && res.ok === true ? 'posted' : null
      if (outcome === 'posted') {
        warn(`[${TRACE_ID_POSTCMD}] 结果：已开空岗 ${r.key}${humanOp ? '（人操作）' : ''}`)
        return reply(true, [
          `✅ 已开空岗：**${r.key}**（还没有负责人）`,
          '· 在空槽上点「找会话认领」挑一个已有会话，或点「新建会话认领」开一个新会话担任它。',
        ])
      }
      /* 2026-11-12：拒绝时**把原语的话原样带出来**。旧回执只说「开岗没成功（outcome=?）」——
         原语明明给了 code / message（例如人开体系主岗是 `human-cannot-post-system`），
         却被这一层吞掉，用户看到的是"没有原因"。回执必须能解释自己。 */
      const failCode = (res && res.code) || null
      const failReason = (res && res.detail && res.detail.reason) || null
      const failText = (res && res.message) || (res && res.hint) || '原语没有给出原因'
      return reply(false, [
        `❌ 开岗没成功：${failText}`,
        `· code=${failCode || 'unknown'}${failReason ? ` / reason=${failReason}` : ''}`,
      ])
    },
  }
}

/* --------------------------------- /spawn（C1/C2，2026-11-09）：建会话 + 代它认领 */

const TRACE_ID_SPAWN = 'bridge-spawn-1109'

/**
 * `/spawn <项目:岗位> [model=provider/id] [preset=<id>] [perm=<档>] [title=文字] [task=文字]`
 * —— **三步走，每步失败都不许留半状态**：
 *
 *   ① 校验岗位（账本里存在、未终结、**无负责人**）——判据是 `posts.json`，不是回执、不是旧册。
 *      不成立 ⇒ **零写盘、一次 `create` 都不调**。
 *   ② 建会话（`layer='domain'`，把这些参数原样透传给 `create_domain_session`）。
 *      失败 ⇒ 直接拒，**不认领**（此时还没有会话可认领，也不会有半状态）。
 *   ③ **代它认领**：`claim({postId, targetSessionId=新会话 id})`。
 *      失败 ⇒ **保留会话**（会话已经建出来了，不补偿删除），回执明写"会话建了、岗位没给出去" + 补救命令。
 *
 * 为什么第 ③ 步不靠 `knownSessionIds` 做"目标会话必须在会话列表里"的前置检查：
 * 施工清单点到原语 `claim` 不校验目标会话是否存在（`lib/core/primitives.js` 里只判 `coversPost`），
 * 写错 id 也会认领成功。但那条风险的入口是**参数里的 id**（`/register domain target=`、工具面
 * `claim({targetSessionId})`），不是 `/spawn` —— `/spawn` 的目标 id 是上一步 `create` 现造的，
 * 没有外部输入。而**刚建出来的会话通常还没进 `agents.roots()`**，拿 `knownSessionIds` 去卡它
 * 反而会把自己刚建的会话全部判成"不存在"（把功能卡死）。所以这里的前置检查换成更准的一条：
 * **`created.session.id` 是主形状；顶层 `created.sessionId` 只在它缺席时才用；两处都给了却不一致 ⇒ 不认领**
 * ——拿不到确定的 id 就**不认领**，如实报"会话建了、但拿不到会话 id ⇒ 岗位没给出去"。
 * （⚠️ 2026-11-09 修正：原文写的是"两处必须一致且非空"，而真实宿主的成功回执**只有 `session.id`**、
 *  顶层 `sessionId` 根本没有 ⇒ 那条判据在真机上永远失败。详见第 ③ 步的实修注释。）
 */
function spawnCommand(ctx, deps) {
  return {
    name: 'spawn',
    description: '为一个空岗**新建会话并代它认领**（建完立刻 claim；失败分三步如实报）',
    input: { hint: '<项目:岗位> | <岗位> [model=provider/id] [preset=<id>] [perm=<档>] [title=文字] [task=文字]' },
    async handler(invocation) {
      /* 2026-11-12「人」分支：这条是四个动作里**唯一真的需要文件系统 cwd** 的（建会话必须有
         绝对工作目录）。人的 cwd 只有两个来源（`/run` 透传 / 账本里这个项目的根），
         两处都拿不到就**如实拒**——绝不用插件自己的目录兜底，那会把会话建进错的项目。 */
      const humanOp = humanOpOf(invocation)
      const agent = humanOp ? humanAgent() : invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法新建会话。'])
      if (!humanOp) {
        const { denial } = mainOnlyDenial(agent, deps.config, '建会话认领')
        if (denial) return denial
      }

      // 岗位名只从**位置参数**出；具名开关（model/preset/perm/title/task）走白名单。
      const parsed = parsePostArgs(words(invocation && invocation.rawInput), ['model', 'preset', 'perm', 'title', 'task'])
      /* 人的 cwd 先按「位置参数里写全的项目名」去账本找根（`humanCwdOf` 的 ②）；
         裸名时只能靠 `/run` 透传的 cwd（①）。两步都不成 ⇒ 下面的 spawnCwd 为 null。 */
      const spawnCwd = humanOp
        ? humanCwdOf(invocation, deps, (() => {
            const raw = String(parsed.positional[0] || '')
            const colon = raw.indexOf(':')
            return colon > 0 ? raw.slice(0, colon) : ''
          })())
        : null
      const r = resolvePostKeyFromTokens(parsed.positional, humanOp ? spawnCwd : callerCwd(ctx, agent))
      if (r.error) {
        return reply(false, [
          '用法：`/spawn <项目:岗位> [model=provider/id] [preset=<id>] [perm=<档>] [title=文字] [task=文字]`。',
          `· ${r.error}`,
        ])
      }
      if (parsed.unknown.length) {
        return reply(false, [
          `❌ 不认识的参数：${parsed.unknown.join('、')}`,
          '可用：`model=provider/id` `preset=<id>` `perm=<档>` `title=文字` `task=文字`',
        ])
      }
      if (humanOp && !spawnCwd) {
        return reply(false, [
          `❌ 「人」建会话需要项目 \`${r.project}\` 的**绝对路径**（建会话必须有工作目录），现在拿不到。`,
          '· 两个来源都空着：`/run` 没带 cwd，账本里也没记这个项目的根。',
          '· **不会**用插件自己的目录兜底（那会把新会话建进错的项目，它的第一条任务也会指错地方）。',
          `· 让项目主会话来做这条，或先把这个项目的根记进账本。`,
        ])
      }
      if (!deps.defs || !deps.defs.create) return reply(false, ['create_domain_session 不可用（插件未完整加载）。'])
      const prims = (deps && (deps.prims || deps.primitives)) || {}
      if (!prims.claim) return reply(false, ['claim 原语不可用（插件未完整加载），无法代认领（**没有建任何会话**）。'])

      // ── ① 校验岗位：存在、未终结、无负责人。判据只看账本。
      const target = findActivePostByKey(deps, r.key)
      if (!target) return reply(false, [`❌ 账本里没有岗位：${r.key}（先 \`/post ${r.key}\` 开岗）。`])
      if (target.ownerSessionId) {
        return reply(false, [
          `❌ \`${r.key}\` 已经有负责人（${target.ownerSessionId}），不用新建会话。要换人请走 \`handoff\`。`,
        ])
      }

      // ── 可选参数：单点解析，口径与 `/handoff` 对齐（`model` 必须 provider/model）。
      const modelValue = textOf(parsed.values.get('model'))
      let model = null
      if (modelValue) {
        const slash = modelValue.indexOf('/')
        if (slash <= 0) {
          return reply(false, [`model 要写成 provider/model，例如 \`wb/cn:deepseek-v4.1-flash\`；收到：${modelValue}`])
        }
        model = { provider: modelValue.slice(0, slash), model: modelValue.slice(slash + 1) }
      }
      const preset = textOf(parsed.values.get('preset')) || null
      const perm = textOf(parsed.values.get('perm')) || null
      const title = textOf(parsed.values.get('title')) || defaultHandoffTitle('domain', r.key)

      warn(`[${TRACE_ID_SPAWN}] 入口：/spawn 建会话+代认领 key=${r.key} 操作人=${sessionId} postId=${target.postId}`)

      // ── ② 建会话。失败 ⇒ 直接拒（零认领、零半状态）。
      let created
      try {
        created = await deps.defs.create.execute({
          layer: 'domain',
          domain: r.key,
          // 「人」必须**显式**给 cwd：`create` 那边是 `args.cwd ?? self.cwd`，而人没有 self.cwd。
          ...(humanOp ? { cwd: spawnCwd } : {}),
          // 不传 `claim`/`allowExistingOwner` 之类 schema 里没有的键：认领是第 ③ 步的事，
          // 一个不存在的开关只会让人以为"这里还有一条认领路径"（1.0 断账口径）。
          title,
          task: textOf(parsed.values.get('task')) || spawnTaskText(r.key),
          ...(model ? { model } : {}),
          ...(preset ? { agentPreset: preset } : {}),
          ...(perm ? { permissionPreset: perm } : {}),
        }, { agent })
      } catch (error) {
        warn(`[${TRACE_ID_SPAWN}] 步骤②失败（建会话抛错）：key=${r.key} ⇒ ${messageOf(error)}；账本零变化。`)
        return reply(false, [
          `❌ 步骤②失败：没能新建会话（${messageOf(error)}）。`,
          `· 账本**没有任何变化**：\`${r.key}\` 仍是空岗，也没有产生半状态。`,
        ])
      }
      if (!created || created.created !== true) {
        const why = (created && (created.reason || created.error)) || '?'
        warn(`[${TRACE_ID_SPAWN}] 步骤②失败（create 回 created:false）：key=${r.key} reason=${why}；账本零变化。`)
        return reply(false, [
          `❌ 步骤②失败：没能新建会话（${why}）`,
          created && created.hint ? '· ' + created.hint : '',
          `· 账本**没有任何变化**：\`${r.key}\` 仍是空岗。`,
        ].filter(Boolean))
      }

      const sidShape = created.session && created.session.id ? String(created.session.id) : ''
      const sidTop = created.sessionId ? String(created.sessionId) : ''
      /**
       * 前置检查（见函数头注释）：**要一个确定的会话 id**，否则不认领。
       *
       * ⚠️ 2026-11-09 修（隔离实例实测抓到，原文：`session.id=`session-553391bf…` / sessionId=`空``）：
       * 第一版要求 `session.id` 与顶层 `sessionId` **两处一致且非空**——而真实宿主
       * `create_domain_session` 的成功回执**只有** `{created:true, session:{id, …}}`，
       * **没有顶层 `sessionId`**（见 `session-factory.js` 成功分支的 `return`）。
       * 于是这条检查在真机上**永远命中失败分支**：`/spawn` 每次都停在"会话建了但拿不到 id、岗位没给出去"，
       * 而单元测试用的是**假 create 回执**（把两处都填了），所以 15 条用例全绿却挡不住这个 bug。
       * 正确口径（与 `session-factory.js` 一致）：
       *   · `session.id` 是**主形状**，有它就算拿到；
       *   · 顶层 `sessionId` 是**历史/兼容形状**，只有在 `session.id` 缺席时才用；
       *   · 两处**都给了却不一致** ⇒ 才判"不确定"，不认领（这才是原意——防的是回执自相矛盾）。
       */
      const bothGiven = Boolean(sidShape && sidTop)
      const newSessionId = sidShape || sidTop
      const idConflict = bothGiven && sidShape !== sidTop
      if (!newSessionId || idConflict) {
        warn(
          `[${TRACE_ID_SPAWN}] 步骤③前置失败：create 回执的会话 id 不确定` +
            `（session.id=${sidShape || '(空)'} / sessionId=${sidTop || '(空)'} conflict=${idConflict}）⇒ 不认领。`,
        )
        return reply(false, [
          `⚠️ 会话建了，但**拿不到确定的会话 id**（session.id=\`${sidShape || '空'}\` / sessionId=\`${sidTop || '空'}\`${idConflict ? '，两处不一致' : ''}）。`,
          `· 岗位 \`${r.key}\` **没有给出去**（仍是空岗）。`,
          `· 拿到 id 后补救：\`/register domain ${r.key} target=<会话id>\`。`,
        ])
      }

      // ── ③ 代它认领。失败 ⇒ 保留会话，如实说"没给出去"。
      if (typeof prims.claim.execute !== 'function') {
        return reply(false, [
          `⚠️ 会话建了（**${newSessionId}**），但 claim 原语不可执行 ⇒ 岗位 \`${r.key}\` **没给出去**。`,
          `· 补救：\`/register domain ${r.key} target=${newSessionId}\`。`,
        ])
      }
      let claimed
      try {
        claimed = await prims.claim.execute({ postId: target.postId, targetSessionId: newSessionId }, { agent })
      } catch (error) {
        warn(`[${TRACE_ID_SPAWN}] 步骤③异常（claim 抛错）：key=${r.key} session=${newSessionId} ⇒ ${messageOf(error)}`)
        return reply(false, [
          `⚠️ 会话建了（**${newSessionId}**），但**代认领失败**（claim 抛错：${messageOf(error)}）。`,
          `· 岗位 \`${r.key}\` **没给出去**（仍是空岗）；会话**保留**，没有补偿删除。`,
          `· 补救：在新会话里 \`claim\`，或 \`/register domain ${r.key} target=${newSessionId}\`。`,
        ])
      }
      if (!claimed || claimed.ok !== true) {
        const code = (claimed && claimed.code) || 'unknown'
        const why = (claimed && (claimed.message || (claimed.detail && claimed.detail.reason))) || ''
        warn(`[${TRACE_ID_SPAWN}] 步骤③失败：key=${r.key} session=${newSessionId} code=${code}；会话保留。`)
        return reply(false, [
          `⚠️ 会话建了（**${newSessionId}**），但**岗位没给出去**（claim 回 code=${code}${why ? `：${why}` : ''}）。`,
          `· 岗位 \`${r.key}\` 仍是空岗；会话**保留**（没有补偿删除）。`,
          `· 补救：在新会话里 \`claim\`，或 \`/register domain ${r.key} target=${newSessionId}\`。`,
        ])
      }

      warn(`[${TRACE_ID_SPAWN}] 结果：已建会话 ${newSessionId} 并把 ${r.key} 代认领给它。`)
      return reply(true, [
        `✅ 已新建会话 **${newSessionId}**，并把岗位 **${r.key}** 代认领给它（ownerSessionId 已写进账本）。`,
        '· 它不会自动被翻到前台：到左侧栏点开那一条，让它先 `board` 看一眼再开工。',
        claimed && claimed.revision !== undefined ? `· 岗位 revision=${claimed.revision}。` : '',
      ].filter(Boolean))
    },
  }
}

/**
 * `/spawn` 的默认开工任务。
 *
 * ⚠️ 2026-11-09 修（隔离实例实测抓到的**假话**，与"岗位没给出去"那半是同一个 bug 的第二个后果）：
 * 原文写的是「这个岗位**已经认领到你名下**（账本 posts.json 里 ownerSessionId 就是你）」。
 * 但这句话是在**第 ② 步 create 时**就写进会话里的，而认领发生在**第 ③ 步**——那时根本还不知道成没成。
 * 实测就出现了：回执说"拿不到会话 id ⇒ 岗位没给出去"，而同一刻发给新会话的正文还在说"已经认领到你名下"。
 * 账本是 null、正文说已认领 ⇒ **对着账本撒谎**。
 *
 * 现在改成**不预判结果**的写法：说清"发起方会代你认领"，并把**核对动作**交给新会话自己做
 * （`board` 一查就知道）。这样无论第 ③ 步成没成，这句话都是真的。
 */
function spawnTaskText(key) {
  return (
    `你被指派担任 \`${key}\`。**发起方会在建完这个会话后立刻代你认领**，但你读到这句话时认领可能还没成立` +
    `（本句在会话建出来时就写好了）。` +
    `所以第一步先跑一次 \`board\` 核对身份：` +
    `若显示你**不在岗**，说明代认领没成——如实回报发起方，别自己开工；` +
    `若显示你在岗，再从 PROJECT.md §当前状态 / §下一步 接手。`
  )
}

function newpostCommand(ctx, deps) {
  // C2（2026-11-09）：`/newpost` 保留为 `/spawn` 的**别名**——同一份实现，零分叉。
  // 为什么保留旧名：`/newpost` 是 hub 按钮「新建并认领」与一批既有测试的入口；删名会破坏入口，
  // 而用户要的新名字 `/spawn` 同时满足。描述文案如实说清"与 /spawn 相同（保留旧名）"。
  const impl = spawnCommand(ctx, deps)
  return {
    ...impl,
    name: 'newpost',
    description: '与 `/spawn` 相同（保留旧名）：为一个空岗新建会话并**代它认领**',
  }
}

function unpostCommand(ctx, deps) {
  return {
    name: 'unpost',
    description: '终结一个**空岗**（永久移除并写墓碑）；有负责人的岗位请先让负责人退役，本命令不动有主岗位',
    input: { hint: '<项目:岗位> | <岗位>' },
    async handler(invocation) {
      /* 2026-11-12「人」分支：同 `/post` —— 不经 `mainOnlyDenial`（人不靠在任表拿权限），
         但要求写全「项目:岗位」（人没有 cwd，推不出项目；**不猜**）。
         原语侧的保护**全部照旧对人生效**：体系主岗不可终结、有主岗位不可终结、跨项目拒绝。 */
      const humanOp = humanOpOf(invocation)
      const agent = humanOp ? humanAgent() : invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法终结岗位。'])
      if (!humanOp) {
        const { denial } = mainOnlyDenial(agent, deps.config, '终结空岗')
        if (denial) return denial
      }
      const cwd = humanOp ? humanCwdOf(invocation, deps, null) : callerCwd(ctx, agent)
      const r = resolvePostKey(invocation && invocation.rawInput, cwd)
      if (r.error) {
        if (humanOp) {
          return reply(false, [
            '用法（人操作）：`/unpost <项目:岗位>`　—— **必须写全项目名**。',
            '· 人没有"当前会话"，推不出项目；拿不到 cwd 也不会替你猜项目名。',
            `· ${r.error}`,
          ])
        }
        return reply(false, ['用法：`/unpost <项目:岗位>`。', `· ${r.error}`])
      }

      // ── 1.0（体系主 2026-11-02）：/unpost 改走 `terminate` 原语，**旧账三件全部删除**。
      // 删除的是：loadDeclarations / updateDeclarations / writeDomainStateAtomic。
      // 为什么必须删而不是留着：旧尾巴会写第二份"事实"（domains.json 的墓碑），
      // 与 posts.json 的终止状态并存 ⇒ 两个真相源。这比"完全没有"更糟。
      const prims = (deps && (deps.prims || deps.primitives)) || {}
      if (!prims.terminate) {
        return reply(false, ['terminate 原语不可用（插件未完整加载），无法终结岗位。'])
      }
      const targetPostId = resolvePostIdByKey(deps, r.key)
      if (!targetPostId) {
        return reply(false, [`❌ 账本里没有岗位：${r.key}（不会去动旧账）。`])
      }
      warn(`[${TRACE_ID_POSTCMD}] 入口：/unpost 终结空岗 key=${r.key} postId=${targetPostId} 操作人=${sessionId}`)

      let res
      try {
        res = await prims.terminate.execute({ postId: targetPostId }, { agent })
      } catch (error) {
        return reply(false, [`❌ 终结失败：terminate 抛错（${messageOf(error)}）。`])
      }

      if (res && res.ok === true) {
        const d = (res && res.detail) || {}
        const key2 = d.name && d.project ? `${d.project}:${d.name}` : r.key
        warn(`[${TRACE_ID_POSTCMD}] 结果：已终结空岗 ${key2}（操作人=${sessionId}）`)
        return reply(true, [
          `✅ 已终结空岗：**${key2}**`,
          '· 账本已写 terminatedAt —— 它不再出现在 board 上，也不能再被 claim。',
          '· 要复用同名岗位，开岗时传 confirmReuseName。',
        ])
      }

      const code = (res && res.code) || 'unknown'
      const reason = (res && res.detail && res.detail.reason) || ''
      const why =
        {
          authority: '终结需要覆盖该项目的权限（体系主 / 项目主）。',
          'post-staffed': '这个岗位**还有负责人**，不能直接终结——先让负责人交出岗位。',
          'post-terminated': '这个岗位已经终结过了。',
          'not-found': '账本里没有这个岗位。',
        }[reason] ||
        (res && res.message) ||
        `未知失败（code=${code}）`
      return reply(false, [`❌ 终结失败：${why}`, `· code=${code}${reason ? ` / reason=${reason}` : ''}`])
    },
  }
}

/* --------------------------------------- /deretire（D2 主会话专用·代退役，2026-10-30） */

/**
 * `/deretire <会话id> [原因]` —— **主会话专用**：代某个会话退役。
 * 释放它那个岗位（直接改册 + 写墓碑，不走 release_domain——那只认调用者本人）、撤它的注册、
 * 按 session 级暂停并写退役判据；不改目标标题（无窗口句柄可改时如实说）。
 * 这是「正规代操作」，不是 force 开关：只有体系主/项目主能做。
 */
function deretireCommand(ctx, deps) {
  return {
    name: 'deretire',
    description: '【主会话专用】代指定会话退役：代它交出账本里它那个岗位 + 写退役判据 + 降权限档（不改目标标题、不删任何历史）',
    input: { hint: '<会话id> [原因]' },
    async handler(invocation) {
      const agent = invocation && invocation.agent
      const caller = callerId(agent)
      if (!caller) return reply(false, ['拿不到调用者会话 id，无法代退役。'])
      const self = describeSelf(agent, emptyIndex(), deps.config)
      const layers = Array.isArray(self && self.dutyLayers) ? self.dutyLayers : []
      if (!(layers.includes('system') || layers.includes('project'))) {
        return reply(false, ['「代退役」只允许**主会话**（体系主 :system / 项目主 :main）执行。', '· 岗位负责人不能代别人退役；退役你自己用 `/retire`。'])
      }
      const tokens = words(invocation.rawInput)
      const target = tokens[0] || ''
      if (!target) return reply(false, ['用法：`/deretire <会话id> [原因]`（主会话专用）。'])
      if (target === caller) return reply(false, ['要退役你自己请用 `/retire`（`/deretire` 是代别人）。'])
      const reason = tokens.slice(1).join(' ') || `主会话 ${caller} 代退役`
      const lines = [`**代退役：${target}**（执行人 ${caller}）`]

      // ── 1.0（2026-11-02 旧账剥离 + 修假绿）：代退役必须**真的动账本**。
      // 以前这两步是"撤旧册 registrations + 直接删旧册 owners + 写旧墓碑"，
      // `posts.json` 一个字节都不动、回执照样打成功 —— 与 `/unpost` 那条
      // 「回执与账本相反」是同一类病（旧工具的形状 + 旧账的真值）。
      // 现在唯一入口是 `release` 原语：代别人交岗由原语的 authority 判（system / 同项目 main）。
      const prims = (deps && (deps.prims || deps.primitives)) || {}
      if (!prims.release) return reply(false, ['release 原语不可用（插件未完整加载），无法代退役。'])
      const held = ownedPostsInBook(deps, target)
      let releasedCount = 0
      let releasedErr = null
      if (held.length) {
        for (const row of held) {
          const released = await prims.release.execute({ postId: row.key }, { agent })
          if (released && released.ok === true) {
            releasedCount += 1
            lines.push(`· 已代交出岗位 ${row.key}（留空岗，不写墓碑）`)
          } else {
            releasedErr = released
            lines.push(`· 岗位 ${row.key} 代交失败：${(released && (released.code || released.message)) || '未知'}`)
          }
        }
        // 一个都没交出去 ⇒ 这就是"没完成"，不许往下打成功。
        if (releasedCount === 0) {
          return reply(false, [
            `❌ 代退役**没完成**：${target} 的岗位一个都没交出来（${(releasedErr && (releasedErr.code || releasedErr.message)) || '?'}）。`,
            '· 账本没有变化。判据只认账本，改旧册不算数。',
          ])
        }
      } else {
        lines.push('· 它在账本里没有持有任何岗位（只写退役判据）')
      }

      // 3) session 级暂停 + 退役判据
      try {
        const st = retireSessionAtomic(deps.config.stateDir, target, { by: caller, note: `代退役：${reason}` })
        lines.push(st && st.ok ? `· 已按 session 级暂停并写退役判据（retiredAt=${st.retiredAt || '（幂等，已有）'}）` : `· 退役判据写入失败：${(st && st.error) || '?'}`)
      } catch (error) {
        lines.push(`· 退役判据写入失败：${messageOf(error)}`)
      }

      /* 2026-11-11（用户拍板「退役不降沙箱」）：这里原来也会把目标降到 read-only。
         与 /retire 同一个理由 —— 体系权限和沙箱权限是两个域，代退役也不该替人关写盘。
         两处必须同口径，否则 `/retire` 不降、`/deretire` 降，同一个"退役"有两种结果。 */

      lines.push(
        '',
        '· 目标会话**标题未改**（代退役不改别人标题）。',
        '· 只是移出体系，不是删除：存档与墓碑都还在。',
        '· 它想回来：再认领一个空岗就自动恢复（`/claim`），不需要谁批准。',
      )
      return reply(true, lines)
    },
  }
}

/* ---------------------------------------------------------------- registration */

/** Build the nine command definitions (pure; no host calls). */
export function buildCommandDefs(ctx, deps) {
  // retire 先建：handoff 的「交接后立刻退役我」要**复用同一份退役实现**，不能再写一份。
  // 1.0（体系主 2026-11-02）：**先算 prims，再建 retire**。
  // 之前是 `retireCommand(ctx, deps)` —— 拿到的是原始 deps（键名是 primitives），
  // 而 retireCommand 内部读的是 `deps.prims` ⇒ 恒 {} ⇒ 释放分支整段被跳过 ⇒ /retire 从不释放。
  // 这是"函数体是对的、接线是错的"的典型：排查时先确认依赖键名存在，再看函数体。
  const prims = (deps && deps.primitives) || {}
  const retire = retireCommand(ctx, { ...deps, prims })
  const shared = { ...deps, prims, retireSelf: retire.handler }
  return [
    registerCommand(ctx, shared),
    initializeCommand(ctx, shared),
    handoffCommand(ctx, shared),
    retire,
    // v0.8.20：岗位级释放（只交出一个岗位，会话继续）。与 /retire 的会话级释放**分开**——
    // 以前"只想让出一个岗位"的人只能用 /retire，结果整个窗口被一起退掉。
    releaseCommand(ctx, shared),
    // v1.0（2026-10-29 用户拍板）：空岗三动作——开空岗 / 新建会话认领 / 终结空岗（只终结空岗）。
    postCommand(ctx, shared),
    // C1（2026-11-09）：/spawn = 「建会话 + **代它认领**」三步（校验空岗 → 建会话 → 代认领）。
    // /newpost 保留为它的**别名**（同一份实现，零分叉；旧名不删，理由见 README 的旧名对照）。
    spawnCommand(ctx, shared),
    newpostCommand(ctx, shared),
    unpostCommand(ctx, shared),
    // 2026-11-11（用户九条清单）：菜单一级目录有「认领岗位」「让岗位换人」两个入口，
    // 命令层却一直没有对应的命令 ⇒ 从菜单点进去必然执行失败（死入口）。这两条补的就是那个缺口。
    claimCommand(ctx, shared),
    transferCommand(ctx, shared),
    // D2（2026-10-30）：主会话专用「代退役」（正规代操作，不是 force）。
    deretireCommand(ctx, shared),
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
    warn(
      '退役闸：registerCommandDefinitions 没拿到 stateDir ⇒ 命令侧退役判据不生效（工具侧仍生效）；' +
        '调用方应传 options.stateDir。',
    )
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
            // ── v0.9.0（D3）：**退役闸**就加在这一个包装里，一处管住 8 条命令。
            // 判据与工具闸共用 core/retire.js 的同一个 isRetired()；拿不到身份/判据就放行并 warn。
            // 判据本身不许成为新的失败点：invocation.agent 可能是会抛的 getter ⇒ 整段包 try/catch。
            let gate = null
            try {
              gate = commandRetireGate({
                name: definition.name,
                rawInput: invocation && invocation.rawInput,
                sessionId: invocation && invocation.agent && invocation.agent.id ? String(invocation.agent.id) : null,
                stateDir,
              })
            } catch (error) {
              warn(`退役闸判据异常（/${definition.name}）⇒ 放行：${error?.message || String(error)}`)
            }
            if (gate && gate.warn) warn(gate.warn)
            if (gate && gate.allow === false) {
              warn(`退役闸：拒绝 /${definition.name}（${gate.reason}）—— 调用者已退役。`)
              // 68 写入层：被闸拦下的尝试本身就是要留的证据。
              noteLedgerCommand(definition.name, invocation, { kind: 'error' }, stateDir, 'refused-retired')
              return { kind: 'error', text: gate.text }
            }
            const result = await definition.handler(invocation)
            // 68 写入层：9 条命令都产生后果（连 /initialize 都写骨架）⇒ 一律记一条。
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

/** Backwards-compatible entry: build the six definitions and register them. */
export function registerCommands(ctx, deps) {
  const stateDir = deps && deps.config ? deps.config.stateDir : null
  return registerCommandDefinitions(ctx, buildCommandDefs(ctx, deps), { stateDir })
}

/*
 * ③（T16a-1）「旧命令 → 新入口」的迁徙已经完成（2026-11-07）：**运行时不再有任何废弃横幅**。
 *
 * 为什么把横幅整套删掉：那是迁徙期的指路牌，挂在每条回执的最前面、还改命令描述。
 * 用户明确要求"已废弃的字样不要再出现"——他点一次命令、看一屏回执，不该先读一段
 * "这个入口已经过时了"。九条命令现在都是**正常入口**，各自做各自的事，没有主次之分。
 *
 * 历史对应关系没有丢，只是搬到了**文档**里（README「旧名对照」一节）：
 *   /register → claim 原语          /newpost → 建会话 + claim
 *   /unpost   → terminate 原语       /retire  → release 原语
 *   /deretire → release（代操作）
 * 放在文档而不是回执里，是因为它只在"翻旧笔记 / 看别人的老命令"时才需要，
 * 不该出现在每一次正常操作的回执上。
 */
