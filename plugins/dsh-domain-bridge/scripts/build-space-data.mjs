#!/usr/bin/env node
/**
 * build-space-data.mjs — 生成「文件三维图」的数据面 `space.data.js`。
 *
 * 为什么要有它（2026-11-25 Demo 前缺陷②）：
 *   页面读的 `space.data.js` 是 2026-11-05 的快照，而插件发布面（lib/**、bin/**、space/**、
 *   命令与工具面）之后一直在变。旧构建器 `D:\xiangmu\tools\build-space.mjs` 里还写死了
 *   旧的插件路径（`D:/dsh-data/plugins/...`、`D:/xiangmu/dsh-domain-role/...`）与旧功能描述，
 *   重打一遍只会把过期映射再刷一次时间戳，等于**用旧数据冒充新快照**。
 *   所以这里不复制那套清单，而是**按当前产物现场推导**：
 *
 *   L1 机制（mechanism）：由 lib/core/*.js 的**文件头注释首句**推出，一个模块一条。
 *   L2 功能（function）：由**真实的工具/命令声明**推出（tools-v2.js 的 `xxx: tool(`、
 *                        commands.js 的 `name: 'xxx'`），逐条回源代码核对行号。
 *   L3 文件（file）    ：插件发布面（package.json 的 files 白名单 + space/ 页面）里的真实文件。
 *   缺口（gap）        ：**只在有证据时**才登记；本轮一条都不编（没有实测就不写）。
 *
 * 边（每条都带 evidence 行号，verified 按证据强度分）：
 *   implemented_in 功能→文件（声明所在文件，code）
 *   supported_by   功能→机制（机制模块 import 到该文件，code）
 *   documented_in  机制→文件（机制文件头的注释，doc）
 *   imports        文件→文件（源码 import，code）
 *
 * 用法（全部只读，只往 --out-dir 写）：
 *   node plugins/dsh-domain-bridge/scripts/build-space-data.mjs \
 *        --out-dir D:/CodexData/Generated/2026-11-25-demo-defects
 *   可选：--plugin <插件目录>（缺省＝本脚本所在包的上一级）
 *         --quiet
 *
 * 产物：<out-dir>/space.data.js（`window.SPACE = {...}`）与同名 .json（人看）。
 * ⚠ 本脚本**不写**日常安装目录、不读凭据、不碰账本。
 */
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const argv = process.argv.slice(2)
const argVal = (name, dflt) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt
}
const QUIET = argv.includes('--quiet')
const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN = path.resolve(argVal('plugin', path.join(HERE, '..')))
const OUT_DIR = path.resolve(argVal('out-dir', path.join(PLUGIN, 'space')))
const pkg = JSON.parse(fs.readFileSync(path.join(PLUGIN, 'package.json'), 'utf8'))

const warnings = []
const rel = (abs) => path.relative(PLUGIN, abs).split(path.sep).join('/')
const readText = (abs) => {
  try { return fs.readFileSync(abs, 'utf8') } catch { return null }
}
const lines = (abs) => { const t = readText(abs); return t === null ? null : t.split(/\r?\n/) }

/** 在一份源码里找 `${token}` 出现的行号（1-based），找不到返回 null。 */
function lineOf(abs, token) {
  const rows = lines(abs)
  if (!rows) return null
  for (let i = 0; i < rows.length; i++) if (rows[i].includes(token)) return i + 1
  return null
}
/** 机制的名字：优先用文件头注释里那句**人话**，退而求其次用文件名。
 *  判据很朴素：注释那句里出现了文件名/包名（说明它只是"这个文件是什么"的标签）时，
 *  仍然用文件名当名字，但把完整注释留在 summary 里 —— 不编造没写的含义。 */
function mechNameOf(base, sentence) {
  let s = String(sentence || '')
    .replace(/\*\*/g, '')                       // 去掉 markdown 粗体标记
    .replace(/`/g, '')
    .replace(/^\*+/, '')
    .trim()
  if (!s) return base
  /* 去掉"包名前缀"：`dsh-post-owner — 告示板` ⇒ `告示板`（包名不是这个人要看的东西）。 */
  s = s.replace(/^dsh-[a-z-]+\s*[—–-]\s*/i, '').trim()
  /* 去掉"文件名前缀"：`bindings.js — 「路径 → 项目身份」绑定表…` ⇒ `「路径 → 项目身份」绑定表…`
     （很多模块的头注释第一句就是"这个文件是什么"，留下来等于没写名字）。
     只在**开头紧跟分隔符**时剥，不会误伤正文里提到的文件名。 */
  const nameStripped = s.replace(/^[\w.\-]+\.js\s*[—–]\s*/i, '').trim()
  if (nameStripped) s = nameStripped
  /* 只在**分隔符**处断句，绝不从词中间切：破折号/分号/句号，其次逗号后接空格。 */
  const cut = s.split(/[—–]\s*|[；;。]\s*|\s*——\s*|，\s/)[0].trim()
  const out = (cut || s).trim()
  return out.length > 22 ? out.slice(0, 22) + '…' : out
}
/** 文件头注释的"首句"：取 /** … *\/ 里第一个**说得上事**的行。
 *
 *  ⚠ 2026-11-25：以前只看"第一个非空、非 ⚠ 行"，于是 `lib/adapters/dsh/*.js` 那批文件
 *  全被 L3 搬迁说明占了位 —— 注释第一段是「为什么它不在 core：它需要宿主能力（ctx）…」，
 *  三十几个机制名字变成同一句话，等于没名字。
 *  现在跳过三类"夹具注释"：搬家说明、警告、以及纯代码行（import/const/function）。
 *  跳过之后**往下多读几十行**，仍找不到就退回文件名，绝不编。 */
const NOISE = /^(为什么它不在 core|本文件属于|搬家方式|依赖方向|原位置|⚠|import |export |const |let |function |return |\*\/|<\/)/
function headerSentence(abs) {
  const rows = lines(abs)
  if (!rows) return ''
  const pick = []
  let inBlock = false
  for (const row of rows.slice(0, 120)) {
    const t = row.trim()
    if (!inBlock) {
      if (t.startsWith('/**') || t.startsWith('/*') || t.startsWith('//')) { inBlock = true; }
      else if (t) break;                       // 已经到代码了
      /* 单行注释块（开头斜杠星号、当行收口）直接当一句 —— 注意这里不要写字面量的注释起始符，
         否则会提前闭合本注释块（同一个坑 2026-11-24 在 hub.html 已经踩过一次）。 */
      const one = t.match(/^\/\*+\s*(.*?)\s*\*\/$/)
      if (one && one[1] && !NOISE.test(one[1])) return one[1]
      continue
    }
    if (t.endsWith('*/') || t === '*/') { break }
    const body = t.replace(/^\*+\s?/, '').trim()
    if (!body) continue
    /* 逐行过滤噪音：跳过的行**不打断**已经收集到的内容（以前一旦命中就把整段清空，
       结果是三十几个 DSH 适配模块全退化成文件名）。 */
    if (NOISE.test(body)) continue
    pick.push(body)
    if (body.endsWith('。') || body.endsWith('.')) break
  }
  return pick.join(' ')
}

/** 机制分组（只按目录归类，不编语义）：core/ 是内核，adapters/ 是宿主适配。 */
function mechGroupOf(relPath) {
  if (relPath.startsWith('lib/core/')) return { key: 'core', label: '内核' }
  if (relPath.startsWith('lib/adapters/dsh/')) return { key: 'dsh', label: 'DSH 适配' }
  if (relPath.startsWith('lib/adapters/codex/')) return { key: 'codex', label: 'Codex 适配' }
  if (relPath.startsWith('lib/adapters/')) return { key: 'adapter', label: '适配层' }
  if (relPath.startsWith('lib/shared/')) return { key: 'shared', label: '共享' }
  return { key: 'entry', label: '入口' }
}
const CT_LABEL = { tool: '工具', command: '命令', route: '路由' }
function fnGroupOf(kind) { return CT_LABEL[kind] || '其它' }
/** 文件分组：键与标签必须一一对应（以前 lib/ 和 lib/adapters/dsh 都给「插件入口」，
 *  于是 L3 出现两个同名的块，看着像重复。现在按目录分干净）。 */
const FILE_GROUPS = {
  core: '插件 core',
  dsh: 'DSH 适配',
  codex: 'Codex 适配',
  adapter: '适配层',
  lib: '插件入口',
  bin: '命令行',
  space: 'GUI 页面',
  scripts: '体系工具',
  test: '测试',
  docs: '体系文档',
}
function fileGroupOf(relPath) {
  const key = relPath.startsWith('lib/core/') ? 'core'
    : relPath.startsWith('lib/adapters/dsh/') ? 'dsh'
      : relPath.startsWith('lib/adapters/codex/') ? 'codex'
        : relPath.startsWith('lib/adapters/') ? 'adapter'
          : relPath.startsWith('lib/') ? 'lib'
            : relPath.startsWith('bin/') ? 'bin'
              : relPath.startsWith('space/') ? 'space'
                : relPath.startsWith('scripts/') ? 'scripts'
                  : relPath.startsWith('test/') ? 'test'
                    : 'docs'
  return { key, label: FILE_GROUPS[key] }
}

// ───────────────────────────────────────── L1 机制
const mechDirs = ['lib/core', 'lib/adapters/dsh', 'lib/adapters/codex', 'lib/adapters/cli', 'lib/shared']
const mechFiles = []
for (const d of mechDirs) {
  const abs = path.join(PLUGIN, d)
  if (!fs.existsSync(abs)) continue
  for (const f of fs.readdirSync(abs).filter((x) => x.endsWith('.js') && !x.endsWith('.test.js'))) {
    mechFiles.push(path.join(abs, f))
  }
}
const mechs = []
const usedMechIds = new Set()
for (const abs of mechFiles) {
  const r = rel(abs)
  const base = path.basename(abs, '.js')
  const sentence = headerSentence(abs) || `${base}（模块）`
  const g = mechGroupOf(r)
  /* id 必须唯一：`lib/adapters/dsh/adapter.js` 与 `lib/adapters/cli/adapter.js` 同名，
     以前都生成 `m-adapter`，后一个把前一个覆盖掉（节点数与边数都会少一条）。
     这里撞名时用所在目录补一个前缀，仍然可读、且稳定。 */
  let id = `m-${base}`
  if (usedMechIds.has(id)) {
    const dirTag = path.basename(path.dirname(abs))
    id = `m-${dirTag}-${base}`
    let n = 2
    while (usedMechIds.has(id)) id = `m-${dirTag}-${base}-${n++}`
  }
  usedMechIds.add(id)
  mechs.push({
    id,
    name: mechNameOf(base, sentence).slice(0, 26),
    summary: sentence.slice(0, 160),
    file: r,
    group: g,
  })
}

// ───────────────────────────────────────── L2 功能（工具 / 命令）
const funcs = []
const TOOLS_RE = /^\s{2,}([a-z][a-z0-9_]*):\s*tool\(/
const CMD_RE = /^\s{2,}name:\s*'([a-z][a-z0-9_-]*)',/
const TOOL_FILES = ['lib/adapters/dsh/tools-v2.js', 'lib/adapters/dsh/tools.js']
const CMD_FILES = ['lib/adapters/dsh/commands.js']
for (const f of TOOL_FILES) {
  const abs = path.join(PLUGIN, f)
  const rows = lines(abs)
  if (!rows) { warnings.push(`${f} 不在了：工具面那条来源跳过`); continue }
  rows.forEach((row, i) => {
    const m = row.match(TOOLS_RE)
    if (m) funcs.push({ id: `f-${m[1]}`, name: m[1], kind: 'tool', file: f, line: i + 1, token: `${m[1]}: tool(` })
  })
}
for (const f of CMD_FILES) {
  const abs = path.join(PLUGIN, f)
  const rows = lines(abs)
  if (!rows) { warnings.push(`${f} 不在了：命令面那条来源跳过`); continue }
  rows.forEach((row, i) => {
    const m = row.match(CMD_RE)
    if (m) funcs.push({ id: `f-cmd-${m[1]}`, name: `/${m[1]}`, kind: 'command', file: f, line: i + 1, token: `name: '${m[1]}'` })
  })
}
/* HTTP 路由：从 hub.js 的白名单与 routes 表读，不猜。 */
{
  const f = 'lib/adapters/dsh/hub.js'
  const abs = path.join(PLUGIN, f)
  if (fs.existsSync(abs)) {
    funcs.push({ id: 'f-route-hub', name: 'GET /api/dsh-domain-bridge/hub', kind: 'route', file: f, line: lineOf(abs, '`${PREFIX}/hub`') || 1, token: '`${PREFIX}/hub`' })
    funcs.push({ id: 'f-route-state', name: 'GET /api/dsh-domain-bridge/state', kind: 'route', file: f, line: lineOf(abs, 'hub/view/${name}') || 1, token: 'hub/view/${name}' })
  }
}

// ───────────────────────────────────────── L3 文件（当前发布面）
const publishPatterns = (Array.isArray(pkg.files) ? pkg.files : []).slice()
const fileAbs = []
const walk = (dir) => {
  if (!fs.existsSync(dir)) return
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name.startsWith('.')) continue
    const abs = path.join(dir, ent.name)
    if (ent.isDirectory()) walk(abs)
    else fileAbs.push(abs)
  }
}
for (const pat of publishPatterns) {
  const p = pat.replace(/\/$/, '')
  const abs = path.join(PLUGIN, p)
  if (!fs.existsSync(abs)) { warnings.push(`package.json files 里的 ${pat} 实际不存在（发布面与声明不符）`); continue }
  if (fs.statSync(abs).isDirectory()) walk(abs)
  else fileAbs.push(abs)
}
/* space/ 下的页面哪怕没列进 files 也要在图里（GUI 是本仓库的一部分） */
walk(path.join(PLUGIN, 'space'))
walk(path.join(PLUGIN, 'scripts'))
walk(path.join(PLUGIN, 'bin'))
const seenFile = new Set()
const files = []
for (const abs of fileAbs) {
  const r = rel(abs)
  if (seenFile.has(r)) continue
  if (/\.test\.js$/.test(r)) continue
  if (!/\.(js|mjs|cjs|html|css|json|yml|md|ps1)$/.test(r)) continue
  seenFile.add(r)
  const g = fileGroupOf(r)
  files.push({ id: `file-${r.replace(/[^a-zA-Z0-9]+/g, '-')}`, name: path.basename(r), rel: r, group: g })
}

// ───────────────────────────────────────── 边
const edges = []
const byFile = new Map(files.map((f) => [f.rel, f]))
const mechByFile = new Map(mechs.map((m) => [m.file, m]))
/* 功能 → 文件（实现在哪个文件，行号已核对） */
for (const fn of funcs) {
  if (!byFile.has(fn.file)) { warnings.push(`${fn.name} 的声明文件 ${fn.file} 不在发布面里`); continue }
  edges.push({ id: `e-impl-${fn.id}`, from: fn.id, to: byFile.get(fn.file).id, type: 'implemented_in', verified: 'code', evidence: `${fn.file}:${fn.line}`, basis: fn.token })
}
/* 功能 → 机制（按**文件**对上机制，而不是按 basename 拼 id —— id 撞名时会有前缀） */
for (const fn of funcs) {
  const mech = mechs.find((m) => m.file === fn.file)
  if (mech) edges.push({ id: `e-supp-${fn.id}-${mech.id}`, from: fn.id, to: mech.id, type: 'supported_by', verified: 'code', evidence: `${fn.file}:${fn.line}`, basis: '声明就在这个模块里' })
}
/* 机制 → 文件（文件头注释本身就是文档证据） */
for (const m of mechs) {
  if (!byFile.has(m.file)) continue
  edges.push({ id: `e-doc-${m.id}`, from: m.id, to: byFile.get(m.file).id, type: 'documented_in', verified: 'doc', evidence: `${m.file}:1`, basis: '文件头注释' })
}
/* 文件 → 文件（真实 import，逐行核对） */
for (const f of files) {
  if (!/\.(js|mjs)$/.test(f.rel)) continue
  const abs = path.join(PLUGIN, f.rel)
  const rows = lines(abs)
  if (!rows) continue
  rows.forEach((row, i) => {
    const m = row.match(/^\s*import\s+(?:[^'"]*?from\s+)?['"](\.[^'"]+)['"]/)
    if (!m) return
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(f.rel), m[1]))
    const cand = [target, target + '.js', target + '/index.js'].find((x) => byFile.has(x))
    if (!cand) return
    const fromId = f.id, toId = byFile.get(cand).id
    if (fromId === toId) return
    edges.push({ id: `e-imp-${fromId}-${toId}`, from: fromId, to: toId, type: 'imports', verified: 'code', evidence: `${f.rel}:${i + 1}`, basis: m[1] })
  })
}
/* 去重（同一对端点 + 同一类型只留一条，保留第一条证据） */
const seenEdge = new Set()
const dedup = []
for (const e of edges) {
  const k = `${e.from}->${e.to}|${e.type}`
  if (seenEdge.has(k)) continue
  seenEdge.add(k)
  dedup.push(e)
}

/* ⚠ 发布候选里**不能装日常账本或本机私有状态**（用户 2026-11-25 明确要求）。
   这条快照会被拷进发布包/候选目录，一旦写进真实 sessionId、stateDir、本机绝对路径，
   就等于把日常运行态散出去了。而体系拓扑那部分的**结构**（项目/岗位/会话三层与它们的边）
   页面本来就会用 /state 实时补全 —— 快照里只需要"形状"，不需要真名。
   所以这里做两步脱敏：
     ① sources 只留插件名与版本号，不写本机绝对路径；
     ② 体系视图的节点/边**用占位 id**（prj-1 / post-1 / sess-1），名字与 sessionId 一律不留。
   部署时如果要真名，页面自己从 /state 取 —— 那是运行时，不进发布候选。 */
const SAFE_PLUGIN_SOURCES = {
  pluginName: pkg.name,
  pluginVersion: pkg.version,
  publishFiles: publishPatterns,
}

/* ───────────────────────────────────────── 视图 A：体系拓扑 —— **一律留空**
 *
 * ⚠ 2026-11-25（复验发现）：以前这里可以 `--state-url` 拉一次 /state，把项目根 p.root、
 * 岗位备注 d.note、会话标识写进 `views.topology`。哪怕事后脱敏，**来源就是某个实例的实时状态**，
 * 等于把"日常/夹具的项目、岗位、会话、路径、备注"冻结进了一份要装到**任意实例**的共用候选。
 * 这是错的，用户明确要求：不可自带日常或夹具的项目/岗位/会话/路径/备注。
 *
 * 现在的分工（唯一口径）：
 *   ① 本脚本**只产文件三维图**（views.network）：它描述的是"插件这个仓库长什么样"，
 *      与任何实例的运行态无关，可以安全地装到任何地方。
 *   ② `views.topology` 恒为**空数组**（形状合法，外壳兼容），体系拓扑图页面自己从
 *      当前 `/state` 现场构建：项目 / 岗位 / 现任会话 / 边，全部实时。
 *      空底图是页面**支持的一等状态**（boot 不再提前 return，靠账本层补齐并正常布局）。
 *   ③ 因此本脚本**不再接受 --state-url**：把它当参数传进来会直接报错退出，
 *      免得下一个人又用它去"补显示"。
 */
if (argv.includes('--state-url')) {
  console.error('[build-space] 不接受 --state-url：候选里不许冻结任何实例的 /state。' +
    '体系拓扑由页面运行时从当前 /state 构建；本脚本只产文件三维图。')
  process.exit(2)
}
const A_NODES = []
const A_EDGES = []

function layoutLayer(items, groupOf) {
  const blocks = new Map()
  for (const it of items) {
    const g = groupOf(it)
    if (!blocks.has(g.key)) blocks.set(g.key, { key: g.key, label: g.label, items: [] })
    blocks.get(g.key).items.push(it)
  }
  const nBlk = blocks.size
  /* ⚠ 坐标尺度与旧快照同档（2026-11-25 实测校准）：
     旧快照的块心分布是「x ≈ −122 / 0 / +122，z ≈ +45 / −45」的**固定网格**，
     块半径按成员数 r ≈ 9 + √n × 3.6（28 个成员 ⇒ r≈37）。
     早先这里用"块数 × 半径"自算步长，块一多就把 x 撑到 ±700、层板撑满整屏，
     节点被顶到画布上下沿。现在照旧快照的网格来：列距固定、行距固定，半径按成员数长。 */
  const cols = Math.max(1, Math.min(3, Math.ceil(Math.sqrt(nBlk))))
  const rows = Math.ceil(nBlk / cols)
  const COL_GAP = 122, ROW_GAP = 45
  const out = { blocks: [] }
  let bi = 0
  for (const b of blocks.values()) {
    const n = b.items.length
    const ring = 9 + Math.sqrt(n) * 3.6            // 与旧快照同一公式
    const col = bi % cols, row = Math.floor(bi / cols)
    const cx = cols === 1 ? 0 : (col - (cols - 1) / 2) * COL_GAP
    const cz = rows === 1 ? 0 : (row - (rows - 1) / 2) * ROW_GAP * 2
    b.items.forEach((it, i) => {
      const ang = (i / Math.max(1, n)) * Math.PI * 2 + 0.4
      const rr = n === 1 ? 0 : ring * 0.55
      it.pos = [cx + Math.cos(ang) * rr, 0, cz + Math.sin(ang) * rr]
      it.posRings = it.pos.slice()
    })
    out.blocks.push({ key: b.key, label: b.label, count: n, cx, cz, r: ring, ids: b.items.map((x) => x.id) })
    bi += 1
  }
  out.cols = cols
  return out
}

const NODES = []
const EDGES = dedup
for (const m of mechs) {
  NODES.push({ id: m.id, type: 'mechanism', name: m.name, layer: 'mechanism', layerNo: 1,
    props: { summary: m.summary, file: m.file }, evidence: [`${m.file}:1`], verified: 'doc', hint: m.group.label, pos: [0, 0, 0], posRings: [0, 0, 0] })
}
for (const fn of funcs) {
  NODES.push({ id: fn.id, type: 'function', name: fn.name, layer: 'function', layerNo: 2,
    props: { kind: fn.kind, file: fn.file, line: fn.line }, evidence: [`${fn.file}:${fn.line}`], verified: 'code', hint: CT_LABEL[fn.kind] || null, pos: [0, 0, 0], posRings: [0, 0, 0] })
}
/* 只有挂上关系的文件才进图：孤岛文件对这张图没有意义，也避免"1144 个文件"那种噪声 */
const connected = new Set()
for (const e of dedup) { connected.add(e.from); connected.add(e.to) }
for (const f of files) {
  if (!connected.has(f.id)) continue
  NODES.push({ id: f.id, type: 'file', name: f.name, layer: 'file', layerNo: 3,
    props: { rel: f.rel, group: f.group.label }, evidence: [f.rel], verified: 'code', hint: f.group.label, pos: [0, 0, 0], posRings: [0, 0, 0] })
}
const nodeIds = new Set(NODES.map((n) => n.id))
const keptEdges = dedup.filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to))

const mechLayer = layoutLayer(NODES.filter((n) => n.layerNo === 1), (n) => mechGroupOf(n.props.file || ''))
const fnLayer = layoutLayer(NODES.filter((n) => n.layerNo === 2), (n) => ({ key: n.props.kind, label: fnGroupOf(n.props.kind) }))
const fileLayer = layoutLayer(NODES.filter((n) => n.layerNo === 3), (n) => fileGroupOf(n.props.rel || ''))
const Y = [280, 0, -280]
const layers = [
  { no: 1, key: 'mechanism', label: '机制', y: Y[0], count: mechLayer.blocks.reduce((a, b) => a + b.count, 0), gaps: 0, collapsed: true, blocks: mechLayer.blocks },
  { no: 2, key: 'function', label: '功能', y: Y[1], count: fnLayer.blocks.reduce((a, b) => a + b.count, 0), gaps: 0, collapsed: true, blocks: fnLayer.blocks },
  { no: 3, key: 'file', label: '文件', y: Y[2], count: fileLayer.blocks.reduce((a, b) => a + b.count, 0), gaps: 0, collapsed: true, blocks: fileLayer.blocks },
]
for (const L of layers) {
  /* ⚠ 节点的 y **必须等于它所在层的 y**（2026-11-25 实测踩到）：
     页面的 placeLayersByRatio() 只按「层号」平移节点，它假设每个节点的 y 已经在自己的层上。
     生成器早先给每层都写 pos[1]=0（布局函数只算 x/z），于是三层节点全落在 y=0 ⇒
     展开一个簇时，簇圆按层的 y 画（屏幕上方），成员却按节点自己的 y 画（画面中间），
     用户看到的就是「点开这个圆，东西出现在别处」。这里把 y 一并写进每个节点与每个块心。 */
  /* 层带四角：紧贴本层块心的包围盒 + 一点边。以前写死 ±170/±92，
     块少而 r 又大时板子会撑满整屏，节点被顶到画布上下沿（实测 y 只到 18~942/948）。
     现在按**本层块的实际情况**算，三层的板子宽度自然接近，适配也不会被某一层拉偏。 */
  const xs = L.blocks.map((b) => b.cx), zs = L.blocks.map((b) => b.cz), rs = L.blocks.map((b) => b.r)
  const padX = 26, padZ = 18
  const rMax = rs.length ? Math.max(...rs) : 20
  L.x1 = (xs.length ? Math.min(...xs) : 0) - (xs.length ? (xs.length > 1 ? (xs[1] - xs[0]) / 2 : rMax) : rMax) - padX
  L.x2 = (xs.length ? Math.max(...xs) : 0) + (xs.length > 1 ? (xs[1] - xs[0]) / 2 : rMax) + padX
  L.z1 = (zs.length ? Math.min(...zs) : 0) - rMax - padZ
  L.z2 = (zs.length ? Math.max(...zs) : 0) + rMax + padZ
  /* 把本层的 y 落到**块心与每个节点**上（见上面那条说明：页面只按层号平移）。 */
  for (const b of L.blocks) b.cy = L.y
  for (const b of L.blocks) {
    for (const id of b.ids) {
      const n = NODES.find((x) => x.id === id)
      if (!n) continue
      n.pos[1] = L.y
      n.posRings[1] = L.y
    }
  }
}

const out = {
  schemaVersion: 2,
  generatedAt: new Date().toISOString(),
  generator: 'plugins/dsh-domain-bridge/scripts/build-space-data.mjs（按当前插件发布面现场推导，不重打旧快照）',
  layout: { method: '三层分块极坐标（机制 / 功能 / 文件）', note: '由本脚本按发布面重算；位置只影响画面，不影响语义' },
  sources: SAFE_PLUGIN_SOURCES,
  warnings,
  views: {
    /* 体系拓扑：**恒为空**（见上面「视图 A」那段说明）。外壳与页面都兼容空视图，
       页面自己从当前 /state 现场构建项目 / 岗位 / 会话与边。这里绝不写任何实例数据。 */
    topology: {
      nodes: [],
      edges: [],
      stats: {
        nodes: 0,
        edges: 0,
        byType: {},
        byEdge: {},
        note: '体系拓扑不在候选里冻结：页面运行时从当前 /state 构建（空视图是受支持的一等状态）',
      },
    },
    network: {
      nodes: NODES,
      edges: keptEdges,
      stats: {
        nodes: NODES.length,
        edges: keptEdges.length,
        byType: NODES.reduce((a, n) => ((a[n.type] = (a[n.type] || 0) + 1), a), {}),
        byEdge: keptEdges.reduce((a, e) => ((a[e.type] = (a[e.type] || 0) + 1), a), {}),
      },
      cnn: { collapseOver: 25, layers },
    },
  },
  /* 跨视图映射已按要求取消（2026-11-25 缺陷④）；这里保留空数组只为兼容旧读取方。 */
  crossLinks: [],
  counts: { mechanisms: mechs.length, functions: funcs.length, files: files.length, filesInGraph: NODES.filter((n) => n.type === 'file').length },
}

fs.mkdirSync(OUT_DIR, { recursive: true })
const jsFile = path.join(OUT_DIR, 'space.data.js')
const jsonFile = path.join(OUT_DIR, 'space.json')
const header = `/* 会话协作空间 · 数据面（由 plugins/dsh-domain-bridge/scripts/build-space-data.mjs 生成，禁止手改）
 * 重跑：node plugins/dsh-domain-bridge/scripts/build-space-data.mjs --out-dir <目录>
 * generatedAt: ${out.generatedAt}
 */
`
fs.writeFileSync(jsFile, header + 'window.SPACE = ' + JSON.stringify(out, null, 2) + ';\n', 'utf8')
fs.writeFileSync(jsonFile, JSON.stringify(out, null, 2), 'utf8')

if (!QUIET) {
  console.log(`[build-space] plugin      ${PLUGIN} (${pkg.name}@${pkg.version})`)
  console.log(`[build-space] 机制 ${mechs.length} · 功能 ${funcs.length} · 文件（发布面）${files.length} · 进图 ${out.counts.filesInGraph}`)
  console.log(`[build-space] 节点 ${NODES.length} · 边 ${keptEdges.length} ${JSON.stringify(out.views.network.stats.byEdge)}`)
  if (warnings.length) { console.log(`[build-space] warnings ${warnings.length}:`); for (const w of warnings) console.log('  - ' + w) }
  console.log(`[build-space] → ${jsFile}`)
  console.log(`[build-space] → ${jsonFile}`)
}
