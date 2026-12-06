/**
 * Run the fixed suite list with a separate temporary bridge home for every suite.
 * The lock prevents simultaneous runs from hitting Windows process limits.
 *
 * Usage: node test/run-all.mjs [--lock-check]
 * Exit codes: 0 for success, 1 for a suite failure, 2 when another run holds the lock.
 */
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  acquireLock,
  alive,
  busyNotice,
  fileAgeMs,
  lockFile,
  readLock,
  releaseOnExit,
  STALE_AFTER_MS,
} from './_runall-lock.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.dirname(here)
const flags = new Set(process.argv.slice(2))

// 只查不跑：CI/人想知道"现在跑合不合适"时用，永远不抢锁、不写任何东西。
// 三种情形要分开说（2026-11-02 体系主 nit）：文件不存在 / 文件在但读不懂 / 文件在且读得出持有者。
// 旧版把前两种混成一句"锁文件不存在或已释放"，对第二种说了半句假话。
if (flags.has('--lock-check')) {
  const file = lockFile()
  const holder = readLock()
  if (!holder) {
    if (!fs.existsSync(file)) {
      console.log(`没有 run-all 在跑（锁文件不存在或已释放）：${file}`)
      process.exit(0)
    }
    // 文件在、但读不出持有者：要么是另一个 run-all 刚建好锁、内容还没写完，
    // 要么是这把锁真的坏了。两种都不该假装"没人在跑"。
    const age = fileAgeMs(file)
    console.log(`锁文件存在但内容不可读：${file}`)
    if (age !== null && age < STALE_AFTER_MS) {
      console.log(`  刚被创建（${Math.round(age)} ms 前），很可能另一个 run-all 正在启动、内容还没写完。`)
      console.log('  现在跑会被判忙（约 200 ms 重读后才报忙）——稍等几秒再试。')
      process.exit(2)
    }
    console.log(`  已存在 ${age === null ? '?' : Math.round(age / 1000)} 秒 —— 属残锁，下一次 run-all 会直接接管。`)
    process.exit(0)
  }
  if (!alive(holder.pid)) {
    console.log(`锁文件是残锁：pid ${holder.pid} 已不在（下一次 run-all 会直接接管）。`)
    console.log(`  开始于：${holder.at ?? '(未记录)'}`)
    console.log(`  目录：${holder.cwd ?? '(未记录)'}`)
    process.exit(0)
  }
  console.log(busyNotice(holder))
  process.exit(2)
}

// 互斥闸：抢不到就退出，绝不并发跑。exit 2（环境忙）与 exit 1（用例红）分开。
const lock = acquireLock()
if (!lock.ok) {
  console.log(busyNotice(lock.holder))
  process.exit(2)
}
releaseOnExit()

const suites = [
  // v1.0（T16a-1）：run-all 自己的互斥闸（抢锁/残锁接管/只放自己的锁/--lock-check 退出码）。
  'runall-lock.test.mjs',
  // v1.0（T16a-1 断账）：send 的「岗位 → 负责人」以 posts.json 为唯一真值（空岗/终结/查不到/重名/离线都不猜人）。
  'apply-boot.test.mjs',
  'cwd-resolution.test.mjs',
  'register-path.test.mjs',
  'send-ledger.test.mjs',
  // v1.0（T16a-1 断账）：create_domain_session 只建会话、不记账；claim:true 明说已废弃（两本账 SHA256 不变）。
  'create-no-books.test.mjs',
  // v1.0（T16a-1 ②.5）：`dutiesOf()` 换源到 posts.json（/state、list_domain_sessions、send 的 self 全走它）。
  'state-ledger.test.mjs',
  // v1.0（T16a-1）：工具面收敛后，**对外/模型可见文本不许再出现 send_to_domain**（+ 审计词表跟着走）。
  'tool-surface-text.test.mjs',
  // v1.0（T16a-1 ②）：交接六步接上真 create_domain_session + send（真建会话/真投卡/失败不换人）。
  'handoff-wiring.test.mjs',
  // ★ 命令层账本断言：每条命令跑完**读 posts.json**（L3 /post 因 harness 喂不进 cwd 而显式 skip）。
  'command-ledger.test.mjs',
  /* 2026-11-25（p4）：**任职状态标题**——认领/换任/退出后按账本事件时间给当事会话写
     【在岗】/【离岗】标题；拒绝、重放、无变更不动；离线、服务缺失、外部 Codex 会话如实跳过。 */
  'session-title.test.mjs',
  // ★ 裁决 J-bootstrap：空账本允许开第一个 system 岗（带 note / 只此一次 / 不给额外权限）。
  'bootstrap-post.test.mjs',
  'bootstrap.test.mjs',
  'hub.test.mjs',
  /* 2026-11-17（前端阶段）：**岗位台的数据面**（/desk、/desk/me、/desk/ticket、/desk/post、/desk/segment）。
     只认本机 + 宿主承认的连接；详情与保存在宿主可信执行上下文里跑（拿不到活会话就不给正文）；
     动作预判逐格来自权限表并指得出该去哪条会话。 */
  'desk.test.mjs',
  /* 2026-11-17 晚（V31 收口）：**页面读写授权**——票由宿主在会话里签、绑一条会话、
     有有效期、nonce 一次性取票；读与写共用同一个门，缺票时没有正文、不写文件。 */
  'desk-auth.test.mjs',
  /* 2026-11-17 晚（V30 收口）：**受控写入点**——三段各自的权限、读版本、冲突不写、
     同一操作号只落盘一次、只改目标章节（文件头与其它章节逐字不动）。 */
  'desk-save.test.mjs',
  /* 2026-11-23（9916 轮）：**开空岗时手动填写岗位内容**——职责进账本 note、本岗长期目标与
     短期任务进岗位工作文件；只填岗位名仍合法；未登录零写入；同号重试只开一个岗且不覆盖已有文件。 */
  'post-fields.test.mjs',
  /* 2026-11-24：**体系总览的岗位详情编辑**——已登录宿主用户从详情弹窗维护职责 / 项目共同目标 /
     本岗长期目标 / 短期任务；复用 setDuty + saveSegment 的权限、版本、冲突与同号幂等；
     未授权与过期编辑零写盘，保存后能重读，空岗可按契约建工作文件补填。 */
  'hub-post-edit.test.mjs',
  /* 2026-11-24：**总览布局 / 协作空间 / 详情收敛**——右侧标题不重名、子页嵌入态收页头、
     导航用真实来源拼绝对地址；新建项目同层卡片、终结区在「＋」之后；详情 info（状态/材料/任职记录/
     缺文件原因），协作空间把账本叠到快照上。 */
  'hub-layout-detail.test.mjs',
  /* 2026-11-17（前端阶段）：**客户端半边**在假 GUI 里真跑 —— 三个挂载点、命令送进目标会话、
     文件段走受控写入点、目标会话打不开时如实失败、非本源 message 一律不理。 */
  'client-desk.test.mjs',
  'client-menu-order.test.mjs',
  'codex-relay.test.mjs',
  'communication-core.test.mjs',
  'communication-adapter.test.mjs',
  'communication-http.test.mjs',
  'lifecycle.test.mjs',
  'menu.test.mjs',
  'owner-sessions.test.mjs',
  // RETIRED (T16a-1)：验的是 domains.json 的并发抢写，1.0 已不写该文件。替代者 posts-concurrency。
  'robustness.test.mjs',
  'state.test.mjs',
  /* 2026-11-28（p4，项目主派工）：**任职生命周期索引**——界面上的「历史会话 / 离岗时间」只认
     岗位账本的任职事件（claim/handoff/release/terminate），按 from/to 形状判类型、不认 reason 文本；
     覆盖本人退出、换任前任、再次上岗、跨项目、终结岗位、迁移旧数据缺字段与事件缺 at。 */
  'tenure-history.test.mjs',
  /* 2026-11-28：守「/state.tenure 是数组不是对象」这条契约。
     没有它的话，hub 按对象索引数组（离岗恒 0、项目历史恒空）在 67/67 全绿下也发现不了。 */
  'tenure-shape.test.mjs',
  /* 2026-11-28 返修：会话选择器（原生 select → 自绘 listbox）+ 下拉主题判据。
     这两条在 68/68 全绿时仍然存在，只有真浏览器交互才看得见。 */
  'picker-theme.test.mjs',
  /* 2026-11-28（B6 补齐）：PROJECT.md 骨架同源 + changelog/ 目录与模板 +
     受控位置解析 + "缺失/空骨架/部分待维护/齐全/旧格式" 五种反馈各不同。 */
  'project-materials.test.mjs',
  /* 2026-11-29（第一阶段）：项目记录类材料——变更记录受控写入（正常/重试/越权/路径/冲突）、
     岗位工作断点（hex 子目录/换任续写/损坏跳过/同名隔离）、阶段目标、项目文件里的 postlog 入口、
     以及 desk-save 权限矩阵与被修正的误导文案。 */
  'project-records.test.mjs',
  /* 2026-11-29（第一阶段复核）：模板作者规则两处一致、PROJECT.md 三节受控保存、
     阶段块替换/清空（含多条与未结构化正文）、文件自身标识的幂等、多项目任职判定、
     验收补记关联、真实路径边界、主岗代留的作者归属。 */
  'project-records-review.test.mjs',
  /* 2026-11-29（第一阶段）：受控写入工具的**注册面**——工具是否注册、参数里有没有 sessionId 入口、
     以及"作者只认 exec.agent.id、args 里伪造的 sessionId 一律无效"。 */
  'records-tools-registration.test.mjs',
  'project-context-phase2.test.mjs',
  'ui-open.test.mjs',
  // v0.9.x（68 写入层）：事件流 ledger 的形状/落盘/收口/读侧/并发。
  'ledger.test.mjs',
  // 67（岗位与会话解耦）：空岗/填入/交出变空岗/三态/权限/幂等/200 例属性。
  // v1.0（T2）：岗位账本 v2（state/posts.json 唯一真值 / 版本闸 / 只读旧格式 / 锁 / 幂等 / 零写盘）。
  'posts-ledger.test.mjs',
  // v1.0（T3）：五条原语（post / claim / handoff / release / terminate）+ 200 例属性测试。
  'posts-primitives.test.mjs',
  /* 2026-11-15（首批补修）：**按动作授权 / 预期任职 / 重放 / 首次建制 / 体系主岗恢复**。
     这份文件是首批新增的 16 条钉子（B2 权限表逐格、两种过期请求、重放不回写、本机维护只办既有空缺）。
     它原来**没进这份清单** ⇒ "全绿"证明不了它跑过；现在补进来，默认 `npm test` 就会覆盖。 */
  'authority.test.mjs',
  /* 2026-11-16（收尾）：**退出版的版本校验**——同一会话离岗再上岗后，代退出只给负责人 id 或
     给上一段任职的旧版本都必须被拒（工具面 + CLI 真进程各三条）；重试沿用原版本与 operationId 是幂等回放。 */
  'exit-tenure.test.mjs',
  /* 2026-11-15（首批补修）：本机维护 CLI 的行为验收（真跑进程）——
     `recover-system-post` 的证据/版本前置、普通命令拒绝保留身份 `human:local`、release 必须带预期任职。 */
  'cli-recover.test.mjs',
  /* 2026-11-16（B6/B1 后端批次）：**项目材料确认 + 岗位正文读取**。
     `progress/<完整 postId 的十六进制>.md` 的唯一路径规则、文件头校验、换工作目录/换人仍读同一份、
     越权/前任/空岗拒绝、缺文件与"明确暂无任务"分开、`/project link` 只写项目记录、`/project fill` 只补缺失。 */
  'post-context.test.mjs',
  /* 2026-11-16（B1/B4/B5 批次）：**职责维护 + 任后上下文交付 + 新建会话接任**。
     `set_duty` 的权限/版本/交接窗口三条前置；交付的 inline/queued/failed/skipped 四种结果；
     `/handoff --to new` 先建会话再提交一次归属，建会话失败或在建会话期间换人都不会误提交。 */
  'delivery-duty.test.mjs',
  /* 2026-11-16（后端第二批补办 B4）：**新建换任的顺序**——确定无权/过期/空岗/已终结/活动窗口
     一律在宿主建会话之前拒（create 零调用、账本零字节）；同一 commandId 只建一次、只换一次、只发一次摘要；
     建会话成功但提交失败时先查账、重试复用已建会话；提交用创建前读到的那段任职复校。 */
  'handoff-preflight.test.mjs',
  /* 2026-11-16（后端第二批补办 B6）：**根上指针 + 子目录正文**两处候选与用途、`check` 列全、
     `link` 回执印账本实际保存的相对位置 + 登记前后材料摘要（只记账不动文件）。 */
  'project-candidates.test.mjs',
  // v1.0（T4）：身份只认宿主 exec.agent.id + 五原语工具面（无 force）+ 代操作走 authority。
  'tools-identity.test.mjs',
  // v1.0（T5）：CLI 接入同一套原语与锁 —— 100 并发认领只 1 成功 / operationId 幂等 / 唯一名 tmp。
  'posts-concurrency.test.mjs',
  // v1.0（T6）：安全通道 —— deny / privilege / integrity 三类留痕 + 业务零写盘。
  'posts-security.test.mjs',
  // v1.0（T7–T11）：交接编排六步 / 交接撤回 / 通讯放行 / 事件流接线 / 告示板。
  'handoff-board.test.mjs',
  // v1.0（T13–T14）：自检 / doctor / backup / repair --yes / 迁移 dry-run。
  'doctor-migrate.test.mjs',
  // v1.0（T15）：GUI 契约（静态夹具）—— posts[] 消费 / 暂停入口移除 / /adopt 摘除。
  'gui-contract.test.mjs',
  // v1.0（2026-10-29）：空岗三命令 /post /newpost /unpost（权限/空岗/零写盘/墓碑）。
  // 69（交接后通知在跑的人）：广播 helper + 三处写入口（/handoff ×2、claim 强制交接）集成。
  // ── 内核解耦（feat/kernel-decouple，2026-11-06）新增 ──
  // F1：事件流统一信封 + 类型注册表 + 双读兼容解析器。
  'f1-events.test.mjs',
  // F4：一套锁（二次比对 / foreign host / 旧锁兼容 / 跨进程互斥 / 原子写不留 tmp）。
  'f4-lock.test.mjs',
  // F8 + F5：体系主岗不许终结 / claim 不再免检 / 受控恢复 / 体检差异护栏 / 交接窗绑 revision。
  'f8-selfdefense.test.mjs',
  // F7：迁移 fail-closed（坏账本/版本过新一律拒绝，绝不拿空账本覆盖；自动备份 + 进锁）。
  'f7-migrate.test.mjs',
  // F2：幂等表读进锁内（旧快照不覆写）+ 锁内第二次判定 + 提交顺序护栏。
  'f2-idempotency.test.mjs',
  // F6：告示板死链路删除（承认今天不排队）+ 最近事件摘要改按 eventType（不再全 null）。
  'f6-board.test.mjs',
  // 内核新增：绑定表（路径→项目身份，绝不退回目录名）与 ActorContext（分档信任，内核侧判定）。
  'bindings.test.mjs',
  'actor.test.mjs',
  // shared.js 三分拆：转发层导出不丢 + 宿主胶水搬出 core + 纯函数行为等价。
  'shared-split.test.mjs',
  // session-factory 整文件搬进 adapters/dsh：导出集合相等 + 转发层零 ctx + 正文逐字相等 + 依赖方向。
  'session-factory-move.test.mjs',
  // 账本身份段（systemId / projects / bindings）阶段 1：只写不读，行为逐字不变。
  'ledger-identity.test.mjs',
  // 阶段 2（2026-11-07）：绑定优先 / cwd 兜底 / 有歧义不许换尺子 —— 项目解析的唯一入口。
  'project-resolver.test.mjs',
  // 回归护栏：stateDir 为空时必须走 stateRoot 解析（否则绑定永不生效 —— 实测踩到的静默失败）。
  'project-resolver-statedir.test.mjs',
  // A+C（2026-11-12）：项目根 + 骨架位置的唯一解析/记账入口（schema 兼容 / 受限深度发现 /
  // 0-1-多候选 / 只读纪律）。事故原型：PROJECT.md 在 `model-manager-package/` 子目录里 ⇒ 被判未接入。
  'project-facts.test.mjs',
  // L4 契约：三个适配器同一输入结论逐字相同（差异是事故）；信任分档真的在拦。
  'l4-contract.test.mjs',
  // L5 验收：假 harness-b 跑通全治理 + **core 相对基线零改动**（git + sha256 两种口径）。
  'l5-harness-b.test.mjs',
  // ── 2026-11-09（施工清单：交接投递瘦身 / /spawn / 代操作统一 / 文档规范固化）新增 ──
  // A1–A5 + B1b + B2：交接卡解析口径（`###` 不截断 / 跳已完成 / 取头取尾防翻转 / schema v2 /
  // 候选文件池 / 回退文案去假话 / 按层分骨架），含真实 `D:\xiangmu\PROJECT.md` 与构造样本两类。
  'handoff-card-parse.test.mjs',
  // G1 + G2：`/initialize` 的项目根判定改查账本绑定表（有歧义不许换尺子、不存在不新建目录），
  // 以及英文骨架 → 中文骨架（否则交接卡永远 sectionsMissing）。
  'project-root-binding.test.mjs',
  // C1 + C2：`/spawn` 三步（校验岗位 → 建会话 → 代它认领）与 `/newpost` 别名同结果。
  'spawn.test.mjs',
  // D2：代退役后对被释放会话发一条 inject（离线如实报"没送到"、账本照常已改、拒绝路径零写盘）。
  'proxy-ops.test.mjs',
  // ── 2026-11-12（「对体系」＝人直接操作）新增 ──
  // 保留操作者 id `human:gui`：空体系也点得动 / 三条边界（不开 system 岗、不当认领目标、
  // 不 register system|project）/ 白名单 / 留痕 / 老路径逐字不变。
  'human-actor.test.mjs',
]
const discovered = fs.readdirSync(path.dirname(fileURLToPath(import.meta.url))).filter((name) => name.endsWith('.test.mjs'))
const missing = discovered.filter((name) => !suites.includes(name))
const unknown = suites.filter((name, index) => !discovered.includes(name) || suites.indexOf(name) !== index)
if (missing.length || unknown.length) {
  console.error(`套件清单不一致。未登记：${missing.join(', ')}；缺失或重复：${unknown.join(', ')}`)
  process.exit(1)
}

const base = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-domain-bridge-runall-'))
const rows = []
let failed = 0

for (const suite of suites) {
  const home = path.join(base, suite.replace(/\.m?js$/, ''))
  fs.mkdirSync(home, { recursive: true })
  const started = Date.now()
  const run = spawnSync(process.execPath, [path.join(here, suite)], {
    cwd: pluginDir,
    env: { ...process.env, DSH_DOMAIN_BRIDGE_HOME: home },
    encoding: 'utf8',
    // Keep suite diagnostics even when they exceed the default output buffer.
    maxBuffer: 64 * 1024 * 1024,
  })
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
  const code = run.status === null ? 1 : run.status
  const cases = /用例\s*(\d+)/.exec(output)
  const scenarios = /^(?:=== communication[- ](?:adapter|http): )?\d+\/(\d+) (?:scenarios )?passed(?: ===)?\r?$/m.exec(output)
  const caseCount = cases?.[1] ?? scenarios?.[1]
  // 跳过数：套件自己打的 `[SKIP]` 行。**必须汇总到总行**——否则 "25/25 通过" 会被读成全绿，
  // 而实际上有几条根本没验（2026-11-02 体系主点名的最后一处"套件假绿"）。
  const skipped = (output.match(/\[SKIP\]/g) || []).length
  const lines = output.trim().split(/\r?\n/).filter((line) => line.trim())
  rows.push({
    suite,
    code,
    cases: caseCount === undefined ? null : Number(caseCount),
    skipped,
    ms: Date.now() - started,
    last: lines.length ? lines[lines.length - 1].trim() : '(no output)',
    tail: lines.slice(-25).join('\n'),
  })
  if (code !== 0) failed += 1
}

fs.rmSync(base, { recursive: true, force: true })

console.log('')
console.log(`=== dsh-domain-bridge test suites (${suites.length}) ===`)
for (const row of rows) {
  const count = row.cases === null ? '用例 ?' : `用例 ${row.cases}`
  const status = row.code === 0 ? (row.skipped ? `PASS·${row.skipped}SKIP` : 'PASS') : `FAIL(${row.code})`
  console.log(`${status.padEnd(13)} ${row.suite.padEnd(22)} ${count.padEnd(10)} ${String(row.ms).padStart(6)}ms  ${row.last}`)
}
const total = rows.reduce((sum, row) => sum + (row.cases ?? 0), 0)
const skippedTotal = rows.reduce((sum, row) => sum + (row.skipped ?? 0), 0)
const passedTotal = total - skippedTotal
// 总行必须同时报「通过 / SKIP / 合计」三项：只报合计数时，skip 会被读成全绿。
console.log(`=== ${rows.length - failed}/${rows.length} 套件通过 | ${passedTotal} 通过 + ${skippedTotal} SKIP | 用例合计 ${total} ===`)
if (skippedTotal > 0) {
  console.log(`⚠️  有 ${skippedTotal} 条用例是 SKIP，不是通过——它们没验，别把这行当全绿。`)
}

for (const row of rows.filter((item) => item.code !== 0)) {
  console.log('')
  console.log(`--- ${row.suite} 输出尾部 ---`)
  console.log(row.tail)
}

process.exit(failed ? 1 : 0)
