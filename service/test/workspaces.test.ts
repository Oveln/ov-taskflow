import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { applicationFixture, unwrap } from './helpers.ts'
import { WorkspaceManager } from '../src/infrastructure/workspaces.ts'
import { git } from '../src/infrastructure/git/runner.ts'
import { digest } from '../src/domain/review.ts'
import type { DeliveryRevision } from '../src/contracts/model.ts'

function rejection(code: string) { return (error: unknown): boolean => error instanceof Error && 'code' in error && error.code === code }

test('target_does_not_follow_serve_cwd', async t => {
  const f = await applicationFixture(t, { differentWorktree: true, name: '中文 spaced repo' })
  f.repo.write('user-dirty.txt', 'leave my files alone')
  const task = await f.task()
  assert.equal(task.target.targetRef, 'refs/heads/main')
  assert.equal(task.target.baseOid, f.repo.base)
  assert.equal(f.repo.git(['rev-parse', 'refs/ov-taskflow/tasks/' + task.taskKey + '/base']), f.repo.base)
  const area = await f.prepare('design')
  assert.equal(area.head, f.repo.base)
  assert.equal(await git(area.cwd, ['rev-parse', 'HEAD']), f.repo.base)
  assert.equal(f.repo.git(['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.equal(readFileSync(join(f.repo.root, 'user-dirty.txt'), 'utf8'), 'leave my files alone')
  const metadata = f.repo.git(['show', 'ov-taskflow:workflow/' + task.taskKey + '/state.json'])
  assert.equal(metadata.includes(f.repo.root.replaceAll('\\', '\\\\')), false)
  assert.equal(metadata.includes(area.cwd.replaceAll('\\', '\\\\')), false)
})

test('workspace_creation_receipt_loss_reuses_directory', async t => {
  const f = await applicationFixture(t)
  const action = await f.intent('implement', 'same-workspace')
  const first = await f.workspace.ensure(action)
  const reopened = new WorkspaceManager(f.deps)
  const again = await reopened.ensure(action)
  assert.equal(again.cwd, first.cwd)
  assert.equal(again.branch, first.branch)
  assert.equal(readdirSync(join(f.identity.commonDir, 'ov-taskflow', 'workspaces', 'trees')).length, 1)
  assert.equal(Object.values((await f.store.read()).operations).find(op => op.action?.actionId === action.actionId)?.receipt, null)
  await assert.rejects(reopened.ensure({ ...action, payload: { ...action.payload, taskKey: 'task-other' } }), rejection('stale_version'))
})

test('deep Windows workspace creates a populated checkout and reopens its original branch', { skip: process.platform !== 'win32' }, async t => {
  const padding = Math.max(0, 154 - Buffer.byteLength(tmpdir()))
  const f = await applicationFixture(t, { name: 'deep-workspace-' + 'p'.repeat(padding), designRequired: false })
  f.repo.git(['config', 'core.longpaths', 'false'])
  const action = await f.intent('implement', 'deep-workspace')
  const area = await f.workspace.ensure(action)
  assert.ok(Buffer.byteLength(join(area.cwd, '.git')) > 220)
  assert.equal(readFileSync(join(area.cwd, 'README.md'), 'utf8'), 'taskflow test repository\n')
  assert.equal(await git(area.cwd, ['status', '--porcelain']), '')
  assert.equal(area.head, f.repo.base)
  assert.equal((await new WorkspaceManager(f.deps).ensure(action)).cwd, area.cwd)
  assert.equal(f.repo.git(['symbolic-ref', '--short', 'HEAD']), 'main')
  assert.equal(f.repo.git(['config', '--local', 'core.longpaths']), 'false', 'creation must not change the user configuration')
})

test('review_and_acceptance_use_fixed_detached_head', async t => {
  const f = await applicationFixture(t, { designRequired: false })
  const implement = await f.prepare('implement')
  writeFileSync(join(implement.cwd, 'code.txt'), 'delivery one')
  await git(implement.cwd, ['add', '.'])
  await git(implement.cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'implementation'])
  const head = await git(implement.cwd, ['rev-parse', 'HEAD'])
  const result = await f.call('delivery.submit', { taskId: 1, fixes: [] }, f.actors.implement)
  unwrap(result)
  const workflow = await f.workflow()
  const delivery = workflow.deliveries[workflow.stamp.revisionId!]!
  assert.equal(delivery.head, head)
  const deliverySnapshot = await f.store.read()
  const review = await f.prepare('review'), acceptance = await f.prepare('acceptance')
  assert.equal(review.head, delivery.head)
  assert.equal(acceptance.head, delivery.head)
  assert.equal(review.branch, null)
  assert.equal(acceptance.branch, null)
  assert.equal(await git(review.cwd, ['rev-parse', 'HEAD']), head)
  assert.equal(await git(acceptance.cwd, ['rev-parse', 'HEAD']), head)
  const before = await f.store.read()
  assert.equal(Object.values(before.localPullRequests)[0]?.head, head)
  assert.equal(f.repo.git(['rev-parse', 'refs/ov-taskflow/revisions/' + digest(delivery.revisionId) + '/head']), head)
  assert.equal(f.repo.git(['rev-parse', 'refs/ov-taskflow/revisions/' + digest(delivery.revisionId) + '/base']), f.repo.base)
  const parent = f.repo.git(['rev-parse', deliverySnapshot.tip + '^'])
  assert.equal(f.repo.git(['ls-tree', '-r', '--name-only', parent]).includes('pull-requests/'), false)
})

test('missing_implement_workspace_blocks', async t => {
  const f = await applicationFixture(t, { designRequired: false })
  const area = await f.prepare('implement')
  f.repo.git(['worktree', 'unlock', area.cwd])
  f.repo.git(['worktree', 'remove', area.cwd])
  const missing = await f.call('delivery.submit', { taskId: 1, fixes: [] }, f.actors.implement)
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.error.code, 'continuation_unavailable')
  const action = await f.intent('implement', area.workspaceId)
  await assert.rejects(f.workspace.ensure(action), rejection('continuation_unavailable'))
  assert.equal(existsSync(area.cwd), false)
})

test('occupied_same_directory_is_never_wiped', async t => {
  const f = await applicationFixture(t)
  const action = await f.intent('design', 'occupied')
  const area = await f.workspace.ensure(action)
  f.repo.git(['worktree', 'unlock', area.cwd])
  f.repo.git(['worktree', 'remove', area.cwd])
  mkdirSync(area.cwd)
  writeFileSync(join(area.cwd, 'mine.txt'), 'mine')
  await assert.rejects(f.workspace.ensure(action), rejection('workspace_conflict'))
  assert.equal(readFileSync(join(area.cwd, 'mine.txt'), 'utf8'), 'mine')
})

test('attach_rejects_out_of_bounds_cwd_and_another_repository', async t => {
  const f = await applicationFixture(t), action = await f.intent('design')
  await assert.rejects(f.workspace.attach({ action, cwd: f.repo.root }, f.lead), rejection('workspace_conflict'))
  const area = await f.workspace.ensure(action)
  await assert.rejects(f.workspace.attach({ action, cwd: join(area.cwd, '..', '..') }, f.lead), rejection('workspace_conflict'))
  const other = await applicationFixture(t)
  await assert.rejects(f.workspace.attach({ action, cwd: other.repo.root }, f.lead), rejection('workspace_conflict'))
  await assert.rejects(f.workspace.attach({ action, cwd: area.cwd }, { ...f.lead, role: 'implement' }), rejection('authorization_required'))
  assert.equal((await f.workspace.attach({ action, cwd: area.cwd }, f.lead)).cwd, area.cwd)
})

test('verify_rejects_dirty_branch_and_stamp_mismatch', async t => {
  const f = await applicationFixture(t, { designRequired: false })
  const area = await f.prepare('implement'), stamp = (await f.workflow()).stamp
  writeFileSync(join(area.cwd, 'uncommitted.txt'), 'keep')
  await assert.rejects(f.workspace.verify(area.workspaceId, stamp), rejection('workspace_dirty'))
  assert.equal(readFileSync(join(area.cwd, 'uncommitted.txt'), 'utf8'), 'keep')
  rmSync(join(area.cwd, 'uncommitted.txt'))
  await git(area.cwd, ['checkout', '--detach'])
  await assert.rejects(f.workspace.verify(area.workspaceId, stamp), rejection('workspace_conflict'))
  await git(area.cwd, ['checkout', area.branch!])
  await assert.rejects(f.workspace.verify(area.workspaceId, { ...stamp, feedbackVersion: 99 }), rejection('stale_version'))
  const identity = await git(area.cwd, ['rev-parse', '--absolute-git-dir'])
  writeFileSync(join(identity, 'ov-taskflow-owner.json'), '{}')
  assert.equal((await f.workspace.verify(area.workspaceId, stamp)).cwd, area.cwd)
})

test('design_submit_and_decision_record_use_bound_actor_and_frozen_content', async t => {
  const f = await applicationFixture(t)
  await f.prepare('design')
  const content = 'A frozen design / 固定设计'
  unwrap(await f.call('design.submit', { taskId: 1, content, evidenceLevel: 'assignment-scoped' }, f.actors.design))
  const workflow = await f.workflow(), design = Object.values(workflow.designs)[0]!
  assert.equal(design.content, content)
  assert.equal(design.designHash, digest(content))
  const request = Object.values(workflow.decisionRequests)[0]!
  unwrap(await f.call('decision.record', { taskId: 1, requestId: request.requestId, verdict: 'approved', evidence: 'User approved this exact design', evidenceLevel: 'operator-attested' }))
  assert.equal((await f.workflow()).phase, 'implement')
})

test('delivery_freezes_real_head_and_fixes_atomically_and_old_evidence_is_refused', async t => {
  const f = await applicationFixture(t, { designRequired: false })
  const implement = await f.prepare('implement')
  unwrap(await f.call('delivery.submit', { taskId: 1, fixes: [] }, f.actors.implement))
  const review = await f.prepare('review'), oldStamp = { ...(await f.workflow()).stamp }
  const oldId = oldStamp.revisionId!
  const seeded = await f.store.read(), task = await f.task()
  await f.store.transact(seeded.tip, draft => {
    const w = draft.workflows[task.taskKey]!
    w.findings.bug = { findingId: 'bug', taskKey: task.taskKey, reviewId: 'prior-review', revisionId: oldId, severity: 'major', summary: 'fix this', evidence: null, status: 'open', repairIntent: null, createdAt: f.now, updatedAt: f.now }
    w.decisionRequests.old = { requestId: 'old', taskKey: task.taskKey, kind: 'merge', stamp: oldStamp, revisionId: oldId, head: oldStamp.head, targetRef: oldStamp.targetRef, contentHash: digest({ revisionId: oldId, head: oldStamp.head, targetRef: oldStamp.targetRef, baseOid: oldStamp.baseOid }), policyDigest: digest(draft.config.workflow), state: 'pending', decision: null, createdAt: f.now }
  })
  writeFileSync(join(implement.cwd, 'fix.txt'), 'fixed')
  await git(implement.cwd, ['add', '.'])
  await git(implement.cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fix'])
  const head = await git(implement.cwd, ['rev-parse', 'HEAD'])
  const before = await f.store.read()
  unwrap(await f.call('delivery.submit', { taskId: 1, fixes: [{ findingId: 'bug', summary: 'fixed it' }] }, f.actors.implement))
  const w = await f.workflow(), delivery: DeliveryRevision = w.deliveries[w.stamp.revisionId!]!
  assert.equal(delivery.head, head)
  assert.equal(w.findings.bug!.status, 'fixed')
  assert.equal(w.findings.bug!.fixedInRevisionId, delivery.revisionId)
  assert.equal(f.repo.git(['rev-parse', (await f.store.read()).tip + '^']), before.tip)
  await assert.rejects(f.workspace.verify(review.workspaceId, oldStamp), rejection('stale_version'))
  const stale = await f.call('decision.record', { taskId: 1, requestId: 'old', verdict: 'approved', evidence: 'old approval', evidenceLevel: 'operator-attested' })
  assert.equal(stale.ok, false)
  if (!stale.ok) assert.equal(stale.error.code, 'stale_version')
  const oldReview = await f.call('review.submit', { taskId: 1, revisionId: oldId, verdict: 'approve', findings: [], resolutions: [], evidenceLevel: 'assignment-scoped' }, f.actors.review)
  assert.equal(oldReview.ok, false)
  if (!oldReview.ok) assert.equal(oldReview.error.code, 'authorization_required')
})

test('spoofed_delivery_head_is_refused_and_dirty_user_files_survive', async t => {
  const f = await applicationFixture(t, { designRequired: false }), area = await f.prepare('implement')
  f.repo.write('user.txt', 'untouched')
  const bad = await f.call('delivery.submit', { taskId: 1, head: 'f'.repeat(40), fixes: [] }, f.actors.implement)
  assert.equal(bad.ok, false)
  if (!bad.ok) assert.equal(bad.error.code, 'stale_version')
  writeFileSync(join(area.cwd, 'dirty.txt'), 'uncommitted')
  const dirty = await f.call('delivery.submit', { taskId: 1, fixes: [] }, f.actors.implement)
  assert.equal(dirty.ok, false)
  if (!dirty.ok) assert.equal(dirty.error.code, 'workspace_dirty')
  assert.equal(readFileSync(join(f.repo.root, 'user.txt'), 'utf8'), 'untouched')
  assert.equal(f.repo.git(['symbolic-ref', '--short', 'HEAD']), 'main')
})

test('new_feedback_rebinds_the_original_implement_area_without_an_empty_replacement', async t => {
  const f = await applicationFixture(t, { designRequired: false }), area = await f.prepare('implement')
  unwrap(await f.call('feedback', { taskId: 1, sourceRef: 'new-feedback', rawText: 'revise this', targetRole: 'implement' }))
  const action = await f.intent('implement', area.workspaceId)
  const continued = await f.workspace.ensure(action)
  assert.equal(continued.cwd, area.cwd)
  assert.equal(continued.branch, area.branch)
  const replacement = await f.intent('implement', 'replacement-workspace')
  await assert.rejects(f.workspace.ensure(replacement), rejection('continuation_unavailable'))
})

test('coordinator_attach_restores_lost_local_registration_without_recreating_code', async t => {
  const f = await applicationFixture(t, { designRequired: false }), area = await f.prepare('implement')
  const action = await f.intent('implement', area.workspaceId)
  rmSync(join(f.identity.commonDir, 'ov-taskflow', 'workspaces', digest(area.workspaceId) + '.json'))
  const attached = await f.workspace.attach({ action, cwd: area.cwd }, f.lead)
  assert.equal(attached.cwd, area.cwd)
  assert.equal(attached.branch, area.branch)
  assert.equal(attached.head, area.head)
  assert.equal((await f.workspace.verify(area.workspaceId, (await f.workflow()).stamp)).cwd, area.cwd)
})

test('metadata_and_code_refs_refuse_a_conflicting_protection_atomically', async t => {
  const f = await applicationFixture(t, { designRequired: false }), area = await f.prepare('implement')
  const head = await git(area.cwd, ['rev-parse', 'HEAD'])
  writeFileSync(join(area.cwd, 'new.txt'), 'new version')
  await git(area.cwd, ['add', '.'])
  await git(area.cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'next'])
  f.repo.git(['update-ref', 'refs/ov-taskflow/revisions/' + digest('protected-revision') + '/head', head])
  const before = await f.store.read()
  const result = await f.call('delivery.submit', { taskId: 1, revisionId: 'protected-revision', fixes: [] }, f.actors.implement)
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error.code, 'stale_version')
  const after = await f.store.read()
  assert.equal(after.tip, before.tip)
  assert.equal(Object.keys(after.localPullRequests).length, 0)
  assert.equal(Object.keys((await f.workflow()).deliveries).length, 0)
})

test('missing_workspace_parent_is_a_typed_continuation_block', async t => {
  const f = await applicationFixture(t, { designRequired: false }), area = await f.prepare('implement')
  f.repo.git(['worktree', 'unlock', area.cwd])
  f.repo.git(['worktree', 'remove', area.cwd])
  rmSync(join(area.cwd, '..'), { recursive: true })
  const missing = await f.call('delivery.submit', { taskId: 1, fixes: [] }, f.actors.implement)
  assert.equal(missing.ok, false)
  if (!missing.ok) assert.equal(missing.error.code, 'continuation_unavailable')
})

test('clean_removed_detached_area_is_recreated_at_the_same_frozen_commit', async t => {
  const f = await applicationFixture(t), action = await f.intent('design')
  const original = await f.workspace.ensure(action)
  f.repo.git(['worktree', 'unlock', original.cwd])
  f.repo.git(['worktree', 'remove', original.cwd])
  const restored = await f.workspace.ensure(action)
  assert.equal(restored.cwd, original.cwd)
  assert.equal(restored.head, original.head)
  assert.equal(restored.branch, null)
})

test('attach_cannot_rebind_another_tasks_owned_directory', async t => {
  const f = await applicationFixture(t), area = await f.prepare('design')
  unwrap(await f.call('task.create', { title: 'another task' }))
  const original = await f.intent('design', area.workspaceId)
  const snapshot = await f.store.read(), other = snapshot.localTasks['2']!
  const action = { ...original, stamp: snapshot.workflows[other.taskKey]!.stamp, payload: { ...original.payload, taskId: other.taskId, taskKey: other.taskKey } }
  await f.store.transact(snapshot.tip, draft => {
    const operation = Object.values(draft.operations).find(op => op.action?.actionId === original.actionId)!
    operation.action = action; operation.stamp = action.stamp; operation.taskId = other.taskId; operation.taskKey = other.taskKey
  })
  await assert.rejects(f.workspace.attach({ action, cwd: area.cwd }, f.lead), rejection('workspace_conflict'))
  assert.equal((await f.workspace.verify(area.workspaceId, (await f.workflow()).stamp)).taskId, 1)
})


for (const state of ['planned', 'created'] as const) for (const damage of ['missing', 'corrupt'] as const) {
  test(state + '_workspace_recovers_' + damage + '_ownership_marker_without_a_lock_reason', async t => {
    const f = await applicationFixture(t, { designRequired: false })
    const action = await f.intent('implement'), area = await f.workspace.ensure(action)
    const recordPath = join(f.identity.commonDir, 'ov-taskflow', 'workspaces', digest(area.workspaceId) + '.json')
    const record = JSON.parse(readFileSync(recordPath, 'utf8'))
    record.state = state
    writeFileSync(recordPath, JSON.stringify(record))
    const admin = await git(area.cwd, ['rev-parse', '--absolute-git-dir'])
    const marker = join(admin, 'ov-taskflow-owner.json'), original = readFileSync(marker, 'utf8')
    // Git 2.31 --lock creates an empty lock file; --reason is available only since 2.33.
    writeFileSync(join(admin, 'locked'), '')
    if (damage === 'missing') rmSync(marker); else writeFileSync(marker, '{broken ownership')
    const recovered = await new WorkspaceManager(f.deps).ensure(action)
    assert.equal(recovered.cwd, area.cwd)
    assert.equal(recovered.branch, area.branch)
    assert.equal(recovered.head, area.head)
    assert.equal(readFileSync(marker, 'utf8'), original)
    assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).state, 'created')
    const reopened = new WorkspaceManager(f.deps)
    assert.equal((await reopened.verify(area.workspaceId, action.stamp)).cwd, area.cwd)
    assert.equal((await reopened.ensure(action)).cwd, area.cwd)
  })
}

test('ownership_repair_waits_for_clean_branch_and_registered_git_facts', async t => {
  const f = await applicationFixture(t, { designRequired: false })
  const action = await f.intent('implement'), area = await f.workspace.ensure(action)
  const admin = await git(area.cwd, ['rev-parse', '--absolute-git-dir']), marker = join(admin, 'ov-taskflow-owner.json')
  rmSync(marker)
  writeFileSync(join(admin, 'locked'), '')
  writeFileSync(join(area.cwd, 'keep.txt'), 'uncommitted')
  await assert.rejects(f.workspace.ensure(action), rejection('workspace_dirty'))
  assert.equal(existsSync(marker), false)
  assert.equal(readFileSync(join(area.cwd, 'keep.txt'), 'utf8'), 'uncommitted')
  rmSync(join(area.cwd, 'keep.txt'))
  await git(area.cwd, ['checkout', '--detach'])
  await assert.rejects(f.workspace.ensure(action), rejection('workspace_conflict'))
  assert.equal(existsSync(marker), false)
  await git(area.cwd, ['checkout', area.branch!])
  const gitdir = join(admin, 'gitdir'), registeredPath = readFileSync(gitdir, 'utf8')
  writeFileSync(gitdir, join(f.repo.root, '.git'))
  await assert.rejects(f.workspace.ensure(action), rejection('workspace_conflict'))
  assert.equal(existsSync(marker), false)
  writeFileSync(gitdir, registeredPath)
  assert.equal((await f.workspace.ensure(action)).cwd, area.cwd)
})

test('workspace_save_removes_an_interrupted_record_temporary', async t => {
  const f = await applicationFixture(t), action = await f.intent('design')
  const area = await f.workspace.ensure(action)
  const recordPath = join(f.identity.commonDir, 'ov-taskflow', 'workspaces', digest(area.workspaceId) + '.json')
  writeFileSync(recordPath + '.next', 'interrupted partial write')
  const replay = await new WorkspaceManager(f.deps).ensure(action)
  assert.equal(replay.cwd, area.cwd)
  assert.equal(existsSync(recordPath + '.next'), false)
  assert.equal(JSON.parse(readFileSync(recordPath, 'utf8')).state, 'created')
  assert.equal((await f.workspace.verify(area.workspaceId, action.stamp)).cwd, area.cwd)
})

test('dirty_feedback_rebind_is_rejected_without_changing_registration_or_files', async t => {
  const f = await applicationFixture(t, { designRequired: false }), area = await f.prepare('implement')
  const recordPath = join(f.identity.commonDir, 'ov-taskflow', 'workspaces', digest(area.workspaceId) + '.json')
  const original = readFileSync(recordPath, 'utf8')
  writeFileSync(join(area.cwd, 'mine.txt'), 'preserve this work')
  unwrap(await f.call('feedback', { taskId: 1, sourceRef: 'dirty-feedback', rawText: 'new instructions', targetRole: 'implement' }))
  const action = await f.intent('implement', area.workspaceId)
  await assert.rejects(f.workspace.ensure(action), rejection('workspace_dirty'))
  assert.equal(readFileSync(recordPath, 'utf8'), original)
  assert.equal(readFileSync(join(area.cwd, 'mine.txt'), 'utf8'), 'preserve this work')
  assert.equal(f.repo.git(['symbolic-ref', '--short', 'HEAD']), 'main')
})

test('task_adopt_remains_an_explicit_capability_missing_result', async t => {
  const f = await applicationFixture(t), task = await f.task(), before = await f.store.read()
  const result = await f.call('task.adopt', { nativeRef: task.backendRef, pullRequestRef: null, target: null, acceptance: null, policy: null })
  assert.equal(result.ok, false)
  if (!result.ok) assert.equal(result.error.code, 'capability_missing')
  assert.equal((await f.store.read()).tip, before.tip)
})

test('workspace_requires_persisted_intent_and_infrastructure_faults_throw', async t => {
  const f = await applicationFixture(t), action = await f.intent('design')
  await assert.rejects(f.workspace.ensure({ ...action, actionId: 'never-persisted' }), rejection('stale_version'))
  const broken = new WorkspaceManager({ ...f.deps, store: { read: async () => { throw new Error('disk offline') }, transact: f.store.transact.bind(f.store) } })
  await assert.rejects(broken.ensure(action), /disk offline/)
})
