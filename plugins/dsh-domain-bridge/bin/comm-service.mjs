#!/usr/bin/env node
/**
 * 通信核心 · 独立本机服务启动入口
 *
 * 用法（令牌只从环境变量读，命令行不收令牌，避免进 shell 历史）：
 *   $env:DSH_COMM_TOKEN = '<实例令牌>'
 *   node bin/comm-service.mjs --state-dir "<ledger-directory>"
 *
 * 可选参数（也可用同名环境变量，见下）：
 *   --state-dir <dir>      岗位账本所在目录（必填；DSH_COMM_STATE_DIR）
 *   --database <file>      服务数据库（默认 <state-dir>/communication/communication.sqlite；DSH_COMM_DATABASE）
 *   --port <n>             监听端口（默认 17890；DSH_COMM_PORT；0 = 系统分配）
 *   --host <addr>          只允许 127.0.0.1 / localhost / ::1（默认 127.0.0.1；DSH_COMM_HOST）
 *   --token-env <name>     从哪个环境变量读实例令牌（默认 DSH_COMM_TOKEN；DSH_COMM_TOKEN_ENV）
 *   --user-gateway-token-env <name>  启用本机用户网关，从独立环境变量读取令牌
 *   --lease-ms <n>         投递租约（默认 30000；DSH_COMM_LEASE_MS）
 *   --retry-ms <n>         作业回队后的最短重试间隔（默认 2000；DSH_COMM_RETRY_MS）
 *   --request-ttl-ms <n>   原生提问与审批窗口（默认 300000；DSH_COMM_REQUEST_TTL_MS）
 *   --topology <star|mesh|hybrid> 未列项目的默认拓扑（默认 hybrid；DSH_COMM_TOPOLOGY）
 *   --mesh-projects <a,b>    网状项目（DSH_COMM_MESH_PROJECTS）
 *   --hybrid-projects <a,b>  混合拓扑项目（DSH_COMM_HYBRID_PROJECTS）
 *   --host-ids <a,b>       允许的宿主 id（默认 dsh；DSH_COMM_HOST_IDS）
 *   --housekeeping-ms <n>  空闲时回收租约/同步任职通知的间隔（默认 5000；0 = 关闭）
 *   --check                只做配置与账本检查，打印 JSON 后退出（不起服务）
 *   --help                 打印本说明
 *
 * 退出码：0 正常；1 启动/运行失败；2 配置缺失（比如没有令牌）。
 */

import fs from 'node:fs'
import path from 'node:path'
import { parseArgs } from 'node:util'

import {
  CORE_VERSION,
  createCommunicationServer,
  createCommunicationService,
  createLocalOwnerAuthorizer,
  DEFAULT_REQUEST_TTL_MS,
  DEFAULT_TOPOLOGY,
  LOOPBACK_HOSTS,
  OPERATION_NAMES,
  openCommunicationStore,
  readLedger,
  TOPOLOGIES,
} from '../lib/communication/index.js'

const HELP = `通信核心独立服务

  node bin/comm-service.mjs --state-dir <岗位账本目录> [--port 17890] [--check]

  --topology <star|mesh|hybrid>   未列项目的默认拓扑（默认 hybrid）
  --mesh-projects <a,b>          单独启用网状拓扑的项目
  --hybrid-projects <a,b>        单独启用混合拓扑的项目
  --request-ttl-ms <n>            原生提问与审批窗口，默认 300000 毫秒
  --user-gateway-token-env <name>  启用本机用户网关，读取独立令牌

实例令牌只从环境变量读取（默认 DSH_COMM_TOKEN），不接收命令行明文令牌。
数据库默认 <state-dir>/communication/communication.sqlite。
`

function env(name) {
  const value = process.env[name]
  return value === undefined || value === null ? '' : String(value).trim()
}

function intOf(value, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? Math.floor(number) : fallback
}

let parsed
try {
  parsed = parseArgs({
    options: {
      'state-dir': { type: 'string' },
      database: { type: 'string' },
      port: { type: 'string' },
      host: { type: 'string' },
      'token-env': { type: 'string' },
      'user-gateway-token-env': { type: 'string' },
      'lease-ms': { type: 'string' },
      'retry-ms': { type: 'string' },
      'request-ttl-ms': { type: 'string' },
      topology: { type: 'string' },
      'mesh-projects': { type: 'string' },
      'hybrid-projects': { type: 'string' },
      'host-ids': { type: 'string' },
      'housekeeping-ms': { type: 'string' },
      check: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
    allowPositionals: false,
  })
} catch (error) {
  console.error(`参数错误：${error.message}`)
  console.error(HELP)
  process.exit(2)
}

if (parsed.values.help) {
  console.log(HELP)
  process.exit(0)
}

const managedChild = env('DSH_COMM_MANAGED_CHILD') === '1'
if (managedChild && !process.connected) process.exit(2)

const stateDir = parsed.values['state-dir'] || env('DSH_COMM_STATE_DIR')
if (!stateDir) {
  console.error('缺少 --state-dir（或 DSH_COMM_STATE_DIR）：需要知道岗位账本 state/posts.json 所在目录')
  process.exit(2)
}
const hosting = parsed.values.host || env('DSH_COMM_HOST') || '127.0.0.1'
const port = intOf(parsed.values.port ?? env('DSH_COMM_PORT'), 17890)
const databaseFile = path.resolve(
  parsed.values.database || env('DSH_COMM_DATABASE') || path.join(path.resolve(stateDir), 'communication', 'communication.sqlite'),
)
const tokenEnv = parsed.values['token-env'] || env('DSH_COMM_TOKEN_ENV') || 'DSH_COMM_TOKEN'
const gatewayTokenEnv = (parsed.values['user-gateway-token-env'] || env('DSH_COMM_USER_GATEWAY_TOKEN_ENV')).trim()
const leaseMs = intOf(parsed.values['lease-ms'] ?? env('DSH_COMM_LEASE_MS'), 30_000)
const retryMs = intOf(parsed.values['retry-ms'] ?? env('DSH_COMM_RETRY_MS'), 2_000)
const requestTtlMs = intOf(parsed.values['request-ttl-ms'] ?? env('DSH_COMM_REQUEST_TTL_MS'), DEFAULT_REQUEST_TTL_MS)
const topology = (parsed.values.topology || env('DSH_COMM_TOPOLOGY') || DEFAULT_TOPOLOGY).trim()
const meshProjects = (parsed.values['mesh-projects'] || env('DSH_COMM_MESH_PROJECTS') || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean)
const hybridProjects = (parsed.values['hybrid-projects'] || env('DSH_COMM_HYBRID_PROJECTS') || '')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean)
const hostIds = (parsed.values['host-ids'] || env('DSH_COMM_HOST_IDS') || 'dsh')
  .split(',')
  .map((item) => item.trim())
  .filter(Boolean)
const housekeepingMs = intOf(
  parsed.values['housekeeping-ms'] ?? env('DSH_COMM_HOUSEKEEPING_MS'),
  5_000,
)

function warn(message) {
  console.error(`[comm] ${message}`)
}

if (!TOPOLOGIES.includes(topology)) {
  console.error(`--topology 只能是 ${TOPOLOGIES.join(' / ')}（收到 ${topology}）`)
  process.exit(2)
}
if (hybridProjects.some((project) => meshProjects.includes(project))) {
  console.error('同一项目只能出现在 --mesh-projects 或 --hybrid-projects 其中一个列表中')
  process.exit(2)
}
if (!LOOPBACK_HOSTS.includes(hosting) || port > 65535 || !hostIds.length || leaseMs === 0 || requestTtlMs === 0) {
  console.error('无效的通信配置：须使用回环监听、有效端口、非空宿主白名单及正数租约与审批窗口')
  process.exit(2)
}

const token = env(tokenEnv)
if (!parsed.values.check && !token) {
  console.error(`缺少实例令牌：请设置环境变量 ${tokenEnv}（值不要写进配置或命令行）`)
  process.exit(2)
}

let authorizeUser
if (gatewayTokenEnv) {
  try {
    authorizeUser = createLocalOwnerAuthorizer({ stateDir: path.resolve(stateDir), gatewayToken: env(gatewayTokenEnv), adapterToken: token })
  } catch (error) {
    console.error(`用户网关配置错误：${error.message}`)
    process.exit(2)
  }
}

if (parsed.values.check) {
  let ledger = 'ok'
  let ledgerError = null
  try {
    if (!readLedger(path.resolve(stateDir)).exists) {
      ledger = 'missing'
      ledgerError = 'ledger-missing'
    }
  } catch (error) {
    ledger = 'unreadable'
    ledgerError = error.reason || 'ledger-unreadable'
  }
  const ok = ledger === 'ok'
  console.log(JSON.stringify({
    ok,
    version: CORE_VERSION,
    databaseFile,
    stateDir: path.resolve(stateDir),
    topology,
    meshProjects,
    hybridProjects,
    hostIds,
    requestTtlMs,
    operations: OPERATION_NAMES,
    userGatewayEnabled: Boolean(authorizeUser),
    health: { ok, service: 'communication-core', version: CORE_VERSION, ledger, ledgerError, topology },
  }, null, 2))
  process.exit(ok ? 0 : 1)
}

let store
try {
  fs.mkdirSync(path.dirname(databaseFile), { recursive: true })
  store = openCommunicationStore({ databaseFile, stateDir: path.resolve(stateDir), leaseMs, retryMs, requestTtlMs, topology,
    meshProjects, hybridProjects, hostIds, warn })
} catch (error) {
  console.error(`打开通信数据库失败：${error?.message || error}`)
  process.exit(1)
}

const service = createCommunicationService({ store, warn })

const server = createCommunicationServer({
  service,
  token,
  authorizeUser,
  host: hosting,
  port,
  warn,
  log: (message) => console.log(`[comm] ${message}`),
})

let housekeeping = null
let stopping = false
process.on('SIGINT', () => void shutdown('SIGINT'))
process.on('SIGTERM', () => void shutdown('SIGTERM'))
if (managedChild) process.once('disconnect', () => void shutdown('parent disconnected'))

try {
  const listening = await server.listen()
  if (managedChild) {
    if (!process.connected) await shutdown('parent disconnected')
    process.send({ type: 'managed-communication-ready', endpoint: listening.url }, (error) => {
      if (error) void shutdown('parent disconnected')
    })
  }
  console.log(JSON.stringify({
    ok: true,
    service: 'communication-core',
    version: CORE_VERSION,
    url: listening.url,
    databaseFile,
    topology,
    meshProjects,
    operations: service.operations,
    userGatewayEnabled: Boolean(authorizeUser),
    health: store.health(),
  }))
  if (housekeepingMs > 0) {
    housekeeping = setInterval(() => {
      try {
        store.expire()
        store.sync()
      } catch (error) {
        warn(`空闲维护跳过：${error?.reason || error?.message || error}`)
      }
    }, housekeepingMs)
    housekeeping.unref?.()
  }
} catch (error) {
  console.error(`监听失败：${error?.message || error}`)
  store.close()
  process.exit(1)
}

async function shutdown(signal) {
  if (stopping) return
  stopping = true
  if (housekeeping) clearInterval(housekeeping)
  try {
    await server.close()
  } catch {
    /* 关闭失败也要释放数据库 */
  }
  try {
    store.close()
  } catch {
    /* ignore */
  }
  console.log(`[comm] 已停止（${signal}）`)
  process.exit(0)
}
