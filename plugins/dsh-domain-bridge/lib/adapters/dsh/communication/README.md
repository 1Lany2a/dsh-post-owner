# DSH 通信适配器

本目录是 DSH 侧通信适配模块，负责消息投递、工作事件声明、项目内挂钩通知、岗位通信提示和普通提问代答。

1. **身份注入**：发件人会话只从宿主的 `exec.agent.id` 取；工具参数与请求体里没有 `session` / `from` / `caller`。
2. **消息形状**：服务分配的 `messageId` 贯通到宿主消息；正文首行固定 `[msg:<messageId>]`；宿主的 `source.kind` 是真实插件名，不冒充 `user`，也不使用 `sessionController.prompt`（它会把来源记成 user）。
3. **宿主三档证据**：
   - `delivered`：`followup` / `inject` / `steer` 调用成功（宿主已接受）；
   - `visible`：会话持久日志出现同一消息（`user/message` 的 id 命中或正文命中 `[msg:<id>]`）；
   - `acknowledged`：接收会话调用 `comm_ack`；适配器**从不代填**。
   - 失败分类：只有宿主**明确拒绝**（`unreachable`、`inject/steer/followup-unsupported`、归档）才记 `failed`；调用抛错、未知 reason、结果残缺一律记 `uncertain`（保留 `hostMessageId`/错误证据，交给对账），不把“可能已接受”说成失败。
4. **按策略提交**：`queue`（在线 DSH 运行时将任务、提问和纠偏排入下一轮，背景、通知及在线空闲目标静默注入。离线目标保持排队。已验证的 Codex 桌面使用原生跟进，允许开启回合）、`wake→followup`（唯一的显式唤醒）、`inject`（只入上下文不唤醒）、`steer`（仅 `intent=correct` 且在跑）、`auto`（宿主观察判档并回报依据）。离线且 `wake` 拿不到接线时回队并报 `wake-unavailable`，**绝不裸拉**。
5. **重启对账**：调用宿主前先落本地尝试日志；重启时 `claimed` 主动放出、`submitting` 只查会话日志找证据（找不到就 `uncertain`，**不自动重投**）、`delivered` 补查可见性。
6. **工作事件**：提交任务开始、进展、受阻或完成声明。核心按任职校验并记录。

## 不做什么（本轮）

- 不做权限/路由裁决、不存消息与事件、不实现目录/历史（核心 p8 负责）。
- 沙箱审批使用宿主原生 `approval/request`。部署者可把指定工具和目标权限档位委托给项目主岗。
- 不做前端页面、不改日常桌面配置、不部署。

## 配置（默认关闭）

只有部署配置显式给出 `communication.endpoint`，且环境里存在实例令牌时才注册工具并开始轮询；否则工具面与 1.0 发布版逐字一致。

```yaml
communication:
  endpoint: http://127.0.0.1:17890   # 只允许回环（127.0.0.1 / localhost / ::1）
  tokenEnv: DSH_COMM_TOKEN            # 令牌只从环境变量读，不写配置、不进日志
  instance: dsh-desktop               # 可选；缺省按 主机名 + profile 稳定生成
  pollMs: 1500                        # 可选
  visibleProbe: true                  # 可选；投递后读一次目标会话日志找 visible 证据（大存档有成本，可关）
  delegateQuestionsProjects: [alpha]  # 可选；仅这些项目开启主岗代答
  reviewUserQuestionsProjects: [beta]  # 可选；转给用户前须经本项目主岗
  reviewSandboxApprovals:              # 可选；按项目、工具、目标权限档位明确授权
    beta:
      pwsh: [workspace-write]
```

## 注入接口

### transport（服务端调用）

`createHttpTransport({endpoint, token})` 提供 `post(operation, body)`；逻辑操作与路径：

| operation | 路径 | 用途 |
|---|---|---|
| `adapter.register` | `/v1/adapter.register` | 实例 + 会话 + 代次登记 |
| `adapter.acquire` / `adapter.release` | `/v1/adapter.acquire` / `/v1/adapter.release` | 取得、续期或释放实例租约 |
| `message.send` | `/v1/message.send` | 发送（operationId 幂等） |
| `message.directory` | `/v1/message.directory` | 可投递目录 |
| `message.list` | `/v1/message.list` | 收件箱 / 历史 / 待投领取 |
| `message.ack` | `/v1/message.ack` | 明确确认 |
| `event.publish` | `/v1/event.publish` | 记录任务状态声明 |
| `delivery.claim` | `/v1/delivery.claim` | 领取作业（实例/代次/目标会话） |
| `delivery.start` | `/v1/delivery.start` | 开始投递（回租约与正文） |
| `delivery.finish` | `/v1/delivery.finish` | 收敛一次提交（delivered/failed/queued） |
| `delivery.report` | `/v1/delivery.report` | 租约结束后按证据更新（visible 等） |

所有请求体都带 Actor 信封（`principal/host/authentication/generation/requestId`）；投递类操作另带 `worker/instance/generation`。字段名调整只改 `delivery.js` 的 `normalizeJob` 与 `adapter.js` 的读字段处。

### host（宿主能力，测试可注入）

| 方法 | 真实实现（wiring.js） | 说明 |
|---|---|---|
| `resolveSession(exec)` | `exec.agent.id` + cwd | 唯一身份来源 |
| `listCurrentRoleSessions()` | `agents.list()` 与岗位账本的现任交集 | 已在线的现任在轮询时登记，可在首次调用工具前收到投递 |
| `findLiveSession(id)` | `agents.get(id)` | 会话地址经过核心授权后，可就地登记已在线的目标会话，包括同岗前任 |
| `isOnline(id)` | `ctx.agents.get(id)` | 在线 |
| `isRunning(id)` | `isLikelyRunning`（会话存档尾部近似） | 只读，失败方向=空闲 |
| `readEvents(id)` | `sessionQuery.readSession(id).events` | 可见性证据 |
| `deliver(id, mode, message)` | `deliverToAgent(agent, mode, message)` | 唯一投递出口 |
| `wake(id)` | `resolveWakeWiring` + `resumeSession(requireWiring:true)` | 无接线拒绝裸拉 |

## 工具

- 消息与目录为 `comm_send`、`comm_directory`、`comm_messages`、`comm_ack`。
- 项目内挂钩与工作事件为 `comm_publish_work_event`、`comm_create_event_hook`、`comm_revoke_event_hook`。
- 工作事件披露为 `comm_disclose_work_event`、`comm_revoke_event_disclosure`。
- 岗位直连授权为 `comm_list_post_links`、`comm_set_post_link`。主岗按本项目管理授权，混合拓扑下两岗现任可双向直连。
- 主岗代答为 `comm_list_requests`、`comm_answer_request`。只有请求所属项目的当前主岗可读取待办正文并提交答案。

通信启用时，`role-prompt.js` 在宿主组装系统提示时按账本当前任职和该步准入的工具提供一段岗位通信约定。轮到岗位会话执行时，就能看到工作事件、查目录、投递和收件的用法。事件挂钩的操作说明只给当前项目主岗。

## 项目主岗代答

`delegateQuestionsProjects` 按部署指定项目。适配器在原生 `user-questions/request` 接管这些项目里普通岗位会话的提问，将请求登记到所属项目。主岗收到 `[req:…]` 后，通过 `comm_list_requests` 读取题目，用 `comm_answer_request` 按问题 ID 提交答案。

阻塞式提问与限时窗口内的回答直接返回给原工具。限时窗口自然超时后，适配器等待该调用进入宿主的 `continued` 状态，向核心重新核对请求所属任期、宿主代次与截止时间，再通过原生 `userQuestions.answer` 向同一个调用回填。原会话取消或请求过期时终止等待。已记录主岗答案和宿主已接收回填是两个步骤。

主岗或工作台所有者代答的来源由核心生成，DSH 以独立插件消息告知原会话，包含请求 ID、问题 ID 和宿主提供的调用 ID。当前阻塞式宿主事件可能省略调用 ID，此时以请求 ID 和问题 ID 对照。插件消息只记录归因信息，答案仍沿原生接口交还。

受控项目中，通信不可用、真取消、过期和审批或计划审阅类意图会返回明确失败。其他项目和同项目主岗的提问继续由宿主处理。

## 主岗代审批

工作台在具体项目的「审批与提问 → 审批设置」里允许所有者设置提问方式及沙箱审查来源，并在「审批与提问」查看和处理原生请求。继承部署时沿用下列配置。项目设为由宿主处理时仍使用宿主原生审批；设为主岗审批只在部署授权的工具和权限档位内生效。保留设置版本校验，同一调用只接收一次决定。

- 沙箱请求由 `approval/request` 拦截。配置精确匹配项目、工具和目标权限档位。批准只返回宿主的 `allowed-once`。宿主的 `never` 策略在拦截前判定。未委托范围仍由原 DSH 审批链处理。
- `reviewUserQuestionsProjects` 在重叠项目优先于 `delegateQuestionsProjects`。本项目普通岗的阻塞式提问先送主岗。主岗可批准调用原 `next()`、拒绝，或直接代答。批准仍由用户在原会话回答。限时提问在这一路径明确拒绝，以免宿主的续答投影在审批前展示待答卡。既有单独的限时代答模式保持有效。
- 主岗用 `comm_list_approvals` 与 `comm_decide_approval`。决策只交还给原会话、原宿主代次和原调用。沙箱审批还要求原工具调用 ID 和活跃信号。

## 测试

```powershell
node test/communication-adapter.test.mjs
```

本套件用注入的 transport 和 host，并将本地尝试日志写入临时目录。`communication-http.test.mjs` 使用独立的回环 HTTP 服务联调。两套都在 `run-all.mjs` 的回归清单中。

## 事件挂钩

- 事件作业：`kind:"event"`、`messageId` 为空，`notification={notificationId,eventId,hookId,eventType,sourceProject,taskId,occurredAt,content[,body]}`；沿用 deliveryId/lease/attemptId/policy/targetSessionId。
- 宿主通知首行 `[ntf:<notificationId>]`，source.kind 用真实插件名；宿主 id 由 notificationId+attemptId 派生。summary 只出元数据，只有 content=body 才输出 body 的授权字段；不写入 comm_ack/回信指引以外的普通消息文案。
- 事件不进 comm_messages/comm_ack，不提供事件查询或领取工具。`visible` 要求目标会话的 `user/message` 同时具备本次尝试的宿主消息 ID 和插件来源。
- DSH 可以先把 `inject` 放入队列，等目标会话真正开始一步时再写 `user/message`。适配器监听宿主事件，目标会话、宿主消息 ID 与插件来源匹配后在下一轮补报 `visible`。短暂传输失败沿用原尝试重报，补报过程只更新证据。
- 工具：`comm_create_event_hook` → `hook.create {actor,operationId,targetPostId,match:{eventTypes},grant?,policy?}`；`comm_revoke_event_hook` → `hook.revoke {actor,operationId,hookId}`；身份只取 exec.agent.id。
- `comm_create_event_hook` 指定 `scope:{layer:"system"}` 时，为调用方当前担任的主岗挂钩体系层披露。指定 `disclosureId` 并省略 `match` 时调用 `hook.forward`，由接收项目当前主岗为本项目岗位建立该条披露的二次挂钩。两层通知均保留 `disclosureId` 和 `stage`，正文以核心返回的授权字段为准。

## 任务依赖

- 上游用 `comm_artifact` 登记本岗位已有任务的精确产物版本，产物可使用后声明就绪。下游用 `comm_task_wait` 设置或解除等待。只接受已经登记的本项目产物版本。
- 全部条件满足后核心为下游岗位发出 `task.ready` 通知。通知显示 `waitId` 及产物 ID/版本，采用原有事件投递和可见证据流程。
- 项目主岗可用 `comm_task_wait` 的 `verify` 动作验收当前完成记录。验收、任务完成和产物就绪对应独立状态。



- 字段约定见核心 `lib/communication/INTERFACE.md`。投递作业使用 `{ok,job}`，`start` 沿用租约，`report` 使用实际接收会话。
- DSH 先取得实例租约，在文件锁内接管本地日志，再对账并领取新作业。投递正文前要求本次提交记录已落盘。同名进程在当前租约期间等待，接管后旧代次的日志写入会被拒绝。
- `delivery.reconcile` 按同实例、历史代次及原尝试对账。还未提交的领取可回队；宿主接受回执可补为 `delivered`；会话日志可补为 `visible`；提交结果不明时保留 `uncertain`。对账窗口内的迟到日志可以补证。
- `comm_messages(pending:true)` 默认领取待投消息并取得 `attemptId` 与租约。适配器通过 `delivery.report` 确认送达。上报失败时，在有效租约内提交同一尝试与接收会话的 `delivery.finish`。适配器只返回送达已确认的领取结果，未确认项附警告。传 `claim:false` 可只读预览。
- 隔离 HTTP 联调覆盖消息发送、越界拒绝、后台投递、工具领取、工作事件发布与授权查询。



## 附：适配器→核心的字段样例（p8 对齐用）

下面是对端**实际会用到**的最小字段；多给字段不报错，缺关键字段时会保守处理（回队/unknown）。

### adapter.register

```json
{
  "actor": {
    "principal": { "type": "session", "id": "session-…" },
    "host": { "id": "dsh", "instance": "dsh-host-desktop", "generation": "<uuid>" },
    "authentication": { "method": "host-attested" },
    "generation": "<uuid>",
    "requestId": "req-…"
  },
  "host": { "id": "dsh", "instance": "dsh-host-desktop", "generation": "<uuid>" },
  "session": "session-…",
  "cwd": "<项目目录>"
}
```

### message.send

```json
{
  "actor": { "principal": { "type": "session", "id": "session-A" }, "host": { "id": "dsh", "instance": "…" }, "authentication": { "method": "host-attested" }, "generation": "…" },
  "operationId": "op-…",
  "target": { "type": "post", "id": "alpha:p3" },
  "text": "正文",
  "intent": "task",
  "delivery": { "policy": "queue", "responseRequired": false },
  "correlationId": null,
  "replyTo": "session-A"
}
```

适配器读取的结果字段：`messageId`、`status`、`scope`、`resolvedTarget`、`delivery.{state,policy,requestedPolicy,downgraded,reason}`、`warnings[]`、`replayed`。

### delivery.claim

```json
{
  "actor": { "principal": { "type": "service", "id": "dsh-adapter:…" }, "host": { "id": "dsh", "instance": "…" }, "authentication": { "method": "host-attested" }, "generation": "…" },
  "worker": "dsh",
  "instance": "dsh-host-desktop",
  "generation": "<uuid>",
  "session": "session-B",
  "policies": ["queue", "wake", "inject", "steer", "auto"]
}
```

结果：`{ "job": { … } }` 或直接作业对象；没有作业回 `null`/`{}`。

### delivery.start

请求与 claim 相同的 `deliveryId` + `lease`；结果作业字段：

```json
{
  "deliveryId": "dly_…",
  "messageId": "msg_…",
  "attemptId": "att_…",
  "lease": "lease_…",
  "kind": "message",
  "policy": "queue",
  "intent": "task",
  "text": "正文",
  "sender": { "sessionId": "session-A", "postId": "alpha:p2" },
  "target": { "type": "post", "id": "alpha:p3", "sessionId": "session-B" },
  "targetSessionId": "session-B",
  "context": { "postId": "alpha:p3", "tenure": "op-…" }
}
```

`start` 若回新 `lease`，适配器用新的；没回才沿用 claim 的。

### delivery.finish

```json
{
  "worker": "dsh", "instance": "…", "generation": "…",
  "deliveryId": "dly_…", "lease": "lease_…",
  "state": "delivered",
  "evidence": { "kind": "host-call", "mode": "followup", "hostMessageId": "<uuid>", "runningEvidence": "…" }
}
```

首轮用到的 `state`：`delivered`、`failed`、`queued`（回队）。`evidence.kind` 还可能是：`wake-unavailable`、`target-offline-after-wake`、`steer-unavailable`、`queue-awaiting-turn`、`target-changed`、`host-rejected`、`unsupported-job-kind`、`adapter-restart`。

### delivery.report

```json
{
  "worker": "dsh", "instance": "…", "generation": "…",
  "deliveryId": "dly_…", "attemptId": "att_…",
  "sessionId": "session-B", "messageId": "msg_…",
  "state": "visible",
  "evidence": { "kind": "session-log", "matchedBy": "host-message-id", "hostMessageId": "<uuid>", "seq": 42, "at": 1700000000000 }
}
```

`visible` 只在会话日志确实有同一消息时上报；读不到日志时**不**上报 `visible`，只在 finish 回执里标 `visible=unavailable`。

### message.list（pending 路径）

请求：`{ actor, box:"inbox", pending:true, claim:true, limit }`；`claim:true` 时核心会把作业推到 `claimed` 并返回 `lease/attemptId/leaseExpiresAt`。
适配器读 `messages[]`（或 `items[]`）的 `messageId`、`from`、`text`、`deliveryState`、`deliveryId`、`attemptId`；随后对每条带 `deliveryId+attemptId` 的条目调 `delivery.report(delivered, evidence.kind="inbox-tool")`。`claim:false` 时不上报。

### message.ack

请求：`{ actor, messageId, operationId }`；结果：`{ state: "acknowledged", deliveryId }`（或 `status`）。
