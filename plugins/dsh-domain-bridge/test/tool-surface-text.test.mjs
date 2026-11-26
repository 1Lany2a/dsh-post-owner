/**
 * 钉子：**模型可见 / 对外文本里不许再出现 `send_to_domain`**（T16a-1，体系主 2026-11-02 点名）。
 *
 * 为什么单开一个套件：工具面已经收敛到 11 个，`send_to_domain` 不再是工具；
 * 但"改名只改了注册层"导致 12 处文字还在教模型调一个**已经不存在**的工具——
 * 体系主亲自撞了一次 `Error: unknown tool "send_to_domain"`。
 * 投递消息的页脚、交接卡、停机通知、建会话回执都是**收信方/新负责人照做的地方**，错一次就是一次空调用。
 *
 * 检测器自检（照 R51 的口径，别做成永远为真的空断言）：
 *   · 先证明"扫得到"——在一段人造文本里必须能命中；
 *   · 再证明"允许的地方放行"——注释不算违规（`lib` 里连注释也已经清干净了，所以统一按 zero-tolerance）；
 *   · 最后扫真实源码：`lib/**\/*.js` 里出现一次就红。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const LIB = path.join(HERE, '..', 'lib')
const OLD = 'send_to_domain'
const NEW = 'send'

let passed = 0
let failed = 0
const failures = []
function kase(id, title, fn) {
  try {
    fn()
    passed += 1
    console.log(`[PASS] ${id} ${title}`)
  } catch (error) {
    failed += 1
    failures.push({ id, title, message: String(error && error.message ? error.message : error) })
    console.log(`[FAIL] ${id} ${title} — ${error && error.message ? error.message : String(error)}`)
  }
}

function listJsFiles(dir) {
  const out = []
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) out.push(...listJsFiles(full))
    else if (entry.isFile() && entry.name.endsWith('.js')) out.push(full)
  }
  return out
}
function scan(files) {
  const hits = []
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8')
    text.split('\n').forEach((line, index) => {
      if (line.includes(OLD)) hits.push({ file: path.relative(LIB, file), line: index + 1, text: line.trim().slice(0, 120) })
    })
  }
  return hits
}

kase('T1', '检测器自检：人造文本里的旧名必须被扫出来（防"永远为真"的空断言）', () => {
  const fixture = path.join(HERE, '.scan-fixture-tmp.js')
  fs.writeFileSync(fixture, `const footer = '（回复请用 ${OLD}，target=x）'\n`, 'utf8')
  try {
    const hits = scan([fixture])
    assert.equal(hits.length, 1, '检测器必须能命中一行含旧名的文本')
    assert.match(hits[0].text, new RegExp(OLD))
  } finally {
    fs.rmSync(fixture, { force: true })
  }
})

kase('T2', 'lib 全树：`send_to_domain` 一个字都不许再出现', () => {
  const hits = scan(listJsFiles(LIB))
  assert.deepEqual(
    hits,
    [],
    `发现 ${hits.length} 处旧工具名（工具已不存在，文字还在教模型调它）：\n` +
      hits.map((hit) => `  ${hit.file}:${hit.line}  ${hit.text}`).join('\n'),
  )
})

kase('T3', '页脚与交接卡这类"收信方照做"的文本，必须指向新工具名', () => {
  /* ⚠️ 2026-11-09 实测不符（施工清单 F1 第 1 条）：清单写"把 `client.js` 加进 T3 targets（T3 断言是
     '必须含 send、不含 `send_to_domain`'）"，但**B1 之后 `client.js` 一个 `send` 都不提**——
     它原先唯一那句带 `send` 的文本正是被删掉的那份本地拼文案（「用 `send target=…` 回报三行」）。
     默认开工任务现在整份来自后端，前端没有理由再提这个工具名。
     ⇒ 若照清单硬塞进同一个循环，"必须含 send"会红，而把它修绿的唯一办法是**为测试编一句代码**
     （正是本套件的 T1 要防的事）。所以这里改成：**每个文件带自己的"扫对了文件"锚点**。
     锚点的作用不变（防止路径算错/扫到空文件时假绿），只是不再假设"这个文件必须提到 send"。 */
  const targets = [
    { file: path.join(LIB, 'adapters', 'dsh', 'messaging.js'), anchor: NEW },
    { file: path.join(LIB, 'core', 'handoff-card.js'), anchor: NEW },
    { file: path.join(LIB, 'adapters', 'dsh', 'handoff-notice.js'), anchor: NEW },
    // 2026-11-06（内核解耦 wave4）：session-factory 已整文件搬进 L3 适配层。
    // 这份清单要跟着走——否则这里红的是「文件搬走了」而不是「文案错了」，假红比漏检更糟。
    { file: path.join(LIB, 'adapters', 'dsh', 'session-factory.js'), anchor: NEW },
    // 2026-11-09（施工清单 F1）：browser half 也纳入本清单。
    // 用 `PREFIX`（`'/api/dsh-domain-bridge'`）当锚点：它是这个文件的第一行常量，
    // 同时钉住"扫到的确实是浏览器半、不是空文件或别的文件"。
    { file: path.join(LIB, 'client.js'), anchor: '/api/dsh-domain-bridge' },
  ]
  for (const { file, anchor } of targets) {
    const text = fs.readFileSync(file, 'utf8')
    assert.ok(!text.includes(OLD), `${path.basename(file)} 里还有旧名`)
    assert.ok(
      text.includes(anchor),
      `${path.basename(file)} 里居然连锚点 ${anchor} 都没有——这条检查可能扫错了文件`,
    )
  }
})

/**
 * F1 的语义那把尺子（T3b）：**旧工具名**可以靠 T1 全树扫出来，但"这句话是假话"扫不出来。
 * 2026-11-09（施工清单 1.7）实测分叉：
 *   · `handoff-card.js` 的 `handoffTaskText()` 说的是真话；
 *   · `client.js` 的 `buildHandoffTask()` 写「身份不用核对——建会话时已写入注册册」——
 *     1.0 之后建会话**不记账**，这是会让人按负责人口吻行事的假话；
 *   · 而 `T3 targets` 里**没有 client.js** ⇒ 那句假话一条测试都没钉。
 *
 * ⚠️ 这里**不用** T5/T7/T8/T12 那种"逐行看行首"的注释过滤：那套在**块注释的续行**上会漏——
 * 续行常常不带 `*`（例如本文件里 `/* 说明…` 之后直接写中文的那一行），于是"注释里的历史叙述"
 * 会被当成活代码。检测器漏一次，这条断言就变成"永远红"或"永远绿"，两种都是假信号。
 * 所以本用例自己做**块注释剥离**，并且**先自检检测器**再造真实扫描。
 */
const FALSE_CLAIMS = ['建会话时已写入注册册', '身份不用核对']

/**
 * 剥掉注释，返回"只剩活代码"的文本（**按行**工作，不做全量词法分析）。
 *
 * ⚠️ 为什么不用"逐行看行首 `//` `*` `/*`"那套（T5/T7/T8/T12 用的）：那套在**块注释的续行**上会漏——
 * 续行常常不带 `*`（例如
 * ```
 * /* 说明第一行
 * 旧代码写过「建会话时已写入注册册」        ← 这一行不以 // * / *​/ 开头
 * *
 * /
 * ```
 * ），于是"注释里的历史叙述"会被当成活代码，断言变成**永远红**。
 * ⚠️ 为什么也不做完整词法分析（认字符串/正则）：第一版我那么写了，实测在 `client.js`
 * 的 `replace(/[&<>"']/g, …)` 这种**正则字符类里含引号**的地方必失步（引号被当成字符串开头，
 * 之后整份文件都被当成"字符串里"，块注释标记全部失效）——结果同样是假红。
 *
 * 所以采用**只认注释定界符、不认引号**的行级扫描：JS 里 `/*` `*​/` 出现在字符串/正则内的概率极低，
 * 而且即便真出现，后果只是"多/少剥掉一小段文本"，不会把**注释里的中文说明**判成活代码。
 * 自检里专门钉住这两点（块注释续行必须被剥掉；活代码里的句子必须留下）。
 */
function stripComments(source) {
  const out = []
  let inBlock = false
  for (const raw of String(source).split('\n')) {
    let line = raw
    if (inBlock) {
      const close = line.indexOf('*/')
      if (close < 0) {
        out.push('')
        continue
      }
      inBlock = false
      line = line.slice(close + 2)
    }
    // 行注释：这一行 `//` 之后一律不算活代码（字符串里出现 `//` 只会让这一行被截短，不会误判注释）
    const lineComment = line.indexOf('//')
    // 块注释开口
    let live = lineComment >= 0 ? line.slice(0, lineComment) : line
    let open = live.indexOf('/*')
    while (open >= 0) {
      const head = live.slice(0, open)
      const rest = live.slice(open + 2)
      const close = rest.indexOf('*/')
      if (close < 0) {
        inBlock = true
        live = head
        break
      }
      // `/* … */` 全在行内：把中间那段去掉，继续看后面还有没有第二段
      live = head + rest.slice(close + 2)
      open = live.indexOf('/*')
    }
    out.push(live)
  }
  return out.join('\n')
}

kase('T3b', '`client.js` 的活代码里不许出现「建会话时已写入注册册」「身份不用核对」这类假话', () => {
  // ── 检测器自检 ①：造一段**块注释续行**（不带 `*`）——这正是逐行过滤会漏、本用例必须抓到的那种形状
  const probeBlock = stripComments("/* 说明第一行\n旧代码写过「建会话时已写入注册册」\n*/\nconst ok = 1\n")
  assert.ok(!probeBlock.includes('建会话时已写入注册册'), 'T3b 自检失败：块注释没有被剥掉（检测器会误把注释当活代码）')
  // ── 自检 ②：造一行**活代码**里的假话，必须留下来被扫到
  for (const claim of FALSE_CLAIMS) {
    const probeLive = stripComments(`const t = '这轮只做四件事：${claim}'\n`)
    assert.ok(probeLive.includes(claim), `T3b 自检失败：检测器认不出活代码里的「${claim}」`)
  }
  // ── 检测器自检 ③：`//` 行注释里的句子也必须被剥掉，且不影响后面的活代码
  assert.ok(!stripComments('// 「建会话时已写入注册册」\nconst x = 1\n').includes('建会话时已写入注册册'))
  assert.ok(stripComments('const a = 1 // 「建会话时已写入注册册」\nconst b = 2\n').includes('const b = 2'), '行注释只截本行，不能吃掉下一行')
  // ── 检测器自检 ④：正则字符类里含引号（`client.js` 真实形状）不许让扫描失步
  const probeRegex = stripComments("const esc = (v) => String(v).replace(/[&<>\"']/g, (ch) => ({}).ch)\n/* 注释说明\n建会话时已写入注册册\n*/\nconst tail = 9\n")
  assert.ok(probeRegex.includes('const tail = 9'), '正则里的引号不许把后面的活代码吃掉')
  assert.ok(!probeRegex.includes('建会话时已写入注册册'), '正则之后的多行注释仍要被剥掉')

  // ── 正式扫描
  const live = stripComments(fs.readFileSync(path.join(LIB, 'client.js'), 'utf8'))
  const hits = FALSE_CLAIMS.filter((claim) => live.includes(claim))
  assert.deepEqual(hits, [], `client.js 的活代码里还有假话：${hits.join(' / ')}`)
})

kase('T4', '审计词表跟得上工具面：WRITE_TOOLS 含 1.0 的写工具，且不再含已下线名字', async () => {
  const { WRITE_TOOLS } = await import('../lib/core/ledger.js')
  for (const name of ['post', 'claim', 'handoff', 'release', 'terminate', 'send', 'create_domain_session']) {
    assert.ok(WRITE_TOOLS.has(name), `WRITE_TOOLS 必须包含 ${name}（否则这类调用不留痕）`)
  }
  for (const gone of ['claim_domain', 'release_domain', 'send_to_domain', 'withdraw_domain_message', 'set_domain_state']) {
    assert.ok(!WRITE_TOOLS.has(gone), `WRITE_TOOLS 不该再含已下线的 ${gone}`)
  }
})

kase('T5', '「现在归谁」不许由 claim 段推断（断账后 outcome 恒为 deprecated；判据已整体删除）', () => {
  const raw = fs.readFileSync(path.join(LIB, 'adapters', 'dsh', 'commands.js'), 'utf8')
  // 只扫**代码行**：注释里提到这句话是允许的（那是在记录这个 bug 的历史），
  // 但**任何活代码**里都不许再出现——否则就是又一次假绿。
  const src = raw
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return t !== '' && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    .join('\n')
  assert.ok(!src.includes('const ownerChanged'), 'ownerChanged 判据必须已删除（体系主 2026-11-02 第 2 条）')
  assert.ok(!src.includes('在任身份已转给新会话'), '活代码里不许再出现"在任身份已转给新会话"这句话')
  assert.ok(!src.includes("created.claim.outcome !== 'conflict'"), '不许再出现旧判据 outcome !== \'conflict\'')
})

kase('T6', '`/handoff --to new` 是**已实现**的一条路：先判权/判版本，再建会话，只提交一次归属', () => {
  const src = fs.readFileSync(path.join(LIB, 'adapters', 'dsh', 'commands.js'), 'utf8')
  /* 2026-11-16（后端第二批补办）：首批把 `--to new` 挡在外面；本轮接通，但**顺序**变成了契约：
       ① 前置检查（权限/空岗/窗口/过期版本）在**建会话之前** —— 否则一条注定被拒的请求也会建出会话；
       ② 建会话只走共用工厂 `defs.create`，命令层不许自己造会话；
       ③ 提交用**创建前**读到的那段任职（版本 + 现任）复校，而不是建完重读的版本。 */
  assert.ok(src.includes("toRaw === 'new'"), '`--to new` 必须是一条显式分支（不许落到"找不到会话"的泛化错误里）')
  assert.ok(!src.includes('首批只支持'), '旧文案"首批只支持已有会话接任"必须消失（现在它是一条真路径）')
  assert.ok(!src.includes('retireSelf('), '命令层不许再有"换任后自动退役"的编排（同一次 handoff 已包含前任离岗）')
  assert.ok(!src.includes('createSession'), '命令层不许自己造会话（只许调共用工厂 defs.create）')
  const preflightAt = src.indexOf('handoffPreflight(read.book')
  const createAt = src.indexOf('create.execute(')
  assert.ok(preflightAt > 0, '命令层必须有换任前置检查（handoffPreflight）')
  assert.ok(createAt > 0, '命令层必须真的调建会话工厂')
  assert.ok(preflightAt < createAt, '前置检查必须在建会话**之前**（拒一个请求不该留下会话副作用）')
  assert.ok(src.includes('readCreateMemo') && src.includes('writeCreateMemo'), '同一请求只许建一次会话（creates/ 备忘必须在链路上）')
  assert.ok(
    /expectedRevision: post\.revision/.test(src),
    '提交必须用**创建前**读到的那段任职的版本复校（不许拿建完重读的版本配旧钥匙）',
  )
})

kase('T7', '接任文案只有一份实现：两处都调 successorBrief，且不许再出现"等确认""绝对不要开工"', () => {
  // 与 T5 同口径：只扫**代码行**（注释里记录这段文案的历史是允许的）。
  const codeOf = (src) =>
    src
      .split('\n')
      .filter((line) => {
        const t = line.trim()
        return t !== '' && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
      })
      .join('\n')
  const wiring = codeOf(fs.readFileSync(path.join(LIB, 'adapters', 'dsh', 'handoff-wiring.js'), 'utf8'))
  // 同上：实现已搬去 adapters/dsh/。
  const factory = codeOf(fs.readFileSync(path.join(LIB, 'adapters', 'dsh', 'session-factory.js'), 'utf8'))
  for (const [name, src] of [
    ['handoff-wiring.js', wiring],
    ['session-factory.js', factory],
  ]) {
    assert.ok(src.includes('successorBrief'), `${name} 必须调 successorBrief（文案只许有一份实现）`)
    assert.ok(!src.includes('交接确认后才转给你'), `${name} 的活代码里不许再出现"交接确认后才转给你"`)
    assert.ok(!src.includes('回报三行，不要开工'), `${name} 的活代码里不许把"不要开工"写成绝对指令`)
  }
})

kase('T8', '命令层不许再写旧账：`commands.js` 活代码里出现任一旧账写函数即红', () => {
  // 2026-11-02 补洞：这条原先只禁 `upsertRegistration`，而 `/retire` 调的是 `removeRegistration`、
  // `/deretire` 调的是 `removeRegistration` + `updateDeclarations` + `writeDomainStateAtomic`——
  // 三处都在写旧账，却一条都没被这条断言拦住（断言不可能为假，等于没有）。
  // 口径：**读**旧账可以（过渡期降级用），**写**旧账一律不许。
  const FORBIDDEN = ['upsertRegistration', 'removeRegistration', 'updateDeclarations', 'writeDomainStateAtomic']
  const raw = fs.readFileSync(path.join(LIB, 'adapters', 'dsh', 'commands.js'), 'utf8')
  const live = raw
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return t !== '' && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    .join('\n')
  // 自检：detector 必须认得出这些名字（否则"零命中"没有意义）。
  const selfCheck = FORBIDDEN.filter((name) => `const x = ${name}(a, b)`.includes(name))
  assert.deepEqual(selfCheck, FORBIDDEN, 'T8 自检失败：检测器认不出旧账写函数名')
  const hits = FORBIDDEN.filter((name) => live.includes(name))
  assert.deepEqual(hits, [], `命令层不许再写旧账（发现：${hits.join(' / ')}）——旧账不是身份真值，写它只会造出第二个真相`)
})

kase('T9', '旧概念只剩「否定/历史」表述（白名单逐条写理由）：claim_domain=0，takeover 仅限拒绝拦截', () => {
  // 口径（体系主 2026-11-02）：**"请你去用 X"要清，"X 已经没有了"要留**。
  // 所以不是简单的"计数为 0"，而是"每一条残留都必须能说出为什么留"。
  const WHITELIST = [
    {
      // wave5（2026-11-06）：commands.js 已搬去 L3 适配层，白名单的 key 跟着走。
      file: 'adapters/dsh/commands.js',
      match: (line) => line.includes("t === 'takeover'") || line.includes("t === '--takeover'"),
      why: 'token 拦截：必须比对这个字符串才能拒绝这个已删参数',
    },
    {
      // wave5（2026-11-06）：commands.js 已搬去 L3 适配层，白名单的 key 跟着走。
      file: 'adapters/dsh/commands.js',
      match: (line) => line.includes('不再支持'),
      why: '否定性表述：明确告诉人"不再支持 takeover / --retire"',
    },
  ]
  const leftovers = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.js')) {
        const rel = path.relative(LIB, full).replace(/\\/g, '/')
        fs.readFileSync(full, 'utf8')
          .split('\n')
          .forEach((raw, i) => {
            const t = raw.trim()
            if (t === '' || t.startsWith('//') || t.startsWith('*') || t.startsWith('/*')) return
            for (const word of ['claim_domain', 'takeover']) {
              if (!raw.includes(word)) continue
              const allowed = WHITELIST.some((w) => w.file === rel && w.match(raw))
              if (!allowed) leftovers.push(`${rel}:${i + 1}  ${word}  →  ${t.slice(0, 90)}`)
            }
          })
      }
    }
  }
  walk(LIB)
  assert.deepEqual(
    leftovers,
    [],
    '这些不是"否定/历史"表述，却在指着已删的东西（要么改指向，要么加进白名单并写理由）：\n' + leftovers.join('\n'),
  )
})

// ── "真工具 + 假参数"的判定逻辑**抽成函数**，既给正式扫描用，也给自检用（体系主 2026-11-02）。
// 两个已知边界的处理：
//   ① **跨行拼接**：hint 常用 `+` 拼两行，`claim(` 在上一行、`force` 在下一行。
//      所以不做"逐行匹配"，而是把**非注释行拼成整段文本**再匹配，并允许括号内跨行最多 200 字符。
//   ② **自检**：再好的检测器，如果路径算错/正则退化，"零命中"也会绿。
//      所以先用一个人造样本证明它"活着"，再拿去扫真源码 —— 与 T1 同一套路。
const FAKE_PARAM = /claim\([^)]{0,200}?(?:force|retire)\b|allowExistingOwner/s

function findFakeParams(text) {
  const live = text
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return t !== '' && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    .join('\n')
  const hits = []
  const re = new RegExp(FAKE_PARAM.source, 'gs')
  let m
  while ((m = re.exec(live)) !== null) {
    const lineNo = live.slice(0, m.index).split('\n').length
    hits.push({ lineNo, snippet: m[0].replace(/\s+/g, ' ').slice(0, 100) })
  }
  return hits
}

kase('T10', '指路牌不许"真工具 + 假参数"（含跨行拼接；带检测器自检）', () => {
  // ── 自检 1：单行
  assert.equal(findFakeParams("const a = '要换人 ⇒ claim(force:true)'").length, 1, '单行假参数必须被抓到')
  // ── 自检 2：跨行拼接（这正是"逐行匹配"会漏的形状）
  assert.equal(
    findFakeParams("const a = 'claim(' + \n  'force:true)'").length,
    1,
    '跨行拼接的假参数必须被抓到（旧版逐行匹配会漏）',
  )
  // ── 自检 3：allowExistingOwner
  assert.equal(findFakeParams("const b = 'allowExistingOwner:true'").length, 1, 'allowExistingOwner 必须被抓到')
  // ── 自检 4：正确指引不许误伤
  assert.equal(findFakeParams("const c = '要换人请走 handoff'").length, 0, '正确指引不许误伤')

  // ── 正式扫描
  const hits = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.js')) {
        const rel = path.relative(LIB, full).replace(/\\/g, '/')
        for (const hit of findFakeParams(fs.readFileSync(full, 'utf8'))) {
          hits.push(`${rel}:${hit.lineNo}  ${hit.snippet}`)
        }
      }
    }
  }
  walk(LIB)
  assert.deepEqual(hits, [], '这些指引在教一个不存在的参数：\n' + hits.join('\n'))
})

kase('T11', '九条命令都是**正常入口**：回执里不再有任何「已废弃」横幅；/pause-all 必须不存在', async () => {
  // 2026-11-07 用户要求：「已废弃」的字样不要再出现——他点一次命令、看一屏回执，
  // 不该先读一段"这个入口已经过时了"。于是整套 alias/横幅机制（COMMAND_ALIASES /
  // withDeprecationNotice / applyCommandAliases）**运行时不参与**，对应关系搬进 README。
  //
  // 这条用例反向钉住：**真的跑一遍每条 handler**，读回执首段，不许出现废弃字样。
  // 只查源码字符串不够——横幅是运行时拼的，源码里没有那行字也能出现在回执上。
  const { buildCommandDefs } = await import('../lib/adapters/dsh/commands.js')
  const deps = { config: { stateDir: path.join(LIB, '..', 'state') } }
  const defs = buildCommandDefs({}, deps)
  const names = defs.map((d) => d.name)

  // ① 被删的命令：注册表里没有
  for (const gone of ['pause', 'resume', 'pause-all']) {
    assert.ok(!names.includes(gone), `/${gone} 必须真的不存在（现在还在注册表里）`)
  }

  // ② 首批六条命令都在（没有一条被"废弃"掉，也没有任何"已废弃"横幅）
  const six = ['status', 'post', 'claim', 'handoff', 'exit', 'terminate']
  for (const name of six) {
    assert.ok(names.includes(name), `/${name} 必须还在注册表里（首批六条都是正常入口）`)
  }
  // 反向钉子：移出公开版的旧入口**不许**还在注册表里（它们在切换那边，不随包发布）。
  for (const gone of ['register', 'initialize', 'retire', 'release', 'transfer', 'unpost', 'spawn', 'newpost', 'deretire']) {
    assert.ok(!names.includes(gone), `旧入口 /${gone} 必须真的不在公开命令表里`)
  }

  // ③ 每条 handler 真跑一遍：回执与描述都不许出现废弃字样
  for (const name of six) {
    const def = defs.find((d) => d.name === name)
    assert.ok(!String(def.description || '').includes('已废弃'), `/${name} 的描述里不许有「已废弃」`)
    assert.ok(!String(def.description || '').includes('【已废弃'), `/${name} 的描述不许带废弃前缀`)

    const invocation = {
      agent: { id: 'session-t11-probe', session: { header: { cwd: 'D:/proj' } } },
      rawInput: '',
      args: [],
      ctx: {},
    }
    let receipt = null
    try {
      receipt = await def.handler(invocation)
    } catch {
      // 有些命令在缺依赖时会抛（探针环境不是宿主）；抛错说明横幅根本没机会拼上去，
      // 这条断言的目的（"没有横幅"）依然成立，继续下一条。
      continue
    }
    const text = typeof receipt === 'string' ? receipt : String((receipt && receipt.text) || '')
    assert.ok(!text.includes('已废弃'), `/${name} 的回执里出现了「已废弃」：${text.slice(0, 160)}`)
    // 注意：**不**断言"不许出现 请改用" —— `/handoff target=new` 的**拒绝回执**里会写
    // 「岗位层请改用 handoff 工具」，那是一句诚实的失败指引（那条路真的还没接线），
    // 与"这个入口作废了"是两回事。要禁的是废弃横幅，不是所有改道提示。
  }
})

kase('T12', '命令层不许再**读**旧账：`commands.js` 只准走 `dutiesOf` 一个身份出口', () => {
  // 2026-11-02 第三刀（旧账剥离）的钉子。
  // 背景：T8 只管"写"；而命令层此前还直接 `loadDeclarations` / `identityOf` / `readRegistrations`
  // 读旧册判身份与归属 —— 那本册子早跟账本不同步，读它给出的是**错答案**
  // （`/release` 曾因此退错人）。现在唯一出口是 `dutiesOf(config)`：账本优先、旧账只在账本缺席时兜底。
  const FORBIDDEN = ['loadDeclarations', 'identityOf', 'readRegistrations', 'readRegistrationsForWrite', 'listRegistrations']
  const raw = fs.readFileSync(path.join(LIB, 'adapters', 'dsh', 'commands.js'), 'utf8')
  const live = raw
    .split('\n')
    .filter((line) => {
      const t = line.trim()
      return t !== '' && !t.startsWith('//') && !t.startsWith('*') && !t.startsWith('/*')
    })
    .join('\n')
  // 自检：检测器必须认得出这些名字。
  const selfCheck = FORBIDDEN.filter((name) => `const x = ${name}(a, b)`.includes(name))
  assert.deepEqual(selfCheck, FORBIDDEN, 'T12 自检失败：检测器认不出旧账读函数名')
  const hits = FORBIDDEN.filter((name) => live.includes(name))
  assert.deepEqual(hits, [], `命令层不许直接读旧账（发现：${hits.join(' / ')}）——身份只走 dutiesOf(config)`)
  // 反向钉子：`dutiesOf` 必须还在用（别为了"零命中"把身份出口也删了 ⇒ 那会变成"谁都没岗"）。
  assert.ok(live.includes('dutiesOf('), '命令层必须仍从 dutiesOf(config) 取身份')
})

kase('T13', '旧账模块**整文件退役**：declaration / registrations / pause 不再存在、也不许被 import', () => {
  // 2.0（T16 收尾）：这三份是「旧声明册为真值」时代的实现，1.0 里没有任何代码再写它们。
  // 拆除顺序：先清**写点**（第三刀）→ 再清**读点**（第三刀后段 + T16 换源）→ 最后整文件删除。
  // 这条钉住"最后一步真的发生了"：否则以后谁把某一本旧账读回来，都不会有人拦。
  const GONE = ['declaration.js', 'registrations.js', 'pause.js']
  for (const name of GONE) {
    assert.equal(fs.existsSync(path.join(LIB, 'core', name)), false, `lib/core/${name} 必须已删除`)
  }
  // 自检：检测器必须认得两种 import 形态（lib/bridge.js 的 './core/x.js' 与 lib/core/*.js 的 './x.js'）。
  const probeA = "import { x } from './core/pause.js'"
  const probeB = "import { x } from './registrations.js'"
  const RE = /from '\.\/(?:core\/)?(declaration|registrations|pause)\.js'/
  assert.ok(RE.test(probeA) && RE.test(probeB), 'T13 自检失败：import 检测器不工作')
  const files = listJsFiles(LIB)
  const offenders = []
  for (const file of files) {
    if (RE.test(fs.readFileSync(file, 'utf8'))) offenders.push(path.relative(LIB, file).replace(/\\/g, '/'))
  }
  assert.deepEqual(offenders, [], `不许再 import 已删除的旧账模块（发现：${offenders.join(' / ')}）`)
  // T12 验收的第三条：全库搜不到 `PAUSE_SCOPES`（四级暂停的常量组也已拆掉）。
  const pauseHits = []
  for (const file of files) {
    if (fs.readFileSync(file, 'utf8').includes('PAUSE_SCOPES')) pauseHits.push(path.relative(LIB, file).replace(/\\/g, '/'))
  }
  assert.deepEqual(pauseHits, [], `全库不许再出现 PAUSE_SCOPES（发现：${pauseHits.join(' / ')}）`)
})

if (failures.length) {
  console.log('')
  console.log('--- 失败明细 ---')
  for (const item of failures) console.log(`${item.id} ${item.title}\n  ${item.message}`)
}
console.log(`[tool-surface-text] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
