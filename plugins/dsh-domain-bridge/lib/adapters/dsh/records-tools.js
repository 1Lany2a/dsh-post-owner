/**
 * records-tools.js — 「变更记录」与「岗位工作断点」的**受控写入工具**（2026-11-29 第一阶段）。
 *
 * 为什么必须做成工具而不是路由里直接写文件：执行主体由宿主注入（`exec.agent.id`），
 * 与 `/duty`、`desk_save_segment`、`board({postId})` 走同一条执行链 —— 网页拿不到活 Agent 就写不了。
 * 作者身份因此**不可伪造**：参数里没有、也不接受任何"我是谁"。
 *
 * ── 幂等：**不再用全局台账**（2026-11-29 复核后重写）────────────────────────
 * 上一版把 `operationId → 上次结果` 记在 `state/record-ops.json`，两处写入却各拿**自己目录**的锁：
 *   · 锁不同 ⇒ 两个目录的写入同时读到旧台账、各自回写 ⇒ **后写的把先写的覆盖掉**，并发丢记录；
 *   · postlog 写失败时还吞掉台账异常 ⇒ 下一次换个时间戳就落出第二条。
 * 复核方给了更简单的方向："若可用文件自身持久标识做到，可免掉全局台账"。现在就是这么做的：
 *
 *   ① 记录正文里埋一行 `<!-- record: … op:<operationId> digest:<内容摘要> -->`——
 *      **文件和它自己的操作号在一起**，不存在"两个目录共享一份账"的问题；
 *   ② 写入前先在目标目录里按 op 找一遍：找到且内容一致 ⇒ 回放（读同一成品）；
 *      找到但内容不同 ⇒ 明确冲突；
 *   ③ 落盘用 `wx` 独占创建，文件名含内容摘要：同内容必撞同名，不会被静默写成两份；
 *   ④ 中途失败重试：只要文件没落地就没有记录，重试照常写；若已落地（崩溃在写完与返回之间），
 *      按 ② 认出来并回放 —— 两个方向都不会产生重复。
 *
 * 并发正确性：不同记录 → 不同文件名 → 各自的 `wx` 互不影响，**都保留**。
 * 唯一需要串行的是"同一操作号的两条并发请求"，用**按 op 派生的锁文件**串，不会挡住别人。
 *
 * ⚠ 路径纪律：只接受 `project` / `postId` / 内容，路径全部由 `core/project-records.js` 算出，
 *   并按**真实路径**（realpath）校验在项目根之内，符号链接指向外部一律拒绝。
 */
import fs from 'node:fs'
import path from 'node:path'

import { authorityOf, readBook, resolvePost } from '../../core/posts.js'
import { resolveProjectFacts } from '../../core/project-facts.js'
import { CHANGELOG_ACCEPTANCE_HINT, CHANGELOG_DELIVERY_HINT } from '../../core/maintenance-duties.js'
import {
  buildRecordHeader,
  changelogNameOf,
  changelogRecordText,
  digestOfBody,
  findPostlogByOp,
  findRecordByOp,
  isInsideDir,
  isInsideReal,
  postlogDirOf,
  postlogEntryText,
  readPostlogLatest,
} from '../../core/project-records.js'
import { stateRoot } from '../../core/shared.js'
import { withFileLock } from '../../core/fsx.js'
import { tool } from './tools.js'

/* ------------------------------------------------------------------ 权限 */

/**
 * 变更记录的作者规则（派工口径）：
 *   · **项目内在岗会话** ⇒ 可为自己项目写一条变更；
 *   · **同项目项目主** ⇒ 可写，且 `kind:'acceptance'` 允许作为**验收/部署补记**；
 *   · 体系主 ⇒ 可写；
 *   · **他项目**、无岗、已离任（`authorityOf` 只认当前任职）⇒ 拒绝。
 *
 * 2026-11-29（复核）：**不能**只看"单个最高权限"。一个会话可以同时在多个项目在岗，
 * `authorityOf` 只回报其中一个；拿它跟目标项目比，会把"在 b 项目也在岗"的人误判成跨项目。
 * 所以这里改成**遍历该会话的全部任职**，只要**任一**任职落在目标项目就算项目成员。
 */
function authorVerdict(book, sessionId, projectName, kind) {
  const assignments = assignmentsOf(book, sessionId)
  if (!assignments.length) return { ok: false, why: `会话 ${sessionId} 在账本里没有任何任职 ⇒ 不能写项目变更记录` }
  const target = String(projectName || '').toLowerCase()
  const mine = assignments.filter((row) => String(row.project || '').toLowerCase() === target)
  if (!mine.length) {
    /* 体系主是最上层：账本里只要有这个项目，就能写它的变更记录（不必在该项目有个岗位）。
       其它主体仍按"必须在目标项目有任职"判定。 */
    const isSystemAnywhere = assignments.some((row) => row.layer === 'system')
    if (isSystemAnywhere && projectExists(book, target)) {
      return { ok: true, why: '体系主岗', layer: 'system', postId: assignments.find((row) => row.layer === 'system').postId }
    }
    const where = [...new Set(assignments.map((row) => row.project).filter(Boolean))].join('、')
    return { ok: false, why: `你在 ${where || '（无项目）'}，${projectName} 是另一个项目 ⇒ 跨项目不能写它的变更记录` }
  }
  const isSystem = mine.some((row) => row.layer === 'system')
  const isProject = mine.some((row) => row.layer === 'project')
  /* 在目标项目里优先报"项目主"（能力更强的那条），否则报在岗。 */
  const choice = mine.find((row) => row.layer === 'project') || mine.find((row) => row.layer === 'system') || mine.find((row) => row.layer === 'domain')
  if (isSystem) return { ok: true, why: '体系主岗', layer: 'system', postId: choice.postId }
  if (isProject) return { ok: true, why: '同项目项目主', layer: 'project', postId: choice.postId }
  if (kind === 'acceptance') {
    return { ok: false, why: '验收 / 部署补记只能由同项目项目主或体系主写；在岗会话请写常规变更（kind 省略）' }
  }
  return { ok: true, why: '项目内在岗会话', layer: 'domain', postId: choice.postId }
}

/** 账本里是否登记了这个项目（体系主写"没有自己岗位的项目"时的依据）。 */
function projectExists(book, projectLower) {
  const projects = book && book.projects
  if (!projects || typeof projects !== 'object') return false
  return Object.values(projects).some((row) => String((row && row.name) || '').toLowerCase() === projectLower)
}

/**
 * 该会话在账本里的**全部**任职（同一会话可同时在多个项目在岗）。
 *
 * 为什么不直接用 `authorityOf`：它按"最高层"只给一个。做**项目成员判定**时那个口径不够。
 * 岗位行仍从 `book.posts` 读；已终结的岗不算在岗。
 */
export function assignmentsOf(book, sessionId) {
  const sid = String(sessionId || '').trim()
  if (!sid) return []
  const posts = book && book.posts
  if (!posts || typeof posts !== 'object') return []
  const rows = []
  for (const post of Object.values(posts)) {
    if (!post || String(post.ownerSessionId || '') !== sid) continue
    if (post.terminatedAt) continue
    rows.push({ postId: String(post.postId || ''), project: String(post.project || ''), layer: String(post.layer || '') })
  }
  /* 体系主与项目主优先，方便调用方"取一条代表"时拿到能力最强的那条。 */
  const rank = { system: 0, project: 1, domain: 2 }
  rows.sort((a, b) => (rank[a.layer] ?? 9) - (rank[b.layer] ?? 9))
  return rows
}

/* ------------------------------------------------------------------ 工具主体 */

/**
 * 写一条变更记录。**永不抛**，失败一律 `wrote:false` 且不产生任何文件。
 *
 * @returns 成功：`{ok:true, wrote:true, file, relPath, name, author:{…}, fileSha256}`
 *          重试：`{ok:true, wrote:false, replayed:true, …}`
 *          失败：`{ok:false, code, message, wrote:false, zeroWrite:true}`
 */
export function writeChangelogRecord(deps, input) {
  const config = (deps && deps.config) || {}
  const stateDir = stateRoot(config.stateDir || '')
  const project = String((input && input.project) || '').trim()
  const sessionId = String((input && input.sessionId) || '').trim()
  const operationId = String((input && input.operationId) || '').trim()
  const title = String((input && input.title) || '').trim()
  const kind = String((input && input.kind) || '').trim()
  /* 第二阶段：成功回执里的"下一步"。执行交付与验收通过分开——常规记录只提醒把路径交出去，
     验收补记才提醒主岗去更新阶段目标状态。拒绝路径不带这个字段（没发生的事不留下一步）。 */
  const hint = kind === 'acceptance' ? CHANGELOG_ACCEPTANCE_HINT : CHANGELOG_DELIVERY_HINT
  const deny = (code, message, extra) => ({ ok: false, code, message, wrote: false, zeroWrite: true, operationId: operationId || null, ...(extra || {}) })

  if (!stateDir) return deny('STATE_NOT_CONFIGURED', 'stateDir 未配置，写不了文件')
  if (!project) return deny('PROJECT_REQUIRED', '没有给项目名')
  if (!sessionId) return deny('SUBJECT_REQUIRED', '没有给执行主体（活会话 id）')
  if (!operationId) return deny('OPERATION_ID_REQUIRED', '没有给操作标识：重试会重复落盘，所以必须能认"同一次写入"')
  if (!title) return deny('TITLE_REQUIRED', '没有给标题：文件名要用它，没有标题就无法去重也无法检索')
  if (kind && kind !== 'acceptance') return deny('KIND_UNKNOWN', `不认识的记录类型：${kind}（可选：省略 = 常规变更 / acceptance = 验收或部署补记）`)

  /* 必填正文：直接调用时缺项要**明确报缺**，不落一份空模板。 */
  const REQUIRED = [
    ['change', '改了什么'],
    ['reason', '为什么改'],
    ['basis', '依据'],
    ['progress', '进展'],
    ['evidence', '验收证据'],
    ['artifacts', '成品位置'],
  ]
  const missing = REQUIRED.filter(([key]) => !String((input && input[key]) || '').trim()).map(([key, label]) => `${key}（${label}）`)
  if (missing.length) return deny('FIELDS_REQUIRED', `缺必填正文：${missing.join('、')} ⇒ 没有写任何文件（不落空模板）`)

  const bookRead = readBook(stateDir)
  if (!bookRead || bookRead.ok !== true) return deny('LEDGER_CORRUPTED', `读不到账本：${(bookRead && bookRead.code) || 'unknown'}`)
  const book = bookRead.book

  const allowed = authorVerdict(book, sessionId, project, kind)
  if (!allowed.ok) return deny('AUTHORITY_DENIED', allowed.why)

  /* 验收补记必须关联一条已有记录，便于主岗把"验收"和执行证据对上。 */
  const relatesTo = String((input && input.relatesTo) || '').trim()
  if (kind === 'acceptance' && !relatesTo) {
    return deny('RELATES_TO_REQUIRED', '验收 / 部署补记必须用 relatesTo 指向被验收的那条变更记录（文件名或相对路径）')
  }

  /* 项目根**只认账本已确认的**：`discover:false` —— 一次写记录不该顺手扫盘猜路径。 */
  const facts = resolveProjectFacts({ book, project, discover: false })
  const root = String((facts && facts.root) || '').trim()
  if (!root) {
    return deny('PROJECT_ROOT_UNKNOWN', `项目 ${project} 在账本里还没有已确认的材料根 ⇒ 变更记录没有可写的位置（不猜路径）`)
  }
  const dir = path.join(root, 'changelog')
  if (!isInsideDir(root, dir)) return deny('PATH_OUTSIDE_ROOT', `变更记录目录解析结果不在项目根内（${dir}）⇒ 拒绝写入`)
  /* 真实路径校验：changelog 若是指向项目外的链接目录，拒绝（软链不认）。 */
  if (fs.existsSync(dir) && !isInsideReal(root, dir)) {
    return deny('PATH_OUTSIDE_REAL', `变更记录目录经真实路径解析后落在项目根之外（${dir}）⇒ 拒绝写入`)
  }

  if (relatesTo) {
    /* `relatesTo` 既接受 `changelog/xxx.md`（回执里的相对路径），也接受裸文件名。
       两种都要落在 changelog/ 内、且真实存在。 */
    const tail = relatesTo.replace(/^\.?[\\/]/, '').replace(/^changelog[\\/]/i, '')
    const target = path.resolve(dir, tail)
    if (!isInsideDir(dir, target) || !fs.existsSync(target) || !mdPathExists(dir, target)) {
      return deny('RELATES_TO_NOT_FOUND', `关联的变更记录不存在或不在 changelog/ 内：${relatesTo}`)
    }
  }

  const date = String((input && input.date) || '').trim() || new Date().toISOString().slice(0, 10)
  const author = {
    sessionId,
    postId: String(allowed.postId || '').trim(),
    project,
    via: kind === 'acceptance' ? 'tool:acceptance' : 'tool',
  }
  const header = buildRecordHeader({ op: operationId, kind: kind || 'change', author, relatesTo })
  const body = changelogRecordText({ ...input, date, title, author, header })
  const digest = digestOfBody(body)
  /* 文件名由 **core 的规则**算出来（含内容摘要），不是这里另拼一套 —— 读回与写入必须同名。 */
  const name = changelogNameOf(date, title, digest)
  const file = path.join(dir, name)
  if (!isInsideDir(dir, file)) return deny('PATH_OUTSIDE_ROOT', `条目文件名解析结果越出变更记录目录（${file}）⇒ 拒绝写入`)

  /* 锁按 **op 派生**：同一个操作号的并发请求串起来，不同记录互不阻塞。 */
  const locked = withFileLock(path.join(dir, `.op-${shaLock(operationId)}`), () => {
    /* ① **先**按 op 查一遍（写盘之前）：同一操作号必须对应同一份内容。
       ⚠ 顺序很关键——内容一变，文件名（含摘要）也会变，写成之后才比就晚了，
       会先落一个文件再报冲突（2026-11-29 复核时被测试抓到）。 */
    const before = findRecordByOp(dir, operationId)
    if (before && before.digest !== digest) {
      return deny(
        'OPERATION_CONFLICT',
        `操作号 ${operationId} 之前写过另一条不同的记录（${path.basename(before.file)}）⇒ 同一操作号不能对应两份内容。` +
          '如果这确实是新的一次变更，请换一个 operationId。',
        { file: before.file },
      )
    }
    if (before && before.digest === digest) {
      return {
        ok: true,
        wrote: false,
        replayed: true,
        message: `这条变更的记录已经存在（changelog/${before.name}），内容一致，没有重复写`,
        operationId,
        project,
        file: before.file,
        relPath: `changelog/${before.name}`,
        name: before.name,
        fileSha256: before.digest,
        author,
        hint,
      }
    }

    /* ② 没有同 op 的记录 ⇒ 独占创建。 */
    let created = false
    try {
      fs.mkdirSync(dir, { recursive: true })
      /* `wx`：撞名即失败，不覆盖任何已有条目。 */
      fs.writeFileSync(file, body, { encoding: 'utf8', flag: 'wx' })
      created = true
    } catch (error) {
      if (!(error && error.code === 'EEXIST')) {
        const code = error && error.code === 'EACCES' ? 'WRITE_DENIED' : 'WRITE_FAILED'
        return deny(code, `写变更记录失败：${(error && error.message) || String(error)}`)
      }
      created = false
    }

    if (!created) {
      /* 撞名：同日期同标题同摘要 ⇒ 就是同一条，读回核对。 */
      let existing = ''
      try {
        existing = fs.readFileSync(file, 'utf8')
      } catch (readError) {
        return deny('FILE_CONFLICT', `同名条目已存在但读不动：${(readError && readError.message) || String(readError)}`)
      }
      if (digestOfBody(existing) !== digest) {
        return deny(
          'FILE_CONFLICT',
          `同名条目已存在且内容不同（${name}）⇒ 没有覆盖。请改一下标题再写，避免两条不同的变更挤在一个文件名下`,
          { file },
        )
      }
    }
    return {
      ok: true,
      wrote: created,
      replayed: !created,
      existing: !created,
      message: created
        ? `已为项目 ${project} 写一条变更记录：changelog/${name}`
        : `这条变更的记录已经存在（changelog/${name}），内容一致，没有重复写`,
      operationId,
      project,
      file,
      relPath: `changelog/${name}`,
      name,
      fileSha256: digest,
      author,
      hint,
    }
  })

  if (!locked || locked.ok !== true) {
    if (locked && locked.value) return locked.value
    return deny('WRITE_LOCKED', `拿不到写入锁（${(locked && locked.reason) || 'unknown'}），这次没有写`)
  }
  return locked.value
}

/** 目标是否是该目录下的一个**真实 `.md` 文件**（不是目录、不是链接逃逸）。 */
function mdPathExists(dir, target) {
  try {
    const st = fs.lstatSync(target)
    if (!st.isFile() || st.isSymbolicLink()) return false
    return isInsideReal(dir, target)
  } catch {
    return false
  }
}

/** 锁文件名的短哈希（不让操作号里的特殊字符进文件名）。 */
function shaLock(text) {
  let h = 0
  const s = String(text)
  for (let i = 0; i < s.length; i += 1) h = (h * 31 + s.charCodeAt(i)) >>> 0
  return h.toString(16).padStart(8, '0')
}

/* ------------------------------------------------------------------ 岗位工作断点 */

/**
 * 写一条岗位工作断点（`postlog/<hex>/<时间>-<摘要>.md`）。
 *
 * 授权：本岗现任、同项目项目主、体系主。**离任后不能再写**——`authorityOf` 只看当前任职，
 * 前任写的旧记录仍在（换任后从同处读取）。
 * 普通岗位**不能**替别的岗位写断点（不是管理动作）。
 */
export function writePostlogEntry(deps, input) {
  const config = (deps && deps.config) || {}
  const stateDir = stateRoot(config.stateDir || '')
  const postId = String((input && input.postId) || '').trim()
  const sessionId = String((input && input.sessionId) || '').trim()
  const operationId = String((input && input.operationId) || '').trim()
  const deny = (code, message) => ({ ok: false, code, message, wrote: false, zeroWrite: true, operationId: operationId || null })

  if (!stateDir) return deny('STATE_NOT_CONFIGURED', 'stateDir 未配置，写不了文件')
  if (!postId) return deny('POST_NOT_FOUND', '没有给 postId')
  if (!sessionId) return deny('SUBJECT_REQUIRED', '没有给执行主体（活会话 id）')
  if (!operationId) return deny('OPERATION_ID_REQUIRED', '没有给操作标识：重试会重复落盘')

  const bookRead = readBook(stateDir)
  if (!bookRead || bookRead.ok !== true) return deny('LEDGER_CORRUPTED', `读不到账本：${(bookRead && bookRead.code) || 'unknown'}`)
  const book = bookRead.book
  const found = resolvePost(book, { postId })
  const post = found && found.post ? found.post : null
  if (!post) return deny('POST_NOT_FOUND', `账本里没有 ${postId}`)
  if (post.terminatedAt) return deny('POST_TERMINATED', `岗位 ${post.postId} 已终结，不再接受新的工作断点`)

  const authority = authorityOf(book, sessionId)
  const isOwner = String(post.ownerSessionId || '') === sessionId
  const sameProject = String(authority?.project || '').toLowerCase() === String(post.project || '').toLowerCase()
  const isManager = Boolean(authority) && (authority.layer === 'system' || (authority.layer === 'project' && sameProject))
  if (!isOwner && !isManager) {
    return deny(
      'AUTHORITY_DENIED',
      isOwner
        ? '这是你自己的岗位'
        : `工作断点只由本岗现任、同项目项目主或体系主写；你现在${authority ? `是 ${authority.postId || '其他岗位'}` : '无岗'}`,
    )
  }

  /* 管理者**代留**的断点必须标明作者，不能伪装成本岗现任写的。
     本岗现任写 ⇒ 角色 `owner`；项目主 / 体系主代留 ⇒ `project-main` / `system`，
     正文头里据此落真实的 author-session / author-post。 */
  const role = isOwner ? 'owner' : (authority && authority.layer === 'system' ? 'system' : 'project-main')

  const facts = resolveProjectFacts({ book, project: post.project, discover: false })
  const root = String((facts && facts.root) || '').trim()
  if (!root) return deny('PROJECT_ROOT_UNKNOWN', `项目 ${post.project} 还没有已确认的材料根 ⇒ 断点没有可写的位置（不猜路径）`)
  const dir = postlogDirOf(root, post.postId)
  if (!dir || !isInsideDir(root, dir)) return deny('PATH_OUTSIDE_ROOT', `断点目录解析结果不在项目根内 ⇒ 拒绝写入`)
  /* 真实路径校验：postlog/<hex> 若是指向项目外的链接，拒绝写入与读取。 */
  if (fs.existsSync(dir) && !isInsideReal(root, dir)) {
    return deny('PATH_OUTSIDE_REAL', `断点目录经真实路径解析后落在项目根之外（${dir}）⇒ 拒绝写入`)
  }

  const author = { sessionId, postId: String(post.postId), role }
  /* ⚠ `at:` 时间戳参与正文摘要，所以"重试"必须先看有没有同 op 的条目、有就**沿用它的 at**，
     否则每次重试的正文都不一样，摘要一不同就判成"内容变了"（2026-11-29 复核时被测试抓到）。
     这里先按 op 探一次，拿到已有条目的 at。 */
  let at = String((input && input.at) || '').trim()
  if (!at) {
    let priorAt = ''
    try {
      if (fs.existsSync(dir || '')) {
        const prior = findPostlogByOp(dir, operationId)
        if (prior) {
          const priorText = fs.readFileSync(prior.file, 'utf8')
          const m = /^at\s*[：:]\s*(.+?)\s*$/m.exec(priorText)
          if (m) priorAt = m[1].trim()
        }
      }
    } catch {
      priorAt = ''
    }
    at = priorAt || new Date().toISOString()
  }
  const body = postlogEntryText({ ...input, postId: post.postId, author, op: operationId, at })
  const digest = digestOfBody(body)
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-')
  const name = `${stamp}-${digest.slice(0, 8)}.md`
  const file = path.join(dir, name)
  if (!isInsideDir(dir, file)) return deny('PATH_OUTSIDE_ROOT', `断点文件名越出断点目录（${file}）⇒ 拒绝写入`)

  const locked = withFileLock(path.join(dir, `.op-${shaLock(operationId)}`), () => {
    /* 先按 op 查（写盘之前）：同操作号内容变了要明确冲突，而不是先落一份再报错。 */
    const before = findPostlogByOp(dir, operationId)
    if (before && before.digest !== digest) {
      return deny(
        'OPERATION_CONFLICT',
        `操作号 ${operationId} 之前已经写过一条内容不同的断点（${path.basename(before.file)}）⇒ 没有重复写。` +
          '如果这确实是新的断点，请换一个 operationId。',
        { file: before.file },
      )
    }
    if (before && before.digest === digest) {
      const relPath = `${path.relative(root, before.file).split(path.sep).join('/')}`
      return {
        ok: true,
        wrote: false,
        replayed: true,
        message: `这条断点已经存在（${relPath}），没有重复写`,
        operationId,
        postId: post.postId,
        file: before.file,
        relPath,
        name: before.name,
        fileSha256: before.digest,
        author,
      }
    }
    let created = false
    try {
      fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(file, body, { encoding: 'utf8', flag: 'wx' })
      created = true
    } catch (error) {
      if (!(error && error.code === 'EEXIST')) {
        return deny(error && error.code === 'EACCES' ? 'WRITE_DENIED' : 'WRITE_FAILED', `写工作断点失败：${(error && error.message) || String(error)}`)
      }
      created = false
    }
    const relPath = `${path.relative(root, file).split(path.sep).join('/')}`
    return {
      ok: true,
      wrote: created,
      replayed: !created,
      message: created ? `已写下 ${post.postId} 的工作断点：${relPath}` : `这条断点已经存在（${relPath}），没有重复写`,
      operationId,
      postId: post.postId,
      file,
      relPath,
      name,
      fileSha256: digest,
      author,
    }
  })

  if (!locked || locked.ok !== true) {
    if (locked && locked.value) return locked.value
    return deny('WRITE_LOCKED', `拿不到写入锁（${(locked && locked.reason) || 'unknown'}），这次没有写`)
  }
  return locked.value
}

/* ------------------------------------------------------------------ 读回 */

/** 读某个岗位最新的**有效**工作断点（给上岗摘要 / 接手用）。 */
export function readPostlog(deps, input) {
  const stateDir = stateRoot((deps && deps.config ? deps.config.stateDir : '') || '')
  const postId = String((input && input.postId) || '').trim()
  if (!stateDir) return { ok: false, code: 'STATE_NOT_CONFIGURED', message: 'stateDir 未配置' }
  const bookRead = readBook(stateDir)
  if (!bookRead || bookRead.ok !== true) return { ok: false, code: 'LEDGER_CORRUPTED', message: '读不到账本' }
  const found = resolvePost(bookRead.book, { postId })
  if (!found || !found.post) return { ok: false, code: 'POST_NOT_FOUND', message: `账本里没有 ${postId}` }
  const facts = resolveProjectFacts({ book: bookRead.book, project: found.post.project, discover: false })
  const root = String((facts && facts.root) || '').trim()
  if (!root) return { ok: false, code: 'PROJECT_ROOT_UNKNOWN', message: `项目 ${found.post.project} 还没有已确认的材料根` }
  const latest = readPostlogLatest(root, found.post.postId)
  return { ok: true, status: latest.status, entry: latest.entry, skipped: latest.skipped, note: latest.note, dir: latest.dir }
}

/* ------------------------------------------------------------------ 工具注册 */

function toolsOf(ctx) {
  try {
    return typeof ctx?.get === 'function' ? ctx.get('tools') : null
  } catch {
    return null
  }
}

/**
 * 注册两个工具：`changelog_write`、`postlog_write`。
 * 主体一律来自 `exec.agent.id`；参数里没有 sessionId 以外的身份入口。
 */
export function registerRecordsTools(ctx, deps) {
  const tools = toolsOf(ctx)
  if (!tools || typeof tools.register !== 'function') return () => {}
  const disposers = []

  const changelog = tool(
    'changelog_write',
    '**写一条项目变更记录**（`changelog/<日期>-<标题>-<摘要>.md`）。作者由宿主身份确定，不接受自报。' +
      '四段必填：改了什么 change / 为什么 reason / 依据与验证（basis、progress、evidence 分开写）/ 成品位置 artifacts。' +
      '同一个 `operationId` 重试只落盘一次；同名且内容不同会报 FILE_CONFLICT 而不覆盖。' +
      '在岗会话只能为自己所在项目写常规变更；验收 / 部署补记（kind:"acceptance"）只能由同项目项目主或体系主写。' +
      '交付完成就写一条（成功回执里有 changelog/… 相对路径，交付时一并给出）；' +
      '验收通过由主岗用 kind:"acceptance" + relatesTo 指回原记录补记，并据证据更新阶段目标状态。',
    {
      project: { type: 'string', description: '项目名（你在哪个项目）' },
      title: { type: 'string', description: '一句话标题（用于文件名与检索）' },
      change: { type: 'string', description: '改了什么：文件 / 行为，一条一行' },
      reason: { type: 'string', description: '为什么改：解决什么问题' },
      basis: { type: 'string', description: '依据：需求 / 设计文档 / 缺陷编号' },
      progress: { type: 'string', description: '进展：当前做到哪一步（与验收证据分开）' },
      evidence: { type: 'string', description: '验收证据：可复跑的命令、报告路径、截图' },
      artifacts: { type: 'string', description: '成品位置：文件路径、候选目录、提交号' },
      kind: { type: 'string', enum: ['acceptance'], description: '可选：acceptance = 验收或部署补记（限项目主/体系主）' },
      relatesTo: { type: 'string', description: 'kind:"acceptance" 必填：被验收的变更记录文件名或相对路径（如 changelog/2026-11-29-xxx.md）' },
      operationId: { type: 'string', description: '这次写入的操作标识；重试请沿用同一个' },
    },
    async (args, exec) =>
      writeChangelogRecord(deps, { ...(args || {}), sessionId: exec && exec.agent ? String(exec.agent.id || '') : '' }),
  )
  try {
    disposers.push(tools.register(changelog))
  } catch (error) {
    console.warn(`[dsh-domain-bridge] changelog_write 工具没注册上：${error?.message || String(error)}`)
  }

  const postlog = tool(
    'postlog_write',
    '**写下本岗工作断点**（`postlog/<岗位 hex>/`）。用于换任交接前的收尾：工作断点、关键决定与理由、' +
      '阻塞与已知坑、接手第一步、证据链接。岗位换任后新任从同处读取，你可以续写。' +
      '换任/离岗前先写一条（没写也照常交接，缺记录会在新任摘要里标出）；新任上岗摘要会读最新一条有效记录。' +
      '只能写自己所在的岗位（项目主 / 体系主可代写）。同一个 `operationId` 重试只落盘一次。',
    {
      postId: { type: 'string', description: '你的岗位 id（项目:岗位名）' },
      title: { type: 'string', description: '一句话概括这次断点（可省略）' },
      breakpoint: { type: 'string', description: '工作断点：做到哪了' },
      decisions: { type: 'string', description: '关键决定与理由' },
      blockers: { type: 'string', description: '阻塞 / 已知坑' },
      nextStep: { type: 'string', description: '接手第一步' },
      evidence: { type: 'string', description: '证据链接（可写 changelog/progress 的相对路径）' },
      operationId: { type: 'string', description: '这次写入的操作标识；重试请沿用同一个' },
    },
    async (args, exec) =>
      writePostlogEntry(deps, { ...(args || {}), sessionId: exec && exec.agent ? String(exec.agent.id || '') : '' }),
  )
  try {
    disposers.push(tools.register(postlog))
  } catch (error) {
    console.warn(`[dsh-domain-bridge] postlog_write 工具没注册上：${error?.message || String(error)}`)
  }

  return () => {
    for (const dispose of disposers) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        /* 卸载失败不影响其它 */
      }
    }
  }
}
