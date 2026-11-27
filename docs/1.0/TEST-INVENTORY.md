# 1.0 测试清单

2026-11-27 按实测重算：**66 个套件、3139 个用例或断言。** 跳过条数视环境而定——`handoff-card-parse` 等套件在缺少真实文件时**如实 SKIP 并打印原因**，不假装通过（本机实测 0 SKIP）。 [套件运行器](../../plugins/dsh-domain-bridge/test/run-all.mjs) （本清单不再手抄数字，改动后请按实测同步；留档日志在操作者本机，未随仓库分发）

每项列出主要涉及的实现或入口，套件还可能间接覆盖其依赖。文件路径从插件根 `plugins/dsh-domain-bridge/` 起算。

| 类别 | 套件 | 计数 |
| --- | ---: | ---: |
| 岗位账本、权限与生命周期 | 17 | 1376 |
| 适配契约、本机入口与测试运行器 | 6 | 150 |
| 项目纳管与岗位上下文 | 11 | 187 |
| 宿主命令、换任、投递与公开面 | 20 | 620 |
| 岗位台与现有前端契约 | 12 | 806 |
| 合计 | 66 | 3139 |

## 岗位账本、权限与生命周期

| 测试文件 | 计数 | 检查内容 | 主要实现文件 |
| --- | ---: | --- | --- |
| [actor.test.mjs](../../plugins/dsh-domain-bridge/test/actor.test.mjs) | 12 | 执行身份形状和信任分档 | `lib/core/actor.js` |
| [authority.test.mjs](../../plugins/dsh-domain-bridge/test/authority.test.mjs) | 22 | 当前任职、动作和项目范围授权 | `lib/core/authority.js` |
| [lifecycle.test.mjs](../../plugins/dsh-domain-bridge/test/lifecycle.test.mjs) | 93 | 开岗、任职、换任、退出和终结 | `lib/core/primitives.js` |
| [posts-ledger.test.mjs](../../plugins/dsh-domain-bridge/test/posts-ledger.test.mjs) | 133 | 岗位账本读写、状态和修订 | `lib/core/posts.js` |
| [posts-primitives.test.mjs](../../plugins/dsh-domain-bridge/test/posts-primitives.test.mjs) | 423 | 五项岗位原语及拒绝分支 | `lib/core/primitives.js`、`bin/post-owner.mjs` |
| [posts-concurrency.test.mjs](../../plugins/dsh-domain-bridge/test/posts-concurrency.test.mjs) | 32 | 并发认领、进程竞争、提交一致性 | `lib/core/posts.js`、`bin/post-owner.mjs` |
| [posts-security.test.mjs](../../plugins/dsh-domain-bridge/test/posts-security.test.mjs) | 47 | 拒绝零业务写入和安全审计 | `lib/core/security.js`、`lib/core/posts.js` |
| [exit-tenure.test.mjs](../../plugins/dsh-domain-bridge/test/exit-tenure.test.mjs) | 6 | 同会话再次任职时，旧退出请求不能退出新任职 | `lib/core/primitives.js`、`lib/adapters/dsh/tools-v2.js`、`bin/post-owner.mjs` |
| [ledger.test.mjs](../../plugins/dsh-domain-bridge/test/ledger.test.mjs) | 139 | 活动账本与命令、工具的记录集成 | `lib/core/ledger.js`、`lib/bridge.js` |
| [ledger-identity.test.mjs](../../plugins/dsh-domain-bridge/test/ledger-identity.test.mjs) | 53 | 账本身份和当前任职投影 | `lib/core/ledger-identity.js` |
| [f1-events.test.mjs](../../plugins/dsh-domain-bridge/test/f1-events.test.mjs) | 13 | 事件信封、新旧记录读取和摘要 | `lib/core/events.js` |
| [f2-idempotency.test.mjs](../../plugins/dsh-domain-bridge/test/f2-idempotency.test.mjs) | 64 | 同请求重放和并发幂等 | `lib/core/posts.js`、`lib/core/primitives.js` |
| [f4-lock.test.mjs](../../plugins/dsh-domain-bridge/test/f4-lock.test.mjs) | 82 | 跨进程锁与原子文件写入 | `lib/core/fsx.js` |
| [f8-selfdefense.test.mjs](../../plugins/dsh-domain-bridge/test/f8-selfdefense.test.mjs) | 82 | 体系主岗保护、失去治理后的受控恢复 | `lib/core/primitives.js`、`lib/core/recovery.js` |
| [f6-board.test.mjs](../../plugins/dsh-domain-bridge/test/f6-board.test.mjs) | 67 | 告示板派生和状态摘要 | `lib/core/board.js` |
| [doctor-migrate.test.mjs](../../plugins/dsh-domain-bridge/test/doctor-migrate.test.mjs) | 66 | 体检、备份、修复和迁移 | `lib/core/doctor.js`、`lib/core/migrate.js`、`bin/post-owner.mjs` |
| [f7-migrate.test.mjs](../../plugins/dsh-domain-bridge/test/f7-migrate.test.mjs) | 42 | 坏账本、迁移备份和历史保留 | `lib/core/migrate.js` |

## 适配契约、本机入口与测试运行器

| 测试文件 | 计数 | 检查内容 | 主要实现文件 |
| --- | ---: | --- | --- |
| [l4-contract.test.mjs](../../plugins/dsh-domain-bridge/test/l4-contract.test.mjs) | 68 | DSH、CLI、内存适配器的同契约核对 | `lib/core/adapter-contract.js`、`lib/core/actor.js`、`lib/adapters/dsh/adapter.js`、`lib/adapters/cli/adapter.js`、`lib/adapters/harness-b/adapter.js` |
| [l5-harness-b.test.mjs](../../plugins/dsh-domain-bridge/test/l5-harness-b.test.mjs) | 41 | 用无 DSH 的内存适配器跑治理流程并核对内核文件 | `lib/adapters/harness-b/adapter.js`、`lib/core/adapter-contract.js`、`lib/core/primitives.js`、`bin/post-owner.mjs` |
| [cli-recover.test.mjs](../../plugins/dsh-domain-bridge/test/cli-recover.test.mjs) | 5 | 本机恢复既有空缺体系主岗 | `bin/post-owner.mjs`、`lib/core/recovery.js` |
| [human-actor.test.mjs](../../plugins/dsh-domain-bridge/test/human-actor.test.mjs) | 6 | 区分人工入口与会话执行身份 | `lib/adapters/dsh/commands.js`、`lib/adapters/dsh/tools-v2.js` |
| [shared-split.test.mjs](../../plugins/dsh-domain-bridge/test/shared-split.test.mjs) | 10 | 共享文本、配置与宿主耦合的拆分边界 | `lib/shared/text.js`、`lib/shared/config.js`、`lib/adapters/dsh/host-glue.js` |
| [runall-lock.test.mjs](../../plugins/dsh-domain-bridge/test/runall-lock.test.mjs) | 20 | 测试总入口的并行运行保护 | `test/run-all.mjs`、`test/_runall-lock.mjs` |

## 项目纳管与岗位上下文

| 测试文件 | 计数 | 检查内容 | 主要实现文件 |
| --- | ---: | --- | --- |
| [bindings.test.mjs](../../plugins/dsh-domain-bridge/test/bindings.test.mjs) | 15 | 路径与项目绑定、冲突和反查 | `lib/core/bindings.js` |
| [cwd-resolution.test.mjs](../../plugins/dsh-domain-bridge/test/cwd-resolution.test.mjs) | 12 | 命令按工作目录解析项目和目标的边界 | `lib/adapters/dsh/commands.js` |
| [bootstrap.test.mjs](../../plugins/dsh-domain-bridge/test/bootstrap.test.mjs) | 16 | 项目初始化接线和启动入口 | `lib/adapters/dsh/bootstrap.js`、`lib/bridge.js` |
| [bootstrap-post.test.mjs](../../plugins/dsh-domain-bridge/test/bootstrap-post.test.mjs) | 8 | 空账本首次建制和首任 | `lib/core/primitives.js`、`lib/core/posts.js` |
| [project-candidates.test.mjs](../../plugins/dsh-domain-bridge/test/project-candidates.test.mjs) | 6 | 候选正文识别、只读检查和登记回显 | `lib/core/project-facts.js`、`lib/adapters/dsh/commands.js` |
| [project-facts.test.mjs](../../plugins/dsh-domain-bridge/test/project-facts.test.mjs) | 22 | 已确认材料位置及只补缺失的行为 | `lib/core/project-facts.js`、`lib/core/bindings.js`、`lib/core/posts.js` |
| [project-resolver.test.mjs](../../plugins/dsh-domain-bridge/test/project-resolver.test.mjs) | 16 | 项目归属定位、冲突及回退规则 | `lib/core/project-resolver.js` |
| [project-resolver-statedir.test.mjs](../../plugins/dsh-domain-bridge/test/project-resolver-statedir.test.mjs) | 6 | 指定状态目录下的项目定位 | `lib/core/project-resolver.js` |
| [project-root-binding.test.mjs](../../plugins/dsh-domain-bridge/test/project-root-binding.test.mjs) | 7 | 已绑定项目根在初始化和交接中的沿用 | `lib/adapters/dsh/bootstrap.js`、`lib/core/handoff-card.js` |
| [post-context.test.mjs](../../plugins/dsh-domain-bridge/test/post-context.test.mjs) | 18 | 岗位工作文件路径、文件头、缺项、权限及多入口同源 | `lib/core/post-context.js`、`lib/core/project-facts.js`、`lib/adapters/dsh/commands.js`、`lib/adapters/dsh/tools-v2.js` |
| [post-fields.test.mjs](../../plugins/dsh-domain-bridge/test/post-fields.test.mjs) | 61 | 开空岗时一次写好职责、项目目标与任务 | `lib/adapters/dsh/commands.js`、`lib/core/posts.js` |

## 宿主命令、换任、投递与公开面

| 测试文件 | 计数 | 检查内容 | 主要实现文件 |
| --- | ---: | --- | --- |
| [apply-boot.test.mjs](../../plugins/dsh-domain-bridge/test/apply-boot.test.mjs) | 15 | 插件启动与宿主接线 | `lib/bridge.js` |
| [register-path.test.mjs](../../plugins/dsh-domain-bridge/test/register-path.test.mjs) | 31 | 命令注册与实际调用路径 | `lib/adapters/dsh/commands.js`、`lib/adapters/dsh/tools-v2.js`、`lib/core/posts.js` |
| [send-ledger.test.mjs](../../plugins/dsh-domain-bridge/test/send-ledger.test.mjs) | 18 | 按岗解析现任、空岗及投递日志 | `lib/adapters/dsh/messaging.js` |
| [create-no-books.test.mjs](../../plugins/dsh-domain-bridge/test/create-no-books.test.mjs) | 11 | 创建会话与附加材料写入的边界 | `lib/adapters/dsh/session-factory.js` |
| [state-ledger.test.mjs](../../plugins/dsh-domain-bridge/test/state-ledger.test.mjs) | 6 | 宿主状态与岗位账本投影一致 | `lib/adapters/dsh/state.js`、`lib/core/identity.js` |
| [tool-surface-text.test.mjs](../../plugins/dsh-domain-bridge/test/tool-surface-text.test.mjs) | 14 | 工具、命令和回执文案的公开面 | `lib/adapters/dsh/commands.js`、`lib/core/ledger.js` |
| [handoff-wiring.test.mjs](../../plugins/dsh-domain-bridge/test/handoff-wiring.test.mjs) | 8 | 换任编排与宿主创建、交付接线 | `lib/adapters/dsh/handoff-wiring.js`、`lib/core/posts.js` |
| [command-ledger.test.mjs](../../plugins/dsh-domain-bridge/test/command-ledger.test.mjs) | 25 | 命令真实写账本、版本冲突和重放 | `lib/adapters/dsh/commands.js`、`lib/adapters/dsh/tools-v2.js` |
| [delivery-duty.test.mjs](../../plugins/dsh-domain-bridge/test/delivery-duty.test.mjs) | 14 | 任职后上下文交付、职责和阶段结果 | `lib/adapters/dsh/context-delivery.js`、`lib/adapters/dsh/commands.js`、`lib/core/primitives.js` |
| [handoff-preflight.test.mjs](../../plugins/dsh-domain-bridge/test/handoff-preflight.test.mjs) | 10 | 换任前置条件、已有目标校验、提交前创建抛错、提交后投递抛错及同号重放 | `lib/adapters/dsh/commands.js`、`lib/adapters/dsh/tools-v2.js`、`lib/adapters/dsh/context-delivery.js` |
| [tools-identity.test.mjs](../../plugins/dsh-domain-bridge/test/tools-identity.test.mjs) | 125 | 工具入口的会话、岗位及权限边界 | `lib/core/identity.js`、`lib/adapters/dsh/tools-v2.js` |
| [handoff-board.test.mjs](../../plugins/dsh-domain-bridge/test/handoff-board.test.mjs) | 73 | 换任状态和告示板回执 | `lib/core/handoff-flow.js`、`lib/core/board.js` |
| [handoff-card-parse.test.mjs](../../plugins/dsh-domain-bridge/test/handoff-card-parse.test.mjs) | 24 | 交接材料解析和结构兼容 | `lib/core/handoff-card.js` |
| [session-factory-move.test.mjs](../../plugins/dsh-domain-bridge/test/session-factory-move.test.mjs) | 9 | 会话工厂移到 DSH 适配层后的接线 | `lib/adapters/dsh/session-factory.js`、`lib/adapters/dsh/index.js` |
| [spawn.test.mjs](../../plugins/dsh-domain-bridge/test/spawn.test.mjs) | 7 | 新建会话换任与宿主副作用 | `lib/adapters/dsh/session-factory.js`、`lib/adapters/dsh/commands.js`、`lib/core/primitives.js` |
| [proxy-ops.test.mjs](../../plugins/dsh-domain-bridge/test/proxy-ops.test.mjs) | 8 | 代理命令、工具调用及业务回执 | `lib/adapters/dsh/tools-v2.js` |
| [robustness.test.mjs](../../plugins/dsh-domain-bridge/test/robustness.test.mjs) | 41 | 非法输入和宿主、路由、投递等失败分支 | `lib/bridge.js`、`lib/adapters/dsh/menu.js`、`lib/adapters/dsh/messaging.js` |
| [session-title.test.mjs](../../plugins/dsh-domain-bridge/test/session-title.test.mjs) | 36 | 任职状态标题（【在岗】/【离岗】）与拒绝零写 | `lib/adapters/dsh/session-title.js`、`lib/adapters/dsh/commands.js` |
| [owner-sessions.test.mjs](../../plugins/dsh-domain-bridge/test/owner-sessions.test.mjs) | 64 | 宿主所有者新建会话并办理任职 | `lib/adapters/dsh/owner-sessions.js`、`lib/adapters/dsh/menu.js` |
| [codex-relay.test.mjs](../../plugins/dsh-domain-bridge/test/codex-relay.test.mjs) | 81 | Codex 中继的投递与回执 | `lib/adapters/codex/` |

## 岗位台与现有前端契约

| 测试文件 | 计数 | 检查内容 | 主要实现文件 |
| --- | ---: | --- | --- |
| [desk.test.mjs](../../plugins/dsh-domain-bridge/test/desk.test.mjs) | 156 | 概况、详情路由、可信授权、正文与读取版本、读写执行超时 | `lib/adapters/dsh/desk.js`、`lib/adapters/dsh/desk-auth.js`、`lib/core/post-context.js` |
| [desk-auth.test.mjs](../../plugins/dsh-domain-bridge/test/desk-auth.test.mjs) | 45 | 宿主连接、会话票与拒绝回执 | `lib/adapters/dsh/desk-auth.js`、`lib/adapters/dsh/commands.js` |
| [desk-save.test.mjs](../../plugins/dsh-domain-bridge/test/desk-save.test.mjs) | 37 | 三段保存、版本冲突、并发和同号重放 | `lib/adapters/dsh/desk-save.js`、`lib/core/post-context.js` |
| [client-desk.test.mjs](../../plugins/dsh-domain-bridge/test/client-desk.test.mjs) | 54 | 真实客户端代码的挂载、执行通道与界面边界断言 | `lib/client.js` |
| [hub.test.mjs](../../plugins/dsh-domain-bridge/test/hub.test.mjs) | 72 | 工作台入口、页面与兼容分支 | `lib/adapters/dsh/hub.js`、`lib/client.js`、`space/hub.html` |
| [menu.test.mjs](../../plugins/dsh-domain-bridge/test/menu.test.mjs) | 71 | 菜单路由、公开入口及旧接口约束 | `lib/adapters/dsh/menu.js`、`lib/adapters/dsh/commands.js`、`lib/client.js` |
| [state.test.mjs](../../plugins/dsh-domain-bridge/test/state.test.mjs) | 70 | 会话、岗位和项目的状态投影 | `lib/adapters/dsh/state.js`、`lib/core/session-records.js`、`lib/core/identity.js` |
| [ui-open.test.mjs](../../plugins/dsh-domain-bridge/test/ui-open.test.mjs) | 50 | 宿主打开会话请求与状态视图 | `lib/core/ui-open.js`、`lib/adapters/dsh/menu.js`、`lib/adapters/dsh/state.js` |
| [gui-contract.test.mjs](../../plugins/dsh-domain-bridge/test/gui-contract.test.mjs) | 25 | 页面依赖的 GUI 数据契约 | `space/hub.html`、`lib/adapters/dsh/state.js` |
| [hub-layout-detail.test.mjs](../../plugins/dsh-domain-bridge/test/hub-layout-detail.test.mjs) | 146 | 总览布局、协作空间与详情面板 | `space/hub.html` |
| [hub-post-edit.test.mjs](../../plugins/dsh-domain-bridge/test/hub-post-edit.test.mjs) | 53 | 总览岗位详情的分段读取与按段保存 | `lib/adapters/dsh/hub.js`、`lib/adapters/dsh/desk-save.js` |
| [client-menu-order.test.mjs](../../plugins/dsh-domain-bridge/test/client-menu-order.test.mjs) | 27 | 快捷菜单「点行错位」回归 | `lib/client.js` |

## 测试清单的边界

- 当前套件名单由运行器维护，包含快捷菜单排序回归。上表计数记录 V34 当时的结果。发布面检查单独运行 `npm run clean-gate`。 [运行器](../../plugins/dsh-domain-bridge/test/run-all.mjs) · [发布面检查](../../plugins/dsh-domain-bridge/scripts/clean-gate.mjs)
- 岗位台相关自动化可定位到路由、授权、保存和客户端入口。真实浏览器点保存、冲突后的草稿处理、任职重试与回退前后的活动日志，需要隔离安装包的实跑证据。 [真实宿主补办项](../archive/2026-11/DSH-FRONTEND-DESK-REVIEW.md#dsh-下一轮补办清单)
- 早期测试矩阵可用 `git show 57b694a:docs/TEST-MATRIX.md` 查阅。
