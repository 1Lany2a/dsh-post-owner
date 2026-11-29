/**
 * post-fields.js — **开空岗时手动填写岗位内容**（9916 轮）。
 *
 * 用户要的是：从体系总览的「＋」或快捷菜单的「开新岗位」这一**同一个入口**，
 * 在开岗的同时写下这个岗的内容，而不是先开一个空壳再回来补：
 *
 *   · 岗位职责  → 账本 `post.note`（**复用已有字段**，就是 `set_duty` / `/duty` 维护的那一段）
 *   · 本岗长期目标 / 短期任务 → 岗位工作文件 `progress/<hex>.md` 的两个章节
 *
 * 三条纪律（改动前先读）：
 *   1. **账本归原语，文件归这里**。`openPost` 在事务里提交岗位行（幂等靠 `operationId`）；
 *      文件不是账本的一部分，所以它在**提交之后**单独写，并把"哪些已保存"逐项如实回报——
 *      绝不把"岗开了但文件没写"说成"全部成功"。
 *   2. **只补缺，绝不覆盖**。文件用 `wx`（存在即失败）落盘：重试只会补上缺失的那份，
 *      已有文件一个字都不动（那是别人的工作记录，不是这一次的草稿）。
 *   3. **不猜路径**。项目根只认账本里已确认的那条（`resolveProjectFacts(..., discover:false)`），
 *      拿不到就明说定位不到，不往 cwd 或"大概的目录"里写。
 *
 * 内容格式沿用 `docs/archive/0.8/framework/templates/岗位工作记录.template.md` 的形状（`post-id:` 文件头 +
 * 两个 `## ` 章节），标题必须与 `core/post-context.js` 的 `POST_SECTIONS` **逐字一致**，
 * 否则读回来会是"这一节不存在"。
 */
import fs from 'node:fs'
import path from 'node:path'

import { readBook } from '../../core/posts.js'
import { resolveProjectFacts } from '../../core/project-facts.js'
import { PROGRESS_DIR, isEmptyBody, isInside, progressFileStem, sectionOf, splitSections } from '../../core/post-context.js'
import { CHANGELOG_DIR, projectSkeletonText } from '../../core/project-materials.js'
import { createProjectMain } from '../../core/primitives.js'
import { stateRoot, textOf } from '../../core/shared.js'

/** 章节标题：与 `core/post-context.js` 的 `POST_SECTIONS` 同一份口径（改一处必须改两处）。 */
export const WORK_FILE_SECTIONS = Object.freeze({ longTerm: '本岗长期目标', shortTasks: '短期任务' })

/** 每个字段的上限（按字符算）。超了直接拒，不静默截断——截断会让人以为自己写进去了。 */
export const FIELD_LIMITS = Object.freeze({ note: 4_000, longTerm: 8_000, shortTasks: 12_000 })

/**
 * 规范化提交上来的三个字段。**永不抛**。
 *
 * 返回 `{ok, note, longTerm, shortTasks, problems[]}`：
 *   · `problems` 非空 ⇒ `ok:false`（调用方照它回 400，一个字节都不写）；
 *   · 三个字段都允许是空串（"只填岗位名"的老用法必须继续成立）。
 */
export function normalizeFields(input, forProject = false) {
  const src = input && typeof input === 'object' ? input : {}
  const problems = []
  const read = (key) => {
    const raw = src[key]
    if (raw === undefined || raw === null) return ''
    if (typeof raw !== 'string') {
      problems.push(`${key} 必须是文本`)
      return ''
    }
    /* 只做行尾归一与首尾裁剪：正文内部的空行是用户写的结构，不动。 */
    const value = raw.replace(/\r\n/g, '\n').trim()
    const limit = FIELD_LIMITS[key] ?? 8_000
    if (value.length > limit) problems.push(`${key} 超过 ${limit} 字（实际 ${value.length}）`)
    return value
  }
  const note = read('note')
  const longTerm = read('longTerm')
  const shortTasks = read('shortTasks')
  const projectFields = forProject ? { projectGoal: read('projectGoal'), brief: read('brief') } : {}
  return { ok: problems.length === 0, note, longTerm, shortTasks, ...projectFields, problems }
}

function markdownBody(value) {
  return textOf(value).replace(/^##(?=\s)/gm, '###') || '(empty)'
}

function managedDirectory(directory) {
  fs.mkdirSync(directory, { recursive: true })
  if (!fs.lstatSync(directory).isDirectory()) throw new Error('项目材料位置必须是普通目录。')
}

function writeInitialFile(directory, name, content) {
  const file = path.join(directory, name)
  try {
    fs.writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' })
  } catch (error) {
    if (error?.code !== 'EEXIST' || !fs.lstatSync(file).isFile()) throw error
  }
}

export function createProjectWithMaterials(deps, { name, fields, actorSessionId, operationId }) {
  if (typeof name !== 'string' || !/^[\p{L}\p{N}_-][\p{L}\p{N}_.-]{0,63}$/u.test(name) ||
      name.endsWith('.') || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)) {
    return { ok: false, code: 'INVALID_PROJECT', text: '请输入有效的项目名，可用汉字、字母、数字、连接号和下划线。' }
  }
  const stateDir = stateRoot(deps.config?.stateDir)
  if (!stateDir) return { ok: false, text: '岗位账本路径未配置。' }
  const parent = path.resolve(stateDir, 'projects')
  const root = path.join(parent, name)
  const { note, projectGoal, longTerm, shortTasks, brief } = fields
  const result = createProjectMain(stateDir, {
    name, root, actorSessionId, operationId, fields: { note, projectGoal, longTerm, shortTasks, brief },
    securityEnabled: deps.config?.securityLog !== false,
  })
  if (!result.ok) return { ...result, text: result.message }
  try {
    managedDirectory(parent)
    managedDirectory(root)
    /* 2026-11-28（B6 补齐项1）：PROJECT.md 骨架与 `/project fill` **同源** ——
       都走 core/project-materials.js 的 projectSkeletonText()。
       以前这里手写一份、bootstrap.js 里又写一份，两边会慢慢长成两种形状。
       「保留表单已填内容」= goal / constraints / crossPost 有值就写进去，没值写 (empty)。 */
    writeInitialFile(root, 'PROJECT.md', projectSkeletonText({
      name,
      goal: projectGoal,
      crossPost: brief,
    }))
    /* 2026-11-28（B6 补齐项2）：项目变更记录改用 **changelog/ 目录**（B6 第 67 行）。
       旧的 `CHANGELOG.md` 不再新建——那是插件自己的发版史格式，不适用于项目变更记录。
       目录先只建空的：**只建立规则和模板，真实内容由负责人写**。
       模板随插件放在 templates/，这里不把模板正文塞进项目（项目里只放自己的记录）。 */
    managedDirectory(path.join(root, CHANGELOG_DIR))
    const progress = path.join(root, PROGRESS_DIR)
    managedDirectory(progress)
    writeInitialFile(progress, `${progressFileStem(result.postId)}.md`, workFileText(result.postId, {
      longTerm: markdownBody(longTerm), shortTasks: markdownBody(shortTasks),
    }))
  } catch {
    return { ...result, ok: false, retryable: true, text: `${result.message} 项目材料未写全，可用同一操作号补齐。`, root }
  }
  return { ...result, text: `${result.message}\n材料目录 ${root}`, root }
}

/** 有内容需要落到岗位工作文件里吗（两个文件段都空 ⇒ 不建文件，与老行为逐字一致）。 */
export function needsWorkFile(fields) {
  return Boolean(textOf(fields && fields.longTerm) || textOf(fields && fields.shortTasks))
}

/**
 * 岗位工作文件的正文：文件头 + 两个章节。
 *
 * 没有内容的章节写 `(empty)`：读侧（`isEmptyBody`）把它显示成"明确暂无任务"，
 * 与"没写这一节"区分开——后者会被读侧记成缺项。
 */
export function workFileText(postId, fields) {
  const longTerm = textOf(fields && fields.longTerm) || '(empty)'
  const shortTasks = textOf(fields && fields.shortTasks) || '(empty)'
  return [
    `post-id: ${textOf(postId)}`,
    '',
    `## ${WORK_FILE_SECTIONS.longTerm}`,
    '',
    longTerm,
    '',
    `## ${WORK_FILE_SECTIONS.shortTasks}`,
    '',
    shortTasks,
    '',
  ].join('\n')
}

/**
 * 把两个文件段写进岗位工作文件。**只补缺，不覆盖**。
 *
 * @param deps   `{config}`（要 `stateDir`）
 * @param input  `{project, postId, longTerm, shortTasks}`
 * @returns 永不抛，形状：
 *   · `{status:'written', file, relPath, bytes}`            写入成功
 *   · `{status:'exists', file, relPath}`                    文件已存在（重试/别人已建），一个字没动
 *   · `{status:'blocked', reason, message}`                  定位不到项目根（不猜路径）
 *   · `{status:'failed', reason, message}`                   写盘失败
 */
export function writeWorkFile(deps, input) {
  const opts = input && typeof input === 'object' ? input : {}
  const postId = textOf(opts.postId)
  const project = textOf(opts.project)
  if (!postId || !project) return { status: 'blocked', reason: 'invalid-args', message: '缺少 postId 或 project，无法定位岗位工作文件' }

  const dir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
  if (!dir) return { status: 'blocked', reason: 'state-not-configured', message: 'stateDir 未配置，读不到项目根' }
  const ledger = readBook(dir)
  if (!ledger || ledger.ok !== true) return { status: 'blocked', reason: 'ledger-corrupted', message: '账本读不动，无法确认项目根' }

  /* 只认账本里**已确认**的项目根：`discover:false` 是刻意的——开岗时顺手去扫盘找目录，
     等于把"写错地方"的风险引进一次界面点击。 */
  const facts = resolveProjectFacts({ book: ledger.book, project, discover: false })
  const root = textOf(facts && facts.root)
  if (!root) {
    return {
      status: 'blocked',
      reason: 'project-root-unknown',
      message: `项目 ${project} 在账本里还没有已确认的材料根 ⇒ 本岗长期目标 / 短期任务没有可写的位置（不猜路径）`,
    }
  }

  const file = path.join(root, PROGRESS_DIR, `${progressFileStem(postId)}.md`)
  if (!isInside(root, file)) {
    return { status: 'blocked', reason: 'outside-root', message: `岗位工作文件解析结果不在项目根内（${file}）⇒ 拒绝写入` }
  }
  const relPath = `${PROGRESS_DIR}/${progressFileStem(postId)}.md`
  try {
    managedDirectory(path.dirname(file))
  } catch (error) {
    return { status: 'failed', reason: 'write-failed', message: `岗位工作目录不可写：${error?.message || String(error)}`, file, relPath }
  }
  try {
    const content = workFileText(postId, { longTerm: markdownBody(opts.longTerm), shortTasks: markdownBody(opts.shortTasks) })
    fs.writeFileSync(file, content, { encoding: 'utf8', flag: 'wx' })
    return { status: 'written', file, relPath, bytes: Buffer.byteLength(content, 'utf8') }
  } catch (error) {
    if (error && error.code === 'EEXIST') return { status: 'exists', file, relPath }
    return { status: 'failed', reason: 'write-failed', message: `写岗位工作文件失败：${(error && error.message) || String(error)}`, file, relPath }
  }
}

/**
 * 读项目现有的「项目共同目标」（开岗表单要**显示**它，而不是让开岗去改它）。
 *
 * 为什么不复用 `readPostContext`：那个入口按**岗位**判权限，开岗时岗位还不存在。
 * 这里只读项目材料里的这一节，不判岗位权限（调用方已由宿主所有者门禁把住）。
 *
 * 返回 `{ok, project, goal, source, reason}`：读不到时 `goal:null` + `reason`，绝不编一个空目标。
 */
export function readProjectGoal(deps, project) {
  const name = textOf(project)
  if (!name) return { ok: false, project: '', goal: null, source: null, reason: 'missing-project' }
  const dir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
  if (!dir) return { ok: false, project: name, goal: null, source: null, reason: 'state-not-configured' }
  const ledger = readBook(dir)
  if (!ledger || ledger.ok !== true) return { ok: false, project: name, goal: null, source: null, reason: 'ledger-corrupted' }
  const facts = resolveProjectFacts({ book: ledger.book, project: name, discover: false })
  const root = textOf(facts && facts.root)
  if (!root) return { ok: false, project: name, goal: null, source: null, reason: 'project-root-unknown' }
  const file = textOf(facts.skeleton && facts.skeleton.paths ? facts.skeleton.paths.projectFile : '') || path.join(root, 'PROJECT.md')
  if (!isInside(root, file)) return { ok: false, project: name, goal: null, source: null, reason: 'project-file-outside-root' }
  try {
    const text = fs.readFileSync(file, 'utf8')
    const body = sectionOf(splitSections(text), '项目共同目标')?.body || ''
    const goal = isEmptyBody(body) ? null : body
    return { ok: true, project: name, goal, source: file, reason: goal ? null : 'project-goal-missing' }
  } catch (error) {
    return { ok: false, project: name, goal: null, source: file, reason: (error && error.code) || 'project-file-unreadable' }
  }
}

/**
 * 把"这次开岗写了什么"拼成给人看的一段（`/hub/manage` 的回执文本）。
 *
 * 关键：**分开说**账本与文件。用户要能一眼看出"岗开了、职责写了、但文件没写成"，
 * 而不是被一句"开岗成功"糊过去。
 */
export function describeOpenResult(fields, material) {
  const lines = [`岗位职责：${textOf(fields && fields.note) ? '已写入账本（post.note）' : '留空（以后可用 /duty 补）'}`]
  const status = material && material.status ? material.status : 'skipped'
  if (status === 'skipped') {
    const both = !textOf(fields && fields.longTerm) && !textOf(fields && fields.shortTasks)
    lines.push(both ? '本岗长期目标 / 短期任务：留空，未建岗位工作文件' : '本岗长期目标 / 短期任务：没有可写内容')
  } else if (status === 'written') {
    const which = [textOf(fields && fields.longTerm) ? '本岗长期目标' : null, textOf(fields && fields.shortTasks) ? '短期任务' : null]
      .filter(Boolean)
      .join(' / ')
    lines.push(`${which}：已写入岗位工作文件 ${material.relPath}`)
  } else if (status === 'exists') {
    lines.push(`本岗长期目标 / 短期任务：岗位工作文件已存在（${material.relPath}），这次没有覆盖它`)
  } else if (status === 'blocked') {
    lines.push(`本岗长期目标 / 短期任务：**没写成** —— ${material.message}`)
  } else {
    lines.push(`本岗长期目标 / 短期任务：**没写成** —— ${(material && material.message) || '写盘失败'}`)
  }
  lines.push('项目共同目标：未修改（沿用项目现有值，开岗不会改整个项目）')
  return lines.join('\n')
}
