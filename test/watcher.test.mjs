import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { Watcher } from '../lib/watcher.js'
import { classifyError } from '../lib/imap.js'

const ctx = { logger: { warn() {}, info() {} } }
const fresh = () => join(mkdtempSync(join(tmpdir(), 'mailwatch-w-')), 'state.json')

function fakeClient(state) {
  return {
    usable: true,
    async connect() {
      if (state.connectError) throw state.connectError
    },
    async openInbox() { return {} },
    async status() { return { ...state.status } },
    // 服务器端 UID SEARCH：判定有没有新邮件的权威依据。
    async searchFrom(from) {
      if (state.searchError) throw state.searchError
      const uids = Array.isArray(state.searchUids)
        ? state.searchUids
        : (state.mails || []).map((mail) => mail.uid)
      return [...new Set(uids)].filter((uid) => uid >= from).sort((a, b) => a - b)
    },
    async fetchUids(uids) {
      if (state.fetchError) throw state.fetchError
      const wanted = new Set(uids)
      return (state.mails || []).filter((mail) => wanted.has(mail.uid))
    },
    async fetchRange(from, to) {
      if (state.fetchError) throw state.fetchError
      return (state.mails || []).filter((mail) => mail.uid >= from && mail.uid <= to)
    },
    async logout() { state.loggedOut = true },
  }
}

async function makeWatcher(state, overrides = {}) {
  const store = new Store(ctx, { file: fresh() })
  await store.patch({
    enabled: true,
    address: 'me@163.com',
    authCode: 'code',
    targetSessionId: 's1',
    ...(overrides.store || {}),
  })
  const texts = []
  const notifier = overrides.notifier ?? {
    enqueue: async (text) => { texts.push(text); return { ok: true } },
  }
  const watcher = new Watcher({
    ctx,
    store,
    notifier,
    createClient: () => fakeClient(state),
    logger: ctx.logger,
  })
  return { store, watcher, texts }
}

const mail = (uid) => ({
  uid,
  subject: `第 ${uid} 封`,
  from: { name: 'A', address: 'a@corp.com' },
  to: [{ address: 'me@163.com' }],
  flags: [],
  headers: {},
  date: new Date(),
})

test('首次连接只记基线，不提醒历史邮件', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 4 } }
  const { store, watcher, texts } = await makeWatcher(state)
  await watcher.start()
  assert.equal(watcher.state, 'watching')
  assert.deepEqual(store.read().cursor, { uidValidity: '7', lastUid: 100 })
  assert.equal(texts.length, 0)
  await watcher.stop()
})

test('后续到达的新邮件被合并成一条提醒并推进游标', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 4 } }
  const { store, watcher, texts } = await makeWatcher(state)
  await watcher.start()

  state.mails = [mail(101), mail(102)]
  state.status = { uidNext: 103, uidValidity: '7', messages: 102, unseen: 6 }
  const result = await watcher.check()

  assert.equal(result.newCount, 2)
  assert.equal(texts.length, 1)
  assert.match(texts[0], /uid=101/)
  assert.match(texts[0], /uid=102/)
  assert.equal(texts[0].split('\n').length, 3)
  assert.equal(store.read().cursor.lastUid, 102)
  await watcher.stop()
})

test('没有新邮件时不提醒', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { watcher, texts } = await makeWatcher(state)
  await watcher.start()
  await watcher.check()
  await watcher.check()
  assert.equal(texts.length, 0)
  await watcher.stop()
})

test('UIDVALIDITY 变化时重置基线，不补发历史', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { store, watcher, texts } = await makeWatcher(state)
  await watcher.start()

  state.mails = [mail(1), mail(2), mail(3)]
  state.status = { uidNext: 5, uidValidity: '8', messages: 4, unseen: 1 }
  const result = await watcher.check()

  assert.equal(result.baseline, true)
  assert.equal(texts.length, 0)
  assert.deepEqual(store.read().cursor, { uidValidity: '8', lastUid: 4 })
  await watcher.stop()
})

test('同一 uid 重复出现不会二次提醒', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { store, watcher, texts } = await makeWatcher(state)
  await watcher.start()

  state.mails = [mail(101)]
  state.status = { uidNext: 102, uidValidity: '7', messages: 101, unseen: 1 }
  await watcher.check()
  assert.equal(texts.length, 1)

  // 人为把游标退回去，模拟「游标没推进但邮件仍被取到」
  await store.setCursor({ uidValidity: '7', lastUid: 100 })
  await watcher.check()
  assert.equal(texts.length, 1)
  await watcher.stop()
})

test('认证失败 → halted，且不排重连、不起心跳', async () => {
  const state = {
    status: { uidNext: 1, uidValidity: '1' },
    connectError: Object.assign(new Error('AUTHENTICATIONFAILED: invalid credentials'), { code: 'AUTHENTICATIONFAILED' }),
  }
  const { watcher, store } = await makeWatcher(state)
  await watcher.start()
  assert.equal(watcher.state, 'halted')
  assert.equal(watcher.reconnectTimer, null)
  assert.equal(watcher.heartbeat, null)
  assert.match(store.read().lastError, /授权码|登录失败/)
  assert.equal(store.read().lastErrorKind, 'auth')
})

test('Unsafe Login → halted，不被当成网络错误重试', async () => {
  const state = {
    status: { uidNext: 1, uidValidity: '1' },
    connectError: new Error('EXAMINE Unsafe Login. Please contact kefu@188.com for help'),
  }
  const { watcher, store } = await makeWatcher(state)
  await watcher.start()
  assert.equal(watcher.state, 'halted')
  assert.equal(watcher.reconnectTimer, null)
  assert.equal(store.read().lastErrorKind, 'unsafe-login')
})

test('网络错误 → backoff 并排重连', async () => {
  const state = {
    status: { uidNext: 1, uidValidity: '1' },
    connectError: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
  }
  const { watcher } = await makeWatcher(state)
  await watcher.start()
  assert.equal(watcher.state, 'backoff')
  assert.notEqual(watcher.reconnectTimer, null)
  await watcher.stop()
})

test('未启用时不建立连接', async () => {
  const state = { status: { uidNext: 1, uidValidity: '1' }, connected: false }
  const { watcher } = await makeWatcher(state, { store: { enabled: false } })
  await watcher.start()
  assert.equal(watcher.state, 'idle')
  assert.equal(watcher.client, null)
})

test('错误分类：认证类不重试，网络类重试', () => {
  assert.equal(classifyError(new Error('AUTHENTICATIONFAILED')).retry, false)
  assert.equal(classifyError(new Error('Unsafe Login')).kind, 'unsafe-login')
  assert.equal(classifyError(new Error('connect ETIMEDOUT')).retry, true)
  assert.equal(classifyError(new Error('boom')).retry, true)
})

test('并发 check 只建一条连接（重入锁）', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 1 } }
  let created = 0
  const store = new Store(ctx, { file: fresh() })
  await store.patch({ enabled: true, address: 'me@163.com', authCode: 'code', targetSessionId: 's1' })
  const watcher = new Watcher({
    ctx,
    store,
    notifier: { enqueue: async () => ({ ok: true }) },
    createClient: () => { created += 1; return fakeClient(state) },
    logger: ctx.logger,
  })
  await watcher.start()
  assert.equal(created, 1)
  // 模拟长连接掉线：三条检查同时进来，只有一条能真正重连
  watcher.client = null
  await Promise.all([watcher.check(), watcher.check(), watcher.check()])
  assert.equal(created, 2)
  await watcher.stop()
})

test('一批 120 封拆成 3 条消息投递，一封都不丢', async () => {
  const state = { status: { uidNext: 1, uidValidity: '9', messages: 0, unseen: 0 } }
  const { store, watcher, texts } = await makeWatcher(state)
  await watcher.start() // 基线：lastUid = 0
  state.mails = Array.from({ length: 120 }, (_, i) => mail(1 + i))
  state.status = { uidNext: 121, uidValidity: '9', messages: 120, unseen: 120 }

  const result = await watcher.check()
  assert.equal(result.newCount, 120)
  assert.equal(texts.length, 3) // 50 + 50 + 20
  assert.equal(texts.reduce((sum, text) => sum + text.split('\n').length - 1, 0), 120)
  await watcher.stop()
})

test('单次检查最多拉 200 封，其余留给下一轮', async () => {
  const state = { status: { uidNext: 1, uidValidity: '9', messages: 0, unseen: 0 } }
  const { store, watcher } = await makeWatcher(state)
  await watcher.start()
  state.mails = Array.from({ length: 500 }, (_, i) => mail(1 + i))
  state.status = { uidNext: 501, uidValidity: '9', messages: 500, unseen: 500 }

  const first = await watcher.check()
  assert.equal(first.newCount, 200)
  assert.equal(first.more, true)
  assert.equal(store.read().cursor.lastUid, 200)

  const second = await watcher.check()
  assert.equal(second.newCount, 200)
  assert.equal(store.read().cursor.lastUid, 400)
  await watcher.stop()
})

function borrowHarness(state) {
  const store = new Store(ctx, { file: fresh() })
  const counter = { created: 0 }
  const watcher = new Watcher({
    ctx,
    store,
    notifier: { enqueue: async () => ({ ok: true }) },
    createClient: () => { counter.created += 1; return fakeClient(state) },
    logger: ctx.logger,
  })
  return { store, watcher, counter }
}

test('长连接在时工具调用直接复用，不新建连接', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { store, watcher, counter } = borrowHarness(state)
  await store.patch({ enabled: true, address: 'me@163.com', authCode: 'code' })
  await watcher.start()
  assert.equal(counter.created, 1)

  await watcher.withClient(async () => 'a')
  await watcher.withClient(async () => 'b')
  assert.equal(counter.created, 1)
  await watcher.stop()
})

test('断线期间并发工具调用只建一条临时连接，5 秒内复用', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { store, watcher, counter } = borrowHarness(state)
  await store.patch({ enabled: true, address: 'me@163.com', authCode: 'code' })
  // 不 start：模拟长连接已断、退避定时器还没到
  const results = await Promise.all([
    watcher.withClient(async () => { await new Promise((r) => setTimeout(r, 5)); return 1 }),
    watcher.withClient(async () => { await new Promise((r) => setTimeout(r, 5)); return 2 }),
    watcher.withClient(async () => { await new Promise((r) => setTimeout(r, 5)); return 3 }),
  ])
  assert.deepEqual(results, [1, 2, 3])
  assert.equal(counter.created, 1)
  await watcher.stop()
})

test('stop 会关掉临时连接，不留半开 socket', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { store, watcher, counter } = borrowHarness(state)
  await store.patch({ enabled: true, address: 'me@163.com', authCode: 'code' })
  await watcher.withClient(async () => true)
  assert.equal(counter.created, 1)
  assert.ok(watcher.borrowed !== null)
  await watcher.stop()
  assert.equal(watcher.borrowed, null)
  assert.equal(state.loggedOut, true)
})

test('检查完新邮件后写入「最近到达」摘要', async () => {
  const state = { status: { uidNext: 1, uidValidity: '9', messages: 0, unseen: 0 } }
  const { store, watcher } = await makeWatcher(state)
  await watcher.start() // 基线
  state.mails = [mail(1), mail(2)]
  state.status = { uidNext: 3, uidValidity: '9', messages: 2, unseen: 2 }
  await watcher.check()

  const recent = store.read().recent
  assert.equal(recent.length, 2)
  // 最新的一封排最前
  assert.equal(recent[0].uid, 2)
  assert.match(recent[0].subj, /第 2 封/)
  await watcher.stop()
})

test('投递失败要体现在 check 结果里（入队 ≠ 送达）', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { watcher } = await makeWatcher(state, {
    notifier: {
      async enqueue() {
        return { ok: false, delivered: 0, failed: 1 }
      },
    },
  })
  await watcher.start()

  state.mails = [mail(101)]
  state.status = { uidNext: 102, uidValidity: '7', messages: 101, unseen: 1 }
  const result = await watcher.check()

  assert.equal(result.newCount, 1)
  assert.equal(result.queued, 1)
  assert.deepEqual(result.delivery, { ok: false, delivered: 0, failed: 1, dead: 0 })
  // 已入队（记录在 pending 里），游标照常推进，避免重复提醒
  assert.equal(store_lastUid(watcher), 101)
  await watcher.stop()
})

function store_lastUid(watcher) {
  return watcher.store.read().cursor.lastUid
}

test('检查进行中再次触发会排队补跑，不漏掉新邮件事件', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { watcher } = await makeWatcher(state)
  await watcher.start()

  let release
  const gate = new Promise((resolve) => { release = resolve })
  const realStatus = watcher.client.status.bind(watcher.client)
  watcher.client.status = async () => { await gate; return realStatus() }

  const first = watcher.check()
  const second = await watcher.check()
  assert.equal(second.skipped, true)
  assert.match(second.reason, /正在检查/)

  release()
  await first
  // 补跑由 50ms 定时器触发；等它跑完再把闸门放开
  await new Promise((resolve) => setTimeout(resolve, 80))
  watcher.client.status = realStatus
  await watcher.stop()
})

test('认证失败 halted 后，手动检查给出原因而不是「未知错误」', async () => {
  const state = {
    status: { uidNext: 5, uidValidity: '7', messages: 4, unseen: 0 },
    connectError: new Error('AUTHENTICATIONFAILED'),
  }
  const { watcher } = await makeWatcher(state)
  await watcher.start()
  assert.equal(watcher.state, 'halted')

  const result = await watcher.check()
  assert.equal(result.skipped, true)
  assert.match(result.reason, /监听已停止/)
})

test('UIDNEXT 停在原地时，仍按 SEARCH 结果发现新邮件', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { store, watcher, texts } = await makeWatcher(state)
  await watcher.start()
  assert.equal(store.read().cursor.lastUid, 100)

  // 服务器真实多了一封 UID 101，但 STATUS 的 uidNext 没有刷新。
  // 旧实现会算成「没有新邮件」——这正是用户遇到的那条症状。
  state.mails = [mail(101)]
  const result = await watcher.check()

  assert.equal(result.newCount, 1)
  assert.equal(texts.length, 1)
  assert.equal(store.read().cursor.lastUid, 101)
  assert.equal(result.evidence.searched, 1)
  assert.equal(result.evidence.fetched, 1)
  await watcher.stop()
})

test('SEARCH 说新邮件存在但 FETCH 取不到时，保留游标并报错', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { store, watcher, texts } = await makeWatcher(state)
  await watcher.start()

  state.status = { uidNext: 102, uidValidity: '7', messages: 101, unseen: 1 }
  state.searchUids = [101]
  state.mails = [] // 取信封时一封都拿不到
  const result = await watcher.check()

  assert.match(result.error, /FETCH 一封都没取到/)
  assert.equal(result.kind, 'fetch-empty')
  // 关键：游标不能前进，否则这封邮件会被永久跳过
  assert.equal(store.read().cursor.lastUid, 100)
  assert.equal(texts.length, 0)
  await watcher.stop()
})

test('SEARCH 查不到但 UIDNEXT 前进了：给解释，不报错，也不丢信', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { store, watcher } = await makeWatcher(state)
  await watcher.start()

  // 服务端规则把邮件移去了「广告邮件」，INBOX 的 UIDNEXT 却照常前进
  state.status = { uidNext: 103, uidValidity: '7', messages: 101, unseen: 1 }
  state.searchUids = []
  state.mails = []
  const result = await watcher.check()

  assert.equal(result.newCount, 0)
  assert.match(result.note, /UIDNEXT 已到 103/)
  assert.equal(store.read().cursor.lastUid, 102)
  await watcher.stop()
})

test('重新提醒最近 20 封：绕过游标，强制入队且不改游标', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { store, watcher, texts } = await makeWatcher(state)
  await watcher.start()
  assert.equal(store.read().cursor.lastUid, 100)

  // 模拟「服务器已经有一封，但本地游标停着」——正是 AI 没收到时的手动救急场景
  state.mails = [mail(101)]
  state.status = { uidNext: 102, uidValidity: '7', messages: 101, unseen: 1 }
  const result = await watcher.recheckLatest(20)

  assert.equal(result.forced, true)
  assert.equal(result.newCount, 1)
  assert.equal(result.queued, 1)
  assert.equal(texts.length, 1)
  assert.match(texts[0], /101/)
  // 手动重发不能打乱正常收信节奏
  assert.equal(store.read().cursor.lastUid, 100)
  await watcher.stop()
})

test('重新提醒时取不到信封要报错，而不是假装成功', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { watcher, texts } = await makeWatcher(state)
  await watcher.start()

  state.searchUids = [101]
  state.mails = []
  const result = await watcher.recheckLatest(20)

  assert.match(result.error, /取不到最近/)
  assert.equal(texts.length, 0)
  await watcher.stop()
})

test('重新提醒在邮箱为空时给出说明', async () => {
  const state = { status: { uidNext: 1, uidValidity: '7', messages: 0, unseen: 0 } }
  const { watcher } = await makeWatcher(state)
  await watcher.start()

  state.searchUids = []
  const result = await watcher.recheckLatest(20)
  assert.equal(result.newCount, 0)
  assert.match(result.note, /没有可重新提醒/)
  await watcher.stop()
})

test('UID SEARCH 不可用时降级到 UIDNEXT 区间，仍能发现新邮件', async () => {
  const state = { status: { uidNext: 101, uidValidity: '7', messages: 100, unseen: 0 } }
  const { watcher, texts } = await makeWatcher(state)
  await watcher.start()

  state.mails = [mail(101)]
  state.status = { uidNext: 102, uidValidity: '7', messages: 101, unseen: 1 }
  state.searchError = new Error('服务器拒绝了 UID SEARCH')
  const result = await watcher.check()

  assert.equal(result.newCount, 1)
  assert.equal(result.evidence.mode, 'uidnext')
  assert.match(result.evidence.searchError, /UID SEARCH/)
  assert.equal(texts.length, 1)
  await watcher.stop()
})
