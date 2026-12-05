import test from 'node:test'
import assert from 'node:assert/strict'
import { formatAlert, formatTime, sanitizeField, formatFrom, batchUids } from '../lib/format.js'

const mail = (over = {}) => ({
  uid: 48213,
  p: 0,
  from: { name: '张三', address: 'z@corp.com' },
  subject: '合同今天截止',
  date: new Date('2026-11-22T00:51:12+08:00'),
  why: ['high-header', 'to-me'],
  ...over,
})

test('首行固定为 [MAIL ALERT]', () => {
  const text = formatAlert([mail()])
  assert.equal(text.split('\n')[0], '[MAIL ALERT]')
})

test('包含 uid / p / from / subj / at / why', () => {
  const text = formatAlert([mail()])
  assert.match(text, /uid=48213/)
  assert.match(text, /p=0/)
  assert.match(text, /from="张三 <z@corp.com>"/)
  assert.match(text, /subj="合同今天截止"/)
  assert.match(text, /why=high-header,to-me/)
})

test('不出现任何未读/数量统计字样', () => {
  const text = formatAlert([mail(), mail({ uid: 48214 })])
  assert.doesNotMatch(text, /未读/)
  assert.doesNotMatch(text, /unread/i)
  assert.doesNotMatch(text, /还剩|剩余|共\s*\d+|条未读/)
  // 只有逐条 uid，没有汇总计数
  assert.equal(text.split('\n').length, 3)
})

test('没有一句祈使/指令性文案', () => {
  const text = formatAlert([mail()])
  assert.doesNotMatch(text, /请|不要|禁止|必须|转发|忽略/)
})

test('标题里的换行与引号被压平，不破坏行结构', () => {
  const text = formatAlert([mail({ subject: '第一行\n第二行 "带引号"' })])
  const lines = text.split('\n')
  assert.equal(lines.length, 2)
  assert.match(lines[1], /第一行 第二行 '带引号'/)
})

test('超长标题按 120 字截断', () => {
  const text = formatAlert([mail({ subject: 'x'.repeat(300) })])
  const subjectPart = text.split('subj="')[1].split('"')[0]
  assert.ok(subjectPart.length <= 120)
  assert.ok(subjectPart.endsWith('…'))
})

test('单条最多 50 封，超出由调用方另起一条（不写剩余数量）', () => {
  const rows = Array.from({ length: 55 }, (_, i) => mail({ uid: 1000 + i }))
  const text = formatAlert(rows)
  assert.equal(text.split('\n').length, 51)
  assert.doesNotMatch(text, /还剩|剩余/)
})

test('maxItems 可显式收窄，用于手工分批', () => {
  const rows = Array.from({ length: 30 }, (_, i) => mail({ uid: 1000 + i }))
  assert.equal(formatAlert(rows, { maxItems: 10 }).split('\n').length, 11)
})

test('空批次返回空串', () => {
  assert.equal(formatAlert([]), '')
  assert.equal(formatAlert(null), '')
})

test('时间带本地时区偏移', () => {
  const text = formatTime(new Date('2026-11-22T00:51:12+08:00'))
  assert.match(text, /^2026-11-2[12]T\d{2}:\d{2}:\d{2}[+-]\d{2}:\d{2}$/)
})

test('sanitizeField 压空白并截断', () => {
  assert.equal(sanitizeField('  a\n\n b  ', 100), 'a b')
  assert.equal(sanitizeField('abcdef', 3), 'ab…')
})

test('formatFrom 缺一边时只留另一边', () => {
  assert.equal(formatFrom({ name: 'A', address: '' }), 'A')
  assert.equal(formatFrom({ name: '', address: 'a@b.com' }), 'a@b.com')
})

test('batchUids 过滤非法值', () => {
  assert.deepEqual(batchUids([{ uid: 1 }, { uid: '2' }, { uid: null }, {}]), [1, 2])
})
