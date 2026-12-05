/**
 * 多账号编排：每个账号一个 Watcher，彼此独立，互不影响。
 *
 * 为什么要独立：一个账号授权码错（halted）不该拖停另一个账号的监听；
 * 一个账号的连接退避也不该让另一个账号跟着重连。
 *
 * Manager 只在「账号集合或连接参数变化」时重启对应的 Watcher，
 * 保存 A 账号的配置不会把 B 账号的连接踢断。
 * @module dsh-plugin-mailwatch
 */
import { Watcher } from './watcher.js'

/** 状态严重程度，用于聚合出一个总体状态。 */
const SEVERITY = { halted: 4, backoff: 3, connecting: 2, watching: 1, idle: 0 }

export class Manager {
  /**
   * @param {object} options
   * @param {object} options.ctx
   * @param {object} options.store 全局 Store
   * @param {object} options.notifier
   * @param {object} [options.logger]
   * @param {object} [options.credentials]
   * @param {(config: object) => object} options.createClient
   */
  constructor({ ctx, store, notifier, logger, credentials, createClient, createWatcher }) {
    this.ctx = ctx
    this.store = store
    this.notifier = notifier
    this.logger = logger
    this.credentials = credentials ?? null
    this.createClient = createClient
    // 测试可替换成轻量替身，避免真的去连 IMAP。
    this.createWatcher = createWatcher ?? ((options) => new Watcher(options))
    this.watchers = new Map()
    this.signatures = new Map()
    this.starting = null
  }

  /** 取（必要时创建）某账号的 Watcher；不启动连接。 */
  watcherFor(id) {
    const key = String(id || '').trim()
    if (key === '') return null
    if (this.store.account(key) === null) return null
    let watcher = this.watchers.get(key)
    if (watcher === undefined) {
      watcher = this.createWatcher({
        ctx: this.ctx,
        store: this.store.view(key),
        notifier: this.notifier,
        logger: this.logger,
        credentials: this.credentials,
        createClient: this.createClient,
      })
      this.watchers.set(key, watcher)
    }
    return watcher
  }

  /** 连接参数签名：地址/端口/服务器变了才需要重连。 */
  signatureOf(account) {
    return `${account.host}|${account.port}|${account.address}`
  }

  /** 按当前配置同步所有账号：该跑的跑，不该跑的停，参数变了的重启。 */
  async start() {
    const run = (this.starting ?? Promise.resolve()).then(() => this.runStart())
    this.starting = run.then(() => undefined, () => undefined)
    return run
  }

  async runStart() {
    const accounts = this.store.accounts()
    const byId = new Map(accounts.map((row) => [row.id, row]))

    // 1) 账号被删或停用：停掉并移除实例
    for (const [id, watcher] of [...this.watchers]) {
      const account = byId.get(id)
      if (account === undefined || account.enabled !== true) {
        await watcher.stop()
        this.watchers.delete(id)
        this.signatures.delete(id)
      }
    }

    // 2) 该跑的：参数变了才重启，没变就不动（避免保存 A 把 B 踢断）
    for (const account of accounts) {
      if (account.enabled !== true) continue
      const watcher = this.watcherFor(account.id)
      if (watcher === null) continue
      const signature = this.signatureOf(account)
      const changed = this.signatures.get(account.id) !== signature
      if (!changed && watcher.running) continue
      await watcher.start()
      this.signatures.set(account.id, signature)
    }
  }

  /** 只重启一个账号（面板保存单个账号后调用）。 */
  async restart(id) {
    const account = this.store.account(id)
    const watcher = this.watchers.get(String(id || ''))
    if (account === null || account.enabled !== true) {
      if (watcher !== undefined) {
        await watcher.stop()
        this.watchers.delete(String(id || ''))
        this.signatures.delete(String(id || ''))
      }
      return
    }
    const signature = this.signatureOf(account)
    const target = this.watcherFor(account.id)
    // 只改了提醒目标/关键词这类不影响连接的字，不必把连接踢断。
    if (this.signatures.get(account.id) === signature && target.running) return
    await target.start()
    this.signatures.set(account.id, signature)
  }

  statusOf(id) {
    const watcher = this.watchers.get(String(id || ''))
    if (watcher === undefined) return { state: 'idle', reason: '' }
    return watcher.status
  }

  /** 所有账号状态的聚合：取最严重的一个，附上每个账号的状态。 */
  aggregate() {
    const accounts = this.store.accounts()
    const perAccount = accounts.map((account) => {
      const status = this.statusOf(account.id)
      return {
        id: account.id,
        label: account.label || account.address || '未命名账号',
        address: account.address,
        enabled: account.enabled === true,
        state: status.state,
        reason: status.reason,
      }
    })
    if (perAccount.length === 0) return { state: 'idle', reason: '尚未添加账号', accounts: perAccount }
    const worst = perAccount
      .filter((row) => row.enabled === true)
      .sort((a, b) => (SEVERITY[b.state] ?? 0) - (SEVERITY[a.state] ?? 0))[0]
    if (worst === undefined) {
      return { state: 'idle', reason: '全部账号未启用', accounts: perAccount }
    }
    return { state: worst.state, reason: worst.reason, accounts: perAccount }
  }

  async stop() {
    for (const watcher of this.watchers.values()) {
      await watcher.stop()
    }
    this.watchers.clear()
    this.signatures.clear()
  }
}
