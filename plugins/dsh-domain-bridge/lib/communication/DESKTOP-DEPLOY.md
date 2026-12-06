# 桌面 DSH 通信部署与验收

同一份 `dsh-post-owner` 安装包带有独立通信内核、DSH 适配器和工作台。内核进程持有投递 SQLite，DSH 读取同一个岗位账本并通过回环访问内核。浏览器沿用 DSH 所有者登录，由宿主后端代理用户接口。

## 部署前

1. 保存当前 DSH 配置、旧插件安装包和启动方式。记录原来使用的岗位账本目录及工作台资源目录。已有通信数据库时，停掉该库的写入进程后备份，再由候选内核打开。
2. 准备支持 `node:sqlite` 的 Node.js。验收用 Node.js 24。选定一个空闲的回环端口。为桌面进程与内核进程提供独立生成的 `DSH_COMM_TOKEN` 和 `DSH_COMM_USER_GATEWAY_TOKEN`。从同一个已配置的终端启动两端时，它们继承这个终端的环境。通过桌面快捷方式启动的新进程会从自己的启动环境读取变量，已在其他终端临时设置的变量对它不可见。
3. 安装候选包到目标配置。独立验收时同时隔离 DSH home、岗位数据目录和通信库。

```powershell
dsh plugin --profile <profile> add <candidate-tarball>
```

## 启动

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
