import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, existsSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store, maskAuthCode, resolveAuthCode, DEFAULT_KEYWORDS } from '../lib/store.js'

const ctx = { logger: { warn() {} } }
const fresh = () => join(mkdtempSync(join(tmpdir(), 'mailwatch-')), 'state.json')

test('首次读取给出默认值', () => {
  const store = new Store(ctx, { file: fresh() })
  const data = store.read()
  assert.equal(data.enabled, false)
  assert.equal(data.host, 'imap.163.com')
  assert.equal(data.port, 993)
  assert.deepEqual(data.keywords, DEFAULT_KEYWORDS)
  assert.deepEqual(data.pending, [])
})

test('patch 落盘后可由新实例读回', async () => {
  const file = fresh()
  const a = new Store(ctx, { file })
  await a.patch({ enabled: true, address: 'me@163.com', targetSessionId: 's1' })
  assert.ok(existsSync(file))
  const b = new Store(ctx, { file })
  assert.equal(b.read().enabled, true)
  assert.equal(b.read().address, 'me@163.com')
  assert.equal(b.read().targetSessionId, 's1')
})

test('原子写：不留下 .tmp 文件', async () => {
  const file = fresh()
  const store = new Store(ctx, { file })
  await store.patch({ address: 'a@163.com' })
  assert.equal(existsSync(`${file}.${process.pid}.tmp`), false)
})

test('文件权限为 0600（含授权码）', async () => {
  const file = fresh()
  const store = new Store(ctx, { file })
  await store.patch({ authCode: 'abcd1234' })
  const mode = statSync(file).mode & 0o777
  assert.equal(mode, 0o600)
})

test('并发 patch 不丢字段', async () => {
  const file = fresh()
  const store = new Store(ctx, { file })
  await Promise.all([
    store.patch({ address: 'a@163.com' }),
    store.patch({ targetSessionId: 's1' }),
    store.patch({ enabled: true }),
  ])
  const data = new Store(ctx, { file }).read()
  assert.equal(data.address, 'a@163.com')
  assert.equal(data.targetSessionId, 's1')
  assert.equal(data.enabled, true)
})

test('游标与待投队列的增删改', async () => {
  const store = new Store(ctx, { file: fresh() })
  await store.setCursor({ uidValidity: '9', lastUid: 120 })
  assert.deepEqual(store.read().cursor, { uidValidity: '9', lastUid: 120 })

  await store.pushPending({ id: 'p1', text: 'x', attempts: 0, nextAt: 0, createdAt: 1 })
  await store.pushPending({ id: 'p2', text: 'y', attempts: 0, nextAt: 0, createdAt: 2 })
  assert.equal(store.read().pending.length, 2)

  await store.updatePending('p1', { attempts: 2 })
  assert.equal(store.read().pending.find((r) => r.id === 'p1').attempts, 2)

  await store.removePending('p1')
  assert.deepEqual(store.read().pending.map((r) => r.id), ['p2'])
})

test('损坏的状态文件按默认值启动且不抛', () => {
  const file = fresh()
  const store = new Store(ctx, { file })
  store.data = null
  writeFileSync(file, '{ not json')
  const broken = new Store(ctx, { file })
  assert.equal(broken.read().enabled, false)
})

test('授权码打码只留末 4 位', () => {
  assert.equal(maskAuthCode('ABCD1234EFGH5678'), '••••••••5678')
  assert.equal(maskAuthCode('abc'), '•••')
  assert.equal(maskAuthCode(''), '')
})

test('环境变量优先于配置', () => {
  const previous = process.env.DSH_MAILWATCH_AUTHCODE
  process.env.DSH_MAILWATCH_AUTHCODE = 'from-env'
  try {
    assert.deepEqual(resolveAuthCode('from-file'), { value: 'from-env', source: 'env' })
  } finally {
    if (previous === undefined) delete process.env.DSH_MAILWATCH_AUTHCODE
    else process.env.DSH_MAILWATCH_AUTHCODE = previous
  }
  assert.deepEqual(resolveAuthCode('from-file'), { value: 'from-file', source: 'settings' })
})

test('状态文件里保存的是原文，读回一致', async () => {
  const file = fresh()
  const store = new Store(ctx, { file })
  await store.patch({ authCode: 'secret-code' })
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(raw.accounts[0].authCode, 'secret-code')
})

test('游标被写成字符串时归一化成数字（否则 lastUid + 1 会拼成 "51"）', () => {
  const file = fresh()
  writeFileSync(file, JSON.stringify({ cursor: { uidValidity: 7, lastUid: '5' } }))
  const store = new Store(ctx, { file })
  const cursor = store.read().cursor
  assert.equal(cursor.lastUid, 5)
  assert.equal(typeof cursor.lastUid, 'number')
  assert.equal(cursor.uidValidity, '7')
})

test('pending 里混入非对象时被过滤，不会让面板拿到空 key', () => {
  const file = fresh()
  writeFileSync(file, JSON.stringify({
    accounts: [{ id: 'a1', address: 'me@163.com' }],
    activeAccountId: 'a1',
    pending: [{ id: 'a', text: 'x', accountId: 'a1' }, null, 'junk', { text: 'no-id' }],
  }))
  const store = new Store(ctx, { file })
  assert.deepEqual(store.read().pending.map((row) => row.id), ['a'])
})

test('旧版扁平格式自动迁移成单账号，并立刻回写', async () => {
  const file = fresh()
  writeFileSync(file, JSON.stringify({
    enabled: true,
    address: 'old@163.com',
    authCode: 'oldcode',
    targetSessionId: 's1',
    cursor: { uidValidity: '3', lastUid: 42 },
  }))
  const store = new Store(ctx, { file })
  const data = store.read()
  assert.equal(data.address, 'old@163.com')
  assert.equal(data.enabled, true)
  assert.equal(data.cursor.lastUid, 42)
  assert.equal(store.accounts().length, 1)

  // 迁移要落盘：等一拍后读原始文件，顶层已经没有 address 了
  await new Promise((resolve) => setTimeout(resolve, 30))
  const raw = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(raw.version, 2)
  assert.equal(raw.accounts.length, 1)
  assert.equal(raw.accounts[0].address, 'old@163.com')
  assert.equal(raw.address, undefined)
})

test('多账号互相隔离：改一个不影响另一个', async () => {
  const store = new Store(ctx, { file: fresh() })
  const a = await store.addAccount({ address: 'a@163.com', label: 'A' })
  const b = await store.addAccount({ address: 'b@163.com', label: 'B' })
  await store.patchAccount(a.id, { enabled: true, targetSessionId: 'sa' })
  assert.equal(store.account(a.id).enabled, true)
  assert.equal(store.account(b.id).enabled, false)
  assert.equal(store.view(a.id).read().targetSessionId, 'sa')
  assert.equal(store.view(b.id).read().targetSessionId, '')
})

test('删除账号会清掉它自己的待投队列，其他账号的留着', async () => {
  const store = new Store(ctx, { file: fresh() })
  const a = await store.addAccount({ address: 'a@163.com' })
  const b = await store.addAccount({ address: 'b@163.com' })
  await store.view(a.id).pushPending({ id: 'p1', text: 'x' })
  await store.view(b.id).pushPending({ id: 'p2', text: 'y' })
  assert.equal(store.load().pending.length, 2)

  await store.removeAccount(a.id)
  const left = store.load().pending
  assert.deepEqual(left.map((row) => row.id), ['p2'])
  // 活跃账号被删后自动指向剩下的那个
  assert.equal(store.activeId(), b.id)
})

test('删除最后一个账号后活跃 id 归零，不会指向幽灵账号', async () => {
  const store = new Store(ctx, { file: fresh() })
  const a = await store.addAccount({ address: 'a@163.com' })
  await store.removeAccount(a.id)
  assert.equal(store.activeId(), '')
  assert.equal(store.accounts().length, 0)
})

test('pushRecent 只留最新 10 条，最新的排最前', async () => {
  const store = new Store(ctx, { file: fresh() })
  const a = await store.addAccount({ address: 'a@163.com' })
  const view = store.view(a.id)
  await view.pushRecent(Array.from({ length: 8 }, (_, i) => ({
    uid: 100 + i, p: 2, from: 'A', subj: `s${100 + i}`, at: '',
  })))
  await view.pushRecent(Array.from({ length: 5 }, (_, i) => ({
    uid: 200 + i, p: 1, from: 'B', subj: `s${200 + i}`, at: '',
  })))
  const recent = store.account(a.id).recent
  assert.equal(recent.length, 10)
  assert.equal(recent[0].uid, 204)
  assert.equal(recent[9].uid, 103)
})

test('并发 patch 只创建一个账号', async () => {
  const file = fresh()
  const store = new Store(ctx, { file })
  await Promise.all([
    store.patch({ address: 'a@163.com' }),
    store.patch({ targetSessionId: 's1' }),
    store.patch({ enabled: true }),
  ])
  assert.equal(new Store(ctx, { file }).accounts().length, 1)
})

test('view 的 pending 只包含自己的记录', async () => {
  const store = new Store(ctx, { file: fresh() })
  const a = await store.addAccount({ address: 'a@163.com' })
  const b = await store.addAccount({ address: 'b@163.com' })
  await store.view(a.id).pushPending({ id: 'pa', text: 'x' })
  await store.view(b.id).pushPending({ id: 'pb', text: 'y' })
  assert.deepEqual(store.view(a.id).read().pending.map((r) => r.id), ['pa'])
  assert.deepEqual(store.view(b.id).read().pending.map((r) => r.id), ['pb'])
})
