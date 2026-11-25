import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './helpers.mjs'
import { Taskflow } from '../lib/taskflow.js'
let runCheck
try { ({ runCheck } = await import('../lib/checks.js')) } catch {}

test('checks run from the published clean commit, not uncommitted worktree', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '检查', requiredChecks: ['test'] }); f.git('checkout', '-b', 'task/test')
  const head = f.commit('expected\n')
  flow.publish(1, { branch: 'task/test', base: f.base, head, reviewers: [{ id: 'a' }] })
  writeFileSync(join(f.root, 'hello.txt'), 'wrong worktree data\n')
  assert.equal(typeof runCheck, 'function', 'clean checkout check executor must exist')
  await runCheck(flow, 1, { name: 'test', argv: [process.execPath, '-e', "const fs=require('fs'); if(fs.readFileSync('hello.txt','utf8')!=='expected\\n') process.exit(7)"], timeoutMs: 5000 })
  assert.equal(flow.get(1).pr.revisions[0].checks[0].exitCode, 0)
  assert.equal(readFileSync(join(f.root, 'hello.txt'), 'utf8'), 'wrong worktree data\n')
})

test('revision requirements changes invalidate old results and preserve unresolved findings', t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '保留问题', ownerSessionId: 'lead' }); f.git('checkout', '-b', 'task/carry')
  let head = f.commit('one\n')
  const publish = () => flow.publish(1, { branch: 'task/carry', base: f.base, head, reviewers: [{ id: 'a' }] })
  publish(); flow.review(1, { revision: 1, head, reviewerId: 'a', verdict: 'REQUEST_CHANGES', findings: [{ severity: 'Important', body: '返回值错误', evidence: '输入0返回1', path: 'hello.txt', line: 1 }] })
  flow.feedback(1, { text: '新增要求', acceptance: ['返回正确值'], source: { sessionId: 'lead', messageId: 'm1' } })
  assert.throws(() => flow.review(1, { revision: 1, head, reviewerId: 'a', verdict: 'APPROVE', findings: [] }), /过期/)
  head = f.commit('two\n'); publish()
  assert.equal(flow.get(1).pr.revisions[1].findings.length, 1)
  assert.equal(flow.get(1).status, 'changes_requested')
})

test('artifact copies and git revision refs survive worktree/branch cleanup and gc', t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '持久化产物' }); f.git('checkout', '-b', 'task/artifact')
  const head = f.commit('archived\n')
  flow.publish(1, { branch: 'task/artifact', base: f.base, head, reviewers: [{ id: 'a' }] })
  const artifact = join(f.root, 'report.txt'); writeFileSync(artifact, '验收证据')
  assert.equal(typeof flow.artifact, 'function', 'artifact archiver must exist')
  flow.artifact(1, { revision: 1, path: artifact, label: '测试报告' })
  const stored = flow.get(1).pr.revisions[0].artifacts[0]
  writeFileSync(artifact, '已变化')
  assert.equal(readFileSync(stored.path, 'utf8'), '验收证据')
  f.git('checkout', 'main'); f.git('branch', '-D', 'task/artifact'); f.git('gc', '--prune=now')
  assert.match(flow.diff(1, 1, 'hello.txt').patch, /archived/)
  assert.ok(existsSync(stored.path))
})
