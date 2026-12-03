import { realpath } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { RepositoryIdentity } from '../../contracts/backend.ts'
import { git, runGit } from './runner.ts'
export type { RepositoryIdentity } from '../../contracts/backend.ts'

/** Git for Windows passes the worktree gitfile as GIT_DIR to a child with a fixed path limit. */
export function needsSeparateCheckout(cwd: string): boolean {
  return process.platform === 'win32' && Buffer.byteLength(join(cwd, '.git')) > 220
}

export async function locateRepository(path: string): Promise<RepositoryIdentity> {
  const cwd = await realpath(resolve(path))
  if (await git(cwd, ['rev-parse', '--is-bare-repository']) !== 'false') throw new Error('bare_repository_not_supported')
  const worktree = await realpath(await git(cwd, ['rev-parse', '--show-toplevel']))
  const gitDir = await realpath(await git(cwd, ['rev-parse', '--absolute-git-dir']))
  const commonDir = await realpath(resolve(cwd, await git(cwd, ['rev-parse', '--git-common-dir'])))
  const objectFormat = await git(cwd, ['rev-parse', '--show-object-format'])
  if (objectFormat !== 'sha1' && objectFormat !== 'sha256') throw new Error('unsupported_object_format')
  return { worktree, gitDir, commonDir, objectFormat }
}

export async function currentBranch(repo: RepositoryIdentity): Promise<string> {
  const result = await runGit(repo.worktree, ['symbolic-ref', '--quiet', '--short', 'HEAD'])
  if (result.status !== 0) throw new Error('target_required: detached HEAD needs --target')
  return result.stdout.toString('utf8').trim()
}
