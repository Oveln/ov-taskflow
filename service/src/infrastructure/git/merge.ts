import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { RepositoryIdentity } from '../../contracts/backend.ts'
import type { LocalMergeTarget, Oid } from '../../contracts/model.ts'
import { branchRefSchema, oidSchema } from '../../contracts/model.ts'
import { digest, reject } from '../../domain/review.ts'
import { locateRepository } from './repository.ts'
import { git, runGit } from './runner.ts'

function samePath(left: string, right: string): boolean {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right
}

/** Git lists the metadata directory as the main worktree after init --separate-git-dir. */
export async function findLocalMergeWorktree(repo: RepositoryIdentity, targetRef: string): Promise<string> {
  const listing = await git(repo.worktree, ['worktree', 'list', '--porcelain'])
  const matches = listing.split(/\r?\n\r?\n/).map(entry => entry.split(/\r?\n/)).filter(lines => lines.includes('branch ' + targetRef))
  if (matches.length !== 1 || !matches[0]?.[0]?.startsWith('worktree ')) reject('continuation_unavailable', 'the target requires an exclusively bound Git worktree')
  let cwd = matches[0][0].slice('worktree '.length)
  if (samePath(repo.gitDir, repo.commonDir) && samePath(await realpath(cwd), repo.commonDir)) cwd = repo.worktree
  const location = await locateRepository(cwd)
  if (!samePath(location.commonDir, repo.commonDir) || await git(location.worktree, ['symbolic-ref', '--quiet', 'HEAD']) !== targetRef) {
    reject('workspace_conflict', 'merge target is not bound to the expected repository and branch')
  }
  return location.worktree
}

/** The portable approval records a local identity digest, never an absolute workspace path. */
export async function readLocalMergeTarget(repo: RepositoryIdentity, cwd: string): Promise<LocalMergeTarget> {
  const location = await locateRepository(cwd)
  if (!samePath(location.commonDir, repo.commonDir) || !samePath(location.worktree, await realpath(cwd))) {
    reject('workspace_conflict', 'merge target is not a worktree of the active repository')
  }
  const branch = await runGit(cwd, ['symbolic-ref', '--quiet', 'HEAD'])
  if (branch.status === 1) reject('continuation_unavailable', 'merge target worktree has detached HEAD')
  if (branch.status !== 0) reject('workspace_conflict', 'merge target branch cannot be verified')
  const targetRef = branchRefSchema.parse(branch.stdout.toString('utf8').trimEnd())
  const baseOid = oidSchema.parse(await git(cwd, ['rev-parse', '--verify', 'HEAD^{commit}']))
  const worktreeId = digest({ commonDir: location.commonDir, gitDir: location.gitDir, worktree: location.worktree })
  return { targetRef, baseOid, worktreeId }
}

/** Delivery is required to descend from its frozen base. Its tree is then the no-ff merge tree. */
export async function prepareLocalMergeCommit(repo: RepositoryIdentity, target: LocalMergeTarget, head: Oid, operationId: string): Promise<Oid> {
  const base = oidSchema.parse(target.baseOid), delivery = oidSchema.parse(head)
  if (base === delivery) reject('invalid_request', 'delivery contains no commits beyond its base')
  const ancestor = await runGit(repo.worktree, ['merge-base', '--is-ancestor', base, delivery])
  if (ancestor.status === 1) reject('stale_version', 'delivery is no longer based on the approved target')
  if (ancestor.status !== 0) reject('workspace_conflict', 'delivery ancestry could not be verified')
  const tree = oidSchema.parse(await git(repo.worktree, ['rev-parse', '--verify', delivery + '^{tree}']))
  const input = 'Merge Taskflow delivery ' + delivery + '\n\nTaskflow-Operation: ' + digest(operationId) + '\n'
  const env = { GIT_AUTHOR_NAME: 'Taskflow Service', GIT_AUTHOR_EMAIL: 'taskflow@localhost', GIT_COMMITTER_NAME: 'Taskflow Service', GIT_COMMITTER_EMAIL: 'taskflow@localhost' }
  return oidSchema.parse(await git(repo.worktree, ['-c', 'commit.gpgSign=false', 'commit-tree', tree, '-p', base, '-p', delivery], { input, env }))
}

export async function assertLocalMergeCandidate(repo: RepositoryIdentity, base: Oid, head: Oid, candidate: Oid): Promise<void> {
  const merge = oidSchema.parse(candidate), delivery = oidSchema.parse(head)
  const parents = await git(repo.worktree, ['rev-list', '--parents', '--max-count=1', merge])
  const mergeTree = await git(repo.worktree, ['rev-parse', '--verify', merge + '^{tree}'])
  const deliveryTree = await git(repo.worktree, ['rev-parse', '--verify', delivery + '^{tree}'])
  if (parents !== [merge, oidSchema.parse(base), delivery].join(' ') || mergeTree !== deliveryTree) {
    reject('stale_version', 'candidate must contain the approved base, head and tree')
  }
}

/** Git invokes this guard while preparing the ref transaction, after its own final ref read. */
export async function withLocalMergeGuard<T>(target: LocalMergeTarget, candidate: Oid, apply: (hookPath: string, env: Record<string, string>) => Promise<T>): Promise<T> {
  const hooks = await mkdtemp(join(tmpdir(), 'taskflow-merge-hooks-'))
  const script = [
    '#!/bin/sh',
    '[ "$1" = prepared ] || exit 0',
    'branch=$(git symbolic-ref --quiet HEAD) || exit 1',
    '[ "$branch" = "$OV_TASKFLOW_MERGE_TARGET" ] || exit 1',
    'while read -r old new ref; do',
    '  case "$ref" in',
    '    HEAD|refs/heads/*)',
    '      [ "$ref" = HEAD ] || [ "$ref" = "$OV_TASKFLOW_MERGE_TARGET" ] || exit 1',
    '      [ "$old" = "$OV_TASKFLOW_MERGE_BASE" ] && [ "$new" = "$OV_TASKFLOW_MERGE_CANDIDATE" ] || exit 1',
    '      ;;',
    '  esac',
    'done',
    'exit 0',
    '',
  ].join('\n')
  try {
    await writeFile(join(hooks, 'reference-transaction'), script, { mode: 0o700, flag: 'wx' })
    return await apply(hooks, { OV_TASKFLOW_MERGE_TARGET: target.targetRef, OV_TASKFLOW_MERGE_BASE: target.baseOid, OV_TASKFLOW_MERGE_CANDIDATE: oidSchema.parse(candidate) })
  } finally { await rm(hooks, { recursive: true, force: true }) }
}

export async function applyLocalMergeCommit(
  repo: RepositoryIdentity, cwd: string, target: LocalMergeTarget, head: Oid, candidate: Oid,
): Promise<void> {
  await assertLocalMergeCandidate(repo, target.baseOid, head, candidate)
  const current = await readLocalMergeTarget(repo, cwd)
  if (current.targetRef !== target.targetRef || current.baseOid !== target.baseOid || current.worktreeId !== target.worktreeId) {
    reject('stale_version', 'approved merge target worktree or tip moved')
  }
  if (await git(cwd, ['status', '--porcelain=v1', '--untracked-files=all'])) {
    reject('workspace_dirty', 'preserve existing target worktree changes and revalidate explicitly')
  }
  // The candidate already is a no-ff merge. Updating through Git keeps the worktree and index in sync.
  await withLocalMergeGuard(target, candidate, (hooks, env) => git(cwd, ['-c', 'core.hooksPath=' + hooks, '-c', 'merge.autoStash=false', 'merge', '--ff-only', '--no-overwrite-ignore', candidate], { env }))
}
