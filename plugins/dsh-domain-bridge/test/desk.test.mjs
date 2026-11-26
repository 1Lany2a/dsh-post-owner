// 2026-11-17（前端阶段）：**岗位台只读数据面**（`/desk`、`/desk/me`、`/desk/post`）。
//
// 这一组钉子守的是四件事：
//   ① 三条路由都只认本机（Host 回环），与 `/state` `/health` 同一口径；
//   ② 详情复用 B1 的唯一读取路径（`readPostContext`）⇒ 权限口径与 `board({postId})` / `/context`
//      **不可能分叉**：非现任、非管理者一律读不到正文；
//   ③ 三个来源各自的「读版本」（职责=岗位修订，文件=sha256）随读取一起给出，
//      并且文件一改、摘要就变（保存前发现别人改过的唯一可靠方式）；
//   ④ 动作预判逐格来自权限表（`canManage`），并且**指得出该去哪条会话执行**；
//      这里没有写入口——路由表里不存在任何能改账本的方法。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'

import {
  actionsFor,
  buildDeskMe,
  buildDeskPost,
  buildDeskPostTrusted,
  commandLines,
  deskRouteDefs,
  managerSessionOf,
  projectMainOf,
  readPostInTrustedContext,
  registerDeskRoutes,
} from '../lib/adapters/dsh/desk.js'
import { progressFileStem, readPostContext } from '../lib/core/post-context.js'

let passed = 0
const ok = (cond, message) => {
  assert.ok(cond, message)
  passed += 1
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-desk-'))
const projectRoot = path.join(root, 'demo-project')
fs.mkdirSync(path.join(projectRoot, 'progress'), { recursive: true })
fs.writeFileSync(
  path.join(projectRoot, 'PROJECT.md'),
  ['# demo', '', '## 项目共同目标', '', '把样本跑通。', '', '## 项目约束', '', '不要碰生产。', ''].join('\n'),
  'utf8',
)
const workFile = path.join(projectRoot, 'progress', `${progressFileStem('demo:p1')}.md`)
fs.writeFileSync(
  workFile,
  [
    '---',
    'post-id: demo:p1',
    '---',
    '',
    '## 本岗长期目标',
    '',
    '让流水线每天跑一次。',
    '',
    '## 短期任务',
    '',
    '- 写脚本',
    '',
    '## 验收标准',
    '',
    '- [x] 待人工验收：产物与记录一致。',
    '',
  ].join('\n'),
  'utf8',
)

const home = path.join(root, 'home')
const stateDir = path.join(home, 'state')
fs.mkdirSync(stateDir, { recursive: true })

/* 读取主体的两张表（2026-11-17 补证①）：
   `<home>/sessions/<桶>/<sessionId>/` 是宿主落盘的会话存档；测试里造出三个真实会话目录，
   再用一个假 `agents` 服务把 SYS 标成"活会话"——两条绑定路径各验一次。 */
const SYS = 'session-11111111-1111-1111-1111-111111111111'
const OWNER = 'session-22222222-2222-2222-2222-222222222222'
const STRANGER = 'session-33333333-3333-3333-3333-333333333333'
const OUTSIDER = 'session-44444444-4444-4444-4444-444444444444'
const bucket = path.join(home, 'sessions', '--D-demo--')
fs.mkdirSync(bucket, { recursive: true })
for (const sid of [SYS, OWNER, STRANGER]) fs.mkdirSync(path.join(bucket, sid), { recursive: true })
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = home

function writeBook(posts) {
  const book = {
    schemaVersion: 2,
    updatedAt: new Date().toISOString(),
    seq: 1,
    posts,
    bootstrappedAt: new Date().toISOString(),
    projects: {
      demo: {
        projectId: 'prj-demo',
        name: 'demo',
        createdAt: new Date().toISOString(),
        createdBy: SYS,
        aliases: [],
        root: projectRoot.replace(/\\/g, '/').toLowerCase(),
        skeleton: { root: '', projectFile: 'PROJECT.md', source: 'confirmed' },
      },
    },
    bindings: {},
  }
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
}

writeBook({
  'demo:system': {
    postId: 'demo:system',
    name: 'system',
    project: 'demo',
    layer: 'system',
    revision: 2,
    ownerSessionId: SYS,
    note: '体系主：管这个项目的岗位与材料。',
    since: new Date().toISOString(),
    history: [],
  },
  'demo:p1': {
    postId: 'demo:p1',
    name: 'worker',
    project: 'demo',
    layer: 'domain',
    revision: 3,
    ownerSessionId: OWNER,
    note: '普通岗：跑流水线。',
    since: new Date().toISOString(),
    history: [],
  },
  'demo:p2': {
    postId: 'demo:p2',
    name: 'spare',
    project: 'demo',
    layer: 'domain',
    revision: 1,
    ownerSessionId: null,
    note: '',
    history: [],
  },
  // 空缺的体系主岗：会话侧一格都不给，只给本机维护入口（B2）。
  'demo:system2': {
    postId: 'demo:system2',
    name: 'system2',
    project: 'demo',
    layer: 'system',
    revision: 1,
    ownerSessionId: null,
    note: '',
    history: [],
  },
})

const deps = { config: { stateDir, home } }
/* 假 agents 服务：SYS / OWNER / STRANGER 是"活会话"，HISTORY 只落在存档里（已归档）。
   V30 收口后：**只有活会话能作读取主体**，只有存档的会话要退回 /context。 */
const ARCHIVED = 'session-55555555-5555-5555-5555-555555555555'
fs.mkdirSync(path.join(bucket, ARCHIVED), { recursive: true })
const liveAgents = new Map([
  [SYS, { id: SYS }],
  [OWNER, { id: OWNER }],
  [STRANGER, { id: STRANGER }],
])
const ctx = { get(name) { return name === 'agents' ? { get: (id) => liveAgents.get(id) || null } : null } }

/* 1. Route registration, including the owner-only overview read. */
{
  const defs = deskRouteDefs(deps)
  ok(defs.length === 6, `岗位台与总览详情应有 6 条路由（实际 ${defs.length}）`)
  const paths = defs.map((def) => def.path).sort()
  ok(paths[0].endsWith('/desk'), '/desk 是页面')
  ok(paths.includes('/api/dsh-domain-bridge/desk/me'), '/desk/me 在路由表里')
  ok(paths.includes('/api/dsh-domain-bridge/desk/ticket'), '/desk/ticket 是取票口')
  ok(paths.includes('/api/dsh-domain-bridge/desk/post'), '/desk/post 在路由表里')
  ok(paths.includes('/api/dsh-domain-bridge/desk/segment'), '/desk/segment 是受控写入口')
  ok(paths.includes('/api/dsh-domain-bridge/hub/post'), '/hub/post 是总览的只读详情入口')
  for (const def of defs) ok(def.kind === 'exact', `${def.path} 必须是 exact（不接子路径）`)
  // 只读：这些 handler 不接受 POST 语义，也没有任何写账本的调用（结构上不可写）
  const source = fs.readFileSync(new URL('../lib/adapters/dsh/desk.js', import.meta.url), 'utf8')
  ok(!/writeBook|transact\(|primitives/.test(source), 'desk.js 里不许出现账本写入/原语调用')
}

{
  const owner = { peer: { principal: { kind: 'owner' } } }
  async function overview(postId, revision, admitted, method = 'GET', host = '127.0.0.1') {
    const ctx = {
      get(name) {
        assert.equal(name, 'connection', 'overview must only ask the host for connection admission')
        return admitted === undefined ? null : { admit: () => admitted }
      },
    }
    const route = deskRouteDefs({ ...deps, ctx }).find((def) => def.path.endsWith('/hub/post'))
    const res = {
      writeHead(status, headers) { this.status = status; this.headers = headers },
      end(body) { this.body = JSON.parse(body) },
    }
    const query = new URLSearchParams({ postId, revision })
    await route.handler({ headers: { host }, method, url: `${route.path}?${query}` }, res)
    return res
  }
  const worker = await overview('demo:p1', 3, owner)
  ok(worker.status === 200 && worker.body.sections.length === 4, '登录宿主的用户不选会话也能看普通岗的四段正文')
  ok(worker.body.sections.map(({ text }) => text).join('|') === '普通岗：跑流水线。|把样本跑通。|让流水线每天跑一次。|- 写脚本',
    '总览只读返回岗位的四段真实内容')
  /* 2026-11-24：多了 `info`（岗位台收敛进来的更多信息）。它只许给**相对位置**与状态，
     不许回传身份、绝对路径或操作信息——这条断言跟着新形状一起收紧。 */
  ok(Object.keys(worker.body).sort().join('|') === 'info|ok|postId|revision|sections' && worker.headers['cache-control'] === 'no-store',
    '总览正文无身份、文件路径和操作信息，且禁止缓存')
  /* 更多信息的"文件位置"只给项目内相对位置：这里直接断言它的取值形状，
     免得将来有人把整条盘符路径又塞回来（那会把详情布局撑坏，也是不必要的信息暴露）。 */
  const work = worker.body.info?.files?.work || {}
  const project = worker.body.info?.files?.project || {}
  ok(/^progress\/[0-9a-f]+\.md$/.test(String(work.relPath)) || work.relPath === null, '工作文件位置是项目内相对路径')
  ok(project.path === 'PROJECT.md' || project.path === null, '项目文件位置是项目内相对路径')
  ok((await overview('demo:system', 2, owner)).body.sections?.[0]?.text === '体系主：管这个项目的岗位与材料。', '同一登录态可读取体系主岗')
  ok((await overview('demo:p2', 1, owner)).status === 200, '空岗也能读取详情')
  ok((await overview('demo:system2', 1, owner)).status === 200, '体系主岗空缺时也能读取详情')
  const stale = await overview('demo:p1', 2, owner)
  ok(stale.status === 409 && stale.body.code === 'POST_CHANGED' && !stale.body.sections, '页面版本过期时不返回正文')
  for (const [admitted, status] of [[{ rejection: 401 }, 401], [undefined, 403], [{ peer: { principal: { kind: 'viewer' } } }, 403]]) {
    const denied = await overview('demo:p1', 3, admitted)
    ok(denied.status === status && denied.body.code === 'HOST_OWNER_REQUIRED' && !denied.body.sections, '宿主没有确认 owner 时不返回正文')
  }
  /* 2026-11-24：`/hub/post` 的 POST 是详情弹窗的**保存**入口（详见 hub-post-edit.test.mjs）。
     这里只钉住写闸本身：非 JSON 直接 415、没有宿主 owner 承认 403、缺操作号 400 —— 三种都不写盘。 */
  const postRoute = deskRouteDefs({ ...deps, ctx }).find((def) => def.path.endsWith('/hub/post'))
  async function savePost(body, headers = {}) {
    const req = Object.assign(Readable.from([JSON.stringify(body)]), {
      method: 'POST',
      url: postRoute.path,
      headers: { host: '127.0.0.1', origin: 'http://127.0.0.1', 'content-type': 'application/json', ...headers },
    })
    const res = { writeHead(status) { this.status = status }, end(body2) { this.body = JSON.parse(body2) } }
    await postRoute.handler(req, res)
    return res
  }
  const beforeWrite = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const dutyBody = { postId: 'demo:p1', revision: 3, key: 'duty', text: '不该写进去', operationId: 'ui-owner-gate-1' }
  ok((await savePost(dutyBody, { 'content-type': 'text/plain' })).status === 415, '保存入口只收 JSON（简单请求一律 415）')
  ok((await savePost(dutyBody, { origin: 'https://evil.example' })).status === 403, '保存入口拒绝跨站来源')
  ok((await savePost(dutyBody, {})).status === 403, '没有宿主确认的 owner 身份时不保存')
  const staleCtx = deskRouteDefs({ ...deps, ctx: { get: (name) => (name === 'connection' ? { admit: () => ({ peer: { principal: { kind: 'owner' } } }) } : null) } })
    .find((def) => def.path.endsWith('/hub/post'))
  const noOpBody = Object.assign(Readable.from([JSON.stringify({ ...dutyBody, operationId: '' })]), {
    method: 'POST', url: postRoute.path, headers: { host: '127.0.0.1', origin: 'http://127.0.0.1', 'content-type': 'application/json' },
  })
  const noOpRes = { writeHead(status) { this.status = status }, end(body2) { this.body = JSON.parse(body2) } }
  await staleCtx.handler(noOpBody, noOpRes)
  ok(noOpRes.status === 400 && noOpRes.body.code === 'INVALID_OPERATION_ID', '缺操作号的保存请求被拒（400）')
  ok(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8') === beforeWrite && fs.readFileSync(workFile, 'utf8').includes('让流水线每天跑一次。'),
    '被拒的保存请求一个字节都没写（账本与岗位文件都没变）')
  ok((await overview('demo:p1', 3, owner, 'GET', 'elsewhere.example')).status === 403, '总览详情只接受本机来源')
}

/* 1b. 2026-11-17（V31）：详情与保存走**同一个门**——宿主承认的连接 + 会话授权票 + 活 Agent */
{
  const { deskAuthOf, mintTicket, claimTicket, verifyTicket } = await import('../lib/adapters/dsh/desk-auth.js')
  const req = { headers: { host: '127.0.0.1' }, url: '/api/dsh-domain-bridge/desk/post' }

  const noTicket = deskAuthOf(ctx, deps, { need: 'read', req, sessionId: OWNER, ticket: '' })
  ok(noTicket.ok === false && noTicket.code === 'SESSION_CAPABILITY_REQUIRED', '没有票 ⇒ 不读正文（SESSION_CAPABILITY_REQUIRED）')
  ok(!JSON.stringify(noTicket).includes('跑流水线'), '没有票的拒绝回执里不许有正文')

  const bogus = deskAuthOf(ctx, deps, { need: 'read', req, sessionId: OWNER, ticket: 'dkt_not-a-real-ticket' })
  ok(bogus.ok === false && bogus.code === 'TICKET_INVALID', '伪造的票 ⇒ TICKET_INVALID')

  const minted = mintTicket(deps, { sessionId: OWNER })
  ok(minted.ok === true && /^dkt_/.test(minted.ticket), '签发应给出 dkt_ 开头的票')
  const okRead = deskAuthOf(ctx, deps, { need: 'read', req, sessionId: OWNER, ticket: minted.ticket })
  ok(okRead.ok === true, '票对、会话对 ⇒ 放行')
  ok(okRead.subject.agent && okRead.subject.agent.id === OWNER, '门给出的执行主体必须是宿主那条活 Agent')
  ok(/授权票/.test(okRead.subject.boundBy) && /agents\.get/.test(okRead.subject.boundBy), '绑定来源要写清票 + 活会话表')

  const wrongSession = deskAuthOf(ctx, deps, { need: 'read', req, sessionId: STRANGER, ticket: minted.ticket })
  ok(wrongSession.ok === false && wrongSession.code === 'TICKET_SESSION_MISMATCH', '票绑的是 OWNER ⇒ 拿给 STRANGER 用必须被拒')

  const writeNeedsTicket = deskAuthOf(ctx, deps, { need: 'write', req, sessionId: OWNER, ticket: '' })
  ok(writeNeedsTicket.ok === false && writeNeedsTicket.code === 'SESSION_CAPABILITY_REQUIRED', '写入口同样要票')

  // 过期：直接把账里的 expiresAt 拨到过去
  const file = path.join(stateDir, 'desk-tickets.json')
  const store = JSON.parse(fs.readFileSync(file, 'utf8'))
  store.tickets[minted.ticket].expiresAt = new Date(Date.now() - 1000).toISOString()
  fs.writeFileSync(file, JSON.stringify(store, null, 2), 'utf8')
  const expired = verifyTicket(deps, { ticket: minted.ticket, sessionId: OWNER })
  ok(expired.ok === false && expired.code === 'TICKET_EXPIRED', '过期的票必须被拒')

  // 取票口：nonce 一次性
  const fresh = mintTicket(deps, { sessionId: OWNER, nonce: 'nonce-abc-123' })
  const claimed = claimTicket(deps, { nonce: 'nonce-abc-123', sessionId: OWNER })
  ok(claimed.ok === true && claimed.ticket === fresh.ticket, '页面凭 nonce 取票应拿到同一张')
  const claimedAgain = claimTicket(deps, { nonce: 'nonce-abc-123', sessionId: OWNER })
  ok(claimedAgain.ok === false && claimedAgain.code === 'TICKET_CLAIMED', '同一张票只能取一次')
  const noNonce = claimTicket(deps, { nonce: '', sessionId: OWNER })
  ok(noNonce.ok === false && noNonce.code === 'NONCE_REQUIRED', '没有 nonce 取不到票')

  // 宿主不承认这个请求（connection.requestRejection 返回 401）⇒ 门直接关
  const rejectedCtx = {
    get(name) {
      if (name === 'connection') return { requestRejection: () => 401 }
      if (name === 'agents') return { get: (id) => liveAgents.get(id) || null }
      return null
    },
  }
  const rejected = deskAuthOf(rejectedCtx, deps, { need: 'read', req, sessionId: OWNER, ticket: minted.ticket })
  ok(rejected.ok === false && rejected.code === 'REQUEST_NOT_TRUSTED' && rejected.status === 401, '宿主不承认连接 ⇒ 401，票也不算数')

  // 宿主承认的 peer 会进回执
  const peerCtx = {
    get(name) {
      if (name === 'connection') {
        return {
          requestRejection: () => undefined,
          admit: () => ({ peer: { id: 'peer-1', principal: { kind: 'owner' } } }),
        }
      }
      if (name === 'agents') return { get: (id) => liveAgents.get(id) || null }
      return null
    },
  }
  const withPeer = deskAuthOf(peerCtx, deps, { need: 'read', req, sessionId: OWNER, ticket: fresh.ticket })
  ok(withPeer.ok === true && withPeer.auth.connection.peerId === 'peer-1', '宿主 admit 的 peer 身份要进回执')
  ok(withPeer.auth.connection.principal === 'owner', '宿主承认的主体只有 owner 一种')
}

/* 2. 本机闸：非本机 Host 一律 403 */
{
  const defs = deskRouteDefs(deps)
  const route = defs.find((def) => def.path.endsWith('/desk/me'))
  const calls = []
  const res = {
    writeHead(status, headers) { calls.push({ status, headers }) },
    end(body) { calls.push({ body }) },
  }
  await route.handler({ headers: { host: 'evil.example.com' }, url: '/api/dsh-domain-bridge/desk/me' }, res)
  const head = calls.find((call) => call.status)
  ok(head && head.status === 403, `非本机 Host 必须 403（实际 ${head && head.status}）`)
  const body = JSON.parse(calls.find((call) => call.body).body)
  ok(body.ok === false && body.error === 'local-only', '非本机回执要说清 local-only')
}

/* 2b. 路由层：没有票的 /desk/post 回 403 且不带正文；带票才执行 */
{
  const { mintTicket } = await import('../lib/adapters/dsh/desk-auth.js')
  const calls = []
  const trustedCtx = {
    get(name) {
      if (name === 'agents') return { get: (id) => liveAgents.get(id) || null }
      if (name === 'tools') {
        return {
          async execute(input) {
            const args = JSON.parse(input.calls[0].arguments)
            const context = readPostContext({ stateDir, postId: args.postId, actorSessionId: input.agent.id })
            return { results: [{ value: { ok: context.ok === true, code: context.code || null, message: context.message || null, detail: { context } } }] }
          },
        }
      }
      return null
    },
  }
  const routeDeps = { ...deps, ctx: trustedCtx }
  const route = deskRouteDefs(routeDeps).find((def) => def.path.endsWith('/desk/post'))
  const res = {
    status: 0,
    writeHead(status, headers) { this.status = status; this.headers = headers },
    end(body) { this.body = body },
  }
  const url = `/api/dsh-domain-bridge/desk/post?postId=demo:p1&sessionId=${encodeURIComponent(OWNER)}`
  await route.handler({ headers: { host: '127.0.0.1' }, url, method: 'GET' }, res)
  const denied = JSON.parse(res.body)
  ok(res.status === 403, `没有票的详情请求要被服务端收口（实际 ${res.status}）`)
  ok(denied.code === 'SESSION_CAPABILITY_REQUIRED', `拒绝码要说清缺票（实际 ${denied.code}）`)
  ok(!res.body.includes('跑流水线'), '拒绝回执里不许有岗位正文')

  const ticket = mintTicket(routeDeps, { sessionId: OWNER })
  const res2 = {
    status: 0,
    writeHead(status) { this.status = status },
    end(body) { this.body = body },
  }
  await route.handler(
    { headers: { host: '127.0.0.1' }, url: `${url}&ticket=${encodeURIComponent(ticket.ticket)}`, method: 'GET' },
    res2,
  )
  const allowed = JSON.parse(res2.body)
  ok(res2.status === 200 && allowed.ok === true, `带票的详情请求应正常执行（实际 ${res2.status}/${allowed.code || 'ok'}）`)
  ok(allowed.auth && allowed.auth.connection && allowed.auth.ticket, '回执要带这次的授权链')
  ok(allowed.segments.duty.text.includes('跑流水线'), '详情接口应向现任返回真实职责正文')

  const stranger = mintTicket(routeDeps, { sessionId: STRANGER })
  await route.handler({
    headers: { host: '127.0.0.1', 'x-dsh-desk-ticket': stranger.ticket },
    url: `/api/dsh-domain-bridge/desk/post?postId=demo:p1&sessionId=${encodeURIComponent(STRANGER)}`,
    method: 'GET',
  }, res2)
  const withoutAuthority = JSON.parse(res2.body)
  ok(withoutAuthority.code === 'AUTHORITY_DENIED' && !res2.body.includes('跑流水线'), '无关会话即使取得自己的票也拿不到岗位正文')
}

/* 2c. 写入口：宿主执行器不回话 ⇒ 504「没有结果」，文件一个字节都不动（V32 真实桌面「提交中」那一类） */
{
  const { mintTicket } = await import('../lib/adapters/dsh/desk-auth.js')
  const { createHash } = await import('node:crypto')
  const before = createHash('sha256').update(fs.readFileSync(workFile)).digest('hex')
  const hangCtx = {
    get(name) {
      if (name === 'agents') return { get: (id) => liveAgents.get(id) || null }
      if (name === 'tools') return { execute() { return new Promise(() => {}) } }
      return null
    },
  }
  const routeDeps = { ...deps, ctx: hangCtx, toolWaitMs: 40 }
  const ticket = mintTicket(routeDeps, { sessionId: OWNER })
  const route = deskRouteDefs(routeDeps).find((def) => def.path.endsWith('/desk/segment'))
  const body = JSON.stringify({
    ticket: ticket.ticket,
    postId: 'demo:p1',
    segment: 'shortTasks',
    text: '- 这一笔不该落盘',
    operationId: 'op-timeout-1',
    expectedFileSha: before,
    expectedSectionSha: '',
    sessionId: OWNER,
  })
  const req = {
    headers: { host: '127.0.0.1' },
    url: '/api/dsh-domain-bridge/desk/segment',
    method: 'POST',
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(body, 'utf8')
    },
  }
  const res = {
    status: 0,
    writeHead(status) { this.status = status },
    end(body2) { this.body = body2 },
  }
  const t0 = Date.now()
  await route.handler(req, res)
  const out = JSON.parse(res.body)
  ok(res.status === 504, `执行器不回话要回 504（实际 ${res.status}）`)
  ok(out.ok === false && out.code === 'TRUSTED_EXECUTOR_TIMEOUT', `拒绝码要说清是执行器超时（实际 ${out.code}）`)
  ok(out.wrote === null && /同一个操作号/.test(out.message), '超时文案要说明"可能已写/同号重试"，不能让人当没写')
  ok(Date.now() - t0 < 3000, '写入口也不许无限等执行器')
  const after = createHash('sha256').update(fs.readFileSync(workFile)).digest('hex')
  ok(before === after, '超时这一次不许落盘（文件摘要必须不变）')
}

/* 3. /desk/me：我的任职 + 概况 + 逐岗动作预判 */
{
  const me = buildDeskMe(ctx, deps, { sessionId: OWNER })
  ok(me.ok === true, 'me 应能读出来')
  ok(me.me.holdings.length === 1 && me.me.holdings[0].postId === 'demo:p1', '现任应看到自己持有的 p1')
  ok(me.me.holdings[0].revision === 3, '持有项要带版本')
  ok(me.me.authority.layer === 'domain', '权限面应按会话解析成 domain')
  ok(Array.isArray(me.posts) && me.posts.length === 4, '四个岗位都要列出来')
  ok(me.overview && Array.isArray(me.overview.posts), '概况复用 /state 投影（posts 数组）')
  const p1 = me.posts.find((row) => row.postId === 'demo:p1')
  ok(p1.actions.as === 'owner', 'p1 对现任应标 owner')
  ok(p1.actions.handoff.allowed === true, '现任自己的岗可以交出去')
  ok(p1.actions.duty.allowed === false, '现任不能改自己的职责（B1 D2：只能提建议）')
  ok(p1.actions.exit.allowed === true, '现任可以退出自己的任职')

  const stranger = buildDeskMe(ctx, deps, { sessionId: STRANGER })
  const p1s = stranger.posts.find((row) => row.postId === 'demo:p1')
  ok(p1s.actions.handoff.allowed === false, '无关会话不能换任')
  ok(p1s.actions.claim.allowed === false, '有主的岗不能认领')
  ok(p1s.actions.as === 'none', '无关会话的 as 应为 none')

  const noSession = buildDeskMe(ctx, deps, {})
  ok(noSession.ok === true && noSession.me.holdings.length === 0, '没有会话时仍能看概况（我的任职为空）')
  ok(noSession.sessionId === null, '没给会话就如实报 null')
  ok(!JSON.stringify(noSession).includes('跑流水线'), '概况与其中嵌入的 /state 投影只返回岗位元数据')
  ok(p1.note === '' && me.overview.posts.find((row) => row.postId === 'demo:p1').postNote === null, '概况保留字段形状并隐去职责正文')
}

/* 4. 空岗认领：普通岗可自领；体系主岗指向本机维护 */
{
  const spare = buildDeskMe(ctx, deps, { sessionId: STRANGER }).posts.find((row) => row.postId === 'demo:p2')
  ok(spare.actions.claim.allowed === true, '普通空岗应可自领')
  ok(spare.actions.claim.runIn.sessionId === STRANGER, '认领要在"要上岗的那条会话"里执行')
  ok(spare.actions.terminate.allowed === false, '无关会话不能终结')

  const systemVacant = buildDeskMe(ctx, deps, { sessionId: STRANGER }).posts.find((row) => row.postId === 'demo:system2')
  ok(systemVacant.actions.claim.allowed === false, '体系主岗不能自领（须本机维护）')
  ok(systemVacant.actions.claim.cli && systemVacant.actions.claim.cli.includes('recover-system-post'), '体系主岗要给出本机维护命令')
}

/* 5. 详情：复用 readPostContext 的权限口径 + 三个来源的读版本 */
{
  const detail = buildDeskPost(ctx, deps, { postId: 'demo:p1', sessionId: OWNER })
  ok(detail.ok === true, `现任应能读详情（${detail.code || ''}）`)
  ok(detail.segments.duty.text.includes('跑流水线'), '职责正文要给出（来源 posts.json#post.note）')
  ok(detail.segments.duty.version.sha256.length === 64, '职责要带内容摘要')
  ok(detail.segments.project.sections['项目共同目标'].text.includes('把样本跑通'), '项目共同目标要读到')
  ok(detail.segments.project.version.exists === true, 'PROJECT.md 的读版本要存在')
  ok(detail.segments.own.status === 'present', '岗位工作文件应读到')
  ok(detail.segments.own.longTerm.empty === false, '长期目标有正文（不是"暂无"）')
  ok(detail.segments.own.shortTasks.text.includes('写脚本'), '短期任务要读到')
  ok(detail.segments.own.version.sha256.length === 64, '岗位文件要带内容摘要')
  /* 2026-11-17 补证③：文件里真实存在的其它章节（如「验收标准」）必须能被界面看到，
     否则项目主写下的验收结论在页面上是不存在的。 */
  ok(detail.segments.own.others && detail.segments.own.others['验收标准'], '其它章节（验收标准）要随详情给出')
  ok(detail.segments.own.others['验收标准'].text.includes('待人工'), '章节正文要给全')
  ok(detail.editable.workFile === true, '现任可以维护自己的工作文件')
  ok(detail.editable.duty === false, '现任不能改职责')
  ok(detail.targets.workFile.sessionId === OWNER, '文件段该由现任维护')
  ok(detail.targets.projectGoals.kind === 'none' || detail.targets.projectGoals.sessionId !== OWNER, '项目目标不由现任维护')
  ok(detail.commands.handoffExisting.startsWith('/handoff demo:p1 --to'), '命令模板照抄命令语法')

  const sys = buildDeskPost(ctx, deps, { postId: 'demo:p1', sessionId: SYS })
  ok(sys.ok === true, '体系主应能读本项目的岗位正文')
  ok(sys.editable.duty === true, '体系主可以维护职责')
  ok(sys.targets.duty.sessionId === SYS, '职责由有权限的那条会话提交')

  const stranger = buildDeskPost(ctx, deps, { postId: 'demo:p1', sessionId: STRANGER })
  ok(stranger.ok === false && stranger.code === 'AUTHORITY_DENIED', '无关会话读正文必须被拒（与 board({postId}) 同一口径）')
  ok(!JSON.stringify(stranger).includes('跑流水线'), '被拒时不许泄漏正文')
}

/* 5b. 读取主体（2026-11-17 晚 V30 收口）：**只有活会话能作主体**；只有存档 ⇒ 退回 /context */
{
  const live = buildDeskPost(ctx, deps, { postId: 'demo:p1', sessionId: SYS })
  ok(live.ok === true, '活会话应能读')
  ok(live.subject && live.subject.live === true, '活会话绑定必须标 live=true')
  ok(/agents\.get/.test(live.subject.boundBy), `活会话的绑定来源要说清（实际 ${live.subject && live.subject.boundBy}）`)
  ok(live.readAt && live.readAt.revision === live.post.revision, '回执要带"按哪一版读的"')

  const archivedOnly = buildDeskPost(ctx, deps, { postId: 'demo:p1', sessionId: ARCHIVED })
  ok(archivedOnly.ok === false && archivedOnly.code === 'TRUSTED_CONTEXT_REQUIRED', '只有存档、没有活上下文 ⇒ 不读正文')
  ok(Array.isArray(archivedOnly.guidance) && archivedOnly.guidance.some((g) => g.includes('/context')), '要给 /context 指引')
  ok(!JSON.stringify(archivedOnly).includes('跑流水线'), '没有可信上下文时不许带出正文')

  const ghost = buildDeskPost(ctx, deps, { postId: 'demo:p1', sessionId: 'session-deadbeef-0000-0000-0000-000000000000' })
  ok(ghost.ok === false && ghost.code === 'SUBJECT_UNKNOWN', '两张表都没有的 id 必须直接拒')
  ok(!JSON.stringify(ghost).includes('跑流水线'), '主体不明时连正文的影子都不给')

  const missing = buildDeskPost(ctx, deps, { postId: 'demo:p1', sessionId: '' })
  ok(missing.ok === false && missing.code === 'SUBJECT_REQUIRED', '没给会话就不读（不猜默认主体）')
}

/* 5c. 可信执行上下文（V30 主路径）：读由宿主用 tools.execute 跑，主体来自 exec.agent */
{
  const calls = []
  const trustedCtx = {
    get(name) {
      if (name === 'agents') return { get: (id) => liveAgents.get(id) || null }
      if (name === 'tools') {
        return {
          async execute(input) {
            calls.push(input)
            const args = JSON.parse(input.calls[0].arguments)
            const inner = ctx.get('agents').get(input.agent.id)
            if (!inner) return { results: [{ value: { ok: false, code: 'AUTHORITY_DENIED', message: 'no agent' } }] }
            const context = readPostContext({ stateDir, postId: args.postId, actorSessionId: input.agent.id })
            return { results: [{ value: { ok: context.ok === true, code: context.code || null, message: context.message || null, detail: { context } } }] }
          },
        }
      }
      return null
    },
  }
  const okRead = await buildDeskPostTrusted(trustedCtx, deps, { postId: 'demo:p1', sessionId: OWNER })
  ok(okRead.ok === true, `可信上下文应能读到（实际 ${okRead.code || 'ok'}）`)
  ok(calls.length === 1 && calls[0].calls[0].name === 'board', '必须通过宿主 tools.execute 调 board')
  ok(calls[0].agent && calls[0].agent.id === OWNER, '交给宿主的执行主体必须是那条活 Agent')
  ok(/tools\.execute/.test(okRead.subject.boundBy), `绑定来源要写清走的是工具执行器（实际 ${okRead.subject.boundBy}）`)
  ok(okRead.subject.executedAs === OWNER, '回执要写清"以谁的身份执行"')

  const denied = await buildDeskPostTrusted(trustedCtx, deps, { postId: 'demo:p1', sessionId: STRANGER })
  ok(denied.ok === false && denied.code === 'AUTHORITY_DENIED', '无可信上下文的授权应被拒')
  ok(!JSON.stringify(denied).includes('跑流水线'), '被拒时不许带出正文')

  const offline = await buildDeskPostTrusted(trustedCtx, deps, { postId: 'demo:p1', sessionId: ARCHIVED })
  ok(offline.ok === false && offline.code === 'TRUSTED_CONTEXT_REQUIRED', '离线会话不进入工具执行')
  ok(calls.length === 2, '离线会话一次工具调用都不该发生')
}

/* 5d. 宿主执行器不回话：读与写都必须有上限（V32 真实桌面「提交中」就是这一类） */
{
  const hangCtx = {
    get(name) {
      if (name === 'agents') return { get: (id) => liveAgents.get(id) || null }
      if (name === 'tools') return { execute() { return new Promise(() => {}) } }
      return null
    },
  }
  const t0 = Date.now()
  const stalled = await buildDeskPostTrusted(hangCtx, deps, { postId: 'demo:p1', sessionId: OWNER, waitMs: 40 })
  ok(stalled.ok === false && stalled.code === 'TRUSTED_EXECUTOR_TIMEOUT', `执行器不回要如实回超时（实际 ${stalled.code}）`)
  ok(Date.now() - t0 < 3000, '上限必须真的生效（不许无限等执行器）')
  ok(!JSON.stringify(stalled).includes('跑流水线'), '超时回执不许带出正文')
}

/* 6. 读版本：文件一改，摘要就变（保存前发现别人改过） */
{
  const before = buildDeskPost(ctx, deps, { postId: 'demo:p1', sessionId: OWNER })
  // 只往「短期任务」这一节里加一行（不是追加到文件尾部：尾部的最后一节现在是「验收标准」）
  const text = fs.readFileSync(workFile, 'utf8').replace('- 写脚本', '- 写脚本\n- 别人加的待办')
  fs.writeFileSync(workFile, text, 'utf8')
  const after = buildDeskPost(ctx, deps, { postId: 'demo:p1', sessionId: OWNER })
  ok(before.segments.own.version.sha256 !== after.segments.own.version.sha256, '文件改动后摘要必须变')
  ok(
    before.segments.own.shortTasks.sha256 !== after.segments.own.shortTasks.sha256,
    '章节摘要也要跟着变（只改别的章节时这一段可以不变，但这一节改了就必须变）',
  )
  ok(
    before.segments.own.longTerm.sha256 === after.segments.own.longTerm.sha256,
    '别的章节摘要不许跟着变（只改这一节，就只这一节变）',
  )
  fs.writeFileSync(workFile, text.replace('- 写脚本\n- 别人加的待办', '- 写脚本'), 'utf8')
}

/* 7. 「材料缺失」与「明确暂无」必须分开 */
{
  const emptyFile = path.join(projectRoot, 'progress', `${progressFileStem('demo:p2')}.md`)
  fs.writeFileSync(emptyFile, ['---', 'post-id: demo:p2', '---', '', '## 本岗长期目标', '', '## 短期任务', ''].join('\n'), 'utf8')
  const vacant = buildDeskPost(ctx, deps, { postId: 'demo:p2', sessionId: SYS })
  ok(vacant.ok === true, '管理者应能读空岗正文')
  ok(vacant.segments.own.status === 'present' && vacant.segments.own.shortTasks.empty === true, '有文件但章节空 ⇒ 明确暂无')
  ok(vacant.post.state === 'vacant', '空岗如实报 vacant')
  fs.unlinkSync(emptyFile)
  const missing = buildDeskPost(ctx, deps, { postId: 'demo:p2', sessionId: SYS })
  ok(missing.segments.own.status === 'missing', '文件不在 ⇒ 材料缺失（不是"暂无任务"）')
  ok(
    (missing.gaps || []).some((gap) => String(gap.code || '').includes('missing') || String(gap.message || '').includes('还没建立')),
    '缺文件要进 gaps，界面才说得清为什么是空的',
  )
}

/* 8. 终结的岗：不再有正文，但动作预判要给出"为什么不行" */
{
  const book = JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
  book.posts['demo:p1'].terminatedAt = new Date().toISOString()
  book.posts['demo:p1'].ownerSessionId = null
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
  const dead = buildDeskPost(ctx, deps, { postId: 'demo:p1', sessionId: SYS })
  ok(dead.ok === false, '已终结的岗读不到正文')
  const me = buildDeskMe(ctx, deps, { sessionId: SYS })
  const row = me.posts.find((item) => item.postId === 'demo:p1')
  ok(row.terminated === true, '终结要如实投影')
  ok(row.actions.claim.allowed === false && /终结/.test(row.actions.claim.why), '终结的岗不能认领，理由要写清')
  book.posts['demo:p1'].terminatedAt = null
  book.posts['demo:p1'].ownerSessionId = OWNER
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
}

/* 9. 该去哪条会话：项目主优先、体系主兜底、体系主岗走本机维护 */
{
  const book = JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
  ok(managerSessionOf(book, book.posts['demo:p1']).sessionId === SYS, '本项目没有项目主时退到体系主')
  book.posts['demo:main'] = {
    postId: 'demo:main',
    name: 'main',
    project: 'demo',
    layer: 'project',
    revision: 1,
    ownerSessionId: OUTSIDER,
    note: '项目主',
    history: [],
  }
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
  const withMain = JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
  ok(projectMainOf(withMain, 'demo') === OUTSIDER, '项目主岗的现任要被认出来')
  ok(managerSessionOf(withMain, withMain.posts['demo:p1']).sessionId === OUTSIDER, '有项目主时优先项目主')
  ok(managerSessionOf(withMain, withMain.posts['demo:system']).kind === 'cli', '体系主岗的换任走本机维护')
  delete book.posts['demo:main']
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
}

/* 10. 页面：包内 space/desk.html 能发出去；注册函数拿不到 webServer 时安静退化 */
{
  const defs = deskRouteDefs(deps)
  const page = defs.find((def) => def.path.endsWith('/desk'))
  const calls = []
  await page.handler(
    { headers: { host: '127.0.0.1:9999' }, method: 'GET', url: '/api/dsh-domain-bridge/desk' },
    { writeHead(status, headers) { calls.push({ status, headers }) }, end(body) { calls.push({ body }) } },
  )
  const head = calls.find((call) => call.status === 200)
  ok(head && String(head.headers['content-type']).startsWith('text/html'), '页面要以 text/html 发')
  const html = String(calls.find((call) => call.body).body)
  ok(html.includes('岗位台'), '发出去的是岗位台页面')
  ok(html.includes('/api/dsh-domain-bridge'), '页面自己要带数据面地址')
  ok(html.includes('dsh-post-desk'), '页面要带与客户端的协议标记')
  const dispose = registerDeskRoutes({ get() { return null } }, deps)
  ok(typeof dispose === 'function', '拿不到 webServer 也要返回一个可调用的 disposer')
  dispose()
}

/* 11. 命令模板：界面照抄命令语法；**读到的修订要出现在命令里**（补证②） */
{
  const lines = commandLines('demo:p1', 7)
  ok(lines.claim === '/claim demo:p1 --expected-revision 7 --operation-id <本次操作号>', `claim 模板要带读到的版本与操作号（实际 ${lines.claim}）`)
  ok(lines.context === '/context demo:p1', 'context 是只读，不带版本')
  ok(lines.handoffNew.includes('--to new') && lines.handoffNew.includes('--expected-revision 7'), '新建换任模板同时带 --to new 与版本')
  ok(lines.handoffNew.includes('--operation-id'), '换任模板要带操作号（重试沿用）')
  ok(lines.duty.includes('--note') && lines.duty.includes('--expected-revision 7'), '职责模板要带版本')
  ok(lines.terminate.includes('--expected-revision 7'), '终结模板要带版本')
  ok(lines.recoverSystem.startsWith('post-owner recover-system-post'), '本机维护模板要指到 CLI')
  const noRev = commandLines('demo:p1')
  ok(noRev.claim.includes('<读到的版本>'), '不知道版本时模板给占位符，不编一个数字')
}

/* 12. 动作预判：交接窗口挡住认领与换任（照原语既有前置，不自己放宽） */
{
  const book = JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
  const post = { ...book.posts['demo:p1'], ownerSessionId: null, pendingHandoff: { to: OUTSIDER, expiresAt: new Date(Date.now() + 300000).toISOString() } }
  const acts = actionsFor(book, post, STRANGER)
  ok(acts.claim.allowed === false && /交接/.test(acts.claim.why), '有进行中的交接时不许认领')
}

console.log(`desk.test: 用例 ${passed} · 通过 ${passed}`)
if (previousHome === undefined) delete process.env.DSH_HOME
else process.env.DSH_HOME = previousHome
