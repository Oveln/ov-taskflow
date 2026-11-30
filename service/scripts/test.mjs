#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const serviceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const testDir = join(serviceRoot, 'test')
const SUFFIX = '.test.ts'

function fail(message) {
  console.error(`error: ${message}`)
  process.exit(1)
}

const requested = process.argv.slice(2)
if (requested.length === 0) fail('usage: node scripts/test.mjs <suite|all> [more suites]')

const available = existsSync(testDir)
  ? readdirSync(testDir)
      .filter((name) => name.endsWith(SUFFIX))
      .map((name) => name.slice(0, -SUFFIX.length))
      .sort()
  : []

const selected = new Set()
for (const name of requested) {
  if (name === 'all') {
    if (available.length === 0) fail(`no test files found in ${testDir}`)
    for (const suite of available) selected.add(suite)
    continue
  }
  if (!available.includes(name)) {
    fail(`unknown or missing test suite '${name}'; available: ${available.join(', ') || '(none)'}`)
  }
  selected.add(name)
}

// Each suite runs in its own Node process with inherited stdio. Node's default test runner spawns
// a child per file and reads its output through pipes; some hosts deny that, so the suites run as
// plain modules instead and keep the run reproducible without Bash globs.
const files = [...selected].sort().map((suite) => join(testDir, `${suite}${SUFFIX}`))
let failed = 0
for (const file of files) {
  console.log(`# suite: ${file}`)
  const result = spawnSync(process.execPath, [file], { cwd: serviceRoot, stdio: 'inherit' })
  if (result.error) fail(`could not start ${process.execPath}: ${result.error.message}`)
  if (result.status !== 0) failed += 1
}

if (failed > 0) {
  console.error(`error: ${failed} of ${files.length} test file(s) failed`)
  process.exit(1)
}
