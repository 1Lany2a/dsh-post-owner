/**
 * 通信核心 · 逻辑操作分发
 *
 * 这一层只做三件事：把 `/v1/<逻辑操作>` 映射到 store 方法、统一校验 Actor 信封、把错误翻译成稳定回执。
 * 业务裁决不在这里——它们在 store / access。
 */

import { normalizeActor } from './access.js'
import { CommError, fail } from './errors.js'

/** 适配器逻辑操作表，`path = /v1/<operation>`。 */
export const OPERATIONS = Object.freeze({
  'adapter.acquire': (store, actor, body) => store.acquireInstance(actor, body),
  'adapter.release': (store, actor) => store.releaseInstance(actor),
  'adapter.register': (store, actor, body) => store.register(actor, body),
  'adapter.unregister': (store, actor, body) => store.unregister(actor, body),
  'message.send': (store, actor, body) => store.send(actor, body),
  'message.directory': (store, actor, body) => store.directory(actor, body),
  'message.list': (store, actor, body) => store.list(actor, body),
  'message.ack': (store, actor, body) => store.acknowledge(actor, body),
  'post-link.list': (store, actor, body) => store.postLinkList(actor, body),
  'post-link.set': (store, actor, body) => store.postLinkSet(actor, body),
  'event.publish': (store, actor, body) => store.publishWorkEvent(actor, body),
  'artifact.register': (store, actor, body) => store.registerArtifact(actor, body),
  'artifact.ready': (store, actor, body) => store.markArtifactReady(actor, body),
  'artifact.get': (store, actor, body) => store.getArtifact(actor, body),
  'task.wait': (store, actor, body) => store.waitForTask(actor, body),
  'task.clear-wait': (store, actor, body) => store.clearTaskWait(actor, body),
  'task.get': (store, actor, body) => store.getTask(actor, body),
  'task.verify': (store, actor, body) => store.verifyTask(actor, body),
  'event.disclose': (store, actor, body) => store.discloseWorkEvent(actor, body),
  'event.disclosure.revoke': (store, actor, body) => store.revokeWorkEventDisclosure(actor, body),
  'hook.create': (store, actor, body) => store.createHook(actor, body),
  'hook.forward': (store, actor, body) => store.forwardDisclosure(actor, body),
  'hook.revoke': (store, actor, body) => store.revokeHook(actor, body),
  'request.open': (store, actor, body) => store.openRequest(actor, body),
  'request.list': (store, actor, body) => store.listRequests(actor, body),
  'request.answer': (store, actor, body) => store.answerRequest(actor, body),
  'request.get': (store, actor, body) => store.getRequest(actor, body),
  'request.cancel': (store, actor, body) => store.cancelRequest(actor, body),
  'approval.settings': (store, actor) => store.resolveApprovalSettings(actor),
  'approval.open': (store, actor, body) => store.openApproval(actor, body),
  'approval.list': (store, actor, body) => store.listApprovals(actor, body),
  'approval.decide': (store, actor, body) => store.decideApproval(actor, body),
  'approval.get': (store, actor, body) => store.getApprovalForHost(actor, body),
  'approval.consume': (store, actor, body) => store.consumeApproval(actor, body),
  'delivery.claim': (store, actor, body) => store.claim(actor, body),
  'delivery.start': (store, actor, body) => store.start(actor, body),
  'delivery.finish': (store, actor, body) => store.finish(actor, body),
  'delivery.report': (store, actor, body) => store.report(actor, body),
  'delivery.reconcile': (store, actor, body) => store.reconcile(actor, body),
})

export const OPERATION_NAMES = Object.freeze(Object.keys(OPERATIONS))

/**
 * @param {object} options
 * @param {ReturnType<import('./store.js').openCommunicationStore>} options.store
 * @param {(message:string)=>void} [options.warn]
 */
export function createCommunicationService({ store, warn = () => {} } = {}) {
  if (!store) throw new Error('createCommunicationService needs a store')
  const startedAt = new Date().toISOString()

  function handle(operation, body) {
    const handler = OPERATIONS[operation]
    if (!handler) {
      fail('unknown-operation', 404, `不认识的逻辑操作：${operation}`, {
        hint: `已支持：${OPERATION_NAMES.join(' / ')}`,
      })
    }
    const actor = normalizeActor(body?.actor)
    try {
      return handler(store, actor, body ?? {})
    } catch (error) {
      if (!(error instanceof CommError)) warn(`通信操作 ${operation} 内部错误：${error?.message || error}`)
      throw error
    }
  }

  return {
    operations: OPERATION_NAMES,
    health: () => store.health(),
    getRuntime: (_input, grants) => {
      if (grants?.workspace !== true || grants?.manageGlobal !== true) fail('runtime-access-denied', 403, '需要工作区所有者权限')
      return { ...store.health(), pid: process.pid, startedAt, counts: store.stats() }
    },
    getApprovalSettings: (input, grants) => store.getApprovalSettings(input, grants),
    setApprovalSettings: (input, grants) => store.setApprovalSettings(input, grants),
    getTopologySettings: (input, grants) => store.getTopologySettings(input, grants),
    setTopologySettings: (input, grants) => store.setTopologySettings(input, grants),
    // Reserved for an authenticated user gateway, outside the Agent operation table.
    getSendConfirmationSettings: (input, grants) => store.getSendConfirmationSettings(input, grants),
    setSendConfirmationSettings: (input, grants) => store.setSendConfirmationSettings(input, grants),
    listSendDrafts: (input, grants) => store.listSendDrafts(input, grants),
    getSendDraft: (input, grants) => store.getSendDraft(input, grants),
    editSendDraft: (input, grants) => store.editSendDraft(input, grants),
    confirmSendDraft: (input, grants) => store.confirmSendDraft(input, grants),
    rejectSendDraft: (input, grants) => store.rejectSendDraft(input, grants),
    queryMessages: (input, grants) => store.queryMessages(input, grants),
    queryActivity: (input, grants) => store.queryActivity(input, grants),
    getMessage: (input, grants) => store.getMessage(input, grants),
    queryMessageDelivery: (input, grants) => store.queryMessageDelivery(input, grants),
    pauseMessageDelivery: (input, grants) => store.pauseMessageDelivery(input, grants),
    resumeMessageDelivery: (input, grants) => store.resumeMessageDelivery(input, grants),
    editMessageDelivery: (input, grants) => store.editMessageDelivery(input, grants),
    cancelMessageDelivery: (input, grants) => store.cancelMessageDelivery(input, grants),
    archiveMessageHistory: (input, grants) => store.archiveMessageHistory(input, grants),
    queryUserRequests: (input, grants) => store.queryUserRequests(input, grants),
    getUserRequest: (input, grants) => store.getUserRequest(input, grants),
    answerUserRequest: (input, grants) => store.answerUserRequest(input, grants),
    queryUserApprovals: (input, grants) => store.queryUserApprovals(input, grants),
    getUserApproval: (input, grants) => store.getUserApproval(input, grants),
    decideUserApproval: (input, grants) => store.decideUserApproval(input, grants),
    queryPostEvents: (input, grants) => store.queryPostEvents(input, grants),
    queryWorkEvents: (input, grants) => store.queryWorkEvents(input, grants),
    queryWorkEventFeed: (input, grants) => store.queryWorkEventFeed(input, grants),
    getWorkEvent: (input, grants) => store.getWorkEvent(input, grants),
    archiveWorkEvent: (input, grants) => store.archiveWorkEvent(input, grants),
    queryWorkEventRelations: (input, grants) => store.queryWorkEventRelations(input, grants),
    queryWorkEventNotifications: (input, grants) => store.queryWorkEventNotifications(input, grants),
    queryMessageWorkEvents: (input, grants) => store.queryMessageWorkEvents(input, grants),
    queryManagement: (input, grants) => store.queryManagement(input, grants),
    queryPostHooks: (input, grants) => store.queryPostHooks(input, grants),
    createUserHook: (input, grants) => store.createUserHook(input, grants),
    revokeUserHook: (input, grants) => store.revokeUserHook(input, grants),
    createUserDisclosure: (input, grants) => store.createUserDisclosure(input, grants),
    revokeUserDisclosure: (input, grants) => store.revokeUserDisclosure(input, grants),
    getProjectEventDeliveryDefaults: (input, grants) => store.getProjectEventDeliveryDefaults(input, grants),
    setProjectEventDeliveryDefaults: (input, grants) => store.setProjectEventDeliveryDefaults(input, grants),
    queryProjectPostLinks: (input, grants) => store.queryProjectPostLinks(input, grants),
    setProjectPostLink: (input, grants) => store.setProjectPostLink(input, grants),
    handle,
  }
}
