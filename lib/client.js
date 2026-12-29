// DSH 0.4 Web bundle. The dock supplies the Session's public InputActions.
// A suggestion is never part of the editor document until the user accepts it.
window.__ModuleLoader__.load({
  id: 'dsh-input-prediction',
  factory(require) {
    'use strict'
    const React = require('react')
    const h = React.createElement
    const NAME = 'dsh-input-prediction'
    const OVERLAY = 'conversation.input.overlay'
    const GHOST = 'data-input-prediction-ghost'
    const HINT = '--dsh-composer-hint'
    const SLOT = '__dshInputPredictionInstance'
    const DEBOUNCE = 320
    const MIN_INTERVAL = 650
    const CACHE_TTL = 60_000
    const ERROR_TTL = 15_000
    const segmenter = typeof Intl.Segmenter === 'function'
      ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null

    async function request(endpoint, signal, body) {
      const response = await fetch('/' + NAME + '/' + endpoint, {
        mode: 'same-origin', credentials: 'same-origin', cache: 'no-store',
        redirect: 'error', referrerPolicy: 'no-referrer', signal,
        ...body === undefined ? {} : {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
        },
      })
      if (!response.ok) throw new Error('HTTP ' + response.status)
      return response
    }

    // Each delta is the complete cleaned suggestion so far. An incomplete/error
    // stream must retract its preview, even if a few deltas were already shown.
    async function prediction(response, onDelta) {
      let result
      function line(text) {
        if (!text.trim() || result !== undefined) return
        const part = JSON.parse(text)
        if (part.enabled === false) {
          result = ''
          return
        }
        if (part.type === 'error' || part.aborted) throw new Error('prediction interrupted')
        if (typeof part.suggestion !== 'string') throw new Error('invalid suggestion')
        const suggestion = part.suggestion.split(/[\r\n\u2028\u2029]/u, 1)[0].replace(/\ufffc/gu, '')
        if (part.type === 'delta') onDelta(suggestion)
        if (part.type === 'done') result = suggestion
      }

      if (!response.body?.getReader) {
        for (const row of (await response.text()).split('\n')) line(row)
      } else {
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        try {
          while (result === undefined) {
            const { value, done } = await reader.read()
            buffer += decoder.decode(value, { stream: !done })
            const rows = buffer.split('\n')
            buffer = rows.pop()
            for (const row of rows) line(row)
            if (done) {
              line(buffer)
              break
            }
          }
        } finally {
          void reader.cancel().catch(() => {})
        }
      }
      if (result === undefined) throw new Error('incomplete prediction')
      return result
    }

    // No draft or suggestion leaves this page until /hello has confirmed the
    // effective preferences, including overrides persisted by the settings UI.
    function createPreferences() {
      const listeners = new Set()
      let state = { settings: null, error: '', saving: false }
      let retry, inFlight, attempts = 0, closed = false
      const publish = update => {
        state = { ...state, ...update }
        for (const listener of [...listeners]) listener()
      }

      async function sync(patch) {
        if (closed || inFlight) return
        clearTimeout(retry)
        const controller = new AbortController()
        inFlight = controller
        const deadline = setTimeout(() => controller.abort(), 10_000)
        const saving = patch !== undefined
        publish({ saving, error: '' })
        try {
          const response = await request(saving ? 'settings' : 'hello', controller.signal,
            saving ? { settings: patch } : undefined)
          const data = await response.json()
          if (closed) return
          const values = data?.settings
          if (data?.ok !== true || typeof values?.completionEnabled !== 'boolean'
            || typeof values.chipsEnabled !== 'boolean' || ![1, 2, 3].includes(values.chipCount)
            || (!saving && typeof data.enabled !== 'boolean')) throw new Error('invalid preferences')
          attempts = 0
          publish({
            settings: { ...values, enabled: saving ? state.settings.enabled : data.enabled },
            saving: false,
          })
        } catch {
          if (closed) return
          if (!saving) retry = setTimeout(() => sync(), Math.min(30_000, 1_000 * 2 ** attempts++))
          publish({ error: saving ? '保存失败，已保留原设置。' : '暂时无法读取设置，已暂停预测。', saving: false })
        } finally {
          clearTimeout(deadline)
          inFlight = undefined
        }
      }

      return {
        getSnapshot: () => state,
        subscribe: listener => { listeners.add(listener); return () => listeners.delete(listener) },
        sync,
        dispose() {
          closed = true
          clearTimeout(retry)
          inFlight?.abort()
          listeners.clear()
        },
      }
    }

    // Reuse the 0.4 composer's native p:last-child::after hint. The browser
    // places it after the actual last glyph and wraps it with the editor's own
    // font, zoom, bidi and scrolling. Do not mutate Lexical text or selection.
    function createGhost() {
      let owner, ownedStyle, visible = '', original = '', width, frame
      const owned = input => !!input && input === owner && input.getAttribute(GHOST) === visible
        && input.style.getPropertyValue(HINT) === ownedStyle
      // Ignore height changes caused by the hint itself. Never edit layout
      // from a ResizeObserver delivery, or the observer can trigger a loop.
      const observer = new ResizeObserver(() => {
        if (!owner || frame !== undefined || owner.getBoundingClientRect().width === width) return
        frame = requestAnimationFrame(() => {
          frame = undefined
          if (owned(owner)) show(owner, original)
        })
      })
      function clear() {
        observer.disconnect()
        if (frame !== undefined) cancelAnimationFrame(frame)
        frame = undefined
        if (owner && owner.getAttribute(GHOST) === visible) {
          owner.removeAttribute(GHOST)
          if (owner.style.getPropertyValue(HINT) === ownedStyle) owner.style.removeProperty(HINT)
        }
        owner = undefined
        original = ''
        visible = ''
      }
      function show(input, text) {
        if (owned(input) && original === text && input.getBoundingClientRect().width === width) return
        clear()
        if (!text.trim() || input.style.getPropertyValue(HINT)) return
        original = text
        const line = parseFloat(getComputedStyle(input).lineHeight) || 24
        const bounds = input.getBoundingClientRect()
        const height = bounds.height
        width = bounds.width
        const scroller = input.closest('[data-input-scroll]')
        const cap = scroller ? parseFloat(getComputedStyle(scroller).maxHeight) : NaN
        const limit = Math.max(height, Math.min(height + 2 * line, cap || Infinity)) + 0.5
        const fits = value => {
          input.style.setProperty(HINT, JSON.stringify(value))
          return input.getBoundingClientRect().height <= limit
        }
        if (!fits(text)) {
          // A suffix may contain a combining mark, a flag or a ZWJ emoji.
          const units = segmenter ? Array.from(segmenter.segment(text), part => part.segment) : Array.from(text)
          let lo = 0, hi = units.length
          while (lo + 1 < hi) {
            const mid = Math.floor((lo + hi) / 2)
            if (fits(units.slice(0, mid).join(''))) lo = mid
            else hi = mid
          }
          text = units.slice(0, lo).join('').trimEnd()
          if (!text) {
            input.style.removeProperty(HINT)
            return
          }
          fits(text)
        }
        owner = input
        ownedStyle = input.style.getPropertyValue(HINT)
        visible = text
        input.setAttribute(GHOST, text)
        observer.observe(input)
      }
      return {
        clear, show,
        value(input) {
          if (!owned(input)) return ''
          const shown = visible
          if (input.getBoundingClientRect().width !== width) show(input, original)
          return visible.length > shown.length ? shown : visible
        },
      }
    }

    // dsh-codex-subscription 3.7 registers an empty-draft prediction overlay.
    // Observe its read-only preference, without invoking its RPC or reading its
    // account. Only the matching provider owns the empty composer; typing can
    // still get inline completion. An unknown preference errs on the quiet side.
    function watchCodex(slots, sessionId, changed) {
      let entry, preference, unsubscribe
      function refresh() {
        const next = slots.entriesOfSlot(OVERLAY).find(item => item.options.id === 'codex-subscription-prediction')
        if (next === entry) return
        unsubscribe?.()
        entry = next
        preference = undefined
        unsubscribe = undefined
        try {
          preference = next?.inject?.(sessionId)?.preference
          unsubscribe = preference?.subscribe(changed)
        } catch {
          preference = undefined
        }
        changed()
      }
      const release = slots.subscribe(OVERLAY, refresh)
      refresh()
      return {
        ownsEmpty(provider) {
          if (!entry || provider !== 'openai-codex') return false
          try {
            const prefs = preference?.getSnapshot()
            return !prefs || prefs.status === 'loading' || prefs.composerPredictions !== 'off'
          } catch {
            return true
          }
        },
        dispose() { release(); unsubscribe?.() },
      }
    }

    function safeChip(text) {
      return typeof text === 'string' && !!text.trim() && !text.trimStart().startsWith('/')
        && !/[\u0000-\u001f\u007f\u2028\u2029\ufffc]/u.test(text)
    }

    function collapsedEnd(actions, state) {
      const span = actions.captureInsertion()
      return span?.draftRev === state.draftRev && span.start === span.end && span.end === state.draft.length
        ? span : null
    }

    function atEnd(input) {
      const selection = window.getSelection()
      if (!selection?.isCollapsed || selection.rangeCount !== 1 || !input.contains(selection.anchorNode)) return false
      const range = selection.getRangeAt(0).cloneRange()
      range.setEnd(input, input.childNodes.length)
      // Even real whitespace after the caret must block Tab.
      return range.toString() === ''
    }

    // One controller per mounted dock. Requests, DOM effects and editor writes
    // all belong to this exact Session binding, including after a re-open.
    function mountComposer({ ctx, prefs, root, sessionId, actions, present, binding, inputState, directory }) {
      const seat = root.closest('[data-composer-seat]')
      const ui = ctx.get('uiSession')
      const current = ui.adapter.current
      const status = ui.sessionStatus
      const ghost = createGhost()
      const cache = new Map()
      const releases = []
      let disposed = false, composing = false, editing = false
      let context = '', lastRequest = -Infinity
      let completion, batch, displayed, suppressedRev, pendingNativeRev, nativeTimer, selectionTimer
      const codex = watchCodex(ctx.get('slots'), sessionId, () => queueMicrotask(update))

      // The selection RPC can finish before the Session projects the new route.
      // Effort may be defaulted by the provider and does not change the route.
      const route = choice => JSON.stringify([choice?.provider, choice?.model])
      const staleRoutes = new Set()
      let targetRoute, reselected
      function modelChanged() {
        const { current, pending, status } = directory.getSnapshot()
        const projected = route(current)
        if (pending) {
          const next = route(pending)
          if (targetRoute !== next) {
            // /model can select A again before an earlier B is projected.
            // Keep A usable but still ignore B if it arrives afterwards.
            reselected = !!targetRoute && next === projected
            if (targetRoute) staleRoutes.add(targetRoute)
            targetRoute = next
          }
          staleRoutes.add(projected)
        }
        if (projected !== targetRoute) reselected = false
        if (!pending && targetRoute && ((projected === targetRoute && !reselected)
          || !staleRoutes.has(projected) || status === 'error' || status === 'idle' || !current)) {
          // A newer external selection, a failed switch or a reset also ends the wait.
          targetRoute = undefined
          staleRoutes.clear()
        }
        update()
      }

      function live() {
        if (disposed || !root.isConnected || !seat
          || ctx.get('sessions').binding(sessionId) !== binding || current.getSnapshot().key !== sessionId) return null
        const card = seat.querySelector('[data-composer-card]')
        if (card?.getAttribute('data-composer-session') !== sessionId) return null
        const input = card.querySelector('[data-composer-input]')
        if (!input) return null
        // Backgrounding a tab doesn't start another turn. Keep completed
        // results, deliberate dismissals and in-progress work for this binding.
        const hidden = document.visibilityState === 'hidden' || !input.getClientRects().length
        const settings = prefs.getSnapshot().settings
        const session = binding.session.getSnapshot()
        const row = status.getSnapshot().get(sessionId)
        const state = inputState.getSnapshot()
        const model = directory.getSnapshot()
        const choice = model.current
        if (!settings?.enabled || session.removed || session.openState !== 'open'
          || model.pending || (targetRoute && route(choice) !== targetRoute) || (!choice && model.status !== 'ready')) return null
        const busy = !!(session.running || row?.running || row?.pendingInteraction
          || session.awaitingFirstTurn || session.pendingSubmissions?.length)
        const native = !!card.querySelector('.codex-composer-prediction')
        const ready = !hidden && input.isContentEditable && !composing && !native && !input.hasAttribute('data-composer-composing')
          && state.phase === 'plain' && !state.occurrences?.length && !state.attachmentIds?.length
          && !card.querySelector('[data-trigger-menu], [data-composer-overlay] [role="listbox"], [aria-haspopup="listbox"][aria-expanded="true"]')
        const foreign = codex.ownsEmpty(choice?.provider)
        return {
          input, state, settings, native, ready, hidden,
          suggestions: ready && settings.chipsEnabled && !busy && !foreign && !session.blank
            && !state.queue?.length && state.draft === '',
          identity: JSON.stringify([choice?.provider, choice?.model, choice?.reasoningEffort, busy, session.blank]),
          batchKey: JSON.stringify([foreign, settings.chipsEnabled, settings.chipCount]),
        }
      }

      function eligible(snapshot) {
        if (!snapshot?.ready || !snapshot.settings.completionEnabled || editing) return false
        const { input, state } = snapshot
        const draft = state.draft
        return document.activeElement === input && draft.length <= 4_000 && !!draft.trim()
          && !draft.trimStart().startsWith('/') && state.draftRev !== suppressedRev
          && input.textContent === draft.replace(/\n/g, '') && atEnd(input)
          && !!collapsedEnd(actions, state)
      }

      function remember(draft, text, ttl) {
        // The cache is local to one Session/model/turn and never persisted.
        if (cache.size >= 32) cache.delete(cache.keys().next().value)
        cache.set(draft, { text, until: Date.now() + ttl })
      }

      function cancelCompletion() {
        if (completion) {
          clearTimeout(completion.timer)
          completion.controller.abort()
          completion = undefined
        }
        ghost.clear()
      }

      function sameDraft(task, snapshot) {
        return !!task && !!snapshot?.settings.completionEnabled && task === completion && !task.controller.signal.aborted
          && snapshot.identity === task.identity && snapshot.input === task.input
          && snapshot.state.draftRev === task.rev && snapshot.state.draft === task.draft
      }

      function owns(task) {
        const snapshot = live()
        return sameDraft(task, snapshot) && eligible(snapshot)
      }

      async function predict(task) {
        if (!owns(task)) {
          if (task === completion) cancelCompletion()
          return
        }
        task.pending = true
        lastRequest = Date.now()
        const { controller, draft, input } = task
        try {
          const response = await request('predict', controller.signal, { sessionId, draft })
          const text = await prediction(response, value => {
            if (owns(task)) ghost.show(input, value)
          })
          if (!sameDraft(task, live())) return
          remember(draft, text, CACHE_TTL)
          if (owns(task)) ghost.show(input, text)
          else cancelCompletion()
        } catch {
          if (!sameDraft(task, live())) return
          remember(draft, '', ERROR_TTL)
          cancelCompletion()
        } finally {
          task.pending = false
        }
      }

      function updateCompletion(snapshot) {
        if (!eligible(snapshot)) {
          if (snapshot?.hidden && completion?.pending && sameDraft(completion, snapshot)) ghost.clear()
          else cancelCompletion()
          return
        }
        const { state: { draft, draftRev: rev }, input, identity } = snapshot
        if (sameDraft(completion, snapshot)) return
        cancelCompletion()
        const task = { identity, draft, rev, input, controller: new AbortController() }
        completion = task
        const hit = cache.get(draft)
        if (hit && Date.now() < hit.until) {
          ghost.show(input, hit.text)
          return
        }
        const delay = Math.max(DEBOUNCE, lastRequest + MIN_INTERVAL - Date.now())
        task.timer = setTimeout(() => predict(task), delay)
      }

      function hideChips() {
        if (!displayed) return
        displayed = undefined
        present(null)
      }

      function forgetBatch() {
        if (batch) {
          clearTimeout(batch.timer)
          batch.controller.abort()
          batch = undefined
        }
        hideChips()
      }

      function currentBatch(ticket, snapshot) {
        return ticket === batch && snapshot?.suggestions && snapshot.identity === ticket.identity
          && snapshot.batchKey === ticket.key && !ticket.controller.signal.aborted
      }

      function display(ticket) {
        if (displayed || !ticket.items?.length || !currentBatch(ticket, live())) return
        const view = {
          actions, items: ticket.items,
          dismiss() {
            if (displayed !== view) return
            ticket.items = []
            hideChips()
          },
          choose(text) {
            if (editing || displayed !== view || !ticket.items.includes(text) || !safeChip(text)) return
            const before = live()
            if (!currentBatch(ticket, before) || before.input.textContent !== '') return
            const span = collapsedEnd(actions, before.state)
            if (!span) return
            // DSH 0.4 commits insertText synchronously as one undoable edit.
            // Never submit after a timer or send whatever happened to be typed.
            editing = true
            try {
              if (!actions.insertText(text, span)) return
              ticket.items = []
              hideChips()
              const after = live()
              if (!after || !after.ready || after.identity !== ticket.identity || after.batchKey !== ticket.key
                || ticket !== batch || after.state.draftRev !== span.draftRev + 1 || after.state.draft !== text
                || after.state.queue?.length || after.input !== before.input) return
              suppressedRev = after.state.draftRev
              actions.submit()
            } finally {
              editing = false
              update()
            }
          },
        }
        displayed = view
        present(view)
      }

      async function suggest(ticket) {
        if (!currentBatch(ticket, live())) {
          if (ticket === batch) forgetBatch()
          return
        }
        ticket.pending = true
        try {
          const response = await request('suggest', ticket.controller.signal, { sessionId })
          const data = await response.json()
          if (ticket !== batch || ticket.controller.signal.aborted) return
          if (data?.ok !== true || !Array.isArray(data.items)) throw new Error('invalid suggestions')
          ticket.items = [...new Set(data.items.map(item => item?.text).filter(safeChip))].slice(0, ticket.count)
          display(ticket)
        } catch {
          if (ticket === batch) ticket.items = []
        } finally {
          ticket.pending = false
        }
      }

      function updateChips(snapshot) {
        if (batch && batch.key !== snapshot?.batchKey) forgetBatch()
        if (!snapshot?.suggestions || editing) {
          if (batch && !batch.items && !(snapshot?.hidden && batch.pending)) forgetBatch()
          else hideChips()
          return
        }
        if (batch) {
          display(batch)
          return
        }
        const ticket = {
          key: snapshot.batchKey, identity: snapshot.identity, count: snapshot.settings.chipCount,
          controller: new AbortController(),
        }
        batch = ticket
        ticket.timer = setTimeout(() => suggest(ticket), DEBOUNCE)
      }

      function update() {
        if (disposed || editing) return
        if (pendingNativeRev !== undefined && inputState.getSnapshot().draftRev === pendingNativeRev) {
          suppressedRev = pendingNativeRev
          pendingNativeRev = undefined
        }
        const snapshot = live()
        const identity = snapshot?.identity || ''
        if (identity !== context) {
          context = identity
          cache.clear()
          cancelCompletion()
          forgetBatch()
        }
        if (!snapshot?.settings.completionEnabled) cache.clear()
        updateChips(snapshot)
        updateCompletion(snapshot)
      }

      // Codex accepts Tab at the card's bubbling phase. Observe but never
      // intercept it, and don't immediately complete its newly inserted draft.
      function observeNativeAccept(snapshot) {
        if (!snapshot?.native || snapshot.state.draft.trim()) return
        // A microtask can run before the bubbling handler. Reserve just the
        // next synchronous edit and drop the marker if Tab wasn't accepted.
        pendingNativeRev = snapshot.state.draftRev + 1
        clearTimeout(nativeTimer)
        nativeTimer = setTimeout(() => { pendingNativeRev = undefined }, 0)
      }

      function keydown(event) {
        if (disposed || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.repeat
          || event.shiftKey || event.ctrlKey || event.altKey || event.metaKey
          || (event.key !== 'Tab' && event.key !== 'Escape')) return
        const snapshot = live()
        if (!snapshot || event.target !== snapshot.input) return
        if (snapshot.native) {
          if (event.key === 'Tab') observeNativeAccept(snapshot)
          return
        }
        const text = ghost.value(snapshot.input)
        if (!text || !owns(completion)) return
        if (event.key === 'Escape') {
          suppressedRev = snapshot.state.draftRev
          cancelCompletion()
        } else {
          const span = collapsedEnd(actions, snapshot.state)
          if (!span || !actions.insertText(text, span)) {
            cancelCompletion()
            return
          }
          actions.persistDraft?.()
        }
        event.preventDefault()
        event.stopImmediatePropagation()
      }

      releases.push(directory.subscribe(modelChanged))
      for (const store of [prefs, binding.session, inputState, current, status]) {
        releases.push(store.subscribe(update))
      }
      function listen(target, name, listener) {
        target.addEventListener(name, listener, true)
        releases.push(() => target.removeEventListener(name, listener, true))
      }
      listen(seat, 'keydown', keydown)
      listen(seat, 'click', event => {
        if (event.target.closest?.('.codex-composer-prediction button')) observeNativeAccept(live())
      })
      listen(seat, 'compositionstart', () => { composing = true; update() })
      listen(seat, 'compositionend', () => { composing = false; queueMicrotask(update) })
      listen(seat, 'focusin', update)
      listen(seat, 'focusout', () => { composing = false; queueMicrotask(update) })
      listen(document, 'visibilitychange', update)
      listen(document, 'selectionchange', () => {
        // Lexical projects selection after the DOM capture phase. Moving the
        // caret alone doesn't increment draftRev or notify inputState.
        update()
        clearTimeout(selectionTimer)
        selectionTimer = setTimeout(update, 0)
      })

      // Observe just this composer, including menu changes and editor remounts.
      const observer = new MutationObserver(update)
      observer.observe(seat, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ['contenteditable', 'data-composer-composing', 'aria-expanded', 'data-composer-session'],
      })
      modelChanged()
      return () => {
        if (disposed) return
        disposed = true
        clearTimeout(nativeTimer)
        clearTimeout(selectionTimer)
        observer.disconnect()
        codex.dispose()
        for (const release of releases) release()
        cancelCompletion()
        batch?.controller.abort()
        clearTimeout(batch?.timer)
        cache.clear()
      }
    }

    const border = '1px solid var(--dsw-alias-border-l1, #8885)'
    const accent = 'var(--dsw-alias-state-business-primary, #3170ca)'
    const secondary = 'var(--dsw-alias-label-secondary, currentColor)'
    const buttonStyle = {
      font: 'inherit', cursor: 'pointer', padding: '5px 12px', border,
      borderRadius: 'var(--dsw-radius-lg, 12px)', color: 'inherit',
      background: 'var(--dsw-alias-bg-base, transparent)',
    }
    function chipList(view) {
      return h('div', {
        'data-input-prediction-chips': '', role: 'group', 'aria-label': '回复后推荐',
        style: {
          boxSizing: 'border-box', display: 'flex', flexWrap: 'wrap', gap: '6px', alignItems: 'center',
          width: 'calc(100% - 2 * var(--dsh-composer-side-clearance, 16px))',
          maxWidth: 'var(--dsh-composer-card-max-width, 100%)', margin: '0 auto',
          color: 'var(--dsw-alias-label-primary, inherit)', fontSize: '13px', lineHeight: '20px',
        },
      }, ...view.items.map(text => h('button', {
        key: text, type: 'button', title: '点击发送', onClick: () => view.choose(text),
        style: { ...buttonStyle, maxWidth: '100%', overflowWrap: 'anywhere', whiteSpace: 'normal', textAlign: 'start' },
        onMouseEnter: event => { event.currentTarget.style.background = 'var(--dsw-alias-interactive-bg-hover, #8882)' },
        onMouseLeave: event => { event.currentTarget.style.background = buttonStyle.background },
      }, text)), h('button', {
        type: 'button', 'aria-label': '收起本批推荐', title: '收起本批推荐', onClick: view.dismiss,
        style: { ...buttonStyle, border: 'none', background: 'none', color: secondary, fontSize: '18px', padding: '4px 8px' },
      }, '×'))
    }

    function settingsPanel(prefs) {
      const { settings, saving, error } = React.useSyncExternalStore(prefs.subscribe, prefs.getSnapshot)
      const muted = { color: secondary, fontSize: '12px', lineHeight: '18px' }
      function row(title, hint, control) {
        return h('div', {
          style: { display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '16px', padding: '14px 0', borderTop: border },
        }, h('div', null, h('div', { style: { fontWeight: 500, marginBottom: '3px' } }, title),
          h('div', { style: muted }, hint)), control)
      }
      function toggle(key, title, hint) {
        const checked = settings[key]
        return row(title, hint, h('button', {
          type: 'button', disabled: saving, role: 'switch', 'aria-label': title, 'aria-checked': checked,
          onClick: () => prefs.sync({ [key]: !checked }),
          style: {
            display: 'flex', justifyContent: checked ? 'flex-end' : 'flex-start',
            width: '38px', flex: 'none', padding: '3px', border: 0, borderRadius: '20px',
            cursor: saving ? 'wait' : 'pointer', background: checked ? accent : 'var(--dsw-alias-label-caption, #999)',
          },
        }, h('span', { style: { height: '16px', width: '16px', borderRadius: '50%', background: 'white' } })))
      }
      return h('section', { 'data-input-prediction-settings': '', style: { fontSize: '14px', lineHeight: '21px' } },
        h('h3', { style: { fontSize: '16px', fontWeight: 600, margin: 0 } }, '输入预测'),
        h('p', { style: muted }, '预测会把草稿和当前对话的部分内容发给所选模型，可能产生额外费用。'),
        error && h('p', { role: 'alert' }, error, !settings && h('button', {
          type: 'button', style: buttonStyle, onClick: () => prefs.sync(),
        }, '重试')),
        !settings && !error && h('p', { role: 'status' }, '正在读取设置…'),
        settings && !settings.enabled && h('p', { role: 'status' }, '宿主已停用预测，重新启用后生效。'),
        settings && toggle('completionEnabled', '输入框灰字补全', '停顿后在光标处续写。按 Tab 接受，按 Esc 隐藏。'),
        settings && toggle('chipsEnabled', '回复后推荐', '输入框为空时，点击推荐会直接发送。Codex 订阅的输入预测开启时，优先显示它的建议。'),
        settings?.chipsEnabled && row('推荐条数', '每轮回答后最多显示的条数。', h('div', {
          role: 'group', 'aria-label': '推荐条数', style: { display: 'flex', flex: 'none', gap: '4px' },
        }, ...[1, 2, 3].map(count => h('button', {
          key: count, type: 'button', disabled: saving, 'aria-pressed': settings.chipCount === count,
          onClick: () => { if (settings.chipCount !== count) return prefs.sync({ chipCount: count }) },
          style: {
            ...buttonStyle, padding: '4px 10px', borderRadius: '8px',
            ...settings.chipCount === count ? { background: accent, borderColor: accent, color: 'white' } : {},
          },
        }, String(count))))))
    }

    function apply(ctx) {
      if (typeof window[SLOT] === 'function') window[SLOT]()
      const slots = ctx.get('slots')
      const prefs = createPreferences()
      const mounted = new Set()
      let closed = false

      function Dock({ sessionId, inputActions }) {
        const ref = React.useRef(null)
        const [view, present] = React.useState(null)
        React.useLayoutEffect(() => {
          const root = ref.current
          if (closed || !root || !sessionId || !inputActions) return
          present(null)
          let release, timer, stopped = false
          function connect() {
            if (closed || stopped) return
            let binding, inputState, directory
            try {
              binding = ctx.get('sessions').binding(sessionId)
              if (binding) {
                inputState = ctx.get('conversation').input.for(binding.ctx).state
                directory = ctx.get('modelDirectories').directoryFor(sessionId).store
              }
            } catch {
              // A retained binding can briefly precede its input projection.
            }
            if (!binding || !inputState || !directory || !root.closest('[data-composer-seat]')) {
              timer = setTimeout(connect, 500)
              return
            }
            release = mountComposer({ ctx, prefs, root, sessionId, actions: inputActions, present, binding, inputState, directory })
          }
          function stop() {
            if (stopped) return
            stopped = true
            clearTimeout(timer)
            release?.()
            mounted.delete(stop)
          }
          mounted.add(stop)
          connect()
          return stop
        }, [sessionId, inputActions])
        return h('div', { ref, style: { display: 'contents' } }, view?.actions === inputActions ? chipList(view) : null)
      }

      // slots.inject follows declaration lifetimes and is owned by this Cordis
      // context. Both slots can disappear and be re-declared without polling.
      const releaseDock = slots.inject('conversation.input.dock', () => slots.register({
        name: 'conversation.input.dock', id: NAME, order: 15,
      }, Dock))
      const releaseSettings = slots.inject('plugins.bundle.config', () => slots.register({
        name: 'plugins.bundle.config', key: NAME,
      }, () => settingsPanel(prefs)))

      function dispose() {
        if (closed) return
        closed = true
        for (const stop of [...mounted]) stop()
        prefs.dispose()
        releaseSettings()
        releaseDock()
        if (window[SLOT] === dispose) delete window[SLOT]
      }
      window[SLOT] = dispose
      ctx.effect(() => dispose)
      void prefs.sync()
    }

    return {
      name: NAME,
      inject: ['slots', 'sessions', 'uiSession', 'uiSession:sessionStatus', 'conversation', 'modelDirectories'],
      apply,
    }
  },
})
