# DSH 岗位体系 · DSH Post Owner

**让多个 AI 会话按岗位协作，换会话后仍能接着做。**

**Give AI sessions defined responsibilities and keep work moving across handoffs.**

[中文](#zh) · [English](#en) · [使用指南 / User guide](docs/USER-GUIDE.md) · [开发指南 / Developer guide](docs/DEVELOPER-GUIDE.md)

| npm | 包名 / Package | 用途 / Usage |
| --- | --- | --- |
| **当前版本 / Latest** | [`dsh-post-owner`](https://www.npmjs.com/package/dsh-post-owner) | 新安装和升级请使用此包。Use this package for installs and upgrades. |
| 已弃用 / Deprecated | [`dsh-domain-bridge`](https://www.npmjs.com/package/dsh-domain-bridge) | 仅保留历史版本。Historical releases only. |

从旧包迁移时，请保留项目数据，先停用旧插件，再启用新插件。

When migrating, keep your project data and disable the old plugin before enabling the new one.

[![DSH 岗位体系动态预览 · DSH Post Owner in action](docs/img/overview.gif)](https://github.com/1Lany2a/dsh-post-owner/releases/download/v1.1.1/dsh-post-owner-final3-en.mp4)

**[下载完整演示视频 · Download the full demo](https://github.com/1Lany2a/dsh-post-owner/releases/download/v1.1.1/dsh-post-owner-final3-en.mp4)** · English · 1:08 · MP4 · 1080p60 · 175 MB

<a id="zh"></a>

## 中文

`dsh-post-owner` 是 DeepSeek Harness（DSH）的多会话协作插件。它把职责、工作记录和通信地址放在长期保留的**岗位**上。一个会话接任后，可以查到自己负责什么、项目要交付什么，以及上一任把工作停在哪里。

适合同时管理多个 AI 会话的开发者、项目负责人和小团队。例如，你可以让项目主岗协调发布，设计岗交付界面，验收岗复核交互。验收会话换了，设计岗仍然可以把下一条消息发给原来的验收岗。

![体系总览。左侧显示体系主岗与两个项目，右侧展示岗位与会话的关系，底部是消息流与事件流。](docs/img/workspace.png)

*体系总览中的演示项目。左侧查看在岗、空缺和离岗情况，右侧沿着项目、岗位和会话查看协作关系。*

### 从分工到交接

1. **建项目，定分工。** 在 DSH 侧栏打开「体系总览」。体系主岗管理多个项目，项目主岗协调本项目，普通岗承担具体工作。管理操作受当前身份和项目范围约束。
2. **给会话安排岗位。** 认领空岗后，用 `/status` 核对任职，用 `/context` 查看岗位职责、项目共同目标、本岗长期目标和短期任务。缺少材料时，先确认应由谁补充。
3. **按岗位发消息。** 例如，项目主岗向验收岗发送“请检查窄窗口能否滚动到最后一条记录”。打开消息详情，可以查看发送方、接收方、正文、投递记录和接收状态。
4. **留下断点再交接。** 记录已验证的窗口尺寸、尚未通过的场景、产物位置和下一步。换任后，接手会话重新读取这些材料，继续未完成的检查。

![消息详情。演示项目主岗发给验收岗的任务已由内核收单，当前仍在等待投递。](docs/img/message-delivery.png)

*这条任务还在等待投递。内核收单、宿主接受和会话确认是三个不同的状态。*

### 让相关岗位知道工作进展

工作事件可以记录任务开始、进展、受阻和完成。打开「消息流与事件流」，选定项目并展开「通信设置」，可以查看路由拓扑、默认投递方式和推送关系。

在混合或网状拓扑下，有管理权限的用户可以选择来源项目、目标岗位和事件类型。比如把演示项目的「任务开始」推送给待认领岗位。**目标岗位限于所选项目，来源覆盖该项目内匹配事件的发布岗位。** 星形拓扑由项目主岗集中接收工作事件，不能新建项目内推送关系。

![通信设置。来源项目为 preview，列表显示推送关系、目标岗位和任务开始事件。](docs/img/event-routing.png)

需要人做决定时，可以在「审批与提问」里查看请求来自哪个岗位、请求内容和处理状态。已答复的提问保留所选答案，方便后续核对。

![提问详情。界面设计岗询问是否保留项目归属，已记录保留这一答复。](docs/img/review.png)

### 上手与版本

完全退出 DSH 桌面端后，运行以下命令从 npm 安装 1.1.1。

```powershell
dsh plugin --profile desktop add dsh-post-owner@1.1.1
```

已安装插件的 DSH 会话可以先运行以下只读命令。

```text
/status
/context
```

尚未任职时，从空岗菜单认领，或执行 `/claim example:p7`，把示例地址换成实际空岗 ID。换任前确认工作记录已保存，再执行 `/handoff example:p7 --to <接任会话ID>`。使用 `/exit` 可以退出当前任职，保留岗位和记录。

本文截图来自 **1.1.1 桌面界面的隔离演示项目**。本修订版支持 DSH 0.2 系列和 0.3.0-rc.1。重新打开后，进入「体系总览」核对消息与事件是否可读。详见[部署与回滚](plugins/dsh-domain-bridge/lib/communication/DESKTOP-DEPLOY.md)。

---

<a id="en"></a>

## English

**DSH Post Owner** (`dsh-post-owner`) is a DeepSeek Harness plugin for coordinating multiple AI sessions. A **post** is a persistent role with a responsibility, a work record and an address. A session holds the post for a period of time. Its successor can look up the same goals, open tasks and handoff notes.

It is designed for developers, project leads and small teams running several AI sessions in parallel. For example, a project lead can coordinate a release while a designer prepares the interface and a reviewer checks it. When the review session changes, the designer can still send the next request to the same review post.

![Workspace overview showing two projects, the post hierarchy, assigned sessions and activity feeds.](docs/img/workspace.png)

*The overview shows staffed and vacant posts on the left. The graph connects projects, posts and sessions. Message and event feeds appear below it.*

### Run a project across sessions

1. **Define responsibilities.** Open the workspace overview (体系总览) in the DSH sidebar. The system lead manages projects, each project lead coordinates its own posts, and individual posts carry out the work. Management actions depend on the current identity and project scope.
2. **Take a post.** After claiming a vacancy, run `/status` to check the assignment. Run `/context` to read the role description, shared project goal, long-term objectives and current tasks.
3. **Send work to a post.** A lead might ask the review post to check whether a short window can scroll to the last item. Open the message to inspect the sender, recipient, request and delivery history.
4. **Hand off the next step.** Record the window sizes already tested, failing cases, artifact locations and remaining checks. The next session can pick up from those notes.

![A task from the project lead to the review post waiting for delivery.](docs/img/message-delivery.png)

*The communication service has queued this task. Host acceptance and recipient acknowledgement are recorded separately.*

### Route events and review decisions

Work events track when tasks start, progress, become blocked or finish. Select a project in the message and event panel (消息流与事件流), then expand communication settings (通信设置) to inspect routing and delivery options.

In hybrid and mesh topologies, authorized managers can select a source project, a destination post and an event type. A rule covers matching events published within the selected project. **The destination must belong to that same project.** In a star topology, the project lead receives work events centrally and new project-level subscriptions are disabled.

![Project communication settings with a subscription to task-started events.](docs/img/event-routing.png)

Open Approvals and Questions (审批与提问) to see who requested a decision, what they asked and how it was resolved. Answered questions retain the selected response for later review.

![A resolved design question with the selected answer preserved.](docs/img/review.png)

### Get started

With the plugin installed, run `/status` and `/context` in a DSH session. Both commands are read-only. To claim a vacancy, replace `example:p7` in `/claim example:p7` with a real vacant post ID. Save your handoff notes before running `/handoff example:p7 --to <session-id>`. Use `/exit` to leave the post and retain its records.

The screenshots show an isolated demo of the **1.1.1 desktop UI**. This revision supports DSH 0.2 and 0.3.0-rc.1. Fully quit DSH Desktop before running the npm install command below. After restarting DSH, open the overview and check that both feeds load. See [deployment and rollback](plugins/dsh-domain-bridge/lib/communication/DESKTOP-DEPLOY.md).

```powershell
dsh plugin --profile desktop add dsh-post-owner@1.1.1
```

## 开发与资料 · Development and documentation

| 内容 / Topic | 入口 / Location |
| --- | --- |
| 通信架构 / Communication architecture | [Architecture](docs/architecture-review/COMMUNICATION-ARCHITECTURE.md) |
| 通信接口 / Communication API | [API](plugins/dsh-domain-bridge/lib/communication/INTERFACE.md) |
| 安装与通信验证 / Installation and communication checks | [交付说明 / Deployment guide](docs/COMMUNICATION-DELIVERY.md) |
| 命令与工具 / Commands and tools | [插件文档 / Plugin reference](plugins/dsh-domain-bridge/README.md) |
| 岗位、任期与材料 / Posts, tenure and project materials | [Core](plugins/dsh-domain-bridge/lib/core/) |
| 消息与事件 / Messages and events | [Communication](plugins/dsh-domain-bridge/lib/communication/) |
| DSH 宿主接入 / Host integration | [DSH adapter](plugins/dsh-domain-bridge/lib/adapters/dsh/) |
| 总览与岗位台 / Overview and post workspace | [UI](plugins/dsh-domain-bridge/space/) |

本地验证 · Local checks (Node.js ≥ 22.13)

```sh
cd plugins/dsh-domain-bridge
npm test
npm run clean-gate
```

[安全说明 / Security](SECURITY.md) · [MIT License](LICENSE)
