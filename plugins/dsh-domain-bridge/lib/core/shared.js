/**
 * dsh-domain-bridge — 过渡期的**转发层**（v1.0 内核解耦 wave3）。
 *
 * 这里原来混着三种完全不同的东西：宿主胶水（碰 `ctx`）／配置解析／纯文本小工具。
 * 现在三块各自独立成文件：
 *   · 纯文本/形状小工具 → `../shared/text.js`
 *   · 配置解析（读环境变量与 config.json）→ `../shared/config.js`
 *
 * **为什么保留这个文件、只做转发**：全仓有 17 个文件 import `./shared.js`，而它们正在被并行修改。
 * 转发层让所有既有 import 一行都不用改，同时"逻辑已经搬走"是可验证的（本文件里不再有 `ctx`）。
 *
 * ⚠️ `export *` 的坑：两边若有**同名导出**，会静默变成"两个都不导出"。
 * 所以 `text.js` 与 `config.js` 的导出名必须互不重复——`test/shared-split.test.mjs` 机械断言
 * "本文件的导出名集合 == 拆分前三块导出名的并集"。
 *
 * ── 收口（wave8，2026-11-07）────────────────────────────────────────────────
 * 三条宿主转发（liveTopLevel / isSessionOnline / webOrigin）**已从这里移除**。
 * 它们现在只住在 `lib/adapters/dsh/host-glue.js`，用它们的四个文件都已改指过去。
 * 也就是说：**`lib/core/` 里连"关于宿主的转发"都没有了。**
 */

export * from '../shared/text.js'
export * from '../shared/config.js'
