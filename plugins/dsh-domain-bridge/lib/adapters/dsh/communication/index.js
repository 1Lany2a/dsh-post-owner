/**
 * DSH 通信适配器（首轮，消息闭环）。
 *
 * 入口：
 *   · `registerDshCommunication(ctx, {raw, config})` —— 宿主注册收口（默认关闭，见 wiring.js）
 *   · `createDshCommunicationAdapter({transport, host, ...})` —— 测试/隔离环境里的可注入门面
 *   · `buildCommunicationTools(adapter)` —— 4 个 Agent 工具
 *
 * 边界：本目录只做“身份注入 / 消息形状 / 宿主三档证据 / 按策略提交 / 重启对账”。
 * 权限、消息与事件记录、租约与回执、目录与历史都在核心服务（p8）；本适配器不读账本做裁决。
 */

export * from './format.js'
export * from './transport.js'
export * from './journal.js'
export * from './delivery.js'
export * from './adapter.js'
export * from './tools.js'
export * from './wiring.js'
