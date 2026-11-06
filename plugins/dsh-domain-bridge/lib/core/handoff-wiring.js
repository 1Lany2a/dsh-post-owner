/**
 * 过渡期的**转发层**（内核解耦 wave5，2026-11-06）。
 *
 * 真正的实现已搬去 `lib/adapters/dsh/handoff-wiring.js`（L3 宿主适配层）。
 * 这里只做转发，让仍在 `lib/core/` 的调用方一行 import 都不用改。
 *
 * 收口波：全部搬完之后本文件删除——那时 `lib/core/` 里将不再有任何 `ctx`。
 */
export * from '../adapters/dsh/handoff-wiring.js'
