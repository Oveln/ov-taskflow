import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './helpers.mjs'
import { Taskflow } from '../lib/taskflow.js'
import { runCheck } from '../lib/checks.js'

// Shape produced by the legacy CLI (commit ae945ba): numeric pr/issue/round, status words, review entries without commit binding.
const legacy = (id, title, status, extra = {}) => ({
  id, title, status, round: 1, design_round: 0, worktree: null, branch: null, base: null, head: null,
  issue: null, pr: null, design: null, agent: 'legacy-agent', review: [], ci: 'n/a', instance: null, depends_on: [], ...extra,
})

test('v1 legacy history is preserved: done stays done, ready never forged, numeric pr never becomes a PR object', t => {
  const { root, git, seedLedger } = fixture(t)
  seedLedger({
    version: 1, repo: 'legacy', backend: 'local', created: '2026-01-01T00:00:00Z', updated: '2026-01-02T00:00:00Z',
    tasks: [
      legacy(1, '旧完成', 'done', { pr: 42, review: [{ name: 'r1', verdict: 'APPROVE', findings: 0 }] }),
      legacy(2, '旧就绪', 'ready', { review: [{ name: 'r1', verdict: 'APPROVE', findings: 0 }] }),
      legacy(3, '旧实现', 'implement'),
    ],
    journal: [{ at: '2026-01-01T00:00:00Z', task: 1, note: '旧日志保留' }],
  })
  const flow = new Taskflow(root), list = flow.list()
  const done = list.find(x => x.id === 1)
  assert.equal(done.status, 'done', 'legacy done must not regress to implement')
  assert.equal(done.pr, null, 'numeric legacy pr must not surface as a PR object')
  assert.equal(done.legacy.pr, 42)
  assert.deepEqual(done.legacy.review, [{ name: 'r1', verdict: 'APPROVE', findings: 0 }], 'legacy review history preserved')
  const ready = list.find(x => x.id === 2)
  assert.equal(ready.status, 'legacy', 'legacy ready must not masquerade as current readiness')
  assert.equal(ready.legacy.status, 'ready')
  assert.ok(ready.timeline.some(e => e.kind === 'legacy'), 'visible migration marker required')
  assert.equal(list.find(x => x.id === 3).status, 'implement')
  flow.create({ title: '迁移后新任务' })
  const raw = JSON.parse(git('cat-file', '-p', 'refs/heads/taskflow-ledger:ledger.json'))
  assert.equal(raw.version, 2)
  const persisted = raw.tasks.find(x => x.id === 1)
  assert.equal(persisted.pr, null)
  assert.equal(persisted.legacy.pr, 42)
  assert.ok(persisted.timeline.some(e => e.kind === 'legacy'))
  assert.equal(raw.journal.at(-1).note, '旧日志保留')
})

test('structurally corrupt ledgers are rejected at read and never committed', t => {
  const { root, git, seedLedger } = fixture(t), flow = new Taskflow(root)
  const brokenTask = seedLedger({ version: 2, revision: 1, tasks: [{}], journal: [] })
  assert.throws(() => flow.list(), /损坏|id|标题/)
  assert.throws(() => flow.create({ title: 'x' }))
  assert.equal(git('rev-parse', 'refs/heads/taskflow-ledger'), brokenTask, 'refused writes keep the original ref')
  const corruptRevision = seedLedger({ version: 2, revision: 'corrupt', tasks: [{ id: 1, title: 't', pr: { revisions: [] } }], journal: [] })
  assert.throws(() => flow.create({ title: 'y' }))
  assert.equal(git('rev-parse', 'refs/heads/taskflow-ledger'), corruptRevision)
  const numericPr = seedLedger({ version: 2, revision: 1, tasks: [{ id: 1, title: 't', pr: 42 }], journal: [] })
  assert.throws(() => flow.create({ title: 'z' }), 'numeric pr is not a valid v2 PR structure')
  assert.equal(git('rev-parse', 'refs/heads/taskflow-ledger'), numericPr)
})

// A complete, legally published task produced by the real domain — the structure every layer of
// downstream reads consumes, and therefore the structure validation must cover.
function publishedLedger(t) {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '完整', acceptance: ['ok'], requiredChecks: ['test'] })
  f.git('checkout', '-b', 'task/full')
  const head = f.commit('full\n')
  flow.publish(1, { branch: 'task/full', base: f.base, head, reviewers: [{ id: 'a' }] })
  flow.review(1, { revision: 1, head, reviewerId: 'a', verdict: 'REQUEST_CHANGES', findings: [{ severity: 'Important', body: '问题', evidence: '证据', path: 'hello.txt', line: 1 }] })
  flow.finding(1, { revision: 1, findingId: 'r1-a-1', action: 'fixed', body: '修复' })
  flow.check(1, { revision: 1, head, name: 'test', command: 'node --test', exitCode: 0, output: 'ok' })
  return { f, flow, head, raw: () => JSON.parse(f.git('cat-file', '-p', 'refs/heads/taskflow-ledger:ledger.json')) }
}

test('nested v2 corruption in revisions/findings/reviewers/reviews/checks/task fields is refused with the ref untouched', t => {
  const revision = d => d.tasks[0].pr.revisions[0]
  const cases = [
    ['findings null', d => { revision(d).findings = null }],
    ['reviewers element missing id', d => { revision(d).reviewers = [{ name: '无id' }] }],
    ['reviewers not array', d => { revision(d).reviewers = 'a' }],
    ['reviews bad verdict', d => { revision(d).reviews = [{ reviewerId: 'a', verdict: 'MAYBE' }] }],
    ['checks element missing name', d => { revision(d).checks = [{ command: 'x', exitCode: 0 }] }],
    ['checks fabricated exitCode type', d => { revision(d).checks = [{ name: 'test', command: 'x', exitCode: 'green' }] }],
    ['revision head not a commit sha', d => { revision(d).head = 'not-a-commit' }],
    ['revision requirementsVersion null', d => { revision(d).requirementsVersion = null }],
    ['task acceptance null', d => { d.tasks[0].acceptance = null }],
    ['task requirementsVersion null', d => { d.tasks[0].requirementsVersion = null }],
    ['task bindings array', d => { d.tasks[0].bindings = [] }],
    ['task timeline string', d => { d.tasks[0].timeline = 'gone' }],
    ['task dependsOn non-integer', d => { d.tasks[0].dependsOn = ['x'] }],
    ['task requiredChecks element non-string', d => { d.tasks[0].requiredChecks = [7] }],
  ]
  for (const [label, damage] of cases) {
    const { f, raw } = publishedLedger(t)
    const valid = raw(), corrupted = structuredClone(valid)
    damage(corrupted)
    const seed = f.seedLedger(corrupted)
    const flow = new Taskflow(f.root)
    assert.throws(() => flow.list(), /损坏/, `list must refuse: ${label}`)
    assert.throws(() => flow.create({ title: '不应写入' }), `mutation must refuse: ${label}`)
    assert.equal(f.git('rev-parse', 'refs/heads/taskflow-ledger'), seed, `ref must stay: ${label}`)
  }
})

test('array-shaped base/head are refused as wrong types before any SHA match, ref untouched', t => {
  const { f, raw } = publishedLedger(t)
  const valid = raw()
  // A one-element array stringifies to its element, so a bare RegExp.test would accept it.
  const headArray = structuredClone(valid)
  headArray.tasks[0].pr.revisions[0].head = [valid.tasks[0].pr.revisions[0].head]
  const headSeed = f.seedLedger(headArray)
  const flow = new Taskflow(f.root)
  assert.throws(() => flow.list(), /损坏.*head.*字符串/)
  assert.throws(() => flow.create({ title: '不应写入' }))
  assert.equal(f.git('rev-parse', 'refs/heads/taskflow-ledger'), headSeed)
  const baseArray = structuredClone(valid)
  baseArray.tasks[0].pr.revisions[0].base = [valid.tasks[0].pr.revisions[0].base]
  const baseSeed = f.seedLedger(baseArray)
  assert.throws(() => new Taskflow(f.root).list(), /损坏.*base.*字符串/)
  assert.equal(f.git('rev-parse', 'refs/heads/taskflow-ledger'), baseSeed)
})

test('sha256 repositories publish, read, review and check end to end', async t => {
  const f = fixture(t, { objectFormat: 'sha256' }), flow = new Taskflow(f.root)
  assert.match(f.base, /^[0-9a-f]{64}$/)
  flow.create({ title: 'SHA256', requiredChecks: ['test'] })
  f.git('checkout', '-b', 'task/256')
  const head = f.commit('two-fifty-six\n')
  assert.match(head, /^[0-9a-f]{64}$/)
  flow.publish(1, { branch: 'task/256', base: f.base, head, reviewers: [{ id: 'a' }] })
  flow.review(1, { revision: 1, head, reviewerId: 'a', verdict: 'APPROVE', findings: [] })
  const result = await runCheck(flow, 1, { name: 'test', argv: [process.execPath, '-e', 'process.exit(0)'] })
  assert.equal(result.pr.revisions[0].checks.at(-1).exitCode, 0)
  assert.equal(flow.get(1).status, 'ready')
  // The persisted sha256 ledger must re-read through the strict schema untouched.
  const reopened = new Taskflow(f.root).list()[0]
  assert.equal(reopened.pr.revisions[0].head, head)
  assert.equal(reopened.status, 'ready')
})

test('pending check records are valid v2 and never count as passing readiness', t => {
  const { f, flow, head, raw } = publishedLedger(t)
  const attempt = flow.checkAttempt(1, { revision: 1, head, name: 'test', command: 'node --test' })
  const stored = attempt.pr.revisions[0].checks.find(c => c.name === 'test')
  assert.equal(stored.exitCode, null)
  assert.equal(stored.state, 'pending')
  assert.notEqual(flow.get(1).status, 'ready', 'pending must not satisfy the required check')
  const persisted = raw()
  assert.equal(persisted.tasks[0].pr.revisions[0].checks.find(c => c.name === 'test').state, 'pending')
  const reopened = new Taskflow(f.root).list()[0]
  assert.equal(reopened.pr.revisions[0].checks.find(c => c.name === 'test').exitCode, null, 'pending format survives the strict v2 schema')
  assert.notEqual(reopened.status, 'ready')
})
