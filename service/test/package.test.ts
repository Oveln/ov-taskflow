import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import test from 'node:test'

test('packed_bin_web_http_stdio_and_skill_references_work_with_only_production_dependencies', { timeout: 300_000 }, async () => {
  const root = fileURLToPath(new URL('..', import.meta.url))
  const script = fileURLToPath(new URL('../scripts/pack-check.mjs', import.meta.url))
  const { stdout } = await promisify(execFile)(process.execPath, [script], { cwd: root, timeout: 300_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true })
  const receipt = JSON.parse(stdout.trim().split('\n').at(-1)!)
  assert.equal(receipt.ok, true)
  assert.equal(receipt.productionInstall, true)
  assert.equal(receipt.sourceTreePresent, false)
  assert.equal(receipt.skills, 5)
  assert.equal(receipt.setup, true)
  assert.equal(receipt.http, true)
  assert.equal(receipt.stdio, true)
  assert.equal(receipt.web, true)
  assert.equal(receipt.browserWriteDenied, true)
})
