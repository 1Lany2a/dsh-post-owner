# DSH 岗位体系开发者指南

面向插件开发者、集成者和维护者。2026-11-18，联合候选 `5BA9DB0C…` 已通过隔离验收，V34 完成计划内后端补测。正式发布和生产切换各自验收。 [实现架构图](architecture-review/implementation-architecture.html) · [V34 复核](architecture-review/DSH-FRONTEND-DESK-REVIEW.md#v34-后端收尾复核)

## 1. 系统模型

`dsh-post-owner` 是 DSH 宿主插件，源码位于 `plugins/dsh-domain-bridge/`。岗位有稳定的 `postId`，会话通过任职关系承担职责。宿主提供会话身份、生命周期、工具执行和消息运行。插件维护岗位、任职、项目材料定位和跨会话业务操作。

```mermaid
flowchart LR
    A[DSH 会话或岗位台] --> B[宿主身份与插件入口]
    B --> C[岗位与项目账本]
    B --> D[已确认的项目材料]
    B --> E[宿主会话创建和消息投递]
    C --> F[现任 版本 历史]
    D --> G[项目共同目标 岗位工作记录 实际产物]
```

| 事实 | 维护位置 | 使用规则 |
| --- | --- | --- |
| 岗位身份、职责、当前负责人、修订与历任 | 状态目录下 `posts.json` | 当前任职以 `ownerSessionId` 和 `revision` 为准。会话在线状态由宿主独立提供。一个岗位至多一个现任，一个会话至多持有一个岗位。 |
| 正式项目材料位置 | 项目记录中的确认根和相对文件位置 | `/project check` 查看候选，`/project link` 确认位置，`/project fill` 补齐缺失。是否有权写入以实际入口和项目范围为准。 |
| 项目共同目标 | 已确认的 `PROJECT.md` | `PROJECT.md` 可以位于项目根下的子目录。读取使用确认后的相对位置。 |
| 本岗长期目标、短期任务、进展和验收 | 项目根 `progress/<hex(postId)>.md` | 文件名为完整 `postId` 的 UTF-8 小写十六进制，文件头 `post-id` 须匹配。换任后沿用同一份记录。路径和文件头校验失败时明确报告。 |
| 交付结果和消息阶段 | 项目产物、岗位记录和宿主事件 | 结果由实际文件和验收记录支持。会话、入队和回合事件用于核对消息到哪一步。 |

示例 `example:p7` 的岗位工作文件是 `progress/6578616d706c653a7037.md`。未知或缺文件与记录中明确写出“暂无任务”分别呈现。旧记录保留历史用途，正在进行的工作接续以岗位文件和实际结果为准。 [工作记录模板](../framework/templates/岗位工作记录.template.md) · [材料归属设计](architecture-review/B6-project-and-material-ownership.md)

## 2. 接口和权限

### 会话入口

| 入口 | 用途和适用条件 |
| --- | --- |
| `/desk` | 在实际会话里打开岗位台并获取短期授权。 |
| `/status` | 查看当前会话的任职。 |
| `/context [项目:岗位]` | 读取自己的岗位，或当前会话有权读取的指定岗位。与 `board({postId})` 共用岗位正文读取规则。`board()` 可查概况。 |
| `/project check`、`/project link`、`/project fill` | 依次用于查材料位置、登记位置和补缺。需要写入时走有权入口。 |
| `/post <项目:岗位>`、`/claim <项目:岗位>` | 开岗与上岗分开提交。无岗会话可认领符合条件的普通空岗。开岗和代认领按管理范围判断。 |
| `/duty <岗位> --note <正文>` | 维护岗位职责，写入账本 `post.note`。使用有权的管理入口。 |
| `/handoff <岗位> --to <会话ID>` 或 `/handoff <岗位> --to new` | 把在任岗位换给符合条件的已有或新建会话，回执分列会话准备、归属提交和摘要投递。 |
| `/exit`、`/terminate <岗位>` | 前者退出本人的当前任职，岗位可以再领。后者由有权者终结空岗，保留历史。体系主岗受保护。 |

普通岗位可由现任退出或交接。项目主会话的管理范围包括本项目普通岗，体系主会话可管理普通岗及项目主岗。具体操作仍按目标和当前任职校验。已有首任记录的空缺体系主岗由本机 `recover-system-post` 恢复，使用预期修订并验证接任会话；在任体系主岗的直接换人暂无对应执行入口。 [任职权限规则](architecture-review/B2-incumbency-and-exit.md)

### 并发和重试

- 任职操作带实际操作对象及预期任职修订，在事务里核对调用权限和最新账本。遇到 `REVISION_CONFLICT` 等过期回执，先重新读取并确认新的操作对象。
- 同一用户操作的重试沿用其操作标识，另一次独立操作使用新标识。命令回执和宿主副作用一起核对。真实桌面的换任重试和独立新操作已验证。
- 项目共同目标、本岗长期目标、短期任务按来源保存。受控保存核对文件内容及目标章节的读版本，更新目标段并保留其他章节。同源受控写入串行化，直接改文件仍受宿主权限和项目协作约定。真实浏览器已验证本岗长期目标保存、冲突零写入及同号重新提交。

### 岗位台候选的授权

`/desk` 由宿主会话执行上下文签发短期会话授权，默认有效期 15 分钟。浏览器先通过本机宿主连接校验，详情和受控保存入口再校验该会话授权，并按实时账本检查权限。无授权的请求在服务端拒绝，页面会话选择用于定位。隔离候选的详情和分段保存接口分别是 `/api/dsh-domain-bridge/desk/post` 和 `/api/dsh-domain-bridge/desk/segment`。宿主执行器默认等待 8 秒，页面详情和保存分别等待 12 秒和 20 秒。保存超时时先刷新核对状态，重试沿用原操作号。 [岗位台实现图](architecture-review/implementation-architecture.html#desk)

## 3. 交接、投递和任务完成

1. 现任在原岗位文件登记任务要求、完成标准、断点和产物。项目位置从已确认的项目记录解析。
2. 有权会话发起 `/handoff`。建会话失败时查归属是否仍为原任；归属已经提交时，以账本新现任为准，即便摘要未送达。
3. 继任执行 `/status` 和 `/context`，按账本、原工作记录和实际产物核对接续点。交接时若有在途工作，按实际停止和文件结果核对写入，确定哪些资源可以继续修改。
4. 继续执行、回填产物和验证结果，分派方或约定的验收人复核后把结论写回原任务。分派消息、回合日志和正式验收记录各自可追溯。

| 宿主投递方式 | 典型用途 |
| --- | --- |
| `followup` | 请求随后处理。按岗位投递时解析实际现任，宿主条件允许时可尝试唤醒。 |
| `inject` 配 `autoWake: false` | 补充信息，允许入队并等待现任运行。 |
| `auto` + `correct` | 把获准的事实或纠偏交给当前回合，按宿主回执核对是否进入预期回合。 |

检查阶段时分别看消息入队、进入回合和业务接手。`post-vacant` 表示目标岗位空缺，`no-wake-wiring` 表示当前实例缺少相应唤醒条件。遇到摘要缺失，可按同一份岗位材料接续。 [交接设计](architecture-review/B4-handoff-and-recovery.md) · [投递与恢复](architecture-review/B5-session-runtime-and-delivery.md)

## 4. 在隔离环境复验

验收使用 DSH `0.2.2-rc.3`。从维护方取得明确版本的本地 `.tgz` 及 SHA256。先为 DSH profile、插件状态和样本项目分别设定隔离目录，确认命令使用隔离宿主，再安装实际包。下面的环境变量、路径、profile 名称和端口均应使用本次隔离实例的值。

```powershell
$env:DSH_HOME = '你的隔离宿主目录'
$env:DSH_DOMAIN_BRIDGE_HOME = '你的隔离插件数据目录'
$candidatePackage = '本次待核对的 dsh-post-owner-1.0.0.tgz 完整路径'
Get-FileHash -LiteralPath $candidatePackage -Algorithm SHA256
dsh plugin --profile docs-isolated add $candidatePackage
dsh --profile docs-isolated --port 19905 --no-open
```

另开终端访问 `http://127.0.0.1:19905/api/dsh-domain-bridge/health` 查看注册入口，再到已准备好的隔离会话跑 `/status`、`/project check` 和 `/context`。用有权项目主、现任和测试继任者各走一次真实任务。替换同路径同版本的包时，在隔离 profile 先移除旧安装再添加，并对照归档与加载目录。 [真实任务和隔离安装记录](architecture-review/DSH-BACKEND-SUPPLEMENT-REVIEW.md#已复核的任务链路)

源码回归从 `plugins/dsh-domain-bridge/` 运行 `npm test` 和 `npm run clean-gate`。发布验收还要核对实际归档和运行时注册内容，以及包、账本、`state/ledger/` 活动和项目材料跨隔离回退的状态。旧版迁移、生产切换、外置工作台和正式发版使用各自的验收记录。 [验收任务地图](architecture-review/task-map.html)

## 5. 版本证据

包 `5BA9DB0C…` 的发布面与隔离实装一致。V34 的 59 套件和 2682 项全量回归已有留档。宿主实际抛错与重启后新模型回合仍保留验证边界。 [测试清单](1.0/TEST-INVENTORY.md) · [隔离验收](architecture-review/DSH-FRONTEND-DESK-REVIEW.md#v34-后端收尾复核)
