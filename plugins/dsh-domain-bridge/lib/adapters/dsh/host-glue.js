/**
 * ⚠️ 本文件属于 **L3 宿主适配层**（内核解耦 wave5，2026-11-06 从 `lib/core/` 整文件搬来）。
 *
 * 为什么它不在 core：它需要宿主能力（`ctx`），而 `lib/core/` 是**只认账本与规则**的内核。
 * 搬家方式：**纯移动、零逻辑改动**——只重写相对 import 路径，其余逐字保留。
 *
 * 依赖方向：adapters → core 允许；**core → adapters 一行都不许**。
 * 原位置 `lib/core/host-glue.js` 保留了一个转发层，等最后的收口波把它删掉。
 */
/**
 * ⚠️ 这是**过渡期**的中转站，不是终态。
 * 终态位置：`lib/adapters/dsh/host-glue.js`（L3 宿主适配层）。
 * 现在放这里的唯一原因：全仓三个调用点（messaging.js / handoff-notice.js / session-factory.js / state.js / tools.js）
 * 还在 `lib/core/` 里，如果把这三个函数搬去 adapters，就会形成 core → adapters 的反向依赖。
 * 等 core 里那些宿主文件整体搬进 adapters 之后，本文件随之下沉，core 里将不再有任何 ctx。
 * 本文件**唯一**允许出现 ctx，且不允许新增任何其他函数。
 *
 * 搬出记录（v1.0 内核解耦 wave3）：三个函数从 `lib/core/shared.js` **原样搬来**，
 * 函数体一字未改，只把各自的 import（`describe`）指到 `../shared/text.js`。
 */

import { describe } from '../../shared/text.js'

export function liveTopLevel(ctx, index, duties) {
  const agents = ctx?.agents?.list?.() ?? []
  return agents
    .map((agent) => ({ agent, info: describe(agent, index, duties) }))
    .filter((row) => row.info.topLevel === true)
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
