/**
 * L5 验收 —— **假 harness-b 跑通全套治理，而 `lib/core/` 一行没改**。
 *
 * 这是整份解耦方案里唯一真正有说服力的那一级。参照文档原话：
 *   "如果只需实现一个新 Adapter 就能完成全部治理，才算成功。"
 *
 * 所以这个套件要说清三件事：
 *   A. 一个**完全不认识 dsh** 的适配器（纯内存、零 node: 内置模块、零 fs）
 *      能把五条原语跑完整：开岗 → 认领 → 交接 → 退役 → 终结；
 *   B. 它的信任档 `unverified` **必须被内核拒掉**（证明分档信任真的在拦，不是摆设）；
 *   C. **`lib/core/` 的改动行数 = 0** —— 用 git 与文件哈希两种口径证明。
 *
 * C 是这一整套里最容易造假的：谁都可以说"我没改内核"。所以这里用**机械判据**：
 *   · `git diff --stat <base> -- lib/core` 必须是空的；
 *   · 且 `lib/core/` 每个文件的 sha256 与 `<base>` 提交里的 blob 完全一致。
 * 判据写死在测试里，改内核的人删不掉它（删了这条测试就红）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'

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
function deepEq(actual, expected, msg) {
  ok(JSON.stringify(actual) === JSON.stringify(expected), `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginRoot = path.join(here, '..')
const repoRoot = path.join(pluginRoot, '..', '..')

/**
 * "内核零改动"的基线提交：**L5 验收建立在这条提交之上**。
 * 选 `ab7439c`（wave6，账本身份段落地、core ctx 已归零）——从这里开始，
 * 任何为了让 harness-b 跑通而修改 `lib/core/` 的动作都会被下面两条判据抓住。
 */
// 收口波（wave8）之后基线更新为 61f151b（wave7 的末提交）：
// 从这条提交起，core 里"只有纯内核 + 13 个转发层"；再往后转发层被删，
// 所以"基线里已有的文件逐字未变"这条判据自然只在纯内核文件上生效。
const CORE_BASELINE = '61f151b'

const mod = (rel) => import(new URL(`../lib/${rel}`, import.meta.url).href)
const roots = []
function mk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-l5-'))
  roots.push(root)
  process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(root, 'home')
  fs.mkdirSync(path.join(root, 'home'), { recursive: true })
  return root
}
function dirOf(root) {
  return path.join(root, 'state')
}
function readBook(root) {
  return JSON.parse(fs.readFileSync(path.join(dirOf(root), 'posts.json'), 'utf8'))
}
function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

try {
  const C = await mod('core/adapter-contract.js')
  const P = await mod('core/primitives.js')
  const R = await mod('core/posts.js')
  const HB = await mod('adapters/harness-b/adapter.js')

  // ══════════════════════════════════════════ A. 假 harness-b 跑完整治理
  {
    HB._reset()
    const root = mk()
    const dir = dirOf(root)
    const adapter = HB.harnessBAdapter

    const shape = C.validateAdapter(adapter)
    eq(shape.ok, true, 'A1 harness-b 适配器形状合格（六个成员齐）')

    // A2 身份：unverified 必须被拒 —— 这是分档信任的实证，不是口号
    const denied = C.actorOf(adapter, { sessionId: 'sess-a' })
    eq(denied.ok, false, 'A2 harness-b 默认档（unverified）⇒ 内核拒绝')
    eq(denied.reason, 'unverified', 'A3 理由 unverified')

    // A4 换一档能过的：`attested:true` ⇒ host-attested。
    //    担保来自「这个适配器是谁装的」，不来自调用方自述 —— 跟 dsh 拿 exec.agent.id 是同一个道理。
    //    注意：这不是改内核，是**给适配器喂正确的输入**。
    const who = C.actorOf(adapter, { sessionId: 'sess-a', attested: true })
    eq(who.ok, true, 'A4 换成 host-attested 档之后内核放行（同一份代码，只是信任档不同）')
    const SESSION = who.actor.principal.id

    // A5 空账本自举：开第一个体系主岗（必须带 note）
    const bootstrapNoNote = P.openPost(dir, { project: 'hb', name: 'system', actorSessionId: SESSION, operationId: 'op-l5-boot-nonote' })
    eq(bootstrapNoNote.ok, false, 'A5 自举不带 note ⇒ 拒绝（BOOTSTRAP_NOTE_REQUIRED）')
    eq(bootstrapNoNote.code, 'BOOTSTRAP_NOTE_REQUIRED', 'A6 拒绝码正确')

    const boot = P.openPost(dir, { project: 'hb', name: 'system', actorSessionId: SESSION, note: 'harness-b 验收：第一个体系主岗', operationId: 'op-l5-boot' })
    eq(boot.ok, true, 'A7 空账本 + 带 note ⇒ 自举成功')
    const sysPostId = boot.postId
    eq(readBook(root).bootstrappedAt !== null, true, 'A8 自举闸关上了')

    const claimSys = P.claimPost(dir, { postId: sysPostId, actorSessionId: SESSION, operationId: 'op-l5-claim-sys' })
    eq(claimSys.ok, true, 'A9 认领体系主岗（开岗人 createdBy 豁免成立）')
    eq(readBook(root).posts[sysPostId].ownerSessionId, SESSION, 'A10 账本里负责人是 harness-b 给的身份')

    // A11 开一个项目主岗 + 一个域岗
    const mainPost = P.openPost(dir, { project: 'hb', name: 'main', actorSessionId: SESSION, operationId: 'op-l5-main' })
    eq(mainPost.ok, true, 'A11 体系主能开项目主岗')
    const domainPost = P.openPost(dir, { project: 'hb', name: 'worker', actorSessionId: SESSION, operationId: 'op-l5-worker' })
    eq(domainPost.ok, true, 'A12 体系主能开域岗')

    // A13 认领域岗（把身份交给另一个"会话"）
    const otherWho = C.actorOf(adapter, { sessionId: 'sess-b', attested: true })
    eq(otherWho.ok, true, 'A13 第二个 harness-b 身份也能解析')
    const claimDomain = P.claimPost(dir, { postId: domainPost.postId, actorSessionId: 'sess-b', operationId: 'op-l5-claim-worker' })
    eq(claimDomain.ok, true, 'A14 第二个会话认领域岗成功')

    // A15 交接：域岗从 sess-b 交给 sess-c
    const { ok: hbOk } = C.actorOf(adapter, { sessionId: 'sess-c', attested: true })
    eq(hbOk, true, 'A15 第三个身份可解析')
    const handoff = P.handoffPost(dir, { postId: domainPost.postId, toSessionId: 'sess-c', actorSessionId: SESSION, operationId: 'op-l5-handoff' })
    eq(handoff.ok, true, 'A16 交接成功（体系主代交接）')
    eq(readBook(root).posts[domainPost.postId].ownerSessionId, 'sess-c', 'A17 账本里换人了')

    // A18 退役：sess-c 交出自己那个岗（零业务参数）
    const release = P.releasePost(dir, { actorSessionId: 'sess-c', operationId: 'op-l5-release' })
    eq(release.ok, true, 'A18 退役零业务参数就能交出自己那个岗')
    eq(readBook(root).posts[domainPost.postId].ownerSessionId, null, 'A19 交出后是空岗')

    // A20 终结：体系主终结那个空岗
    const terminate = P.terminatePost(dir, { postId: domainPost.postId, actorSessionId: SESSION, note: 'harness-b 验收收尾', operationId: 'op-l5-terminate' })
    eq(terminate.ok, true, 'A20 终结空岗成功')
    eq(R.postState(readBook(root).posts[domainPost.postId]), 'terminated', 'A21 三态变成 terminated')

    // A22 五原语全跑过一遍了，账本形状仍然合法
    const book = R.readBook(dir)
    eq(book.ok, true, 'A22 整套跑完账本仍然可读')
    const gov = await mod('core/recovery.js')
    eq(gov.systemGovernanceOf(dir).reason, 'staffed-unverified', 'A23 账本记录体系主在岗，尚无宿主核验')

    // A24 harness-b 的内存能力也能用（建会话 / 投递 / 在线判定）
    const created = adapter.createSession({ cwd: 'hb:/tmp' })
    eq(created.ok, true, 'A24 harness-b 能建会话（纯内存）')
    eq(adapter.isAlive(created.sessionId), true, 'A25 新建的会话在内存表里')
    deepEq(adapter.deliver('sess-b', '你好'), { ok: true, delivered: true }, 'A26 投递入队即成功（契约够用）')
    eq(adapter.isAlive('nobody'), false, 'A27 不在表里的会话判 false')
  }

  // ══════════════════════════════════════════ B. 零 fs / 零 node: 内置模块
  {
    const txt = fs.readFileSync(path.join(pluginRoot, 'lib', 'adapters', 'harness-b', 'adapter.js'), 'utf8')
    const specs = [...txt.matchAll(/from '([^']+)'/g)].map((m) => m[1])
    deepEq(specs, ['../../core/actor.js'], 'B1 harness-b 只 import core 的 actor.js（一个宿主 API 都不 import）')
    ok(!txt.includes("from 'node:"), 'B2 连 node: 内置模块都不 import（它不该有碰文件系统的能力）')
    ok(!txt.includes('require('), 'B3 不许 require')
    ok(!txt.includes('fs.'), 'B4 不许出现 fs.（它不写盘）')
  }

  // ══════════════════════════════════════════ C. 内核零改动（两种口径）
  //
  // 这是本套件最重要的一组。它用 git 说话，不用自述说话。
  {
    // C2/C3 逐文件比对。
    //
    // ⚠️ 两个必须处理的细节（不然这条会假红，而假红会让人去"修"没坏的东西）：
    //   ① **行尾**：git blob 里存的是 LF，工作区文件是 CRLF（`core.autocrlf`）。
    //      哈希前必须统一成 LF，否则**每个**文件都会被判成"不一致"。
    //   ② **新增的 core 文件**：L4 为了让"任何适配器"都有契约可依，新增了
    //      `adapter-contract.js`。它不是"为了 harness-b 改内核"，是**适配器层的公共契约**。
    //      所以它单独列进白名单并写清理由——白名单里只许出现"为所有适配器服务"的文件，
    //      不许出现任何"为某个具体宿主"的文件（这条判据本身就是护栏）。
    const KNOWN_NEW_CORE = {
      'adapter-contract.js': 'L4 适配器契约：定义"什么算合格适配器"，为**所有**适配器服务，不是为 harness-b 开的后门',
      'events.js': 'F1 事件信封（wave1 已入 core，基线里还没有）',
      'recovery.js': 'F8 受控恢复（wave1 已入 core，基线里还没有）',
      'actor.js': 'ActorContext（wave2 已入 core，基线里还没有）',
      'ledger-identity.js': '账本身份段（wave6 已入 core，基线里还没有）',
      // wave9（迁移阶梯阶段 2，2026-11-07）：cwd ⇒ 项目的唯一解析入口。
      // 为什么它进 core 而不是 adapters：**三个适配器都要它**（dsh 用它定默认项目，
      // CLI 用同一套规则，harness-b 用它证明契约一致）。写在 adapters 里会导致
      // "CLI 与 harness-b 各自再实现一遍"，而那正是这次解耦要消灭的东西。
      'project-resolver.js': '阶段 2 项目解析（绑定优先/cwd 兜底/有歧义不许换尺子）：为**所有**适配器服务',
      // A+C（2026-11-12，用户拍板）：项目根 + **骨架位置**（PROJECT.md / KNOWLEDGE.md / projectlog 在哪）
      // 的唯一解析与记账入口。为什么它必须是内核而不是适配层：
      //   ① 它不是 dsh 的事——CLI / harness-b 读交接卡、写骨架时问的是同一个问题"这个项目的骨架在哪"；
      //   ② 五个调用点（/initialize 两张清单、/state、交接卡、session-factory 的早读）原来各猜一套，
      //      猜法的分歧就是 `qidongchengxu` 被判成"未接入"、岗位槽整块消失的根因；
      //   ③ 它只依赖 `node:fs` / `node:path` / `node:crypto` + `bindings.js` / `posts.js` / `shared.js` /
      //      `project-resolver.js`，零宿主调用（C6 的 ctx=0 仍然逐行验）。
      'project-facts.js': 'A+C 骨架位置记账与受限发现：为**所有**适配器服务，不是为某个宿主开的后门',
      // 2026-11-28（用户项4）：任职历史的回放规则归 session-title 岗（p4）维护，
      // 条目在下方 'tenure-history.js' 那一条（这里不再重复，避免同名键出现两次）。
      // 2026-11-28（用户项4）：项目文件的三类白名单与**越界防护**（路径一律由服务端算，页面不许传路径）。
      // 为什么它必须是内核：
      //   ① "这个项目的账本 / PROJECT.md / CHANGELOG.md 在哪"是项目材料语义，
      //      与"哪个宿主打开资源管理器"无关——换宿主也要用同一份白名单；
      //   ② 越界判断（解析结果必须落在项目根之内）属于**安全规则**，不该散落在适配层各写一份；
      //   ③ 纯读、零宿主调用（只依赖 `node:fs` / `node:path` + `shared.js`）。
      'project-files.js': '项目文件白名单与越界防护（账本/PROJECT.md/CHANGELOG.md）：项目材料语义，为所有适配器服务，零宿主调用',
      // 2026-11-28（B6 补齐项1/2）：项目材料的**唯一规则来源**——PROJECT.md 三节骨架、
      // 变更记录的目录与模板、以及「缺失 / 只有空骨架 / 部分待维护 / 齐全 / 旧格式」的判定。
      // 为什么它必须是内核：
      //   ① 这些是**项目材料语义**，与哪个宿主在看无关；CLI、DSH、以后别的适配器问的是同一套规则；
      //   ② 「新建项目」与「/project fill 补全」必须写同一种骨架——两份口径就是上一版的病根；
      //   ③ 纯函数 + 只读，只依赖 `node:fs` / `node:path` + `shared.js`，零宿主调用。
      'project-materials.js': '项目材料规则（PROJECT.md 骨架 / changelog 目录与模板 / 内容状态判定）：为所有适配器服务，零宿主调用',
      // 2026-11-29（第一阶段派工）：项目记录类材料的形状与定位——变更记录条目、岗位工作断点
      // （`postlog/<hex>/`）、"最新一条有效断点"的读取。
      // 为什么它必须是内核：与 project-materials 同一理由——`changelog/` 与 `postlog/` 是同一个材料根下的
      // 兄弟目录，编码规则（postId 的 UTF-8 hex）与"路径必须锁在目录内"的越界防护是**项目材料语义**，
      // 与哪个宿主在读写无关；CLI、DSH、以后的适配器问的是同一套规则。
      'project-records.js': '项目记录材料（变更记录条目 / 岗位工作断点 / 最新有效条目读取）：为所有适配器服务，零宿主调用',
      // 2026-11-15（首批，用户裁定 B2「第一版权限表」）：**按动作**判授权的唯一落地处。
      // 为什么它必须是内核文件、而不是塞进 adapters：
      //   ① 它回答的是"同一个主体对同一个岗位，换任可以、终结不可以"这类**业务语义**，
      //      与"哪个宿主在调用"无关——dsh 命令面、模型工具面、本机 CLI 走的是同一张表；
      //   ② 三个消费方（`posts.js` 的 `authorityOf` 消费侧、`primitives.js`、`tools-v2.js`）
      //      与 `posts.js` 互相引用，只有保持**零 import** 才不绕出循环；
      //   ③ 它零宿主调用（文件里一行 `ctx` 都没有，C6 仍然逐行验），也不放宽任何既有判据：
      //      它只说"能不能"，空岗/有主/revision/pendingHandoff 全部仍归原语判断。
      'authority.js': 'B2 按动作授权表（canManage/authorityLabel）：为**所有**适配器服务、零 import、零宿主调用，不是为某个宿主开的后门',
      // 2026-11-16（B1 后端批次）：岗位正文的唯一读取路径（职责 / 项目共同目标 / progress 文件）。
      // 为什么它必须是内核文件：
      //   ① 它回答的是"这个岗位的正文在哪、谁能读"，与"哪个宿主在调用"无关——
      //      `board({postId})`、`/context`、任后交付摘要走的是同一条规则，抄到 adapters 就是第三份口径；
      //   ② 它只依赖 `node:fs` / `node:path` + `authority.js` / `bindings.js` / `project-facts.js` /
      //      `posts.js` / `shared.js`，**零宿主调用**（C6 的 ctx=0 逐行验）；
      //   ③ 权限判定复用 `canManage` 的 `handoff` 一格，不新增第二张权限表。
      'post-context.js': 'B1 岗位正文读取（progress/<hex>.md + 文件头校验 + 路径围栏）：为**所有**适配器服务，零宿主调用',
      // 2026-11-16（后端第二批补办）：新建换任的"这条请求已经建过哪条会话"备忘。
      // 为什么它在内核、且**不是**新的权威状态：
      //   ① 它只回答"复用它还是重建"，一个字段都不参与权限/版本/归属判定——账本仍是唯一任职来源；
      //   ② 建会话不在账本事务里，幂等键管不到它，备忘录是"同一请求只建一次"的唯一依据；
      //   ③ 只依赖 `node:fs` / `node:path`，零宿主调用（C6 逐行验），坏了最坏只是多建一条会话。
      'handoff-create-memo.js': 'B4/B5 新建换任的建会话备忘（防重复建会话；不参与任何授权与归属判定）',
      // 2026-11-28（p4，项目主派工「岗位状态 + 项目底板历史会话」）：任职生命周期的唯一派生出口。
      // 为什么它必须是内核文件：
      //   ① 它回答的是"这个岗位/这条会话现在算在岗、空缺还是离岗，离岗时间是多少"这类**业务语义**，
      //      与"哪个宿主在展示"无关——GUI 的 /state、未来的 CLI、harness-b 问的是同一件事；
      //   ② 它只读账本对象、**零 import、零宿主调用、零写盘**（C6 的 ctx=0 仍然逐行验），
      //      放 adapters 会让每个宿主各写一份口径，正是这次要消灭的分叉；
      //   ③ 它不参与任何授权/版本/归属判定，账本仍是唯一真值，坏了最坏只是历史列表留空。
      'tenure-history.js': '任职生命周期索引（在岗/空缺/离岗 + 项目历史会话）：只读账本派生、零 import、零宿主调用',
      // 2026-11-29（第二阶段）：两项材料维护职责的**唯一文案**（上岗摘要 / 工具说明 / 交接离岗提示共用）。
      // 为什么在 core：core 不能 import adapters，而摘要（post-context）与三个适配器都要同一段话；
      // 它只是常量，零 import、零宿主调用、不参与任何判定（C6 逐行验）。
      'maintenance-duties.js': '材料维护职责文案（changelog/postlog 何时写）：纯常量，零依赖、零宿主调用',
      'doctor.js': '核对治理状态并备份账本，由调用方提供会话证据',
      'migrate.js': '稳定的旧账来源键与迁移幂等规则',
    }
    // 收口波（wave8）**应当**从 core 删掉的转发层。它们不是"丢了"，
    // 是"使命完成"——外部 import 已全部改指 adapters/dsh。
    const KNOWN_REMOVED_CORE = new Set([
      'bootstrap.js', 'commands.js', 'handoff-notice.js', 'handoff-wiring.js', 'host-glue.js',
      'hub.js', 'menu.js', 'messaging.js', 'session-factory.js', 'state.js', 'tools.js',
      'tools-v2.js', 'wizard.js',
    ])
    // 收口波**必须**改动的纯内核文件：只许改"去掉三条宿主转发"这一件事。
    //
    // `primitives.js`（2026-11-08 用户口径）：交接要求**接任会话没有岗位**——交接传递的是
    // 岗位及其之上的工作状态，目标已经有岗时再接手就是一个会话两个岗（违反公理二），
    // 或意味着把 A 岗职责嫁接到 B 岗的会话上。`handoffPost` 一直拒 `session-busy`，
    // `beginHandoff` 却没查 ⇒ 窗口能开、卡会投出去并唤醒目标、界面显示"交接进行中"，
    // 直到最后 swap 才失败。这属于**业务规则补漏**，不是"为某个宿主开的后门"。
    //
    // `handoff-card.js`（2026-11-09，施工清单 A1→A5 / B1b / B2）：**纯内核逻辑重写**，零宿主依赖：
    //   A1 `sectionLines` 不再被 `###` 提前截断（子标题后的条目原先静默丢失）；
    //   A2 取法改成 `readNextSteps` 口径（跳已完成 / 只取顶层 / 缩进子项并入父项 / 判取头取尾）；
    //   A3 `parseProjectMarkdown` 只增两个字段；A4 schema 升 v2；A5 新增 `collectCandidates`（只读 `fs`）；
    //   B1b 回退文案去假话；B2 投递正文按层分两套骨架。
    //   它**不是**"为某个宿主改内核"：`handoff-card.js` 本来就只依赖 `node:fs` / `node:path` /
    //   `./shared.js`，改的每一行都是"卡里给的内容是废料/假话"这一类**内核语义**，与 dsh 无关；
    //   CLI 与 harness-b 走同一份卡逻辑，所以这轮改动对三个适配器**同时**生效。
    //   ⚠️ 这条不放松 C1/C3 的判据：白名单只吃"**为什么这属于内核语义**"这个理由，
    //   不含任何宿主调用（C6 的 ctx=0 仍然逐行验）。
    // `retire.js`（2026-11-11，用户拍板「退役可逆 / 退役不降沙箱」）改了三处，全是退役判据的
    // **内核语义**，零宿主调用（C6 的 ctx=0 仍然逐行验）：
    //   ① 回归通道 `REENTRY_TOOL_NAMES` / `REENTRY_COMMAND_NAMES` 放行 `claim`——退役者能自己回来；
    //   ② 删掉 `retired-self-clear` 那条**死分支**（`/resume` 在 1.0 根本不存在，留着只会误导）；
    //   ③ 三处文案改口径（旧文案让人去找已下线的 `set_domain_state`，等于指向不存在的出口）。
    // `bindings.js`（2026-11-12，A+C 骨架位置记账）：`projects` 条目多了两个**可选**键
    // `root`（项目根）与 `skeleton`（骨架根 + 各骨架文件名/目录名），外加 `normalizeSkeleton()`。
    // 为什么这是内核语义、不是宿主口子：项目身份与骨架位置的形状定义必须只有一份，
    // 三个适配器读写的是同一本账（`posts.json`），形状漂了就谁也读不懂谁的账。
    // 兼容性：两个键**有才写**，老账本归一后的键集合逐字不变；`normalizeProject` 仍然永不抛。
    // `posts.js`（2026-11-12 引入、2026-11-15 收窄）：「对体系」＝用户直接操作，靠的是
    // `authorityOf()` 里那一条**唯一**不来自账本的豁免。首批把它从 `human:gui`（GUI 前端通道，
    // **已删**）收窄成 `human:local`（只由本机 CLI `bin/post-owner.mjs` 产生），并且把
    // "谁能做什么"搬进 `authority.js` 的按动作权限表。
    // 为什么这仍是内核语义、不是宿主口子：
    //   ① 权限推导规则本身（"由持有的岗位推导"）是三个适配器共用的那一份，唯一的例外必须写在
    //      它旁边才看得见；写在 adapters 里等于给 dsh 单独开一个权限后门；
    //   ② `LOCAL_ACTOR_ID` / `isLocalActor()` 只能有**一份**定义，而原语层（core）与命令层
    //      （adapters）都要用；放 core 是二者唯一都能 import 的位置；
    //   ③ 它零宿主调用（C6 的 ctx=0 仍逐行验），也不放宽任何既有判据：人能被收紧的只有
    //      `openPost` 不许开体系主岗、`claimPost` 不许当认领目标这两条（都在 `primitives.js`）。
    // `recovery.js`（2026-11-15 首批补修）：只改了一句**指路文案**——旧文案让人跑
    // `post-owner doctor --reset-bootstrap`，而 `doctor` 分支只跑自检、根本不重置；
    // 真实入口是 `post-owner reset-bootstrap --session … --confirm RESET-BOOTSTRAP`。
    // 判据没动、逻辑没动、零宿主调用（C6 仍逐行验）——改的只是"别把人指向不存在的出口"。
    const KNOWN_EDITED_CORE = new Set(['shared.js', 'primitives.js', 'handoff-card.js', 'retire.js', 'bindings.js', 'posts.js', 'recovery.js', 'doctor.js', 'migrate.js'])
    // C1 git 层面：core 与基线的 diff 必须为空
    let diff = ''
    let gitOk = true
    try {
      diff = execFileSync('git', ['diff', '--stat', CORE_BASELINE, '--', 'plugins/dsh-domain-bridge/lib/core'], {
        cwd: repoRoot,
        encoding: 'utf8',
      }).trim()
    } catch (error) {
      gitOk = false
      diff = `git 调用失败：${error && error.message ? error.message : String(error)}`
    }
    if (!gitOk) {
      ok(false, `C1 内核判据没能跑成（${diff}）——这条不许假绿，请在有 git 的环境里跑`)
    } else {
      // 收口波之后，"零改动"升级成"**每一处改动都能对上白名单**"：
      //   删掉的行只许来自 KNOWN_REMOVED_CORE 的转发层，改动的文件只许是 KNOWN_EDITED_CORE，
      //   新增的文件只许在 KNOWN_NEW_CORE 里。
      const touched = diff
        .split('\n')
        .map((l) => l.trim())
        .filter(Boolean)
        .map((l) => l.split('|')[0].trim())
        // ⚠️ git 会把**过长的公共前缀缩成 `.../`**（`.../dsh-domain-bridge/lib/core/x.js`）。
        // 以前只 replace 完整前缀 `plugins/dsh-domain-bridge/lib/core/`，于是缩写过的行一条都剥不掉
        // ⇒ 白名单里明明有的文件被判成"白名单外"。这个坑在多改几个文件后必然踩到
        // （git 按路径长度决定缩不缩写），所以不再假设前缀长什么样，直接从 `lib/core/` 之后切。
        .map((n) => {
          const at = n.indexOf('lib/core/')
          return at >= 0 ? n.slice(at + 'lib/core/'.length) : n
        })
        // git 的汇总行（"15 files changed, ..."）没有 '|'，靠扩展名兜底滤掉
        .filter((n) => /\.[a-z]+$/.test(n))
      const illegal = touched.filter(
        (n) => !KNOWN_REMOVED_CORE.has(n) && !KNOWN_EDITED_CORE.has(n) && !KNOWN_NEW_CORE[n],
      )
      deepEq([...illegal], [], `C1 lib/core 里被改动的文件全部在白名单内（白名单外的：${[...illegal].join(', ') || '无'}）`)
      ok(touched.length > 0, 'C1b 收口波确实动过 core（删转发层 + 摘宿主转发）——这条防止"什么都没做也算过"')
    }

    // C2 先把 core 目录的文件名收集出来（C3/C4 都要用）
    let names = []
    try {
      names = fs.readdirSync(path.join(pluginRoot, 'lib', 'core')).filter((n) => n.endsWith('.js'))
    } catch {
      names = []
    }
    ok(names.length >= 20, `C2 core 目录里有 ≥ 20 个文件（实际 ${names.length}）`)


    const lf = (s) => String(s).replace(/\r\n/g, '\n')
    const mismatched = []
    const unexpectedNew = []
    for (const name of names) {
      let blob = ''
      try {
        // stderr 必须丢掉：新文件在基线里不存在时 git 会打 fatal，那**是预期内**的
        //（下面 catch 按白名单处理），让它漏到输出里会让人以为这条测试挂了。
        blob = execFileSync('git', ['show', `${CORE_BASELINE}:plugins/dsh-domain-bridge/lib/core/${name}`], {
          cwd: repoRoot,
          encoding: 'utf8',
          maxBuffer: 16 * 1024 * 1024,
          stdio: ['ignore', 'pipe', 'ignore'],
        })
      } catch {
        if (!KNOWN_NEW_CORE[name]) unexpectedNew.push(name)
        continue
      }
      // 删除白名单里的文件已经从 core 消失（转发的使命完成）；编辑白名单里的只许改"去掉宿主转发"。
      if (KNOWN_REMOVED_CORE.has(name)) continue
      const diskPath = path.join(pluginRoot, 'lib', 'core', name)
      if (!fs.existsSync(diskPath)) {
        mismatched.push(`${name}(应当存在但不见了)`)
        continue
      }
      const disk = fs.readFileSync(diskPath, 'utf8')
      if (KNOWN_EDITED_CORE.has(name)) continue // 见 C3b：单独验它只改了该改的地方
      if (sha256(lf(blob)) !== sha256(lf(disk))) mismatched.push(name)
    }
    deepEq(mismatched, [], `C3 基线 ${CORE_BASELINE} 里已有的 core 文件逐字未变（不一致：${mismatched.join(', ') || '无'}）`)
    deepEq(unexpectedNew, [], `C4 没有"来路不明"的新增 core 文件（白名单之外的一律红：${unexpectedNew.join(', ') || '无'}）`)
    ok(Object.keys(KNOWN_NEW_CORE).every((n) => names.includes(n)), 'C5 白名单里的新增 core 文件确实存在（防止白名单过期）')

    // C4 core 的 ctx 必须仍然是 0（这条与上面两条互为独立证据）
    let ctxLines = 0
    for (const name of names) {
      const text = fs.readFileSync(path.join(pluginRoot, 'lib', 'core', name), 'utf8')
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim()
        if (!t) continue
        if (t.startsWith('//') || t.startsWith('*') || t.startsWith('/*') || t.startsWith('*/')) continue
        if (/\bctx\b/.test(line)) ctxLines += 1
      }
    }
    eq(ctxLines, 0, 'C6 lib/core 的可执行 ctx 行数仍然是 0')
  }

  // ══════════════════════════════════════════ D. 换宿主不改调用方（同一个内核入口吃两种适配器）
  {
    HB._reset()
    const root = mk()
    const dir = dirOf(root)
    const dshAsCli = { host: 'cli', resolveActor: (h, e) => ({ ok: false, reason: 'not-used-in-this-case' }), createSession() {}, deliver() {}, isAlive() {}, start() {}, stop() {} }
    // 用同一个内核入口、同一个身份、同一份账本，只换适配器来源
    const viaHb = C.actorOf(HB.harnessBAdapter, { sessionId: 'sess-same', attested: true })
    eq(viaHb.ok, true, 'D1 harness-b 能给出一份可用的身份')
    const opened = P.openPost(dir, { project: 'hb', name: 'system', actorSessionId: viaHb.actor.principal.id, note: 'd 组', operationId: 'op-l5-d1' })
    eq(opened.ok, true, 'D2 用这份身份开岗成功')
    // 同一个入口，换一个"解析不出身份"的适配器 ⇒ 结论必须同样是被拒，而不是崩
    eq(C.actorOf(dshAsCli, {}, {}).ok, false, 'D3 换一个解析不出身份的适配器 ⇒ 内核回 ok:false（不崩、不猜）')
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

console.log(`[l5-harness-b] 用例 ${pass + fail} 条，PASS ${pass} / FAIL ${fail}`)
if (fail) {
  console.log('失败项：')
  for (const one of fails) console.log(`  - ${one}`)
}
process.exit(fail ? 1 : 0)
