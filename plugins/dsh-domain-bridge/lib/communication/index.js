/**
 * 通信核心 · 对外入口（供 p9 适配器、独立服务进程与测试共用）
 *
 * Agent 操作由逻辑分发表提供，用户侧消息与事件操作通过独立的授权接口提供。
 */

export {
  CORE_VERSION,
  DEFAULT_INSTANCE_ACTIVE_MS,
  DEFAULT_LEASE_MS,
  DEFAULT_RETRY_MS,
  DEFAULT_REQUEST_TTL_MS,
  FINISH_STATES,
  INTENTS,
  MAX_TEXT,
  POLICIES,
  REPORT_STATES,
  openCommunicationStore,
} from './store.js'
export { OPERATIONS, OPERATION_NAMES, createCommunicationService } from './service.js'
export { LOOPBACK_HOSTS, MAX_BODY_BYTES, createCommunicationServer, createLocalOwnerAuthorizer } from './server.js'
export { CommError, errorBody, isCommError } from './errors.js'
export { accessOf, addressOf, authorizeTarget, canMessage, DEFAULT_TOPOLOGY, identityArgumentsOf, normalizeActor, senderPostOf, TOPOLOGIES } from './access.js'
export { readLedger, sessionContextOf, tenureOf } from './ledger.js'
