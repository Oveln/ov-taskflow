import assert from 'node:assert/strict'
import test from 'node:test'
import { ForgejoBackend } from '../src/backends/forgejo/index.ts'
import { GitHubBackend } from '../src/backends/github/index.ts'
import type { NativePrMerge } from '../src/contracts/backend.ts'
import type { Command, CommandEnvelope } from '../src/contracts/commands.ts'
import { AppClient } from '../src/cli/client.ts'
import { digest } from '../src/domain/review.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import { startService } from '../src/server/lifecycle.ts'
import { repoFixture, scenario, unwrap } from './helpers.ts'
import { actor, config } from './local-fixture.ts'
import { forgejoPlatformFixture, githubIssue, githubPull, platformFixture, platformTime } from './platform-fixture.ts'

const head = githubPull.head.sha, base = githubPull.base.sha, mergeCommit = 'c'.repeat(40)
const marker = 'e'.repeat(64), markerLine = 'Taskflow-Operation: ' + marker
const options = { owner: 'Owner', repository: 'Project', credential: async () => 'fixture-secret', clock: { now: () => platformTime } }

for (const provider of ['github', 'forgejo'] as const) {
  test(provider + '_merge_checks_head_and_recovers_a_lost_receipt_only_with_exact_commit_evidence', async t => {
    const fixture = provider === 'github' ? platformFixture : forgejoPlatformFixture
    let effect: 'deny' | 'lose' | 'confirm' = 'deny'
    let merged = false, moveBase = true, commitUnavailable = false, writes = 0
    let parents = [base, head], message = 'Merge approved change\n\n' + markerLine + '\n'
    const f = await fixture(t, (request, response) => {
      const path = request.url
      if (path?.endsWith('/pulls/7/merge')) {
        writes++
        assert.equal(request.method, provider === 'github' ? 'PUT' : 'POST')
        request.setEncoding('utf8')
        let body = ''
        request.on('data', data => { body += data })
        request.on('end', () => {
          assert.deepEqual(JSON.parse(body), provider === 'github'
            ? { sha: head, merge_method: 'merge', commit_message: markerLine }
            : { Do: 'merge', head_commit_id: head, MergeMessageField: markerLine, force_merge: false, merge_when_checks_succeed: false, delete_branch_after_merge: false })
          if (effect === 'deny') { response.writeHead(409).end('{}'); return }
          merged = true
          if (effect === 'lose') { response.destroy(); return }
          response.writeHead(200).end(provider === 'github' ? JSON.stringify({ merged: true, sha: mergeCommit }) : '')
        })
      } else if (path?.endsWith('/issues/7/timeline?per_page=50')) {
        response.end(JSON.stringify([{ event: 'merged', commit_id: mergeCommit }]))
      } else if (path?.endsWith('/pulls/7')) {
        response.end(JSON.stringify({ ...githubPull, merged, state: merged ? 'closed' : 'open',
          merge_commit_sha: provider === 'github' ? undefined : merged ? mergeCommit : null,
          base: { ...githubPull.base, sha: merged ? mergeCommit : moveBase ? 'd'.repeat(40) : base },
        }))
      } else if (path?.endsWith('/git/commits/' + mergeCommit)) {
        if (commitUnavailable) { response.writeHead(404).end('{}'); return }
        const common = { sha: mergeCommit, parents: parents.map(sha => ({ sha })) }
        response.end(JSON.stringify(provider === 'github' ? { ...common, message } : { ...common, commit: { message } }))
      } else response.writeHead(404).end('{}')
    })
    const connect = () => provider === 'github' ? Promise.resolve(new GitHubBackend({ ...options, apiRoot: f.origin + '/' })) :
      ForgejoBackend.connect({ ...options, baseUrl: f.origin })
    const backend = await connect()
    assert.equal(backend.capabilities().guards.mergeHead, true)
    assert.equal(backend.capabilities().guards.mergeTarget, false)
    const merger = backend.pullRequestMerger!
    const ref = { type: provider, instance: f.origin, project: 'owner/project', objectType: 'pr' as const, nativeNumber: 7, nativeId: '202' }
    const pr = await backend.getPullRequest(ref)
    const input: NativePrMerge = { ref, source: pr.source!, target: { ...pr.target!, oid: base }, method: 'merge', marker }
    assert.equal((await merger.execute(input)).status, 'failed')
    assert.equal(writes, 0)
    moveBase = false
    assert.equal((await merger.execute(input)).status, 'failed')
    assert.equal(writes, 1)

    effect = 'lose'
    assert.equal((await merger.execute(input)).status, 'uncertain')
    assert.equal(writes, 2)
    const restarted = (await connect()).pullRequestMerger!
    parents = ['d'.repeat(40), head]
    assert.equal((await restarted.inspect(input)).status, 'uncertain')
    parents = [base, head]
    message = 'An unrelated merge'
    assert.equal((await restarted.inspect(input)).status, 'uncertain')
    message = markerLine
    assert.equal((await restarted.inspect(input)).evidence.mergeCommit, mergeCommit)
    assert.equal(writes, 2)

    merged = false
    effect = 'confirm'
    commitUnavailable = true
    assert.equal((await merger.execute(input)).status, 'uncertain', 'read failure after accepted write does not prove refusal')
    commitUnavailable = false
    assert.equal((await merger.inspect(input)).status, 'confirmed')
    assert.equal(writes, 3)
  })
}

test('native merge requires explicit target approval and recovers through the daemon without sending twice', async t => {
  const fixture = await repoFixture(t)
  const repository = await locateRepository(fixture.root)
  fixture.write('delivery.txt', 'reviewed content')
  const deliveryHead = fixture.commit('reviewed delivery')
  fixture.git(['reset', '--keep', fixture.base])
  const branch = 'ov-taskflow-tasks/task-1'
  let writes = 0, visible = false, message = '', issueClosed = false, closeWrites = 0
  let refuseClose = true
  const provider = await forgejoPlatformFixture(t, (request, response) => {
    if (request.url?.endsWith('/pulls/7/merge')) {
      writes++
      let raw = ''
      request.setEncoding('utf8')
      request.on('data', data => { raw += data })
      request.on('end', () => {
        const body = JSON.parse(raw) as { head_commit_id: string; MergeMessageField: string }
        assert.equal(body.head_commit_id, deliveryHead)
        message = body.MergeMessageField
        response.destroy()
      })
    } else if (request.url?.endsWith('/pulls/7')) {
      response.end(JSON.stringify({ ...githubPull, merged: visible, state: visible ? 'closed' : 'open',
        merge_commit_sha: visible ? mergeCommit : null,
        head: { ref: branch, sha: deliveryHead, repo: githubPull.base.repo },
        base: { ...githubPull.base, sha: visible ? mergeCommit : fixture.base },
      }))
    } else if (request.url?.endsWith('/git/commits/' + mergeCommit)) {
      response.end(JSON.stringify({ sha: mergeCommit, parents: [fixture.base, deliveryHead].map(sha => ({ sha })), commit: { message } }))
    } else if (request.method === 'PATCH' && request.url?.endsWith('/issues/7')) {
      closeWrites++
      if (refuseClose) { response.writeHead(403).end('{}'); return }
      issueClosed = true
      response.destroy()
    } else response.end(JSON.stringify({ ...githubIssue, state: issueClosed ? 'closed' : 'open', pull_request: null }))
  })
  const identity = { type: 'forgejo' as const, instance: provider.origin, project: 'owner/project' }
  const issue = { ...identity, objectType: 'issue' as const, nativeId: '101', nativeNumber: 7 }
  const pullRequest = { ...identity, objectType: 'pr' as const, nativeId: '202', nativeNumber: 7 }
  const target = { targetRef: 'refs/heads/main', baseOid: fixture.base }
  const policy = { ...config.workflow, designRequired: false, acceptanceRequired: false,
    nativeMerge: { method: 'merge' as const, targetGuard: 'refresh-only' as const } }
  await initializeProject(repository, { ...config, workflow: policy, backend: {
    type: 'forgejo', baseUrl: provider.origin, owner: 'Owner', repository: 'Project', credentialRef: 'fixture',
  } }, actor)
  const store = await GitProjectStore.open(repository)
  const inputs = scenario({ policy, task: { target }, stamp: { head: deliveryHead } }).facts.workflow
  const { stamp } = inputs
  const delivery = inputs.deliveries[stamp.revisionId!]!
  delivery.branch = branch
  delivery.baseOid = fixture.base
  delivery.head = deliveryHead
  const initial = await store.read()
  await store.transact(initial.tip, draft => {
    draft.workflows[inputs.taskKey] = inputs
    draft.managedNativeTasks = { '1': {
      taskId: 1, taskKey: inputs.taskKey, issue, pullRequest, target, acceptancePlanId: null, createdAt: platformTime,
      requirementsDigest: digest({ title: githubIssue.title, body: githubIssue.body }),
    } }
    draft.operations.publish = {
      operationId: 'publish', requestDigest: digest('publish'), taskId: 1, taskKey: inputs.taskKey, stamp,
      action: { actionId: 'publish', kind: 'publish_delivery', stamp, payload: {
        project: identity, taskRef: 'refs/heads/' + branch, targetRef: target.targetRef,
        head: deliveryHead, baseOid: fixture.base, expectedRemoteHead: null,
      } },
      target: { kind: 'branch', nativeRef: issue, branchRef: 'refs/heads/' + branch },
      state: 'confirmed', attempts: 1, lease: null, completion: 'confirmed', owner: actor.principalId,
      receipt: { status: 'confirmed', evidence: { source: 'git', detail: 'fixture push', observedAt: platformTime, evidenceLevel: 'operator-attested' } },
      createdAt: platformTime, updatedAt: platformTime,
    }
  })
  const options = { repository, clock: { now: () => platformTime }, remoteCredential: async () => 'fixture-secret' }
  let service = await startService(options)
  try {
    let client = new AppClient(service)
    const envelope = (requestId: string, command: Command): CommandEnvelope => ({ schemaVersion: 1, requestId, expectedVersion: stamp, command })
    const prepared = await client.execute(envelope('prepare', { kind: 'merge.prepare', taskId: 1 }))
    unwrap(prepared)
    const approval = prepared.projection?.needsDecision.find(item => item.kind === 'merge')
    assert.ok(approval?.nativeMergeTargetHash)
    const run = envelope('merge', { kind: 'merge.run', taskId: 1, decisionRequestId: approval.requestId })
    assert.equal((await client.execute(run)).ok, false)
    const decision = {
      kind: 'decision.record' as const, taskId: 1, requestId: approval.requestId,
      verdict: 'approved' as const, evidence: 'fixture operator approval', evidenceLevel: 'operator-attested' as const,
    }
    assert.equal((await client.execute(envelope('approve-without-target', decision))).ok, false)
    unwrap(await client.execute(envelope('approve', { ...decision, nativeMergeTargetHash: approval.nativeMergeTargetHash })))
    run.expectedVersion = (await store.read()).workflows[inputs.taskKey]!.stamp
    const accepted = await client.execute(run)
    const { operationId } = unwrap<{ operationId: string }>(accepted)
    assert.equal(writes, 1)
    assert.equal((await store.read()).operations[operationId]?.state, 'uncertain')
    await service.stop()
    visible = true
    service = await startService(options)
    client = new AppClient(service)
    assert.deepEqual(await client.execute(run), accepted)
    const operation = (await store.read()).operations[operationId]!
    assert.equal(operation.state, 'confirmed')
    assert.equal(operation.attempts, 1)
    assert.equal(operation.receipt?.evidence.mergeCommit, mergeCommit)
    assert.equal(writes, 1)
    const status = await client.query({ kind: 'status', taskId: 1, cursor: null, limit: 5 })
    assert.equal(status.projection?.workflowPhase, 'delivered')

    const close = { kind: 'control', taskId: 1, action: 'request_close', reason: 'verified delivery' } as const
    const closeEnvelope = { ...envelope('close-refused', close), expectedVersion: run.expectedVersion }
    const failedClose = unwrap<{ operationId: string }>(await client.execute(closeEnvelope))
    assert.equal((await store.read()).operations[failedClose.operationId]?.state, 'failed')
    assert.equal(writes, 1)
    assert.equal(closeWrites, 1)
    refuseClose = false
    const recoverClose = { ...closeEnvelope, requestId: 'close-with-lost-receipt' }
    const closeAccepted = await client.execute(recoverClose)
    const closeOperation = unwrap<{ operationId: string }>(closeAccepted)
    assert.equal((await store.read()).operations[closeOperation.operationId]?.state, 'uncertain')
    assert.deepEqual(await client.execute(recoverClose), closeAccepted)
    assert.equal((await store.read()).operations[closeOperation.operationId]?.state, 'confirmed')
    assert.equal(writes, 1)
    assert.equal(closeWrites, 2)
    const completed = await client.query({ kind: 'status', taskId: 1, cursor: null, limit: 5 })
    assert.equal(completed.projection?.workflowPhase, 'delivered')
    assert.equal(completed.projection?.nativeState, 'closed')
  } finally {
    await service.stop()
  }
})
