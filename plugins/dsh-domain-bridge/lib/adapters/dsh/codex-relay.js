import { randomUUID } from 'node:crypto'
import { hostIdentity, resolvePostByLedger } from '../../core/identity.js'
import { readBook } from '../../core/posts.js'
import { stateRoot } from '../../core/shared.js'
import { boundCodexPost, desktopRelayBindings, pendingRelayMessages, queueRelayMessage, readRelayBinding, resolveRelayDelivery } from '../codex/relay-store.js'
import { desktopThreadState, findDesktopSender } from '../codex/desktop.js'
import { claimInboxDelivery, deliverToAgent, domainMessage, INBOX_DELIVERED, INBOX_FAILED, INBOX_PENDING, updateInboxStatus } from './messaging.js'
import { resolveWakeWiring, resumeSession } from './session-factory.js'
import { warn } from './tools.js'

export async function resolveRelayWakeWiring(ctx, config, sessionId) {
  const wiring = await resolveWakeWiring(ctx, sessionId)
  const savedSelection = wiring.selectionSource === 'session-header' || wiring.selectionSource === 'session-selection'
  const fallback = config.domainSessionModel
  const selection = savedSelection ? wiring.selection : fallback ?? wiring.selection
  if (selection) {
    // The host freezes the model and reasoning effort before the request hook runs.
    wiring.agentOptions = { ...selection }
    wiring.agentOptionsSource = !savedSelection && fallback ? 'domainSessionModel' : wiring.selectionSource
    wiring.selection = selection
    wiring.preservePreparedModel = true
  }
  return wiring
}

export function createDshCodexRelay(ctx, config, { allowLegacy = true, allowPostMessages = true, desktopSender = findDesktopSender, threadState = desktopThreadState } = {}) {
  const stateDir = stateRoot(config.stateDir)
  let timer
  let busy = false
  let stopped = false

  function bindings(book) {
    const current = desktopRelayBindings(book)
    const legacy = allowLegacy ? readRelayBinding(stateDir) : null
    if (legacy && boundCodexPost(book, legacy) && !current.some((binding) => binding.postId === legacy.postId)) current.push(legacy)
    return current
  }

  function sendToCodex(book, target, args, exec) {
    if (!allowPostMessages) return { delivered: false, reason: 'communication-core-required' }
    const lookup = resolvePostByLedger(book, target)
    if (lookup.status !== 'hit') return null
    const binding = bindings(book).find((item) => item.postId === lookup.post.postId)
    if (!binding) return null
    const actor = hostIdentity(exec)
    if (!actor.ok) return { delivered: false, queued: false, reason: 'no-host-identity' }
    if ((args.mode ?? 'followup') !== 'followup' || args.wake === 'probe') {
      return { delivered: false, queued: false, reason: 'relay-followup-only' }
    }
    const result = queueRelayMessage(stateDir, binding, 'dsh', {
      targetPostId: binding.postId, senderId: actor.sessionId,
      message: args.message, operationId: args.operationId, dryRun: args.dryRun === true,
    })
    return { delivered: result.status === INBOX_DELIVERED, queued: false, ...result, transport: 'codex-relay' }
  }

  async function deliver(binding, record) {
    const claimed = claimInboxDelivery(stateDir, record.key, record.id)
    if (!claimed.ok) return
    const finish = (status, fields) => {
      const result = updateInboxStatus(stateDir, record.key, record.id, status, fields)
      if (!result.ok) warn(`Codex relay could not persist receipt for ${record.id}: ${result.reason}`)
    }
    const getCurrentTarget = () => {
      const book = readBook(stateDir).book
      const currentBinding = bindings(book).find((item) => item.postId === binding.postId)
      if (currentBinding?.threadId !== binding.threadId) return null
      return resolveRelayDelivery(book, currentBinding, record, 'dsh')
    }
    try {
      let target = getCurrentTarget()
      if (!target) return finish(INBOX_FAILED, { failedReason: 'relay-post-unavailable' })
      if (!ctx.agents?.get?.(target.ownerSessionId)) {
        const wiring = await resolveRelayWakeWiring(ctx, config, target.ownerSessionId)
        const woke = await resumeSession(ctx, target.ownerSessionId, wiring, { requireWiring: true })
        if (!woke.ok) return finish(INBOX_FAILED, { failedReason: woke.reason || 'dsh-unavailable' })
        target = getCurrentTarget()
      }
      if (stopped || !target) return finish(INBOX_FAILED, { failedReason: 'relay-post-unavailable' })
      const agent = ctx.agents?.get?.(target.ownerSessionId)
      const payload = domainMessage({ self: { id: record.from }, envelope: record.content })
      payload.id = record.id
      const delivery = deliverToAgent(agent, 'followup', payload)
      if (!delivery.ok) return finish(INBOX_FAILED, { failedReason: delivery.reason })
      return finish(INBOX_DELIVERED, {
        deliveredAt: new Date().toISOString(), deliverySessionId: target.ownerSessionId, deliveryRevision: target.revision,
      })
    } catch {
      // The host may have accepted the call before throwing. Leave it claimed for reconciliation.
      warn(`Codex relay host delivery outcome is unknown for ${record.id}`)
    }
  }

  async function deliverToCodex(binding, record, sender) {
    const availability = await threadState(binding.threadId)
    if (availability === 'unavailable' || stopped) return
    const claim = 'desktop-' + randomUUID()
    if (!claimInboxDelivery(stateDir, record.key, record.id, { by: claim }).ok) return
    const finish = (status, fields) => {
      const result = updateInboxStatus(stateDir, record.key, record.id, status, fields, claim)
      if (!result.ok) warn('Codex desktop relay could not persist its receipt')
    }
    const book = readBook(stateDir).book
    const current = desktopRelayBindings(book).find((item) => item.postId === binding.postId && item.threadId === binding.threadId)
    const target = current ? resolveRelayDelivery(book, current, record, 'codex') : null
    if (!target) return finish(INBOX_FAILED, { failedReason: 'relay-post-unavailable' })
    if (availability !== 'available') return finish(INBOX_FAILED, { failedReason: 'codex-thread-' + availability })
    const label = record.ownerPostDraft ? '【DSH 宿主用户 · 岗位草稿】' : '【DSH 岗位消息 · ' + record.relay.senderPostId + '】'
    const prompt = label + '\n消息标识 ' + record.id + '\n\n' + record.message
    const result = await sender(binding.threadId, prompt)
    if (result === 'unavailable') return finish(INBOX_PENDING, { deliveringAt: null, deliveringBy: null })
    if (result === 'accepted') return finish(INBOX_DELIVERED, {
      deliveredAt: new Date().toISOString(), deliveryThreadId: binding.threadId, deliveryRevision: target.revision,
    })
    warn('Codex desktop relay submission is unconfirmed; check the thread before retrying')
  }

  async function drain() {
    if (busy || stopped) return
    busy = true
    try {
      for (const binding of bindings(readBook(stateDir).book)) {
        for (const postId of allowPostMessages ? binding.dshPostIds : []) {
          for (const record of pendingRelayMessages(stateDir, postId, 'dsh')) {
            if (stopped) return
            await deliver(binding, record)
          }
        }
        if (!binding.desktop || stopped) continue
        const waiting = pendingRelayMessages(stateDir, binding.postId, 'codex')
          .filter((record) => allowPostMessages || record.ownerPostDraft)
        const sender = waiting.length ? await desktopSender() : null
        if (sender) for (const record of waiting) await deliverToCodex(binding, record, sender)
      }
    } finally {
      busy = false
    }
  }

  function start() {
    if (timer || stopped) return
    timer = setInterval(() => { void drain().catch(() => warn('Codex relay drain failed')) }, 1_000)
    timer.unref()
  }

  function stop() {
    stopped = true
    clearInterval(timer)
  }

  function resume() {
    if (bindings(readBook(stateDir).book).length || allowLegacy) start()
  }

  return { sendToCodex, start, resume, stop }
}
