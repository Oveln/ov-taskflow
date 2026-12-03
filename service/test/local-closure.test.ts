import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { ActorContext, Role } from '../src/contracts/model.ts'
import type { Command, CommandEnvelope } from '../src/contracts/commands.ts'
import { createApplication } from '../src/application/service.ts'
import { createAssignmentService } from '../src/application/assignments.ts'
import { currentStamp, factsFromSnapshot } from '../src/domain/workflow.ts'
import { digest } from '../src/domain/review.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { WorkspaceManager } from '../src/infrastructure/workspaces.ts'
import { CheckRunner } from '../src/infrastructure/checks.ts'
import { CapabilityStore } from '../src/server/auth.ts'
import { fileProcess } from './process-fixture.ts'
import { actor as lead, config } from './local-fixture.ts'
import { privateDirectoryFixture, repoFixture, unwrap } from './helpers.ts'

test('local lifecycle verifies design, delivery, reviews, process checks, acceptance, approved merge and restart', async t => {
  const repo = await repoFixture(t)
  const repository = await locateRepository(repo.root)
  const configuration = structuredClone(config)
  configuration.workflow.checks = [{ id: 'feature', source: 'local', argv: [process.execPath, '-e', "require('node:assert/strict').equal(require('node:fs').readFileSync('feature.txt','utf8').trim(),'ready')"] }]
  await initializeProject(repository, configuration, lead)
  const store = await GitProjectStore.open(repository)
  let sequence = 0
  const clock = { now: () => '2026-12-02T00:00:00Z' }
  const ids = { next: (prefix: string) => prefix + '-' + ++sequence }
  const deps = { repository, store, clock, ids }
  const workspace = new WorkspaceManager(deps)
  const runner = new CheckRunner(deps)
  t.after(() => runner.dispose())
  const appDeps = { ...deps, workspace, executor: runner, backends: { get: () => { throw new Error('local test') } } }
  const app = createApplication(appDeps)
  const capabilities = new CapabilityStore({ directory: privateDirectoryFixture(t, 'closure', repository.commonDir), trustedRoot: repo.root, clock, ids, secrets: { nextSecret: () => 'closure-' + ++sequence + '-' + 'x'.repeat(40) } })
  const assignments = createAssignmentService({ ...deps, workspace, capabilities, execute: app.execute })
  async function envelope(command: Command): Promise<CommandEnvelope> {
    const snapshot = await store.read(), task = snapshot.localTasks['1'], workflow = task && snapshot.workflows[task.taskKey]
    return { schemaVersion: 1, requestId: ids.next('request'), expectedVersion: task && workflow ? currentStamp(task, factsFromSnapshot(snapshot, task, workflow, Date.parse(clock.now()))) : null, command }
  }
  async function call(command: Command, actor: ActorContext = lead) { return app.execute(await envelope(command), actor) }
  async function workflow() { const s = await store.read(); return s.workflows[s.localTasks['1']!.taskKey]! }
  async function role(role: Exclude<Role, 'coordinator'>, reviewerId: string | null = null) {
    const packet = await assignments.prepareAssignment(1, role, lead, { reviewerId, sessionRef: { harness: 'fixture', installation: 'closure-test', session: role + (reviewerId ?? '') } })
    assert.ok(packet.capability)
    assert.ok(packet.workspaceId)
    const actor = await capabilities.verify(packet.capability.secret)
    unwrap(await assignments.ackAssignment({ taskId: 1, assignmentId: packet.assignmentId }, actor))
    const area = await workspace.verify(packet.workspaceId, packet.stamp)
    return { actor, packet, area }
  }
  async function approve(kind: 'design' | 'acceptance' | 'merge') {
    const request = Object.values((await workflow()).decisionRequests).find(r => r.kind === kind && r.state === 'pending')
    assert.ok(request, kind + ' decision must exist')
    unwrap(await call({ kind: 'decision.record', taskId: 1, requestId: request.requestId, verdict: 'approved', evidence: 'explicit test operator approval', evidenceLevel: 'operator-attested', ...(request.mergeTarget ? { targetWorktreeId: request.mergeTarget.worktreeId } : {}) }))
    return request
  }

  unwrap(await call({ kind: 'task.create', title: 'CLI feature', body: 'Deliver feature.txt with ready', target: null, policy: null, acceptance: { kind: 'cli', deliverableEvidence: 'captured CLI output', demoCommand: 'node feature-check.js', environment: null, checklist: ['Output is ready'] } }))
  const designer = await role('design')
  unwrap(await call({ kind: 'design.submit', taskId: 1, content: 'Write the feature and verify its exact contents', evidenceLevel: 'assignment-scoped' }, designer.actor))
  await approve('design')
  const implementer = await role('implement')
  writeFileSync(join(implementer.area.cwd, 'feature.txt'), 'ready\n')
  writeFileSync(join(implementer.area.cwd, 'feature-check.js'), "process.stdout.write(require('node:fs').readFileSync('feature.txt','utf8'))\n")
  repo.git(['-C', implementer.area.cwd, 'add', 'feature.txt', 'feature-check.js'])
  repo.git(['-C', implementer.area.cwd, 'commit', '-m', 'deliver feature'])
  const deliveryHead = repo.git(['-C', implementer.area.cwd, 'rev-parse', 'HEAD'])
  unwrap(await call({ kind: 'delivery.submit', taskId: 1, fixes: [] }, implementer.actor))
  const revisionId = (await workflow()).stamp.revisionId!
  const frozenDiff = unwrap<{ base: string; head: string; files: { path: string; patch: string }[] }>(await app.query({ kind: 'diff', taskId: 1, revisionId, cursor: null, limit: 10 }, implementer.actor))
  assert.equal(frozenDiff.head, deliveryHead)
  assert.ok(frozenDiff.files.some(file => file.path === 'feature.txt' && file.patch.includes('+ready')))
  for (const reviewerId of ['behavior', 'quality']) {
    const reviewer = await role('review', reviewerId)
    unwrap(await call({ kind: 'review.submit', taskId: 1, revisionId, verdict: 'approve', findings: [], resolutions: [], evidenceLevel: 'assignment-scoped' }, reviewer.actor))
  }
  const progress = await app.advance(1, lead)
  const attempts = Object.values((await workflow()).checkAttempts)
  assert.equal(attempts.length, 1, JSON.stringify({ progress, operations: Object.values((await store.read()).operations).filter(op => op.state === 'planned' || op.state === 'uncertain' || op.state === 'in_flight') }))
  assert.equal(attempts[0]!.state, 'passed')
  assert.equal(attempts[0]!.head, deliveryHead)
  const acceptance = await role('acceptance')
  const plan = Object.values((await workflow()).acceptancePlans)[0]!
  const demonstration = fileProcess(process.execPath, ['feature-check.js'], acceptance.area.cwd)
  assert.equal(demonstration.status, 0)
  assert.equal(demonstration.stdout.trim(), 'ready')
  const contents = demonstration.stdout, hash = digest(contents)
  const artifactRoot = join(repository.commonDir, 'ov-taskflow', 'artifacts')
  mkdirSync(artifactRoot, { recursive: true })
  writeFileSync(join(artifactRoot, hash), contents)
  unwrap(await call({ kind: 'acceptance.submit', taskId: 1, planId: plan.planId, revisionId, head: deliveryHead, workspaceId: acceptance.area.workspaceId, state: 'running', addressOrCommand: 'node feature-check.js', hostJobRef: null, evidenceLevel: 'operator-attested', artifacts: [{ storageRef: 'sha256/' + hash, hash, bytes: Buffer.byteLength(contents), mediaType: 'text/plain' }] }, acceptance.actor))
  await approve('acceptance')
  unwrap(await call({ kind: 'merge.prepare', taskId: 1 }))
  const pending = Object.values((await workflow()).decisionRequests).find(r => r.kind === 'merge' && r.state === 'pending')!
  const missingTarget = await call({ kind: 'decision.record', taskId: 1, requestId: pending.requestId, verdict: 'approved', evidence: 'incomplete target approval', evidenceLevel: 'operator-attested' })
  assert.equal(missingTarget.ok, false)
  const approval = await approve('merge')
  const mergeEnvelope = await envelope({ kind: 'merge.run', taskId: 1, decisionRequestId: approval.requestId })
  unwrap(await app.execute(mergeEnvelope, lead))
  const merged = (await workflow()).localMerge
  assert.ok(merged?.confirmedAt)
  assert.equal(repo.git(['rev-parse', 'HEAD']), merged.candidate)
  assert.equal(repo.git(['rev-list', '--parents', '-1', merged.candidate]), [merged.candidate, repo.base, deliveryHead].join(' '))
  assert.equal(readFileSync(join(repo.root, 'feature.txt'), 'utf8').trim(), 'ready')
  assert.equal(repo.git(['status', '--porcelain']), '')
  unwrap(await app.execute(mergeEnvelope, lead))
  assert.equal(repo.git(['rev-parse', 'HEAD']), merged.candidate)
  unwrap(await call({ kind: 'control', taskId: 1, action: 'request_close', reason: 'verified merge accepted' }))
  const restarted = createApplication({ ...appDeps, store: await GitProjectStore.open(repository) })
  const status = await restarted.query({ kind: 'status', taskId: 1, cursor: null, limit: 10 }, lead)
  assert.ok(status.ok)
  assert.equal(status.projection.workflowPhase, 'delivered')
  assert.equal(status.projection.nativeState, 'closed')
  assert.equal(status.projection.waitingFor, 'none')
})
