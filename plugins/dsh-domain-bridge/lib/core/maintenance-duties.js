/**
 * maintenance-duties.js — **两项材料维护职责的唯一文案**（第二阶段，2026-11-29）。
 *
 * 为什么单独一个零依赖的常量文件：
 *   · 同一段说明要出现在四个地方——上岗摘要（`post-context.js` 的 `summary`）、
 *     `postlog_write` / `changelog_write` 的工具说明、`/handoff` 与 `/exit` 的命令说明、
 *     以及交接/离岗回执。各写一份，迟早有一处说成"必须写记录才能走"（那是错的口径：
 *     缺记录**不阻止**交接/离任，只是会在新任摘要里标出缺口）。
 *   · core 不能 import adapters，所以文案放 core，两边都 import 它。
 *
 * 这些文字**只是提示**，不参与任何判定：不在任何授权、幂等或落盘路径上被读取。
 */

/** 上岗摘要里的维护职责（让模型知道"什么时候该主动调这两个写工具"）。 */
export const MAINTENANCE_DUTIES_TEXT =
  '维护职责：交付后用 changelog_write 写变更记录（把回执里的 changelog/… 相对路径一起交出去）；' +
  "验收通过由主岗用 changelog_write kind:'acceptance' + relatesTo 指回原记录补记，并据证据更新阶段目标状态；" +
  '换任/离岗前先 postlog_write 留断点（工作断点 / 阻塞 / 接手第一步 / 证据）。'

/**
 * 交接/离岗入口的提示（工具说明与命令说明共用）。
 *
 * 刻意写清"没写也照常生效"：这条提示**不是门槛**。前任失联时管理者仍要能换人/收岗，
 * 否则"补一条记录"就变成了新的阻塞条件。
 */
export const POSTLOG_LEAVING_HINT =
  '换任/离岗前先调用 postlog_write 保存工作断点（工作断点、阻塞、接手第一步、证据）；' +
  '没写也照常交接/退任，缺记录会在新任摘要里明确标出。'

/** `changelog_write` 常规变更成功回执里的下一步（交付时连路径一起给）。 */
export const CHANGELOG_DELIVERY_HINT =
  '把这条记录的相对路径（上面 relPath）连同成品位置一起交给主岗/验收方；验收通过由主岗另写一条 kind:"acceptance" 记录。'

/** `changelog_write` 验收补记成功回执里的下一步（主岗据证据更新阶段目标）。 */
export const CHANGELOG_ACCEPTANCE_HINT =
  '主岗：请据这条证据更新 PROJECT.md「项目共同目标」里对应「### 当前阶段目标」的状态与验收依据；' +
  '执行完成记「待验收」，验收通过才记「已完成」。'
