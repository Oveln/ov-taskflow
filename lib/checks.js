import { spawn } from 'node:child_process'
import { mkdtempSync, rmSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { git } from './git.js'

/** Run a bounded command in a clean detached checkout of the published head. */
export async function runCheck(flow, id, input, signal) {
  if (!Array.isArray(input.argv) || !input.argv.length || input.argv.some(x => typeof x !== 'string' || x.includes('\0'))) throw new Error('检查需要 argv 参数数组')
  const task = flow.get(id)
  if (!task.pr?.revisions?.length) throw new Error('请先发布固定提交')
  // An explicit revision/head binds the intent to that snapshot forever; without one, the current
  // revision is captured at entry. Execution and write-back always use this same revision —
  // stale intents are rejected at entry and late results are refused, never rebound to a newer version.
  const revision = flow.revision(task, { revision: input.revision === undefined ? task.pr.revisions.at(-1).index : Number(input.revision), head: input.head })
  const command = JSON.stringify(input.argv)
  // Opening the attempt immediately replaces the previous result with a pending record, so
  // readiness can never rest on stale green evidence while this attempt runs or fails.
  flow.checkAttempt(id, { revision: revision.index, head: revision.head, name: input.name, command })
  let temporary = null, directory = null, outcome
  try {
    const base = join(flow.store.common, 'taskflow-checks'); mkdirSync(base, { recursive: true })
    temporary = mkdtempSync(join(base, 'check-')); directory = join(temporary, 'checkout')
    // Fixed-commit isolation is byte-exact: host EOL config (core.autocrlf) must not rewrite
    // the published snapshot on checkout, or checks would run against different bytes than reviewed.
    git(flow.repo, ['-c', 'core.autocrlf=false', 'worktree', 'add', '--detach', directory, revision.head])
    outcome = await new Promise(resolve => {
      let output = '', settled = false, timedOut = false
      let child
      try { child = spawn(input.argv[0], input.argv.slice(1), { cwd: directory, shell: false, windowsHide: true, env: { ...process.env }, stdio: ['ignore', 'pipe', 'pipe'] }) }
      catch (error) { settled = true; resolve({ exitCode: 127, output: `检查未能启动：${error.message}\n${output}` }); return }
      const collect = chunk => { if (output.length < 64000) output += chunk.toString().slice(0, 64000 - output.length) }
      child.stdout.on('data', collect); child.stderr.on('data', collect)
      const timeout = setTimeout(() => { timedOut = true; child.kill() }, Math.min(Math.max(input.timeoutMs || 120000, 100), 600000))
      const abort = () => child.kill()
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
      const cleanup = () => { clearTimeout(timeout); signal?.removeEventListener('abort', abort) }
      // A failed start is a real non-pass attempt: record it so it unmasks previous green results.
      child.on('error', error => { if (!settled) { settled = true; cleanup(); resolve({ exitCode: 127, output: `检查未能启动：${error.message}\n${output}` }) } })
      child.on('close', (code) => { if (!settled) { settled = true; cleanup(); resolve({ exitCode: signal?.aborted ? 130 : timedOut ? 124 : code ?? 1, output: `${timedOut ? '检查超时\n' : ''}${output}` }) } })
    })
  } catch (error) {
    // Preparation failures (git hooks, filesystem, checkout) are real non-pass attempts with a
    // real exit code: recording them keeps the latest attempt from being masked by old green.
    const exitCode = Number.isInteger(error.status) && error.status > 0 ? error.status : 127
    return flow.check(id, { revision: revision.index, head: revision.head, name: input.name, command, exitCode, output: `检查准备失败：${error.message}` })
  } finally {
    if (directory) {
      try { git(flow.repo, ['worktree', 'remove', '--force', directory]) } catch {}
      try { git(flow.repo, ['worktree', 'prune']) } catch {}
    }
    if (temporary) rmSync(temporary, { recursive: true, force: true })
  }
  return flow.check(id, { revision: revision.index, head: revision.head, name: input.name, command, ...outcome })
}
