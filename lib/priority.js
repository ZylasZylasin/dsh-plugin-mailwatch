/**
 * 优先级打分：纯函数，无 IO、无副作用。只产出 p 值与判定依据，不参与「是否唤醒」。
 * p0 最高，p3 最低（群发/自动通知）。
 * @module dsh-plugin-mailwatch
 */

const NOREPLY_LOCAL = /^(no-?reply|do-?not-?reply|donotreply|mailer-daemon|postmaster|notifications?|notice|system|bounce)/i
const BULK_PRECEDENCE = new Set(['bulk', 'list', 'junk'])

/** 归一化地址：小写、去尖括号与空白。 */
export function normAddress(value) {
  return String(value || '')
    .trim()
    .replace(/^<|>$/g, '')
    .toLowerCase()
}

function localPart(address) {
  const at = address.indexOf('@')
  return at === -1 ? address : address.slice(0, at)
}

/** 白名单匹配：完整地址、域名、或以 @ 开头的域名。 */
export function matchesWhitelist(address, whitelist) {
  const addr = normAddress(address)
  if (addr === '') return false
  const domain = addr.slice(addr.indexOf('@') + 1)
  for (const raw of whitelist || []) {
    const item = String(raw || '').trim().toLowerCase()
    if (item === '') continue
    if (item.startsWith('@')) {
      if (domain === item.slice(1)) return true
      continue
    }
    if (item.includes('@')) {
      if (addr === item) return true
      continue
    }
    if (domain === item) return true
  }
  return false
}

function headerValue(headers, key) {
  const value = headers?.[key]
  if (value === undefined || value === null) return ''
  return Array.isArray(value) ? String(value[0] || '') : String(value)
}

/** 发件方声明的紧急程度。非标准头，只当弱信号。 */
function declaresHigh(headers) {
  const xPriority = headerValue(headers, 'xPriority')
  if (xPriority !== '') {
    const num = Number.parseInt(xPriority, 10)
    if (Number.isFinite(num) && num <= 2) return true
  }
  if (/high|urgent/i.test(headerValue(headers, 'importance'))) return true
  if (/high|urgent/i.test(headerValue(headers, 'xMsmailPriority'))) return true
  if (/urgent/i.test(headerValue(headers, 'priority'))) return true
  return false
}

/** 群发 / 自动通知的客观标记。 */
function looksBulk(headers) {
  const precedence = headerValue(headers, 'precedence').toLowerCase()
  if (BULK_PRECEDENCE.has(precedence)) return true
  if (headerValue(headers, 'listUnsubscribe') !== '') return true
  if (headerValue(headers, 'listId') !== '') return true
  const auto = headerValue(headers, 'autoSubmitted').toLowerCase()
  if (auto !== '' && auto !== 'no') return true
  return false
}

/**
 * 打分。
 * @param {object} mail 归一化后的邮件（见 imap.js）
 * @param {{keywords?: string[], whitelist?: string[], selfAddresses?: string[]}} options
 * @returns {{p: number, why: string[]}}
 */
export function scoreMail(mail, options = {}) {
  const why = []
  const headers = mail?.headers || {}
  const from = normAddress(mail?.from?.address)
  const whitelist = options.whitelist || []
  const keywords = (options.keywords || []).filter((word) => String(word).trim() !== '')
  const selfAddresses = (options.selfAddresses || []).map(normAddress).filter(Boolean)

  const whitelisted = matchesWhitelist(from, whitelist)
  if (whitelisted) why.push('whitelist')

  const bulk = looksBulk(headers)
  const noreply = NOREPLY_LOCAL.test(localPart(from))
  if (bulk) why.push(headerValue(headers, 'precedence') !== '' ? 'bulk' : 'list')
  if (noreply) why.push('noreply')

  const toMe = (mail?.to || []).some((row) => selfAddresses.includes(normAddress(row?.address)))
  if (toMe) why.push('to-me')

  const subject = String(mail?.subject || '')
  const hitKeyword = keywords.find((word) => subject.toLowerCase().includes(String(word).toLowerCase()))
  if (hitKeyword !== undefined) why.push('keyword')

  const high = declaresHigh(headers)
  if (high) why.push('high-header')

  const flagged = Array.isArray(mail?.flags)
    ? mail.flags.some((flag) => /\\?flagged/i.test(String(flag)))
    : false
  if (flagged) why.push('flagged')

  // 群发/自动通知优先判低，白名单可以把它拉回来（比如你订阅的重要服务商邮件）。
  if (bulk && !whitelisted) return { p: 3, why }
  if (noreply && !whitelisted && !hitKeyword) return { p: 3, why }

  let p = 2
  if (flagged) p = Math.min(p, 1)
  if (toMe) p = Math.min(p, 1)
  if (hitKeyword !== undefined) p = Math.min(p, 1)
  if (whitelisted) p = Math.min(p, 1)
  // 声明紧急但不在白名单：只当 P1，避免营销邮件靠一个 header 拿到 P0。
  if (high) p = whitelisted ? 0 : Math.min(p, 1)
  return { p, why }
}

/** p 值转人类可读档位，仅供面板展示。 */
export function priorityLabel(p) {
  if (p === 0) return 'P0 紧急'
  if (p === 1) return 'P1 重要'
  if (p === 2) return 'P2 普通'
  return 'P3 群发/通知'
}
