/**
 * dsh-domain-bridge — 退役判据（D3）＋ 命令闸 / 工具闸的唯一实现。
 *
 * 为什么要有这个模块（2026-10-28，用户拍板「退役 ＝ 真脱离体系」）：
 * 退役以前和普通暂停共用 `paused` 字段（都在同一条 session 状态记录里），事后分不出来；
 * 而且「退役」只是一个记录状态，退役者照样能敲命令、照样能调写工具 —— 那就不叫脱离体系。
 *
 * 本模块只做两件事：
 *   ① 判据：`isRetired(stateDir, sessionId)` —— 记录里有 `retiredAt` 且没被 `retiredClearedAt` 解除过。
 *   ② 两道闸：命令侧 `commandRetireGate()`、工具侧 `toolRetireGate()`，共用一个判据、一份文案。
 *
 * 边界（写在这里，免得以后有人以为它是安全边界）：
 *   · 这是**插件介导路径**的闸：命令（宿主 slash command / 菜单路由）与工具（ctx.tools）两个收口。
 *     人自己点开窗口、宿主自己 resume、别的插件直接调服务，都拦不住 —— 那正是「人工手动唤起」。
 *   · 判据拿不到身份（或 stateDir 未配置）时**放行 + warn**：宁可漏拦一个，也不许把所有人锁死。
 *   · 写入（写 `retiredAt` / 写解除审计）走 `session-records.js` 的 `writeDomainStateAtomic()`
 *     （同一把锁、同一份原子写；该模块 2.0 从 pause.js 切片搬出，文件格式不变）。
 *     本模块**只读**，不写任何文件。
 *
 * 依赖刻意压到最低：只依赖 shared.js 的路径函数，不 import session-records.js / tools.js
 * （tools.js 要 import 本模块做工具闸；session-records.js 也 import shared.js —— 再互相 import 就成环了）。
 */

import fs from 'node:fs'
import { stateFileFor, SCOPE_SESSION } from './shared.js'

/** 退役后**只读形态**仍放行的命令形状表（显式表，不用「没参数就放行」这种含糊判据）。 */
export const READONLY_COMMAND_SHAPES = {
  // 裸 `/register` ＝ 列当前身份与可选项（handle 里 `tokens.length === 0` 那条分支）。
  register: (argv) => argv.length === 0,
  // `/initialize check` ＝ 只报告不写盘；裸 `/initialize` 会建骨架，**不是**只读。
  initialize: (argv) => argv.length === 1 && String(argv[0]).toLowerCase() === 'check',
  // `/handoff wizard` 只回一个本地页面地址，不建会话；其余形态都会建会话/改账。
  handoff: (argv) => argv.length === 1 && String(argv[0]).toLowerCase() === 'wizard',
  // `/retire` 自身幂等：退役者再退役一次只回「你已经退役」，不报错（handler 里判 alreadyRetired）。
  retire: () => true,
  // 裸 `/release` ＝ 列出我持有的岗位；带参数才会删在任声明。
  release: (argv) => argv.length === 0,
  // 2.0（T16 收尾）：`/pause` `/resume` `/pause-all` 三条命令在 1.0 已不存在（`buildCommandDefs` 只有 9 条），
  // 所以这里不再给它们留"只读形态"——留着的效果是"永远用不到的豁免"，比没有更容易误导。
}

/** 退役后仍放行的**只读**工具（白名单；不在表里的一律按写工具拒）。 */
export const READONLY_TOOL_NAMES = [
  // 2.0（T16 收尾）：工具面收敛到 11 个后，`list_domain_owners` / `list_domain_sessions` /
  // `list_domain_queue` 都已下线；退役者真正还能用的只读工具只剩 `list_models`
  // （`board` / `send` 由下面的 MESSAGING_TOOL_NAMES 放行）。
  'list_models',
]

/**
 * v1.0（T9）：「退役不必闭麦」——**通讯面与告示板永远放行**。
 *
 * 1.0 里「退役」＝交出岗位，会话本身仍然存在、仍然要能干活（收消息、发消息、看告示板）。
 * 所以这道闸只拦**治理动作**（开岗/认领/交接/退役/终结），不再拦通讯。
 */
// 1.0（T16a-1）：能用的只有 `send` 与 `board`（`who`/`withdraw_domain_message`/`list_domain_queue` 已随工具面收敛下线）。
export const MESSAGING_TOOL_NAMES = ['send', 'board']

/**
 * 退役者**可以自己重新入体**的工具（2026-11-11 用户拍板「退役可逆」）。
 *
 * 只放 `claim`：它既是「认领一个空岗」，也是退役者回到体系的**唯一通道**。
 * 认领成功后由工具层（`tools-v2.js` 的 claim handler）写 `retiredClearedAt` 解除退役。
 *
 * 为什么不直接加进 `READONLY_TOOL_NAMES`：那张表是"只读查询"，`claim` 是写操作，
 * 混在一起会让下一个读代码的人以为"claim 只读"。语义分表，判据可以合并。
 * 为什么不把 `post` / `handoff` 也放进来：那会让退役者重新拿到**治理权**，
 * 而用户要的是"能回来干活"，不是"能绕开退役这把闸"。回来之后有了岗位，
 * 权限自然按新岗位算，那时闸也已经不再拦它了。
 */
export const REENTRY_TOOL_NAMES = ['claim']

/** 退役者可以执行的**回归通道**命令（与 `REENTRY_TOOL_NAMES` 同一口径，只是命令面）。 */
export const REENTRY_COMMAND_NAMES = ['claim']

/** 把一行命令原文切成 argv（与 commands.js 的 `words()` 同口径：空白分隔、不解释引号）。 */
export function splitArgv(rawInput) {
  return String(rawInput ?? '')
    .split(/\s+/)
    .filter(Boolean)
}

/**
 * 读一条 session 状态记录（**只读、永不抛**）。
 *
 * 刻意不复用 `loadDomainState()`：那一个在 session-records.js 里，而它 → fsx.js → tools.js → 本模块，
 * 互相 import 会成环。这里只需要 6 个退役字段，代价是多读一次 JSON —— 换来的是没有环。
 * 字段形状与 `normalizeDomainState()` 保持同名（那边是本模块的写入口径）。
 */
export function readSessionRecord(stateDir, sessionId) {
  const out = { ok: false, file: null, existed: false, record: null, error: null }
  const key = String(sessionId ?? '').trim()
  if (!key) return { ...out, error: 'empty-session-id' }
  let file
  try {
    file = stateFileFor(stateDir, key, SCOPE_SESSION)
  } catch (error) {
    return { ...out, error: error?.message || String(error) }
  }
  out.file = file
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return out
    return { ...out, error: error?.message || String(error) }
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...out, existed: true, error: 'not-an-object' }
    }
    out.ok = true
    out.existed = true
    out.record = {
      retiredAt: typeof parsed.retiredAt === 'string' && parsed.retiredAt ? parsed.retiredAt : null,
      retiredBy: typeof parsed.retiredBy === 'string' && parsed.retiredBy ? parsed.retiredBy : null,
      retireNote: typeof parsed.retireNote === 'string' ? parsed.retireNote : null,
      retiredClearedAt: typeof parsed.retiredClearedAt === 'string' && parsed.retiredClearedAt ? parsed.retiredClearedAt : null,
      retiredClearedBy: typeof parsed.retiredClearedBy === 'string' && parsed.retiredClearedBy ? parsed.retiredClearedBy : null,
      retiredClearedNote: typeof parsed.retiredClearedNote === 'string' ? parsed.retiredClearedNote : null,
    }
    return out
  } catch (error) {
    return { ...out, existed: true, error: error?.message || String(error) }
  }
}

/**
 * 判据：这个会话**现在**还是退役状态吗？
 *
 * `retiredAt` 有值 ＝ 退过役；`retiredClearedAt` 有值 ＝ 已经被人显式解除。
 * 解除**不擦** `retiredAt`（历史保留），所以判「生效中」必须两个字段一起看。
 * 读不到 / 读不懂 ⇒ `false`（拿不到判据就不锁人；调用方要 warn 就自己看 `readSessionRecord().error`）。
 */
export function isRetired(stateDir, sessionId) {
  return retiredStateOf(readSessionRecord(stateDir, sessionId)).retired
}

/** `retiredAt` / `retiredClearedAt` → 生效中的退役事实（readSessionRecord 的纯函数投影）。 */
export function retiredStateOf(read) {
  const record = read && read.record ? read.record : null
  const retiredAt = record?.retiredAt ?? null
  const clearedAt = record?.retiredClearedAt ?? null
  return {
    retired: Boolean(retiredAt) && !clearedAt,
    retiredAt,
    retiredBy: record?.retiredBy ?? null,
    retireNote: record?.retireNote ?? null,
    retiredClearedAt: clearedAt,
    retiredClearedBy: record?.retiredClearedBy ?? null,
    retiredClearedNote: record?.retiredClearedNote ?? null,
  }
}

/**
 * 解除退役的标准姿势文案（2026-11-11 用户拍板「退役可逆」改口径）：
 * **再认领一个空岗就自动回来** —— 不需要第二个人批准，也不需要调任何"恢复"工具。
 *
 * 旧文案让退役者去找 `set_domain_state(..., clearRetired:true)`，那个工具在 1.0 已经下线
 * （`shared/text.js` 里明写"不在了"）⇒ 等于把人指向一个不存在的出口。
 * 参数不再使用，保留形参只是为了不改调用点。
 */
export function clearRetiredHowTo() {
  return (
    '再认领一个空岗就自动回到体系：`/claim <项目:岗位>`（不知道有哪些空岗就裸跑 `/claim` 列出来），' +
    '或在面板上点那个空岗的「认领」图标。认领成功后退役标记由系统自动清掉，不需要别人批准。'
  )
}

/** 退役者再敲 `/retire` 时的幂等回执（不是错误）。 */
export const ALREADY_RETIRED_TEXT =
  '你已经退役（脱离协作体系），这条命令是幂等的：不会再改任何账。' +
  '要回来，再认领一个空岗就行（`/claim`）——退役不是禁令，只表示你当前没有岗位。'

const RETIRED_COMMAND_REFUSAL =
  '你已退役（脱离协作体系），这条治理命令不再执行。要回来：再认领一个空岗（`/claim`）。'

/**
 * 命令闸：退役者只放行 `READONLY_COMMAND_SHAPES` 里的只读形态。
 *
 * @param {object} input
 * @param {string} input.name      命令名（register / retire / …）
 * @param {*}      input.rawInput  命令原文（宿主给的那一整行）
 * @param {string|null} input.sessionId 调用者会话 id（拿不到 ⇒ 放行 + warn）
 * @param {string|null} input.stateDir  状态目录（未配置 ⇒ 放行 + warn）
 * @returns {{allow:true,retired:false,warn?:string,reason?:string}|{allow:false,retired:true,reason:string,text:string}}
 */
export function commandRetireGate({ name, rawInput, sessionId, stateDir } = {}) {
  const argv = splitArgv(rawInput)
  const key = String(sessionId ?? '').trim()
  if (!key) {
    return { allow: true, retired: false, warn: `退役判据：${name} 拿不到调用者会话 id ⇒ 放行（不因判据缺失锁人）。` }
  }
  const read = readSessionRecord(stateDir, key)
  if (!read.ok && read.error) {
    return { allow: true, retired: false, warn: `退役判据读不到（${key}：${read.error}）⇒ 放行并如实告警。` }
  }
  const state = retiredStateOf(read)
  if (!state.retired) return { allow: true, retired: false }

  const command = String(name ?? '')
  if (command === 'retire') return { allow: true, retired: true, reason: 'already-retired', text: ALREADY_RETIRED_TEXT }
  /* 2026-11-11（用户拍板「退役可逆」）：`/claim` 是退役者回到体系的通道，放行。
     这里原本是 `command === 'resume'` 的 `retired-self-clear` 拒绝分支 —— 那条是**死代码**
     （`/resume` 在 1.0 里根本不存在，`buildCommandDefs` 没有它），留着只会让人以为
     还有一条"自己解除会被拒"的路径需要维护。整段删除。 */
  if (REENTRY_COMMAND_NAMES.includes(command)) return { allow: true, retired: true, reentry: true }
  const shape = READONLY_COMMAND_SHAPES[command]
  const readonly = typeof shape === 'function' && shape(argv) === true
  if (readonly) return { allow: true, retired: true }
  return { allow: false, retired: true, reason: 'retired-write-command', text: RETIRED_COMMAND_REFUSAL }
}

/**
 * 工具闸：退役者只放行 `READONLY_TOOL_NAMES`（查询），写工具一律拒。
 *
 * @param {object} input
 * @param {string} input.name      工具名
 * @param {string|null} input.sessionId 调用者会话 id（`exec.agent.id`）
 * @param {string|null} input.stateDir  状态目录
 * @returns {{allow:true,retired:false,warn?:string}|{allow:false,retired:true,reason:string,text:string}}
 */
export function toolRetireGate({ name, sessionId, stateDir } = {}) {
  const key = String(sessionId ?? '').trim()
  if (!key) {
    return { allow: true, retired: false, warn: `退役判据：${name} 拿不到调用者会话 id ⇒ 放行（不因判据缺失锁人）。` }
  }
  const read = readSessionRecord(stateDir, key)
  if (!read.ok && read.error) {
    return { allow: true, retired: false, warn: `退役判据读不到（${key}：${read.error}）⇒ 放行并如实告警。` }
  }
  if (!retiredStateOf(read).retired) return { allow: true, retired: false }
  if (READONLY_TOOL_NAMES.includes(String(name ?? ''))) return { allow: true, retired: true }
  // 2026-11-11（用户拍板「退役可逆」）：`claim` 是退役者回来的通道，放行；
  // 认领成功后由 `tools-v2.js` 的 claim handler 写 `retiredClearedAt` 解除退役。
  if (REENTRY_TOOL_NAMES.includes(String(name ?? ''))) return { allow: true, retired: true, reentry: true }
  // T9：通讯面与告示板对退役者始终开放（退役≠闭麦）。
  if (MESSAGING_TOOL_NAMES.includes(String(name ?? ''))) return { allow: true, retired: true, comms: true }
  return {
    allow: false,
    retired: true,
    reason: 'retired-write-tool',
    text:
      `你已退役（脱离协作体系），「${name}」是治理写操作，不再执行。` +
      `要回来：${clearRetiredHowTo()}`,
  }
}
