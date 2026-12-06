import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { runMenuChoice, registerMenuRoutes } from '../lib/adapters/dsh/menu.js'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'
import { claimPost, openPost, releasePost } from '../lib/core/primitives.js'
import { LOCAL_ACTOR_ID, readBook } from '../lib/core/posts.js'
import { readPostContext } from '../lib/core/post-context.js'
import { buildStateSnapshot } from '../lib/adapters/dsh/state.js'

const config = {}
const deps = { config, commandDefs: [] }
const ctx = { get: () => undefined, agents: { get: () => null } }
const sessionId = 'session-menu0001'
let passed = 0
const ok = (condition, message) => { assert.ok(condition, message); passed++ }

{
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-owner-menu-'))
  const config = { stateDir, securityLog: false }
  const first = 'session-437bc88f-b00f-4daa-a9a6-2182b21e95ae'
  const second = 'session-5798c4d7-3c78-42fa-b999-527f81eeeb1d'
  const threadId = '01234567-abcd-4567-9012-1234567890ab'
  const uxThreadId = 'abcde123-1234-4567-8765-1234567890ab'
  let verifiedThreads = 0
  let admission = { peer: { principal: { kind: 'owner' } } }
  const routes = new Map()
  const routeCtx = {
    get(name) {
      if (name === 'webServer') return { register(route) { routes.set(route.path, route.handler) } }
      if (name === 'connection') return { admit: () => admission }
      if (name === 'agents') return { get: (id) => [first, second].includes(id) ? { id } : null }
      return null
    },
  }
  const primitives = buildPostOwnerTools(routeCtx, config)
  registerMenuRoutes(routeCtx, { config, primitives, verifyCodexThread: async (id) => {
    verifiedThreads++
    return id === threadId || id === uxThreadId
  } })
  const route = routes.get('/api/dsh-domain-bridge/hub/manage')
  const system = openPost(stateDir, { project: 'demo', name: 'system', note: '建立测试体系。', actorSessionId: 'session-system' })
  assert.equal(system.ok, true)
  assert.equal(claimPost(stateDir, { postId: system.postId, actorSessionId: 'session-system', expectedRevision: system.revision }).ok, true)
  async function manage(body, headers = {}) {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST', url: '/api/dsh-domain-bridge/hub/manage',
      headers: { host: '127.0.0.1:8652', origin: 'http://127.0.0.1:8652', 'content-type': 'application/json', ...headers },
    })
    const res = {
      writeHead(status) { this.status = status },
      end(data) { this.body = JSON.parse(data) },
    }
    await route(req, res)
    return res
  }
  const book = () => readBook(stateDir).book
  const create = { action: 'post', postKey: 'demo:worker', operationId: 'ui-owner-open' }
  const before = JSON.stringify(book())
  for (const [admitted, status] of [[{ rejection: 401 }, 401], [undefined, 403], [{ peer: { principal: { kind: 'viewer' } } }, 403]]) {
    admission = admitted
    const denied = await manage({ ...create, actorSessionId: LOCAL_ACTOR_ID })
    ok(denied.status === status && !denied.body.ok && JSON.stringify(book()) === before, '宿主未确认用户身份时，所有自报身份都无法开岗')
  }
  admission = { peer: { principal: { kind: 'owner' } } }
  ok((await manage(create, { origin: 'https://foreign.example' })).status === 403, '跨站写请求被拒绝')
  ok((await manage(create, { 'content-type': 'text/plain' })).status === 415, '管理入口只接受 JSON')
  const opened = await manage({ ...create, actorSessionId: first })
  let post = Object.values(book().posts).find(row => row.name === 'worker')
  ok(opened.body.ok && post?.ownerSessionId === null && post.createdBy === LOCAL_ACTOR_ID, '宿主用户无需任职即可开空岗，审计记录用户而非会话')
  const replay = await manage(create)
  ok(replay.body.ok && /重放/.test(replay.body.text) && Object.values(book().posts).length === 2, '同一操作号重试不会再开一个岗位')
  const target = { postId: post.postId, revision: post.revision }
  const badTarget = await manage({ action: 'claim', ...target, targetSessionId: 'new', operationId: 'ui-owner-unknown' })
  ok(badTarget.status === 400, '指派只能选宿主核实的已有会话')
  const claimed = await manage({ action: 'claim', ...target, targetSessionId: first, operationId: 'ui-owner-claim' })
  post = book().posts[post.postId]
  ok(claimed.body.ok && post.ownerSessionId === first, '宿主用户可为空岗指定会话')
  const stale = await manage({ action: 'exit', ...target, operationId: 'ui-owner-stale' })
  ok(!stale.body.ok && /REVISION_CONFLICT/.test(stale.body.text), '代退出要求页面读取的任职版本仍有效')
  const handed = await manage({ action: 'handoff', postId: post.postId, revision: post.revision, targetSessionId: second, operationId: 'ui-owner-handoff' })
  post = book().posts[post.postId]
  ok(handed.body.ok && post.ownerSessionId === second, '宿主用户可为普通岗换任')
  const occupied = await manage({ action: 'terminate', postId: post.postId, revision: post.revision, operationId: 'ui-owner-occupied' })
  ok(!occupied.body.ok && /POST_ALREADY_OCCUPIED/.test(occupied.body.text), '在任岗位继续受终结约束')
  const ex = await manage({ action: 'exit', postId: post.postId, revision: post.revision, operationId: 'ui-owner-exit' })
  post = book().posts[post.postId]
  ok(ex.body.ok && post.ownerSessionId === null, '宿主用户可办理指定会话退出')
  const terminated = await manage({ action: 'terminate', postId: post.postId, revision: post.revision, operationId: 'ui-owner-terminate' })
  ok(terminated.body.ok && book().posts[post.postId].terminatedAt, '宿主用户可终结普通空岗')
  ok((await manage({ action: 'exit', postId: system.postId, revision: 2, operationId: 'ui-owner-system' })).status === 403,
    '日常岗位管理入口不能代办体系主岗任职变更')

  const projectRequest = {
    action: 'create-project', name: '新研发', operationId: 'ui-owner-create-project',
    note: '维护插件', projectGoal: '协作可验证', longTerm: '保持可发布', shortTasks: '先写回归', brief: '按需求补齐空白内容',
  }
  admission = undefined
  ok((await manage(projectRequest)).status === 403 && !fs.existsSync(path.join(stateDir, 'projects')), '无宿主授权时不能建项目或材料')
  admission = { peer: { principal: { kind: 'owner' } } }
  ok((await manage({ ...projectRequest, name: '../escape' })).status === 400, '拒绝越界的项目名称')
  const created = await manage(projectRequest)
  const main = book().posts[created.body.postId]
  ok(created.body.ok && main.name === '新研发' && main.layer === 'project' && main.ownerSessionId === null, '建立项目和同名空主岗')
  const row = buildStateSnapshot(routeCtx, { config }).projects.find(item => item.name === '新研发')
  ok(row?.adoption === 'adopted-offline', '空主岗的项目已接入，因此总览可以展示并认领')
  const context = readPostContext({ book: book(), actorSessionId: LOCAL_ACTOR_ID, postId: main.postId })
  ok(context.ok && context.duty.text === projectRequest.note && context.project.sections['项目共同目标'].text === projectRequest.projectGoal &&
    context.own.longTerm.text === projectRequest.longTerm && context.own.shortTasks.text === projectRequest.shortTasks, '四项内容从同一岗位正文读回')
  /* 2026-11-28（B6 补齐项2）：新建项目**不再**写 `CHANGELOG.md`（那是插件发版史格式），
     改为建 `changelog/` 目录——用户确认项目变更记录放这里，每条变更单独一份 Markdown。 */
  ok(context.project.sections['跨岗事项'].text.includes(projectRequest.brief) &&
    fs.existsSync(path.join(created.body.root, 'changelog')) &&
    fs.statSync(path.join(created.body.root, 'changelog')).isDirectory(), '延期填写需求存到跨岗事项，项目变更记录目录 changelog/ 已建立')
  ok(!fs.existsSync(path.join(created.body.root, 'CHANGELOG.md')), '新建项目不再生成旧式 CHANGELOG.md')
  const retry = await manage(projectRequest)
  ok(retry.body.replayed && retry.body.postId === main.postId, '同号提交不会重复建项目或主岗')
  const protect = await manage({ action: 'terminate', postId: main.postId, revision: main.revision, operationId: 'ui-owner-project-protected' })
  ok(!protect.body.ok && !book().posts[main.postId].terminatedAt, '项目与主岗不能通过终结空岗拆开')
  const codexProject = await manage({ ...projectRequest, name: '协作', operationId: 'ui-owner-create-codex-project' })
  const codexMain = book().posts[codexProject.body.postId]
  const codexClaim = {
    action: 'claim-codex', threadId, postId: codexMain.postId, revision: codexMain.revision, operationId: 'ui-owner-claim-codex',
  }
  admission = undefined
  ok((await manage(codexClaim)).status === 403 && verifiedThreads === 0, '未经桌面所有者确认不得验证或指派 Codex')
  admission = { peer: { principal: { kind: 'owner' } } }
  ok((await manage({ ...codexClaim, postId: system.postId })).status === 400 && verifiedThreads === 0, '体系主岗不开放 Codex 指派')
  ok((await manage({ ...codexClaim, threadId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa' })).body.code === 'CODEX_THREAD_UNVERIFIED' &&
    book().posts[codexMain.postId].ownerSessionId === null, '未经 Codex 客户端证实的聊天不能接任')
  ok((await manage(codexClaim)).body.ok && book().posts[codexMain.postId].ownerSessionId === 'codex-' + threadId, '用户可把空项目主岗指派给已验证的 Codex 聊天')
  ok((await manage(codexClaim)).body.ok && book().posts[codexMain.postId].history.length === 1, '同一操作号重试不会重复任职')
  ok(buildStateSnapshot(routeCtx, { config }).posts.find((row) => row.postId === codexMain.postId).host === 'codex', '总览能识别 Codex 项目主岗')
  const { body: uxOpened } = await manage({ action: 'post', postKey: '协作:UIandUX', operationId: 'ui-owner-codex-open-ux' })
  ok(uxOpened.ok, '宿主用户创建待认领的普通岗')
  const uxPost = Object.values(book().posts).find((row) => row.project === '协作' && row.name === 'UIandUX')
  const uxClaim = { ...codexClaim, postId: uxPost.postId, revision: uxPost.revision, threadId: uxThreadId, operationId: 'ui-owner-codex-claim-ux' }
  ok((await manage(uxClaim)).body.ok && book().posts[uxPost.postId].ownerSessionId === 'codex-' + uxThreadId, '宿主用户可指派已验证 Codex 聊天认领空缺普通岗')
  ok(buildStateSnapshot(routeCtx, { config }).posts.find((row) => row.postId === uxPost.postId).host === 'codex', '总览能识别 Codex 普通岗')
  const ownClaim = await primitives.claim.execute({ postId: main.postId, expectedRevision: main.revision, operationId: 'cross-workspace-claim' }, {
    agent: { id: first, cwd: 'D:/separate-workspace' },
  })
  ok(ownClaim.ok && book().posts[main.postId].ownerSessionId === first, '认领按岗位 ID，允许工作区不同')
  const systemRecovery = { action: 'claim-system', postId: system.postId, targetSessionId: second, operationId: 'ui-owner-system-recovery' }
  const vacantSystem = releasePost(stateDir, { actorSessionId: 'session-system', postId: system.postId })
  const reopened = await manage({ ...systemRecovery, revision: vacantSystem.revision })
  ok(reopened.body.ok && book().posts[system.postId].ownerSessionId === second, '已登录宿主用户可恢复原有空体系主岗')

  const blockedRoot = path.join(stateDir, 'projects', 'blocked')
  fs.writeFileSync(blockedRoot, 'fixture')
  const materialRequest = { ...projectRequest, name: 'blocked', operationId: 'ui-owner-material-retry' }
  const blocked = await manage(materialRequest)
  ok(!blocked.body.ok && blocked.body.retryable && book().posts[blocked.body.postId], '材料失败时返回可补做的账本回执')
  fs.renameSync(blockedRoot, `${blockedRoot}.fixture`)
  const repaired = await manage(materialRequest)
  ok(repaired.body.ok && repaired.body.replayed && repaired.body.postId === blocked.body.postId &&
    fs.existsSync(path.join(repaired.body.root, 'PROJECT.md')), '同一请求补齐文件并沿用原主岗')
}

// DEF-4 契约（2026-11-26）：/hub/manage 的 handoff 接受客户端的 targetSessionId，也兼容原语名 toSessionId；
// 两个都不给 ⇒ 在解析前回 400 INVALID_BODY（不许落到"目标会话已归档"那句误导文案），且零写盘。
{
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-menu-handoff-contract-'))
  const contractConfig = { stateDir, securityLog: false }
  const first = 'session-contract0001-aaaa'
  const second = 'session-contract0002-bbbb'
  const admission = { peer: { principal: { kind: 'owner' } } }
  const routes = new Map()
  const contractCtx = {
    get(name) {
      if (name === 'webServer') return { register(route) { routes.set(route.path, route.handler) } }
      if (name === 'connection') return { admit: () => admission }
      if (name === 'agents') return { get: (id) => [first, second].includes(id) ? { id } : null }
      return null
    },
  }
  const contractPrimitives = buildPostOwnerTools(contractCtx, contractConfig)
  registerMenuRoutes(contractCtx, { config: contractConfig, primitives: contractPrimitives })
  const contractRoute = routes.get('/api/dsh-domain-bridge/hub/manage')
  const book = () => readBook(stateDir).book

  async function contractManage(body) {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      url: '/api/dsh-domain-bridge/hub/manage',
      headers: { host: '127.0.0.1:8652', origin: 'http://127.0.0.1:8652', 'content-type': 'application/json' },
    })
    const res = {
      writeHead(status) { this.status = status },
      end(data) { this.body = JSON.parse(data) },
    }
    await contractRoute(req, res)
    return res
  }

  const system = openPost(stateDir, { project: 'demo', name: 'system', note: '契约测试。', actorSessionId: 'session-system' })
  assert.equal(system.ok, true)
  assert.equal(claimPost(stateDir, { postId: system.postId, actorSessionId: 'session-system', expectedRevision: system.revision }).ok, true)
  const opened = openPost(stateDir, { project: 'demo', name: 'contract', actorSessionId: 'session-system', operationId: 'seed-contract' })
  assert.equal(opened.ok, true)
  assert.equal(claimPost(stateDir, { postId: opened.postId, actorSessionId: first, expectedRevision: opened.revision, operationId: 'seed-contract-claim' }).ok, true)
  const postId = opened.postId
  const revision = () => book().posts[postId].revision

  // ① 客户端真实形状：targetSessionId（client.js 发的就是它）
  const byTarget = await contractManage({
    action: 'handoff', postId, revision: revision(), targetSessionId: second, operationId: 'ui-owner-contract-target',
  })
  ok(byTarget.status === 200 && byTarget.body.ok === true && book().posts[postId].ownerSessionId === second,
    'handoff 的客户端形状 targetSessionId 必须成功换人')

  // ② 兼容原语名：toSessionId
  const byTo = await contractManage({
    action: 'handoff', postId, revision: revision(), toSessionId: first, operationId: 'ui-owner-contract-to',
  })
  ok(byTo.status === 200 && byTo.body.ok === true && book().posts[postId].ownerSessionId === first,
    'handoff 也接受兼容字段 toSessionId')

  // ③ 两个都不给：解析前就拒绝，文案不许指向"会话已归档"，账本零写
  const beforeBytes = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const missing = await contractManage({
    action: 'handoff', postId, revision: revision(), operationId: 'ui-owner-contract-missing',
  })
  ok(missing.status === 400 && missing.body.ok === false && missing.body.code === 'INVALID_BODY',
    '缺目标会话时必须是 400 / INVALID_BODY')
  ok(typeof missing.body.error === 'string' && missing.body.error.includes('targetSessionId') && !missing.body.error.includes('已归档'),
    '缺字段的文案要指向 targetSessionId，不许甩给"已归档"')
  ok(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8') === beforeBytes && book().posts[postId].ownerSessionId === first,
    '缺字段拒绝必须零写盘、零换人')

  // ④ claim 缺 targetSessionId 也必须在解析前挡住（不许再落到“目标会话已归档”那句）
  const beforeClaimBytes = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const claimMissing = await contractManage({
    action: 'claim', postId, revision: revision(), operationId: 'ui-owner-contract-claim-missing',
  })
  ok(claimMissing.status === 400 && claimMissing.body.ok === false && claimMissing.body.code === 'INVALID_BODY' &&
    typeof claimMissing.body.error === 'string' && claimMissing.body.error.includes('targetSessionId') &&
    claimMissing.body.error.includes('claim') && !claimMissing.body.error.includes('已归档') &&
    fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8') === beforeClaimBytes && book().posts[postId].ownerSessionId === first,
    'claim 缺目标会话：400/INVALID_BODY、文案指向 targetSessionId、零写盘')
}

// The health route uses the live command definitions.
{
  const { buildCommandDefs, COMMAND_NAMES } = await import('../lib/adapters/dsh/commands.js')
  const real = buildCommandDefs({}, { config, primitives: {}, commandDefs: [] }).map((def) => def.name).sort()
  ok(real.length === 10, `真实命令表应是十条（实际 ${real.length}：${real.join('/')}）`)
  ok(JSON.stringify(real) === JSON.stringify([...COMMAND_NAMES].sort()), '命令表必须与 COMMAND_NAMES 逐字一致')
  for (const gone of ['register', 'initialize', 'retire', 'release', 'deretire', 'spawn', 'newpost', 'unpost', 'transfer']) {
    ok(!real.includes(gone), `旧入口 /${gone} 不许再出现在命令表里（1.0 公开面只暴露新契约）`)
  }
  const source = fs.readFileSync(new URL('../lib/adapters/dsh/menu.js', import.meta.url), 'utf8')
  ok(/const names = \[\.\.\.COMMAND_NAMES\]/.test(source), '/health 的名单必须来自 COMMAND_NAMES，不许再手抄一份')
}

// An offline session cannot run a command that requires a live agent.
{
  const withDef = { ...deps, commandDefs: [{ name: 'context', async handler() { return { kind: 'success', text: 'should-not-run' } } }] }
  const run = await runMenuChoice(ctx, withDef, { command: 'context', sessionId, input: '' })
  ok(run.ok === false && run.text.includes('没有活 Agent'), '会话离线时菜单动作应拒绝')
}

// Check loopback hosts, body limits, and route disposal.
{
  const routes = new Map()
  const fakeServer = {
    register(route) {
      routes.set(route.path, route.handler)
      return () => routes.delete(route.path)
    },
  }
  const routeCtx = {
    get(name) {
      if (name === 'webServer') return fakeServer
      if (name === 'agents') return { get: () => null }
      return undefined
    },
  }
  const dispose = registerMenuRoutes(routeCtx, deps)
  ok(typeof dispose === 'function', 'registerMenuRoutes 应返回 disposer')
  /* 2026-11-16（B7 收口）：`/menu` 是旧命令别名表，已随旧客户端一起撤下；`/run` 保留（只读 /status 仍可用）。 */
  ok(routes.has('/api/dsh-domain-bridge/run'), '菜单路由应挂上 run')
  ok(!routes.has('/api/dsh-domain-bridge/menu'), '旧命令别名表 /menu 必须不再注册（候选只暴露新契约）')

  const makeReq = (host, chunks) => {
    const handlers = {}
    const req = {
      headers: { host },
      url: '/',
      on(event, fn) {
        handlers[event] = fn
        return req
      },
    }
    // 像真的流一样：订阅完成后才吐数据。
    setTimeout(() => {
      for (const chunk of chunks) handlers.data?.(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'))
      handlers.end?.()
    }, 0)
    return req
  }
  const makeRes = () => {
    const res = { status: null, body: '' }
    res.writeHead = (status) => {
      res.status = status
    }
    res.end = (body) => {
      res.body = String(body ?? '')
    }
    return res
  }
  const post = async (path, host, bodyText) => {
    const res = makeRes()
    await routes.get(path)(makeReq(host, [bodyText]), res)
    return res
  }

  const small = JSON.stringify({ command: 'register', sessionId })
  for (const host of ['127.0.0.1:8652', 'localhost:8652', '[::1]:8652', '[::1]']) {
    const res = await post('/api/dsh-domain-bridge/run', host, small)
    ok(res.status === 200, `F-11：本机 Host「${host}」应放行（实际 ${res.status}）`)
  }
  for (const host of ['evil.example:8652', '192.168.1.5:8652', 'localhost.attacker.example:8652', '']) {
    const res = await post('/api/dsh-domain-bridge/run', host, small)
    ok(res.status === 403, `F-11：非本机 Host「${host}」必须拒绝（实际 ${res.status}）`)
  }

  const big = JSON.stringify({ command: 'register', sessionId, pad: 'x'.repeat(70000) })
  const tooLarge = await post('/api/dsh-domain-bridge/run', '127.0.0.1:8652', big)
  ok(tooLarge.status === 413, `F-12：>64KB 请求体应回 413（实际 ${tooLarge.status}）`)
  let rejected = null
  try {
    rejected = JSON.parse(tooLarge.body)
  } catch {
    rejected = null
  }
  ok(
    rejected && rejected.ok === false && rejected.reason === 'body-too-large',
    'F-12：应明确回 ok:false + reason:body-too-large',
  )
  ok(!String(tooLarge.body).includes('unknown-command'), 'F-12：不能把截断内容当命令解析成「未知命令」')

  // 正常大小的请求体不受影响（别把上限做成"一律拒绝"）。
  const nearLimit = JSON.stringify({ command: 'register', sessionId, pad: '' })
  const nearRes = await post('/api/dsh-domain-bridge/run', '127.0.0.1:8652', nearLimit)
  ok(nearRes.status === 200, '正常大小的请求体不受影响')

  dispose()
  ok(!routes.has('/api/dsh-domain-bridge/run'), 'disposer 应摘掉路由')
}

// Direct HTTP requests for the retired release command cannot invoke its handler.
{
  const seen = []
  const withRelease = {
    ...deps,
    commandDefs: [
      {
        name: 'release',
        async handler(invocation) {
          seen.push(invocation.rawInput)
          return { kind: 'success', text: 'release-fake-receipt' }
        },
      },
    ],
  }
  /* 2026-11-15/16：界面直办写入口已关闭（身份只认宿主注入）。
     所以这里钉的是相反的结论：菜单点「交出」**不许**执行命令，handler 一次都不进，回执指向 `/exit`。 */
  const runCtx = { get: (name) => (name === 'agents' ? { get: (id) => ({ id, session: { header: {} } }) } : undefined) }
  const run = await runMenuChoice(runCtx, withRelease, { command: 'release', sessionId, input: 'qidongchengxu:docs' })
  ok(run.ok === false, '菜单点「交出」必须被拒（界面直办写入口已关闭）')
  ok(String(run.text).includes('/exit'), '拒绝回执必须指到会话命令 /exit')
  ok(seen.length === 0, '被拒的菜单动作不许执行命令（handler 一次都不许进）')
}

console.log(`[menu] 用例 ${passed} 条全部通过`)
