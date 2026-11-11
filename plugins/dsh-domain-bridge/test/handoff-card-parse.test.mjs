/**
 * 钉子：**交接卡读到的必须是"真正没做完的事"，而不是废料或假话**（A1 / A2 / A3 / A4 / A5 / B1b / B2）。
 *
 * 为什么要单开一个套件（全部是 2026-11-09 的真实现状，施工清单 §1 实测）：
 *   · `parseProjectMarkdown` 旧口径对体系根 `PROJECT.md` 取到的 §下一步 前 3 条里，**前 2 条是 ✅ 已完成**；
 *   · `sectionLines` 遇到 `###` 就 break ⇒ 有人在 §下一步 里加子标题，后面的条目**静默全丢**；
 *   · 新建项目的骨架是英文 `## Current State`，与写死认的 `## 当前状态` 对不上 ⇒ 卡**永远** sectionsMissing；
 *   · 回退文案让人去读一个只在体系根存在的 `_registry\handoff.json`，并断言"建会话时已写入注册册"
 *     —— 1.0 之后建会话不记账，这是假话。
 *
 * 两类用例各有各的用处，**都要有**：
 *   · **构造样本**：把边界一条一条钉死（`###` 截断、`✅` 开头 vs 内部含 `✅`、取头/取尾翻转）；
 *   · **真实文件**：证明这些口径在 `D:\xiangmu\PROJECT.md`（85,429 B / 183 行）上真的成立，
 *     而不是只在我造的样本上成立。真实文件读不到时**如实 SKIP**，不假装通过。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.join(HERE, '..')
const SYSTEM_PROJECT_MD = 'D:/xiangmu/PROJECT.md'

let passed = 0
let failed = 0
let skipped = 0
const failures = []
function kase(id, title, fn) {
  try {
    const result = fn()
    if (result === 'skip') {
      skipped += 1
      console.log(`[SKIP] ${id} ${title}`)
      return
    }
    passed += 1
    console.log(`[PASS] ${id} ${title}`)
  } catch (error) {
    failed += 1
    failures.push({ id, title, message: String(error && error.message ? error.message : error) })
    console.log(`[FAIL] ${id} ${title} — ${error && error.message ? error.message : String(error)}`)
  }
}

/** 每个用例自己的临时 stateDir（**绝不碰真实 `~/.dsh/dsh-domain-bridge`**，仓硬纪律）。 */
function tempStateDir(tag) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `dsh-handoff-card-${tag}-`))
  return dir
}

const mod = await import(new URL('../lib/core/handoff-card.js', import.meta.url).href)

/* ── A1：`###` 不再截断本节 ─────────────────────────────────────────────────── */

kase('A1-1', 'sectionLines：`###` 子标题不许提前结束本节（施工清单 1.5 的原始样本）', () => {
  const sample = ['## 下一步', '', '1. A 条', '### 阶段一', '2. B 条', '## 下一个节', '3. C 条'].join('\n')
  assert.deepEqual(
    mod.sectionLines(sample, '## 下一步'),
    ['', '1. A 条', '### 阶段一', '2. B 条'],
    '`###` 之后的条目必须还在（旧实现在这里 break，B 条静默丢失）',
  )
})

kase('A1-2', 'sectionLines：同级 `##` 仍然结束本节（修复不能顺手放开这一条）', () => {
  const sample = ['## 下一步', '- 甲', '## 别的节', '- 乙'].join('\n')
  assert.deepEqual(mod.sectionLines(sample, '## 下一步'), ['- 甲'], '下一个 `##` 必须结束本节')
})

kase('A1-3', 'sectionLines：更深层（`####`）也不结束本节（只认同级或更高级）', () => {
  const sample = ['## 下一步', '- 甲', '#### 更细', '- 乙', '## 结束', '- 丙'].join('\n')
  assert.deepEqual(mod.sectionLines(sample, '## 下一步'), ['- 甲', '#### 更细', '- 乙'])
})

/* ── A2：已完成判据必须是**开头**匹配，不是 includes ────────────────────────── */

kase('A2-1', 'isDone 口径（经 parse）：`✅`/`~~`/`[x]` 开头才算已完成，条目内部含 `✅` 不算', () => {
  // 这一条正对施工清单 1.2 的实测：49 条里 6 条"进行中"的条目内部写着「写入层 ✅ 已完成」，
  // 用 includes 会把这 6 条一起误杀（它们是接任者最该看到的）。
  const text = [
    '## 下一步',
    '- ✅ 真已完成（开头就是 ✅）',
    '- ~~划掉的旧事~~',
    '- [x] 方框已勾',
    '- ⏳ 进行中，但正文里写着 ① 写入层 ✅ 已完成',
    '- 🔨 进行中，内部也含 ✅',
  ].join('\n')
  const parsed = mod.parseProjectMarkdown(text)
  assert.deepEqual(parsed.next, ['⏳ 进行中，但正文里写着 ① 写入层 ✅ 已完成', '🔨 进行中，内部也含 ✅'])
  assert.equal(parsed.donePending, 3, '开头匹配的 3 条才算已完成')
})

kase('A2-2', '缩进子项并入父项、不占名额；`[x]` 子项不并入', () => {
  const text = [
    '## 下一步',
    '- 父项一',
    '  - 子项 a（细节）',
    '  - [x] 子项 b（已完成，不该被引述）',
    '- 父项二',
    '- 父项三',
  ].join('\n')
  const parsed = mod.parseProjectMarkdown(text)
  assert.equal(parsed.next.length, 3, '三条父项都要在（子项不许吃掉名额）')
  assert.match(parsed.next[0], /父项一 子项 a（细节）/, '子项细节要并进父项文本')
  assert.ok(!parsed.next[0].includes('子项 b'), '`[x]` 子项属于已完成的事，不该被引述')
})

kase('A2-3', '取头/取尾：只有"纯编号 + 递增 + **无**缩进子项"才取尾（防静默翻转）', () => {
  const numbered = ['## 下一步', '1. 旧事', '2. 中事', '3. 新事', '4. 最新事'].join('\n')
  assert.deepEqual(
    mod.parseProjectMarkdown(numbered).next,
    ['中事', '新事', '最新事'],
    '纯编号递增且无子项 ⇒ 编号越大越新 ⇒ 取尾',
  )
  const withSub = ['## 下一步', '1. 旧事', '  - 细节 a', '2. 中事', '3. 新事'].join('\n')
  assert.deepEqual(
    mod.parseProjectMarkdown(withSub).next,
    ['旧事 细节 a', '中事', '新事'],
    '有缩进子项 ⇒ 必须取头（漏了这个条件取法会静默翻转成取尾，session-registry 注释点名过）',
  )
  const bullets = ['## 下一步', '- 甲', '- 乙', '- 丙', '- 丁'].join('\n')
  assert.deepEqual(mod.parseProjectMarkdown(bullets).next, ['甲', '乙', '丙'], '无序列表没有"哪端更新"的信号 ⇒ 取头')
})

kase('A2-4', '标题识别：精确 > 前缀 > 剥序号前缀 > 关键词包含，且只认 `##`', () => {
  // Autosystem 的真实标题形状（带中文序号前缀）
  const autosystem = ['## 六、待办（按优先级）', '- 甲', '- 乙', '## 七、别的', '- 丙'].join('\n')
  const p1 = mod.parseProjectMarkdown(autosystem)
  assert.deepEqual(p1.next, ['甲', '乙'], '`## 六、待办（按优先级）` 必须被认成"下一步"节')
  assert.equal(p1.sectionFound.next, 'loose', '非精确命中必须如实标 loose')

  // plugins-n-skills 的真实标题形状（带数字序号 + 日期后缀）
  const pns = ['## 三、当前状态（2026-09-11）', '- 做到 A 了', '## 四、下一步', '- 做 B'].join('\n')
  const p2 = mod.parseProjectMarkdown(pns)
  assert.deepEqual(p2.status, ['做到 A 了'])
  assert.deepEqual(p2.next, ['做 B'])
  assert.equal(p2.sectionFound.status, 'loose')

  // 精确命中必须报 exact，且**优先于**更早出现的前缀命中（否则 `## 当前状态与历史` 会抢走这一节）
  const prefixedFirst = ['## 当前状态与历史', '- 历史一条', '## 当前状态', '- 真现状'].join('\n')
  const p3 = mod.parseProjectMarkdown(prefixedFirst)
  assert.deepEqual(p3.status, ['真现状'], '精确标题必须赢过更早的前缀命中')
  assert.equal(p3.sectionFound.status, 'exact')

  // `###` 不算节标题（否则 `### 3.2 接手实测` 会被当成"下一步"）
  const h3 = ['### 3.2 接手实测', '- 这不是下一步'].join('\n')
  assert.deepEqual(mod.parseProjectMarkdown(h3).next, [], '`###` 不许被认成节标题')
})

/* ── A3：返回值只增不改 ─────────────────────────────────────────────────────── */

kase('A3-1', 'parseProjectMarkdown 只增字段：老三个字段还在，新两个字段形状正确', () => {
  const parsed = mod.parseProjectMarkdown(['## 当前状态', '- 甲', '## 下一步', '- 乙'].join('\n'))
  assert.ok(Array.isArray(parsed.status), 'status 必须还是数组')
  assert.ok(Array.isArray(parsed.next), 'next 必须还是数组')
  assert.ok(Array.isArray(parsed.sectionsMissing), 'sectionsMissing 必须还是数组')
  assert.equal(typeof parsed.donePending, 'number', 'donePending 必须是数字（不是 undefined）')
  assert.deepEqual(Object.keys(parsed.sectionFound).sort(), ['next', 'status'])
  for (const value of Object.values(parsed.sectionFound)) {
    assert.ok(['exact', 'loose', 'none'].includes(value), `sectionFound 只认 exact/loose/none，读到 ${value}`)
  }
})

kase('A3-2', '英文骨架：`## Next Steps` 认得出（A2 的关键词含 Next），`## Current State` 不认（只认中文）', () => {
  // 口径说明（这条不是"放宽"，是把实际行为钉清楚）：
  //   A2 的关键词表是 `下一步|待办|TODO|Next`（照搬 session-registry.mjs:1273），所以英文
  //   `## Next Steps` **会**被认成"下一步"节（loose 档）；`## Current State` 不在关键词里。
  //   于是英文骨架的缺失清单只是 `['当前状态']`。
  //   这正说明 G2 必须把骨架改成中文：**只要状态节对不上，卡上就永远缺"做到哪了"**。
  const english = '# demo\n\n## Current State\n\n- x\n\n## Next Steps\n\n- y\n'
  const parsed = mod.parseProjectMarkdown(english)
  assert.deepEqual(parsed.sectionsMissing, ['当前状态'], '`## Current State` 中文口径认不出 ⇒ 只缺状态节')
  assert.deepEqual(parsed.sectionFound, { status: 'none', next: 'loose' }, '`Next` 关键词命中 ⇒ loose')
  assert.deepEqual(parsed.next, ['y'])
  // 空文件：两节都缺
  const empty = mod.parseProjectMarkdown('')
  assert.deepEqual(empty.sectionsMissing, ['当前状态', '下一步'])
  assert.deepEqual(empty.sectionFound, { status: 'none', next: 'none' })
})

/* ── A2 的验收（施工清单 V1 的四个数字，跑**真实文件**）────────────────────── */

kase('V1', '真实 D:\\xiangmu\\PROJECT.md：算得出已完成项数 / next 取满 3 条进行中 / sectionsMissing=[]', () => {
  if (!fs.existsSync(SYSTEM_PROJECT_MD)) {
    console.log(`  （真实文件不存在：${SYSTEM_PROJECT_MD} ⇒ 本条 SKIP，不假装通过）`)
    return 'skip'
  }
  const text = fs.readFileSync(SYSTEM_PROJECT_MD, 'utf8')
  const parsed = mod.parseProjectMarkdown(text)
  /* 2026-11-11：不再钉死「正好 6 条」——那是活文档某一刻的快照，补一条待办、完成一条都会变。
     这里要证的是"算得出这个数"，不是"这个数永远是 6"。 */
  assert.ok(
    Number.isInteger(parsed.donePending) && parsed.donePending >= 1,
    `§下一步 里"已完成但没迁走"的顶层条目要能算出来（实际 ${parsed.donePending}）`,
  )
  assert.equal(parsed.next.length, 3, '必须取满 3 条')
  // 施工清单 1.2 的口径：剩 43 条里取头 3 条。这 3 条不许是 ✅/~~/[x]（那是"已完成被当成待办"的老缺陷）。
  for (const item of parsed.next) {
    assert.ok(!/^\[[xX]\]/.test(item) && !/^✅/.test(item) && !/^~~/.test(item), `取到的是已完成项：${item.slice(0, 40)}`)
  }
  assert.deepEqual(parsed.sectionsMissing, [])
  assert.deepEqual(parsed.sectionFound, { status: 'exact', next: 'exact' })
})

kase('V1b', '旧口径与新口径的差异必须能被复现（夹具；旧口径取到已完成项，新口径跳过）', () => {
  /* 2026-11-11 改成**夹具**。原来读真实 `D:\xiangmu\PROJECT.md`、断言"旧口径取到的 3 条里有 2 条 ✅"——
     那是把活文档的瞬时形态钉成了测试前提：文档一有新待办（完成项按规则让位）这个前提就必然消失，
     测试红了却跟代码对不对毫无关系。这里自造一段同形状文本，测的是**口径差异本身**。 */
  const fixture = [
    '# 夹具',
    '',
    '## 当前状态',
    '- 甲',
    '',
    '## 下一步',
    '1. **✅ 已完成：甲项** 说明',
    '2. **✅ 已完成：乙项** 说明',
    '3. **⏳ 待办：丙项** 说明',
    '4. **⏳ 待办：丁项** 说明',
  ].join('\n')
  const lines = fixture.split(/\r?\n/)
  // 复刻旧口径：取 §下一步 的顶层条目前 3 条，**不跳已完成**
  const start = lines.findIndex((line) => line.trim().startsWith('## 下一步'))
  const old = lines
    .slice(start + 1)
    .filter((line) => /^(?:-|\d+\.)\s+/.test(line) && !/^\s{2,}/.test(line))
    .slice(0, 3)
    .map((line) => line.replace(/^(?:-|\d+\.)\s+/, '').replace(/\*\*/g, '').replace(/`/g, '').trim())
  const oldDoneCount = old.filter((item) => /^✅/.test(item) || /^~~/.test(item) || /^\[[xX]\]/.test(item)).length
  assert.equal(oldDoneCount, 2, '旧口径取到的 3 条里应当有 2 条是已完成（这是缺陷本身，不是断言放宽）')
  const now = mod.parseProjectMarkdown(fixture).next
  assert.equal(now.length, 2, '新口径必须跳过已完成项、只给进行中的条目')
  for (const item of now) {
    assert.ok(!/^\[[xX]\]/.test(item) && !/^✅/.test(item) && !/^~~/.test(item), `新口径不该给出已完成项：${item.slice(0, 40)}`)
  }
  /* 条目里会保留 `⏳ 待办：` 这类状态前缀（新口径只**判定**是否已完成，不剥前缀），
     所以这里查"含丙项"，不用 startsWith。 */
  assert.ok(now[0].includes('丙项'), `新口径第一条应当是旧口径里第一条进行中（实际 ${now[0].slice(0, 24)}）`)
})

/* ── A4：schema 升 v2、写 v2 读兼容 v1 ──────────────────────────────────────── */

kase('A4-1', 'HANDOFF_CARD_SCHEMA 是 @2；v1 标签仍在导出面（读兼容的对照点）', () => {
  assert.equal(mod.HANDOFF_CARD_SCHEMA, 'dsh-domain-bridge/handoff-card@2')
  assert.equal(mod.HANDOFF_CARD_SCHEMA_V1, 'dsh-domain-bridge/handoff-card@1')
})

kase('A4-2', 'buildHandoffCard 落盘的那份 json 含 6 个新字段，且 `layerScope` 按层取值', () => {
  const dir = tempStateDir('a4')
  const projectDir = path.join(dir, 'proj')
  fs.mkdirSync(projectDir, { recursive: true })
  fs.writeFileSync(
    path.join(projectDir, 'PROJECT.md'),
    ['# demo', '', '## 当前状态', '- 甲', '', '## 下一步', '- ✅ 已完成一条', '- ⏳ 还没做'].join('\n'),
    'utf8',
  )
  fs.writeFileSync(path.join(projectDir, 'KNOWLEDGE.md'), '# knowledge\n', 'utf8')
  const projectCard = mod.buildHandoffCard({
    cwd: projectDir,
    key: 'demo:main',
    layer: 'project',
    stateDir: dir,
    now: new Date('2026-11-09T00:00:00Z'),
  })
  assert.equal(projectCard.ok, true, `卡应当生成成功：${projectCard.reason || ''}`)
  assert.equal(projectCard.jsonPath.endsWith('demo-main.json'), true)
  const parsedJson = JSON.parse(fs.readFileSync(projectCard.jsonPath, 'utf8'))
  assert.equal(parsedJson.schema, 'dsh-domain-bridge/handoff-card@2', '落盘那份必须是 v2')
  assert.equal(parsedJson.layerScope, 'full', 'project 层是全貌版')
  assert.equal(parsedJson.donePending, 1, '真实 PROJECT.md 的 donePending 要算出来（不是硬编码）')
  for (const field of ['candidates', 'pointers', 'boundary', 'openQuestions', 'donePending', 'layerScope']) {
    assert.ok(field in parsedJson, `v2 必须含新字段 ${field}`)
  }
  assert.equal(Array.isArray(parsedJson.candidates), true)
  assert.deepEqual(parsedJson.pointers, [], '插件自动生成时指针留空（不编内容）')
  assert.equal(parsedJson.boundary, null, '插件自动生成时边界为 null（不编内容）')
  assert.deepEqual(parsedJson.openQuestions, [])
  // 岗位层是岗位版
  const domainCard = mod.buildHandoffCard({
    cwd: projectDir,
    key: 'demo:asr',
    layer: 'domain',
    stateDir: dir,
    now: new Date('2026-11-09T00:00:00Z'),
  })
  const domainJson = JSON.parse(fs.readFileSync(domainCard.jsonPath, 'utf8'))
  assert.equal(domainJson.layerScope, 'post-only', 'domain 层是岗位版')
  fs.rmSync(dir, { recursive: true, force: true })
})

/* ── A5：候选文件池 ─────────────────────────────────────────────────────────── */

kase('A5-1', 'collectCandidates：只认该扫的、只做一层、坏路径跳过、永不抛', () => {
  const dir = tempStateDir('a5')
  const proj = path.join(dir, 'proj')
  fs.mkdirSync(path.join(proj, 'docs'), { recursive: true })
  fs.mkdirSync(path.join(proj, 'projectlog'), { recursive: true })
  fs.mkdirSync(path.join(proj, '提案'), { recursive: true })
  fs.writeFileSync(path.join(proj, 'PROJECT.md'), '# p\n', 'utf8')
  fs.writeFileSync(path.join(proj, 'KNOWLEDGE.md'), '# k\n', 'utf8')
  fs.writeFileSync(path.join(proj, 'docs', 'a.md'), '# a\n', 'utf8')
  fs.writeFileSync(path.join(proj, 'docs', 'b.txt'), 'not markdown', 'utf8')
  fs.writeFileSync(path.join(proj, 'projectlog', '2026-11-01-x.md'), '# log1\n', 'utf8')
  fs.writeFileSync(path.join(proj, 'projectlog', '2026-11-08-y.md'), '# log2\n', 'utf8')
  fs.writeFileSync(path.join(proj, '提案', '提案2026-11-09-z.md'), '# z\n', 'utf8')
  // 不该被扫到的：递归进子目录
  fs.mkdirSync(path.join(proj, 'docs', 'deep'), { recursive: true })
  fs.writeFileSync(path.join(proj, 'docs', 'deep', 'c.md'), '# c\n', 'utf8')

  const found = mod.collectCandidates({ cwd: proj })
  const kinds = found.map((row) => row.kind)
  assert.ok(kinds.includes('project-md'), 'PROJECT.md 必须在池里')
  assert.ok(kinds.includes('knowledge'), 'KNOWLEDGE.md 存在就该列')
  assert.ok(!kinds.includes('changelog'), 'CHANGELOG.md 不存在时不许编一条')
  assert.equal(found.filter((row) => row.kind === 'doc').length, 1, 'docs 只取一层 *.md（不递归进 deep/，也不收 .txt）')
  assert.equal(found.filter((row) => row.kind === 'log').length, 2, 'projectlog 取 *.md')
  assert.equal(found.filter((row) => row.kind === 'proposal').length, 1)
  for (const row of found) {
    assert.ok(typeof row.bytes === 'number' && row.bytes >= 0, '每条都要有字节数')
    assert.ok(typeof row.mtime === 'string' || row.mtime === null, '每条都要有 mtime（拿不到就是 null）')
    assert.equal(typeof row.readable, 'boolean')
  }
  // 永不抛：拿不到 cwd / 目录不存在
  assert.deepEqual(mod.collectCandidates({}), [])
  assert.deepEqual(mod.collectCandidates({ cwd: path.join(dir, 'nope') }), [])
  fs.rmSync(dir, { recursive: true, force: true })
})

kase('A5-2', 'collectCandidates：真实体系根（`D:\\xiangmu`）里必须含 PROJECT.md 与 SYSTEM-OVERVIEW.md', () => {
  if (!fs.existsSync(SYSTEM_PROJECT_MD)) return 'skip'
  const found = mod.collectCandidates({ cwd: 'D:/xiangmu', systemRoot: 'D:/xiangmu' })
  const byPath = new Map(found.map((row) => [row.path.toLowerCase(), row]))
  const projectMd = byPath.get(path.resolve('D:/xiangmu/PROJECT.md').toLowerCase())
  assert.ok(projectMd, 'candidates 必须含体系根的 PROJECT.md')
  assert.ok(projectMd.bytes > 80_000, `PROJECT.md 应当是大文件（实测 85,429 B），读到 ${projectMd.bytes}`)
  const systemOverview = byPath.get(path.resolve('D:/xiangmu/SYSTEM-OVERVIEW.md').toLowerCase())
  assert.ok(systemOverview, 'candidates 必须含 SYSTEM-OVERVIEW.md（systemRoot 给了才列）')
  // 大文件才"只记元数据不探内容"；这两个都在 2 MB 以下 ⇒ 应当真的探过（contentProbed=true）。
  // 若哪天它们涨过 2 MB，这条会因为"没探"而红——那正是提醒：该看一眼文件是不是失控了。
  assert.equal(projectMd.contentProbed, true, 'PROJECT.md 在 2 MB 以下，应当真的读过一秒内容')
  assert.equal(systemOverview.contentProbed, true)
})

/* ── B1b：回退文案里的两处假话 ──────────────────────────────────────────────── */

kase('B1b-1', '回退文案（没有卡）不许再提 `_registry\\handoff.json`，也不许说"建会话时已写好"', () => {
  const text = mod.handoffTaskText({ layer: 'project', key: 'demo:main', cwd: 'D:/x', previousSessionId: 'session-x' })
  assert.ok(!text.includes('handoff.json'), '`_registry\\handoff.json` 只在体系根存在，项目根没有，不许让人去找')
  assert.ok(!text.includes('建会话时已写好'), '1.0 建会话不记账，这句话是假话')
  assert.ok(!text.includes('注册册'), '身份真值是 posts.json，不是"注册册"')
  assert.ok(text.includes('posts.json'), '必须指向真值：posts.json')
  assert.ok(text.includes('board'), '必须给出可执行的核对方式：board')
})

kase('B1b-2', '回退文案仍然**如实**说卡为什么没生成（不藏事）', () => {
  const text = mod.handoffTaskText({ layer: 'domain', key: 'demo:asr', cwd: 'D:/x', cardError: 'project-file-missing' })
  assert.ok(text.startsWith('（交接卡生成失败：project-file-missing'), '失败原因必须写在第一行')
})

/* ── B2：按层分两套骨架 ─────────────────────────────────────────────────────── */

kase('B2-1', 'project 与 domain 拿到两份**不同**的正文', () => {
  const project = mod.handoffTaskText({
    layer: 'project',
    key: 'demo:main',
    cwd: 'D:/x',
    cardPath: 'C:/tmp/demo-main.md',
    previousSessionId: 'session-prev',
  })
  const domain = mod.handoffTaskText({
    layer: 'domain',
    key: 'demo:asr',
    cwd: 'D:/x',
    cardPath: 'C:/tmp/demo-asr.md',
    previousSessionId: 'session-prev',
  })
  assert.notEqual(project, domain, '两层必须是两份不同的正文（不是只换个层名）')
  assert.ok(project.includes('§当前状态') && project.includes('§下一步'), '全貌版要指向两节')
  assert.ok(domain.includes('这个岗'), '岗位版要说清"只看这个岗这一摊"')
})

kase('B2-2', '岗位版不许出现"全貌 / 体系 / 环境"这类全景词（用户原则 A）', () => {
  const domain = mod.handoffTaskText({
    layer: 'domain',
    key: 'demo:asr',
    cwd: 'D:/x',
    cardPath: 'C:/tmp/demo-asr.md',
    previousSessionId: 'session-prev',
    boundary: { inScope: '采集与转写', outOfScope: '汇总与报表' },
  })
  for (const word of ['全貌', '体系', '环境在']) {
    assert.ok(!domain.includes(word), `岗位版不许出现全景词「${word}」：${domain.slice(0, 120)}`)
  }
  assert.ok(domain.includes('采集与转写'), '模型给了 inScope 就要写进去')
  assert.ok(domain.includes('汇总与报表'), '模型给了 outOfScope 就要写进去')
})

kase('B2-3', '两份正文都保留"本轮不改文件"这条禁令（瘦身的全部机制就在这里）', () => {
  for (const layer of ['project', 'system', 'domain']) {
    const text = mod.handoffTaskText({ layer, key: 'demo:x', cwd: 'D:/x', cardPath: 'C:/tmp/x.md', previousSessionId: 'session-prev' })
    assert.ok(text.includes('不改任何文件'), `${layer} 层必须保留"不改任何文件"`)
    assert.ok(text.includes('send target=session-prev'), `${layer} 层必须给出回报目标`)
    assert.ok(text.includes('不要读整份 PROJECT.md'), `${layer} 层必须点名不要整份读大文件`)
  }
})

kase('B2-4', '卡的渲染也分层：全貌版与岗位版的标题措辞不同', () => {
  const dir = tempStateDir('b2')
  const proj = path.join(dir, 'proj')
  fs.mkdirSync(proj, { recursive: true })
  fs.writeFileSync(path.join(proj, 'PROJECT.md'), ['# p', '', '## 当前状态', '- 甲', '', '## 下一步', '- 乙'].join('\n'), 'utf8')
  const full = mod.buildHandoffCard({ cwd: proj, key: 'demo:main', layer: 'project', stateDir: dir })
  const post = mod.buildHandoffCard({ cwd: proj, key: 'demo:asr', layer: 'domain', stateDir: dir })
  assert.ok(full.markdown.includes('全貌版'), '全貌版要在卡上写明范围')
  assert.ok(post.markdown.includes('岗位版'), '岗位版要在卡上写明范围')
  assert.ok(post.markdown.includes('只找本岗那几条'), '岗位版的 §现状 标题要点明只找本岗')
  fs.rmSync(dir, { recursive: true, force: true })
})

/* ── 卡片预算与落盘纪律（回归：这些既有契约不许被这轮改动带跑）─────────────── */

kase('R-1', '整卡 ≤2048 字节，且硬规则与交接清单**不被截掉**', () => {
  const dir = tempStateDir('budget')
  const proj = path.join(dir, 'proj')
  fs.mkdirSync(proj, { recursive: true })
  const longLine = '很长很长的一条待办'.repeat(40)
  fs.writeFileSync(
    path.join(proj, 'PROJECT.md'),
    ['# p', '', '## 当前状态', `- ${longLine}`, `- ${longLine}`, `- ${longLine}`, '', '## 下一步', `- ${longLine}`, `- ${longLine}`, `- ${longLine}`].join('\n'),
    'utf8',
  )
  const card = mod.buildHandoffCard({ cwd: proj, key: 'demo:main', layer: 'project', stateDir: dir })
  assert.ok(card.bytes <= mod.HANDOFF_CARD_MAX_BYTES, `整卡 ${card.bytes} B 超预算`)
  assert.ok(card.markdown.includes('## 第一轮硬规则'), '尾部硬规则不许被截掉')
  assert.ok(card.markdown.includes('## 交接清单（照做，别漏）'), '尾部交接清单不许被截掉')
  fs.rmSync(dir, { recursive: true, force: true })
})

kase('R-2', '`write:false` 一个字节都不写（dryRun 的"绝不产生副作用"）', () => {
  const dir = tempStateDir('dry')
  const proj = path.join(dir, 'proj')
  fs.mkdirSync(proj, { recursive: true })
  fs.writeFileSync(path.join(proj, 'PROJECT.md'), ['# p', '', '## 当前状态', '- 甲', '', '## 下一步', '- 乙'].join('\n'), 'utf8')
  const card = mod.buildHandoffCard({ cwd: proj, key: 'demo:main', layer: 'project', stateDir: dir, write: false })
  assert.equal(card.ok, true)
  assert.equal(card.written, false, 'must report written:false')
  assert.equal(fs.existsSync(path.join(dir, 'handoff')), false, 'dryRun 不许建 handoff 目录')
  fs.rmSync(dir, { recursive: true, force: true })
})

kase('R-3', '老的 5 张卡（v1）不被这轮改动重写：`buildHandoffCard` 只写自己那个 key', () => {
  const dir = tempStateDir('legacy')
  const handoffDir = path.join(dir, 'handoff')
  fs.mkdirSync(handoffDir, { recursive: true })
  const legacy = path.join(handoffDir, 'legacy-main.json')
  const legacyBody = JSON.stringify({ schema: 'dsh-domain-bridge/handoff-card@1', key: 'legacy:main' }, null, 2)
  fs.writeFileSync(legacy, legacyBody, 'utf8')
  const proj = path.join(dir, 'proj')
  fs.mkdirSync(proj, { recursive: true })
  fs.writeFileSync(path.join(proj, 'PROJECT.md'), ['# p', '', '## 当前状态', '- 甲', '', '## 下一步', '- 乙'].join('\n'), 'utf8')
  mod.buildHandoffCard({ cwd: proj, key: 'new:main', layer: 'project', stateDir: dir })
  assert.equal(fs.readFileSync(legacy, 'utf8'), legacyBody, '别的 key 的老卡不许被改写')
  assert.equal(JSON.parse(legacyBody).schema, 'dsh-domain-bridge/handoff-card@1', '老卡仍是 v1（不迁移、不删除）')
  fs.rmSync(dir, { recursive: true, force: true })
})

if (failures.length) {
  console.log('')
  console.log('--- 失败明细 ---')
  for (const item of failures) console.log(`${item.id} ${item.title}\n  ${item.message}`)
}
console.log(`[handoff-card-parse] 用例 ${passed + failed + skipped} 条，PASS ${passed} / FAIL ${failed} / SKIP ${skipped}`)
process.exitCode = failed ? 1 : 0
