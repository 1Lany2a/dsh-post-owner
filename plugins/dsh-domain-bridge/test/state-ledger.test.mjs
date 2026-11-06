/**
 * `/state` 与「谁在岗」换源专项（T16a-1 ②.5）。
 *
 * 体系主的顺序要求：**②.5（`/state` 换源）必须在 ③（下线 8 个注册）之前、且不得跨越重启**。
 * 理由很实际：③ 之后 `list_domain_sessions` / `list_domain_owners` 不再注册，而 `/state` 若还读旧账，
 * 重启后 GUI 的岗位名册就是旧账的旧名单——新建会话一个都不在里面，用户当场看得见。
 *
 * 做法只有一处改动：`dutiesOf(config)` —— `/state`、`list_domain_sessions`、`send` 的 self 身份、
 * 历史行的「在不在册」判据**全都走这一个出口**。它现在优先读 `posts.json`；
 * 账本**不存在或读不懂**时才退回旧两本账（过渡窗口，不是并列真值）。
 *
 * 这一套件钉住：换源真的生效、旧账不再盖过账本、以及两种"退旧路"的情形都不静默失效；
 * 另外用 `/state` 的真实输出证明它**跟着 posts.json 变**（不是缓存、不是兜底）。
 * 行形状**一个字段都没改**：`{key, project, domain, sessionId, since, layer}` 与旧账逐字段一致，
 * `book` 故意不写，交给 `dutyBookOf()` 按 layer 归一（否则会多出一个旧代码不认识的值）。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { dutiesOf } from '../lib/core/identity.js'
import { buildStateSnapshot } from '../lib/adapters/dsh/state.js'
import { writeDomainStateAtomic } from '../lib/core/session-records.js'
import { dutyVerdictOf } from '../lib/core/shared.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-state-ledger-'))
process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(ROOT, 'home')
fs.mkdirSync(process.env.DSH_DOMAIN_BRIDGE_HOME, { recursive: true })

let passed = 0
let failed = 0
const failures = []
async function kase(id, title, fn) {
  try {
    await fn()
    passed += 1
    console.log(`[PASS] ${id} ${title}`)
  } catch (error) {
    failed += 1
    failures.push({ id, title, message: String(error && error.message ? error.message : error) })
    console.log(`[FAIL] ${id} ${title} — ${error && error.message ? error.message : String(error)}`)
  }
}
function ok(cond, message) {
  assert.ok(cond, message)
}
function eq(actual, expected, message) {
  assert.deepEqual(actual, expected, message)
}

let seq = 0
function freshCase() {
  const dir = path.join(ROOT, `case-${++seq}`)
  fs.mkdirSync(dir, { recursive: true })
  const config = {
    home: process.env.DSH_DOMAIN_BRIDGE_HOME,
    indexFile: path.join(dir, 'idx.json'),
    domainsFile: path.join(dir, 'domains.json'),
    stateDir: path.join(dir, 'state'),
    ownerCli: '',
    securityLog: false,
  }
  return { dir, config }
}
const postShape = (overrides = {}) => ({
  name: 'demo',
  layer: 'domain',
  project: 'p',
  ownerSessionId: null,
  since: null,
  by: null,
  note: '',
  createdAt: '2026-11-01T00:00:00.000Z',
  createdBy: 'session-seed',
  revision: 1,
  lastOperationId: null,
  pendingHandoff: null,
  meta: {},
  history: [],
  terminatedAt: null,
  terminatedBy: null,
  terminateNote: null,
  ...overrides,
})
function seedPosts(config, posts) {
  fs.mkdirSync(config.stateDir, { recursive: true })
  fs.writeFileSync(
    path.join(config.stateDir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 20 }, posts }, null, 2),
    'utf8',
  )
}
/** 旧两本账（domains.json 的 owners / registrations 两节）。 */
function seedLegacy(config, owners, registrations = {}) {
  fs.mkdirSync(path.dirname(config.domainsFile), { recursive: true })
  fs.writeFileSync(
    config.domainsFile,
    JSON.stringify({ schemaVersion: 2, updatedAt: '2026-11-01T00:00:00.000Z', owners, registrations }, null, 2),
    'utf8',
  )
}
const legacyOwner = (project, domain, sessionId) => ({ project, domain, sessionId, since: '2026-11-01T00:00:00.000Z', by: null, note: '' })

// ---------------------------------------------------------------- L. dutiesOf 换源

await kase('L1', '账本里有主 ⇒ 在任表按**账本**给出（key 仍是「项目:名字」）', async () => {
  const { config } = freshCase()
  seedPosts(config, {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: 'session-ledger-owner', since: '2026-11-02T00:00:00.000Z' }) },
  })
  const duties = dutiesOf(config)
  const verdict = dutyVerdictOf(duties.get('session-ledger-owner') || [])
  eq(verdict.onDuty, true, '账本里有主就该算在任')
  eq(verdict.dutyDomainKey, 'p:asr', 'key 仍是「项目:名字」（GUI 不会突然换格式）')
  eq(verdict.dutyLayer, 'domain', 'layer 来自 post.layer')
  eq(verdict.dutyMatches[0].since, '2026-11-02T00:00:00.000Z', 'since 来自账本')
})

await kase('L2', '旧账写着 A、账本写着 B ⇒ **只认 B**（账本盖过旧账）', async () => {
  const { config } = freshCase()
  seedLegacy(config, { 'p:asr': legacyOwner('p', 'asr', 'session-legacy-owner') })
  seedPosts(config, {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: 'session-ledger-owner' }) },
  })
  const duties = dutiesOf(config)
  ok(Boolean(duties.get('session-ledger-owner')), '账本里的负责人必须在任')
  eq(duties.get('session-legacy-owner'), undefined, '旧账里的那个负责人**不该**再出现在任表里（断账的核心）')
})

await kase('L3', '账本不存在 ⇒ 退回旧两本账（过渡窗口不一夜掐死）', async () => {
  const { config } = freshCase()
  seedLegacy(config, { 'p:asr': legacyOwner('p', 'asr', 'session-legacy-owner') })
  const verdict = dutyVerdictOf(dutiesOf(config).get('session-legacy-owner') || [])
  eq(verdict.onDuty, true, '没有账本时旧账仍算数')
  eq(verdict.dutyDomainKey, 'p:asr')
})

await kase('L4', '账本读不懂 ⇒ 也退回旧两本账（不静默失效、也不假装"没人")', async () => {
  const { config } = freshCase()
  seedLegacy(config, { 'p:asr': legacyOwner('p', 'asr', 'session-legacy-owner') })
  fs.mkdirSync(config.stateDir, { recursive: true })
  fs.writeFileSync(path.join(config.stateDir, 'posts.json'), '{ broken json', 'utf8')
  const verdict = dutyVerdictOf(dutiesOf(config).get('session-legacy-owner') || [])
  eq(verdict.onDuty, true, '账本坏了不等于没人：旧账照旧能给出在任表')
})

await kase('L5', '空岗 / 已终结的岗位不进在任表', async () => {
  const { config } = freshCase()
  seedPosts(config, {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'vacant', project: 'p', ownerSessionId: null }) },
    'p:p2': {
      postId: 'p:p2',
      ...postShape({ name: 'dead', project: 'p', ownerSessionId: 'session-dead', terminatedAt: '2026-11-01T00:00:00.000Z' }),
    },
  })
  const duties = dutiesOf(config)
  eq(duties.size, 0, '空岗与已终结的岗位都不该产生在任条目')
})

// ---------------------------------------------------------------- S. `/state` 真跟着账本变

await kase('S1', '/state 的「在不在册」跟着 posts.json 变（不是缓存、不是兜底）', async () => {
  const { config } = freshCase()
  const SID = 'session-paused-1'
  // 一条 session 级暂停记录 ⇒ /state 的 history 里会出现这一行（history 的定义就是它）。
  fs.mkdirSync(config.stateDir, { recursive: true })
  const written = writeDomainStateAtomic(config.stateDir, SID, { paused: true, note: '测试用' }, 'session')
  eq(written.ok, true, '暂停记录要写成功（否则这条用例没意义）')

  // ① 账本说这个会话在岗 ⇒ 在册（kind=paused）
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: SID }) } })
  const first = buildStateSnapshot({}, { config })
  const firstRow = (first.history || []).find((row) => row.sessionId === SID)
  ok(Boolean(firstRow), 'history 里必须有这一行')
  eq(firstRow.inBook, true, '账本说在岗 ⇒ inBook=true')
  eq(firstRow.kind, 'paused', '在册 ⇒ kind=paused（不是退役）')
  eq(firstRow.dutyDomainKey, 'p:asr', '归属来自账本')

  // ② 把岗位换给别人 ⇒ 同一个会话立刻"不在册"（kind=retired）
  seedPosts(config, { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: 'session-someone-else' }) } })
  const second = buildStateSnapshot({}, { config })
  const secondRow = (second.history || []).find((row) => row.sessionId === SID)
  ok(Boolean(secondRow), 'history 行还在（暂停记录没动）')
  eq(secondRow.inBook, false, '账本换了人 ⇒ inBook=false（证明它真读 posts.json）')
  eq(secondRow.kind, 'retired', '不在册 ⇒ kind=retired')
  eq(secondRow.dutyDomainKey, null, '归属也跟着变空')

  // ③ 形状没变：行里该有的字段一个不少
  for (const field of ['sessionId', 'short', 'retiredAt', 'by', 'note', 'online', 'kind', 'kindSource', 'inBook', 'bookSource', 'project', 'key', 'domain', 'dutyMatches', 'dutyDomainKey', 'title', 'titleSource']) {
    ok(Object.prototype.hasOwnProperty.call(secondRow, field), `/state 的 history 行不许丢字段：${field}`)
  }
})

// ---------------------------------------------------------------- 收尾

if (process.env.KEEP_TMP !== '1') {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

if (failures.length) {
  console.log('')
  console.log('--- 失败明细 ---')
  for (const item of failures) console.log(`${item.id} ${item.title}\n  ${item.message}`)
}
console.log(`[state-ledger] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
