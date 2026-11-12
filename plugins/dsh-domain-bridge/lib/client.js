/**
 * dsh-domain-bridge — browser half.
 *
 * Six Host commands open a self-rendered v9 card menu (the Host popupSelect shell renders
 * hashed CSS-module classes, so a plugin cannot restyle it); popupSelect stays as the rollback.
 * `/handoff` is special:
 * a popup cannot hold a multi-level form (the Host popup closes on the first pick), so the
 * bare `/handoff` token now runs an `action` that mounts a full-screen panel inside the
 * `shell.overlay` slot. The panel is an accordion — identity / preset / model / permission /
 * title+task — reads its initial values from `POST /handoff-wizard/data`, and submits through
 * the SAME handler as the typed command (`POST /handoff-wizard/run` → `invocation.params`).
 * The old local HTML page remains as a fallback link (“用旧版网页设置”).
 *
 * Contract notes (checked against the Host packages, 2026-10-23):
 *   · commandUi.decorate({ name, available, ui:{ kind:'action', run(session) } })
 *     → ui-commands `invoke()` consumes the token and calls `ui.run(session)`.
 *   · ctx.slots.inject('shell.overlay', () => ctx.slots.register({...}, Component))
 *     → the layout renders `renderSlot("shell.overlay", {})` in a pointer-events:none layer.
 */

// 2.0（T16b 2026-11-03）：`id` 必须是**安装包名**——宿主按包名找这条注册，
// 对不上就整页 `Failed to load plugins`（不是只坏本插件）。
// 注意下面的 `PREFIX`、日志标签、`dsh-domain-bridge-hub/-client` 的 postMessage 协议、
// DOM/localStorage 的 key 都**不是**包名：路由前缀与数据目录绑定的是 shared.js 的 `PLUGIN` 常量，
// 换包名时别顺手改它们。
window.__ModuleLoader__.load({
  id: 'dsh-post-owner',
  factory(require) {
    const PREFIX = '/api/dsh-domain-bridge'

    /* 要给哪些命令挂 UI 装饰（`command.decorate`）。
       ★ v1.1（2026-11-05）：从 4 条补到 9 条 ★
       以前只有 register / initialize / handoff / retire —— release / post / newpost / unpost / deretire
       这 5 条**从来没被装饰过**，所以斜杠菜单里根本不出现（能执行、但点了没反应），
       这是"斜杠命令敲不出来"的**一半根因**（另一半是 menu.js 的 buildMenuOptions 只认 5 条，已补）。
       现在九条全部装饰，与 `buildCommandDefs` 的命令面逐字对齐。 */
    const SPECS = [
      { name: 'register' },
      { name: 'initialize' },
      { name: 'handoff' },
      { name: 'retire' },
      { name: 'release' },
      { name: 'post' },
      { name: 'newpost' },
      { name: 'unpost' },
      { name: 'deretire' },
    ]

    async function post(path, payload) {
      const response = await fetch(`${PREFIX}/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      if (!response.ok) throw new Error(`bridge ${path} ${response.status}`)
      return response.json()
    }

    /**
     * v0.8.9：「打开分步表单」必须由**客户端**自己开窗，不能指望回执。
     *
     * 宿主弹窗壳把 `onSelect` 的返回值**整个丢掉**（ui-commands 的 `PopupSelectController.settle`
     * 只看它抛不抛错，然后关壳、把焦点还给输入框）⇒ 回执里只有一句话/一个地址的动作，在界面上
     * 等于"点了没反应"（用户 2026-10-22 报的就是这条：点「逐项设置参数」什么都不出）。
     *
     * 两点讲究：
     *   ① 地址由客户端按同一份路由拼（`<origin>/api/dsh-domain-bridge/handoff-wizard?sessionId=…`），
     *      不去解析回执文本——回执在这个壳里根本显示不出来。
     *   ② **必须在任何 await 之前**调 `window.open`：用户手势一过期，浏览器就当 popup 拦掉。
     * 桌面端主窗口对 http(s) 的 `window.open` 是 `shell.openExternal`（app.asar 的
     * setWindowOpenHandler），所以这一下＝用系统默认浏览器打开表单。
     *
     * 现在它是面板里的「用旧版网页设置」入口，也是 `shell.overlay` 不可用时的退路。
     */
    function openHandoffWizard(sessionId) {
      const url = `${location.origin}${PREFIX}/handoff-wizard?sessionId=${encodeURIComponent(sessionId)}`
      try {
        window.open(url, '_blank', 'noopener,noreferrer')
      } catch (error) {
        console.warn('[dsh-domain-bridge] 打不开分步表单：', error)
      }
      return url
    }

    function sessionIdOf(session) {
      return session && session.sessionId ? String(session.sessionId) : ''
    }

    /* ══════════════════════════════════════════════════════════════════════════
       v0.9.x：后台建好的会话「自动切到前台」
       ──────────────────────────────────────────────────────────────────────────
       宿主在 create_domain_session 成功后记一条待打开请求（state/ui-open.json），
       客户端按固定节奏轮询只读路由 GET /ui-open，然后走**唯一正规入口**
       `uiWorkspace.openSession(sessionId)` 把那条会话选中并打开对话。

       为什么不在 host 里做：宿主侧没有 Host→Renderer 导航通道，只有渲染层能切会话。

       三条纪律（用户 2026-10-28 拍板）：
         · 轮询到**新的** at 才处理（at 记在 localStorage，刷新页面不会重复抢焦点）；
         · 会话还没进 renderer 的会话列表时先等（最多 5s），再 `sessions.refresh()` 追一次；
           openSession 抛错也 refresh 后重试一次——不加这两步就会撞 `sessions.retain: unknown session`；
         · 全失败 / 开关关掉 ⇒ 只在角落出一行可点提示，**不抢焦点**（批量建域会话时别乱跳）。
       ══════════════════════════════════════════════════════════════════════════ */

    const UI_OPEN_HANDLED_KEY = 'dsh-domain-bridge.uiOpen.handled'
    const UI_OPEN_HINT_ID = 'dsh-domain-bridge-ui-open-hint'
    const UI_OPEN_POLL_MS = 3000
    const UI_OPEN_FIRST_MS = 1500

    /** 本实例的轮询状态。HMR 重跑会重建它；localStorage 里的已处理指纹保证不重复抢焦点。 */
    const autoOpenState = { handled: null, busy: false, failures: 0, stopped: false, stop: null }

    const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

    /** 取服务（拿不到 / get 抛错都回 undefined）：自动切换是增强，不能因取服务失败炸掉轮询。 */
    function serviceOf(context, name) {
      try {
        return context && typeof context.get === 'function' ? context.get(name) : undefined
      } catch {
        return undefined
      }
    }

    /** 与 host 的 shortId() 同一口径：session-<uuid> → sess-<前 8 位>（只用于文案）。 */
    function shortSessionId(sessionId) {
      const raw = String(sessionId || '')
      if (!raw) return ''
      return 'sess-' + raw.replace(/^session-/, '').slice(0, 8)
    }

    /**
     * 从 `sessions.list` 里取「已经在 renderer 会话列表里的 id 集合」。
     * `list` 是 store（getSnapshot()）+ subscribe 的组合；形状按实测兼容三种：
     * `byId` 映射 / `sessions` 或 `list` 数组 / 直接就是数组。取不到 ⇒ 空集合（当成"还没出现"）。
     */
    function knownSessionIds(sessions) {
      const ids = new Set()
      if (!sessions) return ids
      let snapshot = null
      try {
        const store = sessions.list
        snapshot = store && typeof store.getSnapshot === 'function' ? store.getSnapshot() : store
      } catch {
        snapshot = null
      }
      const visit = (rows) => {
        if (!Array.isArray(rows)) return
        for (const row of rows) {
          const id = row && (row.sessionId || row.id)
          if (id) ids.add(String(id))
        }
      }
      if (snapshot && typeof snapshot === 'object') {
        if (Array.isArray(snapshot)) {
          visit(snapshot)
        } else {
          const byId = snapshot.byId && typeof snapshot.byId === 'object' ? snapshot.byId : null
          if (byId) for (const id of Object.keys(byId)) ids.add(String(id))
          visit(snapshot.sessions)
          visit(snapshot.list)
        }
      }
      return ids
    }

    /**
     * v1.1：给 hub 的「认领」二级面板返回**完整会话列表**（去重；含 cwd / 标题 / 是否归档）。
     * 用 installAutoOpenSession 里缓存到 window 的 sessions 服务；取不到 ⇒ 空数组（面板会如实说列不出）。
     */
    function listSessionsForHub() {
      const sessions = (typeof window !== 'undefined' && window.__dshBridgeSessions) || null
      if (!sessions) return []
      let snapshot = null
      try {
        const store = sessions.list
        snapshot = store && typeof store.getSnapshot === 'function' ? store.getSnapshot() : store
      } catch {
        snapshot = null
      }
      const out = []
      const idOf = (r) => (r && (r.sessionId || r.id)) || ''
      const one = (r, fallbackId) => {
        if (!r || typeof r !== 'object') {
          if (fallbackId) out.push({ id: String(fallbackId), title: '', cwd: '', archived: false })
          return
        }
        const id = idOf(r) || fallbackId
        if (!id) return
        const hdr = r.header || (r.session && r.session.header) || {}
        const cwd = String(r.cwd || r.workingDirectory || hdr.cwd || '')
        const title = String(r.title || r.name || hdr.title || '')
        const archived = r.archived === true || r.isArchived === true || r.state === 'archived' || hdr.archived === true
        out.push({ id: String(id), title, cwd, archived })
      }
      const visit = (rows) => {
        if (Array.isArray(rows)) for (const r of rows) one(r, '')
      }
      if (snapshot && typeof snapshot === 'object') {
        if (Array.isArray(snapshot)) visit(snapshot)
        else {
          const byId = snapshot.byId && typeof snapshot.byId === 'object' ? snapshot.byId : null
          if (byId) for (const key of Object.keys(byId)) one(byId[key], key)
          visit(snapshot.sessions)
          visit(snapshot.list)
        }
      }
      const seen = new Set()
      const uniq = []
      for (const row of out) {
        if (seen.has(row.id)) continue
        seen.add(row.id)
        uniq.push(row)
      }
      return uniq
    }

    /** 等这条会话出现在列表里；最多等 budgetMs，每秒看一眼。 */
    async function waitForSession(sessions, sessionId, budgetMs) {
      const started = Date.now()
      for (;;) {
        if (knownSessionIds(sessions).has(sessionId)) return true
        if (Date.now() - started >= budgetMs) return false
        await sleep(1000)
      }
    }

    /**
     * 把一条**已建好但可能还没同步到 renderer** 的会话切到前台。
     * 顺序：等列表出现（5s）→ 没有就 refresh() 再等一小段 → openSession（抛错再 refresh + 重试一次）。
     * 返回 `{ok:true}` 或 `{ok:false, reason}`；永不抛。
     */
    async function openSessionWhenReady(sessions, workspace, sessionId) {
      if (!workspace || typeof workspace.openSession !== 'function') {
        return { ok: false, reason: 'uiWorkspace 服务不可用（渲染层没有 openSession）' }
      }
      if (!sessionId) return { ok: false, reason: '缺少会话 id' }

      let known = await waitForSession(sessions, sessionId, 5000)
      if (!known) {
        try {
          if (sessions && typeof sessions.refresh === 'function') await sessions.refresh()
        } catch (error) {
          console.warn('[dsh-domain-bridge] 刷新会话列表失败（继续等一次）：', error)
        }
        known = await waitForSession(sessions, sessionId, 1500)
      }
      if (!known) return { ok: false, reason: '会话还没出现在 renderer 的会话列表里（等了 5s + 刷新一次）' }

      const attempt = () => workspace.openSession(sessionId)
      try {
        attempt()
        return { ok: true, reason: null }
      } catch (first) {
        // 列表里有、openSession 仍抛：典型是 `sessions.retain: unknown session` 的竞态。
        // 只补一次 refresh + 重试，不再无限重试（否则每 3s 轮询会把控制台刷满）。
        try {
          if (sessions && typeof sessions.refresh === 'function') await sessions.refresh()
          await sleep(300)
          attempt()
          return { ok: true, reason: null }
        } catch (second) {
          return { ok: false, reason: (second && second.message) || String(second || first) }
        }
      }
    }

    function readHandledKey() {
      try {
        return window.localStorage ? String(window.localStorage.getItem(UI_OPEN_HANDLED_KEY) || '') : ''
      } catch {
        return ''
      }
    }

    function writeHandledKey(key) {
      try {
        if (window.localStorage) window.localStorage.setItem(UI_OPEN_HANDLED_KEY, key)
      } catch {
        // 隐私模式 / 存储被禁：只影响"刷新后不重复处理"，不影响本次自动切换。
      }
    }

    /** 摘掉兜底提示（切换成功或来了更新的请求时）。 */
    function removeUiOpenHint() {
      try {
        const node = document.getElementById(UI_OPEN_HINT_ID)
        if (node && node.parentNode) node.parentNode.removeChild(node)
      } catch {
        /* 提示条删不掉不影响主流程 */
      }
    }

    /**
     * 角落里的兜底提示（**不抢焦点**）：一行「新会话已建好 sess-xxx，点此打开」＋一行原因。
     * 用纯 DOM 而不是 React/slot：它只在异常路径出现，没必要为它引一条渲染依赖。
     * 点击走与自动切换完全相同的 `openSessionWhenReady()`，不再另写一套打开逻辑。
     */
    function showUiOpenHint(context, sessionId, note) {
      try {
        if (!document.body) return
        const short = shortSessionId(sessionId)
        let host = document.getElementById(UI_OPEN_HINT_ID)
        if (!host) {
          host = document.createElement('div')
          host.id = UI_OPEN_HINT_ID
          host.setAttribute('role', 'status')
          host.style.cssText = [
            'position:fixed',
            'right:18px',
            'bottom:18px',
            'z-index:2147483000',
            'display:flex',
            'align-items:flex-start',
            'gap:10px',
            'max-width:360px',
            'padding:10px 12px',
            'border:1px solid var(--slot-line, rgba(70,70,78,.17))',
            'border-radius:10px',
            'background:var(--c-card, #ffffff)',
            'color:var(--fg, #1d1d20)',
            'box-shadow:0 12px 28px -18px rgba(60,60,70,.55)',
            'font:12.5px/1.55 "PingFang SC","Microsoft YaHei UI","Microsoft YaHei",system-ui,sans-serif',
            'pointer-events:auto',
          ].join(';')

          const text = document.createElement('div')
          text.style.cssText = 'display:flex;flex-direction:column;gap:2px;min-width:0'
          const line = document.createElement('button')
          line.type = 'button'
          line.dataset.role = 'open'
          line.style.cssText = [
            'padding:0',
            'border:0',
            'background:none',
            'color:var(--accent, #3c3c42)',
            'font:inherit',
            'font-weight:600',
            'text-align:left',
            'cursor:pointer',
            'text-decoration:underline',
            'text-underline-offset:2px',
          ].join(';')
          const why = document.createElement('span')
          why.dataset.role = 'note'
          why.style.cssText = 'color:var(--dim2, #9d9384);font-size:11px;line-height:1.5'
          text.append(line, why)

          const close = document.createElement('button')
          close.type = 'button'
          close.dataset.role = 'close'
          close.textContent = '×'
          close.title = '关掉这条提示'
          close.setAttribute('aria-label', '关掉这条提示')
          close.style.cssText = [
            'flex:none',
            'width:20px',
            'height:20px',
            'padding:0',
            'border:0',
            'border-radius:5px',
            'background:none',
            'color:var(--dim, #766d5f)',
            'font:inherit',
            'font-size:15px',
            'line-height:1',
            'cursor:pointer',
          ].join(';')
          close.addEventListener('click', removeUiOpenHint)

          host.append(text, close)
          document.body.append(host)
        }

        const line = host.querySelector('[data-role="open"]')
        const why = host.querySelector('[data-role="note"]')
        if (line) {
          line.textContent = `新会话已建好 ${short}，点此打开`
          line.onclick = () => {
            const workspace = serviceOf(context, 'uiWorkspace')
            const sessions = serviceOf(context, 'sessions')
            void openSessionWhenReady(sessions, workspace, sessionId).then((result) => {
              if (result.ok) {
                console.log(`[dsh-domain-bridge] 已从提示条打开新会话 ${short}`)
                removeUiOpenHint()
              } else if (why) {
                why.textContent = `还是没打开（${result.reason}）；请点左侧栏那一条`
              }
            })
          }
        }
        if (why) why.textContent = note || ''
      } catch (error) {
        console.warn('[dsh-domain-bridge] 兜底提示没渲染出来（不影响其他功能）：', error)
      }
    }

    /**
     * 处理一条待打开请求（串行；同一时刻只处理一条）。
     * 开关关掉（`enabled === false`）⇒ 只出提示；否则尝试切换，失败也落提示。
     */
    async function handleUiOpen(context, request, enabled) {
      const sessionId = String(request.sessionId || '')
      const short = shortSessionId(sessionId)
      if (!enabled) {
        console.log(`[dsh-domain-bridge] 新会话 ${short} 已建好；自动切前台已关闭（config.autoOpenSession=false）⇒ 只出提示`)
        showUiOpenHint(context, sessionId, '自动切换已关闭（config.autoOpenSession=false）')
        return
      }
      const workspace = serviceOf(context, 'uiWorkspace')
      const sessions = serviceOf(context, 'sessions')
      const result = await openSessionWhenReady(sessions, workspace, sessionId)
      if (result.ok) {
        console.log(`[dsh-domain-bridge] 新会话 ${short} 已自动切到前台`)
        removeUiOpenHint()
        return
      }
      console.warn(`[dsh-domain-bridge] 新会话 ${short} 没能自动切到前台：${result.reason}`)
      showUiOpenHint(context, sessionId, `自动切换没成功（${result.reason}）`)
    }

    /**
     * 轮询只读路由 `/ui-open`。只读、幂等、失败退避：连续 5 次读不到（宿主还是旧版 /
     * 路由没挂上）就停掉本实例的轮询，避免每 3 秒往控制台刷一条 404。
     */
    async function pollUiOpen(context) {
      if (autoOpenState.busy || autoOpenState.stopped || document.hidden) return
      let body = null
      try {
        const response = await fetch(`${PREFIX}/ui-open`, { cache: 'no-store' })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        body = await response.json()
      } catch (error) {
        autoOpenState.failures += 1
        if (autoOpenState.failures >= 5) {
          autoOpenState.stopped = true
          console.warn(
            '[dsh-domain-bridge] /ui-open 连续 5 次读不到（宿主插件可能还是旧版，或路由没挂上）⇒ ' +
              '本实例不再轮询「自动切前台」；重启 dsh 后生效。',
            error,
          )
        }
        return
      }
      autoOpenState.failures = 0
      const request = body && body.uiOpen
      if (!request || typeof request.sessionId !== 'string' || !request.sessionId) return

      // 指纹 = at + sessionId：同一批里连建两条时两条都会被处理；刷新页面时已处理的不会重放。
      const key = `${request.at || ''}|${request.sessionId}`
      if (key === autoOpenState.handled) return
      if (readHandledKey() === key) {
        autoOpenState.handled = key
        return
      }
      autoOpenState.handled = key
      writeHandledKey(key)
      autoOpenState.busy = true
      try {
        await handleUiOpen(context, request, body.enabled !== false)
      } catch (error) {
        // 处理一条请求失败不能让 3 秒轮询从此停摆（下一条还要能切）。
        console.warn('[dsh-domain-bridge] 处理待打开请求时异常（已忽略，轮询继续）：', error)
      } finally {
        autoOpenState.busy = false
      }
    }

    /**
     * 挂上轮询。用 `ctx.inject(['sessions','uiWorkspace'], …)` 拿两个可选服务：
     * 拿不到也只 warn——自动切换是增强，不能让客户端插件整体加载失败。
     */
    function installAutoOpenSession(ctx) {
      ctx.inject(['sessions', 'uiWorkspace'], (mctx) => {
        // v1.1：把 sessions 服务缓存到 window，供 hub 的「认领」二级面板取完整会话列表（跨闭包用）。
        try { window.__dshBridgeSessions = mctx.get('sessions') || null } catch { window.__dshBridgeSessions = null }
        if (typeof mctx.effect !== 'function') {
          console.warn('[dsh-domain-bridge] ctx.effect 不可用 ⇒ 不启用「新会话自动切前台」')
          return
        }
        mctx.effect(() => {
          // HMR 会重跑本文件（与上面 hub 监听同一个坑）：先停掉上一个实例的轮询，
          // 否则两个定时器同时读 /ui-open（虽然 localStorage 去重能兜住"重复切"，但 404 会刷两倍）。
          try {
            if (typeof window.__dshDomainBridgeAutoOpenStop === 'function') window.__dshDomainBridgeAutoOpenStop()
          } catch {
            /* 旧实例的 stop 抛错不影响新实例 */
          }
          autoOpenState.stopped = false
          autoOpenState.failures = 0
          const first = setTimeout(() => {
            void pollUiOpen(mctx)
          }, UI_OPEN_FIRST_MS)
          const timer = setInterval(() => {
            void pollUiOpen(mctx)
          }, UI_OPEN_POLL_MS)
          const stop = () => {
            clearTimeout(first)
            clearInterval(timer)
          }
          autoOpenState.stop = stop
          window.__dshDomainBridgeAutoOpenStop = stop
          console.log('[dsh-domain-bridge] 已启用「新会话自动切前台」轮询（GET /ui-open，每 3s）')
          return () => {
            stop()
            if (autoOpenState.stop === stop) autoOpenState.stop = null
            if (window.__dshDomainBridgeAutoOpenStop === stop) window.__dshDomainBridgeAutoOpenStop = null
          }
        }, 'domain-bridge: auto-open newly created session')
      })
    }

    /* @handoff-panel:start — 纯 DOM 面板（预览页会原样抽走这一段，所以别在里面依赖 React） */

    const PANEL_CSS = `

/* ─────────────────────────────────────────────────────────────
   v9 新拟物 · 换届面板
   亮色＝暖纸（大圆角 / 松行高 / 纸片浮起）
   暗色＝冷黑（小圆角 / 细网格 / 扁平发丝分隔）
   两套是结构分家，不是只换颜色；嵌套层级一律用底色凹陷表示。
   ───────────────────────────────────────────────────────────── */
.dbhp-host{position:fixed;inset:0;z-index:40;pointer-events:none;--dbhp-sans:"PingFang SC","Microsoft YaHei UI","Microsoft YaHei","Noto Sans SC","Segoe UI",-apple-system,system-ui,sans-serif;--dbhp-mono:ui-monospace,"Cascadia Mono",Consolas,"SF Mono","Liberation Mono",monospace;
/* ────────────────────────────────────────────────────────────────────────────
   ★ v1.2（2026-11-05 用户定：以样稿为准）★
   这一批 token 全部对齐**体系总览 GUI 的正本页**（space/hub.html 那套 token），
   不再用 v9 早期那套暖纸 + 青绿 accent。fallback 就是正本的实际色值，
   宿主给不给 --c-* 都不影响观感。
   亮档圆角 9px / 暗档 6px —— **结构分家，不是只换色**。
   ──────────────────────────────────────────────────────────────────────────── */
--dbhp-r-card:9px;--dbhp-r-slot:6px;--dbhp-r-well:6px;--dbhp-lh:1.6;--dbhp-gap:8px;--dbhp-row-h:46px;--dbhp-pad:18px;
--dbhp-panel-bg:var(--c-card,#eeeeef);--dbhp-card-bg:var(--c-chip,#ffffff);--dbhp-slot-bg:var(--c-chip,#ffffff);
--dbhp-well:var(--well,rgba(240,240,242,.75));--dbhp-well-hover:var(--well-hover,rgba(232,232,235,.88));--dbhp-well-deep:var(--well-main,rgba(244,244,246,.8));
--dbhp-line:var(--slot-line,rgba(70,70,78,.17));--dbhp-line-soft:var(--hair,rgba(70,70,78,.13));--dbhp-dash:var(--dash,rgba(70,70,78,.24));
--dbhp-fg:var(--fg,#1d1d20);--dbhp-fg-2:var(--dim,#766d5f);--dbhp-dim:var(--dim,#766d5f);--dbhp-dim2:var(--dim2,#9d9384);
--dbhp-accent:var(--accent,#3c3c42);--dbhp-accent-soft:var(--accent-soft,rgba(60,60,66,.07));--dbhp-accent-line:var(--accent-line,rgba(60,60,66,.28));
--dbhp-on-accent:var(--c-chip,#ffffff);--dbhp-danger:#9c3f2e;--dbhp-mask:rgba(0,0,0,.28);
--dbhp-shadow-card:var(--shadow-panel,0 34px 74px -46px rgba(60,60,70,.5),0 0 0 1px rgba(255,255,255,.55) inset);
--dbhp-shadow-slot:var(--shadow-slot,0 1px 2px rgba(60,60,70,.16),0 6px 14px -5px rgba(60,60,70,.26));--dbhp-grid:none}
/* 暗档：冷黑 + 小圆角（6px）—— 与亮档 9px 相对，**结构分家** */
body[data-ds-dark-theme] .dbhp-host,.dbhp-host[data-dbhp-theme="dark"]{--dbhp-r-card:6px;--dbhp-r-slot:4px;--dbhp-r-well:4px;--dbhp-lh:1.5;--dbhp-gap:0px;--dbhp-row-h:40px;--dbhp-pad:14px;
--dbhp-panel-bg:var(--bg,#0b0b0c);--dbhp-card-bg:var(--c-card,rgba(26,26,29,.97));--dbhp-slot-bg:transparent;
--dbhp-well:var(--well,rgba(18,18,20,.62));--dbhp-well-hover:var(--well-hover,rgba(28,28,31,.72));--dbhp-well-deep:var(--panel,#08080a);
--dbhp-line:var(--line2,#2b2b30);--dbhp-line-soft:var(--hair2,rgba(226,226,229,.075));--dbhp-dash:var(--dash,rgba(226,226,229,.26));
--dbhp-fg:var(--fg,#e3e3e5);--dbhp-fg-2:var(--dim,#9b9b9e);--dbhp-dim:var(--dim,#9b9b9e);--dbhp-dim2:var(--dim2,#6a6a6e);
--dbhp-accent:var(--accent,#cfd0d3);--dbhp-accent-soft:var(--accent-soft,rgba(207,208,211,.07));--dbhp-accent-line:var(--accent-line,rgba(207,208,211,.30));
--dbhp-on-accent:var(--bg,#0b0b0c);--dbhp-danger:#c56b5a;--dbhp-mask:rgba(0,0,0,.60);
--dbhp-shadow-card:var(--shadow-panel,0 34px 80px -46px rgba(0,0,0,.98),0 0 0 1px rgba(255,255,255,.015) inset);
--dbhp-shadow-slot:var(--shadow-slot,0 1px 1px rgba(0,0,0,.4),0 3px 6px -2px rgba(0,0,0,.5));--dbhp-grid:none}
.dbhp-backdrop{position:fixed;inset:0;pointer-events:auto;display:flex;align-items:center;justify-content:center;padding:24px;background:var(--dbhp-mask);-webkit-backdrop-filter:blur(9px) saturate(.94);backdrop-filter:blur(9px) saturate(.94);animation:dbhp-fade .16s ease-out}
.dbhp-backdrop[hidden]{display:none}
.dbhp-panel{box-sizing:border-box;width:min(760px,100%);max-height:min(86vh,780px);display:flex;flex-direction:column;background:var(--dbhp-panel-bg);background-image:var(--dbhp-grid);color:var(--dbhp-fg);border:1px solid var(--dbhp-line);border-radius:var(--dbhp-r-card);box-shadow:var(--dbhp-shadow-card);font-family:var(--dbhp-sans);font-size:12.5px;line-height:var(--dbhp-lh);overflow:hidden;user-select:text;animation:dbhp-rise .18s cubic-bezier(.2,.7,.3,1)}
.dbhp-panel:focus{outline:none}
.dbhp-head{display:flex;align-items:flex-start;gap:12px;padding:var(--dbhp-pad) var(--dbhp-pad) 12px}
.dbhp-head-text{min-width:0;flex:1}
.dbhp-title{margin:0;font-size:17px;font-weight:700;letter-spacing:.01em;line-height:1.3;color:var(--dbhp-fg)}
.dbhp-sub{margin:4px 0 0;font-size:11.5px;color:var(--dbhp-dim2);font-variant-numeric:tabular-nums;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dbhp-head-actions{flex:none;display:flex;align-items:center;gap:8px;margin-left:auto}
.dbhp-legacy{padding:0;border:0;border-bottom:1px dashed var(--dbhp-dash);background:none;color:var(--dbhp-dim2);font:inherit;font-size:11px;line-height:1.5;cursor:pointer;white-space:nowrap}
.dbhp-legacy:hover,.dbhp-legacy:focus-visible{color:var(--dbhp-fg);outline:none;border-bottom-color:var(--dbhp-accent-line)}
.dbhp-x{flex:none;width:26px;height:26px;padding:0;display:flex;align-items:center;justify-content:center;border:1px solid transparent;border-radius:var(--dbhp-r-well);background:none;color:var(--dbhp-dim);font:inherit;font-size:17px;line-height:1;cursor:pointer}
.dbhp-x:hover,.dbhp-x:focus-visible{color:var(--dbhp-fg);border-color:var(--dbhp-line);background:var(--dbhp-well-hover);outline:none}
.dbhp-search{display:flex;align-items:center;gap:8px;padding:0 var(--dbhp-pad) 12px;border-bottom:1px solid var(--dbhp-line-soft)}
.dbhp-search-input{flex:1;min-width:0;box-sizing:border-box;padding:8px 12px;border:1px solid var(--dbhp-line-soft);border-radius:var(--dbhp-r-well);background:var(--dbhp-well);color:var(--dbhp-fg);font:inherit;font-size:12.5px;outline:none;box-shadow:inset 0 1px 2px rgba(60,60,70,.06)}
.dbhp-search-input::placeholder{color:var(--dbhp-dim2)}
.dbhp-search-input::-webkit-search-cancel-button,.dbhp-search-input::-webkit-search-decoration{-webkit-appearance:none;appearance:none;display:none}
.dbhp-search-input:focus{border-color:var(--dbhp-accent-line)}
.dbhp-search-input:disabled{opacity:.45;cursor:not-allowed}
.dbhp-search-count{min-width:58px;text-align:right;font-size:11px;color:var(--dbhp-dim2);font-variant-numeric:tabular-nums;white-space:nowrap}
.dbhp-search-clear{padding:3px 9px;border:1px solid var(--dbhp-line);border-radius:var(--dbhp-r-well);background:none;color:var(--dbhp-dim);font:inherit;font-size:11px;cursor:pointer}
.dbhp-search-clear:hover,.dbhp-search-clear:focus-visible{color:var(--dbhp-fg);background:var(--dbhp-well-hover);outline:none}
.dbhp-search-clear[hidden]{display:none}
.dbhp-body{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--dbhp-line) transparent}
.dbhp-body::-webkit-scrollbar{width:9px}
.dbhp-body::-webkit-scrollbar-thumb{background:var(--dbhp-line);border-radius:8px;border:3px solid var(--dbhp-panel-bg)}
.dbhp-state{margin:0;padding:34px 18px;text-align:center;color:var(--dbhp-dim);font-size:12.5px}
.dbhp-state-error{padding:22px 18px;color:var(--dbhp-danger);text-align:left;line-height:1.65}
.dbhp-state-error[hidden],.dbhp-state[hidden],.dbhp-rows[hidden]{display:none}
.dbhp-retry{margin-top:10px;padding:6px 13px;border:1px dashed var(--dbhp-dash);border-radius:var(--dbhp-r-well);background:none;color:var(--dbhp-fg);font:inherit;font-size:12px;cursor:pointer}
.dbhp-retry:hover,.dbhp-retry:focus-visible{background:var(--dbhp-well-hover);outline:none;border-style:solid}
/* 亮色：行＝浮在托盘上的纸片；暗色：行＝发丝分隔的扁平段（见下方覆盖） */
.dbhp-rows{display:flex;flex-direction:column;gap:var(--dbhp-gap);padding:12px var(--dbhp-pad) 14px}
.dbhp-row{background:var(--dbhp-slot-bg);border:1px solid var(--dbhp-line);border-top-color:rgba(255,255,255,.9);border-radius:var(--dbhp-r-slot);box-shadow:var(--dbhp-shadow-slot);overflow:hidden;transition:border-color 140ms,box-shadow 140ms}
.dbhp-row.is-open{border-color:var(--dbhp-accent-line)}
.dbhp-row-head{box-sizing:border-box;width:100%;display:grid;grid-template-columns:26px minmax(92px,auto) minmax(0,1fr) 14px;align-items:center;gap:10px;min-height:var(--dbhp-row-h);padding:8px 13px;border:0;background:none;color:var(--dbhp-fg);font:inherit;text-align:left;cursor:pointer}
.dbhp-row-head:hover{background:var(--dbhp-well)}
.dbhp-row-head:focus-visible{outline:none;box-shadow:inset 0 0 0 1px var(--dbhp-accent-line)}
.dbhp-row-no{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;border:1px dashed var(--dbhp-dash);border-radius:6px;font-size:11px;color:var(--dbhp-dim2);font-variant-numeric:tabular-nums}
.dbhp-row.is-open .dbhp-row-no{border-style:solid;border-color:var(--dbhp-accent-line);color:var(--dbhp-accent)}
.dbhp-row-title{font-size:13px;font-weight:600;letter-spacing:.01em;white-space:nowrap;color:var(--dbhp-fg)}
.dbhp-row-summary{min-width:0;justify-self:end;max-width:100%;text-align:right;color:var(--dbhp-fg-2);font-size:12px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.dbhp-row-summary.is-slot{color:var(--dbhp-dim2);border-bottom:1px dashed var(--dbhp-dash);padding-bottom:1px}
.dbhp-caret{width:6px;height:6px;border-right:1px solid var(--dbhp-dim);border-bottom:1px solid var(--dbhp-dim);transform:rotate(45deg) translate(-1px,-1px);transition:transform .16s ease;justify-self:end}
.dbhp-row.is-open .dbhp-caret{transform:rotate(225deg) translate(-1px,-1px)}
.dbhp-row-body{padding:2px 13px 13px;background:var(--dbhp-well);border-top:1px solid var(--dbhp-line-soft)}
.dbhp-row-body[hidden]{display:none}
.dbhp-opts{display:flex;flex-direction:column;gap:2px;padding-top:8px}
.dbhp-opt{box-sizing:border-box;width:100%;display:flex;align-items:flex-start;gap:9px;padding:7px 9px;border:1px solid transparent;border-radius:var(--dbhp-r-well);background:none;color:var(--dbhp-fg);font:inherit;text-align:left;cursor:pointer}
.dbhp-opt:hover{background:var(--dbhp-well-hover)}
.dbhp-opt:focus-visible{outline:none;border-color:var(--dbhp-accent-line)}
.dbhp-opt.is-sel{border-color:var(--dbhp-accent-line);border-style:solid;background:var(--dbhp-accent-soft)}
.dbhp-tick{flex:none;width:14px;height:14px;margin-top:2px;display:flex;align-items:center;justify-content:center;border:1px dashed var(--dbhp-dash);border-radius:4px;color:transparent;font-size:10px;line-height:1;font-weight:700}
.dbhp-opt.is-sel .dbhp-tick{border-style:solid;border-color:var(--dbhp-accent);background:var(--dbhp-accent);color:var(--dbhp-on-accent)}
.dbhp-opt-text{min-width:0;display:flex;flex-direction:column;gap:1px}
.dbhp-opt-label{font-size:12.5px;line-height:1.45;overflow-wrap:anywhere}
.dbhp-opt.is-sel .dbhp-opt-label{font-weight:600}
.dbhp-opt-detail{font-size:11px;line-height:1.45;color:var(--dbhp-dim);overflow-wrap:anywhere}
.dbhp-empty{padding:16px 12px;border:1px dashed var(--dbhp-dash);border-radius:var(--dbhp-r-well);color:var(--dbhp-dim2);font-size:12px;text-align:center;background:transparent}
.dbhp-hint{margin-top:9px;color:var(--dbhp-dim2);font-size:11px;line-height:1.6}
.dbhp-manual{display:flex;align-items:center;gap:6px;margin-top:9px}
.dbhp-manual-input{flex:1;min-width:0;box-sizing:border-box;padding:6px 9px;border:1px dashed var(--dbhp-dash);border-radius:var(--dbhp-r-well);background:transparent;color:var(--dbhp-fg);font:inherit;font-size:12px;outline:none}
.dbhp-manual-input::placeholder{color:var(--dbhp-dim2)}
.dbhp-manual-input:focus{border-style:solid;border-color:var(--dbhp-accent-line)}
.dbhp-manual-btn{flex:none;padding:6px 11px;border:1px solid var(--dbhp-line);border-radius:var(--dbhp-r-well);background:none;color:var(--dbhp-dim);font:inherit;font-size:11.5px;cursor:pointer}
.dbhp-manual-btn:hover,.dbhp-manual-btn:focus-visible{color:var(--dbhp-fg);background:var(--dbhp-well-hover);outline:none}
.dbhp-label{display:block;margin:12px 0 5px;color:var(--dbhp-dim);font-size:11px;letter-spacing:.02em}
.dbhp-label:first-child{margin-top:8px}
.dbhp-input,.dbhp-textarea{box-sizing:border-box;width:100%;padding:8px 10px;border:1px solid var(--dbhp-line-soft);border-radius:var(--dbhp-r-well);background:var(--dbhp-well);color:var(--dbhp-fg);font:inherit;font-size:12.5px;outline:none;box-shadow:inset 0 1px 2px rgba(60,60,70,.06)}
.dbhp-input:focus,.dbhp-textarea:focus{border-color:var(--dbhp-accent-line)}
.dbhp-textarea{min-height:96px;line-height:1.6;resize:vertical;font-size:12px}
.dbhp-counter{display:block;margin-top:5px;text-align:right;color:var(--dbhp-dim2);font-size:11px;font-variant-numeric:tabular-nums}
.dbhp-collapse{margin-top:11px;padding:6px 13px;border:1px solid var(--dbhp-line);border-radius:var(--dbhp-r-well);background:none;color:var(--dbhp-dim);font:inherit;font-size:11.5px;cursor:pointer}
.dbhp-collapse:hover,.dbhp-collapse:focus-visible{color:var(--dbhp-fg);background:var(--dbhp-well-hover);outline:none}
.dbhp-foot{display:flex;align-items:flex-end;gap:12px;padding:12px var(--dbhp-pad) 14px;border-top:1px solid var(--dbhp-line-soft);background:var(--dbhp-panel-bg)}
.dbhp-foot-left{min-width:0;flex:1;display:flex;flex-direction:column;gap:4px}
.dbhp-status{min-width:0;max-height:78px;overflow-y:auto;color:var(--dbhp-dim);font-size:11.5px;line-height:1.55;white-space:pre-wrap;overflow-wrap:anywhere;scrollbar-width:thin}
.dbhp-status[hidden]{display:none}
.dbhp-status-line{white-space:pre-wrap;overflow-wrap:anywhere}
.dbhp-status.is-ok .dbhp-status-line{color:var(--dbhp-accent);font-weight:500}
.dbhp-status.is-err .dbhp-status-line{color:var(--dbhp-danger)}
.dbhp-status.is-busy .dbhp-status-line{color:var(--dbhp-dim2)}
.dbhp-receipt{margin-top:5px}
.dbhp-receipt summary{cursor:pointer;color:var(--dbhp-dim2);font-size:11px;list-style:none}
.dbhp-receipt summary::-webkit-details-marker{display:none}
.dbhp-receipt summary:before{content:"+ ";display:inline-block;width:9px}
.dbhp-receipt[open] summary:before{content:"− "}
.dbhp-receipt pre{max-height:120px;margin:5px 0 0;padding:8px 9px;border:1px solid var(--dbhp-line-soft);border-radius:var(--dbhp-r-well);background:var(--dbhp-well);color:var(--dbhp-dim);font-family:var(--dbhp-mono);font-size:10.5px;line-height:1.5;white-space:pre-wrap;overflow:auto}
.dbhp-primary{flex:none;padding:9px 18px;border:1px solid var(--dbhp-line);border-top-color:var(--dbhp-line-soft);border-radius:var(--dbhp-r-slot);background:var(--dbhp-card-bg);color:var(--dbhp-accent);font:inherit;font-size:12.5px;font-weight:600;letter-spacing:.01em;cursor:pointer;box-shadow:var(--dbhp-shadow-slot);transition:border-color 140ms,box-shadow 140ms,transform 140ms}
.dbhp-primary:hover{border-color:var(--dbhp-accent-line);transform:translateY(-1px)}
.dbhp-primary:active{transform:none}
.dbhp-primary:focus-visible{outline:2px solid var(--dbhp-accent-line);outline-offset:2px}
.dbhp-primary:disabled{opacity:.45;cursor:not-allowed;filter:none}
/* G-07 收尾（2026-10-26）：危险档的**二次确认区**。
   宿主侧硬门槛要求 permissionPresetConfirm === true 才放行 danger-full-access；
   以前这块 UI 只做在命令菜单里，面板（dbhp-*）没有 ⇒ 在面板里选危险档是死路。
   样式全部取自面板既有 token（凹陷井 + 虚线 + 警示色），不新造颜色。 */
.dbhp-danger{margin-top:10px;padding:10px 11px;background:var(--dbhp-well-deep);border:1px dashed var(--dbhp-dash);border-radius:var(--dbhp-r-well);box-shadow:inset 0 2px 6px -4px rgba(60,60,70,.4)}
.dbhp-danger[hidden]{display:none}
.dbhp-ack{display:flex;align-items:flex-start;gap:7px;font-size:11.5px;line-height:1.55;color:var(--dbhp-fg-2);cursor:pointer}
.dbhp-ack input{margin:2px 0 0;flex:none;accent-color:var(--dbhp-accent);cursor:pointer}
.dbhp-ack-why{margin:6px 0 0;font-size:11px;line-height:1.5;color:var(--dbhp-danger)}
.dbhp-ack-why[hidden]{display:none}
.dbhp-ack-on{margin:6px 0 0;font-size:11px;line-height:1.5;color:var(--dbhp-accent)}
.dbhp-ack-on[hidden]{display:none}
/* 暗色：结构分家 —— 行不再是一张张纸片，而是网格底上的扁平段，只用发丝线分隔 */
body[data-ds-dark-theme] .dbhp-rows,.dbhp-host[data-dbhp-theme="dark"] .dbhp-rows{gap:0;padding:0}
body[data-ds-dark-theme] .dbhp-row,.dbhp-host[data-dbhp-theme="dark"] .dbhp-row{background:transparent;border:0;border-bottom:1px solid var(--dbhp-line-soft);border-radius:0;box-shadow:none}
body[data-ds-dark-theme] .dbhp-row:last-child,.dbhp-host[data-dbhp-theme="dark"] .dbhp-row:last-child{border-bottom:0}
body[data-ds-dark-theme] .dbhp-row-head,.dbhp-host[data-dbhp-theme="dark"] .dbhp-row-head{grid-template-columns:22px minmax(84px,auto) minmax(0,1fr) 12px;gap:8px;padding:0 var(--dbhp-pad);min-height:var(--dbhp-row-h)}
body[data-ds-dark-theme] .dbhp-row-head:hover,.dbhp-host[data-dbhp-theme="dark"] .dbhp-row-head:hover{background:var(--dbhp-well)}
body[data-ds-dark-theme] .dbhp-row-no,.dbhp-host[data-dbhp-theme="dark"] .dbhp-row-no{width:auto;height:auto;border:0;border-radius:0;color:var(--dbhp-dim2);font-family:var(--dbhp-mono);font-size:12px;letter-spacing:.04em;justify-content:flex-start;color:var(--dbhp-dim)}
body[data-ds-dark-theme] .dbhp-row.is-open .dbhp-row-no,.dbhp-host[data-dbhp-theme="dark"] .dbhp-row.is-open .dbhp-row-no{color:var(--dbhp-accent)}
body[data-ds-dark-theme] .dbhp-row-title,.dbhp-host[data-dbhp-theme="dark"] .dbhp-row-title{font-size:11.5px;font-weight:500;letter-spacing:.12em;color:var(--dbhp-fg-2)}
body[data-ds-dark-theme] .dbhp-row-summary,.dbhp-host[data-dbhp-theme="dark"] .dbhp-row-summary{font-size:10.5px;color:var(--dbhp-dim);letter-spacing:.02em;font-variant-numeric:tabular-nums}
body[data-ds-dark-theme] .dbhp-row-summary.is-slot,.dbhp-host[data-dbhp-theme="dark"] .dbhp-row-summary.is-slot{color:var(--dbhp-dim2);border-bottom-style:dotted}
body[data-ds-dark-theme] .dbhp-row-body,.dbhp-host[data-dbhp-theme="dark"] .dbhp-row-body{padding:0 var(--dbhp-pad) 11px;background:transparent;border-top:0;box-shadow:none}
body[data-ds-dark-theme] .dbhp-opts,.dbhp-host[data-dbhp-theme="dark"] .dbhp-opts{padding:8px 9px;background:var(--dbhp-well);border:1px solid var(--dbhp-line-soft);border-radius:var(--dbhp-r-well)}
body[data-ds-dark-theme] .dbhp-title,.dbhp-host[data-dbhp-theme="dark"] .dbhp-title{font-size:13px;font-weight:600;letter-spacing:.14em}
body[data-ds-dark-theme] .dbhp-head,.dbhp-host[data-dbhp-theme="dark"] .dbhp-head{padding:12px var(--dbhp-pad) 9px}
body[data-ds-dark-theme] .dbhp-search-input,.dbhp-host[data-dbhp-theme="dark"] .dbhp-search-input{padding:6px 2px;border:0;border-bottom:1px solid var(--dbhp-line);border-radius:0;background:transparent;box-shadow:none;font-family:var(--dbhp-mono);font-size:11.5px}
body[data-ds-dark-theme] .dbhp-search-input:focus,.dbhp-host[data-dbhp-theme="dark"] .dbhp-search-input:focus{border-bottom-color:var(--dbhp-accent-line)}
body[data-ds-dark-theme] .dbhp-search-clear,.dbhp-host[data-dbhp-theme="dark"] .dbhp-search-clear{border-radius:3px}
body[data-ds-dark-theme] .dbhp-search-input:disabled,.dbhp-host[data-dbhp-theme="dark"] .dbhp-search-input:disabled{opacity:.4}
body[data-ds-dark-theme] .dbhp-primary,.dbhp-host[data-dbhp-theme="dark"] .dbhp-primary{background:var(--dbhp-card-bg);color:var(--dbhp-accent);border-color:var(--dbhp-line);border-radius:var(--dbhp-r-slot);font-weight:500;letter-spacing:.04em;box-shadow:var(--dbhp-shadow-slot)}
body[data-ds-dark-theme] .dbhp-primary:hover,.dbhp-host[data-dbhp-theme="dark"] .dbhp-primary:hover{background:var(--dbhp-card-bg);border-color:var(--dbhp-accent-line);filter:none}
body[data-ds-dark-theme] .dbhp-empty,.dbhp-host[data-dbhp-theme="dark"] .dbhp-empty{border-style:dotted;font-size:11px}
body[data-ds-dark-theme] .dbhp-row-body .dbhp-hint,.dbhp-host[data-dbhp-theme="dark"] .dbhp-row-body .dbhp-hint{padding-left:9px}
@keyframes dbhp-fade{from{opacity:0}to{opacity:1}}
@keyframes dbhp-rise{from{opacity:0;transform:translateY(6px)}to{opacity:1;transform:translateY(0)}}
@media (prefers-reduced-motion:reduce){.dbhp-backdrop,.dbhp-panel,.dbhm-backdrop,.dbhm-card{animation:none}.dbhp-caret{transition:none}}
@media (max-width:720px){.dbhp-backdrop{padding:10px}.dbhp-panel{max-height:92vh}.dbhp-head{padding:12px 12px 9px}.dbhp-search{padding:0 12px 9px}.dbhp-rows{padding:10px 12px 12px}.dbhp-row-head{grid-template-columns:22px minmax(80px,auto) minmax(0,1fr) 12px;padding:8px 11px}.dbhp-row-body{padding:2px 11px 11px}.dbhp-foot{padding:10px 12px 11px}}
`

    function escapeHtml(value) {
      return String(value === undefined || value === null ? '' : value).replace(
        /[&<>"']/g,
        (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch],
      )
    }

    function shortSessionIdOf(value) {
      const match = String(value || '').match(
        /session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i,
      )
      if (!match) return ''
      return `sess-${match[0].slice('session-'.length, 'session-'.length + 8).toLowerCase()}`
    }

    function shortCreatedOf(text) {
      const raw = String(text || '')
      const fenced = raw.match(/```json\s*([\s\S]*?)```/)
      if (fenced) {
        try {
          const parsed = JSON.parse(fenced[1])
          const id = parsed && (parsed.sessionId || parsed.session || parsed.id)
          if (typeof id === 'string' && id) return shortSessionIdOf(id)
        } catch {
          /* the receipt is not JSON: fall through to the generic scan */
        }
      }
      return shortSessionIdOf(raw)
    }

    /**
     * B1（2026-11-09）：**这里曾经有一份本地拼的开工任务文案，已删除。**
     *
     * 删掉的原因不是"重复"，是**它在说假话**：旧函数体第一句写「身份不用核对——建会话时已写入注册册」。
     * 1.0 之后 `create_domain_session` **建会话不记账**（它自己的回执就写着"不记账"），
     * 所以这句话会让接任者按负责人口吻行事，而账本里根本没有它。
     *
     * 现在客户端**一律不拼**：默认任务来自后端 `data.defaults.task`（`wizard.js` 的
     * `defaultHandoffTask` → `core/handoff-card.js` 的 `handoffTaskText`，按层分骨架、带卡路径）。
     * 后端没给就留空串 + 面板上给一句提示，让人自己填——宁可空着，不要再编一句。
     */
    function defaultTaskOf(data) {
      const defaults = (data && data.defaults) || {}
      const value = defaults.task
      return typeof value === 'string' ? value : ''
    }

    const PANEL_SECTIONS = [
      { id: 'identity', no: '①', title: '交接身份' },
      { id: 'preset', no: '②', title: '模式 agentPreset' },
      { id: 'model', no: '③', title: '模型' },
      { id: 'perm', no: '④', title: '权限档' },
      { id: 'details', no: '⑤', title: '标题与开工任务' },
    ]

    const PANEL_STYLE_ID = 'dsh-domain-bridge-handoff-panel-css'

    /**
     * 纯 DOM 面板（不依赖 React / 宿主组件库），这样预览页能把这一段原样抽走、用假数据跑。
     * 宿主侧只负责把一个空的 div 交进来；React 那一层不碰这个 div 的子节点。
     */
    function createHandoffPanel(options) {
      const opts = options || {}
      const post = opts.post
      const openLegacy = typeof opts.openLegacy === 'function' ? opts.openLegacy : () => ''
      const log = typeof opts.log === 'function' ? opts.log : () => {}

      const state = {
        open: false,
        sessionId: '',
        data: null,
        draft: null,
        expanded: null,
        filter: '',
        loading: false,
        submitting: false,
        created: false,
        taskTouched: false,
        /* B1：换身份时按约定把 task 清空（见 pick('identity')）。这个旗子只影响提示文案，
           不参与提交逻辑——提交永远是"框里是什么就交什么，空＝服务端生成"。 */
        taskClearedByIdentity: false,
        fetchSeq: 0,
      }

      let hostEl = null
      let backdrop = null
      let panelEl = null
      let subEl = null
      let searchEl = null
      let searchClearEl = null
      let countEl = null
      let loadingEl = null
      let errorEl = null
      let rowsEl = null
      let statusEl = null
      let submitBtn = null
      let mounted = false
      let traceSeed = 0

      function nextTrace() {
        traceSeed += 1
        return `hp${Date.now().toString(36).slice(-4)}${traceSeed}`
      }

      function ensureStyle() {
        let node = document.getElementById(PANEL_STYLE_ID)
        if (!node) {
          node = document.createElement('style')
          node.id = PANEL_STYLE_ID
          document.head.append(node)
        }
        node.textContent = PANEL_CSS
      }

      function el(tag, className, text) {
        const node = document.createElement(tag)
        if (className) node.className = className
        if (text !== undefined) node.textContent = String(text)
        return node
      }

      function activeElementOf(event) {
        const target = event && event.target
        if (!target || typeof target.closest !== 'function') return null
        return target
      }

      /* ── 骨架 ─────────────────────────────────────────────── */

      function buildSkeleton() {
        hostEl.classList.add('dbhp-host')
        hostEl.textContent = ''

        backdrop = el('div', 'dbhp-backdrop')
        backdrop.hidden = true
        backdrop.addEventListener('mousedown', (event) => {
          if (event.target === backdrop) close()
        })

        panelEl = el('section', 'dbhp-panel')
        panelEl.setAttribute('role', 'dialog')
        panelEl.setAttribute('aria-modal', 'true')
        panelEl.setAttribute('aria-label', '换届 · 逐项设置')

        const head = el('header', 'dbhp-head')
        const headText = el('div', 'dbhp-head-text')
        headText.append(el('h2', 'dbhp-title', '换届 · 逐项设置'))
        subEl = el('p', 'dbhp-sub', '')
        headText.append(subEl)
        const headActions = el('div', 'dbhp-head-actions')
        // v1.1（2026-10-29）：用户要求删掉「旧版网页设置」入口（减认知负担）。
        const closeBtn = el('button', 'dbhp-x', '×')
        closeBtn.type = 'button'
        closeBtn.title = '关闭换届面板'
        closeBtn.setAttribute('aria-label', '关闭换届面板')
        closeBtn.dataset.act = 'close'
        headActions.append(closeBtn)
        head.append(headText, headActions)

        const searchBar = el('div', 'dbhp-search')
        searchEl = el('input', 'dbhp-search-input')
        searchEl.type = 'search'
        searchEl.placeholder = '搜索候选（身份 / 模式 / 模型 / 权限）…'
        searchEl.setAttribute('aria-label', '搜索候选')
        searchEl.disabled = true
        searchEl.addEventListener('input', () => {
          state.filter = searchEl.value
          updateSearch()
        })
        countEl = el('span', 'dbhp-search-count', '')
        searchClearEl = el('button', 'dbhp-search-clear', '清除')
        searchClearEl.type = 'button'
        searchClearEl.dataset.act = 'clear-search'
        searchClearEl.title = '清除搜索'
        searchClearEl.setAttribute('aria-label', '清除搜索')
        searchClearEl.hidden = true
        searchBar.append(searchEl, countEl, searchClearEl)

        const body = el('div', 'dbhp-body')
        loadingEl = el('div', 'dbhp-state', '正在读取向导数据…')
        loadingEl.hidden = true
        errorEl = el('div', 'dbhp-state dbhp-state-error')
        errorEl.hidden = true
        rowsEl = el('div', 'dbhp-rows')
        rowsEl.hidden = true
        body.append(loadingEl, errorEl, rowsEl)

        const foot = el('footer', 'dbhp-foot')
        const footLeft = el('div', 'dbhp-foot-left')
        statusEl = el('div', 'dbhp-status')
        statusEl.hidden = true
        footLeft.append(statusEl)
        submitBtn = el('button', 'dbhp-primary', '创建接任会话')
        submitBtn.type = 'button'
        submitBtn.dataset.act = 'submit'
        foot.append(footLeft, submitBtn)

        panelEl.append(head, searchBar, body, foot)
        backdrop.append(panelEl)
        hostEl.append(backdrop)

        panelEl.addEventListener('click', onPanelClick)
        rowsEl.addEventListener('click', onRowsClick)
        rowsEl.addEventListener('input', onRowsInput)
        rowsEl.addEventListener('change', onRowsChange)
        rowsEl.addEventListener('keydown', onRowsKey)
      }

      /* ── 打开 / 关闭 ─────────────────────────────────────── */

      function open(sessionId) {
        if (!mounted || !sessionId) return
        state.open = true
        state.sessionId = String(sessionId)
        state.data = null
        state.draft = null
        state.expanded = null
        state.filter = ''
        state.loading = true
        state.submitting = false
        state.created = false
        state.taskTouched = false
        state.taskClearedByIdentity = false
        state.fetchSeq += 1
        const seq = state.fetchSeq

        searchEl.value = ''
        searchEl.disabled = true
        searchClearEl.hidden = true
        countEl.textContent = ''
        subEl.textContent = `当前会话 ${shortSessionIdOf(state.sessionId) || state.sessionId}`
        loadingEl.hidden = false
        errorEl.hidden = true
        errorEl.textContent = ''
        rowsEl.hidden = true
        rowsEl.textContent = ''
        statusEl.hidden = true
        statusEl.textContent = ''
        statusEl.className = 'dbhp-status'
        submitBtn.textContent = '创建接任会话'
        submitBtn.disabled = true
        backdrop.hidden = false

        const trace = nextTrace()
        panelEl.dataset.trace = trace
        log(`[入口] trace=${trace} 打开换届面板（逐项设置） session=${state.sessionId}`)
        void fetchData(trace, seq)
      }

      function close() {
        if (!state.open) return
        const trace = panelEl.dataset.trace || '-'
        state.open = false
        state.fetchSeq += 1
        state.data = null
        state.draft = null
        state.expanded = null
        state.filter = ''
        state.submitting = false
        state.created = false
        backdrop.hidden = true
        if (rowsEl) rowsEl.textContent = ''
        if (searchEl) searchEl.value = ''
        log(`[结果] trace=${trace} 关闭换届面板`)
      }

      async function fetchData(trace, seq) {
        try {
          const data = await post(
            `handoff-wizard/data?sessionId=${encodeURIComponent(state.sessionId)}`,
            {},
          )
          if (!state.open || seq !== state.fetchSeq) return
          if (!data || data.ok === false) {
            const reason =
              data && data.error === 'no-live-agent'
                ? '这条会话现在没有活 Agent（窗口已关或刚重启过）⇒ 不能从面板建会话。'
                : (data && (data.error || data.text)) || '后端没有返回数据'
            showLoadError(`拉取向导数据失败：${reason}`)
            log(`[异常] trace=${trace} 拉取数据失败：${reason}`)
            return
          }
          state.data = data
          state.loading = false
          state.draft = initialDraft(data)
          if (data.version) subEl.textContent = `当前会话 ${shortSessionIdOf(state.sessionId) || state.sessionId} · 插件 v${data.version}`
          buildRows()
          loadingEl.hidden = true
          errorEl.hidden = true
          errorEl.textContent = ''
          rowsEl.hidden = false
          searchEl.disabled = false
          submitBtn.disabled = false
          syncPrimary()          /* 数据就绪后按"危险档是否已确认"重新定禁用态 */
          updateSummaries()
          updateSearch()
          const groups = (data.models && data.models.groups) || []
          const modelCount = groups.reduce((sum, group) => sum + ((group && group.models) || []).length, 0)
          log(
            `[结果] trace=${trace} 数据就绪：身份 ${((data.layers && data.layers.length) || 0)} 个 / 模型 ${modelCount} 个 / 默认模式 ${data.defaultPreset || 'standard'}`,
          )
        } catch (error) {
          if (!state.open || seq !== state.fetchSeq) return
          const reason = error && error.message ? error.message : String(error)
          showLoadError(`拉取向导数据失败：${reason}`)
          log(`[异常] trace=${trace} 拉取数据异常：${reason}`)
        }
      }

      function showLoadError(message) {
        state.loading = false
        loadingEl.hidden = true
        rowsEl.hidden = true
        errorEl.hidden = false
        errorEl.textContent = ''
        errorEl.append(el('p', '', message))
        const retry = el('button', 'dbhp-retry', '重试')
        retry.type = 'button'
        retry.dataset.act = 'retry'
        retry.title = '重新拉取向导数据'
        retry.setAttribute('aria-label', '重新拉取向导数据')
        errorEl.append(retry)
        submitBtn.disabled = true
        searchEl.disabled = true
      }

      function initialDraft(data) {
        const defaults = (data && data.defaults) || {}
        const layerRow = data && data.defaultLayer ? data.defaultLayer : {}
        const key = layerRow.key || ((data.layers && data.layers[0] && data.layers[0].key) || '')
        return {
          key,
          preset: data.defaultPreset || 'standard',
          model: '',
          perm: typeof defaults.permission === 'string' ? defaults.permission : '',
          /* 危险档的二次确认：**永远从 false 开始**，只能由人点勾选框置 true。
             危险档本身也仍然不是默认值（perm 仍取部署默认，不会因为这次改动被选中）。 */
          permConfirm: false,
          title: defaults.title || '',
          /* B1：默认开工任务**只从后端取**（`data.defaults.task`）。后端没给就留空串，
             绝不在这里拼一句——以前那个本地拼接函数会写「建会话时已写入注册册」，那是假话。 */
          task: defaultTaskOf(data),
        }
      }

      /* ── 行与候选 ─────────────────────────────────────────── */

      function buildRows() {
        rowsEl.innerHTML = PANEL_SECTIONS.map(
          (section) =>
            `<div class="dbhp-row" data-row="${section.id}">` +
            `<button type="button" class="dbhp-row-head" data-act="toggle" data-row="${section.id}" aria-expanded="false">` +
            `<span class="dbhp-row-no">${section.no}</span>` +
            `<span class="dbhp-row-title">${escapeHtml(section.title)}</span>` +
            `<span class="dbhp-row-summary"></span>` +
            `<span class="dbhp-caret" aria-hidden="true"></span>` +
            `</button>` +
            `<div class="dbhp-row-body" hidden></div>` +
            `</div>`,
        ).join('')
        applyRowState()
      }

      function candidatesFor(sectionId) {
        const data = state.data
        if (!data) return []
        if (sectionId === 'identity') {
          return ((data.layers || [])).map((row) => ({
            value: String(row.key || ''),
            label: row.label || row.layer || row.key,
            detail: row.detail || row.key,
          }))
        }
        if (sectionId === 'preset') {
          return ((data.presets || [])).map((id) => ({
            value: String(id),
            label: String(id),
            detail: id === 'cordis' ? '创造模式：复杂 / 创造类交接' : '标准模式：日常执行',
          }))
        }
        if (sectionId === 'model') {
          const rows = [{ value: '', label: '不指定（跟随宿主全局默认）', detail: '不给新会话铺模型' }]
          const defaults = data.defaults || {}
          if (defaults.model) {
            rows.push({ value: String(defaults.model), label: '部署配置 domainSessionModel', detail: defaults.model })
          }
          for (const group of (data.models && data.models.groups) || []) {
            for (const model of (group && group.models) || []) {
              rows.push({
                value: `${group.provider}/${model.id}`,
                label: model.name || model.id,
                detail: `${group.name || group.provider} · ${group.provider}`,
              })
            }
          }
          return rows
        }
        if (sectionId === 'perm') {
          return ((data.permissions || [])).map((row) => ({
            value: String(row.value === undefined || row.value === null ? '' : row.value),
            label: row.label || row.value || '部署默认',
            detail: row.detail || '',
          }))
        }
        return []
      }

      function filterItems(items) {
        const query = state.filter.trim().toLowerCase()
        if (!query) return items
        return items.filter((item) =>
          `${item.label || ''} ${item.detail || ''} ${item.value || ''}`.toLowerCase().includes(query),
        )
      }

      function emptyTextFor(sectionId) {
        if (sectionId === 'identity') return '没有可用身份（注册册里没有你的键）⇒ 先在原窗口 /register。'
        if (sectionId === 'preset') return '宿主没有给出 preset 列表 ⇒ 在下面手填。'
        if (sectionId === 'model') return '宿主没有给出可路由的模型目录 ⇒ 在下面手填 provider/model。'
        return '没有可用选项。'
      }

      function notesFor(sectionId) {
        const data = state.data || {}
        if (sectionId === 'identity') return '只能在你真持有的身份里选；没列出来的键不能拿去交接。'
        if (sectionId === 'preset') return '默认按层：体系 cordis，项目 / 岗位 standard。'
        if (sectionId === 'model') {
          const models = data.models || {}
          const notes = (data.notes || []).filter(Boolean)
          const head = models.empty
            ? '模型目录为空 ⇒ 手填 provider/model。'
            : `目录来源：${models.source || 'unknown'}。`
          return notes.length ? `${head} ${notes.join(' / ')}` : head
        }
        if (sectionId === 'perm') return '留空＝不覆盖部署配置（config.domainSessionPreset）。'
        return ''
      }

      function summaryText(sectionId, data, draft) {
        if (sectionId === 'identity') {
          const row = ((data.layers || [])).find((item) => item.key === draft.key)
          return `${(row && (row.label || row.layer)) || '身份'} · ${draft.key}`
        }
        if (sectionId === 'preset') return draft.preset || 'standard'
        if (sectionId === 'model') return draft.model || '跟随宿主全局默认'
        if (sectionId === 'perm') {
          if (!draft.perm) return '部署默认'
          const row = ((data.permissions || [])).find((item) => String(item.value ?? '') === draft.perm)
          return (row && row.label) || draft.perm
        }
        if (sectionId === 'details') {
          const title = draft.title || '（未填标题）'
          return `${title} · 任务 ${String(draft.task || '').length} 字`
        }
        return ''
      }

      /** 值还停在占位（模型/权限/标题没填）的段：摘要用虚线空槽显示，填过之后变实线。 */
      function summaryIsPlaceholder(sectionId, draft) {
        if (!draft) return false
        if (sectionId === 'model') return !draft.model
        if (sectionId === 'perm') return !draft.perm
        if (sectionId === 'details') return !draft.title
        return false
      }

      function updateSummaries() {
        if (!rowsEl || !state.data || !state.draft) return
        for (const section of PANEL_SECTIONS) {
          const row = rowsEl.querySelector(`[data-row="${section.id}"]`)
          if (!row) continue
          const summary = row.querySelector('.dbhp-row-summary')
          if (summary) {
            summary.textContent = summaryText(section.id, state.data, state.draft)
            summary.classList.toggle('is-slot', summaryIsPlaceholder(section.id, state.draft))
          }
        }
      }

      function applyRowState() {
        if (!rowsEl) return
        for (const row of rowsEl.querySelectorAll('.dbhp-row')) {
          const isOpen = state.expanded === row.dataset.row
          row.classList.toggle('is-open', isOpen)
          const head = row.querySelector('.dbhp-row-head')
          if (head) head.setAttribute('aria-expanded', isOpen ? 'true' : 'false')
          const body = row.querySelector('.dbhp-row-body')
          if (body) body.hidden = !isOpen
        }
      }

      function toggleRow(sectionId) {
        const next = state.expanded === sectionId ? null : sectionId
        state.expanded = next
        applyRowState()
        if (next) {
          renderBody(next)
          const row = rowsEl.querySelector(`[data-row="${next}"]`)
          if (row && typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' })
          const section = PANEL_SECTIONS.find((item) => item.id === next)
          log(`[分支] trace=${panelEl.dataset.trace || '-'} 展开「${section ? section.title : next}」`)
        }
        updateSearch()
      }

      function draftFieldOf(sectionId) {
        // 身份行的草稿字段叫 `key`（与 /handoff 的参数名一致），其余行与段 id 同名。
        return sectionId === 'identity' ? 'key' : sectionId
      }

      /* ── 危险权限档的二次确认（G-07） ───────────────────────
         宿主侧门槛（core/session-factory.js）：danger-full-access 必须
         `permissionPresetConfirm === true` 才放行，否则直接拒绝、不建会话。
         所以这个勾选框**只能由人点**：面板不替人默认填 true，切走危险档时立刻清掉。 */
      const DANGEROUS_PERM = 'danger-full-access'
      function isDangerousPerm(value) {
        return String(value === undefined || value === null ? '' : value) === DANGEROUS_PERM
      }
      function permNeedsAck() {
        return Boolean(state.draft) && isDangerousPerm(state.draft.perm) && state.draft.permConfirm !== true
      }
      /** 「创建接任会话」可用性：只有"选了危险档却没勾确认"这一种情况下禁用。 */
      function syncPrimary() {
        if (!submitBtn) return
        if (state.submitting) return
        if (state.created) return                 /* 已建成功时按钮变「关闭」，不该被禁 */
        const blocked = permNeedsAck()
        submitBtn.disabled = blocked
        if (blocked) {
          submitBtn.title = '选了危险档，必须勾选上面的确认'
          submitBtn.setAttribute('aria-label', '选了危险档，必须勾选上面的确认')
        } else {
          submitBtn.title = ''
          submitBtn.removeAttribute('aria-label')
        }
      }

      /** 危险档的确认区：只有当前选中的就是危险档时才出现（其它档连占位都不留）。 */
      function permDangerArea() {
        const wrap = el('div', 'dbhp-danger')
        wrap.dataset.danger = 'perm'
        const dangerous = Boolean(state.draft) && isDangerousPerm(state.draft.perm)
        wrap.hidden = !dangerous
        if (!dangerous) return wrap
        const confirmed = state.draft.permConfirm === true
        const label = el('label', 'dbhp-ack')
        const box = document.createElement('input')
        box.type = 'checkbox'
        box.dataset.ack = 'perm'
        box.checked = confirmed
        box.setAttribute('aria-label', '确认使用全盘写权限')
        const text = el(
          'span',
          'dbhp-ack-text',
          '我确认：全盘写 + 免审批，能改这台机器上任何文件（不只工作区）。',
        )
        label.append(box, text)
        wrap.append(label)
        const why = el('div', 'dbhp-ack-why', '选了危险档，必须勾选上面的确认才能创建。')
        why.dataset.ackWhy = 'perm'
        why.hidden = confirmed
        wrap.append(why)
        const on = el('div', 'dbhp-ack-on', '已确认：将以全盘写 + 免审批创建这个会话。')
        on.dataset.ackOn = 'perm'
        on.hidden = !confirmed
        wrap.append(on)
        return wrap
      }

      function optionEl(field, item) {
        const draftField = draftFieldOf(field)
        const selected = String((state.draft && state.draft[draftField]) ?? '') === String(item.value ?? '')
        const button = el('button', 'dbhp-opt' + (selected ? ' is-sel' : ''))
        button.type = 'button'
        button.dataset.act = 'pick'
        button.dataset.field = field
        button.dataset.value = String(item.value ?? '')
        button.setAttribute('aria-pressed', selected ? 'true' : 'false')
        const tick = el('span', 'dbhp-tick', selected ? '✓' : '')
        const text = el('span', 'dbhp-opt-text')
        text.append(el('span', 'dbhp-opt-label', item.label || item.value || '（默认）'))
        if (item.detail) text.append(el('span', 'dbhp-opt-detail', item.detail))
        button.append(tick, text)
        return button
      }

      function manualRow(field) {
        const wrap = el('div', 'dbhp-manual')
        const input = el('input', 'dbhp-manual-input')
        input.type = 'text'
        input.dataset.manual = field
        input.placeholder =
          field === 'model' ? '或手填 provider/model，例如 deepseek/deepseek-v4.1-flash' : '或手填 preset id，例如 cordis'
        const apply = el('button', 'dbhp-manual-btn', '用这个')
        apply.type = 'button'
        apply.dataset.act = 'apply-manual'
        apply.dataset.field = field
        apply.title = '用这个手填值'
        apply.setAttribute('aria-label', '用这个手填值')
        wrap.append(input, apply)
        return wrap
      }

      function renderBody(sectionId) {
        const row = rowsEl.querySelector(`[data-row="${sectionId}"]`)
        if (!row) return
        const body = row.querySelector('.dbhp-row-body')
        if (!body) return
        body.textContent = ''

        if (sectionId === 'details') {
          renderDetails(body)
          return
        }

        const items = candidatesFor(sectionId)
        const shown = filterItems(items)
        const list = el('div', 'dbhp-opts')
        if (!items.length) list.append(el('div', 'dbhp-empty', emptyTextFor(sectionId)))
        else if (!shown.length) list.append(el('div', 'dbhp-empty', '没有匹配项'))
        else for (const item of shown) list.append(optionEl(sectionId, item))
        body.append(list)

        const note = notesFor(sectionId)
        if (note) body.append(el('div', 'dbhp-hint', note))
        if (sectionId === 'preset' || sectionId === 'model') body.append(manualRow(sectionId))
        /* 权限段：选了危险档就地长出确认区（其它档不渲染内容，只留 hidden 的壳） */
        if (sectionId === 'perm') body.append(permDangerArea())
      }

      function taskCounterText() {
        return `任务 ${String((state.draft && state.draft.task) || '').length} 字（≤300）`
      }

      /**
       * B1（2026-11-09）：任务框下面那句提示，按**它为什么现在是这样**分三种说实话。
       * 以前这里是一句固定文案（"默认模板只让接任者做四件事：认下已写好的身份…"）——
       * 那句前半句本身就是那句假话的余温：1.0 建会话不记账，没有"已写好的身份"可认。
       */
      function taskHintText() {
        const current = String((state.draft && state.draft.task) || '')
        /* 人已经填了（无论之前为什么被清空）⇒ 只留一句"以你写的为准"，
           别继续念叨"旧任务已清空"——那句话在框里已有内容时是过期信息。 */
        if (current.trim() !== '') {
          return '以你写的为准（留空提交＝由服务端按当前岗位生成）。'
        }
        if (state.taskClearedByIdentity) {
          return '换了交接身份 ⇒ 旧任务已清空（那是按原来的岗位算的，留着会指错人）。留空提交＝由服务端按新岗位生成；也可以现在手填。'
        }
        if (!defaultTaskOf(state.data)) {
          return '后端没给默认开工任务（可以手填）。留空提交＝由服务端按当前岗位生成。'
        }
        return '默认任务来自后端（按层分骨架、带交接卡路径）。可以直接改，改了就以你写的为准。'
      }

      function renderDetails(body) {
        const titleLabel = el('label', 'dbhp-label', '接任者标题（≤80 字节）')
        const titleInput = el('input', 'dbhp-input')
        titleInput.type = 'text'
        titleInput.maxLength = 80
        titleInput.value = (state.draft && state.draft.title) || ''
        titleInput.dataset.field = 'title'

        const taskLabel = el('label', 'dbhp-label', '开工任务（≤300 字，默认由后端按层生成；留空也能提交）')
        const taskArea = el('textarea', 'dbhp-textarea')
        taskArea.rows = 7
        taskArea.spellcheck = false
        taskArea.value = (state.draft && state.draft.task) || ''
        taskArea.dataset.field = 'task'
        const counter = el('span', 'dbhp-counter', taskCounterText())
        counter.dataset.counter = 'task'

        /* B1（2026-11-09）：提示要跟着"任务框现在为什么是空的"说实话，别一律写"默认模板…"。
           两种空法必须分开讲：① 后端压根没给 `defaults.task`；② 换了身份，客户端按约定清空
           （留空＝提交时由服务端按**新键**生成）。混在一句里就是又造一次模糊信息。 */
        const hint = el('div', 'dbhp-hint', taskHintText())
        hint.dataset.hint = 'task'

        const collapse = el('button', 'dbhp-collapse', '收起')
        collapse.type = 'button'
        collapse.dataset.act = 'collapse'
        collapse.title = '收起本段'
        collapse.setAttribute('aria-label', '收起本段')

        body.append(titleLabel, titleInput, taskLabel, taskArea, counter, hint, collapse)
      }

      /* ── 选择与提交 ───────────────────────────────────────── */

      function updateSearch() {
        const query = state.filter.trim()
        if (searchClearEl) searchClearEl.hidden = !query
        if (countEl) {
          if (!query || !state.expanded || state.expanded === 'details') countEl.textContent = ''
          else {
            const total = candidatesFor(state.expanded).length
            const shown = filterItems(candidatesFor(state.expanded)).length
            countEl.textContent = `匹配 ${shown}/${total}`
          }
        }
        if (state.expanded && state.expanded !== 'details') renderBody(state.expanded)
      }

      /** 只同步勾选态，不重画整段（重画会把手动输入冲掉） */
      function syncOptionSelection(field) {
        const row = rowsEl && rowsEl.querySelector(`[data-row="${field}"]`)
        if (!row || !state.draft) return
        const cur = String(state.draft[draftFieldOf(field)] ?? '')
        for (const btn of row.querySelectorAll('.dbhp-opt')) {
          const on = String(btn.dataset.value ?? '') === cur
          btn.classList.toggle('is-sel', on)
          btn.setAttribute('aria-pressed', on ? 'true' : 'false')
          const tick = btn.querySelector('.dbhp-tick')
          if (tick) tick.textContent = on ? '✓' : ''
        }
      }

      function pick(field, value) {
        if (!state.draft) return
        const next = String(value === undefined || value === null ? '' : value)
        if (field === 'identity') {
          if (!next) return
          const row = ((state.data && state.data.layers) || []).find((item) => item.key === next)
          state.draft.key = next
          state.draft.preset = row && row.layer === 'system' ? 'cordis' : 'standard'
          /* B1：换身份后**不可能**在客户端算出"新键的默认任务"——手上那份 `state.data` 是
             **当前会话自己**的 wizardData，`defaults.task` 是按**原来那个键**算的。
             三种可选做法与取舍（这也是本轮的自行拍板，已写进 projectlog）：
               ① 保留旧键的 task ⇒ 键与文案对不上，最坏的一档（接任者按别人的键开工）；
               ② 客户端按新键再拼一句 ⇒ 就是把删掉的假话函数请回来，且层骨架也在客户端分叉；
               ③ **清空 + 置 taskTouched=true**（选这个）：让人看见"这里要你自己填 / 或者留空让服务端生成"。
             为什么 ③ 不会造成"提交时丢任务"：命令层 `/handoff` 的 `param('task')` 取到空串时，
             会走 `defaultHandoffTask(...)` 按**真实层与真实键**生成（见 commands.js 的 task 拼装处）。
             也就是说：**空 = 让服务端按新键生成**，不是"没有任务"。 */
          state.draft.task = ''
          /* 按施工清单置 `taskTouched`。**如实说明它今天没有读取方**：它原本的职责是
             "别被默认值盖掉"，而唯一会覆盖 task 的默认值来源（本地拼接函数）已随 B1 删除 ⇒
             现在全文件只有写点、没有读点。保留这次写入只是如实标记"这一格已不是后端给的那份"，
             不参与任何判断；别误以为它挡了什么。 */
          state.taskTouched = true
          state.taskClearedByIdentity = true
          /* 不需要在这里重画任务段：折叠面板同一时刻只展开一段，点①的时候⑤是收起的；
             下次展开⑤时 `renderBody('details')` 会重新算提示，不会读到过期的那句。 */
          log(
            `[分支] trace=${panelEl.dataset.trace || '-'} 换交接身份为 ${next} ⇒ 开工任务已清空（旧值是按原岗位算的；留空提交＝服务端按新键生成）`,
          )
        } else if (field === 'preset') {
          if (!next.trim()) return
          state.draft.preset = next.trim()
        } else if (field === 'model') {
          state.draft.model = next.trim()
        } else if (field === 'perm') {
          state.draft.perm = next
          /* 从危险档切回任何其它档（含"留空＝部署默认"）⇒ 勾选状态立刻清掉，
             绝不让一个残留的 true 被带到下一次提交里。 */
          if (!isDangerousPerm(next)) state.draft.permConfirm = false
        } else {
          return
        }
        // 选中后保持展开：可以在几个选项之间来回切；收起只由标题行 / 「收起」按钮触发
        applyRowState()
        syncOptionSelection(field)
        updateSummaries()
        updateSearch()
        /* 权限段要现场长/收确认区，所以整段重画一次（选项的选中态由 syncOptionSelection 维护） */
        if (field === 'perm' && state.expanded === 'perm') renderBody('perm')
        syncPrimary()
        log(`[分支] trace=${panelEl.dataset.trace || '-'} 选择 ${field}=${next || '(默认)'}${field === 'perm' ? ` 二次确认=${state.draft.permConfirm === true ? '是' : '否'}` : ''}`)
      }

      function applyManual(field, input) {
        const value = String((input && input.value) || '').trim()
        if (!value) return
        if (field === 'model' && value.indexOf('/') <= 0) {
          setStatus('模型要写成 provider/model，例如 deepseek/deepseek-v4.1-flash', 'err')
          log(`[异常] trace=${panelEl.dataset.trace || '-'} 手填模型格式不对：${value}`)
          return
        }
        if (statusEl.classList.contains('is-err')) {
          statusEl.hidden = true
          statusEl.className = 'dbhp-status'
          statusEl.textContent = ''
        }
        pick(field, value)
      }

      function setStatus(text, kind, detailText) {
        statusEl.hidden = false
        statusEl.className = `dbhp-status is-${kind || 'info'}`
        statusEl.textContent = ''
        statusEl.append(el('div', 'dbhp-status-line', text))
        if (kind === 'ok' && detailText) {
          const details = document.createElement('details')
          details.className = 'dbhp-receipt'
          const summary = document.createElement('summary')
          summary.textContent = '完整回执'
          const pre = document.createElement('pre')
          pre.textContent = String(detailText)
          details.append(summary, pre)
          statusEl.append(details)
        }
      }

      async function submit() {
        if (state.created) {
          close()
          return
        }
        if (!state.draft || state.submitting) return
        if (!state.draft.key) {
          setStatus('没有交接身份 ⇒ 先展开①选一个身份。', 'err')
          return
        }
        /* 危险档必须有人勾过确认：按钮虽已禁用，这里再挡一次（键盘/程序化触发也拦得住） */
        if (permNeedsAck()) {
          setStatus('选了危险档，必须勾选「我确认：全盘写 + 免审批…」才能创建。', 'err')
          syncPrimary()
          log(`[异常] trace=${panelEl.dataset.trace || '-'} 危险档未二次确认 ⇒ 拒绝提交（没有发请求）`)
          return
        }
        const trace = panelEl.dataset.trace || nextTrace()
        const payload = {
          sessionId: state.sessionId,
          key: state.draft.key,
          preset: state.draft.preset,
          model: state.draft.model,
          perm: state.draft.perm,
          title: state.draft.title,
          task: state.draft.task,
          retireNow: false,
        }
        /* G-07：**只有**危险档 + 人显式勾选过，才带这个字段；
           其它档一律**不带**（保持 undefined，绝不顺手传 false）。 */
        if (isDangerousPerm(state.draft.perm) && state.draft.permConfirm === true) {
          payload.permissionPresetConfirm = true
        }
        state.submitting = true
        submitBtn.disabled = true
        submitBtn.textContent = '正在创建…'
        setStatus('正在创建接任会话…', 'busy')
        log(
          `[入口] trace=${trace} 提交换届：key=${payload.key} preset=${payload.preset} model=${payload.model || '(默认)'} perm=${payload.perm || '(部署默认)'} title=${payload.title}`,
        )
        try {
          const outcome = await post('handoff-wizard/run', payload)
          if (outcome && outcome.ok === true) {
            state.created = true
            state.submitting = false
            const short = shortCreatedOf(outcome.text)
            setStatus(
              short
                ? `已创建接任会话 · ${short}（新窗口要你自己在左侧栏点开）`
                : '已创建接任会话（新窗口要你自己在左侧栏点开）',
              'ok',
              outcome.text,
            )
            submitBtn.textContent = '关闭'
            submitBtn.disabled = false
            log(`[结果] trace=${trace} 创建成功${short ? ` short=${short}` : ''}`)
          } else {
            state.submitting = false
            const text =
              (outcome && (outcome.text || outcome.error)) || '创建失败（后端没有给出原因）'
            setStatus(text, 'err')
            submitBtn.textContent = '重试创建'
            syncPrimary()
            log(`[异常] trace=${trace} 创建失败：${text}`)
          }
        } catch (error) {
          state.submitting = false
          const text = `请求失败：${error && error.message ? error.message : String(error)}`
          setStatus(text, 'err')
          submitBtn.textContent = '重试创建'
          syncPrimary()
          log(`[异常] trace=${trace} 提交异常：${text}`)
        }
      }

      /* ── 事件 ─────────────────────────────────────────────── */

      function onPanelClick(event) {
        const target = activeElementOf(event)
        if (!target) return
        const button = target.closest('[data-act]')
        if (!button) return
        const act = button.dataset.act
        if (act === 'close') {
          close()
          return
        }
        if (act === 'clear-search') {
          state.filter = ''
          searchEl.value = ''
          updateSearch()
          return
        }
        if (act === 'legacy') {
          log(`[入口] trace=${panelEl.dataset.trace || '-'} 打开旧版网页设置 session=${state.sessionId}`)
          openLegacy(state.sessionId)
          return
        }
        if (act === 'submit') {
          void submit()
          return
        }
        if (act === 'retry') {
          const trace = nextTrace()
          panelEl.dataset.trace = trace
          state.loading = true
          loadingEl.hidden = false
          errorEl.hidden = true
          log(`[入口] trace=${trace} 重试拉取向导数据 session=${state.sessionId}`)
          state.fetchSeq += 1
          void fetchData(trace, state.fetchSeq)
        }
      }

      function onRowsClick(event) {
        const target = activeElementOf(event)
        if (!target) return
        const button = target.closest('[data-act]')
        if (!button) return
        const act = button.dataset.act
        if (act === 'toggle') {
          toggleRow(button.dataset.row)
          return
        }
        if (act === 'pick') {
          pick(button.dataset.field, button.dataset.value)
          return
        }
        if (act === 'apply-manual') {
          const wrap = button.parentElement
          const input = wrap ? wrap.querySelector('[data-manual]') : null
          applyManual(button.dataset.field, input)
          return
        }
        if (act === 'collapse') {
          state.expanded = null
          applyRowState()
          updateSearch()
        }
      }

      function onRowsInput(event) {
        const target = event.target
        if (!target || !target.dataset) return
        const field = target.dataset.field
        if (!state.draft) return
        if (field === 'title') {
          state.draft.title = target.value
          updateSummaries()
        } else if (field === 'task') {
          state.draft.task = target.value
          state.taskTouched = true
          const counter = target.parentElement
            ? target.parentElement.querySelector('[data-counter="task"]')
            : null
          if (counter) counter.textContent = taskCounterText()
          /* B1：提示文案依赖"框里现在有没有内容"（空着才讲为什么空），边打字边重算。 */
          const hint = target.parentElement
            ? target.parentElement.querySelector('[data-hint="task"]')
            : null
          if (hint) hint.textContent = taskHintText()
          updateSummaries()
        }
      }

      function onRowsKey(event) {
        if (event.key !== 'Enter') return
        const target = event.target
        if (!target || !target.dataset || !target.dataset.manual) return
        event.preventDefault()
        applyManual(target.dataset.manual, target)
      }

      /** 危险档的勾选框走 change（复选框不会触发 input 的语义变化） */
      function onRowsChange(event) {
        const box = event.target
        if (!box || !box.dataset || box.dataset.ack !== 'perm') return
        if (!state.draft) return
        state.draft.permConfirm = box.checked === true
        const why = rowsEl.querySelector('[data-ack-why="perm"]')
        if (why) why.hidden = state.draft.permConfirm
        const on = rowsEl.querySelector('[data-ack-on="perm"]')
        if (on) on.hidden = !state.draft.permConfirm
        syncPrimary()
        log(
          `[分支] trace=${panelEl.dataset.trace || '-'} 危险档二次确认=${state.draft.permConfirm ? '已勾选' : '已取消'}（perm=${state.draft.perm || '(部署默认)'}）`,
        )
      }

      function onDocumentKey(event) {
        if (event.key !== 'Escape' || !state.open) return
        event.preventDefault()
        event.stopPropagation()
        close()
      }

      /* ── 生命周期 ─────────────────────────────────────────── */

      function mount(container) {
        if (!container) return
        hostEl = container
        ensureStyle()
        buildSkeleton()
        document.addEventListener('keydown', onDocumentKey, true)
        mounted = true
      }

      function destroy() {
        document.removeEventListener('keydown', onDocumentKey, true)
        if (hostEl) hostEl.textContent = ''
        state.open = false
        state.fetchSeq += 1
        mounted = false
      }

      return {
        mount,
        open,
        close,
        destroy,
        isOpen: () => state.open,
      }
    }

    /* @handoff-panel:end */

    /* @command-menu:start — 六条命令的卡片菜单（纯 DOM，预览页同样原样抽走） */

    /* ★ v1.2（2026-11-05）：id 加版本后缀 ★
       宿主页面是长驻的，热更新时旧 <style> 节点还在 DOM 里；如果 id 不变，
       `ensureStyle()` 会就地覆写文本（这本来没问题），但用户实测看到的是旧样式 ——
       说明至少有一种路径下新的 CSS 没盖上去（例如旧节点属于已销毁的 fiber）。
       换 id ⇒ 新节点必建、旧节点靠下面的"清理同前缀旧节点"收掉。
       以后改版记得同步改这个后缀。 */
    const MENU_STYLE_ID = 'dsh-domain-bridge-command-menu-css-v12'

    const MENU_CSS = `

/* ─────────────────────────────────────────────────────────────
   v9 新拟物 · 六条命令的卡片菜单（替代宿主 popupSelect 壳）
   与面板同一套 token：亮色暖纸、暗色冷黑细网格；层级靠凹陷。
   ───────────────────────────────────────────────────────────── */
.dbhm-host{position:fixed;inset:0;z-index:41;pointer-events:none}
/* 2026-11-11（用户拍板）：容器从"贴窗口底部的小卡"改成**窗口中央的大面板**。
   用户原话——宿主弹窗壳「太小、没有动画、不美观、没有下拉选项」，要窗口中央那种。
   这次补的三样：① 居中（原来的 align-items:flex-end + 84px 底部留白是"贴着输入框"的形态）；
   ② 放大到 760px / 84vh（原来 432px / 64vh，一级九条挤在里面像个弹窗）；
   ③ 一次缩放淡入（宿主壳完全没有动画）。 */
.dbhm-backdrop{position:fixed;inset:0;pointer-events:auto;display:flex;align-items:center;justify-content:center;padding:clamp(14px,3.5vh,40px) 16px;background:rgba(40,40,50,.22);animation:dbhp-fade .16s ease-out}
.dbhm-backdrop[hidden]{display:none}
.dbhm-card{box-sizing:border-box;width:min(760px,100%);max-height:min(84vh,760px);display:flex;flex-direction:column;background:var(--dbhp-panel-bg);background-image:var(--dbhp-grid);color:var(--dbhp-fg);border:1px solid var(--dbhp-line);border-radius:var(--dbhp-r-card);box-shadow:var(--dbhp-shadow-card);font-family:var(--dbhp-sans);font-size:12.5px;line-height:var(--dbhp-lh);overflow:hidden;animation:dbhp-pop .18s cubic-bezier(.2,.7,.3,1)}
@keyframes dbhp-pop{from{opacity:0;transform:translateY(10px) scale(.985)}to{opacity:1;transform:none}}
@media (prefers-reduced-motion:reduce){.dbhm-backdrop{animation:none}.dbhm-card{animation:none}}
.dbhm-card:focus{outline:none}
.dbhm-head{display:flex;align-items:flex-start;gap:10px;padding:14px 16px 10px}
.dbhm-head-text{min-width:0;flex:1}
.dbhm-title{margin:0;display:flex;align-items:baseline;gap:7px;font-size:13.5px;font-weight:600;line-height:1.3}
.dbhm-title .dbhm-cmd{font-family:var(--dbhp-mono);font-size:13px;letter-spacing:.01em;color:var(--dbhp-fg)}
.dbhm-title .dbhm-cn{font-size:11.5px;font-weight:500;color:var(--dbhp-dim)}
.dbhm-sub{margin:4px 0 0;font-size:11px;color:var(--dbhp-dim2);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-variant-numeric:tabular-nums}
.dbhm-head-actions{flex:none;display:flex;align-items:center;gap:6px;margin-left:auto}
.dbhm-x{flex:none;width:24px;height:24px;padding:0;display:flex;align-items:center;justify-content:center;border:1px solid transparent;border-radius:var(--dbhp-r-well);background:none;color:var(--dbhp-dim);font:inherit;font-size:16px;line-height:1;cursor:pointer}
.dbhm-x:hover,.dbhm-x:focus-visible{color:var(--dbhp-fg);border-color:var(--dbhp-line);background:var(--dbhp-well-hover);outline:none}
.dbhm-search{padding:0 16px 10px;border-bottom:1px solid var(--dbhp-line-soft)}
.dbhm-search-input{box-sizing:border-box;width:100%;padding:7px 11px;border:1px solid var(--dbhp-line-soft);border-radius:var(--dbhp-r-well);background:var(--dbhp-well);color:var(--dbhp-fg);font:inherit;font-size:12px;outline:none;box-shadow:inset 0 1px 2px rgba(60,60,70,.06)}
.dbhm-search-input::placeholder{color:var(--dbhp-dim2)}
.dbhm-search-input::-webkit-search-cancel-button,.dbhm-search-input::-webkit-search-decoration{-webkit-appearance:none;appearance:none;display:none}
.dbhm-search-input:focus{border-color:var(--dbhp-accent-line)}
.dbhm-body{flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;scrollbar-color:var(--dbhp-line) transparent}
.dbhm-body::-webkit-scrollbar{width:9px}
.dbhm-body::-webkit-scrollbar-thumb{background:var(--dbhp-line);border-radius:8px;border:3px solid var(--dbhp-panel-bg)}
.dbhm-state{margin:0;padding:26px 16px;text-align:center;color:var(--dbhp-dim);font-size:12px}
.dbhm-state[hidden],.dbhm-list[hidden],.dbhm-confirm[hidden],.dbhm-error[hidden]{display:none}
.dbhm-error{padding:14px 16px;color:var(--dbhp-danger);font-size:11.5px;line-height:1.6;overflow-wrap:anywhere}
.dbhm-error .dbhm-retry{margin-top:9px;padding:5px 11px;border:1px dashed var(--dbhp-dash);border-radius:var(--dbhp-r-well);background:none;color:var(--dbhp-fg);font:inherit;font-size:11.5px;cursor:pointer}
.dbhm-error .dbhm-retry:hover,.dbhm-error .dbhm-retry:focus-visible{background:var(--dbhp-well-hover);outline:none;border-style:solid}
.dbhm-list{display:flex;flex-direction:column;padding:6px 8px 8px}
.dbhm-group{display:flex;flex-direction:column}
/* 分组头：小字 + 字距 + 右侧一条虚线引到边（样稿的口径），交代"这块管什么" */
.dbhm-group-head{position:sticky;top:0;z-index:1;display:flex;align-items:center;gap:7px;padding:9px 8px 5px;background:var(--dbhp-panel-bg);color:var(--dbhp-dim2);font-size:10px;letter-spacing:.16em;text-transform:uppercase}
.dbhm-group-head::after{content:"";flex:1 1 auto;height:1px;background:repeating-linear-gradient(to right,var(--dbhp-dash) 0 3px,transparent 3px 6px);opacity:.6}
.dbhm-row{box-sizing:border-box;width:100%;display:grid;grid-template-columns:14px minmax(0,1fr) auto;align-items:center;gap:9px;padding:8px 9px;border:1px solid transparent;border-radius:var(--dbhp-r-well);background:none;color:var(--dbhp-fg);font:inherit;text-align:left;cursor:pointer}
/* 主行：真实可点。当前行用 solid 描边（不是虚线——虚线留给"空槽"语义，见下） */
.dbhm-row:hover{background:var(--dbhp-well-hover)}
.dbhm-row.is-active{background:var(--dbhp-well-hover);box-shadow:inset 0 0 0 1px var(--dbhp-accent-line)}
.dbhm-row:focus-visible{outline:none;box-shadow:inset 0 0 0 1px var(--dbhp-accent-line)}

/* ★ v1.2（对齐样稿）：只读信息行（action:false）—— 不可点，压暗、不加 hover/active 底色。
   这类行在菜单里代表"告诉你现在是什么"，不是"让你做什么"。 */
.dbhm-row.is-info{cursor:default;background:transparent}
.dbhm-row.is-info:hover{background:transparent}
.dbhm-row.is-info.is-active{background:transparent;box-shadow:none}
.dbhm-row.is-info .dbhm-row-label{color:var(--dbhp-dim);font-weight:400}

/* 2026-11-11（用户）：每行前面别再画一个空框——那不是勾选框，用户看不懂。
   只在 is-current（当前真正生效的那一项）显示实心对勾；其余行隐藏但保留 14px 占位，
   保证文案左对齐不被破坏。 */
.dbhm-mark{width:14px;height:14px;display:flex;align-items:center;justify-content:center;border:1px solid transparent;border-radius:4px;color:transparent;font-size:9.5px;line-height:1;font-weight:700;visibility:hidden}
.dbhm-row.is-current .dbhm-mark{visibility:visible;border-color:var(--dbhp-accent);background:var(--dbhp-accent);color:var(--dbhp-on-accent)}
.dbhm-row-text{min-width:0;display:flex;flex-direction:column;gap:1px}
/* 详情靠字号分级，不靠嵌套：主行 12px / 副行 10.5px、灰一档 */
.dbhm-row-label{font-size:12px;line-height:1.45;overflow-wrap:anywhere}
.dbhm-row.is-current .dbhm-row-label{font-weight:600}
.dbhm-row-detail{font-size:10.5px;line-height:1.45;color:var(--dbhp-dim2);overflow-wrap:anywhere}
.dbhm-badge{flex:none;align-self:center;padding:1px 5px;border:1px solid var(--dbhp-line);border-radius:3px;color:var(--dbhp-dim2);font-size:9.5px;line-height:1.4;white-space:nowrap}
.dbhm-empty{margin:8px 8px 10px;padding:16px 12px;border:1px dashed var(--dbhp-dash);border-radius:var(--dbhp-r-well);color:var(--dbhp-dim2);font-size:11.5px;text-align:center}
.dbhm-confirm{margin:8px 10px 10px;padding:11px 12px;background:var(--dbhp-well-deep);border:1px dashed var(--dbhp-dash);border-radius:var(--dbhp-r-well);box-shadow:inset 0 2px 6px -4px rgba(60,60,70,.4)}
.dbhm-confirm-title{margin:0;font-size:12.5px;font-weight:600;line-height:1.4}
.dbhm-confirm-desc{margin:5px 0 0;font-size:11.5px;line-height:1.6;color:var(--dbhp-dim);overflow-wrap:anywhere}
.dbhm-ack{display:flex;align-items:flex-start;gap:7px;margin-top:9px;font-size:11px;line-height:1.5;color:var(--dbhp-fg-2);cursor:pointer}
/* 2026-11-11（用户）：确认区的勾选不再用浏览器原生控件（白方块 + 蓝框，跟整卡风格不搭），
   自绘成与 .dbhm-mark 同一套语言：细边框 → 选中填强调色 + 对勾。真实 input 保留，键盘可达。 */
.dbhm-ack input{appearance:none;-webkit-appearance:none;flex:none;position:relative;width:13px;height:13px;margin:2px 0 0;border:1px solid var(--dbhp-line);border-radius:3px;background:transparent;cursor:pointer;transition:background 120ms,border-color 120ms}
.dbhm-ack input:checked{border-color:var(--dbhp-accent);background:var(--dbhp-accent)}
.dbhm-ack input:checked::after{content:"✓";position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--dbhp-on-accent);font-size:9px;line-height:1;font-weight:700}
.dbhm-ack input:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dbhp-accent-line)}
.dbhm-confirm-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:11px}
/* 执行结果区（2026-11-11）：回执进这里，不再挤进 footer 那一行 */
.dbhm-result{margin:8px 10px 10px;padding:11px 12px;border:1px dashed var(--dbhp-dash);border-radius:var(--dbhp-r-well);background:var(--dbhp-well-deep);display:flex;flex-direction:column;gap:8px;min-height:0}
.dbhm-result[hidden]{display:none}
.dbhm-result-head{font-size:11px;letter-spacing:.08em;color:var(--dbhp-dim2)}
.dbhm-result-text{margin:0;max-height:min(46vh,420px);overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:var(--dbhp-mono);font-size:11.5px;line-height:1.65;color:var(--dbhp-fg);user-select:text}
.dbhm-result-text::-webkit-scrollbar{width:9px}
.dbhm-result-text::-webkit-scrollbar-thumb{background:var(--dbhp-line);border-radius:8px;border:3px solid transparent;background-clip:content-box}
.dbhm-result-actions{display:flex;justify-content:flex-end;gap:8px}
/* 自由文本输入行（标题这类）：输入框 + 确定，不是可选中的动作行 */
.dbhm-input-row{display:flex;align-items:center;gap:8px;padding:8px 9px}
.dbhm-input{flex:1;min-width:0;box-sizing:border-box;padding:7px 10px;border:1px solid var(--dbhp-line-soft);border-radius:var(--dbhp-r-well);background:var(--dbhp-well);color:var(--dbhp-fg);font:inherit;font-size:12px;outline:none;box-shadow:inset 0 1px 2px rgba(60,60,70,.06)}
.dbhm-input:focus{border-color:var(--dbhp-accent-line)}
.dbhm-input::placeholder{color:var(--dbhp-dim2)}
.dbhm-btn{padding:6px 13px;border:1px solid var(--dbhp-line);border-radius:var(--dbhp-r-well);background:none;color:var(--dbhp-dim);font:inherit;font-size:11.5px;cursor:pointer}
.dbhm-btn:hover,.dbhm-btn:focus-visible{color:var(--dbhp-fg);background:var(--dbhp-well-hover);outline:none}
.dbhm-btn.is-danger{border-color:var(--dbhp-danger);color:var(--dbhp-danger)}
.dbhm-btn.is-danger:disabled{opacity:.45;cursor:not-allowed}
.dbhm-btn.is-danger:not(:disabled):hover{background:var(--dbhp-danger);color:var(--dbhp-panel-bg)}
.dbhm-foot{display:flex;align-items:center;gap:10px;padding:9px 16px 10px;border-top:1px solid var(--dbhp-line-soft)}
.dbhm-keys{flex:none;color:var(--dbhp-dim2);font-family:var(--dbhp-mono);font-size:9.5px;letter-spacing:.01em;white-space:nowrap}
.dbhm-status{min-width:0;flex:1;text-align:right;color:var(--dbhp-dim);font-size:11px;overflow-wrap:anywhere;max-height:52px;overflow-y:auto}
.dbhm-status[hidden]{display:none}
.dbhm-status.is-ok{color:var(--dbhp-accent)}
.dbhm-status.is-err{color:var(--dbhp-danger)}
.dbhm-status.is-busy{color:var(--dbhp-dim2)}
/* 暗色：结构分家 —— 卡片靠网格底与发丝线，行扁平、角更小，键盘高亮改成实线细框 */
body[data-ds-dark-theme] .dbhm-card,.dbhp-host[data-dbhp-theme="dark"] .dbhm-card{border-radius:var(--dbhp-r-card);background-image:var(--dbhp-grid);box-shadow:0 28px 70px -40px rgba(0,0,0,.98),0 0 0 1px rgba(255,255,255,.02) inset}
body[data-ds-dark-theme] .dbhm-backdrop,.dbhp-host[data-dbhp-theme="dark"] .dbhm-backdrop{background:rgba(5,7,7,.34)}
body[data-ds-dark-theme] .dbhm-head,.dbhp-host[data-dbhp-theme="dark"] .dbhm-head{padding:11px 14px 8px}
body[data-ds-dark-theme] .dbhm-title,.dbhp-host[data-dbhp-theme="dark"] .dbhm-title{font-size:12px;letter-spacing:.06em}
body[data-ds-dark-theme] .dbhm-title .dbhm-cmd,.dbhp-host[data-dbhp-theme="dark"] .dbhm-title .dbhm-cmd{font-size:12px}
body[data-ds-dark-theme] .dbhm-title .dbhm-cn,.dbhp-host[data-dbhp-theme="dark"] .dbhm-title .dbhm-cn{font-size:10.5px;letter-spacing:.06em}
body[data-ds-dark-theme] .dbhm-search,.dbhp-host[data-dbhp-theme="dark"] .dbhm-search{padding:0 14px 9px}
body[data-ds-dark-theme] .dbhm-search-input,.dbhp-host[data-dbhp-theme="dark"] .dbhm-search-input{padding:6px 2px;border:0;border-bottom:1px solid var(--dbhp-line);border-radius:0;background:transparent;box-shadow:none;font-family:var(--dbhp-mono);font-size:11px}
body[data-ds-dark-theme] .dbhm-search-input:focus,.dbhp-host[data-dbhp-theme="dark"] .dbhm-search-input:focus{border-bottom-color:var(--dbhp-accent-line)}
body[data-ds-dark-theme] .dbhm-list,.dbhp-host[data-dbhp-theme="dark"] .dbhm-list{padding:0 0 6px}
body[data-ds-dark-theme] .dbhm-group-head,.dbhp-host[data-dbhp-theme="dark"] .dbhm-group-head{padding:7px 14px 4px;background:var(--dbhp-panel-bg);font-size:10px;letter-spacing:.08em}
body[data-ds-dark-theme] .dbhm-row,.dbhp-host[data-dbhp-theme="dark"] .dbhm-row{border-radius:0;padding:7px 14px;border-left:0;border-right:0;border-top:0;border-bottom:1px solid var(--dbhp-line-soft)}
body[data-ds-dark-theme] .dbhm-row:last-child,.dbhp-host[data-dbhp-theme="dark"] .dbhm-row:last-child{border-bottom:0}
body[data-ds-dark-theme] .dbhm-row.is-active,.dbhp-host[data-dbhp-theme="dark"] .dbhm-row.is-active{border-style:solid;border-color:var(--dbhp-accent-line);background:var(--dbhp-accent-soft)}
body[data-ds-dark-theme] .dbhm-row-label,.dbhp-host[data-dbhp-theme="dark"] .dbhm-row-label{font-size:11.5px}
body[data-ds-dark-theme] .dbhm-row-detail,.dbhp-host[data-dbhp-theme="dark"] .dbhm-row-detail{font-size:10.5px;letter-spacing:.01em}
body[data-ds-dark-theme] .dbhm-confirm,.dbhp-host[data-dbhp-theme="dark"] .dbhm-confirm{margin:8px 14px 10px;box-shadow:inset 0 1px 4px rgba(0,0,0,.6)}
body[data-ds-dark-theme] .dbhm-keys,.dbhp-host[data-dbhp-theme="dark"] .dbhm-keys{font-size:9px}
body[data-ds-dark-theme] .dbhm-foot,.dbhp-host[data-dbhp-theme="dark"] .dbhm-foot{padding:8px 14px 9px}
@media (max-width:720px){.dbhm-backdrop{padding:0 10px 72px}.dbhm-card{max-height:min(70vh,520px)}.dbhm-head{padding:12px 13px 9px}.dbhm-search{padding:0 13px 9px}.dbhm-row{padding:7px 11px;grid-template-columns:14px minmax(0,1fr) auto}}
`

    /**
     * 命令的中文功能名：菜单标题、按钮悬浮提示都用它，不能只写命令名。
     * （宿主 popupSelect 的壳是哈希类名、插件改不动样式，所以命令改成自渲染卡片菜单。）
     *
     * 2.0（T16 收尾）：表与 1.0 的**九条命令**对齐——`/pause` `/resume` `/pause-all` 三行随暂停能力下线删除，
     * 补上 `/post` `/newpost` `/unpost` `/deretire` 四条。少一条只会让那一行退回英文命令名，
     * 多一条则是"永远点不到的死入口"，所以这张表要么齐、要么不写。
     */
    const COMMAND_LABELS = {
      register: { cn: '查看身份与所在岗位', hint: '只读：我是谁、各层谁在任。认领岗位走 `/claim`，换人走 `/handoff`' },
      initialize: { cn: '初始化体系', hint: '在目录里补齐体系骨架文件' },
      handoff: { cn: '换届交接', hint: '交给一条新会话：身份 / 模式 / 沙箱权限逐项选，最后一屏确认才建' },
      retire: { cn: '退役岗位', hint: '结束整段任职：交出它那个岗位，并记一条退役记录' },
      release: { cn: '卸岗', hint: '只交出这一个岗位（会话保留，不退役）' },
      post: { cn: '开岗', hint: '在一个项目里开一个空岗（还没有负责人）' },
      newpost: { cn: '建会话并开岗', hint: '新建一个会话，并把它排在某个岗位上（编排动作）' },
      unpost: { cn: '终结空岗', hint: '把一个没有负责人的岗位终结成墓碑（postId 不再复用）' },
      deretire: { cn: '让某个会话退役', hint: '让指定的会话退出体系（交出它的岗位 + 记一条退役记录）' },
    }

    const MENU_EMPTY_TEXT = '没有可用选项'
    const MENU_NO_MATCH_TEXT = '没有匹配项'

    /**
     * 六条命令共用的卡片菜单（挂进 `shell.overlay`）。
     * 行为与宿主 popupSelect 对齐：本地筛选、↑↓ 走行、Enter / Tab 接受、Esc 关闭；
     * 带 `confirmation` 的选项先落一层「凹陷确认区」，勾选 acknowledge 才允许执行。
     */
    function createCommandMenu(options) {
      const opts = options || {}
      const post = opts.post
      const log = typeof opts.log === 'function' ? opts.log : () => {}
      const state = {
        open: false,
        command: '',
        /* v1.1：true = 一级目录（左下角按钮进来的），false = 某条命令的参数菜单 */
        root: false,
        /* v1.1：这次是**从一级目录点进来的** ⇒ 第二级要给"返回"，不是"关闭" */
        fromRoot: false,
        sessionId: '',
        /* 岗位通道：hub 按钮带过来的岗位键（`项目:岗位`）。以前只打日志、从不参与动作，
           于是所有动作都退化成会话级；现在它跟着 menu / run 一起发给后端。 */
        key: '',
        /* 2026-11-11：二级内部的"再进一层"路径（客户端回传的字符串数组）。
           后端 `buildMenuOptions` 按它决定这一屏给什么；空数组＝第一屏。
           2026-11-12：交接改走面板后已**没有命令**用它；协议留着，免得以后加分屏又要重开。 */
        path: [],
        options: [],
        filter: '',
        active: 0,
        loading: false,
        error: '',
        submitting: false,
        confirmation: null,
        pending: null,
        acknowledged: false,
        receipt: '',
        seq: 0,
      }

      let hostEl = null
      let backdrop = null
      let card = null
      let titleEl = null
      let cnEl = null
      let subEl = null
      let searchEl = null
      let bodyEl = null
      let listEl = null
      let stateEl = null
      let errorEl = null
      let confirmEl = null
      let footEl = null
      let statusEl = null
      let resultEl = null
      let doneBtn = null
      let backBtn = null
      let mounted = false

      function ensureStyle() {
        /* v1.2：除了建/覆写自己的节点，还要**清掉同前缀的旧版本节点**（-css / -css-v11 …）。
           否则热更新后新旧两套 CSS 同时在 DOM 里，谁后加载谁赢——这正是
           "配色没对上"的一个可能来源。清完再写，保证页面里只有一套。 */
        try {
          const stale = document.querySelectorAll('style[id^="dsh-domain-bridge-command-menu-css"]')
          stale.forEach((old) => {
            if (old && old.id !== MENU_STYLE_ID && old.parentNode) old.parentNode.removeChild(old)
          })
        } catch {
          /* 清理失败不影响接下来的注入 */
        }
        let node = document.getElementById(MENU_STYLE_ID)
        if (!node) {
          node = document.createElement('style')
          node.id = MENU_STYLE_ID
          document.head.append(node)
        }
        node.textContent = MENU_CSS
      }

      function el(tag, className, text) {
        const node = document.createElement(tag)
        if (className) node.className = className
        if (text !== undefined) node.textContent = String(text)
        return node
      }

      function labelOf(command) {
        return COMMAND_LABELS[command] || { cn: '命令菜单', hint: '' }
      }

      /* ── 骨架 ─────────────────────────────────────────────── */

      function buildSkeleton() {
        hostEl.classList.add('dbhp-host', 'dbhm-host')
        hostEl.textContent = ''

        backdrop = el('div', 'dbhm-backdrop')
        backdrop.hidden = true
        backdrop.addEventListener('mousedown', (event) => {
          if (event.target === backdrop) close()
        })

        card = el('section', 'dbhm-card')
        card.setAttribute('role', 'dialog')
        card.setAttribute('aria-modal', 'true')
        card.setAttribute('aria-label', '命令菜单')

        const head = el('header', 'dbhm-head')
        const headText = el('div', 'dbhm-head-text')
        const title = el('h2', 'dbhm-title')
        titleEl = el('span', 'dbhm-cmd', '/')
        cnEl = el('span', 'dbhm-cn', '命令菜单')
        title.append(titleEl, cnEl)
        subEl = el('p', 'dbhm-sub', '')
        headText.append(title, subEl)

        const headActions = el('div', 'dbhm-head-actions')
        /* v1.1：从一级目录进来的二级菜单，头部给"返回"（回一级目录），不是关闭 */
        backBtn = el('button', 'dbhm-x dbhm-back', '‹')
        backBtn.type = 'button'
        backBtn.title = '返回体系操作'
        backBtn.setAttribute('aria-label', '返回体系操作')
        backBtn.dataset.act = 'back'
        backBtn.hidden = true
        const closeBtn = el('button', 'dbhm-x', '×')
        closeBtn.type = 'button'
        closeBtn.title = '关闭命令菜单'
        closeBtn.setAttribute('aria-label', '关闭命令菜单')
        closeBtn.dataset.act = 'close'
        headActions.append(backBtn, closeBtn)
        head.append(headText, headActions)

        const searchBar = el('div', 'dbhm-search')
        searchEl = el('input', 'dbhm-search-input')
        searchEl.type = 'search'
        searchEl.placeholder = '搜索参数…'
        searchEl.setAttribute('aria-label', '搜索参数')
        searchEl.addEventListener('input', () => {
          state.filter = searchEl.value
          state.active = 0
          renderList()
        })
        searchBar.append(searchEl)

        bodyEl = el('div', 'dbhm-body')
        stateEl = el('p', 'dbhm-state', '正在读取选项…')
        stateEl.hidden = true
        errorEl = el('div', 'dbhm-error')
        errorEl.hidden = true
        listEl = el('div', 'dbhm-list')
        listEl.hidden = true
        confirmEl = el('div', 'dbhm-confirm')
        confirmEl.hidden = true
        /* 2026-11-11（用户）：「命令执行结果显示不方便查看，我觉得开一个文本显示框会好一些」。
           回执不再塞进 footer 那一行，而是进这块可滚动的文本区（保留换行、等宽、可选中）。
           footer 的 `.dbhm-status` 留着只放一行摘要（正在执行 / 失败原因）。 */
        resultEl = el('div', 'dbhm-result')
        resultEl.hidden = true
        bodyEl.append(stateEl, errorEl, listEl, confirmEl, resultEl)

        footEl = el('footer', 'dbhm-foot')
        const keys = el('span', 'dbhm-keys', '↑↓ 选 · Enter 定 · Esc 关')
        statusEl = el('span', 'dbhm-status')
        statusEl.hidden = true
        footEl.append(keys, statusEl)

        card.append(head, searchBar, bodyEl, footEl)
        backdrop.append(card)
        hostEl.append(backdrop)

        card.addEventListener('click', onClick)
        card.addEventListener('keydown', onKeyDown)
      }

      /* ── 打开 / 关闭 ─────────────────────────────────────── */

      function open(command, sessionId, key, extra) {
        /* v1.1（2026-11-05 快捷菜单）：`command` 可以是空串 —— 那是**一级目录**模式。
           左下角按钮直接开它，不用先打斜杠；同时也让"斜杠 → 菜单"和"按钮 → 菜单"
           变成同一份实现（用户要的"两者本质是一回事"）。
           `extra.fromRoot = true` 表示这次是从一级目录点进来的，二级要给"返回"。 */
        const isRoot = !command
        if (!mounted || !sessionId) return false
        const cameFromRoot = Boolean(extra && extra.fromRoot)
        state.open = true
        state.command = String(command || '')
        state.root = isRoot
        state.fromRoot = cameFromRoot && !isRoot
        state.sessionId = String(sessionId)
        state.key = String(key || '')
        /* 2026-11-11：`extra.path` ＝ 二级内部的下一屏（后端按它渲染）。没有就是第一屏。 */
        state.path = extra && Array.isArray(extra.path) ? extra.path : []
        state.options = []
        state.filter = ''
        state.active = 0
        state.loading = true
        state.error = ''
        state.submitting = false
        state.confirmation = null
        state.pending = null
        state.acknowledged = false
        state.receipt = ''
        state.seq += 1
        const seq = state.seq

        const meta = isRoot ? { cn: '体系操作', hint: '按你要动的东西分类；点一条进去选具体目标' } : labelOf(state.command)
        titleEl.textContent = isRoot ? '体系' : `/${state.command}`
        /* v1.3（2026-11-11）：二级头部给面包屑，一眼看出自己在「体系 › 某条命令」这一层。
           配合返回按钮与 Esc 退层——就是下拉选项该有的心智模型。 */
        cnEl.textContent = isRoot ? meta.cn : `体系 › ${meta.cn}`
        subEl.textContent = meta.hint || '点一行执行，不用背语法'
        if (backBtn) backBtn.hidden = !state.fromRoot
        searchEl.value = ''
        searchEl.disabled = true
        statusEl.hidden = true
        statusEl.textContent = ''
        statusEl.className = 'dbhm-status'
        confirmEl.hidden = true
        confirmEl.textContent = ''
        listEl.hidden = true
        errorEl.hidden = true
        resultEl.hidden = true
        resultEl.textContent = ''
        stateEl.hidden = false
        backdrop.hidden = false
        if (typeof card.focus === 'function') card.focus({ preventScroll: true })

        const trace = `cm${Date.now().toString(36).slice(-4)}${seq}`
        card.dataset.trace = trace
        log(`[入口] trace=${trace} 打开${isRoot ? '快捷菜单（一级目录）' : `命令菜单 /${state.command}`} session=${state.sessionId} key=${state.key || '-'}`)
        void fetchOptions(trace, seq)
        return true
      }

      function close() {
        if (!state.open) return
        const trace = card.dataset.trace || '-'
        state.open = false
        state.seq += 1
        state.options = []
        state.confirmation = null
        state.pending = null
        state.error = ''
        state.receipt = ''
        backdrop.hidden = true
        confirmEl.hidden = true
        confirmEl.textContent = ''
        if (resultEl) {
          resultEl.hidden = true
          resultEl.textContent = ''
        }
        if (listEl) listEl.textContent = ''
        if (searchEl) searchEl.value = ''
        log(`[结果] trace=${trace} 关闭命令菜单 /${state.command}`)
      }

      async function fetchOptions(trace, seq) {
        try {
          const result = await post('menu', { command: state.command, sessionId: state.sessionId, key: state.key, path: state.path })
          if (!state.open || seq !== state.seq) return
          state.loading = false
          state.options = Array.isArray(result && result.options) ? result.options : []
          state.active = 0
          /* 岗位通道的落点：hub 是从**哪个槽**发起的，就把那一行标成当前并预选中。
             后端 /release 的行 id 就是岗位键（`项目:岗位`），所以 key 能精确对上；
             对不上的命令（行 id 不是岗位键）这里自然不生效，不影响。
             这样"点 A 槽的卸岗"就不会在菜单里含糊地让你在 A/B 之间猜。 */
          if (state.key) {
            const at = state.options.findIndex((row) => row && row.id != null && String(row.id) === state.key)
            if (at >= 0) {
              state.options[at].active = true
              state.active = at
            }
          }
          stateEl.hidden = true
          listEl.hidden = false
          searchEl.disabled = false
          renderList()
          if (typeof searchEl.focus === 'function') searchEl.focus({ preventScroll: true })
          log(`[结果] trace=${trace} 选项就绪 ${state.root ? '(一级目录)' : '/' + state.command}：${state.options.length} 行`)
        } catch (error) {
          if (!state.open || seq !== state.seq) return
          state.loading = false
          state.error = error && error.message ? error.message : String(error)
          stateEl.hidden = true
          listEl.hidden = true
          renderError()
          log(`[异常] trace=${trace} 读取选项失败 /${state.command}：${state.error}`)
        }
      }

      /* ── 渲染 ─────────────────────────────────────────────── */

      function renderError() {
        errorEl.hidden = false
        errorEl.textContent = ''
        errorEl.append(el('div', '', `读取选项失败：${state.error}`))
        const retry = el('button', 'dbhm-retry', '重试')
        retry.type = 'button'
        retry.title = '重新读取命令选项'
        retry.setAttribute('aria-label', '重新读取命令选项')
        retry.dataset.act = 'retry'
        errorEl.append(retry)
      }

      /**
       * 当前该显示哪些行，**已经排成"屏幕上看到的顺序"**。
       *
       * ★ v1.2.1（2026-11-05 真机修复）★ 这里必须和 `groupsOf()` 用同一个顺序。
       * 以前它原样返回接口顺序，而渲染时按 group 重排 ⇒ 两个后果：
       *   ① 点行错位（`pick` 用本数组下标取选项 ⇒ 点「开新岗位」跑了 `/newpost`）；
       *   ② ↑↓ 游标按数组走、视觉按分组走 ⇒ 光标上下跳。
       * 现在唯一真值 = 本函数的输出顺序，渲染只负责分组画壳，不再重排。
       * 分组顺序 = 该 group **第一次出现**的位置（稳定，不按名字字母序，避免菜单自己重排）。
       */
      function filtered() {
        const query = state.filter.trim().toLowerCase()
        const matched = query
          ? state.options.filter((row) =>
              `${(row && row.label) || ''} ${(row && row.detail) || ''} ${(row && row.id) || ''}`
                .toLowerCase()
                .includes(query),
            )
          : state.options.slice()
        const rank = new Map()
        for (const row of matched) {
          const name = row && row.group && row.group.name ? String(row.group.name) : ''
          if (!rank.has(name)) rank.set(name, rank.size)
        }
        /* Array.prototype.sort 在 V8 上稳定 ⇒ 同一 group 内保持接口给的原始顺序 */
        return matched.sort((a, b) => {
          const na = a && a.group && a.group.name ? String(a.group.name) : ''
          const nb = b && b.group && b.group.name ? String(b.group.name) : ''
          return (rank.get(na) ?? 0) - (rank.get(nb) ?? 0)
        })
      }

      function groupsOf(rows) {
        const groups = []
        const index = new Map()
        for (const row of rows) {
          const group = row && row.group && row.group.name ? row.group : null
          const name = group ? String(group.name) : ''
          if (!index.has(name)) {
            const entry = { name, label: group ? group.label || '' : '', rows: [] }
            index.set(name, entry)
            groups.push(entry)
          }
          index.get(name).rows.push(row)
        }
        return groups
      }

      function activeOption() {
        const rows = filtered()
        return rows[state.active] || null
      }

      function renderList() {
        if (!state.open) return
        confirmEl.hidden = true
        confirmEl.textContent = ''
        errorEl.hidden = true
        stateEl.hidden = true
        listEl.hidden = false
        listEl.textContent = ''

        const rows = filtered()
        if (!state.options.length) {
          listEl.append(el('div', 'dbhm-empty', MENU_EMPTY_TEXT))
          return
        }
        if (!rows.length) {
          listEl.append(el('div', 'dbhm-empty', MENU_NO_MATCH_TEXT))
          return
        }
        if (state.active > rows.length - 1) state.active = rows.length - 1
        if (state.active < 0) state.active = 0

        for (const group of groupsOf(rows)) {
          const wrap = el('div', 'dbhm-group')
          if (group.label) wrap.append(el('div', 'dbhm-group-head', group.label))
          for (const row of group.rows) {
            /* 行号取**过滤后数组里的真实下标**。`filtered()` 已经排成屏幕顺序，`groupsOf()`
               只是把连续的同组行包成一个壳（不重排），所以 indexOf 与视觉顺序一致。
               以后改 `filtered()` 的排序规则时，这里不用再动。 */
            const at = rows.indexOf(row)
            /* 自由文本输入行（2026-11-11）：后端在这一行声明了 input（placeholder /
               submitLabel / pathPrefix），客户端渲染成「输入框 + 确定」。它不是动作行，
               点它不执行命令，只把值拼进 path 的下一段再请求下一屏。 */
            if (row && row.input && typeof row.input === 'object') {
              wrap.append(buildInputRow(row, at))
              continue
            }
            const id = row && row.id != null ? String(row.id) : ''
            const isCurrent = row && row.active === true
            /* v1.2（对齐样稿）：三类行视觉分开
                 · action:false      → is-info，只读信息，不可点
                 · enter:true        → is-enter，点它进下一级（右侧给个 ‹ 提示位）
                 其余                → 真动作 */
            const isInfo = row && row.action === false
            const isEnter = row && row.enter === true
            const button = el(
              'button',
              'dbhm-row'
                + (isCurrent ? ' is-current' : '')
                + (isInfo ? ' is-info' : '')
                + (isEnter ? ' is-enter' : '')
                + (at === state.active ? ' is-active' : ''),
            )
            button.type = 'button'
            button.dataset.act = 'pick'
            button.dataset.index = String(at)
            if (isInfo) button.setAttribute('aria-disabled', 'true')
            if (isCurrent) button.setAttribute('aria-current', 'true')
            const mark = el('span', 'dbhm-mark', isCurrent ? '✓' : '')
            mark.setAttribute('aria-hidden', 'true')
            const text = el('span', 'dbhm-row-text')
            text.append(el('span', 'dbhm-row-label', (row && row.label) || id || '（未命名选项）'))
            if (row && row.detail) text.append(el('span', 'dbhm-row-detail', row.detail))
            button.append(mark, text)
            /* 右侧徽标：enter 行显示它有几项（"9 项"），比空白好读 */
            if (row && row.badge) button.append(el('span', 'dbhm-badge', row.badge))
            else if (isEnter && Number.isFinite(row.count)) button.append(el('span', 'dbhm-badge', `${row.count} 项`))
            else if (isEnter) button.append(el('span', 'dbhm-badge', '进'))
            wrap.append(button)
          }
          listEl.append(wrap)
        }
      }

      /* 自由文本输入行（2026-11-11）。为什么不复用顶部的搜索框：那个是「过滤当前列表」，
         语义完全不同；混用会让"我在输入标题"和"我在筛选项"互相踩。 */
      function buildInputRow(row, at) {
        const spec = (row && row.input) || {}
        const wrap = el('div', 'dbhm-input-row')
        wrap.dataset.index = String(at)
        const box = document.createElement('input')
        box.type = 'text'
        box.className = 'dbhm-input'
        box.placeholder = spec.placeholder || '在这里输入…'
        box.dataset.act = 'input-field'
        box.setAttribute('aria-label', spec.placeholder || '输入内容')
        const go = el('button', 'dbhm-btn', spec.submitLabel || '确定')
        go.type = 'button'
        go.dataset.act = 'input-submit'
        go.dataset.index = String(at)
        wrap.append(box, go)
        return wrap
      }

      /* 执行结果 → 主体里的可滚动文本区（2026-11-11 用户：结果不方便查看，开个文本框）。
         footer 那行 `.dbhm-status` 只留一句摘要，完整回执进这里；保留换行、等宽、可选中复制。 */
      function showResult(text, kind) {
        const body = String(text == null ? '' : text).replace(/\r\n/g, '\n')
        resultEl.hidden = false
        resultEl.textContent = ''
        resultEl.append(el('div', 'dbhm-result-head', kind === 'err' ? '执行失败' : '执行结果'))
        const pre = document.createElement('pre')
        pre.className = 'dbhm-result-text'
        pre.textContent = body || '（没有回执内容）'
        const actions = el('div', 'dbhm-result-actions')
        const back = el('button', 'dbhm-btn', '返回上一屏')
        back.type = 'button'
        back.dataset.act = 'result-back'
        const closeBtn = el('button', 'dbhm-btn', '关闭')
        closeBtn.type = 'button'
        closeBtn.dataset.act = 'close'
        actions.append(back, closeBtn)
        resultEl.append(pre, actions)
        listEl.hidden = true
        confirmEl.hidden = true
      }

      function renderConfirm(option) {
        const confirmation = option.confirmation || {}
        state.pending = option
        state.acknowledged = false
        state.confirmation = confirmation
        listEl.hidden = true
        confirmEl.hidden = false
        confirmEl.textContent = ''

        confirmEl.append(el('p', 'dbhm-confirm-title', confirmation.title || `执行 /${state.command}？`))
        if (confirmation.description) {
          confirmEl.append(el('p', 'dbhm-confirm-desc', confirmation.description))
        }
        const needsAck = Boolean(confirmation.acknowledgeLabel)
        let ackInput = null
        if (needsAck) {
          const ack = el('label', 'dbhm-ack')
          ackInput = document.createElement('input')
          ackInput.type = 'checkbox'
          ackInput.dataset.act = 'ack'
          ack.append(ackInput, el('span', '', confirmation.acknowledgeLabel))
          confirmEl.append(ack)
        }
        const actions = el('div', 'dbhm-confirm-actions')
        const cancel = el('button', 'dbhm-btn', confirmation.cancelLabel || '取消')
        cancel.type = 'button'
        cancel.dataset.act = 'cancel-confirm'
        const confirm = el('button', 'dbhm-btn is-danger', confirmation.confirmLabel || '确认执行')
        confirm.type = 'button'
        confirm.dataset.act = 'confirm'
        confirm.disabled = needsAck
        actions.append(cancel, confirm)
        confirmEl.append(actions)
        if (ackInput) ackInput.focus({ preventScroll: true })
        else confirm.focus({ preventScroll: true })
      }

      /* ── 执行 ─────────────────────────────────────────────── */

      function setStatus(text, kind) {
        statusEl.hidden = false
        statusEl.className = `dbhm-status is-${kind || 'info'}`
        statusEl.textContent = text
      }

      /* 2026-11-12（用户）：一级目录里**声明了 `openPanel` 的行**不是一个二级菜单，而是
         直接呼出与 `/handoff` 裸命令、hub「交接」按钮**同一个**换届面板实例（overlay.host）。
         字段由后端 `/menu` 给（menu.js 的一级目录声明），客户端**不按命令名判断** ——
         命令名说的是"执行什么"，"用哪种 UI 呈现"是另一件事。
         返回 true ＝ 这一行已经被面板接管，调用方不能再把它当成 /run 的 rawInput。 */
      function openDeclaredPanel(option) {
        const panel = option && typeof option.openPanel === 'string' ? option.openPanel : ''
        if (!panel) return false
        const trace = card.dataset.trace || '-'
        if (typeof opts.openPanel !== 'function') {
          /* 真话：面板入口没接上（菜单宿主先于 apply 装好之类）⇒ 写原因，不装作成功。 */
          setStatus('没呼出换届面板：这个客户端没有接上面板入口', 'err')
          log(`[异常] trace=${trace} 呼出面板失败 panel=${panel}：客户端没有接上 openPanel 入口`)
          return true
        }
        log(`[入口] trace=${trace} 呼出面板 panel=${panel} session=${state.sessionId}`)
        let result = null
        try {
          result = opts.openPanel(panel, state.sessionId)
        } catch (error) {
          result = { ok: false, reason: error && error.message ? error.message : String(error) }
        }
        if (result && result.ok) {
          /* 回执文案与 hub 那条并列（已呼出 / 覆盖层在挂 / 退回旧版网页），只是主语换成人话。 */
          const text = result.queued
            ? '已呼出换届面板（覆盖层正在挂载）'
            : result.legacy
              ? '已用旧版网页打开换届设置'
              : '已呼出换届面板'
          setStatus(text, 'ok')
          state.receipt = text
          log(`[结果] trace=${trace} ${text}`)
          /* 面板和菜单都挂 `shell.overlay`，菜单的 backdrop 压在上面 ⇒ 让回执露一眼再收起菜单。 */
          setTimeout(() => {
            if (state.open) close()
          }, 260)
          return true
        }
        const why = (result && result.reason) || '面板没有给出原因'
        setStatus(`没呼出换届面板：${why}`, 'err')
        log(`[异常] trace=${trace} 呼出面板失败 panel=${panel}：${why}`)
        return true
      }

      async function runOption(option) {
        const id = option && option.id != null ? String(option.id) : ''
        const trace = card.dataset.trace || '-'
        /* F2（2026-11-09）：菜单里那一行「开一个新岗位」已经改成**指向 `/post` 的无动作行**了，
           所以这段"拦一个不存在的岗位名"的分支也一起删掉——再留着就是防一个不存在的东西。
           历史（不写那个旧 id，验收口径是零命中）：这一行以前携一个假岗位名当 id，
           点了会被后端当成 `/register domain <假名>` 执行，回执像成功、其实什么都没发生。 */
        state.submitting = true
        state.confirmation = null
        state.pending = null
        confirmEl.hidden = true
        setStatus('正在执行…', 'busy')
        log(`[入口] trace=${trace} 执行 /${state.command} input=${id} key=${state.key || '-'}`)
        try {
          const outcome = await post('run', {
            command: state.command,
            sessionId: state.sessionId,
            key: state.key,
            input: id,
            /* 结构化参数（目前只有 title）：标题这类自由文本不能拼进命令行 ——
               宿主执行器只吃一行文本，按空白切、不解释引号。后端见到 params 会强制走 in-process。 */
            ...(option && option.params ? { params: option.params } : {}),
          })
          if (!state.open) return
          state.submitting = false
          if (outcome && outcome.ok === false) {
            const why = String((outcome && outcome.text) || '后端没有给出原因')
            setStatus(`执行失败：${why.replace(/\s+/g, ' ').slice(0, 80)}`, 'err')
            showResult(why, 'err')
            log(`[异常] trace=${trace} 执行失败 /${state.command}：${why}`)
            return
          }
          state.receipt = (outcome && outcome.text) || '已执行'
          /* 完整回执在结果区，footer 只留一句「已执行」——
             以前这里塞前 120 字摘要，长回执会把 footer 撑成两行、还右对齐挤在一起，
             正是用户说的"结果不方便查看"。摘要短到一眼能扫过就够。 */
          setStatus('已执行', 'ok')
          showResult(state.receipt, 'ok')
          log(`[结果] trace=${trace} 执行成功 /${state.command} input=${id}`)
        } catch (error) {
          if (!state.open) return
          state.submitting = false
          const text = error && error.message ? error.message : String(error)
          setStatus(`执行失败：${text.replace(/\s+/g, ' ').slice(0, 80)}`, 'err')
          showResult(text, 'err')
          log(`[异常] trace=${trace} 执行异常 /${state.command}：${text}`)
        }
      }

      /* ── 事件 ─────────────────────────────────────────────── */

      function onClick(event) {
        const target = event.target
        if (!target || typeof target.closest !== 'function') return
        const button = target.closest('[data-act]')
        if (!button) return
        const act = button.dataset.act
        if (act === 'close') {
          close()
          return
        }
        /* v1.1：从二级回一级目录（不是关闭整个菜单） */
        if (act === 'back') {
          open('', state.sessionId, '')
          return
        }
        /* 结果区里的「返回上一屏」：回到产生这个结果的那一屏（同一个 path），
           否则执行完就只能关掉重开，等于把用户赶出去。 */
        if (act === 'result-back') {
          const keep = Array.isArray(state.path) ? [...state.path] : []
          open(state.command, state.sessionId, state.key, { fromRoot: state.fromRoot, path: keep })
          return
        }
        /* 输入行的「确定」：把输入框里的值拼进 path 的下一段。
           值**原样**带过去（不 trim 中间、不替换空格）—— 用户写什么就该是什么。 */
        if (act === 'input-submit') {
          const index = Number(button.dataset.index)
          const rows = filtered()
          const option = rows[Number.isFinite(index) ? index : -1]
          const row = button.closest('.dbhm-input-row')
          const box = row ? row.querySelector('.dbhm-input') : null
          const value = box ? String(box.value == null ? '' : box.value) : ''
          const prefix = (option && option.input && option.input.pathPrefix) || ''
          const next = [...state.path, prefix + value]
          log(`[分支] trace=${card.dataset.trace || '-'} /${state.command} 输入并进入下一层`)
          open(state.command, state.sessionId, state.key, { fromRoot: state.fromRoot, path: next })
          return
        }
        if (act === 'retry') {
          state.seq += 1
          state.loading = true
          state.error = ''
          errorEl.hidden = true
          stateEl.hidden = false
          listEl.hidden = true
          const retryTrace = `cm${Date.now().toString(36).slice(-4)}${state.seq}`
          card.dataset.trace = retryTrace
          void fetchOptions(retryTrace, state.seq)
          return
        }
        if (act === 'ack') {
          const confirm = confirmEl.querySelector('[data-act="confirm"]')
          const ack = confirmEl.querySelector('[data-act="ack"]')
          if (confirm) confirm.disabled = Boolean(ack && !ack.checked)
          return
        }
        if (act === 'cancel-confirm') {
          state.confirmation = null
          state.pending = null
          confirmEl.hidden = true
          confirmEl.textContent = ''
          listEl.hidden = false
          renderList()
          return
        }
        if (act === 'confirm') {
          const option = state.pending
          if (!option || state.submitting) return
          void runOption(option)
          return
        }        if (act === 'pick') {
          const index = Number(button.dataset.index)
          const rows = filtered()
          const option = rows[Number.isFinite(index) ? index : state.active]
          if (!option || state.submitting) return
          /* 2026-11-12：声明 openPanel 的行（一级目录的「交接」）不执行 /run，
             直接呼出换届面板；拦在 enter 判定之前，免得被当成"进下一级"。 */
          if (openDeclaredPanel(option)) return
          /* v1.1：一级目录里的行是**"进下一级"**，不是执行。
             `enter:true` 由后端给（它知道这行是命令入口还是真动作），前端不猜。 */
          if (option.enter === true && option.id) {
            /* 2026-11-11：二级里也能有「进下一层」，这时 `id` 不是命令名，而是**同一命令的
               下一屏标记**——后端会带 `path` 字段过来。
               2026-11-12：交接改走面板后已没有命令用它；这段是协议的前端一半，保留。 */
            if (Array.isArray(option.path)) {
              log(`[分支] trace=${card.dataset.trace || '-'} /${state.command} 进入下一层 path=${option.path.join(',')}`)
              open(state.command, state.sessionId, state.key, { fromRoot: state.fromRoot, path: option.path })
              return
            }
            const nextCmd = String(option.id)
            log(`[分支] trace=${card.dataset.trace || '-'} 一级目录 → 进入 /${nextCmd}`)
            open(nextCmd, state.sessionId, '', { fromRoot: true })
            return
          }
          /* 不可执行的行（只读信息 / 提示）：点了只给一句，不发命令 */
          if (option.action === false) {
            state.receipt = (option.detail || option.label || '') + '　（这一行是说明，不是动作）'
            statusEl.hidden = false
            statusEl.className = 'dbhm-status'
            statusEl.textContent = state.receipt
            return
          }
          if (option.confirmation) {
            state.active = Number.isFinite(index) ? index : state.active
            renderConfirm(option)
            log(`[分支] trace=${card.dataset.trace || '-'} /${state.command} 需要二次确认：${option.label || option.id}`)
            return
          }
          void runOption(option)
        }
      }

      function move(delta) {
        const rows = filtered()
        if (!rows.length) return
        /* v1.2：游标跳过"不可执行"的行（只读信息）。
           停在它们身上按 Enter 什么也不会发生，与其让人对着死行按，不如直接跳过。
           但如果整页都是死行（例如「账本里没有空岗」），退回普通循环，别把游标卡死。 */
        const dead = (row) => row && row.action === false
        let next = state.active
        for (let n = 0; n < rows.length; n += 1) {
          next = (next + delta + rows.length) % rows.length
          if (!dead(rows[next])) break
        }
        state.active = next
        renderList()
        const current = listEl.querySelector('.dbhm-row.is-active')
        if (current && typeof current.scrollIntoView === 'function') current.scrollIntoView({ block: 'nearest' })
      }

      function onKeyDown(event) {
        if (!state.open) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          if (state.confirmation) {
            state.confirmation = null
            state.pending = null
            confirmEl.hidden = true
            confirmEl.textContent = ''
            listEl.hidden = false
            renderList()
            return
          }
          /* v1.3（2026-11-11 用户拍板）：从一级目录进来的二级，Esc **退一层回一级**，
             退到底才关整个菜单。用户的心智模型是"下拉选项"，Esc 的直觉是「返回上一级」；
             原来在这里直接 close()，人还没选完就得从头重开。 */
          if (state.fromRoot) {
            open('', state.sessionId, '')
            return
          }
          close()
          return
        }
        if (state.confirmation) {
          if (event.key === 'Enter' && !state.submitting) {
            const confirm = confirmEl.querySelector('[data-act="confirm"]')
            if (confirm && !confirm.disabled) {
              event.preventDefault()
              void runOption(state.pending)
            }
          }
          return
        }
        if (event.key === 'ArrowDown') {
          event.preventDefault()
          move(1)
          return
        }
        if (event.key === 'ArrowUp') {
          event.preventDefault()
          move(-1)
          return
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
          const option = activeOption()
          if (!option || state.submitting) return
          event.preventDefault()
          /* 键盘这条路以前直接 runOption（＝POST /run）。openPanel 行没有命令可跑，
             必须先在这里拦掉，否则 Enter 会把 `input=handoff` 发给 /run。 */
          if (openDeclaredPanel(option)) return
          if (option.confirmation) renderConfirm(option)
          else void runOption(option)
        }
      }

      function mount(container) {
        if (!container) return
        hostEl = container
        ensureStyle()
        buildSkeleton()
        card.tabIndex = -1
        mounted = true
      }

      function destroy() {
        if (hostEl) hostEl.textContent = ''
        state.open = false
        state.options = []
        state.seq += 1
        mounted = false
      }

      return {
        mount,
        open,
        close,
        destroy,
        isOpen: () => state.open,
      }
    }

    /* @command-menu:end */


    let react = null
    try {
      // The Host module registry provides React to client plugins (same as dsh-pet).
      react = require('react')
    } catch (error) {
      console.warn('[dsh-domain-bridge] React 不可用 ⇒ 逐项设置面板退回旧版网页：', error)
    }

    return {
      inject: ['commandUi'],
      apply(ctx) {
        // 面板宿主的状态：action 可能在 slot 挂载前就触发，所以留一个 pending 接力位。
        const overlay = { host: null, pending: '', unavailable: false, menu: null, menuPending: null, menuUnavailable: false }

        /** hub iframe 的 contentWindow（校验 postMessage 来源用）；由 HubPage 挂载时写入。 */
        let hubFrameWin = null

        function openPanelOrFallback(sessionId) {
          if (!sessionId) {
            console.warn('[dsh-domain-bridge] 换届面板：拿不到当前会话 id，无法打开')
            return { ok: false, reason: '缺少目标会话（换届面板要指定一条会话）' }
          }
          if (overlay.host) {
            overlay.host.open(sessionId)
            return { ok: true }
          }
          if (overlay.unavailable) {
            openHandoffWizard(sessionId)
            return { ok: true, legacy: true }
          }
          overlay.pending = sessionId
          setTimeout(() => {
            if (overlay.host) return
            if (overlay.unavailable || overlay.pending !== sessionId) return
            overlay.pending = ''
            console.warn('[dsh-domain-bridge] shell.overlay 未就绪 ⇒ 退回旧版网页设置')
            openHandoffWizard(sessionId)
          }, 600)
          return { ok: true, queued: true }
        }

        /**
         * 六条命令的卡片菜单宿：注册在 `shell.overlay`。
         *
         * 为什么不用宿主 popupSelect：它的卡片是宿主用 CSS Module 哈希类名渲染的
         * （例如 `<hash>_row`），插件侧没有稳定的样式钩子 ⇒ 想做成 v9 新拟物卡片，
         * 只能自己渲染。行为对齐宿主壳：本地筛选、↑↓ 走行、Enter / Tab 接受、
         * Esc 关闭、带 `confirmation` 的选项先过一层确认。
         * `slots` / React 不可用时置 menuUnavailable，decorate 退回宿主 popupSelect。
         */
        ctx.inject(['slots'], (mctx) => {
          const slots = mctx.get('slots')
          if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
            overlay.menuUnavailable = true
            console.warn('[dsh-domain-bridge] slots 服务不可用 ⇒ 六条命令退回宿主 popupSelect')
            return
          }
          if (!react || typeof react.useEffect !== 'function' || typeof react.createElement !== 'function') {
            overlay.menuUnavailable = true
            console.warn('[dsh-domain-bridge] React 不可用 ⇒ 六条命令退回宿主 popupSelect')
            return
          }

          const CommandMenuHost = function DomainBridgeCommandMenuOverlay() {
            const ref = react.useRef(null)
            react.useEffect(() => {
              const node = ref.current
              if (!node) return undefined
              const host = createCommandMenu({
                post,
                log: (...args) => console.log('[domain-bridge][command-menu]', ...args),
                /* 2026-11-12（用户）：一级目录「交接」那一行声明了 openPanel ⇒ 由菜单转呼
                   **同一个**换届面板实例（就是 /handoff 与 hub「交接」用的 overlay.host），
                   不再在菜单里另造一套多级 UI。未知面板名如实拒绝，不张冠李戴。 */
                openPanel: (panel, sessionId) =>
                  panel === 'handoff' ? openPanelOrFallback(sessionId) : { ok: false, reason: `未知面板：${panel}` },
              })
              host.mount(node)
              overlay.menu = host
              const pending = overlay.menuPending
              overlay.menuPending = null
              if (pending) host.open(pending.command, pending.sessionId, pending.key)
              return () => {
                host.destroy()
                if (overlay.menu === host) overlay.menu = null
              }
            }, [])
            return react.createElement('div', { className: 'dbhp-host dbhm-host', ref })
          }

          try {
            mctx.effect(
              () =>
                slots.inject('shell.overlay', () =>
                  slots.register(
                    { name: 'shell.overlay', id: 'domain-bridge-command-menu', order: 1210 },
                    CommandMenuHost,
                  ),
                ),
              'domain-bridge: command menu overlay',
            )
          } catch (error) {
            overlay.menuUnavailable = true
            console.warn('[dsh-domain-bridge] 挂载命令菜单失败 ⇒ 退回宿主 popupSelect：', error)
          }
        })

        /**
         * 打开命令菜单。返回 {ok:true, queued?} 或 {ok:false, reason}——
         * hub 要靠这个返回值决定回执写「已呼出」还是「没呼出+原因」，不许再猜。
         *
         * `command` 传空串 ＝ 打开**一级目录**（快捷菜单本体，v1.1）。
         */
        function openMenu(command, sessionId, key) {
          const isRoot = !command
          if (!sessionId) {
            console.warn(`[dsh-domain-bridge] ${isRoot ? '快捷菜单' : '命令菜单 /' + command}：拿不到当前会话 id，无法打开`)
            return { ok: false, reason: '缺少目标会话（菜单要指定一条会话）' }
          }
          if (overlay.menu) {
            try {
              const opened = overlay.menu.open(command, sessionId, key)
              if (opened === false) return { ok: false, reason: '命令菜单没有成功打开（覆盖层还没挂载好）' }
              return { ok: true }
            } catch (error) {
              return { ok: false, reason: '命令菜单打开失败：' + ((error && error.message) || String(error)) }
            }
          }
          if (overlay.menuUnavailable) {
            return { ok: false, reason: '命令菜单覆盖层不可用（slots / React 没起来）' }
          }
          overlay.menuPending = { command, sessionId, key }
          setTimeout(() => {
            if (overlay.menu || overlay.menuUnavailable) return
            console.warn('[dsh-domain-bridge] 命令菜单 /' + command + '：覆盖层 600ms 内没挂上 ⇒ 刷新右栏后重试')
          }, 600)
          return { ok: true, queued: true }
        }

        /**
         * hub 左栏按钮 → 呼出同一套 UI（换届面板 / 命令菜单）。
         *
         * hub 在 iframe 里，只认一条固定协议：
         *   hub → client：{ source:'dsh-domain-bridge-hub',    type:'invoke-command', cmd, key, sessionId, reqId, input? }
         *   client → hub：{ source:'dsh-domain-bridge-client', type:'invoke-result',  reqId, ok, text }
         *
         * `input` 非空 ⇒ **直接执行** `/cmd <input>`（hub 的「直接认领」用这条），不弹菜单；
         * 执行完把真实结果 ack 回去。没有 input ⇒ 打开面板/菜单，把「开没开成」ack 回去。
         * 安全：优先比对 event.source 是否就是侧栏那个 iframe 的 contentWindow；
         * 拿不到引用时才退一步要求 origin 与 source 字段双匹配 —— 绝不裸信任 message。
         */
        const HUB_INVOKE = {
          '/handoff': 'handoff',
          '/retire': 'retire',
          '/release': 'release',
          '/register': 'register',
          // v1.0（2026-10-29）：空岗三动作（直接执行、不弹菜单，input＝项目:岗位）。
          '/post': 'post',
          '/newpost': 'newpost',
          '/unpost': 'unpost',
        }

        /** 把结果回给发消息的那个 hub 窗口（就是 event.source；取不到就不发）。 */
        function ackHub(sourceWin, reqId, ok, text) {
          if (!reqId) return
          const target = sourceWin || hubFrameWin
          if (!target || typeof target.postMessage !== 'function') return
          try {
            target.postMessage(
              {
                source: 'dsh-domain-bridge-client',
                type: 'invoke-result',
                reqId: String(reqId),
                ok: Boolean(ok),
                text: String(text || ''),
              },
              '*',
            )
          } catch (error) {
            console.warn('[dsh-domain-bridge][hub] 回执发送失败：', error)
          }
        }

        function onHubMessage(event) {
          const data = event && event.data
          if (!data || typeof data !== 'object') return
          if (data.source !== 'dsh-domain-bridge-hub') return
          const fromFrame = Boolean(hubFrameWin) && event.source === hubFrameWin
          const originFallback = !hubFrameWin && event.origin === location.origin
          // v1.1：hub 的「认领」二级面板要完整会话列表 —— 只读返回，不执行任何命令。
          if (data.type === 'list-sessions') {
            if (!fromFrame && !originFallback) return
            try {
              const target = event.source || hubFrameWin
              if (target && typeof target.postMessage === 'function') {
                target.postMessage(
                  { source: 'dsh-domain-bridge-client', type: 'sessions-result', reqId: String(data.reqId || ''), sessions: listSessionsForHub() },
                  '*',
                )
              }
            } catch (error) {
              console.warn('[dsh-domain-bridge][hub] 列会话失败：', error)
            }
            return
          }
          if (data.type !== 'invoke-command') return
          if (!fromFrame && !originFallback) {
            console.warn('[dsh-domain-bridge][hub] 拒绝来源不明的 invoke-command', {
              origin: event.origin,
              cmd: data.cmd,
            })
            return
          }
          const reqId = String(data.reqId || '')
          const name = HUB_INVOKE[String(data.cmd || '')]
          if (!name) {
            console.warn('[dsh-domain-bridge][hub] 未知命令：', data.cmd)
            ackHub(event.source, reqId, false, '未知命令 ' + String(data.cmd || '') + '：客户端没有这条命令的面板')
            return
          }
          const sessionId = String(data.sessionId || '')
          const key = String(data.key || '')
          const input = String(data.input || '')
          /* 2026-11-12「对体系」＝人直接操作（用户口径）：
             hub 显式传 actor:'human'（或这句命令本来就没有会话）⇒ 以**人**的身份执行，
             不借任何会话。为什么"没有 sessionId 也算人"：空体系里一张卡的主会话可能根本不存在，
             而"缺会话"正是这条能力要解决的场景；命令层只放白名单四条，非白名单会被明确拒
             （"这条命令代表某个会话自己，人不能代它"），所以放宽这里不会让别的命令跟着松。 */
          const actor = data.actor === 'human' || !sessionId ? 'human' : ''

          /* ── 直接执行：不弹菜单，跑完把真实结果回给 hub ── */
          if (input) {
            if (!sessionId && actor !== 'human') {
              ackHub(event.source, reqId, false, '缺少目标会话')
              return
            }
            /* cwd **不由客户端猜**：/spawn 要的那份"项目绝对路径"由服务端按账本记的项目根解析
               （客户端手上只有会话的 cwd，不是项目根，给了反而会把会话建到错的项目）。
               所以这里只声明"这是人"，不附带任何"我是谁 / 我在哪"。 */
            post('run', { command: name, sessionId, key, input, ...(actor ? { actorKind: actor } : {}) })
              .then((outcome) => {
                const ok = !(outcome && outcome.ok === false)
                const text = String((outcome && outcome.text) || (ok ? '已执行' : '后端没有给出原因'))
                ackHub(event.source, reqId, ok, text.replace(/\s+/g, ' ').trim().slice(0, 400))
                console.log(`[domain-bridge][hub] 直接执行 /${name} ${input}（${key || '-'}）：${ok ? '成功' : '失败'}`)
              })
              .catch((error) => {
                const text = (error && error.message) || String(error)
                ackHub(event.source, reqId, false, '执行请求失败：' + text)
                console.warn(`[dsh-domain-bridge][hub] 直接执行 /${name} 失败：`, error)
              })
            return
          }

          /* ── 打开面板 / 菜单：把「开没开成」如实回给 hub ── */
          try {
            const result = name === 'handoff' ? openPanelOrFallback(sessionId) : openMenu(name, sessionId, key)
            if (result && result.ok) {
              const text = result.queued
                ? `已呼出 /${name} 面板（覆盖层正在挂载）`
                : result.legacy
                  ? `已用旧版网页打开 /${name}`
                  : `已呼出 /${name} 面板`
              ackHub(event.source, reqId, true, text)
              console.log(`[domain-bridge][hub] 已呼出 /${name}（${key || '-'} · ${sessionId || '-'}）`)
            } else {
              const reason = (result && result.reason) || '打开面板失败'
              ackHub(event.source, reqId, false, reason)
              console.warn(`[dsh-domain-bridge][hub] 呼出 /${name} 失败：${reason}`)
            }
          } catch (error) {
            const text = '呼出异常：' + ((error && error.message) || String(error))
            ackHub(event.source, reqId, false, text)
            console.warn(`[dsh-domain-bridge][hub] 呼出 /${name} 失败：`, error)
          }
        }

        /* HMR 会重跑本文件：先摘掉旧监听，避免叠加 */
        if (window.__dshDomainBridgeHubMsg) {
          try { window.removeEventListener('message', window.__dshDomainBridgeHubMsg) } catch { /* ignore */ }
        }
        window.__dshDomainBridgeHubMsg = onHubMessage
        window.addEventListener('message', onHubMessage)

        /** 旧行为（宿主 popupSelect）：覆盖层不可用时的退路，文案与回执处理保持原样。 */
        function popupSelectSpec(spec) {
          return {
            kind: 'popupSelect',
            searchLabels: () => ({
              placeholder: '搜索…',
              empty: '没有可用选项',
              noResults: '没有匹配项',
            }),
            async options(session) {
              const result = await post('menu', {
                command: spec.name,
                sessionId: sessionIdOf(session),
              })
              return Array.isArray(result.options) ? result.options : []
            },
            async onSelect(option, session) {
              const sessionId = sessionIdOf(session)
              const choiceId = option && option.id != null ? String(option.id) : ''
              // v0.8.5：**回执不再被丢掉**。以前这里 `await post(...)` 就当完了，/run 失败
              // （例如插件实例失效时返回 kind:'error'）在界面上一个字都不显示——用户只看到
              // "点了没反应"。现在失败就抛出去，让弹窗自己的错误态/重试按钮接住。
              const outcome = await post('run', {
                command: spec.name,
                sessionId,
                input: choiceId,
              })
              if (outcome && outcome.ok === false) {
                throw new Error(outcome.text || `${spec.name}: 执行失败`)
              }
              return outcome
            },
          }
        }

        ctx.inject(['commandUi'], (sctx) => {
          const command = sctx.get('commandUi')
          sctx.effect(() => {
            const disposers = []
            for (const spec of SPECS) {
              try {
                // `/handoff` 裸命令走 action（应用内多级面板）；带参数时仍由宿主命令处理。
                const ui =
                  spec.name === 'handoff'
                    ? {
                        kind: 'action',
                        run(session) {
                          openPanelOrFallback(sessionIdOf(session))
                        },
                      }
                    : overlay.menuUnavailable
                      ? popupSelectSpec(spec)
                      : {
                          kind: 'action',
                          run(session) {
                            openMenu(spec.name, sessionIdOf(session))
                          },
                        }
                const dispose = command.decorate({ name: spec.name, available: () => true, ui })
                if (typeof dispose === 'function') disposers.push(dispose)
              } catch (error) {
                // A name collision must not take the other decorations down with it.
                console.warn(`[dsh-domain-bridge] decorate /${spec.name} failed:`, error)
              }
            }
            return () => {
              for (const dispose of disposers) {
                try {
                  dispose()
                } catch {
                  /* keep disposing the rest */
                }
              }
            }
          }, 'domain-bridge: slash command popups')
        })

        // `shell.overlay` 是 layout 在 AppFrame 里 renderSlot 的那一层（absolute inset:0，
        // pointer-events:none）；面板自己负责 pointer-events:auto。
        ctx.inject(['slots'], (sctx) => {
          const slots = sctx.get('slots')
          if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
            overlay.unavailable = true
            console.warn('[dsh-domain-bridge] slots 服务不可用 ⇒ /handoff 退回旧版网页设置')
            return
          }
          if (!react || typeof react.useEffect !== 'function' || typeof react.createElement !== 'function') {
            overlay.unavailable = true
            console.warn('[dsh-domain-bridge] React 不可用 ⇒ /handoff 退回旧版网页设置')
            return
          }

          const OverlayHost = function DomainBridgeHandoffOverlay() {
            const ref = react.useRef(null)
            react.useEffect(() => {
              const node = ref.current
              if (!node) return undefined
              const host = createHandoffPanel({
                post,
                openLegacy: (sessionId) => {
                  const url = openHandoffWizard(sessionId)
                  console.log(`[domain-bridge][handoff-panel] 旧版网页设置已打开：${url}`)
                },
                log: (...args) => console.log('[domain-bridge][handoff-panel]', ...args),
              })
              host.mount(node)
              overlay.host = host
              const pending = overlay.pending
              overlay.pending = ''
              if (pending) host.open(pending)
              return () => {
                host.destroy()
                if (overlay.host === host) overlay.host = null
              }
            }, [])
            return react.createElement('div', { className: 'dbhp-host', ref })
          }

          try {
            sctx.effect(
              () =>
                slots.inject('shell.overlay', () =>
                  slots.register(
                    { name: 'shell.overlay', id: 'domain-bridge-handoff', order: 1200 },
                    OverlayHost,
                  ),
                ),
              'domain-bridge: handoff panel overlay',
            )
          } catch (error) {
            overlay.unavailable = true
            console.warn('[dsh-domain-bridge] 挂载换届面板失败 ⇒ 退回旧版网页设置：', error)
          }
        })

        // v0.9.x：新会话自动切前台（只读轮询 `/ui-open`；sessions/uiWorkspace 拿不到就安静降级）。
        // 它只是"让后台建出来的会话抬眼可见"的增强，任何失败都不影响命令菜单 / 换届面板。
        installAutoOpenSession(ctx)

        // v0.8.15：侧栏「体系」入口 + 主区工作台 —— 客户端这一层**只放一个 iframe**，
        // 页面本体由插件按 `/api/dsh-domain-bridge/hub` 发出去（GUI 岗位独立维护）。
        // 这样 GUI 改版不用动客户端插件，插件改内部也不用动页面（用户口径：保持轻耦合）。
        ctx.inject(['slots'], (hctx) => {
          const hslots = hctx.get('slots')
          if (!hslots || typeof hslots.inject !== 'function' || typeof hslots.register !== 'function') {
            console.warn('[dsh-domain-bridge] slots 服务不可用 ⇒ 不挂工作台面板')
            return
          }
          if (!react || typeof react.createElement !== 'function') {
            console.warn('[dsh-domain-bridge] React 不可用 ⇒ 不挂工作台面板')
            return
          }
          const HUB_ID = 'domain-bridge-hub'

          function HubIcon(props) {
            const edge = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
            return react.createElement(
              'svg',
              { width: edge, height: edge, viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true' },
              react.createElement('rect', {
                x: 1.6,
                y: 2.4,
                width: 5.2,
                height: 11.2,
                rx: 1.5,
                stroke: 'currentColor',
                strokeWidth: 1.2,
              }),
              react.createElement('rect', {
                x: 9.2,
                y: 2.4,
                width: 5.2,
                height: 5.2,
                rx: 1.5,
                stroke: 'currentColor',
                strokeWidth: 1.2,
              }),
              react.createElement('rect', {
                x: 9.2,
                y: 9.2,
                width: 5.2,
                height: 4.4,
                rx: 1.5,
                stroke: 'currentColor',
                strokeWidth: 1.2,
              }),
            )
          }

          function HubPage() {
            const src = `${location.origin}${PREFIX}/hub`
            const frameRef = react.useRef(null)
            react.useEffect(() => {
              hubFrameWin = frameRef.current ? frameRef.current.contentWindow : null
              return () => {
                if (hubFrameWin && frameRef.current && hubFrameWin === frameRef.current.contentWindow) hubFrameWin = null
              }
            }, [])
            return react.createElement(
              'div',
              { style: { position: 'relative', width: '100%', height: '100%', minHeight: '100vh' } },
              react.createElement('iframe', {
                ref: frameRef,
                src,
                title: '体系工作台（会话管理 + 协作空间）',
                style: {
                  position: 'absolute',
                  inset: '0',
                  width: '100%',
                  height: '100%',
                  border: '0',
                  display: 'block',
                  background: 'transparent',
                },
              }),
            )
          }

          try {
            hctx.effect(
              () =>
                hslots.inject('sidebar.panellist', () =>
                  hslots.register(
                    { name: 'sidebar.panellist', id: HUB_ID, order: 40, label: () => '体系' },
                    HubIcon,
                  ),
                ),
              'domain-bridge: hub panel entry',
            )
            hctx.effect(
              () =>
                hslots.inject('main', () => hslots.register({ name: 'main', key: HUB_ID }, HubPage)),
              'domain-bridge: hub page',
            )
          } catch (error) {
            console.warn('[dsh-domain-bridge] 工作台面板挂载失败：', error)
          }
        })

        /* ══════════════════════════════════════════════════════════════════════
           v1.1（2026-11-05）：输入栏左下角的**体系快捷菜单按钮**
           ──────────────────────────────────────────────────────────────────────
           用户口径：这个按钮 = 呼出快捷菜单，**执行主体是体系、不是会话**；
           文本框里敲斜杠呼出的二级菜单本质上也是它——两者是同一个面板的两个入口。

           挂载点用宿主官方槽位 `conversation.input.left`（"composer 工具行左侧的紧凑控件"），
           槽位自带 `sessionId` 标准属性，不用自己去猜当前会话。
           ══════════════════════════════════════════════════════════════════════ */
        ctx.inject(['slots'], (qctx) => {
          const qslots = qctx.get('slots')
          if (!qslots || typeof qslots.inject !== 'function' || typeof qslots.register !== 'function') {
            console.warn('[dsh-domain-bridge] slots 服务不可用 ⇒ 不挂快捷菜单按钮')
            return
          }
          if (!react || typeof react.createElement !== 'function') {
            console.warn('[dsh-domain-bridge] React 不可用 ⇒ 不挂快捷菜单按钮')
            return
          }

          const QUICK_ID = 'domain-bridge-quick-menu'

          /* 三横线图标（与 hub 的"体系"图标区分开：那个是柱子，这个是菜单） */
          function QuickIcon() {
            const stroke = { stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', fill: 'none' }
            return react.createElement(
              'svg',
              { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': 'true' },
              react.createElement('path', { d: 'M3.2 4.4h9.6', ...stroke }),
              react.createElement('path', { d: 'M3.2 8h9.6', ...stroke }),
              react.createElement('path', { d: 'M3.2 11.6h9.6', ...stroke }),
            )
          }

          function QuickButton(props) {
            const sid = props && props.sessionId ? String(props.sessionId) : ''
            return react.createElement(
              'button',
              {
                type: 'button',
                'data-db-quick-menu': '1',
                'aria-label': '体系快捷菜单',
                'aria-haspopup': 'dialog',
                title: '体系快捷菜单：开岗 / 认领 / 换届 / 退役 / 初始化',
                onClick: (event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  const res = openMenu('', sid)
                  if (!res || res.ok !== true) {
                    console.warn('[dsh-domain-bridge][quick-menu] 没能打开：', res && res.reason)
                  }
                },
                style: {
                  display: 'inline-flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  width: 28,
                  height: 28,
                  padding: 0,
                  background: 'none',
                  border: 0,
                  borderRadius: 6,
                  color: 'inherit',
                  cursor: 'pointer',
                  opacity: 0.72,
                },
              },
              react.createElement(QuickIcon),
            )
          }

          try {
            qctx.effect(
              () =>
                qslots.inject('conversation.input.left', () =>
                  qslots.register({ name: 'conversation.input.left', id: QUICK_ID, order: 5 }, QuickButton),
                ),
              'domain-bridge: quick menu button',
            )
            console.log('[dsh-domain-bridge] 快捷菜单按钮已挂到 conversation.input.left')
          } catch (error) {
            console.warn('[dsh-domain-bridge] 快捷菜单按钮挂载失败：', error)
          }
        })
      },
    }
  },
})
