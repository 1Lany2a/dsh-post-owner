import { errorBody, isCommError } from '../../../communication/errors.js'
import { readJsonBody, userGatewayEndpoint, USER_API_PREFIX } from '../../../communication/server.js'
import { hostOwnerAdmission } from '../desk-auth.js'
import { guardWrite, localOnly, writeJson } from '../menu.js'
import { normalizeEndpoint } from './transport.js'

export const DESKTOP_COMMUNICATION_PATH = '/api/dsh-domain-bridge/communication/v1'
export const DESKTOP_MESSAGES_PATH = `${DESKTOP_COMMUNICATION_PATH}/messages`

export function registerCommunicationUserRoutes(ctx, raw, { env = process.env, fetchImpl = globalThis.fetch } = {}) {
  const tokenEnv = String(raw?.userGatewayTokenEnv ?? '').trim()
  if (raw?.enabled === false || !tokenEnv) return () => {}

  const endpoint = normalizeEndpoint(raw.endpoint)
  const credential = String(env[tokenEnv] ?? '').trim()
  if (!credential) throw new Error('通信用户网关的环境变量未设置')
  const adapterTokenEnv = String(raw.tokenEnv ?? '').trim() || 'DSH_COMM_TOKEN'
  if (credential === String(env[adapterTokenEnv] ?? '').trim()) {
    throw new Error('通信用户网关不能复用适配器令牌')
  }
  const server = ctx.get('webServer')

  async function handler(req, res, peer) {
    if (!localOnly(req)) return writeJson(res, 403, { ok: false, reason: 'local-only' })
    const admission = hostOwnerAdmission(ctx, req, peer)
    if (!admission.ok) return writeJson(res, admission.status, { ok: false, reason: 'host-owner-required' })

    let url
    try {
      url = new URL(req.url || '/', 'http://127.0.0.1')
    } catch {
      return writeJson(res, 400, { ok: false, reason: 'invalid-url' })
    }
    const suffix = url.pathname.slice(DESKTOP_COMMUNICATION_PATH.length)
    const upstreamPath = `${USER_API_PREFIX}${suffix}`
    const endpointRoute = userGatewayEndpoint(upstreamPath)
    if (!url.pathname.startsWith(`${DESKTOP_COMMUNICATION_PATH}/`) || !endpointRoute) {
      return writeJson(res, 404, { ok: false, reason: 'not-found' })
    }
    if (!endpointRoute.methods.includes(req.method)) return writeJson(res, 405, { ok: false, reason: 'method-not-allowed' })
    const isWrite = req.method === 'POST'
    if (isWrite && !guardWrite(req, res)) return

    try {
      const body = isWrite ? JSON.stringify(await readJsonBody(req)) : undefined
      const response = await fetchImpl(`${endpoint}${upstreamPath}${url.search}`, {
        method: req.method,
        headers: { authorization: `Bearer ${credential}`, accept: 'application/json', 'content-type': 'application/json' },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(10_000),
      })
      const result = await response.json()
      if (response.status === 401) return writeJson(res, 502, { ok: false, reason: 'communication-gateway-unavailable' })
      return writeJson(res, response.status, result)
    } catch (error) {
      if (isCommError(error)) return writeJson(res, error.status, errorBody(error))
      return writeJson(res, 502, { ok: false, reason: 'communication-gateway-unavailable' })
    }
  }

  return server.register({ kind: 'prefix', path: DESKTOP_COMMUNICATION_PATH, handler })
}
