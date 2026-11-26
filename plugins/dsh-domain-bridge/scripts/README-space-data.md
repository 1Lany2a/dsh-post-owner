# space.data.js 生成与换包说明

## 一句话
`space.data.js` 是**生成物**，只描述「插件这个仓库长什么样」（文件三维图）。
体系拓扑不在里面 —— 它由拓扑页面**运行时**从当前 `/state` 构建。

## 为什么不再接受 --state-url
以前生成器可以拉一次 `/state`，把项目根、岗位备注、会话标识写进 `views.topology`。
哪怕事后脱敏，来源仍是**某个实例的实时状态**，等于把日常/夹具的项目、岗位、会话、路径、备注
冻结进一份要装到**任意实例**的共用候选。现在这条路径被显式拒绝（传了直接报错退出）。

## 生成
```bash
node plugins/dsh-domain-bridge/scripts/build-space-data.mjs --out-dir <目标目录>
```
- L1 机制：`lib/core/*`、`lib/adapters/*` 的模块头注释首句（没有可比拟的人话就退回文件名，不编造）
- L2 功能：`tools-v2.js` 的 `xxx: tool(`、`commands.js` 的 `name: 'xxx'`，逐条回源代码核行号
- L3 文件：`package.json` 的 `files` 白名单 + `space/`、`scripts/`、`bin/`
- 边：implemented_in / supported_by / documented_in / imports，**每条带 evidence**
- `views.topology`：**恒为空**（形状合法，外壳与页面都兼容）

## 空底图是受支持的一等状态
拓扑页 `boot()` 不会因为缺/空 `space.data.js` 提前返回：布局、工具栏、单击联动、刷新照常初始化，
图完全由账本层（当前 `/state`）补齐 —— 项目 → 岗位 → 现任会话，含外部 Codex 会话。
- 一开始请求失败：页面不崩，状态如实标 failed；服务恢复后自动画出来，不用刷新。
- 成功之后又失败：**保留上一次成功的图**，不闪回空白，也不退回旧快照。

## 换包顺序（pg/host 共读同一个 space.data.js）
1. 新 `space.data.js` / `space.json` 先写进**临时目录**并自检；
2. 再**成对**替换（两个文件描述同一份快照，只换一个是数据版本错位）；
3. 最后刷新页面 —— 页面是 `<script src>` 加载，不刷新读不到新快照。

## 发布前记得重跑
快照会过时。插件发布面（`lib/**`、`bin/**`、`space/**`、工具与命令声明）变了之后要重跑本脚本，
否则文件三维图仍在描述旧的发布面。**建议把这一步写进发布清单。**
