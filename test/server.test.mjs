import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import plugin from '../lib/index.js'

const base = '/dsh-input-prediction/'
const sessionId = 'synthetic-session'
const predict = { sessionId, draft: '你好' }
const user = (text) => ({ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] })
const assistant = (text) => ({ role: 'assistant', source: { kind: 'model' }, content: [{ type: 'text', text }] })
const delta = (text) => ({ type: 'text-delta', text })
const finish = (kind, code, message) => ({ type: 'finish', reason: { kind, failure: { code, message } } })
const selection = { provider: 'local-test', model: 'offline' }
const followups = '检查一下\n请继续\n补个用例'
const secret = 'sk-' + 'synthetic'.repeat(3)

async function* sample(options) {
  yield delta(options.system.includes('一行一条') ? followups : '世界')
  yield finish('stop')
}

/** 真实 Node HTTP 收发。仅替换 Cordis 服务、已准入的 Peer 和模型，不启动 DSH 或访问任何用户数据。 */
async function fixture(t, config = {}) {
  const root = mkdtempSync(join(tmpdir(), 'input-prediction-test-'))
  const routes = new Map()
  const disposers = []
  const owner = new AbortController()
  const expired = AbortSignal.abort()
  const calls = []
  const prepared = []
  const settingsFile = join(root, 'settings.json')
  const debugLog = join(root, 'diagnostics.log')
  const state = {
    supplies: [user('帮我看一下'), assistant('检查好了')],
    stream: sample,
    model: {},
    current: undefined,
    default: selection,
    running: false,
    historyReads: 0,
  }
  const services = {
    agents: {
      get: () => ({
        status: state.running ? 'running' : 'idle',
        model: { current: () => state.current },
      }),
    },
    agentDefaultModel: { currentSelection: () => state.default },
    sessions: {
      get: () => ({
        deriveMessages() {
          state.historyReads++
          return state.supplies
        },
      }),
    },
    llm: {
      async prepareCall(config, signal, configure) {
        const { provider, model, ...controls } = config
        const chosen = configure(Object.freeze(controls), state.model)
        const resolved = { provider, model, ...chosen }
        const fallback = state.model.reasoning?.defaultEffort
        if (fallback) resolved.reasoningEffort ??= fallback
        prepared.push({ config, chosen, resolved, signal })
        return {
          config: resolved,
          stream(options) {
            calls.push(options)
            return state.stream(options)
          },
        }
      },
    },
  }
  const ctx = {
    get: (name) => services[name],
    inject(keys, apply) {
      assert.deepEqual(keys, ['webServer'])
      apply(ctx)
    },
    effect(register) {
      const dispose = register()
      disposers.push(dispose)
      return dispose
    },
    webServer: {
      register(route) {
        assert.equal(route.kind, 'exact')
        assert.equal(route.auth, 'required')
        assert.equal(routes.has(route.path), false)
        routes.set(route.path, route)
        return () => routes.delete(route.path)
      },
    },
  }
  const dispose = () => { for (const release of disposers.splice(0).reverse()) release() }
  const start = () => plugin.apply(ctx, { settingsFile, debugLog, ...config })
  const server = createServer(async (req, res) => {
    const route = routes.get(req.url)
    if (!route) {
      res.writeHead(404)
      res.end('{}')
      return
    }
    const role = req.headers['x-fixture-peer'] ?? 'owner'
    const peer = role === 'missing' ? undefined : {
      id: req.headers['x-fixture-device'] ?? 'first',
      principal: { kind: role === 'guest' ? 'guest' : 'owner' },
      signal: role === 'expired' ? expired : owner.signal,
    }
    await route.handler(req, res, peer)
  })
  t.after(async () => {
    dispose()
    server.closeAllConnections()
    await new Promise((resolve) => server.close(resolve))
    rmSync(root, { recursive: true, force: true })
  })
  start()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}${base}`
  async function request(name, body, options = {}) {
    const response = await fetch(url + name, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', ...options.headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
      signal: options.signal ?? AbortSignal.timeout(6000),
    })
    const raw = await response.text()
    const frames = response.headers.get('content-type')?.startsWith('application/x-ndjson')
      ? raw.trimEnd().split('\n').map((line) => JSON.parse(line)) : []
    return {
      status: response.status, headers: response.headers, raw, frames,
      data: frames.at(-1) ?? JSON.parse(raw),
    }
  }
  return { root, settingsFile, debugLog, routes, state, services, calls, prepared, owner, start, dispose, request }
}

test('仅注册四个 owner 路由，拒绝缺失、非 owner 和过期的 Peer', async (t) => {
  const f = await fixture(t)
  assert.deepEqual([...f.routes.keys()].sort(), ['hello', 'predict', 'settings', 'suggest'].map((name) => base + name))
  for (const role of ['missing', 'guest', 'expired']) {
    for (const name of ['hello', 'predict', 'settings', 'suggest']) {
      const response = await f.request(name, name === 'hello' ? undefined : predict, { headers: { 'x-fixture-peer': role } })
      assert.equal(response.status, 403)
    }
  }
  assert.equal(f.state.historyReads, 0)
  assert.equal(f.prepared.length, 0)
  assert.equal((await f.request('transcript')).status, 404)
  assert.equal((await f.request('telemetry', {})).status, 404)
  f.dispose()
  assert.equal(f.routes.size, 0)
})

test('方法、JSON 类型、体积和会话标识均在模型调用前验证', async (t) => {
  const { request, calls } = await fixture(t)
  const response = await request('predict')
  assert.equal(response.status, 405)
  assert.equal(response.headers.get('allow'), 'POST')
  assert.equal((await request('hello', {})).status, 405)
  assert.equal((await request('predict', predict, { headers: { 'content-type': 'text/application/json' } })).status, 415)
  for (const body of ['{bad', '[]', 'null', '""', {}, { sessionId: '  ' }, { sessionId: '../foo' }]) {
    assert.equal((await request('suggest', body)).status, 400)
  }
  assert.equal((await request('predict', { sessionId, draft: 'x'.repeat(65536) })).status, 413)
  assert.equal(calls.length, 0)
})

test('hello 读取嵌套偏好，设置先整体验证再提交，重新装载保留有效文件', async (t) => {
  const f = await fixture(t, { chipCount: 1 })
  const initial = { completionEnabled: true, chipsEnabled: true, chipCount: 1 }
  const hello = await f.request('hello')
  assert.equal(hello.headers.get('cache-control'), 'no-store')
  assert.deepEqual(hello.data.settings, initial)
  assert.deepEqual(hello.data.route, selection)
  const next = { completionEnabled: false, chipsEnabled: true, chipCount: 2 }
  const saved = await f.request('settings', { settings: next })
  assert.deepEqual(saved.data.settings, next)
  assert.equal(saved.raw.includes(f.root), false)
  if (process.platform !== 'win32') assert.equal(statSync(f.settingsFile).mode & 0o777, 0o600)
  for (const patch of [{ chipsEnabled: false, chipCount: '3' }, { chipCount: 4 }, { chipCount: 2.1 }, { provider: 'other' }, {}]) {
    assert.equal((await f.request('settings', patch)).status, 400)
  }
  assert.deepEqual((await f.request('settings')).data.settings, next)
  assert.deepEqual(JSON.parse(readFileSync(f.settingsFile, 'utf8')), { version: 1, ...next })
  f.dispose()
  f.start()
  assert.deepEqual((await f.request('hello')).data.settings, next)
  assert.deepEqual((await f.request('settings')).data.deployDefaults, { ...initial, enabled: true })
  assert.equal((await f.request('predict', predict)).data.enabled, false)
  assert.equal(f.calls.length, 0)
  writeFileSync(f.settingsFile, '{')
  f.dispose()
  f.start()
  assert.deepEqual((await f.request('hello')).data.settings, initial)
})

test('原子替换失败保留内存偏好并删除本次临时文件，错误不暴露路径', async (t) => {
  const f = await fixture(t)
  mkdirSync(f.settingsFile)
  const response = await f.request('settings', { chipsEnabled: false })
  assert.equal(response.status, 500)
  assert.equal(response.raw.includes(f.root), false)
  assert.equal((await f.request('hello')).data.settings.chipsEnabled, true)
  assert.equal(readdirSync(f.root).some((file) => file.endsWith('.tmp')), false)
})

test('无推理能力时省略 effort 与 stop，使用 DSH 0.4 标准内容块并流式返回', async (t) => {
  const f = await fixture(t)
  let overread = false
  f.state.stream = async function* () {
    yield { type: 'reasoning-delta', text: 'hidden' }
    yield delta('世')
    yield delta('界\n不要第二行')
    overread = true
  }
  const response = await f.request('predict', predict)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control'), /no-transform/)
  assert.deepEqual(response.frames.map(({ type, suggestion }) => [type, suggestion]),
    [['delta', '世'], ['delta', '世界'], ['done', '世界']])
  assert.equal(overread, false)
  assert.equal(f.prepared.length, 1)
  assert.equal(f.calls.length, 1)
  const options = f.calls[0]
  assert.equal(options.signal, f.prepared[0].signal)
  assert.equal(options.purpose, 'input-prediction')
  assert.equal(Object.hasOwn(options, 'sessionId'), false)
  assert.equal(Object.hasOwn(options, 'reasoningEffort'), false)
  assert.equal(Object.hasOwn(options, 'stop'), false)
  assert.equal(options.maxTokens, 160)
  assert.equal(options.messages[0].content[0].type, 'text')
  assert.match(options.messages[0].content[0].text, /用户：你好$/)
  assert.equal(response.raw.includes(predict.draft), false)
})

test('会话当前模型优先于默认模型，按同一次 prepareCall 的能力选择实际推理等级', async (t) => {
  const f = await fixture(t)
  f.state.model = { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'high' } }
  f.state.current = { provider: 'other-local', model: 'alt', reasoningEffort: 'high' }
  await f.request('predict', predict)
  await f.request('suggest', { sessionId })
  assert.equal(f.calls.length, 2)
  for (const call of f.calls) {
    assert.equal(call.provider, 'other-local')
    assert.equal(call.model, 'alt')
    assert.equal(call.reasoningEffort, 'low')
    assert.equal(Object.hasOwn(call, 'stop'), false)
    assert.equal(call.purpose, 'input-prediction')
    assert.equal(Object.hasOwn(call, 'sessionId'), false)
  }
  f.state.current = undefined
  f.state.model.reasoning.efforts.unshift({ id: 'off' })
  await f.request('predict', predict)
  assert.equal(f.calls[2].model, selection.model)
  assert.equal(f.calls[2].reasoningEffort, 'off')
  assert.equal(f.prepared.length, 3)
})

test('显式指定路由及推理等级，空字符串交给提供方，不向未配置的模型回退', async (t) => {
  const model = { reasoning: { efforts: [{ id: 'minimal' }, { id: 'medium' }], defaultEffort: 'medium' } }
  const fixed = await fixture(t, { provider: 'fixed', model: 'fixed-model', reasoningEffort: 'medium' })
  fixed.state.current = selection
  fixed.state.model = model
  await fixed.request('predict', predict)
  assert.equal(fixed.calls[0].provider, 'fixed')
  assert.equal(fixed.calls[0].model, 'fixed-model')
  assert.equal(fixed.calls[0].reasoningEffort, 'medium')

  const automatic = await fixture(t, { reasoningEffort: '' })
  automatic.state.model = model
  await automatic.request('predict', predict)
  assert.equal(Object.hasOwn(automatic.prepared[0].chosen, 'reasoningEffort'), false)
  assert.equal(automatic.calls[0].reasoningEffort, 'medium')
  automatic.state.default = undefined
  assert.equal((await automatic.request('predict', predict)).data.type, 'error')
  assert.equal((await automatic.request('suggest', { sessionId })).status, 502)
  assert.equal(automatic.calls.length, 1)
})

test('只取人工输入和模型可见文本，忽略系统注入、工具、思考及含明显凭据的消息', async (t) => {
  const f = await fixture(t, { contextChars: 80 })
  const prior = user('保留开头' + '👩‍🔬'.repeat(54) + '保留结尾')
  const answer = assistant('可见的回复')
  answer.content.push({ type: 'reasoning', text: 'hidden-thought' }, { type: 'tool-call', text: 'hidden-command' })
  f.state.supplies = [
    prior, { ...user('hidden-system'), source: { kind: 'instructions' } },
    { ...assistant('hidden-tool'), role: 'tool' },
    user('hidden-secret ' + secret), assistant('Authorization: Bearer synthetic-header'), answer,
  ]
  await f.request('predict', predict)
  const text = f.calls[0].messages[0].content[0].text
  assert.match(text, /保留开头(?:👩‍🔬)+…(?:👩‍🔬)+保留结尾/)
  assert.match(text, /可见的回复/)
  assert.doesNotMatch(text, /hidden|synthetic|Bearer/)
  assert.equal(text.isWellFormed(), true)
  assert.equal(f.state.historyReads, 1)
})

test('冷会话只读匹配 ID 的表层，不退回原始日志', async (t) => {
  const f = await fixture(t)
  const events = [
    { type: 'user/message', data: user('冷会话输入') },
    { type: 'tool/result', data: { message: assistant('hidden-tool') } },
    { type: 'assistant/message', data: { message: assistant('冷会话回复') } },
  ]
  f.services.sessions = undefined
  let rawReads = 0
  f.services.sessionQuery = {
    readSurface: async (id) => ({ session: { id }, events }),
    readSession() { rawReads++ },
  }
  await f.request('suggest', { sessionId })
  const text = f.calls[0].messages[0].content[0].text
  assert.match(text, /冷会话输入/)
  assert.match(text, /冷会话回复/)
  assert.doesNotMatch(text, /hidden/)
  f.services.sessionQuery.readSurface = async () => ({ session: { id: 'unrelated' }, events })
  assert.equal((await f.request('predict', predict)).data.type, 'error')
  f.services.sessionQuery.readSurface = async () => { throw new Error('unavailable') }
  assert.equal((await f.request('suggest', { sessionId })).status, 502)
  assert.equal(rawReads, 0)
  assert.equal(f.calls.length, 1)
})

test('未创建活跃 Agent 时遵循会话 next 投影并及时释放读取，无效投影不会改投默认模型', async (t) => {
  const f = await fixture(t)
  const next = { provider: 'openai-codex', model: 'synthetic-gpt' }
  const sessionData = {}
  let closed = 0
  f.services.agents = undefined
  f.services.sessions = undefined
  f.services.sessionQuery = {
    readSurface: async () => ({ session: { id: sessionId }, events: [] }),
    observeSession: async (id, options) => ({
      header: { id }, data: sessionData, [Symbol.dispose]() { closed++ },
    }),
  }
  f.services.sessionProjections = {
    getProjections(data, keys) {
      assert.equal(data, sessionData)
      assert.deepEqual(keys, ['modelSelection'])
      return { values: { modelSelection: { next } } }
    },
  }
  await f.request('predict', predict)
  assert.equal(f.calls[0].provider, next.provider)
  assert.equal(f.calls[0].model, next.model)
  assert.equal(closed, 1)
  f.services.sessionProjections.getProjections = () => ({ error: new Error('unavailable') })
  assert.equal((await f.request('predict', predict)).data.type, 'error')
  assert.equal(f.calls.length, 1)
  assert.equal(closed, 2)
})

test('准备模型期间改选其他提供方时不分发过期草稿', async (t) => {
  const f = await fixture(t)
  const original = f.services.llm.prepareCall
  f.services.llm.prepareCall = async (...args) => {
    const prepared = await original(...args)
    f.state.current = { provider: 'new-local', model: 'new-model' }
    return prepared
  }
  const result = await f.request('predict', predict)
  assert.equal(result.data.suggestion, '')
  assert.equal(f.calls.length, 0)
})

test('关闭上下文时不读历史，仅用非空草稿完成补全', async (t) => {
  const f = await fixture(t, { contextMessages: 0 })
  assert.equal((await f.request('predict', predict)).data.suggestion, '世界')
  assert.deepEqual((await f.request('suggest', { sessionId })).data.items, [])
  assert.equal(f.state.historyReads, 0)
  assert.equal(f.calls.length, 1)
  assert.doesNotMatch(f.calls[0].messages[0].content[0].text, /帮我看一下|检查好了/)
})

test('空白、斜杠命令、超长和包含典型凭据的草稿不读取历史或调用模型', async (t) => {
  const f = await fixture(t)
  for (const draft of [
    '', ' \n', '  /model test', 'a'.repeat(4001), secret, 'Authorization: Bearer foo',
    '-----BEGIN OPENSSH PRIVATE KEY-----', 'api_key = "example012345"',
    'ghp_' + 'abcd'.repeat(6), 'github_pat_' + '12345'.repeat(5),
  ]) {
    const result = await f.request('predict', { sessionId, draft })
    assert.deepEqual(result.data, { type: 'done', suggestion: '' })
  }
  assert.equal(f.state.historyReads, 0)
  assert.equal(f.calls.length, 0)
  await f.request('predict', { sessionId, draft: '打开 task-description.md 和 disk-management' })
  assert.equal(f.calls.length, 1)
})

test('灰字保留英文词间空格，清除重复前缀，长度上限保持完整 emoji', async (t) => {
  const f = await fixture(t, { maxSuggestionChars: 8 })
  for (const [draft, raw, expected] of [
    ['Hello', ' world', ' world'],
    ['Hello ', ' world', 'world'],
    ['Hello', 'Hello world', ' world'],
    ['请检查', '检查依赖', '依赖'],
    ['你好', '1234567👩🏾‍💻尾巴', '1234567👩🏾‍💻'],
    ['你好', '1234567e\u0301尾巴', '1234567e\u0301'],
  ]) {
    f.state.stream = async function* () { yield delta(raw) }
    assert.equal((await f.request('predict', { sessionId, draft })).data.suggestion, expected)
  }
})

test('候选过滤斜杠、凭据和重复内容，保留 URL，本次条数不污染偏好', async (t) => {
  const f = await fixture(t)
  f.state.stream = async function* () {
    yield delta(`/clear\n1. “/model x”\n• ／clear\n${secret}\n1. 访问 https://example.test/docs/a\n访问 https://example.test/docs/a\n继续\n补测试`)
  }
  const result = await f.request('suggest', { sessionId, chipCount: 2 })
  assert.deepEqual(result.data.items, [{ text: '访问 https://example.test/docs/a' }, { text: '继续' }])
  assert.equal((await f.request('settings')).data.settings.chipCount, 3)
  assert.equal((await f.request('suggest', { sessionId })).data.items.length, 3)
})

test('没有有效的助手末条消息或回答尚未结束时不请求推荐，回答期间仍可补全', async (t) => {
  const f = await fixture(t)
  for (const messages of [[], [user('hello')], [assistant('old'), user('again')], [assistant('old'), assistant(secret)]]) {
    f.state.supplies = messages
    assert.deepEqual((await f.request('suggest', { sessionId })).data.items, [])
  }
  f.state.running = true
  f.state.supplies = [assistant('running')]
  assert.deepEqual((await f.request('suggest', { sessionId })).data.items, [])
  assert.equal(f.calls.length, 0)
  assert.equal((await f.request('predict', predict)).data.suggestion, '世界')
})

test('模型报错或空响应均会结算，日志与错误消息不会泄露请求和模型数据', async (t) => {
  const f = await fixture(t)
  f.state.stream = async function* () { yield finish('error', 'EMPTY_RESPONSE', 'hidden') }
  assert.equal((await f.request('predict', predict)).data.suggestion, '')
  assert.deepEqual((await f.request('suggest', { sessionId })).data.items, [])
  f.state.stream = async function* () {
    yield delta('partial')
    yield finish('error', 'PROVIDER_ERROR', 'hidden endpoint and token')
  }
  const prediction = await f.request('predict', predict)
  assert.equal(prediction.data.type, 'error')
  assert.equal(prediction.data.suggestion, '')
  const suggestions = await f.request('suggest', { sessionId })
  assert.equal(suggestions.status, 502)
  assert.doesNotMatch(prediction.raw + suggestions.raw, /hidden|token/)
  const log = readFileSync(f.debugLog, 'utf8')
  assert.doesNotMatch(log, /你好|synthetic-session|partial|hidden|endpoint|token|local-test/)
  for (const row of log.trim().split('\n')) {
    assert.deepEqual(Object.keys(JSON.parse(row)).sort(), ['elapsedMs', 'event', 'status', 't'])
  }
})

test('同一会话只取消前一条同类请求，断开请求体不会误杀正常生成', async (t) => {
  const f = await fixture(t)
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  t.after(gate.resolve)
  f.state.stream = async function* (options) {
    if (f.calls.length === 1) {
      started.resolve()
      await gate.promise
      yield delta('stale')
    } else yield* sample(options)
  }
  const first = f.request('predict', predict)
  await started.promise
  const other = await f.request('predict', predict, { headers: { 'x-fixture-device': 'second' } })
  assert.equal(other.data.suggestion, '世界')
  assert.equal((await f.request('suggest', { sessionId })).data.items.length, 3)
  assert.equal(f.calls[0].signal.aborted, false)
  assert.equal((await f.request('predict', { sessionId, draft: '下一句' })).data.suggestion, '世界')
  assert.equal(f.calls[0].signal.aborted, true)
  assert.deepEqual((await first).data, { type: 'done', suggestion: '', aborted: true })
  gate.resolve()
})

test('适配器不响应取消时，灰字与候选仍在截止时间内返回可解析结果', async (t) => {
  const f = await fixture(t, { requestTimeoutMs: 120 })
  const gate = Promise.withResolvers()
  t.after(gate.resolve)
  f.state.stream = async function* () { await gate.promise }
  const [completion, chips] = await Promise.all([f.request('predict', predict), f.request('suggest', { sessionId })])
  assert.equal(completion.data.type, 'error')
  assert.equal(completion.data.error, 'request timeout')
  assert.equal(chips.status, 504)
  assert.deepEqual(chips.data.items, [])
  assert.equal(f.calls.length, 2)
  assert.ok(f.calls.every((call) => call.signal.aborted))
})

test('关闭功能、撤销 Peer 或卸载插件时取消请求，禁止迟到结果', async (t) => {
  for (const action of ['disable', 'revoke', 'dispose']) {
    const f = await fixture(t)
    const started = Promise.withResolvers()
    const gate = Promise.withResolvers()
    t.after(gate.resolve)
    f.state.stream = async function* () {
      started.resolve()
      await gate.promise
      yield delta('stale')
    }
    const pending = f.request('suggest', { sessionId })
    await started.promise
    if (action === 'disable') await f.request('settings', { chipsEnabled: false })
    if (action === 'revoke') f.owner.abort()
    if (action === 'dispose') f.dispose()
    const result = await pending
    assert.equal(result.data.aborted, true)
    assert.deepEqual(result.data.items, [])
    assert.equal(f.calls[0].signal.aborted, true)
    gate.resolve()
  }
})

test('浏览器取消已发出的 HTTP 请求时，中止正在进行的提供方调用', async (t) => {
  const f = await fixture(t)
  const started = Promise.withResolvers()
  const gate = Promise.withResolvers()
  t.after(gate.resolve)
  f.state.stream = async function* () {
    started.resolve()
    await gate.promise
  }
  const controller = new AbortController()
  const pending = f.request('predict', predict, { signal: controller.signal })
  await started.promise
  const aborted = once(f.calls[0].signal, 'abort', { signal: AbortSignal.timeout(3000) })
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await aborted
  assert.equal(f.calls[0].signal.aborted, true)
})
