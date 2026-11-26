/**
 * T4 身份与权限专项测试 —— 五原语工具面（`adapters/dsh/tools-v2.js`）+ 身份层（`lib/core/identity.js`）。
 *
 * 钉住 SPEC §2.6 与 T4 的四条硬要求：
 *   1. 身份**只认宿主注入的 `exec.agent.id`**；参数里塞 `session`/`sessionId`/`actorSessionId` 一律无效；
 *   2. 五处代操作（代认领 / 代退役 / 代交接 / 撤回在 T6 / 开岗 / 终结）全部走 authority；
 *   3. 五个工具**没有任何 force 参数**，传了也无效（不是隐藏：参数表里压根没有它）；
 *   4. 拒绝路径零业务写盘（连状态目录都不建）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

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

// wave8 收口波之后，有些模块在 core、有些在 adapters。这里按"先 core 后 adapters"探测，
// 不写死位置——写死一次就被搬家咬一次（这已经是第三次了）。
const coreOf = (name) => new URL(`../lib/core/${name}.js`, import.meta.url)
const adaptersOf = (name) => new URL(`../lib/adapters/dsh/${name}.js`, import.meta.url)
const mod = async (name) => {
  const core = coreOf(name)
  const exists = await import('node:fs').then((fs2) => fs2.existsSync(core))
  return import(exists ? core.href : adaptersOf(name).href)
}
const roots = []
function mk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-tools-v2-'))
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
function seed(root, extra = {}) {
  const dir = dirOf(root)
  fs.mkdirSync(dir, { recursive: true })
  const posts = {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: SYS }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
    ...extra,
  }
  fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 3 }, posts }, null, 2))
  return dir
}
const cfg = (stateDir) => ({ stateDir })
const as = (id, cwd) => ({ agent: { id, cwd } })
function readBook(root) {
  return JSON.parse(fs.readFileSync(path.join(dirOf(root), 'posts.json'), 'utf8'))
}
/** 业务真值目录树哈希（`security.jsonl` 是 T6 的安全留痕，按 SPEC §3.3 拒绝时也要写，不算业务写盘）。 */
function hashTree(dir) {
  const out = {}
  const walk = (base) => {
    let entries = []
    try {
      entries = fs.readdirSync(base, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(base, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name !== 'security.jsonl') out[path.relative(dir, full)] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
    }
  }
  walk(dir)
  return out
}
function zeroWrite(root, fn) {
  const dir = dirOf(root)
  const before = fs.existsSync(dir) ? JSON.stringify(hashTree(dir)) : '∅'
  const result = fn()
  const after = fs.existsSync(dir) ? JSON.stringify(hashTree(dir)) : '∅'
  return { result, unchanged: before === after }
}

try {
  const I = await mod('identity')
  const T = await mod('tools-v2')

  // ── A. 身份层：只认 exec.agent.id
  {
    const none = I.hostIdentity(undefined)
    eq(none.ok, false, 'A1 没有 exec ⇒ 没有身份')
    eq(none.receipt.code, 'AUTHORITY_DENIED', 'A2 拒绝码 AUTHORITY_DENIED')
    eq(none.receipt.detail.reason, 'no-host-identity', 'A3 理由 no-host-identity')
    eq(none.receipt.zeroWrite, true, 'A4 拒绝明说零写盘')

    eq(I.hostIdentity({}).ok, false, 'A5 没有 agent ⇒ 没有身份')
    eq(I.hostIdentity({ agent: {} }).ok, false, 'A6 agent 没有 id ⇒ 没有身份')
    eq(I.hostIdentity({ agent: { id: '   ' } }).ok, false, 'A7 空白 id ⇒ 没有身份')

    const good = I.hostIdentity({ agent: { id: 'session-x', cwd: 'D:\\xiangmu\\demo' } })
    eq(good.ok, true, 'A8 有 id ⇒ 有身份')
    eq(good.sessionId, 'session-x', 'A9 身份就是 exec.agent.id')
    eq(I.projectFromCwd('D:\\xiangmu\\tixiweihu'), 'tixiweihu', 'A10 从 cwd 推项目名（小写）')
    eq(I.projectFromCwd(''), null, 'A11 没有 cwd ⇒ 推不出（不猜）')

    eq(I.forgedIdentityHints({ session: 'a', sessionId: 'b', actorSessionId: 'c', from: 'd', ok: 1 }).join(','), 'session,sessionId,actorSessionId,from', 'A12 伪造身份字段能被识别出来（然后忽略）')
    eq(I.forgedIdentityHints({ targetSessionId: 'x' }).length, 0, 'A13 targetSessionId 是**目标**，不算伪造身份')
  }

  // ── B. 五个工具的形状：没有 force、没有 session 参数
  {
    const root = mk()
    seed(root)
    const tools = T.buildPostOwnerTools({}, cfg(dirOf(root)))
    eq(Object.keys(tools).join(','), 'post,claim,handoff,release,terminate,set_duty,board', 'B1 七个工具（5 身份原语 + 职责维护 + 告示板）')
    eq(T.POST_OWNER_TOOL_NAMES.join(','), 'post,claim,handoff,release,terminate,set_duty,board', 'B2 工具名清单与实现一致')
    for (const [name, def] of Object.entries(tools)) {
      eq(def.name, name, `B3.${name} 工具名正确`)
      eq(def.parameters.type, 'object', `B4.${name} schema 是 object-rooted`)
      const props = def.parameters.properties || {}
      eq(Object.prototype.hasOwnProperty.call(props, 'force'), false, `B5.${name} **没有 force 参数**`)
      eq(Object.prototype.hasOwnProperty.call(props, 'session'), false, `B6.${name} 没有 session（身份）参数`)
      eq(Object.prototype.hasOwnProperty.call(props, 'actorSessionId'), false, `B7.${name} 没有 actorSessionId（身份）参数`)
    }
  }

  // ── C. 端到端：开岗 → 认领 → 交接 → 退役 → 终结
  {
    const root = mk()
    seed(root)
    const tools = T.buildPostOwnerTools({}, cfg(dirOf(root)))

    const opened = await tools.post.execute({ name: 'demo', note: '演示' }, as(MAIN, 'D:\\xiangmu\\p'))
    eq(opened.ok, true, 'C1 项目主用工具开岗成功（project 从 cwd 推出）')
    eq(opened.postId, 'p:p3', 'C2 postId 分配正确')
    eq(opened.detail.layer, 'domain', 'C3 普通岗')
    const postId = opened.postId

    const claimed = await tools.claim.execute({ postId }, as('session-w1'))
    eq(claimed.ok, true, 'C4 无岗会话认领空岗成功')
    eq(readBook(root).posts[postId].ownerSessionId, 'session-w1', 'C5 负责人是**宿主身份**')

    const handed = await tools.handoff.execute({ postId, toSessionId: 'session-w2' }, as('session-w1'))
    eq(handed.ok, true, 'C6 现任负责人可以自己交接')
    eq(handed.detail.newOwner, 'session-w2', 'C7 换人成功')

    const released = await tools.release.execute({}, as('session-w2'))
    eq(released.ok, true, 'C8 release 零业务参数就能交出自己那个岗')
    eq(readBook(root).posts[postId].ownerSessionId, null, 'C9 交出后是空岗')

    const terminated = await tools.terminate.execute({ postId, note: '结束' }, as(MAIN, 'D:\\xiangmu\\p'))
    eq(terminated.ok, true, 'C10 项目主终结空岗')
    eq(terminated.detail.state, 'terminated', 'C11 三态 terminated')
  }

  // ── D. 代操作全部走 authority（不是 force）
  {
    const root = mk()
    seed(root)
    const tools = T.buildPostOwnerTools({}, cfg(dirOf(root)))
    const opened = await tools.post.execute({ name: 'deleg', project: 'p' }, as(MAIN))
    const postId = opened.postId

    const delegated = await tools.claim.execute({ postId, targetSessionId: 'session-w3' }, as(MAIN))
    eq(delegated.ok, true, 'D1 项目主可代认领（authority，不是 force）')
    eq(delegated.detail.newOwner, 'session-w3', 'D2 认领给的是目标会话，不是操作人')

    const forged = await tools.claim.execute({ postId, targetSessionId: 'session-w9', force: true, actorSessionId: 'session-w9' }, as('session-w1'))
    eq(forged.ok, false, 'D3 岗位负责人代认领被拒（且 force 无效）')
    eq(forged.code, 'AUTHORITY_DENIED', 'D4 拒绝码 AUTHORITY_DENIED')
    eq(forged.identityNote !== undefined, true, 'D5 回执说明参数里的身份/force 被忽略')
  }

  // ── E. 伪造身份无效：身份永远是 exec.agent.id
  {
    const root = mk()
    seed(root)
    const tools = T.buildPostOwnerTools({}, cfg(dirOf(root)))
    const opened = await tools.post.execute({ name: 'forge', project: 'p' }, as(MAIN))
    const postId = opened.postId
    // 调用者 session-w1，但在参数里冒充 system / main
    const r = await tools.claim.execute({ postId, session: SYS, sessionId: SYS, actorSessionId: SYS, self: { id: SYS } }, as('session-w1'))
    eq(r.ok, true, 'E1 认领本身可以成功（空岗任何人都能领）')
    eq(readBook(root).posts[postId].ownerSessionId, 'session-w1', 'E2 负责人仍是宿主身份，参数里的伪造身份无效')
    eq(r.identityNote.includes('忽略'), true, 'E3 回执如实说明伪造字段被忽略')

    // 冒充体系主去终结 —— 必须被拒（权限先判，不泄露岗位有没有人）
    const fakeTerm = await tools.terminate.execute({ postId, session: SYS, actorSessionId: SYS }, as('session-w1'))
    eq(fakeTerm.ok, false, 'E4 冒充体系主终结 ⇒ 被拒')
    eq(fakeTerm.code, 'AUTHORITY_DENIED', 'E5 拒绝码 AUTHORITY_DENIED（domain 层不能终结岗位）')
    eq(fakeTerm.detail.reason, 'authority', 'E6 理由 authority')
  }

  // ── F. 无 force：占着的岗位 claim 传 force 也无效
  {
    const root = mk()
    seed(root)
    const tools = T.buildPostOwnerTools({}, cfg(dirOf(root)))
    const opened = await tools.post.execute({ name: 'noforce', project: 'p' }, as(MAIN))
    await tools.claim.execute({ postId: opened.postId }, as('session-w1'))
    const before = JSON.stringify(hashTree(dirOf(root)))
    const forced = await tools.claim.execute({ postId: opened.postId, force: true, takeOver: true }, as('session-w2'))
    const after = JSON.stringify(hashTree(dirOf(root)))
    eq(forced.ok, false, 'F1 已有负责人的岗位 claim 被拒（force 无效）')
    eq(forced.code, 'POST_ALREADY_OCCUPIED', 'F2 拒绝码 POST_ALREADY_OCCUPIED')
    eq(before, after, 'F3 拒绝零写盘')
  }

  // ── G. 拒绝零写盘：空账本里无岗 ⇒ 开岗被拒，连状态目录都不建
  {
    const root = mk()
    const tools = T.buildPostOwnerTools({}, cfg(dirOf(root)))
    const r = await tools.post.execute({ name: 'x', project: 'p' }, as('session-nobody'))
    eq(r.ok, false, 'G1 空账本里无岗 ⇒ 开岗被拒（没有 genesis 后门）')
    eq(r.code, 'AUTHORITY_DENIED', 'G2 拒绝码 AUTHORITY_DENIED')
    ok(!fs.existsSync(dirOf(root)), 'G3 拒绝路径连状态目录都不建')
  }

  // ── H. 没有宿主身份 ⇒ 五个工具全部拒绝且零写盘
  {
    const root = mk()
    seed(root)
    const tools = T.buildPostOwnerTools({}, cfg(dirOf(root)))
    const before = JSON.stringify(hashTree(dirOf(root)))
    for (const name of T.POST_OWNER_TOOL_NAMES) {
      const r = await tools[name].execute({ postId: 'p:p1', name: 'x', project: 'p' }, { agent: {} })
      eq(r.ok, false, `H.${name}1 没有宿主身份 ⇒ 拒绝`)
      eq(r.code, 'AUTHORITY_DENIED', `H.${name}2 拒绝码 AUTHORITY_DENIED`)
      eq(r.detail.reason, 'no-host-identity', `H.${name}3 理由 no-host-identity`)
    }
    eq(JSON.stringify(hashTree(dirOf(root))), before, 'H4 五个工具全拒之后账本一字节不动')
  }

  // ── I. 统一回执形状
  {
    const root = mk()
    seed(root)
    const tools = T.buildPostOwnerTools({}, cfg(dirOf(root)))
    const good = await tools.post.execute({ name: 'shape', project: 'p', operationId: 'op-shape-1' }, as(MAIN))
    for (const key of ['ok', 'code', 'message', 'operationId', 'postId', 'revision', 'wrote', 'zeroWrite']) {
      eq(Object.prototype.hasOwnProperty.call(good, key), true, `I1 成功回执带 ${key}`)
    }
    eq(good.code, null, 'I2 成功时 code 为 null')
    eq(good.wrote, true, 'I3 成功时 wrote=true')
    const bad = await tools.claim.execute({ postId: 'p:p999', operationId: 'op-shape-2' }, as('session-x'))
    for (const key of ['ok', 'code', 'message', 'operationId']) {
      eq(Object.prototype.hasOwnProperty.call(bad, key), true, `I4 失败回执带 ${key}`)
    }
    eq(bad.wrote, false, 'I5 失败时 wrote=false')
    eq(bad.zeroWrite, true, 'I6 失败时 zeroWrite=true')
  }

  // ── J. stateDir 缺省：从 home 解析出 <home>/state（不在插件目录里写）
  {
    const root = mk()
    seed(root)
    // 把种子挪到 <home>/state，配置里不写 stateDir（模拟默认部署）
    const homeState = path.join(root, 'home', 'state')
    fs.mkdirSync(homeState, { recursive: true })
    fs.copyFileSync(path.join(dirOf(root), 'posts.json'), path.join(homeState, 'posts.json'))
    fs.rmSync(dirOf(root), { recursive: true, force: true })
    const tools = T.buildPostOwnerTools({}, { stateDir: '' })
    const r = await tools.post.execute({ name: 'homey', project: 'p' }, as(MAIN))
    eq(r.ok, true, 'J1 stateDir 为空时回落到 <home>/state')
    ok(fs.existsSync(path.join(homeState, 'posts.json')), 'J2 账本在 <home>/state 下')
  }

  // ── K. J12：cwd 只当「没给 project 时的默认值」，**绝不参与权限判定**；推不出项目必须显式给 project
  {
    const root = mk()
    seed(root)
    const tools = T.buildPostOwnerTools({}, cfg(dirOf(root)))

    // K1/K2 无岗会话，cwd 恰好叫 p（能推出项目名）——仍然被拒：cwd 不能给权限
    const byCwd = await tools.post.execute({ name: 'cwdly' }, as('session-nobody', 'D:\\xiangmu\\p'))
    eq(byCwd.ok, false, 'K1 cwd 能推出项目也不能当权限')
    eq(byCwd.code, 'AUTHORITY_DENIED', 'K2 拒绝码 AUTHORITY_DENIED')

    // K3/K4 项目主，但既没 project 也没 cwd ⇒ project-required（不猜）
    const noProject = await tools.post.execute({ name: 'noproj' }, as(MAIN))
    eq(noProject.ok, false, 'K3 推不出项目 ⇒ 拒绝')
    eq(noProject.detail.reason, 'project-required', 'K4 理由 project-required')

    // K5/K6 裸名续用同样要求项目上下文
    const bareClaim = await tools.claim.execute({ name: 'ui' }, as('session-wx'))
    eq(bareClaim.ok, false, 'K5 裸名又推不出项目 ⇒ 拒绝')
    eq(bareClaim.detail.reason, 'project-required', 'K6 理由 project-required')

    // K7 用 postId 时不要求 project（postId 自带项目前缀，不需要消歧）
    const opened = await tools.post.execute({ name: 'byid', project: 'p' }, as(MAIN))
    const byId = await tools.claim.execute({ postId: opened.postId }, as('session-wk'))
    eq(byId.ok, true, 'K7 用 postId 时不要求 project')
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
      /* ignore */
    }
  }
}

const total = pass + fail
if (fail === 0) {
  console.log(`[tools-identity] 用例 ${total} 条全部通过`)
  process.exit(0)
} else {
  console.log(`[tools-identity] 用例 ${total} 条，PASS ${pass} / FAIL ${fail}`)
  process.exit(1)
}
