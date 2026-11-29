/**
 * ⚠️ 本文件属于 **L3 宿主适配层**（内核解耦 wave5，2026-11-06 从 `lib/core/` 整文件搬来）。
 *
 * 为什么它不在 core：它需要宿主能力（`ctx`），而 `lib/core/` 是**只认账本与规则**的内核。
 * 搬家方式：**纯移动、零逻辑改动**——只重写相对 import 路径，其余逐字保留。
 *
 * 依赖方向：adapters → core 允许；**core → adapters 一行都不许**。
 * 原位置 `lib/core/bootstrap.js` 保留了一个转发层，等最后的收口波把它删掉。
 */
/**
 * dsh-domain-bridge — the `/initialize` bootstrap layer (spec §4 of commands-v1.md): check the
 * system layer, fill in the project layer, and report a three-column receipt (已存在 / 已创建 / 需人工).
 *
 * 设计要点（逐条对着冻结契约 §4 写）：
 *   - 默认「补全」（apply）＝**只补缺失，绝不覆盖已有文件**；`check` ＝ 只报告、**一个字节都不写**。
 *   - 项目层清单只保留**体系真要的两项**：`PROJECT.md`（项目共同目标 / 约束 / 跨岗事项）+ `提案\`，
 *     外加 `.gitignore` 的缺失条目追加。知识库（`KNOWLEDGE.md` / `KNOWLEDGE\`）与 `projectlog\`
 *     **已按 B6 退出默认初始化与检查**（旧文件保留，仍可按材料权限读取）。
 *     **不调用 powershell**、**不重写模板正文**：模板能复制就整份复制，模板缺失才退到最小骨架并标「需人工」。
 *   - 体系层（SYSTEM-OVERVIEW.md / PROJECT.md / templates\ / _registry\ / tools\）**只检查、不创建**。
 *   - 写盘一律绝对路径（path.resolve(root, rel)），绝不依赖进程 cwd；读模板先做存在性检查，缺失不许抛。
 *   - apply 的每个分支都 try/catch：本模块**永不抛**，回执永远是 {ok, ...payload}。
 */

import fs from 'node:fs'
import path from 'node:path'
import { configuredSystemRoot, stateRoot } from '../../core/shared.js'
import { readBook } from '../../core/posts.js'
import { CWD_FALLBACK_REASONS, resolveProject } from '../../core/project-resolver.js'
import {
  rememberProjectFacts,
  resolveProjectFacts,
  systemSkeletonEntries,
} from '../../core/project-facts.js'
import {
  CHANGELOG_DIR,
  inspectProjectFile,
  projectSkeletonText,
} from '../../core/project-materials.js'

/** .gitignore 的标准条目（逐字照抄 init-project.ps1 的 $StandardEntries，不改一字）。 */
export const STANDARD_GITIGNORE_ENTRIES = ['logs/', 'projectlog/', '.main-writer-flag', '*.tmp', '*.bak*']

/**
 * 体系层清单：**只检查**（spec §4），缺什么报什么，一个都不创建。
 *
 * A+C（2026-11-12）：这张表原来硬编码在这里，与项目层清单是**两份**骨架知识。现在骨架知识的唯一住处
 * 是 `core/project-facts.js`（`systemSkeletonEntries()`），本模块只负责把它变成回执。
 * 导出名与条目形状不变（`{path, kind, note}`），老调用方与既有用例一个字段都不受影响。
 */
export const SYSTEM_INVENTORY = systemSkeletonEntries()

/** 薄包装：本模块不 import shared.js 的 messageOf（避免多带一个导出），语义逐字一致。 */
function messageOf(error) {
  return error?.message || String(error)
}

/** 绝对化并去尾斜杠：空值/非法值返回 ''（调用方按「拿不到根」如实回报，不猜）。 */
export function resolveRoot(value) {
  const raw = String(value ?? '').trim()
  if (!raw) return ''
  try {
    return path.resolve(raw).replace(/[\\/]+$/, '') || path.resolve(raw)
  } catch {
    return ''
  }
}

/**
 * 账本读完才知道"这个目录属于哪个项目"。这里**必须过 `stateRoot()`**（与其余状态文件同一口径）：
 * 部署配置通常不写 `stateDir`，默认值由它解析；直接拿 `config.stateDir` 会得到"stateDir 未配置" ⇒
 * 绑定永远不生效，而单测（直接喂真实目录）全绿 —— 这是已经踩过的静默失败。
 */
function readBookSafe(stateDir) {
  const dir = stateRoot(stateDir)
  try {
    const read = readBook(dir)
    if (read && read.ok === true) {
      // 文件不存在时 readBook 回 `{ok:true, book:null}` ⇒ "还没有声明"，允许退回 cwd。
      return { book: read.book ?? null, error: null }
    }
    const code = String((read && read.code) || 'LEDGER_CORRUPTED')
    const detail = String((read && read.error) || code)
    return { book: null, error: `${code}: ${detail}` }
  } catch (error) {
    return { book: null, error: `LEDGER_CORRUPTED: ${messageOf(error)}` }
  }
}

/** 恰好出现一次的项目名（账本 `projects` 段）；拿不到 / 重名 ⇒ null（重名不猜）。 */
function projectByDeclaredName(book, name) {
  const clean = String(name ?? '').trim()
  if (!clean || !book || typeof book !== 'object') return null
  const projects = book.projects && typeof book.projects === 'object' ? book.projects : {}
  const hits = Object.values(projects).filter((project) => String(project?.name ?? '').trim() === clean)
  return hits.length === 1 ? hits[0] : null
}

/** 某个项目当前**未解绑**的绑定（附绝对化路径；同一目录的多条只留第一条）。 */
function activeBindingsOfProject(book, projectId) {
  const bindings = book && book.bindings && typeof book.bindings === 'object' ? book.bindings : {}
  const rows = []
  for (const binding of Object.values(bindings)) {
    if (!binding || typeof binding !== 'object') continue
    if (String(binding.projectId ?? '').trim() !== projectId) continue
    if (String(binding.removedAt ?? '').trim()) continue
    const abs = resolveRoot(binding.path)
    if (!abs || rows.some((row) => row.abs === abs)) continue
    rows.push({ binding, abs })
  }
  return rows
}

/**
 * "**没有声明 / 谈不上声明**"的白名单：只有这几种 reason 允许往下退
 * （与 `project-resolver.js` 的 `CWD_FALLBACK_REASONS` 同一套口径，外加两个"连路径都没有"的：
 * `no-project`（cwd 拿不到，resolver 的既有字面量）与 `no-cwd`（本模块不调 resolver 时的占位）。
 * 其余一律视为"**有声明但读不懂**" ⇒ 拒绝解析，绝不换尺子。
 */
const NO_DECLARATION_REASONS = new Set([...CWD_FALLBACK_REASONS, 'no-project', 'no-cwd'])

/**
 * 项目层根（**四档**）。返回值是**回执形状**（本模块永不抛）：拿不到根时 `ok:false` + `source` + `error`，
 * 调用方原样报出去，不许自己再猜一次。
 *
 *   1. `explicit-project-root` —— 显式 `projectRoot`（测试 / 脚本；也是命令层解析好 cwd 后传进来的那条）。
 *   2. `binding` —— **账本绑定**。两种命中：
 *        a. 这个 cwd 被某条未解绑的绑定覆盖（最长祖先匹配）⇒ 用它自己的 `binding.path`（那**就是**项目根目录，
 *           不再拿 systemRoot 拼一次：绑定是主人写下的声明，拼一次等于"声明说的不算"）。
 *        b. cwd 没被覆盖、但调用方给了项目名（`config.project`）、账本里恰好一个同名项目、且它恰好一条
 *           未解绑绑定 ⇒ 用那条绑定的目录。这档专治"会话开在父目录、项目在子目录"（如根 `study`
 *           与材料 `study/cpp-learning`）：**不按目录名猜，按账本声明走**。
 *   3. `system-root-project-dir` —— `<systemRoot>/<project>`，**只有该目录已存在且是目录**时才用。
 *      不存在**绝不新建**：那是"凭名字造一个项目根"，正是今天建错位置的来源。
 *   4. `cwd` —— 本会话 cwd（最终兜底，今天的行为逐字保留：后面 `runInitialize` 该建目录还是会建）。
 *
 * 拒绝（`ok:false`，不给 root）的三种情形，全都出自"有歧义不许换尺子"：
 *   · `project-binding-unresolved` —— 账本存在却读不懂 / 绑定冲突 / 绑定点向坏项目；
 *   · `project-dir-missing` —— 点名了项目、`<systemRoot>/<project>` 却不存在（不新建、也不悄悄换到 cwd）；
 *   · `project-path-ambiguous` —— 账本里同名项目有多条绑定目录（说不清是哪一个）。
 *   · `no-project-root` —— 四档都没有值（沿用既有字面量，既有用例钉着）。
 *
 * @param {object} input `{ projectRoot?, systemRoot?, project?, cwd?, stateDir?, book?, bookError? }`
 *   `book` / `bookError` 只给测试与脚本用：给了就不读盘（与 `resolveProject(book, cwd, {bookError})` 同一语义）。
 *   旧调用方一个字段都不传也不受影响：`projectRoot` 优先、拿不到就退 `cwd`，返回值形状多出来的字段没人读也不炸。
 */
export function resolveProjectRootDetail({
  projectRoot,
  systemRoot,
  project,
  cwd,
  stateDir,
  book,
  bookError,
} = {}) {
  const base = {
    ok: false,
    root: '',
    source: 'no-project-root',
    project: null,
    projectId: null,
    binding: null,
    reconciliation: null,
    bookError: null,
    error: 'project-root-unknown',
  }

  // ── 1. 显式 projectRoot：不查账本、不校验存在性（测试 / 脚本要能指向任意目录）。
  const explicit = resolveRoot(projectRoot)
  if (explicit) {
    return { ...base, ok: true, root: explicit, source: 'explicit-project-root', error: null }
  }

  const selfCwd = resolveRoot(cwd)
  const declared = String(project ?? '').trim()

  // ── 2. 账本绑定。读账本本身也可能失败，所以分三种：读不到（当"还没有声明"）、读不懂（拒绝）、读得出。
  const ledgerGiven = book !== undefined
  const ledger = ledgerGiven
    ? { book: book ?? null, error: String(bookError ?? '').trim() || null }
    : readBookSafe(stateDir)
  // 复用 `resolveProject()` 的判定（它就是"绑定优先 / cwd 兜底 / 有歧义不许换尺子"的唯一实现）。
  // 为什么不是直接用 `resolveProjectForState(stateDir, cwd)`：第 2b 档（"点名了项目名 ⇒ 去账本里找它的
  // 绑定目录"）**需要账本本身**（`projects` / `bindings` 两段），而那个入口只回解析结果、不回 book。
  // 所以这里先自己 `readBook`（同样过 `stateRoot()`、同样把读不懂折成 `bookError`），再交给
  // `resolveProject(book, cwd, {bookError})` —— 判定逻辑仍然只有那一份，没有第二套口径。
  //
  // ⚠️ 没有 cwd 时**不调**它：`resolveProject(book, '')` 对空路径只能回 `invalid-path`，
  // 那说的是"这个路径没法规范化"，不是"账本有声明但读不懂"。拿它当后者会让
  // "本会话根本没有 cwd"被误报成"账本坏了"（既有用例 11 钉着这条）。
  const resolution = selfCwd
    ? resolveProject(ledger.book, selfCwd, ledger.error ? { bookError: ledger.error } : {})
    : {
        ok: false,
        project: null,
        projectId: null,
        source: 'unresolved',
        reason: 'no-cwd',
        binding: null,
        reconcile: null,
        bookError: ledger.error,
      }
  const reconciliation = resolution.reconcile || null

  const refused = (source, error) => ({
    ...base,
    source,
    error,
    project: resolution.project ?? null,
    projectId: resolution.projectId ?? null,
    binding: resolution.binding ?? null,
    reconciliation,
    bookError: resolution.bookError ?? null,
  })

  // 2a. cwd 被绑定覆盖 ⇒ 绑定的那个目录就是项目根。
  /* ── B6（2026-11-16）：**账本里"人确认过的材料根"必须和绑定目录一致**。
     两者都是账本里的声明，但写下的时间与来源不同（绑定 = "这个目录属于这个项目"，
     `projects[].root` = "这个项目的人确认过材料根在这里"）。冲突时**不挑一个**：
     挑哪个都会让"材料到底在哪"出现第二个答案，而 B6 的要求正是唯一、可核对。 */
  const declaredEntry = declared ? projectByDeclaredName(ledger.book, declared) : null
  const declaredRoot = resolveRoot(declaredEntry && declaredEntry.root)
  if (resolution.ok === true && resolution.source === 'binding') {
    const boundPath = resolveRoot(resolution.binding && resolution.binding.path)
    if (boundPath && declaredRoot && boundPath !== declaredRoot) {
      return refused(
        'project-root-conflict',
        `project-root-conflict: 项目 ${declared} 的绑定目录是 ${boundPath}，而账本里确认的材料根是 ${declaredRoot}` +
          ' ⇒ 两个声明不一致，先核对并用 `/project link` 重新确认（不挑一个凑数）',
      )
    }
    if (boundPath) {
      return {
        ...base,
        ok: true,
        root: boundPath,
        source: 'binding',
        project: resolution.project ?? null,
        projectId: resolution.projectId ?? null,
        binding: resolution.binding ?? null,
        reconciliation,
        bookError: resolution.bookError ?? null,
        error: null,
      }
    }
    // 命中绑定但路径取不出来（条目损坏）：说得清就拒绝，别拿 cwd 顶上。
    return refused('project-binding-unresolved', `binding-path-unreadable: 命中绑定 ${String((resolution.binding && resolution.binding.bindingId) || '')}，但它的 path 取不出来（条目损坏）`)
  }

  // 2c（先判）：**有声明但读不懂** ⇒ 拒绝，第三、四档一步都不许走。
  //     判据用"白名单之外"（而不是列举坏 reason）：`project-resolver` 以后新增任何拒绝理由，
  //     这里都会自动跟着拒绝 —— 反过来（列举坏理由）会让新理由静默变成"可以兜底"。
  if (resolution.ok === false && resolution.source === 'unresolved' && !NO_DECLARATION_REASONS.has(String(resolution.reason ?? ''))) {
    return refused('project-binding-unresolved', `${resolution.reason}: ${resolution.bookError || resolution.reason}`)
  }

  // 2b. cwd 没被覆盖，但调用方点名了项目 ⇒ 先问账本"这个项目的目录在哪"，别拿 systemRoot 拼。
  if (declared) {
    const known = projectByDeclaredName(ledger.book, declared)
    if (known) {
      // 2b-0（B6）：**人确认过的材料根优先于绑定目录**（它才是"材料在这里"的正式声明）。
      // 根失效时**不退回 cwd**：向一个猜出来的目录补材料，正是 B6 要消灭的那类错误。
      const recordedRoot = resolveRoot(known.root || '')
      if (recordedRoot) {
        if (exists(recordedRoot) && isDirectory(recordedRoot)) {
          return {
            ...base,
            ok: true,
            root: recordedRoot,
            source: 'ledger-project-root',
            project: known.name,
            projectId: known.projectId,
            binding: null,
            reconciliation,
            bookError: resolution.bookError ?? null,
            error: null,
          }
        }
        return refused(
          'project-root-missing',
          `项目 ${declared} 在账本里确认的材料根是 ${recordedRoot}，但它现在不存在` +
            '（盘符变了 / 目录被搬走了？）⇒ 不向猜测目录写材料；确认新位置后再 `/project link`',
        )
      }
      const rows = activeBindingsOfProject(ledger.book, known.projectId)
      if (rows.length === 1) {
        return {
          ...base,
          ok: true,
          root: rows[0].abs,
          source: 'binding',
          project: known.name,
          projectId: known.projectId,
          binding: rows[0].binding,
          // 对账：**绑定说 A、目录名说 B** ⇒ 记真差异（与 resolver 的 `agree:false` 同一语义：
          // 这里的两把尺子不是"绑定 vs 目录名覆盖同一路径"，而是"声明的项目 vs cwd 推出的项目"）。
          reconciliation: {
            agree: reconciliation && reconciliation.cwdProject ? reconciliation.cwdProject === known.name : false,
            bindingProject: known.name,
            cwdProject: (reconciliation && reconciliation.cwdProject) || null,
            detail: `账本里 ${known.name} 绑在 ${rows[0].abs}，而 cwd 推出来的项目是 ${(reconciliation && reconciliation.cwdProject) || '（推不出）'} ⇒ 以绑定为准`,
          },
          bookError: resolution.bookError ?? null,
          error: null,
        }
      }
      if (rows.length > 1) {
        return {
          ...refused('project-path-ambiguous', `项目 ${known.name} 有 ${rows.length} 条绑定目录（${rows.map((row) => row.abs).join('、')}）⇒ 说不清该用哪一个`),
          binding: null,
          project: known.name,
          projectId: known.projectId,
        }
      }
      // 项目在账本里但没有任何目录（纯账本项目是合法状态）⇒ 落到第 3 档。
    }
  }

  // 2e（B6）：没点名项目，但 cwd 落在某个项目的目录里，而那个项目已确认过材料根
  //     ⇒ 用**确认的根**（换工作目录 / 换子目录仍定位同一份材料，B6 §目录与最小模板）。
  if (!declared && resolution.projectId) {
    const projects = ledger.book && ledger.book.projects ? ledger.book.projects : {}
    const entry = projects[resolution.projectId] || null
    const recordedRoot = resolveRoot(entry && entry.root)
    if (recordedRoot) {
      if (exists(recordedRoot) && isDirectory(recordedRoot)) {
        return {
          ...base,
          ok: true,
          root: recordedRoot,
          source: 'ledger-project-root',
          project: entry.name ?? resolution.project ?? null,
          projectId: resolution.projectId,
          binding: null,
          reconciliation,
          bookError: resolution.bookError ?? null,
          error: null,
        }
      }
      return refused(
        'project-root-missing',
        `项目 ${entry.name ?? resolution.project ?? resolution.projectId} 在账本里确认的材料根是 ${recordedRoot}，但它现在不存在` +
          ' ⇒ 不向猜测目录写材料；确认新位置后再 `/project link`',
      )
    }
  }

  // ── 3. `<systemRoot>/<project>`：**只有目录已存在才采用**；不存在不许新建，也不悄悄改用 cwd 顶上
  //      —— "说了是哪个项目"之后换一把尺子，就是 G1 最想消灭的那类静默错位。
  if (declared && systemRoot) {
    const candidate = (() => {
      try {
        return path.resolve(systemRoot, declared)
      } catch {
        return ''
      }
    })()
    if (candidate) {
      if (exists(candidate) && isDirectory(candidate)) {
        return { ...base, ok: true, root: candidate, source: 'system-root-project-dir', project: declared, reconciliation, bookError: resolution.bookError ?? null, error: null }
      }
      if (exists(candidate)) {
        return refused('project-dir-missing', `${candidate} 存在但不是目录 ⇒ 不能当项目根`)
      }
      return refused('project-dir-missing', `${candidate} 不存在；按纪律不新建目录，请显式传 projectRoot 或先把目录建好`)
    }
  }

  // ── 4. cwd：最终兜底（今天的行为逐字保留；"不存在就 mkdir"留给 runInitialize，不是这里的事）。
  if (selfCwd) {
    return { ...base, ok: true, root: selfCwd, source: 'cwd', project: resolution.project ?? null, reconciliation, bookError: resolution.bookError ?? null, error: null }
  }
  return base
}

/**
 * 兼容壳：**签名与返回值都不变**（老调用方拿到的还是"路径字符串，拿不到就 ''"）。
 * 新代码要 `source` / `binding` / `error` 这些事实时用 `resolveProjectRootDetail`。
 */
export function resolveProjectRoot(options = {}) {
  return resolveProjectRootDetail(options).root
}

/**
 * 体系根：显式 config.systemRoot > 环境变量 DSH_SYSTEM_ROOT > `<home>/config.json` 的 systemRoot。
 * 三处都没有值 ⇒ `''`（未配置）：调用方必须如实回报「体系根未配置」，**绝不猜一个盘符路径**。
 */
export function resolveSystemRoot(config) {
  return resolveRoot(configuredSystemRoot(config).value)
}

/**
 * 模板目录：显式配置 > <体系根>\templates > **插件包内 templates/**（2026-11-28 新增）。
 *
 * 为什么要加第三档：B6 补齐项 2 要求「提供一份随插件可用的项目变更记录模板」。
 * 前两档都住在用户的体系根里——新装的环境里通常没有 `templates/`，
 * 于是"随插件可用的模板"实际上不存在。包内 `templates/` 进 `package.json` 的 files 白名单，
 * 随插件一起发，开箱就能用。**前两档仍然优先**，用户手里的模板不会被包内模板顶掉。
 */
export function templatesDirOf(config, systemRoot) {
  const explicit = resolveRoot(config?.templatesDir)
  if (explicit) return explicit
  if (systemRoot) {
    try {
      const sys = path.join(systemRoot, 'templates')
      if (exists(sys)) return sys
    } catch {
      /* 体系根算不出来就走包内 */
    }
  }
  /* 包内模板：本文件在 <pkg>/lib/adapters/dsh/ 下，向上三级即包根。 */
  try {
    const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
    const bundled = path.resolve(here, '..', '..', '..', 'templates')
    if (exists(bundled)) return bundled
  } catch {
    /* 拿不到就返回空：调用方会退到最小骨架并标「需人工」 */
  }
  return ''
}

/** 存在性检查：一律返回 boolean，任何异常都当「不存在」（绝不抛）。 */
function exists(file) {
  try {
    return fs.existsSync(file)
  } catch {
    return false
  }
}

function isDirectory(file) {
  try {
    return fs.statSync(file).isDirectory()
  } catch {
    return false
  }
}

/** 读 UTF-8 文本：不存在 ⇒ { missing:true }；读失败 ⇒ { error }（调用方如实回报，不抛）。 */
function readText(file) {
  try {
    return { text: fs.readFileSync(file, 'utf8'), missing: false, error: null }
  } catch (error) {
    if (error && error.code === 'ENOENT') return { text: null, missing: true, error: null }
    return { text: null, missing: false, error: messageOf(error) }
  }
}

/** 无 BOM 的 UTF-8 写入（契约 §0：文件编码 UTF-8 无 BOM）。 */
function writeText(file, text) {
  fs.writeFileSync(file, text, { encoding: 'utf8' })
}

/**
 * 模板缺失时的最小骨架（用了就标「需人工」）。
 *
 * ⚠️ 章节名**必须与 `lib/core/handoff-card.js` 的解析口径对齐**：那边写死认 `## 当前状态` / `## 下一步`
 * （`STATUS_HEADING` / `NEXT_HEADING`）。早先这里是英文 `## Current State` / `## Next Steps`，而
 * `templates\` 里的 6 个候选模板一个都不存在 ⇒ 新建项目**永远**落到这份骨架 ⇒ 交接卡**永远**
 * `sectionsMissing:['当前状态','下一步']`（卡能用，但两段事实全空）。这不是格式偏好，是「换了名，
 * 另一个模块就再也读不到」的兼容问题，所以中文标题是契约的一部分，不是排版。
 *
 * 两个 `- （…）` 占位条目是**故意的**：骨架本来就要给人一条起手项，解析后就是一条待办。
 */
function projectSkeleton(name) {
  /* 2026-11-28（B6 补齐项1）：骨架**只有一份**，在 core/project-materials.js。
     本函数保留为薄包装：`/project fill` 与「新建项目」写出来的 PROJECT.md 逐字同源，
     不会再出现"新建的"和"补全的"两种形状。 */
  return projectSkeletonText({ name })
}

/**
 * PROJECT.md / KNOWLEDGE.md 的「建法」：模板能整份复制就复制（**不改写模板正文**），
 * 模板缺失才退到最小骨架并标 `manual:true`（＝回执里那一栏写「内容仍需人工补全」）。
 * 模板搜索顺序固定、全部绝对路径 + 存在性检查，缺失绝不抛。
 */
function templateFirstBuild(templatesDir, candidates, skeleton) {
  return ({ name }) => {
    for (const candidate of candidates) {
      const sourcePath = templatesDir ? path.join(templatesDir, candidate) : ''
      if (sourcePath && exists(sourcePath) && !isDirectory(sourcePath)) {
        const read = readText(sourcePath)
        if (read.error) throw new Error(`模板读不动（${candidate}）：${read.error}`)
        if (read.missing) continue
        return { text: read.text, source: 'template', sourcePath, manual: false }
      }
    }
    return { text: skeleton(name), source: 'skeleton', sourcePath: null, manual: true }
  }
}

/**
 * 项目层清单（相对项目根；顺序＝回执三栏的排布顺序）。
 * 只复用 init-project.ps1 的清单：每个条目一份「检查＋补全」，.gitignore 因为多一步「追加缺失条目」
 * 单独走 ensureGitignore()，所以不放进这张表。
 *
 * A+C（2026-11-12）：**路径不再硬编码**。给了 `facts` 就按它的骨架位置算（骨架根 + 文件名/目录名），
 * 于是"`PROJECT.md` 在 `model-manager-package/` 下"这种项目会去**那里**检查/补全，而不是在项目根
 * 再造一份空骨架（事故正是这么来的）。不给 `facts` ⇒ 用标准位置，**与旧行为逐字一致**（老调用方不受影响）。
 *
 * B6（2026-11-16，用户裁定）：**默认清单只剩"项目共同目标 + 提案目录 + .gitignore"**。
 * 移出默认补全的三项及理由：
 *   · `KNOWLEDGE.md` / `KNOWLEDGE/` —— 知识库退出默认初始化、开场和交接的必读清单（B6 §初始化与材料边界）。
 *     旧文件保留，已有任务的明确引用继续有效；只是不再**要求**每个项目先建知识库才能起步。
 *   · `projectlog/` —— 归 DSH skill 管理（审计日志），不是体系骨架。它的 `.gitignore` 忽略项保留
 *     （skill 仍会往那里写），但体系不再"默认创建、默认检查"。
 * `changelog/` 在**项目根**（与 `.gitignore` 同一基准），不在骨架目录：
 *   B6 示例里 PROJECT.md 在 `docs/`，而 `changelog/` 与 `docs/` 平级。
 *   2026-11-28 起进默认清单（用户确认项目变更记录放这里，每次变更单独一份 Markdown），
 *   补全档只建空目录，模板随插件分发。
 *
 * `.gitignore` 与 `changelog/` 永远在**项目根**：跟着仓库走，不跟着骨架走。
 */
export function buildProjectInventory(templatesDir, facts) {
  const skeleton = facts && facts.skeleton ? facts.skeleton : null
  const prefix = skeleton && skeleton.root && skeleton.root !== '.' ? `${skeleton.root}/` : ''
  const rel = (name) => `${prefix}${name}`
  const dirs = skeleton && skeleton.dirs ? skeleton.dirs : { knowledge: 'KNOWLEDGE', proposals: '提案', projectlog: 'projectlog' }
  return [
    {
      path: rel((skeleton && skeleton.projectFile) || 'PROJECT.md'),
      kind: 'file',
      contentKind: 'project',
      note: '主会话唯一写者的项目状态文档（项目共同目标 / 约束 / 跨岗事项）',
      build: templateFirstBuild(templatesDir, ['PROJECT-模板.md', 'PROJECT.md', 'PROJECT.template.md'], projectSkeleton),
    },
    {
      /* 2026-11-28（B6 补齐项2；项目主验收反馈②修正）：项目变更记录目录。
         **位置跟项目材料根走——也就是项目根，不加骨架前缀。**
         依据 B6 第 74–82 行的目录示例：PROJECT.md 在 `docs/`，而 `changelog/` 与 `docs/` **平级**，
         都在项目根下。我上一版跟着 skeletonRoot 走，于是 `docs/BRIEF.md` 那种项目会去计划
         `docs/changelog`——错的。
         **只建空目录**：模板随插件分发，项目里只放自己的记录。 */
      path: CHANGELOG_DIR,
      kind: 'dir',
      note: '项目变更记录目录（项目根下；每次变更单独一份 Markdown，模板见插件 templates/）',
    },
    { path: rel(dirs.proposals), kind: 'dir', note: '提案机制目录（项目既有约定，保留）' },
  ]
}

/** 每轮检查的唯一时间源（同一份回执里所有 missingSince/createdAt 用同一个时刻）。 */
function nowIso() {
  return new Date().toISOString()
}

/**
 * 通用「检查 + 补全」。
 *   existed / created：项目根（或体系根）下某一项的最终状态；
 *   check 档：只回答「在不在 / 会做什么」，不落盘，`statusNote` 用「待处理」口径。
 */
function inspectEntry(root, entry, { check, at, name }) {
  const abs = path.resolve(root, entry.path)
  const base = { path: entry.path, kind: entry.kind, note: entry.note, createdAt: null }
  if (exists(abs)) {
    /* 2026-11-28（B6 补齐项1）：**已有文件一字不改**，但要把"有没有内容"分开报：
       · 空骨架 ⇒ 报「只有空骨架，待维护」（不是"已完成"，也不是"缺失"）；
       · 有正文 ⇒ 报「文件已存在（一字未改）」。
       前端靠这个区分「缺失」与「只有骨架、待维护」两种完全不同的反馈。
       ⚠ 只对 PROJECT.md 这类「正文文件」做判定；目录与 .gitignore 不适用。 */
    const contentKind = entry.contentKind === 'project' ? inspectProjectFile(abs) : null
    if (contentKind && contentKind.ok && contentKind.state !== 'missing') {
      const pending = contentKind.pendingSections && contentKind.pendingSections.length
      return {
        ...base,
        status: contentKind.state === 'skeleton' || contentKind.state === 'partial' ? 'manual' : 'exists',
        contentState: contentKind.state,
        pendingSections: contentKind.pendingSections || [],
        statusNote: contentKind.state === 'skeleton'
          ? `文件已存在（一字未改）—— 只有空骨架，${pending ? `${pending} 节` : ''}待项目主维护`
          : (contentKind.state === 'partial'
            ? `文件已存在（一字未改）—— 待维护：${(contentKind.pendingSections || []).join('、')}`
            : (contentKind.state === 'legacy'
              ? '文件已存在（一字未改）—— 旧格式（只有「当前状态 / 下一步」），可读但建议迁到现行三节'
              : '文件已存在（一字未改）')),
      }
    }
    return {
      ...base,
      status: 'exists',
      statusNote: entry.kind === 'dir' ? '目录已存在' : '文件已存在（一字未改）',
    }
  }
  if (check) {
    return {
      ...base,
      status: 'missing',
      statusNote: entry.kind === 'dir' ? '缺失，补全档会建这个目录' : '缺失，补全档会建这个文件',
    }
  }
  try {
    if (entry.kind === 'dir') {
      fs.mkdirSync(abs, { recursive: true })
      return { ...base, status: 'created', createdAt: at, statusNote: '已创建目录' }
    }
    const built = entry.build({ name })
    writeText(abs, built.text)
    return {
      ...base,
      status: 'created',
      createdAt: at,
      statusNote: built.manual
        ? `已创建（${built.source === 'template' ? '复制自 ' + built.sourcePath : '最小骨架'}）——内容仍需人工补全`
        : `已创建（复制自 ${built.sourcePath}）`,
    }
  } catch (error) {
    return { ...base, status: 'manual', createdAt: null, statusNote: `创建失败：${messageOf(error)}` }
  }
}

/**
 * .gitignore 单独一路：**只追加缺失的标准条目，绝不重写已有内容**（init-project.ps1 第 4 步的语义）。
 * 文件不存在 ⇒ 整份建（标准条目那份，与 init-project.ps1 的首次写法一致）；
 * 已存在且齐 ⇒ 'exists'；已存在但缺 ⇒ check 档报 'would-append'、apply 档只在末尾追加缺失条目。
 */
function ensureGitignore(root, { check, at }) {
  const rel = '.gitignore'
  const abs = path.resolve(root, rel)
  const base = {
    path: rel,
    kind: 'file',
    note: 'git 忽略清单（logs/ projectlog/ .main-writer-flag *.tmp *.bak*）',
    createdAt: null,
  }
  if (!exists(abs)) {
    if (check) {
      return { ...base, status: 'missing', statusNote: '缺失，补全档会按标准条目建一份' }
    }
    try {
      writeText(
        abs,
        '# logs\nlogs/\n\n# AI audit logs (separate from runtime logs/)\nprojectlog/\n\n# main-session commit flag (auto-consumed by pre-commit hook)\n.main-writer-flag\n\n# temp files\n*.tmp\n*.bak*\n',
      )
      return { ...base, status: 'created', createdAt: at, statusNote: '已按标准条目创建' }
    } catch (error) {
      return { ...base, status: 'manual', statusNote: `创建失败：${messageOf(error)}` }
    }
  }
  const read = readText(abs)
  if (read.error) return { ...base, status: 'manual', statusNote: `读不动，未改动：${read.error}` }
  const lines = String(read.text ?? '')
    .split(/\r?\n/)
    .filter((line) => line.trim() && !line.trim().startsWith('#'))
    .map((line) => line.trim())
  const missing = STANDARD_GITIGNORE_ENTRIES.filter((entry) => !lines.includes(entry))
  if (missing.length === 0) {
    return { ...base, status: 'exists', statusNote: '标准条目齐全（一字未改）' }
  }
  if (check) {
    return {
      ...base,
      status: 'would-append',
      statusNote: `缺 ${missing.join(' ')}（补全档只追加这几行，不动已有内容）`,
    }
  }
  try {
    fs.appendFileSync(abs, '\r\n# --- added by /initialize ---\r\n' + missing.map((line) => line + '\r\n').join(''), 'utf8')
    return {
      ...base,
      status: 'appended',
      createdAt: at,
      statusNote: `已追加缺失条目：${missing.join(' ')}（已有内容一字未改）`,
    }
  } catch (error) {
    return { ...base, status: 'manual', statusNote: `追加失败：${messageOf(error)}` }
  }
}

/** 把内部条目投影成回执条目（只给相对路径 + 说明，不给绝对路径噪音）。 */
function summarize(entries) {
  return entries.map((entry) => {
    const row = {
      path: entry.path,
      kind: entry.kind,
      status: entry.status,
      note: entry.note ?? null,
      statusNote: entry.statusNote ?? null,
      createdAt: entry.createdAt ?? null,
    }
    /* 2026-11-28（B6 补齐项1）：内容状态必须透传到回执——
       「缺失 / 只有空骨架 / 部分待维护 / 齐全 / 旧格式」是**五种不同的反馈**，
       前端与项目主靠 contentState 区分，只留 statusNote 一句话不够结构化。
       只在字段存在时加，既有条目的形状一个字节都不变。 */
    if (entry.contentState !== undefined) row.contentState = entry.contentState
    if (entry.pendingSections !== undefined) row.pendingSections = entry.pendingSections
    return row
  })
}

/** 体系层：只检查，不创建（check 档与补全档行为完全一致，都是只读）。 */
function inspectSystem(systemRoot) {
  if (!systemRoot || !exists(systemRoot) || !isDirectory(systemRoot)) {
    return {
      ok: false,
      root: systemRoot || null,
      exists: false,
      entries: SYSTEM_INVENTORY.map((entry) => ({
        path: entry.path,
        kind: entry.kind,
        note: entry.note,
        status: 'missing',
        statusNote: `体系根${systemRoot ? '不存在或不是目录' : '未配置'}，判不出这一项`,
      })),
      missing: SYSTEM_INVENTORY.map((entry) => entry.path),
      reason: 'system-root-unavailable',
    }
  }
  const entries = SYSTEM_INVENTORY.map((entry) => {
    const present = exists(path.resolve(systemRoot, entry.path))
    return {
      path: entry.path,
      kind: entry.kind,
      note: entry.note,
      status: present ? 'exists' : 'missing',
      statusNote: present ? null : '体系层只检查、不创建——请人工补齐',
    }
  })
  const missing = entries.filter((entry) => entry.status === 'missing').map((entry) => entry.path)
  return {
    ok: missing.length === 0,
    root: systemRoot,
    exists: true,
    entries,
    missing,
    reason: missing.length === 0 ? null : 'system-items-missing',
  }
}

/** 三栏回执的单一构造点：保证「已存在 / 已创建 / 需人工」与 hint 同步，格式永远一致。 */
function receipt({
  check,
  projectRoot,
  project,
  systemRoot,
  templatesDir,
  projectEntries,
  system,
  source,
  error,
  resolution,
  skeleton,
  skeletonCandidates,
  factsRecorded,
}) {
  const existed = summarize(projectEntries.filter((entry) => entry.status === 'exists'))
  const created = summarize(projectEntries.filter((entry) => entry.status === 'created' || entry.status === 'appended'))
  const manual = summarize(projectEntries.filter((entry) => entry.status === 'manual' || entry.status === 'would-append'))
  const wouldCreate = summarize(projectEntries.filter((entry) => entry.status === 'missing'))

  const lines = []
  if (check) {
    lines.push(
      wouldCreate.length === 0
        ? '检查结果：项目层该有的都在（只读检查，没有写任何文件）。'
        : `检查结果：缺 ${wouldCreate.length} 项，补全档（不带 check）会建这些；**本次只读、一个字节都没写**。`,
    )
  } else if (error) {
    // 拿不到根有两种：四档都没有值（`no-project-root`），和**有声明但读不懂 / 点名的项目目录不存在**
    // （G1 的拒绝路径）。两者的处理人都要看得出区别，所以后一种把 error 原文说出来。
    const refusedHere = resolution && resolution.source !== 'no-project-root'
    lines.push(
      refusedHere
        ? `这次没能开工：${error}（**没有退回 cwd**——有声明但读不懂时不换尺子）。`
        : '这次没能开工：拿不到可用的项目根目录（本会话 cwd 拿不到，也没传 projectRoot）。',
    )
  } else if (created.length === 0) {
    lines.push('检查并补全完毕：没有缺项，**已有文件一个字节都没改**。')
  } else {
    lines.push(`检查并补全完毕：新建 / 补全了 ${created.length} 项，**已有文件一个字节都没改**。`)
  }
  if (manual.length > 0) {
    lines.push(`需人工：${manual.map((entry) => entry.path).join('、')}。`)
  }
  if (!system?.ok) {
    lines.push(
      system?.exists
        ? `体系层缺：${system.missing.join('、')}（体系层只检查、不创建）。`
        : '体系层：体系根未配置（config.systemRoot / DSH_SYSTEM_ROOT / <home>/config.json 三处都没有值），判不出齐不齐。',
    )
  }
  // hint 只放一两句下一步（不再把整段正文拼进来：命令层会把 hint 显示一遍，
  // 早先 `lines.join('')` 的写法让同一条信息在回执里出现两次）。
  const nextStep = check
    ? '确认无误就再跑 `/initialize`（不带 check）执行补全。'
    : error && resolution && resolution.source !== 'no-project-root'
      ? '按回执里的原因先修（账本 / 目录 / 绑定），别指望它自己退回别的目录。'
      : manual.length > 0
        ? '先补「需人工」栏里的内容。'
        : '骨架已齐。'
  const systemStep = !system?.ok
    ? system?.exists
      ? `体系层缺 ${(system.missing || []).join('、')}（体系层只检查、不创建）。`
      : '体系根未配置，判不出体系层齐不齐（config.systemRoot / DSH_SYSTEM_ROOT / <home>/config.json）。'
    : ''
  const hint = [
    check ? '本轮只读：一个字节都没写。' : '',
    nextStep,
    '若本会话还没身份，用 `/register project` 注册（注册不要求骨架先存在）。',
    systemStep,
  ].filter(Boolean).join(' ')

  return {
    ok: !error,
    mode: check ? 'check' : 'apply',
    projectRoot: projectRoot || null,
    project: project || null,
    systemRoot: systemRoot || null,
    templatesDir: templatesDir || null,
    source: source ?? null,
    // G1 的解析事实（哪一档命中的、绑定是哪条、有没有账本错误）。既有字段一个都没动，
    // 只是多给一段只读信息：人工核对"为什么落在这个目录"时全靠它。
    resolution: resolution ?? null,
    existed,
    created,
    manual,
    wouldCreate,
    counts: { existed: existed.length, created: created.length, manual: manual.length, wouldCreate: wouldCreate.length },
    system: system ?? null,
    changed: check ? false : created.length > 0,
    error: error ?? null,
    hint,
    // 正文段落（结构化回执之外的人话摘要）；命令层按需引用，不再往 hint 里拼。
    notes: lines,
    // A+C（2026-11-12，只增字段）：这一轮**按哪个骨架位置**检查/补全的，以及有没有记进账本。
    // `skeleton.source` ∈ ledger / root / discovered / ambiguous / absent —— 人一眼能看出"这是账本记的，
    // 还是发现出来的（待确认），还是标准位置"。`factsRecorded.wrote` 说明这次有没有真的写账本。
    skeleton: skeleton ?? null,
    skeletonCandidates: Array.isArray(skeletonCandidates) ? skeletonCandidates : [],
    factsRecorded: factsRecorded ?? null,
  }
}

/** 「项目根都拿不到」时也要给三栏形状：把清单原样投影成待人工项。 */
function placeholderInventory() {
  return buildProjectInventory('')
    .concat([{ path: '.gitignore', kind: 'file', note: 'git 忽略清单' }])
    .map((entry) => ({
      path: entry.path,
      kind: entry.kind,
      note: entry.note,
      status: 'manual',
      statusNote: '拿不到项目根目录，无法检查（请确认本会话 cwd，或显式传 projectRoot）',
      createdAt: null,
    }))
}

/**
 * `/initialize` 的主逻辑（工具层与命令层共用一个实现）。
 *
 * @param {object} args        { check?, projectRoot? }（projectRoot 只是测试 / 脚本便利）
 * @param {object} exec        { agent }，agent.cwd 是本会话工作目录
 * @param {object} config      { systemRoot?, templatesDir?, project? }
 * @returns {Promise<object>}  三栏回执；**永不抛**。
 */
export async function runInitialize(args, exec, config = {}) {
  const at = nowIso()
  const check = args?.check === true || String(args?.check ?? '').trim().toLowerCase() === 'check'
  const systemRoot = resolveSystemRoot(config)
  const templatesDir = templatesDirOf(config, systemRoot)
  // cwd 来源优先级：命令层解析好的（`args.projectRoot` / `args.cwd`）> 执行器给的 `exec.cwd` >
  // Agent 上的 cwd。**真机实测 Agent 对象不带 cwd**（cwd 只由 workingDirectory 服务提供），
  // 所以只认 `exec.agent.cwd` 会静默退成「拿不到项目根」、把整份清单都报成需人工。
  const selfCwd = (() => {
    const direct = resolveRoot(args?.projectRoot) || resolveRoot(args?.cwd) || resolveRoot(exec?.cwd)
    if (direct) return direct
    try {
      return resolveRoot(exec?.agent?.cwd) || null
    } catch {
      return null
    }
  })()

  /**
   * 命令层传的是 `runInitialize({ projectRoot: cwd, cwd })` —— 那个 `projectRoot` 只是"这里的 cwd 就是它"，
   * 不是"主人显式指定了项目根"。两者相等时按 cwd 处理，否则档 1 永远命中：
   * G1 的绑定档（账本声明把 cwd 指向子目录）就再也进不去了，而"建错位置"正是这条要修的病。
   * 只在不相等（真正显式指定，测试 / 脚本）时才承认它是档 1；一个人都不传更不会命中。
   */
  const explicitRootArg = resolveRoot(args?.projectRoot)
  const cwdArg = resolveRoot(args?.cwd) || resolveRoot(exec?.cwd)
  const explicitRoot = explicitRootArg && cwdArg && explicitRootArg === cwdArg ? '' : explicitRootArg

  try {
    // G1：项目根走**四档**解析（显式 > 账本绑定 > `<systemRoot>/<项目>`（仅已存在）> cwd）。
    // `stateDir` 必须接进来：账本的默认位置由 `stateRoot()` 解析，部署配置通常不写这个键。
    const resolved = resolveProjectRootDetail({
      projectRoot: explicitRoot,
      systemRoot,
      project: config?.project,
      cwd: selfCwd,
      stateDir: config?.stateDir,
    })
    const projectRoot = resolved.root
    const system = inspectSystem(systemRoot)

    // 拒绝解析（有声明但读不懂 / 点名的项目目录不存在 / 同名项目多条绑定目录）：如实回报，
    // **不退回 cwd**（第三道保险）。清单仍给三栏形状，理由是那段 error 原文。
    if (!resolved.ok) {
      return receipt({
        check,
        projectRoot: null,
        project: resolved.project ?? null,
        systemRoot,
        templatesDir,
        projectEntries: placeholderInventory().map((entry) => ({ ...entry, statusNote: resolved.error || entry.statusNote })),
        system,
        source: resolved.source || 'no-project-root',
        error: resolved.error || 'project-root-unknown',
        resolution: resolved,
      })
    }

    const name = projectNameOf(projectRoot, config?.project)
    // A+C（2026-11-12）：骨架位置走**同一个**解析入口（`core/project-facts.js`），不再在这里硬编码。
    // 项目根已经由上面的四档解析好了，所以作为 `root` 显式传进去（不要让它再猜一遍根）；
    // 骨架本身仍然是"账本记的 > 受限深度发现 > 没找到"。
    const facts = resolveProjectFacts({
      project: config?.project,
      root: projectRoot,
      systemRoot,
      stateDir: config?.stateDir,
      discover: true,
    })
    // ≥2 个候选 ⇒ **绝不猜**：一个骨架文件都不写（在别人的骨架旁边再造一份，正是事故形态）。
    if (facts.skeletonSource === 'ambiguous') {
      const entries = buildProjectInventory(templatesDir, facts)
        .concat([{ path: '.gitignore', kind: 'file', note: 'git 忽略清单' }])
        .map((entry) => ({
          ...entry,
          status: 'manual',
          statusNote:
            `骨架位置有歧义（${facts.candidates.join('、')}）⇒ 不猜，一个字节都不写。` +
            '请确认骨架在哪一处在账本里记账（rememberProjectFacts），或在标准位置建骨架。',
        }))
      return receipt({
        check,
        projectRoot,
        project: name,
        systemRoot,
        templatesDir,
        projectEntries: entries,
        system,
        source: 'skeleton-ambiguous',
        error: `skeleton-ambiguous: ${facts.candidates.join('、')}`,
        resolution: resolved,
        skeleton: facts.skeleton ? { ...facts.skeleton, source: facts.skeletonSource } : null,
        skeletonCandidates: facts.candidates,
      })
    }
    const inventory = buildProjectInventory(templatesDir, facts)

    // 同名路径存在但不是目录（是个普通文件）：绝不能当「项目根已在」，更不能往里写。
    if (exists(projectRoot) && !isDirectory(projectRoot)) {
      const entries = inventory
        .concat([{ path: '.gitignore', kind: 'file', note: 'git 忽略清单' }])
        .map((entry) => ({ ...entry, status: 'manual', statusNote: '项目根位置上是个普通文件，不是目录——请人工处理' }))
      return receipt({
        check,
        projectRoot,
        project: name,
        systemRoot,
        templatesDir,
        projectEntries: entries,
        system,
        source: 'project-root-not-a-directory',
        error: 'project-root-not-a-directory',
        resolution: resolved,
      })
    }

    if (!exists(projectRoot)) {
      if (check) {
        const entries = inventory
          .concat([{ path: '.gitignore', kind: 'file', note: 'git 忽略清单' }])
          .map((entry) => ({ ...entry, status: 'missing', statusNote: '项目根还不存在，补全档会先建它' }))
        return receipt({ check, projectRoot, project: name, systemRoot, templatesDir, projectEntries: entries, system, source: 'ready', resolution: resolved })
      }
      try {
        fs.mkdirSync(projectRoot, { recursive: true })
      } catch (error) {
        const entries = inventory
          .concat([{ path: '.gitignore', kind: 'file', note: 'git 忽略清单' }])
          .map((entry) => ({ ...entry, status: 'manual', statusNote: `项目根建不出来：${messageOf(error)}` }))
        return receipt({
          check,
          projectRoot,
          project: name,
          systemRoot,
          templatesDir,
          projectEntries: entries,
          system,
          source: 'project-root-unavailable',
          error: messageOf(error),
        })
      }
    }

    const plans = inventory.map((entry) => inspectEntry(projectRoot, entry, { check, at, name }))
    plans.push(ensureGitignore(projectRoot, { check, at }))

    // ── A+C（2026-11-12）：「人确认一次才写账本」的那一次确认就在这里。
    // 为什么是 `/initialize` 补全档：这是**人主动跑**、而且刚刚真的按这个位置写了骨架的动作。
    // 反过来（只读的 `/state` 或"发现到一个候选"）**绝不**自动记账 —— 那是 C 方案的原话。
    // 记账失败不影响本次补全结果（回执里如实带 `factsRecorded`），因为骨架已经写好了。
    /* 2026-11-16（B6 真机验收抓到的）：**已确认的位置不许被"发现"出来的位置覆盖**。
       上一版无条件记账，于是对一个已用 `/project link` 确认过 `PROJECT.md` 在子目录的项目跑
       `/project fill`，会把账本里的骨架位置从 `model-manager-package` 改写回 `.`——一次补全就把
       人确认过的事实抹掉了，而回执还写"已登记"。
       现在的判据：只有骨架位置**不是账本给的**（`ledger`）时才记账（那是"人确认一次"的第一次）；
       已经由账本确认过 ⇒ 本轮只补文件，不动记录。 */
    let factsRecorded = null
    if (!check && facts.root && facts.skeletonSource !== 'ledger') {
      try {
        factsRecorded = rememberProjectFacts(config?.stateDir, {
          project: name,
          root: facts.root,
          skeleton: facts.skeleton
            ? {
                root: facts.skeleton.root,
                projectFile: facts.skeleton.projectFile,
                knowledgeFile: facts.skeleton.knowledgeFile,
                dirs: facts.skeleton.dirs,
              }
            : null,
          source: 'initialize',
          actorSessionId: String(exec?.agent?.id ?? '').trim() || null,
          confirmedAt: at,
        })
      } catch (error) {
        factsRecorded = { ok: false, reason: 'write-failed', message: messageOf(error), wrote: false }
      }
    }

    return receipt({
      check,
      projectRoot,
      project: name,
      systemRoot,
      templatesDir,
      projectEntries: plans,
      system,
      source: 'ready',
      resolution: resolved,
      skeleton: facts.skeleton ? { ...facts.skeleton, source: facts.skeletonSource } : null,
      skeletonCandidates: facts.candidates,
      factsRecorded,
    })
  } catch (error) {
    // 永不抛：任何意外都折成一条 ok:false 的三栏回执。
    return {
      ok: false,
      mode: check ? 'check' : 'apply',
      projectRoot: null,
      project: null,
      systemRoot,
      templatesDir,
      source: 'crash-guard',
      existed: [],
      created: [],
      manual: [],
      wouldCreate: [],
      counts: { existed: 0, created: 0, manual: 0, wouldCreate: 0 },
      system: null,
      changed: false,
      error: messageOf(error),
      hint: `检查过程出了意外（${messageOf(error)}），本次没有可用的结果；修好权限 / 路径后重试。`,
    }
  }
}

/** 项目短名：显式 project > 项目根目录名；都拿不到就回 'project'（骨架标题里用）。 */
function projectNameOf(projectRoot, project) {
  const explicit = String(project ?? '').trim()
  if (explicit) return explicit
  try {
    return path.basename(projectRoot) || 'project'
  } catch {
    return 'project'
  }
}

/**
 * 工具定义：`initialize_project`（宿主斜杠命令 `/initialize` 的执行体）。
 * 形状与 tools.js 的 tool() 完全一致，但**不 import tool()**——本模块要在最小假 ctx 下也能单测。
 */
export function buildInitializeTool(ctx, config = {}) {
  void ctx
  // 与 runInitialize 用同一套解析：回执里报的 templatesDir / 清单必须和真正读的一致。
  const systemRoot = resolveSystemRoot(config)
  const templatesDir = templatesDirOf(config, systemRoot)
  const inventory = buildProjectInventory(templatesDir)

  return {
    name: 'initialize_project',
    description:
      '**检查 / 补全一个项目的初始化清单**（项目材料补全的唯一实现，`/project fill` 与内部测试共用）。默认「补全」：' +
      '`PROJECT.md`（项目共同目标 / 约束 / 跨岗事项，兼容旧「当前状态」「下一步」）、`提案\\`、`.gitignore` 缺失条目，' +
      '**只补缺失、绝不覆盖已有文件**（.gitignore 只追加缺失的标准条目，不动已有内容）。`check:true` ＝ 只报告、**一个字节都不写**。' +
      '**知识库（KNOWLEDGE.md / KNOWLEDGE\\）与 projectlog\\ 已退出默认清单**（B6：知识库不是起步必需，projectlog 归 DSH skill）。' +
      '体系层（SYSTEM-OVERVIEW.md / PROJECT.md / templates\\ / _registry\\ / tools\\）**只检查、不创建**，缺什么报什么。' +
      '回执固定三栏：existed（已存在，一字未改）/ created（已创建）/ manual（需人工）。' +
      '模板一律按绝对路径复制（`<systemRoot>\\templates\\...`），模板缺失退最小骨架并标「需人工」；本工具**永不抛**。',
    parameters: {
      type: 'object',
      properties: {
        check: {
          type: 'boolean',
          description: 'true = 只报告不写盘（等价于 `/initialize check`）；缺省 / false = 只补缺失，绝不覆盖已有文件。',
        },
        projectRoot: {
          type: 'string',
          description: '可选：项目根目录（绝对路径优先）。不给则按「体系根\\项目名」或本会话 cwd 推。',
        },
      },
    },
    async execute(args, exec) {
      const plan = await runInitialize(args || {}, exec, config)
      // 附上本轮真正用的清单（只读信息，方便命令层/人工核对按哪份清单查的）。
      return { ...plan, inventory: [...inventory.map((entry) => entry.path), '.gitignore'] }
    },
  }
}

/**
 * 同一实现的别名：契约 §5 的集成只写了「import 新模块、export * from」，
 * 没冻死这个 builder 叫什么；两个名字都给，Lead 用哪个都不会 import 失败。
 */
export const buildBootstrapTool = buildInitializeTool
