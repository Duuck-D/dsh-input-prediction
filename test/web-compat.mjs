import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'

const versions = ['0.4.0-rc.1', '0.4.0-rc.2']
const entries = process.argv.slice(2)
assert.equal(entries.length, versions.length, 'Usage: npm run test:web:compat -- <rc.1 bin.js> <rc.2 bin.js>')

// Check both hosts first so a duplicate or reversed path fails before any Web test starts.
const bins = entries.map((entry, i) => {
  const bin = realpathSync(entry)
  const root = path.resolve(bin, '../..')
  assert.equal(bin, path.join(root, 'lib', 'bin.js'), 'Expected the DSH lib/bin.js entry')
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.name, '@deepseek-ai/dsh')
  assert.equal(pkg.version, versions[i], `Expected DSH ${versions[i]} at ${entry}`)
  return bin
})

for (const bin of bins) {
  execFileSync(process.execPath, [path.join(import.meta.dirname, 'web.mjs')], {
    env: { ...process.env, DSH_BIN: bin }, stdio: 'inherit',
  })
}
