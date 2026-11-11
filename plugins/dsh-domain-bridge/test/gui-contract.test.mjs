/**
 * T15 契约测试（静态夹具）：GUI 真值 = `D:\xiangmu\space\hub.html`。
 *
 * 为什么是"静态"而不是跑浏览器：地图/卡片渲染依赖真实 /state；但**契约层**（消费哪些字段、
 * 哪些命令还能呼出、幽灵入口是否摘掉）完全可以对源码做夹具断言，且能在重启前就跑。
 * 重启后另做五项回归。
 */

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

const GUI = 'D:/xiangmu/space/hub.html'

try {
  const text = fs.readFileSync(GUI, 'utf8')

  // ── A. 暂停能力必须从可呼出集合消失（T12）
  eq(/\/pause/.test(text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '')), false, 'A1 脚本里不再有 /pause（注释除外）')
  ok(!text.includes("'/pause'") && !text.includes('"/pause"'), 'A2 HUB_UI 不再含 /pause')
  ok(!text.includes("'/resume'"), 'A3 HUB_UI 不再含 /resume')
  ok(!text.includes("'/pause-all'"), 'A4 HUB_UI 不再含 /pause-all')
  ok(text.includes("'/handoff'") && text.includes("'/retire'") && text.includes("'/register'"), 'A5 交接/退役/注册仍可呼出')
  ok(!text.includes('data-act="toggle"'), 'A6 会话卡的暂停/恢复按钮已删')

  // ── B. J6：/adopt 幽灵入口已摘掉
  ok(!text.includes('data-act="adopt"'), 'B1 不再有 /adopt 按钮')
  ok(!text.includes('cmd: `/adopt'), 'B2 不再生成 /adopt 命令')
  /* 2026-11-11 重构（卡内岗位平权）：未接入项目的提示不再是那句静态文案，
     改成 `joinHint`＝一条可直接复制的 `/register` 命令。意图没变——
     不留 `/adopt` 幽灵入口，一律指向 `/register`。 */
  ok(text.includes('joinHint: `/register'), 'B3 未接入项目仍给出指向 /register 的接入提示（joinHint）')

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
