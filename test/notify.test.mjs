import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { Notifier, RETRY_DELAYS } from '../lib/notify.js'

const logger = { warn() {} }
const fresh = () => join(mkdtempSync(join(tmpdir(), 'mailwatch-n-')), 'state.json')

async function setup(options = {}) {
  const store = new Store({ logger }, { file: fresh() })
  await store.patch({ targetSessionId: 's1' })
  const received = []
  const agent = {
    async whenIdle() {},
    async followup(message) {
      if (options.followupError) throw options.followupError
      received.push(message)
    },
  }
  const agents = {
    get(id) {
      return id === 's1' ? (options.liveAfterResume ? agent : (options.live === false ? undefined : agent)) : undefined
    },
    async resume(args) {
      if (options.resumeError) throw options.resumeError
      options.onResume?.(args)
      return { agent }
    },
  }
  const notifier = new Notifier({ ctx: { agents }, store, logger, caps: options.caps })
  return { store, notifier, received, agent, agents }
}

test('投递成功：消息形状与来源标识正确', async () => {
  const { store, notifier, received } = await setup()
  const result = await notifier.enqueue('hello')
  assert.equal(result.delivered, 1)
  assert.equal(received.length, 1)
  assert.equal(received[0].role, 'user')
  assert.equal(received[0].content[0].text, 'hello')
  // session format v4：只认 producer-owned kind，v3 的 {kind:'plugin', plugin} 会被拒
  assert.deepEqual(received[0].source, { kind: 'plugin:mailwatch' })
  assert.equal(store.read().pending.length, 0)
  assert.ok(store.read().lastNotifyAt !== '')
})

test('source.kind 是 v4 producer-owned 形态，不是 v3 的裸 plugin', async () => {
  const { notifier, received } = await setup()
  await notifier.enqueue('hello')
  const kind = received[0].source.kind
  // 裸 'plugin' 在 session format v4 上会抛
  // "format v4 message requires a producer-owned source kind"。
  assert.notEqual(kind, 'plugin')
  assert.match(kind, /^[a-z][a-z0-9-]*:[a-z][a-z0-9-]*$/)
  assert.equal(received[0].source.plugin, undefined)
})

test('nextAt 已过期的待投记录会被立刻重试，不会永远挂在队列里', async () => {
  const { store, notifier, received } = await setup()
  store.ensureActiveId()
  // 模拟宿主重启后遗留的一条记录：nextAt 早就过了，但进程里没有定时器。
  await store.commit((current) => ({
    pending: [...current.pending, {
      id: 'stale-1',
      accountId: store.activeId(),
      text: 'stale alert',
      createdAt: Date.now() - 60_000,
      attempts: 1,
      nextAt: Date.now() - 30_000,
    }],
  }))
  notifier.armRetry()
  await new Promise((resolve) => setTimeout(resolve, 1_400))
  assert.equal(received.length, 1)
  assert.equal(received[0].content[0].text, 'stale alert')
  assert.equal(store.load().pending.length, 0)
})

test('空消息直接拒绝，不入队', async () => {
  const { store, notifier } = await setup()
  const result = await notifier.enqueue('')
  assert.equal(result.ok, false)
  assert.equal(store.read().pending.length, 0)
})

test('投递失败：正文留在待投队列并排首次重试', async () => {
  const { store, notifier } = await setup({ followupError: new Error('agent busy') })
  const before = Date.now()
  const result = await notifier.enqueue('hello')
  assert.equal(result.failed, 1)

  const pending = store.read().pending
  assert.equal(pending.length, 1)
  assert.equal(pending[0].attempts, 1)
  assert.ok(pending[0].nextAt >= before + RETRY_DELAYS[0] - 1000)
  assert.match(store.read().lastError, /agent busy/)
  notifier.stop()
})

test('目标会话不在 registry 时用 resume 唤醒，并挂载 preset', async () => {
  const mounted = []
  const caps = {
    sessionQuery: {
      async observeSession(id) {
        assert.equal(id, 's1')
        return { projections: { values: { agentPreset: 'preset-1' } } }
      },
    },
    agentPresets: {
      async resolve(id) { return { id } },
      async mount(agentCtx, presetId) { mounted.push([agentCtx, presetId]) },
    },
  }
  let resumeArgs = null
  const { notifier, received } = await setup({
    live: false,
    caps,
    onResume: (args) => { resumeArgs = args },
  })
  // resume 之后 registry 里才有该会话：用返回的 handle.agent 兜底
  await notifier.enqueue('wake up')
  assert.ok(resumeArgs !== null)
  assert.equal(resumeArgs.resumeSessionId, 's1')
  assert.equal(typeof resumeArgs.setup, 'function')
  await resumeArgs.setup({ agent: {} })
  assert.deepEqual(mounted.map((row) => row[1]), ['preset-1'])
  assert.equal(received.length, 1)
})

test('没有 targetSessionId 时失败并进入重试队列', async () => {
  const { store, notifier } = await setup()
  await store.patch({ targetSessionId: '' })
  const result = await notifier.enqueue('hello')
  assert.equal(result.failed, 1)
  assert.match(store.read().lastError, /未选择目标会话/)
  notifier.stop()
})

test('pending 计数不会因为多次失败而丢正文', async () => {
  const { store, notifier } = await setup({ followupError: new Error('boom') })
  await notifier.enqueue('first')
  // 把 nextAt 清零，强制立刻再跑一次
  await store.updatePending(store.read().pending[0].id, { nextAt: 0 })
  await notifier.drain()
  const pending = store.read().pending
  assert.equal(pending.length, 1)
  assert.equal(pending[0].text, 'first')
  assert.equal(pending[0].attempts, 2)
  notifier.stop()
})

test('投递失败时把失败原因写进队列记录（面板可见）', async () => {
  const { store, notifier } = await setup({ followupError: new Error('唤醒会话失败：session not found') })
  const result = await notifier.enqueue('hello')

  assert.equal(result.ok, false)
  const pending = store.load().pending
  assert.equal(pending.length, 1)
  assert.match(pending[0].lastError, /session not found/)
  assert.equal(store.read().lastErrorKind, 'deliver')
  notifier.stop()
})

test('未绑定会话时投递失败，原因明确', async () => {
  const store = new Store({ logger }, { file: fresh() })
  await store.patch({ targetSessionId: '' })
  const notifier = new Notifier({ ctx: { agents: { get: () => undefined, resume: async () => ({}) } }, store, logger })
  const result = await notifier.enqueue('hello')

  assert.equal(result.ok, false)
  assert.match(store.load().pending[0].lastError, /未选择目标会话/)
  notifier.stop()
})

test('唤醒失败会提示「ID 可能不存在」而不是只抛原始错误', async () => {
  const { notifier, store } = await setup({ live: false, resumeError: new Error('session not found') })
  await notifier.enqueue('hello')
  const message = store.load().pending[0].lastError
  assert.match(message, /唤醒会话失败/)
  assert.match(message, /重新点选/)
  notifier.stop()
})

test('队列里的死信不会把新邮件的投递结果污染成失败', async () => {
  const { store, notifier, received } = await setup()
  const accountId = store.activeId()
  await store.commit((current) => ({
    pending: [
      ...current.pending,
      // 一条已经放弃的旧记录：attempts 用尽 + dead
      { id: 'dead-1', accountId, text: 'old', attempts: RETRY_DELAYS.length, dead: true, nextAt: 0, createdAt: 1 },
    ],
  }))

  const result = await notifier.enqueue('fresh')

  assert.equal(result.ok, true, '新邮件送达时不能因为队列里有死信就报失败')
  assert.equal(result.delivered, 1)
  assert.equal(result.failed, 0)
  assert.equal(result.dead, 1)
  assert.equal(received.length, 1)
  // 死信仍留在队列里，面板可见
  assert.equal(store.load().pending.filter((row) => row.dead === true).length, 1)
  notifier.stop()
})

test('重试次数用尽的那一轮就被标成死信，且不计入 failed', async () => {
  const { store, notifier } = await setup({ followupError: new Error('nope') })
  const accountId = store.activeId()
  await store.commit((current) => ({
    pending: [
      ...current.pending,
      { id: 'last-try', accountId, text: 'x', attempts: RETRY_DELAYS.length, nextAt: 0, createdAt: 1 },
    ],
  }))

  const result = await notifier.drain()

  assert.equal(result.failed, 0)
  assert.equal(result.dead, 1)
  assert.equal(store.load().pending[0].dead, true)
  notifier.stop()
})
