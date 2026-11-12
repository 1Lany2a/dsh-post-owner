// Read-only state snapshot — the sidebar block's single data source.
// No host, no network: fixtures on disk + fake ctx.
//
// 2.0（T16 收尾）：本套件原来全部用旧声明册（`upsertRegistration` + `domains.json.owners`）造夹具。
// 1.0 里 `/state` 的数据源已经换成账本 `state/posts.json`（+ 会话退役记录），旧册**没有任何代码再写**。
// 所以夹具改成**直接写账本**：断言一个都不放松，只是"真值从哪来"换了。
// 仍然钉住的语义：空环境不炸、在线/离线、项目接入状态、队列 pending、历史行、只读、坏文件进 warnings。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildStateSnapshot } from '../lib/adapters/dsh/state.js'
import { writeDomainStateAtomic } from '../lib/core/session-records.js'
// P1-1：唯一出口与 /state 必须给出**同一结论**，所以测试直接调那两份实现来对照。
import { dutiesOf, selfDutyOf } from '../lib/core/identity.js'
import { dutyVerdictOf } from '../lib/core/shared.js'
// 退役标题前缀从**唯一源**取：这样 fixture 跟着写侧的约定走，state.js 的判据一旦漂移这条用例就会红。
import { RETIRED_PREFIX } from '../lib/adapters/dsh/session-factory.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-state-'))
const registryDir = path.join(root, '_registry')
const stateDir = path.join(root, 'state')
const indexFile = path.join(registryDir, 'registry.json')
const domainsFile = path.join(registryDir, 'domains.json')
fs.mkdirSync(registryDir, { recursive: true })
fs.mkdirSync(path.join(stateDir, 'inbox'), { recursive: true })
// 旧册故意留一个**空壳**（不存在的文件也一样）：既证明 /state 不再依赖它，也让"旧册缺席"的场景可复现。
fs.writeFileSync(domainsFile, JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), owners: {}, registrations: {} }, null, 2) + '\n', 'utf8')

const config = { domainsFile, stateDir, indexFile }
const deps = { config }
const liveId = 'session-live0001'
const ctx = { get: (name) => (name === 'agents' ? { roots: () => [{ id: liveId }] } : undefined) }

let passed = 0
const ok = (cond, message) => { assert.ok(cond, message); passed++ }

/** 账本夹具：形状与 `posts.json` v2 逐字段一致（缺字段由 normalizeBook 补齐，但这里给全，读起来更直白）。 */
let seq = 0
const postOf = (overrides = {}) => ({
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
/** 写账本（**整本覆盖**；夹具自己负责保持"已经存在的岗位"）。 */
function seedPosts(rows) {
  const posts = {}
  for (const row of rows) {
    const postId = row.postId || `${row.project}:p${++seq}`
    posts[postId] = { postId, ...postOf(row) }
  }
  fs.mkdirSync(stateDir, { recursive: true })
  fs.writeFileSync(
    path.join(stateDir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: seq + 20 }, posts }, null, 2),
    'utf8',
  )
}

// 1. 什么都没有的时候也要 ok：不给异常、给空表 + 不留假数据
{
  const snap = buildStateSnapshot(ctx, deps, {})
  ok(snap.ok === true, '空环境也要 ok:true')
  ok(snap.systems.length === 0 && snap.projects.length === 0, '空环境没有体系/项目')
  ok(snap.totals.live === 1, '在线数按活 Agent 算')
  ok(snap.totals.paused === 0 && snap.totals.pending === 0, '暂停/队列都从 0 开始')
  ok(snap.records.handoff === null, '不存在的记录入口必须是 null，不能给死链')
  ok(Array.isArray(snap.warnings), 'warnings 必须是数组（降级要能看见）')
  ok(snap.posts.length === 0, '空账本 ⇒ 岗位段为空')
}

// 2. 账本（体系岗 + 项目岗 + 岗位）+ 会话退役记录 + 队列 拼成同一个快照
{
  seedPosts([
    { name: 'system', layer: 'system', project: 'tixiweihu', ownerSessionId: liveId, since: '2026-10-01T00:00:00.000Z' },
    { name: 'main', layer: 'project', project: 'other', ownerSessionId: 'session-offline01' },
    { name: 'asr', layer: 'domain', project: 'other', ownerSessionId: 'session-offline02', note: '六件 asr 使命' },
  ])

  writeDomainStateAtomic(stateDir, 'session-gone01', { paused: true, pausedAt: '2026-10-20T09:03:06.341Z', pausedBy: 'session-gone01', note: '退役：人工退役' }, 'session')
  fs.writeFileSync(
    path.join(stateDir, 'inbox', 'k-other-main.jsonl'),
    JSON.stringify({ id: 'm1', key: 'other:main', status: 'pending', mode: 'followup', at: new Date().toISOString() }) + '\n' +
      JSON.stringify({ id: 'm2', key: 'other:main', status: 'delivered', mode: 'followup', at: new Date().toISOString() }) + '\n',
    'utf8',
  )

  const snap = buildStateSnapshot(ctx, deps, { cwd: 'D:\\xiangmu\\tixiweihu' })
  ok(snap.systems.length === 1 && snap.systems[0].key === 'tixiweihu:system', '体系行来自账本的 system 岗')
  ok(snap.systems[0].online === true && snap.systems[0].state === '在线·活动', '在线状态按活 Agent 判')
  const other = snap.projects.find((row) => row.name === 'other')
  ok(!!other, '项目来自账本')
  ok(other.adoption === 'adopted-offline', '有主会话但离线 ⇒ adopted-offline')
  ok(other.domains.length === 1 && other.domains[0].domain === 'asr', '负责人挂在项目下')
  ok(other.main.pending === 1, 'pending 只数 pending 行（delivered 不算）')
  ok(snap.totals.pending === 1, '总数与明细一致')
  ok(snap.history.length === 1 && snap.history[0].short === 'sess-gone01', 'session 级退役记录就是历史留痕')
  ok(snap.history[0].note.includes('退役'), '历史里要带退役原因')
  // 岗位段：三条岗位，状态由账本派生（空岗/在岗），不再从 owners 条目 + 墓碑联合猜。
  ok(snap.posts.length === 3, `岗位段 3 条（实际 ${snap.posts.length}）`)
  ok(snap.posts.every((row) => row.state === 'staffed'), '三条岗位都有人在岗')
  ok(snap.posts.some((row) => row.key === 'other:asr' && row.postId === 'other:p3'), 'key 是人看的「项目:名字」，postId 另给')
}

// 3. 索引里"被发现但没接入"的项目必须出现（老项目就是靠这条被看见）
{
  const bareRoot = path.join(root, 'freshproj')
  const withMd = path.join(root, 'hasmd')
  fs.mkdirSync(bareRoot, { recursive: true })
  fs.mkdirSync(withMd, { recursive: true })
  fs.writeFileSync(path.join(withMd, 'PROJECT.md'), '# x\n', 'utf8')
  fs.writeFileSync(
    indexFile,
    JSON.stringify({
      generatedAt: '2026-10-20T09:01:13.060Z',
      counts: { missions: 112 },
      projectRoots: [bareRoot, withMd, 'D:\\xiangmu\\other', 'D:\\xiangmu\\study\\cpp-learning'],
      missions: [
        { sessionId: 'session-old0001', lastActivity: 1791463962435 },
        { sessionId: 'session-old0001', lastActivity: 1791460000000 },
        { sessionId: liveId, lastActivity: 1791463962435 },
      ],
    }),
    'utf8',
  )
  const snap = buildStateSnapshot(ctx, deps, {})
  const fresh = snap.projects.find((row) => row.name === 'freshproj')
  ok(!!fresh, '索引里的项目根即便没接入也要列出来')
  ok(fresh.adoption === 'unregistered' && fresh.main === null, '没注册 <项目>:main ⇒ unregistered')
  ok(fresh.sources.includes('index'), '来源要标清楚是索引发现的')
  ok(fresh.hasProjectFile === false, '没有 PROJECT.md 时要如实报 false')
  ok(snap.projects.find((row) => row.name === 'hasmd').hasProjectFile === true, '有 PROJECT.md 时报 true')
  ok(snap.projects.find((row) => row.name === 'cpp-learning').nested === true, '嵌套项目根要标 nested')
  ok(snap.totals.missions === 112, '使命总数透传自索引')
  const live = snap.sessions.find((row) => row.id === liveId)
  ok(live && live.lastActivity === 1791463962435, '最近活动取该会话所有使命的最大值')
  ok(live && live.missions === 1, '使命条数按会话聚合')
  ok(snap.freshness.indexAt === '2026-10-20T09:01:13.060Z', '新鲜度必须带索引生成时间')
}

// 4. 纯只读：连续两次快照不改任何文件（mtime + 大小）
{
  const fingerprint = (dir) =>
    fs.readdirSync(dir).sort().map((name) => {
      const stat = fs.statSync(path.join(dir, name))
      return `${name}:${stat.size}:${stat.mtimeMs}`
    })
  const before = [fingerprint(registryDir), fingerprint(stateDir)]
  buildStateSnapshot(ctx, deps, {})
  buildStateSnapshot(ctx, deps, {})
  const after = [fingerprint(registryDir), fingerprint(stateDir)]
  ok(JSON.stringify(before) === JSON.stringify(after), '两次快照不得改动注册目录/状态目录里的任何文件（含账本本身）')
}

// 5. 坏文件不炸：**账本**写坏 ⇒ ok:true + 一条 warning（旧册坏掉已经不影响 /state，不再读它）
{
  const brokenState = path.join(root, 'broken-state')
  fs.mkdirSync(brokenState, { recursive: true })
  fs.writeFileSync(path.join(brokenState, 'posts.json'), '{ not json', 'utf8')
  const snap = buildStateSnapshot(ctx, { config: { domainsFile, stateDir: brokenState, indexFile } }, {})
  ok(snap.ok === true, '账本坏掉也要返回可渲染的空快照')
  ok(snap.warnings.some((line) => line.includes('账本')), '坏账本必须进 warnings，不许静默')
  ok(snap.posts.length === 0, '坏账本 ⇒ 岗位段为空（不猜、不拿旧册顶替一份坏账本）')
}

// 5b. 旧册坏掉**不再**影响 /state（数据源已经换源）：这是一条"断账已完成"的证据
{
  const brokenLegacy = path.join(root, 'broken-legacy', 'domains.json')
  fs.mkdirSync(path.dirname(brokenLegacy), { recursive: true })
  fs.writeFileSync(brokenLegacy, '{ not json', 'utf8')
  const snap = buildStateSnapshot(ctx, { config: { domainsFile: brokenLegacy, stateDir, indexFile } }, {})
  ok(snap.ok === true, '旧册坏掉也不能让 /state 失败')
  ok(!snap.warnings.some((line) => line.includes('注册册')), '旧册已不是数据源 ⇒ 不该再出现「注册册读不懂」的告警')
  ok(snap.posts.length === 3, '岗位段仍来自账本（3 条）')
}

// 6. F-08：坏队列行 / 不可读文件不许静默丢 —— 进 warnings 并说明 pending 只数能读的行
{
  const inboxDir = path.join(stateDir, 'inbox')
  fs.writeFileSync(
    path.join(inboxDir, 'k-broken-queue.jsonl'),
    '{ this is not json\n' +
      JSON.stringify({ id: 'm9', key: 'brokenqueue:dom', status: 'pending', mode: 'followup', at: new Date().toISOString() }) +
      '\n',
    'utf8',
  )
  // 整个文件读不动（目录冒充 .jsonl）：loadInboxes 的 degraded 必须把它也列出来。
  fs.mkdirSync(path.join(inboxDir, 'k-unreadable.jsonl'), { recursive: true })

  const snap = buildStateSnapshot(ctx, deps, {})
  ok(
    snap.warnings.some((line) => line.includes('队列文件') && line.includes('没有') && line.includes('pending')),
    'F-08：坏行必须并进 warnings，并说明坏行没有计入 pending',
  )
  ok(
    snap.warnings.some((line) => line.includes('k-unreadable.jsonl')),
    'F-08：读不动的队列文件也必须进 warnings（不许静默）',
  )
  ok(snap.totals.pending === 2, `F-08：pending 只数能读的行（期望 2：other:main 1 + brokenqueue 1，实际 ${snap.totals.pending}）`)
}

// 8. F-10：reads.stateDir 必须是真正读盘用的目录（不是恒 null）
{
  const snap = buildStateSnapshot(ctx, deps, {})
  ok(snap.reads.stateDir === stateDir, `F-10：显式配置时 reads.stateDir 应是配置的真实路径（实际 ${snap.reads.stateDir}）`)
  ok(snap.reads.stateDir !== null, 'F-10：reads.stateDir 不许是 null')

  const previousHome = process.env.DSH_DOMAIN_BRIDGE_HOME
  const fakeHome = path.join(root, 'fake-home')
  process.env.DSH_DOMAIN_BRIDGE_HOME = fakeHome
  try {
    const expected = path.join(fakeHome, 'state')
    const defaultSnap = buildStateSnapshot(ctx, { config: { domainsFile, stateDir: '', indexFile } }, {})
    ok(
      defaultSnap.reads.stateDir === expected,
      `F-10：没配 stateDir 时应报解析出来的默认目录（期望 ${expected}，实际 ${defaultSnap.reads.stateDir}）`,
    )
    // T12：暂停能力已下线 ⇒ 不再拿"写一条暂停记录能看见"验路径，只验解析出的目录与读盘一致。
    const seen = buildStateSnapshot(ctx, { config: { domainsFile, stateDir: '', indexFile } }, {})
    ok(seen.reads.stateDir === expected, 'F-10：reads.stateDir 必须就是真正读盘用的那个目录')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_DOMAIN_BRIDGE_HOME
    else process.env.DSH_DOMAIN_BRIDGE_HOME = previousHome
  }
}

// ---------------------------------------------------------------------------------------------
// G-06 / G-01（2026-10-25 test 域实测的两个根因）
//   G-06：session 级暂停被当成「退役留痕」⇒ GUI 的「已退役」计数虚增、「已暂停」永远 0。
//   G-01：history 行没有 project / key ⇒ GUI 只能拿 note 文本猜项目，同一 sessId 出现在两张卡里。
// 下面每条用例都对着「停」与「退」必须分家、归属必须结构化这两个点。
// ---------------------------------------------------------------------------------------------

/** 造一个只在线这批 Agent（且可选地给服务）的 ctx，用来喂标题 / 标题服务。 */
const ctxWith = (agents, services = {}) => ({
  get: (name) => (name === 'agents' ? { roots: () => agents } : services[name]),
})

// 12. G-01：标题也可以来自 sessionTitle 服务（活 Agent 的 header 没投影标题时的退路）
{
  writeDomainStateAtomic(
    stateDir,
    'session-serviceTitle01',
    { paused: true, pausedAt: '2026-10-25T02:30:00.000Z', pausedBy: 'session-serviceTitle01', note: '服务取标题' },
    'session',
  )
  const serviceTitle = `${RETIRED_PREFIX} 服务取的标题`
  const snap = buildStateSnapshot(
    ctxWith([{ id: 'session-serviceTitle01', session: { header: {} } }], {
      sessionTitle: { rename() {}, get: () => ({ title: serviceTitle }) },
    }),
    deps,
    {},
  )
  const row = snap.history.find((item) => item.sessionId === 'session-serviceTitle01')
  ok(!!row, 'G-01：这一行要在 history 里')
  ok(row.title === serviceTitle && row.titleSource === 'session-title-service', `G-01：标题退路应走会话标题服务（实际 ${row.titleSource}）`)
  ok(
    row.kind === 'retired' && row.kindSource === 'not-in-book',
    `G-06：kind 由「不在册」决定，不靠服务给的标题（实际 ${row.kind}/${row.kindSource}）`,
  )
  ok(
    Array.isArray(row.retirementEvidence) && row.retirementEvidence.includes('title-prefix'),
    'G-06：服务给的标题前缀同样只进审计证据',
  )
}

// 13. G-01：project / key 走「账本（在任表）→ 会话 cwd」两级推断；推不出 ⇒ null + unresolved
{
  // ③ 先给索引补一条「离线会话的 cwd 线索」（真实索引里每条使命都带 project/projectPath）
  const cwdProjDir = path.join(root, 'cwdproj')
  fs.mkdirSync(cwdProjDir, { recursive: true })
  const indexDoc = JSON.parse(fs.readFileSync(indexFile, 'utf8'))
  indexDoc.missions = [
    ...(indexDoc.missions || []),
    { sessionId: 'session-cwdOnly03', lastActivity: 1791465000000, project: cwdProjDir, projectPath: cwdProjDir },
  ]
  fs.writeFileSync(indexFile, JSON.stringify(indexDoc), 'utf8')

  // ① 账本里有这个会话的**项目岗**（layer=project ⇒ dutyBookOf 归一成 registrations）
  // ② 账本里有这个会话的**岗位**（layer=domain ⇒ owners）
  seedPosts([
    { name: 'system', layer: 'system', project: 'tixiweihu', ownerSessionId: liveId, since: '2026-10-01T00:00:00.000Z' },
    { name: 'main', layer: 'project', project: 'other', ownerSessionId: 'session-offline01' },
    { name: 'asr', layer: 'domain', project: 'other', ownerSessionId: 'session-offline02' },
    { name: 'main', layer: 'project', project: 'proj2', ownerSessionId: 'session-regOnly01' },
    { name: 'asr', layer: 'domain', project: 'proj3', ownerSessionId: 'session-ownerOnly02' },
  ])

  for (const id of ['session-regOnly01', 'session-ownerOnly02', 'session-cwdOnly03', 'session-nowhere04']) {
    writeDomainStateAtomic(stateDir, id, { paused: true, pausedAt: '2026-10-25T02:40:00.000Z', pausedBy: id, note: '归属推断用例' }, 'session')
  }
  const snap = buildStateSnapshot(ctx, deps, {})
  const pick = (id) => snap.history.find((item) => item.sessionId === id) || {}

  const viaReg = pick('session-regOnly01')
  ok(viaReg.project === 'proj2' && viaReg.key === 'proj2:main', `G-01：项目岗优先（实际 project=${viaReg.project} key=${viaReg.key}）`)
  ok(viaReg.projectSource === 'registration', `G-01：项目岗的来源应标 registration（实际 ${viaReg.projectSource}）`)
  ok(viaReg.domain === 'main', 'G-01：项目岗的 domain 一并带出')
  ok(viaReg.title === null && viaReg.titleSource === 'unresolved', 'G-01：账本没有标题列 ⇒ 读不到就如实 null（不许编）')

  const viaOwner = pick('session-ownerOnly02')
  ok(viaOwner.project === 'proj3' && viaOwner.key === 'proj3:asr', `G-01：岗位次之（实际 project=${viaOwner.project} key=${viaOwner.key}）`)
  ok(viaOwner.projectSource === 'owners', `G-01：来源应标 owners（实际 ${viaOwner.projectSource}）`)

  const viaCwd = pick('session-cwdOnly03')
  ok(viaCwd.project === 'cwdproj', `G-01：账本里没有它时用会话 cwd 所属项目（实际 ${viaCwd.project}）`)
  ok(viaCwd.projectSource === 'session-cwd', `G-01：来源应标 session-cwd（实际 ${viaCwd.projectSource}）`)
  ok(viaCwd.key === null, 'G-01：只知道项目、不知道岗位 ⇒ key 给 null，不许硬凑 <项目>:main')

  const unresolved = pick('session-nowhere04')
  ok(unresolved.project === null && unresolved.key === null, 'G-01：推不出归属 ⇒ project / key 都是 null')
  ok(unresolved.projectSource === 'unresolved', `G-01：推不出要显式标 unresolved（实际 ${unresolved.projectSource}）`)

  // 与「唯一出口」逐字同一份结论（同一个 dutiesOf，不许两套实现）
  const verdict = dutyVerdictOf(dutiesOf(config).get('session-regOnly01') || [])
  ok(verdict.onDuty === true && verdict.dutyDomainKey === 'proj2:main', '在任表与 /state 必须同一结论')
  ok(selfDutyOf(config, 'session-ownerOnly02').dutyDomainKey === 'proj3:asr', 'selfDutyOf 与 /state 必须同一结论')
}

// 14. A+C（2026-11-12）：**骨架在子目录里 ≠ 未接入**（`qidongchengxu` 真实事故的回归护栏）
//
// 事故形态：PROJECT.md 在 `model-manager-package/` 子目录，项目根没有 ⇒ 旧 `hasProjectFile`
// （＝`root/PROJECT.md` 存在与否）判成 false，GUI 把它当"没接入"，岗位槽整块消失。
// 现在：① 接入与否**只看在任表**（与骨架无关）；② `skeleton` 这一段如实说"在哪、怎么来的、要不要确认"。
{
  const deepRoot = path.join(root, 'deep', 'qidongchengxu')
  fs.mkdirSync(path.join(deepRoot, 'model-manager-package'), { recursive: true })
  fs.writeFileSync(path.join(deepRoot, 'model-manager-package', 'PROJECT.md'), '# 在子目录里的骨架\n', 'utf8')
  fs.writeFileSync(
    indexFile,
    JSON.stringify({ generatedAt: '2026-11-12T00:00:00.000Z', counts: { missions: 0 }, projectRoots: [deepRoot], missions: [] }),
    'utf8',
  )
  const snap = buildStateSnapshot(ctx, deps, {})
  const row = snap.projects.find((item) => item.name === 'qidongchengxu')
  ok(!!row, '索引里的项目根必须被发现')
  ok(row.skeleton && row.skeleton.source === 'discovered', `骨架要靠受限发现找到（实际 ${row.skeleton && row.skeleton.source}）`)
  ok(row.skeleton.root === 'model-manager-package', `骨架根必须是那个子目录（实际 ${row.skeleton && row.skeleton.root}）`)
  ok(row.skeleton.needsConfirm === true, '发现所得必须标「待确认」（人确认一次才由 /initialize 记账）')
  ok(row.hasProjectFile === true, 'hasProjectFile 现在只表示「骨架文件找没找到」，找到就是 true')
  ok(row.adoption === 'unregistered', '接入与否只看在任表：没 <项目>:main 就是 unregistered，与骨架在不在无关')
  ok(row.skeleton.candidates.length === 1, '唯一候选要原样带出来，供 GUI 显示待确认')
  // 账本里记过之后，来源必须变成 ledger（GUI 才能说"这是账本记的，不是在猜"）
  const bookFile = path.join(stateDir, 'posts.json')
  const bookDoc = JSON.parse(fs.readFileSync(bookFile, 'utf8'))
  bookDoc.projects = {
    'prj-deep01': {
      projectId: 'prj-deep01',
      name: 'qidongchengxu',
      createdAt: '2026-11-12T00:00:00.000Z',
      createdBy: null,
      aliases: [],
      root: deepRoot,
      skeleton: { root: 'model-manager-package' },
    },
  }
  fs.writeFileSync(bookFile, JSON.stringify(bookDoc, null, 2), 'utf8')
  const after = buildStateSnapshot(ctx, deps, {}).projects.find((item) => item.name === 'qidongchengxu')
  ok(after.skeleton.source === 'ledger', `账本记过之后来源必须是 ledger（实际 ${after.skeleton.source}）`)
  ok(after.skeleton.needsConfirm === false, '账本记过就不需要再确认')
  // 账本里记过之后：来源变 ledger，而且要**盖过索引**（索引是运行态投影，账本才是声明）
  ok(after.rootSource === 'ledger', `账本记过之后项目根来源必须是 ledger（实际 ${after.rootSource}）`)
}

console.log(`[state] 用例 ${passed} 条全部通过`)
process.exit(0)
