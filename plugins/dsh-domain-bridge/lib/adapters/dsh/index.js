/**
 * L3 · dsh 宿主适配层的入口。
 *
 * 目前只有 `session-factory` 一块搬了过来，其余宿主面向的模块（tools / commands / menu /
 * hub / state / wizard / messaging / handoff-* / bootstrap）还在 `lib/core/` 的过渡期里。
 *
 * 这个文件存在的意义：让"适配层"这个概念在目录里有一个**可 import 的实体**——
 * 契约测试与将来那个假 `harness-b` 适配器都以「core 与 adapters 的边界」为观察点，
 * 没有实体就没有边界可观察。
 *
 * 纪律：adapters 可以 import core；**core 一行都不许 import adapters**（除 session-factory 转发层）。
 */
export * as sessionFactory from './session-factory.js'
