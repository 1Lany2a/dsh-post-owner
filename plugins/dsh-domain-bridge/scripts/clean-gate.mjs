#!/usr/bin/env node
/**
 * clean-gate — 发布面「干净门禁」：**要发出去的每个文件**都不许带本机痕迹。
 *
 * 为什么要有它：这个包是从一台真实机器上长出来的，注释里、CHANGELOG 里、示例命令里
 * 攒了一堆 `D:\...`、`C:\Users\<某个人>\...`、本机目录名。别人 `npm install` 之后，
 * 这些路径既没用（他机器上不存在），又等于把出题人的机器结构一并发了出去。
 * 靠人肉检查一定会漏 —— 所以做成一条能跑的门禁：命中即非零退出。
 *
 * 口径（四条，别自己改口径来「过门禁」）：
 *   1. 扫描集合 = 真正会被发布的文件（`package.json` 的 `files` 白名单 + npm 必带文件），
 *      **不是**整个仓库。开发文档、projectlog、docs 允许留本机路径。
 *   2. 命中就 `exit 1`，并逐条打印 `文件:行号 [规则] 原文`。
 *   3. 禁止用「正则放宽」「加白名单」来消红；要么改文件，要么这条规则不成立（改规则要写原因）。
 *   4. **「扫过」不等于「验过」**：痕迹规则只看内容，管不了文件结构是否还成立。
 *      所以另有 `STRUCTURAL` 一组：包入口/exports/bin/scripts 指向的文件必须存在、
 *      `files` 白名单条目必须存在、LICENSE 正文必须完整。
 *      来历：2026-11-26 一次批量改名把 `package.json` 的 `main` 改成了不存在的
 *      `lib/bridie.js`，痕迹规则报「✅ 零命中」，包却装不上（探针报告 EGP-01/EGP-03）。
 *
 * 用法：
 *   node scripts/clean-gate.mjs            # 人类可读
 *   node scripts/clean-gate.mjs --json     # 机器可读（CI / 脚本用）
 *   node scripts/clean-gate.mjs --list     # 只列出会扫描哪些文件
 *
 * 退出码：0 干净；1 有命中；2 用法/环境错误。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(here, '..')

/** 永不进发布包的目录（就算 files 白名单手滑写进来也不扫——它们本来就不该被发布）。 */
const NEVER_PUBLISH_DIRS = new Set(['node_modules', 'state', 'projectlog', 'docs', 'test', 'scripts', '.git'])

/** 只扫文本；二进制一律跳过（不假装能判断二进制里有没有路径）。 */
const TEXT_EXT = new Set([
  '.js', '.mjs', '.cjs', '.json', '.yml', '.yaml', '.md', '.txt', '.css', '.html', '.svg', '.ts', '.sh', '.ps1',
])

/**
 * 规则表。`id` 出现在输出里，便于在文档里引用。
 * 注意：这里的正则**本身**会含盘符字样，所以 `scripts/` 不入发布集合（见 NEVER_PUBLISH_DIRS）。
 */
const RULES = [
  {
    id: 'abs-win-path',
    why: 'Windows 绝对路径（换台机器就不存在）',
    re: /\b[A-Za-z]:[\\/][^\s"'`)]*/g,
  },
  {
    id: 'abs-posix-home',
    why: 'POSIX 家目录绝对路径',
    re: /\/(?:Users|home)\/[A-Za-z0-9._-]+/g,
  },
  {
    id: 'local-dir-name',
    why: '出题人本机的目录名',
    // 只列真正属于「这台机器」的目录名；仓库名（dsh-post-owner）是公开身份，不算痕迹。
    re: /\b(?:xiangmu|rubbishbin|dsh-data|dshdesktop)\b/gi,
  },
  {
    id: 'generated-dir',
    why: '本机生成物目录（不是包的一部分）',
    re: /\bdsh[\\/]Generated\b/gi,
  },
  {
    id: 'local-port',
    why: '本机固定端口（别人机器上不一定有）',
    re: /:11395\b/g,
  },
  {
    id: 'secret-like',
    why: '看起来像凭据的字面量（凭据一律不许进代码）',
    re: /\b(?:sk-[A-Za-z0-9]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16})\b/g,
  },
]

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'))
}

/**
 * 结构规则（与痕迹规则互补）：验证**包还能不能用**，而不是"内容干不干净"。
 * 每条都要能指出：哪个文件、第几行、哪个字面值坏了。
 */
const STRUCTURAL_RULES = [
  { id: 'pkg-parse', why: 'package.json 不是合法 JSON（npm 全部命令失效）' },
  { id: 'pkg-entry-missing', why: 'package.json 的 main 指向不存在的文件（装上也 import 不到）' },
  { id: 'pkg-exports-missing', why: 'package.json 的 exports 指向不存在的文件' },
  { id: 'pkg-bin-missing', why: 'package.json 的 bin 指向不存在的文件（装了没有命令）' },
  { id: 'script-target-missing', why: 'npm script 指向不存在的文件（一跑就崩）' },
  { id: 'files-entry-missing', why: 'files 白名单里的条目在磁盘上不存在（发出去的包缺东西）' },
  { id: 'license-broken', why: 'LICENSE 正文缺少标准 MIT 语句（多半被批量替换损坏）' },
]

/** 在文本里找某个字面值所在行号（找不到返回 0，表示"整文件级"）。 */
function lineOf(text, needle) {
  const idx = text.indexOf(needle)
  if (idx < 0) return 0
  return text.slice(0, idx).split('\n').length
}

/**
 * 结构校验：不读规则表，直接按"这件事能不能用"来断言。
 * 这一组的存在理由写在文件头口径第 4 条——痕迹规则会给出虚假的通过信号。
 */
const GENERATED_SPACE_FILES = new Set(['space/space.data.js', 'space/space.json'])

function structuralHits(root, release) {
  const hits = []
  const add = (file, line, ruleId, why, match) => hits.push({ file, line, rule: ruleId, why, match, text: '' })
  const pkgPath = path.join(root, 'package.json')
  const exists = (rel) => {
    try {
      return fs.existsSync(path.join(root, String(rel)))
    } catch {
      return false
    }
  }

  let text = ''
  let pkg = null
  try {
    text = fs.readFileSync(pkgPath, 'utf8')
    pkg = JSON.parse(text)
  } catch (err) {
    add('package.json', 0, 'pkg-parse', STRUCTURAL_RULES[0].why, String(err && err.message).slice(0, 160))
    return hits
  }

  if (typeof pkg.main === 'string' && pkg.main && !exists(pkg.main)) {
    add('package.json', lineOf(text, pkg.main), 'pkg-entry-missing', STRUCTURAL_RULES[1].why, pkg.main)
  }

  const walkExports = (value, trail) => {
    if (typeof value === 'string') {
      if (value.startsWith('./') && !exists(value)) {
        add('package.json', lineOf(text, value), 'pkg-exports-missing', `${STRUCTURAL_RULES[2].why}：${trail}`, value)
      }
      return
    }
    if (value && typeof value === 'object') {
      for (const [key, sub] of Object.entries(value)) walkExports(sub, `${trail}.${key}`)
    }
  }
  if (pkg.exports) walkExports(pkg.exports, 'exports')

  if (typeof pkg.bin === 'string') {
    if (!exists(pkg.bin)) add('package.json', lineOf(text, pkg.bin), 'pkg-bin-missing', STRUCTURAL_RULES[3].why, pkg.bin)
  } else if (pkg.bin && typeof pkg.bin === 'object') {
    for (const [name, target] of Object.entries(pkg.bin)) {
      if (!exists(target)) add('package.json', lineOf(text, String(target)), 'pkg-bin-missing', `${STRUCTURAL_RULES[3].why}：${name}`, String(target))
    }
  }

  for (const [name, raw] of Object.entries(pkg.scripts || {})) {
    const cmd = String(raw)
    for (const m of cmd.matchAll(/\bnode\s+(?:--?[\w-]+\s+)*([^\s"'`]+\.(?:mjs|cjs|js))/g)) {
      const target = m[1]
      if (target.startsWith('-') || exists(target)) continue
      add('package.json', lineOf(text, cmd), 'script-target-missing', `${STRUCTURAL_RULES[4].why}：npm run ${name}`, target)
    }
  }

  for (const entry of Array.isArray(pkg.files) ? pkg.files : []) {
    const raw = String(entry)
    const clean = raw.replace(/^!/, '')
    if (clean.includes('*')) continue
    if (!exists(clean) && (release || !GENERATED_SPACE_FILES.has(clean))) {
      add('package.json', lineOf(text, raw), 'files-entry-missing', STRUCTURAL_RULES[5].why, raw)
    }
  }
  if (release) {
    for (const asset of GENERATED_SPACE_FILES) {
      if (!pkg.files?.includes(asset)) add('package.json', 0, 'files-entry-missing', '发布白名单缺少生成的工作台资源', asset)
    }
  }

  for (const name of ['LICENSE', 'LICENCE', 'LICENSE.md']) {
    const abs = path.join(root, name)
    if (!fs.existsSync(abs)) continue
    const body = fs.readFileSync(abs, 'utf8')
    const missing = ['Permission is hereby granted', 'THE SOFTWARE IS PROVIDED'].filter((needle) => !body.includes(needle))
    if (missing.length) add(name, 0, 'license-broken', `${STRUCTURAL_RULES[6].why}：缺 ${missing.join(' / ')}`, '')
  }

  return hits
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory()
  } catch {
    return false
  }
}

/** 把 `files` 白名单展开成真实文件列表（目录递归；跳过 NEVER_PUBLISH_DIRS）。 */
function expandEntry(root, entry, out) {
  const abs = path.join(root, entry)
  if (isDir(abs)) {
    const rel = path.relative(root, abs)
    const top = rel.split(path.sep)[0]
    if (NEVER_PUBLISH_DIRS.has(top)) return
    for (const name of fs.readdirSync(abs)) expandEntry(root, path.join(rel, name), out)
    return
  }
  try {
    if (!fs.statSync(abs).isFile()) return
  } catch {
    return
  }
  out.push(path.relative(root, abs))
}

/**
 * npm 一定有、`files` 管不到的那几个；加上 `files` 白名单本身。
 * （`files` 里写了但不存在的条目直接跳过——npm 也是这个行为，但我们会提示。）
 *
 * `!` 开头的条目是**排除**项（npm 语义）：先按白名单展开、再把命中的路径剔掉。
 * 例：`"lib/"` + `"!lib/client.js"` ⇒ client.js 不进包、也就不该被扫。
 */
function publishFiles(root, release) {
  const pkg = readJson(path.join(root, 'package.json'))
  const set = new Set(['package.json'])
  for (const name of ['README.md', 'LICENSE', 'LICENCE', 'CHANGELOG.md']) {
    if (fs.existsSync(path.join(root, name))) set.add(name)
  }
  const excludes = []
  for (const entry of Array.isArray(pkg.files) ? pkg.files : []) {
    const pattern = String(entry)
    if (pattern.startsWith('!')) {
      excludes.push(pattern.slice(1).replace(/\\/g, '/'))
      continue
    }
    const before = set.size
    const bucket = []
    expandEntry(root, entry, bucket)
    if (!bucket.length && before === set.size && (release || !GENERATED_SPACE_FILES.has(pattern))) {
      process.stderr.write(`提示：files 里的 "${entry}" 在磁盘上找不到对应文件/目录（npm 也会跳过）。\n`)
    }
    for (const f of bucket) set.add(f)
  }
  const excludedOf = (rel) => {
    const norm = rel.replace(/\\/g, '/')
    return excludes.some((pattern) => norm === pattern || norm.startsWith(pattern.endsWith('/') ? pattern : `${pattern}/`))
  }
  return [...set].filter((rel) => !excludedOf(rel)).sort()
}

function scanFile(root, rel) {
  const ext = path.extname(rel).toLowerCase()
  if (!TEXT_EXT.has(ext)) return []
  let text
  try {
    text = fs.readFileSync(path.join(root, rel), 'utf8')
  } catch {
    return []
  }
  if (text.includes('\u0000')) return []
  const hits = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    for (const rule of RULES) {
      rule.re.lastIndex = 0
      const m = rule.re.exec(line)
      if (!m) continue
      hits.push({ file: rel, line: i + 1, rule: rule.id, why: rule.why, match: m[0], text: line.trim().slice(0, 200) })
    }
  }
  return hits
}

function main() {
  const argv = process.argv.slice(2)
  const asJson = argv.includes('--json')
  const listOnly = argv.includes('--list')
  const release = argv.includes('--release')
  const unknown = argv.filter((a) => !['--json', '--list', '--release'].includes(a))
  if (unknown.length) {
    process.stderr.write(`不认识的参数：${unknown.join(' ')}\n用法：node scripts/clean-gate.mjs [--json] [--list] [--release]\n`)
    process.exitCode = 2
    return
  }

  const files = publishFiles(ROOT, release)
  if (listOnly) {
    process.stdout.write(files.join('\n') + '\n')
    return
  }

  const traceHits = files.flatMap((rel) => scanFile(ROOT, rel))
  const structHits = structuralHits(ROOT, release)
  const hits = [...traceHits, ...structHits]
  if (asJson) {
    process.stdout.write(`${JSON.stringify({
      ok: hits.length === 0,
      scanned: files.length,
      traceRules: RULES.length,
      structuralRules: STRUCTURAL_RULES.length,
      files,
      hits,
    }, null, 2)}\n`)
    process.exitCode = hits.length ? 1 : 0
    return
  }

  process.stdout.write(`clean-gate：扫描 ${files.length} 个发布面文件，痕迹规则 ${RULES.length} 条 + 结构规则 ${STRUCTURAL_RULES.length} 条\n`)
  if (!hits.length) {
    process.stdout.write('✅ 零命中：既没有本机路径/凭据痕迹，入口、脚本与许可证结构也成立。\n')
    return
  }
  process.stdout.write(`❌ 命中 ${hits.length} 处：\n`)
  for (const h of hits) {
    process.stdout.write(`  ${h.file}${h.line ? `:${h.line}` : ''}  [${h.rule}] ${h.why}\n      ${h.match || h.text}\n`)
  }
  process.stdout.write('\n修法：痕迹命中 → 换成占位符或相对路径；结构命中 → 把指向改回真实文件。\n')
  process.stdout.write('     不要靠放宽规则或加白名单消红。\n')
  process.exitCode = 1
}

main()
