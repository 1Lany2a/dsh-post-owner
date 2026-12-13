/**
 * hub-edit.js — **体系总览的岗位详情编辑**（2026-11-24）。
 *
 * 为什么单独一层：总览的详情弹窗是「已登录宿主用户」直接打开的页面，它没有会话票，
 * 也不该靠“把命令丢进某条会话”来保存（那会把界面问题伪装成权限问题）。
 * 但**权限与写入规则一个字都不新造**——这里只做三件事：
 *
 *   ① 复用 `/hub/manage` 同一把门（本机回环 + Origin/Referer + JSON + 宿主承认 owner）；
 *   ② 职责交给 `setDuty()`（账本的版本、操作号、交接窗口三条前置原样生效）；
 *   ③ 三个文件段交给 `saveSegment()`（文件摘要 + 章节摘要 + 同号只落盘一次原样生效）。
 *
 * 主体固定是保留身份 `human:local`：它就是「本机维护入口」在账本里的身份
 * （`authorityOf()` 给它 `system + human:true`，`canManage()` 对职责一格另有专条）。
 * 页面**不能**自报身份——请求体里的任何 actor/session 字段一律不看。
 *
 * 空岗补填：岗位工作文件还没建立时，`saveSegment({ createMissing:true })` 会按
 * `post-fields.workFileText()` 的契约（`post-id:` 文件头 + 两个章节）建文件，再只改目标章节。
 */
import { LOCAL_ACTOR_ID, readBook, resolvePost } from '../../core/posts.js'
import { setDuty } from '../../core/primitives.js'
import { stateRoot } from '../../core/shared.js'
import { guardWrite, readBody, rejectBody, writeJson } from './menu.js'
import { saveSegment } from './desk-save.js'
import { hostOwnerAdmission } from './desk-auth.js'

/** 详情弹窗能改的四段；键名与 `desk-save.SEGMENTS` / `post-fields` 保持同一套。 */
export const HUB_EDIT_KEYS = Object.freeze(['duty', 'projectGoal', 'longTerm', 'shortTasks'])

/** 各段正文上限（字符）：职责跟开岗表单同一上限，文件段按写入点原有量级。 */
const TEXT_LIMITS = Object.freeze({ duty: 4_000, projectGoal: 8_000, longTerm: 8_000, shortTasks: 12_000 })

/** 操作号口径与 `/hub/manage` 一致：宿主用户界面发起的一次操作。 */
const OPERATION_ID = /^ui-owner-[a-z0-9-]{1,96}$/i
const SHA256 = /^[0-9a-f]{64}$/i

/**
 * 失败码 → HTTP 状态。冲突类必须是 409（页面据此保留草稿、刷新基线，而不是当成“保存成功”）。
 * 403 只留给权限；其余业务前置（正文为空、段名不认识）是 400。
 */
function statusOf(code) {
  if (code === 'AUTHORITY_DENIED') return 403
  if (
    code === 'POST_CHANGED' ||
    code === 'REVISION_CONFLICT' ||
    code === 'HANDOFF_PENDING' ||
    code === 'VERSION_CONFLICT' ||
    code === 'SECTION_CONFLICT' ||
    code === 'POST_TERMINATED' ||
    code === 'WRITE_LOCKED' ||
    code === 'FILE_NOT_FOUND'
  ) {
    return 409
  }
  return 400
}

/**
 * 处理 `POST /hub/post`：保存详情弹窗里的一段。
 *
 * @returns 已经把回执写进 `res`（页面只读 HTTP，不需要知道内部形状）
 */
export async function handleHubPostSave(ctx, deps, req, res, peer) {
  if (!guardWrite(req, res)) return
  const admission = hostOwnerAdmission(ctx, req, peer)
  if (!admission.ok) {
    return writeJson(res, admission.status || 403, {
      ok: false,
      code: 'HOST_OWNER_REQUIRED',
      message: '请通过已登录的 DSH 宿主打开体系总览再编辑。',
    })
  }
  const parsed = await readBody(req)
  if (!parsed.ok) return rejectBody(res, parsed)
  const body = parsed.body && typeof parsed.body === 'object' ? parsed.body : {}

  const postId = String(body.postId || '').trim()
  const key = String(body.key || '').trim()
  const revision = body.revision
  const operationId = String(body.operationId || '').trim()
  const text = typeof body.text === 'string' ? body.text : null
  const expectedFileSha = String(body.expectedFileSha || '').trim()
  const expectedSectionSha = String(body.expectedSectionSha || '').trim()

  if (!/^[^\s:|]+:[^\s:|]+$/u.test(postId)) {
    return writeJson(res, 400, { ok: false, code: 'INVALID_POST', message: '岗位 id 不合法，请刷新总览后重试。' })
  }
  if (!HUB_EDIT_KEYS.includes(key)) {
    return writeJson(res, 400, { ok: false, code: 'SEGMENT_UNKNOWN', message: `不认识这一段：${key || '(空)'}` })
  }
  if (!Number.isSafeInteger(revision) || revision < 1) {
    return writeJson(res, 400, { ok: false, code: 'INVALID_REVISION', message: '缺少页面读到的岗位版本，请刷新后重试。' })
  }
  if (!OPERATION_ID.test(operationId)) {
    return writeJson(res, 400, { ok: false, code: 'INVALID_OPERATION_ID', message: '缺少合法的操作号，请刷新后重试。' })
  }
  if (text === null) {
    return writeJson(res, 400, { ok: false, code: 'INVALID_TEXT', message: '正文必须是文本。' })
  }
  /* 空正文一律不写：清空职责/章节是另一件事（要显式办理），不能靠“点保存时框是空的”发生。 */
  if (text.trim() === '') {
    return writeJson(res, 400, {
      ok: false,
      code: 'TEXT_EMPTY',
      message: '这一段是空的：没有写入。要清空请到岗位台或会话里显式办理。',
    })
  }
  if (text.length > (TEXT_LIMITS[key] || 8_000)) {
    return writeJson(res, 400, {
      ok: false,
      code: 'TEXT_TOO_LONG',
      message: `这一段最多 ${TEXT_LIMITS[key]} 字（实际 ${text.length}），没有写入。`,
    })
  }
  if (key !== 'duty' && (!SHA256.test(expectedFileSha) || (expectedSectionSha !== '' && !SHA256.test(expectedSectionSha)))) {
    return writeJson(res, 400, { ok: false, code: 'READ_VERSION_REQUIRED', message: '缺少页面读到的文件/章节摘要，请刷新后重试。' })
  }

  /* 读账本只为两件事：岗位是否存在/已终结（先给一句人话），以及版本冲突时回当前版本。 */
  const dir = stateRoot(deps && deps.config ? deps.config.stateDir : '')
  if (!dir) return writeJson(res, 503, { ok: false, code: 'LEDGER_UNAVAILABLE', message: '岗位账本路径未配置。' })
  const ledger = readBook(dir)
  if (!ledger || ledger.ok !== true) {
    return writeJson(res, 503, { ok: false, code: 'LEDGER_UNAVAILABLE', message: '暂时读不到岗位账本。' })
  }
  const found = resolvePost(ledger.book, { postId })
  if (!found.post) {
    return writeJson(res, 404, { ok: false, code: 'POST_NOT_FOUND', message: `账本里没有 ${postId}。` })
  }
  if (found.code) {
    return writeJson(res, 409, { ok: false, code: 'POST_TERMINATED', message: `岗位 ${postId} 已终结，不能再改它的内容。` })
  }
  /* 注意：这里**不**先按版本拒绝。同号重试必须能回放上一次的结果——职责保存成功后版本会 +1，
     页面拿同一个操作号重发时版本已经“过期”，提前拒绝会把一次成功的写入说成失败。
     真正的版本判定在 `setDuty()` 的事务里（回放先于版本比对），下面把它的 REVISION_CONFLICT
     翻成页面认识的 `POST_CHANGED`。 */
  const currentRevision = found.post.revision

  const securityEnabled = deps && deps.config ? deps.config.securityLog !== false : true
  const result =
    key === 'duty'
      ? setDuty(dir, {
          postId,
          note: text,
          expectedRevision: revision,
          actorSessionId: LOCAL_ACTOR_ID,
          operationId,
          kind: 'work',
          securityEnabled,
        })
      : saveSegment(deps, {
          postId,
          segment: key,
          text,
          expectedFileSha,
          expectedSectionSha,
          operationId,
          sessionId: LOCAL_ACTOR_ID,
          /* 文件还不存在（空岗 / 刚开还没写材料）时按契约建文件；已有文件一字不动。 */
          createMissing: true,
        })

  if (!result || result.ok !== true) {
    const raw = (result && result.code) || 'SAVE_FAILED'
    /* 页面只认这两个“该刷新”的码：职责的版本冲突等价于详情页面版本过期。 */
    const code = raw === 'REVISION_CONFLICT' ? 'POST_CHANGED' : raw
    return writeJson(res, statusOf(code), {
      ok: false,
      code,
      message: (result && result.message) || '保存失败，没有写入。',
      postId,
      key,
      operationId,
      wrote: false,
      zeroWrite: true,
      current: (result && result.current) || (code === 'POST_CHANGED' ? { revision: currentRevision } : null),
      detail: (result && result.detail) || null,
    })
  }

  return writeJson(res, 200, {
    ok: true,
    postId,
    key,
    operationId,
    message: result.message,
    replayed: result.replayed === true,
    wrote: result.wrote === true,
    changed: result.detail ? result.detail.changed !== false : true,
    revision: Number.isSafeInteger(result.revision) ? result.revision : undefined,
    created: result.created === true,
    fileSha256: result.fileSha256 || null,
    sectionSha256: result.sectionSha256 || null,
  })
}
