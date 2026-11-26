/**
 * post-context.js — **岗位正文的唯一读取路径**（B1 D1/D3 的后端落点）。
 *
 * 为什么单独一个文件、而不是塞进 `board.js`：
 *   · `board.js` 是"全体系概况"（任何会话都能看，里面没有正文）；这里是"某个岗位的正文"，
 *     **默认只有现任和有权管理它的主体能读**（B1 D3 第 3 条）。两者权限口径不同，混在一个
 *     函数里迟早会有人拿概况那条宽松判据来读正文。
 *   · 正文来源跨两处：项目根的 `PROJECT.md`（项目共同目标）和项目根 `progress/<hex>.md`
 *     （本岗长期目标 + 短期任务）。定位规则属于 B6（已确认的项目根），读取与校验属于 B1。
 *     `board({postId})`、`/context`、任后交付摘要都调这一个函数 —— 一份规则，三个入口。
 *
 * 三条纪律：
 *   1. **只读**：不建目录、不写账本、不创建岗位文件。缺文件就报缺，不"顺手建一份"。
 *   2. **权限先于内容**：现任（账本 `ownerSessionId`）或有管理权限的主体（`canManage` 的
 *      `handoff` 一格：体系主 / 同项目项目主）才读；无岗、前任、他岗一律拒绝，且不返回正文。
 *   3. **路径必须落在已确认的项目根内**：文件名是完整 `postId` 的 UTF-8 小写十六进制，
 *      文件头 `post-id:` 必须与岗位一致。越界、文件名不符、文件头不符都**明确失败**，
 *      绝不去猜"大概是这个文件"。
 *
 * 「缺文件」与「明确的暂无任务」是两件事（B1 D1）：前者 `status:'missing'`（未知），
 * 后者 `status:'empty'`（已知空闲）。调用方必须分开显示。
 */

import fs from 'node:fs'
import path from 'node:path'
import { POST_ACTIONS, canManage } from './authority.js'
import { normalizeProjects } from './bindings.js'
import { resolveProjectFacts } from './project-facts.js'
import { authorityOf, readBook, resolvePost } from './posts.js'
import { stateRoot } from './shared.js'

/* ------------------------------------------------------------------ 常量 */

/** 岗位工作文件目录（项目根下，B1 D1 / B6 §目录与最小模板）。 */
export const PROGRESS_DIR = 'progress'
/** 文件头的键（读取时校验，写入由现任按模板维护）。 */
export const PROGRESS_HEADER_KEY = 'post-id'
/** 项目共同目标里要读的章节（顺序即展示顺序）。 */
export const PROJECT_SECTIONS = Object.freeze(['项目共同目标', '项目约束', '跨岗事项'])
/** 旧模板里的章节：保留兼容读取（B6 §初始化与材料边界）。 */
export const PROJECT_LEGACY_SECTIONS = Object.freeze(['当前状态', '下一步'])
/** 岗位文件里要读的章节。 */
export const POST_SECTIONS = Object.freeze({ longTerm: '本岗长期目标', shortTasks: '短期任务' })

/* ------------------------------------------------------------------ 小工具 */

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function readTextSafe(file) {
  try {
    return { ok: true, text: fs.readFileSync(file, 'utf8'), error: null }
  } catch (error) {
    return { ok: false, text: null, error: error && error.code ? String(error.code) : 'read-failed' }
  }
}

function statSafe(file) {
  try {
    return fs.statSync(file)
  } catch {
    return null
  }
}

/**
 * 完整 `postId` → `progress/` 里的文件名主干（UTF-8 字节的小写十六进制）。
 *
 * 为什么不用"岗位名"或"项目名-岗位名"：Windows 大小写归并、`:` `/` 是非法字符、
 * 长名字会被截断——三种情况都会让两个不同岗位落到同一个路径上。十六进制编码没有这些问题，
 * 且长度只随 postId 增长（postId 本身很短）。
 */
export function progressFileStem(postId) {
  const raw = textOf(postId)
  if (!raw) return ''
  return Buffer.from(raw, 'utf8').toString('hex').toLowerCase()
}

/** 岗位工作文件相对项目根的路径（`progress/<hex>.md`）。 */
export function progressRelPath(postId) {
  const stem = progressFileStem(postId)
  return stem ? `${PROGRESS_DIR}/${stem}.md` : ''
}

/**
 * 把 Markdown 按二级标题切成章节（`## 标题`）。正文保留原样（含列表与缩进）。
 * 只认 `## `（两个井号 + 空格）：`# 标题` 是文档标题，`### ` 是章节内的子条目。
 */
export function splitSections(markdown) {
  const text = String(markdown ?? '')
  const lines = text.split(/\r?\n/)
  const sections = []
  let current = null
  for (const line of lines) {
    const match = /^##\s+(.+?)\s*$/.exec(line)
    if (match && !line.startsWith('###')) {
      current = { title: match[1], body: [] }
      sections.push(current)
      continue
    }
    if (current) current.body.push(line)
  }
  return sections.map((section) => ({ title: section.title, body: section.body.join('\n').trim() }))
}

/** 按标题取章节（标题去掉首尾空白后**完全相等**才算；不做模糊匹配，避免"项目目标"命中"项目共同目标"）。 */
export function sectionOf(sections, titles) {
  const wanted = (Array.isArray(titles) ? titles : [titles]).map((title) => textOf(title))
  for (const section of Array.isArray(sections) ? sections : []) {
    if (wanted.includes(textOf(section.title))) return section
  }
  return null
}

/**
 * 解析岗位文件头。返回 `{ postId, line, error }`：
 *   · 找到 `post-id: <值>` ⇒ `{postId:值}`
 *   · 没有这一行 ⇒ `{error:'header-missing'}`
 *   · 值不是合法岗位 id 形状（没有 `:`） ⇒ `{error:'header-invalid'}`
 */
export function parseProgressHeader(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  for (const line of lines) {
    const trimmed = line.trim()
    if (!trimmed) continue
    const match = /^post-id\s*[：:]\s*(.+?)\s*$/i.exec(trimmed)
    if (!match) continue
    const value = match[1].replace(/^`|`$/g, '').trim()
    if (!value) return { postId: null, line: trimmed, error: 'header-invalid' }
    if (!value.includes(':')) return { postId: value, line: trimmed, error: 'header-invalid' }
    return { postId: value, line: trimmed, error: null }
  }
  return { postId: null, line: null, error: 'header-missing' }
}

/** 章节正文是否只是"空"（空白、`(empty)`、`（空）`、`暂无`）——用来区分"暂无任务"与"没写这一节"。 */
export function isEmptyBody(body) {
  const clean = String(body ?? '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/^(empty|none|todo|tbd|\(empty\)|（空）|暂无|无)\s*$/gim, '')
    .trim()
  return clean.length === 0
}

/** 路径是否在根内（含根本身）。用 `path.resolve` 比较，避免 `..` 与符号链接字面量绕过。 */
export function isInside(root, target) {
  const base = textOf(root)
  const abs = textOf(target)
  if (!base || !abs) return false
  const rel = path.relative(path.resolve(base), path.resolve(abs))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/* ------------------------------------------------------------------ 主入口 */

/**
 * 读一个岗位的正文。**永不抛**：所有失败都折成 `{ok:false, code, message, detail}`。
 *
 * @param {object} input
 * @param {string} [input.stateDir]     状态目录（没给 `book` 时按它读账本，内部走 `stateRoot()`）
 * @param {object} [input.book]         账本对象（调用方已经读过时传进来，免得同一次操作读两遍）
 * @param {string} input.postId         目标岗位
 * @param {string} input.actorSessionId 读取者会话 id（权限判定唯一来源）
 *
 * @returns {object} 成功形状：
 * ```
 * {
 *   ok:true, postId, revision, ownerSessionId, revisionOk:true,
 *   as: {sessionId, role:'owner'|'manager'},
 *   duty:     {text, source:'posts.json#post.note', empty},
 *   project:  {name, root, rootSource, projectFile, projectFileExists,
 *              sections:{项目共同目标,项目约束,跨岗事项}, legacy:{当前状态,下一步}, gaps:[]},
 *   own:      {relPath, path, status:'present'|'missing'|'invalid',
 *              longTerm:{text, empty}, shortTasks:{text, empty}, header, gaps:[]},
 *   gaps:     [{code, message, path?}],
 *   summary:  string
 * }
 * ```
 */
export function readPostContext(input = {}) {
  const opts = isPlainObject(input) ? input : {}
  const postId = textOf(opts.postId)
  const actor = textOf(opts.actorSessionId)
  if (!postId) return fail('POST_NOT_FOUND', '没有给 postId，读不了岗位正文', { reason: 'missing-post-id' })
  if (!actor) return fail('AUTHORITY_DENIED', '拿不到调用者会话 id，无法判定读取权限', { reason: 'no-actor' })

  // ── 1. 账本（新鲜读取）
  let book = isPlainObject(opts.book) ? opts.book : null
  if (!book) {
    const dir = stateRoot(opts.stateDir)
    if (!dir) return fail('LEDGER_CORRUPTED', 'stateDir 未配置，读不到账本')
    const read = readBook(dir)
    if (!read || read.ok !== true) return fail('LEDGER_CORRUPTED', `账本读不懂（${textOf(read && read.code) || 'unknown'}）`)
    book = read.book
  }
  const found = resolvePost(book, { postId })
  if (!found.post) return fail(found.code || 'POST_NOT_FOUND', found.reason || `账本里没有 ${postId}`, { postId })
  if (found.code) {
    return fail(found.code, `岗位 ${found.post.postId} 已终结（${textOf(found.post.terminatedAt) || '时间未知'}），不再有分发中的工作正文`, {
      postId: found.post.postId,
      detail: { reason: 'terminated' },
    })
  }
  const post = found.post

  // ── 2. 权限：现任 或 有管理权限的主体（`handoff` 一格：体系主 / 同项目项目主）
  const owner = textOf(post.ownerSessionId)
  const authority = authorityOf(book, actor)
  const isOwner = owner !== '' && owner === actor
  const isManager = canManage(authority, post, POST_ACTIONS.HANDOFF, { actor })
  if (!isOwner && !isManager) {
    return fail(
      'AUTHORITY_DENIED',
      owner
        ? `岗位 ${post.postId} 现在由 ${owner} 任职；正文只对现任和有权管理它的人开放（体系主 / 同项目项目主）。`
        : `岗位 ${post.postId} 现在是空岗：正文只对有权管理它的人开放（体系主 / 同项目项目主）。`,
      { postId: post.postId, detail: { reason: 'not-owner-nor-manager', owner: owner || null } },
    )
  }

  // ── 3. 材料定位（B6：只认账本里已确认的项目根与骨架位置）
  const facts = resolveProjectFacts({ book, project: post.project, discover: false })
  const gaps = []
  const projectEntry = Object.values(normalizeProjects(book.projects)).find(
    (entry) => textOf(entry.name).toLowerCase() === textOf(post.project).toLowerCase(),
  )
  if (!facts.root) {
    gaps.push({ code: 'project-root-unknown', message: `项目 ${post.project} 在账本里没有已确认的材料根 ⇒ 项目目标与岗位文件都定位不到（不猜路径）` })
  } else if (!projectEntry || !textOf(projectEntry.root)) {
    gaps.push({ code: 'project-root-unconfirmed', message: `项目 ${post.project} 的材料根来自绑定/线索（${facts.rootSource}），尚未记账确认` })
  }
  if (facts.root && !facts.skeleton) {
    gaps.push({ code: 'project-file-unconfirmed', message: `项目 ${post.project} 还没记下 PROJECT.md 的相对位置 ⇒ 只按标准位置（项目根/PROJECT.md）读` })
  }

  // ── 4. 项目共同目标
  const projectOut = {
    name: post.project,
    root: facts.root || null,
    rootSource: facts.rootSource || 'none',
    projectFile: facts.skeleton && facts.skeleton.paths ? facts.skeleton.paths.projectFile : null,
    projectFileExists: false,
    sections: {},
    legacy: {},
    gaps: [],
  }
  if (facts.root && projectOut.projectFile) {
    const stat = statSafe(projectOut.projectFile)
    const exists = Boolean(stat && !stat.isDirectory())
    projectOut.projectFileExists = exists
    if (!exists) {
      projectOut.gaps.push({ code: 'project-file-missing', message: `项目共同目标文件不存在：${projectOut.projectFile}`, path: projectOut.projectFile })
    } else if (!isInside(facts.root, projectOut.projectFile)) {
      projectOut.gaps.push({ code: 'project-file-outside-root', message: `PROJECT.md 解析结果不在项目根内（${projectOut.projectFile}）⇒ 拒绝读取`, path: projectOut.projectFile })
    } else {
      const read = readTextSafe(projectOut.projectFile)
      if (!read.ok) {
        projectOut.gaps.push({ code: 'project-file-unreadable', message: `项目共同目标文件读不动（${read.error}）`, path: projectOut.projectFile })
      } else {
        const sections = splitSections(read.text)
        for (const title of PROJECT_SECTIONS) {
          const hit = sectionOf(sections, title)
          projectOut.sections[title] = hit ? { text: hit.body, empty: isEmptyBody(hit.body) } : null
          if (!hit) projectOut.gaps.push({ code: `project-section-missing:${title}`, message: `PROJECT.md 里没有「${title}」这一节`, path: projectOut.projectFile })
        }
        for (const title of PROJECT_LEGACY_SECTIONS) {
          const hit = sectionOf(sections, title)
          if (hit) projectOut.legacy[title] = { text: hit.body, empty: isEmptyBody(hit.body) }
        }
      }
    }
  }

  // ── 5. 本岗工作文件（项目根下 progress/<hex>.md）
  const own = {
    relPath: progressRelPath(post.postId),
    path: null,
    status: 'missing',
    header: null,
    longTerm: null,
    shortTasks: null,
    gaps: [],
  }
  if (facts.root) {
    own.path = path.join(facts.root, PROGRESS_DIR, `${progressFileStem(post.postId)}.md`)
    if (!isInside(facts.root, own.path)) {
      own.status = 'invalid'
      own.gaps.push({ code: 'post-file-outside-root', message: `岗位文件解析结果不在项目根内（${own.path}）⇒ 拒绝读取`, path: own.path })
    } else {
      const stat = statSafe(own.path)
      if (!stat || stat.isDirectory()) {
        own.status = 'missing'
        own.gaps.push({ code: 'post-file-missing', message: `本岗工作文件还没建立：${own.relPath}（与"明确暂无任务"不同：这是未知）`, path: own.path })
        /* 2026-11-16（B1 真机验收抓到的）：骨架根不是项目根时（`PROJECT.md` 在子目录），
           会话很容易把 `progress/<hex>.md` 落到**骨架根**下——它刚读过的就是那个目录。
           契约位置是**项目根**（B1 D1 / B6 §目录与最小模板），所以这里不读那份文件，
           但要**明确报出来**：否则一个人永远不知道自己写对了没有。 */
        if (facts.skeleton && facts.skeleton.absRoot && facts.skeleton.absRoot !== facts.root) {
          const stray = path.join(facts.skeleton.absRoot, PROGRESS_DIR, `${progressFileStem(post.postId)}.md`)
          const strayStat = statSafe(stray)
          if (strayStat && !strayStat.isDirectory()) {
            own.gaps.push({
              code: 'post-file-wrong-location',
              message: `在骨架根下发现同名文件：${stray} —— 契约位置是**项目根**下的 ${own.relPath}；两份文件会让"哪份是正式记录"说不清，请把内容移到契约位置后删掉那一份`,
              path: stray,
            })
          }
        }
      } else {
        const read = readTextSafe(own.path)
        if (!read.ok) {
          own.status = 'invalid'
          own.gaps.push({ code: 'post-file-unreadable', message: `岗位文件读不动（${read.error}）`, path: own.path })
        } else {
          const header = parseProgressHeader(read.text)
          own.header = header
          if (header.error === 'header-missing') {
            own.status = 'invalid'
            own.gaps.push({ code: 'post-file-header-missing', message: `岗位文件没有 \`${PROGRESS_HEADER_KEY}:\` 文件头 ⇒ 无法确认它属于 ${post.postId}，拒绝按本岗记录解释`, path: own.path })
          } else if (header.error) {
            own.status = 'invalid'
            own.gaps.push({ code: 'post-file-header-invalid', message: `岗位文件头不合法（${header.line}）`, path: own.path })
          } else if (textOf(header.postId) !== post.postId) {
            own.status = 'invalid'
            own.gaps.push({ code: 'post-file-post-mismatch', message: `岗位文件头写的是 ${header.postId}，与目标岗位 ${post.postId} 不符 ⇒ 拒绝读取`, path: own.path })
          } else {
            own.status = 'present'
            const sections = splitSections(read.text)
            const longTerm = sectionOf(sections, POST_SECTIONS.longTerm)
            const shortTasks = sectionOf(sections, POST_SECTIONS.shortTasks)
            own.longTerm = longTerm
              ? { text: longTerm.body, empty: isEmptyBody(longTerm.body) }
              : null
            own.shortTasks = shortTasks
              ? { text: shortTasks.body, empty: isEmptyBody(shortTasks.body) }
              : null
            if (!longTerm) own.gaps.push({ code: 'post-section-missing:本岗长期目标', message: `岗位文件里没有「${POST_SECTIONS.longTerm}」这一节`, path: own.path })
            if (!shortTasks) own.gaps.push({ code: 'post-section-missing:短期任务', message: `岗位文件里没有「${POST_SECTIONS.shortTasks}」这一节（缺节 ≠ 暂无任务）`, path: own.path })
          }
        }
      }
    }
  }

  const dutyText = typeof post.note === 'string' ? post.note : ''
  const context = {
    ok: true,
    postId: post.postId,
    name: post.name,
    project: post.project,
    layer: post.layer,
    revision: post.revision,
    ownerSessionId: owner || null,
    state: owner ? 'staffed' : 'vacant',
    as: { sessionId: actor, role: isOwner ? 'owner' : 'manager' },
    duty: { text: dutyText, source: 'posts.json#post.note', empty: textOf(dutyText) === '' },
    project: projectOut,
    own,
    gaps: [...gaps, ...projectOut.gaps, ...own.gaps],
  }
  context.summary = renderPostContext(context)
  if (context.duty.empty) {
    context.gaps.push({ code: 'duty-empty', message: '岗位职责（post.note）是空的：现任看不到"这个岗该管什么"' })
  }
  return context
}

function fail(code, message, extra = {}) {
  return { ok: false, code, message, ...extra }
}

/* ------------------------------------------------------------------ 人话摘要 */

/** 章节正文压成一行（交付摘要用；**不改原文**，只做展示）。 */
function oneLine(text, limit = 240) {
  const clean = String(text ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    // 去掉 Markdown 列表/引用标记，保留内容——摘要里出现一排 `-` 只是噪音。
    .map((line) => line.replace(/^[-*+]\s+/, '').replace(/^>\s+/, ''))
    .join('；')
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean
}

/**
 * 把读取结果渲染成交付用摘要（任后投递、`/context` 回执、`board({postId})` 的 `summary`）。
 * 顺序固定（B1 §开场与接续工作的内容）：任职 → 职责 → 项目目标 → 本岗目标 → 短期任务 → 缺项。
 */
export function renderPostContext(context) {
  const view = isPlainObject(context) ? context : {}
  if (view.ok !== true) return ''
  const lines = []
  lines.push(`岗位：${view.postId}（${textOf(view.name)}，${textOf(view.layer)} 层，版本 ${view.revision}）`)
  lines.push(`任职：${view.ownerSessionId ? `现任 ${view.ownerSessionId}` : '空岗'}`)
  lines.push(`职责：${view.duty && view.duty.empty ? '（账本里没有写职责）' : oneLine(view.duty && view.duty.text)}`)
  const goal = view.project && view.project.sections ? view.project.sections['项目共同目标'] : null
  lines.push(`项目共同目标：${goal && !goal.empty ? oneLine(goal.text) : '（未读到）'}`)
  const coordination = view.project?.sections?.['跨岗事项']
  if (view.layer !== 'domain' && coordination && !coordination.empty) {
    lines.push(`跨岗事项：${oneLine(coordination.text, 800)}`)
  }
  if (view.project && view.project.legacy && view.project.legacy['当前状态']) {
    lines.push(`当前状态（旧章节，兼容读取）：${oneLine(view.project.legacy['当前状态'].text, 160)}`)
  }
  lines.push(`本岗长期目标：${view.own && view.own.longTerm && !view.own.longTerm.empty ? oneLine(view.own.longTerm.text) : '（未记录）'}`)
  const tasks = view.own && view.own.shortTasks
  lines.push(
    `短期任务：${
      !tasks
        ? '（岗位文件里没有这一节）'
        : tasks.empty
          ? '（明确暂无任务）'
          : oneLine(tasks.text, 400)
    }`,
  )
  if (view.own && view.own.status === 'missing') lines.push(`岗位工作文件：还没建立（${view.own.relPath}）`)
  if (view.own && view.own.status === 'invalid') lines.push(`岗位工作文件：不可用（见回执 gaps）`)
  const gaps = Array.isArray(view.gaps) ? view.gaps.filter((gap) => gap && gap.code !== 'duty-empty') : []
  if (gaps.length) lines.push(`缺项：${gaps.map((gap) => gap.code).join('、')}`)
  return lines.join('\n')
}
