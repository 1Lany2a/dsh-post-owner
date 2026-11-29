/**
 * shared.js 三分拆（v1.0 内核解耦 wave3）的自测套件。
 *
 * 权力：只验证「拆分本身」的机械契约——导出集合不丢、宿主胶水真的搬走了、纯函数搬家前后同结论；
 *       不改任何产品模块、不写盘、不建目录、不跑别的套件。
 * 依赖：`node:assert/strict`、`node:fs`（读源码做自检）与三个被拆出来的模块。
 * 可改状态：只在内存里改 `process.env.DSH_DOMAIN_BRIDGE_HOME`（用例 9，结束立刻复原）。
 *
 * 为什么这 9 条是硬需求：
 *   · `lib/core/shared.js` 已改成**转发层**（`export * from` 两个新文件 + 三个宿主胶水）。
 *     `export *` 遇到**同名导出**时会**静默地两个都不导出**——不写死名字清单逐个断言，
 *     这种丢失在仓里表现为"某个工具突然 undefined"，而且可能几周后才炸。用例 1 是唯一的兜底。
 *   · 「宿主胶水真的搬走了」必须可机械验证，否则下次有人往 shared.js 里加一个碰 ctx 的函数，
 *     没人会发现 core 又被污染了。用例 2/3/4/8 就是这条的机械证据。
 *   · 用例 5 用手写期望值（不是拿旧文件比）证明"纯移动、零逻辑改动"。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))

let passed = 0
let failed = 0
const failures = []

function ok(cond, message) {
  assert.ok(cond, message)
}
function eq(actual, expected, message) {
  assert.deepEqual(actual, expected, message)
}
async function kase(id, title, fn) {
  try {
    await fn()
    passed += 1
    console.log(`[PASS] ${id} ${title}`)
  } catch (error) {
    failed += 1
    failures.push({ id, title, message: String(error && error.message ? error.message : error) })
    console.log(`[FAIL] ${id} ${title} — ${error && error.message ? error.message : String(error)}`)
  }
}

/** 读源码（一律 UTF-8；只读，绝不写回）。 */
function src(relative) {
  return fs.readFileSync(path.join(here, '..', relative), 'utf8')
}

/**
 * 一个文件里"**真正会被执行**"的 `ctx` 行数：跳过行首注释（单行注释、块注释的三个起始/结束记号）。
 *
 * 为什么跳过注释：拆分说明的注释里会写"本文件不再有 ctx"这类话，那是元信息，不是代码。
 * 判据必须机械且不会因为注释措辞而误红/误绿——所以只看非注释行。
 */
function ctxCodeLines(text) {
  const hits = []
  const lines = String(text).split(/\r?\n/)
  lines.forEach((line, index) => {
    const trimmed = line.trim()
    if (!trimmed) return
    if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('*/')) return
    if (/\bctx\b/.test(line)) hits.push({ line: index + 1, text: trimmed })
  })
  return hits
}

/* --------------------------------------------------------------- 契约清单 */

/**
 * 拆分**前** `lib/core/shared.js` 的全部导出名（47 个；按任务书 A/B/C 三类分组，与实测一致）。
 *
 * 任务书里写的是 43 个，实测是 47 个——以实测为准，一个都不许少。
 * 这份清单是**写死**的：不许从被测模块反推动态生成，否则 `export *` 丢了名字它也发现不了。
 */
const ALL_EXPORTS = [
  // C 类：常量与纯文本/形状小工具（26）
  'PLUGIN',
  'VERSION',
  'TRACE_ID',
  'TRACE_ID_V040',
  'TRACE_ID_V041',
  'TRACE_ID_V042',
  'TRACE_ID_V061',
  'SCOPE_DOMAIN',
  'SCOPE_SESSION',
  'textOf',
  'shortId',
  'messageOf',
  'dirLabelOf',
  'safeKeyName',
  'isFullSessionId',
  'isSessionIdLike',
  'stateFileFor',
  'stateFileName',
  'inboxFileFor',
  'queueScopeOf',
  'loadIndex',
  'emptyIndex',
  'dutyBookOf',
  'dutyVerdictOf',
  'describe',
  'dutyMap',
  // B 类：配置解析（18）
  'HOME_ENV',
  'INDEX_ENV',
  'DOMAINS_ENV',
  'OWNER_CLI_ENV',
  'SYSTEM_ROOT_ENV',
  'HOME_CONFIG_NAME',
  'HOME_INDEX_NAME',
  'HOME_DOMAINS_NAME',
  'envText',
  'bridgeHome',
  'readHomeConfig',
  'normalizeModelConfig',
  'configuredSystemRoot',
  'resolveRuntime',
  'ownerCliRef',
  'defaultStateDir',
  'stateRoot',
  'stateDirs',
  // A 类：宿主胶水（3）
  // wave8 收口波：这三条宿主转发已从 shared.js 摘掉，不再属于它的导出契约
  // 'liveTopLevel', 'isSessionOnline', 'webOrigin',
]

/** 三块的归属，用于"并集 == 转发层"的机械断言。 */
const TEXT_EXPORTS = ALL_EXPORTS.slice(0, 26)
const CONFIG_EXPORTS = ALL_EXPORTS.slice(26, 44)
// 收口波（wave8）之后，这三条宿主转发已从 shared.js 摘掉 —— 它们住在 adapters/dsh/host-glue.js。
// 清单保留（它仍是"这三个函数的真名"），但**不再计入 shared.js 的导出契约**。
const GLUE_EXPORTS = []
const HOST_GLUE_NAMES = ['liveTopLevel', 'isSessionOnline', 'webOrigin']

const shared = await import('../lib/core/shared.js')
const textMod = await import('../lib/shared/text.js')
const configMod = await import('../lib/shared/config.js')
const glueMod = await import('../lib/adapters/dsh/host-glue.js')

/* --------------------------------------------------------------- 用例 */

// 1. 导出名集合一个都不丢（最重要的一条）
await kase(1, 'shared.js 的导出名集合包含全部纯内核契约名（export * 静默丢导出的兜底）', () => {
  const actual = Object.keys(shared)
  const missing = ALL_EXPORTS.filter((name) => !actual.includes(name))
  eq(missing, [], `这些导出名在转发后消失了：${missing.join(', ')}`)
  // 每个名字还要真的可用（不是 undefined 的占位）
  for (const name of ALL_EXPORTS) {
    ok(shared[name] !== undefined, `导出 ${name} 不能是 undefined`)
  }
  eq(actual.length, ALL_EXPORTS.length, '导出总数必须精确等于 47，多了也说明有人偷偷加了东西')
  eq([...actual].sort(), [...ALL_EXPORTS].sort(), '导出名集合必须与拆分前逐字相等')
  // 转发层的并集口径：**现在只有两块**（text + config）。GLUE_EXPORTS 在收口波之后已清空——
  // 三条宿主转发不在 shared.js 里了，所以它们不该出现在并集等式里。
  const union = [...new Set([...TEXT_EXPORTS, ...CONFIG_EXPORTS, ...GLUE_EXPORTS])]
  eq(union.length, TEXT_EXPORTS.length + CONFIG_EXPORTS.length + GLUE_EXPORTS.length, '三块之间不许有重名（export * 会静默吞掉重名导出）')
  eq([...union].sort(), [...ALL_EXPORTS].sort(), '两块（text + config）导出名并集必须精确等于 shared.js 的导出集合')
  eq(GLUE_EXPORTS.length, 0, 'GLUE_EXPORTS 必须为空（收口波之后 shared.js 不再转发任何宿主函数）')
  // 各模块实际导出集合也要精确对上（防止"清单对、文件里没有"）
  eq(Object.keys(textMod).sort(), [...TEXT_EXPORTS].sort(), 'lib/shared/text.js 的导出集合必须精确等于 C 类清单')
  eq(Object.keys(configMod).sort(), [...CONFIG_EXPORTS].sort(), 'lib/shared/config.js 的导出集合必须精确等于 B 类清单')
})

// 2. shared.js 里没有可执行的 ctx
await kase(2, 'shared.js 里可执行代码的 ctx 行数 === 0，且三条宿主转发已摘掉', () => {
  const hits = ctxCodeLines(src('lib/core/shared.js'))
  eq(hits, [], `shared.js 不允许再出现 ctx，命中：${hits.map((h) => `L${h.line}: ${h.text}`).join(' | ')}`)
  // 它必须真的是转发层（三条转发都在）
  const source = src('lib/core/shared.js')
  ok(source.includes("export * from '../shared/text.js'"), 'shared.js 必须转发 text.js')
  ok(source.includes("export * from '../shared/config.js'"), 'shared.js 必须转发 config.js')
  // wave8 收口波（2026-11-07）：三条宿主转发已从 shared.js 摘掉。判据方向反过来。
  // 只扫**可执行行**：头注释里写"三条宿主转发已移除"是元信息，不是违规。
  const live = source
    .split(/\r?\n/)
    .filter((line) => {
      const s = line.trim()
      if (!s) return false
      if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*') || s.startsWith('*/')) return false
      return true
    })
    .join('\n')
  ok(!live.includes('host-glue'), 'shared.js 的可执行代码里不该再有宿主转发（收口波已摘掉三条）')
  ok(!/liveTopLevel|isSessionOnline|webOrigin/.test(live), 'shared.js 可执行代码里不该再出现那三个宿主函数名')
})

// 3. lib/shared/*.js 零宿主
await kase(3, 'lib/shared/*.js 零宿主：无 ctx、无 @deepseek-ai、无 process.cwd', () => {
  for (const relative of ['lib/shared/text.js', 'lib/shared/config.js']) {
    const source = src(relative)
    const hits = ctxCodeLines(source)
    eq(hits, [], `${relative} 不许出现 ctx，命中：${hits.map((h) => `L${h.line}`).join(', ')}`)
    ok(!source.includes('@deepseek-ai'), `${relative} 不许 import 宿主 SDK（@deepseek-ai）`)
    ok(!source.includes('process.cwd'), `${relative} 不许读 process.cwd（宿主/工作目录相关）`)
  }
  // 允许的 Node 标准库仅限这几个（纯 Node，不是宿主）
  for (const relative of ['lib/shared/text.js', 'lib/shared/config.js']) {
    const specifiers = [...src(relative).matchAll(/^\s*import\s[^'"]*['"]([^'"]+)['"]/gm)].map((m) => m[1])
    for (const specifier of specifiers) {
      ok(
        ['node:fs', 'node:path', 'node:crypto', 'node:os', './text.js', './config.js'].includes(specifier),
        `${relative} 出现了未批准的 import：${specifier}`,
      )
    }
    ok(!/require\s*\(/.test(src(relative)), `${relative} 不许出现 require()`)
  }
})

// 4. host-glue.js（现在只在 adapters/dsh 里）只许三个导出
await kase(4, 'host-glue.js 的导出集合精确等于三个宿主胶水函数（多一个都不许）', () => {
  // 判据改用 HOST_GLUE_NAMES（GLUE_EXPORTS 已清空，语义是"shared.js 有没有转发"，不是"这三个函数叫什么"）
  eq(Object.keys(glueMod).sort(), [...HOST_GLUE_NAMES].sort(), 'host-glue.js 只许导出 liveTopLevel / isSessionOnline / webOrigin')
  // wave5：ctx 在**实现文件**里（core 的转发层里是 0）
  ok(ctxCodeLines(src('lib/adapters/dsh/host-glue.js')).length > 0, '实现文件本来就该有 ctx（它是临时中转站）')
  // wave5（2026-11-06）：host-glue.js 已被搬去 lib/adapters/dsh/，core 里只剩 721 字节转发层。'
  // 所以这里读的是**实现文件**；transitive：core 的转发层必须指向它。
  ok(src('lib/adapters/dsh/host-glue.js').includes('L3 宿主适配层') || src('lib/adapters/dsh/host-glue.js').includes('宿主'), '实现文件必须写明它属于 L3 适配层')
  // wave8：core 的转发层已删，"必须指向 adapters"这条判据不复存在。
})

// 5. 行为等价（10 个代表性纯函数，手写期望值）
await kase(5, '10 个纯函数搬家前后同结论（手写期望值，不依赖旧文件）', () => {
  // ① textOf：只 trim 字符串，其余一律 ''
  eq(shared.textOf('  a '), 'a', 'textOf 必须 trim')
  eq(shared.textOf(null), '', 'textOf(null) 必须是空串')
  eq(shared.textOf(42), '', 'textOf(数字) 必须是空串（不是 "42"）')

  // ② shortId：session- 前缀 + uuid 前 8 位
  eq(shared.shortId('session-0123456789abcdef'), 'sess-01234567', 'shortId 必须取 session- 之后的前 8 位')
  eq(shared.shortId('session-abcdefgh-1111'), 'sess-abcdefgh', 'shortId 只剥前缀不截整串')
  eq(shared.shortId(42), null, 'shortId(非字符串) 必须是 null')

  // ③ isFullSessionId：只认 session-<36 字符 uuid>
  const uuid = '11111111-1111-4111-8111-111111111111'
  eq(uuid.length, 36, '样本 uuid 必须是 36 字符')
  eq(shared.isFullSessionId(`session-${uuid}`), true, 'session-<36 字符 uuid> 必须判 true')
  eq(shared.isFullSessionId('session-abc'), true, '形状判据只要求 session- 后是非空 [0-9a-z-]')
  eq(shared.isFullSessionId('sess-12345678'), false, '短号不是完整会话 id')
  eq(shared.isFullSessionId(''), false, '空串必须判 false')

  // ④ isSessionIdLike：正反两向
  eq(shared.isSessionIdLike('sess-12345678'), true, 'sess- 开头必须判 true')
  eq(shared.isSessionIdLike(`session-${uuid}`), true, 'session- 开头必须判 true')
  eq(shared.isSessionIdLike('misas:asr'), false, '岗位键必须判 false')
  eq(shared.isSessionIdLike(''), false, '空串必须判 false')

  // ⑤ safeKeyName：文件名里不许有冒号/斜杠，且形状 k-<flat>-<8 位 sha1>
  const safe = shared.safeKeyName('a:b/c')
  ok(!safe.includes(':') && !safe.includes('/'), `safeKeyName 不许留冒号或斜杠，实际 ${safe}`)
  ok(/^k-[a-z0-9_.-]+-[0-9a-f]{8}$/.test(safe), `safeKeyName 形状必须是 k-<flat>-<8 位 sha1>，实际 ${safe}`)
  eq(shared.safeKeyName('a:b/c'), shared.safeKeyName('a:b/c'), '同一输入必须稳定同值（可做文件名）')
  ok(shared.safeKeyName('a:b/c') !== shared.safeKeyName('a:b:d'), '不同 key 的哈希后缀必须不同（不许静默撞名）')
  ok(/^k-domain-[0-9a-f]{8}$/.test(shared.safeKeyName('')), '空 key 必须落 k-domain-<hash>')

  // ⑥ stateFileName：domain 级不带 scope 前缀，其余带
  const domainName = shared.stateFileName('misas:asr')
  ok(domainName.startsWith('k-'), 'domain 级文件名必须沿用 k-<flat>-<sha1>（历史文件不能因升级失联）')
  eq(domainName, shared.stateFileName('misas:asr', 'domain'), '缺省 scope 就是 domain')
  eq(shared.stateFileName('misas:asr', 'session'), `session-${domainName}`, 'session scope 必须加 session- 前缀')
  ok(shared.stateFileName('misas:asr', 'session') !== domainName, '同一个 key 在两个 scope 下不许同名（结构上不互相覆盖）')

  // ⑦ queueScopeOf：按键形状单向可判
  eq(shared.queueScopeOf('session-abc'), 'session', 'session- 开头必须是 session scope')
  eq(shared.queueScopeOf('SESSION-ABC'), 'session', '大写也必须认（先 lowercase）')
  eq(shared.queueScopeOf('misas:asr'), 'domain', '岗位键必须是 domain scope')
  eq(shared.queueScopeOf(''), 'domain', '空键落 domain（保留键 * 同理）')

  // ⑧ inboxFileFor / stateFileFor：目录与后缀形状
  const inbox = shared.inboxFileFor('/tmp/st', 'misas:asr')
  ok(inbox.endsWith('.jsonl'), `inbox 文件必须以 .jsonl 结尾，实际 ${inbox}`)
  ok(inbox.includes('inbox'), `inbox 文件必须落在 inbox 目录，实际 ${inbox}`)
  eq(path.basename(inbox), shared.stateFileName('misas:asr', 'domain') + '.jsonl', 'inbox 文件名必须与 stateFileName 同口径')
  const stateFile = shared.stateFileFor('/tmp/st', 'misas:asr')
  ok(stateFile.endsWith('.json'), `状态文件必须以 .json 结尾，实际 ${stateFile}`)
  ok(stateFile.includes('domains'), `状态文件必须落在 domains 目录，实际 ${stateFile}`)
  eq(path.basename(stateFile), domainName + '.json', '状态文件名必须与 stateFileName 同口径')

  // ⑨ emptyIndex：三个键恒定存在（结果可无损 JSON 化）
  const empty = shared.emptyIndex()
  eq(Object.keys(empty), ['generatedAt', 'bySession', 'error'], 'emptyIndex 的键与顺序是契约')
  eq(empty.generatedAt, null, 'generatedAt 必须是 null')
  ok(empty.bySession instanceof Map, 'bySession 必须是 Map')
  eq(empty.bySession.size, 0, 'bySession 必须为空')
  eq(empty.error, null, 'error 必须是 null')
  const missing = shared.loadIndex(path.join(here, 'no-such-index-file.json'))
  eq(missing.generatedAt, null, '索引缺失时 generatedAt 必须是 null')
  eq(missing.bySession.size, 0, '索引缺失时 bySession 必须为空 Map')
  ok(typeof missing.error === 'string' && missing.error.length > 0, '索引缺失必须如实回报 error（不抛）')

  // ⑩ dutyVerdictOf / dutyBookOf：空表与 system 层的差异
  const idle = shared.dutyVerdictOf([])
  eq(idle.onDuty, false, '空在任表必须判 onDuty:false')
  eq(idle.dutyDomainKey, null, '空表没有岗位键')
  eq(idle.dutyMatches, [], '空表没有命中')
  eq(idle.dutyConflict, false, '空表不许报冲突')
  const busy = shared.dutyVerdictOf([{ layer: 'system', key: 'misas:system', domain: 'system', sessionId: 'session-x' }])
  eq(busy.onDuty, true, 'system 层在任必须判 onDuty:true')
  eq(busy.dutyDomainKey, 'misas:system', '岗位键必须取第一条')
  eq(busy.dutyLayer, 'system', 'layer 必须是 system')
  eq(busy.dutyMatches.length, 1, '只命中一条')
  eq(busy.dutyMatches[0].book, 'registrations', 'system 层没有 book 标签时必须反推为 registrations')
  eq(shared.dutyBookOf({ layer: 'project' }), 'registrations', 'project 层反推 registrations')
  eq(shared.dutyBookOf({ layer: 'domain' }), 'owners', 'domain 层反推 owners')
  eq(shared.dutyBookOf({ book: 'OWNERS', layer: 'system' }), 'owners', '显式 book 标签优先于 layer')
  eq(idle.dutyDomain, null, '空表 dutyDomain 必须是 null')
  ok(busy.dutyDomain !== idle.dutyDomain, '空表与 system 表的结论必须不同（这条验证的是"判定真的在算"）')
  eq(shared.dutyVerdictOf(null).onDuty, false, 'dutyVerdictOf(null) 也不许抛')

  // ⑪ 常量：包名/版本/scope/环境变量键
  eq(shared.PLUGIN, 'dsh-domain-bridge', 'PLUGIN 是数据目录名与路由前缀，1.0 故意留在旧值')
  const pkg = JSON.parse(fs.readFileSync(path.join(here, '..', 'package.json'), 'utf8'))
  eq(shared.VERSION, pkg.version, 'VERSION 必须与 package.json 同步')
  eq(shared.SCOPE_DOMAIN, 'domain', 'SCOPE_DOMAIN 字面量是契约')
  eq(shared.SCOPE_SESSION, 'session', 'SCOPE_SESSION 字面量是契约')
  eq(shared.HOME_ENV, 'DSH_DOMAIN_BRIDGE_HOME', 'HOME_ENV 是配置契约')
})

// 6. messageOf 永不抛
await kase(6, 'messageOf 对 null / undefined / 42 / 对象全不抛且返回字符串', () => {
  const samples = [null, undefined, 42, { message: 'x' }, new Error('boom'), '', { message: undefined }]
  for (const sample of samples) {
    let out
    try {
      out = shared.messageOf(sample)
    } catch (error) {
      throw new Error(`messageOf(${JSON.stringify(sample)}) 抛错了：${error && error.message}`)
    }
    ok(typeof out === 'string', `messageOf(${JSON.stringify(sample)}) 必须返回字符串，实际 ${typeof out}`)
  }
  eq(shared.messageOf({ message: 'x' }), 'x', '有 message 时优先取 message')
  eq(shared.messageOf(42), '42', '无 message 时 String() 化')
  eq(shared.messageOf(new Error('boom')), 'boom', 'Error 取 message')
})

// 7. dirLabelOf 永远剥掉末尾分隔符
await kase(7, "dirLabelOf 永远剥掉末尾分隔符：'D:/a/b/' -> 'b'", () => {
  eq(shared.dirLabelOf('D:/a/b/'), 'b', '末尾正斜杠必须剥掉')
  eq(shared.dirLabelOf('D:\\a\\b\\'), 'b', '末尾反斜杠也必须剥掉')
  eq(shared.dirLabelOf('D:\\a\\b\\\\'), 'b', '多个末尾分隔符也必须全部剥掉')
  eq(shared.dirLabelOf('D:/a/b/'.replace(/\/+$/, '')), 'b', '本来就没分隔符时同样取最后一段')
  eq(shared.dirLabelOf(''), '', '空串不许抛，回空串')
  eq(shared.dirLabelOf(null), '', 'null 不许抛，回空串')
  eq(shared.dirLabelOf('/'), '', '只有分隔符时回空串（不许回 "/"）')
})

// 8. process.env 只在 config.js
await kase(8, 'process.env 只出现在 lib/shared/config.js（text.js / host-glue.js 里 0 处）', () => {
  const counts = {
    'lib/shared/config.js': (src('lib/shared/config.js').match(/process\.env/g) || []).length,
    'lib/shared/text.js': (src('lib/shared/text.js').match(/process\.env/g) || []).length,
    'lib/adapters/dsh/host-glue.js': (src('lib/adapters/dsh/host-glue.js').match(/process\.env/g) || []).length,
    'lib/core/shared.js': (src('lib/core/shared.js').match(/process\.env/g) || []).length,
  }
  ok(counts['lib/shared/config.js'] > 0, 'config.js 必须读 process.env（那是配置解析的本职）')
  eq(counts['lib/shared/text.js'], 0, 'text.js 不许读环境变量')
  eq(counts['lib/adapters/dsh/host-glue.js'], 0, 'host-glue.js 不许读环境变量')
  eq(counts['lib/core/shared.js'], 0, '转发层不许读环境变量')
})

// 9. bridgeHome() 行为不变
await kase(9, "bridgeHome() 尊重 DSH_DOMAIN_BRIDGE_HOME（测完复原）", () => {
  const KEY = 'DSH_DOMAIN_BRIDGE_HOME'
  const previous = process.env[KEY]
  try {
    process.env[KEY] = 'D:/probe/home'
    eq(shared.bridgeHome(), 'D:/probe/home', '环境变量必须优先于 <homedir>/.dsh/<plugin>')
    // 顺带钉住下游：stateRoot 缺省值跟着 home 走
    eq(shared.defaultStateDir(), path.join('D:/probe/home', 'state'), 'defaultStateDir 必须是 <home>/state')
    eq(shared.stateRoot(''), shared.defaultStateDir(), 'stateRoot 缺省必须回落到 defaultStateDir')
    eq(shared.stateRoot('  '), shared.defaultStateDir(), 'stateRoot 的空白必须当未配置')
    eq(shared.stateRoot('/given/state'), '/given/state', '显式 stateDir 必须赢过缺省')
    const runtime = shared.resolveRuntime({})
    eq(runtime.home, 'D:/probe/home', 'resolveRuntime.home 必须取同一个 home')
    eq(runtime.indexFileSource, 'default', '没有部署配置/文件/环境变量时必须回 default 来源')
    eq(shared.configuredSystemRoot({}).source, 'unset', '三处都没有体系根时必须如实回 unset（绝不猜盘符）')
    process.env[KEY] = 'D:/probe/home/'
    eq(shared.bridgeHome(), 'D:/probe/home/', '末尾分隔符原样保留（textOf 只 trim 空白）')
  } finally {
    if (previous === undefined) delete process.env[KEY]
    else process.env[KEY] = previous
  }
})

// 10. 两个新文件之间的循环 import 必须两种加载顺序都成立
await kase(10, 'text.js <-> config.js 的循环 import 两种顺序都可用（子进程各验一次）', () => {
  // 这两个文件互相要对方的一个函数（text 要 stateDirs 拼目录，config 要 textOf 与 PLUGIN）。
  // ESM 允许这种环，但**只允许**「引用只出现在函数体里」——一旦有人在模块顶层调用对方，
  // 两种加载顺序里必有一种炸成 TDZ/undefined。这条用例就是那个前提的守门人。
  const root = path.join(here, '..')
  const runs = [
    {
      name: 'text 先 / config 后',
      code: [
        "const t = await import('./lib/shared/text.js')",
        "const c = await import('./lib/shared/config.js')",
        "console.log(t.stateFileFor('/tmp/s', 'a:b').length > 0 && typeof c.bridgeHome() === 'string' ? 'OK' : 'BAD')",
      ].join('\n'),
    },
    {
      name: 'config 先 / text 后',
      code: [
        "const c = await import('./lib/shared/config.js')",
        "const t = await import('./lib/shared/text.js')",
        "console.log(typeof c.bridgeHome() === 'string' && t.stateFileFor('/tmp/s', 'a:b').length > 0 ? 'OK' : 'BAD')",
      ].join('\n'),
    },
  ]
  for (const run of runs) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', run.code], { cwd: root, encoding: 'utf8' })
    eq(out.trim().split(/\r?\n/).pop(), 'OK', `${run.name} 顺序下两个模块都必须是可用的（循环 import 不许炸）`)
  }
})

/* --------------------------------------------------------------- 收尾 */

console.log(`[shared-split] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed > 0) {
  for (const failure of failures) console.log(`  - #${failure.id} ${failure.title} — ${failure.message}`)
}
process.exit(failed ? 1 : 0)
