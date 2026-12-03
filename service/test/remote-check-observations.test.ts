import assert from 'node:assert/strict'
import test from 'node:test'
import { ForgejoBackend } from '../src/backends/forgejo/index.ts'
import { GitHubBackend } from '../src/backends/github/index.ts'
import type { BackendRef } from '../src/contracts/model.ts'
import { githubPull, forgejoPlatformFixture, platformFixture, platformTime } from './platform-fixture.ts'

const head = githubPull.head.sha, clock = { now: () => platformTime }, credential = async () => 'fixture-secret'
function prRef(type: 'github' | 'forgejo', instance: string): BackendRef {
  return { type, instance, project: 'owner/project', objectType: 'pr', nativeId: '202', nativeNumber: 7 }
}

test('github_checks_follow_pinned_repo_pagination_and_preserve_unknown_checkout', async t => {
  const check = {
    id: 300, name: 'tests', head_sha: head, status: 'completed', conclusion: 'success',
    app: { id: 42 }, check_suite: { id: 50 }, started_at: platformTime, completed_at: platformTime,
  }
  let badRepository = false
  const collection = '/commits/' + head + '/check-runs?filter=all&per_page=50'
  const fixture = await platformFixture(t, (request, response) => {
    if (request.url?.endsWith('/pulls/7')) { response.end(JSON.stringify(githubPull)); return }
    const isFirst = request.url === '/repos/Owner/Project' + collection
    if (isFirst) response.setHeader('Link', '</repositories/' + (badRepository ? '999' : '10') + collection + '&page=2>; rel="next"')
    response.end(JSON.stringify({ check_runs: isFirst ? [check] : [
      { ...check, id: 301, head_sha: githubPull.base.sha },
      { ...check, id: 302, status: 'in_progress', conclusion: null },
    ] }))
  })
  const backend = new GitHubBackend({ owner: 'Owner', repository: 'Project', apiRoot: fixture.origin + '/', credential, clock })
  const ref = prRef('github', fixture.origin)
  assert.equal(backend.capabilities().checksQuery, true)
  const checks = await backend.getChecks(ref, head)
  assert.deepEqual(checks.map(check => [check.id, check.status]), [['300', 'completed'], ['302', 'in_progress']])
  assert.deepEqual(checks[0]?.observation, { kind: 'github-check-run', appId: '42', suiteId: '50' })
  assert.deepEqual(checks[0]?.testedRevision, { kind: 'unknown' })
  assert.equal(checks[0]?.provenance, undefined)
  assert.equal(fixture.requests.at(-1)?.path, '/repos/Owner/Project' + collection + '&page=2')
  await assert.rejects(() => backend.getChecks(ref, githubPull.base.sha), /remote_conflict/)
  assert.equal(fixture.requests.at(-1)?.path, '/repos/Owner/Project/pulls/7')
  badRepository = true
  await assert.rejects(() => backend.getChecks(ref, head), /remote_http_refused/)
})

test('forgejo_checks_bind_native_run_and_repository_without_inventing_a_run_attempt', async t => {
  const run = {
    id: 365, commit_sha: head, workflow_id: 'ci.yml', repository: { id: 10 },
    trigger_user: { id: 4 }, started: platformTime, stopped: platformTime,
  }
  let foreignJob = false
  const fixture = await forgejoPlatformFixture(t, (request, response) => {
    if (request.url?.endsWith('/pulls/7')) { response.end(JSON.stringify(githubPull)); return }
    if (request.url?.endsWith('/actions/runs?head_sha=' + head + '&limit=50')) {
      response.end(JSON.stringify({ workflow_runs: [run, { ...run, id: 367, commit_sha: githubPull.base.sha }] }))
      return
    }
    if (request.url?.endsWith('/actions/runs/365/jobs')) {
      response.end(JSON.stringify([{ id: 849, name: 'tests', status: 'success', attempt: 2, run_id: foreignJob ? 367 : 365, repo_id: 10 }]))
      return
    }
    response.writeHead(404).end()
  })
  const backend = await ForgejoBackend.connect({ owner: 'Owner', repository: 'Project', baseUrl: fixture.origin, credential, clock })
  assert.equal(backend.capabilities().checksQuery, true)
  const ref = prRef('forgejo', fixture.origin)
  const checks = await backend.getChecks(ref, head)
  assert.equal(checks.length, 1)
  assert.equal(checks[0]?.conclusion, 'success')
  assert.deepEqual(checks[0]?.observation, { kind: 'forgejo-actions-job', runId: '365', workflowId: 'ci.yml', actorId: '4', jobAttempt: 2 })
  assert.deepEqual(checks[0]?.testedRevision, { kind: 'unknown' })
  assert.equal(checks[0]?.provenance, undefined)
  assert.ok(fixture.requests.every(request => !request.path.includes('/367/jobs')))
  foreignJob = true
  await assert.rejects(() => backend.getChecks(ref, head), /remote_conflict/)
})

test('github_check_provenance_requires_the_current_run_attempt_and_matching_suite_workflow_and_repo', async t => {
  let activeAttempt = 2, suiteId = 50
  const check = {
    id: 300, name: 'tests', head_sha: head, status: 'completed', conclusion: 'success',
    app: { id: 42 }, check_suite: { id: 50 }, started_at: platformTime, completed_at: platformTime,
  }
  const f = await platformFixture(t, (request, response) => {
    if (request.url?.endsWith('/pulls/7')) { response.end(JSON.stringify(githubPull)); return }
    if (request.url?.includes('/check-runs?')) { response.end(JSON.stringify({ check_runs: [check] })); return }
    if (request.url?.endsWith('/actions/jobs/300')) {
      response.end(JSON.stringify({ ...check, run_id: 401, run_attempt: 2 }))
      return
    }
    if (request.url?.endsWith('/actions/runs/401')) {
      response.end(JSON.stringify({ id: 401, head_sha: head, run_attempt: activeAttempt, workflow_id: 51, check_suite_id: suiteId, repository: { id: 10 } }))
      return
    }
    response.writeHead(404).end()
  })
  const backend = new GitHubBackend({ owner: 'Owner', repository: 'Project', apiRoot: f.origin + '/', credential, clock })
  const ref = prRef('github', f.origin)
  const requirement = {
    instance: f.origin, project: 'owner/project', kind: 'check-run' as const, name: 'tests',
    trustedSource: { provider: 'github' as const, appId: '42', workflowId: '51' }, revisionKind: 'head' as const,
  }
  const [observed] = await backend.getChecks(ref, head, requirement, githubPull.base.sha)
  assert.deepEqual(observed?.provenance, {
    instance: f.origin, project: 'owner/project', kind: 'check-run', source: requirement.trustedSource,
    repositoryId: '10', pullRequestId: '202', runId: '401', runAttempt: 2,
  })
  assert.deepEqual(observed?.testedRevision, { kind: 'unknown' })
  activeAttempt = 3
  assert.deepEqual(await backend.getChecks(ref, head, requirement), [])
  suiteId = 99
  await assert.rejects(() => backend.getChecks(ref, head, requirement), /remote_conflict/)
})
