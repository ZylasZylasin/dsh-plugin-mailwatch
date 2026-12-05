/* global window, fetch, document */
/**
 * 客户端：设置 → 「邮件值守」一页。
 * 手写 __ModuleLoader__ 工厂，不依赖任何构建步骤；只用 React.createElement。
 */
window.__ModuleLoader__.load({
  id: 'dsh-plugin-mailwatch',
  factory: (require) => {
    const module = { exports: {} }
    const exports = module.exports
    const React = require('react')
    const h = React.createElement

    const API = '/plugins/dsh-mailwatch'
    const BORDER = '1px solid rgba(127,127,127,.35)'
    const MUTED = 'rgba(127,127,127,.95)'
    const DANGER = 'rgba(200,60,60,.95)'

    async function request(path, init) {
      const response = await fetch(API + path, { cache: 'no-store', ...(init || {}) })
      let payload = null
      try { payload = await response.json() } catch { payload = null }
      if (!response.ok) {
        throw new Error((payload && payload.error) || ('HTTP ' + response.status))
      }
      return payload
    }

    const post = (path, body) => request(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body || {}),
    })

    /**
     * 一行表单。**用 div 不用 label**：label 会把内部第一次点击转发给它关联的控件，
     * 在部分 WebView / Electron 里点下拉选项时会被「重放」成对控件的点击，
     * 表现就是「列表能打开，但选了立刻弹回（未选择）」。
     */
    function Row(props) {
      return h('div', {
        style: {
          display: 'block',
          marginBottom: 14,
        },
      },
      h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 6 } }, props.label),
      props.children,
      props.hint
        ? h('div', { style: { fontSize: 12, color: MUTED, marginTop: 4, lineHeight: 1.5 } }, props.hint)
        : null)
    }

    const inputStyle = {
      width: '100%',
      boxSizing: 'border-box',
      padding: '7px 9px',
      borderRadius: 6,
      border: BORDER,
      background: 'transparent',
      color: 'inherit',
      fontSize: 13,
      fontFamily: 'inherit',
      outline: 'none',
    }

    /** 会话最近活跃时间，缩短成「11-21 23:47」，只为了在下拉里区分同名会话。 */
    function whenLabel(iso) {
      if (!iso) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return ''
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    /** 邮件到达时间的短格式。 */
    function atLabel(iso) {
      if (!iso) return ''
      const date = new Date(iso)
      if (Number.isNaN(date.getTime())) return iso
      const pad = (n) => String(n).padStart(2, '0')
      return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
    }

    function TextInput(props) {
      return h('input', {
        style: props.disabled ? { ...inputStyle, opacity: 0.6, cursor: 'not-allowed' } : inputStyle,
        value: props.value,
        type: props.type || 'text',
        placeholder: props.placeholder || '',
        autoComplete: 'off',
        spellCheck: false,
        disabled: props.disabled === true,
        onChange: (event) => props.onChange(event.target.value),
      })
    }

    /** 状态码转中文；未知状态原样显示。 */
    const STATE_LABEL = {
      idle: '未启用',
      connecting: '连接中',
      watching: '监听中',
      backoff: '重连中',
      halted: '已停止',
    }

    /** 优先级 p 值的显示色：只做标记，不影响唤醒。 */
    function priorityTone(p) {
      if (p === 0) return 'rgba(200,60,60,.22)'
      if (p === 1) return 'rgba(220,150,40,.22)'
      if (p === 3) return 'rgba(127,127,127,.14)'
      return 'rgba(127,127,127,.20)'
    }

    function Button(props) {
      return h('button', {
        type: 'button',
        disabled: props.disabled === true,
        onClick: props.onClick,
        style: {
          padding: '6px 14px',
          marginRight: 8,
          borderRadius: 6,
          border: BORDER,
          background: props.primary ? 'rgba(127,127,127,.18)' : 'transparent',
          color: 'inherit',
          fontSize: 13,
          cursor: props.disabled ? 'not-allowed' : 'pointer',
          opacity: props.disabled ? 0.55 : 1,
          fontFamily: 'inherit',
        },
      }, props.children)
    }

    function StatePill(props) {
      const tone = props.state === 'watching'
        ? 'rgba(46,160,67,.18)'
        : props.state === 'halted'
          ? 'rgba(200,60,60,.18)'
          : 'rgba(127,127,127,.16)'
      return h('span', {
        title: props.state,
        style: {
          display: 'inline-block',
          padding: '2px 8px',
          borderRadius: 999,
          background: tone,
          fontSize: 12,
        },
      }, STATE_LABEL[props.state] || props.state)
    }

    /** 会话列表的一行：点击即绑定。刻意不用原生 select（在宿主 webview 里会选不上）。 */
    function SessionRow(props) {
      const row = props.row
      const hit = props.active === true
      return h('button', {
        type: 'button',
        title: row.id,
        'aria-pressed': hit,
        disabled: props.busy === true,
        onClick: () => props.onPick(row.id),
        style: {
          display: 'flex',
          alignItems: 'baseline',
          gap: 8,
          width: '100%',
          boxSizing: 'border-box',
          padding: '7px 10px',
          border: 'none',
          borderBottom: '1px solid rgba(127,127,127,.12)',
          background: hit ? 'rgba(46,160,67,.16)' : 'transparent',
          color: 'inherit',
          font: 'inherit',
          fontSize: 12,
          textAlign: 'left',
          cursor: props.busy === true ? 'progress' : 'pointer',
        },
      },
      h('span', { style: { flex: '0 0 14px', color: 'rgba(46,160,67,.95)' } }, hit ? '✓' : ''),
      h('span', {
        style: { flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      }, row.label),
      row.cwd
        ? h('span', {
          style: {
            flex: '0 0 auto',
            maxWidth: 160,
            overflow: 'hidden',
            textOverflow: 'ellipsis',
            whiteSpace: 'nowrap',
            color: MUTED,
            fontSize: 11,
          },
        }, row.cwd)
        : null,
      h('span', {
        style: { flex: '0 0 auto', color: MUTED, fontVariantNumeric: 'tabular-nums' },
      }, whenLabel(row.updatedAt)))
    }

    /** 诊断结果的等级配色：只用来一眼分辨「正常 / 注意 / 问题 / 信息」。 */
    const LEVEL_DOT = {
      ok: 'rgba(46,160,67,.95)',
      warn: 'rgba(220,150,40,.95)',
      error: 'rgba(200,60,60,.95)',
      info: 'rgba(127,127,127,.85)',
    }

    /** 面板「诊断」的输出：逐条说明哪里卡住了。 */
    function DiagnosisPanel(props) {
      const rows = Array.isArray(props.data?.checks) ? props.data.checks : []
      const pending = Array.isArray(props.data?.pending) ? props.data.pending : []
      if (rows.length === 0) {
        return h('div', { style: { fontSize: 12, color: MUTED, marginTop: 10 } }, '诊断没有返回任何结果。')
      }
      return h('div', {
        style: {
          marginTop: 10,
          padding: '10px 12px',
          borderRadius: 6,
          border: BORDER,
          fontSize: 12,
          lineHeight: 1.7,
        },
      },
      rows.map((row, index) => h('div', {
        key: 'c' + index,
        style: { display: 'flex', gap: 8, alignItems: 'baseline', marginBottom: 4 },
      },
      h('span', {
        style: {
          flex: '0 0 8px',
          width: 8,
          height: 8,
          borderRadius: 999,
          background: LEVEL_DOT[row.level] || LEVEL_DOT.info,
          transform: 'translateY(-1px)',
        },
      }),
      h('div', { style: { flex: 1, minWidth: 0 } },
        h('div', { style: { fontWeight: 600 } }, row.title),
        row.detail ? h('div', { style: { color: MUTED, wordBreak: 'break-word' } }, row.detail) : null))),
      pending.length > 0
        ? h('div', { style: { marginTop: 8, paddingTop: 8, borderTop: '1px solid rgba(127,127,127,.16)', color: MUTED } },
          h('div', { style: { fontWeight: 600, color: 'inherit' } }, '待投明细'),
          pending.map((row) => h('div', { key: row.id, style: { wordBreak: 'break-word' } },
            `· ${row.dead ? '已放弃' : '待投'}（${row.attempts} 次）${row.preview}`
            + (row.lastError ? ` —— 失败原因：${row.lastError}` : ''))))
        : null)
    }

    /** 从账号记录生成编辑用的草稿。 */
    function draftOf(account) {
      return {
        id: account.id,
        label: account.label || '',
        address: account.address || '',
        host: account.host || 'imap.163.com',
        port: Number(account.port) || 993,
        targetSessionId: account.targetSessionId || '',
        keywords: (account.keywords || []).join('，'),
        whitelist: (account.whitelist || []).join('，'),
        authCode: '',
        enabled: account.enabled === true,
      }
    }

    function splitList(text) {
      return String(text || '').split(/[,，\n]/).map((s) => s.trim()).filter(Boolean)
    }

    function Section() {
      const [snapshot, setSnapshot] = React.useState(null)
      const [selectedId, setSelectedId] = React.useState('')
      const [draft, setDraft] = React.useState(null)
      const [sessions, setSessions] = React.useState([])
      const [sessionNote, setSessionNote] = React.useState('')
      const [sessionLoading, setSessionLoading] = React.useState(false)
      const [notice, setNotice] = React.useState('')
      const [busy, setBusy] = React.useState('')
      const [advanced, setAdvanced] = React.useState(false)
      const [confirmDelete, setConfirmDelete] = React.useState(false)
      const [sessionFilter, setSessionFilter] = React.useState('')
      const [binding, setBinding] = React.useState('')
      const [diagnosis, setDiagnosis] = React.useState(null)
      const [diagnosing, setDiagnosing] = React.useState(false)
      // 手填会话 ID 必须和「已绑定」分开存：共用 draft.targetSessionId 时，
      // 一边打字界面就一边显示「已绑定 xxx」，不打回车也会被「保存并重连」写盘。
      const [manualId, setManualId] = React.useState('')

      const loadSessions = React.useCallback(async () => {
        setSessionLoading(true)
        try {
          const result = await request('/sessions')
          const rows = Array.isArray(result.sessions) ? result.sessions : []
          setSessions(rows)
          setSessionNote(rows.length === 0
            ? (result.reason || '宿主没有返回任何会话。')
            : '')
          return rows.length
        } catch (error) {
          setSessions([])
          setSessionNote('读取会话列表失败：' + String(error.message || error))
          return 0
        } finally {
          setSessionLoading(false)
        }
      }, [])

      /** 把服务端状态写入本地，并在需要时切换/重置草稿。 */
      const applySnapshot = React.useCallback((next) => {
        setSnapshot(next)
        const accounts = Array.isArray(next.accounts) ? next.accounts : []
        setSelectedId((current) => {
          if (current !== '' && accounts.some((row) => row.id === current)) return current
          if (next.activeAccountId && accounts.some((row) => row.id === next.activeAccountId)) {
            return next.activeAccountId
          }
          return accounts[0]?.id ?? ''
        })
      }, [])

      React.useEffect(() => {
        let alive = true
        let retryTimer = null
        const tick = async () => {
          try {
            const next = await request('/state')
            if (!alive) return
            applySnapshot(next)
          } catch (error) {
            if (alive) setNotice('读取状态失败：' + String(error.message || error))
          }
        }

        // 宿主服务可能比插件晚就绪（正是「下拉为空」的成因之一）。
        // 首次读不到就退避重试几次，别让用户非得手点刷新。
        let attempt = 0
        const bootSessions = async () => {
          const count = await loadSessions()
          if (!alive || count > 0) return
          if (attempt >= 5) return
          attempt += 1
          retryTimer = setTimeout(bootSessions, 2000 * attempt)
          retryTimer.unref?.()
        }

        tick()
        bootSessions()
        const timer = setInterval(tick, 4000)
        return () => {
          alive = false
          clearInterval(timer)
          if (retryTimer !== null) clearTimeout(retryTimer)
        }
      }, [applySnapshot, loadSessions])

      const accounts = snapshot !== null && Array.isArray(snapshot.accounts) ? snapshot.accounts : []
      const selected = accounts.find((row) => row.id === selectedId) ?? accounts[0] ?? null

      // 选中账号变了（或首次拿到状态）就重建草稿；同名账号切换必须清空授权码输入框。
      React.useEffect(() => {
        if (selected === null) {
          setDraft(null)
          return
        }
        setDraft((current) => (current !== null && current.id === selected.id
          ? current
          : draftOf(selected)))
        setManualId(String(selected.targetSessionId || ''))
        setConfirmDelete(false)
      }, [selected === null ? '' : selected.id, selected === null])

      if (snapshot === null) {
        return h('div', { style: { padding: 8, color: MUTED, fontSize: 13 } }, '加载中…')
      }

      const set = (key) => (value) => setDraft((current) => ({
        ...(current || {}),
        [key]: value,
      }))

      const refresh = (next) => {
        if (next === undefined || next === null) return
        applySnapshot(next)
      }

      const save = async () => {
        if (draft === null) return
        setBusy('save')
        setNotice('')
        try {
          const next = await post('/config', {
            accountId: draft.id,
            enabled: draft.enabled,
            label: draft.label,
            address: draft.address,
            host: draft.host,
            port: Number(draft.port) || 993,
            targetSessionId: draft.targetSessionId,
            keywords: splitList(draft.keywords),
            whitelist: splitList(draft.whitelist),
            ...(draft.authCode ? { authCode: draft.authCode } : {}),
          })
          refresh(next)
          setDraft({ ...draft, authCode: '' })
          setNotice(next && next.credentialNote
            ? '已保存，正在按新配置重连。' + next.credentialNote
            : '已保存，正在按新配置重连。')
        } catch (error) {
          setNotice('保存失败：' + String(error.message || error))
        } finally {
          setBusy('')
        }
      }

      const test = async () => {
        if (draft === null) return
        setBusy('test')
        setNotice('')
        try {
          const result = await post('/test', { accountId: draft.id })
          setNotice(result.ok
            ? `连接成功：收件箱 ${result.messages} 封，最近 UIDNEXT ${result.uidNext}。`
            : `连接失败：${result.error}`)
        } catch (error) {
          setNotice('测试失败：' + String(error.message || error))
        } finally {
          setBusy('')
        }
      }

      const check = async () => {
        if (draft === null) return
        setBusy('check')
        setNotice('')
        try {
          const result = await post('/check', { accountId: draft.id })
          if (result && result.state) refresh(result.state)
          if (result && result.ok === false) {
            setNotice('检查失败：' + (result.result?.error || result.result?.reason || '未知错误'))
          } else {
            const body = (result && result.result) || {}
            const count = body.newCount || 0
            const more = body.more === true
            const delivery = body.delivery ?? null
            const tail = more ? '（还有更早的，会自动接着追）' : ''
            // 把「服务器怎么说 / 本地记到哪」一起显示出来。
            // 只有一句「没有新邮件」时，用户没法判断是真空了还是判定错了。
            const e = body.evidence
            const facts = e && e.server
              ? `（服务器 UIDNEXT ${e.server.uidNext} · 收件箱 ${e.server.messages} 封 · 本地游标 ${e.cursor ? e.cursor.lastUid : '?'}）`
              : ''
            if (body.baseline === true) {
              // 首次连接只记基线，历史邮件本来就不补发——说成「没有新邮件」会误导。
              setNotice(`已连接并记录基线（最新 UID ${body.uidNext - 1}）：历史邮件不补发，基线之后到达的才会提醒。`)
            } else if (count === 0) {
              setNotice(body.note
                ? `已检查：没有新邮件。${body.note}`
                : `已检查：没有新邮件${facts}${tail}。`)
            } else if (delivery !== null && delivery !== undefined && delivery.ok === false) {
              // 入队成功 ≠ 送达。这里必须说清楚，否则用户只会看到「新增 N 封」却没等到 AI。
              setNotice(`已检查：新增 ${count} 封，但提醒没送到目标会话（失败 ${delivery.failed} 次），已进入重试队列。点「诊断为什么没提醒」看原因。`)
            } else {
              setNotice(`已检查：新增 ${count} 封，已提醒到目标会话${facts}${tail}。`)
            }
          }
        } catch (error) {
          setNotice('检查失败：' + String(error.message || error))
        } finally {
          setBusy('')
        }
      }

      /** 强制把最近 20 封重新提醒一次：绕过游标，直接验证整条链路。 */
      const recheck = async () => {
        if (draft === null) return
        setBusy('recheck')
        setNotice('')
        try {
          const result = await post('/recheck', { accountId: draft.id, count: 20 })
          if (result && result.state) refresh(result.state)
          const body = (result && result.result) || {}
          if (result && result.ok === false) {
            setNotice('重新提醒失败：' + (body.error || body.reason || '未知错误'))
          } else if ((body.newCount || 0) === 0) {
            setNotice('最近 20 封里没有可重新提醒的邮件。' + (body.note || ''))
          } else if (body.delivery && body.delivery.ok === false) {
            setNotice(`已重新提醒最近 ${body.newCount} 封，但没送到目标会话（失败 ${body.delivery.failed} 次）。
              点「诊断为什么没提醒」看原因。`.replace('\n              ', ''))
          } else {
            setNotice(`已重新提醒最近 ${body.newCount} 封，已投递到目标会话。`)
          }
        } catch (error) {
          setNotice('重新提醒失败：' + String(error.message || error))
        } finally {
          setBusy('')
        }
      }

      const addAccount = async () => {
        setBusy('add')
        setNotice('')
        try {
          const next = await post('/accounts', { action: 'add', label: '' })
          refresh(next)
          const created = (next.accounts || [])[next.accounts.length - 1]
          if (created) setSelectedId(created.id)
          setNotice('已新增账号，填写地址与授权码后保存。')
        } catch (error) {
          setNotice('新增失败：' + String(error.message || error))
        } finally {
          setBusy('')
        }
      }

      const removeAccount = async () => {
        if (draft === null) return
        if (!confirmDelete) {
          setConfirmDelete(true)
          setNotice('再点一次「确认删除」即可移除该账号（不影响邮箱里的邮件）。')
          return
        }
        setBusy('remove')
        setNotice('')
        try {
          const next = await post('/accounts', { action: 'remove', accountId: draft.id })
          refresh(next)
          setConfirmDelete(false)
          setNotice('账号已删除。')
        } catch (error) {
          setNotice('删除失败：' + String(error.message || error))
        } finally {
          setBusy('')
        }
      }

      const clearPending = async () => {
        setBusy('pending')
        setNotice('')
        try {
          const result = await post('/pending', { clear: true, accountId: draft.id })
          if (result && result.state) refresh(result.state)
          setNotice('已清空待投队列。')
        } catch (error) {
          setNotice('清空失败：' + String(error.message || error))
        } finally {
          setBusy('')
        }
      }

      /**
       * 点会话列表里的某一行就写盘，不用再点「保存并重连」。
       * 换收信人不影响 IMAP 连接，所以这里不触发重连，也不碰其它未保存的字段。
       */
      const chooseTarget = async (id) => {
        if (draft === null || binding !== '') return
        const previous = draft.targetSessionId
        setDraft((current) => (current === null ? current : { ...current, targetSessionId: id }))
        setBinding(id === '' ? 'clear' : 'set')
        setNotice('')
        try {
          const next = await post('/target', { accountId: draft.id, targetSessionId: id })
          if (next && Array.isArray(next.accounts)) applySnapshot(next)
          if (next && next.ok === false) {
            setDraft((current) => (current === null ? current : { ...current, targetSessionId: previous }))
            setNotice('会话没能写进状态文件，请再点一次；仍然不行就用下面的「手动填写会话 ID」。')
            return
          }
          setManualId(id)
          setNotice(id === ''
            ? '已取消绑定会话。'
            : (draft.enabled === true
              ? '已绑定该会话并保存，新邮件到达时只在这里提醒。'
              : '已绑定该会话并保存。注意「启用监听」还没勾选，勾上并保存后才开始收信。'))
        } catch (error) {
          setDraft((current) => (current === null ? current : { ...current, targetSessionId: previous }))
          setNotice('设置提醒会话失败：' + String(error.message || error))
        } finally {
          setBinding('')
        }
      }

      /** 一键诊断：把「为什么没提醒 / 为什么说没有新邮件」逐条摆出来。 */
      const runDiagnose = async () => {
        if (draft === null) return
        setDiagnosing(true)
        setNotice('')
        try {
          const result = await post('/diagnose', { accountId: draft.id })
          setDiagnosis(result)
        } catch (error) {
          setDiagnosis(null)
          setNotice('诊断失败：' + String(error.message || error))
        } finally {
          setDiagnosing(false)
        }
      }

      // 会话筛选与「当前绑定的是哪一条」。
      const currentTarget = draft === null ? '' : String(draft.targetSessionId || '')
      const filterText = sessionFilter.trim().toLowerCase()
      const visibleSessions = filterText === ''
        ? sessions
        : sessions.filter((row) => (
          String(row.label || '') + ' ' + String(row.id || '') + ' ' + String(row.cwd || '')
        ).toLowerCase().includes(filterText))
      const boundRow = sessions.find((row) => row.id === currentTarget) ?? null
      const boundLabel = currentTarget === ''
        ? ''
        : (boundRow !== null
          ? boundRow.label
          : `已绑定 ${currentTarget.slice(0, 8)}（本次列表里没有）`)

      // 多账号时标题旁显示「当前选中账号」的状态；没有账号时退回聚合状态。
      const state = selected?.status || snapshot.status || { state: 'idle', reason: '' }
      const accountPending = (snapshot.pending || []).filter((row) => row.accountId === (selected?.id ?? ''))
      const recent = selected !== null && Array.isArray(selected.recent) ? selected.recent : []
      const keychain = snapshot.credentialBackend && snapshot.credentialBackend !== 'none'

      return h('div', { style: { fontSize: 13, lineHeight: 1.6, maxWidth: 760 } },
        h('div', { style: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 } },
          h('div', { style: { fontSize: 15, fontWeight: 700 } }, '邮件值守'),
          h(StatePill, { state: state.state }),
          h('span', { style: { color: MUTED, fontSize: 12 } }, state.reason || '')),

        h('div', { style: { color: MUTED, fontSize: 12, marginBottom: 12 } },
          '监听 163 收件箱。新邮件到达后，在你选定的会话里提醒 AI 收信。只读，不发信、不删信、不自动改已读。'),

        h('div', { style: { marginBottom: 14 } },
          h(Button, { disabled: diagnosing || selected === null, onClick: runDiagnose },
            diagnosing ? '诊断中…' : '诊断为什么没提醒'),
          h('span', { style: { fontSize: 12, color: MUTED } },
            '只读检查：目标会话是否存在、队列卡在哪、游标离服务器还差几封。'),
          diagnosis !== null ? h(DiagnosisPanel, { data: diagnosis }) : null),

        accounts.length === 0
          ? h('div', { style: { marginBottom: 14 } },
            h(Button, { primary: true, disabled: busy !== '', onClick: addAccount }, '添加第一个账号'))
          : h('div', null,
            h(Row, {
              label: '账号',
              hint: `共 ${accounts.length} 个账号，各自独立连接、独立提醒。`,
            },
            h('div', { style: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' } },
              accounts.map((row) => h('button', {
                key: row.id,
                type: 'button',
                title: row.address || row.id,
                onClick: () => setSelectedId(row.id),
                style: {
                  padding: '6px 12px',
                  borderRadius: 999,
                  border: BORDER,
                  background: row.id === selected?.id ? 'rgba(127,127,127,.22)' : 'transparent',
                  color: 'inherit',
                  fontSize: 12,
                  cursor: 'pointer',
                  fontFamily: 'inherit',
                },
              }, (row.label || row.address || '未命名账号') + (row.enabled ? '' : '（未启用）'))),
              h(Button, { disabled: busy !== '', onClick: addAccount }, '新增账号'),
              h(Button, {
                disabled: busy !== '' || selected === null,
                onClick: removeAccount,
              }, confirmDelete ? '确认删除' : '删除')))),

        selected !== null && draft !== null
          ? h('div', null,
            h(Row, {
              label: '显示名（可留空）',
              hint: '只用于面板里区分多个账号，不会发出去。',
            },
            h(TextInput, {
              value: draft.label,
              placeholder: '例如：工作邮箱',
              onChange: set('label'),
            })),

            h(Row, { label: '邮箱地址' },
              h(TextInput, {
                value: draft.address,
                placeholder: 'someone@163.com',
                onChange: set('address'),
              })),

            h(Row, {
              label: '客户端授权码',
              hint: selected.authCodeSource === 'env'
                ? '当前使用环境变量 DSH_MAILWATCH_AUTHCODE（优先级最高）。'
                : selected.authCodeSource === 'keychain'
                  ? `已存入系统钥匙串：${selected.authCodeMasked}。留空表示不修改。`
                  : (selected.authCodeMasked
                    ? `已保存：${selected.authCodeMasked}（明文在状态文件里，${keychain ? '钥匙串可用，重新保存后会迁移' : '本机未检测到钥匙串'}）。留空表示不修改。`
                    : '在 163 网页端「设置 → POP3/SMTP/IMAP」开启服务后生成，不是登录密码。'),
            },
            h(TextInput, {
              value: draft.authCode,
              type: 'password',
              disabled: selected.authCodeSource === 'env',
              placeholder: selected.authCodeSource === 'env'
                ? '由环境变量提供，此处不生效'
                : (selected.authCodeMasked || '填写后保存'),
              onChange: set('authCode'),
            })),

            h(Row, {
              label: '提醒到哪个会话',
              hint: sessionLoading
                ? '正在读取会话列表…'
                : sessions.length === 0
                  ? (sessionNote || '宿主没有返回任何会话。点「刷新」重试。')
                  : `共 ${sessions.length} 个会话；点一行即绑定并立即保存，只对这个会话说话，不转发、不广播。`,
            },
            h('div', { style: { display: 'flex', gap: 8, marginBottom: 8 } },
              h('input', {
                style: { ...inputStyle, flex: 1 },
                value: sessionFilter,
                placeholder: '搜索会话标题或 ID',
                autoComplete: 'off',
                spellCheck: false,
                onChange: (event) => setSessionFilter(event.target.value),
              }),
              h(Button, { onClick: loadSessions, disabled: sessionLoading },
                sessionLoading ? '读取中…' : '刷新')),

            h('div', {
              style: {
                border: BORDER,
                borderRadius: 6,
                maxHeight: 208,
                overflowY: 'auto',
                overflowX: 'hidden',
              },
            },
            visibleSessions.length === 0
              ? h('div', { style: { padding: '10px 12px', color: MUTED, fontSize: 12, lineHeight: 1.6 } },
                sessions.length === 0
                  ? (sessionLoading ? '正在读取会话列表…' : (sessionNote || '宿主没有返回任何会话。'))
                  : '没有匹配「' + sessionFilter + '」的会话。')
              : visibleSessions.map((row) => h(SessionRow, {
                key: row.id,
                row,
                active: row.id === currentTarget,
                busy: binding !== '',
                onPick: chooseTarget,
              }))),

            h('div', {
              style: {
                display: 'flex',
                alignItems: 'center',
                gap: 8,
                marginTop: 8,
                minHeight: 22,
                fontSize: 12,
                color: MUTED,
                flexWrap: 'wrap',
              },
            },
            h('span', { style: { flex: 1, minWidth: 0 } },
              currentTarget === ''
                ? '尚未选择会话：邮件到达时不会提醒任何人。'
                : '已绑定：' + boundLabel + '（' + currentTarget.slice(0, 8) + '…）'),
            currentTarget !== ''
              ? h(Button, { disabled: binding !== '', onClick: () => chooseTarget('') }, '取消绑定')
              : null),

            h('details', { style: { marginTop: 8 } },
              h('summary', { style: { cursor: 'pointer', fontSize: 12, color: MUTED } },
                '列表里找不到？手动填写会话 ID'),
              h('div', { style: { marginTop: 8 } },
                h('input', {
                  style: inputStyle,
                  value: manualId,
                  placeholder: '粘贴会话 ID，回车即绑定',
                  autoComplete: 'off',
                  spellCheck: false,
                  onChange: (event) => setManualId(event.target.value),
                  onKeyDown: (event) => {
                    if (event.key !== 'Enter') return
                    event.preventDefault()
                    const value = String(manualId || '').trim()
                    if (value !== '') chooseTarget(value)
                  },
                }),
                h('div', { style: { marginTop: 8 } },
                  h(Button, {
                    disabled: binding !== '' || String(manualId || '').trim() === '',
                    onClick: () => chooseTarget(String(manualId || '').trim()),
                  }, '绑定这个 ID'))))),

            h(Row, { label: '优先级判定用' },
              h(TextInput, {
                value: draft.keywords,
                placeholder: '验证码，截止，合同，发票',
                onChange: set('keywords'),
              }),
              h('div', { style: { height: 8 } }),
              h(TextInput, {
                value: draft.whitelist,
                placeholder: '白名单：boss@corp.com，@corp.com',
                onChange: set('whitelist'),
              }),
              h('div', { style: { fontSize: 12, color: MUTED, marginTop: 4 } },
                '只影响消息里的 p 值，不影响是否叫醒你。')),

            h('div', { style: { marginBottom: 14 } },
              h('label', { style: { display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' } },
                h('input', {
                  type: 'checkbox',
                  checked: draft.enabled,
                  onChange: (event) => set('enabled')(event.target.checked),
                }),
                h('span', null, '启用监听'))),

            h('div', { style: { marginBottom: 16 } },
              h('button', {
                type: 'button',
                onClick: () => setAdvanced(!advanced),
                style: {
                  border: 'none', background: 'transparent', color: MUTED, cursor: 'pointer',
                  fontSize: 12, padding: 0, fontFamily: 'inherit',
                },
              }, advanced ? '▾ 收起服务器设置' : '▸ 服务器设置'),
              advanced
                ? h('div', { style: { marginTop: 10, display: 'flex', gap: 8 } },
                  h('div', { style: { flex: 3 } }, h(TextInput, {
                    value: draft.host,
                    placeholder: 'imap.163.com',
                    onChange: set('host'),
                  })),
                  h('div', { style: { flex: 1 } }, h(TextInput, {
                    value: String(draft.port),
                    placeholder: '993',
                    onChange: (value) => set('port')(Number(value) || 993),
                  })))
                : null),

            h('div', { style: { marginBottom: 14 } },
              h(Button, { primary: true, disabled: busy !== '', onClick: save }, busy === 'save' ? '保存中…' : '保存并重连'),
              h(Button, { disabled: busy !== '', onClick: test }, busy === 'test' ? '测试中…' : '测试连接'),
              h(Button, { disabled: busy !== '', onClick: check }, busy === 'check' ? '检查中…' : '立即检查一次'),
              h(Button, { disabled: busy !== '', onClick: recheck }, busy === 'recheck' ? '重发中…' : '重新提醒最近 20 封')))
          : null,

        notice
          ? h('div', {
            style: {
              fontSize: 12,
              marginBottom: 12,
              padding: '8px 10px',
              borderRadius: 6,
              lineHeight: 1.6,
              background: /失败|错误|无法|不能|没送到|已停止|不存在/.test(notice)
                ? 'rgba(200,60,60,.14)'
                : 'rgba(127,127,127,.14)',
              color: 'inherit',
              wordBreak: 'break-word',
            },
          }, notice)
          : null,

        selected !== null
          ? h('div', { style: { borderTop: BORDER, paddingTop: 12, marginBottom: 14 } },
            h('div', { style: { fontSize: 13, fontWeight: 600, marginBottom: 6 } }, '最近到达'),
            recent.length === 0
              ? h('div', { style: { fontSize: 12, color: MUTED } }, '还没有记录到新邮件。')
              : h('div', null, recent.map((row) => h('div', {
                key: String(row.uid),
                style: {
                  display: 'flex',
                  gap: 8,
                  alignItems: 'baseline',
                  padding: '3px 0',
                  fontSize: 12,
                  borderBottom: '1px solid rgba(127,127,127,.12)',
                },
              },
              h('span', {
                title: `优先级 p=${row.p}`,
                style: {
                  flex: '0 0 auto',
                  padding: '0 6px',
                  borderRadius: 4,
                  background: priorityTone(row.p),
                  fontSize: 11,
                },
              }, `p${row.p}`),
              h('span', {
                style: { flex: '0 0 auto', color: MUTED, fontVariantNumeric: 'tabular-nums' },
              }, atLabel(row.at)),
              h('span', {
                style: { flex: '0 0 40%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                title: row.from,
              }, row.from),
              h('span', {
                style: { flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
                title: row.subj,
              }, row.subj)))))
          : null,

        selected !== null
          ? h('div', { style: { borderTop: BORDER, paddingTop: 12, fontSize: 12, color: MUTED, lineHeight: 1.8 } },
            h('div', null, '上次检查：' + (selected.lastCheckAt || '—')),
            h('div', null, '上次提醒：' + (selected.lastNotifyAt || '—')),
            h('div', null, '游标 UID：' + selected.cursor.lastUid + '（UIDVALIDITY ' + (selected.cursor.uidValidity || '—') + '）'),
            h('div', null, `待投队列：${accountPending.length} 条`
              + (accountPending.length !== (snapshot.pending || []).length ? `（全部账号共 ${(snapshot.pending || []).length} 条）` : '')),
            h('div', null, '授权码存储：' + (selected.authCodeSource === 'env'
              ? '环境变量'
              : selected.authCodeSource === 'keychain'
                ? '系统钥匙串'
                : '状态文件（明文）')),
            selected.lastError
              ? h('div', { style: { color: DANGER } }, '最后错误：' + selected.lastError)
              : null,
            accountPending.length > 0
              ? h('div', { style: { marginTop: 6 } },
                accountPending.map((row) => h('div', { key: row.id, style: row.dead ? { color: DANGER } : undefined },
                  (row.dead
                    ? `· 投递失败（${row.attempts} 次后已停止）：${row.preview}`
                    : `· 待投（已重试 ${row.attempts} 次）：${row.preview}`)
                  + (row.lastError ? ` —— ${row.lastError}` : ''))),
                h('div', { style: { marginTop: 8 } },
                  h(Button, { disabled: busy !== '', onClick: clearPending }, busy === 'pending' ? '清空中…' : '清空队列')))
              : null)
          : null)
    }

    function apply(ctx) {
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: 'mailwatch',
        order: 60,
        label: () => '邮件值守',
      }, () => h(Section)))
    }

    exports.name = 'dsh-plugin-mailwatch'
    exports.inject = ['slots']
    exports.apply = apply
    return module.exports
  },
})
