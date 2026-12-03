import { readFile, writeFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { createBackendRegistry } from '../src/backends/remote/registry.ts'
import { remoteProjectOf } from '../src/contracts/config.ts'
import { oidSchema } from '../src/contracts/model.ts'

function required() {
  return Object.assign(new Error('an explicit test target manifest is required'), { code: 'test_target_required' })
}

const component = value => typeof value === 'string' && /^[A-Za-z0-9_.-]+$/.test(value) && !['.', '..'].includes(value)
const nativeId = value => typeof value === 'string' && /^[1-9][0-9]*$/.test(value)
const validObject = value => value && nativeId(value.id) && Number.isSafeInteger(value.number) && value.number > 0

export function parseTarget(provider, input) {
  if (!input || input.provider !== provider || input.purpose !== 'dedicated-taskflow-test' ||
      !component(input.owner) || !component(input.repository) || !validObject(input.issue) || !validObject(input.pullRequest) ||
      !['open', 'closed'].includes(input.issue.state) || !['open', 'closed', 'merged'].includes(input.pullRequest.state) ||
      !oidSchema.safeParse(input.pullRequest.head).success || !oidSchema.safeParse(input.pullRequest.base).success) throw required()
  const config = { type: provider, owner: input.owner, repository: input.repository, credentialRef: input.credentialRef }
  if (provider === 'github') {
    if (!['gh', 'git-credential'].includes(config.credentialRef) || input.baseUrl !== undefined) throw required()
  } else if (provider === 'forgejo') {
    let url
    try { url = new URL(input.baseUrl) } catch { throw required() }
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || config.credentialRef !== 'git-credential') throw required()
    config.baseUrl = url.href.replace(/\/$/, '')
  } else throw required()
  return { config, issue: input.issue, pullRequest: input.pullRequest }
}

/** Check frozen native identities with the same adapters as the daemon. */
export async function observeTarget(target, connect = config => createBackendRegistry(config, { now: () => new Date().toISOString() }).get(config.type)) {
  const backend = await connect(target.config)
  const project = remoteProjectOf(target.config)
  const ref = (objectType, item) => ({ ...project, objectType, nativeId: item.id, nativeNumber: item.number })
  const issue = await backend.getTask(ref('issue', target.issue))
  const pull = await backend.getPullRequest?.(ref('pr', target.pullRequest))
  if (issue.ref.nativeId !== target.issue.id || issue.displayNumber !== target.issue.number || issue.state !== target.issue.state ||
      !pull || pull.ref.nativeId !== target.pullRequest.id || pull.displayNumber !== target.pullRequest.number ||
      pull.head !== target.pullRequest.head || pull.baseOid !== target.pullRequest.base || pull.state !== target.pullRequest.state ||
      pull.target?.repository.project !== project.project || !pull.source) {
    throw Object.assign(new Error('native evidence does not match the pinned fixture'), { code: 'remote_conflict' })
  }
  const contract = typeof backend.contractEvidence === 'function' ? backend.contractEvidence() : null
  return {
    schemaVersion: 1, status: 'observed', scope: 'read-only', project, observedAt: issue.fetchedAt,
    issue: { id: issue.ref.nativeId, number: issue.displayNumber, state: issue.state },
    pullRequest: { id: pull.ref.nativeId, number: pull.displayNumber, state: pull.state, head: pull.head, base: pull.baseOid, mergeCommit: pull.mergeCommit ?? null },
    contract: contract && { version: contract.version, openapiDigest: contract.openapiDigest },
    capabilities: backend.capabilities(),
  }
}

export async function runIntegration(argv, { env = process.env, connect } = {}) {
  const [provider, extra] = argv.filter(item => item !== '--')
  if (extra || !['github', 'forgejo'].includes(provider) || !env.OV_TASKFLOW_INTEGRATION_TARGET) throw required()
  const target = parseTarget(provider, JSON.parse(await readFile(env.OV_TASKFLOW_INTEGRATION_TARGET, 'utf8')))
  const receipt = await observeTarget(target, connect)
  if (env.OV_TASKFLOW_INTEGRATION_RECEIPT) {
    await writeFile(env.OV_TASKFLOW_INTEGRATION_RECEIPT, JSON.stringify(receipt, null, 2) + '\n', { flag: 'wx' })
  }
  return receipt
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try { console.log(JSON.stringify(await runIntegration(process.argv.slice(2)))) }
  catch (error) {
    const code = ['test_target_required', 'remote_conflict', 'authorization_required', 'capability_missing'].includes(error?.code) ? error.code : 'integration_unavailable'
    console.error(JSON.stringify({ status: code === 'test_target_required' ? 'not-run' : 'failed', code }))
    process.exitCode = code === 'test_target_required' ? 2 : 1
  }
}
