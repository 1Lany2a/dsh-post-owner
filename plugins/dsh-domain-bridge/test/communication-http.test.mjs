/**
 * communication-http.test.mjs — p9 适配器 × p8 核心的隔离 HTTP 联调
 *
 * 为什么单独一套：核心自己的测试用注入 transport 直连 service，验证不到 p9 的
 * `createHttpTransport`、Actor 信封、`/v1/*` 路径和真实 HTTP 错误码。这套用真实
 * loopback server + 真实 HTTP transport，覆盖首轮消息闭环最容易在接缝处出错的路径：
 *   · 身份注入与登记；
 *   · send → claim → start → followup → finish(delivered) → ack；
 *   · 混合拓扑的授权管理、目录与未授权拒绝；
 *   · queue 在线空闲时静默注入、目标离线时按宿主条件等待；
 *   · comm_messages(pending) 工具领取路径的 claim=True + attemptId + report(delivered)。
 *
 * 只写系统临时目录；不碰日常宿主、不写真实账本。
 */

import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

import {
  createCommunicationServer,
  createCommunicationService,
  createLocalOwnerAuthorizer,
  openCommunicationStore,
} from '../lib/communication/index.js'
import { createDshCommunicationAdapter } from '../lib/adapters/dsh/communication/adapter.js'
import { createCodexWakeHost } from '../lib/adapters/codex/delivery.js'
import { buildCommunicationTools } from '../lib/adapters/dsh/communication/tools.js'
import { startManagedCommunication, usesManagedCommunication } from '../lib/adapters/dsh/communication/managed.js'
import { createHttpTransport } from '../lib/adapters/dsh/communication/transport.js'
import { createDshCommunicationHost, registerQuestionDelegation } from '../lib/adapters/dsh/communication/wiring.js'
import { DESKTOP_COMMUNICATION_PATH, DESKTOP_MESSAGES_PATH, registerCommunicationUserRoutes } from '../lib/adapters/dsh/communication/user-routes.js'
import { eventFile } from '../lib/core/posts.js'
import { handoffPost } from '../lib/core/primitives.js'

const results = []
let failed = 0

async function scenario(name, fn) {
  try {
    await fn()
    results.push(`PASS ${name}`)
    console.log(`PASS ${name}`)
  } catch (error) {
    failed += 1
    results.push(`FAIL ${name}: ${error.message}`)
    console.error(`FAIL ${name}\n  ${error.stack || error.message}`)
  }
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'comm-http-'))
const entry = (to, from, operationId) => ({ sessionId: to, from, to, reason: 'test', operationId, at: '2026-11-01T00:00:00.000Z' })
const makePost = ({ postId, name, layer, project, owner, tenure }) => ({
  postId, name, layer, project, ownerSessionId: owner, since: '2026-11-01T00:00:00.000Z', by: 'test', note: '',
  createdAt: '2026-11-01T00:00:00.000Z', createdBy: 'test', revision: 1, lastOperationId: tenure,
  pendingHandoff: null, meta: {}, history: [entry(owner, 'session-0', tenure)],
  terminatedAt: null, terminatedBy: null, terminateNote: null,
})
const posts = [
  makePost({ postId: 'alpha:main', name: 'main', layer: 'project', project: 'alpha', owner: 'session-A', tenure: 'tenure-A1' }),
  makePost({ postId: 'alpha:p2', name: 'p2', layer: 'domain', project: 'alpha', owner: 'session-B', tenure: 'tenure-B1' }),
  makePost({ postId: 'alpha:p3', name: 'p3', layer: 'domain', project: 'alpha', owner: 'session-I', tenure: 'tenure-I1' }),
  makePost({ postId: 'gamma:main', name: 'main', layer: 'project', project: 'gamma', owner: 'session-G', tenure: 'tenure-G1' }),
  makePost({ postId: 'gamma:review', name: 'review', layer: 'domain', project: 'gamma', owner: 'session-K', tenure: 'tenure-K1' }),
  makePost({ postId: 'gamma:qa', name: 'qa', layer: 'domain', project: 'gamma', owner: 'session-Q', tenure: 'tenure-Q1' }),
]
fs.writeFileSync(
  path.join(dir, 'posts.json'),
  JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: {}, posts: Object.fromEntries(posts.map((p) => [p.postId, p])) }, null, 2),
)
fs.mkdirSync(path.join(dir, 'store'), { recursive: true })

const store = openCommunicationStore({
  databaseFile: path.join(dir, 'store', 'comm.sqlite'),
  stateDir: dir, clock: Date.now, leaseMs: 30_000, topology: 'star', hybridProjects: ['alpha'], hostIds: ['dsh'], warn: () => {},
})
const service = createCommunicationService({ store })
const token = `tok-${randomUUID()}`
const reader = randomUUID()
const manager = randomUUID()
const systemReader = randomUUID()
const gatewayToken = randomUUID()
const authorizeLocalOwner = createLocalOwnerAuthorizer({ stateDir: dir, gatewayToken, adapterToken: token })
const userGrants = new Map([
  [reader, { projects: ['alpha'], actorId: 'fixture-reader' }],
  [manager, { manageProjects: ['alpha'], actorId: 'fixture-user' }],
  [systemReader, { system: true }],
])
const server = createCommunicationServer({
  service, token, host: '127.0.0.1', port: 0, warn: () => {},
  authorizeUser: (request) => authorizeLocalOwner(request) ?? userGrants.get(request.headers.authorization?.replace(/^Bearer /, '')) ?? null,
})
const listening = await server.listen()
const instance = `dsh-http-${randomUUID().slice(0, 8)}`
const delivered = []
const receiptFailures = new Set()
const host = {
  running: true,
  async isOnline() { return true },
  async isRunning() { return { running: host.running, evidence: host.running ? 'running' : 'idle' } },
  async readEvents() { return [] },
  async deliver(sessionId, mode, message) { delivered.push({ sessionId, mode, message }); return { ok: true, reason: 'accepted-into-inbox' } },
  async wake() { return { ok: false, reason: 'no-wake-wiring' } },
}
function makeAdapter(name, hostOverrides = {}) {
  const journalFile = path.join(dir, 'journal', `${name}.json`)
  fs.mkdirSync(path.dirname(journalFile), { recursive: true })
  return createDshCommunicationAdapter({
    transport: createHttpTransport({
      endpoint: listening.url,
      token,
      instance: `${instance}-${name}`,
      fetchImpl(url, options) {
        const operation = new URL(url).pathname.split('/').at(-1)
        if (receiptFailures.has(operation)) return Promise.reject(new Error('simulated receipt outage'))
        return fetch(url, options)
      },
    }),
    host: { ...host, ...hostOverrides, journalFile },
    instance: `${instance}-${name}`, generation: 'gen-http-1', pollMs: 1000, warn: () => {},
  })
}

async function exerciseDesktopUserRoutes(messageId, revision, event) {
  const ownerCredential = randomUUID()
  const viewerCredential = randomUUID()
  const routes = new Map()
  const connection = {
    admit({ headers }) {
      const identity = headers.authorization?.replace(/^Bearer /, '')
      if (identity === ownerCredential) return { peer: { principal: { kind: 'owner' } } }
      if (identity === viewerCredential) return { peer: { principal: { kind: 'viewer' } } }
      return { rejection: 401 }
    },
  }
  const webServer = { register(route) { routes.set(route.path, route); return () => routes.delete(route.path) } }
  const ctx = { get: (name) => ({ connection, webServer })[name] }
  assert.throws(() => createLocalOwnerAuthorizer({ stateDir: dir, gatewayToken: token, adapterToken: token }), /不能复用/)
  const raw = { endpoint: listening.url, tokenEnv: 'ADAPTER_TEST', userGatewayTokenEnv: 'OWNER_TEST' }
  const cli = fileURLToPath(new URL('../bin/comm-service.mjs', import.meta.url))
  const checkDatabase = path.join(dir, 'check-only', 'comm.sqlite')
  const check = spawnSync(process.execPath, [cli, '--check', '--state-dir', dir,
    '--database', checkDatabase, '--token-env', raw.tokenEnv,
    '--user-gateway-token-env', raw.userGatewayTokenEnv], {
    env: { ADAPTER_TEST: token, OWNER_TEST: gatewayToken }, encoding: 'utf8', timeout: 10_000,
  })
  assert.equal(check.status, 0, 'the standalone service accepts the separate gateway credential')
  const config = JSON.parse(check.stdout)
  assert.equal(config.health.ledger, 'ok')
  assert.equal(fs.existsSync(path.dirname(checkDatabase)), false, '--check does not create a database directory')
  const missing = spawnSync(process.execPath, [cli, '--check', '--state-dir', path.join(dir, 'missing-ledger'),
    '--database', checkDatabase], { env: {}, encoding: 'utf8', timeout: 10_000 })
  assert.equal(missing.status, 1)
  assert.equal(JSON.parse(missing.stdout).health.ledger, 'missing')
  assert.equal(fs.existsSync(path.dirname(checkDatabase)), false)
  assert.equal(config.userGatewayEnabled, true)
  assert.equal(config.topology, 'hybrid', 'startup without an override defaults to hybrid')
  assert.throws(() => registerCommunicationUserRoutes(ctx, raw, { env: { ADAPTER_TEST: token, OWNER_TEST: token } }), /不能复用/)
  const dispose = registerCommunicationUserRoutes(ctx, raw, { env: { ADAPTER_TEST: token, OWNER_TEST: gatewayToken } })
  let routePeer
  const desktop = createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname
    const match = routes.get(pathname) ?? [...routes.values()].find((route) => route.kind === 'prefix' && pathname.startsWith(`${route.path}/`))
    if (match) void match.handler(req, res, routePeer)
    else res.writeHead(404).end()
  })
  await new Promise((resolve, reject) => desktop.once('error', reject).listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${desktop.address().port}`
  const route = `${origin}${DESKTOP_MESSAGES_PATH}`
  const ownerHeaders = { authorization: `Bearer ${ownerCredential}` }
  const action = (actionName, expectedRevision, requestOrigin = origin) => fetch(`${route}/${messageId}/${actionName}`, {
    method: 'POST', headers: { ...ownerHeaders, origin: requestOrigin, 'content-type': 'application/json' },
    body: JSON.stringify({ expectedRevision, operationId: `desktop-${actionName}`, actorId: 'submitted-by-browser' }),
  })
  const desktopApi = async (suffix, body) => {
    const response = await fetch(`${route}${suffix}`, body === undefined ? { headers: ownerHeaders } : {
      method: 'POST', headers: { ...ownerHeaders, origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }
  try {
    assert.equal((await fetch(`${route}?layer=project&project=alpha`, { headers: { authorization: `Bearer ${gatewayToken}` } })).status, 401)
    assert.equal((await fetch(`${route}/${messageId}`, { headers: { authorization: `Bearer ${viewerCredential}` } })).status, 403)
    routePeer = { principal: { kind: 'owner' } }
    const desktopListing = await fetch(`${route}?layer=project&project=alpha`)
    assert.equal(desktopListing.status, 200)
    assert.ok((await desktopListing.json()).messages.some((item) => item.messageId === messageId))
    routePeer = { principal: { kind: 'viewer' } }
    assert.equal((await fetch(`${route}?layer=project&project=alpha`, { headers: ownerHeaders })).status, 403)
    routePeer = undefined
    const listing = await fetch(`${route}?layer=project&project=alpha`, { headers: ownerHeaders })
    assert.equal(listing.status, 200)
    assert.ok((await listing.json()).messages.some((item) => item.messageId === messageId))
    assert.equal((await action('pause', revision, 'https://other.invalid')).status, 403)
    const paused = await action('pause', revision)
    assert.equal(paused.status, 200)
    assert.equal((await paused.json()).control.paused, true)
    const receipt = await fetch(`${route}/${messageId}/delivery`, { headers: ownerHeaders })
    assert.equal((await receipt.json()).timeline.at(-1).control.actorId, 'human:local')
    const resumed = await action('resume', revision + 1)
    assert.equal((await resumed.json()).control.paused, false)
    assert.equal((await fetch(`${route}/${messageId}/extra`, { headers: ownerHeaders })).status, 404)
    const settingsUrl = origin + '/api/dsh-domain-bridge/communication/v1/settings'
    const getSetting = async (name) => (await fetch(`${settingsUrl}/${name}?project=alpha`, { headers: ownerHeaders })).json()
    const writeSetting = async (name, input) => (await fetch(`${settingsUrl}/${name}`, {
      method: 'POST', headers: { ...ownerHeaders, origin, 'content-type': 'application/json' }, body: JSON.stringify(input),
    })).json()
    const eventPolicy = await getSetting('event-delivery')
    assert.deepEqual(eventPolicy.availablePolicies, ['inject', 'wake'])
    assert.equal((await writeSetting('event-delivery', { project: 'alpha', policy: 'wake' })).policy, 'wake')
    assert.equal((await getSetting('event-delivery')).policy, 'wake')
    await writeSetting('event-delivery', { project: 'alpha', policy: eventPolicy.policy })
    const postIds = ['alpha:p2', 'alpha:p3']
    const linked = await writeSetting('post-links', { project: 'alpha', operationId: 'desktop-link-posts', postIds, enabled: true })
    assert.equal(linked.enabled, true)
    assert.ok((await getSetting('post-links')).links.some((link) => link.postIds.join(',') === postIds.join(',')))
    await writeSetting('post-links', { project: 'alpha', operationId: 'desktop-unlink-posts', postIds, enabled: false })

    const scope = '?layer=project&project=alpha&includeDrafts=true'
    const initial = (await desktopApi(scope)).body.totals
    assert.equal((await desktopApi('/send-confirmation', { level: 'global', mode: 'confirm' })).body.inheritedFrom, 'global')
    assert.equal((await desktopApi('/send-confirmation?level=project&project=alpha')).body.mode, 'confirm')
    const submit = (message) => A.send({ exec: { agent: { id: 'session-A' } }, args: { target: 'alpha:p3', message } })
    const draft = await submit('Draft for UI review')
    const reject = await submit('Draft to reject')
    assert.equal(draft.status, 'pending-confirmation')
    const draftPath = `/${draft.messageId}/draft`
    const draftPage = (await desktopApi(`${scope}&postId=alpha%3Ap3&intent=task&state=pending-confirmation`)).body
    assert.equal(draftPage.messages.length, 2)
    assert.equal(draftPage.totals.pendingDrafts, initial.pendingDrafts + 2)
    assert.equal(draftPage.totals.total, initial.total + 2)
    const card = draftPage.messages.find((item) => item.messageId === draft.messageId)
    assert.equal(card.summary, 'Draft for UI review')
    assert.equal(card.kind, 'draft')
    assert.equal(card.control.canPause, false)
    assert.equal(card.review.canEdit, true)
    const detail = (await desktopApi(draftPath)).body
    assert.equal(detail.text, card.summary)
    assert.equal(detail.review.canConfirm, true)
    const edit = await desktopApi(draftPath, { expectedRevision: detail.revision, text: 'Reviewed body' })
    assert.equal(edit.body.revision, 2)
    assert.equal((await desktopApi(`/${draft.messageId}/confirm-send`, { expectedRevision: detail.revision })).status, 409)
    const confirmation = await desktopApi(`/${draft.messageId}/confirm-send`, { expectedRevision: edit.body.revision })
    assert.equal(confirmation.body.status, 'confirmed')
    assert.equal((await desktopApi(`/${draft.messageId}/confirm-send`, { expectedRevision: edit.body.revision })).body.replayed, true)
    const after = (await desktopApi(scope)).body
    const updated = after.messages.filter((item) => item.messageId === card.messageId)
    assert.equal(updated.length, 1)
    assert.equal(updated[0].kind, 'message')
    assert.equal(updated[0].cardAt, card.cardAt)
    assert.equal(updated[0].summary, 'Reviewed body')
    assert.equal(updated[0].control.canPause, true)
    assert.equal(after.totals.total, draftPage.totals.total)
    assert.equal(after.totals.pendingDrafts, initial.pendingDrafts + 1)
    const rejected = await desktopApi(`/${reject.messageId}/reject-send`, { expectedRevision: 1 })
    assert.equal(rejected.body.status, 'rejected')
    const workspace = await desktopApi('?layer=workspace&includeDrafts=true&limit=100')
    assert.ok(workspace.body.messages.some((item) => item.scope.project === 'gamma'))
    assert.ok(workspace.body.messages.some((item) => item.scope.layer === 'system'))
    assert.ok(!workspace.body.messages.some((item) => item.messageId === reject.messageId))
    assert.equal((await desktopApi(scope)).body.totals.total, initial.total + 1)

    const gateway = `${origin}${DESKTOP_COMMUNICATION_PATH}`
    const topologyUrl = `${gateway}/settings/topology`
    const topology = await fetch(`${topologyUrl}?level=project&project=alpha`, { headers: ownerHeaders })
    const projectTopology = await topology.json()
    assert.equal(projectTopology.effectiveMode, 'hybrid')
    const topologyWrite = await fetch(topologyUrl, { method: 'POST', headers: { ...ownerHeaders, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ level: 'project', project: 'alpha', mode: 'hybrid', expectedRevision: projectTopology.revision }) })
    assert.equal((await topologyWrite.json()).configuredMode, 'hybrid')
    const baselineResponse = await fetch(`${gateway}/activity?layer=project&project=alpha`, { headers: ownerHeaders })
    const baseline = await baselineResponse.json()
    assert.equal(baseline.baseline, true)
    assert.deepEqual(baseline.entries, [])
    const liveDraft = await submit('A new draft after the activity baseline')
    const deltaResponse = await fetch(`${gateway}/activity?${new URLSearchParams({ layer: 'project', project: 'alpha', after: baseline.cursor })}`,
      { headers: ownerHeaders })
    const delta = await deltaResponse.json()
    assert.equal(delta.entries.length, 1)
    assert.equal(delta.entries[0].type, 'message.changed')
    assert.equal(delta.entries[0].messageId, liveDraft.messageId)
    assert.equal(delta.entries[0].signals, undefined)
    const runtimeResponse = await fetch(`${gateway}/runtime`, { headers: ownerHeaders })
    assert.equal(runtimeResponse.status, 200)
    const runtime = await runtimeResponse.json()
    assert.equal(runtime.pid, process.pid)
    assert.equal(runtime.ledger, 'ok')
    assert.ok(runtime.counts.messages > 0)
    const day = new Intl.DateTimeFormat('sv-SE').format(new Date(event.recordedAt))
    const eventScope = '?layer=project&project=alpha'
    const eventFeed = await fetch(`${gateway}/events${eventScope}&category=work&date=${day}&limit=100`, { headers: ownerHeaders })
    assert.equal(eventFeed.status, 200)
    assert.ok((await eventFeed.json()).events.some((row) => row.eventId === event.eventId))
    const eventDetails = await fetch(`${gateway}/events/${event.eventId}${eventScope}`, { headers: ownerHeaders })
    const workEvent = await eventDetails.json()
    assert.equal(workEvent.event.eventId, event.eventId)
    assert.equal(workEvent.control.canArchive, true)
    const relation = await fetch(`${gateway}/events/${event.eventId}/relations${eventScope}`, { headers: ownerHeaders })
    assert.equal((await relation.json()).sourceMessageId, event.sourceMessageId)
    const notices = await fetch(`${gateway}/events/${event.eventId}/notifications${eventScope}`, { headers: ownerHeaders })
    assert.equal(notices.status, 200)
    assert.ok(Array.isArray((await notices.json()).notifications))
    const unauthorized = await fetch(`${listening.url}/api/v1/events/${event.eventId}${eventScope}`, {
      headers: { authorization: `Bearer ${token}` },
    })
    assert.equal(unauthorized.status, 401)
    const archiveEvent = (confirmed) => fetch(`${gateway}/events/${event.eventId}/archive${eventScope}`, {
      method: 'POST', headers: { ...ownerHeaders, origin, 'content-type': 'application/json' },
      body: JSON.stringify({ operationId: 'desktop-archive-event', confirmed }),
    })
    assert.equal((await archiveEvent(false)).status, 400)
    const archive = await archiveEvent(true)
    assert.equal(archive.status, 200)
    assert.equal((await archive.json()).control.archived, true)
    const replay = await archiveEvent(true)
    const replayReceipt = await replay.json()
    assert.equal(replay.status, 200, JSON.stringify(replayReceipt))
    assert.equal(replayReceipt.replayed, true)
    const archivedFeed = await fetch(`${gateway}/events${eventScope}&category=work&date=${day}&limit=100`, { headers: ownerHeaders })
    assert.ok(!(await archivedFeed.json()).events.some((row) => row.eventId === event.eventId))
    const preservedRelation = await fetch(`${gateway}/events/${event.eventId}/relations${eventScope}`, { headers: ownerHeaders })
    assert.equal((await preservedRelation.json()).sourceMessageId, event.sourceMessageId)
    assert.equal((await desktopApi(`/${event.sourceMessageId}`)).status, 200)

    const gatewayUser = (suffix, body, credential = ownerHeaders) => fetch(gateway + suffix, body === undefined
      ? { headers: credential } : {
        method: 'POST', headers: { ...credential, origin, 'content-type': 'application/json' }, body: JSON.stringify(body),
      })
    const approvals = '/approvals?project=alpha'
    const pendingReview = B.reviewNativeRequest({
      exec: { agent: { id: 'session-B' } }, kind: 'user-question', bindingId: 'integration-gate',
      questions: [{ id: 'q', question: 'May this reach the user?' }], timeoutMs: 4_000,
    })
    let approval
    const waitUntil = Date.now() + 3_000
    while (!approval && Date.now() < waitUntil) {
      const reply = await gatewayUser(approvals)
      assert.equal(reply.status, 200)
      approval = (await reply.json()).approvals.find((row) => row.kind === 'user-question')
      if (!approval) await new Promise((resolve) => setTimeout(resolve, 30))
    }
    assert.ok(approval)
    assert.equal((await gatewayUser(`/approvals/${approval.requestId}`, undefined,
      { authorization: `Bearer ${viewerCredential}` })).status, 403)
    const decision = await gatewayUser(`/approvals/${approval.requestId}/decision`, { operationId: 'desktop-gate', decision: 'allow-user' })
    assert.equal(decision.status, 200, JSON.stringify(await decision.clone().json()))
    assert.equal((await pendingReview).decision, 'allow-user')
    const review = await (await gatewayUser(`/approvals/${approval.requestId}`)).json()
    assert.deepEqual(review.audit.map(({ action }) => action), ['open', 'decide', 'consume'])

    const hooks = '/management/hooks'
    const hookResponse = await gatewayUser(hooks, { targetPostId: 'alpha:p3', operationId: 'desktop-management-hook',
      match: { eventTypes: ['task.blocked'] } })
    assert.equal(hookResponse.status, 200, JSON.stringify(await hookResponse.clone().json()))
    const hook = await hookResponse.json()
    assert.equal((await (await gatewayUser(`${hooks}/${hook.hookId}${eventScope}`)).json()).item.canRevoke, true)
    const foreignHook = await gatewayUser(`${hooks}/${hook.hookId}?layer=project&project=beta`)
    assert.ok([403, 404].includes(foreignHook.status))
    const lookup = (postId) => '/post-hooks?postId=' + encodeURIComponent(postId)
    const incoming = await (await gatewayUser(lookup('alpha:p3'))).json()
    const outgoing = await (await gatewayUser(lookup('alpha:p2'))).json()
    assert.deepEqual(incoming.relations.find((row) => row.hookId === hook.hookId), {
      hookId: hook.hookId, direction: 'in', kind: 'project', from: { project: 'alpha' }, to: { postId: 'alpha:p3' },
      eventTypes: ['task.blocked'], disclosureId: null,
    })
    assert.deepEqual(outgoing.relations.find((row) => row.hookId === hook.hookId)?.from, { postId: 'alpha:p2' })
    assert.equal((await fetch(listening.url + '/api/v1' + lookup('gamma:main'), {
      headers: { authorization: 'Bearer ' + reader },
    })).status, 404)
    const revoke = await gatewayUser(`${hooks}/${hook.hookId}/revoke`, { operationId: 'desktop-management-revoke' })
    assert.equal((await revoke.json()).status, 'revoked')
    assert.ok(!(await (await gatewayUser(lookup('alpha:p3'))).json()).relations.some((row) => row.hookId === hook.hookId))
    const reverse = await (await gatewayUser(`/messages/${event.sourceMessageId}/events`)).json()
    assert.ok(reverse.events.some((row) => row.eventId === event.eventId))
    for (const resource of ['disclosures', 'task-waits', 'artifacts']) {
      assert.ok(Array.isArray((await (await gatewayUser('/management/' + resource + eventScope)).json()).items))
    }
    const disclosureResponse = await gatewayUser('/management/disclosures', {
      operationId: 'desktop-disclose', eventId: event.eventId, fields: ['taskId'],
    })
    assert.equal(disclosureResponse.status, 200, JSON.stringify(await disclosureResponse.clone().json()))
    const disclosure = await disclosureResponse.json()
    const systemDetail = await gatewayUser('/management/disclosures/' + disclosure.disclosureId + '?layer=system')
    assert.deepEqual((await systemDetail.json()).item.fields, ['taskId'])
    const revokeDisclosure = await gatewayUser('/management/disclosures/' + disclosure.disclosureId + '/revoke', { operationId: 'desktop-revoke-disclosure' })
    assert.equal((await revokeDisclosure.json()).status, 'revoked')
  } finally {
    dispose()
    const closed = new Promise((resolve) => desktop.close(resolve))
    desktop.closeAllConnections()
    await closed
  }
  assert.equal(routes.size, 0)
}

const A = makeAdapter('a')
const B = makeAdapter('b')
const I = makeAdapter('i')
const G = makeAdapter('g')
const K = makeAdapter('k')
const { listCurrentRoleSessions } = createDshCommunicationHost({
  agents: { list: () => [{ id: 'session-J', cwd: 'D:/alpha' }, { id: 'session-unassigned' }] },
}, { stateDir: dir })
const J = makeAdapter('j', { listCurrentRoleSessions })

async function verifyCrossProjectDisclosure() {
  const main = { agent: { id: 'session-G' } }
  const hook = buildCommunicationTools(G).find((tool) => tool.name === 'comm_create_event_hook')
  const configured = await hook.execute({
    scope: { layer: 'system' }, targetPostId: 'gamma:main', match: { eventTypes: ['task.progressed'] }, grant: { content: 'body' },
  }, main)
  assert.equal(configured.ok, true, JSON.stringify(configured))
  assert.deepEqual(configured.scope, { layer: 'system' })
  const event = await B.publishWorkEvent({
    exec: { agent: { id: 'session-B' } }, args: { eventType: 'task.progressed', taskId: 'private-alpha-task', summary: 'Approved progress' },
  })
  const approved = await A.changeWorkEventDisclosure({
    exec: { agent: { id: 'session-A' } }, args: { eventId: event.eventId, fields: ['summary'] },
  })
  assert.equal(approved.notifications, 1, JSON.stringify(approved))
  const args = { disclosureId: approved.disclosureId, targetPostId: 'gamma:review', grant: { content: 'body' } }
  assert.equal((await hook.execute(args, main)).reason, 'disclosure-not-received')
  await K.directory({ exec: { agent: { id: 'session-K' } } })
  const before = delivered.length
  await G.tick()
  const systemNotice = delivered.slice(before).find((row) => row.message.source.disclosureId === approved.disclosureId)
  assert.equal(systemNotice?.sessionId, 'session-G')
  assert.equal(systemNotice.message.source.stage, 'system')
  assert.match(systemNotice.message.content[0].text, /Approved progress/)
  assert.doesNotMatch(systemNotice.message.content[0].text, /private-alpha-task/)
  assert.doesNotMatch(systemNotice.message.content[0].text, new RegExp(event.eventId))
  const forwarded = await hook.execute(args, main)
  assert.equal(forwarded.ok, true, JSON.stringify(forwarded))
  assert.equal(forwarded.notifications, 1)
  assert.deepEqual(forwarded.scope, { layer: 'project', project: 'gamma' })
  const projectGrants = { projects: ['gamma'] }
  const receive = service.queryPostHooks({ postId: 'gamma:review' }, projectGrants).relations
  assert.deepEqual(receive.find((row) => row.kind === 'forwarded'), {
    hookId: forwarded.hookId, direction: 'in', kind: 'forwarded', from: { postId: 'gamma:main' },
    to: { postId: 'gamma:review' }, eventTypes: ['task.progressed'], disclosureId: approved.disclosureId,
  })
  const sender = service.queryPostHooks({ postId: 'gamma:main' }, { ...projectGrants, system: true }).relations
  assert.ok(sender.some((row) => row.kind === 'system' && row.direction === 'in' && row.from.system === true))
  assert.ok(sender.some((row) => row.hookId === forwarded.hookId && row.direction === 'out'))
  await K.tick()
  await K.tick()
  const all = delivered.slice(before).filter((row) => row.message.source.disclosureId === approved.disclosureId)
  assert.deepEqual(all.map((row) => [row.sessionId, row.message.source.stage]), [['session-G', 'system'], ['session-K', 'forwarded']])
  assert.match(all[1].message.content[0].text, /Approved progress/)
  assert.doesNotMatch(all[1].message.content[0].text, /private-alpha-task/)
  const systemTrace = service.queryWorkEventNotifications({ eventId: approved.disclosureId, scope: { layer: 'system' } }, { system: true })
  assert.equal(systemTrace.notifications[0].sourcePostId, null, 'system disclosure cannot reveal the source role')
  const forwardTrace = service.queryWorkEventNotifications({ eventId: approved.disclosureId, scope: forwarded.scope }, projectGrants)
  assert.equal(forwardTrace.notifications[0].sourcePostId, 'gamma:main', 'forwarding role is known only in the receiving project')
}

async function verifyTaskDependencies() {
  const producer = { agent: { id: 'session-B' } }
  const consumer = { agent: { id: 'session-J' } }
  const artifact = buildCommunicationTools(B).find((tool) => tool.name === 'comm_artifact')
  const task = buildCommunicationTools(J).find((tool) => tool.name === 'comm_task_wait')
  const address = { artifactId: 'http-api-spec', version: 'v1' }
  const event = await B.publishWorkEvent({
    exec: producer, args: { eventType: 'task.started', taskId: 'http-backend', summary: 'UPSTREAM-NOTES-NOT-IN-DEPENDENCY' },
  })
  assert.equal(event.ok, true)
  const registered = await artifact.execute({ action: 'register', taskId: 'http-backend', ...address }, producer)
  assert.equal(registered.artifact?.state, 'registered', JSON.stringify(registered))
  const waiting = await task.execute({ action: 'wait', taskId: 'http-frontend', requirements: [address], policy: 'wake' }, consumer)
  assert.equal(waiting.wait?.state, 'waiting', JSON.stringify(waiting))
  const result = await artifact.execute({ action: 'ready', ...address }, producer)
  assert.equal(result.readyTasks, 1, JSON.stringify(result))
  const status = await task.execute({ action: 'get', taskId: 'http-frontend' }, consumer)
  assert.equal(status.state, 'ready', JSON.stringify(status))
  const before = delivered.length
  for (let i = 0; i < 5; i += 1) await J.delivery.tick()
  const notices = delivered.slice(before).filter((row) => row.message.source.waitId === waiting.wait.waitId)
  assert.equal(notices.length, 1)
  assert.equal(notices[0].sessionId, 'session-J')
  assert.equal(notices[0].mode, 'followup')
  assert.match(notices[0].message.content[0].text, /task\.ready.*\n.*http-frontend[\s\S]*http-api-spec/)
  assert.doesNotMatch(notices[0].message.content[0].text, /UPSTREAM-NOTES-NOT-IN-DEPENDENCY|comm_ack/)
}


async function exerciseCodexPush() {
  const threadId = randomUUID()
  const actorId = 'codex-' + threadId
  const postId = 'alpha:p4'
  const tenure = 'codex-http-tenure'
  const receiver = makePost({ postId, name: 'codex', layer: 'domain', project: 'alpha', owner: actorId, tenure })
  receiver.meta.codexRelay = { threadId, operationId: tenure }
  const file = path.join(dir, 'posts.json')
  const ledger = JSON.parse(fs.readFileSync(file, 'utf8'))
  ledger.posts[postId] = receiver
  fs.writeFileSync(file, JSON.stringify(ledger))
  const prompts = []
  let available = true
  const codexWake = createCodexWakeHost({
    stateDir: dir, platform: 'win32', threadState: async () => 'available',
    desktopSender: async () => async (thread, text) => {
      assert.equal(thread, threadId)
      if (!available) return 'unavailable'
      prompts.push(text)
      return 'accepted'
    },
  })
  const D = makeAdapter('codex-active', { codexWake })
  const main = { agent: { id: 'session-A', cwd: 'D:/alpha' } }
  const send = (target, message, policy) => A.send({ exec: main, args: { target, message, policy } })
  const grants = { projects: ['alpha'] }
  try {
    const postMessage = await send(postId, 'Default queued message')
    const sessionMessage = await send(actorId, 'Direct session message', 'queue')
    for (const item of [postMessage, sessionMessage]) {
      assert.equal(item.status, 'accepted', JSON.stringify(item))
      assert.equal((await D.tick({ autoDeliver: false })).processed, 1)
      const receipt = service.queryMessageDelivery(item, grants)
      assert.equal(receipt.actualDeliveryMethod, 'codex-desktop')
      assert.equal(receipt.received, false)
      assert.ok(prompts.at(-1).startsWith('[msg:' + item.messageId + ']'))
      assert.ok(prompts.at(-1).includes('comm-ack --state-dir'))
    }
    available = false
    const unavailable = await send(postId, 'Retry on definite non-submission')
    await D.tick({ autoDeliver: false })
    assert.equal(service.queryMessageDelivery(unavailable, grants).deliveryState, 'queued')
    assert.equal(prompts.length, 2)
    service.pauseMessageDelivery({ messageId: unavailable.messageId, expectedRevision: 0, operationId: 'pause-codex-fixture' },
      { actorId: 'fixture-owner', manageProjects: ['alpha'] })
    available = true

    for (const [eventType, policy] of [['task.progressed', 'inject'], ['task.blocked', 'wake']]) {
      const hook = await A.createEventHook({ exec: main, args: {
        targetPostId: postId, match: { eventTypes: [eventType] }, policy,
      } })
      assert.equal(hook.ok, true, JSON.stringify(hook))
      const publish = buildCommunicationTools(J).find((tool) => tool.name === 'comm_publish_work_event')
      const event = await publish.execute({ eventType, taskId: 'codex-push-fixture', summary: 'Codex delivery ' + policy },
        { agent: { id: 'session-J' } })
      assert.equal(event.ok, true, JSON.stringify(event))
    }
    assert.equal((await D.tick({ autoDeliver: false })).processed, 1)
    assert.equal(prompts.length, 3)
    assert.ok(prompts[2].startsWith('[ntf:'))
    assert.ok(!prompts[2].includes('comm-ack'))
    const notifications = store.inspect().deliveries.filter((row) => row.target_post === postId && row.kind === 'event')
    assert.equal(notifications.find((row) => row.policy === 'inject')?.attempts, 0)
    assert.equal(notifications.find((row) => row.policy === 'wake')?.state, 'delivered')
  } finally {
    D.stop()
  }
}

async function run() {
  const nativeAbort = new AbortController()
  try {
  const sent = await A.send({
    exec: { agent: { id: 'session-A', cwd: 'D:/alpha' } },
    args: { target: 'alpha:p3', message: 'HTTP integration one', policy: 'queue', intent: 'task' },
  })
  assert.equal(sent.ok, true)
  assert.equal(sent.status, 'accepted')
  assert.match(sent.messageId, /^msg_/)

  const denied = await B.send({
    exec: { agent: { id: 'session-B', cwd: 'D:/alpha' } },
    args: { target: 'alpha:p3', message: 'should be denied' },
  })
  assert.equal(denied.ok, false)
  assert.equal(denied.reason, 'hybrid-link-required')

  const toolsA = buildCommunicationTools(A)
  const setLink = toolsA.find((tool) => tool.name === 'comm_set_post_link')
  const listLinks = toolsA.find((tool) => tool.name === 'comm_list_post_links')
  const link = { project: 'alpha', postIds: ['alpha:p2', 'alpha:p3'] }
  const main = { agent: { id: 'session-A' } }
  assert.equal((await setLink.execute({ ...link, enabled: true }, main)).enabled, true)
  const configuredLinks = await listLinks.execute({ project: 'alpha' }, main)
  assert.equal(configuredLinks.topology, 'hybrid')
  assert.deepEqual(configuredLinks.links.map((row) => row.postIds), [link.postIds])
  const linkedDirectory = await B.directory({ exec: { agent: { id: 'session-B' } } })
  assert.equal(linkedDirectory.sessions.find((row) => row.sessionId === 'session-I').canMessage, true)
  assert.equal((await setLink.execute({ ...link, enabled: false }, main)).enabled, false)
  assert.deepEqual((await listLinks.execute({ project: 'alpha' }, main)).links, [])

  const dirI = await I.directory({ exec: { agent: { id: 'session-I' } }, args: {} })
  assert.equal(dirI.ok, true)
  assert.ok(dirI.posts.some((post) => post.postId === 'alpha:p3'))

  host.running = true
  const tick1 = await I.tick()
  assert.equal(tick1.processed, 1)
  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].mode, 'followup')
  assert.ok(delivered[0].message.content[0].text.includes(`[msg:${sent.messageId}]`))
  assert.equal(store.inspect().deliveries.find((row) => row.message_id === sent.messageId).state, 'delivered')
  const firstReceipt = service.queryMessageDelivery(sent, { projects: ['alpha'] })
  assert.equal(firstReceipt.actualDeliveryMethod, 'followup')
  assert.equal(firstReceipt.received, false)
  assert.equal(service.getMessage(sent, { projects: ['alpha'] }).message.received, false)
  assert.equal(firstReceipt.receiverSessionId, null, 'host acceptance alone does not prove receipt in the conversation')

  const acked = await I.ack({ exec: { agent: { id: 'session-I' } }, args: { messageId: sent.messageId } })
  assert.equal(acked.ok, true)
  assert.equal(acked.state, 'acknowledged')
  assert.equal(store.inspect().messages.find((row) => row.id === sent.messageId).status, 'acknowledged')
  assert.equal(service.queryMessageDelivery(sent, { projects: ['alpha'] }).receiverSessionId, null)
  const confirmedReceipt = service.queryMessageDelivery(sent, { actorId: 'fixture-user', manageProjects: ['alpha'] })
  assert.equal(confirmedReceipt.actualDeliveryMethod, 'followup', 'the delivery method survives the agent acknowledgment')
  assert.equal(confirmedReceipt.receiverSessionId, 'session-I')
  assert.equal(confirmedReceipt.received, true)
  assert.equal(service.getMessage(sent, { projects: ['alpha'] }).message.received, true)
  const reportSource = buildCommunicationTools(I).find((tool) => tool.name === 'comm_publish_work_event')
  const traced = await reportSource.execute({
    eventType: 'task.started', taskId: 'trace-http-task', summary: 'Work started from the delivered role message', sourceMessageId: sent.messageId,
  }, { agent: { id: 'session-I' } })
  assert.equal(traced.sourceMessageId, sent.messageId, JSON.stringify(traced))
  assert.equal(service.queryMessageWorkEvents({ messageId: sent.messageId }, { projects: ['alpha'] }).events[0].eventId, traced.eventId)
  assert.equal(service.getWorkEvent({ eventId: traced.eventId, scope: traced.scope }, { projects: ['alpha'] }).event.source.messageId, sent.messageId)

  // Online idle DSH accepts an ordinary queued message without running a model turn.
  host.running = false
  const sent2 = await A.send({
    exec: { agent: { id: 'session-A', cwd: 'D:/alpha' } },
    args: { target: 'alpha:p3', message: 'queued while idle', policy: 'queue' },
  })
  const before = delivered.length
  const tickIdle = await I.tick()
  assert.equal(tickIdle.processed, 1)
  assert.equal(delivered.length, before + 1)
  assert.equal(delivered.at(-1).mode, 'inject')
  const idleReceipt = service.queryMessageDelivery(sent2, { projects: ['alpha'] })
  assert.equal(idleReceipt.deliveryState, 'delivered')
  assert.equal(idleReceipt.actualDeliveryMethod, 'inject')
  assert.equal(idleReceipt.received, false)

  // 模拟 report 不可达，真实核心必须接受工具领取的租约兜底。
  host.running = false
  const sent3 = await A.send({
    exec: { agent: { id: 'session-A', cwd: 'D:/alpha' } },
    args: { target: 'alpha:p3', message: 'pending pull', policy: 'queue' },
  })
  receiptFailures.add('delivery.report')
  const pending = await I.messages({ exec: { agent: { id: 'session-I' } }, args: { pending: true } })
  assert.equal(pending.ok, true)
  const item = pending.messages.find((row) => row.messageId === sent3.messageId)
  assert.ok(item)
  assert.ok(item.deliveryId)
  assert.ok(item.attemptId)
  assert.equal(item.state, 'delivered')
  assert.equal(pending.warnings.length, 0)
  assert.equal(store.inspect().deliveries.find((row) => row.message_id === sent3.messageId).state, 'delivered')

  receiptFailures.add('delivery.finish')
  const sent4 = await A.send({
    exec: { agent: { id: 'session-A', cwd: 'D:/alpha' } },
    args: { target: 'alpha:p3', message: 'pending pull without receipt', policy: 'queue' },
  })
  const unconfirmed = await I.messages({ exec: { agent: { id: 'session-I' } }, args: { pending: true } })
  assert.equal(unconfirmed.ok, true)
  assert.equal(unconfirmed.messages.some((row) => row.messageId === sent4.messageId), false)
  assert.ok(unconfirmed.warnings.some((warning) => warning.startsWith('report-failed:')))
  assert.equal(store.inspect().deliveries.find((row) => row.message_id === sent4.messageId).state, 'submitting')
  receiptFailures.clear()

  const publish = buildCommunicationTools(B).find((tool) => tool.name === 'comm_publish_work_event')
  const event = await publish.execute({
    eventType: 'task.progressed', taskId: 'http-task', summary: 'Verified the integration path',
    actor: { principal: { type: 'session', id: 'session-A' } }, scope: { layer: 'system' },
  }, { agent: { id: 'session-B' } })
  assert.equal(event.ok, true, JSON.stringify(event))
  const date = path.basename(eventFile(dir, new Date(event.recordedAt)), '.jsonl')
  const view = service.queryWorkEvents({ date, scope: { layer: 'project', project: 'alpha' } }, { projects: ['alpha'] })
  assert.equal(view.events[0].eventId, event.eventId)
  assert.equal(view.events[0].source.postId, 'alpha:p2')
  assert.equal(view.events[0].source.sessionId, 'session-B')
  const systemFilter = { date, scope: { layer: 'system' } }
  const systemGrants = { system: true }
  const [disclose, revokeDisclosure] = buildCommunicationTools(A).filter((tool) =>
    ['comm_disclose_work_event', 'comm_revoke_event_disclosure'].includes(tool.name),
  )
  const approved = await disclose.execute({ eventId: event.eventId, fields: ['taskId'] }, { agent: { id: 'session-A' } })
  assert.equal(approved.status, 'active', JSON.stringify(approved))
  assert.deepEqual(service.queryWorkEvents(systemFilter, systemGrants).events[0].payload, { taskId: 'http-task' })
  const revokedDisclosure = await revokeDisclosure.execute({ disclosureId: approved.disclosureId }, { agent: { id: 'session-A' } })
  assert.equal(revokedDisclosure.status, 'revoked', JSON.stringify(revokedDisclosure))
  assert.deepEqual(service.queryWorkEvents(systemFilter, systemGrants).events, [])
  const hook = await A.createEventHook({
    exec: { agent: { id: 'session-A', cwd: 'D:/alpha' } },
    args: { targetPostId: 'alpha:p3', match: { eventTypes: ['task.blocked'] }, grant: { content: 'body' }, policy: 'inject' },
  })
  assert.equal(hook.ok, true, JSON.stringify(hook))
  assert.match(hook.hookId, /^hook_/)
  assert.deepEqual(listCurrentRoleSessions(), [], 'live unassigned sessions are not discovered')

  await I.directory({ exec: { agent: { id: 'session-I' } }, args: {} })
  const beforeEvent = delivered.length
  const published = await B.publishWorkEvent({
    exec: { agent: { id: 'session-B', cwd: 'D:/alpha' } },
    args: { eventType: 'task.blocked', taskId: 'http-task-evt', summary: 'SECRET-EVENT-BODY' },
  })
  assert.equal(published.ok, true, JSON.stringify(published))
  assert.ok((published.notifications || 0) >= 1, JSON.stringify(published))
  const handoff = handoffPost(dir, {
    actorSessionId: 'session-I', postId: 'alpha:p3', toSessionId: 'session-J',
    expectedRevision: 1, operationId: 'handoff-event-1', reason: 'acceptance handoff',
  })
  assert.equal(handoff.wrote, true, JSON.stringify(handoff))
  const ledgerAfterHandoff = JSON.parse(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'))
  assert.equal(ledgerAfterHandoff.posts['alpha:p3'].ownerSessionId, 'session-J')
  for (let i = 0; i < 6; i += 1) await I.delivery.tick()
  const oldOwnerEvent = delivered.slice(beforeEvent).find((row) => row.sessionId === 'session-I' && row.message.content[0].text.startsWith('[ntf:'))
  assert.equal(oldOwnerEvent, undefined, 'old owner must not receive [ntf:]')
  assert.equal(store.inspect().sessions.some((row) => row.session === 'session-J'), false)
  for (let i = 0; i < 6; i += 1) await J.delivery.tick()
  assert.equal(store.inspect().sessions.some((row) => row.session === 'session-J' && row.cwd === 'D:/alpha'), true)
  assert.equal(store.inspect().sessions.some((row) => row.session === 'session-unassigned'), false)
  const eventRows = delivered.slice(beforeEvent).filter((row) => row.sessionId === 'session-J' && row.message.content[0].text.startsWith('[ntf:'))
  assert.equal(eventRows.length, 1, 'new owner receives the event exactly once')
  const eventRow = eventRows[0]
  const eventText = eventRow.message.content[0].text
  assert.ok(eventText.includes('SECRET-EVENT-BODY'), eventText)
  assert.equal(eventText.includes('comm_ack'), false)
  assert.equal(eventRow.message.source.kind, 'dsh-domain-bridge')
  const eventDelivery = () => store.inspect().deliveries.find((row) => row.kind === 'event' && row.hook_id === hook.hookId)
  assert.equal(eventDelivery().state, 'delivered', 'an idle inject is accepted before a model step starts')
  const seen = { type: 'user/message', seq: 42, data: eventRow.message }
  J.delivery.observeSessionEvent('session-I', seen)
  J.delivery.observeSessionEvent('session-J', { ...seen, data: { ...seen.data, source: { kind: 'user' } } })
  await J.delivery.tick()
  assert.equal(eventDelivery().state, 'delivered', 'unmatched session or source must not report visibility')
  J.delivery.observeSessionEvent('session-J', seen)
  receiptFailures.add('delivery.report')
  await J.delivery.tick()
  assert.equal(eventDelivery().state, 'delivered', 'a failed receipt is retained for retry')
  assert.equal(J.journal.attempt(eventDelivery().id).state, 'delivered')
  receiptFailures.delete('delivery.report')
  await J.delivery.tick()
  assert.equal(eventDelivery().state, 'visible')
  assert.equal(JSON.parse(eventDelivery().evidence).last.value.seq, 42)
  assert.equal(J.journal.attempt(eventDelivery().id).state, 'visible')
  const afterFirst = delivered.length
  for (let i = 0; i < 6; i += 1) await J.delivery.tick()
  assert.equal(delivered.length, afterFirst, 'same event must not be delivered twice')

  const revoked = await A.revokeEventHook({ exec: { agent: { id: 'session-A' } }, args: { hookId: hook.hookId } })
  assert.equal(revoked.ok, true, JSON.stringify(revoked))
  const afterRevoke = delivered.length
  await B.publishWorkEvent({
    exec: { agent: { id: 'session-B', cwd: 'D:/alpha' } },
    args: { eventType: 'task.blocked', taskId: 'http-task-evt-2', summary: 'SHOULD-NOT-DELIVER' },
  })
  for (let i = 0; i < 6; i += 1) await J.delivery.tick()
  assert.equal(delivered.length, afterRevoke, 'revoked hook must not deliver')
  service.setProjectEventDeliveryDefaults({ project: 'alpha', policy: 'wake' }, { manageProjects: ['alpha'] })
  const summaryHook = await A.createEventHook({
    exec: { agent: { id: 'session-A' } },
    args: { targetPostId: 'alpha:p3', match: { eventTypes: ['task.completed'] } },
  })
  assert.equal(summaryHook.ok, true, JSON.stringify(summaryHook))
  assert.equal(summaryHook.policy, 'wake')
  assert.equal(summaryHook.policySource, 'project-default')
  const beforeSummary = delivered.length
  await B.publishWorkEvent({
    exec: { agent: { id: 'session-B' } },
    args: { eventType: 'task.completed', taskId: 'http-task-summary', summary: 'SUMMARY-SECRET' },
  })
  for (let i = 0; i < 6; i += 1) await J.delivery.tick()
  const summaryRow = delivered.slice(beforeSummary).find((row) => row.message.content[0].text.startsWith('[ntf:'))
  assert.ok(summaryRow, 'summary notification not delivered')
  assert.equal(summaryRow.mode, 'followup')
  assert.equal(summaryRow.message.content[0].text.includes('SUMMARY-SECRET'), false)

  await verifyCrossProjectDisclosure()
  await verifyTaskDependencies()

  const reviewer = { actorId: 'local-reviewer', manageProjects: ['alpha'] }
  const setting = { level: 'project', project: 'alpha' }
  service.setSendConfirmationSettings({ ...setting, mode: 'confirm' }, reviewer)
  const heldArgs = { target: 'alpha:main', message: 'Draft before review', policy: 'inject', operationId: 'http-held' }
  const held = await B.send({ exec: { agent: { id: 'session-B' } }, args: heldArgs })
  assert.equal(held.status, 'pending-confirmation')
  assert.equal(held.delivery, null)
  assert.equal(store.inspect().deliveries.some((row) => row.message_id === held.messageId), false)
  const draft = service.editSendDraft({ messageId: held.messageId, expectedRevision: 1, text: 'Approved wording' }, reviewer)
  assert.equal(service.confirmSendDraft({ messageId: held.messageId, expectedRevision: draft.revision }, reviewer).receipt.status, 'accepted')
  const release = await B.send({ exec: { agent: { id: 'session-B' } }, args: heldArgs })
  assert.equal(release.status, 'accepted')
  assert.equal(release.replayed, true)
  for (let step = 0; step < 24 && (await A.tick()).processed; step += 1) { /* drain the finite project-main queue */ }
  const releasedRows = delivered.filter((item) => item.message.content[0].text.includes(`[msg:${held.messageId}]`))
  assert.equal(releasedRows.length, 1)
  assert.match(releasedRows[0].message.content[0].text, /Approved wording/)
  const oversight = delivered.find((item) => item.sessionId === 'session-A' && item.mode === 'followup' &&
    item.message.content[0].text.includes('系统已为以下岗位安排投递：alpha:p3'))
  assert.ok(oversight, 'the main sees existing automatic recipients in a separate wake notification')
  service.setSendConfirmationSettings({ ...setting, mode: null }, reviewer)

  const ledgerFile = path.join(dir, 'posts.json')
  const ledger = JSON.parse(fs.readFileSync(ledgerFile, 'utf8'))
  ledger.posts['beta:main'] = makePost({
    postId: 'beta:main', name: 'main', layer: 'project', project: 'beta', owner: 'session-B', tenure: 'tenure-beta-main',
  })
  fs.writeFileSync(ledgerFile, JSON.stringify(ledger))

  const requester = createHttpTransport({ endpoint: listening.url, token, instance: B.instance })
  const requesterActor = {
    principal: { type: 'session', id: 'session-B' },
    host: { id: 'dsh', instance: B.instance },
    authentication: { method: 'host-attested' }, generation: B.generation,
  }
  const questions = [{ id: 'scope', question: 'TEST-QUESTION-BODY', options: [{ label: 'Use existing' }, { label: 'Create new' }] }]
  let handleQuestion
  registerQuestionDelegation({
    on(name, handler, options) {
      assert.equal(name, 'user-questions/request')
      assert.equal(options.prepend, true)
      handleQuestion = handler
      return () => {}
    },
  }, { adapter: B, stateDir: dir, projects: ['alpha', 'beta'], timeoutMs: 5_000 })
  const native = handleQuestion({ agent: { id: 'session-B' }, questions, signal: nativeAbort.signal }, () => {
    assert.fail('delegated questions must not reach the user card')
  }).catch((error) => ({ error }))
  const listRequests = toolsA.find((tool) => tool.name === 'comm_list_requests')
  const answerRequest = toolsA.find((tool) => tool.name === 'comm_answer_request')
  let request
  const admissionDeadline = Date.now() + 4_000
  while (!request && Date.now() < admissionDeadline) {
    const pending = await listRequests.execute({ project: 'alpha' }, main)
    assert.equal(pending.ok, true, JSON.stringify(pending))
    request = pending.requests[0]
    if (!request) await new Promise((resolve) => setTimeout(resolve, 30))
  }
  assert.ok(request, 'native handler did not create a pending question')
  assert.equal(request.state, 'pending')
  assert.equal(request.project, 'alpha')
  const beforeRequest = delivered.length
  await A.tick()
  const notifications = delivered.slice(beforeRequest).filter((row) => row.message.content[0].text.includes(request.requestId))
  assert.equal(notifications.length, 1)
  assert.equal(notifications[0].sessionId, 'session-A')
  assert.equal(notifications[0].mode, 'inject')
  assert.doesNotMatch(notifications[0].message.content[0].text, /TEST-QUESTION-BODY|comm_ack/)

  const pendingRequests = await listRequests.execute({ project: 'alpha' }, main)
  assert.deepEqual(pendingRequests.requests.map((row) => row.requestId), [request.requestId])
  assert.equal(pendingRequests.requests[0].questions[0].question, questions[0].question)
  const answer = { answers: [{ id: 'scope', selected: ['Use existing'] }] }
  const ownerQuestionUrl = `${listening.url}/api/v1/requests/${request.requestId}`
  const questionList = await fetch(`${listening.url}/api/v1/requests?project=alpha`, {
    headers: { authorization: `Bearer ${manager}` },
  })
  assert.equal(questionList.status, 200)
  assert.deepEqual((await questionList.json()).requests.map((row) => row.requestId), [request.requestId])
  assert.equal((await fetch(ownerQuestionUrl, { headers: { authorization: `Bearer ${reader}` } })).status, 404)
  const decision = await fetch(`${ownerQuestionUrl}/answer`, {
    method: 'POST', headers: { authorization: `Bearer ${manager}`, 'content-type': 'application/json' },
    body: JSON.stringify({ answer, operationId: 'owner-answer-http', actorId: 'spoofed' }),
  })
  assert.equal(decision.status, 200)
  const answerReceipt = await decision.json()
  assert.equal(answerReceipt.state, 'answered', JSON.stringify(answerReceipt))
  assert.deepEqual(await native, answer)
  const answeredDetail = await fetch(ownerQuestionUrl, { headers: { authorization: `Bearer ${manager}` } })
  assert.equal((await answeredDetail.json()).request.canAnswer, false)
  assert.equal((await answerRequest.execute({ requestId: request.requestId, answer }, main)).reason, 'request-already-answered')
  const routedAnswer = await requester.post('request.get', { actor: requesterActor, requestId: request.requestId })
  assert.equal(routedAnswer.state, 'answered')
  assert.deepEqual(routedAnswer.answer, answer)
  assert.deepEqual((await listRequests.execute({ project: 'alpha' }, main)).requests, [])

  const Q = makeAdapter('q')
  try {
    const original = await K.send({ exec: { agent: { id: 'session-K' } }, args: {
      target: 'gamma:qa', message: 'HTTP star routing', policy: 'wake',
    } })
    assert.equal(original.routing.viaPostId, 'gamma:main', JSON.stringify(original))
    await Q.directory({ exec: { agent: { id: 'session-Q' } } })
    assert.equal((await Q.tick()).processed, 0)
    await G.tick()
    const firstHop = delivered.find((item) => item.message.content[0].text.includes(`[msg:${original.messageId}]`))
    assert.equal(firstHop?.sessionId, 'session-G')
    assert.match(firstHop.message.content[0].text, /原收件地址 gamma:qa/)
    const second = await G.send({ exec: { agent: { id: 'session-G' } }, args: {
      target: 'gamma:qa', message: 'Reviewed by gamma main', forwardOfMessageId: original.messageId, policy: 'inject',
    } })
    assert.equal(second.forwardOfMessageId, original.messageId, JSON.stringify(second))
    await Q.tick()
    const secondHop = delivered.find((item) => item.message.content[0].text.includes(`[msg:${second.messageId}]`))
    assert.equal(secondHop?.sessionId, 'session-Q')
    assert.match(secondHop.message.content[0].text, new RegExp(`项目主岗转投，原消息 ${original.messageId}`))
  } finally {
    Q.stop()
  }

  const user = async (suffix, credential = reader, input) => {
    const response = await fetch(`${listening.url}/api/v1/messages${suffix}`, {
      method: input ? 'POST' : 'GET',
      headers: { authorization: `Bearer ${credential}`, 'content-type': 'application/json' },
      body: input ? JSON.stringify(input) : undefined,
    })
    return { status: response.status, body: await response.json() }
  }
  const alpha = '?layer=project&project=alpha'
  const queued = await A.send({ exec: main, args: { target: 'alpha:p3', message: 'User gateway pause fixture' } })
  const cross = await A.send({ exec: main, args: { target: 'gamma:main', message: 'System scope fixture' } })
  assert.equal(queued.status, 'accepted')
  assert.equal(cross.status, 'accepted')
  assert.equal((await user(alpha, token)).status, 401, 'adapter credentials cannot read the user message stream')
  assert.equal((await user('?layer=project&project=gamma&grants=manager')).status, 403)
  assert.equal((await user(`/${cross.messageId}`)).status, 404)
  assert.deepEqual((await user('?layer=system', systemReader)).body.messages.map((item) => item.messageId), [cross.messageId])
  assert.equal((await user(`${alpha}&before=${cross.messageId}`)).body.reason, 'invalid-message-cursor')

  const page = await user(`${alpha}&limit=1`)
  assert.equal(page.status, 200)
  assert.ok(page.body.nextCursor.startsWith(`${page.body.messages[0].messageId}.`))
  assert.equal(Object.hasOwn(page.body.messages[0], 'text'), false)
  const next = await user(`${alpha}&limit=1&before=${page.body.nextCursor}`)
  assert.equal(next.status, 200)
  assert.notEqual(next.body.messages[0].messageId, page.body.messages[0].messageId)
  assert.equal((await user(`${alpha}&before=${page.body.nextCursor}&state=acknowledged`)).body.reason, 'invalid-message-cursor')
  assert.equal((await user('?layer=workspace')).status, 403)
  const filtered = await user(`${alpha}&fromPostId=alpha%3Amain&toPostId=alpha%3Ap3&state=acknowledged`)
  assert.ok(filtered.body.messages.some((item) => item.messageId === sent.messageId))
  assert.ok(filtered.body.messages.every((item) => item.state === 'acknowledged'))
  assert.equal((await user(`/${queued.messageId}`)).body.message.text, 'User gateway pause fixture')

  const pauseInput = { expectedRevision: 0, operationId: 'pause-http', grants: { manageProjects: ['alpha'] }, actorId: 'other' }
  assert.equal((await user(`/${queued.messageId}/pause`, reader, pauseInput)).status, 404)
  assert.equal((await user(`/${queued.messageId}/pause`, manager, pauseInput)).body.control.paused, true)
  const details = await user(`/${queued.messageId}/delivery`)
  assert.equal(details.body.timeline.at(-1).state, 'paused')
  assert.equal(details.body.timeline.at(-1).control.actorId, 'fixture-user')
  const edited = await user(`/${queued.messageId}/edit`, manager, { expectedRevision: 1, operationId: 'edit-paused-http', text: 'Reviewed queued body' })
  assert.equal(edited.status, 200)
  assert.equal((await user(`/${queued.messageId}`)).body.message.text, 'Reviewed queued body')
  const resumed = await user(`/${queued.messageId}/resume`, manager, { expectedRevision: edited.body.control.revision, operationId: 'resume-http' })
  assert.equal(resumed.body.control.paused, false)
  await exerciseCodexPush()
  await exerciseDesktopUserRoutes(queued.messageId, resumed.body.control.revision, traced)
} finally {
  nativeAbort.abort()
  A.stop(); B.stop(); I.stop(); G.stop(); K.stop(); J.stop()
  await server.close?.()
  store.close()
  fs.rmSync(dir, { recursive: true, force: true })
}
}

async function finish() {
  console.log(`\n=== communication-http: ${results.length - failed}/${results.length} scenarios passed ===`)
  if (failed > 0) process.exit(1)
}

await scenario('Managed core uses loopback, separate credentials and host-owned lifetime', async () => {
  const raw = { managed: true }
  assert.equal(usesManagedCommunication(raw), true)
  assert.equal(usesManagedCommunication({ ...raw, enabled: false }), false)
  assert.equal(usesManagedCommunication({ ...raw, endpoint: 'http://127.0.0.1:17890' }), false)
  const { config, env, stop } = await startManagedCommunication(raw, dir, () => {})
  const health = config.endpoint + '/health'
  try {
    assert.equal(new URL(config.endpoint).hostname, '127.0.0.1')
    assert.equal(config.autoDeliver, true)
    assert.equal((await (await fetch(health)).json()).ledger, 'ok')
    const headers = { authorization: 'Bearer ' + env[config.userGatewayTokenEnv] }
    const runtime = config.endpoint + '/api/v1/runtime'
    assert.equal((await fetch(runtime)).status, 401)
    assert.equal((await fetch(runtime, { headers })).status, 200)
    headers.authorization = 'Bearer ' + env[config.tokenEnv]
    assert.equal((await fetch(runtime, { headers })).status, 401)
  } finally {
    stop()
  }
  const deadline = Date.now() + 6000
  while (Date.now() < deadline) {
    try { await fetch(health, { signal: AbortSignal.timeout(500) }) } catch { return }
    await delay(40)
  }
  assert.fail('managed communication process kept serving after disposal')
})

await scenario('HTTP integration: messages, event disclosure and task dependency delivery', run)
await finish()
