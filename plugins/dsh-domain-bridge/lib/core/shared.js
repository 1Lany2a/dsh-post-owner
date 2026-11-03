/**
 * dsh-domain-bridge — shared constants, portable runtime paths and the small generic helpers.
 *
 * Split out of the single-file lib/bridge.js in v0.6.3 (pure move: no behaviour change).
 * The package entry point stays lib/bridge.js, which re-exports this module.
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'

/**
 * 包名在 1.0 改成 `dsh-post-owner`，但 **`PLUGIN` 故意留在旧值**：
 * 它是**数据目录名**（`<homedir>/.dsh/<PLUGIN>`）与路由前缀 `/api/<PLUGIN>/*`，
 * 改它等于搬家——老用户已有的 `state/posts.json` 会被留在旧目录里，看起来像"账本空了"。
 * 换名属于**安装期动作**（改 profile 依赖名 → 重装 → 重启），不在改代码时顺手做。
 */
export const PLUGIN = 'dsh-domain-bridge'
export const VERSION = '1.0.0'
/**
 * v0.3.6 审计 traceId（项目规则 vibe-audit-logger-lite）：本次三处行为日志共用它，
 * 完整故事线落在 projectlog/2026-10-12-域桥v0.3.6-F1F2F4交接防混乱.md。
 */
export const TRACE_ID = 'bridge-v036-1012'
/** v0.4.0 审计 traceId（同上规则）：暂停/入队/恢复重投/撤回的行为日志共用它。 */
export const TRACE_ID_V040 = 'bridge-v040-1013'
/** v0.4.1 审计 traceId（同上规则）：拉活接线解析/拒绝拉活/恢复时尝试唤醒共用它。 */
export const TRACE_ID_V041 = 'bridge-v041-1013'
/** v0.4.2 审计 traceId（同上规则）：四级暂停的 OR 判定/global 防误触/恢复重评共用它。 */
export const TRACE_ID_V042 = 'bridge-v042-1014'
/** v0.6.1 审计 traceId（同上规则）：全局默认模型的读写（set_default_model 入口/结果）共用它。 */
export const TRACE_ID_V061 = 'bridge-v061-1017'
/**
 * portable install (v0.4.2) — everything machine-specific is resolved at load time, never baked
 * into this file:
 *   home        = DSH_DOMAIN_BRIDGE_HOME  ||  <os.homedir()>/.dsh/dsh-domain-bridge
 *   indexFile   = deployment config → <home>/config.json → DSH_DOMAIN_BRIDGE_INDEX → <home>/registry.json
 *   domainsFile = deployment config → <home>/config.json → DSH_DOMAIN_BRIDGE_DOMAINS → <home>/domains.json
 *   ownerCli    = deployment config → <home>/config.json → DSH_DOMAIN_BRIDGE_OWNER_CLI → '' (generic wording)
 *   systemRoot  = deployment config → DSH_SYSTEM_ROOT → <home>/config.json → '' (unset: reported as
 *                 "体系根未配置"; the package never bakes a drive-letter path in as a default)
 * The two defaults live in the runtime home (which starts out empty ⇒ 0 domains, no throw), and the
 * package directory is never written to. `stateDir` defaults to <home>/state.
 */
export const HOME_ENV = 'DSH_DOMAIN_BRIDGE_HOME'
export const INDEX_ENV = 'DSH_DOMAIN_BRIDGE_INDEX'
export const DOMAINS_ENV = 'DSH_DOMAIN_BRIDGE_DOMAINS'
export const OWNER_CLI_ENV = 'DSH_DOMAIN_BRIDGE_OWNER_CLI'
/**
 * 体系根的独立配置键（`/initialize` 的体系层用）。它的解析顺序与其它路径键**刻意不同**：
 * 显式配置 > 环境变量 > `<home>/config.json` > ''（未配置）——环境变量排在文件之前，
 * 方便临时覆盖一台机器的体系根；任何一层都没有值时一律回 ''，绝不猜一个盘符路径。
 */
export const SYSTEM_ROOT_ENV = 'DSH_SYSTEM_ROOT'
/** Name of the optional per-machine file inside `home`. */
export const HOME_CONFIG_NAME = 'config.json'
/** Default filenames inside `home` (self-sufficient: an absent/empty file is a normal "no data"). */
export const HOME_INDEX_NAME = 'registry.json'
export const HOME_DOMAINS_NAME = 'domains.json'


// --------------------------------------------------------------- 会话记录的 scope 字面量

/**
 * 会话记录里**可能出现过**的 scope 字面量——只用于**读历史记录**（`state/domains/*.json`）。
 *
 * 1.0 起「暂停」作为用户可见能力已下线：`set_domain_state`、四级暂停判定、派生五态都不在了。
 * 但磁盘上的历史记录里仍写着 `domain|session|project|global` 之一，`scopeOfRecord()` 必须认得，
 * 认不出就一律当岗位级（老格式：v0.4.0/v0.4.1 只有岗位级，记录里没有 scope 字段）。
 * 机器面字面量只能是这两个名字（其余两种只作为历史值出现在判断里，不导出常量）。
 */
export const SCOPE_DOMAIN = 'domain'
export const SCOPE_SESSION = 'session'


export function loadIndex(indexFile) {
  const empty = { generatedAt: null, bySession: new Map(), error: null }
  try {
    const text = fs.readFileSync(indexFile, 'utf8')
    const json = JSON.parse(text)
    const bySession = new Map()
    for (const mission of json.missions || []) {
      const sid = mission.sessionId
      if (!sid) continue
      const entry = bySession.get(sid) || { domains: new Set(), missions: [] }
      if (mission.domain) entry.domains.add(String(mission.domain))
      entry.missions.push({
        number: mission.number ?? null,
        status: mission.status ?? null,
        feature: mission.feature ?? null,
      })
      bySession.set(sid, entry)
    }
    return { generatedAt: json.generatedAt ?? null, bySession, error: null }
  } catch (error) {
    return { ...empty, error: error?.message || String(error) }
  }
}

export function emptyIndex() {
  return { generatedAt: null, bySession: new Map(), error: null }
}

/** 索引里的短名口径：session-<uuid> → sess-<uuid 前 8 位>（与 _registry\INDEX.md 一致）。 */
export function shortId(id) {
  if (typeof id !== 'string') return null
  const stripped = id.replace(/^session-/, '')
  return `sess-${stripped.slice(0, 8)}`
}

/**
 * v0.8.18（R13）：一条在任条目属于**哪本账**。`book` 标签由 `dutiesOf()`（identity.js）打上；
 * 没打标签的老调用点（直接传 `dutyMap(declarations)`）按 layer 反推：
 *   · `layer:'project'` / `'system'` ⇒ 注册册（registrations 节，主会话层）；
 *   · 其余（含没有 layer 的 owners 条目）⇒ domains 册（owners 节，岗位层）。
 */
export function dutyBookOf(entry) {
  const book = String(entry?.book ?? '').trim().toLowerCase()
  if (book === 'owners' || book === 'registrations') return book
  const layer = String(entry?.layer ?? '').trim().toLowerCase()
  return layer === 'project' || layer === 'system' ? 'registrations' : 'owners'
}

/**
 * v0.8.18（R13）：**在任判定只有一个出口**。
 *
 * 修的是什么：同一个会话在不同工具里曾给出两种身份答案（2026-10-25 `tixiweihu:test` 实测——
 * CLI 交接只写 `owners`，`list_domain_sessions` 说 `onDuty:true`，而 `list_domain_queue` /
 * `withdraw_domain_message` 说 `onDuty:false`）。根因不是"哪本账对"，而是**有调用点压根没传在任表**、
 * 有调用点只并了其中一本账。现在：两只账（owners + registrations）由 `dutiesOf()` 并成**同一张表**，
 * 表里每条都带 `book` / `layer`，判定只在这里做一次。
 *
 * 冲突口径（不静默挑一个）：命中来自**两本账**且**指向不同 key** ⇒ `dutyConflict:true`，
 * `dutyMatches` 列出全部命中；`dutyDomainKey` / `dutyDomain` 只是"第一条"的顺位展示，不是裁决。
 * 同一本账里持有多个岗位（`dutyDomainKeys` 多条）是正常状态，不算冲突。
 */
export function dutyVerdictOf(dutyList) {
  const list = Array.isArray(dutyList) ? dutyList.filter((item) => item && item.key !== undefined && item.key !== null) : []
  const matches = list.map((item) => {
    const book = dutyBookOf(item)
    const layer = item.layer ?? (book === 'owners' ? 'domain' : null)
    return {
      key: item.key,
      layer,
      book,
      project: item.project ?? null,
      domain: item.domain ?? null,
      sessionId: item.sessionId ?? null,
      since: item.since ?? null,
    }
  })
  const keys = []
  const layers = []
  const books = []
  for (const match of matches) {
    if (!keys.includes(match.key)) keys.push(match.key)
    if (match.layer !== null && match.layer !== undefined && !layers.includes(match.layer)) layers.push(match.layer)
    if (!books.includes(match.book)) books.push(match.book)
  }
  const first = matches[0] ?? null
  return {
    onDuty: matches.length > 0,
    dutyDomain: first ? first.domain : null,
    dutyDomainKey: first ? first.key : null,
    dutyDomainKeys: keys,
    dutyLayer: first ? first.layer : null,
    dutyLayers: layers,
    dutyMatches: matches,
    dutyConflict: keys.length > 1 && books.length > 1,
  }
}

/** One row per live top-level session: index labels + whether it holds an on-duty declaration. */
export function describe(agent, index, duties) {
  try {
    const header = agent?.session?.header || {}
    const idx = index || emptyIndex()
    const entry = idx.bySession ? idx.bySession.get(agent?.id) : null
    const dutyList = duties && agent?.id ? duties.get(agent.id) : null
    return {
      id: agent?.id ?? null,
      shortId: shortId(agent?.id),
      domains: entry ? [...entry.domains] : [],
      missions: entry ? entry.missions.map((m) => m.number).filter(Boolean) : [],
      ...dutyVerdictOf(dutyList),
      cwd: header.cwd ?? null,
      preset: header.agentPreset ?? null,
      topLevel: header.parentSession === undefined,
      origin: header.origin ?? null,
      seeded: header.isSeeded ?? null,
    }
  } catch (error) {
    return { id: agent?.id ?? null, shortId: shortId(agent?.id), error: error?.message || String(error) }
  }
}

export function liveTopLevel(ctx, index, duties) {
  const agents = ctx?.agents?.list?.() ?? []
  return agents
    .map((agent) => ({ agent, info: describe(agent, index, duties) }))
    .filter((row) => row.info.topLevel === true)
}

// --------------------------------------------------------------- declaration book (domains.json)

/**
 * Read-only load of the declaration book. Missing file, unreadable file, malformed JSON and
 * wrong shapes all degrade to "no declaration" without throwing (the CLI treats a missing
 * file the same way: "nobody claimed anything", not an error).
 */
export function dutyMap(declarations) {
  const map = new Map()
  for (const entry of declarations?.entries || []) {
    const sid = entry.sessionId
    if (!sid) continue
    const list = map.get(sid) || []
    list.push(entry)
    map.set(sid, list)
  }
  return map
}

/** Is that session id currently live? Rows first, then agents.get(), then agents.list(). Never throws. */
export function isSessionOnline(ctx, id, rows) {
  if (!id) return false
  if (Array.isArray(rows) && rows.some((row) => row?.info?.id === id)) return true
  try {
    const getter = ctx?.agents?.get
    if (typeof getter === 'function') return Boolean(getter.call(ctx.agents, id))
    const list = ctx?.agents?.list?.() ?? []
    return list.some((agent) => agent?.id === id)
  } catch {
    return false
  }
}

export function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

export function envText(name) {
  try {
    return textOf(process.env && process.env[name])
  } catch {
    return ''
  }
}

/**
 * Runtime home for per-machine data: `DSH_DOMAIN_BRIDGE_HOME` wins, else `<homedir>/.dsh/<plugin>`.
 * Returning '' (no homedir at all) is a degraded state, never an exception: readers treat an empty
 * path as "no file", which is exactly the "0 domains, no throw" behaviour the loader needs.
 */
export function bridgeHome() {
  const fromEnv = envText(HOME_ENV)
  if (fromEnv) return fromEnv
  try {
    const home = os.homedir()
    return home ? path.join(home, '.dsh', PLUGIN) : ''
  } catch {
    return ''
  }
}

/**
 * Optional per-machine config `<home>/config.json` with `indexFile` / `domainsFile` / `ownerCli`.
 * Missing file = normal. Unreadable/malformed file degrades to "no file config" (env + defaults
 * still apply) and is reported in the loaded log line - it must never stop plugin loading.
 */
export function readHomeConfig(home) {
  const file = home ? path.join(home, HOME_CONFIG_NAME) : ''
  const out = { file, fileExisted: false, error: null, values: {} }
  if (!file) return out
  let raw
  try {
    raw = fs.readFileSync(file, 'utf8')
  } catch (error) {
    if (!(error && error.code === 'ENOENT')) out.error = error?.message || String(error)
    return out
  }
  out.fileExisted = true
  try {
    const json = JSON.parse(raw)
    if (json && typeof json === 'object' && !Array.isArray(json)) out.values = json
    else out.error = 'config.json 顶层不是对象'
  } catch (error) {
    out.error = error?.message || String(error)
  }
  return out
}

/**
 * v0.6.0 `domainSessionModel` normalization: `{provider, model, reasoningEffort?}` with two
 * non-empty strings required. Anything else (wrong type, array, missing half, blank strings) is
 * treated as "not configured" - this function never throws, because config is not allowed to stop
 * the plugin from loading.
 */
export function normalizeModelConfig(value) {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const provider = textOf(value.provider)
    const model = textOf(value.model)
    if (!provider || !model) return null
    const reasoningEffort = textOf(value.reasoningEffort)
    return { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
  } catch {
    return null
  }
}

/**
 * 体系根（`/initialize` 的体系层）的解析链，F-15：**代码里不再有盘符缺省值**。
 *   1. 显式配置 `config.systemRoot`（部署配置 / 调用方传进来的 config）
 *   2. 环境变量 `DSH_SYSTEM_ROOT`
 *   3. `<home>/config.json` 的 `systemRoot`
 *   4. `''` ＝ 未配置（调用方必须如实回报「体系根未配置」，绝不许猜一个路径）
 * 返回 `{ value, source }`；任何一层坏了都只落到下一层，**永不抛**（配置不许把插件加载搞挂）。
 */
function systemRootSetting(deploymentValue, homeConfig) {
  const explicit = textOf(deploymentValue)
  if (explicit) return { value: explicit, source: 'config' }
  const fromEnv = envText(SYSTEM_ROOT_ENV)
  if (fromEnv) return { value: fromEnv, source: `env:${SYSTEM_ROOT_ENV}` }
  const fromHome = textOf(homeConfig?.values?.systemRoot)
  if (fromHome) return { value: fromHome, source: homeConfig?.file || 'home-config' }
  return { value: '', source: 'unset' }
}

/**
 * 给只拿到一个 config 对象的调用方用（bootstrap.resolveSystemRoot）：同一套解析链，
 * `<home>` 在调用时现读（测试把 DSH_DOMAIN_BRIDGE_HOME 指到临时目录时不会碰到真实数据）。
 */
export function configuredSystemRoot(config) {
  const home = bridgeHome()
  return systemRootSetting(config?.systemRoot, readHomeConfig(home))
}

/**
 * Effective runtime settings. Resolution order per key:
 *   1. explicit deployment config (cordis.patch.yml / apply(rawConfig)) when non-empty
 *   2. `<home>/config.json`
 *   3. environment variable
 *   4. default inside `<home>` (ownerCli defaults to '' = generic wording, no invented path)
 * Step 1 stays first so an existing deployment's explicit paths keep winning and so the test
 * harness can mount the plugin with its own fixtures without reading the machine's config.json.
 * Never throws: a broken layer simply falls through to the next one.
 *
 * v0.6.0 adds `domainSessionModel` (an OBJECT, not a path): deployment config wins, then
 * `<home>/config.json`, then "not configured". Invalid shapes are silently absent, never an error.
 *
 * F-15 adds `systemRoot`: 部署配置 → `DSH_SYSTEM_ROOT` → `<home>/config.json` → `''`（未配置）。
 * 这一键刻意把环境变量排在文件之前（见 SYSTEM_ROOT_ENV 注释），其余键的顺序保持不变。
 */
export function resolveRuntime(rawConfig) {
  const home = bridgeHome()
  const homeConfig = readHomeConfig(home)
  const deployment = rawConfig && typeof rawConfig === 'object' ? rawConfig : {}
  const pick = (key, envName, fallback) => {
    const fromDeployment = textOf(deployment[key])
    if (fromDeployment) return { value: fromDeployment, source: 'deployment-config' }
    const fromHome = textOf(homeConfig.values[key])
    if (fromHome) return { value: fromHome, source: homeConfig.file }
    const fromEnv = envText(envName)
    if (fromEnv) return { value: fromEnv, source: `env:${envName}` }
    return { value: fallback, source: 'default' }
  }
  const index = pick('indexFile', INDEX_ENV, home ? path.join(home, HOME_INDEX_NAME) : '')
  const domains = pick('domainsFile', DOMAINS_ENV, home ? path.join(home, HOME_DOMAINS_NAME) : '')
  const ownerCli = pick('ownerCli', OWNER_CLI_ENV, '')
  const model = (() => {
    const fromDeployment = normalizeModelConfig(deployment.domainSessionModel)
    if (fromDeployment) return { value: fromDeployment, source: 'deployment-config' }
    const fromHome = normalizeModelConfig(homeConfig.values.domainSessionModel)
    if (fromHome) return { value: fromHome, source: homeConfig.file }
    return { value: null, source: 'default' }
  })()
  // F-15：体系根（一个路径值），空值＝未配置，由调用方如实回报，不猜。
  const systemRoot = systemRootSetting(deployment.systemRoot, homeConfig)
  return {
    home,
    configFile: homeConfig.file,
    configFileExisted: homeConfig.fileExisted,
    configError: homeConfig.error,
    indexFile: index.value,
    indexFileSource: index.source,
    domainsFile: domains.value,
    domainsFileSource: domains.source,
    ownerCli: ownerCli.value,
    ownerCliSource: ownerCli.source,
    // v0.6.0：create_domain_session 建完给新会话铺的模型；null = 不铺（继承全局默认）。
    domainSessionModel: model.value,
    domainSessionModelSource: model.source,
    // F-15：体系根；空字符串 = 三处配置都没有值（未配置），不是"默认某盘"。
    systemRoot: systemRoot.value,
    systemRootSource: systemRoot.source,
  }
}

/** Human-facing reference to the external CLI: the configured path, else the bare script name. */
export function ownerCliRef(config) {
  return textOf(config && config.ownerCli) || 'domain-owner.mjs'
}

// ------------------------------- v0.4.0 domain state store (policy axis) + persisted inbox (queue)

/**
 * Default state directory: `<home>/state`. Runtime data must not live inside the package directory
 * (a reinstall/upgrade would drop it, and one shared copy cannot serve two machines). It is still
 * deliberately NOT inside the project's `_registry` tree - that is human-owned data. `stateDir`
 * remains a config key, so a deployment can point it anywhere.
 */
export function defaultStateDir() {
  try {
    const home = bridgeHome()
    return home ? path.join(home, 'state') : null
  } catch {
    return null
  }
}

export function stateRoot(stateDir) {
  const given = String(stateDir ?? '').trim()
  return given || defaultStateDir() || ''
}

export function stateDirs(stateDir) {
  const base = stateRoot(stateDir)
  return { base, domains: path.join(base, 'domains'), inbox: path.join(base, 'inbox') }
}

/**
 * `项目:岗位` -> one safe FILE NAME. Windows forbids `:` in file names, and a raw key could carry
 * separators or a `..` climb, so: keep [a-z0-9_.-], drop leading dots, cap at 60 chars, and append
 * a short sha1 of the raw key so two different keys can never collide on the same file.
 */
export function safeKeyName(key) {
  const raw = String(key ?? '').toLowerCase().trim()
  const flat = raw.replace(/[^a-z0-9_.-]+/g, '_').replace(/^[._-]+/, '').slice(0, 60)
  let hash = 'hashless'
  try {
    hash = createHash('sha1').update(raw, 'utf8').digest('hex').slice(0, 8)
  } catch {
    hash = 'hashless'
  }
  return 'k-' + (flat || 'domain') + '-' + hash
}

export function stateFileFor(stateDir, key, scope) {
  return path.join(stateDirs(stateDir).domains, stateFileName(key, scope) + '.json')
}

/**
 * 一个 key 属于哪个 scope？**只按键形状判**（用来给落盘文件分命名空间）：
 *   `session-<uuid>` ⇒ session；其余（含 `项目:岗位` 与保留键 `*`）⇒ domain。
 * 可判的依据：键的唯一产地——session 键是从宿主拿到的完整会话 id（一律 `session-` 开头），
 * 岗位键一律 `项目:岗位`；队列只按这两类**被投递目标自身的键**分片（v0.4.2 冻结口径），
 * 所以"键形状 ⇒ scope"在本插件里是单向可判的。显式给 scope 的地方一律以显式值为准。
 */
export function queueScopeOf(key) {
  return /^session-/.test(String(key ?? '').trim().toLowerCase()) ? SCOPE_SESSION : SCOPE_DOMAIN
}

/**
 * 落盘文件名：**一 scope 一键一文件**（v0.4.2）。
 *   · domain 级**沿用 v0.4.1 的 `k-<flat>-<sha1>`**（历史状态文件不能因为升级失联）；
 *   · 其余三级加 scope 前缀（`session-k-…` / `project-k-…` / `global-k-…`）
 *     ⇒ 同一个 key 字符串出现在两个 scope 下也**结构上不可能**互相覆盖。
 *   （这条是刻意的加强：数量级上几乎不会撞，但"撞了会静默覆盖别人的记录"是不该留的失败模式。）
 */
export function stateFileName(key, scope) {
  const base = safeKeyName(key)
  const real = String(scope ?? '').trim().toLowerCase() || SCOPE_DOMAIN
  return real === SCOPE_DOMAIN ? base : `${real}-${base}`
}

export function inboxFileFor(stateDir, key, scope) {
  const real = String(scope ?? '').trim().toLowerCase() || queueScopeOf(key)
  return path.join(stateDirs(stateDir).inbox, stateFileName(key, real) + '.jsonl')
}

/** The empty/unknown state record: every key always present, so results stay lossless JSON. */
export function isFullSessionId(value) {
  return /^session-[0-9a-z-]+$/i.test(String(value ?? '').trim())
}

/** 看起来是在说会话（`sess-…` / `session-…`）——用来决定"这里要不要报 unresolved"。 */
export function isSessionIdLike(value) {
  return /^sess/i.test(String(value ?? '').trim())
}

/**
 * 宿主 Web 服务的 origin（`http://127.0.0.1:<port>`），拿不到就 `null`。
 * 只有"给人点开一个本地页面"这类场景需要它（例如 /handoff 的分步表单）；
 * 取服务一律先 `ctx.get` 再属性读，两条路都不许抛——失效 fiber 上属性读会直接抛。
 */
export function webOrigin(ctx) {
  let server = null
  try {
    if (ctx && typeof ctx.get === 'function') server = ctx.get('webServer')
  } catch {
    server = null
  }
  if (!server) {
    try {
      server = ctx ? ctx.webServer ?? null : null
    } catch {
      server = null
    }
  }
  if (!server) return null
  try {
    if (typeof server.getOrigin === 'function') return String(server.getOrigin())
  } catch {
    /* fall back to the port form */
  }
  try {
    if (server.port) return `${server.protocol || 'http:'}//127.0.0.1:${server.port}`
  } catch {
    /* treat as unavailable */
  }
  return null
}

/**
 * session 键解析（只读、不猜）：
 *   · 完整会话 id（`session-<uuid>`）⇒ **原样接受**（**不要求它现在在线**：这正是"按下的会话
 *     重启之后还能解开"的前提）；
 *   · 短号 / 片段 ⇒ 只在**唯一命中**一条已知会话时接受（已知＝在线顶层会话 ∪ 在任声明册里的声明会话）。
 */
export function messageOf(error) {
  try {
    return error?.message || String(error)
  } catch {
    return 'unknown error'
  }
}

/**
 * The one and only envelope builder for everything this plugin delivers.
 * send and create_domain_session BOTH go through here - never paste a second copy,
 * because the footer is the receiver's only built-in reply instruction.
 */
export function dirLabelOf(value) {
  try {
    const text = String(value ?? '').replace(/[\\/]+$/, '')
    return path.basename(text) || text
  } catch {
    return String(value ?? '')
  }
}

/**
 * Point one domain's on-duty declaration at a freshly created session.
 * Same file schema, same atomic replace and same "never overwrite somebody else" rule as
 * claim / domain-owner.mjs - it only takes the owner session id as a parameter instead
 * of assuming the caller. `force` is deliberately NOT exposed here: a brand new session must
 * never silently displace a sitting owner.
 */
