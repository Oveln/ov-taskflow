import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, existsSync, readFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './helpers.mjs'
import { Taskflow } from '../lib/taskflow.js'
let runCheck
try { ({ runCheck } = await import('../lib/checks.js')) } catch {}

// Approved single-reviewer revision with one green required check: the exact state a re-check must not keep.
function readySetup(t, title) {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title, requiredChecks: ['test'] })
  f.git('checkout', '-b', 'task/x')
  const head = f.commit('x\n')
  flow.publish(1, { branch: 'task/x', base: f.base, head, reviewers: [{ id: 'a' }] })
  flow.review(1, { revision: 1, head, reviewerId: 'a', verdict: 'APPROVE', findings: [] })
  return { f, flow, head }
}
const pass = (flow, id = 1) => runCheck(flow, id, { name: 'test', argv: [process.execPath, '-e', 'process.exit(0)'] })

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

test('explicit stale check intents stay bound to their own revision and are never rebound', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '绑定', requiredChecks: ['test'] }); f.git('checkout', '-b', 'task/bind')
  const head1 = f.commit('one\n')
  flow.publish(1, { branch: 'task/bind', base: f.base, head: head1, reviewers: [{ id: 'a' }] })
  const head2 = f.commit('two\n')
  flow.publish(1, { branch: 'task/bind', base: f.base, head: head2, reviewers: [{ id: 'a' }] })
  await assert.rejects(runCheck(flow, 1, { revision: 1, head: head1, name: 'test', argv: [process.execPath, '-e', 'process.exit(0)'], timeoutMs: 5000 }), /过期|stale/)
  assert.equal(flow.get(1).pr.revisions[1].checks.length, 0, 'stale intent must not write into the newer revision')
  await assert.rejects(runCheck(flow, 1, { revision: 2, head: head1, name: 'test', argv: [process.execPath, '-e', 'process.exit(0)'] }), /提交|head/)
})

test('check spawn failures are recorded as the latest attempt and unmask stale green results', async t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: '重检', requiredChecks: ['test'] }); f.git('checkout', '-b', 'task/rerun')
  const head = f.commit('rerun\n')
  flow.publish(1, { branch: 'task/rerun', base: f.base, head, reviewers: [{ id: 'a' }] })
  flow.review(1, { revision: 1, head, reviewerId: 'a', verdict: 'APPROVE', findings: [] })
  await runCheck(flow, 1, { name: 'test', argv: [process.execPath, '-e', 'process.exit(0)'], timeoutMs: 5000 })
  assert.equal(flow.get(1).status, 'ready')
  await runCheck(flow, 1, { name: 'test', argv: ['taskflow-missing-executable-xyz', '--version'], timeoutMs: 5000 })
  const check = flow.get(1).pr.revisions[0].checks.at(-1)
  assert.notEqual(check.exitCode, 0, 'failed start must not keep the previous green exit code')
  assert.match(check.output, /未能启动|ENOENT|spawn/)
  assert.notEqual(flow.get(1).status, 'ready', 'latest attempt decides the check state')
})

test('a re-check unsets readiness from the very start through a pending record', async t => {
  const { f, flow, head } = readySetup(t, '待重检')
  await pass(flow)
  assert.equal(flow.get(1).status, 'ready')
  // Probe runs inside the clean checkout while the re-check is in flight: the ledger must already
  // show the pending attempt, not the previous green result.
  const probe = `const {execFileSync}=require('child_process');const raw=execFileSync('git',['cat-file','-p','refs/heads/taskflow-ledger:ledger.json'],{encoding:'utf8'});const c=JSON.parse(raw).tasks[0].pr.revisions[0].checks.find(c=>c.name==='test');if(!(c&&c.state==='pending'&&c.exitCode===null))process.exit(9)`
  const result = await runCheck(flow, 1, { name: 'test', argv: [process.execPath, '-e', probe] })
  assert.equal(result.pr.revisions[0].checks.at(-1).exitCode, 0, 'probe exit 9 means the stale green was still visible during the run')
  const task = flow.get(1)
  const check = task.pr.revisions[0].checks.at(-1)
  assert.equal(check.state, undefined, 'pending is replaced by the real result')
  assert.equal(check.exitCode, 0)
  assert.ok(task.timeline.some(e => e.kind === 'check_attempt'), head)
})

test('preparation failures (post-checkout hook exit 23) are recorded as non-pass results', async t => {
  const { f, flow } = readySetup(t, '准备失败')
  await pass(flow)
  assert.equal(flow.get(1).status, 'ready')
  const hooks = join(f.root, 'hooks-dir'); mkdirSync(hooks)
  writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\nexit 23\n')
  f.git('config', 'core.hooksPath', hooks)
  const result = await runCheck(flow, 1, { name: 'test', argv: [process.execPath, '-e', 'process.exit(0)'] })
  const check = result.pr.revisions[0].checks.at(-1)
  assert.equal(check.exitCode, 23, 'the real preparation exit code must be recorded')
  assert.match(check.output, /准备失败|23/)
  assert.notEqual(flow.get(1).status, 'ready', 'a failed preparation must unmask the previous green')
})

test('synchronous spawn failures are recorded like asynchronous ones', async t => {
  const { flow } = readySetup(t, '同步错误')
  await pass(flow)
  assert.equal(flow.get(1).status, 'ready')
  const result = await runCheck(flow, 1, { name: 'test', argv: [''] })
  const check = result.pr.revisions[0].checks.at(-1)
  assert.equal(check.exitCode, 127)
  assert.match(check.output, /未能启动/)
  assert.notEqual(flow.get(1).status, 'ready')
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
