import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { applyLocalMergeCommit, findLocalMergeWorktree, prepareLocalMergeCommit, readLocalMergeTarget, withLocalMergeGuard } from '../src/infrastructure/git/merge.ts'
import { git } from '../src/infrastructure/git/runner.ts'
import { repoFixture } from './helpers.ts'

test('separate_git_metadata_resolves_the_actual_main_worktree_before_merging', async t => {
  const fixture = await repoFixture(t)
  const metadata = fixture.root + '-metadata'
  t.after(() => rmSync(metadata, { recursive: true, force: true }))
  fixture.git(['init', '--separate-git-dir', metadata])
  const repo = await locateRepository(fixture.root)
  assert.equal(await findLocalMergeWorktree(repo, 'refs/heads/main'), repo.worktree)
  await assert.rejects(() => findLocalMergeWorktree(repo, 'refs/heads/missing'), /continuation_unavailable/)
  fixture.git(['checkout', '-b', 'delivery'])
  fixture.write('feature.txt', 'ready\n')
  const head = fixture.commit('deliver')
  fixture.git(['checkout', 'main'])
  const target = await readLocalMergeTarget(repo, await findLocalMergeWorktree(repo, 'refs/heads/main'))
  const candidate = await prepareLocalMergeCommit(repo, target, head, 'separate-metadata')
  await applyLocalMergeCommit(repo, fixture.root, target, head, candidate)
  assert.equal(fixture.git(['rev-parse', 'HEAD']), candidate)
  assert.equal(readFileSync(join(fixture.root, 'feature.txt'), 'utf8').trim(), 'ready')
  assert.equal(fixture.git(['status', '--porcelain']), '')
})

test('local_merge_target_accepts_a_canonical_worktree_alias_and_refuses_a_subdirectory', async t => {
  const fixture = await repoFixture(t)
  const repo = await locateRepository(fixture.root)
  const alias = fixture.root + '-alias'
  symlinkSync(realpathSync(fixture.root), alias, process.platform === 'win32' ? 'junction' : 'dir')
  t.after(() => rmSync(alias, { recursive: true, force: true }))
  assert.deepEqual(await readLocalMergeTarget(repo, alias), await readLocalMergeTarget(repo, repo.worktree))
  fixture.write('nested/keep.txt', 'nested content')
  await assert.rejects(() => readLocalMergeTarget(repo, join(alias, 'nested')), /workspace_conflict/)
})

test('local_merge_prepares_a_no_ff_commit_without_updating_target_then_applies_only_to_clean_bound_worktree', async t => {
  const fixture = await repoFixture(t)
  const repo = await locateRepository(fixture.root)
  const target = await readLocalMergeTarget(repo, fixture.root)
  fixture.git(['branch', 'delivery'])
  const delta = join(fixture.root, 'delivery-worktree')
  fixture.git(['worktree', 'add', delta, 'delivery'])
  fixture.git(['-C', delta, 'config', 'user.name', 'Taskflow Test'])
  fixture.git(['-C', delta, 'config', 'user.email', 'taskflow@test.invalid'])
  fixture.write('delivery-worktree/feature.txt', 'delivery\n')
  fixture.git(['-C', delta, 'add', 'feature.txt'])
  fixture.git(['-C', delta, 'commit', '-m', 'feature'])
  const head = fixture.git(['-C', delta, 'rev-parse', 'HEAD'])
  fixture.git(['worktree', 'remove', delta])
  const candidate = await prepareLocalMergeCommit(repo, target, head, 'merge-1')
  assert.equal(fixture.git(['rev-parse', 'HEAD']), target.baseOid)
  assert.equal(fixture.git(['rev-list', '--parents', '-1', candidate]), [candidate, target.baseOid, head].join(' '))

  fixture.write('user-notes.txt', 'keep this file')
  await assert.rejects(() => applyLocalMergeCommit(repo, fixture.root, target, head, candidate), /workspace_dirty/)
  assert.equal(readFileSync(join(fixture.root, 'user-notes.txt'), 'utf8'), 'keep this file')
  assert.equal(fixture.git(['rev-parse', 'HEAD']), target.baseOid)
  fixture.git(['add', 'user-notes.txt'])
  fixture.commit('target tip moves independently')
  await assert.rejects(() => applyLocalMergeCommit(repo, fixture.root, target, head, candidate), /stale_version/)
  assert.equal(fixture.git(['log', '-1', '--format=%s']), 'target tip moves independently')
})

test('approved_clean_worktree_is_updated_to_the_exact_two_parent_merge', async t => {
  const fixture = await repoFixture(t)
  const repo = await locateRepository(fixture.root)
  fixture.git(['checkout', '-b', 'delivery'])
  fixture.write('feature.txt', 'delivery\n')
  const head = fixture.commit('feature')
  fixture.git(['checkout', 'main'])
  const target = await readLocalMergeTarget(repo, fixture.root)
  const candidate = await prepareLocalMergeCommit(repo, target, head, 'merge-2')
  await applyLocalMergeCommit(repo, fixture.root, target, head, candidate)
  assert.equal(fixture.git(['rev-parse', 'HEAD']), candidate)
  assert.equal(fixture.git(['rev-list', '--parents', '-1', candidate]), [candidate, target.baseOid, head].join(' '))
  assert.equal(readFileSync(join(fixture.root, 'feature.txt'), 'utf8').replaceAll('\r\n', '\n'), 'delivery\n')
  assert.equal(fixture.git(['show', 'HEAD:feature.txt']), 'delivery')
  assert.equal(fixture.git(['status', '--porcelain']), '')
})

test('git_transaction_guard_refuses_a_late_target_tip_change_even_when_candidate_remains_fast_forwardable', async t => {
  const fixture = await repoFixture(t), repo = await locateRepository(fixture.root)
  const target = await readLocalMergeTarget(repo, fixture.root)
  fixture.git(['checkout', '-b', 'delivery'])
  fixture.write('feature.txt', 'delivery\n')
  const head = fixture.commit('feature')
  fixture.git(['checkout', 'main'])
  const candidate = await prepareLocalMergeCommit(repo, target, head, 'racing-merge')
  await withLocalMergeGuard(target, candidate, async (hooks, env) => {
    // The guard was created for the approval's base. Another writer moves the target afterwards.
    fixture.git(['update-ref', target.targetRef, head, target.baseOid])
    await assert.rejects(() => git(fixture.root, ['-c', 'core.hooksPath=' + hooks, 'update-ref', target.targetRef, candidate, head], { env }), /reference-transaction|hook|git_failed/)
    assert.equal(fixture.git(['rev-parse', target.targetRef]), head)
  })
})

test('git_transaction_guard_refuses_switching_the_bound_target_worktree_to_another_branch', async t => {
  const fixture = await repoFixture(t), repo = await locateRepository(fixture.root)
  const target = await readLocalMergeTarget(repo, fixture.root)
  fixture.git(['checkout', '-b', 'delivery'])
  fixture.write('feature.txt', 'delivery\n')
  const head = fixture.commit('feature')
  fixture.git(['checkout', 'main'])
  const candidate = await prepareLocalMergeCommit(repo, target, head, 'switched-merge')
  await withLocalMergeGuard(target, candidate, async (hooks, env) => {
    fixture.git(['checkout', '-b', 'other'])
    await assert.rejects(() => git(fixture.root, ['-c', 'core.hooksPath=' + hooks, 'merge', '--ff-only', candidate], { env }), /reference-transaction|hook|git_failed/)
    assert.equal(fixture.git(['rev-parse', target.targetRef]), target.baseOid)
    assert.equal(fixture.git(['rev-parse', 'refs/heads/other']), target.baseOid)
  })
})
