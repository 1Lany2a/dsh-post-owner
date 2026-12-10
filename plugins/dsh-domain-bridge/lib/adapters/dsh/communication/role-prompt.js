import { readLedger } from '../../../communication/ledger.js'

export function registerCommunicationRolePrompt(ctx, stateDir) {
  return ctx.on?.('system-prompt/assemble', async (_input, context, next) => {
    const assembly = await next()
    const agent = context?.agent
    if (!agent?.id) return assembly

    let posts
    let tools
    try {
      posts = readLedger(stateDir).byOwner.get(agent.id)
      if (!posts?.length) return assembly
      tools = context.toolSet?.view(context.scope)
      if (!tools) return assembly
    } catch {
      return assembly
    }

    const lines = []
    const projectPosts = posts.filter((post) => post.layer === 'domain' || post.layer === 'project')
    if (projectPosts.length === 1 && projectPosts[0].project && tools.has('comm_publish_work_event')) {
      lines.push('每项任务用同一个 taskId，通过 comm_publish_work_event 把开始、关键进展、受阻和完成写入工作事件流，分别用 task.started、task.progressed、task.blocked、task.completed。任务来自本岗收到的项目岗位消息时，填写 sourceMessageId。完成交付时，把交付摘要和产物位置写入完成事件。')
    }
    if (projectPosts.length && tools.has('comm_artifact') && tools.has('comm_task_wait')) {
      lines.push('上游用 comm_artifact 登记已有任务的产物版本，能交付该版本时声明 ready。下游用 comm_task_wait 为自己的任务登记等待，只指定已登记的产物版本；收到 task.ready 通知后自行决定何时继续。')
    }
    if (tools.has('comm_directory') && tools.has('comm_send')) {
      lines.push('需要请特定岗位协调或行动时，先用 comm_directory 查地址和 canMessage，再用 comm_send。优先用岗位地址。日常用 queue 交付，Codex 桌面可能开一轮。需要主动唤醒 DSH 时用 wake。回执 pending-confirmation 表示等待用户确认发送；以原 operationId 重试可核对结果。')
      lines.push('目录显示 routing.mode=via-project-main 时仍可指定真实收件地址。核心先交给项目主岗；第一跳的确认只说明主岗已收到。')
    }
    if (tools.has('comm_messages') && tools.has('comm_ack')) {
      lines.push('消息由宿主主动交付。需要补查待投时才用 comm_messages({pending:true})；收到 [msg:…] 后按需用 comm_ack 确认。[ntf:…] 是事件挂钩通知，按授权内容处理。')
    }
    const leadsProject = posts.some((post) => post.layer === 'project')
    const leadsSystem = posts.some((post) => post.layer === 'system')
    if (leadsProject && tools.has('comm_send')) {
      lines.push('对星形转投请求，判断是否需要转投；需要时用 comm_send，target 沿用原收件地址，forwardOfMessageId 填原消息 ID。星形项目的工作事件由你集中接收；其他岗位需要知道时，用 comm_send 告知。在混合或网状项目，系统已安排推送的岗位无需重复通知。')
    }
    if (leadsProject && tools.has('comm_create_event_hook') && tools.has('comm_revoke_event_hook')) {
      lines.push('混合或网状项目的主岗可用 comm_create_event_hook 或 comm_revoke_event_hook 管理本项目事件挂钩。默认只挂摘要，需要披露正文时显式选择 body。')
      lines.push('收到带 disclosureId 的外部事件后，用 comm_create_event_hook({targetPostId, disclosureId}) 可以把这条披露挂给本项目岗位，省略 match。')
    }
    if ((leadsProject || leadsSystem) && tools.has('comm_create_event_hook')) {
      lines.push('用 comm_create_event_hook 的 scope={layer:"system"} 为自己正在担任的主岗挂钩体系层披露。')
    }
    if (leadsProject && tools.has('comm_disclose_work_event') && tools.has('comm_revoke_event_disclosure')) {
      lines.push('本项目工作事件经你批准后才进入体系层。知道事件 ID 时用 comm_disclose_work_event，fields 只选可以披露的字段；撤销用 comm_revoke_event_disclosure。')
    }
    if (leadsProject && tools.has('comm_list_requests') && tools.has('comm_answer_request')) {
      lines.push('项目主岗会收到普通岗位原生提问的 [req:…] 通知；用 comm_list_requests 查看本项目待答问题，处理后用 comm_answer_request 回答。不要用普通消息代替回答。')
    }
    if (leadsProject && tools.has('comm_list_approvals') && tools.has('comm_decide_approval')) {
      lines.push('对 [req:…] 标明的审批，用 comm_list_approvals 核对本项目请求，再用 comm_decide_approval。沙箱批准只作用于当前一次原生调用，依据不足时拒绝。向用户提问可以批准转给原会话、拒绝或直接给出结构化答案。')
    }
    if (leadsProject && tools.has('comm_list_post_links') && tools.has('comm_set_post_link')) {
      lines.push('混合拓扑项目要让两个普通岗直接协作时，可用 comm_list_post_links 查看关系，用 comm_set_post_link 授权或撤销双向直连。')
    }
    if (!lines.length) return assembly
    return {
      ...assembly,
      sections: [...assembly.sections, {
        name: 'dsh-domain-bridge:communication',
        text: ['## 岗位通信约定', ...lines.map((line) => `- ${line}`)].join('\n'),
        interpolate: false,
      }],
    }
  })
}
