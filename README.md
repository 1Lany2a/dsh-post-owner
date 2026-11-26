# DSH 岗位体系

![DSH 岗位体系](docs/img/banner.webp)

岗位保存持续的职责和工作记录，会话负责执行。认领、换任和退出更新当前任职，继任可以从原岗位继续工作。插件 `dsh-post-owner` 把这一套规则接入 DSH，并提供本机维护 CLI。

## 当前状态

截至 2026-11-24，`feat/kernel-decouple` 工作树是 1.0.0 候选的接续基线。提交 `57b694a` 早于后端 1.0 和新版前端，接手时先用 `git status --short` 核对本地改动。11 月 18 日签收的联合候选包和取证记录见 [1.0 架构与验收基线](docs/1.0/README.md)。

| 隔离实例 | 本轮只读核对 |
| --- | --- |
| `9916` · `legacy` | 使用本轮独立测试账本，注册 10 条命令。已加载新版总览和客户端，DSH 联调用 `opendesign / deepseek-v4.1-flash`。 |
| `9894` · `quickmenu` | 健康接口正常，注册 10 条命令，当前仍提供旧版总览。 |

日常 DSH 桌面已经通过项目主岗与执行岗完成双向 `followup`，指派、实际收件和同号重提已有回执。关闭期间入队的消息已在启动后唤醒原执行会话并完成回投。执行岗换任另行验收。9916 保留早期隔离证据。 [当前交接](docs/architecture-review/CODEX-DSH-FRONTEND-HANDOFF.md)

本轮源码回归 63 个套件、2840 项通过，0 跳过。发布门禁通过。

## 已确定的资产

| 资产 | 入口 |
| --- | --- |
| 岗位内核 | [账本事务](plugins/dsh-domain-bridge/lib/core/posts.js)、[岗位原语](plugins/dsh-domain-bridge/lib/core/primitives.js)、[动作授权](plugins/dsh-domain-bridge/lib/core/authority.js)、[项目材料](plugins/dsh-domain-bridge/lib/core/project-facts.js) |
| DSH 与本机维护 | [宿主插件](plugins/dsh-domain-bridge/lib/bridge.js)、[安装与命令](plugins/dsh-domain-bridge/README.md)、[CLI](plugins/dsh-domain-bridge/bin/post-owner.mjs) |
| 页面与操作 | [宿主客户端](plugins/dsh-domain-bridge/lib/client.js)、[岗位台](plugins/dsh-domain-bridge/space/desk.html)、[总览与隔离部署资产](plugins/dsh-domain-bridge/space/README.md) |
| 工作记录 | [岗位工作记录模板](framework/templates/岗位工作记录.template.md) |
| 设计与验收 | [设计索引](docs/architecture-review/README.md)、[任务地图](docs/architecture-review/task-map.html)、[实现图](docs/architecture-review/implementation-architecture.html)、[测试清单](docs/1.0/TEST-INVENTORY.md) |

日常使用见 [用户指南](docs/USER-GUIDE.md)；开发和隔离安装见 [开发者指南](docs/DEVELOPER-GUIDE.md)。

```powershell
Set-Location plugins/dsh-domain-bridge
npm test
npm run clean-gate
```

原框架模板和工具位于 [framework](framework/)，0.8 版说明与变更史见 [旧版资料](docs/legacy/)。安全边界见 [安全策略](SECURITY.md)，项目采用 [MIT 许可](LICENSE)。
