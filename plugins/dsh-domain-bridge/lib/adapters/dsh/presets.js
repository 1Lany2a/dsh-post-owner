/**
 * 宿主 agent 预设清单（**只读、永不抛**）。
 *
 * 为什么需要这个文件：`/handoff` 的逐项设置原本把「模式」写死成 standard / cordis 两个，
 * 用户指出「应该还能选宿主里的其他 agent 预设（比如 PTC 等）」。写死一份清单就是
 * 「两个真值」的另一种形态——宿主加了预设，菜单不知道。
 *
 * 预设实际住在两处（2026-11-11 本机实测）：
 *   ① 内置：`<home>/profiles/node_modules/@deepseek-ai/dsh-agent-presets/presets/<id>/preset.yml`
 *      实测 4 个：standard / cordis / ptc / minimal
 *   ② 用户添加：`<home>/.agent-presets/<id>/preset.yml`
 *      实测 6 个：anchored-standard / data-agent / learning-mode / liangshen / local-lite / vision
 * 两处同构：**目录名＝id**，`preset.yml` 里有 `name` / `description`。
 *
 * 路径全部运行期解析（`DSH_HOME` → `os.homedir()/.dsh`），**不硬编码任何盘符**。
 * 一个都扫不到时退回「已知内置 id」并标 `scanned:false` —— 宁可给出可选项，
 * 也不要让菜单因为环境差异变成空的；但**如实标注**这是兜底而不是实测。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/** 内置预设的兜底名单（只在目录扫不到时使用；扫到了就以目录为准）。 */
const BUILTIN_FALLBACK = [
  { id: 'standard', name: '标准', description: '内置：常规编码/运维能力' },
  { id: 'cordis', name: '创造（cordis）', description: '内置：Cordis 创造模式，能力更强' },
  { id: 'ptc', name: 'PTC', description: '内置：程序化工具调用（Programmatic Tool Calling）' },
  { id: 'minimal', name: '极简', description: '内置：最小工具面' },
]

function dshHome() {
  const fromEnv = String(process.env.DSH_HOME || '').trim()
  if (fromEnv) return fromEnv
  try {
    return path.join(os.homedir(), '.dsh')
  } catch {
    return null
  }
}

/** 从 `preset.yml` 里取 `name` / `description`（只认两行标量，不引 YAML 依赖）。 */
function readPresetMeta(dir) {
  let text
  try {
    text = fs.readFileSync(path.join(dir, 'preset.yml'), 'utf8')
  } catch {
    return null
  }
  const pick = (key) => {
    try {
      const hit = new RegExp(`^${key}:\\s*(.*)$`, 'm').exec(text)
      if (!hit) return ''
      return String(hit[1] || '').trim().replace(/^["']|["']$/g, '')
    } catch {
      return ''
    }
  }
  return { name: pick('name'), description: pick('description') }
}

function scan(base, source) {
  const out = []
  let entries
  try {
    entries = fs.readdirSync(base, { withFileTypes: true })
  } catch {
    return out
  }
  for (const entry of entries) {
    if (!entry || !entry.isDirectory || !entry.isDirectory()) continue
    const dir = path.join(base, entry.name)
    const meta = readPresetMeta(dir)
    if (!meta) continue
    out.push({
      id: entry.name,
      name: meta.name || entry.name,
      description: meta.description || '',
      source,
    })
  }
  return out
}

/**
 * 列出宿主可用预设。
 *
 * @returns {{ok:boolean, items:Array<{id,name,description,source}>, scanned:boolean, bases:string[], note:string|null}}
 *   `scanned:false` ⇒ 两个目录都没扫到，`items` 是兜底内置名单。
 */
export function listAgentPresets() {
  const out = { ok: true, items: [], scanned: false, bases: [], note: null }
  const home = dshHome()
  if (!home) {
    out.items = BUILTIN_FALLBACK.map((row) => ({ ...row, source: 'fallback' }))
    out.note = '拿不到 DSH 主目录 ⇒ 用已知内置预设兜底（未实测）'
    return out
  }
  const bases = [
    [path.join(home, 'profiles', 'node_modules', '@deepseek-ai', 'dsh-agent-presets', 'presets'), 'builtin'],
    [path.join(home, '.agent-presets'), 'user'],
  ]
  const seen = new Set()
  for (const [base, source] of bases) {
    const rows = scan(base, source)
    if (rows.length) out.bases.push(base)
    for (const row of rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      out.items.push(row)
    }
  }
  if (out.items.length === 0) {
    out.items = BUILTIN_FALLBACK.map((row) => ({ ...row, source: 'fallback' }))
    out.note = '预设目录一个都没扫到 ⇒ 用已知内置名单兜底（未实测，宿主若加了预设这里不会出现）'
    return out
  }
  out.scanned = true
  // 内置在前、用户在后；同组按名字。
  const rank = (row) => (row.source === 'builtin' ? 0 : 1)
  out.items.sort((a, b) => rank(a) - rank(b) || String(a.id).localeCompare(String(b.id)))
  return out
}
