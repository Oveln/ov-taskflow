import { z } from 'zod'
import type { BackendBasis, BackendCapabilities, BackendMutation, BackendPlan, ExternalIntent, NativeIssueEditor, NativeQuery, Page, TaskBackend } from '../../contracts/backend.ts'
import { nativeQuerySchema } from '../../contracts/backend.ts'
import type { BackendRef, ExternalOutcome, NativeCheck, NativePullRequest, NativeTask, Oid, Operation, RemoteCheckRequirement } from '../../contracts/model.ts'
import { backendRefSchema, nativePullRequestSchema, nativeTaskSchema, oidSchema, timestampSchema } from '../../contracts/model.ts'
import type { Clock } from '../../contracts/commands.ts'
import { digest, reject } from '../../domain/review.ts'
import { githubHttp } from './http.ts'
import { createPullRequestWriter } from '../remote/pull-request-writer.ts'
import { createIssueWriter } from '../remote/issue-writer.ts'
import { readGitHubChecks } from './checks.ts'
import { createPullRequestMerger } from '../remote/pull-request-merger.ts'
import { readRemotePages } from '../remote/pagination.ts'

const databaseId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const repositorySchema = z.looseObject({ id: databaseId, full_name: z.string().min(3) })
const issueSchema = z.looseObject({
  id: databaseId, number: databaseId, title: z.string(), body: z.string().nullable(), state: z.enum(['open', 'closed']),
  updated_at: timestampSchema, labels: z.array(z.looseObject({ id: databaseId, name: z.string() })),
})
const branchSchema = z.looseObject({ ref: z.string(), sha: oidSchema, repo: repositorySchema.nullable() })
const pullSchema = z.looseObject({
  id: databaseId, number: databaseId, title: z.string(), state: z.enum(['open', 'closed']), draft: z.boolean(),
  merged: z.boolean(), merge_commit_sha: oidSchema.nullable().optional(), head: branchSchema, base: branchSchema, updated_at: timestampSchema,
})
const mergeResponseSchema = z.looseObject({ merged: z.literal(true), sha: oidSchema })
const gitCommitSchema = z.looseObject({ sha: oidSchema, message: z.string(), parents: z.array(z.looseObject({ sha: oidSchema })).max(32) })
const timelineSchema = z.array(z.looseObject({ event: z.string(), commit_id: z.unknown().optional() })).max(50)

export interface GitHubOptions {
  owner: string
  repository: string
  credential: () => Promise<string>
  apiRoot?: string
  clock?: Clock
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) reject('service_unavailable', 'GitHub response does not match the supported contract')
  return result.data
}

/** Native reads remain observations. This adapter never creates local task authority. */
export class GitHubBackend implements TaskBackend {
  private readonly http: ReturnType<typeof githubHttp>
  private readonly project: string
  private readonly instance: string
  private readonly path: string
  private readonly clock: Clock
  constructor(options: GitHubOptions) {
    for (const component of [options.owner, options.repository]) {
      if (!/^[A-Za-z0-9_.-]+$/.test(component) || component === '.' || component === '..') reject('invalid_config', 'GitHub owner and repository must be individual path components')
    }
    this.http = githubHttp(options.credential, options.apiRoot)
    this.project = (options.owner + '/' + options.repository).toLowerCase()
    this.instance = new URL(options.apiRoot ?? 'https://api.github.com/').origin
    this.path = 'repos/' + encodeURIComponent(options.owner) + '/' + encodeURIComponent(options.repository)
    this.clock = options.clock ?? { now: () => new Date().toISOString() }
  }

  capabilities(): BackendCapabilities {
    return { taskQuery: true, taskMutation: true, pullRequestQuery: true, pullRequestPublication: true, reviewQuery: false, checksQuery: true, conditionalUpdate: false, expectedHeadMerge: true, markerReconcile: true, guards: { taskUpdate: 'refresh-only', taskClose: 'refresh-only', pullRequestUpdate: 'unsupported', mergeHead: true, mergeTarget: false } }
  }

  get issueWriter() {
    return createIssueWriter(this.http, { type: 'github', instance: this.instance, project: this.project }, this.path, this.clock, {
      fromResponse: value => this.task(value), get: ref => this.getTask(ref), list: query => this.listTasks(query),
    })
  }

  get pullRequestWriter() { return createPullRequestWriter(this.http, { type: 'github', instance: this.instance, project: this.project }, this.path, this.clock, ref => this.getPullRequest(ref)) }

  get pullRequestMerger() {
    return createPullRequestMerger({ type: 'github', instance: this.instance, project: this.project }, this.clock, {
      read: ref => this.getPullRequest(ref),
      merge: async (input, message, signal) => {
        const response = await this.http.request('PUT', this.path + '/pulls/' + input.ref.nativeNumber + '/merge', {
          sha: input.source.oid, merge_method: input.method, commit_message: message,
        }, signal)
        if (response.status !== 200) reject('service_unavailable', 'GitHub merge has no synchronous receipt')
        return parse(mergeResponseSchema, response.body).sha
      },
      commit: async oid => {
        const commit = parse(gitCommitSchema, (await this.http.request('GET', this.path + '/git/commits/' + oid)).body)
        return { oid: commit.sha, parents: commit.parents.map(parent => parent.sha), message: commit.message }
      },
    })
  }

  private ref(kind: 'issue' | 'pr', id: number, number: number): BackendRef {
    return { type: 'github', instance: this.instance, project: this.project, objectType: kind, nativeId: String(id), nativeNumber: number }
  }

  private locator(input: BackendRef, kind: 'issue' | 'pr'): BackendRef & { nativeNumber: number } {
    const ref = backendRefSchema.parse(input)
    if (ref.type !== 'github' || ref.instance !== this.instance || ref.project !== this.project || ref.objectType !== kind || !ref.nativeNumber) reject('invalid_request', 'GitHub object requires its configured repository, native id, type and display number')
    return { ...ref, nativeNumber: ref.nativeNumber }
  }

  private task(value: unknown): NativeTask {
    if (typeof value === 'object' && value !== null && 'pull_request' in value) reject('invalid_request', 'GitHub pull requests must use the PR contract')
    const issue = parse(issueSchema, value)
    const labels = issue.labels.map(label => ({ id: String(label.id), name: label.name }))
    const observed = { ref: this.ref('issue', issue.id, issue.number), displayNumber: issue.number, title: issue.title, body: issue.body ?? '', state: issue.state, labels }
    return nativeTaskSchema.parse({ ...observed, revision: digest({ ...observed, updatedAt: issue.updated_at }), fetchedAt: this.clock.now() })
  }

  async listTasks(input: NativeQuery): Promise<Page<NativeTask>> {
    const query = nativeQuerySchema.parse(input)
    if (query.project.type !== 'github' || query.project.instance !== this.instance || query.project.project !== this.project) reject('invalid_request', 'GitHub discovery target differs from the configured repository')
    const collection = this.path + '/issues?state=' + query.state + '&per_page=' + query.limit
    const extraKeys = ['after', 'before']
    const url = query.cursor === null ? collection : this.http.continuation(query.cursor, collection, { extraKeys })
    const response = await this.http.request('GET', url)
    const raw = parse(z.array(z.unknown()).max(query.limit), response.body)
    const items = raw.filter(value => !(typeof value === 'object' && value !== null && 'pull_request' in value)).map(value => this.task(value))
    const cursor = response.next === null ? null : this.http.continuation(response.next, collection, { alias: /^\/repositories\/[1-9][0-9]*\/issues$/, extraKeys })
    return { items, cursor, hasMore: cursor !== null }
  }

  async getTask(input: BackendRef): Promise<NativeTask> {
    const ref = this.locator(input, 'issue')
    const result = this.task((await this.http.request('GET', this.path + '/issues/' + ref.nativeNumber)).body)
    if (result.ref.nativeId !== ref.nativeId || result.ref.nativeNumber !== ref.nativeNumber) reject('remote_conflict', 'GitHub issue identity changed')
    return result
  }

  get issueEditor(): NativeIssueEditor | undefined {
    if (this.capabilities().guards.taskUpdate === 'unsupported') return undefined
    return { patch: async (input, fields, signal) => {
      const ref = this.locator(input, 'issue')
      await this.http.request('PATCH', this.path + '/issues/' + ref.nativeNumber, fields, signal)
    } }
  }
  async closeIssue(input: BackendRef, signal?: AbortSignal): Promise<void> {
    const ref = this.locator(input, 'issue')
    await this.http.request('PATCH', this.path + '/issues/' + ref.nativeNumber, { state: 'closed', state_reason: 'completed' }, signal)
  }

  async getPullRequest(input: BackendRef): Promise<NativePullRequest> {
    const ref = this.locator(input, 'pr')
    const pr = parse(pullSchema, (await this.http.request('GET', this.path + '/pulls/' + ref.nativeNumber)).body)
    if (String(pr.id) !== ref.nativeId || pr.number !== ref.nativeNumber) reject('remote_conflict', 'GitHub PR identity changed')
    if (!pr.head.repo || !pr.base.repo) reject('capability_missing', 'GitHub PR repository identity is unavailable')
    if (pr.base.repo.full_name.toLowerCase() !== this.project) reject('remote_conflict', 'GitHub PR targets another repository')
    const source = { repository: { type: 'github' as const, instance: this.instance, project: pr.head.repo.full_name.toLowerCase(), nativeId: String(pr.head.repo.id) }, ref: 'refs/heads/' + pr.head.ref, oid: pr.head.sha }
    const target = { repository: { type: 'github' as const, instance: this.instance, project: this.project, nativeId: String(pr.base.repo.id) }, ref: 'refs/heads/' + pr.base.ref, oid: pr.base.sha }
    const mergeCommit = pr.merged ? pr.merge_commit_sha ?? await this.readMergeCommit(ref.nativeNumber, target.repository.nativeId) : null
    const observed = { ref, displayNumber: pr.number, title: pr.title, sourceBranch: pr.head.ref, targetRef: target.ref, head: pr.head.sha, baseOid: pr.base.sha, draft: pr.draft, state: pr.merged ? 'merged' as const : pr.state, source, target, mergeCommit }
    return nativePullRequestSchema.parse({ ...observed, revision: digest({ ...observed, updatedAt: pr.updated_at }), fetchedAt: this.clock.now() })
  }

  private async readMergeCommit(number: number, repositoryId: string): Promise<Oid | null> {
    // The pinned API version may omit merge_commit_sha even when the PR is merged.
    const timeline = this.path + '/issues/' + number + '/timeline'
    const alias = new RegExp('^/repositories/' + repositoryId + '/issues/' + number + '/timeline$')
    const rows = await readRemotePages(this.http, timeline + '?per_page=50', value => parse(timelineSchema, value), alias)
    const merged = rows.filter(row => row.event === 'merged')
    const oid = oidSchema.safeParse(merged.length === 1 ? merged[0]?.commit_id : null)
    return oid.success ? oid.data : null
  }

  planMutation(_mutation: BackendMutation, _basis: BackendBasis): BackendPlan { reject('capability_missing', 'GitHub write operations are unavailable until durable publication is connected') }
  async execute(_intent: ExternalIntent, _signal?: AbortSignal): Promise<ExternalOutcome> { reject('capability_missing', 'GitHub execution is unavailable') }
  async inspect(_operation: Operation): Promise<ExternalOutcome> { reject('capability_missing', 'GitHub reconciliation is unavailable') }
  async getChecks(ref: BackendRef, headInput: Oid, requirement?: RemoteCheckRequirement, base?: Oid): Promise<NativeCheck[]> {
    const head = oidSchema.parse(headInput)
    const pr = await this.getPullRequest(ref)
    if (pr.source?.oid !== head || !pr.target || base !== undefined && pr.target.oid !== base || pr.state !== 'open') {
      reject('remote_conflict', 'GitHub PR differs from the requested open CI revision')
    }
    if (requirement && (requirement.instance !== this.instance || requirement.project !== this.project || requirement.trustedSource.provider !== 'github' || requirement.kind !== 'check-run')) {
      reject('capability_missing', 'GitHub CI requirement does not match the configured repository or supported check source')
    }
    return readGitHubChecks(this.http, this.path, pr.target.repository.nativeId, head, this.clock, pr.ref.nativeId, requirement)
  }
}
