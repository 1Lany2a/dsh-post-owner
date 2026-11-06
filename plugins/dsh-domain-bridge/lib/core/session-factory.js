/**
 * 过渡期的**转发层**（内核解耦 wave4，2026-11-06）。
 *
 * 真正的实现已搬去 `lib/adapters/dsh/session-factory.js`（L3 宿主适配层）。
 * 这里只做转发，让 4 个仍在 `lib/core/` 的调用方（commands.js / messaging.js / state.js / wizard.js）
 * 一行 import 都不用改。
 *
 * 下一步：那 4 个文件整体搬进 adapters 之后，本文件删除——core 里将不再有关于"造会话"的任何代码。
 *
 * ⚠️ 原文件**没有** `export default`（已核实），所以单纯 `export *` 不会丢任何东西；
 * `test/session-factory-move.test.mjs` 逐名字断言两边导出集合**相等**。
 */
export * from '../adapters/dsh/session-factory.js'
