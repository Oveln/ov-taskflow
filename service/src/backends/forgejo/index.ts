import { z } from 'zod'
import type { BackendBasis, BackendCapabilities, BackendMutation, BackendPlan, ExternalIntent, NativeIssueEditor, NativeQuery, Page, TaskBackend } from '../../contracts/backend.ts'
import { nativeQuerySchema } from '../../contracts/backend.ts'
import type { BackendRef, ExternalOutcome, NativeCheck, NativePullRequest, NativeTask, Oid, Operation, RemoteCheckRequirement } from '../../contracts/model.ts'
import { backendRefSchema, nativePullRequestSchema, nativeTaskSchema, oidSchema, timestampSchema } from '../../contracts/model.ts'
import type { Clock } from '../../contracts/commands.ts'
import { digest, reject } from '../../domain/review.ts'
import { forgejoHttp } from './http.ts'
import { detectForgejoCapabilities } from './capabilities.ts'
import { createPullRequestWriter } from '../remote/pull-request-writer.ts'
import { createIssueWriter } from '../remote/issue-writer.ts'
import { readForgejoChecks } from './checks.ts'
import { createPullRequestMerger } from '../remote/pull-request-merger.ts'
import type { ForgejoContract } from './capabilities.ts'
import { RemoteHttp } from '../remote/http.ts'

const databaseId = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const repositorySchema = z.looseObject({ id: databaseId, full_name: z.string().min(3) })
const issueSchema = z.looseObject({
  id: databaseId, number: databaseId, title: z.string(), body: z.string().nullable(), state: z.enum(['open', 'closed']),
  updated_at: timestampSchema, labels: z.array(z.looseObject({ id: databaseId, name: z.string() })),
  pull_request: z.record(z.string(), z.unknown()).nullable(),
})
const branchSchema = z.looseObject({ ref: z.string(), sha: oidSchema, repo: repositorySchema.nullable() })
const pullSchema = z.looseObject({
  id: databaseId, number: databaseId, title: z.string(), state: z.enum(['open', 'closed']), draft: z.boolean(),
  merged: z.boolean(), merge_commit_sha: oidSchema.nullable(), head: branchSchema, base: branchSchema, updated_at: timestampSchema,
})
const gitCommitSchema = z.looseObject({
  sha: oidSchema, commit: z.looseObject({ message: z.string() }),
  parents: z.array(z.looseObject({ sha: oidSchema })).max(32),
})

export interface ForgejoOptions {
  baseUrl: string
  owner: string
  repository: string
  credential: () => Promise<string>
  clock?: Clock
}

function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value)
  if (!result.success) reject('service_unavailable', 'Forgejo response does not match the supported contract')
  return result.data
}

/** Forgejo wire mapping is independent of GitHub, including its nullable Issue PR metadata. */
export class ForgejoBackend implements TaskBackend {
  private readonly http: ReturnType<typeof forgejoHttp>
  private readonly project: string
  private readonly instance: string
  private readonly path: string
  private readonly clock: Clock
  private readonly contract: ForgejoContract
  private constructor(options: ForgejoOptions, contract: ForgejoContract) {
    this.http = forgejoHttp(options.baseUrl, options.credential)
    this.project = (options.owner + '/' + options.repository).toLowerCase()
    this.instance = new URL(options.baseUrl).href.replace(/\/$/, '')
    this.path = 'repos/' + encodeURIComponent(options.owner) + '/' + encodeURIComponent(options.repository)
    this.clock = options.clock ?? { now: () => new Date().toISOString() }
    this.contract = contract
  }

  static async connect(options: ForgejoOptions): Promise<ForgejoBackend> {
    for (const component of [options.owner, options.repository]) {
      if (!component || /[/\\\u0000-\u0020\u007f]/.test(component) || component === '.' || component === '..') reject('invalid_config', 'Forgejo owner and repository must be individual path components')
    }
    const api = forgejoHttp(options.baseUrl, options.credential)
    const root = new URL(options.baseUrl.endsWith('/') ? options.baseUrl : options.baseUrl + '/')
    const docs = new RemoteHttp({ apiRoot: root.href, credential: options.credential, authorization: 'token' })
    const version = parse(z.looseObject({ version: z.string().min(1) }), (await api.request('GET', 'version')).body).version
    const schema = (await docs.request('GET', 'swagger.v1.json')).body
    return new ForgejoBackend(options, detectForgejoCapabilities(version, schema))
  }

  contractEvidence(): ForgejoContract { return structuredClone(this.contract) }

  capabilities(): BackendCapabilities {
    return structuredClone(this.contract.capabilities)
  }

  get issueWriter() {
    if (!this.contract.issueCreation) return undefined
    return createIssueWriter(this.http, { type: 'forgejo', instance: this.instance, project: this.project }, this.path, this.clock, {
      fromResponse: value => this.task(value), get: ref => this.getTask(ref), list: query => this.listTasks(query),
    })
  }

  private ref(kind: 'issue' | 'pr', id: number, number: number): BackendRef {
    return { type: 'forgejo', instance: this.instance, project: this.project, objectType: kind, nativeId: String(id), nativeNumber: number }
  }

  private locator(input: BackendRef, kind: 'issue' | 'pr'): BackendRef & { nativeNumber: number } {
    const ref = backendRefSchema.parse(input)
    if (ref.type !== 'forgejo' || ref.instance !== this.instance || ref.project !== this.project || ref.objectType !== kind || !ref.nativeNumber) reject('invalid_request', 'Forgejo object requires its configured repository, native id, type and display number')
    return { ...ref, nativeNumber: ref.nativeNumber }
  }

  private task(value: unknown): NativeTask {
    const issue = parse(issueSchema, value)
    if (issue.pull_request !== null) reject('invalid_request', 'Forgejo pull requests must use the PR contract')
    const labels = issue.labels.map(label => ({ id: String(label.id), name: label.name }))
    const observed = { ref: this.ref('issue', issue.id, issue.number), displayNumber: issue.number, title: issue.title, body: issue.body ?? '', state: issue.state, labels }
    return nativeTaskSchema.parse({ ...observed, revision: digest({ ...observed, updatedAt: issue.updated_at }), fetchedAt: this.clock.now() })
  }

  async listTasks(input: NativeQuery): Promise<Page<NativeTask>> {
    if (!this.contract.capabilities.taskQuery) reject('capability_missing', 'Forgejo instance does not expose the supported native Issue contract')
    const query = nativeQuerySchema.parse(input)
    if (query.project.type !== 'forgejo' || query.project.instance !== this.instance || query.project.project !== this.project) reject('invalid_request', 'Forgejo discovery target differs from the configured repository')
    const collection = this.path + '/issues?type=issues&state=' + query.state + '&limit=' + query.limit
    const url = query.cursor === null ? collection : this.http.continuation(query.cursor, collection)
    const response = await this.http.request('GET', url)
    const raw = parse(z.array(z.unknown()).max(query.limit), response.body)
    const items = raw.map(value => parse(issueSchema, value)).filter(issue => issue.pull_request === null).map(issue => this.task(issue))
    const cursor = response.next === null ? null : this.http.continuation(response.next, collection)
    return { items, cursor, hasMore: cursor !== null }
  }

  async getTask(input: BackendRef): Promise<NativeTask> {
    if (!this.contract.capabilities.taskQuery) reject('capability_missing', 'Forgejo instance does not expose the supported native Issue contract')
    const ref = this.locator(input, 'issue')
    const result = this.task((await this.http.request('GET', this.path + '/issues/' + ref.nativeNumber)).body)
    if (result.ref.nativeId !== ref.nativeId || result.ref.nativeNumber !== ref.nativeNumber) reject('remote_conflict', 'Forgejo issue identity changed')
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
    if (this.contract.capabilities.guards.taskClose === 'unsupported') reject('capability_missing', 'Forgejo instance does not expose Issue closure')
    const ref = this.locator(input, 'issue')
    await this.http.request('PATCH', this.path + '/issues/' + ref.nativeNumber, { state: 'closed' }, signal)
  }

  async getPullRequest(input: BackendRef): Promise<NativePullRequest> {
    if (!this.contract.capabilities.pullRequestQuery) reject('capability_missing', 'Forgejo instance does not expose the supported native PR contract')
    const ref = this.locator(input, 'pr')
    const pr = parse(pullSchema, (await this.http.request('GET', this.path + '/pulls/' + ref.nativeNumber)).body)
    if (String(pr.id) !== ref.nativeId || pr.number !== ref.nativeNumber) reject('remote_conflict', 'Forgejo PR identity changed')
    if (!pr.head.repo || !pr.base.repo) reject('capability_missing', 'Forgejo PR repository identity is unavailable')
    if (pr.base.repo.full_name.toLowerCase() !== this.project) reject('remote_conflict', 'Forgejo PR targets another repository')
    const source = { repository: { type: 'forgejo' as const, instance: this.instance, project: pr.head.repo.full_name.toLowerCase(), nativeId: String(pr.head.repo.id) }, ref: 'refs/heads/' + pr.head.ref, oid: pr.head.sha }
    const target = { repository: { type: 'forgejo' as const, instance: this.instance, project: this.project, nativeId: String(pr.base.repo.id) }, ref: 'refs/heads/' + pr.base.ref, oid: pr.base.sha }
    const observed = { ref, displayNumber: pr.number, title: pr.title, sourceBranch: pr.head.ref, targetRef: target.ref, head: pr.head.sha, baseOid: pr.base.sha, draft: pr.draft, state: pr.merged ? 'merged' as const : pr.state, source, target, mergeCommit: pr.merged ? pr.merge_commit_sha : null }
    return nativePullRequestSchema.parse({ ...observed, revision: digest({ ...observed, updatedAt: pr.updated_at }), fetchedAt: this.clock.now() })
  }

  get pullRequestWriter() {
    if (!this.contract.capabilities.pullRequestPublication) return undefined
    return createPullRequestWriter(this.http, { type: 'forgejo', instance: this.instance, project: this.project }, this.path, this.clock, ref => this.getPullRequest(ref))
  }

  get pullRequestMerger() {
    if (!this.contract.capabilities.expectedHeadMerge) return undefined
    return createPullRequestMerger({ type: 'forgejo', instance: this.instance, project: this.project }, this.clock, {
      read: ref => this.getPullRequest(ref),
      merge: async (input, message, signal) => {
        const response = await this.http.request('POST', this.path + '/pulls/' + input.ref.nativeNumber + '/merge', {
          Do: input.method, head_commit_id: input.source.oid, MergeMessageField: message,
          force_merge: false, merge_when_checks_succeed: false, delete_branch_after_merge: false,
        }, signal)
        if (response.status !== 200 && response.status !== 204) reject('service_unavailable', 'Forgejo merge has no synchronous receipt')
        return null
      },
      commit: async oid => {
        const commit = parse(gitCommitSchema, (await this.http.request('GET', this.path + '/git/commits/' + oid)).body)
        return { oid: commit.sha, parents: commit.parents.map(parent => parent.sha), message: commit.commit.message }
      },
    })
  }

  planMutation(_mutation: BackendMutation, _basis: BackendBasis): BackendPlan { reject('capability_missing', 'Forgejo write operations are unavailable until durable publication and capability probes are connected') }
  async execute(_intent: ExternalIntent, _signal?: AbortSignal): Promise<ExternalOutcome> { reject('capability_missing', 'Forgejo execution is unavailable') }
  async inspect(_operation: Operation): Promise<ExternalOutcome> { reject('capability_missing', 'Forgejo reconciliation is unavailable') }
  async getChecks(ref: BackendRef, headInput: Oid, requirement?: RemoteCheckRequirement, base?: Oid): Promise<NativeCheck[]> {
    if (!this.contract.capabilities.checksQuery) reject('capability_missing', 'Forgejo instance does not expose the supported Actions read contract')
    const head = oidSchema.parse(headInput)
    const pr = await this.getPullRequest(ref)
    if (pr.source?.oid !== head || !pr.target || base !== undefined && pr.target.oid !== base || pr.state !== 'open') {
      reject('remote_conflict', 'Forgejo PR differs from the requested open CI revision')
    }
    if (requirement && (requirement.instance !== this.instance || requirement.project !== this.project || requirement.trustedSource.provider !== 'forgejo' || requirement.kind !== 'actions-job')) {
      reject('capability_missing', 'Forgejo CI requirement does not match the configured repository or supported check source')
    }
    return readForgejoChecks(this.http, this.path, pr.target.repository.nativeId, head, this.clock, pr.ref.nativeId, requirement)
  }
}
