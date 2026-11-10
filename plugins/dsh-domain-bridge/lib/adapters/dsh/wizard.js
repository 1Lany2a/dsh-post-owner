/**
 * ⚠️ 本文件属于 **L3 宿主适配层**（内核解耦 wave5，2026-11-06 从 `lib/core/` 整文件搬来）。
 *
 * 为什么它不在 core：它需要宿主能力（`ctx`），而 `lib/core/` 是**只认账本与规则**的内核。
 * 搬家方式：**纯移动、零逻辑改动**——只重写相对 import 路径，其余逐字保留。
 *
 * 依赖方向：adapters → core 允许；**core → adapters 一行都不许**。
 * 原位置 `lib/core/wizard.js` 保留了一个转发层，等最后的收口波把它删掉。
 */
/**
 * dsh-domain-bridge — v0.8.7 handoff wizard (「分步设置交接参数」的本地页面).
 *
 * Why this file exists: the Host popup shell (`popupSelect`) **always closes after one selection**
 * and consumes the command token (ui-commands `PopupSelectController.settle`), so a "multi-level"
 * popup cannot be chained. The user wants to set the handoff parameters by hand — permission,
 * model, preset, title, startup task, and whether the outgoing session retires — so the multi-level
 * surface lives here: one local page, opened from `/handoff wizard`, that posts back to the plugin.
 *
 * Contract (frozen on purpose):
 *   · GET  <prefix>/handoff-wizard          -> the page (local-only, sessionId in the query)
 *   · GET  <prefix>/handoff-wizard/data     -> {ok, layers, presets, models, permissions, defaults}
 *   · POST <prefix>/handoff-wizard/run      -> runs the SAME /handoff definition with params
 * The page never invents state: every default comes from the registration book, the deployment
 * config and the Host model catalog, and the run path calls the command definition itself.
 */

import { VERSION, textOf, stateRoot } from '../../core/shared.js'
import { dutiesOf, projectOfCwd } from '../../core/identity.js'
import { resolveProjectForState } from '../../core/project-resolver.js'
import { readBook } from '../../core/posts.js'
import { catalogFromController, catalogFromLlm, resolveCreatePermission, DANGER_PERMISSION_PRESET } from './session-factory.js'
import { defaultHandoffTask, defaultHandoffTitle } from './commands.js'
import { handoffCardPaths } from '../../core/handoff-card.js'

/**
 * preset 枚举（C3，2026-11-09）：改读**宿主**的 `agentPresets` 服务，不再硬编码 `['standard','cordis']`。
 *
 * 来源顺序（每一步都如实记在 `attempts` 里，页面拿到的是"到底问了谁、谁答的"）：
 *   ① `ctx.get('agentPresets')` → `list()`（普通方法；`cordis_inspect` 已确认它在宿主侧的方法表里）
 *   ② `list()` 不可用/抛错 ⇒ 试 `remoteExportList()`（`@Remote` 方法；**宿主侧能不能调必须实测**）
 *   ③ 都拿不到 ⇒ 落回 `['standard','cordis']`，并在 `notes` 里如实说"宿主没给 preset 目录"
 *
 * 输出形状统一成 `[{id, name, description, broken, isDefault}]`（`AgentPresetRow` 的字段集）：
 *   · `list()` 返回 `AgentPreset[]`，字段名实测为准（`id` / `name` / `description` / `broken` / `isDefault`）；
 *   · `remoteExportList()` 返回 `{presets: AgentPresetRow[]}`（`AgentPresetRoster`）。
 * 拿到的条目一律**做形状归一**：缺 `id` 的条目直接丢（绝不用 name 冒充 id —— 那会导致
 * 面板里选的东西提交上去是错的）。
 */
async function readPresets(ctx) {
  const attempts = []
  const pick = (value) => {
    const rows = Array.isArray(value) ? value : value && Array.isArray(value.presets) ? value.presets : null
    if (!rows) return null
    const out = []
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue
      const id = textOf(row.id)
      if (!id) continue
      out.push({
        id,
        name: textOf(row.name) || id,
        description: textOf(row.description) || '',
        broken: textOf(row.broken) || null,
        isDefault: row.isDefault === true,
      })
    }
    return out.length ? out : null
  }
  const service = (() => {
    try {
      return ctx && typeof ctx.get === 'function' ? ctx.get('agentPresets') : ctx && ctx.agentPresets
    } catch (error) {
      attempts.push({ source: 'ctx.get(agentPresets)', ok: false, error: messageOf(error) })
      return null
    }
  })()
  if (!service) {
    attempts.push({ source: 'ctx.get(agentPresets)', ok: false, error: 'service-unavailable' })
    return { presets: null, source: 'unavailable', attempts }
  }
  for (const source of ['list', 'remoteExportList']) {
    if (typeof service[source] !== 'function') {
      attempts.push({ source, ok: false, error: 'not-a-function' })
      continue
    }
    try {
      const rows = pick(await service[source]())
      if (rows) {
        attempts.push({ source, ok: true, count: rows.length })
        return { presets: rows, source, attempts }
      }
      attempts.push({ source, ok: false, error: 'empty-or-unrecognized-shape' })
    } catch (error) {
      attempts.push({ source, ok: false, error: messageOf(error) })
    }
  }
  return { presets: null, source: 'unavailable', attempts }
}

function messageOf(error) {
  if (!error) return 'unknown-error'
  if (typeof error === 'string') return error
  return String(error.message || error.code || error)
}

const PERMISSION_CHOICES = [
  {
    value: '',
    label: '部署默认（config.domainSessionPreset）',
    detail: '留给部署配置；部署配置也没给就按 workspace-write。⚠️ 部署配置若写 danger-full-access，这里**不会**自动采用它。',
  },
  { value: 'workspace-write', label: 'workspace-write', detail: '只能写工作区；需要审批的操作仍会等人点同意。' },
  { value: 'read-only', label: 'read-only', detail: '只读：不给写任何文件。' },
  {
    value: DANGER_PERMISSION_PRESET,
    label: 'danger-full-access（危险）',
    detail:
      '全盘写 + 免审批：能改这台机器上**任何**文件（不只工作区）。只有明确需要时才选；选了还要在第 4 步勾选二次确认。',
    danger: true,
  },
]

const LAYER_WORDS = { system: '体系主会话', project: '项目主会话', domain: '负责人' }

function layerLabel(layer) {
  return LAYER_WORDS[layer] || layer
}

/** 层序：体系 → 项目 → 岗位 → 未知殿后（与旧 `identityOf()` 的 `compareRows` 同一口径），层内按 key。 */
const LAYER_RANK = { system: 0, project: 1, domain: 2 }

function compareDutyRow(a, b) {
  const ra = LAYER_RANK[a.layer] ?? 9
  const rb = LAYER_RANK[b.layer] ?? 9
  if (ra !== rb) return ra - rb
  return String(a.key).localeCompare(String(b.key))
}

/** 一次模型目录读取：控制器优先、llm 兜底（与 list_models 同一个来源顺序）。 */
async function readCatalog(ctx) {
  const attempts = []
  const primary = await catalogFromController(ctx, attempts)
  if (primary && primary.empty !== true) return { ...primary, attempts }
  const fallback = await catalogFromLlm(ctx, attempts)
  const picked = fallback && fallback.empty !== true ? fallback : primary || fallback || null
  return picked ? { ...picked, attempts } : { source: 'empty', groups: [], default: null, attempts }
}

/**
 * The page's data contract. Everything is derived from real state; a missing service degrades to
 * an empty list with an honest `notes` line instead of a fabricated option.
 */
export async function wizardData(ctx, deps, { sessionId, cwd }) {
  const config = deps.config || {}
  // 1.0（2026-11-03）：身份只认账本的在任表（`dutiesOf` 是唯一读出口），不再读旧声明册
  // （`readRegistrations` / `identityOf` 读的是 domains.json，两本账不同步时会给出错答案）。
  const book = dutiesOf(config)
  const roles = (book.get(String(sessionId ?? '').trim()) || [])
    .map((row) => ({ layer: row.layer || 'domain', key: row.key, project: row.project ?? null, domain: row.domain ?? null }))
    .sort(compareDutyRow)
  // 阶段 2：同一份解析（绑定优先、cwd 兜底）
  const cwdResolved = projectOfCwd(cwd)
  const projectName = resolveProjectForState(config.stateDir, cwd).project || null
  const project = { project: projectName, isSystemRoot: cwdResolved.isSystemRoot }
  // 账本读不懂时如实说一句（这句话以前说的是"注册册读不懂"）：层级只能按 cwd 推。
  const bookError = (() => {
    try {
      const read = readBook(stateRoot(config.stateDir))
      return read && read.ok === true ? null : (read && read.error) || '账本读不懂（原因未知）'
    } catch (error) {
      return error?.message || String(error)
    }
  })()

  const layers = roles.map((role) => ({
    key: role.key,
    layer: role.layer,
    label: layerLabel(role.layer),
    detail: `${role.key}${role.domain ? ` · ${role.domain}` : ''}`,
  }))
  if (layers.length === 0) {
    layers.push({
      key: `${projectName || 'unknown'}:main`,
      layer: 'project',
      label: '项目主会话',
      detail: '你还没有注册身份 ⇒ 这是按 cwd 推出来的默认键',
    })
  }

  const current = roles.length ? roles[0] : { layer: 'project', key: layers[0].key }
  const layer = current.layer
  const key = current.key

  let catalog = { source: 'empty', groups: [], default: null, attempts: [] }
  try {
    catalog = await readCatalog(ctx)
  } catch {
    /* catalog unavailable: the form still allows typing provider/model by hand */
  }

  const configuredModel = config.domainSessionModel || null
  // ── C3（2026-11-09）：preset 枚举改读宿主；拿不到就落回内置两个并如实说。
  let presetRead = { presets: null, source: 'unavailable', attempts: [] }
  try {
    presetRead = await readPresets(ctx)
  } catch (error) {
    presetRead = { presets: null, source: 'unavailable', attempts: [{ source: 'readPresets', ok: false, error: messageOf(error) }] }
  }
  const FALLBACK_PRESETS = [
    { id: 'standard', name: 'standard', description: '', broken: null, isDefault: false },
    { id: 'cordis', name: 'cordis', description: '', broken: null, isDefault: false },
  ]
  const presetRows = presetRead.presets || FALLBACK_PRESETS
  const presetIds = presetRows.map((row) => row.id)
  // G-07：默认权限档**不再**把部署配置的 danger-full-access 预选出来。表单默认值留空（＝跟着
  // 部署配置走），同时把「实际会生效的档」和「为什么」都算出来给页面显示；真正解析仍在
  // create_domain_session 里（resolveCreatePermission），页面不重复实现一份。
  const permissionPlan = resolveCreatePermission({}, config)
  const configuredPermission = textOf(config.domainSessionPreset) || null
  const dangerousConfigured = configuredPermission === DANGER_PERMISSION_PRESET
  return {
    ok: true,
    version: VERSION,
    sessionId,
    cwd: cwd || null,
    project: projectName,
    generatedAt: new Date().toISOString(),
    layers,
    defaultLayer: { layer, key },
    /**
     * `presets` 保留**字符串数组**这个老形状（页面与既有测试都按它选值），只是内容来自宿主。
     * `presetOptions` 是 C3 新增的**结构化那份**（带 name / description / broken / isDefault），
     * 页面可以只吃它、也可以只吃 `presets`——两份同一个来源，不会分叉。
     */
    presets: presetIds,
    presetOptions: presetRows,
    presetSource: presetRead.source,
    presetAttempts: presetRead.attempts,
    defaultPreset: presetIds.includes(layer === 'system' ? 'cordis' : 'standard')
      ? (layer === 'system' ? 'cordis' : 'standard')
      : (presetRows.find((row) => row.isDefault) || presetRows[0] || { id: 'standard' }).id,
    models: {
      source: catalog.source,
      groups: Array.isArray(catalog.groups) ? catalog.groups : [],
      default: catalog.default || null,
      empty: !catalog.groups || catalog.groups.length === 0,
    },
    permissions: PERMISSION_CHOICES,
    defaults: {
      // 空串＝"跟着部署配置"（真解析在 create_domain_session 里；回执会写 permission.source）。
      permission: '',
      // 页面只用来展示"实际会是哪一档"，不是最终事实（最终以回执为准）。
      permissionEffective: permissionPlan.preset || '（不改，保持宿主默认档）',
      permissionSource: permissionPlan.source,
      permissionConfigured: configuredPermission,
      permissionNotice: dangerousConfigured
        ? `部署配置 domainSessionPreset=${DANGER_PERMISSION_PRESET} **不会**被自动采用：全盘写必须在这里显式选择并勾选二次确认。`
        : null,
      model: configuredModel ? `${configuredModel.provider}/${configuredModel.model}` : '',
      title: defaultHandoffTitle(layer, key),
      // ── 2026-11-09（施工清单 1.8.1）：这里**必须传卡路径**，否则 `handoffTaskText` 走"没卡"分支，
      //    在正文第一行打一句「（交接卡生成失败：unknown-reason）」——**那是假警报**：
      //    不是生成失败，是调用方压根没传卡路径（实测这份默认 task 永远是回退文案）。
      //    `handoffCardPaths()` 是纯函数（不落盘、不建目录），所以这里算出来只是"预告位置"；
      //    真正写卡发生在交接发起时 → 传 `cardWritten:false`，让正文如实说"本卡在发起时生成"，
      //    而不是让接任者去找一个此刻还不存在的文件。
      //    `previousSessionId` 也必须传：不传的话回报目标会变成占位符「（上一任会话 id）」。
      task: defaultHandoffTask({
        layer,
        key,
        cwd,
        cardPath: handoffCardPaths(stateRoot(config.stateDir), key).md,
        cardWritten: false,
        previousSessionId: sessionId,
      }),
    },
    notes: [
      ...(bookError ? [`账本读不懂（${bookError}）⇒ 层级只能按 cwd 推。`] : []),
      ...(catalog.empty ? ['宿主没有给出可路由的模型目录 ⇒ 模型可以手填 provider/model。'] : []),
      ...(configuredModel ? [] : ['部署配置没有 domainSessionModel ⇒ 不填模型时新会话跟随宿主全局默认。']),
      ...(dangerousConfigured
        ? [`部署配置里的 ${DANGER_PERMISSION_PRESET} 不会自动采用（安全默认）：要全盘写请在第 4 步显式选择并勾选二次确认。`]
        : []),
      /* C3：宿主**没给** preset 目录时必须如实说一句。
         否则页面只显示两个选项，人会以为"本机就这两个 preset"（实际真实宿主机上有 10 个）。
         假象比缺省更坏——这是本项目反复踩过的那类坑（"绿的假象"）。 */
      ...(presetRead.presets
        ? []
        : [
            `宿主没有给出 preset 目录（${presetRead.attempts.map((row) => `${row.source}:${row.error || 'failed'}`).join('、') || '未尝试'}）` +
              ' ⇒ 这里只有内置的 standard / cordis 两个可选；要完整列表请在真实宿主上打开（隔离实例的 home 里没有用户 preset 目录）。',
          ]),
    ],
  }
}

/** Escape a JSON payload for an inline <script> (never let `</script>` through). */
function inlineJson(value) {
  return JSON.stringify(value).replace(/</g, '\\u003c')
}

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch])
}

/**
 * The page itself: no network, no CDN, no framework. Steps are sections; the last step is a
 * summary you must confirm before anything is created.
 */
export function wizardHtml(data) {
  const title = escapeHtml(`换届向导 · ${data.defaultLayer.key}`)
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; --fg:#1b1f24; --dim:#5b6672; --line:#d8dee6; --bg:#f7f8fa; --card:#fff; --accent:#2f6fed; --warn:#b25b00; }
  @media (prefers-color-scheme: dark) { :root { --fg:#e6e9ee; --dim:#9aa4b0; --line:#333a44; --bg:#14171b; --card:#1b1f24; --accent:#6d9bff; --warn:#e0a04a; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--fg); font:15px/1.6 -apple-system,"Segoe UI","Microsoft YaHei",sans-serif; }
  .wrap { max-width: 860px; margin: 0 auto; padding: 28px 20px 80px; }
  h1 { font-size: 20px; margin: 0 0 4px; }
  .sub { color: var(--dim); font-size: 13px; margin-bottom: 18px; }
  .dots { display:flex; gap:8px; margin: 18px 0 22px; flex-wrap: wrap; }
  .dot { font-size:12px; padding:4px 10px; border-radius:999px; border:1px solid var(--line); color:var(--dim); background:var(--card); }
  .dot.on { border-color: var(--accent); color: var(--accent); }
  .dot.done { background: var(--accent); border-color: var(--accent); color:#fff; }
  section { display:none; background:var(--card); border:1px solid var(--line); border-radius:12px; padding:18px 20px; }
  section.on { display:block; }
  section h2 { font-size:16px; margin:0 0 12px; }
  .row { display:block; padding:10px 12px; border:1px solid var(--line); border-radius:10px; margin-bottom:8px; cursor:pointer; }
  .row:hover { border-color: var(--accent); }
  .row input { margin-right:8px; }
  .row .d { color: var(--dim); font-size:12.5px; margin-top:2px; }
  .row.sel { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent) inset; }
  .muted { color: var(--dim); font-size: 13px; }
  input[type=text], textarea, select { width:100%; padding:9px 10px; border:1px solid var(--line); border-radius:8px; background:var(--bg); color:var(--fg); font: inherit; }
  textarea { min-height: 120px; resize: vertical; }
  .field { margin: 10px 0 16px; }
  .field label { display:block; font-size:13px; color:var(--dim); margin-bottom:4px; }
  .nav { display:flex; gap:10px; justify-content:space-between; margin-top:18px; }
  button { font: inherit; padding:9px 18px; border-radius:9px; border:1px solid var(--line); background:var(--card); color:var(--fg); cursor:pointer; }
  button.primary { background:var(--accent); border-color:var(--accent); color:#fff; }
  button:disabled { opacity:.45; cursor:not-allowed; }
  table.sum { width:100%; border-collapse: collapse; font-size:14px; }
  table.sum th, table.sum td { text-align:left; padding:7px 8px; border-bottom:1px solid var(--line); vertical-align: top; }
  table.sum th { width: 32%; color:var(--dim); font-weight:500; }
  pre.receipt { white-space: pre-wrap; word-break: break-word; background:var(--bg); border:1px solid var(--line); border-radius:10px; padding:14px; font-size:13px; }
  .note { color: var(--warn); font-size:13px; }
  .danger-confirm { display:none; border-color: var(--warn); }
  .danger-confirm.on { display:block; }
  .hint { color: var(--dim); font-size:12.5px; margin-top:6px; }
</style>
</head>
<body>
<div class="wrap">
  <h1>换届向导 · ${escapeHtml(data.defaultLayer.key)}</h1>
  <div class="sub">当前会话 <code>${escapeHtml(data.sessionId)}</code> · 插件 v${escapeHtml(data.version)} · 数据生成于 ${escapeHtml(data.generatedAt)}</div>
  <div class="dots" id="dots"></div>

  <form id="form" autocomplete="off">
    <section data-step="0" class="on">
      <h2>1. 交接哪个身份</h2>
      <div id="layers"></div>
      <div class="hint">只能在你**真持有**的身份里选；没列出来的键不能拿去交接。</div>
    </section>

    <section data-step="1">
      <h2>2. 模式（agentPreset）</h2>
      <div id="presets"></div>
      <div class="field">
        <label>自定义 preset id（留空则用上面选的那个）</label>
        <input type="text" id="presetCustom" placeholder="例如 standard / cordis">
      </div>
    </section>

    <section data-step="2">
      <h2>3. 模型</h2>
      <div id="models"></div>
      <div class="field">
        <label>或者手填 provider/model</label>
        <input type="text" id="modelCustom" placeholder="例如 commandcode/deepseek/deepseek-v4.1-flash">
        <div class="hint" id="modelSource"></div>
      </div>
    </section>

    <section data-step="3">
      <h2>4. 权限档</h2>
      <div id="perms"></div>
      <label class="row danger-confirm" id="permConfirmRow"><input type="checkbox" id="permConfirm"> <strong>二次确认</strong>：我明白 danger-full-access = 全盘写 + 免审批，能改这台机器上任何文件（不只工作区）。</label>
      <div class="note" id="permError"></div>
    </section>

    <section data-step="4">
      <h2>5. 标题与开工任务</h2>
      <div class="field">
        <label>接任者标题（≤80 字节，超出会被裁）</label>
        <input type="text" id="title" value="${escapeHtml(data.defaults.title)}">
      </div>
      <div class="field">
        <label>排给接任者的第一条任务（原文投递，可改）</label>
        <textarea id="task">${escapeHtml(data.defaults.task)}</textarea>
      </div>
      <label class="row"><input type="checkbox" id="retireNow"> 建完立刻退役我（建失败则什么都不动）</label>
    </section>

    <section data-step="5">
      <h2>6. 确认</h2>
      <table class="sum" id="summary"></table>
      <div class="note" id="warn"></div>
      <div class="nav">
        <button type="button" id="back4">上一步</button>
        <button type="button" class="primary" id="submit">确认并建会话</button>
      </div>
    </section>

    <section data-step="6">
      <h2>结果</h2>
      <pre class="receipt" id="receipt">（还没有执行）</pre>
      <div class="nav"><button type="button" onclick="location.reload()">再来一次</button></div>
    </section>
  </form>

  <div class="nav" id="nav">
    <button type="button" id="prev" disabled>上一步</button>
    <button type="button" class="primary" id="next">下一步</button>
  </div>
</div>
<script>
const DATA = ${inlineJson(data)};
const state = { step: 0, layer: DATA.defaultLayer.key, preset: DATA.defaultPreset, presetCustom: '', model: '', modelCustom: '', perm: DATA.defaults.permission, permConfirm: false, title: DATA.defaults.title, task: DATA.defaults.task, retireNow: false };
const STEP_TITLES = ['身份','模式','模型','权限','收尾','确认','结果'];
const DANGER_PERM = (DATA.permissions.find((row) => row.danger) || {}).value || 'danger-full-access';
const $ = (id) => document.getElementById(id);

function el(tag, props = {}, children = []) { const node = document.createElement(tag); Object.assign(node, props); for (const child of children) node.append(child); return node; }

function renderDots() {
  const dots = $('dots'); dots.textContent = '';
  STEP_TITLES.forEach((label, index) => {
    const dot = el('span', { className: 'dot' + (index === state.step ? ' on' : index < state.step ? ' done' : ''), textContent: (index + 1) + '· ' + label });
    dots.append(dot);
  });
}

function radioRows(container, rows, current, onPick) {
  container.textContent = '';
  for (const row of rows) {
    const input = el('input', { type: 'radio', name: container.id, value: row.value });
    input.checked = String(row.value) === String(current);
    const wrap = el('label', { className: 'row' + (input.checked ? ' sel' : '') });
    wrap.append(input, el('strong', { textContent: row.label }));
    if (row.detail) wrap.append(el('div', { className: 'd', textContent: row.detail }));
    input.addEventListener('change', () => { onPick(row.value); radioRows(container, rows, row.value, onPick); });
    container.append(wrap);
  }
}

function renderLayers() {
  radioRows($('layers'), DATA.layers.map((row) => ({ value: row.key, label: row.label, detail: row.detail })), state.layer, (value) => { state.layer = value; const hit = DATA.layers.find((row) => row.key === value); state.preset = hit && hit.layer === 'system' ? 'cordis' : 'standard'; renderPresets(); });
}
function renderPresets() {
  radioRows($('presets'), DATA.presets.map((id) => ({ value: id, label: id, detail: id === 'cordis' ? '创造模式：复杂/创造类交接' : '标准模式：日常执行' })), state.preset, (value) => { state.preset = value; });
}
function renderModels() {
  const rows = [{ value: '', label: '不指定（跟随宿主全局默认）', detail: '不给新会话铺模型' }];
  if (DATA.defaults.model) rows.push({ value: DATA.defaults.model, label: '部署配置 domainSessionModel', detail: DATA.defaults.model });
  for (const group of DATA.models.groups) {
    for (const model of group.models) rows.push({ value: group.provider + '/' + model.id, label: model.name || model.id, detail: group.name + ' · ' + group.provider });
  }
  radioRows($('models'), rows, state.model, (value) => { state.model = value; });
  $('modelSource').textContent = DATA.models.empty ? '宿主没有可路由的模型目录，手填 provider/model 即可' : '目录来源：' + DATA.models.source;
}
function renderPerms() {
  radioRows($('perms'), DATA.permissions.map((row) => ({ value: row.value, label: row.label, detail: row.detail })), state.perm, (value) => { state.perm = value; syncPermConfirm(); });
  syncPermConfirm();
}
function syncPermConfirm() {
  const danger = state.perm === DANGER_PERM;
  $('permConfirmRow').classList.toggle('on', danger);
  if (!danger) $('permConfirm').checked = false;
  state.permConfirm = danger && $('permConfirm').checked;
  $('permError').textContent = '';
}

function permissionSummary() {
  if (!state.perm) return '部署默认（实际：' + DATA.defaults.permissionEffective + '；来源：' + DATA.defaults.permissionSource + '）' + (DATA.defaults.permissionNotice ? ' ⚠️ ' + DATA.defaults.permissionNotice : '');
  if (state.perm === DANGER_PERM) return 'danger-full-access（全盘写 + 免审批，已二次确认）';
  return state.perm;
}

function summaryRows() {
  const model = state.modelCustom.trim() || state.model;

  return [
    ['身份', state.layer],
    ['模式', state.presetCustom.trim() || state.preset],
    ['模型', model || '（跟随宿主全局默认）'],
    ['权限档', permissionSummary()],
    ['标题', state.title],
    ['开工任务', state.task.length > 160 ? state.task.slice(0, 160) + '…' : state.task],
    ['建完退役我', state.retireNow ? '是' : '否'],
  ];
}

function renderSummary() {
  const table = $('summary'); table.textContent = '';
  for (const [name, value] of summaryRows()) {
    const tr = el('tr'); tr.append(el('th', { textContent: name }), el('td', { textContent: value })); table.append(tr);
  }
  $('warn').textContent = state.retireNow ? '建成功后本会话会立刻退役（撤注册 + session 暂停 + 标题加「（已退役）」）。' : '';
}

function show(step) {
  state.step = step;
  document.querySelectorAll('section').forEach((node) => node.classList.toggle('on', Number(node.dataset.step) === step));
  renderDots();
  const last = STEP_TITLES.length - 1;
  $('prev').disabled = step === 0 || step >= 5;
  $('next').style.display = step >= 5 ? 'none' : '';
  $('nav').style.display = step >= 6 ? 'none' : 'flex';
  if (step === 5) renderSummary();
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

$('prev').onclick = () => show(Math.max(0, state.step - 1));
$('next').onclick = () => {
  if (state.step === 4) { state.title = $('title').value; state.task = $('task').value; state.retireNow = $('retireNow').checked; }
  if (state.step === 1) state.presetCustom = $('presetCustom').value;
  if (state.step === 2) state.modelCustom = $('modelCustom').value;
  // G-07：danger-full-access 必须显式选择 + **二次确认**；没勾确认不许往下一步走。
  if (state.step === 3 && state.perm === DANGER_PERM && !$('permConfirm').checked) {
    $('permError').textContent = 'danger-full-access = 全盘写 + 免审批：请先勾选上面的二次确认，或改选 workspace-write / read-only。';
    return;
  }
  state.permConfirm = state.perm === DANGER_PERM && $('permConfirm').checked;
  show(Math.min(5, state.step + 1));
};
$('back4').onclick = () => show(4);
$('permConfirm').addEventListener('change', () => { state.permConfirm = $('permConfirm').checked; $('permError').textContent = ''; });
$('submit').onclick = async () => {
  if (state.perm === DANGER_PERM && !$('permConfirm').checked) {
    $('receipt').textContent = '拒绝提交：danger-full-access（全盘写 + 免审批）必须在第 4 步勾选二次确认。';
    show(6);
    return;
  }
  const button = $('submit'); button.disabled = true; button.textContent = '正在建…';
  const payload = {
    sessionId: DATA.sessionId,
    key: state.layer,
    preset: (state.presetCustom.trim() || state.preset),
    model: (state.modelCustom.trim() || state.model),
    perm: state.perm,
    permConfirm: state.perm === DANGER_PERM && $('permConfirm').checked,
    title: state.title,
    task: state.task,
    retireNow: Boolean(state.retireNow),
  };
  try {
    const response = await fetch(location.pathname.replace(/\\/handoff-wizard$/, '/handoff-wizard/run'), { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) });
    const outcome = await response.json();
    $('receipt').textContent = (outcome && (outcome.text || outcome.error)) || JSON.stringify(outcome, null, 2);
    show(6);
  } catch (error) {
    $('receipt').textContent = '请求失败：' + (error && error.message ? error.message : String(error));
    show(6);
  } finally {
    button.disabled = false; button.textContent = '确认并建会话';
  }
};

renderLayers(); renderPresets(); renderModels(); renderPerms();
if (DATA.notes && DATA.notes.length) $('modelSource').textContent += ' · ' + DATA.notes.join(' / ');
show(0);
</script>
</body>
</html>`
}

/**
 * Run one wizard submission through the **same** `/handoff` command definition.
 * `params` is accepted by the definition directly (see handoffCommand: `invocation.params`),
 * so the wizard cannot drift from the typed command.
 */
export async function runWizard(ctx, deps, { sessionId, params }) {
  const agent = (() => {
    try {
      const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : ctx && ctx.agents
      return agents && typeof agents.get === 'function' ? agents.get(sessionId) : null
    } catch {
      return null
    }
  })()
  if (!agent) {
    return { ok: false, text: '这条会话现在没有活 Agent（窗口已关或刚重启过）⇒ 不能从表单建会话。请在自己的窗口里执行 `/handoff`。' }
  }
  const definition = (deps.commandDefs || []).find((row) => row && row.name === 'handoff')
  if (!definition) return { ok: false, text: '交接命令不可用（插件未完整加载）⇒ 请手动 `/handoff`。' }

  const model = textOf(params && params.model)
  const permission = textOf(params && params.perm)
  /* G-07 二次确认：**两种字段名都认**。
   * 老的分步表单页（wizard.js 自己的 HTML）送 `permConfirm`；
   * 应用内换届面板（lib/client.js 的 dbhp-* 面板）送的是语义更明确的 `permissionPresetConfirm`。
   * 2026-10-26 真机事故：面板只送后者、这里只认前者 ⇒ 人明明勾了确认，仍被拒"必须勾选二次确认"，
   * 换届当场卡死。字段名不一致属于契约漏配，接受两侧名字是最小且不会放宽门槛的修法
   * （仍然是"必须有人显式传来 true"，不传就是 false）。 */
  const permissionConfirmed = Boolean(
    params && (params.permConfirm === true || params.permissionPresetConfirm === true),
  )
  // G-07：服务端也要挡一道——页面上的勾选不能只靠前端。全盘写必须「显式选择 + 二次确认」。
  if (permission === DANGER_PERMISSION_PRESET && !permissionConfirmed) {
    return {
      ok: false,
      text:
        '拒绝执行：`danger-full-access`＝全盘写 + 免审批，必须在第 4 步**显式选择**并勾选**二次确认**才放行。' +
        '本次没有建会话、没有写任何文件；需要全盘写请回到第 4 步勾选确认，否则请选 workspace-write / read-only。',
    }
  }
  const retireNow = Boolean(params && params.retireNow)
  try {
    const result = await definition.handler({
      agent,
      rawInput: '',
      commandId: 'handoff-wizard',
      params: {
        key: textOf(params && params.key),
        preset: textOf(params && params.preset),
        ...(model ? { model } : {}),
        ...(permission ? { perm: permission } : {}),
        /* 把"人已确认危险档"这件事原样传给命令层：命令层还要再传给 create_domain_session，
           否则宿主侧 G-07 门（session-factory）会用"没确认"再拒一次（第二处断点）。 */
        ...(permissionConfirmed ? { permConfirm: true } : {}),
        title: textOf(params && params.title),
        ...(textOf(params && params.task) ? { task: textOf(params && params.task) } : {}),
        target: 'new',
        ...(retireNow ? { retire: 'now' } : {}),
      },
    })
    return { ok: result && result.kind === 'success', kind: result && result.kind, text: (result && result.text) || '' }
  } catch (error) {
    return { ok: false, text: `表单执行失败：${error?.message || String(error)}` }
  }
}
