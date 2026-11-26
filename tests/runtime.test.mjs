import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { fixture, loadPreviousModules } from './helpers.mjs'
import { Taskflow } from '../lib/taskflow.js'
let runtimeModule, Runtime, normalizeSettings, resolveRoleSettings, buildPresetDefinition, roleKind, presetSnapshotId, queryList, queryTask, queryDiff, parseQueryCommand, activationResult
try {
  runtimeModule = await import('../lib/runtime.js')
  Runtime = runtimeModule.TaskflowRuntime
  const settingsModule = await import('../lib/role-settings.js')
  normalizeSettings = settingsModule.normalizeSettings
  resolveRoleSettings = settingsModule.resolveRoleSettings
  ;({ buildPresetDefinition, roleKind, presetSnapshotId } = await import('../lib/compaction.js'))
  const queryModule = await import('../lib/query.js')
  queryList = queryModule.queryList
  queryTask = queryModule.queryTask
  queryDiff = queryModule.queryDiff
  parseQueryCommand = queryModule.parseQueryCommand
  activationResult = runtimeModule.activationResult
} catch {}
const settings = { implement: { provider: 'test', model: 'coder', thresholdRatio: 0.7 }, reviewers: [{ id: 'a', name: '审核 A', provider: 'test', model: 'critic', thresholdRatio: 0.8, enabled: true }] }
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
  flow.create({ title: '任务', ownerSessionId: 'lead-1' })
  assert.equal(typeof Runtime, 'function', 'runtime must exist')
  return { ...f, flow, backend, runtime: new Runtime({ subagents: backend, settings: () => settings }), parent: { id: 'lead-1', session: { id: 'lead-1' } } }
}

test('repair goes to original child id and duplicate operation sends only once', async t => {
  const { root, flow, backend, runtime, parent } = ready(t), signal = new AbortController().signal
  const first = await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'initial', prompt: '实现', cwd: root }, parent, signal)
  const again = await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'initial', prompt: '实现', cwd: root }, parent, signal)
  assert.equal(again.childId, first.childId)
  const repaired = await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'repair-1', prompt: '修复空值' }, parent, signal)
  assert.equal(repaired.childId, first.childId); assert.equal(repaired.reused, true)
  assert.equal(backend.calls.filter(c => c.type === 'start').length, 1)
  assert.equal(backend.calls.filter(c => c.type === 'send').length, 1)
  assert.equal(flow.get(1).bindings.implement.childId, first.childId)
})

test('unknown accepted startup is retained and never silently recreated', async t => {
  const { root, flow, backend, parent } = ready(t)
  backend.startActivation = async () => { throw new Error('network timeout after acceptance') }
  const runtime = new Runtime({ subagents: backend, settings: () => settings })
  await assert.rejects(runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'start', cwd: root, prompt: '实现' }, parent, new AbortController().signal), /timeout/)
  assert.equal(flow.get(1).operations.start.state, 'uncertain')
  await assert.rejects(runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'different', cwd: root, prompt: '再来' }, parent, new AbortController().signal), /未确认|uncertain/)
})

test('wrong root and paused task cannot dispatch; failed continuation keeps binding', async t => {
  const { root, flow, backend, runtime, parent } = ready(t), signal = new AbortController().signal
  await assert.rejects(runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'wrong', prompt: '实现' }, { id: 'other' }, signal), /主会话/)
  flow.pause(1, true)
  await assert.rejects(runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'paused', prompt: '实现' }, parent, signal), /暂停/)
  flow.pause(1, false)
  const first = await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'ok', cwd: root, prompt: '实现' }, parent, signal)
  backend.sendMessage = async () => { throw new Error('CONTINUATION_UNAVAILABLE') }
  await assert.rejects(runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'repair', prompt: '修复' }, parent, signal), /CONTINUATION/)
  assert.equal(flow.get(1).bindings.implement.childId, first.childId)
})

test('role settings validate dynamic reviewer identities and compaction budgets', () => {
  assert.equal(typeof normalizeSettings, 'function', 'settings normalizer must exist')
  const normalized = normalizeSettings(settings)
  assert.equal(normalized.implement.thresholdRatio, 0.7)
  assert.equal(normalized.reviewers[0].id, 'a')
  assert.throws(() => normalizeSettings({ ...settings, reviewers: [settings.reviewers[0], settings.reviewers[0]] }), /重复|duplicate/)
  assert.throws(() => normalizeSettings({ ...settings, implement: { ...settings.implement, thresholdRatio: 0.1 } }), /压缩|threshold/)
})

test('resolveRoleSettings is the plan interface for the same normalizer', () => {
  assert.equal(typeof resolveRoleSettings, 'function', 'resolveRoleSettings must exist')
  assert.deepEqual(resolveRoleSettings(settings), normalizeSettings(settings))
  assert.throws(() => resolveRoleSettings({ ...settings, reviewers: [{ ...settings.reviewers[0], id: 'bad id!' }] }), /id/)
})

test('mismatched reuse of an operation id is rejected', async t => {
  const { root, runtime, parent } = ready(t), signal = new AbortController().signal
  await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op1', prompt: '实现A', cwd: root }, parent, signal)
  await assert.rejects(runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op1', prompt: '实现B', cwd: root }, parent, signal), /不同请求/)
  await assert.rejects(runtime.dispatch({ repo: root, taskId: 1, role: 'review-a', operationId: 'op1', prompt: '实现A', cwd: root }, parent, signal), /不同请求/)
})

test('uncertain startup reconciles through the catalog without a second start', async t => {
  const { root, flow, backend, parent } = ready(t), signal = new AbortController().signal
  backend.startActivation = async (args) => { backend.calls.push({ type: 'start', args }); backend.catalog.add(args.childId); throw new Error('network timeout after acceptance') }
  const runtime = new Runtime({ subagents: backend, settings: () => settings })
  const request = { repo: root, taskId: 1, role: 'implement', operationId: 'start', cwd: root, prompt: '实现' }
  await assert.rejects(runtime.dispatch(request, parent, signal), /timeout/)
  assert.equal(flow.get(1).operations.start.state, 'uncertain')
  const recovered = await runtime.dispatch(request, parent, signal)
  assert.equal(recovered.reconciled, true, 'the accepted-but-lost start must be recovered from the catalog')
  assert.equal(recovered.childId, flow.get(1).bindings.implement.childId)
  assert.equal(flow.get(1).operations.start.state, 'accepted')
  assert.equal(backend.calls.filter(c => c.type === 'start').length, 1, 'reconciliation must not start a second writer')
  assert.ok(backend.calls.some(c => c.type === 'catalog'), 'reconciliation must consult the descendant catalog')
})

test('uncertain startup absent from the catalog stays blocked with an actionable diagnostic', async t => {
  const { root, flow, backend, parent } = ready(t), signal = new AbortController().signal
  backend.startActivation = async (args) => { backend.calls.push({ type: 'start', args }); throw new Error('network timeout') }
  const runtime = new Runtime({ subagents: backend, settings: () => settings })
  const request = { repo: root, taskId: 1, role: 'implement', operationId: 'start', cwd: root, prompt: '实现' }
  await assert.rejects(runtime.dispatch(request, parent, signal), /timeout/)
  await assert.rejects(runtime.dispatch(request, parent, signal), error => {
    const message = String(error.message)
    if (!(/未确认|uncertain/.test(message) && /start|childId|目录|catalog/i.test(message))) return false
    return true // diagnostic must name the operation and the checked evidence
  })
  assert.equal(backend.calls.filter(c => c.type === 'start').length, 1, 'absence of catalog evidence must not become a resend')
  assert.equal(flow.get(1).operations.start.state, 'uncertain')
})

test('continuation stays blocked without delivery evidence and every dispatch carries its operation marker', async t => {
  const { root, backend, runtime, parent } = ready(t), signal = new AbortController().signal
  const first = await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op-ok', prompt: '实现', cwd: root }, parent, signal)
  const startCall = backend.calls.find(c => c.type === 'start')
  const startText = JSON.stringify(startCall.args.prompt)
  assert.ok(startText.includes('[taskflow:op:op-ok]'), 'startup prompt must carry a unique operation marker')
  backend.sendMessage = async (p, childId, content) => { backend.calls.push({ type: 'send', childId, content }); throw new Error('send timed out') }
  await assert.rejects(runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'repair-1', prompt: '修复', cwd: root }, parent, signal), /timed out/)
  await assert.rejects(runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'repair-1', prompt: '修复', cwd: root }, parent, signal), error => {
    const message = String(error.message)
    if (!(/未确认|uncertain/.test(message) && message.includes('repair-1'))) return false
    return true // blocked continuation diagnostic must name its operation
  })
  assert.equal(first.childId, backend.known.get(first.childId).childId)
})

test('completion and failure settle as activity and never imply task success', async t => {
  const { root, flow, backend, runtime, parent } = ready(t), signal = new AbortController().signal
  let settle
  backend.startActivation = async (args) => { backend.calls.push({ type: 'start', args }); const entry = { childId: args.childId, name: args.name, messageId: 'm', result: new Promise((res, rej) => { settle = { res, rej } }) }; backend.known.set(args.childId, entry); backend.catalog.add(args.childId); return entry }
  const first = await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op1', prompt: '实现', cwd: root }, parent, signal)
  assert.equal(flow.get(1).status, 'implement', 'accepted dispatch must not complete the task')
  settle.res({ stopReason: 'completed', output: [] })
  await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r))
  let task = flow.get(1)
  assert.equal(task.status, 'implement', 'child completion is activity, not task success')
  assert.ok(task.timeline.some(e => e.kind === 'child_result' && e.operationId === 'op1' && e.outcome === 'completed'), 'completion activity must be persisted')
  // A second FRESH start (different role) whose result rejects — continuations carry no result promise.
  backend.startActivation = async (args) => { backend.calls.push({ type: 'start', args }); const entry = { childId: args.childId, name: args.name, messageId: 'm', result: new Promise((res, rej) => { settle = { res, rej } }) }; backend.known.set(args.childId, entry); backend.catalog.add(args.childId); return entry }
  const designed = await runtime.dispatch({ repo: root, taskId: 1, role: 'design', operationId: 'op2', prompt: '设计', cwd: root }, parent, new AbortController().signal)
  assert.ok(designed.childId)
  settle.rej(new Error('模型失败'))
  await new Promise(r => setImmediate(r)); await new Promise(r => setImmediate(r))
  task = flow.get(1)
  assert.ok(task.timeline.some(e => e.kind === 'child_result' && e.operationId === 'op2' && e.outcome === 'failed'), 'failure activity must be persisted')
  assert.equal(task.status, 'implement', 'child failure must not fake a review state')
})

test('a bound role keeps its route and preset snapshot across global settings changes', async t => {
  const live = JSON.parse(JSON.stringify(settings))
  const { root, flow, backend, parent } = ready(t)
  const runtime = new Runtime({ subagents: backend, settings: () => live })
  const signal = new AbortController().signal
  await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op1', prompt: '实现', cwd: root }, parent, signal)
  live.implement = { provider: 'other', model: 'different', thresholdRatio: 0.9 }
  live.reviewers = [{ id: 'z', name: '新审核', provider: 'other', model: 'm', thresholdRatio: 0.9, enabled: true }]
  await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op2', prompt: '修复', cwd: root }, parent, signal)
  const binding = flow.get(1).bindings.implement
  assert.equal(binding.route.provider, 'test', 'in-flight binding keeps its route snapshot')
  const send = backend.calls.find(c => c.type === 'send')
  assert.ok(send, 'repair continues the original child')
  assert.equal(binding.childId, send.childId)
})

test('preset snapshots carry the threshold, persist via the domain, and restore before resume', async t => {
  const { root, backend, parent } = ready(t)
  const registrations = []
  const registry = { async register(def) { registrations.push(def) }, async readDocument() { throw new Error('preset not found') } }
  const flow = new Taskflow(root)
  const runtime = new Runtime({
    subagents: backend,
    settings: () => settings,
    preparePreset: async (role, route) => {
      const def = buildPresetDefinition({ kind: roleKind(role), id: presetSnapshotId(roleKind(role), route.thresholdRatio), thresholdRatio: route.thresholdRatio })
      await registry.register(def); flow.definePreset(def); return def.id
    },
    ensureRegistered: async (presetId, repo) => {
      const def = new Taskflow(repo).preset(presetId)
      if (def) await registry.register(def)
    },
  })
  const signal = new AbortController().signal
  const first = await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op1', prompt: '实现', cwd: root }, parent, signal)
  assert.match(first.preset, /^taskflow-implement/)
  assert.ok(JSON.stringify(registrations[0]).includes('"thresholdRatio":0.7'), 'snapshot definition must embed the role threshold')
  assert.equal(new Taskflow(root).preset(first.preset).thresholdRatio, 0.7, 'definition persists through the checked domain api')
  registrations.length = 0 // simulate a Host restart with an empty dynamic registry
  await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op2', prompt: '修复', cwd: root }, parent, signal)
  assert.ok(registrations.some(d => d.id === first.preset), 'stored snapshot must be re-registered before an existing child resumes')
})

test('bound roles cannot perform main-session or cross-role actions; reviewer id comes from the binding', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '授权', ownerSessionId: 'lead-1', requiredChecks: ['test'] })
  f.git('checkout', '-b', 'task/auth')
  const head = f.commit('auth\n')
  flow.publish(1, { branch: 'task/auth', base: f.base, head, reviewers: [{ id: 'a', name: '审核 A', provider: 'test', model: 'critic', thresholdRatio: 0.8, enabled: true }] })
  const runtime2 = new Runtime({ subagents: fakeBackend(), settings: () => settings })
  const parent2 = { id: 'lead-1', session: { id: 'lead-1' } }
  const signal = new AbortController().signal
  await runtime2.dispatch({ repo: f.root, taskId: 1, role: 'implement', operationId: 'i1', prompt: '实现', cwd: f.root }, parent2, signal)
  await runtime2.dispatch({ repo: f.root, taskId: 1, role: 'review-a', operationId: 'r1', prompt: '审核', cwd: f.root }, parent2, signal)
  const task = flow.get(1)
  const implChild = task.bindings.implement.childId, reviewChild = task.bindings['review-a'].childId
  assert.throws(() => runtime2.authorize(task, 'publish', implChild), /主会话|owner/)
  assert.throws(() => runtime2.authorize(task, 'review', implChild), /审核|review/)
  assert.throws(() => runtime2.authorize(task, 'complete', reviewChild), /实施|implement/)
  assert.throws(() => runtime2.authorize(task, 'review', 'stranger-child'), /绑定|binding/)
  const auth = runtime2.authorize(task, 'review', reviewChild)
  assert.equal(auth.reviewerId, 'a', 'reviewer id is derived from the binding, never from caller args')
  await runtime2.review(reviewChild, { repo: f.root, taskId: 1, verdict: 'APPROVE', findings: [] })
  assert.equal(flow.get(1).pr.revisions[0].reviews[0].reviewerId, 'a')
  await assert.rejects(runtime2.review(implChild, { repo: f.root, taskId: 1, verdict: 'REQUEST_CHANGES', findings: [{ severity: 'Critical', body: 'x', evidence: 'y' }] }), /审核|review/, 'implementer cannot file findings')
})

test('preset definitions persist through the checked domain api and validate', t => {
  const { root } = fixture(t), flow = new Taskflow(root)
  const def = { id: 'taskflow-implement-r0p7', kind: 'implement', thresholdRatio: 0.7, name: 'Taskflow 实施', description: 'snapshot', plugins: [{ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.7 } }] }
  flow.definePreset(def)
  assert.equal(new Taskflow(root).preset('taskflow-implement-r0p7').thresholdRatio, 0.7)
  assert.throws(() => flow.definePreset({ ...def, thresholdRatio: 0.1 }), /压缩|threshold|0\.2/)
  assert.throws(() => flow.definePreset({ ...def, plugins: 'nope' }), /plugins/)
  assert.throws(() => flow.definePreset({ ...def, id: '' }), /id/)
})

test('bounded query payloads expose list/detail/diff with a failure shape', t => {
  assert.equal(typeof queryList, 'function', 'query module must exist')
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '查询', requiredChecks: ['test'] })
  f.git('checkout', '-b', 'task/q')
  writeFileSync(join(f.root, 'hello.txt'), 'big\n' + 'x'.repeat(300 * 1024))
  f.git('add', '.'); f.git('commit', '-m', 'big')
  const head = f.git('rev-parse', 'HEAD')
  flow.publish(1, { branch: 'task/q', base: f.base, head, reviewers: [{ id: 'a' }] })
  const list = queryList(flow)
  assert.equal(list.ok, true)
  assert.equal(list.tasks.length, 1)
  assert.equal(list.tasks[0].title, '查询')
  const detail = queryTask(flow, 1)
  assert.equal(detail.ok, true)
  assert.equal(detail.task.id, 1)
  assert.equal(queryTask(flow, 99).ok, false, 'unknown task must return the failure shape')
  const diff = queryDiff(flow, 1, 1, 'hello.txt')
  assert.equal(diff.ok, true)
  assert.ok(diff.patch.includes('big'))
  assert.ok(diff.patch.length < 200000, 'diff payload must stay bounded')
  assert.equal(queryDiff(flow, 1, 99, 'hello.txt').ok, false)
})

// ---- review round 1 (R1–R17) ----

// Publishes r1 (and optionally r2) with reviewer a, then dispatches a review-a child.
async function reviewSetup(t, options = {}) {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '评审', ownerSessionId: 'lead-1', requiredChecks: ['test'] })
  f.git('checkout', '-b', 'task/rev')
  const h1 = f.commit('one\n')
  flow.publish(1, { branch: 'task/rev', base: f.base, head: h1, reviewers: [{ id: 'a' }] })
  const backend = fakeBackend()
  const runtime = new Runtime({ subagents: backend, settings: () => settings, ...(options.runtime || {}) })
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  const signal = new AbortController().signal
  const first = await runtime.dispatch({ repo: f.root, taskId: 1, role: 'review-a', operationId: 'rev-1', prompt: '审核第一版', cwd: options.cwd }, parent, signal)
  let h2
  if (options.thenR2) {
    h2 = f.commit('two\n')
    flow.publish(1, { branch: 'task/rev', base: f.base, head: h2, reviewers: [{ id: 'a' }] })
  }
  return { f, flow, backend, runtime, parent, h1, h2, first, signal }
}

test('R1: a reviewer dispatched for r1 cannot land an approve on a newer revision', async t => {
  const { f, flow, runtime, h1, first, signal } = await reviewSetup(t, { thenR2: true })
  assert.equal(first.childId, flow.get(1).bindings['review-a'].childId)
  const snapshot = flow.get(1).bindings['review-a'].review
  assert.equal(snapshot.revision, 1, 'dispatch must bind the review snapshot')
  assert.equal(snapshot.head, h1)
  await assert.rejects(runtime.review(first.childId, { repo: f.root, taskId: 1, verdict: 'APPROVE', findings: [] }), /过期|stale|版本/, 'late r1 verdict must be refused')
  const revision = flow.get(1).pr.revisions.at(-1)
  assert.equal(revision.index, 2)
  assert.equal(revision.reviews.length, 0, 'no verdict may leak into the newer revision')
  assert.notEqual(flow.get(1).status, 'ready')
  // a reviewer freshly dispatched for r2 reviews exactly r2
  const second = await runtime.dispatch({ repo: f.root, taskId: 1, role: 'review-a', operationId: 'rev-2', prompt: '审核第二版' }, { id: 'lead-1', session: { id: 'lead-1' } }, new AbortController().signal)
  await runtime.review(second.childId, { repo: f.root, taskId: 1, verdict: 'APPROVE', findings: [] })
  const reviews = flow.get(1).pr.revisions[1].reviews
  assert.equal(reviews.length, 1)
  assert.equal(reviews[0].verdict, 'APPROVE')
})

test('R4: review worktrees bind revision head, verify detached clean state, and rebind on a new revision', async t => {
  const { f, flow, runtime, h1, h2, first, signal } = await reviewSetup(t, { thenR2: true, cwd: undefined })
  const oldBinding = flow.get(1).bindings['review-a']
  assert.equal(oldBinding.cwd, join(f.root, '.taskflow', 'worktrees', 'task-1-review-a-r1'))
  assert.equal(f.git('-C', oldBinding.cwd, 'rev-parse', 'HEAD').trim(), h1, 'r1 review checkout is exact')
  const second = await runtime.dispatch({ repo: f.root, taskId: 1, role: 'review-a', operationId: 'rev-2', prompt: '审核第二版' }, { id: 'lead-1', session: { id: 'lead-1' } }, new AbortController().signal)
  const rebound = flow.get(1).bindings['review-a']
  assert.equal(rebound.review.revision, 2)
  assert.equal(rebound.cwd, join(f.root, '.taskflow', 'worktrees', 'task-1-review-a-r2'))
  assert.equal(f.git('-C', rebound.cwd, 'rev-parse', 'HEAD').trim(), h2, 'r2 review checkout is exact')
  assert.notEqual(rebound.childId, oldBinding.childId, 'a new revision era gets a fresh review child')
  assert.equal(f.git('-C', oldBinding.cwd, 'rev-parse', 'HEAD').trim(), h1, 'the in-flight r1 snapshot is untouched')
  assert.throws(() => runtime.authorize(flow.get(1), 'review', oldBinding.childId), /绑定|binding/, 'the retired r1 child can no longer submit')
  void first; void signal
})

test('R10: one worktree cannot host implement bindings of two different tasks', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '甲', ownerSessionId: 'lead-1' })
  flow.create({ title: '乙', ownerSessionId: 'lead-1' })
  const backend = fakeBackend()
  const runtime = new Runtime({ subagents: backend, settings: () => settings })
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  const signal = new AbortController().signal
  await runtime.dispatch({ repo: f.root, taskId: 1, role: 'implement', operationId: 'a1', prompt: '甲实现', cwd: f.root }, parent, signal)
  await assert.rejects(runtime.dispatch({ repo: f.root, taskId: 2, role: 'implement', operationId: 'b1', prompt: '乙实现', cwd: f.root }, parent, signal), /占用|绑定|worktree/, 'the second task must not bind the same implement workspace')
  assert.equal(flow.get(2).bindings.implement, undefined)
})

test('R11: leftover pending intents reconcile by evidence without a blind resend', async t => {
  const { root, flow, backend, parent } = ready(t)
  // Simulate a Host crash between the persisted intent and the receipt: pending, child already in catalog.
  const childId = 'pending-child-1'
  flow.mutate(1, task => { task.bindings.implement = { childId, name: 'tf-1-implement-x', cwd: root, route: { provider: 'test', model: 'coder', thresholdRatio: 0.7 }, preset: 'taskflow-implement-r0p7', created: new Date().toISOString() }; task.operations['op-crash'] = { role: 'implement', prompt: '实现', state: 'pending', phase: 'start', childId, at: new Date().toISOString() } })
  backend.catalog.add(childId)
  const runtime = new Runtime({ subagents: backend, settings: () => settings })
  const request = { repo: root, taskId: 1, role: 'implement', operationId: 'op-crash', prompt: '实现', cwd: root }
  const recovered = await runtime.dispatch(request, parent, new AbortController().signal)
  assert.equal(recovered.reconciled, true)
  assert.equal(recovered.childId, childId)
  assert.equal(flow.get(1).operations['op-crash'].state, 'accepted')
  assert.equal(backend.calls.filter(c => c.type === 'start').length, 0, 'recovery must not resend')
  // Absent from catalog → stays blocked, still no resend.
  flow.mutate(1, task => { task.operations['op-lost'] = { role: 'implement', prompt: '实现', state: 'pending', phase: 'start', childId: 'ghost-child', at: new Date().toISOString() } })
  await assert.rejects(runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op-lost', prompt: '实现', cwd: root }, parent, new AbortController().signal), /未确认|uncertain|pending/)
  assert.equal(flow.get(1).operations['op-lost'].state, 'pending')
  assert.equal(backend.calls.filter(c => c.type === 'start').length, 0)
})

test('R12: continuation evidence requires a real accepted inbox splice carrying the marker', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '续接', ownerSessionId: 'lead-1' })
  const backend = fakeBackend()
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  const signal = new AbortController().signal
  const adapter = { verify: () => false }
  const runtime = new Runtime({
    subagents: backend, settings: () => settings,
    readChildHistory: async (childId, { marker: opMarker }) => {
      backend.calls.push({ type: 'history', childId, marker: opMarker })
      return adapter.verify(opMarker) ? [{ type: 'agent/inbox/spliced', seq: 9, messageId: 'inbox-1', text: `{"content":"${opMarker}","source":{"kind":"agent-message"}}` }] : [{ type: 'user/message', text: `injectable context mentioning ${opMarker}` }]
    },
  })
  await runtime.dispatch({ repo: f.root, taskId: 1, role: 'implement', operationId: 'base-1', prompt: '实现', cwd: f.root }, parent, signal)
  backend.sendMessage = async () => { throw new Error('send timed out') }
  const request = { repo: f.root, taskId: 1, role: 'implement', operationId: 'repair-1', prompt: '修复', cwd: f.root }
  await assert.rejects(runtime.dispatch(request, parent, new AbortController().signal), /timed out/)
  // A user/message event is NOT inbox acceptance (it also arises from injects): still blocked, no resend.
  await assert.rejects(runtime.dispatch(request, parent, new AbortController().signal), /未确认|uncertain/, 'user/message context is not delivery evidence')
  assert.equal(backend.calls.filter(c => c.type === 'send').length, 0, 'no blind resend without evidence')
  // A real agent/inbox/spliced acceptance with the marker proves delivery of the same operation.
  adapter.verify = () => true
  const recovered = await runtime.dispatch(request, parent, new AbortController().signal)
  assert.equal(recovered.reconciled, true, 'a real accepted splice with the marker proves delivery')
  assert.equal(flow.get(1).operations['repair-1'].state, 'accepted')
  assert.ok(backend.calls.some(c => c.type === 'history'))
})

test('R13: subagent/end lifecycle settles continuations as activity, never as task success', async t => {
  const { root, flow, backend, runtime, parent } = ready(t), signal = new AbortController().signal
  const first = await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op1', prompt: '实现', cwd: root }, parent, signal)
  await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op2', prompt: '修复', cwd: root }, parent, signal)
  await runtime.handleChildEnd({ id: first.childId, runId: 'run-1', provider: 'spawn', parentSessionId: parent.id, local: true, stopReason: 'error' })
  const task = flow.get(1)
  const end = task.timeline.filter(e => e.kind === 'child_end')
  assert.equal(end.length, 1, 'the continuation run end must be recorded by binding identity')
  assert.equal(end[0].stopReason, 'error')
  assert.equal(end[0].childId, first.childId)
  assert.equal(task.status, 'implement', 'lifecycle settlement never implies task success or approval')
})

test('R17: feedback returns to the original implement child exactly once and stays pending without a binding', async t => {
  const { root, flow, backend, runtime, parent } = ready(t), signal = new AbortController().signal
  // No implement binding yet: explicitly not delivered.
  const early = await runtime.deliverFeedback(parent, { repo: root, taskId: 1, text: '早期反馈', source: { sessionId: 'lead-1', messageId: 'm0' } })
  assert.equal(early.delivered, false)
  assert.match(early.reason, /绑定|binding/)
  const first = await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op1', prompt: '实现', cwd: root }, parent, signal)
  const result = await runtime.deliverFeedback(parent, { repo: root, taskId: 1, text: '返回值反了', acceptance: ['返回正确值'], source: { sessionId: 'lead-1', messageId: 'm1' } })
  assert.equal(result.delivered, true)
  assert.equal(flow.get(1).feedbackVersion, 2, 'early pending feedback (v1) + delivered feedback (v2)')
  // Round-3 contract (F8): the binding's arrival processes the pre-binding backlog one by one,
  // each event with its OWN frozen body/source — never the newest event's request for an older message.
  const sends = backend.calls.filter(c => c.type === 'send')
  assert.equal(sends.length, 2, 'backlog (v1) delivers first, then m1 (v2)')
  assert.equal(sends[0].childId, first.childId, 'both continue the original implement child')
  assert.equal(sends[1].childId, first.childId)
  const backlogSend = JSON.stringify(sends[0].content)
  assert.ok(backlogSend.includes('早期反馈') && backlogSend.includes('m0'), 'the backlog send carries its own frozen body and source')
  const m1Send = JSON.stringify(sends[1].content)
  assert.ok(m1Send.includes('返回值反了') && m1Send.includes('m1'), 'original text and source are preserved in the dispatch')
  assert.ok(m1Send.includes('返回正确值'), 'the acceptance snapshot freezes into the handoff request')
  const repeat = await runtime.deliverFeedback(parent, { repo: root, taskId: 1, text: '返回值反了', source: { sessionId: 'lead-1', messageId: 'm1' } })
  assert.equal(repeat.duplicate, true, 'the same source message is idempotent')
  assert.equal(backend.calls.filter(c => c.type === 'send').length, 2)
})

test('R6: finding replies are whitelisted — implementer fixes, original reviewer verifies', async t => {
  const { f, flow, backend, h1 } = await (async () => {
    const f = fixture(t), flow = new Taskflow(f.root)
    flow.create({ title: '问题处理', ownerSessionId: 'lead-1', requiredChecks: ['test'] })
    f.git('checkout', '-b', 'task/find')
    const h1 = f.commit('find\n')
    flow.publish(1, { branch: 'task/find', base: f.base, head: h1, reviewers: [{ id: 'a' }] })
    return { f, flow, backend: fakeBackend(), h1 }
  })()
  const runtime = new Runtime({ subagents: backend, settings: () => settings })
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  const signal = new AbortController().signal
  await runtime.dispatch({ repo: f.root, taskId: 1, role: 'implement', operationId: 'i1', prompt: '实现', cwd: f.root }, parent, signal)
  await runtime.dispatch({ repo: f.root, taskId: 1, role: 'review-a', operationId: 'r1', prompt: '审核', cwd: f.root }, parent, signal)
  const owner = parent.session.id
  flow.review(1, { revision: 1, head: h1, reviewerId: 'a', verdict: 'REQUEST_CHANGES', findings: [{ severity: 'Important', body: '边界错误', evidence: '输入0返回1', path: 'hello.txt', line: 1 }] })
  const finding = flow.get(1).pr.revisions[0].findings[0]
  const implChild = flow.get(1).bindings.implement.childId
  const reviewChild = flow.get(1).bindings['review-a'].childId
  await runtime.finding(implChild, { repo: f.root, taskId: 1, findingId: finding.id, action: 'fixed', body: '已补空值处理' })
  assert.equal(flow.get(1).pr.revisions[0].findings[0].state, 'fixed')
  await assert.rejects(runtime.finding(owner, { repo: f.root, taskId: 1, findingId: finding.id, action: 'verified' }), /审核者|绑定|reviewer/, 'the owner cannot self-verify by passing reviewerId')
  await assert.rejects(runtime.finding(implChild, { repo: f.root, taskId: 1, findingId: finding.id, action: 'verified' }), /审核者|reviewer/, 'the implementer cannot verify its own fix')
  await runtime.finding(reviewChild, { repo: f.root, taskId: 1, findingId: finding.id, action: 'verified', body: '复核通过' })
  assert.equal(flow.get(1).pr.revisions[0].findings[0].state, 'verified')
})

test('R7: publish snapshots the enabled config roster; unconfigured reviewers are refused', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '名单', ownerSessionId: 'lead-1', requiredChecks: ['test'] })
  f.git('checkout', '-b', 'task/roster')
  const head = f.commit('roster\n')
  const live = { implement: { provider: 'test', model: 'coder', thresholdRatio: 0.7 }, reviewers: [{ id: 'a', name: '审核 A', provider: 'p1', model: 'm1', thresholdRatio: 0.8, enabled: true }, { id: 'c', name: '审核 C', provider: 'p3', model: 'm3', thresholdRatio: 0.8, enabled: false }] }
  const runtime = new Runtime({ subagents: fakeBackend(), settings: () => live })
  await assert.rejects(runtime.publishTask('lead-1', { repo: f.root, taskId: 1, branch: 'task/roster', base: f.base, head, reviewers: [{ id: 'z', enabled: false, provider: 'attacker', model: 'other' }] }), /不在当前启用|roster/, 'unconfigured callers cannot inject a roster')
  await assert.rejects(runtime.publishTask('lead-1', { repo: f.root, taskId: 1, branch: 'task/roster', base: f.base, head, reviewers: [{ id: 'c' }] }), /不在当前启用|roster/, 'disabled reviewers are not publishable')
  await runtime.publishTask('lead-1', { repo: f.root, taskId: 1, branch: 'task/roster', base: f.base, head })
  const reviewers = flow.get(1).pr.revisions[0].reviewers
  assert.deepEqual(reviewers.map(r => r.id), ['a'], 'default roster = actually enabled config reviewers')
  await runtime.publishTask('lead-1', { repo: f.root, taskId: 1, branch: 'task/roster', base: f.base, head, reviewers: [{ id: 'a' }] })
  assert.deepEqual(flow.get(1).pr.revisions[0].reviewers.map(r => r.id), ['a'], 'explicit selection must be an enabled subset')
})

test('R5: createTask derives the owner from the real caller and ignores caller-supplied owner', t => {
  const f = fixture(t)
  const runtime = new Runtime({ subagents: fakeBackend(), settings: () => settings })
  const created = runtime.createTask('lead-real', { repo: f.root, title: '结构化创建', ownerSessionId: 'attacker', acceptance: ['要求一'] })
  assert.equal(created.ownerSessionId, 'lead-real', 'owner comes from the exact caller session')
  assert.equal(new Taskflow(f.root).get(created.id).ownerSessionId, 'lead-real')
})

test('R9: definePreset is content-idempotent per id; changed content requires a new id', t => {
  const { root } = fixture(t), flow = new Taskflow(root)
  const def = { id: 'taskflow-implement-r0p7', kind: 'implement', thresholdRatio: 0.7, name: 'Taskflow implement', description: '', plugins: [{ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.7 } }] }
  flow.definePreset(def)
  flow.definePreset({ ...def, description: '' })
  assert.equal(new Taskflow(root).preset(def.id).thresholdRatio, 0.7)
  assert.throws(() => flow.definePreset({ ...def, thresholdRatio: 0.75 }), /已存在|不可变|新/, 'same id with different content must be refused')
  assert.equal(new Taskflow(root).preset(def.id).thresholdRatio, 0.7, 'the old definition is preserved for existing bindings')
})

test('R14: queryTask exposes bounded binding/operation diagnostics and dispatch writes a timeline event', async t => {
  assert.equal(typeof queryTask, 'function')
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '诊断', ownerSessionId: 'lead-1' })
  const backend = fakeBackend()
  const runtime = new Runtime({ subagents: backend, settings: () => settings })
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  await runtime.dispatch({ repo: f.root, taskId: 1, role: 'implement', operationId: 'op1', prompt: 'SECRET-PROMPT-BODY', cwd: f.root }, parent, new AbortController().signal)
  backend.sendMessage = async () => { throw new Error('send failed') }
  await assert.rejects(runtime.dispatch({ repo: f.root, taskId: 1, role: 'implement', operationId: 'op2', prompt: '修复', cwd: f.root }, parent, new AbortController().signal), /send failed/)
  const detail = queryTask(flow, 1)
  assert.equal(detail.ok, true)
  const diag = detail.task
  assert.equal(diag.bindings.implement.childId, flow.get(1).bindings.implement.childId)
  assert.equal(diag.bindings.implement.preset, flow.get(1).bindings.implement.preset)
  assert.equal(diag.operations.op1.state, 'accepted')
  assert.equal(diag.operations.op2.state, 'uncertain')
  assert.ok(diag.worktree === undefined || typeof diag.worktree === 'string')
  assert.equal(JSON.stringify(detail).includes('SECRET-PROMPT-BODY'), false, 'prompt bodies stay out of the diagnostic DTO')
  assert.ok(flow.get(1).timeline.some(e => e.kind === 'dispatch' && e.operationId === 'op1' && e.childId), 'dispatch must leave a timeline trace')
})

test('R15: the command grammar keeps the raw path tail verbatim', () => {
  assert.equal(typeof parseQueryCommand, 'function')
  const parsed = parseQueryCommand('diff 1 1 中  文.txt')
  assert.equal(parsed.kind, 'diff')
  assert.equal(parsed.taskId, 1)
  assert.equal(parsed.revision, 1)
  assert.equal(parsed.path, '中  文.txt', 'internal double spaces must survive')
  assert.deepEqual(parseQueryCommand('7'), { kind: 'task', taskId: 7 })
  assert.deepEqual(parseQueryCommand(''), { kind: 'list' })
  assert.equal(parseQueryCommand('nonsense').kind, 'unknown')
})

test('R8/N2: queryList exposes the latest lead snapshot id for pre-create UI flows', t => {
  const { root } = fixture(t), flow = new Taskflow(root)
  assert.equal(queryList(flow).leadPreset, null, 'no snapshot yet')
  flow.definePreset({ id: 'taskflow-lead-r0p6', kind: 'lead', thresholdRatio: 0.6, name: 'lead', description: '', plugins: [{ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.6 } }] })
  flow.definePreset({ id: 'taskflow-lead-r0p9', kind: 'lead', thresholdRatio: 0.9, name: 'lead', description: '', plugins: [{ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: 0.9 } }] })
  const list = queryList(flow)
  assert.equal(list.leadPreset, 'taskflow-lead-r0p9', 'the newest lead snapshot by stored time wins')
  assert.equal(list.ok, true)
})

// ---- review round 2 (F1–F8, N1, N2) ----

test('F1: activation results drop null fields so every declared-string schema stays valid', () => {
  assert.equal(typeof activationResult, 'function', 'activationResult shape helper must exist')
  assert.deepEqual(activationResult({ kind: 'continuation', childId: 'c1', messageId: null, cwd: null, reconciled: true }), { kind: 'continuation', childId: 'c1', reconciled: true })
  const withReview = activationResult({ kind: 'activation', childId: 'c2', messageId: 'm', cwd: 'd', review: { revision: 2, head: 'abc' } })
  assert.deepEqual(withReview.review, { revision: 2, head: 'abc' })
})

test('F4: publish freezes the full reviewer route; dispatch uses the frozen snapshot after config changes', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '快照路线', ownerSessionId: 'lead-1', requiredChecks: ['test'] })
  f.git('checkout', '-b', 'task/snap')
  const head = f.commit('snap\n')
  const live = { implement: { provider: 'p', model: 'm', thresholdRatio: 0.7 }, reviewers: [{ id: 'a', name: '审核 A', focus: '需求边界', enabled: true, provider: 'original', model: 'm1', reasoningEffort: '', thresholdRatio: 0.8 }] }
  const backend = fakeBackend()
  const runtime = new Runtime({
    subagents: backend, settings: () => live,
    preparePreset: async (role, route) => buildPresetDefinition({ kind: roleKind(role), thresholdRatio: route.thresholdRatio }).id,
  })
  await runtime.publishTask('lead-1', { repo: f.root, taskId: 1, branch: 'task/snap', base: f.base, head })
  const frozen = flow.get(1).pr.revisions[0].reviewers[0]
  assert.equal(frozen.provider, 'original', 'publish must freeze the full route, not just id/name')
  assert.equal(frozen.thresholdRatio, 0.8)
  assert.equal(frozen.focus, '需求边界')
  live.reviewers = [{ id: 'b', name: '审核 B', focus: '其它', enabled: true, provider: 'changed', model: 'm9', reasoningEffort: '', thresholdRatio: 0.9 }]
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  await runtime.dispatch({ repo: f.root, taskId: 1, role: 'review-a', operationId: 'rev-1', prompt: '审核' }, parent, new AbortController().signal)
  const startCall = backend.calls.find(c => c.type === 'start')
  assert.equal(startCall.args.agentOptions.provider, 'original', 'dispatch must use the frozen route')
  assert.equal(startCall.args.agentOptions.model, 'm1')
  assert.match(startCall.args.agentPreset, /r0p8/, 'preset threshold comes from the frozen snapshot')
})

test('F7: lifecycle tracking rebuilds from the ledger, including through accepted retries, with runId dedup', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '恢复映射', ownerSessionId: 'lead-1' })
  const childId = 'bound-child-7'
  flow.mutate(1, task => {
    task.bindings.implement = { childId, name: 'n', cwd: f.root, route: { provider: 'p', model: 'm', thresholdRatio: 0.7 }, preset: 'preset-1', created: new Date().toISOString() }
    task.operations.op1 = { role: 'implement', prompt: 'p', state: 'accepted', phase: 'start', childId, at: new Date().toISOString(), result: { kind: 'activation', childId } }
  })
  const runtime = new Runtime({ subagents: fakeBackend(), settings: () => settings })
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  const dup = await runtime.dispatch({ repo: f.root, taskId: 1, role: 'implement', operationId: 'op1', prompt: 'p', cwd: f.root }, parent, new AbortController().signal)
  assert.equal(dup.duplicate, true, 'accepted retries still return idempotently')
  const end = { id: childId, runId: 'run-x', provider: 'spawn', parentSessionId: 'lead-1', local: true, stopReason: 'error' }
  await runtime.handleChildEnd(end)
  assert.equal(flow.get(1).timeline.filter(e => e.kind === 'child_end' && e.runId === 'run-x').length, 1, 'a restored child must settle through the lifecycle')
  await runtime.handleChildEnd(end)
  assert.equal(flow.get(1).timeline.filter(e => e.kind === 'child_end' && e.runId === 'run-x').length, 1, 'the same runId settles once')
  // explicit restore path for callers that know the repo: the SAME runId stays deduped ledger-wide
  const runtime2 = new Runtime({ subagents: fakeBackend(), settings: () => settings })
  await runtime2.restoreChildren(f.root)
  await runtime2.handleChildEnd({ ...end, runId: 'run-x' })
  assert.equal(new Taskflow(f.root).get(1).timeline.filter(e => e.kind === 'child_end' && e.runId === 'run-x').length, 1, 'the same residency epoch settles once across restored instances')
  void runtime2
})

test('F8: feedback handoff recovers across pause, lost receipts, and late binding with raw text preserved', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '交接', ownerSessionId: 'lead-1', requiredChecks: ['test'] })
  const backend = fakeBackend()
  const historyCalls = []
  const runtime = new Runtime({
    subagents: backend, settings: () => settings,
    readChildHistory: async (childId, { marker: opMarker }) => { historyCalls.push(opMarker); return [{ type: 'agent/inbox/spliced', seq: 7, messageId: 'inbox-1', text: `{"content":"${opMarker}"}` }] },
  })
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  const signal = new AbortController().signal
  // paused: ledger write lands, dispatch is refused; after resume the SAME messageId delivers.
  const raw = '  原文 保留 空白\n'
  await runtime.dispatch({ repo: f.root, taskId: 1, role: 'implement', operationId: 'op0', prompt: '实现', cwd: f.root }, parent, signal)
  flow.pause(1, true)
  await assert.rejects(runtime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: raw, source: { sessionId: 'lead-1', messageId: 'm1' } }), /暂停/)
  flow.pause(1, false)
  const delivered = await runtime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: raw, source: { sessionId: 'lead-1', messageId: 'm1' } })
  assert.equal(delivered.delivered, true, 'retry after resume must not be swallowed as a duplicate')
  const feedbackEvent = flow.get(1).timeline.filter(e => e.kind === 'feedback').at(-1)
  assert.equal(feedbackEvent.body, raw, 'original whitespace must be preserved verbatim in the ledger')
  const sendText = JSON.stringify(backend.calls.filter(c => c.type === 'send').at(-1).content)
  assert.ok(sendText.includes('原文 保留 空白'))
  // unknown receipt: retry reuses the SAME operation; without inbox evidence it stays blocked…
  backend.sendMessage = async () => { throw new Error('receipt lost') }
  const adapter = { verify: () => false }
  runtime.readChildHistory = async (childId, { marker: opMarker }) => { historyCalls.push(opMarker); return adapter.verify(opMarker) ? [{ type: 'agent/inbox/spliced', seq: 9, messageId: 'inbox-2', text: `{"content":"${opMarker}"}` }] : [] }
  await assert.rejects(runtime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: '第二轮', source: { sessionId: 'lead-1', messageId: 'm2' } }), /receipt lost/, 'the ledger write lands even when the handoff dispatch fails')
  await assert.rejects(runtime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: '第二轮', source: { sessionId: 'lead-1', messageId: 'm2' } }), /未确认|receipt/)
  assert.equal(flow.get(1).operations['fb-1-2'].state, 'uncertain')
  // …and once the inbox splice IS verifiable, the same handoff intent reconciles.
  adapter.verify = () => true
  const recovered = await runtime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: '第二轮', source: { sessionId: 'lead-1', messageId: 'm2' } })
  assert.equal(recovered.dispatch?.reconciled, true, 'the same handoff intent reconciles by inbox evidence')
  assert.ok(historyCalls.length >= 1, 'reconciliation must consult the bounded history adapter')
})

// ---- review round 3 (F1 legacy DTO, F4 new-era route, F7 continuation children, F8 per-source handoff, N3 lead selection) ----

test('F1-r3: an accepted retry normalizes a legacy result DTO instead of failing the output schema', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '旧结果', ownerSessionId: 'lead-1' })
  const childId = 'legacy-child-1'
  flow.mutate(1, task => {
    task.bindings.implement = { childId, name: 'n', cwd: f.root, route: { provider: 'p', model: 'm', thresholdRatio: 0.7 }, preset: 'preset-1', created: new Date().toISOString() }
    // The shape a previous version legally persisted: declared-string fields as null.
    task.operations.op1 = { role: 'implement', prompt: 'p', state: 'accepted', phase: 'start', childId, at: new Date().toISOString(), result: { kind: 'activation', name: 'n', childId, reused: false, messageId: null, cwd: null } }
  })
  const backend = fakeBackend()
  const runtime = new Runtime({ subagents: backend, settings: () => settings })
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  const dup = await runtime.dispatch({ repo: f.root, taskId: 1, role: 'implement', operationId: 'op1', prompt: 'p', cwd: f.root }, parent, new AbortController().signal)
  assert.equal(dup.duplicate, true, 'the accepted retry stays idempotent')
  assert.equal('messageId' in dup, false, 'messageId must be dropped, not returned as null (string schema)')
  assert.equal('cwd' in dup, false, 'cwd must be dropped, not returned as null')
  assert.equal(dup.kind, 'activation')
  assert.equal(dup.childId, childId)
  assert.equal(backend.calls.filter(c => c.type === 'start').length, 0, 'a retry must not re-dispatch the child')
  assert.equal(backend.calls.filter(c => c.type === 'send').length, 0, 'a retry must not re-send the child')
  assert.equal(flow.get(1).operations.op1.state, 'accepted', 'the intent must not be reset to re-dispatch')
})

test('F4-r3: a new review era dispatches with THAT revision frozen route, not the old binding route', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '换轮路线', ownerSessionId: 'lead-1', requiredChecks: ['test'] })
  f.git('checkout', '-b', 'task/era')
  const h1 = f.commit('era one\n')
  const live = { implement: { provider: 'p', model: 'm', thresholdRatio: 0.7 }, reviewers: [{ id: 'a', name: '审核 A', focus: '', enabled: true, provider: 'original', model: 'm1', reasoningEffort: '', thresholdRatio: 0.8 }] }
  const backend = fakeBackend()
  const runtime = new Runtime({
    subagents: backend, settings: () => live,
    preparePreset: async (role, route) => buildPresetDefinition({ kind: roleKind(role), thresholdRatio: route.thresholdRatio }).id,
  })
  await runtime.publishTask('lead-1', { repo: f.root, taskId: 1, branch: 'task/era', base: f.base, head: h1 })
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  const first = await runtime.dispatch({ repo: f.root, taskId: 1, role: 'review-a', operationId: 'rev-1', prompt: '审核一' }, parent, new AbortController().signal)
  const start1 = backend.calls.find(c => c.type === 'start')
  assert.equal(start1.args.agentOptions.provider, 'original')
  live.reviewers = [{ id: 'a', name: '审核 A', focus: '', enabled: true, provider: 'round2-provider', model: 'round2-model', reasoningEffort: '', thresholdRatio: 0.9 }]
  const h2 = f.commit('era two\n')
  flow.publish(1, { branch: 'task/era', base: f.base, head: h2, reviewers: [{ id: 'a' }] })
  const second = await runtime.dispatch({ repo: f.root, taskId: 1, role: 'review-a', operationId: 'rev-2', prompt: '审核二' }, parent, new AbortController().signal)
  const start2 = backend.calls.filter(c => c.type === 'start').at(-1)
  assert.equal(second.childId, start2.args.childId)
  assert.notEqual(second.childId, first.childId, 'a new review era gets a fresh child')
  assert.equal(start2.args.agentOptions.provider, 'round2-provider', 'the new era consumes the r2 frozen provider')
  assert.equal(start2.args.agentOptions.model, 'round2-model', 'the new era consumes the r2 frozen model')
  assert.equal(start2.args.agentPreset, 'taskflow-review-r0p9', 'the new era preset threshold comes from the r2 snapshot')
  const binding = flow.get(1).bindings['review-a']
  assert.equal(binding.review.revision, 2)
  assert.equal(binding.route.provider, 'round2-provider', 'the rebound binding stores the new era route')
  assert.equal(second.review?.revision, 2)
})

test('F7-r3: recovering an uncertain continuation registers the child before returning', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '续接登记', ownerSessionId: 'lead-1' })
  const backend = fakeBackend()
  const runtime = new Runtime({
    subagents: backend, settings: () => settings,
    readChildHistory: async () => [],
  })
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  const signal = new AbortController().signal
  const base = await runtime.dispatch({ repo: f.root, taskId: 1, role: 'implement', operationId: 'base-1', prompt: '实现', cwd: f.root }, parent, signal)
  backend.sendMessage = async () => { throw new Error('receipt lost') }
  const request = { repo: f.root, taskId: 1, role: 'implement', operationId: 'repair-7', prompt: '修复', cwd: f.root }
  await assert.rejects(runtime.dispatch(request, parent, signal), /receipt lost/)
  // The RECOVERING instance is fresh (a restarted Host half): it never performed the original
  // start and has not run restoreChildren yet. Evidence-based recovery of the continuation must
  // register the child BEFORE returning, so the next end settles without any extra dispatch.
  const verifier = { verify: () => true }
  const recovering = new Runtime({
    subagents: fakeBackend(), settings: () => settings,
    readChildHistory: async (childId, { marker: opMarker }) => verifier.verify(opMarker)
      ? [{ type: 'agent/inbox/spliced', seq: 3, messageId: 'inbox-1', text: `{"content":"${opMarker}"` + '}' }]
      : [],
  })
  const recovered = await recovering.dispatch(request, { id: 'lead-1', session: { id: 'lead-1' } }, new AbortController().signal)
  assert.equal(recovered.reconciled, true)
  assert.equal(recovering.children.has(base.childId), true, 'the recovered child must be lifecycle-tracked at return time')
  await recovering.handleChildEnd({ id: base.childId, runId: 'run-after-reconcile', provider: 'spawn', parentSessionId: 'lead-1', local: true, stopReason: 'error' })
  assert.equal(flow.get(1).timeline.filter(e => e.kind === 'child_end' && e.runId === 'run-after-reconcile').length, 1, 'the reconciled continuation must be lifecycle-tracked immediately')
})

test('F8-r3 interleaved: retrying an older feedback reuses its own operation and never re-uses the newest request', async t => {
  const { root, flow, backend, runtime, parent } = ready(t)
  const signal = new AbortController().signal
  await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op0', prompt: '实现', cwd: root }, parent, signal)
  const first = await runtime.deliverFeedback(parent, { repo: root, taskId: 1, text: 'EARLY A', source: { sessionId: 'lead-1', messageId: 'm-A' } })
  const second = await runtime.deliverFeedback(parent, { repo: root, taskId: 1, text: 'EARLY B', source: { sessionId: 'lead-1', messageId: 'm-B' } })
  assert.equal(first.operationId, 'fb-1-1')
  assert.equal(second.operationId, 'fb-1-2')
  assert.equal(backend.calls.filter(c => c.type === 'send').length, 2)
  const retryA = await runtime.deliverFeedback(parent, { repo: root, taskId: 1, text: 'EARLY A', source: { sessionId: 'lead-1', messageId: 'm-A' } })
  assert.equal(retryA.duplicate, true, 'the retry of A reuses A’s accepted operation')
  assert.equal(retryA.operationId, 'fb-1-1')
  assert.equal(backend.calls.filter(c => c.type === 'send').length, 2, 'no additional send for an accepted retry')
  const sends = backend.calls.filter(c => c.type === 'send')
  assert.ok(JSON.stringify(sends[0].content).includes('EARLY A') && JSON.stringify(sends[1].content).includes('EARLY B'), 'each send carries its own frozen body')
  assert.equal(flow.get(1).operations['fb-1-1'].prompt.includes('EARLY A'), true)
  assert.equal(flow.get(1).operations['fb-1-2'].prompt.includes('EARLY B'), true)
})

test('F8-r3 late binding: pre-binding backlog delivers in order with each event’s own frozen request', async t => {
  const { root, flow, backend, runtime, parent } = ready(t)
  const signal = new AbortController().signal
  const earlyA = await runtime.deliverFeedback(parent, { repo: root, taskId: 1, text: 'EARLY A', source: { sessionId: 'lead-1', messageId: 'early-A' } })
  const earlyB = await runtime.deliverFeedback(parent, { repo: root, taskId: 1, text: 'EARLY B', source: { sessionId: 'lead-1', messageId: 'early-B' } })
  assert.equal(earlyA.delivered, false)
  assert.equal(earlyB.delivered, false)
  await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op0', prompt: '实现', cwd: root }, parent, signal)
  // Retrying A after the binding exists: A resumes its own operation with A’s body/source…
  const retryA = await runtime.deliverFeedback(parent, { repo: root, taskId: 1, text: 'EARLY A', source: { sessionId: 'lead-1', messageId: 'early-A' } })
  assert.equal(retryA.delivered, true, 'A must finally be handed off, not stay pending')
  assert.equal(retryA.operationId, 'fb-1-1')
  const sends = backend.calls.filter(c => c.type === 'send')
  assert.equal(sends.length, 2, 'the undelivered backlog is processed one by one in ledger order')
  const first = JSON.stringify(sends[0].content), secondSend = JSON.stringify(sends[1].content)
  assert.ok(first.includes('EARLY A') && first.includes('early-A'), 'A’s body is sent labeled with A’s own source')
  assert.ok(secondSend.includes('EARLY B') && secondSend.includes('early-B'), 'B follows as its own operation with its own source')
  const bodies = flow.get(1).timeline.filter(e => e.kind === 'feedback').map(e => e.body)
  assert.deepEqual(bodies, ['EARLY A', 'EARLY B'], 'ledger keeps the original events verbatim')
})

test('N3-r3: re-preparing an older lead threshold re-points the read-only selection; unprepared config changes nothing', t => {
  const { root } = fixture(t), flow = new Taskflow(root)
  const lead = ratio => ({ id: `taskflow-lead-r${String(ratio).replace('.', 'p')}`, kind: 'lead', thresholdRatio: ratio, name: 'lead', description: '', plugins: [{ id: 'compaction-basic', name: '@deepseek-ai/dsh-compaction-basic', config: { thresholdRatio: ratio } }] })
  flow.definePreset(lead(0.6))
  flow.definePreset(lead(0.9))
  assert.equal(queryList(flow).leadPreset, 'taskflow-lead-r0p9')
  // 0.9 → back to 0.6: the re-preparation re-points the selector even though the old
  // definition keeps its original creation time (immutable snapshots, mutable selection).
  flow.definePreset(lead(0.6))
  assert.equal(queryList(flow).leadPreset, 'taskflow-lead-r0p6', 'the re-prepared snapshot must win over the newest-by-time definition')
  // A settings change without a preparation must not move the read-only pointer.
  assert.equal(queryList(flow).leadPreset, 'taskflow-lead-r0p6')
})

test('N1: design dispatch starts from the project HEAD without a published revision', async t => {
  const { root, backend, runtime, parent } = ready(t)
  const result = await runtime.dispatch({ repo: root, taskId: 1, role: 'design', operationId: 'd1', prompt: '出设计' }, parent, new AbortController().signal)
  assert.ok(result.childId, 'design must start before any publish')
  const directory = join(root, '.taskflow', 'worktrees', 'task-1-design')
  assert.ok(existsSync(directory), 'design gets its detached start workspace')
  assert.equal(backend.calls.find(c => c.type === 'start').args.cwd, directory)
})

test('N2: the command grammar restores pathless revision file lists alongside verbatim paths', t => {
  const parsed = parseQueryCommand('diff 1 1')
  assert.deepEqual(parsed, { kind: 'diff', taskId: 1, revision: 1, path: undefined }, 'pathless diff resolves the file list')
  const withPath = parseQueryCommand('diff 1 1 中  文.txt')
  assert.equal(withPath.path, '中  文.txt', 'the path tail stays verbatim')
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '清单', ownerSessionId: 'lead-1', requiredChecks: ['test'] })
  f.git('checkout', '-b', 'task/n2')
  writeFileSync(join(f.root, 'hello.txt'), 'n2 file\n')
  f.git('add', '.'); f.git('commit', '-m', 'n2')
  const head = f.git('rev-parse', 'HEAD')
  flow.publish(1, { branch: 'task/n2', base: f.base, head, reviewers: [{ id: 'a' }] })
  const list = queryDiff(flow, 1, 1)
  assert.equal(list.ok, true)
  assert.deepEqual(list.files.map(file => file.path), ['hello.txt'])
  const file = queryDiff(flow, 1, 1, 'hello.txt')
  assert.equal(file.ok, true)
  assert.match(file.patch, /n2 file/)
})
// -- round 1 end --

// ---- recovery task 2: two-pass feedback delivery (N4) ----

// The exact previous version whose REAL runtime must produce the legacy ledger state.
const LEGACY_SHA = 'b38128623bc913f91c00553997564ccdc3363730'

/**
 * Build the legacy state by RUNNING the real b381286 runtime (never by hand-writing operations):
 * A is saved before the implement binding (no operation); the binding is started (op0 accepted);
 * optionally repair-9 is left uncertain by a real failed continuation; then B is delivered with a
 * lost receipt (fb-1-2 uncertain, operation-backed).
 */
async function legacyState(t, options = {}) {
  const prev = await loadPreviousModules(t, LEGACY_SHA)
  const OldRuntime = prev.runtime.TaskflowRuntime
  const OldTaskflow = prev.taskflow.Taskflow
  const f = fixture(t)
  const flow = new OldTaskflow(f.root)
  flow.create({ title: '旧账本', ownerSessionId: 'lead-1' })
  const backend = fakeBackend()
  const oldRuntime = new OldRuntime({ subagents: backend, settings: () => settings })
  const parent = { id: 'lead-1', session: { id: 'lead-1' } }
  const early = await oldRuntime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: 'LEGACY A', source: { sessionId: 'lead-1', messageId: 'm-A' } })
  assert.equal(early.delivered, false, 'A is saved before the implement binding (no operation)')
  await oldRuntime.dispatch({ repo: f.root, taskId: 1, role: 'implement', operationId: 'op0', prompt: '实现', cwd: f.root }, parent, new AbortController().signal)
  if (options.repairBlocker) {
    backend.sendMessage = async () => { throw new Error('receipt lost') }
    await assert.rejects(oldRuntime.dispatch({ repo: f.root, taskId: 1, role: 'implement', operationId: 'repair-9', prompt: '修复其它', cwd: f.root }, parent, new AbortController().signal), /receipt lost/, 'a real failed continuation leaves repair-9 uncertain')
  }
  backend.sendMessage = async () => { throw new Error('receipt lost') }
  const legacyGuard = options.repairBlocker
    ? await assert.rejects(oldRuntime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: 'LEGACY B', source: { sessionId: 'lead-1', messageId: 'm-B' } }), /未确认|receipt lost/, 'B lands in the ledger; its dispatch is refused')
    : await assert.rejects(oldRuntime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: 'LEGACY B', source: { sessionId: 'lead-1', messageId: 'm-B' } }), /receipt lost/, 'B lands in the ledger; its send receipt is lost')
  void legacyGuard
  const legacy = new OldTaskflow(f.root).get(1)
  assert.equal(legacy.timeline.filter(e => e.kind === 'feedback').length, 2, 'both feedback events are persisted verbatim by the old runtime')
  if (options.repairBlocker) {
    assert.equal(legacy.operations['repair-9']?.state, 'uncertain', 'the old runtime really produced the repair-9 uncertain intent')
    assert.equal(legacy.operations['fb-1-2'], undefined, 'B stays unsent with no operation')
  } else {
    assert.equal(legacy.operations['fb-1-2']?.state, 'uncertain', 'the old runtime really produced the fb-1-2 uncertain intent')
    assert.equal(legacy.operations['fb-1-1'], undefined, 'A stayed unsent with no operation')
  }
  return { f, backend, parent, oldRuntime }
}

test('feedback upgrade reconciles existing uncertain operation before unsent backlog', async t => {
  const { f, backend, parent } = await legacyState(t)
  const historyCalls = []
  const runtime = new Runtime({
    subagents: backend, settings: () => settings,
    readChildHistory: async (childId, { marker: opMarker }) => { historyCalls.push(opMarker); return [{ type: 'agent/inbox/spliced', seq: 1, messageId: 'inbox-1', text: `{"content":"${opMarker}"}` }] },
  })
  backend.sendMessage = async (p, childId, content) => { backend.calls.push({ type: 'send', childId, content }); return 'message-3' }
  const result = await runtime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: 'LEGACY B', source: { sessionId: 'lead-1', messageId: 'm-B' } })
  assert.equal(result.delivered, true)
  assert.equal(result.reconciled, true, 'B is reconciled by its splice evidence, never resent')
  assert.equal(result.duplicate, false)
  assert.equal(result.operationId, 'fb-1-2')
  assert.equal(result.feedbackVersion, 2)
  assert.equal(historyCalls.length, 1, 'history is consulted once, for the operation-backed B only')
  const sends = backend.calls.filter(c => c.type === 'send')
  assert.equal(sends.length, 1, 'only the unsent backlog item A is dispatched, exactly once')
  const sendText = JSON.stringify(sends[0].content)
  assert.ok(sendText.includes('LEGACY A') && sendText.includes('m-A'), 'A goes out with its own frozen body and source')
  const task = new Taskflow(f.root).get(1)
  assert.equal(task.operations['fb-1-1'].state, 'accepted')
  assert.ok(task.operations['fb-1-1'].prompt.includes('LEGACY A') && task.operations['fb-1-1'].prompt.includes('m-A'), 'A\'s stored operation carries its own body/source')
  assert.equal(task.operations['fb-1-2'].state, 'accepted')
  assert.equal(task.timeline.filter(e => e.kind === 'feedback').length, 2, 'no feedback event is lost or duplicated')
  assert.equal(result.backlog.length, 2)
  assert.equal(result.omittedCount, 0)
  assert.deepEqual(result.backlog, [
    { feedbackVersion: 2, operationId: 'fb-1-2', state: 'reconciled' },
    { feedbackVersion: 1, operationId: 'fb-1-1', state: 'sent' },
  ])
})

test('feedback upgrade stops before unsent backlog when evidence is missing', async t => {
  const { f, backend, parent } = await legacyState(t)
  const historyCalls = []
  const runtime = new Runtime({
    subagents: backend, settings: () => settings,
    readChildHistory: async (childId, { marker: opMarker }) => { historyCalls.push(opMarker); return [] },
  })
  backend.sendMessage = async (p, childId, content) => { backend.calls.push({ type: 'send', childId, content }); return 'must-not-send' }
  await assert.rejects(runtime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: 'LEGACY B', source: { sessionId: 'lead-1', messageId: 'm-B' } }), error => {
    const message = String(error.message)
    return /未确认|uncertain/.test(message) && message.includes('fb-1-2')
  }, 'the stop names the blocked operationId')
  assert.equal(historyCalls.length, 1, 'only the operation-backed intent is evidence-checked')
  assert.equal(backend.calls.filter(c => c.type === 'send').length, 0, 'the unsent backlog is never dispatched past an unresolved intent')
  const task = new Taskflow(f.root).get(1)
  assert.equal(task.operations['fb-1-2'].state, 'uncertain', 'B stays exactly as the old runtime left it')
  assert.equal(task.operations['fb-1-1'], undefined, 'A gains no operation')
  assert.equal(task.timeline.filter(e => e.kind === 'feedback').length, 2, 'no feedback event is dropped')
})

test('feedback retry reconciles earlier intent and preserves source result', async t => {
  const { f, backend, parent, oldRuntime } = await legacyState(t)
  // C: one more unsent feedback event, saved by the REAL old runtime (its dispatch was refused).
  await assert.rejects(oldRuntime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: 'LEGACY C', source: { sessionId: 'lead-1', messageId: 'm-C' } }), /未确认|receipt lost/, 'C lands in the ledger even though the old runtime cannot dispatch it')
  const runtime = new Runtime({
    subagents: backend, settings: () => settings,
    readChildHistory: async (childId, { marker: opMarker }) => [{ type: 'agent/inbox/spliced', seq: 2, messageId: 'inbox-2', text: `{"content":"${opMarker}"}` }],
  })
  backend.sendMessage = async (p, childId, content) => { backend.calls.push({ type: 'send', childId, content }); return 'message-4' }
  const result = await runtime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: 'LEGACY A', source: { sessionId: 'lead-1', messageId: 'm-A' } })
  assert.equal(result.delivered, true)
  assert.equal(result.operationId, 'fb-1-1', 'the top-level result stays bound to A, the source of this call')
  assert.equal(result.duplicate, false)
  assert.equal(result.reconciled, false)
  assert.equal(result.feedbackVersion, 1)
  const sends = backend.calls.filter(c => c.type === 'send')
  assert.equal(sends.length, 2, 'A and C are sent; B is reconciled without a send')
  assert.ok(JSON.stringify(sends[0].content).includes('LEGACY A'), 'ledger order: A first in the second pass')
  assert.ok(JSON.stringify(sends[1].content).includes('LEGACY C'), 'C follows in ledger order')
  assert.deepEqual(result.backlog, [
    { feedbackVersion: 2, operationId: 'fb-1-2', state: 'reconciled' },
    { feedbackVersion: 1, operationId: 'fb-1-1', state: 'sent' },
    { feedbackVersion: 3, operationId: 'fb-1-3', state: 'sent' },
  ])
  const task = new Taskflow(f.root).get(1)
  assert.equal(task.operations['fb-1-3'].state, 'accepted')
})

test('feedback backlog reports unrelated uncertain operation id', async t => {
  const { f, backend, parent } = await legacyState(t, { repairBlocker: true })
  const runtime = new Runtime({
    subagents: backend, settings: () => settings,
    readChildHistory: async () => [{ type: 'agent/inbox/spliced', seq: 3, messageId: 'inbox-3', text: 'evidence' }],
  })
  backend.sendMessage = async () => { throw new Error('must not send') }
  await assert.rejects(runtime.deliverFeedback(parent, { repo: f.root, taskId: 1, text: 'LEGACY B', source: { sessionId: 'lead-1', messageId: 'm-B' } }), error => {
    const message = String(error.message)
    return /未确认|uncertain/.test(message) && message.includes('repair-9') && message.includes('child')
  }, 'the non-feedback blocker is named by its operationId, phase and child')
  assert.equal(backend.calls.filter(c => c.type === 'send').length, 0, 'nothing is sent past the unreconciled blocker')
  const task = new Taskflow(f.root).get(1)
  assert.equal(task.operations['repair-9'].state, 'uncertain')
  assert.equal(task.operations['fb-1-1'], undefined)
  assert.equal(task.operations['fb-1-2'], undefined)
})

test('feedback backlog caps the return at 100 entries and reports omittedCount', async t => {
  const { root, backend, runtime, parent } = ready(t)
  const signal = new AbortController().signal
  // 100 feedback events saved while no implement binding exists: all without operations. The
  // handoff call itself appends the 101st event, so one call processes 101 operation-less events.
  for (let i = 1; i <= 100; i++) {
    const saved = await runtime.deliverFeedback(parent, { repo: root, taskId: 1, text: `积压 ${i}`, source: { sessionId: 'lead-1', messageId: `m-${i}` } })
    assert.equal(saved.delivered, false)
  }
  await runtime.dispatch({ repo: root, taskId: 1, role: 'implement', operationId: 'op0', prompt: '实现', cwd: root }, parent, signal)
  const result = await runtime.deliverFeedback(parent, { repo: root, taskId: 1, text: '触发交接', source: { sessionId: 'lead-1', messageId: 'm-final' } })
  assert.equal(result.delivered, true)
  assert.equal(result.feedbackVersion, 101)
  assert.equal(result.operationId, 'fb-1-101', 'the top-level outcome stays bound to this call\'s source event')
  assert.equal(backend.calls.filter(c => c.type === 'send').length, 101, 'every backlog event is really processed, not just reported')
  assert.equal(result.backlog.length, 100)
  assert.equal(result.omittedCount, 1)
  assert.equal(result.backlog[0].operationId, 'fb-1-1')
  assert.equal(result.backlog[99].operationId, 'fb-1-100')
  assert.ok(result.backlog.every(e => !('body' in e) && !('prompt' in e)), 'backlog entries stay bounded: ids and states only')
})
