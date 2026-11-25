import { openSync, closeSync, unlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { git, repository } from './git.js'

const REF = 'refs/heads/taskflow-ledger'
const now = () => new Date().toISOString()
// Shapes the legacy CLI (commit ae945ba) legally persisted in v1 ledgers.
const LEGACY_STATUSES = ['todo', 'design', 'design-review', 'implement', 'review', 'ci', 'ready', 'done', 'blocked']
const LEGACY_FIELDS = ['round', 'design_round', 'issue', 'review', 'ci', 'instance', 'agent', 'design', 'worktree', 'branch', 'base', 'head']
const fail = message => { throw new Error(`损坏的 ledger：${message}`) }

/** Structural validation per ledger version; corrupt records must be refused, not defaulted into new commits. */
export function validateLedger(data, version) {
  if (data.journal !== undefined && !Array.isArray(data.journal)) fail('journal 必须是数组')
  if (version >= 2 && (!Number.isInteger(data.revision) || data.revision < 0)) fail('revision 必须是非负整数')
  const ids = new Set()
  for (const task of data.tasks) {
    if (!task || typeof task !== 'object' || Array.isArray(task)) fail('任务必须是非空对象')
    if (!Number.isInteger(task.id) || task.id < 1) fail(`任务缺少正整数 id：${JSON.stringify(task.id)}`)
    if (ids.has(task.id)) fail(`任务 id ${task.id} 重复`)
    ids.add(task.id)
    if (typeof task.title !== 'string' || !task.title.trim()) fail(`任务 ${task.id} 缺少标题`)
    if (version >= 2 && task.pr != null && (typeof task.pr !== 'object' || Array.isArray(task.pr) || !Array.isArray(task.pr.revisions))) fail(`任务 ${task.id} 的 pr 既不是 null 也不是带 revisions 的版本对象`)
  }
}

function migrateLegacy(task) {
  const looksLegacy = task.legacy != null || typeof task.pr === 'number' || LEGACY_STATUSES.includes(task.status) || LEGACY_FIELDS.some(key => task[key] !== undefined)
  if (!looksLegacy) return
  if (task.legacy == null) {
    task.legacy = {
      migratedFrom: 1, at: now(),
      status: task.status ?? null,
      pr: typeof task.pr === 'number' ? task.pr : null,
      issue: typeof task.issue === 'number' ? task.issue : null,
      round: task.round ?? null, design_round: task.design_round ?? null,
      review: Array.isArray(task.review) ? structuredClone(task.review) : [],
      source: structuredClone(task),
    }
  }
  // A legacy numeric PR reference is history, not a PR object: keep it out of the structural path.
  if (typeof task.pr === 'number') task.pr = null
  task.timeline ??= []
  if (!task.timeline.some(e => e.kind === 'legacy')) {
    task.timeline.push({ id: task.timeline.length + 1, at: now(), kind: 'legacy', body: `旧版记录迁移：原状态 ${task.legacy.status ?? '未知'}；历史 PR 引用与审核记录仅保留在 legacy 元数据，不构成当前版本审批，需按新流程重新发布与审核` })
  }
}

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
    validateLedger(data, data.version)
    if (data.version === 1) for (const task of data.tasks) migrateLegacy(task)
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
      validateLedger(data, 2)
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
