import fs from 'node:fs/promises'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const port = Number(process.argv[2] ?? 17894)
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Use a port between 1 and 65535.')

const space = fileURLToPath(new URL('../space/', import.meta.url))
const prefix = '/api/dsh-domain-bridge'
const view = `${prefix}/hub/view/`
const project = 'visual-demo'
const people = [
  ['main', '项目主岗', 'demo-session-main'],
  ['build', '前端开发', 'demo-session-build'],
  ['review', '联调验收', 'demo-session-review'],
].map(([key, name, sessionId]) => ({
  key: `${project}:${key}`, postId: `${project}:${key}`, name, sessionId, ownerSessionId: sessionId,
  layer: key === 'main' ? 'project' : 'domain', project, state: 'staffed', revision: 1,
  demoNodeId: key === 'main' ? 'demo-project' : `${project}:${key}`,
}))
const nodes = [
  { id: 'demo-system', type: 'system', name: '协作体系', verified: 'api', props: {} },
  { id: 'demo-project', type: 'project', name: project, verified: 'api', props: { project, adoption: 'adopted' } },
  ...people.map((post) => ({ id: post.postId, type: 'domain', verified: 'api', name: post.name, props: { ...post, domain: post.name } })),
  ...people.map((post) => ({ id: `session:${post.sessionId}`, type: 'domain-session', verified: 'api', name: post.sessionId,
    props: { key: post.key, project, sessionId: post.sessionId } })),
]
const edges = [
  { id: 'demo-project-edge', type: 'contains', from: 'demo-system', to: 'demo-project', verified: 'api' },
  ...people.flatMap((post) => [
    { id: `contains-${post.key}`, type: 'contains', from: 'demo-project', to: post.postId, verified: 'api' },
    { id: `holds-${post.key}`, type: 'holds', from: post.postId, to: `session:${post.sessionId}`, verified: 'api' },
  ]),
]
const scenario = [
  ['message', 0, 1, '请核对消息历史布局：最新记录从右下角出现，现有卡片向左腾位。第一行装满后，最左侧的卡片应进入上一行右端。请在调整窗口宽度后再次验证。'],
  ['event', 1, 2, '工作事件已更新，联调验收岗收到通知。'],
  ['message', 1, 0, '范围按钮和详情现在在标题栏右侧，设置会显示当前范围及其生效来源。'],
  ['draft', 2, 1, '这条草稿尚未投递。拉高面板后可阅读更长的正文，标签和审核状态仍保留。'],
  ['event', 2, 0, '亮色主题使用黑色事件线，暗色主题恢复白色。消息线继续使用黄色。'],
  ['message', 1, 2, '可以查看圆角选单和卡片提示了。'],
  ['event', 0, 1, '项目主岗已记录本次验收结论。'],
  ['message', 2, 1, '收到，下一步验证一级面板的滚轮方向和两条流的独立浏览状态。'],
  ['event', 1, 2, '按住上下分隔线向上拖动，协作空间和文件三维图会继续使用当前主题背景。'],
  ['message', 0, 2, '完成更多历史卡片的换行验证，同一记录在两个面板中按相同状态显示。'],
  ['event', 2, 1, '拓扑四层已统一为同尺寸矩形。层板随最拥挤层的节点范围一起调整。'],
  ['message', 2, 1, '收到，本轮联调完成。'],
]

function demoBrowser(data) {
  const isTopology = location.pathname.endsWith('/topology')
  const activePulses = []
  const beamLife = 650
  let redraw

  function drawBeam(context, points, color, elapsed, width, rise) {
    if (elapsed <= 0 || elapsed >= beamLife || points.length < 2) return
    const lengths = points.slice(1).map((point, index) => Math.hypot(point.x - points[index].x, point.y - points[index].y))
    let remaining = lengths.reduce((total, length) => total + length, 0) * Math.min(1, elapsed / rise)
    if (remaining < 1) return
    context.save()
    context.globalAlpha = Math.min(1, (beamLife - elapsed) / 360)
    context.strokeStyle = color
    context.lineWidth = width
    context.lineCap = 'butt'
    context.lineJoin = 'round'
    context.beginPath()
    context.moveTo(points[0].x, points[0].y)
    for (const [index, length] of lengths.entries()) {
      if (!length) continue
      const from = points[index], to = points[index + 1]
      const fraction = Math.min(1, remaining / length)
      context.lineTo(from.x + (to.x - from.x) * fraction, from.y + (to.y - from.y) * fraction)
      remaining -= length
      if (remaining <= 0) break
    }
    context.stroke()
    context.restore()
  }

  if (isTopology) {
    window.addEventListener('message', (event) => {
      if (event.origin !== location.origin || event.source !== parent || event.data?.type !== 'communication-demo-pulse') return
      if (event.data.clear) activePulses.length = 0
      else activePulses.push({ ...event.data, start: performance.now() })
      redraw?.()
    })

    window.drawCommunicationDemo = (context, positions, invalidate) => {
      redraw = invalidate
      const now = performance.now()
      for (let index = activePulses.length - 1; index >= 0; index--) {
        const { source, target, color, start } = activePulses[index]
        const elapsed = now - start
        if (elapsed >= beamLife) { activePulses.splice(index, 1); continue }
        const a = positions.get(source), b = positions.get(target)
        if (!a || !b) continue
        drawBeam(context, [a, b], color, elapsed, 2, 90)
      }
      if (activePulses.length) requestAnimationFrame(invalidate)
    }
    return
  }

  const messages = [], events = []
  const settings = new Map()
  const topologySettings = new Map()
  const hostFetch = window.fetch.bind(window)
  const api = '/api/dsh-domain-bridge/communication/v1/'
  const noControls = { paused: false, canPause: false, canResume: false, revision: 0 }
  const scope = { layer: 'project', project: data.project }
  let run = 0
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)')
  const statusBeams = []
  let statusCanvas, statusFrame = 0

  const result = (payload, status = 200) => Promise.resolve(new Response(JSON.stringify(payload), {
    status, headers: { 'Content-Type': 'application/json; charset=utf-8' },
  }))
  window.fetch = (input, init) => {
    const url = new URL(typeof input === 'string' || input instanceof URL ? input : input.url, location.href)
    if (url.origin !== location.origin || !url.pathname.startsWith(api)) return hostFetch(input, init)
    const [resource, id, subpath] = url.pathname.slice(api.length).split('/')
    const query = url.searchParams
    const method = init?.method ?? 'GET'
    if (resource === 'runtime') return result({ ok: true, topology: 'hybrid' })
    if (resource === 'activity') return result({ ok: true, entries: [], cursor: 'demo', hasMore: false })
    if (resource === 'settings' && id === 'topology') {
      const input = method === 'POST' ? JSON.parse(init.body) : Object.fromEntries(query)
      const key = input.level === 'global' ? 'global' : input.project
      if (method === 'POST') topologySettings.set(key, { mode: input.mode, revision: input.expectedRevision + 1 })
      const local = topologySettings.get(key)
      const global = topologySettings.get('global')?.mode
      return result({ ok: true, level: input.level, configuredMode: local?.mode ?? null, effectiveMode: local?.mode || global || 'hybrid',
        inheritedFrom: local?.mode ? input.level : global ? 'global' : 'deployment',
        allowedModes: ['star', 'hybrid', 'mesh'], canEdit: true, revision: local?.revision ?? 0 })
    }
    if (resource === 'messages' && id === 'send-confirmation') {
      const input = method === 'POST' ? JSON.parse(init.body) : Object.fromEntries(query)
      if (method === 'POST') {
        if (input.mode) settings.set(input.level, input.mode)
        else settings.delete(input.level)
      }
      const overrides = Object.fromEntries(settings)
      const local = overrides[input.level]
      return result({ ok: true, level: input.level, canManage: true, mode: local || overrides.global || 'automatic',
        inheritedFrom: local ? input.level : overrides.global ? 'global' : 'default', overrides })
    }
    if (method !== 'GET') return result({ ok: false, reason: 'demo-read-only' }, 405)
    if (resource === 'messages') {
      if (id) {
        const message = messages.find((record) => record.messageId === id)
        if (!message) return result({ ok: false, reason: 'message-not-found' }, 404)
        if (subpath === 'delivery') return result({ ok: true, ...message, timeline: [] })
        if (subpath === 'draft') return result({ ok: true, messageId: id, status: message.state,
          sender: message.from, target: message.to, text: message.text, review: {} })
        return result({ ok: true, message })
      }
      const pendingDrafts = messages.filter((record) => record.kind === 'draft').length
      const matching = messages.filter((record) => (!query.get('postId') || [record.from.postId, record.to.postId].includes(query.get('postId'))) &&
        (!query.get('sessionId') || [record.from.sessionId, record.to.sessionId].includes(query.get('sessionId'))) &&
        (!query.get('state') || record.state === query.get('state')) &&
        (!query.get('receipt') || (record.kind !== 'draft' && (record.state === 'acknowledged') === (query.get('receipt') === 'confirmed'))))
      return result({ ok: true, scope, messages: matching.slice(0, Number(query.get('limit') || 24)),
        totals: { messages: messages.length - pendingDrafts, pendingDrafts, total: messages.length }, nextCursor: null })
    }
    if (resource === 'events') {
      if (id) {
        const event = events.find((record) => record.eventId === id)
        if (!event) return result({ ok: false, reason: 'event-not-found' }, 404)
        if (subpath === 'relations') return result({ ok: true, scope, eventId: id })
        if (subpath === 'notifications') return result({ ok: true, scope, notifications: event.notifications, nextCursor: null })
        return result({ ok: true, scope, event })
      }
      const today = new Date()
      const date = [today.getFullYear(), today.getMonth() + 1, today.getDate()].map((part) => String(part).padStart(2, '0')).join('-')
      const daily = query.get('category') === 'post' || query.get('layer') === 'system' || query.get('date') !== date ? [] : events
      const matching = daily.filter((event) => (!query.get('eventType') || query.get('eventType') === event.eventType) &&
        (!query.get('postId') || event.source.postId === query.get('postId') || event.notificationSummary.hookPostIds.includes(query.get('postId'))) &&
        query.get('dispatched') !== 'false')
      return result({ ok: true, scope, events: matching.slice(0, Number(query.get('limit') || 12)),
        totals: { dateTotal: daily.length }, nextCursor: null })
    }
    return result({ ok: false, reason: 'not-found' }, 404)
  }

  function pulse(source, target, color) {
    document.getElementById('spaceFrame')?.contentWindow?.postMessage({ type: 'communication-demo-pulse', source, target, color }, location.origin)
  }

  function statusPath(source, target) {
    const slot = (id) => document.querySelector(`#cards [data-post-slot="${CSS.escape(id)}"]`)
    const from = slot(source), to = slot(target)
    const card = from?.closest('.card.open')
    if (!card || card !== to?.closest('.card.open')) return null
    const tree = card.querySelector('.tree')
    if (!tree) return null
    const trunk = getComputedStyle(tree, '::before')
    const rect = tree.getBoundingClientRect()
    const width = parseFloat(trunk.width)
    const x = rect.left + parseFloat(trunk.left) + width / 2
    const top = rect.top + parseFloat(trunk.top)
    function anchor(post) {
      const branch = post.closest('.tnode')
      if (!branch || !tree.contains(branch)) return { x, y: top }
      const bounds = branch.getBoundingClientRect()
      return { x: bounds.left, y: bounds.top + bounds.height / 2 }
    }
    const a = anchor(from), b = anchor(to)
    return { points: [a, { x, y: a.y }, { x, y: b.y }, b], width }
  }

  function clearStatusBeams() {
    statusBeams.length = 0
    if (statusFrame) cancelAnimationFrame(statusFrame)
    statusFrame = 0
    if (statusCanvas) statusCanvas.hidden = true
  }

  function drawStatusBeams(now) {
    statusFrame = 0
    for (let index = statusBeams.length - 1; index >= 0; index--) {
      if (now - statusBeams[index].start >= beamLife) statusBeams.splice(index, 1)
    }
    if (!statusBeams.length) { clearStatusBeams(); return }
    const bounds = document.querySelector('#paneLeft .pane-bd')?.getBoundingClientRect()
    if (bounds) {
      const left = Math.max(0, bounds.left), top = Math.max(0, bounds.top)
      const width = Math.max(0, Math.min(innerWidth, bounds.right) - left)
      const height = Math.max(0, Math.min(innerHeight, bounds.bottom) - top)
      statusCanvas.hidden = !width || !height
      if (!statusCanvas.hidden) {
        const ratio = devicePixelRatio || 1
        statusCanvas.style.left = `${left}px`
        statusCanvas.style.top = `${top}px`
        statusCanvas.style.width = `${width}px`
        statusCanvas.style.height = `${height}px`
        const nativeWidth = Math.round(width * ratio), nativeHeight = Math.round(height * ratio)
        if (statusCanvas.width !== nativeWidth) statusCanvas.width = nativeWidth
        if (statusCanvas.height !== nativeHeight) statusCanvas.height = nativeHeight
        const context = statusCanvas.getContext('2d')
        context.setTransform(ratio, 0, 0, ratio, -left * ratio, -top * ratio)
        context.clearRect(left, top, width, height)
        for (const beam of statusBeams) {
          const route = statusPath(beam.source, beam.target)
          if (route) drawBeam(context, route.points, beam.color, now - beam.start, route.width, 160)
        }
      }
    }
    statusFrame = requestAnimationFrame(drawStatusBeams)
  }

  function statusPulse(source, target, color) {
    if (!statusCanvas) {
      statusCanvas = document.createElement('canvas')
      statusCanvas.className = 'communication-demo-status-beams'
      statusCanvas.setAttribute('aria-hidden', 'true')
      document.body.append(statusCanvas)
    }
    statusBeams.push({ source, target, color, start: performance.now() })
    if (!statusFrame) statusFrame = requestAnimationFrame(drawStatusBeams)
  }

  function refresh() {
    window.dispatchEvent(new Event('communication-demo-step'))
  }

  function play(showHistory = false) {
    const option = document.querySelector(`#communication-scope-menu button[data-project="${CSS.escape(data.project)}"]`)
    if (!option) return
    option.click()
    document.getElementById('communication-scope').blur()
    const history = document.getElementById('communication-history')
    if (history.open) history.close()
    const projectCard = document.querySelector('#cards .card')
    if (projectCard && !projectCard.classList.contains('open')) projectCard.querySelector(':scope > .hd')?.click()
    const current = ++run
    messages.length = 0
    events.length = 0
    clearStatusBeams()
    document.getElementById('spaceFrame')?.contentWindow?.postMessage({ type: 'communication-demo-pulse', clear: true }, location.origin)
    refresh()
    if (showHistory) setTimeout(() => {
      if (current !== run) return
      document.getElementById('communication-history-open').click()
      history.querySelector('.post-details-close').blur()
    }, 120)
    for (const [index, [kind, from, to, text]] of data.scenario.entries()) {
      setTimeout(() => {
        if (current !== run) return
        const sender = data.people[from], receiver = data.people[to]
        const time = new Date().toISOString()
        const key = (current * 100 + index).toString(16).padStart(24, '0')
        if (kind === 'event') {
          events.unshift({ eventId: `evt_${key}`, eventType: 'task.progressed', source: { postId: sender.postId },
            scope, recordedAt: time, payload: { summary: text }, notificationSummary: { dispatched: true, hookPostIds: [receiver.postId] }, notifications: [
              { notificationId: `ntf_${key}`, targetPostId: receiver.postId, hookId: 'demo-hook', state: 'delivered' },
            ] })
        } else {
          messages.unshift({ messageId: `msg_${key}`, kind: kind === 'draft' ? 'draft' : 'message',
            from: { postId: sender.postId, sessionId: sender.sessionId }, to: { type: 'post', postId: receiver.postId, sessionId: receiver.sessionId },
            state: kind === 'draft' ? 'pending-confirmation' : index === data.scenario.length - 1 ? 'acknowledged' : 'accepted',
            scope, summary: text, text, tags: ['联调', '布局', '可访问性', '验收'],
            cardAt: time, createdAt: time, updatedAt: time, control: noControls })
        }
        refresh()
        if (kind !== 'draft' && !reducedMotion.matches) {
          const eventColor = getComputedStyle(document.documentElement).getPropertyValue('--event-push').trim()
          const color = kind === 'event' ? eventColor : '#f2bb53'
          pulse(sender.demoNodeId, receiver.demoNodeId, color)
          statusPulse(sender.postId, receiver.postId, color)
          if (kind === 'message' && index === data.scenario.length - 1) setTimeout(() => {
            if (current === run) pulse(receiver.demoNodeId, `session:${receiver.sessionId}`, '#f2bb53')
          }, 740)
        }
      }, 400 + index * 920)
    }
  }

  document.addEventListener('DOMContentLoaded', () => {
    const controls = document.createElement('div')
    controls.className = 'communication-demo-controls'
    const label = document.createElement('span')
    label.textContent = '动画演示 · 独立样本'
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'blk-all'
    button.textContent = '播放 / 重播'
    button.addEventListener('click', () => play())
    const history = button.cloneNode()
    history.textContent = '播放历史堆叠'
    history.addEventListener('click', () => play(true))
    controls.append(label, button, history)
    document.querySelector('.topbar').append(controls)
    const style = document.createElement('style')
    style.textContent = '.communication-demo-controls{display:flex;align-items:center;gap:6px;font-size:11px;color:var(--dim)} .communication-demo-controls button{margin:0}.communication-demo-status-beams{position:fixed;z-index:20;pointer-events:none}'
    document.head.append(style)
    const timer = setInterval(() => {
      if (!document.querySelector('#communication-scope-menu button[data-project="visual-demo"]')) return
      clearInterval(timer)
      setTimeout(() => { if (!run) play() }, 850)
    }, 150)
    setTimeout(() => clearInterval(timer), 10000)
  })
}

function replaceOnce(source, mark, replacement) {
  if (source.split(mark).length !== 2) throw new Error(`Could not attach demo at ${mark}`)
  return source.replace(mark, replacement)
}

const template = new Map([
  ['', ['hub.html', 'text/html']],
  ['topology', ['topology.html', 'text/html']],
  ['network', ['network.html', 'text/html']],
  ['communication.js', ['communication.js', 'text/javascript']],
  ['communication.css', ['communication.css', 'text/css']],
  ['v9-tokens.css', ['v9-tokens.css', 'text/css']],
])
const assets = new Map()
for (const [route, [file, mime]] of template) {
  let source = await fs.readFile(path.join(space, file), 'utf8')
  if (route === '' || route === 'topology') {
    source = source.replace(/<head>/i, '<head><script src="/communication-demo.js"></script>')
  }
  if (route === 'topology') {
    source = replaceOnce(source, '  drawEdges();',
      '  drawEdges();\n  window.drawCommunicationDemo?.(ctx, proj, markDirty);')
  }
  if (route === 'communication.js') {
    source = replaceOnce(source, '    return { setWorkspace };',
      "    window.addEventListener('communication-demo-step', () => { refreshRecent(); events.refreshRecent(); });\n    return { setWorkspace };")
  }
  assets.set(route === '' ? `${prefix}/hub` : view + route, [mime, source])
}
const json = (value) => ['application/json', JSON.stringify(value)]
const state = { ok: true, plugin: 'communication-visual-demo', projects: [{ name: project }], posts: people,
  sessions: people.map((post) => ({ id: post.sessionId, sessionId: post.sessionId, online: true })), history: [] }
assets.set(`${prefix}/state`, json(state))
const snapshot = { generatedAt: new Date().toISOString(), views: { topology: { nodes, edges }, network: { nodes: [], edges: [] } } }
assets.set(`${view}space.json`, json(snapshot))
assets.set(`${view}space.data.js`, ['text/javascript', `window.SPACE=${JSON.stringify(snapshot)};`])
assets.set('/communication-demo.js', ['text/javascript', `(${demoBrowser.toString()})(${JSON.stringify({ project, people, scenario })});`])
assets.set('/', assets.get(`${prefix}/hub`))

const server = http.createServer((request, response) => {
  const key = new URL(request.url, 'http://localhost').pathname
  const asset = assets.get(key)
  if (request.method !== 'GET' || !asset) {
    response.writeHead(request.method === 'GET' ? 404 : 405).end()
    return
  }
  response.writeHead(200, { 'Content-Type': `${asset[0]}; charset=utf-8`, 'Cache-Control': 'no-store' }).end(asset[1])
})
server.listen(port, '127.0.0.1', () => console.log(`Communication animation demo: http://127.0.0.1:${port}/`))
