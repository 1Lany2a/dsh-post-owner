/**
 * 代操作通知专项（D2）：**代退役之后，被释放的那条会话得知道自己的岗位没了。**
 *
 * 钉住施工清单 D2 的四条硬约定：
 *   1. `inject` 对离线目标**不排队**（`adapters/dsh/messaging.js` 的 `unreachable-race`，一个字节都不写）
 *      ⇒ 回执必须如实写"没送到"，不许假装成功；
 *   2. 插件里**没有重投 worker**（`core/board.js` 头注释自己点名）⇒ **不做**补发、不写 pending 队列；
 *   3. best-effort：投递失败/抛错**绝不影响** `release` 的返回值（账本变化照常成立、`ok` 仍是 true）；
 *   4. 拒绝路径**零通知**（且账本零写盘）：被拒的 `release` 一个 send 都不许试。
 *
 * 全部用假件注入 `send`，不连真实宿主。P1–P6 的编号与施工清单一一对应。
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildPostOwnerTools } from '../lib/adapters/dsh/tools-v2.js'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-proxy-ops-'))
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
function eq(actual, expected, m) {
  assert.deepEqual(actual, expected, m)
}
function ok(cond, m) {
  assert.ok(cond, m)
}

let seq = 0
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
/** 一个独立状态目录（`config.stateDir` 决定 stateRoot，不碰真实 home）。 */
function caseDir() {
  const dir = path.join(ROOT, `c${++seq}`)
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
function seed(dir, posts) {
  fs.writeFileSync(
    path.join(dir, 'posts.json'),
    JSON.stringify({ schemaVersion: 2, updatedAt: new Date().toISOString(), seq: { p: 20 }, posts }, null, 2),
    'utf8',
  )
}
function postsBytes(dir) {
  return fs.readFileSync(path.join(dir, 'posts.json'))
}
function ownerOf(dir, postId) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')).posts[postId].ownerSessionId
}
function as(id, cwd) {
  return { agent: { id, cwd } }
}

/**
 * 假 `send`：**记账 + 可配置结果**。它是本套件唯一的投递依赖，
 * 用法照 `handoff-wiring.test.mjs` 的 `fakeDefs()`（不连真实宿主）。
 */
function fakeSend(options = {}) {
  const calls = []
  return {
    calls,
    definition: {
      execute: async (args, exec) => {
        calls.push({ args, exec })
        if (options.throws) throw new Error(options.throws)
        if (options.result) return options.result
        return { delivered: true, mode: args.mode }
      },
    },
  }
}
/**
 * ctx/装配：`send` 走**现成的那一份**（宿主工具表 `ctx.tools.get('send')`，
 * `bridge.js` 就是把 1.0 的 send 注册在那儿）。`send:null` ⇒ 工具表里没有它。
 */
function toolsWith({ stateDir, send }) {
  const ctx = { tools: { get: (name) => (name === 'send' ? send || null : null) } }
  return buildPostOwnerTools(ctx, { stateDir })
}

const MAIN = 'session-main-1' // 持 p:p2（layer=project, project=p）⇒ cover 得了 p 项目
const WORKER = 'session-worker-1' // 持 p:y1（layer=domain）⇒ 只 cover 自己那个岗
const TARGET = 'session-away-1' // p:x1 的负责人（被代退役的人）

// ══════════════════════════════════════════ P1 在线目标：真的投出去了

await kase('P1', '代退役 + 目标在线 ⇒ notify.delivered=true，send 恰好 1 次且 mode=inject', async () => {
  const dir = caseDir()
  seed(dir, {
    'p:x1': { postId: 'p:x1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: TARGET }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
  })
  const send = fakeSend()
  const tools = toolsWith({ stateDir: dir, send: send.definition })
  const receipt = await tools.release.execute({ postId: 'p:x1', expectedRevision: 1, operationId: 'op-p1' }, as(MAIN))

  eq(receipt.ok, true, `代退役应当成功（实际 ${receipt.code || ''} ${receipt.message || ''}）`)
  eq(receipt.notify.delivered, true, 'notify.delivered 必须为 true（目标在线、inject 已进 inbox）')
  eq(receipt.notify.attempted, true, 'notify.attempted 必须为 true')
  eq(receipt.notify.target, TARGET, 'notify.target 是被释放的那条会话')
  eq(send.calls.length, 1, 'send.execute **恰好**被调 1 次（多一次就是重复通知）')
  eq(send.calls[0].args.mode, 'inject', 'mode 必须是 inject（只塞上下文，不唤醒）')
  eq(send.calls[0].args.target, TARGET, 'target 是被释放会话的 id')
  ok(send.calls[0].args.message.includes('p:asr'), `message 必须含岗位键 p:asr（实际：${send.calls[0].args.message}）`)
  eq(ownerOf(dir, 'p:x1'), null, '账本照常改成空岗')
  eq(receipt.postId, 'p:x1', '不传重复 id 也不许改成别的岗')
})

// ══════════════════════════════════════════ P1b 重放：不再提交、不再通知

await kase('P1b', '同一 operationId 重放 ⇒ replayed=true、账本不再变、send 不重复发', async () => {
  const dir = caseDir()
  seed(dir, {
    'p:x1': { postId: 'p:x1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: TARGET }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
  })
  const send = fakeSend()
  const tools = toolsWith({ stateDir: dir, send: send.definition })
  const args = { postId: 'p:x1', expectedRevision: 1, operationId: 'op-p1b' }
  const first = await tools.release.execute(args, as(MAIN))
  eq(first.ok, true, '第一次应当成功')
  eq(send.calls.length, 1, '第一次发了 1 条通知')
  const snapshot = fs.readFileSync(path.join(dir, 'posts.json'), 'utf8')

  const second = await tools.release.execute(args, as(MAIN))
  eq(second.ok, true, '重放回成功')
  eq(second.replayed, true, '必须标明这是重放')
  eq(fs.readFileSync(path.join(dir, 'posts.json'), 'utf8'), snapshot, '重放不许再写账本')
  eq(send.calls.length, 1, '**重放不许再发一次通知**（多一次就是给同一个人刷屏）')
  eq(second.notify && second.notify.attempted, false, '重放回执里 notify.attempted=false')
  eq(second.notify && second.notify.reason, 'replayed', 'reason=replayed')
})

// ══════════════════════════════════════════ P2 离线目标：如实报没送到

await kase('P2', '代退役 + 目标离线 ⇒ delivered=false 且带 reason；账本照常已改（不受通知影响）', async () => {
  const dir = caseDir()
  seed(dir, {
    'p:x1': { postId: 'p:x1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: TARGET }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
  })
  const send = fakeSend({ result: { delivered: false, reason: 'unreachable-race' } })
  const tools = toolsWith({ stateDir: dir, send: send.definition })
  const receipt = await tools.release.execute({ postId: 'p:x1', expectedRevision: 1, operationId: 'op-p2' }, as(MAIN))

  eq(receipt.ok, true, '投递失败不许把 release 变成失败（账本已经改了）')
  eq(receipt.notify.attempted, true, '确实尝试过')
  eq(receipt.notify.delivered, false, '离线目标必须如实报 delivered=false')
  eq(receipt.notify.reason, 'unreachable-race', 'reason 如实带出来（离线不排队，没有"稍后会送"）')
  eq(receipt.notify.target, TARGET, 'target 不变')
  eq(ownerOf(dir, 'p:x1'), null, '**账本已经改了**：通知成败不影响原语结论')
  eq(send.calls.length, 1, '失败也是尝试了 1 次（不做重试/补发）')
})

// ══════════════════════════════════════════ P3 自己交出自己：不发

await kase('P3', '自己交出自己 ⇒ attempted=false / reason=self-release，send 零调用', async () => {
  const dir = caseDir()
  seed(dir, {
    'p:x1': { postId: 'p:x1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: TARGET }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
  })
  const send = fakeSend()
  const tools = toolsWith({ stateDir: dir, send: send.definition })

  // 自己交出自己：postId 指向自己那个岗
  const byId = await tools.release.execute({ postId: 'p:p2', expectedRevision: 1, operationId: 'op-p3a' }, as(MAIN))
  eq(byId.ok, true, '自己交出自己本来就合法')
  eq(byId.notify.attempted, false, '自己交出自己**不发**通知')
  eq(byId.notify.reason, 'self-release', 'reason 必须是 self-release')
  eq(send.calls.length, 0, '一次 send 都不许调')
  eq(ownerOf(dir, 'p:p2'), null, '账本照常改成空岗')

  // 常态路径：不带 postId 交出自己当前持有的岗 —— 同样不发
  const beforeNoop = postsBytes(dir)
  const noPostId = await tools.release.execute({ operationId: 'op-p3b' }, as(WORKER))
  // 2026-11-15：WORKER 这时没岗，但**没岗不是错误**（用户裁定：如实报告"没有变更"）。
  // 判据随之改成"成功但没有变更"，并且同样不许发通知。
  eq(noPostId.ok, true, '没岗时如实报告没有变更（不再当错误）')
  eq(noPostId.detail.changed, false, 'detail.changed 必须是 false')
  eq(noPostId.detail.reason, 'no-post-held', '理由 no-post-held')
  eq(Object.prototype.hasOwnProperty.call(noPostId, 'notify'), false, '没有变更就不该有通知字段')
  eq(send.calls.length, 0, '没有变更 ⇒ send 零调用')
  ok(beforeNoop.equals(postsBytes(dir)), '没有变更 ⇒ **账本一个字节都不动**（命门：noop 不许写盘）')
})

await kase('P3b', '不带 postId 交出自己持有的岗（常态路径）⇒ 也是 self-release，send 零调用', async () => {
  const dir = caseDir()
  seed(dir, {
    'p:y1': { postId: 'p:y1', ...postShape({ name: 'y', project: 'p', ownerSessionId: WORKER }) },
  })
  const send = fakeSend()
  const tools = toolsWith({ stateDir: dir, send: send.definition })
  const receipt = await tools.release.execute({ operationId: 'op-p3c' }, as(WORKER))
  eq(receipt.ok, true, '持岗会话不带 postId 交出自己那个岗')
  eq(receipt.notify.attempted, false, '常态路径同样不发通知')
  eq(receipt.notify.reason, 'self-release', 'reason=self-release')
  eq(send.calls.length, 0, 'send 零调用')
})

// ══════════════════════════════════════════ P4 send 不可用：不抛、账本照常已改

await kase('P4', '拿不到 send 定义 ⇒ attempted=false / send-unavailable，不抛，账本照常已改', async () => {
  const dir = caseDir()
  seed(dir, {
    'p:x1': { postId: 'p:x1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: TARGET }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
  })
  // 宿主工具表里没有 send，config 里也没有 defs
  const tools = toolsWith({ stateDir: dir, send: null })
  const receipt = await tools.release.execute({ postId: 'p:x1', expectedRevision: 1, operationId: 'op-p4' }, as(MAIN))

  eq(receipt.ok, true, '送不出通知也不能影响 release 成功')
  eq(receipt.notify.attempted, false, '没拿到 send ⇒ attempted=false')
  eq(receipt.notify.reason, 'send-unavailable', 'reason 必须是 send-unavailable')
  eq(ownerOf(dir, 'p:x1'), null, '账本照常改成空岗')
})

// ══════════════════════════════════════════ P5 拒绝路径：零写盘 + 零通知

await kase('P5', '越权代退役被拒 ⇒ ok=false、send 零调用、账本字节不变', async () => {
  const dir = caseDir()
  seed(dir, {
    'p:x1': { postId: 'p:x1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: TARGET }) },
    'p:y1': { postId: 'p:y1', ...postShape({ name: 'y', project: 'p', ownerSessionId: WORKER }) },
  })
  const send = fakeSend()
  const tools = toolsWith({ stateDir: dir, send: send.definition })
  const before = postsBytes(dir)
  const receipt = await tools.release.execute({ postId: 'p:x1', expectedRevision: 1, operationId: 'op-p5' }, as(WORKER))

  eq(receipt.ok, false, 'domain 岗的负责人越权代退役必须被拒')
  eq(receipt.code, 'AUTHORITY_DENIED', '拒绝码 AUTHORITY_DENIED')
  eq(receipt.detail.reason, 'authority', '理由 authority')
  eq(send.calls.length, 0, '**拒绝路径零通知**：一个 send 都不许试')
  eq(Object.prototype.hasOwnProperty.call(receipt, 'notify'), false, '拒绝回执不该出现 notify（连"没发"都不必说）')
  ok(before.equals(postsBytes(dir)), '账本字节未变（拒绝路径零写盘）')
  eq(ownerOf(dir, 'p:x1'), TARGET, '目标岗的负责人纹丝不动')
})

// ══════════════════════════════════════════ P6 send 抛错：不许变成崩溃

await kase('P6', 'send.execute 抛错 ⇒ release 不抛、notify 如实写失败、脚本继续', async () => {
  const dir = caseDir()
  seed(dir, {
    'p:x1': { postId: 'p:x1', ...postShape({ name: 'asr', project: 'p', ownerSessionId: TARGET }) },
    'p:p2': { postId: 'p:p2', ...postShape({ name: 'main', layer: 'project', project: 'p', ownerSessionId: MAIN }) },
  })
  const send = fakeSend({ throws: 'host dispatch exploded' })
  const tools = toolsWith({ stateDir: dir, send: send.definition })
  const receipt = await tools.release.execute({ postId: 'p:x1', expectedRevision: 1, operationId: 'op-p6' }, as(MAIN))

  eq(receipt.ok, true, 'best-effort 不许变成崩溃：release 必须仍然成功')
  eq(receipt.notify.attempted, true, '尝试过')
  eq(receipt.notify.delivered, false, '抛错 ⇒ 没送到')
  eq(receipt.notify.reason, 'send-threw', 'reason 如实写 send-threw')
  ok(String(receipt.notify.error).includes('host dispatch exploded'), '原始错误带出来（排障要用）')
  eq(ownerOf(dir, 'p:x1'), null, '账本照常已改')
  // 脚本能继续：后面还能正常调一次工具
  const again = await tools.release.execute({ postId: 'p:x1', expectedRevision: 1, operationId: 'op-p6b' }, as(MAIN))
  eq(again.ok, false, '空岗再 release ⇒ 被拒（说明工具实例仍然可用，没被上一次抛错弄坏）')
})

// ---------------------------------------------------------------- 收尾

if (process.env.KEEP_TMP !== '1') {
  try {
    fs.rmSync(ROOT, { recursive: true, force: true })
  } catch {
    /* best effort */
  }
}

if (failures.length) {
  console.log('')
  console.log('--- 失败明细 ---')
  for (const item of failures) console.log(`${item.id} ${item.title}\n  ${item.message}`)
}
console.log(`[proxy-ops] 用例 ${passed + failed} 条，PASS ${passed} / FAIL ${failed}`)
process.exitCode = failed ? 1 : 0
