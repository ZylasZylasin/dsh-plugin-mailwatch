/**
 * 收件箱守望：IDLE 推送 + 60 秒心跳，断线退避重连。
 *
 * 状态机：idle → connecting → watching → (backoff ⇄ connecting) / halted
 * halted 只给认证类错误用：授权码错和 Unsafe Login 绝不能被自动重试，否则就是
 * 拿账号 IP 去撞网易风控。
 * @module dsh-plugin-mailwatch
 */
import { classifyError } from './imap.js'
import { scoreMail } from './priority.js'
import { formatAlert, formatFrom, formatTime, ALERT_MAX_ITEMS } from './format.js'
import { resolveAuthCode } from './store.js'

const HEARTBEAT_MS = 60_000
const DEBOUNCE_MS = 1_500
const BACKOFF_MS = [5_000, 15_000, 60_000, 300_000]
const DEDUPE_LIMIT = 500
/** 单次检查最多拉多少封；超出部分留给下一次心跳继续追。 */
const MAX_BATCH = 200
/**
 * 临时连接的空闲复用窗口。
 *
 * 断线重连期间（长连接已断、退避定时器还没到），AI 可能连续调 mail_list /
 * mail_read。每次调用都新建一次 IMAP 登录，在 163 侧看起来就是异常客户端，
 * 最容易触发风控。5 秒内复用同一条临时连接，空闲 5 秒后主动断开。
 */
const BORROW_IDLE_MS = 5_000

export class Watcher {
  /**
   * @param {object} options
   * @param {object} options.ctx
   * @param {object} options.store 该账号的 AccountView（接口与旧 Store 一致）
   * @param {object} options.notifier
   * @param {object} [options.logger]
   * @param {{get:(address:string)=>string}} [options.credentials] 钥匙串
   * @param {(config: object) => object} options.createClient 连接工厂（测试可替换）
   */
  constructor({ ctx, store, notifier, logger, credentials, createClient }) {
    this.ctx = ctx
    this.store = store
    this.notifier = notifier
    this.logger = logger
    this.credentials = credentials ?? null
    this.createClient = createClient
    this.client = null
    this.state = 'idle'
    this.stopped = true
    this.checking = false
    // exists 事件如果在检查期间到达，不能直接丢掉——否则新邮件要等下一次心跳
    //（最多 60 秒）才被发现。置位后在本轮 finally 里补跑一次。
    this.pendingCheck = false
    this.connecting = false
    this.starting = null
    this.recovering = false
    this.backoffIndex = 0
    this.heartbeat = null
    this.debounce = null
    this.reconnectTimer = null
    this.delivered = []
    this.lastReason = ''
    // 临时连接（工具调用借用）与其空闲计时器
    this.borrowed = null
    this.borrowTimer = null
    this.borrowChain = null
  }

  /** 该账号 id，投递队列按它归类。 */
  get accountId() {
    return this.store?.id ?? ''
  }

  /** 是否处于运行态（stop 之后为 false，但工具借用仍可用）。 */
  get running() {
    return this.stopped === false
  }

  /** 解析授权码：环境变量 > 钥匙串 > 状态文件。 */
  authCodeOf(config) {
    const lookup = this.credentials !== null && this.credentials !== undefined
      ? () => this.credentials.get(String(config.address || '').trim())
      : undefined
    return resolveAuthCode(config.authCode, lookup)
  }

  get status() {
    return {
      state: this.state,
      reason: this.lastReason,
    }
  }

  setState(state, reason = '') {
    if (this.state === state && reason === this.lastReason) return
    this.state = state
    this.lastReason = reason
    // 状态落盘失败不能影响连接本身，也不能变成未处理的 rejection。
    Promise.resolve(this.store.setStatus(state, reason ? { lastError: reason } : {})).catch(() => {})
  }

  /** 按当前配置启动（或重启）。串行化：连点保存不会并发建连。 */
  async start() {
    const run = (this.starting ?? Promise.resolve()).then(() => this.runStart())
    this.starting = run.then(() => undefined, () => undefined)
    return run
  }

  async runStart() {
    await this.stop(false)
    this.stopped = false
    this.backoffIndex = 0
    const config = this.store.read()
    if (!config.enabled) {
      this.setState('idle')
      return
    }
    if (String(config.address || '').trim() === '') {
      this.setState('halted', '未填写邮箱地址')
      await this.store.setError('config', '未填写邮箱地址')
      return
    }
    await this.connect()
  }

  async stop(updateState = true) {
    this.stopped = true
    this.recovering = false
    this.pendingCheck = false
    if (this.heartbeat !== null) { clearInterval(this.heartbeat); this.heartbeat = null }
    if (this.debounce !== null) { clearTimeout(this.debounce); this.debounce = null }
    if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    if (this.borrowTimer !== null) { clearTimeout(this.borrowTimer); this.borrowTimer = null }
    await this.dropBorrowed()
    await this.closeClient()
    if (updateState) this.setState('idle')
  }

  async closeClient() {
    const client = this.client
    this.client = null
    if (client === null) return
    try { await client.logout() } catch { /* 已断开 */ }
  }

  armHeartbeat() {
    if (this.heartbeat !== null) clearInterval(this.heartbeat)
    this.heartbeat = setInterval(() => { void this.check() }, HEARTBEAT_MS)
    this.heartbeat.unref?.()
  }

  scheduleCheck() {
    if (this.stopped) return
    if (this.debounce !== null) clearTimeout(this.debounce)
    // 一次取信常伴随多条 exists，合并成一次检查。
    this.debounce = setTimeout(() => {
      this.debounce = null
      void this.check()
    }, DEBOUNCE_MS)
    this.debounce.unref?.()
  }

  backoff() {
    if (this.stopped) return
    const delay = BACKOFF_MS[Math.min(this.backoffIndex, BACKOFF_MS.length - 1)]
    this.backoffIndex += 1
    this.setState('backoff', `连接中断，${Math.round(delay / 1000)} 秒后重连`)
    if (this.reconnectTimer !== null) clearTimeout(this.reconnectTimer)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.connect()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  /** 认证类错误：停下来并把修法写清楚。 */
  async halt(info) {
    this.stopped = true
    if (this.heartbeat !== null) { clearInterval(this.heartbeat); this.heartbeat = null }
    await this.closeClient()
    this.setState('halted', info.message)
    await this.store.setError(info.kind, info.message)
    this.logger?.warn?.(`mailwatch: 停止监听（${info.kind}）：${info.message}`)
  }

  /**
   * 连接不可用时的统一恢复入口：去抖后走退避重连。
   * onError / onClose / check 失败都汇到这里，避免三处各自 close+backoff。
   */
  scheduleRecover() {
    if (this.stopped || this.recovering) return
    this.recovering = true
    // 必须清掉可能已存在的重连定时器：这个字段同时被 backoff() 使用，
    // 直接覆盖句柄会让旧定时器变成「没人管但还会fire」，多登一次 163。
    if (this.reconnectTimer !== null) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null }
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.recovering = false
      void this.closeClient().then(() => this.backoff())
    }, 300)
    this.reconnectTimer.unref?.()
  }

  async connect() {
    if (this.stopped) return
    // 防重入：心跳、exists 去抖、手点「立即检查」可能同时触发 connect，
    // 没有这把锁就会建出两条 IMAP 连接，其中一条永远没人 logout。
    if (this.connecting) return
    this.connecting = true
    try {
      await this.runConnect()
    } finally {
      this.connecting = false
    }
  }

  async runConnect() {
    const config = this.store.read()
    const auth = this.authCodeOf(config)
    if (auth.value === '') {
      await this.halt({ kind: 'config', message: '未填写客户端授权码' })
      return
    }
    this.setState('connecting')
    const client = this.createClient({
      host: config.host || 'imap.163.com',
      port: Number(config.port) || 993,
      address: String(config.address || '').trim(),
      authCode: auth.value,
      logger: this.logger,
      onExists: () => this.scheduleCheck(),
      onClose: () => {
        if (this.stopped) return
        // 连接掉了：走退避重连，不在这里直接 check。
        this.scheduleRecover()
      },
      onError: (error) => {
        const info = classifyError(error)
        this.logger?.warn?.(`mailwatch: IMAP 连接错误（${info.kind}）：${info.message}`)
        // 认证类错误交给 check 里的分类去 halt；这里只处理连接层面的坏掉。
        // 有些 socket 错误不会伴随 close 事件，连接会僵在那里，必须主动收拾。
        if (info.retry && this.client !== null && this.client.usable !== true) this.scheduleRecover()
      },
    })
    this.client = client
    try {
      await client.connect()
      await client.openInbox()
      if (this.stopped) { await this.closeClient(); return }
      this.setState('watching')
      this.backoffIndex = 0
      await this.store.clearError()
      this.armHeartbeat()
      await this.check({ initial: true })
    } catch (error) {
      // 失败时 client 可能留下一个半开的 socket，必须显式关掉。
      await this.closeClient()
      const info = classifyError(error)
      if (info.retry) {
        this.logger?.warn?.(`mailwatch: 连接失败，稍后重试：${info.message}`)
        this.backoff()
      } else {
        await this.halt(info)
      }
    }
  }

  /** 现在检查一次；工具与面板按钮也走这里。 */
  async check(options = {}) {
    // 锁必须在任何 await 之前拿到：否则并发的两次 check 会各自 connect 一次。
    if (this.checking) {
      this.pendingCheck = true
      return { skipped: true, reason: '正在检查中，稍后自动补跑一次' }
    }
    this.checking = true
    try {
      // 账号被停用时不允许有任何后台收信行为：面板的「立即检查」、
      // 残留的心跳定时器都不能绕过这个开关。
      if (this.store.read().enabled !== true) return { skipped: true, reason: '账号未启用' }
      if (this.client === null) {
        if (!this.stopped) await this.connect()
        if (this.client === null) {
          return {
            skipped: true,
            reason: this.stopped
              ? (this.state === 'halted'
                ? `监听已停止${this.lastReason ? '：' + this.lastReason : ''}`
                : '账号未启用')
              : '连接尚未就绪，稍后再试',
          }
        }
      }
      const status = await this.client.status()
      await this.store.patch({ lastCheckAt: new Date().toISOString() })
      const config = this.store.read()
      const cursor = config.cursor

      // 每次检查都把「服务器怎么说 / 本地记到哪 / 实际问到什么」一起带回去。
      // 面板和诊断靠这组数字定位问题，不再只给一句「没有新邮件」。
      const evidence = {
        server: {
          uidNext: status.uidNext,
          uidValidity: status.uidValidity,
          messages: status.messages,
          unseen: status.unseen,
        },
        cursor: { uidValidity: cursor.uidValidity, lastUid: cursor.lastUid },
        searched: null,
        fetched: 0,
        uids: [],
      }

      // 邮箱被重建（UIDVALIDITY 变了）或首次运行：只记基线，不补发历史。
      if (!cursor.uidValidity || cursor.uidValidity !== status.uidValidity) {
        const baseline = Math.max(0, status.uidNext - 1)
        await this.store.setCursor({ uidValidity: status.uidValidity, lastUid: baseline })
        return { baseline: true, newCount: 0, uidNext: status.uidNext, evidence }
      }

      const from = cursor.lastUid + 1
      const canSearch = typeof this.client.searchFrom === 'function'
      const canFetchUids = typeof this.client.fetchUids === 'function'

      // ---- 第一步：问服务器「这个区间里真实存在哪些 UID」----
      // 不再用 UIDNEXT 推算区间：UIDNEXT 不保证区间内每封都存在，也不保证
      // 每条连接上每次 STATUS 都刷新。一旦它不刷新，推算出来的区间就是空的，
      // 于是一封真实存在的邮件被判成「没有新邮件」。
      let uids = null
      let searchError = ''
      if (canSearch) {
        try {
          uids = await this.client.searchFrom(from)
        } catch (error) {
          // SEARCH 不可用（服务器拒绝 / 能力缺失）：退回 UIDNEXT 区间法。
          // 不把这一步的失败升级成整次检查失败，否则会陷入「退避重连」循环。
          searchError = String(error?.message || error)
          this.logger?.warn?.(`mailwatch: UID SEARCH 不可用，回退 UIDNEXT 区间：${searchError}`)
          uids = null
        }
      }
      if (uids === null) {
        // 兼容只实现 fetchRange 的旧客户端、测试桩，以及 SEARCH 不可用的服务器。
        const to = Math.min(status.uidNext - 1, from + MAX_BATCH - 1)
        uids = to >= from ? Array.from({ length: to - from + 1 }, (_, i) => from + i) : []
        evidence.mode = 'uidnext'
      } else {
        evidence.mode = 'search'
      }
      evidence.searchError = searchError
      evidence.searched = uids.length

      if (uids.length === 0) {
        // SEARCH 是权威：这个区间里服务器确实没有邮件。
        // 这时把游标推到 UIDNEXT-1 是安全的——那些号确实不存在。
        const next = Math.max(cursor.lastUid, status.uidNext - 1)
        if (next !== cursor.lastUid) {
          await this.store.setCursor({ uidValidity: status.uidValidity, lastUid: next })
        }
        const note = evidence.mode === 'uidnext'
          ? (status.uidNext > from
            ? `按 UIDNEXT 估算还有 ${status.uidNext - from} 个号，但一封都没取到；`
              + 'UID SEARCH 也不可用，无法进一步确认。'
            : '')
          : (status.uidNext > from
            ? `UIDNEXT 已到 ${status.uidNext}，但 INBOX 里查不到 UID ${from} 起的邮件`
              + '（可能被服务端规则移到了「广告邮件 / 订阅邮件」等其它文件夹）。'
            : '')
        return { newCount: 0, uidNext: status.uidNext, evidence, note }
      }

      const batch = uids.slice(0, MAX_BATCH)
      evidence.uids = batch.slice(0, 10)

      // ---- 第二步：按真实 UID 取信封 ----
      const mails = canFetchUids
        ? await this.client.fetchUids(batch)
        : await this.client.fetchRange(batch[0], batch[batch.length - 1])
      evidence.fetched = mails.length

      if (mails.length === 0) {
        // 服务器说有、却一封都取不到：绝不能推进游标。
        // 推了就等于把这批邮件永久跳过，用户只会看到「没有新邮件」。
        return {
          error: `服务器报告 ${batch.length} 封新邮件（UID ${batch[0]}–${batch[batch.length - 1]}），`
            + '但 FETCH 一封都没取到。游标已保留，下一轮会重试；'
            + '若持续出现，请点「诊断」把这段结果发给插件作者。',
          kind: 'fetch-empty',
          newCount: 0,
          uidNext: status.uidNext,
          evidence,
        }
      }

      const fresh = mails.filter((mail) => !this.delivered.includes(mail.uid))
      // 游标推进到本批服务器真实存在的最大 UID，而不是 UIDNEXT-1。
      const reached = batch[batch.length - 1]
      // SEARCH 路径下 uids 是完整列表，截断即表示还有下一批；
      // 兼容路径下 uids 是按 UIDNEXT 生成的区间，得比 UIDNEXT 才知道有没有剩。
      const more = evidence.mode === 'search'
        ? uids.length > batch.length
        : reached < status.uidNext - 1

      if (fresh.length === 0) {
        // 这批之前都入过队（内存去重表命中），只推进游标。
        await this.store.setCursor({ uidValidity: status.uidValidity, lastUid: reached })
        if (more) this.scheduleCheck()
        return { newCount: 0, uidNext: status.uidNext, more, evidence }
      }

      const scored = fresh.map((mail) => {
        const { p, why } = scoreMail(mail, {
          keywords: config.keywords,
          whitelist: config.whitelist,
          selfAddresses: [config.address],
        })
        return { ...mail, p, why }
      })

      // 入队成功才推进游标。
      // 反过来（先推游标再入队）一旦入队失败，这批邮件就永远找不回来了。
      // 入队 = 正文已持久化到 pending，之后投递失败由队列重试，不会重复注入。
      // 一条消息最多装 ALERT_MAX_ITEMS 封；超出的另起一条，绝不丢信。
      let queued = 0
      // 投递结果：入队成功不等于送达。面板要能分清「没有新邮件」和
      // 「有新邮件但提醒没送到」，否则用户只会看到「新增 N 封」却没等到 AI。
      let delivery = null
      for (let at = 0; at < scored.length; at += ALERT_MAX_ITEMS) {
        const text = formatAlert(scored.slice(at, at + ALERT_MAX_ITEMS))
        if (text === '') continue
        try {
          const result = await this.notifier.enqueue(text, { accountId: this.accountId })
          queued += 1
          if (result !== undefined && result !== null && result.ok === false) {
            delivery = {
              ok: false,
              delivered: Number(result.delivered) || 0,
              failed: Number(result.failed) || 0,
              dead: Number(result.dead) || 0,
            }
          }
        } catch (error) {
          this.logger?.warn?.(`mailwatch: 排队投递失败：${String(error?.message || error)}`)
          await this.store.setError('deliver', String(error?.message || error))
          // 已入队的那部分记进内存去重表，下一轮从断点继续，不重复提醒。
          for (let done = 0; done < at; done += 1) this.remember(scored[done].uid)
          return {
            newCount: fresh.length,
            queued,
            pendingCursor: true,
            error: String(error?.message || error),
            uidNext: status.uidNext,
            evidence,
          }
        }
      }

      await this.store.setCursor({ uidValidity: status.uidValidity, lastUid: reached })
      for (const mail of fresh) this.remember(mail.uid)
      if (more) this.scheduleCheck()

      // 面板的「最近到达」：只留最新 10 条，最新的排最前。
      // 写失败不能影响主流程（游标已推进，丢了摘要也不影响收信）。
      try {
        await this.store.pushRecent(fresh.slice(-10).map((mail) => ({
          uid: mail.uid,
          p: mail.p,
          from: formatFrom(mail.from),
          subj: mail.subject || '(无主题)',
          at: formatTime(mail.date),
        })))
      } catch (error) {
        this.logger?.warn?.(`mailwatch: 记录最近到达失败：${String(error?.message || error)}`)
      }

      return {
        newCount: fresh.length,
        queued,
        delivery,
        more,
        uidNext: status.uidNext,
        initial: options.initial === true,
        evidence,
      }
    } catch (error) {
      const info = classifyError(error)
      if (info.retry) {
        this.logger?.warn?.(`mailwatch: 检查失败：${info.message}`)
        await this.store.setError(info.kind, info.message)
        this.scheduleRecover()
      } else {
        await this.halt(info)
      }
      return { error: info.message, kind: info.kind }
    } finally {
      this.checking = false
      if (this.pendingCheck === true) {
        this.pendingCheck = false
        if (!this.stopped) {
          // 50ms 后再进一次：让出当前调用栈，同时保证「刚到的邮件」很快被发现。
          const timer = setTimeout(() => { void this.check() }, 50)
          timer.unref?.()
        }
      }
    }
  }


  /**
   * 强制把最近 N 封重新提醒一次：忽略游标、不推进游标。
   *
   * 用途很具体：用户确认邮箱里躺着那封测试邮件，但 AI 没反应。
   * 这一步绕过「有没有新邮件」的判定，直接把「发现 → 入队 → 投递」
   * 跑一遍——成功就说明收信链路是通的，失败就当场给出失败原因。
   */
  async recheckLatest(count = 20) {
    if (this.checking) {
      this.pendingCheck = true
      return { skipped: true, reason: '正在检查中，稍后再点一次' }
    }
    this.checking = true
    try {
      if (this.store.read().enabled !== true) return { skipped: true, reason: '账号未启用' }
      if (this.client === null) {
        if (!this.stopped) await this.connect()
        if (this.client === null) {
          return { skipped: true, reason: this.stopped ? '监听已停止' : '连接尚未就绪' }
        }
      }
      const status = await this.client.status()
      const want = Math.max(1, Math.min(200, Number(count) || 20))
      let uids = []
      if (typeof this.client.searchFrom === 'function') {
        const from = Math.max(1, status.uidNext - want)
        uids = (await this.client.searchFrom(from)).slice(-want)
      }

      if (uids.length === 0) {
        return {
          forced: true,
          newCount: 0,
          note: '最近没有可重新提醒的邮件（收件箱是空的，或 UIDNEXT 还是 1）。',
        }
      }

      const mails = typeof this.client.fetchUids === 'function'
        ? await this.client.fetchUids(uids)
        : await this.client.fetchRange(uids[0], uids[uids.length - 1])
      if (mails.length === 0) {
        return {
          forced: true,
          newCount: 0,
          error: `取不到最近 ${uids.length} 封邮件的信封（UID ${uids[0]}–${uids[uids.length - 1]}）。`
            + '连接可能不稳，稍后再试。',
          kind: 'fetch-empty',
        }
      }

      const config = this.store.read()
      const scored = mails.map((mail) => {
        const { p, why } = scoreMail(mail, {
          keywords: config.keywords,
          whitelist: config.whitelist,
          selfAddresses: [config.address],
        })
        return { ...mail, p, why }
      })

      let queued = 0
      let delivery = null
      for (let at = 0; at < scored.length; at += ALERT_MAX_ITEMS) {
        const text = formatAlert(scored.slice(at, at + ALERT_MAX_ITEMS))
        if (text === '') continue
        try {
          const result = await this.notifier.enqueue(text, { accountId: this.accountId })
          queued += 1
          if (result !== undefined && result !== null && result.ok === false) {
            delivery = {
              ok: false,
              delivered: Number(result.delivered) || 0,
              failed: Number(result.failed) || 0,
              dead: Number(result.dead) || 0,
            }
          }
        } catch (error) {
          return {
            forced: true,
            newCount: mails.length,
            queued,
            error: String(error?.message || error),
          }
        }
      }

      // 只记去重表，不动游标：正常收信节奏不受这次手动操作影响。
      for (const mail of mails) this.remember(mail.uid)

      return {
        forced: true,
        newCount: mails.length,
        queued,
        delivery,
        uids: uids.slice(-10),
      }
    } catch (error) {
      const info = classifyError(error)
      if (info.retry) this.scheduleRecover()
      return { forced: true, error: info.message, kind: info.kind }
    } finally {
      this.checking = false
    }
  }

  remember(uid) {
    if (this.delivered.includes(uid)) return
    this.delivered.push(uid)
    if (this.delivered.length > DEDUPE_LIMIT) this.delivered.shift()
  }

  /**
   * 借一条连接执行只读操作。
   *
   * 1. 长连接在，直接复用（最常见）。
   * 2. 长连接断了但重连还没到点：5 秒内复用同一条临时连接。
   *    没有这个窗口时，AI 连调三次工具就会向 163 登录三次。
   * 3. 都没有才新建，并在空闲 5 秒后主动 logout。
   *
   * 建连走 borrowChain 串行化：并发的三次调用只会真的建一条。
   */
  async withClient(fn) {
    if (this.client !== null) return fn(this.client)
    if (this.borrowed !== null && this.borrowed.usable === true) {
      this.armBorrowIdle()
      return fn(this.borrowed)
    }
    const previous = this.borrowChain ?? Promise.resolve()
    const run = previous.then(() => this.openBorrowed(), () => this.openBorrowed())
    this.borrowChain = run.then(() => undefined, () => undefined)
    const client = await run
    try {
      return await fn(client)
    } finally {
      this.armBorrowIdle()
    }
  }

  async openBorrowed() {
    // 排队期间可能已有别的调用建好了，直接复用。
    if (this.borrowed !== null && this.borrowed.usable === true) return this.borrowed
    const config = this.store.read()
    const auth = this.authCodeOf(config)
    if (auth.value === '') throw new Error('未配置客户端授权码')
    const client = this.createClient({
      host: config.host || 'imap.163.com',
      port: Number(config.port) || 993,
      address: String(config.address || '').trim(),
      authCode: auth.value,
      logger: this.logger,
    })
    try {
      await client.connect()
      await client.openInbox()
    } catch (error) {
      try { await client.logout() } catch { /* 半开连接也要关掉 */ }
      throw error
    }
    this.borrowed = client
    this.armBorrowIdle()
    return client
  }

  /** 续命：每次工具调用结束都重置空闲计时。 */
  armBorrowIdle() {
    if (this.borrowTimer !== null) clearTimeout(this.borrowTimer)
    this.borrowTimer = setTimeout(() => {
      this.borrowTimer = null
      void this.dropBorrowed()
    }, BORROW_IDLE_MS)
    this.borrowTimer.unref?.()
  }

  async dropBorrowed() {
    const client = this.borrowed
    this.borrowed = null
    if (client === null) return
    try { await client.logout() } catch { /* 已经断了 */ }
  }
}
