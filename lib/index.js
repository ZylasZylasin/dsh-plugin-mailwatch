/**
 * dsh-plugin-mailwatch：监听 163 收件箱，新邮件到达后在你选定的会话里提醒 AI 收信。
 *
 * 边界（刻意为之）：
 *   - 只读：不发信、不删信、不自动改已读；
 *   - 只对你选定的那一个会话说话，不跨会话转发；
 *   - 不注入系统提示，不写任何指令性文案；
 *   - 优先级只做标记，不参与「是否唤醒」。
 * @module dsh-plugin-mailwatch
 */
import { Store } from './store.js'
import { MailClient } from './imap.js'
import { Notifier } from './notify.js'
import { Manager } from './manager.js'
import { registerTools } from './tools.js'
import { mountRoutes } from './routes.js'
import { CredentialStore, defaultCredentialDir } from './credentials.js'

export const name = 'mailwatch'
export const inject = ['agents', 'tools']

/**
 * 把状态文件里的明文授权码搬进系统钥匙串，成功后清掉明文。
 * 任一步失败就保留原样（宁可继续用明文，也不能让用户突然连不上）。
 */
async function migrateToKeychain(store, credentials, logger) {
  if (!credentials.available) return 0
  let moved = 0
  for (const account of store.accounts()) {
    const plain = String(account.authCode || '')
    const address = String(account.address || '').trim()
    if (plain === '' || address === '') continue
    try {
      if (await credentials.set(address, plain)) {
        await store.patchAccount(account.id, { authCode: '' })
        moved += 1
      }
    } catch (error) {
      logger?.warn?.(`mailwatch: 授权码迁移失败（${address}）：${String(error?.message || error)}`)
    }
  }
  if (moved > 0) logger?.info?.(`mailwatch: 已把 ${moved} 个账号的授权码移入系统钥匙串`)
  return moved
}

export function apply(ctx, config = {}) {
  const store = new Store(ctx, config.stateFile ? { file: config.stateFile } : {})
  const credentials = new CredentialStore({
    dir: config.credentialDir || defaultCredentialDir(),
    logger: ctx.logger,
  })
  const notifier = new Notifier({ ctx, store, logger: ctx.logger })
  const manager = new Manager({
    ctx,
    store,
    notifier,
    logger: ctx.logger,
    credentials,
    createClient: (options) => new MailClient(options),
  })

  // 可选能力（sessionQuery / agentPresets / sessions / sessionTitle）一律在
  // 用到的那一刻用 ctx.get() 惰性取，见 lib/caps.js。
  // 曾经在这里用 ctx.inject(['sessionQuery','agentPresets'], …) 抓一次快照，
  // 结果是：宿主晚于插件就绪、或该版本不提供同名服务时，回调永远不执行，
  // 面板的下拉就一直是「（未选择）」。
  ctx.effect(() => {
    let disposed = false
    const disposeTools = registerTools(ctx, { store, manager })
    mountRoutes(ctx, { ctx, store, manager, credentials })

    // 先探钥匙串 → 迁移明文 → 再启动监听。
    // 顺序不能反：迁移会清空 state.json 里的 authCode，若此时已开始连接，
    // 会读到空授权码直接 halt。
    void (async () => {
      try {
        await credentials.init(store.accounts().map((row) => String(row.address || '').trim()))
        if (disposed) return
        await migrateToKeychain(store, credentials, ctx.logger)
      } catch (error) {
        ctx.logger?.warn?.(`mailwatch: 凭据初始化失败：${String(error?.message || error)}`)
      }
      // 探测钥匙串可能要几百毫秒，这期间插件可能已被卸载。
      if (disposed) return
      await manager.start()
    })()

    return () => {
      disposed = true
      notifier.stop()
      disposeTools()
      void manager.stop()
    }
  }, 'mailwatch: lifecycle')
}

export default { name, inject, apply }
