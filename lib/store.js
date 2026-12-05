/**
 * 持久状态：自持 JSON 文件，不依赖宿主 settings 服务的 API 版本。
 *
 * 为什么不用 ctx.settings：0.2.2-rc.x 的 settings 服务只有
 * describe/update/replace/mutate（命名空间来自插件条目），而 0.1.x 的
 * register(ns, schema) 已被移除——两代 API 不兼容，写死任何一代都会在另一代崩。
 * 状态文件默认 $DSH_HOME/mailwatch/state.json（DSH_HOME 未设时为 ~/.dsh）。
 *
 * 结构版本 2：多账号。
 *   { version: 2, activeAccountId, accounts: [{...}], pending: [...] }
 * 版本 1 的扁平格式（address/authCode/cursor 直接在顶层）在读取时自动迁移成
 * 单账号，并立刻回写一次，避免每次启动都重新迁移。
 * @module dsh-plugin-mailwatch
 */
import { existsSync, mkdirSync, readFileSync, chmodSync } from 'node:fs'
import { writeFile, rename } from 'node:fs/promises'
import { randomBytes } from 'node:crypto'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

/** 默认强关键词（只影响 p 值，不影响是否唤醒）。 */
export const DEFAULT_KEYWORDS = [
  '验证码',
  '校验码',
  '截止',
  '今天',
  '合同',
  '发票',
  '报销',
  '面试',
  'offer',
  '紧急',
  'urgent',
]

/** 面板「最近到达」保留多少条。 */
export const RECENT_LIMIT = 10

const ACCOUNT_DEFAULTS = {
  id: '',
  label: '',
  enabled: false,
  address: '',
  authCode: '',
  host: 'imap.163.com',
  port: 993,
  targetSessionId: '',
  keywords: [...DEFAULT_KEYWORDS],
  whitelist: [],
  cursor: { uidValidity: '', lastUid: 0 },
  status: 'idle',
  statusReason: '',
  lastCheckAt: '',
  lastNotifyAt: '',
  lastError: '',
  lastErrorKind: '',
  recent: [],
}

const DEFAULTS = {
  version: 2,
  accounts: [],
  activeAccountId: '',
  pending: [],
}

/** 状态文件路径：$DSH_HOME/mailwatch/state.json。 */
export function defaultStateFile() {
  const home = (process.env.DSH_HOME || '').trim() || join(homedir(), '.dsh')
  return join(home, 'mailwatch', 'state.json')
}

/** 生成账号 id；只在新建账号时调用一次，之后固化在文件里。 */
export function newAccountId() {
  return `acc_${randomBytes(4).toString('hex')}`
}

/**
 * 授权码来源：环境变量 > 钥匙串 > 状态文件。
 * @param {string} stored 状态文件里的明文（通常是空串，已迁到钥匙串）
 * @param {() => string} [lookup] 钥匙串同步查询（见 lib/credentials.js）
 */
export function resolveAuthCode(stored, lookup) {
  const fromEnv = (process.env.DSH_MAILWATCH_AUTHCODE || '').trim()
  if (fromEnv) return { value: fromEnv, source: 'env' }
  if (typeof lookup === 'function') {
    let fromChain = ''
    try { fromChain = String(lookup() || '').trim() } catch { fromChain = '' }
    if (fromChain !== '') return { value: fromChain, source: 'keychain' }
  }
  return { value: String(stored || '').trim(), source: 'settings' }
}

/** 只回显末 4 位，其余打码。 */
export function maskAuthCode(code) {
  const value = String(code || '')
  if (value.length === 0) return ''
  if (value.length <= 4) return '•'.repeat(value.length)
  return `${'•'.repeat(Math.min(8, value.length - 4))}${value.slice(-4)}`
}

function textOf(value) {
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

/** 单条「最近到达」记录；字段都做长度约束，防止坏数据把状态文件撑大。 */
function normalizeRecentItem(raw) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null
  const uid = Number(raw.uid)
  if (!Number.isFinite(uid)) return null
  return {
    uid,
    p: Number.isFinite(Number(raw.p)) ? Number(raw.p) : 2,
    from: textOf(raw.from).slice(0, 120),
    subj: textOf(raw.subj).slice(0, 200),
    at: textOf(raw.at).slice(0, 40),
  }
}

function normalizeAccount(raw, index) {
  const data = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}
  const cursor = (data.cursor && typeof data.cursor === 'object') ? data.cursor : {}
  const recent = Array.isArray(data.recent)
    ? data.recent.map(normalizeRecentItem).filter(Boolean).slice(0, RECENT_LIMIT)
    : []
  return {
    ...ACCOUNT_DEFAULTS,
    ...data,
    // id 必须稳定：文件里没写时按序号兜底，迁移后立刻回写，下次就固化了。
    id: textOf(data.id) || `acc_local_${index}`,
    label: textOf(data.label),
    address: textOf(data.address),
    authCode: String(data.authCode || ''),
    host: textOf(data.host) || 'imap.163.com',
    port: Number(data.port) || 993,
    targetSessionId: textOf(data.targetSessionId),
    cursor: {
      uidValidity: cursor.uidValidity === undefined || cursor.uidValidity === null
        ? ''
        : String(cursor.uidValidity),
      // 必须是数字：手改过文件或跨版本迁移时若留成字符串，
      // `lastUid + 1` 会变成字符串拼接（'5' + 1 → '51'），游标直接跳飞。
      lastUid: Math.max(0, Number(cursor.lastUid) || 0),
    },
    keywords: Array.isArray(data.keywords) ? data.keywords.map(String) : [...DEFAULT_KEYWORDS],
    whitelist: Array.isArray(data.whitelist) ? data.whitelist.map(String) : [],
    enabled: data.enabled === true,
    recent,
  }
}

/** 版本 1 的扁平格式：顶层直接有 address / cursor / enabled 等字段。 */
function hasLegacyFields(data) {
  const keys = ['address', 'authCode', 'host', 'targetSessionId', 'cursor', 'enabled', 'keywords']
  return keys.some((key) => data[key] !== undefined)
}

function normalize(raw) {
  const data = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : {}
  let migrated = false

  let accounts
  if (Array.isArray(data.accounts)) {
    accounts = data.accounts.map(normalizeAccount)
  } else if (hasLegacyFields(data)) {
    // 旧格式：顶层字段就是唯一账号。
    accounts = [normalizeAccount({ ...data, id: textOf(data.id) || newAccountId() }, 0)]
    migrated = true
  } else {
    accounts = []
  }

  // 补 id / 去重：同一文件被复制过时可能出现重复 id。
  const seen = new Set()
  accounts = accounts.map((account, index) => {
    let id = account.id
    if (id === '' || seen.has(id)) {
      id = index === 0 ? newAccountId() : `acc_local_${index}`
      migrated = true
    }
    seen.add(id)
    return id === account.id ? account : { ...account, id }
  })

  let activeAccountId = textOf(data.activeAccountId)
  if (activeAccountId === '' || !seen.has(activeAccountId)) {
    const next = accounts[0]?.id ?? ''
    if (next !== activeAccountId) migrated = true
    activeAccountId = next
  }

  const pending = Array.isArray(data.pending)
    ? data.pending
      .filter((row) => row !== null && typeof row === 'object' && typeof row.id === 'string')
      // 兼容 v1：老队列没有 accountId，归给当前活跃账号。
      .map((row) => ({ ...row, accountId: textOf(row.accountId) || activeAccountId }))
    : []

  const out = {
    ...DEFAULTS,
    version: 2,
    accounts,
    activeAccountId,
    pending,
  }
  // 非枚举：JSON.stringify 不会把迁移标记写进文件。
  Object.defineProperty(out, '__migrated', { value: migrated, enumerable: false })
  return out
}

/** 待投队列上限。满了拒绝入队而不是静默丢弃——丢掉的正文再也找不回来了。 */
export const PENDING_LIMIT = 500

/**
 * 单账号视图：把「读写某个账号的一小块字段」包装成和旧 Store 一样的接口。
 * Watcher 只认这个视图，天然支持多账号，内部逻辑不用感知全局结构。
 */
export class AccountView {
  constructor(store, id) {
    this.store = store
    this.id = id
  }

  /** 当前账号 + 属于它的待投队列。 */
  read() {
    const data = this.store.load()
    const account = data.accounts.find((row) => row.id === this.id) ?? null
    const pending = data.pending.filter((row) => row.accountId === this.id)
    if (account === null) {
      // 深拷贝 cursor：ACCOUNT_DEFAULTS.cursor 是共享引用，直接展开会把
      // 默认值对象借给调用方，任何一次就地修改都会污染所有账号的默认值。
      return {
        ...ACCOUNT_DEFAULTS,
        id: this.id,
        cursor: { ...ACCOUNT_DEFAULTS.cursor },
        keywords: [...DEFAULT_KEYWORDS],
        whitelist: [],
        recent: [],
        pending,
      }
    }
    return { ...account, pending }
  }

  async patch(partial) {
    const { pending, ...rest } = partial || {}
    if (pending !== undefined) {
      // 视图层面不允许整表替换 pending（那会波及其他账号）。
      throw new Error('AccountView.patch 不接受 pending，请用 pushPending / removePending')
    }
    await this.store.patchAccount(this.id, rest)
    return this.read()
  }

  setStatus(status, extra = {}) {
    return this.patch({ status, statusReason: extra.reason || '', ...extra })
  }

  setCursor(cursor) {
    return this.patch({ cursor })
  }

  setError(kind, message) {
    return this.patch({ lastError: String(message || '').slice(0, 500), lastErrorKind: kind || '' })
  }

  clearError() {
    return this.patch({ lastError: '', lastErrorKind: '' })
  }

  async pushPending(item) {
    const data = await this.store.commit((current) => {
      if (current.pending.length >= PENDING_LIMIT) {
        const error = new Error(`待投队列已满（${PENDING_LIMIT} 条），请先在面板里清空`)
        error.code = 'PENDING_FULL'
        throw error
      }
      return { pending: [...current.pending, { ...item, accountId: this.id }] }
    })
    return data.pending.filter((row) => row.accountId === this.id).length
  }

  async updatePending(id, partial) {
    await this.store.commit((current) => ({
      pending: current.pending.map((row) => (row.id === id ? { ...row, ...partial } : row)),
    }))
  }

  async removePending(id) {
    await this.store.commit((current) => ({
      pending: current.pending.filter((row) => row.id !== id),
    }))
  }

  /**
   * 追加「最近到达」，最新在前，只留 RECENT_LIMIT 条。
   * 只写这一个账号，其他账号不受影响。
   */
  async pushRecent(items) {
    const list = (Array.isArray(items) ? items : []).map(normalizeRecentItem).filter(Boolean)
    if (list.length === 0) return
    await this.store.commit((current) => ({
      accounts: current.accounts.map((account) => (account.id === this.id
        ? { ...account, recent: [...list.reverse(), ...account.recent].slice(0, RECENT_LIMIT) }
        : account)),
    }))
  }
}

/** 配置读写门面。写操作串行，落盘用 tmp + rename 保证原子。 */
export class Store {
  constructor(ctx, options = {}) {
    this.ctx = ctx
    this.file = options.file || defaultStateFile()
    this.data = null
    this.chain = Promise.resolve()
    this.listeners = new Set()
  }

  load() {
    if (this.data !== null) return this.data
    let raw = {}
    try {
      if (existsSync(this.file)) {
        raw = JSON.parse(readFileSync(this.file, 'utf8'))
        // 授权码可能是明文，文件权限收紧到仅本人可读。
        try { chmodSync(this.file, 0o600) } catch { /* 非 POSIX 或无权限 */ }
      }
    } catch (error) {
      this.ctx?.logger?.warn?.(`mailwatch: 状态文件损坏，按默认值启动（${String(error?.message || error)}）`)
      raw = {}
    }
    const data = normalize(raw)
    this.data = data
    // 迁移后立刻回写：否则每次启动都会重新生成账号 id。
    // 必须走 commit（串行链），直接 persist 会和并发的 commit 抢同一个 tmp 文件。
    if (data.__migrated === true) {
      void this.commit(() => ({})).catch((error) => {
        this.ctx?.logger?.warn?.(`mailwatch: 迁移回写失败（${String(error?.message || error)}）`)
      })
    }
    return data
  }

  read() {
    return this.view(this.activeId()).read()
  }

  accounts() {
    return this.load().accounts
  }

  activeId() {
    const data = this.load()
    return data.activeAccountId || data.accounts[0]?.id || ''
  }

  account(id) {
    const key = textOf(id) || this.activeId()
    return this.load().accounts.find((row) => row.id === key) ?? null
  }

  /**
   * 取某个账号的视图；id 为空时用活跃账号。
   * 一个账号都没有时会**同步**在内存里立一个默认账号并设为活跃——
   * 否则所有不带 id 的写操作（旧调用点、首次配置）都会因为 id 为空而失败。
   * 这个占位账号由后续第一次 commit 一并落盘，不需要单独写文件。
   */
  view(id) {
    const key = textOf(id)
    if (key !== '') return new AccountView(this, key)
    return new AccountView(this, this.ensureActiveId())
  }

  /** 同步解析出「当前该写哪个账号」，必要时就地创建。 */
  ensureActiveId() {
    const data = this.load()
    if (data.activeAccountId !== '' && data.accounts.some((row) => row.id === data.activeAccountId)) {
      return data.activeAccountId
    }
    if (data.accounts.length > 0) {
      data.activeAccountId = data.accounts[0].id
      return data.activeAccountId
    }
    const record = {
      ...ACCOUNT_DEFAULTS,
      id: newAccountId(),
      cursor: { ...ACCOUNT_DEFAULTS.cursor },
      keywords: [...DEFAULT_KEYWORDS],
      whitelist: [],
      recent: [],
    }
    data.accounts.push(record)
    data.activeAccountId = record.id
    return record.id
  }

  async persist() {
    const dir = dirname(this.file)
    mkdirSync(dir, { recursive: true })
    const tmp = `${this.file}.${process.pid}.tmp`
    await writeFile(tmp, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 })
    await rename(tmp, this.file)
  }

  /**
   * 串行化的读-改-写。
   *
   * 所有写入都必须走这里：`patch` 之外还有「在数组上追加/删除」这种基于当前值的
   * 修改，如果各自 read→改→patch，两次并发就会互相覆盖（后写的把先写的抹掉）。
   * 把「读当前值」挪进队列内部，才是真的原子。
   */
  commit(compute) {
    const run = this.chain.then(async () => {
      // 必须基于完整状态，不能基于 read()（那是活跃账号的投影，会丢其他账号）。
      const current = this.load()
      const partial = await compute(current)
      this.data = normalize({ ...current, ...partial })
      await this.persist()
      for (const listener of this.listeners) {
        try { listener(this.data) } catch { /* 单个监听器失败不影响写入 */ }
      }
      return this.data
    })
    this.chain = run.then(() => undefined, () => undefined)
    return run
  }

  /**
   * 兼容旧调用点的局部更新：非 pending 字段写活跃账号，
   * pending 写全局队列（面板「清空队列」走这条）。
   *
   * 「写哪个账号」必须在 commit 内部决定：并发调用时如果先在外面算好 id，
   * 三次并发 patch 会各自建一个账号，字段散落在三个账号里。
   */
  async patch(partial) {
    const { pending, ...rest } = partial || {}
    if (pending !== undefined) {
      await this.commit(() => ({ pending: Array.isArray(pending) ? pending : [] }))
    }
    if (Object.keys(rest).length === 0) return this.read()
    await this.commit((current) => {
      const activeId = current.activeAccountId !== '' && current.accounts.some((row) => row.id === current.activeAccountId)
        ? current.activeAccountId
        : (current.accounts[0]?.id ?? '')
      if (activeId === '') {
        const record = { ...ACCOUNT_DEFAULTS, ...rest, id: newAccountId() }
        return { accounts: [record], activeAccountId: record.id }
      }
      return {
        accounts: current.accounts.map((row) => (row.id === activeId ? { ...row, ...rest } : row)),
      }
    })
    return this.read()
  }

  async patchAccount(id, partial) {
    const key = textOf(id)
    if (key === '') throw new Error('patchAccount 需要 accountId')
    const rest = { ...(partial || {}) }
    delete rest.id
    delete rest.pending
    await this.commit((current) => {
      const exists = current.accounts.some((row) => row.id === key)
      const accounts = exists
        ? current.accounts.map((row) => (row.id === key ? { ...row, ...rest } : row))
        : [...current.accounts, { ...ACCOUNT_DEFAULTS, ...rest, id: key }]
      return { accounts }
    })
    return this.account(key)
  }

  /** 新增账号，返回新账号（含 id）。 */
  async addAccount(partial = {}) {
    const id = newAccountId()
    const record = { ...ACCOUNT_DEFAULTS, ...(partial || {}), id }
    await this.commit((current) => ({
      accounts: [...current.accounts, record],
      activeAccountId: current.activeAccountId || id,
    }))
    return this.account(id)
  }

  async removeAccount(id) {
    const key = textOf(id)
    if (key === '') return null
    await this.commit((current) => {
      const accounts = current.accounts.filter((row) => row.id !== key)
      const activeAccountId = current.activeAccountId === key
        ? (accounts[0]?.id ?? '')
        : current.activeAccountId
      return {
        accounts,
        activeAccountId,
        // 被删账号的待投一并清掉：目标会话绑定已经不存在了。
        pending: current.pending.filter((row) => row.accountId !== key),
      }
    })
    return this.account(key)
  }

  async setActiveAccount(id) {
    const key = textOf(id)
    if (!this.account(key)) throw new Error('账号不存在')
    await this.commit(() => ({ activeAccountId: key }))
    return this.account(key)
  }

  /**
   * 以下方法都转发到活跃账号视图，保留单账号时代的调用点（测试、外部脚本）
   * 不必改成 view(...).xxx。多账号内部一律显式用 view(id)。
   */
  pushPending(item) { return this.view().pushPending(item) }
  updatePending(id, partial) { return this.view().updatePending(id, partial) }
  removePending(id) { return this.view().removePending(id) }
  pushRecent(items) { return this.view().pushRecent(items) }
  setStatus(...args) { return this.view().setStatus(...args) }
  setCursor(cursor) { return this.view().setCursor(cursor) }
  setError(kind, message) { return this.view().setError(kind, message) }
  clearError() { return this.view().clearError() }

  /** 进程内变更订阅（外部改文件不会触发）。 */
  watch(callback) {
    this.listeners.add(callback)
    return () => this.listeners.delete(callback)
  }
}

export { ACCOUNT_DEFAULTS }
