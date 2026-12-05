import test from 'node:test'
import assert from 'node:assert/strict'
import { parseHeaderBlock, flagsToArray, classifyError } from '../lib/imap.js'

test('parseHeaderBlock 只挑关键头并做驼峰映射', () => {
  const raw = Buffer.from([
    'X-Priority: 1 (Highest)',
    'Importance: High',
    'Precedence: bulk',
    'List-Unsubscribe: <mailto:u@x.com>',
    'Subject: 不应被读取',
    '',
  ].join('\r\n'))
  const parsed = parseHeaderBlock(raw)
  assert.equal(parsed.xPriority, '1 (Highest)')
  assert.equal(parsed.importance, 'High')
  assert.equal(parsed.precedence, 'bulk')
  assert.equal(parsed.listUnsubscribe, '<mailto:u@x.com>')
  assert.equal(parsed.subject, undefined)
})

test('parseHeaderBlock 展开折叠的续行', () => {
  const raw = Buffer.from('List-Unsubscribe: <mailto:a@b.com>,\r\n <https://x.com/u>\r\n')
  const parsed = parseHeaderBlock(raw)
  assert.match(parsed.listUnsubscribe, /mailto:a@b\.com/)
  assert.match(parsed.listUnsubscribe, /https:\/\/x\.com\/u/)
})

test('parseHeaderBlock 对空值/非法输入不抛', () => {
  assert.deepEqual(parseHeaderBlock(undefined), {})
  assert.deepEqual(parseHeaderBlock('garbage line without colon'), {})
})

test('flagsToArray 支持 Set（imapflow 实际返回类型）', () => {
  assert.deepEqual(flagsToArray(new Set(['\\Seen', '\\Flagged'])), ['\\Seen', '\\Flagged'])
  assert.deepEqual(flagsToArray(['\\Seen']), ['\\Seen'])
  assert.deepEqual(flagsToArray(undefined), [])
})

test('classifyError 区分认证 / 不安全登录 / 网络', () => {
  assert.equal(classifyError(new Error('AUTHENTICATIONFAILED')).kind, 'auth')
  assert.equal(classifyError(new Error('AUTHENTICATIONFAILED')).retry, false)
  assert.equal(classifyError(new Error('EXAMINE Unsafe Login.')).kind, 'unsafe-login')
  assert.equal(classifyError(new Error('EXAMINE Unsafe Login.')).retry, false)
  assert.equal(classifyError(new Error('read ECONNRESET')).kind, 'network')
  assert.equal(classifyError(new Error('read ECONNRESET')).retry, true)
  assert.equal(classifyError(new Error('ENOTFOUND imap.163.com')).retry, true)
})

test('认证错误文案直接指向授权码，而不是泛泛的「失败」', () => {
  assert.match(classifyError(new Error('AUTHENTICATIONFAILED')).message, /授权码/)
})

test('logout 不会被不响应的服务端挂死', async () => {
  const { MailClient } = await import('../lib/imap.js')
  let closed = false
  const client = new MailClient({ logoutTimeoutMs: 40 })
  client.client = {
    logout: () => new Promise(() => {}),
    close: () => { closed = true },
  }
  // 产品代码里的超时定时器 unref 了（不该阻止宿主退出），
  // 测试里补一个 keep-alive，否则事件循环会先清空。
  const keepAlive = setTimeout(() => {}, 1_000)
  const started = Date.now()
  await client.logout()
  clearTimeout(keepAlive)
  assert.ok(Date.now() - started < 2_000)
  assert.equal(closed, true)
  assert.equal(client.client, null)
})

test('probeLatest 同一条 FETCH 里同时给出 seq 与 UID', async () => {
  const { MailClient } = await import('../lib/imap.js')
  const client = new MailClient({})
  const calls = []
  client.client = {
    async status() {
      return { uidNext: 987654324, uidValidity: '987654300', messages: 3, unseen: 3 }
    },
    async *fetch(range, query) {
      calls.push({ range, query })
      yield { seq: 2, uid: 987654321, envelope: { subject: '测试邮件' } }
      yield { seq: 3, uid: 987654322, envelope: { subject: '网易安全提醒' } }
    },
  }
  const probe = await client.probeLatest(3)
  assert.equal(probe.status.uidNext, 987654324)
  assert.deepEqual(probe.latest, [
    { seq: 2, uid: 987654321, subject: '测试邮件' },
    { seq: 3, uid: 987654322, subject: '网易安全提醒' },
  ])
  // 必须按「序号」取（不带 uid 选项），这样才能在同一批结果里拿到两列对照；
  // 顺带钉住：seq 与 uid 是两个不同的数，不能互相替代。
  assert.equal(calls[0].range, '1:3')
  assert.equal(calls[0].query.uid, true)
})

test('超过 12MB 的邮件只回元数据，不拉正文', async () => {
  const { MailClient } = await import('../lib/imap.js')
  const client = new MailClient({})
  let sourceFetched = false
  client.client = {
    async fetchOne(_uid, query) {
      if (query.source === true) { sourceFetched = true; return { source: Buffer.from('x') } }
      return {
        size: 20 * 1024 * 1024,
        envelope: { subject: '大附件', from: [{ name: 'A', address: 'a@corp.com' }], to: [] },
        flags: new Set(['\\Seen']),
      }
    },
  }
  const message = await client.readMessage(42)
  assert.equal(message.tooLarge, true)
  assert.equal(message.text, '')
  assert.equal(message.subject, '大附件')
  assert.equal(sourceFetched, false)
})
