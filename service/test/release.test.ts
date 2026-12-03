import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { execPath } from 'node:process'
import { tmpdir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

import { repoFixture, unwrap } from './helpers.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { GitProjectStore, initializeProject, METADATA_REF } from '../src/infrastructure/git/store.ts'
import { createLocalTask } from '../src/backends/local/index.ts'
import { acceptHandover, exportHandover } from '../src/migration/handover.ts'
import type { Operation } from '../src/contracts/model.ts'
import { actor, config, createEnvelope } from './local-fixture.ts'

const serviceRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const npmCli = [
  join(dirname(execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  resolve(dirname(execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ...[2, 3, 4, 5].map(level => resolve(dirname(execPath), ...Array(level).fill('..'), 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')),
  ...Object.entries(process.env).filter(([name, value]) => name === 'npm_execpath' && value?.endsWith('npm-cli.js')).map(([, value]) => value),
].find(path => path && existsSync(path))

function run(command: string, args: string[], cwd: string, input?: string): string {
  const environment = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Taskflow Release Test',
    GIT_AUTHOR_EMAIL: 'release@example.invalid',
    GIT_COMMITTER_NAME: 'Taskflow Release Test',
    GIT_COMMITTER_EMAIL: 'release@example.invalid',
    GIT_TERMINAL_PROMPT: '0',
  }
  const result = spawnSync(command, args, { cwd, env: environment, input, encoding: 'utf8', windowsHide: true, maxBuffer: 4 * 1024 * 1024 })
  if (result.error) throw result.error
  if (result.status !== 0) throw new Error(command + ' ' + args.join(' ') + ' failed: ' + result.stderr)
  return result.stdout.trim()
}

function cloneWithoutOwner(t: TestContext, source: string): string {
  const parent = mkdtempSync(join(tmpdir(), 'taskflow-release-clone-'))
  t.after(() => rmSync(parent, { recursive: true, force: true }))
  const clone = join(parent, 'repo')
  cpSync(source, clone, { recursive: true })
  rmSync(join(clone, '.git', 'ov-taskflow', 'owner.json'), { force: true })
  rmSync(join(clone, '.git', 'ov-taskflow', 'handover.json'), { force: true })
  return clone
}

async function initializedLedger(t: TestContext, name: string) {
  const fixture = await repoFixture(t, { name })
  const repository = await locateRepository(fixture.root)
  await initializeProject(repository, config, actor)
  const store = await GitProjectStore.open(repository)
  unwrap(await createLocalTask(store, createEnvelope(name + '-task', 'Release migration task'), actor))
  return { fixture, repository, store }
}

test('release_unpack_has_no_source_or_dsh_dependency', async t => {
  assert.ok(npmCli, 'the Node distribution must include npm for the portable package check')
  const temporary = mkdtempSync(join(tmpdir(), 'taskflow-release-package-'))
  t.after(() => rmSync(temporary, { recursive: true, force: true }))

  run(execPath, [join(serviceRoot, 'scripts', 'build.mjs')], serviceRoot)
  const packed = JSON.parse(run(execPath, [npmCli!, 'pack', '--json', '--ignore-scripts', '--pack-destination', temporary], serviceRoot)) as Array<{ filename: string; files: Array<{ path: string }> }>
  assert.equal(packed.length, 1)
  const archive = join(temporary, packed[0]!.filename)
  const unpacked = join(temporary, 'unpacked')
  const packageRoot = join(unpacked, 'package')
  mkdirSync(unpacked)
  run('tar', ['-xzf', archive, '-C', unpacked], serviceRoot)

  const manifest = JSON.parse(readFileSync(join(packageRoot, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
    files?: string[]
  }
  assert.ok(existsSync(join(packageRoot, 'dist', 'src', 'cli', 'main.js')))
  assert.equal(existsSync(join(packageRoot, 'src')), false)
  assert.equal(existsSync(join(packageRoot, 'test')), false)
  assert.equal(existsSync(join(packageRoot, 'node_modules')), false)
  assert.equal(Object.keys(manifest.dependencies ?? {}).some(name => /dsh|deepseek/i.test(name)), false)
  assert.equal((manifest.files ?? []).some(path => /(^|[\/])(?:src|test|examples)(?:[\/]|$)/i.test(path)), false)

  const javascript: string[] = []
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) visit(path)
      else if (entry.isFile() && path.endsWith('.js')) javascript.push(path)
    }
  }
  visit(join(packageRoot, 'dist'))
  const forbiddenExternalImports = new Set<string>()
  const importPattern = /\b(?:from\s*|import\s*\()\s*['"]([^'"]+)['"]/gu
  for (const path of javascript) {
    const source = readFileSync(path, 'utf8')
    for (const [, specifier] of source.matchAll(importPattern)) {
      if (/^(?:node:|\.{1,2}[\/]|#)/u.test(specifier!)) continue
      if (/dsh|deepseek/i.test(specifier!)) forbiddenExternalImports.add(specifier!)
    }
  }
  assert.deepEqual([...forbiddenExternalImports], [], 'the unpacked runtime must not import DSH or DeepSeek modules')
  assert.ok(packed[0]!.files.some(file => file.path === 'dist/web/main.js'))
  assert.ok(packed[0]!.files.some(file => file.path.startsWith('skills' + sep) || file.path.startsWith('skills/')))
  console.log(JSON.stringify({ ok: true, node: process.version, packageFiles: packed[0]!.files.length, unpacked: true, sourceFiles: false, externalSourceImports: forbiddenExternalImports.size }))
})

test('stale_handover_cannot_lose_uncertain_operation', async t => {
  const { fixture, repository, store } = await initializedLedger(t, 'release-stale-handover')
  const staleTip = (await store.read()).tip
  const staleClone = cloneWithoutOwner(t, fixture.root)

  const snapshot = await store.read()
  const task = snapshot.localTasks['1']!
  const operationId = 'c'.repeat(64)
  const operation: Operation = {
    operationId,
    requestDigest: 'd'.repeat(64),
    taskId: task.taskId,
    taskKey: task.taskKey,
    stamp: { ...snapshot.workflows[task.taskKey]!.stamp },
    target: { kind: 'task', nativeRef: task.backendRef, branchRef: null },
    state: 'uncertain',
    attempts: 1,
    receipt: null,
    owner: actor.principalId,
    createdAt: '2026-12-03T00:00:00Z',
    updatedAt: '2026-12-03T00:00:00Z',
  }
  await store.transact(snapshot.tip, draft => { draft.operations[operationId] = operation })
  const manifest = await exportHandover(repository)
  assert.notEqual(manifest.finalTip, staleTip)
  assert.ok(manifest.uncertainOperations.includes(operationId))
  assert.ok(manifest.operations.some(item => item.operationId === operationId && item.state === 'uncertain'))

  const staleRepository = await locateRepository(staleClone)
  await assert.rejects(acceptHandover(staleRepository, manifest), /final_ledger_required/)
  assert.equal(run('git', ['rev-parse', METADATA_REF], staleClone), staleTip)
  assert.equal(existsSync(join(staleRepository.commonDir, 'ov-taskflow', 'owner.json')), false)
  assert.equal((await store.read()).operations[operationId]?.state, 'uncertain')
})

test('migrated_history_and_artifacts_reachable', async t => {
  const { fixture, repository, store } = await initializedLedger(t, 'release-history-artifacts')
  unwrap(await createLocalTask(store, createEnvelope('release-second-task', 'Second release history task'), actor))
  const snapshot = await store.read()
  const task = snapshot.localTasks['1']!
  const baseRef = 'refs/ov-taskflow/tasks/' + task.taskKey + '/base'
  const contents = 'verified acceptance output'
  const hash = createHash('sha256').update(contents).digest('hex')
  const artifactDirectory = join(repository.commonDir, 'ov-taskflow', 'artifacts')
  mkdirSync(artifactDirectory)
  writeFileSync(join(artifactDirectory, hash), contents)
  await store.transact(snapshot.tip, draft => {
    draft.workflows[task.taskKey]!.artifacts['release-evidence'] = {
      artifactId: 'release-evidence', taskKey: task.taskKey, hash, storageRef: 'sha256/' + hash,
      bytes: Buffer.byteLength(contents), mediaType: 'text/plain', createdAt: '2026-12-03T00:00:00Z',
    }
  })
  const finalTip = (await store.read()).tip
  const manifest = await exportHandover(repository)
  assert.equal(manifest.finalTip, finalTip)

  const clone = cloneWithoutOwner(t, fixture.root)
  const cloneRepository = await locateRepository(clone)
  run('git', ['update-ref', '-d', baseRef], clone)
  await assert.rejects(acceptHandover(cloneRepository, manifest), /final_ledger_required.*protected code ref/)
  assert.equal(existsSync(join(cloneRepository.commonDir, 'ov-taskflow', 'owner.json')), false)
  run('git', ['update-ref', baseRef, task.target.baseOid], clone)
  const cloneArtifact = join(cloneRepository.commonDir, 'ov-taskflow', 'artifacts', hash)
  writeFileSync(cloneArtifact, 'x'.repeat(Buffer.byteLength(contents)))
  await assert.rejects(acceptHandover(cloneRepository, manifest), /final_ledger_required.*artifact/)
  assert.equal(run('git', ['rev-parse', METADATA_REF], clone), finalTip)
  writeFileSync(cloneArtifact, contents)
  const receipt = await acceptHandover(cloneRepository, manifest)
  assert.equal(run('git', ['rev-parse', receipt.handoverTip + '^'], clone), finalTip)
  assert.equal(run('git', ['rev-list', '--count', finalTip], clone), String(manifest.history.length))
  for (const artifact of manifest.requiredArtifacts) {
    assert.equal(run('git', ['rev-parse', finalTip + ':' + artifact.path], clone), artifact.hash)
    assert.equal(run('git', ['cat-file', '-s', artifact.hash], clone), String(artifact.bytes))
  }
  assert.ok(manifest.requiredArtifacts.some(artifact => artifact.path === 'tasks/1.json'))
  assert.ok(manifest.requiredArtifacts.some(artifact => artifact.path === 'tasks/2.json'))
  assert.equal(run('git', ['rev-parse', baseRef], clone), task.target.baseOid)
  assert.equal(readFileSync(cloneArtifact, 'utf8'), contents)
})
