/**
 * 通信核心 · 本机 loopback HTTP 服务（契约 §17-Q10：只绑回环 + 适配器实例令牌）
 *
 * 安全边界（刻意做窄）：
 *   · 只监听 127.0.0.1 / localhost / ::1，拒绝任何外网地址；
 *   · 令牌只从 `Authorization: Bearer` 头读取，恒定时间比较；令牌不进 URL、不进日志、不进错误体；
 *   · `/health` 不需要令牌（只暴露服务名/版本/账本可读性，不含消息正文与身份）；
 *   · POST 体上限 1 MB；解析失败/超限按 4xx 返回，不做“尽力解析”。
 */

import { createHash, timingSafeEqual } from 'node:crypto'
import http from 'node:http'

import { LOCAL_ACTOR_ID } from '../core/posts.js'
import { errorBody, fail, isCommError } from './errors.js'
import { readLedger } from './ledger.js'

export const LOOPBACK_HOSTS = ['127.0.0.1', 'localhost', '::1']
export const MAX_BODY_BYTES = 1_000_000

function tokenDigest(token) {
  return createHash('sha256').update(String(token)).digest()
}

function bearerMatches(request, expected) {
  const match = /^Bearer\s+(.+)$/i.exec(String(request.headers.authorization || '').trim())
  return Boolean(match && timingSafeEqual(tokenDigest(match[1].trim()), expected))
}

// Only the local desktop backend holds this credential. The workspace owner is a host identity.
export function createLocalOwnerAuthorizer({ stateDir, gatewayToken, adapterToken } = {}) {
  const credential = String(gatewayToken ?? '').trim()
  if (!stateDir || !credential) throw new Error('用户网关需要岗位账本目录和独立令牌')
  if (credential === String(adapterToken ?? '').trim()) throw new Error('用户网关不能复用适配器令牌')
  const expected = tokenDigest(credential)
  return (request) => {
    if (!bearerMatches(request, expected)) return null
    let posts
    try {
      posts = readLedger(stateDir).posts
    } catch {
      fail('ledger-unreadable', 503, '无法从岗位账本确认用户的项目范围')
    }
    const projects = [...new Set(posts.filter((post) => post.layer !== 'system' && post.project).map((post) => post.project))]
    return { actorId: LOCAL_ACTOR_ID, projects, manageProjects: projects, system: true, manageSystem: true, manageGlobal: true, workspace: true }
  }
}

function sendJson(response, status, body) {
  const text = JSON.stringify(body)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(text)
}

function readBody(request) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    request.on('data', (chunk) => {
      if (size > MAX_BODY_BYTES) return
      size += chunk.length
      if (size > MAX_BODY_BYTES) {
        chunks.length = 0
        reject(Object.assign(new Error('body-too-large'), { status: 413, reason: 'body-too-large' }))
        return
      }
      chunks.push(chunk)
    })
    request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    request.on('error', (error) => reject(Object.assign(error, { status: 400, reason: 'body-read-failed' })))
  })
}

export async function readJsonBody(request) {
  try {
    const raw = await readBody(request)
    return raw ? JSON.parse(raw) : {}
  } catch (error) {
    fail(error.reason || 'invalid-json', error.status || 400, '请求体不是合法 JSON（或超过 1 MB）')
  }
}

export const USER_API_PREFIX = '/api/v1'
export const USER_MESSAGES_PATH = `${USER_API_PREFIX}/messages`
const USER_EVENTS_PATH = `${USER_API_PREFIX}/events`
const USER_RUNTIME_PATH = `${USER_API_PREFIX}/runtime`
const USER_REQUESTS_PATH = `${USER_API_PREFIX}/requests`
const USER_APPROVALS_PATH = `${USER_API_PREFIX}/approvals`
const USER_POST_HOOKS_PATH = `${USER_API_PREFIX}/post-hooks`
const USER_MANAGEMENT_PATH = `${USER_API_PREFIX}/management`

export function userMessageEndpoint(pathname) {
  if (pathname === USER_MESSAGES_PATH) return { action: 'list', methods: ['GET'] }
  if (pathname === `${USER_MESSAGES_PATH}/send-confirmation`) return { action: 'settings', methods: ['GET', 'POST'] }
  if (!pathname.startsWith(`${USER_MESSAGES_PATH}/`)) return null
  const match = /^([A-Za-z0-9_-]{1,200})(?:\/(delivery|events|pause|resume|edit|cancel|archive|draft|confirm-send|reject-send))?$/.exec(pathname.slice(USER_MESSAGES_PATH.length + 1))
  if (!match) return null
  const [, messageId, action = 'detail'] = match
  const methods = action === 'draft' ? ['GET', 'POST'] : ['detail', 'delivery', 'events'].includes(action) ? ['GET'] : ['POST']
  if (action === 'events') return { messageId, action: 'message-events', methods }
  return { messageId, action, methods }
}

export function userGatewayEndpoint(pathname) {
  if (pathname === USER_POST_HOOKS_PATH) return { action: 'post-hooks', methods: ['GET'] }
  if (pathname === USER_RUNTIME_PATH) return { action: 'runtime', methods: ['GET'] }
  if (pathname === `${USER_API_PREFIX}/activity`) return { action: 'activity', methods: ['GET'] }
  if (pathname === `${USER_API_PREFIX}/settings/approval`) return { action: 'approval-settings', methods: ['GET', 'POST'] }
  if (pathname === `${USER_API_PREFIX}/settings/topology`) return { action: 'topology', methods: ['GET', 'POST'] }
  if (pathname === `${USER_API_PREFIX}/settings/event-delivery`) return { action: 'event-delivery-settings', methods: ['GET', 'POST'] }
  if (pathname === `${USER_API_PREFIX}/settings/post-links`) return { action: 'post-links', methods: ['GET', 'POST'] }
  if (pathname === USER_REQUESTS_PATH) return { action: 'requests', methods: ['GET'] }
  if (pathname === USER_APPROVALS_PATH) return { action: 'approvals', methods: ['GET'] }
  if (pathname.startsWith(`${USER_MANAGEMENT_PATH}/`)) {
    const match = /^(hooks|disclosures|task-waits|artifacts)(?:\/([A-Za-z0-9_-]{1,200})(\/revoke)?)?$/.exec(pathname.slice(USER_MANAGEMENT_PATH.length + 1))
    if (!match) return null
    const [, resource, id, revoke] = match
    const writable = ['hooks', 'disclosures'].includes(resource)
    if (revoke && !writable) return null
    return { resource, id, action: revoke ? 'revoke-managed' : 'management',
      methods: revoke ? ['POST'] : !id && writable ? ['GET', 'POST'] : ['GET'] }
  }
  if (pathname.startsWith(`${USER_APPROVALS_PATH}/`)) {
    const match = /^(req_[a-f0-9]{24})(\/decision)?$/.exec(pathname.slice(USER_APPROVALS_PATH.length + 1))
    if (!match) return null
    const [, requestId, decision] = match
    return { requestId, action: decision ? 'decide-approval' : 'approval', methods: [decision ? 'POST' : 'GET'] }
  }
  if (pathname.startsWith(`${USER_REQUESTS_PATH}/`)) {
    const match = /^(req_[a-f0-9]{24})(\/answer)?$/.exec(pathname.slice(USER_REQUESTS_PATH.length + 1))
    if (!match) return null
    const [, requestId, answer] = match
    return { action: answer ? 'answer-request' : 'request', requestId, methods: answer ? ['POST'] : ['GET'] }
  }
  if (pathname === USER_EVENTS_PATH) return { action: 'events', methods: ['GET'] }
  if (pathname.startsWith(`${USER_EVENTS_PATH}/`)) {
    const match = /^(evt_[a-f0-9]{24})(?:\/(relations|notifications|archive))?$/.exec(pathname.slice(USER_EVENTS_PATH.length + 1))
    if (!match) return null
    const [, eventId, view] = match
    const action = view === 'archive' ? 'archive-event' : 'event'
    return { action, eventId, view, methods: [view === 'archive' ? 'POST' : 'GET'] }
  }
  return userMessageEndpoint(pathname)
}

function routeUserEvent(endpoint, query, service, grants) {
  const scope = { layer: query.get('layer'), project: query.get('project') }
  const limit = query.has('limit') ? Number(query.get('limit')) : undefined
  const before = query.get('before') ?? undefined
  if (endpoint.action === 'events') {
    const dispatched = query.get('dispatched')
    if (dispatched !== null && dispatched !== 'true' && dispatched !== 'false') fail('invalid-event-filter', 400)
    const input = { scope, date: query.get('date'), limit, before, eventType: query.get('eventType'),
      postId: query.get('postId'), dispatched: dispatched === null ? undefined : dispatched === 'true' }
    const category = query.get('category') ?? 'work'
    if (category === 'post') return service.queryPostEvents(input, grants)
    if (category === 'work') return service.queryWorkEventFeed(input, grants)
    fail('invalid-event-category', 400, '请选择 post 或 work')
  }
  const input = { scope, eventId: endpoint.eventId }
  if (endpoint.view === 'relations') return service.queryWorkEventRelations(input, grants)
  if (endpoint.view === 'notifications') return service.queryWorkEventNotifications({ ...input, limit, before }, grants)
  return service.getWorkEvent(input, grants)
}

async function routeUserRequest({ request, url, service, authorizeUser }) {
  if (typeof authorizeUser !== 'function') fail('not-found', 404, '用户端接口未启用')
  const grants = await authorizeUser(request)
  if (!grants || typeof grants !== 'object' || Array.isArray(grants)) {
    fail('user-auth-required', 401, '需要经过用户网关验证身份')
  }

  const endpoint = userGatewayEndpoint(url.pathname)
  if (!endpoint) fail('not-found', 404, '用户端接口不存在')
  if (!endpoint.methods.includes(request.method)) fail('method-not-allowed', 405, '接口不支持该请求方法')
  const { action, messageId } = endpoint
  const query = url.searchParams
  if (action === 'post-hooks') return service.queryPostHooks({ postId: query.get('postId') }, grants)
  if (action === 'runtime') return service.getRuntime({}, grants)
  if (action === 'activity') return service.queryActivity({
    scope: { layer: query.get('layer'), project: query.get('project') }, after: query.get('after'),
    limit: query.has('limit') ? Number(query.get('limit')) : undefined,
  }, grants)
  if (action === 'events' || action === 'event') return routeUserEvent(endpoint, query, service, grants)
  if (action === 'requests') return service.queryUserRequests({
    project: query.get('project'), limit: query.has('limit') ? Number(query.get('limit')) : undefined,
  }, grants)
  if (action === 'request') return service.getUserRequest({ requestId: endpoint.requestId }, grants)
  if (action === 'approvals') return service.queryUserApprovals({
    layer: query.get('layer'), project: query.get('project'), state: query.get('state'), after: query.get('after'),
    limit: query.has('limit') ? Number(query.get('limit')) : undefined,
  }, grants)
  if (action === 'approval') return service.getUserApproval({ requestId: endpoint.requestId }, grants)
  if (action === 'message-events') return service.queryMessageWorkEvents({
    messageId, before: query.get('before'), limit: query.has('limit') ? Number(query.get('limit')) : undefined,
  }, grants)
  if (action === 'management' && request.method === 'GET') return service.queryManagement({
    resource: endpoint.resource, id: endpoint.id, scope: { layer: query.get('layer'), project: query.get('project') },
    before: query.get('before'), limit: query.has('limit') ? Number(query.get('limit')) : undefined,
  }, grants)
  if (action === 'list') {
    const scope = { layer: query.get('layer'), project: query.get('project') }
    const input = { scope }
    for (const key of ['before', 'fromPostId', 'fromSessionId', 'toPostId', 'toSessionId', 'state', 'deliveryState', 'intent', 'postId', 'sessionId', 'receipt']) {
      if (query.has(key)) input[key] = query.get(key)
    }
    if (query.has('includeDrafts')) {
      const value = query.get('includeDrafts')
      if (value !== 'true' && value !== 'false') fail('invalid-message-filter', 400, 'includeDrafts 只能为 true 或 false')
      input.includeDrafts = value === 'true'
    }
    if (query.has('limit')) input.limit = Number(query.get('limit'))
    return service.queryMessages(input, grants)
  }

  if (request.method === 'GET') {
    if (action === 'approval-settings') return service.getApprovalSettings({ project: query.get('project') }, grants)
    if (action === 'topology') return service.getTopologySettings({ level: query.get('level'), project: query.get('project') }, grants)
    if (action === 'event-delivery-settings') return service.getProjectEventDeliveryDefaults({ project: query.get('project') }, grants)
    if (action === 'post-links') return service.queryProjectPostLinks({ project: query.get('project') }, grants)
    if (action === 'settings') return service.getSendConfirmationSettings({
      level: query.get('level'), project: query.get('project') ?? undefined, sessionId: query.get('sessionId') ?? undefined,
    }, grants)
    if (action === 'draft') return service.getSendDraft({ messageId }, grants)
    if (action === 'delivery') return service.queryMessageDelivery({ messageId }, grants)
    return service.getMessage({ messageId }, grants)
  }

  const body = await readJsonBody(request)
  if (!body || typeof body !== 'object' || Array.isArray(body)) fail('invalid-json', 400, '操作需要 JSON 对象')
  const { expectedRevision, operationId, reason, text, level, project, sessionId, mode } = body
  switch (action) {
    case 'answer-request': return service.answerUserRequest({ requestId: endpoint.requestId, operationId, answer: body.answer }, grants)
    case 'decide-approval': return service.decideUserApproval({
      requestId: endpoint.requestId, operationId, decision: body.decision, answer: body.answer,
    }, grants)
    case 'management': return endpoint.resource === 'hooks'
      ? service.createUserHook({ operationId, targetPostId: body.targetPostId, scope: body.scope, match: body.match,
        grant: body.grant, policy: body.policy, disclosureId: body.disclosureId }, grants)
      : service.createUserDisclosure({ operationId, eventId: body.eventId, fields: body.fields }, grants)
    case 'revoke-managed': return endpoint.resource === 'hooks'
      ? service.revokeUserHook({ operationId, hookId: endpoint.id }, grants)
      : service.revokeUserDisclosure({ operationId, disclosureId: endpoint.id }, grants)
    case 'archive-event': return service.archiveWorkEvent({
      eventId: endpoint.eventId, scope: { layer: query.get('layer'), project: query.get('project') },
      operationId, confirmed: body.confirmed,
    }, grants)
    case 'approval-settings': return service.setApprovalSettings({ project, questions: body.questions, sandbox: body.sandbox, expectedRevision }, grants)
    case 'topology': return service.setTopologySettings({ level, project, mode, expectedRevision }, grants)
    case 'event-delivery-settings': return service.setProjectEventDeliveryDefaults({ project, policy: body.policy }, grants)
    case 'post-links': return service.setProjectPostLink({ project, operationId, postIds: body.postIds, enabled: body.enabled }, grants)
    case 'settings': return service.setSendConfirmationSettings({ level, project, sessionId, mode }, grants)
    case 'draft': return service.editSendDraft({ ...body, messageId }, grants)
    case 'confirm-send': return service.confirmSendDraft({ ...body, messageId }, grants)
    case 'reject-send': return service.rejectSendDraft({ ...body, messageId }, grants)
    case 'pause': return service.pauseMessageDelivery({ messageId, expectedRevision, operationId, reason }, grants)
    case 'resume': return service.resumeMessageDelivery({ messageId, expectedRevision, operationId, reason }, grants)
    case 'edit': return service.editMessageDelivery({ messageId, expectedRevision, operationId, reason, text }, grants)
    case 'cancel': return service.cancelMessageDelivery({ messageId, expectedRevision, operationId, reason }, grants)
    case 'archive': return service.archiveMessageHistory({ messageId, expectedRevision, operationId, reason }, grants)
    default: fail('not-found', 404, '用户端消息接口不存在')
  }
}

/**
 * @param {object} options
 * @param {object} options.service         createCommunicationService 的返回值
 * @param {string} options.token           实例令牌（必须显式给；不提供“无令牌模式”）
 * @param {(request: import('node:http').IncomingMessage) => object|null|Promise<object|null>} [options.authorizeUser]
 *   由可信宿主验证用户并返回授权。缺省关闭 `/api/v1/messages*`。
 * @param {string} [options.host]
 * @param {number} [options.port]          0 = 让系统分配
 * @param {(message:string)=>void} [options.warn]
 * @param {(message:string)=>void} [options.log]
 */
export function createCommunicationServer({
  service,
  token,
  authorizeUser,
  host = '127.0.0.1',
  port = 0,
  warn = () => {},
  log = () => {},
} = {}) {
  if (!service || typeof service.handle !== 'function') throw new Error('communication server needs a service')
  if (!token || !String(token).trim()) throw new Error('communication server needs an instance token (no unauthenticated mode)')
  if (!LOOPBACK_HOSTS.includes(host)) throw new Error(`communication server only binds loopback (收到 ${host})`)
  const expected = tokenDigest(token)

  const server = http.createServer((request, response) => {
    void route(request, response)
  })

  async function route(request, response) {
    try {
      const url = new URL(request.url || '/', 'http://127.0.0.1')
      if (request.method === 'GET' && url.pathname === '/health') {
        sendJson(response, 200, service.health())
        return
      }
      if (url.pathname.startsWith(`${USER_API_PREFIX}/`)) {
        sendJson(response, 200, await routeUserRequest({ request, url, service, authorizeUser }))
        return
      }
      if (request.method !== 'POST') {
        sendJson(response, 405, {
          ok: false,
          reason: 'method-not-allowed',
          code: 'method-not-allowed',
          status: 405,
          message: '只接受 POST /v1/<逻辑操作> 与 GET /health',
          zeroWrite: true,
        })
        return
      }
      if (!url.pathname.startsWith('/v1/')) {
        sendJson(response, 404, { ok: false, reason: 'not-found', code: 'not-found', status: 404, zeroWrite: true })
        return
      }
      if (!bearerMatches(request, expected)) {
        sendJson(response, 401, {
          ok: false,
          reason: 'unauthorized',
          code: 'unauthorized',
          status: 401,
          message: '缺少或错误的实例令牌',
          zeroWrite: true,
        })
        return
      }
      let operation
      try { operation = decodeURIComponent(url.pathname.slice('/v1/'.length)) } catch {
        fail('invalid-operation-path', 400, '操作路径编码无效')
      }
      const body = await readJsonBody(request)
      const result = await service.handle(operation, body)
      sendJson(response, 200, result)
    } catch (error) {
      if (isCommError(error)) {
        if (error.status >= 500) warn(`通信服务 ${request.url} 失败：${error.reason}`)
        sendJson(response, error.status || 400, errorBody(error))
        return
      }
      warn(`通信服务 ${request.url} 未预期错误：${error?.message || error}`)
      sendJson(response, 500, errorBody(error))
    }
  }

  return {
    server,
    host,
    port,

    listen() {
      return new Promise((resolve, reject) => {
        const onError = (error) => {
          server.off('listening', onListening)
          reject(error)
        }
        const onListening = () => {
          server.off('error', onError)
          const address = server.address()
          const boundPort = typeof address === 'object' && address ? address.port : port
          const base = `http://${host === '::1' ? '[::1]' : host}:${boundPort}`
          log(`通信服务已监听 ${base}`)
          resolve({ url: base, host, port: boundPort })
        }
        server.once('error', onError)
        server.once('listening', onListening)
        server.listen(port, host)
      })
    },

    close() {
      return new Promise((resolve) => {
        if (!server.listening) {
          resolve()
          return
        }
        server.close(() => resolve())
      })
    },
  }
}
