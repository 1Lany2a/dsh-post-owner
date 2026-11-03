/**
 * 「接任者第一句话」的**唯一实现**（T16a-1，体系主 2026-11-02）。
 *
 * 为什么要抽成一个函数：这句话已经**分叉过两次**——
 *   ① 旧的投递工具页脚：改了页脚生成处、没改交接卡；
 *   ② 接任文案：改了 `session-factory` 的信封抬头、没改 `handoff-wiring` 的 `briefOf`（才是新会话真正读到的卡）。
 * 分叉的后果不是"文案不统一"，是**自相矛盾**：抬头说"是你就直接开工"，卡里说"不要开工"，
 * 模型多半听后面那句。所以这里只留一份，两处都调它；钉子 `tool-surface-text` T7 扫关键词防再分叉。
 *
 * 内容口径（两条都必须满足）：
 *   · **时序中立**：不说"岗位仍归现任/等确认后才转给你"——编排是 card → swap，swap 紧随其后，
 *     此后再没有任何人或机制通知它"你已经是负责人了"；
 *   · **条件化行动指令**："不要开工"只能是条件分支，不能是绝对命令。
 */
const textOf = (value) => (value === undefined || value === null ? '' : String(value).trim())

/**
 * @param {{key?: string}} options 岗位键（`项目:名字`）
 * @returns {string} 给接任者看的第一段话
 */
export function successorBrief(options = {}) {
  const key = textOf(options.key) || '（未知岗位）'
  return (
    `交接可能在你读到这条时**已经完成**。先 \`board\` 看 \`${key}\` 的 \`ownerSessionId\`：\n` +
    `· 是**你** ⇒ 你**已经在岗**，按卡里的下一步开工，不用等任何人确认；\n` +
    `· **不是你** ⇒ 本轮只读卡 + 回报三行，别开工。\n` +
    `岗位归谁**以 posts.json 为准**（\`board\` 查）。`
  )
}
