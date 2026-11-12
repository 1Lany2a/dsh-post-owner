/**
 * bindings.js — 「路径 → 项目身份」绑定表（`posts.json` 顶层的 `projects` / `bindings` 两段）。
 *
 * 权力：决定「一个目录属于哪个项目」。
 *   本模块只读、只构造这两段的数据形状，**不建账本、不落盘、不加锁、不碰文件系统**；
 *   除了生成 id 用随机数，全部是纯函数，能脱离宿主 / 账本 / 目录单独测。
 *
 * 为什么需要它（今天的四个实测问题）：
 *   ① 目录改名 ⇒ 项目身份跟着变；
 *   ② 不同盘 / 不同父目录下的同名目录 ⇒ 撞成同一个项目；
 *   ③ 一个项目有多个工作目录 ⇒ 旧口径（cwd 目录名小写）表达不了；
 *   ④ 会话 cwd 常常是项目子目录 ⇒ `identity.js:projectOfCwd()` 直接推错。
 *   结论：项目身份必须是**记录下来的绑定**，不是从 cwd 目录名推算出来的字符串。
 *
 * 十条硬规矩（改这个文件之前先读一遍，测试逐条钉着）：
 *   1. `bindings` 决定项目身份，`cwd` 只提供候选提示；解析失败**绝不**悄悄退回目录名。
 *   2. 一个目录只能绑**一个**项目；一个项目可绑**多个**目录。
 *   3. 父子判定必须**按路径段**比，不许字符串前缀（`d:/p/a` vs `d:/p/abc`）。
 *   4. 同级多命中 ⇒ **报冲突**，不猜。
 *   5. 允许**没有任何目录**的纯账本项目。
 *   6. 路径规范化：盘符小写、分隔符 `/`、`..` 消解、末尾分隔符剥离、UNC 单独标记。
 *   7. 符号链接**不跟随**，记 `viaSymlink:true`。
 *   8. 所有「变更」函数返回**新对象**，绝不改入参（`posts.js:normalizeBook` 用 `{...src}` 展开，
 *      改入参会污染事务）。
 *   9. 坏条目**丢弃不炸**（`normalizeBindings` / `normalizeProjects` 永不抛）。
 *  10. **零外部依赖**：只许 `node:crypto`，不许 import 本仓任何模块（`shared.js` / `posts.js` 一律禁止），
 *      这样它能在没有账本、没有宿主的地方单独测。
 *
 * 数据形状（照死，不许改字段名）：
 *   projects: {
 *     "prj-<uuid>": {
 *       projectId, name, createdAt, createdBy, aliases: [],
 *       root?,                        // 项目根（绝对路径，规范化后小写）；没有就不写这个键
 *       skeleton? {                   // 骨架位置（A+C 方案，2026-11-12）：不写＝"还没记 / 用标准位置"
 *         root, projectFile, knowledgeFile, dirs: {knowledge, proposals, projectlog},
 *         source, confirmedAt, confirmedBy
 *       }
 *     }
 *   },
 *   bindings: {
 *     "bnd-<uuid>": {
 *       bindingId, projectId, path, pathKind, createdAt, createdBy,
 *       removedAt: null, removedBy: null, reason: null, viaSymlink: false
 *     }
 *   }
 *
 * 阈值/上限：**本文件没有新增任何阈值或上限**（不截断路径、不限制绑定条数、不做过期、不做超时）。
 * 只有两个形状常量：id 前缀（`prj-` / `bnd-`）与 id 随机部分 12 字节（24 位十六进制）。
 */

import { randomBytes } from 'node:crypto'

/* ------------------------------------------------------------------ 常量 */

/**
 * 绑定层的本地错误码。
 * 注意：它与 `posts.js` 的 `CODES` **不是同一套**（那是账本 SPEC 的固定错误码，本模块不认识账本，
 * 也不往那里加码）。唯一的硬约束来自需求书：路径冲突必须叫 `BINDING_CONFLICT`。
 */
export const BINDING_CODES = Object.freeze({
  INVALID_PATH: 'INVALID_PATH',
  UNKNOWN_PROJECT: 'UNKNOWN_PROJECT',
  BINDING_CONFLICT: 'BINDING_CONFLICT',
  BINDING_NOT_FOUND: 'BINDING_NOT_FOUND',
  INVALID_NAME: 'INVALID_NAME',
})

/** `pathKind` 的三个取值（Win32 / UNC 大小写不敏感，posix 敏感）。 */
export const PATH_KINDS = Object.freeze(['posix', 'win32', 'unc'])

export const PROJECT_ID_PREFIX = 'prj-'
export const BINDING_ID_PREFIX = 'bnd-'

/* ------------------------------------------------------- 骨架位置（A+C 方案，2026-11-12） */

/**
 * 骨架的**标准形状**（唯一一份默认值；`project-facts.js` 的发现/解析直接引用它，不另抄）。
 *
 * 为什么要有它：项目 `qidongchengxu` 的 `PROJECT.md` 在 `model-manager-package/` 子目录里，
 * 根目录没有 ⇒ 旧判据（"根目录有 PROJECT.md 才算接入"）把它判成未接入，岗位槽整块消失。
 * 骨架位置从此是**记下来的事实**，不是"按标准名在项目根拼一次"。
 *
 * - `root`：骨架根**相对项目根**（`'.'`＝就在项目根）。事故里那台机子记的就是 `'model-manager-package'`。
 * - `dirs` 三项是目录型骨架的相对路径；`projectFile` / `knowledgeFile` 是文件名（相对骨架根）。
 */
export const SKELETON_DEFAULTS = Object.freeze({
  root: '.',
  projectFile: 'PROJECT.md',
  knowledgeFile: 'KNOWLEDGE.md',
  dirs: Object.freeze({ knowledge: 'KNOWLEDGE', proposals: '提案', projectlog: 'projectlog' }),
})

/** 归一一个**相对路径段**（骨架根 / 骨架子目录）。绝对路径与 `..` 一律拒绝（返回 ''＝用默认）。 */
function relPathOf(value) {
  const text = textOf(value).replace(/\\/g, '/')
  if (!text) return ''
  if (text.startsWith('/') || /^[a-zA-Z]:/.test(text)) return '' // 绝对路径不是"相对骨架根"
  const segs = []
  for (const seg of text.split('/')) {
    if (!seg || seg === '.') continue
    if (seg === '..') return '' // 出根了 ⇒ 别记，别让账本表达"骨架在项目根之外"
    segs.push(seg)
  }
  return segs.length ? segs.join('/') : '.'
}

/** 归一文件名：只许单段（`PROJECT.md`），带分隔符的一律忽略（返回 ''）。 */
function fileNameOf(value) {
  const text = textOf(value).replace(/\\/g, '/')
  if (!text || text.includes('/')) return ''
  return text
}

/**
 * 归一一条 `skeleton`。**永不抛**；不是对象 ⇒ `null`（＝"这条记录没有骨架信息"）。
 *
 * 只认的键是上面 `SKELETON_DEFAULTS` 那五个；缺的用默认值补齐，所以"只记与标准不同的部分"
 * 也是合法写法（事故机子那种只需写 `{ root: 'model-manager-package' }`）。
 */
export function normalizeSkeleton(raw) {
  if (!isPlainObject(raw)) return null
  const dirsRaw = isPlainObject(raw.dirs) ? raw.dirs : {}
  return {
    root: relPathOf(raw.root) || SKELETON_DEFAULTS.root,
    projectFile: fileNameOf(raw.projectFile) || SKELETON_DEFAULTS.projectFile,
    knowledgeFile: fileNameOf(raw.knowledgeFile) || SKELETON_DEFAULTS.knowledgeFile,
    dirs: {
      knowledge: relPathOf(dirsRaw.knowledge) || SKELETON_DEFAULTS.dirs.knowledge,
      proposals: relPathOf(dirsRaw.proposals) || SKELETON_DEFAULTS.dirs.proposals,
      projectlog: relPathOf(dirsRaw.projectlog) || SKELETON_DEFAULTS.dirs.projectlog,
    },
    // 这条骨架是**怎么来的**（账本确认时的来路；发现/initialize 各一个值）。
    source: textOf(raw.source) || 'ledger',
    confirmedAt: textOf(raw.confirmedAt) || null,
    confirmedBy: textOf(raw.confirmedBy) || null,
  }
}

/* ------------------------------------------------------------------ 小工具 */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** id 只认字符串（数字 / 对象不许被 String() 成 id）。 */
function idOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** 自由文本：空 / null / undefined ⇒ ''，其余 trim 成字符串。 */
function textOf(value) {
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

/** `now` 参数：Date / 毫秒数 / ISO 串都接受；缺省或非法 ⇒ 当下。 */
function nowIso(value) {
  try {
    if (value instanceof Date) return value.toISOString()
    if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString()
    if (typeof value === 'string' && value.trim()) return value.trim()
  } catch {
    /* 落到当下 */
  }
  return new Date().toISOString()
}

function normalizeAliases(raw) {
  if (!Array.isArray(raw)) return []
  const out = []
  for (const value of raw) {
    if (typeof value !== 'string') continue
    const text = value.trim()
    if (!text) continue
    if (out.includes(text)) continue
    out.push(text)
  }
  return out
}

/* ------------------------------------------------------------------ 路径规范化（纯字符串，不碰盘） */

function invalidPath(error) {
  return { ok: false, path: null, pathKind: null, error }
}

/**
 * 把 `d:/p/../..` 这类段序列消解掉：`.` 去掉，`..` 回退一段，**在根之上不再上**。
 * `floor` 是"根已经占掉的段数"（UNC 的 server/share 占 2 段，不许被 `..` 弹掉）。
 */
function resolveSegments(parts, floor) {
  const out = []
  for (const seg of parts) {
    if (!seg || seg === '.') continue
    if (seg === '..') {
      if (out.length > floor) out.pop()
      continue
    }
    out.push(seg)
  }
  return out
}

/**
 * 内部用：把原始路径拆成 `{ kind, root, rootKey, segs }`。
 * `normalizePath` 只是它去掉内部字段后的公开视图；`isAncestorPath` 靠 `rootKey + segs` 比较。
 */
function canonicalOf(raw) {
  if (typeof raw !== 'string') {
    return { ok: false, error: `路径必须是字符串（收到 ${raw === null ? 'null' : typeof raw}）。` }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, error: '路径不能为空。' }
  // 分隔符统一：两种斜杠都当分隔符（Windows 侧常态；posix 路径里出现反斜杠的概率极低，按同一条规则处理）。
  const text = trimmed.replace(/\\/g, '/')

  // ---- UNC：'//server/share/...' ----
  if (text.startsWith('//')) {
    const parts = resolveSegments(text.slice(2).split('/'), 2)
    if (parts.length < 2) {
      return { ok: false, error: `UNC 路径必须形如 //server/share/...（收到「${raw}」）。` }
    }
    const lower = parts.map((seg) => seg.toLowerCase())
    const root = `//${lower[0]}/${lower[1]}`
    const segs = lower.slice(2)
    return {
      ok: true,
      kind: 'unc',
      root,
      rootKey: `unc|${root}`,
      segs,
      path: segs.length ? `${root}/${segs.join('/')}` : root,
    }
  }

  // ---- Win32：'d:/...' ----
  const drive = /^([a-zA-Z]):(\/|$)/.exec(text)
  if (drive) {
    if (drive[2] === '') {
      return { ok: false, error: `「${raw}」是盘符相对路径（缺分隔符），项目绑定只接受绝对路径。` }
    }
    const lower = resolveSegments(text.slice(2).split('/'), 0).map((seg) => seg.toLowerCase())
    const root = `${drive[1].toLowerCase()}:/`
    return {
      ok: true,
      kind: 'win32',
      root,
      rootKey: `win32|${root}`,
      segs: lower,
      path: `${root}${lower.join('/')}`,
    }
  }

  // ---- posix：'/...' ----
  if (text.startsWith('/')) {
    // posix 大小写敏感：段原样保留，不做 casefold。
    const segs = resolveSegments(text.split('/'), 0)
    return {
      ok: true,
      kind: 'posix',
      root: '/',
      rootKey: 'posix|/',
      segs,
      path: segs.length ? `/${segs.join('/')}` : '/',
    }
  }

  return { ok: false, error: `「${raw}」是相对路径，项目绑定只接受绝对路径。` }
}

/**
 * 路径规范化（纯函数，不碰盘、**不解析符号链接**）。
 *
 * 规则：盘符小写、分隔符统一 `/`、`.` 段去掉、`..` 消解（在根之上不许再上）、
 *       末尾分隔符剥离（但根 `d:/` 保留）、UNC（`//server/share/...`）单独标 `pathKind:'unc'`。
 * 大小写：Win32 / UNC 全小写（这两个平台路径大小写不敏感，"同一个目录只有一种写法"是冲突检测的前提）；
 *         posix 保留原样（大小写敏感，lowercase 会把两个合法目录并成一个）。
 * 相对路径 / 空 / 非字符串 ⇒ `{ok:false, error}`，**不猜**。
 *
 * @returns {{ ok: boolean, path: string|null, pathKind: 'posix'|'win32'|'unc'|null, error: string|null }}
 */
export function normalizePath(raw) {
  let out
  try {
    out = canonicalOf(raw)
  } catch (error) {
    out = { ok: false, error: `路径规范化失败：${error && error.message ? error.message : String(error)}` }
  }
  if (!out.ok) return invalidPath(out.error)
  return { ok: true, path: out.path, pathKind: out.kind, error: null }
}

/* ------------------------------------------------------------------ 父子判定（按段，不按字符串前缀） */

/**
 * `ancestor` 是否是 `descendant` 的**严格**祖先（按路径段比）。
 *
 * - `isAncestorPath('d:/p/a','d:/p/a/b') === true`
 * - `isAncestorPath('d:/p/a','d:/p/abc') === false`   ← 事故原型的回归护栏
 * - `isAncestorPath('d:/p','d:/p') === false`         ← 自己不是自己的祖先
 * - 任一参数规范化失败 / 根不同（`c:/` vs `d:/`、UNC 共享名不同、posix vs win32）⇒ false
 */
export function isAncestorPath(ancestor, descendant) {
  try {
    const a = canonicalOf(ancestor)
    const d = canonicalOf(descendant)
    if (!a.ok || !d.ok) return false
    if (a.rootKey !== d.rootKey) return false
    if (a.segs.length >= d.segs.length) return false
    for (let i = 0; i < a.segs.length; i += 1) {
      if (a.segs[i] !== d.segs[i]) return false
    }
    return true
  } catch {
    return false
  }
}

/* ------------------------------------------------------------------ 两段账本的归一化 */

export function emptyBindings() {
  return {}
}

export function emptyProjects() {
  return {}
}

/** 单条 binding 归一：坏条目回 null（不抛）。 */
function normalizeBinding(raw, fallbackId) {
  if (!isPlainObject(raw)) return null
  const bindingId = idOf(raw.bindingId) || idOf(fallbackId)
  const projectId = idOf(raw.projectId)
  if (!bindingId || !projectId) return null
  const norm = normalizePath(raw.path)
  if (!norm.ok) return null
  return {
    bindingId,
    projectId,
    path: norm.path,
    pathKind: norm.pathKind,
    createdAt: textOf(raw.createdAt) || null,
    createdBy: textOf(raw.createdBy) || null,
    removedAt: textOf(raw.removedAt) || null,
    removedBy: textOf(raw.removedBy) || null,
    reason: textOf(raw.reason) || null,
    viaSymlink: raw.viaSymlink === true,
  }
}

/** 单条 project 归一：坏条目回 null（不抛）。 */
function normalizeProject(raw, fallbackId) {
  if (!isPlainObject(raw)) return null
  const projectId = idOf(raw.projectId) || idOf(fallbackId)
  const name = typeof raw.name === 'string' ? raw.name.trim() : ''
  if (!projectId || !name) return null
  const project = {
    projectId,
    name,
    createdAt: textOf(raw.createdAt) || null,
    createdBy: textOf(raw.createdBy) || null,
    aliases: normalizeAliases(raw.aliases),
  }
  // ⚠️ `root` / `skeleton` 必须在这里显式搬运，否则会被**静默抹掉**：
  // `posts.js:normalizeBook` 每次读账本、`ledger-identity.js:ensureIdentity` 每次成功写盘都会跑一遍
  // `normalizeProjects()`，白名单外的键全部消失。两个键都是**有才写**（不写 null 默认值），
  // 所以老账本归一后的形状逐字不变。
  const root = normalizePath(raw.root)
  if (root.ok) project.root = root.path
  const skeleton = normalizeSkeleton(raw.skeleton)
  if (skeleton) project.skeleton = skeleton
  return project
}

/**
 * `book.bindings` ⇒ 干净的 `{ [bindingId]: binding }`。**永不抛**：坏条目直接丢弃（硬规矩 9），
 * 合法条目的字段顺序固定（键序即形状，便于 JSON 往返比对）。
 */
export function normalizeBindings(raw) {
  const out = {}
  const src = isPlainObject(raw) ? raw : {}
  for (const [key, value] of Object.entries(src)) {
    try {
      const binding = normalizeBinding(value, key)
      if (binding) out[binding.bindingId] = binding
    } catch {
      /* 坏条目丢弃不炸（硬规矩 9） */
    }
  }
  return out
}

/** `book.projects` ⇒ 干净的 `{ [projectId]: project }`。**永不抛**。 */
export function normalizeProjects(raw) {
  const out = {}
  const src = isPlainObject(raw) ? raw : {}
  for (const [key, value] of Object.entries(src)) {
    try {
      const project = normalizeProject(value, key)
      if (project) out[project.projectId] = project
    } catch {
      /* 坏条目丢弃不炸（硬规矩 9） */
    }
  }
  return out
}

/** 只看**未解绑**的绑定（`removedAt` 为空）。入参可以是脏表，内部先归一。 */
export function activeBindings(bindings) {
  return Object.values(normalizeBindings(bindings)).filter((binding) => !binding.removedAt)
}

/** 生成项目 id：`prj-` + 24 位十六进制（12 字节随机）。 */
export function newProjectId() {
  return `${PROJECT_ID_PREFIX}${randomBytes(12).toString('hex')}`
}

/** 生成绑定 id：`bnd-` + 24 位十六进制（12 字节随机）。 */
export function newBindingId() {
  return `${BINDING_ID_PREFIX}${randomBytes(12).toString('hex')}`
}

/* ------------------------------------------------------------------ 解析（核心） */

/**
 * 路径 ⇒ 项目身份。**唯一**的解析入口。
 *
 * 判据（一条都不能少）：
 *   ① 先 `normalizePath`，失败 ⇒ `reason:'invalid-path'`；
 *   ② 只看 activeBindings，用 `isAncestorPath` + 全等做**最长祖先匹配**（段级，不是字符串前缀）；
 *   ③ 同一长度命中多条 ⇒ `reason:'binding-conflict'`，**绝不猜**；
 *   ④ 没命中 ⇒ `reason:'unbound-path'`，**绝不退回 cwd 目录名**（硬规矩 1）；
 *   ⑤ 命中的 binding 指向不存在的 projectId ⇒ `reason:'unknown-project'`。
 *
 * @returns {{
 *   ok: boolean, reason: string, projectId: string|null, project: string|null,
 *   binding: object|null, matchedLength: number, candidates: string[], detail: string
 * }}
 *   `project` 是项目的 **name**（不是 id）；失败时 `projectId` / `project` / `binding` 一律 null。
 */
export function resolveProjectOfPath(book, rawPath) {
  const norm = normalizePath(rawPath)
  if (!norm.ok) {
    return {
      ok: false,
      reason: 'invalid-path',
      projectId: null,
      project: null,
      binding: null,
      matchedLength: 0,
      candidates: [],
      detail: `路径无法规范化：${norm.error}`,
    }
  }

  const src = isPlainObject(book) ? book : {}
  const projects = normalizeProjects(src.projects)
  const bindings = activeBindings(src.bindings)

  // 最长祖先匹配：按"绑定路径长度"取最大，同长度全部并列（留给冲突判定）。
  let matchedLength = -1
  let hits = []
  for (const binding of bindings) {
    const isExact = binding.path === norm.path
    if (!isExact && !isAncestorPath(binding.path, norm.path)) continue
    const length = binding.path.length
    if (length > matchedLength) {
      matchedLength = length
      hits = [binding]
      continue
    }
    if (length === matchedLength) hits.push(binding)
  }

  if (!hits.length) {
    return {
      ok: false,
      reason: 'unbound-path',
      projectId: null,
      project: null,
      binding: null,
      matchedLength: 0,
      candidates: [],
      detail: `没有任何绑定覆盖「${norm.path}」⇒ 拒绝解析（不拿 cwd 目录名凑项目）。`,
    }
  }

  if (hits.length > 1) {
    const list = hits.map((binding) => `${binding.bindingId}→${binding.projectId}`).join('、')
    return {
      ok: false,
      reason: 'binding-conflict',
      projectId: null,
      project: null,
      binding: null,
      matchedLength,
      candidates: hits.map((binding) => binding.bindingId),
      detail: `「${norm.path}」在同一层级命中 ${hits.length} 条绑定（${list}）⇒ 报冲突，不猜。`,
    }
  }

  const binding = hits[0]
  const project = projects[binding.projectId]
  if (!project) {
    return {
      ok: false,
      reason: 'unknown-project',
      projectId: null,
      project: null,
      binding: null,
      matchedLength,
      candidates: [],
      detail: `命中绑定 ${binding.bindingId}（${binding.path}），但它指向的项目 ${binding.projectId} 不在 projects 里 ⇒ 拒绝解析。`,
    }
  }

  return {
    ok: true,
    reason: 'ok',
    projectId: project.projectId,
    project: project.name,
    binding,
    matchedLength,
    candidates: [],
    detail: `「${norm.path}」命中绑定 ${binding.bindingId}（${binding.path}）⇒ 项目 ${project.name}（${project.projectId}）。`,
  }
}

/* ------------------------------------------------------------------ 变更（永远返回新对象） */

/** 变更函数的失败回执：`book` 原样返回（零写入）。 */
function bindingFailure(book, code, error, detail) {
  return { ok: false, book, binding: null, existing: false, code, error, detail: detail || error }
}

/**
 * 把一个目录绑到一个项目。
 *
 * 前置：`path` 能规范化；`projectId` 在 `book.projects` 里存在；
 *       同一个 path **只许绑一个项目**（已绑到别的项目 ⇒ `{ok:false, code:'BINDING_CONFLICT'}`）；
 *       同 path 同项目重复绑 ⇒ 幂等回旧 binding（`ok:true, existing:true`，零写入）。
 * 已解绑（removedAt 非空）的历史条目不参与冲突判定，也不会被"复活"——重绑会新建一条，
 * 旧条目按历史保留。
 *
 * `viaSymlink` 是**可选**的附加入参（硬规矩 7 需要调用方告知"这个路径里含符号链接，别跟随"）；
 * 缺省 `false`，本函数**从不**自己去读盘判断。
 *
 * 返回的 `book` 是新对象（`projects` / `bindings` 都是新表），入参一个字节都不改（硬规矩 8）。
 */
export function bindPath(book, options) {
  const opts = isPlainObject(options) ? options : {}
  const norm = normalizePath(opts.path)
  if (!norm.ok) {
    return bindingFailure(book, BINDING_CODES.INVALID_PATH, `路径无法规范化：${norm.error}`)
  }
  const projectId = idOf(opts.projectId)
  if (!projectId) {
    return bindingFailure(book, BINDING_CODES.UNKNOWN_PROJECT, '缺少 projectId，无法绑定目录。')
  }
  const src = isPlainObject(book) ? book : {}
  const projects = normalizeProjects(src.projects)
  if (!projects[projectId]) {
    return bindingFailure(
      book,
      BINDING_CODES.UNKNOWN_PROJECT,
      `项目 ${projectId} 不在 projects 里 ⇒ 先建项目再绑目录（不许顺手造一个）。`,
    )
  }

  const bindings = normalizeBindings(src.bindings)
  const samePath = Object.values(bindings).filter((binding) => !binding.removedAt && binding.path === norm.path)
  const mine = samePath.find((binding) => binding.projectId === projectId)
  if (mine) {
    return {
      ok: true,
      book,
      binding: mine,
      existing: true,
      code: null,
      error: null,
      detail: `「${norm.path}」已经绑在项目 ${projectId} 上（绑定 ${mine.bindingId}）⇒ 幂等，本次零写入。`,
    }
  }
  if (samePath.length) {
    const other = samePath[0]
    return {
      ok: false,
      book,
      binding: other,
      existing: false,
      code: BINDING_CODES.BINDING_CONFLICT,
      error: `「${norm.path}」已经绑给项目 ${other.projectId}（绑定 ${other.bindingId}）⇒ 一个目录只能绑一个项目。`,
      detail: `「${norm.path}」已经绑给项目 ${other.projectId}（绑定 ${other.bindingId}）⇒ 一个目录只能绑一个项目。`,
    }
  }

  const binding = {
    bindingId: newBindingId(),
    projectId,
    path: norm.path,
    pathKind: norm.pathKind,
    createdAt: nowIso(opts.now),
    createdBy: textOf(opts.createdBy) || null,
    removedAt: null,
    removedBy: null,
    reason: textOf(opts.reason) || null,
    viaSymlink: opts.viaSymlink === true,
  }
  const next = {
    ...src,
    projects,
    bindings: { ...bindings, [binding.bindingId]: binding },
  }
  return {
    ok: true,
    book: next,
    binding,
    existing: false,
    code: null,
    error: null,
    detail: `已把「${binding.path}」（${binding.pathKind}）绑到项目 ${projectId}。`,
  }
}

/**
 * 解绑一个目录：**不删条目**，只写 `removedAt` / `removedBy` / `reason`（历史保留）。
 * 已经解绑过的 ⇒ 幂等 `{ok:true, existing:true}`，不覆盖第一条解绑时间。
 * `reason` 缺省时保留原值（不把绑定原因抹成 null）。
 */
export function unbindPath(book, options) {
  const opts = isPlainObject(options) ? options : {}
  const src = isPlainObject(book) ? book : {}
  const bindings = normalizeBindings(src.bindings)
  const bindingId = idOf(opts.bindingId)
  const current = bindingId ? bindings[bindingId] : null
  if (!current) {
    return bindingFailure(
      book,
      BINDING_CODES.BINDING_NOT_FOUND,
      `账本里没有绑定 ${bindingId || '（空）'} ⇒ 无法解绑。`,
    )
  }
  if (current.removedAt) {
    return {
      ok: true,
      book,
      binding: current,
      existing: true,
      code: null,
      error: null,
      detail: `绑定 ${bindingId} 已于 ${current.removedAt} 解绑过 ⇒ 幂等，本次零写入。`,
    }
  }
  const removedAt = nowIso(opts.now)
  const updated = {
    ...current,
    removedAt,
    removedBy: textOf(opts.removedBy) || null,
    reason: textOf(opts.reason) || current.reason,
  }
  const next = {
    ...src,
    projects: normalizeProjects(src.projects),
    bindings: { ...bindings, [bindingId]: updated },
  }
  return {
    ok: true,
    book: next,
    binding: updated,
    existing: false,
    code: null,
    error: null,
    detail: `已把「${updated.path}」从项目 ${updated.projectId} 解绑（条目保留，removedAt=${removedAt}）。`,
  }
}

/** 项目名合法性（与岗位名同一套规则）。返回中文原因或 null。 */
function nameProblem(name) {
  if (!name) return '项目名不能为空。'
  if (name.includes(':')) return '项目名里不能包含英文冒号（冒号是「项目:岗位」的分隔符）。'
  if (name.includes('/') || name.includes('\\')) return '项目名里不能包含斜杠。'
  return null
}

/**
 * 建一个项目。**允许没有任何目录**（硬规矩 5：纯账本项目是合法状态）。
 * 同名项目已存在 ⇒ 幂等回旧的（`ok:true, existing:true`，零写入）。
 * 判重口径：`trim` 后原文精确比较（大小写不同视为不同名，与 `identity.js:checkName` 保持同一套"不猜"）。
 */
export function createProject(book, options) {
  const opts = isPlainObject(options) ? options : {}
  const name = typeof opts.name === 'string' ? opts.name.trim() : ''
  const problem = nameProblem(name)
  if (problem) {
    return { ok: false, book, project: null, existing: false, code: BINDING_CODES.INVALID_NAME, error: problem, detail: problem }
  }
  const src = isPlainObject(book) ? book : {}
  const projects = normalizeProjects(src.projects)
  const existing = Object.values(projects).find((project) => project.name === name)
  if (existing) {
    return {
      ok: true,
      book,
      project: existing,
      existing: true,
      code: null,
      error: null,
      detail: `同名项目「${name}」已存在（${existing.projectId}）⇒ 幂等，本次零写入。`,
    }
  }
  const project = {
    projectId: newProjectId(),
    name,
    createdAt: nowIso(opts.now),
    createdBy: textOf(opts.createdBy) || null,
    aliases: normalizeAliases(opts.aliases),
  }
  // 建项目时就能带上项目根 / 骨架（"记住一条事实"那一路要一次写完，别建完再补一次写盘）。
  const root = normalizePath(opts.root)
  if (root.ok) project.root = root.path
  const skeleton = normalizeSkeleton(opts.skeleton)
  if (skeleton) project.skeleton = skeleton
  const next = {
    ...src,
    projects: { ...projects, [project.projectId]: project },
    bindings: normalizeBindings(src.bindings),
  }
  return {
    ok: true,
    book: next,
    project,
    existing: false,
    code: null,
    error: null,
    detail: `已建项目「${project.name}」（${project.projectId}）。`,
  }
}

/* ------------------------------------------------------------------ 迁移 / 过渡期 */

/**
 * 从一批 cwd 生成"按需补绑定"的**候选**（`entries: [{ cwd, hint }]`，hint 是调用方给的候选项目名）。
 *
 * 产物**只是建议**：不写盘、不建 binding、不改任何一段。
 * ⚠️ 绝不自动落地——自动落地等于把旧的"目录名推项目"口径换个地方继续存在。
 *
 * - `suggestions[]`：`{ path, pathKind, cwd, hint, projectId, project, action, detail }`
 *   `action` 两值：`'bind-existing-project'`（hint 命中已有项目）/ `'create-project'`（还没有这个项目）。
 * - `conflicts[]`：`{ path, cwd, hint, code, projectId, bindingId, detail }`，包括
 *   路径无法规范化、路径已绑给**别的**项目、同一目录出现两个不同候选名、命中绑定指向坏项目。
 *   这些一律**不生成建议**（宁可少说，不许猜）。
 * - 已经绑在 hint 同名项目上的 cwd：既不算建议也不算冲突（本来就对）。
 */
export function suggestBindingsFromCwd(book, entries) {
  if (!Array.isArray(entries)) {
    return { ok: false, suggestions: [], conflicts: [], detail: 'entries 必须是数组（[{cwd, hint}]）。' }
  }
  const src = isPlainObject(book) ? book : {}
  const projects = normalizeProjects(src.projects)
  const suggestions = []
  const conflicts = []
  const seen = new Map()

  const cwdTextOf = (value) => (typeof value === 'string' ? value : null)
  const knownByName = (hint) => (hint ? Object.values(projects).find((project) => project.name === hint) || null : null)

  for (const entry of entries) {
    const raw = isPlainObject(entry) ? entry : { cwd: entry }
    const cwd = raw.cwd
    const hint = textOf(raw.hint) || null
    const norm = normalizePath(cwd)
    if (!norm.ok) {
      conflicts.push({
        path: null,
        cwd: cwdTextOf(cwd),
        hint,
        code: BINDING_CODES.INVALID_PATH,
        projectId: null,
        bindingId: null,
        detail: `cwd 无法规范化：${norm.error}`,
      })
      continue
    }

    const resolved = resolveProjectOfPath(src, norm.path)
    if (resolved.ok) {
      // 已绑定：同名（或没给 hint）就是对的，不提建议；给了不同 hint 才是真冲突。
      if (hint && resolved.project !== hint) {
        conflicts.push({
          path: norm.path,
          cwd: cwdTextOf(cwd),
          hint,
          code: BINDING_CODES.BINDING_CONFLICT,
          projectId: resolved.projectId,
          bindingId: resolved.binding ? resolved.binding.bindingId : null,
          detail: `「${norm.path}」已经绑给项目 ${resolved.project}，与候选名 ${hint} 不一致 ⇒ 不自动改绑。`,
        })
      }
      continue
    }
    if (resolved.reason !== 'unbound-path') {
      conflicts.push({
        path: norm.path,
        cwd: cwdTextOf(cwd),
        hint,
        code: resolved.reason === 'binding-conflict' ? BINDING_CODES.BINDING_CONFLICT : BINDING_CODES.UNKNOWN_PROJECT,
        projectId: resolved.projectId,
        bindingId: null,
        detail: resolved.detail,
      })
      continue
    }

    const previous = seen.get(norm.path)
    if (previous) {
      if (previous.hint !== hint) {
        conflicts.push({
          path: norm.path,
          cwd: cwdTextOf(cwd),
          hint,
          code: BINDING_CODES.BINDING_CONFLICT,
          projectId: null,
          bindingId: null,
          detail: `同一个目录出现了两个候选项目名（${previous.hint || '（空）'} / ${hint || '（空）'}）⇒ 只报冲突，不猜。`,
        })
      }
      continue
    }
    seen.set(norm.path, { hint })

    const known = knownByName(hint)
    suggestions.push({
      path: norm.path,
      pathKind: norm.pathKind,
      cwd: cwdTextOf(cwd),
      hint,
      projectId: known ? known.projectId : null,
      project: known ? known.name : null,
      action: known ? 'bind-existing-project' : 'create-project',
      detail: known
        ? `候选：把「${norm.path}」绑到已有项目 ${known.name}（${known.projectId}），需人确认。`
        : `候选：新项目「${hint || '（未命名）'}」的一个目录是「${norm.path}」，需人确认。`,
    })
  }

  return {
    ok: true,
    suggestions,
    conflicts,
    detail: `只生成候选（suggestions ${suggestions.length} 条 / conflicts ${conflicts.length} 条），未写盘、未建绑定。`,
  }
}
