/** DSH 0.4 Web 输入预测宿主。只在已鉴权的 owner 路由上处理草稿和偏好。 */
import { randomUUID } from 'node:crypto'
import {
  appendFileSync, closeSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { acceptsDraft, generate, resolveRoute } from './prediction.js'

const BASE = '/dsh-input-prediction'
const BODY_LIMIT = 64 * 1024
const LOG_LIMIT = 1024 * 1024
const MAX_INFLIGHT = 12
const SETTINGS_ITEMS = [
  { key: 'completionEnabled', kind: 'boolean', label: '灰字补全', default: true },
  { key: 'chipsEnabled', kind: 'boolean', label: '回复后推荐', default: true },
  { key: 'chipCount', kind: 'number', label: '推荐条数', min: 1, max: 3, step: 1, default: 3 },
]

function bounded(value, min, max, fallback) {
  return Number.isFinite(value) ? Math.max(min, Math.min(max, value)) : fallback
}

function normalizeConfig(raw) {
  const config = raw ?? {}
  const text = (key, fallback = '') => typeof config[key] === 'string' ? config[key].trim() : fallback
  const integer = (key, min, max, fallback) => Math.round(bounded(config[key], min, max, fallback))
  return {
    enabled: config.enabled !== false,
    completionEnabled: config.completionEnabled !== false,
    chipsEnabled: config.chipsEnabled !== false,
    chipCount: integer('chipCount', 1, 3, 3),
    provider: text('provider'),
    model: text('model'),
    reasoningEffort: text('reasoningEffort', 'off'),
    stopAtNewline: config.stopAtNewline !== false,
    maxTokens: integer('maxTokens', 8, 512, 160),
    temperature: bounded(config.temperature, 0, 1.5, 0.3),
    chipsMaxTokens: integer('chipsMaxTokens', 64, 1024, 320),
    chipsTemperature: bounded(config.chipsTemperature, 0, 1.5, 0.7),
    contextMessages: integer('contextMessages', 0, 60, 16),
    contextChars: integer('contextChars', 80, 4000, 600),
    maxSuggestionChars: integer('maxSuggestionChars', 8, 400, 60),
    chipMaxChars: integer('chipMaxChars', 8, 120, 40),
    requestTimeoutMs: integer('requestTimeoutMs', 100, 120_000, 20_000),
    styleHint: text('styleHint'),
    settingsFile: text('settingsFile'),
    debugLog: text('debugLog'),
  }
}

/** 调试只记固定枚举和数字，不接受客户端遥测、会话标识、路径、模型原文或异常文本。 */
function log(cfg, event, status, started) {
  if (!cfg.debugLog) return
  try {
    if (statSync(cfg.debugLog, { throwIfNoEntry: false })?.size >= LOG_LIMIT) return
    const row = { t: new Date().toISOString(), event, status, elapsedMs: Date.now() - started }
    appendFileSync(cfg.debugLog, JSON.stringify(row) + '\n', { mode: 0o600 })
  } catch {
    // 诊断不能影响请求。
  }
}

function settingsPath(cfg) {
  const home = process.env.DSH_HOME?.trim() ? process.env.DSH_HOME : join(homedir(), '.dsh')
  return cfg.settingsFile || join(home, 'input-prediction.settings.json')
}

function validSetting(item, value) {
  return item.kind === 'boolean' ? typeof value === 'boolean'
    : Number.isInteger(value) && value >= item.min && value <= item.max
}

function readSettings(path, defaults) {
  const result = { ...defaults }
  try {
    const stored = JSON.parse(readFileSync(path, 'utf8'))
    for (const item of SETTINGS_ITEMS) {
      if (validSetting(item, stored?.[item.key])) result[item.key] = stored[item.key]
    }
  } catch {
    // 文件缺失或无法解析时沿用部署默认值。
  }
  return result
}

function writeSettings(path, settings) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${randomUUID()}.tmp`
  const file = openSync(tmp, 'wx', 0o600)
  try {
    try {
      writeFileSync(file, JSON.stringify({ version: 1, ...settings }, null, 2) + '\n')
    } finally {
      closeSync(file)
    }
    renameSync(tmp, path)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 保留原始失败。 */ }
    throw error
  }
}

class RequestError extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

async function readBody(req) {
  if (req.headers['content-type']?.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
    throw new RequestError(415, 'application/json required')
  }
  const chunks = []
  let size = 0
  // 超限后让调用端收到明确的 413，不能在写响应前销毁连接。
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length
    if (size > BODY_LIMIT) throw new RequestError(413, 'request body too large')
    chunks.push(chunk)
  }
  let data
  try {
    data = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new RequestError(400, 'invalid JSON')
  }
  if (!isObject(data)) throw new RequestError(400, 'JSON object required')
  return data
}

function sendJson(res, status, payload) {
  if (res.destroyed || res.writableEnded) return
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  })
  res.end(JSON.stringify(payload))
}

function sendFrame(res, payload) {
  if (res.destroyed || res.writableEnded) return
  if (!res.headersSent) {
    res.writeHead(200, {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      // 关闭 DSH gzip 和代理缓冲，让每条增量立即到达浏览器。
      'Cache-Control': 'no-store, no-transform',
      'X-Accel-Buffering': 'no',
      'X-Content-Type-Options': 'nosniff',
    })
  }
  res.write(JSON.stringify(payload) + '\n')
}

/** 即使适配器没有及时响应 signal，也要让请求在限时内结束。 */
async function runUntilAbort(signal, run) {
  signal.throwIfAborted()
  const aborted = Promise.withResolvers()
  const reject = () => aborted.reject(signal.reason)
  signal.addEventListener('abort', reject, { once: true })
  try {
    const result = await Promise.race([aborted.promise, run()])
    signal.throwIfAborted()
    return result
  } finally {
    signal.removeEventListener('abort', reject)
  }
}

function mount(ctx, cfg) {
  const path = settingsPath(cfg)
  const defaults = Object.fromEntries(SETTINGS_ITEMS.map(({ key }) => [key, cfg[key]]))
  let settings = readSettings(path, defaults)
  const lifetime = new AbortController()
  const requests = { predict: new Map(), suggest: new Map() }
  ctx.effect(() => () => lifetime.abort(), 'input-prediction: stop requests')

  function save(body) {
    const patch = Object.hasOwn(body, 'settings') ? body.settings : body
    if (!isObject(patch) || !Object.keys(patch).length) throw new RequestError(400, 'settings required')
    const next = { ...settings }
    for (const [key, value] of Object.entries(patch)) {
      const item = SETTINGS_ITEMS.find((item) => item.key === key)
      if (!item || !validSetting(item, value)) throw new RequestError(400, 'invalid setting')
      next[key] = value
    }

    // 验证整份补丁、落盘成功后才替换内存状态。失败不会“看似已保存”。
    writeSettings(path, next)
    if (!next.completionEnabled) for (const controller of requests.predict.values()) controller.abort()
    if (!next.chipsEnabled || next.chipCount !== settings.chipCount) {
      for (const controller of requests.suggest.values()) controller.abort()
    }
    settings = next
    return { ok: true, settings, changed: Object.keys(patch) }
  }

  async function servePrediction(kind, body, res, peer) {
    const { sessionId, draft } = body
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 256 || /[\x00-\x1f/\\]/.test(sessionId)) {
      throw new RequestError(400, 'invalid sessionId')
    }
    const chips = kind === 'suggest'
    if (!cfg.enabled || !(chips ? settings.chipsEnabled : settings.completionEnabled)) {
      return sendJson(res, 200, { ok: true, enabled: false, ...(chips ? { items: [] } : { suggestion: '' }) })
    }
    if (!chips && !acceptsDraft(draft)) {
      sendFrame(res, { type: 'done', suggestion: '' })
      res.end()
      return
    }

    const active = requests[kind]
    // 同一浏览器同会话只保留最新请求。不同设备以及灰字、候选两类互不取消。
    const key = `${peer.id}\0${sessionId}`
    if (active.size >= MAX_INFLIGHT && !active.has(key)) throw new RequestError(429, 'busy')
    active.get(key)?.abort()
    const controller = new AbortController()
    active.set(key, controller)
    const signal = AbortSignal.any([controller.signal, peer.signal, lifetime.signal])
    const started = Date.now()
    const timeout = new Error('timeout')
    const timer = setTimeout(() => controller.abort(timeout), cfg.requestTimeoutMs)
    // IncomingMessage 的 close 也会在正常请求体读完时触发。以响应关闭为准。
    const disconnect = () => { if (!res.writableEnded) controller.abort() }
    res.once('close', disconnect)
    const count = chips ? Math.round(bounded(body.chipCount, 1, 3, settings.chipCount)) : 0
    try {
      const result = await runUntilAbort(signal, () => generate({
        ctx, cfg, sessionId, draft, count, signal,
        onDelta(suggestion) {
          if (!signal.aborted) sendFrame(res, { type: 'delta', suggestion })
        },
      }))
      const elapsedMs = Date.now() - started
      if (chips) sendJson(res, 200, { ok: true, enabled: true, ...result, elapsedMs })
      else sendFrame(res, { type: 'done', ...result, elapsedMs })
      log(cfg, kind, 'ok', started)
    } catch {
      const timedOut = signal.reason === timeout
      const canceled = signal.aborted && !timedOut
      const error = timedOut ? 'request timeout' : 'prediction unavailable'
      if (chips) {
        if (canceled) sendJson(res, 200, { ok: true, items: [], aborted: true })
        else sendJson(res, timedOut ? 504 : 502, { ok: false, items: [], error })
      } else {
        sendFrame(res, canceled ? { type: 'done', suggestion: '', aborted: true }
          : { type: 'error', suggestion: '', error })
      }
      log(cfg, kind, timedOut ? 'timeout' : canceled ? 'canceled' : 'failed', started)
    } finally {
      clearTimeout(timer)
      res.off('close', disconnect)
      if (active.get(key) === controller) active.delete(key)
      if (!res.destroyed && !res.writableEnded) res.end()
    }
  }

  // Host/Origin、浏览器凭证和 Peer 的生命周期由 DSH 0.4 WebServer 维护。
  // 只有 owner 可以读会话、修改全局偏好或发起额外的模型调用。
  function route(name, methods, handle) {
    ctx.effect(() => ctx.webServer.register({
      kind: 'exact', path: `${BASE}/${name}`, auth: 'required',
      async handler(req, res, peer) {
        const started = Date.now()
        try {
          if (peer?.principal?.kind !== 'owner' || peer.signal?.aborted !== false || lifetime.signal.aborted) {
            throw new RequestError(403, 'owner required')
          }
          if (!methods.includes(req.method)) {
            res.setHeader('Allow', methods.join(', '))
            throw new RequestError(405, 'method not allowed')
          }
          const body = req.method === 'POST' ? await readBody(req) : undefined
          if (res.destroyed) return
          if (peer.signal.aborted || lifetime.signal.aborted) throw new RequestError(403, 'unavailable')
          await handle(body, res, peer)
        } catch (error) {
          req.resume()
          const status = error instanceof RequestError ? error.status : 500
          log(cfg, name, status, started)
          if (!res.headersSent) {
            sendJson(res, status, { ok: false, error: status === 500 ? 'request failed' : error.message })
          } else if (!res.writableEnded && !res.destroyed) res.end()
        }
      },
    }), `input-prediction: ${name}`)
  }

  route('hello', ['GET'], (_, res) => sendJson(res, 200, {
    ok: true, enabled: cfg.enabled, settings, settingsItems: SETTINGS_ITEMS,
    route: resolveRoute(ctx, cfg), maxSuggestionChars: cfg.maxSuggestionChars,
    contextMessages: cfg.contextMessages, contextChars: cfg.contextChars, chipMaxChars: cfg.chipMaxChars,
    predictUrl: `${BASE}/predict`, suggestUrl: `${BASE}/suggest`, settingsUrl: `${BASE}/settings`,
    services: {
      llm: typeof ctx.get('llm')?.prepareCall === 'function',
      sessionQuery: typeof ctx.get('sessionQuery')?.readSurface === 'function',
    },
  }))
  route('settings', ['GET', 'POST'], (body, res) => {
    sendJson(res, 200, body ? save(body) : {
      ok: true, settings, items: SETTINGS_ITEMS, route: resolveRoute(ctx, cfg),
      deployDefaults: { ...defaults, enabled: cfg.enabled },
    })
  })
  for (const kind of ['predict', 'suggest']) {
    route(kind, ['POST'], (body, res, peer) => servePrediction(kind, body, res, peer))
  }
}

export default {
  name: 'dsh-input-prediction',
  apply(root, rawConfig) {
    const cfg = normalizeConfig(rawConfig)
    root.inject(['webServer'], (ctx) => mount(ctx, cfg))
  },
}
