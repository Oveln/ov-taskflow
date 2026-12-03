/**
 * ov-taskflow Host half — task tools, role delegation and the read-only query command.
 *
 * ## Authorization and output contract
 *
 * `taskflow` is the structured tool: main-session operations (dispatch/publish/feedback/pause/
 * resume/check/create/query) and bound-role results (review/finding/complete/report) run through
 * TaskflowRuntime, which authorizes by the exact calling agent session id at execute time. A bound
 * implementer can only reply `fixed` to findings; only the ORIGINAL bound reviewer can verify or
 * dismiss; the reviewer id is derived from the task binding, never accepted from the caller.
 * Every success value matches the declared output schema exactly (the real ToolExecutionPipeline
 * rejects undeclared properties with INVALID_TOOL_OUTPUT after side effects may have happened) —
 * all actions return one bounded DTO: { ok, action, detail, data? } where data is capped JSON text.
 *
 * ## Presets: idempotent snapshots, no duplicate registrations
 *
 * Role presets are generated from lib/compaction.js, persisted via Taskflow.definePreset (immutable
 * per id), and registered through the public agentPresets API. Registration is serialized per id:
 * readDocument first, register only when absent; a lost race with `Duplicate` is treated as
 * present. The lead snapshot is prepared on demand (taskflow action lead-preset, /taskflow restore)
 * and its EXACT id is trusted for coordinator authority — never a string prefix.
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { Remote, TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import { TaskflowRuntime } from './runtime.js'
import { Taskflow } from './taskflow.js'
import { runCheck } from './checks.js'
import { repository } from './git.js'
import { normalizeSettings, routeFor } from './role-settings.js'
import { roleKind, buildPresetDefinition } from './compaction.js'
import { queryList, queryTask, queryDiff, toResultText, parseQueryCommand } from './query.js'
import { registerTaskflowRemote } from './query-service.js'
import { createServiceAdapter, hasServiceLedger } from '../adapters/dsh/client.js'

/** Role keys, in the order the settings page shows them. */
export const ROLES = ['design', 'implement', 'review-a', 'review-b']

export { Config } from './config.js'

/** Fallback preset per compatibility role entry when no preset registry exists. */
const ROLE_FALLBACK_PRESETS = { design: 'taskflow-design', implement: 'taskflow-implement', 'review-a': 'taskflow-review', 'review-b': 'taskflow-review' }

/** Tool name each role is dispatched through; the skill text refers to these. */
const ROLE_TOOLS = { design: 'subagent_design', implement: 'subagent_implement', 'review-a': 'subagent_review_a', 'review-b': 'subagent_review_b' }

/** The bootstrap coordinator preset whose Agents may delegate. */
const COORDINATOR_PRESET = 'taskflow-lead'

const TASKFLOW_ACTIONS = 'service | create | dispatch | publish | feedback | finding | pause | resume | check | query | review | complete | report | lead-preset'

function cfgValue(config, key) {
  const value = config?.[key]
  return value && typeof value.get === 'function' ? value.get() : value
}

function taskflowSkillsDir() {
  try { return join(dirname(createRequire(import.meta.url).resolve('ov-taskflow/package.json')), 'skills') } catch { return undefined }
}

export const inject = ['tools', 'subagents', 'workspaceRegistry']

export async function apply(ctx, config) {
  const tools = ctx.get('tools')
  const subagents = ctx.get('subagents')
  const settings = () => normalizeSettings(config)
  // The Remote prepare endpoint reuses THIS apply's restoreRepo (declared below); the closure
  // only runs when a prepare call arrives, long after apply returned.
  registerTaskflowRemote(ctx, { Remote, TypertRemoteService, restoreRepo: repo => restoreRepo(repo) })

  const resolveRepo = async (agent, signal) => {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory !== undefined) {
      const cwd = await workingDirectory.ensure(agent, signal)
      try { return repository(cwd).root } catch { /* not a repository: fall through */ }
    }
    throw new Error('无法从调用会话解析项目仓库；请显式提供 repo 参数')
  }
  const guardLegacy = async repo => {
    if (await hasServiceLedger(repo)) throw new Error('项目已由 Taskflow 服务管理，请使用 service 动作或服务 MCP')
  }

  // Preset registration: serialized per id, idempotent (readDocument probe → register → Duplicate
  // from a lost race is treated as present). Trusted lead snapshot ids are exact, never prefixes.
  const trustedLead = new Set([COORDINATOR_PRESET])
  const registered = new Map()
  let chain = Promise.resolve()
  const ensurePreset = definition => {
    const agentPresets = ctx.get('agentPresets')
    if (agentPresets === undefined) return Promise.resolve(false)
    const run = async () => {
      // 'present' = already in the registry (readDocument hit or a lost race's Duplicate);
      // 'registered' = freshly registered here. restoreRepo turns this into alreadyReady.
      if (registered.has(definition.id)) return 'present'
      try {
        await agentPresets.readDocument(definition.id)
        registered.set(definition.id, null)
        // A definition already present in the (re)built registry REGAINS its authority: lead
        // snapshots keep coordinator trust across plugin rebuilds and Host restarts.
        if (definition.kind === 'lead') trustedLead.add(definition.id)
        return 'present'
      } catch { /* not present */ }
      try {
        const disposer = await agentPresets.register(definition)
        registered.set(definition.id, typeof disposer === 'function' ? disposer : null)
        if (definition.kind === 'lead') trustedLead.add(definition.id)
        return 'registered'
      } catch (error) {
        if (/duplicate/i.test(String(error?.message))) { registered.set(definition.id, null); if (definition.kind === 'lead') trustedLead.add(definition.id); return 'present' }
        throw error
      }
    }
    chain = chain.then(run, run)
    return chain
  }

  // A relay can be reconciled from the bound child's persisted inbox splice.
  const readChildHistory = async (childId, { marker: opMarker, parentId, signal } = {}) => {
      const sessionQuery = ctx.get('sessionQuery')
      if (sessionQuery === undefined || typeof sessionQuery.observeSession !== 'function') throw new Error('sessionQuery 服务不可用，无法核对收件证据')
      const lease = await sessionQuery.observeSession(childId, { ...(signal ? { signal } : {}), projectionMode: 'none' })
      try {
        const events = Array.isArray(lease.events) ? lease.events : []
        const hits = []
        let scanned = 0
        for (let i = events.length - 1; i >= 0 && scanned < 25 && hits.length < 5; i--) {
          const event = events[i]
          if (event?.type !== 'agent/inbox/spliced') continue
          scanned++
          for (const message of Array.isArray(event.data?.inserted) ? event.data.inserted : []) {
            const content = message?.message?.content ?? message?.content
            const source = message?.source ?? message?.message?.source
            if (source?.kind !== 'agent-message') continue
            if (parentId !== undefined && (source.form !== 'relay' || source.senderSessionId !== parentId)) continue
            if (JSON.stringify(content ?? '').includes(opMarker)) hits.push({ type: 'agent/inbox/spliced', seq: event.seq, messageId: message?.message?.id ?? message?.id ?? null, text: JSON.stringify(content ?? '') })
          }
        }
        return hits
      } finally {
        try { if (lease && typeof lease[Symbol.dispose] === 'function') lease[Symbol.dispose](); else if (lease && typeof lease.dispose === 'function') await lease.dispose() } catch { /* lease cleanup best-effort */ }
      }
  }
  const runtime = new TaskflowRuntime({
    subagents,
    settings,
    validateRoute: async (route, signal) => {
      const llm = ctx.get('llm')
      if (llm !== undefined) await llm.resolveCallConfig({ provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) }, signal)
    },
    preparePreset: async (role, route, repo) => {
      const kind = roleKind(role)
      const definition = buildPresetDefinition({ kind, thresholdRatio: route.thresholdRatio, ...(kind === 'lead' ? { skillsDir: taskflowSkillsDir() } : {}) })
      new Taskflow(repo).definePreset(definition)
      await ensurePreset(definition)
      return definition.id
    },
    ensureRegistered: async (presetId, repo) => {
      if (!presetId) return
      const definition = new Taskflow(repo).preset(presetId)
      if (!definition) return
      await ensurePreset(definition)
    },
    readChildHistory,
  })

  /**
   * Restore ONLY already-persisted state for one repo: stored preset definitions re-register
   * (idempotent: readDocument probe first), trusted-lead authority and child lifecycle mappings
   * recover. Never defines a preset, never writes the ledger, never dispatches. Shared by the
   * apply bootstrap, the /taskflow command, and remote.taskflow.prepare.
   */
  const restoreRepo = async repo => {
    if (await hasServiceLedger(repo)) return { ensured: [], leadPreset: COORDINATOR_PRESET, alreadyReady: true }
    const flow = new Taskflow(repo)
    const definitions = Object.values(flow.store.read().presets || {})
    // Per-definition settle (spec §4.1): one failed registration must not drop the ids that DID
    // register — the failure result carries the partial ensured. restoreChildren is independent
    // of preset registration and always runs.
    const settled = await Promise.allSettled(definitions.map(definition => ensurePreset(definition)))
    runtime.restoreChildren(repo)
    const ensured = []
    let error = null
    let allPresent = definitions.length > 0
    for (let index = 0; index < settled.length; index++) {
      const outcome = settled[index]
      if (outcome.status === 'fulfilled') {
        ensured.push(definitions[index].id)
        if (outcome.value !== 'present') allPresent = false
      } else {
        error ??= outcome.reason
        allPresent = false
      }
    }
    return {
      ensured,
      leadPreset: queryList(flow).leadPreset ?? null,
      alreadyReady: allPresent,
      ...(error === null ? {} : { error }),
    }
  }

  const prepareLeadPreset = async repo => {
    await guardLegacy(repo)
    const definition = buildPresetDefinition({ kind: 'lead', thresholdRatio: settings().lead.thresholdRatio, skillsDir: taskflowSkillsDir() })
    new Taskflow(repo).definePreset(definition)
    await ensurePreset(definition)
    return definition.id
  }

  const presetOf = agent => {
    const agentPresets = ctx.get('agentPresets')
    if (agentPresets === undefined || agent === undefined || agent.session === undefined) return undefined
    return agentPresets.presetForSession(agent.session)
  }
  const isCoordinator = context => trustedLead.has(presetOf(context?.agent))
  const rolePrompt = (context, marker = '') => [{ type: 'text', text: [
    'Use the taskflow tool with action service. Put the request JSON in its input field.',
    'First acknowledge this assignment with the following request:',
    JSON.stringify({ kind: 'command', envelope: { schemaVersion: 1, requestId: `dsh-ack:${context.assignmentId}`, expectedVersion: context.stamp,
      command: { kind: 'assignment.transition', action: 'ack' } } }),
    'Read current context with ' + JSON.stringify({ kind: 'query', query: { kind: 'context', taskId: context.taskId, assignmentId: context.assignmentId } }),
    'Use the current version and your role submission command (design.submit, delivery.submit, review.submit or acceptance.submit).',
    context.instructions,
    marker,
  ].join('\n\n') }]
  const service = createServiceAdapter({
    isCoordinator: agent => isCoordinator({ agent }),
    prepareRole: async (command, signal) => {
      const config = settings()
      const defaultLine = { behavior: 'a', quality: 'b' }
      const line = config.reviewers.some(reviewer => reviewer.id === command.reviewerId)
        ? command.reviewerId : Object.hasOwn(defaultLine, command.reviewerId) ? defaultLine[command.reviewerId] : command.reviewerId
      const role = command.role === 'review' ? `review-${line}`
        : command.role === 'acceptance' ? 'implement' : command.role
      const route = routeFor(config, role)
      const agentOptions = { provider: route.provider, model: route.model,
        ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) }
      await ctx.get('llm')?.resolveCallConfig(agentOptions, signal)
      const preset = buildPresetDefinition({ kind: roleKind(role), thresholdRatio: route.thresholdRatio })
      if (!await ensurePreset(preset)) throw new Error('DSH agent preset registry is unavailable')
      return { agentPreset: preset.id, agentOptions }
    },
    startRole: async ({ agent, childId, context, route, signal }) => {
      const activation = await subagents.startActivation({
        provider: 'spawn', childId, name: `tf-${context.role}-${childId.slice(0, 12)}`,
        label: `任务 ${context.taskId} · ${context.role}`, cwd: context.workspacePath, parent: agent,
        prompt: rolePrompt(context),
        ...route, signal, delivery: 'parent',
      })
      void Promise.resolve(activation.result).catch(() => {
        ctx.logger?.error?.('Taskflow DSH role execution failed for child %s', childId)
      })
      return activation
    },
    resumeRole: ({ agent, childId, context, marker, signal }) => subagents.sendMessage(agent, childId, rolePrompt(context, marker), { signal }),
    observeRelay: async ({ childId, parentId, marker, signal }) => (
      await readChildHistory(childId, { parentId, marker, signal })
    ).some(hit => typeof hit.messageId === 'string' && hit.messageId.length > 0),
  })
  const isTaskflowAgent = context => typeof presetOf(context?.agent) === 'string' && presetOf(context.agent).startsWith('taskflow')

  // subagent/end lifecycle: scoped to the same context that provides `subagents`. info.id is the
  // child session id; runId pairs one residency epoch. Continuations settle here too.
  ctx.effect(() => {
    if (typeof ctx.on !== 'function') return undefined
    return ctx.on('subagent/end', info => { void runtime.handleChildEnd(info) })
  })

  // Bootstrap restore (real public API, no cold Agent needed): the persisted session corpus lists
  // every known workspace, and the workspace registry additionally covers workspaces the corpus
  // may not list yet (first attach to a project whose ledger already holds preset definitions).
  // Repos with a taskflow ledger regain their stored preset definitions, trusted lead authority,
  // and lifecycle tracking BEFORE any session create/resume resolves them.
  const restoreKnownRepos = async () => {
    const repos = new Set()
    try {
      const sessionQuery = ctx.get('sessionQuery')
      if (sessionQuery !== undefined && typeof sessionQuery.listSessions === 'function') {
        const records = await sessionQuery.listSessions()
        for (const record of records) {
          if (!record?.cwd) continue
          try { repos.add(repository(record.cwd).root) } catch { /* not a git workspace */ }
        }
      }
    } catch (error) { ctx.logger?.error?.('ov-taskflow bootstrap corpus read failed: %s', String(error?.message || error).slice(0, 300)) }
    try {
      const registry = ctx.get('workspaceRegistry')
      for (const workspace of registry?.list?.() ?? []) {
        if (!workspace?.path) continue
        try { repos.add(repository(workspace.path).root) } catch { /* not a git workspace */ }
      }
    } catch (error) { ctx.logger?.error?.('ov-taskflow bootstrap registry read failed: %s', String(error?.message || error).slice(0, 300)) }
    for (const repo of repos) {
      try {
        const restored = await restoreRepo(repo)
        if (restored.error !== null) throw restored.error
      } catch (error) { ctx.logger?.error?.('ov-taskflow bootstrap restore failed for %s: %s', repo, String(error?.message || error).slice(0, 300)) }
    }
  }
  const bootstrap = restoreKnownRepos()
  ctx.effect(() => () => { bootstrap.catch(() => {}) })
  // Readiness barrier: apply resolves only after the restore settled, so a dynamic lead session
  // resolved immediately after apply finds its definition registered — the command/tool paths
  // cannot break a cold-main loop for themselves (Agent resolution precedes every handler).
  await bootstrap

  // ---- compatibility role entries: same tool names, ledgered through the runtime ----
  const compatOutputSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      kind: { type: 'string', required: true },
      childId: { type: 'string', required: true },
      name: { type: 'string' },
      reused: { type: 'boolean' },
      reconciled: { type: 'boolean' },
      duplicate: { type: 'boolean' },
      messageId: { type: 'string' },
      cwd: { type: 'string' },
      provider: { type: 'string' },
      model: { type: 'string' },
      preset: { type: 'string' },
      review: {
        type: 'object',
        additionalProperties: false,
        properties: {
          revision: { type: 'number', required: true },
          head: { type: 'string', required: true },
        },
      },
    },
  }
  for (const role of ROLES) {
    const toolName = ROLE_TOOLS[role]
    const definition = defineTool({
      name: toolName,
      description:
        `Delegate the taskflow ${role} role for a SPECIFIC task. Requires taskId and a stable operationId; `
        + 'the child identity, route and preset snapshot are persisted in the task ledger before startup, '
        + 'repairs continue the SAME child, and a duplicate operationId never starts twice. Route comes from '
        + 'Settings → Taskflow roles at dispatch time.',
      parameters: {
        taskId: { type: 'number', required: true, description: 'The taskflow task id this dispatch belongs to.' },
        operationId: { type: 'string', required: true, description: 'Stable id (1–96 chars [A-Za-z0-9_-]); identical request retries are idempotent, different requests with the same id are rejected.' },
        prompt: { type: 'string', required: true, description: 'The complete, self-contained task for the child. It does not share this conversation\'s context.' },
        repo: { type: 'string', description: 'Project repository root; omitted resolves from your current project directory.' },
        cwd: { type: 'string', description: 'Initial child working directory; omitted uses the task worktree.' },
        description: { type: 'string', description: 'Short display description of this dispatch.' },
      },
      output: { schema: compatOutputSchema, render: (_args, value) => [{ type: 'text', text: `taskflow ${role}: ${value.childId}${value.reused ? ' (continued same child)' : value.reconciled ? ' (reconciled from the catalog)' : ' (new child)'}` }] },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec.agent
        if (parent === undefined) throw new Error(`${toolName} requires a calling agent`)
        if (!Number.isInteger(args.taskId) || args.taskId < 1) throw new Error(`${toolName} 需要 taskId：实施派发必须绑定任务`)
        if (!/^[a-zA-Z0-9_-]{1,96}$/.test(args.operationId || '')) throw new Error(`${toolName} 需要稳定 operationId（1–96 个字母数字或 _-）`)
        if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error(`${toolName} 需要完整 prompt`)
        const repo = args.repo || await resolveRepo(parent, exec.signal)
        await guardLegacy(repo)
        return runtime.dispatch({ repo, taskId: args.taskId, role, operationId: args.operationId, prompt: args.prompt, ...(args.cwd === undefined ? {} : { cwd: args.cwd }) }, parent, exec.signal)
      },
    })
    ctx.effect(() => tools.register(definition, { when: isCoordinator }))
  }

  // ---- structured task tool: one DTO for every action ----
  const taskTool = defineTool({
    name: 'taskflow',
    description:
      `Taskflow task operations, authorized by the exact calling session. Main-session actions: create (owner = `
      + `you), dispatch, publish (roster defaults to the enabled config reviewers), feedback (preserved verbatim `
      + `and delivered back to the original implement child), pause, resume, check (executed on the fixed `
      + `commit — exit codes come from the executor, never from callers), query, lead-preset (prepare the `
      + `latest main-session compaction snapshot). Bound roles only submit their own results: review (bound `
      + `reviewer of the dispatched revision), finding (implementer: fixed; original reviewer: verified/`
      + `dismissed), complete/report (implementer; activity only, never approval). Actions: ${TASKFLOW_ACTIONS}. `
      + `Action fields go in the JSON input parameter. For service-managed projects, service accepts query, command, board, and coordinator dispatch and resume_feedback requests. Dispatch takes an assignment.transition prepare envelope with a null sessionRef. Resume_feedback takes a feedback envelope.`,
    parameters: {
      action: { type: 'string', required: true, description: `One of: ${TASKFLOW_ACTIONS}.` },
      taskId: { type: 'number', description: 'Task id; required by every action except create/query-list/lead-preset.' },
      repo: { type: 'string', description: 'Project repository root; omitted resolves from your current project directory.' },
      role: { type: 'string', description: 'dispatch: implement | design | review-<id>.' },
      operationId: { type: 'string', description: 'dispatch: stable operation id.' },
      prompt: { type: 'string', description: 'dispatch: complete task prompt for the child.' },
      input: { type: 'string', description: 'JSON object with action fields, e.g. create {title,acceptance,requiredChecks,dependsOn}; publish {branch,base,head,reviewers?}; feedback {text,source,acceptance?}; finding {findingId,action,body}; review {verdict,findings,summary}; check {name,argv,timeoutMs}.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          action: { type: 'string', required: true },
          detail: { type: 'string' },
          data: { type: 'string', description: 'Bounded JSON payload (query results, dispatch result).' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: `${value.detail || value.action}${value.data ? `\n${String(value.data).slice(0, 16000)}` : ''}` }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('taskflow 工具需要调用者身份')
      // Exhaustive action allowlist — unknown actions are rejected BEFORE any resolution or side effect.
      const KNOWN_ACTIONS = new Set(TASKFLOW_ACTIONS.split(' | '))
      if (!KNOWN_ACTIONS.has(args.action)) throw new Error(`未列出的 taskflow 动作: ${args.action}；允许：${TASKFLOW_ACTIONS}`)
      // Main-session privilege gate: create and lead snapshot preparation derive owner/authority
      // from the REAL caller, so only a trusted lead preset may perform them.
      if (args.action === 'create' || args.action === 'lead-preset') {
        if (!trustedLead.has(presetOf(agent))) throw new Error(`${args.action} 仅限主 Session（受信 lead 预设）执行；绑定角色只能提交本任务角色结果`)
      }
      const session = agent.session?.id || agent.id
      const parsed = args.input ? JSON.parse(args.input) : {}
      const finish = (detail, data) => ({ ok: true, action: args.action, detail: String(detail || '').slice(0, 2000), ...(data === undefined ? {} : { data: toResultText(data) }) })

      if (args.action === 'service') {
        if (args.repo !== undefined) throw new Error('service 使用调用者会话所在的工作区')
        const result = await service.call(await resolveRepo(agent, exec.signal), agent, parsed, exec.signal)
        return { ...finish(result.ok ? 'Taskflow service' : result.error.message, result), ok: result.ok }
      }
      if (args.action === 'create') {
        const repo = args.repo || await resolveRepo(agent, exec.signal)
        await guardLegacy(repo)
        const created = await runtime.createTask(session, { repo, title: parsed.title, description: parsed.description, acceptance: parsed.acceptance, requiredChecks: parsed.requiredChecks, dependsOn: parsed.dependsOn })
        return finish(`任务 ${created.id} 已创建，owner=${created.ownerSessionId}`, created)
      }
      if (args.action === 'lead-preset') {
        const repo0 = args.repo || await resolveRepo(agent, exec.signal)
        const presetId = await prepareLeadPreset(repo0)
        return finish(`主 Session 压缩快照已就绪：${presetId}；新主 Session 用该 agentPreset 创建后生效`, { presetId })
      }
      const repo = args.repo || await resolveRepo(agent, exec.signal)
      await guardLegacy(repo)
      const flow = new Taskflow(repo)

      if (args.action === 'query') {
        if (args.taskId === undefined) {
          const payload = queryList(flow)
          if (!payload.ok) throw new Error(payload.error)
          return finish(`项目 ${payload.repo} 共 ${payload.count} 个任务`, payload)
        }
        runtime.authorize(flow.get(args.taskId), 'query', session)
        const payload = parsed.path !== undefined || parsed.revision !== undefined
          ? queryDiff(flow, args.taskId, parsed.revision ?? 1, parsed.path)
          : queryTask(flow, args.taskId)
        if (!payload.ok) throw new Error(payload.error)
        return finish(`任务 ${args.taskId}${payload.task ? ` 状态 ${payload.task.status}` : ` 版本 ${parsed.revision} 文件`}`, payload)
      }
      if (args.action === 'review') {
        const result = await runtime.review(session, { repo, taskId: args.taskId, verdict: parsed.verdict, findings: parsed.findings, summary: parsed.summary })
        return finish('审核结论已由绑定审核者按派发版本提交', result)
      }
      if (args.action === 'finding') {
        const result = await runtime.finding(session, { repo, taskId: args.taskId, findingId: parsed.findingId, action: parsed.action, body: parsed.body })
        return finish(`问题 ${parsed.findingId} → ${parsed.action}`, result)
      }
      if (args.action === 'complete') {
        const result = await runtime.complete(session, { repo, taskId: args.taskId, summary: parsed.summary })
        return finish('完成报告已记录为活动；不代表验收通过', result)
      }
      if (args.action === 'report') {
        const result = await runtime.report(session, { repo, taskId: args.taskId, text: parsed.text })
        return finish('进度报告已记录为活动', result)
      }
      // ---- main-session actions ----
      const task = flow.get(args.taskId)
      runtime.authorize(task, args.action, session)
      if (args.action === 'dispatch') {
        const result = await runtime.dispatch({ repo, taskId: args.taskId, role: args.role, operationId: args.operationId, prompt: args.prompt, ...(args.cwd === undefined ? {} : { cwd: args.cwd }) }, agent, exec.signal)
        return finish(`${result.kind} ${result.childId}${result.reused ? '（续接原会话）' : result.reconciled ? '（目录核对恢复）' : ''}`, result)
      }
      if (args.action === 'feedback') {
        const result = await runtime.deliverFeedback(agent, { repo, taskId: args.taskId, text: parsed.text, acceptance: parsed.acceptance, source: parsed.source, signal: exec.signal })
        return finish(result.delivered ? '反馈已保留原文并续接原实施会话' : `反馈已保留（${result.duplicate ? '重复消息，幂等跳过' : '尚未绑定实施会话，待分派'}）`, result)
      }
      if (args.action === 'check') {
        const checked = await runCheck(flow, args.taskId, parsed, exec.signal)
        return finish(`检查 ${parsed.name} 已在固定提交上执行，退出码由执行器产生`, { taskId: args.taskId, checks: checked.pr?.revisions.at(-1)?.checks })
      }
      if (args.action === 'publish') {
        const result = await runtime.publishTask(session, { repo, taskId: args.taskId, ...parsed })
        return finish(`版本 ${result.pr?.revisions.at(-1)?.index} 已发布；审核名单来自启用的配置名单`, result)
      }
      if (args.action === 'pause' || args.action === 'resume') return finish(flow.pause(args.taskId, args.action === 'pause'), `${args.action} 已完成`)
      throw new Error(`动作 ${args.action} 没有实现的处理分支`)
    },
  })
  ctx.effect(() => tools.register(taskTool, { when: isTaskflowAgent }))

  // ---- read-only query command for the Task3 UI (bounded JSON in CommandResult text) ----
  ctx.effect(() => {
    const commands = ctx.get('commands')
    if (commands === undefined) return undefined
    return commands.register({
      name: 'taskflow',
      description: '查看本项目 Taskflow 任务与 PR（只读 JSON）。用法：/taskflow [taskId] 或 /taskflow diff <taskId> <revision> <path>（路径原样保留）',
      handler: async invocation => {
        try {
          const workingDirectory = ctx.get('workingDirectory')
          if (workingDirectory === undefined) throw new Error('workingDirectory 服务不可用')
          const cwd = await workingDirectory.ensure(invocation.agent, invocation.signal)
          const repo = repository(cwd).root
          const parsed = parseQueryCommand(invocation.rawInput)
          if (await hasServiceLedger(repo)) {
            const query = parsed.kind === 'list' ? { kind: 'tasks', cursor: null, limit: 20 }
              : parsed.kind === 'task' ? { kind: 'status', taskId: parsed.taskId, cursor: null, limit: 20 }
                : null
            if (!query) throw new Error('请使用 Taskflow 服务的版本 ID 查询交付 diff')
            const result = await service.call(repo, invocation.agent, { kind: 'query', query })
            return { kind: result.ok ? 'success' : 'error', text: toResultText(result) }
          }
          const flow = new Taskflow(repo)
          let payload
          if (parsed.kind === 'list') payload = queryList(flow)
          else if (parsed.kind === 'task') payload = queryTask(flow, parsed.taskId)
          else if (parsed.kind === 'diff') payload = queryDiff(flow, parsed.taskId, parsed.revision, parsed.path)
          else payload = { ok: false, error: `未知参数 "${parsed.token}"；用法：/taskflow [taskId] 或 /taskflow diff <taskId> <revision> <path>` }
          // Restore durable preset definitions AND lifecycle tracking before answering; cheap
          // because ensure probes readDocument first. A failed restore is logged, never dropped.
          try {
            const restored = await restoreRepo(repo)
            if (restored.error !== null) throw restored.error
          } catch (error) { ctx.logger?.error?.('ov-taskflow preset/children restore failed: %s', String(error?.message || error).slice(0, 300)) }
          return { kind: payload.ok === false ? 'error' : 'success', text: toResultText(payload) }
        } catch (error) {
          return { kind: 'error', text: JSON.stringify({ ok: false, error: String(error?.message || error).slice(0, 500) }) }
        }
      },
    })
  })

  ctx.logger.info('ov-taskflow: task tool + role delegation registered (%s)', ROLES.map(r => ROLE_TOOLS[r]).join(', '))
}
