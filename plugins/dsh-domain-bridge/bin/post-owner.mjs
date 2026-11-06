#!/usr/bin/env node
/**
 * dsh-post-owner — 命令行入口（T5：CLI 接入**同一套**原语与锁）。
 *
 * 为什么要有它：0.8.19 的 `domain-owner.mjs` 自己实现了一套「读整本 → 改 → 固定名 tmp → rename」，
 * 与插件里的 `fsx.js` 是**两份实现**（SPEC §8 记过：固定名 tmp 会静默丢写）。
 * 1.0 的 CLI 不再碰账本格式，只调 `lib/core/primitives.js` —— 跨进程锁、唯一名 tmp、
 * `operationId` 幂等、`revision` 乐观锁全部复用宿主侧同一份代码。
 *
 * 身份：CLI 没有宿主注入的 `exec.agent.id`，所以**由操作者显式给 `--session`**（这就是"我以谁的身份做"）。
 * 注意：这只解决"我是谁"；**能不能做由账本里的岗位推导**（无岗 / 越权 / 跨项目照样被拒）。
 *
 * 用法：
 *   node bin/post-owner.mjs <command> [flags]
 *   commands: post | claim | handoff | release | terminate | status
 *             doctor | backup | repair | migrate        （诊断 / 备份 / 修复 / 旧账迁移）
 *   flags:
 *     --state-dir <dir>        账本目录（默认：$DSH_POST_OWNER_STATE_DIR → $DSH_DOMAIN_BRIDGE_HOME/state
 *                              → <homedir>/.dsh/<PLUGIN>/state）
 *     --session <sessionId>    操作者身份（写操作必填；status / doctor 不需要）
 *     --post <postId>          岗位 id（`项目:p序号`）
 *     --name <name>            岗位名（与 --post 二选一）
 *     --project <project>      项目名（裸名消歧 / 开岗必填或可推）
 *     --to <sessionId>         handoff 的接任会话 / claim 的代认领目标
 *     --note <text>            开岗说明 / 终结说明
 *     --reason <text>          handoff 原因
 *     --operation-id <op>      幂等键（重试请带同一个）
 *     --expected-revision <n>  乐观锁
 *     --confirm-reuse-name     同项目里有同名墓碑时确认新建
 *     --domains <path>         （migrate）旧账 `domains.json` 路径
 *     --target <dir>           （backup）备份落点
 *     --yes                    （repair）确认修复
 *     --apply                  （migrate）真的写盘；默认只 dry-run
 *     --confirm YES-MIGRATE    （migrate --apply）写盘二次确认 token
 *     --json                   只输出 JSON（默认就是 JSON）
 *
 * 退出码：0 成功；1 被拒（回执里 code 说明原因）；2 用法错误（未写盘）。
 */

import path from 'node:path'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { claimPost, handoffPost, openPost, releasePost, terminatePost } from '../lib/core/primitives.js'
import { postsView, postsCountsOf, readBook } from '../lib/core/posts.js'
import { selfCheck, backupState, repairState } from '../lib/core/doctor.js'
import { planMigration, migrationSummary, applyMigration } from '../lib/core/migrate.js'
import { inspectBootstrapReset, resetBootstrap, systemGovernanceOf } from '../lib/core/recovery.js'
import { postsFile } from '../lib/core/posts.js'
import { bridgeHome, stateRoot } from '../lib/core/shared.js'

const here = path.dirname(fileURLToPath(import.meta.url))
void here

function usage(message) {
  const text = message ? `错误：${message}\n\n` : ''
  process.stderr.write(
    `${text}用法：node bin/post-owner.mjs <post|claim|handoff|release|terminate|status> [--flags]\n` +
      '  详见文件头注释（bin/post-owner.mjs 顶部）。\n',
  )
  process.exit(2)
}

function parseArgv(argv) {
  const out = { command: '', flags: {} }
  const list = Array.isArray(argv) ? argv.slice() : []
  while (list.length) {
    const token = list.shift()
    if (typeof token !== 'string') continue
    if (token.startsWith('--')) {
      const key = token.slice(2)
      if (key === 'json') {
        out.flags.json = true
        continue
      }
      if (key === 'confirm-reuse-name') {
        out.flags.confirmReuseName = true
        continue
      }
      if (key === 'yes') {
        out.flags.yes = true
        continue
      }
      if (key === 'apply') {
        out.flags.apply = true
        continue
      }
      const value = list.shift()
      out.flags[key] = value === undefined ? '' : String(value)
      continue
    }
    if (!out.command) out.command = token
    else usage(`多余的参数：${token}`)
  }
  return out
}

function resolveStateDir(flags) {
  const explicit = String(flags['state-dir'] ?? process.env.DSH_POST_OWNER_STATE_DIR ?? '').trim()
  return stateRoot(explicit)
}

/**
 * T14 CLI 阻塞修复：旧账路径的解析顺序 ——
 *   ① `--domains <path>`（显式，最重要：签字的人要能在裸终端一条命令跑通）
 *   ② `DSH_DOMAIN_BRIDGE_DOMAINS` 环境变量
 *   ③ 插件配置 `<home>/config.json` 的 `domainsFile`
 *   ④ 都没有 ⇒ 回 ''（由调用方如实报"没有旧账路径"，绝不猜）
 */
function resolveDomainsFile(flags) {
  const explicit = String(flags.domains ?? process.env.DSH_DOMAIN_BRIDGE_DOMAINS ?? '').trim()
  if (explicit) return explicit
  // 与插件**同一份** home 口径（`shared.bridgeHome()`：env 优先，否则 `<homedir>/.dsh/<PLUGIN>`）。
  // 以前这里自己拼了一遍路径 ⇒ 两处各写一份，改一处漏一处。
  const home = bridgeHome()
  if (!home) return ''
  try {
    const json = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'))
    return String((json && json.domainsFile) || '').trim()
  } catch {
    return ''
  }
}

function print(receipt) {
  process.stdout.write(`${JSON.stringify(receipt, null, 2)}\n`)
  process.exit(receipt && receipt.ok === true ? 0 : 1)
}

function main() {
  const parsed = parseArgv(process.argv.slice(2))
  const command = parsed.command
  const f = parsed.flags
  const stateDir = resolveStateDir(f)
  if (!stateDir) usage('拿不到账本目录：请传 --state-dir 或设置 DSH_DOMAIN_BRIDGE_HOME')

  const sessionId = String(f.session ?? '').trim()
  const common = {
    postId: f.post,
    name: f.name,
    project: f.project,
    operationId: f['operation-id'],
    expectedRevision: f['expected-revision'] === undefined ? undefined : Number(f['expected-revision']),
    actorSessionId: sessionId,
    kind: 'command',
  }

  // T13/T14：诊断、备份、修复（--yes）、迁移 **dry-run**（只出清单，绝不写）。
  if (command === 'doctor') {
    print({ ok: true, code: null, message: '自检完成（只读）', operationId: null, detail: selfCheck(stateDir) })
    return
  }
  if (command === 'backup') {
    const done = backupState(stateDir, { target: f.target })
    print({ ok: done.ok, code: done.ok ? null : 'LEDGER_CORRUPTED', message: done.ok ? `已备份到 ${done.target}` : done.error, operationId: null, detail: done })
    return
  }
  // F8（2026-11-06）：受控恢复 —— 清自举闸，让体系能重新开第一个体系主岗。
  // 这是**唯一**能清 bootstrappedAt 的路径；它不在工具面、不在斜杠命令里，只有裸终端能走。
  if (command === 'reset-bootstrap' || f['reset-bootstrap'] === true) {
    const actor = String(f.session ?? '').trim()
    const reason = String(f.reason ?? '').trim()
    if (f.check === true || f.dry === true) {
      print({ ok: true, code: null, message: '预检（只读，未写任何东西）', operationId: null, detail: inspectBootstrapReset(stateDir) })
      return
    }
    const done = resetBootstrap(stateDir, {
      actorSessionId: actor,
      reason,
      confirm: String(f.confirm ?? '').trim(),
      operationId: f['operation-id'],
    })
    print(done)
    return
  }
  if (command === 'governance') {
    print({ ok: true, code: null, message: '体系治理体检（只读）', operationId: null, detail: systemGovernanceOf(stateDir) })
    return
  }
  if (command === 'repair') {
    const done = repairState(stateDir, { yes: f.yes === true })
    print({ ok: done.ok, code: done.ok ? null : done.code || 'LEDGER_CORRUPTED', message: done.ok ? '修复完成' : done.error, operationId: null, detail: done })
    return
  }
  if (command === 'migrate') {
    const domainsFile = resolveDomainsFile(f)
    if (!domainsFile) {
      print({
        ok: false,
        code: 'LEDGER_CORRUPTED',
        message: '没有旧账路径：请传 `--domains <path>`（或设 DSH_DOMAIN_BRIDGE_DOMAINS / 插件 config 的 domainsFile）',
        operationId: null,
        detail: { hint: '例：node bin/post-owner.mjs migrate --domains <旧账目录>/domains.json' },
      })
      return
    }
    const planned = planMigration(domainsFile, { stateDir })
    if (!planned.ok) {
      print({ ok: false, code: planned.code, message: planned.error, operationId: null, detail: planned })
      return
    }
    const counts = planned.counts
    const preview = `即将写 ${counts.planned} 条到 ${postsFile(stateDir)}（其中终结 ${counts.terminated} 条；已在账的 ${counts.skipped} 条会被跳过）`

    // 默认仍是 dry-run；`--apply` 才进入写盘分支。
    if (f.apply !== true) {
      print({
        ok: true,
        code: null,
        message: `${migrationSummary(planned)} —— dry-run，未写盘`,
        operationId: null,
        detail: { ...planned, apply: false, preview },
      })
      return
    }

    // 要写盘：先打印"即将写什么"，再校验确认 token（缺了/错了都拒绝，且**不写**）。
    if (String(f.confirm ?? '') !== 'YES-MIGRATE') {
      print({
        ok: false,
        code: 'CONFIRM_REQUIRED',
        message: `${preview}。写盘需要显式确认：加 \`--confirm YES-MIGRATE\`（本次没有写任何东西）`,
        operationId: null,
        detail: { apply: false, preview, plan: planned.plan, counts },
      })
      return
    }
    const applied = applyMigration(domainsFile, { stateDir, confirm: 'YES-MIGRATE' })
    print({
      ok: applied.ok,
      code: applied.ok ? null : applied.code || 'LEDGER_CORRUPTED',
      message: applied.ok
        ? `${preview} —— 已写盘 ${applied.applied} 条，跳过 ${applied.skipped} 条（${applied.file}）`
        : `写盘失败：${applied.error}`,
      operationId: null,
      detail: { ...applied, preview, counts },
    })
    return
  }

  if (command === 'status') {    const read = readBook(stateDir)
    if (!read.ok) {
      print({ ok: false, code: read.code, message: `账本读不懂：${read.error}`, operationId: null })
      return
    }
    const book = read.book
    const rows = book ? postsView(book) : []
    print({
      ok: true,
      code: null,
      message: book ? `共 ${rows.length} 个岗位` : '账本还不存在（空体系）',
      operationId: null,
      detail: { stateDir, posts: rows, postsCounts: book ? postsCountsOf(book) : { total: 0, staffed: 0, vacant: 0, terminated: 0 } },
    })
    return
  }

  if (!command) usage('缺少命令')

  // 写命令：身份必填（CLI 没有宿主注入，只能由操作者声明「我是谁」）
  if (!sessionId) usage(`命令 ${command} 需要 --session（操作者身份）`)

  let receipt
  if (command === 'post') {
    receipt = openPost(stateDir, { ...common, note: f.note, confirmReuseName: f.confirmReuseName === true })
  } else if (command === 'claim') {
    receipt = claimPost(stateDir, { ...common, targetSessionId: f.to })
  } else if (command === 'handoff') {
    receipt = handoffPost(stateDir, { ...common, toSessionId: f.to, reason: f.reason })
  } else if (command === 'release') {
    receipt = releasePost(stateDir, { ...common })
  } else if (command === 'terminate') {
    receipt = terminatePost(stateDir, { ...common, note: f.note })
  } else {
    usage(`不认识的命令：${command}`)
    return
  }
  print(receipt)
}

try {
  main()
} catch (error) {
  // 永不抛栈：CLI 的失败也用统一回执说清楚。
  print({
    ok: false,
    code: 'LEDGER_CORRUPTED',
    message: `命令行执行失败：${error && error.message ? error.message : String(error)}`,
    operationId: null,
  })
}
