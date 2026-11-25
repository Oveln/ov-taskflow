import test from 'node:test'
import assert from 'node:assert/strict'
import { fixture } from './helpers.mjs'
import { Taskflow } from '../lib/taskflow.js'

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
