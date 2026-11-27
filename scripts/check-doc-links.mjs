#!/usr/bin/env node
/**
 * check-doc-links — 仓库内文档链接体检。
 *
 * 为什么要有它：2026-11-27 一天之内，两次「批量改文档」把链接改坏过一次、又差点误伤全部内部链接：
 *   · 第一次：把指向仓库外的证据链接保留了，读者点开必空；
 *   · 第二次：脚本里用正斜杠的 ROOT 与 Windows 的 path.resolve 结果比较，**所有内部链接**被误判成仓库外。
 * 两次都不是"不会写脚本"，而是"改完没人查"。所以做成一条能跑的检查：命中即非零退出。
 *
 * 判定（两条，别放宽）：
 *   1. 相对链接解析后必须落在仓库内 —— 落在仓库外的一律算错（读者拿不到）。
 *      确实要指本机留档的，写成文字「（本机留档）」，不要留链接。
 *   2. 落在仓库内的相对链接，目标文件必须存在。
 *
 * 用法：node scripts/check-doc-links.mjs
 * 退出码：0 全部可解析；1 有问题；2 用法错误。
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SCAN_DIRS = ['docs', 'plugins', 'README.md', 'SECURITY.md']
const EXTS = new Set(['.md', '.html', '.js'])

function collect(target, out) {
  const abs = path.join(ROOT, target)
  if (!fs.existsSync(abs)) return
  const st = fs.statSync(abs)
  if (st.isDirectory()) {
    for (const name of fs.readdirSync(abs)) {
      if (name === '.git' || name === 'node_modules') continue
      collect(path.join(target, name), out)
    }
    return
  }
  if (EXTS.has(path.extname(abs).toLowerCase())) out.push(abs)
}

/** 只查 markdown 风格链接，避免把 JS 里的正则/字符串误判成链接。 */
function linksIn(file, text) {
  if (!/\.md$/i.test(file)) return []
  return [...text.matchAll(/\[([^\]]*)\]\(([^)\s]+)\)/g)].map((m) => ({ label: m[1], target: m[2] }))
}

const files = []
for (const dir of SCAN_DIRS) collect(dir, files)

const problems = []
let checked = 0
for (const file of files) {
  const text = fs.readFileSync(file, 'utf8')
  for (const { label, target } of linksIn(file, text)) {
    if (/^(https?:|mailto:|#|<)/.test(target)) continue
    const clean = target.split('#')[0]
    if (!clean) continue
    checked += 1
    const resolved = path.resolve(path.dirname(file), clean)
    const rel = path.relative(ROOT, file).replace(/\\/g, '/')
    if (!(resolved === ROOT || resolved.startsWith(ROOT + path.sep))) {
      problems.push({ rel, target, why: '指向仓库外（读者拿不到）' })
      continue
    }
    if (!fs.existsSync(resolved)) {
      problems.push({ rel, target, why: `目标不存在：${path.relative(ROOT, resolved).replace(/\\/g, '/')}` })
    }
  }
}

if (!problems.length) {
  console.log(`check-doc-links：检查 ${checked} 条相对链接，全部可解析。`)
  process.exitCode = 0
} else {
  console.log(`check-doc-links：检查 ${checked} 条，发现 ${problems.length} 条问题：`)
  for (const p of problems.slice(0, 50)) console.log(`  ${p.rel} -> ${p.target}\n      ${p.why}`)
  if (problems.length > 50) console.log(`  …还有 ${problems.length - 50} 条`)
  console.log('\n修法：仓库外证据改成文字「（本机留档）」；仓库内路径改成正确相对路径。不要放宽本脚本。')
  process.exitCode = 1
}
