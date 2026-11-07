/**
 * 「断账」验收（T16a-1）：`create_domain_session` **只建会话、不记账**。
 *
 * 验收口径：
 *   · 真调用 `create_domain_session` 后，`owners` 与 `registrations` 两文件 **SHA256 不变**；
 *   · 回执必须**如实**说明"没记账"（`booking.written:false`），而且**不许**再出现
 *     `claim` 段那种"某个能力已经作废"的历史说明——2026-11-07 用户要求：
 *     正常操作的回执不该先读一段废弃说明。
 *
 * 为什么这条必须钉死：1.0 的真值是 `posts.json`。旧实现建完会话会把身份写进 owners（岗位层）
 * 或 registrations（主会话层），于是"谁在岗"同时有两个答案。
 *
 * 这里用**假 sessionController**（只回一个 sessionId）跑真工具：不碰宿主、不建真会话，
 * 但走的是产品代码里那条完整的建会话路径（含权限/标题/开工任务的降级分支）。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCreateSessionTool } from '../lib/adapters/dsh/session-factory.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-create-nobooks-'))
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
function sha256OrMissing(file) {
  try {
    return createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  } catch {
    return '(missing)'
  }
}

let seq = 0
function makeAgent(id, options = {}) {
  const sent = []
  const agent = { id, session: { header: { cwd: options.cwd ?? 'D:/proj' } }, sent }
  for (const mode of ['followup', 'steer', 'inject']) {
    agent[mode] = (payload) => {
      sent.push({ mode, payload })
      return { ok: true }
    }
  }
  return agent
}
function freshCase(overrides = {}) {
  const dir = path.join(ROOT, `case-${++seq}`)
  fs.mkdirSync(dir, { recursive: true })
  const config = {
    home: process.env.DSH_DOMAIN_BRIDGE_HOME,
    indexFile: path.join(dir, 'idx.json'),
    domainsFile: path.join(dir, 'domains.json'), // owners 与 registrations 都在这一个文件里
    stateDir: path.join(dir, 'state'),
    ownerCli: '',
    securityLog: false,
    domainSessionPreset: 'workspace-write',
    ...overrides,
  }
  const calls = []
  // 假宿主：create 回一个 id，并**把这条会话塞进 agents**（真机里宿主建完它就在线），
  // 这样开工任务的 envelope 会真的走到 followup，我们能断言"新会话听到的第一句话"。
  const agents = []
  const ctx = {
    tools: { register() {} },
    agents: {
      list: () => agents,
      get: (id) => agents.find((agent) => agent.id === id) || null,
      roots: () => agents,
    },
    sessionController: {
      create: async (request) => {
        calls.push(request)
        const id = `session-created-${seq}-${agents.length + 1}`
        agents.push(makeAgent(id, { cwd: request.cwd ?? 'D:/proj' }))
        return { sessionId: id }
      },
    },
  }
  return { dir, config, ctx, calls, agents }
}
/** 往账本（state/posts.json，1.0 唯一真值）里种岗位。 */
function seedPosts(config, posts) {
  fs.mkdirSync(config.stateDir, { recursive: true })
  const book = { schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 20 }, posts }
  fs.writeFileSync(path.join(config.stateDir, 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
}
function execFor(cwd = 'D:/proj') {
  return { agent: { id: 'session-caller', session: { header: { cwd } } } }
}
async function create(config, ctx, exec, args) {
  const definition = buildCreateSessionTool(ctx, config)
  return definition.execute(args, exec)
}
/** 取一条 v4 用户消息里的正文（`domainMessage` 的形状是 {content:[{type:'text',text}]}）。 */
function textOfPayload(payload) {
  const blocks = payload && Array.isArray(payload.content) ? payload.content : []
  return blocks
    .map((block) => (block && block.type === 'text' ? String(block.text ?? '') : ''))
    .filter(Boolean)
    .join('\n')
}

// ---------------------------------------------------------------- A. 裸建会话

await kase('A1', '裸建会话 ⇒ 建得出会话，但两本账一个文件都没出现', async () => {
  const { config, ctx, calls } = freshCase()
  const out = await create(config, ctx, execFor(), { domain: 'p:asr', task: 'do the work', cwd: 'D:/proj' })
  eq(out.created, true, '会话应当建出来')
  eq(calls.length, 1, '真的调了一次宿主 create')
  eq(fs.existsSync(config.domainsFile), false, 'owners/registrations 所在文件不许被创建')
})

await kase('A2', '回执用中性 booking 说清"没记账"，且**不再有 claim 段**', async () => {
  const { config, ctx } = freshCase()
  const out = await create(config, ctx, execFor(), { domain: 'p:asr', task: 'x', cwd: 'D:/proj' })
  eq(out.booking.written, false, 'booking.written 必须是 false')
  eq(out.booking.ok, true, 'booking.ok 是 true：没记账不是失败，是我们故意不做')
  eq(out.booking.outcome, 'not-booked', 'outcome 用中性的 not-booked（不再叫 deprecated）')
  ok(!Object.prototype.hasOwnProperty.call(out.booking, 'deprecated'), 'booking 段不许再带 deprecated 字段')
  ok(!String(out.booking.note || '').includes('已废弃'), 'note 里不许出现「已废弃」')
  ok(out.hint.includes('建会话不记账') || out.hint.includes('不记账'), 'hint 要说清"建会话不记账"')
  // 2026-11-07 用户要求：正常回执不该先读一段历史说明 ⇒ claim 段整个删掉
  ok(!Object.prototype.hasOwnProperty.call(out, 'claim'), '回执不许再有 claim 段（那是历史说明，不是本次结果）')
})

// ---------------------------------------------------------------- B. 传 claim 也不改变行为

await kase('B1', '传了 claim 也不写账、不改身份，且回执不因此多出一段废弃说明', async () => {
  // 为什么要测"传了会怎样"：`claim` 已从 schema 删除，但老调用方/旧笔记里还可能有。
  // 产品行为是**忽略它**（多传一个未知键不是错误），但绝不许因此声称"记账成功"。
  const { config, ctx } = freshCase()
  const out = await create(config, ctx, execFor(), { domain: 'p:asr', task: 'x', cwd: 'D:/proj', claim: true })
  eq(out.created, true, '会话要照常建出来')
  eq(out.booking.written, false, '一个字都不许写')
  eq(fs.existsSync(config.domainsFile), false, 'claim 也不许创建账文件')
  ok(!Object.prototype.hasOwnProperty.call(out, 'claim'), '回执不许再带 claim 段')
  ok(!String(out.hint || '').includes('已废弃'), '回执不许出现「已废弃」字样')
})

// ---------------------------------------------------------------- C. 两本账已存在时也不动

await kase('C1', '两本账已存在（owners+registrations 都有内容）⇒ 前后 SHA256 完全一致', async () => {
  const { config, ctx } = freshCase()
  const existing = {
    schemaVersion: 2,
    updatedAt: '2026-11-01T00:00:00.000Z',
    owners: { 'p:asr': { project: 'p', domain: 'asr', sessionId: 'session-old-owner', since: '2026-11-01T00:00:00.000Z', by: null, note: '' } },
    registrations: { 'p:main': { project: 'p', domain: 'main', layer: 'project', sessionId: 'session-main', since: '2026-11-01T00:00:00.000Z', by: null, note: '' } },
  }
  fs.mkdirSync(path.dirname(config.domainsFile), { recursive: true })
  fs.writeFileSync(config.domainsFile, JSON.stringify(existing, null, 2), 'utf8')
  const before = sha256OrMissing(config.domainsFile)

  const off = await create(config, ctx, execFor(), { domain: 'p:asr', task: 'x', cwd: 'D:/proj' })
  const on = await create(config, ctx, execFor(), { domain: 'p:asr', task: 'x', cwd: 'D:/proj', claim: true })

  eq(sha256OrMissing(config.domainsFile), before, 'owners/registrations 必须一个字节都没变（两次建会话之后）')
  eq(off.created && on.created, true, '两次都要真的建出会话（不许因为"已有负责人"就拒绝建会话）')
  ok(!JSON.stringify(off.booking).includes('"written":true'), '回执不许声称写入成功')
})

await kase('C2', '同一岗位已有旧负责人的记载 ⇒ 也不影响建会话、更不改写它', async () => {
  const { config, ctx } = freshCase()
  const existing = {
    schemaVersion: 2,
    owners: { 'p:asr': { project: 'p', domain: 'asr', sessionId: 'session-old-owner', since: '2026-11-01T00:00:00.000Z', by: null, note: '' } },
  }
  fs.mkdirSync(path.dirname(config.domainsFile), { recursive: true })
  fs.writeFileSync(config.domainsFile, JSON.stringify(existing, null, 2), 'utf8')
  const out = await create(config, ctx, execFor(), { domain: 'p:asr', task: 'x', cwd: 'D:/proj', claim: true })
  eq(out.created, true, '1.0 里"岗位上有人在旧账里"不该拦住建会话（岗位真值是 posts.json）')
  const after = JSON.parse(fs.readFileSync(config.domainsFile, 'utf8'))
  eq(after.owners['p:asr'].sessionId, 'session-old-owner', '旧账里的记载原样保留（我们不写、也不删）')
})

// ---------------------------------------------------------------- D. 新会话听到的第一句话

await kase('D1', '裸建会话 ⇒ 第一条任务**不许**说"已把 owners 记到本会话"，必须说"没有岗位"', async () => {
  const { config, ctx, agents } = freshCase()
  const out = await create(config, ctx, execFor(), { domain: 'p:asr', task: 'do the work', cwd: 'D:/proj' })
  eq(out.created, true, '会话要建出来')
  eq(agents.length, 1, '假宿主应当把新会话放进 agents')
  const firstTask = agents[0].sent[0]
  ok(Boolean(firstTask), '新会话必须收到第一条任务（否则这条用例没意义）')
  const text = textOfPayload(firstTask.payload)
  ok(text.length > 0, '第一条任务必须有正文')
  ok(!text.includes('已把 owners 记到本会话'), `第一条任务不许再说谎（原文：${text.slice(0, 200)}）`)
  ok(!text.includes('已把身份写进'), '也不许说"已把身份写进某本账"')
  ok(text.includes('没有岗位'), `必须明说"此刻没有岗位"（原文：${text.slice(0, 200)}）`)
  ok(text.includes('claim') && text.includes('handoff'), '要指路：空岗走 claim、有人在岗走 handoff')
})

await kase('D2', '带交接卡 ⇒ 首句**时序中立 + 给行动指令**（不许断言"你还不是负责人、等确认"）', async () => {
  const { config, ctx, agents } = freshCase()
  const out = await create(config, ctx, execFor(), {
    domain: 'p:asr',
    brief: { task: '只读这张卡，回报三行', status: '进行中' },
    cwd: 'D:/proj',
  })
  eq(out.created, true)
  const text = textOfPayload(agents[0].sent[0].payload)
  ok(!text.includes('已把 owners 记到本会话'), '接任者语境也不许说已记账')
  // 体系主 2026-11-02 的发现：编排里 ack/confirm 是 skipped，swap 通常**先于**新会话被唤醒完成。
  // 旧首句「你还不是负责人、要等确认」会让它原地等一个永远不会来的确认 —— 静默不干活。
  ok(text.includes('已经完成'), '首句必须承认"交接可能已经完成"（时序中立）')
  ok(text.includes('board'), '必须给判断方法：先看 board 的 ownerSessionId')
  ok(text.includes('不用等任何人确认'), '必须给行动指令：是你的话直接开工')
  ok(!text.includes('要等交接确认后才转给你'), '不许再断言一个几秒后就失效的时序事实')
})

await kase('D3', 'dryRun 不再预览不存在的行为：无 wouldClaim，wouldBook 标 removed', async () => {
  const { config, ctx } = freshCase()
  const out = await create(config, ctx, execFor(), { domain: 'p:asr', task: 'x', cwd: 'D:/proj', dryRun: true })
  eq(out.dryRun, true)
  eq(Object.prototype.hasOwnProperty.call(out, 'wouldClaim'), false, 'wouldClaim 必须消失（建会话不记账）')
  eq(Object.prototype.hasOwnProperty.call(out, 'wouldRetire'), false, 'wouldRetire 必须消失（retire 已删除）')
  eq(out.wouldBook.removed, true, 'wouldBook 必须标 removed，不能再说"会写到 owners"')
  const envelopeText = String((out.wouldDeliver && out.wouldDeliver.envelope) || '')
  ok(envelopeText.includes('没有岗位'), '演练里预览的任务文本也必须已是真话')
})

await kase('D4', '账本里有人 ⇒ legacyOwner 真带出来（只读提示；existingOwner 保持 null）', async () => {
  // 1.0（T17 收尾）改数据源：`legacyOwner` 从**账本**（posts.json，唯一真值）读，不再从旧 owners 读。
  // 刻意**同时**在两处都记一个不同的 sessionId：回执必须给出账本那个，证明旧账不再是来源。
  const { config, ctx } = freshCase()
  const existing = {
    schemaVersion: 2,
    owners: { 'p:asr': { project: 'p', domain: 'asr', sessionId: 'session-old-book-owner', since: '2026-11-01T00:00:00.000Z', by: null, note: '' } },
  }
  fs.mkdirSync(path.dirname(config.domainsFile), { recursive: true })
  fs.writeFileSync(config.domainsFile, JSON.stringify(existing, null, 2), 'utf8')
  seedPosts(config, {
    'p:p1': {
      postId: 'p:p1',
      name: 'asr',
      layer: 'domain',
      project: 'p',
      ownerSessionId: 'session-ledger-owner',
      since: '2026-11-02T00:00:00.000Z',
      by: null,
      note: '',
      createdAt: '2026-11-01T00:00:00.000Z',
      createdBy: 'seed',
      revision: 1,
      lastOperationId: null,
      pendingHandoff: null,
      meta: {},
      history: [],
      terminatedAt: null,
      terminatedBy: null,
      terminateNote: null,
    },
  })
  const out = await create(config, ctx, execFor(), { domain: 'p:asr', task: 'x', cwd: 'D:/proj', dryRun: true })
  eq(out.existingOwner, null, 'existingOwner 保持 null（1.0 不用它做判定）')
  ok(Boolean(out.legacyOwner), 'legacyOwner 必须真的出现在回执里（上一版是死代码，从没出现过）')
  eq(out.legacyOwner.sessionId, 'session-ledger-owner', '要带出**账本**里的 sessionId（旧账那条不算数）')
  eq(out.legacyOwner.source, 'ledger', '要标明数据源是账本')
  ok(String(out.legacyOwner.note || '').includes('posts.json'), '必须带一句"以 posts.json 为准"')
})

await kase('D5', 'schema 里三个"顺手记账"参数全删了，说明文字里也不留历史包袱', async () => {
  const { config, ctx } = freshCase()
  const definition = buildCreateSessionTool(ctx, config)
  const props = definition.parameters.properties || {}
  eq(Object.prototype.hasOwnProperty.call(props, 'allowExistingOwner'), false, 'allowExistingOwner 必须从 schema 删除')
  eq(Object.prototype.hasOwnProperty.call(props, 'retire'), false, 'retire 必须从 schema 删除')
  // 2026-11-07 用户要求：正常操作不该先读一段"这个参数已经作废了"的说明 ⇒ claim 整键删除
  eq(Object.prototype.hasOwnProperty.call(props, 'claim'), false, 'claim 必须从 schema 删除（不是改描述，是删掉）')
  const desc = String(definition.description || '')
  ok(!desc.includes('已废弃'), '工具描述里不许出现「已废弃」')
  ok(!desc.includes('deprecated'), '工具描述里不许出现 deprecated')
  ok(!desc.includes('`claim?`'), '工具描述的参数清单里不许再列 claim')
})

// ---------------------------------------------------------------- P. 死政策闸（T12 漏网）

await kase('P1', '旧暂停记录不许再挡住建会话（T12 漏网的政策闸，1.0 已无此能力）', async () => {
  // 病：1.0 删掉了「已暂停」整族能力，但 `create_domain_session` 里那段 gate 还留着 ——
  // 它会读 `state/domains/*.json` 的老暂停记录，命中就回 `domain-paused` 拒绝建会话。
  // 于是：一个**已经不存在的能力**，还能挡住一条活路（而且本机磁盘上真有 20 多条历史记录）。
  const { config, ctx } = freshCase()
  const dir = path.join(config.stateDir, 'domains')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(
    path.join(dir, 'p-asr.json'),
    JSON.stringify(
      { key: 'p:asr', scope: 'domain', paused: true, pausedAt: '2026-11-01T00:00:00.000Z', pausedBy: 'session-boss' },
      null,
      2,
    ),
    'utf8',
  )
  const out = await create(config, ctx, execFor(), { domain: 'p:asr', task: 'x', cwd: 'D:/proj' })
  ok(out.reason !== 'domain-paused', `建会话不许再被暂停挡（reason=${out.reason || '(none)'}）`)
  eq(out.created, true, '空岗应当建得出会话')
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
console.log(`[create-no-books] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
