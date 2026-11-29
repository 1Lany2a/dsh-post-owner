/**
 * project-files.js — 「项目文件」的受控入口（2026-11-28 用户项4；B6 补齐项3 扩展）。
 *
 * 用户要：项目详情里列出岗位账本 / PROJECT.md / 项目变更记录，
 * 显示**实际路径**，点一下在 Windows 文件资源管理器里打开（文件＝定位并选中，目录＝打开目录）。
 *
 * ⚠ 安全边界（这是这个模块存在的全部理由）：
 *   页面**不能传路径**。它只能传「项目名 + 种类」，由本模块按账本确认的根/骨架位置解析出真实路径。
 *   白名单是 `PROJECT_FILE_KINDS`，别的一律拒绝；解析出的路径必须落在该项目根之内。
 *
 * ⚠ 两种"根"不能混（2026-11-28 项目主验收反馈，B6 第 74–82 行）：
 *   · **项目材料根** = 账本确认的项目根。`changelog/` 与 `postlog/` 都在这里。
 *     B6 示例：PROJECT.md 在 `docs/`，而 `changelog/` 与 `docs/` 平级 ⇒ **不是**骨架目录。
 *   · **骨架位置** = 账本登记的 PROJECT.md 位置（可能在 `docs/` 子目录，也可能叫 `BRIEF.md`）。
 *   上一版把 changelog 挂到 skeletonRoot，`docs/BRIEF.md` 那种项目就会去找 `docs/changelog` —— 错的。
 *
 * 只读：不写账本、不写日志、不改任何状态；绝不移动/覆盖用户已有材料。
 */
import fs from 'node:fs'
import path from 'node:path'

import { textOf } from './shared.js'
import { CHANGELOG_DIR, changelogState, inspectProjectFile } from './project-materials.js'
import { isInsideReal, postlogState } from './project-records.js'

/**
 * 允许被点开的项目文件种类。
 *   ledger    —— 岗位账本（状态目录里的 posts.json，不在项目根内）
 *   project   —— PROJECT.md（**账本登记的骨架位置**，可能在子目录 / 自定义文件名）
 *   changelog —— 项目变更记录：项目材料根下的 `changelog/` 目录
 *   postlog   —— 岗位工作断点：`postlog/` 目录（**项目材料根**下，2026-11-29 第一阶段新增）
 */
export const PROJECT_FILE_KINDS = Object.freeze({
  ledger: { label: '岗位账本', kind: 'file', usesStateDir: true },
  project: { label: 'PROJECT.md', kind: 'file', usesSkeleton: 'projectFile' },
  changelog: { label: '项目变更记录', kind: 'dir', usesChangelog: true },
  postlog: { label: '岗位工作断点', kind: 'dir', usesPostlog: true },
})

const FILE_KIND_ORDER = ['ledger', 'project', 'changelog', 'postlog']

/** target 是否落在 root 之内（含 root 自身）。 */
function insideOrSelf(root, target) {
  const r = path.resolve(root)
  const t = path.resolve(target)
  const rel = path.relative(r, t)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/**
 * @returns `{materialRoot, projectFile}`
 *   materialRoot —— **项目材料根**（＝项目根）：changelog/ 与 postlog/ 的位置
 *   projectFile  —— 账本登记的 PROJECT.md 绝对路径（可自定义文件名 / 在子目录）
 */
function locate(env) {
  const facts = env && env.facts ? env.facts : null
  const root = facts && facts.root ? facts.root : null
  const skeletonPaths = facts && facts.skeleton && facts.skeleton.paths ? facts.skeleton.paths : null
  const projectFile = skeletonPaths && skeletonPaths.projectFile ? skeletonPaths.projectFile : null
  return { materialRoot: root, projectFile }
}

/**
 * 列出某个项目的受控文件。
 * @returns `{ok, project, root, files:[{kind,label,kindOf,path,exists,state,note}]}`
 *   `kindOf` 一律反映**真实类型**（'file' | 'dir'），前端据此决定"打开目录"还是"定位并选中文件"。
 */
export function listProjectFiles(env, projectName) {
  const name = textOf(projectName)
  if (!name) return { ok: false, error: '缺少项目名' }
  const stateDir = env ? textOf(env.stateDir) : ''
  const { materialRoot, projectFile } = locate(env)
  const rows = []
  const seenPaths = new Set()

  for (const kind of FILE_KIND_ORDER) {
    const def = PROJECT_FILE_KINDS[kind]
    let abs = null
    let extra = {}

    if (def.usesStateDir) {
      abs = stateDir ? path.join(stateDir, 'posts.json') : null
    } else if (def.usesSkeleton === 'projectFile') {
      /* 只认账本登记的位置；确认不到就如实说"位置未确认"，不退回猜项目根。 */
      abs = projectFile
      if (!abs) extra = { state: 'unlocated', note: '账本里还没登记 PROJECT.md 的位置' }
      if (abs && materialRoot && !insideOrSelf(materialRoot, abs)) abs = null
    } else if (def.usesChangelog) {
      /* changelog/ 在**项目材料根**下（不是骨架目录）。 */
      if (!materialRoot) {
        extra = { state: 'unlocated', note: '账本里还没确认项目材料根' }
      } else if (!isInsideReal(materialRoot, path.join(materialRoot, CHANGELOG_DIR))) {
        extra = { state: 'unlocated', note: '变更记录目录不在项目材料根内' }
      } else {
        const st = changelogState(materialRoot)
        abs = st.dir
        extra = { state: st.dirExists ? 'dir' : 'absent', note: st.note, entryCount: st.entryCount }
      }
    } else if (def.usesPostlog) {
      /* postlog/ 与 changelog/ 同一层（项目材料根下）。目录按需创建，
         所以"还没有"是完全正常的状态 ⇒ 如实报 absent，并给出预期路径（exists=false）。 */
      if (!materialRoot) {
        extra = { state: 'unlocated', note: '账本里还没确认项目材料根' }
      } else {
        const st = postlogState(materialRoot)
        abs = st.dir
        extra = {
          state: st.exists ? 'dir' : 'absent',
          note: st.note,
          postCount: st.postCount || 0,
        }
      }
    }

    if (abs && materialRoot && !insideOrSelf(materialRoot, abs) && !def.usesStateDir) abs = null
    const exists = Boolean(abs) && (def.kind === 'dir' ? extra.state === 'dir' : fs.existsSync(abs))

    /* A project file registered at the same path as another row is listed once. */
    if (abs && seenPaths.has(path.resolve(abs).toLowerCase())) continue
    if (abs) seenPaths.add(path.resolve(abs).toLowerCase())

    const row = { kind, label: def.label, kindOf: def.kind, path: abs, exists, ...extra }

    /* PROJECT.md 额外带「内容状态」：缺失 / 只有空骨架 / 部分待维护 / 齐全 / 旧格式。
       这几种在界面上必须是**不同的反馈**。 */
    if (def.usesSkeleton === 'projectFile' && abs) {
      const info = inspectProjectFile(abs)
      row.exists = info.state !== 'missing'
      row.contentState = info.state
      row.pendingSections = info.pendingSections || []
      row.note = row.note || info.note
    }
    rows.push(row)
  }

  return { ok: true, project: name, root: materialRoot, projectFile, files: rows }
}

/**
 * 解析「要打开哪一个」。返回绝对路径或错误。
 * **只接受白名单种类**，路径一律由服务端算；`kindOf` 反映真实类型。
 */
export function resolveProjectFile(env, projectName, kind) {
  const k = textOf(kind)
  if (!Object.hasOwn(PROJECT_FILE_KINDS, k)) return { ok: false, error: `不支持的文件种类：${k || '（空）'}` }
  const listed = listProjectFiles(env, projectName)
  if (!listed.ok) return listed
  const hit = listed.files.find((f) => f.kind === k)
  if (!hit || !hit.path) return { ok: false, error: '这个项目的该类材料没有确认位置' }
  if (!hit.exists) {
    return {
      ok: false,
      error: hit.kindOf === 'dir' ? `目录不存在：${hit.path}` : `文件不存在：${hit.path}`,
      path: hit.path,
      exists: false,
      kindOf: hit.kindOf,
    }
  }
  /* 用**真实文件系统类型**再核一次，避免配置与实际不符时按错方式打开。 */
  let realKind = hit.kindOf
  try {
    realKind = fs.statSync(hit.path).isDirectory() ? 'dir' : 'file'
  } catch {
    /* 刚刚还存在，这里读不到就沿用登记类型 */
  }
  return { ok: true, path: hit.path, label: hit.label, kindOf: realKind }
}
