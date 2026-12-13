# 通信核心接口

- **版本**：首轮复核后（2026-12-01），已按 p1 复核收敛：未投正文归属、确认权限、代次/尝试/租约、工具领取互斥、项目层星形/网状。
- **契约依据**：`COMMUNICATION-CONTRACT.md` v0.1 + `COMMUNICATION-INTEGRATION-DECISIONS.md`。
- **实现位置**：`plugins/dsh-domain-bridge/lib/communication/`，独立入口 `bin/comm-service.mjs`。
- **验证**：`node test/communication-core.test.mjs`，覆盖消息闭环和岗位事件查询。

## 0. 启动

```powershell
$env:DSH_COMM_TOKEN = '<实例令牌>'          # 只从环境变量读；不接受命令行明文令牌
node bin/comm-service.mjs --state-dir "<岗位账本目录>"
# 默认监听 127.0.0.1:17890；--port 0 让系统分配；--check 只检查配置与账本
# 默认使用混合拓扑。用 --mesh-projects alpha,beta 指定网状项目
```

- 只接受回环地址（`127.0.0.1` / `localhost` / `::1`）；其他地址启动即失败。
- 数据库默认 `<state-dir>/communication/communication.sqlite`（SQLite WAL）。
- 令牌只放 `Authorization: Bearer <token>`；缺失/错误一律 `401 unauthorized`。
- `GET /health` 不需要令牌，只返回服务名/版本/账本可读性，不含消息正文与路径。

## 1. Actor 信封（每个请求都带）

```json
{
  "actor": {
    "principal": { "type": "session", "id": "session-…" },
    "host": { "id": "dsh", "instance": "dsh-desktop" },
    "authentication": { "method": "host-attested" },
    "generation": "<uuid>",
    "requestId": "req-…"
  }
}
```

- `authentication.method` 首轮只接受 `host-attested`；`unverified` → `403 untrusted-actor`。
- 投递类操作（claim/start/finish/report/reconcile）用 `principal.type = "service"`（适配器自身），
  并另带 body 级 `worker` / `instance` / `generation`。
- DSH 通过 `adapter.acquire` 声明实例代次并维持租约，通过 `adapter.register` 登记该代次管理的会话。普通调用不会改写实例代次。
- **会话操作同样按代次隔离**（send/directory/list/ack/unregister）：调用代次必须等于实例当前代次，
  且该会话必须已在新代次重新登记；否则 `409 generation-mismatch` / `409 stale-session-generation`。
  已被取代的旧代次不能重新登记复活（`409 stale-generation`）。
- 会话操作只认 `principal.id`；请求体里的 `session` / `from` / `caller` / `sender` 一律忽略，
  并在 `warnings` 里回 `identity-argument-ignored`（契约 §6.1 / §15.1-7）。

## 2. 操作总表

| 逻辑操作 | 路径 | 主体 |
|---|---|---|
| `adapter.acquire` | `POST /v1/adapter.acquire` | service（申请或续期） |
| `adapter.release` | `POST /v1/adapter.release` | service（主动释放） |
| `adapter.register` | `POST /v1/adapter.register` | session |
| `adapter.unregister` | `POST /v1/adapter.unregister` | session |
| `message.send` | `POST /v1/message.send` | session |
| `message.directory` | `POST /v1/message.directory` | session |
| `message.list` | `POST /v1/message.list` | session |
| `message.ack` | `POST /v1/message.ack` | session |
| `post-link.list` | `POST /v1/post-link.list` | session（本项目当前主岗） |
| `post-link.set` | `POST /v1/post-link.set` | session（本项目当前主岗） |
| `event.publish` | `POST /v1/event.publish` | session（当前项目岗位） |
| `artifact.register` / `artifact.ready` | `POST /v1/artifact.register` / `/v1/artifact.ready` | session（产物负责岗位现任） |
| `artifact.get` | `POST /v1/artifact.get` | session（本项目岗位） |
| `task.wait` / `task.clear-wait` / `task.get` | `POST /v1/task.wait` / `/v1/task.clear-wait` / `/v1/task.get` | session（任务所属岗位现任或本项目主岗） |
| `task.verify` | `POST /v1/task.verify` | session（本项目主岗） |
| `event.disclose` | `POST /v1/event.disclose` | session（来源项目当前主岗） |
| `event.disclosure.revoke` | `POST /v1/event.disclosure.revoke` | session（来源项目当前主岗） |
| `hook.create` | `POST /v1/hook.create` | session（本项目当前主岗，或为自身主岗设置体系层挂钩） |
| `hook.forward` | `POST /v1/hook.forward` | session（接收项目当前主岗） |
| `hook.revoke` | `POST /v1/hook.revoke` | session（同创建挂钩的管理范围） |
| `request.open` | `POST /v1/request.open` | session（当前普通岗） |
| `request.list` | `POST /v1/request.list` | session（本项目主岗） |
| `request.answer` | `POST /v1/request.answer` | session（本项目主岗） |
| `request.get` | `POST /v1/request.get` | session（原提问会话/实例/代次） |
| `request.cancel` | `POST /v1/request.cancel` | session（原提问会话/实例/代次） |
| `approval.open` | `POST /v1/approval.open` | session（当前普通岗的原生宿主调用） |
| `approval.list` / `approval.decide` | `POST /v1/approval.list` / `/v1/approval.decide` | session（本项目当前主岗） |
| `approval.get` / `approval.consume` | `POST /v1/approval.get` / `/v1/approval.consume` | session（原会话、原实例、原代次及相同 `bindingId`） |
| `delivery.claim` | `POST /v1/delivery.claim` | service（当前代次） |
| `delivery.start` | `POST /v1/delivery.start` | service（当前代次） |
| `delivery.finish` | `POST /v1/delivery.finish` | service（当前代次） |
| `delivery.report` | `POST /v1/delivery.report` | service（当前代次） |
| `delivery.reconcile` | `POST /v1/delivery.reconcile` | service（**新代次**，有界窗口） |

成功：`200` + `{ ok:true, … }`；拒绝：对应 HTTP 码 + `{ ok:false, reason, code, status, message, hint, zeroWrite:true }`。

## 3. 适配器租约和会话登记

`adapter.acquire` 和 `adapter.release` 使用 service actor 的宿主实例名和启动代次。租约默认 30 秒，申请成功返回 `leaseMs`、`expiresAt`，首次接管可带 `adoptJournal:true` 获取该实例已退出的代次。活跃期间另一代次申请返回 `409 instance-already-active`。主动释放或到期后，新代次可接管，已退出的代次不能重新取得租约。新代次接管时开启重启对账窗口，续期和会话登记均保留原窗口。

会话登记保留对尚未启用租约的旧实例的兼容。某个实例启用租约后，会话登记只能来自该实例当前有效租约的代次。

请求（p9 现有形状；`host` 可省，`generation` 取 `actor.generation`）：

```json
{
  "actor": { "principal": { "type": "session", "id": "session-B" }, "host": { "id": "dsh", "instance": "dsh-desktop" },
             "authentication": { "method": "host-attested" }, "generation": "gen-2" },
  "host": { "id": "dsh", "instance": "dsh-desktop", "generation": "gen-2" },
  "session": "session-B",
  "cwd": "<项目目录>"
}
```

结果：

```json
{
  "ok": true,
  "instance": "dsh-desktop",
  "generation": "gen-2",
  "session": "session-B",
  "context": { "postId": "alpha:p2", "project": "alpha", "name": "p2", "layer": "domain",
               "tenure": "tenure-B1", "posts": [ … ] },
  "note": "登记只证明“这个实例代表这个会话”；权限仍由每次写操作时的账本任职判定。"
}
```

- 会话必须先登记，所有会话操作才会被接受（否则 `403 session-not-registered`）。
- 同一会话被另一个**活跃**实例登记时回 `409 session-already-managed`（活跃窗口 30 秒）。
- `generation` 必填。核心保留被接管的代次，用于连续重启后的对账（见 §10）。对账窗口默认 10 分钟。

## 4. message.send

```json
{
  "actor": { "principal": { "type": "session", "id": "session-B" }, "host": { "id": "dsh", "instance": "dsh-desktop" },
             "authentication": { "method": "host-attested" }, "generation": "gen-2" },
  "operationId": "op-…",
  "target": { "type": "post", "id": "alpha:main" },
  "text": "接口 v3 已就绪",
  "intent": "task",
  "delivery": { "policy": "queue", "responseRequired": false },
  "correlationId": null,
  "replyTo": "session-B"
}
```

结果：

```json
{
  "ok": true,
  "operationId": "op-…",
  "replayed": false,
  "messageId": "msg_2c4e135a414eccf6fc41132a",
  "deliveryId": "dly_3b6eeafe69d390b714aa5f05",
  "status": "accepted",
  "scope": { "layer": "project", "project": "alpha" },
  "resolvedTarget": { "type": "post", "postId": "alpha:main", "sessionId": "session-A", "tenure": "tenure-A1" },
  "delivery": { "state": "queued", "policy": "queue", "requestedPolicy": "queue", "downgraded": false, "reason": null },
  "warnings": [],
  "createdAt": "2026-12-01T01:00:00.000Z"
}
```

- `delivery.policy` 缺省 `queue`。后台适配器按目标宿主能力交付，DSH 对在线空闲会话静默注入，Codex 桌面可为普通消息开启一轮。`steer` 必须配 `intent=correct`，否则 `400 steer-requires-correct`。
- 无岗会话只可通过混合拓扑的同岗交接关系投递，其他目标返回 `403 no-post`。
- **项目层拓扑**（架构 0.3 §4.6）：
  - 星形：普通岗指定其他普通岗的岗位或现任会话时，首条消息投给本项目主岗岗位，回执同时返回 `routing:{mode:"via-project-main",viaPostId,intendedTarget}` 和实际的 `resolvedTarget`。主岗空缺时返回 `star-main-unavailable`。直接指定无任职依据的旧会话仍受限制。
  - 网状（`--mesh-projects` 指定）：同一项目内普通岗之间可直接发（岗位地址/会话地址都行）。
  - 混合（`--hybrid-projects` 指定）：两个普通岗获准双向直连后，彼此的现任可使用岗位地址或会话地址直接联系。其他普通岗直连返回 `403 hybrid-link-required`。
  - 混合项目的同岗现任和账本记录的前任可用会话地址双向联系。通道按两端当前归属核对，已有外项目或体系层任职的会话不能使用旧岗关系跨层联系。交接消息以会话身份发出并归入会话历史。
  - 项目主岗/体系主岗不受此限；普通岗 → 本项目主岗始终允许。
- 跨项目：只有项目主岗/体系主岗能用**岗位地址**发其他项目主岗或体系主岗；直接会话地址一律 `403 cross-project-denied`。
- 体系层的岗位投递成功时，`resolvedTarget` 只返回 `type` 和 `postId`，包括对旧回执的幂等回放。投递作业在服务内部仍解析实际接收会话与任期。
- 体系主岗不能直接给其他项目普通岗发消息（Q3 建议默认）。
- 幂等：同 `(principal, operationId, 载荷)` 回放 `replayed:true`；同 op 异载荷 `409 operation-conflict`。
- 星形首跳默认使用 `queue`，调用方显式 `wake` 时保留唤醒策略。`inject`、`steer`、`auto` 等对原收件人的请求保留在 `delivery.requestedPolicy`，主岗为自己的转投重新选择策略。
- 项目主岗在首跳送达后，用普通 `message.send` 并加 `forwardOfMessageId` 发起转投，目标沿用原收件地址。会话地址仍须属于提交时记录的岗位。每条原消息只接受一条有效转投；第二跳重新执行发送确认。投递详情可在首跳查 `forwardedMessageId`，在第二跳查 `forwardOfMessageId`，两跳的回执分别记录。

## 5. message.directory

```json
{
  "ok": true,
  "scope": { "layer": "project", "project": "alpha" },
  "posts": [
    { "type": "post", "postId": "alpha:p3", "project": "alpha", "name": "p3", "layer": "domain",
      "state": "staffed", "owner": { "sessionId": "session-I", "tenure": "tenure-I1" },
      "canMessage": true, "reason": null, "routing": { "mode": "via-project-main", "viaPostId": "alpha:main",
        "intendedTarget": { "type": "post", "id": "alpha:p3", "postId": "alpha:p3" } } }
  ],
  "sessions": [
    { "type": "session", "sessionId": "session-I", "project": "alpha", "postId": "alpha:p3",
      "relationship": "current", "presence": "online", "deliverable": true,
      "canMessage": true, "reason": null, "routing": { "mode": "via-project-main", "viaPostId": "alpha:main",
        "intendedTarget": { "type": "session", "id": "session-I", "postId": "alpha:p3" } } }
  ],
  "count": { "posts": 3, "sessions": 3 }
}
```

- 目录无需传 `scope` 参数，由服务按当前任职返回。普通岗只看本项目岗位和会话；项目主岗还可看其他项目主岗与体系主岗的岗位地址；体系主岗可看体系层岗位地址及自身项目。
- 体系层跨项目列出的岗位仍返回 `state`，`owner` 固定为 `null`，对应任职不进入 `sessions`。同一会话在调用方项目内另有任职时，仍可按该任职列入本项目会话目录。
- `canMessage/reason` 与实际发送裁决同口径。存在 `routing` 表示可提交给主岗路由，实际目标的投递仍由项目主岗决定。
- 混合模式的目录包含调用方可以联系的同岗现任或前任。无岗前任的目录只包含有权联系的同岗现任会话。

### 混合拓扑的岗位直连授权

- `comm_list_post_links` 调用 `post-link.list`，请求 `{ actor, project }`，返回 `{ ok, project, topology, links }`，`links` 项为 `{ postIds, updatedAt }`。
- `comm_set_post_link` 调用 `post-link.set`，请求 `{ actor, project, postIds, enabled, operationId }`。两个岗位必须是本项目的不同普通岗，授权是双向的。
- 授权随岗位现任解析，按岗位对单独生效。撤销后按最新授权判定新消息，已经接受的消息继续按原投递记录处理。
- 可信用户网关可调用 `queryProjectPostLinks(input, grants)` 与 `setProjectPostLink(input, grants)`。读取接受 `projects` 或 `manageProjects`，修改接受 `manageProjects` 并由网关提供可信 `actorId`。
- 内置默认拓扑为 `hybrid`。部署可通过 `--topology star|mesh|hybrid` 设置默认值。`--mesh-projects` 和 `--hybrid-projects` 可为个别项目指定模式，每个项目只能出现在一个列表中。
- DSH 显式配置通信服务后，岗位发消息使用 `comm_send`，让寻址、权限和投递共用同一入口。任职变更引起的内部治理通知沿用宿主交付。
- `presence` 只有“最近 120 秒内登记过”才报 `online`，否则 `unknown`——核心不猜宿主在线状态。

## 6. delivery.claim

```json
{
  "actor": { "principal": { "type": "service", "id": "dsh-adapter:dsh-desktop" }, "host": { "id": "dsh", "instance": "dsh-desktop" },
             "authentication": { "method": "host-attested" }, "generation": "gen-2" },
  "worker": "dsh",
  "instance": "dsh-desktop",
  "generation": "gen-2",
  "session": "session-I",
  "policies": ["queue", "wake", "inject", "steer", "auto"]
}
```

结果（没有作业时 `{ "ok": true, "job": null }`）：

```json
{
  "ok": true,
  "job": {
    "deliveryId": "dly_…", "jobId": "dly_…", "messageId": "msg_…", "attemptId": "att_…",
    "lease": "8f0c…", "kind": "message", "policy": "queue", "requestedPolicy": "queue", "intent": "task",
    "sender": { "sessionId": "session-B", "postId": "alpha:p2" },
    "target": { "type": "post", "id": "alpha:main", "postId": "alpha:main", "sessionId": "session-A" },
    "targetSessionId": "session-A", "targetPostId": "alpha:main",
    "context": { "postId": "alpha:main", "tenure": "tenure-A1" },
    "scope": { "layer": "project", "project": "alpha" },
    "state": "claimed", "attempts": 1, "createdAt": "2026-12-01T01:00:00.000Z"
  }
}
```

- **领取必须匹配解析后的目标会话**：`session` 与岗位代理解析结果不一致时永远领不到。
- **必须来自当前注册代次**（`actor.generation`/body `generation` 与实例登记一致），否则 `409 generation-mismatch`；
  `worker` 必须等于实例登记值，否则 `403 worker-mismatch`。
- 岗位地址作业在 claim 时重新解析现任；换任后旧任领不到，新任领到时 `targetSessionId/context.tenure` 已是新任。
- 空岗/终结岗位的作业在 claim 时判 `failed`，不投递。
- 任职通知（`kind:"notice"`）与消息共用队列，优先领取。`sender.sessionId` 为 null，正文由系统生成。
- 同类作业按创建顺序领取。退避回队的作业按下一次可领取时间排队，租约到期回收的作业保留原顺序。
- 普通消息的后台领取只返回元数据，且跳过已暂停的消息。租约默认 30 秒；后台 `claimed` 超时原地回队；`submitting` 或旧版已交付正文的工具 `claimed` 超时转 `uncertain`。

## 7. delivery.start

请求：claim 结果里的 `deliveryId` + `lease`（`worker/instance/generation` 同 claim）。

结果：`{ "ok": true, "job": { …与 claim 同形，state:"submitting", lease, attemptId } }`。

- 普通消息在这次事务提交后才返回 `job.text`；适配器验证 `start` 返回的会话、尝试与正文后，才允许请求唤醒或交给宿主。停在核心的消息返回 `409 delivery-paused`。

- 领取后、开始前换任：核心不投给离任者，回 `{ ok:true, job:{ targetSessionId:"<新任>", … }, targetChanged:true }`；
  适配器照常 `finish(queued)` 放回队列。
- 作业的领取代次与当前代次不一致 → `409 generation-mismatch`（旧代次作业只能走 `delivery.reconcile`）。
- `lease` 不匹配/过期 → `409 lease-mismatch|lease-expired`；目标已空岗/终结 → `409 post-vacant|post-terminated`。

## 8. delivery.finish

```json
{
  "actor": { "principal": { "type": "service", "id": "dsh-adapter:dsh-desktop" }, … },
  "worker": "dsh", "instance": "dsh-desktop", "generation": "gen-2",
  "deliveryId": "dly_…", "lease": "8f0c…",
  "state": "delivered",
  "evidence": { "kind": "host-call", "mode": "followup", "hostMessageId": "…", "runningEvidence": "…" }
}
```

结果：`{ "ok": true, "job": { …state:"delivered" } }`。

- 允许的 `state`：`queued` | `delivered` | `visible` | `failed` | `uncertain`。
- 合法转移：`claimed→queued|failed`；`submitting→delivered|visible|failed|uncertain`；
  `uncertain→delivered|visible|failed`；`delivered→visible`。
- `acknowledged` 由实际接收会话通过 `message.ack` 写入。`delivery.finish` 和 `delivery.report` 传入该值返回 `400 invalid-delivery-state`。
- 同状态重复提交幂等；非法转移 `409 invalid-delivery-transition`。
- 后台交付新增 `delivered` 状态时，需要 `host-call`、宿主投递模式和本次尝试确定的 `hostMessageId`。证据不匹配返回 `400 invalid-delivery-evidence`。
- **工具交付的兜底**：`submitting` 且 `claim_source=tool` 时，可凭同一会话、尝试、有效租约和 `inbox-tool` 证据用 `finish(delivered)` 收口。仍兼容该旧版工具尝试处于 `claimed` 时的收口。
- **未提交正文的唤醒失败**：普通消息使用 `wake` 或 `auto` 时，明确未调用正文投递的后台尝试可在有效租约内携带 `wake-not-submitted`、同一会话和尝试回队。宿主正文调用结果不明时遵循 `uncertain`。
  请求同时带上 `attemptId`、`sessionId` 与 `evidence.kind="inbox-tool"`。后台领取的作业先走 start。
- 检查：实例、worker、**当前代次**、领取代次（`row.generation` 必须等于当前代次）、租约。
  换新代次后不能直接 finish 旧代次的作业——那属于重启对账。

## 9. delivery.report（租约结束后）

```json
{
  "actor": { "principal": { "type": "service", "id": "dsh-adapter:dsh-desktop" }, … },
  "worker": "dsh", "instance": "dsh-desktop", "generation": "gen-2",
  "deliveryId": "dly_…", "attemptId": "att_…",
  "sessionId": "session-I", "messageId": "msg_…",
  "state": "visible",
  "evidence": { "kind": "session-log", "matchedBy": "host-message-id", "hostMessageId": "…", "seq": 42, "at": 1700000000000 }
}
```

结果：`{ "ok": true, "job": { …state:"visible" } }`。

- 必须同时满足：**当前代次**、**同一实例**、**同一投递**、**同一 attemptId**、**实际接收会话**。
- `attemptId` 必须等于该作业当前尝试（领取/工具领取返回的值）；不一致 `409 attempt-mismatch`。
- `sessionId` 必须是该投递的实际接收会话；换任后不能凭“当前任职”替别人补报（`403 session-mismatch`）。
- 宿主接受投递后，作业可能先停在 `delivered`。当目标会话的 `user/message` 同时匹配宿主消息 ID 和插件来源，适配器携带 `session-log`、本次尝试的 `hostMessageId` 和可取得的日志 `seq`，补报 `visible`。消息、事件通知和原生请求的正文标记用于展示。
- 旧代次的补证不走这里，走 `delivery.reconcile`。
- 工具交付在租约有效时允许 `submitting → delivered`，须提供 `evidence.kind="inbox-tool"`。旧版已经释放正文的工具 `claimed` 尝试也可凭同一证据收口。

## 10. delivery.reconcile（显式重启对账）

**用途**：适配器重启声明新代次后，在有限窗口内收口**上一代次**留下的作业；
与普通 report 分开，旧实例/旧代次不能靠它长期补报。

请求：

```json
{
  "actor": { "principal": { "type": "service", "id": "dsh-adapter:dsh-desktop" }, … },
  "worker": "dsh", "instance": "dsh-desktop", "generation": "gen-2",
  "deliveries": [
    { "deliveryId": "dly_…", "attemptId": "att_…", "sessionId": "session-I",
      "action": "release" },
    { "deliveryId": "dly_…", "attemptId": "att_…", "sessionId": "session-I",
      "action": "visible", "evidence": { "kind": "session-log", "matchedBy": "host-message-id", "hostMessageId": "…", "seq": 42 } }
  ]
}
```

结果（逐条，整体不因单条失败而回滚）：

```json
{
  "ok": true,
  "instance": "dsh-desktop",
  "generation": "gen-2",
  "window": { "openedAt": "…", "expiresAt": "…" },
  "results": [
    { "deliveryId": "dly_…", "ok": true, "state": "queued" },
    { "deliveryId": "dly_…", "ok": false, "reason": "attempt-mismatch", "status": 409 }
  ]
}
```

- 授权：当前注册代次 + 同实例 + 窗口未过期 + 作业属于**该实例已被取代的代次**
  （`retired`，含连续多次重启）+ attemptId/会话吻合。
- `release` 只允许未释放正文的后台 `claimed`；回 `queued` 后新代次可立即领取。
- `delivered|visible|failed|uncertain` 按证据向前收敛；不能 `acknowledged`。
- 作业属于**当前代次** → `not-restart-attempt`；窗口过期（默认 10 分钟）→ `reconcile-window-expired`。
- 适配器 boot 流程建议：`register(新代次)` → 对本地日志里“claimed 未 start”的条目 `reconcile(release)`；
  “submitting”的条目先查宿主日志，查到就 `reconcile(visible)`，查不到保持本地 uncertain（不重投）。

## 11. message.list

请求：`{ actor, box: "inbox"|"history", pending?: false, claim?: false, limit?: 20, before?: nextCursor }`。

- `inbox`：发给本会话的消息 + 发给**本会话当前持有的岗位**的消息 + **实际投递到本会话**的消息
  （发送时目标是旧任、实际投给新任、之后新任离岗，仍能在自己的 inbox 看到）。
- `history`：发给本会话当前岗位的消息（含前任任期）+ 本会话自己发出的消息 +
  **前任以该岗位身份发出的非私聊消息**（会话地址私聊不进岗位历史）。
- 查询顺序：先按“发送快照 ∪ 实际投递记录 ∪ 岗位身份”选入，再按任职授权过滤，最后分页；
  被过滤掉的条目不占分页名额。
- 历史响应返回 `nextCursor`，同一收件箱继续查询时传为 `before`。待领取模式仍按待办队列读取。
- 会话地址私聊不进入岗位历史；但实际接收者可继续在自己的 `inbox` 看到。
- **未投递的岗位消息只向现任提供收件元数据**。收件箱和历史在投递回执到达前返回 `text:null`、`bodyAvailable:false`。原始发件会话仍可查自己写过的正文。
- 无岗/离岗会话可查自己的会话记录，但岗位历史为空。
- `pending:true`：查询尚可手工领取的消息，跳过已暂停的消息，按岗位地址解析现任。

### 工具领取互斥（新增）

```json
{ "actor": { "principal": { "type": "session", "id": "session-I" }, … },
  "box": "inbox", "pending": true, "claim": true, "limit": 20 }
```

- `claim:true`：在同一事务中进入 `submitting` 并授权返回正文，同时返回 `lease` / `attemptId` / `leaseExpiresAt`。后台不能再领到同一条。工具给会话返回正文前必须用 `report(delivered, evidence.kind="inbox-tool")` 或同租约 `finish(delivered)` 确认成功。回执未能确认时，超时转 `uncertain` 且不自动重投。
- `claim:false`（缺省）是元数据预览，`text:null`、`bodyAvailable:false`，不占租约。两条领取路径在核心事务内与暂停操作互斥。

单条形状（claim:true 时）：

```json
{
  "messageId": "msg_…", "deliveryId": "dly_…",
  "from": { "sessionId": "session-B", "postId": "alpha:p2" },
  "to": { "type": "post", "id": "alpha:main", "sessionId": "session-A" },
  "text": "…", "intent": "task", "policy": "queue",
  "state": "accepted", "deliveryState": "submitting", "pending": true, "claimed": true, "bodyAvailable": true,
  "lease": "…", "attemptId": "att_…", "leaseExpiresAt": "…",
  "scope": { "layer": "project", "project": "alpha" },
  "createdAt": "2026-12-01T01:00:00.000Z"
}
```

### 用户端消息流和投递接口

`createCommunicationServer({ service, token, authorizeUser })` 支持以下回环 HTTP 路由。`authorizeUser(request)` 由可信后端设置，验证身份后返回 `grants`，未认证返回 `null`。缺省不开放这些路由，普通 Agent `/v1` 继续使用独立的适配器令牌。

| HTTP 接口 | 参数或返回 |
|---|---|
| `GET /api/v1/messages` | 指定 `layer=project&project=…` 查单项目、`layer=system` 查体系层，或 `layer=workspace` 查授权范围内的整个体系。返回 `{ ok, scope, messages, totals, nextCursor }`。支持下述分页和筛选。 |
| `GET /api/v1/messages/{id}` | 返回 `{ ok, message }`。详情含正文、回复与关联 ID、请求的投递方式和适用的转投信息。 |
| `GET /api/v1/messages/{id}/delivery` | 返回当前投递状态、控制能力和时间线。 |
| `POST /api/v1/messages/{id}/pause` 或 `/resume` | JSON `{ expectedRevision, operationId, reason? }`，返回操作回执和最新 `control`。 |
| `POST /api/v1/messages/{id}/edit` | JSON `{ expectedRevision, operationId, reason?, text }`。仅允许修改仍暂停在内核、未向宿主提交的正式消息。沿用消息 ID，版本加一，仍保持暂停。 |
| `POST /api/v1/messages/{id}/cancel` | JSON `{ expectedRevision, operationId, reason? }`。内核仍能拦截时取消并移出工作台消息流，保留原 ID 和审计。 |
| `POST /api/v1/messages/{id}/archive` | JSON `{ expectedRevision, operationId, reason? }`。仅从工作台消息流归档已交宿主或已结束的记录，保留详情、回执和已收到的内容。 |
| `GET /api/v1/messages/{id}/draft` | 读取待确认草稿及审核能力。原有已处理草稿也可按授权查到状态。 |
| `POST /api/v1/messages/{id}/draft` | JSON `{ expectedRevision, text }`，仅编辑待确认草稿正文。 |
| `POST /api/v1/messages/{id}/confirm-send` 或 `/reject-send` | JSON `{ expectedRevision }`，确认或拒发。确认回执带同 ID 正式消息的 `receipt`。 |
| `GET` 或 `POST /api/v1/messages/send-confirmation` | 读取时以查询参数传 `{level, project?, sessionId?}`。写入时以 JSON 增加 `mode`，可传 `automatic`、`confirm` 或 `null`。响应含配置覆盖、生效值和来源。 |

- 服务端从认证回调取得的授权与请求参数分开，客户端声明的身份和授权不参与判权。`workspace` 必须有显式工作区授权，结果仍限于有权读取的项目和体系层，跨项目体系层消息只出现一次。
- `limit` 默认 20、最大 100。`before` 原样传上一页的不透明 `nextCursor`。新游标绑定范围、筛选和可读项目，切换任何筛选后从第一页查询。早期纯消息 ID 游标仍按范围兼容。
- 支持按 `fromPostId`、`fromSessionId`、`toPostId`、`toSessionId`、`state`、`deliveryState`、`intent` 精确筛选。`postId` / `sessionId` 匹配任一端，`receipt=confirmed|unconfirmed` 匹配正式消息的明确接收确认状态。
- `includeDrafts=true` 将待确认草稿并入列表，也可用 `state=pending-confirmation` 只查待审。默认列表仍只显示正式消息。`totals` 总是返回当前授权范围的 `{messages, pendingDrafts, total}`，不随分页和筛选变化。确认后同一 ID 由 `kind:draft` 改为 `kind:message`，`cardAt` 保持不变，列表按其倒序排列，同一时间按消息 ID 排序。`createdAt` 是当前记录建立的时间，受确认的正式消息以实际入队为准。拒绝后草稿退出列表，审计记录可按 ID 查询。
- 卡片行提供收发地址、状态、`summary`（前 160 个字符）、意图、投递策略、`control`。草稿额外提供 `review`（`revision`、`canEdit`、`canConfirm`、`canReject`）；草稿没有投递暂停权限。前端按 `messageId` 更新同一张卡片。
- 项目读取需要对应的 `projects` 或 `manageProjects`，体系读取需要 `system` 或 `manageSystem`。无权查询流返回 `403 message-scope-denied`；越权读详情与不存在同为 `404 message-not-found`。暂停与恢复需要对应的管理权限和可信 `actorId`，有身份但无对应管理权限时也返回 `404 message-not-found`。
- 正式消息的 `control` 提供 `canEdit`、`canCancel`、`canArchive` 和 `archived`。修改、取消和归档沿用投递控制版本与操作号。版本变化或超过操作边界返回 `409`，响应附当前 `details`。取消与归档后，列表及计数移除该条记录，已授权的详情链接仍可追溯。

#### DSH 工作台接入

- 页面使用同源相对路径 `/api/dsh-domain-bridge/communication/v1/messages`。详情、时间线、暂停和恢复沿用上表的后缀、方法与参数。路由要求 DSH `connection.admit` 验证工作区所有者，写入同时检查请求来源和 JSON Content-Type。
- 独立服务以 `--user-gateway-token-env DSH_COMM_USER_GATEWAY_TOKEN` 启用此接入，也可用 `DSH_COMM_USER_GATEWAY_TOKEN_ENV` 指定变量名。DSH 部署配置在 `communication.endpoint` 之外设置 `communication.userGatewayTokenEnv` 为该变量名。两端从各自后端进程环境读取同一独立令牌，页面沿用 DSH 会话凭据。
- 网关令牌与 Agent 适配器令牌须不同。核心从账本推导本机工作区所有者可管理的项目，同时授予体系层、全局发送确认配置和整个体系消息流的访问权限。暂停、恢复与草稿处理以 `human:local` 记审计。页面提交的身份或授权字段不参与判权。
- DSH 未开启接线时不会注册这些路由。认证未通过返回 `401` 或 `403`，核心不可达或拒绝后端凭据返回 `502 communication-gateway-unavailable`。

#### 事件与通信内核运行状态

用户网关同时提供原生提问待办。`GET /api/v1/requests?project=…&limit=…` 返回本项目可处理的提问、`hasMore` 与截止时间。`GET /api/v1/requests/{requestId}` 返回其状态与 `canAnswer`。`POST /api/v1/requests/{requestId}/answer` 接受 `{ operationId, answer: { answers: [...] } }`，与项目主岗工具共享同一决策事务，以第一份有效答复为准。仅项目管理者可使用这些接口，超期或来源代次已变更的提问不能补答。`answered` 表示核心记录了答案，宿主仍需完成原调用回填。此接口的请求类型为 `question`。

以下为独立服务路径。DSH 工作台将 `/api/v1` 换成 `/api/dsh-domain-bridge/communication/v1`，沿用宿主所有者认证。

| 路径 | 返回 |
|---|---|
| `GET /api/v1/events?category=post\|work&layer=project&project=…&date=YYYY-MM-DD` | 按本机自然日查询岗位或工作事件。支持 `layer=system`、有工作区授权的 `layer=workspace`，以及 `limit`、`before`、`eventType`、`postId`、`dispatched=true\|false`。 |
| `GET /api/v1/events/{eventId}?layer=…` | 有权访问的工作事件或体系披露详情。项目层同时传 `project`。响应的 `control` 提供 `canArchive`、`archived`、`archivedAt`。 |
| `POST /api/v1/events/{eventId}/archive?layer=…` | JSON `{ operationId, confirmed: true }`。需要该范围的管理权限，通过二次确认后从工作台列表和计数移除该工作事件或体系披露。保留原始记录、正在投递或已投递的通知、关联消息及授权追溯。 |
| `GET /api/v1/events/{eventId}/relations?layer=…` | 工作事件实际存在的关联，包括来源消息与任务。 |
| `GET /api/v1/events/{eventId}/notifications?layer=…` | 工作事件已产生的通知记录，支持 `limit` 和 `before`。 |
| `GET /api/v1/post-hooks?postId=…` | 当前岗位可见的生效挂钩关系。按岗位所属范围授权，无权或岗位不存在时返回 404。 |
| `GET /api/v1/runtime` | 工作区所有者可查独立内核的 PID、启动时间、账本状态及存储记录计数。 |

- 工作区事件流只合并调用者原本可读的项目与体系层。工作事件原件可读时只展示原件；只有体系披露可读时按原授权字段返回披露。列表保留每条 `event.scope`，详情需使用该条实际范围。历史列表按日期分页。
- 两类事件返回 `totals.dateTotal`（该日当前授权范围内的记录总量，不随筛选和页码变化），工作事件另返回跨日期的 `totals.total`。工作事件的每条记录附有 `notificationSummary.hookPostIds` 与 `notificationSummary.dispatched`，整页一次读取。`postId` 可匹配工作事件产生岗位或该事件在同一范围内的通知目标。
- 通知详情返回实际通知作业，不把 `ntf_…` 转换为普通消息。`GET /health` 是独立内核的回环存活探针。

- 岗位挂钩关系包含 `hookId`、`direction`（`in/out`）、`kind`（`project/system/forwarded`）、`from`、`to`、`eventTypes` 与 `disclosureId`。项目级订阅以项目范围作为来向，岗位发布匹配事件时才触发推送。体系订阅以体系范围作为来向。二次挂钩以接收项目主岗作为推送方。
- 挂钩是规则，实际投递以通知接口的作业和证据为准。消息列表、详情及投递回执的 `received` 表示已有可见、工具领取或明确确认的证据。单有宿主接受回执时仍为 `false`。

#### 路由拓扑与增量活动

这两个接口沿用同一套 DSH 所有者网关和独立服务鉴权。

| 路径 | 参数与行为 |
|---|---|
| `GET /api/v1/settings/topology` | 查 `level=global` 或 `level=project&project=…`。返回 `globalDefault`、`projectOverride`、`configuredMode`、`effectiveMode`、`inheritedFrom`、`allowedModes`、`canEdit`、`revision`。 |
| `POST /api/v1/settings/topology` | JSON `{ level, project?, mode, expectedRevision }`。`mode` 可为 `star`、`mesh`、`hybrid` 或 `null`。写入需匹配 `revision`，否则返回 `409 topology-revision-conflict` 和当前设置。 |
| `GET /api/v1/settings/event-delivery?project=…` | 返回项目新建挂钩的默认策略、可选值、管理权限和更新时间。 |
| `POST /api/v1/settings/event-delivery` | JSON `{ project, policy }`，`policy` 可为 `inject` 或 `wake`。设置只影响之后新建且未显式指定策略的项目挂钩。 |
| `GET /api/v1/settings/post-links?project=…` | 返回授权项目的岗位直连及管理权限。 |
| `POST /api/v1/settings/post-links` | JSON `{ project, operationId, postIds, enabled }`，设置两个同项目普通岗位间的双向直连。混合拓扑使用此授权。 |
| `GET /api/v1/activity` | 接受 `layer=project&project=…`、`layer=system` 或 `layer=workspace`，另可传 `after`、`limit`。缺省 `after` 建立基线，返回空 `entries` 和当前 `cursor`。后续传 `after=cursor`，按提交顺序获得变更。 |

- 运行期拓扑持久化于通信库。部署启动参数仍是初值：首次读取会识别项目级启动覆盖。项目写 `null` 后明确继承当前全局设置；全局写 `null` 后回到部署默认值。拓扑切换用于新发送与确认时的重新授权，已进入投递队列的消息保持先前路由。进入星形后，未交付的普通事件挂钩通知仍受星形规则约束。
- `activity` 的游标绑定数据库与授权范围。历史和首屏可以独立读取，游标建立后重新读取快照以覆盖初始化期间的变更。历史加载和基线不触发动画。后续按 `entry.version` 去重，`hasMore` 为真时继续取。遇到 `409 activity-cursor-reset` 时重新建立基线并刷新快照。
- `hook.changed` 仅在挂钩创建或撤销落库后发出，带挂钩标识和状态。它用于重新读取关系，不表示通知已经投递。
- `message.changed` 和 `event.changed` 用于刷新对象，其中待审草稿和单纯登记事件不会产生动画信号。`message.delivery` 和 `event.delivery` 带 `deliveryId`、`state`、`evidenceKind`、`actualDeliveryMethod`、`path` 和 `signals`。`dispatch` 表示已有宿主接受或更强证据；`receive` 表示已有会话可见、工具领取或明确确认。每次投递只产生一次对应阶段的信号，明确确认可更新状态。关联字段使用原始 `messageId` 或 `eventId` + `notificationId`。
- `path` 保留本次实际发送岗位、目标岗位、目标地址类型和已知的主岗转投关系。没有记录的端点返回空，不推断跨项目披露的来源岗位。仅管理者在收到会话接收证据后可见 `receiverSessionId`。活动数据不携带消息、事件正文和底层宿主回执。当前增量包含工作事件与通知，岗位生命周期历史仍从事件查询读取。

### 消息投递状态与时间线

0.4 设计的 `GET /api/v1/messages/{id}/delivery` 可由用户网关调用以下服务方法实现。网关负责验证用户身份，并根据身份构造第二个参数。

```js
service.queryMessageDelivery({ messageId: 'msg_…' }, { projects: ['alpha'] })
service.queryMessageDelivery({ messageId: 'msg_…' }, { system: true })
```

- 按消息记录的原始范围鉴权。项目层需要对应的 `grants.projects`，体系层需要 `grants.system === true`。越权与不存在统一返回 `404 message-not-found`。
- 返回 `{ ok, messageId, scope, state, deliveryId, deliveryState, updatedAt, control, historyComplete, timeline }`。`state` 是消息状态，`deliveryState` 是投递作业当前状态，`control` 单独表示可否暂停及恢复（第 23 节）。
- `actualDeliveryMethod` 有可信证据时返回 `followup`、`inject`、`steer` 或 `inbox-tool`，未记录则为 `null`。该字段与配置的 `policy` 独立，明确确认后仍保留已记录的方法。`receiverSessionId` 仅向有管理权限的已认证用户提供，且须有会话可见、明确确认或工具实际领取证据。
- `timeline` 按确认记录写入顺序返回，每项为 `{ state, recordedAt, source, evidenceKind }`。时间线包含 `accepted`、已记录的送达/可见/确认，以及 `failed` 或 `uncertain`。领取与开始提交通过作业当前状态呈现。两次回执时间相同按写入先后排列。一次回执可直接确认 `visible` 等较高档，时间线只显示实际写入的档位。
- `source` 为 `send`、`finish`、`report`、`reconcile`、`expire`、`claim`、`list` 或 `ack`，对应核心的写入路径。`evidenceKind` 为允许展示的证据类型或 `null`。响应只含状态与经过筛选的证据类型。
- 旧消息返回现有状态和建档时间，升级后继续追加新回执。旧记录标记 `historyComplete: false`，表示升级前的投递步骤无法从时间线恢复。
- 本方法供受信任的用户网关使用，也由上表可选的 HTTP 路由调用。适配器 `/v1` 不提供这个操作。

## 12. message.ack

请求：`{ actor, messageId: "msg_…", operationId: "ack-…" }`。

结果：`{ "ok": true, "messageId": "msg_…", "deliveryId": "dly_…", "state": "acknowledged", "status": "acknowledged", "replayed": false }`。

- 当前协议要求真实接收者在 `delivered/visible/acknowledged` 后确认。后台领取、`submitting` 和 `uncertain` 均不能确认。为兼容旧库，已在旧协议释放正文且租约仍有效的工具 `claimed` 也可确认。
- 其他会话回 `404 message-not-found`（不泄露存在性）。
- 同 `operationId` 重试回放；`acknowledged` 是最高证据档，之后不再改状态。

## 13. 换任与重启语义（核心侧）

| 场景 | 行为 |
|---|---|
| 岗位消息已 accepted、尚未 claim | claim 时解析新负责人；旧任领不到；**旧任看不到未投正文** |
| 已 claim、未 start | start 发现换人 → 返回新 `targetSessionId` 且 `targetChanged:true`，适配器 `finish(queued)` |
| 已 start（submitting） | 不追回、不改目标；失败/超时转 `uncertain`，不自动重发 |
| 已 delivered/visible/acknowledged | 冻结在实际接收会话；不向新任重发；该会话可确认 |
| 新任读历史 | 岗位地址消息（含前任任期）可读；旧任私聊不可读 |
| 任职通知 | 首次启动只建游标（不群发历史）；之后按 `history` 增量生成 `left`/`joined` |
| 核心重启 | `queued` 保留；`claimed` 超时回 `queued`；`submitting` 超时转 `uncertain` |
| 适配器重启 | 新代次取得实例租约并接管本地日志 → 旧代次作业走 `delivery.reconcile` → 逐个重新登记会话并领取新作业 |
| 账本不可读 | 所有写操作 `503 ledger-unreadable`；已有记录保留；`/health` 报 `ledger:"unreadable"` |

## 14. 错误码（首轮）

| reason | HTTP | 含义 |
|---|---|---|
| `unauthorized` | 401 | 缺少/错误实例令牌 |
| `missing-principal` / `invalid-principal` / `untrusted-actor` | 401/401/403 | Actor 信封不可信 |
| `host-not-allowed` | 403 | 宿主 id 不在允许列表 |
| `session-not-registered` / `session-instance-mismatch` | 403 | 会话未登记或登记在别的实例 |
| `no-post` | 403 | 无岗会话主动发送/查看目录 |
| `cross-project-denied` | 403 | 跨项目越界（含直接会话地址） |
| `layer-denied` | 403 | 普通岗触碰体系层 |
| `star-main-unavailable` | 409 | 星形转投请求需要有本项目主岗现任接收 |
| `star-session-denied` | 403 | 星形下直接寻址旧会话，或违反体系层的会话地址限制 |
| `invalid-forward-message-id` | 400 | 转投未提供有效原消息 ID |
| `forward-requires-project-main` / `routed-message-not-found` | 403/404 | 当前会话无权转投，或本项目主岗尚未收到对应请求 |
| `forward-target-changed` / `routed-message-already-forwarded` | 409 | 原目标不匹配，或同一原消息已有转投 |
| `session-not-deliverable` | 404 | 会话没有可判定的项目归属 |
| `post-not-found` / `post-terminated` / `post-vacant` | 404/403/409 | 岗位不可投 |
| `invalid-address` / `invalid-value` / `invalid-intent` / `invalid-policy` | 400 | 请求字段不合法 |
| `empty-text` / `text-too-long` / `steer-requires-correct` | 400 | 正文/策略不合法 |
| `operation-conflict` | 409 | 同 operationId 不同载荷 |
| `lease-mismatch` / `lease-expired` | 409 | 租约不可用 |
| `generation-mismatch` / `worker-mismatch` | 409/403 | 代次或 worker 与实例登记不符 |
| `generation-missing` | 400 | register 未带代次 |
| `stale-generation` / `stale-session-generation` | 409 | 旧代次不能复活；会话未在新代次重新登记 |
| `attempt-mismatch` / `session-mismatch` / `instance-mismatch` | 409/403/403 | 上报与投递/尝试/实例不符 |
| `invalid-delivery-state` / `invalid-delivery-transition` | 400/409 | 投递状态机拒绝 |
| `delivery-not-found` / `message-not-found` | 404 | 作业/消息不存在或不属于你 |
| `not-restart-attempt` | 409 | 当前代次的作业不能走重启对账 |
| `reconcile-window-expired` | 403 | 重启对账窗口已过期 |
| `invalid-action` | 400 | 对账动作不认识 |
| `hook-requires-project-main` | 403 | 只有本项目当前主岗能创建/撤销挂钩 |
| `star-event-hooks-disabled` | 409 | 星形项目的工作事件集中投给主岗，项目内挂钩不能创建或开始投递 |
| `invalid-hook-target` / `post-not-found` / `post-terminated` / `layer-denied` | 400/404/409/403 | 挂钩目标岗位不合法 |
| `invalid-hook-event-types` / `invalid-grant-content` / `invalid-hook-policy` | 400 | 挂钩类型、授权内容或策略不合法 |
| `unsupported-hook-filter` / `unsupported-grant-field` | 400 | 传了本轮未实现的筛选或授权字段 |
| `invalid-request-field` / `invalid-request-questions` / `invalid-request-question` / `invalid-answer` | 400/403 | 原生提问输入不合法或自报权限字段 |
| `request-project-required` / `request-requires-project-main` | 403 | 发起需唯一普通岗；处理需本项目主岗 |
| `request-not-found` / `request-not-pending` / `request-already-answered` / `request-cancelled` / `request-expired` / `request-source-stale` / `request-closed` / `project-main-missing` | 404/409 | 原生提问不可读/不可答/已关闭 |
| `hook-not-found` / `hook-revoked` | 404/409 | 挂钩不存在或已撤销 |
| `ledger-unreadable` | 503 | 账本损坏/版本过新，fail-closed |
| `database-busy` | 503 | SQLite 写锁暂不可用，原操作可用同一操作号重试 |
| `invalid-operation-path` / `invalid-message-cursor` | 400 | 操作路径编码无效或会话历史游标超出当前范围 |
| `message-draft-route-changed` | 409 | 草稿路径已变化，需重新发送 |
| `invalid-work-event-type` / `invalid-source-message-id` / `invalid-task-policy` / `invalid-task-requirements` | 400 | 工作事件或任务依赖字段不合法 |
| `work-event-project-required` / `task-post-forbidden` / `artifact-producer-required` / `task-verifier-required` / `request-self-review-forbidden` | 403 | 缺少有效岗位身份或对应职责 |
| `source-message-not-found` / `artifact-not-found` / `producer-task-not-found` / `task-not-found` / `task-wait-not-found` | 404 | 对应消息、产物、任务或等待不存在或不可访问 |
| `artifact-version-conflict` / `artifact-producer-unavailable` / `task-wait-active` / `task-already-completed` / `task-completion-changed` / `task-self-dependency` / `task-dependency-cycle` | 409 | 当前产物或任务状态不允许该变更 |
| `unknown-operation` | 404 | 逻辑操作名不认识 |

拒绝一律 `zeroWrite:true`（事务回滚，无消息、无作业）。

## 15. 岗位事件查询

未来的用户端网关在完成身份验证后调用 `service.queryPostEvents(query, grants)`。第二个参数由可信后端提供，与页面传入的查询条件分开。Agent 的 `/v1` 操作表不包含这个入口。

```js
service.queryPostEvents(
  { date: '2026-12-01', scope: { layer: 'project', project: 'alpha' }, limit: 20 },
  { projects: ['alpha'], system: false },
)
```

- `scope` 一次选一个事件流。项目流需要 `grants.projects` 或 `grants.manageProjects` 中有对应项目，体系流使用 `{ layer: 'system' }` 且要求 `grants.system` 或 `grants.manageSystem` 为 `true`。缺少对应授权时返回 `event-scope-denied`。
- `date` 按岗位内核分日志所用的宿主本地日期解释。查询按日志追加顺序从新到旧返回，`limit` 缺省为 20，上限为 100。
- 结果为 `{ ok, date, scope, events, nextCursor }`。翻页时把 `nextCursor` 传给 `before`。游标只对同一日期和范围有效，读到页末时 `nextCursor` 为 `null`。
- 事件包含稳定 `eventId`、信封版本、类型、发生与记录时间、范围、来源、操作号和结构化载荷。读取内核已经记录的开岗、认领、换任、离岗、终结事件。能从历史确认时，认领和换任会带当时的任期标识。游标和事件 ID 可跨服务重启使用。
- 查询沿用内核岗位事件日志，账本提供岗位所属层级和项目。账本或日志无法读取时返回错误。查询不启用投递，不改变消息或会话登记状态。

## 16. 工作事件发布与查询

DSH 工具 `comm_publish_work_event` 调用 `POST /v1/event.publish`。请求沿用 Actor 信封，另外提交以下字段。

```json
{
  "eventType": "task.progressed",
  "taskId": "task-42",
  "summary": "接口已实现，正在联调。",
  "operationId": "op-task-42-progress-1"
}
```

- 可发布 `task.started`、`task.progressed`、`task.blocked`、`task.completed`。这些都记录为 Agent 声明（`authority: "declared"`）。产物就绪、任务验收和岗位事件有各自的权威来源。
- `taskId` 是调用方已有的任务或工作标识，上限 200 字符。`summary` 上限 4000 字符。HTTP 调用须提供 `operationId`。DSH 工具可代为生成，重试沿用回执中的值。
- 核心要求当前代次已登记的会话，且可唯一确定它当前担任的项目岗位。项目、岗位、任期和记录时间由服务填写。会话离岗后不能继续以该岗位发布。
- 可选 `sourceMessageId`，填写投给当前会话和本岗本次任期的项目层岗位地址消息的 `msg_…`。服务核验接收会话、目标岗位、任期及项目，并要求投递状态至少为宿主接受（`delivered`）。待确认、仍在排队的消息、会话私聊、跨层消息及投给前一任期的消息无法用于新关联。指定时，原工作事件的 `source.messageId` 和回执的 `sourceMessageId` 返回该 ID。
- 同一会话在同一任期重试同一 `operationId` 和内容，返回原 `eventId`，`replayed` 为 `true`。同一个键的内容或任期变化返回 `operation-conflict`。事件与幂等记录在同一事务落库。
- 发布回执为 `{ ok, operationId, replayed, eventId, eventType, scope, authority, recordedAt, notifications }`。
  `notifications` 是同一事务生成的待投通知总数，包含显式挂钩和可适用的项目主岗汇总。记录事件本身不创建消息。
- 工作台 `GET /api/v1/events?category=work` 调用 `service.queryWorkEventFeed(query, grants)`，返回未归档事件、范围与当日数量、通知摘要及 `nextCursor`。诊断调用 `service.queryWorkEvents(query, grants)` 按同一日期与授权读取原始历史，包括已归档的事件。两种视图的游标各自使用。

## 17. 项目层事件挂钩（第一小步）

项目内挂钩按**事件类型 + 本项目**匹配，支持 `task.started / task.progressed / task.blocked / task.completed`，以及独立业务入口产生的 `artifact.ready / task.ready / task.verified`。

- 星形项目由主岗集中接收工作事件。其他岗位发布事件时，内核向项目主岗发一条 `wake` 通知；主岗按需用普通消息告知其他岗位。主岗自产的工作事件直接记录在项目事件流。星形期间，既有项目内挂钩不会生成待投通知；改为星形前排队的挂钩通知在领取时标记失败，已领取未开始的也不能开始投递。挂钩定义和已开始的投递记录保留。
- 混合和网状项目为每个匹配的挂钩直接创建事件通知，使用挂钩所设 `inject` / `wake` 和摘要或正文授权。其他岗位发布的事件同时给项目主岗发一条带正文的 `wake` 汇总，命中主岗的挂钩合并到这条通知。主岗自产事件走显式挂钩。`task.ready` 直接通知下游岗位，另可通过显式挂钩订阅。
- `notification.oversight.directPostIds` 表示系统已安排推送的岗位，实际送达按各自证据查看。切到星形后，主岗待投通知中的名单会去除因拓扑变化而无法开始投递的挂钩。指定产物满足等待条件后的 `task.ready` 通知、体系层披露及接收项目主岗对单条披露的转交，沿用各自的授权与投递规则。

### hook.create

```json
{
  "actor": { "principal": { "type": "session", "id": "session-A" }, … },
  "operationId": "hook-…",
  "targetPostId": "alpha:p3",
  "match": { "eventTypes": ["task.completed"] },
  "grant": { "content": "summary" },
  "policy": "inject"
}
```

```json
{
  "ok": true, "operationId": "hook-…", "replayed": false,
  "hookId": "hook_…", "project": "alpha", "targetPostId": "alpha:p3",
  "match": { "eventTypes": ["task.completed"] }, "grant": { "content": "summary" },
  "policy": "inject", "policySource": "explicit", "status": "active", "createdAt": "…"
}
```

- 匹配条件只能用 `match.eventTypes`（顶层 `eventTypes` 兼容已移除，会回 `invalid-hook-event-types`）。
- 本轮只支持 `match.eventTypes` 与 `grant.content`；`match.taskIds` / `match.sourceProjects` 等未实现筛选回
  `unsupported-hook-filter`，`grant.fields` 等未实现字段回 `unsupported-grant-field`，不会静默忽略后扩大匹配或披露范围。

- 只有**该项目当前项目主岗**能创建/撤销：同项目普通岗回 `hook-requires-project-main`；外项目回 `cross-project-denied`；仅体系主岗不能代替；目标为体系岗位回 `layer-denied`。
- 项目内挂钩仅在混合或网状项目可创建。星形项目返回 `star-event-hooks-disabled`，已有挂钩仍可撤销。
- `targetPostId` 必须是同项目岗位，空岗允许（通知保留到后续任职）；已终结回 `post-terminated`。
- `grant.content` 缺省 `summary`：只含事件 ID、类型、来源项目、任务标识与发生时间。显式选 `body` 才带已授权的结构化载荷 `{ taskId, summary }`。
- `policy` 可选 `inject`（只入上下文）或 `wake`（允许唤醒）。省略 `policy` 时，创建时读取目标项目默认值；未配置的项目使用 `inject`。结果中的 `policySource` 标明 `explicit` 或 `project-default`。
- 同 `operationId` 且内容相同回放原 `hookId` 和原策略；内容不同回 `operation-conflict`。

### 项目默认投递方式的用户网关接口

可信用户网关可以调用以下两个服务方法。第一个参数来自页面，第二个参数由网关根据已验证的用户身份和项目权限提供。

```js
service.getProjectEventDeliveryDefaults({ project: 'alpha' }, { projects: ['alpha'] })
service.setProjectEventDeliveryDefaults({ project: 'alpha', policy: 'wake' }, { manageProjects: ['alpha'] })
```

- 两个方法返回 `{ ok, project, policy, availablePolicies, canManage, updatedAt }`。`updatedAt: null` 表示使用内置默认值 `inject`。可用值为 `inject` 和 `wake`。
- `projects` 授权读取，`manageProjects` 授权读取和修改。越界返回 `403 event-delivery-settings-denied`。
- 项目默认值保存到通信库，在新建挂钩且省略 `policy` 时取用。挂钩保存当时解析出的策略，已生成的通知按作业上的策略执行。项目主岗的工作事件通知使用 `wake`。
- 这两个方法供用户网关接线，Agent 的 `/v1` 操作表保持封闭。

### hook.revoke

```json
{ "actor": { … }, "operationId": "hook-revoke-…", "hookId": "hook_…" }
```

```json
{
  "ok": true, "operationId": "hook-revoke-…", "replayed": false,
  "hookId": "hook_…", "project": "alpha", "targetPostId": "alpha:p3",
  "status": "revoked", "cancelledDeliveries": 1, "revokedAt": "…"
}
```

- 同样只允许该项目当前主岗。
- `cancelledDeliveries` 统计**还没交给宿主**（`queued` 与已领取未 `start` 的 `claimed`）的通知：它们立即置为 `failed`，证据 `hook-revoked`。这样撤销后不会再有正文投递。
- `submitting/delivered/visible/uncertain` 的通知保持原状，按原证据收口；撤销不追溯擦除。撤销后新事件不再生成该挂钩的通知。
- 每次创建/撤销都写入 `hook_history`（actor、tenure、operationId、时间）；重复撤销不会追加历史。

### 通知投递协议（给 DSH 适配器）

命中挂钩后，核心生成一条独立投递作业，复用领取/租约/代次/重启对账路径，但**不是消息**：

- `delivery.claim` / `delivery.start` 返回的 `job.kind = "event"`，并带：

```json
{
  "deliveryId": "dly_…", "attemptId": "att_…", "lease": "…",
  "kind": "event", "messageId": "",
  "policy": "inject", "targetSessionId": "session-I", "targetPostId": "alpha:p3",
  "context": { "postId": "alpha:p3", "tenure": "tenure-I1" },
  "text": "工作事件 task.completed｜项目 alpha｜任务 task-1｜事件 evt_…｜…",
  "notification": {
    "notificationId": "ntf_…", "eventId": "evt_…", "hookId": "hook_…",
    "eventType": "task.completed", "sourceProject": "alpha",
    "taskId": "task-1", "occurredAt": "…", "content": "summary"
  }
}
```

- `content="body"` 时 `notification.body = { taskId, summary }`；`summary` 模式没有 `body`。
- `notificationId` 稳定且每个 `(eventId, hookId)` 最多一条；适配器应用它生成 `[ntf:<notificationId>]` 标记做幂等。
- 事件通知**不进入** `message.list` 收件箱/历史，也不进入 `message.list(pending)` 或 `comm_messages` 待投领取；没有消息 ID，不走 `message.ack`。
- 目标岗位按领取时的现任解析；空岗保持 `queued` 等后续任职，岗位终结才失败。撤销后 `claim/start` 会检查挂钩状态并拒绝投递。
- `submitting` 超时仍转 `uncertain`，不自动重投；重启对账/代次/租约规则与消息投递一致。

### 适配器可观察返回（revoked / 空岗 / 换任）

| 场景 | 核心行为 | 适配器看到 |
|---|---|---|
| claim 时挂钩已撤销 | 作业在撤销时已置 `failed` | `claim` 返回 `job:null`，领不到 |
| 已 claim、未 start 时撤销 | 撤销把该作业置 `failed` | `start` 回 `409 invalid-delivery-transition`；**不要投递正文** |
| start 与撤销并发、start 先成功 | 作业进 `submitting`，撤销不动它 | 正常按原证据收口（`finish(delivered/visible)`） |
| 项目切换为星形 | 禁止尚未开始的项目内挂钩通知 | `claim` 跳过；已领取的 `start` 回 `409 star-event-hooks-disabled`，不要投递正文 |
| 空岗 | 作业保持 `queued` 等后续任职 | `claim` 返回 `job:null`；有人任职后按新负责人领取 |
| start 时仍空岗 | 返回 `409 post-vacant` | 作业留在 `claimed`，等租约回收；不要投递 |
| start 时已换任 | 更新 `targetSessionId` 为现任 | `{ ok:true, targetChanged:true, targetSessionId:"<新>" }`，作业仍 `claimed`；用 `finish(queued)` 放回队列 |
| claim 时已换任 | 按新负责人解析 | 旧任领不到；新负责人正常领取 |

旧库兼容：服务打开已有 SQLite 库时会检查 `deliveries` 是否缺 `hook_id`；检查、`ALTER TABLE` 补列与建 `deliveries_hook` 索引在同一个 `BEGIN IMMEDIATE` 事务内完成，两个进程并发启动不会重复改列。旧的 `messages` 与投递行原样保留（H6 用旧结构库验证）。

### 用户授权查询边界

Agent 通过挂钩收到 `grant` 允许的摘要或授权载荷。`service.queryPostEvents` / `service.queryWorkEvents` 已接入用户网关，身份验证与 `grants` 由可信后端注入；Agent `/v1` 操作表不提供这些查询。

## 18. 工作事件披露到体系层

来源项目的当前主岗可以通过 `comm_disclose_work_event` 批准披露一条已存在的工作事件。工具调用 `event.disclose`，参数为 `{ actor, operationId, eventId, fields? }`。

- `fields` 可选 `taskId`、`summary`，省略或传空数组时只披露元数据。体系层记录包括披露 ID、原事件 ID、事件类型、来源项目、原事件时间及批准时间。载荷只含本次批准的字段，原会话身份和原主机信息留在项目层。
- 回执包含 `{ ok, operationId, replayed, disclosureId, sourceEventId, sourceProject, status, scope, fields, recordedAt, notifications }`。同一来源事件同时只能有一份生效披露。披露与匹配的体系层通知在同一事务写入。重复提交同一操作回放原回执，变更生效披露的字段需先撤销再重新批准。
- `comm_revoke_event_disclosure` 调用 `event.disclosure.revoke`，参数为 `{ actor, operationId, disclosureId }`。来源项目当前主岗可以撤销。体系层后续查询停止返回该条，取消两层仍在 `queued` 或 `claimed` 的通知，回执给出 `cancelledDeliveries`。已经开始提交的通知依原记录收口。
- 有 `grants.system === true` 的用户网关可调用 `service.queryWorkEvents` 查询体系层，按批准日期分页。来源项目的工作事件及其完整正文保留在项目层。

### 体系层挂钩与接收项目二次挂钩

- 体系层使用 `hook.create`，参数为 `{ actor, operationId, scope: { layer: "system" }, targetPostId, match: { eventTypes }, grant?, policy? }`。项目主岗和体系主岗只能为自己当前担任的主岗创建或撤销体系层挂钩。默认 `policy="inject"`。挂钩匹配创建后获准披露的工作事件，通知随主岗换任解析。
- 接收项目用 `hook.forward`，参数为 `{ actor, operationId, disclosureId, targetPostId, grant?, policy? }`。调用者须是目标岗位所属项目的当前主岗。该主岗岗位须已有该条外部披露的 `delivered` 或 `visible` 回执，原披露须仍生效。操作只针对该 `disclosureId`，拒绝 `match`。同一披露至同一岗位同时只能有一个生效的二次挂钩。成功回执新增 `disclosureId` 和 `notifications`。
- 二次挂钩只使用体系层已收到的字段。若体系层只交付摘要，接收项目要求 `grant.content="body"` 返回 `403 disclosure-body-not-received`。原披露已撤销、从未收到或属于本项目时返回 `404 disclosure-not-received`。普通岗位不能建立体系层或二次挂钩。
- 两层通知复用 `kind="event"`。`notification.eventId` 和 `notification.disclosureId` 都是披露 ID，`stage` 分别为 `system` 或 `forwarded`。接收项目内的通知作业属接收项目。未批准的字段、来源岗位与会话身份均不写入通知。二次挂钩不产生新的工作事件。
- DSH 通过 `comm_create_event_hook` 接入两种用法。传 `scope.layer="system"` 配置体系层挂钩；传 `disclosureId` 建立二次挂钩，同时省略 `match`。撤销沿用 `comm_revoke_event_hook`。

## 19. 原生提问（项目主岗代答，第一小步）

本节的 `request.*` 处理真实宿主捕获的普通原生提问。来源项目由当前普通岗位反推，由该项目主岗处理。原生沙箱审批与向用户提问的前置审核走第 24 节的 `approval.*`。计划审阅及通过普通提问携带的特殊权限意图保留各自的宿主边界。

### request.open

```json
{
  "actor": { "principal": { "type": "session", "id": "session-B" }, … },
  "operationId": "req-op-1",
  "questions": [
    {
      "id": "scope",
      "question": "用现有方案还是新开？",
      "header": "方案",
      "detail": "可选说明",
      "options": [{ "label": "沿用现有" }, { "label": "新开" }],
      "multiSelect": false
    }
  ]
}
```

```json
{ "ok": true, "operationId": "req-op-1", "replayed": false,
  "requestId": "req_…", "project": "alpha", "state": "pending",
  "expiresAt": "2026-12-01T…Z" }
```

- 来源会话必须恰好有一个当前普通岗位（`layer="domain"`）；项目只从账本反推。请求体里的 `project`、`assignee`、`intent`、目标、会话、实例、代次等权限/身份字段一律 `403 invalid-request-field`，不采信。
- 目标固定为本项目当前项目主岗岗位地址（主岗空岗也记录，通知保留等任职）。内核通过 `expiresAt` 给出有效窗口，默认 **5 分钟**，可用 `--request-ttl-ms` 配置。适配器使用此窗口，宿主真实取消时结束待答。
- `questions` 1–5 条；`id` 必填且唯一；`question` ≤2000、`detail` ≤4000、`header` ≤200；`options` 1–20 个，`label` ≤200 且同题唯一、`description` ≤1000；`multiSelect` 缺省 false。问题/选项对象只接受声明字段，带其他字段（如秘密、外部扩展字段）直接 `invalid-request-question`，不落库。
- 返回 `{ok, requestId, project, state:"pending", expiresAt}`；同 `operationId` 同内容回放，内容不同 `operation-conflict`。**重放也核对原来源实例/代次**：来源适配器换新代次后回 `request-source-stale`，新宿主不会拿到旧 pending；原请求已关闭时按 `request-expired`/`request-not-pending` 拒绝。

### request.list

```json
{ "actor": { … }, "project": "alpha", "limit": 20 }
```

```json
{ "ok": true, "requests": [
  { "requestId": "req_…", "project": "alpha", "sourcePostId": "alpha:p2",
    "questions": [ … ], "state": "pending", "expiresAt": "…" }
] }
```

- 只允许该项目当前项目主岗；同项目普通岗/离任旧主岗 `request-requires-project-main`，外项目主岗 `cross-project-denied`。
- 只列本项目仍待答、未超期、来源实例、代次及岗位任期仍有效的请求；`limit` 缺省 20，上限 50。

### request.answer

```json
{ "actor": { … }, "requestId": "req_…", "operationId": "req-ans-1",
  "answer": { "answers": [{ "id": "scope", "selected": ["沿用现有"], "custom": null }] } }
```

```json
{ "ok": true, "operationId": "req-ans-1", "replayed": false,
  "requestId": "req_…", "state": "answered", "answeredAt": "…",
  "note": "answered 只表示通信核心已记录决定；不代表来源会话已经拿到答复。" }
```

- 只允许该项目当前项目主岗。答案必须覆盖全部原问题、id 一一对应且唯一；`selected` 必须是该题选项 label 的子集，单选最多一个；无选项的题 `selected` 必须为空，可给 `custom`（≤2000）。
- 原子落为 `answered`；并发第二答 `request-already-answered`。已取消 `request-cancelled`、已过期 `request-expired`。
- 同 `operationId` 同答案回放；答案不同 `operation-conflict`。**幂等重放前也校验当前主岗**：换任后的旧主岗持旧 operationId 重试仍然 `request-requires-project-main`，不会回放旧决定。
- `answered` 仅表示通信核心记录了决定，**不等于**来源会话已收到答复；答复获取看 `request.get`。

### request.get / request.cancel

```json
{ "actor": { … }, "requestId": "req_…" }
{ "actor": { … }, "requestId": "req_…", "operationId": "req-cancel-1" }
```

- 只有**原提问会话 + 原实例 + 创建代次**能取回/取消，三者必须完全匹配。`request.get` 返回状态和截止时间，有效答复另带 `answer` 及账本派生的 `answerSource`（请求 ID、回答者类别、岗位与任期、时间）。答复过了原有效期后返回 `answerExpired:true`，审计保留。
- `request.cancel` 允许只带 `{actor, requestId}`；缺省 `operationId` 由 requestId 确定（`request.cancel:<requestId>`），重试幂等。旧代次/其他会话先被来源身份校验拒绝，不能触发重放或取消。
- 原提问宿主实例/代次已被替换（适配器重启换新代次、会话在新代次未重新登记）时，旧请求不可执行：`409 request-source-stale`，不会让旧请求吃到新主岗决定；列表也会把这类请求按过期处理。
- 取消只允许 `pending`：停止未开始的通知（queued/claimed），记录审计；已回答 `request-already-answered`（已记录决定不能撤销），已过期 `request-expired`。重复取消同一 `operationId` 回放。
- 超期由 `expire` 清理：`pending → expired`，并取消未开始通知；`request.list` 不再列出。

### 通知投递协议（给 DSH 适配器）

开请求时生成独立 `kind="request"` 待投作业，复用领取/租约/代次/重启路径：

```json
{
  "deliveryId": "dly_…", "attemptId": "att_…", "lease": "…",
  "kind": "request", "messageId": "",
  "policy": "inject", "targetSessionId": "session-A", "targetPostId": "alpha:main",
  "text": "待答原生提问 req_…",
  "request": { "requestId": "req_…", "project": "alpha", "sourcePostId": "alpha:p2" }
}
```

- 通知载荷**只有 ID**，不含问题正文、选项或说明；正文只通过 `request.list` 交给当前主岗。
- 目标主岗空岗时保留 `queued` 等任职；主岗换任后由新主岗领取。请求已回答/取消/超期后，`claim/start` 会跳过或拒绝未开始的通知（`request-closed`），避免旧通知干扰。
- 适配器可用 `requestId` 生成幂等标记；本轮没有 `message.ack` 语义。

### 用户侧边界

本轮没有用户认证网关：不开放匿名或 Agent 的“查事件正文”入口，Agent 也不能通过 `request.list` 之外主动拉取提问内容。数据形状（`requests` / `request_audit`、`request.open/list/answer/get/cancel` 回执）保留给未来独立网关复用，届时由可信后端注入身份与项目授权。

## 20. 任务等待、产物版本与验收

所有操作从宿主证明和当前任职解析项目，`postId` 可选且必须经过当前任职校验。未填写时使用调用方唯一的项目岗位。任务标识按项目与负责岗位分隔，产物版本以 `{artifactId, version}` 在本项目唯一登记。版本采用精确匹配。

| 操作 | 附加参数 | 效果 |
|---|---|---|
| `artifact.register` | `taskId, artifactId, version, operationId` | 负责岗位为已发布过工作事件的任务登记一个版本。相同产物版本的负责岗位及任务固定。 |
| `artifact.ready` | `artifactId, version, operationId` | 负责岗位现任确认该版本就绪。写入 `artifact.ready`，以事务推进受影响的任务，返回 `readyTasks`。 |
| `artifact.get` | `artifactId, version` | 查询本项目已知产物版本的登记、负责岗位及就绪状态。 |
| `task.wait` | `taskId, requirements?, reason?, policy?, operationId` | 创建一条有效等待。条件为最多 30 个已登记的 `{artifactId, version}`，全部就绪才转 `ready`。留空为人工等待。 |
| `task.clear-wait` | `taskId, waitId, operationId` | 解除指定活动等待，取消仍在排队或已领取但未提交的就绪通知。旧 `waitId` 无法解除新等待。 |
| `task.get` | `taskId` | 返回当前活动、等待情况及验收元数据。既有 `task.*` 工作事件可用于恢复任务活动。 |
| `task.verify` | `taskId, completionEventId, summary?, operationId` | 本项目当前主岗验收当前完成记录。`completionEventId` 取自 `task.get` 的 `activity.eventId`，更新的活动使旧完成记录失去现行验收资格。 |

- 普通岗位可管理自己负责的任务，项目主岗可以为本项目岗位登记等待、解除等待或验收。登记等待只改变下游任务；上游产物必须先由生产岗位登记。服务拒绝自依赖、会形成循环的未就绪依赖和跨项目目标。
- `task.get.state` 带出 `waiting`、`ready`、`running`、`blocked`、`completed` 或 `untracked`。完成情况、单个产物就绪和验收分别记录。等待期间允许继续报告进展，状态保持 `waiting`；处于 `ready` 后，新报告的开始、进展或受阻结束该轮等待。宣告完成也结束等待。
- 仍未就绪的产物所属岗位已终结或不存在时，`task.wait` 拒绝新增这项依赖。已有等待在 `task.get` 投影为 `blocked`，对应产物标记 `producerUnavailable`，可用 `task.clear-wait` 解除。已就绪的版本依然可用。
- `artifact.ready` 记录生产岗位声明，`task.ready` 记录核心计算结果，`task.verified` 记录项目主岗验收。普通 `event.publish` 继续只接受原有四种工作声明。验收绑定完成记录，新一轮完成需要重新验收。任务验收和任务完成均不会自动宣告产物就绪。
- `task.ready` 复用 `kind="event"` 通知，绑定下游岗位，按换任解析。`notification.dependency` 含 `{waitId, requirements}`，携带产物 ID 和版本。通知策略缺省 `inject`，也可选 `wake`。依赖通知不包含上游工作事件正文，正文按单独的事件挂钩授权投递。
- DSH 岗位使用 `comm_artifact` 和 `comm_task_wait`。写操作按操作号幂等，回放不再生成就绪事件或通知。

## 21. 消息发送确认

发送策略从**发送方会话 → 发送方项目 → 全局 → 默认自动发送**依次查找第一个显式值。项目内消息用发送岗位所属项目；跨项目消息用来源项目。体系主岗以体系身份发送时只看会话与全局设置。策略与拓扑、原生请求处理模式及系统通知独立。

| 可信用户网关接入方法 | 输入 | 返回或效果 |
|---|---|---|
| `getSendConfirmationSettings` | `{level, project?, sessionId?}` | 显式覆盖 `overrides`、生效 `mode`、来源 `inheritedFrom` 和 `canManage`。 |
| `setSendConfirmationSettings` | `{level, project?, sessionId?, mode}` | 持久化 `automatic` 或 `confirm`。传 `mode:null` 清除本级覆盖，恢复继承。 |
| `listSendDrafts` | `{project, limit?}` 或 `{layer:'system', limit?}` | 返回授权范围内的待确认列表。 |
| `getSendDraft` | `{messageId}` | 返回草稿状态、版本、发送方、目标地址、正文、意图和投递要求。已确认时附发送回执。 |
| `editSendDraft` | `{messageId, expectedRevision, text}` | 仅修改事先读取的待确认版本的正文，并递增版本。 |
| `confirmSendDraft` | `{messageId, expectedRevision}` | 按当前账本复核发送身份、任期与路由，在同一事务中记录决定和创建投递作业。 |
| `rejectSendDraft` | `{messageId, expectedRevision}` | 记录拒绝和操作者，结束待确认，不创建作业。 |

网关方法须从已认证用户构造独立 `grants` 参数。全局设置写入使用 `manageGlobal`，项目与项目会话设置使用 `manageProjects`，体系会话设置与体系草稿决策要求 `manageSystem`。项目或体系的草稿读取分别按 `projects` 或 `system` 授权，管理者可读；修改正文和作出决定还需要网关提供 `actorId`。这些方法不在适配器 `/v1/*` 逻辑操作表中。

Agent 调用 `message.send` 命中 `confirm` 时返回 `status:'pending-confirmation'`、稳定的 `messageId`、`confirmation` 和空的 `deliveryId/delivery`。收件箱、投递领取和接收确认均没有这条草稿。相同 `operationId` 携带原载荷重试，会返回当前阶段；用户确认产生 `accepted` 回执，拒绝返回 `rejected`。用户编辑正文不会改变原发送操作的幂等指纹。

确认时岗位地址重新定位现任；会话地址保持原地址。发送身份或任期变化、目标失效、拓扑授权被收回时，确认失败且不创建作业。修改设置只影响之后的新提交，已有草稿继续等待显式决定。用户侧消息流、草稿审核和设置 HTTP 路由见第 11 节。旧版桌面中继和用户主动撰写发送各有独立接入阶段。

## 22. 工作事件和消息追溯

新方法由可信后端网关调用，`grants` 与查询参数分开传入。`scope` 形如 `{layer:'project', project:'alpha'}` 或 `{layer:'system'}`。项目范围要求 `grants.projects` 包含对应项目，体系范围要求 `grants.system === true`。

| 方法 | 输入 | 返回 |
|---|---|---|
| `getWorkEvent` | `{eventId, scope}` | 从选定的工作事件流读取原事件，或读取当前生效的体系披露。 |
| `queryWorkEventRelations` | `{eventId, scope}` | 返回可见的任务、来源消息、来源事件、产物版本、就绪依赖、验收关联及披露 ID。字段按事件类型和授权出现。 |
| `queryWorkEventNotifications` | `{eventId, scope, limit?, before?}` | 返回该范围内的通知 ID、目标岗位、投递方式、当前状态、尝试次数和最近一条证据类别。 |
| `queryMessageWorkEvents` | `{messageId, limit?, before?}` | 从项目层岗位消息反查显式关联的工作事件，返回事件 ID、类型、岗位、任务和记录时间。 |

- 分页 `limit` 为 1–100，默认 20。下一页把 `nextCursor` 作为 `before`。游标只在同一消息或同一事件和范围内有效。
- 消息来源关联由发出工作事件的会话声明，服务核验该会话的收件证据。事件、关联、幂等记录和匹配通知在同一事务提交。未填写时继续按原行为发布，历史事件保留已有数据。
- 体系披露继续使用字段白名单。体系事件关系只带已披露的任务和来源事件引用，来源项目正文和消息关联仍需来源项目授权。反向查看披露 ID 要同时拥有项目和体系授权。接收项目仅凭自己的授权可查仍然生效的披露在本项目的二次通知，不能查体系主岗收件或其他项目的转发。撤销后体系和二次转发查询停止返回该披露，原项目历史仍保留。
- 通知详情不返回通知正文、原始宿主证据或目标会话 ID。旧的通知可利用原有 `notification.eventId` 查询，返回所存的当前状态和最近证据，未生成逐步回执历史。以上入口不在 Agent `/v1` 操作表中。

## 23. 单条普通消息暂停与恢复

可信用户网关调用 `pauseMessageDelivery` / `resumeMessageDelivery`，两者接受 `{messageId, expectedRevision, operationId, reason?}`。`grants` 单独传入，需 `actorId` 和该消息范围的 `manageProjects` 或 `manageSystem`。`expectedRevision` 取自 `queryMessageDelivery().control.revision`，初值为 0；同号同参数重试回放。`paused` / `resumed` 进入投递时间线，带操作者、操作号和原因。

- 仅 `queued` 或尚未释放正文的后台 `claimed` 能暂停。暂停与领取、交付许可在同一数据库的写事务中串行化。暂停先提交则作业继续保留在核心，撤销旧后台租约。恢复复用原 `messageId`，岗位地址按当前任职重新解析；会话地址仍为原会话。
- `control.boundary` 可为 `core`、`handoff`、`host`、`receiver`、`unknown` 或 `closed`，附 `canPause` / `canResume`。交付许可先提交，或记录已在宿主、接收侧或结果不明时，返回 `409 delivery-outside-pause-boundary`。自动投递没有保底的人工反应窗口；需要强制留出时间时使用第 21 节的发送确认。
- 本节覆盖新核心所管理的普通消息。用户网关、批量暂停规则、旧桌面中继和宿主队列移除各有独立接入工作。宿主扩展拟以实际宿主消息 ID 请求移除仍排队的 `followup` 等单条输入，只有宿主明确证实该项已移除才可恢复。

## 24. 项目级原生审批

来源项目从岗位账本推导。请求随项目主岗岗位通知；通知只带 ID 与审批类型。当前主岗或获该项目管理权限的所有者可提交一次决定。审批的创建、决定、过期、取消及领取记录在本项目的审批审计和活动增量中。活动记录只包含审批 ID、类型、操作阶段。

| 操作 | 受信调用方和内容 |
| --- | --- |
| `approval.open` | 来源适配器登记 `{ operationId, kind, bindingId }`。`sandbox` 同时传原 `toolName`、`targetMode` 与可选 `reason`。`user-question` 传标准 `questions`。 |
| `approval.list` | 当前项目主岗传 `{ project, state?, limit?, after? }`，默认待审。 |
| `approval.decide` | 当前项目主岗传 `{ requestId, operationId, decision, answer? }`。沙箱支持 `allow-once`、`reject`，提问支持 `allow-user`、`reject`、`answer`。代答使用 `{ answers: [...] }`。 |
| `approval.get`、`approval.consume` | 原适配器回传 `{ requestId, bindingId }`。前者观察状态，后者事务中领取决定，最多一次。完成前更换来源会话、宿主代次、来源任期或决策主岗任期，决定失效。 |
| `request.cancel` | 原适配器可取消待审请求，并停止未提交的通知。 |
| `GET /api/v1/approvals?project=…` | 所有者按项目查看列表。支持 `state`、`limit`、`after`，响应 `nextCursor`。 |
| `GET /api/v1/approvals/{requestId}` | 所有者查看审批详情、状态和审计。 |
| `POST /api/v1/approvals/{requestId}/decision` | 所有者通过同一个决策事务操作，使用 `{ operationId, decision, answer? }`。 |

`decided` 表示核心已记录决定。`consumedAt` 表示原适配器已领取，实际沙箱结果仍以 DSH 的 `approval/decided` 审计为准。允许用户提问只继续原生答案处理链。实际提问模式、可委托工具与权限档位由受信宿主配置启用。

## 25. 用户端深层管理接口

这些接口通过用户网关和宿主所有者认证。项目层使用 `layer=project&project=…`，体系层使用 `layer=system`。列表支持 `limit` 与 `before=nextCursor`，详情在列表路径后加记录 ID。

| 路径 | 可用操作 |
| --- | --- |
| `/api/v1/management/hooks` | 列表、详情、创建和 `/{id}/revoke`。创建接受 `{ operationId, targetPostId, scope?, match?, grant?, policy?, disclosureId? }`。二次挂钩核验本项目主岗的披露收件证据。 |
| `/api/v1/management/disclosures` | 列表、详情、创建和 `/{id}/revoke`。创建接受 `{ operationId, eventId, fields }`。写入要求来源项目管理权限。 |
| `/api/v1/management/task-waits`、`/api/v1/management/artifacts` | 项目层列表与详情，含等待条件、产物版本和对应事件 ID。声明或验收继续使用现有岗位操作和各自的权威身份。 |
| `GET /api/v1/messages/{id}/events` | 从有权读取的项目岗位消息反查关联工作事件。 |

## 26. 后续接口

- 挂钩事件历史补推、自动转发后续披露、跨项目产物依赖、外部产物权威来源。
- 计划审阅等其他特殊意图和体系范围请求。

`approval.settings` 由已登记的来源适配器读取当前普通岗位的项目审批配置、设置版本和来源任期。工作台用 `GET/POST /api/v1/settings/approval` 管理单项目配置，写入需要 `manageProjects` 和 `expectedRevision`。

所有者可用 `GET /api/v1/approvals?layer=workspace&state=all` 分页读取授权项目的审批记录，单项目通过 `project` 查询。含 `nativeBinding` 的回执仅表示该条提问已经批准转给用户并由原调用领取决定。DSH 总览在渲染器的即时交互状态中逐项核对会话和调用后才提醒与跳转。未转送的内核请求仍由工作台详情办理。
- 请求状态变化的跨项目披露与用户端实时更新。
- 用户端网关鉴权接线与实时更新。
- 已提交消息的宿主队列移除及按范围批量暂停。
