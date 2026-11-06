/**
 * F4 锁专项（2026-11-06）：把两套重复的进程间锁合并成 fsx.js 唯一实现之后，
 * 这套件钉住新契约——**载荷 schema 2 / 死锁整包二次比对 / foreign host 不接管 / 旧锁兼容**，
 * 外加 `writeAtomicUnique` 不留 tmp、并发不丢写。
 *
 * 为什么单独一套：锁的失效方式是"静默"的（pid 复用 ⇒ 永远接管不了 ⇒ 每次 transact 等满
 * 300ms 后报 LEDGER_CORRUPTED），既有套件里没有任何一条会在它坏掉时变红。这里逐条钉住，
 * 特别是**二次比对**：注入"读一次就变"的锁文件，断言接管必须放弃而不是删掉别人的锁。
 *
 * 隔离：所有锁/数据都落在本套件自己的 mkdtemp 根里，绝不碰真实 state；
 * 跨进程用例起的是真 node 子进程（各自 import 本仓 fsx.js）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.dirname(here)
const fsxPath = path.join(pluginDir, 'lib', 'core', 'fsx.js')
const fsxUrl = pathToFileURL(fsxPath).href

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-f4-lock-'))
// 隔离 <home>：fsx.js 本身只用 messageOf，但 shared.js 会在加载时按这个变量解析路径。
process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(root, 'home')

const { withDomainsLock, withFileLock, writeAtomicUnique } = await import(fsxUrl)

const LOCAL_HOST = os.hostname()

// ------------------------------------------------------------------ 计数器
let passed = 0
let failed = 0
const failures = []
const preview = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  const flat = String(text ?? '').replace(/\s+/g, ' ')
  return flat.length > 120 ? `${flat.slice(0, 120)}…` : flat
}

function ok(cond, message) {
  if (cond) {
    passed += 1
    console.log(`  [PASS] ${message}`)
  } else {
    failed += 1
    failures.push(message)
    console.log(`  [FAIL] ${message}`)
  }
}

function eq(actual, expected, message) {
  ok(Object.is(actual, expected), expected === actual ? message : `${message}（期望 ${preview(expected)}，实际 ${preview(actual)}）`)
}

/** 一条"场景"包住若干断言；场景自己抛错也算失败（否则一个异常会让整份报告失真）。 */
async function kase(title, fn) {
  console.log(`\n▶ ${title}`)
  try {
    await fn()
  } catch (error) {
    failed += 1
    failures.push(`${title}：${error?.stack || error?.message || error}`)
    console.log(`  [FAIL] 场景抛出：${error?.message || error}`)
  }
}

const lockOf = (file) => `${file}.lock`

function writeLock(file, payload) {
  fs.writeFileSync(lockOf(file), typeof payload === 'string' ? payload : JSON.stringify(payload), 'utf8')
}

function readLock(file) {
  try {
    return fs.readFileSync(lockOf(file), 'utf8')
  } catch {
    return null
  }
}

function lockExists(file) {
  return fs.existsSync(lockOf(file))
}

function tmpLeftovers(dir) {
  return fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))
}

/** 起一个 node 子进程跑临时脚本，回 `{code, stdout, stderr}`。 */
function runChild(scriptPath, args) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [scriptPath, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.on('error', (error) => resolve({ code: -1, stdout, stderr: String(error?.message || error) }))
    child.on('close', (code) => resolve({ code, stdout, stderr }))
  })
}

/** 子进程脚本：mode=lock 取锁后追加一行；mode=write 直接原子写一整版内容。 */
const CHILD = `
import { appendFileSync } from 'node:fs'

const fsx = await import(process.argv[2])
const mode = process.argv[3]

if (mode === 'lock') {
  const file = process.argv[4]
  const shared = process.argv[5]
  const tag = process.argv[6]
  const locked = fsx.withDomainsLock(file, () => {
    appendFileSync(shared, tag + '\\n', 'utf8')
    return tag
  })
  process.stdout.write(JSON.stringify({ ok: locked.ok, reason: locked.reason ?? null, value: locked.value ?? null }))
} else {
  const target = process.argv[4]
  const body = process.argv[5]
  const written = fsx.writeAtomicUnique(target, body)
  process.stdout.write(JSON.stringify({ ok: true, bytes: written.bytes }))
}
`

const childScript = path.join(root, 'child.mjs')
fs.writeFileSync(childScript, CHILD, 'utf8')

try {
  // ---------------------------------------------------------------- 1. 基本互斥（不可重入）
  await kase('1. 不可重入：同一文件嵌套取锁 ⇒ 内侧 locked', () => {
    const file = path.join(root, 'nested.json')
    const outer = withDomainsLock(file, () => {
      const inner = withDomainsLock(file, () => 'inner')
      eq(inner.ok, false, '内侧取锁必须失败')
      eq(inner.reason, 'locked', "内侧失败原因必须是 'locked'")
      eq(lockExists(file), true, '内侧失败时外侧那把锁必须还在')
      return 'outer'
    })
    eq(outer.ok, true, '外侧取锁必须成功')
    eq(outer.value, 'outer', '外侧回调的返回值必须原样带回')
    eq(lockExists(file), false, '外侧释放后锁文件必须消失')
  })

  // ---------------------------------------------------------------- 2. 正常取放 + 载荷形状
  await kase('2. 正常取放：取锁→回调→锁消失→再取成功，且载荷是 schema 2', () => {
    const file = path.join(root, 'normal.json')
    let sawPayload = null
    const first = withDomainsLock(file, () => {
      sawPayload = JSON.parse(readLock(file))
      return 'first'
    })
    eq(first.ok, true, '第一次取锁必须成功')
    eq(first.value, 'first', '回调返回值必须带回')
    eq(lockExists(file), false, '回调结束后锁文件必须消失（只删自己的锁）')

    ok(sawPayload !== null, '持锁期间必须能读到锁文件')
    eq(sawPayload?.pid, process.pid, '锁载荷 pid 必须是本进程')
    eq(sawPayload?.host, LOCAL_HOST, '锁载荷 host 必须是本机 hostname')
    ok(typeof sawPayload?.instanceId === 'string' && /^inst-[0-9a-f]{8}$/.test(sawPayload.instanceId),
      `锁载荷必须有稳定随机 instanceId（实际 ${preview(sawPayload?.instanceId)}）`)
    eq(sawPayload?.schema, 2, '锁载荷 schema 必须是 2')
    ok(typeof sawPayload?.at === 'string' && sawPayload.at.length > 0, '锁载荷必须有 at 时间戳')

    const second = withDomainsLock(file, () => 'second')
    eq(second.ok, true, '第二次取锁必须成功（前一把已释放）')
    eq(lockExists(file), false, '第二次释放后锁文件也必须消失')
  })

  // ---------------------------------------------------------------- 3. 只删自己的锁
  await kase('3. 只删自己的锁：内容被改过 ⇒ 我的 fn 结束后不许删', () => {
    const file = path.join(root, 'not-mine.json')
    const foreign = JSON.stringify({ pid: process.pid + 1, host: LOCAL_HOST, instanceId: 'inst-deadbeef', at: new Date().toISOString(), schema: 2 })
    const locked = withDomainsLock(file, () => {
      fs.writeFileSync(lockOf(file), foreign, 'utf8')
      return 'done'
    })
    eq(locked.ok, true, '取锁与回调本身应成功')
    eq(lockExists(file), true, '锁内容已变 ⇒ 释放时不许删（文件必须还在）')
    eq(readLock(file), foreign, '别人的锁必须一个字节都没被改')
  })

  // ---------------------------------------------------------------- 4. 死 pid 接管
  await kase('4. 死 pid 接管：payload 的 pid 已死 ⇒ 必须接管且回调真的执行', () => {
    const file = path.join(root, 'dead-pid.json')
    writeLock(file, { pid: 999999, host: LOCAL_HOST, instanceId: 'inst-0000dead', at: new Date().toISOString(), schema: 2 })
    let ran = 0
    const locked = withDomainsLock(file, () => {
      ran += 1
      return 'took-over'
    })
    eq(locked.ok, true, '死锁必须被接管')
    eq(locked.value, 'took-over', '接管后回调的返回值必须带回')
    eq(ran, 1, '接管后回调必须真的执行了一次')
    eq(lockExists(file), false, '接管并释放后锁文件必须消失')
  })

  // ---------------------------------------------------------------- 5. 活 pid 不接管
  await kase('5. 活 pid 不接管：pid 是本进程（活着）⇒ locked 且锁文件不动', () => {
    const file = path.join(root, 'live-pid.json')
    const alive = JSON.stringify({ pid: process.pid, host: LOCAL_HOST, instanceId: 'inst-11111111', at: new Date().toISOString(), schema: 2 })
    writeLock(file, alive)
    const locked = withDomainsLock(file, () => 'must-not-run')
    eq(locked.ok, false, '活锁必须抢不到')
    eq(locked.reason, 'locked', "活锁的 reason 必须是 'locked'")
    eq(lockExists(file), true, '活锁文件绝不能被删')
    eq(readLock(file), alive, '活锁内容绝不能被改')
  })

  // ---------------------------------------------------------------- 6. 读不懂的锁不接管
  await kase('6. 读不懂的锁不接管：not json ⇒ locked 且锁文件仍在', () => {
    const file = path.join(root, 'garbage.json')
    writeLock(file, 'not json')
    const locked = withDomainsLock(file, () => 'must-not-run')
    eq(locked.ok, false, '坏锁必须抢不到')
    eq(locked.reason, 'locked', "坏锁的 reason 必须是 'locked'")
    eq(lockExists(file), true, '坏锁文件绝不能被删')
    eq(readLock(file), 'not json', '坏锁内容必须原样保留')
  })

  // ---------------------------------------------------------------- 7. 二次比对（读一次就变）
  await kase('7. 二次比对：两次读取原文不等 ⇒ 放弃删除，回 locked', () => {
    const file = path.join(root, 'changed-during-takeover.json')
    const first = JSON.stringify({ pid: 999999, host: LOCAL_HOST, instanceId: 'inst-aaaaaaaa', at: '2026-01-01T00:00:00.000Z', schema: 2 })
    // 第二次读到的"别人刚接管的新锁"：pid 同样是死的，只有原文不同——只比 pid 的老实现会误删。
    const second = JSON.stringify({ pid: 999998, host: LOCAL_HOST, instanceId: 'inst-bbbbbbbb', at: '2026-01-01T00:00:01.000Z', schema: 2 })
    writeLock(file, first)

    const lockPath = lockOf(file)
    const realRead = fs.readFileSync
    let lockReads = 0
    // 注入点：只对本用例的锁文件生效，且严格 try/finally 还原；
    // 第一次读给原文，之后读给"被改写过"的原文——正好走 takeover 的二次比对分支。
    fs.readFileSync = function patchedRead(target, ...rest) {
      if (String(target) === lockPath) {
        lockReads += 1
        return lockReads === 1 ? first : second
      }
      return realRead.call(fs, target, ...rest)
    }
    let locked = null
    try {
      locked = withDomainsLock(file, () => 'must-not-run')
    } finally {
      fs.readFileSync = realRead
    }

    ok(lockReads >= 2, `接管路径必须读两次锁原文（实际 ${lockReads} 次）`)
    eq(locked?.ok, false, '原文不一致时必须抢不到')
    eq(locked?.reason, 'locked', "原文不一致时 reason 必须是 'locked'")
    ok(/两次读取/.test(String(locked?.error)), `error 必须说清是"两次读取不一致"（实际 ${preview(locked?.error)}）`)
    eq(lockExists(file), true, '原文不一致时绝不许删锁')
  })

  // ---------------------------------------------------------------- 8. 旧锁兼容
  await kase('8. 旧锁兼容：只有 {pid, at}（无 host/schema/instanceId）⇒ 照样接管', () => {
    const file = path.join(root, 'legacy.json')
    writeLock(file, { pid: 999999, at: new Date().toISOString() })
    let ran = 0
    const locked = withDomainsLock(file, () => {
      ran += 1
      return 'legacy-taken'
    })
    eq(locked.ok, true, '旧锁（schema 1）必须能被接管')
    eq(locked.value, 'legacy-taken', '旧锁接管后回调返回值必须带回')
    eq(ran, 1, '旧锁接管后回调必须真的执行')
    eq(lockExists(file), false, '旧锁接管并释放后锁文件必须消失')
  })

  // ---------------------------------------------------------------- 9. foreign host 不接管
  await kase('9. foreign host 不接管：host 不是本机 ⇒ foreign-host 且锁文件仍在', () => {
    const file = path.join(root, 'foreign.json')
    const foreign = JSON.stringify({ pid: 999999, host: 'some-other-machine', instanceId: 'inst-cccccccc', at: new Date().toISOString(), schema: 2 })
    writeLock(file, foreign)
    let ran = 0
    const locked = withDomainsLock(file, () => {
      ran += 1
      return 'must-not-run'
    })
    eq(locked.ok, false, '外来主机的锁必须抢不到')
    eq(locked.reason, 'foreign-host', "reason 必须是 'foreign-host'")
    ok(/另一台主机/.test(String(locked.error)) && /不支持跨主机/.test(String(locked.error)),
      `error 必须讲清"另一台主机持有、不接管"（实际 ${preview(locked.error)}）`)
    eq(ran, 0, '外来主机的锁绝不执行我们的回调')
    eq(lockExists(file), true, '外来主机的锁文件绝不能被删')
    eq(readLock(file), foreign, '外来主机的锁内容必须原样保留')
  })

  // ---------------------------------------------------------------- 10. 跨进程互斥
  await kase('10. 跨进程互斥：3 个真子进程同一把锁各追加一行 ⇒ 行数 == 进程数', async () => {
    const file = path.join(root, 'cross.json')
    const shared = path.join(root, 'cross.out')
    fs.writeFileSync(shared, '', 'utf8')
    const tags = ['p1', 'p2', 'p3']
    const results = await Promise.all(
      tags.map((tag) => runChild(childScript, [fsxUrl, 'lock', file, shared, tag])),
    )
    for (let i = 0; i < results.length; i += 1) {
      const result = results[i]
      let parsed = null
      try {
        parsed = JSON.parse(result.stdout)
      } catch {
        parsed = null
      }
      eq(result.code, 0, `子进程 ${tags[i]} 退出码必须是 0（stderr=${preview(result.stderr)}）`)
      eq(parsed?.ok, true, `子进程 ${tags[i]} 取锁必须成功（回执=${preview(result.stdout)}）`)
      eq(parsed?.value, tags[i], `子进程 ${tags[i]} 回调返回值必须是自己的 tag`)
    }
    const lines = fs.readFileSync(shared, 'utf8').split('\n').filter(Boolean)
    eq(lines.length, tags.length, '追加行数必须等于子进程数（没有交错丢写）')
    eq(lines.slice().sort().join(','), tags.slice().sort().join(','), '每行都必须来自不同子进程（无覆盖）')
    eq(lockExists(file), false, '所有子进程结束后锁文件必须消失')
  })

  // ---------------------------------------------------------------- 11. writeAtomicUnique 不留 tmp
  await kase('11. writeAtomicUnique 不留 .tmp', () => {
    const dir = path.join(root, 'atomic-clean')
    fs.mkdirSync(dir, { recursive: true })
    const target = path.join(dir, 'book.json')
    const written = writeAtomicUnique(target, '{"ok":true}\n')
    eq(written.bytes, Buffer.byteLength('{"ok":true}\n', 'utf8'), 'bytes 必须是写入字节数')
    eq(fs.readFileSync(target, 'utf8'), '{"ok":true}\n', '目标文件内容必须正确')
    eq(tmpLeftovers(dir).length, 0, '写完不许留 .tmp')
    eq(fs.readdirSync(dir).join(','), 'book.json', '目录里只应有目标文件')
    let threw = false
    try {
      writeAtomicUnique('', 'x')
    } catch {
      threw = true
    }
    eq(threw, true, '空路径必须照旧抛错（writeAtomicUnique 是故意抛错的）')
  })

  // ---------------------------------------------------------------- 12. writeAtomicUnique 并发不丢写
  await kase('12. writeAtomicUnique 并发不丢写：3 个子进程各写一整版 ⇒ 内容是其中某一整版', async () => {
    const dir = path.join(root, 'atomic-race')
    fs.mkdirSync(dir, { recursive: true })
    const target = path.join(dir, 'race.json')
    const bodies = ['p1', 'p2', 'p3'].map((tag) => JSON.stringify({ version: tag, pad: 'x'.repeat(2000) }))
    const results = await Promise.all(
      bodies.map((body) => runChild(childScript, [fsxUrl, 'write', target, body])),
    )
    for (let i = 0; i < results.length; i += 1) {
      eq(results[i].code, 0, `写入子进程 ${i + 1} 退出码必须是 0（stderr=${preview(results[i].stderr)}）`)
      ok(/"ok":true/.test(results[i].stdout), `写入子进程 ${i + 1} 必须回报成功（回执=${preview(results[i].stdout)}）`)
    }
    const actual = fs.readFileSync(target, 'utf8')
    ok(bodies.includes(actual), `最终文件必须是某一个完整版本（实际长度 ${actual.length}，前 40 字 ${preview(actual)}）`)
    ok(bodies.includes(actual) ? actual === bodies[bodies.indexOf(actual)] : false, '最终内容不许被拼接/截断')
    eq(tmpLeftovers(dir).length, 0, '并发写完不许留 .tmp')
    eq(fs.readdirSync(dir).join(','), 'race.json', '目录里只应有目标文件')
  })

  // ---------------------------------------------------------------- 13. withFileLock 契约不变
  await kase('13. withFileLock 与 withDomainsLock 同一份实现：契约逐字相同', () => {
    const file = path.join(root, 'file-lock.json')
    const result = withFileLock(file, () => 'locked-value')
    eq(result.ok, true, 'withFileLock 取锁应成功')
    eq(result.value, 'locked-value', 'withFileLock 回调返回值必须带回')
    eq(lockExists(file), false, 'withFileLock 释放后锁文件必须消失')
    const bad = withFileLock(file)
    eq(bad.ok, false, "缺函数必须照旧回 ok:false")
    eq(bad.reason, 'no-function', "缺函数的 reason 必须是 'no-function'")
    const nested = withFileLock(file, () => withFileLock(file, () => 'inner'))
    eq(nested.ok, true, '外层 withFileLock 必须成功')
    eq(nested.value.ok, false, '内层 withFileLock 必须失败（不可重入）')
    eq(nested.value.reason, 'locked', "内层 reason 必须是 'locked'")
  })
} finally {
  try {
    fs.rmSync(root, { recursive: true, force: true })
  } catch {
    /* best effort：清理失败不影响判定 */
  }
}

if (failures.length) {
  console.log('')
  console.log('--- 失败明细 ---')
  for (const line of failures) console.log(`· ${line}`)
}
console.log(`[f4-lock] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exit(failed ? 1 : 0)
