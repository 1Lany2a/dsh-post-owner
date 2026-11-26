import { randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { connectAppServer } from './app-server.js'
import { isCodexThreadId } from './relay-store.js'

const pipeRoot = '\\\\.\\pipe\\'
const toolName = 'send_message_to_thread'
const maxFrameSize = 8 * 1024 * 1024

async function connectDesktopAppServer() {
  if (process.platform !== 'win32') throw new Error('Codex Desktop transport unavailable')
  try { return await connectAppServer({}) } catch {
    // The desktop installation can exist without adding its bundled CLI to PATH.
    const localAppData = process.env.LOCALAPPDATA
    if (!localAppData) throw new Error('Codex executable unavailable')
    const bin = path.join(localAppData, 'OpenAI', 'Codex', 'bin')
    const installed = fs.readdirSync(bin).map((entry) => path.join(bin, entry, 'codex.exe')).filter((file) => fs.existsSync(file))
    if (installed.length !== 1) throw new Error('Codex executable unavailable')
    return connectAppServer({ executable: installed[0] })
  }
}

export async function desktopThreadState(threadId, connect = connectDesktopAppServer) {
  if (!isCodexThreadId(threadId)) return 'ineligible'
  let connection
  try {
    connection = await connect()
    const { thread } = await connection.request('thread/read', { threadId, includeTurns: false })
    if (thread?.id !== threadId || thread.ephemeral !== false || typeof thread.path !== 'string') return 'ineligible'
    if (/[\\/]archived_sessions[\\/]/i.test(thread.path)) return 'archived'
    return thread.canAcceptDirectInput === false ? 'ineligible' : 'available'
  } catch (error) {
    return error?.code === 'CODEX_THREAD_NOT_FOUND' ? 'missing' : 'unavailable'
  } finally {
    await connection?.close()
  }
}

export async function verifyDesktopThread(threadId) {
  return await desktopThreadState(threadId) === 'available'
}

function desktopRpc(pipe, method, params, timeout) {
  const payload = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }))
  const frame = Buffer.alloc(4 + payload.length)
  frame.writeUInt32LE(payload.length)
  payload.copy(frame, 4)
  return new Promise((resolve) => {
    const socket = net.createConnection(pipeRoot + pipe)
    let received = Buffer.alloc(0)
    let submitted = false
    const timer = setTimeout(() => finish(), timeout)
    function finish(response) {
      clearTimeout(timer)
      socket.destroy()
      resolve({ response, submitted })
    }
    socket.once('connect', () => {
      submitted = true
      socket.write(frame)
    })
    socket.once('error', () => finish())
    socket.once('end', () => finish())
    socket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk])
      if (received.length < 4) return
      const size = received.readUInt32LE()
      if (size > maxFrameSize) return finish()
      if (received.length < size + 4) return
      try { finish(JSON.parse(received.subarray(4, size + 4))) } catch { finish() }
    })
  })
}

export async function findDesktopSender() {
  if (process.platform !== 'win32') return null
  let pipes
  try { pipes = fs.readdirSync(pipeRoot).filter((name) => name.startsWith('codex-app-tools-')) } catch { return null }
  const candidates = await Promise.all(pipes.map(async (pipe) => {
    const { response } = await desktopRpc(pipe, 'tools/list', { threadStartKind: 'all' }, 1500)
    return response?.result?.tools?.some((tool) => tool.namespace === 'codex_app' && tool.name === toolName) ? pipe : null
  }))
  const matches = candidates.filter(Boolean)
  if (matches.length !== 1) return null

  return async (threadId, prompt) => {
    const callId = 'dsh-post-owner-' + randomUUID()
    const { response, submitted } = await desktopRpc(matches[0], 'tools/call', {
      namespace: 'codex_app', tool: toolName, callerSource: 'codex',
      callId, threadId, turnId: callId, arguments: { threadId, hostId: 'local', prompt },
    }, 15_000)
    if (!submitted) return 'unavailable'
    const result = response?.result
    try {
      const receipt = result?.contentItems?.find((item) => item.type === 'inputText')
      if (result?.success === true && JSON.parse(receipt.text).threadId === threadId) return 'accepted'
    } catch {}
    return 'unconfirmed'
  }
}
