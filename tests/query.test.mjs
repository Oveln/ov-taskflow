import test from 'node:test'
import assert from 'node:assert/strict'
import { writeFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { fixture } from './helpers.mjs'
import { Taskflow } from '../lib/taskflow.js'

let queryWorkspace
try { ({ queryWorkspace } = await import('../lib/query.js')) } catch {}
const query = (...args) => {
  assert.equal(typeof queryWorkspace, 'function', 'the UI needs a workspace-scoped Taskflow query endpoint')
  return queryWorkspace(...args)
}
const reviewers = [{ id: 'a', name: 'Review' }]

test('query accepts only registered workspace ids, never a caller-supplied repository path', t => {
  const f = fixture(t), seen = []
  const registry = { get(id) { seen.push(id); return id === 'known' ? { id, path: f.root, title: 'Known project' } : undefined } }
  const denied = query(registry, { workspaceId: 'unknown', repo: f.root })
  assert.equal(denied.ok, false)
  assert.deepEqual(seen, ['unknown'])

  const listed = query(registry, { workspaceId: 'known', repo: join(f.root, '..', 'outside') })
  assert.equal(listed.ok, true)
  assert.equal(listed.repo, f.root.replaceAll('\\', '/'))
  assert.equal(listed.count, 0)
})

test('one bounded endpoint serves project list, task detail, revision files, and a pinned diff', t => {
  const f = fixture(t), flow = new Taskflow(f.root)
  flow.create({ title: 'Taskflow UI task', acceptance: ['detail visible'] })
  f.git('checkout', '-b', 'task/query-ui')
  const head = f.commit('published UI content\n')
  flow.publish(1, { branch: 'task/query-ui', base: f.base, head, reviewers, summary: 'UI data' })
  const registry = { get: id => id === 'workspace-1' ? { id, path: f.root, title: 'Project' } : undefined }

  const list = query(registry, { workspaceId: 'workspace-1' })
  assert.equal(list.ok, true)
  assert.equal(list.tasks[0].title, 'Taskflow UI task')
  const detail = query(registry, { workspaceId: 'workspace-1', taskId: 1 })
  assert.equal(detail.task.pr.revisions[0].filesCount, 1)
  const files = query(registry, { workspaceId: 'workspace-1', taskId: 1, revision: 1 })
  assert.ok(files.files.some(file => file.path === 'hello.txt'))
  const diff = query(registry, { workspaceId: 'workspace-1', taskId: 1, revision: 1, path: 'hello.txt' })
  assert.match(diff.patch, /published UI content/)
  assert.equal(diff.base, f.base)
  assert.equal(diff.head, head)
})

test('query preserves historical revisions and reports safe deleted, renamed, binary, and large-file previews', t => {
  const f = fixture(t)
  writeFileSync(join(f.root, 'old name.txt'), 'rename body\n')
  f.git('add', '.')
  f.git('commit', '-m', 'add rename source')
  const base = f.git('rev-parse', 'HEAD')
  const flow = new Taskflow(f.root)
  flow.create({ title: 'Preview types' })
  f.git('checkout', '-b', 'task/preview-types')
  f.git('mv', 'old name.txt', 'new name.txt')
  rmSync(join(f.root, 'hello.txt'))
  writeFileSync(join(f.root, 'binary.bin'), Buffer.from([0, 1, 2, 3]))
  writeFileSync(join(f.root, 'large.txt'), 'x'.repeat(180_000))
  writeFileSync(join(f.root, 'over-limit.bin'), Buffer.alloc(1024 * 1024 + 1, 1))
  f.git('add', '-A')
  f.git('commit', '-m', 'preview types')
  const head = f.git('rev-parse', 'HEAD')
  flow.publish(1, { branch: 'task/preview-types', base, head, reviewers, summary: 'preview test' })
  const registry = { get: id => id === 'workspace-1' ? { id, path: f.root, title: 'Project' } : undefined }
  const request = path => query(registry, { workspaceId: 'workspace-1', taskId: 1, revision: 1, path })

  const before = request('new name.txt')
  assert.equal(before.kind, 'text')
  assert.equal(before.status, 'R')
  assert.equal(before.previousPath, 'old name.txt')
  assert.equal(request('hello.txt').status, 'D')
  assert.equal(request('binary.bin').kind, 'binary')
  assert.equal(request('over-limit.bin').kind, 'oversized')
  const clipped = request('large.txt')
  assert.equal(clipped.kind, 'text')
  assert.equal(clipped.truncated, true)
  assert.ok(clipped.patch.length < 101_000)
  assert.equal(request('../outside').ok, false)

  const next = f.commit('second revision\n')
  flow.publish(1, { branch: 'task/preview-types', base, head: next, reviewers, summary: 'second' })
  assert.deepEqual(request('new name.txt'), before, 'the same historical revision must return immutable content')
})
