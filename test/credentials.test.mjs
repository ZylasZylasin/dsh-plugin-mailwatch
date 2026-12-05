import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CredentialStore, run, defaultCredentialDir } from '../lib/credentials.js'
import { resolveAuthCode } from '../lib/store.js'

const logger = { warn() {}, info() {} }
const freshDir = () => mkdtempSync(join(tmpdir(), 'mailwatch-c-'))

test('命令不存在时 ok 为 false 且 code 归一成 -1（不能当成退出码 1）', async () => {
  const result = await run('dsh-mailwatch-no-such-command-xyz', ['--version'])
  assert.equal(result.ok, false)
  assert.equal(result.code, -1)
})

test('命令成功时回传 stdout', async () => {
  const result = await run('node', ['-e', 'process.stdout.write("hello")'])
  assert.equal(result.ok, true)
  assert.equal(result.code, 0)
  assert.equal(result.stdout, 'hello')
})

test('未探测到后端时 set 返回 false，get 返回空串', async () => {
  const store = new CredentialStore({ dir: freshDir(), logger })
  store.backend = 'none'
  store.ready = true
  assert.equal(await store.set('a@163.com', 'secret'), false)
  assert.equal(store.get('a@163.com'), '')
  assert.equal(store.available, false)
})

test('缓存命中时不看后端，直接返回', async () => {
  const store = new CredentialStore({ dir: freshDir(), logger })
  store.backend = 'none'
  store.ready = true
  store.cache.set('a@163.com', 'cached')
  assert.equal(store.get('a@163.com'), 'cached')
  // 地址两端带空格也要能命中
  assert.equal(store.get('  a@163.com  '), 'cached')
})

test('DPAPI 密文路径对同一地址稳定、不同地址不同', () => {
  const store = new CredentialStore({ dir: '/tmp/x', logger })
  const a = store.dpapiFile('a@163.com')
  const b = store.dpapiFile('a@163.com')
  const c = store.dpapiFile('b@163.com')
  assert.equal(a, b)
  assert.notEqual(a, c)
  // 文件名里不能出现 @ 之类的字符
  assert.doesNotMatch(a.split('/').pop(), /[@:]/)
})

test('初始化失败时降级为 none，不抛错', async () => {
  const store = new CredentialStore({ dir: freshDir(), logger })
  store.detect = async () => { throw new Error('boom') }
  const backend = await store.init(['a@163.com'])
  assert.equal(backend, 'none')
  assert.equal(store.ready, true)
})

test('重复 init 只探测一次', async () => {
  const store = new CredentialStore({ dir: freshDir(), logger })
  let calls = 0
  store.detect = async () => { calls += 1; return 'none' }
  await store.init([])
  await store.init([])
  assert.equal(calls, 1)
})

test('resolveAuthCode 的第三档：钥匙串优先于状态文件', () => {
  const previous = process.env.DSH_MAILWATCH_AUTHCODE
  delete process.env.DSH_MAILWATCH_AUTHCODE
  try {
    assert.deepEqual(
      resolveAuthCode('file-code', () => 'chain-code'),
      { value: 'chain-code', source: 'keychain' },
    )
    assert.deepEqual(
      resolveAuthCode('file-code', () => ''),
      { value: 'file-code', source: 'settings' },
    )
    // lookup 抛错时不能把整条链路带崩
    assert.deepEqual(
      resolveAuthCode('file-code', () => { throw new Error('bad') }),
      { value: 'file-code', source: 'settings' },
    )
  } finally {
    if (previous !== undefined) process.env.DSH_MAILWATCH_AUTHCODE = previous
  }
})

test('默认凭据目录在 DSH_HOME 下', () => {
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = '/tmp/dsh-home-test'
  try {
    assert.equal(defaultCredentialDir(), '/tmp/dsh-home-test/mailwatch/credentials')
  } finally {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  }
})
