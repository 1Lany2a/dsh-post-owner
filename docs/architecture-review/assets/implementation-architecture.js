(() => {
  const { files, views } = globalThis.dshImplementationArchitecture
  const byId = id => document.getElementById(id)
  const svgNamespace = 'http://www.w3.org/2000/svg'
  const graph = byId('graph')
  const nav = byId('view-nav')
  const themeToggle = byId('theme-toggle')
  const inspector = byId('inspector')
  const layout = { left: 19, top: 53, column: 291, row: 111, width: 196, height: 76 }
  let currentView

  function svg(tag, attributes = {}, value) {
    const element = document.createElementNS(svgNamespace, tag)
    for (const [name, setting] of Object.entries(attributes)) element.setAttribute(name, setting)
    if (value !== undefined) element.textContent = value
    return element
  }

  function element(tag, value, className) {
    const result = document.createElement(tag)
    if (value !== undefined) result.textContent = value
    if (className) result.className = className
    return result
  }

  function fileName(file) {
    return file.path.split('#')[0].split('/').pop()
  }

  function fileLink(file, compact = false) {
    const displayPath = file.path.startsWith('../../plugins/')
      ? file.path.replace('../../plugins/dsh-domain-bridge/', '')
      : fileName(file)
    const link = element('a', compact ? fileName(file) : displayPath)
    link.href = file.path
    link.title = file.purpose
    return link
  }

  function point(node) {
    return {
      x: layout.left + node.col * layout.column,
      y: layout.top + node.row * layout.row,
    }
  }

  function edgeGeometry(from, to, position) {
    const start = point(from)
    const end = point(to)
    const { width, height } = layout
    let control1
    let control2
    if (from.col === to.col) {
      start.x += width / 2
      end.x += width / 2
      if (from.row < to.row) start.y += height
      else end.y += height
      const midpoint = (start.y + end.y) / 2
      control1 = { x: start.x, y: midpoint }
      control2 = { x: end.x, y: midpoint }
    } else {
      start.y += height / 2
      end.y += height / 2
      if (from.col < to.col) start.x += width
      else end.x += width
      const midpoint = (start.x + end.x) / 2
      control1 = { x: midpoint, y: start.y }
      control2 = { x: midpoint, y: end.y }
    }
    const t = position ?? 0.5
    const u = 1 - t
    const coord = axis => u ** 3 * start[axis] + 3 * u ** 2 * t * control1[axis]
      + 3 * u * t ** 2 * control2[axis] + t ** 3 * end[axis]
    return {
      curve: `M ${start.x} ${start.y} C ${control1.x} ${control1.y}, ${control2.x} ${control2.y}, ${end.x} ${end.y}`,
      x: coord('x'),
      y: coord('y'),
    }
  }

  function graphLink(view, item, className, description) {
    const link = svg('a', { href: `#${view.id}/${item.id}`, class: className, 'data-item': item.id, 'aria-label': description })
    link.append(svg('title', {}, `${description} · ${item.files.map(id => fileName(files[id])).join('、')}`))
    return link
  }

  function drawGraph(view) {
    const widest = layout.left + layout.column * (view.lanes.length - 1) + layout.width + 19
    const tallest = layout.top + Math.max(...view.nodes.map(node => node.row)) * layout.row + layout.height + 18
    const map = svg('svg', { viewBox: `0 0 ${widest} ${tallest}`, role: 'group', 'aria-label': view.title })
    const definitions = svg('defs')
    const marker = svg('marker', { id: 'edge-arrow', markerWidth: 7, markerHeight: 7, refX: 7, refY: 3.5, orient: 'auto' })
    marker.append(svg('path', { class: 'edge-arrow', d: 'M 0 0 L 7 3.5 L 0 7 Z' }))
    definitions.append(marker)
    map.append(definitions)

    view.lanes.forEach((label, column) => {
      const x = layout.left + column * layout.column
      map.append(svg('rect', { class: 'lane-shade', x: x - 7, y: 10, width: layout.width + 14, height: tallest - 20, rx: 7 }))
      map.append(svg('text', { class: 'lane-label', x: x + 4, y: 32 }, label))
      map.append(svg('line', { class: 'lane-rule', x1: x, x2: x + layout.width, y1: 41, y2: 41 }))
    })

    const nodes = new Map(view.nodes.map(node => [node.id, node]))
    const edgeLabels = []
    for (const edge of view.edges) {
      const from = nodes.get(edge.from)
      const to = nodes.get(edge.to)
      const geometry = edgeGeometry(from, to, edge.position)
      const link = graphLink(view, edge, 'map-edge', `${from.title} → ${to.title} · ${edge.title}`)
      link.append(svg('path', { class: 'edge-line', d: geometry.curve, 'marker-end': 'url(#edge-arrow)' }))
      link.append(svg('path', { class: 'edge-hit', d: geometry.curve }))
      const box = svg('rect', { class: 'edge-label-bg', y: geometry.y - 10, height: 20, rx: 4 })
      const text = svg('text', { class: 'edge-label', x: geometry.x, y: geometry.y + 4, 'text-anchor': 'middle' }, edge.title)
      link.append(box, text)
      map.append(link)
      edgeLabels.push({ box, text, x: geometry.x })
    }
    for (const node of view.nodes) {
      const { x, y } = point(node)
      const link = graphLink(view, node, 'map-node', node.title)
      link.append(svg('rect', { x, y, width: layout.width, height: layout.height, rx: 7 }))
      link.append(svg('text', { class: 'node-title', x: x + 11, y: y + 23 }, node.title))
      link.append(svg('text', { class: 'node-subtitle', x: x + 11, y: y + 44 }, node.subtitle))
      link.append(svg('text', { class: 'node-file', x: x + 11, y: y + 63 }, fileName(files[node.files[0]])))
      map.append(link)
    }
    graph.replaceChildren(map)
    for (const { box, text, x } of edgeLabels) {
      const width = text.getComputedTextLength() + 12
      box.setAttribute('x', x - width / 2)
      box.setAttribute('width', width)
    }
    graph.scrollLeft = 0
  }

  function populateIndex(view) {
    const labels = new Map(view.nodes.map(node => [node.id, node.title]))
    const groups = [
      [byId('node-index'), view.nodes, node => node.title],
      [byId('edge-index'), view.edges, edge => `${labels.get(edge.from)} → ${labels.get(edge.to)} · ${edge.title}`],
    ]
    for (const [list, items, label] of groups) {
      list.replaceChildren(...items.map(item => {
        const row = element('li')
        const link = element('a', label(item))
        link.href = `#${view.id}/${item.id}`
        link.dataset.item = item.id
        row.append(link)
        return row
      }))
    }
  }

  function showView(view) {
    currentView = view
    for (const link of nav.children) {
      if (link.hash === `#${view.id}`) link.setAttribute('aria-current', 'true')
      else link.removeAttribute('aria-current')
    }
    byId('view-title').textContent = view.title
    byId('view-description').textContent = view.description
    const extra = byId('view-extra')
    extra.textContent = view.extra || ''
    extra.hidden = !view.extra
    byId('view-evidence').replaceChildren(...view.evidence.map(id => fileLink(files[id], true)))
    drawGraph(view)
    populateIndex(view)
  }

  function showSelection(view, item) {
    for (const link of document.querySelectorAll('[data-item]')) {
      const active = Boolean(item && link.dataset.item === item.id)
      link.classList.toggle('selected', active)
      if (active) link.setAttribute('aria-current', 'true')
      else link.removeAttribute('aria-current')
    }
    const labels = new Map(view.nodes.map(node => [node.id, node.title]))
    const isEdge = Boolean(item?.from)
    byId('selection-kind').textContent = item ? (isEdge ? '连线' : '模块') : '文件索引'
    byId('selection-title').textContent = item?.title || '选择图上的模块或连线'
    byId('selection-description').textContent = isEdge
      ? `${labels.get(item.from)} → ${labels.get(item.to)}。${item.detail}`
      : item?.detail || '这里显示职责、调用关系、实现路径和相关证据。'
    byId('selection-files').replaceChildren(...(item?.files || []).map(id => {
      const file = files[id]
      const row = element('li')
      row.append(element('small', file.type, 'file-type'), fileLink(file), element('small', file.purpose))
      return row
    }))
    const follow = byId('selection-detail')
    follow.hidden = !item?.to || isEdge
    if (!follow.hidden) follow.href = `#${item.to}`
  }

  function route() {
    const [viewId, itemId] = window.location.hash.slice(1).split('/')
    const view = views.find(candidate => candidate.id === viewId) || views[0]
    const item = [...view.nodes, ...view.edges].find(candidate => candidate.id === itemId)
    if (view !== currentView) showView(view)
    showSelection(view, item)
  }

  function applyTheme(theme) {
    document.documentElement.dataset.theme = theme
    themeToggle.textContent = theme === 'dark' ? '浅色主题' : '深色主题'
    themeToggle.setAttribute('aria-pressed', String(theme === 'dark'))
  }

  for (const view of views) {
    const link = element('a', view.nav, 'view-tab')
    link.href = `#${view.id}`
    nav.append(link)
  }

  const themeKey = 'dsh-implementation-architecture-theme'
  let theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  try { theme = localStorage.getItem(themeKey) || theme } catch {}
  applyTheme(theme)
  themeToggle.addEventListener('click', () => {
    theme = theme === 'dark' ? 'light' : 'dark'
    applyTheme(theme)
    try { localStorage.setItem(themeKey, theme) } catch {}
  })

  window.addEventListener('hashchange', route)
  document.addEventListener('click', event => {
    if (event.target.closest('[data-item]') && matchMedia('(max-width: 1120px)').matches) {
      setTimeout(() => inspector.scrollIntoView({ block: 'nearest' }), 0)
    }
  })
  route()
})()
