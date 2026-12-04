/**
 * DSH 通信适配器 · 宿主接线与注册（默认关闭）
 *
 * 为什么默认关闭：
 *   · 首轮只在隔离环境验证，日常桌面不部署（p1 裁决）；
 *   · 只有部署配置里显式给出 `communication.endpoint` 且环境里存在实例令牌时才注册工具、起投递轮询；
 *   · 默认情况下工具面、命令面、路由面与当前 1.0 发布版**逐字一致**（回归不新增工具）。
 *
 * 配置形状（部署配置 `communication` 节）：
 *   communication:
 *     endpoint: http://127.0.0.1:17890   # 必须回环
 *     tokenEnv: DSH_COMM_TOKEN            # 令牌只从环境读，不写配置、不进日志
 *     instance: dsh-desktop               # 可选；缺省按 主机名+profile 稳定生成
 *     pollMs: 1500                        # 可选
 *
 * 宿主义务（本文件实现）：
 *   · 会话身份：`exec.agent.id`（工具调用时）；
 *   · 在线：`ctx.agents.get`；
 *   · 在跑：`sessionQuery` 存档尾部近似（只读）；
 *   · 可见性：`sessionQuery.readSession` 读持久日志；
 *   · 投递：`agent.followup/inject/steer`（唯一出口 `deliverToAgent`）；
 *   · 唤醒：`resolveWakeWiring` + `resumeSession`（无接线拒绝裸拉）。
 */

import os from 'node:os'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

import { readLedger } from '../../../communication/ledger.js'
import { stateRoot } from '../../../core/shared.js'
import { warn as defaultWarn } from '../tools.js'
import { registerTool } from '../tools.js'
import { deliverToAgent, isLikelyRunning } from '../messaging.js'
import { optionalService, resolveWakeWiring, resumeSession } from '../session-factory.js'
import { createDshCommunicationAdapter } from './adapter.js'
import { createJournal, journalFileFor } from './journal.js'
import { normalizeEndpoint, createHttpTransport } from './transport.js'
import { buildCommunicationTools } from './tools.js'
import { resolveSessionIdentity } from './format.js'
import { registerCommunicationRolePrompt } from './role-prompt.js'

const DEFAULT_TOKEN_ENV = 'DSH_COMM_TOKEN'
const DEFAULT_POLL_MS = 1500

function messageOf(error) {
  return error && error.message ? String(error.message) : String(error)
}

/** 读部署配置；未配置/显式关闭时返回 null（不注册、不轮询）。 */
export function normalizeCommunicationOptions(raw, env = process.env) {
  if (!raw || typeof raw !== 'object') return null
  if (raw.enabled === false) return null
  const delegateQuestionsProjects = Array.isArray(raw.delegateQuestionsProjects)
    ? raw.delegateQuestionsProjects.map((item) => String(item).trim()).filter(Boolean)
    : []
  const endpoint = String(raw.endpoint ?? '').trim()
  if (!endpoint) return delegateQuestionsProjects.length ? { problem: 'endpoint-missing', delegateQuestionsProjects } : null
  let base
  try {
    base = normalizeEndpoint(endpoint)
  } catch (error) {
    return { problem: error.code || 'endpoint-invalid', detail: messageOf(error), delegateQuestionsProjects }
  }
  const tokenEnv = String(raw.tokenEnv ?? '').trim() || DEFAULT_TOKEN_ENV
  const token = String(env?.[tokenEnv] ?? '')
  if (!token) return { problem: 'missing-token', detail: `环境变量 ${tokenEnv} 未设置`, delegateQuestionsProjects }
  const instance =
    String(raw.instance ?? '').trim() ||
    `dsh-${String(os.hostname() || 'host').replace(/[^A-Za-z0-9._-]+/g, '_')}-${String(env?.DSH_PROFILE || 'default')}`
  const pollMs = Number(raw.pollMs)
  return {
    endpoint: base,
    token,
    tokenEnv,
    instance,
    pollMs: Number.isFinite(pollMs) && pollMs >= 200 ? Math.min(pollMs, 60_000) : DEFAULT_POLL_MS,
    autoDeliver: raw.autoDeliver !== false,
    visibleProbe: raw.visibleProbe !== false,
    delegateQuestionsProjects: Array.isArray(raw.delegateQuestionsProjects)
      ? raw.delegateQuestionsProjects.map((item) => String(item).trim()).filter(Boolean)
      : [],
    journalFile: journalFileFor(stateRoot(raw.stateDir ? String(raw.stateDir) : ''), instance),
  }
}

/** 把 DSH 的 ctx 翻成适配器要的 host 接口（不读消息内容、不改状态）。 */
export function createDshCommunicationHost(ctx, { stateDir } = {}) {
  return {
    resolveSession(exec) {
      return resolveSessionIdentity(exec)
    },
    findLiveSession(sessionId) {
      return resolveSessionIdentity({ agent: (ctx?.get?.('agents') ?? ctx?.agents)?.get?.(sessionId) })
    },
    listCurrentRoleSessions() {
      try {
        const agents = (ctx?.get?.('agents') ?? ctx?.agents)?.list?.() ?? []
        if (!agents.length || !stateDir) return []
        const { byOwner } = readLedger(stateDir)
        return agents.map((agent) => resolveSessionIdentity({ agent }))
          .filter((row) => row && byOwner.has(row.sessionId))
      } catch {
        return []
      }
    },
    async isOnline(sessionId) {
      try {
        return Boolean(ctx?.agents?.get?.(sessionId))
      } catch {
        return false
      }
    },
    async isRunning(sessionId) {
      try {
        return await isLikelyRunning(ctx, sessionId)
      } catch (error) {
        return { running: false, evidence: `宿主观察失败（${messageOf(error)}）⇒ 按空闲处理` }
      }
    },
    async readEvents(sessionId) {
      try {
        const query = optionalService(ctx, 'sessionQuery', (service) =>
          Boolean(service) && (typeof service.listEvents === 'function' || typeof service.readSession === 'function'),
        )
        if (!query) return null
        // 优先轻量 listEvents；只有它不带 data（多数实现对轻量记录会省掉正文）时才回退整份读。
        if (typeof query.listEvents === 'function') {
          const lightweight = await query.listEvents(sessionId)
          if (Array.isArray(lightweight) && lightweight.some((event) => event && 'data' in event)) return lightweight
        }
        if (typeof query.readSession === 'function') {
          const snapshot = await query.readSession(sessionId)
          return Array.isArray(snapshot?.events) ? snapshot.events : []
        }
        return null
      } catch {
        return null
      }
    },
    async deliver(sessionId, mode, message) {
      let agent = null
      try {
        agent = ctx?.agents?.get?.(sessionId) || null
      } catch {
        agent = null
      }
      if (!agent) return { ok: false, reason: 'unreachable' }
      try {
        const result = deliverToAgent(agent, mode, message)
        return result && result.ok ? { ok: true, reason: result.reason || null } : { ok: false, reason: result?.reason || 'deliver-failed' }
      } catch (error) {
        return { ok: false, reason: 'host-call-failed', error: messageOf(error) }
      }
    },
    async wake(sessionId) {
      try {
        const wiring = await resolveWakeWiring(ctx, sessionId)
        const woke = await resumeSession(ctx, sessionId, wiring, { requireWiring: true })
        return {
          ok: woke?.ok === true,
          reason: woke?.reason || null,
          wakeWiring: woke?.wakeWiring || null,
          error: woke?.error || null,
        }
      } catch (error) {
        return { ok: false, reason: 'wake-failed', error: messageOf(error), wakeWiring: null }
      }
    },
  }
}

function questionError(code, message) {
  const error = new Error(message)
  error.name = 'UserQuestionError'
  error.code = code
  return error
}

function normalizeDelegatedQuestions(questions) {
  return (Array.isArray(questions) ? questions : []).map((question) => ({
    id: String(question.id),
    question: String(question.question),
    ...(question.detail === undefined ? {} : { detail: String(question.detail) }),
    ...(question.header === undefined ? {} : { header: String(question.header) }),
    ...(Array.isArray(question.options) ? { options: question.options.map((option) => ({
      label: String(option.label),
      ...(option.description === undefined ? {} : { description: String(option.description) }),
    })) } : {}),
    ...(question.multiSelect === undefined ? {} : { multiSelect: question.multiSelect === true }),
  }))
}

async function answerContinuedQuestion(native, agent, callId, pending, deadline) {
  const result = await pending
  if (!result.ok) return false
  const projectionDeadline = Math.min(deadline, Date.now() + 30_000)
  while (Date.now() < projectionDeadline) {
    if (native.continued(agent).some((item) => item.callId === callId)) {
      return native.answer(agent, callId, result.answer) === true
    }
    await delay(100)
  }
  return false
}

/**
 * Opt-in ordinary-question delegation for selected projects. Strict projects never
 * fall through to the user card: unsupported shapes fail with a clear code.
 */
export function registerQuestionDelegation(ctx, { adapter, stateDir, projects = [], timeoutMs = 120_000, userQuestions = null } = {}) {
  const wanted = new Set((Array.isArray(projects) ? projects : []).map((item) => String(item).trim()).filter(Boolean))
  if (!wanted.size || typeof ctx?.on !== 'function') return () => {}
  return ctx.on('user-questions/request', async (request, next) => {
    const agent = request?.agent
    if (!agent?.id) return next()
    let posts
    try {
      posts = readLedger(stateDir).byOwner.get(agent.id) ?? []
    } catch (error) {
      throw questionError('QUESTION_DELEGATION_UNAVAILABLE', `严格代答项目无法读取岗位账本：${messageOf(error)}`)
    }
    const mainProjects = new Set(posts.filter((post) => post.layer === 'project').map((post) => post.project))
    const delegated = posts.some((post) => post.layer === 'domain' && wanted.has(post.project) && !mainProjects.has(post.project))
    if (!delegated) return next()

    const questions = Array.isArray(request.questions) ? request.questions : []
    if (!questions.length) throw questionError('UNSUPPORTED_QUESTION_SHAPE', '受控提问缺少 questions')
    const ids = new Set()
    for (const question of questions) {
      if (!question || typeof question.id !== 'string' || !question.id || typeof question.question !== 'string' || !question.question.trim()) {
        throw questionError('UNSUPPORTED_QUESTION_SHAPE', '受控提问的 id/question 无效')
      }
      if (ids.has(question.id)) throw questionError('UNSUPPORTED_QUESTION_SHAPE', `问题 id 重复：${question.id}`)
      ids.add(question.id)
    }
    if (questions.some((question) => question.intent !== undefined)) {
      throw questionError('UNSUPPORTED_QUESTION_INTENT', '权限/计划审阅类提问不能走普通岗位代答')
    }
    if (!adapter || typeof adapter.openQuestionRequest !== 'function' || typeof adapter.waitQuestionRequest !== 'function') {
      throw questionError('QUESTION_DELEGATION_UNAVAILABLE', '通信适配器不可用，严格代答项目拒绝退回用户卡片')
    }
    if (request.wait?.timed === true) {
      const native = userQuestions || ctx.userQuestions || ctx.get?.('userQuestions')
      const callId = request.wait.callId
      if (typeof native?.answer !== 'function' || typeof native.continued !== 'function' || typeof callId !== 'string' || !callId) {
        throw questionError('QUESTION_DELEGATION_UNAVAILABLE', 'timed 提问需要原生回填、可续答状态和调用标识')
      }
      const signal = request.signal
      if (signal?.aborted && signal.reason?.code !== 'ASK_TIMED_OUT') {
        throw questionError('QUESTION_DELEGATION_FAILED', 'timed 提问已被取消')
      }
      const openedTimed = await adapter.openQuestionRequest({
        exec: { agent }, questions: normalizeDelegatedQuestions(questions),
      })
      if (!openedTimed?.ok || !openedTimed.requestId) {
        throw questionError('QUESTION_DELEGATION_FAILED', `无法创建 timed 提问请求：${openedTimed?.reason || 'unknown'}`)
      }
      const background = new AbortController()
      const cancel = () => adapter.cancelQuestionRequest({ exec: { agent }, requestId: openedTimed.requestId })
      const expiresAt = Date.parse(openedTimed.expiresAt)
      const deadline = Math.min(Date.now() + timeoutMs, Number.isFinite(expiresAt) ? expiresAt : Infinity)
      // The native signal closes the foreground wait even when the call can continue.
      const pending = adapter.waitQuestionRequest({
        exec: { agent }, requestId: openedTimed.requestId, signal: background.signal, timeoutMs,
      })
      let onAbort
      const foregroundEnded = new Promise((resolve) => {
        onAbort = () => resolve(null)
        if (signal?.aborted) onAbort()
        else signal?.addEventListener('abort', onAbort, { once: true })
      })
      let result
      try {
        result = await Promise.race([pending, foregroundEnded])
      } finally {
        signal?.removeEventListener('abort', onAbort)
      }
      if (!signal?.aborted) {
        if (!result.ok || Date.now() >= deadline) {
          await cancel()
          throw questionError('QUESTION_DELEGATION_FAILED', `timed 提问未获回答（${result.reason || 'question-timeout'}）`)
        }
        return result.answer
      }
      if (signal.reason?.code !== 'ASK_TIMED_OUT') {
        background.abort(signal.reason)
        await cancel()
        throw questionError('QUESTION_DELEGATION_FAILED', 'timed 提问已被取消，不做晚回填')
      }
      void answerContinuedQuestion(native, agent, callId, pending, deadline)
        .catch(() => false)
        .then((accepted) => accepted || cancel())
        .catch(() => {})
      throw questionError('NO_PROVIDER', 'timed 前台窗口已结束，等待原生 continued 回填')
    }
    const deadline = Date.now() + timeoutMs
    const opened = await adapter.openQuestionRequest({
      exec: { agent },
      questions: normalizeDelegatedQuestions(questions),
    })
    if (!opened?.ok || !opened.requestId) {
      throw questionError('QUESTION_DELEGATION_FAILED', `无法创建提问请求：${opened?.reason || 'unknown'}`)
    }
    const waited = await adapter.waitQuestionRequest({
      exec: { agent }, requestId: opened.requestId, signal: request.signal, timeoutMs,
    })
    if (!waited.ok) {
      await adapter.cancelQuestionRequest({ exec: { agent }, requestId: opened.requestId })
      throw questionError('QUESTION_DELEGATION_FAILED', `提问未获回答（${waited.reason || 'unknown'}）`)
    }
    if (request.signal?.aborted || Date.now() > deadline) {
      await adapter.cancelQuestionRequest({ exec: { agent }, requestId: opened.requestId })
      throw questionError('QUESTION_DELEGATION_FAILED', '答案返回前请求已取消或超时')
    }
    return {
      answers: (waited.answer?.answers ?? []).map((answer) => ({
        id: String(answer.id),
        selected: Array.isArray(answer.selected) ? [...answer.selected] : [],
        ...(answer.custom === undefined ? {} : { custom: String(answer.custom) }),
      })),
    }
  }, { prepend: true })
}

/**
 * 注册通信适配器（工具 + 投递轮询）。永不抛；未配置返回空 disposer。
 * @returns {() => void} disposer（清定时器、保存本地日志）
 */
export function registerDshCommunication(ctx, { raw, config = {}, env = process.env, warn = defaultWarn } = {}) {
  const noop = () => {}
  let options
  try {
    options = normalizeCommunicationOptions({ ...(raw || {}), stateDir: config.stateDir }, env)
  } catch (error) {
    warn(`communication 配置解析失败，适配器未启动：${messageOf(error)}`)
    return noop
  }
  if (!options) return noop
  if (options.problem) {
    // 严格代答项目即使通信不可用，也要保留宿主拦截并给出清晰失败，不能退回用户卡片。
    warn(`communication 适配器未启动（${options.problem}）：${options.detail || ''}`)
    if (options.delegateQuestionsProjects?.length) {
      const dispose = registerQuestionDelegation(ctx, {
        adapter: null, stateDir: stateRoot(config.stateDir), projects: options.delegateQuestionsProjects,
      })
      return typeof dispose === 'function' ? dispose : noop
    }
    return noop
  }

  let transport
  try {
    transport = createHttpTransport({
      endpoint: options.endpoint,
      token: options.token,
      instance: options.instance,
    })
  } catch (error) {
    warn(`communication 传输层创建失败，适配器未启动：${messageOf(error)}`)
    if (options.delegateQuestionsProjects?.length) {
      const dispose = registerQuestionDelegation(ctx, {
        adapter: null, stateDir: stateRoot(config.stateDir), projects: options.delegateQuestionsProjects,
      })
      return typeof dispose === 'function' ? dispose : noop
    }
    return noop
  }

  const generation = randomUUID()
  const journal = createJournal({ file: options.journalFile, instance: options.instance, generation, warn })
  journal.load()
  const stateDir = stateRoot(config.stateDir)
  const host = createDshCommunicationHost(ctx, { stateDir })
  const adapter = createDshCommunicationAdapter({
    transport,
    host,
    instance: options.instance,
    generation,
    journal,
    warn,
    pollMs: options.pollMs,
    probeAfterDelivery: options.visibleProbe,
  })

  const toolDefinitions = buildCommunicationTools(adapter)
  const disposers = []
  for (const definition of toolDefinitions) {
    try {
      const dispose = registerTool(ctx, definition, { stateDir: config.stateDir })
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      warn(`communication 工具注册失败（${definition.name}）：${messageOf(error)}`)
    }
  }
  try {
    const dispose = registerCommunicationRolePrompt(ctx, stateDir)
    if (typeof dispose === 'function') disposers.push(dispose)
  } catch (error) {
    warn(`communication 岗位提示注册失败：${messageOf(error)}`)
  }

  let disposed = false
  if (options.delegateQuestionsProjects.length) {
    try {
      const binding = ctx.inject(['userQuestions'], (questionCtx) => {
        if (disposed) return
        const dispose = registerQuestionDelegation(questionCtx, {
          adapter, stateDir, projects: options.delegateQuestionsProjects,
          userQuestions: questionCtx.userQuestions,
        })
        if (typeof dispose === 'function') disposers.push(dispose)
      })
      Promise.resolve(binding).catch((error) => {
        warn(`communication 普通提问代答注册失败：${messageOf(error)}`)
      })
    } catch (error) {
      warn(`communication 普通提问代答注册失败：${messageOf(error)}`)
    }
  }

  if (options.autoDeliver) {
    try {
      const dispose = ctx.on?.('session/event', (session, event) => {
        adapter.delivery.observeSessionEvent(session?.id, event)
      })
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      warn(`communication 会话投递证据监听失败：${messageOf(error)}`)
    }
    // 先对账上一代（claimed 放出、submitting 只查证），再开始领新作业。
    Promise.resolve()
      .then(() => adapter.boot())
      .then((summary) => {
        if (summary && (summary.claimed || summary.visible || summary.uncertain)) {
          warn(
            `communication 重启对账：claimed=${summary.claimed} visible=${summary.visible} uncertain=${summary.uncertain}`,
          )
        }
      })
      .catch((error) => warn(`communication 重启对账失败（不重投）：${messageOf(error)}`))
      .finally(() => {
        if (disposed) return
        try {
          disposers.push(adapter.startLoop({ intervalMs: options.pollMs }))
        } catch (error) {
          warn(`communication 投递轮询启动失败：${messageOf(error)}`)
        }
      })
  }

  warn(
    `communication adapter registered (endpoint ${options.endpoint}; instance ${options.instance}; ` +
      `autoDeliver=${options.autoDeliver}; tools ${toolDefinitions.map((d) => d.name).join(', ')})`,
  )

  return () => {
    disposed = true
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* dispose 失败不许挡住其他清理 */
      }
    }
    try {
      adapter.stop()
    } catch {
      /* 同上 */
    }
  }
}
