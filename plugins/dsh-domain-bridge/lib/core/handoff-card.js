/**
 * dsh-domain-bridge — 交接卡（「换届交接瘦身」的宿主侧那一半）。
 *
 * 为什么有它（实测，不是猜）：
 *   · 换届首轮的慢与贵**全在步数**上——94~100% 的时间是模型时延（每步 8~9 秒），每一步固定
 *     30~40k token 是工具 schema 的钱；而首条 prompt 其实只有 549 字符。
 *   · 同样的交接，**有「开局只读、先别改文件」禁令的两次首轮只有 3 / 11 步**，没有禁令的那次
 *     66 步 / 585 秒 / cacheRead 6.5M。接任者一上来读 PROJECT.md（27KB）、changelog（156KB）、
 *     handoff.json（40KB，而且会过时），步数就被"读 + 消化"撑大了。
 *   · 所以：把禁令写进**固定模板**，并且让它**只读一张小卡**（≤2KB）。
 *
 * 这张卡只做三件事：说清"你是谁/接谁的行"，给 §当前状态 与 §下一步 各**最前 3 条真正没做完的**，
 * 再把四条第一轮硬规则钉在末尾。别的一律不搬。
 *
 * 落盘纪律（**只写这里**，不碰 `_registry`、不碰在任声明册、不碰 projectlog）：
 *   `<stateDir>/handoff/<flat-key>.md`   人/模型读的那一份（字节预算 ≤2048）
 *   `<stateDir>/handoff/<flat-key>.json` 同一份事实的机器读版本（给回执/排障用）
 *   `stateDir` 走与其余状态文件同一个口径（`shared.js` 的 `stateRoot()`）。
 *
 * ── 2026-11-09（v2，施工清单 A1→A5 + B1b + B2）────────────────────────────
 * 这一版修的全是"卡里给的东西是废料/是假话"这一类：
 *   A1 `sectionLines` 不再被 `###` 提前截断（子标题之后的条目原先会**静默丢失**）；
 *   A2 取法改成 `docs/archive/0.8/framework/tools/session-registry.mjs` 的 `readNextSteps` 口径：只取顶层条目、
 *      缩进子项并入父项、**跳过已完成**（`/^✅/` 或 `/^~~/` 或 `/^\[x\]/`，必须是开头匹配——
 *      49 条里 6 条"进行中"的条目内部含 `✅`，用 includes 会误杀）、纯编号递增且无子项才取尾；
 *   A3 `parseProjectMarkdown` 只增字段（`donePending` / `sectionFound`）；
 *   A4 schema 升 v2，机器读那份加 6 个字段（候选池/指针/边界/未答问题/已完成未迁走数/层作用域）；
 *   A5 新增 `collectCandidates()`：扫真实文件池（只看一层，不递归进 node_modules）；
 *   B1b 回退文案里两处假话（`_registry\handoff.json` 只在体系根有；1.0 建会话不记账）；
 *   B2 投递正文按层分两套骨架（体系/项目＝全貌版，岗位＝岗位版）。
 *
 * 失败一律**不抛**：调用方（`/handoff`、`create_domain_session`）拿到 `{ok:false, reason}`
 * 就退回老文案，并把这个 reason 如实写进回执。
 */
import fs from 'node:fs'
import path from 'node:path'

import { stateRoot } from './shared.js'

/** 整卡字节预算（按 UTF-8 字节算：中文 1 字≈3 字节）。 */
export const HANDOFF_CARD_MAX_BYTES = 2048
/** 机器读那份的自描述标签（v2）。 */
export const HANDOFF_CARD_SCHEMA = 'dsh-domain-bridge/handoff-card@2'
/**
 * v1 标签。**本模块不读旧卡**（接任者读的是 markdown，不走解析），这里保留它是为了让
 * 「机读版本要不要按 schema 分支」这件事有一个显式的对照点，而不是靠一段魔法字符串。
 */
export const HANDOFF_CARD_SCHEMA_V1 = 'dsh-domain-bridge/handoff-card@1'

/** 每条摘要的字符上限（先按字符截，最后再按整卡字节预算往下压）。 */
const MAX_ITEM_CHARS = 90
/** 压到底线：再短就没有信息量了，剩下的交给"整卡硬截断"兜底。 */
const MIN_ITEM_CHARS = 24
const ITEM_SHRINK_STEP = 5

/* ── 章节标题识别（A2 的"②-补"）─────────────────────────────────────────────
 * 现状是两个**精确前缀**常量：`STATUS_HEADING = '## 当前状态'` / `NEXT_HEADING = '## 下一步'`。
 * `sectionLines` 用 `startsWith`，所以 `## 当前状态（2026-09-11）` 这种带后缀的标题也命中（这点是对的），
 * 但**带序号前缀的就不命中**（实测：Autosystem 真实标题是 `## 六、待办（按优先级）`，
 * plugins-n-skills 是 `## 三、当前状态（2026-09-11）`）。
 *
 * 判据分四档，**精确标题永远优先**：先找标题恰好等于关键词的，再找前缀命中的，再找去掉
 * `一、` / `1.` / `(1)` 这类序号前缀后相等的，最后才退到"标题里含关键词"。
 *
 * ⚠️ 只认 **`##`（二级）**，不要认 `###` ——否则 `### 3.2 接手实测` 这种会被当成「下一步」节。
 * ⚠️ 精确优先不能省：`## 当前状态与历史` 会命中前缀档，若它出现在真正的 `## 当前状态` 之前，
 * 一刀切用 `includes` 就会抢错节。
 */
const STATUS_KEYWORDS = ['当前状态']
const NEXT_KEYWORDS = ['下一步', '待办', 'TODO', 'Next']

/** 二级标题（`## ` 后面必须跟空白；`###` 不命中）。 */
const H2_RE = /^##\s+/
/** 任意级别标题（用来判断"本节到哪结束"）。 */
const HEADING_RE = /^(#{1,6})\s+/
/** 列表条目：`- ` / `* ` / `+ ` / `1. ` / `1) `。 */
const LIST_ITEM_RE = /^\s*(?:[-*+]|\d+[.)])\s+/
/** 编号条目（用来判 `newestLast`）。 */
const NUMBERED_ITEM_RE = /^\s*(\d+)[.)]\s+/
/** 标题里的序号前缀（`六、` / `1.` / `(1)` / `1）`）——只在"精确匹配""前缀匹配"都失败后才剥。 */
const ORDINAL_PREFIX_RE = /^(?:[（(]?[一二三四五六七八九十百零\d]+[、.．)）])\s*/

const LAYER_WORDS = { system: '体系主会话', project: '项目主会话' }

/** `domain` / `project` / `system` → 中文层名（与 commands.js 的老文案保持同一套词）。 */
export function layerWordOf(layer) {
  const value = String(layer ?? '').trim().toLowerCase()
  return LAYER_WORDS[value] || '负责人'
}

/**
 * 层作用域（A4 的 `layerScope` / B2 的分骨架判据）。
 * 体系主与项目主要看**全貌**（它们要为整个项目/体系做判断）；岗位只看**自己这一摊**。
 * 来源是用户 2026-11-08 定的原则 A（「只有主会话需要了解项目全貌，岗位只需了解自己岗位的情况」）。
 */
export function layerScopeOf(layer) {
  const value = String(layer ?? '').trim().toLowerCase()
  return value === 'system' || value === 'project' ? 'full' : 'post-only'
}

function messageOf(error) {
  if (!error) return 'unknown-error'
  if (typeof error === 'string') return error
  return String(error.message || error.code || error)
}

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

function byteLengthOf(text) {
  return Buffer.byteLength(String(text ?? ''), 'utf8')
}

/** 按**字符**截断（用于摘要条目）：超了就用一个省略号收口。 */
function clipChars(text, maxChars) {
  const chars = [...String(text ?? '')]
  if (chars.length <= maxChars) return chars.join('')
  return chars.slice(0, Math.max(1, maxChars - 1)).join('') + '…'
}

/** 按**字节**截断（最后一道兜底）：逐码点累加，绝不在多字节字符中间切。 */
function truncateToBytes(text, maxBytes) {
  const value = String(text ?? '')
  if (byteLengthOf(value) <= maxBytes) return value
  let out = ''
  let used = 0
  for (const ch of value) {
    const size = byteLengthOf(ch)
    if (used + size > maxBytes) break
    out += ch
    used += size
  }
  return out
}

/** 去掉列表符号/加粗/行内代码/链接，压成一行——卡上要的是事实，不是原文档的排版。 */
function stripMarkdown(line) {
  return String(line ?? '')
    .replace(/^(?:-|\d+[.)])\s+/, '')
    .replace(/\*\*/g, '')
    .replace(/`/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/** 一行的标题级别：1..6；不是标题返回 0。 */
function headingLevelOf(line) {
  const match = HEADING_RE.exec(String(line ?? ''))
  return match ? match[1].length : 0
}

/** 去掉行首 `#` 与空白，得到标题正文。 */
function headingTitleOf(line) {
  return String(line ?? '')
    .replace(/^#{1,6}\s*/, '')
    .trim()
}

/**
 * 取某个标题之下的正文行——**只被"同级或更高级"的标题结束**（A1 的核心修正）。
 *
 * 现状是 `if (/^#{1,3}\s/.test(line)) break`，于是**遇到 `###` 就截断**。
 * 实测样本（构造）：
 * ```
 * ## 下一步 / 1. A 条 / ### 阶段一 / 2. B 条 / ## 下一个节 / 3. C 条
 * 旧输出：["", "1. A 条"]        ← B 条被 ### 提前截断
 * 新输出：["", "1. A 条", "### 阶段一", "2. B 条"]
 * ```
 * 当前体系根的两个目标节内没有 `###`，所以这个 bug 尚未暴露；**一旦有人在 §下一步 里加子标题，
 * 后面的条目会全部静默丢失**。
 *
 * 本函数按 A1 的规格保留"传入标题字符串"的形态（新测试直接断言它），内部按标题级别判结束。
 */
export function sectionLines(text, heading) {
  const lines = String(text ?? '').split(/\r?\n/)
  const start = lines.findIndex((line) => line.trim().startsWith(heading))
  if (start < 0) return []
  return bodyFrom(lines, start)
}

/** 从上标 index 那一行的下方取正文，直到同级或更高级标题。 */
function bodyFrom(lines, start) {
  const level = headingLevelOf(lines[start]) || 2
  const out = []
  for (let i = start + 1; i < lines.length; i += 1) {
    const current = headingLevelOf(lines[i])
    if (current > 0 && current <= level) break
    out.push(lines[i])
  }
  return out
}

/**
 * 找节：四档，精确标题优先（A2 的"②-补"）。
 * @returns {{index:number, keyword:string|null, kind:'exact'|'loose'|'none'}}
 *   `exact` ＝ 标题**恰好等于**关键词（`## 当前状态` / `## 下一步`）；其余命中一律 `loose` 并如实标出。
 */
function findSection(lines, keywords) {
  const heads = []
  lines.forEach((line, index) => {
    if (H2_RE.test(line)) heads.push({ index, title: headingTitleOf(line) })
  })
  if (!heads.length) return { index: -1, keyword: null, kind: 'none' }
  const passes = [
    (title, kw) => title === kw, // ① 精确（最稳，保留既有行为）
    (title, kw) => title.startsWith(kw), // ② 前缀：覆盖 `## 当前状态（2026-09-11）`
    (title, kw) => title.replace(ORDINAL_PREFIX_RE, '').trim() === kw, // ③ 剥序号前缀：`## 六、待办`
    (title, kw) => title.includes(kw), // ④ 关键词包含（最后兜底）
  ]
  for (const test of passes) {
    for (const kw of keywords) {
      const hit = heads.find((row) => test(row.title, kw))
      if (hit) {
        return { index: hit.index, keyword: kw, kind: hit.title === kw ? 'exact' : 'loose' }
      }
    }
  }
  return { index: -1, keyword: null, kind: 'none' }
}

/**
 * 已完成判据（**必须是开头匹配**）。
 * 49 条顶层条目里：`✅` 开头 3 条、`~~` 开头 3 条 ⇒ 共 6 条真已完成；
 * 而另有 6 条"进行中"的条目**内部**写着 `① 写入层 ✅ 已完成`（例如 68 号）。
 * 用 `includes('✅')` 会多杀这 6 条 —— 所以只认 `/^\[[xX]\]/`、`/^✅/`、`/^~~/`。
 */
function isDoneItem(text) {
  const t = String(text ?? '').trim()
  return /^\[[xX]\]/.test(t) || /^✅/.test(t) || /^~~/.test(t)
}

/**
 * 从一节正文里挖列表条目（照 `readNextSteps` 的口径）。
 *
 * 1. 只取**顶层条目**：这一节里出现的最小缩进就是"顶层"，更深的行是**子项**，
 *    并入父项文本、**不占名额**（实测：体系根 §下一步 的 6 个名额曾被一条的 5 个子项吃掉）。
 *    缩进但**上方没有父项**的行（节首就缩进）仍算一条，不许静默丢。
 * 2. `[x]` 开头的**子项**直接不并入（那属于已完成的事，引述它会误导）。
 * 3. 父项自己已完成 ⇒ 连同子项一起让位。
 *
 * @returns {{all:string[], open:string[], doneCount:number, numberedOnly:boolean, ascending:boolean, hasSubItems:boolean}}
 */
function mineItems(lines) {
  const rows = []
  for (const raw of lines) {
    const text = String(raw ?? '').replace(/\r$/, '')
    if (!LIST_ITEM_RE.test(text)) continue
    const numbered = NUMBERED_ITEM_RE.exec(text)
    const indent = /^[ \t]*/.exec(text)[0].replace(/\t/g, '    ').length
    const item = text.replace(LIST_ITEM_RE, '').replace(/\*\*/g, '').trim()
    if (!item) continue
    rows.push({ text: item, numbered: Boolean(numbered), n: numbered ? Number(numbered[1]) : null, indent })
  }
  if (!rows.length) {
    return { all: [], open: [], doneCount: 0, numberedOnly: false, ascending: false, hasSubItems: false }
  }
  const base = Math.min(...rows.map((row) => row.indent))
  const entries = []
  let hasSubItems = false
  for (const row of rows) {
    if (row.indent > base && entries.length) {
      hasSubItems = true
      if (!/^\[[xX]\]/.test(row.text)) entries[entries.length - 1].text += ` ${row.text}`
      continue
    }
    entries.push({ text: row.text, numbered: row.numbered, n: row.n, done: isDoneItem(row.text) })
  }
  const openEntries = entries.filter((entry) => !entry.done)
  const all = entries.map((entry) => entry.text)
  const open = openEntries.map((entry) => entry.text)
  const doneCount = entries.length - openEntries.length
  // 「编号越大越新」只在**整节纯编号 + 编号自上而下递增 + 整节无缩进子项**时才成立。
  // 漏了"无缩进子项"这个条件 ⇒ 取法会**静默翻转成取尾**（`session-registry.mjs` 注释点名过这条）。
  // 注意：判据只看**未完成的那批**（已完成的不参与，否则一条 `✅` 就能把整节判成"非纯编号"）。
  const numberedOnly = openEntries.length > 1 && openEntries.every((entry) => entry.numbered)
  const ascending =
    numberedOnly &&
    openEntries.every((entry, index, list) => index === 0 || entry.n > list[index - 1].n)
  return { all, open, doneCount, numberedOnly, ascending, hasSubItems }
}

/** 取头还是取尾：只有"纯编号 + 递增 + 无子项"才取尾（最新），其余按优先级取头。 */
function takeItems(open, meta, max) {
  const list = Array.isArray(open) ? open : []
  if (list.length <= max) return list
  const newestLast = !meta.hasSubItems && meta.numberedOnly && meta.ascending
  return newestLast ? list.slice(-max) : list.slice(0, max)
}

/**
 * 解析 PROJECT.md 的两个小节。
 *
 * @returns {{
 *   status: string[], next: string[], sectionsMissing: string[],
 *   donePending: number,
 *   sectionFound: {status:'exact'|'loose'|'none', next:'exact'|'loose'|'none'}
 * }}
 *
 * **§下一步** 用 A2 的新口径（跳过已完成、只取顶层、缩进子项并入父项、判取头/取尾）。
 * **§当前状态** 保留全部顶层条目（不跳已完成）——理由：这一节的语义就是"做到哪了"，
 * 一条"✅ 已完成（某里程碑）"本身就是交接者需要知道的事实；而且 A3 的 `donePending`
 * 只定义在 §下一步 上，没有证据要求在这里也做同样的过滤。
 * 两节都吃 A1 的修（`###` 不再截断）与"缩进子项并入父项"（子项带着细节，丢掉它反而更差）。
 *
 * 结构变了（没有这两个标题 / 标题变了 / 条目写法变了）**不抛**——只是拿不到条目，
 * 由 `sectionsMissing` 与 `sectionFound` 如实报出来，卡仍可用（身份 + 规则还在）。
 */
export function parseProjectMarkdown(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const statusSec = findSection(lines, STATUS_KEYWORDS)
  const nextSec = findSection(lines, NEXT_KEYWORDS)
  const statusMine =
    statusSec.index >= 0 ? mineItems(bodyFrom(lines, statusSec.index)) : mineItems([])
  const nextMine = nextSec.index >= 0 ? mineItems(bodyFrom(lines, nextSec.index)) : mineItems([])

  const status = statusMine.all.slice(0, 3).map(stripMarkdown).filter(Boolean)
  const next = takeItems(nextMine.open, nextMine, 3).map(stripMarkdown).filter(Boolean)
  const sectionsMissing = [...(status.length ? [] : ['当前状态']), ...(next.length ? [] : ['下一步'])]
  return {
    status,
    next,
    sectionsMissing,
    /** §下一步 里被判为已完成、却还留在列表里的条数（A3；E2/E4 那条"完成项没迁走"检查的数据源）。 */
    donePending: nextMine.doneCount,
    sectionFound: { status: statusSec.kind, next: nextSec.kind },
  }
}

/**
 * `项目:岗位` → 一个安全的文件名主干。只把 `:` 换成 `-`（Windows 文件名禁用冒号），
 * 顺手挡掉路径穿越与文件名里的非法字符；其余字符（含中文）原样保留。
 */
export function flatKeyOf(key) {
  const raw = String(key ?? '').trim() || 'unknown'
  const flat = raw
    .replace(/[:\\/]+/g, '-')
    .replace(/\.{2,}/g, '_')
    .replace(/[\u0000-\u001f<>|"?*]+/g, '_')
    .replace(/^[.\s-]+/, '')
    .slice(0, 80)
  return flat || 'handoff'
}

/** 卡的两个落盘路径（`stateDir` 与其余状态文件同一口径；拿不到 stateDir 时返回空串）。 */
export function handoffCardPaths(stateDir, key) {
  const base = stateRoot(stateDir)
  const dir = base ? path.join(base, 'handoff') : ''
  const flatKey = flatKeyOf(key)
  return {
    dir,
    flatKey,
    md: dir ? path.join(dir, `${flatKey}.md`) : '',
    json: dir ? path.join(dir, `${flatKey}.json`) : '',
  }
}

/* ── 候选文件池（A5）──────────────────────────────────────────────────────────
 * 为什么需要它：卡里只放两节的最前 3 条，接任者一旦要多看一点，就得自己猜去哪找；
 * 而"猜错文件"的代价是读一遍 40k token 的大文件。候选池把**真实存在的、一眼能看出是什么的**
 * 文件列出来（路径 + 字节 + 修改时间 + 用途分类），让接任者按需定向读，而不是整份读。
 *
 * 纪律：**只做一层 `readdir`，绝不递归**（递归会扫到 node_modules 那种上万个文件）；
 * 单文件 >2 MB 只记元数据不读内容；任何异常跳过该条，**本函数永不抛**。
 */

/** 单文件超过这个字节数就只记元数据（不探内容）。 */
const CANDIDATE_LARGE_BYTES = 2 * 1024 * 1024
/** 目录类候选的条数上限（`docs/` 与 `提案/` 各 20 个；`projectlog/` 只取最近 5 个）。 */
const CANDIDATE_DIR_LIMIT = 20
const CANDIDATE_LOG_LIMIT = 5

/** 一次 `readdir`（目录不存在 / 读不动 ⇒ 空数组，不抛）。 */
function listDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return []
  }
}

/** 单个候选条目：元数据 + 是否真的读得动（大文件不探内容）。 */
function candidateOf(file, kind) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile()) return null
    const entry = {
      path: file,
      bytes: stat.size,
      mtime: stat.mtime instanceof Date ? stat.mtime.toISOString() : null,
      kind,
      readable: true,
      contentProbed: false,
    }
    if (stat.size > CANDIDATE_LARGE_BYTES) {
      // 只记元数据：内容没探，所以不能声称"读得动"以外的任何事，也不能声称读过。
      entry.contentProbed = false
      return entry
    }
    try {
      const fd = fs.openSync(file, 'r')
      try {
        const buffer = Buffer.alloc(1)
        fs.readSync(fd, buffer, 0, 1, 0)
      } finally {
        fs.closeSync(fd)
      }
      entry.readable = true
      entry.contentProbed = true
    } catch {
      entry.readable = false
    }
    return entry
  } catch {
    return null
  }
}

/** 一组文件 → 候选条目（可读性逐条真探；坏条目丢弃）。 */
function candidatesOfFiles(files, kind) {
  const out = []
  for (const file of files) {
    const entry = candidateOf(file, kind)
    if (entry) out.push(entry)
  }
  return out
}

/** 目录里的一层 `*.md`（按 mtime 倒序取前 limit 个）。 */
function candidatesOfDir(dir, kind, limit) {
  const rows = listDir(dir)
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
    .map((entry) => path.join(dir, entry.name))
  if (limit === CANDIDATE_LOG_LIMIT) {
    const stamped = rows
      .map((file) => {
        try {
          return { file, mtime: fs.statSync(file).mtimeMs }
        } catch {
          return { file, mtime: 0 }
        }
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, limit)
      .map((row) => row.file)
    return candidatesOfFiles(stamped, kind)
  }
  const limited = limit === CANDIDATE_DIR_LIMIT ? rows.slice(0, limit) : rows
  return candidatesOfFiles(limited, kind)
}

/**
 * 扫 `<cwd>` 与 `<systemRoot>` 得到的**真实文件池**（A5）。
 *
 * ⚠️ A+C（2026-11-12）：给了 `skeleton`（`project-facts.js` 的事实）就**按它指的位置**取
 * （`PROJECT.md` / `KNOWLEDGE.md` 在骨架根、`projectlog` / `提案` 也按骨架的目录名），
 * 不再假设它们都在 `<cwd>` 根。没给 `skeleton` ⇒ 下表是逐字不变的旧行为。
 *
 * | 位置 | 取什么 | 条件 |
 * |---|---|---|
 * | `<骨架根>/PROJECT.md`（无骨架时 `<cwd>`） | 整份 | 存在才列 |
 * | `<骨架根>/KNOWLEDGE.md`（无骨架时 `<cwd>`） | 整份 | 存在才列 |
 * | `<cwd>/CHANGELOG.md` | 整份 | 存在才列（CHANGELOG 不在骨架契约内，跟着仓库走） |
 * | `<cwd>/docs/*.md` | 每个文件 | 最多 20 个 |
 * | `<骨架根>/projectlog/*.md`（无骨架时 `<cwd>`） | 最近 5 个（按 mtime） | 存在才列 |
 * | `<骨架根>/提案/*.md`（无骨架时 `<cwd>`） | 每个文件 | 最多 20 个 |
 * | `<systemRoot>/SYSTEM-OVERVIEW.md` | 整份 | `systemRoot` 配了才列 |
 * | `<systemRoot>/templates/dispatch-template.md` | 整份 | 同上 |
 *
 * `kind` ∈ `project-md` / `knowledge` / `changelog` / `doc` / `log` / `proposal` / `system` / `template`。
 * **永不抛**：拿不到 cwd 就返回 `[]`。
 */
export function collectCandidates({ cwd, systemRoot, skeleton } = {}) {
  const workdir = textOf(cwd)
  const root = textOf(systemRoot)
  // A+C（2026-11-12）：候选池的位置**听骨架的**（`project-facts.js` 给的 `skeleton`），不再假设
  // "PROJECT.md / projectlog / 提案 都在 cwd 根"。没给骨架 ⇒ 用标准名 + cwd 根，**旧行为逐字不变**。
  const sk = skeleton && typeof skeleton === 'object' ? skeleton : null
  const skeletonRoot = sk && textOf(sk.absRoot) ? textOf(sk.absRoot) : workdir
  const dirs = sk && sk.dirs && typeof sk.dirs === 'object' ? sk.dirs : {}
  const out = []
  if (workdir) {
    const direct = [
      { name: (sk && textOf(sk.projectFile)) || 'PROJECT.md', kind: 'project-md' },
      { name: (sk && textOf(sk.knowledgeFile)) || 'KNOWLEDGE.md', kind: 'knowledge' },
      { name: 'CHANGELOG.md', kind: 'changelog' },
    ]
    // 项目文件 / 知识总纲在**骨架根**下；CHANGELOG 不在骨架契约里，仍然跟着仓库走（cwd 根）。
    for (const item of direct) {
      const base = item.kind === 'changelog' ? workdir : skeletonRoot
      const entry = candidateOf(path.join(base, item.name), item.kind)
      if (entry) out.push(entry)
    }
    out.push(...candidatesOfDir(path.join(workdir, 'docs'), 'doc', CANDIDATE_DIR_LIMIT))
    out.push(...candidatesOfDir(path.join(skeletonRoot, textOf(dirs.projectlog) || 'projectlog'), 'log', CANDIDATE_LOG_LIMIT))
    out.push(...candidatesOfDir(path.join(skeletonRoot, textOf(dirs.proposals) || '提案'), 'proposal', CANDIDATE_DIR_LIMIT))
  }
  if (root) {
    const systemFile = candidateOf(path.join(root, 'SYSTEM-OVERVIEW.md'), 'system')
    if (systemFile) out.push(systemFile)
    const templateFile = candidateOf(path.join(root, 'templates', 'dispatch-template.md'), 'template')
    if (templateFile) out.push(templateFile)
  }
  return out
}

/**
 * 四条第一轮硬规则。这四条**就是**瘦身的全部机制：实测有禁令的首轮 3~11 步，没禁令的 66 步。
 * 它们同时出现在这里（卡上）与短模板（开工任务）里——两处都看得见，不靠记性。
 */
export const HANDOFF_CARD_RULES = [
  '第一轮只核身份 + 读本卡 + 回报，**不改任何文件、不开工**',
  '不要读整份 PROJECT.md / changelog / INDEX.md / handoff.json / projectlog（需要哪段再定向读）',
  '回报三行：我核到的身份 / 本卡里的下一步 / 需要人拍板的点',
  '本卡超过 24 小时就先问人，不要直接按它开工',
]

/**
 * 交接前后清单（2026-10-24，用户第 61 条待办「把交接前后流程固化成清单」）。
 *
 * 为什么钉在卡底：负责人回报时记的是**旧 lead 的 sessionId**；主会话一换届，回报会投给旧 lead
 * （离线 ⇒ 入队/不可达），新 lead 又不知道有在途任务，旧 lead 若不等退役就双主写文档。
 * 把「谁、在什么时候、把哪一步做掉」写进**接任者一定会读的那张纸**，才不会靠记性。
 * 只列动作，不复制正文；完整版在体系根 `templates\dispatch-template.md` 的「交接前后流程」节。
 */
export const HANDOFF_CARD_HANDOVER = [
  '交接前（旧 lead）：在途任务写进 PROJECT.md §当前状态；给在跑的负责人发一条 inject 告知换 lead',
  '接班第一轮（你）：核身份 → 只读本卡 → 回报三行 → 停手',
  '用户点头开工后（你）：逐个负责人发一条消息，写明你的 sessionId、「后续回报发这里」→ 核对在途产出',
  '旧 lead 退役：用户确认你的回报后，由旧窗口 `/retire`（退役不会自己发生）',
]

/**
 * 渲染整张卡（`cap` = 每条摘要的字符上限，字节预算压不动时会一轮轮往下调）。
 *
 * B2：同一张卡按层换**骨架**——标题就写着是"全貌版"还是"岗位版"，两处节名措辞也不同，
 * 让接任者一眼看出自己该看多大范围（用户原则 A）。
 * `pointers` / `boundary` 是 A4 新增的**模型口述**字段；插件自动生成时两者都是空（不给假内容）。
 */
function renderCard({
  key,
  layer,
  layerScope,
  previousSessionId,
  cwd,
  generatedAt,
  status,
  next,
  pointers,
  boundary,
  cap,
}) {
  const line = (value) => `- ${clipChars(value, cap)}`
  const full = layerScope === 'full'
  const scopeWord = full ? '全貌版（体系 / 项目整体）' : '岗位版（只看这个岗这一摊）'
  const statusTitle = full
    ? '## 现状（PROJECT.md §当前状态 最前 3 条，已截断）'
    : '## 现状（§当前状态 最前 3 条 · 只找本岗那几条，已截断）'
  const nextTitle = full
    ? '## 下一步（§下一步 最前 3 条**未完成**的，已截断）'
    : '## 下一步（§下一步 最前 3 条**未完成**的 · 其中本岗要做的，已截断）'
  const pointerLines = Array.isArray(pointers) ? pointers.filter((row) => row && textOf(row.path)) : []
  const scope = boundary && typeof boundary === 'object' ? boundary : null
  const scopeLines = []
  if (scope && textOf(scope.inScope)) scopeLines.push(`- 这个岗管什么：${clipChars(scope.inScope, cap)}`)
  if (scope && textOf(scope.outOfScope)) scopeLines.push(`- 不管什么：${clipChars(scope.outOfScope, cap)}`)

  return (
    [
      `# 交接卡 · ${key}`,
      '',
      `- 生成时间：${generatedAt}`,
      `- 在任键：${key}`,
      `- 层：${layerWordOf(layer)}`,
      `- 范围：${scopeWord}`,
      `- 上一任：${previousSessionId || '（未知）'}`,
      `- 工作目录：${cwd || '（未知）'}`,
      ...(pointerLines.length
        ? [
            '',
            '## 该看哪几个文件（按需定向读，别整份读）',
            ...pointerLines.map((row) => `- ${clipChars(row.path, cap)}${textOf(row.why) ? `：${clipChars(row.why, cap)}` : ''}`),
          ]
        : []),
      ...(scopeLines.length ? ['', '## 边界', ...scopeLines] : []),
      '',
      statusTitle,
      ...(status.length ? status.map(line) : ['- （PROJECT.md 里没有这一节，或这一节没有顶层条目）']),
      '',
      nextTitle,
      ...(next.length ? next.map(line) : ['- （PROJECT.md 里没有这一节，或这一节没有顶层条目）']),
      '',
      '## 第一轮硬规则',
      ...HANDOFF_CARD_RULES.map((rule, index) => `${index + 1}. ${rule}`),
      '',
      '## 交接清单（照做，别漏）',
      ...HANDOFF_CARD_HANDOVER.map((step, index) => `${index + 1}. ${step}`),
      '',
    ].join('\n')
  )
}

/**
 * 按整卡字节预算逐轮压摘要（先 90 字，压到 24 字；还不够就硬截断兜底）。
 *
 * v0.8.13 起硬截断**只切可变的正文**（身份/现状/下一步），不切卡底的固定部分（硬规则 + 交接清单）：
 * 那两段是"接任者必须看到的东西"，被截掉等于没写。实测真实 PROJECT.md 一版卡已到 2022/2048 B，
 * 再不保护尾部，下一条待办长一点就会把清单吃掉。
 */
function renderWithinBudget(facts) {
  let cap = MAX_ITEM_CHARS
  let markdown = renderCard({ ...facts, cap })
  while (byteLengthOf(markdown) > HANDOFF_CARD_MAX_BYTES && cap > MIN_ITEM_CHARS) {
    cap = Math.max(MIN_ITEM_CHARS, cap - ITEM_SHRINK_STEP)
    markdown = renderCard({ ...facts, cap })
  }
  const overBudget = byteLengthOf(markdown) > HANDOFF_CARD_MAX_BYTES
  if (overBudget) {
    const tailMark = '## 第一轮硬规则'
    const cut = markdown.indexOf(tailMark)
    if (cut > 0) {
      const head = markdown.slice(0, cut)
      const tail = markdown.slice(cut)
      const room = HANDOFF_CARD_MAX_BYTES - byteLengthOf(tail)
      markdown = room > 0 ? truncateToBytes(head, room) + tail : truncateToBytes(tail, HANDOFF_CARD_MAX_BYTES)
    } else {
      markdown = truncateToBytes(markdown, HANDOFF_CARD_MAX_BYTES)
    }
  }
  return { markdown, itemChars: cap, truncated: overBudget }
}

/** 落盘（md + json）。`write:false` = 只算不写（dryRun 那种"绝不产生副作用"的演练）。 */
function writeCard({ stateDir, key, markdown, card, write }) {
  const paths = handoffCardPaths(stateDir, key)
  const bytes = byteLengthOf(markdown)
  const jsonText = JSON.stringify(card, null, 2) + '\n'
  const base = { markdown, json: jsonText, path: paths.md, jsonPath: paths.json, bytes }
  if (write === false) return { ok: true, written: false, ...base }
  if (!paths.dir) return { ok: false, reason: 'state-dir-unknown', ...base }
  try {
    fs.mkdirSync(paths.dir, { recursive: true })
    fs.writeFileSync(paths.md, markdown, 'utf8')
    fs.writeFileSync(paths.json, jsonText, 'utf8')
    return { ok: true, written: true, ...base }
  } catch (error) {
    return { ok: false, reason: 'card-write-failed', error: messageOf(error), ...base }
  }
}

/** 读一份 PROJECT.md 并算出「§下一步 里已完成未迁走」的条数（读不到 ⇒ null，不假装 0）。 */
function donePendingOf(projectFile) {
  const file = textOf(projectFile)
  if (!file) return null
  try {
    const text = fs.readFileSync(file, 'utf8')
    return parseProjectMarkdown(text).donePending
  } catch {
    return null
  }
}

/**
 * 从 `PROJECT.md` 生成交接卡并落盘。
 *
 * @param {object} input
 * @param {string} input.cwd            接任者的工作目录（`projectFile` 缺省时从这里找 PROJECT.md）
 * @param {string} [input.projectFile]  显式指定 PROJECT.md 路径
 * @param {string} input.key            在任键（`项目:岗位` / `项目:system` / `项目:main`）
 * @param {string} input.layer          domain / project / system
 * @param {string} [input.previousSessionId] 上一任会话 id（写卡上，也是回报目标）
 * @param {string} [input.stateDir]     状态目录（缺省走 `stateRoot()` 的口径）
 * @param {string} [input.systemRoot]   体系根（给了才扫 SYSTEM-OVERVIEW / templates；A5）
 * @param {object} [input.boundary]     模型口述的边界（插件自动生成时为 null）
 * @param {string[]} [input.openQuestions] 模型口述的未答问题（插件自动生成时为 []）
 * @param {object[]} [input.pointers]   模型挑的指针（插件自动生成时为 []）
 * @param {number|Date} [input.now]     生成时间（测试可注入，默认 now）
 * @param {boolean} [input.write]       false = 只算不写（dryRun）
 * @returns {{ok:boolean, reason?:string, markdown?:string, json?:string, path?:string|null, bytes?:number}}
 */
export function buildHandoffCard({
  cwd,
  projectFile,
  skeleton,
  key,
  layer,
  previousSessionId,
  stateDir,
  systemRoot,
  boundary,
  openQuestions,
  pointers,
  now,
  write,
} = {}) {
  const workdir = String(cwd ?? '').trim()
  // A+C（2026-11-12）：`skeleton` 是 `project-facts.js` 算出的事实（PROJECT.md 可能在子目录里）。
  // 优先用它给的绝对路径；显式 `projectFile` 仍然最优先（脚本 / 测试照旧能指任意文件）。
  const skeletonFile = skeleton && skeleton.paths && typeof skeleton.paths === 'object' ? String(skeleton.paths.projectFile ?? '').trim() : ''
  const file = projectFile && String(projectFile).trim()
    ? String(projectFile).trim()
    : skeletonFile || (workdir ? path.join(workdir, 'PROJECT.md') : '')
  if (!file) {
    return { ok: false, reason: 'cwd-unknown', projectFile: null, markdown: '', bytes: 0, path: null, jsonPath: null }
  }

  let text = null
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    const code = error && error.code ? String(error.code) : ''
    return {
      ok: false,
      reason: code === 'ENOENT' ? 'project-file-missing' : 'project-file-unreadable',
      ...(code === 'ENOENT' ? {} : { error: messageOf(error) }),
      projectFile: file,
      markdown: '',
      bytes: 0,
      path: null,
      jsonPath: null,
    }
  }

  const parsed = parseProjectMarkdown(text)
  const generatedAt = new Date(now === undefined ? Date.now() : now).toISOString()
  const resolvedKey = String(key ?? '').trim() || 'unknown'
  const scope = layerScopeOf(layer)
  const candidates = collectCandidates({ cwd: workdir, systemRoot, skeleton })
  const rendered = renderWithinBudget({
    key: resolvedKey,
    layer,
    layerScope: scope,
    previousSessionId: previousSessionId ? String(previousSessionId) : '',
    cwd: workdir,
    generatedAt,
    status: parsed.status,
    next: parsed.next,
    pointers: Array.isArray(pointers) ? pointers : [],
    boundary: boundary && typeof boundary === 'object' ? boundary : null,
  })

  const card = {
    schema: HANDOFF_CARD_SCHEMA,
    source: 'project-md',
    generatedAt,
    key: resolvedKey,
    layer: String(layer ?? '').trim() || 'domain',
    layerWord: layerWordOf(layer),
    layerScope: scope,
    previousSessionId: previousSessionId ? String(previousSessionId) : null,
    cwd: workdir || null,
    projectFile: file,
    status: parsed.status,
    next: parsed.next,
    pointers: Array.isArray(pointers) ? pointers : [],
    boundary: boundary && typeof boundary === 'object' ? boundary : null,
    openQuestions: Array.isArray(openQuestions) ? openQuestions.map((row) => String(row)) : [],
    candidates,
    donePending: parsed.donePending,
    sectionFound: parsed.sectionFound,
    rules: HANDOFF_CARD_RULES,
    handover: HANDOFF_CARD_HANDOVER,
    sectionsMissing: parsed.sectionsMissing,
    itemChars: rendered.itemChars,
    truncated: rendered.truncated,
    bytes: byteLengthOf(rendered.markdown),
  }

  const written = writeCard({ stateDir, key: resolvedKey, markdown: rendered.markdown, card, write })
  return {
    ...written,
    status: parsed.status,
    next: parsed.next,
    sectionsMissing: parsed.sectionsMissing,
    donePending: parsed.donePending,
    sectionFound: parsed.sectionFound,
    layerScope: scope,
    candidates,
  }
}

/**
 * 用调用方给的 `brief` 当卡内容（`create_domain_session` 的 `brief` 参数走这条路）。
 * 给字符串就原样用；给对象就 JSON 化。超过字节预算就**按字节截断**（绝不在多字节字符中间切）。
 * 交接清单只进机器读那份：brief 的 markdown 归调用方，往里加内容会破坏它的字节预算。
 *
 * v2：机器读那份同样补齐 6 个新字段（`donePending` 尽量从 PROJECT.md 真算，算不到就 `null`
 * 而不是编一个 0——"没算"和"算出 0"必须分得开）。
 */
export function cardFromBrief({
  brief,
  cwd,
  projectFile,
  skeleton,
  key,
  layer,
  previousSessionId,
  stateDir,
  systemRoot,
  boundary,
  openQuestions,
  pointers,
  now,
  write,
} = {}) {
  const raw =
    typeof brief === 'string'
      ? brief.trim()
      : brief === undefined || brief === null
        ? ''
        : JSON.stringify(brief, null, 2)
  if (!raw || !raw.trim()) {
    return { ok: false, reason: 'brief-empty', markdown: '', bytes: 0, path: null, jsonPath: null }
  }

  const generatedAt = new Date(now === undefined ? Date.now() : now).toISOString()
  const resolvedKey = String(key ?? '').trim() || 'unknown'
  const workdir = String(cwd ?? '').trim()
  // A+C（2026-11-12）：骨架位置由 `project-facts.js` 给（PROJECT.md 可能在子目录），
  // 显式 `projectFile` 仍然最优先。没有骨架时退回 `<cwd>/PROJECT.md`（旧行为逐字不变）。
  const skeletonFile = skeleton && skeleton.paths && typeof skeleton.paths === 'object' ? String(skeleton.paths.projectFile ?? '').trim() : ''
  const file = projectFile && String(projectFile).trim()
    ? String(projectFile).trim()
    : skeletonFile || (workdir ? path.join(workdir, 'PROJECT.md') : '')
  const full = String(raw)
  const truncated = byteLengthOf(full) > HANDOFF_CARD_MAX_BYTES
  const markdown = truncated ? truncateToBytes(full, HANDOFF_CARD_MAX_BYTES) : full
  const card = {
    schema: HANDOFF_CARD_SCHEMA,
    source: 'brief',
    generatedAt,
    key: resolvedKey,
    layer: String(layer ?? '').trim() || 'domain',
    layerWord: layerWordOf(layer),
    layerScope: layerScopeOf(layer),
    previousSessionId: previousSessionId ? String(previousSessionId) : null,
    cwd: workdir || null,
    projectFile: file || null,
    pointers: Array.isArray(pointers) ? pointers : [],
    boundary: boundary && typeof boundary === 'object' ? boundary : null,
    openQuestions: Array.isArray(openQuestions) ? openQuestions.map((row) => String(row)) : [],
    candidates: collectCandidates({ cwd: workdir, systemRoot, skeleton }),
    donePending: donePendingOf(file),
    sectionFound: null,
    rules: HANDOFF_CARD_RULES,
    handover: HANDOFF_CARD_HANDOVER,
    truncated,
    bytes: byteLengthOf(markdown),
    markdown,
  }
  return writeCard({ stateDir, key: resolvedKey, markdown, card, write })
}

/**
 * 老文案（没有卡的时候用）。
 *
 * B1b 修掉两处**假话**（2026-11-09，实测核对）：
 *   · 旧 `:411` 让人「先读 `_registry\handoff.json`（体系交接包）」—— 那个文件**只在体系根存在**，
 *     项目根根本没有；旧代码为此还做了一次 `hasPack` 探测，再按结果分两句话。整段删掉：
 *     通用指引就够了（先 `board` 看岗位归谁，再读 `PROJECT.md` 两节）。
 *   · 旧 `:417` 写「在任身份只在注册册（registrations）里（**建会话时已写好**）」——
 *     1.0 之后建会话**不记账**（`create_domain_session` 的回执自己写着"不记账"），
 *     这句话是纯粹的假话，而且是会让人按负责人口吻行事的那种。改成「岗位归谁以 `posts.json` 为准」。
 */
function legacyHandoffTaskText({ layer, key }) {
  return (
    `（换届接任）你接手 **${key}**（${layerWordOf(layer)}）。` +
    '先看 `board` 确认这个岗位现在归谁，再读 `PROJECT.md` 的 §当前状态 / §下一步 开工。' +
    '本会话的 preset／权限档／模型已在建会话时设置好，不需要你再配；' +
    '交接**没有**写任何交接文件——岗位归谁**以 `posts.json` 为准**（`board` 查）。'
  )
}

/** 指针条数不设限（B2 的口径）：插件自动生成时给的就是 2 条，模型可以自己补更多。 */
const AUTO_POINTER_LINES = [
  '· PROJECT.md §当前状态 → 做到哪了 / 本岗手上有什么事',
  '· PROJECT.md §下一步   → 接下来做什么（已完成的会被跳过）',
]

/**
 * 接任者的第一轮开工任务文本（**固定短模板**，实例化后远低于「≤300 字」的口径；多出来的长度
 * 全是卡路径与会话 id 这两个必须给全的标识符）。
 *
 * B2：按层分两套骨架——
 *   · `system` / `project` ⇒ **全貌版**（为整个项目/体系做判断，要看全貌）；
 *   · `domain` ⇒ **岗位版**（只讲这个岗，**不许**出现"体系 / 项目全貌 / 环境"这类全景词）。
 *   依据：用户 2026-11-08 定的原则 A。**指针条数不设限、不写死**，插件自动给 2 条。
 *
 * ⚠️ 刻意的**时序中立**（沿用 `successor-text.js` 的结论）：这里**不写**"岗位此刻仍归上一任"。
 * 编排是 card → swap，swap 紧随其后；断言一个几秒后就可能失效的时序事实，会让接任者原地等一个
 * 永远不会来的确认（那种坏法是静默的：交接全绿、owner 换了、就是没人干活）。
 * 归属只从 `board` / `posts.json` 读（那句话已经由 `successorBrief` 作为首段给出，这里不重复）。
 *
 * 没卡：退回老文案，并在**开头**如实写卡为什么没生成（不藏事）。
 */
export function handoffTaskText({
  layer,
  key,
  cwd,
  cardPath,
  cardWritten,
  previousSessionId,
  cardError,
  boundary,
} = {}) {
  const resolvedKey = String(key ?? '').trim() || '（未知键）'
  const target = String(previousSessionId ?? '').trim() || '（上一任会话 id）'
  if (!cardPath) {
    return (
      `（交接卡生成失败：${cardError || 'unknown-reason'}，请只读 PROJECT.md 的 §当前状态/§下一步 各前 3 条）\n` +
      legacyHandoffTaskText({ layer, key: resolvedKey })
    )
  }
  const scope = layerScopeOf(layer)
  // 卡是不是**已经写出来**了：`/handoff` 那条路刚写完 ⇒ 默认 true；面板/向导只是"预览即将生成的路径"
  // （`cardWritten:false`）⇒ 如实说"本次交接会在同一位置生成"，别让接任者去找一个还不存在的文件。
  const cardLine =
    cardWritten === false
      ? `② **只读这两处**：${cardPath}（本卡在交接真正发起时生成，位置就是这里）`
      : `② **只读这两处**：${cardPath}`
  const dir = String(cwd ?? '').trim()
  const dirLine = dir ? `（工作目录：${dir}）` : ''
  const noBulk = '（不要读整份 PROJECT.md / changelog / INDEX.md / handoff.json / projectlog——需要哪一段再定向读）'
  const sendLine = `③ 用 \`send target=${target}\` 回报三行：`

  if (scope === 'full') {
    return (
      `你接手了 ${resolvedKey}（${layerWordOf(layer)}）。本轮只做四件事，做完停手：` +
      '① **先只读 §当前状态 与 §下一步**：这两节就够判断"做到哪了 / 接下来做什么"。' +
      `${cardLine}${dirLine}；${noBulk}；` +
      `${sendLine}我核到的身份 / 本卡里的下一步 / 需要人拍板的点；` +
      '④ **本轮不改任何文件、不开工**，等指示后再动。'
    )
  }
  const inScope = boundary && typeof boundary === 'object' ? String(boundary.inScope ?? '').trim() : ''
  const outScope = boundary && typeof boundary === 'object' ? String(boundary.outOfScope ?? '').trim() : ''
  return (
    `你接手了 ${resolvedKey}（负责人）。本轮只做四件事，做完停手：` +
    `① 先弄清**这个岗**管什么：${inScope || '（交接时没写边界，从 PROJECT.md §当前状态 里本岗那几条看）'}` +
    `${outScope ? `；不管：${outScope}` : ''}；` +
    `${cardLine}${dirLine}，只看本岗那几条；${noBulk}；` +
    `${sendLine}我核到的身份 / 本岗手头这件事 / 需要人拍板的点；` +
    '④ **本轮不改任何文件、不开工**，等指示后再动。'
  )
}

/** 插件自动生成的 2 条指针（导出给测试与排障用；渲染时不重复进 md，md 的"现状/下一步"就是它）。 */
export const HANDOFF_AUTO_POINTERS = AUTO_POINTER_LINES
