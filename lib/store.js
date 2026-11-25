import { openSync, closeSync, unlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { git, repository } from './git.js'

const REF = 'refs/heads/taskflow-ledger'
const now = () => new Date().toISOString()
export class GitStore {
  constructor(repo) { const info = repository(repo); this.repo = info.root; this.common = info.common }
  head() {
    try { return git(this.repo, ['rev-parse', '--verify', '--quiet', REF]).trim() }
    catch (error) { if (error.status === 1) return null; throw error }
  }
  read() {
    const head = this.head()
    if (!head) return { version: 2, revision: 0, repo: this.repo, backend: 'local', created: now(), tasks: [], journal: [] }
    const data = JSON.parse(git(this.repo, ['cat-file', '-p', `${head}:ledger.json`]))
    if (![1, 2].includes(data.version) || !Array.isArray(data.tasks)) throw new Error('不支持或损坏的 ledger version')
    for (const task of data.tasks) {
      task.acceptance ??= []; task.requiredChecks ??= []; task.timeline ??= []
      task.bindings ??= {}; task.operations ??= {}; task.requirementsVersion ??= 1
      task.dependsOn ??= task.depends_on ?? []; task.pr ??= null; task.feedbackVersion ??= 0
    }
    data.version = 2; data.revision ??= 0; data.journal ??= []
    return data
  }
  update(mutator) {
    const lock = join(this.common, 'taskflow-write.lock')
    let fd
    try { fd = openSync(lock, 'wx') } catch (error) {
      if (error.code === 'EEXIST') throw new Error('Taskflow 正在写入或上次写入异常中断；确认没有写者后再清理 taskflow-write.lock')
      throw error
    }
    const index = join(this.common, `taskflow-index-${randomUUID()}`)
    try {
      const previous = this.head(), data = this.read()
      const result = mutator(data)
      data.version = 2; data.revision++; data.updated = now()
      const blob = git(this.repo, ['hash-object', '-w', '--stdin'], { input: JSON.stringify(data, null, 2) + '\n' }).trim()
      const env = { ...process.env, GIT_INDEX_FILE: index, GIT_TERMINAL_PROMPT: '0' }
      git(this.repo, ['read-tree', '--empty'], { env })
      git(this.repo, ['update-index', '--add', '--cacheinfo', `100644,${blob},ledger.json`], { env })
      const tree = git(this.repo, ['write-tree'], { env }).trim()
      const args = ['commit-tree', tree, '-m', `taskflow: revision ${data.revision}`]
      if (previous) args.push('-p', previous)
      const commit = git(this.repo, args, { env: { ...process.env, GIT_AUTHOR_NAME: 'Taskflow', GIT_AUTHOR_EMAIL: 'taskflow@localhost', GIT_COMMITTER_NAME: 'Taskflow', GIT_COMMITTER_EMAIL: 'taskflow@localhost' } }).trim()
      git(this.repo, ['update-ref', REF, commit, previous || '0'.repeat(commit.length)])
      return structuredClone(result ?? data)
    } finally {
      closeSync(fd); unlinkSync(lock)
      if (existsSync(index)) unlinkSync(index)
      if (existsSync(index + '.lock')) unlinkSync(index + '.lock')
    }
  }
}
