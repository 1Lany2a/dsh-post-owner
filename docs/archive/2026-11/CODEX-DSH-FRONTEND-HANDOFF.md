# Codex 交接 · DSH 协作与前端接入

交接日期 2026-11-22，时区 Asia/Shanghai。工作区 `D:\xiangmu\dsh-domain-role-decouple`，分支 `feat/kernel-decouple`。交接时 HEAD 是 `57b694a`，后端 1.0 与新版前端包含大量未提交文件。先用 `git status --short` 核对工作树，后续修改从现有文件接续。只签出 HEAD 会回到旧前端和旧后端。

## 2026-11-24 日常桌面协作

- 日常 DSH 桌面已加载新版插件和总览。用户在总览指派当前 Codex 聊天担任维护项目主岗，DSH 执行会话担任同项目执行岗。项目材料随同名空主岗创建，统一写入 `<stateDir>/projects/<项目名>/`。
- 日常实例用 `dsh-codex-first-task-20261124` 完成一次真实双向 `followup`。执行岗收到只读工作区核对，当前 Codex 聊天收到执行岗按岗位回投的实际结果。两边收件箱都有已送达记录。随后用原文和原操作号重提，返回同一个消息标识，收件箱仍只有一条记录且保留原送达时间。
- 源码验收覆盖 DSH 中继停止后重新读取待投回报、同号重放、Codex 聊天归档和缺失。日常宿主关闭期间入队的 `dsh-codex-resume-selection-fix-20261124` 在启动后自动唤醒原执行会话。宿主记录显示本轮实际请求走 `opendesign / deepseek-v4.1-flash`，回合完成，执行岗回复于收件后约 39 秒送达同一 Codex 聊天。恢复依据会话最近的模型选择，沿用宿主已准备好的请求参数。执行岗换任另行验收。
- Codex 项目主岗可用 `relay-content` 读取职责、项目共同目标、长期目标和短期任务及其版本，按用户指示分段保存。职责复用岗位事务，其余三段复用岗位台的版本校验和写入。 [本机 CLI](../../../plugins/dsh-domain-bridge/bin/post-owner.mjs)
- 已实现宿主用户在总览详情就地维护四项内容。隔离验证覆盖在任与空岗，权限拒绝、旧版本拒绝、版本冲突保留草稿、同号重试、保存后重读。插件和总览已配套安装到日常桌面，运行中的宿主返回了新版页面，编辑入口返回已登录用户授权要求。真实登录后的编辑保存待实点。
- 维护项目已可按岗位派发和验收。体系主岗由宿主所有者按现有恢复入口办理。第一阶段跨宿主协作用 `followup`，接入其他宿主时可利用现成的 A2A 适配并保留岗位账本的权限判定。

## 2026-11-24 总览岗位流程

- 在总览的项目下点加号，直接填写岗位名称、职责、长期目标和短期任务，项目共同目标从现有材料带出。可以把一句岗位范围交给在任项目主会话起草，在主会话里审阅后填回表单。宿主用户用曾经终结的岗位名重新开岗会得到新编号，历史记录与文件仍归原编号。 [开岗与详情复用的材料服务](../../../plugins/dsh-domain-bridge/lib/adapters/dsh/post-fields.js)
- 总览的认领与交接由宿主用户发起。已有会话先列岗位所在工作区，可展开其他工作区。新建会话可选工作区、模型、思考强度、Agent 预设和沙箱权限。首条提示词可在提交前编辑，岗位账本确认任职后才加入宿主队列。交接建议从保存的岗位材料整理。 [宿主会话适配](../../../plugins/dsh-domain-bridge/lib/adapters/dsh/owner-sessions.js)

## 2026-11-23 联调进度

- 原联调聊天在 9916 重启后收取并确认了 `dsh-init-9916`，回信已投给 DSH 在任会话。真实重连再次收取相同消息时跳过，没有启动第二轮。 [恢复与回投回执](<D:/CodexData/Generated/2026-11-22-dsh-relay-pilot/dsh-init-9916-recovery-20261123044704495.json>)
- 当前 Codex Desktop 聊天在运行中收到原生投递探针 `DESKTOP-PROBE-9916-5EC2`，原生接口返回的目标与当前聊天一致。现在要把桌面收件、回执和 DSH 回投落到同一个岗位绑定。原联调聊天和当前聊天仍是两条聊天。
- 9916 的 DSH 执行岗已回投 `dsh-boundary-review-9916-result`，原联调 Codex 聊天已确认。评审基于仓库已有的适配器契约与岗位原语，并把开岗填写和槽位样式拆成两个验收项。恢复执行时沿用 `opendesign / deepseek-v4.1-flash`，隔离模型配置明确了本会话所需的 `high` 推理强度。
- 普通岗和项目主岗的总览管理走 `/hub/manage`。体系主岗换任要求本地维护权限，目前总览管理接口会拒绝体系主岗，且候选人解析只认识原生 DSH 会话。正式接入需要让宿主所有者能从已验证的外部协作会话中选择继任者，并在接任确认后使用现有交接原语提交。独立测试账本已验证会话直接提交被拒、宿主所有者的一次提交完成换任、前任权限撤销、同号重试返回原回执。 [权限](../../../plugins/dsh-domain-bridge/lib/core/authority.js) · [总览管理](../../../plugins/dsh-domain-bridge/lib/adapters/dsh/menu.js)

## 2026-11-22 联调进度

- 9916 的 `legacy` 实例使用本轮独立账本 `D:/CodexData/Generated/2026-11-22-dsh-relay-pilot/home/state`。`relaypilot:p1` 绑定持久 Codex 聊天 `01a20298-64a7-7072-aecf-8aeaeb08f982`，`relaypilot:p2` 由隔离 DSH 测试会话担任。模型明确选用 `opendesign / deepseek-v4.1-flash`。
- Codex 分别派出 `relay-pilot-a` 与 `relay-pilot-b`。DSH 现任在真实回合通过 `send` 投回 `42` 和 `47`。两个回合分别调用确认工具，独立 App Server 从同一线程重读到两条原文和确认。 [双向回执](<D:/CodexData/Generated/2026-11-22-dsh-relay-pilot/relay-proof.json>) · [DSH 模型与事件](<D:/CodexData/Generated/2026-11-22-dsh-relay-pilot/dsh-model-proof.json>)
- 跨宿主投递在隔离实例显式启用，当前使用本机岗位与线程绑定、岗位收件箱及同号入队去重。真机验收按发起、入队、收取、确认和回投分别取证。 [接入实现](../../../plugins/dsh-domain-bridge/lib/adapters/codex/relay.js) · [复验脚本](../../../plugins/dsh-domain-bridge/test/codex-relay-live.mjs)
- `relaypilot:p2` 的现任在 9916 主动投递 `dsh-init-9916`。首次收取时，绑定的聊天有活跃写入者，独立接收进程无法接手，消息保持 `pending`。后续恢复结果见上面的 2026-11-23 记录。
- 用户已在 9916 的真实侧栏确认能够读取 `relaypilot:p2` 的正文。此前用未任职的 `session-80a794…` 打开同一岗位时显示无权。两种状态继续沿用岗位台的授权读取。 [浏览器取证](<D:/CodexData/Generated/2026-11-22-dsh-post-detail-verification/final>)
- 同一岗位保有下沉槽，现任卡填入槽内。空岗提供认领和终结，体系主岗不显示终结，现任卡提供换任和退出。DSH 现任可打开其会话，匹配实时任职绑定的 Codex 主会话显示为外部现任。详情与关闭使用图标和悬浮说明。
- 体系总览直接打开普通岗、主岗和空岗详情。只读接口 `/hub/post` 通过 DSH 确认已登录的宿主所有者，无需选中或打开会话。会话工具和原岗位台分别沿用自己的读取与编辑授权。
- 开空岗、给已有会话代认领或换任、代退出和终结空岗通过 `/hub/manage` 由已登录的宿主用户办理。适用于普通岗和项目主岗。本人认领、本岗退出以及从会话发出的命令仍按实际会话判权。通过新建会话换任沿用 DSH 会话入口，体系主岗建制和恢复沿用原有入口。
- 9916 已恢复并部署上述岗位管理。独立 Chrome 使用真实操作窗口与测试账本，确认无会话及选中普通会话两种状态都能以宿主用户开空岗。9916 的匿名写入返回 401，部署前后岗位账本一致。 [开岗验收截图](<D:/CodexData/Generated/2026-11-22-dsh-owner-management/browser/open-with-worker-selected.png>)
- Codex 确认工具先把收件回执写入账本，再返回成功。模拟断线发生在确认后、回合结束前，重连后同一条消息仍为已送达且没有重复投递。已确认过的回执恢复和未确认回合的处置采用各自的证据。 [接收回归](../../../plugins/dsh-domain-bridge/test/codex-relay.test.mjs)
- 隔离 `relaypilot` 的职责已改为持续负责的范围，单次联调留在短期任务。体系主与项目主可以在权限内维护本岗职责，职责写入沿用版本、操作号和审计。Codex 端目前的跨宿主工具用于投递与确认，正式主会话的内容维护入口和日常宿主接入仍待联调。 [职责与自主边界](B1-context-assembly.md) · [新版浏览器取证](<D:/CodexData/Generated/2026-11-22-dsh-post-slot/browser-final>)

以下保留前一轮的部署和取证记录。

## 本轮目标

在 9916 隔离实例把 Codex 与 DSH 的一次性实验推进成可反复使用的岗位协作，再把岗位详情和受控编辑接入「会话状态」。以后端 1.0 的岗位、权限、回执与版本规则为准，复用冻结前菜单的代码和现有界面样式。生产切换和对外发布各自单独验收。

优先用一条真实任务验收。Codex 按岗位分派，DSH 现任收到并处理，DSH 按系统主岗回投，**同一个持久 Codex 聊天**收到报告并确认。前端的岗位卡片能跟踪同一条消息的状态和细节。交接后用相同测试核对投递是否跟随现任。

## 两个隔离实例

| 实例 | 已核实状态 | 使用方式 |
| --- | --- | --- |
| **9916**，profile `legacy` | `/health` 正常，10 条 1.0 命令已注册。实际返回的总览与仓库文件一致，已接入共享操作窗口。安装副本的 `lib/bridge.js`、`lib/client.js` 与当前仓库一致。 | 下一轮前端与协作的验收基线。通过 DSH 宿主侧栏进入「体系总览」可用岗位操作。单独打开 URL 可浏览。 |
| **9894**，profile `quickmenu` | 链接当前仓库，实际注册同样的 10 条命令。运行时从隔离资产目录提供旧 `hub.html`，页面仍含 `list-sessions` 和 `invoke-command`。客户端源文件已指向适配版，进程启动早于最近修改，浏览器实际加载的快捷菜单版本仍待核实。 | 需要把 9894 用作新版验收时，先同步它实际服务的总览文件，再核实宿主加载的客户端版本。它使用自己的隔离账本和图资源。 |

- 9916 的宿主数据目录是 `D:\CodexData\Generated\2026-11-20\dsh-legacy-collaboration\dsh-home`。当前插件数据目录是 `D:\CodexData\Generated\2026-11-22-dsh-relay-pilot\home`，包含 `state` 与 `space`。安装副本位于 `dsh-home\profiles\legacy\node_modules\dsh-post-owner`。原生宿主启动参数是 `--profile legacy --port 9916 --no-open`，通过 `DSH_HOME` 与 `DSH_DOMAIN_BRIDGE_HOME` 指定上述目录。启动或同步前核对监听进程、端口和 `/state` 的 `reads` 路径。
- 9894 的总览由 `D:\dsh\Generated\2026-11-05\iso-quickmenu\bridge-home\space\hub.html` 提供。`/state` 返回的实际状态目录是 `D:\dsh\Generated\2026-11-16\iso-b3\state-explicit`。
- 9916 的累计验证包含历史样本，新增写入验收宜使用独立测试岗位和记录。插件配置、登录凭据和浏览器会话票按各自宿主的原生授权机制处理。证据中引用操作号、线程号、状态和回执即可。

[9916 健康接口](http://127.0.0.1:9916/api/dsh-domain-bridge/health) · [9916 总览](http://127.0.0.1:9916/api/dsh-domain-bridge/hub) · [9894 健康接口](http://127.0.0.1:9894/api/dsh-domain-bridge/health) · [9894 总览](http://127.0.0.1:9894/api/dsh-domain-bridge/hub)

## Codex 与 DSH 已经实测到哪里

1. **9915 早期报告验证了双向协作和换任。** 真实 Codex 通过 CLI 接入岗位，自举后担任体系主，按 `postId` 派发。真实 DSH 在任会话收到并回投。报告含投递跟随新任、旧任越权拒绝、同号重试不重复派活的证据。该实验按需调用接入进程和 `resume`，部分队列条目仍停在 `pending`，接收以会话事件和原文为证。 [9915 报告与证据索引](<D:/dsh/Generated/2026-11-19-codex-integration/REPORT-Codex接入-2026-11-19.md>)
2. **9916 自动回投实验通过。** 任务 `iso9916-auto-929884e4f5fd` 由测试岗位流程触发。DSH 在真实回合调用 `board` 后用 `send` 从 `codextest:p4` 回投 `codextest:p1`，临时 Codex 回合收到并确认。两向收件记录均标记为 `delivered`。 [自动回投证据](<D:/CodexData/Generated/2026-11-20/dsh-legacy-collaboration/relay-check/receipt.json>)
3. **9916 的持久聊天实验通过。** 任务 `iso9916-ui-d4040b184511` 通过 Codex App Server 的 stdio 通道打开持久线程。它实际收到 `DSH-RELAY-OK iso9916-ui-d4040b184511`，返回 `CODEX-VISIBLE-ACK iso9916-ui-d4040b184511`。另起进程用 `thread/read` 复查到原文和确认。用户也在 Codex 桌面端确认可见。线程名是「DSH 9916 隔离协作 · iso9916-ui-d4040b184511」，线程 ID 是 `01a1f929-8dcb-7243-afb3-f9886e7f2c94`。同一条原文在 9916 总览的 Codex 岗位卡「收件」中可展开。 [持久线程回执](<D:/CodexData/Generated/2026-11-20/dsh-legacy-collaboration/persistent-relay/receipt.json>) · [实验脚本](<D:/CodexData/Generated/2026-11-20/dsh-legacy-collaboration/consume-persistent-relay.mjs>)

以上是首次接通的实验记录。原联调聊天已通过同一聊天连续收件、DSH 主动投递、回投及重连去重。当前聊天的真实岗位绑定、外部会话接任体系主岗及换任后的持续投递继续验收。

## 协作打通的实施与验收

### 接口边界

建议采用开放接口与首个参考适配。体系维护岗位、任职、授权和交接。插件提供可版本化的接入契约并复用岗位收件箱。DSH 和 Codex 各自维护宿主适配，后续接入者按契约自行实现。

现有内核已定义适配器方法和 `ActorContext`。实施从该适配器契约起步，通过本机所有者授权的接入登记验证外部实例与会话。第三方连接器只取得其绑定允许的操作，宿主名称与调用者自报字段不能授予权限。接入接口先覆盖消息、回执和能力查询，岗位写入用独立授权入口。 [适配器契约](../../../plugins/dsh-domain-bridge/lib/core/adapter-contract.js) · [身份与信任](../../../plugins/dsh-domain-bridge/lib/core/actor.js)

| 层 | 负责内容 |
| --- | --- |
| 体系 | 以账本为准识别现任、确认岗位权限、检查版本并提交交接。宿主类型不改变岗位权限。 |
| 插件 | 接受已经认证的会话绑定。提供按岗位发送、接收和确认的接口。统一操作号、投递状态、重复提交、重连对账和失效处理。现有账本和收件箱由插件维护。 |
| 适配器 | 验证本宿主可用的真实会话、声明投递能力、调用宿主维持会话运行，并返回可核验的宿主回执。Codex 适配作为独立启用的参考实现。 |

第一版接入验收覆盖 `followup`。`steer` 要求适配支持且匹配指定活动回合，失效后返回明确结果。`inject` 需要宿主提供静默注入能力。接收端临时离线时已入队的消息可恢复。目标已归档、删除或不可恢复时给出失败原因。提交后回执不明时先对账，避免重复启动；任务完成由执行者回报。

体系主岗接任顺序为宿主所有者登记可验证的外部会话，现任准备交接，继任确认接收，宿主所有者提交。用现任和版本复核既有岗位，并在交接后验证新任权限生效、前任权限失效以及消息可达。外部会话接任和体系主岗写入口都需要隔离验收。

- 沿现有任职和授权规则建立可检验的 Codex 身份映射。`codex-live-session-1` 是隔离实验用的岗位持有者标识。接入时要能追溯该标识、真实 Codex 线程和当前岗位版本。派发目标采用 `postId`，在送达前核对其现任与版本。旧任的权限随账本变化。
- 参考 9916 的 App Server 实验脚本复用持久 Codex 线程。DSH 运行时仍由宿主负责接收与唤醒。原生 `send` 以 DSH 宿主能识别的会话为目标，跨宿主投递需要接入组件。后台执行权限由宿主实际确认。
- 沿用岗位收件箱和操作号。队列入队、送进会话、会话确认及任务验收应各有证据。进程重启、超时或回执晚到时，用同一消息记录与操作号核对既有结果。常驻接入不能靠为每条消息新建线程，或靠手工编辑 `space.json` 来表示送达。
- 用真实宿主跑两次同一线程收件，补验重复投递、消费者重启恢复、换任后由新任接收和旧任越权拒绝。对账时同时记录 `postId`、版本、发送者、线程 ID、消息记录 ID、操作号及对应的实际会话事件。前端按实时回执显示状态。
- 相关代码从 `plugins/dsh-domain-bridge/lib/adapters/dsh/messaging.js` 的收件箱状态与锁入手。岗位归属与授权以 `lib/core/posts.js`、`lib/core/authority.js` 和 `lib/core/primitives.js` 为准。报告中的 `sys/tool/codex-bridge.mjs` 和 9916 单次实验脚本可用于复现及对照。

## 前端已经做到哪里

- 已复用 HEAD `57b694a` 冻结前的快捷菜单样式、分组、搜索、键盘导航、确认与结果区。「对当前会话」中的本人操作由实际执行会话办理。开岗和日常岗位管理由已登录宿主用户办理。
- 总览卡片和快捷菜单进入**同一个操作窗口**。卡片携带岗位 ID 和屏幕上读到的版本，快捷菜单先选岗位，两路进入同一套继任选择、确认和结果页。宿主用户提交沿用已有岗位原语、预期版本和操作号。 [管理入口](../../../plugins/dsh-domain-bridge/lib/adapters/dsh/menu.js)
- 认领、换任、退出、终结带 `--expected-revision`，五种岗位写入命令带 `--operation-id`。重试沿用同一参数与操作号。提交状态不明时只核对原回执，避免重复创建继任会话。当前待核对记录在宿主窗口内存中，跨页面重载恢复需另验。以 `command/run` 与 `command/done` 关联业务结果，`session.command()` 返回的 `matched` 只表示宿主匹配。 [提交与请求复用](../../../plugins/dsh-domain-bridge/lib/client.js#L1314) · [DSH 回执调查](<D:/dsh/Generated/2026-11-20-slots-survey/SURVEY-槽位与command语义-2026-11-20.md>)
- `/exit` 只交出任职，换任一次提交完成前任离岗和继任上岗。开岗与认领由 1.0 分别办理。旧退役历史可继续展示，界面动作和结果按现有命令语义呈现。

## 接下来的前端改动

会话状态作为主工作区，快捷菜单作为会话内的捷径。卡片保留岗位、现任和状态，把「看详情」与常用操作放在可直接找到的位置。两个入口共用同一套操作页。确认页优先呈现岗位、继任者和执行会话，原命令、操作号与版本供核对。

1. **只读详情已接入。** 会话状态卡片通过宿主所有者的登录态读取职责、项目共同目标、长期目标和短期任务。普通状态卡片使用 `/state` 的概况。
2. **编辑与保存已接入，待日常桌面验收。** 总览通过宿主所有者授权写入，职责使用岗位事务和岗位版本，材料使用岗位台的分段保存、文件与章节摘要和操作号。冲突时保留草稿并重读当前正文。 [总览编辑入口](../../../plugins/dsh-domain-bridge/lib/adapters/dsh/hub-edit.js) · [受控分段保存](../../../plugins/dsh-domain-bridge/lib/adapters/dsh/desk-save.js)
3. **详情与编辑验收通过后收掉独立「岗位台」入口。** 会话状态承接日常操作和内容维护，复用岗位台目前的后端能力。当前窄版会话状态可浏览。DSH 调查定位到原生右栏渲染槽 `sidebar.right.pane.tab`，如何选中自定义标签还需在实际宿主验证。
4. **验收交付方式。** 1.0 包的 `files` 包含 `lib/client.js` 和 `space/desk.html`，总览、拓扑与文件视图资源由隔离运行目录单独提供。检查用户实际打开的页面、宿主客户端和资产来源。 [包文件清单](../../../plugins/dsh-domain-bridge/package.json#L40) · [总览资产解析](../../../plugins/dsh-domain-bridge/lib/adapters/dsh/hub.js#L108)

5. **开岗填写。** 用户可手填职责、长期目标和短期任务，也可给一句岗位负责范围，由体系主起草供用户确认。项目共同目标默认带出项目内容，修改前说明会影响整个项目。新空岗提交后可从总览读取，已有空岗也可补填。职责表达持续负责的范围，具体工作留在短期任务。
6. **槽位视觉。** 在任卡边缘基本覆盖下沉槽，仅露细边。新岗位保持现有入口高度，外框与空岗使用同款下沉效果，槽内中央放有轻微浮起效果的圆角加号按钮。保留操作提示、键盘可达及浅色和深色外观。占用状态不提供认领和终结。

## 验证基线

上轮相关回归共 **279 项通过**。9916 的浏览器验证使用实际总览、实际岗位状态与部署后的客户端，宿主命令事件由测试夹具模拟。覆盖两入口打开相同交接页、旧版本拦截、同号重试、迟到回执以及业务拒绝。用户此前还在 9916 的真实宿主确认过快捷菜单能显示 `/context` 的正文。新版共享窗口的完整真实写入流程应在新增隔离岗位上补验。 [共享交接窗口截图](<D:/CodexData/Generated/2026-11-20/dsh-legacy-collaboration/persistent-relay/unified-handoff.png>) · [Codex 收件截图](<D:/CodexData/Generated/2026-11-20/dsh-legacy-collaboration/persistent-relay/overview-codex-inbox.png>)

在工作区根目录复跑相关回归。

```powershell
$pluginRoot = 'plugins/dsh-domain-bridge'
$testNames = @('client-menu-order','client-desk','hub','desk','handoff-preflight','command-ledger')
foreach ($name in $testNames) {
  node "$pluginRoot/test/$name.test.mjs"
  if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
}
git diff --check -- "$pluginRoot/lib/client.js" "$pluginRoot/space/hub.html" "$pluginRoot/test/hub.test.mjs"
```

接手时先核实仓库、9916 的版本与当前岗位，再从持久线程连续收件和会话状态只读详情两条可单独验收的路径推进。每完成一步，保存对应的宿主事件、业务回执和 UI 证据。

