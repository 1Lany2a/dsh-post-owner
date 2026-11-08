# 会话协作空间 · 实施说明

> 两个只读三维视图：**体系拓扑图**（topology.html，体系→项目→岗位→会话，分层堆叠）与 **文件三维图**（network.html，机制→功能→文件，三维网络）。
> 产品名「会话协作空间」；仓库 `1Lany2a/dsh-domain-role` 不改，现有会话管理入口保留。
> 数据由 `<systemRoot>/tools/build-space.mjs` 生成；页面运行期**零网络**。
> `<systemRoot>` 指体系根，默认由 `config.systemRoot` 决定。

## 0. 怎么打开

双击即可（`file://`，不需要起服务）：

| 文件 | 作用 |
|---|---|
| `topology.html` | 视图A：体系 / 项目 / 主会话 / 域 / 域会话 / 退役 / 使命 |
| `network.html` | 视图B：机制 / 功能 / 文件 / 缺口 |
| `space.data.js` | 页面通过 `<script src>` 加载的数据包装（`window.SPACE = …`） |
| `space.json` | 同一份数据的机读版：`views.topology` + `views.network` + `crossLinks` |
| `shots/` | 自验截图（1280×800、900×600、亮色） |

「会话管理入口」指向的是 **v9 设计稿（内部产物，未随仓库分发）**：本仓库不内嵌、不复制，也不外链到仓库之外的位置，免得读者以为它已经在仓库里。

## 1. 复用了什么 / 新增了什么

**复用**

- 视觉基线：v9 合并稿的 CSS token（暗＝冷黑炭灰＋低饱和灰绿，亮＝暖纸；统一黑体；双主题结构分家）。
- 数据面：`space-research/` 的实体/关系台账与契约（稳定 ID、`verified` 五值、`crossLinks`），以及它的**行内容 token 核对**做法。
- 真值：`/state`、`_registry/{registry,domains,handoff}.json`、插件源码、`tools/*.mjs`、`docs/**`、`templates/**`。

**新增**

- `<systemRoot>/tools/build-space.mjs`：以调研原型改写 —— 确定**两视图共用一份数据**（`views.topology` / `views.network`）、**确定性三维布局**（`pos` 烘进 JSON）、**双产物**（space.json + space.data.js）、**行号漂移自动重定位**、`--url` / `--out-dir` 可配。
- 三个页面：自研 canvas 2D 透视投影（零依赖、零外链），统一相机/选中/筛选/键盘/图例/面板/颜色 token。
- 跨视图映射：`crossLinks` 126 条双向可点（网络节点 → 拓扑实体；拓扑实体 → 网络机制/文件），不依赖三维坐标。

## 2. 数据面契约

```
node <systemRoot>/tools/build-space.mjs --fetch
node <systemRoot>/tools/build-space.mjs --check --fetch   # 只核对证据、不写盘；pending>0 退出码 1
# 可选：--url http://127.0.0.1:<port>/api/dsh-domain-bridge/state  --out-dir <目录>  --quiet
```

```jsonc
{
  "schemaVersion": 2,
  "generatedAt": "…",
  "views": {
    "topology": { "nodes": [...53], "edges": [...58], "stats": {...} },
    "network":  { "nodes": [...94], "edges": [...144], "stats": {...} }
  },
  "crossLinks": [{ "entityId": "domain:tixiweihu:docs", "nodeId": "m-declaration", "basis": "…" }],
  "sources": { "state": "...", "indexAt": "...", "domainsMtime": "...", "pluginVersion": "0.8.10" }
}
```

- 每条边：`evidence`（`path:line` 或 API 字段）+ `verified` ∈ `code | api | doc | derived | pending`。
- **行号漂移**：插件被现场改动（本次 `pause.js` 在生成过程中仍有 mtime 变化），生成器在 `line±40` 内按 token 重定位并写一条汇总 warning（本次 48 条）；不静默改历史、不删边。
- **失效降级**：`pending` 边照画但降透明度，面板标「证据待核」；缺口节点不连支撑边。

本次生成（**2026-10-24 10:14**，`--fetch` 现场拉，端口 8652）：

| 视图 | 节点 | 关系 | 明细 |
|---|---|---|---|
| `views.topology` | **53** | **58** | system 1 / project 23 / domain 5 / 在职会话 8 / 退役 8 / 使命 8；verified: api 54、derived 4 |
| `views.network` | **94** | **144** | 机制 20 / 功能 26 / 文件 42 / 缺口 6；verified: code 124、doc 20、pending 0 |
| crossLinks | 126 | — | 节点级映射 |

> 节点数会随会话分钟级漂移（两小时内从 49 涨到 53）。所以**每个视图都同时显示 `generatedAt`**；超过 30 分钟标「可能过期」。`sources.indexAt` 本次已刷新到 08:30（此前是 10-20，页面会标黄）。

## 3. 四个已知坑怎么处理（照台账）

1. **`totals.paused=8` 与 `history` 8 条是同一批**（退役＝session 级暂停）⇒ 不再画成两类：历史带统一「已退役（＝session 级暂停的同一批）」，暂停另用琥珀环。
2. **`tixiweihu` 同时是体系项目 + 普通项目** ⇒ 两个节点都画：`system:tixiweihu`（大环，标签「体系 · tixiweihu」）与 `project:tixiweihu`（普通项目）。
3. **`sess-0de699ee` 退役但 `online=true`** ⇒ 绿点＝在线、虚线外形＋「已退役」徽章＝退役，两者独立；面板同时给 `online` / `retiredAt`。
4. **节点数漂移** ⇒ 计数与 `generatedAt` 同屏，不写死。

视图B 的 6 个缺口节点（`/adopt`、`retire_session`、侧栏整页、`bootstrap_project` 旧名、项目级暂停存档判定、域终结后暂停复活）用空心虚线菱形＋**缺失/待核/已改名/已知缺陷**标签，**不连支撑边**。

## 4. 密度与降权（按拍板）

- **关系开关**：默认只开「支撑 / 实现在 / 引用」三类；「文档描述 / 装配」默认关（面板可随时打开）。状态条显示真实可见数（如 `关系 119/144`），不隐藏数据、只控制视觉密度。
- **孤岛文件**：42 个文件里 19 个没有任何入/出边。**不删**——它们是真实存在但尚未接入关系图的文件；画成更小更淡的方片，标签只在「只看文件层」时出现。
- **机制粒度**：保留 20 条（「模型分派」「只读状态快照」这类"约束/组织行为"的规则仍算机制），不下放成功能。

## 4.1 CNN 分层（视图B 默认布局）


- **三层沿世界 Y 上下堆叠**：L1 机制（y=+280，最上）→ L2 功能（0）→ L3 文件（−280，最下）；每层只有 4% 淡面 + 一条层基线 + 层标，无网格、无厚板。
- **层轴视角**：`V` /「层轴视角」/ `?view=axis` 沿 Y 往下看，三层压成三条水平带（旧 `?view=front` 兼容）。
- **默认机位 yaw≈13° / pitch≈55° / dist≈1060**，真透视（近大远小，不再用弱透视）；30° 会把三层斜着压成菱形、读不出上下三块面。
- **边两色 + 层簇**：蓝 `#7f93b8`＝结构（支撑/实现/同层），橙 `#c97a4a`＝文档/derived/缺口；允许跨层、8–26px 贝塞尔；>25 节点的层默认折成簇（功能 5 簇、文件 6 簇），点簇展开。
## 5. 已知限制

- **不是单 HTML 文件**：按拍板，数据走 `space.data.js`（`<script src>` 不受 CORS 限制）。仍零外链（无任何网络 URL），但搬动需 3 个 HTML + 1 个 data.js 一起带走。
- **不做「打开即最新」**：`/state` 无 `Access-Control-Allow-Origin`（`menu.js:453`），`file://` 页面 `fetch` 必被拦；要实时得改插件加 CORS/路由，与「别忙着接入」冲突。
- **`reads.stateDir` 恒 null**（`state.js:389` 的 `config.stateDir || null`，默认 `''`）⇒ 页面不展示该字段。
- **布局是生成期烘死的**：换数据重跑生成器；页面内不重算（可复现、刷新不跳）。
- **索引快照可能旧**：本次 `indexAt` 08:30（新）；此前 10-20 的旧值页面会标黄。使命/文件表来自它。
- **插件源码正在被现场编辑**：磁盘上是 0.8.12、运行中的是 0.8.10（dsh 尚未重启到新版）；证据行号以生成当次核对为准，重跑会自动重定位（本次 48 条）。

## 6. 交互与可访问性

两视图一致：左键拖拽旋转（pitch 夹 ±66°）、滚轮缩放、右键/Shift/空格拖拽平移、`R` 重置、点选（自身＋一跳满色，其余 10–15%）、`Tab`/`Shift+Tab` 循环、方向键微调、`+/-` 缩放、`Esc` 清除、`/` 搜索、`T` 主题。点击只改可视化状态，不改任何会话。

网络视图额外：选中文件 → 反向追踪「文件 ← 功能 ← 机制」（一跳满色、二跳 45%）；缺口节点无支撑边。

## 7. 自验结果

- 三页在 `file://` 打开：`window.__errors` 均为 `[]`（无 console error）。
- 1280×800 与 900×600 截图无溢出；≤860px 左栏默认收起、详情变底部面板。
- 渲染耗时（headless，本机）：A ≈0.5 ms/帧、B ≈0.7–0.9 ms/帧（含投影与绘制）。
- 关系默认密度：`关系 119/144`（关掉 20 条文档描述 + 5 条装配），开关可逆。
- 跨视图：网络选机制/文件 → 拓扑实体；拓扑选项目/域 → 网络节点。
- 证据：144 条边 `code 124 / doc 20 / pending 0`；`path:line` 一键复制。
- 截图：全部在 `shots/`，文件名带 `vN-` 前缀（N＝迭代轮次），例如 `v8-hub.png` / `v8-topo.png` / `v8-net.png` / `v8-light.png` / `v8-narrow.png`；早期轮次（`v2-`…`v7-`）留作对照。

## 8. 刷新

```
node <systemRoot>/tools/build-space.mjs --fetch
```

（端口变了加 `--url http://127.0.0.1:<端口>/api/dsh-domain-bridge/state`；产物覆盖 `space.json` + `space.data.js`，页面刷新即用。）

## 9. 自查补丁（继续工作）

- **对比度**：亮色主题 --dim2 / --dim 调深、面板不透明度 .78 → .92；暗色 --dim2 微调。只改亮度，不改 token 名/结构。
- **跨视图定位**：拓扑侧改成按实体跳 
etwork.html?focus=<entityId>；网络侧自动带**一跳邻居**（示例：qidongchengxu 从「3 个孤立点、关系 0」变成「13 节点 / 8 关系」）。
- **筛选去冗余**：拓扑去掉重复的「已退役 / 使命」状态 chip（它们属于类型 chip，原来点了没反应）。
- **命令文案**：面板内刷新提示缩成 build-space.mjs --fetch，完整命令保留在 README 与 hub 顶栏。
- **自验**：只看文件层 = 42/94 节点、56/144 关系；恢复全层 = 94/94；window.__errors 仍为 []。
