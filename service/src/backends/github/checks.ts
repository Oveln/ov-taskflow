import { z } from 'zod'
import type { Clock } from '../../contracts/commands.ts'
import type { NativeCheck, Oid, RemoteCheckRequirement } from '../../contracts/model.ts'
import { nativeCheckConclusionSchema, nativeCheckSchema, oidSchema, timestampSchema } from '../../contracts/model.ts'
import { reject } from '../../domain/review.ts'
import { readRemotePages } from '../remote/pagination.ts'
import type { RemoteHttp } from '../remote/http.ts'

const id = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const checkPage = z.looseObject({
  check_runs: z.array(z.looseObject({
    id, name: z.string().min(1), head_sha: oidSchema, status: z.string(), conclusion: z.string().nullable(),
    app: z.looseObject({ id }).nullable(), check_suite: z.looseObject({ id }).nullable(),
    started_at: timestampSchema.nullable(), completed_at: timestampSchema.nullable(),
  })).max(50),
})
const jobSchema = z.looseObject({
  id, run_id: id, run_attempt: id, head_sha: oidSchema, name: z.string(), status: z.string(), conclusion: z.string().nullable(),
})
const runSchema = z.looseObject({
  id, run_attempt: id, workflow_id: id, check_suite_id: id, head_sha: oidSchema, repository: z.looseObject({ id }),
  event: z.string().optional(),
})

export async function readGitHubChecks(
  http: RemoteHttp, path: string, repositoryId: string, head: Oid, clock: Clock,
  pullRequestId: string, requirement?: RemoteCheckRequirement,
): Promise<NativeCheck[]> {
  const collection = path + '/commits/' + head + '/check-runs?filter=all&per_page=50'
  const canonicalPath = new RegExp('^/repositories/' + repositoryId + '/commits/' + head + '/check-runs$')
  const rows = await readRemotePages(http, collection, value => {
    const parsed = checkPage.safeParse(value)
    if (!parsed.success) reject('service_unavailable', 'GitHub check runs do not match the supported contract')
    return parsed.data.check_runs
  }, canonicalPath)
  const source = requirement?.trustedSource
  const matching = rows.filter(row => row.head_sha === head && (!requirement || row.name === requirement.name &&
    source?.provider === 'github' && row.app !== null && String(row.app.id) === source.appId))
  if (requirement && matching.length > 12) reject('service_unavailable', 'native CI observation exceeds the check association limit')
  const fetchedAt = clock.now(), checks: NativeCheck[] = []
  for (const row of matching) {
    const status = nativeCheckSchema.shape.status.safeParse(row.status)
    const conclusion = nativeCheckConclusionSchema.safeParse(row.conclusion)
    const check = nativeCheckSchema.parse({
      id: String(row.id), name: row.name, head, provider: 'github',
      status: status.success ? status.data : 'unknown', conclusion: conclusion.success ? conclusion.data : null,
      detailsUrl: null, startedAt: row.started_at, completedAt: row.completed_at, fetchedAt,
      observation: { kind: 'github-check-run', appId: row.app ? String(row.app.id) : null, suiteId: row.check_suite ? String(row.check_suite.id) : null },
      testedRevision: { kind: 'unknown' },
    })
    if (requirement && source?.provider === 'github' && row.check_suite) {
      const job = jobSchema.safeParse((await http.request('GET', path + '/actions/jobs/' + row.id)).body)
      if (!job.success) reject('service_unavailable', 'GitHub Actions job does not match the supported contract')
      const run = runSchema.safeParse((await http.request('GET', path + '/actions/runs/' + job.data.run_id)).body)
      if (!run.success) reject('service_unavailable', 'GitHub workflow run does not match the supported contract')
      if (job.data.id !== row.id || job.data.head_sha !== head || job.data.name !== row.name ||
          run.data.id !== job.data.run_id || run.data.check_suite_id !== row.check_suite.id ||
          run.data.head_sha !== head || String(run.data.repository.id) !== repositoryId) {
        reject('remote_conflict', 'GitHub check, job and run do not identify the same execution')
      }
      if (String(run.data.workflow_id) !== source.workflowId || run.data.run_attempt !== job.data.run_attempt ||
          requirement.trigger !== undefined && run.data.event !== requirement.trigger) continue
      if (job.data.status !== row.status || job.data.conclusion !== row.conclusion) reject('remote_conflict', 'GitHub check changed during observation')
      check.provenance = {
        instance: requirement.instance, project: requirement.project, repositoryId, pullRequestId,
        kind: 'check-run', source, runId: String(run.data.id), runAttempt: job.data.run_attempt,
        ...(run.data.event ? { trigger: run.data.event } : {}),
      }
    }
    checks.push(check)
  }
  return checks
}
