/**
 * run-all 互斥闸专项（T16a-1，2026-11-02 体系主要求）。
 *
 * 背景：体系主第一次跑 `run-all` 时崩过一次（Node 断言转储、exit 1），什么都没改重跑就绿了。
 * 查下来隔离本身是干净的（每个套件各自 mkdtemp），但"两份 run-all 并行"这件事**本来就不该被允许**：
 * 一份会拉起 10+ 个 node 子进程，两份并行会撞本机资源上限，红的是跑法，不是代码。
 *
 * 这个套件钉住四件事：
 *   · **抢锁原子**：`wx` 创建即占有；占着的人还活着就抢不到（且给出是谁）；
 *   · **残锁能接管**：持有者进程已死 / 文件坏掉 ⇒ 下一次直接接管，绝不把仓库永久锁死；
 *   · **只放自己的锁**：别人的锁一个字节都不动；
 *   · **退出码分得清**：环境忙 = 退出码 2（且不跑任何套件），用例红 = 退出码 1。
 *
 * 隔离：所有锁文件都落在本套件自己的 mkdtemp 根里（`DSH_DOMAIN_BRIDGE_RUNALL_LOCK` 指过去），
 * 绝不碰系统临时目录里那把真锁——否则"跑测试"和"真有人跑 run-all"会互相干扰。
 */
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.dirname(here)
const runAll = path.join(here, 'run-all.mjs')
const lockModule = path.join(here, '_runall-lock.mjs')

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-runall-lock-'))
process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(ROOT, 'home')
fs.mkdirSync(process.env.DSH_DOMAIN_BRIDGE_HOME, { recursive: true })
const LOCK = path.join(ROOT, 'run.lock')
process.env.DSH_DOMAIN_BRIDGE_RUNALL_LOCK = LOCK

const { acquireLock, alive, busyNotice, describeHolder, lockFile, readLock, releaseLock, releaseOnExit } =
  await import(pathToFileURL(lockModule).href)

let passed = 0
let failed = 0
const failures = []
async function kase(id, title, fn) {
  try {
    await fn()
    passed += 1
    console.log(`[PASS] ${id} ${title}`)
  } catch (error) {
    failed += 1
    failures.push({ id, title, message: String(error && error.message ? error.message : error) })
    console.log(`[FAIL] ${id} ${title} — ${error && error.message ? error.message : String(error)}`)
  }
}
function ok(cond, message) {
  assert.ok(cond, message)
}
function eq(actual, expected, message) {
  assert.deepEqual(actual, expected, message)
}
function seedLock(holder) {
  fs.writeFileSync(LOCK, typeof holder === 'string' ? holder : JSON.stringify(holder), 'utf8')
}
function clearLock() {
  try {
    fs.rmSync(LOCK, { force: true })
  } catch {
    /* ignore */
  }
}
/** 把锁文件的 mtime 往前拨，模拟"很久以前留下的残锁"。 */
function backdate(file, msAgo) {
  const when = new Date(Date.now() - msAgo)
  fs.utimesSync(file, when, when)
}
/** 跑一次 run-all（只用来验证闸门本身，绝不真跑套件）。 */
function runAllCli(args = []) {
  const out = spawnSync(process.execPath, [runAll, ...args], {
    cwd: pluginDir,
    encoding: 'utf8',
    env: { ...process.env, DSH_DOMAIN_BRIDGE_RUNALL_LOCK: LOCK },
    timeout: 60_000,
  })
  return { code: out.status === null ? -1 : out.status, text: `${out.stdout ?? ''}${out.stderr ?? ''}` }
}

console.log(`[runall-lock] 锁文件位置：${LOCK}`)

// ---------------------------------------------------------------- A. 抢锁本身

await kase('A1', '首次抢锁成功，锁文件记下 pid / 时间 / 目录', async () => {
  clearLock()
  const result = acquireLock()
  eq(result.ok, true, '空着的时候必须抢得到')
  const holder = readLock()
  ok(holder !== null, '抢到后锁文件必须是可读 JSON')
  eq(holder.pid, process.pid, 'pid 必须是本进程')
  ok(typeof holder.at === 'string' && !Number.isNaN(Date.parse(holder.at)), 'at 必须是可解析的时间戳')
  eq(holder.cwd, process.cwd(), 'cwd 必须是抢锁时的工作目录')
  clearLock()
})

await kase('A2', '占着的人还活着 ⇒ 抢不到，并且说得出是谁', async () => {
  clearLock()
  const other = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 3000)'], { windowsHide: true })
  try {
    seedLock({ pid: other.pid, at: '2026-11-02T00:00:00.000Z', cwd: 'D:/somewhere' })
    const result = acquireLock()
    eq(result.ok, false, '别人活着的时候必须抢不到')
    eq(result.holder.pid, other.pid, '要回报持有者 pid（不能只说"忙"）')
    ok(describeHolder(result.holder).some((line) => line.includes('仍在运行')), '说明里要标出"仍在运行"')
    ok(readLock() !== null && readLock().pid === other.pid, '抢失败不许改写别人的锁')
  } finally {
    other.kill()
    clearLock()
  }
})

await kase('A3', '残锁（持有者进程已死）⇒ 直接接管，不锁死仓库', async () => {
  clearLock()
  seedLock({ pid: 999999, at: '2026-01-01T00:00:00.000Z', cwd: 'D:/gone' })
  eq(alive(999999), false, '前提：999999 这个 pid 不该存在')
  const result = acquireLock()
  eq(result.ok, true, '死 pid 的锁必须能被接管')
  eq(readLock().pid, process.pid, '接管后锁文件归本进程')
  clearLock()
})

await kase('A4', '坏文件、且已经躺了很久 ⇒ 当残锁接管', async () => {
  clearLock()
  seedLock('not json at all {{{')
  backdate(LOCK, 60_000)
  eq(readLock(), null, '读不懂就是 null（不抛）')
  const result = acquireLock()
  eq(result.ok, true, '读不出持有者、又躺了很久 ⇒ 接管')
  clearLock()
})

await kase('A5', '空文件、且已经躺了很久 ⇒ 当残锁接管', async () => {
  clearLock()
  seedLock('')
  backdate(LOCK, 60_000)
  const result = acquireLock()
  eq(result.ok, true, '空文件躺久了 ⇒ 接管')
  clearLock()
})

await kase('A6', 'pid 不是合法整数（字符串/负数/缺失）+ 躺久了 ⇒ 当残锁接管', async () => {
  for (const holder of [{ pid: 'abc' }, { pid: -1 }, { at: '2026-11-02T00:00:00.000Z' }, { pid: 0 }]) {
    clearLock()
    seedLock(holder)
    backdate(LOCK, 60_000)
    const result = acquireLock()
    eq(result.ok, true, `pid=${JSON.stringify(holder.pid)} 应被当作残锁接管`)
  }
  clearLock()
})

await kase('A7', '刚创建还没写完的空锁 ⇒ **不许抢**（互斥的关键窗口）', async () => {
  // 2026-11-02 实测事故：`openSync('wx')` 与 `writeSync` 之间文件是空的，
  // 后来的进程把这把"空锁"当残锁接管 ⇒ 两份 run-all 双双跑起来（退出码 [0,0]）。
  clearLock()
  seedLock('')
  const result = acquireLock()
  eq(result.ok, false, '刚建好、还没写完的锁绝不能抢')
  eq(result.holder, null, '抢不到但要如实说"读不出是谁"')
  ok(
    describeHolder(result.holder).some((line) => line.includes('刚建好锁')),
    '说明里要指出"刚建好、内容还没写完"这种可能',
  )
  eq(fs.existsSync(LOCK), true, '抢失败不许删别人的锁（哪怕它是空的）')
  clearLock()
})

await kase('A8', '刚写下的坏 JSON（可能是别人写到一半）⇒ 也不许抢', async () => {
  clearLock()
  seedLock('{"pid":')
  const result = acquireLock()
  eq(result.ok, false, '刚写一半的 JSON 与"残锁"看起来一样，但必须先当"别人正在写"')
  clearLock()
})

// ---------------------------------------------------------------- B. 放锁

await kase('B1', 'releaseLock 只放自己的：别人的锁一个字节都不动', async () => {
  clearLock()
  seedLock({ pid: 999999, at: '2026-01-01T00:00:00.000Z', cwd: 'D:/gone' })
  const before = fs.readFileSync(LOCK, 'utf8')
  eq(releaseLock(), false, '不是自己持有的锁，不许删')
  eq(fs.readFileSync(LOCK, 'utf8'), before, '别人的锁必须一字不动')
  clearLock()
})

await kase('B2', 'releaseLock 放自己的锁：文件消失', async () => {
  clearLock()
  acquireLock()
  eq(releaseLock(), true, '自己的锁要放得掉')
  eq(fs.existsSync(LOCK), false, '放锁后文件必须消失')
  eq(releaseLock(), false, '再放一次是幂等的 false（不是异常）')
})

await kase('B3', '读不懂的锁文件不许删（删不认识的锁比留残锁更危险）', async () => {
  clearLock()
  seedLock('garbage')
  const before = fs.readFileSync(LOCK, 'utf8')
  eq(releaseLock(), false, '读不出持有者 ⇒ 不删')
  eq(fs.readFileSync(LOCK, 'utf8'), before, '坏文件必须原样保留，交给下一次 run-all 接管')
  clearLock()
})

// ---------------------------------------------------------------- C. 退出码与文案

await kase('C1', '--lock-check 无锁 ⇒ exit 0，一句话说清楚', async () => {
  clearLock()
  const out = runAllCli(['--lock-check'])
  eq(out.code, 0, `无锁时 --lock-check 应 exit 0（实际 ${out.code}）`)
  ok(out.text.includes('没有 run-all 在跑'), '要明说没有人在跑')
  eq(fs.existsSync(LOCK), false, '--lock-check 只读，不许建锁')
})

await kase('C2', '--lock-check 活锁 ⇒ exit 2，报出是谁', async () => {
  clearLock()
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 5000)'], { windowsHide: true })
  try {
    seedLock({ pid: holder.pid, at: '2026-11-02T00:00:00.000Z', cwd: 'D:/somewhere' })
    const out = runAllCli(['--lock-check'])
    eq(out.code, 2, `活锁时 --lock-check 应为 2（实际 ${out.code}）`)
    ok(out.text.includes('另一个 run-all 正在运行，请稍候'), '文案必须与岗位间约定的那句一字不差')
    ok(out.text.includes(String(holder.pid)), '要报出持有者 pid')
  } finally {
    holder.kill()
    clearLock()
  }
})

await kase('C3', '--lock-check 残锁 ⇒ exit 0，并说明会被接管', async () => {
  clearLock()
  seedLock({ pid: 999999, at: '2026-01-01T00:00:00.000Z', cwd: 'D:/gone' })
  const out = runAllCli(['--lock-check'])
  eq(out.code, 0, '残锁不算"有人占着"，应 exit 0')
  ok(out.text.includes('残锁'), '要说明这是残锁')
  clearLock()
})

await kase('C3c', '--lock-check：锁文件刚建好但读不懂 ⇒ exit 2（可能是别人正在写）', async () => {
  // 体系主 2026-11-02 nit：旧版把"文件在但读不懂"混成一句"锁文件不存在或已释放"，说了半句假话。
  clearLock()
  seedLock('')
  const out = runAllCli(['--lock-check'])
  eq(out.code, 2, `刚建好、内容还没写完的锁现在跑会被判忙，--lock-check 就该 exit 2（实际 ${out.code}）`)
  ok(out.text.includes('锁文件存在但内容不可读'), '要把"存在但读不懂"单独说一句')
  ok(out.text.includes('正在启动'), '要说明最可能是别人正在启动')
  ok(!out.text.includes('锁文件不存在或已释放'), '不许再拿"不存在"那句糊弄存在的情况')
  clearLock()
})

await kase('C3d', '--lock-check：锁文件躺久了又读不懂 ⇒ exit 0（残锁，会被接管）', async () => {
  clearLock()
  seedLock('garbage garbage')
  backdate(LOCK, 60_000)
  const out = runAllCli(['--lock-check'])
  eq(out.code, 0, `躺久的坏锁下一次会被接管，--lock-check 应 exit 0（实际 ${out.code}）`)
  ok(out.text.includes('锁文件存在但内容不可读'), '仍然要如实说是"存在但读不懂"')
  ok(out.text.includes('残锁'), '要指出这是残锁')
  ok(out.text.includes('接管'), '要说明下一次 run-all 会接管')
  clearLock()
})

await kase('C4', '真跑 run-all 遇到活锁 ⇒ exit 2，且一个套件都不跑', async () => {
  clearLock()
  const holder = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], { windowsHide: true })
  try {
    seedLock({ pid: holder.pid, at: '2026-11-02T00:00:00.000Z', cwd: 'D:/somewhere' })
    const out = runAllCli([])
    eq(out.code, 2, `被占着时应 exit 2 而不是跑一半随机崩（实际 ${out.code}）`)
    ok(out.text.includes('另一个 run-all 正在运行，请稍候'), '必须打出那句话')
    ok(!out.text.includes('=== dsh-domain-bridge test suites'), '一个套件都不许跑（不许"先跑跑看"）')
    ok(!out.text.includes('用例合计'), '不许出现任何用例统计')
  } finally {
    holder.kill()
    clearLock()
  }
})

await kase('C5', 'busyNotice 文案包含持有者三要素（pid / 开始时间 / 目录）', async () => {
  const text = busyNotice({ pid: 4321, at: '2026-11-02T00:00:00.000Z', cwd: 'D:/elsewhere' })
  ok(text.includes('另一个 run-all 正在运行，请稍候'), '首句固定')
  ok(text.includes('4321'), '要有 pid')
  ok(text.includes('2026-11-02T00:00:00.000Z'), '要有开始时间')
  ok(text.includes('D:/elsewhere'), '要有目录')
  ok(text.includes(lockFile()), '要有锁文件路径（人好自己判断要不要删）')
})

// ---------------------------------------------------------------- D. 退出即放锁 / 并发只有一个赢家

const childSource = (mode) => `
import { pathToFileURL } from 'node:url'
const mod = await import(pathToFileURL(${JSON.stringify(lockModule)}).href)
mod.releaseOnExit()
const result = mod.acquireLock()
if (!result.ok) {
  console.log(JSON.stringify({ ok: false }))
  process.exit(0)
}
console.log(JSON.stringify({ ok: true, pid: process.pid }))
${mode === 'hold' ? 'setTimeout(() => { process.exit(0) }, 600)' : 'process.exit(0)'}
`
const childFile = path.join(ROOT, 'child.mjs')

await kase('D1', '子进程抢到锁后正常退出 ⇒ 锁被自动放掉（不留残锁）', async () => {
  clearLock()
  fs.writeFileSync(childFile, childSource('once'), 'utf8')
  const out = await new Promise((resolve) => {
    const child = spawn(process.execPath, [childFile], {
      windowsHide: true,
      env: { ...process.env, DSH_DOMAIN_BRIDGE_RUNALL_LOCK: LOCK },
    })
    let text = ''
    child.stdout.on('data', (chunk) => (text += chunk))
    child.stderr.on('data', (chunk) => (text += chunk))
    child.on('close', (code) => resolve({ code, text }))
  })
  eq(out.code, 0, '子进程应正常退出')
  ok(out.text.includes('"ok":true'), '子进程应抢到锁')
  eq(fs.existsSync(LOCK), false, 'exit 处理器必须把锁放掉')
})

await kase('D2', '5 个进程同时抢锁 ⇒ 恰好 1 个成功（其余当场退出，不排队）', async () => {
  clearLock()
  fs.writeFileSync(childFile, childSource('hold'), 'utf8')
  const results = await Promise.all(
    Array.from({ length: 5 }, () =>
      new Promise((resolve) => {
        const child = spawn(process.execPath, [childFile], {
          windowsHide: true,
          env: { ...process.env, DSH_DOMAIN_BRIDGE_RUNALL_LOCK: LOCK },
        })
        let text = ''
        child.stdout.on('data', (chunk) => (text += chunk))
        child.stderr.on('data', (chunk) => (text += chunk))
        child.on('close', (code) => resolve({ code, text }))
      }),
    ),
  )
  const winners = results.filter((item) => item.text.includes('"ok":true'))
  const losers = results.filter((item) => item.text.includes('"ok":false'))
  eq(winners.length, 1, `同一时刻只许一个赢家（实际 ${winners.length}）`)
  eq(losers.length, 4, '其余 4 个必须如实报"抢不到"（不是静默跑）')
  eq(results.every((item) => item.code === 0), true, '抢不到也是正常退出（exit 0），不是报错')
  eq(fs.existsSync(LOCK), false, '全部退出后锁必须被清掉')
})

// ---------------------------------------------------------------- 收尾

if (process.env.KEEP_TMP !== '1') {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

if (failures.length) {
  console.log('')
  console.log('--- 失败明细 ---')
  for (const item of failures) console.log(`${item.id} ${item.title}\n  ${item.message}`)
}
console.log(`[runall-lock] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
