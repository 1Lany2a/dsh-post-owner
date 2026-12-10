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
 *             recover-system-post               （本机维护：既有空缺体系主岗的代认领）
 *             release-stale-system-post         （本机维护：结束不可用的体系主岗任期）
 *             comm-send --post <id> --operation-id <id> --message <text> [--policy <queue|wake>]
 *             comm-receive | comm-inbox | comm-ack --message-id <id> --operation-id <id>
 *             relay-content                     （当前 Codex 项目主岗的内容与版本）
 *             relay-content --segment <duty|projectGoal|projectConstraints|projectCrossPost|longTerm|shortTasks> --text <text>
 *               --operation-id <id> --expected-revision <n>
 *               [--expected-file-sha <sha> --expected-section-sha <sha>]
 *               [--replace-project-phases]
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
 *     --expected-revision <n>  预期版本（**受控变更必带**：release / terminate / handoff / recover）
 *     --expected-owner <sid>   预期现任（与 --expected-revision 各是一把锁，两个都给时都要对）
 *     --session-store <dir>    会话持久化目录（默认 $DSH_HOME/sessions 或 ~/.dsh/sessions）——
 *                              用来证明"目标会话确实存在"，找不到就拒绝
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
import { claimPost, handoffPost, openPost, releasePost, setDuty, terminatePost } from '../lib/core/primitives.js'
import { postsView, postsCountsOf, readBook } from '../lib/core/posts.js'
import { selfCheck, backupState, repairState } from '../lib/core/doctor.js'
import { planMigration, migrationSummary, applyMigration } from '../lib/core/migrate.js'
import { inspectBootstrapReset, resetBootstrap, systemGovernanceOf } from '../lib/core/recovery.js'
import { postsFile } from '../lib/core/posts.js'
import { bridgeHome, stateRoot } from '../lib/core/shared.js'
import { desktopRelayBindings } from '../lib/adapters/codex/relay-store.js'
import { submitCodexCommunication } from '../lib/adapters/codex/communication.js'
import { readPostContext } from '../lib/core/post-context.js'
import { buildDeskPost } from '../lib/adapters/dsh/desk.js'
import { SEGMENTS, saveSegment } from '../lib/adapters/dsh/desk-save.js'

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
      if (key === 'replace-project-phases') {
        out.flags[key] = true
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

/* ---------------------------------------------------------------- 目标会话的存在性证据 */

/**
 * **"这个会话真的存在"的证据从哪来**（2026-11-15 用户裁定 Q6）。
 *
 * 裁定：完整 id 只能证明**格式**正确；一个随手编出来的 `session-<uuid>` 如果被当成接任者，
 * 就等于"一串 ID 直接取得体系权限"。所以要向宿主要证据。而本机 CLI 是**独立进程**，
 * 拿不到宿主的 `ctx`（`ctx.agents.get()` / `ctx.sessionQuery.listSessions()` 都在进程内）。
 * 能复用的、宿主本来就维护的东西只有一个：**它自己的会话持久化目录**。
 *
 * 所以这里按"宿主写下的持久化事实"判定：
 *   `<sessionStore>/<cwd 桶>/<sessionId>/session.v3.jsonl.*`
 * 存在 ⇒ 这条会话确实被宿主创建并落过盘。
 *
 * 它证明不了什么：证明不了在线、证明不了没被归档、证明不了"操作者是谁"。
 * 这三件事 CLI 本来也无法证明（见文件头"身份"一段）。**找不到证据就拒绝**，不做"大概齐"。
 */
function resolveSessionStore(flags) {
  const explicit = String(flags['session-store'] ?? process.env.DSH_SESSION_STORE ?? '').trim()
  if (explicit) return explicit
  const home = String(process.env.DSH_HOME ?? '').trim()
  if (home) return path.join(home, 'sessions')
  const userHome = process.env.USERPROFILE || process.env.HOME || ''
  return userHome ? path.join(userHome, '.dsh', 'sessions') : ''
}

function findSessionEvidence(sessionId, storeDir) {
  const id = String(sessionId || '').trim()
  if (!id) return { ok: false, reason: 'empty-id' }
  if (!storeDir || !fs.existsSync(storeDir)) return { ok: false, reason: 'no-store', storeDir }
  let buckets = []
  try {
    buckets = fs.readdirSync(storeDir, { withFileTypes: true }).filter((entry) => entry.isDirectory())
  } catch (error) {
    return { ok: false, reason: 'store-unreadable', storeDir, error: String(error && error.message ? error.message : error) }
  }
  for (const bucket of buckets) {
    const dir = path.join(storeDir, bucket.name, id)
    try {
      if (!fs.statSync(dir).isDirectory()) continue
    } catch {
      continue
    }
    let files = []
    try {
      files = fs.readdirSync(dir)
    } catch {
      continue
    }
    // 只认持久化日志本体（`session.v3.jsonl` 及其压缩/分片形态）。
    const log = files.find((name) => /^session\.v\d+\.jsonl(\.\w+)*$/.test(name))
    if (log) return { ok: true, storeDir, bucket: bucket.name, log }
  }
  return { ok: false, reason: 'not-found', storeDir }
}

/** 证据不足时统一回执（写清"查了哪里、为什么拒绝"）。 */
function evidenceFailure(command, sessionId, evidence) {
  const where = evidence && evidence.storeDir ? evidence.storeDir : '(未解析出会话目录)'
  return {
    ok: false,
    code: 'AUTHORITY_DENIED',
    message:
      `没有证据证明 ${sessionId} 是一条真实会话（查的是 ${where} 下的持久化日志）⇒ 拒绝把权限交给它。` +
      '存量会话确实还没落盘、或目录在别处时，用 `--session-store <dir>` 指出来。',
    operationId: null,
    detail: { reason: 'target-unverified', command, target: sessionId, evidence },
  }
}

/**
 * 解析 `--expected-revision`：**只接受正整数**。
 *
 * 为什么要在 CLI 入口就卡死（2026-11-16）：
 *   `Number('abc')` 是 `NaN`，而原语用 `numberOrNull()` 把"不是数字"归一成 `null` —— 于是
 *   `--expected-revision abc` 会**悄悄退化成"没给版本"**：代退出那条会被判 `missing-expected-revision` 拒掉，
 *   但**本人退出**那条（`postId` 缺省、`currentOwner === actor`）根本不走版本判据，命令就照常执行了。
 *   用户以为"我给了版本"，实际一个字节都没校验。所以这里先按正整数校验，非法值直接拒绝、不落盘。
 *
 * @returns {{given:boolean, value:number|undefined, reason:string|null}}
 */
function readExpectedRevision(flags) {
  const raw = flags['expected-revision']
  const text = raw === undefined || raw === null ? '' : String(raw).trim()
  if (text === '') return { given: false, value: undefined, reason: 'missing-expected-revision' }
  // 只认十进制正整数：`12`、`007`（→7）。小数点、符号、科学计数法、指纹串一律视为非法。
  if (!/^\d+$/.test(text)) return { given: true, value: undefined, reason: 'invalid-expected-revision' }
  const value = Number(text)
  if (!Number.isSafeInteger(value) || value < 1) return { given: true, value: undefined, reason: 'invalid-expected-revision' }
  return { given: true, value, reason: null }
}

function desktopBindingOf(book) {
  return desktopRelayBindings(book).find((binding) => binding.threadId === process.env.CODEX_THREAD_ID)
}

function relayContent(stateDir, flags, revision) {
  const { book } = readBook(stateDir)
  const binding = desktopBindingOf(book)
  if (!binding || book.posts[binding.postId]?.layer !== 'project') {
    return { ok: false, code: 'CODEX_POST_REQUIRED', message: '请先在 DSH 指派当前 Codex 聊天担任项目主岗。' }
  }
  const { postId, actorId } = binding
  if (flags.post && flags.post !== postId) {
    return { ok: false, code: 'AUTHORITY_DENIED', message: '当前命令只维护所绑定的项目主岗。' }
  }
  const deps = { config: { stateDir } }
  if (!flags.segment) {
    const context = readPostContext({ book, postId, actorSessionId: actorId })
    if (!context.ok) return context
    const detail = buildDeskPost(null, deps, { postId, sessionId: actorId, context, subject: { ok: true } })
    if (!detail.ok) return detail
    const { duty, project, own } = detail.segments
    const projectSegments = {}
    for (const [key, { title, source }] of Object.entries(SEGMENTS)) {
      if (source === 'project') {
        projectSegments[key] = { ...project.sections[title], fileVersion: project.version }
      }
    }
    return {
      ok: true, postId, revision: detail.post.revision,
      duty, ...projectSegments,
      longTerm: { ...own.longTerm, fileVersion: own.version }, shortTasks: { ...own.shortTasks, fileVersion: own.version },
    }
  }
  if (typeof flags.text !== 'string' || !flags['operation-id'] || !revision.given) {
    return { ok: false, code: 'RELAY_CONTENT_ARGS_REQUIRED', message: '保存需要正文、操作号和读到的岗位版本。' }
  }
  const operationId = flags['operation-id']
  if (flags.segment === 'duty') {
    return setDuty(stateDir, { postId, actorSessionId: actorId, note: flags.text, expectedRevision: revision.value, operationId })
  }
  if (book.posts[postId].revision !== revision.value) {
    return { ok: false, code: 'REVISION_CONFLICT', message: '岗位已更新，请重读内容后保存。' }
  }
  return saveSegment(deps, {
    postId, sessionId: actorId, operationId, segment: flags.segment, text: flags.text,
    expectedFileSha: flags['expected-file-sha'], expectedSectionSha: flags['expected-section-sha'],
    replaceProjectPhases: flags['replace-project-phases'] === true,
  })
}

async function main() {
  const parsed = parseArgv(process.argv.slice(2))
  const command = parsed.command
  const f = parsed.flags
  const stateDir = resolveStateDir(f)
  if (!stateDir) usage('拿不到账本目录：请传 --state-dir 或设置 DSH_DOMAIN_BRIDGE_HOME')

  const sessionId = String(f.session ?? '').trim()
  if (['relay-send', 'comm-send', 'comm-receive', 'comm-inbox', 'comm-ack'].includes(command)) {
    const binding = desktopBindingOf(readBook(stateDir).book)
    if (!binding) {
      print({ ok: false, message: '请在已指派到项目岗位的 Codex 聊天中调用正式通信。' })
      return
    }
    const action = command === 'relay-send' ? 'send' : command.slice(5)
    const result = await submitCodexCommunication(stateDir, binding, action, {
      target: f.post, message: f.message, operationId: f['operation-id'], policy: f.policy,
      messageId: f['message-id'], limit: Number(f.limit) || undefined,
      correlationId: f['correlation-id'], forwardOfMessageId: f['forward-of-message-id'],
    })
    print(result)
    if (!result.ok) process.exitCode = 1
    return
  }
  /* 预期版本**先在这里校验一次**（只认正整数），再进 common。
     非法值直接拒绝：不然它会被原语归一成 `null`，等于"没给版本"，而本人退出那条根本不看版本，
     命令就带着一个从未被校验过的数字跑完了。 */
  const revision = readExpectedRevision(f)
  if (revision.reason === 'invalid-expected-revision') {
    print({
      ok: false,
      code: 'REVISION_CONFLICT',
      message:
        `\`--expected-revision\` 必须是正整数（收到 ${JSON.stringify(String(f['expected-revision']))}）。` +
        '先 `status` 看一眼岗位当前版本；不是数字的值不会被当成"没给"而放行——那等于假装校验过了。',
      operationId: null,
      detail: { reason: 'invalid-expected-revision', received: String(f['expected-revision']) },
    })
    return
  }
  if (command === 'relay-content') {
    print(relayContent(stateDir, f, revision))
    return
  }
  const common = {
    postId: f.post,
    name: f.name,
    project: f.project,
    operationId: f['operation-id'],
    expectedRevision: revision.value,
    expectedOwnerSessionId: f['expected-owner'],
    actorSessionId: sessionId,
    kind: 'command',
  }

  // T13/T14：诊断、备份、修复（--yes）、迁移 **dry-run**（只出清单，绝不写）。
  if (command === 'doctor') {
    print({ ok: true, code: null, message: '自检完成（只读）', operationId: null,
      detail: selfCheck(stateDir, { ownerEvidence: (id) => findSessionEvidence(id, resolveSessionStore(f)) }) })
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
    print({ ok: true, code: null, message: '体系治理体检（只读）', operationId: null,
      detail: systemGovernanceOf(stateDir, { ownerEvidence: (id) => findSessionEvidence(id, resolveSessionStore(f)) }) })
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

  // ── 本机维护：**既有空缺体系主岗**的代认领（2026-11-15 用户裁定 Q6 + B2 §本地维护入口）。
  //
  // 三条纪律（缺一条就拒绝，且**零写盘**）：
  //   ① 目标会话必须有存在性证据（`findSessionEvidence`）——一串编出来的 id 不许拿到体系主权限；
  //   ② 必须写 `--post` 与 `--expected-revision`：岗位在"人看图 → 敲参数"之间可能已经变了；
  //   ③ 身份固定为 `human:local`（本机维护），并显式带上 `localMaintenance` —— 原语据此只放行
  //      "既有空缺体系主岗"这一种形状，别的动作一概不认这个标记。
  if (command === 'recover-system-post') {
    const target = String(f.to ?? '').trim()
    const postId = String(f.post ?? '').trim()
    if (!postId) usage('recover-system-post 需要 --post <项目>:system')
    if (!target) usage('recover-system-post 需要 --to <会话id>（要恢复给哪条会话）')
    if (f['expected-revision'] === undefined) {
      print({
        ok: false,
        code: 'REVISION_CONFLICT',
        message: '恢复既有空缺体系主岗必须带 `--expected-revision <n>`（先 `status` 看一眼当前版本，再提交）',
        operationId: null,
        detail: { reason: 'missing-expected-revision' },
      })
      return
    }
    const evidence = findSessionEvidence(target, resolveSessionStore(f))
    if (!evidence.ok) {
      print(evidenceFailure(command, target, evidence))
      return
    }
    const receipt = claimPost(stateDir, {
      postId,
      targetSessionId: target,
      actorSessionId: 'human:local',
      localMaintenance: true,
      expectedRevision: revision.value,
      operationId: f['operation-id'],
      kind: 'command',
    })
    print({
      ...receipt,
      message:
        `${receipt && receipt.message ? receipt.message : '已完成'}` +
        `（本机维护入口；目标会话的证据仅限「曾由该宿主落盘」：${evidence.bucket}/${evidence.log}）`,
      detail: {
        ...(receipt && receipt.detail ? receipt.detail : {}),
        entry: 'local-maintenance',
        // 回执只承诺到这一步：这条会话**曾由该宿主落盘**。它证明不了在线、未归档，也证明不了操作者是谁。
        targetEvidence: { ...evidence, proves: 'persisted-by-host' },
      },
    })
    return
  }

  if (command === 'release-stale-system-post') {
    if (f.confirm !== 'RELEASE-STALE-SYSTEM-POST' || !String(f.reason ?? '').trim() ||
        !String(f.post ?? '').trim() || !String(f['expected-owner'] ?? '').trim() || !revision.given) {
      usage('应急退出需要 --post、--expected-owner、--expected-revision、--reason 及 --confirm RELEASE-STALE-SYSTEM-POST')
    }
    print(releasePost(stateDir, { ...common, actorSessionId: 'human:local', recoveryReason: f.reason }))
    return
  }

  if (!command) usage('缺少命令')

  // 写命令：身份必填（CLI 没有宿主注入，只能由操作者声明「我是谁」）
  if (!sessionId) usage(`命令 ${command} 需要 --session（操作者身份）`)
  /* ── 2026-11-15（首批补修）：**普通命令不许自报保留身份**。
     `human:local` 是"本机维护"这个动作的专用身份，只由 `recover-system-post` 内部使用。
     如果 `claim` / `handoff` / `post` 也能 `--session human:local`，那枚徽章就成了通用代操作通道
     （例如把任意普通岗代认领给任意会话，绕开 `canManage` 的会话侧判定）。
     所以普通命令显式拒绝它：要用维护能力，就走那条只办"既有空缺体系主岗"的专用子命令。 */
  if (String(sessionId).toLowerCase() === 'human:local') {
    usage('普通命令不接受保留身份 `human:local`：它只用于 `recover-system-post`（本机维护恢复空缺体系主岗）')
  }

  let receipt
  if (command === 'post') {
    receipt = openPost(stateDir, { ...common, note: f.note, confirmReuseName: f.confirmReuseName === true })
  } else if (command === 'claim') {
    // 代认领给某个会话时也要证据：否则 CLI 就成了"用一串 id 换权限"的入口。
    if (String(f.to ?? '').trim()) {
      const evidence = findSessionEvidence(f.to, resolveSessionStore(f))
      if (!evidence.ok) {
        print(evidenceFailure(command, f.to, evidence))
        return
      }
    }
    receipt = claimPost(stateDir, { ...common, targetSessionId: f.to })
  } else if (command === 'handoff') {
    // 换任把权限交给 `--to`：同样必须有存在性证据（B2：目标资格由宿主适配层提供证据）。
    const evidence = findSessionEvidence(f.to, resolveSessionStore(f))
    if (!evidence.ok) {
      print(evidenceFailure(command, f.to, evidence))
      return
    }
    receipt = handoffPost(stateDir, { ...common, toSessionId: f.to, reason: f.reason })
  } else if (command === 'release') {
    /* ── 2026-11-16（收尾）：**CLI 的写请求必须带 `--expected-revision`**。
       上一版允许"只给 `--expected-owner`"，那是不够的：同一个会话可以离岗再上岗，
       两段任职的负责人 id **一模一样**，只有版本能区分。只给 id 的旧请求在重新上岗后会命中现任、
       退掉**新**那段任职，而回执看起来完全正常。
       `--expected-owner` 仍然有用，但它只是**附加**校验（对不上回 STALE_HOLDER）。 */
    if (!revision.given) {
      print({
        ok: false,
        code: 'REVISION_CONFLICT',
        message:
          '退出必须带 `--expected-revision <n>`（先 `status` 看一眼当前版本再提交）。' +
          '只给 `--expected-owner` 不够：同一会话离岗再上岗时负责人 id 相同，只有版本能区分两段任职。' +
          '重试请沿用原请求的版本与 `--operation-id`。',
        operationId: null,
        detail: { reason: 'missing-expected-revision' },
      })
      return
    }
    receipt = releasePost(stateDir, { ...common, expectedRevision: revision.value })
  } else if (command === 'terminate') {
    receipt = terminatePost(stateDir, { ...common, note: f.note })
  } else {
    usage(`不认识的命令：${command}`)
    return
  }
  print(receipt)
}

try {
  await main()
} catch (error) {
  // 永不抛栈：CLI 的失败也用统一回执说清楚。
  print({
    ok: false,
    code: 'LEDGER_CORRUPTED',
    message: `命令行执行失败：${error && error.message ? error.message : String(error)}`,
    operationId: null,
  })
}
