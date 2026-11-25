import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { Taskflow, currentRevision } from './taskflow.js'
import { git, repository } from './git.js'
import { normalizeSettings, routeFor } from './role-settings.js'

const marker = operationId => `[taskflow:op:${operationId}]`
const lockRetry = async attempt => {
  try { return await attempt() } catch (error) {
    if (!/taskflow-write\.lock/.test(String(error?.message))) throw error
    await new Promise(resolve => setTimeout(resolve, 120))
    return attempt()
  }
}

export class TaskflowRuntime {
  constructor({ subagents, settings, preparePreset, ensureRegistered, validateRoute }) { this.subagents = subagents; this.settings = settings; this.preparePreset = preparePreset; this.ensureRegistered = ensureRegistered; this.validateRoute = validateRoute }
  workspace(flow, task, role) {
    if (task.worktree && role === 'implement') {
      if (!existsSync(task.worktree)) throw new Error('原实施工作区丢失，请恢复后续接')
      return task.worktree
    }
    const root = flow.store.read().repo
    const directory = join(root, '.taskflow', 'worktrees', `task-${task.id}-${role}`)
    const info = repository(root), exclude = join(info.common, 'info', 'exclude')
    mkdirSync(join(info.common, 'info'), { recursive: true }); appendFileSync(exclude, '\n/.taskflow/\n')
    mkdirSync(join(root, '.taskflow', 'worktrees'), { recursive: true })
    if (!existsSync(directory)) {
      if (role === 'implement') git(root, ['worktree', 'add', '-b', `taskflow/task-${task.id}`, directory, 'HEAD'])
      else git(root, ['worktree', 'add', '--detach', directory, task.pr?.revisions.at(-1)?.head || 'HEAD'])
    }
    return directory
  }

  /**
   * Execute-time authorization for task actions. The caller identity is the exact agent session
   * id recorded in the task binding — never a caller-supplied reviewer id or preset name.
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

  /** Reviewer verdict with the reviewerId derived from the binding; callers cannot self-assign. */
  async review(callerSessionId, input) {
    const flow = new Taskflow(input.repo), task = flow.get(input.taskId)
    const auth = this.authorize(task, 'review', callerSessionId)
    const revision = currentRevision(task)
    return flow.review(task.id, { revision: revision.index, head: revision.head, reviewerId: auth.reviewerId, verdict: input.verdict, findings: input.findings, summary: input.summary })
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

  /** Persist child completion/failure as activity; a settled child never implies approval or done. */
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

  /** Resolve an uncertain intent against evidence; null means still unproven. */
  async reconcileUncertain(flow, task, input, parent, signal) {
    const operation = task.operations[input.operationId]
    if (!operation || operation.state !== 'uncertain') return null
    const binding = task.bindings[input.role]
    if (operation.phase === 'start') {
      const root = parent?.session?.id || parent?.id
      const entries = await this.subagents.listDescendants?.(root, signal)
      if (Array.isArray(entries) && entries.some(e => e.id === operation.childId)) {
        const result = { kind: 'activation', name: binding?.name || operation.childId, childId: operation.childId, reused: Boolean(binding), messageId: null, cwd: binding?.cwd || null }
        flow.mutate(task.id, record => { record.operations[input.operationId].state = 'accepted'; record.operations[input.operationId].result = result })
        return result
      }
      return null
    }
    const history = await this.subagents.readChildHistory?.(parent, operation.childId, { signal, limit: 50 })
    if (Array.isArray(history) && history.some(block => JSON.stringify(block).includes(marker(input.operationId)))) {
      const result = { kind: 'continuation', childId: operation.childId, messageId: null, reconciled: true }
      flow.mutate(task.id, record => { record.operations[input.operationId].state = 'accepted'; record.operations[input.operationId].result = result })
      return result
    }
    return null
  }

  async dispatch(input, parent, signal) {
    signal?.throwIfAborted()
    const flow = new Taskflow(input.repo), task = flow.get(input.taskId)
    if (!parent || (parent.session?.id || parent.id) !== task.ownerSessionId) throw new Error('只有任务绑定的主会话可以派发')
    if (task.paused || task.closed) throw new Error('任务已暂停或关闭')
    if (task.dependsOn.some(id => !['done', 'closed'].includes(flow.get(id).status))) throw new Error('依赖任务尚未完成')
    if (!/^[a-zA-Z0-9_-]{1,96}$/.test(input.operationId || '')) throw new Error('需要稳定 operationId（1–96 个字母数字或 _-）')
    if (typeof input.prompt !== 'string' || !input.prompt.trim()) throw new Error('派发需要完整任务说明')
    const operation = task.operations[input.operationId]
    if (operation) {
      if (operation.role !== input.role || operation.prompt !== input.prompt) throw new Error('operationId 已用于不同请求')
      if (operation.state === 'accepted') return { ...operation.result, duplicate: true }
      const recovered = await this.reconcileUncertain(flow, task, input, parent, signal)
      if (recovered) return { ...recovered, reconciled: true }
      throw new Error(operation.phase === 'start'
        ? `派发 ${input.operationId} 结果未确认 uncertain：子会话目录中未发现预留身份 ${operation.childId}。意图保留、禁止盲重派；请人工核对该 childId 是否实际运行后再显式处理`
        : `续接 ${input.operationId} 结果未确认 uncertain：sendMessage 无回执且适配器无法提供会话历史证据。意图保留、禁止盲重派；请人工核对子会话 ${operation.childId} 的收件箱后再显式处理`)
    }
    if (Object.values(task.operations).some(o => o.role === input.role && o.state !== 'accepted')) throw new Error('该角色存在未确认 uncertain 派发，请先核对')
    const settings = normalizeSettings(this.settings()), revision = task.pr?.revisions.at(-1)
    const snapshot = input.role.startsWith('review-') ? revision?.reviewers.find(r => `review-${r.id}` === input.role) : null
    if (input.role.startsWith('review-') && !snapshot) throw new Error('本轮未分配该审核者')
    const route = task.bindings[input.role]?.route || snapshot || routeFor(settings, input.role)
    await this.validateRoute?.(route, signal)
    const existing = task.bindings[input.role]
    const cwd = existing?.cwd || input.cwd || this.workspace(flow, task, input.role)
    if (repository(cwd).common !== flow.store.common) throw new Error('角色工作区不属于任务仓库')
    // An existing child resumes under its recorded snapshot; restore the preset generation first.
    if (existing?.preset) await this.ensureRegistered?.(existing.preset, input.repo)
    const preset = existing?.preset || (this.preparePreset ? await this.preparePreset(input.role, route, input.repo) : input.role.startsWith('review-') ? 'taskflow-review' : `taskflow-${input.role}`)
    // Persist the child identity and the operation intent before any side effect; a lost receipt
    // cannot become a second writer, and the intent stays diagnosable when the outcome is unclear.
    const binding = existing || { childId: randomUUID(), name: `tf-${task.id}-${input.role}-${randomUUID().slice(0, 6)}`.slice(0, 32), cwd, route: structuredClone(route), preset, created: new Date().toISOString() }
    const phase = existing ? 'continuation' : 'start'
    flow.mutate(task.id, record => {
      if (record.bindings[input.role] && record.bindings[input.role].childId !== binding.childId) throw new Error('角色绑定已被其他操作改变')
      if (record.operations[input.operationId]) throw new Error('派发已在进行')
      if (Object.values(record.operations).some(o => o.role === input.role && o.state !== 'accepted')) throw new Error('角色已有待确认派发')
      record.bindings[input.role] = binding
      if (input.role === 'implement') record.worktree = cwd
      record.operations[input.operationId] = { role: input.role, prompt: input.prompt, state: 'pending', phase, childId: binding.childId, at: new Date().toISOString() }
    })
    const prompt = [{ type: 'text', text: `${input.prompt}\n\n${marker(input.operationId)}` }]
    try {
      let messageId
      if (existing) messageId = await this.subagents.sendMessage(parent, binding.childId, prompt, { signal })
      else {
        const activation = await this.subagents.startActivation({ provider: 'spawn', childId: binding.childId, name: binding.name, label: `任务 ${task.id} · ${input.role}`, cwd, prompt, parent, agentPreset: preset,
          agentOptions: { provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) }, signal, delivery: 'parent' })
        if (activation.childId !== binding.childId) throw new Error('子会话未使用预留身份')
        messageId = activation.messageId
        // The activation result settles later: persist its completion/failure as activity.
        this.trackChild(input.repo, task.id, input.operationId, binding.childId, activation.result)
      }
      const result = { kind: 'activation', name: binding.name, childId: binding.childId, reused: Boolean(existing), messageId: messageId || null, cwd, provider: route.provider, model: route.model, preset }
      flow.mutate(task.id, record => { record.operations[input.operationId].state = 'accepted'; record.operations[input.operationId].result = result })
      return result
    } catch (error) {
      flow.mutate(task.id, record => { record.operations[input.operationId].state = 'uncertain'; record.operations[input.operationId].error = String(error.message || error) })
      throw error
    }
  }
}
