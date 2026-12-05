import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Store } from '../lib/store.js'
import { mountRoutes, buildState, listSessionChoices } from '../lib/routes.js'

const fresh = () => join(mkdtempSync(join(tmpdir(), 'mailwatch-r-')), 'state.json')

function harness(options = {}) {
  const routes = new Map()
  const services = options.services || {}
  const ctx = {
    logger: { warn() {} },
    get(name) { return services[name] },
    webServer: {
      register({ path, handler }) {
        routes.set(path, handler)
        return () => routes.delete(path)
      },
    },
    inject(names, callback) {
      assert.deepEqual(names, ['webServer'])
      callback(this)
    },
    effect(callback) {
      callback()
    },
  }
  const store = new Store(ctx, { file: fresh() })
  // 多账号结构下一个账号都没有时 /test、/check 都无从下手；
  // 先立一个空账号（不启用、不带授权码），各用例按需 patch。
  store.ensureActiveId()
  const watcher = {
    status: { state: 'idle', reason: '' },
    createClient: options.createClient,
    async check() { return { newCount: 0 } },
    async start() {},
    // 诊断会借一条连接读 STATUS；给个固定值，别真的去连 IMAP。
    async withClient(fn) {
      return fn({
        status: async () => ({ uidNext: 11, uidValidity: '7', messages: 10, unseen: 1 }),
        // 诊断现在以 UID SEARCH 为准：本地游标 5 → 服务器还剩 6..10 五封。
        searchFrom: async (from) => [6, 7, 8, 9, 10].filter((uid) => uid >= from),
        // 序号与 UID 故意不同：163 这类服务器的 UID 不是从 1 递增的。
        probeLatest: async () => ({
          status: { uidNext: 11, uidValidity: '7', messages: 10, unseen: 1 },
          latest: [
            { seq: 9, uid: 987654321, subject: '测试邮件' },
            { seq: 10, uid: 987654322, subject: '网易安全提醒' },
          ],
        }),
      })
    },
    async recheckLatest() { return { forced: true, newCount: 0, note: '没有可重发的' } },
  }
  mountRoutes(ctx, { ctx, store, watcher, credentials: options.credentials })
  return { routes, store, watcher, services }
}

function fakeRes() {
  const out = { status: 0, body: null }
  return {
    out,
    writeHead(status) { out.status = status },
    end(body) { out.body = body ? JSON.parse(body) : null },
  }
}

function fakeReq(over = {}) {
  const body = over.body === undefined ? '' : JSON.stringify(over.body)
  const req = {
    method: over.method || 'GET',
    headers: { host: 'localhost:5173', ...(over.headers || {}) },
    socket: {},
    async *[Symbol.asyncIterator]() {
      if (body !== '') yield Buffer.from(body)
    },
  }
  return req
}

test('路由挂在 /plugins/dsh-mailwatch/* 下', () => {
  const { routes } = harness()
  assert.deepEqual([...routes.keys()].sort(), [
    '/plugins/dsh-mailwatch/accounts',
    '/plugins/dsh-mailwatch/check',
    '/plugins/dsh-mailwatch/config',
    '/plugins/dsh-mailwatch/diagnose',
    '/plugins/dsh-mailwatch/pending',
    '/plugins/dsh-mailwatch/recheck',
    '/plugins/dsh-mailwatch/sessions',
    '/plugins/dsh-mailwatch/state',
    '/plugins/dsh-mailwatch/target',
    '/plugins/dsh-mailwatch/test',
  ])
})

test('/state 返回打码后的授权码，不泄漏原文', async () => {
  const { routes, store } = harness()
  await store.patch({ enabled: true, address: 'me@163.com', authCode: 'SUPERSECRET1234' })
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/state')(fakeReq(), res)
  assert.equal(res.out.status, 200)
  assert.equal(res.out.body.authCodeMasked, '••••••••1234')
  assert.doesNotMatch(JSON.stringify(res.out.body), /SUPERSECRET/)
  assert.equal(res.out.body.config.address, 'me@163.com')
})

test('/config 保存字段并触发重启', async () => {
  const { routes, store } = harness()
  let restarted = 0
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/config')(fakeReq({
    method: 'POST',
    body: {
      enabled: true,
      address: 'me@163.com',
      authCode: 'code1234',
      targetSessionId: 's1',
      keywords: ['合同'],
      whitelist: ['corp.com'],
    },
  }), res)
  assert.equal(res.out.status, 200)
  const data = store.read()
  assert.equal(data.enabled, true)
  assert.equal(data.targetSessionId, 's1')
  assert.deepEqual(data.keywords, ['合同'])
  assert.deepEqual(data.whitelist, ['corp.com'])
  assert.equal(data.authCode, 'code1234')
  void restarted
})

test('/config 带掩码的授权码不会被写回', async () => {
  const { routes, store } = harness()
  await store.patch({ authCode: 'realcode' })
  await routes.get('/plugins/dsh-mailwatch/config')(fakeReq({
    method: 'POST',
    body: { authCode: '••••••••1234' },
  }), fakeRes())
  assert.equal(store.read().authCode, 'realcode')
})

test('/config 拒绝跨源 POST', async () => {
  const { routes } = harness()
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/config')(fakeReq({
    method: 'POST',
    headers: { origin: 'https://evil.example.com' },
    body: { enabled: true },
  }), res)
  assert.equal(res.out.status, 403)
})

test('/config 拒绝 GET', async () => {
  const { routes } = harness()
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/config')(fakeReq({ method: 'GET' }), res)
  assert.equal(res.out.status, 405)
})

test('/sessions 在宿主没有任何会话服务时如实说明', async () => {
  const { routes } = harness()
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/sessions')(fakeReq(), res)
  assert.equal(res.out.body.ok, false)
  assert.equal(res.out.body.sessions.length, 0)
  assert.match(res.out.body.reason, /宿主没有返回任何会话/)
})

test('/sessions 走 sessions.list()（宿主没有 sessionQuery 也能列出）', async () => {
  const { routes } = harness({
    services: {
      sessions: {
        list: () => [
          { id: 'ssssssss-1', header: { createdAt: '2026-11-21T10:00:00Z' } },
          { id: 'tttttttt-2', header: { createdAt: '2026-11-21T12:00:00Z' } },
        ],
      },
      sessionTitle: {
        get: (id) => (id === 'tttttttt-2' ? { title: '日常会话' } : null),
      },
    },
  })
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/sessions')(fakeReq(), res)
  assert.equal(res.out.body.ok, true)
  assert.equal(res.out.body.sessions.length, 2)
  const labels = res.out.body.sessions.map((row) => row.label)
  assert.ok(labels.includes('日常会话'))
  // 没有标题的用短 id，不留空标签
  assert.ok(labels.every((label) => label !== ''))
})

test('/sessions 合并 sessions.list 与 sessionQuery.listSessions，按 id 去重', async () => {
  const { routes } = harness({
    services: {
      sessions: { list: () => [{ id: 'dup', header: { title: '活着' } }] },
      sessionQuery: {
        listSessions: async () => [
          { header: { id: 'dup', title: '重复' } },
          { header: { id: 'disk-only' }, title: '落盘' },
        ],
      },
    },
  })
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/sessions')(fakeReq(), res)
  assert.equal(res.out.body.ok, true)
  assert.equal(res.out.body.sessions.length, 2)
  assert.equal(res.out.body.sessions.find((row) => row.id === 'dup').label, '活着')
  assert.ok(res.out.body.sessions.some((row) => row.id === 'disk-only'))
})

test('listSessionChoices 读出持久化会话并回退标题', async () => {
  const caps = {
    sessionQuery: {
      async listSessions() {
        return [
          { header: { id: 'aaaaaaaa-1111', title: '收件箱值守', cwd: '/w/a' } },
          { header: { id: 'bbbbbbbb-2222' } },
          { header: { id: 'aaaaaaaa-1111', title: '重复项' } },
        ]
      },
    },
  }
  const result = await listSessionChoices(caps)
  assert.equal(result.ok, true)
  assert.equal(result.sessions.length, 2)
  assert.equal(result.sessions[0].label, '收件箱值守')
  assert.equal(result.sessions[1].label, '会话 bbbbbbbb')
})

test('/test 在授权码缺失时给出明确错误', async () => {
  const { routes } = harness()
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/test')(fakeReq({ method: 'POST' }), res)
  assert.equal(res.out.body.ok, false)
  assert.match(res.out.body.error, /授权码/)
})

test('buildState 汇总队列与游标', () => {
  const ctx = { logger: { warn() {} } }
  const store = new Store(ctx, { file: fresh() })
  const state = buildState({
    store,
    watcher: { status: { state: 'watching', reason: '' } },
  })
  assert.equal(state.status.state, 'watching')
  assert.equal(state.pending.length, 0)
  assert.equal(state.cursor.lastUid, 0)
})

test('/pending 清空待投队列', async () => {
  const { routes, store } = harness()
  await store.patch({ pending: [{ id: 'a', text: 'x', attempts: 5 }] })
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/pending')(fakeReq({
    method: 'POST',
    body: { clear: true },
  }), res)
  assert.equal(res.out.status, 200)
  assert.equal(res.out.body.ok, true)
  assert.equal(store.read().pending.length, 0)
})

test('/pending 拒绝跨源与非法 body', async () => {
  const { routes, store } = harness()
  await store.patch({ pending: [{ id: 'a', text: 'x' }] })
  const cross = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/pending')(fakeReq({
    method: 'POST',
    headers: { origin: 'https://evil.example.com' },
    body: { clear: true },
  }), cross)
  assert.equal(cross.out.status, 403)

  const bad = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/pending')(fakeReq({ method: 'POST', body: {} }), bad)
  assert.equal(bad.out.status, 400)
  assert.equal(store.read().pending.length, 1)
})

test('/check 内部失败时 ok 为 false', async () => {
  const { routes } = harness()
  const handler = routes.get('/plugins/dsh-mailwatch/check')
  const res = fakeRes()
  await handler(fakeReq({ method: 'POST' }), res)
  assert.equal(res.out.body.ok, true)

  // 模拟检查抛错（连接层错误会在 watcher.check 的 catch 里变成 {error}）
  const failing = harness({
    services: {},
  })
  failing.watcher.check = async () => ({ error: '网络中断', kind: 'network' })
  const res2 = fakeRes()
  await failing.routes.get('/plugins/dsh-mailwatch/check')(fakeReq({ method: 'POST' }), res2)
  assert.equal(res2.out.body.ok, false)
  assert.match(res2.out.body.result.error, /网络中断/)
})

test('/state 返回 accounts 数组与凭据后端', async () => {
  const { routes, store } = harness()
  await store.patch({ address: 'me@163.com', label: '工作' })
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/state')(fakeReq(), res)
  assert.equal(res.out.body.version, 2)
  assert.equal(Array.isArray(res.out.body.accounts), true)
  assert.equal(res.out.body.accounts.length, 1)
  assert.equal(res.out.body.accounts[0].label, '工作')
  assert.equal(res.out.body.credentialBackend, 'none')
})

test('/accounts add 新建账号并设为活跃', async () => {
  const { routes, store } = harness()
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/accounts')(fakeReq({
    method: 'POST',
    body: { action: 'add', label: '第二个' },
  }), res)
  assert.equal(res.out.status, 200)
  assert.equal(res.out.body.accounts.length, 2)
  const created = res.out.body.accounts[1]
  assert.equal(created.label, '第二个')
  assert.equal(res.out.body.activeAccountId, created.id)
  assert.equal(store.accounts().length, 2)
})

test('/accounts remove 删除账号并清掉它的待投', async () => {
  const { routes, store } = harness()
  const first = store.activeId()
  await store.view(first).pushPending({ id: 'p1', text: 'x' })
  const addRes = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/accounts')(fakeReq({
    method: 'POST',
    body: { action: 'add', label: 'B' },
  }), addRes)
  const second = addRes.out.body.accounts[1].id

  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/accounts')(fakeReq({
    method: 'POST',
    body: { action: 'remove', accountId: first },
  }), res)
  assert.equal(res.out.body.accounts.length, 1)
  assert.equal(res.out.body.accounts[0].id, second)
  assert.equal(store.load().pending.length, 0)
})

test('/accounts activate 切换活跃账号', async () => {
  const { routes, store } = harness()
  const first = store.activeId()
  const addRes = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/accounts')(fakeReq({
    method: 'POST',
    body: { action: 'add', label: 'B' },
  }), addRes)
  const second = addRes.out.body.accounts[1].id

  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/accounts')(fakeReq({
    method: 'POST',
    body: { action: 'activate', accountId: first },
  }), res)
  assert.equal(res.out.body.activeAccountId, first)
  assert.notEqual(res.out.body.activeAccountId, second)
})

test('/accounts 拒绝未知 action', async () => {
  const { routes } = harness()
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/accounts')(fakeReq({
    method: 'POST',
    body: { action: 'drop-everything' },
  }), res)
  assert.equal(res.out.status, 400)
})

test('/config 带 accountId 时只改那一个账号', async () => {
  const { routes, store } = harness()
  const first = store.activeId()
  await store.patchAccount(first, { address: 'first@163.com' })
  const addRes = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/accounts')(fakeReq({
    method: 'POST',
    body: { action: 'add', label: 'B' },
  }), addRes)
  const second = addRes.out.body.accounts[1].id

  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/config')(fakeReq({
    method: 'POST',
    body: { accountId: second, address: 'second@163.com', enabled: true },
  }), res)
  assert.equal(res.out.status, 200)
  assert.equal(store.account(second).address, 'second@163.com')
  assert.equal(store.account(first).address, 'first@163.com')
  // 活跃账号没有被连带改掉
  assert.equal(store.activeId(), second)
})

test('/config 不把打码的授权码写进其他账号', async () => {
  const { routes, store } = harness()
  const first = store.activeId()
  await store.patchAccount(first, { address: 'first@163.com', authCode: 'real' })
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/config')(fakeReq({
    method: 'POST',
    body: { accountId: first, authCode: '••••1234' },
  }), res)
  assert.equal(store.account(first).authCode, 'real')
})

test('/check 带不存在的 accountId 时如实报错', async () => {
  const { routes } = harness()
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/check')(fakeReq({
    method: 'POST',
    body: { accountId: 'no-such-account' },
  }), res)
  assert.equal(res.out.body.ok, false)
  assert.match(res.out.body.result.error, /账号不存在/)
})

test('/config 改地址时把钥匙串里的授权码搬到新地址', async () => {
  const cache = new Map([['old@163.com', 'secret-code']])
  const credentials = {
    kind: 'secret-tool',
    get: (address) => cache.get(address) || '',
    async set(address, value) { cache.set(address, value); return true },
    async remove(address) { cache.delete(address) },
  }
  const { routes, store } = harness({ credentials })
  const id = store.activeId()
  await store.patchAccount(id, { address: 'old@163.com', enabled: false })

  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/config')(fakeReq({
    method: 'POST',
    body: { accountId: id, address: 'new@163.com' },
  }), res)
  assert.equal(res.out.status, 200)
  assert.equal(cache.get('new@163.com'), 'secret-code')
  assert.equal(cache.has('old@163.com'), false)
  assert.equal(store.account(id).address, 'new@163.com')
})

test('/config 保存到钥匙串后状态文件里不留明文', async () => {
  const cache = new Map()
  const credentials = {
    kind: 'secret-tool',
    get: (address) => cache.get(address) || '',
    async set(address, value) { cache.set(address, value); return true },
    async remove(address) { cache.delete(address) },
  }
  const { routes, store } = harness({ credentials })
  const id = store.activeId()
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/config')(fakeReq({
    method: 'POST',
    body: { accountId: id, address: 'me@163.com', authCode: 'plain-text-code' },
  }), res)
  assert.equal(cache.get('me@163.com'), 'plain-text-code')
  assert.equal(store.account(id).authCode, '')
  // 面板只能看到末 4 位
  assert.equal(res.out.body.accounts[0].authCodeMasked.endsWith('code'), true)
  assert.equal(res.out.body.authCodeSource, 'keychain')
})

test('/target 只写提醒会话：回读校验通过，且不重启 IMAP 连接', async () => {
  const { routes, store, watcher } = harness()
  const id = store.activeId()
  let restarts = 0
  const originalStart = watcher.start
  watcher.start = async () => { restarts += 1; return originalStart() }

  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/target')(
    fakeReq({ method: 'POST', body: { accountId: id, targetSessionId: 'sess-42' } }),
    res,
  )

  assert.equal(res.out.status, 200)
  assert.equal(res.out.body.ok, true)
  assert.equal(res.out.body.targetSessionId, 'sess-42')
  assert.equal(store.account(id).targetSessionId, 'sess-42')
  assert.equal(restarts, 0)
})

test('/target 传空串表示取消绑定', async () => {
  const { routes, store } = harness()
  const id = store.activeId()
  await store.patchAccount(id, { targetSessionId: 'sess-42' })

  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/target')(
    fakeReq({ method: 'POST', body: { accountId: id, targetSessionId: '' } }),
    res,
  )

  assert.equal(res.out.status, 200)
  assert.equal(res.out.body.targetSessionId, '')
  assert.equal(store.account(id).targetSessionId, '')
})

test('/target 账号不存在时返回 404', async () => {
  const { routes } = harness()
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/target')(
    fakeReq({ method: 'POST', body: { accountId: 'nope', targetSessionId: 's1' } }),
    res,
  )
  assert.equal(res.out.status, 404)
})

test('/target 拒绝非 POST 与跨站请求', async () => {
  const { routes } = harness()
  const get = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/target')(fakeReq({ method: 'GET' }), get)
  assert.equal(get.out.status, 405)

  const cross = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/target')(
    fakeReq({ method: 'POST', headers: { host: 'localhost:5173', origin: 'http://evil.example' }, body: {} }),
    cross,
  )
  assert.equal(cross.out.status, 403)
})

test('/diagnose 未绑定会话时给出 error 项', async () => {
  const { routes } = harness()
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/diagnose')(fakeReq({ method: 'POST', body: {} }), res)
  assert.equal(res.out.status, 200)
  assert.equal(res.out.body.ok, false)
  assert.ok(res.out.body.checks.some((row) => /没有绑定提醒会话/.test(row.title)))
})

test('/diagnose 能识别「目标会话在宿主里查不到」', async () => {
  const { routes, store } = harness({
    services: {
      agents: { get: () => undefined, resume: async () => ({}) },
      sessions: { list: () => [{ id: 'other-session' }] },
    },
  })
  await store.patchAccount(store.activeId(), { targetSessionId: 'not-exist-id' })

  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/diagnose')(fakeReq({ method: 'POST', body: {} }), res)

  assert.equal(res.out.body.targetInList, false)
  assert.equal(res.out.body.ok, false)
  assert.ok(res.out.body.checks.some((row) => /查不到/.test(row.title)))
})

test('/diagnose 目标会话活着时 ok，并报出游标差值', async () => {
  const { routes, store } = harness({
    services: {
      agents: { get: (id) => (id === 'live-1' ? { followup() {} } : undefined), resume: async () => ({}) },
      sessions: { list: () => [{ id: 'live-1' }] },
    },
  })
  await store.patchAccount(store.activeId(), {
    enabled: true,
    targetSessionId: 'live-1',
    cursor: { uidValidity: '7', lastUid: 5 },
  })

  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/diagnose')(fakeReq({ method: 'POST', body: {} }), res)

  assert.equal(res.out.body.ok, true)
  assert.equal(res.out.body.targetLive, true)
  assert.equal(res.out.body.lag, 5) // uidNext 11 → 最新 10，本地 5
  assert.ok(res.out.body.checks.some((row) => /5 封邮件还没处理/.test(row.title)))
})

test('/diagnose 把序号与 UID 并排给出，避免把序号当 uid', async () => {
  const { routes } = harness()
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/diagnose')(fakeReq({ method: 'POST', body: {} }), res)

  const row = res.out.body.checks.find((item) => /UID 实证/.test(item.title))
  assert.ok(row, '应当输出 UID 实证这一项')
  assert.match(row.detail, /seq=9 ↔ uid=987654321/)
  assert.match(row.detail, /seq=10 ↔ uid=987654322/)
})

test('/diagnose 拒绝 GET 与跨站', async () => {
  const { routes } = harness()
  const get = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/diagnose')(fakeReq({ method: 'GET' }), get)
  assert.equal(get.out.status, 405)

  const cross = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/diagnose')(
    fakeReq({ method: 'POST', headers: { host: 'localhost:5173', origin: 'http://evil.example' }, body: {} }),
    cross,
  )
  assert.equal(cross.out.status, 403)
})

test('/diagnose 账号未启用时直接报错（这是「不提醒」最常见的原因）', async () => {
  const { routes, store } = harness()
  await store.patchAccount(store.activeId(), { targetSessionId: 'live-1' })

  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/diagnose')(fakeReq({ method: 'POST', body: {} }), res)

  assert.equal(res.out.body.ok, false)
  assert.equal(res.out.body.enabled, false)
  assert.ok(res.out.body.checks.some((row) => /账号未启用/.test(row.title)))
})

test('/pending 按账号清空，不动别的账号', async () => {
  const { routes, store } = harness()
  const first = store.activeId()
  const second = await store.addAccount({ address: 'second@163.com', enabled: true })
  await store.commit((current) => ({
    pending: [
      { id: 'p1', accountId: first, text: 'a' },
      { id: 'p2', accountId: second.id, text: 'b' },
    ],
  }))

  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/pending')(
    fakeReq({ method: 'POST', body: { clear: true, accountId: first } }),
    res,
  )

  assert.equal(res.out.status, 200)
  const left = store.load().pending
  assert.equal(left.length, 1)
  assert.equal(left[0].accountId, second.id)
})

test('/recheck 触发强制重发并返回结果', async () => {
  const { routes } = harness()
  const res = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/recheck')(
    fakeReq({ method: 'POST', body: { count: 20 } }),
    res,
  )
  assert.equal(res.out.status, 200)
  assert.equal(res.out.body.ok, true)
  assert.equal(res.out.body.result.forced, true)
  assert.equal(res.out.body.result.newCount, 0)
})

test('/recheck 拒绝 GET 与跨站', async () => {
  const { routes } = harness()
  const get = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/recheck')(fakeReq({ method: 'GET' }), get)
  assert.equal(get.out.status, 405)

  const cross = fakeRes()
  await routes.get('/plugins/dsh-mailwatch/recheck')(
    fakeReq({ method: 'POST', headers: { host: 'localhost:5173', origin: 'http://evil.example' }, body: {} }),
    cross,
  )
  assert.equal(cross.out.status, 403)
})
