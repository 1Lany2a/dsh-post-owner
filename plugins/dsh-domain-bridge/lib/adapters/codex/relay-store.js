import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { heldPostOf, LOCAL_ACTOR_ID, readBook } from '../../core/posts.js'
import { isFullSessionId } from '../../core/shared.js'
import { appendInboxRecord, domainEnvelope, loadInbox, queuedRecord } from '../dsh/messaging.js'

const POST_ID = /^[a-z0-9][a-z0-9_-]*:p[1-9]\d*$/
const THREAD_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const ACTOR_ID = /^codex-[a-z0-9][a-z0-9-]{0,99}$/
const OPERATION_ID = /^[a-z0-9][a-z0-9_.:-]{0,127}$/i

export const isCodexThreadId = (id) => typeof id === 'string' && THREAD_ID.test(id)

export function relayBindingPath(stateDir) {
  return path.join(stateDir, 'codex-relay.json')
}

export function readRelayBinding(stateDir) {
  try {
    const binding = JSON.parse(fs.readFileSync(relayBindingPath(stateDir), 'utf8'))
    const { actorId, threadId, postId, dshPostIds } = binding ?? {}
    if (typeof actorId !== 'string' || !ACTOR_ID.test(actorId) || !isCodexThreadId(threadId) ||
        typeof postId !== 'string' || !POST_ID.test(postId) ||
        !Array.isArray(dshPostIds) || !dshPostIds.length || dshPostIds.length > 32 ||
        dshPostIds.some((id) => typeof id !== 'string' || !POST_ID.test(id) || id === postId)) return null
    return { actorId, threadId, postId, dshPostIds: [...new Set(dshPostIds)] }
  } catch {
    return null
  }
}

function currentAssignment(post) {
  return post.history?.findLast((entry) => entry?.from || entry?.to)
}

function desktopBindingOfPost(post) {
  const { threadId, operationId } = post?.meta?.codexRelay || {}
  if (!post || !['project', 'domain'].includes(post.layer) || post.terminatedAt || !isCodexThreadId(threadId) ||
      post.ownerSessionId !== `codex-${threadId}` || !operationId || currentAssignment(post)?.operationId !== operationId) return null
  return { actorId: post.ownerSessionId, threadId, postId: post.postId, desktop: true, operationId }
}

function pairedDesktopPosts(book, sender, target) {
  if (!sender || !target || sender.project !== target.project || sender.layer === target.layer) return false
  const [lead, worker] = sender.layer === 'project' ? [sender, target] : [target, sender]
  return worker.layer === 'domain' && draftLeadOf(book, worker.project)?.postId === lead.postId
}

export function desktopRelayBindings(book) {
  const posts = Object.values(book?.posts || {})
  return posts.flatMap((post) => {
    const binding = desktopBindingOfPost(post)
    if (!binding) return []
    const lead = draftLeadOf(book, post.project)
    const peers = post.layer === 'domain' ? [lead]
      : lead?.postId === post.postId ? posts.filter((other) => other.layer === 'domain' && other.project === post.project) : []
    const dshPostIds = peers.filter((other) => other && other.project === post.project && !other.terminatedAt &&
      (!other.ownerSessionId || isFullSessionId(other.ownerSessionId))).map((other) => other.postId)
    return [{ ...binding, dshPostIds }]
  })
}

function currentPost(book, postId) {
  const post = book?.posts?.[postId]
  return post?.ownerSessionId && !post.terminatedAt ? post : null
}

export function boundCodexPost(book, binding) {
  const post = currentPost(book, binding.postId)
  if (post?.ownerSessionId !== binding.actorId) return null
  if (binding.desktop && currentAssignment(post)?.operationId !== binding.operationId) return null
  return post
}

export function queueRelayMessage(stateDir, binding, direction, request) {
  const { targetPostId, senderId, message, operationId } = request
  const mode = 'followup'
  const text = typeof message === 'string' ? message : ''
  if (!text.trim() || Buffer.byteLength(text, 'utf8') > 16_384 ||
      (operationId !== undefined && (typeof operationId !== 'string' || !OPERATION_ID.test(operationId)))) {
    return { ok: false, reason: 'invalid-relay-message' }
  }
  const ledger = readBook(stateDir)
  if (!ledger.ok) return { ok: false, reason: 'ledger-unreadable' }
  const codexPost = boundCodexPost(ledger.book, binding)
  if (!codexPost) return { ok: false, reason: 'codex-binding-stale' }
  const held = heldPostOf(ledger.book, senderId)
  const sender = direction === 'codex' ? codexPost : held.post
  const target = direction === 'codex' ? currentPost(ledger.book, targetPostId) : codexPost
  const desktopPeer = direction === 'codex' && binding.desktop && desktopBindingOfPost(target) && pairedDesktopPosts(ledger.book, sender, target)
  if (!sender || held.conflicts.length || sender.ownerSessionId !== senderId || !target ||
      (direction === 'codex' ? !desktopPeer && !binding.dshPostIds.includes(target.postId) :
        target.postId !== targetPostId || !binding.dshPostIds.includes(sender.postId))) {
    return { ok: false, reason: 'relay-post-not-authorized' }
  }
  if (sender.project !== target.project) return { ok: false, reason: 'cross-project-denied' }
  if (request.dryRun) return { ok: true, dryRun: true, postId: target.postId, targetRevision: target.revision }

  const self = { id: senderId }
  const envelope = domainEnvelope({ self, text, replyKey: sender.postId, mode, label: '岗位间消息' })
  const record = queuedRecord({ self, key: target.postId, mode, envelope, text, replyTo: sender.postId })
  record.relay = { destination: direction === 'codex' && !desktopPeer ? 'dsh' : 'codex', senderPostId: sender.postId, senderRevision: sender.revision }
  if (operationId !== undefined) {
    record.relay.operationId = operationId
    record.id = createHash('sha256').update(JSON.stringify([senderId, sender.postId, target.postId, operationId])).digest('hex')
  }
  const queued = appendInboxRecord(stateDir, target.postId, record, { idempotent: operationId !== undefined })
  if (!queued.ok) return { ok: false, reason: queued.reason }
  return { ok: true, queued: true, replayed: queued.replayed === true, messageId: queued.record.id, postId: target.postId, status: queued.record.status }
}

export function pendingRelayMessages(stateDir, postId, destination) {
  return loadInbox(stateDir, postId).records.filter((record) =>
    record.relay?.destination === destination && record.status === 'pending',
  )
}

export function draftLeadOf(book, project) {
  const candidates = Object.values(book?.posts || {}).filter((post) =>
    post.layer === 'project' && !post.terminatedAt && post.project.toLowerCase() === project.toLowerCase())
  return candidates.find((post) => post.meta?.projectMain === true) ?? (candidates.length === 1 ? candidates[0] : null)
}

export function ownerDraftTarget(book, record) {
  const assignment = record.ownerPostDraft
  if (record.from !== LOCAL_ACTOR_ID || !assignment) return null
  const post = currentPost(book, record.key)
  if (post?.layer !== 'project' || post.ownerSessionId !== assignment.sessionId ||
      (currentAssignment(post)?.operationId ?? null) !== assignment.operationId) return null
  return post
}

// An owner draft is sent only by the authenticated overview, to a verified project main.
// It shares inbox receipts without treating the local user as an incumbent sender.
export function queueOwnerPostDraft(stateDir, book, lead, message, operationId) {
  if (!lead.ownerSessionId || draftLeadOf(book, lead.project)?.postId !== lead.postId ||
      typeof message !== 'string' || Buffer.byteLength(message, 'utf8') > 16_384 ||
      typeof operationId !== 'string' || !OPERATION_ID.test(operationId)) return { ok: false, reason: 'invalid-post-draft' }
  const binding = desktopRelayBindings(book).find((item) => item.postId === lead.postId)
  if (!binding && !isFullSessionId(lead.ownerSessionId)) return { ok: false, reason: 'unsupported-project-main' }
  const self = { id: LOCAL_ACTOR_ID }
  const record = queuedRecord({ self, key: lead.postId, mode: 'followup', envelope: message, text: message })
  record.ownerPostDraft = { sessionId: lead.ownerSessionId, operationId: currentAssignment(lead)?.operationId ?? null }
  record.id = createHash('sha256').update(JSON.stringify(['owner-post-draft', lead.postId, operationId])).digest('hex')
  if (binding) record.relay = { destination: 'codex', operationId }
  const result = appendInboxRecord(stateDir, lead.postId, record, { idempotent: true })
  return result.ok ? { ...result, binding } : result
}

export function resolveRelayDelivery(book, binding, record, destination) {
  if (record.relay?.destination !== destination) return null
  const codexPost = boundCodexPost(book, binding)
  if (record.ownerPostDraft) {
    const target = ownerDraftTarget(book, record)
    return destination === 'codex' && binding.desktop && target && target.postId === codexPost?.postId ? target : null
  }
  const sender = currentPost(book, record.relay?.senderPostId)
  const target = currentPost(book, record.key)
  if (!codexPost || !sender || !target || sender.project !== target.project || sender.ownerSessionId !== record.from ||
      sender.revision !== record.relay.senderRevision) return null
  if (destination === 'dsh') {
    return sender.postId === codexPost.postId && binding.dshPostIds.includes(target.postId) ? target : null
  }
  const desktopPeer = binding.desktop && desktopBindingOfPost(sender) && pairedDesktopPosts(book, sender, target)
  return target.postId === codexPost.postId && (desktopPeer || binding.dshPostIds.includes(sender.postId)) ? target : null
}
