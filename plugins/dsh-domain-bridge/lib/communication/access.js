/**
 * 通信核心 · 身份、层级与星形路由裁决（纯函数，无 I/O）
 *
 * 三条纪律（契约 §3.2 / §4.3 / §13）：
 *   ① 身份不来自请求体：Agent 接口只认适配器带进来的 `principal`，会话身份由适配器从宿主取；
 *   ② 权限每次写操作**重新判定**：由当前任职推出 scope，不缓存“上次通过”；
 *   ③ 拒绝是产品行为：拒绝路径不产生消息、不产生作业（调用方保证在写盘前调用这里）。
 *
 * 路由边界：
 *   · 项目默认使用混合拓扑，按 `topologyOf(project)` 解析项目实际生效的模式；
 *   · 星形项目的普通岗位之间经项目主岗转投；
 *   · 体系主岗不直接给其他项目普通岗发消息；
 *   · 跨项目只能用**岗位地址**，直接会话地址一律拒绝（含项目主岗、体系主岗）。
 */

import { CommError, fail } from './errors.js'
import { tenureOf } from './ledger.js'
import { isPlainObject, textOf } from './util.js'

export const TOPOLOGIES = ['star', 'mesh', 'hybrid']
export const DEFAULT_TOPOLOGY = 'hybrid'

/** 请求体里出现即忽略并告警的身份字段（契约 §6.1 末条）。 */
export const IDENTITY_ARGUMENTS = ['session', 'sessionId', 'from', 'caller', 'sender', 'principal']

/**
 * 规范化并校验 Actor 信封。
 * @returns {{type:'session'|'service'|'human', id:string, hostId:string, instance:string, generation:string, method:string, requestId:string}}
 */
export function normalizeActor(raw) {
  const actor = isPlainObject(raw) ? raw : {}
  const principal = isPlainObject(actor.principal) ? actor.principal : {}
  const type = textOf(principal.type)
  const id = textOf(principal.id)
  if (!type || !id) throw new CommError('missing-principal', '请求缺少可验证的调用者身份', { status: 401, zeroWrite: true })
  if (!['session', 'service', 'human'].includes(type)) {
    throw new CommError('invalid-principal', `不认识的调用者类型：${type}`, { status: 401, zeroWrite: true })
  }
  const host = isPlainObject(actor.host) ? actor.host : {}
  const authentication = isPlainObject(actor.authentication) ? actor.authentication : {}
  const method = textOf(authentication.method)
  // 首轮只接受宿主证明（与 lib/core/actor.js#trustVerdict 同口径）；cli-claim / unverified 一律拒绝。
  if (method !== 'host-attested') {
    throw new CommError('untrusted-actor', '调用者身份不是宿主证明（host-attested）', { status: 403, zeroWrite: true })
  }
  return {
    type,
    id,
    hostId: textOf(host.id),
    instance: textOf(host.instance),
    generation: textOf(actor.generation) || textOf(host.generation) || '',
    method,
    ...(authentication.postAssignment !== undefined && { postAssignment: authentication.postAssignment }),
    requestId: textOf(actor.requestId),
  }
}

/** 请求体里的身份字段只用来告警，从不参与判定。 */
export function identityArgumentsOf(body) {
  if (!isPlainObject(body)) return []
  return IDENTITY_ARGUMENTS.filter((name) => Object.prototype.hasOwnProperty.call(body, name))
}

/**
 * 由当前任职推出访问范围（契约 §3.2 / §4.2）。
 * 返回的 `isMainOf(project)` 同时覆盖“谁在该项目里有主岗权限”。
 */
export function accessOf(book, sessionId) {
  const posts = book.byOwner.get(sessionId) ?? []
  const mainProjects = new Set(posts.filter((post) => post.layer === 'project').map((post) => post.project))
  const systemProjects = new Set(posts.filter((post) => post.layer === 'system').map((post) => post.project))
  const projects = [...new Set(posts.map((post) => post.project))]
  return {
    sessionId,
    posts,
    projects,
    postIds: posts.map((post) => post.postId),
    mainProjects,
    systemProjects,
    canSystem: mainProjects.size > 0 || systemProjects.size > 0,
    isMainOf(project) {
      return mainProjects.has(project) || systemProjects.has(project)
    },
  }
}

/**
 * 地址解析：`{type:'post',id}` / `{type:'session',id}`，也接受字符串（`alpha:p3` / `session-…`）。
 * 裸岗位名首轮不接受（契约 §5.1：跨项目重名必须写全）。
 */
export function addressOf(target) {
  if (typeof target === 'string') {
    const id = textOf(target)
    if (!id) fail('invalid-address', 400, '目标地址为空', { zeroWrite: true })
    return { type: id.includes(':') ? 'post' : 'session', id }
  }
  if (!isPlainObject(target)) fail('invalid-address', 400, '目标地址必须是对象或字符串', { zeroWrite: true })
  const type = textOf(target.type)
  const id = textOf(target.id)
  if (!['post', 'session'].includes(type) || !id) {
    fail('invalid-address', 400, '目标地址必须形如 {type:"post"|"session", id:"…"}', { zeroWrite: true })
  }
  if (type === 'post') {
    const parts = id.split(':')
    if (parts.length !== 2 || !textOf(parts[0]) || !textOf(parts[1])) {
      fail('invalid-address', 400, `岗位地址必须写全「项目:岗位」，收到 ${id}`, { zeroWrite: true })
    }
  }
  return { type, id }
}

export function handoffPeers(book, sessionId, topologyOf) {
  const peers = []
  const mayUseProject = (id, project) => (book.byOwner.get(id) ?? [])
    .every((post) => post.project === project && post.layer !== 'system')
  for (const post of book.active) {
    const owner = post.ownerSessionId
    if (!owner || post.layer === 'system' || topologyOf(post.project) !== 'hybrid') continue
    if (!mayUseProject(owner, post.project) || !mayUseProject(sessionId, post.project)) continue
    const former = new Set((post.history ?? []).filter((entry) => entry.from !== entry.to).map((entry) => entry.from)
      .filter((id) => typeof id === 'string' && id && id !== owner))
    if (owner === sessionId) {
      for (const id of former) {
        if (mayUseProject(id, post.project)) peers.push({ post, sessionId: id, relationship: 'former' })
      }
    } else if (former.has(sessionId)) {
      peers.push({ post, sessionId: owner, relationship: 'current' })
    }
  }
  return peers
}

function linkedSender(access, target, topologyOf, postsLinked) {
  if (target.layer !== 'domain' || topologyOf(target.project) !== 'hybrid') return null
  return access.posts.find((post) => post.layer === 'domain' && post.project === target.project &&
    postsLinked(post.postId, target.postId)) ?? null
}

function viaProjectMain(book, project, intended) {
  const main = mainPostOf(book, project)
  if (!main?.ownerSessionId) fail('star-main-unavailable', 409, '本项目主岗暂无现任，无法接收转投请求')
  return {
    scope: { layer: 'project', project },
    target: { type: 'post', id: main.postId, postId: main.postId, sessionId: main.ownerSessionId, tenure: tenureOf(main) },
    routing: { mode: 'via-project-main', viaPostId: main.postId, intendedTarget: { type: intended.type, id: intended.id, postId: intended.postId } },
  }
}

/**
 * 主裁决：给定调用者访问范围与目标地址，返回 scope 与解析结果；越界直接抛 CommError。
 *
 * @param {object} options
 * @param {object} options.book       账本快照（readLedger）
 * @param {object} options.access     accessOf 结果
 * @param {object|string} options.target 目标地址
 * @param {(project:string)=>('star'|'mesh'|'hybrid')} [options.topologyOf] 项目层拓扑
 * @param {(sessionId:string)=>string|null} [options.knownProject] 无当前岗位的会话，用登记时记下的项目兜底
 * @returns {{scope:{layer:'project',project:string}|{layer:'system'}, target:{type:string,id:string,postId:string|null,sessionId:string,tenure:string|null}}}
 */
export function authorizeTarget({
  book, access, target, topologyOf = () => DEFAULT_TOPOLOGY, knownProject = () => null, postsLinked = () => false, peers,
}) {
  const address = addressOf(target)
  if (address.type === 'post') {
    if (!access.posts.length) fail('no-post', 403, '无岗会话只能用明确会话地址联系同岗交接对象')
    const post = book.byId.get(address.id)
    if (!post) fail('post-not-found', 404, `岗位 ${address.id} 不存在`, { zeroWrite: true })
    if (post.terminatedAt) fail('post-terminated', 403, `岗位 ${address.id} 已终结，不能投递`, { zeroWrite: true })
    if (!post.ownerSessionId) {
      fail('post-vacant', 409, `岗位 ${address.id} 当前空岗，不能投递`, {
        zeroWrite: true,
        hint: '首轮不做“等有人再发”的隐式挂起；请等岗位有人后再发',
      })
    }
    const resolved = {
      type: 'post',
      id: post.postId,
      postId: post.postId,
      sessionId: post.ownerSessionId,
      tenure: tenureOf(post),
    }
    if (post.layer === 'system') {
      if (!access.canSystem) {
        fail('layer-denied', 403, `普通岗位不能给体系主岗发消息（${post.postId}）`, {
          zeroWrite: true,
          hint: '体系层只允许各项目主岗与体系主岗参与',
        })
      }
      return { scope: { layer: 'system' }, target: resolved }
    }
    if (access.projects.includes(post.project)) {
      // 架构 0.3 §4.6：星形/网状属于项目层。星形下普通岗之间必须经本项目主岗，
      // 且**不能靠把目标换成岗位地址绕过**（早期实现放过这条路，是本轮要收敛的缺口）。
      const topology = topologyOf(post.project)
      const isMain = access.isMainOf(post.project)
      const ownPost = access.postIds.includes(post.postId)
      const linked = linkedSender(access, post, topologyOf, postsLinked)
      if (linked) return { scope: { layer: 'project', project: post.project }, target: resolved, senderPostId: linked.postId }
      if (post.layer === 'domain' && topology !== 'mesh' && !isMain && !ownPost) {
        if (topology === 'star') return viaProjectMain(book, post.project, resolved)
        const mainPost = mainPostOf(book, post.project)
        fail('hybrid-link-required', 403, '混合拓扑下两个普通岗需要获得直连授权', {
          zeroWrite: true,
          hint: mainPost ? `请发给本项目主岗 ${mainPost.postId}，由主岗协调转达` : '本项目暂无主岗，无法转达',
        })
      }
      return { scope: { layer: 'project', project: post.project }, target: resolved }
    }
    if (!access.canSystem) {
      fail('cross-project-denied', 403, `普通岗位不能给其他项目的岗位发消息（${post.postId}）`, {
        zeroWrite: true,
        hint: '普通岗位只在本项目内发送；跨项目由项目主岗用岗位地址协调',
      })
    }
    if (post.layer !== 'project') {
      fail('cross-project-denied', 403, `不能给其他项目的普通岗位发消息（${post.postId}）`, {
        zeroWrite: true,
        hint: '体系层只允许项目主岗与体系主岗之间的岗位地址',
      })
    }
    return { scope: { layer: 'system' }, target: resolved }
  }

  // 会话地址
  const sessionId = address.id
  const peer = (peers ?? handoffPeers(book, access.sessionId, topologyOf)).find((row) => row.sessionId === sessionId)
  if (peer) {
    return {
      scope: { layer: 'project', project: peer.post.project }, senderPostId: null,
      target: { type: 'session', id: sessionId, postId: null, sessionId, tenure: null },
    }
  }
  if (!access.posts.length) fail('no-post', 403, '无岗会话只能用明确会话地址联系同岗交接对象')
  const targetPosts = book.byOwner.get(sessionId) ?? []
  const self = sessionId === access.sessionId
  const systemPost = targetPosts.find((post) => post.layer === 'system')
  if (systemPost) {
    if (!access.canSystem) fail('layer-denied', 403, '普通岗位不能直接给体系主岗会话发消息', { zeroWrite: true })
    if (!access.systemProjects.has(systemPost.project)) {
      fail('cross-project-denied', 403, '联系体系主岗请用岗位地址', {
        zeroWrite: true,
        hint: `请用岗位地址 ${systemPost.postId}`,
      })
    }
    if (!self && topologyOf(systemPost.project) !== 'mesh') {
      fail('star-session-denied', 403, '星形拓扑下不能用会话地址直接联系体系主岗', {
        zeroWrite: true,
        hint: `请用岗位地址 ${systemPost.postId}`,
      })
    }
    return {
      scope: { layer: 'system' },
      target: { type: 'session', id: sessionId, postId: systemPost.postId, sessionId, tenure: tenureOf(systemPost) },
    }
  }

  for (const post of targetPosts) {
    const linked = linkedSender(access, post, topologyOf, postsLinked)
    if (linked) {
      return {
        scope: { layer: 'project', project: post.project }, senderPostId: linked.postId,
        target: { type: 'session', id: sessionId, postId: post.postId, sessionId, tenure: tenureOf(post) },
      }
    }
  }

  const projected = targetPosts[0]?.project ?? knownProject(sessionId) ?? null
  if (!projected) {
    if (self) {
      return {
        scope: { layer: 'project', project: access.projects[0] ?? null },
        target: { type: 'session', id: sessionId, postId: null, sessionId, tenure: null },
      }
    }
    fail('session-not-deliverable', 404, `会话 ${sessionId} 没有可判定的项目归属`, {
      zeroWrite: true,
      hint: '会话地址只用于本项目内已知的现任/前任会话；其他会话请用岗位地址',
    })
  }
  if (!access.projects.includes(projected)) {
    fail('cross-project-denied', 403, `不能直接用会话地址给其他项目的会话发消息（${sessionId}）`, {
      zeroWrite: true,
      hint: '跨项目只能给对方项目主岗的岗位地址',
    })
  }
  const currentPost = targetPosts.find((post) => post.project === projected)
  if (!self && currentPost?.layer !== 'project' && topologyOf(projected) !== 'mesh' && !access.isMainOf(projected)) {
    if (topologyOf(projected) === 'hybrid') {
      fail('hybrid-link-required', 403, '混合拓扑下需要岗位直连授权或账本确认的同岗交接关系')
    }
    if (currentPost?.layer === 'domain') {
      return viaProjectMain(book, projected, { type: 'session', id: sessionId, postId: currentPost.postId })
    }
    fail('star-session-denied', 403, '星形拓扑只允许寻址当前在岗会话', {
      zeroWrite: true,
      hint: '请改用本项目主岗或普通岗位的岗位地址。',
    })
  }
  const post = currentPost ?? null
  return {
    scope: { layer: 'project', project: projected },
    target: { type: 'session', id: sessionId, postId: post?.postId ?? null, sessionId, tenure: post ? tenureOf(post) : null },
  }
}

/** 本项目主岗（用于星形拒绝时给出“该发给谁”）。 */
export function mainPostOf(book, project) {
  return book.active.find((post) => post.layer === 'project' && post.project === project) ?? null
}

/** 目录用：判定能否发但**不抛错**（返回 `{ok, reason, scope}`）。 */
export function canMessage(options) {
  try {
    const result = authorizeTarget(options)
    return { ok: true, scope: result.scope, reason: null, ...(result.routing ? { routing: result.routing } : {}) }
  } catch (error) {
    if (error instanceof CommError) return { ok: false, scope: null, reason: error.reason }
    throw error
  }
}

/** 消息回执里的“发件岗位”：项目层取该项目里的普通岗（退项目主岗），体系层取体系主岗（退项目主岗）。 */
export function senderPostOf(access, scope) {
  if (!access.posts.length) return null
  if (scope?.layer === 'system') {
    const system = access.posts.find((post) => post.layer === 'system')
    const main = access.posts.find((post) => post.layer === 'project')
    return (system ?? main ?? access.posts[0]).postId
  }
  const inProject = access.posts.filter((post) => post.project === scope?.project)
  const chosen =
    inProject.find((post) => post.layer === 'domain') ??
    inProject.find((post) => post.layer === 'project') ??
    inProject[0]
  return chosen?.postId ?? null
}
