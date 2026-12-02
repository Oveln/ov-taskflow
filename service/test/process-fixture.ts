import { spawn, spawnSync } from 'node:child_process'
import { closeSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, existsSync, watch } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

export function fileProcess(executable: string, argv: string[], cwd: string, env = process.env, input = '') {
  const dir = mkdtempSync(join(tmpdir(), 'taskflow-process-'))
  const fds: number[] = []
  try {
    writeFileSync(join(dir, 'in'), input, { mode: 0o600 })
    for (const [name, mode] of [['in', 'r'], ['out', 'wx'], ['err', 'wx']] as const) fds.push(openSync(join(dir, name), mode, 0o600))
    const result = spawnSync(executable, argv, { cwd, env, stdio: fds, timeout: 30_000, windowsHide: true })
    if (result.error) throw result.error
    for (const name of ['out', 'err']) if (statSync(join(dir, name)).size > 2_000_000) throw new Error('fixture output limit exceeded')
    return { status: result.status, stdout: readFileSync(join(dir, 'out'), 'utf8').trim(), stderr: readFileSync(join(dir, 'err'), 'utf8').trim() }
  } finally {
    for (const fd of fds) closeSync(fd)
    rmSync(dir, { recursive: true, force: true })
  }
}

export function startFileProcess(executable: string, argv: string[], cwd: string) {
  const dir = mkdtempSync(join(tmpdir(), 'taskflow-child-'))
  const out = openSync(join(dir, 'out'), 'wx', 0o600)
  const err = openSync(join(dir, 'err'), 'wx', 0o600)
  const child = spawn(executable, argv, { cwd, env: process.env, stdio: ['ignore', out, err], windowsHide: true })
  closeSync(out); closeSync(err)
  const result = new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve, reject) => {
    const timer = setTimeout(() => child.kill(), 30_000)
    child.once('error', reject)
    child.once('close', (status) => {
      clearTimeout(timer)
      try { resolve({ status, stdout: readFileSync(join(dir, 'out'), 'utf8'), stderr: readFileSync(join(dir, 'err'), 'utf8') }) }
      finally { rmSync(dir, { recursive: true, force: true }) }
    })
  })
  return { child, result }
}

// A watcher can see a file as soon as open creates it, before writeFileSync writes its bytes.
export function publishBarrier(path: string, text: string): void {
  const temporary = path + '.' + process.pid + '.tmp'
  writeFileSync(temporary, text, { flag: 'wx', mode: 0o600 })
  renameSync(temporary, path)
}

export async function waitForFile(path: string): Promise<void> {
  if (existsSync(path)) return
  const { dirname } = await import('node:path')
  await new Promise<void>((resolve, reject) => {
    const watcher = watch(dirname(path), () => { if (existsSync(path)) finish() })
    const timer = setTimeout(() => finish(new Error('barrier timeout: ' + path)), 20_000)
    function finish(error?: Error) { clearTimeout(timer); watcher.close(); if (error) reject(error); else resolve() }
    if (existsSync(path)) finish()
  })
}
