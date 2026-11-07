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
import { sessionOf, markRetired, minuteStamp, downgradeRetiredSession } from './session-factory.js'
import { commandRetireGate, splitArgv } from '../../core/retire.js'
import { eventFromCommandCall, noteEvent } from '../../core/ledger.js'
import { stateRoot, isFullSessionId, isSessionIdLike, messageOf, emptyIndex } from '../../core/shared.js'
import { webOrigin } from './host-glue.js'
import { warn } from './tools.js'
import { buildHandoffCard, handoffTaskText } from '../../core/handoff-card.js'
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
    description: '把当前会话注册为体系主会话 / 项目主会话 / 空岗负责人（不带参数＝只看当前身份与可选项）',
    input: { hint: 'system | project [项目名] | domain <岗位>' },
    async handler(invocation) {
      const agent = invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法注册。请在会话窗口里直接执行这条命令。'])

      const cwd = callerCwd(ctx, agent)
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
        lines.push('· `/handoff`　把职责交给新建会话　·　`/release <项目:岗位>`　只交出**一个**岗位（会话继续在岗）　·　`/retire`　结束整个会话的任职（交出全部岗位 + 撤注册 + session 暂停 + 改标题）')
        return reply(true, lines)
      }

      const layer = tokens[0].toLowerCase()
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
        const target = tokens[1]
        if (!target) {
          return reply(false, ['用法：`/register domain <岗位>`（认领一个空岗）。',
            '想看现有岗位：打开 `_registry\\domains.json`，或在会话里问一句「列出在任声明」。'])
        }
        if (!defs || !prims.claim) return reply(false, ['claim 原语不可用（插件未完整加载），岗位注册暂不可用。'])
        // v1.2：认领只走 claim（空岗才成；有人则 conflict）。不再传 force/retire。
        // 1.0：target 可能是「项目:岗位」——直接当 name 传会丢项目，claim 会按 cwd 猜错项目。
        const colon = String(target).indexOf(':')
        const claimArgs =
          colon > 0
            ? { name: target.slice(colon + 1), project: target.slice(0, colon) }
            : { name: target }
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
      // 断账之后 `claim.outcome` 恒为 `'deprecated'`，旧判据 `outcome !== 'conflict'` **恒真**，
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
        handoffCard = buildHandoffCard({
          stateDir: deps.config ? deps.config.stateDir : undefined,
          cwd,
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
          claim: true,
          // 1.0（T16a-1 断账）：不再传 `allowExistingOwner`——那个参数已从工具 schema 里删除
          // （建会话不再顺手接手/覆盖，换人走 handoff）。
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
          lines.push(
            '',
            '⚠️ **本会话还在任**：退役不会自己发生。确认新窗口真的建对了，就在**本窗口**执行 `/retire`；',
            '   想一步到位的话，下次直接选菜单里那条「建完立刻退役我」。',
          )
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
    description: '结束当前会话的任职：交出账本里它持有的**全部**岗位 + 写退役判据 + 降权限档 + 标题加「（已退役）」（不删任何历史）',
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

      // ── v0.9.0（D1）：判据**先落地**，降档是加成。能拿到 Session 对象就降成 read-only 并把
      //    approval 压成 never；拿不到（窗口关着）就如实说「只收回了协作命令，写盘没收回」。
      //    降档失败**不许**让退役整体失败，所以整段包 try/catch。
      if (st && st.ok) {
        try {
          const downgrade = downgradeRetiredSession(ctx, sessionId)
          lines.push(
            downgrade.permissionDowngraded
              ? '· 权限档已降到 read-only 并把 approval 压成 never（只影响后续回合；正在跑的那一轮不中断）'
              : `· 权限档**没降**（${downgrade.reason}）⇒ 只收回了协作命令，**写盘能力没被收回**：${downgrade.hint || ''}`,
          )
        } catch (error) {
          lines.push(`· 权限档没降（降档异常：${error?.message || String(error)}）⇒ 只收回了协作命令，写盘能力没被收回`)
        }
      }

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
 * 只能用 `/retire`——而 `/retire` 是**会话级**的（交出全部岗位 + 撤注册 + session 级暂停 + 标题加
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
          '· 要结束整个会话（交出全部岗位 + 撤注册 + session 级暂停 + 标题加「（已退役）」）用 `/retire`。',
        ])
      }
      // 一次只处理一个键：多余参数**不忽略**（这是删在任声明的动作，宁可拒绝也不猜）。
      if (tokens.length > 1) {
        return reply(false, [
          '用法：`/release <项目:岗位>`　一次只交出一个岗位。',
          `收到的：\`${tokens.join(' ')}\``,
          '· 要一次交出全部岗位用 `/retire`。',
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

/** 把一条命令尾解析成「项目:岗位」：完整写法直接用；短名用项目名（cwd basename）兜。 */
function resolvePostKey(rawInput, cwd) {
  const tokens = words(rawInput)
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
      const agent = invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法开岗。'])
      const { denial } = mainOnlyDenial(agent, deps.config, '开岗')
      if (denial) return denial
      const r = resolvePostKey(invocation && invocation.rawInput, callerCwd(ctx, agent))
      if (r.error) return reply(false, ['用法：`/post <项目:岗位>`（或纯岗位名，项目取你 cwd 目录名）。', `· ${r.error}`])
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
        warn(`[${TRACE_ID_POSTCMD}] 结果：已开空岗 ${r.key}`)
        return reply(true, [
          `✅ 已开空岗：**${r.key}**（还没有负责人）`,
          '· 在空槽上点「找会话认领」挑一个已有会话，或点「新建会话认领」开一个新会话担任它。',
        ])
      }
      return reply(false, [`❌ 开岗没成功（outcome=${outcome || '?'}）${res && res.hint ? '：' + res.hint : ''}`])
    },
  }
}

function newpostCommand(ctx, deps) {
  return {
    name: 'newpost',
    description: '为一个空岗**新建会话并让它认领**（开一个新负责人接这个空岗）',
    input: { hint: '<项目:岗位> | <岗位>' },
    async handler(invocation) {
      const agent = invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法新建会话。'])
      const { denial } = mainOnlyDenial(agent, deps.config, '新建会话认领')
      if (denial) return denial
      const r = resolvePostKey(invocation && invocation.rawInput, callerCwd(ctx, agent))
      if (r.error) return reply(false, ['用法：`/newpost <项目:岗位>`。', `· ${r.error}`])
      if (!deps.defs || !deps.defs.create) return reply(false, ['create_domain_session 不可用（插件未完整加载）。'])
      // ── 1.0（2026-11-02）：判据搬回**唯一真值** `posts.json`。
      // 旧写法读 `domains.json`（在任声明册）：那是第二本账，本机上它跟 `posts.json` 早已不同步，
      // 结果就是「账本里明明摆着一个空岗，`/newpost` 却回『没有这个岗位』」（N1 红在这条）。
      // 附带效果：全新安装（没有任何旧台账）也能用 `/newpost`——这正是"包要干净"的一部分。
      const target = findActivePostByKey(deps, r.key)
      if (!target) return reply(false, [`❌ 账本里没有岗位：${r.key}（先 \`/post ${r.key}\` 开岗）。`])
      if (target.ownerSessionId) {
        return reply(false, [
          `❌ \`${r.key}\` 已经有负责人（${target.ownerSessionId}），不用新建会话。要换人请走 \`handoff\`。`,
        ])
      }
      warn(`[${TRACE_ID_POSTCMD}] 入口：/newpost 建会话认领 key=${r.key} 操作人=${sessionId}`)
      let created
      try {
        created = await deps.defs.create.execute({
          layer: 'domain',
          domain: r.key,
          // 不再传 `claim:true`（1.0 已废弃：建会话不记账）。传了只会让回执多一段
          // "这个参数已废弃、什么都没记"，对本命令没有任何作用。
          title: defaultHandoffTitle('domain', r.key),
          // 1.0（T16a-1 断账）：**这句话必须是真话**——建会话不再记账，新会话此刻没有岗位。
          task:
            `你要接 \`${r.key}\`，但**现在还没有到手**：建会话不记账（\`claim\` 已废弃）。` +
            `先看这个岗位在账本里是不是空着（\`board\`）：空岗就自己走 \`claim\`，有人在岗就走 \`handoff\`。` +
            `拿到岗之后，再从 PROJECT.md §当前状态 / §下一步 接手。`,
        }, { agent })
      } catch (error) {
        warn(`[${TRACE_ID_POSTCMD}] 异常：/newpost key=${r.key} ⇒ ${messageOf(error)}`)
        return reply(false, [`❌ 新建会话失败：${messageOf(error)}`])
      }
      if (!created || created.created !== true) {
        return reply(false, [
          `❌ 没能新建会话（${(created && (created.reason || created.error)) || '?'}）`,
          created && created.hint ? '· ' + created.hint : '',
        ].filter(Boolean))
      }
      const sid = (created.session && created.session.id) || created.sessionId || '（未知）'
      // 1.0（T16a-1 断账）：回执不许再说"已认领"——建会话不记账，岗位没到手。
      warn(`[${TRACE_ID_POSTCMD}] 结果：已建会话 ${sid}；岗位 ${r.key} **未认领**（1.0 建会话不记账）`)
      return reply(true, [
        `✅ 已新建会话：**${sid}**（岗位 ${r.key} **还没有认领**）`,
        `· 1.0 起建会话不记账：认领已废弃，得在新会话里走 \`claim\`（空岗）或 \`handoff\`（有人在岗）。`,
        '· 它不会自动被翻到前台；到左侧栏点开它，让它先 `board` 看一眼再 claim。',
      ])
    },
  }
}

function unpostCommand(ctx, deps) {
  return {
    name: 'unpost',
    description: '终结一个**空岗**（永久移除并写墓碑）；有负责人的岗位请先让负责人退役，本命令不动有主岗位',
    input: { hint: '<项目:岗位> | <岗位>' },
    async handler(invocation) {
      const agent = invocation && invocation.agent
      const sessionId = callerId(agent)
      if (!sessionId) return reply(false, ['拿不到调用者会话 id，无法终结岗位。'])
      const { denial } = mainOnlyDenial(agent, deps.config, '终结空岗')
      if (denial) return denial
      const r = resolvePostKey(invocation && invocation.rawInput, callerCwd(ctx, agent))
      if (r.error) return reply(false, ['用法：`/unpost <项目:岗位>`。', `· ${r.error}`])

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
 * 释放它持有的全部岗位（直接改册 + 写墓碑，不走 release_domain——那只认调用者本人）、撤它的注册、
 * 按 session 级暂停并写退役判据；不改目标标题（无窗口句柄可改时如实说）。
 * 这是「正规代操作」，不是 force 开关：只有体系主/项目主能做。
 */
function deretireCommand(ctx, deps) {
  return {
    name: 'deretire',
    description: '【主会话专用】代指定会话退役：代它交出账本里的全部岗位 + 写退役判据 + 降权限档（不改目标标题、不删任何历史）',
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
        lines.push('· 它在账本里没有持有任何岗位（只做退役判据与降档）')
      }

      // 3) session 级暂停 + 退役判据
      try {
        const st = retireSessionAtomic(deps.config.stateDir, target, { by: caller, note: `代退役：${reason}` })
        lines.push(st && st.ok ? `· 已按 session 级暂停并写退役判据（retiredAt=${st.retiredAt || '（幂等，已有）'}）` : `· 退役判据写入失败：${(st && st.error) || '?'}`)
      } catch (error) {
        lines.push(`· 退役判据写入失败：${messageOf(error)}`)
      }

      // 4) 尽力降档（拿得到句柄才降）
      try {
        const dg = downgradeRetiredSession(ctx, target)
        lines.push(dg && dg.permissionDowngraded ? '· 权限已降到 read-only' : `· 权限档没降（${(dg && dg.reason) || '?'}；只收回了协作命令）`)
      } catch (error) {
        lines.push(`· 权限档没降（${messageOf(error)}）`)
      }

      lines.push('', '· 目标会话**标题未改**（代退役不改别人标题；它若还开着，重开后才只读）。', '· 只是移出体系，不是删除：存档与墓碑都还在。')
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
  return applyCommandAliases([
    registerCommand(ctx, shared),
    initializeCommand(ctx, shared),
    handoffCommand(ctx, shared),
    retire,
    // v0.8.20：岗位级释放（只交出一个岗位，会话继续）。与 /retire 的会话级释放**分开**——
    // 以前"只想让出一个岗位"的人只能用 /retire，结果整个窗口被一起退掉。
    releaseCommand(ctx, shared),
    // v1.0（2026-10-29 用户拍板）：空岗三动作——开空岗 / 新建会话认领 / 终结空岗（只终结空岗）。
    postCommand(ctx, shared),
    newpostCommand(ctx, shared),
    unpostCommand(ctx, shared),
    // D2（2026-10-30）：主会话专用「代退役」（正规代操作，不是 force）。
    deretireCommand(ctx, shared),
  ])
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

// ③（T16a-1）：命令别名表 —— 旧命令留着能用，但回执自报废弃并指向新入口。
// 不直接删：GUI 菜单与肌肉记忆还在按旧名字点；不静默转调：那样人不知道该改用哪个新入口。
// 横幅是这次迁徙的唯一指路牌，因此同样受 T10 约束（不许写任何不存在的参数）。
const COMMAND_ALIASES = [
  { name: 'register', newEntry: 'claim', window: '注册/认领岗位', note: '三层（system/project/domain）统一走 claim 原语；账本里没有岗位就先 post 开岗。' },
  { name: 'newpost', newEntry: 'claim', window: '新建会话认领空岗', note: '先建会话再认领：create_domain_session → claim（建会话不再顺手记账）。' },
  { name: 'unpost', newEntry: 'terminate', window: '终结一个空岗', note: '终结走 terminate（只终结空岗；有人时先 release）。' },
  { name: 'retire', newEntry: 'release', window: '交出会话名下的岗位', note: '会话退役与岗位释放统一走 release；要终结空岗用 terminate。' },
  { name: 'deretire', newEntry: 'release', window: '代别人交出岗位', note: '代操作靠权限判定（system / 同项目 main），没有 force；入口同 release。' },
]

/** 给一条命令套上"已废弃"横幅：只改回执头部，不改行为。 */
export function withDeprecationNotice(definition, alias) {
  const original = definition && definition.handler
  if (typeof original !== 'function') return definition
  return {
    ...definition,
    description: '【已废弃 → ' + alias.newEntry + '】' + (definition.description || ''),
    async handler(invocation) {
      const result = await original(invocation)
      const banner =
        '⚠️ **/' + alias.name + ' 已废弃**（原用途：' + alias.window + '）——请改用 **' + alias.newEntry + '**。\n' +
        '· ' + alias.note
      if (result && typeof result === 'object' && typeof result.text === 'string') {
        return { ...result, text: banner + '\n\n' + result.text }
      }
      return result
    },
  }
}

/** 把别名横幅套到 defs 上（bridge 与测试复用同一张表）。 */
export function applyCommandAliases(defs) {
  const byName = new Map(COMMAND_ALIASES.map((alias) => [alias.name, alias]))
  return defs.map((definition) => {
    const alias = definition && byName.get(definition.name)
    return alias ? withDeprecationNotice(definition, alias) : definition
  })
}
export { COMMAND_ALIASES }
