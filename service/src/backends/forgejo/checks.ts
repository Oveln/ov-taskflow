import { z } from 'zod'
import type { Clock } from '../../contracts/commands.ts'
import type { NativeCheck, Oid, RemoteCheckRequirement } from '../../contracts/model.ts'
import { nativeCheckConclusionSchema, nativeCheckSchema, oidSchema, timestampSchema } from '../../contracts/model.ts'
import { reject } from '../../domain/review.ts'
import { readRemotePages } from '../remote/pagination.ts'
import type { RemoteHttp } from '../remote/http.ts'

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const runPage = z.looseObject({ workflow_runs: z.array(z.looseObject({
  id, commit_sha: oidSchema, workflow_id: z.string().min(1), repository: z.looseObject({ id }),
  trigger_user: z.looseObject({ id }).nullable().optional(),
  event: z.string().optional(),
  started: z.string().nullable().optional(), stopped: z.string().nullable().optional(),
})).max(50) })
const jobsSchema = z.array(z.looseObject({
  id, name: z.string().min(1), run_id: id, repo_id: id, status: z.string(),
  attempt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
})).max(200)

export async function readForgejoChecks(
  http: RemoteHttp, path: string, repositoryId: string, head: Oid, clock: Clock,
  pullRequestId: string, requirement?: RemoteCheckRequirement,
): Promise<NativeCheck[]> {
  const runs = await readRemotePages(http, path + '/actions/runs?head_sha=' + head + '&limit=50', value => {
    const parsed = runPage.safeParse(value)
    if (!parsed.success) reject('service_unavailable', 'Forgejo workflow runs do not match the supported contract')
    return parsed.data.workflow_runs
  })
  const source = requirement?.trustedSource
  const matching = runs.filter(run => run.commit_sha === head && (!requirement || source?.provider === 'forgejo' &&
    source.workflowId === run.workflow_id && run.trigger_user != null && source.actorId === String(run.trigger_user.id) &&
    (requirement.trigger === undefined || run.event === requirement.trigger)))
  if (matching.length > 12) reject('service_unavailable', 'native CI observation exceeds the workflow run limit')
  const checks: NativeCheck[] = []
  for (const run of matching) {
    if (String(run.repository.id) !== repositoryId) reject('remote_conflict', 'Forgejo workflow run belongs to a different repository')
    const response = await http.request('GET', path + '/actions/runs/' + run.id + '/jobs')
    const parsed = jobsSchema.safeParse(response.body)
    if (!parsed.success || response.next !== null) reject('service_unavailable', 'Forgejo workflow jobs do not match the supported contract')
    for (const job of parsed.data) {
      if (job.run_id !== run.id || String(job.repo_id) !== repositoryId) reject('remote_conflict', 'Forgejo workflow job belongs to a different run or repository')
      if (requirement && job.name !== requirement.name) continue
      const conclusion = nativeCheckConclusionSchema.safeParse(job.status)
      const status = conclusion.success ? 'completed' : job.status === 'running' ? 'in_progress' : job.status === 'waiting' || job.status === 'blocked' ? 'queued' : 'unknown'
      const started = timestampSchema.safeParse(run.started), stopped = timestampSchema.safeParse(run.stopped)
      const check = nativeCheckSchema.parse({
        id: String(job.id), name: job.name, head, provider: 'forgejo', status,
        conclusion: conclusion.success ? conclusion.data : null, detailsUrl: null,
        startedAt: started.success ? started.data : null, completedAt: status === 'completed' && stopped.success ? stopped.data : null,
        fetchedAt: clock.now(), testedRevision: { kind: 'unknown' },
        observation: {
          kind: 'forgejo-actions-job', runId: String(run.id), workflowId: run.workflow_id,
          actorId: run.trigger_user ? String(run.trigger_user.id) : null, jobAttempt: job.attempt || null,
        },
      })
      if (requirement && source?.provider === 'forgejo' && job.attempt) {
        check.provenance = {
          instance: requirement.instance, project: requirement.project, repositoryId, pullRequestId,
          kind: 'actions-job', source, runId: String(run.id), runAttempt: job.attempt,
          ...(run.event ? { trigger: run.event } : {}),
        }
      }
      checks.push(check)
    }
  }
  return checks
}
