/**
 * dsh-post-owner — **任职生命周期索引**（只读派生，账本唯一依据）。
 *
 * 为什么有这个文件（2026-11-28，项目主派工「岗位状态 + 项目底板历史会话」）：
 *   界面上要回答两个问题，而答案**只能**来自岗位账本 `state/posts.json`：
 *     ① 这个岗位现在是在岗、空缺，还是已终结？
 *     ② 这条会话在这个项目里最后担任的是哪个岗位、什么时候离岗的？
 *   以前 GUI 的「历史会话」吃的是 `state/domains/*.json` 的 session 级暂停/退役记录，
 *   显示的时间是**记录落盘时间**；窗口在线状态与展示标题也被拿来当证据。
 *   这三样都不是任职事件，会把「关窗」「改名」「旧退役标记」误读成「离岗」。
 *
 * 本模块的口径（详细定义见 projectlog 的口径文档）：
 *   · 岗位三态＝`terminated > staffed > vacant`（与 `posts.js:postState()` 同一判据）；
 *   · 一段任职（episode）＝ `[startAt, endAt)`，事件类型**按 from/to 形状判**，不认 `reason` 文本
 *     （老账本的 reason 是自由文本，例如「1.0 收尾完成，交接给…」）：
 *       - from 为空、to 有值        ⇒ 上岗（claim / 新一段任职开始）
 *       - from、to 都有值且不相同    ⇒ 换任（前任在 at 离岗、继任在 at 上岗）
 *       - from 有值、to 为空        ⇒ 离岗（release）
 *       - from、to 都为空           ⇒ terminate / handoff-withdrawn（看 reason，不改任职）
 *   · 时间只认事件 `at`（以及账本 `terminatedAt`）；**绝不**用当前时间补、不用记录落盘时间、
 *     不用窗口在线、不用标题前缀；
 *   · 老数据缺字段时**明确标缺失**（`missing:['start-time'|'off-time'|'history']`），不猜：
 *       - 迁移来的岗位 history 为空但有 ownerSessionId ⇒ 在岗，上岗时间未知；
 *         `since` 是迁移时间，**不当**上岗时间（只原样带出）；
 *       - 空岗且 history 为空 ⇒ 没有可列的历史，不把"从没人来过"说成"有人离岗"；
 *       - 老账本从「换任/退出」开始记（缺前任的上岗行）⇒ 给前任补一段「只知离岗时间」的任职，
 *         标 `prefixMissing`，上岗时间仍然是缺失。
 *
 * 纪律：**纯函数、永不抛**。入参只读（不修改 book/history），没有文件系统、没有宿主依赖，
 * `lib/core/` 允许被适配层调用，反向依赖一行都没有。
 */

/* ---------------------------------------------------------------- 小工具 */

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
function isoOf(value) {
  const text = textOf(value)
  return text || null
}
function compareIso(a, b) {
  const left = textOf(a)
  const right = textOf(b)
  if (left === right) return 0
  if (!left) return -1
  if (!right) return 1
  return left < right ? -1 : 1
}
function latestOf(items, keyOf) {
  let best = null
  for (const item of items) {
    const at = keyOf(item)
    if (best === null || compareIso(at, keyOf(best)) > 0) best = item
  }
  return best
}
function pushUnique(list, value) {
  if (value && !list.includes(value)) list.push(value)
}

/* ---------------------------------------------------------------- 事件形状 */

/**
 * 一条账本任职事件的**结构类型**（不读 reason 文本，只有「双方为空」时才看 reason）。
 * 导出给测试与审计用；返回：
 *   `join` / `handoff` / `leave` / `terminate` / `handoff-withdrawn` / `noop` / `unrecognized`
 * `noop`：from 与 to 相同（同会话"交给自己"，账本异常，不产生新任职）。
 */
export function tenureEventShapeOf(event) {
  const row = isPlainObject(event) ? event : {}
  const from = textOf(row.from) || null
  const to = textOf(row.to) || null
  const reason = textOf(row.reason).toLowerCase()
  if (reason === 'terminate') return 'terminate'
  if (reason === 'handoff-withdrawn') return 'handoff-withdrawn'
  if (from && to) return from === to ? 'noop' : 'handoff'
  if (!from && to) return 'join'
  if (from && !to) return 'leave'
  if (reason === 'claim') return 'claim-missing-target'
  return 'unrecognized'
}

/* ---------------------------------------------------------------- 单岗位任职 */

function emptyPostRow(post) {
  return {
    postId: textOf(post.postId) || null,
    key: `${textOf(post.project)}:${textOf(post.name)}`,
    project: textOf(post.project) || null,
    name: textOf(post.name) || null,
    layer: textOf(post.layer) || 'domain',
    state: 'vacant',
    ownerSessionId: textOf(post.ownerSessionId) || null,
    since: isoOf(post.since),
    createdAt: isoOf(post.createdAt),
    terminatedAt: isoOf(post.terminatedAt),
    historyCount: 0,
    episodes: [],
    anomalies: [],
  }
}

function addAnomaly(row, code, detail) {
  const item = { code, postId: row.postId }
  if (detail && typeof detail === 'object') Object.assign(item, detail)
  row.anomalies.push(item)
}

/**
 * 把**一个岗位**的历史事件回放成任职片段。
 * 事件按账本里的**文件顺序**回放（append-only 账本的真值顺序），只在 `at` 倒退时记一条异常。
 */
function buildPostTenure(post) {
  const row = emptyPostRow(isPlainObject(post) ? post : {})
  const events = Array.isArray(post && post.history) ? post.history : []
  row.historyCount = events.length
  const owner = textOf(post && post.ownerSessionId) || null
  const terminatedAt = isoOf(post && post.terminatedAt)
  row.state = terminatedAt ? 'terminated' : owner ? 'staffed' : 'vacant'

  /** 当前打开着的片段下标（null ＝ 现在没人）。 */
  let open = null
  let previousAt = null

  const pushEpisode = (episode) => {
    if (episode.ended !== true) episode.ended = false
    row.episodes.push(episode)
    return row.episodes.length - 1
  }
  const close = (index, at, endReason, extra) => {
    if (index === null || index === undefined || !row.episodes[index]) return
    const episode = row.episodes[index]
    episode.endAt = isoOf(at)
    episode.endReason = endReason || null
    /* `ended` 与 `endAt` 必须分开：账本说"这段结束了"但事件没有 at 时，endAt 为空，
       可它不是"还开着"。只看 endAt 会把这种片段又算回在岗。 */
    episode.ended = true
    if (!episode.endAt) pushUnique(episode.missing, 'off-time')
    if (extra && extra.anomaly) addAnomaly(row, extra.anomaly, { index })
  }

  events.forEach((event, index) => {
    const ev = isPlainObject(event) ? event : {}
    const at = isoOf(ev.at)
    const sessionId = textOf(ev.sessionId) || textOf(ev.to) || textOf(ev.from) || null
    const shape = tenureEventShapeOf(ev)
    if (!at) addAnomaly(row, 'event-time-missing', { index })
    if (at && previousAt && at < previousAt) addAnomaly(row, 'event-out-of-order', { index, at, previousAt })
    if (at) previousAt = at

    if (shape === 'join') {
      const to = textOf(ev.to) || null
      if (open !== null) {
        addAnomaly(row, 'join-while-staffed', { index, current: row.episodes[open].sessionId })
        close(open, at, 'superseded', { anomaly: 'previous-episode-cut-short', detail: { index } })
      }
      open = pushEpisode({
        sessionId: to,
        startAt: at,
        startSource: at ? 'event' : 'unknown',
        endAt: null,
        endReason: null,
        evidence: 'history',
        missing: at ? [] : ['start-time'],
        prefixMissing: false,
      })
      return
    }

    if (shape === 'handoff') {
      const from = textOf(ev.from) || null
      const to = textOf(ev.to) || null
      if (open === null) {
        /* 老账本常见：从 A 交接，但没有 A 的上岗行。A 确实在 at 离岗——这段时间是真的，
           上岗时间不知道，如实标 prefixMissing + start-time 缺失。 */
        pushEpisode({
          sessionId: from,
          startAt: null,
          startSource: 'unknown',
          endAt: at,
          ended: true,
          endReason: 'handoff',
          evidence: 'history',
          missing: at ? ['start-time'] : ['start-time', 'off-time'],
          prefixMissing: true,
        })
        addAnomaly(row, 'prefix-missing', { index, sessionId: from })
      } else if (row.episodes[open].sessionId !== from) {
        addAnomaly(row, 'handoff-from-mismatch', { index, expected: row.episodes[open].sessionId, got: from })
        close(open, at, 'handoff')
      } else {
        close(open, at, 'handoff')
      }
      open = pushEpisode({
        sessionId: to,
        startAt: at,
        startSource: at ? 'event' : 'unknown',
        endAt: null,
        endReason: null,
        evidence: 'history',
        missing: at ? [] : ['start-time'],
        prefixMissing: false,
      })
      return
    }

    if (shape === 'leave') {
      const from = textOf(ev.from) || null
      if (open === null) {
        pushEpisode({
          sessionId: from,
          startAt: null,
          startSource: 'unknown',
          endAt: at,
          ended: true,
          endReason: 'release',
          evidence: 'history',
          missing: at ? ['start-time'] : ['start-time', 'off-time'],
          prefixMissing: true,
        })
        addAnomaly(row, 'prefix-missing', { index, sessionId: from })
      } else if (row.episodes[open].sessionId !== from) {
        addAnomaly(row, 'release-from-mismatch', { index, expected: row.episodes[open].sessionId, got: from })
        close(open, at, 'release')
      } else {
        close(open, at, 'release')
      }
      open = null
      return
    }

    if (shape === 'terminate') {
      if (open !== null) {
        addAnomaly(row, 'terminate-while-staffed', { index, sessionId: row.episodes[open].sessionId })
        close(open, at || terminatedAt, 'terminate')
        open = null
      }
      return
    }

    if (shape === 'handoff-withdrawn') return

    if (shape === 'noop') {
      addAnomaly(row, 'event-noop', { index, sessionId: sessionId })
      return
    }

    addAnomaly(row, 'event-unrecognized', { index, reason: textOf(ev.reason) || null, sessionId })
  })

  /* ── 与账本现状对账：`ownerSessionId` / `terminatedAt` 是当前真值，历史只是过程证据 ── */
  if (row.state === 'terminated') {
    if (open !== null) {
      addAnomaly(row, 'terminated-while-staffed', { sessionId: row.episodes[open].sessionId })
      close(open, terminatedAt, 'terminate')
      open = null
    }
    if (owner) addAnomaly(row, 'terminated-with-owner')
    if (!row.episodes.length && row.historyCount === 0 && textOf(post && post.createdBy).toLowerCase() === 'migration') {
      row.historyUnavailable = true
    }
    return row
  }

  if (row.state === 'staffed') {
    if (open === null) {
      if (row.episodes.length) addAnomaly(row, 'owner-not-in-history', { owner })
      else if (events.length) addAnomaly(row, 'history-without-owner')
      open = pushEpisode({
        sessionId: owner,
        startAt: null,
        startSource: 'unknown',
        endAt: null,
        endReason: null,
        evidence: 'owner-only',
        missing: ['start-time'],
        prefixMissing: row.episodes.length > 0,
      })
      if (events.length === 0) addAnomaly(row, 'history-empty-for-staffed')
    } else if (row.episodes[open].sessionId !== owner) {
      addAnomaly(row, 'owner-mismatch', { history: row.episodes[open].sessionId, ledger: owner })
      close(open, null, 'superseded')
      open = pushEpisode({
        sessionId: owner,
        startAt: null,
        startSource: 'unknown',
        endAt: null,
        endReason: null,
        evidence: 'owner-only',
        missing: ['start-time'],
        prefixMissing: true,
      })
    }
    return row
  }

  /* vacant */
  if (open !== null) {
    addAnomaly(row, 'history-open-but-vacant', { sessionId: row.episodes[open].sessionId })
    close(open, null, 'unknown')
  }
  if (owner) addAnomaly(row, 'vacant-with-owner', { owner })
  if (!row.episodes.length && row.historyCount === 0) {
    /* 只有**迁移来的**空岗才判不出历史：它的 `createdAt` 是迁移时间，之前有没有人担任过没有记录。
       1.0 之后由人/命令开的岗，任职事件从开出那一刻就在记 —— 没有事件就是"从没人担任过"，
       如实说空缺，不把"没有历史"当成"历史缺失"。 */
    row.historyUnavailable = textOf(post && post.createdBy).toLowerCase() === 'migration'
  }
  return row
}

/* ---------------------------------------------------------------- 项目维度 */

function emptyProjectRow(project) {
  return {
    project,
    counts: { total: 0, staffed: 0, vacant: 0, terminated: 0 },
    sessionCounts: { on: 0, off: 0, unknown: 0 },
    sessions: [],
  }
}

function sessionRowFor(sessionId, project) {
  return {
    sessionId,
    project,
    status: 'unknown',
    lastPostId: null,
    lastPostKey: null,
    lastPostName: null,
    lastPostLayer: null,
    onAt: null,
    offAt: null,
    offReason: null,
    evidence: 'none',
    missing: [],
    episodes: [],
    anomalies: [],
  }
}

/**
 * 把单岗位片段汇总成「项目 × 会话」的最后任职。
 * 规则：以**该项目内**最后结束的一段任职为准；还有打开着的片段 ⇒ 在岗；
 * 最后一段没有 endAt ⇒ 不知道什么时候离岗（status=`unknown`，missing 带 `off-time`）。
 */
function summarizeProjectSessions(projectRow, postRows) {
  /** @type {Map<string, object>} */
  const bySession = new Map()
  for (const post of postRows) {
    for (const episode of post.episodes) {
      if (!episode.sessionId) continue
      let row = bySession.get(episode.sessionId)
      if (!row) {
        row = sessionRowFor(episode.sessionId, projectRow.project)
        bySession.set(episode.sessionId, row)
      }
      row.episodes.push({
        postId: post.postId,
        postKey: post.key,
        postName: post.name,
        layer: post.layer,
        postState: post.state,
        startAt: episode.startAt,
        endAt: episode.endAt,
        ended: episode.ended === true,
        endReason: episode.endReason,
        startSource: episode.startSource,
        evidence: episode.evidence,
        missing: [...episode.missing],
        prefixMissing: episode.prefixMissing === true,
      })
    }
  }

  for (const row of bySession.values()) {
    /* 打开着的片段（`ended !== true`，且岗位现在仍由它担任）⇒ 在岗。
       历史里"打开"但账本已不是它（租约式脏数据）不算在岗。 */
    const stillOn = row.episodes.filter((item) => !item.ended && item.postState === 'staffed')
    if (stillOn.length) {
      const current = latestOf(stillOn, (item) => item.startAt) || stillOn[0]
      row.status = 'on'
      row.lastPostId = current.postId
      row.lastPostKey = current.postKey
      row.lastPostName = current.postName
      row.lastPostLayer = current.layer
      row.onAt = current.startAt
      row.offAt = null
      row.offReason = null
      row.evidence = current.evidence
      row.missing = [...current.missing]
      if (stillOn.length > 1) row.anomalies.push({ code: 'session-holds-multiple-posts' })
      if (row.episodes.length > stillOn.length) {
        /* 之前还有已经结束的任职 ⇒ 这是"再次上岗"，把早先的离岗时间保留在 episodes 里。 */
        row.rejoined = true
      }
      continue
    }

    const finished = row.episodes.filter((item) => item.ended)
    const openButStale = row.episodes.filter((item) => !item.ended)
    if (finished.length) {
      const last = latestOf(finished, (item) => item.endAt)
      /* 结束了但没记到时间 ⇒ 只能判"离岗时间缺失"，不能说它是 off（off 必须有时间）。 */
      row.status = last.endAt ? 'off' : 'unknown'
      row.lastPostId = last.postId
      row.lastPostKey = last.postKey
      row.lastPostName = last.postName
      row.lastPostLayer = last.layer
      row.offAt = last.endAt
      row.offReason = last.endReason
      row.onAt = last.startAt
      row.evidence = last.evidence
      row.missing = [...last.missing]
      if (!last.endAt) pushUnique(row.missing, 'off-time')
      if (openButStale.length) {
        row.anomalies.push({ code: 'stale-open-episode' })
        pushUnique(row.missing, 'off-time')
      }
      continue
    }

    /* 只有"打开但没有结束"的片段，且岗位已不是它在任 ⇒ 离岗时间未知。 */
    const last = latestOf(row.episodes, (item) => item.startAt) || row.episodes[0]
    row.status = 'unknown'
    row.lastPostId = last.postId
    row.lastPostKey = last.postKey
    row.lastPostName = last.postName
    row.lastPostLayer = last.layer
    row.onAt = last.startAt
    row.offAt = null
    row.offReason = null
    row.evidence = last.evidence
    row.missing = [...last.missing]
    pushUnique(row.missing, 'off-time')
    row.anomalies.push({ code: 'off-time-missing' })
  }

  const rows = [...bySession.values()].sort((a, b) => {
    if (a.status !== b.status) {
      const rank = { on: 0, unknown: 1, off: 2 }
      return (rank[a.status] ?? 9) - (rank[b.status] ?? 9)
    }
    const diff = compareIso(b.offAt || b.onAt, a.offAt || a.onAt)
    return diff !== 0 ? diff : a.sessionId.localeCompare(b.sessionId)
  })
  projectRow.sessions = rows
  projectRow.sessionCounts = {
    on: rows.filter((row) => row.status === 'on').length,
    off: rows.filter((row) => row.status === 'off').length,
    unknown: rows.filter((row) => row.status === 'unknown').length,
  }
}

/* ---------------------------------------------------------------- 入口 */

/**
 * 由账本现算任职生命周期索引。**纯读、永不抛**。
 *
 * @param {object} book `posts.json` 的账本对象（`{ posts: { [postId]: post } }`）
 * @returns {{
 *   ok: boolean,
 *   posts: object[],
 *   projects: object[],
 *   sessions: object[],
 *   counts: object,
 *   anomalies: object[],
 *   warnings: string[],
 * }}
 */
export function buildTenureIndex(book) {
  const warnings = []
  const posts = []
  const anomalies = []
  try {
    const source = isPlainObject(book) && isPlainObject(book.posts) ? book.posts : {}
    const entries = Object.values(source)
    if (!isPlainObject(book)) warnings.push('账本不是对象 ⇒ 任职生命周期索引为空，不猜')
    for (const post of entries) {
      if (!isPlainObject(post) || !textOf(post.postId)) continue
      let row
      try {
        row = buildPostTenure(post)
      } catch (error) {
        warnings.push(`岗位 ${textOf(post.postId) || '?'} 的任职回放失败（${error && error.message ? error.message : String(error)}）⇒ 该岗位留空`)
        continue
      }
      for (const item of row.anomalies) anomalies.push(item)
      posts.push(row)
    }
  } catch (error) {
    warnings.push(`任职生命周期索引生成失败（${error && error.message ? error.message : String(error)}）⇒ 整段留空，不猜`)
  }

  posts.sort((a, b) => {
    const project = textOf(a.project).localeCompare(textOf(b.project))
    if (project !== 0) return project
    const name = textOf(a.name).localeCompare(textOf(b.name))
    return name !== 0 ? name : textOf(a.postId).localeCompare(textOf(b.postId))
  })

  const projectMap = new Map()
  for (const post of posts) {
    const name = post.project || '（无项目）'
    if (!projectMap.has(name)) projectMap.set(name, [])
    projectMap.get(name).push(post)
  }
  const projects = []
  for (const [name, list] of [...projectMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const row = emptyProjectRow(name)
    for (const post of list) {
      row.counts.total += 1
      if (post.state === 'staffed') row.counts.staffed += 1
      else if (post.state === 'terminated') row.counts.terminated += 1
      else row.counts.vacant += 1
    }
    try {
      summarizeProjectSessions(row, list)
    } catch (error) {
      warnings.push(`项目 ${name} 的会话历史生成失败（${error && error.message ? error.message : String(error)}）⇒ 该段留空`)
    }
    projects.push(row)
  }

  /* 全局会话视图：同一会话可能出现在多个项目（跨项目），逐项目保留明细。 */
  const sessionMap = new Map()
  for (const project of projects) {
    for (const row of project.sessions) {
      let entry = sessionMap.get(row.sessionId)
      if (!entry) {
        entry = {
          sessionId: row.sessionId,
          status: 'off',
          projects: [],
          onProject: null,
          lastProject: null,
          lastPostKey: null,
          lastPostName: null,
          offAt: null,
          offReason: null,
          missing: [],
        }
        sessionMap.set(row.sessionId, entry)
      }
      entry.projects.push({
        project: project.project,
        status: row.status,
        postKey: row.lastPostKey,
        postName: row.lastPostName,
        onAt: row.onAt,
        offAt: row.offAt,
        offReason: row.offReason,
        missing: [...row.missing],
      })
      if (row.status === 'on') {
        entry.status = 'on'
        entry.onProject = project.project
        entry.lastPostKey = row.lastPostKey
        entry.lastPostName = row.lastPostName
        entry.offAt = null
        entry.offReason = null
        entry.missing = []
        continue
      }
      if (entry.status === 'on') continue
      if (row.status === 'unknown') {
        entry.status = 'unknown'
        pushUnique(entry.missing, 'off-time')
      }
      if (!entry.offAt || compareIso(row.offAt, entry.offAt) > 0) {
        entry.lastProject = project.project
        entry.lastPostKey = row.lastPostKey
        entry.lastPostName = row.lastPostName
        entry.offAt = row.offAt
        entry.offReason = row.offReason
        if (row.status === 'unknown') entry.status = 'unknown'
        else if (entry.status !== 'unknown') entry.status = 'off'
        for (const item of row.missing) pushUnique(entry.missing, item)
      }
    }
  }
  const sessions = [...sessionMap.values()].sort((a, b) => {
    const rank = { on: 0, unknown: 1, off: 2 }
    const diff = (rank[a.status] ?? 9) - (rank[b.status] ?? 9)
    if (diff !== 0) return diff
    return a.sessionId.localeCompare(b.sessionId)
  })

  const counts = {
    posts: {
      total: posts.length,
      staffed: posts.filter((row) => row.state === 'staffed').length,
      vacant: posts.filter((row) => row.state === 'vacant').length,
      terminated: posts.filter((row) => row.state === 'terminated').length,
    },
    /* 界面的「岗位状态」四栏：在岗 / 离岗（曾有人、现在空着）/ 空缺（从没人）/ 无历史（判不出）。
       与 `posts` 的二态（staffed/vacant/terminated）是同一份数据，只是把 vacant 拆开。 */
    postsByTenure: {
      staffed: 0,
      left: 0,
      never: 0,
      unknown: 0,
      terminated: 0,
    },
    sessions: {
      total: sessions.length,
      on: sessions.filter((row) => row.status === 'on').length,
      off: sessions.filter((row) => row.status === 'off').length,
      unknown: sessions.filter((row) => row.status === 'unknown').length,
    },
    offTimeMissing: sessions.filter((row) => row.status !== 'on' && !row.offAt).length,
    historyUnavailable: posts.filter((row) => row.historyUnavailable === true).length,
  }
  for (const post of posts) {
    if (post.state === 'staffed') counts.postsByTenure.staffed += 1
    else if (post.state === 'terminated') counts.postsByTenure.terminated += 1
    else if (post.episodes.length) counts.postsByTenure.left += 1
    else if (post.historyUnavailable) counts.postsByTenure.unknown += 1
    else counts.postsByTenure.never += 1
  }

  if (counts.offTimeMissing) {
    warnings.push(
      `有 ${counts.offTimeMissing} 条离岗记录算不出离岗时间（旧账本缺事件时间 / 缺前任的上岗行）⇒ ` +
        '按「离岗时间缺失」呈现，不拿窗口状态或标题顶替',
    )
  }
  if (counts.historyUnavailable) {
    warnings.push(
      `有 ${counts.historyUnavailable} 个岗位是迁移来的、账本里没有任何任职事件 ⇒ ` +
        '无法判断以前有没有人来过，按「无历史」呈现，不编造离岗记录',
    )
  }

  return { ok: true, posts, projects, sessions, counts, anomalies, warnings }
}

/** 便于调用方只要项目那一份时的薄封装（同一个 derivation，不另算一套）。 */
export function projectTenureOf(index, project) {
  const name = textOf(project)
  if (!index || !Array.isArray(index.projects) || !name) return null
  return index.projects.find((row) => row.project === name) || null
}

/**
 * 给界面用的**扁平行**：每个「项目 × 会话」只出一行，内容是它在该项目里的**最后一段**任职。
 * 形状刻意贴近 `{ sessionId, key, project, domain, since, leftAt, active }`，让已经按这个形状
 * 渲染的页面（/state.tenures 的消费方）不用改渲染代码就能换成"账本任职事件"这份口径。
 *
 * `key` 是 `项目:岗位名`（不是内部 postId）；`active`＝现在仍担任该项目岗位；
 * `leftAt` 缺失时 `unknown:true`，页面应显示「离岗时间缺失」而不是猜。
 */
export function tenureRowsOf(index) {
  const rows = []
  if (!index || !Array.isArray(index.projects)) return rows
  for (const project of index.projects) {
    for (const row of project.sessions || []) {
      rows.push({
        sessionId: row.sessionId,
        postId: row.lastPostId || null,
        key: row.lastPostKey || null,
        project: project.project,
        domain: row.lastPostName || null,
        since: row.onAt || null,
        leftAt: row.offAt || null,
        active: row.status === 'on',
        status: row.status,
        offReason: row.offReason || null,
        missing: [...(row.missing || [])],
        unknown: row.status !== 'on' && !row.offAt,
      })
    }
  }
  return rows
}
