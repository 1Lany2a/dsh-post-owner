import { fail } from './errors.js'
import { tenureOf } from './ledger.js'
import { digestOf, requireText, stableId } from './util.js'

export const TASK_DEPENDENCY_SCHEMA = `
  CREATE TABLE IF NOT EXISTS artifacts (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    artifact_id TEXT NOT NULL,
    version TEXT NOT NULL,
    producer_post TEXT NOT NULL,
    task_id TEXT NOT NULL,
    registered INTEGER NOT NULL,
    ready INTEGER,
    ready_event TEXT,
    UNIQUE (project, artifact_id, version)
  );
  CREATE TABLE IF NOT EXISTS task_waits (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    post_id TEXT NOT NULL,
    task_id TEXT NOT NULL,
    state TEXT NOT NULL,
    reason TEXT,
    policy TEXT NOT NULL,
    created INTEGER NOT NULL,
    updated INTEGER NOT NULL,
    ready_event TEXT
  );
  CREATE UNIQUE INDEX IF NOT EXISTS task_waits_active ON task_waits(project, post_id, task_id)
    WHERE state IN ('waiting', 'ready');
  CREATE INDEX IF NOT EXISTS task_waits_history ON task_waits(project, post_id, task_id, created DESC);
  CREATE TABLE IF NOT EXISTS task_wait_requirements (
    wait_id TEXT NOT NULL REFERENCES task_waits(id),
    artifact TEXT NOT NULL REFERENCES artifacts(id),
    PRIMARY KEY (wait_id, artifact)
  );
  CREATE INDEX IF NOT EXISTS task_wait_requirements_artifact ON task_wait_requirements(artifact, wait_id);
  CREATE INDEX IF NOT EXISTS work_events_task_activity ON work_events(project,
    json_extract(envelope, '$.source.postId'), json_extract(envelope, '$.payload.taskId'), position DESC);
`

const MAX_REQUIREMENTS = 30
const ACTIVITY_STATE = {
  'task.started': 'running', 'task.progressed': 'running', 'task.blocked': 'blocked', 'task.completed': 'completed',
}
const at = (stamp) => stamp === null ? null : new Date(stamp).toISOString()

function artifactAddress(input) {
  return { artifactId: requireText(input?.artifactId, 'artifactId', 200), version: requireText(input?.version, 'version', 200) }
}

function artifactView(row) {
  return {
    artifactId: row.artifact_id, version: row.version, producerPostId: row.producer_post, taskId: row.task_id,
    state: row.ready === null ? 'registered' : 'ready', registeredAt: at(row.registered), readyAt: at(row.ready), readyEventId: row.ready_event,
  }
}

export function createTaskDependencies({ one, all, run, now, appendEvent, notifyReady, cancelNotice }) {
  function artifactRow(project, address) {
    const row = one('SELECT * FROM artifacts WHERE project=? AND artifact_id=? AND version=?', project, address.artifactId, address.version)
    if (!row) fail('artifact-not-found', 404, '本项目没有登记这个产物版本')
    return row
  }

  function lastActivity(post, taskId) {
    const row = one(`SELECT id, recorded, json_extract(envelope, '$.eventType') AS type FROM work_events
      WHERE project=? AND json_extract(envelope, '$.source.postId')=? AND json_extract(envelope, '$.payload.taskId')=?
      AND json_extract(envelope, '$.eventType') IN ('task.started','task.progressed','task.blocked','task.completed')
      ORDER BY position DESC LIMIT 1`, post.project, post.postId, taskId)
    return row ? { eventId: row.id, eventType: row.type, state: ACTIVITY_STATE[row.type], recordedAt: at(row.recorded) } : null
  }

  const activeWait = (post, taskId) => one(`SELECT * FROM task_waits WHERE project=? AND post_id=? AND task_id=?
    AND state IN ('waiting', 'ready')`, post.project, post.postId, taskId)
  const requirementsOf = (waitId) => all(`SELECT a.* FROM task_wait_requirements r JOIN artifacts a ON a.id=r.artifact
    WHERE r.wait_id=? ORDER BY a.artifact_id, a.version`, waitId)

  function writeOnce(operation, context, input, fields, callback) {
    const operationId = requireText(input?.operationId, 'operationId', 200)
    const principal = `session:${context.actor.id}`
    const fingerprint = digestOf({ postId: context.post.postId, tenure: tenureOf(context.authorityPost), ...fields })
    const old = one('SELECT fingerprint, result FROM operations WHERE principal=? AND operation=? AND operation_id=?', principal, operation, operationId)
    if (old) {
      if (old.fingerprint !== fingerprint) fail('operation-conflict', 409, '同一操作号对应的内容或任期已变化')
      const result = JSON.parse(old.result)
      if (result.wait) result.wait = waitView(one('SELECT * FROM task_waits WHERE id=?', result.wait.waitId), context.book)
      if (operation === 'artifact.register') result.artifact = artifactView(artifactRow(context.post.project, fields))
      return { ...result, replayed: true }
    }
    const stamp = now()
    const result = { ok: true, operationId, replayed: false, ...callback(stamp, operationId) }
    run('INSERT INTO operations (principal, operation, operation_id, fingerprint, result, created) VALUES (?, ?, ?, ?, ?, ?)',
      principal, operation, operationId, fingerprint, JSON.stringify(result), stamp)
    return result
  }

  function unavailableProducer(book, artifact) {
    const producer = book.byId.get(artifact.producer_post)
    return artifact.ready === null && (!producer || Boolean(producer.terminatedAt))
  }

  function waitView(row, book) {
    const requirements = requirementsOf(row.id).map((artifact) => ({ artifactId: artifact.artifact_id,
      version: artifact.version, ready: artifact.ready !== null,
      ...(unavailableProducer(book, artifact) ? { producerUnavailable: true } : {}) }))
    return {
      waitId: row.id, state: row.state, reason: row.reason, policy: row.policy, readyEventId: row.ready_event,
      createdAt: at(row.created), updatedAt: at(row.updated),
      requirements,
    }
  }

  function makeReady(context, wait, stamp) {
    if (wait.state !== 'waiting') return false
    const requirements = requirementsOf(wait.id)
    if (!requirements.length || requirements.some((item) => item.ready === null)) return false
    const event = appendEvent(context, 'task.ready', { taskId: wait.task_id }, wait.id, stamp, wait.post_id)
    run("UPDATE task_waits SET state='ready', updated=?, ready_event=? WHERE id=?", stamp, event.eventId, wait.id)
    notifyReady(context.book, wait, event, requirements.map((item) => ({ artifactId: item.artifact_id, version: item.version })))
    return true
  }

  function closeWait(wait, state, stamp) {
    run('UPDATE task_waits SET state=?, updated=? WHERE id=?', state, stamp, wait.id)
    cancelNotice(wait.id)
  }

  function causesCycle(post, taskId, artifact) {
    if (artifact.ready !== null) return false
    return Boolean(one(`WITH RECURSIVE upstream(post_id, task_id) AS (
        SELECT ?, ?
        UNION
        SELECT a.producer_post, a.task_id FROM upstream u
        JOIN task_waits w ON w.project=? AND w.post_id=u.post_id AND w.task_id=u.task_id AND w.state='waiting'
        JOIN task_wait_requirements r ON r.wait_id=w.id JOIN artifacts a ON a.id=r.artifact
        WHERE a.ready IS NULL
      ) SELECT 1 FROM upstream WHERE post_id=? AND task_id=? LIMIT 1`,
    artifact.producer_post, artifact.task_id, post.project, post.postId, taskId))
  }

  function registerArtifact(context, input) {
    const { post } = context
    const address = artifactAddress(input)
    const taskId = requireText(input?.taskId, 'taskId', 200)
    return writeOnce('artifact.register', context, input, { ...address, taskId }, (stamp) => {
      if (!lastActivity(post, taskId)) fail('producer-task-not-found', 404, '先为本岗位的上游任务发布工作事件，再登记产物')
      const id = stableId('art_', [post.project, address.artifactId, address.version])
      const existing = one('SELECT * FROM artifacts WHERE id=?', id)
      if (existing && (existing.producer_post !== post.postId || existing.task_id !== taskId)) {
        fail('artifact-version-conflict', 409, '本项目的这个产物版本已有不同的负责岗位或任务')
      }
      if (!existing) run(`INSERT INTO artifacts (id, project, artifact_id, version, producer_post, task_id, registered)
        VALUES (?, ?, ?, ?, ?, ?, ?)`, id, post.project, address.artifactId, address.version, post.postId, taskId, stamp)
      return { artifact: artifactView(existing ?? artifactRow(post.project, address)) }
    })
  }

  function markArtifactReady(context, input) {
    const { post } = context
    const address = artifactAddress(input)
    return writeOnce('artifact.ready', context, input, address, (stamp) => {
      const artifact = artifactRow(post.project, address)
      if (artifact.producer_post !== post.postId) fail('artifact-producer-required', 403, '只有产物负责岗位的现任可以声明就绪')
      if (artifact.ready !== null) return { artifact: artifactView(artifact), readyTasks: 0, unchanged: true }
      const event = appendEvent(context, 'artifact.ready', { taskId: artifact.task_id, ...address }, artifact.id, stamp, post.postId)
      run('UPDATE artifacts SET ready=?, ready_event=? WHERE id=?', stamp, event.eventId, artifact.id)
      const waiting = all(`SELECT w.* FROM task_wait_requirements r JOIN task_waits w ON w.id=r.wait_id
        WHERE r.artifact=? AND w.state='waiting' ORDER BY w.created, w.id`, artifact.id)
      let readyTasks = 0
      for (const wait of waiting) if (makeReady(context, wait, stamp)) readyTasks += 1
      return { artifact: artifactView(artifactRow(post.project, address)), readyTasks, unchanged: false }
    })
  }

  function waitForTask(context, input) {
    const { post } = context
    const taskId = requireText(input?.taskId, 'taskId', 200)
    const raw = input?.requirements === undefined ? [] : input.requirements
    if (!Array.isArray(raw) || raw.length > MAX_REQUIREMENTS) fail('invalid-task-requirements', 400, '等待条件须为最多 30 个已登记的产物版本')
    const addresses = raw.map((item) => {
      if (!item || typeof item !== 'object' || Object.keys(item).some((key) => !['artifactId', 'version'].includes(key))) {
        fail('invalid-task-requirements', 400, '每个等待条件只接受 artifactId 和 version')
      }
      return artifactAddress(item)
    })
    const unique = new Map(addresses.map((item) => [JSON.stringify(item), item]))
    const requirements = [...unique.keys()].sort().map((key) => unique.get(key))
    const reason = input?.reason === undefined ? null : requireText(input.reason, 'reason', 1000)
    const policy = input?.policy ?? 'inject'
    if (!['inject', 'wake'].includes(policy)) fail('invalid-task-policy', 400, '任务就绪通知只支持 inject 或 wake')
    return writeOnce('task.wait', context, input, { taskId, requirements, reason, policy }, (stamp, operationId) => {
      if (activeWait(post, taskId)) fail('task-wait-active', 409, '任务已有等待记录，请先解除或处理该等待')
      if (lastActivity(post, taskId)?.state === 'completed') fail('task-already-completed', 409, '任务已完成，请先登记新的任务活动')
      const artifacts = requirements.map((item) => artifactRow(post.project, item))
      if (artifacts.some((item) => unavailableProducer(context.book, item))) {
        fail('artifact-producer-unavailable', 409, '尚未就绪的产物所属岗位已不存在或已终结')
      }
      if (artifacts.some((item) => item.producer_post === post.postId && item.task_id === taskId)) {
        fail('task-self-dependency', 409, '任务不能等待自己生产的产物')
      }
      if (artifacts.some((item) => causesCycle(post, taskId, item))) {
        fail('task-dependency-cycle', 409, '这条等待会使尚未就绪的任务互相等待')
      }
      const waitId = stableId('wait_', [post.project, post.postId, taskId, context.actor.id, operationId])
      run(`INSERT INTO task_waits (id, project, post_id, task_id, state, reason, policy, created, updated)
        VALUES (?, ?, ?, ?, 'waiting', ?, ?, ?, ?)`, waitId, post.project, post.postId, taskId, reason, policy, stamp, stamp)
      for (const artifact of artifacts) run('INSERT INTO task_wait_requirements (wait_id, artifact) VALUES (?, ?)', waitId, artifact.id)
      makeReady(context, one('SELECT * FROM task_waits WHERE id=?', waitId), stamp)
      return { taskId, postId: post.postId, wait: waitView(one('SELECT * FROM task_waits WHERE id=?', waitId), context.book) }
    })
  }

  function clearWait(context, input) {
    const { post } = context
    const taskId = requireText(input?.taskId, 'taskId', 200)
    const waitId = requireText(input?.waitId, 'waitId', 200)
    return writeOnce('task.clear-wait', context, input, { taskId, waitId }, (stamp) => {
      const wait = activeWait(post, taskId)
      if (wait?.id !== waitId) fail('task-wait-not-found', 404, '这条等待已不存在或已被替换')
      closeWait(wait, 'cleared', stamp)
      return { taskId, postId: post.postId, waitId, state: 'cleared' }
    })
  }

  function getTask({ post, book }, input) {
    const taskId = requireText(input?.taskId, 'taskId', 200)
    const activity = lastActivity(post, taskId)
    const wait = one('SELECT * FROM task_waits WHERE project=? AND post_id=? AND task_id=? ORDER BY created DESC, rowid DESC LIMIT 1',
      post.project, post.postId, taskId)
    if (!activity && !wait) fail('task-not-found', 404, '本岗位未登记这个任务')
    const view = wait ? waitView(wait, book) : null
    const state = view?.state === 'waiting' && view.requirements.some((item) => item.producerUnavailable) ? 'blocked'
      : ['waiting', 'ready'].includes(view?.state) ? view.state : activity?.state ?? 'untracked'
    const verification = activity?.state === 'completed' ? taskVerification(activity.eventId) : null
    return { ok: true, project: post.project, postId: post.postId, taskId, state, activity, verification, wait: view }
  }

  function taskVerification(completionEventId) {
    const eventId = stableId('evt_', ['task.verified', completionEventId])
    const row = one('SELECT envelope FROM work_events WHERE id=?', eventId)
    if (!row) return null
    const event = JSON.parse(row.envelope)
    return { eventId, completionEventId, verifiedByPostId: event.source.verifierPostId, verifiedAt: event.recordedAt }
  }

  function verifyTask(context, input) {
    if (context.authorityPost.layer !== 'project') fail('task-verifier-required', 403, '只有本项目当前主岗可以验收任务')
    const taskId = requireText(input?.taskId, 'taskId', 200)
    const completionEventId = requireText(input?.completionEventId, 'completionEventId', 200)
    const summary = input?.summary === undefined ? null : requireText(input.summary, 'summary', 4000)
    return writeOnce('task.verify', context, input, { taskId, completionEventId, summary }, (stamp) => {
      const activity = lastActivity(context.post, taskId)
      if (activity?.state !== 'completed' || activity.eventId !== completionEventId) {
        fail('task-completion-changed', 409, '任务当前的完成记录已变动，请重新核对再验收')
      }
      const existing = taskVerification(completionEventId)
      if (existing) return { verification: existing, unchanged: true }
      appendEvent(context, 'task.verified', { taskId, completionEventId, ...(summary ? { summary } : {}) },
        completionEventId, stamp, context.post.postId)
      return { verification: taskVerification(completionEventId), unchanged: false }
    })
  }

  function recordTaskActivity(post, taskId, eventType) {
    const wait = activeWait(post, taskId)
    if (!wait) return
    if (eventType === 'task.completed') closeWait(wait, 'completed', now())
    else if (wait.state === 'ready') closeWait(wait, eventType === 'task.blocked' ? 'reblocked' : 'resumed', now())
  }

  return {
    registerArtifact, markArtifactReady, waitForTask, clearWait, getTask, verifyTask, recordTaskActivity,
    getArtifact: ({ post }, input) => ({ ok: true, artifact: artifactView(artifactRow(post.project, artifactAddress(input))) }),
  }
}
