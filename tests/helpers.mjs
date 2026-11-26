import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname, posix } from 'node:path'
import { pathToFileURL } from 'node:url'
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

/**
 * Load the PURE domain/runtime modules of an exact historical commit into a temporary ESM
 * directory (via `git show <sha>:<path>`) and import them from there. Local relative imports are
 * resolved recursively so the OLD module graph is complete and self-consistent. Any missing
 * commit or file throws a clear error — the current modules are never substituted silently.
 */
export async function loadPreviousModules(t, sha, entry = 'lib/runtime.js') {
  const toplevel = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: process.cwd(), encoding: 'utf8' }).trim()
  try {
    execFileSync('git', ['cat-file', '-e', `${sha}^{commit}`], { cwd: toplevel, stdio: ['ignore', 'pipe', 'pipe'] })
  } catch {
    throw new Error(`loadPreviousModules: 提交 ${sha} 在本仓库不可达；无法加载上一版模块（明确失败，不得降级为当前版本）`)
  }
  const dir = mkdtempSync(join(tmpdir(), 'taskflow-prev-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module' }) + '\n')
  const modules = {}
  const fetchModule = async path => {
    if (modules[path]) return modules[path]
    let source
    try {
      source = execFileSync('git', ['show', `${sha}:${path}`], { cwd: toplevel, encoding: 'utf8', maxBuffer: 1 << 24 })
    } catch {
      throw new Error(`loadPreviousModules: ${sha} 中缺少 ${path}；无法加载上一版模块（明确失败，不得降级为当前版本）`)
    }
    const file = join(dir, path)
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, source)
    for (const [, spec] of source.matchAll(/from\s+'(\.[^']+)'/g)) {
      await fetchModule(posix.normalize(posix.join(posix.dirname(path), spec)))
    }
    modules[path] = await import(pathToFileURL(file).href)
    return modules[path]
  }
  await fetchModule(entry)
  return { dir, modules, runtime: modules[entry], taskflow: modules['lib/taskflow.js'] }
}
