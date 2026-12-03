import type { BackendCapabilities } from '../../contracts/backend.ts'
import { digest } from '../../domain/review.ts'

function at(value: unknown, ...path: string[]): unknown {
  for (const key of path) {
    if (typeof value !== 'object' || value === null || Array.isArray(value) || !Object.hasOwn(value, key)) return undefined
    value = (value as Record<string, unknown>)[key]
  }
  return value
}

export interface ForgejoContract {
  version: string
  openapiDigest: string
  schemaSupportsExpectedHead: boolean
  issueCreation: boolean
  capabilities: BackendCapabilities
}

/** Detect wire shapes separately from stronger conditional mutation guarantees. */
export function detectForgejoCapabilities(version: string, openapi: unknown): ForgejoContract {
  const known = /^16\.\d+\.\d+(?:[+-][0-9A-Za-z.+-]+)?$/.test(version) && at(openapi, 'info', 'version') === version
  const operation = (path: string, method: string, id: string): boolean => at(openapi, 'paths', path, method, 'operationId') === id
  const property = (definition: string, field: string, key: string, value: string): boolean => at(openapi, 'definitions', definition, 'properties', field, key) === value
  const issue = ['id', 'number'].every(field => property('Issue', field, 'type', 'integer')) &&
    ['title', 'body', 'updated_at'].every(field => property('Issue', field, 'type', 'string')) &&
    (property('Issue', 'state', 'type', 'string') || property('Issue', 'state', '$ref', '#/definitions/StateType') && at(openapi, 'definitions', 'StateType', 'type') === 'string') &&
    property('Issue', 'labels', 'type', 'array') && at(openapi, 'definitions', 'Issue', 'properties', 'labels', 'items', '$ref') === '#/definitions/Label'
  const taskQuery = known && issue && operation('/repos/{owner}/{repo}/issues', 'get', 'issueListIssues') && operation('/repos/{owner}/{repo}/issues/{index}', 'get', 'issueGetIssue')
  const createIssue = taskQuery && operation('/repos/{owner}/{repo}/issues', 'post', 'issueCreateIssue') &&
    ['title', 'body'].every(field => property('CreateIssueOption', field, 'type', 'string'))
  const branch = ['ref', 'sha'].every(field => property('PRBranchInfo', field, 'type', 'string')) && property('PRBranchInfo', 'repo', '$ref', '#/definitions/Repository') && property('Repository', 'id', 'type', 'integer') && property('Repository', 'full_name', 'type', 'string')
  const pullRequestQuery = known && branch && operation('/repos/{owner}/{repo}/pulls/{index}', 'get', 'repoGetPullRequest') &&
    ['head', 'base'].every(field => property('PullRequest', field, '$ref', '#/definitions/PRBranchInfo')) && ['draft', 'merged'].every(field => property('PullRequest', field, 'type', 'boolean'))
  const schemaSupportsExpectedHead = known && operation('/repos/{owner}/{repo}/pulls/{index}/merge', 'post', 'repoMergePullRequest') && property('MergePullRequestOption', 'head_commit_id', 'type', 'string')
  const pullRequestPublication = pullRequestQuery && operation('/repos/{owner}/{repo}/pulls', 'get', 'repoListPullRequests') &&
    operation('/repos/{owner}/{repo}/pulls', 'post', 'repoCreatePullRequest') &&
    ['head', 'base', 'title', 'body'].every(field => property('CreatePullRequestOption', field, 'type', 'string'))
  const checksQuery = pullRequestQuery &&
    operation('/repos/{owner}/{repo}/actions/runs', 'get', 'ListActionRuns') &&
    operation('/repos/{owner}/{repo}/actions/runs/{run_id}/jobs', 'get', 'ListActionRunJobs') &&
    ['commit_sha', 'workflow_id'].every(field => property('ActionRun', field, 'type', 'string')) &&
    property('ActionRun', 'repository', '$ref', '#/definitions/Repository') &&
    ['id', 'run_id', 'repo_id'].every(field => property('ActionRunJob', field, 'type', 'integer')) &&
    ['name', 'status'].every(field => property('ActionRunJob', field, 'type', 'string'))
  // This build's head guard was exercised against the controlled Forgejo instance.
  const mergeHead = version === '16.0.6+gitea-1.22.0' && pullRequestQuery && schemaSupportsExpectedHead &&
    property('MergePullRequestOption', 'MergeMessageField', 'type', 'string') &&
    operation('/repos/{owner}/{repo}/git/commits/{sha}', 'get', 'repoGetSingleCommit')
  const closeIssue = taskQuery && operation('/repos/{owner}/{repo}/issues/{index}', 'patch', 'issueEditIssue') &&
    property('EditIssueOption', 'state', 'type', 'string')
  const updateIssue = taskQuery && operation('/repos/{owner}/{repo}/issues/{index}', 'patch', 'issueEditIssue') &&
    ['title', 'body'].every(field => property('EditIssueOption', field, 'type', 'string'))
  return {
    version, openapiDigest: digest(openapi ?? null), schemaSupportsExpectedHead, issueCreation: createIssue,
    capabilities: { taskQuery, taskMutation: createIssue || updateIssue, pullRequestQuery, pullRequestPublication, reviewQuery: false, checksQuery, conditionalUpdate: false, expectedHeadMerge: mergeHead, markerReconcile: createIssue || pullRequestPublication, guards: { taskUpdate: updateIssue ? 'refresh-only' : 'unsupported', taskClose: closeIssue ? 'refresh-only' : 'unsupported', pullRequestUpdate: 'unsupported', mergeHead, mergeTarget: false } },
  }
}
