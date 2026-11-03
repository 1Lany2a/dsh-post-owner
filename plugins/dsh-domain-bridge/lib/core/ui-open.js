/**
 * dsh-domain-bridge — v0.9.x「新会话建好了，界面该切到它」的待办请求（host 写、renderer 读）。
 *
 * 为什么需要它：后台建出来的会话只能靠人点左侧栏那一条才看得见——宿主侧没有 Host→Renderer
 * 导航通道。客户端插件（lib/client.js）通过只读路由 `GET /api/dsh-domain-bridge/ui-open`
 * 轮询这一条请求，再走 `uiWorkspace.openSession()` 把那条会话切到前台。本文件只负责
 * 「记下最新一条」和「读回它」，不碰 GUI、不唤任何会话。
 *
 * 口径（2026-10-28 用户拍板）：
 *   · **单文件、只留最新一条**：`<stateDir>/ui-open.json` = `{sessionId, at, by}`。
 *     批量建会话时旧请求被覆盖是刻意的（不排队），界面只切最后建的那一条。
 *   · **原子写复用** `registrations.writeAtomicUnique()`（唯一名 tmp + rename 重试），
 *     不另写一套写盘器（同一条纪律见 messaging.js 的注释）。
 *   · **两端永不抛**：文件不存在 / 读不懂 / stateDir 未配置，一律降级成「没有待打开请求」，
 *     原因如实放进回执，由 GUI 决定显示什么，绝不让轮询把界面带挂。
 */

import fs from 'node:fs'
import path from 'node:path'
import { PLUGIN, isFullSessionId, messageOf, stateRoot, textOf } from './shared.js'
import { writeAtomicUnique } from './fsx.js'

/** 本模块的审计 traceId（vibe-audit-logger-lite）：写入成功/失败共用它。 */
const TRACE_ID = 'bridge-uiopen-1028'
const FILE_NAME = 'ui-open.json'

/** 请求文件的绝对路径；解析不出 stateDir（连 <home> 都没有）⇒ null，调用方按「不可用」处理。 */
export function uiOpenFile(stateDir) {
  const base = stateRoot(stateDir)
  return base ? path.join(base, FILE_NAME) : null
}

/**
 * 记一条「请把这条新会话切到前台」。**只保留最新一条**（整文件替换，不是追加队列）。
 *
 * @param {string} stateDir  状态目录（与暂停/队列同一个口径，见 shared.js 的 stateRoot）
 * @param {{sessionId:string, at?:string, by?:string|null}} request
 * @returns {{ok:boolean, reason:string|null, file:string|null, request:object|null, error:string|null}}
 *          永不抛：写盘失败也只是 ok:false，调用方（工具收口）照样把工具回执原样交出去。
 */
export function recordUiOpen(stateDir, request) {
  const file = uiOpenFile(stateDir)
  const sessionId = textOf(request && request.sessionId)
  if (!file) {
    return {
      ok: false,
      reason: 'state-dir-unavailable',
      file: null,
      request: null,
      error: '解析不出状态目录（<home>/state 与 stateDir 配置都为空），没有记下这条待打开请求。',
    }
  }
  if (!sessionId) {
    return {
      ok: false,
      reason: 'missing-session-id',
      file,
      request: null,
      error: '待打开请求缺少 sessionId，没有写盘。',
    }
  }
  // 只有完整会话 id 才配写：短号/占位字面量（`（由宿主自动生成：session-<uuid>）`）写进去，
  // 界面轮询到也没法 openSession，只会每 3 秒白试一次。
  if (!isFullSessionId(sessionId)) {
    return {
      ok: false,
      reason: 'invalid-session-id',
      file,
      request: null,
      error: `不是完整会话 id（${sessionId}），没有写盘——界面按它定位不了会话。`,
    }
  }
  const payload = {
    sessionId,
    at: textOf(request && request.at) || new Date().toISOString(),
    by: textOf(request && request.by) || null,
  }
  try {
    writeAtomicUnique(file, JSON.stringify(payload) + '\n')
    console.log(
      `[${PLUGIN}][${TRACE_ID}] 入口=记待打开会话 结果=成功 会话=${sessionId} 触发者=${payload.by || '(未知)'} ` +
        `文件=${file} 影响=客户端下一轮轮询会把它切到前台`,
    )
    return { ok: true, reason: null, file, request: payload, error: null }
  } catch (error) {
    const message = messageOf(error)
    console.warn(
      `[${PLUGIN}][${TRACE_ID}] 入口=记待打开会话 结果=失败 会话=${sessionId} 文件=${file} ` +
        `原因=${message} 影响=本次不自动切前台（工具回执不受影响，可让人点左侧栏那条）`,
    )
    return { ok: false, reason: 'write-failed', file, request: payload, error: message }
  }
}

/**
 * 读回最新一条待打开请求（只读、无副作用）。
 * 文件不存在＝正常空态（`ok:true, request:null`）；文件读不懂＝`ok:false` + 原因，
 * 此时 `request` 为 null（**绝不**把坏文件里的半截内容当成有效请求交给界面）。
 */
export function readUiOpen(stateDir) {
  const file = uiOpenFile(stateDir)
  if (!file) return { ok: false, reason: 'state-dir-unavailable', file: null, request: null, error: null }
  let raw = ''
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (error && error.code === 'ENOENT') return { ok: true, reason: null, file, request: null, error: null }
    return { ok: false, reason: 'read-failed', file, request: null, error: messageOf(error) }
  }
  try {
    const doc = JSON.parse(raw)
    const sessionId = textOf(doc && doc.sessionId)
    if (!isFullSessionId(sessionId)) {
      return { ok: false, reason: 'invalid-record', file, request: null, error: `会话 id 不合法：${sessionId || '(空)'}` }
    }
    return {
      ok: true,
      reason: null,
      file,
      request: { sessionId, at: textOf(doc && doc.at) || null, by: textOf(doc && doc.by) || null },
      error: null,
    }
  } catch (error) {
    return { ok: false, reason: 'invalid-json', file, request: null, error: messageOf(error) }
  }
}

/**
 * 只读路由 `GET /ui-open` 的回执。
 *
 * `enabled` 是给客户端看的**功能开关**（`config.autoOpenSession === false` ⇒ 只出提示、不抢焦点）。
 * 宿主自己不往这里加任何策略：开关写进回执，由渲染层决定"切"还是"只提示"，两边口径只有一份。
 */
export function buildUiOpenPayload(config) {
  const read = readUiOpen(config && config.stateDir)
  const payload = {
    ok: true,
    enabled: !(config && config.autoOpenSession === false),
    file: read.file || null,
    uiOpen: read.request,
    readError: read.ok ? null : read.reason || 'read-failed',
    error: read.error || null,
  }
  return payload
}

/**
 * 从 `create_domain_session` 的回执里取「该切到前台的那条会话」。
 *
 * 真机口径（session-factory.js 成功分支）：`{created:true, session:{id}, self:{id}, ...}`——
 * 顶层**没有** `sessionId`（那是旧版/别家工具的写法，这里兼容读一下）。有两种 `created:true`
 * 其实**没有**可用 id（会话建了但宿主没给 id / 工作区挂载失败），一律回 null：宁可不切，
 * 也不把一个猜出来的 id 交给界面。
 */
export function uiOpenRequestFromReceipt(receipt, fallbackBy) {
  if (!receipt || receipt.created !== true) return null
  const session = receipt.session && typeof receipt.session === 'object' ? receipt.session : null
  const sessionId = textOf(session && session.id) || textOf(receipt.sessionId)
  if (!isFullSessionId(sessionId)) return null
  const self = receipt.self && typeof receipt.self === 'object' ? receipt.self : null
  const by = textOf(self && self.id) || textOf(fallbackBy) || null
  return { sessionId, by, at: new Date().toISOString() }
}
