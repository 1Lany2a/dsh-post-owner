/**
 * L3 · `harness-b` 假适配器 —— **纯内存、无网络、无 fs、无 dsh**。
 *
 * 权力：无。它只是"另一个宿主"的最小实现，用来证明**换宿主不改内核**。
 * 依赖：`../../core/actor.js`（ActorContext 形状）。**一个宿主 API 都不 import。**
 * 可改状态：它自己的内存（会话表 / 投递队列）；**治理状态一个字都碰不到**。
 *
 * ── 它是干什么用的（L5 的验收装置，不是产品功能）────────────────────────────────
 * 整份解耦方案的最后一关是这句话：**"如果只需实现一个新适配器就能完成全部治理，才算成功"**。
 * 所以这个文件要说清的只有一件事——
 *
 *   一个**完全不认识 dsh** 的适配器，把壳写齐（六个成员），
 *   就能让内核跑完整的开岗/认领/交接/退役/终结，**而 `lib/core/` 一行都不用改**。
 *
 * 如果做这件事的过程中不得不去改 core，那说明"解耦"只是把 dsh 依赖换成了另一种宿主依赖。
 *
 * ── 三条纪律 ─────────────────────────────────────────────────────────────────
 *   1. **不用任何 node: 内置模块**（连 `fs` 都不 import）——它连"能碰文件系统"这件事
 *      都不该有，否则"内核不依赖宿主"这句话会被"适配器偷偷读写 state"稀释掉。
 *   2. **身份是显式塞进来的**（`authentication.method = 'unverified'` 或 `'cli-claim'`），
 *      没有"宿主注入"这回事。这正好用来验证内核的信任分档**真的在拦**：
 *      用 `unverified` 交上去必须被拒。
 *   3. **`createSession` / `deliver` 只做内存记账**，返回成功——它证明"适配器可以只提供
 *      能力、不管治理"，也证明内核不会偷偷依赖某个具体实现的行为。
 */

import { makeActor } from '../../core/actor.js'

/** 适配器自报身份（`ACTOR_HOSTS` 里的第三个值）。 */
export const host = 'harness-b'

/** 内存态：会话表 + 投递队列 + 一个实例 id（**不写盘**）。 */
const sessions = new Map()
const deliveries = []
const INSTANCE = 'hb-0001'

/**
 * `hostCtx` → ActorContext。
 *
 * `hostCtx` 的形状就一句话：`{ sessionId, method?, attested?, cwd? }`。
 *
 * 三档怎么来的（这里刻意把"为什么不默认可信"写清）：
 *   · **不给任何东西** ⇒ `unverified`。一个"没说自己是谁、也没人担保"的调用者就该拿到最弱档，
 *     然后被内核拒掉。这是 L5 里"分档信任真的在拦"的那条实证。
 *   · 显式 `method:'cli-claim'` ⇒ 弱档，内核只在 `host.id === 'cli'` 时放行。
 *   · 显式 `attested:true` ⇒ `host-attested`。这一档是给**同进程、受信任的适配器**用的，
 *     和 dsh 拿 `exec.agent.id` 的道理一样：担保来自"这个适配器是谁装的"，不来自调用方自述。
 *     ⚠️ 诚实边界：这层挡不住"能直接写 state/posts.json 的宿主"。`attested` 只是声明，
 *     真正的隔离靠进程与文件权限（见文件头）。
 */
export function resolveActor(hostCtx) {
  const src = hostCtx && typeof hostCtx === 'object' ? hostCtx : {}
  const sessionId = src.sessionId === undefined || src.sessionId === null ? '' : String(src.sessionId).trim()
  if (!sessionId) return { ok: false, reason: 'no-principal' }
  const method = src.method === 'cli-claim' ? 'cli-claim' : src.attested === true ? 'host-attested' : 'unverified'
  return {
    ok: true,
    actor: makeActor({
      principal: { type: 'session', id: sessionId },
      host: { id: 'harness-b', instanceId: INSTANCE },
      authentication: { method, credentialId: null },
      cwd: src.cwd === undefined || src.cwd === null ? null : String(src.cwd),
      requestId: src.requestId === undefined || src.requestId === null ? null : String(src.requestId),
    }),
  }
}

/** 内存建会话：只记一笔，回一个新 id。**不碰盘、不碰宿主的任何服务。** */
export function createSession(req) {
  const src = req && typeof req === 'object' ? req : {}
  const id = `hb-session-${String(sessions.size + 1).padStart(4, '0')}`
  sessions.set(id, { id, cwd: src.cwd ?? null, title: src.title ?? null, createdAt: new Date().toISOString() })
  return { ok: true, sessionId: id }
}

/** 内存投递：入队即成功（真宿主要跨境投递，这里只证明"契约够用"）。 */
export function deliver(target, msg) {
  const to = target === undefined || target === null ? '' : String(target).trim()
  if (!to) return { ok: false, reason: 'no-target' }
  deliveries.push({ to, msg, at: new Date().toISOString(), delivered: true })
  return { ok: true, delivered: true }
}

/** 会话在不在内存表里。 */
export function isAlive(sessionId) {
  return sessions.has(String(sessionId ?? '').trim())
}

export function start() {
  return { ok: true, reason: 'no-op' }
}
export function stop() {
  return { ok: true, reason: 'no-op' }
}

/** 装配好的适配器对象（契约要求六个成员齐）。 */
export const harnessBAdapter = {
  host,
  resolveActor,
  createSession,
  deliver,
  isAlive,
  start,
  stop,
}

/** 仅供测试：清空内存态（每个用例开头调一次，保证互不干扰）。 */
export function _reset() {
  sessions.clear()
  deliveries.length = 0
}

/** 仅供测试：看内存里记了什么。 */
export function _state() {
  return { sessions: new Map(sessions), deliveries: deliveries.slice(), instance: INSTANCE }
}
