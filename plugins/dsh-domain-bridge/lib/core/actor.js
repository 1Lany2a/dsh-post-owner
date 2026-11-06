/**
 * 内核·调用者身份上下文（actor.js）—— 形状 / 校验 / 分档信任。
 *
 * 权力：决定"调用者是谁、这份身份可信到什么程度"这一件事的**唯一形状与唯一判定**：
 *       ① `ActorContext` 的顶层键（5 个，顺序即契约；第 6 个 `postId` 被明确排除，见下）；
 *       ② 从过渡期裸字符串 `actorSessionId` 包一层兼容上下文的入口；
 *       ③ 把"可能是上下文 / 可能是裸串 / 可能是 null"统一收成同一个形状；
 *       ④ **信任档 → 放不放行的准入闸** `trustVerdict()`；
 *       ⑤ 摊平给事件流用的 `actorForEvent()`（authority 恒为 null）。
 *       它**不决定**"调用者有什么权限"——权限只能由内核从账本算出来（posts.js:authorityOf）。
 * 依赖：零。**一个 import 都没有**（连 `node:` 都不用），也不 import 本仓任何模块。
 *       原因：这个文件要能被第二个宿主原样拷走；带进任何 import 都会把宿主耦合一起带过去。
 * 可改状态：无。纯函数，不写盘、不读盘、不碰环境变量、不建目录、不看时钟。
 * 阈值/上限：本文件**没有新增任何阈值或上限**（不截断、不丢弃、不限制条数，也没有超时/重试参数）。
 *
 * ── 六条硬规矩（改本文件前先读完这六条）────────────────────────────────────
 * 1. **`postId` 不在 `ActorContext` 里**：岗不被信任地声明，只能由内核从账本算出来。
 *    调用者顶多能说"我是谁"，不能说"我占着哪个岗"。所以这里连 `postId` 这个键都不存在。
 * 2. **`cwd` 只喂 bindings 解析，永不参与权限判定。** 本轮用例用"只改 cwd、`trustVerdict`
 *    深度相等"把它钉成机械断言，而不是一句口号。
 * 3. **信任判定在内核侧**：`trustVerdict()` 就住在这个文件里，由内核直接调，
 *    **不靠适配层自觉**。适配层只负责如实标注 method；放不放行由内核说了算。
 * 4. **诚实声明边界**：如果未来某个 Harness 有直接改 `state/posts.json` 的文件权限，
 *    **这层拦不住它**。真正的安全边界只能靠进程隔离 + 文件权限 + 受控服务接口。
 *    "内核不 import 宿主"是**依赖解耦**，不是**安全隔离**——两件事不许混着说。
 * 5. `cli-claim` 只是**操作者声明**，不是强身份认证。只适用于"本机、单用户、自己对自己负责"，
 *    不得用于多用户或远程部署。所以它要求 `host.id === 'cli'`，且拒绝时给 `AUTHORITY_DENIED`。
 * 6. **零外部依赖**：只许 `node:` 内置（本文件一个都不需要，所以连内置也不 import）。
 *    不许 import 本仓任何模块（测试用源码扫描钉着）。
 *
 * 为什么需要它（背景）：`identity.js:hostIdentity(exec)` 只把 `exec.agent.id` 抽成一个裸字符串
 * 交给内核。内核拿到的 `actorSessionId` 无法区分"宿主真注入" / "CLI 自己敲" / "适配器编的"，
 * 信任强度在进入内核的那一刻就丢了。于是第二个宿主可以自称 `session-admin` 而内核无法拒绝。
 * 本文件把身份升级成带信任档的上下文，并把判定放在内核侧。
 *
 * ⚠️ 刻意**不含** `postId`（见硬规矩 1）。
 */

/** 认证方式枚举：**信任档就是这三档**，顺序从强到弱。多一档都不行（用例 12 钉着）。 */
export const ACTOR_METHODS = Object.freeze(['host-attested', 'cli-claim', 'unverified'])

/** 宿主标识枚举：内核认得的宿主只有这三个。第二个宿主必须是新的一档，不能借用别人的。 */
export const ACTOR_HOSTS = Object.freeze(['dsh', 'cli', 'harness-b'])

/** 调用者主体类型：会话 / 命令行使用者 / 自动化脚本。它只影响"要不要额外留痕"。 */
export const ACTOR_PRINCIPAL_TYPES = Object.freeze(['session', 'cli', 'automation'])

/**
 * `ActorContext` 的 5 个顶层键，**顺序即契约**（测试按它校验形状）。刻意没有 `postId`。
 * ⚠️ 口径说明：任务书写的是"6 个键"，但钉死的形状字面量只有 5 个顶层键
 * （principal / host / authentication / cwd / requestId），第 6 个 `postId` 被明确**排除**。
 * 这里按**字面量**实现（形状优先于计数）；要加第 6 个键必须先改形状契约，不许在本文件里私加。
 */
export const ACTOR_KEYS = Object.freeze(['principal', 'host', 'authentication', 'cwd', 'requestId'])

/** 拒绝时的错误码字面量：内核原样转成回执里的 `code`（与 posts.js:CODES.AUTHORITY_DENIED 同值）。 */
const AUTHORITY_DENIED = 'AUTHORITY_DENIED'

/** `actorFromLegacy()` 额外挂的标记键（不污染上面 5 个顶层键）。 */
const LEGACY_FLAG = 'legacy'

/** 拿不到 instanceId 时的占位：**不是**伪造的实例号，只表示"不知道"。 */
const UNKNOWN_INSTANCE = 'unknown'

const METHOD_DEFAULT = 'unverified' // 默认最不安全那一档：拿不准就拒绝
const HOST_DEFAULT = 'dsh' // 默认宿主（配合 METHOD_DEFAULT，默认 actor 一定被拒）
const PRINCIPAL_TYPE_DEFAULT = 'session'

/* --------------------------------------------------------------- 内部小工具 */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 宽松取文本（身份 id 允许被"当字符串取"）：`null/undefined` ⇒ ''，其它 ⇒ String 后 trim。 */
function textOf(value) {
  if (value === undefined || value === null) return ''
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

/** 严格取文本：只认非空字符串，其余一律 null（cwd / requestId / instanceId / credentialId）。 */
function stringOrNull(value) {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return text ? text : null
}

/** 枚举取值：不在枚举里就退回 fallback（默认档永远是最保守的那一档）。 */
function pick(value, allowed, fallback) {
  const text = textOf(value)
  return allowed.includes(text) ? text : fallback
}

/* --------------------------------------------------------------- 形状 */

/**
 * 造一个 `ActorContext`。缺字段按默认补齐，**绝不抛**（传垃圾也不抛）。
 *
 * 默认值是刻意选的最弱组合：`host.id='dsh'` 但 `authentication.method='unverified'` ——
 * 默认 actor 一定过不了 `trustVerdict()`。**"默认放行"是设计事故，不是便利**。
 * 多余字段一律丢弃（顶层只出 `ACTOR_KEYS` 那 5 个键，顺序一致）。
 *
 * 签名照抄 `{principal, host, authentication, cwd, requestId} = {}` 的语义：这五个键是唯一的入口。
 * 实现上先判一次对象再解构，是为了兑现"**绝不抛**"——直接写 `({...} = {})` 时 `makeActor(null)`
 * 会抛 TypeError（解构 null），那就不叫"绝不抛"了。
 */
export function makeActor(input = {}) {
  const src = input !== null && typeof input === 'object' && !Array.isArray(input) ? input : {}
  const { principal, host, authentication, cwd, requestId } = src
  return normalizeActor({ principal, host, authentication, cwd, requestId })
}

/**
 * 🔑 从**过渡期的裸字符串**包一个 `ActorContext`（兼容层）。
 *
 * 老代码全是 `actorSessionId: 'session-xxx'`。这一层让内核能同时吃两种形状，
 * 而不必让每个调用点在同一个提交里改完。
 *
 * @param sessionId 裸会话 id（空白 ⇒ 仍然造出 id:null 的上下文，由 `coerceActor` 判 no-principal）
 * @param options   `{ hostId='dsh', method='host-attested', cwd=null, requestId=null }`
 *                  ⚠️ `method` 的默认值 `'host-attested'` 只对**老路径**成立：
 *                  它表示"这是 1.0 之前宿主注入的 id，沿用旧口径"。新接入的 CLI 必须显式传
 *                  `method:'cli-claim'`，不许蹭这个默认值。
 *
 * 返回对象比 `makeActor()` 多一个**额外**键 `legacy: true`（放在最后，不污染 5 个契约键）。
 */
export function actorFromLegacy(sessionId, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const base = makeActor({
    principal: { type: 'session', id: textOf(sessionId) || null },
    host: { id: pick(opts.hostId, ACTOR_HOSTS, HOST_DEFAULT), instanceId: stringOrNull(opts.instanceId) || UNKNOWN_INSTANCE },
    authentication: { method: pick(opts.method, ACTOR_METHODS, 'host-attested'), credentialId: stringOrNull(opts.credentialId) },
    cwd: opts.cwd,
    requestId: opts.requestId,
  })
  return { ...base, [LEGACY_FLAG]: true }
}

/**
 * 统一入口：吃"可能是 ActorContext、可能是裸字符串、可能是 null"，一律吐 ActorContext。
 *
 * 判定顺序（机械）：
 *   ① 形状像 ActorContext（有 principal 且有 host 且 authentication.method 在枚举里，
 *      且 principal.id 非空）⇒ 规范后返回，`legacy:false`
 *   ② 非空字符串                ⇒ `actorFromLegacy`，`legacy:true`
 *   ③ `{ sessionId }` / `{ actorSessionId }` ⇒ 取那个字段当字符串，`legacy:true`
 *   ④ 其它（null/undefined/数字/空串/形状不完整）⇒ `{ok:false, actor:null, reason:'no-principal'}`
 *
 * ⚠️ `ok:false` 只在"真的拿不到任何身份"时出现；`ok:true` 的 actor **一定**有 principal.id，
 *    所以内核不必先判空再判信任（`trustVerdict` 仍然会再判一次，双保险）。
 *
 * ⚠️ **半形状的对象按"没有身份"处理**（有 principal 没 host、method 不在枚举里、principal.id 为空）：
 *    走 `no-principal`，**不做**"尽力猜一个身份"的兜底。宁可少认，不可错认——
 *    一个连形状都不完整的上下文，它的 principal.id 也不比裸字符串可信。
 *
 * @param options 透传给 `actorFromLegacy`（`{hostId, method, cwd, requestId, instanceId, credentialId}`）
 */
export function coerceActor(input, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  if (hasActorShape(input)) {
    return { ok: true, actor: normalizeActor(input), reason: null, legacy: false }
  }
  if (typeof input === 'string') {
    const id = input.trim()
    if (!id) return { ok: false, actor: null, reason: 'no-principal', legacy: false }
    return { ok: true, actor: actorFromLegacy(id, opts), reason: null, legacy: true }
  }
  if (isPlainObject(input)) {
    // 只认这两个字段；取不出非空值 ⇒ 当作没有身份（不猜、不兜底成别的键）。
    const id = textOf(input.sessionId) || textOf(input.actorSessionId)
    if (!id) return { ok: false, actor: null, reason: 'no-principal', legacy: false }
    return { ok: true, actor: actorFromLegacy(id, opts), reason: null, legacy: true }
  }
  return { ok: false, actor: null, reason: 'no-principal', legacy: false }
}

/**
 * 形状校验（**不改值，只判**）。
 *
 * 判据：5 个契约键都在、且类型都对——
 *   `principal{type∈枚举, id:string|null}`、`host{id∈枚举, instanceId:string}`、
 *   `authentication{method∈枚举, credentialId:string|null}`、`cwd:string|null`、`requestId:string|null`。
 * 额外键**不影响**判定（`legacy` 标记就是额外键），但 `normalizeActor` 会把它们丢掉。
 *
 * ⚠️ 它**不判信任**：一个 unverified 的上下文仍然是合法形状。信任只看 `trustVerdict`。
 */
export function isActorContext(value) {
  if (!isPlainObject(value)) return false
  if (!hasActorShape(value)) return false
  const { principal, host, authentication, cwd, requestId } = value
  if (principal.id !== null && typeof principal.id !== 'string') return false
  if (typeof host.instanceId !== 'string') return false
  if (authentication.credentialId !== null && typeof authentication.credentialId !== 'string') return false
  if (!Object.prototype.hasOwnProperty.call(value, 'cwd') || (cwd !== null && typeof cwd !== 'string')) return false
  if (!Object.prototype.hasOwnProperty.call(value, 'requestId') || (requestId !== null && typeof requestId !== 'string')) return false
  return true
}

/** 浅层判据：principal / host / authentication 三个子对象在，且枚举值合法、principal.id 非空。 */
function hasActorShape(value) {
  if (!isPlainObject(value)) return false
  const { principal, host, authentication } = value
  if (!isPlainObject(principal) || !isPlainObject(host) || !isPlainObject(authentication)) return false
  if (!ACTOR_PRINCIPAL_TYPES.includes(textOf(principal.type))) return false
  if (!textOf(principal.id)) return false
  if (!ACTOR_HOSTS.includes(textOf(host.id))) return false
  if (!ACTOR_METHODS.includes(textOf(authentication.method))) return false
  return true
}

/**
 * 归一：缺字段补默认，多余字段丢弃，**绝不抛**。
 *
 * 对垃圾输入（null / 字符串 / 数组 / 数字）返回"全默认的 actor"（method 必为 `unverified`），
 * 而不是 null —— 调用方少写一个判空。但这意味着**别拿它当校验用**：要判"这到底是不是一个
 * 上下文"，用 `isActorContext()`；要造，用 `makeActor()`。
 */
export function normalizeActor(value) {
  const src = isPlainObject(value) ? value : {}
  const principal = isPlainObject(src.principal) ? src.principal : {}
  const host = isPlainObject(src.host) ? src.host : {}
  const authentication = isPlainObject(src.authentication) ? src.authentication : {}
  return {
    principal: {
      type: pick(principal.type, ACTOR_PRINCIPAL_TYPES, PRINCIPAL_TYPE_DEFAULT),
      id: textOf(principal.id) || null,
    },
    host: {
      id: pick(host.id, ACTOR_HOSTS, HOST_DEFAULT),
      instanceId: stringOrNull(host.instanceId) || UNKNOWN_INSTANCE,
    },
    authentication: {
      method: pick(authentication.method, ACTOR_METHODS, METHOD_DEFAULT),
      credentialId: stringOrNull(authentication.credentialId),
    },
    cwd: stringOrNull(src.cwd),
    requestId: stringOrNull(src.requestId),
  }
}

/* --------------------------------------------------------------- 信任闸 */

function verdict(ok, method, reason, detail, requiresAudit) {
  return {
    ok,
    method,
    reason,
    code: ok ? null : AUTHORITY_DENIED,
    detail,
    requiresAudit,
  }
}

/**
 * 🔑 信任档 → 是否放行。**这是内核的准入闸**，拒了就等于 `AUTHORITY_DENIED`。
 *
 * 规则（一条都不能少，顺序固定）：
 *   ⑤ 没有 actor / `principal.id` 为空 ⇒ 拒绝 `no-principal`
 *   ④ `method` 不在枚举里            ⇒ 拒绝 `unknown-host`
 *   ③ `method === 'unverified'`      ⇒ **一律拒绝**（`unverified`）
 *   ② `method === 'cli-claim'`       ⇒ **只在** `host.id === 'cli'` 且 `options.allowCliClaim !== false`
 *                                     时放行（`requiresAudit:true`）；否则 `cli-single-user-only`
 *   ① `method === 'host-attested'`   ⇒ 放行 `trusted`（宿主 id 还必须在 `ACTOR_HOSTS` 里）
 *
 * 额外护栏（比上面五条更严，不与任何一条冲突）：`method === 'host-attested'` 时，
 * `host.id` 不在 `ACTOR_HOSTS` 里 ⇒ 拒绝 `unknown-host`。理由：枚举外的宿主名谁都能写，
 * 认下来等于让"自称某个未知宿主"变成可信来源。
 *
 * `requiresAudit`：放行时看 `method === 'cli-claim'` 或 `principal.type === 'automation'`；
 * **拒绝时一律 true**——拒绝路径必须留痕，这是安全日志的口径。
 *
 * ⚠️ **`cwd` 绝不参与判定**：本函数从头到尾不读 `actor.cwd`/`actor.requestId`。
 *    只改 cwd 时返回对象深度相等（用例 7 是机械断言）。
 *
 * @param options `{ allowCliClaim?:boolean }`（false ⇒ CLI 声明档直接拒；缺省＝允许）
 */
export function trustVerdict(actor, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  const allowCliClaim = opts.allowCliClaim !== false
  const src = isPlainObject(actor) ? actor : null
  const principal = src && isPlainObject(src.principal) ? src.principal : {}
  const host = src && isPlainObject(src.host) ? src.host : {}
  const authentication = src && isPlainObject(src.authentication) ? src.authentication : {}

  const rawMethod = textOf(authentication.method)
  const method = rawMethod || null // 归一化后的 method：认得的原样给，认不得的如实回原文（证据不许洗白）
  const principalId = textOf(principal.id)
  const principalType = textOf(principal.type)
  const hostId = textOf(host.id)
  const auditByDefault = principalType === 'automation' || rawMethod === 'cli-claim'

  // ⑤ 没有身份
  if (!src || !principalId) {
    return verdict(
      false,
      method,
      'no-principal',
      '没有可识别的调用者身份（principal.id 为空）⇒ 内核拒绝这次调用。',
      true,
    )
  }
  // ④ 信任档不在枚举里
  if (!ACTOR_METHODS.includes(rawMethod)) {
    return verdict(
      false,
      method,
      'unknown-host',
      `authentication.method 不在受支持枚举（${rawMethod ? rawMethod : '缺失'}）⇒ 无法判定信任档，拒绝。`,
      true,
    )
  }
  // ③ 未验证
  if (rawMethod === 'unverified') {
    return verdict(
      false,
      method,
      'unverified',
      '调用者身份未经验证（unverified）⇒ 一律拒绝；未验证的身份不得触达写入路径。',
      true,
    )
  }
  // ② CLI 声明档：只在本机 CLI 单用户场景放行
  if (rawMethod === 'cli-claim') {
    if (!allowCliClaim || hostId !== 'cli') {
      return verdict(
        false,
        method,
        'cli-single-user-only',
        'cli-claim 只是操作者声明，不是强身份认证：仅限本机、单用户、host.id 为 cli 时放行；'
          + `本次 host.id 为 ${hostId || '缺失'}${allowCliClaim ? '' : '，且 allowCliClaim=false'} ⇒ 拒绝。`,
        true,
      )
    }
    return verdict(
      true,
      method,
      'trusted',
      'CLI 操作者声明成立（本机单用户）；按声明放行，但必须额外留痕（不冒充宿主认证）。',
      true,
    )
  }
  // ① 宿主认证档：宿主 id 必须是内核认得的那个（枚举外的宿主名谁都能写，认下来就是假信任）
  if (!ACTOR_HOSTS.includes(hostId)) {
    return verdict(
      false,
      method,
      'unknown-host',
      `host-attested 来自内核不认识的宿主（${hostId || '缺失'}）⇒ 拒绝：枚举外的宿主名不构成信任来源。`,
      true,
    )
  }
  return verdict(
    true,
    method,
    'trusted',
    `宿主已注入身份（host.id=${hostId}，host-attested）⇒ 信任成立。`,
    auditByDefault,
  )
}

/* --------------------------------------------------------------- 出事件流 */

/**
 * 把 `ActorContext` 摊平成事件流要的三个字段（给 events.js 的 actor 段用）。
 *
 * ⚠️ `authority` 在这里**永远是 null** —— 权限只能由内核从账本算出来，
 * 绝不允许一个"调用方自称的权限"流进事件流。所以：
 *   · 函数签名里**不收** authority；
 *   · `actor` 上就算被人塞了 `authority` 字段，也**不读**；
 *   · 第二个参数（兼容位）里就算有人传 `authority`，也**不读**。
 *
 * 拿不到身份（null / 无 principal.id）⇒ `null`（事件行的 actor 段就该是 null，不是假对象）。
 */
export function actorForEvent(actor, options = {}) {
  // 第二个参数刻意不读任何键（尤其不读 options.authority）：见上面的 ⚠️。
  void options
  const src = isPlainObject(actor) ? actor : null
  const principal = src && isPlainObject(src.principal) ? src.principal : {}
  const sessionId = textOf(principal.id)
  if (!sessionId) return null
  const authentication = src && isPlainObject(src.authentication) ? src.authentication : {}
  const rawMethod = textOf(authentication.method)
  return {
    sessionId,
    authority: null,
    method: rawMethod || null,
  }
}

/* --------------------------------------------------------------- 人话 */

/**
 * 人话描述（回执/日志用）。永不抛、永不返回空串、永不吐出 `undefined` / `null` 字样。
 *
 * 例：`'会话 session-abc（dsh，host-attested）'`、认不出身份 ⇒ `'无身份'`。
 */
export function describeActor(actor) {
  const src = isPlainObject(actor) ? actor : null
  if (!src) return '无身份'
  const principal = isPlainObject(src.principal) ? src.principal : {}
  const id = textOf(principal.id)
  if (!id) return '无身份'
  const type = textOf(principal.type)
  const label = type === 'session' ? '会话' : type === 'cli' ? '命令行调用者' : type === 'automation' ? '自动化调用者' : '调用者'
  const host = isPlainObject(src.host) ? src.host : {}
  const authentication = isPlainObject(src.authentication) ? src.authentication : {}
  const hostId = textOf(host.id) || '未知宿主'
  const method = textOf(authentication.method) || METHOD_DEFAULT
  return `${label} ${id}（${hostId}，${method}）`
}
