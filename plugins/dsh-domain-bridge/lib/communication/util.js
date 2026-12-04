/**
 * 通信核心 · 纯工具（无 I/O）
 *
 * 只放三件事：文本校验、规范化 JSON 指纹、确定性 id。
 * 指纹必须**键序无关**：同一个 operationId 的重试可能带不同键序，不能因此判成 `operation-conflict`。
 */

import { createHash } from 'node:crypto'

import { CommError } from './errors.js'

export function textOf(value) {
  return value === undefined || value === null ? '' : String(value).trim()
}

export function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 必填短文本；空值/超长一律 `invalid-value`（400）。 */
export function requireText(value, name = 'value', limit = 256) {
  const text = textOf(value)
  if (!text) throw new CommError('invalid-value', `缺少或为空的字段：${name}`, { status: 400, zeroWrite: true })
  if (text.length > limit) {
    throw new CommError('invalid-value', `字段 ${name} 超长（上限 ${limit}）`, { status: 400, zeroWrite: true })
  }
  return text
}

/** 规范化 JSON：对象键排序、数组保序、undefined 丢弃——用于幂等指纹。 */
export function canonical(value) {
  if (value === undefined) return null
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => canonical(item))
  const out = {}
  for (const key of Object.keys(value).sort()) {
    const item = value[key]
    if (item === undefined) continue
    out[key] = canonical(item)
  }
  return out
}

export function sha256Hex(value) {
  return createHash('sha256').update(value).digest('hex')
}

export function digestOf(value) {
  return sha256Hex(JSON.stringify(canonical(value)))
}

/** 确定性业务 id：同输入必然同 id（重试不换 id；服务端重启后仍可复算）。 */
export function stableId(prefix, parts) {
  return `${prefix}${sha256Hex(JSON.stringify(canonical(parts))).slice(0, 24)}`
}
