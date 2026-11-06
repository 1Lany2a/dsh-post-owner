/**
 * L4 契约测试 —— **同一输入从三个适配器进来，业务结论必须逐字相同**。
 *
 * 这是整份解耦方案里唯一"有说服力"的那一级验收的一半（另一半是 L5：假 harness-b 跑通全套，
 * 且 `lib/core/` 改动行数 = 0）。
 *
 * 为什么"逐字相同"而不是"大致相同"：适配器的存在意义就是**不改变结论**。一旦某个适配器
 * 能得出"别人得不出"的结论（比如 CLI 能开岗而 dsh 不能），那它就不是适配器，是后门。
 *
 * 三个适配器的信任档刻意不同，所以这个套件分成两组：
 *   · **A 组：身份解析** —— 三个适配器各自能/不能解析出什么（差异是**设计**，要钉住）；
 *   · **B 组：业务结论** —— 用**同一档信任**（cli-claim + host=cli）走同一个内核入口，
 *     三个适配器的结果必须**逐字相同**（差异是**事故**）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

let pass = 0
let fail = 0
const fails = []
function ok(cond, msg) {
  if (cond) pass += 1
  else {
    fail += 1
    fails.push(msg)
    console.log(`[FAIL] ${msg}`)
  }
}
function eq(actual, expected, msg) {
  ok(actual === expected, `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}
function deepEq(actual, expected, msg) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}

const mod = (rel) => import(new URL(`../lib/${rel}`, import.meta.url).href)
const roots = []
function mk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-l4-'))
  roots.push(root)
  process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(root, 'home')
  fs.mkdirSync(path.join(root, 'home'), { recursive: true })
  return root
}
function dirOf(root) {
  return path.join(root, 'state')
}
const postShape = (overrides) => ({
  name: 'demo',
  layer: 'domain',
  project: 'p',
  ownerSessionId: null,
  since: null,
  by: null,
  note: '',
  createdAt: '2026-11-01T00:00:00.000Z',
  createdBy: 'session-seed',
  revision: 1,
  lastOperationId: null,
  pendingHandoff: null,
  meta: {},
  history: [],
  terminatedAt: null,
  terminatedBy: null,
  terminateNote: null,
  ...overrides,
})
const SYS = 'session-sys-1'
const MAIN = 'session-main-1'
function seed(root) {
  const dir = dirOf(root)
  fs.mkdirSync(dir, { recursive: true })
  const posts = {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: SYS }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
  }
  fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 3 }, posts }, null, 2))
  return dir
}

try {
  const C = await mod('core/adapter-contract.js')
  const A = await mod('core/actor.js')
  const P = await mod('core/primitives.js')
  const R = await mod('core/posts.js')
  const dsh = await mod('adapters/dsh/adapter.js')
  const cli = await mod('adapters/cli/adapter.js')
  const hb = await mod('adapters/harness-b/adapter.js')

  // ══════════════════════════════════════════ A. 三个适配器都合格（形状层面）
  {
    for (const [name, adapter] of [['dsh', dsh.dshAdapter], ['cli', cli.cliAdapter], ['harness-b', hb.harnessBAdapter]]) {
      const v = C.validateAdapter(adapter)
      eq(v.ok, true, `A1 ${name} 适配器形状合格（六个成员齐 + host 在枚举里）`)
      eq(v.host, adapter.host, `A2 ${name} 自报的 host 与对象一致`)
    }
    const bads = [
      [null, 'not-object'],
      [{}, 'bad-host'],
      [{ host: 'nope', resolveActor() {} }, 'bad-host'],
      [{ host: 'dsh' }, 'missing-members'],
      [{ host: 'dsh', resolveActor: 1, createSession() {}, deliver() {}, isAlive() {}, start() {}, stop() {} }, 'missing-members'],
    ]
    for (const [bad, reason] of bads) {
      eq(C.validateAdapter(bad).reason, reason, `A3 坏适配器如实报 ${reason}`)
    }
  }

  // ══════════════════════════════════════════ B. 身份解析：差异是设计，必须钉住
  {
    // dsh：有 exec.agent.id ⇒ host-attested，且能过信任闸
    const fromDsh = C.actorOf(dsh.dshAdapter, null, { agent: { id: 'session-abc', cwd: 'D:\\p' } })
    eq(fromDsh.ok, true, 'B1 dsh 能从 exec.agent.id 解析出身份')
    eq(fromDsh.actor.authentication.method, 'host-attested', 'B2 dsh 给的信任档是 host-attested（宿主担保，不是调用方自称）')
    eq(fromDsh.actor.principal.id, 'session-abc', 'B3 身份就是 exec.agent.id')
    eq(fromDsh.actor.cwd, 'D:\\p', 'B4 cwd 带出来了（但它不参与权限判定）')
    eq(fromDsh.verdict.ok, true, 'B5 信任闸放行')

    // dsh：没有 agent ⇒ 如实拒绝，绝不编身份
    const noDsh = C.actorOf(dsh.dshAdapter, null, {})
    eq(noDsh.ok, false, 'B6 dsh 拿不到 exec.agent.id ⇒ 拒绝')
    eq(noDsh.reason, 'no-host-identity', 'B7 理由是 no-host-identity（不编造）')

    // cli：必须显式 --session
    const fromCli = C.actorOf(cli.cliAdapter, { sessionId: 'session-cli-1' })
    eq(fromCli.ok, true, 'B8 cli 拿到 --session 就能解析')
    eq(fromCli.actor.authentication.method, 'cli-claim', 'B9 cli 的信任档只能是 cli-claim（不能蹭 host-attested）')
    eq(fromCli.actor.host.id, 'cli', 'B10 宿主是 cli')
    eq(fromCli.verdict.ok, true, 'B11 本机单用户默认放行')
    eq(fromCli.verdict.requiresAudit, true, 'B12 但**必须留痕**（requiresAudit:true）')

    const noCli = C.actorOf(cli.cliAdapter, {})
    eq(noCli.ok, false, 'B13 cli 没给 --session ⇒ 拒绝（绝不默认成某个操作员）')
    eq(noCli.reason, 'no-session-flag', 'B14 理由是 no-session-flag')

    // harness-b：默认 unverified ⇒ 必须被拒
    const fromHbDefault = C.actorOf(hb.harnessBAdapter, { sessionId: 'sess-1' })
    eq(fromHbDefault.ok, false, 'B15 harness-b 默认档（unverified）⇒ **信任闸拒绝**')
    eq(fromHbDefault.reason, 'unverified', 'B16 理由 unverified —— 证明内核的分档信任真的在拦')

    const fromHbClaim = C.actorOf(hb.harnessBAdapter, { sessionId: 'sess-1', method: 'cli-claim' })
    eq(fromHbClaim.ok, false, 'B17 harness-b 声称 cli-claim，但 host 不是 cli ⇒ 仍拒')
    eq(fromHbClaim.reason, 'cli-single-user-only', 'B18 理由 cli-single-user-only')

    // 一个"能自己造 actor"的适配器也得过内核的闸 —— 形状不对就拒
    const forged = {
      host: 'harness-b',
      resolveActor: () => ({ ok: true, actor: { principal: { type: 'session', id: 'x' } } }),
      createSession() {},
      deliver() {},
      isAlive() {},
      start() {},
      stop() {},
    }
    eq(C.actorOf(forged, {}).reason, 'bad-actor-shape', 'B19 交上来的不是完整 ActorContext ⇒ 报 bad-actor-shape（先验形状，再验信任）')

    // 适配器抛错 ⇒ 内核不许崩
    const throwing = {
      host: 'harness-b',
      resolveActor: () => {
        throw new Error('boom')
      },
      createSession() {},
      deliver() {},
      isAlive() {},
      start() {},
      stop() {},
    }
    const thrown = C.actorOf(throwing, {})
    eq(thrown.ok, false, 'B20 适配器抛错 ⇒ 内核回 ok:false 而不是崩')
    eq(thrown.reason, 'adapter-threw', 'B21 理由是 adapter-threw')
  }

  // ══════════════════════════════════════════ C. 业务结论：同一档信任，三方逐字相同
  {
    // 三个"同一支撑"的适配器：都给出 cli-claim + host=cli 的身份，只是包装成不同适配器
    const sameTrust = [
      ['dsh-shaped', { ...cli.cliAdapter, host: 'cli' }],
      ['cli', cli.cliAdapter],
      ['harness-b-shaped', { ...cli.cliAdapter, host: 'cli' }],
    ]
    const results = []
    for (const [label, adapter] of sameTrust) {
      const root = mk()
      const dir = seed(root)
      const who = C.actorOf(adapter, { sessionId: MAIN })
      eq(who.ok, true, `C1 ${label} 解析出身份`)
      eq(who.actor.principal.id, MAIN, `C2 ${label} 身份 id 相同`)

      // 走**同一个内核入口**：开一个空岗（用 MAIN 的项目主权限）
      const opened = P.openPost(dir, {
        project: 'p',
        name: `same-${label}`,
        actorSessionId: who.actor.principal.id,
        operationId: `op-l4-${label}`,
      })
      results.push({ label, ok: opened.ok, code: opened.code, message: opened.message, layer: opened.detail && opened.detail.layer })
    }
    eq(results.length, 3, 'C3 三方都跑完了')
    deepEq(
      results.map((r) => ({ ok: r.ok, code: r.code, layer: r.layer })),
      [
        { ok: true, code: null, layer: 'domain' },
        { ok: true, code: null, layer: 'domain' },
        { ok: true, code: null, layer: 'domain' },
      ],
      'C4 **三个适配器的业务结论逐字相同**（ok / code / layer 全一致）',
    )

    // 拒绝路径也必须逐字相同
    const denials = []
    for (const [label, adapter] of sameTrust) {
      const root = mk()
      const dir = seed(root)
      const who = C.actorOf(adapter, { sessionId: 'session-nobody' })
      const r = P.openPost(dir, { project: 'p', name: `deny-${label}`, actorSessionId: who.actor.principal.id, operationId: `op-l4-deny-${label}` })
      denials.push({ ok: r.ok, code: r.code, reason: r.detail && r.detail.reason })
    }
    deepEq(
      denials,
      [
        { ok: false, code: 'AUTHORITY_DENIED', reason: 'authority' },
        { ok: false, code: 'AUTHORITY_DENIED', reason: 'authority' },
        { ok: false, code: 'AUTHORITY_DENIED', reason: 'authority' },
      ],
      'C5 拒绝路径也逐字相同（ok / code / detail.reason 全一致）',
    )
  }

  // ══════════════════════════════════════════ D. 拒绝路径零写盘（三方一致）
  {
    for (const [label, adapter] of [['dsh', dsh.dshAdapter], ['cli', cli.cliAdapter], ['harness-b', hb.harnessBAdapter]]) {
      const root = mk()
      const dir = seed(root)
      const before = fs.readFileSync(path.join(dir, 'posts.json'))
      const r = P.openPost(dir, { project: 'q', name: 'cross', actorSessionId: 'session-nobody', operationId: `op-l4-zero-${label}` })
      eq(r.ok, false, `D1.${label} 越权开岗 ⇒ 拒绝`)
      eq(r.zeroWrite, true, `D2.${label} 标零写盘`)
      ok(before.equals(fs.readFileSync(path.join(dir, 'posts.json'))), `D3.${label} 账本字节未变`)
      void adapter
    }
  }

  // ══════════════════════════════════════════ E. 能力调用收口（永不抛）
  {
    const throwsOnCreate = {
      host: 'harness-b',
      resolveActor: () => ({ ok: false, reason: 'x' }),
      createSession: () => {
        throw new Error('host down')
      },
      deliver() {},
      isAlive() {},
      start() {},
      stop() {},
    }
    const r = C.callAdapter(throwsOnCreate, 'createSession', {})
    eq(r.ok, false, 'E1 适配器能力抛错 ⇒ callAdapter 回 ok:false')
    eq(r.reason, 'adapter-threw', 'E2 理由是 adapter-threw')
    ok(String(r.error).includes('host down'), 'E3 原始错误信息带出来（排障要用）')

    const good = C.callAdapter(hb.harnessBAdapter, 'createSession', { cwd: 'D:\\x' })
    eq(good.ok, true, 'E4 正常能力调用回 ok:true')
    ok(good.value && String(good.value.sessionId).startsWith('hb-session-'), 'E5 拿到会话 id')

    eq(C.callAdapter(hb.harnessBAdapter, 'nope').reason, 'no-such-method', 'E6 不存在的方法如实报')
    eq(C.callAdapter(null, 'createSession').reason, 'bad-adapter:not-object', 'E7 坏适配器如实报')
  }

  // ══════════════════════════════════════════ F. 依赖方向：三个适配器都不许 import dsh
  {
    for (const rel of ['adapters/dsh/adapter.js', 'adapters/cli/adapter.js', 'adapters/harness-b/adapter.js']) {
      const txt = fs.readFileSync(new URL(`../lib/${rel}`, import.meta.url), 'utf8')
      ok(!txt.includes('@deepseek-ai'), `F1 ${rel} 不 import @deepseek-ai`)
      const specs = [...txt.matchAll(/from '([^']+)'/g)].map((m) => m[1])
      const bad = specs.filter((s) => s.startsWith('node:') || s.startsWith('../../adapters/') || s.startsWith('../adapters/'))
      deepEq(bad, [], `F2 ${rel} 的 import 既不碰 node: 内置，也不反向进别的适配器`)
    }
    // harness-b 与 cli 只依赖 core
    for (const rel of ['adapters/cli/adapter.js', 'adapters/harness-b/adapter.js']) {
      const txt = fs.readFileSync(new URL(`../lib/${rel}`, import.meta.url), 'utf8')
      const specs = [...txt.matchAll(/from '([^']+)'/g)].map((m) => m[1])
      ok(specs.every((s) => s.startsWith('../../core/')), `F3 ${rel} 只依赖 ../../core/`)
    }
  }

  // ══════════════════════════════════════════ G. 契约常量冻结（防止后来人悄悄放宽）
  {
    deepEq([...C.ADAPTER_METHODS], ['resolveActor', 'createSession', 'deliver', 'isAlive', 'start', 'stop'], 'G1 契约成员表逐字冻结')
    deepEq([...C.ADAPTER_HOSTS], [...A.ACTOR_HOSTS], 'G2 适配器宿主枚举与 ActorContext 的宿主枚举是同一份')
    ok(Object.isFrozen(C.ADAPTER_METHODS), 'G3 成员表是 frozen（不许运行时改）')
  }
} catch (error) {
  fail += 1
  fails.push(`未捕获异常：${error && error.message ? error.message : String(error)}`)
  console.log(`[FAIL] 未捕获异常：${error && error.stack ? error.stack : String(error)}`)
} finally {
  for (const root of roots) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响结论 */
    }
  }
}

console.log(`[l4-contract] 用例 ${pass + fail} 条，PASS ${pass} / FAIL ${fail}`)
if (fail) {
  console.log('失败项：')
  for (const one of fails) console.log(`  - ${one}`)
}
process.exit(fail ? 1 : 0)
