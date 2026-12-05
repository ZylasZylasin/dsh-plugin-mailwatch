/**
 * 授权码存储：优先进系统钥匙串，不可用时回退状态文件的明文字段。
 *
 * 三个平台各有原生入口，都不引第三方原生依赖：
 *   - Linux  : `secret-tool`（libsecret / GNOME Keyring / KWallet 的通用前端）
 *   - macOS  : `security`（系统自带）
 *   - Windows: PowerShell + DPAPI（`ConvertFrom-SecureString` 按当前用户加密）
 *
 * 全部用 execFile/spawn 传参数数组，不拼 shell 字符串；每次调用都有超时。
 * 任何一步失败都静默降级为 `none`，绝不因此让插件起不来。
 * @module dsh-plugin-mailwatch
 */
import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const SERVICE = 'dsh-mailwatch'
const CALL_TIMEOUT_MS = 6_000

/** 跑一个命令并收 stdout；不抛错，用 ok 表示结果。导出供测试。 */
export function run(file, args, options = {}) {
  return new Promise((resolve) => {
    let done = false
    const finish = (result) => {
      if (done) return
      done = true
      resolve(result)
    }
    let child
    try {
      child = execFile(file, args, {
        timeout: options.timeout || CALL_TIMEOUT_MS,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
        encoding: 'utf8',
      }, (error, stdout, stderr) => {
        finish({
          ok: error === null || error === undefined,
          // 命令不存在时 error.code 是 'ENOENT'（字符串），统一成 -1，
          // 否则会被误当成「退出码 1 = 没这条记录」而判定钥匙串可用。
          code: error === undefined || error === null
            ? 0
            : (typeof error.code === 'number' ? error.code : -1),
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          error,
        })
      })
    } catch (error) {
      finish({ ok: false, code: -1, stdout: '', stderr: '', error })
      return
    }
    if (options.input !== undefined && child.stdin !== null) {
      child.stdin.on('error', () => { /* 子进程提前结束时写 stdin 会 EPIPE，忽略 */ })
      child.stdin.end(String(options.input))
    }
  })
}

/** PowerShell 单引号字符串转义。 */
function psQuote(value) {
  return `'${String(value).replace(/'/g, "''")}'`
}

/**
 * 授权码仓库。
 *
 * 读是同步的（插件里到处要拿授权码去建连接，异步化会污染一大片调用点），
 * 做法是启动时 `init()` 把每个账号的授权码读进内存缓存；写走异步。
 */
export class CredentialStore {
  /**
   * @param {object} options
   * @param {string} options.dir 缓存/密文目录（$DSH_HOME/mailwatch/credentials）
   * @param {object} [options.logger]
   */
  constructor({ dir, logger }) {
    this.dir = dir
    this.logger = logger
    this.backend = 'none'
    this.cache = new Map()
    this.ready = false
  }

  /** 当前存储方式，供面板显示：secret-tool / security / dpapi / none。 */
  get kind() {
    return this.backend
  }

  /** 钥匙串是否可用（false 时授权码只能落 state.json）。 */
  get available() {
    return this.backend !== 'none'
  }

  /**
   * 探测后端 + 预热缓存。只调一次；重复调用复用同一个 Promise。
   * @param {string[]} addresses 已配置的邮箱地址
   */
  init(addresses) {
    if (this.ready) return Promise.resolve(this.backend)
    if (this.initPromise !== undefined) return this.initPromise
    this.initPromise = this.runInit(addresses).catch((error) => {
      this.logger?.warn?.(`mailwatch: 钥匙串初始化失败，回退状态文件：${String(error?.message || error)}`)
      this.backend = 'none'
      this.ready = true
      return this.backend
    })
    return this.initPromise
  }

  async runInit(addresses) {
    this.backend = await this.detect()
    this.ready = true
    const list = [...new Set((Array.isArray(addresses) ? addresses : []).map((item) => String(item || '').trim()).filter(Boolean))]
    if (this.backend !== 'none' && list.length > 0) {
      await Promise.all(list.map(async (address) => {
        const secret = await this.readFromBackend(address)
        if (secret !== '') this.cache.set(address, secret)
      }))
    }
    return this.backend
  }

  async detect() {
    const platform = process.platform
    if (platform === 'linux') {
      // 装了 secret-tool 不代表能连上 keyring（无 D-Bus / 无 session），
      // 所以跑一次 lookup：exit 0（有值）和 exit 1（没这条）都算可用，
      // 127（命令不存在）和 D-Bus 报错算不可用。
      const probe = await run('secret-tool', ['lookup', 'service', `${SERVICE}-probe`, 'account', 'probe'])
      if (probe.code === 0 || probe.code === 1) {
        // 只认退出码不够：D-Bus 没跑 / 没有 session 时 secret-tool 同样以 1 退出，
        // 会被误判成「钥匙串可用」，之后每次保存都白等一次超时。
        const err = String(probe.stderr || '')
        if (/cannot autolaunch|dbus|d-bus|org\.freedesktop|no such file/i.test(err)) return 'none'
        return 'secret-tool'
      }
      return 'none'
    }
    if (platform === 'darwin') {
      const probe = await run('security', ['list-keychains'])
      return probe.ok ? 'security' : 'none'
    }
    if (platform === 'win32') {
      const probe = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', 'exit 0'])
      return probe.ok ? 'dpapi' : 'none'
    }
    return 'none'
  }

  /** 同步读缓存；未初始化或没有时返回空串。 */
  get(address) {
    const key = String(address || '').trim()
    if (key === '') return ''
    return this.cache.get(key) || ''
  }

  /** 写入并更新缓存。后端不可用时返回 false，由调用方回退到 state.json。 */
  async set(address, secret) {
    const key = String(address || '').trim()
    const value = String(secret || '')
    if (key === '' || value === '') return false
    if (!this.available) return false
    const ok = await this.writeToBackend(key, value)
    if (ok) {
      this.cache.set(key, value)
    } else {
      this.logger?.warn?.('mailwatch: 写入钥匙串失败，授权码回退到状态文件')
    }
    return ok
  }

  /** 删除（换账号地址时清掉旧的）。 */
  async remove(address) {
    const key = String(address || '').trim()
    if (key === '') return
    this.cache.delete(key)
    if (!this.available) return
    if (this.backend === 'secret-tool') {
      await run('secret-tool', ['clear', 'service', SERVICE, 'account', key])
      return
    }
    if (this.backend === 'security') {
      await run('security', ['delete-generic-password', '-a', key, '-s', SERVICE])
      return
    }
    if (this.backend === 'dpapi') {
      const file = this.dpapiFile(key)
      try { if (existsSync(file)) unlinkSync(file) } catch { /* 删不掉就算了 */ }
    }
  }

  async readFromBackend(address) {
    if (this.backend === 'secret-tool') {
      const result = await run('secret-tool', ['lookup', 'service', SERVICE, 'account', address])
      return result.code === 0 ? result.stdout.replace(/\r?\n$/, '') : ''
    }
    if (this.backend === 'security') {
      const result = await run('security', ['find-generic-password', '-a', address, '-s', SERVICE, '-w'])
      return result.ok ? result.stdout.replace(/\r?\n$/, '') : ''
    }
    if (this.backend === 'dpapi') {
      const file = this.dpapiFile(address)
      if (!existsSync(file)) return ''
      let cipher = ''
      try { cipher = readFileSync(file, 'utf8').trim() } catch { return '' }
      if (cipher === '') return ''
      const script = [
        '$ErrorActionPreference = "Stop"',
        `$c = ${psQuote(cipher)}`,
        '$sec = ConvertTo-SecureString -String $c',
        '$b = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)',
        'try { [Runtime.InteropServices.Marshal]::PtrToStringBSTR($b) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }',
      ].join('; ')
      const result = await run('powershell', ['-NoProfile', '-NonInteractive', '-Command', script])
      return result.ok ? result.stdout.replace(/\r?\n$/, '') : ''
    }
    return ''
  }

  async writeToBackend(address, secret) {
    if (this.backend === 'secret-tool') {
      const result = await run(
        'secret-tool',
        ['store', '--label', `DSH MailWatch ${address}`, 'service', SERVICE, 'account', address],
        { input: secret },
      )
      return result.ok
    }
    if (this.backend === 'security') {
      // macOS 的 security 只支持把密码作为命令行参数传入。同机多用户下
      // 进程参数对 root 可见，但这是系统工具的固有限制；不落盘已经强于明文文件。
      const result = await run('security', [
        'add-generic-password', '-a', address, '-s', SERVICE, '-w', secret, '-U',
      ])
      return result.ok
    }
    if (this.backend === 'dpapi') {
      const script = [
        '$ErrorActionPreference = "Stop"',
        '$s = [Console]::In.ReadToEnd()',
        '$sec = ConvertTo-SecureString -String $s -AsPlainText -Force',
        'ConvertFrom-SecureString -SecureString $sec',
      ].join('; ')
      const cipher = await this.spawnWithInput(
        'powershell', ['-NoProfile', '-NonInteractive', '-Command', script], secret,
      )
      if (cipher === null || cipher.trim() === '') return false
      try {
        const file = this.dpapiFile(address)
        mkdirSync(dirname(file), { recursive: true })
        writeFileSync(file, cipher.trim(), { mode: 0o600 })
        return true
      } catch {
        return false
      }
    }
    return false
  }

  /** PowerShell 需要 stdin 传明文，execFile 的 input 选项对 Windows 子进程不可靠，单独实现。 */
  spawnWithInput(file, args, text) {
    return new Promise((resolve) => {
      let child
      try {
        child = spawn(file, args, { windowsHide: true })
      } catch {
        resolve(null)
        return
      }
      let out = ''
      let settled = false
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { child.kill() } catch { /* noop */ }
        resolve(null)
      }, CALL_TIMEOUT_MS)
      timer.unref?.()
      child.stdout.on('data', (chunk) => { out += String(chunk) })
      child.on('error', () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(null)
      })
      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(code === 0 ? out : null)
      })
      if (child.stdin !== null) {
        child.stdin.on('error', () => { /* EPIPE */ })
        child.stdin.end(text)
      }
    })
  }

  /** DPAPI 密文路径：按地址哈希，避免地址里的 @ / 中文进文件名。 */
  dpapiFile(address) {
    const hash = createHash('sha256').update(String(address)).digest('hex').slice(0, 16)
    return join(this.dir, `${hash}.bin`)
  }
}

/** 默认凭据目录：与 state.json 同级。 */
export function defaultCredentialDir() {
  const home = (process.env.DSH_HOME || '').trim()
  if (home !== '') return join(home, 'mailwatch', 'credentials')
  return join(join(process.env.HOME || process.env.USERPROFILE || '.', '.dsh'), 'mailwatch', 'credentials')
}
