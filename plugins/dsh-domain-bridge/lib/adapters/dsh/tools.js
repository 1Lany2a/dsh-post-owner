/**
 * ⚠️ 本文件属于 **L3 宿主适配层**（内核解耦 wave5，2026-11-06 从 `lib/core/` 整文件搬来）。
 *
 * 为什么它不在 core：它需要宿主能力（`ctx`），而 `lib/core/` 是**只认账本与规则**的内核。
 * 搬家方式：**纯移动、零逻辑改动**——只重写相对 import 路径，其余逐字保留。
 *
 * 依赖方向：adapters → core 允许；**core → adapters 一行都不许**。
 * 原位置 `lib/core/tools.js` 保留了一个转发层，等最后的收口波把它删掉。
 */
/**
 * dsh-domain-bridge — tool registration plumbing: the handler shell shared by all 11 tools and its lossless-output choke point.
 *
 * Split out of the single-file lib/bridge.js in v0.6.3 (pure move: no behaviour change).
 * The package entry point stays lib/bridge.js, which re-exports this module.
 */

import { PLUGIN } from '../../core/shared.js'
import { toolRetireGate } from '../../core/retire.js'
import { recordUiOpen, uiOpenRequestFromReceipt } from '../../core/ui-open.js'
import { eventFromToolCall, noteEvent } from '../../core/ledger.js'

export function warn(message) {
  try {
    console.warn(`[${PLUGIN}] ${message}`)
  } catch {
    /* 连 console 都不该成为失败点 */
  }
}

/**
 * 两 realm 兼容注册：harness 优先（动态沙箱），否则走静态包的 ctx.tools.register。永不抛。
 *
 * v0.9.0（D3）：**退役闸**加在这一个入口上（11 个工具的唯一收口）。
 * 判据与命令闸共用一个 `isRetired()`（core/retire.js）；拿不到调用者身份 / stateDir 未配置
 * ⇒ **放行 + warn**（不能因为判据拿不到就把人全锁死）。退役者只放行只读查询（`READONLY_TOOL_NAMES`），
 * 写工具一律拒；拒绝回执可读、并指路「让体系主解除」。
 *
 * `options.stateDir` 由 bridge.js 传（config.stateDir）；不传 ⇒ 工具闸不生效并 warn（不静默）。
 */
export function registerTool(ctx, definition, options) {
  const stateDir = options && options.stateDir !== undefined ? options.stateDir : null
  if (stateDir === null || stateDir === undefined) {
    warn(`退役闸：registerTool("${definition && definition.name}") 没拿到 stateDir ⇒ 工具侧退役判据不生效。`)
  }
  const gated =
    stateDir === null || stateDir === undefined
      ? definition
      : {
          ...definition,
          async execute(...callArgs) {
            // 判据本身**永远不许**成为新的失败点：exec.agent 可能是个会抛的 getter（smoke.mjs 有这条
            // 既有断言），所以整段包 try/catch，判不成就放行 + warn（不因判据缺失锁人）。
            let gate = null
            try {
              const exec = callArgs[1]
              gate = toolRetireGate({
                name: definition.name,
                sessionId: exec && exec.agent && exec.agent.id ? String(exec.agent.id) : null,
                stateDir,
              })
            } catch (error) {
              warn(`退役闸判据异常（${definition.name}）⇒ 放行：${error?.message || String(error)}`)
            }
            if (gate && gate.warn) warn(gate.warn)
            if (gate && gate.allow === false) {
              warn(`退役闸：拒绝工具 ${definition.name}（${gate.reason}）—— 调用者已退役。`)
              // ⚠️ 这里**刻意不记账**（2026-10-28 实测教训）：`robustness` 的 R26/R28/R29 是既有硬契约——
              // **拒绝路径必须零写盘**（"缺 confirm ⇒ 连状态目录都不该建"）。事件流若在拒绝时也追加一行，
              // 就会凭空造出 `ledger/<日期>.jsonl`，把这三条契约撞红。要记账先改契约，别偷偷放宽。
              return {
                ok: false,
                retired: true,
                action: definition.name,
                outcome: 'refused',
                reason: gate.reason,
                wrote: false,
                text: gate.text,
                hint: gate.text,
              }
            }
            return definition.execute.apply(this, callArgs).then((outcome) => {
              // v0.9.x：建会话成功 ⇒ 记一条「界面该把新会话切到前台」的请求（只写一个指针文件）。
              // 只对 create_domain_session 生效；记录失败绝不改工具回执（noteUiOpen 内部吞错）。
              if (definition.name === 'create_domain_session') noteUiOpen(outcome, stateDir, callArgs)
              // v0.9.x（68 写入层）：写工具各追加一行事件（只读工具不进事件流）。
              // 与上面那条同一条纪律：**记账失败绝不改工具回执**——一次认领不该因为账本写不进去就变成失败。
              noteLedgerTool(definition.name, callArgs, outcome, stateDir)
              return outcome
            })
          },
        }
  try {
    if (
      typeof harness !== 'undefined' &&
      harness &&
      typeof harness.defineTool === 'function' &&
      typeof harness.registerTool === 'function'
    ) {
      return harness.registerTool(ctx, harness.defineTool(gated))
    }
    if (ctx && ctx.tools && typeof ctx.tools.register === 'function') {
      return ctx.tools.register(gated)
    }
    warn(`no tool registration API available; "${definition.name}" not registered`)
  } catch (error) {
    warn(`tool registration failed for "${definition.name}": ${error?.message || String(error)}`)
  }
  return () => {}
}

/**
 * v0.9.x：`create_domain_session` 成功回执 ⇒ 落一条「待打开请求」（`<stateDir>/ui-open.json`）。
 *
 * 为什么挂在**工具注册收口**而不是 session-factory：那个文件正被另一个批次大改；挂在这里对
 * 「模型直接调工具」这条唯一入口都生效，且只有一处。记录失败**只 warn**：工具回执是契约，
 * 不能因为一个"顺手切前台"的提示文件写不进去就改掉 `created:true`。
 *
 * 只有完整会话 id 才记（短号 / 占位字面量写进去界面也定位不到），`created:true` 但没有 id 的
 * 两种情形（宿主没回 id / 工作区挂载失败）同样跳过——宁可不切，也不猜一个 id。
 */
function noteUiOpen(receipt, stateDir, callArgs) {
  try {
    const exec = callArgs[1]
    const callerId = exec && exec.agent && exec.agent.id ? String(exec.agent.id) : null
    const request = uiOpenRequestFromReceipt(receipt, callerId)
    if (!request) return
    // recordUiOpen 自己会打成功/失败日志（traceId=bridge-uiopen-1028），这里不再重复；
    // 它只回回执、永不抛，所以这一行不需要 if。
    recordUiOpen(stateDir, request)
  } catch (error) {
    warn(`待打开请求记录异常 ⇒ 忽略（工具回执不受影响）：${error?.message || String(error)}`)
  }
}

/**
 * v0.9.x（68 写入层）：**工具收口记账**——写工具每次调用追加一行事件。
 *
 * 为什么挂在这里（与 noteUiOpen 同一条理由）：12 个工具只经过这一个入口，
 * 认领 / 交出 / 暂停恢复 / 建会话 / 投递 / 撤回 / 模型分派全都被这一处看见，
 * 不用在 6 个文件里各埋一次（那些地方还会被下一个人漏掉）。
 *
 * 边界（写清楚）：命令内部**直接调 defs.*.execute()** 的那些（例如 /handoff 里的认领）
 * 不经过本包装——但那条路径由**命令收口**（commands.js）另记一条，所以"谁下了 /handoff"仍有据。
 * 记账失败只 warn，**绝不改工具回执**。
 */
function noteLedgerTool(name, callArgs, outcome, stateDir) {
  try {
    const event = eventFromToolCall({ name, callArgs, receipt: outcome })
    if (!event) return
    noteEvent(stateDir, event)
  } catch (error) {
    warn(`事件流记账异常 ⇒ 忽略（工具回执不受影响）：${error?.message || String(error)}`)
  }
}

/** Internal sentinel: "this value must be DELETED by its parent" (never leaves the plugin). */
export const DROP = Symbol('dsh-domain-bridge.drop')

/**
 * Tool outputs must survive `JSON.parse(JSON.stringify(v))` unchanged.
 *
 * Real-machine evidence (2026-10-11, v0.3.0): list_domain_owners returned a top-level
 * `hint: undefined`, the host rejected the WHOLE call with
 * `tool "list_domain_owners" returned invalid output: value is not lossless JSON`
 * and never named the offending field. `JSON.stringify` drops `undefined` keys, so the
 * normalized round trip is lossy - the host validates exactly that.
 *
 * `undefined` is not the only lossy value, so normalize every JSON-hostile one here:
 *   undefined / function / symbol  -> key deleted (arrays: null)
 *   NaN / +-Infinity               -> null      (stringify also writes null, but the round trip must EQUAL)
 *   -0                             -> 0         (stringify writes 0, and -0 !== 0 in a strict deep compare)
 *   bigint                         -> decimal string (stringify THROWS on bigint)
 *   Date                           -> ISO string, invalid Date -> null
 *   Map / Set                      -> plain object (string keys) / array
 *   circular reference             -> null      (stringify THROWS on cycles)
 */
export function losslessValue(value, stack) {
  if (value === undefined || typeof value === 'function' || typeof value === 'symbol') return DROP
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null
    return Object.is(value, -0) ? 0 : value
  }
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null
  // Only an ANCESTOR can be a cycle; a plain shared object is duplicated, exactly like stringify.
  if (stack.includes(value)) return null
  stack.push(value)
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const next = losslessValue(item, stack)
        // Sparse slots, undefined, functions and symbols all become null, exactly like stringify.
        return next === DROP ? null : next
      })
    }
    if (value instanceof Map) {
      const out = {}
      for (const [key, item] of value) {
        const next = losslessValue(item, stack)
        out[String(key)] = next === DROP ? null : next
      }
      return out
    }
    if (value instanceof Set) {
      return [...value].map((item) => {
        const next = losslessValue(item, stack)
        return next === DROP ? null : next
      })
    }
    const out = {}
    for (const key of Object.keys(value)) {
      let next
      try {
        next = losslessValue(value[key], stack)
      } catch {
        // An exotic getter threw: losing one field beats killing the whole tool call.
        next = null
      }
      if (next !== DROP) out[key] = next
    }
    return out
  } finally {
    stack.pop()
  }
}

/** Recursively drop/normalize every value JSON cannot round-trip losslessly. Never throws. */
export function pruneUndefined(value) {
  try {
    const next = losslessValue(value, [])
    return next === DROP ? null : next
  } catch {
    // A last-resort guard: an unprunable value must still not break the host contract.
    return null
  }
}

export function tool(name, description, parameters, execute) {
  return {
    name,
    description,
    // 函数调用要求 object-rooted schema；这里统一包装。
    parameters: { type: 'object', properties: parameters },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
      },
    },
    // Single choke point for lossless output: EVERY tool goes through pruneUndefined() on the way
    // out, so no individual branch (now or later) can make the host reject a whole call.
    async execute(args, exec) {
      return pruneUndefined(await execute.call(this, args, exec))
    },
  }
}

/** 会话 id → 岗位/使命 的只读映射。索引缺失、格式变了都不抛，只降级为"无岗位标注"。 */
