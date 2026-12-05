/**
 * 面板用的 HTTP 端点，挂在 /plugins/dsh-mailwatch/* 下。
 * 只做配置读写与连通性检查；不提供任何会改变邮箱状态的批量操作。
 * @module dsh-plugin-mailwatch
 */
import { classifyError } from './imap.js'
import { service, methodOf, serviceNames } from './caps.js'
import { maskAuthCode, resolveAuthCode } from './store.js'

const PREFIX = '/plugins/dsh-mailwatch'
const MAX_BODY_BYTES = 64 * 1024

function sendJson(response, status, data) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(JSON.stringify(data))
}

async function readJsonBody(request) {
  const chunks = []
  let size = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    size += buffer.length
    if (size > MAX_BODY_BYTES) throw new Error('请求体过大')
    chunks.push(buffer)
  }
  if (chunks.length === 0) return undefined
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

/** 变更类请求只接受同源或本机回环。 */
export function isSameOrigin(request) {
  const host = request.headers.host
  const origin = request.headers.origin
  if (typeof host !== 'string' || host.length === 0) return false
  const hostname = host.split(':')[0]?.toLowerCase() ?? ''
  const isLoopback = hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '::1'
  if (origin === undefined) return isLoopback
  // 桌面端以 file:// 加载时浏览器会发 `Origin: null`，此时只信回环地址。
  if (origin === 'null') return isLoopback
  try {
    const parsed = new URL(origin)
    const isSecure = request.socket !== undefined && 'encrypted' in request.socket && request.socket.encrypted === true
    return parsed.protocol === (isSecure ? 'https:' : 'http:') && parsed.host === host
  } catch {
    return false
  }
}

function textOf(value) {
  if (value === undefined || value === null) return ''
  return String(value).trim()
}

function timeOf(row) {
  const candidates = [
    row?.header?.updatedAt,
    row?.header?.createdAt,
    row?.updatedAt,
    row?.createdAt,
    row?.header?.lastActiveAt,
    row?.lastActiveAt,
  ]
  for (const raw of candidates) {
    const value = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''))
    if (Number.isFinite(value) && value > 0) return value
  }
  return 0
}

/** 从会话行里抠出标题（不同版本的 header / 快照结构不一样）。 */
function titleOf(row) {
  return textOf(row?.header?.title?.title)
    || textOf(row?.header?.title)
    || textOf(row?.title?.title)
    || textOf(row?.title)
    || textOf(row?.name)
}

/**
 * 会话下拉的数据源。三条路并行取，去重合并：
 *  1. `sessions.list()` —— 当前**活着**的会话（cron-scheduler 用的就是这条，最可靠）；
 *  2. `sessionQuery.listSessions()` —— 落盘的**全量**会话（含已关闭，teams 用这条）；
 *  3. `sessionQuery.readTitleSnapshots(ids)` / `sessionTitle.get(id)` —— 补真标题。
 *
 * 第一条不能省：某些宿主没有 sessionQuery，只有 sessions，只认一条会让下拉全空。
 *
 * @param {object} source 宿主 ctx（有 `get`）或旧的 `{ sessionQuery }` 能力包
 */
export async function listSessionChoices(source) {
  const isCtx = typeof source?.get === 'function'
  const pick = (name) => {
    if (isCtx) return service(source, name)
    try {
      return source?.[name] ?? undefined
    } catch {
      return undefined
    }
  }

  const notes = []
  /** id -> { id, title, cwd, ts } */
  const rows = new Map()

  /** 不同版本可能返回数组、`{sessions:[…]}`，或 Map 化的字典。统一成数组。 */
  const asArray = (value) => {
    if (Array.isArray(value)) return value
    if (value === undefined || value === null) return null
    if (Array.isArray(value.sessions)) return value.sessions
    if (Array.isArray(value.items)) return value.items
    if (value instanceof Map) return [...value.values()]
    if (typeof value === 'object') {
      const values = Object.values(value)
      if (values.length > 0 && values.every((row) => row !== null && typeof row === 'object')) return values
    }
    return null
  }

  const add = (id, row) => {
    const key = textOf(id)
    if (key === '') return null
    const prev = rows.get(key)
    if (prev === undefined) {
      const next = { id: key, title: titleOf(row), cwd: textOf(row?.header?.cwd ?? row?.cwd), ts: timeOf(row) }
      rows.set(key, next)
      return next
    }
    if (prev.title === '') prev.title = titleOf(row)
    if (prev.cwd === '') prev.cwd = textOf(row?.header?.cwd ?? row?.cwd)
    if (prev.ts === 0) prev.ts = timeOf(row)
    return prev
  }

  // 1) 活着的会话
  const sessions = pick('sessions')
  const listLive = methodOf(sessions, 'list')
  if (listLive !== null) {
    try {
      const live = asArray(await listLive.call(sessions))
      if (Array.isArray(live)) {
        let added = 0
        for (const row of live) {
          const id = textOf(row?.id ?? row?.sessionId ?? row?.header?.id)
          if (add(id, row) !== null) added += 1
        }
        notes.push(`live=${added}`)
      } else {
        notes.push('live=NaN')
      }
    } catch (error) {
      notes.push(`live=err(${textOf(error?.message || error).slice(0, 60)})`)
    }
  }

  // 2) 落盘的全量会话
  const sessionQuery = pick('sessionQuery')
  const listAll = methodOf(sessionQuery, 'listSessions')
  if (listAll !== null) {
    try {
      const all = asArray(await listAll.call(sessionQuery))
      if (Array.isArray(all)) {
        let added = 0
        for (const row of all) {
          const id = textOf(row?.header?.id ?? row?.sessionId ?? row?.id)
          if (add(id, row) !== null) added += 1
        }
        notes.push(`disk=${added}`)
      } else {
        notes.push('disk=NaN')
      }
    } catch (error) {
      notes.push(`disk=err(${textOf(error?.message || error).slice(0, 60)})`)
    }
  }

  if (rows.size === 0) {
    // 诊断：把「宿主到底有哪几个相关服务」回给面板，用户能一眼看出是版本差异还是权限问题。
    const probes = ['sessions', 'sessionQuery', 'sessionTitle', 'agents', 'agentPresets']
    const found = isCtx ? probes.filter((name) => service(source, name) !== undefined) : []
    const table = serviceNames(isCtx ? source : null)
    const hint = found.length > 0
      ? `可读到的服务：${found.join(', ')}`
      : table.length > 0
        ? `宿主服务表：${table.slice(0, 24).join(', ')}`
        : '宿主没有暴露任何可枚举的会话服务'
    return {
      ok: false,
      sessions: [],
      reason: `宿主没有返回任何会话（${notes.join(' ') || '无可用数据源'}）。${hint}`,
      counts: { live: 0, disk: 0, total: 0 },
    }
  }

  // 3) 补标题：批量快照优先，其次单条，最后退回短 id
  const ids = [...rows.keys()]
  const titleSvc = pick('sessionTitle')
  const getTitle = methodOf(titleSvc, 'get')
  const needTitle = ids.filter((id) => rows.get(id).title === '')

  if (needTitle.length > 0) {
    const batch = methodOf(sessionQuery, 'readTitleSnapshots')
    if (batch !== null) {
      try {
        const snaps = asArray(await batch.call(sessionQuery, needTitle.slice(0, 500)))
        if (Array.isArray(snaps)) {
          for (const snap of snaps) {
            if (snap?.status !== undefined && snap.status !== 'fulfilled') continue
            const id = textOf(snap?.sessionId ?? snap?.id)
            const row = rows.get(id)
            if (row === undefined || row.title !== '') continue
            row.title = textOf(snap?.value?.title?.title ?? snap?.title?.title ?? snap?.title)
          }
        }
      } catch { /* 落到逐条兜底 */ }
    }
  }

  if (getTitle !== null) {
    for (const id of ids) {
      const row = rows.get(id)
      if (row.title !== '') continue
      try {
        const snap = await getTitle.call(titleSvc, id)
        row.title = textOf(snap?.title?.title ?? snap?.title)
      } catch { /* 该会话读不到标题就跳过 */ }
    }
  }

  const out = [...rows.values()].map((row) => {
    const compact = row.id.replace(/[^0-9a-zA-Z]/g, '')
    const short = compact.length > 8 ? compact.slice(0, 8) : compact
    const label = row.title !== '' ? row.title : `会话 ${short}`
    return {
      id: row.id,
      label,
      cwd: row.cwd,
      title: row.title,
      updatedAt: row.ts > 0 ? new Date(row.ts).toISOString() : '',
      ts: row.ts,
    }
  })

  // 最近活跃的排前面；没有时间的保持宿主给的顺序
  const timed = out.filter((row) => row.ts > 0).sort((a, b) => b.ts - a.ts)
  const untimed = out.filter((row) => row.ts === 0)
  const ordered = [...timed, ...untimed].map(({ ts, ...rest }) => rest)

  return {
    ok: true,
    sessions: ordered,
    reason: '',
    counts: { total: ordered.length },
  }
}

/** 给诊断里的网络调用加个上限，别让面板一直转圈。 */
function withDeadline(promise, ms, label) {
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label}超时（${ms}ms）`)), ms)
    timer.unref?.()
  })
  return Promise.race([promise, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer)
  })
}

/**
 * 面板「诊断」：一次回答两个问题——「为什么没提醒 AI」「为什么说没有新邮件」。
 *
 * 只读：不投递、不改游标、不动账号配置；唯一副作用是可能建一条临时 IMAP 连接。
 * @param {object} account 账号记录
 * @param {object} deps { store, manager, ctx }
 * @param {object} [options] { skipServer:true } 跳过联网检查
 */
export async function diagnoseAccount(account, deps, options = {}) {
  const ctx = deps.ctx ?? null
  const checks = []
  const add = (level, title, detail = '') => checks.push({ level, title, detail })

  // 先看「到底有没有在跑」：只看游标和会话会让用户以为一切正常，
  // 而实际上账号没启用或已 halted，永远不会有提醒。
  const watcherState = deps.manager?.statusOf?.(account?.id) ?? null
  if (account?.enabled !== true) {
    add('error', '账号未启用', '「启用监听」没有勾选：不会自动收信，也不会提醒。勾上后点「保存并重连」。')
  } else if (watcherState !== null && watcherState.state === 'halted') {
    add('error', '监听已停止', watcherState.reason || '认证或配置错误已停止监听，需要修正配置后重新保存。')
  } else if (watcherState !== null && watcherState.state === 'backoff') {
    add('warn', '连接正在退避重连', watcherState.reason || '')
  }

  const target = String(account?.targetSessionId || '').trim()
  const agents = ctx !== null ? service(ctx, 'agents') : undefined
  const agentGet = methodOf(agents, 'get')
  const agentResume = methodOf(agents, 'resume')

  let live = false
  if (target !== '' && agentGet !== null) {
    try {
      const found = agentGet.call(agents, target)
      live = found !== undefined && found !== null
    } catch { live = false }
  }

  let inList = null
  if (target !== '') {
    try {
      const listed = await listSessionChoices(ctx)
      inList = (listed.sessions || []).some((row) => row.id === target)
    } catch { inList = null }
  }

  if (target === '') {
    add('error', '还没有绑定提醒会话', '在「提醒到哪个会话」里点一行；不绑定就不会有任何提醒。')
  } else if (live) {
    add('ok', '目标会话正在运行', `${target.slice(0, 8)}…`)
  } else if (inList === true) {
    add('ok', '目标会话存在（当前关闭）', '邮件到达时会按它的 agentPreset 唤醒后投递。')
  } else if (inList === false) {
    add('error', '目标会话在宿主里查不到', `ID ${target.slice(0, 8)}… 不在会话列表里，投递必然失败。请回面板重新点选一次。`)
  } else {
    add('warn', '无法校验目标会话是否存在', '会话服务读不到，只能靠投递时的报错判断。')
  }

  if (agentResume === null) {
    add('error', '宿主没有 agents.resume', '已关闭的会话无法被唤醒；只能投递给正在运行的会话。')
  }

  const pending = (deps.store.load().pending || []).filter((row) => row.accountId === account.id)
  const dead = pending.filter((row) => row.dead === true)
  if (pending.length > 0) {
    const last = pending[pending.length - 1]
    add(dead.length > 0 ? 'error' : 'warn',
      `待投队列还有 ${pending.length} 条（已放弃 ${dead.length} 条）`,
      last.lastError !== undefined && last.lastError !== ''
        ? `最近一次失败：${last.lastError}`
        : '还没投递成功。')
  } else if (target !== '') {
    add('ok', '没有积压的待投消息', '')
  }

  const uidValidity = String(account?.cursor?.uidValidity || '')
  const lastUid = Number(account?.cursor?.lastUid) || 0

  let server = null
  let serverError = ''
  // 服务器上「从本地游标之后真实存在哪些 UID」——这才是最有力的证据。
  // 只报 UIDNEXT 时，用户无法判断「没有新邮件」是真没有，还是 UIDNEXT 没刷新。
  let pendingUids = null
  if (options.skipServer !== true) {
    const watcher = deps.manager?.watcherFor?.(account.id) ?? null
    if (watcher !== null) {
      try {
        server = await withDeadline(
          watcher.withClient(async (client) => {
            const status = await client.status()
            let found = null
            if (typeof client.searchFrom === 'function') {
              try { found = await client.searchFrom(lastUid + 1) } catch { found = null }
            }
            // 序号 ↔ UID 对照：用来判断「推送的 uid 到底是不是服务器 UID」。
            let probe = null
            if (typeof client.probeLatest === 'function') {
              try { probe = await client.probeLatest(3) } catch { probe = null }
            }
            return { ...status, pendingUids: found, probe }
          }),
          12_000,
          '读取邮箱状态',
        )
        if (server !== null && Array.isArray(server.pendingUids)) pendingUids = server.pendingUids
      } catch (error) {
        serverError = String(error?.message || error)
      }
    }
  }

  let lag = null
  if (server !== null) {
    const serverValidity = String(server.uidValidity || '')
    if (uidValidity === '') {
      add('warn', '游标还没有基线', '首次连接只记基线、不补发历史。基线之后到达的邮件才会提醒。')
    } else if (serverValidity !== '' && serverValidity !== uidValidity) {
      add('warn', '邮箱 UIDVALIDITY 变了', `本地 ${uidValidity} / 服务器 ${serverValidity}，游标会重新记基线。`)
    }

    if (pendingUids !== null) {
      // SEARCH 权威：有多少就是多少，不受 UIDNEXT 是否刷新影响。
      lag = pendingUids.length
      if (lag > 0) {
        const head = pendingUids.slice(0, 8).join(', ')
        add('warn', `${lag} 封邮件还没处理`,
          `服务器上确实存在 UID ${head}${lag > 8 ? ' …' : ''}，本地游标=${lastUid}。`
          + '点「立即检查一次」会立刻处理。')
      } else {
        add('ok', '游标已追平服务器', `从 UID ${lastUid + 1} 起，INBOX 里没有任何邮件。`)
      }
    } else {
      // 拿不到 SEARCH（旧连接/服务不支持）时退回 UIDNEXT 估算，并标明是估算。
      lag = Math.max(0, (Number(server.uidNext) || 1) - 1 - lastUid)
      if (lag > 0) {
        add('warn', `${lag} 封邮件还没处理（按 UIDNEXT 估算）`,
          `服务器 UIDNEXT=${server.uidNext}，本地游标=${lastUid}；下一次心跳会接着拉。`)
      } else {
        add('ok', '游标已追平服务器（按 UIDNEXT 估算）', `UIDNEXT=${server.uidNext}，本地游标=${lastUid}`)
      }
    }

    add('info', '收件箱（仅 INBOX）',
      `共 ${server.messages} 封，未读 ${server.unseen} 封，UIDNEXT=${server.uidNext}。`
      + '163 的「广告邮件 / 订阅邮件」是独立文件夹，不在监听范围。')
    // 序号与 UID 并排给出：这两个数经常被混为一谈，而「拿 uid 查不到正文」
    // 十有八九是拿序号当 UID 用了。这里让服务器自己把两列摆出来，不用猜。
    const probeRows = Array.isArray(server.probe?.latest) ? server.probe.latest : []
    if (probeRows.length > 0) {
      const text = probeRows
        .map((row) => `seq=${row.seq} ↔ uid=${row.uid}`
          + (row.subject === '' ? '' : `「${String(row.subject).slice(0, 24)}」`))
        .join('；')
      add('info', 'UID 实证（最近几封的序号 ↔ UID）',
        `${text}。推送里的 uid= 取的是右边这一列；左边是 IMAP 序号，每次 SELECT 都可能变，不能用来读信。`)
    }
    if (Number(server.unseen) > 0 && lag === 0) {
      add('info', '有未读但没提醒？',
        '未读不等于新到：插件只对「基线之后第一次出现的 UID」提醒，已读过的旧邮件不会补发。')
    }
  } else if (serverError !== '') {
    add('warn', '读不到服务器状态', serverError)
  }

  return {
    ok: !checks.some((row) => row.level === 'error'),
    accountId: account?.id ?? '',
    address: account?.address ?? '',
    enabled: account?.enabled === true,
    targetSessionId: target,
    targetLive: live,
    targetInList: inList,
    capabilities: {
      agents: agents !== undefined && agents !== null,
      agentsGet: agentGet !== null,
      agentsResume: agentResume !== null,
    },
    cursor: { uidValidity, lastUid },
    server,
    serverError,
    lag,
    pendingUids: pendingUids === null ? null : pendingUids.slice(0, 20),
    pending: pending.map((row) => ({
      id: row.id,
      attempts: Number(row.attempts) || 0,
      dead: row.dead === true,
      lastError: String(row.lastError || ''),
      preview: String(row.text || '').split('\n').slice(0, 2).join(' ').slice(0, 140),
    })),
    checks,
  }
}

/** 单个账号的授权码解析：环境变量 > 钥匙串 > 状态文件。 */
function authFor(account, credentials) {
  const lookup = credentials !== undefined && credentials !== null
    ? () => credentials.get(String(account.address || '').trim())
    : undefined
  return resolveAuthCode(account.authCode, lookup)
}

/** 组装一个账号对外的形态（授权码只回末 4 位）。 */
function accountView(account, deps) {
  const auth = authFor(account, deps.credentials)
  const status = deps.manager.statusOf(account.id)
  const pending = deps.store.load().pending.filter((row) => row.accountId === account.id)
  return {
    id: account.id,
    label: account.label || account.address || '未命名账号',
    address: account.address,
    host: account.host,
    port: account.port,
    enabled: account.enabled === true,
    targetSessionId: account.targetSessionId,
    keywords: account.keywords,
    whitelist: account.whitelist,
    status,
    lastCheckAt: account.lastCheckAt,
    lastNotifyAt: account.lastNotifyAt,
    lastError: account.lastError,
    lastErrorKind: account.lastErrorKind,
    cursor: account.cursor,
    recent: account.recent || [],
    pendingCount: pending.length,
    authCodeMasked: maskAuthCode(auth.value),
    authCodeSource: auth.source,
  }
}

/** 组装给面板的完整状态（多账号 + 活跃账号的兼容字段）。 */
export function buildState(deps) {
  const data = deps.store.load()
  const activeId = deps.store.activeId()
  const accounts = data.accounts.map((account) => accountView(account, deps))
  const active = accounts.find((row) => row.id === activeId) ?? accounts[0] ?? null

  // 只聚合一次：连着调两次 aggregate() 既浪费又可能出现两次结果不一致
  //（期间恰好有账号切状态），面板标题栏和状态字段就会打架。
  const aggregate = deps.manager?.aggregate ? deps.manager.aggregate() : null

  return {
    version: data.version,
    activeAccountId: activeId,
    accounts,
    credentialBackend: deps.credentials?.kind ?? 'none',
    // 以下字段指向活跃账号，供旧版面板与外部脚本继续可用。
    status: aggregate
      ? { state: aggregate.state, reason: aggregate.reason }
      : (deps.watcher?.status ?? active?.status ?? { state: 'idle', reason: '' }),
    config: active === null
      ? { enabled: false, address: '', host: 'imap.163.com', port: 993, targetSessionId: '', keywords: [], whitelist: [] }
      : {
        enabled: active.enabled,
        address: active.address,
        host: active.host,
        port: active.port,
        targetSessionId: active.targetSessionId,
        keywords: active.keywords,
        whitelist: active.whitelist,
      },
    authCodeMasked: active?.authCodeMasked ?? '',
    authCodeSource: active?.authCodeSource ?? 'settings',
    lastCheckAt: active?.lastCheckAt ?? '',
    lastNotifyAt: active?.lastNotifyAt ?? '',
    lastError: active?.lastError ?? '',
    lastErrorKind: active?.lastErrorKind ?? '',
    cursor: active?.cursor ?? { uidValidity: '', lastUid: 0 },
    recent: active?.recent ?? [],
    pending: data.pending.map((row) => ({
      id: row.id,
      accountId: row.accountId,
      createdAt: row.createdAt,
      attempts: row.attempts,
      nextAt: row.nextAt,
      dead: row.dead === true,
      lastError: String(row.lastError || '').slice(0, 200),
      preview: String(row.text || '').split('\n').slice(0, 3).join(' ').slice(0, 160),
    })),
  }
}

/** 只接受白名单字段，避免面板把任意键写进状态文件。 */
function pickConfig(record) {
  const patch = {}
  if (typeof record.enabled === 'boolean') patch.enabled = record.enabled
  if (typeof record.address === 'string') patch.address = record.address.trim()
  if (typeof record.label === 'string') patch.label = record.label.trim()
  if (typeof record.host === 'string' && record.host.trim() !== '') patch.host = record.host.trim()
  if (Number.isFinite(Number(record.port)) && Number(record.port) > 0) patch.port = Number(record.port)
  if (typeof record.targetSessionId === 'string') patch.targetSessionId = record.targetSessionId.trim()
  if (Array.isArray(record.keywords)) patch.keywords = record.keywords.map(String)
  if (Array.isArray(record.whitelist)) patch.whitelist = record.whitelist.map(String)
  return patch
}

/**
 * 挂路由。webServer 可能晚于插件就绪，用 ctx.inject 等它出现。
 */
export function mountRoutes(ctx, deps) {
  // 兼容旧构造（只传 watcher）：单账号场景下 manager 的三个方法足够。
  const manager = deps.manager ?? {
    watcherFor: (id) => (deps.store.account(id) === null ? null : deps.watcher),
    statusOf: () => deps.watcher.status,
    restart: async () => { await deps.watcher.start() },
    aggregate: () => ({ state: deps.watcher.status.state, reason: deps.watcher.status.reason, accounts: [] }),
  }
  const mergedDeps = { ...deps, manager }

  ctx.inject(['webServer'], (hostCtx) => {
    hostCtx.effect(() => {
      const webServer = hostCtx.webServer
      const register = (path, handler) => webServer.register({ kind: 'exact', path: `${PREFIX}${path}`, handler })
      const disposers = [
        register('/state', (_req, res) => {
          sendJson(res, 200, buildState(mergedDeps))
        }),

        register('/sessions', async (_req, res) => {
          // 关键：每次请求都用宿主 ctx 惰性取服务。宿主可能晚于插件就绪，
          // 在 apply 期间抓一次快照并缓存 null，就会永远显示「（未选择）」。
          const result = await listSessionChoices(deps.ctx ?? hostCtx)
          sendJson(res, 200, result)
        }),

        register('/config', async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          if (!isSameOrigin(req)) { sendJson(res, 403, { error: 'forbidden' }); return }
          let body
          try {
            body = await readJsonBody(req)
          } catch (error) {
            sendJson(res, 400, { error: String(error?.message || error) })
            return
          }
          const record = body ?? {}
          const accountId = textOf(record.accountId) || deps.store.activeId()
          let account = deps.store.account(accountId)
          if (account === null) {
            // 一个账号都没有时，保存配置顺手把第一个账号建出来。
            account = await deps.store.addAccount({ label: textOf(record.label) || textOf(record.address) })
          }
          const patch = pickConfig(record)
          const rawCode = typeof record.authCode === 'string' ? record.authCode.trim() : ''
          const nextAddress = String(patch.address || account.address || '').trim()
          const addressChanged = nextAddress !== String(account.address || '').trim() && nextAddress !== ''
          const credentials = deps.credentials ?? null
          let credentialNote = ''
          // 钥匙串读写放在 try 里：子进程/DBus 出错时不能把整个请求打死（表现为
          // 面板一直转圈，配置也没存上）。失败就退回明文，并把原因回给面板。
          try {
            // 打码值（含 •）是面板回显，不是用户输入，绝不能写回去。
            if (rawCode !== '' && !rawCode.includes('•')) {
              // 优先钥匙串：成功时状态文件里不留明文。
              const saved = credentials !== null ? await credentials.set(nextAddress, rawCode) : false
              patch.authCode = saved ? '' : rawCode
              if (!saved && credentials !== null && credentials.available) {
                credentialNote = '系统钥匙串写入失败，授权码已保存到状态文件（明文）。'
              }
            } else if (addressChanged && credentials !== null) {
              // 只改地址、没重填授权码：把钥匙串里旧地址的密码搬到新地址，
              // 否则下次启动按新地址查不到，会直接 halt「未填写授权码」。
              const previous = credentials.get(account.address)
              if (previous !== '') await credentials.set(nextAddress, previous)
              // 旧地址如果已经没有别的账号在用，清掉它的钥匙串项。
              const stillUsed = deps.store.accounts().some((row) => row.id !== account.id && row.address === account.address)
              if (!stillUsed) await credentials.remove(account.address)
            }
          } catch (error) {
            credentialNote = '钥匙串操作失败，授权码已保存到状态文件：' + String(error?.message || error)
            if (rawCode !== '' && !rawCode.includes('•')) patch.authCode = rawCode
          }
          try {
            await deps.store.patchAccount(account.id, patch)
            if (patch.enabled === false) await manager.restart(account.id)
            else void manager.restart(account.id)
          } catch (error) {
            sendJson(res, 500, { error: String(error?.message || error) })
            return
          }
          sendJson(res, 200, { ...buildState(mergedDeps), credentialNote })
        }),

        /**
         * 只改「提醒到哪个会话」。面板点一下会话列表就调这里：
         * 不等用户再点「保存并重连」，也不重启 IMAP 连接（换个收信人不影响连接）。
         */
        register('/target', async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          if (!isSameOrigin(req)) { sendJson(res, 403, { error: 'forbidden' }); return }
          let body = null
          try { body = await readJsonBody(req) } catch { body = null }
          const accountId = textOf(body?.accountId) || deps.store.activeId()
          const account = deps.store.account(accountId)
          if (account === null) { sendJson(res, 404, { error: '账号不存在' }); return }
          const targetSessionId = typeof body?.targetSessionId === 'string' ? body.targetSessionId.trim() : ''
          try {
            await deps.store.patchAccount(account.id, { targetSessionId })
          } catch (error) {
            sendJson(res, 500, { error: String(error?.message || error) })
            return
          }
          const state = buildState(mergedDeps)
          const saved = state.accounts.find((row) => row.id === account.id)
          sendJson(res, 200, {
            ...state,
            // 回读校验：写进去的 id 必须原样读回来，否则面板要做一次回滚。
            targetSessionId: saved?.targetSessionId ?? '',
            ok: (saved?.targetSessionId ?? '') === targetSessionId,
          })
        }),

        register('/diagnose', async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          if (!isSameOrigin(req)) { sendJson(res, 403, { error: 'forbidden' }); return }
          let body = null
          try { body = await readJsonBody(req) } catch { body = null }
          const accountId = textOf(body?.accountId) || deps.store.activeId()
          const account = deps.store.account(accountId)
          if (account === null) { sendJson(res, 404, { error: '账号不存在' }); return }
          const result = await diagnoseAccount(account, { ...mergedDeps, ctx: deps.ctx ?? hostCtx })
          sendJson(res, 200, result)
        }),

        register('/accounts', async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          if (!isSameOrigin(req)) { sendJson(res, 403, { error: 'forbidden' }); return }
          let body
          try {
            body = await readJsonBody(req)
          } catch (error) {
            sendJson(res, 400, { error: String(error?.message || error) })
            return
          }
          const action = textOf(body?.action)
          try {
            if (action === 'add') {
              const created = await deps.store.addAccount({
                label: textOf(body.label),
                address: textOf(body.address),
                host: 'imap.163.com',
                port: 993,
                enabled: false,
              })
              await deps.store.setActiveAccount(created.id)
            } else if (action === 'remove') {
              const id = textOf(body.accountId)
              const account = deps.store.account(id)
              if (account === null) throw new Error('账号不存在')
              await deps.store.removeAccount(id)
              // 删除后如果还有别的账号用同一地址，钥匙串里的授权码要留着。
              const stillUsed = deps.store.accounts().some((row) => row.address === account.address)
              if (!stillUsed) await deps.credentials?.remove?.(account.address)
              // 该账号的 Watcher 由 manager 在下次 start 时清理；这里直接停掉更及时。
              await manager.restart(id)
            } else if (action === 'activate') {
              await deps.store.setActiveAccount(textOf(body.accountId))
            } else if (action === 'label') {
              await deps.store.patchAccount(textOf(body.accountId), { label: textOf(body.label) })
            } else {
              sendJson(res, 400, { error: 'action 只支持 add / remove / activate / label' })
              return
            }
          } catch (error) {
            sendJson(res, 400, { error: String(error?.message || error) })
            return
          }
          sendJson(res, 200, buildState(mergedDeps))
        }),

        register('/test', async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          if (!isSameOrigin(req)) { sendJson(res, 403, { error: 'forbidden' }); return }
          let body = null
          try { body = await readJsonBody(req) } catch { body = null }
          const accountId = textOf(body?.accountId) || deps.store.activeId()
          const account = deps.store.account(accountId)
          if (account === null) { sendJson(res, 200, { ok: false, error: '尚未配置账号' }); return }
          const auth = authFor(account, deps.credentials)
          if (auth.value === '') { sendJson(res, 200, { ok: false, error: '未填写客户端授权码' }); return }
          const watcher = manager.watcherFor(account.id)
          try {
            // 优先借长连接：长连接在的时候再新建一条，就是同一个账号同时两条
            // IMAP 会话，163 侧容易判成异常客户端。withClient 会复用/短借一条。
            const status = await watcher.withClient((client) => client.status())
            sendJson(res, 200, {
              ok: true,
              uidNext: status.uidNext,
              messages: status.messages,
              unseen: status.unseen,
            })
          } catch (error) {
            const info = classifyError(error)
            sendJson(res, 200, { ok: false, error: info.message, kind: info.kind })
          }
        }),

        register('/check', async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          if (!isSameOrigin(req)) { sendJson(res, 403, { error: 'forbidden' }); return }
          let body = null
          try { body = await readJsonBody(req) } catch { body = null }
          const accountId = textOf(body?.accountId) || deps.store.activeId()
          const watcher = manager.watcherFor(accountId)
          if (watcher === null) { sendJson(res, 200, { ok: false, result: { error: '账号不存在' }, state: buildState(mergedDeps) }); return }
          const result = await watcher.check()
          // 检查本身失败时不能说 ok：面板据此决定显示「新增 N 封」还是错误原文。
          // skipped（账号未启用 / 正在检查）同样不算成功。
          sendJson(res, 200, {
            ok: result?.error === undefined && result?.skipped !== true,
            result,
            state: buildState(mergedDeps),
          })
        }),

        register('/recheck', async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          if (!isSameOrigin(req)) { sendJson(res, 403, { error: 'forbidden' }); return }
          let body = null
          try { body = await readJsonBody(req) } catch { body = null }
          const accountId = textOf(body?.accountId) || deps.store.activeId()
          const watcher = manager.watcherFor(accountId)
          if (watcher === null) {
            sendJson(res, 200, { ok: false, result: { error: '账号不存在' }, state: buildState(mergedDeps) })
            return
          }
          const result = await watcher.recheckLatest(Number(body?.count) || 20)
          sendJson(res, 200, {
            ok: result?.error === undefined && result?.skipped !== true,
            result,
            state: buildState(mergedDeps),
          })
        }),

        register('/pending', async (req, res) => {
          if (req.method !== 'POST') { sendJson(res, 405, { error: 'method not allowed' }); return }
          if (!isSameOrigin(req)) { sendJson(res, 403, { error: 'forbidden' }); return }
          let body
          try {
            body = await readJsonBody(req)
          } catch (error) {
            sendJson(res, 400, { error: String(error?.message || error) })
            return
          }
          if (body?.clear !== true) { sendJson(res, 400, { error: '只支持 {"clear":true}' }); return }
          // 多账号时必须按账号清：面板显示的是当前账号的队列条数，
          // 一次「清空队列」把另一个账号还没送出去的提醒一起抹掉就是数据丢失。
          const accountId = textOf(body?.accountId)
          if (accountId === '') {
            await deps.store.commit(() => ({ pending: [] }))
          } else {
            await deps.store.commit((current) => ({
              pending: current.pending.filter((row) => row.accountId !== accountId),
            }))
          }
          sendJson(res, 200, { ok: true, state: buildState(mergedDeps) })
        }),
      ]
      return () => { for (const dispose of disposers) dispose() }
    }, 'mailwatch: routes')
  })
}

export { PREFIX }
