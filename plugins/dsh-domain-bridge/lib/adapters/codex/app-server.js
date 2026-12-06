import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as pause } from 'node:timers/promises'
import { VERSION } from '../../shared/text.js'

export async function connectAppServer({ cwd, executable = 'codex', handleToolCall }) {
  const child = spawn(executable, ['app-server', '--listen', 'stdio://'], {
    cwd, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true,
  })
  const lines = createInterface({ input: child.stdout })
  const pending = new Map()
  const completed = new Map()
  let requestId = 0
  let closed = false

  const write = (value) => child.stdin.write(JSON.stringify(value) + '\n')
  function stop() {
    if (closed) return
    closed = true
    for (const call of pending.values()) {
      clearTimeout(call.timer)
      call.reject(new Error('App Server connection closed'))
    }
    pending.clear()
  }
  child.once('close', stop)
  child.once('error', stop)
  child.stdin.on('error', stop)

  lines.on('line', (line) => {
    let message
    try { message = JSON.parse(line) } catch { return }
    if (message.id !== undefined && !message.method) {
      const call = pending.get(message.id)
      if (!call) return
      pending.delete(message.id)
      clearTimeout(call.timer)
      if (message.error) {
        const detail = String(message.error.message || '')
        const busy = call.method === 'thread/resume' && /already has an active writer/.test(detail)
        const missing = call.method === 'thread/read' && message.error.code === -32600 &&
          detail === 'thread not loaded: ' + call.threadId
        const error = new Error(busy ? 'Bound Codex thread already has an active writer' : `${call.method} failed (${message.error.code})`)
        if (busy) error.code = 'CODEX_THREAD_BUSY'
        if (missing) error.code = 'CODEX_THREAD_NOT_FOUND'
        call.reject(error)
      } else {
        try {
          call.onResult?.(message.result)
          call.resolve(message.result)
        } catch (error) { call.reject(error) }
      }
      return
    }
    if (message.method === 'turn/completed') {
      completed.set(`${message.params.threadId}:${message.params.turn.id}`, message.params.turn)
      if (completed.size > 32) completed.delete(completed.keys().next().value)
    }
    if (message.method && message.id !== undefined) {
      if (message.method !== 'item/tool/call' || !handleToolCall) {
        write({ id: message.id, error: { code: -32601, message: 'This relay handles only its configured tool calls' } })
        return
      }
      let receipt
      try { receipt = handleToolCall(message.params) } catch { receipt = { ok: false, reason: 'relay-tool-failed' } }
      write({ id: message.id, result: { success: receipt.ok, contentItems: [{ type: 'inputText', text: JSON.stringify(receipt) }] } })
    }
  })

  function request(method, params, onResult) {
    if (closed) return Promise.reject(new Error('App Server connection closed'))
    return new Promise((resolve, reject) => {
      const id = ++requestId
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${method} timed out`))
      }, 25_000)
      pending.set(id, { method, threadId: method === 'thread/read' ? params.threadId : null, resolve, reject, timer, onResult })
      write({ id, method, params })
    })
  }

  async function close() {
    lines.close()
    child.stdin.end()
    if (closed) return
    await Promise.race([
      new Promise((resolve) => child.once('close', resolve)),
      pause(2_000, undefined, { ref: false }).then(() => { if (!closed) child.kill() }),
    ])
  }

  async function turn(threadId, text, onStarted) {
    const result = await request('turn/start', { threadId, input: [{ type: 'text', text, text_elements: [] }] },
      (reply) => onStarted?.(reply.turn.id))
    const key = `${threadId}:${result.turn.id}`
    const deadline = Date.now() + 145_000
    while (!closed && Date.now() < deadline) {
      const terminal = completed.get(key)
      if (terminal) {
        completed.delete(key)
        return terminal
      }
      await pause(125)
    }
    throw new Error('No terminal Codex turn event')
  }

  try {
    await request('initialize', {
      clientInfo: { name: 'dsh_post_owner_relay', title: 'DSH Post Owner Relay', version: VERSION },
      capabilities: { experimentalApi: true },
    })
    write({ method: 'initialized' })
  } catch (error) {
    await close()
    throw error
  }
  return { request, turn, close }
}
