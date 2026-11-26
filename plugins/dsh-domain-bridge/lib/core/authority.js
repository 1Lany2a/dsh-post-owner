/**
 * **按动作判定授权**（B2「第一版权限表」的唯一落地处）。
 *
 * 为什么单独一个文件、且**不 import 任何东西**：
 *   · `posts.js` 已经 1100 行，再塞一张权限表会把"账本读写"和"谁能做什么"搅在一起；
 *   · 它必须能被 `posts.js`（`authorityOf` 的消费方）、`primitives.js`、`tools-v2.js`、
 *     测试同时引用，而 `posts.js` 又会引用 `posts.js` 的东西 —— 保持零依赖才不会绕出循环。
 *
 * 三条纪律（改动它需要单独评审）：
 *   1. **动作是第一个参数**。同一个主体对同一个岗位，换任可以、终结不可以 —— 只有把动作
 *      带进来才表达得出来。旧实现 `coversPost()` 只回答"覆盖不覆盖"，于是项目主能代退出
 *      体系主岗，这正是 B2 要收紧的那一格。
 *   2. **它只说能不能，不做前置检查**。空岗/有主、revision、pendingHandoff 都归原语。
 *   3. **它不认会话 id**。身份由调用方解析成 `authority`（`authorityOf()` 的返回值）传进来；
 *      这里只读 `layer / project / postId / human`。
 */

/** 业务动作（原语入口共有八个，命令/工具/CLI 只是形状不同）。 */
export const POST_ACTIONS = Object.freeze({
  /** 开岗（空岗本身）。 */
  OPEN: 'open',
  /** 本人认领（发起者＝任职目标）。 */
  CLAIM_SELF: 'claim-self',
  /** 代认领（发起者 ≠ 任职目标）。 */
  CLAIM_DELEGATE: 'claim-delegate',
  /** 换任（同一把锁里前任离岗、继任在岗）。 */
  HANDOFF: 'handoff',
  /** 退出 / 代退出。 */
  RELEASE: 'release',
  /** 终结空岗（墓碑）。 */
  TERMINATE: 'terminate',
  /** Update a post's duty within the main session's management scope. */
  SET_DUTY: 'set-duty',
})

function norm(value) {
  return value === undefined || value === null ? '' : String(value).trim().toLowerCase()
}

/**
 * 这个主体能否对**这个岗位**做**这个动作**。
 *
 * @param authority `authorityOf()` 的返回值：`null`（无岗）或
 *   `{layer:'system'|'project'|'domain', project, postId, name, human?}`。
 * @param post      账本里的岗位行（读 `layer` / `project` / `postId` / `ownerSessionId`）。
 * @param action    {@link POST_ACTIONS} 之一。
 * @param options   `{actor}`：发起者会话 id（判断"本人"用；不传则不算本人）。
 * @returns boolean（不抛、不给原因 —— 原因由原语按具体分支写成人话）。
 *
 * 权限表映射（B2 §第一版权限表，逐格对应）：
 *
 * | 动作 | 体系主 | 项目主 | 普通/无岗 |
 * | --- | --- | --- | --- |
 * | 开岗 | 本项目/跨项目（`openPost` 自己判层） | 本项目普通岗 | 否 |
 * | 本人认领 | 见 `claimPost` 的首次建制判定 | 同左 | 空岗可自领 |
 * | 代认领 | 普通岗 + 项目主岗 | 本项目普通岗 | 否 |
 * | 换任 | 普通岗 + 项目主岗；**体系主岗只有本地维护** | 本项目普通岗；自己的项目主岗 | 自己的岗 |
 * | 代退出 | 普通岗 + 项目主岗 + 体系主岗（可使其空缺） | 本项目普通岗；自己的岗 | 自己的岗 |
 * | 终结 | 普通岗 + 项目主岗 | 本项目普通岗 | 否 |
 * | 改职责 | 普通岗 + 项目主岗 + 自己的体系主岗 | 本项目普通岗 + 自己的项目主岗 | **否**（只能提建议） |
 *
 * Use the main session's management scope for duty edits instead of the incumbent's lifecycle permissions.
 */
export function canManage(authority, post, action, options = {}) {
  if (!authority || !post) return false
  const actor = norm(options.actor)
  const isOwner = actor !== '' && actor === norm(post.ownerSessionId)
  const sameProject = norm(authority.project) === norm(post.project)

  // Local maintenance principal supplied by the CLI or the authenticated owner adapter.
  // 用户本人对三层岗位都有管理权（B2：可代认领、可换任、可代退出；体系主岗可因此空缺）。
  // 唯一的例外在 `terminatePost` 里：体系主岗**永远**不许终结，那条硬拦不走这张表。
  if (authority.human === true) {
    switch (action) {
      case POST_ACTIONS.CLAIM_SELF:
        // 人没有"自己"：把岗认给自己会写出没有会话能退出的僵尸岗，原语另有专条拒绝。
        return false
      default:
        return true
    }
  }

  if (action === POST_ACTIONS.SET_DUTY) {
    if (post.layer === 'system') return authority.layer === 'system' && isOwner && authority.postId === post.postId
    if (authority.layer === 'system') return true
    if (authority.layer === 'project') return sameProject
    return false
  }

  switch (post.layer) {
    // ── 普通岗：体系主全通；本项目项目主全通；在岗者只能管自己那个岗。 ──
    case 'domain': {
      if (authority.layer === 'system') return true
      if (authority.layer === 'project') return sameProject
      if (authority.layer === 'domain') return isOwner && (action === POST_ACTIONS.HANDOFF || action === POST_ACTIONS.RELEASE)
      return false
    }
    // ── 项目主岗：代认领/终结归体系主；换任/退出归体系主或**本人**。项目主不能提拔自己。 ──
    case 'project': {
      switch (action) {
        case POST_ACTIONS.CLAIM_SELF:
        case POST_ACTIONS.CLAIM_DELEGATE:
        case POST_ACTIONS.TERMINATE:
          return authority.layer === 'system'
        case POST_ACTIONS.HANDOFF:
        case POST_ACTIONS.RELEASE:
          return authority.layer === 'system' || isOwner
        default:
          return false
      }
    }
    // ── 体系主岗：会话侧只剩"退出自己的"这一格；代认领/换任归本地维护。 ──
    case 'system': {
      return action === POST_ACTIONS.RELEASE && isOwner
    }
    default:
      return false
  }
}

/** 回执里给人看的权限说明（**只解释，不判定**）。 */
export function authorityLabel(authority) {
  if (!authority) return '无岗'
  if (authority.human === true) return '本机维护'
  if (authority.layer === 'system') return `体系主（${authority.postId || 'system'}）`
  if (authority.layer === 'project') return `项目主（${authority.project}）`
  return `岗位负责人（${authority.postId}）`
}
