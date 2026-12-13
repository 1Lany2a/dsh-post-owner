/**
 * 岗位台**页面读写授权**（V31 收口）的行为验收：断言看票、账、审计行，不看措辞。
 *
 * 钉六件事：
 *   1. 票由宿主签、绑一条会话、有效期有限；伪造/过期/跨会话一律拒；
 *   2. 页面凭一次性 nonce 取票，同 nonce 只能取一次；没有 nonce 取不到；
 *   3. 读与写是**同一个门**：没有票 → `SESSION_CAPABILITY_REQUIRED`，拒绝回执里没有正文；
 *   4. 宿主不承认连接（`connection.requestRejection`）⇒ 票也不算数，401；
 *   5. 门的顺序是 连接 → 票 → 活 Agent：缺哪一步就报哪一步；
 *   6. 审计行落盘，且**不记完整票**。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  claimTicket,
  deskAuthOf,
  deskConnectionOf,
  hostOwnerAdmission,
  liveAgentOf,
  mintTicket,
  noteTicketUse,
  verifyTicket,
} from '../lib/adapters/dsh/desk-auth.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-desk-auth-'))
const stateDir = path.join(root, 'state')
fs.mkdirSync(stateDir, { recursive: true })

const SESSION = 'session-33333333-3333-3333-3333-333333333333'
const OTHER = 'session-44444444-4444-4444-4444-444444444444'
const deps = { config: { stateDir } }
const req = { headers: { host: '127.0.0.1:9905' } }

let passed = 0
function ok(condition, message) {
  if (!condition) {
    console.error(`[FAIL] ${message}`)
    process.exitCode = 1
    throw new Error(message)
  }
  passed += 1
}

// The host owns the route peer. Client input must never supply it.
{
  const owner = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  const legacy = { get: () => ({ admit: () => ({ peer: owner }) }) }
  ok(hostOwnerAdmission(null, req, owner).ok, 'DSH 0.3 owner peer')
  ok(hostOwnerAdmission(legacy, req).ok, 'DSH 0.2 legacy admission')
  ok(!hostOwnerAdmission(null, { ...req, peer: owner }).ok, 'ignore request properties')
  ok(!hostOwnerAdmission(legacy, req, null).ok, 'no fallback for an explicit missing peer')
  ok(!hostOwnerAdmission(legacy, req, { principal: { kind: 'viewer' } }).ok, 'no fallback for non-owners')
  ok(hostOwnerAdmission(legacy, req, { ...owner, signal: AbortSignal.abort() }).status === 401, 'expired peer')
}

/* 1. 签票：绑会话、有有效期、票值不可猜 */
{
  const minted = mintTicket(deps, { sessionId: SESSION })
  ok(minted.ok === true, '应能签发')
  ok(/^dkt_[A-Za-z0-9_-]{20,}$/.test(minted.ticket), `票的形状应是 dkt_ + 随机串（实际 ${minted.ticket}）`)
  ok(minted.sessionId === SESSION, '票必须绑会话')
  ok(Date.parse(minted.expiresAt) - Date.now() > 60_000, '有效期至少一分钟（默认 15 分钟）')
  const file = path.join(stateDir, 'desk-tickets.json')
  ok(fs.existsSync(file), '票要落在状态目录的账里')
  const store = JSON.parse(fs.readFileSync(file, 'utf8'))
  ok(store.tickets[minted.ticket] && store.tickets[minted.ticket].sessionId === SESSION, '账里要能查到这张票')

  const missing = mintTicket(deps, { sessionId: '' })
  ok(missing.ok === false && missing.code === 'SUBJECT_REQUIRED', '没有会话就签不出（票不能签给"所有会话"）')
}

/* 2. 校验：存在 / 过期 / 跨会话 */
{
  const minted = mintTicket(deps, { sessionId: SESSION, ttlSeconds: 60 })
  const good = verifyTicket(deps, { ticket: minted.ticket, sessionId: SESSION })
  ok(good.ok === true && good.sessionId === SESSION, '票对、会话对 ⇒ 通过')

  const wrong = verifyTicket(deps, { ticket: minted.ticket, sessionId: OTHER })
  ok(wrong.ok === false && wrong.code === 'TICKET_SESSION_MISMATCH', '票绑的是 SESSION ⇒ 拿去给 OTHER 用必须拒')

  const forged = verifyTicket(deps, { ticket: `dkt_${'x'.repeat(32)}`, sessionId: SESSION })
  ok(forged.ok === false && forged.code === 'TICKET_INVALID', '伪造的票必须拒')

  const none = verifyTicket(deps, { ticket: '', sessionId: SESSION })
  ok(none.ok === false && none.code === 'SESSION_CAPABILITY_REQUIRED', '没有票要能说清"缺票"')

  const file = path.join(stateDir, 'desk-tickets.json')
  const store = JSON.parse(fs.readFileSync(file, 'utf8'))
  store.tickets[minted.ticket].expiresAt = new Date(Date.now() - 1000).toISOString()
  fs.writeFileSync(file, JSON.stringify(store, null, 2), 'utf8')
  const expired = verifyTicket(deps, { ticket: minted.ticket, sessionId: SESSION })
  ok(expired.ok === false && expired.code === 'TICKET_EXPIRED', '过期的票必须拒')
}

/* 3. 取票：nonce 一次性 */
{
  const minted = mintTicket(deps, { sessionId: SESSION, nonce: 'n-abc' })
  const first = claimTicket(deps, { nonce: 'n-abc', sessionId: SESSION })
  ok(first.ok === true && first.ticket === minted.ticket, '凭 nonce 应拿到同一张票')
  const second = claimTicket(deps, { nonce: 'n-abc', sessionId: SESSION })
  ok(second.ok === false && second.code === 'TICKET_CLAIMED', '同一个 nonce 只能取一次')
  const unknown = claimTicket(deps, { nonce: 'n-nope', sessionId: SESSION })
  ok(unknown.ok === false && unknown.code === 'TICKET_PENDING', '没签过的 nonce 只能说"还没看到"')
  const noNonce = claimTicket(deps, { nonce: '', sessionId: SESSION })
  ok(noNonce.ok === false && noNonce.code === 'NONCE_REQUIRED', '没有 nonce 取不到票')
  const crossSession = claimTicket(deps, { nonce: 'n-abc', sessionId: OTHER })
  ok(crossSession.ok === false, 'nonce 不能跨会话取票')
}

/* 4. 门：读与写同一个门；连接 → 票 → 活 Agent */
{
  const agentCtx = {
    get(name) {
      if (name === 'agents') return { get: (id) => (id === SESSION ? { id: SESSION } : null) }
      return null
    },
  }
  const noTicket = deskAuthOf(agentCtx, deps, { need: 'read', req, sessionId: SESSION, ticket: '' })
  ok(noTicket.ok === false && noTicket.code === 'SESSION_CAPABILITY_REQUIRED', '没有票 ⇒ 读要走不通')
  ok(noTicket.status === 403, '没有票的拒绝应是 403（服务端收口）')
  ok(JSON.stringify(noTicket).includes('guidance'), '拒绝要给会话入口指引（`/desk`）')

  const writeNoTicket = deskAuthOf(agentCtx, deps, { need: 'write', req, sessionId: SESSION, ticket: '' })
  ok(writeNoTicket.ok === false && writeNoTicket.code === 'SESSION_CAPABILITY_REQUIRED', '写入口同样要票')

  const minted = mintTicket(deps, { sessionId: SESSION })
  const offline = deskAuthOf({ get: () => null }, deps, { need: 'read', req, sessionId: SESSION, ticket: minted.ticket })
  ok(offline.ok === false && offline.code === 'TRUSTED_CONTEXT_REQUIRED', '票对了但会话不活着 ⇒ 没有可信执行上下文')

  const pass = deskAuthOf(agentCtx, deps, { need: 'read', req, sessionId: SESSION, ticket: minted.ticket })
  ok(pass.ok === true && pass.subject.agent.id === SESSION, '票对 + 活 Agent ⇒ 放行，主体是那条 Agent')
  ok(/授权票/.test(pass.subject.boundBy), `回执要写明票的绑定（实际 ${pass.subject.boundBy}）`)

  const noSubject = deskAuthOf(agentCtx, deps, { need: 'read', req, sessionId: '', ticket: minted.ticket })
  ok(noSubject.ok === false && noSubject.code === 'SUBJECT_REQUIRED', '没有会话 id 就不读（票不代替会话）')
}

/* 5. 宿主不承认连接：401，票也不算数 */
{
  const minted = mintTicket(deps, { sessionId: SESSION })
  const rejectedCtx = {
    get(name) {
      if (name === 'connection') return { requestRejection: () => 403 }
      if (name === 'agents') return { get: () => ({ id: SESSION }) }
      return null
    },
  }
  const rejected = deskAuthOf(rejectedCtx, deps, { need: 'read', req, sessionId: SESSION, ticket: minted.ticket })
  ok(rejected.ok === false && rejected.code === 'REQUEST_NOT_TRUSTED' && rejected.status === 403, '连接被拒 ⇒ 直接关，不看票')

  const conn = deskConnectionOf(rejectedCtx, req)
  ok(conn.ok === false && conn.rejection === 403, '连接判定要如实回 rejection')

  const trusted = deskConnectionOf(
    {
      get(name) {
        if (name !== 'connection') return null
        return {
          requestRejection: () => undefined,
          admit: () => ({ peer: { id: 'peer-9', principal: { kind: 'owner' } } }),
        }
      },
    },
    req,
  )
  ok(trusted.ok === true && trusted.peerId === 'peer-9' && trusted.principal === 'owner', '宿主承认时要把 peer 身份带出来')
}

/* 6. 活 Agent 取值：拿不到就 null，不退化成字符串 */
{
  ok(liveAgentOf({ get: () => ({ get: () => undefined }) }, SESSION) === null, 'agents.get 没有就是 null')
  ok(liveAgentOf(null, SESSION) === null, '没有 ctx 也是 null（不抛）')
  ok(liveAgentOf({ get: () => ({ get: (id) => ({ id }) }) }, SESSION).id === SESSION, '拿到就给 Agent')
}

/* 7. 审计：有行、不记完整票 */
{
  noteTicketUse(deps, mintTicket(deps, { sessionId: SESSION }).ticket)
  const log = fs.readFileSync(path.join(stateDir, 'desk-auth.log'), 'utf8').trim().split('\n').map((line) => JSON.parse(line))
  ok(log.length > 0, '审计日志要有行')
  ok(log.every((row) => !String(row.ticket || '').startsWith('dkt_') || /…$/.test(String(row.ticket))), '审计里只能留票的前缀，不许留完整票')
  ok(log.some((row) => row.code === 'SESSION_CAPABILITY_REQUIRED'), '拒绝也要进审计')
  ok(log.some((row) => row.code === 'ok'), '放行也要进审计')
}

/* 8. 账的清理：过期的票不会永远留着 */
{
  const file = path.join(stateDir, 'desk-tickets.json')
  const minted = mintTicket(deps, { sessionId: SESSION, ttlSeconds: 30 })
  const store = JSON.parse(fs.readFileSync(file, 'utf8'))
  store.tickets[minted.ticket].expiresAt = new Date(Date.now() - 1000).toISOString()
  fs.writeFileSync(file, JSON.stringify(store, null, 2), 'utf8')
  mintTicket(deps, { sessionId: OTHER })
  const after = JSON.parse(fs.readFileSync(file, 'utf8'))
  ok(!after.tickets[minted.ticket], '写过一次账以后，过期的票应被清掉')
}

/* 9. `/desk` 命令：宿主的会话执行上下文签发，页面凭 nonce 取走 */
{
  const { buildCommandDefs } = await import('../lib/adapters/dsh/commands.js')
  const defs = buildCommandDefs({ get: () => null }, { config: { stateDir }, primitives: {} })
  const definition = defs.find((item) => item.name === 'desk')
  ok(definition && typeof definition.handler === 'function', '命令面里要有 /desk')

  const plain = await definition.handler({ agent: { id: SESSION, session: { header: { cwd: root } } }, rawInput: '' })
  ok(plain.kind === 'success', `不带参数执行 /desk 应成功（实际 ${plain.kind}：${plain.text}）`)
  ok(/dkt_[A-Za-z0-9_-]{20,}/.test(plain.text), '不带 nonce 时回执里要有票（给人点开的链接）')

  const receipt = await definition.handler({ agent: { id: SESSION, session: { header: { cwd: root } } }, rawInput: '--for n-cmd-1' })
  ok(receipt.kind === 'success', `带 nonce 执行 /desk 应成功（实际 ${receipt.kind}：${receipt.text}）`)
  ok(/nonce/.test(receipt.text), '带 nonce 时回执要说明"页面会自己取票"')

  const claimed = claimTicket(deps, { nonce: 'n-cmd-1', sessionId: SESSION })
  ok(claimed.ok === true && /^dkt_/.test(claimed.ticket), '页面凭 nonce 应能取走这张票')
  ok(!receipt.text.includes(claimed.ticket), '页面授权票不应出现在会话命令回执中')
  ok(verifyTicket(deps, { ticket: claimed.ticket, sessionId: SESSION }).ok === true, '取走的票应能通过校验')

  const noAgent = await definition.handler({ agent: null, rawInput: '' })
  ok(noAgent.kind === 'error', '拿不到调用者会话时如实失败（不签给"所有人"）')
}

console.log(`[desk-auth] 用例 ${passed} 条全部通过`)
assert.ok(passed > 0)
