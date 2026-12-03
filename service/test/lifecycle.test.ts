import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createServer } from 'node:http'
import test from 'node:test'
import { AppClient } from '../src/cli/client.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { discoverService, recoverService, startService } from '../src/server/lifecycle.ts'
import { main } from '../src/cli/main.ts'
import { waitForFile } from './process-fixture.ts'
import { applicationFixture, repoFixture } from './helpers.ts'

test('two worktrees and a second process share one daemon and shutdown preserves pending operations', async t => {
  const f = await applicationFixture(t, { designRequired: false })
  const pending = await f.app.advance(1, f.lead)
  assert.equal(pending.waitingFor, 'harness_dispatch')
  const operations = (await f.store.read()).operations
  const service = await startService({ repository: f.identity })
  t.after(() => service.stop())
  const other = join(f.repo.root, 'linked-worktree')
  f.repo.git(['worktree', 'add', '-b', 'linked', other])
  const second = await startService({ repository: await locateRepository(other) })
  assert.equal(second.instanceNonce, service.instanceNonce)
  assert.equal(second.ownsProcess, false)
  await second.stop()
  assert.equal((await fetch(service.origin + '/health')).status, 200)
  const out = join(f.identity.commonDir, 'lifecycle-child.out'), err = join(f.identity.commonDir, 'lifecycle-child.err')
  const output = openSync(out, 'w'), errors = openSync(err, 'w')
  try {
    const child = spawn(process.execPath, [fileURLToPath(new URL('./lifecycle-client-fixture.ts', import.meta.url)), other], { stdio: ['ignore', output, errors], windowsHide: true })
    const status = await new Promise<number | null>((resolve, reject) => {
      const timeout = setTimeout(() => { child.kill(); reject(new Error('second service process timed out')) }, 60_000)
      child.once('error', error => { clearTimeout(timeout); reject(error) })
      child.once('exit', code => { clearTimeout(timeout); resolve(code) })
    })
    assert.equal(status, 0, readFileSync(err, 'utf8'))
  } finally { closeSync(output); closeSync(errors) }
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), { projectId: service.projectId, instanceNonce: service.instanceNonce, ownsProcess: false })
  const client = new AppClient(await discoverService(f.identity))
  const result = await client.query({ kind: 'status', taskId: 1, cursor: null, limit: 1 })
  assert.ok(result.ok)
  assert.equal(result.projection.workflowPhase, 'implement')
  const endpoint = join(f.identity.commonDir, 'ov-taskflow', 'runtime', 'endpoint.json')
  const record = readFileSync(endpoint, 'utf8')
  writeFileSync(endpoint, JSON.stringify({ ...JSON.parse(record), instanceNonce: 'f'.repeat(64) }))
  await assert.rejects(() => discoverService(f.identity), /instance identity differs/)
  writeFileSync(endpoint, record)
  await service.stop()
  assert.equal(existsSync(endpoint), false)
  assert.deepEqual((await f.store.read()).operations, operations)
})

test('serve does not initialize a missing metadata branch', async t => {
  const repo = await repoFixture(t)
  const identity = await locateRepository(repo.root)
  await assert.rejects(() => startService({ repository: identity }), /needs_init/)
  assert.equal(existsSync(join(identity.commonDir, 'ov-taskflow', 'runtime')), false)
  assert.equal(repo.git(['for-each-ref', '--format=%(refname)']), 'refs/heads/main')
})

test('crashed_service_recovery_requires_a_dead_owner_serializes_callers_and_preserves_pending_work', async t => {
  const f = await applicationFixture(t, { designRequired: false })
  await f.app.advance(1, f.lead)
  const before = await f.store.read()
  const directory = join(f.identity.commonDir, 'ov-taskflow', 'runtime')
  const ready = join(f.identity.commonDir, 'crash-ready.json')
  const output = openSync(join(f.identity.commonDir, 'crash-child.out'), 'w'), errors = openSync(join(f.identity.commonDir, 'crash-child.err'), 'w')
  const child = spawn(process.execPath, [fileURLToPath(new URL('./lifecycle-crash-fixture.ts', import.meta.url)), f.repo.root, ready], { stdio: ['ignore', output, errors], windowsHide: true })
  closeSync(output); closeSync(errors)
  const exited = new Promise<void>((resolve, reject) => { child.once('exit', () => resolve()); child.once('error', reject) })
  try {
    await waitForFile(ready)
    const first = await discoverService(f.identity)
    await assert.rejects(() => recoverService(f.identity), /owner is still alive/)
    assert.equal((await discoverService(f.identity)).instanceNonce, first.instanceNonce)
    child.kill('SIGKILL')
    await exited
    await assert.rejects(() => startService({ repository: f.identity }), /explicit recovery is required/)
    const recoveries = await Promise.all([recoverService(f.identity), recoverService(f.identity)])
    assert.equal(recoveries.filter(result => result.recovered).length, 1)
    assert.deepEqual(recoveries.find(result => result.recovered)?.removed, ['endpoint', 'lock'])
    assert.equal(existsSync(join(directory, 'endpoint.json')), false)
    assert.deepEqual((await f.store.read()).operations, before.operations)
    const pair = await Promise.all([startService({ repository: f.identity }), startService({ repository: f.identity })])
    try {
      assert.equal(pair[0]!.instanceNonce, pair[1]!.instanceNonce)
      assert.equal(pair.filter(handle => handle.ownsProcess).length, 1)
      assert.notEqual(pair[0]!.instanceNonce, first.instanceNonce)
      const response = await fetch(pair[0]!.origin + '/api', { headers: { Authorization: 'Bearer ' + first.controlToken } })
      assert.equal(response.status, 401)
      const out: string[] = [], err: string[] = []
      assert.equal(await main(['recover', '--service', '--repo', f.repo.root], { out: value => out.push(value), err: value => err.push(value) }), 1)
      assert.ok(err.some(value => value.includes('owner is still alive')))
    } finally { await Promise.all(pair.map(handle => handle.stop())) }
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await exited
  }
})

test('occupied_service_port_preserves_the_listener_and_leaves_no_partial_runtime_records', async t => {
  const f = await applicationFixture(t)
  const unrelated = createServer((_request, response) => response.end('unrelated listener'))
  await new Promise<void>(resolve => unrelated.listen(0, '127.0.0.1', resolve))
  const address = unrelated.address()
  assert.ok(address && typeof address !== 'string')
  try {
    await assert.rejects(() => startService({ repository: f.identity, port: address.port }), /EADDRINUSE|unavailable/)
    assert.equal(await (await fetch('http://127.0.0.1:' + address.port)).text(), 'unrelated listener')
    const directory = join(f.identity.commonDir, 'ov-taskflow', 'runtime')
    assert.equal(existsSync(join(directory, 'service.lock')), false)
    assert.equal(existsSync(join(directory, 'endpoint.json')), false)
    assert.deepEqual(await recoverService(f.identity), { recovered: false, removed: [] })
  } finally { unrelated.closeAllConnections(); await new Promise<void>(resolve => unrelated.close(() => resolve())) }
})
