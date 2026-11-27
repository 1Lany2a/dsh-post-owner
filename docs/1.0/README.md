# DSH 岗位体系

适用：dsh-post-owner 1.0.0（r2.1 候选，2026-11-26）
面向：想理解体系模型与实现分层的人
核对：2026-11-26 p1

**让一项工作在换会话之后仍能接着做。**

DSH 岗位体系为 AI 编程会话提供持续的职责分工。项目可以设立「回归验证」「后端维护」等岗位，由不同会话轮流担任。一个会话离开后，新任可以在同一岗位找到职责、未完成的任务、已有产物和验收结果。

项目的核心是宿主无关的岗位治理内核 `lib/core/`。它维护谁在岗、谁能做什么、去哪里找项目材料，以及怎样把任职移交给继任。`dsh-post-owner` 是目前的交付包，包含同一内核、DSH 适配、岗位台和本机 CLI。当前的桌面体验、真实会话运行和消息投递由 DSH 宿主提供。

> **当前：1.0.0 r2.1 候选（2026-11-26）。** 回归 66 套件 / 3139 用例（视环境 0–2 SKIP，缺真实文件时如实跳过），发布门禁零命中。
> 正式发布、生产切换与日常桌面部署都还没做。历史签收记录（2026-11-18 联合候选 `5BA9DB0C…`、
> 59 套件 2682 项）已不再代表当前状态，见 [归档的设计材料](../archive/2026-11/README.md)。
> [当前状态与候选](../../README.md#当前状态)

[普通用户指南](../USER-GUIDE.md) · [架构设计与实现](#架构分层) · [开发者指南](../DEVELOPER-GUIDE.md) · [测试清单](TEST-INVENTORY.md)

## 项目试图解决的问题

1. **换个会话，工作就容易断。** 聊天记录往往混着背景、临时讨论和正式承诺。新会话从同一岗位记录读取要求、已验证结果、阻塞和下一步，前任离线时也能接续。
2. **多项目并行时，责任和权限容易靠猜。** 窗口名称、工作目录和在线状态各有用途。岗位账本统一回答谁是当前负责人，提交时按实际岗位和管理范围判权。交接后，迟到的旧任操作会按最新任职核对。
3. **材料分散会让同一目标出现多个版本。** 项目共同目标维护在已确认的 `PROJECT.md`，各岗位的承诺、进展和验收放在自己的工作记录。不同会话从同一项目和岗位定位材料。
4. **创建会话、换任和通知可能分别成功或失败。** 操作者需要知道到底变了什么。回执分别列出宿主阶段和归属提交结果。即使摘要未送达，已接任的会话也可以按原岗位记录继续。

## 一项任务怎么接续

例如，项目主把「验证三份旧配置能否正常加载」派给回归岗位。现任接受任务，在岗位工作记录中留下样例、完成标准和验证断点。途中换会话时，继任先确认自己已经在岗，再读原工作记录并核对实际产物，接着完成缺失的验证。项目主复核报告，最后把验收结论写回原岗位条目。

```mermaid
flowchart LR
    A[项目主分派] --> B[现任确认接手并记入岗位]
    B --> C[执行并留下断点和产物]
    C --> D[交接给新会话]
    D --> E[继任从原记录继续]
    E --> F[验收人核对产物并关闭原条目]
```

这条链路在隔离 DSH 宿主里实际跑过。旧配置验证取得三行 `OK` 和退出码 0，继任复核产物摘要，项目主写下正式验收。岗位台展示的签收文字与原文件一致。 [后端任务接续记录](../archive/2026-11/DSH-BACKEND-SUPPLEMENT-REVIEW.md#已复核的任务链路) · [岗位台验收](../archive/2026-11/DSH-FRONTEND-DESK-REVIEW.md#v32-最终候选复验)

## 体系的抽象

| 概念 | 表达的事实 | 如何持续 |
| --- | --- | --- |
| 体系 | 一组项目和岗位的共同管理范围 | 体系级规则和维护职责持续生效，体系主岗按需有人担任。 |
| 项目 | 共同目标、已确认的材料位置及所属岗位 | 项目记录统一定位根目录和 `PROJECT.md`，各会话即使在不同目录运行也能找到同一份材料。 |
| 岗位 | 在体系或项目中持续存在的一项责任 | 稳定的 `postId` 关联职责、任职历史和工作记录。空岗仍保留这些信息。 |
| 会话 | DSH 中承载执行的工作上下文 | 宿主管理会话的在线状态、工具、模型和消息。任职决定它在本体系里的当前权限。 |
| 任职 | 某一会话在当前修订下担任某个岗位 | 一岗至多一名现任，一条会话至多担任一岗。认领、换任和退出都修改这项关系。 |
| 工作条目 | 一个已承担任务的要求、断点、结果和验收 | 留在岗位工作文件中，换任后仍更新同一条。临时协调和问答通过消息完成。 |

程序维护任职、授权和提交结果。项目主维护共同目标和协调优先级，现任安排职责范围内的执行。会话要改任务目标、验收条件或对其他岗位的承诺时，先与有关方协调。 [架构设计原则](../architecture-review/DESIGN-PRINCIPLES.md)

## 架构分层

```mermaid
flowchart TB
    U[会话命令和工具 / 岗位台] --> D[DSH 适配层]
    L[本机维护 CLI] --> C[岗位内核]
    D --> C
    D --> H[DSH 宿主：会话 工具 消息]
    C --> P[岗位和项目账本]
    C --> M[已确认的项目材料和岗位文件]
```

| 层 | 具体职责和实现入口 |
| --- | --- |
| 岗位内核 | 账本事务、动作授权、认领、换任、退出和终结。命令、工具与 CLI 复用岗位原语。 [内核原语](../../plugins/dsh-domain-bridge/lib/core/primitives.js) · [账本实现](../../plugins/dsh-domain-bridge/lib/core/posts.js) · [权限判定](../../plugins/dsh-domain-bridge/lib/core/authority.js) |
| 材料读取 | 从已确认的项目记录解析根和正文文件，按 `postId` 装配职责、共同目标、长期目标与短期任务。 [项目事实](../../plugins/dsh-domain-bridge/lib/core/project-facts.js) · [岗位上下文](../../plugins/dsh-domain-bridge/lib/core/post-context.js) |
| DSH 适配 | 从宿主取得执行主体，把命令和工具转换为内核操作，接入创建会话、交付摘要、消息投递和阶段回执。 [命令入口](../../plugins/dsh-domain-bridge/lib/adapters/dsh/commands.js) · [工具入口](../../plugins/dsh-domain-bridge/lib/adapters/dsh/tools-v2.js) · [接任接线](../../plugins/dsh-domain-bridge/lib/adapters/dsh/handoff-wiring.js) · [消息适配](../../plugins/dsh-domain-bridge/lib/adapters/dsh/messaging.js) |
| 桌面与维护入口 | 岗位台组织概况、详情、编辑和操作回执。CLI 用于本机维护，包括恢复既有空缺体系主岗。 [岗位台](../../plugins/dsh-domain-bridge/space/desk.html) · [本机 CLI](../../plugins/dsh-domain-bridge/bin/post-owner.mjs) |

业务权限按当前任职、目标岗位和动作判断。宿主的访问权限另行约束文件和工具操作。换任更新业务归属，执行进程仍受宿主所在工作区的访问条件约束。 [架构图](../architecture-review/architecture-diagram.html)

### 内核独立的范围

岗位账本、授权和状态变更规则可以通过 CLI 在 DSH 进程之外运行。内核定义适配契约，适配器提供 `resolveActor`、`createSession`、`deliver`、`isAlive`、`start` 和 `stop`。CLI 与内存适配器的契约测试验证了相同治理规则可由不同适配器调用。内存适配器用于回归验证，当前真实宿主联调为 DSH。 [适配器契约](../../plugins/dsh-domain-bridge/lib/core/adapter-contract.js) · [跨适配器测试](../../plugins/dsh-domain-bridge/test/l4-contract.test.mjs) · [内存宿主测试](../../plugins/dsh-domain-bridge/test/l5-harness-b.test.mjs)

包的默认入口为 DSH 插件，另有客户端入口和 CLI 可执行项。`lib/core/` 随包交付，目前没有独立的稳定 SDK 包或内核子路径导出。接入真实的新宿主仍需接线会话、投递、生命周期及该宿主的主体信任规则。 [包清单](../../plugins/dsh-domain-bridge/package.json)

## 数据怎么落地

| 数据 | 正式来源 |
| --- | --- |
| 谁在岗、岗位职责、当前修订、历任 | 状态目录的 `posts.json`，职责使用 `post.note`，当前会话用 `ownerSessionId` 表示。 |
| 项目根、项目正文位置 | 账本的项目记录。维护者查看候选，明确登记项目根及所选 `PROJECT.md` 位置。 |
| 项目共同目标 | 项目记录指向的那一份 `PROJECT.md`。 |
| 本岗长期目标、短期任务、验收 | 项目根下 `progress/<hex(postId)>.md`。文件头包含 `post-id`，读取时核对身份。 |
| 工作成果、任职与投递事件 | 项目内实际产物、岗位记录引用和状态目录的活动日志。 |

完整 `postId` `example:p7` 的 UTF-8 小写十六进制是 `6578616d706c653a7037`，对应 `progress/6578616d706c653a7037.md`。继任通过岗位编号读取同一文件。岗位概况可以从账本生成，查详情时再取得正文和来源。 [上下文契约](../archive/2026-11/B1-context-assembly.md) · [工作记录模板](../archive/0.8/framework/templates/岗位工作记录.template.md)

## 核心功能怎样实现

### 任职、退出与并发

```mermaid
stateDiagram-v2
    state "空岗" as Vacant
    state "在岗" as Occupied
    state "终结" as Terminated
    [*] --> Vacant: 开岗
    Vacant --> Occupied: 认领或代认领
    Occupied --> Occupied: 换任
    Occupied --> Vacant: 退出
    Vacant --> Terminated: 有权终结
```

写入请求在账本事务里核对执行主体、实际对象和预期任职修订。一个挂起的请求提交时若发现岗位已换人，就按过期处理。对可重试的操作，同一次请求沿用操作标识，另一次独立操作分配新号。离岗后，原会话仍可使用，岗位工作材料留给下一任。体系主岗使用单独的建制和空缺恢复规则。 [动作权限与生命周期](../archive/2026-11/B2-incumbency-and-exit.md)

### 项目纳管与正文读取

`/project check` 只发现候选。`/project link` 登记负责人明确选择的根和正文，保持项目文件原样。`/project fill` 按已确认位置补缺。读取详细岗位信息时，`/context`、`board({postId})` 与任后摘要共用正文来源。找不到文件会提示材料缺失，显式记录「暂无任务」会显示为空闲。 [项目与材料归属](../archive/2026-11/B6-project-and-material-ownership.md)

### 换任、恢复与投递

已有会话接任时先核对目标资格，再用一次账本提交同时结束旧任、确立新任。需要新会话时由宿主先创建，创建成功后再核对版本并提交。回执分别列出会话准备、任职提交和摘要投递。摘要未送达时，新任可以用 `/status` 和 `/context` 自行接续。若前任还有在途写入，先核对相关资源的实际状态。 [交接流程](../archive/2026-11/B4-handoff-and-recovery.md)

按岗投递从账本定位现任，空岗或唤醒失败会返回原因。`followup` 用于请求处理，`inject` 可补充信息并等待会话处理，`auto` 加 `correct` 供当前回合接收事实或纠偏。用回执和宿主事件分别核对消息入队及进入回合，任务接手和完成由会话与岗位记录确认。 [投递方式与恢复](../archive/2026-11/B5-session-runtime-and-delivery.md)

### 岗位台的授权和分段保存

在隔离候选中，宿主核验浏览器连接，授权在真实会话上下文中签发并绑定该会话。详情读取和保存先走这层校验，再按实时账本判断目标权限。页面保存携带目标段、读取时的文件与章节版本和操作标识。有权请求对目标文件串行检查版本，只更新指定段。过期则返回冲突，同号成功请求回放结果。 [桌面授权](../../plugins/dsh-domain-bridge/lib/adapters/dsh/desk-auth.js) · [分段保存](../../plugins/dsh-domain-bridge/lib/adapters/dsh/desk-save.js)

隔离桌面已验证保存、冲突草稿、同号重试、换任操作号，以及会话票自然到期与重新取票。保存超时时结果待核对，可先刷新，再沿用同一操作号重试。 [岗位台实现图](../architecture-review/implementation-architecture.html#desk) · [岗位台验收（V34/V35 旧基线记录，非当前验收）](../archive/2026-11/DSH-FRONTEND-DESK-REVIEW.md#v34-后端收尾复核)

## 从哪里开始

- **我在使用 DSH。** 在已安装插件的会话运行 `/status` 查看任职，运行 `/context` 查看岗位职责和待办。从认领、分派、交接到记录验收结论，见 [普通用户指南](../USER-GUIDE.md)。
- **我在开发或集成。** 以隔离 profile、本地安装包和独立数据目录启动。插件目录内运行 `npm test` 和 `npm run clean-gate`，实际加载的命令和工具以该包运行时注册结果为准。安装、接口及回退步骤见 [开发者指南](../DEVELOPER-GUIDE.md)。
- **我在追踪验收。** 任务地图记录当前签收范围，实现架构图的模块和连线可追到实际入口和证据。 [任务地图](../architecture-review/task-map.html) · [实现架构图](../architecture-review/implementation-architecture.html)
