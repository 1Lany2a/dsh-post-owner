import { fileURLToPath } from 'node:url'
import { readBook } from '../../core/posts.js'
import { desktopThreadState, findDesktopSender } from './desktop.js'
import { desktopRelayBindings } from './relay-store.js'

const cli = fileURLToPath(new URL('../../../bin/post-owner.mjs', import.meta.url))

/** Native Codex follow-up transport. The communication core owns every job and receipt. */
export function createCodexWakeHost({ stateDir, threadState = desktopThreadState,
  desktopSender = findDesktopSender, platform = process.platform } = {}) {
  if (!stateDir || platform !== 'win32') return null

  function bindings() {
    const result = readBook(stateDir)
    return result.ok ? desktopRelayBindings(result.book) : []
  }

  async function prepare({ sessionId, targetType, postId, tenure }) {
    const candidates = bindings().filter((binding) => binding.actorId === sessionId &&
      (targetType === 'session' || (targetType === 'post' && binding.postId === postId && binding.operationId === tenure)))
    const binding = candidates.length === 1 ? candidates[0] : null
    if (!binding) return { ok: false, reason: 'codex-assignment-changed' }
    const sender = await desktopSender()
    if (typeof sender !== 'function') return { ok: false, reason: 'codex-desktop-unavailable' }
    const availability = await threadState(binding.threadId)
    if (availability !== 'available') return { ok: false, reason: 'codex-thread-' + availability }

    return {
      ok: true,
      async deliver({ postId: releasedPostId, tenure: releasedTenure, messageId, message }) {
        // The start receipt can refer to a later tenure. Revalidate it just before the host call.
        const current = bindings().some((candidate) => candidate.actorId === sessionId &&
          candidate.postId === binding.postId && candidate.operationId === binding.operationId)
        if ((targetType === 'post' && (postId !== releasedPostId || tenure !== releasedTenure)) || !current) {
          return { ok: false, notSubmitted: true, reason: 'codex-assignment-changed' }
        }
        const body = message.content.map((part) => part.text).join('\n')
        const prompt = messageId ? body +
          '\n\nCodex 岗位收件。请用本机正式通信命令回执。\n' +
          `node "${cli}" comm-ack --state-dir "${stateDir}" --message-id ${messageId} --operation-id codex-received-${messageId}` :
          body
        const result = await sender(binding.threadId, prompt)
        if (result === 'accepted') return { ok: true, reason: 'codex-desktop-accepted' }
        if (result === 'unavailable') return { ok: false, notSubmitted: true, reason: 'codex-desktop-unavailable' }
        return { ok: false, uncertain: true, reason: 'codex-desktop-unconfirmed' }
      },
    }
  }

  return { sessions: () => bindings().map((binding) => ({ sessionId: binding.actorId })), prepare }
}
