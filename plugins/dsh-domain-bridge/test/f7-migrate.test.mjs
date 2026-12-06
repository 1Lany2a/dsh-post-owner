/**
 * F7 专项测试 —— `migrate --apply` 不许把读不懂的账本当空账本整本覆盖。
 *
 * 这是整个体系里**唯一一条"一次误操作 = 全部岗位清零"**的路径，所以它单开一个套件。
 *
 * 钉住六件事：
 *   1. **坏账本 ⇒ 拒绝**，且 `posts.json` 逐字节不变、不建 `backups/`；
 *   2. **版本过新 ⇒ 拒绝**，错误码原样透传 `SCHEMA_TOO_NEW`（不是把它吞成 LEDGER_CORRUPTED）；
 *   3. **账本不存在 ⇒ 允许**（这是"第一次迁移到空目录"，不能被闸卡死）；
 *   4. **已有岗位 + 迁移 ⇒ 合并不丢**（迁移只新增 / 只标墓碑，绝不覆盖在岗事实）；
 *   5. **自动备份**：写盘前必须留下一份可回滚的备份；备份**不可能成功**时拒绝写盘；
 *   6. **进锁**：账本锁被别人持有 ⇒ 拒绝、账本不变。
 *
 * 隔离纪律：每个用例一个 `mkdtemp` 临时目录 + `finally` 清理；绝不落到真实 `~/.dsh/dsh-domain-bridge`。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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

const mod = (name) => import(new URL(`../lib/core/${name}.js`, import.meta.url).href)
const roots = []
function mk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-f7-migrate-'))
  roots.push(root)
  process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(root, 'home')
  fs.mkdirSync(path.join(root, 'home'), { recursive: true })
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

/** 造一份旧账 `domains.json`（owners + registrations 两节）。 */
function writeLegacy(root) {
  const file = path.join(root, 'legacy-domains.json')
  fs.writeFileSync(
    file,
    JSON.stringify(
      {
        owners: {
          'demo:system': { project: 'demo', domain: 'system', sessionId: 'session-old-sys', since: '2026-09-01T00:00:00Z', layer: 'system' },
          'demo:asr': { project: 'demo', domain: 'asr', sessionId: 'session-old-asr', since: '2026-09-02T00:00:00Z', layer: 'domain' },
          'other:main': { project: 'other', domain: 'main', sessionId: 'session-old-main', since: '2026-09-03T00:00:00Z', layer: 'project' },
        },
        registrations: {
          'demo:system': { project: 'demo', domain: 'system', sessionId: 'session-old-sys', layer: 'system' },
        },
      },
      null,
      2,
    ),
    'utf8',
  )
  return file
}
function writeBook(root, book) {
  fs.mkdirSync(dirOf(root), { recursive: true })
  fs.writeFileSync(path.join(dirOf(root), 'posts.json'), JSON.stringify(book, null, 2), 'utf8')
}
function readBook(root) {
  return JSON.parse(fs.readFileSync(path.join(dirOf(root), 'posts.json'), 'utf8'))
}
function postsBytes(root) {
  return fs.readFileSync(path.join(dirOf(root), 'posts.json'))
}

try {
  const M = await mod('migrate')
  const R = await mod('posts')

  // ══════════════════════════════════════════ A. 坏账本 ⇒ 拒绝（F7 的核心）
  {
    const root = mk()
    const dir = dirOf(root)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'posts.json'), '{oops not json', 'utf8')
    const legacy = writeLegacy(root)
    const before = postsBytes(root)

    const applied = M.applyMigration(legacy, { stateDir: dir, confirm: 'YES-MIGRATE' })
    eq(applied.ok, false, 'A1 账本坏掉时 applyMigration 必须拒绝')
    eq(applied.code, R.CODES.LEDGER_CORRUPTED, 'A2 错误码原样透传 LEDGER_CORRUPTED')
    eq(applied.zeroWrite, true, 'A3 回执明确标零写盘')
    ok(before.equals(postsBytes(root)), 'A4 坏账本逐字节未变（这是"不覆盖"的硬证据）')
    ok(!fs.existsSync(path.join(dir, 'backups')), 'A5 被拒时连 backups/ 都不该建')

    // 对照：旧实现会把整本覆盖成只有迁移来的 3 条。这里顺带证明"拒绝"确实拦住了这件事。
    const book = JSON.parse(before.toString('utf8').replace(/^\{oops not json$/, '{}'))
    eq(Object.keys(book).length, 0, 'A6 夹具：坏账本本身没有任何可用岗位（若被覆盖就彻底清零）')
  }

  // ══════════════════════════════════════════ B. 账本版本过新 ⇒ 拒绝且错误码不被吞
  {
    const root = mk()
    const dir = dirOf(root)
    writeBook(root, { schemaVersion: 99, updatedAt: new Date().toISOString(), seq: {}, posts: { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'keepme', layer: 'project', project: 'p', ownerSessionId: MAIN }) } } })
    const legacy = writeLegacy(root)
    const before = postsBytes(root)

    const applied = M.applyMigration(legacy, { stateDir: dir, confirm: 'YES-MIGRATE' })
    eq(applied.ok, false, 'B1 账本版本过新时 applyMigration 必须拒绝')
    eq(applied.code, R.CODES.SCHEMA_TOO_NEW, 'B2 错误码是 SCHEMA_TOO_NEW（不许被吞成 LEDGER_CORRUPTED）')
    ok(before.equals(postsBytes(root)), 'B3 版本过新的账本逐字节未变')
    // 关键：那道岗位还在（若被覆盖就没了）
    eq(readBook(root).posts['p:p1'].name, 'keepme', 'B4 原有岗位仍在（没有被当空账本覆盖）')
  }

  // ══════════════════════════════════════════ C. 账本不存在 ⇒ 允许（第一次迁移到空目录）
  {
    const root = mk()
    const dir = dirOf(root)
    const legacy = writeLegacy(root)
    const applied = M.applyMigration(legacy, { stateDir: dir, confirm: 'YES-MIGRATE' })
    eq(applied.ok, true, 'C1 空目录里首次迁移必须成功（不能被 fail-closed 卡死）')
    ok(applied.applied >= 1, 'C2 确实写了岗位')
    const book = readBook(root)
    const names = Object.values(book.posts).map((row) => `${row.project}:${row.name}`).sort()
    ok(names.includes('demo:system'), 'C3 体系主岗迁进来了')
    ok(names.includes('demo:asr'), 'C4 域岗迁进来了')
    ok(names.includes('other:main'), 'C5 另一个项目的岗迁进来了')
  }

  // ══════════════════════════════════════════ D. 已有岗位 + 迁移 ⇒ 合并不丢
  {
    const root = mk()
    const dir = dirOf(root)
    writeBook(root, {
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      seq: { p: 3, demo: 1 },
      posts: {
        'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: SYS }) },
        'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
      },
    })
    const legacy = writeLegacy(root)
    const applied = M.applyMigration(legacy, { stateDir: dir, confirm: 'YES-MIGRATE' })
    eq(applied.ok, true, 'D1 已有账本时迁移成功')
    const book = readBook(root)
    eq(book.posts['p:p1'].ownerSessionId, SYS, 'D2 原有体系主岗没被改')
    eq(book.posts['p:p2'].ownerSessionId, MAIN, 'D3 原有项目主岗没被改')
    const names = Object.values(book.posts).map((row) => `${row.project}:${row.name}`)
    ok(names.includes('demo:system'), 'D4 迁移的新岗也在（合并，不是覆盖）')
    eq(Object.keys(book.posts).length, 5, 'D5 账本里共 5 条（2 原有 + 3 迁入）')
  }

  // ══════════════════════════════════════════ E. 自动备份
  {
    const root = mk()
    const dir = dirOf(root)
    writeBook(root, {
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      seq: { p: 3 },
      posts: { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: SYS }) } },
    })
    const legacy = writeLegacy(root)
    const applied = M.applyMigration(legacy, { stateDir: dir, confirm: 'YES-MIGRATE' })
    eq(applied.ok, true, 'E1 迁移成功')
    ok(applied.backup && applied.backup.ok === true, 'E2 回执里带备份结果')
    const backupsRoot = path.join(dir, 'backups')
    ok(fs.existsSync(backupsRoot), 'E3 backups/ 目录真的建出来了')
    const stamps = fs.readdirSync(backupsRoot)
    ok(stamps.length >= 1, 'E4 至少一份备份')
    const one = path.join(backupsRoot, stamps[0])
    ok(fs.existsSync(path.join(one, 'posts.json')), 'E5 备份里有覆盖前的 posts.json（可回滚）')
    const snapshot = JSON.parse(fs.readFileSync(path.join(one, 'posts.json'), 'utf8'))
    eq(Object.keys(snapshot.posts).length, 1, 'E6 备份里是**覆盖前**的内容（1 条，不是迁移后的 4 条）')
    eq(snapshot.posts['p:p1'].name, 'system', 'E7 备份内容确实是覆盖前那一份')
  }

  // ══════════════════════════════════════════ F. 备份不可能成功 ⇒ 拒绝写盘
  {
    const root = mk()
    const dir = dirOf(root)
    writeBook(root, {
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      seq: { p: 3 },
      posts: { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: SYS }) } },
    })
    // 把 backups 做成一个**同名文件**：备份要建目录时必然失败
    fs.writeFileSync(path.join(dir, 'backups'), 'not-a-dir', 'utf8')
    const legacy = writeLegacy(root)
    const before = postsBytes(root)

    const applied = M.applyMigration(legacy, { stateDir: dir, confirm: 'YES-MIGRATE' })
    eq(applied.ok, false, 'F1 备份失败时拒绝写盘（备份是前置，不是尽力而为）')
    ok(String(applied.error || '').length > 0, 'F2 回执说清为什么拒绝')
    ok(before.equals(postsBytes(root)), 'F3 账本逐字节未变')
  }

  // ══════════════════════════════════════════ G. 进锁：别人持锁 ⇒ 拒绝
  {
    const root = mk()
    const dir = dirOf(root)
    writeBook(root, {
      schemaVersion: 2,
      updatedAt: new Date().toISOString(),
      seq: { p: 3 },
      posts: { 'p:p1': { postId: 'p:p1', ...postShape({ name: 'system', layer: 'system', project: 'p', ownerSessionId: SYS }) } },
    })
    const legacy = writeLegacy(root)
    const before = postsBytes(root)
    // 用自己（活着的）pid 造一把"活锁"，迁移必然等不到
    fs.writeFileSync(
      path.join(dir, 'posts.json.lock'),
      JSON.stringify({ pid: process.pid, host: os.hostname(), instanceId: 'inst-testlock', at: new Date().toISOString(), schema: 2 }),
      'utf8',
    )
    const applied = M.applyMigration(legacy, { stateDir: dir, confirm: 'YES-MIGRATE' })
    eq(applied.ok, false, 'G1 账本锁被活进程持有时迁移必须失败（不是硬写）')
    eq(applied.zeroWrite, true, 'G2 回执标零写盘')
    ok(before.equals(postsBytes(root)), 'G3 账本逐字节未变')
    ok(fs.existsSync(path.join(dir, 'posts.json.lock')), 'G4 别人的锁不许被我们删掉')
    fs.rmSync(path.join(dir, 'posts.json.lock'), { force: true })
  }

  // ══════════════════════════════════════════ H. 参数与幂等
  {
    const root = mk()
    const dir = dirOf(root)
    const legacy = writeLegacy(root)
    const noConfirm = M.applyMigration(legacy, { stateDir: dir })
    eq(noConfirm.ok, false, 'H1 缺 confirm ⇒ 拒绝')
    eq(noConfirm.code, 'CONFIRM_REQUIRED', 'H2 错误码 CONFIRM_REQUIRED')
    ok(!fs.existsSync(path.join(dir, 'posts.json')), 'H3 被拒时一个字节都不写（连目录都不建）')

    const first = M.applyMigration(legacy, { stateDir: dir, confirm: 'YES-MIGRATE' })
    eq(first.ok, true, 'H4 首次迁移成功')
    const count1 = Object.keys(readBook(root).posts).length
    const again = M.applyMigration(legacy, { stateDir: dir, confirm: 'YES-MIGRATE' })
    eq(again.ok, true, 'H5 二次迁移也成功（幂等）')
    eq(again.applied, 0, 'H6 二次迁移写入 0 条')
    eq(Object.keys(readBook(root).posts).length, count1, 'H7 账本条数不变（没有重复）')

    const changed = readBook(root)
    const worker = Object.values(changed.posts).find((post) => post.name === 'asr')
    eq(worker.meta.migrationSource.key, 'demo:asr', '迁移保留来源键')
    for (const terminated of [false, true]) {
      delete worker.meta.migrationSource
      worker.ownerSessionId = terminated ? null : 'session-new-asr'
      worker.terminatedAt = terminated ? '2026-11-03T00:00:00.000Z' : null
      fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify(changed))
      const repeated = M.applyMigration(legacy, { stateDir: dir, confirm: 'YES-MIGRATE' })
      eq(repeated.applied, 0, '旧版迁移记录在换任或终结后仍能识别')
      eq(Object.keys(readBook(root).posts).length, count1, '重跑没有创建重复岗位')
    }

    const noDir = M.applyMigration(legacy, { confirm: 'YES-MIGRATE' })
    eq(noDir.ok, false, 'H8 没 stateDir ⇒ 拒绝（不猜路径）')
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

console.log(`[f7-migrate] 用例 ${pass + fail} 条，PASS ${pass} / FAIL ${fail}`)
if (fail) {
  console.log('失败项：')
  for (const one of fails) console.log(`  - ${one}`)
}
process.exit(fail ? 1 : 0)
