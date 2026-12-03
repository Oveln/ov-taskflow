import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createApplication } from '../src/application/service.ts'
import { digest } from '../src/domain/review.ts'
import { applicationFixture, scenario } from './helpers.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import type { VerifiedWorkspace } from '../src/contracts/commands.ts'
import type { AcceptancePlan, AcceptanceRun, Artifact, VersionStamp } from '../src/contracts/model.ts'
import { ACCEPTANCE_FRESHNESS_MS, validateAcceptance } from '../src/domain/acceptance.ts'

const time = '2026-11-30T12:00:00Z'
const head = 'a'.repeat(40)
const stamp: VersionStamp = { taskVersion: 4, requirementsVersion: 2, feedbackVersion: 1, configRevision: 1, designHash: null, revisionId: 'delivery', head, targetRef: 'refs/heads/main', baseOid: 'b'.repeat(40) }
const workspace: VerifiedWorkspace = { workspaceId: 'acceptance-area', taskId: 1, taskKey: 'task-1', role: 'acceptance', cwd: 'verified-worktree', commonDir: 'verified-repo', branch: null, head, stamp }
const plan: AcceptancePlan = { planId: 'plan', taskKey: 'task-1', kind: 'web-app', deliverableEvidence: 'preview', demoCommand: 'npm start', environment: null, checklist: ['Open preview'], frozenAt: time }
const run: AcceptanceRun = { runId: 'run', taskKey: plan.taskKey, planId: plan.planId, revisionId: 'delivery', head, workspaceId: workspace.workspaceId, stamp, policyDigest: 'c'.repeat(64), artifactIds: [], addressOrCommand: 'http://127.0.0.1:8080', hostJobRef: 'host-job', state: 'running', evidenceLevel: 'operator-attested', submittedAt: time, updatedAt: time }
const artifact: Artifact = { artifactId: 'output', taskKey: plan.taskKey, mediaType: 'text/plain', storageRef: 'output.txt', hash: 'd'.repeat(64), bytes: 7, createdAt: time }
const facts = { stamp, policyDigest: run.policyDigest!, artifacts: [artifact], now: Date.parse(time) }

test('web_material_requires_a_current_address_and_a_host_job_reference', () => {
  assert.deepEqual(validateAcceptance(plan, run, workspace, facts), { valid: true })
  for (const change of [{ hostJobRef: null }, { addressOrCommand: 'npm start' }, { addressOrCommand: 'http://name:password@localhost' }, { state: 'stopped' as const }]) {
    const result = validateAcceptance(plan, { ...run, ...change }, workspace, facts)
    assert.ok(!result.valid)
    assert.equal(result.reason, 'missing_evidence')
  }
})

test('material_for_a_different_head_or_workspace_and_expired_material_cannot_be_approved', () => {
  for (const change of [{ head: 'e'.repeat(40) }, { workspaceId: 'different-area' }]) {
    const result = validateAcceptance(plan, { ...run, ...change }, workspace, facts)
    assert.ok(!result.valid)
    assert.equal(result.reason, 'stale_version')
  }
  const result = validateAcceptance(plan, run, workspace, { ...facts, now: facts.now + ACCEPTANCE_FRESHNESS_MS + 1 })
  assert.ok(!result.valid)
  assert.equal(result.reason, 'expired')
})

test('non_web_material_requires_verified_artifacts_for_the_current_task', () => {
  const cli = { ...plan, kind: 'cli' as const }
  const cliRun = { ...run, addressOrCommand: 'ov-taskflow status', artifactIds: ['output'], hostJobRef: null }
  assert.deepEqual(validateAcceptance(cli, cliRun, workspace, facts), { valid: true })
  for (const artifacts of [[], [{ ...artifact, taskKey: 'another-task' }]]) {
    const result = validateAcceptance(cli, cliRun, workspace, { ...facts, artifacts })
    assert.ok(!result.valid)
    assert.equal(result.reason, 'missing_evidence')
  }
})

test('application binds the decision to actual artifacts and invalidates expired or stopped acceptance', async t => {
  const f = await applicationFixture(t, { designRequired: false })
  f.repo.git(['checkout', '-b', 'acceptance-delivery'])
  f.repo.write('demo.txt', 'deliverable\n')
  const deliveryHead = f.repo.commit('delivery for acceptance')
  const before = await f.store.read()
  await f.store.transact(before.tip, draft => {
    const task = draft.localTasks['1']!
    const initial = draft.workflows[task.taskKey]!
    const deliveryStamp = { ...initial.stamp, revisionId: 'revision-1', head: deliveryHead }
    const workflow = scenario({ task, policy: draft.config.workflow, stamp: deliveryStamp }).facts.workflow
    workflow.deliveries['revision-1']!.baseOid = task.target.baseOid
    workflow.deliveries['revision-1']!.head = deliveryHead
    workflow.deliveries['revision-1']!.branch = 'acceptance-delivery'
    const frozen = { ...plan, kind: 'cli' as const, taskKey: task.taskKey, frozenAt: f.now }
    task.acceptancePlanId = frozen.planId
    workflow.acceptancePlans[frozen.planId] = frozen
    draft.workflows[task.taskKey] = workflow
  })
  const area = await f.prepare('acceptance')
  const contents = 'verified CLI output\n', hash = digest(contents)
  const root = join(area.commonDir, 'ov-taskflow', 'artifacts')
  mkdirSync(root, { recursive: true })
  const path = join(root, hash)
  writeFileSync(path, 'wrong artifact bytes\n')
  const submission = {
    taskId: 1, planId: plan.planId, revisionId: 'revision-1', head: deliveryHead,
    workspaceId: area.workspaceId, state: 'running', addressOrCommand: 'ov-taskflow status',
    hostJobRef: null, evidenceLevel: 'operator-attested',
    artifacts: [{ storageRef: 'sha256/' + hash, hash, mediaType: 'text/plain', bytes: Buffer.byteLength(contents) }],
  }
  const invalid = await f.call('acceptance.submit', submission)
  assert.ok(!invalid.ok)
  assert.equal(invalid.error.code, 'invalid_request')
  assert.deepEqual((await f.workflow()).decisionRequests, {})
  writeFileSync(path, contents)
  const accepted = await f.call('acceptance.submit', submission)
  assert.ok(accepted.ok)
  assert.equal(accepted.projection.workflowPhase, 'awaiting_acceptance')
  const decisionId = accepted.projection.needsDecision[0]?.requestId
  assert.ok(decisionId)
  let clockNow = new Date(Date.parse(f.now) + ACCEPTANCE_FRESHNESS_MS + 1).toISOString()
  const application = createApplication({ ...f.deps, clock: { now: () => clockNow }, workspace: f.workspace, executor: null, backends: { get: () => { throw new Error('unused') } } })
  const status = await application.query({ kind: 'status', taskId: 1, cursor: null, limit: 1 }, f.lead)
  assert.ok(status.ok)
  assert.deepEqual(status.projection.needsDecision, [])
  const decision = {
    schemaVersion: 1 as const, expectedVersion: (await f.workflow()).stamp, requestId: 'expired-decision',
    command: { kind: 'decision.record' as const, taskId: 1, requestId: decisionId, verdict: 'approved' as const, evidence: 'user accepted', evidenceLevel: 'operator-attested' as const },
  }
  const expired = await application.execute(decision, f.lead)
  assert.ok(!expired.ok)
  assert.equal(expired.error.code, 'stale_version')
  clockNow = f.now
  writeFileSync(path, Buffer.alloc(Buffer.byteLength(contents), 88))
  const modified = await application.execute(decision, f.lead)
  assert.ok(!modified.ok)
  assert.equal(modified.error.code, 'stale_version')
  writeFileSync(path, contents)
  const stopped = await f.call('acceptance.submit', { ...submission, state: 'stopped' })
  assert.ok(stopped.ok)
  assert.equal(stopped.projection.workflowPhase, 'awaiting_acceptance_material')
  assert.deepEqual(stopped.projection.needsDecision, [])
  const afterStop = await application.execute(decision, f.lead)
  assert.ok(!afterStop.ok)
  assert.equal(afterStop.error.code, 'stale_version')
})
