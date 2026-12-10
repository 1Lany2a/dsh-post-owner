
import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { readBook } from '../../core/posts.js'
import { desktopRelayBindings } from './relay-store.js'

const REQUEST = /^([0-9a-f-]{36})\.request$/
const ARTIFACT = /^[0-9a-f-]{36}\.(request|working|response|tmp)$/
const REQUEST_BYTES = 160_000
const RESPONSE_BYTES = 2_800_000
const TTL_MS = 20_000

const directory = (stateDir) => path.join(stateDir, 'communication', 'codex-commands')
const errorCode = (reason) => ({ ok: false, reason })

async function writeJson(file, value) {
  const temporary = path.join(path.dirname(file), randomUUID() + '.tmp')
  await fs.writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 })
  try { await fs.rename(temporary, file) }
  finally { await remove(temporary) }
}

async function remove(file) {
  await fs.unlink(file).catch(() => {})
}

async function readJson(file, maxBytes) {
  const stat = await fs.lstat(file)
  if (!stat.isFile() || stat.size > maxBytes) return null
  return JSON.parse(await fs.readFile(file, 'utf8'))
}

/** Local IPC under the same OS account as the ledger. The CLI has no core token. */
export async function submitCodexCommunication(stateDir, binding, action, args, { timeoutMs = 9000 } = {}) {
  const dir = directory(stateDir)
  const id = randomUUID()
  const input = path.join(dir, id + '.request')
  const output = path.join(dir, id + '.response')
  try {
    await fs.mkdir(dir, { recursive: true, mode: 0o700 })
    const command = {
      threadId: binding.threadId, postId: binding.postId, assignment: binding.operationId,
      deadline: Date.now() + timeoutMs, action, args,
    }
    if (Buffer.byteLength(JSON.stringify(command)) > REQUEST_BYTES) return errorCode('codex-command-too-large')
    await writeJson(input, command)
    while (Date.now() < command.deadline) {
      try {
        return await readJson(output, RESPONSE_BYTES) || errorCode('invalid-codex-response')
      } catch (error) {
        if (error.code !== 'ENOENT') return errorCode('invalid-codex-response')
      }
      await delay(100)
    }
    return { ...errorCode('communication-receipt-timeout'), operationId: args?.operationId ?? null }
  } catch {
    return errorCode('codex-command-unavailable')
  } finally {
    await Promise.all([remove(input), remove(output)])
  }
}

/** The bridge re-resolves the current verified assignment for every operation. */
export function startCodexCommunication({ stateDir, adapter, warn = () => {} }) {
  const dir = directory(stateDir)
  let active = false
  let stopped = false
  let lastSweep = 0

  async function handle(request) {
    if (!request || !Number.isFinite(request.deadline) || request.deadline < Date.now() ||
        request.deadline > Date.now() + TTL_MS) return errorCode('codex-command-expired')
    const ledger = readBook(stateDir)
    if (!ledger.ok) return errorCode('ledger-unreadable')
    const binding = desktopRelayBindings(ledger.book).find((item) =>
      item.postId === request.postId && item.threadId === request.threadId && item.operationId === request.assignment)
    if (!binding) return errorCode('codex-assignment-changed')
    const exec = { agent: { id: binding.actorId }, postAssignment: { postId: binding.postId, tenure: binding.operationId } }
    const args = request.args
    if (request.action === 'send') {
      // Sending always uses a post address and core routing, including star forwarding.
      if (typeof args?.target !== 'string' || !args.target.includes(':') || !args.operationId) {
        return errorCode('invalid-codex-send')
      }
      if (args.policy !== undefined && !['queue', 'wake'].includes(args.policy)) return errorCode('invalid-codex-send-policy')
      return adapter.send({ exec, args })
    }
    if (request.action === 'receive' || request.action === 'inbox') {
      const limit = Number.isSafeInteger(args?.limit) ? Math.max(1, Math.min(20, args.limit)) : 10
      return adapter.messages({ exec, args: { box: 'inbox', pending: request.action === 'receive', limit } })
    }
    if (request.action === 'ack') {
      if (!args?.messageId || !args.operationId) return errorCode('invalid-codex-ack')
      return adapter.ack({ exec, args })
    }
    return errorCode('invalid-codex-command')
  }

  async function sweep(names, now) {
    for (const name of names) {
      if (!ARTIFACT.test(name)) continue
      const file = path.join(dir, name)
      const stat = await fs.lstat(file).catch(() => null)
      if (stat && now - stat.mtimeMs > TTL_MS * 3) await remove(file)
    }
  }

  async function tick() {
    if (active || stopped) return
    active = true
    try {
      const names = await fs.readdir(dir).catch((error) => {
        if (error.code === 'ENOENT') return []
        throw error
      })
      for (const name of names.filter((value) => REQUEST.test(value)).slice(0, 12)) {
        if (stopped) break
        const id = REQUEST.exec(name)[1]
        const working = path.join(dir, id + '.working')
        try { await fs.rename(path.join(dir, name), working) }
        catch (error) { if (error.code === 'ENOENT') continue; throw error }
        try {
          const request = await readJson(working, REQUEST_BYTES).catch(() => null)
          const result = await handle(request)
          if (Number.isFinite(request?.deadline) && request.deadline >= Date.now()) {
            await writeJson(path.join(dir, id + '.response'), result)
          }
        } finally { await remove(working) }
      }
      const now = Date.now()
      if (names.length && now - lastSweep >= TTL_MS) {
        lastSweep = now
        await sweep(names, now)
      }
    } finally { active = false }
  }

  const timer = setInterval(() => { void tick().catch(() => warn('Codex communication command processing failed')) }, 250)
  timer.unref()
  return () => { stopped = true; clearInterval(timer) }
}
