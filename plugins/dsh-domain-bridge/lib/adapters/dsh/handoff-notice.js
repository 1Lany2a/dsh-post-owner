/**
 * ⚠️ 本文件属于 **L3 宿主适配层**（内核解耦 wave5，2026-11-06 从 `lib/core/` 整文件搬来）。
 *
 * 为什么它不在 core：它需要宿主能力（`ctx`），而 `lib/core/` 是**只认账本与规则**的内核。
 * 搬家方式：**纯移动、零逻辑改动**——只重写相对 import 路径，其余逐字保留。
 *
 * 依赖方向：adapters → core 允许；**core → adapters 一行都不许**。
 * 原位置 `lib/core/handoff-notice.js` 保留了一个转发层，等最后的收口波把它删掉。
 */
/**
 * dsh-domain-bridge — 69「交接后通知在跑的人」的广播实现。
 *
 * 缺口的实测来源（2026-10-28）：交接把注册册与交接卡都写了，**但没有任何在跑的负责人收到通知**——
 * 于是它们不知道 lead 换了人，仍把回报投给旧 lead（旧 lead 离线 ⇒ 入队/不可达），人以为"已经派到了"。
 *
 * 做法（用户 2026-10-28 拍板）：**落盘 + followup**，绝不用裸 inject。
 *   · 裸 inject 的坑（实测 2026-10-12）：未读的 inject 在 dsh 退出/重启时被**整体取消**，等于白写；
 *   · 所以先 `appendInboxRecord` 把这条通知**落盘**（dsh 重启也不丢），再 `deliverToAgent(followup)`
 *     真唤醒对方跑一轮；followup 成功就 `updateInboxStatus(delivered)`，失败（对方刚好关窗）就**留在
 *     inbox 里 pending**，等它下次上线（不丢）。
 *
 * 纪律（硬）：
 *   · **永不抛**——交接已经写成功，广播失败只能如实回报，不能让一次成功的交接在宿主眼里变成"工具失败"。
 *   · **零收件人 ⇒ 零写盘**——同项目没有别的在跑负责人时，一个目录/文件都不该因此建出来。
 *   · **离线的负责人不发**（发了也没人看、还会入队堆着）；只发"真在跑"（`isSessionOnline`）的。
 *   · **不发给新 lead 本人、也不发给前任**（前任另有 `notifyPredecessor` 的停机通知，别发两条）。
 *   · 收件范围＝**被交接的那个 key 的项目前缀**（`tixiweihu:system` ⇒ `tixiweihu`），不是"调用者的项目"。
 */
import { shortId, messageOf } from '../../core/shared.js'
import { isSessionOnline } from './host-glue.js'
import {
  domainEnvelope,
  domainMessage,
  deliverToAgent,
  appendInboxRecord,
  updateInboxStatus,
  queuedRecord,
  INBOX_DELIVERED,
} from './messaging.js'

const LAYER_WORD = { system: '体系', project: '项目', domain: '岗位' }

function projectOf(key) {
  const k = String(key ?? '').trim().toLowerCase()
  const i = k.indexOf(':')
  if (i <= 0) return null
  return k.slice(0, i)
}

function getAgent(ctx, id) {
  try {
    const get = ctx && ctx.agents && ctx.agents.get
    if (typeof get === 'function') return get.call(ctx.agents, id) || null
  } catch {
    /* 探不到就当没有活 Agent */
  }
  return null
}

function noticeText({ key, project, layer, newOwnerSessionId, predecessorSessionId, at }) {
  const w = LAYER_WORD[String(layer || '').toLowerCase()] || '岗位'
  const id = String(newOwnerSessionId ?? '').trim()
  const who = id ? shortId(id) || id : '（新负责人）'
  const prev = String(predecessorSessionId ?? '').trim()
  const prevWho = prev ? shortId(prev) || prev : '（前任）'
  const when = at || new Date().toISOString()
  // 第一行必须可行动：谁 → 谁、什么时候；再明确"不用做什么"（否则收件人会以为要行动、来回问）。
  return [
    `【负责人交接通知】${project} 的${w}「${key}」已换人：${prevWho} → ${who}（${when}）`,
    `· 你要做什么：**不用做什么，知晓即可**；有事先找新 lead（会话 id＝${id || '（未知）'}，send target=${id || '…'}）。`,
    `· 这条是自动通知，别回复我。`,
  ].join('\n')
}

/**
 * 交接成功后，向"同项目、在跑"的其余负责人广播「lead 换成谁了」。
 *
 * @param {object} p
 * @param {object} p.ctx                 宿主编排 ctx（只读用 agents.get/list 判在线）
 * @param {object} p.config              插件 config（要 stateDir；domainsFile 供调用方算 duties）
 * @param {string} p.key                 被交接的身份键（`tixiweihu:system` / `misas:asr`）
 * @param {string} p.newOwnerSessionId   新负责人会话 id（不发给它自己）
 * @param {string|null} [p.predecessorSessionId] 前任（已有停机通知，不重复发）
 * @param {Map} p.duties                 `dutiesOf(config)` 的结果：sessionId -> [entry,...]
 * @param {string} [p.layer]             层（system/project/domain，只用于文案）
 * @param {string} [p.label]             信封标签（默认「负责人交接通知」）
 * @returns {{project:string|null, key:string|null, recipients:Array, counts:{total:number,delivered:number,queued:number,failed:number}, error?:string}}
 *          永不抛。零收件人时 `counts.total===0` 且**没有产生任何写盘**。
 */
export function broadcastLeadChange({ ctx, config, key, newOwnerSessionId, predecessorSessionId, duties, layer, label } = {}) {
  const out = {
    project: null,
    key: String(key ?? '') || null,
    recipients: [],
    counts: { total: 0, delivered: 0, queued: 0, failed: 0 },
  }
  try {
    const project = projectOf(key)
    out.project = project
    if (!project) return out

    const stateDir = config && config.stateDir
    const newId = String(newOwnerSessionId ?? '').trim() || null
    const prevId = String(predecessorSessionId ?? '').trim() || null
    const map = duties && typeof duties.get === 'function' ? duties : new Map()

    // ── 收件人：同项目 + 真在跑 + 排除新负责人本人/前任；同一会话只发一次
    const targets = []
    const seen = new Set()
    for (const [sid, list] of map) {
      const id = String(sid ?? '').trim()
      if (!id || id === newId || id === prevId || seen.has(id)) continue
      const rows = Array.isArray(list) ? list : []
      const inProject = rows.some(
        (row) => String(row && row.project ? row.project : '').toLowerCase() === project,
      )
      if (!inProject) continue
      let online = false
      try {
        online = isSessionOnline(ctx, id, null) === true
      } catch {
        online = false
      }
      if (!online) continue // 离线的负责人不发（发了也没人看、还会入队堆着）
      seen.add(id)
      targets.push(id)
    }
    out.counts.total = targets.length
    if (targets.length === 0) return out // 零收件人 ⇒ 零写盘

    const text = noticeText({ key: out.key, project, layer, newOwnerSessionId: newId, predecessorSessionId: prevId, at: new Date().toISOString() })
    for (const sid of targets) {
      const entry = { sessionId: sid, shortId: shortId(sid) || sid, outcome: 'unknown', reason: null }
      try {
        const self = { id: newId, domains: [] }
        const envelope = domainEnvelope({
          self,
          text,
          replyKey: newId ?? '',
          mode: 'followup',
          label: label || '负责人交接通知',
        })
        const record = queuedRecord({
          self,
          key: sid,
          mode: 'followup',
          envelope,
          text,
          replyTo: newId,
          at: new Date().toISOString(),
          pausedByScopes: [],
        })
        // ① 先落盘（dsh 重启也不丢）
        const appended = appendInboxRecord(stateDir, sid, record)
        if (!appended || appended.ok !== true) {
          entry.outcome = 'queue-failed'
          entry.reason = (appended && (appended.reason || appended.error)) || 'queue-failed'
          out.recipients.push(entry)
          out.counts.failed += 1
          continue
        }
        const id = appended.record && appended.record.id
        // ② 再 followup（真唤醒跑一轮）
        const agent = getAgent(ctx, sid)
        if (!agent) {
          // 落盘成功但没有活 Agent（竞态离线）：保持 pending，等它下次上线。
          entry.outcome = 'queued'
          entry.reason = 'target-offline'
          out.recipients.push(entry)
          out.counts.queued += 1
          continue
        }
        let attempt
        try {
          const payload = domainMessage({ self, envelope })
          attempt = deliverToAgent(agent, 'followup', payload)
        } catch (error) {
          attempt = { ok: false, reason: 'followup-threw', error: messageOf(error) }
        }
        if (attempt && attempt.ok === true) {
          try {
            updateInboxStatus(stateDir, sid, id, INBOX_DELIVERED, { deliveredAt: new Date().toISOString() })
          } catch {
            /* 状态写失败不改变"已送达"这个事实（消息确实进了对方 inbox） */
          }
          entry.outcome = 'delivered'
          entry.reason = null
          out.counts.delivered += 1
        } else {
          // followup 失败（对方刚好关窗）：落盘的 pending 不丢，等下次上线。
          entry.outcome = 'queued'
          entry.reason = (attempt && attempt.reason) || 'followup-failed'
          out.counts.queued += 1
        }
        out.recipients.push(entry)
      } catch (error) {
        entry.outcome = 'error'
        entry.reason = messageOf(error)
        out.recipients.push(entry)
        out.counts.failed += 1
      }
    }
  } catch (error) {
    out.error = messageOf(error)
  }
  return out
}

/**
 * 把广播结果压成**一行**中文，供交接/认领回执用。
 * 没有任何收件人时返回 ''（回执不因"没人可通知"多一行，保持既有回执逐字不变）。
 */
export function summarizeBroadcast(notice) {
  if (!notice) return ''
  if (notice.error) return `⚠️ 交接后广播出错（${notice.error}）——交接本身已成功，但这轮没通知到任何人。`
  const c = notice.counts || {}
  const total = Number(c.total) || 0
  if (total === 0) return ''
  const parts = []
  if (Number(c.delivered)) parts.push(`已送达 ${c.delivered}`)
  if (Number(c.queued)) parts.push(`待其上线 ${c.queued}`)
  if (Number(c.failed)) parts.push(`未通知 ${c.failed}`)
  const body = parts.length ? parts.join('、') : '无'
  const tail = Number(c.failed) || Number(c.queued)
    ? '（未送达的已落盘留在其 inbox，对方下次上线/恢复时投递；明细见回执 recipients）'
    : ''
  return `· 交接通知：已向同项目 ${total} 位在跑负责人广播「lead 换成谁了」（${body}）${tail}`
}
