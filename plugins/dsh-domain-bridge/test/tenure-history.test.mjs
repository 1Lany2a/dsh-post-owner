/**
 * 任职生命周期索引（`lib/core/tenure-history.js`）的验收。
 *
 * 这份文件守的是「界面上的历史会话与离岗时间**只能**来自岗位账本的任职事件」这条口径，
 * 逐条覆盖项目主派工点名的场景：
 *   · 本人退出（release）                       → TH2 / TH15
 *   · 换任前任（handoff）                       → TH3 / TH9（老账本 reason 是自由文本）
 *   · 会话再次上岗（release 后又 claim）         → TH4
 *   · 跨项目（同一会话在两个项目各有一段）       → TH5
 *   · 终结岗位历史（terminate 不改写离岗时间）   → TH6
 *   · 旧数据缺字段（迁移岗位 / 缺 at / 缺前缀）   → TH7 / TH8 / TH10 / TH11 / TH12
 *   · 不用窗口在线、旧退役标记、展示标题当证据    → TH14（这些字段根本不进本模块）
 *
 * 纪律：断言只读账本派生的结构；时间一律用固定 ISO，绝不断言"当前时间"。
 */
import assert from 'node:assert/strict'
import { buildTenureIndex, tenureEventShapeOf, tenureRowsOf, projectTenureOf } from '../lib/core/tenure-history.js'

let passed = 0
let failed = 0
const failures = []
function kase(id, title, fn) {
  try {
    fn()
    passed += 1
    console.log(`[PASS] ${id} ${title}`)
  } catch (error) {
    failed += 1
    failures.push({ id, title, message: String(error && error.message ? error.message : error) })
    console.log(`[FAIL] ${id} ${title} — ${error && error.message ? error.message : String(error)}`)
  }
}

/* ---------------------------------------------------------------- 夹具 */

const T1 = '2026-11-01T00:00:00.000Z'
const T2 = '2026-11-02T00:00:00.000Z'
const T3 = '2026-11-03T00:00:00.000Z'
const T4 = '2026-11-04T00:00:00.000Z'
const T5 = '2026-11-05T10:00:00.000Z'
const T6 = '2026-11-06T10:00:00.000Z'
const T7 = '2026-11-07T10:00:00.000Z'
const T8 = '2026-11-08T10:00:00.000Z'

let postSeq = 0
/** 造一个岗位账本记录（默认 staffed=vacant 由 owner 决定）。 */
function post(project, name, extra = {}) {
  postSeq += 1
  const history = extra.history || []
  return {
    postId: `${project}:p${postSeq}`,
    project,
    name,
    layer: extra.layer || (name === 'system' ? 'system' : name === 'main' ? 'project' : 'domain'),
    ownerSessionId: extra.ownerSessionId ?? null,
    since: extra.since ?? null,
    createdAt: extra.createdAt ?? T1,
    createdBy: extra.createdBy || 'test',
    revision: 1,
    history,
    terminatedAt: extra.terminatedAt ?? null,
    terminatedBy: extra.terminatedAt ? 'test' : null,
    terminateNote: null,
    meta: {},
  }
}
function bookOf(posts) {
  const map = {}
  for (const row of posts) map[row.postId] = row
  return { schemaVersion: 2, updatedAt: T1, seq: {}, posts: map }
}
function claim(sessionId, at) {
  return { sessionId, from: null, to: sessionId, reason: 'claim', at }
}
function handoff(from, to, at, reason = 'handoff') {
  return { sessionId: to, from, to, reason, at }
}
function release(sessionId, at) {
  return { sessionId, from: sessionId, to: null, reason: 'release', at }
}
function terminate(at) {
  return { sessionId: null, from: null, to: null, reason: 'terminate', at }
}
function projectOf(index, name) {
  const row = projectTenureOf(index, name)
  assert.ok(row, `项目 ${name} 不在索引里`)
  return row
}
function sessionOf(index, project, sessionId) {
  const row = projectOf(index, project).sessions.find((item) => item.sessionId === sessionId)
  assert.ok(row, `项目 ${project} 里没有会话 ${sessionId}`)
  return row
}
function anomalyCodes(index) {
  return index.anomalies.map((item) => item.code)
}

/* ---------------------------------------------------------------- 用例 */

kase('TH1', '空账本 ⇒ 空索引，不抛、不编造', () => {
  const index = buildTenureIndex({ schemaVersion: 2, posts: {} })
  assert.equal(index.ok, true)
  assert.equal(index.posts.length, 0)
  assert.equal(index.projects.length, 0)
  assert.equal(index.sessions.length, 0)
  assert.deepEqual(index.counts.posts, { total: 0, staffed: 0, vacant: 0, terminated: 0 })
  assert.deepEqual(index.counts.sessions, { total: 0, on: 0, off: 0, unknown: 0 })
})

kase('TH2', '本人退出：离岗时间＝release 事件 at，岗位变空缺', () => {
  const index = buildTenureIndex(
    bookOf([
      post('p', 'ui', { ownerSessionId: null, history: [claim('session-a', T1), release('session-a', T5)] }),
    ]),
  )
  const row = sessionOf(index, 'p', 'session-a')
  assert.equal(row.status, 'off')
  assert.equal(row.offAt, T5)
  assert.equal(row.offReason, 'release')
  assert.equal(row.lastPostKey, 'p:ui')
  assert.deepEqual(row.missing, [])
  assert.equal(projectOf(index, 'p').counts.vacant, 1)
  assert.equal(index.counts.sessions.off, 1)
  assert.equal(index.counts.offTimeMissing, 0)
})

kase('TH3', '换任前任：前任在换任 at 离岗、继任同一时刻上岗', () => {
  const index = buildTenureIndex(
    bookOf([
      post('p', 'main', {
        ownerSessionId: 'session-b',
        history: [claim('session-a', T1), handoff('session-a', 'session-b', T6)],
      }),
    ]),
  )
  const left = sessionOf(index, 'p', 'session-a')
  const joined = sessionOf(index, 'p', 'session-b')
  assert.equal(left.status, 'off')
  assert.equal(left.offAt, T6)
  assert.equal(left.offReason, 'handoff')
  assert.equal(joined.status, 'on')
  assert.equal(joined.onAt, T6)
  assert.equal(projectOf(index, 'p').counts.staffed, 1)
  assert.equal(index.counts.offTimeMissing, 0)
})

kase('TH4', '会话再次上岗：状态取最后一段，早先的离岗时间保留在片段里', () => {
  const index = buildTenureIndex(
    bookOf([
      post('p', 'ui', {
        ownerSessionId: 'session-a',
        history: [claim('session-a', T1), release('session-a', T3), claim('session-a', T5)],
      }),
    ]),
  )
  const row = sessionOf(index, 'p', 'session-a')
  assert.equal(row.status, 'on')
  assert.equal(row.onAt, T5)
  assert.equal(row.offAt, null)
  assert.equal(row.rejoined, true)
  assert.equal(row.episodes.length, 2)
  assert.equal(row.episodes[0].endAt, T3)
  assert.equal(index.counts.sessions.on, 1)
})

kase('TH5', '跨项目：同一会话两个项目各留一段，互不覆盖', () => {
  const index = buildTenureIndex(
    bookOf([
      post('p', 'ui', { ownerSessionId: null, history: [claim('session-a', T1), release('session-a', T3)] }),
      post('q', 'asr', { ownerSessionId: 'session-a', history: [claim('session-a', T5)] }),
    ]),
  )
  const inP = sessionOf(index, 'p', 'session-a')
  const inQ = sessionOf(index, 'q', 'session-a')
  assert.equal(inP.status, 'off')
  assert.equal(inP.offAt, T3)
  assert.equal(inQ.status, 'on')
  assert.equal(inQ.onAt, T5)
  const global = index.sessions.find((row) => row.sessionId === 'session-a')
  assert.equal(global.status, 'on')
  assert.equal(global.projects.length, 2)
  assert.equal(global.onProject, 'q')
})

kase('TH6', '终结岗位历史：终结不改写离岗时间，也不把终结时间当离岗时间', () => {
  const index = buildTenureIndex(
    bookOf([
      post('p', 'ui', {
        ownerSessionId: null,
        history: [claim('session-a', T1), release('session-a', T3), terminate(T7)],
        terminatedAt: T8,
      }),
    ]),
  )
  const row = sessionOf(index, 'p', 'session-a')
  assert.equal(row.status, 'off')
  assert.equal(row.offAt, T3, '离岗时间必须是 release 的 at，不是 terminatedAt')
  assert.equal(row.episodes.length, 1)
  const project = projectOf(index, 'p')
  assert.equal(project.counts.terminated, 1)
  assert.equal(project.sessionCounts.on, 0)
})

kase('TH7', '旧数据：迁移来的在岗岗位没有 history ⇒ 在岗但上岗时间缺失', () => {
  const index = buildTenureIndex(
    bookOf([post('p', 'asr', { ownerSessionId: 'session-old', since: '2026-11-02T00:00:00.000Z', createdBy: 'migration' })]),
  )
  const row = sessionOf(index, 'p', 'session-old')
  assert.equal(row.status, 'on')
  assert.equal(row.onAt, null, 'since 是迁移时间，不能冒充上岗时间')
  assert.deepEqual(row.missing, ['start-time'])
  assert.equal(row.evidence, 'owner-only')
  assert.equal(index.counts.offTimeMissing, 0)
})

kase('TH8', '旧数据：迁移来的空岗/墓碑没有 history ⇒ 明确「无历史」；1.0 后开的空岗则是「从没人」', () => {
  const index = buildTenureIndex(
    bookOf([
      post('p', 'docs', { ownerSessionId: null, createdBy: 'migration' }),
      post('p', 'ghost', { ownerSessionId: null, createdBy: 'migration', terminatedAt: T8 }),
      post('p', 'fresh', { ownerSessionId: null, createdBy: 'human:local' }),
    ]),
  )
  const project = projectOf(index, 'p')
  assert.equal(project.counts.vacant, 2)
  assert.equal(project.counts.terminated, 1)
  assert.equal(project.sessions.length, 0, '没有证据就不列会话，更不造离岗时间')
  assert.equal(index.counts.historyUnavailable, 2, '只有迁移来的两个判不出历史；人开的空岗是「从没人」')
  assert.deepEqual(index.counts.postsByTenure, { staffed: 0, left: 0, never: 1, unknown: 1, terminated: 1 })
})

kase('TH9', '老账本 reason 是自由文本：事件类型按 from/to 形状判', () => {
  const legacy = { sessionId: 'session-b', from: 'session-a', to: 'session-b', reason: '1.0 收尾完成，交接给接任者', at: T6 }
  assert.equal(tenureEventShapeOf(legacy), 'handoff')
  assert.equal(tenureEventShapeOf({ from: null, to: 'x', reason: '随便写', at: T1 }), 'join')
  assert.equal(tenureEventShapeOf({ from: 'x', to: null, reason: '退出', at: T1 }), 'leave')
  assert.equal(tenureEventShapeOf(terminate(T1)), 'terminate')
  assert.equal(tenureEventShapeOf({ from: 'x', to: 'x', at: T1 }), 'noop')
  const index = buildTenureIndex(bookOf([post('p', 'main', { ownerSessionId: 'session-b', history: [claim('session-a', T1), legacy] })]))
  assert.equal(sessionOf(index, 'p', 'session-a').offAt, T6)
  assert.equal(sessionOf(index, 'p', 'session-b').status, 'on')
})

kase('TH10', '旧账本缺前缀：从「换任/退出」开始记 ⇒ 补一段只知离岗时间的任职', () => {
  const index = buildTenureIndex(
    bookOf([post('p', 'docs', { ownerSessionId: null, history: [release('session-a', T3)] })]),
  )
  const row = sessionOf(index, 'p', 'session-a')
  assert.equal(row.status, 'off')
  assert.equal(row.offAt, T3)
  assert.equal(row.onAt, null)
  assert.deepEqual(row.missing, ['start-time'])
  assert.equal(row.episodes[0].prefixMissing, true)
  assert.ok(anomalyCodes(index).includes('prefix-missing'))
})

kase('TH11', '事件缺 at：离岗时间缺失 ⇒ unknown + missing，不拿当前时间补', () => {
  const index = buildTenureIndex(
    bookOf([
      post('p', 'ui', { ownerSessionId: null, history: [claim('session-a', null), release('session-a', null)] }),
    ]),
  )
  const row = sessionOf(index, 'p', 'session-a')
  assert.equal(row.status, 'unknown')
  assert.equal(row.offAt, null)
  assert.ok(row.missing.includes('off-time'))
  assert.equal(index.counts.sessions.unknown, 1)
  assert.equal(index.counts.offTimeMissing, 1)
  assert.ok(anomalyCodes(index).includes('event-time-missing'))
})

kase('TH12', '历史与现状冲突：账本 owner 优先，缺的上岗时间如实标缺失', () => {
  const index = buildTenureIndex(
    bookOf([
      post('p', 'ui', { ownerSessionId: 'session-b', history: [claim('session-a', T1), release('session-a', T3)] }),
    ]),
  )
  const row = sessionOf(index, 'p', 'session-b')
  assert.equal(row.status, 'on')
  assert.equal(row.onAt, null)
  assert.deepEqual(row.missing, ['start-time'])
  assert.equal(row.evidence, 'owner-only')
  assert.ok(anomalyCodes(index).includes('owner-not-in-history'))
  assert.equal(index.counts.offTimeMissing, 0)
})

kase('TH13', '同项目内换岗：最后任职取当前岗位，早先的离岗时间仍在片段里', () => {
  const index = buildTenureIndex(
    bookOf([
      post('p', 'ui', {
        ownerSessionId: null,
        history: [claim('session-a', T1), handoff('session-a', 'session-b', T3), release('session-b', T4)],
      }),
      post('p', 'asr', { ownerSessionId: 'session-a', history: [claim('session-a', T5)] }),
    ]),
  )
  const row = sessionOf(index, 'p', 'session-a')
  assert.equal(row.status, 'on')
  assert.equal(row.lastPostKey, 'p:asr')
  assert.equal(row.rejoined, true)
  assert.equal(row.episodes.length, 2)
  const earlier = row.episodes.find((item) => item.postKey === 'p:ui')
  assert.equal(earlier.endAt, T3, '早先那段 ui 的离岗时间要保留（别被当前任职覆盖）')
  assert.equal(sessionOf(index, 'p', 'session-b').offAt, T4)
})

kase('TH14', '窗口在线 / 旧退役标记 / 展示标题都不参与判定（也不进索引）', () => {
  const withNoise = post('p', 'ui', { ownerSessionId: null, history: [claim('session-a', T1), release('session-a', T3)] })
  withNoise.online = true
  withNoise.title = '【在岗】ui 2099-01-01 00:00'
  withNoise.retired = true
  withNoise.retiredAt = T8
  const index = buildTenureIndex(bookOf([withNoise]))
  const row = sessionOf(index, 'p', 'session-a')
  assert.equal(row.status, 'off')
  assert.equal(row.offAt, T3)
  assert.equal(row.offReason, 'release')
  assert.equal(JSON.stringify(index).includes('【在岗】'), false)
})

kase('TH15', '纯读：生成索引不修改入参账本', () => {
  const source = bookOf([post('p', 'ui', { ownerSessionId: 'session-a', history: [claim('session-a', T1)] })])
  const before = JSON.stringify(source)
  buildTenureIndex(source)
  assert.equal(JSON.stringify(source), before)
})

kase('TH16', '坏输入与读不懂的事件：降级成异常，不抛、不产生假任职', () => {
  const empty = buildTenureIndex(null)
  assert.equal(empty.ok, true)
  assert.equal(empty.posts.length, 0)
  assert.ok(empty.warnings.length >= 1)
  const weird = buildTenureIndex(
    bookOf([
      post('p', 'ui', { ownerSessionId: null, history: [{ sessionId: null, from: null, to: null, reason: '看不懂', at: T1 }] }),
    ]),
  )
  assert.equal(projectOf(weird, 'p').sessions.length, 0)
  assert.ok(anomalyCodes(weird).includes('event-unrecognized'))
})

kase('TH17', '同会话交给自己（from=to）：记异常，不新开任职', () => {
  const index = buildTenureIndex(
    bookOf([
      post('p', 'ui', { ownerSessionId: 'session-a', history: [claim('session-a', T1), handoff('session-a', 'session-a', T3)] }),
    ]),
  )
  const row = sessionOf(index, 'p', 'session-a')
  assert.equal(row.status, 'on')
  assert.equal(row.episodes.length, 1)
  assert.ok(anomalyCodes(index).includes('event-noop'))
})

kase('TH18', '项目会话排序与计数：在岗在前，历史按离岗时间倒序', () => {
  const index = buildTenureIndex(
    bookOf([
      post('p', 'main', { ownerSessionId: 'session-on', history: [claim('session-on', T6)] }),
      post('p', 'ui', { ownerSessionId: null, history: [claim('session-old', T1), release('session-old', T3)] }),
      post('p', 'asr', { ownerSessionId: null, history: [claim('session-newer', T2), release('session-newer', T5)] }),
    ]),
  )
  const project = projectOf(index, 'p')
  assert.deepEqual(project.sessionCounts, { on: 1, off: 2, unknown: 0 })
  const ids = project.sessions.map((row) => row.sessionId)
  assert.deepEqual(ids, ['session-on', 'session-newer', 'session-old'])
})

kase('TH19', '历史说 A 还开着、账本却已是 B：A 不能算在岗，B 在岗且上岗时间缺失', () => {
  const index = buildTenureIndex(
    bookOf([post('p', 'ui', { ownerSessionId: 'session-b', history: [claim('session-a', T1)] })]),
  )
  const a = sessionOf(index, 'p', 'session-a')
  const b = sessionOf(index, 'p', 'session-b')
  assert.equal(b.status, 'on')
  assert.equal(b.onAt, null)
  assert.equal(a.status, 'unknown', 'A 的片段已被账本现状收口，只是没记到时间')
  assert.equal(a.offAt, null)
  assert.ok(a.missing.includes('off-time'))
  assert.ok(anomalyCodes(index).includes('owner-mismatch'))
})

kase('TH20', '界面扁平行：每个「项目 × 会话」只出最后一段，active/leftAt 可直接渲染', () => {
  const index = buildTenureIndex(
    bookOf([
      post('p', 'ui', { ownerSessionId: null, history: [claim('session-a', T1), release('session-a', T3)] }),
      post('p', 'asr', { ownerSessionId: 'session-a', history: [claim('session-a', T5)] }),
      post('q', 'main', { ownerSessionId: null, history: [claim('session-a', T2), release('session-a', T4)] }),
    ]),
  )
  const rows = tenureRowsOf(index).filter((row) => row.sessionId === 'session-a')
  assert.equal(rows.length, 2, '两个项目各一行；同项目换岗只留最后一段')
  const inP = rows.find((row) => row.project === 'p')
  const inQ = rows.find((row) => row.project === 'q')
  assert.equal(inP.key, 'p:asr')
  assert.equal(inP.active, true)
  assert.equal(inP.leftAt, null)
  assert.equal(inQ.key, 'q:main')
  assert.equal(inQ.active, false)
  assert.equal(inQ.leftAt, T4)
  assert.equal(inQ.unknown, false)
})

if (failed) {
  console.log(`\n=== ${passed} passed, ${failed} failed ===`)
  for (const item of failures) console.log(`- ${item.id} ${item.title}: ${item.message}`)
  process.exit(1)
}
console.log(`\n[tenure-history] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
