/**
 * 通信核心 · 错误形状
 *
 * 拒绝是**产品行为**，不是提示文案的艺术：拒绝路径必须零写盘，
 * 回执要带稳定 `reason`（便于 p9 适配器与前端分支）、`hint`（给人看的一句话）与 `status`（HTTP 码）。
 *
 * 约定：
 *   · `reason` 用契约 §13 的英文拒绝码（cross-project-denied / star-session-denied / …）；
 *   · `status` 默认 400；身份类 401/403；不存在 404；冲突/状态不合法 409；账本不可读 503；
 *   · `zeroWrite` 只在“确实是拒绝、且一行都没写”时为 true（服务端自己断言，不靠调用方声明）。
 */

export class CommError extends Error {
  constructor(reason, message, { status = 400, hint = null, zeroWrite, details = null } = {}) {
    super(message || reason)
    this.name = 'CommError'
    this.reason = String(reason || 'error')
    /** p9 的 transport 读 `reason || code` 作为回执码，这里两个都留。 */
    this.code = this.reason
    this.status = status
    this.hint = hint
    // 所有拒绝都在事务内抛出：事务回滚后一行都不落盘，因此默认 zeroWrite=true。
    // （若将来出现“先提交再报错”的路径，必须显式传 zeroWrite:false。）
    this.zeroWrite = zeroWrite !== false
    this.details = details
  }
}

/** 抛一条通信错误。语义同 `throw new CommError(...)`，少写几个字。 */
export function fail(reason, status = 400, message = '', options = {}) {
  throw new CommError(reason, message || reason, { status, ...options })
}

export function isCommError(error) {
  return error instanceof CommError
}

/** 统一的 HTTP 回执体；不泄露堆栈与内部路径。 */
export function errorBody(error) {
  if (isCommError(error)) {
    return {
      ok: false,
      reason: error.reason,
      code: error.reason,
      status: error.status,
      message: error.message,
      hint: error.hint,
      zeroWrite: error.zeroWrite,
      ...(error.details ? { details: error.details } : {}),
    }
  }
  return {
    ok: false,
    reason: 'internal-error',
    code: 'internal-error',
    status: 500,
    message: '通信服务内部错误',
    hint: null,
    zeroWrite: false,
  }
}
