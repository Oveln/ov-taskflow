import { fileProcess } from './process-fixture.ts'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import type { TestContext } from 'node:test'

import type { CommandResult } from '../src/contracts/commands.ts'
import type { ActorContext, Oid, Task, VersionStamp, WorkflowState } from '../src/contracts/model.ts'
import type { ProjectSnapshot } from '../src/contracts/backend.ts'
import type { WorkflowPolicy } from '../src/contracts/config.ts'
import type { WorkflowFacts } from '../src/domain/workflow.ts'
import { createHash } from 'node:crypto'
import { createApplication } from '../src/application/service.ts'
import { GitProjectStore, initializeProject } from '../src/infrastructure/git/store.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { WorkspaceManager } from '../src/infrastructure/workspaces.ts'
import { CapabilityStore } from '../src/server/auth.ts'
import { createAssignmentService } from '../src/application/assignments.ts'
import type { Command, CommandKind, ApplicationDeps, WorkspaceAction } from '../src/contracts/commands.ts'
import type { Role } from '../src/contracts/model.ts'
import { currentStamp, factsFromSnapshot } from '../src/domain/workflow.ts'
import { config as localConfig, actor as localActor } from './local-fixture.ts'

/**
 * A genuinely private capability directory fixture. On Windows the worktree inherits write grants
 * from the sandbox ACL, so a new directory under LocalAppData (which inherits a profile DACL that
 * only this user, SYSTEM and Administrators can write) is used; no ACL is modified anywhere.
 */
export function privateDirectoryFixture(t: TestContext, prefix = 'taskflow-capability', base = process.cwd()): string {
  const directory = mkdtempSync(join(base, '.b2-' + prefix + '-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return directory
}

export interface RepoFixtureOptions {
  objectFormat?: 'sha1' | 'sha256'
  name?: string
}

/**
 * Disposable Git repository used by storage / workflow tests. Every invocation passes an argv
 * array to Git directly (no shell), sets a deterministic author, and cleans itself up when the
 * test finishes.
 */
export interface RepoFixture {
  root: string
  base: Oid
  git(argv: string[]): string
  commit(message: string): Oid
  write(relativePath: string, text: string): void
}

export async function repoFixture(t: TestContext, options: RepoFixtureOptions = {}): Promise<RepoFixture> {
  const objectFormat = options.objectFormat ?? 'sha1'
  const root = mkdtempSync(join(tmpdir(), `taskflow-${options.name ?? 'repo'}-`))
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Taskflow Test',
    GIT_AUTHOR_EMAIL: 'taskflow-test@example.invalid',
    GIT_COMMITTER_NAME: 'Taskflow Test',
    GIT_COMMITTER_EMAIL: 'taskflow-test@example.invalid',
    GIT_TERMINAL_PROMPT: '0',
  }

  const git = (argv: string[]): string => {
    const result = fileProcess('git', argv, root, gitEnv)
    if (result.status !== 0) throw new Error(`git ${argv.join(' ')} exited with ${String(result.status)}: ${result.stderr}`)
    return result.stdout.trim()
  }

  const write = (relativePath: string, text: string): void => {
    const absolute = join(root, relativePath)
    mkdirSync(dirname(absolute), { recursive: true })
    writeFileSync(absolute, text)
  }

  const commit = (message: string): Oid => {
    git(['add', '--all'])
    git(['commit', '--quiet', '--message', message])
    return git(['rev-parse', 'HEAD'])
  }

  t.after(() => {
    rmSync(root, { recursive: true, force: true })
  })

  git(['init', '--quiet', '--initial-branch=main', `--object-format=${objectFormat}`])
  write('README.md', 'taskflow test repository\n')
  const base = commit('base')

  return { root, base, git, commit, write }
}

/** Assert a command result succeeded and return its typed data; never silently unwraps failures. */
export function unwrap<T>(result: CommandResult): T {
  if (!result.ok) {
    throw new Error(`expected ok result, received ${result.error.code}: ${result.error.message}`)
  }
  return result.data as T
}

export interface ApplicationFixtureOptions extends RepoFixtureOptions {
  differentWorktree?: boolean
  designRequired?: boolean
}

/** Real application + Git with deterministic clocks/ids; role binding is fixture-only until B2. */
export async function applicationFixture(t: TestContext, options: ApplicationFixtureOptions = {}) {
  const repo = await repoFixture(t, options)
  const identity = await locateRepository(repo.root)
  const configuration = structuredClone(localConfig)
  configuration.workflow.designRequired = options.designRequired ?? true
  const lead = structuredClone(localActor)
  await initializeProject(identity, configuration, lead)
  let servingIdentity = identity
  if (options.differentWorktree) {
    const cwd = join(repo.root, 'serve 中文 worktree')
    repo.git(['worktree', 'add', '-b', 'serve-other', cwd])
    servingIdentity = await locateRepository(cwd)
  }
  const store = await GitProjectStore.open(servingIdentity)
  const now = '2026-11-30T12:00:00Z'
  let id = 0, request = 0
  const clock = { now: () => now }, ids = { next: (prefix: string) => prefix + '-' + ++id }
  const deps = { repository: servingIdentity, store, clock, ids }
  const workspace = new WorkspaceManager(deps)
  const applicationDeps: ApplicationDeps = { ...deps, workspace, executor: null, backends: { get: () => { throw new Error('fixture has no remote backend') } } }
  const app = createApplication(applicationDeps)
  let secretCount = 0
  const secrets = { nextSecret: () => 'fixture-capability-' + String(++secretCount).padStart(2, '0') + '-' + 'w'.repeat(40) }
  const capabilities = new CapabilityStore({ directory: privateDirectoryFixture(t, 'capabilities', repo.root), trustedRoot: repo.root, clock, ids, secrets })
  const assignments = createAssignmentService({ store, clock, ids, capabilities, workspace, execute: (envelope, actor) => app.execute(envelope, actor) })
  const actors: Record<Exclude<Role, 'coordinator'>, ActorContext> = Object.fromEntries(['design', 'implement', 'review', 'acceptance'].map(role => [role, { principalId: role + '-principal', role, assignmentId: role + '-assignment', scopes: ['task:1'], evidenceLevel: 'assignment-scoped', sessionRef: { harness: 'fixture', installation: 'test', session: role } }])) as Record<Exclude<Role, 'coordinator'>, ActorContext>
  async function task(taskId = 1) { return (await store.read()).localTasks[String(taskId)]! }
  async function workflow(taskId = 1) { const s = await store.read(); return s.workflows[s.localTasks[String(taskId)]!.taskKey]! }
  async function call(kind: CommandKind, payload: Record<string, unknown> = {}, actor = lead): Promise<CommandResult> {
    const snapshot = await store.read(), taskId = typeof payload.taskId === 'number' ? payload.taskId : 1
    const item = snapshot.localTasks[String(taskId)], w = item && snapshot.workflows[item.taskKey]
    const defaults = kind === 'task.create' ? { title: 'fixture task', body: 'requirements', target: null, acceptance: null, policy: null } : {}
    return app.execute({ schemaVersion: 1, requestId: 'fixture-request-' + ++request, expectedVersion: item && w ? currentStamp(item, factsFromSnapshot(snapshot, item, w)) : null, command: { ...defaults, kind, ...payload } as Command }, actor)
  }
  unwrap(await call('task.create'))
  async function intent(role: Exclude<Role, 'coordinator'>, workspaceId = ids.next('workspace')): Promise<WorkspaceAction> {
    const snapshot = await store.read(), item = snapshot.localTasks['1']!, w = snapshot.workflows[item.taskKey]!
    const stamp = currentStamp(item, factsFromSnapshot(snapshot, item, w))
    const action: WorkspaceAction = { actionId: ids.next('action'), kind: 'prepare_workspace', stamp, payload: { taskId: 1, taskKey: item.taskKey, workspaceId, role } }
    await store.transact(snapshot.tip, draft => {
      const operationId = ids.next('operation')
      draft.operations[operationId] = { operationId, requestDigest: createHash('sha256').update(JSON.stringify(action)).digest('hex'), taskId: 1, taskKey: item.taskKey, action, stamp, target: { kind: 'task', nativeRef: item.backendRef, branchRef: null }, state: 'planned', attempts: 0, receipt: null, owner: lead.principalId, createdAt: now, updatedAt: now }
    })
    return action
  }
  async function prepare(role: Exclude<Role, 'coordinator'>) {
    const action = await intent(role), area = await workspace.ensure(action), snapshot = await store.read()
    await store.transact(snapshot.tip, draft => {
      const item = draft.localTasks['1']!, w = draft.workflows[item.taskKey]!, actor = actors[role]
      w.assignments[actor.assignmentId!] = { assignmentId: actor.assignmentId!, taskKey: item.taskKey, role, principalId: actor.principalId, reviewerId: role === 'review' ? 'behavior' : null, workspaceId: area.workspaceId, stamp: { ...w.stamp }, state: 'running', sessionRef: actor.sessionRef, evidenceLevel: actor.evidenceLevel, reason: null, preparedAt: now, updatedAt: now }
      const op = Object.values(draft.operations).find(value => value.action?.actionId === action.actionId)!
      op.state = 'confirmed'; op.attempts = 1; op.receipt = { status: 'confirmed', evidence: { source: 'git', detail: 'verified workspace', evidenceLevel: 'operator-attested', observedAt: now } }
    })
    return area
  }
  return { app, repo, identity: servingIdentity, lead, actors, workspace, deps, store, now, task, workflow, call, intent, prepare, capabilities, assignments, secrets }
}
export type ApplicationFixture = Awaited<ReturnType<typeof applicationFixture>>

export interface ScenarioInput {
  policy?: Partial<WorkflowPolicy>
  task?: Partial<Task>
  workflow?: Partial<WorkflowState>
  stamp?: Partial<VersionStamp>
  facts?: Partial<WorkflowFacts>
}
export interface WorkflowFixture {
  task: Task
  policy: WorkflowPolicy
  facts: WorkflowFacts
  snapshot: ProjectSnapshot
  lead: ActorContext
  implementer: ActorContext
  reviewer: ActorContext
  withStaleApproval: WorkflowFacts
  withMissingCheck: WorkflowFacts
  withAllEvidence: WorkflowFacts
  withNativeCloseOnly: WorkflowFacts
}

/** Hand-built, deterministic evidence; none of its expected phases come from production derivation. */
export function scenario(input: ScenarioInput = {}): WorkflowFixture {
  const now = '2026-11-30T00:00:00Z', base = 'a'.repeat(40), head = 'b'.repeat(40)
  const hash = (value: unknown): string => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex')
  const policy: WorkflowPolicy = { designRequired: false, reviewers: [{ id: 'behavior', focus: 'requirements' }], checks: [{ id: 'test', source: 'local', argv: ['node', '--test'] }], acceptanceRequired: true, maxActiveTasks: 4, maxRepairRounds: 3, minimumDecisionEvidence: 'operator-attested', ...input.policy }
  const task: Task = { taskId: 1, taskKey: 'task-1', projectId: 'project', backendRef: { type: 'local', instance: 'project', project: 'project', objectType: 'issue', nativeId: '1' }, displayNumber: 1, title: 'task', body: 'requirements', nativeState: 'open', target: { targetRef: 'refs/heads/main', baseOid: base }, acceptancePlanId: null, managed: true, taskVersion: 1, createdAt: now, updatedAt: now, ...input.task }
  const stamp: VersionStamp = { taskVersion: task.taskVersion, requirementsVersion: 1, feedbackVersion: 0, configRevision: 0, designHash: policy.designRequired ? hash('approved design') : null, revisionId: 'revision-1', head, targetRef: task.target.targetRef, baseOid: task.target.baseOid, ...input.stamp }
  const policyDigest = hash(policy)
  const session = (id: string) => ({ harness: 'test', installation: 'local', session: id })
  const workflow: WorkflowState = { taskKey: task.taskKey, taskId: task.taskId, revisionId: 'input-1', phase: 'review', blockers: [], stamp, paused: false, waitingFor: 'none', assignments: {}, designs: {}, decisionRequests: {}, decisions: {}, deliveries: {}, reviews: {}, findings: {}, checkPlans: {}, checkAttempts: {}, acceptancePlans: {}, acceptanceRuns: {}, artifacts: {}, feedback: {}, updatedAt: now }
  workflow.assignments.implement = { assignmentId: 'implement', taskKey: task.taskKey, role: 'implement', principalId: 'implementer', reviewerId: null, stamp: { ...stamp }, state: 'running', sessionRef: session('implement'), evidenceLevel: 'assignment-scoped', reason: null, preparedAt: now, updatedAt: now }
  for (const line of policy.reviewers) {
    const id = 'review-' + line.id
    Object.defineProperty(workflow.assignments, id, { enumerable: true, configurable: true, writable: true, value: { assignmentId: id, taskKey: task.taskKey, role: 'review', principalId: 'reviewer-' + line.id, reviewerId: line.id, stamp: { ...stamp }, state: 'running', sessionRef: session(id), evidenceLevel: 'assignment-scoped', reason: null, preparedAt: now, updatedAt: now } })
    Object.defineProperty(workflow.reviews, id, { enumerable: true, configurable: true, writable: true, value: { reviewId: id, taskKey: task.taskKey, revisionId: 'revision-1', assignmentId: id, stamp: { ...stamp }, policyDigest, verdict: 'approve', findingIds: [], evidenceLevel: 'assignment-scoped', submittedAt: now } })
  }
  workflow.deliveries['revision-1'] = { revisionId: 'revision-1', assignmentId: 'implement', taskKey: task.taskKey, branch: 'task/1', head, baseOid: base, targetRef: task.target.targetRef, stamp: { ...stamp }, policyDigest, requirementVersions: { requirementsVersion: stamp.requirementsVersion, feedbackVersion: stamp.feedbackVersion, designHash: stamp.designHash }, fixes: [], submittedAt: now }
  if (policy.designRequired) {
    workflow.designs.design = { designId: 'design', taskKey: task.taskKey, revisionId: 'input-1', designHash: stamp.designHash!, content: 'approved design', stamp: { ...stamp, revisionId: null, head: null }, policyDigest, evidenceLevel: 'assignment-scoped', submittedAt: now }
    const decision = { decisionId: 'design-decision', requestId: 'design-request', verdict: 'approved' as const, evidenceLevel: 'operator-attested' as const, evidence: 'user message', decidedBy: 'lead', decidedAt: now }
    workflow.decisions[decision.decisionId] = decision
    workflow.decisionRequests['design-request'] = { requestId: 'design-request', taskKey: task.taskKey, kind: 'design', revisionId: 'input-1', contentHash: stamp.designHash!, head: null, targetRef: task.target.targetRef, policyDigest, stamp: { ...stamp, revisionId: null, head: null }, state: 'decided', decision, createdAt: now }
  }
  if (policy.checks.length) {
    workflow.checkPlans.checks = { planId: 'checks', taskKey: task.taskKey, revisionId: 'revision-1', stamp: { ...stamp }, policyDigest, digest: hash(policy.checks), checks: policy.checks.map(check => check.source === 'local' ? { ...check, required: true, timeoutMs: 30_000 } : { ...check, required: true, timeoutMs: null }), createdAt: now }
    for (const check of policy.checks) workflow.checkAttempts['attempt-' + check.id] = { attemptId: 'attempt-' + check.id, taskKey: task.taskKey, planId: 'checks', revisionId: 'revision-1', stamp: { ...stamp }, checkId: check.id, head, state: 'passed', exitCode: 0, outputDigest: hash('passed'), startedAt: now, completedAt: now }
  }
  Object.assign(workflow, input.workflow)
  const facts: WorkflowFacts = { workflow, configRevision: 0, ...input.facts }
  const snapshot: ProjectSnapshot = { tip: base, repository: task.target, project: { schemaVersion: 1, projectId: 'project', configRevision: facts.configRevision, revision: 1, writerId: 'writer', writerProtocol: 1, createdAt: now }, config: { schemaVersion: 1, minimumWriterProtocol: 1, backend: { type: 'local' }, repository: { targetBranch: 'main' }, workflow: policy }, localTasks: { '1': task }, localPullRequests: {}, workflows: { 'task-1': workflow }, operations: {}, requests: {}, events: {} }
  const lead: ActorContext = { principalId: 'lead', role: 'coordinator', assignmentId: null, scopes: ['*'], evidenceLevel: 'operator-attested', sessionRef: session('lead') }
  const implementer: ActorContext = { principalId: 'implementer', role: 'implement', assignmentId: 'implement', scopes: ['task:1'], evidenceLevel: 'assignment-scoped', sessionRef: session('implement') }
  const reviewerId = policy.reviewers[0]!.id
  const reviewer: ActorContext = { principalId: 'reviewer-' + reviewerId, role: 'review', assignmentId: 'review-' + reviewerId, scopes: ['task:1'], evidenceLevel: 'assignment-scoped', sessionRef: session('review-' + reviewerId) }
  const withStaleApproval = structuredClone(facts)
  for (const review of Object.values(withStaleApproval.workflow.reviews)) { review.revisionId = 'old'; review.stamp = { ...stamp, revisionId: 'old', head: 'c'.repeat(40) } }
  const withMissingCheck = structuredClone(facts); withMissingCheck.workflow.checkAttempts = {}
  const withNativeCloseOnly = structuredClone(withStaleApproval); withNativeCloseOnly.nativeState = 'closed'
  return { task, policy, facts, snapshot, lead, implementer, reviewer, withStaleApproval, withMissingCheck, withAllEvidence: structuredClone(facts), withNativeCloseOnly }
}
