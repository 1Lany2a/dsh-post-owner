/**
 * 账本 v2（`lib/core/posts.js`）专项测试 —— 施工卡 T2 的验收。
 *
 * 钉住四件事（SPEC §3）：
 *   1. 读写与版本闸：缺席＝空体系（不建目录）；坏文件＝LEDGER_CORRUPTED；版本过新＝SCHEMA_TOO_NEW；
 *   2. 锁与原子写：跨进程锁（死 pid 接管、活 pid 等超时、只删自己的锁）；唯一名 tmp（不许留 .tmp）；
 *   3. 幂等：同一个 operationId 回放；换了内容 ⇒ OPERATION_DUPLICATED；recent-ops 只留 200 条；
 *   4. 旧格式只读投影：owners + registrations 两节并成一张岗位表，`writable:false`。
 *
 * 纪律：临时目录 mkdtemp + finally 清理 + DSH_DOMAIN_BRIDGE_HOME 隔离，绝不碰真实 state。
 */

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'

let pass = 0
let fail = 0
const fails = []
function ok(cond, msg) {
  if (cond) pass += 1
  else {
    fail += 1
    fails.push(msg)
    console.log(`[FAIL] ${msg}`)
  }
}
function eq(actual, expected, msg) {
  ok(actual === expected, `${msg}（期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}）`)
}

const mod = (name) => import(new URL(`../lib/core/${name}.js`, import.meta.url).href)
const roots = []
function mk() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-posts-ledger-'))
  roots.push(root)
  process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(root, 'home')
  fs.mkdirSync(path.join(root, 'home'), { recursive: true })
  return root
}
function stateDirOf(root) {
  return path.join(root, 'state')
}
function postOf(overrides) {
  return {
    name: 'demo',
    layer: 'domain',
    project: 'p',
    ownerSessionId: null,
    since: null,
    by: null,
    note: '',
    createdAt: '2026-11-01T00:00:00.000Z',
    createdBy: 'session-seed',
    revision: 1,
    lastOperationId: null,
    pendingHandoff: null,
    meta: {},
    history: [],
    terminatedAt: null,
    terminatedBy: null,
    terminateNote: null,
    ...overrides,
  }
}
/** 直接落一本账（模拟 T14 迁移产出的初始状态）。 */
function seedBook(root, posts, seq = {}) {
  const dir = stateDirOf(root)
  fs.mkdirSync(dir, { recursive: true })
  const book = { schemaVersion: 2, updatedAt: new Date().toISOString(), seq, posts: {} }
  for (const [id, value] of Object.entries(posts)) book.posts[id] = { postId: id, ...postOf(value) }
  fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify(book, null, 2))
  return dir
}
/** 目录树内容哈希：断言"**业务真值**一个字节都没写"（安全日志 security.jsonl 是 T6 的证据留痕，不算业务写盘）。 */
function hashTree(dir) {
  const out = {}
  const walk = (base) => {
    let entries = []
    try {
      entries = fs.readdirSync(base, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(base, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name !== 'security.jsonl') out[path.relative(dir, full)] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex')
    }
  }
  walk(dir)
  return out
}
function noTmpLeftovers(dir) {
  try {
    const walk = (base) => {
      for (const entry of fs.readdirSync(base, { withFileTypes: true })) {
        const full = path.join(base, entry.name)
        if (entry.isDirectory()) {
          if (walk(full)) return true
        } else if (/\.tmp$/.test(entry.name)) return true
      }
      return false
    }
    return walk(dir) === false
  } catch {
    return true
  }
}

try {
  const P = await mod('posts')

  // ── A. 读：缺席不建目录；坏文件不抛；版本闸
  {
    const root = mk()
    const dir = stateDirOf(root)
    const absent = P.readBook(dir)
    eq(absent.ok, true, 'A1 账本缺席＝空体系（不是错误）')
    eq(absent.book, null, 'A2 缺席时 book 为 null')
    eq(absent.exists, false, 'A3 缺席时 exists=false')
    ok(!fs.existsSync(dir), 'A4 读操作不得创建工作目录（拒绝零写盘的地基）')
    eq(P.postsFile(''), null, 'A5 没有 stateDir ⇒ 路径为 null（不猜）')
    eq(P.readBook('').ok, false, 'A6 没有 stateDir 时读失败但不抛')
  }
  {
    const root = mk()
    const dir = stateDirOf(root)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'posts.json'), '{ 这不是 JSON ')
    const r = P.readBook(dir)
    eq(r.ok, false, 'B1 坏 JSON ⇒ ok:false')
    eq(r.code, P.CODES.LEDGER_CORRUPTED, 'B2 坏 JSON ⇒ LEDGER_CORRUPTED')
    eq(r.book, null, 'B3 坏 JSON ⇒ 不返回半本书')
  }
  {
    const root = mk()
    const dir = stateDirOf(root)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify({ schemaVersion: 3, posts: {} }))
    const r = P.readBook(dir)
    eq(r.ok, false, 'B4 版本过新 ⇒ ok:false')
    eq(r.code, P.CODES.SCHEMA_TOO_NEW, 'B5 版本过新 ⇒ SCHEMA_TOO_NEW（绝不猜着解析）')
  }
  {
    const root = mk()
    const dir = stateDirOf(root)
    fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(path.join(dir, 'posts.json'), JSON.stringify({ schemaVersion: 2, posts: [] }))
    eq(P.readBook(dir).code, P.CODES.LEDGER_CORRUPTED, 'B6 posts 不是对象 ⇒ LEDGER_CORRUPTED')
  }

  // ── C. 规范化：缺字段补全、seq 自愈、三态派生
  {
    const book = P.normalizeBook({
      schemaVersion: 1,
      posts: { 'p:p7': { name: 'ui', project: 'p', ownerSessionId: 'session-a' } },
    })
    const post = book.posts['p:p7']
    eq(book.schemaVersion, 2, 'C1 规范化后 schemaVersion 升到 2')
    eq(post.layer, 'domain', 'C2 缺 layer ⇒ 按名字推（domain）')
    eq(post.revision, 1, 'C3 缺 revision ⇒ 1')
    eq(post.pendingHandoff, null, 'C4 缺 pendingHandoff ⇒ null')
    ok(Array.isArray(post.history) && post.history.length === 0, 'C5 缺 history ⇒ []')
    ok(post.meta && typeof post.meta === 'object', 'C6 缺 meta ⇒ {}')
    eq(book.seq.p, 8, 'C7 seq 自愈：已有序号 p7 ⇒ 下一个 8')
    eq(P.postState(post), 'staffed', 'C8 有负责人 ⇒ staffed')
    eq(P.postState({ ...post, ownerSessionId: null }), 'vacant', 'C9 空岗 ⇒ vacant')
    eq(P.postState({ ...post, terminatedAt: '2026-01-01T00:00:00Z' }), 'terminated', 'C10 有墓碑 ⇒ terminated（优先于 staffed）')
  }
  {
    eq(P.layerOfName('system'), 'system', 'C11 保留名 system ⇒ system 层')
    eq(P.layerOfName('main'), 'project', 'C12 保留名 main ⇒ project 层')
    eq(P.layerOfName('ui'), 'domain', 'C13 普通名 ⇒ domain 层')
    eq(P.seqOfPostId('p:p12'), 12, 'C14 postId 序号解析')
    eq(P.seqOfPostId('tixiweihu:ui'), null, 'C15 旧键没有序号 ⇒ null')
    eq(P.projectFromPostId('p:p3'), 'p', 'C16 项目前缀解析')
    eq(P.nameFromPostId('p:p3'), 'p3', 'C17 名字兜底解析')
  }

  // ── D. 分配器：不撞已有 id，per-project 独立
  {
    const book = { schemaVersion: 2, seq: {}, posts: { 'p:p1': postOf({ postId: 'p:p1' }), 'p:p2': postOf({ postId: 'p:p2' }) } }
    eq(P.allocatePostId(book, 'p'), 'p:p3', 'D1 从已有序号往后分配')
    eq(book.seq.p, 4, 'D2 seq 递增')
    eq(P.allocatePostId(book, 'q'), 'q:p1', 'D3 另一个项目从 1 开始（postId 含项目前缀，不会撞）')
    const odd = { schemaVersion: 2, seq: { p: 2 }, posts: { 'p:p1': postOf({ postId: 'p:p1' }), 'p:p2': postOf({ postId: 'p:p2' }) } }
    eq(P.allocatePostId(odd, 'p'), 'p:p3', 'D4 seq 落后于实际 id 时仍不撞')
  }

  // ── E. 原子写：唯一名 tmp，不留残渣；写入后能读回
  {
    const root = mk()
    const dir = stateDirOf(root)
    const book = P.emptyBook()
    book.posts['p:p1'] = { postId: 'p:p1', ...postOf({ name: 'a' }) }
    const written = P.writeBookAtomic(P.postsFile(dir), book)
    ok(written.bytes > 0, 'E1 写入返回字节数')
    ok(noTmpLeftovers(dir), 'E2 原子写不得留下 .tmp（固定名 tmp 会静默丢写）')
    const back = P.readBook(dir)
    eq(back.ok, true, 'E3 写进去的能读回来')
    eq(Object.keys(back.book.posts).length, 1, 'E4 读回的岗位数一致')
    eq(back.book.schemaVersion, 2, 'E5 落盘 schemaVersion=2')
  }
  {
    const root = mk()
    const dir = stateDirOf(root)
    // 20 次连续事务写：每次都必须落地、文件始终合法、没有 tmp 残渣。
    for (let i = 0; i < 20; i += 1) {
      P.transact(dir, {
        type: 'probe',
        operationId: `op-seq-${i}`,
        plan(book) {
          book.posts[`p:p${i + 1}`] = { postId: `p:p${i + 1}`, ...postOf({ name: `n${i}`, project: 'p' }) }
          return { ok: true, receipt: { ok: true, code: null, message: 'ok', operationId: `op-seq-${i}`, postId: `p:p${i + 1}`, revision: 1 }, event: { postId: `p:p${i + 1}`, prevRevision: 0, newRevision: 1 } }
        },
      })
    }
    const back = P.readBook(dir)
    eq(Object.keys(back.book.posts).length, 20, 'E6 20 次事务全部落地（没有静默丢写）')
    ok(noTmpLeftovers(dir), 'E7 20 次写之后没有 .tmp 残渣')
    ok(!fs.existsSync(path.join(dir, 'posts.json.lock')), 'E8 事务结束后锁文件已释放')
  }

  // ── F. 锁：活 pid 等超时；死 pid 接管；只删自己的锁
  {
    const root = mk()
    const dir = stateDirOf(root)
    P.writeBookAtomic(P.postsFile(dir), P.emptyBook())
    const lockFile = `${P.postsFile(dir)}.lock`
    fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }))
    const r = P.withBookLock(dir, () => 'never')
    eq(r.ok, false, 'F1 活 pid 占着锁 ⇒ 拿不到')
    eq(r.reason, 'locked', 'F2 拿不到锁的理由是 locked（不硬写）')
    eq(fs.readFileSync(lockFile, 'utf8').includes(String(process.pid)), true, 'F3 超时不许删别人的锁')
    fs.unlinkSync(lockFile)
  }
  {
    const root = mk()
    const dir = stateDirOf(root)
    P.writeBookAtomic(P.postsFile(dir), P.emptyBook())
    const lockFile = `${P.postsFile(dir)}.lock`
    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, at: new Date().toISOString() }))
    const r = P.withBookLock(dir, () => 'done')
    eq(r.ok, true, 'F4 死 pid 的锁 ⇒ 接管一次并成功')
    eq(r.value, 'done', 'F5 接管后函数真的执行了')
    ok(!fs.existsSync(lockFile), 'F6 结束后自己的锁被删掉')
  }

  // ── G. 幂等：回放 / 冲突 / 上限 200
  {
    const root = mk()
    const dir = stateDirOf(root)
    const run = (operationId, value) =>
      P.transact(dir, {
        type: 'op',
        operationId,
        args: { value },
        plan(book) {
          book.posts[`p:p${Object.keys(book.posts).length + 1}`] = { postId: `p:p${Object.keys(book.posts).length + 1}`, ...postOf({ name: `v${value}`, project: 'p' }) }
          return { ok: true, receipt: { ok: true, code: null, message: `wrote ${value}`, operationId, postId: 'p:p1', revision: 1 }, event: null }
        },
      })
    const first = run('op-dup-1', 1)
    eq(first.ok, true, 'G1 第一次成功')
    eq(first.replayed, undefined, 'G2 第一次不是回放')
    const countAfterFirst = Object.keys(P.readBook(dir).book.posts).length
    const second = run('op-dup-1', 1)
    eq(second.ok, true, 'G3 同一个 operationId + 同内容 ⇒ 回放成功')
    eq(second.replayed, true, 'G4 回放标记为 replayed')
    eq(Object.keys(P.readBook(dir).book.posts).length, countAfterFirst, 'G5 回放不产生第二次写入')
    const third = run('op-dup-1', 2)
    eq(third.ok, false, 'G6 同一个 operationId + 不同内容 ⇒ 拒绝')
    eq(third.code, P.CODES.OPERATION_DUPLICATED, 'G7 拒绝码是 OPERATION_DUPLICATED')
    eq(third.zeroWrite, true, 'G8 拒绝时零写盘')
  }
  {
    const root = mk()
    const dir = stateDirOf(root)
    for (let i = 0; i < P.RECENT_OPS_MAX + 5; i += 1) {
      P.transact(dir, {
        type: 'op',
        operationId: `op-cap-${i}`,
        plan() {
          return { ok: true, receipt: { ok: true, code: null, message: 'ok', operationId: `op-cap-${i}`, revision: 1 }, event: null }
        },
      })
    }
    const recent = P.readRecentOps(dir)
    eq(recent.entries.length, P.RECENT_OPS_MAX, 'G9 recent-ops 只留最近 200 条')
    eq(recent.entries[recent.entries.length - 1].operationId, `op-cap-${P.RECENT_OPS_MAX + 4}`, 'G10 保留的是最新的那条')
  }

  // ── H. 拒绝零写盘：plan 拒绝时账本与目录都不动
  {
    const root = mk()
    const dir = stateDirOf(root)
    const r = P.transact(dir, {
      type: 'op',
      operationId: 'op-reject-1',
      plan() {
        return { ok: false, code: P.CODES.AUTHORITY_DENIED, message: 'nope' }
      },
    })
    eq(r.ok, false, 'H1 plan 拒绝 ⇒ 事务失败')
    eq(r.code, P.CODES.AUTHORITY_DENIED, 'H2 错误码透传')
    eq(r.zeroWrite, true, 'H3 明确零写盘')
    ok(!fs.existsSync(dir), 'H4 拒绝路径连状态目录都不建')
  }
  {
    const root = mk()
    const dir = seedBook(root, { 'p:p1': { name: 'a', project: 'p' } })
    const before = hashTree(dir)
    P.transact(dir, { type: 'op', operationId: 'op-reject-2', plan: () => ({ ok: false, code: P.CODES.POST_NOT_FOUND, message: 'nope' }) })
    eq(JSON.stringify(hashTree(dir)), JSON.stringify(before), 'H5 已有账本时拒绝仍一字节不动')
  }
  {
    const root = mk()
    const dir = seedBook(root, { 'p:p1': { name: 'a', project: 'p' } })
    fs.writeFileSync(path.join(dir, 'posts.json'), '{ broken')
    const before = hashTree(dir)
    const r = P.transact(dir, { type: 'op', operationId: 'op-reject-3', plan: () => ({ ok: true, receipt: { ok: true }, event: null }) })
    eq(r.ok, false, 'H6 坏账本 ⇒ 事务拒绝')
    eq(r.code, P.CODES.LEDGER_CORRUPTED, 'H7 坏账本 ⇒ LEDGER_CORRUPTED')
    eq(JSON.stringify(hashTree(dir)), JSON.stringify(before), 'H8 坏账本下拒绝，一字节不动（进只读诊断模式）')
  }

  // ── I. 事件流：一行一条、形状对、只追加
  {
    const root = mk()
    const dir = stateDirOf(root)
    const r = P.appendEvent(dir, {
      operationId: 'op-ev-1',
      operationType: 'claim',
      postId: 'p:p1',
      postName: 'asr',
      actorSessionId: 'session-a',
      asAuthority: 'system',
      previousOwner: null,
      newOwner: 'session-b',
      prevRevision: 1,
      newRevision: 2,
      kind: 'work',
    })
    eq(r.ok, true, 'I1 事件追加成功')
    const file = P.eventFile(dir)
    ok(fs.existsSync(file), 'I2 事件落到 state/ledger/YYYY-MM-DD.jsonl')
    const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
    eq(lines.length, 1, 'I3 一次追加一行')
    const ev = JSON.parse(lines[0])
    eq(ev.operationId, 'op-ev-1', 'I4 事件带 operationId')
    eq(ev.operationType, 'claim', 'I5 事件带 operationType')
    eq(ev.postId, 'p:p1', 'I6 事件带 postId')
    eq(ev.actorSessionId, 'session-a', 'I7 事件带 actorSessionId')
    eq(ev.asAuthority, 'system', 'I8 事件带 asAuthority')
    eq(ev.previousOwner, null, 'I9 事件带 previousOwner')
    eq(ev.newOwner, 'session-b', 'I10 事件带 newOwner')
    eq(ev.prevRevision, 1, 'I11 事件带 prevRevision')
    eq(ev.newRevision, 2, 'I12 事件带 newRevision')
    eq(ev.kind, 'work', 'I13 kind 落在白名单内')
    P.appendEvent(dir, { operationId: 'op-ev-2', operationType: 'release' })
    eq(fs.readFileSync(file, 'utf8').trim().split('\n').length, 2, 'I14 事件只追加不改写')
    // 预留 kind（kb/meeting/ticket）**接受但今天没有生产者**（SPEC §3.2 的"预留"；T10 起不再被改写成 work）
    P.appendEvent(dir, { operationId: 'op-ev-3', operationType: 'x', kind: 'kb' })
    const last = JSON.parse(fs.readFileSync(file, 'utf8').trim().split('\n').pop())
    eq(last.kind, 'kb', 'I15 预留 kind（kb/meeting/ticket）原样保留，不被改写成 work')
    eq(P.RESERVED_EVENT_KINDS.join(','), 'kb,meeting,ticket', 'I16 预留 kind 清单可导出（测试与文档共用一份）')
  }

  // ── J. 旧格式只读投影（T14 的输入）
  {
    const root = mk()
    const legacy = path.join(root, 'domains.json')
    fs.writeFileSync(
      legacy,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: '2026-11-01T00:00:00Z',
        owners: {
          'p:asr': { project: 'p', domain: 'asr', sessionId: 'session-a', since: '2026-10-01T00:00:00Z' },
          'p:vacant': { project: 'p', domain: 'vacant', sessionId: null, createdAt: '2026-10-01T00:00:00Z', postNote: '空岗' },
        },
        registrations: {
          'p:system': { project: 'p', domain: 'system', sessionId: 'session-sys', layer: 'system', since: '2026-09-01T00:00:00Z' },
          'p:main': { project: 'p', domain: 'main', sessionId: 'session-main', layer: 'project', since: '2026-09-02T00:00:00Z' },
        },
      }),
    )
    const read = P.readLegacyBook(legacy)
    eq(read.ok, true, 'J1 旧格式能读')
    eq(read.writable, false, 'J2 旧格式**只读**（绝不写回去）')
    eq(read.posts.length, 4, 'J3 两节并成一张表（4 条）')
    const byKey = new Map(read.posts.map((row) => [row.legacyKey, row]))
    eq(byKey.get('p:system').layer, 'system', 'J4 registrations 的 system 层被识别')
    eq(byKey.get('p:main').layer, 'project', 'J5 registrations 的 project 层被识别')
    eq(byKey.get('p:asr').layer, 'domain', 'J6 owners 的条目默认 domain 层')
    eq(byKey.get('p:vacant').ownerSessionId, null, 'J7 空岗的 ownerSessionId 是 null')
    ok(byKey.get('p:asr').legacy === true, 'J8 投影条目带 legacy 标记（迁移时能分辨）')
    const absent = P.readLegacyBook(path.join(root, 'nope.json'))
    eq(absent.ok, true, 'J9 旧册缺席 ⇒ ok（空体系）')
    eq(absent.posts.length, 0, 'J10 旧册缺席 ⇒ 0 条')
    eq(P.readLegacyBook('').ok, false, 'J11 没给路径 ⇒ ok:false（不猜）')
  }

  // ── K. 派生视图：三态段与计数（/state.posts[] 的来源）
  {
    const book = P.normalizeBook({
      schemaVersion: 2,
      posts: {
        'p:p1': postOf({ postId: 'p:p1', name: 'a', ownerSessionId: 'session-a', revision: 3 }),
        'p:p2': postOf({ postId: 'p:p2', name: 'b', ownerSessionId: null }),
        'p:p3': postOf({ postId: 'p:p3', name: 'c', ownerSessionId: null, terminatedAt: '2026-10-01T00:00:00Z' }),
      },
    })
    const rows = P.postsView(book)
    eq(rows.length, 3, 'K1 三条岗位都进视图')
    eq(rows.map((row) => row.state).join(','), 'staffed,vacant,terminated', 'K2 三态按 postId 排序且正确')
    eq(rows[0].key, 'p:p1', 'K3 兼容键位 key 仍给出')
    eq(rows[0].postId, 'p:p1', 'K4 新键位 postId 同时给出')
    eq(rows[0].revision, 3, 'K5 视图带 revision')
    const counts = P.postsCountsOf(book)
    eq(counts.total, 3, 'K6 计数 total')
    eq(counts.staffed, 1, 'K7 计数 staffed')
    eq(counts.vacant, 1, 'K8 计数 vacant')
    eq(counts.terminated, 1, 'K9 计数 terminated')
  }

  // ── L. 权限推导（SPEC §2.5 的表）
  {
    const book = P.normalizeBook({
      schemaVersion: 2,
      posts: {
        'p:p1': postOf({ postId: 'p:p1', name: 'system', layer: 'system', project: 'p', ownerSessionId: 'session-sys' }),
        'p:p2': postOf({ postId: 'p:p2', name: 'main', layer: 'project', project: 'p', ownerSessionId: 'session-main' }),
        'p:p3': postOf({ postId: 'p:p3', name: 'asr', layer: 'domain', project: 'p', ownerSessionId: 'session-asr' }),
      },
    })
    eq(P.authorityOf(book, 'session-nobody'), null, 'L1 无岗 ⇒ 无权限')
    const sys = P.authorityOf(book, 'session-sys')
    eq(sys.layer, 'system', 'L2 持 system 岗 ⇒ system 权限')
    eq(P.coversProject(sys, 'p'), true, 'L3 system 覆盖本项目')
    eq(P.coversProject(sys, 'other'), true, 'L4 system 覆盖所有项目')
    const main = P.authorityOf(book, 'session-main')
    eq(main.layer, 'project', 'L5 持 main 岗 ⇒ project 权限')
    eq(P.coversProject(main, 'p'), true, 'L6 project 覆盖本项目')
    eq(P.coversProject(main, 'other'), false, 'L7 project 不管别的项目')
    const asr = P.authorityOf(book, 'session-asr')
    eq(asr.layer, 'domain', 'L8 普通岗 ⇒ domain 权限')
    eq(P.coversProject(asr, 'p'), false, 'L9 domain 不管项目')
    eq(P.coversPost(asr, book.posts['p:p3']), true, 'L10 domain 能管自己那个岗')
    eq(P.coversPost(asr, book.posts['p:p1']), false, 'L11 domain 不能管别的岗')
    eq(P.coversPost(main, book.posts['p:p3']), true, 'L12 project 能管本项目所有岗')
    eq(P.coversPost(sys, book.posts['p:p3']), true, 'L13 system 能管所有岗')
  }
  {
    // 公理二：一个会话最多一个岗；账本里真有两台时取层最高并报 conflict。
    const book = P.normalizeBook({
      schemaVersion: 2,
      posts: {
        'p:p1': postOf({ postId: 'p:p1', name: 'asr', layer: 'domain', project: 'p', ownerSessionId: 'session-x' }),
        'p:p2': postOf({ postId: 'p:p2', name: 'main', layer: 'project', project: 'p', ownerSessionId: 'session-x' }),
      },
    })
    const held = P.heldPostOf(book, 'session-x')
    eq(held.post.postId, 'p:p2', 'L14 多岗时取层最高的那条')
    eq(held.conflicts.length, 1, 'L15 其余命中进 conflicts（不静默）')
    // 终结的岗位不算"占着"：退役后仍能被认领
    const book2 = P.normalizeBook({
      schemaVersion: 2,
      posts: { 'p:p1': postOf({ postId: 'p:p1', ownerSessionId: 'session-x', terminatedAt: '2026-10-01T00:00:00Z' }) },
    })
    eq(P.heldPostOf(book2, 'session-x').post, null, 'L16 已终结岗位不占会话')
  }

  // ── M. 引用解析：postId / name / 项目限定 / 墓碑提示
  {
    const book = P.normalizeBook({
      schemaVersion: 2,
      posts: {
        'p:p1': postOf({ postId: 'p:p1', name: 'ui', project: 'p' }),
        'p:p2': postOf({ postId: 'p:p2', name: 'old', project: 'p', terminatedAt: '2026-10-01T00:00:00Z' }),
      },
    })
    eq(P.resolvePost(book, { postId: 'p:p1' }).post.postId, 'p:p1', 'M1 postId 精确命中')
    eq(P.resolvePost(book, { name: 'ui' }).post.postId, 'p:p1', 'M2 name 命中活跃岗位')
    eq(P.resolvePost(book, { name: 'UI' }).post.postId, 'p:p1', 'M3 name 大小写不敏感')
    eq(P.resolvePost(book, { name: 'ui', project: 'q' }).code, P.CODES.POST_NOT_FOUND, 'M4 项目限定对不上 ⇒ 找不到')
    eq(P.resolvePost(book, { postId: 'p:p2' }).code, P.CODES.POST_TERMINATED, 'M5 命中墓碑 ⇒ POST_TERMINATED')
    eq(P.resolvePost(book, { name: 'old' }).code, P.CODES.POST_TERMINATED, 'M6 按名字命中墓碑同理')
    eq(P.resolvePost(book, { name: 'ghost' }).code, P.CODES.POST_NOT_FOUND, 'M7 完全没有 ⇒ POST_NOT_FOUND')
    eq(P.resolvePost(book, {}).code, P.CODES.POST_NOT_FOUND, 'M8 什么都没给 ⇒ POST_NOT_FOUND')
  }

  // ── M9-M12. 名字只在「项目内」唯一 + 裸名歧义不猜（SPEC §9 裁决 J2）
  {
    const book = P.normalizeBook({
      schemaVersion: 2,
      posts: {
        'p:p1': postOf({ postId: 'p:p1', name: 'ui', project: 'p' }),
        'q:p1': postOf({ postId: 'q:p1', name: 'ui', project: 'q' }),
        'p:p2': postOf({ postId: 'p:p2', name: 'docs', project: 'p' }),
      },
    })
    const ambiguous = P.resolvePost(book, { name: 'ui' })
    eq(ambiguous.code, P.CODES.POST_NOT_FOUND, 'M9 裸名在两个项目都有 ⇒ 拒绝（不猜）')
    eq(ambiguous.candidates.length, 2, 'M10 回执列出全部候选')
    eq(ambiguous.candidates.map((row) => row.postId).sort().join(','), 'p:p1,q:p1', 'M11 候选就是两个同名岗位')
    eq(P.resolvePost(book, { name: 'ui', project: 'p' }).post.postId, 'p:p1', 'M12 给了 project 就能唯一解析')
    eq(P.resolvePost(book, { name: 'ui', project: 'zzz' }).code, P.CODES.POST_NOT_FOUND, 'M13 项目限定对不上 ⇒ 找不到')
    // 只有一个候时的裸名仍可解析（向后兼容；歧义才要求写全）
    eq(P.resolvePost(book, { name: 'docs' }).post.postId, 'p:p2', 'M14 全体系只有一个同名活跃岗 ⇒ 裸名可用')
    // 项目内同名也能被项目轴分开（不允许同项目内重复，但查询必须按项目隔离）
    eq(P.findPostsByName(book, 'ui', 'q').active.length, 1, 'M15 按项目查只命中该项目那条')
    eq(P.findPostsByName(book, 'ui').active.length, 2, 'M16 不给项目时能看到两条（供消歧提示）')
  }
} catch (error) {
  fail += 1
  fails.push(`未捕获异常：${error && error.message ? error.message : String(error)}`)
  console.log(`[FAIL] 未捕获异常：${error && error.stack ? error.stack : String(error)}`)
} finally {
  for (const root of roots) {
    try {
      fs.rmSync(root, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响结论 */
    }
  }
}

const total = pass + fail
if (fail === 0) {
  console.log(`[posts-ledger] 用例 ${total} 条全部通过`)
  process.exit(0)
} else {
  console.log(`[posts-ledger] 用例 ${total} 条，PASS ${pass} / FAIL ${fail}`)
  process.exit(1)
}
