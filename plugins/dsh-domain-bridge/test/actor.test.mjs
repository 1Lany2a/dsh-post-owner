/**
 * 内核·调用者身份上下文（actor.js）的自测套件。
 *
 * 权力：只验证 `lib/core/actor.js` 的对外契约（形状 / 兼容层 / 信任闸 / 出事件流 / 人话描述）；
 *       不测、也不改任何其他模块，不把它接进任何原语。
 * 依赖：`node:assert/strict`、`node:fs`（只读本模块源码做"零依赖"自检）与 `../lib/core/actor.js`。
 * 可改状态：无。只读、只在内存里断言，**不写盘、不建目录、不需要临时目录**。
 *
 * 为什么这 12 条是硬需求：`identity.js:hostIdentity(exec)` 今天只把 `exec.agent.id` 抽成裸字符串，
 * 信任强度在进内核那一刻就丢了。这组用例钉住"形状不许漂、兼容层能同时吃两种形状、
 * 信任判定在内核侧、cwd 不参与判定、authority 永不进事件流"。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  ACTOR_HOSTS,
  ACTOR_METHODS,
  ACTOR_PRINCIPAL_TYPES,
  actorForEvent,
  actorFromLegacy,
  coerceActor,
  describeActor,
  isActorContext,
  makeActor,
  normalizeActor,
  trustVerdict,
} from '../lib/core/actor.js'

let passed = 0
let failed = 0
const failures = []

function ok(cond, message) {
  assert.ok(cond, message)
}
function eq(actual, expected, message) {
  assert.deepEqual(actual, expected, message)
}
async function kase(id, title, fn) {
  try {
    await fn()
    passed += 1
    console.log(`[PASS] ${id} ${title}`)
  } catch (error) {
    failed += 1
    failures.push({ id, title, message: String(error && error.message ? error.message : error) })
    console.log(`[FAIL] ${id} ${title} — ${error && error.message ? error.message : String(error)}`)
  }
}
function hasChinese(text) {
  return /[\u4e00-\u9fa5]/.test(String(text || ''))
}
function noNullWord(text) {
  const lower = String(text || '').toLowerCase()
  return !lower.includes('null') && !lower.includes('undefined')
}

/* --------------------------------------------------------------- 样本 */

/** 契约形状的顶层 5 个键（**顺序即契约**）。刻意没有 `postId`。 */
const SHAPE_KEYS = ['principal', 'host', 'authentication', 'cwd', 'requestId']

/** 一个真的 ActorContext（宿主认证档）。 */
const HOST_ACTOR = makeActor({
  principal: { type: 'session', id: 'session-abc' },
  host: { id: 'dsh', instanceId: 'inst-1' },
  authentication: { method: 'host-attested', credentialId: 'cred-1' },
  cwd: 'd:/work/misas',
  requestId: 'req-1',
})

/* --------------------------------------------------------------- 用例 */

// 1. 空参默认：形状完整 + 默认最不安全
await kase(1, 'makeActor() 空参 ⇒ 形状完整，method 默认 unverified（不是 host-attested）', () => {
  const actor = makeActor()
  eq(Object.keys(actor), SHAPE_KEYS, '空参也必须出满契约的 5 个键（顺序一致）')
  eq(actor.authentication.method, 'unverified', '默认必须是 unverified：拿不准就拒绝')
  ok(actor.principal && typeof actor.principal === 'object', 'principal 必须存在')
  ok(actor.host && typeof actor.host === 'object', 'host 必须存在')
  eq(actor.principal.id, null, '空参没有 principal.id')
  eq(actor.principal.type, 'session', 'principal.type 必须有默认值（枚举内）')
  eq(actor.host.id, 'dsh', 'host.id 必须有默认值（枚举内）')
  ok(typeof actor.host.instanceId === 'string' && actor.host.instanceId.length > 0, 'instanceId 必须是非空字符串')
  eq(actor.authentication.credentialId, null, '空参没有 credentialId')
  eq(actor.cwd, null, '空参 cwd 为 null')
  eq(actor.requestId, null, '空参 requestId 为 null')
  ok(!Object.prototype.hasOwnProperty.call(actor, 'postId'), 'ActorContext 里**不许**有 postId（硬规矩 1）')

  // "绝不抛"必须包含 null：直接解构 null 会抛 TypeError，那不是"绝不抛"
  let nullSafe = null
  try {
    nullSafe = makeActor(null)
  } catch (error) {
    throw new Error(`makeActor(null) 抛错了（违约：绝不抛）：${error && error.message}`)
  }
  eq(nullSafe, makeActor(), 'makeActor(null) 必须等价于空参（并落到最保守的默认档）')
})

// 2. 多余字段被丢弃
await kase(2, 'makeActor 多余字段被丢弃（Object.keys 精确等于契约键）', () => {
  const actor = makeActor({
    principal: { type: 'session', id: 'session-x', evil: 'yes' },
    host: { id: 'dsh', instanceId: 'i', extra: 1 },
    authentication: { method: 'host-attested', credentialId: null, forged: true },
    cwd: 'd:/a',
    requestId: 'req-2',
    postId: 'demo:p1', // 硬规矩 1：岗不许被声明，必须被丢掉
    authority: 'system', // 权限不许自称，必须被丢掉
    legacy: true, // 这个标记只许 actorFromLegacy 带，makeActor 不许
  })
  eq(Object.keys(actor), SHAPE_KEYS, `顶层键必须精确等于 ${SHAPE_KEYS.length} 个契约键，实际 ${Object.keys(actor).length}`)
  ok(!Object.prototype.hasOwnProperty.call(actor, 'postId'), 'postId 必须被丢弃')
  ok(!Object.prototype.hasOwnProperty.call(actor, 'authority'), 'authority 必须被丢弃')
  ok(!Object.prototype.hasOwnProperty.call(actor, 'legacy'), 'makeActor 不许偷偷带 legacy 标记')
  eq(Object.keys(actor.principal), ['type', 'id'], 'principal 只留 type/id')
  eq(Object.keys(actor.host), ['id', 'instanceId'], 'host 只留 id/instanceId')
  eq(Object.keys(actor.authentication), ['method', 'credentialId'], 'authentication 只留 method/credentialId')
  eq(normalizeActor(actor), actor, 'normalizeActor 对已规范对象幂等')
})

// 3. coerceActor 四种（实际五种）输入
await kase(3, 'coerceActor：真上下文 / 裸串 / {sessionId} / {actorSessionId} / null', () => {
  // ① 真 ActorContext ⇒ 原样规范，legacy:false
  const fromContext = coerceActor(HOST_ACTOR)
  eq(fromContext.ok, true, '真上下文必须 ok:true')
  eq(fromContext.legacy, false, '真上下文不是 legacy')
  eq(fromContext.reason, null, '成功时 reason 应为 null')
  eq(fromContext.actor, HOST_ACTOR, '真上下文必须逐字段保持不变')

  // ② 裸字符串 ⇒ actorFromLegacy，legacy:true
  const fromString = coerceActor('session-legacy-1')
  eq(fromString.ok, true, '非空字符串必须 ok:true')
  eq(fromString.legacy, true, '裸串走兼容层，legacy 必须是 true')
  eq(fromString.actor.principal.id, 'session-legacy-1', '裸串必须变成 principal.id')
  eq(fromString.actor.authentication.method, 'host-attested', '裸串默认沿用旧口径 host-attested')
  eq(fromString.actor.legacy, true, '返回的 actor 上要带 legacy:true 标记')
  eq(Object.keys(fromString.actor).length, SHAPE_KEYS.length + 1, 'legacy 是额外键，不污染契约键')

  // ③ { sessionId } / ④ { actorSessionId } ⇒ 取那个字段
  const fromSessionId = coerceActor({ sessionId: 'session-s1' })
  eq(fromSessionId.ok, true, '{sessionId} 必须 ok:true')
  eq(fromSessionId.legacy, true, '{sessionId} 走兼容层')
  eq(fromSessionId.actor.principal.id, 'session-s1', '{sessionId} 必须被取出来')

  const fromActorSessionId = coerceActor({ actorSessionId: 'session-a1' })
  eq(fromActorSessionId.ok, true, '{actorSessionId} 必须 ok:true')
  eq(fromActorSessionId.legacy, true, '{actorSessionId} 走兼容层')
  eq(fromActorSessionId.actor.principal.id, 'session-a1', '{actorSessionId} 必须被取出来')

  // ⑤ null ⇒ 无身份
  const fromNull = coerceActor(null)
  eq(fromNull.ok, false, 'null 必须 ok:false')
  eq(fromNull.actor, null, 'null 不给 actor')
  eq(fromNull.reason, 'no-principal', 'null 的 reason 必须是 no-principal')

  // 兼容层的选项必须真的被用上（CLI 接第二宿主时不许蹭默认值）
  const cliActor = coerceActor('session-cli', { hostId: 'cli', method: 'cli-claim', cwd: 'd:/cli' })
  eq(cliActor.actor.host.id, 'cli', 'options.hostId 必须生效')
  eq(cliActor.actor.authentication.method, 'cli-claim', 'options.method 必须生效')
  eq(cliActor.actor.cwd, 'd:/cli', 'options.cwd 必须生效')
  eq(trustVerdict(cliActor.actor).ok, true, 'CLI 声明档在 host.id=cli 时应放行（配合用例 5）')
})

// 4. 空串 / null 不抛
await kase(4, "coerceActor('') 与 coerceActor(null) ⇒ {ok:false, reason:'no-principal'} 且不抛", () => {
  for (const input of ['', '   ', null, undefined, 0, 42, false, [], {}]) {
    let out
    try {
      out = coerceActor(input)
    } catch (error) {
      throw new Error(`coerceActor(${JSON.stringify(input)}) 抛错了：${error && error.message}`)
    }
    eq(out.ok, false, `输入 ${JSON.stringify(input)} 必须 ok:false`)
    eq(out.actor, null, `输入 ${JSON.stringify(input)} 不给 actor`)
    eq(out.reason, 'no-principal', `输入 ${JSON.stringify(input)} 的 reason 必须是 no-principal`)
  }
  // 半形状的对象也按"没有身份"处理：宁可少认，不可错认（不猜、不兜底）
  const halfShapes = [
    { principal: { type: 'session', id: 'session-half' } }, // 有 principal 没 host
    { host: { id: 'dsh', instanceId: 'i' }, authentication: { method: 'host-attested' } }, // 没 principal
    { principal: { type: 'session', id: 'session-half' }, host: { id: 'dsh', instanceId: 'i' }, authentication: { method: 'bogus' } },
  ]
  for (const input of halfShapes) {
    const out = coerceActor(input)
    eq(out.ok, false, `半形状 ${JSON.stringify(input)} 必须 ok:false（不许猜出一个身份）`)
    eq(out.reason, 'no-principal', '半形状的 reason 必须是 no-principal')
  }
})

// 5. trustVerdict 五条规则正反两面
await kase(5, 'trustVerdict：host-attested 放行 / cli-claim+dsh 拒 / cli-claim+cli 放行 / unverified 拒 / 乱填拒 / null 拒', () => {
  // ① host-attested 放行
  const trusted = trustVerdict(HOST_ACTOR)
  eq(trusted.ok, true, 'host-attested 必须放行')
  eq(trusted.reason, 'trusted', 'host-attested 的 reason 必须是 trusted')
  eq(trusted.code, null, '放行时 code 必须是 null')
  eq(trusted.method, 'host-attested', 'method 必须归一化后回传')
  eq(trusted.requiresAudit, false, '纯会话的宿主认证不必额外留痕')

  // ② cli-claim + host=dsh ⇒ 拒绝
  const cliOnDsh = trustVerdict(makeActor({
    principal: { type: 'session', id: 'session-c1' },
    host: { id: 'dsh', instanceId: 'i' },
    authentication: { method: 'cli-claim' },
  }))
  eq(cliOnDsh.ok, false, 'cli-claim 在 dsh 宿主上必须拒绝（CLI 声明不许冒充宿主认证）')
  eq(cliOnDsh.reason, 'cli-single-user-only', '拒绝理由必须是 cli-single-user-only')

  // ③ cli-claim + host=cli ⇒ 放行，且必须留痕
  const cliOnCli = trustVerdict(makeActor({
    principal: { type: 'cli', id: 'local-operator' },
    host: { id: 'cli', instanceId: 'i' },
    authentication: { method: 'cli-claim' },
  }))
  eq(cliOnCli.ok, true, 'cli-claim + host.id=cli 必须放行')
  eq(cliOnCli.reason, 'trusted', '放行理由 trusted')
  eq(cliOnCli.requiresAudit, true, 'cli-claim 放行时必须 requiresAudit:true（不冒充）')
  eq(trustVerdict(makeActor({
    principal: { type: 'cli', id: 'local-operator' },
    host: { id: 'cli', instanceId: 'i' },
    authentication: { method: 'cli-claim' },
  }), { allowCliClaim: false }).ok, false, 'allowCliClaim:false 必须关掉 CLI 声明档')

  // ④ unverified 一律拒绝
  const unverified = trustVerdict(makeActor({
    principal: { type: 'session', id: 'session-u1' },
    host: { id: 'dsh', instanceId: 'i' },
    authentication: { method: 'unverified' },
  }))
  eq(unverified.ok, false, 'unverified 必须拒绝')
  eq(unverified.reason, 'unverified', 'unverified 的 reason 必须是 unverified')
  eq(unverified.requiresAudit, true, '拒绝路径必须留痕')

  // ⑤ method 乱填 ⇒ 拒绝
  const weird = trustVerdict({
    principal: { type: 'session', id: 'session-w1' },
    host: { id: 'dsh', instanceId: 'i' },
    authentication: { method: 'superuser' },
    cwd: null,
    requestId: null,
  })
  eq(weird.ok, false, '枚举外的 method 必须拒绝')
  eq(weird.reason, 'unknown-host', '枚举外的 method 理由必须是 unknown-host')
  eq(weird.method, 'superuser', 'method 要如实回传原文（证据不许洗白）')

  // ⑤' host-attested 但宿主名不在枚举里 ⇒ 也拒绝（更严，不与规则冲突）
  const unknownHost = trustVerdict({
    principal: { type: 'session', id: 'session-h1' },
    host: { id: 'harness-z', instanceId: 'i' },
    authentication: { method: 'host-attested' },
    cwd: null,
    requestId: null,
  })
  eq(unknownHost.ok, false, '枚举外的宿主名 + host-attested 必须拒绝')
  eq(unknownHost.reason, 'unknown-host', '理由必须是 unknown-host')

  // ⑤'' null actor / 空 principal ⇒ 拒绝
  const nullVerdict = trustVerdict(null)
  eq(nullVerdict.ok, false, 'null actor 必须拒绝')
  eq(nullVerdict.reason, 'no-principal', 'null actor 的 reason 必须是 no-principal')
  eq(nullVerdict.method, null, 'null actor 没有 method')
  const noId = trustVerdict({ principal: { type: 'session', id: '' }, host: { id: 'dsh', instanceId: 'i' }, authentication: { method: 'host-attested' } })
  eq(noId.ok, false, 'principal.id 为空必须拒绝')
  eq(noId.reason, 'no-principal', '空 id 的 reason 必须是 no-principal')
  eq(trustVerdict(undefined).ok, false, 'undefined actor 必须拒绝（永不抛）')
})

// 6. 所有拒绝都必须带 AUTHORITY_DENIED
await kase(6, "trustVerdict 的拒绝一律带 code:'AUTHORITY_DENIED'（内核原样转回执）", () => {
  const rejections = [
    trustVerdict(null),
    trustVerdict({ principal: { type: 'session', id: '' }, host: { id: 'dsh', instanceId: 'i' }, authentication: { method: 'host-attested' } }),
    trustVerdict(makeActor({ principal: { type: 'session', id: 's' }, host: { id: 'dsh', instanceId: 'i' }, authentication: { method: 'unverified' } })),
    trustVerdict(makeActor({ principal: { type: 'session', id: 's' }, host: { id: 'dsh', instanceId: 'i' }, authentication: { method: 'cli-claim' } })),
    trustVerdict({ principal: { type: 'session', id: 's' }, host: { id: 'dsh', instanceId: 'i' }, authentication: { method: 'nope' } }),
    trustVerdict({ principal: { type: 'session', id: 's' }, host: { id: 'harness-z', instanceId: 'i' }, authentication: { method: 'host-attested' } }),
  ]
  for (const row of rejections) {
    eq(row.ok, false, '这些样本都必须被拒绝')
    eq(row.code, 'AUTHORITY_DENIED', `拒绝必须带 AUTHORITY_DENIED，实际 ${row.code}`)
    ok(typeof row.detail === 'string' && row.detail.length > 0, '拒绝必须给人话 detail')
    ok(hasChinese(row.detail), `拒绝的 detail 必须是中文人话：${row.detail}`)
    ok(typeof row.reason === 'string' && row.reason.length > 0, '拒绝必须给 reason')
    eq(row.requiresAudit, true, '拒绝路径必须留痕')
  }
  eq(trustVerdict(HOST_ACTOR).code, null, '放行时 code 必须是 null（不是 AUTHORITY_DENIED）')
})

// 7. cwd 绝不参与判定（机械断言）
await kase(7, '只改 cwd 不影响 trustVerdict 的任何字段（深度相等）', () => {
  const base = makeActor({
    principal: { type: 'session', id: 'session-cwd' },
    host: { id: 'dsh', instanceId: 'i' },
    authentication: { method: 'host-attested' },
    cwd: 'd:/a',
    requestId: 'req-cwd',
  })
  const moved = makeActor({ ...base, cwd: 'd:/completely/elsewhere' })
  eq(moved.authentication.method, base.authentication.method, '前置：两边的 method 本来就相同')
  ok(moved.cwd !== base.cwd, '前置：cwd 确实被改掉了')
  eq(trustVerdict(moved), trustVerdict(base), '只改 cwd ⇒ trustVerdict 返回必须深度相等（cwd 不参与判定）')
  // 反面：连 requestId 一起改，结论也不许变
  eq(trustVerdict({ ...base, cwd: null, requestId: null }), trustVerdict(base), 'cwd/requestId 为 null 时结论也必须一致')
  // 再反面：cwd 里塞一个"看起来像权限"的路径，结论仍不许变
  eq(trustVerdict({ ...base, cwd: 'd:/system/admin' }), trustVerdict(base), 'cwd 内容再像权限也不参与判定')
})

// 8. actorForEvent 的 authority 永远是 null
await kase(8, 'actorForEvent 的 authority 永远为 null（actor 上塞 authority 也不许流进事件流）', () => {
  const plain = actorForEvent(HOST_ACTOR)
  eq(plain, { sessionId: 'session-abc', authority: null, method: 'host-attested' }, '正常摊平：authority 必须是 null')
  ok(Object.prototype.hasOwnProperty.call(plain, 'authority'), 'authority 键必须存在（值 null），不是缺键')

  // 有人在 actor 上塞了"自称的权限"
  const forged = actorForEvent({ ...HOST_ACTOR, authority: 'system', asAuthority: 'system' })
  eq(forged.authority, null, 'actor 上的 authority 字段不许流进事件流')
  eq(Object.keys(forged), ['sessionId', 'authority', 'method'], '只出三个键，不许被额外字段污染')

  // 第二个参数也塞了 authority（历史上有人这么传过）——同样不许读
  const withArg = actorForEvent(HOST_ACTOR, { authority: 'system' })
  eq(withArg.authority, null, '第二个参数里的 authority 也不许被读')

  // CLI 声明档 / unverified 档：authority 仍是 null
  const cli = actorForEvent(makeActor({ principal: { type: 'cli', id: 'local-op' }, host: { id: 'cli', instanceId: 'i' }, authentication: { method: 'cli-claim' } }))
  eq(cli, { sessionId: 'local-op', authority: null, method: 'cli-claim' }, 'CLI 档的 authority 同样是 null')
  const unv = actorForEvent(makeActor({ principal: { type: 'session', id: 'session-u' }, authentication: { method: 'unverified' } }))
  eq(unv.authority, null, '未验证档的 authority 同样是 null')

  // 拿不到身份 ⇒ null（事件行的 actor 段就该是 null，不是假对象）
  eq(actorForEvent(null), null, 'null actor ⇒ null')
  eq(actorForEvent(makeActor()), null, '没有 principal.id ⇒ null')
  eq(actorForEvent('session-bare'), null, '裸字符串不是 ActorContext ⇒ 不给假 authority')
})

// 9. isActorContext 的否定面
await kase(9, 'isActorContext 对 {} / null / 字符串 / 半成品（有 principal 没 host）全 false', () => {
  eq(isActorContext({}), false, '{} 必须 false')
  eq(isActorContext(null), false, 'null 必须 false')
  eq(isActorContext(undefined), false, 'undefined 必须 false')
  eq(isActorContext('session-abc'), false, '字符串必须 false')
  eq(isActorContext(42), false, '数字必须 false')
  eq(isActorContext([]), false, '数组必须 false')
  eq(isActorContext({ principal: { type: 'session', id: 's' } }), false, '有 principal 没 host 必须 false')
  eq(isActorContext({ host: { id: 'dsh', instanceId: 'i' }, authentication: { method: 'host-attested' } }), false, '没有 principal 必须 false')
  eq(isActorContext({ principal: { type: 'session', id: 's' }, host: { id: 'dsh', instanceId: 'i' } }), false, '没有 authentication 必须 false')
  eq(isActorContext({ principal: { type: 'session', id: 's' }, host: { id: 'dsh', instanceId: 'i' }, authentication: { method: 'bogus' } }), false, 'method 不在枚举必须 false')
  eq(isActorContext({ principal: { type: 'session', id: '' }, host: { id: 'dsh', instanceId: 'i' }, authentication: { method: 'host-attested' } }), false, 'principal.id 为空必须 false')
  // 正面：正常上下文必须 true，且 legacy 标记不影响判定
  eq(isActorContext(HOST_ACTOR), true, '正常上下文必须 true')
  eq(isActorContext(actorFromLegacy('session-x')), true, '带 legacy 标记的兼容上下文仍是合法形状')
  // 注意：isActorContext **不判信任**——unverified 仍是合法形状（放不放行是 trustVerdict 的事）
  eq(isActorContext(makeActor({ principal: { type: 'session', id: 's' } })), true, 'unverified 上下文形状合法')
  eq(trustVerdict(makeActor({ principal: { type: 'session', id: 's' } })).ok, false, '但形状合法 ≠ 放行（两层职责分开）')
})

// 10. describeActor 四种 method
await kase(10, "describeActor 在四种 method 下都不空、不含 'undefined'/'null'", () => {
  const samples = [
    makeActor({ principal: { type: 'session', id: 'session-abc' }, host: { id: 'dsh', instanceId: 'i' }, authentication: { method: 'host-attested' } }),
    makeActor({ principal: { type: 'cli', id: 'local-op' }, host: { id: 'cli', instanceId: 'i' }, authentication: { method: 'cli-claim' } }),
    makeActor({ principal: { type: 'session', id: 'session-unv' }, host: { id: 'dsh', instanceId: 'i' }, authentication: { method: 'unverified' } }),
    makeActor({ principal: { type: 'automation', id: 'cron-1' }, host: { id: 'harness-b', instanceId: 'i' }, authentication: { method: 'host-attested' } }),
    // 乱填/半截/空：也必须给人话，不许抛
    { principal: { type: 'session', id: 'session-x' }, host: { id: 'x' }, authentication: { method: 'bogus' } },
    makeActor(),
    null,
    undefined,
  ]
  const seen = []
  for (const sample of samples) {
    let text
    try {
      text = describeActor(sample)
    } catch (error) {
      throw new Error(`describeActor 抛错了：${error && error.message}`)
    }
    ok(typeof text === 'string' && text.trim().length > 0, '描述必须是非空字符串')
    ok(hasChinese(text), `描述必须是中文人话：${text}`)
    ok(noNullWord(text), `描述不许出现 null/undefined 字样：${text}`)
    seen.push(text)
  }
  ok(seen[0].includes('session-abc') && seen[0].includes('dsh') && seen[0].includes('host-attested'), `宿主认证档要写出会话/宿主/档位：${seen[0]}`)
  ok(seen[1].includes('cli') && seen[1].includes('cli-claim'), `CLI 档要写出 host 与档位：${seen[1]}`)
  eq(describeActor(makeActor()), '无身份', '没有 principal.id 一律描述为「无身份」')
  eq(describeActor(null), '无身份', 'null 一律描述为「无身份」')
  eq(new Set(seen).size >= 4, true, '四种档位的描述不该完全一样')
})

// 11. 零依赖自检
await kase(11, 'actor.js 零依赖：import specifier 集合为空（连 node: 都不用，也不许 require）', () => {
  const src = fs.readFileSync(new URL('../lib/core/actor.js', import.meta.url), 'utf8')
  const specifiers = [...src.matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1])
  eq(specifiers, [], '只许零 import：不许引入本仓模块，连 node: 内置也不许')
  ok(!/\brequire\s*\(/.test(src), '不许出现 require()')
  ok(!/\bimport\s*\(/.test(src), '不许出现动态 import()')
  ok(!/\beval\s*\(/.test(src), '不许出现 eval()')
})

// 12. 形状冻结自检
await kase(12, '枚举字面量逐字相等（防止后来人悄悄加一档）', () => {
  eq([...ACTOR_METHODS], ['host-attested', 'cli-claim', 'unverified'], 'ACTOR_METHODS 三档，顺序即信任强弱')
  eq([...ACTOR_HOSTS], ['dsh', 'cli', 'harness-b'], 'ACTOR_HOSTS 只认这三个宿主')
  eq([...ACTOR_PRINCIPAL_TYPES], ['session', 'cli', 'automation'], 'ACTOR_PRINCIPAL_TYPES 三值')
  // 加一档必须同时改这三处字面量 + 本用例：静默扩张会在这里红。
  for (const method of ACTOR_METHODS) eq(ACTOR_METHODS.includes(method), true, `method ${method} 必须在枚举里`)
  eq(ACTOR_METHODS.length, 3, 'method 档位数不得悄悄增加')
  eq(ACTOR_HOSTS.length, 3, '宿主数不得悄悄增加')
  eq(ACTOR_PRINCIPAL_TYPES.length, 3, '主体类型数不得悄悄增加')
})

/* --------------------------------------------------------------- 收尾 */

console.log(`[actor] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - #${failure.id} ${failure.title} — ${failure.message}`)
}
process.exit(failed ? 1 : 0)
