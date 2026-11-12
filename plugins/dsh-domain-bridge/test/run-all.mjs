/**
 * dsh-domain-bridge — run EVERY test suite with one command.
 *
 * 为什么要有它：`package.json` 的 `scripts.test` 以前只串 `smoke.mjs`，其余套件
 * （bootstrap / commands / hub / lifecycle / menu / registrations / retire / robustness / state / wizard）
 * 在 `npm test` 里**根本不跑**——它们的绿是"手动跑过一次"，不是"每次提交都验证"。这里把全部套件串起来，
 * 一条命令给全量结论。
 *
 * 隔离纪律（这条比跑通更重要）：**每个套件一个独立的临时 `DSH_DOMAIN_BRIDGE_HOME`**，
 * 跑完整棵临时目录删掉。绝不允许任何套件落到真实的 `~/.dsh/dsh-domain-bridge`（真机状态目录）
 * 或体系索引（`<体系根>/_registry/domains.json`）——那是用户的数据，测试只许碰自己的临时副本。
 * （`smoke.mjs` 自己还会再 mkdtemp 一层并覆盖这个变量，两层都指向临时目录，不冲突。）
 *
 * 并发纪律（2026-11-02 体系主要求）：**同时只允许一份 run-all 在跑**。
 * 一份 run-all 会串起 19 个套件，其中 posts-concurrency 同时拉起 10 个 node 子进程；
 * 两份并行就是两倍瞬时进程，Windows 上会撞句柄/资源上限，表现成"跑一半随机红"——那是假信号。
 * 所以这里有一道互斥闸（见 `_runall-lock.mjs`）：检测到别人在跑就**立刻说清楚并 exit 2**，
 * 而不是跑一半随机崩。灰掉的锁（持有者进程已死）会被自动接管，不会把仓库永久锁死。
 *
 * 用法：
 *   node test/run-all.mjs              # 全部套件
 *   node test/run-all.mjs --lock-check # 只看"现在有没有另一份 run-all 在跑"，不跑任何套件
 *   node test/run-all.mjs --no-smoke   # 注：smoke 本轮不在清单里，这个开关暂时无效果（T16 恢复）
 *
 * 退出码：全绿 0；任一用例失败 1（并打印失败套件的输出尾部）；
 *         **另一个 run-all 正占用 ⇒ 2**（"环境忙"与"代码红"必须能分辨）。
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
const withSmoke = !flags.has('--no-smoke')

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

/** 固定顺序（不靠文件名字典序）：先快后慢，smoke 放最后，坏了也能先把快的结论拿到。 */
const ALL_SUITES = [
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
  // ★ 裁决 J-bootstrap：空账本允许开第一个 system 岗（带 note / 只此一次 / 不给额外权限）。
  'bootstrap-post.test.mjs',
  'bootstrap.test.mjs',
  'hub.test.mjs',
  'lifecycle.test.mjs',
  'menu.test.mjs',
  // RETIRED (T16a-1)：验的是 domains.json 的并发抢写，1.0 已不写该文件。替代者 posts-concurrency。
  'robustness.test.mjs',
  'state.test.mjs',
  // v0.9.x：新会话自动切前台（客户端在假 GUI 里真跑 + host 侧文件/收口/路由）。
  'client-auto-open.test.mjs',
  // v1.4（2026-11-07 快捷菜单并入）：快捷菜单「点行错位」——渲染顺序必须与 filtered() 顺序一致。
  // 这个 bug 以前**没有任何测试覆盖**：menu.test 测后端返回值，client-auto-open 测自动切前台，
  // 谁都没管"行号 ↔ 选项"的对应。真机表现是点甲行跑乙命令（点「开新岗位」跑了 /newpost）。
  'client-menu-order.test.mjs',
  'ui-open.test.mjs',
  // v0.9.x（68 写入层）：事件流 ledger 的形状/落盘/收口/读侧/并发。
  'ledger.test.mjs',
  // 67（岗位与会话解耦）：空岗/填入/交出变空岗/三态/权限/幂等/200 例属性。
  // v1.0（T2）：岗位账本 v2（state/posts.json 唯一真值 / 版本闸 / 只读旧格式 / 锁 / 幂等 / 零写盘）。
  'posts-ledger.test.mjs',
  // v1.0（T3）：五条原语（post / claim / handoff / release / terminate）+ 200 例属性测试。
  'posts-primitives.test.mjs',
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
const suites = ALL_SUITES.filter((name) => withSmoke || name !== 'smoke.mjs')

// 不静默：smoke 不在本轮时必须显眼地说出来（体系主 2026-11-02 要求）。
const smokeIncluded = suites.includes('smoke.mjs')
if (!smokeIncluded) {
  console.log('⚠️  smoke.mjs 未纳入本轮（T16 恢复）；同等不变量由 robustness R42/R49/R50 + posts-* 覆盖。')
  if (flags.has('--no-smoke')) console.log('（注：--no-smoke 本轮无效果 —— smoke 本来就不在清单里。）')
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
    // smoke 会打上万行分支日志，默认 1MB 的缓冲会被撑爆（ENOBUFS 看起来像测试挂了）。
    maxBuffer: 64 * 1024 * 1024,
  })
  const output = `${run.stdout ?? ''}${run.stderr ?? ''}`
  const code = run.status === null ? 1 : run.status
  const cases = /用例\s*(\d+)/.exec(output)
  // 跳过数：套件自己打的 `[SKIP]` 行。**必须汇总到总行**——否则 "25/25 通过" 会被读成全绿，
  // 而实际上有几条根本没验（2026-11-02 体系主点名的最后一处"套件假绿"）。
  const skipped = (output.match(/\[SKIP\]/g) || []).length
  const lines = output.trim().split(/\r?\n/).filter((line) => line.trim())
  rows.push({
    suite,
    code,
    cases: cases ? Number(cases[1]) : null,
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
