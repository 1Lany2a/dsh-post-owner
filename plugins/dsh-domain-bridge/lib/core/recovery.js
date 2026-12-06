/**
 * dsh-post-owner — 体系治理的**受控恢复**（F8 的治疗那一半，2026-11-06）。
 *
 * 权力：决定「这个体系还能不能重新自举」——**唯一**允许清掉 `bootstrappedAt` 的地方。
 * 依赖：`./posts.js` 的账本与事务；不碰宿主、不碰 ctx、不建会话、不发消息。
 * 可改状态：`state/posts.json` 顶层的 `bootstrappedAt` / `bootstrappedBy` /
 *           `bootstrapResetAt` / `bootstrapResetBy` / `bootstrapResetReason` / `bootstrapResetCount`；
 *           以及 `state/ledger/*.jsonl`、`state/security.jsonl`、`state/recent-ops.json`（经 transact）。
 *
 * ── 为什么需要这个文件 ────────────────────────────────────────────────────────
 * `bootstrappedAt` 是「自举只此一次」的闸：它一旦写上，空账本也再不许开第一个 system 岗。
 * 这个设计本身是对的（防"清空再自封体系主"），但它**一个重置路径都没有**。
 * 于是只要有人踩中下面任一条，体系就**永久**失去顶层治理，而 `doctor` 七项自检全绿：
 *
 *   ① 体系主 `release` 自己的岗（正常操作）⇒ 任一项目主 `terminate` 那个空岗（正常操作）
 *      ⇒ 体系主变成墓碑，`postId` 不复用（公理二），`bootstrappedAt` 还在 ⇒ 再也开不出 system 岗；
 *   ② 手改 / 迁移把 system 岗弄丢；
 *   ③ 恢复了一份"还没有 system 岗、但 `bootstrappedAt` 已经写过"的备份。
 *
 * 修 F8 的三件事里，另外两件是**堵口子**（`terminate` 保护体系主岗、`claim` 不再是免检通道，
 * 都在 `primitives.js`）；这一件是**留活路**——没有它，口子堵住了也仍然救不回已经踩坑的体系。
 *
 * ── 三条边界（一条都不能少）────────────────────────────────────────────────────
 *   1. **只对"确实失去顶层治理"的账本生效**：账本里只要还有**在岗的 system 层岗位**，
 *      这个函数一律拒绝。否则它就变成了"我抢不到体系主，就重置一下再自封"的后门。
 *   2. **必须显式确认 + 必须写原因**：`confirm` 必须是字面量 `'RESET-BOOTSTRAP'`，`reason` 不能空。
 *      擦掉的是体系的"第一句话"，不留原因就不许擦。
 *   3. **必须留审计**：事件流一条 `bootstrap.reset`、安全日志一条 `privilege`、
 *      账本里记 `bootstrapResetAt/By/Reason` 与累计次数 `bootstrapResetCount`（只增不减）。
 *      历史不许被擦干净——被擦掉的只是闸，擦的动作本身是永久事实。
 */

import {
  CODES,
  SCHEMA_VERSION,
  activePosts,
  postsFile,
  readBook,
  transact,
} from './posts.js'

/** 确认字面量：写错一个字符就不执行（不给"差不多就行"留余地）。 */
export const RESET_BOOTSTRAP_CONFIRM = 'RESET-BOOTSTRAP'

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function nowIso() {
  return new Date().toISOString()
}

/**
 * 只读预检：这个账本现在能不能重置。`doctor` 与 CLI 都先调它，人确认之前就能看到结论。
 *
 * 返回 `{ok, allowed, reason, staffed, terminated, bootstrappedAt, resetCount, detail}`：
 *   · `allowed:true` ⇒ 可以重置；
 *   · `allowed:false` ⇒ 不可以，`reason` 是机械原因码
 *     （`'ledger-unreadable'` / `'system-still-staffed'` / `'nothing-to-reset'`）。
 *
 * **只读**：不建目录、不写一个字节。
 */
export function inspectBootstrapReset(stateDir) {
  const read = readBook(stateDir)
  if (!read.ok) {
    return {
      ok: false,
      allowed: false,
      reason: 'ledger-unreadable',
      code: read.code,
      staffed: [],
      terminated: [],
      bootstrappedAt: null,
      resetCount: null,
      detail: `账本读不懂（${read.code}）：${read.error}。先人工修账本，不要重置。`,
    }
  }
  const book = read.book
  // 账本文件还不存在 ⇒ 什么都没发生过，本来就能自举，不需要重置。
  if (!book) {
    return {
      ok: true,
      allowed: false,
      reason: 'nothing-to-reset',
      staffed: [],
      terminated: [],
      bootstrappedAt: null,
      resetCount: 0,
      detail: '账本还不存在（全新体系）：本来就能自举，不需要重置。',
    }
  }
  const staffed = activePosts(book)
    .filter((post) => post.layer === 'system' && textOf(post.ownerSessionId))
    .map((post) => post.postId)
  const terminated = Object.values(book.posts || {})
    .filter((post) => post.layer === 'system' && textOf(post.terminatedAt))
    .map((post) => post.postId)
  const bootstrappedAt = textOf(book.bootstrappedAt) || null
  const resetCount = Number.isFinite(Number(book.bootstrapResetCount)) ? Number(book.bootstrapResetCount) : 0

  if (staffed.length) {
    return {
      ok: true,
      allowed: false,
      reason: 'system-still-staffed',
      staffed,
      terminated,
      bootstrappedAt,
      resetCount,
      detail: `还有在岗的体系主（${staffed.join('、')}）⇒ 体系没有失去顶层治理，拒绝重置（否则它就成了绕过权限的后门）。`,
    }
  }
  if (!bootstrappedAt) {
    return {
      ok: true,
      allowed: false,
      reason: 'nothing-to-reset',
      staffed,
      terminated,
      bootstrappedAt,
      resetCount,
      detail: '闸本来就没关上（bootstrappedAt 为空）：本来就能自举，不需要重置。',
    }
  }
  return {
    ok: true,
    allowed: true,
    reason: 'ok',
    staffed,
    terminated,
    bootstrappedAt,
    resetCount,
    detail:
      `体系已无在岗的体系主，但自举闸仍然关着（bootstrappedAt=${bootstrappedAt}）` +
      `${terminated.length ? `，体系主墓碑：${terminated.join('、')}` : ''} ⇒ 可以重置自举闸，重新开第一个体系主岗。`,
  }
}

/**
 * 受控重置自举闸。**唯一的 `bootstrappedAt` 清零路径。**
 *
 * 前置（全部满足才执行，任一不满足 ⇒ 确定性拒绝且**零写盘**）：
 *   · `confirm === 'RESET-BOOTSTRAP'`（字面量，大小写敏感）；
 *   · `reason` 非空（既不强制长篇，也不许空着）；
 *   · `actorSessionId` 非空（谁干的必须留名）；
 *   · `inspectBootstrapReset()` 回 `allowed:true`。
 *
 * 后置：`bootstrappedAt` / `bootstrappedBy` 置空、`bootstrapResetAt/By/Reason` 落盘、
 * `bootstrapResetCount` +1；事件流与安全日志各留一条。
 */
export function resetBootstrap(stateDir, args = {}) {
  const actor = textOf(args.actorSessionId)
  const reason = textOf(args.reason)
  const confirm = textOf(args.confirm)
  const operationId = textOf(args.operationId) || `op-reset-bootstrap-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`

  // ── 参数级拒绝：不碰盘（连目录都不建），与"拒绝零写盘"同一口径。
  if (confirm !== RESET_BOOTSTRAP_CONFIRM) {
    return {
      ok: false,
      code: CODES.AUTHORITY_DENIED,
      message: `重置自举闸需要显式确认：confirm 必须逐字等于 ${RESET_BOOTSTRAP_CONFIRM}（本次没有写任何东西）`,
      operationId,
      detail: { reason: 'confirm-required', expected: RESET_BOOTSTRAP_CONFIRM, got: confirm || null },
      wrote: false,
      zeroWrite: true,
    }
  }
  if (!reason) {
    return {
      ok: false,
      code: CODES.AUTHORITY_DENIED,
      message: '重置自举闸必须写清原因（不能空着）：擦掉的是体系的"第一句话"，不留原因就不许擦',
      operationId,
      detail: { reason: 'reason-required' },
      wrote: false,
      zeroWrite: true,
    }
  }
  if (!actor) {
    return {
      ok: false,
      code: CODES.AUTHORITY_DENIED,
      message: '拿不到操作者身份（CLI 需要 --session），拒绝重置自举闸',
      operationId,
      detail: { reason: 'no-actor' },
      wrote: false,
      zeroWrite: true,
    }
  }

  // ── 只读预检：不满足边界就到此为止（`transact` 的锁外预演会再判一次，这里提前给出人话）。
  const inspected = inspectBootstrapReset(stateDir)
  if (!inspected.allowed) {
    return {
      ok: false,
      code: inspected.code || CODES.AUTHORITY_DENIED,
      message: `拒绝重置自举闸：${inspected.detail}`,
      operationId,
      detail: { reason: inspected.reason, staffed: inspected.staffed, terminated: inspected.terminated },
      wrote: false,
      zeroWrite: true,
    }
  }

  return transact(stateDir, {
    type: 'bootstrap-reset',
    operationId,
    correlationId: textOf(args.correlationId) || null,
    kind: textOf(args.kind) || 'command',
    args: { actor, reason },
    actorSessionId: actor,
    securityEnabled: args.securityEnabled !== false,
    plan(book) {
      const at = nowIso()
      // 锁内重判（TOCTOU 唯一防线）：别人可能刚好在这中间开/认领了体系主岗。
      const stillStaffed = activePosts(book).filter((post) => post.layer === 'system' && textOf(post.ownerSessionId))
      if (stillStaffed.length) {
        return {
          ok: false,
          code: CODES.AUTHORITY_DENIED,
          message: `并发冲突：重置前出现了在岗的体系主（${stillStaffed.map((p) => p.postId).join('、')}）⇒ 拒绝重置`,
          detail: { reason: 'system-still-staffed' },
        }
      }
      const wasBootstrappedAt = textOf(book.bootstrappedAt) || null
      const wasBootstrappedBy = textOf(book.bootstrappedBy) || null
      if (!wasBootstrappedAt) {
        return {
          ok: false,
          code: CODES.AUTHORITY_DENIED,
          message: '并发冲突：自举闸已经被清掉了（别人先做了一步）⇒ 无需重复重置',
          detail: { reason: 'nothing-to-reset' },
        }
      }
      const prevCount = Number.isFinite(Number(book.bootstrapResetCount)) ? Number(book.bootstrapResetCount) : 0
      book.bootstrappedAt = null
      book.bootstrappedBy = null
      book.bootstrapResetAt = at
      book.bootstrapResetBy = actor
      book.bootstrapResetReason = reason
      book.bootstrapResetCount = prevCount + 1
      return {
        ok: true,
        receipt: {
          ok: true,
          code: null,
          message:
            `自举闸已重置（第 ${prevCount + 1} 次）：体系现在可以重新开第一个体系主岗。` +
            `被清掉的是 ${wasBootstrappedAt} 那次自举（人：${wasBootstrappedBy || '未知'}）；原因：${reason}`,
          operationId,
          revision: null,
          detail: {
            wasBootstrappedAt,
            wasBootstrappedBy,
            bootstrapResetAt: at,
            bootstrapResetBy: actor,
            bootstrapResetReason: reason,
            bootstrapResetCount: book.bootstrapResetCount,
            // 提醒调用方下一步怎么走：重置只是把闸打开，**不替人开岗**。
            nextStep: '现在可以用 CLI 的 `post --name system --project <项目> --note <为什么> --session <谁>` 重新自举（必须带 note）。',
          },
        },
        event: {
          // 事件流里它是**体系级**动作：没有单一岗位，所以 postId 为 null。
          postId: null,
          postName: null,
          actorSessionId: actor,
          asAuthority: 'recovery',
          previousOwner: wasBootstrappedBy,
          newOwner: null,
          ts: at,
          prevRevision: null,
          newRevision: null,
          result: 'ok',
          reason: `bootstrap-reset: ${reason}`,
        },
      }
    },
  })
}

/**
 * 自检：体系现在还有没有可用的顶层治理。给 `doctor` 的 `systemGovernance` 那一项用。
 *
 * 三个来源（任一成立即"还有治理"）：
 *   · 有在岗的 system 层岗位；
 *   · 有**空着的** system 层岗位（还能认领——但要满足 `claim` 的 F8 前置）；
 *   · 自举闸没关（还能开第一个）。
 *
 * 全都不成立 ⇒ `healthy:false`：体系确实失去了顶层治理，需要 `resetBootstrap`。
 *
 * 只读，永不抛。
 */
export function systemGovernanceOf(stateDir, { ownerEvidence } = {}) {
  const read = readBook(stateDir)
  if (!read.ok) {
    return { healthy: false, canWrite: false, code: read.code, reason: 'ledger-unreadable', staffed: [], vacant: [], terminated: [], bootstrappedAt: null, resetCount: 0, summary: `账本读不懂：${read.error}` }
  }
  if (!read.book) {
    return { healthy: true, canWrite: true, code: null, reason: 'fresh', staffed: [], vacant: [], terminated: [], bootstrappedAt: null, resetCount: 0, summary: '账本还不存在（全新体系）：可以自举，顶层治理链路正常' }
  }
  const book = read.book
  const systemPosts = Object.values(book.posts || {}).filter((post) => post.layer === 'system')
  const staffedPosts = systemPosts.filter((post) => !textOf(post.terminatedAt) && textOf(post.ownerSessionId))
  const staffed = staffedPosts.map((post) => post.postId)
  const vacant = systemPosts.filter((post) => !textOf(post.terminatedAt) && !textOf(post.ownerSessionId)).map((post) => post.postId)
  const terminated = systemPosts.filter((post) => textOf(post.terminatedAt)).map((post) => post.postId)
  const bootstrappedAt = textOf(book.bootstrappedAt) || null
  const resetCount = Number.isFinite(Number(book.bootstrapResetCount)) ? Number(book.bootstrapResetCount) : 0

  if (staffed.length) {
    const evidence = staffedPosts.map((post) => {
      try { return ownerEvidence?.(post.ownerSessionId) } catch { return null }
    })
    const verified = evidence.some((item) => item?.live === true)
    const missing = evidence.every((item) => item?.reason === 'not-found')
    const reason = verified ? 'staffed' : missing ? 'staffed-owner-missing' : 'staffed-unverified'
    const summary = verified ? '已确认至少一个体系主岗的现任会话可用'
      : missing ? '体系主岗仍被占用，所选会话目录中找不到现任的落盘记录。请核对后走本机应急恢复。'
        : '体系主岗仍被占用，现任是否可用需向宿主核实。'
    return { healthy: verified, canWrite: true, code: null, reason, staffed, vacant, terminated, bootstrappedAt, resetCount, summary }
  }
  if (vacant.length) {
    return { healthy: true, canWrite: true, code: null, reason: 'vacant', staffed, vacant, terminated, bootstrappedAt, resetCount, summary: `顶层治理正常但体系主岗空着（${vacant.join('、')}）：需要有人认领` }
  }
  if (!bootstrappedAt) {
    return { healthy: true, canWrite: true, code: null, reason: 'bootstrappable', staffed, vacant, terminated, bootstrappedAt, resetCount, summary: '顶层治理正常（自举闸没关，可以开第一个体系主岗）' }
  }
  return {
    healthy: false,
    canWrite: true,
    code: null,
    reason: 'lost',
    staffed,
    vacant,
    terminated,
    bootstrappedAt,
    resetCount,
    summary:
      `**体系已失去顶层治理且无法再自举**：体系主岗全是墓碑（${terminated.join('、') || '无'}）、` +
      `自举闸已关（bootstrappedAt=${bootstrappedAt}）、postId 不复用 ⇒ 再也开不出体系主岗。` +
      '需要受控恢复：`post-owner reset-bootstrap --session <谁> --reason <为什么> --confirm RESET-BOOTSTRAP`。',
  }
}

/** 仅供测试与诊断：账本 schema 版本（重置不改版本）。 */
export const BOOTSTRAP_RESET_SCHEMA_VERSION = SCHEMA_VERSION
/** 仅供诊断：账本文件路径（重置会写它）。 */
export { postsFile as bootstrapPostsFile }
