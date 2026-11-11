/**
 * ⚠️ 本文件属于 **L3 宿主适配层**（内核解耦 wave5，2026-11-06 从 `lib/core/` 整文件搬来）。
 *
 * 为什么它不在 core：它需要宿主能力（`ctx`），而 `lib/core/` 是**只认账本与规则**的内核。
 * 搬家方式：**纯移动、零逻辑改动**——只重写相对 import 路径，其余逐字保留。
 *
 * 依赖方向：adapters → core 允许；**core → adapters 一行都不许**。
 * 原位置 `lib/core/menu.js` 保留了一个转发层，等最后的收口波把它删掉。
 */
/**
 * dsh-domain-bridge — v0.8.0 command menu bridge.
 *
 * Why this file exists: the six slash commands work as typed lines, but a typed line is hard to
 * remember. This module serves the two popup endpoints the client half needs:
 *   POST /api/dsh-domain-bridge/menu  {command, sessionId} -> {ok, options:[...]}
 *   POST /api/dsh-domain-bridge/run   {command, sessionId, input} -> {ok, kind, text}
 *
 * The menu is computed HOST-side from the same governance data the commands read (the ledger's duty
 * table via `dutiesOf` / the cwd), so the popup never invents state. A choice is executed by calling
 * the very same command definition — one implementation, two entry points.
 */

import { dutiesOf, projectOfCwd } from '../../core/identity.js'
import { resolveProjectForState } from '../../core/project-resolver.js'
import { dutyVerdictOf } from '../../core/shared.js'
import { callerCwd } from './commands.js'
import { wizardData, wizardHtml, runWizard } from './wizard.js'
import { buildStateSnapshot } from './state.js'
import { buildUiOpenPayload } from '../../core/ui-open.js'
import { warn } from './tools.js'
import { commandRetireGate } from '../../core/retire.js'
import { activePosts, readBook } from '../../core/posts.js'
import { stateRoot } from '../../core/shared.js'
import { catalogFromController, catalogFromLlm } from './session-factory.js'
import { listAgentPresets } from './presets.js'

/**
 * 宿主模型目录（async）。**只在 async 的路由上下文里调用**，结果塞进 `deps.modelCatalog`。
 *
 * 为什么不在 `buildMenuOptions` 里直接 await：那个函数是同步的，几十处测试都在同步调它；
 * 为了让一屏模型列表把它改成 async，代价是整套测试重写 —— 不值。
 * 所以取数放在 `/menu` 路由（本来就是 async），菜单只是**读**传进来的结果。
 *
 * 与 `list_models` 同一套取源顺序：`sessionController.modelCatalog()` → `ctx.llm` 兜底。
 * 永不抛；两份都拿不到 ⇒ `{ok:false, groups:[]}`，菜单如实说"拿不到目录，跟随当前会话"。
 */
async function safeModelCatalog(ctx) {
  const attempts = []
  try {
    const first = await catalogFromController(ctx, attempts)
    if (first && Array.isArray(first.groups) && first.groups.length) return { ok: true, ...first }
    const second = await catalogFromLlm(ctx, attempts)
    if (second && Array.isArray(second.groups) && second.groups.length) return { ok: true, ...second }
    return { ok: false, groups: [], source: (first && first.source) || (second && second.source) || 'none', attempts }
  } catch (error) {
    return { ok: false, groups: [], source: 'error', error: error?.message || String(error), attempts }
  }
}

/** 把模型目录摊成一行一个 `provider/model`（最多 24 行，避免一屏几十项）。 */
function modelRowsOf(catalog) {
  const rows = []
  const groups = catalog && Array.isArray(catalog.groups) ? catalog.groups : []
  for (const group of groups) {
    const provider = String((group && group.provider) || '').trim()
    const models = group && Array.isArray(group.models) ? group.models : []
    for (const model of models) {
      const id = String((model && (model.id || model.name)) || '').trim()
      if (!provider || !id) continue
      rows.push({ provider, model: id, name: String((model && model.name) || id) })
      if (rows.length >= 24) return rows
    }
  }
  return rows
}

const ROUTE_PREFIX = '/api/dsh-domain-bridge'

/**
 * 取服务：**先 ctx.get 再属性读**，且两条路都不许抛。
 * 属性读（`ctx.commands`）在失效的 fiber 上会直接抛 `cannot get required service … in inactive context`，
 * 而 `||` 右侧的兜底永远轮不到——v0.8.0~0.8.4 的 /run 与 /health 就是这么整个失败成 500/400 的。
 */
function serviceOf(ctx, name) {
  try {
    if (ctx && typeof ctx.get === 'function') {
      const viaGet = ctx.get(name)
      if (viaGet) return viaGet
    }
  } catch {
    /* fall through to the property read */
  }
  try {
    return ctx ? ctx[name] ?? null : null
  } catch {
    return null
  }
}

function shortId(value) {
  const text = String(value || '')
  return text.startsWith('session-') ? `sess-${text.slice(8, 16)}` : text || '(未知)'
}

/** 层序：体系 → 项目 → 岗位 → 未知殿后（与旧 `identityOf()` 的 `compareRows` 同一口径），层内按 key。 */
const LAYER_RANK = { system: 0, project: 1, domain: 2 }

function compareDutyRow(a, b) {
  const ra = LAYER_RANK[a.layer] ?? 9
  const rb = LAYER_RANK[b.layer] ?? 9
  if (ra !== rb) return ra - rb
  return String(a.key).localeCompare(String(b.key))
}

/**
 * 菜单要的身份视图 —— **只读 `dutiesOf(config)`**：账本 `posts.json` 是唯一真值，旧册只在迁移窗口里
 * 由 `dutiesOf` 内部兜底。
 *
 * 为什么不再直接读 `domains.json`（`readRegistrations` / `identityOf` / `loadDeclarations`）：两本账
 * 早会不同步，直接读旧册给出的是**错答案**（`/release` 曾因此退错人）；1.0 起身份只有一个读出口。
 * 这里的在任判定交给 `dutyVerdictOf()`（与工具回执同一份），菜单里的「我是谁」不会和回执打架。
 *
 * 返回：
 *   · `domains`  所有会话的**岗位层**行（菜单列表/交出/退役只看岗位层；体系/项目主会话另有两行）；
 *   · `mine`     这个会话自己的岗位层行；
 *   · `byKey`    `项目:岗位名` → 行（判「谁在任这个键」用，等价于旧 `registrations[key]` 的味道）；
 *   · `identity` 与旧 `identityOf(doc, sessionId)` 同形状（`roles` / `systemMain` / `projectMains`）——
 *                GUI 契约只加不改，所以字段名一个都不动。
 */
function dutyIndex(config, sessionId) {
  const book = dutiesOf(config)
  const all = []
  for (const rows of book.values()) {
    if (Array.isArray(rows)) all.push(...rows)
  }
  all.sort(compareDutyRow)

  const id = String(sessionId ?? '').trim()
  const own = id ? all.filter((row) => String(row.sessionId ?? '') === id) : []
  const verdict = dutyVerdictOf(own)
  const roles = verdict.dutyMatches.map(({ layer, key, project, domain }) => ({ layer, key, project, domain }))
  const projectMains = []
  for (const role of roles) {
    if (role.layer !== 'project') continue
    const project = String(role.project ?? '').trim().toLowerCase()
    if (project && !projectMains.includes(project)) projectMains.push(project)
  }
  const byKey = new Map()
  for (const row of all) byKey.set(row.key, row)
  const domainsOnly = (rows) => rows.filter((row) => (row.layer || 'domain') === 'domain')
  return {
    domains: domainsOnly(all),
    mine: domainsOnly(own),
    byKey,
    identity: { roles, systemMain: verdict.dutyLayers.includes('system'), projectMains },
  }
}

/** One menu: {ok, options:[{id,label,detail,badge,active,group,confirmation}]} */
/* 2026-11-11：`path` ＝ 二级内部的"我在第几屏"标记（客户端回传的字符串数组）。
   缺省第一屏。只有 `/handoff` 用到它（预设 → 是否顺手退役；逐项设置 → 身份/模式/权限）。 */
export function buildMenuOptions(ctx, deps, { command, sessionId, cwd, path = [] }) {
  const config = deps.config
  // 阶段 2：项目名走「绑定优先、cwd 兜底」；isSystemRoot 仍然只看 cwd 里有没有口径源文件
  // （那是"这个目录是不是体系根"的事实判断，与项目身份是两件事）。
  const cwdResolved = projectOfCwd(cwd)
  const projectName = resolveProjectForState(deps && deps.config ? deps.config.stateDir : '', cwd).project || null
  const project = { project: projectName, isSystemRoot: cwdResolved.isSystemRoot }
  // 身份/在任表只有一个出口：dutiesOf(config)（账本优先；旧册只在迁移窗口里兜底）。
  const duties = dutyIndex(config, sessionId)
  const identity = duties.identity
  const domains = duties.domains
  const byKey = duties.byKey

  /**
   * 账本里的**活跃岗位**（含空岗）。
   *
   * 为什么不能复用上面的 `duties`：`dutiesOf()` 是"谁在任"的表，**空岗天然不在里面**
   * （没人持有的岗位没有 sessionId 可挂）。而 /newpost /unpost 的整个意义就是"对空岗做事"，
   * 所以这两处必须直接读账本。读不懂就当没有（并 warn），绝不让菜单崩。
   */
  const activePostRows = (() => {
    try {
      const read = readBook(stateRoot(deps && deps.config ? deps.config.stateDir : ''))
      if (!read || read.ok !== true || !read.book) return []
      return activePosts(read.book).map((post) => ({
        postId: post.postId,
        key: `${post.project}:${post.name}`,
        project: post.project,
        name: post.name,
        layer: post.layer,
        sessionId: post.ownerSessionId || null,
      }))
    } catch (error) {
      warn(`menu: 读活跃岗位失败（${error?.message || String(error)}）⇒ 空岗类菜单按"没有空岗"呈现`)
      return []
    }
  })()
  const vacantPosts = activePostRows.filter((row) => !row.sessionId)

  const group = (name, label) => ({ name, label })
  /**
   * 一行菜单项。
   *
   * ★ v1.4（2026-11-07 快捷菜单并入）★ `action` 字段：把"这行点下去有没有动作"从 `id` 里解耦出来。
   *
   * 为什么必须加：以前 `id === ''` 同时表示两件事——
   *   ① 只读信息（「看我现在是谁」「体系主已由 sess-xxx 在任」）；
   *   ② 执行裸命令（「退役当前会话」「补全骨架」＝ `/cmd` 不带参数）。
   * 页面**没法从 id 区分**这两类，快捷菜单只能保守地把 id==='' 全当只读 ⇒
   * 「退役当前会话」这类真动作被误伤成不可点。
   *
   * 现在：`action` 显式声明可执行性，缺省按 `id !== ''` 推（**向后兼容**，老调用点一字不改）。
   * 页面按 `action` 判，不再猜 id。
   *
   * ⚠️ 加字段不改 id：`/run` 仍然拿 id 当 rawInput，`id:''` 仍然等于"执行裸命令"。
   */
  const option = (id, label, detail, extra = {}) => {
    const act = extra && typeof extra.action === 'boolean' ? extra.action : String(id ?? '') !== ''
    const rest = { ...extra }
    delete rest.action
    return { id, label, ...(detail ? { detail } : {}), action: act, ...rest }
  }

  // ── v0.8.5（菜单 A）：每条命令**零键入**——参数全部由宿主侧按真实状态算成行；
  // 需要"再问一次"的地方用宿主原生的 confirmation 浮层（第二级），不再要求人打参数。
  if (command === 'register') {
    const systemKey = projectName ? `${projectName}:system` : null
    const isSystemRoot = !!(project && project.isSystemRoot)
    // 在任者一律从账本的在任表里查（旧代码读 `registrations[key]`；1.0 主会话也是账本里的一个岗）。
    const ownerOfKey = (key) => (key && byKey.get(key) ? byKey.get(key).sessionId : null)
    const systemOwner = ownerOfKey(systemKey)
    const projectKey = projectName ? `${projectName}:main` : null
    const projectOwner = ownerOfKey(projectKey)
    const myDomains = duties.mine

    const options = [
      option('', '看我现在是谁', identity.roles.length || myDomains.length ? `已注册：${identity.roles.length} 个身份 / ${myDomains.length} 个岗位` : '还没注册任何身份', {
        group: group('identity', '身份 · 只读'),
        /* 只读：点它等于 `/register` 裸跑（读一屏身份）。**有动作**（会真的执行一次），
           但产出只是信息，所以归到"可执行"，不做成灰行。 */
        action: true,
      }),
    ]

    // 顺序约定：注册在前、初始化在后。目录里没有 SYSTEM-OVERVIEW.md 时不再拒绝，
    // 改成走一次确认（id 带 --confirm），用于"新体系根还没建骨架"的引导期。
    // v1.2（2026-10-29 · 奥卡姆）：删除一切「接手 / takeover」快捷。体系主已有人时只显示谁在任，
    // 换人一律走正规 /handoff（换届），不再提供"成为体系主（接手 X）"这类强制接手。
    /* 2026-11-11（用户）：「查看身份与所在岗位」里**不许有认领动作**。
       以前这里的 id 是 `system` / `project` / `domain <key>`，点一下就真执行认领 ——
       "只读面板"里混进了写动作。现在一律 `action:false`，只回答"谁在任"；
       认领走 `/claim`，换人走 `/handoff`。 */
    options.push(
      option('', systemOwner === sessionId ? '体系主：是我' : systemOwner ? `体系主：${shortId(systemOwner)} 在任` : '体系主：无主',
        systemOwner === sessionId ? '' : systemOwner ? '换人走 /handoff' : isSystemRoot ? '空着；认领用 `/claim system`' : '空着；这个目录还不是体系根（缺 SYSTEM-OVERVIEW.md）', {
          group: group('system', '体系层'),
          action: false,
          active: systemOwner === sessionId,
        }),
    )
    options.push(
      option('', projectOwner === sessionId ? `项目主：是我（${projectName || '?'}）` : projectOwner ? `项目主：${shortId(projectOwner)} 在任` : `项目主：无主（${projectName || '推不出项目'}）`,
        projectOwner === sessionId ? '' : projectOwner ? '换人走 /handoff' : '空着；认领用 `/claim main`', {
          group: group('project', '项目层'),
          action: false,
          active: projectOwner === sessionId,
        }),
    )

    for (const row of domains) {
      const mine = row.sessionId === sessionId
      options.push(
        option('', mine ? `${row.key}：我在任` : `${row.key}：${shortId(row.sessionId)} 在任`, '', {
          group: group('domain', '岗位层 · 已有岗位'),
          action: false,
          active: mine,
        }),
      )
    }
    options.push(
      // F2（2026-11-09）：这一行以前带一个**不存在的岗位名当 id**，客户端还专门拦它、
      // 提示"该能力尚未就绪"。但那句话本身也是错的：真正开岗的命令早就有了（`/post`）。
      // 所以改成一个**没有动作的行**（`action:false`），文案指向 `/post`；`/register` 只负责认领空岗。
      // 同一组里还留着原来的空组标签，是为了让"新岗位"这块在菜单上仍然成组出现（不再有可点的死行）。
      // 注：本文件里那个旧 id 已经**一个字都不留**（验收口径是"零命中"），历史只写在这里。
      option('', '开一个新岗位', '开岗请用 `/post <项目:岗位>`；认领空岗用 `/claim`', {
        action: false,
        group: group('domain-new', '岗位层 · 新岗位'),
      }),
    )
    return { ok: true, options }
  }

  if (command === 'initialize') {
    return {
      ok: true,
      options: [
        option('check', '先检查（只报告，不写盘）', cwd || '', { group: group('check', '第一步 · 只读') }),
        option('', '补全骨架（只补不改）', '缺什么建什么；已有文件一字不动', {
          group: group('build', '第二步 · 写盘'),
          /* 裸命令（`/initialize` 不带参数）—— id 是空的，但它**有动作** */
          action: true,
          confirmation: {
            title: '确认在这个目录补全骨架？',
            description: `${cwd || '(cwd 未知)'}：会补齐 PROJECT.md / KNOWLEDGE.md / KNOWLEDGE\\ / 提案\\ / projectlog\\ / .gitignore。已有文件一个字都不改。`,
            confirmLabel: '确认补全',
            cancelLabel: '取消',
            acknowledgeLabel: '我知道缺什么建什么',
          },
        }),
      ],
    }
  }

  if (command === 'handoff') {
    const layer = identity.roles.length ? identity.roles[0].layer : 'project'
    const layerWord = layer === 'system' ? '体系主' : layer === 'project' ? '项目主' : '岗位'
    /* ── 2026-11-11（用户）：交接改成分屏，并且「逐项设置」真的能逐项选 ─────────
       用户两条原话：
         · 「交接成功后便退役应该在选定交接后出现，而不是在选定交接之前」
         · 「逐项设置内没有选项」
       以前 `retire=now` 和两个预设并列在同一屏；而 "wizard" 只是执行 `/handoff wizard`、
       回一个网页地址，所以面板里只剩一行"已执行"。
       现在用 `path`（客户端回传的下一屏标记）分屏：每一屏只问一件事，最后一屏才给动作。
       不在协议外硬造状态——`path` 就是个字符串数组，后端按它渲染当前这一屏。 */
    const p = Array.isArray(path) ? path.filter((s) => typeof s === 'string') : []
    const step = String(p[0] || '')

    if (!step) {
      return {
        ok: true,
        options: [
          // 2026-11-11 用户拍板：「直接建」收敛成两个预设，差别只有 agent 预设与沙箱权限。
          option('preset:wizard', '逐项设置参数', '一层层选：身份 → 模式 → 沙箱权限，最后一屏确认才建', {
            group: group('wizard', '推荐 · 亲手改参数'),
            enter: true,
            path: ['wizard'],
          }),
          option('preset:standard', '标准预设 · 建接任会话', 'agent 预设 standard；模型跟随当前会话；沙箱＝工作区内（不能写工作区外）', {
            group: group('who', `交给谁 · 按你现在的身份（${layerWord}）`),
            enter: true,
            path: ['preset:standard'],
          }),
          option('preset:cordis', '创造预设 · 建接任会话', 'agent 预设 cordis；模型跟随当前会话；沙箱＝完全权限（可写本机任意路径）', {
            group: group('who', `交给谁 · 按你现在的身份（${layerWord}）`),
            enter: true,
            path: ['preset:cordis'],
          }),
        ],
      }
    }

    /* 逐项设置：身份 → 模式 → 沙箱权限 → 确认。每屏只问一件事。 */
    if (step === 'wizard') {
      const rest = p.slice(1)
      const seg = (prefix) => {
        const hit = rest.find((s) => s.startsWith(prefix))
        return hit ? hit.slice(prefix.length) : ''
      }
      const layerKey = seg('layer:')
      const mode = seg('mode:')
      const perm = seg('perm:')
      const model = seg('model:')
      const push = (pathSeg, label, detail, groupName, groupLabel) =>
        option(pathSeg, label, detail, { group: group(groupName, groupLabel), enter: true, path: ['wizard', ...rest, pathSeg] })

      if (!layerKey) {
        const roles = identity.roles || []
        if (!roles.length) {
          return {
            ok: true,
            options: [
              option('', '你现在没有在任身份', '先去「认领岗位」认领一个空岗，或让上级用「交接」把它交给你', {
                action: false,
                group: group('w1', '逐项设置 · ① 用哪个身份'),
              }),
            ],
          }
        }
        return {
          ok: true,
          options: roles.map((role) => {
            const word = role.layer === 'system' ? '体系主' : role.layer === 'project' ? '项目主' : '岗位负责人'
            return push(`layer:${role.key}`, `${word} · ${role.key}`, '用这个身份交接出去', 'w1', '逐项设置 · ① 用哪个身份')
          }),
        }
      }
      if (!mode) {
        /* ② 屏改成**动态列出宿主预设**（用户：应该还能选 PTC 等）。
           以前写死 standard / cordis 两个 —— 宿主加了预设菜单也不知道，那是"两个真值"的另一种形态。 */
        const presets = listAgentPresets()
        const rows = presets.items.length
          ? presets.items
          : [{ id: 'standard', name: '标准', description: '', source: 'fallback' }]
        const tail = presets.scanned ? '' : '（宿主预设目录没扫到，这里给的是已知内置名单）'
        return {
          ok: true,
          options: rows.map((row) =>
            push(
              `mode:${row.id}`,
              `② ${row.name || row.id}`,
              `${row.description || `agent 预设 ${row.id}`}${tail}`,
              'w2',
              '逐项设置 · ② 用哪个 agent 预设',
            ),
          ),
        }
      }
      if (!perm) {
        /* 2026-11-11（用户）：「沙箱权限应该还能选择只读」——补第三档。
           三档都是宿主的真实 vocabulary，不新造档位名。`danger-full-access` 仍是最危险的一档，
           选中它时确认区会再问一次（G-07：永不作缺省）。 */
        return {
          ok: true,
          options: [
            push('perm:read-only', '③ 只读', '接任者只能看不能写（连自己的工作区也改不了）', 'w3', '逐项设置 · ③ 沙箱权限'),
            push('perm:workspace-write', '③ 工作区内可写', '接任者只能在自己的工作区里改文件（默认、较稳）', 'w3', '逐项设置 · ③ 沙箱权限'),
            push('perm:danger-full-access', '③ 完全权限（危险）', '接任者可写本机任意路径，也能免审批执行 —— 只有确实需要时才选它', 'w3', '逐项设置 · ③ 沙箱权限'),
          ],
        }
      }
      /* ④ 模型：跟随当前会话 / 从宿主模型目录里挑一个。
         目录由 `/menu` 路由预先取好塞进 `deps.modelCatalog`（本函数是同步的，这里不能 await）。
         拿不到目录就只留「跟随」这一项，并**如实说明**拿不到，而不是假装有列表。 */
      if (!model) {
        const rows = modelRowsOf(deps && deps.modelCatalog)
        const inherit = push(
          'model:inherit',
          '④ 跟随当前会话（默认）',
          '不指定模型：接任者沿用组织默认，最省事也最不容易配错',
          'w4',
          '逐项设置 · ④ 用哪个模型',
        )
        if (!rows.length) {
          return {
            ok: true,
            options: [
              inherit,
              option('', '拿不到宿主的模型目录', '这一屏只能选「跟随当前会话」；要指定模型请直接 `/handoff model=provider/model`', {
                action: false,
                group: group('w4x', '逐项设置 · ④ 用哪个模型'),
              }),
            ],
          }
        }
        return {
          ok: true,
          options: [
            inherit,
            ...rows.map((row) =>
              push(`model:${row.provider}/${row.model}`, `④ ${row.name}`, `${row.provider}/${row.model}`, 'w4', '逐项设置 · ④ 用哪个模型'),
            ),
          ],
        }
      }

      /* ⑤ 标题（2026-11-11 用户：模型 / 标题都要能在这里填）。
         标题是**自由文本**，选择列表装不下 ⇒ 这屏给两行：
           · 「不设标题」＝普通 enter 行（path 里放一个空的 `title:` 段）
           · 「自定义标题」＝带 `input` 声明的行，客户端把它渲染成输入框；
             提交时把 `input.pathPrefix + 值` 拼进 path 的下一段。
         值原样透传（不清洁、不替换空格）；最终执行时走 `params` 而不是拼进命令行，
         原因见 `runCommandLine` 上方那段注释（宿主执行器只吃命令行文本，会被空白切碎）。 */
      const hasTitle = rest.some((s) => s.startsWith('title:'))
      if (!hasTitle) {
        return {
          ok: true,
          options: [
            option('title:', '⑤ 不设标题（默认）', '接任者的标题由宿主自动生成，通常是「[岗位] 时间 · 任务首句」', {
              group: group('w5', '逐项设置 · ⑤ 标题'),
              enter: true,
              path: ['wizard', ...rest, 'title:'],
            }),
            option('', '⑤ 自定义标题', '在下面的输入框里写，回车确认；留空等于不设', {
              group: group('w5', '逐项设置 · ⑤ 标题'),
              /* 这一行不是动作：它带的是输入控件，客户端见到 `input` 就渲染成输入框 */
              action: false,
              input: {
                placeholder: '比如：ASR 岗位接任',
                submitLabel: '用这个标题',
                pathPrefix: 'title:',
              },
            }),
          ],
        }
      }
      const titleValue = seg('title:')

      const presetName = (listAgentPresets().items.find((row) => row.id === mode) || {}).name || mode
      const modelPart = model && model !== 'inherit' ? ` model=${model}` : ''
      const modelWord = modelPart ? `模型 ${model}` : '模型跟随当前会话'
      const titleWord = titleValue ? `标题「${titleValue}」` : '标题自动生成'
      const base = `key=${layerKey} preset=${mode} perm=${perm}${modelPart}`
      return {
        ok: true,
        options: [
          option(base, '⑥ 就这么建', `${layerKey} ｜ ${presetName} ｜ 沙箱 ${perm} ｜ ${modelWord} ｜ ${titleWord}`, {
            group: group('w6', '逐项设置 · ⑥ 建它'),
            action: true,
            /* 标题走结构化 params：命令行那条路会被空白切碎（见 runCommandLine 上方注释）。 */
            ...(titleValue ? { params: { title: titleValue } } : {}),
            confirmation: {
              title: '确认按这组参数新建接班会话？',
              description:
                `${layerKey} ｜ ${presetName} ｜ 沙箱 ${perm} ｜ ${modelWord} ｜ ${titleWord}。` +
                '会新建一条会话、把交接任务排进去、并把在任身份转给它。**建成功后你会自动退役**（交出岗位 + 写退役记录，不降沙箱）。',
              confirmLabel: '确认新建',
              cancelLabel: '取消',
              acknowledgeLabel: '我知道建成功后我会自动退役',
            },
          }),
          /* 2026-11-11（用户）：交接成功即自动退役，「顺手退役我」这个选项**整条删除**。
             理由：release 与 retire 收敛之后，"交接完还要不要退"不是用户要回答的问题——
             建成功就退，建失败什么都不动。少一次选择，少一次误解。 */
        ],
      }
    }

    /* 预设的第二屏：**选定方式之后**才问要不要顺手退役（用户指出它不该和方式并列）。 */
    const isStd = step !== 'preset:cordis'
    const baseArgs = isStd ? '' : 'preset=cordis perm=danger-full-access'
    const presetWord = isStd ? '标准预设' : '创造预设'
    return {
      ok: true,
      options: [
        option(baseArgs, `② 就用${presetWord}交接`, isStd ? 'agent 预设 standard；沙箱＝工作区内' : 'agent 预设 cordis；沙箱＝完全权限', {
          group: group('go', '② 建它'),
          action: true,
          confirmation: {
            title: `确认用「${presetWord}」新建接班会话？`,
            description: isStd
              ? '会新建一条会话、把交接任务排进去、并把在任身份转给它。**建成功后你会自动退役**（交出岗位 + 写退役记录，不降沙箱）。'
              : 'agent 预设 cordis ＋ danger-full-access ＝ 该会话可写本机任意路径。**建成功后你会自动退役**。',
            confirmLabel: isStd ? '确认新建' : '确认创建',
            cancelLabel: '取消',
            acknowledgeLabel: isStd ? '我知道前任仍在任' : '我知道这是最高权限',
          },
        }),
        /* 2026-11-11（用户）：预设路径同样**不再提供**「建完就退役我」——
           交接成功即自动退役，见 commands.js 的 handoff 成功分支。 */
      ],
    }
  }

  if (command === 'retire') {
    const mine = duties.mine
    return {
      ok: true,
      options: [
        option('', '退役当前会话', '交出它那个岗位 + 写退役记录 + 标题加（已退役）；**不降沙箱权限**，不删历史。要回来再认领一个岗位就行', {
          group: group('retire', '退役'),
          /* 裸命令：`/retire` 不带参数。这一行必须 action:true ——
             快捷菜单靠它区分"只读信息"和"真能点的动作"。 */
          action: true,
          confirmation: {
            title: '确认退役？',
            description: '退役后插件介导的投递会被拦下；要找回这个窗口需要人工点开。退役≠删除，历史仍在。',
            confirmLabel: '确认退役',
            cancelLabel: '取消',
            acknowledgeLabel: '我知道退役≠删除，历史仍在',
          },
        }),
      ],
    }
  }

  if (command === 'release') {
    // v0.8.20：岗位级释放（`/release <项目:岗位>`）。只列**我持有的**岗位——别人的岗位点了必被拒，
    // 列出来只会让人以为面板坏了；要换人的路在 claim（交接）那一边。
    // 每行的 id 就是 `/release` 的 rawInput（岗位键），`/run` 会原样拼成 `/release <岗位键>`。
    const mine = duties.mine
    if (mine.length === 0) {
      return {
        ok: true,
        options: [
          option('', '你现在没有可交出的岗位', '只有岗位负责人本人能交出自己持有的岗位；别人的岗位只能由对方自己 /release（或走 claim 交接）', {
            group: group('release', '交出岗位 · 只读'),
            /* 纯提示行：id 为空且**没有动作**，快捷菜单会跳过它 */
            action: false,
          }),
        ],
      }
    }
    return {
      ok: true,
      options: mine.map((row) =>
        option(row.key, `交出 ${row.key}`, '只交出这个岗位，会话继续：不撤注册、不按会话暂停、不改标题（会写墓碑）', {
          group: group('release', '交出岗位 · 只交出这一个，会话继续'),
          confirmation: {
            title: `确认只交出 ${row.key}？`,
            description:
              '只会删掉这一条在任声明并写下墓碑（terminatedAt / terminatedBy）。**你的会话继续在岗**：' +
              '不撤注册、不按 session 级暂停、标题不改。要连会话一起收掉请用 /retire。',
            confirmLabel: '确认只交出这个岗位',
            cancelLabel: '取消',
            acknowledgeLabel: '我知道会话会继续在岗',
          },
        }),
      ),
    }
  }

  // ── v1.3（2026-11-07 快捷菜单适配）：下面三条以前**没有菜单面**。
  //    指令面十条、菜单面只有五条 ⇒ `/newpost` `/unpost` `/deretire` 只能手打命令，
  //    点击式入口里根本不存在。菜单是"同一条命令的第二个入口"，缺一条就等于用户必须背一条命令的拼写。
  //
  //    ⚠️ 三条的形状都是**"拿一个已存在的岗位键当唯一参数"**，所以菜单能完美覆盖：
  //    每行的 `id` 就是岗位键，`/run` 会原样拼成 `/<命令> <岗位键>`。
  //    **`/post` 刻意不在这里**：它要一个"还不存在的岗位名"，菜单无从选择；
  //    给它编一排假选项只会让点击后的回执全是用法错误。它保持"直接执行"（hub 带 input 调 /run）。
  if (command === 'newpost') {
    const vacant = vacantPosts
    if (!vacant.length) {
      return {
        ok: true,
        options: [
          option('', '现在没有空岗可接', '先 /post 开一个空岗，再用这条新建会话去认领它（建会话本身不记账，认领才记账）', {
            group: group('vacant', '空岗 · 只读'),
            /* 纯提示行：没有可执行对象 */
            action: false,
          }),
        ],
      }
    }
    return {
      ok: true,
      options: vacant.map((row) =>
        option(row.key, `建会话并认领 ${row.key}`, '新建一条会话、把开工任务排给它，再由这条命令以你的身份代它认领这个空岗', {
          group: group('vacant', '空岗 · 需要一条新会话'),
          confirmation: {
            title: `确认新开一条会话去接 ${row.key}？`,
            description: '会新建会话并把开工任务排进去，然后代它认领这个空岗。建会话失败则什么都不动（不会留下半个状态）。',
            confirmLabel: '确认新建并认领',
            cancelLabel: '取消',
            acknowledgeLabel: '我知道会多一条会话',
          },
        }),
      ),
    }
  }

  // ── 2026-11-11：一级目录的「认领岗位」独立分支。
  //
  // 二级每行的 id 是**岗位键**，点它＝执行 `/claim <岗位键>`（`commands.js` 的 `claimCommand`；
  // 2026-11-11 才补上这条命令 —— 在此之前从这一行点下去执行的是一条不存在的命令，是死入口）。
  // 一级目录的 id 用 `claim` 而不是 `register domain`：它必须是命令名
  // （menu.test 14-8 会拿它回跑 buildMenuOptions）。
  if (command === 'claim') {
    const vacant = vacantPosts
    if (!vacant.length) {
      return {
        ok: true,
        options: [
          option('', '现在没有空岗可认领', '所有岗位都有人在任。要先开岗（对体系 · 开新岗位），才能认领', {
            group: group('claim', '空岗 · 只读'),
            action: false,
          }),
        ],
      }
    }
    return {
      ok: true,
      options: vacant.map((row) =>
        option(row.key, `认领 ${row.key}`, '把这个空岗认领到自己名下（1.0：认领即写账本，立即生效）', {
          group: group('claim', '可认领的空岗'),
          confirmation: {
            title: `确认认领 ${row.key}？`,
            description: '认领后你就成为这个岗位的负责人。一个会话最多占一个岗位（公理二）——你若有在任岗位，认领会失败。',
            confirmLabel: '确认认领',
            cancelLabel: '取消',
            acknowledgeLabel: '我知道认领后要在岗履职',
          },
        }),
      ),
    }
  }

  // ── 2026-11-11（用户点名）：「让岗位换人」与「让某个会话交接」是**同一条命令的两个入口**。
  //
  // 与「交接」的区别（用户原话把两者分属两块）：
  //   交接           = 对我自己：**新建**一条会话，把在任身份转给它
  //   让岗位换人     = 对体系：先选**岗位**，再指定目标会话，不建新会话
  //   让某个会话交接 = 对体系：先选**来源会话**，再指定目标会话（同一个动作，切入顺序反过来）
  // 命令层落地＝ `/transfer <岗位键> <目标>` 与 `/transfer by-session <来源> <目标>`
  // （底层都是 `handoffPost` 原语；旧注释里写的 `/handoff target=<id>` 那条路在 1.0 是明确拒绝的）。
  if (command === 'transfer' || command === 'transfer:session') {
    const bySession = command === 'transfer:session'
    const held = activePostRows.filter((row) => row.sessionId)
    if (!held.length) {
      return {
        ok: true,
        options: [
          option(
            '',
            bySession ? '现在没有会话在任，没有可交接的对象' : '现在没有在任的岗位可转',
            bySession
              ? '「让某个会话交接」需要先有会话在任；空岗请用「认领岗位」'
              : '「让岗位换人」转的是**有负责人**的岗位；空岗请用「认领岗位」',
            { group: group('transfer', '在任岗位 · 只读'), action: false },
          ),
        ],
      }
    }
    if (bySession) {
      /* 按来源会话归并。公理二下一个会话只有一个岗；真出现多个就如实列出来
         （命令层遇到多岗会拒绝并让人逐条转，不替人挑一个）。 */
      const bySid = new Map()
      for (const row of held) {
        const sid = String(row.sessionId)
        if (!bySid.has(sid)) bySid.set(sid, [])
        bySid.get(sid).push(row)
      }
      return {
        ok: true,
        options: [...bySid.entries()].map(([sid, rows]) =>
          option(`by-session ${sid}`, `让 ${shortId(sid)} 交出 ${rows.map((r) => r.key).join('、')}`, '选中后还需要指定目标会话；同一个会话最多一个岗位', {
            group: group('transfer', '选一个来源会话'),
            confirmation: {
              title: `确认让 ${shortId(sid)} 的岗位换人？`,
              description: '会把该会话持有的岗位改成你指定的负责人。目标会话必须**没有**在任岗位（公理二）。原负责人不会被退役。',
              confirmLabel: '继续选目标会话',
              cancelLabel: '取消',
              acknowledgeLabel: '我知道这会改账本里的负责人',
            },
          }),
        ),
      }
    }
    return {
      ok: true,
      options: held.map((row) =>
        option(`${row.key}`, `把 ${row.key} 转给别的会话`, `现负责人 ${shortId(row.sessionId)}；选中后指定目标会话（不新建会话）`, {
          group: group('transfer', '选一个在任岗位'),
          confirmation: {
            title: `确认让 ${row.key} 换人？`,
            description: '会把该岗位的负责人改成你指定的会话。目标会话必须**没有**在任岗位（公理二）。原负责人不会被退役。',
            confirmLabel: '继续选目标会话',
            cancelLabel: '取消',
            acknowledgeLabel: '我知道这会改账本里的负责人',
          },
        }),
      ),
    }
  }

  if (command === 'unpost') {
    const vacant = vacantPosts
    if (!vacant.length) {
      return {
        ok: true,
        options: [
          option('', '现在没有空岗可终结', '终结只对**空岗**生效；有负责人的岗位要先让它 release 成空岗', {
            group: group('vacant', '空岗 · 只读'),
            /* 纯提示行：没有可终结的对象 */
            action: false,
          }),
        ],
      }
    }
    return {
      ok: true,
      options: vacant.map((row) =>
        option(row.key, `终结空岗 ${row.key}`, '写墓碑：名字退出活跃集合，postId 永不复用，历史保留', {
          group: group('vacant', '终结 · 不可撤销'),
          confirmation: {
            title: `确认终结 ${row.key}？`,
            description: '终结之后不可撤销：这个名字会退出活跃岗位，同一个 id 也不会再被分配。同名要重新开必须显式确认。体系主岗一律不许终结。',
            confirmLabel: '确认终结',
            cancelLabel: '取消',
            acknowledgeLabel: '我知道这是不可逆的',
          },
        }),
      ),
    }
  }

  /* 2026-11-11（用户）：面上不说「代退役 / 代操作」——那是后端名字。
     label 从"对谁做了什么"写：让某个会话退出体系。 */
  if (command === 'deretire') {
    const mineId = String(sessionId ?? '')
    const others = activePostRows.filter((row) => row && row.sessionId && String(row.sessionId) !== mineId)
    if (!others.length) {
      return {
        ok: true,
        options: [
          option('', '现在没有可以让别人退役的岗位', '这个动作只对「别人持有的岗位」生效；你自己退役用 `/retire`', {
            group: group('others', '让某个会话退役 · 只读'),
            action: false,
          }),
        ],
      }
    }
    return {
      ok: true,
      options: others.map((row) =>
        option(row.key, `让 ${shortId(row.sessionId)} 退出体系`, `它现在是 ${row.key} 的负责人；会交出这个岗位，并给它记一条退役记录`, {
          group: group('others', '让某个会话退役 · 需要覆盖权限'),
          confirmation: {
            title: `确认让 ${shortId(row.sessionId)} 退出体系？`,
            description: '靠权限判定（体系主 / 同项目项目主），**没有 force**。无权限会被原语拒绝，届时不会改动任何东西。',
            confirmLabel: '确认让它退役',
            cancelLabel: '取消',
            acknowledgeLabel: '我知道这会影响另一个会话的任职',
          },
        }),
      ),
    }
  }

  // 1.0（2026-11-03）：`/pause` / `/resume` / `/pause-all` 三条命令已随「暂停」能力一起下线
  // （`buildCommandDefs` 现在是十条：register/initialize/handoff/retire/release/post/spawn/newpost/unpost/deretire；
  //   2026-11-09 起 `/spawn` 加入、`/newpost` 保留成它的别名），
  // 没有任何命令能呼出下面那几段菜单 ⇒ 整段删除；不是"忘了搬"，是能力本身不存在了。

  // ── v1.4（2026-11-07 快捷菜单并入本分支）：`command` 为空 ⇒ 返回**一级目录**
  //
  // 为什么放在后端而不是前端硬编码：目录里有"这条命令有没有菜单分支""当前身份能不能用"
  // 这些只有后端知道的事实。前端写死一份清单，后端一改就又变成两套口径（这项目已经踩过）。
  //
  // 每一条 = 一个入口。**2026-11-11 用户拍板改分组轴**：
  // 从"管什么"（身份/换届/离职/骨架/空岗）改成**"对谁"**——`session`（管我这个会话）
  // 与 `system`（管岗位本身和别的会话）。旧轴的问题：同一个「对体系」的动作被拆到
  // 换届、空岗两处，而「对别人」和「对自己」又混在同一个"离职"里。
  if (!command) {
    const layerWord = identity.roles.length
      ? { system: '体系主', project: '项目主' }[identity.roles[0].layer] || '岗位负责人'
      : '无在任身份'
    const catalog = [
      // ── 对会话 ────────────────────────────────────────────────────
      { cmd: 'register', label: '查看身份与所在岗位', detail: `现在：${layerWord}`, group: group('session', '对会话') },
      { cmd: 'claim', label: '认领岗位', detail: '把一个空岗认领到自己名下', group: group('session', '对会话') },
      { cmd: 'handoff', label: '交接', detail: '把在任身份交给一条新会话；建成功你就自动退役', group: group('session', '对会话') },
      { cmd: 'retire', label: '退役', detail: '交出它那个岗位 + 写退役记录；不降沙箱，再认领一个岗位就回来', group: group('session', '对会话') },
      // ── 对体系 ────────────────────────────────────────────────────
      { cmd: 'post', label: '开新岗位', detail: '建空岗，或在二级里选"建会话并认领接岗"', group: group('system', '对体系') },
      { cmd: 'transfer', label: '让岗位换人', detail: '先选岗位，再指定目标会话（不建新会话）', group: group('system', '对体系') },
      /* 同一个命令的**第二个入口**，视角反过来：先选来源会话，再选目标会话。
         用 `alias` 区分（一级目录的 id 是 `transfer:session`，客户端拿 alias 做去重键）。
         为什么必须有两个入口：用户九条清单里它们分属两处——「让岗位换人」是先有岗位，
         「让某个会话交接」是先有会话；同一条命令、两种切入顺序，不是两个功能。 */
      { cmd: 'transfer', alias: 'session', label: '让某个会话交接', detail: '先选来源会话，再把它持有的岗位转给目标会话', group: group('system', '对体系') },
      { cmd: 'unpost', label: '终结空岗', detail: '永久移除空岗并写墓碑，不可撤销', group: group('system', '对体系') },
      { cmd: 'deretire', label: '让某个会话退役', detail: '让指定的会话退出体系（需体系主 / 同项目项目主）', group: group('system', '对体系') },
      { cmd: 'initialize', label: '检查 / 补全文件骨架', detail: '只补缺失文件，已有内容一字不动', group: group('system', '对体系') },
    ]
    // 只保留**真有菜单分支**的命令：拿它再跑一次本函数，unknown-command 的直接剔掉。
    // 这样以后补了新分支，目录自动出现，不需要改这里。
    const options = []
    for (const item of catalog) {
      const probe = buildMenuOptions(ctx, deps, { command: item.cmd, sessionId, cwd })
      if (!probe || probe.ok !== true) continue
      // 同一命令可能在一级里出现两次（如 handoff 既是"交接"又是"让岗位换人"）——
      // id 仍用命令名，靠 `alias` 区分；客户端拿 alias 做去重键，别名与裸名一样能展开。
      const optId = item.alias ? `${item.cmd}:${item.alias}` : item.cmd
      options.push(
        option(optId, item.label, item.detail, {
          group: item.group,
          /* 一级目录的 id 是**命令名**（或 命令:别名），不是参数 —— 客户端点它等于"展开这条命令"。
             `action:true` 表示可点；`enter:true` 告诉客户端这不是执行、是进下一级。 */
          action: true,
          enter: true,
          ...(item.alias ? { alias: item.alias } : {}),
          count: Array.isArray(probe.options) ? probe.options.length : 0,
        }),
      )
    }
    // 「让某个会话交接」——用户 2026-11-11 拍板"先占位、下一批做"。
    // ⚠️ 但**不放进一级目录**：menu.test.mjs 的 14-4/14-8 明确要求一级目录每行都必须
    // `enter:true + action:true + 非空 id`，且每条 id 都要真有菜单分支。这两条断言的原意
    // 就是防止"幽灵项"（点不动的死入口）——把一条后端还不存在的命令摆在一级目录里，
    // 正是它要防的东西。所以：**等后端作出代交接原语后再上桌**，而不是现在挂一个假项。
    // 记账见 projectlog：2026-11-11 菜单重构（待补：代交接原语）。
    return { ok: true, level: 'root', options }
  }

  // ── v1.4（2026-11-07 快捷菜单并入本分支）：`post` 补上菜单分支。
  //
  // 以前 `/menu` 对 post 回 unknown-command ⇒ 快捷菜单里点不出来。
  // 为什么这里**全行只读**（action:false）：`/post` 的参试是一个"账本里还不存在的岗位名"，
  // 菜单没有任何东西可选。硬编一个 id 塞进去（例如 `project xxx`）只会让点下去必然回用法错误——
  // 那是"看起来能点、点了必错"的死入口。这里只提供它真能给的两样东西：
  //   ① 账本里已有哪些项目（省得打字前先 `board` 查一遍）；
  //   ② 一条明确的"接下来该怎么打"。
  // ★ 2026-11-11 用户拍板：把原 `/post`（只开岗）与 `/newpost`（建会话并接岗）**合成一条**
  // 一级入口「开新岗位」，"要不要顺手建会话接岗"退成它的二级选项。
  //
  // 为什么原版全行只读：`/post` 的参数是一个"账本里还不存在的岗位名"，菜单没有东西可选。
  // 用户明确指出「可开在哪些项目」应当**放在开岗的下一步**，而不是和创建方式并列。
  // 现在二级分三段：① 怎么开（两种方式）② 开在哪个项目（下一步，点击即把命令填进输入框）
  // ③ 已有空岗可直接接（来自 newpost 的能力）。
  if (command === 'post') {
    const projectOptions = []
    const known = new Set()
    for (const row of activePostRows) {
      const p = String(row.project || '').trim()
      if (!p || known.has(p)) continue
      known.add(p)
      projectOptions.push(p)
    }
    // 当前 cwd 推出来的项目排最前（最可能是想开在这里）
    if (projectName && !known.has(projectName)) projectOptions.unshift(projectName)
    const whereRows = projectOptions.length
      ? projectOptions.slice(0, 8).map((p) => ({
          id: '',
          label: `开在 ${p}`,
          detail: `点一下把 \`/post ${p}:<岗位名>\` 填进输入框，改掉岗位名再回车`,
          action: false,
          fill: `/post ${p}:`,
          group: group('where', '② 开在哪个项目'),
        }))
      : [
          {
            id: '',
            label: '账本里还没有任何项目',
            detail: `第一次开岗直接打：\`/post ${projectName || '<项目>'}:<岗位名>\``,
            action: false,
            fill: `/post ${projectName || ''}:`,
            group: group('where', '② 开在哪个项目'),
          },
        ]
    return {
      ok: true,
      options: [
        {
          id: '',
          label: '只开岗（先建坑，稍后再认领）',
          detail: `在输入框打：\`/post ${projectName || '<项目>'}:<岗位名>\``,
          action: false,
          group: group('how', '① 怎么开'),
        },
        {
          id: '',
          label: '开岗 + 建会话 + 代它认领',
          detail: '一步到位：建坑、建一条会话、再把坑认领给它（第 ③ 步失败会保留会话并明写"没给出去"）',
          action: false,
          group: group('how', '① 怎么开'),
        },
        ...whereRows,
        /* 2026-11-11（用户）：删掉「③ 或直接接一个现有的空岗」整组。
           它与「认领岗位」（`/claim`）和「建会话并开岗」（`/spawn`）重复，
           而且"接已有空岗"这个说法本身意义不明。`/post` 只该管"开一个新岗位"。 */
      ],
    }
  }

  return { ok: false, error: `unknown-command: ${command}`, options: [] }
}

/**
 * Run ONE slash-command tail through the host executor (preferred: it logs command/run + command/done,
 * so the receipt renders as a persistent flow node) with the in-process fallback.
 */
async function runCommandLine(ctx, definition, agent, line, rawInput, params) {
  const commands = serviceOf(ctx, 'commands')
  /* 2026-11-11（用户要「标题也能在逐项设置里填」）：
     带结构化 `params` 时**必须**走 in-process，不能用宿主执行器。
     因为宿主执行器只吃一行命令文本（`commands.execute(agent, line, ...)`），
     而 `handoffCommand` 解析 flag 用的是 `parseFlags(words(...))` —— 按空白切、不解释引号。
     标题这种自由文本一旦进那行字符串，`title=我的 标题` 会被切成两段。
     代价：这条命令在宿主看来不是一个 flow 节点（少了 command/run 日志），
     但它照样执行、回执一样返回；比"把用户输入的标题悄悄改写掉"更能接受。 */
  if (!params && commands && typeof commands.execute === 'function') {
    try {
      const execution = await commands.execute(agent, line, [], new AbortController().signal)
      if (execution && execution.result) {
        return {
          ok: execution.result.kind === 'success',
          kind: execution.result.kind,
          text: execution.result.text || '',
        }
      }
    } catch (error) {
      // 宿主执行器不可用（例如插件实例已失效）⇒ 不吞掉，继续走 in-process 兜底，并把原因带进回执。
      warn(`menu: commands.execute failed for ${line}: ${error?.message || String(error)}`)
    }
  }
  // Fallback: run the definition in-process (no flow node, but the action still happens).
  try {
    const result = await definition.handler({
      agent,
      rawInput: String(rawInput ?? ''),
      commandId: 'menu',
      ...(params ? { params } : {}),
    })
    return { ok: result.kind === 'success', kind: result.kind, text: result.text }
  } catch (error) {
    return { ok: false, kind: 'error', text: `菜单动作执行失败：${error?.message || String(error)}` }
  }
}

/** Execute one menu choice through the very same command definition the typed line uses. */
export async function runMenuChoice(ctx, deps, { command, sessionId, input, params }) {
  const definition = (deps.commandDefs || []).find((item) => item.name === command)
  if (!definition) return { ok: false, kind: 'error', text: `未知命令：${command}` }
  let agent = null
  const agentsService = serviceOf(ctx, 'agents')
  try {
    agent = agentsService && typeof agentsService.get === 'function' ? agentsService.get(sessionId) : null
  } catch {
    agent = null
  }
  if (!agent) {
    return { ok: false, kind: 'error', text: '这条会话现在没有活 Agent（窗口已关或刚重启过）⇒ 菜单动作不执行。请在自己的窗口里操作。' }
  }

  const line = `/${command}${input ? ` ${input}` : ''}`

  // ── v0.9.0（D3）：菜单路由是命令的**第二个入口**（宿主 execute 不可用时还会 in-process 直跑
  //    definition.handler）。命令闸如果只加在 registerCommandDefinitions，退役者从菜单点一下就绕过去了，
  //    所以这里用**同一个判据**再判一次（一处判据、两个收口）。
  {
    let gate = null
    try {
      gate = commandRetireGate({
        name: command,
        rawInput: input,
        sessionId: agent.id ? String(agent.id) : null,
        stateDir: deps && deps.config ? deps.config.stateDir : null,
      })
    } catch (error) {
      warn(`menu: 退役闸判据异常（${line}）⇒ 放行：${error?.message || String(error)}`)
    }
    if (gate && gate.warn) warn(gate.warn)
    if (gate && gate.allow === false) {
      warn(`menu: 退役闸拒绝 ${line}（${gate.reason}）—— 调用者已退役。`)
      return { ok: false, kind: 'error', text: gate.text }
    }
  }

  // 1.0（2026-11-03）：`/pause-all` 的「写待确认 → 带 --confirm 执行」两步协议随该命令一起下线，
  // 菜单里这段一次点选走两步的补丁没有命令能触发 ⇒ 删除（能力不存在了，不是忘了搬）。
  return runCommandLine(ctx, definition, agent, line, input, params)
}

/**
 * 只接受本机 Host 头（F-11）：`127.0.0.1[:port]` / `localhost[:port]` / `[::1][:port]`。
 * IPv6 字面量在 Host 里带方括号（`[::1]:8652`）——以前只认前两种，于是从 `[::1]` 打开页面时
 * 所有 /api/dsh-domain-bridge/* 直接被 403（本机被误当成外部主机）。这里只补上 `[::1]`，
 * 其余判据不变（别的主机名一律拒绝）。
 */
function localOnly(req) {
  const host = String(req.headers.host || '').trim().toLowerCase()
  if (!host) return false
  if (host === '[::1]' || host.startsWith('[::1]:')) return true
  return host.startsWith('127.0.0.1:') || host.startsWith('localhost:') || host === '127.0.0.1' || host === 'localhost'
}

/** 把 Host 头拆成「主机 + 端口」（IPv6 字面量带方括号）；拆不出来 ⇒ null。 */
function hostAndPort(rawHost) {
  const text = String(rawHost || '').trim().toLowerCase()
  if (!text) return null
  const match = /^(\[[^\]]+\]|[^:]+)(?::(\d+))?$/.exec(text)
  if (!match) return null
  return { host: match[1], port: match[2] || '' }
}

/**
 * F-06（安全修复 2026-10-25）：**写端点的来源闸**。
 *
 * 为什么只校验 Host 不够：跨站页面发的 `text/plain` POST 属于 CORS「简单请求」，浏览器不预检，
 * 而 Host 头写的是**被攻击的本机服务**（127.0.0.1:2131），不是攻击者的站点 ⇒ 旧代码放行，
 * handler 真的执行一次写命令。浏览器在请求上盖的那颗章是 Origin/Referer，不是 Host。
 *
 * 只接受本机 GUI 自己的来源：
 *   · `http(s)://127.0.0.1[:port]` / `localhost` / `[::1]`，且**端口必须与这次请求的 Host 一致**
 *     （同一台机器上别的端口的页面不许冒充）；
 *   · `dsh-app://app`：桌面壳的 GUI 文档来源。客户端插件（lib/client.js）在 GUI 文档里用
 *     **相对 URL** 发 POST（同源），README 记录了 `blob:dsh-app://app` 这一环境 ⇒ 放行它。
 * 缺 Origin（老浏览器 / 非浏览器）时退而校验 Referer；**两者都缺时怎么判见下方的 writeSourceOk**
 * （本函数只负责"这个值本身是不是本机 GUI"，不管缺值）。
 */
function loopbackOriginOk(value, hostHeader) {
  const raw = String(value || '').trim()
  if (!raw) return false
  let url = null
  try {
    url = new URL(raw)
  } catch {
    // 包括 Origin: null（沙箱化/不透明来源）——跨站 iframe 也能造出这个值，绝不放行。
    return false
  }
  if (url.protocol === 'dsh-app:') return url.hostname === 'app'
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false
  const hostname = url.hostname.toLowerCase()
  const loopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]' || hostname === '::1'
  if (!loopback) return false
  const expected = hostAndPort(hostHeader)
  if (!expected) return false
  const defaultPort = url.protocol === 'https:' ? '443' : '80'
  return (url.port || defaultPort) === (expected.port || defaultPort)
}

/**
 * 写请求来源判定（F-06 精确口径；2026-10-25 第二轮收窄）：
 *
 *   · **有 Origin**（包括显式 `Origin: null`）⇒ 必须匹配本机回环（端口与 Host 一致）或
 *     `dsh-app://app`，否则 403。显式 `Origin: null` 仍然拒绝：那是沙箱化 iframe / 不透明来源，
 *     跨站页面也能造出这个值，不代表"没有来源"。
 *   · **没 Origin 但有 Referer** ⇒ 按 Referer 走同一套校验。
 *   · **两者都缺** ⇒ **放行**，并打一条 warn（见下）。
 *
 * 为什么"两者都缺"改成放行（旧口径是拒绝）：
 *   ① 浏览器发起的跨站写请求**必带 Origin**——CSRF 这件事本身就是浏览器发起的。所以"缺 Origin"
 *      说明这次不是浏览器跨站请求，而是 curl / 本地脚本 / 桌面壳代理把头剥了。
 *   ② 桌面壳的客户端插件（lib/client.js）在 GUI 文档里用**相对 URL** 发 POST，它到底带不带 Origin
 *      属于宿主实现细节，**不重启实测不了**。旧口径"缺 Origin 就拒"等于拿自家 GUI 赌一个没验证的
 *      假设：一旦它不带 Origin，重启后换届面板与命令菜单的所有写请求全部 403，自己把自己打死。
 *
 * 这是**精确化，不是放宽**：跨站防护由两层兜住——
 *   · 只收 application/json：浏览器非简单请求必须预检，本服务不给任何 CORS 放行头 ⇒ 预检失败，
 *     写请求根本发不出去；`text/plain` 简单请求免预检，但过不了 JSON 闸（415）。
 *   · Origin/Referer 只要出现且不是本机 GUI ⇒ 403（本函数）。
 *   浏览器跨站攻击的两条路（简单请求 / 带预检的 JSON）都被堵死，剩下"缺 Origin"的只可能是非浏览器来源。
 */
function writeSourceOk(req) {
  const headers = (req && req.headers) || {}
  const origin = headers.origin
  if (origin !== undefined && String(origin).trim() !== '') return loopbackOriginOk(origin, headers.host)
  const referer = headers.referer
  if (referer !== undefined && String(referer).trim() !== '') return loopbackOriginOk(referer, headers.host)
  // 两者都缺 ⇒ 按非浏览器来源放行；留一条 warn，事后能从日志里看出"这次没有来源章"。
  warn(`menu: 写请求无 Origin/Referer，按非浏览器来源放行（JSON 闸仍生效）：路径=${String(req.url || '')}`)
  return true
}

/** 写请求只收 application/json（允许 `; charset=…`）；别的类型一律 415。 */
function jsonContentTypeOk(req) {
  const raw = String((req && req.headers && req.headers['content-type']) || '').trim().toLowerCase()
  if (!raw) return false
  return raw.split(';')[0].trim() === 'application/json'
}

/**
 * 只有**真正会写**的方法才过新闸。GET/HEAD/OPTIONS 保持旧行为（诊断与 OPTIONS 预检不能被误拒）；
 * `req.method` 缺失的合成请求（老单测）也按非写处理，真机 HTTP 上方法永远存在。
 */
function carriesWrite(method) {
  const value = String(method || '').trim().toUpperCase()
  if (!value) return false
  return value !== 'GET' && value !== 'HEAD' && value !== 'OPTIONS'
}

/** 拒绝时只回 JSON，**绝不**碰任何写盘路径（副作用必须在 handler 之前被挡住）。 */
function rejectWrite(res, status, reason, message) {
  writeJson(res, status, { ok: false, reason, error: message })
}

/**
 * 写端点的统一入口闸（F-06）：Host（本机）→ 来源（Origin/Referer）→ Content-Type（application/json）。
 * 返回 true 才允许继续读 body / 调 handler；任何一步失败都只在 HTTP 层回绝，零副作用。
 */
function guardWrite(req, res) {
  if (!localOnly(req)) {
    warn(`menu: 拒绝非本机写请求（Host 不是回环地址）：${String((req.headers || {}).host || '(none)')}`)
    rejectWrite(res, 403, 'local-only', '只接受本机访问（Host 不是回环地址）')
    return false
  }
  if (!carriesWrite(req.method)) return true
  if (!writeSourceOk(req)) {
    const headers = req.headers || {}
    const seen = String(headers.origin || headers.referer || '(无 Origin/Referer)')
      .replace(/[\r\n\t]/g, ' ')
      .slice(0, 160)
    warn(`menu: 拒绝跨站写请求（来源不是本机 GUI，可能是 CSRF）：来源=${seen} 路径=${String(req.url || '')}`)
    rejectWrite(res, 403, 'cross-origin-write', '写端点只接受本机 GUI 的同源请求（Origin/Referer 校验失败）')
    return false
  }
  if (!jsonContentTypeOk(req)) {
    const seen = String((req.headers || {})['content-type'] || '(none)').replace(/[\r\n\t]/g, ' ')
    warn(`menu: 拒绝非 JSON 写请求（浏览器跨站的 text/plain 简单请求会走到这里）：content-type=${seen}`)
    rejectWrite(
      res,
      415,
      'unsupported-media-type',
      '写端点只接受 application/json（可带 charset）；text/plain 等简单请求一律 415',
    )
    return false
  }
  return true
}

/** 请求体上限（字节）：超过就**停止读取并拒绝**，绝不把截断内容当合法输入（F-12）。 */
const MAX_BODY_BYTES = 65536

/**
 * Read the JSON request body.
 * 返回 `{ ok:true, body }` 或 `{ ok:false, reason, error }`。
 * F-12：以前超限时静默截断成 65536 字符再 JSON.parse ⇒ 解析成 `{}` ⇒ 回「未知命令」，
 * 调用方完全看不出真正原因。现在读到上限即停、**丢弃已读内容**，由调用方回 413 +
 * `{ok:false, reason:'body-too-large'}`。
 * 其它读取/解析失败保持旧行为：解析失败退化成空对象（命令层自己会回「未知命令」），
 * 只有 `req` 级错误才给 `body-read-failed`。
 */
function readBody(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    let tooLarge = false
    req.on('data', (chunk) => {
      if (tooLarge) return
      // 按**字节**累计（含多字节字符）：不上限换算成字符，也不在 chunk 边界上切坏一个字符。
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8')
      size += buffer.length
      if (size > MAX_BODY_BYTES) {
        tooLarge = true
        chunks.length = 0
        return
      }
      chunks.push(buffer)
    })
    req.on('end', () => {
      if (tooLarge) {
        resolve({
          ok: false,
          body: null,
          reason: 'body-too-large',
          error: `请求体超过上限（${MAX_BODY_BYTES} 字节）：已停止读取且没有把它当合法输入。`,
        })
        return
      }
      try {
        resolve({ ok: true, body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'), reason: null, error: null })
      } catch {
        resolve({ ok: true, body: {}, reason: null, error: null })
      }
    })
    req.on('error', (error) => {
      resolve({ ok: false, body: null, reason: 'body-read-failed', error: error?.message || String(error) })
    })
  })
}

/** 请求体不可用时的统一回执：超限 ⇒ 413（F-12），其它读取失败 ⇒ 400。 */
function rejectBody(res, parsed) {
  const status = parsed.reason === 'body-too-large' ? 413 : 400
  writeJson(res, status, { ok: false, reason: parsed.reason, error: parsed.error })
}

function writeJson(res, status, value) {
  try {
    const body = JSON.stringify(value)
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  } catch {
    try {
      res.end('{}')
    } catch {
      /* nothing left to do */
    }
  }
}

function writeHtml(res, status, body) {
  try {
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
    res.end(body)
  } catch {
    try {
      res.end('')
    } catch {
      /* nothing left to do */
    }
  }
}

/** 活 Agent 查找（拿不到就 null，绝不抛）。表单与设置页都靠它确认"是本窗口在操作"。 */
function liveAgentOf(ctx, sessionId) {
  try {
    const agentsService = serviceOf(ctx, 'agents')
    return agentsService && typeof agentsService.get === 'function' ? agentsService.get(sessionId) : null
  } catch {
    return null
  }
}

/** Register the two routes; a missing webServer degrades to "no popup transport" (typed commands still work). */
export function registerMenuRoutes(ctx, deps) {
  const server = serviceOf(ctx, 'webServer')
  if (!server || typeof server.register !== 'function') {
    return () => {}
  }
  const disposers = []
  const register = (route) => {
    try {
      const dispose = server.register(route)
      if (typeof dispose === 'function') disposers.push(dispose)
    } catch (error) {
      // v0.8.5：**不再静默吞掉**。重复路由＝上一次插件实例的路由还挂在表里（旧 handler 属于失效
      // fiber），这时新路由必然挂不上，而失败是静默的——正是 /run 与 /health 长期坏掉却没人知道的原因。
      warn(
        `menu route "${route.path}" NOT registered: ${error?.message || String(error)}` +
          `（多半是上一次插件实例的同名路由还占着；那一路请求会打到旧实例上，重启 dsh 可清）`,
      )
    }
  }
  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/health`,
    handler: async (req, res) => {
      // 诊断端点**必须自证健康**：自己先抛错就等于没有诊断（真机症状是空体 400）。
      try {
        if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
        const commands = serviceOf(ctx, 'commands')
        const agentsService = serviceOf(ctx, 'agents')
        // 1.0（2026-11-03）：与 `buildCommandDefs` 的命令表逐字对齐（原来还挂着已下线的
        // pause / resume / pause-all，那三项在 /health 里永远 false，反而掩盖真问题）。
        // 2026-11-09（施工清单 C1/C2）：`/spawn` 新增、`/newpost` 保留成它的别名。
        // 2026-11-11（用户九条清单）：补上 `/claim` 与 `/transfer` —— 菜单早就有
        // 「认领岗位」「让岗位换人」两个入口，命令层却没有这两条，点进去必然执行失败。
        // 名单必须**逐字**跟着走，否则 /health 会把新增命令报成永远 false（"没注册"），
        // 而那正是这条注释开头说的"掩盖真问题"。顺序与 `buildCommandDefs` 的注册顺序无关，
        // 但 `test/menu.test.mjs` 是排序后比的，所以这里按字母序对齐起来更好读。
        const names = [
          'register',
          'initialize',
          'handoff',
          'retire',
          'release',
          'post',
          'spawn',
          'newpost',
          'unpost',
          'claim',
          'transfer',
          'deretire',
        ]
        const present = {}
        for (const name of names) present[name] = false
        let checked = 0
        try {
          const roots = agentsService && typeof agentsService.roots === 'function' ? agentsService.roots() : []
          for (const agent of Array.isArray(roots) ? roots : []) {
            if (!agent) continue
            checked += 1
            for (const name of names) {
              try {
                const found = commands && typeof commands.find === 'function' && commands.find(agent, name)
                if (found) present[name] = true
              } catch {
                /* one agent's scope failing must not hide the others */
              }
            }
          }
        } catch {
          /* agents unavailable: report the rest honestly */
        }
        const tools = serviceOf(ctx, 'tools')
        writeJson(res, 200, {
          ok: true,
          plugin: 'dsh-domain-bridge',
          commandsRegistered: typeof commands?.register === 'function',
          hostCommandsPresent: present,
          agentsChecked: checked,
          toolsRegistered: Boolean(tools),
          definitions: Array.isArray(deps.commandDefs) ? deps.commandDefs.map((d) => d.name) : [],
        })
      } catch (error) {
        writeJson(res, 200, { ok: false, error: error?.message || String(error) })
      }
    },
  })
  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/menu`,
    handler: async (req, res) => {
      // F-06：Host / Origin(或 Referer) / Content-Type 三闸，全部在 readBody 与 handler 之前。
      if (!guardWrite(req, res)) return
      const parsed = await readBody(req)
      if (!parsed.ok) return rejectBody(res, parsed)
      const body = parsed.body
      const sessionId = String(body.sessionId || '')
      let cwd = null
      try {
        const agentsService = serviceOf(ctx, 'agents')
        const agent = agentsService && typeof agentsService.get === 'function' ? agentsService.get(sessionId) : null
        cwd = agent ? callerCwd(ctx, agent) : null
      } catch {
        cwd = null
      }
      /* 2026-11-11：`path` 是二级内部的下一屏标记（客户端回传）。只收字符串数组，
         其余一律当第一屏——坏请求不该把菜单推进到一个不存在的层级。 */
      const path = Array.isArray(body.path) ? body.path.filter((seg) => typeof seg === 'string') : []
      /* 模型目录是 **async** 的，而 `buildMenuOptions` 是同步的（几十处测试同步调它，
         为了加一屏列表就把它改成 async，代价是整套测试重写）。所以在路由这一层先取，
         塞进 deps。取不到就是 null —— 菜单那一屏会如实说"拿不到目录"，不假装有列表。 */
      let modelCatalog = null
      try {
        modelCatalog = await safeModelCatalog(ctx)
      } catch {
        modelCatalog = null
      }
      const built = buildMenuOptions(ctx, { ...deps, modelCatalog }, { command: String(body.command || ''), sessionId, cwd, path })
      writeJson(res, 200, built)
    },
  })
  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/run`,
    handler: async (req, res) => {
      // F-06：这是危害最大的写端点（会执行 /handoff、/post、/retire 等命令）——来源闸必须先于 readBody。
      if (!guardWrite(req, res)) return
      const parsed = await readBody(req)
      if (!parsed.ok) return rejectBody(res, parsed)
      const body = parsed.body
      try {
        /* 2026-11-11：结构化参数透传（目前只开 `title` 一个键）。
           为什么只开一个：`params` 会被原样交进命令 handler 的 `invocation.params`，
           那是「分步表单」的通道。开成通用字典等于让前端能绕过命令行直接设任意 flag ——
           现在唯一需要它的是「标题里有空格」这一种情况，所以只放 title。 */
        const params = {}
        const rawParams = body.params
        if (rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)) {
          const title = typeof rawParams.title === 'string' ? rawParams.title.trim() : ''
          if (title) params.title = title
        }
        const out = await runMenuChoice(ctx, deps, {
          command: String(body.command || ''),
          sessionId: String(body.sessionId || ''),
          input: body.input ?? '',
          ...(Object.keys(params).length ? { params } : {}),
        })
        writeJson(res, 200, out)
      } catch (error) {
        writeJson(res, 200, { ok: false, kind: 'error', text: error?.message || String(error) })
      }
    },
  })
  // ── v0.8.8 只读状态快照：侧栏「会话状态」块的唯一数据源（只读、不写盘、不唤醒任何人）。
  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/state`,
    handler: async (req, res) => {
      if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
      try {
        const sessionId = wizardQuery(req)
        const agent = sessionId ? liveAgentOf(ctx, sessionId) : null
        const cwd = agent ? callerCwd(ctx, agent) : null
        writeJson(res, 200, buildStateSnapshot(ctx, deps, { cwd }))
      } catch (error) {
        writeJson(res, 200, { ok: false, error: error?.message || String(error) })
      }
    },
  })
  // ── v0.9.x 只读出口：新建会话的「界面该切到它」请求。
  // 客户端插件按自己的节奏轮询这一条（GET、local-only、no-store、零写盘、不唤任何人）；
  // 单文件很小，比拉整份 /state 便宜得多，所以客户端轮询走这里、不走 /state。
  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/ui-open`,
    handler: async (req, res) => {
      if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
      try {
        writeJson(res, 200, buildUiOpenPayload(deps && deps.config))
      } catch (error) {
        writeJson(res, 200, { ok: false, error: error?.message || String(error) })
      }
    },
  })
  // ── v0.8.7 换届向导（本地分步表单）：宿主弹窗壳不支持链式多级，多级只能落在这里。
  // 三个路由都是 local-only；页面本身不联网，最后一步调的还是同一条 /handoff 实现。
  const wizardQuery = (req) => {
    try {
      const url = new URL(String(req.url || '/'), 'http://127.0.0.1')
      return String(url.searchParams.get('sessionId') || '')
    } catch {
      return ''
    }
  }
  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/handoff-wizard`,
    handler: async (req, res) => {
      if (!localOnly(req)) return writeHtml(res, 403, '<p>local-only</p>')
      try {
        const sessionId = wizardQuery(req)
        const agent = sessionId ? liveAgentOf(ctx, sessionId) : null
        if (!agent) {
          return writeHtml(
            res,
            400,
            '<!doctype html><meta charset="utf-8"><p style="font:15px system-ui;padding:24px">这条会话现在没有活 Agent（窗口已关或刚重启过）⇒ 表单不能建会话。请在自己的窗口里执行 <code>/handoff</code>。</p>',
          )
        }
        const data = await wizardData(ctx, deps, { sessionId, cwd: callerCwd(ctx, agent) })
        writeHtml(res, 200, wizardHtml(data))
      } catch (error) {
        writeHtml(res, 500, `<!doctype html><meta charset="utf-8"><p>向导生成失败：${String(error?.message || error).replace(/[<&]/g, '')}</p>`)
      }
    },
  })
  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/handoff-wizard/data`,
    handler: async (req, res) => {
      if (!localOnly(req)) return writeJson(res, 403, { ok: false, error: 'local-only' })
      try {
        const sessionId = wizardQuery(req)
        const agent = sessionId ? liveAgentOf(ctx, sessionId) : null
        if (!agent) return writeJson(res, 200, { ok: false, error: 'no-live-agent' })
        writeJson(res, 200, await wizardData(ctx, deps, { sessionId, cwd: callerCwd(ctx, agent) }))
      } catch (error) {
        writeJson(res, 200, { ok: false, error: error?.message || String(error) })
      }
    },
  })
  register({
    kind: 'exact',
    path: `${ROUTE_PREFIX}/handoff-wizard/run`,
    handler: async (req, res) => {
      // F-06：向导提交也会真的建会话，同样先过三闸再读 body。
      if (!guardWrite(req, res)) return
      const parsed = await readBody(req)
      if (!parsed.ok) return rejectBody(res, parsed)
      const body = parsed.body
      try {
        // ── v0.9.0（D3）：向导提交也是**建会话**这条写路径（第三个入口），与 `/handoff` 同一个判据。
        //    只读形态 `handoff wizard`（打开页面）在上面那条 GET 里放行；真正 submit 这里按写动作判。
        const gate = commandRetireGate({
          name: 'handoff',
          rawInput: 'target=new',
          sessionId: String(body.sessionId || ''),
          stateDir: deps && deps.config ? deps.config.stateDir : null,
        })
        if (gate && gate.warn) warn(gate.warn)
        if (gate && gate.allow === false) {
          warn(`menu: 退役闸拒绝 handoff-wizard/run（${gate.reason}）—— 调用者已退役。`)
          return writeJson(res, 200, { ok: false, text: gate.text })
        }
        writeJson(res, 200, await runWizard(ctx, deps, { sessionId: String(body.sessionId || ''), params: body }))
      } catch (error) {
        writeJson(res, 200, { ok: false, text: error?.message || String(error) })
      }
    },
  })
  return () => {
    for (const dispose of disposers) {
      try {
        dispose()
      } catch {
        /* keep disposing the rest */
      }
    }
  }
}
