/**
 * DSH 通信适配器 · Agent 工具面
 *
 * 工具参数里**没有**发件身份：身份由适配器从宿主的 `exec.agent.id` 注入（p1 裁决 §“消息闭环”）。
 * 支持消息闭环和项目内工作事件声明。
 */

import { WORK_EVENT_DISCLOSURE_FIELDS } from '../../../communication/event-disclosures.js'
import { MAX_WORK_SUMMARY, WORK_EVENT_TYPES } from '../../../communication/work-events.js'
import { tool } from '../tools.js'
import { INTENTS, POLICIES } from './format.js'

export const COMMUNICATION_TOOL_NAMES = [
  'comm_send', 'comm_directory', 'comm_messages', 'comm_ack', 'comm_create_event_hook', 'comm_revoke_event_hook',
  'comm_publish_work_event', 'comm_disclose_work_event', 'comm_revoke_event_disclosure',
  'comm_list_requests', 'comm_answer_request',
  'comm_list_post_links', 'comm_set_post_link',
  'comm_artifact', 'comm_task_wait',
]

export function buildCommunicationTools(adapter) {
  return [
    tool(
      'comm_send',
      '**发一条岗位间消息**（通信服务）。target 写岗位地址「项目:岗位」或会话 id（session-… / sess-…）。' +
        '发件身份由宿主注入，参数里**没有** session/from/caller（填了也会被忽略）。' +
        '默认 policy=queue：服务持久化后主动交付。在线 DSH 按消息意图和运行状态跟进或静默注入；Codex 桌面用原生跟进，可能开一轮。' +
        '先用 comm_directory 确认地址和 canMessage。需要主动唤醒 DSH 请显式 policy=wake；' +
        '只在对方正在跑时纠偏用 policy=steer + intent=correct；policy=auto 可以唤醒空闲会话。' +
        'pending-confirmation 表示等待用户确认发送；accepted 只代表服务已记录，不代表对方看到或处理。重试沿用同一个 operationId。',
      {
        target: { type: 'string', description: '岗位地址「项目:岗位」或会话 id（session-… / sess-…）' },
        message: { type: 'string', description: '纯文本正文（≤32000 字符）' },
        intent: {
          type: 'string',
          enum: INTENTS,
          description: '交流意图：task 任务或跟进（默认）、context 补充背景、correct 纠偏、question 提问、notice 通知。auto 会参考该意图。',
        },
        policy: {
          type: 'string',
          enum: POLICIES,
          description: 'queue（默认，按宿主能力主动交付）| wake（显式唤醒）| inject（只入上下文不唤醒）| steer（仅 intent=correct 且对方在跑）| auto（按宿主观察判档并回报）',
        },
        responseRequired: { type: 'boolean', description: '是否需要回应（只影响后续提醒，不改变投递方式）' },
        correlationId: { type: 'string', description: '可选：关联任务/产物/另一条消息' },
        forwardOfMessageId: { type: 'string', description: '项目主岗转投星形消息时填写原消息 ID，target 沿用原收件地址' },
        replyTo: { type: 'string', description: '可选：回信地址，默认发件会话 id' },
        operationId: { type: 'string', description: '可选：幂等键；重试请沿用同一个，缺省由适配器生成并在回执里返回' },
      },
      async (args, exec) => adapter.send({ exec, args }),
    ),
    tool(
      'comm_directory',
      '**查看投递目录**。返回本项目的岗位和会话；混合拓扑也可列出有权联系的同岗交接会话。' +
        '项目主岗、体系主岗还可查看体系层的主岗岗位地址。' +
        '发送前检查目标的 canMessage；reason 解释受限原因。在线和交付以实际回执为准。',
      {},
      async (_args, exec) => adapter.directory({ exec }),
    ),
    tool(
      'comm_messages',
      '**查看自己的收件/历史**。pending=true 查服务收件箱里的待投消息并**领取**（默认 claim=true）：' +
        '核心会给每条分配 attemptId，适配器上报 delivered 后返回正文；claim=false 只看元数据。' +
        '默认查 inbox 历史。未交付的收件只有元数据；确认收到请用 comm_ack。' +
        '收件权限只覆盖本会话以及所任岗位的授权历史，不开放事件主动查询。',
      {
        box: { type: 'string', enum: ['inbox', 'history'], description: '收件箱 / 收发历史（默认 inbox）' },
        pending: { type: 'boolean', description: 'true = 查服务收件箱里的待投消息' },
        claim: { type: 'boolean', description: 'pending 时是否领取（默认 true；false = 只看不领、不上报 delivered）' },
        limit: { type: 'number', description: '条数上限（1–100，默认 20）' },
        before: { type: 'string', description: '可选：分页游标' },
      },
      async (args, exec) => adapter.messages({ exec, args }),
    ),
    tool(
      'comm_create_event_hook',
      '**建立事件挂钩**。混合或网状项目内用 match.eventTypes。星形项目由主岗集中接收工作事件。想让自己的主岗接收体系层披露，指定 scope={layer:"system"}，目标填你当前担任的主岗。' +
        '接收项目主岗用 disclosureId 将已收到的一条外部披露挂给本项目岗位，这种用法省略 match。' +
        'grant.content 默认 summary，可选 body。二次挂钩的内容受已收到的字段限制。policy 可选 inject 或 wake，留空使用范围默认值。',
      {
        targetPostId: { type: 'string', description: '目标岗位地址「项目:岗位」' },
        match: { type: 'object', description: '按类型挂钩：{eventTypes: ["task.blocked", ...]}，二次挂钩时省略' },
        scope: { type: 'object', description: '挂钩范围：{layer: "project" | "system"}，默认 project' },
        disclosureId: { type: 'string', description: '可选。已收到的外部披露标识，用于本项目内的单次二次挂钩' },
        grant: { type: 'object', description: '可选：{content: "summary" | "body"}' },
        policy: { type: 'string', enum: ['inject', 'wake'], description: '留空取项目默认值；inject 不唤醒，wake 允许唤醒' },
        operationId: { type: 'string', description: '可选幂等键；重试沿用同一个' },
      },
      async (args, exec) => adapter.createEventHook({ exec, args }),
    ),
    tool(
      'comm_revoke_event_hook',
      '**撤销你有权管理的事件挂钩**。撤销后停止生成通知，并取消尚未开始提交的通知。',
      {
        hookId: { type: 'string', description: 'hook.create 回执里的 hookId' },
        operationId: { type: 'string', description: '可选幂等键；重试沿用同一个' },
      },
      async (args, exec) => adapter.revokeEventHook({ exec, args }),
    ),
    tool(
      'comm_ack',
      '**明确确认收到某条消息**（acknowledged 的唯一来源；发送方不能代填）。' +
        '只确认自己作为接收会话收到的消息；重复确认沿用同一 operationId 时由服务幂等处理。',
      {
        messageId: { type: 'string', description: '消息 ID（comm_messages / comm_send 回执里的 messageId）' },
        operationId: { type: 'string', description: '可选：幂等键；重试请沿用同一个' },
      },
      async (args, exec) => adapter.ack({ exec, args }),
    ),
    tool(
      'comm_list_requests',
      '**项目主岗查看待处理的原生提问**。只返回本项目、仍待回答的请求与问题内容；回答用 comm_answer_request。',
      {
        project: { type: 'string', description: '项目名；服务要求显式项目，不接受缺省' },
        limit: { type: 'number', minimum: 1, maximum: 50, description: '条数上限（1–50，默认 20）' },
      },
      async (args, exec) => adapter.listRequests({ exec, args }),
      { required: ['project'] },
    ),
    tool(
      'comm_answer_request',
      '**项目主岗回答原生提问**。answer.answers 为 [{id,selected:[label],custom?}]，必须覆盖请求里的每个问题；' +
        'answered 只表示主岗决定已记录，宿主回填成功由原请求会话证明。',
      {
        requestId: { type: 'string', description: '请求 ID' },
        answer: { type: 'object', description: '{answers:[{id,selected:[string],custom?}]}' },
        operationId: { type: 'string', description: '可选幂等键；重试沿用同一个' },
      },
      async (args, exec) => adapter.answerRequest({ exec, args }),
    ),
    tool(
      'comm_list_approvals',
      '查看本项目待处理的沙箱和向用户提问审批。只允许当前项目主岗查询。',
      {
        project: { type: 'string' },
        limit: { type: 'number', minimum: 1, maximum: 50 },
        after: { type: 'string', description: '上一页的 nextCursor' },
      },
      async (args, exec) => adapter.listApprovals({ exec, args }),
      { required: ['project'] },
    ),
    tool(
      'comm_decide_approval',
      '处理本项目原生审批。沙箱可单次允许或拒绝。向用户提问可批准送到原会话、拒绝或由主岗直接回答。缺少依据时请拒绝。',
      {
        requestId: { type: 'string' },
        decision: { type: 'string', enum: ['allow-once', 'allow-user', 'reject', 'answer'] },
        answer: { type: 'object', description: '仅 answer 需要 {answers:[{id,selected:[string],custom?}]}，覆盖原问题' },
        operationId: { type: 'string', description: '重试沿用同一个操作号' },
      },
      async (args, exec) => adapter.decideApproval({ exec, args }),
      { required: ['requestId', 'decision'] },
    ),
    tool(
      'comm_publish_work_event',
      '将当前项目岗位的任务开始、关键进展、受阻和完成写入工作事件流；一项任务沿用同一个 taskId。' +
        '任务完成只记录执行者声明，产物就绪和任务验收由授权来源确认。' +
        '请填写 eventType、taskId 和 summary。若工作源自本岗实际收到的项目岗位消息，可填写 sourceMessageId。岗位、项目与任期由服务判定。',
      {
        eventType: { type: 'string', enum: WORK_EVENT_TYPES, description: '任务开始、进展、受阻或完成' },
        taskId: { type: 'string', maxLength: 200, description: '要关联的现有任务编号或工作标识' },
        summary: { type: 'string', maxLength: MAX_WORK_SUMMARY, description: '本次状态声明的简要内容' },
        sourceMessageId: { type: 'string', pattern: '^msg_[a-f0-9]{24}$', description: '可选，来源岗位消息在 [msg:…] 中的业务 ID' },
        operationId: { type: 'string', maxLength: 200, description: '可选幂等键，重试沿用同一个' },
      },
      async (args, exec) => adapter.publishWorkEvent({ exec, args }),
    ),
    tool(
      'comm_disclose_work_event',
      '由来源项目当前主岗批准一条本项目工作事件进入体系层。只选择可以离开本项目的字段；fields 留空只披露事件元数据。',
      {
        eventId: { type: 'string', description: '本项目工作事件的 eventId' },
        fields: { type: 'array', items: { type: 'string', enum: WORK_EVENT_DISCLOSURE_FIELDS }, description: '明确批准披露的字段，可选 taskId 和 summary' },
        operationId: { type: 'string', maxLength: 200, description: '可选幂等键，重试沿用同一个' },
      },
      async (args, exec) => adapter.changeWorkEventDisclosure({ exec, args }),
    ),
    tool(
      'comm_artifact',
      '登记、声明就绪或查询精确的产物版本。register 需要本岗位已有的 taskId；ready 由登记岗位现任执行。产物就绪独立于任务完成。',
      {
        action: { type: 'string', enum: ['register', 'ready', 'get'] },
        artifactId: { type: 'string', description: '本项目产物 ID' },
        version: { type: 'string', description: '精确版本标识' },
        taskId: { type: 'string', description: 'register 时必填，上游任务 ID' },
        postId: { type: 'string', description: '多个在岗身份时，显式选择自己的项目岗位' },
        operationId: { type: 'string', description: '可选幂等键，重试沿用同一个' },
      },
      async (args, exec) => adapter.manageTaskDependency({ exec, args, type: 'artifact' }),
    ),
    tool(
      'comm_task_wait',
      '查询任务、登记等待或解除等待。wait 只接受已登记的同项目产物版本，requirements 留空是人工解除的等待。clear 需要 waitId。项目主岗可用 verify 验收当前完成记录。',
      {
        action: { type: 'string', enum: ['wait', 'clear', 'get', 'verify'] },
        taskId: { type: 'string', description: '要处理的任务 ID' },
        postId: { type: 'string', description: '缺省使用唯一在任项目岗位；项目主岗可指定本项目岗位' },
        requirements: { type: 'array', items: { type: 'object' }, description: '最多 30 个 {artifactId, version}，每一项都需满足' },
        reason: { type: 'string', description: '可选等待原因' },
        policy: { type: 'string', enum: ['inject', 'wake'], description: '就绪通知方式，缺省 inject' },
        waitId: { type: 'string', description: 'clear 时使用的等待记录 ID' },
        completionEventId: { type: 'string', description: 'verify 时必填，从 task.get 的 activity.eventId 获取' },
        summary: { type: 'string', description: 'verify 时可选的验收结论' },
        operationId: { type: 'string', description: '可选幂等键，重试沿用同一个' },
      },
      async (args, exec) => adapter.manageTaskDependency({ exec, args, type: 'task' }),
    ),
    tool(
      'comm_revoke_event_disclosure',
      '由来源项目当前主岗撤销已经批准的体系层披露。撤销后，查询不再返回该记录，尚未提交的体系层和项目转发通知也会取消。',
      {
        disclosureId: { type: 'string', description: 'comm_disclose_work_event 回执里的 disclosureId' },
        operationId: { type: 'string', maxLength: 200, description: '可选幂等键，重试沿用同一个' },
      },
      async (args, exec) => adapter.changeWorkEventDisclosure({ exec, args, revoke: true }),
    ),
    tool(
      'comm_list_post_links',
      '项目主岗查看本项目的拓扑和已授权岗位直连关系。',
      { project: { type: 'string', description: '本项目 ID' } },
      async (args, exec) => adapter.managePostLinks({ exec, args }),
    ),
    tool(
      'comm_set_post_link',
      '项目主岗为本项目的两个普通岗位开启或撤销双向直连。混合拓扑下，授权随岗位换任移交。',
      {
        project: { type: 'string', description: '本项目 ID' },
        postIds: { type: 'array', items: { type: 'string' }, description: '两个岗位的完整地址' },
        enabled: { type: 'boolean', description: 'true 启用，false 撤销' },
        operationId: { type: 'string', description: '可选幂等键，重试沿用同一个' },
      },
      async (args, exec) => adapter.managePostLinks({ exec, args, write: true }),
    ),
  ]
}
