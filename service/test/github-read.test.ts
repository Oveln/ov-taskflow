import assert from 'node:assert/strict'
import test from 'node:test'
import { GitHubBackend } from '../src/backends/github/index.ts'
import type { BackendRef } from '../src/contracts/model.ts'
import { githubIssue, githubPull, platformFixture, platformTime } from './platform-fixture.ts'

test('github_discovery_filters_pull_requests_and_keeps_native_ids_distinct_from_display_numbers', async t => {
  const f = await platformFixture(t, (request, response) => {
    assert.equal(request.headers.authorization, 'Bearer fixture-secret')
    assert.equal(request.headers['x-github-api-version'], '2026-03-10')
    response.setHeader('content-type', 'application/json')
    const secondPage = new URL(request.url!, 'http://fixture').searchParams.get('page') === '2'
    if (!secondPage) response.setHeader('link', '</repos/Owner/Project/issues?state=open&per_page=2&page=2>; rel="next"')
    response.end(JSON.stringify(secondPage ? [{ ...githubIssue, id: 103, number: 9 }] : [githubIssue, { ...githubIssue, id: 102, number: 8, pull_request: {} }]))
  })
  const backend = new GitHubBackend({ owner: 'Owner', repository: 'Project', credential: async () => 'fixture-secret', apiRoot: f.origin + '/', clock: { now: () => platformTime } })
  const query = { project: { type: 'github' as const, instance: f.origin, project: 'owner/project' }, state: 'open' as const, limit: 2, cursor: null }
  const first = await backend.listTasks(query)
  assert.equal(first.items.length, 1)
  assert.equal(first.items[0]?.ref.nativeId, '101')
  assert.equal(first.items[0]?.ref.nativeNumber, 7)
  assert.deepEqual(first.items[0]?.labels, [{ id: '50', name: 'bug' }])
  assert.ok(first.hasMore && first.cursor)
  assert.equal((await backend.listTasks({ ...query, cursor: first.cursor })).items[0]?.ref.nativeId, '103')
  assert.equal(f.requests.length, 2)
  assert.ok(f.requests.every(request => request.method === 'GET'))
  assert.equal(backend.capabilities().taskMutation, true)
  assert.equal(backend.capabilities().conditionalUpdate, false)
  assert.equal(backend.capabilities().guards.taskUpdate, 'refresh-only')
})

test('github_reads_require_exact_typed_native_identity_and_never_treat_a_pr_as_an_issue', async t => {
  let responseBody: unknown = githubIssue
  const f = await platformFixture(t, (_request, response) => { response.setHeader('etag', '"get-only-validator"'); response.end(JSON.stringify(responseBody)) })
  const backend = new GitHubBackend({ owner: 'Owner', repository: 'Project', credential: async () => 'fixture-secret', apiRoot: f.origin + '/' })
  const ref: BackendRef = { type: 'github', instance: f.origin, project: 'owner/project', objectType: 'issue', nativeId: '101', nativeNumber: 7 }
  const observed = await backend.getTask(ref)
  assert.equal(observed.title, githubIssue.title)
  const later = await backend.getTask(ref)
  assert.equal(later.revision, observed.revision)
  responseBody = { ...githubIssue, body: 'Externally edited requirement' }
  assert.notEqual((await backend.getTask(ref)).revision, observed.revision)
  responseBody = { ...githubIssue, id: 999 }
  await assert.rejects(() => backend.getTask(ref), /remote_conflict/)
  responseBody = { ...githubIssue, pull_request: {} }
  await assert.rejects(() => backend.getTask(ref), /invalid_request/)
  const before = f.requests.length
  for (const changed of [{ objectType: 'pr' as const }, { instance: 'https://another.invalid' }, { project: 'other/project' }, { nativeNumber: undefined }]) {
    await assert.rejects(() => backend.getTask({ ...ref, ...changed }), /invalid_request/)
  }
  assert.equal(f.requests.length, before)
})

test('github_pr_observations_bind_fork_source_and_target_repositories_refs_and_oids', async t => {
  let responseBody: unknown = githubPull
  const f = await platformFixture(t, (request, response) => response.end(JSON.stringify(request.url?.includes('/timeline?') ? [] : responseBody)))
  const backend = new GitHubBackend({ owner: 'Owner', repository: 'Project', credential: async () => 'fixture-secret', apiRoot: f.origin + '/' })
  const ref: BackendRef = { type: 'github', instance: f.origin, project: 'owner/project', objectType: 'pr', nativeId: '202', nativeNumber: 7 }
  const pr = await backend.getPullRequest(ref)
  assert.equal(pr.source?.repository.project, 'contributor/fork')
  assert.equal(pr.source?.repository.nativeId, '20')
  assert.equal(pr.target?.repository.nativeId, '10')
  assert.equal(pr.source?.oid, githubPull.head.sha)
  assert.equal(pr.target?.oid, githubPull.base.sha)
  assert.equal(pr.source?.ref, 'refs/heads/feature')
  assert.equal(pr.target?.ref, 'refs/heads/main')
  assert.equal(pr.mergeCommit, null)
  responseBody = { ...githubPull, head: { ...githubPull.head, repo: null } }
  await assert.rejects(() => backend.getPullRequest(ref), /capability_missing/)
  responseBody = { ...githubPull, base: { ...githubPull.base, repo: { id: 99, full_name: 'other/project' } } }
  await assert.rejects(() => backend.getPullRequest(ref), /remote_conflict/)
  responseBody = { ...githubPull, merged: true, state: 'closed', merge_commit_sha: 'c'.repeat(40) }
  const merged = await backend.getPullRequest(ref)
  assert.equal(merged.state, 'merged')
  assert.equal(merged.mergeCommit, 'c'.repeat(40))
  responseBody = { ...githubPull, merged: true, state: 'closed', merge_commit_sha: undefined }
  const withoutCommit = await backend.getPullRequest(ref)
  assert.equal(withoutCommit.state, 'merged')
  assert.equal(withoutCommit.mergeCommit, null)
  assert.ok(!('compliance' in withoutCommit))
})

test('github_pagination_cannot_read_another_repository_or_remove_the_native_state_filter', async t => {
  const f = await platformFixture(t, (_request, response) => response.end('[]'))
  const backend = new GitHubBackend({ owner: 'Owner', repository: 'Project', credential: async () => 'fixture-secret', apiRoot: f.origin + '/' })
  const query = { project: { type: 'github' as const, instance: f.origin, project: 'owner/project' }, state: 'open' as const, limit: 2, cursor: 'repos/other/project/issues?state=open&per_page=2&page=2' }
  await assert.rejects(() => backend.listTasks(query), /remote_http_refused/)
  await assert.rejects(() => backend.listTasks({ ...query, cursor: 'repos/Owner/Project/issues?per_page=2&page=2' }), /remote_http_refused/)
  assert.equal(f.requests.length, 0)
})

test('github_canonical_id_link_is_resolved_back_to_the_configured_repository_path', async t => {
  const f = await platformFixture(t, (request, response) => {
    if (!request.url?.includes('page=2')) response.setHeader('Link', '</repositories/55/issues?state=all&per_page=1&after=opaque%3D&page=2>; rel="next"')
    response.end(JSON.stringify([githubIssue]))
  })
  const backend = new GitHubBackend({ owner: 'Owner', repository: 'Project', credential: async () => 'fixture-secret', apiRoot: f.origin + '/' })
  const query = { project: { type: 'github' as const, instance: f.origin, project: 'owner/project' }, state: 'all' as const, limit: 1, cursor: null }
  const first = await backend.listTasks(query)
  assert.ok(first.cursor?.includes('/repos/Owner/Project/issues?'))
  const second = await backend.listTasks({ ...query, cursor: first.cursor })
  assert.equal(second.cursor, null)
  assert.ok(f.requests.every(request => request.path.startsWith('/repos/Owner/Project/issues?')))
  await assert.rejects(() => backend.listTasks({ ...query, cursor: '/repositories/55/issues?state=all&per_page=1&after=opaque&page=2' }), /remote_http_refused/)
  assert.equal(f.requests.length, 2)
})

test('github_pr_creation_refuses_an_occupied_branch_and_reconciles_only_exact_marked_evidence', async t => {
  let body = 'An independently created PR', creates = 0, visible = true, wrongTarget = false
  const branch = 'ov-taskflow-tasks/task-1'
  const pull = () => ({
    ...githubPull, body,
    head: { ...githubPull.head, ref: branch, repo: githubPull.base.repo },
    base: { ...githubPull.base, sha: wrongTarget ? 'd'.repeat(40) : githubPull.base.sha },
  })
  const f = await platformFixture(t, (request, response) => {
    if (request.method === 'POST') {
      creates++
      request.setEncoding('utf8')
      let raw = ''
      request.on('data', chunk => { raw += chunk })
      request.on('end', () => {
        body = (JSON.parse(raw) as { body: string }).body
        visible = true
        response.writeHead(201)
        response.end(JSON.stringify(pull()))
      })
    } else if (request.url?.endsWith('/pulls/7')) {
      response.end(JSON.stringify(pull()))
    } else {
      response.end(JSON.stringify(visible ? [pull()] : []))
    }
  })
  const backend = new GitHubBackend({ owner: 'Owner', repository: 'Project', credential: async () => 'fixture-secret', apiRoot: f.origin + '/' })
  const input = {
    project: { type: 'github' as const, instance: f.origin, project: 'owner/project' },
    taskRef: 'refs/heads/' + branch, targetRef: 'refs/heads/main', head: githubPull.head.sha, baseOid: githubPull.base.sha,
    marker: 'a'.repeat(64), issueNumber: 1, title: 'Publish fixture', existing: null,
  }
  const writer = backend.pullRequestWriter
  assert.equal((await writer.publish(input)).status, 'failed')
  assert.equal(creates, 0)
  assert.equal((await writer.inspect(input)).status, 'uncertain')
  visible = false
  wrongTarget = true
  assert.equal((await writer.publish(input)).status, 'uncertain')
  assert.equal(creates, 1)
  assert.equal((await writer.inspect(input)).status, 'uncertain')
  wrongTarget = false
  const confirmed = await writer.inspect(input)
  assert.equal(confirmed.status, 'confirmed')
  assert.equal(confirmed.evidence.nativeRef?.nativeNumber, 7)
  assert.equal(creates, 1)
})
