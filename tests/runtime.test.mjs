import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './helpers.mjs'
import { Taskflow } from '../lib/taskflow.js'
let Runtime, normalizeSettings, resolveRoleSettings, buildPresetDefinition, roleKind, presetSnapshotId, queryList, queryTask, queryDiff
try {
  ({ TaskflowRuntime: Runtime } = await import('../lib/runtime.js'))
  const settingsModule = await import('../lib/role-settings.js')
  normalizeSettings = settingsModule.normalizeSettings
  resolveRoleSettings = settingsModule.resolveRoleSettings
  ;({ buildPresetDefinition, roleKind, presetSnapshotId } = await import('../lib/compaction.js'))
  ;({ queryList, queryTask, queryDiff } = await import('../lib/query.js'))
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

