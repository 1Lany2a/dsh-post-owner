/**
 * dsh-post-owner — **适配器契约**（L3 ↔ L1/L2 的唯一接口，内核侧定义与校验）。
 *
 * 权力：决定「什么样才算一个合格的适配器」、以及「适配器交上来的身份能不能用」。
 * 依赖：`./actor.js`（ActorContext 形状与分档信任）。**不碰宿主、不碰 ctx**。
 * 可改状态：不写盘。纯校验与转发。
 *
 * ── 为什么契约定义在**内核**而不是适配层（这是整个解耦的题眼）──────────────
 * 如果契约写在 adapters 里，内核就得 import adapters 才能校验 —— 那是反向依赖，
 * 换了宿主内核还得改。所以：
 *   · 内核（本文件）**定义**契约并**校验**；
 *   · 适配层（`lib/adapters/*`）**实现**契约；
 *   · 依赖方向永远是 adapters → core。
 *
 * 判据是可以机械检查的（`test/l4-contract.test.mjs` 与 `test/l5-harness-b.test.mjs`）：
 * 新写一个适配器，**不改 core 一行**，全套治理就能跑通。
 *
 * ── 三条硬规矩 ────────────────────────────────────────────────────────────────
 *   1. 适配器**只能"请求"，不能"命令"**：它给不出"改状态"，只能交一份 ActorContext
 *      与一组能力调用；所有状态变更必须经内核的 `transact()`。
 *   2. **身份校验在内核侧**：`actorOf()` 会先校验形状，再跑 `trustVerdict()`。
 *      适配器自称 `host-attested` 不会自动被信任——`method` 是枚举里的值才认，
 *      而 `unverified` 一律拒。适配层**无权绕过**这一层。
 *   3. 诚实声明边界：如果某个宿主能直接改 `state/posts.json`，**这层拦不住它**。
 *      "内核不 import 宿主"是**依赖解耦**，不是**安全隔离**——两件事不许混着说。
 */

import { ACTOR_HOSTS, coerceActor, isActorContext, normalizeActor, trustVerdict } from './actor.js'

/** 一个合格适配器必须实现的成员（顺序即文档顺序，不是调用顺序）。 */
export const ADAPTER_METHODS = Object.freeze(['resolveActor', 'createSession', 'deliver', 'isAlive', 'start', 'stop'])

/** 适配器自报 `host` 的合法取值（与 ActorContext 的宿主枚举同一份口径）。 */
export const ADAPTER_HOSTS = ACTOR_HOSTS

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

/**
 * 校验一个适配器是不是**形状合格**。**永不抛**。
 *
 * 返回 `{ok, host, missing[], notFunction[], reason}`：
 *   · `ok:true` ⇒ 六个成员齐、`host` 在枚举里；
 *   · `reason` 是机械码：`'not-object'` / `'bad-host'` / `'missing-members'` / `'ok'`。
 */
export function validateAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    return { ok: false, host: null, missing: [...ADAPTER_METHODS], notFunction: [], reason: 'not-object' }
  }
  const host = textOf(adapter.host)
  const missing = []
  const notFunction = []
  for (const name of ADAPTER_METHODS) {
    if (!(name in adapter)) missing.push(name)
    else if (typeof adapter[name] !== 'function') notFunction.push(name)
  }
  if (!ADAPTER_HOSTS.includes(host)) {
    return { ok: false, host: host || null, missing, notFunction, reason: 'bad-host' }
  }
  if (missing.length || notFunction.length) {
    return { ok: false, host, missing, notFunction, reason: 'missing-members' }
  }
  return { ok: true, host, missing: [], notFunction: [], reason: 'ok' }
}

/**
 * **内核取得身份的唯一入口**：调适配器的 `resolveActor`，然后在内核侧做两件事——
 * ① 校验交上来的确实是合法的 ActorContext（不是随便一个对象）；
 * ② 跑 `trustVerdict()` 决定放不放行。
 *
 * 这三步的顺序是刻意的：**先拿形状、再验信任**。反过来的话，一个形状都不合法的
 * "身份"会先被信任判定当成合法上下文，203 行之后才发现它不是。
 *
 * 返回 `{ok, actor, verdict, reason}`。**永不抛**：
 *   · 适配器抛错 ⇒ `{ok:false, reason:'adapter-threw'}`；
 *   · 适配器回 `{ok:false}` ⇒ 原样透传它的 `reason`（适配器最清楚为什么解析不出）；
 *   · 交上来的不是 ActorContext ⇒ `{ok:false, reason:'bad-actor-shape'}`；
 *   · `trustVerdict()` 拒 ⇒ `{ok:false, reason: verdict.reason, verdict}`。
 */
export function actorOf(adapter, hostCtx, exec, options = {}) {
  const shape = validateAdapter(adapter)
  if (!shape.ok) {
    return { ok: false, actor: null, verdict: null, reason: `bad-adapter:${shape.reason}`, detail: shape }
  }
  let resolved = null
  try {
    resolved = adapter.resolveActor(hostCtx, exec)
  } catch (error) {
    return { ok: false, actor: null, verdict: null, reason: 'adapter-threw', detail: error && error.message ? error.message : String(error) }
  }
  if (!resolved || resolved.ok !== true) {
    return { ok: false, actor: null, verdict: null, reason: textOf(resolved && resolved.reason) || 'resolve-failed', detail: resolved || null }
  }
  // 兼容两种交法：`{actor}` 或直接把 ActorContext 当返回值（后者更自然，但前者更显式）。
  const candidate = resolved.actor !== undefined ? resolved.actor : resolved
  if (!isActorContext(candidate)) {
    return { ok: false, actor: null, verdict: null, reason: 'bad-actor-shape' }
  }
  const actor = normalizeActor(candidate)
  const verdict = trustVerdict(actor, options)
  if (!verdict.ok) {
    return { ok: false, actor, verdict, reason: verdict.reason, detail: verdict.detail }
  }
  return { ok: true, actor, verdict, reason: 'ok' }
}

/**
 * 把一个"可能是适配器、可能是裸身份"的入参统一成一个 ActorContext。
 *
 * 为什么需要：现阶段大量既有调用点还是 `actorSessionId: 'session-xxx'` 的裸字符串。
 * 这个函数让内核能同时吃两种形状，**过渡期不用改 187 处调用**。
 * 它只做兼容，不做信任判定——信任判定在 `actorOf()` 里。
 */
export function actorInputOf(input, options = {}) {
  const coerced = coerceActor(input, options)
  if (!coerced.ok) return { ok: false, actor: null, reason: coerced.reason || 'no-principal', legacy: false }
  return { ok: true, actor: coerced.actor, reason: 'ok', legacy: coerced.legacy === true }
}

/**
 * 适配器能力调用的统一收口：把"可能抛/可能返回怪形状"的返回值规整成
 * `{ok, value, reason, error}`。**永不抛**。
 *
 * 为什么需要：契约要求适配器"永不抛"，但**要求不等于事实**。内核不能因为
 * 某个适配器实现写得糙就整条崩掉——那会把"适配器的问题"变成"体系的问题"。
 */
export function callAdapter(adapter, method, ...args) {
  const shape = validateAdapter(adapter)
  if (!shape.ok) return { ok: false, value: null, reason: `bad-adapter:${shape.reason}`, error: null }
  if (typeof adapter[method] !== 'function') return { ok: false, value: null, reason: 'no-such-method', error: null }
  try {
    const value = adapter[method](...args)
    return { ok: true, value: value === undefined ? null : value, reason: 'ok', error: null }
  } catch (error) {
    return { ok: false, value: null, reason: 'adapter-threw', error: error && error.message ? error.message : String(error) }
  }
}
