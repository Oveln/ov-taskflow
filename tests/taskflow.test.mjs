import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { writeFileSync } from 'node:fs'
import { fixture } from './helpers.mjs'

let Taskflow
try { ({ Taskflow } = await import('../lib/taskflow.js')) } catch {}
const service = (root) => { assert.equal(typeof Taskflow, 'function', 'Taskflow service must exist'); return new Taskflow(root) }
const reviewers = [{ id: 'a', name: '需求审核' }, { id: 'b', name: '代码审核' }]
function setup(t, options = {}) {
  const f = fixture(t), flow = service(f.root)
  const issue = flow.create({ title: '改进问候', acceptance: ['输出世界'], ownerSessionId: 'lead-1', requiredChecks: ['test'], ...options })
  f.git('checkout', '-b', 'task/hello')
  const head = f.commit('hello world\n')
  flow.publish(issue.id, { branch: 'task/hello', base: f.base, head, reviewers, summary: '支持世界问候' })
  return { ...f, flow, id: issue.id, head }
}

test('issues survive a second service and linked worktree without touching worktree', t => {
  const { root, git } = fixture(t), flow = service(root)
  flow.create({ title: '本地 Issue', acceptance: ['要求一'], ownerSessionId: 'lead-1' })
  const other = join(root, 'linked'); git('worktree', 'add', '--detach', other)
  assert.equal(service(other).get(1).title, '本地 Issue')
  assert.equal(git('status', '--porcelain', '--untracked-files=no'), '')
  assert.equal(flow.list().length, 1)
})

test('all reviewers and a real required check must finish before readiness', t => {
  const { flow, id, head } = setup(t)
  flow.review(id, { revision: 1, head, reviewerId: 'a', verdict: 'APPROVE', findings: [] })
  assert.equal(flow.get(id).status, 'review')
  flow.review(id, { revision: 1, head, reviewerId: 'b', verdict: 'APPROVE', findings: [] })
  assert.equal(flow.get(id).status, 'checks')
  flow.check(id, { revision: 1, head, name: 'test', command: 'node --test', exitCode: 0, output: 'passed' })
  assert.equal(flow.get(id).status, 'ready')
})

test('findings require verified resolution and feedback keeps the original actor', t => {
  const { flow, id, head } = setup(t)
  flow.review(id, { revision: 1, head, reviewerId: 'a', verdict: 'REQUEST_CHANGES', findings: [{ path: 'hello.txt', line: 1, severity: 'Important', body: '缺少边界情况', evidence: '空值输入会失败' }] })
  const finding = flow.get(id).pr.revisions[0].findings[0]
  flow.finding(id, { revision: 1, findingId: finding.id, action: 'fixed', body: '补充空值处理' })
  assert.equal(flow.get(id).pr.revisions[0].findings[0].state, 'fixed')
  assert.throws(() => flow.finding(id, { revision: 1, findingId: finding.id, action: 'verified', reviewerId: 'b' }), /审核|reviewer/)
  flow.finding(id, { revision: 1, findingId: finding.id, action: 'verified', reviewerId: 'a', body: '复核通过' })
  flow.feedback(id, { text: '增加日期', source: { sessionId: 'lead-1', messageId: 'user-5' } })
  assert.equal(flow.get(id).timeline.at(-1).source.messageId, 'user-5')
  assert.equal(flow.get(id).status, 'implement')
})

test('new revision never inherits approvals or checks and late results are rejected', t => {
  const { flow, id, head, commit, base } = setup(t)
  flow.review(id, { revision: 1, head, reviewerId: 'a', verdict: 'APPROVE', findings: [] })
  const next = commit('hello newer world\n')
  flow.publish(id, { branch: 'task/hello', base, head: next, reviewers, summary: '修复' })
  assert.equal(flow.get(id).pr.revisions[1].reviews.length, 0)
  assert.equal(flow.get(id).pr.revisions[1].checks.length, 0)
  assert.throws(() => flow.review(id, { revision: 1, head, reviewerId: 'b', verdict: 'APPROVE', findings: [] }), /过期|stale/)
  assert.throws(() => flow.check(id, { revision: 2, head, name: 'test', exitCode: 0, command: 'node --test' }), /提交|head/)
})

test('published revisions use immutable git content and reject traversal', t => {
  const { flow, id, root, commit } = setup(t)
  writeFileSync(join(root, 'hello.txt'), 'uncommitted secret\n')
  const diff = flow.diff(id, 1, 'hello.txt')
  assert.match(diff.patch, /\+hello world/)
  assert.doesNotMatch(diff.patch, /uncommitted secret/)
  assert.throws(() => flow.diff(id, 1, '../outside'), /路径|path/)
  commit('different later text\n')
  assert.equal(flow.diff(id, 1, 'hello.txt').patch, diff.patch)
})

test('same head publish is idempotent and unknown reviewer cannot approve', t => {
  const { flow, id, head, base } = setup(t)
  flow.publish(id, { branch: 'task/hello', base, head, reviewers })
  assert.equal(flow.get(id).pr.revisions.length, 1)
  assert.throws(() => flow.review(id, { revision: 1, head, reviewerId: 'stranger', verdict: 'APPROVE', findings: [] }), /审核|reviewer/)
  assert.throws(() => flow.review(id, { revision: 1, head, reviewerId: 'a', verdict: 'APPROVE', findings: [{ body: '问题' }] }), /APPROVE|问题/)
})

test('future ledger versions and invalid dependency refuse mutation', t => {
  const { root } = fixture(t), flow = service(root)
  assert.throws(() => flow.create({ title: '依赖不存在', dependsOn: [99] }), /依赖|depend/)
  assert.equal(flow.list().length, 0)
})

test('v1 ledger is readable from another worktree and upgraded to v2 by the next write', t => {
  const { root, git, seedLedger } = fixture(t)
  seedLedger({ version: 1, tasks: [{ id: 7, title: '旧版任务', depends_on: [] }] })
  const linked = join(root, 'linked'); git('worktree', 'add', '--detach', linked)
  const flow = service(root), other = service(linked)
  assert.equal(other.list()[0].id, 7, 'v1 data must stay readable from a linked worktree')
  other.create({ title: '新版任务' })
  const raw = JSON.parse(git('cat-file', '-p', 'refs/heads/taskflow-ledger:ledger.json'))
  assert.equal(raw.version, 2)
  assert.ok(raw.tasks.some(x => x.title === '旧版任务') && raw.tasks.some(x => x.title === '新版任务'))
})

test('future version and corrupt ledger refuse reads and mutations without silent reset', t => {
  const { root, git, seedLedger } = fixture(t), flow = service(root)
  const keep = seedLedger({ version: 99, tasks: [] })
  assert.throws(() => flow.list(), /不支持|损坏|version/i)
  assert.throws(() => flow.create({ title: '未来版本写入' }))
  assert.equal(git('rev-parse', 'refs/heads/taskflow-ledger'), keep, 'refused writes must not reset the ledger ref')
  const broken = seedLedger('taskflow-broken-not-json')
  assert.throws(() => flow.list())
  assert.throws(() => flow.create({ title: '损坏写入' }))
  assert.equal(git('rev-parse', 'refs/heads/taskflow-ledger'), broken, 'corrupt ledger must not be silently replaced')
})
