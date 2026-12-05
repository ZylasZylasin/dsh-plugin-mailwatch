import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply, name, inject } from '../lib/index.js'

function fakeContext(defs) {
  const ctx = {
    logger: { warn() {}, info() {}, debug() {} },
    agents: {
      get() { return undefined },
      async resume() { return { agent: null } },
    },
    tools: {
      register(definition) {
        defs.set(definition.name, definition)
        return () => {}
      },
    },
    inject() { /* 本测试不注入可选服务 */ },
    effect(callback) {
      const dispose = callback()
      return () => { if (typeof dispose === 'function') dispose() }
    },
  }
  return ctx
}

const stateFile = () => join(mkdtempSync(join(tmpdir(), 'mailwatch-i-')), 'state.json')

test('插件标识固定为 mailwatch / agents+tools 依赖', () => {
  assert.equal(name, 'mailwatch')
  assert.deepEqual(inject, ['agents', 'tools'])
})

test('apply 注册四个工具且不抛', () => {
  const defs = new Map()
  const ctx = fakeContext(defs)
  apply(ctx, { stateFile: stateFile() })
  assert.deepEqual([...defs.keys()].sort(), ['mail_list', 'mail_mark_seen', 'mail_read', 'mail_status'])
})

test('mail_status 可执行，返回初始状态', async () => {
  const defs = new Map()
  const ctx = fakeContext(defs)
  apply(ctx, { stateFile: stateFile() })
  const result = await defs.get('mail_status').execute({})
  assert.equal(Array.isArray(result.accounts), true)
  assert.equal(result.accounts.length, 0)
})

test('mail_read / mail_mark_seen 缺 uid 时报错而不是静默成功', async () => {
  const defs = new Map()
  const ctx = fakeContext(defs)
  apply(ctx, { stateFile: stateFile() })
  await assert.rejects(() => defs.get('mail_read').execute({}), /uid/)
  await assert.rejects(() => defs.get('mail_mark_seen').execute({}), /uid/)
})

test('未配置授权码时 mail_list 给出明确错误', async () => {
  const defs = new Map()
  const ctx = fakeContext(defs)
  apply(ctx, { stateFile: stateFile() })
  await assert.rejects(() => defs.get('mail_list').execute({}), /授权码/)
})

test('没有 webServer 时挂路由不抛（服务晚到时再挂）', () => {
  const defs = new Map()
  const ctx = fakeContext(defs)
  assert.doesNotThrow(() => apply(ctx, { stateFile: stateFile() }))
})
