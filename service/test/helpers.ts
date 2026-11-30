import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { TestContext } from 'node:test'

import type { CommandResult } from '../src/contracts/commands.ts'
import type { Oid } from '../src/contracts/model.ts'

export interface RepoFixtureOptions {
  objectFormat?: 'sha1' | 'sha256'
  name?: string
}

/**
 * Disposable Git repository used by storage / workflow tests. Every invocation passes an argv
 * array to Git directly (no shell), sets a deterministic author, and cleans itself up when the
 * test finishes.
 */
export interface RepoFixture {
  root: string
  base: Oid
  git(argv: string[]): string
  commit(message: string): Oid
  write(relativePath: string, text: string): void
}

export async function repoFixture(t: TestContext, options: RepoFixtureOptions = {}): Promise<RepoFixture> {
  const objectFormat = options.objectFormat ?? 'sha1'
  const root = mkdtempSync(join(tmpdir(), `taskflow-${options.name ?? 'repo'}-`))
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Taskflow Test',
    GIT_AUTHOR_EMAIL: 'taskflow-test@example.invalid',
    GIT_COMMITTER_NAME: 'Taskflow Test',
    GIT_COMMITTER_EMAIL: 'taskflow-test@example.invalid',
    GIT_TERMINAL_PROMPT: '0',
  }

  const git = (argv: string[]): string => {
    const result = spawnSync('git', argv, { cwd: root, encoding: 'utf8', env: gitEnv })
    if (result.error) throw new Error(`git ${argv.join(' ')} failed to start: ${result.error.message}`)
    if (result.status !== 0) throw new Error(`git ${argv.join(' ')} exited with ${String(result.status)}: ${result.stderr}`)
    return result.stdout.trim()
  }

  const write = (relativePath: string, text: string): void => {
    const absolute = join(root, relativePath)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, text)
  }

  const commit = (message: string): Oid => {
    git(['add', '--all'])
    git(['commit', '--quiet', '--message', message])
    return git(['rev-parse', 'HEAD'])
  }

  t.after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  git(['init', '--quiet', '--initial-branch=main', `--object-format=${objectFormat}`])
  write('README.md', 'taskflow test repository\n')
  const base = commit('base')

  return { root, base, git, commit, write }
}

/** Assert a command result succeeded and return its typed data; never silently unwraps failures. */
export function unwrap<T>(result: CommandResult): T {
  if (!result.ok) {
    throw new Error(`expected ok result, received ${result.error.code}: ${result.error.message}`)
  }
  return result.data as T
}
