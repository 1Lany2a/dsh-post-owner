/**
 * run-all 的互斥闸（T16a-1，2026-11-02 体系主要求）。
 *
 * 为什么要有它：一次 `run-all` 不是"轻量巡检"——它要串起 19 个套件，其中最重的
 * `posts-concurrency` 会同时拉起 10 个 node 子进程，`registrations` 也 spawn 子进程。
 * 两份 `run-all` 并行时瞬时进程数翻倍，在 Windows 上会撞句柄/资源上限，
 * 表现成"跑一半随机红"——那种红是**假信号**：它不是代码坏了，而是跑法不对。
 * 所以这里不搞"尽力并发"，而是明确串行：检测到另一个 run-all 就在跑，立刻说清楚并 exit 2。
 *
 * 锁文件放系统临时目录（默认 `dsh-domain-bridge-runall.lock`）：放仓库里会被 git 看见、
 * 放部署目录里会被同步覆盖，临时目录才是"本机这一会儿谁在跑"的正确位置。
 * 测试用 `DSH_DOMAIN_BRIDGE_RUNALL_LOCK` 指到自己的临时根，避免踩到真锁。
 *
 * 三条纪律：
 *   1. **抢不到就退出，不排队、不并发**（exit 2 与"有用例失败"的 exit 1 区分开）；
 *   2. **残锁必须能接管**（持有者进程已死 / 文件坏掉 ⇒ 清掉再抢，绝不把仓库永久锁死）；
 *   3. **只释放自己的锁**（别人的锁一个字节都不动）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DEFAULT_LOCK = path.join(os.tmpdir(), 'dsh-domain-bridge-runall.lock')

/** 锁文件位置：默认在系统临时目录；测试可用环境变量指到自己的临时根。 */
export function lockFile() {
  const override = process.env.DSH_DOMAIN_BRIDGE_RUNALL_LOCK
  return override && override.trim() ? override : DEFAULT_LOCK
}

/** 读锁文件；不存在 / 不是合法 JSON / 不是对象 ⇒ null（读不懂一律当"没有可用信息"）。 */
export function readLock(file = lockFile()) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

/**
 * pid 还活着吗。
 * Windows 上 `process.kill(pid, 0)` 同样可靠：进程不存在抛 ESRCH，无权限抛 EPERM
 * （EPERM 说明进程**在**，只是不归我们管 ⇒ 仍算活着，不能抢它的锁）。
 */
export function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return Boolean(error && error.code === 'EPERM')
  }
}

/**
 * 抢锁。返回 `{ ok: true }` 或 `{ ok: false, holder }`（holder 可能为 null：锁文件刚被创建、
 * 内容还没写完，或文件彻底坏掉）。
 *
 * 这里有个**必须挡住**的窗口：`openSync(file,'wx')` 与 `writeSync(...)` 之间那一瞬间，
 * 文件已经存在但**是空的**。如果后来的进程把"空文件"一律当残锁接管，互斥就没了——
 * 两个进程会双双跑起来（2026-11-02 实测撞到过：`[0,0]` 两份全跑）。
 * 所以：读不出持有者时先**等一会儿再看**（别人正在写，几毫秒就写完）；
 * 只有"读不出持有者、而且文件已经躺了很久"才算残锁，才允许接管。
 *
 * 用 `wx`（O_CREAT|O_EXCL）+ 重读重试，而不是"先读后写"：创建即占有是原子的。
 */
const READ_RETRY_MS = 25
const READ_RETRIES = 8 // 最多等 200ms 让"正在创建"的锁写完
export const STALE_AFTER_MS = 2000 // 读不出持有者 + 文件存在超过这么久 ⇒ 才当残锁

/** 同步小睡（Node 里唯一可靠的同步等待：主线程阻塞在 Atomics 上，不占 CPU）。 */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

/** 锁文件已经躺了多久（毫秒）；拿不到就是 null。`--lock-check` 也用它区分"刚建好"与"真残锁"。 */
export function fileAgeMs(file) {
  try {
    return Date.now() - fs.statSync(file).mtimeMs
  } catch {
    return null
  }
}

export function acquireLock(meta = {}, file = lockFile()) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx')
      try {
        fs.writeSync(
          fd,
          JSON.stringify({ pid: process.pid, at: new Date().toISOString(), cwd: process.cwd(), ...meta }),
        )
      } finally {
        fs.closeSync(fd)
      }
      return { ok: true }
    } catch (error) {
      if (!error || error.code !== 'EEXIST') return { ok: false, error }
    }

    // 文件已存在：读持有者。读不出来可能只是"别人刚创建、内容还没落盘"，先给它一点时间。
    let holder = null
    for (let i = 0; i < READ_RETRIES; i += 1) {
      holder = readLock(file)
      if (holder) break
      if (!fs.existsSync(file)) break // 被放掉了 ⇒ 直接进下一轮重抢
      sleepSync(READ_RETRY_MS)
    }
    if (!fs.existsSync(file)) continue
    if (holder && alive(holder.pid)) return { ok: false, holder }
    if (!(holder && Number.isInteger(holder.pid))) {
      // 读不出可辨认的 pid：可能是残锁，也可能是"刚创建还没写完"。短的（<2s）**绝不抢**——
      // 抢正在初始化的锁就是把互斥拆了；躺久了才是真残锁。
      const age = fileAgeMs(file)
      if (age !== null && age < STALE_AFTER_MS) return { ok: false, holder: null }
    }
    // 到这里只有两种可能：pid 可辨认但进程已经死了，或这把空/坏锁已经躺了很久 ⇒ 当残锁接管。
    // 没有这一步，一次 Ctrl+C / 崩溃就会把仓库永久锁死。
    try {
      fs.rmSync(file, { force: true })
    } catch {
      /* 清不掉就只能下一轮再试 */
    }
  }
  return { ok: false, holder: readLock(file) }
}

/**
 * 释放锁。**只删自己那把**：文件里的 pid 不是本进程就原样留着（别人还在跑）。
 * 读不出持有者（坏文件）时也不动——删不认识的锁比留一把残锁危险得多。
 */
export function releaseLock(file = lockFile()) {
  const holder = readLock(file)
  if (!holder || holder.pid !== process.pid) return false
  try {
    fs.rmSync(file, { force: true })
    return true
  } catch {
    return false
  }
}

/** 任何退出路径都放锁（正常结束 / process.exit / 未捕获异常 / 信号）。 */
export function releaseOnExit(file = lockFile()) {
  process.on('exit', () => releaseLock(file))
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => {
      releaseLock(file)
      process.exit(130)
    })
  }
}

/** 把持有者信息摊成几行给人看（谁在跑、什么时候开始的、在哪个目录）。 */
export function describeHolder(holder) {
  if (!holder) {
    return [
      '  持有者：此刻读不出锁文件内容——最可能是另一个 run-all 刚建好锁、内容还没写完（几毫秒的事）',
      '  处理：再等几秒重试即可；如果一直这样，说明那把锁文件坏了，删掉它（或等 2 秒后由下一次 run-all 接管）',
    ]
  }
  return [
    `  持有者：pid ${holder.pid}${alive(holder.pid) ? '（仍在运行）' : '（已不在，属残锁）'}`,
    `  开始于：${holder.at ?? '(未记录)'}`,
    `  目录：${holder.cwd ?? '(未记录)'}`,
  ]
}

/** 抢不到锁时给用户看的整段说明（run-all 和测试共用同一份文案，避免两边说法不一致）。 */
export function busyNotice(holder, file = lockFile()) {
  return [
    '',
    '另一个 run-all 正在运行，请稍候。',
    ...describeHolder(holder),
    `  锁文件：${file}`,
    '  说明：一次 run-all 会拉起 10+ 个 node 子进程，两份并行会撞本机资源上限，',
    '        产生"跑一半随机红"的假信号。等它跑完再跑；若确认那个进程已经死了，',
    '        下一次 run-all 会自动接管残锁（也可以直接删掉上面那个锁文件）。',
  ].join('\n')
}
