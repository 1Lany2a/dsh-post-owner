/** Static checks for the repository workbench's actions and state projection. */

import fs from 'node:fs'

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

// 仓库相对路径：`<plugin>/test/` → `<plugin>/space/hub.html`。
const GUI = new URL('../space/hub.html', import.meta.url)

try {
  const text = fs.readFileSync(GUI, 'utf8')

  // ── A. 暂停能力必须从可呼出集合消失（T12）
  eq(/\/pause/.test(text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')), false, 'A1 脚本里不再有 /pause（注释除外）')
  ok(!text.includes("'/pause'") && !text.includes('"/pause"'), 'A2 HUB_UI 不再含 /pause')
  ok(!text.includes("'/resume'"), 'A3 HUB_UI 不再含 /resume')
  ok(!text.includes("'/pause-all'"), 'A4 HUB_UI 不再含 /pause-all')
  ok(
    ['post', 'claim', 'handoff', 'exit', 'terminate'].every((action) => text.includes(`data-hub-action="${action}"`)) &&
    text.includes('window.__dshPostDeskHost?.openPostAction?.') &&
    !/data-hub-action="(?:retire|register)"/.test(text),
    'A5 岗位动作统一转发给宿主操作窗口，旧退役和注册入口已撤下',
  )
  ok(!text.includes('data-act="toggle"'), 'A6 会话卡的暂停/恢复按钮已删')

  // ── B. J6：/adopt 幽灵入口已摘掉
  ok(!text.includes('data-act="adopt"'), 'B1 不再有 /adopt 按钮')
  ok(!text.includes('cmd: `/adopt'), 'B2 不再生成 /adopt 命令')
  ok(
    /const body = c\.unregistered\s*\? `<div class="unreg-note"[^\n]*\n\s*:\s*`\$\{collaborationInboxHtml\(c\.main\)\}\$\{domainsSection\(c\)\}/.test(text),
    'B3 未接入项目只显示接入说明，已接入项目才渲染岗位槽',
  )

  // ── C. posts[] 消费（T15 第二批核心）
  ok(text.includes('st.posts'), 'C1 mapState 消费 /state.posts')
  ok(text.includes('postsOfProject'), 'C2 按项目归并 posts')
  /* 2026-11-11 重构：岗位行的三态不再来自旧槽位字段 `postState`，而是账本 `posts[].state`。
     这里检查**两条真实分支**（空岗补行 / 墓碑补行）同时成立，比原来那句"包含某个词"更硬：
     只留一个词可能是残留，两条分支都在才说明三态真的接上了。 */
  ok(
    text.includes("slot.state = 'vacant'") && text.includes("row.state === 'terminated'"),
    'C3 岗位三态来自 posts[].state（空岗补 vacant / 墓碑补 terminated）',
  )
  ok(
    text.includes('slot.vacant = true') && text.includes('vacantSlotHtml'),
    'C4 空岗仍渲染成可认领的槽（vacant 可见）',
  )
  ok(text.includes('pendingHandoff'), 'C5 槽位带 pendingHandoff（交接窗口数据）')
  // ── C6–C9 交接中必须"看得见"（体系主 2026-11-02 明确要求，不许只挂数据不渲染）
  ok(text.includes('is-handoff'), 'C6 槽位有 is-handoff 类（交接中的视觉标记）')
  ok(text.includes('交接中'), 'C7 页面文案里出现「交接中」字样')
  /* 2026-11-11：标题行里现在多了「层级小标签」（`${subTag}`，用于体系卡里的 main 这种
     "层级上的主"），所以不再按整串字面量比对 —— 改用「labHtml 与 handoffTag 在同一条
     模板里相邻出现」这个结构判据，加标签也不会误报。 */
  ok(/\$\{labHtml\(s\.kind, s\.name\)\}[^\n]*\$\{handoffTag\}/.test(text), 'C8 交接标签真的插进了槽位标题行（不是只定义变量）')
  ok(text.includes('.slot.is-handoff'), 'C9 有配套样式（虚线边框），不是空 class')

  // ── D. 脚本块仍能解析（把每个 inline script 抽出来喂 node --check 由外部做；这里只做粗检）
  const scripts = [...text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  ok(scripts.length >= 2, 'D1 至少两个 script 块')
  for (const [i, body] of scripts.entries()) {
    eq(typeof body, 'string', `D2.${i + 1} script 块是可抽取的字符串`)
    ok(!/^\s*<script/.test(body), `D3.${i + 1} script 块没被 HTML 标签污染`)
  }

  const clientText = fs.readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')
  const confirmStart = clientText.indexOf('function renderConfirm(option) {')
  const confirmation = clientText.slice(confirmStart, clientText.indexOf('const needsAck', confirmStart))
  const isLeavingPost = String.raw`/^\/(?:handoff|exit)(?:\s|$)/.test(option.line || '')`
  ok(confirmation.includes(isLeavingPost) &&
     confirmation.includes("confirmEl.append(el('p', 'dbhm-confirm-desc', POSTLOG_CONFIRMATION_NOTE))"),
  'E1 交接与离岗在确认界面显示断点提醒')
  const newHandoffHint = clientText.indexOf("if (handoff) wrap.append(el('p', 'dbhm-form-sub', POSTLOG_CONFIRMATION_NOTE))")
  ok(newHandoffHint >= 0 && newHandoffHint < clientText.indexOf("handoff ? '创建并交接'"),
    'E2 新建继任会话在提交前展示断点提醒')
} catch (error) {
  fail += 1
  fails.push(`未捕获异常：${error && error.message ? error.message : String(error)}`)
  console.log(`[FAIL] 未捕获异常：${error && error.stack ? error.stack : String(error)}`)
}

const total = pass + fail
if (fail === 0) {
  console.log(`[gui-contract] 用例 ${total} 条全部通过`)
  process.exit(0)
} else {
  console.log(`[gui-contract] 用例 ${total} 条，PASS ${pass} / FAIL ${fail}`)
  process.exit(1)
}
