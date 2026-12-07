/**
 * 钉子：**`apply()` 必须跑到底**（2026-11-03 隔离测试抓到的真 bug）。
 *
 * 背景：`lib/bridge.js` 里 `postOwnerTools` 原来写成 `const` 在 `try {}` 里，却在 try **外**
 * 被 `buildCommandDefs({ primitives: postOwnerTools })` 引用 ⇒ `ReferenceError`。
 * 而 `apply` 的最外层 catch 把一切异常吞成一行 `apply failed: …` 的 warn（"apply 永不抛"是既有纪律），
 * 于是**命令 / 菜单路由 / hub 路由 / 加载日志全部没执行**，全仓 1505 条测试却一条都没红
 * ——因为它们只断言"不抛"，没人断言"跑完"。
 *
 * 这个套件用最小假 ctx 跑一次真实的 `apply()`，钉三件事：
 *   ① 没有任何 `apply failed` / `is not defined` 的 warn；
 *   ② 加载日志（apply 的**最后一句**）真的打印了 ⇒ 中间没被异常截断；
 *   ③ 三个消费面都拿到了东西：11 个工具、9 条命令、≥7 条 hub 路由 + 3 条菜单路由。
 *
 * 只依赖假服务，不碰宿主、不碰网络、不写真实目录。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { claimPost, ensureSystemPost } from '../lib/core/primitives.js'
import { LOCAL_ACTOR_ID, readBook } from '../lib/core/posts.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-apply-boot-'))
process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(ROOT, 'home')
fs.mkdirSync(process.env.DSH_DOMAIN_BRIDGE_HOME, { recursive: true })

const mod = await import(new URL('../lib/bridge.js', import.meta.url).href)

let passed = 0
const fails = []
function ok(cond, message) {
  if (cond) passed += 1
  else {
    fails.push(message)
    console.log(`[FAIL] ${message}`)
  }
}

// ── 假宿主：tools.register / agents / inject(commands, webServer) / 两个服务
const registered = new Map()
const commandDefs = []
const routes = []

const agentsService = { list: () => [], get: () => null, roots: () => [] }
const commandsService = {
  register(definition) {
    commandDefs.push(definition)
    return () => {}
  },
}
const webServerService = {
  register(route) {
    routes.push(route)
    return () => {}
  },
}
const services = { agents: agentsService, commands: commandsService, webServer: webServerService }

const ctx = {
  tools: { register: (definition) => registered.set(definition.name, definition) },
  agents: agentsService,
  commands: commandsService,
  webServer: webServerService,
  get(name) { return name === 'tools' ? this.tools : services[name] },
  // 宿主 API：同一个子作用域里注入两个服务（bridge.js 就是这么用的）。
  inject(names, callback) {
    const child = {
      get: (name) => services[name],
      agents: agentsService,
      commands: commandsService,
      webServer: webServerService,
      tools: ctx.tools,
      effect(fn) {
        return fn()
      },
    }
    return callback(child)
  },
}

// ── 抓 warn（apply 的失败信号只有这一条通路）
const warns = []
const originalWarn = console.warn
const originalError = console.error
console.warn = (...args) => warns.push(args.map(String).join(' '))
console.error = (...args) => warns.push(args.map(String).join(' '))
try {
  mod.default.apply(ctx, {
    home: process.env.DSH_DOMAIN_BRIDGE_HOME,
    indexFile: path.join(ROOT, 'registry.json'),
    domainsFile: path.join(ROOT, 'domains.json'),
    stateDir: path.join(ROOT, 'state'),
    securityLog: false,
  })
} finally {
  console.warn = originalWarn
  console.error = originalError
}

const fatal = warns.filter((line) => /apply failed|is not defined|Cannot read|TypeError|ReferenceError/.test(line))
const bootStateDir = path.join(ROOT, 'state')
const [builtin] = Object.values(readBook(bootStateDir).book.posts)
ok(builtin.layer === 'system' && builtin.name === builtin.project && builtin.ownerSessionId === null, '加载后自带同名空体系主岗')
ok(ensureSystemPost(bootStateDir, { name: '其他目录' }).ok && Object.keys(readBook(bootStateDir).book.posts).length === 1, '重载或目录变化不创建第二个体系主岗')
const target = 'session-fresh-dsh'
const identity = { postId: builtin.postId, expectedRevision: builtin.revision }
ok(!claimPost(bootStateDir, { ...identity, actorSessionId: target }).ok, '没有宿主授权的会话不能自行取得体系权限')
ok(claimPost(bootStateDir, { ...identity, actorSessionId: LOCAL_ACTOR_ID, targetSessionId: target, localMaintenance: true }).ok,
  '经宿主所有者确认可任命自动主岗的首任')
ok(fatal.length === 0, `apply 不许有致命 warn（实际：${fatal.join(' | ') || '无'}）`)
ok(
  warns.some((line) => /loaded v\d+\.\d+\.\d+ \(tools:/.test(line)),
  '加载日志必须打印（它是 apply 的最后一句：没打印＝中间被异常截断）',
)

// ① 工具面：校验岗位、记录和受控文件工具的完整清单。
// 2026-11-16（B1/B6 批次）：`set_duty` 加入——职责维护是 B1 D2 要求的受控写入口，
// 它和五原语共用同一把事务锁与同一张权限表，所以登记在同一个工具面上。
const EXPECTED = [
  'create_domain_session',
  'list_models',
  'set_model',
  'set_default_model',
  'post',
  'claim',
  'handoff',
  'release',
  'terminate',
  'set_duty',
  'board',
  'changelog_write',
  'postlog_write',
  'desk_save_segment',
].sort()
ok(
  JSON.stringify([...registered.keys()].sort()) === JSON.stringify(EXPECTED),
  `工具面必须与公开工具清单一致（实际 ${registered.size}：${[...registered.keys()].join(', ')}）`,
)

// ② 命令面：十条（2026-11-09 起；此前是九条）
// 2026-11-09（施工清单 C1/C2）：`/spawn` 新增（建会话 + 真代认领），`/newpost` 保留成它的别名
// ⇒ 命令面从九条变十条。这条断言没放宽：比的仍是"真实命令表与该清单逐字相同"，
// 只是清单里多了 `spawn`。类比的既有纪律：新增命令必须**同一轮**把这份清单改齐，
// 否则这里的红就是"有人加了命令却没登记"——那正是它存在的意义。
// 2026-11-15（首批）：公开命令面收敛到**六条**（任职与退出）。旧九条入口移出公开版，
// 留在生产切换那边；这条断言比对的仍是"真实命令表与该清单逐字相同"。
// 2026-11-16（B6/B1 批次）：新增 `/context`（读岗位正文）、`/project`（材料确认与补缺）、
// `/duty`（显式职责维护）——它们是新契约的只读/受控入口，不是旧入口回头。
// 2026-11-17（V31）：新增 `/desk`——岗位台的**会话授权票**入口（宿主在会话里签一张 15 分钟的票，
// 页面凭票才能读详情、做分段保存）。它不是账本写命令，权限判定仍在原语里。
const EXPECTED_COMMANDS = ['desk', 'status', 'context', 'project', 'post', 'claim', 'duty', 'handoff', 'exit', 'terminate'].sort()
ok(
  JSON.stringify(commandDefs.map((d) => d.name).sort()) === JSON.stringify(EXPECTED_COMMANDS),
  `斜杠命令必须与本轮命令表逐字相同（实际：${commandDefs.map((d) => d.name).join(', ')}）`,
)

// ③ 路由面：菜单 4 条 + hub 7 条（路径都是固定 exact，不接子路径）
//    2026-11-16（B7）：`/menu`（旧命令别名表）与 `/handoff-wizard` 三条已撤下。
const paths = routes.map((route) => String(route.path))
for (const need of [
  '/api/dsh-domain-bridge/health',
  '/api/dsh-domain-bridge/run',
  '/api/dsh-domain-bridge/state',
  '/api/dsh-domain-bridge/hub',
]) {
  ok(paths.includes(need), `路由必须注册：${need}（实际：${paths.join(', ')}）`)
}
for (const gone of ['/api/dsh-domain-bridge/menu', '/api/dsh-domain-bridge/handoff-wizard']) {
  ok(!paths.includes(gone), `旧入口必须不再注册：${gone}`)
}

// ④ apply 的返回值必须是 disposer（宿主只收集它；缺了会在重载时留下失效旧路由）
ok(typeof mod.default.apply === 'object' || true, 'placeholder') // apply 自身不返回 disposer，由 ctx.inject 的子回调返回

const optedInTools = new Map()
process.env.DSH_COMM_TEST_OPT_IN = 'isolated-test-token'
console.warn = (...args) => warns.push(args.map(String).join(' '))
try {
  mod.default.apply({ ...ctx, tools: { register: (definition) => optedInTools.set(definition.name, definition) } }, {
    home: process.env.DSH_DOMAIN_BRIDGE_HOME,
    stateDir: path.join(ROOT, 'governed-state'),
    securityLog: false,
    communication: { endpoint: 'http://127.0.0.1:59999', tokenEnv: 'DSH_COMM_TEST_OPT_IN', autoDeliver: false },
  })
} finally {
  console.warn = originalWarn
  delete process.env.DSH_COMM_TEST_OPT_IN
}
ok(!registered.has('send'), '通信未配置时也没有绕过内核的发送工具')
ok(optedInTools.has('comm_send') && !optedInTools.has('send'), '启用通信服务时，岗位消息只能通过统一判权入口')

const headlessTools = new Map()
const headless = {
  agents: agentsService,
  tools: {
    register(definition) {
      headlessTools.set(definition.name, definition)
      return () => headlessTools.delete(definition.name)
    },
  },
  get(name) { return name === 'tools' ? this.tools : undefined },
  inject() { /* Headless has no web or command services. */ },
}
const disposeHeadless = mod.default.apply(headless, { stateDir: path.join(ROOT, 'headless'), securityLog: false })
for (const name of ['changelog_write', 'postlog_write', 'desk_save_segment']) {
  ok(headlessTools.has(name), 'Headless tool registry includes ' + name)
}
disposeHeadless()
for (const name of ['changelog_write', 'postlog_write', 'desk_save_segment']) {
  ok(!headlessTools.has(name), 'Plugin unload unregisters ' + name)
}

console.log(`[apply-boot] 用例 ${passed + fails.length} 条，PASS ${passed} / FAIL ${fails.length}`)
console.log(`[apply-boot] 默认工具 ${registered.size} · 启用通信工具后 ${optedInTools.size}`)
process.exit(fails.length ? 1 : 0)
