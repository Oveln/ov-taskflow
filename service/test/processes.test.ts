import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, readFileSync, readdirSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ProcessManager, inspectProcess, stopOwnedProcessTree, checkTimeout, resolveExecutable } from '../src/infrastructure/processes.ts'
import type { ProcessRef } from '../src/infrastructure/processes.ts'
import { waitForFile } from './process-fixture.ts'

function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), 'taskflow-owned-'))
  let n = 0
  const deps = { root, clock: { now: () => new Date().toISOString() }, ids: { next: (prefix: string) => prefix + '-' + ++n } }
  const manager = new ProcessManager(deps)
  const refs: ProcessRef[] = []
  t.after(async () => {
    for (const ref of refs) await manager.stopOwnedProcessTree(ref)
    await manager.dispose()
    rmSync(root, { recursive: true, force: true })
  })
  async function start(code: string, timeoutMs = 10_000) {
    const child = await manager.start([process.execPath, '-e', code], root, { timeoutMs })
    refs.push(child.ref)
    return child
  }
  return { root, manager, deps, start }
}
function alive(pid: number) { try { process.kill(pid, 0); return true } catch { return false } }
async function gone(pid: number) {
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise(resolve => setTimeout(resolve, 20))
  let detail = ''
  if (process.platform === 'linux' && alive(pid)) {
    try { detail = '\n' + readFileSync('/proc/' + pid + '/status', 'utf8') } catch {}
  }
  assert.equal(alive(pid), false, 'confirmed owned descendant must terminate' + detail)
}

test('timeout_defaults_and_maximum_are_fixed', () => {
  assert.equal(checkTimeout(null), 120000)
  assert.equal(checkTimeout(undefined), 120000)
  assert.equal(checkTimeout(900000), 600000)
  assert.equal(checkTimeout(15), 15)
})

test('process_area_allows_a_parent_alias_and_rejects_a_redirected_leaf', async t => {
  const f = fixture(t)
  const alias = f.root + '-alias'
  symlinkSync(realpathSync(f.root), alias, process.platform === 'win32' ? 'junction' : 'dir')
  t.after(() => rmSync(alias, { recursive: true, force: true }))
  const manager = new ProcessManager({ ...f.deps, root: join(alias, 'jobs') })
  t.after(() => manager.dispose())
  const child = await manager.start([process.execPath, '-e', "process.stdout.write('alias works')"], f.root)
  assert.equal((await child.result).output, 'alias works')
  const redirected = new ProcessManager({ ...f.deps, root: alias })
  t.after(() => redirected.dispose())
  await assert.rejects(() => redirected.start([process.execPath, '-e', ''], f.root), /process_area_redirected/)
})

test('windows_executable_resolution_binds_checkout_before_job_and_path', { skip: process.platform !== 'win32' }, async t => {
  const root = mkdtempSync(join(tmpdir(), 'taskflow-resolve-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const checkout = join(root, 'checkout'), job = join(root, 'job'), pathDirectory = join(root, 'path')
  for (const directory of [checkout, job, pathDirectory]) mkdirSync(directory)
  writeFileSync(join(checkout, 'taskflow-helper.exe'), 'checkout helper')
  writeFileSync(join(job, 'taskflow-helper.exe'), 'same-named job decoy')
  writeFileSync(join(pathDirectory, 'taskflow-helper.exe'), 'same-named PATH decoy')
  const env = { ...process.env, PATH: pathDirectory + ';' + (process.env.PATH ?? ''), PATHEXT: '.COM;.EXE;.BAT;.CMD' }
  const same = (actual: string, expected: string) => assert.equal(actual.toLowerCase(), expected.toLowerCase())
  // A bare name is bound in the delivery checkout's resolution environment, never the job area.
  same(await resolveExecutable('taskflow-helper.exe', checkout, env), join(checkout, 'taskflow-helper.exe'))
  same(await resolveExecutable('taskflow-helper', checkout, env), join(checkout, 'taskflow-helper.exe'))
  same(await resolveExecutable('.\\taskflow-helper.exe', checkout, env), join(checkout, 'taskflow-helper.exe'))
  same(await resolveExecutable(join(checkout, 'taskflow-helper.exe'), job, env), join(checkout, 'taskflow-helper.exe'))
  await assert.rejects(() => resolveExecutable('taskflow-missing-helper-xyz', checkout, env), /executable not found/)
})

test('owned_process_records_exit_and_bounded_output', async t => {
  const f = fixture(t)
  const child = await f.start("process.stdout.write('x'.repeat(90000)); process.stderr.write('tail')")
  assert.ok(child.ref.hostInstance && child.ref.startMarker && child.ref.nonce && child.ref.ownedJob)
  const result = await child.result
  const directory = readdirSync(f.root).find(name => name.startsWith('job-'))!
  const config = JSON.parse(readFileSync(join(f.root, directory, 'config.json'), 'utf8'))
  assert.equal(config.hostInstance, child.ref.hostInstance)
  assert.equal(config.ownedJob, child.ref.ownedJob)
  assert.equal(config.nonce, child.ref.nonce)
  assert.equal(result.exitCode, 0)
  assert.equal(result.output.length, 64000)
  assert.equal(result.terminationConfirmed, true)
  assert.equal((await inspectProcess(child.ref)).state, 'exited')
})

test('unicode_and_quoted_argv_reach_the_executable_unchanged', async t => {
  const f = fixture(t), args = ['中文 spaces', 'a "quoted" value', 'trailing\\']
  const child = await f.manager.start([process.execPath, '-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', ...args], f.root)
  t.after(() => f.manager.stopOwnedProcessTree(child.ref))
  const result = await child.result
  assert.equal(result.exitCode, 0)
  assert.deepEqual(JSON.parse(result.output), args)
})

test('failed_start_cleans_confirmed_owned_supervisor_files', async t => {
  const f = fixture(t)
  await assert.rejects(() => f.manager.start(['taskflow-command-does-not-exist-123'], f.root), /process_start_failed/)
  assert.deepEqual(readdirSync(f.root), [])
})

test('pid_reuse_never_kills_unrelated_process', async t => {
  const f = fixture(t)
  const owned = await f.start('setInterval(() => {}, 1000)')
  const unrelated = await f.start('setInterval(() => {}, 1000)')
  const forged = { ...owned.ref, pid: unrelated.ref.pid }
  assert.equal((await inspectProcess(forged)).state, 'unknown')
  assert.equal((await stopOwnedProcessTree(forged)).stopped, false)
  assert.equal((await f.manager.stopOwnedProcessTree({ ...unrelated.ref, startMarker: 'reused' })).stopped, false)
  assert.equal((await f.manager.stopOwnedProcessTree({ ...unrelated.ref, ownedJob: 'foreign' })).stopped, false)
  assert.equal((await f.manager.stopOwnedProcessTree({ pid: unrelated.ref.pid } as ProcessRef)).stopped, false)
  assert.equal((await f.manager.inspectProcess(unrelated.ref)).state, 'running')
})

test('restart_or_foreign_host_cannot_inspect_or_stop_orphan', async t => {
  const f = fixture(t), child = await f.start('setInterval(() => {}, 1000)')
  const restarted = new ProcessManager(f.deps)
  t.after(() => restarted.dispose())
  assert.equal((await restarted.inspectProcess(child.ref)).state, 'unknown')
  assert.equal((await restarted.stopOwnedProcessTree(child.ref)).stopped, false)
  assert.equal((await inspectProcess({ ...child.ref, hostInstance: 'other-host' })).state, 'unknown')
  assert.equal((await f.manager.inspectProcess(child.ref)).state, 'running')
})

for (const mode of ['stop', 'timeout', 'cancel'] as const) {
  test((process.platform === 'win32' ? 'windows_job_' : 'posix_group_') + mode + '_stops_descendants', async t => {
    const f = fixture(t), ready = join(f.root, mode + '.ready')
    const grandchild = "setInterval(() => {}, 1000)"
    const script = "const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn(process.execPath,['-e'," + JSON.stringify(grandchild) + "],{stdio:'ignore'});const ready=" + JSON.stringify(ready) + ";fs.writeFileSync(ready+'.tmp',String(c.pid));fs.renameSync(ready+'.tmp',ready);setInterval(()=>{},1000)"
    const controller = new AbortController()
    const child = await f.manager.start([process.execPath, '-e', script], f.root, { timeoutMs: mode === 'timeout' ? 1200 : 10000, signal: controller.signal })
    // Register before awaiting the barrier so failures always clean this owned tree.
    t.after(() => f.manager.stopOwnedProcessTree(child.ref))
    await waitForFile(ready)
    const descendant = Number(readFileSync(ready, 'utf8'))
    assert.equal(alive(descendant), true)
    if (mode === 'stop') assert.equal((await f.manager.stopOwnedProcessTree(child.ref)).stopped, true)
    if (mode === 'cancel') controller.abort()
    const result = await child.result
    assert.equal(result.exitCode, mode === 'timeout' ? 124 : 130)
    assert.equal(result.terminationConfirmed, true)
    await gone(descendant)
  })
}

test('normal_parent_exit_also_cleans_owned_descendants', async t => {
  const f = fixture(t), ready = join(f.root, 'normal.ready')
  const child = await f.start("const {spawn}=require('node:child_process');const fs=require('node:fs');const c=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});const ready=" + JSON.stringify(ready) + ";fs.writeFileSync(ready+'.tmp',String(c.pid));fs.renameSync(ready+'.tmp',ready);c.unref()")
  await waitForFile(ready)
  const descendant = Number(readFileSync(ready, 'utf8'))
  assert.equal((await child.result).exitCode, 0)
  await gone(descendant)
})
