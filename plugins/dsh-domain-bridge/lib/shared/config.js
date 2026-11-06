/**
 * dsh-domain-bridge — 配置解析（内核层，纯 Node，不碰宿主）。
 *
 * 从 `lib/core/shared.js` 拆出（v1.0 内核解耦 wave3）：**纯移动，零逻辑改动**。
 * 这里只回答一个问题：**这台机器上的路径/模型配置是什么**。解析链一律是
 * 「显式部署配置 → `<home>/config.json` → 环境变量 → 默认值」，任何一层坏了都落到下一层，
 * **永不抛**（配置不许把插件加载搞挂）。
 *
 * 红线：**不许** import 宿主 SDK（没有宿主上下文对象）。`process.env` **允许**——它读的就是环境变量。
 * 允许 `node:fs` / `node:os` / `node:path`。
 *
 * 注意（**故意的**循环 import）：本文件要 `./text.js` 的 `textOf()` / `PLUGIN`，
 * 而 `text.js` 反过来要本文件的 `stateDirs()`。ESM 支持这种环：两个方向的引用只出现在
 * 函数体里、模块求值期不调用（`test/shared-split.test.mjs` 验了两种 import 顺序）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { PLUGIN, textOf } from './text.js'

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
