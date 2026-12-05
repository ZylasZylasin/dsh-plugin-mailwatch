import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { Manager } from '../lib/manager.js'
import { Notifier } from '../lib/notify.js'

const logger = { warn() {}, info() {} }
const fresh = () => join(mkdtempSync(join(tmpdir(), 'mailwatch-x-')), 'state.json')

function fakeClient(state) {
  return {
    usable: true,
    async connect() { if (state.connectError) throw state.connectError },
    async openInbox() { return {} },
    async status() { return { ...state.status } },
    async fetchRange(from, to) {
      return (state.mails || []).filter((mail) => mail.uid >= from && mail.uid <= to)
    },
    async logout() { state.loggedOut = true },
  }
}

const mail = (uid, subject) => ({
  uid,
  subject: subject || `第 ${uid} 封`,
  from: { name: 'A', address: 'a@corp.com' },
  to: [{ address: 'me@163.com' }],
  flags: [],
  headers: {},
  date: new Date('2026-11-22T01:00:00Z'),
})

/** 两个账号各自一个目标会话，验证投递不会串号。 */
async function setup() {
  const store = new Store({ logger }, { file: fresh() })
  const stateA = { status: { uidNext: 101, uidValidity: '1', messages: 100, unseen: 0 }, mails: [] }
  const stateB = { status: { uidNext: 51, uidValidity: '2', messages: 50, unseen: 0 }, mails: [] }

  const a = await store.addAccount({
    address: 'a@163.com', authCode: 'code-a', enabled: true, targetSessionId: 'sA',
  })
  const b = await store.addAccount({
    address: 'b@163.com', authCode: 'code-b', enabled: true, targetSessionId: 'sB',
  })

  const delivered = []
  const agentFor = (sessionId) => ({
    async whenIdle() {},
    async followup(message) { delivered.push({ sessionId, text: message.content[0].text }) },
  })
  const ctx = {
    logger,
    agents: {
      get(id) { return (id === 'sA' || id === 'sB') ? agentFor(id) : undefined },
    },
  }

  const notifier = new Notifier({ ctx, store, logger })
  const manager = new Manager({
    ctx,
    store,
    notifier,
    logger,
    createClient: (options) => fakeClient(options.address === 'a@163.com' ? stateA : stateB),
  })

  await manager.start()
  return { store, manager, notifier, stateA, stateB, delivered, a, b }
}

test('新邮件只投递到该账号绑定的会话，不串号', async () => {
  const { store, manager, notifier, stateA, stateB, delivered, a, b } = await setup()

  // 基线阶段不提醒
  assert.equal(delivered.length, 0)
  assert.equal(store.account(a.id).cursor.lastUid, 100)
  assert.equal(store.account(b.id).cursor.lastUid, 50)

  stateA.mails = [mail(101, 'A 的新邮件')]
  stateA.status = { uidNext: 102, uidValidity: '1', messages: 101, unseen: 1 }
  await manager.watcherFor(a.id).check()

  assert.equal(delivered.length, 1)
  assert.equal(delivered[0].sessionId, 'sA')
  assert.match(delivered[0].text, /A 的新邮件/)

  // B 完全没动
  assert.equal(store.account(b.id).cursor.lastUid, 50)
  assert.equal(store.account(b.id).recent.length, 0)

  // 最近到达只落在 A 上
  const recentA = store.account(a.id).recent
  assert.equal(recentA.length, 1)
  assert.equal(recentA[0].uid, 101)
  assert.match(recentA[0].subj, /A 的新邮件/)
  assert.equal(store.load().pending.length, 0)

  notifier.stop()
  await manager.stop()
})

test('两个账号各自投递，队列按账号归类', async () => {
  const { store, manager, notifier, stateA, stateB, delivered, a, b } = await setup()

  stateA.mails = [mail(101, 'A1')]
  stateA.status = { uidNext: 102, uidValidity: '1', messages: 101, unseen: 1 }
  stateB.mails = [mail(51, 'B1'), mail(52, 'B2')]
  stateB.status = { uidNext: 53, uidValidity: '2', messages: 52, unseen: 2 }

  await manager.watcherFor(a.id).check()
  await manager.watcherFor(b.id).check()

  assert.equal(delivered.length, 2)
  assert.deepEqual(delivered.map((row) => row.sessionId).sort(), ['sA', 'sB'])
  const textB = delivered.find((row) => row.sessionId === 'sB').text
  assert.match(textB, /B1/)
  assert.match(textB, /B2/)

  assert.equal(store.load().pending.length, 0)
  assert.equal(store.account(a.id).cursor.lastUid, 101)
  assert.equal(store.account(b.id).cursor.lastUid, 52)

  notifier.stop()
  await manager.stop()
})

test('A 的授权码错误不影响 B 继续监听', async () => {
  const store = new Store({ logger }, { file: fresh() })
  const stateA = { status: { uidNext: 1, uidValidity: '1', messages: 0, unseen: 0 }, connectError: Object.assign(new Error('AUTHENTICATIONFAILED'), { code: 'AUTHENTICATIONFAILED' }) }
  const stateB = { status: { uidNext: 1, uidValidity: '2', messages: 0, unseen: 0 }, mails: [] }

  const a = await store.addAccount({ address: 'a@163.com', authCode: 'bad', enabled: true, targetSessionId: 'sA' })
  const b = await store.addAccount({ address: 'b@163.com', authCode: 'good', enabled: true, targetSessionId: 'sB' })

  const delivered = []
  const ctx = {
    logger,
    agents: { get: () => ({ async whenIdle() {}, async followup(message) { delivered.push(message) } }) },
  }
  const notifier = new Notifier({ ctx, store, logger })
  const manager = new Manager({
    ctx,
    store,
    notifier,
    logger,
    createClient: (options) => fakeClient(options.address === 'a@163.com' ? stateA : stateB),
  })
  await manager.start()

  assert.equal(manager.statusOf(a.id).state, 'halted')
  assert.equal(manager.statusOf(b.id).state, 'watching')

  stateB.mails = [mail(1, 'B 仍然能收')]
  stateB.status = { uidNext: 2, uidValidity: '2', messages: 1, unseen: 1 }
  await manager.watcherFor(b.id).check()
  assert.equal(delivered.length, 1)
  assert.match(delivered[0].content[0].text, /B 仍然能收/)

  notifier.stop()
  await manager.stop()
})

test('停用一个账号后，它的新邮件不再被拉取', async () => {
  const { store, manager, notifier, stateA, stateB, delivered, a } = await setup()

  await store.patchAccount(a.id, { enabled: false })
  await manager.start()

  stateA.mails = [mail(101, '停用后的邮件')]
  stateA.status = { uidNext: 102, uidValidity: '1', messages: 101, unseen: 1 }
  // 实例已移除，watcherFor 会新建一个但不会自动运行
  const watcher = manager.watcherFor(a.id)
  assert.equal(watcher.running, false)
  // 即便有人手动触发检查，也必须被开关挡住（面板的「立即检查」就走这条）
  const result = await watcher.check()
  assert.equal(result.skipped, true)
  assert.equal(delivered.length, 0)
  assert.equal(store.account(a.id).cursor.lastUid, 100)

  notifier.stop()
  await manager.stop()
})
