import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { fileURLToPath } from 'node:url'

const servicePath = fileURLToPath(new URL('../../../../bin/comm-service.mjs', import.meta.url))
const tokenEnv = 'DSH_MANAGED_COMM_TOKEN'
const userGatewayTokenEnv = 'DSH_MANAGED_COMM_USER_TOKEN'

export function usesManagedCommunication(raw) {
  return raw?.enabled !== false && raw?.managed === true && !String(raw.endpoint ?? '').trim()
}

export function startManagedCommunication(raw, stateDir, warn) {
  const env = {
    [tokenEnv]: randomBytes(32).toString('hex'),
    [userGatewayTokenEnv]: randomBytes(32).toString('hex'),
  }
  // Supply only the managed configuration and the platform variables the runtime needs.
  const childEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    /^(PATH|SYSTEMROOT|WINDIR|SYSTEMDRIVE|TEMP|TMP|TMPDIR)$/i.test(key)))
  const child = fork(servicePath, [
    '--state-dir', stateDir, '--host', '127.0.0.1', '--port', '0',
    '--token-env', tokenEnv, '--user-gateway-token-env', userGatewayTokenEnv,
  ], {
    execArgv: [], windowsHide: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    env: { ...childEnv, ...env, ELECTRON_RUN_AS_NODE: '1', DSH_COMM_MANAGED_CHILD: '1' },
  })

  let stopping = false
  const stop = () => {
    if (stopping || child.exitCode !== null || child.signalCode !== null) return
    stopping = true
    if (child.connected) child.disconnect()
    const timer = setTimeout(() => child.kill(), 4000)
    timer.unref()
    child.once('exit', () => clearTimeout(timer))
  }

  return new Promise((resolve, reject) => {
    let ready = false
    const fail = (error) => {
      clearTimeout(timer)
      stop()
      reject(error)
    }
    const timer = setTimeout(() => fail(new Error('managed communication startup timed out')), 8000)
    child.on('error', (error) => {
      if (!ready) fail(error)
      else if (!stopping) warn('managed communication process failed')
    })
    child.once('exit', (code) => {
      if (!ready) fail(new Error('managed communication exited during startup (' + code + ')'))
      else if (!stopping) warn('managed communication stopped unexpectedly; restart DSH to reconnect')
    })
    child.once('message', (message) => {
      if (message?.type !== 'managed-communication-ready' ||
          !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(message.endpoint)) {
        fail(new Error('managed communication returned an invalid startup response'))
        return
      }
      clearTimeout(timer)
      ready = true
      resolve({
        config: { ...raw, endpoint: message.endpoint, tokenEnv, userGatewayTokenEnv, autoDeliver: raw.autoDeliver ?? false },
        env,
        stop,
      })
    })
  })
}
