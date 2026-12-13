(() => {
  'use strict';

  const path = '/api/dsh-domain-bridge/communication/v1';
  const states = new Map(Object.entries({
    accepted: '内核已收单', delivered: '宿主接收或会话领取', visible: '会话内容可见',
    acknowledged: '接收会话已确认', failed: '投递失败', cancelled: '投递已取消', uncertain: '投递结果待核实',
    queued: '等待投递', claimed: '投递作业已领取', submitting: '正在提交给宿主',
    paused: '投递已暂停', resumed: '投递已恢复', edited: '正文已修改', archived: '已归档',
    'pending-confirmation': '待确认投递', confirmed: '已确认投递', rejected: '已拒绝投递',
  }));
  const evidence = new Map(Object.entries({
    'inbox-tool': '接收会话通过工具领取', 'session-log': '接收会话日志',
    'host-call': '宿主已接受投递调用', 'restart-reconcile': '重启后完成对账', 'agent-ack': '接收会话主动确认',
  }));
  const failures = new Map(Object.entries({
    'host-owner-required': '当前页面没有 DSH 所有者身份。请登录或从 DSH 内打开体系总览。',
    'message-scope-denied': '没有查看此范围的权限',
    'message-not-found': '消息已不可访问',
    'delivery-control-revision-conflict': '投递状态已变化，请按最新状态操作',
    'delivery-outside-pause-boundary': '投递已越过可控边界',
    'delivery-outside-cancel-boundary': '投递已越过内核取消边界',
    'message-edit-requires-pause': '只能编辑仍在内核暂停的消息',
    'message-not-archivable': '当前投递状态不支持归档',
    'communication-gateway-unavailable': '通信网关暂不可用',
    'invalid-message-cursor': '历史位置已失效，请返回最新记录',
    'message-draft-not-found': '草稿已不可访问',
    'message-draft-manage-denied': '没有审核此草稿的权限',
    'message-draft-revision-conflict': '草稿已被更新，请查看最新内容',
    'message-draft-route-changed': '草稿的路由已变化，请拒绝旧草稿后重新发送',
    'message-draft-closed': '草稿已处理，请查看最新状态',
    'send-confirmation-settings-denied': '没有操作此范围设置的权限',
    'event-scope-denied': '没有查看此范围事件的权限',
    'event-archive-denied': '没有归档此事件的权限',
    'event-not-found': '事件已不可访问',
    'invalid-event-cursor': '事件历史位置已失效，请重新查询',
    'invalid-trace-cursor': '通知历史位置已失效，已回到最新通知',
    'invalid-event-date': '请选择有效的本机日期',
    'approval-not-found': '当前身份无权查看此范围的审批',
    'approval-not-pending': '该审批已处理或关闭',
    'approval-source-closed': '请求已过期，或发起岗位已换任',
    'approval-settings-denied': '当前身份无权访问此项目的审批设置',
    'approval-revision-conflict': '审批设置已变化，请核对最新设置后再修改',
    'topology-settings-denied': '当前身份无权访问路由拓扑设置',
    'topology-revision-conflict': '拓扑已被修改，已刷新至最新配置',
    'event-delivery-settings-denied': '当前身份无权访问此项目的挂钩策略',
    'post-link-management-denied': '当前身份无权管理此项目的岗位直连',
    'post-link-target-denied': '只能直连两个本项目的有效普通岗位',
    'request-not-found': '在当前权限下无法查看该项目的提问',
    'request-already-answered': '该提问已被回答',
    'request-expired': '该提问已过期',
    'request-cancelled': '该提问已被取消',
    'request-source-stale': '来源会话已变化，无法提交答复',
  }));
  const methods = new Map(Object.entries({ followup: '跟进消息', inject: '会话注入', steer: '回合内补充', 'inbox-tool': '收件箱工具领取', 'codex-desktop': 'Codex 桌面跟进' }));
  const intentLabels = new Map(Object.entries({ task: '任务', context: '背景', correct: '纠偏', question: '提问', notice: '通知' }));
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

  /* 2026-12-12：点击弹窗外空白即可关闭。只认真正的背景点击——按下与抬起都在窗外，
     避免在窗内选文字拖到窗外松手时误关；窗内点到对话框自身的空白（内边距）不算。 */
  function bindBackdropDismiss(dialog, close) {
    if (!dialog) return;
    let armed = false;
    const outside = (event) => {
      const rect = dialog.getBoundingClientRect();
      return event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom;
    };
    dialog.addEventListener('pointerdown', (event) => {
      armed = event.target === dialog && outside(event);
    });
    dialog.addEventListener('pointercancel', () => { armed = false; });
    dialog.addEventListener('click', (event) => {
      if (!armed || event.target !== dialog || !outside(event)) { armed = false; return; }
      armed = false;
      close();
    });
  }

  function confirmAction(message) {
    if (document.querySelector('dialog.communication-confirmation[open]')) return Promise.resolve(false);
    const dialog = element('dialog', null, 'communication-dialog communication-detail communication-confirmation');
    dialog.setAttribute('aria-label', message);
    const form = element('form');
    form.method = 'dialog';
    const footer = element('footer');
    for (const [label, value] of [['返回', 'cancel'], ['确定', 'confirm']]) {
      const button = element('button', label, 'blk-all');
      button.value = value;
      button.autofocus = value === 'cancel';
      footer.append(button);
    }
    form.append(element('p', message, 'communication-detail-body'), footer);
    dialog.append(form);
    document.body.append(dialog);
    return new Promise((resolve) => {
      dialog.addEventListener('close', () => {
        resolve(dialog.returnValue === 'confirm');
        dialog.remove();
      }, { once: true });
      dialog.showModal();
    });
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

  function postTopology(origin, channel, value) {
    const frame = document.getElementById('spaceFrame');
    const target = new URL(origin || location.href).origin;
    frame?.contentWindow?.postMessage({ type: 'dsh-topology-highlight', channel, value }, target === 'null' ? '*' : target);
  }

  async function readPostHooks(origin, postId, signal = AbortSignal.timeout(6000)) {
    const query = postId ? `?${new URLSearchParams({ postId })}` : '';
    const response = await fetch(`${origin}${path}/post-hooks${query}`, {
      signal, cache: 'no-store', credentials: 'same-origin', headers: { accept: 'application/json' },
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const result = await response.json();
    if (!result.ok || (postId && result.postId !== postId) || !Array.isArray(result.relations)) throw new Error('Invalid post hooks response');
    return result.relations;
  }

  function postHookRows(relations, postName) {
    return relations.flatMap((relation) => {
      const { direction, from, to, kind, eventTypes: types } = relation;
      if (direction !== 'in' && direction !== 'out') return [];
      const endpoint = direction === 'out' ? to : from;
      const names = direction === 'in' && relation.sourcePostIds?.length ? relation.sourcePostIds.map(postName)
        : [endpoint?.postId ? postName(endpoint.postId) : endpoint?.project
          ? `项目 · ${endpoint.project}` : endpoint?.system ? '体系披露' : ''].filter(Boolean);
      if (!names.length) return [];
      const events = (types || []).map((type) => eventTypes.get(type) || type).join('、') || '所有匹配类型';
      return [[direction === 'out' ? '推送到' : '接收来自',
        [names.join('、'), events, kind === 'forwarded' ? '披露转推' : ''].filter(Boolean).join(' · ')]];
    });
  }

  async function requestUserAt(origin, resource, suffix = '', options = {}) {
    const response = await fetch(`${origin}${path}/${resource}${suffix}`, {
      cache: 'no-store', credentials: 'same-origin', headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(12_000), ...options,
    });
    const body = await response.json().catch(() => null);
    if (!response.ok || body?.ok !== true) {
      throw Object.assign(new Error(`HTTP ${response.status}`), { status: response.status, reason: body?.reason, details: body?.details });
    }
    return body;
  }

  function operationId() {
    return `hub-${Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  }

  /* 2026-12-12：岗位详情里的「事件推送」改为只读展示。
     分组列出「推送到」「接收自」，标明实际端点与事件类型；项目范围来源显示为「本项目事件」。
     新增与移除入口全部移到「消息流与事件流」二级菜单，这里不再提供下拉或按钮。 */
  function mountPostPushEditor(root, { postName }) {
    const list = element('div', null, 'post-push-list');
    const status = element('p', null, 'pd-note');
    status.setAttribute('role', 'status');
    root.append(list, status);
    let relations;
    let relationVersion;

    function rowsOf() {
      const groups = { out: [], in: [] };
      for (const relation of relations || []) {
        const side = relation.direction === 'out' ? 'out' : relation.direction === 'in' ? 'in' : null;
        if (!side) continue;
        const label = side === 'out'
          ? (relation.to?.postId ? postName(relation.to.postId) : relation.to?.system ? '体系范围' : '')
          : (relation.kind === 'project'
            ? (relation.sourcePostIds?.length ? relation.sourcePostIds.map(postName).join('、') : '项目内其他岗位')
            : relation.kind === 'forwarded' && relation.from?.project ? `披露转推 · ${relation.from.project}`
              : relation.sourcePostIds?.length ? relation.sourcePostIds.map(postName).join('、')
                : relation.from?.postId ? postName(relation.from.postId)
                  : relation.from?.system ? '体系披露' : '');
        if (!label) continue;
        const types = (relation.eventTypes || []).map((type) => eventTypes.get(type) || type).join('、') || '所有匹配类型';
        groups[side].push({ label, types });
      }
      return groups;
    }

    function paint() {
      const groups = rowsOf();
      list.replaceChildren(...[['out', '推送到'], ['in', '接收自']].map(([side, title]) => {
        const block = element('div', null, 'post-push-group');
        block.append(element('h5', title));
        const rows = groups[side];
        if (!rows.length) {
          block.append(element('p', '无', 'pd-note'));
          return block;
        }
        const items = element('ul');
        for (const row of rows) {
          const item = element('li');
          item.append(element('span', row.label, 'post-push-endpoint'), element('span', row.types, 'post-push-types'));
          items.append(item);
        }
        block.append(items);
        return block;
      }));
      status.textContent = relations === undefined ? '正在读取推送关系…'
        : relations === null ? '推送关系暂不可用。' : '';
    }

    paint();
    return {
      uses: (element) => root === element,
      update(next) {
        const version = JSON.stringify(next);
        if (version === relationVersion) return;
        relationVersion = version;
        relations = next;
        paint();
      },
    };
  }

  function messagePreview(record, receipt) {
    if (!record || record.kind === 'draft') return [];
    const state = receipt?.deliveryState || record.deliveryState;
    if (!['delivered', 'visible', 'acknowledged'].includes(state)) return [];
    const received = receipt?.received ?? record.received ?? state !== 'delivered';
    const from = record.from?.postId ? { postId: record.from.postId } : { sessionId: record.from?.sessionId };
    const to = record.to?.type === 'session'
      ? { sessionId: record.to.sessionId || record.to.id }
      : { postId: record.to?.postId };
    const tone = state === 'delivered' && !received ? 'yellow' : 'theme';
    const routes = [{ from, to, tone }];
    const sessionId = receipt?.receiverSessionId || record.to?.sessionId;
    if (received && to.postId && sessionId) routes.push({ from: to, to: { sessionId }, tone: 'theme' });
    return routes;
  }

  function bindCardPreview(root, resolve, publish) {
    let view = null;
    function clear() {
      if (!view) return;
      view.controller.abort();
      view = null;
      publish([]);
    }
    function start(event) {
      const card = event.target.closest('[data-message-id], [data-event-id]');
      if (!card || event.pointerType === 'touch' || view?.card === card ||
          (event.type === 'focusin' && !event.target.matches(':focus-visible'))) return;
      clear();
      const state = { card, controller: new AbortController() };
      view = state;
      const routes = resolve(card, state.controller.signal);
      if (Array.isArray(routes)) publish(routes);
      else Promise.resolve(routes).then((result) => {
        if (view === state && card.isConnected) publish(result);
      }).catch(() => { if (view === state) publish([]); });
    }
    function leave(event) {
      if (!view?.card.contains(event.relatedTarget)) clear();
    }
    root.addEventListener('pointerover', start);
    root.addEventListener('pointerout', leave);
    root.addEventListener('focusin', start);
    root.addEventListener('focusout', leave);
    root.addEventListener('click', clear);
    new MutationObserver(() => { if (view && !view.card.isConnected) clear(); })
      .observe(root, { childList: true, subtree: true });
    document.addEventListener('visibilitychange', () => { if (document.hidden) clear(); });
    return {
      clear,
      refreshMessage(card) {
        if (view?.card === card) publish(resolve(card, view.controller.signal));
      },
    };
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

  function tagRow(values) {
    const row = element('div', null, 'communication-tags communication-tag-row');
    paintTags(row, values);
    return row;
  }

  function paintDetailId(id) {
    const node = byId('detail-id');
    if (!node) return;
    node.textContent = id || '';
    node.hidden = !id;
    node.title = id || '';
  }

  /* 2026-12-12：收发关系是一个完整的视觉单元——两侧实体卡 + 中列「接收状态 / 箭头 / 实际投递方式」，
     不再是两块占满整行的大卡中间夹一个很小的箭头。 */
  function detailRoute(from, to, { stateText = '', waiting = true, methodText = '' } = {}) {
    const route = element('div', null, 'communication-detail-route');
    const party = (label, value) => {
      const box = element('div', null, 'communication-detail-party');
      box.append(element('small', label), element('b', value));
      return box;
    };
    const middle = element('div', null, 'communication-detail-link');
    middle.append(element('span', stateText, `communication-detail-receipt${waiting ? ' is-waiting' : ''}`));
    const arrow = element('span', '→', 'communication-detail-arrow');
    arrow.setAttribute('aria-hidden', 'true');
    middle.append(arrow, element('span', methodText || '暂无投递方式证据', 'communication-detail-method'));
    route.append(party('投递方', from), middle, party('接收方', to));
    return route;
  }

  /* 技术字段改成一排紧凑的键值小块，宽窗同行、窄窗自然换行。 */
  function detailMeters(entries) {
    const list = element('ul', null, 'communication-meters');
    for (const [label, value] of entries) {
      if (value == null || value === '') continue;
      const item = element('li');
      item.append(element('span', label), element('b', value));
      list.append(item);
    }
    return list;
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

  function mountEvents({ scope, history, address, identity, request, archive, operationId }) {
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
    const archiveButton = byId('event-archive');
    const archivedEvents = new Set();
    const previewItems = new WeakMap();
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
      for (const [index, item] of entries.filter(({ event }) => !archivedEvents.has(event.eventId)).entries()) {
        const id = item.event.eventId;
        const card = existing.get(id) || element('article', null, 'communication-message communication-event-card');
        if (!existing.has(id)) {
          card.dataset.eventId = id;
          const heading = element('span', null, 'communication-event-heading');
          heading.append(element('span', null, 'communication-identity'), element('span', null, 'communication-event-type'));
          card.append(cardButton(heading));
        }
        card.firstElementChild.onclick = () => openDetail(item);
        previewItems.set(card, item);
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
      const items = [...unique.values()].filter(({ event }) => !archivedEvents.has(event.eventId)).sort(compareEvents).reverse();
      const last = items.at(-1)?.event.eventId;
      updateHistory(scroll, () => renderEvents(grid, items), animate && grid.lastElementChild?.dataset.eventId !== last);
      if (!view.busy && !view.error) historyStatus.textContent = items.length ? '' : '所选日期暂无此类事件';
      const total = view.filtered ? items.length
        : Math.max(items.length, view.streams.reduce((sum, stream) =>
          sum + (Number.isSafeInteger(stream.totals?.dateTotal) ? stream.totals.dateTotal : stream.items.length), 0));
      byId('history-event-count').textContent = items.length ? `${numberFormat.format(total)} 件` : '';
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

    function factEntriesFor(item) {
      const { event, category } = item;
      const payload = event.payload || {};
      const entries = [['记录时间', time(event.recordedAt)], ['任务', payload.taskId],
        ['产物', payload.artifactId], ['版本', payload.version]];
      if (category === 'post') {
        entries.push(['岗位', payload.name], ['变更前会话', payload.previousOwner], ['变更后会话', payload.newOwner],
          ['岗位版本', [payload.prevRevision, payload.newRevision].filter(Number.isSafeInteger).join(' → ')]);
      }
      return entries;
    }

    /* 2026-12-12：事件详情与消息详情共用同一套标题、分区、正文与底部操作语言。
       身份区把来源岗位当主单元，事件类型作为辅助；技术字段收进紧凑键值块。 */
    function renderEventDetail(view) {
      const { item, relations, notifications } = view;
      const { event, category } = item;
      archiveButton.hidden = category !== 'work' || !view.control?.canArchive;
      archiveButton.disabled = view.archiveBusy === true;
      const content = event.payload?.summary || (category === 'post' ? summaryOf(item) : '此记录未附正文');
      const source = event.source?.postId ? address({ type: 'post', postId: event.source.postId }) : sourceOf(event);
      const identity = element('div', null, 'communication-event-identity');
      identity.append(element('strong', source || '未标注来源岗位', 'communication-event-source'),
        element('span', title(item), 'communication-event-kind'));
      byId('event-detail-id').textContent = event.eventId;
      byId('event-detail-id').hidden = !event.eventId;
      detailContent.replaceChildren(
        detailSection('事件身份', identity, detailMeters(factEntriesFor(item))),
        detailSection('事件内容', element('div', content, 'communication-body-reading')));
      if (category !== 'work') return;
      const related = detailSection('关联记录');
      const references = [
        ['来源消息', relations?.sourceMessageId], ['原始事件', relations?.sourceEvent?.eventId],
        ['已批准的体系披露', relations?.disclosureId], ['完成记录', relations?.completionEventId], ['依赖等待', relations?.dependency?.waitId],
        ...(relations?.dependency?.requirements || []).map(({ artifactId, version, readyEventId }) =>
          [`前置产物 ${artifactId} @ ${version}`, readyEventId]),
      ].filter(([, value]) => value);
      if (references.length) {
        related.append(detailMeters(references));
      } else {
        related.append(element('p', view.relationError || (relations ? '没有可展示的关联记录' : '正在读取关联记录…'), 'communication-status'));
      }
      const deliveries = detailSection('投递通知');
      if (notifications.length) {
        const rows = element('ul', null, 'communication-event-items');
        for (const notice of notifications) {
          const stage = notice.hookId ? '挂钩' : notice.waitId ? '依赖通知' : notice.stage === 'project-main' ? '主岗汇总' : '';
          const target = notice.targetPostId ? address({ type: 'post', postId: notice.targetPostId }) : '';
          const row = element('li');
          row.append(element('span', target || '未标注目标', 'communication-event-target'),
            element('span', [stage, stateName(notice.state), evidence.get(notice.evidenceKind)].filter(Boolean).join(' · '),
              'communication-event-delivery'));
          row.append(element('code', notice.notificationId, 'communication-detail-id'));
          rows.append(row);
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
        if (before && error.reason === 'invalid-trace-cursor') {
          await loadNotifications(view, null, true);
          if (detailState === view && !view.noticeError) view.noticeError = describe(error);
          return;
        }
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
      archiveButton.hidden = true;
      detail.showModal();
      if (item.category === 'post') { renderEventDetail(view); return; }
      detailStatus.textContent = '正在读取事件…';
      try {
        const result = await request(detailSuffix(view));
        if (detailState !== view) return;
        view.item = { ...item, event: result.event };
        view.control = result.control;
        detailStatus.textContent = view.control?.archived ? '已归档，仍可查看关联记录与投递通知。' : '';
      } catch (error) {
        if (detailState === view) detailStatus.textContent = describe(error);
        return;
      }
      const relationRequest = request(detailSuffix(view, '/relations')).then((response) => { view.relations = response; })
        .catch((error) => { view.relationError = describe(error); });
      await Promise.all([relationRequest, loadNotifications(view)]);
      if (detailState === view) renderEventDetail(view);
    }

    function removeArchived(ids) {
      if (!ids.length) return;
      for (const id of ids) archivedEvents.add(id);
      if (recentWindow) paintRecent();
      if (historyState) paintHistory(historyState, false);
      if (ids.includes(detailState?.item.event.eventId)) {
        detailState.control = { ...detailState.control, canArchive: false, archived: true };
        detailStatus.textContent = '已归档，仍可查看关联记录与投递通知。';
        renderEventDetail(detailState);
      }
      recentRequest = null;
    }

    archiveButton.addEventListener('click', async () => {
      const view = detailState;
      if (!view?.control?.canArchive || view.archiveBusy ||
          !await confirmAction('确定从事件流归档此事件？关联消息与投递通知仍可追溯。') || detailState !== view) return;
      view.archiveBusy = archiveButton.disabled = true;
      detailStatus.textContent = '正在归档…';
      try {
        const result = await archive(detailSuffix(view, '/archive'), { operationId: operationId(), confirmed: true });
        view.control = result.control;
        removeArchived([view.item.event.eventId]);
        refreshRecent();
      } catch (error) {
        const latest = await request(detailSuffix(view)).catch(() => null);
        if (latest?.control?.archived) {
          removeArchived([view.item.event.eventId]);
          refreshRecent();
        } else if (detailState === view) {
          if (latest?.control) view.control = latest.control;
          detailStatus.textContent = describe(error);
        }
      } finally {
        view.archiveBusy = false;
        if (detailState === view) renderEventDetail(view);
      }
    });

    function resetScope({ keepDetail = false } = {}) {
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
      if (!keepDetail) {
        detailState = null;
        if (detail.open) detail.close();
      }
      if (history.open) openHistory();
      refreshRecent();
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
      removeArchived(entries.filter((entry) => entry.type === 'event.changed' && entry.state === 'archived').map((entry) => entry.eventId));
      refreshRecent();
      refreshFilteredHistory();
      const view = detailState;
      if (view?.item.category === 'work' && !view.noticeBusy && entries.some((entry) => entry.eventId === view.item.event.eventId)) {
        loadNotifications(view, null, true);
      }
    }
    async function preview(card, signal) {
      const item = previewItems.get(card);
      if (item?.category !== 'work') return [];
      const { event } = item;
      const scope = event.scope;
      if (!scope || !['project', 'system'].includes(scope.layer)) return [];
      const routes = new Map();
      const target = { item, query: scope };
      const cursors = new Set();
      let before;
      do {
        const result = await request(detailSuffix(target, '/notifications', before ? { limit: 100, before } : { limit: 100 }), { signal });
        for (const notice of result.notifications) {
          if (!['delivered', 'visible', 'acknowledged'].includes(notice.state) || !notice.targetPostId) continue;
          const from = notice.sourcePostId ? { postId: notice.sourcePostId }
            : notice.stage === 'system' && scope.layer === 'system' ? { system: true } : null;
          if (!from || from.postId === notice.targetPostId) continue;
          const to = { postId: notice.targetPostId };
          routes.set(JSON.stringify([from, to]), { from, to, tone: 'theme' });
        }
        before = result.nextCursor;
        if (cursors.has(before)) break;
        cursors.add(before);
      } while (before && !signal.aborted);
      return [...routes.values()];
    }
    return { resetScope, openHistory, refreshRecent, refreshActivity, preview, clearArchives: () => archivedEvents.clear() };
  }

  /* 2026-12-12：问题正文单独成段，不再用 fieldset 边框把标题挤成"图例"；
     选项保持单一控件行，已处理时按已有答复回填并只读。 */
  function questionFields(form, questions, editable, answers = []) {
    const answered = new Map(answers.map((answer) => [answer.id, answer]));
    return questions.map((question, index) => {
      const block = element('div', null, 'communication-question');
      block.append(element('p', question.header || question.question, 'communication-question-title'));
      if (question.header) block.append(element('p', question.question, 'communication-question-text'));
      if (question.detail) block.append(element('p', question.detail, 'communication-question-text'));
      if (editable && question.multiSelect && question.options?.length) block.append(element('p', '可选择多项', 'communication-status'));
      const answer = answered.get(question.id);
      const options = (question.options || []).map((option) => {
        const label = element('label');
        const input = element('input');
        input.type = question.multiSelect ? 'checkbox' : 'radio';
        input.name = `question-${index}`;
        input.value = option.label;
        input.disabled = !editable;
        if (answer?.selected?.includes(option.label)) input.checked = true;
        const description = element('span', null, 'communication-question-option-text');
        description.append(element('strong', option.label));
        if (option.description) description.append(element('small', option.description));
        label.append(input, description);
        if (answer?.selected?.includes(option.label)) label.classList.add('is-answered');
        block.append(label);
        return input;
      });
      const custom = element('textarea');
      custom.rows = 2;
      custom.maxLength = 2000;
      custom.placeholder = '自定义答复';
      custom.setAttribute('aria-label', `${question.question} · 自定义答复`);
      custom.disabled = !editable;
      if (typeof answer?.custom === 'string') custom.value = answer.custom;
      if (editable) block.append(custom);
      else if (typeof answer?.custom === 'string' && answer.custom) block.append(element('p', answer.custom, 'communication-question-answer'));
      form.append(block);
      return { id: question.id, group: block, options, custom };
    });
  }

  function readAnswers(fields) {
    return fields.map(({ id, options, custom }) => ({ id,
      selected: options.filter((input) => input.checked).map((input) => input.value),
      ...(custom.value.trim() ? { custom: custom.value.trim() } : {}),
    }));
  }

  function mountApprovals({ scope, posts, address, requestUser, writeJson, operationId, approvalSettings }) {
    const opener = byId('approval-open');
    const badge = byId('approval-count');
    const menu = byId('approval-menu');
    const detail = byId('approval-detail');
    const filter = byId('approval-filter');
    const status = byId('approval-menu-status');
    const cards = byId('approval-cards');
    const older = byId('approval-older');
    const detailStatus = byId('approval-detail-status');
    const content = byId('approval-detail-content');
    const kinds = { sandbox: '沙箱审批', 'user-question': '提问审批', 'delegated-question': '岗位代答', 'plan-review': '计划审批' };
    const states = { pending: '待处理', decided: '已处理', cancelled: '已取消', expired: '已过期' };
    let rows = [];
    let cursor = null;
    let revision = 0;
    let active = null;
    let pendingCount = 0;
    let attentionTicket = 0;
    let expiryTimer = 0;

    function scopedParams() {
      return new URLSearchParams({ ...(scope.value ? { project: scope.value } : { layer: 'workspace' }), includeQuestions: 'true' });
    }

    async function refreshAttention() {
      const ticket = ++attentionTicket;
      clearTimeout(expiryTimer);
      try {
        const result = await requestUser('approvals', `/attention?${scopedParams()}`);
        if (ticket !== attentionTicket) return;
        pendingCount = Number.isSafeInteger(result.pendingCount) && result.pendingCount > 0 ? result.pendingCount : 0;
        const untilExpiry = Date.parse(result.nextExpiryAt) - Date.now();
        if (pendingCount && Number.isFinite(untilExpiry)) {
          expiryTimer = setTimeout(() => { refreshAttention(); load(); }, Math.min(2_147_483_647, Math.max(250, untilExpiry + 100)));
        }
      } catch (error) {
        if (ticket !== attentionTicket) return;
        if ([401, 403, 404].includes(error.status)) pendingCount = 0;
      }
      show();
    }

    function nativeRows() {
      const native = window.__dshPostDeskHost?.nativeApprovals?.() || [];
      const bySession = new Map();
      for (const [postId, post] of posts) {
        if (!post.sessionId || post.state !== 'staffed' || (scope.value && post.project !== scope.value)) continue;
        if (!bySession.has(post.sessionId)) bySession.set(post.sessionId, { postId, project: post.project });
      }
      return native.flatMap((request) => {
        const source = bySession.get(request.sessionId);
        if (!source) return [];
        const kind = request.kind === 'approval' ? 'sandbox' : request.kind === 'question' ? 'user-question' : request.kind;
        return [{ requestId: 'dsh-native:' + request.key, kind, scope: { layer: 'project', project: source.project },
          sourcePostId: source.postId, summary: request.summary, state: 'pending', requiresUserAttention: true,
          handling: { ...request, kind: 'dsh-native' } }];
      });
    }

    function linkedNative(row, live) {
      const binding = row.nativeBinding;
      return binding && live.find((request) => request.kind === 'user-question' &&
        request.handling.sessionId === binding.sessionId && request.handling.callId === binding.callId);
    }

    function labelOf(item) {
      return item.summary || item.questions?.[0]?.question || item.context?.reason || item.context?.toolName || '';
    }

    function show() {
      const live = nativeRows();
      const attention = live.length + pendingCount;
      badge.hidden = attention === 0;
      badge.textContent = attention ? String(attention) : '';
      opener.toggleAttribute('data-attention', attention > 0);
      const reminder = byId('approval-reminder');
      const text = attention ? `有 ${attention} 条审批或提问待处理` : '';
      if (reminder.textContent !== text) reminder.textContent = text;
      if (!menu.open) return;
      const linked = new Set();
      const history = rows.flatMap((row) => {
        const native = linkedNative(row, live);
        if (!native) return [row];
        if (filter.value !== 'all') return [];
        linked.add(native.requestId);
        return [{ ...row, state: 'pending', requiresUserAttention: true }];
      });
      const native = ['all', 'pending'].includes(filter.value) ? live.filter((row) => !linked.has(row.requestId)) : [];
      const focus = document.activeElement?.dataset.approvalId;
      const entries = [...native, ...history];
      cards.replaceChildren(...entries.map((item) => {
        const entry = element('li', null, 'communication-message communication-approval-card');
        entry.toggleAttribute('data-unconfirmed', item.requiresUserAttention === true);
        const head = element('span', null, 'communication-approval-head');
        const author = element('span', null, 'communication-identity');
        author.append(element('span', address({ type: 'post', postId: item.sourcePostId })));
        if (item.scope?.project) author.append(element('small', item.scope.project));
        head.append(author, element('span', kinds[item.kind] || '审批', 'communication-approval-kind'));
        const card = cardButton(head);
        card.dataset.approvalId = item.requestId;
        const [, tags, preview] = card.children;
        tags.append(element('span', states[item.state] || item.state,
          item.requiresUserAttention ? 'tag-sub communication-draft-badge' : 'tag-sub'));
        if (item.createdAt) tags.append(element('time', time(item.createdAt)));
        const summary = labelOf(item);
        preview.textContent = summary;
        preview.hidden = !summary;
        card.addEventListener('click', () => openItem(item));
        entry.append(card);
        return entry;
      }));
      byId('approval-menu-count').textContent = entries.length ? `${numberFormat.format(entries.length)} 条` : '';
      if (focus) [...cards.querySelectorAll('button')].find((button) => button.dataset.approvalId === focus)?.focus();
    }

    async function load(after = null) {
      if (!menu.open) return;
      const id = ++revision;
      byId('approval-menu-scope').textContent = scope.value || '整个体系';
      const params = scopedParams();
      params.set('state', filter.value);
      params.set('limit', '30');
      if (after) params.set('after', after);
      status.textContent = '正在读取审批与提问…';
      older.hidden = true;
      try {
        const result = await requestUser('approvals', `?${params}`);
        if (id !== revision || !menu.open) return;
        rows = [...new Map([...(after ? rows : []), ...result.approvals].map((row) => [row.requestId, row])).values()];
        cursor = result.nextCursor;
        older.hidden = !cursor;
        show();
        status.textContent = cards.children.length ? '' : '此范围暂无审批或提问';
      } catch (error) {
        if (id !== revision || !menu.open) return;
        if ([401, 403, 404].includes(error.status)) { rows = []; cursor = null; }
        older.hidden = !cursor;
        show();
        status.textContent = describe(error);
      }
    }

    async function tryNative(row) {
      const live = nativeRows();
      const exact = row.handling?.kind === 'dsh-native'
        ? live.find((item) => item.requestId === row.requestId)
        : linkedNative(row, live);
      if (!exact) return false;
      const open = window.__dshPostDeskHost?.openNativeApproval;
      if (typeof open !== 'function') return false;
      const result = await open(exact.handling).catch(() => null);
      if (!result?.ok) return false;
      if (detail.open) detail.close();
      menu.close();
      return true;
    }

    const decisions = { 'allow-once': '仅批准本次', 'allow-user': '批准转给用户', reject: '拒绝', answer: '已代答' };

    /* 2026-12-12：审批/提问详情与消息详情共用身份区语言——来源岗位与类型在前，
       项目与时间降为紧凑辅助信息；请求内容作为正文分区，不再套一层带图例的边框。 */
    function renderDetail(view, item) {
      byId('approval-detail-title').textContent = item.kind === 'delegated-question' ? '提问详情' : '审批详情';
      byId('approval-detail-id').textContent = item.requestId || '';
      byId('approval-detail-id').hidden = !item.requestId;
      const identity = element('div', null, 'communication-approval-identity');
      identity.append(element('strong', address({ type: 'post', postId: item.sourcePostId }), 'communication-event-source'),
        element('span', kinds[item.kind] || '审批', 'communication-event-kind'),
        item.requiresUserAttention === true || item.state === 'pending'
          ? element('span', states[item.state] || item.state, 'tag-sub communication-draft-badge')
          : element('span', states[item.state] || item.state, 'tag-sub'));
      const meters = detailMeters([['项目', item.scope?.project], ['发起', time(item.createdAt)],
        ['截止', time(item.expiresAt)], ['决定', decisions[item.decision]]]);
      const form = element('form', null, 'communication-approval-form');
      const fields = item.questions ? questionFields(form, item.questions, item.canDecide, item.answer?.answers || []) : [];
      if (item.kind === 'sandbox') {
        form.append(detailMeters([['工具', item.context?.toolName], ['目标权限', item.context?.targetMode]]));
        if (item.context?.reason) form.append(element('p', item.context.reason, 'communication-body-reading'));
      }
      if (item.canDecide) {
        const actions = element('div', null, 'communication-approval-actions');
        const choices = item.kind === 'sandbox' ? [['allow-once', '仅批准本次']]
          : item.kind === 'delegated-question' ? [['answer', '提交答复']]
          : [['allow-user', '批准转给用户'], ['answer', '提交答复']];
        if (item.kind !== 'delegated-question') choices.push(['reject', '拒绝']);
        for (const [decision, label] of choices) {
          const button = element('button', label, decision === 'answer' ? 'blk-all communication-primary' : 'blk-all');
          button.type = decision === 'answer' ? 'submit' : 'button';
          if (decision !== 'answer') button.addEventListener('click', () => decide(view, decision));
          actions.append(button);
        }
        form.append(actions);
        form.addEventListener('submit', (event) => {
          event.preventDefault();
          const answers = readAnswers(fields);
          if (answers.some((answer) => !answer.selected.length && !answer.custom)) {
            detailStatus.textContent = '请为每个问题选择选项或输入答复。';
            return;
          }
          decide(view, 'answer', { answers });
        });
      }
      content.replaceChildren(detailSection('审批身份', identity, meters),
        detailSection(item.questions?.length ? '请求内容' : '审批内容', form));
    }

    async function decide(view, decision, answer) {
      if (view !== active || view.busy) return;
      const signature = JSON.stringify([decision, answer]);
      if (view.attempt?.signature !== signature) view.attempt = { signature, operationId: operationId() };
      view.busy = true;
      const fields = [...content.querySelectorAll('button, fieldset')];
      for (const field of fields) field.disabled = true;
      detailStatus.textContent = '正在提交决定…';
      try {
        const payload = { operationId: view.attempt.operationId, ...(answer ? { answer } : {}) };
        const result = await writeJson(view.resource, view.delegated ? payload : { ...payload, decision },
          `${view.path}/${view.delegated ? 'answer' : 'decision'}`);
        if (view === active) {
          renderDetail(view, { ...view.item, state: view.delegated ? 'decided' : result.state,
            decision: view.delegated ? 'answer' : result.decision, canDecide: false });
          detailStatus.textContent = '内核已记录决定。';
        }
      } catch (error) {
        const latest = await loadDetail(view).catch(() => null);
        if (view === active) {
          if (latest && !latest.canDecide) renderDetail(view, latest);
          else for (const field of fields) field.disabled = false;
          detailStatus.textContent = describe(error);
        }
      } finally {
        view.busy = false;
        refreshAttention();
        load();
      }
    }

    async function loadDetail(view) {
      const result = await requestUser(view.resource, view.path);
      if (!view.delegated) return result.approval;
      const item = result.request;
      return { ...item, kind: 'delegated-question', canDecide: item.canAnswer,
        scope: { layer: 'project', project: item.project }, state: item.state === 'answered' ? 'decided' : item.state };
    }

    async function openItem(row) {
      if (!menu.open || detail.open) return;
      if (row.handling?.kind === 'dsh-native') {
        if (!(await tryNative(row))) { show(); status.textContent = '该原生审批已结束或会话暂不可打开。'; }
        return;
      }
      const delegated = row.kind === 'delegated-question';
      const view = { path: `/${encodeURIComponent(row.requestId)}`, delegated, resource: delegated ? 'requests' : 'approvals' };
      active = view;
      content.replaceChildren();
      detailStatus.textContent = '正在读取审批…';
      detail.showModal();
      try {
        const approval = await loadDetail(view);
        if (view !== active) return;
        if ((approval.nativeBinding && await tryNative(approval)) || view !== active) return;
        view.item = approval;
        renderDetail(view, approval);
        detailStatus.textContent = '';
      } catch (error) {
        if (view === active) detailStatus.textContent = describe(error);
      }
    }

    opener.addEventListener('click', () => { menu.showModal(); approvalSettings.open(); show(); refreshAttention(); load(); });
    filter.addEventListener('change', () => { rows = []; cursor = null; show(); load(); });
    older.addEventListener('click', () => { if (cursor) load(cursor); });
    detail.addEventListener('close', () => { active = null; });
    menu.addEventListener('close', () => { approvalSettings.close(); revision++; rows = []; cursor = null; show(); });
    window.addEventListener('dsh-native-approvals-changed', show);
    return {
      refresh() { refreshAttention(); load(); },
      refreshAttention,
      reset() {
        revision++;
        pendingCount = 0;
        rows = [];
        cursor = null;
        if (detail.open) detail.close();
        if (menu.open) approvalSettings.open();
        show();
        refreshAttention();
        load();
      },
      show,
    };
  }

  function mountApprovalSettings({ scope, history, requestUser, writeJson }) {
    const section = byId('approval-settings');
    if (!section) return { open() {}, close() {} };
    const hint = byId('approval-scope');
    const status = byId('approval-status');
    const fields = { questions: byId('approval-questions'), sandbox: byId('approval-sandbox') };
    const labels = {
      questions: { user: '直接向用户提问', delegate: '项目主岗代答', review: '项目主岗审核后再向用户提问' },
      sandbox: { host: '由宿主处理', review: '项目主岗审批已授权请求' },
    };
    let ticket = 0;
    let settings = null;
    const current = (id, project) => id === ticket && history.open && scope.value === project;

    function show(result, notice = '') {
      settings = result;
      for (const [key, field] of Object.entries(fields)) {
        const modes = result[key === 'questions' ? 'questionModes' : 'sandboxModes'];
        field.replaceChildren(...modes.map((mode) => new Option(labels[key][mode], mode)));
        field.value = result[key === 'questions' ? 'effectiveQuestions' : 'effectiveSandbox'] ?? result[key] ?? modes[0];
        field.disabled = !result.canEdit;
      }
      status.textContent = notice || (result.canEdit ? '' : '当前身份仅可查看');
    }

    async function open(notice = '') {
      const id = ++ticket;
      const project = scope.value;
      settings = null;
      section.hidden = !project;
      hint.textContent = project ? '' : '选择一个项目查看设置';
      if (!project) return;
      status.textContent = notice;
      for (const field of Object.values(fields)) {
        field.disabled = true;
        field.replaceChildren(new Option('读取中', ''));
      }
      try {
        const result = await requestUser('settings/approval', `?${new URLSearchParams({ project })}`);
        if (current(id, project)) show(result, notice);
      } catch (error) {
        if (!current(id, project)) return;
        for (const field of Object.values(fields)) field.replaceChildren(new Option('暂不可用', ''));
        status.textContent = describe(error);
      }
    }

    for (const [key, field] of Object.entries(fields)) {
      field.addEventListener('change', async () => {
        if (!settings?.canEdit || settings.project !== scope.value) return;
        const project = settings.project;
        const id = ++ticket;
        const input = { project, expectedRevision: settings.revision,
          questions: settings.questions, sandbox: settings.sandbox, [key]: field.value };
        settings = null;
        for (const control of Object.values(fields)) control.disabled = true;
        status.textContent = '正在保存…';
        try {
          const result = await writeJson('settings/approval', input);
          if (current(id, project)) show(result, '已保存');
        } catch (error) {
          if (current(id, project)) await open(describe(error));
        }
      });
    }
    return { open, close: () => { ticket++; settings = null; } };
  }

  function mountProjectSettings({ scope, history, posts, address, requestUser, writeJson, operationId }) {
    const section = byId('project-settings');
    const projectHint = byId('event-project-hint');
    const delivery = byId('event-delivery-setting');
    const deliveryStatus = byId('event-delivery-status');
    const links = byId('post-links');
    const linkStatus = byId('post-links-status');
    const linkList = byId('post-links-list');
    const linkForm = byId('post-links-form');
    const pairInputs = [linkForm.elements.namedItem('left'), linkForm.elements.namedItem('right')];
    const linkSubmit = linkForm.querySelector('button');
    const policyNames = { inject: '注入现有会话', wake: '允许唤醒会话' };
    const query = (project) => `?${new URLSearchParams({ project })}`;
    let context = null;
    const current = (view) => history.open && view && context === view;

    function paintDelivery(settings, note = '') {
      delivery.replaceChildren(...settings.availablePolicies.map((policy) => new Option(policyNames[policy] || policy, policy)));
      delivery.value = settings.policy;
      delivery.disabled = !settings.canManage;
      deliveryStatus.textContent = [note, '仅用于新建且未指定方式的推送关系', !settings.canManage && '当前身份仅可查看']
        .filter(Boolean).join(' · ');
    }

    async function loadDelivery(view, note = '') {
      delivery.disabled = true;
      delivery.replaceChildren(new Option('读取中', ''));
      deliveryStatus.textContent = note;
      try {
        const result = await requestUser('settings/event-delivery', query(view.project));
        if (current(view)) paintDelivery(result, note);
      } catch (error) {
        if (!current(view)) return;
        delivery.replaceChildren(new Option('暂不可用', ''));
        deliveryStatus.textContent = describe(error);
      }
    }

    delivery.addEventListener('change', async () => {
      const view = context;
      if (!current(view) || delivery.disabled) return;
      delivery.disabled = true;
      deliveryStatus.textContent = '正在保存…';
      try {
        const result = await writeJson('settings/event-delivery', { project: view.project, policy: delivery.value });
        if (current(view)) paintDelivery(result, '已保存');
      } catch (error) {
        if (current(view)) await loadDelivery(view, describe(error));
      }
    });

    function syncPair() {
      const [left, right] = pairInputs.map((input) => input.value);
      const duplicate = context?.linkData?.links.some(({ postIds }) => postIds.includes(left) && postIds.includes(right));
      linkSubmit.disabled = context?.linkBusy || !left || !right || left === right || duplicate === true;
    }

    function setPosts() {
      const view = context;
      if (!view) return;
      const options = [...posts].filter(([, post]) => post.project === view.project && post.layer === 'domain' && post.state !== 'terminated');
      const signature = JSON.stringify(options.map(([id, { name }]) => [id, name]));
      if (signature === view.postSignature) return;
      view.postSignature = signature;
      for (const input of pairInputs) {
        const selected = input.value;
        input.replaceChildren(new Option('选择普通岗位', ''), ...options.map(([id, { name }]) => new Option(name, id)));
        input.value = options.some(([id]) => id === selected) ? selected : '';
      }
      syncPair();
    }

    function paintLinks(view, note = '') {
      const result = view.linkData;
      linkList.replaceChildren(...result.links.map(({ postIds }) => {
        const label = postIds.map((postId) => address({ type: 'post', postId })).join(' ↔ ');
        const row = element('li');
        row.append(element('span', label));
        if (result.canManage) {
          const revoke = element('button', '撤销直连', 'blk-all');
          revoke.type = 'button';
          revoke.disabled = view.linkBusy;
          revoke.setAttribute('aria-label', `撤销直连 ${label}`);
          revoke.addEventListener('click', () => saveLink(postIds, false));
          row.append(revoke);
        }
        return row;
      }));
      linkForm.hidden = !result.canManage || result.topology !== 'hybrid';
      setPosts();
      syncPair();
      byId('post-links-count').textContent = result.links.length ? `已授权 ${result.links.length} 组` : '暂无授权';
      linkStatus.textContent = [note, result.topology !== 'hybrid' && '直连授权仅在混合拓扑生效',
        !result.links.length && '暂无直连授权', !result.canManage && '当前身份仅可查看'].filter(Boolean).join(' · ');
    }

    /* 折叠状态下也要给出已有授权数量，所以这里单独读一次，不展开列表。 */
    async function loadLinkCount(view) {
      try {
        const result = await requestUser('settings/post-links', query(view.project));
        if (!current(view) || links.open) return;
        view.linkData = result;
        byId('post-links-count').textContent = result.links.length ? `已授权 ${result.links.length} 组` : '暂无授权';
      } catch (error) {
        if (current(view) && !links.open) byId('post-links-count').textContent = '';
      }
    }

    async function loadLinks(view = context, note = '') {
      if (!current(view) || !links.open || view.linkBusy) return;      const ticket = ++view.linkTicket;
      view.linkBusy = true;
      if (view.linkData) paintLinks(view, '正在读取直连授权…');
      else linkStatus.textContent = '正在读取直连授权…';
      try {
        const result = await requestUser('settings/post-links', query(view.project));
        if (!current(view) || ticket !== view.linkTicket) return;
        view.linkData = result;
        view.linkBusy = false;
        paintLinks(view, note);
      } catch (error) {
        if (!current(view) || ticket !== view.linkTicket) return;
        view.linkBusy = false;
        view.linkData = null;
        linkForm.hidden = true;
        linkList.replaceChildren();
        byId('post-links-count').textContent = '';
        linkStatus.textContent = describe(error);
      } finally {
        if (current(view) && view.reloadLinks) {
          view.reloadLinks = false;
          loadLinks(view);
        }
      }
    }

    async function saveLink(postIds, enabled) {
      const view = context;
      if (!current(view) || !view.linkData?.canManage || view.linkBusy || (enabled && view.linkData.topology !== 'hybrid')) return;
      view.linkBusy = true;
      paintLinks(view, '正在保存…');
      let note;
      try {
        await writeJson('settings/post-links', { project: view.project, postIds, enabled, operationId: operationId() });
        note = enabled ? '已授权直连' : '已撤销直连';
        if (current(view) && enabled) linkForm.reset();
      } catch (error) {
        note = describe(error);
      } finally {
        view.linkBusy = false;
        view.reloadLinks = false;
        if (current(view)) loadLinks(view, note);
      }
    }

    links.addEventListener('toggle', () => loadLinks());
    for (const input of pairInputs) input.addEventListener('change', syncPair);
    linkForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (!linkSubmit.disabled) saveLink(pairInputs.map((input) => input.value), true);
    });

    return {
      open() {
        context = scope.value ? { project: scope.value, linkTicket: 0 } : null;
        section.hidden = links.hidden = !context;
        projectHint.hidden = Boolean(context);
        linkForm.hidden = true;
        linkList.replaceChildren();
        linkStatus.textContent = '';
        if (!context) return;
        loadDelivery(context);
        setPosts();
        loadLinkCount(context);
        loadLinks();
      },
      close() { context = null; },
      setPosts,
      topologyChanged() {
        if (context?.linkBusy) context.reloadLinks = true;
        else loadLinks();
      },
    };
  }

  /* 2026-12-12：事件推送关系的配置入口迁到二级菜单「事件推送」。
     来源固定为本项目事件，目标岗位与事件类型交给内核规则匹配；混合与网状拓扑都允许
     有管理权限的人新增和移除，星形沿用内核限制（不能新建，已有关系仍可移除）。
     权限沿用 settings/event-delivery.canManage，写入走 management/hooks，不新增后端接口。 */
  function mountEventPush({ origin, scope, history, posts, address, requestUser, writeJson, operationId, onProjectCreated }) {
    const block = byId('event-push');
    const list = byId('push-list');
    const form = byId('push-form');
    const count = byId('push-count');
    const status = byId('push-status');
    const source = form.elements.namedItem('sourceProject');
    const target = form.elements.namedItem('targetPostId');
    const type = form.elements.namedItem('eventTypes');
    const submit = form.querySelector('button');
    let context = null;
    const current = (view) => history.open && view && context === view;
    const targetName = (postId) => address({ type: 'post', postId });
    const projectQuery = (project) => `?${new URLSearchParams({ layer: 'project', project, limit: '100' })}`;

    function rowsOf(view) {
      return (view.data?.items || []).filter((row) => row.state !== 'revoked');
    }

    /* 关系读作「来源岗位 → 目标岗位」：内核的项目级挂钩把项目内所有岗位当作来源，
       与 /post-hooks 的 sourcePostIds 同一口径（domain/project 层、未终结、排除目标岗位）。 */
    function sourcesFor(view, targetPostId) {
      return [...posts].filter(([id, post]) => post.project === view.project &&
        (post.layer === 'domain' || post.layer === 'project') && post.state !== 'terminated' && id !== targetPostId)
        .map(([, post]) => post.name).sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
    }

    function noteOf(view) {
      if (view.selection?.note) return view.selection.note;
      if (view.note) return view.note;
      if (view.star) return '星形拓扑下项目内推送关系不能新建；已有关系仍可移除。';
      if (view.data && !view.canManage) return '当前身份仅可查看推送关系。';
      if (view.data && !rowsOf(view).length) return '暂无推送关系。';
      return '';
    }

    function paint() {
      const view = context;
      if (!view) return;
      const rows = rowsOf(view);
      const focused = document.activeElement?.dataset.pushRemove;
      list.replaceChildren(...rows.map((row) => {
        const item = element('li', null, 'communication-push-row');
        const route = element('span', null, 'communication-push-route');
        const arrow = element('span', '→', 'communication-push-arrow');
        arrow.setAttribute('aria-hidden', 'true');
        const sources = row.disclosureId ? ['披露转推'] : sourcesFor(view, row.targetPostId);
        const source = element('span', sources.length ? sources.join('、') : '项目内其他岗位', 'communication-push-source');
        source.title = sources.length ? sources.join('、') : '本项目任一岗位发布匹配事件都会推送给目标岗位';
        route.append(source, arrow, element('span', targetName(row.targetPostId), 'communication-push-target'));
        const types = (row.match?.eventTypes || []).map((name) => eventTypes.get(name) || name).join('、') || '所有匹配类型';
        item.append(route, element('span', types, 'communication-push-types'));
        if (view.canManage && row.canRevoke) {
          const remove = element('button', '移除', 'blk-all');
          remove.type = 'button';
          remove.dataset.pushRemove = row.hookId;
          remove.disabled = view.busy === true;
          remove.setAttribute('aria-label', `移除到 ${targetName(row.targetPostId)} 的推送关系`);
          remove.addEventListener('click', () => save(`/${encodeURIComponent(row.hookId)}/revoke`, {}));
          item.append(remove);
        }
        return item;
      }));
      if (focused && view.busy !== true) {
        [...list.querySelectorAll('button')].find((button) => button.dataset.pushRemove === focused)?.focus();
      }
      count.textContent = view.data ? (rows.length ? `共 ${numberFormat.format(rows.length)} 条` : '暂无') : '';
      form.hidden = !view.canCreate || !view.data;
      if (!form.hidden && !target.options.length) syncPair();
      if (view.canCreate) {
        target.disabled = view.busy === true;
        source.disabled = view.busy === true;
        submit.disabled = view.busy === true || (view.selection && !view.selection.allowed) || !source.value || !target.value || !type.value;
      }
      status.textContent = view.busy === true && view.data ? '正在保存…' : noteOf(view);
    }

    /* 来源是项目：选项来自体系总览已知的项目列表，默认当前范围。
       内核按目标岗位所在项目落库，所以选定来源项目后，目标岗位只列该项目的岗位。 */
    function syncSources(view) {
      const names = [...document.querySelectorAll('#communication-scope-menu button[data-project]')]
        .map((button) => button.dataset.project).filter(Boolean);
      const list = names.length ? names : [view.project];
      const chosen = view.selection?.project || view.project;
      source.replaceChildren(...list.map((name) => new Option(name, name)));
      source.value = list.includes(chosen) ? chosen : view.project;
    }

    function syncPair() {
      const view = context;
      if (!view) return;
      syncSources(view);
      const project = source.value || view.project;
      const candidates = [...posts].filter(([, post]) =>
        post.project === project && post.layer === 'domain' && post.state !== 'terminated');
      const chosen = target.value;
      target.replaceChildren(new Option('目标岗位', ''), ...candidates.map(([id, post]) => new Option(post.name, id)));
      target.value = candidates.some(([id]) => id === chosen) ? chosen : '';
      const used = new Set(rowsOf(view.selection || view).filter((row) => row.targetPostId === target.value)
        .flatMap((row) => row.match?.eventTypes || []));
      const chosenType = type.value;
      const options = [...eventTypes].filter(([name]) => !name.startsWith('post.') && !used.has(name));
      type.replaceChildren(new Option('事件类型', ''), ...options.map(([name, label]) => new Option(label, name)));
      type.value = options.some(([name]) => name === chosenType) ? chosenType : '';
      type.disabled = view.busy === true;
      source.disabled = view.busy === true;
      submit.disabled = view.busy === true || (view.selection && !view.selection.allowed) || !view.canCreate || !source.value || !target.value || !type.value;
    }

    async function load(view = context, note = '') {
      if (!current(view) || view.busy) return;
      const ticket = ++view.ticket;
      view.busy = true;
      view.note = note;
      paint();
      try {
        const result = await requestUser('management/hooks', projectQuery(view.project));
        if (!current(view) || ticket !== view.ticket) return;
        view.data = result;
        view.busy = false;
        paint();
        syncPair();
      } catch (error) {
        if (!current(view) || ticket !== view.ticket) return;
        view.busy = false;
        view.data = null;
        view.canCreate = false;
        list.replaceChildren();
        count.textContent = '';
        form.hidden = true;
        status.textContent = describe(error);
      }
    }

    async function loadPermission(view) {
      try {
        const [delivery, topology] = await Promise.all([
          requestUser('settings/event-delivery', `?${new URLSearchParams({ project: view.project })}`),
          requestUser('settings/topology', `?${new URLSearchParams({ level: 'project', project: view.project })}`),
        ]);
        if (!current(view)) return;
        view.canManage = delivery.canManage === true;
        view.star = topology.effectiveMode === 'star';
        view.canCreate = view.canManage && !view.star;
        paint();
        syncPair();
      } catch (error) {
        if (!current(view)) return;
        view.canManage = false;
        view.canCreate = false;
        paint();
      }
    }

    async function save(suffix, fields) {
      const view = context;
      if (!current(view) || view.busy || !view.canManage || (!suffix && !view.canCreate)) return;
      const signature = JSON.stringify([suffix, fields]);
      if (view.attempt?.signature !== signature) view.attempt = { signature, operationId: operationId() };
      view.busy = true;
      paint();
      try {
        await writeJson('management/hooks', { operationId: view.attempt.operationId, ...fields }, suffix);
        view.attempt = null;
        view.note = suffix ? '已移除推送关系。' : '已添加推送关系。';
        if (!suffix) {
          target.value = '';
          type.value = '';
        }
        document.dispatchEvent(new Event('dsh-post-hooks-changed'));
        postTopology(origin, 'refresh-hooks');
        return true;
      } catch (error) {
        view.note = describe(error);
        if ([401, 403, 404].includes(error.status)) {
          view.canManage = false;
          view.canCreate = false;
          if (current(view)) loadPermission(view).catch(() => {});
        }
        return false;
      } finally {
        view.busy = false;
        if (current(view)) await load(view, view.note);
        if (current(view)) loadPermission(view);
      }
    }

    target.addEventListener('change', syncPair);
    source.addEventListener('change', async () => {
      const view = context;
      if (!current(view)) return;
      const project = source.value;
      const selection = view.selection = project === view.project ? null
        : { project, allowed: false, note: '正在核对所选项目权限…' };
      view.note = '';
      target.value = type.value = '';
      paint();
      syncPair();
      if (!selection) return;
      try {
        const [delivery, topology, data] = await Promise.all([
          requestUser('settings/event-delivery', '?' + new URLSearchParams({ project })),
          requestUser('settings/topology', '?' + new URLSearchParams({ level: 'project', project })),
          requestUser('management/hooks', projectQuery(project)),
        ]);
        selection.data = data;
        selection.allowed = delivery.canManage === true && topology.effectiveMode !== 'star';
        selection.note = !delivery.canManage ? '当前身份不能管理所选项目。'
          : topology.effectiveMode === 'star' ? '所选项目为星形拓扑，不能新建推送关系。' : '';
      } catch (error) {
        selection.note = describe(error);
      }
      if (current(view) && view.selection === selection) {
        paint();
        syncPair();
      }
    });
    type.addEventListener('change', syncPair);
    form.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (form.hidden || submit.disabled || !source.value || !target.value || !type.value) return;
      if (posts.get(target.value)?.project !== source.value || (context.selection?.project || context.project) !== source.value) return;
      const project = posts.get(target.value)?.project || source.value;
      const startingView = context;
      const created = await save('', { targetPostId: target.value, scope: { layer: 'project' }, match: { eventTypes: [type.value] } });
      if (created && current(startingView) && project && project !== scope.value) onProjectCreated?.(project);
    });

    return {
      open() {
        context = scope.value ? { project: scope.value, ticket: 0, busy: false, canManage: false, canCreate: false } : null;
        block.hidden = !context;
        if (!context) {
          list.replaceChildren();
          count.textContent = '';
          status.textContent = '';
          return;
        }
        source.replaceChildren();
        target.replaceChildren();
        type.value = '';
        paint();
        syncPair();
        load(context);
        loadPermission(context);
      },
      close() {
        context = null;
        block.hidden = true;
        list.replaceChildren();
        count.textContent = '';
        status.textContent = '';
      },
      refresh() {
        if (context) load(context);
      },
      topologyChanged() {
        if (context) loadPermission(context);
      },
      setPosts() {
        if (context) syncPair();
      },
    };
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
    const cancelMessage = byId('message-cancel');
    const archiveMessage = byId('message-archive');
    const setting = byId('confirmation-setting');
    const topologySetting = byId('route-setting');
    const beams = mountBeams(origin);
    const records = new Map();
    const posts = new Map();
    const controls = new Map();
    const writes = new Set();
    const removedMessages = new Set();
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
    let historyTotal = null;
    let cursor = null;
    let historyBusy = false;
    let filters = {};
    let activeDetail = null;
    let topologyRevision = null;
    let topologyRequest = 0;
    let activityCursor = null;
    let activityBusy = false;
    let activityTimer = 0;
    const activityVersions = new Set();

    const requestUser = (resource, suffix, options) => requestUserAt(origin, resource, suffix, options);
    const request = (suffix, options) => requestUser('messages', suffix, options);
    const projectSettings = mountProjectSettings({ scope, history, posts, address, requestUser, writeJson, operationId });
    const eventPush = mountEventPush({ origin, scope, history, posts, address, requestUser, writeJson, operationId,
      onProjectCreated: (project) => { if (project && project !== scope.value) chooseScope(project); } });
    const approvalSettings = mountApprovalSettings({ scope, history: byId('approval-menu'), requestUser, writeJson });
    const approvals = mountApprovals({ scope, posts, address, requestUser, writeJson, operationId, approvalSettings });
    const events = mountEvents({ scope, history, address, identity, operationId, request: (suffix, options) => requestUser('events', suffix, options),
      archive: (suffix, data) => writeJson('events', data, suffix) });
    const topologyPreview = bindCardPreview(panel, (card, signal) => {
      const id = card.dataset.messageId;
      return id ? messagePreview(records.get(id), controls.get(id)?.receipt) : events.preview(card, signal);
    }, (routes) => postTopology(origin, 'traffic', routes));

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
          activityCursor = result.cursor;
          removedMessages.clear();
          events.clearArchives();
          resetScope({ keepDetail: true });
          approvals.refresh();
          refreshOpenDetail();
          return;
        }
        const entries = result.entries.filter((entry) => {
          if (activityVersions.has(entry.version)) return false;
          activityVersions.add(entry.version);
          return true;
        });
        for (const entry of entries) if (['message.delivery', 'event.delivery'].includes(entry.type)) beams.emit(entry);
        activityCursor = result.cursor;
        if (entries.some((entry) => entry.type === 'hook.changed' || (entry.type === 'event.changed' && entry.state === 'revoked'))) {
          postTopology(origin, 'refresh-hooks');
          document.dispatchEvent(new Event('dsh-post-hooks-changed'));
        }
        while (activityVersions.size > 512) activityVersions.delete(activityVersions.values().next().value);
        if (entries.some((entry) => entry.type === 'approval.changed')) approvals.refresh();
        const eventChanges = entries.filter((entry) => entry.type.startsWith('event.'));
        if (eventChanges.length) events.refreshActivity(eventChanges);
        if (entries.some((entry) => entry.type.startsWith('message.'))) {
          removeMessageCards(entries.filter((entry) => entry.type === 'message.changed' && ['archived', 'cancelled'].includes(entry.state))
            .map((entry) => entry.messageId));
          for (const entry of entries) if (entry.type === 'message.changed' && entry.state === 'edited' &&
              records.has(entry.messageId) && activeDetail?.id !== entry.messageId) {
            readMessage(entry.messageId).catch(() => {});
          }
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
          topologyPreview.clear();
          postTopology(origin, 'refresh-hooks');
          document.dispatchEvent(new Event('dsh-post-hooks-changed'));
          if (error.status === 401 || error.status === 403) approvals.reset();
          if (error.reason === 'activity-cursor-reset') delay = 0;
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

    function writeJson(resource, data, suffix = '') {
      return requestUser(resource, suffix, { method: 'POST',
        headers: { accept: 'application/json', 'content-type': 'application/json' }, body: JSON.stringify(data) });
    }

    function post(suffix, data) {
      return writeJson('messages', data, suffix);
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
      const names = paintTags(tags, record.tags ?? [intentLabels.get(record.intent)].filter(Boolean));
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
      topologyPreview.refreshMessage(card);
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

    function removeMessageCards(ids) {
      if (!ids.length) return;
      recentRequest = null;
      for (const id of ids) removedMessages.add(id);
      recentHead = recentHead.filter((id) => !removedMessages.has(id));
      recentOlder = recentOlder.filter((id) => !removedMessages.has(id));
      historyIds = historyIds.filter((id) => !removedMessages.has(id));
      paintRecent();
      if (history.open) paintMessageHistory();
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
      const ids = [...new Set([...recentHead, ...recentOlder])].filter((id) => !removedMessages.has(id));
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

    function paintHistoryCount() {
      byId('history-message-count').textContent = Number.isSafeInteger(historyTotal) && historyTotal > 0
        ? `${numberFormat.format(historyTotal)} 条` : '';
    }

    function syncMessageHistory(messages) {
      if (!history.open) return;
      const ids = messages.filter(matches).map((item) => item.messageId);
      const added = ids.filter((id) => !historyIds.includes(id)).length;
      if (added && Number.isSafeInteger(historyTotal)) {
        historyTotal += added;
        paintHistoryCount();
      }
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
        const messages = result.messages.filter((item) => !removedMessages.has(item.messageId));
        remember(messages);
        const total = result.totals?.total;
        const count = byId('message-count');
        count.textContent = Number.isSafeInteger(total) ? `消息 ${numberFormat.format(total)}` : '消息 —';
        count.dataset.tip = Number.isSafeInteger(total) ? `正式消息 ${result.totals.messages} · 待确认草稿 ${result.totals.pendingDrafts}` : '';
        if (Number.isSafeInteger(total)) {
          historyTotal = total;
          if (history.open) paintHistoryCount();
        }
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
      if (!item || removedMessages.has(item.messageId) || item.control?.archived) return false;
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
        const ids = result.messages.filter((item) => !removedMessages.has(item.messageId)).map((item) => item.messageId).reverse();
        historyIds = before ? [...new Set([...ids, ...historyIds])] : ids;
        cursor = result.nextCursor;
        paintMessageHistory();
        const total = result.totals?.total;
        historyTotal = Number.isSafeInteger(total) ? total : null;
        paintHistoryCount();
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
          historyTotal = null;
          render(grid, []);
          older.hidden = true;
          paintHistoryCount();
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
        if (known && (known.control.revision > receipt.control.revision || known.updatedAt > receipt.updatedAt)) return known;
        controls.set(id, { receipt });
        paintVisibleId(id);
      }
      return receipt;
    }

    async function readMessage(id) {
      const generation = scopeGeneration;
      const result = await request(`/${encodeURIComponent(id)}`);
      if (generation === scopeGeneration && records.has(id)) {
        remember([result.message]);
        paintVisibleId(id);
      }
      return result.message;
    }

    async function writeControl(id, action, revision, { text } = {}) {
      const operation = operationId();
      try {
        return await post(`/${encodeURIComponent(id)}/${action}`, { expectedRevision: revision, operationId: operation, text });
      } catch (error) {
        if (error.status && error.status < 500) throw error;
        const receipt = await readReceipt(id).catch(() => null);
        const recorded = receipt?.timeline.find((entry) => entry.control?.operationId === operation);
        if (!recorded) throw error;
        return { changed: true, control: receipt.control, receipt };
      }
    }

    function useDetailReceipt(view, receipt) {
      view.receipt = receipt;
      const control = receipt.control;
      if (control.archived && !removedMessages.has(view.id)) removeMessageCards([view.id]);
    }

    function paintBodyEditor(section, content, view, editState) {
      const { text, revision, canEdit, paint, save } = editState;
      const { editing } = view;
      if (!editing) {
        if (!canEdit) return;
        const edit = iconAction(element('button', null, 'blk-all blk-ico'), 'edit', '编辑正文');
        edit.type = 'button';
        edit.disabled = view.busy;
        edit.addEventListener('click', () => {
          view.editing = { text, original: text, revision };
          paint(view);
          byId('detail-content').querySelector('textarea')?.focus();
        });
        section.firstElementChild.append(edit);
        return;
      }
      const form = element('form', null, 'communication-draft-edit');
      const editor = element('textarea');
      editor.value = editing.text;
      editor.required = true;
      editor.maxLength = 32000;
      editor.setAttribute('aria-label', '消息正文');
      editor.disabled = view.busy;
      editor.addEventListener('input', () => { editing.text = editor.value; });
      const actions = element('div');
      const discard = element('button', '取消编辑', 'blk-all');
      discard.type = 'button';
      discard.disabled = view.busy;
      discard.addEventListener('click', () => { view.editing = null; detailStatus.textContent = ''; paint(view); });
      const submit = element('button', '保存正文', 'blk-all');
      submit.type = 'submit';
      submit.disabled = view.busy || !canEdit || editing.revision !== revision;
      if (editing.revision !== revision) {
        form.append(element('p', `当前已保存正文：${text}`, 'communication-body-text'));
        const rebase = element('button', '保留输入并基于当前版本编辑', 'blk-all');
        rebase.type = 'button';
        rebase.disabled = view.busy || !canEdit;
        rebase.addEventListener('click', () => {
          view.editing = { ...editing, original: text, revision };
          detailStatus.textContent = '';
          paint(view);
        });
        actions.append(rebase);
      }
      actions.append(discard, submit);
      form.append(editor, actions);
      form.addEventListener('submit', (event) => { event.preventDefault(); save(); });
      content.replaceWith(form);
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
      const control = receipt?.control;
      const state = receipt?.state || item.state;
      const acknowledged = state === 'acknowledged';
      const deliveryState = receipt?.deliveryState || item.deliveryState;
      const deliveryText = receipt?.control?.paused ? '投递已暂停' : stateName(deliveryState || state);
      const method = methods.get(receipt?.actualDeliveryMethod) || '暂无投递方式证据';
      const route = detailRoute(address(item.from), address(item.to), {
        stateText: acknowledged ? '接收会话已确认' : '尚未确认接收', waiting: !acknowledged, methodText: method,
      });
      const meters = detailMeters([
        ['消息状态', stateName(state)], ['投递状态', deliveryText],
        ['历史状态', control?.archived ? '已移出工作台消息流' : null],
        ['实际接收会话', receipt?.receiverSessionId],
        ['原收件地址', item.routing?.mode === 'via-project-main' && item.routing.intendedTarget ? address(item.routing.intendedTarget) : null],
        ['原消息', item.forwardOfMessageId], ['转投消息', receipt?.forwardedMessageId],
      ]);
      const timeline = element('ol', null, 'communication-timeline');
      for (const entry of receipt?.timeline || []) {
        const proof = evidence.get(entry.evidenceKind) || entry.evidenceKind;
        const row = element('li');
        row.append(element('time', time(entry.recordedAt)), element('span', stateName(entry.state)));
        if (proof) row.append(element('span', proof, 'communication-timeline-proof'));
        timeline.append(row);
      }
      const tags = [...new Set([...(item.tags || []), ...(item.tags?.length ? [] : [intentLabels.get(item.intent)])].filter(Boolean))];
      const content = element('div', item.text ?? '正文不可用', 'communication-body-reading');
      const body = detailSection('消息正文', content);
      paintBodyEditor(body, content, view, { text: item.text, revision: control?.revision, canEdit: control?.canEdit && !control.archived,
        paint: paintDetail, save: () => actOnFormal('edit') });
      paintDetailId(item.messageId);
      byId('detail-content').replaceChildren(
        detailSection('收发与状态', route, meters),
        ...(tags.length ? [detailSection('标签', tagRow(tags))] : []),
        body,
        ...(timeline.childElementCount ? [detailSection('投递记录', timeline)] : []));
      const toggle = byId('delivery-toggle');
      toggle.hidden = !control?.canPause && !control?.canResume;
      toggle.textContent = control?.canResume ? '继续投递' : '暂停投递';
      confirm.textContent = '确定';
      confirm.disabled = view.busy || Boolean(view.editing);
      reject.hidden = true;
      cancelMessage.hidden = !control?.canCancel || control.archived;
      archiveMessage.hidden = !control?.canArchive || control.archived;
      cancelMessage.disabled = archiveMessage.disabled = confirm.disabled;
      toggle.disabled = confirm.disabled;
    }

    function paintDraft(view) {
      if (activeDetail !== view) return;
      const { draft, editing } = view;
      const body = byId('detail-content');
      const route = detailRoute(address(draft.sender), address(draft.target), {
        stateText: stateName(draft.status), waiting: true, methodText: '确认后进入投递',
      });
      paintDetailId(draft.messageId);
      const content = element('div', draft.text, 'communication-body-reading');
      const editorSection = detailSection('消息正文', content);
      body.replaceChildren(detailSection('收发与状态', route), editorSection);
      if (draft.review?.blockedReason) body.firstElementChild.append(element('p',
        describe({ reason: draft.review.blockedReason }), 'communication-status'));
      paintBodyEditor(editorSection, content, view, { text: draft.text, revision: draft.review?.revision,
        canEdit: draft.review?.canEdit, paint: paintDraft, save: () => actOnDraft('draft') });
      confirm.textContent = draft.review?.canConfirm ? '确认投递' : '确认';
      confirm.disabled = view.busy || Boolean(editing) || !draft.review?.canConfirm;
      reject.hidden = !draft.review?.canReject;
      reject.disabled = view.busy || Boolean(editing);
    }

    async function actOnFormal(action) {
      const view = activeDetail;
      const control = view?.receipt?.control;
      const capability = { edit: 'canEdit', cancel: 'canCancel', archive: 'canArchive', pause: 'canPause', resume: 'canResume' }[action];
      if (!view?.message || view.busy || !control?.[capability] || control.archived) return;
      const editing = action === 'edit' ? view.editing : null;
      if (action === 'edit' && (!editing || editing.revision !== control.revision)) return;
      if (editing && !editing.text.trim()) { detailStatus.textContent = '正文不能为空。'; return; }
      const prompt = { cancel: '取消后，这条消息会移出工作台消息流。确定取消投递？',
        archive: '确定从消息流归档这条记录？正文、投递回执和审计仍可追溯。' }[action];
      if (prompt && (!await confirmAction(prompt) || activeDetail !== view)) return;

      view.busy = true;
      detailStatus.textContent = '正在提交…';
      paintDetail(view);
      try {
        const result = await writeControl(view.id, action, control.revision, { text: editing?.text });
        if (result.control.archived) removeMessageCards([view.id]);
        useDetailReceipt(view, result.receipt || { ...view.receipt, control: result.control });
        view.editing = null;
        const [message, receipt] = await Promise.all([readMessage(view.id).catch(() => null), readReceipt(view.id).catch(() => null)]);
        if (message) view.message = message;
        else if (editing) view.message = { ...view.message, text: editing.text.trim() };
        if (receipt) useDetailReceipt(view, receipt);
        recentRequest = null;
        refreshRecent();
        detailStatus.textContent = { edit: view.receipt.control.paused ? '正文已保存，消息保持暂停。' : '正文已保存。',
          cancel: '已取消投递。', archive: '已归档。', pause: '已暂停投递。', resume: '已恢复投递。' }[action];
      } catch (error) {
        const [message, receipt] = await Promise.all([readMessage(view.id).catch(() => null), readReceipt(view.id).catch(() => null)]);
        if (message) view.message = message;
        if (receipt) useDetailReceipt(view, receipt);
        else if (error.details?.revision != null) useDetailReceipt(view, { ...view.receipt, control: error.details });
        detailStatus.textContent = describe(error) + (editing && view.receipt.control.revision !== editing.revision ? '。已保留输入，请核对最新正文后重新编辑。' : '');
        view.leave = false;
      } finally {
        view.busy = false;
        paintDetail(view);
        if (view.leave) await closeDetail();
      }
    }

    async function actOnDraft(action) {
      const view = activeDetail;
      const review = view?.draft?.review;
      if (!review || view.busy) return;
      const edit = action === 'draft';
      if ((edit && (!review.canEdit || view.editing?.revision !== review.revision)) ||
          (action === 'confirm-send' && !review.canConfirm) || (action === 'reject-send' && !review.canReject)) return;
      if (edit && !view.editing.text.trim()) { detailStatus.textContent = '正文不能为空。'; return; }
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
          if (view.leave) await closeDetail();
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
          await closeDetail();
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
      const view = { id, busy: true };
      activeDetail = view;
      detailStatus.textContent = '正在读取消息正文与投递状态…';
      byId('detail-content').replaceChildren();
      confirm.textContent = '确认';
      confirm.disabled = true;
      reject.hidden = cancelMessage.hidden = archiveMessage.hidden = true;
      byId('delivery-toggle').hidden = true;
      detail.showModal();
      paintVisibleId(id);
      try {
        if (records.get(id)?.kind === 'draft') {
          view.draft = await request(`/${encodeURIComponent(id)}/draft`);
          return;
        }
        view.message = await readMessage(id);
        if (view.leave) return;
        useDetailReceipt(view, await readReceipt(id));
      } catch (error) {
        view.failure = describe(error);
        const latest = view.receipt && await readReceipt(id).catch(() => null);
        if (latest) useDetailReceipt(view, latest);
      } finally {
        view.busy = false;
        detailStatus.textContent = view.failure || '';
        if (view.draft) paintDraft(view);
        else if (view.message) paintDetail(view);
        else confirm.disabled = false;
        if (view.leave) await closeDetail();
      }
    }

    async function closeDetail() {
      const view = activeDetail;
      if (!view) return;
      if (view.busy) {
        view.leave = true;
        return;
      }
      if (view.editing && view.editing.text !== view.editing.original &&
          (!await confirmAction('正文还有未保存的修改。放弃修改并关闭？') || activeDetail !== view)) return;
      activeDetail = null;
      detail.close();
      byId('detail-content').replaceChildren();
      paintVisibleId(view.id);
    }

    async function refreshOpenDetail() {
      const view = activeDetail;
      if (view?.draft && !view.busy) {
        const draft = await request(`/${encodeURIComponent(view.id)}/draft`).catch(() => null);
        if (draft && activeDetail === view && !view.busy && draft.revision > view.draft.revision) {
          view.draft = draft;
          if (view.editing) detailStatus.textContent = '草稿已更新，已保留当前输入。';
          paintDraft(view);
        }
        return;
      }
      if (!view?.message || view.busy) return;
      try {
        const receipt = await readReceipt(view.id);
        const prior = view.receipt;
        if (prior && (prior.control.revision > receipt.control.revision || prior.updatedAt > receipt.updatedAt)) return;
        const versionChanged = prior?.control.revision !== receipt.control.revision;
        if (prior && !versionChanged && prior.updatedAt === receipt.updatedAt && prior.state === receipt.state &&
            prior.timeline.length === receipt.timeline.length) return;
        const message = versionChanged ? await readMessage(view.id).catch(() => null) : null;
        if (activeDetail !== view || view.busy || view.receipt !== prior) return;
        if (message) view.message = message;
        useDetailReceipt(view, receipt);
        if (view.editing && !versionChanged && prior.control.canEdit === receipt.control.canEdit) return;
        if (view.editing) detailStatus.textContent = '消息状态已更新。已保留输入，请核对最新正文后重新编辑。';
        paintDetail(view);
      } catch (error) {
        if (activeDetail === view && !view.busy) detailStatus.textContent = describe(error);
      }
    }

    function resetScope({ keepDetail = false } = {}) {
      topologyPreview.clear();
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
      historyTotal = null;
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
      refreshRecent();
      events.resetScope({ keepDetail });
      if (history.open) { loadHistory(); loadSetting(); loadTopology(); projectSettings.open(); eventPush.open(); }
    }

    function chooseScope(project) {
      const changed = scope.value !== project;
      scope.value = project;
      scopeLabel.textContent = project || '整个体系';
      for (const button of scopeMenu.children) button.toggleAttribute('aria-current', button.dataset.project === project);
      scopeMenu.querySelector('[aria-current]')?.setAttribute('aria-current', 'true');
      if (changed) resetScope();
      if (changed) approvals.reset();
      else approvals.show();
    }

    function setWorkspace(workspace) {
      posts.clear();
      for (const row of workspace.posts || []) {
        if (row.postId) posts.set(row.postId, { name: row.name || row.domain || row.key || row.postId, project: row.project,
          layer: row.layer, state: row.state, sessionId: row.sessionId || row.ownerSessionId });
      }
      approvals.show();
      projectSettings.setPosts();
      eventPush.setPosts();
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
    function updateSettingsSummary() {
      const mode = setting.value;
      byId('settings-summary').textContent = [topologyNames[topologySetting.value],
        mode ? `确认后投递${mode === 'confirm' ? '开启' : '关闭'}` : ''].filter(Boolean).join(' · ');
    }
    function showTopology(result, notice = '') {
      const source = { deployment: '部署默认', 'deployment-project': '部署项目配置', global: '全局配置', project: '项目配置' }[result.inheritedFrom];
      const options = result.allowedModes.filter((mode) => Object.hasOwn(topologyNames, mode))
        .map((mode) => new Option(topologyNames[mode], mode));
      topologySetting.replaceChildren(...options);
      topologySetting.value = result.effectiveMode;
      topologySetting.title = source || '';
      updateSettingsSummary();
      topologySetting.disabled = result.canEdit !== true;
      topologyRevision = result.revision;
      byId('route-status').textContent = [notice || '决定岗位间的消息路由', !result.canEdit && '当前身份仅可查看'].filter(Boolean).join(' · ');
      projectSettings.topologyChanged();
      eventPush.topologyChanged();
      if (notice === '已保存') {
        postTopology(origin, 'refresh-hooks');
        document.dispatchEvent(new Event('dsh-post-hooks-changed'));
      }
    }

    async function loadTopology(notice = '') {
      const ticket = ++topologyRequest;
      topologyRevision = null;
      topologySetting.disabled = true;
      topologySetting.replaceChildren(new Option('读取中', ''));
      updateSettingsSummary();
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
      const source = { default: '默认值', global: '全局配置', project: '项目配置', session: '会话配置' }[result.inheritedFrom];
      setting.replaceChildren(new Option('开启', 'confirm'), new Option('关闭', 'automatic'));
      setting.value = result.mode;
      setting.title = source || '';
      updateSettingsSummary();
      setting.disabled = result.canManage !== true;
      byId('settings-status').textContent = [notice || '发送前由用户确认',
        result.canManage !== true && '当前身份仅可查看'].filter(Boolean).join(' · ');
    }

    async function loadSetting(notice = '') {
      const ticket = scopeGeneration;
      const status = byId('settings-status');
      setting.replaceChildren(new Option('读取中', ''));
      updateSettingsSummary();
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
      byId('settings-status').textContent = '正在保存…';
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
      loadHistory();
      loadSetting();
      loadTopology();
      projectSettings.open();
      eventPush.open();
      events.openHistory();
    });
    history.addEventListener('close', () => {
      projectSettings.close();
      eventPush.close();
      topologyPreview.clear();
      pushMotions.get(scroll)?.stop();
      topologyRequest++;
      historyGeneration++;
      historyBusy = false;
      historyIds = [];
      historyTotal = null;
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
    byId('detail-close').addEventListener('click', closeDetail);
    /* 点窗外关闭：消息/事件/审批/提问/二级菜单都走各自的关闭路径，保留未保存修改的确认。 */
    bindBackdropDismiss(history, () => history.close());
    bindBackdropDismiss(detail, () => { if (activeDetail) closeDetail(); else detail.close(); });
    bindBackdropDismiss(byId('event-detail'), () => byId('event-detail').close());
    bindBackdropDismiss(byId('approval-menu'), () => byId('approval-menu').close());
    bindBackdropDismiss(byId('approval-detail'), () => byId('approval-detail').close());
    confirm.addEventListener('click', () => {
      if (activeDetail?.draft) { actOnDraft('confirm-send'); return; }
      closeDetail();
    });
    byId('delivery-toggle').addEventListener('click', () => actOnFormal(activeDetail?.receipt?.control?.canResume ? 'resume' : 'pause'));
    reject.addEventListener('click', () => actOnDraft('reject-send'));
    cancelMessage.addEventListener('click', () => actOnFormal('cancel'));
    archiveMessage.addEventListener('click', () => actOnFormal('archive'));
    detail.addEventListener('cancel', (event) => { event.preventDefault(); closeDetail(); });
    detail.addEventListener('close', () => {
      if (detail.open || !activeDetail) return;
      const { id } = activeDetail;
      activeDetail = null;
      byId('detail-content').replaceChildren();
      paintVisibleId(id);
    });

    attachSplitter(panel, byId('split'));
    panel.hidden = false;
    byId('split').hidden = false;
    // Snapshots and user errors are available independently of the activity stream.
    // The first cursor still refreshes the snapshots to close the bootstrap race.
    resetScope();
    approvals.refreshAttention();
    syncActivity();
    setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      refreshRecent();
      refreshOpenDetail();
    }, 5000);
    setInterval(() => {
      if (document.visibilityState !== 'visible') return;
      events.refreshRecent();
      approvals.refreshAttention();
    }, 15000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') { syncActivity(); approvals.refreshAttention(); }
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

  window.dshCommunicationView = { mount, drawBeams, beamColors, beamLife, postTopology, readPostHooks, postHookRows, mountPostPushEditor };
})();
