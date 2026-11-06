/**
 * L3 · dsh 宿主适配器 —— **把 dsh 的 exec/ctx 翻译成 ActorContext，别的什么都不做。**
 *
 * 权力：无。它只能"翻译身份"与"请求宿主能力"，**不能改任何治理状态**。
 * 依赖：`../../core/actor.js`（形状与分档信任）、`./session-factory.js`（真建会话）、
 *       `./host-glue.js`（会话在线判定 / web origin）。
 * 可改状态：无（`state/posts.json` 只能经内核的 `transact()` 改）。
 *
 * ── 为什么这个文件这么薄 ────────────────────────────────────────────────────────
 * 适配层的价值不在"功能多"，在**边界清楚**：它把宿主对象（`exec` / `ctx`）挡在线外，
 * 只交出内核认识的东西。任何"顺便在这里改一下状态"的冲动，都是在把刚切开的耦合缝回去。
 *
 * ── 诚实声明边界 ────────────────────────────────────────────────────────────────
 * 这层**不是安全边界**。一个能直接写 `state/posts.json` 的宿主照样能绕过它。
 * "内核不 import 宿主"是**依赖解耦**；真正的隔离只能靠进程隔离 + 文件权限 + 受控服务接口。
 */

import { actorFromLegacy, makeActor } from '../../core/actor.js'
import { isSessionOnline, liveTopLevel } from './host-glue.js'
import { buildCreateSessionTool } from './session-factory.js'

/** 适配器自报身份（与 `ACTOR_HOSTS` 里的值必须一致）。 */
export const host = 'dsh'

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

/**
 * `exec` → ActorContext。**这是 dsh 侧唯一读 `exec.agent.id` 的地方。**
 *
 * 为什么 method 固定 `host-attested`：dsh 的 `exec.agent` 是宿主注入的（不是参数里能伪造的，
 * 工具 schema 里连 `session` 这个字段都没有，见 `IDENTITY_LOOKING_ARGS`）。所以它够得上
 * 最高一档信任。**这不是"相信调用方"，是"相信宿主"**——两者的区别就是整件事的关键。
 *
 * 解析不出 ⇒ 如实回 `{ok:false, reason}`，**绝不编一个身份**。
 */
export function resolveActor(hostCtx, exec) {
  const agent = exec && exec.agent ? exec.agent : null
  const sessionId = textOf(agent && agent.id)
  if (!sessionId) return { ok: false, reason: 'no-host-identity' }
  const headerCwd = textOf(agent && agent.session && agent.session.header ? agent.session.header.cwd : '')
  const cwd = textOf(agent && agent.cwd) || headerCwd || null
  return {
    ok: true,
    actor: actorFromLegacy(sessionId, { hostId: 'dsh', method: 'host-attested', cwd }),
  }
}

/** 请求宿主建一个顶层会话。**它是"请求"，不是"命令"**——失败照实回，不重试、不伪造。 */
export function createSession(req) {
  const tool = buildCreateSessionTool()
  // 契约要求同步返回 `{ok, sessionId}`；真实现是 async 的，所以这里回一个**明确的"未接线"**，
  // 而不是假装成功。等有真正需要它的调用方时再接（`session-factory` 已经能建，缺的是接线）。
  return { ok: false, reason: 'not-wired', detail: { note: '建会话走 sessionFactory 的工具面；本函数留给将来的内核侧调用', hasTool: Boolean(tool) } }
}

/** 请求宿主投递一条消息。同上：今天不接线，如实回。 */
export function deliver(target, msg) {
  return { ok: false, reason: 'not-wired', detail: { target: textOf(target), hasMsg: Boolean(msg) } }
}

/** 这个会话现在活着吗？（走 host-glue 的 `isSessionOnline`，它永不抛） */
export function isAlive(hostCtx, sessionId) {
  try {
    return Boolean(isSessionOnline(hostCtx, textOf(sessionId), []))
  } catch {
    return false
  }
}

/** 生命周期：dsh 侧没有"启动/停止"要做的（插件由宿主加载），如实回 no-op。 */
export function start() {
  return { ok: true, reason: 'no-op' }
}
export function stop() {
  return { ok: true, reason: 'no-op' }
}

/** 诊断用：当前在线顶层会话（只读，给 doctor 与 GUI 用）。 */
export function liveSessions(hostCtx, index, duties) {
  try {
    return liveTopLevel(hostCtx, index, duties)
  } catch {
    return []
  }
}

/** 装配好的适配器对象（契约要求六个成员齐）。 */
export const dshAdapter = {
  host,
  resolveActor,
  createSession,
  deliver,
  isAlive,
  start,
  stop,
}

/** 仅供测试：验一个"没有身份"的 exec 会不会被编造身份。 */
export function _probeNoIdentity() {
  return resolveActor(null, {})
}

/** 仅供测试：造一个 cli-claim 的 actor（证明 dsh 适配器**不会**给出这一档）。 */
export function _probeCliClaim(sessionId) {
  return makeActor({ principal: { type: 'cli', id: sessionId }, host: { id: 'cli', instanceId: 'x' }, authentication: { method: 'cli-claim', credentialId: null } })
}
