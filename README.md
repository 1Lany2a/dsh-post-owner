# DSH 岗位体系

DSH 岗位体系为多会话协作提供岗位、项目和通信工作台。会话负责执行，岗位保留职责、任期和工作记录。换人、换窗口或换模型时，接任者可以从同一份项目目标、工作断点和产物记录继续。

[快速上手](#快速上手) · [用户指南](docs/USER-GUIDE.md) · [部署与回滚](plugins/dsh-domain-bridge/lib/communication/DESKTOP-DEPLOY.md) · [通信架构](docs/architecture-review/COMMUNICATION-ARCHITECTURE.md)

![DSH 岗位体系总览，左侧是项目和岗位，右侧显示从体系连接各项目的拓扑，以及消息流与事件流](docs/img/v1.1.0/workbench.webp)

*1.1.0 在独立 DSH 实例中的工作台。画面使用演示项目和样例数据。*

## 工作台能做什么

| 场景 | 工作方式 |
| --- | --- |
| **把工作交给下一任** | 开设岗位、认领、换任或退出。现任身份取自岗位账本，职责和项目材料保留在各自的位置。 |
| **按岗位派发与跟踪消息** | 支持星形、混合和网状项目拓扑。可按配置要求发送确认，并在工作台查看排队、投递、会话可见和接收方确认。 |
| **用事件联动上下游** | 工作声明、产物就绪和任务验收有各自的记录。岗位可通过授权挂钩收取通知，项目可披露选定的事件字段。 |
| **让需要决策的环节有明确负责人** | 项目可启用原生提问前置审核、主岗代答和限定范围内的单次沙箱审批。 |

![消息详情展开后展示实际接收与确认的投递时间线](docs/img/v1.1.0/message-receipt.webp)

*打开消息详情可以核对实际接收和确认记录，并按当前状态执行可用的管理操作。*

## 快速上手

### 安装

需要 DSH 0.2 系列和 Node.js 22.13 或更高版本。初次试用可设置独立的 DSH 数据目录，再使用宿主随附的 Web profile。

```powershell
$env:DSH_HOME = '<隔离 DSH 数据目录>'
dsh plugin --profile web add ./dsh-post-owner-1.1.0.tgz
```

安装包包含岗位插件、独立通信服务和工作台。启用通信时，先启动独立内核，再在同一个 DSH profile 配置回环地址与岗位账本。启动命令、配置和回滚步骤见[桌面部署手册](plugins/dsh-domain-bridge/lib/communication/DESKTOP-DEPLOY.md)。

从 DSH 中打开「体系总览」。登录后可查看当前授权范围的消息、事件及设置。

### 接手第一个岗位

在准备接手工作的 DSH 会话中输入以下命令。将示例中的项目和岗位换成实际名称。

```text
/status
/claim 项目:岗位
/context
```

已有负责人时，由有权操作者发起交接。接任后用 `/context` 查看职责、项目目标与工作记录。 [用户指南](docs/USER-GUIDE.md)

## 权限和记录

体系主岗负责体系治理，项目主岗在项目范围内管理岗位，普通岗按职责执行。一个会话最多持有一个未终结岗位。岗位账本记录现任和任期，通信内核在本机 SQLite 中记录消息、投递、事件与回执。工作台沿用 DSH 所有者登录。

安装、接口和验收资料见[开发者指南](docs/DEVELOPER-GUIDE.md)、[通信交付说明](docs/COMMUNICATION-DELIVERY.md)和[通信接口](plugins/dsh-domain-bridge/lib/communication/INTERFACE.md)。安全边界见 [SECURITY.md](SECURITY.md)，开源许可为 [MIT](LICENSE)。
