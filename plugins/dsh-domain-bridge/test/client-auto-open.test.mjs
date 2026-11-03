// v0.9.x「新会话自动切前台」的**客户端**半边：在一个假 GUI 里真跑 lib/client.js。
//
// 为什么值得单独一套：这个功能的价值全在渲染层（host 只负责记一条请求）。真机上"能自动切"
// 只能靠重启 dsh 后看一眼，但**逻辑本身**可以在这里确定性验证——假 window/document/localStorage/
// 假时钟（虚拟时间）+ 假 fetch，把「轮询 → 等会话出现 → refresh → openSession → 去重 → 兜底提示」
// 整条链路跑一遍。不依赖浏览器，也不碰真机数据。
//
// 口径来自用户 2026-10-28 的拍板：默认自动切；config.autoOpenSession=false 只出提示不抢焦点；
// 失败（会话没出现 / openSession 抛错）才落一行可点提示。
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import vm from 'node:vm'

const here = path.dirname(fileURLToPath(import.meta.url))
const clientFile = path.join(here, '..', 'lib', 'client.js')
const clientCode = fs.readFileSync(clientFile, 'utf8')

const ID = 'session-dddddddd-4444-4444-8444-dddddddddddd'
const AT = '2026-10-28T03:04:05.000Z'

let passed = 0
const ok = (cond, message) => {
  assert.ok(cond, message)
  passed++
}

const flush = () => new Promise((resolve) => setImmediate(resolve))

/** 虚拟时钟：接管 sandbox 里的 setTimeout/setInterval/Date.now，让 5s 等待在测试里瞬间走完。 */
function createClock() {
  const clock = { now: 0, seq: 0, timers: new Map() }
  const setTimeoutFn = (fn, ms) => {
    const id = ++clock.seq
    clock.timers.set(id, { fn, at: clock.now + Math.max(0, Number(ms) || 0), every: null })
    return id
  }
  const setIntervalFn = (fn, ms) => {
    const id = ++clock.seq
    const every = Math.max(1, Number(ms) || 1)
    clock.timers.set(id, { fn, at: clock.now + every, every })
    return id
  }
  const clearFn = (id) => clock.timers.delete(id)
  clock.advance = async (ms) => {
    const target = clock.now + ms
    for (;;) {
      await flush()
      let due = null
      for (const [id, timer] of clock.timers) {
        if (timer.at > target) continue
        if (!due || timer.at < due[1].at) due = [id, timer]
      }
      if (!due) break
      const [id, timer] = due
      clock.now = timer.at
      if (timer.every) timer.at += timer.every
      else clock.timers.delete(id)
      try {
        timer.fn()
      } catch (error) {
        clock.errors.push(error)
      }
    }
    clock.now = target
    await flush()
  }
  clock.errors = []
  clock.setTimeout = setTimeoutFn
  clock.setInterval = setIntervalFn
  clock.clearTimeout = clearFn
  clock.clearInterval = clearFn
  return clock
}

/** 极简 DOM：只实现本功能用到的那几个调用（创建/追加/按 id 找/按 data-role 找/移除）。 */
function createDocument() {
  const byId = new Map()
  const make = (tag) => {
    const node = {
      tagName: String(tag || '').toUpperCase(),
      id: '',
      style: { cssText: '' },
      dataset: {},
      children: [],
      parentNode: null,
      attributes: {},
      type: '',
      title: '',
      textContent: '',
      onclick: null,
      setAttribute(name, value) {
        this.attributes[name] = String(value)
      },
      addEventListener() {
        /* 提示条的 close 按钮在测试里不点 */
      },
      append(...nodes) {
        for (const child of nodes) {
          if (!child) continue
          child.parentNode = this
          this.children.push(child)
          if (child.id) byId.set(child.id, child)
        }
      },
      removeChild(child) {
        this.children = this.children.filter((item) => item !== child)
        if (child.id) byId.delete(child.id)
        child.parentNode = null
      },
      querySelector(selector) {
        const match = /^\[data-role="([^"]+)"\]$/.exec(String(selector))
        if (!match) return null
        const role = match[1]
        const walk = (current) => {
          for (const child of current.children) {
            if (child.dataset && child.dataset.role === role) return child
            const found = walk(child)
            if (found) return found
          }
          return null
        }
        return walk(this)
      },
    }
    return node
  }
  const body = make('body')
  return {
    hidden: false,
    body,
    createElement: make,
    getElementById: (id) => byId.get(String(id)) || null,
  }
}

function createLocalStorage(initial) {
  const store = new Map(Object.entries(initial || {}))
  return {
    getItem: (key) => (store.has(String(key)) ? store.get(String(key)) : null),
    setItem: (key, value) => {
      store.set(String(key), String(value))
    },
    removeItem: (key) => {
      store.delete(String(key))
    },
  }
}

/**
 * 起一个假 GUI 并真跑 lib/client.js：
 *   payload   —— fetch('/ui-open') 的返回体（或 'FAIL' 模拟旧版宿主没有这条路由）
 *   listed    —— renderer 会话列表里**已有**的 id
 *   refreshAdds —— sessions.refresh() 之后会补进列表的 id（模拟宿主异步同步）
 *   openThrows —— openSession 是否抛错（模拟 `sessions.retain: unknown session`）
 */
function bootGui(options = {}) {
  const clock = createClock()
  const document = createDocument()
  const storage = createLocalStorage(options.storage)
  const state = {
    opened: [],
    refreshCalls: 0,
    fetchCalls: 0,
    listed: new Set(options.listed || []),
    openThrows: Boolean(options.openThrows),
    payload: options.payload === undefined ? { enabled: true, uiOpen: { sessionId: ID, at: AT, by: 'session-caller' } } : options.payload,
  }

  const fetchMock = async (url, init) => {
    state.fetchCalls++
    ok(String(url).endsWith('/api/dsh-domain-bridge/ui-open'), `客户端必须读只读路由 /ui-open（实际 ${url}）`)
    ok(init && init.cache === 'no-store', '轮询必须 no-store（别让缓存骗过界面）')
    if (state.payload === 'FAIL') return { ok: false, status: 404, json: async () => ({}) }
    return { ok: true, status: 200, json: async () => state.payload }
  }

  const sessions = {
    list: {
      getSnapshot: () => ({ byId: Object.fromEntries([...state.listed].map((id) => [id, { sessionId: id }])) }),
    },
    refresh: async () => {
      state.refreshCalls++
      if (options.refreshAdds) state.listed.add(options.refreshAdds)
    },
  }
  const uiWorkspace = {
    openSession: (sessionId) => {
      if (state.openThrows) throw new Error('sessions.retain: unknown session')
      state.opened.push(String(sessionId))
    },
  }

  const window = {
    localStorage: storage,
    addEventListener() {},
    removeEventListener() {},
    open() {},
  }
  let mod = null
  window.__ModuleLoader__ = {
    load(definition) {
      mod = definition.factory((name) => {
        throw new Error(`sandbox: no module ${name}`)
      })
    },
  }

  const BaseDate = Date
  class FakeDate extends BaseDate {
    static now() {
      return BaseDate.now() + clock.now
    }
  }

  const sandbox = {
    window,
    document,
    location: { origin: 'http://127.0.0.1:3536' },
    console: { log() {}, warn() {}, error() {} },
    fetch: fetchMock,
    setTimeout: clock.setTimeout,
    setInterval: clock.setInterval,
    clearTimeout: clock.clearTimeout,
    clearInterval: clock.clearInterval,
    Date: FakeDate,
    Promise,
    JSON,
    Object,
    Array,
    Set,
    Map,
    String,
    Number,
    Boolean,
    Math,
    Error,
  }
  vm.createContext(sandbox)
  vm.runInContext(clientCode, sandbox)

  ok(mod && typeof mod.apply === 'function', 'client.js 应通过 ModuleLoader 交出一个 apply')
  const effectCleanups = []
  const makeEffectCtx = (services) => ({
    get: (name) => (services ? services[name] : undefined),
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') effectCleanups.push(cleanup)
      return cleanup
    },
  })
  const ctx = {
    inject(names, callback) {
      if (names.includes('sessions')) return callback(makeEffectCtx({ sessions, uiWorkspace }))
      if (names.includes('commandUi')) return callback(makeEffectCtx({ commandUi: undefined }))
      return callback(makeEffectCtx({}))
    },
  }
  mod.apply(ctx)

  return { clock, document, storage, state, effectCleanups }
}

const hintOf = (gui) => gui.document.getElementById('dsh-domain-bridge-ui-open-hint')
const hintText = (gui) => {
  const host = hintOf(gui)
  if (!host) return ''
  const open = host.querySelector('[data-role="open"]')
  const note = host.querySelector('[data-role="note"]')
  return `${open ? open.textContent : ''} | ${note ? note.textContent : ''}`
}

// ─────────────────────────────── 1. 默认路径：等会话出现 → refresh → openSession，且只切一次
{
  const gui = bootGui({ listed: [], refreshAdds: ID })
  await gui.clock.advance(1600) // 首次轮询（1500ms）
  ok(gui.state.fetchCalls >= 1, '客户端应真的轮询 /ui-open')
  await gui.clock.advance(8000) // 5s 等待 + refresh + 收尾
  ok(gui.state.opened.length === 1 && gui.state.opened[0] === ID, '会话一出现就要 openSession 一次（走 uiWorkspace，不是 DOM）')
  ok(gui.state.refreshCalls >= 1, '列表里没有时要先 refresh() 再试一次')
  ok(!hintOf(gui), '切换成功不弹兜底提示')
  ok(
    gui.storage.getItem('dsh-domain-bridge.uiOpen.handled') === `${AT}|${ID}`,
    '处理过的指纹要写进 localStorage（刷新页面后不重复抢焦点）',
  )

  await gui.clock.advance(20000)
  ok(gui.state.opened.length === 1, '同一条请求不许被重复切换')
}

// ─────────────────────────────── 2. 列表里本来就有：不 refresh，直接切
{
  const gui = bootGui({ listed: [ID] })
  await gui.clock.advance(1600)
  ok(gui.state.opened.length === 1 && gui.state.opened[0] === ID, '列表里已有 ⇒ 立即切换')
  ok(gui.state.refreshCalls === 0, '列表里已有就不该多刷一次会话列表')
}

// ─────────────────────────────── 3. 开关关掉：只出提示、不抢焦点
{
  const gui = bootGui({ listed: [ID], payload: { enabled: false, uiOpen: { sessionId: ID, at: AT } } })
  await gui.clock.advance(1600)
  ok(gui.state.opened.length === 0, 'config.autoOpenSession=false ⇒ 一次 openSession 都不许调')
  const text = hintText(gui)
  ok(text.includes(`新会话已建好 sess-dddddddd，点此打开`), `关闭自动切换时要出可点提示（实际「${text}」）`)
  ok(text.includes('自动切换已关闭'), '提示里要说明为什么没切（开关关闭）')
}

// ─────────────────────────────── 4. 切不过去（会话一直没出现 / openSession 抛错）⇒ 兜底提示，不抢焦点
{
  const gui = bootGui({ listed: [], refreshAdds: null })
  await gui.clock.advance(9000)
  ok(gui.state.opened.length === 0, '会话始终没出现 ⇒ 不调用 openSession')
  const text = hintText(gui)
  ok(text.includes('新会话已建好 sess-dddddddd'), '失败时也要给出可点提示')
  ok(text.includes('自动切换没成功'), '失败原因要如实写在提示里')
}

{
  const gui = bootGui({ listed: [ID], openThrows: true })
  await gui.clock.advance(4000)
  const text = hintText(gui)
  ok(text.includes('sessions.retain: unknown session'), `openSession 抛错要带出真实原因（实际「${text}」）`)
  ok(gui.state.refreshCalls >= 1, 'openSession 抛错后要先 refresh() 再重试一次')
}

// ─────────────────────────────── 5. 刷新页面后：已处理指纹 ⇒ 不重放
{
  const gui = bootGui({ listed: [ID], storage: { 'dsh-domain-bridge.uiOpen.handled': `${AT}|${ID}` } })
  await gui.clock.advance(20000)
  ok(gui.state.opened.length === 0, '已处理过的请求在页面刷新后不许再抢一次焦点')
  ok(gui.state.fetchCalls >= 1, '但仍要照常轮询（下一条请求还要能切）')
}

// ─────────────────────────────── 6. 宿主还是旧版（/ui-open 404）：退避后停掉轮询，不刷屏
{
  const gui = bootGui({ payload: 'FAIL' })
  await gui.clock.advance(20000)
  const callsAfterBackoff = gui.state.fetchCalls
  ok(callsAfterBackoff >= 5, '连续失败要计到 5 次（才停）')
  await gui.clock.advance(60000)
  ok(gui.state.fetchCalls === callsAfterBackoff, '连续 5 次读不到后应停掉轮询（旧版宿主不刷 404）')
}

console.log(`[client-auto-open] 用例 ${passed} 条全部通过`)
