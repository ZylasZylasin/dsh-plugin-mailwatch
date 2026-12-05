/**
 * 投递：把一条提醒送到你选定的会话并唤醒它。
 *
 * 只用宿主公开接口：agents.get / agents.resume / whenIdle / followup。
 * resume 时按会话的 agentPreset 挂载工具层——裸 resume 恢复出来的 agent 只有
 * 基础工具，mail_read 不会存在（这是 conversation-teams 踩过的 P0）。
 *
 * 队列是全局的，每条记录带 accountId，投递到该账号自己配置的目标会话。
 * @module dsh-plugin-mailwatch
 */
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { service } from './caps.js'
import { PENDING_LIMIT } from './store.js'

/** 重试间隔：30s / 2min / 10min / 30min / 2h。 */
export const RETRY_DELAYS = [30_000, 120_000, 600_000, 1_800_000, 7_200_000]
/**
 * 等目标会话空闲的上限。
 *
 * `followup` 自身就会在当前回合结束后排队，所以这里**不需要**等很久：
 * 等 5 分钟才投递，用户看到的就是「邮件到了但半天没提醒」。20 秒后无论
 * 会话在不在忙都直接排进队列，由宿主在回合边界处理。
 */
const IDLE_TIMEOUT_MS = 20_000

function method(target, name) {
  if (target === null || target === undefined) return null
  try {
    const fn = target[name]
    return typeof fn === 'function' ? fn : null
  } catch {
    // agent / 宿主服务可能是 Proxy，读属性会抛。
    return null
  }
}

function safeMessage(error) {
  return String(error?.message || error?.code || error || '未知错误').slice(0, 300)
}

/** 等待会话空闲；超时或宿主没有该方法时不阻断投递（followup 本身会排队）。 */
async function waitIdle(agent, timeoutMs) {
  const whenIdle = method(agent, 'whenIdle')
  if (whenIdle === null) return
  let timer = null
  try {
    await Promise.race([
      whenIdle.call(agent),
      new Promise((resolve) => {
        timer = setTimeout(resolve, timeoutMs)
        timer.unref?.()
      }),
    ])
  } catch {
    // 忙/被取消都不影响 followup 排队，静默继续。
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

export class Notifier {
  /**
   * @param {object} options
   * @param {object} options.ctx 宿主上下文
   * @param {object} options.store 全局 Store（不是单账号视图）
   * @param {object} [options.logger] 宿主 logger
   */
  constructor({ ctx, store, logger, caps }) {
    this.ctx = ctx
    this.store = store
    this.logger = logger
    this.caps = caps ?? {}
    this.chain = Promise.resolve()
    this.timer = null
    this.stopped = false
  }

  /** 持久化一条待投并立刻尝试。返回是否一次送达。 */
  async enqueue(text, meta = {}) {
    const record = {
      id: randomUUID(),
      // Watcher 一定带 accountId；缺省时归到活跃账号，兼容手工调用与旧测试。
      accountId: String(meta.accountId || this.store.activeId() || ''),
      text: String(text || ''),
      createdAt: Date.now(),
      attempts: 0,
      nextAt: 0,
    }
    if (record.text === '') return { ok: false, reason: '空消息' }
    if (record.accountId === '') return { ok: false, reason: '没有可用账号' }
    await this.store.commit((current) => {
      if (current.pending.length >= PENDING_LIMIT) {
        const error = new Error(`待投队列已满（${PENDING_LIMIT} 条），请先在面板里清空`)
        error.code = 'PENDING_FULL'
        throw error
      }
      return { pending: [...current.pending, record] }
    })
    return this.drain()
  }

  /** 串行处理待投队列；一次只跑一个，避免同一会话被并发唤醒。 */
  drain() {
    // 失败也要给出结构化结果：调用方（Watcher.check）靠 ok 判断「有没有送到」，
    // 吞成 undefined 会让面板把一次失败显示成「已提醒」。
    this.chain = this.chain
      .then(() => this.runOnce())
      .catch((error) => ({ ok: false, delivered: 0, failed: 1, error: safeMessage(error) }))
    return this.chain
  }

  async runOnce() {
    if (this.stopped) return { ok: false, reason: 'stopped' }
    const now = Date.now()
    const pending = this.store.load().pending
    let delivered = 0
    let failed = 0
    let dead = 0
    try {
      for (const record of pending) {
        // 死信不参与本轮，也**不计入 failed**：
        // 否则队列里只要躺着一条放弃的记录，之后每次 enqueue 都会返回 ok:false，
        // 面板就会把一封已经送达的新邮件显示成「没送到」。
        if (record.dead === true) {
          dead += 1
          continue
        }
        if (record.nextAt !== undefined && record.nextAt > now) continue
        if (record.attempts >= RETRY_DELAYS.length) {
          // 重试次数用完：标成死信，留在队列里让面板可见、可手动清空。
          dead += 1
          await this.updatePending(record.id, { dead: true })
          continue
        }
        try {
          await this.deliver(record.text, record.accountId)
          await this.removePending(record.id)
          await this.store.patchAccount(record.accountId, { lastNotifyAt: new Date().toISOString() })
          delivered += 1
        } catch (error) {
          failed += 1
          const attempts = (record.attempts || 0) + 1
          const delay = RETRY_DELAYS[Math.min(attempts - 1, RETRY_DELAYS.length - 1)]
          // lastError 记在队列记录上：面板能一眼看出「这条为什么没送到」，
          // 而不是只有一个全局错误（多账号时会被互相覆盖）。
          await this.updatePending(record.id, {
            attempts,
            nextAt: Date.now() + delay,
            lastError: safeMessage(error),
          })
          await this.store.patchAccount(record.accountId, {
            lastError: safeMessage(error),
            lastErrorKind: 'deliver',
          })
          this.logger?.warn?.(`mailwatch: 投递失败（第 ${attempts} 次）：${safeMessage(error)}`)
        }
      }
    } finally {
      // 无论中途哪一步写盘失败，都要重新排上重试定时器，
      // 否则队列会停在「永不再试」的状态里，直到下一封邮件把它叫醒。
      this.armRetry()
    }
    return { ok: failed === 0, delivered, failed, dead }
  }

  updatePending(id, partial) {
    return this.store.commit((current) => ({
      pending: current.pending.map((row) => (row.id === id ? { ...row, ...partial } : row)),
    }))
  }

  removePending(id) {
    return this.store.commit((current) => ({
      pending: current.pending.filter((row) => row.id !== id),
    }))
  }

  /** 队列里还有到点该重试的，就挂一个定时器。 */
  armRetry() {
    if (this.stopped) return
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
    const now = Date.now()
    const due = this.store.load().pending
      .filter((record) => record.dead !== true)
      .filter((record) => (record.attempts || 0) < RETRY_DELAYS.length)
      .map((record) => Number(record.nextAt) || 0)
      .sort((a, b) => a - b)[0]
    // 没有待重试的记录。注意 nextAt 已经过期（重启宿主、定时器被系统回收）
    // 的记录**不能过滤掉**：过滤掉等于把它留在队列里永远不动，面板上一直
    // 挂着「没送到」，要等下一封邮件把队列叫醒才继续——这正是「有新邮件却
    // 一直没送到」的一种表现。过期就立刻来一轮。
    if (due === undefined) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.drain()
    }, Math.max(1_000, due - now))
    this.timer.unref?.()
  }

  /** 解析目标会话：活着直接用，否则按 preset 恢复。 */
  async resolveAgent(sessionId) {
    const agents = service(this.ctx, 'agents') ?? this.ctx?.agents
    const get = method(agents, 'get')
    if (get !== null) {
      try {
        const live = get.call(agents, sessionId)
        if (live) return live
      } catch { /* 继续尝试 resume */ }
    }
    const resume = method(agents, 'resume')
    if (resume === null) throw new Error('宿主未提供 agents.resume，无法唤醒已关闭的会话')
    const options = { resumeSessionId: sessionId }
    const setup = await this.buildSetup(sessionId)
    if (setup !== undefined) options.setup = setup
    let handle
    try {
      handle = await resume.call(agents, options)
    } catch (error) {
      // 最常见的原因就是 targetSessionId 不是宿主里真实存在的会话 id。
      throw new Error(
        `唤醒会话失败（${sessionId.slice(0, 8)}…）：${safeMessage(error)}。`
        + '请确认这个 ID 是宿主里真实存在的会话，或回面板重新点选一次。',
      )
    }
    const after = get !== null ? get.call(agents, sessionId) : null
    const agent = after || handle?.agent || null
    if (!agent) throw new Error('会话已恢复但未注册，需手动打开一次该会话')
    return agent
  }

  /** 按会话的 agentPreset 组装 setup，让恢复出的 agent 带上原工具层。 */
  async buildSetup(sessionId) {
    // 惰性取：宿主服务可能晚于插件就绪，缓存 null 会让被唤醒的会话没有 mail_read。
    const sessionQuery = this.caps?.sessionQuery ?? service(this.ctx, 'sessionQuery')
    const agentPresets = this.caps?.agentPresets ?? service(this.ctx, 'agentPresets')
    const observe = method(sessionQuery, 'observeSession')
    const resolve = method(agentPresets, 'resolve')
    const mount = method(agentPresets, 'mount')
    if (observe === null || resolve === null || mount === null) return undefined
    try {
      const observation = await observe.call(sessionQuery, sessionId, { projectionMode: 'all' })
      const wanted = observation?.projections?.values?.agentPreset
      const composed = await resolve.call(agentPresets, wanted)
      const presetId = composed?.id ?? wanted
      if (!presetId) return undefined
      return async (agentCtx) => { await mount.call(agentPresets, agentCtx, presetId) }
    } catch (error) {
      this.logger?.warn?.(`mailwatch: 读取 preset 失败，退回裸 resume：${safeMessage(error)}`)
      return undefined
    }
  }

  /** 真正投递一条文本。失败抛出，由队列决定是否重试。 */
  async deliver(text, accountId) {
    const account = this.store.account(accountId)
    if (account === null) throw new Error('账号已被删除')
    const sessionId = String(account.targetSessionId || '').trim()
    if (sessionId === '') throw new Error('未选择目标会话')
    const agent = await this.resolveAgent(sessionId)
    await waitIdle(agent, IDLE_TIMEOUT_MS)
    const followup = method(agent, 'followup')
    if (followup === null) throw new Error('目标会话不支持 followup')
    const message = createUserMessage({
      content: [{ type: 'text', text }],
      // session format v4 只接受 producer-owned kind（`plugin:<name>`）。
      // 旧写法 {kind:'plugin', plugin:'mailwatch'} 是 v3 的 wrapper，v4 在采纳
      // 该消息时抛 "format v4 message requires a producer-owned source kind"，
      // 被 dsh-agent-loop 包成 code:'UNKNOWN'，界面显示为「本轮运行失败」。
      source: { kind: 'plugin:mailwatch' },
    })
    await followup.call(agent, message)
  }

  /** 清空待投队列（含死信）。面板上的「清空」按钮走这里。 */
  async clearPending() {
    await this.store.commit(() => ({ pending: [] }))
    if (this.timer !== null) { clearTimeout(this.timer); this.timer = null }
  }

  stop() {
    this.stopped = true
    if (this.timer !== null) {
      clearTimeout(this.timer)
      this.timer = null
    }
  }
}
