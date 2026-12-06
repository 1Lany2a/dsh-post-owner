/**
 * T13 + T14 专项测试：启动自检 / doctor / backup / repair --yes / 迁移 **dry-run**。
 *
 * 验收口径（SPEC §3.6 / §5 T13/T14）：
 *   · 七项自检只读，一个人为造坏的账本必须被 doctor 识别，且**拒绝写入**；
 *   · repair 只做可逆动作（清僵尸锁 / 清过期窗口 / 重建 board），无 --yes 拒绝；
 *   · 迁移**只出 dry-run 清单**（本卡不许实跑）：不写任何文件、复跑结果一致、幂等；
 *   · backup 真的复制真值（posts.json / ledger / security / recent-ops）。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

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
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-doctor-'))
  roots.push(root)
  process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(root, 'home')
  fs.mkdirSync(path.join(root, 'home'), { recursive: true })
  return root
}
const dirOf = (root) => path.join(root, 'state')
const postShape = (overrides) => ({
  name: 'demo',
  layer: 'domain',
  project: 'p',
  ownerSessionId: null,
  since: null,
  by: null,
  note: '',
  createdAt: '2026-11-01T00:00:00.000Z',
  createdBy: 'seed',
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
function hashTree(dir) {
  const out = {}
  const walk = (base) => {
    let entries = []
    try {
      entries = fs.readdirSync(base, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(base, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) out[path.relative(dir, full)] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
    }
  }
  walk(dir)
  return out
}
function legacyFixture(root) {
  const file = path.join(root, 'domains.json')
  const owners = {
    'qidongchengxu:gui': { project: 'qidongchengxu', domain: 'gui', sessionId: 'session-gui-1', since: '2026-10-10T00:00:00Z' },
    'qidongchengxu:asr': { project: 'qidongchengxu', domain: 'asr', sessionId: 'session-asr-1', since: '2026-10-10T00:00:00Z' },
    'tixiweihu:docs': { project: 'tixiweihu', domain: 'docs', sessionId: 'session-docs-1', since: '2026-10-12T00:00:00Z' },
    'tixiweihu:ui': { project: 'tixiweihu', domain: 'ui', sessionId: 'session-ui-1', since: '2026-10-28T00:00:00Z' },
    'test:ceshi': { project: 'test', domain: 'ceshi', sessionId: 'session-ceshi-1', since: '2026-10-29T00:00:00Z' },
    'test:ceshi2': { project: 'test', domain: 'ceshi2', sessionId: null, createdAt: '2026-10-29T00:00:00Z' },
  }
  const registrations = {
    '会话协作测试:main': { project: '会话协作测试', domain: 'main', sessionId: 'session-x-1', since: '2026-10-01T00:00:00Z', layer: 'project' },
    'test:main': { project: 'test', domain: 'main', sessionId: 'session-x-2', since: '2026-10-01T00:00:00Z', layer: 'project' },
    'tixiweihu:system': { project: 'tixiweihu', domain: 'system', sessionId: 'session-x-3', since: '2026-10-01T00:00:00Z', layer: 'system' },
    'dsh-domain-role:main': { project: 'dsh-domain-role', domain: 'main', sessionId: 'session-x-4', since: '2026-10-01T00:00:00Z', layer: 'project' },
    'tixiweihu:main': { project: 'tixiweihu', domain: 'main', sessionId: 'session-x-5', since: '2026-10-01T00:00:00Z', layer: 'project' },
  }
  fs.writeFileSync(file, JSON.stringify({ schemaVersion: 1, updatedAt: '2026-11-01T00:00:00Z', owners, registrations }, null, 2))
  return file
}

try {
  const D = await mod('doctor')
  const M = await mod('migrate')

  // ── A. 健康账本：七项全过
  {
    const root = mk()
    const dir = seed(root)
    const check = D.selfCheck(dir, { ownerEvidence: () => ({ live: true }) })
    // 2026-11-06（F8）：自检从七项扩到八项——新增 systemGovernance（体系治理体检）。
    // 放宽这一条的理由：旧七项对「体系已死」全绿，正是 F8 一直没被发现的原因。
    // 放宽后仍然守住的是「顺序固定、不许随增删」那条（A2 照旧逐项比对 SELF_CHECK_ITEMS）。
    eq(check.items.length, 8, 'A1 恰好八项自检（原七项 + F8 的 systemGovernance）')
    eq(check.items.map((item) => item.id).join(','), D.SELF_CHECK_ITEMS.join(','), 'A2 八项顺序固定')
    eq(check.ok, true, 'A3 健康账本全过')
    eq(check.canWrite, true, 'A4 健康账本可写')
    eq(check.summary, '全部正常', 'A5 摘要')
  }

  // ── B. 坏账本：识别 + 拒绝写入 + 一个字节不动
  {
    const root = mk()
    const dir = seed(root)
    fs.writeFileSync(path.join(dir, 'posts.json'), '{ 坏账本')
    const before = hashTree(dir)
    const check = D.selfCheck(dir)
    eq(check.canWrite, false, 'B1 坏账本 ⇒ 不可写')
    eq(check.items.find((item) => item.id === 'ledgerIntegrity').ok, false, 'B2 完整性项标红')
    ok(check.summary.includes('拒绝写入'), 'B3 摘要必须写"拒绝写入"')
    const repair = D.repairState(dir, { yes: true })
    eq(repair.ok, false, 'B4 坏账本下 repair --yes 也拒绝')
    eq(repair.code, 'LEDGER_CORRUPTED', 'B5 拒绝码 LEDGER_CORRUPTED')
    eq(JSON.stringify(hashTree(dir)), JSON.stringify(before), 'B6 诊断与拒绝过程一字节不动')
  }

  // ── C. 版本过新
  {
    const root = mk()
    const dir = seed(root)
    fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify({ schemaVersion: 9, posts: {} }))
    const check = D.selfCheck(dir)
    eq(check.canWrite, false, 'C1 版本过新 ⇒ 拒绝写入')
    eq(check.items.find((item) => item.id === 'schemaVersion').ok, false, 'C2 版本项标红')
  }

  // ── D. 僵尸锁：识别 + repair 清理；活锁不抢
  {
    const root = mk()
    const dir = seed(root)
    fs.writeFileSync(path.join(dir, 'posts.json.lock'), JSON.stringify({ pid: 999999, at: new Date().toISOString() }))
    const check = D.selfCheck(dir)
    eq(check.items.find((item) => item.id === 'zombieLock').ok, false, 'D1 死 pid 的锁被判为僵尸')
    const repair = D.repairState(dir, { yes: true })
    eq(repair.ok, true, 'D2 repair --yes 成功')
    eq(repair.actions.some((item) => item.action === 'clear-stale-lock' && item.ok), true, 'D3 清掉了僵尸锁')
    ok(!fs.existsSync(path.join(dir, 'posts.json.lock')), 'D4 锁文件没了')
  }
  {
    const root = mk()
    const dir = seed(root)
    fs.writeFileSync(path.join(dir, 'posts.json.lock'), JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    const check = D.selfCheck(dir)
    eq(check.items.find((item) => item.id === 'zombieLock').ok, true, 'D5 活进程的锁不算僵尸（不硬清）')
    fs.unlinkSync(path.join(dir, 'posts.json.lock'))
  }

  // ── E. 过期窗口：识别 + repair 清理（revision +1）
  {
    const root = mk()
    const dir = seed(root, {
      'p:p9': {
        postId: 'p:p9',
        ...postShape({
          name: 'exp',
          project: 'p',
          ownerSessionId: 'session-w1',
          pendingHandoff: { to: 'session-w2', by: MAIN, startedAt: '2020-01-01T00:00:00Z', expiresAt: '2020-01-02T00:00:00Z', revision: 1 },
        }),
      },
    })
    const check = D.selfCheck(dir)
    eq(check.items.find((item) => item.id === 'expiredHandoff').ok, false, 'E1 过期窗口被识别')
    const before = JSON.parse(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'))
    const repair = D.repairState(dir, { yes: true })
    const after = JSON.parse(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'))
    eq(repair.actions.some((item) => item.action === 'clear-expired-handoff' && item.ok), true, 'E2 清掉了过期窗口')
    eq(after.posts['p:p9'].pendingHandoff, null, 'E3 窗口清空')
    eq(after.posts['p:p9'].revision, before.posts['p:p9'].revision + 1, 'E4 revision +1（可追溯）')
    eq(after.posts['p:p9'].ownerSessionId, 'session-w1', 'E5 不碰负责人（只清窗口）')
  }

  // ── F. repair 无 --yes ⇒ 拒绝且零写盘
  {
    const root = mk()
    const dir = seed(root)
    const before = hashTree(dir)
    const repair = D.repairState(dir, {})
    eq(repair.ok, false, 'F1 没有 --yes ⇒ 拒绝')
    eq(repair.code, 'CONFIRM_REQUIRED', 'F2 拒绝码 CONFIRM_REQUIRED')
    eq(JSON.stringify(hashTree(dir).posts), JSON.stringify(before.posts), 'F3 posts.json 一字节不动')
  }

  // ── G. backup：真的复制真值
  {
    const root = mk()
    const dir = seed(root)
    fs.mkdirSync(path.join(dir, 'ledger'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'ledger', '2026-11-02.jsonl'), '{"a":1}\n')
    fs.writeFileSync(path.join(dir, 'security.jsonl'), '{"kind":"deny"}\n')
    const done = D.backupState(dir)
    eq(done.ok, true, 'G1 备份成功')
    ok(fs.existsSync(path.join(done.target, 'posts.json')), 'G2 备份了 posts.json')
    ok(fs.existsSync(path.join(done.target, 'ledger', '2026-11-02.jsonl')), 'G3 备份了事件流')
    ok(fs.existsSync(path.join(done.target, 'security.jsonl')), 'G4 备份了安全日志')
    eq(fs.readFileSync(path.join(done.target, 'posts.json'), 'utf8'), fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), 'G5 备份内容逐字节一致')
  }
  {
    const dir = seed(mk())
    const database = new DatabaseSync(path.join(dir, 'communication.sqlite'))
    try {
      database.exec('PRAGMA journal_mode=WAL; CREATE TABLE fixture(value TEXT); INSERT INTO fixture VALUES (\'committed\');')
      const result = D.backupState(dir)
      ok(result.ok, `G6 运行中的 SQLite 可产生一致备份：${result.error}`)
      if (result.ok) {
        const snapshot = new DatabaseSync(path.join(result.target, 'communication.sqlite'), { readOnly: true })
        try { eq(snapshot.prepare('SELECT value FROM fixture').get().value, 'committed', 'G7 备份包含已提交 WAL 内容') }
        finally { snapshot.close() }
        ok(!fs.existsSync(path.join(result.target, 'communication.sqlite-wal')), 'G8 无需复制独立 WAL 文件')
      }
    } finally { database.close() }
  }

  // ── H. 迁移 dry-run：11 条 → 11 条计划、确定性、零写盘
  {
    const root = mk()
    const legacy = legacyFixture(root)
    const dir = dirOf(root)
    const planned = M.planMigration(legacy, { stateDir: dir })
    eq(planned.ok, true, 'H1 dry-run 计划生成成功')
    eq(planned.dryRun, true, 'H2 标记为 dry-run')
    eq(planned.counts.total, 11, 'H3 旧账 11 条')
    eq(planned.counts.legacyOwners, 6, 'H4 owners 6 条')
    eq(planned.counts.legacyRegistrations, 5, 'H5 registrations 5 条')
    eq(planned.counts.planned, 11, 'H6 计划 11 条（没有重复键）')
    eq(planned.counts.byLayer.system, 1, 'H7 层：system 1')
    eq(planned.counts.byLayer.project, 4, 'H8 层：project 4')
    eq(planned.counts.byLayer.domain, 6, 'H9 层：domain 6')
    ok(planned.plan.posts.every((row) => /^.+:p\d+$/.test(row.postId)), 'H10 每个计划条目都有新 postId')
    // 幽灵岗：dsh-domain-role:main 必须走 terminate（不是 migrate），且带原因
    const ghost = planned.plan.posts.find((row) => row.from === 'dsh-domain-role:main')
    eq(ghost.action, 'terminate', 'H10b 幽灵岗走 terminate')
    eq(ghost.ownerSessionId, null, 'H10c 幽灵岗不按在岗迁（owner 清空）')
    ok(/幽灵岗/.test(ghost.terminateNote || ''), 'H10d 墓碑写明原因')
    eq(planned.counts.terminated, 1, 'H10e 显式终结 1 条')
    eq(planned.counts.staffed, 9, 'H10f 在岗 9 条（幽灵岗不算在岗）')
    eq(planned.counts.vacant, 1, 'H10g 空岗 1 条')
    ok(!fs.existsSync(path.join(dir, 'posts.json')), 'H11 dry-run **不创建** 账本文件')
    const again = M.planMigration(legacy, { stateDir: dir })
    eq(JSON.stringify(again.plan.posts), JSON.stringify(planned.plan.posts), 'H12 复跑计划逐字一致（确定性）')
  }

  // ── I. 幂等：已迁移过的条目变成 skipped
  {
    const root = mk()
    const legacy = legacyFixture(root)
    const dir = dirOf(root)
    const first = M.planMigration(legacy, { stateDir: dir })
    // 手动把第一条"迁移"进账本，再算一次
    fs.mkdirSync(dir, { recursive: true })
    const firstRow = first.plan.posts[0]
    fs.writeFileSync(
      path.join(dir, 'posts.json'),
      JSON.stringify({
        schemaVersion: 2,
        seq: { [firstRow.project]: 2 },
        posts: {
          [firstRow.postId]: {
            postId: firstRow.postId,
            name: firstRow.name,
            layer: firstRow.layer,
            project: firstRow.project,
            ownerSessionId: firstRow.ownerSessionId,
            revision: 1,
            history: [],
            meta: {},
          },
        },
      }),
    )
    const second = M.planMigration(legacy, { stateDir: dir })
    eq(second.counts.skipped, 1, 'I1 已迁移的那条被跳过')
    eq(second.counts.planned, 10, 'I2 其余 10 条仍待迁移')
    eq(second.plan.skipped[0].reason, 'already-migrated', 'I3 跳过原因是 already-migrated')
  }

  // ── J. 实跑必须显式确认；不给确认 ⇒ 拒绝且零写盘
  {
    const root = mk()
    const legacy = legacyFixture(root)
    const dir = dirOf(root)
    const applied = M.applyMigration(legacy, { stateDir: dir })
    eq(applied.ok, false, 'J1 没有确认 token ⇒ 拒绝实跑')
    eq(applied.code, 'CONFIRM_REQUIRED', 'J2 拒绝码 CONFIRM_REQUIRED')
    ok(!fs.existsSync(path.join(dir, 'posts.json')), 'J3 被拒时零写盘')
  }

  // ── K. CLI `--apply`：无确认拒绝、有确认写盘、再跑幂等（体系主 2026-11-02 要求的口子）
  {
    const { spawnSync } = await import('node:child_process')
    const { fileURLToPath } = await import('node:url')
    const cli = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'post-owner.mjs')
    const root = mk()
    const legacy = legacyFixture(root)
    const dir = dirOf(root)
    const run = (args) => {
      const out = spawnSync(process.execPath, [cli, ...args], {
        encoding: 'utf8',
        env: { ...process.env, DSH_DOMAIN_BRIDGE_HOME: path.join(root, 'home') },
      })
      let json = null
      try { json = JSON.parse(String(out.stdout || '').trim() || 'null') } catch { json = null }
      return { status: out.status, json }
    }
    const noConfirm = run(['migrate', '--domains', legacy, '--state-dir', dir, '--apply'])
    eq(noConfirm.json && noConfirm.json.ok, false, 'K1 --apply 缺 --confirm ⇒ 拒绝')
    eq(noConfirm.json && noConfirm.json.code, 'CONFIRM_REQUIRED', 'K2 拒绝码 CONFIRM_REQUIRED')
    ok(!fs.existsSync(path.join(dir, 'posts.json')), 'K3 被拒时一个字节都不写')
    ok(String(noConfirm.json && noConfirm.json.message).includes('即将写 11 条'), 'K4 拒绝回执里先说明"即将写几条"')

    const applied = run(['migrate', '--domains', legacy, '--state-dir', dir, '--apply', '--confirm', 'YES-MIGRATE'])
    eq(applied.json && applied.json.ok, true, 'K5 带正确确认 ⇒ 写盘成功')
    eq(applied.json && applied.json.detail && applied.json.detail.applied, 11, 'K6 写了 11 条')
    const book = JSON.parse(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'))
    eq(Object.keys(book.posts).length, 11, 'K7 账本 11 条')
    const ghost = Object.values(book.posts).find((p) => p.project === 'dsh-domain-role')
    ok(ghost && ghost.terminatedAt && !ghost.ownerSessionId, 'K8 幽灵岗以墓碑落盘、无负责人')

    const again = run(['migrate', '--domains', legacy, '--state-dir', dir, '--apply', '--confirm', 'YES-MIGRATE'])
    eq(again.json && again.json.detail && again.json.detail.applied, 0, 'K9 再跑 0 条写入（幂等）')
    eq(again.json && again.json.detail && again.json.detail.skipped, 11, 'K10 再跑 11 条全部 skipped')
    eq(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')).posts).length, 11, 'K11 账本仍是 11 条（没有重复）')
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
  console.log(`[doctor-migrate] 用例 ${total} 条全部通过`)
  process.exit(0)
} else {
  console.log(`[doctor-migrate] 用例 ${total} 条，PASS ${pass} / FAIL ${fail}`)
  process.exit(1)
}
