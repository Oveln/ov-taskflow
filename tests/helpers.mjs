import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'

export function fixture(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), 'taskflow-test-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }).trim()
  git('init', '-b', 'main', ...(options.objectFormat ? [`--object-format=${options.objectFormat}`] : [])); git('config', 'user.name', 'Taskflow Test'); git('config', 'user.email', 'test@example.invalid')
  writeFileSync(join(root, 'hello.txt'), 'hello\n'); git('add', '.'); git('commit', '-m', 'base')
  const base = git('rev-parse', 'HEAD')
  const commit = (text) => { writeFileSync(join(root, 'hello.txt'), text); git('add', '.'); git('commit', '-m', 'change'); return git('rev-parse', 'HEAD') }
  const run = (args, options = {}) => execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], ...options })
  const seedLedger = (data) => {
    const payload = typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n'
    const blob = execFileSync('git', ['hash-object', '-w', '--stdin'], { cwd: root, input: payload, encoding: 'utf8' }).trim()
    const env = { ...process.env, GIT_INDEX_FILE: join(root, '.git', 'taskflow-seed-index') }
    execFileSync('git', ['read-tree', '--empty'], { cwd: root, env })
    execFileSync('git', ['update-index', '--add', '--cacheinfo', `100644,${blob},ledger.json`], { cwd: root, env })
    const tree = execFileSync('git', ['write-tree'], { cwd: root, env }).toString().trim()
    const commit = execFileSync('git', ['commit-tree', tree, '-m', 'seed'], {
      cwd: root, encoding: 'utf8', env: { ...env, GIT_AUTHOR_NAME: 'Seed', GIT_AUTHOR_EMAIL: 'seed@localhost', GIT_COMMITTER_NAME: 'Seed', GIT_COMMITTER_EMAIL: 'seed@localhost' },
    }).trim()
    execFileSync('git', ['update-ref', 'refs/heads/taskflow-ledger', commit], { cwd: root })
    return commit
  }
  return { root, git, base, commit, seedLedger }
}
