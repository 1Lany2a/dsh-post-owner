/**
 * dsh-post-owner — 账本身份段（`systemId` / `projects` / `bindings`）的**唯一写入口**。
 *
 * 权力：决定「这个账本属于哪个体系」「体系里有哪些项目」「哪些目录绑到哪个项目」。
 * 依赖：`./bindings.js`（纯函数绑定表）、`node:crypto`（生成 id）。**不碰宿主、不碰 ctx**。
 * 可改状态：**只改内存里的 book 对象**；落盘由调用方（`transact` / `migrate`）负责。
 *
 * ── 为什么要有这个文件（迁移阶梯阶段 1，2026-11-06）────────────────────────────
 * 今天「项目身份」是**从 cwd 目录名推算**出来的（`identity.js:210 projectOfCwd`）。这条口径有四个
 * 已经实测过的问题：目录改名身份就变、同名目录在不同父目录撞成一个、一个项目多工作目录表达不了、
 * 会话 cwd 经常是子目录直接推错。
 *
 * 解法是把项目身份变成**记录下来的绑定**。但账本加段这件事必须**分两步走**，不能一步到位：
 *
 *   阶段 1（本文件）**只写不读**：每次成功写盘时顺手把三段补齐（`systemId` 生成一次、
 *     `projects` / `bindings` 为空表）。**行为逐字不变**——所有既有判定仍然走 cwd 推算。
 *     这样老版本插件读到新账本只会忽略这三段（`normalizeBook` 用 `{...src}` 展开，
 *     未知顶层字段原样保留），而新版本读老账本会在第一次写盘时补齐。
 *
 *   阶段 2（后续）**双读对账**：`bindings` 优先、cwd 兜底，两路结果逐项比对，差异清单必须为空
 *     才允许进阶段 3。这一半的钩子已经在本文件里备好（见 `reconcileProjectOfPath`）。
 *
 * 为什么不一次做完：阶段 1 一旦出问题，回滚只需要忽略这三段（老代码本来就不读它们）；
 * 阶段 2 出问题则意味着"某个会话突然认错了项目"，那会直接影响权限判定。**先让数据存在，
 * 再让数据生效**，这两件事的风险不是一个量级。
 *
 * ── 三条硬规矩 ────────────────────────────────────────────────────────────────
 *   1. `systemId` **只生成一次**，之后永不改写（删 dsh、重装、换机都不变）。
 *   2. 本文件**永不删**任何键：补段只做 `if (!has) set`，绝不覆盖已有值。
 *   3. **幂等**：对同一本账反复调用，结果逐字节一致（除了首次的 `systemId` 生成）。
 */

import { randomBytes } from 'node:crypto'
import { emptyBindings, emptyProjects, normalizeBindings, normalizeProjects } from './bindings.js'

/** 体系身份的前缀（与 `prj-` / `bnd-` 同一套形状约定）。 */
export const SYSTEM_ID_PREFIX = 'sys-'

/** 账本里由本模块拥有的三个顶层键。**别的地方不许直接写它们。** */
export const IDENTITY_KEYS = Object.freeze(['systemId', 'projects', 'bindings'])

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function nowIso() {
  return new Date().toISOString()
}

/** 生成一个体系 id（`sys-` + 24 位十六进制）。 */
export function newSystemId() {
  return `${SYSTEM_ID_PREFIX}${randomBytes(12).toString('hex')}`
}

/**
 * 把三段补齐到 book 上。**就地改 book 并返回它**（与 `transact` 的 `plan(book)` 约定一致）。
 *
 * 只补缺失的部分：
 *   · `systemId` 没有 ⇒ 生成一个；已有 ⇒ **一个字都不动**；
 *   · `projects` 没有 ⇒ 空表；已有 ⇒ 过一遍 `normalizeProjects`（坏条目丢弃，不炸）；
 *   · `bindings` 没有 ⇒ 空表；已有 ⇒ 过一遍 `normalizeBindings`。
 *
 * 永不抛：`book` 不是对象 ⇒ 原样返回（调用方自己会判）。
 */
export function ensureIdentity(book, options = {}) {
  if (!isPlainObject(book)) return book
  const now = textOf(options.now) || nowIso()
  if (!textOf(book.systemId)) {
    book.systemId = newSystemId()
    book.systemIdCreatedAt = now
    book.systemIdCreatedBy = textOf(options.actorSessionId) || null
  }
  book.projects = isPlainObject(book.projects) ? normalizeProjects(book.projects) : emptyProjects()
  book.bindings = isPlainObject(book.bindings) ? normalizeBindings(book.bindings) : emptyBindings()
  return book
}

/**
 * 只读投影：这本账的身份现状。给 `doctor`、CLI `identity` 与将来的 GUI 用。
 * **不改 book**（与 `ensureIdentity` 的区别就在这一条）。
 */
export function readIdentity(book) {
  if (!isPlainObject(book)) {
    return {
      ok: false,
      systemId: null,
      systemIdCreatedAt: null,
      projects: {},
      bindings: {},
      activeBindings: [],
      counts: { projects: 0, bindings: 0, activeBindings: 0 },
      error: '账本不是对象',
    }
  }
  const projects = isPlainObject(book.projects) ? normalizeProjects(book.projects) : {}
  const bindings = isPlainObject(book.bindings) ? normalizeBindings(book.bindings) : {}
  const active = Object.values(bindings).filter((row) => !textOf(row.removedAt))
  return {
    ok: true,
    systemId: textOf(book.systemId) || null,
    systemIdCreatedAt: textOf(book.systemIdCreatedAt) || null,
    projects,
    bindings,
    activeBindings: active,
    counts: { projects: Object.keys(projects).length, bindings: Object.keys(bindings).length, activeBindings: active.length },
    error: null,
  }
}

/**
 * 阶段 2 的钩子：**双读对账**（今天只产出对照结果，**不改变任何判定**）。
 *
 * 为什么现在就写：阶段 2 真正启用时，最容易出的事故是"绑定表算出来的项目和 cwd 推出来的不一致，
 * 而没人知道差在哪"。这个函数让差异**在启用之前**就能被观测——跑一段时间，差异清单一直是空的，
 * 才敢把 `bindings` 提成主口径。
 *
 * @param book  账本（含 bindings 段）
 * @param cwd   会话工作目录
 * @param projectOfCwd  旧的 cwd 推算函数（注入，保持本文件不依赖 identity.js，避免循环）
 * @returns {{agree, bindingProject, cwdProject, bindingReason, source}}
 *   `source` 恒为 `'cwd'`——**今天判定仍然走 cwd**，这个字段是为了阶段 2 一眼看出"什么时候切换的"。
 */
export function reconcileProjectOfPath(book, cwd, projectOfCwd) {
  const identity = readIdentity(book)
  const cwdProject = typeof projectOfCwd === 'function' ? (projectOfCwd(cwd) || null) : null
  let bindingProject = null
  let bindingReason = 'no-bindings'
  if (identity.activeBindings.length) {
    // 延迟 import：bindings.js 是纯函数模块，这里用动态 import 会让本函数变成异步，
    // 所以改成由调用方注入解析器更干净——但为了"今天就能用"，留一条同步路径：
    // 只做**精确路径**匹配（阶段 2 的正则会做最长祖先匹配，这里只做对账用的保守近似）。
    const hit = identity.activeBindings.find((row) => textOf(row.path) && textOf(row.path) === textOf(cwd))
    if (hit) {
      const project = identity.projects[hit.projectId]
      bindingProject = project ? project.name : null
      bindingReason = project ? 'ok' : 'unknown-project'
    } else {
      bindingReason = 'unbound-path'
    }
  }
  return {
    agree: bindingProject !== null && bindingProject === cwdProject,
    bindingProject,
    cwdProject,
    bindingReason,
    source: 'cwd',
  }
}
