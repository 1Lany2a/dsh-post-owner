/**
 * F2 幂等专项（2026-11-06）：把 `transact()` 的两个并发缺陷钉死。
 *
 * 两个缺陷（都已在审计里确认）：
 *   · **F2-a 旧快照覆写**：幂等表以前在**锁外**读，两个进程同时进来时后写者用自己那份旧 entries
 *     拼 nextEntries ⇒ 先写者的幂等记录被抹掉 ⇒ 同一个 operationId 重放时查不到 ⇒ 重复执行一次
 *     业务操作（例如重复开岗）。
 *   · **F2-b 锁内没有第二次判定**：只把读挪进锁内只能做到"记录不丢"；重复请求照样会被执行，
 *     因为判定用的是锁外那份旧表。必须有锁内第二次判定：命中 ⇒ 回放 / 拒绝，一个字节都不写。
 *
 * 怎么"稳定命中"而不是靠运气：
 *   跨进程竞争窗口太小（老实现丢记录是偶发），所以**区分新旧实现的关键断言放在单元级**——
 *   用 `plan()` 的**第一次调用**（锁外预演，恰好位于"锁外读完幂等表之后、拿锁之前"）往
 *   `recent-ops.json` 注入一条记录，精确制造"锁外看到 N 条、锁内实际 N+1 条"的状态：
 *     · D1 的注入是**别人的** operationId ⇒ 新实现写回时保留它，老实现会把它抹掉；
 *     · C1 的注入是**本事务的** operationId ⇒ 新实现在锁内回放（不执行、不写盘），老实现会执行一次。
 *   跨进程那一条（D2）仍然跑真·4 子进程 + openPost，作为真实并发下的守门用例。
 *
 * 纪律：全部落在本套件自己的 mkdtemp 根里，`finally` 清理，绝不碰真实 state（HOME 也隔离）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFile } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const postsPath = path.join(here, '..', 'lib', 'core', 'posts.js')
const postsUrl = pathToFileURL(postsPath).href
// 子进程要跑 openPost（原语），它在 primitives.js 里，不是 posts.js。
// （posts.js 只导出账本/事务层；写成 postsUrl 会拿到 undefined 的 openPost。）
const primitivesPath = path.join(here, '..', 'lib', 'core', 'primitives.js')
const primitivesUrl = pathToFileURL(primitivesPath).href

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
const SYS = 'session-sys-1'
const MAIN = 'session-main-1'

/** 一个隔离根：`<root>/home` 给 shared.js 的 HOME 变量，`<root>/state` 当账本目录。 */
function mk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-f2-'))
  roots.push(root)
  const home = path.join(root, 'home')
  fs.mkdirSync(home, { recursive: true })
  process.env.DSH_DOMAIN_BRIDGE_HOME = home
  return root
}
const dirOf = (root) => path.join(root, 'state')

function postShape(overrides) {
  return {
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
  }
}

/** 落一本最小账：`p:system`（由 SYS 持有）+ `p:main`（由 MAIN 持有）。 */
function seedBook(root) {
  const dir = dirOf(root)
  fs.mkdirSync(dir, { recursive: true })
  const posts = {
    'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', ownerSessionId: SYS }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', ownerSessionId: MAIN }) },
  }
  fs.writeFileSync(
    path.join(dir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 3 }, posts }, null, 2),
  )
  return dir
}

const bytesOf = (file) => {
  try {
    return fs.readFileSync(file).toString('base64')
  } catch {
    return null
  }
}
const readRecentEntries = (dir) => {
  try {
    const json = JSON.parse(fs.readFileSync(path.join(dir, 'recent-ops.json'), 'utf8'))
    return Array.isArray(json.entries) ? json.entries : []
  } catch {
    return []
  }
}
/** 直接写 recent-ops.json（测试夹具用；生产路径只走 posts.js 的 writeRecentOps）。 */
function writeRecentEntries(dir, entries) {
  fs.writeFileSync(
    path.join(dir, 'recent-ops.json'),
    JSON.stringify({ schemaVersion: 1, updatedAt: new Date().toISOString(), entries }, null, 2),
  )
}

/** 跑一次 CLI 风格的子进程（真·独立 node 进程）。 */
function runChild(scriptPath, args, env) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [scriptPath, ...args],
      { cwd: path.join(here, '..'), env, maxBuffer: 8 * 1024 * 1024 },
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

const P = await import(postsUrl)

try {
  // ── A. 基础幂等：同 operationId 交两次 ⇒ 第二次回放，revision 不变
  {
    const root = mk()
    const dir = seedBook(root)
    const args = { name: 'idem-a', project: 'p' }
    const run = (operationId) =>
      P.transact(dir, {
        type: 'op',
        operationId,
        args,
        plan(book) {
          book.posts['p:p9'] = { postId: 'p:p9', ...postShape({ name: 'idem-a', project: 'p' }) }
          book.seq.p = 10
          return {
            ok: true,
            receipt: { ok: true, code: null, message: '已开岗 p:p9', operationId, postId: 'p:p9', revision: 4 },
            event: { postId: 'p:p9', postName: 'idem-a', newRevision: 4, prevRevision: 3 },
          }
        },
      })
    const first = run('op-idem-a')
    eq(first.ok, true, 'A1 第一次事务成功')
    eq(first.wrote, true, 'A2 第一次真的写了盘')
    eq(first.replayed, undefined, 'A3 第一次不是回放')
    const bookAfterFirst = P.readBook(dir).book
    const revAfterFirst = bookAfterFirst.posts['p:p9'].revision
    const bytesAfterFirst = bytesOf(P.postsFile(dir))
    const second = run('op-idem-a')
    eq(second.ok, true, 'A4 同 operationId + 同内容 ⇒ 第二次成功（回放）')
    eq(second.replayed, true, 'A5 第二次标记 replayed')
    eq(second.wrote, false, 'A6 回放不写盘')
    eq(second.zeroWrite, true, 'A7 回放明确 zeroWrite')
    eq(second.postId, 'p:p9', 'A8 回放带回上次的回执（postId 一致）')
    eq(bytesOf(P.postsFile(dir)), bytesAfterFirst, 'A9 回放后账本字节不变')
    eq(P.readBook(dir).book.posts['p:p9'].revision, revAfterFirst, 'A10 回放不改 revision')
  }

  // ── B. 换内容同 id ⇒ OPERATION_DUPLICATED，零写盘
  {
    const root = mk()
    const dir = seedBook(root)
    const run = (operationId, name) =>
      P.transact(dir, {
        type: 'op',
        operationId,
        args: { name, project: 'p' },
        plan(book) {
          book.posts['p:p9'] = { postId: 'p:p9', ...postShape({ name, project: 'p' }) }
          return { ok: true, receipt: { ok: true, code: null, message: 'ok', operationId, postId: 'p:p9', revision: 4 }, event: null }
        },
      })
    eq(run('op-dup-b', 'one').ok, true, 'B1 第一次成功')
    const before = bytesOf(P.postsFile(dir))
    const beforeRecent = bytesOf(path.join(dir, 'recent-ops.json'))
    const dup = run('op-dup-b', 'two')
    eq(dup.ok, false, 'B2 同 id 不同内容 ⇒ 拒绝')
    eq(dup.code, P.CODES.OPERATION_DUPLICATED, 'B3 拒绝码 OPERATION_DUPLICATED')
    eq(dup.zeroWrite, true, 'B4 拒绝明确零写盘')
    eq(bytesOf(P.postsFile(dir)), before, 'B5 账本一字节不动')
    eq(bytesOf(path.join(dir, 'recent-ops.json')), beforeRecent, 'B6 幂等表一字节不动')
  }

  // ── C. 锁内判定（F2-b）：锁外判定之后、拿锁之前被人抢先写入同 operationId
  //
  // 注入点＝`plan()` 的**第一次**调用（锁外预演）：此刻 `transact` 已经读完锁外那份幂等表、
  // 还没进锁。把一条本事务 operationId 的记录写进去，模拟"另一个进程刚提交完同一个 operationId"。
  // 新实现：锁内重读 ⇒ 命中 ⇒ 回放，`plan` 不会被第二次调用，账本不写。
  // 老实现：没有锁内判定 ⇒ 第二次 `plan` 执行 ⇒ 重复开岗（本例正是 F2-b 要挡的那个后果）。
  {
    const root = mk()
    const dir = seedBook(root)
    const args = { name: 'inlock-c', project: 'p' }
    const operationId = 'op-inlock-c'
    const fingerprint = P.payloadFingerprint('op', args)
    let planCalls = 0
    const result = P.transact(dir, {
      type: 'op',
      operationId,
      args,
      plan(book) {
        planCalls += 1
        if (planCalls === 1) {
          // 锁外那一份已经读过了 ⇒ 这条记录只可能被**锁内重读**看见。
          writeRecentEntries(dir, [
            {
              operationId,
              type: 'op',
              fingerprint,
              postId: 'p:p7',
              at: new Date().toISOString(),
              receipt: { ok: true, code: null, message: '注入：上次已成功', operationId, postId: 'p:p7', revision: 2 },
            },
          ])
        }
        book.posts['p:p9'] = { postId: 'p:p9', ...postShape({ name: 'inlock-c', project: 'p' }) }
        return { ok: true, receipt: { ok: true, code: null, message: '这次不该被执行', operationId, postId: 'p:p9', revision: 9 }, event: null }
      },
    })
    eq(result.ok, true, 'C1 锁内命中 ⇒ 事务成功（走回放，不是拒绝）')
    eq(result.replayed, true, 'C2 结果标记 replayed（锁内第二次判定生效）')
    eq(result.wrote, false, 'C3 回放不写盘')
    eq(result.postId, 'p:p7', 'C4 回放的是注入记录里的上次回执')
    eq(planCalls, 1, 'C5 只跑了锁外预演：锁内命中后不再执行 plan（这就是"没有重复执行"）')
    eq(P.readBook(dir).book.posts['p:p9'], undefined, 'C6 账本里没有被重复开出的岗位')
    eq(readRecentEntries(dir).length, 1, 'C7 幂等表里的注入记录还在（没被覆盖）')
  }
  {
    // 同一注入点，但指纹不同 ⇒ 锁内判定必须是 OPERATION_DUPLICATED，且零写盘。
    const root = mk()
    const dir = seedBook(root)
    const args = { name: 'inlock-c2', project: 'p' }
    const operationId = 'op-inlock-c2'
    const before = bytesOf(P.postsFile(dir))
    let planCalls = 0
    const result = P.transact(dir, {
      type: 'op',
      operationId,
      args,
      plan(book) {
        planCalls += 1
        if (planCalls === 1) {
          writeRecentEntries(dir, [
            { operationId, type: 'op', fingerprint: 'fingerprint-of-another-payload', postId: 'p:p7', at: new Date().toISOString(), receipt: { ok: true } },
          ])
        }
        book.posts['p:p9'] = { postId: 'p:p9', ...postShape({ name: 'inlock-c2', project: 'p' }) }
        return { ok: true, receipt: { ok: true, code: null, message: 'x', operationId }, event: null }
      },
    })
    eq(result.ok, false, 'C8 锁内命中但内容不同 ⇒ 拒绝')
    eq(result.code, P.CODES.OPERATION_DUPLICATED, 'C9 拒绝码 OPERATION_DUPLICATED')
    eq(result.zeroWrite, true, 'C10 零写盘')
    eq(result.wrote, false, 'C11 没有写入标记')
    eq(bytesOf(P.postsFile(dir)), before, 'C12 账本一字节不动')
    eq(P.readBook(dir).book.posts['p:p9'], undefined, 'C13 plan 的第二段没有被执行')
  }

  // ── D. 旧快照不覆写（F2-a）
  //
  // D1 单元级（**区分新旧实现的确定性断言**）：锁外预演时往幂等表注入一条**别人的**记录，
  //    然后正常提交本事务。新实现用锁内读到的那份拼表 ⇒ 两条都在；老实现用锁外旧快照 ⇒
  //    注入的那条被抹掉（这正是"后写者抹掉先写者的幂等记录"的最小复现）。
  {
    const root = mk()
    const dir = seedBook(root)
    const args = { name: 'snapshot-d1', project: 'p' }
    let planCalls = 0
    const result = P.transact(dir, {
      type: 'op',
      operationId: 'op-new-d1',
      args,
      plan(book) {
        planCalls += 1
        if (planCalls === 1) {
          // 模拟"另一个进程在我们锁外读完幂等表之后、拿锁之前"提交成功（写进了它自己的记录）。
          writeRecentEntries(dir, [
            {
              operationId: 'op-other-d1',
              type: 'op',
              fingerprint: 'whatever',
              postId: 'p:p5',
              at: new Date().toISOString(),
              receipt: { ok: true, code: null, message: '别的进程已经成功', operationId: 'op-other-d1', postId: 'p:p5', revision: 1 },
            },
          ])
        }
        book.posts['p:p9'] = { postId: 'p:p9', ...postShape({ name: 'snapshot-d1', project: 'p' }) }
        return { ok: true, receipt: { ok: true, code: null, message: 'ok', operationId: 'op-new-d1', postId: 'p:p9', revision: 1 }, event: null }
      },
    })
    eq(result.ok, true, 'D1 本事务成功')
    eq(planCalls, 2, 'D2 plan 跑了两次（锁外预演 + 锁内重判），说明注入确实发生在锁外')
    const entries = readRecentEntries(dir)
    const ids = entries.map((entry) => entry.operationId)
    eq(ids.includes('op-other-d1'), true, 'D3 锁外期间别人写进来的幂等记录没有被旧快照抹掉（F2-a 核心）')
    eq(ids.includes('op-new-d1'), true, 'D4 本次操作的记录也写进去了')
    eq(entries.length, 2, 'D5 幂等表恰好两条（没有重复、没有丢失）')
  }

  // D2 跨进程：4 个真 node 子进程，各自不同 operationId，对同一 stateDir 跑一次 openPost。
  //    全部结束后幂等表里 4 条都在；账本里 4 个岗位都在。
  {
    const root = mk()
    const dir = seedBook(root)
    const childScript = path.join(root, 'f2-child-open.mjs')
    fs.writeFileSync(
      childScript,
      [
        `import { openPost } from ${JSON.stringify(primitivesUrl)}`,
        'const [stateDir, actorSessionId, name, operationId] = process.argv.slice(2)',
        'const out = openPost(stateDir, { actorSessionId, project: "p", name, operationId })',
        'process.stdout.write(JSON.stringify(out))',
        '',
      ].join('\n'),
    )
    const env = { ...process.env, DSH_DOMAIN_BRIDGE_HOME: path.join(root, 'home') }
    const runs = await Promise.all(
      [0, 1, 2, 3].map((i) =>
        runChild(childScript, [dir, SYS, `conc-${i}`, `op-conc-${i}`], env),
      ),
    )
    eq(runs.filter((r) => r.json && r.json.ok === true).length, 4, 'D6 4 个并发开岗全部成功')
    const book = P.readBook(dir).book
    const names = Object.values(book.posts).map((post) => post.name)
    eq([0, 1, 2, 3].every((i) => names.includes(`conc-${i}`)), true, 'D7 4 个岗位都落在账本里')
    const entries = readRecentEntries(dir)
    const ids = entries.map((entry) => entry.operationId)
    eq(entries.length, 4, 'D8 幂等表里 4 条记录都在（旧实现会丢记录）')
    eq([0, 1, 2, 3].every((i) => ids.includes(`op-conc-${i}`)), true, 'D9 4 个 operationId 一个不少')
  }

  // ── E. 回放不产生新事件（事件流只追加，回放不是一次新发生）
  {
    const root = mk()
    const dir = seedBook(root)
    const args = { name: 'ev-e', project: 'p' }
    const run = (operationId) =>
      P.transact(dir, {
        type: 'op',
        operationId,
        args,
        plan(book) {
          book.posts['p:p9'] = { postId: 'p:p9', ...postShape({ name: 'ev-e', project: 'p' }) }
          return {
            ok: true,
            receipt: { ok: true, code: null, message: 'ok', operationId, postId: 'p:p9', revision: 2 },
            event: { postId: 'p:p9', postName: 'ev-e', newRevision: 2, prevRevision: 1 },
          }
        },
      })
    eq(run('op-ev-e').ok, true, 'E1 第一次成功')
    const eventsAfterFirst = P.readEvents(dir).entries.length
    eq(eventsAfterFirst, 1, 'E2 第一次写了一条事件')
    const replay = run('op-ev-e')
    eq(replay.replayed, true, 'E3 第二次是回放')
    eq(P.readEvents(dir).entries.length, eventsAfterFirst, 'E4 回放不产生新事件')
  }

  // ── F. 拒绝路径零写盘：坏账本 + transact ⇒ zeroWrite，posts.json 字节不变
  {
    const root = mk()
    const dir = seedBook(root)
    fs.writeFileSync(path.join(dir, 'posts.json'), '{ broken')
    const before = bytesOf(P.postsFile(dir))
    const recentBefore = bytesOf(path.join(dir, 'recent-ops.json'))
    const result = P.transact(dir, {
      type: 'op',
      operationId: 'op-broken-f',
      args: { name: 'f' },
      plan() {
        return { ok: true, receipt: { ok: true, code: null, message: 'x', operationId: 'op-broken-f' }, event: null }
      },
    })
    eq(result.ok, false, 'F1 坏账本 ⇒ 事务拒绝')
    eq(result.code, P.CODES.LEDGER_CORRUPTED, 'F2 拒绝码 LEDGER_CORRUPTED')
    eq(result.zeroWrite, true, 'F3 明确零写盘')
    eq(bytesOf(P.postsFile(dir)), before, 'F4 坏账本一字节不动')
    eq(bytesOf(path.join(dir, 'recent-ops.json')), recentBefore, 'F5 幂等表也不动（没被创建/改写）')
  }

  // ── G. 锁内 race：别人（活 pid）持锁 ⇒ ok:false + race:true，账本不变
  {
    const root = mk()
    const dir = seedBook(root)
    const lockFile = `${P.postsFile(dir)}.lock`
    // 活锁：pid 是本测试进程（活着），因此不能接管；等满 15×20ms 后如实报 locked。
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    const before = bytesOf(P.postsFile(dir))
    const result = P.transact(dir, {
      type: 'op',
      operationId: 'op-race-g',
      args: { name: 'g' },
      plan(book) {
        book.posts['p:p9'] = { postId: 'p:p9', ...postShape({ name: 'g', project: 'p' }) }
        return { ok: true, receipt: { ok: true, code: null, message: 'x', operationId: 'op-race-g' }, event: null }
      },
    })
    eq(result.ok, false, 'G1 活锁占着 ⇒ 事务拿不到锁')
    eq(result.race, true, 'G2 如实标 race')
    eq(result.zeroWrite, true, 'G3 零写盘')
    eq(bytesOf(P.postsFile(dir)), before, 'G4 账本一字节不动')
    ok(fs.existsSync(lockFile), 'G5 别人的活锁绝不被删')
    fs.unlinkSync(lockFile)
  }

  // ── H. F3 锁统一：withBookLock 的契约逐字不变，且真正用的是 fsx.js 那一份实现
  {
    const root = mk()
    const dir = seedBook(root)
    const noDir = P.withBookLock('', () => 'x')
    eq(noDir.ok, false, 'H1 没有 stateDir ⇒ ok:false')
    eq(noDir.reason, 'no-state-dir', "H2 reason 仍是 'no-state-dir'")
    const noFn = P.withBookLock(dir, null)
    eq(noFn.ok, false, 'H3 没有函数 ⇒ ok:false')
    eq(noFn.reason, 'no-function', "H4 reason 仍是 'no-function'")
    const okRun = P.withBookLock(dir, () => 'value-h')
    eq(okRun.ok, true, 'H5 正常取锁成功')
    eq(okRun.value, 'value-h', 'H6 回调返回值带回')
    eq(okRun.error, null, 'H7 成功时 error 为 null')
    ok(!fs.existsSync(`${P.postsFile(dir)}.lock`), 'H8 结束后锁已释放')

    // 锁载荷必须是 fsx.js 的 schema 2（`{pid, host, instanceId, at, schema:2}`）：
    // 这是"锁只有一份"最直接的证据——老实现写进去的只有 `{pid, at}`。
    let payload = null
    P.withBookLock(dir, () => {
      payload = JSON.parse(fs.readFileSync(`${P.postsFile(dir)}.lock`, 'utf8'))
      return null
    })
    eq(payload && payload.schema, 2, 'H9 锁载荷 schema=2（用的是 fsx.js 的实现）')
    eq(payload && payload.pid, process.pid, 'H10 锁里记的是本进程 pid')
    ok(Boolean(payload && payload.instanceId), 'H11 锁里带 instanceId（pid 复用不再误判）')
    ok(Boolean(payload && payload.host), 'H12 锁里带 host（外来主机不接管）')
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
      /* 清理失败不影响结论 */
    }
  }
}

const total = pass + fail
if (fail === 0) {
  console.log(`[f2-idempotency] 用例 ${total} 条全部通过`)
  process.exit(0)
} else {
  console.log(`[f2-idempotency] 用例 ${total} 条，PASS ${pass} / FAIL ${fail}`)
  process.exit(1)
}
