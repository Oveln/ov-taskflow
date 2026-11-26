import { GitStore } from './store.js'
import { mkdirSync, copyFileSync, realpathSync, statSync } from 'node:fs'
import { join, relative, basename, isAbsolute } from 'node:path'
import { randomUUID } from 'node:crypto'
import { git, commitSha, changedFiles, fileDiff } from './git.js'

const now = () => new Date().toISOString()
const text = (value, label = '内容') => { if (typeof value !== 'string' || !value.trim() || value.length > 100000) throw new Error(`${label}不能为空或过长`); return value.trim() }
const event = (task, kind, body, extra = {}) => { task.updated = now(); task.timeline.push({ id: task.timeline.length + 1, at: task.updated, kind, body, ...extra }) }
const current = task => task.pr?.revisions.at(-1)
export { current as currentRevision }
export function statusOf(task) {
  if (task.closed) return task.closed.outcome === 'merged' ? 'done' : 'closed'
  if (task.paused) return 'paused'
  const revision = current(task)
  // Legacy (v1 CLI) records carry no fixed-commit evidence. done stays terminal; legacy ready
  // must never masquerade as current readiness — the migration marker makes that visible.
  if (task.legacy && !revision) {
    if (task.legacy.status === 'done') return 'done'
    if (task.legacy.status === 'ready') return 'legacy'
  }
  if (!revision || revision.requirementsVersion !== task.requirementsVersion || revision.feedbackVersion !== task.feedbackVersion) return 'implement'
  if (revision.findings.some(f => !['verified', 'dismissed'].includes(f.state))) return 'changes_requested'
  if (revision.reviewers.some(r => !revision.reviews.some(v => v.reviewerId === r.id && (v.verdict === 'APPROVE' || revision.findings.filter(f => f.reviewerId === r.id).every(f => ['verified', 'dismissed'].includes(f.state)))))) return 'review'
  if (task.requiredChecks.some(name => !revision.checks.some(c => c.name === name && c.exitCode === 0))) return 'checks'
  return 'ready'
}
export class Taskflow {
  constructor(repo) { this.store = new GitStore(repo); this.repo = this.store.repo }
  list() { return this.store.read().tasks.map(task => ({ ...task, status: statusOf(task) })) }
  get(id) { const task = this.list().find(t => t.id === Number(id)); if (!task) throw new Error(`任务 ${id} 不存在`); return task }
  mutate(id, action) {
    return this.store.update(data => {
      const task = data.tasks.find(t => t.id === Number(id)); if (!task) throw new Error(`任务 ${id} 不存在`)
      action(task, data); task.status = statusOf(task); return task
    })
  }
  create(input) {
    return this.store.update(data => {
      const dependsOn = input.dependsOn || []
      if (!Array.isArray(dependsOn) || dependsOn.some(id => !data.tasks.some(t => t.id === id))) throw new Error('任务依赖 dependency 不存在')
      if (!Array.isArray(input.acceptance || []) || !Array.isArray(input.requiredChecks || [])) throw new Error('验收与检查必须是数组')
      const task = { id: data.tasks.reduce((n, t) => Math.max(n, t.id), 0) + 1, title: text(input.title, '标题'), description: input.description || '', acceptance: (input.acceptance || []).map(x => text(x)), requiredChecks: (input.requiredChecks || []).map(x => text(x)), ownerSessionId: input.ownerSessionId || null,
        dependsOn, requirementsVersion: 1, feedbackVersion: 0, bindings: {}, operations: {}, timeline: [], pr: null, created: now(), status: 'implement' }
      event(task, 'created', task.title); data.tasks.push(task); return task
    })
  }
  feedback(id, input) {
    // The ledger preserves the caller's ORIGINAL text verbatim (whitespace included); validation
    // runs on the trimmed value, storage does not trim.
    const raw = typeof input.text === 'string' ? input.text : ''
    text(raw, '反馈内容')
    return this.mutate(id, task => {
      if (task.closed) throw new Error('任务已关闭')
      if (!input.source?.sessionId) throw new Error('反馈需要来源主会话')
      if (task.ownerSessionId && input.source.sessionId !== task.ownerSessionId) throw new Error('反馈来自其他主会话')
      if (input.source.messageId && task.timeline.some(e => e.kind === 'feedback' && e.source?.messageId === input.source.messageId)) return
      task.feedbackVersion++
      if (input.acceptance) { task.acceptance = input.acceptance.map(x => text(x)); task.requirementsVersion++ }
      // The event freezes everything its handoff needs: version, verbatim body (raw), source, and
      // the acceptance list effective at this moment — a retry must rebuild the SAME request from
      // THIS event, never from whichever feedback happens to be newest later.
      event(task, 'feedback', raw, { source: input.source, feedbackVersion: task.feedbackVersion, acceptance: [...task.acceptance] })
    })
  }
  publish(id, input) {
    const head = commitSha(this.repo, input.head), base = commitSha(this.repo, input.base)
    if (git(this.repo, ['merge-base', base, head]).trim() !== base) throw new Error('base 必须是 head 的祖先提交')
    if (!input.branch || git(this.repo, ['check-ref-format', '--branch', input.branch]).trim() !== input.branch) throw new Error('无效任务分支')
    if (commitSha(this.repo, `refs/heads/${input.branch}`) !== head) throw new Error('任务分支 head 与发布提交不一致')
    const reviewers = input.reviewers
    if (!Array.isArray(reviewers) || !reviewers.length || reviewers.length > 8 || new Set(reviewers.map(r => r.id)).size !== reviewers.length) throw new Error('需要 1–8 位独立审核者 reviewer')
    for (const r of reviewers) { if (!/^[a-z][a-z0-9-]{0,31}$/.test(r.id)) throw new Error('无效 reviewer id') }
    return this.mutate(id, task => {
      if (task.closed || task.paused) throw new Error('任务已关闭或暂停')
      const prior = current(task)
      if (prior?.head === head && prior.base === base && prior.requirementsVersion === task.requirementsVersion && prior.feedbackVersion === task.feedbackVersion) return
      task.pr ??= { number: task.id, title: task.title, branch: input.branch, revisions: [] }
      const index = task.pr.revisions.length + 1
      const files = changedFiles(this.repo, base, head)
      if (files.length > 1000) throw new Error('变更超过 1000 个文件，请拆分任务')
      const carried = (prior?.findings || []).filter(f => !['verified', 'dismissed'].includes(f.state)).map(f => ({ ...structuredClone(f), carriedFrom: prior.index }))
      const reviewerIds = new Set(reviewers.map(r => r.id))
      if (carried.some(f => !reviewerIds.has(f.reviewerId))) throw new Error('未解决问题的原审核者必须保留到本轮复核')
      const revision = { index, base, head, branch: input.branch, requirementsVersion: task.requirementsVersion, feedbackVersion: task.feedbackVersion, summary: input.summary || '', reviewers: structuredClone(reviewers), reviews: [], findings: carried, checks: [], artifacts: [], files, created: now() }
      // Real refs, not merely SHA strings in JSON, protect historic content from gc.
      git(this.repo, ['update-ref', `refs/taskflow/task-${task.id}/revision-${index}-base`, base])
      git(this.repo, ['update-ref', `refs/taskflow/task-${task.id}/revision-${index}-head`, head])
      task.pr.branch = input.branch; task.pr.revisions.push(revision)
      event(task, 'published', input.summary || `发布第 ${index} 版`, { revision: index, head })
    })
  }
  revision(task, input) {
    const revision = current(task)
    if (!revision || revision.index !== input.revision || revision.requirementsVersion !== task.requirementsVersion || revision.feedbackVersion !== task.feedbackVersion) throw new Error('过期 stale 审核版本')
    if (input.head && input.head !== revision.head) throw new Error('提交 head 与审核版本不一致')
    return revision
  }
  review(id, input) {
    return this.mutate(id, task => {
      const revision = this.revision(task, input)
      if (!revision.reviewers.some(r => r.id === input.reviewerId)) throw new Error('未分配的审核者 reviewer')
      if (!['APPROVE', 'REQUEST_CHANGES'].includes(input.verdict) || !Array.isArray(input.findings)) throw new Error('无效审核结论')
      if (input.verdict === 'APPROVE' && input.findings.length) throw new Error('APPROVE 不能包含未解决问题')
      if (input.verdict === 'REQUEST_CHANGES' && !input.findings.length) throw new Error('请求修改需要具体问题')
      const existing = revision.reviews.find(r => r.reviewerId === input.reviewerId)
      if (existing) throw new Error('该审核者已提交本轮结果；请使用问题复核或开始新一轮')
      const findings = input.findings.map((f, i) => {
        if (!['Critical', 'Important', 'Minor'].includes(f.severity)) throw new Error('无效问题严重程度')
        return { id: `r${revision.index}-${input.reviewerId}-${i + 1}`, reviewerId: input.reviewerId, path: f.path || '', line: Number.isInteger(f.line) && f.line > 0 ? f.line : null, severity: f.severity, body: text(f.body), evidence: text(f.evidence, '问题证据'), state: 'open', history: [] }
      })
      revision.reviews.push({ reviewerId: input.reviewerId, verdict: input.verdict, at: now(), summary: input.summary || '' }); revision.findings.push(...findings)
      event(task, 'review', `${input.reviewerId}: ${input.verdict}`, { revision: revision.index })
    })
  }
  finding(id, input) {
    return this.mutate(id, task => {
      const revision = this.revision(task, input), finding = revision.findings.find(f => f.id === input.findingId)
      if (!finding) throw new Error('问题不存在')
      if (!['fixed', 'verified', 'dismissed'].includes(input.action)) throw new Error('无效问题处理动作')
      if (['verified', 'dismissed'].includes(input.action) && input.reviewerId !== finding.reviewerId) throw new Error('仅原审核者 reviewer 可以复核或驳回')
      if (input.action === 'verified' && finding.state !== 'fixed') throw new Error('问题尚未提交修复')
      finding.state = input.action; finding.history.push({ action: input.action, body: input.body || '', at: now(), reviewerId: input.reviewerId })
      event(task, 'finding', `${finding.id}: ${input.action}`, { revision: revision.index })
    })
  }
  check(id, input) {
    return this.mutate(id, task => {
      const revision = this.revision(task, input)
      text(input.command, '检查命令'); text(input.name, '检查名称')
      if (!Number.isInteger(input.exitCode)) throw new Error('检查必须包含实际退出码')
      const value = { name: input.name, command: input.command, exitCode: input.exitCode, output: String(input.output || '').slice(0, 64000), at: now(), head: revision.head }
      const i = revision.checks.findIndex(c => c.name === input.name)
      if (i < 0) revision.checks.push(value); else revision.checks[i] = value
      event(task, 'check', `${input.name}: ${input.exitCode === 0 ? 'pass' : 'fail'}`, { revision: revision.index })
    })
  }
  /** Open a check attempt: from this moment the previous result for the same check name is
   *  replaced by a pending record (exitCode null never passes), so readiness never rests on
   *  stale green while the attempt runs, fails in preparation, or never returns. */
  checkAttempt(id, input) {
    text(input.name, '检查名称'); text(input.command, '检查命令')
    return this.mutate(id, task => {
      const revision = this.revision(task, input)
      const value = { name: input.name, command: input.command, exitCode: null, state: 'pending', output: '检查进行中', at: now(), head: revision.head }
      const i = revision.checks.findIndex(c => c.name === input.name)
      if (i < 0) revision.checks.push(value); else revision.checks[i] = value
      event(task, 'check_attempt', `开始检查 ${input.name}`, { revision: revision.index, head: revision.head })
    })
  }
  artifact(id, input) {
    const task = this.get(id), revision = this.revision(task, input)
    const source = realpathSync(input.path), roots = [this.repo, task.worktree].filter(Boolean).map(p => realpathSync(p))
    if (!roots.some(root => { const part = relative(root, source); return !part.startsWith('..') && !isAbsolute(part) })) throw new Error('产物必须位于任务项目内')
    if (!statSync(source).isFile() || statSync(source).size > 20 * 1024 * 1024) throw new Error('产物必须是 20 MiB 以内的普通文件')
    const dir = join(this.store.common, 'taskflow-artifacts', `task-${task.id}`, `revision-${revision.index}`)
    mkdirSync(dir, { recursive: true })
    const target = join(dir, `${randomUUID()}-${basename(source)}`)
    copyFileSync(source, target)
    return this.mutate(id, record => { const rev = this.revision(record, input); rev.artifacts.push({ id: randomUUID(), label: input.label || basename(source), path: target, size: statSync(target).size, at: now() }); event(record, 'artifact', input.label || basename(source), { revision: rev.index }) })
  }
  pause(id, paused) { return this.mutate(id, task => { task.paused = Boolean(paused); event(task, 'pause', task.paused ? '暂停派发' : '恢复派发') }) }
  /** Persist a preset snapshot through the checked domain api — never hand-edit the ledger. */
  definePreset(input) {
    const id = typeof input.id === 'string' ? input.id.trim() : ''
    if (!/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw new Error('preset id 需为 1–64 位小写字母/数字/连字符且以字母开头')
    if (!['lead', 'design', 'implement', 'review'].includes(input.kind)) throw new Error('preset kind 无效')
    if (!Number.isFinite(input.thresholdRatio) || input.thresholdRatio < 0.2 || input.thresholdRatio > 0.95) throw new Error('压缩 thresholdRatio 必须介于 0.2 和 0.95')
    if (!Array.isArray(input.plugins) || !input.plugins.length || input.plugins.some(p => !p || typeof p !== 'object' || typeof p.id !== 'string' || !p.id)) throw new Error('preset plugins 必须是带 id 的非空行数组')
    const definition = { id, kind: input.kind, thresholdRatio: input.thresholdRatio, name: String(input.name || id).slice(0, 120), description: String(input.description || '').slice(0, 500), plugins: structuredClone(input.plugins), at: now() }
    return this.store.update(data => {
      data.presets ??= {}
      // The CURRENTLY PREPARED pointer is separate from the immutable definitions: re-preparing
      // an older threshold must re-point selection even though definePreset keeps the original
      // definition (and its creation time) untouched.
      data.selection ??= {}
      const existing = data.presets[id]
      if (existing) {
        // Snapshots are immutable: identical content is an idempotent no-op; any change must mint
        // a new versioned id so bindings that restored the old definition keep its exact content.
        const shape = value => JSON.stringify({ kind: value.kind, thresholdRatio: value.thresholdRatio, name: value.name, description: value.description, plugins: value.plugins })
        if (shape(existing) !== shape(definition)) throw new Error(`preset ${id} 已存在且内容不同；快照不可变，请使用新的版本 id`)
        data.selection[input.kind] = existing.id
        return existing
      }
      data.presets[id] = definition
      data.selection[input.kind] = id
      return definition
    })
  }
  preset(id) { return this.store.read().presets?.[id] || null }
  diff(id, index, path) { const task = this.get(id), revision = task.pr?.revisions.find(r => r.index === Number(index)); if (!revision) throw new Error('PR 版本不存在'); return fileDiff(this.repo, revision.base, revision.head, path) }
  view(id) { return this.get(id) }
}
