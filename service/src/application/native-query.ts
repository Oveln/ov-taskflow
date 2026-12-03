import type { ManagedNativeTask, ProjectSnapshot } from '../contracts/backend.ts'
import type { Query, QueryResult, ResultProjection } from '../contracts/commands.ts'
import { remoteProjectOf } from '../contracts/config.ts'
import type { ActorContext, Blocker, JsonValue, Operation } from '../contracts/model.ts'
import { nativeIdentity } from '../backends/remote/cache.ts'
import type { ObservedNative, RemoteSynchronizer } from '../backends/remote/sync.ts'
import { own, reject } from '../domain/review.ts'
import { requiresReconciliation } from '../domain/operation.ts'
import { operationView, projectQuery } from './query.ts'
import { nativePullRequestMatchesWorkflow, nativeRequirementsDigest, withNativeTask } from './native-workflow.ts'
import { verifiedNativeMerge } from './native-merge.ts'

function belongsToManagedTask(operation: Operation, managed: ManagedNativeTask): boolean {
  return operation.taskId === managed.taskId && operation.taskKey === managed.taskKey
}

export async function queryNative(
  snapshot: ProjectSnapshot,
  query: Extract<Query, { kind: 'discover' | 'status' | 'tasks' | 'operation' }>,
  actor: ActorContext,
  remote: RemoteSynchronizer,
  now: number,
  managed?: ManagedNativeTask,
): Promise<QueryResult> {
  const projectScope = actor.role === 'coordinator' && (actor.scopes.includes('*') || actor.scopes.includes('project:' + snapshot.project.projectId))
  const projection: ResultProjection = {
    projectId: snapshot.project.projectId, taskId: null, taskVersion: null, configRevision: snapshot.project.configRevision,
    workflowPhase: null, nativeState: null, freshness: { source: 'remote', fetchedAt: null, stale: false },
    waitingFor: 'none', blockers: [], needsDecision: [], nextActions: [],
  }
  if (query.kind === 'discover') {
    if (!projectScope) reject('authorization_required', 'native discovery requires coordinator project scope')
    const backend = snapshot.config.backend
    if (backend.type === 'local') reject('capability_missing', 'native discovery requires a remote backend')
    const page = await remote.discover({ project: remoteProjectOf(backend), state: query.state, cursor: query.cursor, limit: query.limit })
    const registrations = new Map(Object.values(snapshot.managedNativeTasks ?? {}).map(item => [nativeIdentity(item.issue), item]))
    const items = page.items.map(item => {
      const registration = registrations.get(nativeIdentity(item.ref))
      if (registration && registration.issue.nativeNumber !== item.ref.nativeNumber) reject('remote_conflict', 'native issue number differs from the managed locator')
      const taskId = registration?.taskId ?? null
      return { ...item, title: item.title.slice(0, 4096), body: item.body.slice(0, 4096), managed: taskId !== null, taskId }
    })
    return { ok: true, data: { items, cursor: page.cursor }, projection }
  }
  if (query.kind === 'tasks') {
    const after = query.cursor === null ? 0 : Number(query.cursor)
    if (!Number.isSafeInteger(after) || after < 0 || query.cursor !== null && !/^(0|[1-9][0-9]*)$/.test(query.cursor)) reject('invalid_request', 'invalid task cursor')
    const visible = Object.values(snapshot.managedNativeTasks ?? {}).filter(task => task.taskId > after && (projectScope || actor.scopes.includes('task:' + task.taskId))).sort((a, b) => a.taskId - b.taskId)
    const page = visible.slice(0, query.limit), items: JsonValue[] = []
    for (const task of page) {
      const observed = await remote.readCached(task.issue)
      items.push(nativeStatus(snapshot, projection, task, observed) as unknown as JsonValue)
    }
    return {
      ok: true, projection: { ...projection, freshness: { source: 'local', fetchedAt: null, stale: false } },
      data: { items, cursor: page.length < visible.length ? String(page.at(-1)!.taskId) : null, omittedCount: visible.length - page.length },
    }
  }
  if (!projectScope && !actor.scopes.includes('task:' + query.taskId)) reject('authorization_required', 'native status requires coordinator project scope or exact task scope')
  if (!managed) reject('not_found', 'native task has not been registered')
  if (query.kind === 'operation') {
    const operation = own(snapshot.operations, query.operationId)
    if (!operation || !belongsToManagedTask(operation, managed)) reject('not_found', 'operation does not belong to the managed task')
    return { ok: true, data: operationView(operation, managed.taskId), projection: nativeStatus(snapshot, projection, managed, null).projection }
  }
  const observed = await remote.read(managed.issue), status = nativeStatus(snapshot, projection, managed, observed)
  let prMatches = managed.pullRequest === null
  if (managed.pullRequest) {
    try {
      const pr = await remote.read(managed.pullRequest)
      if (pr.observation.kind === 'pull_request') {
        const item = pr.observation.value
        status.data = { ...(status.data as Record<string, JsonValue>), nativePullRequest: {
          ref: item.ref, state: item.state, source: item.source ?? null, target: item.target ?? null, mergeCommit: item.mergeCommit ?? null,
          freshness: pr.freshness,
        } }
        const verified = !pr.freshness.stale && verifiedNativeMerge(snapshot, managed, item)
        if (verified) {
          status.data = { ...(status.data as Record<string, JsonValue>), mergeOperationId: verified.operationId }
          status.projection.workflowPhase = 'delivered'
          status.projection.blockers = status.projection.blockers.filter(blocker => blocker.code !== 'closed_externally')
          if (status.projection.blockers.length === 0) status.projection.waitingFor = 'none'
          return status
        }
        prMatches = !pr.freshness.stale && nativePullRequestMatchesWorkflow(snapshot, managed, item)
        if (!prMatches) status.projection.blockers.push({ code: item.state === 'open' ? 'external_change' : 'closed_externally',
          detail: item.state === 'open' ? 'Native PR basis is unavailable or differs from the confirmed publication' : 'Native PR is no longer open; current delivery remains unverified' })
      }
    } catch {
      status.projection.blockers.push({ code: 'external_change', detail: 'Current native PR could not be verified' })
    }
  }
  if (!observed.freshness.stale && observed.observation.kind === 'task' && observed.observation.value.state === 'open' &&
      prMatches && managed.requirementsDigest === nativeRequirementsDigest(observed.observation.value)) {
    const projected = projectQuery(withNativeTask(snapshot, { managed, issue: observed.observation.value }), query, actor, now)
    if (projected.ok) {
      status.projection = { ...projected.projection, freshness: observed.freshness }
    }
  }
  return status
}

function nativeStatus(snapshot: ProjectSnapshot, projection: ResultProjection, managed: ManagedNativeTask, observed: ObservedNative | null): Extract<QueryResult, { ok: true }> {
  if (observed && observed.observation.kind !== 'task') reject('remote_conflict', 'provider observation is not a native issue')
  const issue = observed?.observation.kind === 'task' ? observed.observation.value : null
  const workflow = snapshot.workflows[managed.taskKey]!
  const freshness = observed?.freshness ?? { source: 'cache' as const, fetchedAt: null, stale: true }
  const title = issue?.title ?? 'Issue #' + managed.issue.nativeNumber, body = issue?.body ?? ''
  const blockers: Blocker[] = []
  const uncertain = Object.values(snapshot.operations).some(operation => belongsToManagedTask(operation, managed) && requiresReconciliation(operation))
  if (uncertain) blockers.push({ code: 'uncertain_operation', detail: 'A persisted remote operation awaits conclusive evidence' })
  if (freshness.stale) blockers.push({ code: 'external_change', detail: 'Current native issue state could not be verified' })
  if (issue?.state === 'closed') blockers.push({ code: 'closed_externally', detail: 'The native issue is closed; Taskflow delivery remains unverified' })
  else if (issue && managed.requirementsDigest !== nativeRequirementsDigest(issue)) blockers.push({ code: 'external_change', detail: 'Native requirements need synchronization' })
  return {
    ok: true,
    data: {
      taskId: managed.taskId, taskKey: managed.taskKey, managed: true, title: title.slice(0, 4096), body: body.slice(0, 4096),
      omittedCount: Math.max(0, title.length - 4096) + Math.max(0, body.length - 4096),
      nativeRef: managed.issue, pullRequestRef: managed.pullRequest, nativeRevision: issue?.revision ?? null, target: managed.target, lastError: observed?.lastError ?? null,
      stamp: workflow.stamp,
    },
    projection: {
      ...projection, taskId: managed.taskId, taskVersion: workflow.stamp.taskVersion, nativeState: issue?.state ?? null,
      workflowPhase: workflow.phase, freshness, waitingFor: uncertain ? 'operation_uncertain' : 'external',
      blockers,
    },
  }
}
