/**
 * postlog-notice.js — **交接/离岗回执上的"工作断点"提示**（第二阶段，2026-11-29）。
 *
 * 只做一件事：按当前账本找到该岗位的项目材料根，读**最新一条有效工作断点**，
 * 给出一行人话结论（已有 / 还没有 / 目录空 / 全坏）。四种结论必须分开：
 *   · "已有" ⇒ 告诉人路径，并提示"还没交代的可以补一条"；
 *   · "还没有 / 空目录" ⇒ 说清**不阻止**本次交接或离岗，新任摘要会标出缺口；
 *   · "全坏" ⇒ 说清没有一条能用，同样不影响结果。
 *
 * 为什么放在 adapters 而不是 core：它要读账本/项目根（宿主无关的规则在 core，
 * 但"回执上怎么措辞、在哪一行"是这一层的事）。core 的 `readPostContext` 另有自己的
 * 结构化读取（`context.postlog`），两边共用同一个 `readPostlogLatest`，不各写一套判定。
 *
 * 纪律：**永不抛**、不改任何回执结论、不写盘、不投递。提示不是门槛——
 * 缺记录照样能换人/收岗（前任失联时正是要这样）。
 */

import path from 'node:path'

import { resolveProjectFacts } from '../../core/project-facts.js'
import { readPostlogLatest } from '../../core/project-records.js'
import { readBook, resolvePost } from '../../core/posts.js'
import { stateRoot, textOf } from '../../core/shared.js'

export const POSTLOG_NOTICE_TRACE = 'phase2-postlog-notice'

function messageOf(error) {
  return error && error.message ? String(error.message) : String(error)
}

/** 绝对路径 → 项目根内相对路径（正斜杠）；越界/空根回空串，不编路径。 */
function relPathOf(root, target) {
  const base = textOf(root)
  const abs = textOf(target)
  if (!base || !abs) return ''
  const rel = path.relative(path.resolve(base), path.resolve(abs))
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return ''
  return rel.split(path.sep).join('/')
}

/**
 * 读某个岗位最新工作断点的现状。**永不抛**。
 *
 * @param {object} input
 * @param {string} [input.stateDir] 状态目录（没给 `book` 时用来读账本）
 * @param {object} [input.book]     已经读过的账本（避免同一次操作读两遍）
 * @param {string} input.postId     目标岗位（完整 postId）
 * @returns {{ok:boolean,status:string,postId:string,dirRelPath:string,relPath:string,
 *            at:string,skipped:Array,note:string,line:string}}
 */
export function postlogNotice(input = {}) {
  const opts = input && typeof input === 'object' ? input : {}
  const postId = textOf(opts.postId)
  const base = {
    ok: false,
    status: 'unknown',
    postId,
    dirRelPath: '',
    relPath: '',
    at: '',
    skipped: [],
    note: '',
    line: '',
  }
  const done = (extra) => {
    const notice = { ...base, ...extra }
    notice.line = postlogNoticeLine(notice)
    return notice
  }
  if (!postId) return done({ note: '没有岗位 id' })

  let book = opts.book && typeof opts.book === 'object' ? opts.book : null
  if (!book) {
    try {
      const dir = stateRoot(opts.stateDir || '')
      if (!dir) return done({ note: 'stateDir 未配置' })
      const read = readBook(dir)
      if (!read || read.ok !== true) return done({ note: '读不到账本' })
      book = read.book
    } catch (error) {
      return done({ note: `读不到账本（${messageOf(error)}）` })
    }
  }
  const found = resolvePost(book, { postId })
  if (!found || !found.post) return done({ note: `账本里没有 ${postId}` })

  let root = ''
  try {
    const facts = resolveProjectFacts({ book, project: found.post.project, discover: false })
    root = textOf(facts && facts.root)
  } catch {
    root = ''
  }
  if (!root) return done({ note: `项目 ${found.post.project} 还没有确认的材料根` })

  let latest = null
  try {
    latest = readPostlogLatest(root, found.post.postId)
  } catch (error) {
    return done({ note: `读工作断点失败（${messageOf(error)}）` })
  }
  const skipped = (Array.isArray(latest.skipped) ? latest.skipped : []).map((row) => ({
    file: relPathOf(root, row && row.file) || '',
    reason: textOf(row && row.reason) || 'unknown',
  }))
  const dirRelPath = relPathOf(root, latest.dir)
  if (latest.status === 'ok' && latest.entry) {
    return done({
      ok: true,
      status: 'ok',
      dirRelPath,
      relPath: relPathOf(root, latest.entry.file) || `${dirRelPath}/${textOf(latest.entry.name)}`,
      at: textOf(latest.entry.at),
      skipped,
      note: textOf(latest.note),
    })
  }
  return done({
    status: textOf(latest.status) || 'invalid',
    dirRelPath,
    skipped,
    note: textOf(latest.note),
  })
}

/**
 * 一行人话（命令回执、界面回执、工具回执共用同一条，不各写一份）。
 *
 * 措辞是**事后**口径：回执到达时交接/离任已经提交，前任自己已经没有 `postlog_write` 权限，
 * 所以这里不说"先补一条再走"（那是提交前的说明该说的话），只说事实 + 谁能补。
 */
export function postlogNoticeLine(notice) {
  const n = notice && typeof notice === 'object' ? notice : {}
  const where = textOf(n.relPath) || textOf(n.dirRelPath) || 'postlog/<hex>'
  switch (n.status) {
    case 'ok':
      return `· 工作断点：已有（${where}${n.at ? `，${n.at}` : ''}）——新任摘要会带这一条。`
    case 'absent':
      return `· 工作断点：还没有（${where} 未建）——交接/离岗已照常生效；新任摘要会标出这个缺口，需要时由项目主用 \`postlog_write\` 代写。`
    case 'empty':
      return `· 工作断点：目录已建但没有记录（${where}）——交接/离岗已照常生效；新任摘要会标出缺口，需要时由项目主代写。`
    case 'invalid': {
      const count = Array.isArray(n.skipped) ? n.skipped.length : 0
      return `· 工作断点：${count ? `${count} 条记录` : '记录'}损坏，没有一条能用${textOf(n.note) ? `（${textOf(n.note)}）` : ''}——交接/离岗已照常生效，新任摘要会标出「不能用」；需要时由项目主代写一条。`
    }
    default:
      return `· 工作断点：读不到（${textOf(n.note) || '未知原因'}）——不影响本次结果。`
  }
}

/**
 * 给一次**成功的、真的发生了变更的**回执挂上 `postlog` 字段（命令/界面据它渲染同一行）。
 *
 * 拒绝、重放、没有变更一律**原样返回**（连 `postlog` 这个键都不加）：
 * 重放报的是"这件事已经发生过"，不该再补一条新的现场提示；拒绝路径更不该有任何副作用。
 */
export function withPostlogNotice(result, input = {}) {
  const receipt = result && typeof result === 'object' ? result : null
  if (!receipt || receipt.ok !== true) return result
  if (receipt.replayed === true) return result
  /* 已经挂过（命令层拿到的就是工具层回执）⇒ 原样返回，不重复扫目录、不换一个不同时间的结论。 */
  if (receipt.postlog && typeof receipt.postlog === 'object') return result
  const detail = receipt.detail && typeof receipt.detail === 'object' ? receipt.detail : {}
  if (detail.changed === false) return result
  const postId = textOf(input && input.postId) || textOf(receipt.postId)
  if (!postId) return result
  const notice = postlogNotice({
    stateDir: input && input.stateDir,
    book: input && input.book,
    postId,
  })
  return { ...receipt, postlog: notice }
}
