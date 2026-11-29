/**
 * dsh-domain-bridge — 岗位台文件段的**受控写入点**（2026-11-17 晚 V30 收口）。
 *
 * 为什么要有这一层：前两轮把「本岗长期目标 / 短期任务 / 项目共同目标」的保存交给会话提示，
 * 读版本**到不了实际写入的地方**——页面再小心，真正落盘的是模型的手。这一层把三件事绑在一起：
 *
 *   ① **主体**：调用方必须给出**活会话**，执行由宿主注入的 `exec.agent.id` 判权限；
 *   ② **版本**：页面读到的文件摘要 + 章节摘要必须与落盘前一致，不一致就**不写**并回当前内容；
 *   ③ **幂等**：同一个 `operationId` 重试只写一次（回放上次结果），不会重复追加。
 *
 * 落盘规则：只替换目标章节的正文，**文件头与其它章节逐字不动**（按行切片，不重新排版整个文件）。
 * 串行化：读-比-写整段在 `withFileLock(<目标文件>)` 里，跨进程也只有一把锁。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { authorityOf, readBook, resolvePost } from '../../core/posts.js'
import { readPostContext } from '../../core/post-context.js'
import { parsePhases, preserveProjectPhases } from '../../core/project-materials.js'
import { stateRoot, textOf } from '../../core/shared.js'
import { withFileLock } from '../../core/fsx.js'
import { workFileText } from './post-fields.js'
import { tool } from './tools.js'

/**
 * 受控保存的段（与 B6 三节骨架、前端交接契约同一套名字）。
 *
 * 2026-11-29（第一阶段复核）：补上 `projectConstraints` / `projectCrossPost` 两段。
 * 上一版只有 `projectGoal` 一段能写 PROJECT.md，可派工要求**三节都要能由项目主受控保存**；
 * 这三段走的是**同一条**读版本 + 章节切片路径（`source:'project'`），没有任何新机制。
 */
export const SEGMENTS = {
  projectGoal: { title: '项目共同目标', source: 'project', where: 'PROJECT.md#项目共同目标' },
  projectConstraints: { title: '项目约束', source: 'project', where: 'PROJECT.md#项目约束' },
  projectCrossPost: { title: '跨岗事项', source: 'project', where: 'PROJECT.md#跨岗事项' },
  longTerm: { title: '本岗长期目标', source: 'work', where: 'progress/<hex>.md#本岗长期目标' },
  shortTasks: { title: '短期任务', source: 'work', where: 'progress/<hex>.md#短期任务' },
}

const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest('hex')

/** 章节摘要的唯一算法：`标题 + '\n' + 去首尾空白的正文`（读取侧与写入侧必须同一份）。 */
export function sectionDigestOf(title, bodyText) {
  return sha256(`${title}\n${textOf(bodyText).trim()}`)
}

/** 文件摘要：整份文本**原样**（不能 trim —— 末尾换行也是文件的一部分，trim 过就和读取侧算不到一起）。 */
export function fileDigestOf(text) {
  return sha256(text === null || text === undefined ? '' : String(text))
}

/**
 * 把 Markdown 按 `## 标题` 切成章节，**保留每一行的原始字节**（含行尾），
 * 这样拼回去时目标章节之外的东西一个字节都不会变。
 */
export function parseSections(source) {
  /* **不能**用 `textOf`：它会 trim，把文件末尾的换行吃掉，拼回去就改了文件。 */
  const text = source === null || source === undefined ? '' : String(source)
  /* 按行切但**保留行尾**：`text.match(/[^\n]*\n|[^\n]+/g)` 比 split 稳——
     `split(/(?<=\n)/)` 在末行会把换行丢掉（实测：结尾 `b1\n` 变成 `b1`），
     拼回去就悄悄改了文件末尾。 */
  const lines = text.match(/[^\n]*\n|[^\n]+/g) || []
  const sections = []
  let current = null
  for (let index = 0; index < lines.length; index += 1) {
    const bare = lines[index].replace(/\r?\n$/, '')
    const hit = /^##\s+(.+?)\s*$/.exec(bare)
    if (hit) {
      if (current) sections.push({ ...current, bodyEnd: index })
      current = { title: hit[1], titleIndex: index, bodyStart: index + 1 }
      continue
    }
  }
  if (current) sections.push({ ...current, bodyEnd: lines.length })
  for (const section of sections) {
    const bodyLines = lines.slice(section.bodyStart, section.bodyEnd)
    section.bodyText = bodyLines.join('')
    section.trimmed = section.bodyText.trim()
    section.sha256 = sectionDigestOf(section.title, section.trimmed)
  }
  return { text, lines, sections, eol: /\r\n/.test(text) ? '\r\n' : '\n' }
}

/** 只替换目标章节正文；章节不存在时追加到文件末尾（新增一节，不动别人）。 */
export function spliceSection(text, title, nextBody) {
  const parsed = parseSections(text)
  const eol = parsed.eol
  const lines = parsed.lines.slice()
  const body = textOf(nextBody).replace(/\r\n/g, '\n').trim()
  const bodyLines = body === '' ? [] : body.split('\n').map((line) => `${line}${eol}`)
  const target = parsed.sections.find((section) => section.title === title)
  if (!target) {
    const tailBlank = lines.length && lines[lines.length - 1].trim() !== '' ? [eol] : []
    const appended = [...tailBlank, `## ${title}${eol}`, eol, ...bodyLines]
    if (bodyLines.length) appended.push(eol)
    return { ok: true, created: true, text: lines.join('') + appended.join('') }
  }
  const head = lines.slice(0, target.bodyStart)
  const rest = lines.slice(target.bodyEnd)
  const middle = [...bodyLines]
  if (bodyLines.length) middle.push(eol)
  return { ok: true, created: false, text: [...head, ...middle, ...rest].join('') }
}

/** 受控写入的账：`operationId → 上次结果`（幂等用；只留最近 200 条）。 */
function opsFile(stateDir) {
  return path.join(stateDir, 'desk-ops.json')
}

function readOps(stateDir) {
  try {
    const raw = fs.readFileSync(opsFile(stateDir), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && parsed.ops && typeof parsed.ops === 'object' ? parsed : { version: 1, ops: {} }
  } catch {
    return { version: 1, ops: {} }
  }
}

function writeOps(stateDir, book) {
  const entries = Object.entries(book.ops || {})
  const trimmed = entries.slice(Math.max(0, entries.length - 200))
  fs.writeFileSync(opsFile(stateDir), `${JSON.stringify({ version: 1, ops: Object.fromEntries(trimmed) }, null, 2)}\n`, 'utf8')
}

/** 目标文件（绝对路径）：项目共同目标 → PROJECT.md；其余两段 → 岗位工作文件。 */
function targetFileOf(context, segment) {
  const meta = SEGMENTS[segment]
  if (!meta) return null
  if (meta.source === 'project') {
    return textOf(context && context.project && context.project.projectFile) || null
  }
  return textOf(context && context.own && context.own.path) || null
}

/**
 * 谁能改哪一段（**权限矩阵的唯一实现**，测试 `desk-permission-matrix.test.mjs` 逐格钉住）。
 *
 * 2026-11-29（第一阶段派工）修正的**误导文案**：
 *   这一段原来对 `longTerm/shortTasks` 写的是「同项目项目主代维护（岗位空缺时）」，
 *   但代码里并没有判 `ownerSessionId === ''`——同项目项目主**在岗与否都能写**。
 *   项目主已明确：**保持这个行为**（协作上项目主维护目标与优先级，现任维护执行进展），
 *   所以这里改文案、不改放行条件，并把矩阵写成测试防回退。
 *
 * | 主体 | projectGoal / projectConstraints / projectCrossPost | longTerm / shortTasks |
 * | --- | --- | --- |
 * | 体系主 | 可 | 可 |
 * | 同项目项目主 | 可 | 可（**在岗岗位也可**，代维护） |
 * | 本岗现任 | 否（只能提修订） | 可 |
 * | 他岗负责人 | 否 | 否 |
 * | 跨项目项目主 | 否 | 否 |
 * | 无岗 | 否 | 否 |
 */
function authorityAllowsSegment(book, post, segment, sessionId) {
  const authority = authorityOf(book, sessionId)
  if (!authority) return { ok: false, why: `会话 ${sessionId} 在账本里没有任何任职 ⇒ 不改文件` }
  if (authority.layer === 'system') return { ok: true, why: '体系主岗' }
  const sameProject = textOf(authority.project) && textOf(authority.project) === textOf(post.project)
  if (SEGMENTS[segment] && SEGMENTS[segment].source === 'project') {
    if (authority.layer === 'project' && sameProject) return { ok: true, why: `同项目项目主维护${SEGMENTS[segment].title}` }
    return { ok: false, why: `${SEGMENTS[segment].title}只由体系主 / 同项目项目主维护（岗位负责人只能提修订，不能直接写共用目标）` }
  }
  if (textOf(post.ownerSessionId) === textOf(sessionId)) return { ok: true, why: '本岗现任维护本岗记录' }
  /* 文案修正点：不再说「岗位空缺时」——它在岗也放行，这是已确认的协作口径。 */
  if (authority.layer === 'project' && sameProject) return { ok: true, why: '同项目项目主代维护本岗记录（在岗与否都可以）' }
  return { ok: false, why: '本岗长期目标 / 短期任务由现任维护（或体系主 / 同项目项目主）' }
}

/**
 * 受控保存一段。**同步**（锁是同步的），永不给"半成功"：
 * 权限、版本、章节定位任何一项不过 ⇒ `wrote:false` 且文件一个字节都不动。
 */
export function saveSegment(deps, input) {
  const config = (deps && deps.config) || {}
  const stateDir = stateRoot(textOf(config.stateDir))
  const postId = textOf(input && input.postId)
  const segment = textOf(input && input.segment)
  const sessionId = textOf(input && input.sessionId)
  const operationId = textOf(input && input.operationId)
  const nextText = textOf(input && input.text)
  const expectedFileSha = textOf(input && input.expectedFileSha)
  const expectedSectionSha = textOf(input && input.expectedSectionSha)
  /* 唯一允许“文件还不存在”的入口：空岗（或刚开、还没建工作文件的岗）补填。
     它不是“不校验版本”：页面读到的是“文件不存在”，提交的文件摘要必须是空内容的摘要。 */
  const createMissing = input && input.createMissing === true
  const meta = SEGMENTS[segment]
  const deny = (code, message, extra) => ({ ok: false, code, message, operationId: operationId || null, wrote: false, zeroWrite: true, ...(extra || {}) })

  if (!stateDir) return deny('STATE_NOT_CONFIGURED', 'stateDir 未配置，写不了文件')
  if (!meta) return deny('SEGMENT_UNKNOWN', `不认识的文件段：${segment || '(空)'}（可选：${Object.keys(SEGMENTS).join(' / ')}）`)
  if (!postId) return deny('POST_NOT_FOUND', '没有给 postId')
  if (!sessionId) return deny('SUBJECT_REQUIRED', '没有给执行主体（活会话 id）')
  if (!operationId) return deny('OPERATION_ID_REQUIRED', '没有给操作标识：受控写入必须能识别"同一次保存"，否则重试会重复落盘')
  if (!expectedFileSha) return deny('READ_VERSION_REQUIRED', '没有给读到的文件摘要：不接受"不校验版本"的写入')
  if (!nextText.trim()) return deny('TEXT_EMPTY', '正文是空的；清空章节请显式说明（这里不做静默清空）')

  const bookRead = readBookBookOf(deps)
  if (!bookRead.ok) return deny('LEDGER_CORRUPTED', `读不到账本：${bookRead.error || 'unknown'}`)
  const found = resolvePost(bookRead.book, { postId })
  const post = found && found.post ? found.post : null
  if (!post) return deny('POST_NOT_FOUND', `账本里没有 ${postId}`)
  if (post.terminatedAt) return deny('POST_TERMINATED', `岗位 ${post.postId} 已终结，不能再改它的材料`)

  const allowed = authorityAllowsSegment(bookRead.book, post, segment, sessionId)
  if (!allowed.ok) return deny('AUTHORITY_DENIED', allowed.why, { postId: post.postId })

  // 章节定位与目标文件：读路径本身就是唯一来源（`readPostContext` 也给路径）
  const context = readPostContext({ stateDir, postId: post.postId, actorSessionId: sessionId })
  if (context && context.ok === false) return deny(context.code || 'READ_FAILED', context.message, { postId: post.postId })
  const file = targetFileOf(context, segment)
  if (!file) return deny('FILE_NOT_FOUND', '定位不到目标文件（项目根或岗位工作文件还没确认）', { postId: post.postId })

  const locked = withFileLock(`${file}.desk-save`, () => {
    let current = ''
    let fileCreated = false
    try {
      current = fs.readFileSync(file, 'utf8')
    } catch (error) {
      /* 岗位工作文件还不存在时，只有 `createMissing` 这一条路可以建它（空岗补填）。
         其它情况（项目文件、路径读不动）保持原样：定位不到就如实拒绝，不猜位置。 */
      if (error && error.code === 'ENOENT' && createMissing === true && meta.source === 'work') {
        fileCreated = true
        current = ''
      } else {
        return deny('FILE_NOT_FOUND', `读不到 ${file}：${error.message}`, { postId: post.postId, file })
      }
    }
    const currentFileSha = fileDigestOf(current)
    const parsed = parseSections(current)
    const section = parsed.sections.find((row) => row.title === meta.title) || null
    const currentSectionSha = section ? section.sha256 : null

    const ops = readOps(stateDir)
    const replayed = ops.ops[operationId]
    if (replayed && replayed.postId === post.postId && replayed.segment === segment) {
      return {
        ok: true,
        code: null,
        message: `这次保存已经写过了（同一操作号 ${operationId}），没有重复落盘`,
        operationId,
        replayed: true,
        wrote: false,
        zeroWrite: true,
        postId: post.postId,
        segment,
        file,
        relPath: relPathOf(file, context),
        fileSha256: replayed.fileSha256,
        sectionSha256: replayed.sectionSha256,
      }
    }

    if (currentFileSha !== expectedFileSha) {
      return {
        ok: false,
        code: 'VERSION_CONFLICT',
        message: `文件已经变了（你读到 ${expectedFileSha.slice(0, 12)}…，现在是 ${currentFileSha.slice(0, 12)}…）⇒ 没有写。` +
          '下面是当前内容，你写的东西还在编辑器里；确认后再提交一次。',
        operationId,
        wrote: false,
        zeroWrite: true,
        postId: post.postId,
        segment,
        file,
        relPath: relPathOf(file, context),
        current: { fileSha256: currentFileSha, sectionSha256: currentSectionSha, text: section ? section.trimmed : '' },
      }
    }
    if (section && expectedSectionSha && section.sha256 !== expectedSectionSha) {
      return {
        ok: false,
        code: 'SECTION_CONFLICT',
        message: `这一节已经被别人改过（你读到 ${String(expectedSectionSha).slice(0, 12)}…，现在是 ${section.sha256.slice(0, 12)}…）⇒ 没有写。`,
        operationId,
        wrote: false,
        zeroWrite: true,
        postId: post.postId,
        segment,
        file,
        relPath: relPathOf(file, context),
        current: { fileSha256: currentFileSha, sectionSha256: section.sha256, text: section.trimmed },
      }
    }

    /* 新建文件时先补齐**文件头 + 两个章节**，再只替换目标章节：
       少了 `post-id:` 文件头，读侧会判成“这份文件不属于这个岗位”而拒绝解释。 */
    const keepPhases = segment === 'projectGoal' && input.replaceProjectPhases !== true
    const previousBody = section?.bodyText || ''
    const body = keepPhases
      ? preserveProjectPhases(previousBody, nextText)
      : nextText
    const spliced = spliceSection(fileCreated ? workFileText(post.postId, {}) : current, meta.title, body)
    if (spliced.ok !== true) return deny('SPLICE_FAILED', '章节切片失败', { postId: post.postId, file })
    const after = parseSections(spliced.text).sections.find((row) => row.title === meta.title) || null
    if (keepPhases) {
      const visibleStages = new Set(parsePhases(after?.bodyText).map(({ title }) => title))
      const unavailable = parsePhases(previousBody).find(({ title }) => !visibleStages.has(title))
      if (unavailable) {
        return deny('PROJECT_PHASE_UNREADABLE', `草稿会使阶段「${unavailable.title}」无法从项目共同目标读取。请检查代码块与章节标题。`, {
          postId: post.postId, file, current: { fileSha256: currentFileSha, text: section?.trimmed || '' },
        })
      }
    }
    const temp = `${file}.${process.pid}.${Date.now()}.tmp`
    try {
      if (fileCreated) fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(temp, spliced.text, 'utf8')
      fs.renameSync(temp, file)
    } catch (error) {
      try {
        fs.rmSync(temp, { force: true })
      } catch {
        /* 尽力清理 */
      }
      return deny('WRITE_FAILED', `写文件失败：${error.message}`, { postId: post.postId, file })
    }
    const fileSha256 = fileDigestOf(spliced.text)
    const sectionSha256 = after ? after.sha256 : null
    ops.ops[operationId] = {
      postId: post.postId,
      segment,
      at: new Date().toISOString(),
      fileSha256,
      sectionSha256,
    }
    try {
      writeOps(stateDir, ops)
    } catch {
      /* 账写不进去不影响这次落盘；重试时最多多写一次（已在回执里可见） */
    }
    return {
      ok: true,
      code: null,
      message: `已更新 ${post.postId} 的「${meta.title}」（只改这一节，其它章节逐字未动）`,
      operationId,
      replayed: false,
      wrote: true,
      zeroWrite: false,
      postId: post.postId,
      segment,
      title: meta.title,
      /* 把权限理由带出去：不给的话，`authorityAllowsSegment` 算出的 `why` 谁也用不上，
         "同项目项目主能不能写在岗岗位"这种问题就只能在代码里查。
         （2026-11-29：这条是反向注入时发现——测试想断言文案，却无从观察。） */
      authorizedBy: allowed.why,
      file,
      relPath: relPathOf(file, context),
      created: spliced.created === true || fileCreated,
      fileSha256,
      sectionSha256,
      bytes: Buffer.byteLength(spliced.text, 'utf8'),
    }
  })

  if (!locked || locked.ok !== true) {
    if (locked && locked.value) return locked.value
    return deny('WRITE_LOCKED', `拿不到写入锁（${(locked && locked.reason) || 'unknown'}），这次没有写`, { postId: post.postId })
  }
  return locked.value
}

/** 读账本（与 desk.js 的 bookOf 同一口径：`{ok, book, error}`）。 */
function readBookBookOf(deps) {
  const dir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
  return readBook(dir)
}

/** 回执里给相对路径（掉到项目根之外就给绝对路径）。 */
function relPathOf(file, context) {
  const root = textOf(context && context.project && context.project.root)
  if (!root) return file
  const rel = path.relative(root, file)
  return rel && !rel.startsWith('..') ? rel.split(path.sep).join('/') : file
}

/**
 * 注册受控保存工具 `desk_save_segment`。
 *
 * 为什么做成**工具**而不是路由里直接写文件：这样执行主体由宿主注入（`exec.agent.id`），
 * 和 `/duty`、`board({postId})` 走同一条执行链——网页拿不到活 Agent 就写不了。
 * 岗位台路由只是把请求转交给 `tools.execute`，自己不碰文件。
 */
export function registerDeskSaveTool(ctx, deps) {
  const tools = (() => {
    try {
      return typeof ctx?.get === 'function' ? ctx.get('tools') : null
    } catch {
      return null
    }
  })()
  if (!tools || typeof tools.register !== 'function') return () => {}
  const definition = tool(
    'desk_save_segment',
    '**岗位台受控保存**：只改岗位工作文件或 PROJECT.md 的**一个章节**（项目共同目标 / 项目约束 / 跨岗事项 / 本岗长期目标 / 短期任务）。' +
      '提交时必须带页面读到的文件摘要与章节摘要；版本对不上就不写并回当前内容。同一个 `operationId` 重试只落盘一次。' +
      '文件头和其它章节逐字不动。保存项目共同目标时保留未提交的阶段条目，修改已有阶段请提交完整条目。' +
      '职责不走这里（用 `set_duty` / `/duty`）。',
    {
      postId: { type: 'string', description: '岗位 id（项目:岗位名）' },
      segment: { type: 'string', enum: Object.keys(SEGMENTS), description: '哪一段：projectGoal / projectConstraints / projectCrossPost / longTerm / shortTasks' },
      text: { type: 'string', description: '这一节的**新正文**（只写这一节，不含标题行）' },
      replaceProjectPhases: { type: 'boolean', description: '仅 projectGoal 使用。明确替换阶段清单时传 true，并在正文中提供完整的阶段清单。' },
      expectedFileSha: { type: 'string', description: '页面读到的**文件**摘要（sha256）；不接受缺省' },
      expectedSectionSha: { type: 'string', description: '页面读到的**这一节**摘要（sha256）；可选，但给了就必须一致' },
      operationId: { type: 'string', description: '这次保存的操作标识；重试请沿用同一个' },
    },
    async (args) => saveSegment(deps, { ...(args || {}), sessionId: textOf(args && args.sessionId) }),
  )
  /* 主体只能来自宿主：`exec.agent.id`。参数里的任何"我是谁"一律不认。 */
  const base = definition.execute.bind(definition)
  definition.execute = async (args, exec) =>
    saveSegment(deps, {
      postId: args && args.postId,
      segment: args && args.segment,
      text: args && args.text,
      expectedFileSha: args && args.expectedFileSha,
      expectedSectionSha: args && args.expectedSectionSha,
      replaceProjectPhases: args && args.replaceProjectPhases,
      operationId: args && args.operationId,
      sessionId: exec && exec.agent ? textOf(exec.agent.id) : '',
    })
  try {
    return tools.register(definition)
  } catch (error) {
    console.warn(`[dsh-domain-bridge] desk_save_segment 工具没注册上：${error?.message || String(error)}`)
    return () => {}
  }
}
