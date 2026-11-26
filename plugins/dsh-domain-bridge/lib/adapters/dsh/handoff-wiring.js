/**
 * ⚠️ 本文件属于 **L3 宿主适配层**（内核解耦 wave5，2026-11-06 从 `lib/core/` 整文件搬来）。
 *
 * 为什么它不在 core：它需要宿主能力（`ctx`），而 `lib/core/` 是**只认账本与规则**的内核。
 * 搬家方式：**纯移动、零逻辑改动**——只重写相对 import 路径，其余逐字保留。
 *
 * 依赖方向：adapters → core 允许；**core → adapters 一行都不许**。
 * 原位置 `lib/core/handoff-wiring.js` 保留了一个转发层，等最后的收口波把它删掉。
 */
/**
 * 交接编排的**真接线**（T16a-1 ② prepare）。
 *
 * `handoff-flow.js` 的六步是刻意注入的（真机要碰 sessionController / agents / 投递队列）。
 * 本模块就是那份"真机实现"，只做两件真事：
 *   · `prepare`     —— 真调 `create_domain_session`（带 `brief` ⇒ 新会话听到的第一句是"接任者"语境）；
 *   · `deliverCard` —— 真把交接卡路径投给新会话（`send`，followup ⇒ 它会真的被唤醒去读）。
 * 其余三步（ack / confirmOld / broadcast）默认**跳过并如实回报**：它们需要人的节奏或额外接口，
 * 这里不假装做了（`skipped:true` 会进 flow 的 steps 记录）。
 *
 * Verification boundary: 本模块的测试只证明 ② 层（磁盘上的代码行为），
 * 真机效果（"新会话真的被建出来并读到卡"）要在重启后的活进程里验。
 */
import { runHandoffFlow } from '../../core/handoff-flow.js'
import { activePosts, readBook } from '../../core/posts.js'
import { successorBrief } from '../../core/successor-text.js'

const textOf = (value) => (value === undefined || value === null ? '' : String(value).trim())

/**
 * 交接卡正文的第一句——**时序中立 + 条件化行动指令**。
 *
 * 为什么不能写"岗位仍归现任、确认后才转给你、不要开工"：编排是 card → swap，
 * swap 紧随其后、**此后再没有任何人或机制通知它"你已经是负责人了"**。
 * 绝对化的"不要开工"会让换届净结果变成一个被要求别干活的负责人（静默停滞，账本全绿）。
 * 所以把"不要开工"变成**条件**：先看 board，是你就开工，不是你才别动。
 */
function briefOf({ post, actorSessionId, reason }) {
  const key = `${textOf(post.project)}:${textOf(post.name)}`
  // 文案实现只有一处：successorBrief()。这里只补"谁发起"这类本次交接的上下文。
  return (
    successorBrief({ key }) +
    `本次交接由 ${actorSessionId || '（未知会话）'} 发起` +
    `${reason ? `（原因：${textOf(reason)}）` : ''}。`
  )
}

/**
 * 造一份可交给 `runHandoffFlow` 的真依赖。
 *
 * @param {object} options
 * @param {object} options.ctx    宿主 ctx（透传给 create/send）
 * @param {object} options.config 插件 config（要有 stateDir）
 * @param {object} options.defs   bridge 里那份工具定义表（create / send）
 * @param {object} [options.actorAgent] 发起人 agent（没有就按 actorSessionId 造一个最小壳）
 */
export function buildHandoffFlowDeps({ ctx, config, defs, actorAgent, createExtras = {}, task = null } = {}) {
  const stateDir = config && config.stateDir
  const gate = (name) => (defs && defs[name] && typeof defs[name].execute === 'function' ? defs[name] : null)

  return {
    stateDir,

    // ── 1. 备会话：真建一条（带 brief）
    async prepare({ post, actorSessionId, cwd }) {
      const create = gate('create')
      if (!create) return { ok: false, code: 'HANDOFF_PREPARE_FAILED', message: 'create_domain_session 不可用（插件未完整加载）' }
      const layer = textOf(post.layer) || 'domain'
      const domain = `${textOf(post.project)}:${textOf(post.name)}`
      const agent = actorAgent || {
        id: actorSessionId || null,
        session: { header: { cwd: cwd ? String(cwd) : undefined } },
      }
      let receipt = null
      try {
        receipt = await create.execute(
          {
            layer,
            domain,
            ...(cwd ? { cwd: String(cwd) } : {}),
            // 调用方（命令层）要求的真实语义必须透传：权限档、模型、标题、preset、确认位……
            // 少透一个就是"静默丢掉一条配置"。
            ...createExtras,
            // 显式 task 优先（命令层可能已经生成过卡与短模板）；否则用 brief 让工厂生成卡。
            ...(textOf(task) ? { task: String(task) } : { brief: briefOf({ post, actorSessionId, reason: undefined }) }),
          },
          { agent },
        )
      } catch (error) {
        return { ok: false, code: 'HANDOFF_PREPARE_FAILED', message: `建会话抛错：${error && error.message ? error.message : String(error)}` }
      }
      const sessionId = receipt && receipt.session && receipt.session.id ? String(receipt.session.id) : ''
      if (receipt && receipt.created === true && sessionId) {
        return {
          ok: true,
          sessionId,
          reused: false,
          cardPath: receipt.handoffCard && receipt.handoffCard.ok === true ? receipt.handoffCard.path : null,
          receipt,
        }
      }
      return {
        ok: false,
        code: 'HANDOFF_PREPARE_FAILED',
        message: (receipt && (receipt.reason || receipt.error)) || '建会话失败',
        receipt,
      }
    },

    // ── 2. 投卡：告诉新会话卡在哪（followup ⇒ 真唤醒它去读）
    async deliverCard({ post, toSessionId, actorSessionId }) {
      const send = gate('send')
      if (!send) return { ok: true, skipped: true, reason: 'send-unavailable' }
      const key = `${textOf(post.project)}:${textOf(post.name)}`
      const agent = actorAgent || { id: actorSessionId || null, session: { header: {} } }
      try {
        const receipt = await send.execute(
          {
            target: String(toSessionId),
            message:
              `交接已发起：你要接 \`${key}\`（岗位 id=${textOf(post.postId)}）。` +
              '先读本次交接卡（如果上一轮已给路径，读它），再回报三行；**在你确认之前你仍不是负责人**。',
            mode: 'followup',
          },
          { agent },
        )
        return { ok: receipt && receipt.delivered === true, cardPath: null, receipt }
      } catch (error) {
        return { ok: false, message: `投卡抛错：${error && error.message ? error.message : String(error)}` }
      }
    },

    // ── 3–4. 回执 / 旧负责人确认：需要人的节奏，这里**不假装做了**
    async awaitAck() {
      return { ok: true, skipped: true, reason: 'manual-ack' }
    },
    async confirmOld() {
      return { ok: true, skipped: true, reason: 'manual-confirm' }
    },
    // ── 6. 广播：交接成功后通知相关人（本轮未接，如实标 skipped）
    async broadcast() {
      return { ok: true, skipped: true, reason: 'broadcast-not-wired' }
    },
  }
}

/** 一步跑完：`runHandoffFlow` 的薄包装，方便命令层与测试直接调。 */
export async function runHandoffWithDeps(options, args) {
  return runHandoffFlow(buildHandoffFlowDeps(options), args)
}

/**
 * 命令层用的"岗位交接"入口：按 `项目:名字` 在账本里找岗位，找到就跑六步编排。
 *
 * 为什么单独抽出来：`/handoff` 同时服务**岗位层**（有 post）与**主会话层**（registrations，没有 post），
 * 前者必须走编排（`swap` 是唯一真正换人的动作），后者仍走命令层自己的内联路径。
 * 抽成纯函数才能单测——命令层的 harness 太重，不值得为 15 行胶水去搭。
 *
 * @returns {{handled:boolean, ok?:boolean, code?:string, message?:string, steps?:Array, toSessionId?:string, flow?:object}}
 *           `handled:false` ⇒ 账本里没有这个岗位（命令层应当落回旧路径）。
 */
export async function runDomainPostHandoff(options = {}) {
  const { config, key, ...rest } = options
  const stateDir = config && config.stateDir
  if (!stateDir || !textOf(key)) return { handled: false, reason: 'no-state-dir-or-key' }
  let book = null
  try {
    const read = readBook(stateDir)
    if (read && read.ok === true && read.book) book = read.book
  } catch {
    book = null
  }
  if (!book) return { handled: false, reason: 'ledger-unreadable' }
  const wanted = textOf(key)
  const post = activePosts(book).find((row) => `${textOf(row.project)}:${textOf(row.name)}` === wanted) || null
  if (!post) return { handled: false, reason: 'no-such-post' }
  const flow = await runHandoffWithDeps({ ...rest, config }, { postId: post.postId, actorSessionId: options.actorSessionId, cwd: options.cwd })
  // 成功时以**账本**为准报出"现在归谁"（不猜流程内部变量；换人成功这件事只有账本能证明）。
  let toSessionId = flow.toSessionId || flow.newOwner || null
  if (flow.ok === true) {
    try {
      const after = readBook(stateDir)
      const row = after && after.ok === true && after.book && after.book.posts ? after.book.posts[post.postId] : null
      if (row && row.ownerSessionId) toSessionId = String(row.ownerSessionId)
    } catch {
      /* 读不到就退回流程给的值 */
    }
  }
  return {
    handled: true,
    ok: flow.ok === true,
    code: flow.code || null,
    message: flow.message || null,
    steps: flow.steps || [],
    toSessionId,
    flow,
  }
}
