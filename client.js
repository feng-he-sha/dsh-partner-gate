window.__ModuleLoader__.load({
  id: '@local/dsh-partner-gate',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'partner-gate-ui'

    const ZH = {
      'brand': '开工前搭档',
      'awaiting.title': '搭档在等你拍板',
      'awaiting.note': '尚未执行',
      'awaiting.hint': '主代理等你拍板后才开工。输入 /partner off 可暂停。',
      'phase.title': '搭档阶段',
      'phase.note': '尚未执行任务',
      'phase.hint': '需要动手的事由你拍板后主代理才开工。输入 /partner off 可暂停。',
      'executing': '已拍板 · 执行中',
      'paused': '已暂停',
      'paused.hint': '/partner on 恢复',
    }
    const EN = {
      'brand': 'Pre-work partner',
      'awaiting.title': 'Partner is waiting for your go-ahead',
      'awaiting.note': 'Not started',
      'awaiting.hint': 'The executor waits for your decision. Type /partner off to pause.',
      'phase.title': 'Partner phase',
      'phase.note': 'No task running',
      'phase.hint': 'Anything that changes state waits for your go-ahead. Type /partner off to pause.',
      'executing': 'Confirmed · working',
      'paused': 'Paused',
      'paused.hint': '/partner on to resume',
    }

    const CSS = `
      .pg-dock { display: flex; justify-content: flex-start; padding: 0 2px 6px; min-width: 0; }
      .pg-bar { display: inline-flex; align-items: center; gap: 8px; max-width: 100%; min-width: 0; min-height: 28px;
        padding: 4px 10px; box-sizing: border-box; border: 1px solid var(--dsw-alias-border-l1);
        border-radius: 10px; background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-primary); font-size: 12px; line-height: 18px; }
      .pg-dot { flex: none; width: 7px; height: 7px; border-radius: 50%; background: var(--dsw-alias-state-idle-primary); }
      .pg-dot[data-tone="gate"] { background: var(--dsw-alias-state-warn-primary); }
      .pg-dot[data-tone="work"] { background: var(--dsw-alias-state-success-primary); }
      .pg-brand { flex: none; font-weight: 600; white-space: nowrap; }
      .pg-text { flex: none; color: var(--dsw-alias-label-primary); white-space: nowrap; }
      .pg-note { flex: none; color: var(--dsw-alias-label-secondary); white-space: nowrap; }
      .pg-sep { flex: none; width: 1px; height: 11px; background: var(--dsw-alias-border-l1); }
      .pg-hint { flex: 0 1 auto; min-width: 0; color: var(--dsw-alias-label-secondary); overflow: hidden;
        text-overflow: ellipsis; white-space: nowrap; }
    `

    // One shared locale binding for component instances. Re-bound in apply().
    const ctxLocales = { current: { t: (key) => key, subscribe: () => () => {} } }

    /** Compact phase strip in the composer's ambient dock. */
    function GateDock(props) {
      const sessionId = props?.sessionId
      const [, setLocaleTick] = React.useState(0)
      const [snap, setSnap] = React.useState(null)
      const alive = React.useRef(true)
      const requestSeq = React.useRef(0)
      const abortRef = React.useRef(null)

      React.useEffect(() => ctxLocales.current.subscribe(() => setLocaleTick(v => v + 1)), [])
      React.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
          requestSeq.current++
          abortRef.current?.abort()
        }
      }, [])

      const refresh = React.useCallback(async () => {
        if (typeof sessionId !== 'string' || sessionId === '') return
        const seq = ++requestSeq.current
        // Abort a slower request from the previous session/tick so its late
        // response can never overwrite the state for the current Session.
        abortRef.current?.abort()
        const controller = new AbortController()
        abortRef.current = controller
        try {
          const response = await fetch(`api/partner-gate/state?sessionId=${encodeURIComponent(sessionId)}`, {
            cache: 'no-store',
            signal: controller.signal,
          })
          if (!response.ok) return
          const data = await response.json()
          if (alive.current && seq === requestSeq.current && data && data.ok === true) setSnap(data)
        } catch {
          /* aborted, or the local route is unavailable while the host reloads */
        }
      }, [sessionId])

      React.useEffect(() => {
        setSnap(null)
        refresh()
        const timer = setInterval(() => {
          if (document.visibilityState !== 'hidden') refresh()
        }, 1500)
        const onVisible = () => { if (document.visibilityState === 'visible') refresh() }
        document.addEventListener('visibilitychange', onVisible)
        window.addEventListener('focus', onVisible)
        return () => {
          clearInterval(timer)
          document.removeEventListener('visibilitychange', onVisible)
          window.removeEventListener('focus', onVisible)
          requestSeq.current++
          abortRef.current?.abort()
        }
      }, [refresh])

      if (!snap) return null
      const t = ctxLocales.current.t
      if (snap.suspended) {
        return h('div', { className: 'pg-dock' }, h('style', null, CSS), h('div', { className: 'pg-bar', role: 'status', 'aria-live': 'polite' },
          h('span', { className: 'pg-dot', 'data-tone': 'idle', 'aria-hidden': true }),
          h('span', { className: 'pg-brand' }, t('brand')),
          h('span', { className: 'pg-sep', 'aria-hidden': true }),
          h('span', { className: 'pg-text' }, t('paused')),
          h('span', { className: 'pg-hint' }, t('paused.hint')),
        ))
      }
      if (snap.phase === 'gate') {
        const deciding = snap.awaitingDecision === true
        const hintKey = deciding ? 'awaiting.hint' : 'phase.hint'
        return h('div', { className: 'pg-dock' }, h('style', null, CSS), h('div', { className: 'pg-bar', role: 'status', 'aria-live': 'polite', title: t(hintKey) },
          h('span', { className: 'pg-dot', 'data-tone': 'gate', 'aria-hidden': true }),
          h('span', { className: 'pg-brand' }, t('brand')),
          h('span', { className: 'pg-sep', 'aria-hidden': true }),
          h('span', { className: 'pg-text' }, t(deciding ? 'awaiting.title' : 'phase.title')),
          h('span', { className: 'pg-note' }, t(deciding ? 'awaiting.note' : 'phase.note')),
          h('span', { className: 'pg-hint' }, t(hintKey)),
        ))
      }
      if (snap.phase === 'executing' && snap.running === true) {
        return h('div', { className: 'pg-dock' }, h('style', null, CSS), h('div', { className: 'pg-bar', role: 'status', 'aria-live': 'polite' },
          h('span', { className: 'pg-dot', 'data-tone': 'work', 'aria-hidden': true }),
          h('span', { className: 'pg-text' }, t('executing')),
        ))
      }
      return null
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh: ZH, en: EN }), 'partner-gate: dictionaries')
        const t = ctx.locale.bind(NS)
        ctxLocales.current = {
          t,
          subscribe(listener) { return ctx.locale.subscribe(listener) },
        }
        ctx.slots.inject('conversation.input.dock', () => ctx.slots.register({
          name: 'conversation.input.dock',
          id: 'partner-gate',
          order: 15,
        }, GateDock))
      },
    }
  },
})
