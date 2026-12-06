# 通信系统交付说明

`dsh-post-owner` 安装包内有岗位治理、独立通信服务、DSH 适配器和工作台静态资源。独立通信服务从岗位账本读取在任关系，SQLite 保存消息、事件、投递和回执。桌面 DSH 把宿主身份带进岗位工具，并为已登录的所有者代理工作台接口。

## 入口

| 内容 | 文件 |
| --- | --- |
| 分层架构与拓扑 | [通信架构](architecture-review/COMMUNICATION-ARCHITECTURE.md) |
| Agent、适配器和工作台接口 | [通信接口](../plugins/dsh-domain-bridge/lib/communication/INTERFACE.md) |
| 独立内核 | [服务启动入口](../plugins/dsh-domain-bridge/bin/comm-service.mjs) |
| DSH 宿主接线 | [DSH 通信适配器](../plugins/dsh-domain-bridge/lib/adapters/dsh/communication/README.md) |
| 工作台、消息流和事件流 | [工作台资源](../plugins/dsh-domain-bridge/space/README.md) |
| 安装、实机场景与回滚 | [桌面部署手册](../plugins/dsh-domain-bridge/lib/communication/DESKTOP-DEPLOY.md) |

## 安装和验证

先在独立 DSH profile 安装 `dsh-post-owner-1.1.0.tgz`。按桌面部署手册启动内核并确认账本可读，再接入 DSH。若交付附带 `workbench-assets`，可将 `spaceDir` 指向该目录，文件三维图与当前包内静态资源一起加载。

独立内核与 DSH 适配器应使用同一候选版本，实例租约和投递证据由两端共同核对。滚动验证时先检查同名实例的接管和旧尝试对账，再开放新投递。

实机检验时用独立测试项目。建议保留测试消息的 `msg_`、事件的 `evt_` 及通知的 `ntf_`，以便对照工作台和会话中的真实结果。暂停、编辑、取消受内核边界限制，进入 DSH 后以实际回执判断。归档移出工作台列表，历史和审计继续保留。

在启用委托的项目，主岗使用 `comm_list_approvals` 和 `comm_decide_approval` 处理沙箱审批与普通岗位向用户提问的前置审核。沙箱实际结果从 DSH 宿主审计核对。后续管理界面可接入所有者网关的审批、挂钩、披露、依赖和产物接口，详见通信接口。

## 源码和构建

源码归档包含工作树中的项目代码、测试、脚本和项目文档。对应清单记录基准提交及逐文件 SHA-256，包含本次候选的工作树改动。安装包单独用 npm 的发布白名单生成。凭据、运行时数据、会话记录、本地代理知识库及忽略的开发过程目录留在原位置。

```powershell
node scripts/package-project-source.mjs <output-directory>
Set-Location plugins/dsh-domain-bridge
node test/run-all.mjs
node scripts/clean-gate.mjs
npm pack --pack-destination <output-directory>
```
