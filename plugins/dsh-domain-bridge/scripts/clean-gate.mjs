#!/usr/bin/env node
/**
 * clean-gate — 发布面「干净门禁」：**要发出去的每个文件**都不许带本机痕迹。
 *
 * 为什么要有它：这个包是从一台真实机器上长出来的，注释里、CHANGELOG 里、示例命令里
 * 攒了一堆 `D:\...`、`C:\Users\<某个人>\...`、本机目录名。别人 `npm install` 之后，
 * 这些路径既没用（他机器上不存在），又等于把出题人的机器结构一并发了出去。
 * 靠人肉检查一定会漏 —— 所以做成一条能跑的门禁：命中即非零退出。
 *
 * 口径（三条，别自己改口径来「过门禁」）：
 *   1. 扫描集合 = 真正会被发布的文件（`package.json` 的 `files` 白名单 + npm 必带文件），
 *      **不是**整个库库。开发文档、projectlog、docs 允许留本机路径。
 *   2. 命中就 `exit 1`，并逐条打印 `文件:行号 [规则] 原文`。
 *   3. 禁止用「正则放宽」「加白名单」来消红；要么改文件，要么这条规则不成立（改规则要写原因）。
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
    // 只列真正属于「这台机器」的目录名；库库名（dsh-domain-role）是公开身份，不算痕迹。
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
function publishFiles(root) {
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
    if (!bucket.length && before === set.size) {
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
  const unknown = argv.filter((a) => !['--json', '--list'].includes(a))
  if (unknown.length) {
    process.stderr.write(`不认识的参数：${unknown.join(' ')}\n用法：node scripts/clean-gate.mjs [--json] [--list]\n`)
    process.exitCode = 2
    return
  }

  const files = publishFiles(ROOT)
  if (listOnly) {
    process.stdout.write(files.join('\n') + '\n')
    return
  }

  const hits = files.flatMap((rel) => scanFile(ROOT, rel))
  if (asJson) {
    process.stdout.write(`${JSON.stringify({ ok: hits.length === 0, scanned: files.length, files, hits }, null, 2)}\n`)
    process.exitCode = hits.length ? 1 : 0
    return
  }

  process.stdout.write(`clean-gate：扫描 ${files.length} 个发布面文件，规则 ${RULES.length} 条\n`)
  if (!hits.length) {
    process.stdout.write('✅ 零命中：发布包里没有任何本机路径/凭据痕迹。\n')
    return
  }
  process.stdout.write(`❌ 命中 ${hits.length} 处：\n`)
  for (const h of hits) {
    process.stdout.write(`  ${h.file}:${h.line}  [${h.rule}] ${h.why}\n      ${h.text}\n`)
  }
  process.stdout.write('\n修法：把本机路径换成占位符（<home> / <system-root> / <package-dir>）或相对路径；\n')
  process.stdout.write('     不要靠放宽规则或加白名单消红。\n')
  process.exitCode = 1
}

main()
