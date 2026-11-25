window.__ModuleLoader__.load({
  id: 'dsh-deepsleep',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const h = React.createElement

    const PACKAGE_NAME = 'dsh-deepsleep'
    const ENTRY_ID = 'dsh-deepsleep'
    const LOCALE_NS = 'deepsleep'
    const REMOTE_NAMESPACE = 'deepsleep'
    // Keep retrying the Remote for this long before hiding the overlay. The
    // snapshot poll runs once per second, so this is roughly five attempts.
    const REMOTE_FAILURE_GRACE_MS = 5000
    const METRIC_KEYS = ['fatigue', 'alert', 'stayUp', 'sanity', 'drowsy']
    // Start and end colors are supplied by the user. The bar color is a linear
    // interpolation between them using the normalized metric value.
    const METRIC_COLORS = {
      fatigue: [
        [255, 255, 255],
        [128, 128, 0],
      ],
      alert: [
        [255, 255, 255],
        [255, 0, 0],
      ],
      stayUp: [
        [255, 255, 255],
        [0, 0, 0],
      ],
      sanity: [
        [64, 0, 0],
        [0, 255, 0],
      ],
      drowsy: [
        [128, 128, 240],
        [15, 64, 15],
      ],
    }

    const clamp01 = (value) => Math.min(1, Math.max(0, value))

    // Snapshots only carry numbers now. Accepting the old { normalized } object
    // as well keeps an HMR hand-off from breaking a visible frame.
    const metricNormalized = (metric) => {
      if (typeof metric === 'number') {
        return Number.isFinite(metric) ? metric : 0
      }
      return Number.isFinite(metric?.normalized) ? metric.normalized : 0
    }

    const metricColor = (key, normalized) => {
      const colors = METRIC_COLORS[key]
      if (!colors) return 'var(--dsw-alias-brand-primary)'

      const value = clamp01(normalized)
      const channels = colors[0].map((start, index) =>
        Math.round(start * (1 - value) + colors[1][index] * value),
      )
      return `rgb(${channels[0]}, ${channels[1]}, ${channels[2]})`
    }

    // The Client never executes these codecs; $mount only requires each input
    // to be marked strict. The Host validates the actual JSON arguments.
    const remoteCodec = (method, name, jsonSchema) => ({
      mode: 'strict',
      typeSymbol: `${PACKAGE_NAME}#${method}:${name}`,
      jsonSchema,
      create: () => null,
    })

    const directDescriptor = (method, parameters = []) => ({
      id: `${PACKAGE_NAME}#${REMOTE_NAMESPACE}/${method}`,
      service: 'deepsleepRemote', 
      namespace: REMOTE_NAMESPACE,
      method,
      invocation: { kind: 'direct' },
      parameters,
      result: { 
        mode: 'strict',
        typeSymbol: `${PACKAGE_NAME}#${method}:result`,
        create: () => null,
      },
    })

    const REMOTE_INFO = {
      package: PACKAGE_NAME,
      descriptors: [
        directDescriptor('snapshot'),
        directDescriptor('requestSleep', [
            {
              name: 'sessionId',
              wire: 'sessionId',
              source: 'json',
              codec: remoteCodec('requestSleep', 'sessionId', { type: 'string' }),
            },
        ]),
        directDescriptor('dismissSleepPrompt'),
      ],
    }

    const en = {
      label: 'Allow Agent to decide how to manage token context(manual operation is required if closed.) ',
      sessionLabel: 'deepsleep',
      sleepLabel: 'sleep',
      freezeReason: 'dsh-deepsleep is handling this conversation',
      error: 'Not saved. Try again.',
      sleepPromptText: 'The agent has been working for a while. Let it sleep now?',
      sleepPromptPrimary: 'Sleep now',
      sleepPromptSecondary: 'Later',
      sleepOverlayText: 'Sleeping, please wait…',
      metricsLabel: 'Metrics',
      expandLabel: 'Expand metrics',
      collapseLabel: 'Collapse metrics',
      fatigueLabel: 'fatigue',
      alertLabel: 'alert',
      stayUpLabel: 'stayUp',
      sanityLabel: 'sanity',
      drowsyLabel: 'drowsy',
    }

    const zh = {
      label: '启用Agent感知以管理上下文(关闭则需手动操作，建议打开)',
      sessionLabel: 'deepsleep',
      sleepLabel: 'sleep',
      freezeReason: 'dsh-deepsleep 正在处理此会话',
      error: '保存失败，请重试。',
      sleepPromptText: 'Agent 已经连续工作了一段时间，要现在让它休息一会儿吗？',
      sleepPromptPrimary: '现在睡',
      sleepPromptSecondary: '稍后',
      sleepOverlayText: '正在睡眠，请稍候…',
      metricsLabel: '状态指标',
      expandLabel: '展开指标',
      collapseLabel: '收起指标',
      fatigueLabel: 'FTG',
      alertLabel: 'ALT',
      stayUpLabel: 'STP',
      sanityLabel: 'SAN',
      drowsyLabel: 'DRS',
    }

    const CSS = `
      .dsh-deepsleep-rows {
        display: flex;
        flex-direction: column;
      }

      .dsh-deepsleep-row {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 24px;
        padding: 16px 0;
        border-bottom: 0.5px solid var(--dsw-alias-border-l2);
      }

      .dsh-deepsleep-row:last-child {
        border-bottom: 0;
      }

      .dsh-deepsleep-text {
        min-width: 0;
      }

      .dsh-deepsleep-label {
        font-size: 14px;
        line-height: 20px;
        color: var(--dsw-alias-label-primary);
      }

      .dsh-deepsleep-error {
        margin-top: 4px;
        font-size: 12px;
        line-height: 16px;
        color: var(--dsw-alias-state-error-primary);
      }

      .dsh-deepsleep-switch {
        box-sizing: border-box;
        position: relative;
        flex: 0 0 auto;
        width: 36px;
        height: 20px;
        padding: 2px;
        border: 0;
        border-radius: 999px;
        background: var(--dsw-alias-border-l3);
        cursor: pointer;
      }

      .dsh-deepsleep-switch[aria-checked='true'] {
        background: var(--dsw-alias-brand-primary);
      }

      .dsh-deepsleep-switch:disabled {
        cursor: default;
        opacity: 0.5;
      }

      .dsh-deepsleep-switch:focus-visible {
        outline: var(--dsw-focus-ring-width) solid
          var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
        outline-offset: 2px;
      }

      .dsh-deepsleep-thumb {
        display: block;
        width: 16px;
        height: 16px;
        border-radius: 50%;
        background: var(--dsw-alias-label-primary-foreground);
        transition: transform 0.12s ease;
      }

      .dsh-deepsleep-switch[aria-checked='false'] .dsh-deepsleep-thumb {
        background: var(--dsw-alias-switch-thumb);
      }

      .dsh-deepsleep-switch[aria-checked='true'] .dsh-deepsleep-thumb {
        transform: translate(16px);
      }

      .dsh-deepsleep-session {
        display: flex;
        align-items: center;
        gap: 8px;
        min-width: 0;
      }

      .dsh-deepsleep-session-label {
        font-size: 12px;
        line-height: 16px;
        white-space: nowrap;
        opacity: 0.72;
        user-select: none;
      }

      .dsh-deepsleep-session.is-error .dsh-deepsleep-session-label {
        color: var(--dsw-alias-state-error-primary);
        opacity: 1;
      }

      .dsh-deepsleep-sleep {
        box-sizing: border-box;
        flex: 0 0 auto;
        height: 28px;
        padding: 0 10px;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 8px;
        background: var(--dsw-alias-bg-base);
        color: var(--dsw-alias-label-primary);
        font: inherit;
        font-size: 12px;
        line-height: 16px;
        cursor: pointer;
      }

      .dsh-deepsleep-sleep:hover {
        background: var(--dsw-alias-bg-layer-1);
      }

      .dsh-deepsleep-sleep:disabled {
        cursor: default;
        opacity: 0.5;
      }

      .dsh-deepsleep-sleep:focus-visible {
        outline: var(--dsw-focus-ring-width) solid
          var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
        outline-offset: 2px;
      }

      .dsh-deepsleep-sleep[hidden] {
        display: none;
      }

      .dsh-deepsleep-sleep-prompt-mask {
        position: fixed;
        inset: 0;
        z-index: 1000;
        display: flex;
        align-items: center;
        justify-content: center;
        padding: 16px;
        background: rgba(0, 0, 0, 0.45);
      }

      .dsh-deepsleep-sleep-prompt-dialog {
        box-sizing: border-box;
        width: min(360px, 100%);
        padding: 20px 24px;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 12px;
        background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-primary);
        box-shadow: 0 16px 48px rgba(0, 0, 0, 0.28);
      }

      .dsh-deepsleep-sleep-prompt-text {
        margin: 0 0 20px;
        font-size: 14px;
        line-height: 20px;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        max-height: 40vh;
        overflow: auto;
      }

      .dsh-deepsleep-sleep-prompt-actions {
        display: flex;
        justify-content: flex-end;
        gap: 8px;
      }

      .dsh-deepsleep-sleep-prompt-button {
        height: 28px;
        padding: 0 12px;
        border: 1px solid var(--dsw-alias-border-l2);
        border-radius: 8px;
        background: var(--dsw-alias-bg-base);
        color: var(--dsw-alias-label-primary);
        font: inherit;
        font-size: 12px;
        cursor: pointer;
      }

      .dsh-deepsleep-sleep-prompt-button--primary {
        border-color: transparent;
        background: var(--dsw-alias-brand-primary);
        color: var(--dsw-alias-label-primary-foreground);
      }

      .dsh-deepsleep-sleep-prompt-button:focus-visible {
        outline: var(--dsw-focus-ring-width) solid
          var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
        outline-offset: 2px;
      }

      /* Click shield scoped to the active conversation body. The body is
         position: relative, so inset: 0 covers the transcript without covering
         the sidebar, header, or settings pages. The composer seat uses
         z-index: 9 (and contains the approval card), so the shield stays at 8:
         the composer and approval card remain usable while the store blocks
         text input for a sleeping session. */
      .dsh-deepsleep-overlay {
        position: absolute;
        inset: 0;
        z-index: 8;
        display: flex;
        align-items: center;
        justify-content: center;
        background: rgba(0, 0, 0, 0.38);
        -webkit-backdrop-filter: blur(2px);
        backdrop-filter: blur(2px);
        cursor: wait;
        user-select: none;
        touch-action: none;
        overscroll-behavior: contain;
        pointer-events: auto;
      }

      /* The composer seat paints above the shield (z-index 9). Disable its
         interactive controls explicitly so Stop/Send cannot be clicked from
         above the mask. The approval card is the one exception: a sleeping
         session may be waiting on a permission decision. */
      [data-dsh-deepsleep-sleeping] button,
      [data-dsh-deepsleep-sleeping] [role='button'],
      [data-dsh-deepsleep-sleeping] textarea,
      [data-dsh-deepsleep-sleeping] [contenteditable='true'] {
        pointer-events: none !important;
        opacity: 0.55;
      }

      [data-dsh-deepsleep-sleeping] [data-approval-key],
      [data-dsh-deepsleep-sleeping] [data-approval-key] * {
        pointer-events: auto !important;
        opacity: 1 !important;
      }

      .dsh-deepsleep-overlay-card {
        display: flex;
        align-items: center;
        gap: 10px;
        padding: 14px 20px;
        border: 0.5px solid var(--dsw-alias-border-l2);
        border-radius: 10px;
        background: var(--dsw-alias-bg-layer-1);
        color: var(--dsw-alias-label-primary);
        box-shadow: 0 16px 48px rgba(0, 0, 0, 0.28);
        font-size: 14px;
        line-height: 20px;
      }

      .dsh-deepsleep-overlay-spinner {
        width: 14px;
        height: 14px;
        flex: 0 0 auto;
        box-sizing: border-box;
        border: 2px solid var(--dsw-alias-border-l3);
        border-top-color: var(--dsw-alias-brand-primary);
        border-radius: 50%;
        animation: dsh-deepsleep-spin 0.8s linear infinite;
      }

      @keyframes dsh-deepsleep-spin {
        to {
          transform: rotate(360deg);
        }
      }

      @media (prefers-reduced-motion: reduce) {
        .dsh-deepsleep-overlay-spinner {
          animation: none;
        }

        .dsh-deepsleep-metrics-fill {
          transition: none;
        }
      }

      .dsh-deepsleep-metrics-frame {
        position: absolute;
        top: 10px;
        right: 18px;
        z-index: 7;
        display: grid;
        grid-template-columns: 22px auto;
        align-items: start;
        gap: 8px;
        color: var(--dsw-alias-label-primary);
        font-size: 12px;
        line-height: 16px;
      }

      .dsh-deepsleep-metrics-toggle {
        display: flex;
        align-items: center;
        justify-content: center;
        box-sizing: border-box;
        width: 22px;
        height: 22px;
        padding: 0;
        border: 0.5px solid var(--dsw-alias-border-l2);
        border-radius: 5px;
        background: var(--dsw-alias-bg-layer-1, transparent);
        color: var(--dsw-alias-label-secondary, currentColor);
        cursor: pointer;
      }

      .dsh-deepsleep-metrics-toggle:hover {
        background: var(--dsw-alias-bg-layer-2, transparent);
      }

      .dsh-deepsleep-metrics-toggle:focus-visible {
        outline: var(--dsw-focus-ring-width) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary));
        outline-offset: 1px;
      }

      .dsh-deepsleep-metrics-triangle {
        width: 0;
        height: 0;
        border-top: 5px solid transparent;
        border-bottom: 5px solid transparent;
        border-left: 8px solid currentColor;
        transition: transform 0.12s ease;
      }

      .dsh-deepsleep-metrics-frame[data-expanded='true'] .dsh-deepsleep-metrics-triangle {
        transform: rotate(90deg);
      }

      .dsh-deepsleep-metrics-body {
        display: flex;
        flex-direction: column;
        gap: 6px;
        min-width: 248px;
        padding: 10px 12px;
        border: 0.5px solid var(--dsw-alias-border-l2);
        border-radius: 8px;
        background: var(--dsw-alias-bg-layer-1, transparent);
        box-shadow: var(--dsw-shadow-l2, 0 2px 8px rgb(0 0 0 / 12%));
      }

      .dsh-deepsleep-metrics-frame[data-expanded='false'] .dsh-deepsleep-metrics-body {
        display: none;
      }

      .dsh-deepsleep-metrics-row {
        display: grid;
        grid-template-columns: 64px 100px 44px;
        align-items: center;
        gap: 8px;
      }

      .dsh-deepsleep-metrics-label {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        opacity: 0.72;
      }

      .dsh-deepsleep-metrics-track {
        width: 100px;
        height: 6px;
        overflow: hidden;
        border-radius: 999px;
        background: var(--dsw-alias-border-l3);
      }

      .dsh-deepsleep-metrics-fill {
        height: 100%;
        border-radius: inherit;
        background: var(--dsw-alias-brand-primary);
        transition: width 0.2s ease, background-color 0.2s ease;
      }

      .dsh-deepsleep-metrics-value {
        text-align: right;
        font-variant-numeric: tabular-nums;
        opacity: 0.9;
      }

    `

    function SettingRow({ label, error, children }) {
      return h(
        'div',
        { className: 'dsh-deepsleep-row' },
        h(
          'div',
          { className: 'dsh-deepsleep-text' },
          h('div', { className: 'dsh-deepsleep-label' }, label),
          error
            ? h('div', { className: 'dsh-deepsleep-error', role: 'alert' }, error)
            : null,
        ),
        children,
      )
    }

    function SwitchControl({ checked, disabled, label, onChange }) {
      return h(
        'button',
        {
          type: 'button',
          role: 'switch',
          'aria-checked': checked,
          'aria-label': label,
          className: 'dsh-deepsleep-switch',
          disabled,
          onClick: () => onChange(!checked),
        },
        h('span', { className: 'dsh-deepsleep-thumb' }),
      )
    }

    function useFormSnapshot(form) {
      const [snapshot, setSnapshot] = React.useState(() => form.getSnapshot())

      React.useEffect(() => {
        setSnapshot(form.getSnapshot())
        return form.subscribe(() => setSnapshot(form.getSnapshot()))
      }, [form])

      return snapshot
    }

    function SettingsPage({ t, form }) {
      const snapshot = useFormSnapshot(form)
      const [busyFields, setBusyFields] = React.useState([])
      const [errors, setErrors] = React.useState({})

      const ready = snapshot.status === 'ready'
      const writable = ready && snapshot.writable === true
      const values = ready && snapshot.value ? snapshot.value : {}

      const live = values.live === true

      const isBusy = (field) => busyFields.includes(field)

      const markBusy = (field, busy) => {
        setBusyFields((previous) => {
          if (busy) {
            return previous.includes(field) ? previous : [...previous, field]
          }
          return previous.filter((item) => item !== field)
        })
      }

      const update = (field, value) => {
        setErrors((previous) => ({ ...previous, [field]: false }))
        markBusy(field, true)

        let request
        try {
          request = form.set(field, value)
        } catch {
          setErrors((previous) => ({ ...previous, [field]: true }))
          markBusy(field, false)
          return
        }

        request
          .then(
            (accepted) => {
              if (!accepted) {
                setErrors((previous) => ({ ...previous, [field]: true }))
              }
            },
            () => {
              setErrors((previous) => ({ ...previous, [field]: true }))
            },
          )
          .finally(() => markBusy(field, false))
      }

      return h(
        'div',
        { className: 'dsh-deepsleep-rows' },
        h(
          SettingRow,
          {
            label: t('label'),
            error: errors.live ? t('error') : null,
          },
          h(SwitchControl, {
            checked: live,
            disabled: !writable || isBusy('live'),
            label: t('label'),
            onChange: (value) => update('live', value),
          }),
        ),
      )
    }

    function SessionToggle({ sessionId, form, t }) {
      const snapshot = useFormSnapshot(form)
      const [busy, setBusy] = React.useState(false)
      const [failed, setFailed] = React.useState(false)

      const ready = snapshot.status === 'ready'
      const writable = ready && snapshot.writable === true
      const values = ready && snapshot.value ? snapshot.value : {}
      const sessions = Array.isArray(values.activeSessions)
        ? values.activeSessions
        : []
      const validId = typeof sessionId === 'string' && sessionId.length > 0
      const checked = validId && sessions.includes(sessionId)

      const toggle = () => {
        if (!writable || busy || !validId) return

        const next = checked
          ? sessions.filter((id) => id !== sessionId)
          : [...sessions, sessionId]

        setBusy(true)
        setFailed(false)

        let request
        try {
          request = form.set('activeSessions', next)
        } catch {
          setFailed(true)
          setBusy(false)
          return
        }

        request
          .then(
            (accepted) => {
              if (!accepted) setFailed(true)
            },
            () => setFailed(true),
          )
          .finally(() => setBusy(false))
      }

      return h(
        'div',
        {
          className: `dsh-deepsleep-session${failed ? ' is-error' : ''}`,
        },
        h(
          'span',
          { className: 'dsh-deepsleep-session-label' },
          t('sessionLabel'),
        ),
        h(SwitchControl, {
          checked,
          disabled: !writable || busy || !validId,
          label: t('sessionLabel'),
          onChange: toggle,
        }),
      )
    }

    function swallowPointer(event) {
      event.preventDefault()
      event.stopPropagation()
    }

    function swallowInteraction(event) {
      event.preventDefault()
      event.stopPropagation()
      event.stopImmediatePropagation()
    }

    function useSleepStore(store) {
      const [state, setState] = React.useState(() => store.getState())

      React.useEffect(() => {
        setState(store.getState())
        return store.subscribe(() => setState(store.getState()))
      }, [store])

      return state
    }

    // The sleep state is client-wide, not owned by a session header component.
    // A header unmounts when the user switches sessions; keeping the poller and
    // the composer blocks here prevents the block from being forgotten while
    // the Host is still sleeping.
    function createSleepStore({ remoteCall, blocks, t }) {
      let state = {
        ready: false,
        blocked: new Set(),
        sleeping: new Set(),
        sleepPrompt: null,
        metrics: {},
        remoteDown: false,
      }

      const listeners = new Set()
      let failureSince = 0
      let inFlight = false

      const emit = () => {
        for (const listener of listeners) listener()
      }

      const sameSet = (a, b) => {
        if (a === b) return true
        if (a.size !== b.size) return false
        for (const value of a) {
          if (!b.has(value)) return false
        }
        return true
      }

      const samePrompt = (a, b) => (a?.sessionId ?? null) === (b?.sessionId ?? null)

      const sameMetrics = (a, b) => {
        if (a === b) return true
        const aKeys = Object.keys(a ?? {})
        const bKeys = Object.keys(b ?? {})
        if (aKeys.length !== bKeys.length) return false
        for (const sessionId of aKeys) {
          if (!b?.[sessionId]) return false
          for (const key of METRIC_KEYS) {
            const left = a[sessionId]?.[key]
            const right = b[sessionId]?.[key]
            if (metricNormalized(left) !== metricNormalized(right)) {
              return false
            }
          }
        }
        return true
      }

      const replace = (next) => {
        if (
          next.ready === state.ready &&
          next.remoteDown === state.remoteDown &&
          sameSet(next.blocked, state.blocked) &&
          sameSet(next.sleeping, state.sleeping) &&
          samePrompt(next.sleepPrompt, state.sleepPrompt) &&
          sameMetrics(next.metrics, state.metrics)
        ) {
          return
        }
        state = next
        emit()
      }

      const setBlocked = (sessionId, blocked) => {
        try {
          if (blocked) {
            blocks.set(sessionId, { reason: t('freezeReason') })
          } else {
            // Clearing must notify the composer's snapshot store. `forget`
            // removes the store from the registry without notifying a mounted
            // composer, leaving its last blocked snapshot visible.
            blocks.set(sessionId, undefined)
          }
        } catch (error) {
          console.log('[dsh-deepsleep] composer block failed', error)
        }
      }

      const releaseAll = () => {
        for (const sessionId of state.blocked) setBlocked(sessionId, false)
        replace({
          ...state,
          blocked: new Set(),
          sleepPrompt: null,
          remoteDown: true,
        })
      }

      const sync = async () => {
        if (inFlight) return
        inFlight = true

        try {
          const result = await remoteCall('snapshot')
          if (!result?.ok) {
            throw new Error(result?.error?.message || 'snapshot failed')
          }

          const nextSleeping = new Set(
            (Array.isArray(result.value?.sleeping) ? result.value.sleeping : [])
              .filter((id) => typeof id === 'string' && id.length > 0),
          )
          const nextBlocked = new Set(
            (Array.isArray(result.value?.blocked) ? result.value.blocked : [])
              .filter((id) => typeof id === 'string' && id.length > 0),
          )
          const nextMetrics =
            result.value?.metrics &&
            typeof result.value.metrics === 'object' &&
            !Array.isArray(result.value.metrics)
              ? result.value.metrics
              : {}

          // Block as soon as the Host starts sleeping, not only after
          // `whenIdle()` resolves. Otherwise the shield covers the transcript
          // but the composer (z-index 9) stays interactive during the wait.
          const nextHeld = new Set([...nextSleeping, ...nextBlocked])

          for (const sessionId of state.blocked) {
            if (!nextHeld.has(sessionId)) setBlocked(sessionId, false)
          }
          for (const sessionId of nextHeld) {
            if (!state.blocked.has(sessionId)) setBlocked(sessionId, true)
          }

          failureSince = 0
          replace({
            ready: true,
            blocked: nextHeld,
            sleeping: nextSleeping,
            sleepPrompt: result.value?.sleepPrompt ?? null,
            metrics: nextMetrics,
            remoteDown: false,
          })
        } catch (error) {
          if (failureSince === 0) failureSince = Date.now()
          if (
            !state.remoteDown &&
            Date.now() - failureSince >= REMOTE_FAILURE_GRACE_MS
          ) {
            console.log('[dsh-deepsleep] snapshot unavailable', error)
            releaseAll()
          }
        } finally {
          inFlight = false
        }
      }

      const timer = setInterval(() => {
        void sync()
      }, 1000)
      void sync()

      return {
        getState: () => state,
        subscribe: (listener) => {
          listeners.add(listener)
          return () => listeners.delete(listener)
        },
        dispose: () => {
          clearInterval(timer)
          for (const sessionId of state.blocked) setBlocked(sessionId, false)
          listeners.clear()
        },
      }
    }

    function MetricsFrame({ sessionId, form, sleepStore, t }) {
      const state = useSleepStore(sleepStore)
      const formSnapshot = useFormSnapshot(form)
      const live = formSnapshot.status === 'ready' && formSnapshot.value?.live === true
      const metrics = state.metrics?.[sessionId] ?? null
      const hasMetrics =
        metrics != null &&
        METRIC_KEYS.some((key) => metrics[key] != null)
      const host = useSessionContentHost(sessionId, live && hasMetrics)
      const [open, setOpen] = React.useState(true)

      if (!live || !hasMetrics || host == null) return null

      const label = t('metricsLabel')
      const rows = METRIC_KEYS.map((key) => {
        const metric = metrics[key]
        if (metric == null) return null

        const value = clamp01(metricNormalized(metric))
        const percent = Math.round(value * 1000) / 10
        const display = percent.toFixed(1)
        const color = metricColor(key, value)
        const rowLabel = t(`${key}Label`)

        return h(
          'div',
          { className: 'dsh-deepsleep-metrics-row', key },
          h('span', { className: 'dsh-deepsleep-metrics-label' }, rowLabel),
          h(
            'div',
            {
              className: 'dsh-deepsleep-metrics-track',
              role: 'meter',
              'aria-label': rowLabel,
              'aria-valuemin': 0,
              'aria-valuemax': 1,
              'aria-valuenow': value,
              'aria-valuetext': display,
            },
            h('div', {
              className: 'dsh-deepsleep-metrics-fill',
              style: {
                width: `${percent.toFixed(1)}%`,
                backgroundColor: color,
              },
            }),
          ),
          h('span', { className: 'dsh-deepsleep-metrics-value' }, display),
        )
      })

      const frame = h(
        'div',
        {
          className: 'dsh-deepsleep-metrics-frame',
          'data-expanded': open ? 'true' : 'false',
        },
        h(
          'button',
          {
            type: 'button',
            className: 'dsh-deepsleep-metrics-toggle',
            'aria-expanded': open,
            'aria-label': open ? t('collapseLabel') : t('expandLabel'),
            title: open ? t('collapseLabel') : t('expandLabel'),
            onClick: () => setOpen((value) => !value),
          },
          h('span', {
            className: 'dsh-deepsleep-metrics-triangle',
            'aria-hidden': 'true',
          }),
        ),
        h(
          'div',
          {
            className: 'dsh-deepsleep-metrics-body',
            role: 'group',
            'aria-label': label,
          },
          rows,
        ),
      )

      return ReactDOM.createPortal(frame, host)
    }

    function findSessionContent(sessionId) {
      if (typeof sessionId !== 'string' || sessionId.length === 0) return null
      const nodes = document.querySelectorAll('[data-conversation-content]')
      for (const node of nodes) {
        if (node.getAttribute('data-conversation-session') === sessionId) {
          return node
        }
      }
      return null
    }

    // The shield is portalled into the session's own content body. Waiting for
    // that node avoids falling back to the root, where the shield would cover
    // the sidebar and header again.
    function useSessionContentHost(sessionId, enabled) {
      const [host, setHost] = React.useState(null)
      const hostRef = React.useRef(null)

      React.useEffect(() => {
        if (!enabled) {
          hostRef.current = null
          setHost(null)
          return
        }

        let cancelled = false

        const update = () => {
          if (cancelled) return
          const current = hostRef.current
          if (
            current?.isConnected &&
            current.getAttribute('data-conversation-session') === sessionId
          ) {
            return
          }
          const next = findSessionContent(sessionId)
          if (next === hostRef.current) return
          hostRef.current = next
          setHost(next)
        }

        update()

        // The conversation body can be replaced when the view or phase
        // changes. Keep the portal target current instead of holding a
        // detached node from the first render.
        const observer = new MutationObserver(update)
        observer.observe(document.body, { childList: true, subtree: true })
        return () => {
          cancelled = true
          hostRef.current = null
          observer.disconnect()
        }
      }, [sessionId, enabled])

      return host
    }

    // Pure projection: the store owns polling and composer blocks; this
    // component only renders the shield for its own session. Switching away
    // therefore cannot clear another session's block.
    function FreezeBridge({ sessionId, sleepStore, t }) {
      const state = useSleepStore(sleepStore)
      const sleeping =
        state.ready &&
        !state.remoteDown &&
        typeof sessionId === 'string' &&
        state.sleeping.has(sessionId)
      const host = useSessionContentHost(sessionId, sleeping)
      // A hidden/inactive conversation may still be mounted. Never install the
      // global Escape guard for it; only the rendered body should own events.
      const active = sleeping && host != null && host.getClientRects().length > 0

      React.useEffect(() => {
        if (!active || !host) return
        host.setAttribute('data-dsh-deepsleep-sleeping', '')
        return () => host.removeAttribute('data-dsh-deepsleep-sleeping')
      }, [active, host])

      // The composer paints above the shield, so a z-index-only mask cannot
      // stop Stop/Send. Capture pointer and keyboard events for the sleeping
      // conversation, and let the approval card through: a sleeping session
      // may be waiting on a permission decision. Escape is the global stop
      // shortcut, so it is swallowed unless a dialog or the approval card owns
      // focus.
      React.useEffect(() => {
        if (!active || !host) return

        const inApproval = (target) =>
          target instanceof Element &&
          target.closest('[data-approval-key]') != null

        const inDialog = (target) =>
          target instanceof Element &&
          target.closest('[role="dialog"]') != null

        const guard = (event) => {
          const target = event.target
          if (inApproval(target)) return

          const inHost = target instanceof Node && host.contains(target)
          const isBody =
            target === document.body || target === document.documentElement

          if (event.type === 'keydown' && event.key === 'Escape') {
            // Escape is the global Stop shortcut (Esc Esc). Block it only
            // when focus is in this conversation or nowhere (body), and let
            // dialogs (settings, permission, sleep prompt) keep their Esc.
            if (!inHost && !isBody) return
            if (inDialog(target)) return
            swallowInteraction(event)
            return
          }

          if (!inHost) return
          swallowInteraction(event)
        }

        const types = [
          'pointerdown',
          'mousedown',
          'click',
          'touchstart',
          'contextmenu',
          'wheel',
          'keydown',
        ]
        for (const type of types) {
          document.addEventListener(type, guard, {
            capture: true,
            passive: false,
          })
        }

        return () => {
          for (const type of types) {
            document.removeEventListener(type, guard, { capture: true })
          }
        }
      }, [sleeping, host])

      if (!active || !host) return null

      const overlay = h(
        'div',
        {
          className: 'dsh-deepsleep-overlay',
          role: 'presentation',
          onPointerDown: swallowPointer,
          onClick: swallowPointer,
          onMouseDown: swallowPointer,
          onTouchStart: swallowPointer,
          onContextMenu: swallowPointer,
        },
        h(
          'div',
          {
            className: 'dsh-deepsleep-overlay-card',
            role: 'status',
            'aria-live': 'polite',
            'aria-busy': 'true',
          },
          h('span', {
            className: 'dsh-deepsleep-overlay-spinner',
            'aria-hidden': 'true',
          }),
          h(
            'span',
            { className: 'dsh-deepsleep-overlay-text' },
            t('sleepOverlayText'),
          ),
        ),
      )

      return ReactDOM.createPortal(overlay, host)
    }


    // Registered once. Visibility follows `live` through the hidden attribute,
    // so flipping the setting never unmounts or recreates this button.
    function SleepButton({ sessionId, form, remoteCall, t }) {
      const snapshot = useFormSnapshot(form)
      const [busy, setBusy] = React.useState(false)
      const [errorText, setErrorText] = React.useState('')

      const ready = snapshot.status === 'ready'
      const values = ready && snapshot.value ? snapshot.value : {}
      const sessions = Array.isArray(values.activeSessions)
        ? values.activeSessions
        : []

      const sessionEnabled =
        typeof sessionId === 'string' && sessions.includes(sessionId)
      const visible = ready && values.live !== true && sessionEnabled

      const onSleep = () => {
        if (!visible || busy || typeof sessionId !== 'string') return

        setBusy(true)
        setErrorText('')

        remoteCall('requestSleep', sessionId)
          .then(
            (result) => {
              if (!result?.ok) {
                const message =
                  result?.error?.message ||
                  result?.error?.code ||
                  JSON.stringify(result?.error) ||
                  'remote failed'
                setErrorText(message)
              }
            },
            (error) => {
              const message = error?.message || String(error)
              setErrorText(message)
            },
          )
          .finally(() => setBusy(false))
      }

      return h(
        'button',
        {
          type: 'button',
          className: 'dsh-deepsleep-sleep',
          hidden: !visible,
          'aria-hidden': visible ? undefined : 'true',
          tabIndex: visible ? 0 : -1,
          title: errorText || t('sleepLabel'),
          disabled: busy,
          onClick: onSleep,
        },
        t('sleepLabel'),
      )
    }
    
    function SleepPrompt({ sessionId, sleepStore, remoteCall, t }) {
      const state = useSleepStore(sleepStore)
      const popup = state.sleepPrompt

      // 不自动关闭；只有按钮能关闭。按 session 过滤，避免其他会话看到弹窗。
      const visible =
        state.ready &&
        !state.remoteDown &&
        popup != null &&
        typeof sessionId === 'string' &&
        popup.sessionId === sessionId
      if (!visible) return null

      const onPrimary = () => {
        const targetSessionId = popup.sessionId

        // 启动 requestSleep 后立即返回，不等待结果
        if (typeof targetSessionId === 'string' && targetSessionId.length > 0) {
          void remoteCall('requestSleep', targetSessionId)
        }

        // 然后关闭弹窗
        void remoteCall('dismissSleepPrompt')
      }

      const onSecondary = () => {
        void remoteCall('dismissSleepPrompt')
      }

      const dialog = h(
        'div',
        { className: 'dsh-deepsleep-sleep-prompt-mask' },
        h(
          'div',
          {
            className: 'dsh-deepsleep-sleep-prompt-dialog',
            role: 'dialog',
            'aria-modal': 'true',
          },
          h('p', { className: 'dsh-deepsleep-sleep-prompt-text' }, t('sleepPromptText')),
          h(
            'div',
            { className: 'dsh-deepsleep-sleep-prompt-actions' },
            h(
              'button',
              {
                type: 'button',
                className: 'dsh-deepsleep-sleep-prompt-button',
                onClick: onSecondary,
              },
              t('sleepPromptSecondary'),
            ),
            h(
              'button',
              {
                type: 'button',
                className:
                  'dsh-deepsleep-sleep-prompt-button dsh-deepsleep-sleep-prompt-button--primary',
                onClick: onPrimary,
              },
              t('sleepPromptPrimary'),
            ),
          ),
        ),
      )

      // The header action slot lives inside `.titleCluster`, which clips and
      // masks its descendants. Portal the modal so it can cover the viewport.
      return ReactDOM.createPortal(dialog, document.body)
    }

    const inject = ['slots', 'locale', 'configForms', 'conversation', 'remote']

    function apply(ctx) {
      const t = ctx.locale.bind(LOCALE_NS)

      ctx.effect(() => {
        const dispose = ctx.locale.register(LOCALE_NS, { en, zh })
        return () => dispose?.()
      }, 'dsh-deepsleep: locale')

      ctx.effect(() => {
        const style = document.createElement('style')
        style.dataset.plugin = PACKAGE_NAME
        style.dataset.pluginCss = `${PACKAGE_NAME}/client.css`
        style.textContent = CSS
        document.head.append(style)
        return () => style.remove()
      }, 'dsh-deepsleep: styles')

      const form = ctx.configForms.get(ENTRY_ID)

      let remoteMountError = ''
        ctx.effect(() => {
          const pending = ctx.remote.$mount(REMOTE_INFO)
          pending.catch((error) => {
            remoteMountError =
              error?.stack || error?.message || String(error)
            console.log('[dsh-deepsleep] mount failed', remoteMountError)
          })
          return pending
        }, 'dsh-deepsleep: remote')

      ctx.inject(['remote.deepsleep'], (ctx) => {
        const remoteCall = (method, ...args) => {
          const namespace = ctx.remote?.[REMOTE_NAMESPACE]
          if (!namespace || typeof namespace[method] !== 'function') {
            return Promise.resolve({
              ok: false,
              error: { message: remoteMountError || 'remote namespace not mounted' },
            })
          }
          return namespace[method](...args)
        }

        // One store for the whole client. It owns the snapshot poll and the
        // per-session composer blocks, so switching sessions cannot drop the
        // block while the Host is still sleeping.
        const sleepStore = createSleepStore({
          remoteCall,
          blocks: ctx.conversation.blocks,
          t,
        })
        ctx.effect(() => () => sleepStore.dispose(), 'dsh-deepsleep: sleep store')

        ctx.effect(
          () =>
            ctx.configForms.whileServed([ENTRY_ID], () =>
              ctx.slots.inject('plugins.bundle.config', () =>
                ctx.slots.register(
                  {
                    name: 'plugins.bundle.config',
                    key: PACKAGE_NAME,
                    locale: LOCALE_NS,
                    inject: () => ({ form }),
                  },
                  SettingsPage,
                ),
              ),
            ),
          'dsh-deepsleep: settings panel',
        )

        ctx.effect(
          () =>
            ctx.configForms.whileServed([ENTRY_ID], () =>
              ctx.slots.inject('conversation.session.header.actions', () =>
                ctx.slots.register(
                  {
                    name: 'conversation.session.header.actions',
                    id: 'dsh-deepsleep-metrics',
                    order: 103,
                    locale: LOCALE_NS,
                    inject: () => ({ form, sleepStore }),
                  },
                  (props) =>
                    h(MetricsFrame, {
                      ...props,
                      key: props.sessionId,
                    }),
                ),
              ),
            ),
          'dsh-deepsleep: metrics frame (header actions)',
        )

        ctx.effect(
          () =>
            ctx.configForms.whileServed([ENTRY_ID], () =>
              ctx.slots.inject('conversation.session.header.actions', () =>
                ctx.slots.register(
                  {
                    name: 'conversation.session.header.actions',
                    id: 'dsh-deepsleep-session',
                    order: 100,
                    locale: LOCALE_NS,
                    inject: () => ({ form }),
                  },
                  SessionToggle,
                ),
              ),
            ),
          'dsh-deepsleep: session toggle',
        )

        ctx.effect(
          () =>
            ctx.configForms.whileServed([ENTRY_ID], () =>
              ctx.slots.inject('conversation.session.header.actions', () =>
                ctx.slots.register(
                  {
                    name: 'conversation.session.header.actions',
                    id: 'dsh-deepsleep-freeze',
                    order: 99,
                    locale: LOCALE_NS,
                    inject: () => ({ sleepStore }),
                  },
                  (props) =>
                    h(FreezeBridge, {
                      ...props,
                      key: props.sessionId,
                    }),
                ),
              ),
            ),
          'dsh-deepsleep: freeze bridge',
        )

        ctx.effect(
          () =>
            ctx.configForms.whileServed([ENTRY_ID], () =>
              ctx.slots.inject('conversation.session.header.actions', () =>
                ctx.slots.register(
                  {
                    name: 'conversation.session.header.actions',
                    id: 'dsh-deepsleep-sleep',
                    order: 101,
                    locale: LOCALE_NS,
                    inject: () => ({ form, remoteCall }),
                  },
                  SleepButton,
                ),
              ),
            ),
          'dsh-deepsleep: sleep action (registered once; hidden while live is false)',
        )

        ctx.effect(
          () =>
            ctx.configForms.whileServed([ENTRY_ID], () =>
              ctx.slots.inject('conversation.session.header.actions', () =>
                ctx.slots.register(
                  {
                    name: 'conversation.session.header.actions',
                    id: 'dsh-deepsleep-sleep-prompt',
                    order: 102,
                    locale: LOCALE_NS,
                    inject: () => ({ sleepStore, remoteCall }),
                  },
                  SleepPrompt,
                ),
              ),
            ),
          'dsh-deepsleep: sleep prompt (session filtered)',
        )
      })
    }

    return { inject, apply }
  },
})
