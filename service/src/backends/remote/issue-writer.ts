import type { NativeIssueCreation, NativeIssueWriter, NativeQuery, Page, ProjectTarget } from '../../contracts/backend.ts'
import { nativeIssueCreationSchema } from '../../contracts/backend.ts'
import type { Clock } from '../../contracts/commands.ts'
import type { BackendRef, ExternalOutcome, NativeTask } from '../../contracts/model.ts'
import { reject } from '../../domain/review.ts'
import { RemoteHttpError } from './http.ts'
import type { RemoteHttp } from './http.ts'

interface IssueRead {
  fromResponse(value: unknown): NativeTask
  get(ref: BackendRef): Promise<NativeTask>
  list(query: NativeQuery): Promise<Page<NativeTask>>
}

export function createIssueWriter(http: RemoteHttp, project: ProjectTarget, path: string, clock: Clock, read: IssueRead): NativeIssueWriter {
  function parse(value: NativeIssueCreation) {
    const input = nativeIssueCreationSchema.parse(value)
    if (input.project.type !== project.type || input.project.instance !== project.instance || input.project.project !== project.project) {
      reject('invalid_request', 'Issue creation differs from the configured repository')
    }
    return input
  }
  const marker = (input: NativeIssueCreation) => '<!-- ov-taskflow-issue:' + input.marker + ' -->'
  const body = (input: NativeIssueCreation) => marker(input) + (input.body ? '\n\n' + input.body.replace(/\r\n?/g, '\n') : '')
  const result = (status: ExternalOutcome['status'], detail: string, issue: NativeTask | null = null) => ({
    issue, outcome: { status, evidence: { source: 'native' as const, detail, evidenceLevel: 'operator-attested' as const,
      observedAt: clock.now(), ...(issue ? { nativeRef: issue.ref } : {}) } },
  })
  function matches(input: NativeIssueCreation, issue: NativeTask): boolean {
    const ref = issue.ref
    return ref.type === project.type && ref.instance === project.instance && ref.project === project.project &&
      ref.objectType === 'issue' && ref.nativeNumber === issue.displayNumber &&
      issue.title === input.title && issue.body.replace(/\r\n?/g, '\n') === body(input)
  }
  async function verify(input: NativeIssueCreation, ref: BackendRef) {
    const issue = await read.get(ref)
    return matches(input, issue)
      ? result('confirmed', 'Native Issue identity and persisted creation marker verified', issue)
      : result('uncertain', 'Native Issue content differs from the frozen creation')
  }
  return {
    async create(value, signal) {
      const input = parse(value)
      if (signal?.aborted) return result('failed', 'Issue creation cancelled before sending a request')
      let response
      try { response = await http.request('POST', path + '/issues', { title: input.title, body: body(input) }, signal) }
      catch (error) {
        if (error instanceof RemoteHttpError && error.outcome === 'refused' && [400, 401, 403, 404, 409, 422].includes(error.status ?? 0)) {
          return result('failed', 'Provider refused the Issue creation')
        }
        return result('uncertain', 'Issue creation may have applied; inspect its marker before another write')
      }
      try {
        const issue = read.fromResponse(response.body)
        if (response.status === 201 && matches(input, issue)) return await verify(input, issue.ref)
      } catch { /* A successful write with unverifiable evidence is reconciled by marker. */ }
      return result('uncertain', 'Provider response could not prove the frozen Issue creation')
    },
    async inspect(value) {
      const input = parse(value)
      const found = new Map<string, BackendRef>()
      let cursor: string | null = null
      try {
        for (let count = 0; count < 10; count++) {
          const page = await read.list({ project, state: 'all', cursor, limit: 50 })
          for (const issue of page.items) {
            if (issue.body.split(/\r?\n/).includes(marker(input))) found.set(issue.ref.nativeId, issue.ref)
          }
          if (found.size > 1) break
          if (!page.hasMore) {
            if (found.size === 1) return await verify(input, found.values().next().value!)
            break
          }
          if (!page.cursor || page.cursor === cursor) break
          cursor = page.cursor
        }
      } catch { return result('uncertain', 'Native Issue creation could not be inspected') }
      return result('uncertain', 'No unique Issue with the persisted creation marker was verified')
    },
  }
}
