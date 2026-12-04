(() => {
  'use strict';

  const path = '/api/dsh-domain-bridge/communication/v1';
  const states = new Map(Object.entries({
    accepted: '内核已收单', delivered: '宿主接收或会话领取', visible: '会话内容可见',
    acknowledged: '接收会话已确认', failed: '投递失败', cancelled: '投递已取消', uncertain: '投递结果待核实',
    queued: '等待投递', claimed: '投递作业已领取', submitting: '正在提交给宿主',
    paused: '投递已暂停', resumed: '投递已恢复',
    'pending-confirmation': '待确认投递', confirmed: '已确认投递', rejected: '已拒绝投递',
  }));
  const evidence = new Map(Object.entries({
    'inbox-tool': '接收会话通过工具领取', 'session-log': '接收会话日志',
    'host-call': '宿主已接受投递调用', 'restart-reconcile': '重启后完成对账', 'agent-ack': '接收会话主动确认',
  }));
  const failures = new Map(Object.entries({
    'host-owner-required': '当前身份无法访问通信记录',
    'message-scope-denied': '没有查看此范围的权限',
    'message-not-found': '消息已不可访问',
    'delivery-control-revision-conflict': '投递状态已变化，请按最新状态操作',
    'delivery-outside-pause-boundary': '投递已越过可控边界',
    'communication-gateway-unavailable': '通信网关暂不可用',
    'invalid-message-cursor': '历史位置已失效，请返回最新记录',
    'message-draft-not-found': '草稿已不可访问',
    'message-draft-manage-denied': '没有审核此草稿的权限',
    'message-draft-revision-conflict': '草稿已被更新，请查看最新内容',
    'message-draft-closed': '草稿已处理，请查看最新状态',
    'send-confirmation-settings-denied': '没有操作此范围设置的权限',
    'event-scope-denied': '没有查看此范围事件的权限',
    'event-not-found': '事件已不可访问',
    'invalid-event-cursor': '事件历史位置已失效，请重新查询',
    'invalid-event-date': '请选择有效的本机日期',
    'topology-settings-denied': '当前身份无权访问路由拓扑设置',
    'topology-revision-conflict': '拓扑已被修改，已刷新至最新配置',
  }));
  const methods = new Map(Object.entries({ followup: '跟进消息', inject: '会话注入', steer: '回合内补充', 'inbox-tool': '收件箱工具领取' }));
  const timeFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'medium' });
  const numberFormat = new Intl.NumberFormat('zh-CN');
  const time = (value) => Number.isFinite(Date.parse(value)) ? timeFormat.format(new Date(value)) : '—';
  const stateName = (state) => states.get(state) || state || '—';
  const byId = (name) => document.getElementById(`communication-${name}`);
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const pushMotions = new WeakMap();

  function element(tag, value, className) {
    const node = document.createElement(tag);
    if (value != null) node.textContent = value;
    if (className) node.className = className;
    return node;
  }

  function iconAction(button, icon, label, accessibleLabel = label) {
    let use = button.querySelector('use');
    if (!use) {
      const namespace = 'http://www.w3.org/2000/svg';
      const svg = document.createElementNS(namespace, 'svg');
      svg.setAttribute('viewBox', '0 0 14 14');
      svg.setAttribute('aria-hidden', 'true');
      use = document.createElementNS(namespace, 'use');
      svg.append(use);
      button.append(svg);
    }
    use.setAttribute('href', `#communication-icon-${icon}`);
    button.dataset.tip = label;
    button.setAttribute('aria-label', accessibleLabel);
    return button;
  }

  function cardButton(heading) {
    const button = element('button', null, 'communication-message-open');
    button.type = 'button';
    button.append(heading, element('span', null, 'communication-tags'), element('span', null, 'communication-summary'));
    return button;
  }

  function paintIdentity(node, identity) {
    node.replaceChildren(element('span', identity.name));
    if (identity.project) node.append(element('small', identity.project));
    return [identity.project, identity.name].filter(Boolean).join(' · ');
  }

  function bindRecentStrip(strip, loadOlder) {
    const atOldest = () => -strip.scrollLeft + strip.clientWidth + 3 >= strip.scrollWidth;
    const clamp = (left) => Math.max(strip.clientWidth - strip.scrollWidth, Math.min(0, left));
    let frame = 0, target = 0, position = 0, applied = 0, previousTime = 0;
    function scrollFrame(now) {
      const drift = strip.scrollLeft - applied;
      target = clamp(target + drift);
      position = clamp(position + drift);
      const distance = target - position;
      const elapsed = Math.min(40, Math.max(0, now - previousTime));
      previousTime = now;
      if (Math.abs(distance) <= 2 || reducedMotion.matches) {
        strip.scrollLeft = target;
        frame = 0;
        return;
      }
      position += distance * (1 - Math.exp(-elapsed / 54));
      strip.scrollLeft = position;
      applied = strip.scrollLeft;
      frame = requestAnimationFrame(scrollFrame);
    }
    strip.addEventListener('wheel', (event) => {
      if (event.ctrlKey || !event.deltaY || Math.abs(event.deltaX) >= Math.abs(event.deltaY)) return;
      if (strip.scrollWidth <= strip.clientWidth && (event.deltaY < 0 || !loadOlder())) return;
      pushMotions.get(strip)?.stop();
      const scale = event.deltaMode === 1 ? 18 : event.deltaMode === 2 ? strip.clientWidth : 1;
      const distance = event.deltaY * scale;
      if (reducedMotion.matches) {
        cancelAnimationFrame(frame);
        frame = 0;
        strip.scrollLeft -= distance;
      } else {
        target = clamp((frame ? target : strip.scrollLeft) - distance);
        if (!frame) {
          position = applied = strip.scrollLeft;
          previousTime = performance.now();
          frame = requestAnimationFrame(scrollFrame);
        }
      }
      if (distance > 0 && atOldest()) loadOlder();
      event.preventDefault();
    }, { passive: false });
    strip.addEventListener('scroll', () => { if (atOldest()) loadOlder(); }, { passive: true });
  }

  function bindHistoryScrollbar(scroll) {
    let timer = 0;
    const hide = () => { clearTimeout(timer); scroll.classList.remove('is-wheel-scrolling'); };
    scroll.addEventListener('wheel', (event) => {
      if (event.ctrlKey || !event.deltaY) return;
      pushMotions.get(scroll)?.stop();
      if (!scroll.matches(':hover') || scroll.scrollHeight <= scroll.clientHeight) return;
      scroll.classList.add('is-wheel-scrolling');
      clearTimeout(timer);
      timer = setTimeout(hide, 650);
    }, { passive: true });
    scroll.addEventListener('pointerleave', hide);
  }

  function historyCardPosition(index, remaining, grid) {
    const { columns, stride, rowStride, left, bottomRow } = grid;
    const steps = Math.ceil(remaining);
    const age = index - steps;
    if (age < -1) return null;
    const t = steps - remaining;
    const progress = t * t * (3 - 2 * t);
    const slot = (position) => {
      const row = Math.max(0, Math.floor(position / columns));
      return { x: left - (position - row * columns) * stride, y: bottomRow - row * rowStride };
    };
    const from = age === -1 && columns === 1 ? { x: left, y: bottomRow + rowStride } : slot(age);
    const to = slot(age + 1);
    return { x: from.x + (to.x - from.x) * progress, y: from.y + (to.y - from.y) * progress,
      transfers: age >= 0 && from.y !== to.y };
  }

  function animatePush(scroll, previous, next, move, columns = 0) {
    const active = pushMotions.get(scroll);
    if (previous.length === next.length && previous.every((card, index) => card === next[index])) return;
    const carry = active?.offset() || 0;
    active?.stop();
    if (!move || !next.length || reducedMotion.matches || scroll.contains(document.activeElement)) return;
    const added = previous.length ? next.indexOf(previous[0]) : next.length;
    if (added < 1 || !next.slice(added).every((card, index) => card === previous[index])) return;

    const parent = scroll.parentElement;
    const bounds = scroll.getBoundingClientRect();
    const parentBounds = parent.getBoundingClientRect();
    const latest = next[0].getBoundingClientRect();
    const gap = Number.parseFloat(getComputedStyle(columns ? scroll.firstElementChild : scroll).columnGap) || 0;
    const stride = latest.width + gap, rowStride = latest.height + gap;
    const width = scroll.clientWidth, height = scroll.clientHeight;
    if (!latest.width || !latest.height || !height) return;
    const right = latest.right - bounds.left, bottomRow = latest.top - bounds.top;
    const leftEdge = columns ? Math.max(0, right - columns * stride + gap / 2) : 0;
    const rightEdge = columns ? Math.min(width, right + gap / 2) : width;
    const layer = element('div', null, 'communication-card-motion');
    layer.inert = true;
    layer.setAttribute('aria-hidden', 'true');
    Object.assign(layer.style, { left: `${bounds.left - parentBounds.left - parent.clientLeft}px`,
      top: `${bounds.top - parentBounds.top - parent.clientTop}px`, width: `${width}px`, height: `${height}px`,
      clipPath: `inset(0 ${width - rightEdge}px 0 ${leftEdge}px)` });
    if (!columns) layer.classList.add('communication-card-motion-strip');
    parent.append(layer);
    scroll.dataset.cardPush = '';

    const startOffset = carry + (columns ? Math.min(added, 3) : added);
    const duration = columns ? startOffset * 245
      : Math.min(420, 235 + 40 * (added - 1));
    const start = performance.now();
    const originTop = scroll.scrollTop, originLeft = scroll.scrollLeft;
    const cells = columns ? columns * (Math.ceil(height / rowStride) + 2) : Math.ceil(width / stride) + 2;
    const cards = next.slice(0, Math.ceil(cells + startOffset));
    const previews = new Map();
    const grid = { columns, stride, rowStride, left: right - latest.width, bottomRow };
    let frame = 0;
    const offset = (now = performance.now()) => {
      const progress = Math.min(1, Math.max(0, now - start) / duration);
      return startOffset * (1 - progress) ** (columns ? 1 : 2.5);
    };
    function stop() {
      cancelAnimationFrame(frame);
      layer.remove();
      delete scroll.dataset.cardPush;
      pushMotions.delete(scroll);
    }
    function showCard(index, point) {
      const visible = point && point.x < rightEdge && point.x + latest.width > leftEdge && point.y < height && point.y + latest.height > 0;
      let card = previews.get(index);
      if (!card && !visible) return;
      if (!card) {
        card = cards[index].cloneNode(true);
        card.style.width = `${latest.width}px`;
        card.style.height = `${latest.height}px`;
        previews.set(index, card);
        layer.append(card);
      }
      card.hidden = !visible;
      if (visible) {
        card.style.transform = `translate(${point.x}px, ${point.y}px)`;
        card.style.zIndex = point.transfers ? '3' : '';
      }
    }
    function step(now) {
      const remaining = offset(now);
      if (!remaining || !scroll.isConnected || scroll.scrollTop !== originTop || scroll.scrollLeft !== originLeft ||
          scroll.clientWidth !== width || scroll.clientHeight !== height || reducedMotion.matches) return stop();
      for (const [index] of cards.entries()) {
        const point = columns ? historyCardPosition(index, remaining, grid)
          : { x: grid.left - (index - remaining) * stride, y: bottomRow };
        showCard(index, point);
      }
      frame = requestAnimationFrame(step);
    }
    pushMotions.set(scroll, { offset, stop });
    step(start);
  }

  function renderStrip(strip, paint, animate = false) {
    const left = strip.scrollLeft;
    const previous = [...strip.children];
    const bounds = strip.getBoundingClientRect();
    const anchor = left < -2 && [...strip.children].find((card) => {
      const rect = card.getBoundingClientRect();
      return rect.right > bounds.left && rect.left < bounds.right;
    });
    const before = anchor && anchor.getBoundingClientRect().left;
    paint();
    if (anchor?.parentElement === strip) strip.scrollLeft += anchor.getBoundingClientRect().left - before;
    animatePush(strip, previous, [...strip.children], animate && left > -2 && Math.abs(strip.scrollLeft) <= 2);
  }

  function updateHistory(scroll, paint, animate = false) {
    const grid = scroll.firstElementChild;
    const top = scroll.scrollTop;
    const height = scroll.scrollHeight;
    const following = height - top - scroll.clientHeight < 6;
    const previous = [...grid.children].reverse();
    paint();
    grid.style.setProperty('--history-count', grid.children.length);
    scroll.scrollTop = following ? scroll.scrollHeight : top + scroll.scrollHeight - height;
    const columns = Number(getComputedStyle(grid).getPropertyValue('--history-columns')) || 1;
    animatePush(scroll, previous, [...grid.children].reverse(), animate && following, columns);
  }

  const beamLife = 650;
  function drawBeams(context, beams, colors, width) {
    const segments = new Map();
    for (const { points, age, kind } of beams) {
      const lengths = points.slice(1).map((end, index) => Math.hypot(end.x - points[index].x, end.y - points[index].y));
      let remaining = lengths.reduce((sum, length) => sum + length, 0) * Math.min(1, age / 140);
      const opacity = Math.min(1, (beamLife - age) / 340);
      for (const [index, length] of lengths.entries()) {
        if (remaining < 1) break;
        if (!length) continue;
        const a = points[index], b = points[index + 1];
        const reverse = a.x > b.x || (a.x === b.x && a.y > b.y);
        const [from, to] = reverse ? [b, a] : [a, b];
        const dx = (to.x - from.x) / length, dy = (to.y - from.y) / length;
        const offset = -dy * from.x + dx * from.y;
        const key = `${dx.toFixed(5)},${dy.toFixed(5)}:${offset.toFixed(3)}`;
        if (!segments.has(key)) segments.set(key, { dx, dy, offset, spans: [] });
        const coordinate = dx * from.x + dy * from.y;
        const illuminated = Math.min(length, remaining);
        segments.get(key).spans.push({ kind, opacity, start: coordinate + (reverse ? length - illuminated : 0),
          end: coordinate + (reverse ? length : illuminated) });
        remaining -= length;
      }
    }
    context.save();
    context.lineCap = 'butt';
    for (const { dx, dy, offset, spans } of segments.values()) {
      const stops = [...new Set(spans.flatMap(({ start, end }) => [start, end]))].sort((a, b) => a - b);
      for (let index = 1; index < stops.length; index++) {
        const start = stops[index - 1], end = stops[index];
        const overlap = { message: 0, event: 0 };
        for (const span of spans) if (span.start <= start && span.end >= end) {
          overlap[span.kind] = Math.max(overlap[span.kind], span.opacity);
        }
        const shared = overlap.message > 0 && overlap.event > 0;
        for (const [kind, opacity] of Object.entries(overlap)) {
          if (!opacity) continue;
          const shift = shared ? (kind === 'message' ? -width / 4 : width / 4) : 0;
          const x = -dy * (offset + shift), y = dx * (offset + shift);
          context.strokeStyle = colors[kind];
          context.globalAlpha = opacity;
          context.lineWidth = shared ? width / 2 : width;
          context.beginPath();
          context.moveTo(x + start * dx, y + start * dy);
          context.lineTo(x + end * dx, y + end * dy);
          context.stroke();
        }
      }
    }
    context.restore();
  }

  const beamColors = () => ({ message: '#f2bb53', event: document.documentElement.dataset.theme === 'light' ? '#171719' : '#f0f0f2' });

  function statusRoute(source, target) {
    const slot = (id) => document.querySelector(`#cards [data-post-slot="${CSS.escape(id)}"]`);
    const from = slot(source), to = slot(target);
    const card = from?.closest('.card.open');
    if (!card || card !== to?.closest('.card.open')) return null;
    const tree = card.querySelector('.tree');
    if (!tree) return null;
    const trunk = getComputedStyle(tree, '::before');
    const rect = tree.getBoundingClientRect();
    const x = rect.left + parseFloat(trunk.left) + parseFloat(trunk.width) / 2;
    const top = rect.top + parseFloat(trunk.top);
    const anchor = (post) => {
      const branch = post.closest('.tnode');
      if (!branch || !tree.contains(branch)) return { x, y: top };
      const bounds = branch.getBoundingClientRect();
      return { x: bounds.left, y: bounds.top + bounds.height / 2 };
    };
    const a = anchor(from), b = anchor(to);
    return [a, { x, y: a.y }, { x, y: b.y }, b];
  }

  function mountBeams(origin) {
    const board = document.querySelector('#paneLeft .pane-bd');
    const canvas = element('canvas', null, 'communication-status-beams');
    canvas.hidden = true;
    canvas.setAttribute('aria-hidden', 'true');
    document.body.append(canvas);
    const context = canvas.getContext('2d');
    const motion = matchMedia('(prefers-reduced-motion: reduce)');
    const frameOrigin = new URL(origin || location.href).origin;
    const targetOrigin = frameOrigin === 'null' ? '*' : frameOrigin;
    let active = [], frame = 0;
    const topology = () => document.getElementById('spaceFrame')?.contentWindow;
    function draw(now) {
      frame = 0;
      active = active.filter(({ start }) => now - start < beamLife);
      canvas.hidden = !active.length || motion.matches;
      if (canvas.hidden) return;
      const bounds = board.getBoundingClientRect();
      const ratio = devicePixelRatio || 1;
      canvas.style.left = `${bounds.left}px`;
      canvas.style.top = `${bounds.top}px`;
      canvas.style.width = `${bounds.width}px`;
      canvas.style.height = `${bounds.height}px`;
      canvas.width = Math.round(bounds.width * ratio);
      canvas.height = Math.round(bounds.height * ratio);
      context.setTransform(ratio, 0, 0, ratio, -bounds.left * ratio, -bounds.top * ratio);
      drawBeams(context, active.flatMap(({ from, to, kind, start }) => {
        const points = statusRoute(from, to);
        return points ? [{ points, age: now - start, kind }] : [];
      }), beamColors(), 2);
      frame = requestAnimationFrame(draw);
    }
    function emit(entry) {
      if (motion.matches || !entry.signals?.length) return;
      const { fromPostId: from, toPostId: to } = entry.path || {};
      const kind = entry.type === 'event.delivery' ? 'event' : 'message';
      const dispatch = entry.signals.includes('dispatch') && from && to && from !== to;
      const receive = entry.signals.includes('receive') && to && entry.receiverSessionId;
      if (dispatch) {
        active.push({ from, to, kind, start: performance.now() });
        if (!frame) frame = requestAnimationFrame(draw);
      }
      if (dispatch || receive) topology()?.postMessage({ type: 'dsh-communication-beam', kind,
        from: dispatch ? from : null, to, session: receive ? entry.receiverSessionId : null }, targetOrigin);
    }
    function clear() {
      active = [];
      canvas.hidden = true;
      topology()?.postMessage({ type: 'dsh-communication-beam', clear: true }, targetOrigin);
    }
    return { emit, clear };
  }

  function paintTags(row, values) {
    const tags = [...new Set((Array.isArray(values) ? values : []).filter((value) => typeof value === 'string' && value.trim()))];
    row.hidden = !tags.length;
    row.replaceChildren(...tags.slice(0, 2).map((value, index) =>
      element('span', value, index ? 'tag-sub communication-tag-wide' : 'tag-sub')));
    if (tags.length > 1) row.append(element('span', `+${tags.length - 1}`, 'tag-sub communication-tag-more communication-tag-narrow'));
    if (tags.length > 2) row.append(element('span', `+${tags.length - 2}`, 'tag-sub communication-tag-more communication-tag-wide'));
    return tags;
  }

  function detailSection(title, ...content) {
    const section = element('section', null, 'post-detail-section pd-info');
    const head = element('div', null, 'communication-detail-section-head');
    head.append(element('h3', title));
    section.append(head, ...content);
    return section;
  }

  function detailFacts(entries) {
    const facts = element('dl', null, 'pd-rows');
    for (const [label, value] of entries) {
      if (value == null || value === '') continue;
      facts.append(element('dt', label), element('dd', value));
    }
    return facts;
  }

  function detailRoute(from, to) {
    const route = element('div', null, 'communication-detail-route');
    const party = (label, value) => {
      const box = element('div', null, 'communication-detail-party communication-setting-row');
      const text = element('div');
      text.append(element('small', label), element('b', value));
      box.append(text);
      return box;
    };
    route.append(party('投递方', from), element('span', '→', 'communication-direction'), party('接收方', to));
    return route;
  }

  function bindFilter(toggle, form, scopeName) {
    toggle.addEventListener('click', () => {
      form.hidden = !form.hidden;
      toggle.setAttribute('aria-expanded', String(!form.hidden));
      iconAction(toggle, 'filter', `${form.hidden ? '展开' : '收起'}${scopeName}筛选`);
      if (!form.hidden) form.querySelector('input, select')?.focus();
    });
  }

  function describe(error) {
    return failures.get(error.reason) || (error.status === 401 || error.status === 403 ? '当前身份无权访问通信接口'
      : error.status === 404 ? '通信接口尚未启用' : '暂时无法获取操作结果，请重试');
  }

  const eventTypes = new Map(Object.entries({
    'post.created': '创建岗位', 'post.claimed': '认领岗位', 'post.handed': '岗位交接',
    'post.released': '离岗', 'post.terminated': '终结岗位',
    'task.started': '任务开始', 'task.progressed': '任务进展', 'task.blocked': '任务受阻',
    'task.completed': '任务完成', 'task.verified': '任务验收', 'task.ready': '依赖就绪', 'artifact.ready': '产物就绪',
  }));
  const eventCategories = { post: '岗位事件', work: '工作事件' };

  function localDay() {
    const now = new Date();
    return [now.getFullYear(), now.getMonth() + 1, now.getDate()].map((value) => String(value).padStart(2, '0')).join('-');
  }

  function compareEvents(a, b) {
    const first = a.event.recordedAt || a.event.occurredAt || '';
    const second = b.event.recordedAt || b.event.occurredAt || '';
    return second.localeCompare(first) || b.event.eventId.localeCompare(a.event.eventId);
  }

  function mountEvents({ scope, history, address, identity, request }) {
    const recent = byId('event-recent');
    const status = byId('event-status');
    const form = byId('event-filters');
    const dateInput = form.elements.namedItem('date');
    const categoryInput = form.elements.namedItem('category');
    const typeInput = form.elements.namedItem('eventType');
    for (const [type, label] of eventTypes) typeInput.add(new Option(label, type));
    const historyStatus = byId('event-history-status');
    const older = byId('event-older');
    const scroll = byId('event-scroll');
    const grid = byId('event-grid');
    const detail = byId('event-detail');
    const detailStatus = byId('event-detail-status');
    const detailContent = byId('event-detail-content');
    let recentRequest = null;
    let recentWindow = null;
    let recentHead = [];
    let historyState = null;
    let detailState = null;

    function range() {
      return scope.value ? { layer: 'project', project: scope.value } : { layer: 'workspace' };
    }

    function list(category, query, date, limit, before) {
      const params = new URLSearchParams({ ...query, category, date, limit });
      if (before) params.set('before', before);
      return request(`?${params}`);
    }

    function title(item) {
      return `${eventCategories[item.category]} · ${eventTypes.get(item.event.eventType) || item.event.eventType}`;
    }

    function sourceOf(event) {
      return event.source?.postId ? address({ type: 'post', postId: event.source.postId })
        : event.source?.project || event.payload?.project || '';
    }

    function summaryOf(item) {
      const { payload } = item.event;
      if (item.category === 'post') {
        const change = [payload?.previousOwner, payload?.newOwner];
        return change.some(Boolean) ? change.map((owner) => owner || '空缺').join(' → ') : payload?.name || '';
      }
      return payload?.summary || '';
    }

    function paintEvent(card, item) {
      const open = card.firstElementChild;
      const [heading, tags, preview] = open.children;
      const [source, category] = heading.children;
      const from = item.event.source?.postId;
      const sourceName = paintIdentity(source, from ? identity({ type: 'post', postId: from }) : { name: sourceOf(item.event) });
      source.hidden = !sourceName;
      category.textContent = title(item);
      const names = paintTags(tags, item.event.notificationSummary?.hookPostIds?.map((postId) => address({ type: 'post', postId })));
      preview.textContent = summaryOf(item);
      preview.hidden = !preview.textContent;
      open.dataset.tip = [sourceName, category.textContent, ...names].filter(Boolean).join(' · ');
      card.toggleAttribute('data-event-pushed', item.event.notificationSummary?.dispatched === true);
    }

    function renderEvents(container, entries) {
      const existing = new Map([...container.children].map((node) => [node.dataset.eventId, node]));
      for (const [index, item] of entries.entries()) {
        const id = item.event.eventId;
        const card = existing.get(id) || element('article', null, 'communication-message communication-event-card');
        if (!existing.has(id)) {
          card.dataset.eventId = id;
          const heading = element('span', null, 'communication-event-heading');
          heading.append(element('span', null, 'communication-identity'), element('span', null, 'communication-event-type'));
          card.append(cardButton(heading));
        }
        card.firstElementChild.onclick = () => openDetail(item);
        paintEvent(card, item);
        if (container.children[index] !== card) container.insertBefore(card, container.children[index] || null);
        existing.delete(id);
      }
      for (const node of existing.values()) node.remove();
    }

    async function refreshRecent() {
      if (recentRequest) return;
      const ticket = {};
      recentRequest = ticket;
      const query = range();
      const date = localDay();
      const results = await Promise.allSettled(['post', 'work'].map(async (category) => {
        const result = await list(category, query, date, 24);
        return { category, cursor: result.nextCursor, totals: result.totals, items: result.events.map((event) => ({ category, event })) };
      }));
      if (recentRequest !== ticket) return;
      recentRequest = null;
      const streams = results.flatMap((result) => result.status === 'fulfilled' ? [result.value] : []);
      const entries = streams.flatMap((stream) => stream.items).sort(compareEvents).slice(0, 24);
      const failed = results.find((result) => result.status === 'rejected');
      const animate = recentWindow?.date === date && !failed;
      if (!recentWindow || recentWindow.date !== date || !recentWindow.loadedOlder || failed) {
        recentWindow = { query, date, entries: [], streams: streams.map((stream) => ({ ...stream })) };
        for (const item of entries) {
          const stream = recentWindow.streams.find((entry) => entry.category === item.category);
          stream.items = stream.items.slice(1);
        }
      } else {
        const known = new Set([...entries, ...recentWindow.entries].map((item) => item.event.eventId));
        recentWindow.entries.push(...recentHead.filter((item) => !known.has(item.event.eventId)));
      }
      recentHead = entries;
      paintRecent(animate);
      const count = streams.reduce((sum, stream) => sum + (stream.totals?.dateTotal ?? stream.items.length), 0);
      const partial = streams.some((stream) => !Number.isSafeInteger(stream.totals?.dateTotal) && stream.cursor != null) || failed;
      const badge = byId('event-count');
      badge.textContent = failed && !streams.length ? '事件 —' : `事件 ${numberFormat.format(count)}${partial ? '+' : ''}`;
      badge.dataset.tip = `${scope.value || '整个体系 · 已授权范围'} · 当天${partial ? ' · 已知条数下限' : ''}`;
      status.textContent = failed ? (entries.length ? '部分事件暂不可用' : describe(failed.reason)) : entries.length ? '' : '此范围暂无事件';
      if (historyState && !historyState.error && !historyState.busy) paintHistory(historyState, true);
    }

    function canPage(view) {
      return view.streams.some((stream) => stream.items.length || stream.cursor != null);
    }

    async function appendOlder(view, limit, stillCurrent) {
      const existingCount = view.entries.length;
      while (view.entries.length - existingCount < limit && canPage(view)) {
        const missing = view.streams.filter((stream) => !stream.items.length && stream.cursor != null);
        if (missing.length) {
          const pages = await Promise.all(missing.map((stream) => list(stream.category, view.query, view.date, limit, stream.cursor)));
          if (!stillCurrent()) return;
          for (const [index, result] of pages.entries()) {
            const stream = missing[index];
            stream.items = result.events.map((event) => ({ category: stream.category, event }));
            stream.cursor = result.nextCursor;
          }
        }
        const ready = view.streams.filter((stream) => stream.items.length).sort((a, b) => compareEvents(a.items[0], b.items[0]));
        if (!ready.length) break;
        view.entries.push(ready[0].items.shift());
      }
    }

    function paintRecent(animate = false) {
      const unique = new Map([...recentWindow.entries, ...recentHead].map((item) => [item.event.eventId, item]));
      renderStrip(recent, () => renderEvents(recent, [...unique.values()].sort(compareEvents)), animate);
    }

    function loadRecentOlder() {
      const view = recentWindow;
      if (!view || view.busy || !canPage(view)) return false;
      view.busy = true;
      view.loadedOlder = true;
      appendOlder(view, 24, () => recentWindow === view).then(() => {
        if (recentWindow === view) paintRecent();
      }).catch((error) => {
        if (recentWindow === view) status.textContent = describe(error);
      }).finally(() => { view.busy = false; });
      return true;
    }

    function paintHistory(view, animate) {
      const live = !view.filtered && !view.error && view.date === localDay()
        ? recentHead.filter((item) => view.categories.includes(item.category)) : [];
      const unique = new Map([...view.entries, ...live].map((item) => [item.event.eventId, item]));
      const items = [...unique.values()].sort(compareEvents).reverse();
      const last = items.at(-1)?.event.eventId;
      updateHistory(scroll, () => renderEvents(grid, items), animate && grid.lastElementChild?.dataset.eventId !== last);
      if (!view.busy && !view.error) historyStatus.textContent = items.length ? '' : '所选日期暂无此类事件';
    }

    async function nextHistory() {
      const view = historyState;
      if (!view || view.busy || !canPage(view)) return;
      view.busy = true;
      view.error = false;
      older.disabled = true;
      historyStatus.textContent = '正在读取事件…';
      try {
        await appendOlder(view, 100, () => historyState === view && history.open);
      } catch (error) {
        if (historyState !== view || !history.open) return;
        view.error = true;
        historyStatus.textContent = describe(error);
        if (error.status === 401 || error.status === 403) {
          view.entries = [];
          view.streams = [];
        }
      } finally {
        if (historyState === view && history.open) {
          view.busy = false;
          paintHistory(view, false);
          older.hidden = !canPage(view);
          iconAction(older, view.error ? 'retry' : 'older', view.error ? '重试事件查询' : '更早事件');
          older.disabled = false;
        }
      }
    }

    function openHistory() {
      if (!dateInput.value) dateInput.value = localDay();
      const cats = categoryInput.value === 'all' ? ['post', 'work'] : [categoryInput.value];
      const filters = Object.fromEntries(['eventType', 'postId', 'dispatched'].flatMap((name) => {
        const value = form.elements.namedItem(name).value.trim();
        return value ? [[name, value]] : [];
      }));
      historyState = { date: dateInput.value, query: { ...range(), ...filters }, filtered: Object.keys(filters).length > 0, categories: cats, entries: [],
        streams: cats.map((category) => ({ category, cursor: '', items: [] })) };
      paintHistory(historyState, false);
      older.hidden = true;
      return nextHistory();
    }

    async function refreshFilteredHistory() {
      const view = historyState;
      if (!view?.filtered || view.busy) return;
      try {
        const pages = await Promise.all(view.categories.map((category) => list(category, view.query, view.date, 100)
          .then((result) => ({ category, ...result }))));
        if (historyState !== view || view.busy) return;
        for (const page of pages) {
          const head = page.events.map((event) => ({ category: page.category, event }));
          const cutoff = head.at(-1);
          view.entries = view.entries.filter((item) => item.category !== page.category ||
            (page.nextCursor && cutoff && compareEvents(item, cutoff) > 0));
          view.entries.push(...head);
        }
        paintHistory(view, true);
      } catch (error) {
        if (historyState === view) historyStatus.textContent = describe(error);
      }
    }

    function factsFor(item) {
      const { event, category } = item;
      const payload = event.payload || {};
      const facts = [['更新岗位或来源', sourceOf(event)], ['记录时间', time(event.recordedAt)], ['任务', payload.taskId],
        ['产物', payload.artifactId], ['版本', payload.version]];
      if (category === 'post') {
        facts.push(['岗位', payload.name], ['变更前会话', payload.previousOwner], ['变更后会话', payload.newOwner],
          ['岗位版本', [payload.prevRevision, payload.newRevision].filter(Number.isSafeInteger).join(' → ')]);
      }
      return detailFacts(facts);
    }

    function renderEventDetail(view) {
      const { item, relations, notifications } = view;
      const { event, category } = item;
      const content = event.payload?.summary || (category === 'post' ? summaryOf(item) : '此记录未附正文');
      detailContent.replaceChildren(detailSection(title(item), factsFor(item), element('p', event.eventId, 'communication-detail-id')),
        detailSection('事件内容', element('div', content, 'communication-body-text communication-setting-row')));
      if (category !== 'work') return;
      const related = detailSection('关联记录');
      const references = [
        ['来源消息', relations?.sourceMessageId], ['原始事件', relations?.sourceEvent?.eventId],
        ['已批准的体系披露', relations?.disclosureId], ['完成记录', relations?.completionEventId], ['依赖等待', relations?.dependency?.waitId],
        ...(relations?.dependency?.requirements || []).map(({ artifactId, version, readyEventId }) =>
          [`前置产物 ${artifactId} @ ${version}`, readyEventId]),
      ].filter(([, value]) => value);
      if (references.length) {
        related.append(detailFacts(references));
      } else {
        related.append(element('p', view.relationError || (relations ? '没有可展示的关联记录' : '正在读取关联记录…'), 'communication-status'));
      }
      const deliveries = detailSection('投递通知');
      if (notifications.length) {
        const rows = element('ul', null, 'communication-event-items');
        for (const notice of notifications) {
          const stage = notice.hookId ? '挂钩' : notice.waitId ? '依赖通知' : notice.stage === 'project-main' ? '主岗汇总' : '';
          const target = notice.targetPostId ? address({ type: 'post', postId: notice.targetPostId }) : '';
          const line = element('li', [target, stage, stateName(notice.state), evidence.get(notice.evidenceKind)].filter(Boolean).join(' · '));
          line.append(element('div', notice.notificationId, 'communication-detail-id'));
          rows.append(line);
        }
        deliveries.append(rows);
      }
      if (view.noticeError || view.noticeBusy || !notifications.length) {
        deliveries.append(element('p', view.noticeError || (view.noticeBusy ? '正在读取投递通知…' : '此事件暂无投递通知'), 'communication-status'));
      }
      if (view.noticeCursor && !view.noticeBusy) {
        const more = iconAction(element('button', null, 'blk-all blk-ico'), 'older', '更早通知');
        more.type = 'button';
        more.addEventListener('click', () => loadNotifications(view, view.noticeCursor));
        deliveries.append(more);
      }
      detailContent.append(related, deliveries);
    }

    function detailSuffix(view, subpath = '', pagination = {}) {
      const params = new URLSearchParams({ ...view.query, ...pagination });
      return `/${encodeURIComponent(view.item.event.eventId)}${subpath}?${params}`;
    }

    async function loadNotifications(view, before, replace = false) {
      view.noticeBusy = true;
      view.noticeError = '';
      renderEventDetail(view);
      try {
        const result = await request(detailSuffix(view, '/notifications', before ? { limit: 50, before } : { limit: 50 }));
        if (detailState !== view) return;
        if (replace) view.notifications = [];
        view.notifications.push(...result.notifications);
        view.noticeCursor = result.nextCursor;
      } catch (error) {
        if (detailState !== view) return;
        view.noticeError = describe(error);
        if ([401, 403, 404].includes(error.status)) { view.notifications = []; view.noticeCursor = null; }
      } finally {
        if (detailState === view) {
          view.noticeBusy = false;
          renderEventDetail(view);
        }
      }
    }

    async function openDetail(item) {
      if (detailState) return;
      const view = { item, query: item.event.scope || range(), notifications: [] };
      detailState = view;
      detailContent.replaceChildren();
      detailStatus.textContent = '';
      detail.showModal();
      if (item.category === 'post') { renderEventDetail(view); return; }
      detailStatus.textContent = '正在读取事件…';
      try {
        const result = await request(detailSuffix(view));
        if (detailState !== view) return;
        view.item = { ...item, event: result.event };
        detailStatus.textContent = '';
      } catch (error) {
        if (detailState === view) detailStatus.textContent = describe(error);
        return;
      }
      const relationRequest = request(detailSuffix(view, '/relations')).then((response) => { view.relations = response; })
        .catch((error) => { view.relationError = describe(error); });
      await Promise.all([relationRequest, loadNotifications(view)]);
      if (detailState === view) renderEventDetail(view);
    }

    function resetScope(load = true) {
      recentRequest = null;
      recentWindow = null;
      recentHead = [];
      pushMotions.get(recent)?.stop();
      renderEvents(recent, []);
      recent.scrollLeft = 0;
      byId('event-count').textContent = '事件 —';
      byId('event-count').dataset.tip = '';
      status.textContent = '正在读取事件…';
      byId('event-history-scope').textContent = scope.value || '整个体系';
      detailState = null;
      if (detail.open) detail.close();
      if (load) {
        if (history.open) openHistory();
        refreshRecent();
      }
    }

    bindFilter(byId('event-filter-toggle'), form, '事件');
    bindRecentStrip(recent, loadRecentOlder);
    bindHistoryScrollbar(scroll);
    form.addEventListener('submit', (event) => { event.preventDefault(); openHistory(); });
    older.addEventListener('click', () => nextHistory());
    scroll.addEventListener('scroll', () => {
      if (historyState && !historyState.error && scroll.scrollTop < 8 && scroll.scrollHeight > scroll.clientHeight) nextHistory();
    }, { passive: true });
    history.addEventListener('close', () => {
      historyState = null;
      pushMotions.get(scroll)?.stop();
      renderEvents(grid, []);
    });
    detail.addEventListener('close', () => { detailState = null; detailContent.replaceChildren(); });
    function refreshActivity(entries) {
      refreshRecent();
      refreshFilteredHistory();
      const view = detailState;
      if (view?.item.category === 'work' && !view.noticeBusy && entries.some((entry) => entry.eventId === view.item.event.eventId)) {
        loadNotifications(view, null, true);
      }
    }
    return { resetScope, openHistory, refreshRecent, refreshActivity };
  }

  function mount(origin) {
    const panel = byId('panel');
    const scope = byId('scope');
    const scopeLabel = byId('scope-label');
    const scopeMenu = byId('scope-menu');
    const recent = byId('recent');
    const history = byId('history');
    const scroll = byId('history-scroll');
    const grid = byId('history-grid');
    const older = byId('older');
    const latest = byId('latest');
    const detail = byId('detail');
    const detailStatus = byId('detail-status');
    const confirm = byId('detail-confirm');
    const reject = byId('draft-reject');
    const setting = byId('confirmation-setting');
    const topologySetting = byId('route-setting');
    const beams = mountBeams(origin);
    const records = new Map();
    const posts = new Map();
    const controls = new Map();
    const writes = new Set();
    let projectKey = null;
    let scopeGeneration = 0;
    let recentLoaded = false;
    let recentRequest = null;
    let recentCursor = null;
    let recentOlder = [];
    let recentHead = [];
    let recentPaging = false;
    let hasPagedRecent = false;
    let historyGeneration = 0;
    let historyIds = [];
    let cursor = null;
    let historyBusy = false;
    let filters = {};
    let activeDetail = null;
    let topologyRevision = null;
    let topologyRequest = 0;
    let activityCursor = null;
    let activityReady = false;
    let activityBusy = false;
    let activityTimer = 0;
    const activityVersions = new Set();

    async function requestUser(resource, suffix = '', options = {}) {
      const response = await fetch(`${origin}${path}/${resource}${suffix}`, {
        cache: 'no-store', credentials: 'same-origin', headers: { accept: 'application/json' }, ...options,
      });
      const body = await response.json().catch(() => null);
      if (!response.ok || body?.ok !== true) {
        throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status, reason: body?.reason, details: body?.details });
      }
      return body;
    }

    const request = (suffix, options) => requestUser('messages', suffix, options);
    const events = mountEvents({ scope, history, address, identity, request: (suffix) => requestUser('events', suffix) });

    async function syncActivity() {
      if (activityBusy || document.visibilityState !== 'visible') return;
      clearTimeout(activityTimer);
      activityBusy = true;
      let delay = 1600;
      try {
        const baseline = activityCursor == null;
        const params = new URLSearchParams({ layer: 'workspace', limit: 100 });
        if (!baseline) params.set('after', activityCursor);
        const result = await requestUser('activity', `?${params}`, { signal: AbortSignal.timeout(6000) });
        if (baseline) {
          activityReady = true;
          activityCursor = result.cursor;
          resetScope();
          return;
        }
        const entries = result.entries.filter((entry) => {
          if (activityVersions.has(entry.version)) return false;
          activityVersions.add(entry.version);
          return true;
        });
        for (const entry of entries) if (['message.delivery', 'event.delivery'].includes(entry.type)) beams.emit(entry);
        activityCursor = result.cursor;
        while (activityVersions.size > 512) activityVersions.delete(activityVersions.values().next().value);
        const eventChanges = entries.filter((entry) => entry.type.startsWith('event.'));
        if (eventChanges.length) events.refreshActivity(eventChanges);
        if (entries.some((entry) => entry.type.startsWith('message.'))) {
          refreshRecent();
          refreshOpenDetail();
        }
        if (result.hasMore) delay = 0;
      } catch (error) {
        delay = 5000;
        if (error.reason === 'activity-cursor-reset' || error.status === 401 || error.status === 403) {
          activityCursor = null;
          activityVersions.clear();
          beams.clear();
          if (error.reason === 'activity-cursor-reset') delay = 0;
        }
        if (!activityReady) {
          activityReady = true;
          resetScope();
        }
      } finally {
        activityBusy = false;
        activityTimer = setTimeout(syncActivity, delay);
      }
    }

    function page(limit, query = {}, before) {
      const params = new URLSearchParams({ layer: scope.value ? 'project' : 'workspace', includeDrafts: 'true', limit, ...query });
      if (scope.value) params.set('project', scope.value);
      if (before) params.set('before', before);
      return request(`?${params}`);
    }

    function post(suffix, data, keepalive = false) {
      return request(suffix, { method: 'POST', keepalive,
        headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(data) });
    }

    function identity(endpoint) {
      const post = posts.get(endpoint?.postId);
      if (endpoint?.type !== 'session' && endpoint?.postId) {
        if (!post) return { name: endpoint.postId };
        return { name: post.name, project: post.project === scope.value ? '' : post.project };
      }
      return { name: endpoint?.sessionId || endpoint?.id || '—', project: post?.project === scope.value ? '' : post?.project };
    }

    function address(endpoint) {
      const { name, project } = identity(endpoint);
      return project ? `${project} · ${name}` : name;
    }

    function makeCard(id) {
      const card = element('article', null, 'communication-message');
      card.dataset.messageId = id;
      const route = element('span', null, 'communication-route');
      const direction = element('span', '→', 'communication-direction');
      direction.setAttribute('aria-hidden', 'true');
      route.append(element('span', null, 'communication-identity'), direction, element('span', null, 'communication-identity'),
        element('span', '待确认投递', 'tag-sub communication-draft-badge'));
      const open = cardButton(route);
      open.addEventListener('click', () => openDetail(id));
      const action = element('button', null, 'blk-all blk-ico communication-card-control');
      action.type = 'button';
      action.addEventListener('click', () => actOnCard(id, card.closest('dialog') ? byId('history-status') : byId('status')));
      card.append(open, action);
      return card;
    }

    function paintCard(card) {
      const id = card.dataset.messageId;
      const record = records.get(id);
      const receipt = controls.get(id)?.receipt;
      const control = receipt?.control || record.control;
      const state = receipt?.state || record.state;
      const deliveryState = receipt?.deliveryState || record.deliveryState;
      const paused = receipt?.control?.paused ?? record.paused;
      const [open, action] = card.children;
      const [heading, tags, summary] = open.children;
      const [sender, , receiver, draft] = heading.children;
      const from = paintIdentity(sender, identity(record.from));
      const to = paintIdentity(receiver, identity(record.to));
      draft.hidden = record.kind !== 'draft';
      const route = `${from} → ${to}`;
      const status = paused ? '投递已暂停' : deliveryState === 'uncertain' ? stateName(deliveryState) : stateName(state);
      const names = paintTags(tags, record.tags);
      summary.textContent = record.summary || '';
      summary.hidden = !record.summary;
      open.dataset.tip = [route, status, ...names].join(' · ');
      open.setAttribute('aria-label', `查看消息 ${route} · ${status}`);
      card.toggleAttribute('data-draft', record.kind === 'draft');
      card.toggleAttribute('data-unconfirmed', state !== 'acknowledged');
      action.hidden = !control?.canPause && !control?.canResume;
      action.disabled = writes.has(id) || activeDetail?.id === id;
      const label = control?.canResume ? '继续投递' : '暂停投递';
      iconAction(action, control?.canResume ? 'play' : 'pause', label, `${label} ${route}`);
    }

    function render(container, ids) {
      const previous = new Map([...container.children].map((child) => [child.dataset.messageId, child]));
      for (const [index, id] of ids.entries()) {
        const card = previous.get(id) || makeCard(id);
        if (container.children[index] !== card) container.insertBefore(card, container.children[index] || null);
        previous.delete(id);
        paintCard(card);
      }
      for (const card of previous.values()) card.remove();
    }

    function paintVisibleId(id) {
      for (const node of [...recent.children, ...grid.children]) {
        if (node.dataset.messageId === id) paintCard(node);
      }
    }

    function remember(list) {
      for (const item of list) {
        const prior = records.get(item.messageId);
        if (prior && prior.updatedAt > item.updatedAt) continue;
        records.set(item.messageId, item);
        const known = controls.get(item.messageId)?.receipt;
        if (known && (known.state !== item.state || known.deliveryState !== item.deliveryState ||
            known.control.revision !== item.control?.revision)) controls.delete(item.messageId);
      }
    }

    function newer(first, second) {
      const firstAt = first.cardAt || first.createdAt;
      const secondAt = second.cardAt || second.createdAt;
      return firstAt > secondAt || (firstAt === secondAt && first.messageId > second.messageId);
    }

    function paintRecent(animate = false) {
      const ids = [...new Set([...recentHead, ...recentOlder])];
      renderStrip(recent, () => render(recent, ids), animate);
    }

    function loadRecentOlder() {
      if (!recentCursor || recentPaging) return false;
      recentPaging = true;
      hasPagedRecent = true;
      const ticket = scopeGeneration;
      page(24, {}, recentCursor).then((result) => {
        if (ticket !== scopeGeneration) return;
        remember(result.messages);
        recentOlder.push(...result.messages.map((item) => item.messageId));
        recentCursor = result.nextCursor;
        paintRecent();
      }).catch((error) => {
        if (ticket === scopeGeneration) byId('status').textContent = describe(error);
      }).finally(() => { if (ticket === scopeGeneration) recentPaging = false; });
      return true;
    }

    function paintMessageHistory(animate = false) {
      updateHistory(scroll, () => render(grid, historyIds), animate);
    }

    function syncMessageHistory(messages) {
      if (!history.open) return;
      const ids = messages.filter(matches).map((item) => item.messageId);
      const hasNew = ids.some((id) => !historyIds.includes(id) &&
        (!historyIds.length || newer(records.get(id), records.get(historyIds.at(-1)))));
      if (hasNew && scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight > 6) showLatest(true);
      historyIds = [...new Set([...historyIds, ...ids])].filter((id) => matches(records.get(id)))
        .sort((a, b) => a === b ? 0 : newer(records.get(a), records.get(b)) ? 1 : -1);
      paintMessageHistory(hasNew);
      if (historyIds.length && !historyBusy) byId('history-status').textContent = '';
    }

    async function refreshRecent() {
      if (recentRequest) return;
      const ticket = { scopeGeneration };
      recentRequest = ticket;
      const status = byId('status');
      try {
        const result = await page(24);
        if (recentRequest !== ticket || ticket.scopeGeneration !== scopeGeneration) return;
        const messages = result.messages;
        remember(messages);
        const total = result.totals?.total;
        const count = byId('message-count');
        count.textContent = Number.isSafeInteger(total) ? `消息 ${numberFormat.format(total)}` : '消息 —';
        count.dataset.tip = Number.isSafeInteger(total) ? `正式消息 ${result.totals.messages} · 待确认草稿 ${result.totals.pendingDrafts}` : '';
        const head = messages.map((item) => item.messageId);
        const last = messages.at(-1);
        const dropped = new Set(recentHead.filter((id) => !head.includes(id) &&
          (!result.nextCursor || (last && newer(records.get(id), last)))));
        if (hasPagedRecent) recentOlder = [...new Set([...recentHead, ...recentOlder])]
          .filter((id) => !head.includes(id) && !dropped.has(id));
        else recentCursor = result.nextCursor;
        recentHead = head;
        paintRecent(recentLoaded);
        recentLoaded = true;
        status.textContent = messages.length ? '' : '此范围暂无消息';
        historyIds = historyIds.filter((id) => !dropped.has(id));
        syncMessageHistory(messages);
        pruneRecords();
      } catch (error) {
        if (recentRequest !== ticket || ticket.scopeGeneration !== scopeGeneration) return;
        recentLoaded = false;
        if ([401, 403, 404].includes(error.status)) {
          byId('message-count').textContent = '消息 —';
          byId('message-count').dataset.tip = '';
          pushMotions.get(recent)?.stop();
          pushMotions.get(scroll)?.stop();
          render(recent, []);
          render(grid, []);
          recentHead = [];
          recentOlder = [];
          recentCursor = null;
          hasPagedRecent = false;
          historyIds = [];
          records.clear();
          controls.clear();
        }
        status.textContent = describe(error);
      } finally {
        if (recentRequest === ticket) recentRequest = null;
      }
    }

    function showLatest(hasNew = false) {
      latest.toggleAttribute('data-new-messages', hasNew);
      iconAction(latest, 'latest', hasNew ? '有新消息 · 返回最新' : '返回最新');
    }

    function matches(item) {
      if (!item) return false;
      if (filters.postId && ![item.from?.postId, item.to?.postId].includes(filters.postId)) return false;
      if (filters.sessionId && ![item.from?.sessionId, item.to?.sessionId].includes(filters.sessionId)) return false;
      if (filters.state && item.state !== filters.state) return false;
      return !filters.receipt || (item.kind !== 'draft' && ((item.state === 'acknowledged') === (filters.receipt === 'confirmed')));
    }

    function pruneRecords() {
      const retained = new Set([...Array.from(recent.children, (card) => card.dataset.messageId), ...historyIds, ...writes, activeDetail?.id]);
      for (const id of records.keys()) {
        if (retained.has(id)) continue;
        records.delete(id);
        controls.delete(id);
      }
    }

    async function loadHistory(before) {
      if (historyBusy) return;
      const ticket = historyGeneration;
      const status = byId('history-status');
      historyBusy = true;
      older.disabled = true;
      status.textContent = '正在读取消息…';
      try {
        const result = await page(100, filters, before);
        if (ticket !== historyGeneration || !history.open) return;
        remember(result.messages);
        const ids = result.messages.map((item) => item.messageId).reverse();
        historyIds = before ? [...new Set([...ids, ...historyIds])] : ids;
        cursor = result.nextCursor;
        paintMessageHistory();
        if (!before) syncMessageHistory(recentHead.map((id) => records.get(id)).filter(Boolean));
        if (!before) scroll.scrollTop = scroll.scrollHeight;
        older.hidden = !cursor;
        if (!before) showLatest();
        status.textContent = historyIds.length ? '' : '没有符合条件的消息';
      } catch (error) {
        if (ticket !== historyGeneration || !history.open) return;
        status.textContent = describe(error);
        if (!before || [401, 403].includes(error.status)) {
          historyIds = [];
          render(grid, []);
          older.hidden = true;
        }
      } finally {
        if (ticket === historyGeneration) {
          historyBusy = false;
          older.disabled = false;
        }
      }
    }

    async function readReceipt(id) {
      const scopeAtStart = scopeGeneration;
      const receipt = await request(`/${encodeURIComponent(id)}/delivery`);
      if (scopeGeneration === scopeAtStart && records.has(id)) {
        const known = controls.get(id)?.receipt;
        if (!known || known.control.revision <= receipt.control.revision) {
          controls.set(id, { receipt });
          paintVisibleId(id);
        }
      }
      return receipt;
    }

    function operationId() {
      return `hub-${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    }

    async function writeControl(id, action, revision, keepalive = false) {
      const operation = operationId();
      try {
        return await post(`/${encodeURIComponent(id)}/${action}`, { expectedRevision: revision, operationId: operation }, keepalive);
      } catch (error) {
        if (keepalive || (error.status && error.status < 500)) throw error;
        const receipt = await readReceipt(id).catch(() => null);
        const recorded = receipt?.timeline.find((entry) => entry.control?.operationId === operation);
        if (!recorded) throw error;
        return { changed: true, control: { ...receipt.control, revision: recorded.control.revision } };
      }
    }

    async function actOnCard(id, status) {
      if (writes.has(id) || activeDetail?.id === id) return;
      const control = controls.get(id)?.receipt?.control || records.get(id)?.control;
      const action = control?.canResume ? 'resume' : control?.canPause ? 'pause' : null;
      if (!action) return;
      writes.add(id);
      paintVisibleId(id);
      status.textContent = '';
      try {
        await writeControl(id, action, control.revision);
      } catch (error) {
        status.textContent = describe(error);
      } finally {
        const receipt = await readReceipt(id).catch(() => null);
        if (!receipt) controls.delete(id);
        writes.delete(id);
        paintVisibleId(id);
      }
    }

    function paintDetail(view) {
      if (activeDetail !== view) return;
      const item = view.message;
      const receipt = view.receipt;
      const state = receipt?.state || item.state;
      const route = detailRoute(address(item.from), address(item.to));
      const timeline = element('ol', null, 'communication-timeline');
      for (const entry of receipt?.timeline || []) {
        const proof = evidence.get(entry.evidenceKind) || entry.evidenceKind;
        timeline.append(element('li', `${time(entry.recordedAt)} · ${stateName(entry.state)}${proof ? ` · ${proof}` : ''}`));
      }
      const stateText = state === 'acknowledged' ? '接收会话已确认' : '尚未确认接收';
      const deliveryState = receipt?.deliveryState || item.deliveryState;
      const deliveryText = receipt?.control?.paused ? '投递已暂停' : stateName(deliveryState || state);
      const method = methods.get(receipt?.actualDeliveryMethod);
      const parties = detailSection('收发与状态', route, element('p', stateText, state !== 'acknowledged' ? 'communication-unconfirmed' : ''),
        detailFacts([['消息状态', stateName(state)], ['投递状态', deliveryText], ['实际投递方式', method || '暂无可用证据'],
          ['实际接收会话', receipt?.receiverSessionId],
          ['原收件地址', item.routing?.mode === 'via-project-main' && item.routing.intendedTarget ? address(item.routing.intendedTarget) : null],
          ['原消息', item.forwardOfMessageId], ['转投消息', receipt?.forwardedMessageId]]),
        element('p', item.messageId, 'communication-detail-id'));
      const body = detailSection('消息正文', element('div', item.text ?? '正文不可用', 'communication-body-text communication-setting-row'));
      byId('detail-content').replaceChildren(parties, body, ...(timeline.childElementCount ? [detailSection('投递记录', timeline)] : []));
      confirm.textContent = receipt?.control?.canResume ? '确认并继续投递' : '确认';
      confirm.disabled = view.busy;
    }

    function paintDraft(view) {
      if (activeDetail !== view) return;
      const { draft, editing } = view;
      const body = byId('detail-content');
      const route = detailRoute(address(draft.sender), address(draft.target));
      const content = element('div', draft.text, 'communication-body-text communication-setting-row');
      const editorSection = detailSection('消息正文', content);
      body.replaceChildren(detailSection('收发与状态', route, element('p', stateName(draft.status), 'communication-unconfirmed'),
        element('p', draft.messageId, 'communication-detail-id')), editorSection);
      if (editing) {
        const form = element('form', null, 'communication-draft-edit');
        const editor = element('textarea');
        editor.value = editing.text;
        editor.required = true;
        editor.setAttribute('aria-label', '消息正文');
        editor.disabled = view.busy;
        editor.addEventListener('input', () => { editing.text = editor.value; });
        const actions = element('div');
        const cancel = element('button', '取消编辑', 'blk-all');
        cancel.type = 'button';
        cancel.disabled = view.busy;
        cancel.addEventListener('click', () => { view.editing = null; detailStatus.textContent = ''; paintDraft(view); });
        const save = element('button', '保存正文', 'blk-all');
        save.type = 'submit';
        save.disabled = view.busy || !draft.review?.canEdit || editing.revision !== draft.review.revision;
        actions.append(cancel, save);
        form.append(editor, actions);
        form.addEventListener('submit', (event) => { event.preventDefault(); actOnDraft('draft'); });
        content.replaceWith(form);
      } else if (draft.review?.canEdit) {
        const edit = iconAction(element('button', null, 'blk-all blk-ico'), 'edit', '编辑正文');
        edit.type = 'button';
        edit.disabled = view.busy;
        edit.addEventListener('click', () => {
          view.editing = { text: draft.text, original: draft.text, revision: draft.review.revision };
          paintDraft(view);
          body.querySelector('textarea')?.focus();
        });
        editorSection.firstElementChild.append(edit);
      }
      confirm.textContent = draft.review?.canConfirm ? '确认投递' : '确认';
      confirm.disabled = view.busy || Boolean(editing);
      reject.hidden = !draft.review?.canReject;
      reject.disabled = view.busy || Boolean(editing);
    }

    async function actOnDraft(action) {
      const view = activeDetail;
      const review = view?.draft?.review;
      if (!review || view.busy) return;
      const edit = action === 'draft';
      if ((edit && (!review.canEdit || view.editing?.revision !== review.revision)) ||
          (action === 'confirm-send' && !review.canConfirm) || (action === 'reject-send' && !review.canReject)) return;
      const payload = edit ? { expectedRevision: review.revision, text: view.editing.text } : { expectedRevision: review.revision };
      view.busy = true;
      detailStatus.textContent = '正在提交…';
      paintDraft(view);
      const target = `/${encodeURIComponent(view.id)}`;
      try {
        const result = await post(`${target}/${action}`, payload);
        recentRequest = null;
        historyGeneration++;
        historyBusy = false;
        older.disabled = false;
        view.editing = null;
        view.draft = result;
        detailStatus.textContent = '';
        if (edit) {
          view.busy = false;
          const record = records.get(view.id);
          if (record) remember([{ ...record, summary: [...result.text].slice(0, 160).join(''), updatedAt: result.updatedAt, review: result.review }]);
          paintDraft(view);
          if (view.leave) await closeDetail(false);
        } else {
          if (result.status === 'confirmed') {
            const formal = await request(target).catch(() => null);
            if (formal) remember([formal.message]);
          }
          if (result.status === 'rejected') {
            historyIds = historyIds.filter((id) => id !== view.id);
            recentHead = recentHead.filter((id) => id !== view.id);
            recentOlder = recentOlder.filter((id) => id !== view.id);
            paintRecent();
          }
          view.busy = false;
          await closeDetail(false);
        }
        historyIds = historyIds.filter((id) => matches(records.get(id)));
        paintMessageHistory();
        paintVisibleId(view.id);
        refreshRecent();
      } catch (error) {
        const latest = await request(`${target}/draft`).catch(() => null);
        view.draft = latest || view.draft;
        view.busy = false;
        view.leave = false;
        detailStatus.textContent = view.editing && latest?.revision !== view.editing.revision
          ? `${describe(error)}。当前输入已保留，请核对后重新编辑。` : describe(error);
        paintDraft(view);
        refreshRecent();
      }
    }

    async function openDetail(id) {
      if (activeDetail || writes.has(id)) return;
      const view = { id, busy: true, ownedRevision: null };
      activeDetail = view;
      detailStatus.textContent = '正在读取消息正文与投递状态…';
      byId('detail-content').replaceChildren();
      confirm.textContent = '确认';
      confirm.disabled = true;
      reject.hidden = true;
      detail.showModal();
      paintVisibleId(id);
      try {
        if (records.get(id)?.kind === 'draft') {
          view.draft = await request(`/${encodeURIComponent(id)}/draft`);
          return;
        }
        const result = await request(`/${encodeURIComponent(id)}`);
        view.message = result.message;
        if (view.leave) return;
        view.receipt = await readReceipt(id);
        if (view.leave || !view.receipt.control.canPause) return;
        detailStatus.textContent = '正在请求暂停投递…';
        const paused = await writeControl(id, 'pause', view.receipt.control.revision);
        if (paused.changed) view.ownedRevision = paused.control.revision;
        view.receipt = { ...view.receipt, control: paused.control };
        view.receipt = await readReceipt(id).catch(() => view.receipt);
      } catch (error) {
        view.failure = describe(error);
        if (view.receipt) view.receipt = await readReceipt(id).catch(() => null);
      } finally {
        view.busy = false;
        detailStatus.textContent = view.failure || '';
        if (view.draft) paintDraft(view);
        else if (view.message) paintDetail(view);
        else confirm.disabled = false;
        if (view.leave) await closeDetail(false);
      }
    }

    async function closeDetail(continueDelivery) {
      const view = activeDetail;
      if (!view) return;
      if (view.busy) {
        if (!continueDelivery) view.leave = true;
        return;
      }
      if (view.editing && view.editing.text !== view.editing.original && !window.confirm('正文还有未保存的修改。放弃修改并关闭？')) return;
      const control = view.receipt?.control;
      const owned = !control || (control.paused && control.revision === view.ownedRevision) ? view.ownedRevision : null;
      const revision = continueDelivery && control?.canResume ? control.revision : owned;
      if (revision != null) {
        view.busy = true;
        confirm.disabled = true;
        detailStatus.textContent = '正在请求继续投递…';
        try {
          await writeControl(view.id, 'resume', revision);
          view.ownedRevision = null;
          await readReceipt(view.id).catch(() => controls.delete(view.id));
        } catch (error) {
          view.receipt = await readReceipt(view.id).catch(() => null);
          const latest = view.receipt?.control;
          if (latest && (!latest.paused || latest.revision !== revision)) view.ownedRevision = null;
          view.busy = false;
          view.leave = false;
          detailStatus.textContent = describe(error);
          paintDetail(view);
          return;
        }
      }
      activeDetail = null;
      detail.close();
      byId('detail-content').replaceChildren();
      paintVisibleId(view.id);
    }

    async function refreshOpenDetail() {
      const view = activeDetail;
      if (view?.draft && !view.busy && !view.editing) {
        const draft = await request(`/${encodeURIComponent(view.id)}/draft`).catch(() => null);
        if (draft && activeDetail === view && !view.busy && !view.editing && draft.revision > view.draft.revision) {
          view.draft = draft;
          paintDraft(view);
        }
        return;
      }
      if (!view?.message || view.busy) return;
      try {
        const receipt = await readReceipt(view.id);
        if (activeDetail === view && !view.busy && (view.receipt?.control.revision ?? -1) <= receipt.control.revision) {
          if (view.receipt && view.receipt.updatedAt === receipt.updatedAt && view.receipt.control.revision === receipt.control.revision &&
              view.receipt.state === receipt.state && view.receipt.timeline.length === receipt.timeline.length) return;
          view.receipt = receipt;
          paintDetail(view);
        }
      } catch (error) {
        if (activeDetail === view && !view.busy) detailStatus.textContent = describe(error);
      }
    }

    function resetScope() {
      scopeGeneration++;
      historyGeneration++;
      recentLoaded = false;
      recentRequest = null;
      recentCursor = null;
      recentHead = [];
      recentOlder = [];
      recentPaging = false;
      hasPagedRecent = false;
      historyBusy = false;
      historyIds = [];
      cursor = null;
      pushMotions.get(recent)?.stop();
      pushMotions.get(scroll)?.stop();
      render(recent, []);
      recent.scrollLeft = 0;
      render(grid, []);
      records.clear();
      controls.clear();
      byId('message-count').textContent = '消息 —';
      byId('message-count').dataset.tip = '';
      byId('history-scope').textContent = scopeLabel.textContent;
      byId('status').textContent = '正在读取消息…';
      if (activityReady) refreshRecent();
      events.resetScope(activityReady);
      if (history.open && activityReady) { loadHistory(); loadSetting(); loadTopology(); }
    }

    function chooseScope(project) {
      const changed = scope.value !== project;
      scope.value = project;
      scopeLabel.textContent = project || '整个体系';
      for (const button of scopeMenu.children) button.toggleAttribute('aria-current', button.dataset.project === project);
      scopeMenu.querySelector('[aria-current]')?.setAttribute('aria-current', 'true');
      if (changed) resetScope();
    }

    function setWorkspace(workspace) {
      posts.clear();
      for (const row of workspace.posts || []) {
        if (row.postId) posts.set(row.postId, { name: row.name || row.domain || row.key || row.postId, project: row.project });
      }
      const projects = (workspace.projects || []).filter((project) => project?.name && !project.isSystem);
      const key = JSON.stringify(projects.map((project) => project.name));
      if (key === projectKey) return;
      const names = ['', ...projects.map((project) => project.name)];
      scopeMenu.replaceChildren(...names.map((project) => {
        const button = element('button', project || '整个体系');
        button.dataset.project = project;
        button.type = 'button';
        button.addEventListener('click', () => {
          if (scopeMenu.matches(':popover-open')) scopeMenu.hidePopover();
          chooseScope(project);
          scope.focus();
        });
        return button;
      }));
      chooseScope(names.includes(scope.value) ? scope.value : '');
      projectKey = key;
    }

    function settingScope() {
      return scope.value ? { level: 'project', project: scope.value } : { level: 'global' };
    }

    const topologyNames = { star: '星形拓扑', hybrid: '混合拓扑', mesh: '网状拓扑' };
    function showTopology(result, notice = '') {
      const source = { deployment: '部署默认', 'deployment-project': '部署项目配置', global: '全局配置', project: '项目配置' }[result.inheritedFrom];
      const options = result.allowedModes.filter((mode) => Object.hasOwn(topologyNames, mode))
        .map((mode) => new Option(topologyNames[mode], mode));
      topologySetting.replaceChildren(...options);
      topologySetting.value = result.effectiveMode;
      topologySetting.disabled = result.canEdit !== true;
      topologyRevision = result.revision;
      byId('route-status').textContent = [notice, `当前生效 · ${topologyNames[result.effectiveMode] || '未知'}`,
        source, !result.canEdit && '当前身份仅可查看'].filter(Boolean).join(' · ');
    }

    async function loadTopology(notice = '') {
      const ticket = ++topologyRequest;
      topologyRevision = null;
      topologySetting.disabled = true;
      topologySetting.replaceChildren(new Option('读取中', ''));
      byId('route-status').textContent = notice;
      try {
        const result = await requestUser('settings/topology', `?${new URLSearchParams(settingScope())}`);
        if (ticket === topologyRequest && history.open) showTopology(result, notice);
      } catch (error) {
        if (ticket === topologyRequest && history.open) {
          topologySetting.replaceChildren(new Option('暂不可用', ''));
          byId('route-status').textContent = describe(error);
        }
      }
    }

    topologySetting.addEventListener('change', async () => {
      if (topologyRevision == null) return;
      const ticket = ++topologyRequest;
      const input = { ...settingScope(), mode: topologySetting.value, expectedRevision: topologyRevision };
      topologySetting.disabled = true;
      byId('route-status').textContent = '正在保存…';
      try {
        const result = await requestUser('settings/topology', '', { method: 'POST',
          headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(input) });
        if (ticket === topologyRequest && history.open) showTopology(result, '已保存');
      } catch (error) {
        if (ticket === topologyRequest && history.open) {
          if (error.reason === 'topology-revision-conflict' && error.details?.allowedModes) showTopology(error.details, describe(error));
          else await loadTopology(describe(error));
        }
      }
    });

    function showSetting(result, notice = '') {
      const source = { default: '默认值', global: '全局配置', project: '项目配置' }[result.inheritedFrom];
      const configured = result.overrides?.[result.level];
      setting.options[0].textContent = `${result.inheritedFrom === 'default' ? '默认' : '继承'}${result.mode === 'confirm' ? '开启' : '关闭'}`;
      setting.value = configured || '';
      setting.disabled = result.canManage !== true;
      byId('settings-status').textContent = [notice, source && `生效来源 · ${source}`,
        result.canManage !== true && '当前身份仅可查看'].filter(Boolean).join(' · ');
    }

    async function loadSetting(notice = '') {
      const ticket = scopeGeneration;
      const status = byId('settings-status');
      setting.options[0].textContent = '读取中';
      setting.value = '';
      setting.disabled = true;
      status.textContent = notice;
      try {
        const result = await request(`/send-confirmation?${new URLSearchParams(settingScope())}`);
        if (ticket === scopeGeneration && history.open) showSetting(result, notice);
      } catch (error) {
        if (ticket === scopeGeneration && history.open) {
          setting.options[0].textContent = '暂不可用';
          status.textContent = notice || describe(error);
        }
      }
    }

    setting.addEventListener('change', async () => {
      const ticket = scopeGeneration;
      const mode = setting.value;
      setting.disabled = true;
      setting.value = '';
      setting.options[0].textContent = '正在保存';
      try {
        const result = await post('/send-confirmation', { ...settingScope(), mode });
        if (ticket === scopeGeneration && history.open) showSetting(result, '已保存');
      } catch (error) {
        if (ticket === scopeGeneration && history.open) await loadSetting(describe(error));
      }
    });

    bindRecentStrip(recent, loadRecentOlder);
    bindHistoryScrollbar(scroll);
    setWorkspace({});
    byId('history-open').addEventListener('click', () => {
      history.showModal();
      if (!activityReady) return;
      loadHistory();
      loadSetting();
      loadTopology();
      events.openHistory();
    });
    history.addEventListener('close', () => {
      pushMotions.get(scroll)?.stop();
      topologyRequest++;
      historyGeneration++;
      historyBusy = false;
      historyIds = [];
      cursor = null;
      render(grid, []);
      older.hidden = true;
      pruneRecords();
    });
    const filterForm = byId('filters');
    bindFilter(byId('message-filter-toggle'), filterForm, '消息');
    filterForm.elements.namedItem('pending').addEventListener('change', (event) => {
      filterForm.elements.namedItem('receipt').disabled = event.target.checked;
    });
    filterForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const form = new FormData(event.currentTarget);
      filters = {};
      const id = String(form.get('addressId') || '').trim();
      if (id) filters[form.get('addressType')] = id;
      if (form.has('pending')) filters.state = 'pending-confirmation';
      else if (form.get('receipt')) filters.receipt = form.get('receipt');
      historyGeneration++;
      historyBusy = false;
      loadHistory();
    });
    older.addEventListener('click', () => { if (cursor) loadHistory(cursor); });
    scroll.addEventListener('scroll', () => {
      if (cursor && scroll.scrollTop < 8 && scroll.scrollHeight > scroll.clientHeight) loadHistory(cursor);
    }, { passive: true });
    byId('latest').addEventListener('click', () => loadHistory());
    byId('detail-close').addEventListener('click', () => closeDetail(false));
    confirm.addEventListener('click', () => {
      if (activeDetail?.draft?.review?.canConfirm) actOnDraft('confirm-send');
      else closeDetail(true);
    });
    reject.addEventListener('click', () => actOnDraft('reject-send'));
    detail.addEventListener('cancel', (event) => { event.preventDefault(); closeDetail(false); });
    window.addEventListener('pagehide', () => {
      if (activeDetail?.ownedRevision != null && !activeDetail.busy) {
        writeControl(activeDetail.id, 'resume', activeDetail.ownedRevision, true).catch(() => {});
      }
    });

    attachSplitter(panel, byId('split'));
    panel.hidden = false;
    byId('split').hidden = false;
    events.resetScope(false);
    syncActivity();
    setInterval(() => {
      if (!activityReady || document.visibilityState !== 'visible') return;
      refreshRecent();
      refreshOpenDetail();
    }, 5000);
    setInterval(() => { if (activityReady && document.visibilityState === 'visible') events.refreshRecent(); }, 15000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') syncActivity();
      else { clearTimeout(activityTimer); beams.clear(); }
    });
    return { setWorkspace };
  }

  function attachSplitter(panel, split) {
    const lanes = panel.querySelector('.communication-lanes');
    const resize = (height) => {
      const max = Math.max(154, panel.parentElement.clientHeight - panel.offsetHeight + lanes.offsetHeight - 114);
      panel.style.setProperty('--communication-height', `${Math.round(Math.min(max, Math.max(154, height)))}px`);
    };
    let drag = null;
    split.addEventListener('pointerdown', (event) => {
      if (event.button !== 0) return;
      drag = { id: event.pointerId, y: event.clientY, height: lanes.offsetHeight };
      split.setPointerCapture(event.pointerId);
      event.preventDefault();
    });
    split.addEventListener('pointermove', (event) => {
      if (drag?.id === event.pointerId) resize(drag.height + drag.y - event.clientY);
    });
    split.addEventListener('lostpointercapture', () => { drag = null; });
    split.addEventListener('dblclick', () => panel.style.removeProperty('--communication-height'));
    split.addEventListener('keydown', (event) => {
      if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
      event.preventDefault();
      resize(lanes.offsetHeight + (event.key === 'ArrowUp' ? 24 : -24));
    });
    window.addEventListener('resize', () => {
      if (panel.style.getPropertyValue('--communication-height')) resize(lanes.offsetHeight);
    });
  }

  window.dshCommunicationView = { mount, drawBeams, beamColors, beamLife };
})();
