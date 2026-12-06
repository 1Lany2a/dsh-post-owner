/**
 * DSH 通信适配器 · 可注入 transport（首轮：loopback JSON POST）。
 *
 * 契约（见 README.md）：
 *   `post(operation, body) -> result`，`operation` 是逻辑操作名
 *   （`adapter.register` / `message.send` / …），路径统一 `/v1/<operation>`。
 *
 * 设计要点：
 *   · **只绑回环**：endpoint 不是 `127.0.0.1` / `localhost` / `[::1]` 时直接拒绝，避免误连外网；
 *   · **token 只进请求头**，不进 URL、不进日志、不进错误消息；
 *   · 网络/HTTP/业务失败一律抛 `CommunicationTransportError`，由调用方转成诚实回执；
 *   · 不做重试——投递语义是“至少一次”，重试属于服务端租约/对账，不属于盲重发。
 */

import { randomUUID } from 'node:crypto'

export class CommunicationTransportError extends Error {
  constructor(code, message, { status = 0, details = null, cause = null } = {}) {
    super(message || code)
    this.name = 'CommunicationTransportError'
    this.code = String(code || 'transport-error')
    this.status = status
    this.details = details
    if (cause) this.cause = cause
  }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/** 校验并规范化 endpoint；非回环地址一律拒绝。 */
export function normalizeEndpoint(raw) {
  const text = String(raw ?? '').trim()
  if (!text) throw new CommunicationTransportError('endpoint-missing', '通信服务 endpoint 未配置')
  let url
  try {
    url = new URL(text)
  } catch (error) {
    throw new CommunicationTransportError('endpoint-invalid', '通信服务 endpoint 不是合法 URL', { cause: error })
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new CommunicationTransportError('endpoint-invalid', '通信服务 endpoint 必须是 http(s)')
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw new CommunicationTransportError('endpoint-not-loopback', `通信服务只允许回环地址（收到 ${url.hostname}）`)
  }
  if (url.username || url.password) {
    throw new CommunicationTransportError('endpoint-invalid', 'endpoint 不允许带用户名/口令')
  }
  const pathname = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${pathname}`
}

/** 默认 fetch 实现（宿主 Node 24 自带；测试可注入）。 */
export function defaultFetch(...args) {
  if (typeof globalThis.fetch !== 'function') throw new CommunicationTransportError('fetch-unavailable', '当前运行时没有 fetch')
  return globalThis.fetch(...args)
}

/**
 * @param {object} options
 * @param {string} options.endpoint  形如 `http://127.0.0.1:17890`
 * @param {string} [options.token]   实例令牌（只放 Authorization 头）
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.timeoutMs]
 * @param {string} [options.instance]
 */
export function createHttpTransport({ endpoint, token = '', fetchImpl = defaultFetch, timeoutMs = 10_000, instance = '' } = {}) {
  const base = normalizeEndpoint(endpoint)
  const auth = String(token ?? '')
  const limit = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : 10_000

  async function post(operation, body) {
    const op = String(operation ?? '').trim()
    if (!op) throw new CommunicationTransportError('operation-missing', '缺少逻辑操作名')
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('transport-timeout')), limit)
    let response
    try {
      const headers = { 'content-type': 'application/json', accept: 'application/json' }
      // 令牌只进头；诊断用实例名可以进头，但不带任何秘密。
      if (auth) headers.authorization = `Bearer ${auth}`
      if (instance) headers['x-dsh-communication-instance'] = String(instance)
      response = await fetchImpl(`${base}/v1/${encodeURIComponent(op)}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(body ?? {}),
        signal: controller.signal,
      })
    } catch (error) {
      if (controller.signal.aborted) throw new CommunicationTransportError('transport-timeout', `通信服务超时（${op}）`, { cause: error })
      throw new CommunicationTransportError('transport-error', `通信服务不可达（${op}）`, { cause: error })
    } finally {
      clearTimeout(timer)
    }

    const raw = await readJson(response)
    if (!response.ok) {
      const code = raw && typeof raw === 'object' ? raw.reason || raw.code || `http-${response.status}` : `http-${response.status}`
      throw new CommunicationTransportError(code, `通信服务拒绝（${op}，HTTP ${response.status}）`, {
        status: response.status,
        details: raw && typeof raw === 'object' ? raw : null,
      })
    }
    if (raw && typeof raw === 'object' && raw.ok === false) {
      throw new CommunicationTransportError(raw.reason || 'operation-failed', `通信服务未完成（${op}）`, {
        status: response.status,
        details: raw,
      })
    }
    return raw && typeof raw === 'object' ? raw : {}
  }

  return { endpoint: base, post }
}

async function readJson(response) {
  try {
    const text = await response.text()
    if (!text) return {}
    return JSON.parse(text)
  } catch {
    return {}
  }
}

/** 传输层之外的请求标识（不是幂等键；幂等键是 operationId）。 */
export function requestId() {
  return `req-${randomUUID()}`
}
