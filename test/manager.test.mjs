import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { Manager } from '../lib/manager.js'

const ctx = { logger: { warn() {} } }
const fresh = () => join(mkdtempSync(join(tmpdir(), 'mailwatch-m-')), 'state.json')

function harness() {
  const store = new Store(ctx, { file: fresh() })
  const made = []
  const manager = new Manager({
    ctx,
    store,
    notifier: { enqueue: async () => ({ ok: true }) },
    logger: ctx.logger,
    createClient: () => ({}),
    createWatcher: (options) => {
      const watcher = {
        accountId: options.store.id,
        running: false,
        started: 0,
        stopped: 0,
        state: 'idle',
        status: { state: 'idle', reason: '' },
        async start() { this.started += 1; this.running = true; this.state = 'watching'; this.status = { state: 'watching', reason: '' } },
        async stop() { this.stopped += 1; this.running = false; this.state = 'idle' },
        async check() { return { newCount: 0 } },
        async withClient(fn) { return fn({}) },
        createClient: () => ({}),
      }
      made.push(watcher)
      return watcher
    },
  })
  return { store, manager, made }
}

test('每个启用账号各自一个 Watcher，未启用的不建', async () => {
  const { store, manager, made } = harness()
  const a = await store.addAccount({ address: 'a@163.com', enabled: true })
  const b = await store.addAccount({ address: 'b@163.com', enabled: false })
  await manager.start()
  assert.equal(made.length, 1)
  assert.equal(made[0].accountId, a.id)
  // 未启用的账号仍然可以取实例（工具要读信），但不会自动连
  const bWatcher = manager.watcherFor(b.id)
  assert.ok(bWatcher !== null)
  assert.equal(bWatcher.running, false)
})

test('连接参数没变时保存配置不会重连已有账号', async () => {
  const { store, manager, made } = harness()
  const a = await store.addAccount({ address: 'a@163.com', enabled: true })
  await manager.start()
  assert.equal(made[0].started, 1)
  // 只改提醒目标，不动地址
  await store.patchAccount(a.id, { targetSessionId: 's9' })
  await manager.start()
  assert.equal(made[0].started, 1)
})

test('地址变了会重启该账号', async () => {
  const { store, manager, made } = harness()
  const a = await store.addAccount({ address: 'a@163.com', enabled: true })
  await manager.start()
  await store.patchAccount(a.id, { address: 'a2@163.com' })
  await manager.start()
  assert.equal(made[0].started, 2)
})

test('停用一个账号会把它的实例停掉并移除', async () => {
  const { store, manager, made } = harness()
  const a = await store.addAccount({ address: 'a@163.com', enabled: true })
  await manager.start()
  await store.patchAccount(a.id, { enabled: false })
  await manager.start()
  assert.equal(made[0].stopped, 1)
  assert.equal(manager.watchers.size, 0)
})

test('一个账号停止不影响另一个继续跑', async () => {
  const { store, manager, made } = harness()
  const a = await store.addAccount({ address: 'a@163.com', enabled: true })
  const b = await store.addAccount({ address: 'b@163.com', enabled: true })
  await manager.start()
  assert.equal(made.length, 2)
  made[0].status = { state: 'halted', reason: '授权码错误' }
  made[1].status = { state: 'watching', reason: '' }
  await store.patchAccount(a.id, { enabled: false })
  await manager.start()
  const still = manager.watcherFor(b.id)
  assert.equal(still.running, true)
})

test('聚合状态取最严重的一个', async () => {
  const { store, manager, made } = harness()
  await store.addAccount({ address: 'a@163.com', enabled: true })
  await store.addAccount({ address: 'b@163.com', enabled: true })
  await manager.start()
  made[0].status = { state: 'watching', reason: '' }
  made[1].status = { state: 'backoff', reason: '断线' }
  const agg = manager.aggregate()
  assert.equal(agg.state, 'backoff')
  assert.equal(agg.reason, '断线')
  assert.equal(agg.accounts.length, 2)
})

test('全部未启用时聚合为 idle', async () => {
  const { store, manager } = harness()
  await store.addAccount({ address: 'a@163.com', enabled: false })
  await manager.start()
  const agg = manager.aggregate()
  assert.equal(agg.state, 'idle')
  assert.match(agg.reason, /未启用/)
})

test('一个账号都没有时给出可读状态', async () => {
  const { manager } = harness()
  await manager.start()
  const agg = manager.aggregate()
  assert.equal(agg.state, 'idle')
  assert.match(agg.reason, /尚未添加账号/)
})

test('stop 会停掉全部实例', async () => {
  const { store, manager, made } = harness()
  await store.addAccount({ address: 'a@163.com', enabled: true })
  await store.addAccount({ address: 'b@163.com', enabled: true })
  await manager.start()
  await manager.stop()
  assert.equal(made.every((row) => row.running === false), true)
  assert.equal(manager.watchers.size, 0)
})
