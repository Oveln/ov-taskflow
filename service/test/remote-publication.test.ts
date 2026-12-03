import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { pathToFileURL } from 'node:url'
import type { ProjectTarget } from '../src/contracts/backend.ts'
import type { CheckoutAttestation, Operation, VersionStamp } from '../src/contracts/model.ts'
import { checkoutAttestationBytes } from '../src/domain/checkout-evidence.ts'
import { digest } from '../src/domain/review.ts'
import { OperationJournal } from '../src/engine/operations.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { createBranchPublisher } from '../src/infrastructure/git/publication.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import { repoFixture, scenario } from './helpers.ts'
import { actor, config } from './local-fixture.ts'
import { forgejoPlatformFixture, githubIssue } from './platform-fixture.ts'
import { AppClient } from '../src/cli/client.ts'
import { startService } from '../src/server/lifecycle.ts'
import type { CommandEnvelope } from '../src/contracts/commands.ts'
import type { Command, CommandResult } from '../src/contracts/commands.ts'
import type { AssignmentPacket } from '../src/application/assignments.ts'
import { unwrap } from './helpers.ts'

const now = '2026-12-02T00:00:00.000Z'
const project: ProjectTarget = { type: 'github', instance: 'https://api.github.com', project: 'owner/project' }
const taskRef = 'refs/heads/ov-taskflow-tasks/task-1', targetRef = 'refs/heads/main'

function claimed(branch: { baseOid: string; head: string; expectedRemoteHead: string | null }): Operation {
  const stamp: VersionStamp = { taskVersion: 1, requirementsVersion: 1, feedbackVersion: 0, configRevision: 0, designHash: null, revisionId: 'delivery-1', head: branch.head, targetRef, baseOid: branch.baseOid }
  return {
    operationId: 'op-1', requestDigest: 'a'.repeat(64), taskId: 1, taskKey: 'task-1',
    action: { actionId: 'publish-1', kind: 'publish_delivery', stamp, payload: { project, taskRef, targetRef, ...branch } },
    stamp, target: { kind: 'branch', branchRef: taskRef, nativeRef: { ...project, objectType: 'issue', nativeId: '101', nativeNumber: 1 } },
    state: 'in_flight', attempts: 1, lease: { ownerInstanceId: 'executor-1', expiresAt: '2026-12-02T00:01:00.000Z' },
    receipt: null, owner: 'operator', createdAt: now, updatedAt: now,
  }
}

test('git_publication_uses_frozen_oid_ignores_repository_transport_rewrites_and_verifies_exact_ref', async t => {
  const fixture = await repoFixture(t, { name: 'remote-publication' }), repository = await locateRepository(fixture.root)
  const remote = await repoFixture(t), bare = join(remote.root, 'provider.git')
  fixture.git(['init', '--bare', bare])
  const url = pathToFileURL(bare).href
  fixture.git(['push', url, fixture.base + ':' + targetRef])
  fixture.git(['--git-dir=' + bare, 'symbolic-ref', 'HEAD', targetRef])
  fixture.git(['switch', '-c', taskRef.slice('refs/heads/'.length)])
  fixture.write('feature.txt', 'frozen')
  const frozen = fixture.commit('freeze')
  fixture.write('feature.txt', 'newer unapproved bytes')
  const latest = fixture.commit('advance local branch after freeze')
  fixture.git(['config', 'url.file:///ignored-publication.git.insteadOf', url])
  const observe = (ref: string) => fixture.git(['--git-dir=' + bare, 'rev-parse', ref])
  const publisher = createBranchPublisher(repository, { project, url, localFixture: true }, { now: () => now })
  const first = claimed({ baseOid: fixture.base, head: frozen, expectedRemoteHead: null })
  assert.equal((await publisher.inspect(first)).status, 'uncertain')
  assert.equal((await publisher.execute(first)).status, 'confirmed')
  assert.equal(observe(taskRef), frozen)
  assert.equal(observe(targetRef), fixture.base)
  assert.equal((await publisher.inspect(first)).status, 'confirmed')

  const moved = claimed({ baseOid: fixture.base, head: latest, expectedRemoteHead: null })
  assert.equal((await publisher.execute(moved)).status, 'failed')
  assert.equal(observe(taskRef), frozen)

  const refMismatch = structuredClone(moved)
  refMismatch.target.branchRef = targetRef
  await assert.rejects(publisher.execute(refMismatch), /publication must match/)
  await assert.rejects(publisher.execute({ ...moved, state: 'planned', attempts: 0, lease: null }), /persisted initial execution claim/)
  assert.equal(observe(taskRef), frozen)

  const second = claimed({ baseOid: fixture.base, head: latest, expectedRemoteHead: frozen })
  fixture.git(['--git-dir=' + bare, 'symbolic-ref', 'HEAD', taskRef])
  const denied = await publisher.execute(second)
  assert.equal(denied.status, 'failed')
  assert.match(denied.evidence.detail, /remote default branch/)
  assert.equal(observe(taskRef), frozen)
  fixture.git(['--git-dir=' + bare, 'symbolic-ref', 'HEAD', targetRef])
  writeFileSync(join(bare, 'hooks', 'post-receive'), '#!/bin/sh\ngit config uploadpack.hideRefs ' + taskRef + '\n', { mode: 0o755 })
  assert.equal((await publisher.execute(second)).status, 'uncertain', 'published ref is hidden from the initial receipt read')
  assert.equal(observe(taskRef), latest)
  assert.equal(observe(targetRef), fixture.base)
  fixture.git(['--git-dir=' + bare, 'config', '--unset', 'uploadpack.hideRefs'])
  const restarted = createBranchPublisher(repository, { project, url, localFixture: true }, { now: () => now })
  assert.equal((await restarted.inspect(second)).status, 'confirmed')
})

test('git_publication_does_not_overwrite_divergence_and_inconclusive_push_inspects_without_resending', async t => {
  const fixture = await repoFixture(t), repository = await locateRepository(fixture.root)
  const remote = await repoFixture(t), bare = join(remote.root, 'provider.git')
  fixture.git(['init', '--bare', bare])
  const url = pathToFileURL(bare).href
  fixture.git(['push', url, fixture.base + ':' + targetRef])
  fixture.git(['--git-dir=' + bare, 'symbolic-ref', 'HEAD', targetRef])
  fixture.git(['switch', '-c', 'feature-a'])
  fixture.write('tracked.txt', 'delivery A')
  const head = fixture.commit('delivery A')
  fixture.git(['switch', 'main'])
  fixture.write('tracked.txt', 'delivery B')
  const divergence = fixture.commit('delivery B')
  fixture.git(['push', url, divergence + ':' + taskRef])
  const observe = (ref: string) => fixture.git(['--git-dir=' + bare, 'rev-parse', ref])
  const publisher = createBranchPublisher(repository, { project, url, localFixture: true }, { now: () => now })
  assert.equal((await publisher.execute(claimed({ baseOid: fixture.base, head, expectedRemoteHead: divergence }))).status, 'failed')
  assert.equal(observe(taskRef), divergence)

  fixture.git(['--git-dir=' + bare, 'update-ref', '-d', taskRef, divergence])
  const hooks = join(bare, 'hooks')
  mkdirSync(hooks, { recursive: true })
  const counter = join(hooks, 'received')
  writeFileSync(join(hooks, 'pre-receive'), '#!/bin/sh\nprintf "called\\n" >> hooks/received\nexit 1\n', { mode: 0o755 })
  const claim = claimed({ baseOid: fixture.base, head, expectedRemoteHead: null })
  assert.equal((await publisher.execute(claim)).status, 'uncertain')
  assert.equal((await publisher.inspect(claim)).status, 'uncertain')
  assert.equal(fixture.git(['--git-dir=' + bare, 'for-each-ref', '--format=%(refname)', taskRef]), '')
  assert.equal(readFileSync(counter, 'utf8').trim(), 'called')

  assert.throws(() => createBranchPublisher(repository, { project, url: 'https://github.com/other/foreign.git', credential: async () => ({ username: 'operator', password: 'fixture' }) }, { now: () => now }), /configured provider repository/)
})

test('claimed_publication_recovers_from_a_reopened_git_ledger_and_blocks_an_unresolved_second_effect', async t => {
  const fixture = await repoFixture(t), repository = await locateRepository(fixture.root)
  const remote = await repoFixture(t), bare = join(remote.root, 'provider.git'), url = pathToFileURL(bare).href
  fixture.git(['init', '--bare', bare])
  fixture.git(['push', url, fixture.base + ':' + targetRef])
  fixture.git(['--git-dir=' + bare, 'symbolic-ref', 'HEAD', targetRef])
  fixture.git(['switch', '-c', taskRef.slice('refs/heads/'.length)])
  fixture.write('delivery.txt', 'approved by fixture')
  const head = fixture.commit('frozen delivery')
  const policy = { ...config.workflow, designRequired: false }
  await initializeProject(repository, { ...config, workflow: policy, backend: { type: 'github', owner: 'owner', repository: 'project', credentialRef: 'fixture' } }, actor)
  const store = await GitProjectStore.open(repository), initial = await store.read()
  const publication = claimed({ baseOid: fixture.base, head, expectedRemoteHead: null })
  await store.transact(initial.tip, draft => {
    const template = scenario({ policy, stamp: publication.stamp }).facts.workflow
    const revision = template.deliveries['revision-1']!
    template.deliveries = {
      [publication.stamp.revisionId!]: { ...revision, revisionId: publication.stamp.revisionId!, branch: taskRef.slice('refs/heads/'.length), head, targetRef, baseOid: fixture.base, policyDigest: digest(policy) },
    }
    draft.workflows['task-1'] = template
    draft.managedNativeTasks = { '1': { taskId: 1, taskKey: 'task-1', issue: publication.target.nativeRef!, pullRequest: null, target: { targetRef, baseOid: fixture.base }, acceptancePlanId: null, createdAt: now } }
    const planned: Operation = { ...publication, attempts: 0, state: 'planned', lease: null }
    draft.operations[planned.operationId] = planned
    draft.operations['op-2'] = { ...planned, operationId: 'op-2' }
  })
  writeFileSync(join(bare, 'hooks', 'post-receive'), '#!/bin/sh\nprintf "push\\n" >> hooks/published\ngit config uploadpack.hideRefs ' + taskRef + '\n', { mode: 0o755 })
  let id = 0
  const deps = { actor, clock: { now: () => now }, ids: { next: (prefix: string) => prefix + '-' + ++id } }
  const publisher = createBranchPublisher(repository, { project, url, localFixture: true }, deps.clock)
  const journal = new OperationJournal({ ...deps, store })
  assert.equal((await journal.runOperation('op-1', publisher)).status, 'uncertain')
  assert.equal((await journal.get('op-1')).state, 'uncertain')
  await assert.rejects(() => journal.runOperation('op-2', publisher), /another effect.*reconciled/)
  assert.equal((await journal.get('op-2')).attempts, 0)
  const reopened = await GitProjectStore.open(repository)
  const recovered = new OperationJournal({ ...deps, store: reopened })
  fixture.git(['--git-dir=' + bare, 'config', '--unset', 'uploadpack.hideRefs'])
  assert.equal((await recovered.runOperation('op-1', publisher)).status, 'confirmed')
  const receipt = await recovered.get('op-1')
  assert.equal(receipt.state, 'confirmed')
  assert.equal(receipt.attempts, 1)
  assert.equal(receipt.history?.length, 2)
  assert.equal(readFileSync(join(bare, 'hooks', 'published'), 'utf8').trim(), 'push')
})

test('native assignment produces a frozen delivery, publishes it once and synchronizes changed requirements', async t => {
  const fixture = await repoFixture(t), repository = await locateRepository(fixture.root)
  const remote = await repoFixture(t), bare = join(remote.root, 'provider.git'), url = pathToFileURL(bare).href
  fixture.git(['init', '--bare', bare])
  fixture.git(['push', url, fixture.base + ':' + targetRef])
  fixture.git(['--git-dir=' + bare, 'symbolic-ref', 'HEAD', targetRef])
  let closed = false, offline = false
  let movingIssueReads: number | null = null
  let title = githubIssue.title
  let prHead = '', prBody: string | null = null, prVisible = false, creates = 0
  let nativeJobAttempt = 1
  const pr = () => ({
    id: 44, number: 8, title: 'Taskflow PR', body: prBody, state: 'open', merged: false, draft: false,
    updated_at: now, merge_commit_sha: null,
    head: { ref: taskRef.slice('refs/heads/'.length), sha: prHead, repo: { id: 10, full_name: 'owner/project' } },
    base: { ref: 'main', sha: fixture.base, repo: { id: 10, full_name: 'owner/project' } },
  })
  const platform = await forgejoPlatformFixture(t, (request, response) => {
    if (offline) { response.writeHead(503); response.end('{}'); return }
    const path = new URL(request.url!, 'http://fixture').pathname
    if (path.endsWith('/pulls')) {
      if (request.method === 'POST') {
        creates++
        request.setEncoding('utf8')
        let body = ''
        request.on('data', chunk => { body += chunk })
        request.on('end', () => {
          prBody = (JSON.parse(body) as { body: string }).body
          response.destroy()
        })
      } else response.end(JSON.stringify(prVisible ? [pr()] : []))
      return
    }
    if (path.endsWith('/pulls/8')) { response.end(JSON.stringify(pr())); return }
    if (path.endsWith('/actions/runs')) {
      response.end(JSON.stringify({ workflow_runs: [{ id: 51, commit_sha: prHead, workflow_id: 'ci.yml', repository: { id: 10 }, trigger_user: { id: 9 }, started: now, stopped: now }] }))
      return
    }
    if (path.endsWith('/actions/runs/51/jobs')) {
      response.end(JSON.stringify([{ id: 52, run_id: 51, repo_id: 10, name: 'tests', attempt: nativeJobAttempt, status: 'success' }]))
      return
    }
    const moved = movingIssueReads !== null && ++movingIssueReads >= 2
    response.end(JSON.stringify({ ...githubIssue, title: moved ? 'Changed after admission' : title, state: closed ? 'closed' : 'open', pull_request: null }))
  })
  const nativeProject: ProjectTarget = { type: 'forgejo', instance: platform.origin, project: 'owner/project' }
  const keys = generateKeyPairSync('ed25519')
  const source = { provider: 'forgejo' as const, actorId: '9', workflowId: 'ci.yml' }
  const policy = { ...config.workflow, designRequired: true, checks: [{
    id: 'native-tests', source: 'remote' as const, requirement: {
      instance: platform.origin, project: nativeProject.project, kind: 'actions-job' as const, name: 'tests',
      trustedSource: source, revisionKind: 'head' as const, checkoutKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    },
  }] }
  await initializeProject(repository, { ...config, workflow: policy, backend: { type: 'forgejo', baseUrl: platform.origin, owner: 'owner', repository: 'project', credentialRef: 'fixture' } }, actor)
  const store = await GitProjectStore.open(repository)
  const clock = { now: () => now }
  const branchPublisher = createBranchPublisher(repository, { project: nativeProject, url, localFixture: true }, clock)
  const service = await startService({ repository, clock, remoteCredential: async () => 'fixture-secret', branchPublisher })
  try {
    const client = new AppClient(service)
    const adoption = await client.execute({ schemaVersion: 1, requestId: 'adopt-before-publish', expectedVersion: null, command: {
      kind: 'task.adopt', nativeRef: { ...nativeProject, objectType: 'issue', nativeId: '101', nativeNumber: 7 }, pullRequestRef: null, target: null, acceptance: null, policy: null,
    } })
    assert.equal(adoption.ok, true)
    const workflow = async () => (await store.read()).workflows['task-1']!
    let sequence = 0
    const call = async (command: Command, as = client): Promise<CommandResult> => as.execute({
      schemaVersion: 1, requestId: 'native-workflow-' + ++sequence, expectedVersion: (await workflow()).stamp, command,
    })
    const assign = async (role: 'design' | 'implement' | 'review', reviewerId: string | null = null) => {
      const sessionRef = { harness: 'fixture', installation: 'remote-publication', session: role }
      const prepared = unwrap<{ assignmentId: string; packet: AssignmentPacket }>(await call({
        kind: 'assignment.transition', action: 'prepare', taskId: 1, assignmentId: null, reviewerId, role, sessionRef, reason: null,
      }))
      assert.ok(prepared.packet.capability)
      const bound = new AppClient(service, prepared.packet.capability.secret)
      unwrap(await call({ kind: 'assignment.transition', action: 'ack', taskId: 1, assignmentId: prepared.assignmentId, reviewerId: null, role, sessionRef, reason: null }, bound))
      assert.equal((await bound.query({ kind: 'context', taskId: 1, assignmentId: prepared.assignmentId })).ok, true)
      return { bound, packet: prepared.packet }
    }
    const designer = await assign('design')
    unwrap(await call({ kind: 'design.submit', taskId: 1, content: 'Write delivery.txt and review its contents', evidenceLevel: 'assignment-scoped' }, designer.bound))
    const designDecision = Object.values((await workflow()).decisionRequests).find(item => item.kind === 'design' && item.state === 'pending')
    assert.ok(designDecision)
    unwrap(await call({ kind: 'decision.record', taskId: 1, requestId: designDecision.requestId, verdict: 'approved', evidence: 'fixture operator approved design', evidenceLevel: 'operator-attested' }))
    const implementer = await assign('implement')
    const cwd = join(repository.commonDir, 'ov-taskflow', 'workspaces', 'trees', digest(implementer.packet.workspaceId!).slice(0, 24))
    writeFileSync(join(cwd, 'delivery.txt'), 'synthetic delivery\n')
    fixture.git(['-C', cwd, 'add', 'delivery.txt'])
    fixture.git(['-C', cwd, 'commit', '-m', 'frozen delivery'])
    const head = fixture.git(['-C', cwd, 'rev-parse', 'HEAD'])
    prHead = head
    unwrap(await call({ kind: 'delivery.submit', taskId: 1, fixes: [] }, implementer.bound))
    const { stamp } = await workflow()
    assert.equal(stamp.head, head)
    const frozen = await store.read()
    assert.deepEqual(frozen.localTasks, {})
    assert.deepEqual(frozen.localPullRequests, {})
    assert.equal(fixture.git(['rev-parse', 'refs/ov-taskflow/revisions/' + digest(stamp.revisionId!) + '/head']), head)
    const envelope: CommandEnvelope = { schemaVersion: 1, requestId: 'publish-once', expectedVersion: stamp, command: { kind: 'delivery.publish', taskId: 1 } }
    closed = true
    const beforeClosed = await store.read(), rejected = await client.execute(envelope)
    assert.equal(rejected.ok ? null : rejected.error.code, 'remote_conflict')
    assert.equal((await store.read()).tip, beforeClosed.tip)
    closed = false
    movingIssueReads = 0
    const versionMoved = await client.execute({ ...envelope, requestId: 'publish-after-native-moves' })
    assert.equal(versionMoved.ok, true)
    if (!versionMoved.ok) throw new Error('moving issue fixture never reached admission')
    const movedOperationId = (versionMoved.data as { operationId: string }).operationId
    const movedReceipt = await client.query({ kind: 'operation', taskId: 1, operationId: movedOperationId })
    assert.equal(movedReceipt.ok && (movedReceipt.data as { state: string }).state, 'failed')
    assert.equal(fixture.git(['--git-dir=' + bare, 'for-each-ref', '--format=%(refname)', taskRef]), '')
    movingIssueReads = null
    writeFileSync(join(bare, 'hooks', 'post-receive'), '#!/bin/sh\nprintf "push\\n" >> hooks/published\ngit config uploadpack.hideRefs ' + taskRef + '\n', { mode: 0o755 })
    const accepted = await client.execute(envelope)
    assert.equal(accepted.ok, true, JSON.stringify(accepted))
    if (!accepted.ok) throw new Error('fixture publication was refused')
    const { operationId } = accepted.data as { operationId: string }
    const query = { kind: 'operation', taskId: 1, operationId } as const
    const beforeRecovery = await client.query(query)
    assert.equal(beforeRecovery.projection?.waitingFor, 'operation_uncertain')
    assert.equal(fixture.git(['--git-dir=' + bare, 'rev-parse', taskRef]), head)
    fixture.git(['--git-dir=' + bare, 'config', '--unset', 'uploadpack.hideRefs'])
    offline = true
    const requestCount = platform.requests.length
    assert.deepEqual(await client.execute(envelope), accepted)
    const recovered = await client.query(query)
    assert.equal(recovered.ok && (recovered.data as { state: string }).state, 'confirmed')
    assert.equal(platform.requests.length, requestCount)
    assert.equal(readFileSync(join(bare, 'hooks', 'published'), 'utf8').trim(), 'push')
    offline = false
    const prEnvelope: CommandEnvelope = { schemaVersion: 1, requestId: 'create-pr-once', expectedVersion: stamp, command: { kind: 'pull_request.publish', taskId: 1 } }
    const prAccepted = await client.execute(prEnvelope)
    assert.equal(prAccepted.ok, true, JSON.stringify(prAccepted))
    if (!prAccepted.ok) throw new Error('fixture PR publication was refused')
    const { operationId: prOperation } = prAccepted.data as { operationId: string }
    assert.equal(creates, 1)
    assert.match(prBody ?? '', /Refs #7/)
    assert.equal((await store.read()).managedNativeTasks?.['1']?.pullRequest, null)
    assert.deepEqual(await client.execute(prEnvelope), prAccepted)
    assert.equal(creates, 1)
    const duplicate = await client.execute({ ...prEnvelope, requestId: 'unsafe-second-create' })
    assert.equal(duplicate.ok ? null : duplicate.error.code, 'operation_uncertain')
    prVisible = true
    assert.deepEqual(await client.execute(prEnvelope), prAccepted)
    const linked = await store.read()
    assert.equal(creates, 1)
    assert.equal(linked.operations[prOperation]?.state, 'confirmed')
    assert.equal(linked.operations[prOperation]?.attempts, 1)
    assert.deepEqual(linked.managedNativeTasks?.['1']?.pullRequest, linked.operations[prOperation]?.receipt?.evidence.nativeRef)
    assert.equal(linked.managedNativeTasks?.['1']?.pullRequest?.nativeNumber, 8)
    const statusQuery = { kind: 'status', taskId: 1, cursor: null, limit: 1 } as const
    const status = await client.query(statusQuery)
    assert.equal(unwrap<{ nativePullRequest: { source: { oid: string } } }>(status).nativePullRequest.source.oid, head)
    prHead = 'd'.repeat(head.length)
    const movedPR = await client.query(statusQuery)
    assert.ok(movedPR.projection?.blockers.some(blocker => blocker.code === 'external_change'))
    assert.deepEqual(movedPR.projection?.nextActions, [])
    prHead = head
    const claim: CheckoutAttestation = {
      version: 1, instance: platform.origin, project: nativeProject.project, repositoryId: '10', pullRequestId: '44',
      checkId: '52', checkName: 'tests', source, runId: '51', attemptKind: 'job', attempt: 1,
      revisionKind: 'head', oid: head, sourceHead: head, targetHead: fixture.base,
    }
    const ciCommand = {
      kind: 'check.sync' as const, taskId: 1, revisionId: stamp.revisionId!, planId: 'current-check-plan', checkId: 'native-tests',
      attestation: { claim, signature: sign(null, checkoutAttestationBytes(claim), keys.privateKey).toString('base64url') },
    }
    const ciEnvelope: CommandEnvelope = { schemaVersion: 1, requestId: 'sync-native-evidence', expectedVersion: stamp, command: ciCommand }
    const readCI = await client.execute(ciEnvelope)
    unwrap(readCI)
    const verified = Object.values((await workflow()).checkAttempts).at(-1)!
    assert.equal(verified.state, 'passed')
    assert.equal(verified.nativeEvidenceVerdict, 'verified')
    assert.equal(verified.nativeEvidence?.testedRevision?.kind, 'head')
    assert.deepEqual(await client.execute(ciEnvelope), readCI)
    assert.equal(Object.keys((await workflow()).checkAttempts).length, 1)
    nativeJobAttempt = 2
    unwrap(await call(ciCommand))
    const rerun = Object.values((await workflow()).checkAttempts).at(-1)!
    assert.equal(rerun.state, 'error')
    assert.equal(rerun.nativeEvidenceVerdict, 'wrong_revision')
    assert.equal(rerun.nativeEvidence?.testedRevision?.kind, 'unknown')
    const reviewer = await assign('review', 'behavior')
    unwrap(await call({ kind: 'review.submit', taskId: 1, revisionId: stamp.revisionId!, verdict: 'approve', findings: [], resolutions: [], evidenceLevel: 'assignment-scoped' }, reviewer.bound))
    const nextClaim = { ...claim, attempt: nativeJobAttempt }
    unwrap(await call({ ...ciCommand, attestation: {
      claim: nextClaim, signature: sign(null, checkoutAttestationBytes(nextClaim), keys.privateKey).toString('base64url'),
    } }))
    assert.equal(Object.values((await workflow()).checkAttempts).at(-1)?.state, 'passed')
    title = 'Changed provider requirements'
    const refused = await call({ kind: 'feedback', taskId: 1, targetRole: 'implement', sourceRef: 'native-change-before-sync', rawText: 'review the new requirements' })
    assert.equal(refused.ok ? null : refused.error.code, 'stale_version')
    const next = unwrap<{ changed: boolean; stamp: VersionStamp }>(await call({ kind: 'task.sync', taskId: 1 }))
    assert.equal(next.changed, true)
    assert.equal(next.stamp.requirementsVersion, stamp.requirementsVersion + 1)
    assert.equal(next.stamp.head, null)
    assert.ok((await workflow()).deliveries[stamp.revisionId!])
    assert.deepEqual((await store.read()).localTasks, {})
  } finally {
    await service.stop()
  }
})
