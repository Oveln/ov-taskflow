import { openSync, closeSync, unlinkSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { git, repository } from './git.js'

const REF = 'refs/heads/taskflow-ledger'
const SERVICE_REF = 'refs/heads/ov-taskflow'
const now = () => new Date().toISOString()
// Shapes the legacy CLI (commit ae945ba) legally persisted in v1 ledgers.
const LEGACY_STATUSES = ['todo', 'design', 'design-review', 'implement', 'review', 'ci', 'ready', 'done', 'blocked']
const LEGACY_FIELDS = ['round', 'design_round', 'issue', 'review', 'ci', 'instance', 'agent', 'design', 'worktree', 'branch', 'base', 'head']
const fail = message => { throw new Error(`损坏的 ledger：${message}`) }
// Git object ids: SHA-1 repositories use 40 hex chars, SHA-256 repositories 64.
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i
const SEVERITIES = ['Critical', 'Important', 'Minor']
const FINDING_STATES = ['open', 'fixed', 'verified', 'dismissed']
const VERDICTS = ['APPROVE', 'REQUEST_CHANGES']
const requireArray = (value, label) => { if (!Array.isArray(value)) fail(`${label} 必须是数组`); return value }
const requireInt = (value, label) => { if (!Number.isInteger(value) || value < 0) fail(`${label} 必须是非负整数`) }
const requireString = (value, label) => { if (typeof value !== 'string' || !value) fail(`${label} 必须是非空字符串`) }
const requireObject = (value, label) => { if (!value || typeof value !== 'object' || Array.isArray(value)) fail(`${label} 必须是对象`) }

function validateCheck(value, label) {
  requireObject(value, label)
  requireString(value.name, `${label}.name`)
  requireString(value.command, `${label}.command`)
  if (value.exitCode === null) { if (value.state !== 'pending') fail(`${label}.exitCode 为 null 时必须是 pending 尝试`) }
  else if (!Number.isInteger(value.exitCode)) fail(`${label}.exitCode 必须是整数或 null(pending)`)
}

/** Every layer downstream code dereferences (statusOf, finding, artifact, UI) must be present with
 *  the right type — v2 corruption is refused here, never silently repaired by ??= defaults. */
function validateRevision(revision, label) {
  requireObject(revision, label)
  if (!Number.isInteger(revision.index) || revision.index < 1) fail(`${label}.index 必须是正整数`)
  // Strict string type first: a one-element array would stringify to its element and slip past RegExp.test.
  requireString(revision.base, `${label}.base`)
  requireString(revision.head, `${label}.head`)
  if (!SHA.test(revision.base) || !SHA.test(revision.head)) fail(`${label}.base/head 必须是提交 sha`)
  requireInt(revision.requirementsVersion, `${label}.requirementsVersion`)
  requireInt(revision.feedbackVersion, `${label}.feedbackVersion`)
  requireString(revision.branch, `${label}.branch`)
  for (const [i, r] of requireArray(revision.reviewers, `${label}.reviewers`).entries()) {
    requireObject(r, `${label}.reviewers[${i}]`)
    requireString(r.id, `${label}.reviewers[${i}].id`)
  }
  for (const [i, v] of requireArray(revision.reviews, `${label}.reviews`).entries()) {
    requireObject(v, `${label}.reviews[${i}]`)
    requireString(v.reviewerId, `${label}.reviews[${i}].reviewerId`)
    if (!VERDICTS.includes(v.verdict)) fail(`${label}.reviews[${i}].verdict 无效`)
  }
  for (const [i, f] of requireArray(revision.findings, `${label}.findings`).entries()) {
    requireObject(f, `${label}.findings[${i}]`)
    requireString(f.id, `${label}.findings[${i}].id`)
    requireString(f.reviewerId, `${label}.findings[${i}].reviewerId`)
    if (!SEVERITIES.includes(f.severity)) fail(`${label}.findings[${i}].severity 无效`)
    if (!FINDING_STATES.includes(f.state)) fail(`${label}.findings[${i}].state 无效`)
    if (typeof f.path !== 'string') fail(`${label}.findings[${i}].path 必须是字符串`)
    if (!(f.line === null || (Number.isInteger(f.line) && f.line > 0))) fail(`${label}.findings[${i}].line 必须是正整数或 null`)
    requireArray(f.history, `${label}.findings[${i}].history`)
  }
  for (const [i, c] of requireArray(revision.checks, `${label}.checks`).entries()) validateCheck(c, `${label}.checks[${i}]`)
  for (const [i, a] of requireArray(revision.artifacts, `${label}.artifacts`).entries()) {
    requireObject(a, `${label}.artifacts[${i}]`)
    requireString(a.id, `${label}.artifacts[${i}].id`)
    requireString(a.path, `${label}.artifacts[${i}].path`)
  }
  for (const [i, f] of requireArray(revision.files, `${label}.files`).entries()) {
    requireObject(f, `${label}.files[${i}]`)
    requireString(f.path, `${label}.files[${i}].path`)
    requireString(f.status, `${label}.files[${i}].status`)
  }
}

function validateTaskV2(task) {
  const id = task.id
  const strings = (value, label) => requireArray(value, label).forEach((x, i) => requireString(x, `${label}[${i}]`))
  strings(task.acceptance, `任务 ${id}.acceptance`)
  strings(task.requiredChecks, `任务 ${id}.requiredChecks`)
  for (const [i, e] of requireArray(task.timeline, `任务 ${id}.timeline`).entries()) {
    requireObject(e, `任务 ${id}.timeline[${i}]`)
    requireString(e.kind, `任务 ${id}.timeline[${i}].kind`)
  }
  requireObject(task.bindings, `任务 ${id}.bindings`)
  requireObject(task.operations, `任务 ${id}.operations`)
  requireInt(task.requirementsVersion, `任务 ${id}.requirementsVersion`)
  requireInt(task.feedbackVersion, `任务 ${id}.feedbackVersion`)
  requireArray(task.dependsOn, `任务 ${id}.dependsOn`).forEach((x, i) => {
    if (!Number.isInteger(x) || x < 1) fail(`任务 ${id}.dependsOn[${i}] 必须是正整数`)
  })
  if (task.pr != null) for (const [i, r] of task.pr.revisions.entries()) validateRevision(r, `任务 ${id} 版本 ${i + 1}`)
}

function validatePresets(presets) {
  requireObject(presets, 'presets')
  for (const [key, value] of Object.entries(presets)) {
    requireObject(value, `presets.${key}`)
    if (value.id !== key) fail(`presets.${key} 与其 id 不一致`)
    requireString(value.name, `presets.${key}.name`)
    if (!Number.isFinite(value.thresholdRatio) || value.thresholdRatio < 0.2 || value.thresholdRatio > 0.95) fail(`presets.${key}.thresholdRatio 必须介于 0.2 和 0.95`)
    if (!Array.isArray(value.plugins) || value.plugins.some(p => !p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id)) fail(`presets.${key}.plugins 必须是带 id 的行数组`)
  }
}

/** Structural validation per ledger version; corrupt records must be refused, not defaulted into new commits.
 *  v1 缺省字段属合法旧数据，交由 migration 补齐；v2 严格校验，两者不混同。 */
export function validateLedger(data, version) {
  if (data.journal !== undefined && !Array.isArray(data.journal)) fail('journal 必须是数组')
  if (data.presets !== undefined) validatePresets(data.presets)
  // The prepared-preset selection pointer: per kind, the id of a defined snapshot.
  if (data.selection !== undefined) {
    requireObject(data.selection, 'selection')
    for (const [kind, id] of Object.entries(data.selection)) {
      if (!['lead', 'design', 'implement', 'review'].includes(kind)) fail(`selection.${kind} 不是有效的 preset kind`)
      requireString(id, `selection.${kind}`)
    }
  }
  if (version >= 2 && (!Number.isInteger(data.revision) || data.revision < 0)) fail('revision 必须是非负整数')
  const ids = new Set()
  for (const task of data.tasks) {
    if (!task || typeof task !== 'object' || Array.isArray(task)) fail('任务必须是非空对象')
    if (!Number.isInteger(task.id) || task.id < 1) fail(`任务缺少正整数 id：${JSON.stringify(task.id)}`)
    if (ids.has(task.id)) fail(`任务 id ${task.id} 重复`)
    ids.add(task.id)
    if (typeof task.title !== 'string' || !task.title.trim()) fail(`任务 ${task.id} 缺少标题`)
    if (task.pr != null) {
      // v1 legacy numeric PR references are legal history; v2 must always carry the revision object.
      const okPr = (version === 1 && typeof task.pr === 'number')
        || (typeof task.pr === 'object' && !Array.isArray(task.pr) && Array.isArray(task.pr.revisions))
      if (!okPr) fail(`任务 ${task.id} 的 pr ${version === 1 ? '类型无效' : '既不是 null 也不是带 revisions 的版本对象'}`)
    }
    if (version === 1) continue
    validateTaskV2(task)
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
  assertLegacyWriter() {
    const refs = git(this.repo, ['for-each-ref', '--format=%(refname)', SERVICE_REF])
    if (refs.split(/\r?\n/).includes(SERVICE_REF)) {
      throw new Error('service_managed: 项目已由 Taskflow 服务管理，请使用 ov-taskflow 或服务 MCP')
    }
  }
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
    data.version = 2; data.revision ??= 0; data.journal ??= []; data.presets ??= {}; data.selection ??= {}
    return data
  }
  update(mutator) {
    this.assertLegacyWriter()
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
      const missing = '0'.repeat(commit.length)
      const commands = ['start', 'verify ' + SERVICE_REF + ' ' + missing,
        'update ' + REF + ' ' + commit + ' ' + (previous || missing), 'prepare', 'commit', '']
      try { git(this.repo, ['update-ref', '--stdin'], { input: commands.join('\n') }) }
      catch (error) { this.assertLegacyWriter(); throw error }
      return structuredClone(result ?? data)
    } finally {
      closeSync(fd); unlinkSync(lock)
      if (existsSync(index)) unlinkSync(index)
      if (existsSync(index + '.lock')) unlinkSync(index + '.lock')
    }
  }
}
