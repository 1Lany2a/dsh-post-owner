/**
 * project-materials.js — 项目材料（PROJECT.md / changelog）的**唯一规则来源**。
 *
 * 2026-11-28（B6 补齐）：本文件把三件原本各写一套的事收口到一处：
 *   ① PROJECT.md 的三节骨架（项目共同目标 / 项目约束 / 跨岗事项）——
 *      新建项目（`post-fields.js` 的 createProjectWithMaterials）与
 *      `/project fill` 补全（`bootstrap.js` 的 templateFirstBuild → projectSkeleton）**必须同源**，
 *      否则"新建出来的"和"补全出来的"会慢慢长成两种形状；
 *   ② 项目变更记录（`changelog/` 目录 + 单条 Markdown 模板）的规则；
 *   ③ 「这份 PROJECT.md 是空骨架 / 有正文 / 缺失」的判定——前端要靠它区分
 *      「缺失」和「只有骨架、待维护」这两种**完全不同**的反馈。
 *
 * 口径依据：`docs/archive/2026-11/B6-project-and-material-ownership.md` 第 61–125 行。
 *
 * 纯函数 + 只读：不写盘、不碰账本、零宿主调用。
 */
import fs from 'node:fs'
import path from 'node:path'

import { textOf } from './shared.js'

/** PROJECT.md 的三个**现行**章节（顺序即写入顺序）。 */
export const PROJECT_SECTIONS = Object.freeze(['项目共同目标', '项目约束', '跨岗事项'])

/**
 * 旧章节：仍被旧「自动出卡」读取（`core/handoff-card.js` 走 current-status/next-step）。
 * 新骨架里**同时**写这两节，是为了让新建项目同时满足两条已有读取路径——
 * 不是要人维护两份状态。旧文件只有这两节、没有三节时，读侧也必须认。
 */
export const PROJECT_LEGACY_SECTIONS = Object.freeze(['当前状态', '下一步'])

/** 允许的章节别名（旧文件里常见的简写）。读侧兼容，写侧只写正式名。 */
export const PROJECT_SECTION_ALIASES = Object.freeze({
  项目共同目标: ['项目共同目标', '共同目标'],
  项目约束: ['项目约束', '约束'],
  跨岗事项: ['跨岗事项'],
})

/* ------------------------------------------------------------------ 阶段目标 */

/**
 * 「项目共同目标」下的**阶段**子节标题（`###`）。
 *
 * 为什么用 `###` 而不是新开一个 `##` 章节：B6 定的三节骨架不能动，旧的自动出卡和
 * `post-context` 都按 `##` 读；阶段目标是**目标这一节内部的细分**，用三级标题天然不干扰
 * 现有读取路径（`splitSections` 只认 `##`，`splitProjectSections` 同理）。
 */
export const PHASE_SECTION_TITLE = '当前阶段目标'

/** 阶段条目的四个必需字段（顺序即写入顺序；导入时只认这几个键）。 */
export const PHASE_FIELDS = Object.freeze([
  { key: 'expected', label: '预期结果' },
  { key: 'owner', label: '负责岗' },
  { key: 'acceptance', label: '验收依据' },
  { key: 'status', label: '状态' },
])

/**
 * 状态允许值（只收这几种；别的值原样保留但标 `valid:false`，不偷偷改）。
 *
 * 「待验收」是 2026-11-29 复核要求补的：执行完成 ≠ 验收通过，两者必须能分开表达——
 * 否则「已完成」到底指执行完了还是验收过了，谁也说不清。
 */
export const PHASE_STATUSES = Object.freeze(['未开始', '进行中', '待验收', '已完成', '已搁置'])

/**
 * 一条阶段目标的 Markdown 块（**固定形状**，读侧按同一形状解析）：
 *
 * ```
 * ### 阶段目标：<标题>
 * - 预期结果：…
 * - 负责岗：…
 * - 验收依据：…
 * - 状态：进行中
 * ```
 */
export function phaseBlockText(phase = {}) {
  const title = bodyOf(phase.title).replace(/\n+/g, ' ').trim() || '（阶段标题）'
  const lines = [`### ${PHASE_SECTION_TITLE}：${title}`]
  for (const field of PHASE_FIELDS) {
    const value = bodyOf(phase[field.key]).replace(/\n+/g, ' ').trim() || '（待填）'
    lines.push(`- ${field.label}：${value}`)
  }
  return lines.join('\n')
}

/** 多阶段拼成一段（阶段之间空一行）。 */
export function phasesBlockText(phases) {
  const list = Array.isArray(phases) ? phases.filter(Boolean) : []
  return list.map((p) => phaseBlockText(p)).join('\n\n')
}

const PHASE_HEADING = /^###\s+当前阶段目标\s*[：:]\s*(.*)$/
const PHASE_FIELD = /^[-*]\s*([^：:]+)[：:]\s*(.*)$/

function phaseBlocksOf(lines) {
  const blocks = []
  let fence = ''
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim()
    const marker = /^(`{3,}|~{3,})(.*)$/.exec(line)
    if (fence) {
      if (marker?.[1].startsWith(fence) && !marker[2].trim()) fence = ''
      continue
    }
    if (marker) {
      fence = marker[1]
      continue
    }
    const heading = PHASE_HEADING.exec(line)
    if (!heading) continue

    let end = index + 1
    while (end < lines.length && (!lines[end].trim() || PHASE_FIELD.test(lines[end].trim()))) end += 1
    while (end > index + 1 && !lines[end - 1].trim()) end -= 1
    blocks.push({ start: index, end, title: heading[1].trim() })
    index = end - 1
  }
  return blocks
}

/** Carry over stages the caller omitted from a shared-goal edit. */
export function preserveProjectPhases(previousGoal, proposedGoal) {
  const previous = previousGoal.split(/\r?\n/)
  const submitted = new Set(phaseBlocksOf(proposedGoal.split(/\r?\n/)).map(({ title }) => title))
  const omitted = phaseBlocksOf(previous)
    .filter(({ title }) => !submitted.has(title))
    .map(({ start, end }) => previous.slice(start, end).join('\n'))
  if (!omitted.length) return proposedGoal
  return [proposedGoal.trimEnd(), ...omitted].join('\n\n')
}

/**
 * 解析「项目共同目标」一节里的全部阶段目标。
 *
 * 容错口径（读侧**只读不修**）：
 *   · 没有 `### 当前阶段目标：` 开头的块 ⇒ `[]`（不是错误：老项目本来就没有）；
 *   · 缺某个字段 ⇒ 该字段为空串并记进 `missing`；
 *   · 状态不在允许值里 ⇒ 原样保留，`statusValid:false`。
 *
 * @param {string} goalBody 「项目共同目标」这一节的正文
 * @returns {Array<{title,expected,owner,acceptance,status,statusValid,missing:number,line:number}>}
 */
export function parsePhases(goalBody) {
  const lines = String(goalBody ?? '').split(/\r?\n/)
  return phaseBlocksOf(lines).map(({ start, end, title }) => {
    const phase = { title, expected: '', owner: '', acceptance: '', status: '', line: start + 1 }
    for (const line of lines.slice(start + 1, end)) {
      const field = PHASE_FIELD.exec(line.trim())
      if (!field) continue
      const hit = PHASE_FIELDS.find(({ label }) => label === field[1].trim())
      if (hit && !phase[hit.key] && field[2].trim() !== '（待填）') phase[hit.key] = field[2].trim()
    }
    const missing = PHASE_FIELDS.filter(({ key }) => !phase[key]).length
    const statusValid = !phase.status || PHASE_STATUSES.includes(phase.status)
    return { ...phase, statusValid, missing }
  })
}

/** Replace the structured stage blocks while retaining the rest of the goal section. */
export function splicePhases(goalBody, phases) {
  const text = String(goalBody ?? '').replace(/\r\n/g, '\n')
  const lines = text.split('\n')
  const blocks = phaseBlocksOf(lines)
  const replacement = phasesBlockText(phases)
  if (!blocks.length) {
    if (!replacement) return text
    const separator = !text || text.endsWith('\n\n') ? '' : text.endsWith('\n') ? '\n' : '\n\n'
    return text + separator + replacement + '\n'
  }

  const first = blocks[0].start
  for (const { start, end } of blocks.reverse()) {
    const inserted = start === first && replacement ? replacement.split('\n') : []
    lines.splice(start, end - start, ...inserted)
  }
  return lines.join('\n')
}

/** 模板候选名（与既有 `templates/` 约定一致，顺序固定）。 */
export const PROJECT_TEMPLATE_CANDIDATES = Object.freeze([
  'PROJECT-模板.md',
  'PROJECT.md',
  'PROJECT.template.md',
])

/** 项目变更记录目录名（项目根或骨架根下）。 */
export const CHANGELOG_DIR = 'changelog'

/** 随插件分发的变更记录模板文件名。 */
export const CHANGELOG_TEMPLATE_FILE = 'CHANGELOG-模板.md'

/**
 * 把任意输入归一成一段「可写进正文」的文本：
 * 空白 ⇒ 空串；保留换行与前导缩进；去掉首尾空行。
 */
function bodyOf(value) {
  const raw = String(value == null ? '' : value).replace(/\r\n/g, '\n')
  return raw.replace(/^\s*\n+/, '').replace(/\s+$/, '')
}

/** 一个章节的正文，或 `'(empty)'`（读侧把它显示成"明确暂无"，与"没写这一节"区分）。 */
function sectionBody(value) {
  const body = bodyOf(value)
  return body || '(empty)'
}

/**
 * PROJECT.md 的最小骨架（**新建与补全共用这一份**）。
 *
 * 三节用现行口径；同时保留「当前状态 / 下一步」两节给旧自动出卡读。
 * `name` 只用于标题；所有正文允许为空（空就写 `(empty)`，读侧会显示"待维护"）。
 *
 * @param {{name:string, goal?:string, constraints?:string, crossPost?:string, brief?:string}} input
 */
export function projectSkeletonText(input = {}) {
  const name = textOf(input.name) || '(未命名项目)'
  const brief = bodyOf(input.brief)
  const crossPost = bodyOf(input.crossPost) || (brief
    ? `主岗就任后，请根据下列需求补齐空白的岗位职责、项目共同目标、本岗长期目标和短期任务。保留已经填写的内容。\n\n${brief}`
    : '(empty)')
  return [
    `# ${name}`,
    '',
    '> 唯一写者：本项目主会话。',
    '',
    `## ${PROJECT_SECTIONS[0]}`,
    '',
    sectionBody(input.goal),
    '',
    `## ${PROJECT_SECTIONS[1]}`,
    '',
    sectionBody(input.constraints),
    '',
    `## ${PROJECT_SECTIONS[2]}`,
    '',
    crossPost,
    '',
    `## ${PROJECT_LEGACY_SECTIONS[0]}`,
    '',
    '- （做到哪了、卡在哪；一条一行。旧自动出卡读这一节，保留兼容）',
    '',
    `## ${PROJECT_LEGACY_SECTIONS[1]}`,
    '',
    '- （接下来做什么。旧自动出卡读这一节，保留兼容）',
    '',
    '## 已知坑',
    '',
  ].join('\n')
}

/**
 * 三节**全空**的骨架（`/project fill` 在模板缺失时用的就是它）。
 * 与新建的区别只在没有用户填的内容——骨架形状完全相同。
 */
export function emptyProjectSkeletonText(name) {
  return projectSkeletonText({ name })
}

/** 把正文切成 `## 标题 → 正文` 的映射（标题去空白；同名取第一次出现）。 */
export function splitProjectSections(text) {
  const out = new Map()
  const src = String(text == null ? '' : text).replace(/\r\n/g, '\n')
  const lines = src.split('\n')
  let current = null
  let buf = []
  const flush = () => {
    if (current && !out.has(current)) out.set(current, buf.join('\n').trim())
  }
  for (const line of lines) {
    const m = /^##\s+(.+?)\s*$/.exec(line)
    if (m) {
      flush()
      current = m[1].trim()
      buf = []
    } else if (current) {
      buf.push(line)
    }
  }
  flush()
  return out
}

/** 取某个逻辑章节的正文（按别名顺序找；找不到返回 ''）。 */
export function sectionOf(sections, canonical) {
  const aliases = PROJECT_SECTION_ALIASES[canonical] || [canonical]
  for (const alias of aliases) {
    if (sections.has(alias)) return sections.get(alias)
  }
  return ''
}

/** 正文是否"实质为空"：没有 `##` 标题，或所有章节都只有占位符/空白。 */
function isPlaceholderBody(body) {
  const t = String(body || '').trim()
  if (!t) return true
  /* 骨架里的占位写法：`- （…）`、`(empty)`、`(未填写)` */
  const lines = t.split('\n').map((l) => l.trim()).filter(Boolean)
  if (!lines.length) return true
  return lines.every((l) =>
    /^[-*]\s*[（(].*[）)]$/.test(l) ||
    /^[（(].*[）)]$/.test(l) ||
    /^\((empty|未填写|待补全)\)$/i.test(l) ||
    /^##\s/.test(l)
  )
}

/**
 * 判定一份 PROJECT.md 的状态（前端要靠它区分反馈）：
 *   · `missing`      —— 文件不存在（真的没有）；
 *   · `skeleton`     —— 存在，但三节全是占位符 ⇒ **只有骨架、待维护**（不是缺失）；
 *   · `partial`      —— 有正文，但不是每一节都有 ⇒ 部分待维护；
 *   · `filled`       —— 三节都有实质正文；
 *   · `legacy`       —— 只有旧两节（当前状态/下一步），没有现行三节 ⇒ 旧格式，可读但需迁移。
 *
 * @returns {{state:string, sections:Array<{name:string,filled:boolean}>, pendingSections:string[], note:string}}
 */
export function inspectProjectText(text) {
  const sections = splitProjectSections(text)
  const detail = PROJECT_SECTIONS.map((name) => {
    const body = sectionOf(sections, name)
    return { name, filled: !isPlaceholderBody(body) }
  })
  const filledCount = detail.filter((d) => d.filled).length
  const pendingSections = detail.filter((d) => !d.filled).map((d) => d.name)
  const hasLegacy = PROJECT_LEGACY_SECTIONS.some((n) => sections.has(n))
  const hasCurrent = PROJECT_SECTIONS.some((n) => sections.has(n))

  let state = 'filled'
  if (!hasCurrent && hasLegacy) state = 'legacy'
  else if (filledCount === 0) state = 'skeleton'
  else if (filledCount < detail.length) state = 'partial'

  const noteMap = {
    filled: '三节正文齐全',
    partial: `待维护：${pendingSections.join('、')}`,
    skeleton: '只有空骨架，正文待项目主维护',
    legacy: '旧格式（只有「当前状态 / 下一步」），可读但建议迁到现行三节',
  }
  return { state, sections: detail, pendingSections, note: noteMap[state] }
}

/**
 * 读一份**已确认位置**的 PROJECT.md 并判定状态。路径由调用方给出（账本确认的绝对路径）。
 * 只读：不可读按 `unreadable` 如实回报，不伪装成 missing。
 */
export function inspectProjectFile(absPath) {
  const file = textOf(absPath)
  if (!file) return { ok: false, state: 'uncertain', note: '没有确认到 PROJECT.md 的位置' }
  let text = ''
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return { ok: true, state: 'missing', path: file, note: 'PROJECT.md 不存在' }
    }
    return { ok: false, path: file, state: 'unreadable', note: `PROJECT.md 读不动：${error && error.message ? error.message : String(error)}` }
  }
  const info = inspectProjectText(text)
  return { ok: true, path: file, ...info }
}

/**
 * 单条项目变更记录的正文（内部形状函数，供模板与写入端共用）。
 *
 * 注意：**它不是模板的"作者规则"来源**。规则与模板正文的唯一来源是
 * `templates/CHANGELOG-模板.md`（随插件分发）与下面的 `changelogTemplateText()`，
 * 两者必须逐字一致（`test/changelog-template.test.mjs` 机械比对）。
 */
export function changelogEntryText(input = {}) {
  const date = textOf(input.date) || new Date().toISOString().slice(0, 10)
  const title = textOf(input.title) || '（变更标题）'
  return [
    `# ${date} · ${title}`,
    '',
    '## 变更内容',
    bodyOf(input.change) || '（改了什么：改了哪些文件 / 行为，一条一行）',
    '',
    '## 变更理由',
    bodyOf(input.reason) || '（为什么改：解决什么问题，不这么改会怎样）',
    '',
    '## 依据与验证',
    bodyOf(input.evidence) || '（依据：需求 / 设计文档 / 缺陷编号；验证：测试命令、报告路径、截图）',
    '',
    '## 成品位置',
    bodyOf(input.artifacts) || '（成品在哪：文件路径、候选目录、提交号）',
    '',
  ].join('\n')
}

/**
 * 变更记录模板（**真实来源之一**：`/project fill` 与新建项目都发这一份）。
 *
 * 2026-11-29（第一阶段复核）：作者规则改写在这里 + `templates/CHANGELOG-模板.md` 两处。
 * 上一版这两处都还写着「真实内容由该项目负责人写」——而实际的受控入口是 `changelog_write`，
 * 规则写错会让会话以为要自己拼路径。两处必须逐字一致，由测试机械比对，不靠人记。
 */
export function changelogTemplateText() {
  return [
    '# 项目变更记录模板',
    '',
    '> 用法：每次变更单独建一份 Markdown 放进项目的 `changelog/` 目录，文件名建议',
    '> `YYYY-MM-DD-简述.md`。**一条记录一件事**，不要合并成流水账。',
    '>',
    '> 四条必须写清：改了什么、为什么改、依据或验证证据、成品在哪。',
    '> 只有规则和模板由插件提供，**记录由在岗会话在交付前调用 `changelog_write` 写入**。',
    '',
    '---',
    '',
    '# YYYY-MM-DD · （这次改了什么，一句话）',
    '',
    '## 变更内容',
    '',
    '- （改了哪些文件 / 哪些行为；一条一行）',
    '',
    '## 变更理由',
    '',
    '- （为什么改：解决什么问题；不这么改会怎样）',
    '',
    '## 依据与验证',
    '',
    '**依据**',
    '',
    '- （需求出处 / 设计文档 / 缺陷编号）',
    '',
    '**进展**',
    '',
    '- （当前做到哪一步）',
    '',
    '**验收证据**',
    '',
    '- （测试命令、报告路径、截图路径；写**可复跑**的东西，不要只写"已验证"）',
    '- 进展与验收证据要分开写，不要混成一段。',
    '',
    '## 成品位置',
    '',
    '- （文件路径 / 候选目录 / 提交号）',
    '',
    '---',
    '',
    '## 作者与写入规则',
    '',
    '- **谁写**：项目内在岗会话可为自己项目的变更新增记录；同项目项目主可另写「验收 / 部署补记」；',
    '  体系主可写任何项目。跨项目、无岗、已离任的会话不能写。',
    '- **作者怎么定**：由宿主注入的执行身份 + 账本任职确定，**不由记录正文自报**；',
    '  写入时正文里会落一行 `<!-- record: changelog author-session:… author-post:… -->` 作为可校验的归属。',
    '- **不自动生成**：插件不会因为你改了文件就自动记一条；一条变更由会话在交付前**显式**调用工具写入。',
    '- **重试不重复**：同一主体、同一操作号、同样的内容重试，读回的是同一条成品；',
    '  同一操作号但内容变了会明确报冲突，不会悄悄多写一条。',
    '',
    '## 参考',
    '',
    '- 文件名：`YYYY-MM-DD-简述.md`',
    '- 一个文件一件事；相关变更互相引用路径，不要粘成一份长文',
    '- 项目变更记录统一放在项目材料根下的 `changelog/`',
  ].join('\n')
}

/** Read the changelog directory in the confirmed project materials root. */
export function changelogState(materialRoot) {
  const base = textOf(materialRoot)
  if (!base) return { ok: false, note: '没有确认到项目材料根' }
  const dir = path.join(base, CHANGELOG_DIR)
  let dirExists = false
  let entries = []
  try {
    dirExists = fs.statSync(dir).isDirectory()
    if (dirExists) {
      entries = fs.readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && /\.md$/i.test(entry.name))
        .map((entry) => entry.name).sort()
    }
  } catch {
    entries = []
  }
  return {
    ok: true,
    root: base,
    dir,
    dirExists,
    entryCount: entries.length,
    entries,
    note: dirExists
      ? `变更记录目录（${entries.length} 条）`
      : '还没有变更记录',
  }
}
