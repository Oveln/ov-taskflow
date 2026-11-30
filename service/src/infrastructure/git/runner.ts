import { spawn } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export interface GitOptions { input?: string | Buffer; env?: Record<string, string>; maxBytes?: number; timeoutMs?: number }
export interface GitResult { stdout: Buffer; stderr: Buffer; status: number }

/** argv only. Private regular files also work on hosts that prohibit child-process pipes. */
export async function runGit(cwd: string, argv: readonly string[], options: GitOptions = {}): Promise<GitResult> {
  const directory = mkdtempSync(join(tmpdir(), 'ov-taskflow-git-'))
  const descriptors: number[] = []
  const maxBytes = options.maxBytes ?? 8 * 1024 * 1024
  const output = join(directory, 'stdout'), errors = join(directory, 'stderr')
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...options.env })
  try {
    writeFileSync(join(directory, 'stdin'), options.input ?? '', { mode: 0o600 })
    descriptors.push(openSync(join(directory, 'stdin'), 'r'))
    descriptors.push(openSync(output, 'wx', 0o600))
    descriptors.push(openSync(errors, 'wx', 0o600))
    const result = await new Promise<GitResult>((resolve, reject) => {
      const child = spawn('git', ['--no-pager', '-c', 'color.ui=false', ...argv], { cwd, env, stdio: descriptors, windowsHide: true })
      let failure: Error | undefined
      const timer = setTimeout(() => { failure = new Error('git_timeout'); child.kill() }, options.timeoutMs ?? 30_000)
      const monitor = setInterval(() => {
        try { if (statSync(output).size + statSync(errors).size > maxBytes) { failure = new Error('git_output_limit'); child.kill() } }
        catch (error) { failure = error instanceof Error ? error : new Error(String(error)); child.kill() }
      }, 10)
      child.once('error', (error) => { failure = error })
      child.once('close', (status) => {
        clearTimeout(timer); clearInterval(monitor)
        try {
          if (failure) throw failure
          if (statSync(output).size + statSync(errors).size > maxBytes) throw new Error('git_output_limit')
          if (status === null) throw new Error('git_terminated')
          function read(path: string): Buffer {
            const size = statSync(path).size
            const fd = openSync(path, 'r')
            try { const buffer = Buffer.alloc(size); let offset = 0; while (offset < size) { const n = readSync(fd, buffer, offset, size - offset, offset); if (n === 0) break; offset += n }; return buffer.subarray(0, offset) }
            finally { closeSync(fd) }
          }
          resolve({ status, stdout: read(output), stderr: read(errors) })
        } catch (error) { reject(error) }
      })
    })
    return result
  } finally {
    for (const descriptor of descriptors) closeSync(descriptor)
    rmSync(directory, { recursive: true, force: true })
  }
}

export async function git(cwd: string, argv: readonly string[], options: GitOptions = {}): Promise<string> {
  const result = await runGit(cwd, argv, options)
  if (result.status !== 0) throw new Error('git_failed (' + result.status + '): ' + result.stderr.toString('utf8').slice(0, 4096).trim())
  return result.stdout.toString('utf8').trim()
}
