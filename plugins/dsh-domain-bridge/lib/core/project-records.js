/**
 * project-records.js — 项目级「记录类材料」的**纯逻辑层**：变更记录条目 + 岗位工作断点。
 *
 * 2026-11-29（第一阶段派工）新增。这一层只做**形状、定位、解析**三件事，不判权限、不读账本、
 * 不碰宿主（权限与幂等在 `adapters/dsh/records-tools.js`，账本在 `core/posts.js`）。
 *
 * 为什么把两个目录放一个文件里：`changelog/` 与 `postlog/` 是**同一个材料根下的兄弟目录**，
 * 同样的编码规则、同样的"路径必须锁在目录内"的要求。分成两个文件会让那三条规则各写一遍，
 * 迟早有一边忘记做越界检查。
 *
 * ── 位置（已由项目主确认）────────────────────────────────────────────────
 *   · 项目材料根 = 账本确认的项目根（B6 第 74–82 行）；
 *   · `changelog/`           —— 一次变更一份 Markdown；
 *   · `postlog/<hex>/`       —— **每个岗位一个子目录**，hex = 完整 postId 的 UTF-8 小写十六进制，
 *                               与 `progress/<hex>.md` **同一套编码**（不是另发明一套）。
 *
 * ⚠ 路径纪律：所有"写到哪"的答案都必须由本文件的函数算出来，且**必须落在材料根之内**。
 *   调用方（工具层）不接受任何来自会话的路径参数 —— 它只能给 `project` / `postId` / 内容。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

import { textOf } from './shared.js'
import { progressFileStem } from './post-context.js'

/* ------------------------------------------------------------------ 常量 */

/** 岗位工作断点目录名（项目材料根下，与 changelog/、progress/ 平级）。 */
export const POSTLOG_DIR = 'postlog'

/** 变更记录条目文件名的最大长度（不含 `.md`）。文件名要可去重、可读。 */
export const CHANGELOG_NAME_MAX = 120

/** 岗位工作断点的章节（顺序即写入顺序）。 */
export const POSTLOG_SECTIONS = Object.freeze([
  '工作断点',
  '关键决定与理由',
  '阻塞与已知坑',
  '接手第一步',
  '证据链接',
])

/** 条目文件头的机器可读行前缀（读取时校验条目归属）。 */
export const RECORD_HEADER_PREFIX = 'record:'

/**
 * 构造记录头（**文件自身携带操作号**，这是幂等的唯一依据）。
 *
 * 2026-11-29（复核后重设计）：上一版把 `operationId → 上次结果` 存在 `state/record-ops.json`，
 * 两处写入却各拿自己目录的锁，并发会互相覆盖。现在把操作号写进**记录文件本身**：
 * 文件在哪、它的操作号就在哪，不存在"两个目录共享一份账"的问题，也不需要全局锁。
 *
 * 形如：
 * ```
 * <!-- record: changelog op:abc123 digest:9f8e7d6c author-session:sess… author-post:p:a project:p via:tool -->
 * ```
 */
export function buildRecordHeader(input = {}) {
  const author = input.author || {}
  const pairs = [
    /* 前缀带冒号（`record:`），与 `RECORD_HEADER_PREFIX` / 解析正则保持一致。
       上一版写成了裸 `record`，解析端要求 `record\s+`，两边对不上 ⇒ 头写了但读不出来。 */
    String(RECORD_HEADER_PREFIX).replace(/:$/, ':'),
    textOf(input.kind) || 'change',
    `op:${textOf(input.op) || '-'}`,
    `author-session:${textOf(author.sessionId) || '-'}`,
    `author-post:${textOf(author.postId) || '-'}`,
    `project:${textOf(author.project) || '-'}`,
    `via:${textOf(author.via) || '-'}`,
  ]
  if (textOf(input.role)) pairs.push(`author-role:${textOf(input.role)}`)
  if (textOf(input.relatesTo)) pairs.push(`relates-to:${textOf(input.relatesTo)}`)
  return `<!-- ${pairs.join(' ')} -->`
}

/** 解析记录头 → `{kind, op, relatesTo, author:{…}}`。没有头 ⇒ `hasHeader:false`。 */
export function parseRecordHeader(markdown) {
  const text = String(markdown == null ? '' : markdown)
  const meta = new RegExp(`<!--\\s*${RECORD_HEADER_PREFIX}\\s+([^>]*?)-->`).exec(text)
  const out = { hasHeader: Boolean(meta), kind: '', op: '', relatesTo: '', role: '', author: { sessionId: '', postId: '', project: '', via: '' } }
  if (!meta) return out
  const tokens = meta[1].trim().split(/\s+/)
  for (const token of tokens) {
    const at = token.indexOf(':')
    if (at < 0) {
      /* 第一个裸词是"记录类型"（changelog）。 */
      if (!out.kind && /^[a-z-]+$/.test(token)) out.kind = token
      continue
    }
    const key = token.slice(0, at)
    const value = token.slice(at + 1)
    const clear = value === '-' ? '' : value
    if (key === 'op') out.op = clear
    else if (key === 'relates-to') out.relatesTo = clear
    else if (key === 'author-role') out.role = clear
    else if (key === 'author-session') out.author.sessionId = clear
    else if (key === 'author-post') out.author.postId = clear
    else if (key === 'project') out.author.project = clear
    else if (key === 'via') out.author.via = clear
  }
  return out
}

/**
 * 在目录里按 `operationId` 找已有记录（**文件即台账**）。
 *
 * @returns `null`（没写过）或 `{file, name, digest, kind, author}`
 */
export function findRecordByOp(dir, operationId) {
  const op = textOf(operationId)
  const base = textOf(dir)
  if (!op || !base) return null
  let names = []
  try {
    names = fs.readdirSync(base).filter((n) => /\.md$/i.test(n)).sort()
  } catch {
    return null
  }
  for (const name of names) {
    const file = path.join(base, name)
    let text = ''
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    const head = parseRecordHeader(text)
    if (head.op !== op) continue
    return { file, name, digest: digestOfBody(text), kind: head.kind, author: head.author, relatesTo: head.relatesTo }
  }
  return null
}

/** 内容摘要（写入端与读回端必须同一份算法）。 */
export function digestOfBody(text) {
  return crypto.createHash('sha256').update(String(text == null ? '' : text), 'utf8').digest('hex')
}

/** 在断点目录里按 `operationId` 找已有条目（**文件即台账**，同 `findRecordByOp` 的口径）。 */
export function findPostlogByOp(dir, operationId) {
  const op = textOf(operationId)
  const base = textOf(dir)
  if (!op || !base) return null
  let names = []
  try {
    names = fs.readdirSync(base).filter((n) => /\.md$/i.test(n)).sort()
  } catch {
    return null
  }
  for (const name of names) {
    const file = path.join(base, name)
    let text = ''
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      continue
    }
    if (parseRecordHeader(text).op !== op) continue
    return { file, name, digest: digestOfBody(text) }
  }
  return null
}

/* ------------------------------------------------------------------ 路径 */

/** target 是否落在 root 之内（含 root 自身）。用 resolve 比较，避免 `..` 绕过。 */
export function isInsideDir(root, target) {
  const r = textOf(root)
  const t = textOf(target)
  if (!r || !t) return false
  const rel = path.relative(path.resolve(r), path.resolve(t))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * **按真实路径**判断 target 是否在 root 之内（含 root 自身）。
 *
 * 为什么字符串判断不够（2026-11-29 复核第 4 条）：`path.resolve` 只看字面量——
 * `changelog` 若是**指向项目外部的目录链接**（symlink / junction），字面上它在根内，
 * 实际读写全落在根外。这里对两边都取 `realpath`（解析所有链接）再比。
 *
 * 容错：目标不存在时，退到**最近的已存在祖先**取 realpath（用于"还没建目录"的情形），
 * 这样"目录不存在"不会被误判成"越界"。
 */
export function isInsideReal(root, target) {
  const r = textOf(root)
  const t = textOf(target)
  if (!r || !t) return false
  const realRoot = realpathOf(r)
  if (!realRoot) return false
  const realTarget = realpathOf(t)
  if (!realTarget) return false
  return isInsideDir(realRoot, realTarget)
}

/**
 * 取 realpath：路径本身不存在时，向上找最近的已存在祖先，取它的 realpath 再把剩余段接回去。
 * 返回 `null` 表示连根都取不到。
 */
export function realpathOf(target) {
  const p = textOf(target)
  if (!p) return null
  const abs = path.resolve(p)
  try {
    return fs.realpathSync.native(abs)
  } catch {
    /* 不存在：找最近已存在的祖先 */
  }
  const parts = []
  let cursor = abs
  for (let i = 0; i < 64; i += 1) {
    const parent = path.dirname(cursor)
    parts.unshift(path.basename(cursor))
    if (parent === cursor) break
    cursor = parent
    try {
      const base = fs.realpathSync.native(cursor)
      return path.join(base, ...parts)
    } catch {
      continue
    }
  }
  return null
}

/** 目录是否是**真实目录**（不是符号链接/联接，也不是文件）。项目材料目录只认这种。 */
export function isRealDirectory(dir) {
  const p = textOf(dir)
  if (!p) return false
  try {
    const st = fs.lstatSync(p)
    if (st.isSymbolicLink()) return false
    return st.isDirectory()
  } catch {
    return false
  }
}

/** 岗位工作断点目录（`<材料根>/postlog/<hex>`）。 */
export function postlogDirOf(materialRoot, postId) {
  const root = textOf(materialRoot)
  const stem = progressFileStem(postId)
  if (!root || !stem) return null
  return path.join(root, POSTLOG_DIR, stem)
}

/** 区间路径（回执与文档里给人看）：`postlog/<hex>`。 */
export function postlogRelPath(postId) {
  const stem = progressFileStem(postId)
  return stem ? `${POSTLOG_DIR}/${stem}` : ''
}

/**
 * 把标题归一成**可去重的文件名主干**。
 *
 * 去重靠的是"名字里带内容摘要"，不是靠时间戳：同一次交付重试（会话重跑、工具重发）
 * 会得到**同一个**名字，于是 `wx` 写入直接撞到 EEXIST —— 重试天然不会产生第二份记录。
 * 时间戳做不到这一点（重试会落在下一秒，多出一份）。
 *
 * @param {string} date   `YYYY-MM-DD`
 * @param {string} title  一句话标题
 * @param {string} digest 内容摘要（前 8 位足够；碰撞概率可以忽略）
 */
export function changelogNameOf(date, title, digest) {
  const day = textOf(date).replace(/[^0-9-]/g, '')
  const slug = textOf(title)
    .replace(/[\\/:*?"<>|\r\n\t]/g, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, CHANGELOG_NAME_MAX)
  const tail = textOf(digest).slice(0, 8)
  const head = [day, slug].filter(Boolean).join('-') || 'entry'
  return `${head}-${tail || 'x'}.md`
}

/* ------------------------------------------------------------------ 变更记录条目 */

/**
 * 一条变更记录的正文，**四段固定**（派工口径：改了什么、为什么、依据与验证、成品位置）。
 *
 * 与原 `changelogEntryText` 的差别：多了带操作号的机器可读头（幂等靠它），
 * 且「依据与验证」里**进展**和**验收**分开写 —— 派工明确要求这两者不能混。
 *
 * `input.header` 由 `buildRecordHeader` 生成；不传就不会有头（仅供纯文本模板用）。
 */
export function changelogRecordText(input = {}) {
  const date = textOf(input.date) || new Date().toISOString().slice(0, 10)
  const title = textOf(input.title) || '（变更标题）'
  const header = textOf(input.header)
  return [
    `# ${date} · ${title}`,
    '',
    ...(header ? [header, ''] : []),
    '## 变更内容',
    '',
    textOf(input.change) || '（改了什么：改了哪些文件 / 行为，一条一行）',
    '',
    '## 变更理由',
    '',
    textOf(input.reason) || '（为什么改：解决什么问题，不这么改会怎样）',
    '',
    '## 依据与验证',
    '',
    '**依据**',
    '',
    textOf(input.basis) || '（需求 / 设计文档 / 缺陷编号）',
    '',
    '**进展**',
    '',
    textOf(input.progress) || '（当前做到哪一步）',
    '',
    '**验收证据**',
    '',
    textOf(input.evidence) || '（可复跑的命令、报告路径、截图；与"进展"分开写）',
    '',
    '## 成品位置',
    '',
    textOf(input.artifacts) || '（成品在哪：文件路径、候选目录、提交号）',
    '',
  ].join('\n')
}

/** 一条记录里读回来的结构（四段 + 作者 + 摘要）。 */
export function parseChangelogRecord(markdown) {
  const text = String(markdown == null ? '' : markdown).replace(/\r\n/g, '\n')
  const sections = new Map()
  let current = null
  let buf = []
  const flush = () => {
    if (current && !sections.has(current)) sections.set(current, buf.join('\n').trim())
  }
  for (const line of text.split('\n')) {
    const hit = /^##\s+(.+?)\s*$/.exec(line)
    if (hit) {
      flush()
      current = hit[1]
      buf = []
      continue
    }
    if (current) buf.push(line)
  }
  flush()

  const head = /^#\s+(.+)$/m.exec(text)
  const parsedHead = parseRecordHeader(text)
  const author = parsedHead.author
  const evidence = sections.get('依据与验证') || ''
  const part = (label) => {
    const m = new RegExp(`\\*\\*${label}\\*\\*\\s*\\n+([\\s\\S]*?)(?=\\n\\*\\*|$)`, 'u').exec(evidence)
    return m ? m[1].trim() : ''
  }
  return {
    title: head ? head[1].trim() : '',
    hasHeader: parsedHead.hasHeader,
    op: parsedHead.op,
    kind: parsedHead.kind,
    relatesTo: parsedHead.relatesTo,
    author,
    change: sections.get('变更内容') || '',
    reason: sections.get('变更理由') || '',
    basis: part('依据'),
    progress: part('进展'),
    evidence: part('验收证据'),
    artifacts: sections.get('成品位置') || '',
    sections: [...sections.keys()],
  }
}

/* ------------------------------------------------------------------ 岗位工作断点 */

/**
 * 一条岗位工作断点的正文。
 *
 * `postId` 写进**文件名与目录**，正文里的 `post-id:` 是给人看的冗余标识
 * （真身份靠目录 hex 判，见 `readPostlogLatest`）。
 *
 * 2026-11-29（复核第 4 条）：作者必须如实标出。
 * 本岗现任写 ⇒ `role:owner`；项目主/体系主代留 ⇒ `role:project-main` / `role:system`。
 * **不能**把主岗代留的恢复说明伪装成本岗现任写的——换任后新任要看得出"这是谁留的"。
 */
export function postlogEntryText(input = {}) {
  const at = textOf(input.at) || new Date().toISOString()
  const postId = textOf(input.postId)
  const title = textOf(input.title) || '工作断点'
  const author = input.author || {}
  const op = textOf(input.op)
  const header = op
    ? `<!-- record: postlog op:${op} author-session:${textOf(author.sessionId) || '-'} ` +
      `author-post:${textOf(author.postId) || '-'} author-role:${textOf(author.role) || 'owner'} -->`
    : ''
  const body = POSTLOG_SECTIONS.map((title2, index) => {
    const key = ['breakpoint', 'decisions', 'blockers', 'nextStep', 'evidence'][index]
    const value = textOf(input[key])
    return `## ${title2}\n\n${value || '（暂无）'}`
  })
  return [
    `post-id: ${postId}`,
    `at: ${at}`,
    ...(header ? [header] : []),
    '',
    `# ${title}`,
    '',
    ...body.flatMap((block) => [block, '']),
  ].join('\n')
}

/** 解析一条工作断点。
 *
 *  返回 `{ok, postId, at, title, breakpoint, decisions, blockers, nextStep, evidence, problems}`；
 *  `problems` 非空 ⇒ 条目**损坏**（调用方要如实显示，不能当没看见）。 */
export function parsePostlogEntry(markdown) {
  const text = String(markdown == null ? '' : markdown).replace(/\r\n/g, '\n')
  const problems = []
  const headPost = /^post-id\s*[：:]\s*(.+?)\s*$/m.exec(text)
  const headAt = /^at\s*[：:]\s*(.+?)\s*$/m.exec(text)
  const headTitle = /^#\s+(.+?)\s*$/m.exec(text)
  const head = parseRecordHeader(text)
  if (!headPost) problems.push('header-missing')
  const sections = new Map()
  let current = null
  let buf = []
  const flush = () => {
    if (current && !sections.has(current)) sections.set(current, buf.join('\n').trim())
  }
  for (const line of text.split('\n')) {
    const hit = /^##\s+(.+?)\s*$/.exec(line)
    if (hit) {
      flush()
      current = hit[1]
      buf = []
      continue
    }
    if (current) buf.push(line)
  }
  flush()
  const pick = (name) => {
    const value = sections.get(name)
    if (value === undefined) { problems.push(`section-missing:${name}`); return '' }
    return value === '（暂无）' ? '' : value
  }
  return {
    ok: problems.length === 0,
    postId: headPost ? headPost[1].trim() : '',
    at: headAt ? headAt[1].trim() : '',
    title: headTitle ? headTitle[1].trim() : '',
    /* 作者归属（2026-11-29 复核第 4 条）：换任后接手的人要看得出"这条是谁留的"，
       主岗代留的恢复说明不能被当成本岗现任写的。 */
    authorSession: head.author.sessionId,
    authorPost: head.author.postId,
    authorRole: head.role,
    op: head.op,
    breakpoint: pick(POSTLOG_SECTIONS[0]),
    decisions: pick(POSTLOG_SECTIONS[1]),
    blockers: pick(POSTLOG_SECTIONS[2]),
    nextStep: pick(POSTLOG_SECTIONS[3]),
    evidence: pick(POSTLOG_SECTIONS[4]),
    problems,
  }
}

/**
 * 读某个岗位**最新且有效**的一条工作断点。这是给"上岗摘要 / 接手"用的共享函数。
 *
 * 三条口径（派工明确要求显式处理）：
 *   · **目录不存在** ⇒ `status:'absent'`（"还没人写过"，不是错误）；
 *   · **文件损坏**（读不动 / 解析出 problems / post-id 与目录不符）⇒ 跳过它，
 *     但把原因记进 `skipped`，**绝不**用一条坏记录冒充总结；
 *   · **同名岗位**：目录按完整 postId 的 hex 命名，所以 `a:x` 与 `b:x` 天然是两处，
 *     不会互相覆盖；`readPostlogLatest` 只读给定 postId 的那一处。
 *
 * @returns {{status:'ok'|'absent'|'empty'|'invalid', postId, dir, entry, skipped, note}}
 */
export function readPostlogLatest(materialRoot, postId) {
  const pid = textOf(postId)
  const dir = postlogDirOf(materialRoot, pid)
  const base = { postId: pid, dir, entry: null, skipped: [] }
  if (!dir) return { ...base, status: 'invalid', note: '没有确认到项目材料根或岗位 id' }
  if (!isInsideDir(materialRoot, dir)) {
    return { ...base, status: 'invalid', note: `工作断点目录解析结果不在项目根内（${dir}）⇒ 拒绝读取` }
  }
  /* 真实路径校验（2026-11-29 复核第 4 条）：目录若是指向项目外的链接，**读也不能读**——
     否则界面照常显示"有 N 个岗位有记录"，把根外的内容算成这个项目的材料。 */
  if (fs.existsSync(dir) && !isInsideReal(materialRoot, dir)) {
    return { ...base, status: 'invalid', note: `工作断点目录经真实路径解析后落在项目根之外（${dir}）⇒ 拒绝读取` }
  }
  /* 目录本身必须是**真实目录**（不是符号链接）。 */
  if (fs.existsSync(dir) && !isRealDirectory(dir)) {
    return { ...base, status: 'invalid', note: `工作断点目录不是普通目录（可能是链接）（${dir}）⇒ 拒绝读取` }
  }
  let names = []
  try {
    names = fs.readdirSync(dir)
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ...base, status: 'absent', note: '这个岗位还没有工作断点记录（目录还没建）' }
    return { ...base, status: 'invalid', note: `工作断点目录读不动：${error && error.message ? error.message : String(error)}` }
  }
  /* 只认 `.md`。排序键是**文件 mtime**（不是文件名）：
     文件名里的时间戳只到秒，同一秒内写两条（换任交接那一下很常见）按名字排会出现
     "旧的一条排在新的一条前面"。mtime 精确到毫秒，同毫秒时再按文件名倒序兜底。 */
  const files = names
    .filter((n) => /\.md$/i.test(n))
    .map((name) => {
      let mtime = 0
      try {
        mtime = fs.statSync(path.join(dir, name)).mtimeMs
      } catch {
        mtime = 0
      }
      return { name, mtime }
    })
    .sort((a, b) => (b.mtime - a.mtime) || (a.name < b.name ? 1 : -1))
  const skipped = []
  for (const row of files) {
    const name = row.name
    const file = path.join(dir, name)
    let stat = null
    try {
      stat = fs.statSync(file)
    } catch {
      skipped.push({ file, reason: 'unreadable' })
      continue
    }
    if (!stat.isFile()) { skipped.push({ file, reason: 'not-a-file' }); continue }
    let text = ''
    try {
      text = fs.readFileSync(file, 'utf8')
    } catch {
      skipped.push({ file, reason: 'unreadable' })
      continue
    }
    const parsed = parsePostlogEntry(text)
    if (!parsed.ok) { skipped.push({ file, reason: parsed.problems.join(',') }); continue }
    /* post-id 与目录不符 ⇒ 有人把别的岗位的记录放进来了，不当成有效条目。 */
    if (parsed.postId && parsed.postId !== pid) { skipped.push({ file, reason: 'post-id-mismatch' }); continue }
    return {
      ...base,
      status: 'ok',
      entry: { ...parsed, file, name, mtime: stat.mtime.toISOString() },
      skipped,
      note: `最新一条：${parsed.title || name}`,
    }
  }
  if (!files.length) return { ...base, status: 'empty', note: '工作断点目录已建，但还没有记录' }
  return {
    ...base,
    status: 'invalid',
    skipped,
    note: files.length === 1
      ? `唯一一条记录损坏，不能用：${skipped[0] ? skipped[0].reason : 'unknown'}`
      : `${files.length} 条记录全部损坏，不能用`,
  }
}

/**
 * 上岗摘要用的结构：只取"接手第一步"需要的东西，不把整份记录塞给会话。
 * 没有有效条目时 `hasEntry:false` 且 `lines` 为空——调用方要显示"没有人留下断点"，
 * 而不是显示一份空白摘要冒充"交接完成"。
 */
export function postlogHandoffDigest(materialRoot, postId) {
  const latest = readPostlogLatest(materialRoot, postId)
  if (latest.status !== 'ok') {
    return { hasEntry: false, status: latest.status, postId: latest.postId, at: '', lines: [], note: latest.note, skipped: latest.skipped }
  }
  const e = latest.entry
  const lines = []
  if (e.breakpoint) lines.push(`工作断点：${e.breakpoint}`)
  if (e.nextStep) lines.push(`接手第一步：${e.nextStep}`)
  if (e.blockers) lines.push(`阻塞与已知坑：${e.blockers}`)
  if (e.decisions) lines.push(`关键决定：${e.decisions}`)
  if (e.evidence) lines.push(`证据：${e.evidence}`)
  return { hasEntry: true, status: 'ok', postId: latest.postId, at: e.at, lines, note: latest.note, skipped: latest.skipped }
}

/** postlog 目录的现状（供「项目文件」展示：路径 / 是否存在 / 有几个岗位有记录 / 缺失说明）。 */
export function postlogState(materialRoot) {
  const root = textOf(materialRoot)
  if (!root) return { ok: false, note: '没有确认到项目材料根' }
  const dir = path.join(root, POSTLOG_DIR)
  let exists = false
  try {
    exists = fs.statSync(dir).isDirectory()
  } catch {
    exists = false
  }
  let postCount = 0
  if (exists) {
    try {
      postCount = fs.readdirSync(dir).filter((n) => {
        try {
          return fs.statSync(path.join(dir, n)).isDirectory()
        } catch {
          return false
        }
      }).length
    } catch {
      postCount = 0
    }
  }
  return {
    ok: true,
    root,
    dir,
    exists,
    postCount,
    note: exists
      ? (postCount ? `工作断点目录（${postCount} 个岗位有记录）` : '工作断点目录已建，还没有岗位写入')
      : '还没有工作断点目录（岗位第一次写断点时自动创建）',
  }
}
