import assert from 'node:assert/strict'
import test from 'node:test'
import { ForgejoBackend } from '../src/backends/forgejo/index.ts'
import type { BackendRef } from '../src/contracts/model.ts'
import { githubIssue, githubPull, forgejoPlatformFixture } from './platform-fixture.ts'

const issue = { ...githubIssue, pull_request: null }

test('forgejo_uses_its_api_prefix_auth_and_nullable_issue_pr_metadata', async t => {
  const f = await forgejoPlatformFixture(t, (request, response) => {
    assert.equal(request.headers.authorization, 'token fixture-secret')
    const url = new URL(request.url!, 'http://fixture')
    assert.equal(url.pathname, '/forge/api/v1/repos/Owner/Project/issues')
    assert.equal(url.searchParams.get('type'), 'issues')
    assert.equal(url.searchParams.get('limit'), '2')
    response.end(JSON.stringify([issue, { ...issue, id: 202, pull_request: { merged: false } }]))
  })
  const backend = await ForgejoBackend.connect({ owner: 'Owner', repository: 'Project', baseUrl: f.origin + '/forge/', credential: async () => 'fixture-secret' })
  const page = await backend.listTasks({ project: { type: 'forgejo', instance: f.origin + '/forge', project: 'owner/project' }, state: 'all', limit: 2, cursor: null })
  assert.equal(page.items.length, 1)
  assert.equal(page.items[0]?.ref.nativeId, '101')
  assert.equal(page.items[0]?.ref.nativeNumber, 7)
  assert.equal(page.items[0]?.ref.type, 'forgejo')
  assert.deepEqual(page.items[0]?.labels, [{ id: '50', name: 'bug' }])
  assert.equal(page.hasMore, false)
  assert.equal(backend.capabilities().guards.mergeHead, true)
})

test('forgejo_requires_actual_labels_and_typed_native_identity_in_read_responses', async t => {
  let body: unknown = issue
  const f = await forgejoPlatformFixture(t, (_request, response) => response.end(JSON.stringify(body)))
  const backend = await ForgejoBackend.connect({ owner: 'Owner', repository: 'Project', baseUrl: f.origin, credential: async () => 'fixture-secret' })
  const ref: BackendRef = { type: 'forgejo', instance: f.origin, project: 'owner/project', objectType: 'issue', nativeId: '101', nativeNumber: 7 }
  assert.equal((await backend.getTask(ref)).displayNumber, 7)
  body = { ...issue, labels: undefined }
  await assert.rejects(() => backend.getTask(ref), /service_unavailable/)
  body = { ...issue, id: 999 }
  await assert.rejects(() => backend.getTask(ref), /remote_conflict/)
  body = { ...issue, pull_request: { merged: true } }
  await assert.rejects(() => backend.getTask(ref), /invalid_request/)
  const before = f.requests.length
  await assert.rejects(() => backend.getTask({ ...ref, type: 'github' }), /invalid_request/)
  await assert.rejects(() => backend.getTask({ ...ref, objectType: 'pr' }), /invalid_request/)
  assert.equal(f.requests.length, before)
})

test('forgejo_pr_preserves_fork_identity_and_observes_a_native_merge_without_claiming_compliance', async t => {
  const f = await forgejoPlatformFixture(t, (_request, response) => response.end(JSON.stringify({ ...githubPull, merged: true, state: 'closed', merge_commit_sha: 'c'.repeat(40) })))
  const backend = await ForgejoBackend.connect({ owner: 'Owner', repository: 'Project', baseUrl: f.origin, credential: async () => 'fixture-secret' })
  const ref: BackendRef = { type: 'forgejo', instance: f.origin, project: 'owner/project', objectType: 'pr', nativeId: '202', nativeNumber: 7 }
  const pr = await backend.getPullRequest(ref)
  assert.equal(pr.source?.repository.project, 'contributor/fork')
  assert.equal(pr.target?.repository.project, 'owner/project')
  assert.notEqual(pr.source?.repository.nativeId, pr.target?.repository.nativeId)
  assert.equal(pr.mergeCommit, 'c'.repeat(40))
  assert.equal(pr.state, 'merged')
  assert.ok(!('compliance' in pr))
  assert.equal(backend.capabilities().guards.mergeTarget, false)
})
