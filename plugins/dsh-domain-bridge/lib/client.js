/**
 * dsh-post-owner browser client.
 *
 * 快捷菜单挂在输入栏和宿主浮层，体系总览与岗位台用整页 frame。
 * 快捷菜单的渲染来自冻结前的客户端，选项和执行接 1.0 的岗位状态与会话命令。
 *
 * Workspace management uses the authenticated host owner. Personal actions run in the
 * actual host session. Both use the same post primitives and revision checks.
 */
window.__ModuleLoader__.load({
  id: 'dsh-post-owner',
  factory(require) {
    const PREFIX = '/api/dsh-domain-bridge'
    const DESK_URL = `${PREFIX}/desk`
    const HUB_URL = `${PREFIX}/hub`
    const PANEL_ID = 'post-owner-desk'
    const HUB_PANEL_ID = 'post-owner-overview'
    const QUICK_ID = 'post-owner-desk-quick'
    const SOURCE_PAGE = 'dsh-post-desk'
    const SOURCE_HOST = 'dsh-post-desk-host'
    const POSTLOG_CONFIRMATION_NOTE = '确认前请让当前在岗会话通过 postlog_write 保存工作断点。'

    const COMMAND_LABELS = {
      status: { own: true, cn: '查看身份与所在岗位', hint: '查看当前会话的身份和任职' },
      context: { own: true, cn: '查看职责、目标与任务', hint: '选择岗位，由体系核实读取权限' },
      claim: { own: true, cn: '认领岗位', hint: '由当前会话认领空岗' },
      'own-handoff': { own: true, command: '/handoff', cn: '交接当前任职', hint: '选择已有会话或新建会话接任' },
      exit: { own: true, cn: '退出当前任职', hint: '交出岗位，保留会话与工作记录' },
      'create-project': { cn: '新建项目', hint: '建立项目、同名主岗和项目材料' },
      post: { cn: '开新岗位', hint: '为项目开一个空岗' },
      handoff: { cn: '让岗位换人', hint: '先选择岗位，再选择继任会话' },
      terminate: { cn: '终结空岗', hint: '终结空岗，保留历史记录' },
      'session-handoff': { command: '/handoff', cn: '让某个会话交接', hint: '先选择前任会话，再办理岗位换任' },
      'session-exit': { command: '/exit', cn: '让某个会话退出任职', hint: '由有权主体代办，岗位留空' },
      project: { cn: '检查 / 补全文件骨架', hint: '检查项目材料，或补齐已确认位置的缺失文件' },
    }

    function validPostKey(value) {
      return typeof value === 'string' && /^[^\s:|]+:[^\s:|]+$/u.test(value)
    }

    async function loadSessionChoices(view, { post, sessionId, scope }) {
      const query = new URLSearchParams({ view, postId: post.postId, revision: String(post.revision) })
      if (sessionId) query.set('sessionId', sessionId)
      if (scope) query.set('scope', scope)
      const response = await fetch(`${HUB_URL}/manage?${query}`, { cache: 'no-store' })
      const body = await response.json().catch(() => null)
      if (!response.ok || body?.ok !== true) throw Error(body?.text || body?.error || '无法读取宿主会话选项。')
      return body
    }

    function needsPermissionConfirmation(choices, id) {
      return id === 'danger-full-access' || choices.permissions?.some((row) => row.id === id && row.requiresConfirmation === true)
    }

    /**
     * 开岗表单要显示的「项目共同目标」现状（只读）。
     * 走 `/hub/manage` 的 **GET 分支**（同一个地址、同一条宿主所有者门禁），只读不回写：
     * 读到什么显示什么，读不到就如实回 `{ok:false, reason}`，绝不编一个空目标。
     */
    async function loadProjectGoal(project) {
      try {
        const response = await fetch(`${HUB_URL}/manage?project=${encodeURIComponent(project)}`, { cache: 'no-store' })
        const body = await response.json().catch(() => null)
        if (!response.ok || !body || body.ok !== true) {
          return { ok: false, goal: '', hasGoal: false, reason: (body && (body.reason || body.code || body.error)) || `http-${response.status}` }
        }
        return { ok: true, goal: String(body.goal || ''), hasGoal: body.hasGoal === true, reason: body.reason || null }
      } catch (error) {
        return { ok: false, goal: '', hasGoal: false, reason: (error && error.message) || 'fetch-failed' }
      }
    }

    async function menuOptions({ command, sessionId, path, target }) {
      if (!command) {
        return Object.entries(COMMAND_LABELS).filter(([id, label]) => sessionId || (!label.own && id !== 'project')).map(([id, label]) => ({
          id, label: label.cn, detail: label.hint, enter: true,
          group: label.own ? { name: 'session', label: '对当前会话' } : { name: 'system', label: '对体系' },
        }))
      }
      const info = (label) => [{ label, action: false }]
      if (command === 'status') {
        return [{ label: '查看当前会话的身份和任职', line: '/status' }]
      }
      if (command === 'create-project') return [{
        label: '新建项目和同名主岗', form: { createProject: true, project: target?.project || '' },
      }]
      if (command === 'post') {
        const key = path[0]?.trim()
        if (path.length && !validPostKey(key)) return info('请输入完整的项目:岗位。')
        const project = key?.split(':')[0] || target?.project
        if (!project) return [{ input: { placeholder: '项目:岗位', submitLabel: '下一步' } }]
        const goal = await loadProjectGoal(project)
        return [{
          id: 'post-fields',
          label: key ? `填写岗位内容 ${key}` : `在「${project}」开空岗`,
          form: {
            postKey: key,
            project,
            goal: goal.goal || '',
            goalState: goal.ok ? (goal.hasGoal ? 'present' : 'empty') : 'unavailable',
            goalReason: goal.reason || null,
          },
        }]
      }

      const response = await fetch(`${PREFIX}/state`, { cache: 'no-store' })
      if (!response.ok) throw Error(`读取岗位状态失败（${response.status}）`)
      const snapshot = await response.json()
      if (!snapshot.ok || !Array.isArray(snapshot.posts)) throw Error('岗位状态不可用')
      let posts = snapshot.posts.filter(post => validPostKey(post.postId) && Number.isSafeInteger(post.revision))
      const labelOf = (post) => post.key || post.postId
      const withRevision = (post) => ` --expected-revision ${post.revision}`
      const confirmed = (label, line, ownerAction) => ({
        label, line, ownerAction,
        confirmation: { title: label, description: ownerAction ? `以宿主用户身份办理 · ${line}` : `执行会话 ${shortId(sessionId)} · ${line}` },
      })
      const manage = (action, post, targetSessionId) => ({ action, postId: post.postId, revision: post.revision, targetSessionId })
      const workspaceSession = target?.overview ? '' : sessionId
      const sessionForm = async (post, action, creating) => {
        const context = { post, sessionId: workspaceSession }
        const choices = await loadSessionChoices(creating ? 'session-create' : 'sessions', context)
        const form = { type: creating ? 'session-create' : 'session-select', post, action, context, choices, own: command === 'own-handoff' && !creating }
        const label = action === 'handoff'
          ? (creating ? '新建继任会话' : '交给已有会话')
          : (creating ? '新建会话并认领' : '让已有会话认领')
        return [{ label, form }]
      }
      if (target?.postId) {
        const post = posts.find(row => row.postId === target.postId)
        if (!post || post.revision !== target.revision) return info('岗位版本已更新，请从总览刷新后重新选择。')
        posts = [post]
      }
      if (command === 'project') {
        const projects = Array.isArray(snapshot.projects) ? snapshot.projects : []
        const names = [...new Set(projects.map(project => project.name)
          .filter(name => typeof name === 'string' && !name.startsWith('--') && /^[^\s=:]+$/u.test(name)))]
        if (!path.length) return [
          { id: 'current-project', label: '当前会话所在项目', enter: true, path: [''] },
          ...names.map(name => ({ id: name, label: name, enter: true, path: [name] })),
        ]
        const name = path[0]
        if (name && !names.includes(name)) return info('项目范围已更新，请返回重新选择。')
        const target = name ? ' ' + name : ''
        return [
          { label: '检查文件骨架', detail: '只读核对项目根和材料位置', line: '/project check' + target },
          confirmed('补齐缺失文件', '/project fill' + target),
        ]
      }
      const vacant = posts.filter(post => post.state === 'vacant')
      const staffed = posts.filter(post => post.state === 'staffed')
      const bySession = command === 'session-handoff' || command === 'session-exit'
      if (bySession && !path.length) {
        const owners = new Map(staffed.filter(post => post.sessionId && post.layer !== 'system').map(post => [post.sessionId, post]))
        return [...owners].map(([id, post]) => ({
          id, label: `会话 ${shortId(id)}`, detail: labelOf(post), enter: true, path: [id],
        }))
      }
      const ownPost = command === 'own-handoff' || (command === 'exit' && !target?.postId)
      const targetOwner = bySession ? path[0] : ownPost ? sessionId : ''
      const selection = bySession ? path.slice(1)
        : command === 'handoff' && target?.postId ? [`${target.postId}|${target.revision}`, ...path] : path
      const targetPosts = targetOwner ? staffed.filter(post => post.sessionId === targetOwner) : staffed
      const handoff = command === 'handoff' || command === 'own-handoff' || command === 'session-handoff'
      const handoffPosts = command === 'own-handoff' ? targetPosts : targetPosts.filter(post => post.layer !== 'system')
      if (handoff && target?.postId && staffed[0]?.layer === 'system') return info('体系主岗换任请使用既有的维护入口。')
      if (handoff && selection.length) {
        const [key, rev] = selection[0].split('|')
        const post = handoffPosts.find(row => row.postId === key && String(row.revision) === rev)
        if (!post) return info('岗位归属已更新，请返回重新选择。')
        if (selection.length === 1) return [
          { id: 'existing', label: '交给已有会话', enter: true, path: [...path, 'existing'] },
          { id: 'new', label: '新建继任会话', enter: true, path: [...path, 'new'] },
        ]
        if (post.layer === 'system') {
          const line = (to) => `/handoff ${key} --to ${to}${withRevision(post)}`
          if (selection[1] === 'new') return [confirmed(`新建会话并接任 ${labelOf(post)}`, line('new'))]
          if (selection.length === 2) return [{ input: { placeholder: '继任 DSH 会话 ID', submitLabel: '下一步' } }]
          const successor = selection[2].trim()
          if (!/^session-[a-z0-9-]+$/i.test(successor)) return info('请输入完整的继任 DSH 会话 ID。')
          return [confirmed(`交接 ${labelOf(post)}`, line(successor))]
        }
        return sessionForm(post, 'handoff', selection[1] === 'new')
      }
      if (command === 'context') {
        return posts.filter(post => post.state === 'staffed' || post.state === 'vacant')
          .map(post => ({ id: post.postId, label: labelOf(post), line: `/context ${post.postId}` }))
      }
      if (command === 'claim') {
        const post = target?.postId ? vacant[0] : null
        if (post) {
          const line = `/claim ${post.postId}`
          const system = post.layer === 'system'
          const codexEligible = post.layer === 'project' || post.layer === 'domain'
          const assign = (sid) => manage(system ? 'claim-system' : 'claim', post, sid)
          if (!path.length) return [
            ...(sessionId && !target.overview ? [confirmed(`由当前会话认领 ${labelOf(post)}`, line + withRevision(post), system ? assign(sessionId) : undefined)] : []),
            { id: 'existing', label: '让已有会话认领', enter: true, path: ['existing'] },
            ...(!system ? [{ id: 'new', label: '新建会话并认领', enter: true, path: ['new'] }] : []),
            ...(codexEligible ? [{ id: 'codex', label: '指派 Codex 聊天', enter: true, path: ['codex'] }] : []),
          ]
          if (path[0] === 'codex' && codexEligible) {
            if (path.length === 1) return [{ input: { placeholder: 'Codex 聊天 ID', submitLabel: '下一步' } }]
            const threadId = path[1].trim().toLowerCase()
            if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(threadId)) return info('请输入完整的 Codex 聊天 ID。')
            return [confirmed('指派 Codex 聊天认领 ' + labelOf(post), threadId, { ...manage('claim-codex', post), threadId })]
          }
          if (!system) return sessionForm(post, 'claim', path[0] === 'new')
          if (path.length === 1) return [{ input: { placeholder: '认领会话 ID', submitLabel: '下一步' } }]
          const assignee = path[1].trim()
          if (!/^session-[a-z0-9-]+$/i.test(assignee)) return info('请输入完整的 DSH 会话 ID。')
          return [confirmed(`让会话 ${shortId(assignee)} 认领 ${labelOf(post)}`, `${line} --to ${assignee}${withRevision(post)}`, assign(assignee))]
        }
        if (!sessionId) return info('体系主岗初次认领需要通过建制会话办理。')
        return vacant.map(post => confirmed(`认领 ${labelOf(post)}`, `/claim ${post.postId}${withRevision(post)}`))
      }
      if (command === 'exit' || command === 'session-exit') {
        if (!ownPost && targetPosts.some(post => post.layer === 'system')) return info('体系主岗退出请使用主会话的「退出当前任职」。')
        return targetPosts
          .map(post => confirmed(`交出 ${labelOf(post)}`, `/exit ${post.postId}${withRevision(post)}`, ownPost ? undefined : manage('exit', post)))
      }
      if (command === 'terminate') {
        return vacant.filter(post => post.layer !== 'system' && !post.projectMain)
          .map(post => confirmed(`终结 ${labelOf(post)}`, `/terminate ${post.postId}${withRevision(post)}`, manage('terminate', post)))
      }
      if (handoff) {
        return handoffPosts.map(post => ({
          id: post.postId, label: labelOf(post), enter: true, path: [...path, `${post.postId}|${post.revision}`],
        }))
      }
      return []
    }

    function eventEntries(source) {
      const entries = source?.getSnapshot?.()?.entries
      return Array.isArray(entries) ? entries.map(entry => entry?.event ?? entry) : []
    }

    async function commandReceipt(source, line, afterSeq) {
      const pending = (text) => ({ ok: true, pending: true, text })
      const [, name, args = ''] = line.match(/^\/([a-z]+)(?:\s+(.*))?$/) || []
      if (!name || typeof source?.subscribe !== 'function' || typeof source?.getSnapshot !== 'function') {
        return pending('宿主已受理，请查看执行会话的业务回执。')
      }
      let unsubscribe
      let timer
      try {
        return await new Promise((resolve) => {
          function inspect() {
            const events = eventEntries(source).filter(event => event?.seq > afterSeq)
            const matches = events.filter(event => event.type === 'command/run' && event.data?.name === name &&
              String(event.data.args || '').trim() === args && event.data.source?.kind === 'user')
            if (matches.length > 1) {
              resolve(pending('检测到同一会话有多次相同提交，请在执行会话查看对应回执。'))
              return
            }
            const commandId = matches[0]?.data?.commandId
            const done = commandId && events.find(event => event.type === 'command/done' && event.data?.commandId === commandId)
            if (done) resolve({ ok: done.data.kind === 'success', text: String(done.data.text || '') })
          }
          unsubscribe = source.subscribe(inspect)
          timer = setTimeout(() => resolve(pending('宿主已受理，等待回执超时。请查看执行会话。')), 12000)
          inspect()
        })
      } finally {
        clearTimeout(timer)
        if (typeof unsubscribe === 'function') unsubscribe()
        else unsubscribe?.unsubscribe?.()
      }
    }

    /* Menu renderer and styles from the pre-freeze client at 57b694a. */
    const MENU_THEME_CSS = `.dbhp-host{position:fixed;inset:0;z-index:40;pointer-events:none;--dbhp-sans:"PingFang SC","Microsoft YaHei UI","Microsoft YaHei","Noto Sans SC","Segoe UI",-apple-system,system-ui,sans-serif;--dbhp-mono:ui-monospace,"Cascadia Mono",Consolas,"SF Mono","Liberation Mono",monospace;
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
@keyframes dbhp-fade{from{opacity:0}to{opacity:1}}`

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
/* 开岗表单（2026-11-23）：三字段 + 只读项目目标 + 提交。沿用菜单现有的井/虚线语言。 */
.dbhm-form{margin:8px 10px 10px;padding:11px 12px;background:var(--dbhp-well-deep);border:1px dashed var(--dbhp-dash);border-radius:var(--dbhp-r-well);box-shadow:inset 0 2px 6px -4px rgba(60,60,70,.4)}
.dbhm-form-title{margin:0;font-size:12.5px;font-weight:600;line-height:1.4}
.dbhm-form-sub{margin:4px 0 0;font-size:11px;line-height:1.6;color:var(--dbhp-dim2);overflow-wrap:anywhere}
.dbhm-form-field{display:block;margin-top:9px}
.dbhm-form-label{display:block;margin-bottom:4px;font-size:10px;letter-spacing:.06em;color:var(--dbhp-dim)}
.dbhm-form-input{box-sizing:border-box;width:100%;padding:6px 9px;border:1px solid var(--dbhp-line-soft);border-radius:var(--dbhp-r-well);background:var(--dbhp-well);color:var(--dbhp-fg);font:inherit;font-size:11.5px;line-height:1.5;resize:vertical;outline:none;box-shadow:inset 0 1px 2px rgba(60,60,70,.06)}
.dbhm-form-input[hidden],.dbhm-form-field[hidden],.dbhm-ack[hidden],.dbhm-search[hidden]{display:none}
.dbhm-form-input:focus{border-color:var(--dbhp-accent-line)}
.dbhm-form-input::placeholder{color:var(--dbhp-dim2)}
/* 2026-11-28（返修项2）：下拉菜单跟随**宿主实际主题**。
   原生 <select> 展开的那一层由浏览器自己画，CSS 管不到它的外框，
   但 color-scheme 能决定它用深底还是浅底。

   ⚠ 我第一版写的是 html[data-theme="dark"] —— **这个选择器在真宿主里永远不成立**：
     · 宿主设置深色时，是给 body 加 data-ds-dark-theme 属性；
     · html 上根本没有 data-theme（那是 space/ 下总览页自己的三态方案，两套体系不同）。
   所以 computed color-scheme 恒为 light，深色下列表仍是白的。
   现在改用与其它主题样式**同一套判据**：body[data-ds-dark-theme] + .dbhp-host[data-dbhp-theme="dark"]
   （见上面暗档那条规则），两份口径对齐，不再各写各的。 */
.dbhm-form-input[data-field="model"],
.dbhm-form-input[data-field="agentPreset"],
.dbhm-form-input[data-field="permissionPreset"],
.dbhm-form-input[data-field="workspaceId"],
.dbhm-form-input[data-field="targetSessionId"],
.dbhm-form-input[data-field="reasoningEffort"]{color-scheme:light}
body[data-ds-dark-theme] .dbhm-form-input[data-field="model"],
body[data-ds-dark-theme] .dbhm-form-input[data-field="agentPreset"],
body[data-ds-dark-theme] .dbhm-form-input[data-field="permissionPreset"],
body[data-ds-dark-theme] .dbhm-form-input[data-field="workspaceId"],
body[data-ds-dark-theme] .dbhm-form-input[data-field="targetSessionId"],
body[data-ds-dark-theme] .dbhm-form-input[data-field="reasoningEffort"],
.dbhp-host[data-dbhp-theme="dark"] .dbhm-form-input[data-field="model"],
.dbhp-host[data-dbhp-theme="dark"] .dbhm-form-input[data-field="agentPreset"],
.dbhp-host[data-dbhp-theme="dark"] .dbhm-form-input[data-field="permissionPreset"],
.dbhp-host[data-dbhp-theme="dark"] .dbhm-form-input[data-field="workspaceId"],
.dbhp-host[data-dbhp-theme="dark"] .dbhm-form-input[data-field="targetSessionId"],
.dbhp-host[data-dbhp-theme="dark"] .dbhm-form-input[data-field="reasoningEffort"]{color-scheme:dark}
.dbhm-form-input option,
.dbhm-form-input optgroup{background:var(--dbhp-well);color:var(--dbhp-fg)}
.dbhm-form-input option:checked,
.dbhm-form-input option:hover{background:var(--dbhp-accent-line);color:var(--dbhp-fg)}
.dbhm-form-input optgroup{font-weight:600;color:var(--dbhp-dim)}

/* ---------- 2026-11-28（返修项1）：会话选择器=自定义浮层 ----------
   为什么不能用原生 <select>：点"列出 DSH 宿主所有会话"要在**原处刷新列表**，
   而原生弹层只要 innerHTML 一换、或 disabled 一设，就**必然收起**（浏览器行为，改不了）。
   所以换成按钮 + 自绘弹层：弹层是我们自己的 DOM，刷新时它不关，只换内容。

   键盘：Enter/Space 开关并选中，↑↓ Home/End 移动，Esc 关闭，Tab 关闭并正常移交焦点。
   无障碍：button 带 aria-haspopup="listbox" / aria-expanded，弹层 role="listbox"，
   每项 role="option" + aria-selected，活动项用 aria-activedescendant 指向。 */
.dbhm-pick{position:relative}
.dbhm-pick-btn{
  box-sizing:border-box;width:100%;display:flex;align-items:center;gap:8px;
  padding:6px 9px;border:1px solid var(--dbhp-line-soft);border-radius:var(--dbhp-r-well);
  background:var(--dbhp-well);color:var(--dbhp-fg);font:inherit;font-size:11.5px;line-height:1.5;
  text-align:left;cursor:pointer;outline:none;
  box-shadow:inset 0 1px 2px rgba(60,60,70,.06);
}
.dbhm-pick-btn:hover{border-color:var(--dbhp-line)}
.dbhm-pick-btn:focus-visible{border-color:var(--dbhp-accent-line)}
.dbhm-pick[data-open="true"] .dbhm-pick-btn{border-color:var(--dbhp-accent-line)}
.dbhm-pick-value{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
/* 未选中时**真实显示未选**：灰色占位，不能用第一项冒充已选 */
.dbhm-pick-value.is-placeholder{color:var(--dbhp-dim2)}
.dbhm-pick-caret{flex:none;width:0;height:0;border-left:4px solid transparent;border-right:4px solid transparent;border-top:5px solid var(--dbhp-dim);transition:transform 140ms}
.dbhm-pick[data-open="true"] .dbhm-pick-caret{transform:rotate(180deg)}
.dbhm-pick-pop{
  position:absolute;left:0;right:0;top:calc(100% + 4px);z-index:30;
  /* 2026-11-28（返修2.1）：**浮动高度由 JS 按父级可视区算**（见 placePop()），
     这里只给兜底上限。原来固定 236px、又向下展开，在弹窗里会伸到 .dbhm-foot 底下——
     项目主实测「列出全部」的中心点命中 .dbhm-foot，必须先滚父级 22px 才点得到。
     现在的口径：要么向下开满、要么向上翻、要么压矮，**永远不盖住底栏**。 */
  max-height:min(236px, var(--dbhm-pick-max, 236px));overflow:auto;padding:3px;
  border:1px solid var(--dbhp-line);border-radius:var(--dbhp-r-well);
  background:var(--dbhp-card-bg,rgba(26,26,29,.98));color:var(--dbhp-fg);
  box-shadow:0 16px 34px -16px rgba(0,0,0,.55),0 0 0 1px rgba(255,255,255,.02) inset;
  overscroll-behavior:contain;
}
/* 2026-11-28（返修2.1c）：方向由 JS 显式算好 top / max-height 写进内联样式，
   这里只保留默认的向下定位——真正的定位在 placePop() 里，别让 CSS 规则跟内联打架。 */
.dbhm-pick .dbhm-pick-pop{top:calc(100% + 4px)}
/* 2026-11-28（返修2.1b）：**点中浮层空白不该被当成"点空"**。
   项目主实测的坐标问题在这里：浮层有 3px 内边距、选项之间也有缝，
   真实鼠标落在缝里时命中的是 .dbhm-pick-pop 本身，选项的 click 根本不触发
   （trace 里能直接看到 target=dbhm-pick-pop）。
   现在把这份"缝隙点击"转交给相邻的选项：向上找最近一项。
   ⚠ 这是真实鼠标路径才有的问题，用 el.click() 直接派发测不出来。 */
.dbhm-pick-opt{padding-top:5px;padding-bottom:5px}
.dbhm-pick-pop[hidden]{display:none}
.dbhm-pick-group{padding:6px 7px 3px;font-size:10px;letter-spacing:.05em;color:var(--dbhp-dim)}
.dbhm-pick-opt{
  display:flex;align-items:baseline;gap:6px;padding:5px 7px;border-radius:calc(var(--dbhp-r-well) - 1px);
  font-size:11.5px;line-height:1.45;cursor:pointer;color:var(--dbhp-fg);
}
.dbhm-pick-opt .dbhm-pick-sid{flex:none;font-family:var(--dbhp-mono);font-size:10px;color:var(--dbhp-dim2)}
.dbhm-pick-opt .dbhm-pick-nm{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.dbhm-pick-opt[aria-selected="true"]{background:var(--dbhp-accent-soft);color:var(--dbhp-fg);font-weight:600}
.dbhm-pick-opt.is-active{background:var(--dbhp-accent-line);color:var(--dbhp-on-accent,var(--dbhp-fg))}
.dbhm-pick-opt[aria-disabled="true"]{color:var(--dbhp-dim);cursor:default}
.dbhm-pick-sep{margin:4px 3px;height:1px;background:var(--dbhp-line-soft)}
.dbhm-pick-note{padding:6px 8px;font-size:10.5px;color:var(--dbhp-dim2)}

/* 同一套主题判据（见 color-scheme 那段说明）：深色下浮层用暗底 */
body[data-ds-dark-theme] .dbhm-pick-pop,
.dbhp-host[data-dbhp-theme="dark"] .dbhm-pick-pop{background:var(--dbhp-card-bg,rgba(26,26,29,.98));color:var(--dbhp-fg)}
.dbhm-form-goal{margin-top:10px;padding:8px 9px;border:1px dashed var(--dbhp-dash);border-radius:var(--dbhp-r-well);background:none}
.dbhm-form-goal-text{margin:0;max-height:120px;overflow:auto;white-space:pre-wrap;word-break:break-word;font-family:var(--dbhp-mono);font-size:11px;line-height:1.6;color:var(--dbhp-dim)}
.dbhm-form-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:11px}
.dbhm-form-request{display:flex;align-items:center;flex-wrap:wrap;gap:8px;margin-top:8px}
.dbhm-form-request .dbhm-form-sub{flex:1;min-width:180px;margin:0}
/* 「开这个空岗」不是危险动作（开空岗本身受权限与名字唯一性双重约束），
   所以用强调色而不是 .is-danger 的红色——那是给终结/退出用的。 */
.dbhm-form-ok{color:var(--dbhp-accent);border-color:var(--dbhp-accent-line)}
.dbhm-form-ok:hover,.dbhm-form-ok:focus-visible{background:var(--dbhp-accent);color:var(--dbhp-on-accent);outline:none}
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

    const MENU_EMPTY_TEXT = '没有可用选项'
    const MENU_NO_MATCH_TEXT = '没有匹配项'

    /**
     * 六条命令共用的卡片菜单（挂进 `shell.overlay`）。
     * 行为与宿主 popupSelect 对齐：本地筛选、↑↓ 走行、Enter / Tab 接受、Esc 关闭；
     * 带 `confirmation` 的选项先落一层「凹陷确认区」，勾选 acknowledge 才允许执行。
     */
    function createCommandMenu(options) {
      const opts = options || {}
      const log = typeof opts.log === 'function' ? opts.log : () => {}
      const state = {
        open: false,
        command: '',
        /* v1.1：true = 一级目录（左下角按钮进来的），false = 某条命令的参数菜单 */
        root: false,
        /* v1.1：这次是**从一级目录点进来的** ⇒ 第二级要给"返回"，不是"关闭" */
        fromRoot: false,
        sessionId: '',
        /* A post key from the workbench can preselect the matching menu row. */
        key: '',
        /* Navigation path for the local options provider. An empty path opens the first screen. */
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
        node.textContent = MENU_THEME_CSS + MENU_CSS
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
        const closeFooter = el('button', 'dbhm-btn', '关闭')
        closeFooter.type = 'button'
        closeFooter.dataset.act = 'close'
        footEl.append(keys, closeFooter, statusEl)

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
        if (!mounted) return false
        const cameFromRoot = Boolean(extra && extra.fromRoot)
        state.open = true
        state.command = String(command || '')
        state.root = isRoot
        state.fromRoot = cameFromRoot && !isRoot
        state.sessionId = String(sessionId || '')
        state.key = String(key || '')
        state.target = extra?.target || null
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
        state.retry = null
        state.acknowledged = false
        state.receipt = ''
        state.seq += 1
        const seq = state.seq

        const meta = isRoot ? { cn: '体系操作', hint: '按你要动的东西分类；点一条进去选具体目标' } : labelOf(state.command)
        titleEl.textContent = isRoot ? '体系' : meta.command || `/${state.command}`
        /* v1.3（2026-11-11）：二级头部给面包屑，一眼看出自己在「体系 › 某条命令」这一层。
           配合返回按钮与 Esc 退层——就是下拉选项该有的心智模型。 */
        cnEl.textContent = isRoot ? meta.cn : `体系 › ${meta.cn}`
        const targetLabel = state.target?.label || state.target?.postId || state.target?.project
        subEl.textContent = targetLabel ? `${targetLabel} · ${meta.hint}` : meta.hint || '点一行执行，不用背语法'
        if (backBtn) backBtn.hidden = !state.fromRoot && !state.path.length
        searchEl.parentElement.hidden = false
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

      function openStep(path) {
        open(state.command, state.sessionId, state.key, { fromRoot: state.fromRoot, target: state.target, path })
      }

      function close() {
        if (!state.open) return
        const trace = card.dataset.trace || '-'
        state.open = false
        state.seq += 1
        state.options = []
        state.confirmation = null
        state.pending = null
        state.retry = null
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
        opts.onClose?.()
        log(`[结果] trace=${trace} 关闭命令菜单 /${state.command}`)
      }

      async function fetchOptions(trace, seq) {
        try {
          const result = await opts.optionsFor({ command: state.command, sessionId: state.sessionId, path: state.path, target: state.target })
          if (!state.open || seq !== state.seq) return
          state.loading = false
          state.options = result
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
          const formOnly = result.length === 1 && Boolean(result[0].form)
          if (formOnly && result[0].form.type === 'session-create') cnEl.textContent = '体系 › 新建会话'
          searchEl.parentElement.hidden = formOnly
          searchEl.disabled = formOnly
          renderList()
          const focus = formOnly ? listEl.querySelector('.dbhm-form-input') : searchEl
          focus?.focus({ preventScroll: true })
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
            /* 表单行（2026-11-23 开岗）：三个自由文本字段 + 只读的项目目标 + 提交。
               它不是动作行，点它不执行；提交时把字段值拼成 ownerAction 一次交给宿主。 */
            if (row && row.form && typeof row.form === 'object') {
              wrap.append(buildFormRow(row, at))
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
        box.value = spec.value || ''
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

      function appendFormField(wrap, field, label, { rows, placeholder = '', select = false } = {}) {
        const box = el('label', 'dbhm-form-field')
        box.append(el('span', 'dbhm-form-label', label))
        const control = document.createElement(select ? 'select' : rows ? 'textarea' : 'input')
        control.className = 'dbhm-form-input'
        if (rows) control.rows = rows
        if (!select) control.placeholder = placeholder
        control.dataset.act = 'form-field'
        control.dataset.field = field
        box.append(control)
        wrap.append(box)
        return control
      }

      function appendFormOption(select, value, name) {
        const option = el('option', '', name)
        option.value = value
        select.append(option)
      }

      /**
       * 2026-11-28（返修项1）：会话选择器。
       *
       * 需求：点「列出 DSH 宿主所有会话」后，**在同一弹层里原地刷新列表，且弹层保持展开**。
       * 原生 <select> 做不到——弹层由浏览器维护，innerHTML 一换就收，disabled 一设就收。
       * 所以这里换成按钮 + 自绘 listbox，弹层是我们的 DOM，刷新时只换内容不关。
       *
       * 状态机：
       *   value       —— 真正选中的会话 id（'' = 未选）
       *   submitting  —— 是否正在查"所有会话"（期间禁止提交，但弹层不关）
       *   提交态      —— submit.disabled = !value || submitting，**与视觉显示的选中态同源**
       *
       * 键盘：Enter/Space 开关+选中；↑↓ 移动；Home/End 首尾；Esc 关闭；Tab 关闭并把焦点移交。
       *
       * @returns {{node: HTMLElement, open: Function, close: Function, refresh: Function,
       *            value: Function, onChange: Function}}
       */
      function buildSessionPicker({ label, loadAll, onSubmitStateChange }) {
        const field = el('div', 'dbhm-form-field')
        field.append(el('span', 'dbhm-form-label', label))

        const root = el('div', 'dbhm-pick')
        root.dataset.open = 'false'
        const btn = el('button', 'dbhm-pick-btn')
        btn.type = 'button'
        btn.setAttribute('aria-haspopup', 'listbox')
        btn.setAttribute('aria-expanded', 'false')
        const valueNode = el('span', 'dbhm-pick-value is-placeholder', '选择会话')
        btn.append(valueNode, el('i', 'dbhm-pick-caret'))
        const pop = el('div', 'dbhm-pick-pop')
        pop.setAttribute('role', 'listbox')
        pop.hidden = true
        /* 值载体：沿用表单统一的取值约定（[data-act="form-field"][data-field=…]），
           这样提交逻辑一行都不用改；视觉选中态与这个值同源，不会出现
           "看着选中了、提交却禁用"的分叉。 */
        const holder = el('input')
        holder.type = 'hidden'
        holder.dataset.act = 'form-field'
        holder.dataset.field = 'targetSessionId'
        holder.value = ''
        root.append(btn, pop, holder)
        field.append(root)

        let value = ''
        let labelCache = new Map()
        let submitting = false
        let activeIndex = -1
        let options = []   /* [{ id, name, sid, disabled, sentinel }] */
        let sentinelVisible = true
        let allLoaded = false
        /* 最近一次成功渲染用的分组，失败重试时用它保住已有列表 */
        let lastGroups = []

        const notify = () => {
          holder.value = value
          if (typeof onSubmitStateChange === 'function') onSubmitStateChange(!value || submitting)
        }
        const paintValue = () => {
          if (value && labelCache.has(value)) {
            valueNode.textContent = labelCache.get(value)
            valueNode.classList.remove('is-placeholder')
          } else if (value) {
            valueNode.textContent = value
            valueNode.classList.remove('is-placeholder')
          } else {
            /* 未选时**真实显示未选**——绝不拿第一项冒充 */
            valueNode.textContent = '选择会话'
            valueNode.classList.add('is-placeholder')
          }
          btn.setAttribute('aria-label', `${label}：${value ? valueNode.textContent : '未选择'}`)
        }

        const paintOptions = () => {
          pop.replaceChildren()
          options = []
          activeIndex = -1
          if (!allLoaded && sentinelVisible) {
            options.push({ id: '$all', name: '列出 DSH 宿主所有会话', sid: '', sentinel: true })
          }
          return options
        }

        const renderList = (groups, { expanded, note }) => {
          if (Array.isArray(groups)) lastGroups = groups
          pop.replaceChildren()
          options = []
          const pushOpt = (opt) => {
            const row = el('div', 'dbhm-pick-opt')
            row.setAttribute('role', 'option')
            row.setAttribute('aria-selected', String(opt.id === value))
            if (opt.disabled) row.setAttribute('aria-disabled', 'true')
            row.dataset.id = opt.id
            if (opt.sentinel) {
              row.append(el('span', 'dbhm-pick-nm', opt.name))
            } else {
              row.append(el('span', 'dbhm-pick-nm', opt.name), el('span', 'dbhm-pick-sid', opt.sid))
            }
            row.addEventListener('click', (e) => { e.preventDefault(); choose(opt.id) })
            row.addEventListener('mouseenter', () => setActive(options.indexOf(opt)))
            opt.node = row
            options.push(opt)
            return row
          }

          for (const group of groups || []) {
            const list = (group.sessions || []).filter((s) => s && s.id)
            if (!list.length) continue
            pop.append(el('div', 'dbhm-pick-group', group.label || '未分组'))
            for (const s of list) {
              labelCache.set(s.id, s.title || '未命名会话')
              pop.append(pushOpt({ id: s.id, name: s.title || '未命名会话', sid: shortId(s.id) }))
            }
          }
          if (!expanded) {
            if (options.length) pop.append(el('div', 'dbhm-pick-sep'))
            pop.append(pushOpt({ id: '$all', name: '列出 DSH 宿主所有会话', sid: '', sentinel: true }))
          }
          if (note) pop.append(el('p', 'dbhm-pick-note', note))
          if (!options.length && !note) pop.append(el('p', 'dbhm-pick-note', expanded ? '宿主没有可选会话。' : '当前工作区没有可选会话。'))
        }

        const setActive = (idx) => {
          if (idx < 0 || idx >= options.length) return
          options.forEach((o, i) => {
            if (!o.node) return
            o.node.classList.toggle('is-active', i === idx)
            if (i === idx) {
              o.node.id = o.node.id || `dbhm-pick-opt-${Math.random().toString(36).slice(2, 8)}`
              pop.setAttribute('aria-activedescendant', o.node.id)
              /* 键盘移动时把活动项滚进视野 */
              const r = o.node.getBoundingClientRect()
              const pr = pop.getBoundingClientRect()
              if (r.top < pr.top) pop.scrollTop -= (pr.top - r.top) + 4
              else if (r.bottom > pr.bottom) pop.scrollTop += (r.bottom - pr.bottom) + 4
            }
          })
          activeIndex = idx
        }

        const choose = (id) => {
          const opt = options.find((o) => o.id === id)
          if (!opt || opt.disabled) return
          if (opt.sentinel) { void loadAllSessions(); return }
          value = id
          paintValue()
          options.forEach((o) => o.node && o.node.setAttribute('aria-selected', String(o.id === id)))
          notify()
          close(true)
        }

        /**
         * 2026-11-28（返修2.1）：把浮层摆进**父级可滚动容器**的可视区。
         *
         * 问题（项目主实测）：浮层平时向下展开最多 236px，而 `.dbhm-body` 只有 ~199px 高、
         * 底下还压着 `.dbhm-foot`。于是「列出 DSH 宿主所有会话」被底栏盖住——
         * 点它的中心命中的是 `.dbhm-foot`，要先滚父级 22px 才点得到。
         *
         * 做法（不依赖任何布局库）：
         *   1. 找最近的滚动祖先（`.dbhm-body`），拿它的可视矩形；
         *   2. 量按钮上下各剩多少空间（扣掉 4px 间隙与 8px 余量）；
         *   3. 下面放得下就向下开，否则上面放得下就向上翻，都不行就选空间大的一侧并压矮；
         *   4. 把算出的高度写成 CSS 变量，由 `.dbhm-pick-pop` 的 max-height 消费。
         * 这样"能看到多少"由可视区决定，而不是一个写死的 236px。
         */
        const placePop = () => {
          if (pop.hidden) return
          /* 找滚动祖先：弹窗里是 .dbhm-body（overflow-y:auto） */
          let scroller = root.parentElement
          while (scroller) {
            const cs = window.getComputedStyle ? window.getComputedStyle(scroller) : null
            const oy = cs ? cs.overflowY : ''
            if (oy === 'auto' || oy === 'scroll' || oy === 'overlay') break
            scroller = scroller.parentElement
          }
          const host = scroller && scroller.getBoundingClientRect ? scroller.getBoundingClientRect() : null
          const btnRect = btn.getBoundingClientRect ? btn.getBoundingClientRect() : null
          if (!host || !btnRect) return
          const GAP = 4
          const PAD = 8
          const spaceBelow = host.bottom - btnRect.bottom - GAP - PAD
          const spaceAbove = btnRect.top - host.top - GAP - PAD
          const WANT = 236
          let dir = 'down'
          let avail = spaceBelow
          if (spaceBelow < 120 && spaceAbove > spaceBelow) {
            dir = 'up'
            avail = spaceAbove
          }
          const max = Math.max(72, Math.min(WANT, avail))
          root.dataset.dir = dir
          root.style.setProperty('--dbhm-pick-max', `${Math.round(max)}px`)
          /* ⚠ 只压 max-height 不够：弹层是 absolute，内容比可视区高时会向父级外溢出，
             顶部被 .dbhm-body 裁掉（实测 pop.top 175 < body.top 186）。
             这里**显式定位**：以按钮为锚，向上/向下摆，再用 top 夹进 [host.top, host.bottom]。
             位置用相对 root 的坐标算（root 是 position:relative）。 */
          const rootRect = root.getBoundingClientRect()
          const anchorTop = btnRect.top - rootRect.top
          const anchorBottom = btnRect.bottom - rootRect.top
          const limitTop = host.top - rootRect.top + PAD
          const limitBottom = host.bottom - rootRect.top - PAD
          pop.style.bottom = 'auto'
          if (dir === 'up') {
            const want = anchorBottom - GAP - GAP
            const top = Math.max(limitTop, want - max)
            pop.style.top = `${Math.round(top)}px`
            pop.style.maxHeight = `${Math.round(Math.min(max, want - top))}px`
          } else {
            const top = anchorBottom + GAP
            pop.style.top = `${Math.round(top)}px`
            pop.style.maxHeight = `${Math.round(Math.min(max, limitBottom - top))}px`
          }
        }

        const open = () => {
          if (root.dataset.open === 'true') return
          root.dataset.open = 'true'
          pop.hidden = false
          btn.setAttribute('aria-expanded', 'true')
          placePop()
          /* 打开时把活动项定位到当前选中项，没有就第一项 */
          const idx = Math.max(0, options.findIndex((o) => o.id === value))
          setActive(idx)
        }
        const close = (refocus) => {
          if (root.dataset.open !== 'true') return
          root.dataset.open = 'false'
          pop.hidden = true
          btn.setAttribute('aria-expanded', 'false')
          pop.removeAttribute('aria-activedescendant')
          if (refocus) btn.focus()
        }

        async function loadAllSessions() {
          if (submitting) return
          submitting = true
          notify()
          /* **不关闭弹层**：保持展开，只在列表尾部提示"正在读取"，成功后原地替换 */
          const pending = el('p', 'dbhm-pick-note', '正在读取宿主会话…')
          pop.append(pending)
          open()
          /* 2026-11-28（返修2.2）：鼠标点「列出全部」后，焦点会停在被点掉的旧选项上
             （随后 replaceChildren 把那个节点删了 ⇒ activeElement 掉到 body），
             refresh 结束后方向键和 Enter 就没人接。所以：
               · 刷新前把焦点放回按钮（视觉上仍是展开态）；
               · 刷新后再放一次（列表节点被整体替换过，焦点可能再次丢失）。
             ⚠ 只在**弹层还开着**时抢焦点，关闭后不要把焦点偷回来。 */
          if (root.dataset.open === 'true') btn.focus()
          try {
            const expanded = await loadAll()
            if (!root.isConnected) return
            allLoaded = true
            renderList(expanded.groups, { expanded: true })
            paintValue()
            open()
            if (root.dataset.open === 'true') btn.focus()
          } catch (error) {
            if (!root.isConnected) return
            pending.remove()
            /* 失败可重试：**必须把哨兵项恢复出来**，否则用户没有入口再点一次。
               （2026-11-28 实测踩到：失败后 allLoaded 仍是 true，哨兵项不再渲染，
                弹层里只剩旧列表，看着像"点不了"而不是"失败了可以重试"。）
               保留已加载的列表与已选值，只在末尾追加一条可读的错误说明。 */
            allLoaded = false
            const msg = error && error.message ? error.message : '读取失败'
            const keepGroups = Array.isArray(lastGroups) ? lastGroups : []
            /* ⚠ 这里必须传 expanded:false —— 哨兵项（「列出 DSH 宿主所有会话」）
               只在 expanded:false 时渲染；失败后传 true 会让提示写着"可再点一次"、
               实际却没有可点的入口（2026-11-28 实测踩到）。
               传 false 的效果：已加载的列表照样保留，末尾再把哨兵项放回来，用户能重试。 */
            renderList(keepGroups, { expanded: false, note: `${msg}（可再点一次「列出 DSH 宿主所有会话」重试）` })
            paintValue()
            open()
            /* 失败后同样把焦点放回按钮：用户可以立刻用方向键重试 */
            if (root.dataset.open === 'true') btn.focus()
          } finally {
            submitting = false
            notify()
          }
        }

        btn.addEventListener('click', (e) => {
          e.preventDefault()
          if (root.dataset.open === 'true') close(true)
          else open()
        })
        btn.addEventListener('keydown', (e) => {
          if (e.key === 'Escape') { if (root.dataset.open === 'true') { e.preventDefault(); close(true) } return }
          if (e.key === 'ArrowDown' || e.key === 'ArrowUp' || e.key === 'Home' || e.key === 'End') {
            e.preventDefault()
            if (root.dataset.open !== 'true') { open(); return }
            const last = options.length - 1
            if (last < 0) return
            if (e.key === 'Home') return setActive(0)
            if (e.key === 'End') return setActive(last)
            const step = e.key === 'ArrowDown' ? 1 : -1
            setActive(Math.min(last, Math.max(0, (activeIndex < 0 ? -1 : activeIndex) + step)))
            return
          }
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault()
            if (root.dataset.open !== 'true') { open(); return }
            const active = options[activeIndex]
            if (active) choose(active.id)
            return
          }
          if (e.key === 'Tab') close(false)
        })

        /* 点外面关闭（不抢焦点） */
        const outside = (e) => {
          if (!root.isConnected) { document.removeEventListener('mousedown', outside, true); return }
          if (root.dataset.open !== 'true') return
          if (!root.contains(e.target)) close(false)
        }
        document.addEventListener('mousedown', outside, true)

        /* 2026-11-28（返修2.1b）：**点在浮层空白处**要落到最近的选项。
           项目主的真实鼠标命中 trace 显示：坐标落在选项之间的缝或内边距上时，
           target 是 `.dbhm-pick-pop` 而不是 `.dbhm-pick-opt`，选项的 click 不触发，
           于是「点了没反应」。这里按坐标就近分发一次。
           ⚠ 只用真实点击路径（isTrusted 或带坐标）能触发，`el.click()` 不会——这正是不该只测 el.click 的原因。 */
        pop.addEventListener('click', (e) => {
          if (e.target !== pop) return
          const rows = [...pop.querySelectorAll('.dbhm-pick-opt')]
          if (!rows.length) return
          const y = e.clientY
          let best = null
          let bestDist = Infinity
          for (const row of rows) {
            const r = row.getBoundingClientRect()
            if (y >= r.top && y <= r.bottom) { best = row; bestDist = 0; break }
            const d = y < r.top ? r.top - y : y - r.bottom
            if (d < bestDist) { bestDist = d; best = row }
          }
          if (best) {
            e.preventDefault()
            choose(best.dataset.id)
          }
        })

        renderList([], { expanded: false })

        return {
          node: field,
          open,
          close,
          refresh: (groups, opts) => { renderList(groups, opts || {}); paintValue() },
          value: () => value,
          setValue: (id) => { value = id || ''; paintValue(); notify() },
          isSubmitting: () => submitting,
        }
      }

      function appendFormActions(wrap, at, label) {
        const actions = el('div', 'dbhm-form-actions')
        const cancel = el('button', 'dbhm-btn', '返回')
        cancel.type = 'button'
        cancel.dataset.act = 'form-back'
        const submit = el('button', 'dbhm-btn dbhm-form-ok', label)
        submit.type = 'button'
        submit.dataset.act = 'form-submit'
        submit.dataset.index = String(at)
        actions.append(cancel, submit)
        wrap.append(actions)
        return submit
      }

      function buildSessionRow(row, at) {
        const { type, post, action, choices, context } = row.form
        const handoff = action === 'handoff'
        const creating = type === 'session-create'
        const wrap = el('div', 'dbhm-form')
        wrap.dataset.index = String(at)
        wrap.append(
          el('p', 'dbhm-form-title', row.label),
          el('p', 'dbhm-form-sub', [post.key || post.postId, choices.workspaceLabel].filter(Boolean).join(' · ')),
        )

        if (!creating) {
          /* 2026-11-28（返修项1）：改用自定义浮层选择器。
             原生 <select> 无法满足"原地展开并刷新列表"——它的弹层由浏览器维护，
             innerHTML 一变就收、disabled 一设就收，这是浏览器行为，改不掉。
             新选择器见 buildSessionPicker()。 */
          const submit = appendFormActions(wrap, at, handoff ? '下一步：交接' : '下一步：认领')
          const picker = buildSessionPicker({
            label: handoff ? '继任会话' : '认领会话',
            loadAll: () => loadSessionChoices('sessions', { ...context, scope: 'all' }),
            /* 提交态与"真实选中的值"同源：没选就是禁用，选了才放行；
               刷新期间也禁用，但**弹层保持展开**，不会因此收起。 */
            onSubmitStateChange: (blocked) => { submit.disabled = blocked },
          })
          const status = el('p', 'dbhm-form-sub')
          status.setAttribute('role', 'status')
          /* 初始候选：当前工作区里的会话 + 末尾一条"列出全部" */
          picker.refresh(choices.groups, { expanded: false })
          wrap.insertBefore(picker.node, submit.parentElement)
          if (!(choices.groups || []).some((g) => (g.sessions || []).length)) {
            status.textContent = '当前工作区没有可选会话。'
          }
          wrap.insertBefore(status, submit.parentElement)
          submit.disabled = true
          return wrap
        }

        let workspace = null
        if (choices.workspaces?.length) {
          workspace = appendFormField(wrap, 'workspaceId', '工作区', { select: true })
          appendFormOption(workspace, '', choices.canCreate === false ? '选择工作区' : (choices.workspaceLabel || '使用当前工作目录'))
          for (const row of choices.workspaces) {
            if (row.id !== choices.workspaceId) appendFormOption(workspace, row.id, row.label)
          }
        }

        const model = appendFormField(wrap, 'model', '新建会话的模型', { select: true })
        const defaultModel = choices.defaultModel
        appendFormOption(model, '', defaultModel ? `默认 · ${defaultModel.provider} / ${defaultModel.model}` : '使用默认模型')
        const models = new Map()
        for (const provider of choices.modelGroups || []) {
          const group = document.createElement('optgroup')
          group.label = provider.name || provider.id
          for (const row of provider.models || []) {
            const value = JSON.stringify([provider.id, row.id])
            models.set(value, row)
            appendFormOption(group, value, row.name || row.id)
          }
          if (group.children.length) model.append(group)
        }
        const effort = appendFormField(wrap, 'reasoningEffort', '模型思考强度', { placeholder: '使用模型默认值' })
        const effortSuggestions = document.createElement('datalist')
        effortSuggestions.id = 'dsh-new-post-session-efforts'
        effort.setAttribute('list', effortSuggestions.id)
        wrap.append(effortSuggestions)
        const showEffort = () => {
          const choice = model.value ? models.get(model.value) : models.get(JSON.stringify([defaultModel?.provider, defaultModel?.model]))
          effort.value = ''
          effort.parentElement.hidden = !choice?.reasoning && !choice?.reasoningEfforts?.length
          effortSuggestions.replaceChildren()
          for (const value of choice?.reasoningEfforts || []) appendFormOption(effortSuggestions, value, value)
        }
        model.addEventListener('change', showEffort)
        showEffort()

        const preset = appendFormField(wrap, 'agentPreset', 'Agent 预设', { select: true })
        appendFormOption(preset, '', '使用宿主默认预设')
        for (const row of choices.presets || []) appendFormOption(preset, row.id, row.name || row.id)
        const permission = appendFormField(wrap, 'permissionPreset', '沙箱权限', { select: true })
        appendFormOption(permission, '', '使用默认权限')
        for (const row of choices.permissions || []) appendFormOption(permission, row.id, row.name || row.id)
        const danger = el('label', 'dbhm-ack')
        const ack = document.createElement('input')
        ack.type = 'checkbox'
        ack.dataset.field = 'confirmDanger'
        danger.append(ack, el('span', '', '确认授予新会话完整访问权限'))
        danger.hidden = true
        wrap.append(danger)
        permission.addEventListener('change', () => {
          danger.hidden = !needsPermissionConfirmation(choices, permission.value)
          ack.checked = false
        })

        const prompt = appendFormField(wrap, 'firstPrompt', '上岗后的第一条提示词', { rows: 5 })
        prompt.maxLength = 12000
        prompt.value = choices.firstPrompt || ''
        wrap.append(el('p', 'dbhm-form-sub', handoff
          ? '交接建议来自现有岗位材料。你可以先修改，新会话正式接任后会收到这段文字。'
          : '发送前可以修改提示词。新会话认领岗位后会收到这条消息。'))
        if (handoff) wrap.append(el('p', 'dbhm-form-sub', POSTLOG_CONFIRMATION_NOTE))
        const submit = appendFormActions(wrap, at, handoff ? '创建并交接' : '创建并认领')
        if (choices.canCreate === false) {
          submit.disabled = true
          if (workspace) workspace.addEventListener('change', () => { submit.disabled = !workspace.value })
          else wrap.append(el('p', 'dbhm-form-sub', choices.text || '找不到新会话的工作区。请从所在工作区的快捷菜单办理。'))
        }
        return wrap
      }

      function buildFormRow(row, at) {
        const spec = (row && row.form) || {}
        if (spec.type === 'session-select' || spec.type === 'session-create') return buildSessionRow(row, at)
        const newProject = spec.createProject === true
        const wrap = el('div', 'dbhm-form')
        wrap.dataset.index = String(at)

        const head = el('p', 'dbhm-form-title', String(row.label || '填写岗位内容'))
        const sub = el('p', 'dbhm-form-sub', newProject ? '主岗与项目同名。创建后可让会话认领。' : '可以先写岗位信息，也可以请项目主会话起草。')
        wrap.append(head, sub)

        const addField = (field, label, placeholder, rows) => appendFormField(wrap, field, label, { placeholder, rows })
        let postName = null
        if (newProject) addField('name', '项目名称', '主岗与项目使用这个名称').value = spec.project || ''
        else if (!spec.postKey) postName = addField('name', '岗位名称', '输入岗位名')
        addField('note', '岗位职责', '这个岗持续负责的范围（可以留空，以后用 /duty 补）', 3)
        if (newProject) {
          addField('projectGoal', '项目共同目标', '项目要完成什么', 3)
        } else {
          const goalBox = el('div', 'dbhm-form-goal')
          goalBox.append(el('span', 'dbhm-form-label', '项目共同目标（只读）'))
          const goalState = spec.goalState || 'unavailable'
          const goalText = goalState === 'present'
            ? String(spec.goal || '')
            : goalState === 'empty'
              ? '项目共同目标暂无内容，可在岗位详情补填。'
              : `读不到项目材料（${spec.goalReason || 'unknown'}）。`
          goalBox.append(el('pre', 'dbhm-form-goal-text', goalText))
          wrap.append(goalBox)
        }
        addField('longTerm', '本岗长期目标', '要长期维持的结果（可以留空）', 3)
        addField('shortTasks', '短期任务', '近期要办的事，一行一条（可以留空）', 3)

        if (newProject) {
          addField('brief', '给接任主会话的填写要求（可选）', '写下需求，主会话接任后按它补齐留空的内容。', 3)
        } else {
          const brief = addField('brief', '请主会话起草（可选）', '用一句话说明这个岗位负责什么')
          brief.maxLength = 1000
          const request = el('div', 'dbhm-form-request')
          const send = el('button', 'dbhm-btn', '发送起草请求')
          send.type = 'button'
          send.dataset.act = 'draft-post'
          send.dataset.index = String(at)
          const status = el('p', 'dbhm-form-sub', '主会话会在自己的聊天里回复。审核后可填入上面的字段再开岗。')
          status.setAttribute('role', 'status')
          const allowDraft = () => {
            if (send.dataset.sent) {
              send.disabled = false
              delete send.dataset.sent
            }
          }
          brief.addEventListener('input', allowDraft)
          postName?.addEventListener('input', allowDraft)
          request.append(send, status)
          wrap.append(request)
        }
        appendFormActions(wrap, at, newProject ? '创建项目' : '开这个空岗')
        return wrap
      }

      /* 执行结果 → 主体里的可滚动文本区（2026-11-11 用户：结果不方便查看，开个文本框）。
         footer 那行 `.dbhm-status` 只留一句摘要，完整回执进这里；保留换行、等宽、可选中复制。 */
      function showResult(text, kind) {
        const body = String(text == null ? '' : text).replace(/\r\n/g, '\n')
        resultEl.hidden = false
        resultEl.dataset.kind = kind
        resultEl.textContent = ''
        const title = { err: '执行失败', pending: '回执待核对' }
        resultEl.append(el('div', 'dbhm-result-head', title[kind] || '执行结果'))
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
        if (state.retry) {
          const retry = el('button', 'dbhm-btn', state.retry.checkOnly ? '核对回执' : '重试提交')
          retry.type = 'button'
          retry.dataset.act = 'retry-operation'
          actions.append(retry)
        }
        actions.append(back, closeBtn)
        resultEl.append(pre, actions)
        listEl.hidden = true
        confirmEl.hidden = true
        searchEl.disabled = true
        back.focus({ preventScroll: true })
      }

      function renderConfirm(option) {
        const confirmation = option.confirmation || {}
        state.pending = option
        state.acknowledged = false
        state.confirmation = confirmation
        listEl.hidden = true
        confirmEl.hidden = false
        searchEl.disabled = true
        confirmEl.textContent = ''

        confirmEl.append(el('p', 'dbhm-confirm-title', confirmation.title || `执行 /${state.command}？`))
        if (confirmation.description) {
          confirmEl.append(el('p', 'dbhm-confirm-desc', confirmation.description))
        }
        if (/^\/(?:handoff|exit)(?:\s|$)/.test(option.line || '')) {
          confirmEl.append(el('p', 'dbhm-confirm-desc', POSTLOG_CONFIRMATION_NOTE))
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

      async function runOption(option, checkOnly = false) {
        const id = option && option.id != null ? String(option.id) : ''
        const trace = card.dataset.trace || '-'
        const seq = state.seq
        if (!option?.line || state.submitting) return
        state.submitting = true
        state.retry = null
        state.confirmation = null
        state.pending = null
        confirmEl.hidden = true
        searchEl.disabled = true
        resultEl.hidden = true
        listEl.hidden = true
        setStatus(checkOnly ? '正在核对回执…' : '正在执行…', 'busy')
        log(`[入口] trace=${trace} 执行 /${state.command} input=${id} key=${state.key || '-'}`)
        try {
          const outcome = await opts.execute(state.sessionId, option.line, checkOnly, option.ownerAction)
          if (!state.open || state.seq !== seq) return
          state.submitting = false
          if (outcome.pending || outcome.retryable) state.retry = { option, checkOnly: Boolean(outcome.pending) }
          if (outcome && outcome.ok === false) {
            const why = String((outcome && outcome.text) || '后端没有给出原因')
            setStatus(`执行失败：${why.replace(/\s+/g, ' ').slice(0, 80)}`, 'err')
            showResult(why, 'err')
            log(`[异常] trace=${trace} 执行失败 /${state.command}：${why}`)
            return
          }
          if (outcome.pending) {
            setStatus('回执待核对', 'info')
            showResult(outcome.text, 'pending')
            return
          }
          state.receipt = outcome.text || '已执行'
          /* 完整回执在结果区，footer 只留一句「已执行」——
             以前这里塞前 120 字摘要，长回执会把 footer 撑成两行、还右对齐挤在一起，
             正是用户说的"结果不方便查看"。摘要短到一眼能扫过就够。 */
          setStatus('已执行', 'ok')
          showResult(state.receipt, 'ok')
          log(`[结果] trace=${trace} 执行成功 /${state.command} input=${id}`)
        } catch (error) {
          if (!state.open || state.seq !== seq) return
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
          if (state.path.length) openStep(state.path.slice(0, -1))
          else open('', state.sessionId, '')
          return
        }
        if (act === 'form-back') {
          if (state.path.length) openStep(state.path.slice(0, -1))
          else if (state.fromRoot) open('', state.sessionId, '')
          else close()
          return
        }
        /* 结果区里的「返回上一屏」：回到产生这个结果的那一屏（同一个 path），
           否则执行完就只能关掉重开，等于把用户赶出去。 */
        if (act === 'result-back') {
          if (resultEl.dataset.kind === 'err' && listEl.querySelector('.dbhm-form')) {
            resultEl.hidden = true
            listEl.hidden = false
            listEl.querySelector('.dbhm-form-input')?.focus({ preventScroll: true })
            return
          }
          openStep(state.path)
          return
        }
        if (act === 'retry-operation') {
          if (state.retry) void runOption(state.retry.option, state.retry.checkOnly)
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
          openStep(next)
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
        if (act === 'form-submit' || act === 'draft-post') {
          const index = Number(button.dataset.index)
          const rows = filtered()
          const option = rows[Number.isFinite(index) ? index : -1]
          const form = button.closest('.dbhm-form')
          if (!option || !form) return
          const valueOf = (field) => {
            const node = form.querySelector(`[data-act="form-field"][data-field="${field}"]`)
            return node ? String(node.value == null ? '' : node.value) : ''
          }
          const spec = option.form || {}
          if (spec.type === 'session-select' || spec.type === 'session-create') {
            const { action, post, context, choices } = spec
            const base = { postId: post.postId, revision: post.revision }
            if (context.sessionId) base.sessionId = context.sessionId
            const suffix = ` --expected-revision ${post.revision}`
            if (spec.type === 'session-select') {
              const targetSessionId = valueOf('targetSessionId')
              if (!/^session-[a-z0-9-]+$/i.test(targetSessionId) || targetSessionId === post.sessionId) {
                setStatus('请选择一条可用的 DSH 会话。', 'err')
                return
              }
              const label = `${action === 'handoff' ? '交接' : '认领'} ${post.key || post.postId}`
              /* 2026-11-28（返修项1）：选择器已从原生 select 换成自绘浮层，
                 标题要从**选中项**读（data-id 对应的 .dbhm-pick-nm），不能再看 select。 */
              const picked = form.querySelector(`.dbhm-pick-opt[aria-selected="true"] .dbhm-pick-nm`)
              const title = picked?.textContent || shortId(targetSessionId)
              renderConfirm({
                label,
                line: `/${action} ${post.postId} --to ${targetSessionId}${suffix}`,
                ownerAction: spec.own ? undefined : { action, ...base, targetSessionId },
                confirmation: { title: label, description: `目标会话 ${title}` },
              })
              return
            }
            const firstPrompt = valueOf('firstPrompt')
            if (!firstPrompt.trim()) {
              setStatus('请填写上岗后的第一条提示词。', 'err')
              return
            }
            const modelValue = valueOf('model')
            const reasoningEffort = valueOf('reasoningEffort').trim()
            const [provider, model] = modelValue ? JSON.parse(modelValue) : [choices.defaultModel?.provider, choices.defaultModel?.model]
            const agentPreset = valueOf('agentPreset')
            const permissionPreset = valueOf('permissionPreset')
            const workspaceId = valueOf('workspaceId')
            const confirmDanger = form.querySelector('[data-field="confirmDanger"]')?.checked === true
            if (needsPermissionConfirmation(choices, permissionPreset) && !confirmDanger) {
              setStatus('请确认完整访问权限，或选择其他沙箱权限。', 'err')
              return
            }
            const ownerAction = { action: action + '-new', ...base, firstPrompt }
            if (modelValue || (reasoningEffort && provider && model)) {
              ownerAction.model = { provider, model, ...(reasoningEffort ? { reasoningEffort } : {}) }
            }
            if (agentPreset) ownerAction.agentPreset = agentPreset
            if (permissionPreset) ownerAction.permissionPreset = permissionPreset
            if (workspaceId) ownerAction.workspaceId = workspaceId
            if (confirmDanger) ownerAction.confirmDanger = true
            void runOption({ label: option.label, line: `/${action} ${post.postId} --to new${suffix}`, ownerAction })
            return
          }
          const fields = { note: valueOf('note'), longTerm: valueOf('longTerm'), shortTasks: valueOf('shortTasks') }
          if (spec.createProject) {
            const name = valueOf('name').trim()
            if (!name) {
              setStatus('请输入项目名称。', 'err')
              return
            }
            const pending = {
              label: `新建项目 ${name}`, line: '/project create',
              ownerAction: { action: 'create-project', name, ...fields, projectGoal: valueOf('projectGoal'), brief: valueOf('brief') },
            }
            state.pending = pending
            void runOption(pending)
            return
          }
          const postKey = spec.postKey || `${spec.project}:${valueOf('name').trim()}`
          if (!validPostKey(postKey)) {
            setStatus('岗位键不合法，请返回重填。', 'err')
            return
          }
          if (act === 'draft-post') {
            const brief = valueOf('brief').trim()
            if (!brief) {
              setStatus('请用一句话说明岗位负责什么。', 'err')
              return
            }
            const status = button.parentElement.querySelector('[role="status"]')
            const submit = form.querySelector('[data-act="form-submit"]')
            const request = { action: 'draft-post', postKey, brief }
            button.disabled = true
            submit.disabled = true
            status.textContent = '正在发送起草请求…'
            void opts.execute(state.sessionId, `/post draft ${postKey}`, false, request).then((outcome) => {
              if (!form.isConnected) return
              submit.disabled = false
              const sameDraft = valueOf('brief').trim() === brief &&
                (spec.postKey || `${spec.project}:${valueOf('name').trim()}`) === postKey
              button.disabled = outcome.ok === true && sameDraft
              if (button.disabled) button.dataset.sent = '1'
              status.textContent = outcome.ok
                ? outcome.text || '起草请求已送出。请在主会话的聊天中查看草稿。'
                : outcome.text || '暂时无法联系项目主会话。'
            }).catch(() => {
              if (!form.isConnected) return
              submit.disabled = false
              button.disabled = false
              status.textContent = '暂未收到回执。可重试发送起草请求。'
            })
            return
          }
          const pending = {
            label: `开空岗 ${postKey}`,
            line: `/post ${postKey}`,
            ownerAction: { action: 'post', postKey, ...fields },
            confirmation: null,
          }
          state.pending = pending
          log(`[分支] trace=${card.dataset.trace || '-'} /post 提交表单（职责 ${fields.note.length} 字 / 长期 ${fields.longTerm.length} 字 / 短期 ${fields.shortTasks.length} 字）`)
          void runOption(pending)
          return
        }
        if (act === 'cancel-confirm') {
          state.confirmation = null
          state.pending = null
          confirmEl.hidden = true
          listEl.hidden = false
          searchEl.disabled = searchEl.parentElement.hidden
          const focus = searchEl.disabled ? listEl.querySelector('.dbhm-form-input') : searchEl
          focus?.focus({ preventScroll: true })
          return
        }
        if (act === 'confirm') {
          const option = state.pending
          if (!option || state.submitting) return
          void runOption(option)
          return
        }
        if (act === 'pick') {
          const index = Number(button.dataset.index)
          const rows = filtered()
          const option = rows[Number.isFinite(index) ? index : state.active]
          if (!option || state.submitting) return
          /* v1.1：一级目录里的行是**"进下一级"**，不是执行。
             `enter:true` 由后端给（它知道这行是命令入口还是真动作），前端不猜。 */
          if (option.enter === true && option.id) {
            /* 2026-11-11：二级里也能有「进下一层」，这时 `id` 不是命令名，而是**同一命令的
               下一屏标记**——后端会带 `path` 字段过来。
               2026-11-12：交接改走面板后已没有命令用它；这段是协议的前端一半，保留。 */
            if (Array.isArray(option.path)) {
              log(`[分支] trace=${card.dataset.trace || '-'} /${state.command} 进入下一层 path=${option.path.join(',')}`)
              openStep(option.path)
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
            listEl.hidden = false
            searchEl.disabled = searchEl.parentElement.hidden
            const focus = searchEl.disabled ? listEl.querySelector('.dbhm-form-input') : searchEl
            focus?.focus({ preventScroll: true })
            return
          }
          /* v1.3（2026-11-11 用户拍板）：从一级目录进来的二级，Esc **退一层回一级**，
             退到底才关整个菜单。用户的心智模型是"下拉选项"，Esc 的直觉是「返回上一级」；
             原来在这里直接 close()，人还没选完就得从头重开。 */
          if (state.path.length) {
            openStep(state.path.slice(0, -1))
            return
          }
          if (state.fromRoot) {
            open('', state.sessionId, '')
            return
          }
          close()
          return
        }
        if (state.confirmation) {
          if (event.key === 'Enter' && !state.submitting && !event.target?.matches('button, input')) {
            const confirm = confirmEl.querySelector('[data-act="confirm"]')
            if (confirm && !confirm.disabled) {
              event.preventDefault()
              void runOption(state.pending)
            }
          }
          return
        }
        /* 表单里的多行输入框：**不许**被菜单的上下/回车劫持（否则在职责里按回车会去点行）。
           Esc 仍然有效（上面已处理），空行与换行都归用户。 */
        if (event.target?.closest?.('.dbhm-form-field') || event.target?.matches?.('textarea, .dbhm-form-input')) return
        if (listEl.hidden || (event.target?.matches('.dbhm-input') && event.key !== 'Enter')) return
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
        if (event.key === 'Enter') {
          const focus = event.target
          if (focus?.matches('button, input[type="checkbox"]')) return
          if (focus?.matches('.dbhm-input')) {
            event.preventDefault()
            focus.closest('.dbhm-input-row')?.querySelector('[data-act="input-submit"]')?.click()
            return
          }
          const current = listEl.querySelector('[data-act="pick"][data-index="' + state.active + '"]')
          if (!listEl.hidden && current && !state.submitting) {
            event.preventDefault()
            current.click()
          }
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
        followsSelectedSession: () => !state.target?.overview || state.command === 'context',
      }
    }

    let react = null
    try {
      // 宿主模块表提供 React（与 dsh-pet / 旧版一致）。
      react = require('react')
    } catch (error) {
      console.warn('[dsh-post-owner] React 不可用 ⇒ 侧栏与输入栏入口都不挂（命令面照常可用）', error)
    }

    function shortId(id) {
      const text = String(id || '').replace(/^session-/, '')
      return text ? `${text.slice(0, 8)}…` : '—'
    }

    return {
      inject: [],
      apply(ctx) {
        /* 本插件挂在渲染层，窗口状态只有两样：最近一次看见的会话、以及挂着的 iframe。 */
        const view = {
          sessionId: '',
          frames: new Set(),
        }
        let closeCommandMenu
        let openPostAction
        const pendingActions = new Map()
        let nativeStatus = null

        function nativeApprovals() {
          const approvals = []
          for (const [sessionId, status] of nativeStatus?.getSnapshot?.() || []) {
            const request = status.pendingInteraction
            if (!request || !['approval', 'question', 'plan-review'].includes(request.kind)) continue
            approvals.push({
              key: request.key, sessionId, kind: request.kind, callId: request.callId,
              summary: request.kind === 'approval' ? request.displayReason?.zh || request.reason || request.toolName
                : request.questions?.[0]?.question,
            })
          }
          return approvals
        }

        function openNativeApproval(request) {
          const current = nativeApprovals().find((candidate) => candidate.sessionId === request?.sessionId &&
            candidate.key === request.key && candidate.callId === request.callId)
          return current ? openSession(current.sessionId)
            : Promise.resolve({ ok: false, text: '该会话的原生审批已结束，请返回审批列表。' })
        }

        ctx.inject(['uiSession'], (approvalCtx) => {
          const status = approvalCtx.get('uiSession')?.sessionStatus
          if (!status?.subscribe) return
          nativeStatus = status
          function notifyApprovals() {
            for (const frame of view.frames) {
              try { frame.dispatchEvent(new frame.Event('dsh-native-approvals-changed')) } catch {}
            }
          }
          const unsubscribe = status.subscribe(notifyApprovals)
          notifyApprovals()
          return () => {
            unsubscribe()
            if (nativeStatus === status) nativeStatus = null
            notifyApprovals()
          }
        })

        function rememberSession(sessionId) {
          const next = String(sessionId || '')
          if (!next || next === view.sessionId) return
          view.sessionId = next
          closeCommandMenu?.()
          for (const frame of view.frames) {
            try {
              frame.postMessage({ source: SOURCE_HOST, type: 'session', sessionId: next }, '*')
            } catch {
              /* 帧还没就绪就算了：它下一次加载会带上 ?sessionId= */
            }
          }
        }

        /** 岗位台的地址：带上当前会话，页面第一屏就能算出「我的任职」。 */
        function deskSrc(sessionId) {
          const sid = String(sessionId || view.sessionId || '')
          const origin = typeof location !== 'undefined' && location.origin ? location.origin : ''
          return `${origin}${DESK_URL}${sid ? `?sessionId=${encodeURIComponent(sid)}` : ''}`
        }

        /* 两个挂载点（浮动面板 / 整页）用的是同一个 iframe 组件，所以它必须定义在
           **两个 inject 回调之外**——以前定义在第一个回调里，整页那边渲染时拿不到它，
           结果是主面板一片空白（2026-11-17 真机第一次点就抓到）。

           宿主 → 页面的通道有两层：
             ① 同源直连（首选）：页面加载完就把 `__dshPostDeskHost` 挂到它的 window 上，
                页面直接**调函数**。同源文档之间不需要消息中转，少一层竞态。
             ② `postMessage`（退路）：页面拿不到直连对象时才发消息。
           为什么要有②：页面也可能被单独打开/被别的壳嵌进去，那种情况下①不存在。 */
        function DeskFrame(props) {
          const frameRef = react.useRef(null)
          const attach = (win) => {
            if (!win) return
            try {
              win.__dshPostDeskHost = {
                ...(!props.hub && { execCommand: (sessionId, line) => runCommand(sessionId, line) }),
                ...(props.hub && {
                  nativeApprovals,
                  openNativeApproval,
                  openPostAction: (request, trigger) => openPostAction?.(request, trigger)
                    || { ok: false, text: '操作窗口还未就绪，请稍后再试。' },
                }),
                execPrompt: (sessionId, text) => {
                  if (props.hub && (!view.sessionId || sessionId !== view.sessionId)) {
                    return { ok: false, text: '当前宿主会话已变，请确认执行会话后再提交' }
                  }
                  return runPrompt(sessionId, text)
                },
                openSession: (sessionId) => openSession(sessionId),
                currentSession: () => view.sessionId,
              }
              if (props.hub && typeof win.Event === 'function') win.dispatchEvent(new win.Event('dsh-native-approvals-changed'))
            } catch (error) {
              console.warn('[dsh-post-owner] 岗位台直连通道挂不上（退 postMessage）：', error)
            }
          }
          react.useEffect(() => {
            const node = frameRef.current
            if (node && node.contentWindow) {
              view.frames.add(node.contentWindow)
              attach(node.contentWindow)
            }
            return () => {
              if (node && node.contentWindow) view.frames.delete(node.contentWindow)
            }
          }, [props.src])
          return react.createElement('iframe', {
            ref: frameRef,
            src: props.src,
            title: props.title || '岗位台',
            onLoad: (event) => {
              const win = event && event.currentTarget ? event.currentTarget.contentWindow : null
              if (win) {
                view.frames.add(win)
                attach(win)
              }
            },
            style: { width: '100%', height: '100%', border: '0', display: 'block', background: '#0f1113' },
          })
        }

        /* ── 会话执行面 ───────────────────────────────────────────────── */
        /**
         * 把一条命令送进指定会话。
         *
         * 用 `sessions.retain()` 拿到那条会话的绑定再 `session.command(line)`：命令在**那条会话**
         * 里执行，宿主注入的调用主体就是它，权限判定与原语复核与手打完全一致。
         * 返回 `{ok, text}` 只表示"命令有没有被会话接收"；**业务结果看那条会话的回执与账本**。
         */
        async function runCommand(sessionId, line, request = null) {
          const sid = String(sessionId || '').trim()
          const text = String(line || '').trim()
          if (!sid) return { ok: false, text: '没有目标会话' }
          if (!text) return { ok: false, text: '空命令' }
          const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : null
          if (!sessions || typeof sessions.retain !== 'function') {
            return { ok: false, retryable: request != null, text: '宿主的会话服务暂不可用。' }
          }
          let reference = null
          let timer
          try {
            reference = sessions.retain(sid, { source: 'gateway' })
            const binding = await reference.ready
            const source = binding.eventSource
            if (request?.afterSeq != null) return await commandReceipt(source, text, request.afterSeq)
            if (request) {
              request.afterSeq = eventEntries(source).reduce((latest, event) =>
                Number.isSafeInteger(event?.seq) ? Math.max(latest, event.seq) : latest, 0)
            }
            const submission = binding.session.command(text)
            const result = request ? await Promise.race([
              submission,
              new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('提交等待超时')), 12000)
              }),
            ]) : await submission
            if (result && result.ok === true) {
              if (request) {
                if (result.value?.matched !== true) return { ok: false, text: '宿主没有匹配到命令' }
                return await commandReceipt(source, text, request.afterSeq)
              }
              return { ok: true, text: `accepted matched=${result.value && result.value.matched}` }
            }
            const failure = (result && result.error) || {}
            return { ok: false, text: `宿主拒绝：${failure.code || 'unknown'} ${failure.message || ''}`.trim() }
          } catch (error) {
            if (request?.afterSeq != null) {
              return { ok: true, pending: true, text: '提交结果待核对。请查看原操作的业务回执。' }
            }
            return { ok: false, retryable: request != null, text: `没能打开会话 ${shortId(sid)}：${(error && error.message) || String(error)}` }
          } finally {
            clearTimeout(timer)
            try {
              if (reference && typeof reference.release === 'function') reference.release()
            } catch {
              /* release 失败不影响结论 */
            }
          }
        }

        async function runOwnerPostAction(action, operationId) {
          const uncertain = { ok: false, retryable: true, text: '暂时未收到操作回执。可用同一操作号重试核对。' }
          try {
            const response = await fetch(`${HUB_URL}/manage`, {
              method: 'POST', credentials: 'same-origin', cache: 'no-store',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ ...action, operationId }),
            })
            if (response.status === 401 || response.status === 403) {
              const body = await response.json().catch(() => null)
              return { ok: false, text: body?.error || '宿主未授权此岗位管理操作。' }
            }
            const body = await response.json()
            if (typeof body?.ok !== 'boolean') return uncertain
            return { ok: body.ok && response.ok, retryable: body.retryable === true, text: body.text || body.error || '' }
          } catch {
            return uncertain
          }
        }

        async function executePostAction(sessionId, line, checkOnly, ownerAction) {
          if (!ownerAction && (!sessionId || view.sessionId !== sessionId)) {
            return { ok: false, text: '请在 DSH 打开用于执行此操作的会话，再重新办理。' }
          }
          const key = JSON.stringify([ownerAction || sessionId, line])
          let request = pendingActions.get(key)
          if (!request) {
            if (checkOnly) return { ok: false, text: '请在执行会话核对原操作回执。' }
            const writesPost = /^\/(?:claim|post|handoff|exit|terminate)\s/.test(line)
            const operationId = writesPost || ownerAction
              ? (ownerAction ? 'ui-owner-' : 'ui-') + (globalThis.crypto?.randomUUID?.() || Date.now().toString(36) + '-' + Math.random().toString(36).slice(2))
              : ''
            request = {
              line: operationId ? `${line} --operation-id ${operationId}` : line,
              operationId,
              afterSeq: null,
              running: null,
            }
            pendingActions.set(key, request)
          }
          if (request.running) return request.running
          const run = ownerAction ? runOwnerPostAction(ownerAction, request.operationId) : runCommand(sessionId, request.line, request)
          request.running = run.then((outcome) => {
            if (!outcome.pending && !outcome.retryable) {
              pendingActions.delete(key)
              for (const frame of view.frames) {
                try { frame.postMessage({ source: SOURCE_HOST, type: 'refresh-posts' }, location.origin) } catch {}
              }
            }
            return request.operationId ? {
              ...outcome, text: `${outcome.text || ''}\n操作号 ${request.operationId}`.trim(),
            } : outcome
          }).finally(() => { request.running = null })
          return request.running
        }

        /** 把一段自然语言指令交给指定会话（文件段的保存走这条：由会话重读摘要后再改）。 */
        async function runPrompt(sessionId, text) {
          const sid = String(sessionId || '').trim()
          const body = String(text || '').trim()
          if (!sid) return { ok: false, text: '没有目标会话' }
          if (!body) return { ok: false, text: '空指令' }
          const sessions = typeof ctx.get === 'function' ? ctx.get('sessions') : null
          if (!sessions || typeof sessions.retain !== 'function') {
            return { ok: false, text: 'sessions 服务不可用（渲染层拿不到会话）' }
          }
          let reference = null
          try {
            reference = sessions.retain(sid, { source: 'gateway' })
            const binding = await reference.ready
            const result = await binding.session.prompt([{ type: 'text', text: body }], 'queue')
            if (result && result.ok === true) return { ok: true, text: 'accepted' }
            const failure = (result && result.error) || {}
            return { ok: false, text: `宿主拒绝：${failure.code || 'unknown'} ${failure.message || ''}`.trim() }
          } catch (error) {
            return { ok: false, text: `没能打开会话 ${shortId(sid)}：${(error && error.message) || String(error)}` }
          } finally {
            try {
              if (reference && typeof reference.release === 'function') reference.release()
            } finally {
              /* nothing */
            }
          }
        }

        async function openSession(sessionId) {
          const workspace = typeof ctx.get === 'function' ? ctx.get('uiWorkspace') : null
          if (!workspace || typeof workspace.openSession !== 'function') {
            return { ok: false, text: 'uiWorkspace 不可用（切不了会话）' }
          }
          try {
            workspace.openSession(String(sessionId))
            return { ok: true, text: 'opened' }
          } catch (error) {
            return { ok: false, text: `切会话失败：${(error && error.message) || String(error)}` }
          }
        }

        /* ── 页面 → 宿主 的通道 ───────────────────────────────────────── */
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('message', (event) => {
            const data = event && event.data
            if (!data || data.source !== SOURCE_PAGE) return
            // 只认岗位台的帧：来源必须是本插件的 iframe（拿不到帧引用时退一步比 origin）。
            const fromOurFrame = [...view.frames].some((frame) => {
              try {
                return frame && event.source === frame
              } catch {
                return false
              }
            })
            const sameOrigin = event.origin === location.origin
            if (!fromOurFrame && !sameOrigin) return

            const reply = (payload) => {
              try {
                if (event.source && typeof event.source.postMessage === 'function') {
                  event.source.postMessage({ source: SOURCE_HOST, ...payload }, event.origin || '*')
                }
              } catch {
                /* 帧已经关了 */
              }
            }
            if (data.type === 'ping') {
              reply({ type: 'session', sessionId: view.sessionId })
              return
            }
            if (data.type === 'exec-command') {
              void runCommand(data.sessionId, data.line).then((res) => reply({ type: 'ack', reqId: data.reqId, ok: res.ok, text: res.text }))
              return
            }
            if (data.type === 'exec-prompt') {
              void runPrompt(data.sessionId, data.text).then((res) => reply({ type: 'ack', reqId: data.reqId, ok: res.ok, text: res.text }))
              return
            }
            if (data.type === 'open-session') {
              void openSession(data.sessionId).then((res) => reply({ type: 'ack', reqId: data.reqId, ok: res.ok, text: res.text }))
            }
          })
        }

        /* ── 旧工作台（hub 页面）的入口迁移 ──────────────────────────────
           2026-11-17：hub 页面里的按钮还在发旧协议的 `invoke-command`（它原来让客户端插件
           代跑 `/run` 的写命令）。那条链路依赖请求体里的 `actorKind`，1.0 已判定"请求体不是身份"，
           所以这里**一律拒绝，并指到新入口**——不执行、不假装成功。页面上"点了没反应"是最难查的
           故障；回一句"去岗位台的哪里"才是有用的。 */
        const MIGRATED_HINT = {
          '/handoff': '换任已迁到岗位台：岗位详情 → 可执行动作 → 换任（/handoff <岗位> --to <会话id|new>）',
          '/retire': '退役/退出已迁到岗位台：岗位详情 → 退出任职（/exit）；体系主岗的恢复走本机维护',
          '/release': '退出已迁到岗位台：岗位详情 → 退出任职（/exit）',
          '/claim': '认领已迁到岗位台：空岗 → 认领上岗（/claim <项目:岗位>）',
          '/post': '开岗已迁到岗位台：在岗位表底部按项目看空缺，或用会话命令 /post <项目:岗位>',
          '/newpost': '开岗已迁到岗位台：/post <项目:岗位>',
          '/unpost': '终结已迁到岗位台：空岗 → 终结空岗（/terminate）',
        }
        const HUB_SOURCE = 'dsh-domain-bridge-hub'
        const CLIENT_SOURCE = 'dsh-domain-bridge-client'
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
          window.addEventListener('message', (event) => {
            const data = event && event.data
            if (!data || data.source !== HUB_SOURCE || data.type !== 'invoke-command') return
            const name = String(data.cmd || '').split(/\s+/)[0]
            const hint =
              MIGRATED_HINT[name] ||
              '这个入口已迁到岗位台（输入栏左下角「岗位」/ 侧栏「岗位」）：' +
                '看我的任职 → 找到岗位 → 看详情 → 在那条会话里执行'
            try {
              if (event.source && typeof event.source.postMessage === 'function') {
                event.source.postMessage(
                  {
                    source: CLIENT_SOURCE,
                    type: 'invoke-result',
                    reqId: data.reqId,
                    ok: false,
                    text: `旧入口已停用：${hint}（本插件不会再代跑写命令）`,
                  },
                  event.origin && event.origin !== 'null' ? event.origin : '*',
                )
              }
            } catch {
              /* 帧已经关了 */
            }
          })
        }

        /* ── ① + ② 输入栏按钮 + 浮动面板 ──────────────────────────────── */
        ctx.inject(['slots'], (slotCtx) => {
          const slots = slotCtx.get('slots')
          if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
            console.warn('[dsh-post-owner] slots 不可用 ⇒ 不挂输入栏按钮与浮动面板')
            return
          }
          if (!react || typeof react.createElement !== 'function') return

          let trigger = null
          let triggerSession = ''
          const menu = createCommandMenu({
            optionsFor: menuOptions,
            execute: executePostAction,
            onClose: () => { if (view.sessionId === triggerSession) trigger?.focus() },
          })
          closeCommandMenu = () => { if (menu.followsSelectedSession()) menu.close() }
          openPostAction = (request, button) => {
            const sid = view.sessionId
            const { action, postId, revision, project, label } = request || {}
            if (!['', 'context', 'claim', 'handoff', 'exit', 'terminate', 'post', 'create-project'].includes(action)) {
              return { ok: false, text: '未知岗位操作。' }
            }
            const create = action === 'post' || action === 'create-project'
            if (action && !create && (!validPostKey(postId) || !Number.isSafeInteger(revision))) {
              return { ok: false, text: '缺少岗位版本，请刷新总览后再试。' }
            }
            const target = create ? { project, overview: true } : action ? { postId, revision, label, overview: true } : null
            trigger = button
            triggerSession = sid
            return menu.open(action, sid, postId, { target })
              ? { ok: true } : { ok: false, text: '操作窗口还未就绪，请稍后再试。' }
          }

          function PanelHost() {
            const root = react.useRef(null)
            react.useEffect(() => {
              menu.mount(root.current)
              return () => menu.destroy()
            }, [])
            return react.createElement('div', { ref: root })
          }

          function QuickIcon() {
            const stroke = { stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', fill: 'none' }
            return react.createElement(
              'svg',
              { width: 16, height: 16, viewBox: '0 0 16 16', 'aria-hidden': 'true' },
              react.createElement('rect', { x: 2.2, y: 2.4, width: 11.6, height: 11.2, rx: 2, ...stroke }),
              react.createElement('path', { d: 'M2.2 6.4h11.6', ...stroke }),
              react.createElement('path', { d: 'M6.4 6.6v6.8', ...stroke }),
            )
          }

          function QuickButton(props) {
            const sid = props && props.sessionId ? String(props.sessionId) : ''
            if (sid) rememberSession(sid)
            return react.createElement(
              'button',
              {
                type: 'button',
                'data-po-quick': '1',
                'aria-label': '体系快捷菜单',
                title: '体系快捷菜单：在当前会话中办理岗位操作',
                onClick: (event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  if (menu.isOpen()) menu.close()
                  else {
                    rememberSession(sid)
                    trigger = event.currentTarget
                    triggerSession = sid
                    menu.open('', sid, '')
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
            slotCtx.effect(
              () =>
                slots.inject('conversation.input.left', () =>
                  slots.register({ name: 'conversation.input.left', id: QUICK_ID, order: 6 }, QuickButton),
                ),
              'post-owner: composer desk button',
            )
            slotCtx.effect(
              () =>
                slots.inject('shell.overlay', () =>
                  slots.register({ name: 'shell.overlay', id: `${PANEL_ID}-overlay`, order: 1210 }, PanelHost),
                ),
              'post-owner: desk panel overlay',
            )
            console.log('[dsh-post-owner] 体系快捷菜单已挂载')
          } catch (error) {
            console.warn('[dsh-post-owner] 输入栏入口挂载失败：', error)
          }
        })

        /* ── ③ 侧栏入口 + 整页视图 ────────────────────────────────────── */
        ctx.inject(['slots'], (sideCtx) => {
          const slots = sideCtx.get('slots')
          if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
          if (!react || typeof react.createElement !== 'function') return

          function DeskIcon(props) {
            const edge = typeof props?.size === 'number' && props.size > 0 ? props.size : 16
            const stroke = { stroke: 'currentColor', strokeWidth: 1.2, fill: 'none' }
            return react.createElement(
              'svg',
              { width: edge, height: edge, viewBox: '0 0 16 16', 'aria-hidden': 'true' },
              react.createElement('rect', { x: 1.8, y: 2.4, width: 12.4, height: 11.2, rx: 2, ...stroke }),
              react.createElement('path', { d: 'M1.8 6.2h12.4', ...stroke }),
              react.createElement('rect', { x: 3.6, y: 8, width: 3.6, height: 3.6, rx: 0.8, ...stroke }),
            )
          }

          function DeskPage() {
            const [src, setSrc] = react.useState(() => deskSrc(view.sessionId))
            react.useEffect(() => {
              const fn = () => setSrc(deskSrc(view.sessionId))
              // 会话变了就重挂 iframe（页面自己也会收到 session 消息，重挂是为了冷启动时也对）
              const timer = setInterval(fn, 2000)
              return () => clearInterval(timer)
            }, [])
            return react.createElement(
              'div',
              { style: { position: 'relative', width: '100%', height: '100%', minHeight: '100vh' } },
              react.createElement(DeskFrame, { src }),
            )
          }

          function HubPage() {
            return react.createElement(
              'div',
              { style: { width: '100%', height: '100%', minHeight: 0, minWidth: 0 } },
              react.createElement(DeskFrame, { src: HUB_URL, hub: true, title: '体系总览' }),
            )
          }

          try {
            /* 2026-11-24：侧栏不再单列「岗位」入口。岗位的状态、材料、任职记录与按段保存
               都已经并入「体系总览」的岗位详情，留两个并列入口只会让人不知道该点哪个。
               这里**只撤入口**：`DeskPage` 那一页、`/desk` 地址、iframe 通信与受控保存后端全部保留
               （总览弹窗的保存就复用它那套 `desk_save_segment`），所以关掉的是"门牌"，不是"门"。 */
            sideCtx.effect(
              () => slots.inject('sidebar.panellist', () =>
                slots.register({ name: 'sidebar.panellist', id: HUB_PANEL_ID, order: 42, label: () => '体系总览' }, DeskIcon),
              ),
              'post-owner: overview entry',
            )
            sideCtx.effect(
              () => slots.inject('main', () => slots.register({ name: 'main', key: HUB_PANEL_ID }, HubPage)),
              'post-owner: overview page',
            )
            /* 岗位台整页仍注册在 `main` 里（key 不变），只是侧栏不再有指向它的图标——
               直接打开 `${PREFIX}/desk` 或用旧链接进来时照常可用。 */
            sideCtx.effect(
              () => slots.inject('main', () => slots.register({ name: 'main', key: PANEL_ID }, DeskPage)),
              'post-owner: desk page (kept for /desk compatibility)',
            )
            console.log('[dsh-post-owner] 侧栏「体系总览」入口已挂载（岗位台入口已并入总览详情，/desk 仍兼容）')
          } catch (error) {
            console.warn('[dsh-post-owner] 侧栏入口挂载失败：', error)
          }
        })
      },
    }
  },
})
