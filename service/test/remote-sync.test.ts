import assert from 'node:assert/strict'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { GitHubBackend } from '../src/backends/github/index.ts'
import { nativeIdentity, RemoteCache } from '../src/backends/remote/cache.ts'
import { RemoteSynchronizer } from '../src/backends/remote/sync.ts'
import type { BackendRef } from '../src/contracts/model.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { repoFixture } from './helpers.ts'
import { githubIssue, platformFixture, platformTime } from './platform-fixture.ts'

test('native_cache_is_rebuildable_typed_and_never_publishes_task_authority_or_operations', async t => {
  const repo = await repoFixture(t), repository = await locateRepository(repo.root)
  let unavailable = false, reads = 0, now = platformTime
  const f = await platformFixture(t, (_request, response) => {
    reads++
    if (unavailable) { response.writeHead(503); response.end('{}'); return }
    response.end(JSON.stringify(githubIssue))
  })
  const clock = { now: () => now }
  const backend = new GitHubBackend({ owner: 'Owner', repository: 'Project', apiRoot: f.origin + '/', credential: async () => 'fixture-secret', clock })
  const cache = new RemoteCache(repository, clock), synchronizer = new RemoteSynchronizer({ get: () => backend }, cache, clock)
  const ref: BackendRef = { type: 'github', instance: f.origin, project: 'owner/project', objectType: 'issue', nativeId: '101', nativeNumber: 7 }
  const refs = repo.git(['show-ref'])
  assert.equal(await cache.get(ref), null)
  const first = await synchronizer.read(ref)
  assert.equal(first.freshness.source, 'remote')
  assert.equal(first.freshness.stale, false)
  assert.equal(await cache.get({ ...ref, objectType: 'pr' }), null)
  assert.equal(await cache.get({ ...ref, nativeNumber: 8 }), null)
  assert.equal(nativeIdentity(ref), nativeIdentity({ nativeNumber: 7, nativeId: '101', objectType: 'issue', project: ref.project, instance: ref.instance, type: 'github' }))
  unavailable = true
  now = '2026-12-02T00:00:01.000Z'
  const offline = await synchronizer.read(ref)
  assert.equal(offline.freshness.source, 'cache')
  assert.equal(offline.freshness.stale, true, 'even a one-second-old observation cannot unlock an offline mutation')
  assert.equal(offline.lastError?.code, 'remote_unavailable')
  const count = reads
  await assert.rejects(() => synchronizer.refresh(ref), /remote_http_unavailable/)
  assert.equal(reads, count + 1, 'mutation refresh must actually contact the platform')
  unavailable = false
  rmSync(join(repository.commonDir, 'ov-taskflow', 'cache'), { recursive: true })
  assert.equal(await cache.get(ref), null)
  const restored = await synchronizer.read(ref)
  assert.equal(restored.freshness.stale, false)
  assert.equal(restored.lastError, null)
  assert.equal(repo.git(['show-ref']), refs)
  assert.equal(repo.git(['status', '--porcelain']), '')
})

test('corrupt_or_foreign_cache_entries_are_discarded_and_discovery_does_not_adopt_or_dispatch', async t => {
  const repo = await repoFixture(t), repository = await locateRepository(repo.root)
  const f = await platformFixture(t, (_request, response) => response.end(JSON.stringify([githubIssue])))
  const clock = { now: () => platformTime }
  const backend = new GitHubBackend({ owner: 'Owner', repository: 'Project', apiRoot: f.origin + '/', credential: async () => 'fixture-secret', clock })
  const cache = new RemoteCache(repository, clock), synchronizer = new RemoteSynchronizer({ get: () => backend }, cache, clock)
  const before = repo.git(['show-ref'])
  const result = await synchronizer.discover({ project: { type: 'github', instance: f.origin, project: 'owner/project' }, state: 'all', limit: 10, cursor: null })
  const ref = result.items[0]!.ref
  const cached = await cache.get(ref)
  assert.ok(cached)
  assert.ok(f.requests.every(request => request.method === 'GET'))
  const path = join(repository.commonDir, 'ov-taskflow', 'cache', 'native', nativeIdentity(ref) + '.json')
  writeFileSync(path, '{malformed cache')
  assert.equal(await cache.get(ref), null)
  writeFileSync(path, JSON.stringify({ ...cached, observation: { ...cached.observation, value: { ...cached.observation.value, ref: { ...ref, project: 'foreign/project' } } } }))
  assert.equal(await cache.get(ref), null)
  assert.equal(repo.git(['show-ref']), before)
  assert.equal(repo.git(['status', '--porcelain']), '')
})
