/**
 * IMAP 连接封装（163 / Coremail）。只做「连上、取信、读正文、标已读」，不发信。
 *
 * 两个 163 相关的硬约束：
 *   1. 必须用客户端授权码，不能用登录密码；
 *   2. 服务器广告 ID 能力时必须在认证前后发送 RFC 2971 ID，否则 SELECT 会返回
 *      `Unsafe Login`。imapflow 在 capabilities 含 ID 时会自动发，这里显式给出
 *      clientInfo，避免默认标识被网易判为不可信客户端。
 * @module dsh-plugin-mailwatch
 */

const HEADER_KEYS = [
  'x-priority',
  'x-msmail-priority',
  'importance',
  'priority',
  'precedence',
  'list-unsubscribe',
  'list-id',
  'auto-submitted',
]

const CAMEL = {
  'x-priority': 'xPriority',
  'x-msmail-priority': 'xMsmailPriority',
  importance: 'importance',
  priority: 'priority',
  precedence: 'precedence',
  'list-unsubscribe': 'listUnsubscribe',
  'list-id': 'listId',
  'auto-submitted': 'autoSubmitted',
}

/** 单封邮件正文的最大读取体积；超过只返回元数据，避免几十 MB 的附件撑爆内存。 */
const MAX_SOURCE_BYTES = 12 * 1024 * 1024

/** 给可能挂起的网络操作加超时；launch 是返回 Promise 的函数。 */
async function withTimeout(launch, ms, label) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超时（${ms}ms）`)), ms)
    timer.unref?.()
  })
  try {
    return await Promise.race([Promise.resolve().then(launch), timeout])
  } finally {
    if (timer !== null) clearTimeout(timer)
  }
}

/** 把错误分成三类：认证类不重试，网络类退避重试。 */
export function classifyError(error) {
  const text = [
    error?.message,
    error?.code,
    error?.responseText,
    error?.serverResponseCode,
  ].filter(Boolean).join(' ')
  if (/unsafe\s*login/i.test(text)) {
    return {
      kind: 'unsafe-login',
      retry: false,
      message: '网易返回 Unsafe Login：账号侧 IMAP 安全策略拦截了本次登录。'
        + '请确认使用的是客户端授权码（不是登录密码），并确认账号已开启 IMAP。',
    }
  }
  if (/AUTHENTICATIONFAILED|LOGIN failed|authentication|invalid credentials|authorization/i.test(text)) {
    return {
      kind: 'auth',
      retry: false,
      message: '登录失败：请确认「设置 → POP3/SMTP/IMAP」已开启，且填的是客户端授权码而不是登录密码。',
    }
  }
  if (/ENOTFOUND|ECONNREFUSED|ETIMEDOUT|ECONNRESET|EAI_AGAIN|EPIPE|socket|timeout|closed/i.test(text)) {
    return { kind: 'network', retry: true, message: `网络或连接中断：${text.slice(0, 200)}` }
  }
  return { kind: 'unknown', retry: true, message: text.slice(0, 300) || '未知错误' }
}

/** 解析 FETCH 回来的原始头块（已折叠的续行需要先展开）。 */
export function parseHeaderBlock(buffer) {
  if (buffer === undefined || buffer === null) return {}
  const raw = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer)
  const unfolded = raw.replace(/\r?\n[ \t]+/g, ' ')
  const out = {}
  for (const line of unfolded.split(/\r?\n/)) {
    const at = line.indexOf(':')
    if (at <= 0) continue
    const key = line.slice(0, at).trim().toLowerCase()
    if (!CAMEL[key]) continue
    out[CAMEL[key]] = line.slice(at + 1).trim()
  }
  return out
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

/** imapflow 的 flags 是 Set<string>，不是数组。 */
export function flagsToArray(flags) {
  if (flags instanceof Set) return [...flags].map((flag) => String(flag))
  if (Array.isArray(flags)) return flags.map((flag) => String(flag))
  return []
}

/** 一个账号一条连接；imapflow 实例不能重连，断开后由 Watcher 重建。 */
export class MailClient {
  constructor(options) {
    this.options = options
    this.client = null
    this.mailbox = null
    // 断开连接的超时；测试可传入更短的值。
    this.logoutTimeoutMs = Number(options.logoutTimeoutMs) || 5_000
  }

  get usable() {
    return this.client !== null && this.client.usable === true
  }

  /** 建连并完成认证。失败直接抛，由上层分类处理。 */
  async connect() {
    let ImapFlow
    try {
      ({ ImapFlow } = await import('imapflow'))
    } catch (error) {
      const hint = new Error(
        '缺少依赖 imapflow：请在插件目录执行 npm install --omit=dev（或重新用 npm/GitHub 方式安装本插件）。'
        + `原始错误：${error?.message || error}`,
      )
      hint.kind = 'dependency'
      throw hint
    }
    const { host, port, address, authCode } = this.options
    const client = new ImapFlow({
      host,
      port: Number(port) || 993,
      secure: true,
      auth: { user: address, pass: authCode },
      clientInfo: {
        name: 'DSH MailWatch',
        version: '1.2.3',
        vendor: 'dsh-plugin-mailwatch',
        'support-url': 'https://github.com/',
      },
      logger: false,
      emitLogs: false,
      disableAutoIdle: false,
    })
    // 没有 error 监听器时，socket 级错误会冒成未捕获异常，直接打死宿主进程。
    client.on('error', (error) => this.options.onError?.(error))
    client.on('close', () => this.options.onClose?.())
    client.on('exists', (data) => this.options.onExists?.(data))
    try {
      await client.connect()
    } catch (error) {
      // 认证失败/网络断开时 imapflow 内部可能留下半开的 socket。
      // 不关掉就会在每次重连时累积一条永远不会被回收的连接。
      try { client.close() } catch { /* 已经关了 */ }
      throw error
    }
    this.client = client
    return client
  }

  async openInbox() {
    if (this.client === null) throw new Error('mailwatch: 未连接')
    this.mailbox = await this.client.mailboxOpen('INBOX')
    if (this.mailbox?.uidValidity !== undefined) {
      this.mailbox.uidValidity = String(this.mailbox.uidValidity)
    }
    return this.mailbox
  }

  /** UIDNEXT / UIDVALIDITY，兼作心跳。 */
  async status() {
    if (this.client === null) throw new Error('mailwatch: 未连接')
    const result = await this.client.status('INBOX', {
      uidNext: true,
      uidValidity: true,
      messages: true,
      unseen: true,
    })
    // imapflow 在邮箱不可选时返回 false，而不是抛错。这里必须显式失败，
    // 否则 uidNext 会静默变成 0，游标算错后可能重复或漏掉整段邮件。
    if (result === false || result === null || result === undefined) {
      throw new Error('STATUS INBOX 返回空结果（邮箱可能不可选）')
    }
    return {
      uidNext: Number(result?.uidNext) || 0,
      uidValidity: String(result?.uidValidity ?? ''),
      messages: Number(result?.messages) || 0,
      unseen: Number(result?.unseen) || 0,
    }
  }

  /**
   * 实证用：把最近几封邮件的「序号 seq」与「服务器 UID」并排取回来。
   *
   * 只为一件事：证明推送里的 `uid=` 到底是哪一种编号。
   * 这里刻意用**序号范围**取信（`from:total`，不带 uid 选项），再让服务器把
   * UID 作为属性带回来——同一条 FETCH 里同时拿到 seq 和 uid，两者对照一目了然。
   * 如果 uid 是 1、2、3 这种小整数且与 seq 相同，说明服务器 UID 空间是顺序的；
   * 如果 uid 是 987654321 这种大数而 seq 是 3，那就是 UID 本身就这么编号，
   * 「实际 uid=3」其实是序号。
   */
  async probeLatest(count = 3) {
    if (this.client === null) throw new Error('mailwatch: 未连接')
    const want = Math.max(1, Math.min(10, Number(count) || 3))
    const status = await this.status()
    const total = status.messages
    const latest = []
    if (total > 0) {
      const from = Math.max(1, total - want + 1)
      for await (const message of this.client.fetch(`${from}:${total}`, {
        uid: true,
        envelope: true,
      })) {
        latest.push({
          seq: Number(message.seq),
          uid: Number(message.uid),
          subject: message.envelope?.subject || '',
        })
      }
      latest.sort((a, b) => a.seq - b.seq)
    }
    return { status, latest }
  }

  /** 把一条 FETCH 结果归一成插件内部结构。 */
  normalizeMessage(message) {
    const from = message.envelope?.from?.[0]
    return {
      uid: Number(message.uid),
      subject: message.envelope?.subject || '',
      from: { name: from?.name || '', address: from?.address || '' },
      to: (message.envelope?.to || []).map((row) => ({ name: row?.name || '', address: row?.address || '' })),
      cc: (message.envelope?.cc || []).map((row) => ({ name: row?.name || '', address: row?.address || '' })),
      date: message.envelope?.date || new Date(),
      flags: flagsToArray(message.flags),
      headers: parseHeaderBlock(message.headers),
    }
  }

  /**
   * 问服务器「从 fromUid 起，INBOX 里真实存在哪些 UID」。
   *
   * 这是判定「有没有新邮件」的依据，刻意不用 STATUS 的 UIDNEXT 去推算区间：
   * UIDNEXT 只是「下一个将要分配的号」，它既不保证区间内每封都存在，
   * 也不保证每条连接上每次都刷新。用 UID SEARCH 拿实际列表，才能把
   * 「确实没有新邮件」和「UIDNEXT 说有两个、但根本取不到」区分开——
   * 后者以前会被静默跳过（游标照样前进），正是「明明收到了却说没有新邮件」。
   */
  async searchFrom(fromUid) {
    if (this.client === null) throw new Error('mailwatch: 未连接')
    const from = Math.max(1, Number(fromUid) || 1)
    const found = await this.client.search({ uid: `${from}:*` }, { uid: true })
    // ⚠️ imapflow 在服务器 NO/BAD 时返回 false，不是空数组。
    // 把 false 当成「没有新邮件」正是静默丢信的经典写法，这里必须抛出去，
    // 让上层退回 UIDNEXT 区间法（或至少保留游标），而不是直接判空。
    if (found === false) {
      throw new Error('服务器拒绝了 UID SEARCH（返回 NO/BAD），无法确认新邮件')
    }
    if (!Array.isArray(found)) {
      throw new Error(`UID SEARCH 没有返回 UID 列表（收到 ${typeof found}）`)
    }
    // RFC 3501：`101:*` 在 101 大于当前最大 UID 时，仍会返回最大那一封。
    // 不按 >= from 过滤，就会出现「没有新邮件却反复提醒最后一封」。
    return [...new Set(found.map(Number))]
      .filter((uid) => Number.isFinite(uid) && uid > 0 && uid >= from)
      .sort((a, b) => a - b)
  }

  /** 按 UID 列表取信封；列表过长时分批，避免单条命令超出服务器限制。 */
  async fetchUids(uids, batch = 200) {
    if (this.client === null) throw new Error('mailwatch: 未连接')
    const list = (Array.isArray(uids) ? uids : [])
      .map(Number)
      .filter((uid) => Number.isFinite(uid) && uid > 0)
    if (list.length === 0) return []
    const out = []
    for (let at = 0; at < list.length; at += batch) {
      const slice = list.slice(at, at + batch)
      for await (const message of this.client.fetch(slice.join(','), {
        uid: true,
        envelope: true,
        flags: true,
        headers: HEADER_KEYS,
      }, { uid: true })) {
        out.push(this.normalizeMessage(message))
      }
    }
    out.sort((a, b) => a.uid - b.uid)
    return out
  }

  /** 按 UID 区间取信封（保留给只实现 fetchRange 的旧客户端与测试用）。 */
  async fetchRange(fromUid, toUid) {
    if (this.client === null) throw new Error('mailwatch: 未连接')
    if (!Number.isFinite(fromUid) || !Number.isFinite(toUid) || toUid < fromUid) return []
    const out = []
    for await (const message of this.client.fetch(`${fromUid}:${toUid}`, {
      uid: true,
      envelope: true,
      flags: true,
      headers: HEADER_KEYS,
    }, { uid: true })) {
      out.push(this.normalizeMessage(message))
    }
    out.sort((a, b) => a.uid - b.uid)
    return out
  }

  /** 取整封原始邮件并解析正文与附件。超过体积上限只回元数据。 */
  async readMessage(uid, options = {}) {
    if (this.client === null) throw new Error('mailwatch: 未连接')
    const id = Number(uid)
    const meta = await this.client.fetchOne(id, {
      uid: true,
      envelope: true,
      flags: true,
      size: true,
    }, { uid: true })
    if (meta === false || meta === undefined || meta === null) return null

    const base = {
      uid: id,
      subject: meta.envelope?.subject || '',
      from: {
        name: meta.envelope?.from?.[0]?.name || '',
        address: meta.envelope?.from?.[0]?.address || '',
      },
      to: (meta.envelope?.to || []).map((row) => row?.address || '').filter(Boolean),
      date: meta.envelope?.date || null,
      flags: flagsToArray(meta.flags),
      size: Number(meta.size) || 0,
    }
    if (base.size > MAX_SOURCE_BYTES) {
      return {
        ...base,
        text: '',
        truncated: false,
        tooLarge: true,
        attachments: [],
      }
    }

    const full = await this.client.fetchOne(id, { uid: true, source: true }, { uid: true })
    if (full === false || full === undefined || full === null || !full.source) {
      return { ...base, text: '', truncated: false, tooLarge: false, attachments: [] }
    }
    // 服务器没给 RFC822.SIZE 时 base.size 是 0，上面的体积闸门等于没设。
    // 拉回来后再验一次，别让一封超大邮件直接进解析器。
    if (Buffer.isBuffer(full.source) && full.source.length > MAX_SOURCE_BYTES) {
      return {
        ...base,
        size: base.size > 0 ? base.size : full.source.length,
        text: '',
        truncated: false,
        tooLarge: true,
        attachments: [],
      }
    }

    let parser = null
    try {
      ({ simpleParser: parser } = await import('mailparser'))
    } catch {
      parser = null
    }
    let text = ''
    let html = ''
    let attachments = []
    const source = full.source
    if (parser !== null) {
      const parsed = await parser(source)
      text = parsed.text || ''
      html = parsed.html || ''
      attachments = (parsed.attachments || []).map((item) => ({
        filename: item.filename || '(未命名)',
        size: item.size || 0,
        contentType: item.contentType || '',
      }))
      if (!text && html) text = stripHtml(html)
    } else {
      // 没有 mailparser 时的兜底：去掉标签后只保证「能看一眼」。
      text = stripHtml(source.toString('utf8'))
    }
    const limit = Number.isFinite(options.maxChars) && options.maxChars > 0
      ? Math.floor(options.maxChars)
      : 4000
    const truncated = text.length > limit
    return {
      ...base,
      text: truncated ? text.slice(0, limit) : text,
      truncated,
      tooLarge: false,
      attachments,
    }
  }

  /** 显式标记已读/未读。插件自身不会主动调用。 */
  async markSeen(uid, seen) {
    if (this.client === null) throw new Error('mailwatch: 未连接')
    if (seen) await this.client.messageFlagsAdd(Number(uid), ['\\Seen'], { uid: true })
    else await this.client.messageFlagsRemove(Number(uid), ['\\Seen'], { uid: true })
  }

  async logout() {
    const client = this.client
    this.client = null
    if (client === null) return
    // 断网时 server 不会回 BYE，裸 await 会挂到 TCP 超时（几分钟），
    // 表现为「保存配置后界面一直转圈」。这里必须限时。
    try {
      await withTimeout(() => client.logout(), this.logoutTimeoutMs, 'IMAP 断开')
    } catch {
      try { client.close() } catch { /* 已经关了 */ }
    }
  }
}
