/**
 * ov-taskflow Host half — task tools, role delegation and the read-only query command.
 *
 * ## One structured task tool plus compatibility role entries
 *
 * `taskflow` is the structured tool: main-session operations (dispatch/publish/feedback/pause/
 * resume/check/query) and bound-role results (review/complete/report) go through TaskflowRuntime,
 * which authorizes by the exact calling agent session id at execute time. A bound implementer
 * cannot file findings; a reviewer id is derived from the task binding, never accepted from the
 * caller. `subagent_*` remain as compatibility entries but now REQUIRE `taskId` + a stable
 * `operationId` and route through the same runtime — no direct unledgered startup path remains.
 *
 * ## Why routes/presets are read at execute time
 *
 * `normalizeSettings(config)` runs inside the runtime call: a saved settings change therefore
 * applies to the next NEW dispatch, while every in-flight child keeps the route/preset snapshot
 * persisted in its binding. Preset snapshots are generated from lib/compaction.js (the canonical
 * template), persisted through Taskflow.definePreset, and registered via the public agentPresets
 * API; stored snapshots are re-registered before an existing child resumes after a Host restart.
 *
 * ## The read-only command
 *
 * `/taskflow [taskId] | /taskflow diff <taskId> <revision> <path>` answers with bounded JSON in
 * the CommandResult text. It resolves the project from the receiving agent's working directory —
 * no arbitrary repo path parameter, no filesystem endpoint. Payloads are capped (lib/query.js)
 * because command results persist into the session log; Task3's UI reads on demand, it does not
 * poll this.
 */
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { TaskflowRuntime } from './runtime.js'
import { Taskflow } from './taskflow.js'
import { runCheck } from './checks.js'
import { repository } from './git.js'
import { normalizeSettings } from './role-settings.js'
import { roleKind, buildPresetDefinition } from './compaction.js'
import { queryList, queryTask, queryDiff, toResultText } from './query.js'

/** Role keys, in the order the settings page shows them. */
export const ROLES = ['design', 'implement', 'review-a', 'review-b']

export { Config } from './config.js'

/** Agent preset each compatibility role entry falls back to when no snapshot registry exists. */
const ROLE_FALLBACK_PRESETS = { design: 'taskflow-design', implement: 'taskflow-implement', 'review-a': 'taskflow-review', 'review-b': 'taskflow-review' }

/** Tool name each role is dispatched through; the skill text refers to these. */
const ROLE_TOOLS = { design: 'subagent_design', implement: 'subagent_implement', 'review-a': 'subagent_review_a', 'review-b': 'subagent_review_b' }

/** The coordinator preset whose Agents may delegate. */
const COORDINATOR_PRESET = 'taskflow-lead'

function cfgValue(config, key) {
  const value = config?.[key]
  return value && typeof value.get === 'function' ? value.get() : value
}

function taskflowSkillsDir() {
  try { return join(dirname(createRequire(import.meta.url).resolve('ov-taskflow/package.json')), 'skills') } catch { return undefined }
}

export const inject = ['tools', 'subagents']

export async function apply(ctx, config) {
  const tools = ctx.get('tools')
  const subagents = ctx.get('subagents')

  const settings = () => normalizeSettings(config)
  const resolveRepo = async (agent, signal) => {
    const workingDirectory = ctx.get('workingDirectory')
    if (workingDirectory !== undefined) {
      const cwd = await workingDirectory.ensure(agent, signal)
      try { return repository(cwd).root } catch { /* not a repository: fall through */ }
    }
    throw new Error('无法从调用会话解析项目仓库；请显式提供 repo 参数')
  }

  const runtime = new TaskflowRuntime({
    subagents,
    settings,
    validateRoute: async (route, signal) => {
      const llm = ctx.get('llm')
      if (llm !== undefined) await llm.resolveCallConfig({ provider: route.provider, model: route.model, ...(route.reasoningEffort ? { reasoningEffort: route.reasoningEffort } : {}) }, signal)
    },
    preparePreset: async (role, route, repo) => {
      const agentPresets = ctx.get('agentPresets')
      if (agentPresets === undefined) return undefined
      const kind = roleKind(role)
      const definition = buildPresetDefinition({ kind, thresholdRatio: route.thresholdRatio, ...(kind === 'lead' ? { skillsDir: taskflowSkillsDir() } : {}) })
      new Taskflow(repo).definePreset(definition)
      await agentPresets.register(definition)
      return definition.id
    },
    ensureRegistered: async (presetId, repo) => {
      const agentPresets = ctx.get('agentPresets')
      if (agentPresets === undefined || !presetId) return
      const definition = new Taskflow(repo).preset(presetId)
      if (!definition) return
      try { await agentPresets.readDocument(presetId) } catch { await agentPresets.register(definition) }
    },
  })

  const presetOf = agent => {
    const agentPresets = ctx.get('agentPresets')
    if (agentPresets === undefined || agent === undefined || agent.session === undefined) return undefined
    return agentPresets.presetForSession(agent.session)
  }
  const isCoordinator = context => presetOf(context?.agent) === COORDINATOR_PRESET
  const isTaskflowAgent = context => typeof presetOf(context?.agent) === 'string' && presetOf(context.agent).startsWith('taskflow')

  // ---- compatibility role entries: same tool names, now ledgered through the runtime ----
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
      output: {
        schema: {
          type: 'object',
          additionalProperties: false,
          properties: {
            kind: { type: 'string', required: true },
            childId: { type: 'string', required: true },
            name: { type: 'string' },
            reused: { type: 'boolean' },
            preset: { type: 'string' },
          },
        },
        render: (_args, value) => [{ type: 'text', text: `taskflow ${role}: ${value.childId}${value.reused ? ' (continued same child)' : ' (new child)'}` }],
      },
      isConcurrencySafe: () => true,
      async execute(args, exec) {
        const parent = exec.agent
        if (parent === undefined) throw new Error(`${toolName} requires a calling agent`)
        if (!Number.isInteger(args.taskId) || args.taskId < 1) throw new Error(`${toolName} 需要 taskId：实施派发必须绑定任务`)
        if (!/^[a-zA-Z0-9_-]{1,96}$/.test(args.operationId || '')) throw new Error(`${toolName} 需要稳定 operationId（1–96 个字母数字或 _-）`)
        if (typeof args.prompt !== 'string' || !args.prompt.trim()) throw new Error(`${toolName} 需要完整 prompt`)
        const repo = args.repo || await resolveRepo(parent, exec.signal)
        return runtime.dispatch({ repo, taskId: args.taskId, role, operationId: args.operationId, prompt: args.prompt, ...(args.cwd === undefined ? {} : { cwd: args.cwd }) }, parent, exec.signal)
      },
    })
    ctx.effect(() => tools.register(definition, { when: isCoordinator }))
  }

  // ---- structured task tool for main-session operations and bound-role results ----
  const ACTIONS = 'dispatch | publish | feedback | pause | resume | check | query | review | complete | report'
  const taskTool = defineTool({
    name: 'taskflow',
    description:
      `Taskflow task operations. Main-session actions (dispatch/publish/feedback/pause/resume/check) run only for the `
      + `task owner session; bound roles may only submit their own results: review (bound reviewer, verdict+findings), `
      + `complete/report (bound implementer; activity only — never implies approval). query is read-only for `
      + `participants. Actions: ${ACTIONS}. Action-specific fields go in the JSON input parameter.`,
    parameters: {
      action: { type: 'string', required: true, description: `One of: ${ACTIONS}.` },
      taskId: { type: 'number', description: 'Task id; required by every action except query-list.' },
      repo: { type: 'string', description: 'Project repository root; omitted resolves from your current project directory.' },
      role: { type: 'string', description: 'dispatch: implement | design | review-<id>.' },
      operationId: { type: 'string', description: 'dispatch: stable operation id.' },
      prompt: { type: 'string', description: 'dispatch: complete task prompt for the child.' },
      input: { type: 'string', description: 'JSON object with action fields (e.g. publish reviewers/head; check {name,argv,timeoutMs}; review {verdict,findings,summary}).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          kind: { type: 'string' },
          detail: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.detail || JSON.stringify(value).slice(0, 2000) }],
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const agent = exec.agent
      if (agent === undefined) throw new Error('taskflow 工具需要调用者身份')
      const session = agent.session?.id || agent.id
      const parsed = args.input ? JSON.parse(args.input) : {}
      const repo = args.repo || await resolveRepo(agent, exec.signal)
      const flow = new Taskflow(repo)
      const finish = (value, detail) => ({ ok: true, ...(typeof value === 'object' && value !== null ? value : { value }), ...(detail === undefined ? {} : { detail }) })

      switch (args.action) {
        case 'query': {
          if (args.taskId === undefined) {
            const payload = queryList(flow)
            if (!payload.ok) throw new Error(payload.error)
            return finish(payload, `项目 ${payload.repo} 共 ${payload.count} 个任务`)
          }
          const task = flow.get(args.taskId)
          runtime.authorize(task, 'query', session)
          const payload = parsed.revision !== undefined || parsed.path !== undefined
            ? queryDiff(flow, args.taskId, parsed.revision ?? 1, parsed.path)
            : queryTask(flow, args.taskId)
          if (!payload.ok) throw new Error(payload.error)
          return finish(payload, `任务 ${args.taskId} 状态 ${payload.task?.status ?? ''}`)
        }
        case 'review': {
          const result = await runtime.review(session, { repo, taskId: args.taskId, verdict: parsed.verdict, findings: parsed.findings, summary: parsed.summary })
          return finish(result, `审核结论已由绑定审核者提交`)
        }
        case 'complete': {
          const result = await runtime.complete(session, { repo, taskId: args.taskId, summary: parsed.summary })
          return finish(result, '完成报告已记录为活动；不代表验收通过')
        }
        case 'report': {
          const result = await runtime.report(session, { repo, taskId: args.taskId, text: parsed.text })
          return finish(result, '进度报告已记录为活动')
        }
        default: {
          // main-session actions
          const task = flow.get(args.taskId)
          runtime.authorize(task, args.action, session)
          if (args.action === 'dispatch') {
            const result = await runtime.dispatch({ repo, taskId: args.taskId, role: args.role, operationId: args.operationId, prompt: args.prompt, ...(args.cwd === undefined ? {} : { cwd: args.cwd }) }, agent, exec.signal)
            return finish(result, `${result.kind} ${result.childId}${result.reused ? '（续接原会话）' : ''}`)
          }
          if (args.action === 'check') {
            const task1 = await runCheck(flow, args.taskId, parsed, exec.signal)
            return finish({ taskId: args.taskId, checks: task1.pr?.revisions.at(-1)?.checks }, `检查 ${parsed.name} 已在固定提交上执行，退出码由执行器产生`)
          }
          if (args.action === 'pause' || args.action === 'resume') return finish(flow.pause(args.taskId, args.action === 'pause'), `${args.action} 已完成`)
          const result = await flow[args.action](args.taskId, parsed)
          return finish(result, `${args.action} 已完成`)
        }
      }
    },
  })
  ctx.effect(() => tools.register(taskTool, { when: isTaskflowAgent }))

  // ---- read-only query command for the Task3 UI (bounded JSON in CommandResult text) ----
  ctx.effect(() => {
    const commands = ctx.get('commands')
    if (commands === undefined) return undefined
    return commands.register({
      name: 'taskflow',
      description: '查看本项目 Taskflow 任务与 PR（只读 JSON）。用法：/taskflow [taskId] 或 /taskflow diff <taskId> <revision> <path>',
      handler: async invocation => {
        try {
          const workingDirectory = ctx.get('workingDirectory')
          if (workingDirectory === undefined) throw new Error('workingDirectory 服务不可用')
          const cwd = await workingDirectory.ensure(invocation.agent, invocation.signal)
          const repo = repository(cwd).root
          const flow = new Taskflow(repo)
          const line = invocation.rawInput.trim()
          const segments = line.split(/\s+/).filter(Boolean)
          let payload
          if (segments.length === 0) payload = queryList(flow)
          else if (segments[0] === 'diff') payload = queryDiff(flow, Number(segments[1]), Number(segments[2]), segments.slice(3).join(' '))
          else if (/^\d+$/.test(segments[0])) payload = queryTask(flow, Number(segments[0]))
          else payload = { ok: false, error: `未知参数 "${segments[0]}"；用法：/taskflow [taskId] 或 /taskflow diff <taskId> <revision> <path>` }
          return { kind: payload.ok === false ? 'error' : 'success', text: toResultText(payload) }
        } catch (error) {
          return { kind: 'error', text: JSON.stringify({ ok: false, error: String(error?.message || error).slice(0, 500) }) }
        }
      },
    })
  })

  ctx.logger.info('ov-taskflow: task tool + role delegation registered (%s)', ROLES.map(r => ROLE_TOOLS[r]).join(', '))
}
