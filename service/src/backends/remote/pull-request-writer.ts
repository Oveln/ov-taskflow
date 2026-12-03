import { z } from 'zod'
import type { NativePrPublication, NativePullRequestWriter, ProjectTarget } from '../../contracts/backend.ts'
import { nativePrPublicationSchema } from '../../contracts/backend.ts'
import type { Clock } from '../../contracts/commands.ts'
import type { BackendRef, ExternalOutcome, NativePullRequest } from '../../contracts/model.ts'
import type { RemoteHttp } from './http.ts'
import { reject } from '../../domain/review.ts'

const listedPullSchema = z.looseObject({
  id: z.number().int().positive(), number: z.number().int().positive(),
  body: z.string().nullable(),
  head: z.looseObject({ ref: z.string(), repo: z.looseObject({ full_name: z.string() }).nullable() }),
  base: z.looseObject({ ref: z.string() }),
})

export function createPullRequestWriter(
  http: RemoteHttp, project: ProjectTarget, path: string, clock: Clock,
  getPullRequest: (ref: BackendRef) => Promise<NativePullRequest>,
): NativePullRequestWriter {
  const collection = path + '/pulls'
  const sameProject = (ref: ProjectTarget) => ref.type === project.type && ref.instance === project.instance && ref.project === project.project
  const branch = (ref: string) => ref.slice('refs/heads/'.length)
  const marker = (input: NativePrPublication) => '<!-- ov-taskflow-pr:' + input.marker + ' -->'
  const outcome = (status: ExternalOutcome['status'], detail: string, nativeRef?: BackendRef): ExternalOutcome => ({
    status, evidence: { source: 'native', detail, evidenceLevel: 'operator-attested', observedAt: clock.now(), ...(nativeRef ? { nativeRef } : {}) },
  })
  function parsed(value: NativePrPublication) {
    const input = nativePrPublicationSchema.parse(value)
    if (!sameProject(input.project) || input.taskRef === input.targetRef ||
        input.existing && (!sameProject(input.existing) || input.existing.objectType !== 'pr' || !input.existing.nativeNumber)) {
      reject('invalid_request', 'native PR publication differs from its configured repository')
    }
    return input
  }
  const locator = (row: z.infer<typeof listedPullSchema>): BackendRef => ({
    ...project, objectType: 'pr', nativeId: String(row.id), nativeNumber: row.number,
  })
  async function verify(input: NativePrPublication, ref: BackendRef): Promise<ExternalOutcome> {
    const pr = await getPullRequest(ref)
    if (pr.state !== 'open' || !pr.source || !pr.target || !sameProject(pr.source.repository) ||
        !sameProject(pr.target.repository) || pr.source.repository.nativeId !== pr.target.repository.nativeId ||
        pr.source.ref !== input.taskRef || pr.source.oid !== input.head ||
        pr.target.ref !== input.targetRef || pr.target.oid !== input.baseOid) {
      return outcome('uncertain', 'Native PR source or target does not confirm the frozen publication')
    }
    return outcome('confirmed', 'Native PR identity and both branch tips verified', pr.ref)
  }
  async function locate(input: NativePrPublication, signal?: AbortSignal): Promise<{ matches: BackendRef[]; occupied: boolean }> {
    const params = new URLSearchParams({ state: 'all', base: branch(input.targetRef) })
    const source = branch(input.taskRef)
    params.set('head', project.type === 'github' ? project.project.split('/')[0] + ':' + source : source)
    params.set(project.type === 'github' ? 'per_page' : 'limit', '50')
    const first = collection + '?' + params.toString()
    const pagination = project.type === 'github' ? { alias: /^\/repositories\/[1-9][0-9]*\/pulls$/, extraKeys: ['after', 'before'] } : {}
    const matches = new Map<string, BackendRef>()
    let page: string | null = first, occupied = false
    for (let count = 0; page !== null && count < 10; count++) {
      const result = await http.request('GET', page, undefined, signal)
      for (const raw of z.array(listedPullSchema).max(50).parse(result.body)) {
        if (raw.head.repo?.full_name.toLowerCase() !== project.project || raw.head.ref !== source || raw.base.ref !== branch(input.targetRef)) continue
        occupied = true
        if (raw.body?.split(/\r?\n/).includes(marker(input))) matches.set(String(raw.id), locator(raw))
      }
      page = result.next ? http.continuation(result.next, first, pagination) : null
    }
    if (page !== null) throw new Error('native PR lookup exceeded bounded pagination')
    return { matches: [...matches.values()], occupied }
  }
  return {
    async publish(value, signal) {
      const input = parsed(value)
      let mayHaveSent = false
      try {
        if (input.existing) return await verify(input, input.existing)
        const found = await locate(input, signal)
        if (found.matches.length === 1) return await verify(input, found.matches[0]!)
        if (found.occupied) return outcome('failed', 'The managed source already has a native PR requiring explicit resolution')
        if (signal?.aborted) return outcome('failed', 'PR publication cancelled before sending a request')
        mayHaveSent = true
        const response = await http.request('POST', collection, {
          title: input.title, body: marker(input) + '\n\nRefs #' + input.issueNumber,
          head: branch(input.taskRef), base: branch(input.targetRef),
        }, signal)
        const row = listedPullSchema.parse(response.body)
        if (!row.body?.split(/\r?\n/).includes(marker(input))) return outcome('uncertain', 'Provider response does not prove the PR publication marker')
        return await verify(input, locator(row))
      } catch {
        return mayHaveSent ? outcome('uncertain', 'PR creation may have been applied; inspect its marker before any further write') :
          outcome('failed', 'PR publication prerequisites could not be verified before sending a request')
      }
    },
    async inspect(value) {
      const input = parsed(value)
      try {
        if (input.existing) return await verify(input, input.existing)
        const { matches } = await locate(input)
        return matches.length === 1 ? await verify(input, matches[0]!) : outcome('uncertain', 'No unique PR with the persisted publication marker is visible')
      } catch { return outcome('uncertain', 'PR publication could not be inspected') }
    },
  }
}
