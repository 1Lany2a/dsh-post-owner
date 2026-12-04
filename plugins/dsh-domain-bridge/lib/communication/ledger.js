/**
 * 通信核心 · 岗位账本读取层
 *
 * 真值只有一份：`state/posts.json`（`lib/core/posts.js#readBook`）。本文件**只读**、不加锁、不写账本。
 * 读不懂就 fail-closed：`ledger-unreadable`（503），绝不按旧声明册或缓存兜底，也不猜。
 *
 * 契约依据：§3.2（权限由当前任职推出）、§14.1（tenure 只由核心从 history 计算）。
 */

import { readBook } from '../core/posts.js'

import { CommError } from './errors.js'

/**
 * 读一次账本并建索引。
 * @returns {{
 *   posts: object[], byId: Map<string, object>, active: object[],
 *   byOwner: Map<string, object[]>, file: string|null, exists: boolean
 * }}
 */
export function readLedger(stateDir) {
  const result = readBook(stateDir)
  if (!result.ok) {
    throw new CommError('ledger-unreadable', result.error || '岗位账本不可读', {
      status: 503,
      zeroWrite: true,
      hint: '账本损坏或版本过新；通信服务拒绝写入，等账本恢复后重试',
      details: { code: result.code || null, file: result.file || null },
    })
  }
  const posts = Object.values(result.book?.posts ?? {})
  const byId = new Map(posts.map((post) => [post.postId, post]))
  const active = posts.filter((post) => !post.terminatedAt)
  const byOwner = new Map()
  for (const post of active) {
    if (!post.ownerSessionId) continue
    const list = byOwner.get(post.ownerSessionId)
    if (list) list.push(post)
    else byOwner.set(post.ownerSessionId, [post])
  }
  return { posts, byId, active, byOwner, file: result.file || null, exists: result.exists !== false }
}

/**
 * 任期令牌（契约 §14.1）：`history` 中最后一次 `to == 当前 owner` 且 `from != to` 的 operationId；
 * 没有就退回 `since`，再退回 ownerSessionId。**只由核心计算，不接受客户端传入。**
 */
export function tenureOf(post) {
  if (!post || !post.ownerSessionId) return null
  const history = Array.isArray(post.history) ? post.history : []
  for (let index = history.length - 1; index >= 0; index -= 1) {
    const entry = history[index]
    if (!entry || entry.to !== post.ownerSessionId || entry.from === entry.to) continue
    return String(entry.operationId || entry.at || post.since || post.ownerSessionId)
  }
  return String(post.since || post.ownerSessionId)
}

const LAYER_RANK = { system: 3, project: 2, domain: 1 }

/** 一个会话同时持多个岗时，代表岗取层级最高者（体系主岗 > 项目主岗 > 普通岗）。 */
export function primaryPostOf(posts) {
  if (!Array.isArray(posts) || !posts.length) return null
  return [...posts].sort((left, right) => (LAYER_RANK[right.layer] || 0) - (LAYER_RANK[left.layer] || 0))[0]
}

/** 会话上下文（与旧版 `sessionContext` 同形，补 `posts` 全量）。 */
export function sessionContextOf(book, sessionId) {
  const posts = book.byOwner.get(sessionId) ?? []
  const post = primaryPostOf(posts)
  if (!post) return null
  return {
    postId: post.postId,
    project: post.project,
    name: post.name,
    layer: post.layer,
    tenure: tenureOf(post),
    posts: posts.map((item) => ({ postId: item.postId, project: item.project, name: item.name, layer: item.layer })),
  }
}
