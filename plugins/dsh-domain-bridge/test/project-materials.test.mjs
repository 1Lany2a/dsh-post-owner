/**
 * project-materials.test.mjs — 项目材料补齐（2026-11-28，B6 第 61–125 行）
 *
 * 覆盖任务点 4 点名的全部场景：
 *   新项目 / 已有空骨架 / 已有有效正文 / 自定义 PROJECT.md 位置（子目录）/
 *   有旧变更文件 / 目录与旧文件并存。
 *
 * 这套的重点不是"函数能跑"，而是**四处反馈必须各不相同**：
 *   缺失 ≠ 只有空骨架 ≠ 部分待维护 ≠ 齐全 ≠ 旧格式。
 * 上一版把这些都说成"文件不存在"，正是这次要修的病根。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  CHANGELOG_DIR,
  CHANGELOG_TEMPLATE_FILE,
  PROJECT_SECTIONS,
  changelogState,
  changelogTemplateText,
  inspectProjectFile,
  inspectProjectText,
  projectSkeletonText,
  splitProjectSections,
} from '../lib/core/project-materials.js'
import { listProjectFiles, resolveProjectFile } from '../lib/core/project-files.js'
import { buildProjectInventory } from '../lib/adapters/dsh/bootstrap.js'

const passed = []
const ok = (cond, msg) => { assert.ok(cond, msg); passed.push(msg) }
const eq = (a, b, msg) => { assert.deepEqual(a, b, msg); passed.push(msg) }

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pm-'))
const made = (rel) => {
  const abs = path.join(tmp, rel)
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  return abs
}
const write = (rel, text) => {
  const abs = made(rel)
  fs.writeFileSync(abs, text, 'utf8')
  return abs
}

/** 造一份 `resolveProjectFacts` 形状的 facts（只给本模块用到的字段）。 */
const factsOf = (root, projectFile) => ({
  root,
  skeleton: {
    root: path.relative(root, path.dirname(projectFile)) || '.',
    projectFile: path.basename(projectFile),
    paths: { skeletonRoot: path.dirname(projectFile), projectFile },
  },
})

// ───────────────────────── 1. 骨架是**唯一来源**
{
  const text = projectSkeletonText({ name: '示例', goal: '支持离线回归' })
  for (const name of PROJECT_SECTIONS) ok(text.includes(`## ${name}`), `骨架含现行三节：${name}`)
  ok(text.includes('## 当前状态') && text.includes('## 下一步'), '骨架同时保留旧两节（旧自动出卡仍读）')
  ok(text.includes('支持离线回归'), '骨架写入表单已填内容')
  ok(text.includes('(empty)'), '没填的章节写 (empty) 而不是留空 ⇒ 读侧能区分"明确暂无"')

  const empty = projectSkeletonText({ name: '示例' })
  eq(inspectProjectText(empty).state, 'skeleton', '空骨架判成 skeleton（不是 missing、不是 filled）')

  /* 新建与补全必须写同一种骨架：`emptyProjectSkeletonText` 就是它的别名 */
  const { emptyProjectSkeletonText } = await import('../lib/core/project-materials.js')
  eq(emptyProjectSkeletonText('示例'), empty, '补全用的空骨架与新建的骨架逐字相同')
}

// ───────────────────────── 2. 五种内容状态各不相同
{
  const cases = [
    ['filled', '# P\n\n## 项目共同目标\n\n有正文\n\n## 项目约束\n\n有约束\n\n## 跨岗事项\n\n有事项\n'],
    ['partial', '# P\n\n## 项目共同目标\n\n有正文\n\n## 项目约束\n\n(empty)\n\n## 跨岗事项\n\n(empty)\n'],
    ['skeleton', '# P\n\n## 项目共同目标\n\n- （长期要达成什么）\n\n## 项目约束\n\n(empty)\n\n## 跨岗事项\n\n(empty)\n'],
    ['legacy', '# P\n\n## 当前状态\n\n做到一半\n\n## 下一步\n\n继续做\n'],
  ]
  for (const [want, text] of cases) {
    eq(inspectProjectText(text).state, want, `内容状态判定：${want}`)
  }
  ok(!Object.is(
    inspectProjectText(cases[2][1]).state,
    inspectProjectText(cases[0][1]).state,
  ), '空骨架与齐全必须是**不同**的状态（这正是上一版混为一谈的地方）')
  /* 缺失是第四种、且由 inspectProjectFile 给出，不是 inspectProjectText */
  const missing = inspectProjectFile(path.join(tmp, 'none', 'PROJECT.md'))
  eq(missing.state, 'missing', '文件不存在 ⇒ missing（真正的第 5 种）')
  ok(missing.state !== inspectProjectText('').state, 'missing 与 skeleton 不能是同一个值')
}

// ───────────────────────── 3. 新项目：文件 + changelog/ 目录
{
  const root = made('proj-new')
  fs.mkdirSync(root, { recursive: true })
  const projFile = path.join(root, 'PROJECT.md')
  fs.writeFileSync(projFile, projectSkeletonText({ name: 'proj-new', goal: '目标甲' }), 'utf8')
  fs.mkdirSync(path.join(root, CHANGELOG_DIR), { recursive: true })

  const env = { stateDir: tmp, facts: factsOf(root, projFile) }
  const listed = listProjectFiles(env, 'proj-new')
  ok(listed.ok, '新项目能列出材料')
  const project = listed.files.find((f) => f.kind === 'project')
  eq(project.path, projFile, 'PROJECT.md 路径来自账本确认的位置')
  eq(project.contentState, 'partial', '填了一节 ⇒ partial（不是 filled）')
  ok(project.pendingSections.includes('项目约束'), '待维护章节要点名')

  const cl = listed.files.find((f) => f.kind === 'changelog')
  eq(cl.kindOf, 'dir', '变更记录是**目录**种类')
  eq(cl.state, 'dir', 'changelog/ 存在 ⇒ 主入口是目录')
  eq(cl.exists, true, '目录存在')
  ok(!listed.files.some((f) => f.kind === 'legacy-changelog'), '没有旧 CHANGELOG.md ⇒ 不列出历史入口')
}

// ───────────────────────── 4. 自定义位置：PROJECT.md 在子目录
{
  const root = made('proj-sub')
  const docs = path.join(root, 'docs')
  fs.mkdirSync(docs, { recursive: true })
  const projFile = path.join(docs, 'PROJECT.md')
  fs.writeFileSync(projFile, '# P\n\n## 项目共同目标\n\n正文\n\n## 项目约束\n\n正文\n\n## 跨岗事项\n\n正文\n', 'utf8')
  fs.mkdirSync(path.join(docs, CHANGELOG_DIR), { recursive: true })

  const env = { stateDir: tmp, facts: factsOf(root, projFile) }
  const listed = listProjectFiles(env, 'proj-sub')
  const project = listed.files.find((f) => f.kind === 'project')
  eq(project.path, projFile, '子目录里的 PROJECT.md 能定位到（不再写死项目根）')
  eq(project.contentState, 'filled', '三节齐全 ⇒ filled')
  ok(project.path !== path.join(root, 'PROJECT.md'), '没有退回「项目根/PROJECT.md」这个错误位置')

  const cl = listed.files.find((f) => f.kind === 'changelog')
  /* 2026-11-28（项目主验收反馈②）：changelog/ 与旧 CHANGELOG.md 都以**项目材料根**为准。
     B6 第 74–82 行示例：PROJECT.md 在 `docs/`，而 `changelog/` 与 `docs/` **平级**（都在项目根）。
     我上一版写成"跟骨架根走"，于是 `docs/BRIEF.md` 那种项目会去找 `docs/changelog` —— 错的。 */
  eq(cl.path, path.join(root, CHANGELOG_DIR), 'changelog/ 在**项目材料根**下（不与 PROJECT.md 同子目录）')
  ok(cl.path !== path.join(docs, CHANGELOG_DIR), 'changelog/ 不跟着骨架目录走')
}

// ───────────────────────── 5. 旧 CHANGELOG.md / 目录与旧文件并存
{
  const root = made('proj-legacy')
  fs.mkdirSync(root, { recursive: true })
  const projFile = path.join(root, 'PROJECT.md')
  fs.writeFileSync(projFile, projectSkeletonText({ name: 'x' }), 'utf8')
  const legacyFile = path.join(root, 'CHANGELOG.md')
  const legacyText = '# 变更记录\n\n## 2026-11-15 · 旧配置兼容\n- 变更：补齐路径。\n'
  fs.writeFileSync(legacyFile, legacyText, 'utf8')

  const env = { stateDir: tmp, facts: factsOf(root, projFile) }
  let listed = listProjectFiles(env, 'proj-legacy')
  let cl = listed.files.find((f) => f.kind === 'changelog')
  eq(cl.state, 'absent', '只有旧文件时 changelog 目录仍是缺失状态')
  ok(!listed.files.some((f) => f.path === legacyFile), '旧 CHANGELOG.md 不出现在项目文件列表')

  /* 目录与旧文件并存时，项目文件只展示目录。 */
  fs.mkdirSync(path.join(root, CHANGELOG_DIR), { recursive: true })
  fs.writeFileSync(path.join(root, CHANGELOG_DIR, '2026-11-20-a.md'), '# a\n', 'utf8')
  fs.writeFileSync(path.join(root, CHANGELOG_DIR, '2026-11-21-b.md'), '# b\n', 'utf8')

  listed = listProjectFiles(env, 'proj-legacy')
  cl = listed.files.find((f) => f.kind === 'changelog')
  eq(cl.state, 'dir', '并存时主入口是目录')
  eq(cl.path, path.join(root, CHANGELOG_DIR), '主入口路径是目录本身')
  eq(cl.entryCount, 2, '目录里两条记录')
  ok(!listed.files.some((f) => f.path === legacyFile), '并存时只展示 changelog 目录')
  eq(fs.readFileSync(legacyFile, 'utf8'), legacyText, '读取项目文件不修改现有旧记录')

  const st = changelogState(root)
  eq(st.dirExists, true, 'changelogState 认得目录')
  eq(st.dir, path.join(root, CHANGELOG_DIR), 'changelogState 返回项目根下的目录')
}

// ───────────────────────── 6. 受控路径：页面传不出任意路径
{
  const root = made('proj-safe')
  fs.mkdirSync(root, { recursive: true })
  const projFile = path.join(root, 'PROJECT.md')
  fs.writeFileSync(projFile, projectSkeletonText({ name: 'safe' }), 'utf8')
  const env = { stateDir: tmp, facts: factsOf(root, projFile) }

  /* 种类必须命中白名单 */
  const bad = resolveProjectFile(env, 'proj-safe', '../../etc/passwd')
  eq(bad.ok, false, '未知种类被拒绝（页面不能靠拼路径越界）')

  /* 位置未被确认时如实说，不猜 */
  const unknown = listProjectFiles({ stateDir: tmp, facts: { root, skeleton: null } }, 'proj-safe')
  const project = unknown.files.find((f) => f.kind === 'project')
  eq(project.path, null, '账本没确认位置 ⇒ 不给路径（不退回猜项目根）')
  eq(project.state, 'unlocated', '位置未确认是一种明确状态')

  /* 存在的文件能解析 */
  const good = resolveProjectFile(env, 'proj-safe', 'project')
  eq(good.ok, true, '确认位置的文件能解析')
  eq(good.kindOf, 'file', '文件种类会带 kindOf:file（前端据此"定位并选中"）')

  /* 目录种类 */
  const dirNotYet = resolveProjectFile(env, 'proj-safe', 'changelog')
  eq(dirNotYet.ok, false, '目录还不存在 ⇒ 明确失败，不假装成功')
  ok(/不存在/.test(dirNotYet.error || ''), '失败原因说清是"不存在"')
}

// ───────────────────────── 7. 随插件的变更记录模板
{
  const text = changelogTemplateText()
  for (const key of ['变更内容', '变更理由', '依据与验证', '成品位置']) {
    ok(text.includes(key), `模板含必需字段：${key}`)
  }
  ok(/YYYY-MM-DD/.test(text), '模板给出文件名约定')

  const tplPath = path.resolve(
    path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')),
    '..', 'templates', CHANGELOG_TEMPLATE_FILE,
  )
  ok(fs.existsSync(tplPath), `模板文件随插件存在：templates/${CHANGELOG_TEMPLATE_FILE}`)
  const onDisk = fs.readFileSync(tplPath, 'utf8')
  for (const key of ['变更内容', '变更理由', '依据与验证', '成品位置']) {
    ok(onDisk.includes(key), `磁盘上的模板含：${key}`)
  }

  /* 发布包必须带上模板 */
  const pkgPath = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..', 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  ok(Array.isArray(pkg.files) && pkg.files.includes('templates/'), 'package.json 的 files 白名单包含 templates/（否则发布包里没有模板）')
}

// ───────────────────────── 8. 两个回归形状（2026-11-28 项目主验收反馈）
{
  /* PROJECT 可以登记在子目录，changelog/ 仍固定在项目材料根。 */
  const root = made('regr-a')
  fs.mkdirSync(path.join(root, 'docs'), { recursive: true })
  const brief = path.join(root, 'docs', 'BRIEF.md')
  fs.writeFileSync(brief, '# A\n\n## 项目共同目标\n\n正文\n', 'utf8')
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'), '# 旧\n', 'utf8')
  const env = { stateDir: tmp, facts: factsOf(root, brief) }
  const listed = listProjectFiles(env, 'regr-a')

  eq(listed.projectFile, brief, '回归A：PROJECT.md 仍按登记位置（docs/BRIEF.md）')
  ok(!listed.files.some((f) => f.kind === 'legacy-changelog'), '回归A：列表中没有旧文件入口')
  const cl = listed.files.find((f) => f.kind === 'changelog')
  eq(cl && cl.path, path.join(root, CHANGELOG_DIR), '回归A：changelog 指向项目根/changelog，不是 docs/changelog')

  /* fill 清单同样不许计划 docs/changelog */
  const inventory = buildProjectInventory('', factsOf(root, brief))
  const clEntry = inventory.find((e) => e.path.includes(CHANGELOG_DIR))
  eq(clEntry && clEntry.path, CHANGELOG_DIR, '回归A：fill 清单里 changelog 是项目根下的 changelog')
  ok(!inventory.some((e) => e.path.includes(`docs/${CHANGELOG_DIR}`)), '回归A：fill 清单不含 docs/changelog')

  /* 仅有旧文件时，目录仍报告缺失。 */
  const root2 = made('regr-b')
  fs.mkdirSync(root2, { recursive: true })
  const pf2 = path.join(root2, 'PROJECT.md')
  fs.writeFileSync(pf2, '# B\n', 'utf8')
  fs.writeFileSync(path.join(root2, 'CHANGELOG.md'), '# 只有旧\n', 'utf8')
  const env2 = { stateDir: tmp, facts: factsOf(root2, pf2) }
  const listed2 = listProjectFiles(env2, 'regr-b')
  const cl2 = listed2.files.find((f) => f.kind === 'changelog')
  eq(cl2 && cl2.path, path.join(root2, CHANGELOG_DIR), '回归B：目录项指向 changelog 目录本身')
  eq(cl2 && cl2.exists, false, '回归B：目录不存在 ⇒ exists=false（如实显示待补，不拿旧文件冒充）')
  eq(cl2 && cl2.kindOf, 'dir', '回归B：目录项类型仍是 dir（它是待建的目录）')

  const paths = listed2.files.map((f) => String(f.path || '').toLowerCase()).filter(Boolean)
  eq(paths.length, new Set(paths).size, '回归B：同一路径不重复显示')

  const dirOpen = resolveProjectFile(env2, 'regr-b', 'changelog')
  eq(dirOpen.ok, false, '回归B：目录不存在时不允许"打开目录"')
  const fileOpen = resolveProjectFile(env2, 'regr-b', 'legacy-changelog')
  eq(fileOpen.ok, false, '回归B：原旧文件种类不再允许通过项目详情打开')

  /* 兼容：骨架目录下曾生成过变更材料 ⇒ 保留原内容，不移动、不覆盖 */
  const root3 = made('regr-d')
  fs.mkdirSync(path.join(root3, 'docs', 'changelog'), { recursive: true })
  const brief3 = path.join(root3, 'docs', 'BRIEF.md')
  fs.writeFileSync(brief3, '# D\n', 'utf8')
  const oldFile = path.join(root3, 'docs', 'changelog', '2026-11-27-old.md')
  fs.writeFileSync(oldFile, '# 旧版生成\n', 'utf8')
  const before = fs.readFileSync(oldFile, 'utf8')
  const listed3 = listProjectFiles({ stateDir: tmp, facts: factsOf(root3, brief3) }, 'regr-d')
  eq(listed3.files.find((f) => f.kind === 'changelog').path, path.join(root3, CHANGELOG_DIR),
    '兼容：主入口仍是项目根/changelog（不跟随骨架目录）')
  eq(fs.readFileSync(oldFile, 'utf8'), before, '兼容：骨架目录下旧内容保留未动（不覆盖）')
  eq(fs.existsSync(path.join(root3, CHANGELOG_DIR)), false, '兼容：不自动搬到新位置')
}

fs.rmSync(tmp, { recursive: true, force: true })
console.log(`[project-materials] 用例 ${passed.length} 条全部通过`)
