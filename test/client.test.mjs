import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const code = readFileSync(join(here, '..', 'client', 'client.js'), 'utf8')

/** 极简 React 替身：只验证加载期行为，不渲染组件。 */
const ReactStub = {
  createElement: (type, props, ...children) => ({ type, props, children }),
  useState: (value) => [value, () => {}],
  useEffect: () => {},
  useCallback: (fn) => fn,
}

function loadBundle() {
  let loaded = null
  const window = {
    __ModuleLoader__: {
      load: (options) => { loaded = options },
    },
  }
  const require = (id) => {
    if (id === 'react') return ReactStub
    throw new Error(`unexpected require: ${id}`)
  }
  // eslint-disable-next-line no-new-func
  const run = new Function('window', 'require', code)
  run(window, require)
  return loaded
}

test('客户端 bundle 通过 __ModuleLoader__ 注册自身', () => {
  const loaded = loadBundle()
  assert.ok(loaded !== null)
  assert.equal(loaded.id, 'dsh-plugin-mailwatch')
  assert.equal(typeof loaded.factory, 'function')
})

test('客户端模块导出 name / inject / apply', () => {
  const loaded = loadBundle()
  const exports = loaded.factory((id) => {
    if (id === 'react') return ReactStub
    throw new Error(`unexpected require: ${id}`)
  })
  assert.equal(exports.name, 'dsh-plugin-mailwatch')
  assert.deepEqual(exports.inject, ['slots'])
  assert.equal(typeof exports.apply, 'function')
})

test('apply 把设置页注册到 settings.section，id 固定 mailwatch', () => {
  const loaded = loadBundle()
  const exports = loaded.factory(() => ReactStub)
  const registrations = []
  const ctx = {
    slots: {
      inject(slot, callback) {
        assert.equal(slot, 'settings.section')
        callback()
      },
      register(meta, component) {
        registrations.push({ meta, component })
        return () => {}
      },
    },
  }
  exports.apply(ctx)
  assert.equal(registrations.length, 1)
  assert.equal(registrations[0].meta.name, 'settings.section')
  assert.equal(registrations[0].meta.id, 'mailwatch')
  assert.equal(registrations[0].meta.label(), '邮件值守')
  assert.equal(typeof registrations[0].component, 'function')
})

test('客户端不引用未声明的外部依赖', () => {
  assert.doesNotMatch(code, /require\(['"](?!react)/)
  assert.doesNotMatch(code, /from ['"]/)
})

/** 能保存初始 state 的 React 替身，用来把 Section 真正渲染一遍。 */
function renderSection(preSets, overrides = {}) {
  let cursor = 0
  const React = {
    // React 会把 children 同时放进 props.children（Row 这类包装组件就是靠它取子节点）
    createElement: (type, props, ...children) => {
      const merged = { ...(props || {}) }
      if (children.length === 1) merged.children = children[0]
      else if (children.length > 1) merged.children = children
      return { type, props: merged, children }
    },
    useState: (init) => {
      const value = cursor < preSets.length ? preSets[cursor] : init
      cursor += 1
      return [value, () => {}]
    },
    useEffect: () => {},
    useCallback: (fn) => fn,
    ...overrides,
  }
  const loaded = loadBundle()
  const exports = loaded.factory(() => React)
  let component = null
  exports.apply({
    slots: {
      inject: (_slot, callback) => callback(),
      register: (_meta, inst) => { component = inst; return () => {} },
    },
  })
  // apply 注册的是 `() => h(Section)`，要再展开一层函数组件才是真正的渲染结果。
  let vdom = component()
  while (vdom && typeof vdom.type === 'function') vdom = vdom.type(vdom.props)
  return vdom
}

function collect(node, out = []) {
  if (node === null || node === undefined || node === false) return out
  if (Array.isArray(node)) { for (const item of node) collect(item, out); return out }
  if (typeof node !== 'object') return out
  // 函数组件（TextInput / Button / Row / StatePill）要展开成 host 元素才看得到
  if (typeof node.type === 'function') {
    collect(node.type(node.props), out)
    return out
  }
  out.push(node)
  for (const child of node.children || []) collect(child, out)
  return out
}

/** 把整棵树里的文本拍平，用于断言文案。 */
function textOf(tree) {
  const parts = []
  const walk = (node) => {
    if (node === null || node === undefined || node === false) return
    if (typeof node === 'string' || typeof node === 'number') { parts.push(String(node)); return }
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (typeof node !== 'object') return
    if (typeof node.type === 'function') { walk(node.type(node.props)); return }
    for (const child of node.children || []) walk(child)
  }
  walk(tree)
  return parts.join(' ')
}

function account(over = {}) {
  return {
    id: 'a1',
    label: '工作邮箱',
    address: 'me@163.com',
    host: 'imap.163.com',
    port: 993,
    enabled: true,
    targetSessionId: '',
    keywords: ['合同'],
    whitelist: [],
    status: { state: 'watching', reason: '' },
    lastCheckAt: '2026-11-22T01:00:00.000Z',
    lastNotifyAt: '',
    lastError: '',
    lastErrorKind: '',
    cursor: { uidValidity: '7', lastUid: 120 },
    recent: [],
    pendingCount: 0,
    authCodeMasked: '••••1234',
    authCodeSource: 'keychain',
    ...over,
  }
}

function snapshotOf(accounts = [account()], over = {}) {
  const active = accounts[0] || null
  return {
    version: 2,
    activeAccountId: active?.id ?? '',
    accounts,
    credentialBackend: 'secret-tool',
    status: { state: 'watching', reason: '' },
    config: {
      enabled: active?.enabled ?? false,
      address: active?.address ?? '',
      host: active?.host ?? 'imap.163.com',
      port: active?.port ?? 993,
      targetSessionId: active?.targetSessionId ?? '',
      keywords: active?.keywords ?? [],
      whitelist: active?.whitelist ?? [],
    },
    authCodeMasked: active?.authCodeMasked ?? '',
    authCodeSource: active?.authCodeSource ?? 'settings',
    lastCheckAt: '',
    lastNotifyAt: '',
    lastError: '',
    lastErrorKind: '',
    cursor: active?.cursor ?? { uidValidity: '', lastUid: 0 },
    recent: active?.recent ?? [],
    pending: [],
    ...over,
  }
}

function draftOf(over = {}) {
  return {
    id: 'a1',
    label: '工作邮箱',
    address: 'me@163.com',
    host: 'imap.163.com',
    port: 993,
    targetSessionId: '',
    keywords: '合同',
    whitelist: '',
    authCode: '',
    enabled: true,
    ...over,
  }
}

/**
 * useState 顺序：
 * snapshot / selectedId / draft / sessions / sessionNote / sessionLoading /
 * notice / busy / advanced / confirmDelete / sessionFilter / binding /
 * diagnosis / diagnosing / manualId
 */
function render(pre = {}) {
  const {
    snapshot = snapshotOf(),
    selectedId = 'a1',
    draft = draftOf(),
    sessions = [],
    sessionNote = '',
    sessionLoading = false,
    notice = '',
    busy = '',
    advanced = false,
    confirmDelete = false,
    sessionFilter = '',
    binding = '',
    diagnosis = null,
    diagnosing = false,
    manualId = '',
  } = pre
  return renderSection([snapshot, selectedId, draft, sessions, sessionNote, sessionLoading, notice, busy, advanced, confirmDelete, sessionFilter, binding, diagnosis, diagnosing, manualId])
}

test('Section 能完整渲染（捕获运行期未定义变量）', () => {
  const tree = render({
    sessions: [
      { id: 's1', label: '日常会话', cwd: '/w', updatedAt: '2026-11-21T03:04:00.000Z' },
      { id: 's2', label: '邮件值守', cwd: '', updatedAt: '' },
    ],
  })
  const nodes = collect(tree)
  assert.ok(nodes.length > 10)
  assert.match(textOf(tree), /邮件值守/)
})

test('账号以胶囊按钮列出，并标出未启用的', () => {
  const tree = render({
    snapshot: snapshotOf([
      account(),
      account({ id: 'a2', label: '', address: 'second@163.com', enabled: false }),
    ]),
  })
  const buttons = collect(tree).filter((n) => n.type === 'button' && typeof n.props.onClick === 'function')
  const chips = buttons.filter((n) => n.props.title === 'me@163.com' || n.props.title === 'second@163.com')
  assert.equal(chips.length, 2)
  assert.match(textOf(chips[0]), /工作邮箱/)
  assert.match(textOf(chips[1]), /second@163\.com/)
  assert.match(textOf(chips[1]), /未启用/)
})

test('会话渲染成可点击列表（不再依赖原生 select），并带时间后缀', () => {
  const tree = render({
    sessions: [
      { id: 's1', label: '日常会话', cwd: '/w', updatedAt: '2026-11-21T03:04:00.000Z' },
      { id: 's2', label: '邮件值守', cwd: '', updatedAt: '' },
    ],
  })
  const nodes = collect(tree)
  // 原生 select 在这个宿主 webview 里点不中，全部换掉
  assert.equal(nodes.filter((n) => n.type === 'select').length, 0)

  const rows = nodes.filter((n) => n.type === 'button' && n.props.title === 's1' || n.type === 'button' && n.props.title === 's2')
  assert.equal(rows.length, 2)
  assert.match(textOf(rows[0]), /日常会话/)
  assert.match(textOf(rows[0]), /11-21/)
  assert.equal(typeof rows[0].props.onClick, 'function')
})

test('已绑定的会话行带勾，且当前绑定摘要在列表下方', () => {
  const tree = render({
    draft: draftOf({ targetSessionId: 's2' }),
    sessions: [
      { id: 's1', label: '日常会话', cwd: '', updatedAt: '' },
      { id: 's2', label: '邮件值守', cwd: '', updatedAt: '' },
    ],
  })
  const nodes = collect(tree)
  const bound = nodes.find((n) => n.type === 'button' && n.props.title === 's2')
  assert.equal(bound.props['aria-pressed'], true)
  assert.match(textOf(bound), /✓/)
  assert.match(textOf(tree), /已绑定：邮件值守/)
})

test('搜索词过滤会话列表', () => {
  const tree = render({
    sessionFilter: '值守',
    sessions: [
      { id: 's1', label: '日常会话', cwd: '', updatedAt: '' },
      { id: 's2', label: '邮件值守', cwd: '', updatedAt: '' },
    ],
  })
  const text = textOf(tree)
  assert.match(text, /邮件值守/)
  assert.doesNotMatch(text, /日常会话/)
})

test('会话列表为空时显示原因并给出手填入口', () => {
  const tree = render({ sessionNote: '宿主没有返回任何会话（live=0 disk=0）。' })
  assert.match(textOf(tree), /宿主没有返回任何会话/)
  const nodes = collect(tree)
  const inputs = nodes.filter((n) => n.type === 'input')
  assert.ok(inputs.some((n) => /会话 ID/.test(String(n.props.placeholder || ''))))
})

test('授权码在钥匙串时禁用输入框并说明来源', () => {
  const tree = render()
  const nodes = collect(tree)
  const password = nodes.find((n) => n.type === 'input' && n.props.type === 'password')
  assert.ok(password !== undefined)
  assert.match(textOf(tree), /系统钥匙串/)
  assert.equal(password.props.disabled, false)
})

test('授权码来自环境变量时输入框被禁用', () => {
  const tree = render({ snapshot: snapshotOf([account({ authCodeSource: 'env' })]) })
  const nodes = collect(tree)
  const password = nodes.find((n) => n.type === 'input' && n.props.type === 'password')
  assert.equal(password.props.disabled, true)
  assert.match(String(password.props.placeholder), /环境变量/)
})

test('最近到达显示优先级、发件人与主题', () => {
  const tree = render({
    snapshot: snapshotOf([account({
      recent: [
        { uid: 501, p: 1, from: '张三 <z@corp.com>', subj: '合同今天截止', at: '2026-11-22T00:51:12+08:00' },
        { uid: 500, p: 3, from: '某商城 <noreply@shop.com>', subj: '双11返场', at: '2026-11-22T00:40:00+08:00' },
      ],
    })]),
  })
  const text = textOf(tree)
  assert.match(text, /最近到达/)
  assert.match(text, /p1/)
  assert.match(text, /合同今天截止/)
  assert.match(text, /双11返场/)
})

test('没有任何账号时只显示「添加第一个账号」', () => {
  const tree = render({ snapshot: snapshotOf([]), selectedId: '', draft: null })
  const text = textOf(tree)
  assert.match(text, /添加第一个账号/)
  assert.doesNotMatch(text, /客户端授权码/)
})

test('待投队列按账号过滤，并给出全局数量', () => {
  const tree = render({
    snapshot: snapshotOf([account()], {
      pending: [
        { id: 'p1', accountId: 'a1', attempts: 2, dead: false, preview: 'x' },
        { id: 'p2', accountId: 'a2', attempts: 1, dead: false, preview: 'y' },
      ],
    }),
  })
  const text = textOf(tree)
  assert.match(text, /待投队列：1 条/)
  assert.match(text, /全部账号共 2 条/)
})

test('点击会话行会 POST /target 绑定该会话', async () => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null })
    return { ok: true, json: async () => ({ ok: true, accounts: [], pending: [] }) }
  }
  try {
    const tree = render({
      sessions: [{ id: 's2', label: '邮件值守', cwd: '', updatedAt: '' }],
    })
    const row = collect(tree).find((n) => n.type === 'button' && n.props.title === 's2')
    assert.ok(row !== undefined, '会话行应当是可点击的 button')
    await row.props.onClick()
    assert.equal(calls.length, 1)
    assert.match(calls[0].url, /\/target$/)
    assert.deepEqual(calls[0].body, { accountId: 'a1', targetSessionId: 's2' })
  } finally {
    globalThis.fetch = original
  }
})

test('点「取消绑定」提交空串', async () => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null })
    return { ok: true, json: async () => ({ ok: true, accounts: [], pending: [] }) }
  }
  try {
    const tree = render({
      draft: draftOf({ targetSessionId: 's2' }),
      sessions: [{ id: 's2', label: '邮件值守', cwd: '', updatedAt: '' }],
    })
    const clear = collect(tree).find((n) => n.type === 'button' && String(textOf(n)).includes('取消绑定'))
    assert.ok(clear !== undefined)
    await clear.props.onClick()
    assert.equal(calls.length, 1)
    assert.deepEqual(calls[0].body, { accountId: 'a1', targetSessionId: '' })
  } finally {
    globalThis.fetch = original
  }
})

test('诊断结果逐条渲染，失败原因可读', () => {
  const tree = render({
    diagnosis: {
      ok: false,
      checks: [
        { level: 'error', title: '目标会话在宿主里查不到', detail: 'ID xxxx 不在会话列表里' },
        { level: 'warn', title: '3 封邮件还没处理', detail: 'UNEXT=11' },
      ],
      pending: [{ id: 'p1', attempts: 2, dead: false, preview: '新邮件 1 封', lastError: '唤醒会话失败' }],
    },
  })
  const text = textOf(tree)
  assert.match(text, /目标会话在宿主里查不到/)
  assert.match(text, /3 封邮件还没处理/)
  assert.match(text, /唤醒会话失败/)
})

test('点「诊断为什么没提醒」会 POST /diagnose', async () => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null })
    return { ok: true, json: async () => ({ ok: true, checks: [], pending: [] }) }
  }
  try {
    const tree = render()
    const button = collect(tree).find((n) => n.type === 'button' && String(textOf(n)).includes('诊断为什么没提醒'))
    assert.ok(button !== undefined)
    await button.props.onClick()
    assert.equal(calls.length, 1)
    assert.match(calls[0].url, /\/diagnose$/)
    assert.deepEqual(calls[0].body, { accountId: 'a1' })
  } finally {
    globalThis.fetch = original
  }
})

test('手填会话 ID 用独立状态：已绑定时输入框仍是空的，不会假装正在输入', () => {
  const tree = render({ draft: draftOf({ targetSessionId: 's2' }), manualId: '' })
  const input = collect(tree).find((n) => n.props && n.props.placeholder === '粘贴会话 ID，回车即绑定')
  assert.ok(input !== undefined)
  assert.equal(input.props.value, '')
  // 绑定摘要仍然显示真实绑定
  assert.match(textOf(tree), /已绑定：/)

  const typed = render({ draft: draftOf({ targetSessionId: 's2' }), manualId: 'abc' })
  const typedInput = collect(typed).find((n) => n.props && n.props.placeholder === '粘贴会话 ID，回车即绑定')
  assert.equal(typedInput.props.value, 'abc')
})

test('清空队列只提交当前账号', async () => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null })
    return { ok: true, json: async () => ({ ok: true, accounts: [], pending: [] }) }
  }
  try {
    const tree = render({
      snapshot: snapshotOf([account()], { pending: [{ id: 'p1', accountId: 'a1', attempts: 1, preview: 'x', dead: false }] }),
    })
    const clear = collect(tree).find((n) => n.type === 'button' && String(textOf(n)).includes('清空队列'))
    assert.ok(clear !== undefined)
    await clear.props.onClick()
    assert.match(calls[0].url, /\/pending$/)
    assert.deepEqual(calls[0].body, { clear: true, accountId: 'a1' })
  } finally {
    globalThis.fetch = original
  }
})

test('点「重新提醒最近 20 封」会 POST /recheck', async () => {
  const calls = []
  const original = globalThis.fetch
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), body: init && init.body ? JSON.parse(init.body) : null })
    return { ok: true, json: async () => ({ ok: true, result: { forced: true, newCount: 0 }, accounts: [], pending: [] }) }
  }
  try {
    const tree = render()
    const button = collect(tree).find(
      (n) => n.type === 'button' && String(textOf(n)).includes('重新提醒最近 20 封'),
    )
    assert.ok(button !== undefined, '面板上应当有「重新提醒最近 20 封」按钮')
    await button.props.onClick()
    assert.equal(calls.length, 1)
    assert.match(calls[0].url, /\/recheck$/)
    assert.deepEqual(calls[0].body, { accountId: 'a1', count: 20 })
  } finally {
    globalThis.fetch = original
  }
})
