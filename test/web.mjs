import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'

const { chromium } = createRequire(import.meta.url)('playwright-core')
const root = path.dirname(import.meta.dirname)
const json = async file => JSON.parse(await readFile(file, 'utf8'))
const pkg = await json(path.join(root, 'package.json'))
const bin = await realpath(process.env.DSH_BIN || execFileSync('which', ['dsh'], { encoding: 'utf8' }).trim())
const dsh = await json(path.resolve(bin, '../../package.json'))
assert.equal(dsh.name, '@deepseek-ai/dsh')
assert.match(dsh.version, /^0\.4\./, 'Set DSH_BIN to DSH 0.4 lib/bin.js')
const llm = pathToFileURL(createRequire(bin).resolve('@deepseek-ai/dsh-llm')).href
const archive = process.env.DSH_TEST_ARCHIVE && path.resolve(process.env.DSH_TEST_ARCHIVE)
const previous = process.env.DSH_TEST_PREVIOUS_ARCHIVE && path.resolve(process.env.DSH_TEST_PREVIOUS_ARCHIVE)
const reinstall = process.env.DSH_TEST_REINSTALL === '1'
assert.ok(!(previous && reinstall), 'Choose either an upgrade or a same-version reinstall')
const screenshots = process.env.DSH_TEST_SCREENSHOTS
const temp = await mkdtemp(path.join(tmpdir(), 'ip-'))
const home = path.join(temp, 'home')
const workspace = path.join(temp, 'deepseek-harness', 'default-workspace')
const env = {
  HOME: home, USERPROFILE: home, PATH: process.env.PATH, LANG: 'zh_CN.UTF-8',
  DSH_HOME: path.join(home, '.dsh'), DSH_AGENTS_HOME: path.join(home, '.agents'),
  DSH_TELEMETRY_DISABLED: '1', PREDICTION_TEST_LLM: llm, PREDICTION_TEST_LOG: path.join(home, 'calls.jsonl'),
  APPDATA: path.join(home, 'roaming'), LOCALAPPDATA: path.join(home, 'local'),
  TEMP: temp, TMP: temp, TMPDIR: temp,
}
if (process.platform === 'win32') {
  for (const key of ['SystemRoot', 'SystemDrive', 'windir', 'ComSpec', 'PATHEXT', 'ProgramFiles', 'ProgramFiles(x86)']) {
    if (process.env[key]) env[key] = process.env[key]
  }
}
const profile = path.join(env.DSH_HOME, 'profiles/web')
const cli = (...args) => execFileSync(process.execPath, [bin, ...args], { env, cwd: workspace, timeout: 60000 })
const bundles = async () => (await json(path.join(profile, 'package.json'))).dsh.profile.bundles
const calls = async kind => (await readFile(env.PREDICTION_TEST_LOG, 'utf8')).split('\n').filter(Boolean)
  .map(line => JSON.parse(line)).filter(row => row.kind === kind)
let child, browser, page, previousVersion
const savedSettings = path.join(env.DSH_HOME, 'input-prediction.settings.json')
const initialCount = previous || reinstall ? 2 : 3
const add = source => cli('plugin', '--profile', 'web', 'add', '--offline', '--ignore-scripts', source)
const uninstall = () => cli('plugin', '--profile', 'web', 'remove', '--offline', '--ignore-scripts', pkg.name)
const errors = []
const requests = []
const endpoint = action => '/dsh-input-prediction/' + action
const shot = async name => {
  if (screenshots) await page.screenshot({ animations: 'disabled', path: path.join(screenshots, name + '.png') })
}

async function install() {
  await mkdir(workspace, { recursive: true })
  await mkdir(home)
  await writeFile(env.PREDICTION_TEST_LOG, '')
  cli('web', '--help')
  const source = archive ? 'file:' + archive : 'link:' + root
  const installed = path.join(profile, 'node_modules', pkg.name)
  const installedVersion = async () => {
    assert.deepEqual((await bundles()).filter(id => id === pkg.name), [pkg.name])
    const manifest = await json(path.join(installed, 'package.json'))
    assert.equal(manifest.name, pkg.name)
    return manifest.version
  }
  if (previous || reinstall) {
    add(previous ? 'file:' + previous : source)
    previousVersion = await installedVersion()
    if (reinstall) assert.equal(previousVersion, pkg.version)
    // Keep a non-default choice through the actual DSH CLI transition.
    await writeFile(savedSettings, JSON.stringify({ version: 1, chipCount: initialCount }))
    if (reinstall) {
      uninstall()
      assert.ok(!(await bundles()).includes(pkg.name))
    }
  }
  add(source)
  assert.equal(await installedVersion(), pkg.version)
  assert.equal((await realpath(installed)) === (await realpath(root)), !archive)
  if (previous || reinstall) assert.equal((await json(savedSettings)).chipCount, initialCount)
  const files = ['cordis.patch.yml']
  for (const dir of ['lib', 'locale']) files.push(...(await readdir(path.join(root, dir))).map(f => path.join(dir, f)))
  for (const file of files) {
    assert.deepEqual(await readFile(path.join(installed, file)), await readFile(path.join(root, file)), file)
  }
  console.log(`DSH ${dsh.version} / ${pkg.name} ${pkg.version} / ${archive ? 'file:' : 'link:'}`)
  await provisionModel()
}

// pnpm may prune extraneous modules when installing or removing a bundle.
async function provisionModel() {
  const fixture = path.join(profile, 'node_modules', 'prediction-test-adapter')
  await mkdir(fixture, { recursive: true })
  await writeFile(path.join(fixture, 'package.json'), JSON.stringify({
    name: 'prediction-test-adapter', version: '1.0.0', type: 'module', main: './index.js',
  }))
  await copyFile(new URL('./integration/adapter.mjs', import.meta.url), path.join(fixture, 'index.js'))
  await writeFile(path.join(profile, 'cordis.patch.yml'), `
- insert:
    - id: prediction-test-adapter
      name: prediction-test-adapter
- id: agent-default-model
  config:
    provider: prediction-test-adapter
    model: offline
- id: workspace-controller
  config:
    documentsDirectory: ${JSON.stringify(temp)}
- id: session-title-llm
  disabled: true
`)
}

async function start(installed = true) {
  child = spawn(process.execPath, [bin, 'web', '--host', '127.0.0.1', '--port', '0', '--no-open'], {
    cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'],
  })
  let output = ''
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => {
    if (output.length < 80000) output += data
  })
  const deadline = Date.now() + 45000
  let url
  while (Date.now() < deadline && child.exitCode === null) {
    url = output.match(/dsh web: (http:\/\/127\.0\.0\.1:\d+\S*)\s/)?.[1]
    if (url) break
    await delay(100)
  }
  assert.ok(url, 'Temporary Web server failed to start')
  browser = await chromium.launch({
    env, ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: 'chrome' }),
  })
  page = await browser.newPage({ viewport: { width: 1280, height: 920 }, locale: 'zh-CN' })
  page.setDefaultTimeout(12000)
  const origin = new URL(url).origin
  const logError = value => errors.push(value.replace(/https?:\/\/\S+/g, '[URL]').slice(0, 240))
  page.on('pageerror', error => logError(error.message))
  page.on('console', m => { if (m.type() === 'error') logError(m.text()) })
  page.on('request', request => {
    const pathname = new URL(request.url()).pathname
    if (pathname.startsWith(endpoint(''))) requests.push(pathname)
  })
  await page.route('**/*', route => {
    const u = new URL(route.request().url())
    return u.origin === origin || ['blob:', 'data:'].includes(u.protocol)
      ? route.continue() : route.abort()
  })
  const hello = installed ? page.waitForResponse(r => new URL(r.url()).pathname === endpoint('hello')) : null
  await page.goto(url).catch(() => assert.fail('Unable to open temporary DSH Web'))
  await page.locator('[data-provider-id="prediction-test-adapter"]').first().waitFor()
  if (hello) {
    assert.equal((await hello).status(), 200)
    const response = await fetch(origin + endpoint('hello'))
    assert.ok([401, 403].includes(response.status), 'Anonymous access must be rejected')
  } else {
    assert.equal((await page.request.get(origin + endpoint('hello'))).status(), 404)
  }
  await page.getByRole('button', { name: '继续', exact: true }).evaluateAll(buttons => buttons.find(b => !b.disabled)?.click())
}

async function stop() {
  await browser?.close()
  browser = undefined
  if (!child || child.exitCode !== null || child.signalCode !== null) return
  const exit = once(child, 'exit')
  child.kill()
  const timeout = setTimeout(() => child.kill('SIGKILL'), 6000)
  await exit
  clearTimeout(timeout)
}

const editor = () => page.locator('[data-composer-input]:visible').first()
const ghost = () => page.locator('[data-input-prediction-ghost="测试用例"]:visible')
const chips = () => page.locator('[data-input-prediction-chips] button:visible')
  .filter({ hasText: /给个示例|再解释一下|总结一下/ })
const openSession = () => page.getByText('帮我写测试用例', { exact: true }).first().click()
const clear = async () => {
  await editor().focus()
  await page.keyboard.press('ControlOrMeta+a')
  await page.keyboard.press('Backspace')
}

async function completion() {
  await editor().click()
  const cdp = await page.context().newCDPSession(page)
  await cdp.send('Input.imeSetComposition', { text: 'bangwoxie', selectionStart: 9, selectionEnd: 9 })
  await page.locator('[data-composer-composing]').waitFor()
  await delay(700)
  assert.ok(!requests.includes(endpoint('predict')), 'No predictions during IME composition')
  await cdp.send('Input.insertText', { text: '帮我写' })
  await cdp.detach()
  await ghost().waitFor()
  assert.equal((await calls('predict')).length, 1, 'Slow requests should not restart on every tick')
  assert.equal((await calls('suggest')).length, 0, 'Empty sessions have no follow-ups')
  assert.equal(await editor().innerText(), '帮我写')
  assert.equal(await editor().locator('p:last-child').evaluate(p => getComputedStyle(p, '::after').content), '"测试用例"')
  await shot('ghost')
  await page.keyboard.press('ArrowLeft')
  await ghost().waitFor({ state: 'hidden' })
  await page.keyboard.press('ArrowRight')
  await ghost().waitFor()
  assert.equal((await calls('predict')).length, 1, 'Returning to the end should reuse the result')
  await page.keyboard.press('Tab')
  await page.waitForFunction(() => document.querySelector('[data-composer-input]').innerText === '帮我写测试用例')
  await page.keyboard.press('ControlOrMeta+z')
  await ghost().waitFor()
  assert.equal(await editor().innerText(), '帮我写')
  await page.keyboard.press('Escape')
  await ghost().waitFor({ state: 'hidden' })
  await delay(750)
  assert.equal(await ghost().count(), 0)
  await page.keyboard.insertText('测试用例')
  console.log('✓ IME, slow completion, caret guard, Tab, undo and Escape')
}

async function followUps() {
  await page.keyboard.press('Enter')
  await page.getByText('本地测试回答。', { exact: true }).first().waitFor()
  await chips().nth(initialCount - 1).waitFor()
  assert.deepEqual(await chips().allTextContents(), ['给个示例', '再解释一下', '总结一下'].slice(0, initialCount))
  const suggestions = await calls('suggest')
  assert.equal(suggestions.length, 1, 'Only one follow-up call per reply')
  assert.match(suggestions[0].text, /帮我写测试用例/)
  assert.match(suggestions[0].text, /本地测试回答。/)
  assert.doesNotMatch(suggestions[0].text, /<system-reminder>/)
  await shot('follow-ups')
  await chips().first().click()
  await page.getByText('这里是示例。', { exact: true }).first().waitFor()
  await chips().nth(initialCount - 1).waitFor()
  const stale = await chips().first().elementHandle()
  await editor().click()
  await page.keyboard.insertText('保留草稿')
  await chips().first().waitFor({ state: 'hidden' })
  await stale.evaluate(button => button.click())
  await delay(400)
  assert.equal(await editor().innerText(), '保留草稿')
  assert.deepEqual((await calls('chat')).map(r => r.text), ['帮我写测试用例', '给个示例'])
  await clear()
  console.log('✓ follow-ups, filtered context, one-click send and stale-button guard')
}

async function switchSession() {
  await page.getByRole('button', { name: /选择模型/ }).click()
  await page.locator('[data-model-id="offline"]:visible').nth(1).click()
  await page.getByText('备用测试模型', { exact: true }).first().click()
  // The menu and the trigger can both show the new label before DSH finishes
  // switching models and restores focus to the trigger.
  await page.locator('button[aria-haspopup="menu"][aria-expanded="false"][aria-busy="false"] [data-model-id="alt"]').waitFor()
  await editor().click()
  await page.keyboard.insertText('再加一条')
  await ghost().waitFor()
  const prediction = (await calls('predict')).at(-1)
  assert.equal(prediction.model, 'alt')
  assert.equal(prediction.reasoningEffort, 'low')
  assert.match(prediction.text, /这里是示例。/)
  const next = page.waitForRequest(req => new URL(req.url()).pathname === endpoint('predict'))
  await page.keyboard.insertText('新的')
  await next
  const current = await page.locator('[data-composer-card]:visible').first().getAttribute('data-composer-session')
  await page.getByRole('button', { name: '新建会话', exact: true }).last().click()
  await page.waitForFunction(id => {
    const card = document.querySelector('[data-composer-card][data-composer-session]')
    return card && card.getAttribute('data-composer-session') !== id
  }, current)
  await delay(1600)
  assert.equal((await editor().innerText()).trim(), '')
  assert.equal(await ghost().count(), 0)
  assert.equal(await chips().count(), 0)
  await openSession()
  await page.getByText('这里是示例。', { exact: true }).first().waitFor()
  assert.equal(await editor().innerText(), '再加一条新的')
  await clear()
  console.log('✓ session model selection, effort fallback and in-flight session switch')
}

async function preferences() {
  const panel = page.locator('[data-input-prediction-settings]')
  const show = async () => {
    await page.getByRole('button', { name: '插件', exact: true }).click()
    await page.getByRole('button', { name: /^(输入预测|dsh-input-prediction)$/ }).first().click()
    await page.getByText('v' + pkg.version, { exact: true }).first().waitFor()
    await page.getByRole('tab', { name: '设置' }).click()
    await panel.waitFor()
  }
  const save = async control => {
    const saved = page.waitForResponse(r => new URL(r.url()).pathname === endpoint('settings')
      && r.request().method() === 'POST')
    await control.click()
    assert.equal((await saved).status(), 200)
  }
  const completion = panel.getByRole('switch', { name: '输入框灰字补全' })
  const followUps = panel.getByRole('switch', { name: '回复后推荐' })
  await show()
  await completion.waitFor()
  assert.equal(await panel.getByText(String(initialCount), { exact: true }).getAttribute('aria-pressed'), 'true')
  await shot('settings')
  await save(panel.getByText('1', { exact: true }))
  await save(completion)
  await save(followUps)
  const persisted = await json(savedSettings)
  assert.equal(persisted.completionEnabled, false)
  assert.equal(persisted.chipsEnabled, false)
  assert.equal(persisted.chipCount, 1)
  requests.length = 0
  await page.reload()
  await page.getByText('这里是示例。', { exact: true }).first().waitFor()
  await editor().click()
  await page.keyboard.insertText('已关闭')
  await delay(1800)
  assert.ok(!requests.includes(endpoint('predict')) && !requests.includes(endpoint('suggest')))
  assert.equal(await ghost().count(), 0)
  await clear()
  await show()
  assert.equal(await completion.getAttribute('aria-checked'), 'false')
  assert.equal(await followUps.getAttribute('aria-checked'), 'false')
  await save(completion)
  await save(followUps)
  await openSession()
  await chips().first().waitFor()
  assert.equal(await chips().count(), 1)
  await page.setViewportSize({ width: 390, height: 844 })
  await chips().first().waitFor()
  // The DSH sidebar can remain painted during its closing animation even
  // after it stops intercepting pointer events. Wait for it to leave view.
  await page.waitForFunction(() => {
    const sidebar = document.querySelector('[data-shortcut-modal="sidebar"]')
    return !sidebar || sidebar.getBoundingClientRect().right <= 1
  })
  await chips().first().click({ trial: true })
  const bounds = await chips().first().boundingBox()
  assert.ok(bounds.x >= 0 && bounds.x + bounds.width <= 390)
  assert.ok(await chips().first().evaluate(button => {
    const rect = button.getBoundingClientRect()
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2))
  }))
  await shot('narrow')
  await page.getByRole('button', { name: '收起本批推荐' }).click()
  await chips().first().waitFor({ state: 'hidden' })
  assert.equal((await calls('chat')).length, 2)
  console.log('✓ settings, persisted opt-out, count and narrow layout')
}

async function wrapCompletion() {
  const draft = '窄屏换行'
  const full = '测试用例'.repeat(15)
  const resize = async narrow => {
    await page.setViewportSize({ width: narrow ? 320 : 1280, height: 844 })
    // Require a stable editor width and preview across animation frames.
    // Read the attribute and its rendered CSS together before accepting with Tab.
    const last = await page.evaluateHandle(() => ({}))
    const frame = await page.waitForFunction(({ full, narrow, last }) => {
      const input = document.querySelector('[data-composer-input]')
      const preview = input?.getAttribute('data-input-prediction-ghost')
      const width = input?.getBoundingClientRect().width
      if (!preview || preview !== last.preview || width !== last.width) {
        Object.assign(last, { preview, width, frames: 0 })
        return false
      }
      if (++last.frames < 2) return false
      if (narrow ? preview.length >= full.length || !full.startsWith(preview) : preview !== full) return false
      return { preview, content: getComputedStyle(input.querySelector('p:last-child'), '::after').content }
    }, { full, narrow, last })
    const snapshot = await frame.jsonValue()
    await frame.dispose()
    await last.dispose()
    assert.ok(snapshot?.preview)
    assert.equal(snapshot.content, JSON.stringify(snapshot.preview))
    return snapshot.preview
  }
  await page.setViewportSize({ width: 1280, height: 844 })
  await editor().click()
  await page.keyboard.insertText(draft)
  await resize(false)
  await resize(true)
  await resize(false)
  const shown = await resize(true)
  await shot('narrow-wrap')
  await page.keyboard.press('Tab')
  assert.equal(await editor().innerText(), draft + shown)
  console.log('✓ resize, wrapping and accepting only the visible suffix')
}

async function verifyChatModel() {
  const draft = await editor().innerText()
  await page.getByRole('button', { name: '发送消息', exact: true }).click()
  await chips().first().waitFor()
  const chats = await calls('chat')
  assert.equal(chats.length, 3)
  assert.deepEqual(chats.at(-1), { kind: 'chat', model: 'alt', reasoningEffort: 'high', text: draft })
  const last = (await calls('suggest')).at(-1)
  assert.ok(last.text.includes(draft))
  assert.equal(last.model, 'alt')
  assert.equal(last.reasoningEffort, 'low')
  console.log('✓ conversation retains its selected effort after a low-effort prediction')
}

try {
  await install()
  await start()
  await completion()
  await followUps()
  await switchSession()
  assert.ok(!requests.includes(endpoint('telemetry')))
  await preferences()
  await wrapCompletion()
  await verifyChatModel()
  await stop()
  uninstall()
  assert.equal((await bundles()).includes(pkg.name), false)
  assert.equal((await json(savedSettings)).chipCount, 1)
  requests.length = 0
  await provisionModel()
  await start(false)
  await editor().click()
  await page.keyboard.insertText('已卸载')
  await delay(1200)
  assert.deepEqual(requests, [])
  assert.deepEqual(errors, [])
  console.log('✓ Web restart after uninstall, no routes or browser requests left')
} finally {
  await stop()
  await rm(temp, { recursive: true, force: true, maxRetries: 5 })
}

console.log(previous || reinstall
  ? `PREDICTION_UPGRADE_PASS=${previousVersion}->${pkg.version}`
  : `PREDICTION_WEB_PASS=${archive ? 'file' : 'link'}`)
