/**
 * dsh-post-owner — 五条原语（SPEC §2.4）。**这是全部权限语义的唯一实现处**。
 *
 *   post     开岗      空岗（ownerSessionId=null）
 *   claim    认领      空岗 → 有人
 *   handoff  交接      同一把锁里：旧的放 + 新的上（岗位状态不变）
 *   release  退役      人走，岗位留成空岗（**零业务参数**：交出的就是自己那个岗）
 *   terminate 终结     空岗 → 墓碑（name 退出活跃集合）
 *
 * 三条检验（SPEC §2.4，测试逐条钉着）：
 *   1. `release` 一个业务参数都不需要；
 *   2. 每条原语只**改一个状态**、只在真值文件上**替换一次**；
 *   3. 没有任何原语带 `force`。
 *
 * 纪律：
 *   · 身份只认调用方传进来的 `actorSessionId`（宿主的 `exec.agent.id` / CLI 的显式参数）；
 *     参数里的 `targetSessionId` / `toSessionId` 永远是**目标**，不是身份。
 *   · `human:local` 由受控的本机维护 CLI 和经 DSH 宿主认证的所有者路由提供。
 *     会话命令和工具使用宿主提供的会话身份。权限由 `posts.js` 的 `authorityOf()`
 *     唯一那条豁免给出，**并且在这里被两条边界收紧**：
 *       ① `openPost`：人不能开 layer:'system' 的岗（体系主岗是建制，不是按钮建的）；
 *       ② `claimPost`：人不能当认领目标（否则写出 ownerSessionId=human:local 的僵尸岗）。
 *     其余既有保护（terminate 的"体系主岗不可终结"、跨项目拒绝、有主不能终结）**自动对人生效**，
 *     没有为"人"放宽任何一条。
 *   · **同一个动作，同一个判定**：谁能不能做由 `authority.js` 的 `canManage()` 一处回答，
 *     命令 / 工具 / CLI / 页面不再各写一份 `coversPost()`。
 *   · 受控变更一律带**预期任职**（`expectedOwnerSessionId`）和/或**预期版本**（`expectedRevision`），
 *     并且都进 `transact()` 的载荷指纹 —— 迟到的旧请求必须拒绝，重放必须回原结果。
 *   · 拒绝路径**不写盘**：确定性拒绝在 `transact()` 拿到锁之前就返回；错误码只用 SPEC §3.4 那 11 个
 *     （`STALE_HOLDER` 是 2026-11-15 新增的第十二个，语义见 `posts.js` 的 CODES）。
 *   · 幂等：同一个 `operationId` 再提交 ⇒ 回放上次回执（`transact()` 负责），不是重新执行。
 *   · 一条原语 = 一个事务；通知 / 建会话 / 广播等副作用一律在提交**之后**由上层做（T7）。
 *
 * 参数错误（缺 project / 缺操作人 / 引用为空）不是领域错误，但 SPEC 不许自造码，所以统一按
 * 「最接近的前置条件不成立」返回，并在 `detail.reason` 里写明真正原因（`invalid-args` / `no-actor` 等）。
 */

import { POST_ACTIONS, canManage } from './authority.js'
import { createProject, normalizeProjects } from './bindings.js'
import {
  CODES,
  LOCAL_ACTOR_ID,
  activePosts,
  authorityOf,
  allocatePostId,
  coversProject,
  findPostsByName,
  heldPostOf,
  isLocalActor,
  layerOfName,
  postState,
  readBook,
  receipt,
  resolvePost,
  transact,
} from './posts.js'

// ---------------------------------------------------------------- 小工具

function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}
function nowIso() {
  return new Date().toISOString()
}
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}
function numberOrNull(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}
function newOperationId() {
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
}

/** 岗位名规则：非空、无冒号（postId 分隔符）、无斜杠、≤64 字。 */
export function checkPostName(name) {
  const clean = textOf(name)
  if (!clean) return '岗位名不能为空'
  if (clean.length > 64) return '岗位名不能超过 64 个字符'
  if (clean.includes(':')) return '岗位名里不能有英文冒号（冒号是「项目:岗位」的分隔符）'
  if (clean.includes('/') || clean.includes('\\')) return '岗位名里不能有斜杠'
  return null
}

/** 一次拒绝：**只构造回执，不写任何东西**。 */
function reject(code, message, extra = {}) {
  return { ok: false, code, message, ...extra }
}

/** 层的中文用词（回执里给人看）。 */
const LAYER_WORD = { system: '体系', project: '项目', domain: '岗位' }

function vacantPost(book, { project, name, layer, actor, note, operationId, meta = {} }) {
  const postId = allocatePostId(book, project)
  const post = {
    postId, project, name, layer, note, meta,
    ownerSessionId: null, since: null, by: null,
    createdAt: nowIso(), createdBy: actor, revision: 1, lastOperationId: operationId,
    pendingHandoff: null, history: [], terminatedAt: null, terminatedBy: null, terminateNote: null,
  }
  book.posts[postId] = post
  return post
}

export function ensureSystemPost(stateDir, { name = '体系', securityEnabled = true } = {}) {
  const read = readBook(stateDir)
  if (!read.ok) return reject(read.code, read.error)
  if (read.book && (Object.keys(read.book.posts).length || read.book.bootstrappedAt || read.book.bootstrapResetAt)) return { ok: true }
  if (checkPostName(name) || /[\s|]/u.test(name)) return reject(CODES.POST_NOT_FOUND, '体系主岗名称无效。')
  return transact(stateDir, {
    type: 'provision-system-post', operationId: 'builtin-system-post-v1', args: { name },
    actorSessionId: LOCAL_ACTOR_ID, securityEnabled,
    plan(book) {
      // Only a fresh ledger is provisioned. Existing and intentionally reset ledgers use their own recovery flow.
      if (Object.keys(book.posts).length || book.bootstrappedAt || book.bootstrapResetAt) {
        return { ok: true, noop: true, receipt: { ok: true } }
      }
      const post = vacantPost(book, {
        project: name, name, layer: 'system', actor: LOCAL_ACTOR_ID, note: '',
        operationId: 'builtin-system-post-v1', meta: { builtinSystem: true },
      })
      book.bootstrappedAt = post.createdAt
      book.bootstrappedBy = LOCAL_ACTOR_ID
      return {
        ok: true,
        receipt: { ok: true, postId: post.postId, revision: post.revision },
        event: { operationType: 'provision-system-post', result: 'ok', postId: post.postId, postName: name, project: name },
      }
    },
  })
}

export function createProjectMain(stateDir, { name, root, actorSessionId, operationId, fields, securityEnabled = true }) {
  if (!isLocalActor(actorSessionId)) return reject(CODES.AUTHORITY_DENIED, '新建项目需要宿主所有者确认。')
  const sameProject = (value) => textOf(value).toLowerCase() === name.toLowerCase()
  return transact(stateDir, {
    type: 'create-project-main', operationId, actorSessionId, securityEnabled, args: { name, root, fields },
    plan(book) {
      if (activePosts(book).some((post) => post.layer !== 'domain' && sameProject(post.project))) {
        return reject(CODES.POST_ALREADY_OCCUPIED, `「${name}」已有主岗。`)
      }
      if (findPostsByName(book, name, name).active.length) {
        return reject(CODES.POST_ALREADY_OCCUPIED, `「${name}」已有同名岗位。`)
      }
      const existing = Object.values(normalizeProjects(book.projects)).find((item) => sameProject(item.name))
      if (existing && (existing.root || existing.skeleton)) {
        return reject(CODES.POST_ALREADY_OCCUPIED, `「${name}」已有已登记的材料位置，请先核对现有项目。`)
      }
      const skeleton = { root: '.', projectFile: 'PROJECT.md', source: 'confirmed', confirmedBy: actorSessionId }
      const made = createProject(book, { name: existing?.name || name, root, skeleton, createdBy: actorSessionId })
      if (!made.ok) return reject(made.code, made.error)
      const project = { ...made.project, root, skeleton }
      book.projects = { ...made.book.projects, [project.projectId]: project }
      const post = vacantPost(book, {
        project: project.name, name: project.name, layer: 'project', actor: actorSessionId,
        note: fields.note, operationId, meta: { projectMain: true },
      })
      return {
        ok: true,
        receipt: {
          ok: true, postId: post.postId, revision: post.revision,
          message: `已建立「${project.name}」和同名空主岗。`, detail: { projectId: project.projectId },
        },
        event: { operationType: 'create-project-main', result: 'ok', postId: post.postId, postName: post.name, project: post.project },
      }
    },
  })
}

// ---------------------------------------------------------------- 1. post 开岗

/**
 * 开岗（空岗）。
 *
 * 前置：有覆盖该项目的 authority；name 在**活跃集合**里不重复；终结过的同名岗位需显式 `confirmReuseName`。
 * 后置：分配新 `postId`，`ownerSessionId=null`。
 * 幂等：同一个 operationId 回放；**不**用同名来幂等（同名就是 `POST_ALREADY_OCCUPIED`）。
 */
export function openPost(stateDir, args = {}) {
  const actor = textOf(args.actorSessionId)
  const project = textOf(args.project)
  const name = textOf(args.name)
  const operationId = textOf(args.operationId) || newOperationId()
  const note = typeof args.note === 'string' ? args.note : ''

  if (!actor) {
    return { ...reject(CODES.AUTHORITY_DENIED, '拿不到调用者身份（宿主没注入 exec.agent.id），拒绝开岗', { detail: { reason: 'no-actor' } }), operationId, wrote: false, zeroWrite: true }
  }
  const nameError = checkPostName(name)
  if (nameError) {
    return { ...reject(CODES.POST_NOT_FOUND, `岗位名不合法：${nameError}`, { detail: { reason: 'invalid-args' } }), operationId, wrote: false, zeroWrite: true }
  }

  return transact(stateDir, {
    type: 'post',
    operationId,
    correlationId: textOf(args.correlationId) || null,
    kind: textOf(args.kind) || 'work',
    args: { project, name, note, actor },
    actorSessionId: actor,
    securityEnabled: args.securityEnabled !== false,
    plan(book) {
      const at = nowIso()
      if (!project) {
        return reject(CODES.AUTHORITY_DENIED, '无法确定项目（project 缺失）⇒ 无法判定开岗权限', { detail: { reason: 'no-project' } })
      }
      const authority = authorityOf(book, actor)
      const layer = layerOfName(name)
      // ── 边界①（2026-11-12）：**「人」不能开 layer:'system' 的岗**。
      //
      // 体系主岗是**建制**——它一存在就意味着"这个项目是体系"，是顶层治理的唯一来源。
      // 那是"在体系里任职的人"该做的决定，不该由"这台机器上谁点了一下按钮"决定。
      // 所以界面上能开的是普通空岗（domain 层）；体系/项目主岗要在持有相应权限的会话里开。
      //
      // 位置很关键：放在下面 bootstrap 判定**之前**。空账本自举也照样拒——自举是终端/主会话的活，
      // 不是界面按钮的活（否则"点一下就自封体系主"，而自举只此一次、不可撤销）。
      // 人不需要这条：真实体系里 system 岗早已存在。
      if (isLocalActor(actor) && layer === 'system') {
        return reject(
          CODES.AUTHORITY_DENIED,
          '「人」不能开**体系主岗**（layer:system）：它是顶层治理的建制，必须由已持体系主权限的会话来开。' +
            '界面上能开的是普通空岗（写全「项目:岗位」即可）。',
          { detail: { reason: 'human-cannot-post-system', layer, name } },
        )
      }
      // ── 裁决 J-bootstrap（2026-11-02 用户拍板 A 案）：**空账本允许开第一个 system 岗**。
      // 为什么需要：常规规则要求"开 system 岗必须先持有 system 岗"，而全新体系里**一个岗都没有**
      // ⇒ 谁都不能开第一个，1.0 全新安装直接死在这里（我们是从旧账迁移出来的，所以一直没暴露）。
      // 边界（一条都不能少）：
      //   ① 一次性 + 空账本：从未 bootstrappedAt，且当前零个活跃岗；且只对 system 层生效；
      //   ② 必须带 note；③ 成功时写 bootstrappedAt/By（只此一次，清了岗也不许再来）；
      //   ④ 不给会话任何额外权限——开完仍要 claim 才拿到岗。
      //
      // ── 恢复通道（2026-11-06 补，F8 的一部分）：**受控重置之后允许再自举一次**。
      // 只加"闸清了"还不够：真实体系里丢了体系主岗时，其它项目的岗还好端端在岗，
      // `activePosts(book).length === 0` 这条永远不成立 ⇒ 重置了也开不出新岗，等于没救活。
      // 所以多一条入口，判据同样是机械的、且比原规则**更窄**：
      //   · 已经受控重置过（`bootstrapResetAt` 有值）、且
      //   · 闸确实开着（没有 `bootstrappedAt`）、且
      //   · 账本里**一个活跃的 system 岗都没有**（不跟任何现存顶层治理抢位置）。
      // 三者同时成立才放行；开出这个岗之后 `bootstrappedAt` 又被写上，窗口立刻关闭。
      // 它不会成为后门：`bootstrapResetAt` 只能由 `recovery.resetBootstrap()` 写，
      // 而那个函数只在"体系确实已无顶层治理"时放行，且必须带确认词、原因、操作者，并留全套审计。
      const hasActiveSystemPost = activePosts(book).some((row) => row.layer === 'system')
      const recoveryBootstrapAllowed =
        layer === 'system' && !textOf(book.bootstrappedAt) && Boolean(textOf(book.bootstrapResetAt)) && !hasActiveSystemPost
      const bootstrapAllowed =
        (layer === 'system' && !textOf(book.bootstrappedAt) && activePosts(book).length === 0) || recoveryBootstrapAllowed
      if (bootstrapAllowed && !textOf(note)) {
        return reject(
          CODES.BOOTSTRAP_NOTE_REQUIRED,
          '空账本开第一个体系主岗必须带 note：写清这个岗为什么存在（它是留给后人的第一句话，不能空着）。',
          { detail: { reason: 'bootstrap-note-required' } },
        )
      }
      const allowed =
        bootstrapAllowed ||
        (authority &&
        (layer === 'system'
          ? authority.layer === 'system'
          : layer === 'project'
            ? authority.layer === 'system' || (authority.layer === 'project' && textOf(authority.project).toLowerCase() === project.toLowerCase())
            : coversProject(authority, project)))
      if (!allowed) {
        return reject(
          CODES.AUTHORITY_DENIED,
          `开岗需要覆盖项目 ${project} 的权限（体系主 / 项目主）；你现在：${authority ? `${LAYER_WORD[authority.layer] ?? authority.layer}岗` : '无岗'}`,
          { detail: { reason: 'authority', actorLayer: authority?.layer ?? null } },
        )
      }

      if (layer !== 'domain' && activePosts(book).some((post) =>
        (layer === 'system' && post.meta?.builtinSystem === true) ||
        (post.project.toLowerCase() === project.toLowerCase() && (post.meta?.projectMain || post.meta?.builtinSystem)))) {
        return reject(CODES.POST_ALREADY_OCCUPIED, `「${project}」的主岗已自动建立。`)
      }

      // 名字唯一性＝**项目内**唯一（SPEC §9 裁决 J2）：跨项目允许同名，裸名解析才需要消歧。
      const hits = findPostsByName(book, name, project)
      if (hits.active.length) {
        const existing = hits.active[0]
        return reject(
          CODES.POST_ALREADY_OCCUPIED,
          `项目 ${project} 的活跃岗位里已经有叫 ${name} 的（${existing.postId}）。` +
            '名字在**项目内**唯一（SPEC §2.3 / 裁决 J2）；要再开请换个名字，或先终结旧的那个。',
          { postId: existing.postId, revision: existing.revision, detail: { reason: 'name-taken', existingPostId: existing.postId, project } },
        )
      }
      if (hits.terminated.length && args.confirmReuseName !== true) {
        const last = hits.terminated[hits.terminated.length - 1]
        return reject(
          CODES.POST_TERMINATED,
          `项目 ${project} 里叫 ${name} 的岗位曾经存在、已终结（${last.postId}）。不会自动复活——要新建同名岗位请传 confirmReuseName:true。`,
          { postId: last.postId, detail: { reason: 'name-terminated', terminatedPostId: last.postId, project } },
        )
      }

      const post = vacantPost(book, { project, name, layer, actor, note, operationId })
      const { postId } = post
      if (bootstrapAllowed) {
        // 只此一次：即便以后所有岗都被终结、活跃数归零，也不许再 bootstrap（防"清空再自封体系主"）。
        book.bootstrappedAt = at
        book.bootstrappedBy = actor
      }
      return {
        ok: true,
        receipt: {
          ok: true,
          code: null,
          message: `已开岗 ${postId}（${name}，${LAYER_WORD[layer] ?? layer}层，空岗，还没有负责人）`,
          operationId,
          postId,
          revision: post.revision,
          detail: { name, project, layer, state: postState(post) },
        },
        event: {
          // 1.0（体系主 2026-11-02）：开岗**本来就是特权动作**，security.jsonl 早就有一条 privilege 事件；
          // 缺的只是"这行看不出它是 bootstrap"。加一个 action 标签，审计时不用自己去比对 bootstrappedAt。
          ...(bootstrapAllowed ? { action: 'bootstrap-post' } : {}),
          postId,
          postName: name,
          actorSessionId: actor,
          asAuthority: authority ? authority.layer : 'bootstrap',
          previousOwner: null,
          newOwner: null,
          ts: at,
          prevRevision: 0,
          newRevision: post.revision,
          result: 'ok',
          reason: null,
        },
      }
    },
  })
}

// ---------------------------------------------------------------- 2. claim 认领

/**
 * 认领空岗。
 *
 * 前置：岗位为空、无未过期 `pendingHandoff`、目标会话当前**无岗**（公理二）。
 * 代认领（`targetSessionId` ≠ 调用者）需要覆盖该岗位的 authority（system / project）。
 */
export function claimPost(stateDir, args = {}) {
  const actor = textOf(args.actorSessionId)
  const operationId = textOf(args.operationId) || newOperationId()
  const target = textOf(args.targetSessionId) || actor
  const postId = textOf(args.postId)
  const name = textOf(args.name)
  const project = textOf(args.project)
  const expectedRevision = numberOrNull(args.expectedRevision)
  // 本机维护入口专用标记：既有空缺体系主岗的代认领**只办这一条**（见下面的 plan）。
  const localMaintenance = args.localMaintenance === true
  const verifiedCodexThreadId = textOf(args.verifiedCodexThreadId)

  if (!actor) {
    return { ...reject(CODES.AUTHORITY_DENIED, '拿不到调用者身份（宿主没注入 exec.agent.id），拒绝认领', { detail: { reason: 'no-actor' } }), operationId, wrote: false, zeroWrite: true }
  }
  if (!target) {
    return { ...reject(CODES.AUTHORITY_DENIED, '目标会话为空，拒绝认领', { detail: { reason: 'invalid-args' } }), operationId, wrote: false, zeroWrite: true }
  }
  // ── 边界②（2026-11-12）：**「人」不能当认领目标**。
  //
  // `target` 缺省等于 `actor`，而「人」不是账本里的会话。放过去就会写出
  // `ownerSessionId='human:local'` 的**僵尸岗**：没有任何会话能 `release` 它（release 只认"自己持有"），
  // 也没有会话能被 `handoff` 接进（目标无岗那条判据永远为假）⇒ 岗位永久卡在"有主"，
  // 而账本里那个负责人在现实里根本不存在。所以人代认领必须**显式**给 target（认给哪个会话）。
  if (isLocalActor(actor) && !textOf(args.targetSessionId)) {
    return {
      ...reject(
        CODES.AUTHORITY_DENIED,
        '「人」不能把岗位认领到自己名下（人不是账本里的会话）：请指定 `targetSessionId`，说明要认给哪个会话。' +
          '（不指定就会写出 ownerSessionId=human:local 的僵尸岗——没有会话能退出它，也没有会话能接手。）',
        { detail: { reason: 'human-needs-target', postId: textOf(args.postId) || null } },
      ),
      operationId,
      wrote: false,
      zeroWrite: true,
    }
  }
  /* ── 2026-11-15（首批补修）：**保留身份也不能当被指派的目标**。
     上一版只拦了"人不给自己认领"，但 `--to human:local` 一样能写出
     `ownerSessionId='human:local'` 的僵尸岗（这次的洞是文档复核时用原语复现出来的）。
     判据放在这里、而不是只放在 CLI：CLI 只是入口之一，工具与别的插件都能调原语。 */
  if (isLocalActor(target)) {
    return {
      ...reject(
        CODES.AUTHORITY_DENIED,
        '不能把岗位认给保留身份 `human:local`（它代表"本机终端"，不是账本里的会话）：请给一条真实会话 id。',
        { detail: { reason: 'target-is-reserved-identity', postId: textOf(args.postId) || null } },
      ),
      operationId,
      wrote: false,
      zeroWrite: true,
    }
  }

  return transact(stateDir, {
    type: 'claim',
    operationId,
    correlationId: textOf(args.correlationId) || null,
    kind: textOf(args.kind) || 'work',
    args: { postId, name, project, target, actor, expectedRevision, localMaintenance, ...(verifiedCodexThreadId && { verifiedCodexThreadId }) },
    actorSessionId: actor,
    securityEnabled: args.securityEnabled !== false,
    plan(book) {
      const at = nowIso()
      const found = resolvePost(book, { postId, name, project })
      if (!found.post) return reject(found.code, found.reason || '岗位不存在', { detail: { reason: 'not-found' } })
      if (found.code) return reject(found.code, found.reason || '岗位已终结', { postId: found.post.postId, detail: { reason: 'terminated' } })
      const post = found.post
      if (expectedRevision !== null && post.revision !== expectedRevision) {
        return reject(CODES.REVISION_CONFLICT, `岗位 ${post.postId} 的 revision 已变成 ${post.revision}（你按 ${expectedRevision} 提交）`, {
          postId: post.postId,
          revision: post.revision,
        })
      }

      const authority = authorityOf(book, actor)
      if (verifiedCodexThreadId && (!authority?.human || !['project', 'domain'].includes(post.layer) || localMaintenance ||
          expectedRevision === null || target !== `codex-${verifiedCodexThreadId}`)) {
        return reject(CODES.AUTHORITY_DENIED, 'Codex 聊天只能由宿主用户在指定的空缺项目岗位登记。')
      }
      // 代认领：按动作判定（`authority.js` 的权限表）。收紧的那一格是**体系主岗**——
      // 项目主与体系主的"覆盖项目"都不能用来给人分配体系主权限，只有本机维护能。
      if (target !== actor && !canManage(authority, post, POST_ACTIONS.CLAIM_DELEGATE, { actor })) {
        return reject(
          CODES.AUTHORITY_DENIED,
          `代认领 ${post.postId}（${LAYER_WORD[post.layer] ?? post.layer}层）不在你的权限范围内：` +
            (post.layer === 'system'
              ? '体系主岗只能由本机维护入口（`post-owner recover-system-post`）指派。'
              : '需要体系主、或该岗位所在项目的项目主。'),
          { postId: post.postId, detail: { reason: 'authority', target, targetLayer: post.layer } },
        )
      }
      // ── 2026-11-15（首批）：**体系主岗只有两条路**，其余一律拒绝。
      //
      // 旧实现有三条放行路径，其中两条在 B2 里被判定为洞：
      //   ② `createdBy === actor` —— 无条件：开岗的人以后可以**随时回来夺回**自己开过的体系主岗，
      //      包括它在别人手里一轮之后（那时它已不是"建制"，而是"既有空岗"）；
      //   ③ `noStaffedAnywhere` —— **不看 `bootstrappedAt`**：只要此刻体系里恰好一个在岗岗位都没有
      //      （例如全部离岗），任何会话都能直接自领体系主岗，一步拿到全局权限。
      //
      // 现在按用户裁定拆成互斥的三条：
      //   ① 首次建制：这个岗**从来没有过首任**（`history` 为空）且发起者就是开这个岗的人。
      //      这是"空账本 → 开岗 → 认领"那条正常路径；`bootstrappedAt` 在这条路上早就被写上了，
      //      所以**不能**拿 `!bootstrappedAt` 当判据（那会把首次认领一起卡死）。
      //   ② 既有空缺体系主岗：只能由**本机维护入口**代认领（`human:local` + `localMaintenance`），
      //      并且必须带预期版本 —— 这是 B2 的"专用本机恢复"，与首次建制分开判定。
      //   ③ 其余情形一律拒绝，并指路到 ②。
      if (post.layer === 'system' || localMaintenance) {
        const delegated = target !== actor
        const everStaffed = Array.isArray(post.history) && post.history.some((step) => step && (textOf(step.sessionId) || textOf(step.from) || textOf(step.to)))
        const fromLocalMaintenance = delegated && authority && authority.human === true
        /* ── 2026-11-15（首批补修）：**`localMaintenance` 只办"既有空缺体系主岗"这一件事**。
           上一版把这段判定只挂在"目标是体系主岗"上，于是恢复 CLI 被指向一个**普通空岗**时，
           请求会落进普通代认领那条路照常成功 —— 本机维护标记就成了一枚可以到处用的徽章。
           现在把形状钉死：带这个标记的请求，目标必须同时是
             · 体系主岗（`layer === 'system'`）
             · **既有**（有过首任：`history` 非空——还没人担任过的是"首次建制"，不走恢复）
             · 当前空缺（`ownerSessionId` 为空）
             · 未终结（走过 resolvePost 已保证，这里再显式说一遍）
           任何一条不成立都拒绝，且拒绝路径零写盘。 */
        if (localMaintenance) {
          const shapeProblem = post.layer !== 'system'
            ? '目标不是体系主岗（本机维护恢复只办既有空缺体系主岗；普通岗的代认领走 `claim --to <会话>`）'
            : textOf(post.ownerSessionId)
              ? `目标还有负责人（${post.ownerSessionId}）⇒ 不是"空缺"，不能走恢复`
              : !everStaffed && post.meta?.builtinSystem !== true
                ? '目标从未有过首任 ⇒ 属于"首次建制"，由开岗者在 `/claim` 里完成，不走本机恢复'
                : null
          if (shapeProblem) {
            return reject(CODES.AUTHORITY_DENIED, `本机维护恢复 ${post.postId}：${shapeProblem}`, {
              postId: post.postId,
              detail: { reason: 'local-recover-shape', layer: post.layer, everStaffed, occupied: Boolean(textOf(post.ownerSessionId)) },
            })
          }
        }
        if (fromLocalMaintenance) {
          // ② 本机维护：`localMaintenance` 是这条路径的口令，预期版本是硬条件
          // （岗位在"人看图 → 敲参数"之间可能已经变了）。
          if (!localMaintenance) {
            return reject(
              CODES.AUTHORITY_DENIED,
              `体系主岗 ${post.postId} 的指派只办"本机维护恢复"这一种请求（缺 localMaintenance 标记）：` +
                '请在终端用 `post-owner recover-system-post --post … --to … --expected-revision …`。',
              { postId: post.postId, detail: { reason: 'local-recover-flag-required' } },
            )
          }
          if (expectedRevision === null) {
            return reject(CODES.REVISION_CONFLICT, `恢复既有空缺体系主岗 ${post.postId} 必须带预期版本（--expected-revision ${post.revision}）`, {
              postId: post.postId,
              revision: post.revision,
              detail: { reason: 'local-recover-needs-revision' },
            })
          }
          if (post.revision !== expectedRevision) {
            return reject(CODES.REVISION_CONFLICT, `岗位 ${post.postId} 的 revision 是 ${post.revision}（你按 ${expectedRevision} 提交），拒绝恢复`, {
              postId: post.postId,
              revision: post.revision,
            })
          }
        } else {
          const firstBootstrap = target === actor && !everStaffed && textOf(post.createdBy) === actor
          if (!firstBootstrap) {
            return reject(
              CODES.AUTHORITY_DENIED,
              `体系主岗 ${post.postId} 不许由普通会话认领（它会给全局权限）。` +
                (everStaffed
                  ? '它以前有人担任过 ⇒ 属于"既有空缺体系主岗"，只能由本机维护入口恢复：' +
                    '`post-owner recover-system-post --post <项目>:system --to <会话> --expected-revision <版本>`。'
                  : '只有**开这个岗的人、在它还没有首任时**能完成首次认领；' +
                    '若它已被人担任过一轮，请走本机维护入口恢复。'),
              { postId: post.postId, detail: { reason: 'system-claim-denied', createdBy: post.createdBy ?? null, everStaffed } },
            )
          }
        }
      }
      if (textOf(post.ownerSessionId)) {
        return reject(
          CODES.POST_ALREADY_OCCUPIED,
          `岗位 ${post.postId} 现在有负责人（${post.ownerSessionId}），要换人请走 handoff`,
          { postId: post.postId, revision: post.revision, detail: { reason: 'occupied', owner: post.ownerSessionId } },
        )
      }
      const pending = post.pendingHandoff
      if (pending && !isExpired(pending, at)) {
        return reject(CODES.HANDOFF_PENDING, `岗位 ${post.postId} 有一个进行中的交接（目标 ${pending.to}，到 ${pending.expiresAt || '未定'}），先撤回或等它结束`, {
          postId: post.postId,
          detail: { reason: 'handoff-pending', to: pending.to },
        })
      }
      const other = heldPostOf(book, target)
      if (other.post) {
        return reject(
          CODES.SESSION_ALREADY_ASSIGNED,
          `会话 ${target} 已经占着岗位 ${other.post.postId}；一个会话最多占一个岗位（公理二），先 release 它`,
          { postId: other.post.postId, revision: other.post.revision, detail: { reason: 'session-busy', heldPostId: other.post.postId } },
        )
      }

      const prevRevision = post.revision
      post.ownerSessionId = target
      post.since = at
      post.by = actor
      post.revision = prevRevision + 1
      post.lastOperationId = operationId
      const clearedPending = pending ? true : false
      if (pending) post.pendingHandoff = null // 过期窗口顺手清掉（同一次写盘里）
      post.history = Array.isArray(post.history) ? post.history : []
      post.history.push({ sessionId: target, from: null, to: target, reason: 'claim', operationId, at })
      if (verifiedCodexThreadId) post.meta = { ...post.meta, codexRelay: { threadId: verifiedCodexThreadId, operationId } }

      return {
        ok: true,
        receipt: {
          ok: true,
          code: null,
          message: `会话 ${target} 已认领岗位 ${post.postId}（${post.name}）`,
          operationId,
          postId: post.postId,
          revision: post.revision,
          detail: { name: post.name, project: post.project, layer: post.layer, state: postState(post), previousOwner: null, newOwner: target, clearedExpiredHandoff: clearedPending },
        },
        event: {
          postId: post.postId,
          postName: post.name,
          actorSessionId: actor,
          asAuthority: authority ? authority.layer : null,
          previousOwner: null,
          newOwner: target,
          ts: at,
          prevRevision,
          newRevision: post.revision,
          result: 'ok',
          reason: null,
        },
      }
    },
  })
}

// ---------------------------------------------------------------- 3. handoff 交接

/**
 * 交接：同一把锁里「旧的放 + 新的上」，岗位状态（三态）不变。
 *
 * 前置（SPEC §2.4）：岗位存在且未终结；目标会话当前无岗；
 *   · 有 `pendingHandoff` ⇒ 目标必须一致、且未过期（`HANDOFF_EXPIRED`）；
 *   · 授权 ⇒ 调用者是现任负责人（自己交接给自己挑的人）**或**有覆盖该岗位的 authority（代交接）。
 * 后置：换人、`history` 加一条、`pendingHandoff` 清空。
 */
export function handoffPost(stateDir, args = {}) {
  const actor = textOf(args.actorSessionId)
  const operationId = textOf(args.operationId) || newOperationId()
  const to = textOf(args.toSessionId)
  const postId = textOf(args.postId)
  const name = textOf(args.name)
  const project = textOf(args.project)
  const expectedRevision = numberOrNull(args.expectedRevision)
  // 预期现任：与 `expectedRevision` 是两把锁，**两个都合法才放行**（见 plan）。
  const expectedOwner = textOf(args.expectedOwnerSessionId) || null
  const reason = textOf(args.reason) || 'handoff'

  if (!actor) {
    return { ...reject(CODES.AUTHORITY_DENIED, '拿不到调用者身份（宿主没注入 exec.agent.id），拒绝交接', { detail: { reason: 'no-actor' } }), operationId, wrote: false, zeroWrite: true }
  }
  if (!to) {
    return { ...reject(CODES.HANDOFF_PENDING, '没有交接目标（toSessionId），拒绝交接', { detail: { reason: 'invalid-args' } }), operationId, wrote: false, zeroWrite: true }
  }

  return transact(stateDir, {
    type: 'handoff',
    operationId,
    correlationId: textOf(args.correlationId) || null,
    kind: textOf(args.kind) || 'work',
    args: { postId, name, project, to, actor, expectedRevision, expectedOwner, reason },
    actorSessionId: actor,
    securityEnabled: args.securityEnabled !== false,
    plan(book) {
      const at = nowIso()
      const found = resolvePost(book, { postId, name, project })
      if (!found.post) return reject(found.code, found.reason || '岗位不存在', { detail: { reason: 'not-found' } })
      if (found.code) return reject(found.code, found.reason || '岗位已终结', { postId: found.post.postId, detail: { reason: 'terminated' } })
      const post = found.post
      if (expectedRevision !== null && post.revision !== expectedRevision) {
        return reject(CODES.REVISION_CONFLICT, `岗位 ${post.postId} 的 revision 已变成 ${post.revision}（你按 ${expectedRevision} 提交）`, {
          postId: post.postId,
          revision: post.revision,
        })
      }
      const currentOwner = textOf(post.ownerSessionId) || null
      if (!currentOwner) {
        return reject(CODES.POST_VACANT, `岗位 ${post.postId} 现在**是空岗**，没有可交接的人（空岗请用 claim）`, {
          postId: post.postId,
          detail: { reason: 'post-vacant' },
        })
      }
      if (currentOwner === to) {
        return reject(CODES.SESSION_ALREADY_ASSIGNED, `目标会话 ${to} 已经是 ${post.postId} 的负责人，无需交接`, { postId: post.postId, detail: { reason: 'same-owner' } })
      }
      // 预期现任（2026-11-15）：换任最危险的形状是"我看到的还是 A，实际已经是 B"。
      // 单靠 revision 也能挡住，但版本冲突说不清"你看到的那个任职已经结束了"，
      // 所以两者各写一条回执；两个都给时**都要对**。
      if (expectedOwner !== null && expectedOwner !== currentOwner) {
        return reject(
          CODES.STALE_HOLDER,
          `岗位 ${post.postId} 的现任已经不是 ${expectedOwner}（现在是 ${currentOwner}）⇒ 你手上的换任请求基于一段已经结束的任职，拒绝执行`,
          { postId: post.postId, revision: post.revision, detail: { reason: 'stale-holder', expectedOwner, currentOwner } },
        )
      }

      const pending = post.pendingHandoff
      if (pending) {
        if (isExpired(pending, at)) {
          return reject(CODES.HANDOFF_EXPIRED, `岗位 ${post.postId} 的交接窗口已在 ${pending.expiresAt || '未知时间'} 过期（要重来请重新发起）`, {
            postId: post.postId,
            detail: { reason: 'window-expired', expiredAt: pending.expiresAt },
          })
        }
        if (textOf(pending.to) !== to) {
          return reject(CODES.HANDOFF_PENDING, `岗位 ${post.postId} 有一个进行中的交接，目标是 ${pending.to}（不是 ${to}）；先撤回再换目标`, {
            postId: post.postId,
            detail: { reason: 'window-target-mismatch', pendingTo: pending.to },
          })
        }
        // ── F5（2026-11-06）：**窗口绑在打开时的 revision 上**，换人前必须校验它没被顶掉。
        // 旧实现只比对目标会话和过期时间——于是"打开窗口 → 中间有人写过账本（认领/退役/别的交接）
        // → 拿旧窗换人"这条路是通的：门早就不是原来那扇门了，拿着旧钥匙照样能进。
        // `withdrawHandoff` 一直有这个校验（见本文件 `pending.revision !== post.revision - 1`），
        // 换人这条路却漏了——同一份数据两处口径不一致，这才是真正的问题。
        // 判据与撤回**逐字相同**：窗口打开时把 `revision` 记成当时的版本，打开这一步自己又 +1，
        // 所以"窗口仍是当前生效的那个"等价于 `pending.revision === post.revision - 1`。
        // `revision === null` 是历史窗口（旧版本写的，没有这个字段）——那种不做 revision 判定，
        // 靠过期时间兜底，保持向后兼容（不能因为老窗口就全拒）。
        if (pending.revision !== null && pending.revision !== post.revision - 1) {
          return reject(
            CODES.HANDOFF_EXPIRED,
            `岗位 ${post.postId} 在交接窗口打开后又被改过（窗口绑定 revision=${pending.revision}，当前 ${post.revision}）⇒ 旧窗已失效，拒绝换人；请重新发起交接`,
            {
              postId: post.postId,
              revision: post.revision,
              detail: { reason: 'window-superseded', windowRevision: pending.revision, currentRevision: post.revision },
            },
          )
        }
      }

      const authority = authorityOf(book, actor)
      // 「本人」只在普通岗/项目主岗成立。**体系主岗的换任没有"本人"这条捷径**：
      // B2 表写的是"体系主岗换任由有权用户发起"——在任的体系主自己挑继任，也是换任体系主岗，
      // 同样归本机维护（否则"我随时可以把全局权限交给谁"就变成会话能做的事）。
      const bySelf = actor === currentOwner && post.layer !== 'system'
      // 按动作判定：**体系主岗换任只有本机维护能做**（B2 表第 2 行"体系主岗换任由有权用户发起"）。
      // 旧实现用 `coversPost`，于是"项目主的覆盖项目"也能把体系主岗换给任何人。
      if (!bySelf && !canManage(authority, post, POST_ACTIONS.HANDOFF, { actor })) {
        return reject(
          CODES.AUTHORITY_DENIED,
          post.layer === 'system'
            ? `体系主岗 ${post.postId} 的换任只能由本机维护入口发起（\`post-owner recover-system-post\` 只办"空缺→有人"；在任体系主岗换人目前没有可执行入口）：会话没有换任体系主岗的权限。`
            : `你既不是 ${post.postId} 的现任负责人，也没有换任它的权限（体系主 / 同项目 project），拒绝交接`,
          { postId: post.postId, detail: { reason: 'authority', currentOwner, targetLayer: post.layer } },
        )
      }
      const other = heldPostOf(book, to)
      if (other.post) {
        return reject(CODES.SESSION_ALREADY_ASSIGNED, `目标会话 ${to} 已经占着岗位 ${other.post.postId}；一个会话最多占一个岗位（公理二）`, {
          postId: other.post.postId,
          revision: other.post.revision,
          detail: { reason: 'session-busy', heldPostId: other.post.postId },
        })
      }

      const prevRevision = post.revision
      post.ownerSessionId = to
      post.since = at
      post.by = actor
      post.revision = prevRevision + 1
      post.lastOperationId = operationId
      post.pendingHandoff = null
      post.history = Array.isArray(post.history) ? post.history : []
      post.history.push({ sessionId: to, from: currentOwner, to, reason, operationId, at })

      return {
        ok: true,
        receipt: {
          ok: true,
          code: null,
          message: `岗位 ${post.postId}（${post.name}）已从 ${currentOwner} 交接给 ${to}`,
          operationId,
          postId: post.postId,
          revision: post.revision,
          detail: {
            name: post.name,
            project: post.project,
            layer: post.layer,
            state: postState(post),
            previousOwner: currentOwner,
            newOwner: to,
            viaPendingHandoff: Boolean(pending),
          },
        },
        event: {
          postId: post.postId,
          postName: post.name,
          actorSessionId: actor,
          asAuthority: authority ? authority.layer : null,
          previousOwner: currentOwner,
          newOwner: to,
          ts: at,
          prevRevision,
          newRevision: post.revision,
          result: 'ok',
          reason,
        },
      }
    },
  })
}

// ---------------------------------------------------------------- 4. release 退出任职

/**
 * 退出任职：交出那个岗，岗位留成空岗（`/exit` 的原语面）。
 *
 * - 不传 `postId` ⇒ 退出**调用者当前持有的**那个岗（`/exit` 裸命令，零业务参数）。
 * - 传 `postId` ⇒ 代退出（按 `canManage()` 的 `release` 一格：体系主三层、项目主本项目普通岗、
 *   在岗者自己的岗）；无权限 ⇒ `AUTHORITY_DENIED`。
 *
 * **2026-11-15（首批）补的两把锁**（B2 §最小迁移顺序第 1 条）：
 *   · `expectedOwnerSessionId`：你按"当时那个人"提交，现任变了就 `STALE_HOLDER`；
 *   · `expectedRevision`：你按"当时那一版"提交，版本变了就 `REVISION_CONFLICT`。
 * 两个都可给、都给时都要对。它们进 `args` ⇒ 进载荷指纹 ⇒ 同一 `operationId` 换载荷会被
 * `OPERATION_DUPLICATED` 拒绝，而不是被当成"同一件事重试"。
 *
 * 无岗时**如实报告没有变更**（`changed:false`）：这不是错误，也不写盘。
 */
export function releasePost(stateDir, args = {}) {
  const actor = textOf(args.actorSessionId)
  const operationId = textOf(args.operationId) || newOperationId()
  const postId = textOf(args.postId)
  const expectedOwner = textOf(args.expectedOwnerSessionId) || null
  const expectedRevision = numberOrNull(args.expectedRevision)
  const recoveryReason = textOf(args.recoveryReason)

  if (!actor) {
    return { ...reject(CODES.AUTHORITY_DENIED, '拿不到调用者身份（宿主没注入 exec.agent.id），拒绝退出', { detail: { reason: 'no-actor' } }), operationId, wrote: false, zeroWrite: true }
  }

  return transact(stateDir, {
    type: 'release',
    operationId,
    correlationId: textOf(args.correlationId) || null,
    kind: textOf(args.kind) || 'work',
    args: { actor, postId, expectedOwner, expectedRevision, ...(recoveryReason ? { recoveryReason } : {}) },
    actorSessionId: actor,
    securityEnabled: args.securityEnabled !== false,
    plan(book) {
      const at = nowIso()
      const authority = authorityOf(book, actor)
      let post = null
      if (postId) {
        const found = resolvePost(book, { postId })
        if (!found.post) return reject(found.code, found.reason || '岗位不存在', { detail: { reason: 'not-found' } })
        if (found.code) return reject(found.code, found.reason || '岗位已终结', { postId: found.post.postId, detail: { reason: 'terminated' } })
        post = found.post
      } else {
        const held = heldPostOf(book, actor)
        if (!held.post) {
          // 无岗＝没有任职变更。**不写盘、不报错**（用户裁定："普通会话无岗时如实报告无变更"）。
          // `noop:true` 让 `transact()` 既不写账本也不留幂等记录 —— 重放同一次请求仍回这句话。
          return {
            ok: true,
            noop: true,
            receipt: {
              ok: true,
              code: null,
              message: '你当前没有任职（无岗），没有发生变更。',
              operationId,
              detail: { reason: 'no-post-held', changed: false, previousOwner: null, newOwner: null },
            },
          }
        }
        post = held.post
      }
      if (recoveryReason && (!isLocalActor(actor) || post.layer !== 'system' || !postId || !expectedOwner || expectedRevision === null)) {
        return reject(CODES.AUTHORITY_DENIED, '应急退出需要本机维护身份、体系主岗、预期现任和预期版本')
      }
      const currentOwner = textOf(post.ownerSessionId) || null
      if (!currentOwner) {
        return reject(CODES.POST_VACANT, `岗位 ${post.postId} 当前是空岗（没有负责人），没有可退出的人`, {
          postId: post.postId,
          detail: { reason: 'post-vacant' },
        })
      }
      // 两把锁：预期现任 → 预期版本（顺序固定，回执才说得清是哪一把没过）。
      if (expectedOwner !== null && expectedOwner !== currentOwner) {
        return reject(
          CODES.STALE_HOLDER,
          `岗位 ${post.postId} 的现任已经不是 ${expectedOwner}（现在是 ${currentOwner}）⇒ 你手上的退出请求基于一段已经结束的任职，拒绝执行`,
          { postId: post.postId, revision: post.revision, detail: { reason: 'stale-holder', expectedOwner, currentOwner } },
        )
      }
      if (expectedRevision !== null && post.revision !== expectedRevision) {
        return reject(CODES.REVISION_CONFLICT, `岗位 ${post.postId} 的 revision 已变成 ${post.revision}（你按 ${expectedRevision} 提交）`, {
          postId: post.postId,
          revision: post.revision,
        })
      }
      // 按动作判定（`authority.js` 的 release 一格）。
      const bySelf = actor === currentOwner
      if (!bySelf && !canManage(authority, post, POST_ACTIONS.RELEASE, { actor })) {
        return reject(
          CODES.AUTHORITY_DENIED,
          `你既不是 ${post.postId} 的现任负责人，也没有代退出它的权限` +
            (post.layer === 'system' ? '（体系主岗只有体系主本人或本机维护能代退出）' : '（体系主 / 同项目项目主）'),
          { postId: post.postId, detail: { reason: 'authority', currentOwner, targetLayer: post.layer } },
        )
      }

      // ── 2026-11-16（收尾）：**代退出必须带预期版本**（`expectedRevision`），不能只给负责人 id。
      // 为什么：同一个会话可以离岗再上岗，两段任职的 `ownerSessionId` **完全相同**，能把它们分开的只有
      // `revision`。只给 id 的旧请求在"重新上岗"之后会命中现任、顺手退掉**新**那段任职——这正是要防的事。
      // 命令层、工具层、CLI 都在接单时把版本绑好；这里兜住"有人绕过入口直接调原语"。
      // 自己退自己（`currentOwner === actor`）不要求：那是"我现在的岗"，由调用方按自己读到的现状提交。
      if (postId && currentOwner !== actor && expectedRevision === null) {
        return reject(
          CODES.REVISION_CONFLICT,
          `代退出 ${post.postId} 必须带预期版本（expectedRevision）：只给负责人 id 不够——同一会话离岗再上岗时 id 相同，只有版本能区分两段任职`,
          { postId: post.postId, revision: post.revision, detail: { reason: 'missing-expected-revision' } },
        )
      }

      const prevOwner = currentOwner
      const prevRevision = post.revision
      post.ownerSessionId = null
      post.since = null
      post.by = null
      post.pendingHandoff = null
      post.revision = prevRevision + 1
      post.lastOperationId = operationId
      post.history = Array.isArray(post.history) ? post.history : []
      post.history.push({ sessionId: prevOwner, from: prevOwner, to: null, reason: 'release', operationId, at,
        ...(recoveryReason ? { note: recoveryReason } : {}) })

      return {
        ok: true,
        receipt: {
          ok: true,
          code: null,
          // 用户裁定的回执口径：说清"退出了哪个岗、岗位现在空缺、会话还能继续用"。
          message: `${prevOwner} 已退出岗位 ${post.postId}（${post.name}）——岗位现为空缺；会话仍然可用，只是不再持有这个岗。`,
          operationId,
          postId: post.postId,
          revision: post.revision,
          detail: {
            name: post.name,
            project: post.project,
            layer: post.layer,
            state: postState(post),
            previousOwner: prevOwner,
            newOwner: null,
            changed: true,
            releasedBy: bySelf ? 'self' : 'delegate',
          },
        },
        event: {
          postId: post.postId,
          postName: post.name,
          actorSessionId: actor,
          asAuthority: authority ? authority.layer : null,
          previousOwner: prevOwner,
          newOwner: null,
          ts: at,
          prevRevision,
          newRevision: post.revision,
          result: 'ok',
          reason: recoveryReason || null,
        },
      }
    },
  })
}

// ---------------------------------------------------------------- 5. terminate 终结

/**
 * 终结：空岗 → 墓碑（`name` 退出活跃集合，`postId` 永不复用）。
 *
 * 前置（SPEC §2.4）：**岗位必须为空**；有覆盖该项目的 authority（`system` / 同项目 `project`）。
 * 后置：`terminatedAt/By/terminateNote` 落盘；岗位仍留在账本里当墓碑（历史不许删）。
 */
export function terminatePost(stateDir, args = {}) {
  const actor = textOf(args.actorSessionId)
  const operationId = textOf(args.operationId) || newOperationId()
  const postId = textOf(args.postId)
  const name = textOf(args.name)
  const project = textOf(args.project)
  const note = typeof args.note === 'string' ? args.note : ''
  const expectedRevision = numberOrNull(args.expectedRevision)

  if (!actor) {
    return { ...reject(CODES.AUTHORITY_DENIED, '拿不到调用者身份（宿主没注入 exec.agent.id），拒绝终结', { detail: { reason: 'no-actor' } }), operationId, wrote: false, zeroWrite: true }
  }

  return transact(stateDir, {
    type: 'terminate',
    operationId,
    correlationId: textOf(args.correlationId) || null,
    kind: textOf(args.kind) || 'work',
    args: { postId, name, project, actor, note, expectedRevision },
    actorSessionId: actor,
    securityEnabled: args.securityEnabled !== false,
    plan(book) {
      const at = nowIso()
      const found = resolvePost(book, { postId, name, project })
      if (!found.post) return reject(found.code, found.reason || '岗位不存在', { detail: { reason: 'not-found' } })
      if (found.code === CODES.POST_TERMINATED) {
        return reject(CODES.POST_TERMINATED, `岗位 ${found.post.postId} 已经终结过（墓碑在账本里，postId 不会复用）`, {
          postId: found.post.postId,
          revision: found.post.revision,
        })
      }
      const post = found.post
      if (expectedRevision !== null && post.revision !== expectedRevision) {
        return reject(CODES.REVISION_CONFLICT, `岗位 ${post.postId} 的 revision 已变成 ${post.revision}（你按 ${expectedRevision} 提交）`, {
          postId: post.postId,
          revision: post.revision,
        })
      }
      // ── F8（2026-11-06）：**体系主岗一律不许终结**（没有开关、没有例外）。
      // 原来的洞（无需误操作、两步正常操作即可、且**不可恢复**）：
      //   体系主 `release` 自己的岗 ⇒ 岗位变空岗（这一步完全合法）⇒
      //   任一「项目主」凭 `coversProject` 就能把它 `terminate` 成墓碑 ⇒
      //   墓碑不可复活（postId 不复用）、`bootstrappedAt` 又没有任何重置路径 ⇒
      //   **体系永久失去顶层治理**，而 `doctor` 七项自检全绿。
      //
      // 为什么连"显式确认开关"都不给：任何能从命令行走的开关都会被脚本化，
      // 它立刻退化成"运维一句话就能清空顶层治理"。真正需要的恢复不是**终结**，而是
      // `recovery.resetBootstrap()`（清自举闸 → 重开一个新岗，全程留审计、不毁历史）。
      // 所以这里闭门，并在文案里指路到那条受控恢复。
      if (post.layer === 'system') {
        return reject(
          CODES.AUTHORITY_DENIED,
          `体系主岗 ${post.postId}（${post.name}）是顶层治理的唯一来源，**不许终结**：` +
            '墓碑不可复活、自举只此一次 ⇒ 终结它等于让体系永久失去顶层治理。' +
            '现任可自行退出。现任会话已不可用时，由本机维护先走 release-stale-system-post，再走 recover-system-post。',
          { postId: post.postId, detail: { reason: 'system-protected', layer: post.layer } },
        )
      }
      if (post.meta?.projectMain === true) {
        return reject(CODES.AUTHORITY_DENIED, `项目「${post.project}」的主岗与项目一同保留。可以交接或退出任职。`, {
          postId: post.postId, detail: { reason: 'project-main-protected' },
        })
      }
      const authority = authorityOf(book, actor)
      // 按动作判定（`authority.js` 的 terminate 一格）：体系主可管普通岗与项目主岗；
      // 项目主只可管**本项目普通岗**（不能终结项目主岗 —— 那是"清掉一层治理"，归体系主/用户）。
      if (!canManage(authority, post, POST_ACTIONS.TERMINATE, { actor })) {
        return reject(
          CODES.AUTHORITY_DENIED,
          post.layer === 'project'
            ? `岗位 ${post.postId} 是项目主岗：终结它需要体系主权限或本机维护入口，项目主不能终结项目主岗`
            : `终结岗位需要覆盖项目 ${post.project} 的权限（体系主 / 本项目项目主）；岗位负责人不能终结岗位`,
          { postId: post.postId, detail: { reason: 'authority', actorLayer: authority?.layer ?? null, targetLayer: post.layer } },
        )
      }
      if (textOf(post.ownerSessionId)) {
        return reject(CODES.POST_ALREADY_OCCUPIED, `岗位 ${post.postId} 还有负责人（${post.ownerSessionId}）；终结前必须先 release 成空岗`, {
          postId: post.postId,
          revision: post.revision,
          detail: { reason: 'occupied', owner: post.ownerSessionId },
        })
      }

      const prevRevision = post.revision
      post.terminatedAt = at
      post.terminatedBy = actor
      post.terminateNote = note || null
      post.revision = prevRevision + 1
      post.lastOperationId = operationId
      post.history = Array.isArray(post.history) ? post.history : []
      post.history.push({ sessionId: null, from: null, to: null, reason: 'terminate', operationId, at })

      return {
        ok: true,
        receipt: {
          ok: true,
          code: null,
          message: `岗位 ${post.postId}（${post.name}）已终结：名字退出活跃集合，postId 永不复用，墓碑留在账本里`,
          operationId,
          postId: post.postId,
          revision: post.revision,
          detail: { name: post.name, project: post.project, layer: post.layer, state: postState(post), terminatedAt: at },
        },
        event: {
          postId: post.postId,
          postName: post.name,
          actorSessionId: actor,
          asAuthority: authority.layer,
          previousOwner: null,
          newOwner: null,
          ts: at,
          prevRevision,
          newRevision: post.revision,
          result: 'ok',
          reason: 'terminate',
        },
      }
    },
  })
}

// ---------------------------------------------------------------- 6. setDuty 维护职责

/**
 * 维护岗位职责（账本里的 `post.note`）。**不是换人，也不改任职**。
 *
 * 为什么要有这条：B1 D2 把"岗位职责与自主边界"的正式维护交给**有管理权限的主会话**，
 * 负责人只能提修订建议。开岗时写的 `note` 是这条职责的起点，但以后改它以前没有任何受控入口
 * ——只能靠"再开一个岗"或直接改文件，两条都是错的。
 *
 * 判定顺序（回执能说清是哪一条没过）：
 *   ① 岗位存在且未终结；
 *   ② 预期版本（**必填**）：职责是"我这轮读到的这段"，版本变了就说明有人先改过；
 *   ③ 有活动的交接窗口 ⇒ 拒绝：窗口绑在打开时的 revision 上，这时改职责会让窗口语义漂移；
 *   ④ 按动作授权（`authority.js` 的 `set-duty` 一格：体系主 / 同项目项目主 / 本机维护）。
 * 正文相同 ⇒ `changed:false`、不写盘（不是错误，也不制造一个空版本）。
 */
export function setDuty(stateDir, args = {}) {
  const actor = textOf(args.actorSessionId)
  const operationId = textOf(args.operationId) || newOperationId()
  const postId = textOf(args.postId)
  const name = textOf(args.name)
  const project = textOf(args.project)
  const note = typeof args.note === 'string' ? args.note : ''
  const expectedRevision = numberOrNull(args.expectedRevision)

  if (!actor) {
    return { ...reject(CODES.AUTHORITY_DENIED, '拿不到调用者身份（宿主没注入 exec.agent.id），拒绝修改职责', { detail: { reason: 'no-actor' } }), operationId, wrote: false, zeroWrite: true }
  }
  if (expectedRevision === null) {
    return {
      ...reject(CODES.REVISION_CONFLICT, '修改职责必须带预期版本（expectedRevision）：先 `board` 或 `/status` 看一眼版本再提交', {
        detail: { reason: 'missing-expected-revision' },
      }),
      operationId,
      wrote: false,
      zeroWrite: true,
    }
  }

  return transact(stateDir, {
    type: 'set-duty',
    operationId,
    correlationId: textOf(args.correlationId) || null,
    kind: textOf(args.kind) || 'work',
    args: { postId, name, project, note, actor, expectedRevision },
    actorSessionId: actor,
    securityEnabled: args.securityEnabled !== false,
    plan(book) {
      const at = nowIso()
      const found = resolvePost(book, { postId, name, project })
      if (!found.post) return reject(found.code, found.reason || '岗位不存在', { detail: { reason: 'not-found' } })
      if (found.code) return reject(found.code, found.reason || '岗位已终结', { postId: found.post.postId, detail: { reason: 'terminated' } })
      const post = found.post
      if (post.revision !== expectedRevision) {
        return reject(CODES.REVISION_CONFLICT, `岗位 ${post.postId} 的 revision 已变成 ${post.revision}（你按 ${expectedRevision} 提交）`, {
          postId: post.postId,
          revision: post.revision,
        })
      }
      const pending = post.pendingHandoff
      if (pending && !isExpired(pending, at)) {
        return reject(
          CODES.HANDOFF_PENDING,
          `岗位 ${post.postId} 有一个进行中的交接窗口（目标 ${pending.to}，到 ${pending.expiresAt || '未定'}）：窗口绑定当前版本，这时改职责会让窗口语义漂移 ⇒ 先撤回窗口或等它结束`,
          { postId: post.postId, revision: post.revision, detail: { reason: 'handoff-window-active', to: pending.to } },
        )
      }
      const authority = authorityOf(book, actor)
      if (!canManage(authority, post, POST_ACTIONS.SET_DUTY, { actor })) {
        return reject(
          CODES.AUTHORITY_DENIED,
          `改 ${post.postId}（${LAYER_WORD[post.layer] ?? post.layer}层）的职责不在你的权限范围内：` +
            '职责由有管理权限的主会话或本机维护入口更新。主会话可以维护本岗，普通岗位负责人只能提修订建议。',
          { postId: post.postId, detail: { reason: 'authority', targetLayer: post.layer, asAuthority: authority ? authority.layer : null } },
        )
      }
      const previousNote = typeof post.note === 'string' ? post.note : ''
      if (previousNote === note) {
        // 正文一模一样：不写盘、不涨版本，也不留一条"改了什么"的假事件。
        return {
          ok: true,
          noop: true,
          receipt: {
            ok: true,
            code: null,
            message: `岗位 ${post.postId} 的职责与提交内容相同，没有发生变更。`,
            operationId,
            postId: post.postId,
            revision: post.revision,
            detail: { changed: false, previousNote, note, layer: post.layer, project: post.project },
          },
        }
      }
      const prevRevision = post.revision
      post.note = note
      post.revision = prevRevision + 1
      post.lastOperationId = operationId
      post.dutyUpdatedAt = at
      post.dutyUpdatedBy = actor

      return {
        ok: true,
        receipt: {
          ok: true,
          code: null,
          message: `已更新岗位 ${post.postId}（${post.name}）的职责（版本 ${prevRevision} → ${post.revision}）`,
          operationId,
          postId: post.postId,
          revision: post.revision,
          detail: {
            name: post.name,
            project: post.project,
            layer: post.layer,
            changed: true,
            previousNote,
            note,
            dutyUpdatedAt: at,
            dutyUpdatedBy: actor,
          },
        },
        event: {
          postId: post.postId,
          postName: post.name,
          actorSessionId: actor,
          asAuthority: authority ? authority.layer : null,
          previousOwner: post.ownerSessionId || null,
          newOwner: post.ownerSessionId || null,
          ts: at,
          prevRevision,
          newRevision: post.revision,
          result: 'ok',
          reason: 'set-duty',
        },
      }
    },
  })
}

// ---------------------------------------------------------------- 交接窗口（T7 的底座）

/**
 * 开一个交接窗口（写进 `pendingHandoff`）。**它不是第六条原语**——它是 `handoff` 的前置状态：
 * SPEC §2.4 说 handoff 的前置是「新会话已回执、旧负责人已确认」，那两件事的**事实**就落在这里。
 * 只有 `system` 能发起（T8 撤回的口径同源）；窗口按 `revision` 绑定，写盘时校验。
 *
 * 这一步**会写盘**（窗口本身是事实），所以走同一个 `transact()`；真正的换人仍然只在 `handoff`.
 */
export function beginHandoff(stateDir, args = {}) {
  const actor = textOf(args.actorSessionId)
  const operationId = textOf(args.operationId) || newOperationId()
  const to = textOf(args.toSessionId)
  const postId = textOf(args.postId)
  const name = textOf(args.name)
  const project = textOf(args.project)
  const ttlMs = Number.isFinite(Number(args.ttlMs)) && Number(args.ttlMs) > 0 ? Number(args.ttlMs) : 24 * 60 * 60 * 1000

  if (!actor) {
    return { ...reject(CODES.AUTHORITY_DENIED, '拿不到调用者身份，拒绝发起交接', { detail: { reason: 'no-actor' } }), operationId, wrote: false, zeroWrite: true }
  }
  if (!to) {
    return { ...reject(CODES.HANDOFF_PENDING, '没有交接目标（toSessionId）', { detail: { reason: 'invalid-args' } }), operationId, wrote: false, zeroWrite: true }
  }

  return transact(stateDir, {
    type: 'handoff-begin',
    operationId,
    correlationId: textOf(args.correlationId) || null,
    kind: textOf(args.kind) || 'work',
    args: { postId, name, project, to, actor, ttlMs },
    actorSessionId: actor,
    securityEnabled: args.securityEnabled !== false,
    plan(book) {
      const at = nowIso()
      const found = resolvePost(book, { postId, name, project })
      if (!found.post) return reject(found.code, found.reason || '岗位不存在', { detail: { reason: 'not-found' } })
      if (found.code) return reject(found.code, found.reason || '岗位已终结', { postId: found.post.postId })
      const post = found.post
      const currentOwner = textOf(post.ownerSessionId) || null
      if (!currentOwner) {
        return reject(CODES.POST_VACANT, `岗位 ${post.postId} 是空岗，没有可交接的人`, { postId: post.postId, detail: { reason: 'post-vacant' } })
      }
      if (currentOwner === to) {
        return reject(CODES.SESSION_ALREADY_ASSIGNED, `目标会话 ${to} 已经是该岗位负责人`, { postId: post.postId, detail: { reason: 'same-owner' } })
      }
      // ── 2026-11-08（用户口径）：**接任会话必须是干净的**，fail fast 在开窗口这一层就拒。
      //
      // 为什么交接要求目标无岗：交接传递的是**岗位及其之上的工作状态**，"接住这个岗位"这件事
      // 只有在一个还没被别的岗位占住的会话上才成立。目标已经占着别的岗时，它再接手就成了
      // 一个会话两个岗（公理二），或者意味着"把 A 岗的职责嫁接到 B 岗的会话上"——
      // 两种结果都会让"这个会话现在在干什么"变得说不清。新建会话再交接正是出于这条。
      //
      // `handoffPost` 里一直有这条检查（换人时拒 `session-busy`），但 `beginHandoff` 没有：
      // 于是窗口能开、卡会投给那个会话并唤醒它、界面显示"交接进行中"，
      // 直到最后 swap 才报失败 —— 用户 2026-11-08 明确说这会造成交接混乱。
      // 同一份数据两处口径不一致，就是漏洞本身；这里补上，判据与 handoffPost **逐字相同**。
      const busyTarget = heldPostOf(book, to)
      if (busyTarget.post) {
        return reject(
          CODES.SESSION_ALREADY_ASSIGNED,
          `目标会话 ${to} 已经占着岗位 ${busyTarget.post.postId}；交接要求接任会话**没有岗位**（交接传递的是岗位本身），请新建一条会话再接`,
          {
            postId: post.postId,
            revision: busyTarget.post.revision,
            detail: { reason: 'session-busy', heldPostId: busyTarget.post.postId },
          },
        )
      }
      const authority = authorityOf(book, actor)
      // 窗口不是第六条原语，但它是换任的前置状态 —— 能换任的人才能开窗，否则等于
      // 用"开个窗"绕过 handoff 的按动作判定。
      if (!canManage(authority, post, POST_ACTIONS.HANDOFF, { actor })) {
        return reject(CODES.AUTHORITY_DENIED, '发起交接窗口需要该岗位的换任权限（体系主 / 本项目项目主 / 现任本人）', {
          postId: post.postId,
          detail: { reason: 'authority', targetLayer: post.layer },
        })
      }
      if (post.pendingHandoff && !isExpired(post.pendingHandoff, at)) {
        return reject(CODES.HANDOFF_PENDING, `已经有一个进行中的交接（目标 ${post.pendingHandoff.to}），先撤回它`, {
          postId: post.postId,
          detail: { reason: 'already-pending', to: post.pendingHandoff.to },
        })
      }
      const prevRevision = post.revision
      post.pendingHandoff = {
        to,
        by: actor,
        startedAt: at,
        expiresAt: new Date(Date.parse(at) + ttlMs).toISOString(),
        // T8：窗口绑定在打开时的版本 + 流程号上（撤回时用它判"还是不是同一个窗"）
        revision: prevRevision,
        flowId: textOf(args.flowId) || null,
      }
      post.revision = prevRevision + 1
      post.lastOperationId = operationId

      return {
        ok: true,
        receipt: {
          ok: true,
          code: null,
          message: `已为岗位 ${post.postId} 打开交接窗口：目标 ${to}，到 ${post.pendingHandoff.expiresAt}`,
          operationId,
          postId: post.postId,
          revision: post.revision,
          detail: { pendingHandoff: post.pendingHandoff, revisionAtOpen: prevRevision + 1 },
        },
        event: {
          postId: post.postId,
          postName: post.name,
          actorSessionId: actor,
          asAuthority: authority.layer,
          previousOwner: currentOwner,
          newOwner: to,
          ts: at,
          prevRevision,
          newRevision: post.revision,
          result: 'ok',
          reason: 'handoff-begin',
        },
      }
    },
  })
}

// ---------------------------------------------------------------- 交接撤回（T8）

/**
 * 撤回一个进行中的交接窗口（T8）。
 *
 * 前置（SPEC §5 T8）：**仅 `system` 能发起**；窗口存在且**仍在同一个 revision 上**（用 revision 判窗：
 * 打开窗口之后只要有人写过账本，这个窗就"关掉了"，不许拿旧窗撤回）；**原因必填**。
 * 后置：`pendingHandoff=null`、revision +1、历任链留一条 `handoff-withdrawn`、特权留痕。
 * 通知新会话是**提交之后**的副作用（由调用方注入 `notify`，本函数不碰 IO）。
 */
export function withdrawHandoff(stateDir, args = {}) {
  const actor = textOf(args.actorSessionId)
  const operationId = textOf(args.operationId) || newOperationId()
  const postId = textOf(args.postId)
  const name = textOf(args.name)
  const project = textOf(args.project)
  const reason = textOf(args.reason)

  if (!actor) {
    return { ...reject(CODES.AUTHORITY_DENIED, '拿不到调用者身份，拒绝撤回交接', { detail: { reason: 'no-actor' } }), operationId, wrote: false, zeroWrite: true }
  }
  if (!reason) {
    return { ...reject(CODES.AUTHORITY_DENIED, '撤回交接必须给原因（审计要求）', { detail: { reason: 'reason-required' } }), operationId, wrote: false, zeroWrite: true }
  }

  return transact(stateDir, {
    type: 'handoff-withdraw',
    operationId,
    correlationId: textOf(args.correlationId) || null,
    kind: textOf(args.kind) || 'work',
    args: { postId, name, project, actor, reason },
    actorSessionId: actor,
    securityEnabled: args.securityEnabled !== false,
    plan(book) {
      const at = nowIso()
      const found = resolvePost(book, { postId, name, project })
      if (!found.post) return reject(found.code, found.reason || '岗位不存在', { detail: { reason: 'not-found' } })
      if (found.code) return reject(found.code, found.reason || '岗位已终结', { postId: found.post.postId, detail: { reason: 'terminated' } })
      const post = found.post
      const authority = authorityOf(book, actor)
      if (!authority || authority.layer !== 'system') {
        return reject(CODES.AUTHORITY_DENIED, `撤回交接**只有体系主**能发起（你是 ${authority ? authority.layer : '无岗'}）`, {
          postId: post.postId,
          detail: { reason: 'system-only', actorLayer: authority ? authority.layer : null },
        })
      }
      const pending = post.pendingHandoff
      if (!pending) {
        return reject(CODES.HANDOFF_PENDING, `岗位 ${post.postId} 没有进行中的交接窗口，没有可撤回的`, {
          postId: post.postId,
          detail: { reason: 'no-window' },
        })
      }
      if (isExpired(pending, at)) {
        return reject(CODES.HANDOFF_EXPIRED, `岗位 ${post.postId} 的交接窗口已在 ${pending.expiresAt || '未知时间'} 过期（过期窗口由启动自检清理）`, {
          postId: post.postId,
          detail: { reason: 'window-expired', expiredAt: pending.expiresAt },
        })
      }
      if (pending.revision !== null && pending.revision !== post.revision - 1) {
        return reject(CODES.HANDOFF_EXPIRED, `岗位 ${post.postId} 在窗口打开后又被改过（窗口绑定 revision=${pending.revision}，当前 ${post.revision}）⇒ 旧窗已失效，拒绝撤回`, {
          postId: post.postId,
          revision: post.revision,
          detail: { reason: 'window-superseded', windowRevision: pending.revision, currentRevision: post.revision },
        })
      }

      const prevRevision = post.revision
      const target = pending.to
      post.pendingHandoff = null
      post.revision = prevRevision + 1
      post.lastOperationId = operationId
      post.history = Array.isArray(post.history) ? post.history : []
      post.history.push({ sessionId: null, from: null, to: null, reason: 'handoff-withdrawn', operationId, at, note: reason })

      return {
        ok: true,
        receipt: {
          ok: true,
          code: null,
          message: `已撤回岗位 ${post.postId}（${post.name}）的交接：原目标 ${target}；原因：${reason}`,
          operationId,
          postId: post.postId,
          revision: post.revision,
          detail: { name: post.name, project: post.project, withdrawnFrom: target, reason, previousOwner: null, newOwner: null },
        },
        event: {
          postId: post.postId,
          postName: post.name,
          actorSessionId: actor,
          asAuthority: authority.layer,
          previousOwner: post.ownerSessionId,
          newOwner: post.ownerSessionId,
          ts: at,
          prevRevision,
          newRevision: post.revision,
          result: 'ok',
          reason: reason,
        },
      }
    },
  })
}

// ---------------------------------------------------------------- 内部

/**
 * 交接窗口是否已过期。**fail-closed**（2026-11-06，F5 修正）。
 *
 * 旧实现是 `if (!Number.isFinite(expires)) return false`——**解析不出到期时间就当它没过期**。
 * 后果：`expiresAt` 缺失 / `null` / `''` / `'not-a-date'` / `'2026-13-45'` 全部被当成"窗口还开着"，
 * 而这个窗口**任何代码都清不掉**（doctor 的过期判定用的是同一套 `Number.isFinite`）⇒
 * 岗位被一个永远不过期、也永远不会被清理的窗口卡住，认领被挡、交接换不了人。
 *
 * 现在的口径：**读不懂 = 已经过期**。窗口是"给某人留的门"，门上的时间戳坏了，这扇门就该关。
 * 与 `withdrawHandoff` / `inventory` 的"读不懂一律不放行"同一口径。
 */
function isExpired(pending, atIso) {
  const expires = Date.parse(textOf(pending.expiresAt))
  if (!Number.isFinite(expires)) return true // 到期时间读不懂 ⇒ 视为已过期（绝不 fail-open）
  const now = Date.parse(textOf(atIso) || nowIso())
  if (!Number.isFinite(now)) return true // 连"现在"都读不懂 ⇒ 同样按过期处理
  return now >= expires
}
