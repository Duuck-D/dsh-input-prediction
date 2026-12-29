import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { setImmediate } from 'node:timers/promises'
import vm from 'node:vm'

const bundle = new vm.Script(readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8'))
const defaults = { completionEnabled: true, chipsEnabled: true, chipCount: 3 }
const json = value => Response.json(value)
const hello = (settings = {}) => json({ ok: true, enabled: true, settings: { ...defaults, ...settings } })
const done = suggestion => json({ type: 'done', suggestion })
const choices = (...texts) => json({ ok: true, items: texts.map(text => ({ text })) })

function store(value) {
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener) },
    set(next) {
      value = next
      for (const listener of [...listeners]) listener()
    },
    patch(change) { this.set({ ...value, ...change }) },
    get size() { return listeners.size },
  }
}

function events() {
  const listeners = new Map()
  return {
    addEventListener(type, listener) { listeners.set(type, listener) },
    removeEventListener(type, listener) { if (listeners.get(type) === listener) listeners.delete(type) },
    emit(type, event) { listeners.get(type)?.(event) },
    get size() { return listeners.size },
  }
}

// Execute the shipped client bundle against synthetic 0.4 Session, slot and
// Lexical contracts. Timers are virtual, but Response / UTF-8 streams are real.
function mount(t, options = {}) {
  const id = 'session-a'
  const session = store({ sessionId: id, openState: 'open', running: false, blank: !!options.blank })
  const state = store({
    draft: options.draft ?? '检查', draftRev: 1, attachmentIds: [], occurrences: [], queue: [], phase: 'plain',
  })
  const current = store({ key: id })
  const directory = store({ current: { provider: options.provider ?? 'test', model: 'gpt-test' }, status: 'ready' })
  const status = store(new Map())
  const slotsChanged = store(null)
  const preference = store({ status: 'ready', composerPredictions: options.codex ?? 'off' })
  const env = {
    native: false, menu: false, composing: false, suffix: '', offset: null,
    refuse: false, present: null, persisted: 0, inserted: [], submitted: [], handlers: {},
  }
  const attributes = new Map()
  const styles = new Map()
  const editor = {
    isContentEditable: true,
    get textContent() { return state.getSnapshot().draft.replace(/\n/g, '') },
    contains: el => el === editor,
    hasAttribute: key => key === 'data-composer-composing' && env.composing,
    getAttribute: key => attributes.get(key),
    setAttribute(key, value) { attributes.set(key, value) },
    removeAttribute(key) { attributes.delete(key) },
    style: {
      getPropertyValue: name => styles.get(name) ?? '',
      setProperty: (name, value) => styles.set(name, value),
      removeProperty: name => styles.delete(name),
    },
    getClientRects: () => [1],
    getBoundingClientRect() {
      const hint = styles.get('--dsh-composer-hint')
      return { width: env.width ?? 800, height: hint && JSON.parse(hint).length > env.fit ? 120 : 36 }
    },
    closest: () => null,
    childNodes: [1],
  }
  const card = {
    getAttribute: name => name === 'data-composer-session' ? id : null,
    querySelector: query => query === '[data-composer-input]' ? editor
      : query === '.codex-composer-prediction' ? env.native : env.menu,
  }
  const seat = { ...events(), querySelector: () => card }
  const root = { isConnected: true, closest: () => seat }
  const document = {
    ...events(), visibilityState: 'visible', activeElement: editor,
    querySelector: () => env.menu,
  }
  const binding = { sessionId: id, session, ctx: {} }
  env.binding = options.delayBinding ? undefined : binding
  const actions = {
    captureInsertion() {
      const snapshot = state.getSnapshot()
      const offset = env.offset ?? snapshot.draft.length
      return { draftRev: snapshot.draftRev, start: offset, end: offset }
    },
    insertText(text, span) {
      const snapshot = state.getSnapshot()
      if (env.refuse || snapshot.draftRev !== span.draftRev) return false
      env.inserted.push(text)
      if (!env.deferred) draft(snapshot.draft + text)
      env.onInsert?.()
      return true
    },
    persistDraft() { env.persisted++ },
    submit() { env.submitted.push(state.getSnapshot().draft) },
    setDraft() { assert.fail('A rejected insertion must not overwrite the editor') },
  }
  const slots = new Map()
  const codex = { options: { id: 'codex-subscription-prediction' }, inject: () => ({ preference, directory }) }
  const services = {
    slots: {
      inject: (_, register) => register(),
      register(options, component) {
        assert.equal(options.key ?? options.id, 'dsh-input-prediction')
        slots.set(options.name, component)
        return () => slots.delete(options.name)
      },
      entriesOfSlot: () => env.codex ? [codex] : [],
      subscribe: (_, fn) => slotsChanged.subscribe(fn),
    },
    sessions: { binding: key => key === id ? env.binding : null },
    uiSession: { adapter: { current }, sessionStatus: status },
    conversation: { input: { for(ctx) { assert.equal(ctx, binding.ctx); return { state } } } },
    modelDirectories: { directoryFor(key) { assert.equal(key, id); return { store: directory } } },
  }
  env.codex = options.codex !== undefined
  const react = {
    createElement: (type, props, ...children) => ({ type, props, children }),
    useRef: () => ({ current: root }),
    useState: () => [env.present, value => { env.present = value }],
    useLayoutEffect(fn) { env.stopDock = fn() },
    useSyncExternalStore: (_, get) => get(),
  }
  let now = 0, token = 0
  const timers = new Map()
  async function advance(ms = 0) {
    const limit = now + ms
    await setImmediate()
    for (let i = 0; i < 100; i++) {
      const due = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (!due || due[1].at > limit) {
        now = limit
        return
      }
      now = due[1].at
      timers.delete(due[0])
      due[1].fn()
      await setImmediate()
    }
    assert.fail('timer loop')
  }

  const calls = []
  const handlers = {
    hello, predict: () => done('结果'), suggest: () => choices('继续'), ...options.handlers,
  }
  const window = {
    __ModuleLoader__: { load: descriptor => { env.plugin = descriptor.factory(() => react) } },
    getSelection: () => ({
      isCollapsed: true, rangeCount: 1, anchorNode: editor,
      getRangeAt: () => ({ cloneRange: () => ({ setEnd() {}, toString: () => env.suffix }) }),
    }),
  }
  bundle.runInNewContext({
    window, document, AbortController, TextDecoder, queueMicrotask, Date: { now: () => now },
    getComputedStyle: () => ({ lineHeight: '24px' }),
    MutationObserver: class {
      constructor(fn) { env.mutate = fn }
      observe() {}
      disconnect() { env.mutate = undefined }
    },
    ResizeObserver: class {
      constructor(fn) { this.callback = fn }
      observe() { env.resize = this.callback }
      disconnect() { env.resize = undefined }
    },
    requestAnimationFrame(fn) { timers.set(++token, { at: now + 16, fn }); return token },
    cancelAnimationFrame(key) { timers.delete(key) },
    setTimeout(fn, delay) { timers.set(++token, { at: now + delay, fn }); return token },
    clearTimeout(key) { timers.delete(key) },
    async fetch(url, init) {
      assert.match(url, /^\/dsh-input-prediction\/(hello|settings|predict|suggest)$/)
      assert.equal(init.mode, 'same-origin')
      assert.equal(init.referrerPolicy, 'no-referrer')
      const kind = url.split('/').at(-1)
      const call = { kind, signal: init.signal, body: init.body && JSON.parse(init.body) }
      calls.push(call)
      return kind === 'hello' ? handlers.hello() : handlers[kind](call)
    },
  })
  env.plugin.apply({ get: key => services[key], effect: fn => { env.dispose = fn() } })
  slots.get('conversation.input.dock')({ sessionId: id, inputActions: actions })
  t.after(() => env.dispose())

  function draft(value) {
    state.patch({ draft: value, draftRev: state.getSnapshot().draftRev + 1 })
  }
  function key(key = 'Tab', extra = {}) {
    const event = {
      key, target: editor, defaultPrevented: false, stopped: false,
      preventDefault() { this.defaultPrevented = true },
      stopImmediatePropagation() { this.stopped = true },
      ...extra,
    }
    seat.emit('keydown', event)
    return event.defaultPrevented && event.stopped
  }
  function settings() { return slots.get('plugins.bundle.config')() }
  function button(label, tree = settings()) {
    if (tree?.type === 'button' && (tree.props?.['aria-label'] === label || tree.children.includes(label))) return tree
    for (const child of tree?.children ?? []) {
      const found = button(label, child)
      if (found) return found
    }
  }
  return Object.assign(env, {
    id, draft, key, editor, seat, document, bindingReady: binding, session, state, current, directory, status,
    slots, slotsChanged, preference, actions, handlers, timers, settings, button, advance, calls,
    ghost: () => attributes.get('data-input-prediction-ghost'),
    requests: kind => calls.filter(call => call.kind === kind),
  })
}

test('waits for nested /hello preferences, retries binding and applies successful settings only', async t => {
  const handshake = Promise.withResolvers()
  const f = mount(t, { delayBinding: true, handlers: { hello: () => handshake.promise } })
  await f.advance(500)
  f.binding = f.bindingReady
  await f.advance(2000)
  assert.deepEqual(f.calls.map(row => row.kind), ['hello'])
  handshake.resolve(hello({ completionEnabled: false }))
  await f.advance(1000)
  const toggle = () => f.button('输入框灰字补全').props
  assert.equal(toggle()['aria-checked'], false)
  f.handlers.settings = () => new Response(null, { status: 500 })
  await toggle().onClick()
  await f.advance(1000)
  assert.equal(toggle()['aria-checked'], false)
  assert.equal(f.requests('predict').length, 0)
  f.handlers.settings = () => hello()
  await toggle().onClick()
  await f.advance(321)
  assert.equal(f.ghost(), '结果')
  f.handlers.settings = () => hello({ completionEnabled: false })
  await toggle().onClick()
  assert.equal(f.ghost(), undefined)
  assert.equal(f.key(), false)
})

test('one request per slow draft, UTF-8 split across frames, accepted once through the guarded edit', async t => {
  let stream
  const f = mount(t, {
    draft: '前一行\nhello',
    handlers: { predict: () => new Response(new ReadableStream({ start(controller) { stream = controller } })) },
  })
  await f.advance(319)
  assert.equal(f.requests('predict').length, 0)
  await f.advance(1)
  for (let i = 0; i < 5; i++) {
    f.document.emit('selectionchange')
    f.state.patch({})
    await f.advance(1_000)
  }
  assert.equal(f.requests('predict').length, 1)
  const call = f.requests('predict')[0]
  assert.deepEqual(call.body, { sessionId: f.id, draft: '前一行\nhello' })
  assert.equal(call.signal.aborted, false)
  const frames = Buffer.from('{"type":"delta","suggestion":" 世界"}\n{"type":"done","suggestion":" 世界!"}')
  const split = frames.indexOf('世') + 1
  stream.enqueue(frames.subarray(0, split))
  await f.advance()
  assert.equal(f.ghost(), undefined)
  stream.enqueue(frames.subarray(split))
  await f.advance()
  assert.equal(f.ghost(), ' 世界')
  stream.close()
  await f.advance()
  assert.equal(f.ghost(), ' 世界!')
  for (const props of [{ shiftKey: true }, { altKey: true }, { repeat: true }, { isComposing: true }, { keyCode: 229 }]) {
    assert.equal(f.key('Tab', props), false)
  }
  assert.equal(f.key(), true)
  assert.equal(f.ghost(), undefined)
  assert.deepEqual(f.inserted, [' 世界!'])
  assert.equal(f.state.getSnapshot().draft, '前一行\nhello 世界!')
  assert.equal(f.persisted, 1)
  assert.equal(f.key(), false)
  assert.deepEqual(f.submitted, [])
})

test('late Lexical selection, IME, menu, Escape and a refused Tab cannot mutate the draft', async t => {
  const f = mount(t)
  await f.advance(321)
  assert.equal(f.ghost(), '结果')
  f.suffix = ' '
  f.offset = 1
  f.document.emit('selectionchange')
  assert.equal(f.ghost(), undefined)
  f.suffix = ''
  f.document.emit('selectionchange')
  f.offset = null // Lexical caught up after selectionchange capture.
  await f.advance()
  assert.equal(f.ghost(), '结果')
  f.menu = true
  assert.equal(f.key(), false)
  f.mutate()
  assert.equal(f.ghost(), undefined)
  f.menu = false
  f.mutate()
  f.seat.emit('compositionstart')
  assert.equal(f.ghost(), undefined)
  f.draft('新输入')
  await f.advance(2_000)
  assert.equal(f.requests('predict').length, 1)
  f.seat.emit('compositionend')
  await f.advance(321)
  assert.equal(f.ghost(), '结果')
  f.refuse = true
  assert.equal(f.key(), false)
  assert.equal(f.state.getSnapshot().draft, '新输入')
  assert.deepEqual(f.inserted, [])
  f.state.patch({})
  assert.equal(f.key('Escape'), true)
  f.document.emit('selectionchange')
  await f.advance(1_000)
  assert.equal(f.ghost(), undefined)
  assert.equal(f.requests('predict').length, 2)
})

test('skips whitespace, long drafts, slash commands, references, attachments and locked inputs', async t => {
  const f = mount(t, { draft: ' \n ' })
  await f.advance(900)
  f.draft(' \t/model')
  await f.advance(900)
  f.draft('文'.repeat(4001))
  await f.advance(900)
  f.state.patch({ occurrences: [{}] })
  f.draft('引用')
  await f.advance(900)
  f.state.patch({ occurrences: [], attachmentIds: ['file'] })
  await f.advance(900)
  f.state.patch({ attachmentIds: [], phase: 'claimed' })
  await f.advance(900)
  assert.deepEqual(f.calls.map(row => row.kind), ['hello'])
  f.state.patch({ phase: 'plain' })
  await f.advance(321)
  assert.equal(f.ghost(), '结果')
})

test('native wrapping clips only at grapheme boundaries and accepts exactly the visible portion', async t => {
  const f = mount(t, { handlers: { predict: () => done('好👩🏽‍💻标记') } })
  await f.advance(321)
  assert.equal(f.ghost(), '好👩🏽‍💻标记')
  f.fit = 4
  f.width = 160
  f.resize()
  await f.advance(16)
  assert.equal(f.ghost(), '好')
  f.resize() // Height-only observer notification must not schedule a cycle.
  assert.equal(f.timers.size, 0)
  f.width = 800
  f.fit = 20
  f.resize()
  await f.advance(16)
  assert.equal(f.ghost(), '好👩🏽‍💻标记')
  f.width = 170
  f.fit = 4
  f.resize()
  // A Tab before the next frame must not insert the stale, longer hint.
  assert.equal(f.key(), true)
  assert.deepEqual(f.inserted, ['好'])
  assert.equal(f.resize, undefined)
  assert.equal(f.requests('predict').length, 1)
})

test('cancellation and stale results cannot follow a model, draft or Session change', async t => {
  const first = Promise.withResolvers()
  const second = Promise.withResolvers()
  const f = mount(t, { handlers: { predict: () => first.promise } })
  await f.advance(321)
  f.handlers.predict = () => second.promise
  f.directory.patch({ current: { provider: 'other', model: 'other' } })
  await f.advance(700)
  assert.equal(f.requests('predict')[0].signal.aborted, true)
  second.resolve(done('新模型'))
  await f.advance()
  first.resolve(done('旧模型'))
  await f.advance()
  assert.equal(f.ghost(), '新模型')
  f.current.patch({ key: 'session-b' })
  assert.equal(f.ghost(), undefined)
  assert.equal(f.key(), false)
  f.current.patch({ key: f.id })
  f.handlers.predict = () => done('新消息')
  f.draft('现在')
  await f.advance(700)
  assert.equal(f.ghost(), '新消息')
  f.binding = { ...f.binding }
  assert.equal(f.key(), false)
  f.mutate()
  assert.equal(f.ghost(), undefined)
})

test('a failed stream retracts the preview, observes the cooldown and never sends telemetry', async t => {
  let stream
  const f = mount(t, {
    handlers: { predict: () => new Response(new ReadableStream({ start(controller) { stream = controller } })) },
  })
  await f.advance(321)
  stream.enqueue(Buffer.from('{"type":"delta","suggestion":"预览"}\n'))
  await f.advance()
  assert.equal(f.ghost(), '预览')
  stream.enqueue(Buffer.from('{"type":"error","error":"offline"}\n'))
  await f.advance()
  assert.equal(f.ghost(), undefined)
  f.document.activeElement = null
  f.seat.emit('focusout')
  await f.advance(10_000)
  f.document.activeElement = f.editor
  f.seat.emit('focusin')
  await f.advance(1_000)
  assert.equal(f.requests('predict').length, 1)
  f.document.activeElement = null
  f.seat.emit('focusout')
  await f.advance(5_000)
  f.handlers.predict = () => done('重试')
  f.document.activeElement = f.editor
  f.seat.emit('focusin')
  await f.advance(321)
  assert.equal(f.ghost(), '重试')
  assert.deepEqual(f.calls.map(row => row.kind), ['hello', 'predict', 'predict'])
})

test('suggestions wait for the completed turn, survive a draft round trip and send only the clicked text', async t => {
  const f = mount(t, {
    draft: '', blank: true,
    handlers: { suggest: () => choices(' /model', '试试\n第二行', '继续', '继续', '测试 a/b') },
  })
  await f.advance(1_000)
  f.session.patch({ blank: false, running: true })
  f.status.set(new Map([[f.id, { running: true }]]))
  f.session.patch({ running: false })
  await f.advance(1_000)
  assert.equal(f.requests('suggest').length, 0)
  f.status.set(new Map())
  await f.advance(321)
  const old = f.present
  assert.deepEqual([...old.items], ['继续', '测试 a/b'])
  old.choose(' /model')
  f.draft('本人的草稿')
  old.choose('继续')
  assert.equal(f.present, null)
  assert.deepEqual(f.submitted, [])
  f.draft('')
  assert.equal(f.requests('suggest').length, 1)
  old.choose('继续')
  assert.deepEqual(f.submitted, [])
  const fresh = f.present
  fresh.choose('测试 a/b')
  fresh.choose('继续')
  assert.deepEqual(f.inserted, ['测试 a/b'])
  assert.deepEqual(f.submitted, ['测试 a/b'])
})

test('waiting suggestions cannot reappear after a new turn or manual dismissal', async t => {
  const old = Promise.withResolvers()
  const f = mount(t, { draft: '', handlers: { suggest: () => old.promise } })
  await f.advance(321)
  for (let i = 0; i < 10; i++) {
    f.mutate()
    await f.advance(1_000)
  }
  assert.equal(f.requests('suggest').length, 1)
  f.handlers.suggest = () => choices('新一轮')
  f.session.patch({ running: true })
  assert.equal(f.requests('suggest')[0].signal.aborted, true)
  f.session.patch({ running: false })
  await f.advance(321)
  old.resolve(choices('上轮结果'))
  await f.advance()
  assert.deepEqual([...f.present.items], ['新一轮'])
  f.present.dismiss()
  f.state.patch({})
  await f.advance(5_000)
  assert.equal(f.requests('suggest').length, 2)
  assert.equal(f.present, null)
})

test('no candidate auto-send when projection stalls, attachments appear, the draft changes or navigation begins', async t => {
  for (const conflict of [
    f => { f.deferred = true },
    f => { f.onInsert = () => f.state.patch({ attachmentIds: ['file'] }) },
    f => { f.onInsert = () => f.draft('本人刚输入的内容') },
    f => { f.onInsert = () => f.current.patch({ key: 'other' }) },
    f => { f.onInsert = () => f.session.patch({ running: true }) },
  ]) {
    const f = mount(t, { draft: '' })
    await f.advance(321)
    conflict(f)
    f.present.choose('继续')
    await f.advance(2_000)
    assert.deepEqual(f.submitted, [])
  }
})

test('Codex preference, model and slot changes transfer ownership of empty-draft suggestions', async t => {
  const f = mount(t, { draft: '', provider: 'openai-codex', codex: 'on' })
  await f.advance(1_000)
  assert.equal(f.requests('suggest').length, 0)
  f.preference.patch({ status: 'loading', composerPredictions: 'off' })
  await f.advance(1_000)
  assert.equal(f.requests('suggest').length, 0)
  f.preference.patch({ status: 'ready' })
  await f.advance(321)
  assert.deepEqual([...f.present.items], ['继续'])
  f.preference.patch({ composerPredictions: 'on' })
  await f.advance()
  assert.equal(f.present, null)
  f.directory.patch({ current: { provider: 'other', model: 'gpt-test' } })
  await f.advance(321)
  assert.equal(f.requests('suggest').length, 2)
  f.directory.patch({ current: { provider: 'openai-codex', model: 'gpt-test' } })
  assert.equal(f.present, null)
  f.codex = false
  f.slotsChanged.set(null)
  await f.advance(321)
  assert.equal(f.requests('suggest').length, 3)
  assert.equal(f.preference.size, 0)
})

test('a settled model switch waits for the projected provider before restarting suggestions', async t => {
  const late = Promise.withResolvers()
  const f = mount(t, { draft: '', codex: 'on', handlers: { suggest: () => late.promise } })
  await f.advance(321)
  const target = { provider: 'openai-codex', model: 'gpt-test' }
  f.directory.patch({ status: 'selecting', pending: target })
  assert.equal(f.requests('suggest')[0].signal.aborted, true)
  f.directory.patch({ status: 'ready', pending: null })
  f.directory.patch({ status: 'loading' })
  f.directory.patch({ status: 'ready' })
  late.resolve(choices('旧建议'))
  await f.advance(5_000)
  assert.equal(f.requests('suggest').length, 1)
  assert.equal(f.present, null)
  f.directory.patch({ current: target })
  await f.advance(1_000)
  assert.equal(f.requests('suggest').length, 1)
  f.handlers.suggest = () => choices('新建议')
  f.preference.patch({ composerPredictions: 'off' })
  await f.advance(321)
  assert.deepEqual([...f.present.items], ['新建议'])
  f.preference.patch({ composerPredictions: 'on' })
  await f.advance()
  assert.equal(f.present, null)
})

test('a newer model selection supersedes earlier projections without resuming the old draft request', async t => {
  const f = mount(t)
  const first = { provider: 'test', model: 'second' }
  const last = { provider: 'test', model: 'third' }
  for (const pending of [first, last]) {
    f.directory.patch({ status: 'selecting', pending })
    f.directory.patch({ status: 'ready', pending: null })
    await f.advance(1_000)
  }
  f.directory.patch({ current: first })
  f.draft('继续输入')
  await f.advance(1_000)
  assert.equal(f.requests('predict').length, 0)
  f.directory.patch({ current: { ...last, reasoningEffort: 'medium' } })
  await f.advance(321)
  assert.equal(f.requests('predict').length, 1)
  assert.equal(f.ghost(), '结果')
})

test('reselecting the original provider ignores a late intermediate route and keeps the final route usable', async t => {
  for (const delayed of [true, false]) {
    const f = mount(t, { draft: '', provider: 'openai-codex', codex: 'on' })
    const original = f.directory.getSnapshot().current
    const other = { ...original, provider: 'other' }
    for (const pending of [other, original]) {
      f.directory.patch({ status: 'selecting', pending })
      f.directory.patch({ status: 'ready', pending: null })
    }
    // /model can reselect the visible model while both projections are still in flight.
    if (delayed) {
      f.directory.patch({ current: other })
      await f.advance(2_000)
      assert.equal(f.requests('suggest').length, 0)
      f.directory.patch({ current: original })
    }
    f.draft('继续')
    await f.advance(321)
    assert.equal(f.ghost(), '结果')
    f.draft('')
    f.directory.patch({ status: 'selecting', pending: other })
    f.directory.patch({ status: 'ready', pending: null, current: other })
    await f.advance(321)
    assert.equal(f.requests('suggest').length, 1)
  }
})

test('failed, reset and superseded selections and changes to effort alone do not block later input', async t => {
  for (const outcome of ['error', 'idle', 'reset', 'remote', 'repeat', 'effort']) {
    const f = mount(t)
    const current = f.directory.getSnapshot().current
    const pending = outcome === 'effort' ? { ...current, reasoningEffort: 'high' }
      : outcome === 'repeat' ? current : { provider: 'other', model: 'gpt-test' }
    f.directory.patch({ status: 'selecting', pending })
    if (outcome === 'reset') f.directory.patch({ status: 'loading', pending: null, current: null })
    if (outcome === 'error' || outcome === 'idle') f.directory.patch({ status: outcome, pending: null })
    f.directory.patch({ status: 'ready', pending: null, current: outcome === 'remote'
      ? { provider: 'third', model: 'new' } : current })
    await f.advance(321)
    assert.equal(f.ghost(), '结果', outcome)
    f.directory.patch({ status: 'selecting', pending })
    f.directory.patch({ current: pending })
    await f.advance(1_000)
    assert.equal(f.ghost(), undefined, outcome)
    f.directory.patch({ status: 'ready', pending: null })
    await f.advance(1_000)
    assert.equal(f.ghost(), '结果', outcome)
  }
})

test('Codex Tab and button acceptance do not trigger another request until a user edit', async t => {
  for (const action of ['Tab', 'click']) {
    const f = mount(t, { draft: '', provider: 'openai-codex', codex: 'on' })
    f.native = true
    await f.advance(1_000)
    if (action === 'Tab') assert.equal(f.key(), false)
    else f.seat.emit('click', { target: { closest: () => true } })
    await Promise.resolve() // Browser microtask checkpoint before the native bubbling handler.
    f.draft('订阅填入')
    f.native = false
    f.mutate()
    await f.advance(2_000)
    assert.deepEqual(f.calls.map(row => row.kind), ['hello'])
    assert.deepEqual(f.submitted, [])
    f.draft('订阅填入，我还想')
    await f.advance(321)
    assert.equal(f.ghost(), '结果')
    assert.equal(f.requests('predict').length, 1)
  }
})

test('unload cancels work, drops subscriptions, restores composer state and rejects a late result', async t => {
  const pending = Promise.withResolvers()
  const f = mount(t, { codex: 'on', handlers: { predict: () => pending.promise } })
  await f.advance(321)
  f.dispose()
  pending.resolve(done('太晚了'))
  await f.advance(1_000)
  assert.equal(f.requests('predict')[0].signal.aborted, true)
  for (const source of [f.document, f.seat, f.session, f.state, f.current, f.directory, f.status,
    f.preference, f.slotsChanged, f.slots, f.timers]) assert.equal(source.size, 0)
  assert.equal(f.ghost(), undefined)
  assert.equal(f.mutate, undefined)
})

test('backgrounding a tab does not reissue requests, revive a dismissal or miss a new turn', async t => {
  const pending = Promise.withResolvers()
  const f = mount(t, { handlers: { predict: () => pending.promise } })
  function visibility(state) {
    f.document.visibilityState = state
    f.document.emit('visibilitychange')
  }
  await f.advance(321)
  visibility('hidden')
  pending.resolve(done('延迟到达'))
  await f.advance()
  assert.equal(f.ghost(), undefined)
  visibility('visible')
  assert.equal(f.ghost(), '延迟到达')
  visibility('hidden')
  visibility('visible')
  await f.advance(900)
  assert.equal(f.requests('predict').length, 1)
  const candidates = Promise.withResolvers()
  f.handlers.suggest = () => candidates.promise
  f.draft('')
  await f.advance(321)
  visibility('hidden')
  candidates.resolve(choices('已有建议'))
  await f.advance()
  assert.equal(f.present, null)
  visibility('visible')
  assert.deepEqual([...f.present.items], ['已有建议'])
  f.present.dismiss()
  visibility('hidden')
  visibility('visible')
  await f.advance(900)
  assert.equal(f.present, null)
  assert.equal(f.requests('suggest').length, 1)
  visibility('hidden')
  f.session.patch({ running: true })
  f.session.patch({ running: false })
  await f.advance(900)
  assert.equal(f.requests('suggest').length, 1)
  f.handlers.suggest = () => choices('新一轮')
  visibility('visible')
  await f.advance(321)
  assert.equal(f.requests('suggest').length, 2)
  assert.deepEqual([...f.present.items], ['新一轮'])
})
