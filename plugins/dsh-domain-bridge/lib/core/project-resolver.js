/**
 * project-resolver.js — 「这个 cwd 属于哪个项目」的**唯一解析入口**（迁移阶梯 · 阶段 2）。
 *
 * 权力：决定一次调用里「项目是谁」。它是 `bindings` 与 `cwd 目录名`两把尺子的**唯一合流点**。
 * 依赖：`./bindings.js`（纯函数绑定表）、`./identity.js`（`projectOfCwd` 兜底推算）。
 *       两者都在 core 内，**不碰宿主、不碰 ctx、不读 process.cwd**。
 * 可改状态：**什么都不改**。纯函数 + 只读入参，不落盘、不建目录、不取锁。
 *
 * ── 为什么要有这个文件（阶段 2 的题眼）──────────────────────────────────────────
 * 阶段 1（`ledger-identity.js:ensureIdentity`）已经让账本带上了 `projects` / `bindings` 两段，
 * 但**只写不读**——所有判定仍走"cwd 目录名小写"。那一步刻意不动行为，因为"某个会话突然认错项目"
 * 会直接影响权限判定。
 *
 * 阶段 2 要做的是让绑定**生效**，但必须带着三道保险：
 *   ① **绑定优先、cwd 兜底**：绑了就以绑定为准；没绑才退回目录名。今天真实账本的 `bindings` 是
 *      空表 ⇒ 全部走兜底 ⇒ **行为逐字不变**。绑定是主人显式写下的声明，比目录名可信，但
 *      "没有声明"不等于"声明错了"，所以兜底必须留着。
 *   ② **对账可观测**：两把尺子都算得出的场合，把结论**并排记下来**（`reconcile`）。差异不是错误，
 *      是"该看一眼"的信号；差异清单一直是空的，才敢进阶段 3 删掉兜底。
 *   ③ **有歧义时不许换尺子**：绑定表报冲突 / 指向不存在的项目 ⇒ **直接拒绝解析**，
 *      **绝不退回 cwd**。退回等于"绑定说了不算，目录名说了算"，那就会在主人明确声明之后
 *      悄悄用另一把尺子——这是阶段 2 最危险的一类 bug。
 *
 * ── 三种 `source` 的准确含义 ───────────────────────────────────────────────────
 *   `'binding'`   绑定命中（最长祖先）。**即使与 cwd 不一致，也以绑定为准**。
 *   `'cwd'`       没有绑定盖住这个路径 ⇒ 退回目录名（今天的主路径）。
 *   `'unresolved'` 算不出项目：路径非法 / 绑定冲突 / 绑定指向坏项目 / cwd 拿不到。
 *                 **调用方必须把它当"没有项目"处理，不许自己再猜一次。**
 *
 * ── 刻意不做 ──────────────────────────────────────────────────────────────────
 *   · 不批量导入 `workspace.json` 生成绑定（D9：那等于把宿主运行态提升成身份源）。
 *   · 不自动补绑定（`suggestBindingsFromCwd` 只给建议，落不落地由人决定）。
 *   · 不在这里读账本（`readBook` 由调用方做，失败语义也更清楚：读不到就传 `book:null`）。
 *   · 没有新增任何阈值 / 上限 / 超时。
 */

import { projectOfCwd } from './identity.js'
import { resolveProjectOfPath as resolveBindingOfPath } from './bindings.js'
import { readBook } from './posts.js'
import { stateRoot } from './shared.js'

/**
 * 绑定解析的失败原因里，**哪些允许退回 cwd**。其余一律视为"有声明但读不懂" ⇒ 拒绝解析。
 *
 * `'no-book'` 也在列，理由：账本不存在（全新体系 / 纯 CLI 目录）时压根没有绑定表可读，
 * 这不是"声明读不懂"，而是"还没有声明"。把它当拒绝会让全新安装直接不可用。
 * ⚠️ 但**账本存在却读不懂**（`bookError` 有值）不在列——那是数据损坏，投降比表态更危险。
 */
export const CWD_FALLBACK_REASONS = Object.freeze(['no-bindings', 'unbound-path', 'no-book'])

/** 解析来源的三种取值（机器面只认这三个字面量）。 */
export const PROJECT_SOURCES = Object.freeze(['binding', 'cwd', 'unresolved'])

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

/**
 * 解析一个路径属于哪个项目。**永不抛**。
 *
 * @param book   账本（可以 `null`＝读不到 / 还没建账）。**本函数不读盘**。
 * @param cwd    会话工作目录。
 * @param options `{ bookError?: string }` —— 调用方读账本失败时把原因带进来，回执原样透出。
 * @returns {{
 *   ok: boolean, project: string|null, projectId: string|null, source: string,
 *   isSystemRoot: boolean, reason: string, binding: object|null,
 *   reconcile: {agree: boolean|null, bindingProject: string|null, cwdProject: string|null, detail: string},
 *   bookError: string|null
 * }}
 */
export function resolveProject(book, cwd, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const bookError = textOf(opts.bookError) || null
  const cwdProject = (() => {
    const resolved = projectOfCwd(cwd)
    return { project: resolved.project || null, isSystemRoot: resolved.isSystemRoot === true }
  })()

  // 账本读不到 ⇒ 只能兜底。如实标 bookError，不假装"没有绑定"。
  // ⚠️ 但**账本存在却读不懂**（bookError 有值）时理由记为 `book-unreadable` —— 那不在兜底白名单里
  // ⇒ 走上面的"有歧义时不许换尺子"分支，拒绝解析。损坏的账本不该让任何人悄悄换一把尺子。
  const binding = isPlainObject(book) ? resolveBindingOfPath(book, cwd) : null
  const bindingProject = binding && binding.ok === true ? textOf(binding.project) || null : null
  const bindingReason = binding ? textOf(binding.reason) || 'unknown' : bookError ? 'book-unreadable' : 'no-book'

  const reconcile = {
    agree: null,
    bindingProject,
    cwdProject: cwdProject.project,
    detail: '',
  }
  // 对账只在两把尺子**都算得出东西**时才有意义：
  //   · 两边都有 ⇒ 比一比（这才是"差异"）；
  //   · 只有 cwd ⇒ 没绑，谈不上对账（null，不是 false——把"没声明"记成"声明错了"会制造假差异）；
  //   · 只有 binding ⇒ 真差异（绑定说了项目，目录名推不出），记 false。
  if (bindingProject && cwdProject.project) {
    reconcile.agree = bindingProject === cwdProject.project
    reconcile.detail = reconcile.agree
      ? `两路一致：绑定与目录名都指向 ${bindingProject}`
      : `**两路不一致**：绑定说 ${bindingProject}，目录名说 ${cwdProject.project}（以绑定为准）`
  } else if (bindingProject && !cwdProject.project) {
    reconcile.agree = false
    reconcile.detail = `绑定说 ${bindingProject}，但 cwd 推不出项目（cwd 为空或非法）`
  } else if (!bindingProject && cwdProject.project) {
    reconcile.agree = null
    reconcile.detail = `没有绑定覆盖这个路径 ⇒ 走目录名兜底（${cwdProject.project}）`
  } else {
    reconcile.detail = '两路都算不出项目'
  }

  if (bindingProject) {
    return {
      ok: true,
      project: bindingProject,
      projectId: textOf(binding.projectId) || null,
      source: 'binding',
      isSystemRoot: cwdProject.isSystemRoot,
      reason: 'binding-hit',
      binding: binding.binding || null,
      reconcile,
      bookError,
    }
  }

  // 有声明但读不懂 ⇒ **拒绝解析**，不退回目录名。见文件头"有歧义时不许换尺子"。
  if (!CWD_FALLBACK_REASONS.includes(bindingReason)) {
    return {
      ok: false,
      project: null,
      projectId: null,
      source: 'unresolved',
      isSystemRoot: cwdProject.isSystemRoot,
      reason: bindingReason,
      binding: null,
      reconcile,
      bookError,
    }
  }

  // 没绑定（或压根没有绑定表）⇒ 兜底。这是今天的主路径。
  if (cwdProject.project) {
    return {
      ok: true,
      project: cwdProject.project,
      projectId: null,
      source: 'cwd',
      isSystemRoot: cwdProject.isSystemRoot,
      reason: bookError ? 'cwd-fallback-book-error' : 'cwd-fallback',
      binding: null,
      reconcile,
      bookError,
    }
  }

  return {
    ok: false,
    project: null,
    projectId: null,
    source: 'unresolved',
    isSystemRoot: cwdProject.isSystemRoot,
    reason: 'no-project',
    binding: null,
    reconcile,
    bookError,
  }
}

/**
 * 便捷投影：只要项目名（绝大多数调用点只用这一个字段）。
 * 与 `resolveProject` 同一次判定，**不是第二套逻辑**——只是少返回几个字段。
 */
export function projectNameOf(book, cwd, options = {}) {
  const resolved = resolveProject(book, cwd, options)
  return resolved.ok ? resolved.project : null
}

/**
 * **适配层最常用的那一个入口**：给 stateDir 与 cwd，自己读账本、自己解析。
 *
 * 为什么要包一层：阶段 2 之后"项目是什么"必须看账本里的绑定。每个调用点各写一遍
 * `readBook` + `resolveProject` 会产生 N 份不一致的错误处理（有的兜底、有的抛），
 * 而"读账本失败"正是最需要口径统一的地方。这里把它收成一处：
 *   · 账本**不存在**（全新体系 / 纯 CLI 目录）⇒ 当 `no-book`，走 cwd 兜底；
 *   · 账本**存在但读不懂** ⇒ 传 `bookError` 进去，结果是 `unresolved`（拒绝解析，不许换尺子）。
 *
 * 依赖 `./posts.js`（只为 `readBook`）。**本函数不改任何状态，也不建目录。**
 */
export function resolveProjectForState(stateDir, cwd) {
  // ⚠️ 必须先过 `stateRoot()`：部署配置里通常**不写** stateDir（默认值 `<home>/state` 由它解析）。
  // 直接拿 `config.stateDir` 去 readBook 会得到"stateDir 未配置"⇒ 一律 unresolved ⇒
  // 绑定永远不生效，而单测（直接喂真实目录）全绿 —— 这是实测踩到的静默失败。
  const dir = stateRoot(stateDir)
  let read = null
  try {
    read = readBook(dir)
  } catch (error) {
    read = { ok: false, code: 'LEDGER_CORRUPTED', error: error && error.message ? error.message : String(error), book: null }
  }
  if (read && read.ok === true) return resolveProject(read.book, cwd)
  const code = textOf(read && read.code) || 'LEDGER_CORRUPTED'
  const detail = textOf(read && read.error) || code
  return resolveProject(null, cwd, { bookError: `${code}: ${detail}` })
}

/**
 * 把一次解析结果压成给人的一句话（GUI / 回执用）。**不改任何状态**。
 */
export function describeResolution(resolved) {
  const r = isPlainObject(resolved) ? resolved : {}
  const source = textOf(r.source) || 'unresolved'
  if (source === 'binding') return `项目 ${r.project}（来源：绑定表${r.reconcile && r.reconcile.agree === false ? '，⚠️ 与目录名不一致' : ''}）`
  if (source === 'cwd') return `项目 ${r.project}（来源：cwd 目录名兜底）`
  return `项目未知（${textOf(r.reason) || 'unresolved'}）`
}
