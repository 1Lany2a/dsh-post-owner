import { fail } from './errors.js'
import { requireText } from './util.js'

export const SEND_CONFIRMATION_SCHEMA = `
  CREATE TABLE IF NOT EXISTS send_confirmation_settings (
    level TEXT NOT NULL CHECK(level IN ('global', 'project', 'session')),
    scope_key TEXT NOT NULL,
    mode TEXT NOT NULL CHECK(mode IN ('automatic', 'confirm')),
    PRIMARY KEY (level, scope_key)
  );
  CREATE TABLE IF NOT EXISTS pending_message_sends (
    id TEXT PRIMARY KEY,
    source_project TEXT,
    scope_layer TEXT NOT NULL,
    state TEXT NOT NULL CHECK(state IN ('pending-confirmation', 'confirmed', 'rejected')),
    revision INTEGER NOT NULL,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    payload TEXT NOT NULL,
    result TEXT,
    decided_by TEXT
  );
  CREATE INDEX IF NOT EXISTS pending_message_sends_scope
    ON pending_message_sends(state, scope_layer, source_project, updated, id);
`

export function createSendConfirmation({ one, all, run, now, submit, validate, onChange = () => {} }) {
  function setting(level, key) {
    return one('SELECT mode FROM send_confirmation_settings WHERE level=? AND scope_key=?', level, key)?.mode ?? null
  }

  function effective(project, sessionId) {
    const overrides = {
      global: setting('global', ''),
      project: project ? setting('project', project) : null,
      session: sessionId ? setting('session', sessionId) : null,
    }
    for (const level of ['session', 'project', 'global']) {
      if (overrides[level]) return { mode: overrides[level], inheritedFrom: level, overrides }
    }
    return { mode: 'automatic', inheritedFrom: 'default', overrides }
  }

  function setSetting(level, key, mode) {
    if (mode === null) {
      run('DELETE FROM send_confirmation_settings WHERE level=? AND scope_key=?', level, key)
    } else {
      if (!['automatic', 'confirm'].includes(mode)) fail('invalid-send-confirmation-mode', 400)
      run(`INSERT INTO send_confirmation_settings (level, scope_key, mode) VALUES (?, ?, ?)
           ON CONFLICT(level, scope_key) DO UPDATE SET mode=excluded.mode`, level, key, mode)
    }
  }

  function draftReview(revision, state, canManage) {
    const canReview = state === 'pending-confirmation' && canManage
    return { revision, canEdit: canReview, canConfirm: canReview, canReject: canReview }
  }

  function canReviewDraft(row, grants) {
    const canManage = row.scope_layer === 'system' ? grants?.manageSystem === true
      : Array.isArray(grants?.manageProjects) && grants.manageProjects.includes(row.source_project)
    return canManage && typeof grants?.actorId === 'string' && Boolean(grants.actorId.trim())
  }

  function draftOf(row, grants) {
    const payload = JSON.parse(row.payload)
    const { sessionId, senderPost, target, scope, text, intent, policy, responseRequired, correlationId, replyTo, routing, forwardOfMessageId } = payload
    const review = draftReview(row.revision, row.state, canReviewDraft(row, grants))
    if (review.canConfirm && validate) {
      try { validate(payload) } catch (error) {
        if (!error?.reason) throw error
        review.canConfirm = false
        review.blockedReason = error.reason
      }
    }
    return {
      messageId: row.id, status: row.state, revision: row.revision, scope, sourceProject: row.source_project,
      sender: { sessionId, postId: senderPost }, target, text, intent, delivery: { policy, responseRequired },
      review,
      correlationId, replyTo, createdAt: new Date(row.created).toISOString(), updatedAt: new Date(row.updated).toISOString(),
      ...(routing ? { routing } : {}), ...(forwardOfMessageId ? { forwardOfMessageId } : {}),
      ...(row.result ? { receipt: JSON.parse(row.result) } : {}),
    }
  }

  function hold(payload) {
    const stamp = now()
    run(`INSERT INTO pending_message_sends (id, source_project, scope_layer, state, revision, created, updated, payload)
         VALUES (?, ?, ?, 'pending-confirmation', 1, ?, ?, ?)`,
    payload.messageId, payload.sourceProject, payload.scope.layer, stamp, stamp, JSON.stringify(payload))
    onChange(payload.scope, stamp, payload.messageId, 'pending-confirmation')
  }

  function receipt(messageId) {
    const row = one('SELECT state, result FROM pending_message_sends WHERE id=?', messageId)
    if (!row) return null
    if (row.state === 'confirmed') return JSON.parse(row.result)
    if (row.state === 'rejected') return { status: 'rejected', note: '用户已拒绝发送。' }
    return { status: row.state }
  }

  function canRead(row, grants) {
    if (row.scope_layer === 'system') return grants?.system === true || grants?.manageSystem === true
    return [grants?.projects, grants?.manageProjects].some((projects) => Array.isArray(projects) && projects.includes(row.source_project))
  }

  function scopedDraft(input, grants) {
    const id = requireText(input?.messageId, 'messageId', 200)
    const row = one('SELECT * FROM pending_message_sends WHERE id=?', id)
    if (!row || !canRead(row, grants)) fail('message-draft-not-found', 404)
    return row
  }

  function list(input, grants) {
    const limit = input?.limit ?? 50
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) fail('invalid-limit', 400)
    const project = input?.project === undefined ? null : requireText(input.project, 'project', 200)
    const system = input?.layer === 'system'
    if ((input?.layer !== undefined && !['system', 'project'].includes(input.layer)) || (system && project) || (!system && !project)) {
      fail('invalid-draft-scope', 400)
    }
    const scope = { scope_layer: system ? 'system' : 'project', source_project: project }
    if (!canRead(scope, grants)) fail('message-draft-access-denied', 403)
    const rows = system
      ? all(`SELECT * FROM pending_message_sends WHERE state='pending-confirmation' AND scope_layer='system' ORDER BY updated DESC, id LIMIT ?`, limit)
      : all(`SELECT * FROM pending_message_sends WHERE state='pending-confirmation' AND scope_layer='project' AND source_project=? ORDER BY updated DESC, id LIMIT ?`, project, limit)
    return { ok: true, drafts: rows.map((row) => draftOf(row, grants)) }
  }

  function change(input, grants, action, validateText) {
    const row = scopedDraft(input, grants)
    if (!canReviewDraft(row, grants)) fail('message-draft-manage-denied', 403)
    const actorId = grants.actorId.trim()
    const revision = input?.expectedRevision
    if (!Number.isSafeInteger(revision) || revision < 1) fail('invalid-draft-revision', 400)
    const allowedFields = action === 'edit' ? ['messageId', 'expectedRevision', 'text'] : ['messageId', 'expectedRevision']
    if (Object.keys(input).some((key) => !allowedFields.includes(key))) fail('invalid-draft-field', 400)

    const terminal = action === 'confirm' ? 'confirmed' : 'rejected'
    if (action !== 'edit' && row.state === terminal && row.revision === revision + 1) {
      return { ok: true, ...draftOf(row, grants), replayed: true }
    }
    if (row.state !== 'pending-confirmation') fail('message-draft-closed', 409)
    if (revision !== row.revision) fail('message-draft-revision-conflict', 409)

    const payload = JSON.parse(row.payload)
    if (action === 'edit') {
      if (typeof input.text !== 'string') fail('invalid-draft-text', 400)
      payload.text = validateText(input.text)
      run('UPDATE pending_message_sends SET payload=?, updated=?, revision=revision+1 WHERE id=?',
        JSON.stringify(payload), now(), row.id)
    } else {
      const result = action === 'confirm' ? submit(payload) : null
      run('UPDATE pending_message_sends SET state=?, result=?, decided_by=?, updated=?, revision=revision+1 WHERE id=?',
        terminal, result ? JSON.stringify(result) : null, actorId, now(), row.id)
    }
    const updated = one('SELECT * FROM pending_message_sends WHERE id=?', row.id)
    if (action !== 'confirm') onChange(payload.scope, updated.updated, row.id, updated.state)
    return { ok: true, ...draftOf(updated, grants), replayed: false }
  }

  return { effective, setSetting, hold, receipt, list, draftReview,
    get: (input, grants) => ({ ok: true, ...draftOf(scopedDraft(input, grants), grants) }), change }
}
