/**
 * T5 并发与幂等专项测试 —— CLI（`bin/post-owner.mjs`）接入**同一套**原语与锁。
 *
 * 验收口径（SPEC §5 T5）：
 *   · **100 并发认领只 1 成功**（真·多进程，不是同进程 Promise.all）；
 *   · 重复提交 10 次结果一致（operationId 幂等回放，不产生第二次写入）；
 *   · 唯一名 tmp：并发之后**没有 .tmp 残渣**；锁文件不残留；
 *   · 死 pid 的锁能接管；活 pid 的锁如实拒绝且不写盘；
 *   · CLI 用法错误 ⇒ 退出码 2 且零写盘。
 *
 * 注意：Node 进程数有内存成本，所以 100 次并发用**闸门（最多 10 个同时跑）**而不是 100 个一起；
 * 竞争发生在同一批里（每个事务毫秒级），仍然真实打到跨进程锁。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import crypto from 'node:crypto'

const here = path.dirname(fileURLToPath(import.meta.url))
const cli = path.join(here, '..', 'bin', 'post-owner.mjs')

let pass = 0
let fail = 0
const fails = []
function ok(cond, msg) {
  if (cond) pass += 1
  else {
    fail += 1
    fails.push(msg)
    console.log(`[FAIL] ${msg}`)
  }
}
function eq(actual, expected, msg) {
  ok(actual === expected, `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}

const roots = []
function mk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-posts-conc-'))
  roots.push(root)
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  return root
}
function dirOf(root) {
  return path.join(root, 'state')
}
const postShape = (overrides) => ({
  name: 'demo',
  layer: 'domain',
  project: 'p',
  ownerSessionId: null,
  since: null,
  by: null,
  note: '',
  createdAt: '2026-11-01T00:00:00.000Z',
  createdBy: 'session-seed',
  revision: 1,
  lastOperationId: null,
  pendingHandoff: null,
  meta: {},
  history: [],
  terminatedAt: null,
  terminatedBy: null,
  terminateNote: null,
  ...overrides,
})
const SYS = 'session-sys-1'
const MAIN = 'session-main-1'
function seed(root, extra = {}) {
  const dir = dirOf(root)
  fs.mkdirSync(dir, { recursive: true })
  const posts = {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: SYS }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
    ...extra,
  }
  fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 3 }, posts }, null, 2))
  return dir
}
function readBook(root) {
  return JSON.parse(fs.readFileSync(path.join(dirOf(root), 'posts.json'), 'utf8'))
}
function hashFile(root) {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(dirOf(root), 'posts.json'))).digest('hex')
}
function leftovers(root) {
  const found = []
  const walk = (base) => {
    for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
      const full = path.join(base, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (/\.tmp$/.test(entry.name) || /\.lock$/.test(entry.name)) found.push(path.relative(root, full))
    }
  }
  try {
    walk(root)
  } catch {
    /* ignore */
  }
  return found
}

/** 跑一次 CLI，回 { code, json, stdout, stderr }。 */
function runCli(root, args) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [cli, ...args, '--state-dir', dirOf(root)],
      {
        cwd: path.join(here, '..'),
        env: { ...process.env, DSH_DOMAIN_BRIDGE_HOME: path.join(root, 'home') },
        maxBuffer: 8 * 1024 * 1024,
      },
      (error, stdout, stderr) => {
        let json = null
        try {
          json = JSON.parse(String(stdout || '').trim() || 'null')
        } catch {
          json = null
        }
        resolve({ code: error && typeof error.code === 'number' ? error.code : 0, json, stdout: String(stdout || ''), stderr: String(stderr || '') })
      },
    )
  })
}

/** 闸门并发：同时最多 limit 个。 */
async function limitedRun(tasks, limit) {
  const results = new Array(tasks.length)
  let cursor = 0
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const index = cursor
      cursor += 1
      results[index] = await tasks[index]()
    }
  })
  await Promise.all(workers)
  return results
}

try {
  // ── A. 100 并发认领：恰好 1 个成功
  {
    const root = mk()
    seed(root, { 'p:p9': { postId: 'p:p9', ...postShape({ name: 'contested', project: 'p' }) } })
    const tasks = Array.from({ length: 100 }, (_, i) => () =>
      runCli(root, ['claim', '--session', `session-w${i}`, '--post', 'p:p9', '--operation-id', `op-conc-${i}`]),
    )
    const results = await limitedRun(tasks, 10)
    const wins = results.filter((r) => r.json && r.json.ok === true)
    const losses = results.filter((r) => !r.json || r.json.ok !== true)
    eq(wins.length, 1, 'A1 100 并发认领只 1 个成功')
    eq(losses.length, 99, 'A2 其余 99 个都被拒（不是静默丢写）')
    const occupied = losses.filter((r) => r.json && r.json.code === 'POST_ALREADY_OCCUPIED')
    ok(occupied.length >= 90, `A3 绝大多数被拒理由是 POST_ALREADY_OCCUPIED（实际 ${occupied.length}/99，其余可能是锁等待超时）`)
    const book = readBook(root)
    eq(book.posts['p:p9'].ownerSessionId, wins[0].json.detail.newOwner, 'A4 账本里的负责人就是唯一成功的那个')
    eq(book.posts['p:p9'].history.length, 1, 'A5 历任链恰好一条（没有重复写）')
    eq(book.posts['p:p9'].revision, 2, 'A6 revision 恰好 +1（不是每个进程都写了一次）')
    eq(leftovers(root).length, 0, 'A7 并发结束没有 .tmp / .lock 残渣')
  }

  // ── B. 幂等：同一 operationId 重复提交 10 次
  {
    const root = mk()
    seed(root, { 'p:p9': { postId: 'p:p9', ...postShape({ name: 'idem', project: 'p' }) } })
    const results = []
    for (let i = 0; i < 10; i += 1) {
      results.push(await runCli(root, ['claim', '--session', 'session-idem', '--post', 'p:p9', '--operation-id', 'op-idem-1']))
    }
    eq(results.filter((r) => r.json && r.json.ok === true).length, 10, 'B1 同一 operationId 提交 10 次：全部成功（后 9 次是回放）')
    eq(results.filter((r) => r.json && r.json.replayed === true).length, 9, 'B2 后 9 次标记 replayed')
    const owners = new Set(results.map((r) => r.json && r.json.detail && r.json.detail.newOwner))
    eq(owners.size, 1, 'B3 10 次结果一致（同一个负责人）')
    const book = readBook(root)
    eq(book.posts['p:p9'].history.length, 1, 'B4 只有一次真实写入')
    eq(book.posts['p:p9'].revision, 2, 'B5 revision 只加了一次')
    eq(leftovers(root).length, 0, 'B6 没有 tmp / lock 残渣')
  }

  // ── C. 并发开岗：20 个不同名字，全部落地且 id 不重复
  {
    const root = mk()
    seed(root)
    const tasks = Array.from({ length: 20 }, (_, i) => () =>
      runCli(root, ['post', '--session', MAIN, '--project', 'p', '--name', `n${i}`, '--operation-id', `op-post-${i}`]),
    )
    const results = await limitedRun(tasks, 8)
    eq(results.filter((r) => r.json && r.json.ok === true).length, 20, 'C1 20 个并发开岗全部成功（没有静默丢写）')
    const book = readBook(root)
    const ids = Object.keys(book.posts)
    eq(ids.length, 22, 'C2 种子 2 条 + 新增 20 条全在账本里')
    eq(new Set(ids).size, ids.length, 'C3 postId 不重复')
    eq(book.posts['p:p3'].name !== undefined && book.posts['p:p22'] !== undefined, true, 'C4 序号连续分配到 p22')
    eq(leftovers(root).length, 0, 'C5 没有残渣')
  }

  // ── D. 死 pid 的锁能接管
  {
    const root = mk()
    seed(root, { 'p:p9': { postId: 'p:p9', ...postShape({ name: 'stale', project: 'p' }) } })
    fs.writeFileSync(path.join(dirOf(root), 'posts.json.lock'), JSON.stringify({ pid: 999999, at: new Date().toISOString() }))
    const r = await runCli(root, ['claim', '--session', 'session-stale', '--post', 'p:p9', '--operation-id', 'op-stale'])
    eq(r.json && r.json.ok, true, 'D1 死 pid 的锁被接管，认领成功')
    ok(!fs.existsSync(path.join(dirOf(root), 'posts.json.lock')), 'D2 接管后锁已释放')
  }

  // ── E. 活 pid 的锁：如实拒绝，且不写盘
  {
    const root = mk()
    seed(root, { 'p:p9': { postId: 'p:p9', ...postShape({ name: 'live', project: 'p' }) } })
    const lockFile = path.join(dirOf(root), 'posts.json.lock')
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    const before = hashFile(root)
    const r = await runCli(root, ['claim', '--session', 'session-live', '--post', 'p:p9', '--operation-id', 'op-live'])
    eq(r.json && r.json.ok, false, 'E1 活 pid 占着锁 ⇒ 认领被拒（绝不硬写）')
    eq(hashFile(root), before, 'E2 拒绝时账本一字节不动')
    eq(fs.readFileSync(lockFile, 'utf8').includes(String(process.pid)), true, 'E3 别人的锁不许删')
    fs.unlinkSync(lockFile)
  }

  // ── F. 用法错误：零写盘、退出码 2
  {
    const root = mk()
    seed(root)
    const before = hashFile(root)
    const r = await runCli(root, ['claim', '--post', 'p:p1'])
    eq(r.code, 2, 'F1 缺 --session ⇒ 退出码 2（用法错误）')
    eq(hashFile(root), before, 'F2 用法错误零写盘')
    const unknown = await runCli(root, ['explode', '--session', 'session-x'])
    eq(unknown.code, 2, 'F3 不认识的命令 ⇒ 退出码 2')
    eq(hashFile(root), before, 'F4 未知命令零写盘')
  }

  // ── G. CLI 走的是同一套原语：权限照样被账本拦
  {
    const root = mk()
    seed(root, { 'p:p9': { postId: 'p:p9', ...postShape({ name: 'guarded', project: 'p' }) } })
    const r = await runCli(root, ['terminate', '--session', 'session-nobody', '--post', 'p:p9', '--operation-id', 'op-guard'])
    eq(r.json && r.json.ok, false, 'G1 无岗会话用 CLI 终结 ⇒ 被拒（CLI 不是后门）')
    eq(r.json && r.json.code, 'AUTHORITY_DENIED', 'G2 拒绝码 AUTHORITY_DENIED')
  }

  // ── H. status 只读：不需要身份，也不写盘
  {
    const root = mk()
    seed(root)
    const before = hashFile(root)
    const r = await runCli(root, ['status'])
    eq(r.json && r.json.ok, true, 'H1 status 只读成功')
    eq(r.json.detail.postsCounts.total, 2, 'H2 能读出岗位数')
    eq(hashFile(root), before, 'H3 status 零写盘')
  }
} catch (error) {
  fail += 1
  fails.push(`未捕获异常：${error && error.message ? error.message : String(error)}`)
  console.log(`[FAIL] 未捕获异常：${error && error.stack ? error.stack : String(error)}`)
} finally {
  for (const root of roots) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
}

const total = pass + fail
if (fail === 0) {
  console.log(`[posts-concurrency] 用例 ${total} 条全部通过`)
  process.exit(0)
} else {
  console.log(`[posts-concurrency] 用例 ${total} 条，PASS ${pass} / FAIL ${fail}`)
  process.exit(1)
}
