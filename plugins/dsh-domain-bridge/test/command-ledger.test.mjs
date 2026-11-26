/**
 * 命令层 → 账本 的行为验收（**断言看账本，不看回执里的词**）。
 *
 * 1.0 首批（2026-11-15）起命令面只有六条：`/status /post /claim /handoff /exit /terminate`。
 * 每个写命令跑完都读 `posts.json`：
 *
 *   /claim     成功 ⇒ 该岗 ownerSessionId ＝ 本会话
 *   /exit      成功 ⇒ 该岗 ownerSessionId 变空（且回执写清"岗位空缺、会话仍可用"）
 *   /post      成功 ⇒ 账本多出该岗、且 ownerSessionId 为空
 *   /handoff   成功 ⇒ 同一把锁里换人（前任离岗、继任在岗）
 *   /terminate 成功 ⇒ 空岗变墓碑；有负责人 ⇒ 拒绝且账本不变
 *   /status    永远只读（字节不变）
 *
 * 为什么坚持"看账本"：旧 `/release` 曾经可以"回执说已交出、账本一个人都没动"，
 * 那种假绿只有读盘才抓得到。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildCommandDefs } from '../lib/adapters/dsh/commands.js'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-cmd-ledger-'))
process.env.DSH_DOMAIN_BRIDGE_HOME = path.join(ROOT, 'home')
fs.mkdirSync(process.env.DSH_DOMAIN_BRIDGE_HOME, { recursive: true })

let passed = 0
let failed = 0
const failures = []
async function kase(id, title, fn) {
  try {
    await fn()
    passed += 1
    console.log(`[PASS] ${id} ${title}`)
  } catch (error) {
    failed += 1
    failures.push({ id, title, message: String(error && error.message ? error.message : error) })
    console.log(`[FAIL] ${id} ${title} — ${error && error.message ? error.message : String(error)}`)
  }
}

let seq = 0
function caseDir() {
  const dir = path.join(ROOT, `c${++seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
const postShape = (o = {}) => ({
  name: 'asr',
  layer: 'domain',
  project: 'p',
  ownerSessionId: null,
  since: null,
  by: null,
  note: '',
  createdAt: '2026-11-01T00:00:00.000Z',
  createdBy: 'seed',
  revision: 1,
  lastOperationId: null,
  pendingHandoff: null,
  meta: {},
  history: [],
  terminatedAt: null,
  terminatedBy: null,
  terminateNote: null,
  ...o,
})
function seed(stateDir, posts) {
  fs.writeFileSync(
    path.join(stateDir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 20 }, posts }, null, 2),
    'utf8',
  )
}
function readBook(stateDir) {
  return JSON.parse(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'))
}
function ownerOf(stateDir, postId) {
  const row = readBook(stateDir).posts[postId]
  return row ? row.ownerSessionId : undefined
}
function postOf(stateDir, postId) {
  return readBook(stateDir).posts[postId] || null
}
function findPostByName(stateDir, name) {
  return Object.values(readBook(stateDir).posts || {}).find((row) => row.name === name && !row.terminatedAt) || null
}
const textOf = (r) => (typeof r === 'string' ? r : String((r && r.text) || ''))

/** 真原语 + 假 ctx：只要不真的去建会话/发消息，五原语都能跑。 */
function makeDefs(stateDir) {
  const ctx = { tools: { register() {} } }
  const config = { stateDir, domainsFile: path.join(stateDir, 'domains.json') }
  const primitives = buildPostOwnerTools(ctx, config)
  const defs = buildCommandDefs(ctx, { config, primitives })
  return { ctx, config, defs, primitives }
}
/**
 * 调用者的 cwd 必须指向**项目目录本身**（目录名＝项目名）：原语用 cwd 推项目，
 * 推不出就直接拒，根本进不到业务逻辑——这是测试环境问题，不是命令 bug。
 */
function invFor(stateDir) {
  const projectDir = path.join(stateDir, 'p')
  fs.mkdirSync(projectDir, { recursive: true })
  return (rawInput, id) => ({
    agent: { id, cwd: projectDir, session: { header: { cwd: projectDir } } },
    cwd: projectDir,
    rawInput,
    commandId: `cmd-${id}-${Math.random().toString(36).slice(2, 8)}`,
  })
}

await kase('L1', '/claim 成功后：posts.json 里该岗 ownerSessionId ＝ 本会话', async () => {
  const stateDir = caseDir()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape() } })
  const { defs } = makeDefs(stateDir)
  const out = await defs.find((d) => d.name === 'claim').handler(invFor(stateDir)('p:asr', 'session-l1'))
  console.log('  回执首行：', textOf(out).split('\n').slice(0, 2).join(' / '))
  assert.equal(ownerOf(stateDir, 'p:asr'), 'session-l1', '账本里 ownerSessionId 必须等于本会话')
})

await kase('L2', '/exit 成功后：该岗 ownerSessionId 变空，回执写清"岗位空缺、会话仍可用"', async () => {
  const stateDir = caseDir()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-l2', since: '2026-11-01T00:00:00.000Z' }) } })
  const { defs } = makeDefs(stateDir)
  const out = await defs.find((d) => d.name === 'exit').handler(invFor(stateDir)('', 'session-l2'))
  assert.equal(ownerOf(stateDir, 'p:asr'), null, '账本里该岗必须变成空岗')
  const text = textOf(out)
  assert.match(text, /已退出/, `回执必须说"已退出"（实际：${text.slice(0, 120)}）`)
  assert.match(text, /空缺/, '回执必须说清岗位现在是空缺')
  assert.match(text, /会话仍然可用/, '回执必须说清会话还能继续用')
})

await kase('L2b', '/exit 在无岗时：如实报"没有变更"，且账本字节不变（零写盘）', async () => {
  const stateDir = caseDir()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-someone' }) } })
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const { defs } = makeDefs(stateDir)
  const out = await defs.find((d) => d.name === 'exit').handler(invFor(stateDir)('', 'session-l2b'))
  const after = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  assert.equal(before, after, '无岗退出不许写账本')
  assert.match(textOf(out), /没有(发生)?变更/, '无岗时必须如实报告没有变更')
})

await kase('L3', '/post 成功后：账本多出该岗，且 ownerSessionId 为空', async () => {
  const stateDir = caseDir()
  // 开岗需要覆盖该项目的权限：先让本会话是体系主（seed 一条 system 岗位归它）。
  seed(stateDir, {
    'tixiweihu:p1': {
      postId: 'tixiweihu:p1',
      ...postShape({ name: 'system', layer: 'system', project: 'tixiweihu', ownerSessionId: 'session-l3' }),
    },
  })
  const { defs } = makeDefs(stateDir)
  await defs.find((d) => d.name === 'post').handler(invFor(stateDir)('p:docs', 'session-l3'))
  const created = findPostByName(stateDir, 'docs')
  assert.ok(created, '账本里必须真的多出这个岗位（按名字找）')
  assert.equal(created.ownerSessionId, null, '新开的岗必须是空岗')
})

await kase('L4', '/exit <别人的岗>：退的是**它**，不是我自己（命门）', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    // A 持有 X（被退出的目标）
    'p:x1': { postId: 'p:x1', ...postShape({ name: 'x', layer: 'domain', project: 'p', ownerSessionId: 'session-A' }) },
    // B（调用者）持有体系主岗 ⇒ 有代退出权限
    'tixiweihu:p1': { postId: 'tixiweihu:p1', ...postShape({ name: 'system', layer: 'system', project: 'tixiweihu', ownerSessionId: 'session-B' }) },
  })
  const { defs } = makeDefs(stateDir)
  const out = await defs.find((d) => d.name === 'exit').handler(invFor(stateDir)('p:x', 'session-B'))
  console.log('  回执首行：', textOf(out).split('\n')[0].slice(0, 100))

  const x = postOf(stateDir, 'p:x1')
  const system = postOf(stateDir, 'tixiweihu:p1')
  assert.equal(x.ownerSessionId, null, 'X 必须被退出来（这是调用者指名的那个）')
  assert.equal(system.ownerSessionId, 'session-B', '**体系主岗必须还在 B 名下**——退错人就是这个断言红')
})

await kase('L5', '/exit 回执：成功必须出现「已退出」，失败不许出现（假红防线）', async () => {
  const okDir = caseDir()
  seed(okDir, {
    'p:asr': { postId: 'p:asr', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: 'session-l5' }) },
  })
  const okDefs = makeDefs(okDir).defs
  const okOut = await okDefs.find((d) => d.name === 'exit').handler(invFor(okDir)('p:asr', 'session-l5'))
  assert.match(textOf(okOut), /已退出/, '成功回执必须写「已退出」')

  // 失败一侧：目标不存在 ⇒ 不许说已退出
  const badDir = caseDir()
  seed(badDir, {})
  const badDefs = makeDefs(badDir).defs
  const badOut = await badDefs.find((d) => d.name === 'exit').handler(invFor(badDir)('p:nope', 'session-l5'))
  assert.ok(!/已退出/.test(textOf(badOut)), `失败回执不许出现「已退出」（实际：${textOf(badOut).slice(0, 80)}）`)
})

await kase('L6', '/terminate：空岗变墓碑；有负责人的岗 ⇒ 拒绝且账本不变', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'tixiweihu:p1': { postId: 'tixiweihu:p1', ...postShape({ name: 'system', layer: 'system', project: 'tixiweihu', ownerSessionId: 'session-l6' }) },
    'p:vacant': { postId: 'p:vacant', ...postShape({ name: 'vacant', layer: 'domain', project: 'p' }) },
    'p:busy': { postId: 'p:busy', ...postShape({ name: 'busy', layer: 'domain', project: 'p', ownerSessionId: 'session-other' }) },
  })
  const { defs } = makeDefs(stateDir)
  const cmd = defs.find((d) => d.name === 'terminate')

  await cmd.handler(invFor(stateDir)('p:vacant', 'session-l6'))
  assert.ok(postOf(stateDir, 'p:vacant').terminatedAt, '空岗必须被终结（terminatedAt 非空）')

  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  await cmd.handler(invFor(stateDir)('p:busy', 'session-l6'))
  const after = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  assert.equal(before, after, '有负责人的岗不许终结，账本必须一个字节都不变')
})

await kase('L7', '/handoff --to：目标必须是宿主认识的会话（一串编出来的 id 不给岗）', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'tixiweihu:p1': { postId: 'tixiweihu:p1', ...postShape({ name: 'system', layer: 'system', project: 'tixiweihu', ownerSessionId: 'session-l7' }) },
    'p:asr': { postId: 'p:asr', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: 'session-old' }) },
  })
  const { defs } = makeDefs(stateDir)
  const cmd = defs.find((d) => d.name === 'handoff')
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const out = await cmd.handler(invFor(stateDir)('p:asr --to session-11111111-2222-3333-4444-555555555555', 'session-l7'))
  const after = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  assert.equal(before, after, '目标证据不足时必须拒绝，且账本零变化')
  assert.match(textOf(out), /没有宿主证据|没有已知会话/, `回执要说清"证据不足"（实际：${textOf(out).slice(0, 120)}）`)
})

await kase('L8', '/status 只读：报告当前任职与版本，账本字节不变', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:asr': { postId: 'p:asr', ...postShape({ name: 'asr', revision: 7, ownerSessionId: 'session-l8' }) },
  })
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const { defs } = makeDefs(stateDir)
  const out = await defs.find((d) => d.name === 'status').handler(invFor(stateDir)('', 'session-l8'))
  const after = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  assert.equal(before, after, '/status 不许写账本')
  const text = textOf(out)
  assert.match(text, /p:asr/, '回执要点名岗位')
  assert.match(text, /7/, '回执要带版本')
})

await kase('L9', '/exit 不写旧账 domains.json（旧账剥离：写点必须只剩 posts.json）', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-l9', since: '2026-11-01T00:00:00.000Z' }) },
  })
  const domainsFile = path.join(stateDir, 'domains.json')
  fs.writeFileSync(
    domainsFile,
    JSON.stringify({ version: 2, owners: { 'p:asr': { sessionId: 'session-l9' } }, registrations: {} }, null, 2),
    'utf8',
  )
  const before = fs.readFileSync(domainsFile, 'utf8')
  const { defs } = makeDefs(stateDir)
  await defs.find((d) => d.name === 'exit').handler(invFor(stateDir)('', 'session-l9'))
  assert.equal(fs.readFileSync(domainsFile, 'utf8'), before, '旧账 domains.json 一个字节都不许改')
})

await kase('L10', '空账本首次建制：`/post` 开体系主岗 → `/claim` 首任认领（**全程只用公开入口**）', async () => {
  // 用户裁定："删 /register 之前，要用公开入口从空账本完整跑过一次开岗和首次认领。"
  // 这条就是那次演练：不直调原语、不写夹具，账本是空的。
  const stateDir = caseDir()
  fs.writeFileSync(path.join(stateDir, 'posts.json'), JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: {}, posts: {} }, null, 2), 'utf8')
  const { defs } = makeDefs(stateDir)
  const inv = invFor(stateDir)

  const openOut = await defs.find((d) => d.name === 'post').handler(inv('p:system --note 首批建制演练', 'session-boot'))
  assert.match(textOf(openOut), /已开岗/, `开岗回执（${textOf(openOut).slice(0, 120)}）`)
  const opened = findPostByName(stateDir, 'system')
  assert.ok(opened, '账本里必须真的出现体系主岗')
  assert.equal(opened.ownerSessionId, null, '开出来的必须是空岗')
  const bookAfterOpen = readBook(stateDir)
  assert.ok(bookAfterOpen.bootstrappedAt, '空账本开第一个体系主岗必须写 bootstrappedAt（自举只此一次）')

  const claimOut = await defs.find((d) => d.name === 'claim').handler(inv('p:system', 'session-boot'))
  assert.match(textOf(claimOut), /已认领/, `认领回执（${textOf(claimOut).slice(0, 160)}）`)
  assert.equal(ownerOf(stateDir, opened.postId), 'session-boot', '首任认领必须真的落到账本')

  const statusOut = await defs.find((d) => d.name === 'status').handler(inv('', 'session-boot'))
  assert.match(textOf(statusOut), /体系/, '查任职要能看到这是体系主岗')
})

await kase('L11', '命令接单时就绑定"所指的那段任职"：裸 `/exit` 与带岗位的 `/exit` 都把版本+现任交给原语', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:asr': { postId: 'p:asr', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: 'session-l11', revision: 9 }) },
    'p:ui': { postId: 'p:ui', ...postShape({ name: 'ui', layer: 'domain', project: 'p', ownerSessionId: 'session-other', revision: 3 }) },
  })
  const { defs } = makeDefs(stateDir)
  const seen = []
  const spy = {
    ...defs.find((d) => d.name === 'exit'),
    async handler(invocation) {
      // 用真实的退出定义，但把原语换成"只记录参数"的探针 —— 这样能看清命令交出了什么，而不改行为。
      const real = defs.find((d) => d.name === 'exit')
      return real.handler(invocation)
    },
  }
  void spy
  // 直接替换原语：buildCommandDefs 拿到的 prims 是对象，这里构造一份带探针的。
  const { ctx, config, primitives } = makeDefs(stateDir)
  const probed = {
    ...primitives,
    release: {
      async execute(args) {
        seen.push(args)
        return { ok: true, code: null, message: 'probe-ok', operationId: args.operationId }
      },
    },
  }
  const { buildCommandDefs: build } = await import('../lib/adapters/dsh/commands.js')
  const commands = build(ctx, { config, primitives: probed })
  const exit = commands.find((d) => d.name === 'exit')
  const inv = invFor(stateDir)

  // ① 裸 `/exit`：应当是"我持有那个岗"的版本 + 现任
  await exit.handler(inv('', 'session-l11'))
  assert.equal(seen.length, 1, '应当调用了一次原语')
  assert.equal(seen[0].postId, undefined, '裸 /exit 不指定岗位（由原语自己找）')
  assert.equal(seen[0].expectedRevision, 9, `裸 /exit 必须绑定当前版本（实际 ${seen[0].expectedRevision}）`)
  assert.equal(seen[0].expectedOwnerSessionId, 'session-l11', '裸 /exit 必须绑定当前现任')

  // ② 带岗位的 `/exit`：绑定的是**那个岗**的版本 + 现任
  await exit.handler(inv('p:ui', 'session-l11'))
  assert.equal(seen.length, 2)
  assert.equal(seen[1].postId, 'p:ui')
  assert.equal(seen[1].expectedRevision, 3, '带岗位时绑那个岗的版本')
  assert.equal(seen[1].expectedOwnerSessionId, 'session-other', '带岗位时绑那个岗的现任')

  // ③ 无岗 + 裸 `/exit`：不编造前提（交给原语报"没有变更"）
  await exit.handler(inv('', 'session-nobody-l11'))
  assert.equal(seen.length, 3)
  assert.equal(seen[2].expectedRevision, undefined, '无岗时不编造版本')
  assert.equal(seen[2].expectedOwnerSessionId, undefined, '无岗时不编造现任')
})

await kase('L12', '`/handoff --to <完整id>`：宿主没有活 Agent、但**落盘过**这条会话 ⇒ 接受（真机演练撞出来的洞）', async () => {
  const stateDir = caseDir()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: 'session-old', revision: 2 }) } })
  // 造一个"宿主落过盘"的会话目录，并把 store 指过去（commands.js 用 DSH_SESSION_STORE / DSH_HOME 找它）。
  const store = path.join(stateDir, '..', 'sessions')
  const target = 'session-484b84ed-1907-4c4d-8068-9cd819ab4d24'
  fs.mkdirSync(path.join(store, '--proj--', target), { recursive: true })
  fs.writeFileSync(path.join(store, '--proj--', target, 'session.v4.jsonl.zstd'), 'stub', 'utf8')
  const prev = process.env.DSH_SESSION_STORE
  process.env.DSH_SESSION_STORE = store
  try {
    const { defs } = makeDefs(stateDir)
    const out = await defs.find((d) => d.name === 'handoff').handler(invFor(stateDir)(`p:asr --to ${target}`, 'session-old'))
    assert.equal(out.kind, 'success', `落盘证据足够时应当交接成功（实际：${String(out.text).slice(0, 140)}）`)
    assert.equal(ownerOf(stateDir, 'p:asr'), target, '账本里必须真的换人')
  } finally {
    if (prev === undefined) delete process.env.DSH_SESSION_STORE
    else process.env.DSH_SESSION_STORE = prev
  }
})

await kase('L13', '`/handoff --to <完整id>`：既没活 Agent、也没落盘、也不在账本 ⇒ 拒绝并说明证据不足', async () => {
  const stateDir = caseDir()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ name: 'asr', layer: 'domain', project: 'p', ownerSessionId: 'session-old', revision: 2 }) } })
  const store = path.join(stateDir, '..', 'sessions-empty')
  fs.mkdirSync(store, { recursive: true })
  const prev = process.env.DSH_SESSION_STORE
  process.env.DSH_SESSION_STORE = store
  try {
    const { defs } = makeDefs(stateDir)
    const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
    const out = await defs.find((d) => d.name === 'handoff').handler(
      invFor(stateDir)('p:asr --to session-ffffffff-0000-0000-0000-000000000000', 'session-old'),
    )
    assert.equal(out.kind, 'error', '没有证据就必须拒绝')
    assert.match(String(out.text), /没有宿主证据/, `文案要说清是"拿不到证据"（实际：${String(out.text).slice(0, 120)}）`)
    assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '拒绝路径账本不变')
  } finally {
    if (prev === undefined) delete process.env.DSH_SESSION_STORE
    else process.env.DSH_SESSION_STORE = prev
  }
})

/* ── 2026-11-17（补证②）：**把"读到的版本"带到提交里** ──
   页面预检通过 ⇒ 提交时账本已经变了 ⇒ 必须被事务拒，不能"按新版本悄悄改"。
   这三条钉的是命令层真的把 `--expected-revision` 交给原语，而不是自己重读一遍版本。 */
async function seedSystemAndTarget(stateDir, actor, targetRev) {
  seed(stateDir, {
    'p:system': {
      postId: 'p:system',
      ...postShape({ name: 'system', layer: 'system', ownerSessionId: actor, revision: 3 }),
    },
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-holder', revision: targetRev }) },
  })
}

await kase('L14', '/duty --expected-revision <页面读到的版本>：声明与现状不一致 ⇒ REVISION_CONFLICT + 账本零变化', async () => {
  const stateDir = caseDir()
  await seedSystemAndTarget(stateDir, 'session-l14', 5)
  const { defs } = makeDefs(stateDir)
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const out = await defs.find((d) => d.name === 'duty').handler(invFor(stateDir)('p:asr --note 页面写的新职责 --expected-revision 4', 'session-l14'))
  assert.equal(out.kind, 'error', '必须拒绝')
  assert.match(String(out.text), /REVISION_CONFLICT|版本/, `要说明是版本冲突（实际：${String(out.text).slice(0, 140)}）`)
  assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '冲突路径账本零字节变化')
})

await kase('L15', '/duty --expected-revision 与现状一致 ⇒ 提交成功，且只改 post.note', async () => {
  const stateDir = caseDir()
  await seedSystemAndTarget(stateDir, 'session-l15', 5)
  const { defs } = makeDefs(stateDir)
  const out = await defs.find((d) => d.name === 'duty').handler(invFor(stateDir)('p:asr --note 页面写的新职责 --expected-revision 5', 'session-l15'))
  assert.equal(out.kind, 'success', `应成功（实际：${textOf(out).slice(0, 140)}）`)
  const row = postOf(stateDir, 'p:asr')
  assert.equal(row.note, '页面写的新职责', '职责写进去了')
  assert.equal(row.revision, 6, '版本 +1')
  assert.equal(row.ownerSessionId, 'session-holder', '任职没有被动过')
})

await kase('L16', '/claim --expected-revision <旧版本>：页面看到的是空岗，提交前被人抢先认领 ⇒ 拒绝', async () => {
  const stateDir = caseDir()
  seed(stateDir, { 'p:asr': { postId: 'p:asr', ...postShape({ revision: 4 }) } })
  const { defs } = makeDefs(stateDir)
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const out = await defs.find((d) => d.name === 'claim').handler(invFor(stateDir)('p:asr --expected-revision 3', 'session-l16'))
  assert.equal(out.kind, 'error', '必须拒绝')
  assert.match(String(out.text), /REVISION_CONFLICT|版本/, `要说明是版本冲突（实际：${String(out.text).slice(0, 140)}）`)
  assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before, '冲突路径账本零字节变化')
})

await kase('L16b', '/claim --to：只有有权主体能指派给宿主已知的会话', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:system': { postId: 'p:system', ...postShape({ name: 'system', layer: 'system', ownerSessionId: 'session-manager' }) },
    'p:asr': { postId: 'p:asr', ...postShape() },
  })
  const assignee = 'session-9b197298-1e87-4b33-8b46-c8d3d2cd55c0'
  const { ctx, defs } = makeDefs(stateDir)
  ctx.agents = { get: (id) => id === assignee ? { id } : undefined }
  const claim = defs.find((d) => d.name === 'claim')
  const invoke = invFor(stateDir)
  const before = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
  const line = `p:asr --to ${assignee} --expected-revision 1 --operation-id delegate-claim`
  for (const [raw, actor, message] of [
    ['p:asr --to', 'session-manager', /指定/],
    ['p:asr --to session-8870b4ab-a6e2-4070-aac5-d446aee9908a', 'session-manager', /没有宿主证据/],
    [line, 'session-unassigned', /AUTHORITY_DENIED|无权|权限/],
  ]) {
    const denied = await claim.handler(invoke(raw, actor))
    assert.equal(denied.kind, 'error')
    assert.match(textOf(denied), message)
    assert.equal(fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8'), before)
  }
  const result = await claim.handler(invoke(line, 'session-manager'))
  assert.equal(result.kind, 'success', textOf(result))
  assert.equal(ownerOf(stateDir, 'p:asr'), assignee)
  assert.equal(postOf(stateDir, 'p:asr').revision, 2)
  const retried = await claim.handler(invoke(line, 'session-manager'))
  assert.equal(retried.kind, 'success', textOf(retried))
  assert.equal(postOf(stateDir, 'p:asr').revision, 2)
})

await kase('L17', '`--operation-id` 重试：同一次操作提交两次，账本只变一次（幂等沿用原操作号）', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:system': { postId: 'p:system', ...postShape({ name: 'system', layer: 'system', ownerSessionId: 'session-l17', revision: 1 }) },
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-holder', revision: 2 }) },
  })
  // 目标会话要有"宿主落过盘"的证据（与 L12 同一手法）
  const store = path.join(stateDir, '..', 'sessions')
  const target = 'session-77777777-7777-7777-7777-777777777777'
  fs.mkdirSync(path.join(store, '--proj--', target), { recursive: true })
  fs.writeFileSync(path.join(store, '--proj--', target, 'session.v4.jsonl.zstd'), 'stub', 'utf8')
  const prev = process.env.DSH_SESSION_STORE
  process.env.DSH_SESSION_STORE = store
  try {
    const { defs } = makeDefs(stateDir)
    const handoff = defs.find((d) => d.name === 'handoff')
    const line = `p:asr --to ${target} --expected-revision 2 --operation-id op-retry-1`
    const first = await handoff.handler(invFor(stateDir)(line, 'session-l17'))
    const afterFirst = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
    const revisionAfterFirst = postOf(stateDir, 'p:asr').revision
    const second = await handoff.handler(invFor(stateDir)(line, 'session-l17'))
    const afterSecond = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
    assert.equal(first.kind, 'success', `第一次应成功（实际 ${textOf(first).slice(0, 120)}）`)
    assert.equal(afterSecond, afterFirst, `同一操作号重试不许再改账本（第二次回执：${textOf(second).slice(0, 140)}）`)
    assert.equal(postOf(stateDir, 'p:asr').revision, revisionAfterFirst, '版本只涨一次')
  } finally {
    if (prev === undefined) delete process.env.DSH_SESSION_STORE
    else process.env.DSH_SESSION_STORE = prev
  }
})

await kase('L18', '`--operation-id` 幂等闸：同号重试（哪怕版本已变）只回放、不再执行', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:system': { postId: 'p:system', ...postShape({ name: 'system', layer: 'system', ownerSessionId: 'session-l18', revision: 1 }) },
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-holder', revision: 2 }) },
  })
  const store = path.join(stateDir, '..', 'sessions')
  const target = 'session-88888888-8888-8888-8888-888888888888'
  fs.mkdirSync(path.join(store, '--proj--', target), { recursive: true })
  fs.writeFileSync(path.join(store, '--proj--', target, 'session.v4.jsonl.zstd'), 'stub', 'utf8')
  const prev = process.env.DSH_SESSION_STORE
  process.env.DSH_SESSION_STORE = store
  try {
    const { defs } = makeDefs(stateDir)
    const handoff = defs.find((d) => d.name === 'handoff')
    const first = await handoff.handler(invFor(stateDir)(`p:asr --to ${target} --expected-revision 2 --operation-id op-idem-1`, 'session-l18'))
    assert.equal(first.kind, 'success', `第一次应成功（实际 ${textOf(first).slice(0, 120)}）`)
    const afterFirst = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
    // 关键：第二次带的是**当前**版本（3），版本锁拦不住它，只有操作号的幂等闸能拦
    const second = await handoff.handler(invFor(stateDir)(`p:asr --to ${target} --expected-revision 3 --operation-id op-idem-1`, 'session-l18'))
    const afterSecond = fs.readFileSync(path.join(stateDir, 'posts.json'), 'utf8')
    assert.match(textOf(second), /已经执行过|没有重复执行/, `第二次应是回放（实际 ${textOf(second).slice(0, 140)}）`)
    assert.equal(afterSecond, afterFirst, '回放不许再改账本')
    assert.equal(postOf(stateDir, 'p:asr').revision, 3, '版本只涨一次')
  } finally {
    if (prev === undefined) delete process.env.DSH_SESSION_STORE
    else process.env.DSH_SESSION_STORE = prev
  }
})

await kase('L19', '命令输入：`--note` 不带引号也能吃完整句（自由文本跨词），账本存全句', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:system': { postId: 'p:system', ...postShape({ name: 'system', layer: 'system', ownerSessionId: 'session-l19', revision: 1 }) },
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-holder', revision: 2 }) },
  })
  const { defs } = makeDefs(stateDir)
  const duty = defs.find((d) => d.name === 'duty')
  const out = await duty.handler(invFor(stateDir)('p:asr --note 带 空格 的 职责', 'session-l19'))
  assert.equal(out.kind, 'success', `应成功（实际 ${textOf(out).slice(0, 140)}）`)
  assert.equal(postOf(stateDir, 'p:asr').note, '带 空格 的 职责', 'note 必须存完整句子，不是第一个词')
})

await kase('L20', '命令输入：双引号包住的值去掉引号、保留内部空格', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:system': { postId: 'p:system', ...postShape({ name: 'system', layer: 'system', ownerSessionId: 'session-l20', revision: 1 }) },
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-holder', revision: 2 }) },
  })
  const { defs } = makeDefs(stateDir)
  const duty = defs.find((d) => d.name === 'duty')
  const out = await duty.handler(invFor(stateDir)('p:asr --note "带 空格 的 职责"', 'session-l20'))
  assert.equal(out.kind, 'success', `应成功（实际 ${textOf(out).slice(0, 140)}）`)
  assert.equal(postOf(stateDir, 'p:asr').note, '带 空格 的 职责', '引号只是分组，不许原样进值')
})

await kase('L21', '命令输入：`--note=一段 两段` 的 `--key=value` 形式也吃完整句', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:system': { postId: 'p:system', ...postShape({ name: 'system', layer: 'system', ownerSessionId: 'session-l21', revision: 1 }) },
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-holder', revision: 2 }) },
  })
  const { defs } = makeDefs(stateDir)
  const duty = defs.find((d) => d.name === 'duty')
  const out = await duty.handler(invFor(stateDir)('p:asr --note=一段 两段', 'session-l21'))
  assert.equal(out.kind, 'success', `应成功（实际 ${textOf(out).slice(0, 140)}）`)
  assert.equal(postOf(stateDir, 'p:asr').note, '一段 两段', '--key=value 要拆对键值，且自由文本继续跨词')
})

await kase('L22', '命令输入：未闭合引号按字面处理，剩余整串不丢', async () => {
  const stateDir = caseDir()
  seed(stateDir, {
    'p:system': { postId: 'p:system', ...postShape({ name: 'system', layer: 'system', ownerSessionId: 'session-l22', revision: 1 }) },
    'p:asr': { postId: 'p:asr', ...postShape({ ownerSessionId: 'session-holder', revision: 2 }) },
  })
  const { defs } = makeDefs(stateDir)
  const duty = defs.find((d) => d.name === 'duty')
  const out = await duty.handler(invFor(stateDir)('p:asr --note "未闭合 的 职责', 'session-l22'))
  assert.equal(out.kind, 'success', `应成功（实际 ${textOf(out).slice(0, 140)}）`)
  assert.equal(postOf(stateDir, 'p:asr').note, '"未闭合 的 职责', '未闭合引号按字面保留，剩余整串不许吞掉')
})

await kase('L23', '命令输入：`/project link --root "带 空格 的路径"` 记下完整路径（不被空格截断）', async () => {
  const stateDir = caseDir()
  const rootWithSpaces = path.join(ROOT, 'proj with spaces')
  fs.mkdirSync(rootWithSpaces, { recursive: true })
  seed(stateDir, {
    'p:system': { postId: 'p:system', ...postShape({ name: 'system', layer: 'system', ownerSessionId: 'session-l23', revision: 1 }) },
  })
  const { defs } = makeDefs(stateDir)
  const project = defs.find((d) => d.name === 'project')
  const out = await project.handler(invFor(stateDir)(`link p --root "${rootWithSpaces}"`, 'session-l23'))
  assert.equal(out.kind, 'success', `应成功（实际 ${textOf(out).slice(0, 200)}）`)
  const flat = (value) => String(value).replace(/\\/g, '/').toLowerCase()
  assert.ok(flat(textOf(out)).includes(flat(rootWithSpaces)),
    `回执里的项目根必须是完整路径（实际 ${textOf(out).slice(0, 240)}）`)
})

console.log(`\n[command-ledger] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
if (failed) {
  console.log('失败项：')
  for (const f of failures) console.log(`  - ${f.id} ${f.title}\n    ${f.message}`)
  process.exitCode = 1
}
