# 桌面 DSH 通信部署与验收

同一份 `dsh-post-owner` 安装包带有独立通信内核、DSH 适配器和工作台。内核进程持有投递 SQLite，DSH 读取同一个岗位账本并通过回环访问内核。浏览器沿用 DSH 所有者登录，由宿主后端代理用户接口。

## 桌面托管模式

关闭目标 DSH 实例并安装发布包。将以下条目添加到该配置的宿主补丁。已有 `id: domain-bridge` 条目时，把通信配置合入原有条目。

```yaml
- id: domain-bridge
  config:
    communication:
      managed: true
```

正常打开 DSH。插件使用当前 DSH 的 Node 运行时、岗位账本目录和仅回环可访问的动态端口。每次启动生成两枚独立的进程级令牌，退出时关闭内核。托管模式在未显式配置时启用 DSH 后台投递。部署设置 `autoDeliver: false` 可关闭 DSH 后台投递，Codex 桌面的独立投递通道仍可使用。

登录所有者工作台，确认消息流和事件流可读，再点开「文件三维图」并选中节点查看详情。正式包包含图数据。已有自定义 `spaceDir` 时，需使用该版本的完整资源。设置 `enabled: false` 可关闭通信并保留数据。已有外置 `endpoint` 时继续使用外置内核。

## Codex 岗位通信

在宿主已指派岗位的 Codex 聊天里，运行安装包内的 `bin/post-owner.mjs`。CLI 从当前聊天环境和岗位账本确定任职，桌面宿主复核当前任期后调用正式内核。命令必须和 DSH 使用同一个本地账户与账本目录。

```powershell
node <installed-package>/bin/post-owner.mjs comm-send --post <post-id> --operation-id <operation-id> --message "<text>" [--policy <queue|wake>]
node <installed-package>/bin/post-owner.mjs comm-receive
node <installed-package>/bin/post-owner.mjs comm-inbox
node <installed-package>/bin/post-owner.mjs comm-ack --message-id <msg-id> --operation-id <operation-id>
```

普通消息发往已验证的 Codex 桌面岗位时，`queue` 和 `wake` 都可通过原生跟进主动交付。会话地址需仍对应唯一当前岗位绑定。事件仅在推送规则使用 `wake` 时走这个通道，`inject` 事件等待宿主具备静默能力。若宿主未接受或暂时不可用，工作台仍以正式投递回执为准。未确认正文是否提交时，适配器会留待对账。

Codex 岗位消息由收件方主动领取。 `comm-inbox` 可以重查已领取消息。旧命令 `relay-send` 调用同一正式发送入口。回执超时后，发送重试沿用原操作号。跨项目仅允许有资格的主岗按岗位地址走体系层。启用通信后可在工作台核对 `msg_` 和实际接收状态。

## 独立部署准备

1. 保存当前 DSH 配置、旧插件安装包和启动方式。记录原来使用的岗位账本目录及工作台资源目录。已有通信数据库时，停掉该库的写入进程后备份，再由候选内核打开。
2. 准备支持 `node:sqlite` 的 Node.js。验收用 Node.js 24。选定一个空闲的回环端口。为桌面进程与内核进程提供独立生成的 `DSH_COMM_TOKEN` 和 `DSH_COMM_USER_GATEWAY_TOKEN`。从同一个已配置的终端启动两端时，它们继承这个终端的环境。通过桌面快捷方式启动的新进程会从自己的启动环境读取变量，已在其他终端临时设置的变量对它不可见。
3. 安装候选包到目标配置。独立验收时同时隔离 DSH home、岗位数据目录和通信库。

```powershell
dsh plugin --profile <profile> add <candidate-tarball>
```

## 启动独立内核

从已安装包运行以下命令。`--check` 只读取配置和账本，账本缺失或损坏时以退出码 1 结束。预检通过后去掉该参数来打开 SQLite 并启动内核。`--state-dir` 指向实际含有 `posts.json` 的岗位账本目录。省略 `--database` 时，数据库在该目录的 `communication/communication.sqlite`。

```powershell
node <installed-package>/bin/comm-service.mjs --state-dir <ledger-directory> --port <core-port> --token-env DSH_COMM_TOKEN --user-gateway-token-env DSH_COMM_USER_GATEWAY_TOKEN --check
```

`GET http://127.0.0.1:<core-port>/health` 返回 `ledger: "ok"` 后，在目标 DSH 配置的宿主补丁中配置下面的接线。每个接入宿主使用自己的实例名。首次验收可在单一项目上显式启用普通提问代答。

```yaml
- id: domain-bridge
  config:
    stateDir: '<ledger-directory>'
    communication:
      endpoint: 'http://127.0.0.1:<core-port>'
      tokenEnv: DSH_COMM_TOKEN
      userGatewayTokenEnv: DSH_COMM_USER_GATEWAY_TOKEN
      instance: '<unique-dsh-instance>'
      delegateQuestionsProjects: []
      reviewUserQuestionsProjects: []
      reviewSandboxApprovals: {}
```

启动 DSH 后，用所有者登录打开 `/api/dsh-domain-bridge/hub`。同源 `GET /api/dsh-domain-bridge/communication/v1/runtime` 显示内核进程号、启动时间、账本状态和投递状态计数。工作台默认使用包内页面及生成数据。显式设置 `spaceDir` 时使用该目录的一套完整资源。历史 `<home>/space` 用于包内资产缺失的旧部署。文件三维图数据可用仓库的 `scripts/build-space-data.mjs` 生成。

主岗代审批可先在独立测试项目开通。把项目加入 `reviewUserQuestionsProjects` 后，普通岗的阻塞式原生提问须经本项目主岗。`reviewSandboxApprovals` 由使用者明确授权，例如 `{ demo: { pwsh: [workspace-write] } }` 只委托 demo 项目的这一种原生沙箱审批。其他工具和权限档位继续走宿主处理。

## 真实会话验收

使用一个测试项目的真实主岗和普通岗会话，每条消息使用唯一测试标记。先记录内核进程号和活动游标；每项只做一轮。

| 操作 | 通过条件 |
|---|---|
| 开启发送确认后，由普通岗发测试消息 | 工作台出现待确认草稿。确认后沿同一 `msg_` ID 出现正式消息。星形项目由主岗决定是否转投，第一跳发送方只看到自己的第一跳。 |
| 对已确认但仍在内核排队的消息暂停后修改、恢复，另发一条用于取消 | 恢复后的接收会话只见修改稿。取消后的投递时间线记录 `cancelled`，接收侧没有该条。若提交已开始，控制请求应返回 `409`，用下一条测试取消。 |
| 接收会话用 `comm_ack` 确认真实进件 | 时间线显示宿主接收、会话日志可见性或工具领取依据，以及明确确认。以实际发生的证据为准。 |
| 普通岗发布公开测试工作事件 | 星形项目由主岗收事件；混合项目可给授权挂钩岗位自动投递。用 `evt_` 和 `ntf_` ID 对照事件、通知及接收证据。 |
| 普通岗在启用提问审批的项目发出阻塞式原生问题 | 审批前原会话没有用户答题卡。主岗批准后原会话能接到用户答复。拒绝或代答时由原调用返回对应结果。 |
| 提交一个授权范围内的原生沙箱审批 | 项目主岗做出单次决定。按 DSH 的 `approval/asked` 和 `approval/decided` 核对同一次请求。取消、超时和换任的旧决定无法再次消费。 |

## 回滚

发现投递边界异常时先停止该配置的新消息，由所有者核查时间线。退出该 DSH 配置，撤掉本次通信接线并恢复保存的插件与配置，再启动 DSH。最后停止候选内核。保留通信数据库、适配器日志和已有账本。出现 `submitting` 或 `uncertain` 时，先对照宿主记录再决定是否补发。

如果还要回退内核到使用旧转投唯一索引的版本，用升级前的 SQLite 备份和独立路径启动旧内核。保留候选库用于对账。候选版允许在失败或取消后创建新的转投记录，旧内核可能无法在这种库上重建自己的唯一索引。
