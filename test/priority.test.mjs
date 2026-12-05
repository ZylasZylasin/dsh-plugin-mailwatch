import test from 'node:test'
import assert from 'node:assert/strict'
import { scoreMail, matchesWhitelist, normAddress } from '../lib/priority.js'

const base = (over = {}) => ({
  uid: 1,
  subject: '周会纪要',
  from: { name: '张三', address: 'zhang@corp.com' },
  to: [{ address: 'me@163.com' }],
  cc: [],
  flags: [],
  headers: {},
  ...over,
})

test('普通邮件（非直发）→ P2', () => {
  const { p } = scoreMail(base({ to: [] }), { selfAddresses: ['me@163.com'] })
  assert.equal(p, 2)
})

test('直接写给你 → P1', () => {
  const { p, why } = scoreMail(base(), { selfAddresses: ['me@163.com'] })
  assert.equal(p, 1)
  assert.ok(why.includes('to-me'))
})

test('群发标记 Precedence: bulk → P3', () => {
  const { p, why } = scoreMail(base({ headers: { precedence: 'bulk' } }))
  assert.equal(p, 3)
  assert.ok(why.includes('bulk'))
})

test('List-Unsubscribe 存在 → P3', () => {
  const { p } = scoreMail(base({ headers: { listUnsubscribe: '<mailto:u@x.com>' } }))
  assert.equal(p, 3)
})

test('noreply 发件人 → P3', () => {
  const { p } = scoreMail(base({ from: { name: 'Shop', address: 'noreply@shop.com' }, to: [] }))
  assert.equal(p, 3)
})

test('noreply 但命中关键词 → 不判 P3', () => {
  const { p } = scoreMail(
    base({ from: { name: 'Shop', address: 'noreply@shop.com' }, subject: '你的验证码 123456', to: [] }),
    { keywords: ['验证码'] },
  )
  assert.ok(p <= 1)
})

test('声明紧急 + 白名单 → P0', () => {
  const { p, why } = scoreMail(
    base({ headers: { xPriority: '1 (Highest)' } }),
    { whitelist: ['corp.com'] },
  )
  assert.equal(p, 0)
  assert.ok(why.includes('high-header'))
  assert.ok(why.includes('whitelist'))
})

test('只有紧急头、不在白名单 → 最多 P1（不靠一个头拿 P0）', () => {
  const { p } = scoreMail(base({ headers: { importance: 'High' } }))
  assert.equal(p, 1)
})

test('X-Priority: 3 不算紧急', () => {
  const { p } = scoreMail(base({ headers: { xPriority: '3' }, to: [] }))
  assert.equal(p, 2)
})

test('关键词命中 → P1', () => {
  const { p, why } = scoreMail(base({ subject: '合同今天截止' }), { keywords: ['截止'] })
  assert.equal(p, 1)
  assert.ok(why.includes('keyword'))
})

test('星标 → P1', () => {
  const { p } = scoreMail(base({ flags: ['\\Flagged'], to: [] }))
  assert.equal(p, 1)
})

test('白名单域名匹配与完整地址匹配', () => {
  assert.equal(matchesWhitelist('A@Corp.com', ['corp.com']), true)
  assert.equal(matchesWhitelist('a@corp.com', ['@corp.com']), true)
  assert.equal(matchesWhitelist('a@corp.com', ['boss@corp.com']), false)
  assert.equal(matchesWhitelist('a@corp.com', ['boss@corp.com', 'a@corp.com']), true)
})

test('normAddress 去尖括号并小写', () => {
  assert.equal(normAddress(' <A@B.COM> '), 'a@b.com')
})

test('grouped 地址/空发件人不抛异常', () => {
  assert.doesNotThrow(() => scoreMail({ uid: 1, from: null, to: null, headers: null }))
})
