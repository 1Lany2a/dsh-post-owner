/**
 * DSH 通信适配器 · 本地尝试日志（重启对账的唯一依据）。
 *
 * 为什么适配器要自己记一份：
 *   服务端的 `claimed → submitting → uncertain` 只知道“这个实例领过”，不知道**宿主调用到底发没发**。
 *   适配器在调用宿主**之前**先落一条 `submitting`，重启后才能：
 *     ① `claimed`（还没 start）→ 主动 `finish(queued)`，不用等服务端等租约过期；
 *     ② `submitting`（可能已交给宿主）→ 只查会话日志找证据，**绝不盲目重投**；
 *     ③ `delivered`（已交给宿主）→ 补查可见性并可 `report`。
 *
 * 文件：`<stateDir>/communication/adapter-<instance>.json`。
 * 单实例单写者；写盘走 `writeAtomicUnique`（tmp + rename），失败只记在内存里并在下次保存时重试。
 */

import fs from 'node:fs'

import { writeAtomicUnique } from '../../../core/fsx.js'

const VERSION = 1
const MAX_ATTEMPTS = 200
const MAX_SESSIONS = 500

function safeInstance(instance) {
  return String(instance || 'dsh').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80)
}

export function journalFileFor(stateDir, instance) {
  return `${String(stateDir || '').replace(/[\\/]+$/, '')}/communication/adapter-${safeInstance(instance)}.json`
}

function emptyState(instance, generation) {
  return { version: VERSION, instance, generation, updatedAt: Date.now(), sessions: {}, attempts: {} }
}

function parseState(text, instance, generation) {
  try {
    const parsed = JSON.parse(text)
    if (!parsed || parsed.version !== VERSION || parsed.instance !== instance) return null
    return {
      version: VERSION,
      instance,
      generation: typeof parsed.generation === 'string' ? parsed.generation : generation,
      updatedAt: Number(parsed.updatedAt) || Date.now(),
      sessions: parsed.sessions && typeof parsed.sessions === 'object' ? parsed.sessions : {},
      attempts: parsed.attempts && typeof parsed.attempts === 'object' ? parsed.attempts : {},
    }
  } catch {
    return null
  }
}

export function createJournal({ file, instance, generation, now = Date.now, warn = () => {} } = {}) {
  const path = file || journalFileFor('', instance)
  let state = emptyState(instance, generation)
  let saveError = null

  function load() {
    try {
      const text = fs.readFileSync(path, 'utf8')
      const parsed = parseState(text, instance, generation)
      if (parsed) state = parsed
      else warn(`通信适配器日志读不懂，按新日志处理：${path}`)
    } catch (error) {
      if (error && error.code !== 'ENOENT') warn(`通信适配器日志读取失败（按新日志处理）：${error.message || error}`)
    }
    return state
  }

  function save() {
    try {
      state.updatedAt = now()
      state.version = VERSION
      state.instance = instance
      state.generation = generation
      writeAtomicUnique(path, JSON.stringify(state, null, 2))
      saveError = null
      return true
    } catch (error) {
      saveError = error
      warn(`通信适配器日志写入失败（内存继续）：${error.message || error}`)
      return false
    }
  }

  function prune() {
    const attempts = Object.values(state.attempts)
    if (attempts.length > MAX_ATTEMPTS) {
      attempts.sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0))
      const keep = new Set(attempts.slice(0, MAX_ATTEMPTS).map((row) => row.deliveryId))
      for (const id of Object.keys(state.attempts)) if (!keep.has(id)) delete state.attempts[id]
    }
    const sessions = Object.keys(state.sessions)
    if (sessions.length > MAX_SESSIONS) {
      sessions.sort((a, b) => Number(state.sessions[b]?.registeredAt || 0) - Number(state.sessions[a]?.registeredAt || 0))
      for (const id of sessions.slice(MAX_SESSIONS)) delete state.sessions[id]
    }
  }

  return {
    path,
    get generation() {
      return state.generation
    },
    get instance() {
      return state.instance
    },
    get saveError() {
      return saveError
    },
    load,
    save,
    /** 换上新实例代次，返回上一代的尝试快照（调用方据此对账）。 */
    adoptGeneration(nextGeneration) {
      const previous = { generation: state.generation, attempts: Object.values(state.attempts).map((row) => ({ ...row })) }
      state.generation = nextGeneration
      save()
      return previous
    },
    registerSession(sessionId, cwd) {
      if (!sessionId) return false
      const previous = state.sessions[sessionId]
      state.sessions[sessionId] = { cwd: cwd || previous?.cwd || '', registeredAt: previous?.registeredAt || now(), lastSeenAt: now() }
      prune()
      return save()
    },
    sessions() {
      return Object.keys(state.sessions).map((sessionId) => ({ sessionId, ...state.sessions[sessionId] }))
    },
    beginAttempt(record) {
      if (!record || !record.deliveryId) return false
      state.attempts[record.deliveryId] = {
        ...record,
        generation,
        createdAt: record.createdAt || now(),
        updatedAt: now(),
      }
      prune()
      return save()
    },
    updateAttempt(deliveryId, patch) {
      const current = state.attempts[deliveryId]
      if (!current) return false
      state.attempts[deliveryId] = { ...current, ...patch, generation, updatedAt: now() }
      return save()
    },
    attempt(deliveryId) {
      const row = state.attempts[deliveryId]
      return row ? { ...row } : null
    },
    attemptsByState(states) {
      const wanted = new Set(Array.isArray(states) ? states : [states])
      return Object.values(state.attempts).map((row) => ({ ...row })).filter((row) => wanted.has(row.state))
    },
    snapshot() {
      return JSON.parse(JSON.stringify(state))
    },
  }
}
