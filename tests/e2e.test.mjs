import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { fixture } from './helpers.mjs'
import { Taskflow } from '../lib/taskflow.js'
import { TaskflowRuntime } from '../lib/runtime.js'
import { runCheck } from '../lib/checks.js'

// The E2E suite exercises the PUBLIC delivery path only: the real CLI entry script, the ledger
// domain (Taskflow), the runtime (TaskflowRuntime) and the check executor (runCheck) against a
// disposable temporary Git repository and a controlled fake child backend. It never touches the
// real ov-taskflow checkout, any real DSH profile, or installed software.
const NODE = process.execPath
const CLI = fileURLToPath(new URL('../scripts/taskflow.mjs', import.meta.url))

test('service initialization blocks the old CLI and an already running legacy write', t => {
  const { root, git, base } = fixture(t)
  const store = new Taskflow(root).store
  store.update(() => {})
  const previous = store.head()
  const serviceRef = 'refs/heads/ov-taskflow'

  // The callback models initialization after the old writer has read its snapshot.
  assert.throws(() => store.update(data => {
    git('update-ref', serviceRef, base)
    data.journal.push({ note: 'must not publish after initialization' })
  }), /service_managed/)
  assert.equal(store.head(), previous)
  assert.equal(git('rev-parse', serviceRef), base)
  assert.throws(() => store.update(() => assert.fail('legacy mutation callback ran')), /service_managed/)
  assert.throws(
    () => execFileSync(NODE, [CLI, 'init', '--repo', root], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }),
    error => error.status === 1 && /service_managed/.test(error.stderr),
  )
  assert.equal(store.head(), previous)
})

const settings = {
  implement: { provider: 'test', model: 'coder', thresholdRatio: 0.7 },
  reviewers: [
    { id: 'a', name: '审核 A', provider: 'test', model: 'critic', thresholdRatio: 0.8, enabled: true },
    { id: 'b', name: '审核 B', provider: 'test', model: 'critic', thresholdRatio: 0.8, enabled: true },
  ],
}

function fakeBackend() {
  const calls = [], known = new Map(), catalog = new Set()
  return {
    calls, known, catalog,
    async startActivation(args) { calls.push({ type: 'start', args }); const entry = { childId: args.childId, name: args.name, messageId: 'initial', result: Promise.resolve({ stopReason: 'completed', output: [] }) }; known.set(args.childId, entry); catalog.add(args.childId); return entry },
    async sendMessage(parent, childId, content) { if (!known.has(childId)) throw new Error('CONTINUATION_UNAVAILABLE'); calls.push({ type: 'send', childId, content }); return 'message-2' },
    async listDescendants(rootId) { calls.push({ type: 'catalog', rootId }); return [...catalog].map(id => ({ kind: 'child', id, mode: 'continuable' })) },
  }
}

function ready(t) {
  const f = fixture(t), flow = new Taskflow(f.root), backend = fakeBackend()
  const runtime = new TaskflowRuntime({ subagents: backend, settings: () => settings })
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  const signal = new AbortController().signal
  return { ...f, flow, backend, runtime, parent, signal }
}

async function setup(t, { requiredChecks = ['test'] } = {}) {
  const ctx = ready(t)
  // Public CLI init on the disposable fixture repository.
  const init = JSON.parse(execFileSync(NODE, [CLI, 'init', '--repo', ctx.root], { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }))
  assert.equal(init.ok, true, 'CLI init must succeed on a clean fixture repository')
  assert.equal(init.backend, 'local')
  const task = ctx.runtime.createTask('lead-1', { repo: ctx.root, title: '端到端交付', requiredChecks })
  return { ...ctx, task }
}

async function publishRevision(ctx, head) {
  return ctx.runtime.publishTask('lead-1', { repo: ctx.root, taskId: 1, branch: 'task/rev', base: ctx.base, head })
}

async function approveRevision(ctx, operationId) {
  const a = await ctx.runtime.dispatch({ repo: ctx.root, taskId: 1, role: 'review-a', operationId, prompt: '审核', cwd: ctx.root }, ctx.parent, ctx.signal)
  const b = await ctx.runtime.dispatch({ repo: ctx.root, taskId: 1, role: 'review-b', operationId: operationId + '-b', prompt: '审核', cwd: ctx.root }, ctx.parent, ctx.signal)
  await ctx.runtime.review(a.childId, { repo: ctx.root, taskId: 1, verdict: 'APPROVE', findings: [] })
  await ctx.runtime.review(b.childId, { repo: ctx.root, taskId: 1, verdict: 'APPROVE', findings: [] })
  return { a, b }
}

test('e2e local taskflow completes implementation feedback review and checks', async t => {
  const ctx = await setup(t)
  // Implementation dispatch on the fixture repository.
  const impl = await ctx.runtime.dispatch({ repo: ctx.root, taskId: 1, role: 'implement', operationId: 'initial', prompt: '实现功能', cwd: ctx.root }, ctx.parent, ctx.signal)
  assert.ok(impl.childId, 'implement dispatch must record a child identity')
  const implementChildId = ctx.flow.get(1).bindings.implement.childId
  assert.equal(implementChildId, impl.childId)
  // Publish revision 1 from a real fixture branch/head.
  ctx.git('checkout', '-b', 'task/rev')
  const h1 = ctx.commit('v1\n')
  const revision1 = await publishRevision(ctx, h1)
  assert.equal(revision1.pr.revisions.length, 1)
  // Review round 1: both assigned reviewers approve through the runtime review path.
  await approveRevision(ctx, 'rev-1')
  // User feedback is delivered through the runtime and must continue the ORIGINAL implement child.
  const feedback = await ctx.runtime.deliverFeedback(ctx.parent, { repo: ctx.root, taskId: 1, text: '请修复边界情况', source: { sessionId: 'lead-1', messageId: 'u-1' }, signal: ctx.signal })
  assert.equal(feedback.delivered, true)
  assert.equal(feedback.operationId, 'fb-1-1')
  const handoff = ctx.backend.calls.find(c => c.type === 'send' && JSON.stringify(c.content).includes('[taskflow:op:fb-1-1]'))
  assert.ok(handoff, 'feedback handoff must send the frozen prompt with its operation marker')
  assert.equal(handoff.childId, implementChildId, 'feedback must continue the original implement childId')
  const startsAfterFeedback = ctx.backend.calls.filter(c => c.type === 'start').length
  assert.equal(ctx.flow.get(1).operations['fb-1-1'].childId, implementChildId)
  // Repair commit and next published revision covering the new feedback version.
  const h2 = ctx.commit('v2\n')
  const revision2 = await publishRevision(ctx, h2)
  assert.equal(revision2.pr.revisions.length, 2)
  assert.equal(revision2.pr.revisions[1].feedbackVersion, 1)
  // Re-review the repaired revision: new era, fresh bound reviewer children.
  const round2 = await approveRevision(ctx, 'rev-2')
  assert.notEqual(round2.a.childId, ctx.backend.calls.find(c => c.type === 'start' && JSON.stringify(c.args).includes('rev-1') && JSON.stringify(c.args).includes('review-a'))?.args.childId, 'r2 review binding must be a fresh child')
  assert.equal(ctx.backend.calls.filter(c => c.type === 'start').length, startsAfterFeedback + 2, 'r2 reviews start fresh children; feedback must not re-start implement')
  // Required check runs as a REAL executor process on the published head.
  const returned = await runCheck(ctx.flow, 1, { name: 'test', argv: [process.execPath, '-e', 'process.stdout.write("e2e-ok")'] })
  assert.equal(returned.status, 'ready', 'runCheck returns the updated task; a passing required check must make it ready')
  const recorded = ctx.flow.get(1).pr.revisions.at(-1).checks.find(c => c.name === 'test')
  assert.ok(recorded, 'check result must be recorded on the revision')
  assert.equal(recorded.exitCode, 0)
  assert.ok(recorded.output.includes('e2e-ok'), 'the recorded check output must come from the real command')
  assert.equal(recorded.command, JSON.stringify([process.execPath, '-e', 'process.stdout.write("e2e-ok")']), 'the ledger must record the real command')
  assert.equal(recorded.head, h2)
  // Final delivery state: ready, exact owner, exact reviewer identities.
  const task = ctx.flow.get(1)
  assert.equal(task.status, 'ready')
  assert.equal(task.ownerSessionId, 'lead-1')
  const reviews = task.pr.revisions.at(-1).reviews
  assert.deepEqual(reviews.map(r => r.reviewerId).sort(), ['a', 'b'])
  assert.equal(task.bindings['review-a'].childId, round2.a.childId)
  assert.equal(task.bindings['review-b'].childId, round2.b.childId)
})

test('e2e stale review cannot approve newer revision', async t => {
  const ctx = await setup(t, { requiredChecks: [] })
  ctx.git('checkout', '-b', 'task/rev')
  const h1 = ctx.commit('v1\n')
  await publishRevision(ctx, h1)
  const a = await ctx.runtime.dispatch({ repo: ctx.root, taskId: 1, role: 'review-a', operationId: 'rev-1', prompt: '审核第一版', cwd: ctx.root }, ctx.parent, ctx.signal)
  const snapshot = ctx.flow.get(1).bindings['review-a'].review
  assert.equal(snapshot.revision, 1)
  assert.equal(snapshot.head, h1)
  const h2 = ctx.commit('v2\n')
  await publishRevision(ctx, h2)
  await assert.rejects(
    ctx.runtime.review(a.childId, { repo: ctx.root, taskId: 1, verdict: 'APPROVE', findings: [] }),
    /过期|stale|版本/,
    'a reviewer dispatched for r1 must never land an approve on r2',
  )
  // The stale verdict must not touch the ledger: r1 keeps no reviews, r2 keeps none either.
  const task = ctx.flow.get(1)
  assert.equal(task.pr.revisions[0].reviews.length, 0)
  assert.equal(task.pr.revisions[1].reviews.length, 0)
})

test('e2e accepted operation retry does not duplicate dispatch', async t => {
  const ctx = await setup(t, { requiredChecks: [] })
  const first = await ctx.runtime.dispatch({ repo: ctx.root, taskId: 1, role: 'implement', operationId: 'initial', prompt: '实现', cwd: ctx.root }, ctx.parent, ctx.signal)
  const again = await ctx.runtime.dispatch({ repo: ctx.root, taskId: 1, role: 'implement', operationId: 'initial', prompt: '实现', cwd: ctx.root }, ctx.parent, ctx.signal)
  assert.equal(again.duplicate, true, 'an accepted retry must report duplicate instead of re-dispatching')
  assert.equal(again.childId, first.childId)
  assert.equal(ctx.flow.get(1).bindings.implement.childId, first.childId)
  assert.equal(ctx.backend.calls.filter(c => c.type === 'start').length, 1, 'accepted retry must not start a second child')
  assert.equal(ctx.backend.calls.filter(c => c.type === 'send').length, 0, 'accepted retry must not send again')
  // The same guarantee holds for a bound reviewer retried with the same operationId.
  ctx.git('checkout', '-b', 'task/rev')
  const h1 = ctx.commit('v1\n')
  await publishRevision(ctx, h1)
  const r1 = await ctx.runtime.dispatch({ repo: ctx.root, taskId: 1, role: 'review-a', operationId: 'rev-1', prompt: '审核', cwd: ctx.root }, ctx.parent, ctx.signal)
  const r2 = await ctx.runtime.dispatch({ repo: ctx.root, taskId: 1, role: 'review-a', operationId: 'rev-1', prompt: '审核', cwd: ctx.root }, ctx.parent, ctx.signal)
  assert.equal(r2.duplicate, true)
  assert.equal(r2.childId, r1.childId)
  const reviewStarts = ctx.backend.calls.filter(c => c.type === 'start' && JSON.stringify(c.args).includes('review-a')).length
  assert.equal(reviewStarts, 1, 'review retry must not start a second reviewer child')
})

test('e2e uncertain feedback remains blocked without evidence', async t => {
  const ctx = await setup(t, { requiredChecks: [] })
  await ctx.runtime.dispatch({ repo: ctx.root, taskId: 1, role: 'implement', operationId: 'initial', prompt: '实现', cwd: ctx.root }, ctx.parent, ctx.signal)
  const implementChildId = ctx.flow.get(1).bindings.implement.childId
  const startsBefore = ctx.backend.calls.filter(c => c.type === 'start').length
  // Delivery fails after acceptance is unknown: the send times out.
  ctx.backend.sendMessage = async (p, childId, content) => { ctx.backend.calls.push({ type: 'send', childId, content }); throw new Error('send timed out') }
  await assert.rejects(
    ctx.runtime.deliverFeedback(ctx.parent, { repo: ctx.root, taskId: 1, text: '修复', source: { sessionId: 'lead-1', messageId: 'u-1' }, signal: ctx.signal }),
    /timed out/,
  )
  const afterFailure = ctx.flow.get(1)
  assert.equal(afterFailure.operations['fb-1-1'].state, 'uncertain')
  assert.ok(afterFailure.timeline.some(e => e.kind === 'feedback' && e.feedbackVersion === 1), 'the feedback event must be preserved in the ledger')
  // A retry without delivery evidence must stay blocked, name the operation, and never blind-resend.
  await assert.rejects(
    ctx.runtime.deliverFeedback(ctx.parent, { repo: ctx.root, taskId: 1, text: '修复', source: { sessionId: 'lead-1', messageId: 'u-1' }, signal: ctx.signal }),
    error => {
      const message = String(error.message)
      return /未确认|uncertain/.test(message) && message.includes('fb-1-1')
    },
    'the blocked diagnostic must name the uncertain feedback operation',
  )
  assert.equal(ctx.backend.calls.filter(c => c.type === 'start').length, startsBefore, 'no-evidence retry must not start a new implement child')
  assert.equal(ctx.backend.calls.filter(c => c.type === 'send').length, 1, 'no-evidence retry must not send again')
  assert.equal(ctx.flow.get(1).bindings.implement.childId, implementChildId, 'the implement binding must be preserved')
  assert.equal(ctx.flow.get(1).operations['fb-1-1'].state, 'uncertain')
})
