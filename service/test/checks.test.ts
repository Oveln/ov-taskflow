import test from 'node:test'
import type { TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { createAdvance } from '../src/engine/advance.ts'
import { CheckRunner } from '../src/infrastructure/checks.ts'
import type { CheckAction, CheckOutcome } from '../src/infrastructure/checks.ts'
import { createApplication } from '../src/application/service.ts'
import { digest } from '../src/domain/review.ts'
import { currentStamp, factsFromSnapshot, deriveWorkflow } from '../src/domain/workflow.ts'
import { git } from '../src/infrastructure/git/runner.ts'
import { applicationFixture, scenario, unwrap } from './helpers.ts'
import { OperationJournal } from '../src/engine/operations.ts'
import { fileProcess } from './process-fixture.ts'

type CheckContext = { head: string; commonDir: string }
async function fixture(t: TestContext, code: string | ((root: string, context: CheckContext) => string) = "process.stdout.write(require('node:fs').readFileSync('payload.txt','utf8'))", timeoutMs: number | null = null, beforeCommit?: (root: string) => void, name?: string) {
  let runner: CheckRunner | undefined
  t.after(async () => { await runner?.dispose() })
  const f = await applicationFixture(t, { designRequired: false, name })
  f.repo.git(['checkout', '-b', 'delivery-branch'])
  f.repo.write('payload.txt', 'exact LF bytes\nsecond line\n')
  beforeCommit?.(f.repo.root)
  const head = f.repo.commit('delivery bytes')
  const snapshot = await f.store.read()
  let action!: CheckAction
  await f.store.transact(snapshot.tip, draft => {
    const task = draft.localTasks['1']!, w = draft.workflows[task.taskKey]!
    draft.config.workflow.checks = [{ id: 'node', source: 'local', argv: [process.execPath, '-e', typeof code === 'function' ? code(f.repo.root, { head, commonDir: f.deps.repository.commonDir }) : code] }]
    w.stamp = { ...currentStamp(task, factsFromSnapshot(draft, task, w)), configRevision: draft.project.configRevision + 1, revisionId: 'delivery-1', head }
    w.deliveries['delivery-1'] = { revisionId: 'delivery-1', taskKey: task.taskKey, branch: 'delivery-branch', head, baseOid: task.target.baseOid, targetRef: task.target.targetRef, requirementVersions: { requirementsVersion: w.stamp.requirementsVersion, feedbackVersion: w.stamp.feedbackVersion, designHash: w.stamp.designHash }, fixes: [], submittedAt: f.now, stamp: w.stamp, policyDigest: digest(draft.config.workflow) }
    const reviewed = scenario({ policy: draft.config.workflow, task, stamp: w.stamp }).facts.workflow
    w.assignments = reviewed.assignments; w.reviews = reviewed.reviews; w.deliveries['delivery-1']!.assignmentId = 'implement'
    for (const review of Object.values(w.reviews)) review.revisionId = 'delivery-1'
    const configured = draft.config.workflow.checks[0]!
    assert.ok(configured.source === 'local')
    w.checkPlans.plan = { planId: 'plan', taskKey: task.taskKey, revisionId: 'delivery-1', stamp: w.stamp, policyDigest: digest(draft.config.workflow), digest: digest(draft.config.workflow.checks), checks: [{ ...configured, required: true, timeoutMs }], createdAt: f.now }
    action = { actionId: 'run-node-1', kind: 'run_checks', stamp: { ...w.stamp }, payload: { taskId: 1, planId: 'plan', checkId: 'node' } }
    draft.operations.check = { operationId: 'check', requestDigest: digest(action), taskId: 1, taskKey: task.taskKey, action, stamp: { ...w.stamp }, target: { kind: 'task', nativeRef: task.backendRef, branchRef: null }, state: 'in_flight', attempts: 1, receipt: null, owner: f.lead.principalId, createdAt: f.now, updatedAt: f.now, frozenRequest: { config: draft.config, task, feedback: w.feedback, checkPlan: w.checkPlans.plan! } }
  })
  runner = new CheckRunner(f.deps)
  return { ...f, runner, action, head }
}

test('deep Windows check runs the frozen checkout and removes its registration', { skip: process.platform !== 'win32' }, async t => {
  const padding = Math.max(0, 145 - Buffer.byteLength(tmpdir()))
  const f = await fixture(t, undefined, null, root => {
    const configured = fileProcess('git', ['config', 'core.longpaths', 'true'], root)
    assert.equal(configured.status, 0, configured.stderr)
  }, 'deep-check-' + 'p'.repeat(padding))
  const outcome = await f.runner.runCheck(f.action)
  assert.equal(outcome.state, 'passed')
  assert.equal(outcome.output, 'exact LF bytes\nsecond line\n')
  assert.equal(f.repo.git(['worktree', 'list', '--porcelain']).split('\n').filter(line => line.startsWith('worktree ')).length, 1)
})

test('pending_replaces_old_green_before_checkout', async t => {
  const f = await fixture(t), snapshot = await f.store.read()
  await f.store.transact(snapshot.tip, draft => {
    const w = draft.workflows[draft.localTasks['1']!.taskKey]!
    w.checkAttempts.old = { attemptId: 'old', taskKey: w.taskKey, planId: 'plan', revisionId: 'delivery-1', checkId: 'node', head: f.head, stamp: f.action.stamp, state: 'passed', exitCode: 0, outputDigest: digest('old'), startedAt: '2026-11-29T00:00:00Z', completedAt: '2026-11-29T00:01:00Z' }
  })
  const before = await f.store.read(), beforeTask = before.localTasks['1']!
  assert.equal(deriveWorkflow(beforeTask, factsFromSnapshot(before, beforeTask, before.workflows[beforeTask.taskKey]!), before.config.workflow).compliance, 'met')
  let observed = false, pendingInvariantError: unknown
  const runner = new CheckRunner({ ...f.deps, git: async (cwd, argv, options) => {
    if (argv.includes('add') && argv.includes('worktree')) {
      const w = await f.workflow(), attempt = Object.values(w.checkAttempts).at(-1)!
      try {
        assert.equal(attempt.state, 'pending'); assert.equal(attempt.exitCode, null)
        assert.equal(attempt.completedAt, null)
        const s = await f.store.read(), task = s.localTasks['1']!
        assert.equal(deriveWorkflow(task, factsFromSnapshot(s, task, s.workflows[task.taskKey]!), s.config.workflow).phase, 'checks')
      } catch (error) { pendingInvariantError = error }
      observed = true
      throw new Error('injected checkout failure')
    }
    return git(cwd, argv, options)
  } })
  t.after(() => runner.dispose())
  const result = await runner.runCheck(f.action)
  assert.equal(observed, true)
  assert.equal(pendingInvariantError, undefined)
  assert.equal(result.exitCode, 127)
  assert.equal(result.state, 'error')
  assert.equal(Object.values((await f.workflow()).checkAttempts).at(-1)!.exitCode, 127)
})

test('check_uses_exact_head_bytes_and_frozen_argv', async t => {
  const f = await fixture(t)
  f.repo.git(['config', 'core.autocrlf', 'true'])
  f.repo.write('payload.txt', 'user uncommitted bytes')
  const promise = f.runner.runCheck(f.action)
  f.action.stamp.head = 'f'.repeat(40)
  const result = await promise
  assert.equal(result.exitCode, 0)
  assert.equal(result.head, f.head)
  assert.equal(result.output, 'exact LF bytes\nsecond line\n')
  assert.equal(result.state, 'passed')
  assert.equal(readFileSync(join(f.repo.root, 'payload.txt'), 'utf8'), 'user uncommitted bytes')
  assert.equal(f.repo.git(['worktree', 'list', '--porcelain']).includes('checkout'), false)
})

test('late_exit_does_not_approve_new_revision', async t => {
  const f = await fixture(t, root => "const fs=require('node:fs');setInterval(()=>{if(fs.existsSync(" + JSON.stringify(join(root, 'late-release')) + "))process.exit(0)},20)")
  const run = f.runner.runCheck(f.action)
  for (let i = 0; i < 1000 && !f.runner.processRefs().length; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(f.runner.processRefs().length, 'the real child started before inputs moved')
  const snapshot = await f.store.read()
  await f.store.transact(snapshot.tip, draft => {
    const w = draft.workflows[draft.localTasks['1']!.taskKey]!
    w.stamp.revisionId = 'delivery-2'; w.stamp.head = 'e'.repeat(40)
  })
  writeFileSync(join(f.repo.root, 'late-release'), 'finish after stamp change')
  const result = await run
  assert.equal(result.stale, true)
  assert.notEqual(result.state, 'passed')
  assert.equal(Object.values((await f.workflow()).checkAttempts).some(a => a.state === 'passed'), false)
})

for (const mode of ['cancel', 'timeout'] as const) {
  test('cancel_and_timeout_are_nonpass_' + mode, async t => {
    const f = await fixture(t, 'setInterval(()=>{},1000)', mode === 'timeout' ? 50 : 10000)
    const controller = new AbortController()
    const run = f.runner.runCheck(f.action, controller.signal)
    if (mode === 'cancel') controller.abort()
    const result = await run
    assert.equal(result.exitCode, mode === 'cancel' ? 130 : 124)
    assert.notEqual(result.state, 'passed')
    assert.equal(Object.values((await f.workflow()).checkAttempts).at(-1)!.exitCode, result.exitCode)
  })
}

test('failed_start_is_127_and_same_attempt_is_not_resent', async t => {
  const f = await fixture(t), s = await f.store.read()
  await f.store.transact(s.tip, draft => {
    const argv = ['no-such-taskflow-executable-777']
    const w = draft.workflows[draft.localTasks['1']!.taskKey]!, plan = w.checkPlans.plan!
    const configured = draft.config.workflow.checks[0]!, frozen = plan.checks[0]!
    assert.ok(configured.source === 'local' && frozen.source === 'local')
    configured.argv = argv
    frozen.argv = argv; plan.digest = digest(draft.config.workflow.checks); plan.policyDigest = digest(draft.config.workflow)
    w.stamp.configRevision = draft.project.configRevision + 1
    f.action.stamp = { ...w.stamp }; plan.stamp = { ...w.stamp }; w.deliveries['delivery-1']!.stamp = { ...w.stamp }
    draft.operations.check!.stamp = { ...w.stamp }; draft.operations.check!.action = structuredClone(f.action)
    draft.operations.check!.frozenRequest = { config: draft.config, task: draft.localTasks['1']!, feedback: w.feedback, checkPlan: plan }
  })
  const result = await f.runner.runCheck(f.action)
  assert.equal(result.exitCode, 127)
  assert.equal(result.state, 'error')
  assert.deepEqual(await f.runner.runCheck(f.action), result)
  assert.equal(Object.keys((await f.workflow()).checkAttempts).length, 1)
})

test('inspection_of_planned_zero_attempts_never_claims_pass', async t => {
  const f = await fixture(t), s = await f.store.read()
  await f.store.transact(s.tip, draft => { draft.operations.check!.state = 'planned'; draft.operations.check!.attempts = 0 })
  const op = (await f.store.read()).operations.check!
  assert.equal((await f.runner.inspect(op)).status, 'uncertain')
  assert.equal((await f.runner.execute(op)).status, 'uncertain')
  assert.equal(Object.keys((await f.workflow()).checkAttempts).length, 0)
  const journal = new OperationJournal({ ...f.deps, actor: f.lead })
  await journal.reconcileOperation('check', f.runner)
  const app = createApplication({ ...f.deps, backends: { get: () => { throw new Error('unused') } }, workspace: f.workspace, executor: f.runner })
  await app.advance(1, f.lead)
  assert.equal(Object.keys((await f.workflow()).checkAttempts).length, 0)
  await journal.runOperation('check', f.runner)
  assert.equal(Object.keys((await f.workflow()).checkAttempts).length, 0, 'a later claim cannot erase earlier unknown process evidence')
})

test('restarted_executor_leaves_owned_process_unknown_without_resend', async t => {
  const f = await fixture(t, "require('node:fs').writeFileSync('started','yes');setInterval(()=>{},1000)")
  const controller = new AbortController(), run = f.runner.runCheck(f.action, controller.signal)
  let ref
  for (let i = 0; i < 300 && !ref; i++) { ref = f.runner.processRefs()[0]; if (!ref) await new Promise(resolve => setTimeout(resolve, 20)) }
  assert.ok(ref)
  const restarted = new CheckRunner(f.deps)
  t.after(() => restarted.dispose())
  const op = (await f.store.read()).operations.check!
  assert.equal((await restarted.inspect(op)).status, 'uncertain')
  assert.equal((await restarted.execute(op)).status, 'uncertain')
  assert.equal(Object.keys((await f.workflow()).checkAttempts).length, 1)
  controller.abort(); assert.equal((await run).exitCode, 130)
})

test('application_check_run_and_advance_use_real_executor_and_reject_json_exit_code', async t => {
  const f = await fixture(t), s = await f.store.read()
  await f.store.transact(s.tip, draft => { delete draft.operations.check })
  const app = createApplication({ ...f.deps, workspace: f.workspace, executor: f.runner, backends: { get: () => { throw new Error('unused') } } })
  const envelope = { schemaVersion: 1 as const, requestId: 'application-check', expectedVersion: f.action.stamp, command: { kind: 'check.run' as const, taskId: 1, revisionId: 'delivery-1', planId: 'plan', checkId: 'node', attemptId: null } }
  const forged = await app.execute({ ...envelope, command: { ...envelope.command, exitCode: 0 } } as unknown as typeof envelope, f.lead)
  assert.equal(forged.ok, false)
  assert.equal(Object.keys((await f.workflow()).checkAttempts).length, 0)
  const accepted = unwrap<{ operationIds: string[] }>(await app.execute(envelope, f.lead))
  assert.equal(accepted.operationIds.length, 1)
  assert.equal(Object.values((await f.workflow()).checkAttempts).at(-1)!.exitCode, 0)
  assert.equal((await f.store.read()).operations[accepted.operationIds[0]!]!.state, 'confirmed')
  const count = Object.keys((await f.workflow()).checkAttempts).length
  assert.deepEqual(await app.execute(envelope, f.lead), await app.execute(envelope, f.lead))
  assert.equal(Object.keys((await f.workflow()).checkAttempts).length, count)
  assert.equal(existsSync(join(f.repo.root, 'started')), false)
})

test('advance_prepares_missing_plan_and_executes_once_without_rerunning_failures', async t => {
  const f = await fixture(t, 'process.exit(3)'), snapshot = await f.store.read()
  await f.store.transact(snapshot.tip, draft => { delete draft.operations.check; draft.workflows[draft.localTasks['1']!.taskKey]!.checkPlans = {} })
  const app = createApplication({ ...f.deps, workspace: f.workspace, executor: f.runner, backends: { get: () => { throw new Error('unused') } } })
  await app.advance(1, f.lead)
  const w = await f.workflow(), attempts = Object.values(w.checkAttempts)
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0]!.exitCode, 3)
  assert.equal(attempts[0]!.state, 'failed')
  await app.advance(1, f.lead)
  assert.equal(Object.keys((await f.workflow()).checkAttempts).length, 1)
})

test('concurrent_runners_keep_one_active_attempt_and_preserve_role_workspace', async t => {
  const f = await fixture(t, 'setTimeout(()=>process.exit(0),100)'), role = await f.prepare('implement')
  writeFileSync(join(role.cwd, 'user-only.txt'), 'keep this role file')
  const second = new CheckRunner(f.deps)
  t.after(() => second.dispose())
  const outcomes = await Promise.all([f.runner.runCheck(f.action), second.runCheck(f.action)])
  assert.equal(outcomes.filter(o => o.state === 'passed').length, 1)
  assert.equal(outcomes.filter(o => o.state === 'unknown').length, 1)
  assert.equal(Object.keys((await f.workflow()).checkAttempts).length, 1)
  assert.equal(readFileSync(join(role.cwd, 'user-only.txt'), 'utf8'), 'keep this role file')
  assert.ok(f.repo.git(['worktree', 'list', '--porcelain']).includes(role.cwd.replaceAll('\\', '/')))
})

function replacedWorktreeCode(root: string): string {
  // Leave the checkout first (an external replacement cannot delete a running process's cwd on
  // Windows), signal readiness, and wait for the test's explicit release.
  return "const fs=require('node:fs'),os=require('node:os');" +
    "process.chdir(os.tmpdir());" +
    "fs.writeFileSync(" + JSON.stringify(join(root, 'checkout-vacated')) + ",'');" +
    "const timer=setInterval(()=>{if(fs.existsSync(" + JSON.stringify(join(root, 'release-checkout')) + ")){clearInterval(timer);process.exit(0)}},20);"
}
const takeoverOwnerCode = "const fs=require('node:fs'),path=require('node:path');fs.writeFileSync(path.join(path.dirname(process.cwd()),'owner'),'replayed-nonce');"
const removeOwnerCode = "const fs=require('node:fs'),path=require('node:path');fs.unlinkSync(path.join(path.dirname(process.cwd()),'owner'));"

test('older_current_plan_rerun_revokes_the_newer_green', async t => {
  const f = await fixture(t, 'process.exit(4)')
  const before = await f.store.read()
  await f.store.transact(before.tip, draft => {
    const task = draft.localTasks['1']!, w = draft.workflows[task.taskKey]!, base = w.checkPlans.plan!
    w.checkPlans['plan-new'] = { ...structuredClone(base), planId: 'plan-new', createdAt: new Date(Date.parse(f.now) + 1000).toISOString() }
    w.checkAttempts['old-green'] = { attemptId: 'old-green', taskKey: w.taskKey, planId: 'plan-new', revisionId: 'delivery-1', checkId: 'node', head: f.head, stamp: { ...w.stamp }, state: 'passed', exitCode: 0, outputDigest: digest('old-green'), startedAt: '2026-11-29T00:00:00Z', completedAt: '2026-11-29T00:01:00Z' }
    // An unstarted intent for the plan that is about to be superseded must be terminalized, not
    // executed and reported as an uncertain interruption.
    draft.operations['planned-new'] = { operationId: 'planned-new', requestDigest: digest('planned-new'), taskId: 1, taskKey: task.taskKey, action: { actionId: 'planned-new-check', kind: 'run_checks', stamp: { ...w.stamp }, payload: { taskId: 1, planId: 'plan-new', checkId: 'node' } }, stamp: { ...w.stamp }, target: { kind: 'task', nativeRef: task.backendRef, branchRef: null }, state: 'planned', attempts: 0, receipt: null, owner: f.lead.principalId, createdAt: f.now, updatedAt: f.now }
    delete draft.operations.check
  })
  const seeded = await f.store.read(), seededTask = seeded.localTasks['1']!
  assert.equal(deriveWorkflow(seededTask, factsFromSnapshot(seeded, seededTask, seeded.workflows[seededTask.taskKey]!), seeded.config.workflow).compliance, 'met')
  let during: { state?: string; exitCode?: number | null; compliance?: string; phase?: string; superseded?: string | null } = {}
  const runner = new CheckRunner({ ...f.deps, git: async (cwd, argv, options) => {
    if (argv.includes('add') && argv.includes('worktree')) {
      const s = await f.store.read(), task = s.localTasks['1']!, w = s.workflows[task.taskKey]!
      const projection = deriveWorkflow(task, factsFromSnapshot(s, task, w), s.config.workflow)
      const attempt = Object.values(w.checkAttempts).filter(value => value.planId === 'plan' && value.checkId === 'node').at(-1)
      during = { state: attempt?.state, exitCode: attempt?.exitCode, compliance: projection.compliance, phase: projection.phase, superseded: w.checkPlans['plan-new']?.supersededAt }
    }
    return git(cwd, argv, options)
  } })
  t.after(() => runner.dispose())
  const app = createApplication({ ...f.deps, workspace: f.workspace, executor: runner, backends: { get: () => { throw new Error('unused') } } })
  const envelope = { schemaVersion: 1 as const, requestId: 'older-plan-rerun', expectedVersion: f.action.stamp, command: { kind: 'check.run' as const, taskId: 1, revisionId: 'delivery-1', planId: 'plan', checkId: 'node', attemptId: null } }
  const accepted = unwrap<{ operationIds: string[] }>(await app.execute(envelope, f.lead))
  assert.equal(during.state, 'pending')
  assert.equal(during.exitCode, null)
  assert.equal(during.compliance, 'unmet')
  assert.equal(during.phase, 'checks')
  assert.ok(during.superseded, 'the newer current plan is superseded in the same transaction as the rerun intent')
  const final = await f.store.read(), finalTask = final.localTasks['1']!
  assert.equal(deriveWorkflow(finalTask, factsFromSnapshot(final, finalTask, final.workflows[finalTask.taskKey]!), final.config.workflow).compliance, 'unmet')
  const attempts = Object.values((await f.workflow()).checkAttempts).filter(value => value.planId === 'plan')
  assert.equal(attempts.at(-1)!.state, 'failed')
  assert.equal(attempts.at(-1)!.exitCode, 4)
  const operations = (await f.store.read()).operations
  assert.equal(operations[accepted.operationIds[0]!]!.state, 'failed')
  assert.equal(operations['planned-new']!.state, 'failed')
  assert.equal(operations['planned-new']!.receipt?.status, 'failed')
  assert.match(String(operations['planned-new']!.history?.at(-1)?.outcome.evidence.detail), /superseded before execution/)
})

test('post_pending_preparation_failure_is_127_not_uncertain', async t => {
  const f = await fixture(t), seed = await f.store.read()
  await f.store.transact(seed.tip, draft => { delete draft.operations.check })
  const checksRoot = join(f.deps.repository.commonDir, 'ov-taskflow', 'checks')
  mkdirSync(dirname(checksRoot), { recursive: true })
  writeFileSync(checksRoot, 'a file where the owned area root belongs')
  t.after(() => rmSync(checksRoot, { force: true }))
  const app = createApplication({ ...f.deps, workspace: f.workspace, executor: f.runner, backends: { get: () => { throw new Error('unused') } } })
  const envelope = { schemaVersion: 1 as const, requestId: 'preparation-io-failure', expectedVersion: f.action.stamp, command: { kind: 'check.run' as const, taskId: 1, revisionId: 'delivery-1', planId: 'plan', checkId: 'node', attemptId: null } }
  const accepted = unwrap<{ operationIds: string[] }>(await app.execute(envelope, f.lead))
  const operation = (await f.store.read()).operations[accepted.operationIds[0]!]!
  const attempts = Object.values((await f.workflow()).checkAttempts)
  assert.equal(attempts.length, 1)
  assert.equal(attempts[0]!.state, 'error')
  assert.equal(attempts[0]!.exitCode, 127)
  assert.ok(attempts[0]!.completedAt)
  assert.equal(operation.state, 'failed')
  assert.equal(operation.receipt?.status, 'failed')
})

test('existing_tombstone_from_another_operation_stays_unknown', async t => {
  const f = await fixture(t)
  const checksRoot = join(f.deps.repository.commonDir, 'ov-taskflow', 'checks')
  mkdirSync(checksRoot, { recursive: true })
  writeFileSync(join(checksRoot, digest(f.action.actionId) + '.json'), JSON.stringify({ action: f.action, operationId: 'other-operation', hostInstance: 'foreign-host' }))
  const result = await f.runner.runCheck(f.action)
  assert.equal(result.state, 'unknown')
  assert.equal(result.exitCode, null)
  const attempt = Object.values((await f.workflow()).checkAttempts).at(-1)!
  assert.equal(attempt.state, 'pending')
  assert.equal(attempt.exitCode, null)
})

for (const mode of ['replaced_worktree', 'changed_owner', 'missing_owner'] as const) {
  test('cleanup_preserves_area_when_ownership_drifted_' + mode, async t => {
    const f = await fixture(t, mode === 'replaced_worktree' ? replacedWorktreeCode : mode === 'changed_owner' ? takeoverOwnerCode : removeOwnerCode)
    const checksRoot = join(f.deps.repository.commonDir, 'ov-taskflow', 'checks')
    let run: Promise<CheckOutcome>
    if (mode === 'replaced_worktree') {
      run = f.runner.runCheck(f.action)
      const vacated = join(f.repo.root, 'checkout-vacated')
      for (let i = 0; i < 1000 && !existsSync(vacated); i++) await new Promise(resolve => setTimeout(resolve, 10))
      assert.ok(existsSync(vacated), 'the check process vacated the checkout before it is replaced')
      const areaName = readdirSync(checksRoot).find(name => name.startsWith('attempt-'))!
      const checkout = join(checksRoot, areaName, 'checkout')
      // A different registration of the same repository now occupies the same path.
      f.repo.git(['worktree', 'remove', '--force', checkout])
      f.repo.git(['worktree', 'add', '--detach', checkout, f.head])
      writeFileSync(join(checkout, 'user-file.txt'), 'replacement user content')
      writeFileSync(join(f.repo.root, 'release-checkout'), 'continue')
    } else {
      run = f.runner.runCheck(f.action)
    }
    const result = await run
    assert.equal(result.state, 'unknown')
    assert.equal(result.exitCode, null)
    const areaName = readdirSync(checksRoot).find(name => name.startsWith('attempt-'))
    assert.ok(areaName, 'area is preserved for explicit recovery')
    const area = join(checksRoot, areaName!)
    if (mode === 'replaced_worktree') {
      assert.equal(readFileSync(join(area, 'checkout', 'user-file.txt'), 'utf8'), 'replacement user content')
      assert.ok(f.repo.git(['worktree', 'list', '--porcelain']).includes(join(area, 'checkout').replaceAll('\\', '/')))
    }
    if (mode === 'changed_owner') assert.equal(readFileSync(join(area, 'owner'), 'utf8'), 'replayed-nonce')
    if (mode === 'missing_owner') assert.equal(existsSync(join(area, 'owner')), false)
  })
}

test('batch_stops_at_unknown_and_preserves_it_after_an_ordinary_failure', async t => {
  const f = await fixture(t, 'process.exit(4)')
  const snapshot = await f.store.read()
  await f.store.transact(snapshot.tip, draft => {
    const task = draft.localTasks['1']!, w = draft.workflows[task.taskKey]!, plan = w.checkPlans.plan!
    draft.config.workflow.checks.push(
      { id: 'unknown', source: 'local', argv: [process.execPath, '-e', removeOwnerCode] },
      { id: 'unstarted', source: 'local', argv: [process.execPath, '-e', 'process.exit(9)'] },
    )
    w.stamp.configRevision = draft.project.configRevision + 1
    plan.stamp = { ...w.stamp }; w.deliveries['delivery-1']!.stamp = { ...w.stamp }
    plan.checks = draft.config.workflow.checks.map(check => ({ ...check, required: true, timeoutMs: null }))
    plan.policyDigest = digest(draft.config.workflow); plan.digest = digest(draft.config.workflow.checks)
    f.action.stamp = { ...w.stamp }; f.action.payload.checkId = null
    const operation = draft.operations.check!
    operation.stamp = { ...w.stamp }; operation.action = structuredClone(f.action)
    operation.frozenRequest = { config: draft.config, task, feedback: w.feedback, checkPlan: plan }
  })
  let startedCheckouts = 0
  const runner = new CheckRunner({ ...f.deps, git: async (cwd, argv, options) => {
    if (argv.includes('worktree') && argv.includes('add')) startedCheckouts++
    return git(cwd, argv, options)
  } })
  t.after(() => runner.dispose())
  const result = await runner.runCheck(f.action)
  assert.equal(result.state, 'unknown')
  assert.equal(result.exitCode, null)
  assert.equal(startedCheckouts, 2)
  const attempts = Object.fromEntries(Object.values((await f.workflow()).checkAttempts).map(attempt => [attempt.checkId, attempt]))
  assert.equal(attempts.node?.exitCode, 4)
  assert.equal(attempts.unknown?.state, 'pending')
  assert.equal(attempts.unstarted?.state, 'pending')
  const journal = new OperationJournal({ ...f.deps, actor: f.lead })
  assert.equal((await journal.reconcileOperation('check', runner)).status, 'uncertain')
  assert.equal((await journal.get('check')).state, 'uncertain')
})

test('unknown_inspection_history_keeps_blocking_a_new_plan_run', async t => {
  const f = await fixture(t)
  // A second, equally bound current plan makes the new check.run legal on its face.
  const seeded = await f.store.read()
  await f.store.transact(seeded.tip, draft => {
    const task = draft.localTasks['1']!, w = draft.workflows[task.taskKey]!
    w.checkPlans['plan-new'] = { ...structuredClone(w.checkPlans.plan!), planId: 'plan-new', createdAt: new Date(Date.parse(f.now) + 1000).toISOString() }
    // A4-M7 recovery state: a planned, never-claimed operation with no receipt.
    const op = draft.operations.check!
    op.state = 'planned'; op.attempts = 0; op.lease = null; op.receipt = null
  })
  // Real journal inspection records the inconclusive observation without inventing an attempt.
  const journal = new OperationJournal({ ...f.deps, actor: f.lead })
  await journal.reconcileOperation('check', f.runner)
  const before = (await f.store.read()).operations.check!
  assert.equal(before.state, 'planned')
  assert.equal(before.attempts, 0)
  assert.equal(before.receipt, null)
  assert.equal(before.history?.at(-1)?.outcome.status, 'uncertain')
  const app = createApplication({ ...f.deps, workspace: f.workspace, executor: f.runner, backends: { get: () => { throw new Error('unused') } } })
  const status = await app.query({ kind: 'status', taskId: 1, cursor: null, limit: 1 }, f.lead)
  assert.ok(status.ok)
  assert.equal(status.projection.waitingFor, 'operation_uncertain')
  const baseline = Object.keys((await f.store.read()).operations).length
  const envelope = { schemaVersion: 1 as const, requestId: 'new-plan-with-unknown', expectedVersion: f.action.stamp, command: { kind: 'check.run' as const, taskId: 1, revisionId: 'delivery-1', planId: 'plan-new', checkId: 'node', attemptId: null } }
  const rejected = await app.execute(envelope, f.lead)
  assert.equal(rejected.ok, false)
  if (!rejected.ok) assert.equal(rejected.error.code, 'operation_uncertain')
  const after = await f.store.read(), op = after.operations.check!
  assert.equal(op.state, 'planned', 'the unknown intent keeps blocking; metadata supersession is not recovery')
  assert.equal(op.history?.filter(entry => entry.outcome.status === 'failed').length, 0)
  assert.equal(Object.keys(after.operations).length, baseline, 'no new operation is admitted behind the old unknown')
  assert.equal(after.workflows[op.taskKey!]!.checkPlans['plan-new']!.supersededAt ?? null, null, 'no plan is superseded when admission is refused')
  assert.equal(Object.keys((await f.workflow()).checkAttempts).length, 0, 'no new execution is admitted')
})

test('in_flight_check_blocks_a_different_plan_and_finishes_normally', async t => {
  const f = await fixture(t, root => "const fs=require('node:fs');setInterval(()=>{if(fs.existsSync(" + JSON.stringify(join(root, 'release-barrier')) + "))process.exit(0)},20)")
  const seeded = await f.store.read()
  await f.store.transact(seeded.tip, draft => {
    const task = draft.localTasks['1']!, w = draft.workflows[task.taskKey]!
    w.checkPlans['plan-old'] = { ...structuredClone(w.checkPlans.plan!), planId: 'plan-old', createdAt: new Date(Date.parse(f.now) - 1000).toISOString() }
  })
  const run = f.runner.runCheck(f.action)
  for (let i = 0; i < 1000 && !f.runner.processRefs().length; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(f.runner.processRefs().length, 'the original owned check is running')
  const baseline = Object.keys((await f.store.read()).operations).length
  const app = createApplication({ ...f.deps, workspace: f.workspace, executor: f.runner, backends: { get: () => { throw new Error('unused') } } })
  const envelope = { schemaVersion: 1 as const, requestId: 'different-plan-while-in-flight', expectedVersion: f.action.stamp, command: { kind: 'check.run' as const, taskId: 1, revisionId: 'delivery-1', planId: 'plan-old', checkId: 'node', attemptId: null } }
  const rejected = await app.execute(envelope, f.lead)
  assert.equal(rejected.ok, false)
  if (!rejected.ok) assert.equal(rejected.error.code, 'operation_uncertain')
  const during = await f.store.read(), workflow = during.workflows['task-1']!
  assert.equal(Object.keys(during.operations).length, baseline, 'no new action is stored behind the refused request')
  assert.equal(workflow.checkPlans.plan!.supersededAt ?? null, null, 'the running plan is not superseded')
  assert.equal(workflow.checkPlans['plan-old']!.supersededAt ?? null, null)
  assert.equal(Object.values(workflow.checkAttempts).filter(attempt => attempt.planId === 'plan-old').length, 0, 'the refused request starts no attempt')
  assert.equal(Object.values(workflow.checkAttempts).filter(attempt => attempt.planId === 'plan').length, 1, 'only the original owned attempt exists')
  writeFileSync(join(f.repo.root, 'release-barrier'), 'complete')
  const result = await run
  assert.equal(result.exitCode, 0)
  assert.equal(result.state, 'passed')
  const attempts = Object.values((await f.workflow()).checkAttempts).filter(attempt => attempt.planId === 'plan')
  assert.equal(attempts.at(-1)!.state, 'passed')
  assert.equal(attempts.at(-1)!.exitCode, 0)
  const journal = new OperationJournal({ ...f.deps, actor: f.lead })
  await journal.reconcileOperation('check', f.runner)
  const operation = (await f.store.read()).operations.check!
  assert.equal(operation.state, 'confirmed', 'the original run records its real result instead of going uncertain')
  assert.equal(operation.receipt?.status, 'confirmed')
  const progress = await createAdvance({ ...f.deps, workspace: f.workspace, executor: f.runner, backends: { get: () => { throw new Error('unused') } } })(1, f.lead)
  assert.notEqual(progress.waitingFor, 'operation_uncertain')
  assert.equal(progress.blockers.some(blocker => blocker.code === 'uncertain_operation'), false)
})

test('windows_checkout_only_helper_runs_by_bare_name', { skip: process.platform !== 'win32' }, async t => {
  const system32 = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32')
  const f = await fixture(t, 'process.exit(0)', null, root => { copyFileSync(join(system32, 'whoami.exe'), join(root, 'taskflow-check-helper.exe')) })
  const before = await f.store.read()
  await f.store.transact(before.tip, draft => {
    const argv = ['taskflow-check-helper.exe']
    const task = draft.localTasks['1']!, w = draft.workflows[task.taskKey]!, plan = w.checkPlans.plan!
    const configured = draft.config.workflow.checks[0]!, frozen = plan.checks[0]!
    assert.ok(configured.source === 'local' && frozen.source === 'local')
    configured.argv = argv
    frozen.argv = argv
    plan.digest = digest(draft.config.workflow.checks); plan.policyDigest = digest(draft.config.workflow)
    w.stamp.configRevision = draft.project.configRevision + 1
    f.action.stamp = { ...w.stamp }; plan.stamp = { ...w.stamp }; w.deliveries['delivery-1']!.stamp = { ...w.stamp }
    draft.operations.check!.stamp = { ...w.stamp }; draft.operations.check!.action = structuredClone(f.action)
    draft.operations.check!.frozenRequest = { config: draft.config, task, feedback: w.feedback, checkPlan: plan }
  })
  // Decoys on the manager area and on PATH must never be selected; the bare name resolves in the
  // checkout, which is where the frozen executable actually is.
  const checksRoot = join(f.deps.repository.commonDir, 'ov-taskflow', 'checks')
  mkdirSync(join(checksRoot, 'processes'), { recursive: true })
  copyFileSync(join(system32, 'where.exe'), join(checksRoot, 'processes', 'taskflow-check-helper.exe'))
  const decoyDirectory = join(f.repo.root, '.executable-decoys')
  mkdirSync(decoyDirectory, { recursive: true })
  copyFileSync(join(system32, 'where.exe'), join(decoyDirectory, 'taskflow-check-helper.exe'))
  const originalPath = process.env.PATH
  process.env.PATH = decoyDirectory + ';' + (originalPath ?? '')
  t.after(() => { process.env.PATH = originalPath })
  const result = await f.runner.runCheck(f.action)
  assert.equal(result.exitCode, 0)
  assert.equal(result.state, 'passed')
  assert.match(result.output, /\\/, 'the checkout helper (whoami) ran; a PATH decoy would not print a domain user')
})
