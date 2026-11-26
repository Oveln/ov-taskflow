import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, appendFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { Taskflow, currentRevision } from './taskflow.js'
import { git, repository } from './git.js'
import { normalizeSettings, routeFor } from './role-settings.js'

const marker = operationId => `[taskflow:op:${operationId}]`
/** Fixed bound: the returned backlog lists at most this many processed entries; the rest is only counted. */
const MAX_FEEDBACK_BACKLOG = 100
/** Tool-output shape helper: declared string/object fields must never receive null. */
export function activationResult(fields) {
  return Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== null && value !== undefined))
}
const canonicalPath = value => {
  try { return realpathSync(value).replace(/[\\/]+/g, '\\').toLowerCase() } catch { return resolve(value).replace(/[\\/]+/g, '\\').toLowerCase() }
}
const lockRetry = async attempt => {
  try { return await attempt() } catch (error) {
    if (!/taskflow-write\.lock/.test(String(error?.message))) throw error
    await new Promise(resolve => setTimeout(resolve, 120))
    return attempt()
  }
}

export class TaskflowRuntime {
  /**
   * `readChildHistory(childId, { marker, signal, limit })` is injected by the Host half and must
   * verify REAL accepted inbox events (user/message) carrying the exact operation marker via the
   * public sessionQuery contract — searchEvents for bounded hits, readEvent for the precise event.
   */
  constructor({ subagents, settings, preparePreset, ensureRegistered, validateRoute, readChildHistory }) {
    this.subagents = subagents; this.settings = settings; this.preparePreset = preparePreset
    this.ensureRegistered = ensureRegistered; this.validateRoute = validateRoute; this.readChildHistory = readChildHistory
    this.active = new Set()   // operationIds with an in-flight dispatch in this process
    this.children = new Map() // childId -> {repo, taskId, role, operationId} for lifecycle settlement
    this.settledRuns = new Map() // childId -> Set<runId> already recorded as child_end
  }

  workspaceDirectory(root, task, role, snapshot = {}) {
    return role.startsWith('review-')
      ? join(root, '.taskflow', 'worktrees', `task-${task.id}-review-${role.slice('review-'.length)}-r${snapshot.revision ?? currentRevision(task)?.index ?? 0}`)
      : join(root, '.taskflow', 'worktrees', `task-${task.id}-${role}`)
  }

  /** Create or verify the role workspace. Review worktrees bind the exact revision head (detached, clean). */
  workspace(flow, task, role, snapshot = {}) {
    if (role === 'implement' && task.worktree) {
      if (!existsSync(task.worktree)) throw new Error('原实施工作区丢失，请恢复后续接')
      const branch = git(task.worktree, ['branch', '--show-current']).trim()
      if (branch && branch !== `taskflow/task-${task.id}` && this.managedWorktree(task.worktree, flow)) throw new Error(`实施工作区分支 ${branch} 与任务 ${task.id} 不符；请人工核对`)
      return task.worktree
    }
    const root = flow.store.read().repo
    const directory = this.workspaceDirectory(root, task, role, snapshot)
    const info = repository(root), exclude = join(info.common, 'info', 'exclude')
    mkdirSync(join(info.common, 'info'), { recursive: true }); appendFileSync(exclude, '\n/.taskflow/\n')
    mkdirSync(join(root, '.taskflow', 'worktrees'), { recursive: true })
    if (!existsSync(directory)) {
      if (role === 'implement') git(root, ['worktree', 'add', '-b', `taskflow/task-${task.id}`, directory, 'HEAD'])
      else {
        // design starts detached from the project's current HEAD before any publish; only review
        // requires the published revision snapshot.
        const head = snapshot.head || currentRevision(task)?.head || 'HEAD'
        git(root, ['-c', 'core.autocrlf=false', 'worktree', 'add', '--detach', directory, head])
      }
    } else if (role.startsWith('review-')) {
      const headNow = git(directory, ['rev-parse', 'HEAD']).trim()
      const expected = snapshot.head || currentRevision(task)?.head
      if (headNow !== expected) throw new Error(`审核工作区 HEAD ${headNow.slice(0, 12)} 与派发快照 ${String(expected).slice(0, 12)} 不一致`)
      if (git(directory, ['status', '--porcelain']).trim() !== '') throw new Error('审核工作区存在未提交改动；请人工核对后再派发')
    }
    return directory
  }

  managedWorktree(directory, flow) {
    const root = flow.store.read().repo
    return canonicalPath(directory).startsWith(canonicalPath(join(root, '.taskflow', 'worktrees')))
  }

  /**
   * Execute-time authorization. Caller identity is the exact agent session id recorded in the
   * task binding — never a caller-supplied reviewer id, action name or preset string.
   */
  authorize(task, action, agentSessionId) {
    if (!agentSessionId || typeof agentSessionId !== 'string') throw new Error('需要精确的调用者 Session 身份')
    const entry = Object.entries(task.bindings).find(([, b]) => b.childId === agentSessionId)
    if (action === 'query') {
      if (!entry && agentSessionId !== task.ownerSessionId) throw new Error('调用者既不是任务主会话也不是绑定的角色会话')
      return { role: entry ? entry[0] : 'lead' }
    }
    if (action === 'review') {
      if (!entry || !entry[0].startsWith('review-')) throw new Error('只有本任务绑定的审核者会话可以提交审核结论')
      const reviewer = currentRevision(task)?.reviewers.find(r => `review-${r.id}` === entry[0])
      if (!reviewer) throw new Error('本轮审核名单未包含该绑定审核者')
      return { role: entry[0], reviewerId: reviewer.id }
    }
    if (action === 'complete' || action === 'report') {
      if (!entry || entry[0] !== 'implement') throw new Error('只有本任务绑定的实施者会话可以提交完成/进度报告')
      return { role: 'implement' }
    }
    if (agentSessionId !== task.ownerSessionId) throw new Error('只有任务主会话可以执行该操作')
    return { role: 'lead' }
  }

  /** Reviewer verdict bound to the DISPATCHED revision snapshot; late results are refused. */
  async review(callerSessionId, input) {
    const flow = new Taskflow(input.repo), task = flow.get(input.taskId)
    const auth = this.authorize(task, 'review', callerSessionId)
    const binding = task.bindings[auth.role]
    const snapshot = binding?.review
    if (!snapshot || typeof snapshot.revision !== 'number') throw new Error('绑定缺少审核版本快照；请重新派发该审核者')
    return flow.review(task.id, { revision: snapshot.revision, head: snapshot.head, reviewerId: auth.reviewerId, verdict: input.verdict, findings: input.findings, summary: input.summary })
  }

  /** Finding replies are whitelisted: bound implementer may fix; the ORIGINAL bound reviewer may verify/dismiss. */
  async finding(callerSessionId, input) {
    const flow = new Taskflow(input.repo), task = flow.get(input.taskId)
    const revision = currentRevision(task)
    const finding = revision?.findings.find(f => f.id === input.findingId)
    if (!finding) throw new Error('问题不存在')
    const entry = Object.entries(task.bindings).find(([, b]) => b.childId === callerSessionId)
    if (input.action === 'fixed') {
      if (!entry || entry[0] !== 'implement') throw new Error('只有本任务绑定的实施者会话可以提交修复回复')
      return flow.finding(task.id, { revision: revision.index, findingId: input.findingId, action: 'fixed', body: input.body })
    }
    if (input.action === 'verified' || input.action === 'dismissed') {
      if (!entry || !entry[0].startsWith('review-')) throw new Error('只有原绑定审核者会话可以复核或驳回')
      if (`review-${finding.reviewerId}` !== entry[0]) throw new Error('仅原审核者本人可以复核该问题')
      if (entry[1].review?.revision !== revision.index) throw new Error('该审核会话绑定的是旧版本，不能复核当前版本问题')
      return flow.finding(task.id, { revision: revision.index, findingId: input.findingId, action: input.action, body: input.body, reviewerId: finding.reviewerId })
    }
    throw new Error(`无效的 finding 动作: ${input.action}`)
  }

  /** Structured creation: owner derives from the exact caller session; caller-supplied owner is ignored. */
  createTask(callerSessionId, input) {
    if (!callerSessionId || typeof callerSessionId !== 'string') throw new Error('需要真实调用者会话身份')
    const { ownerSessionId: ignored, ...rest } = input || {}
    void ignored
    return new Taskflow(input.repo).create({ ...rest, ownerSessionId: callerSessionId })
  }

  /** Controlled publish: the review roster comes from the effective enabled config, not caller input. */
  async publishTask(callerSessionId, input) {
    const flow = new Taskflow(input.repo)
    this.authorize(flow.get(input.taskId), 'publish', callerSessionId)
    const roster = normalizeSettings(this.settings()).reviewers.filter(r => r.enabled)
    let reviewers
    if (input.reviewers === undefined || input.reviewers === null) {
      // Freeze the FULL effective route (provider/model/effort/threshold/focus) so later global
      // edits can neither change nor block this round.
      reviewers = roster.map(r => ({ id: r.id, name: r.name, focus: r.focus || '', enabled: true, provider: r.provider, model: r.model, reasoningEffort: r.reasoningEffort || '', thresholdRatio: r.thresholdRatio }))
    } else {
      if (!Array.isArray(input.reviewers) || input.reviewers.length === 0) throw new Error('显式审核名单必须是非空数组')
      reviewers = input.reviewers.map(entry => {
        const id = typeof entry === 'string' ? entry : entry?.id
        const match = roster.find(r => r.id === id)
        if (!match) throw new Error(`审核者 ${id} 不在当前启用的配置名单中；请调整 Settings 或改用已启用审核者`)
        return { id: match.id, name: match.name, focus: match.focus || '', enabled: true, provider: match.provider, model: match.model, reasoningEffort: match.reasoningEffort || '', thresholdRatio: match.thresholdRatio }
      })
      if (new Set(reviewers.map(r => r.id)).size !== reviewers.length) throw new Error('审核名单重复')
    }
    const { reviewers: _caller, ...rest } = input
    return flow.publish(input.taskId, { ...rest, reviewers })
  }

  /** Bound implementer completion note: activity only — acceptance never implies task success. */
  async complete(callerSessionId, input) {
    const flow = new Taskflow(input.repo), task = flow.get(input.taskId)
    const auth = this.authorize(task, 'complete', callerSessionId)
    return flow.mutate(task.id, record => { record.timeline.push({ id: record.timeline.length + 1, at: new Date().toISOString(), kind: 'implement_complete', body: String(input.summary || '').slice(0, 4000), role: auth.role, childId: callerSessionId }) })
  }

  /** Bound implementer progress report: activity only. */
  async report(callerSessionId, input) {
    const flow = new Taskflow(input.repo), task = flow.get(input.taskId)
    const auth = this.authorize(task, 'report', callerSessionId)
    return flow.mutate(task.id, record => { record.timeline.push({ id: record.timeline.length + 1, at: new Date().toISOString(), kind: 'role_report', body: String(input.text || '').slice(0, 4000), role: auth.role, childId: callerSessionId }) })
  }

  /**
   * User feedback: preserve the ORIGINAL text/source/acceptance in the ledger (idempotent by
   * source messageId), then hand off to the ORIGINAL implement child. Every feedback event is the
   * frozen source of its own handoff request (version, verbatim body, source, acceptance
   * snapshot): a retry of source message X resumes X's OWN operation — never the newest event's
   * request. Undelivered backlog (saved before the implement binding existed) is processed in
   * ledger order, each with its own deterministic operationId. Without an implement binding the
   * feedback stays explicitly pending — never "delivered".
   */
  async deliverFeedback(parent, input) {
    const session = parent?.session?.id || parent?.id
    const flow = new Taskflow(input.repo), task = flow.get(input.taskId)
    this.authorize(task, 'feedback', session)
    await flow.feedback(input.taskId, { text: input.text, acceptance: input.acceptance, source: input.source })
    const updated = flow.get(input.taskId)
    const events = updated.timeline.filter(e => e.kind === 'feedback' && e.feedbackVersion)
    const messageId = input.source?.messageId
    // The ledger event THIS call is about: the message's own event on a retry, else the one
    // just appended (which is also the newest).
    const target = (messageId ? events.find(e => e.source?.messageId === messageId) : null) || events.at(-1)
    if (!target) throw new Error('反馈事件缺失')
    const operationIdOf = event => `fb-${updated.id}-${event.feedbackVersion}`
    const binding = updated.bindings.implement
    if (!binding?.childId) {
      return { delivered: false, reason: '任务尚未绑定实施会话；反馈已保留，待实施派发后转交', feedbackVersion: target.feedbackVersion, operationId: operationIdOf(target) }
    }
    // The handoff prompt is deterministic from the FROZEN EVENT (stored raw text + stored source
    // + stored acceptance snapshot), so a retry of the same source messageId reproduces the exact
    // same operation request. Legacy events without a snapshot fall back to the current list at
    // first delivery; afterwards the stored operation prompt is the single source of truth.
    const promptFor = (event, operationId) => {
      const source = event.source || {}
      const acceptance = Array.isArray(event.acceptance) ? event.acceptance : (updated.acceptance || [])
      return `用户反馈（保留原文）\n来源主会话：${source.sessionId || '未知'}${source.messageId ? `（消息 ${source.messageId}）` : ''}\n\n${event.body}\n\n${acceptance.length ? `当前验收：\n${acceptance.map(a => `- ${a}`).join('\n')}\n` : ''}请在当前会话按反馈继续修复；不要新建会话。\n\n${marker(operationId)}`
    }
    // Two-pass delivery. First pass evidence-gates every operation-backed intent IN LEDGER ORDER
    // (accepted → idempotent duplicate; uncertain/pending → evidence recovery; no proof → the call
    // stops there and no new operation is ever created). Only after that pass fully succeeded may
    // the second pass dispatch the unsent backlog in ledger order. The top-level outcome stays
    // bound to THIS call's source event; the bounded backlog is diagnostics only.
    const processed = []
    let targetOutcome = null
    const record = (event, operationId, outcome, state) => {
      processed.push({ feedbackVersion: event.feedbackVersion, operationId, state })
      if (event === target) targetOutcome = { feedbackVersion: event.feedbackVersion, operationId, dispatch: outcome, duplicate: Boolean(outcome.duplicate), reconciled: Boolean(outcome.reconciled) }
    }
    for (const event of events) {
      const operationId = operationIdOf(event)
      const stored = updated.operations[operationId]
      if (!stored) continue
      // Preserve the stored prompt: the frozen request of the existing intent, never a rebuilt one.
      const outcome = await this.dispatch({ repo: input.repo, taskId: input.taskId, role: 'implement', operationId, prompt: stored.prompt, cwd: binding.cwd }, parent, input.signal)
      record(event, operationId, outcome, outcome.duplicate ? 'duplicate' : outcome.reconciled ? 'reconciled' : 'accepted')
    }
    const settled = flow.get(input.taskId)
    for (const event of events) {
      const operationId = operationIdOf(event)
      if (settled.operations[operationId]) continue
      const outcome = await this.dispatch({ repo: input.repo, taskId: input.taskId, role: 'implement', operationId, prompt: promptFor(event, operationId), cwd: binding.cwd }, parent, input.signal)
      record(event, operationId, outcome, 'sent')
    }
    if (!targetOutcome) throw new Error('反馈目标事件未被处理')
    return {
      delivered: true, ...targetOutcome,
      backlog: processed.slice(0, MAX_FEEDBACK_BACKLOG),
      omittedCount: Math.max(0, processed.length - MAX_FEEDBACK_BACKLOG),
    }
  }

  /** Persist child completion/failure (fresh start result promise) as activity; never implies approval. */
  trackChild(repo, taskId, operationId, childId, result) {
    if (!result || typeof result.then !== 'function') return
    const record = outcome => lockRetry(() => new Taskflow(repo).mutate(taskId, task => {
      task.timeline.push({ id: task.timeline.length + 1, at: new Date().toISOString(), kind: 'child_result', body: `子会话结束 ${operationId}`, operationId, childId, ...outcome })
    }))
    result.then(
      value => record({ outcome: value?.stopReason === 'completed' ? 'completed' : `stopped:${value?.stopReason || 'unknown'}`, stopReason: value?.stopReason || null }).catch(() => {}),
      error => record({ outcome: 'failed', error: String(error?.message || error).slice(0, 2000) }).catch(() => {}),
    )
  }

  /**
   * subagent/end lifecycle (info.id is the child session id; the Host half subscribes on the same
   * scoped context that provides `subagents` — real Cordis routing delivers scoped events to
   * unscoped top-level listeners). Deduplicates by runId: one residency epoch settles once.
   * Unknown children are ignored; restoreChildren rebuilds the map after restarts.
   */
  async handleChildEnd(info) {
    try {
      const childId = info?.id
      if (typeof childId !== 'string' || typeof info?.runId !== 'string') return
      const entry = this.children.get(childId)
      if (!entry) return
      const seen = this.settledRuns.get(childId) ?? new Set()
      if (seen.has(info.runId)) return
      seen.add(info.runId)
      this.settledRuns.set(childId, seen)
      await lockRetry(() => new Taskflow(entry.repo).mutate(entry.taskId, task => {
        // Ledger-wide runId dedup: one residency epoch settles once no matter which instance saw it.
        if (task.timeline.some(e => e.kind === 'child_end' && e.runId === info.runId)) return
        task.timeline.push({ id: task.timeline.length + 1, at: new Date().toISOString(), kind: 'child_end', body: `子会话结束 ${entry.operationId || entry.role}`, childId, role: entry.role, operationId: entry.operationId || null, runId: info.runId || null, stopReason: info.stopReason || null })
      }))
    } catch { /* lifecycle activity is best-effort; the ledger intent stays diagnosable */ }
  }

  /** Rebuild childId→task tracking from the ledger so lifecycle events settle after any restart or restore. */
  restoreChildren(repo) {
    const flow = new Taskflow(repo)
    for (const task of flow.list()) {
      for (const [role, binding] of Object.entries(task.bindings || {})) {
        if (!binding?.childId) continue
        const operation = Object.entries(task.operations || {}).find(([, o]) => o.role === role && o.childId === binding.childId)
        this.children.set(binding.childId, { repo, taskId: task.id, role, operationId: operation?.[0] || null })
      }
    }
  }

  /** Evidence check for uncertain or crash-leftover pending intents. Null means still unproven. */
  async reconcileUncertain(flow, task, input, parent, signal) {
    const operation = task.operations[input.operationId]
    if (!operation || (operation.state !== 'uncertain' && operation.state !== 'pending')) return null
    const binding = task.bindings[input.role]
    if (operation.phase === 'start') {
      const root = parent?.session?.id || parent?.id
      const entries = await this.subagents.listDescendants?.(root, signal)
      if (Array.isArray(entries) && entries.some(e => e.id === operation.childId)) {
        const result = activationResult({ kind: 'activation', name: binding?.name || operation.childId, childId: operation.childId, reused: Boolean(binding), cwd: binding?.cwd || undefined })
        this.children.set(operation.childId, { repo: input.repo, taskId: task.id, role: input.role, operationId: input.operationId })
        flow.mutate(task.id, record => { record.operations[input.operationId].state = 'accepted'; record.operations[input.operationId].result = result })
        return result
      }
      return null
    }
    // Continuation: only a REAL accepted inbox splice (agent/inbox/spliced inserted relay message)
    // with the exact marker proves delivery; injected context and snippets do not count.
    let evidence = null
    try { evidence = await this.readChildHistory?.(operation.childId, { marker: marker(input.operationId), signal, limit: 10 }) } catch { evidence = null }
    if (Array.isArray(evidence) && evidence.some(e => e.type === 'agent/inbox/spliced' && typeof e.text === 'string' && e.text.includes(marker(input.operationId)))) {
      const result = activationResult({ kind: 'continuation', childId: operation.childId, reconciled: true })
      // Register the child BEFORE persisting/returning, exactly like start recovery: a restarted
      // Host half that recovers the continuation must settle the next child end immediately,
      // without waiting for another dispatch or a manual restore.
      this.children.set(operation.childId, { repo: input.repo, taskId: task.id, role: input.role, operationId: input.operationId })
      flow.mutate(task.id, record => { record.operations[input.operationId].state = 'accepted'; record.operations[input.operationId].result = result })
      return result
    }
    return null
  }

  async dispatch(input, parent, signal) {
    signal?.throwIfAborted()
    const flow = new Taskflow(input.repo), task = flow.get(input.taskId)
    const ownerSession = parent?.session?.id || parent?.id
    if (!parent || ownerSession !== task.ownerSessionId) throw new Error('只有任务绑定的主会话可以派发')
    if (task.paused || task.closed) throw new Error('任务已暂停或关闭')
    if (task.dependsOn.some(id => !['done', 'closed'].includes(flow.get(id).status))) throw new Error('依赖任务尚未完成')
    if (!/^[a-zA-Z0-9_-]{1,96}$/.test(input.operationId || '')) throw new Error('需要稳定 operationId（1–96 个字母数字或 _-）')
    if (typeof input.prompt !== 'string' || !input.prompt.trim()) throw new Error('派发需要完整任务说明')
    const reviewerId = typeof input.role === 'string' && input.role.startsWith('review-') ? input.role.slice('review-'.length) : null
    const operation = task.operations[input.operationId]
    if (operation) {
      if (operation.role !== input.role || operation.prompt !== input.prompt) throw new Error('operationId 已用于不同请求')
      if (operation.state === 'accepted') {
        // Idempotent retry: the accepted child stays tracked for lifecycle settlement, and the
        // persisted DTO is re-normalized — a snapshot persisted by an older version may legally
        // hold null in declared-string fields (e.g. messageId), which the tool output schema
        // rejects. Normalizing here never resets the intent or re-dispatches the child.
        this.children.set(operation.childId, { repo: input.repo, taskId: task.id, role: input.role, operationId: input.operationId })
        return { ...activationResult(operation.result), duplicate: true }
      }
      if (operation.state === 'pending' && this.active.has(input.operationId)) throw new Error('同一 operationId 正在本进程派发中，请等待当前调用完成')
      const recovered = await this.reconcileUncertain(flow, task, input, parent, signal)
      if (recovered) return { ...recovered, reconciled: true }
      throw new Error(operation.phase === 'start'
        ? `派发 ${input.operationId} 结果未确认 ${operation.state}：子会话目录中未发现预留身份 ${operation.childId}。意图保留、禁止盲重派；请人工核对该 childId 是否实际运行后再显式处理`
        : `续接 ${input.operationId} 结果未确认 ${operation.state}：未在子会话 ${operation.childId} 的持久化收件事件（agent/inbox/spliced）中验证到本操作的回执。意图保留、禁止盲重派；请人工核对子会话收件箱后再显式处理`)
    }
    const blocker = Object.entries(task.operations).find(([, o]) => o.role === input.role && o.state !== 'accepted')
    if (blocker) throw new Error(`该角色存在未确认 ${blocker[1].state} 派发 ${blocker[0]}（${blocker[1].phase || '未知'}，child ${blocker[1].childId}），请先按该 operationId 核对`)
    const effective = normalizeSettings(this.settings())
    const revision = currentRevision(task)
    if (reviewerId) {
      if (!revision) throw new Error('请先发布固定提交再派发审核')
      if (!revision.reviewers.some(r => r.id === reviewerId)) throw new Error('本轮未分配该审核者')
    }
    const existing = task.bindings[input.role]
    // A published newer revision starts a NEW review era: fresh child + fresh worktree for that
    // exact head; the old binding (and its in-flight snapshot) is recorded and left untouched.
    const rebindReview = reviewerId !== null && existing?.review && revision && existing.review.revision !== revision.index
    // Review rounds run on the route FROZEN at publish time; only bindings and unpublished legacy
    // revisions fall back to the current config. The era decision comes FIRST: an existing old-era
    // binding must not shadow the route the new revision froze.
    const rosterEntry = reviewerId ? revision?.reviewers.find(r => r.id === reviewerId) : null
    const snapshotRoute = rosterEntry && rosterEntry.provider && rosterEntry.model
      ? { provider: rosterEntry.provider, model: rosterEntry.model, reasoningEffort: rosterEntry.reasoningEffort || '', thresholdRatio: rosterEntry.thresholdRatio }
      : null
    const route = rebindReview
      ? (snapshotRoute || routeFor(effective, input.role))
      : existing?.route || snapshotRoute || routeFor(effective, input.role)
    await this.validateRoute?.(route, signal)
    const snapshot = reviewerId !== null ? { revision: revision.index, head: revision.head } : null
    this.active.add(input.operationId)
    try {
      const cwd = existing && !rebindReview
        ? this.verifyWorkspace(flow, task, input.role, existing)
        : (!reviewerId && input.cwd ? input.cwd : this.workspace(flow, task, input.role, snapshot || {}))
      if (repository(cwd).common !== flow.store.common) throw new Error('角色工作区不属于任务仓库')
      // An existing child resumes under its recorded snapshot; restore the preset generation first.
      if (existing?.preset) await this.ensureRegistered?.(existing.preset, input.repo)
      const preset = existing && !rebindReview ? existing.preset : (this.preparePreset ? await this.preparePreset(input.role, route, input.repo) : input.role.startsWith('review-') ? 'taskflow-review' : `taskflow-${input.role}`)
      const binding = existing && !rebindReview ? existing : {
        childId: randomUUID(),
        name: `tf-${task.id}-${input.role}-${randomUUID().slice(0, 6)}`.slice(0, 32),
        cwd, route: structuredClone(route), preset,
        ...(snapshot ? { review: snapshot } : {}),
        created: new Date().toISOString(),
      }
      const phase = existing && !rebindReview ? 'continuation' : 'start'
      const bindingChanged = !existing || rebindReview
      // Workspace ownership: the repo lock (store.update) serializes this check with other writers.
      const canonicalCwd = canonicalPath(cwd)
      const evidence = { role: input.role, operationId: input.operationId, childId: binding.childId, phase }
      flow.mutate(task.id, (record, data) => {
        const occupant = data.tasks.find(other => other.id !== record.id && Object.values(other.bindings || {}).some(b => b && canonicalPath(b.cwd) === canonicalCwd))
        if (occupant) throw new Error(`工作区 ${cwd} 已被任务 ${occupant.id}（${Object.keys(occupant.bindings || {}).join('/') || 'binding'}）占用；单工作区单实施者`)
        if (!rebindReview && record.bindings[input.role] && record.bindings[input.role].childId !== binding.childId) throw new Error('角色绑定已被其他操作改变')
        if (record.operations[input.operationId]) throw new Error('派发已在进行')
        const raceBlocker = Object.entries(record.operations).find(([, o]) => o.role === input.role && o.state !== 'accepted')
        if (raceBlocker) throw new Error(`角色已有待确认派发：${raceBlocker[1].state} ${raceBlocker[0]}（${raceBlocker[1].phase || '未知'}，child ${raceBlocker[1].childId}）`)
        if (rebindReview && record.bindings[input.role]) {
          record.timeline.push({ id: record.timeline.length + 1, at: new Date().toISOString(), kind: 'review_rebound', body: `审核轮切换 ${input.role} r${record.bindings[input.role].review?.revision}→r${snapshot.revision}`, role: input.role, oldChildId: record.bindings[input.role].childId, revision: snapshot.revision })
        }
        record.bindings[input.role] = binding
        if (input.role === 'implement') record.worktree = cwd
        record.operations[input.operationId] = { role: input.role, prompt: input.prompt, state: 'pending', phase: evidence.phase, childId: binding.childId, at: new Date().toISOString() }
        record.timeline.push({ id: record.timeline.length + 1, at: new Date().toISOString(), kind: 'dispatch', body: `派发 ${input.role} ${input.operationId}`, ...evidence })
      })
      this.children.set(binding.childId, { repo: input.repo, taskId: task.id, role: input.role, operationId: input.operationId })
      const prompt = [{ type: 'text', text: `${input.prompt}\n\n${marker(input.operationId)}` }]
      try {
        let messageId
        if (existing && !rebindReview) messageId = await this.subagents.sendMessage(parent, binding.childId, prompt, { signal })
        else {
          const activation = await this.subagents.startActivation({ provider: 'spawn', childId: binding.childId, name: binding.name, label: `任务 ${task.id} · ${input.role}`, cwd, prompt, parent, agentPreset: preset,
            agentOptions: { provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) }, signal, delivery: 'parent' })
          if (activation.childId !== binding.childId) throw new Error('子会话未使用预留身份')
          messageId = activation.messageId
          // Fresh-start settlement is tracked here; every run end also settles via handleChildEnd.
          this.trackChild(input.repo, task.id, input.operationId, binding.childId, activation.result)
        }
        const result = activationResult({ kind: 'activation', name: binding.name, childId: binding.childId, reused: Boolean(existing) && !rebindReview, messageId: messageId || undefined, cwd, provider: route.provider, model: route.model, preset, ...(snapshot ? { review: snapshot } : {}) })
        flow.mutate(task.id, record => { record.operations[input.operationId].state = 'accepted'; record.operations[input.operationId].result = result })
        return result
      } catch (error) {
        flow.mutate(task.id, record => { record.operations[input.operationId].state = 'uncertain'; record.operations[input.operationId].error = String(error.message || error) })
        throw error
      }
    } finally {
      this.active.delete(input.operationId)
    }
  }

  /** Verify an existing binding's workspace before continuation. */
  verifyWorkspace(flow, task, role, binding) {
    if (!binding?.cwd || !existsSync(binding.cwd)) return this.workspace(flow, task, role, binding?.review || {})
    if (role.startsWith('review-')) {
      const headNow = git(binding.cwd, ['rev-parse', 'HEAD']).trim()
      if (headNow !== binding.review?.head) throw new Error(`审核工作区 HEAD ${headNow.slice(0, 12)} 与绑定快照 ${String(binding.review?.head).slice(0, 12)} 不一致；请重新派发审核`)
      if (git(binding.cwd, ['status', '--porcelain']).trim() !== '') throw new Error('审核工作区存在未提交改动；请人工核对')
      return binding.cwd
    }
    if (role === 'implement' && binding.cwd && this.managedWorktree(binding.cwd, flow)) {
      const branch = git(binding.cwd, ['branch', '--show-current']).trim()
      if (branch !== `taskflow/task-${task.id}`) throw new Error(`实施工作区分支 ${branch} 与任务 ${task.id} 不符；请人工核对`)
    }
    return binding.cwd
  }
}
