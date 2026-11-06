/**
 * L3 · `cli` 适配器 —— 把"操作者在终端里自己声明身份"翻译成 ActorContext。
 *
 * 权力：无。它只能把 `--session` 这个字符串翻成一个**弱信任**的 ActorContext。
 * 依赖：`../../core/actor.js`。
 * 可改状态：无。
 *
 * ── 为什么 CLI 只能用 `cli-claim`（不能蹭 host-attested）─────────────────────────
 * `host-attested` 的意思是"宿主担保这个 id 是真的"。CLI 没有宿主，`--session` 是谁敲的、
 * 敲的是谁，**没有任何人担保**。把它冒充成 host-attested，就等于让"能跑脚本的东西"
 * 拿到和真会话一样的信任 —— 那正是这套分档要防的事。
 *
 * 所以：`cli-claim` + `host.id = 'cli'`。内核侧 `trustVerdict()` 对它的口径是
 * **"只在本机、单用户、自己对自己负责"时放行，并且必须留痕**（`requiresAudit: true`）。
 * 多用户或远程部署不得使用 —— 这一条要写进 CLI 的 `--help` 与 README，不能只写在注释里。
 */

import { actorFromLegacy } from '../../core/actor.js'

/** 适配器自报身份。 */
export const host = 'cli'

const INSTANCE = 'cli-0001'

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

/**
 * CLI 侧解析身份：`hostCtx` 就是 `{ sessionId, cwd? }`（来自 `--session` 与当前目录）。
 *
 * **拿不到 `--session` 就如实回 `{ok:false}`，绝不默认成某个"操作员"**——
 * 那会让"忘了写 --session"变成"以某个特权身份执行"。
 */
export function resolveActor(hostCtx) {
  const src = hostCtx && typeof hostCtx === 'object' ? hostCtx : {}
  const sessionId = textOf(src.sessionId)
  if (!sessionId) return { ok: false, reason: 'no-session-flag' }
  return {
    ok: true,
    actor: actorFromLegacy(sessionId, {
      hostId: 'cli',
      method: 'cli-claim',
      cwd: textOf(src.cwd) || null,
      requestId: textOf(src.requestId) || null,
    }),
  }
}

/** CLI 不建会话（它自己不提供会话，只能操作既有身份）。 */
export function createSession() {
  return { ok: false, reason: 'cli-cannot-create-session' }
}

/** CLI 不投递（投递要有宿主队列；CLI 只做治理操作）。 */
export function deliver() {
  return { ok: false, reason: 'cli-cannot-deliver' }
}

/**
 * "会话在线吗" —— CLI **根本不知道**。
 * 如实回 `null`（＝未知），而不是 `false`（＝确定不在线）：这两者被混为一谈时，
 * 会把"我没法查"误当成"它死了"，进而触发不该有的补偿。
 */
export function isAlive() {
  return null
}

export function start() {
  return { ok: true, reason: 'no-op' }
}
export function stop() {
  return { ok: true, reason: 'no-op' }
}

/** 装配好的适配器对象。 */
export const cliAdapter = {
  host,
  resolveActor,
  createSession,
  deliver,
  isAlive,
  start,
  stop,
}
