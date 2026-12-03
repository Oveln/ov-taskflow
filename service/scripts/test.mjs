#!/usr/bin/env node
import { spawn } from 'node:child_process'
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

const allArgs = process.argv.slice(2)
const jobsIndex = allArgs.indexOf('--jobs')
const jobsValue = jobsIndex >= 0 ? Number(allArgs[jobsIndex + 1]) : NaN
const requested = allArgs.filter((name, index) => name !== '--jobs' && index !== jobsIndex + 1)
if (requested.length === 0) fail('usage: node scripts/test.mjs <suite|all> [more suites] [--jobs <n>]')
const jobs = Number.isInteger(jobsValue) && jobsValue >= 1 ? jobsValue : 1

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

// Each suite runs in its own Node process. With --jobs 1 (the default) suites run one after
// another with inherited stdio, which stays readable on hosts that deny pipe-based IO. With
// --jobs > 1 the suites run in a bounded worker pool through line-prefixed pipes so parallel
// output stays attributable.
const files = [...selected].sort().map((suite) => join(testDir, `${suite}${SUFFIX}`))
let failed = 0
let next = 0
async function runSuite(file) {
  const label = file.slice(testDir.length + 1, -SUFFIX.length)
  console.log(`# suite: ${file}`)
  return await new Promise((resolveRun) => {
    const child = spawn(process.execPath, [file], { cwd: serviceRoot, stdio: ['ignore', 'pipe', 'pipe'] })
    const emit = (stream, sink) => {
      let buffer = ''
      stream.setEncoding('utf8')
      stream.on('data', chunk => {
        buffer += chunk
        let index
        while ((index = buffer.indexOf('\n')) >= 0) {
          sink(`[${label}] ${buffer.slice(0, index)}`)
          buffer = buffer.slice(index + 1)
        }
      })
      stream.on('end', () => { if (buffer) sink(`[${label}] ${buffer}`) })
    }
    emit(child.stdout, line => console.log(line))
    emit(child.stderr, line => console.error(line))
    child.on('error', error => { console.error(`could not start ${process.execPath}: ${error.message}`); resolveRun(1) })
    child.on('close', code => resolveRun(code === 0 ? 0 : 1))
  })
}
if (jobs === 1) {
  for (const file of files) {
    console.log(`# suite: ${file}`)
    const child = spawn(process.execPath, [file], { cwd: serviceRoot, stdio: 'inherit' })
    const code = await new Promise(resolveRun => { child.on('error', error => { console.error(`could not start ${process.execPath}: ${error.message}`); resolveRun(1) }); child.on('close', resolveRun) })
    failed += code === 0 ? 0 : 1
  }
} else {
  const results = await Promise.all(Array.from({ length: Math.min(jobs, files.length) }, async () => {
    while (next < files.length) {
      const file = files[next++]
      failed += await runSuite(file)
    }
  }))
  void results
}

if (failed > 0) {
  console.error(`error: ${failed} of ${files.length} test file(s) failed`)
  process.exit(1)
}
