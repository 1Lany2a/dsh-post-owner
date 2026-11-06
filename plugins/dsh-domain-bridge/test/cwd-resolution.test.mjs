/**
 * 钉子：**cwd 只有三处来源，缺一处就是"换台机器就坏"**（2026-11-03 隔离 GUI 实测抓到的真 bug）。
 *
 * 症状：沙箱 GUI 里点「初始化体系」→ `执行失败：拿不到 cwd，无法判断要初始化哪个目录。`
 * 真实宿主上同一个按钮是好的 —— 因为那边 `ctx.get('workingDirectory')` 有服务。
 * 而 `callerCwd()` 当时只认 `agent.cwd`（真机 Agent 上**没有**这个字段，见 bootstrap.js 的老注释）
 * 与 workingDirectory 服务（沙箱 profile 里没有）。
 *
 * 修法：补上第三条来源 `agent.session.header.cwd`——**它一定存在**：
 *   dsh-session 的 `create()` 要求 `meta.cwd` 必须是绝对路径，验证过才写进 immutable header。
 * 本套件钉住三条来源各自的单独可用性，以及"全都拿不到才回 null"（不猜）。
 */
import assert from 'node:assert/strict'
import { callerCwd } from '../lib/adapters/dsh/commands.js'

let passed = 0
const fails = []
function ok(cond, message) {
  if (cond) passed += 1
  else {
    fails.push(message)
    console.log(`[FAIL] ${message}`)
  }
}

const CWD = 'D:\\work\\demo'

// ① 宿主直接挂 agent.cwd
{
  const agent = { id: 'session-a', cwd: CWD }
  ok(callerCwd({}, agent) === CWD, '① agent.cwd 必须能单独解析出来')
}

// ② 只有 session.header.cwd（沙箱真机就是这个形状：agent 上没有 cwd，workingDirectory 服务也没有）
{
  const agent = { id: 'session-b', session: { header: { cwd: CWD } } }
  ok(callerCwd({}, agent) === CWD, '② agent.session.header.cwd 必须能单独解析出来（沙箱 GUI 的那条路）')
  // ctx.get 直接抛也不许影响 ②：服务缺席是最常见的部署形态
  const hostileCtx = {
    get() {
      throw new Error('cannot get required service "workingDirectory" in inactive context')
    },
  }
  ok(callerCwd(hostileCtx, agent) === CWD, '② ctx.get 抛错时也必须先走 header（顺序不能反）')
}

// ③ 只有 workingDirectory 服务（真实宿主的老路，别为了修 ② 把它弄丢）
{
  const session = { header: {} }
  const agent = { id: 'session-c', session }
  const ctx = { get: (name) => (name === 'workingDirectory' ? { get: (s) => (s === session ? CWD : null) } : undefined) }
  ok(callerCwd(ctx, agent) === CWD, '③ workingDirectory.get(session) 必须仍能解析出来')
}

// 优先级：agent.cwd > header.cwd > 服务（三处都在时不许被服务覆盖）
{
  const session = { header: { cwd: 'D:\\from-header' } }
  const agent = { id: 'session-d', cwd: 'D:\\from-agent', session }
  const ctx = { get: () => ({ get: () => 'D:\\from-service' }) }
  ok(callerCwd(ctx, agent) === 'D:\\from-agent', '优先级必须是 agent.cwd 最高')
  const agent2 = { id: 'session-e', session }
  ok(callerCwd(ctx, agent2) === 'D:\\from-header', 'header.cwd 必须高于服务')
}

// 全都拿不到 ⇒ null（绝不猜一个盘符/家目录）
{
  ok(callerCwd({}, { id: 'session-f', session: { header: {} } }) === null, '三处都没有必须回 null，不猜')
  ok(callerCwd({}, null) === null, 'agent 为 null 必须回 null')
  ok(callerCwd({}, { id: 'session-g', session: { header: { cwd: '   ' } } }) === null, '空白 cwd 当"没有"')
}

// 容错：坏形状不许抛
{
  const weird = [
    { id: 'x', session: null },
    { id: 'x', session: { header: null } },
    { id: 'x', session: Object.create({ header: { cwd: CWD } }) },
  ]
  for (const agent of weird) {
    let threw = false
    try {
      callerCwd({}, agent)
    } catch {
      threw = true
    }
    ok(!threw, `坏形状的 agent 不许抛：${JSON.stringify(agent).slice(0, 60)}`)
  }
}

console.log(`[cwd-resolution] 用例 ${passed + fails.length} 条，PASS ${passed} / FAIL ${fails.length}`)
process.exit(fails.length ? 1 : 0)
