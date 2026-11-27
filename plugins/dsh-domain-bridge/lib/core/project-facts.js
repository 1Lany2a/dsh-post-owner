/**
 * project-facts.js — 「这个项目的根在哪、骨架文件在哪」的**唯一解析入口 + 唯一记账入口**。
 *
 * ── 为什么要有这个文件（2026-11-12，用户拍板 A + C）────────────────────────────
 * 以前"骨架文件在哪"是靠**猜**的，猜法散在五个地方，各猜各的：
 *   · `adapters/dsh/state.js:515`   `hasProjectFile = 项目根/PROJECT.md 存在与否`（还被当成"接入了没"）；
 *   · `adapters/dsh/bootstrap.js:34` 体系层骨架清单硬编码；
 *   · `adapters/dsh/bootstrap.js:406` 项目层骨架清单硬编码；
 *   · `core/handoff-card.js:476/:690` 从 `<cwd>/PROJECT.md` 读交接卡；
 *   · `adapters/dsh/state.js:634`     `projectlog = 体系根/<项目名>/projectlog`。
 *
 * 真实事故：项目 `qidongchengxu` 的 `PROJECT.md` 在 `model-manager-package/` 子目录里，根目录没有 ⇒
 * 被判定成"未接入"，岗位槽整块消失。**判据错了，不是那个项目错了。**
 *
 * 解法（A 做基础、C 做兜底，B 明确不做）：
 *   A. 账本记住两样东西：① 项目根 `projects[].root`；② 骨架位置 `projects[].skeleton`
 *      （骨架根 + 各骨架文件的相对路径，默认用标准名，可只记与标准不同的部分）。
 *      形状归 `bindings.js`（`SKELETON_DEFAULTS` / `normalizeSkeleton`），本文件只做**解析与记账**。
 *   C. 只认账本；账本没记时才做**受限深度发现**（层数写死，见 `SKELETON_DISCOVERY_DEPTH`）：
 *      0 个候选 ⇒ 如实报"没找到"；1 个 ⇒ 报出来但**不自动写**（等人确认一次）；≥2 个 ⇒ 报歧义、列全部候选、**绝不猜**。
 *      B 方案（项目根放一份 manifest 文件）不做：manifest 自己也是能被搬走的文件，等于把同一个坑换个地方埋。
 *
 * ── 三条纪律 ────────────────────────────────────────────────────────────────
 *   1. `resolveProjectFacts()` **只读**：不建目录、不写账本、不取锁。它在 `/state` 里每个项目都会被调用，
 *      所以"发现"必须便宜（见发现门的三个短路）且**不许**顺手落盘（`state.test.mjs` 有一条
 *      "连续两次快照不得改任何文件"的用例钉着这一点）。
 *   2. 写账本只有 `rememberProjectFacts()` 一个口，它走 `transact()`（幂等 + 事件流 + 拒绝零写盘）。
 *      **五个散点各写一套的写法到此为止。**
 *   3. 本文件不碰宿主、不认 `ctx`：core 里一行可执行 `ctx` 都不许有（`l5-harness-b` C6 钉着）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import {
  SKELETON_DEFAULTS,
  createProject,
  normalizePath,
  normalizeProjects,
  normalizeSkeleton,
} from './bindings.js'
import { readBook, transact } from './posts.js'
import { stateRoot } from './shared.js'
import { resolveProject } from './project-resolver.js'

/* ------------------------------------------------------------------ 阈值（写死，不做配置项） */

/**
 * 受限发现的**最大层数**（项目根 = 第 0 层，只往下看 2 层）。
 *
 * 为什么写死 2、且**不做成配置项**（用户明确要求）：
 *   · 事故形态是"骨架被锁进一层子目录"（`model-manager-package/PROJECT.md`）——第 1 层就够；
 *   · 第 2 层给"仓库套仓库 / 工作区套项目"一点余量；
 *   · 再往深就是在**全盘扫**了：慢、而且越深越容易撞到别人的 PROJECT.md（歧义爆炸），
 *     那时"发现"就从帮忙变成添乱；
 *   · 做成配置项等于把"该扫多深"这个判断题丢给使用者——他不知道该填几，填大了就是全盘扫。
 */
export const SKELETON_DISCOVERY_DEPTH = 2

/**
 * 发现时要**跳过**的目录名（小写比较）。两类：
 *   ① 版本控制 / 依赖 / 构建产物：里面不可能有"这个项目的骨架"，只有别人的副本；
 *   ② 缓存与 IDE 目录：同上，而且数量巨大（一条 `node_modules` 就能把预算吃光）。
 * `space` 是本体系自己的 GUI 目录（用户点名要求跳过）。
 */
export const SKELETON_DISCOVERY_NOISE = Object.freeze([
  '.git', '.hg', '.svn', '.git-worktrees',
  'node_modules', 'dist', 'build', 'out', 'output', 'target', 'release', 'debug',
  'space', '.cache', '.next', '.nuxt', '.venv', 'venv', 'env', '__pycache__',
  '.idea', '.vscode', '.vs', 'coverage', 'logs', '.tmp', 'tmp',
])

/**
 * 一次发现最多看多少个目录（**预算**，不是功能配置）。
 * 只在项目根是"超大目录"（几百个子目录）时才会撞到；撞到就停下并如实标 `truncated`，
 * **不假装扫完了**（扫了一半就报"没找到"是不诚实的，报歧义也不对）。
 */
export const SKELETON_DISCOVERY_MAX_DIRS = 400

/** 骨架位置的来路（机器面只认这几个字面量）。 */
export const SKELETON_SOURCES = Object.freeze(['ledger', 'root', 'discovered', 'ambiguous', 'absent'])

/* ------------------------------------------------------------------ 小工具 */

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
function messageOf(error) {
  return error && error.message ? error.message : String(error)
}
function sha1(text) {
  return createHash('sha1').update(String(text)).digest('hex')
}
function sameName(a, b) {
  return textOf(a).toLowerCase() === textOf(b).toLowerCase()
}
function existsFile(file) {
  try {
    return Boolean(file) && fs.existsSync(file) && !fs.statSync(file).isDirectory()
  } catch {
    return false
  }
}
function existsDir(dir) {
  try {
    return Boolean(dir) && fs.statSync(dir).isDirectory()
  } catch {
    return false
  }
}
/** 目录名清单（排序后返回，保证发现结果是**确定的**：同一棵树两次跑给同一个顺序）。 */
function childDirs(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort((a, b) => a.localeCompare(b))
  } catch {
    return []
  }
}

/* ------------------------------------------------------------------ 体系层骨架清单 */

/**
 * 体系层骨架条目（`/initialize` 的「体系层只检查、不创建」那一栏）。
 *
 * 为什么它住在这里：它原本硬编码在 `adapters/dsh/bootstrap.js:34`，与项目层清单是**两份**知识。
 * 骨架知识的唯一住处是 core；适配层只负责把它变成回执。
 * 名字是**体系层自己的固定契约**（`PROJECT.md` 在这里是"体系总纲"，与某个项目改过的骨架文件名无关），
 * 所以这张表用字面量，不跟 `SKELETON_DEFAULTS` 联动。
 */
export function systemSkeletonEntries() {
  return [
    { path: 'SYSTEM-OVERVIEW.md', kind: 'file', note: '三级会话协作 / 并发协议 / 防熵守则的口径唯一源' },
    { path: 'PROJECT.md', kind: 'file', note: '体系总纲' },
    { path: 'templates', kind: 'dir', note: '模板目录（PROJECT / KNOWLEDGE / 提案 等）' },
    { path: '_registry', kind: 'dir', note: '体系索引 / 在任声明册落点' },
    { path: 'tools', kind: 'dir', note: '体系工具脚本' },
  ]
}

/* ------------------------------------------------------------------ 受限深度发现 */

/**
 * 在 `root` 下**受限深度**找 `PROJECT.md`（标准文件名由 `SKELETON_DEFAULTS.projectFile` 给）。
 *
 * 三个短路（决定了它便宜到可以放在 `/state` 里每轮跑）：
 *   ① 根上就有 ⇒ 直接回 `source:'root'`，**不扫子目录**（标准位置优先，也不制造"根 + 子目录"这种假歧义）；
 *   ② 只看目录、只用 `readdir(withFileTypes)` + 每个候选目录一次 `statSync`，不读文件内容；
 *   ③ 命中 `SKELETON_DISCOVERY_MAX_DIRS` 预算就停，并如实标 `truncated`。
 *
 * 返回值 `source` 四值：
 *   `'root'`       —— 标准位置（项目根）就有；
 *   `'discovered'` —— 恰好一个非标准候选（**要人确认**才写账本）；
 *   `'ambiguous'`  —— ≥2 个候选（列全，**不猜**）；
 *   `'absent'`     —— 0 个候选 / 根不可用（`reason` 说明是哪一种）。
 *
 * **永不抛**；入参坏 ⇒ `{ok:false, source:'absent', reason:'no-root'}`。
 */
export function discoverSkeleton(root, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const base = textOf(root)
  const file = textOf(opts.projectFile) || SKELETON_DEFAULTS.projectFile
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : SKELETON_DISCOVERY_DEPTH
  const maxDirs = Number.isInteger(opts.maxDirs) && opts.maxDirs > 0 ? opts.maxDirs : SKELETON_DISCOVERY_MAX_DIRS
  const empty = (reason, extra) => ({ ok: reason !== 'no-root', source: 'absent', root: null, candidates: [], reason, truncated: false, scanned: 0, ...(extra || {}) })

  if (!base) return empty('no-root')
  if (!existsDir(base)) return empty('root-unavailable')
  if (existsFile(path.join(base, file))) {
    return { ok: true, source: 'root', root: '.', candidates: ['.'], reason: 'standard-location', truncated: false, scanned: 1 }
  }

  const candidates = []
  const queue = [{ dir: base, rel: '.', depth: 0 }]
  let scanned = 0
  let truncated = false
  while (queue.length) {
    if (scanned >= maxDirs) {
      truncated = true
      break
    }
    const current = queue.shift()
    scanned += 1
    for (const name of childDirs(current.dir)) {
      if (SKELETON_DISCOVERY_NOISE.includes(name.toLowerCase())) continue
      const depth = current.depth + 1
      // ⚠️ 限深是**硬边界**：第 maxDepth 层的目录会被"看一眼"，第 maxDepth+1 层连看都不看。
      // （第一版把检查放在展开里，结果第 3 层也被命中——那等于"限深 2 却扫了 3 层"。）
      if (depth > maxDepth) continue
      const abs = path.join(current.dir, name)
      const rel = current.rel === '.' ? name : `${current.rel}/${name}`
      if (existsFile(path.join(abs, file))) candidates.push(rel)
      // 只有"下一层还在限深内"才继续展开，避免多扫一层做无用功。
      if (depth < maxDepth) queue.push({ dir: abs, rel, depth })
    }
  }
  candidates.sort((a, b) => a.localeCompare(b))
  if (!candidates.length) {
    return { ok: true, source: 'absent', root: null, candidates: [], reason: truncated ? 'not-found-budget-exhausted' : 'not-found', truncated, scanned }
  }
  if (candidates.length === 1) {
    return { ok: true, source: 'discovered', root: candidates[0], candidates, reason: 'found-below-root', truncated, scanned }
  }
  return { ok: true, source: 'ambiguous', root: null, candidates, reason: 'multiple-candidates', truncated, scanned }
}

/* ------------------------------------------------------------------ PROJECT.md 候选（B6 补办） */

/**
 * 共同目标文件的**章节标记**——只用来判断"这份像不像正文"，不参与任何业务判定。
 * 与 `docs/archive/0.8/framework/templates/PROJECT.template.md` 的标题同口径；旧模板的「当前状态」「下一步」单列，
 * 它们只是兼容标记，单独出现**不算**正文。
 */
export const PROJECT_FILE_HEADINGS = Object.freeze({
  goals: ['项目共同目标', '共同目标'],
  constraints: ['项目约束', '约束'],
  crossPost: ['跨岗事项'],
  legacy: ['当前状态', '下一步'],
})

/**
 * 列出项目根下**所有** `PROJECT.md` 候选，并给出可观察的用途线索。
 *
 * 为什么需要它（2026-11-16 架构复核 B6 失败项）：`discoverSkeleton()` 的第一条短路是
 * "根上有就不扫子目录"——那对**解析**是对的（标准位置优先），对**探查回执**却是错的：
 * 真实形态是"根上放一份指针、正文在 `model-manager-package/`"，短路后 `check` 只报出根那一份，
 * 人看不到正文，于是要么确认错位置，要么以为项目没接入。设计文档原话是
 * 「两份 `PROJECT.md` 冲突时，先报告各自用途和候选路径」——所以这里只**列全并标线索**，
 * 不挑、不写、不猜。
 *
 * 判据全部是**文件里能直接看到的事实**（大小、章节标题、有没有提到另一个候选）：
 *   · `body`     —— 含「项目共同目标」或「跨岗事项」⇒ 像正文；
 *   · `pointer`  —— 没正文标题，但正文里出现另一个候选的相对路径 ⇒ 像指针；
 *   · `stub`     —— 没有任何线索且 ≤ 512 B ⇒ 像占位；
 *   · `unknown`  —— 以上都不成立 ⇒ 用途待人工判断（**不编理由**）。
 *
 * @returns `[{rel, abs, bytes, purpose, purposeNote, headings, mentions}]`（按 rel 排序，`'.'` 在前）
 */
export function projectFileCandidates(root, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const base = textOf(root)
  const file = textOf(opts.projectFile) || SKELETON_DEFAULTS.projectFile
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth >= 0 ? opts.maxDepth : SKELETON_DISCOVERY_DEPTH
  const maxDirs = Number.isInteger(opts.maxDirs) && opts.maxDirs > 0 ? opts.maxDirs : SKELETON_DISCOVERY_MAX_DIRS
  if (!base || !existsDir(base)) return []

  const rels = []
  if (existsFile(path.join(base, file))) rels.push('.')
  const queue = [{ dir: base, rel: '.', depth: 0 }]
  let scanned = 0
  while (queue.length) {
    if (scanned >= maxDirs) break
    const current = queue.shift()
    scanned += 1
    for (const name of childDirs(current.dir)) {
      if (SKELETON_DISCOVERY_NOISE.includes(name.toLowerCase())) continue
      const depth = current.depth + 1
      if (depth > maxDepth) continue
      const abs = path.join(current.dir, name)
      const rel = current.rel === '.' ? name : `${current.rel}/${name}`
      if (existsFile(path.join(abs, file))) rels.push(rel)
      if (depth < maxDepth) queue.push({ dir: abs, rel, depth })
    }
  }
  rels.sort((a, b) => (a === '.' ? -1 : b === '.' ? 1 : a.localeCompare(b)))

  const texts = new Map()
  for (const rel of rels) texts.set(rel, readHeadText(path.join(base, rel === '.' ? file : `${rel}/${file}`)))
  return rels.map((rel) => {
    const abs = path.join(base, rel === '.' ? file : `${rel}/${file}`)
    const text = texts.get(rel) || ''
    const headings = []
    for (const [key, words] of Object.entries(PROJECT_FILE_HEADINGS)) {
      if (hasHeading(text, words)) headings.push(key)
    }
    const mentions = rels.filter(
      (other) => other !== rel && (text.includes(`${other}/${file}`) || text.includes(`${other}\\${file}`)),
    )
    const bytes = byteSize(abs)
    const bodyish = headings.includes('goals') || headings.includes('crossPost')
    let purpose = 'unknown'
    let purposeNote = '用途待人工判断（没有正文标题、也没指向别处）'
    if (bodyish) {
      purpose = 'body'
      const marks = []
      if (headings.includes('goals')) marks.push('项目共同目标')
      if (headings.includes('constraints')) marks.push('项目约束')
      if (headings.includes('crossPost')) marks.push('跨岗事项')
      purposeNote = `正文（含「${marks.join('」「')}」）`
    } else if (mentions.length) {
      purpose = 'pointer'
      purposeNote = `指针（正文里指向 ${mentions.map((other) => `${other}/${file}`).join('、')}）`
    } else if (bytes !== null && bytes <= 512) {
      purpose = 'stub'
      purposeNote = `占位（${bytes} B，没有共同目标标题）`
    }
    return { rel, abs, bytes, purpose, purposeNote, headings, mentions }
  })
}

/**
 * 这一份文件里有没有**以标题形式**出现的某个词。
 *
 * 为什么必须按标题判（2026-11-16 自测抓到）：指针那份写的是"本项目的共同目标与约束见 …"——
 * 一句话里就带着"共同目标"四个字，用 `includes` 判会把它判成正文，正好把要区分的那两种文件判反。
 * 只认行首 `#` 标题或整行加粗，才对应"这份文件有没有这一节"。
 */
function hasHeading(text, words) {
  return String(text || '')
    .split(/\r?\n/)
    .some((line) => {
      const t = line.trim()
      if (!/^#{1,6}\s/.test(t) && !/^\*\*/.test(t)) return false
      return words.some((word) => t.includes(word))
    })
}

/** 读文件开头（只判标题与引用，读全份没有意义；上限 16 KB）。 */function readHeadText(file, limit = 16 * 1024) {
  try {
    const fd = fs.openSync(file, 'r')
    try {
      const buffer = Buffer.alloc(limit)
      const read = fs.readSync(fd, buffer, 0, limit, 0)
      return buffer.subarray(0, read).toString('utf8')
    } finally {
      fs.closeSync(fd)
    }
  } catch {
    return ''
  }
}

/** 文件字节数（拿不到就 null）。 */
function byteSize(file) {
  try {
    const stat = fs.statSync(file)
    return stat.isFile() ? stat.size : null
  } catch {
    return null
  }
}

/**
 * 一份材料清单的**快照指纹**（登记/补缺前后对照用）。
 *
 * 只用于"证明某个动作没动材料"：按相对路径排序，逐个记 `路径:字节:内容 sha256`，再整体 sha1。
 * 跳过与发现同一份噪音目录；超过预算就如实标 `truncated`（**不假装扫完**）。
 * 永不抛：读不了的文件记 `sha256:null`，仍然是"这个文件存在过"的证据。
 */
export function materialSnapshot(root, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const base = textOf(root)
  const maxFiles = Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : 2000
  const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : 2 * 1024 * 1024
  if (!base || !existsDir(base)) return { ok: false, reason: 'root-unavailable', root: null, files: 0, digest: null, truncated: false, entries: [] }

  const entries = []
  let truncated = false
  const walk = (dir, rel, depth) => {
    if (entries.length >= maxFiles) {
      truncated = true
      return
    }
    if (depth > 8) return
    let rows = []
    try {
      rows = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      return
    }
    rows.sort((a, b) => a.name.localeCompare(b.name))
    for (const row of rows) {
      if (entries.length >= maxFiles) {
        truncated = true
        return
      }
      const abs = path.join(dir, row.name)
      const next = rel ? `${rel}/${row.name}` : row.name
      if (row.isDirectory()) {
        if (SKELETON_DISCOVERY_NOISE.includes(row.name.toLowerCase())) continue
        walk(abs, next, depth + 1)
        continue
      }
      if (!row.isFile()) continue
      let bytes = null
      let hash = null
      try {
        const stat = fs.statSync(abs)
        bytes = stat.size
        if (bytes <= maxBytes) hash = sha256Of(abs)
      } catch {
        /* 读不了也记一行：它存在过 */
      }
      entries.push({ rel: next, bytes, sha256: hash })
    }
  }
  walk(base, '', 0)
  entries.sort((a, b) => a.rel.localeCompare(b.rel))
  const digest = sha1(entries.map((entry) => `${entry.rel}:${entry.bytes}:${entry.sha256 || ''}`).join('\n'))
  return { ok: true, reason: null, root: base, files: entries.length, digest, truncated, entries }
}

function sha256Of(file) {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  } catch {
    return null
  }
}

/* ------------------------------------------------------------------ 项目条目 / 项目根 */

/**
 * 账本里"这个项目"那一条。按 `projectId` 优先，否则按 `name`（大小写不敏感，与岗位名同口径）。
 * 同名多条 ⇒ **不猜**：回 `{entry:null, ambiguous:true, candidates:[...]}`。
 */
export function projectEntryOf(book, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const projects = normalizeProjects(book && book.projects)
  const id = textOf(opts.projectId)
  if (id) return { entry: projects[id] || null, ambiguous: false, candidates: [] }
  const name = textOf(opts.project)
  if (!name) return { entry: null, ambiguous: false, candidates: [] }
  const hits = Object.values(projects).filter((project) => sameName(project.name, name))
  if (hits.length === 1) return { entry: hits[0], ambiguous: false, candidates: [] }
  if (hits.length > 1) return { entry: null, ambiguous: true, candidates: hits.map((project) => project.projectId) }
  return { entry: null, ambiguous: false, candidates: [] }
}

/**
 * 项目根**已有的那条记录**：`projects[].root` 优先；没有就退回"这个项目唯一的那条未解绑绑定目录"
 * （绑定是主人写下的声明，它本身就是项目根 —— `bootstrap.js` 的 G1 第 2 档同一口径）。
 * 多条绑定 ⇒ 说不清 ⇒ 回 `{root:null, source:'ambiguous'}`，**不挑一条凑数**。
 */
export function recordedRootOf(book, projectId) {
  const id = textOf(projectId)
  if (!id) return { root: null, source: 'none' }
  const entry = normalizeProjects(book && book.projects)[id]
  if (entry && textOf(entry.root)) return { root: entry.root, source: 'ledger' }
  const bindings = normalizeBindingsSafe(book)
  const hits = bindings.filter((binding) => binding.projectId === id && !binding.removedAt)
  const unique = [...new Set(hits.map((binding) => textOf(binding.path)).filter(Boolean))]
  if (unique.length === 1) return { root: unique[0], source: 'binding' }
  if (unique.length > 1) return { root: null, source: 'ambiguous', candidates: unique }
  return { root: null, source: 'none' }
}

/** 绑定表只取"未解绑 + 路径非空"的（不 import bindings 的 activeBindings 以免多一层归一开销）。 */
function normalizeBindingsSafe(book) {
  const src = book && isPlainObject(book.bindings) ? book.bindings : {}
  const out = []
  for (const value of Object.values(src)) {
    if (!isPlainObject(value)) continue
    if (textOf(value.removedAt)) continue
    if (!textOf(value.path) || !textOf(value.projectId)) continue
    out.push(value)
  }
  return out
}

/* ------------------------------------------------------------------ 主入口（只读） */

/**
 * 算出一个项目的**事实**：项目根 + 骨架位置（含"怎么来的"）。**只读、永不抛**。
 *
 * 入参（都可不给）：
 *   `book`      账本对象（给了就不读盘；测试与命令层用）
 *   `stateDir`  没给 `book` 时按它读账本（内部走 `stateRoot()`，与全仓同一口径）
 *   `project` / `projectId`  要算哪个项目
 *   `root`      **已经解析好的项目根**（`/initialize` 会先按四档解析再传进来，避免第二套根判定）
 *   `cwd`       会话目录：只有前几档都拿不到根时，才用它（且必须 `resolveProject()` 也认为它属于这个项目）
 *    `discover`  false ＝ 不做发现（只有账本说了算；`/initialize check` 之外的只读场景可用）
 *    `scanBelow` true ＝ 连子目录里的 PROJECT.md 也展开成候选清单（`/project check` 用；默认不扫）
 *
 * 返回（`ok` 恒 true —— "没找到"是**事实**，不是错误；坏入参折成 `notes`）：
 * ```
 * {
 *   ok, project, projectId, projectEntryFound,
 *   root, rootSource: 'explicit'|'ledger'|'binding'|'cwd'|'none'|'ambiguous',
 *   rootCandidates: [],                  // rootSource==='ambiguous' 时列全部
 *   skeleton: { root, absRoot, projectFile, knowledgeFile, dirs, paths:{...}, source, needsConfirm },
 *   skeletonSource: 'ledger'|'root'|'discovered'|'ambiguous'|'absent',
 *   ambiguous: boolean, candidates: [], truncated: boolean,
 *   projectFiles: [],                    // 仅 `scanBelow:true`：项目根下全部 PROJECT.md + 用途线索
 *   projectFileExists: boolean|null,      // null＝根都没拿到，判不出来
 *   note: string, notes: string[]
 * }
 * ```
 */
export function resolveProjectFacts(input = {}) {
  const opts = isPlainObject(input) ? input : {}
  const notes = []
  const declaredName = textOf(opts.project) || null
  const declaredId = textOf(opts.projectId) || null

  // ── 账本：给了用给的；只给了 stateDir 就自己读（只读：readBook 不建目录、不加锁）。
  let book = isPlainObject(opts.book) ? opts.book : null
  if (!book && opts.stateDir !== undefined) {
    const dir = stateRoot(opts.stateDir)
    if (!dir) notes.push('stateDir 解析不出来 ⇒ 没读账本，只做发现')
    else {
      try {
        const read = readBook(dir)
        if (read && read.ok === true) book = read.book
        else notes.push(`账本读不懂（${textOf(read && read.code) || 'LEDGER_CORRUPTED'}）⇒ 这次只做发现：${textOf(read && read.error)}`)
      } catch (error) {
        notes.push(`账本读取失败（${messageOf(error)}）⇒ 这次只做发现`)
      }
    }
  }

  const found = projectEntryOf(book, { project: declaredName, projectId: declaredId })
  if (found.ambiguous) notes.push(`账本里有 ${found.candidates.length} 个同名项目（${found.candidates.join('、')}）⇒ 不猜，骨架位置按发现处理`)
  const entry = found.entry
  const projectName = declaredName || (entry ? entry.name : null)
  const projectId = declaredId || (entry ? entry.projectId : null)

  // ── 项目根：显式 > 账本(root) > 账本绑定 > cwd（且必须真的属于这个项目）
  let root = null
  let rootSource = 'none'
  let rootCandidates = []
  const explicit = normalizePath(opts.root)
  if (explicit.ok) {
    root = explicit.path
    // 调用方知道"这个根是从哪来的"（`/state` 从索引的 projectRoots 拿、`/initialize` 从四档解析拿），
    // 允许它自己贴标签，免得把"索引里的根"一律说成"显式给的"。缺省仍叫 explicit。
    rootSource = textOf(opts.rootSource) || 'explicit'
  } else if (entry) {
    const recorded = recordedRootOf(book, entry.projectId)
    if (recorded.root) {
      root = recorded.root
      rootSource = recorded.source
    } else if (recorded.source === 'ambiguous') {
      rootSource = 'ambiguous'
      rootCandidates = recorded.candidates || []
      notes.push(`项目 ${entry.name} 有 ${rootCandidates.length} 条绑定目录（${rootCandidates.join('、')}）⇒ 说不清是哪一个，不猜`)
    }
  }
  const cwdNorm = normalizePath(opts.cwd)
  // 顺手拿到的"候选根"（`/state` 从索引的 projectRoots 拿到的那个目录）：**只有账本与绑定都说不出根时**
  // 才用它 —— 索引是宿主运行态的投影，不是主人写下的声明，绝不能盖过账本。
  if (!root && rootSource !== 'ambiguous') {
    const hint = normalizePath(opts.rootHint)
    if (hint.ok) {
      root = hint.path
      rootSource = textOf(opts.rootHintSource) || 'index'
    }
  }
  if (!root && cwdNorm.ok && rootSource !== 'ambiguous') {
    const resolved = resolveProject(book, cwdNorm.path)
    const owned = resolved && resolved.ok === true && resolved.project && (!projectName || sameName(resolved.project, projectName))
    if (owned) {
      root = cwdNorm.path
      rootSource = 'cwd'
      notes.push('项目根只有 cwd 这一条线索（账本里没记 root、也没有唯一绑定）⇒ 只是"当前看来是它"，请确认后记账')
    }
  }
  if (!root && rootSource !== 'ambiguous') notes.push('拿不到项目根 ⇒ 骨架位置判不出来（不编路径）')

  // ── 骨架：账本 > 受限发现 > 没找到
  let skeleton = null
  let skeletonSource = 'absent'
  let candidates = []
  let ambiguous = false
  let needsConfirm = false
  let truncated = false
  if (entry && entry.skeleton) {
    skeleton = normalizeSkeleton(entry.skeleton)
    skeletonSource = 'ledger'
    candidates = [skeleton.root]
  } else if (!root) {
    skeletonSource = 'absent'
  } else if (opts.discover === false) {
    notes.push('本轮不做发现（discover:false）⇒ 账本没记就只报"没找到"')
  } else {
    const discovered = discoverSkeleton(root)
    truncated = discovered.truncated === true
    if (discovered.source === 'root') {
      skeletonSource = 'root'
      skeleton = normalizeSkeleton({ root: '.' })
      candidates = ['.']
    } else if (discovered.source === 'discovered') {
      skeletonSource = 'discovered'
      skeleton = normalizeSkeleton({ root: discovered.root })
      candidates = discovered.candidates
      // C 方案原话：「人确认一次才写账本」——发现结果**报出来但不自动写**。
      needsConfirm = true
      notes.push(`发现一个非标准骨架位置：${discovered.root}/${SKELETON_DEFAULTS.projectFile} ⇒ 可以用，但**还没记进账本**，需人确认一次`)
    } else if (discovered.source === 'ambiguous') {
      skeletonSource = 'ambiguous'
      ambiguous = true
      needsConfirm = true
      candidates = discovered.candidates
      notes.push(
        `在 ${root} 下发现 ${candidates.length} 个候选骨架位置（${candidates.join('、')}）⇒ **报歧义，不猜**；` +
          '确认后记账，否则这里什么都不写。',
      )
    } else if (discovered.reason === 'not-found-budget-exhausted') {
      notes.push(`发现预算用尽（${SKELETON_DISCOVERY_MAX_DIRS} 个目录）⇒ 不能断定"没有"，只报了"没找到"`)
    }
  }

  // 即便账本没记，也把"标准位置"算出来给调用方（`/initialize` 要按它建、GUI 要按它显示），
  // 但 `skeletonSource` 会如实说这是标准位置而不是"账本记的"。
  const effective = root ? (skeleton || normalizeSkeleton({ root: '.' })) : null
  const absRoot = effective && root ? (effective.root === '.' ? root : path.join(root, effective.root)) : null
  const paths = absRoot
    ? {
        skeletonRoot: absRoot,
        projectFile: path.join(absRoot, effective.projectFile),
        knowledgeFile: path.join(absRoot, effective.knowledgeFile),
        knowledgeDir: path.join(absRoot, effective.dirs.knowledge),
        proposalsDir: path.join(absRoot, effective.dirs.proposals),
        projectlogDir: path.join(absRoot, effective.dirs.projectlog),
      }
    : { skeletonRoot: null, projectFile: null, knowledgeFile: null, knowledgeDir: null, proposalsDir: null, projectlogDir: null }

  const projectFileExists = paths.projectFile ? existsFile(paths.projectFile) : null

  /* ── PROJECT.md 候选（B6 补办，2026-11-16）──
     只有调用方**明确要探查**时才扫子目录：`/state` 每轮都对每个项目调用本函数，多一次全树 readdir
     不值当。`scanBelow:true` 只由 `/project check`（和 `/initialize check`）传，回执里列全并标用途。 */
  const projectFiles = root && opts.scanBelow === true
    ? projectFileCandidates(root, { projectFile: effective ? effective.projectFile : undefined })
    : []
  if (projectFiles.length > 1) {
    notes.push(
      `项目根下有 ${projectFiles.length} 处 ${SKELETON_DEFAULTS.projectFile}（${projectFiles
        .map((item) => `${item.rel}：${item.purposeNote}`)
        .join('；')}）⇒ 这是**线索全列**，不是判决；确认位置前不改任何文件`,
    )
  }

  return {
    ok: true,
    project: projectName,
    projectId,
    projectEntryFound: Boolean(entry),
    root: root || null,
    rootSource,
    rootCandidates,
    skeleton: effective
      ? {
          root: effective.root,
          absRoot,
          projectFile: effective.projectFile,
          knowledgeFile: effective.knowledgeFile,
          dirs: { ...effective.dirs },
          paths,
          source: skeletonSource,
          needsConfirm,
        }
      : null,
    skeletonSource,
    ambiguous,
    candidates,
    // B6 补办：探查档才有的候选清单（含用途线索）；非探查档恒为空数组。
    projectFiles,
    truncated,
    projectFileExists,
    note: describeFacts({ project: projectName, root, rootSource, skeletonSource, ambiguous, candidates, skeleton: effective, projectFileExists }),
    notes,
  }
}

/** 一句话人话（GUI / 回执用）。**不改任何状态**。 */
export function describeFacts(facts) {
  const f = isPlainObject(facts) ? facts : {}
  const name = textOf(f.project) || '（未命名项目）'
  const source = textOf(f.skeletonSource)
  const where = f.skeleton && f.skeleton.root ? (f.skeleton.root === '.' ? '项目根' : f.skeleton.root) : null
  if (source === 'ledger') return `${name}：骨架位置来自账本（${where}/${textOf(f.skeleton && f.skeleton.projectFile) || SKELETON_DEFAULTS.projectFile}）`
  if (source === 'root') return `${name}：骨架在标准位置（项目根）`
  if (source === 'discovered') return `${name}：骨架在 ${where}/（发现所得，**尚未记账，待确认**）`
  if (source === 'ambiguous') return `${name}：骨架位置有歧义（${(f.candidates || []).join('、')}）——不猜，请确认后记账`
  if (!f.root) return `${name}：项目根未知 ⇒ 骨架位置判不出来`
  return `${name}：没找到骨架文件`
}

/* ------------------------------------------------------------------ 写账本（唯一入口） */

/** 一次记账的载荷指纹 → 幂等键（同样的载荷重复调用会**回放**，不会写两遍）。 */
function factsOperationId(payload) {
  return `facts-${sha1(JSON.stringify(payload)).slice(0, 16)}`
}

/** 把"这次给的骨架补丁"与"账本里已有的骨架"合起来（`dirs` 逐项合并，其余按键覆盖），再归一。 */
function mergeSkeletonRaw(base, patch) {
  const b = isPlainObject(base) ? base : {}
  const p = isPlainObject(patch) ? patch : {}
  const dirs = {
    ...(isPlainObject(b.dirs) ? b.dirs : {}),
    ...(isPlainObject(p.dirs) ? p.dirs : {}),
  }
  return normalizeSkeleton({ ...b, ...p, dirs })
}

/**
 * 把"项目根 + 骨架位置"记进账本。**唯一写入口**（五个散点不许各写一套）。
 *
 * @param stateDir 插件 config.stateDir（内部走 `transact`，空 ⇒ 零写盘回 `{ok:false}`）
 * @param spec `{ project?, projectId?, root?, skeleton?, dirs?, projectFile?, knowledgeFile?,
 *               source?, actorSessionId?, operationId?, confirmedAt? }`
 *   `skeleton` 可以是 `{root:'model-manager-package'}`（只记与标准不同的部分），
 *   也可以用扁平的 `projectFile` / `knowledgeFile` / `dirs` 直接给。
 *
 * 语义：**只加不改别的东西**——写入 `projects[id].root` / `.skeleton`；项目不在账本里就先建。
 * 走 `transact()` ⇒ 幂等（同载荷回放）、有事件流留痕、拒绝路径零写盘。
 */
export function rememberProjectFacts(stateDir, spec = {}) {
  const s = isPlainObject(spec) ? spec : {}
  /* 2026-11-16（真机验收抓到的）：**必须先过 `stateRoot()`**。
     部署配置里通常不写 `stateDir`（默认值 `<home>/state` 由 `stateRoot()` 解析），而 `transact()` 只认
     一个已经解析好的目录 —— 直接把它原样传下去，命令会回"stateDir 未配置，无法读写账本"，
     而单测都传真实目录所以全绿。与 `bootstrap.js` 的 G1 是同一个坑（那边 2026-11-12 就修过读侧）。 */
  const dir = stateRoot(stateDir)
  if (!dir) {
    return { ok: false, reason: 'no-state-dir', message: 'stateDir 解析不出来（配置与环境都没有 home）⇒ 不写账', wrote: false }
  }
  const name = textOf(s.project)
  const projectIdIn = textOf(s.projectId)
  if (!name && !projectIdIn) {
    return { ok: false, reason: 'missing-project', message: '记账需要 project 或 projectId（不拿 cwd 猜）', wrote: false }
  }
  const rootNorm = normalizePath(s.root)
  // ⚠️ 「给了骨架」的判据是**调用方真的给了东西**，不是"归一后非空"——
  // `normalizeSkeleton({})` 会补出一份完整默认值，拿它当判据就会把"只记根"变成"顺手记一份标准骨架"。
  const hasSkeletonInput =
    isPlainObject(s.skeleton) ||
    Boolean(textOf(s.projectFile)) ||
    Boolean(textOf(s.knowledgeFile)) ||
    isPlainObject(s.dirs)
  const skeletonRaw = hasSkeletonInput
    ? {
        ...(isPlainObject(s.skeleton) ? s.skeleton : {}),
        ...(textOf(s.projectFile) ? { projectFile: s.projectFile } : {}),
        ...(textOf(s.knowledgeFile) ? { knowledgeFile: s.knowledgeFile } : {}),
        ...(isPlainObject(s.dirs) ? { dirs: s.dirs } : {}),
      }
    : null
  const skeleton = skeletonRaw ? normalizeSkeleton(skeletonRaw) : null
  if (!rootNorm.ok && !skeleton) {
    return { ok: false, reason: 'nothing-to-remember', message: '既没给可用的 root，也没给 skeleton ⇒ 没什么可记的（不写空账）', wrote: false }
  }
  const source = textOf(s.source) || 'confirmed'
  const confirmedAt = textOf(s.confirmedAt) || new Date().toISOString()
  const payload = {
    project: name || null,
    projectId: projectIdIn || null,
    root: rootNorm.ok ? rootNorm.path : null,
    skeleton: skeleton ? { ...skeleton, source } : null,
  }
  const operationId = textOf(s.operationId) || factsOperationId(payload)

  /** 一次 plan（`transact` 会调两遍：锁外预演 + 锁内重判），**幂等且无外部副作用**。 */
  const plan = (book) => {
    const projects = normalizeProjects(book.projects)
    const existing =
      (projectIdIn ? projects[projectIdIn] : null) ||
      Object.values(projects).find((project) => sameName(project.name, name)) ||
      null
    const wroteRoot = payload.root ? payload.root : null
    if (!existing) {
      if (!name) return { ok: false, code: 'UNKNOWN_PROJECT', message: `账本里没有项目 ${projectIdIn} ⇒ 不知道要记给谁（不新建匿名项目）` }
      const made = createProject(book, { name, createdBy: textOf(s.actorSessionId) || null, root: wroteRoot, skeleton: skeleton ? { ...skeleton, source, confirmedAt, confirmedBy: textOf(s.actorSessionId) || null } : null })
      if (!made.ok) return { ok: false, code: made.code || 'INVALID_NAME', message: made.error || '建项目失败' }
      book.projects = made.book.projects
      return {
        ok: true,
        receipt: {
          ok: true,
          code: null,
          message: `已建项目「${name}」并记下项目根 / 骨架位置`,
          operationId,
          detail: { projectId: made.project.projectId, project: made.project.name, created: true, root: wroteRoot, skeleton: skeleton ? skeleton.root : null, skeletonSource: source },
        },
        event: { operationType: 'remember-project-facts', result: 'ok', reason: source, kind: 'work', postName: name },
      }
    }
    const next = { ...existing }
    if (wroteRoot) next.root = wroteRoot
    if (skeleton) {
      // ⚠️ 与已有骨架**逐项合并**而不是整块替换：调用方可能只补一个文件名，不该顺手把
      // `dirs`（或骨架根）抹成默认值 —— 那等于"记账"反过来删事实。
      next.skeleton = {
        ...mergeSkeletonRaw(existing.skeleton, skeletonRaw),
        source,
        confirmedAt,
        confirmedBy: textOf(s.actorSessionId) || null,
      }
    }
    book.projects = normalizeProjects({ ...projects, [existing.projectId]: next })
    return {
      ok: true,
      receipt: {
        ok: true,
        code: null,
        message: `已记下「${existing.name}」的项目根 / 骨架位置`,
        operationId,
        detail: {
          projectId: existing.projectId,
          project: existing.name,
          created: false,
          root: wroteRoot || existing.root || null,
          skeleton: skeleton ? skeleton.root : null,
          skeletonSource: source,
        },
      },
      event: { operationType: 'remember-project-facts', result: 'ok', reason: source, kind: 'work', postName: existing.name },
    }
  }

  let outcome
  try {
    outcome = transact(dir, {
      type: 'remember-project-facts',
      operationId,
      fingerprint: factsOperationId(payload),
      actorSessionId: textOf(s.actorSessionId) || undefined,
      args: payload,
      plan,
    })
  } catch (error) {
    return { ok: false, reason: 'write-failed', message: `记账失败：${messageOf(error)}`, wrote: false }
  }
  const detail = isPlainObject(outcome && outcome.detail) ? outcome.detail : {}
  return {
    ok: outcome && outcome.ok === true,
    reason: outcome && outcome.ok === true ? null : textOf(outcome && outcome.code) || 'write-failed',
    message: textOf(outcome && outcome.message) || null,
    wrote: outcome && outcome.wrote === true,
    replayed: outcome && outcome.replayed === true,
    projectId: textOf(detail.projectId) || projectIdIn || null,
    root: textOf(detail.root) || (rootNorm.ok ? rootNorm.path : null),
    skeletonRoot: textOf(detail.skeleton) || (skeleton ? skeleton.root : null),
    skeletonSource: textOf(detail.skeletonSource) || source,
    operationId,
  }
}
