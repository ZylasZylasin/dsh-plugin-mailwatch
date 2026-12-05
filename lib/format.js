/**
 * 注入消息的文本组装：纯函数。
 * 只输出事实字段，不含任何祈使句、不含未读总数、不含统计。
 * @module dsh-plugin-mailwatch
 */

/**
 * 一条提醒最多装多少封。超出的由调用方（Watcher）另起一条，绝不静默丢弃。
 * 50 封 ≈ 50 行，仍在单条消息的可读范围内。
 */
export const ALERT_MAX_ITEMS = 50
const MAX_SUBJECT = 120
const MAX_FROM = 80

/** 压掉换行与多余空白，替换引号，防止邮件标题破坏行结构。 */
export function sanitizeField(value, limit) {
  const text = String(value === undefined || value === null ? '' : value)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/"/g, "'")
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 1))}…`
}

/** 发件人显示为 `Name <addr>`，缺哪边就只留另一边。 */
export function formatFrom(from) {
  const name = sanitizeField(from?.name || '', MAX_FROM)
  const address = sanitizeField(from?.address || '', MAX_FROM)
  if (name !== '' && address !== '') return `${name} <${address}>`
  return name || address
}

/** 带时区偏移的 ISO 时间，例如 2026-11-22T00:51:12+08:00。 */
export function formatTime(value) {
  const date = value instanceof Date ? value : new Date(value)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (num, size = 2) => String(Math.abs(num)).padStart(size, '0')
  const offsetMinutes = -date.getTimezoneOffset()
  const sign = offsetMinutes >= 0 ? '+' : '-'
  const abs = Math.abs(offsetMinutes)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `${sign}${pad(Math.trunc(abs / 60))}:${pad(abs % 60)}`
}

/**
 * 把一批新邮件拼成一条提醒。
 * @param {Array<{uid:number,p:number,from:object,subject:string,date:any,why:string[]}>} mails
 * @param {{maxItems?:number}} [options]
 * @returns {string} 空批次返回空串
 */
export function formatAlert(mails, options = {}) {
  const list = Array.isArray(mails) ? mails.filter(Boolean) : []
  if (list.length === 0) return ''
  const maxItems = Number.isFinite(options.maxItems) && options.maxItems > 0
    ? Math.floor(options.maxItems)
    : ALERT_MAX_ITEMS
  const lines = ['[MAIL ALERT]']
  for (const mail of list.slice(0, maxItems)) {
    const uid = Number.isFinite(mail.uid) ? String(mail.uid) : '?'
    const p = Number.isFinite(mail.p) ? String(mail.p) : '2'
    const from = formatFrom(mail.from)
    const subject = sanitizeField(mail.subject || '(无主题)', MAX_SUBJECT)
    const at = formatTime(mail.date)
    const why = Array.isArray(mail.why) && mail.why.length > 0 ? mail.why.join(',') : 'none'
    lines.push(`uid=${uid} p=${p} from="${from}" subj="${subject}" at=${at} why=${why}`)
  }
  // 超出单批上限时只按顺序截断，不写「还剩 N 封」之类的统计。
  return lines.join('\n')
}

/** 从一批邮件里取 uid 列表，供游标与去重使用。 */
export function batchUids(mails) {
  const out = []
  for (const mail of Array.isArray(mails) ? mails : []) {
    const raw = mail?.uid
    if (raw === null || raw === undefined || raw === '') continue
    const uid = Number(raw)
    if (Number.isFinite(uid)) out.push(uid)
  }
  return out
}
