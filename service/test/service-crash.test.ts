import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as pause } from 'node:timers/promises'
import { AppClient } from '../src/cli/client.ts'
import { discoverService, recoverService, startService } from '../src/server/lifecycle.ts'
import { digest } from '../src/domain/review.ts'
import { currentStamp, factsFromSnapshot } from '../src/domain/workflow.ts'
import { applicationFixture, scenario } from './helpers.ts'
import { startFileProcess, waitForFile } from './process-fixture.ts'

function alive(pid: number) {
  try { process.kill(pid, 0); return true }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false; throw error }
}

test('service recovery leaves the interrupted check blocked and does not launch a second process tree', { timeout: 90_000 }, async t => {
  const f = await applicationFixture(t, { designRequired: false })
  f.repo.git(['checkout', '-b', 'delivery-branch'])
  f.repo.write('payload.txt', 'synthetic fixture\n')
  const head = f.repo.commit('delivery for crash test')
  const snapshot = await f.store.read()
  const marker = join(f.identity.commonDir, 'check-child.json')
  const argv = [process.execPath, '-e', [
    "const fs = require('node:fs'), { spawn } = require('node:child_process')",
    "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true })",
    "child.on('spawn', () => { const mark = process.argv[1]; fs.writeFileSync(mark + '.tmp', JSON.stringify({ pid: process.pid, grandson: child.pid })); fs.renameSync(mark + '.tmp', mark) })",
    "setInterval(() => {}, 1000)",
  ].join('\n'), marker]
  await f.store.transact(snapshot.tip, draft => {
    const task = draft.localTasks['1']!, w = draft.workflows[task.taskKey]!
    const local = { id: 'long-check', source: 'local' as const, argv }
    draft.config.workflow.checks = [local]
    w.stamp = { ...currentStamp(task, factsFromSnapshot(draft, task, w)), configRevision: draft.project.configRevision + 1, revisionId: 'delivery-1', head }
    const reviewed = scenario({ policy: draft.config.workflow, task, stamp: w.stamp }).facts.workflow
    w.assignments = reviewed.assignments
    w.reviews = reviewed.reviews
    w.deliveries['delivery-1'] = { revisionId: 'delivery-1', taskKey: task.taskKey, branch: 'delivery-branch', head, baseOid: task.target.baseOid, targetRef: task.target.targetRef, requirementVersions: { requirementsVersion: w.stamp.requirementsVersion, feedbackVersion: w.stamp.feedbackVersion, designHash: w.stamp.designHash }, fixes: [], submittedAt: f.now, stamp: w.stamp, policyDigest: digest(draft.config.workflow), assignmentId: 'implement' }
    for (const review of Object.values(w.reviews)) review.revisionId = 'delivery-1'
    w.checkPlans.plan = { planId: 'plan', taskKey: task.taskKey, revisionId: 'delivery-1', stamp: w.stamp, policyDigest: digest(draft.config.workflow), digest: digest(draft.config.workflow.checks), checks: [{ ...local, required: true, timeoutMs: 12_000 }], createdAt: f.now }
  })
  const ready = join(f.identity.commonDir, 'service-ready.json')
  const child = startFileProcess(process.execPath, [fileURLToPath(new URL('./lifecycle-crash-fixture.ts', import.meta.url)), f.repo.root, ready], f.repo.root)
  let restarted: Awaited<ReturnType<typeof startService>> | undefined
  try {
    await waitForFile(ready)
    const first = await discoverService(f.identity)
    const client = new AppClient(first)
    const status = await client.query({ kind: 'status', taskId: 1, cursor: null, limit: 1 })
    assert.ok(status.ok)
    const request = { schemaVersion: 1 as const, requestId: 'crash-check', expectedVersion: (await f.workflow()).stamp, command: { kind: 'check.run' as const, taskId: 1, revisionId: 'delivery-1', planId: 'plan', checkId: 'long-check', attemptId: null } }
    const interrupted = client.execute(request).then(value => ({ value }), error => ({ error }))
    await Promise.race([waitForFile(marker), interrupted.then(result => { throw new Error('check request returned before its process started: ' + JSON.stringify(result)) })])
    const original = readFileSync(marker, 'utf8')
    const pids = JSON.parse(original)
    for (const pid of [pids.pid, pids.grandson]) assert.ok(process.kill(pid, 0))
    const root = join(f.identity.commonDir, 'ov-taskflow', 'checks', 'processes')
    const jobs = readdirSync(root)
    assert.equal(jobs.length, 1)
    const receipt = join(root, jobs[0]!, 'result.json')
    const before = (await f.store.read()).operations
    const running = Object.values(before).find(op => op.action?.kind === 'run_checks')
    assert.equal(running?.state, 'in_flight')
    child.child.kill('SIGKILL')
    await child.result
    assert.ok('error' in await interrupted)
    assert.equal((await recoverService(f.identity)).recovered, true)
    restarted = await startService({ repository: f.identity })
    assert.notEqual(restarted.instanceNonce, first.instanceNonce)
    const replay = new AppClient(restarted)
    await replay.execute(request)
    const newPlan = await replay.execute({ ...request, requestId: 'crash-check-new-plan', command: { ...request.command, planId: 'after-crash' } })
    assert.ok(!newPlan.ok)
    assert.equal(newPlan.error.code, 'operation_uncertain')
    const deadline = performance.now() + 20_000
    while ((alive(pids.pid) || alive(pids.grandson)) && performance.now() < deadline) await pause(100)
    assert.equal(alive(pids.pid), false, 'check command remains live after its deadline')
    assert.equal(alive(pids.grandson), false, 'check descendant remains live after its deadline')
    if (existsSync(receipt)) {
      const completion = JSON.parse(readFileSync(receipt, 'utf8').replace(/^\uFEFF/, ''))
      assert.equal(completion.terminationConfirmed, true)
      assert.equal(completion.exitCode, 124)
    }
    t.diagnostic(JSON.stringify({ supervisorReceiptPresent: existsSync(receipt), descendantsStopped: true }))
    assert.equal(readFileSync(marker, 'utf8'), original)
    const after = await f.store.read()
    assert.equal(Object.values(after.operations).filter(op => op.action?.kind === 'run_checks').length, 1)
    const attempts = Object.values((await f.workflow()).checkAttempts)
    assert.equal(attempts.length, 1)
    assert.notEqual(attempts[0]?.state, 'passed')
    assert.equal(after.operations[running!.operationId]?.attempts, 1)
  } finally {
    if (child.child.exitCode === null && child.child.signalCode === null) child.child.kill('SIGKILL')
    await child.result
    await restarted?.stop()
  }
})
