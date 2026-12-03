import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import type { BranchPublicationExecutor, ProjectTarget, RepositoryIdentity } from '../../contracts/backend.ts'
import { projectTargetSchema } from '../../contracts/backend.ts'
import type { Clock } from '../../contracts/commands.ts'
import type { ExternalOutcome, Oid, Operation } from '../../contracts/model.ts'
import { branchRefSchema, oidSchema } from '../../contracts/model.ts'
import { reject } from '../../domain/review.ts'
import { runGit } from './runner.ts'
import type { GitOptions, GitResult } from './runner.ts'

export const branchPublicationSchema = z.strictObject({
  project: projectTargetSchema,
  taskRef: branchRefSchema,
  targetRef: branchRefSchema,
  baseOid: oidSchema,
  head: oidSchema,
  expectedRemoteHead: oidSchema.nullable(),
})
export type BranchPublication = z.infer<typeof branchPublicationSchema>

export interface PublicationDestination {
  project: ProjectTarget
  url: string
  credential?: () => Promise<{ username: string; password: string }>
  localFixture?: boolean
}

function sameProject(a: ProjectTarget, b: ProjectTarget): boolean {
  return a.type === b.type && a.instance === b.instance && a.project === b.project
}

function destinationUrl(destination: PublicationDestination): URL {
  const url = new URL(destination.url)
  if (url.username || url.password || url.search || url.hash) reject('invalid_config', 'publication URL must exclude credentials, query and fragment')
  if (url.protocol === 'file:' && destination.localFixture && !url.host && !destination.credential) return url
  if (url.protocol !== 'https:' || destination.project.type === 'local' || !destination.credential) reject('invalid_config', 'publication requires an authenticated HTTPS destination')
  const instance = new URL(destination.project.instance)
  const origin = destination.project.type === 'github' ? 'https://github.com' : instance.origin
  const root = destination.project.type === 'github' ? '' : instance.pathname.replace(/\/$/, '')
  if (destination.project.type === 'github' && instance.origin !== 'https://api.github.com' || url.origin !== origin ||
      !url.pathname.startsWith(root + '/') || url.pathname.slice(root.length + 1).toLowerCase() !== destination.project.project.toLowerCase() + '.git') {
    reject('invalid_config', 'publication URL does not identify the configured provider repository')
  }
  return url
}

function readPublication(op: Operation, project: ProjectTarget): BranchPublication {
  const input = branchPublicationSchema.safeParse(op.action?.payload)
  const ref = op.target.nativeRef
  if (!input.success || op.action?.kind !== 'publish_delivery' || op.target.kind !== 'branch' ||
      !ref || ref.objectType !== 'issue' || !sameProject(ref, project) || !sameProject(input.data.project, project)) reject('invalid_request', 'invalid frozen publication identity')
  const publication = input.data
  if (!op.taskKey || publication.taskRef !== 'refs/heads/ov-taskflow-tasks/' + op.taskKey || publication.taskRef !== op.target.branchRef ||
      publication.taskRef === publication.targetRef || publication.targetRef !== op.stamp.targetRef ||
      publication.baseOid !== op.stamp.baseOid || publication.head !== op.stamp.head) reject('invalid_request', 'publication must match its frozen task branch and delivery stamp')
  return publication
}

export function createBranchPublisher(repository: RepositoryIdentity, destination: PublicationDestination, clock: Clock): BranchPublicationExecutor {
  const url = destinationUrl(destination), project = projectTargetSchema.parse(destination.project)
  const outcome = (status: ExternalOutcome['status'], detail: string): ExternalOutcome => ({
    status, evidence: { source: 'git', detail, evidenceLevel: 'operator-attested', observedAt: clock.now() },
  })
  const confirmed = (input: BranchPublication) => outcome('confirmed', 'Remote ref ' + input.taskRef + ' identifies commit ' + input.head)

  async function withTransport<T>(run: (command: (args: string[], useObjects?: boolean) => Promise<GitResult>) => Promise<T>): Promise<T> {
    const directory = await mkdtemp(join(tmpdir(), 'ov-taskflow-publish-'))
    try {
      const config = join(directory, 'empty.conf'), gitDir = join(directory, 'transport.git')
      await writeFile(config, '', { flag: 'wx', mode: 0o600 })
      const env: Record<string, string> = { GIT_CONFIG_GLOBAL: config, GIT_CONFIG_NOSYSTEM: '1', GIT_NO_REPLACE_OBJECTS: '1', GCM_INTERACTIVE: 'Never' }
      const init = await runGit(directory, ['init', '--bare', '--template=', '--object-format=' + repository.objectFormat, gitDir], { env })
      if (init.status !== 0) throw new Error('publication transport initialization failed')
      const isolation = ['-c', 'protocol.allow=never', '-c', 'protocol.' + (url.protocol === 'file:' ? 'file' : 'https') + '.allow=always', '-c', 'http.followRedirects=false', '-c', 'credential.helper=']
      if (destination.credential) {
        const { username, password } = await destination.credential()
        if (!username || !password || /[:\x00-\x1f\x7f]/.test(username) || /[\x00-\x1f\x7f]/.test(password)) throw new Error('invalid publication credential')
        const authorization = 'Authorization: Basic ' + Buffer.from(username + ':' + password).toString('base64')
        Object.assign(env, { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.' + url.href + '.extraHeader', GIT_CONFIG_VALUE_0: authorization })
      }
      const command = (args: string[], useObjects = false) => {
        const options: GitOptions = { maxBytes: 64 * 1024, env: {
          ...env, GIT_DIR: gitDir, ...(useObjects ? { GIT_OBJECT_DIRECTORY: join(repository.commonDir, 'objects') } : {}),
        } }
        return runGit(directory, [...isolation, ...args], options)
      }
      return await run(command)
    } finally { await rm(directory, { recursive: true, force: true }) }
  }

  async function observe(command: (args: string[]) => Promise<GitResult>, refs: string[], needsDefault = false): Promise<{ found: Map<string, Oid>; defaultRef: string | null }> {
    const result = await command(['ls-remote', needsDefault ? '--symref' : '--refs', '--', url.href, ...(needsDefault ? ['HEAD', ...refs] : refs)])
    if (result.status !== 0) throw new Error('remote refs unavailable')
    const found = new Map<string, Oid>()
    let defaultRef: string | null = null
    for (const line of result.stdout.toString('utf8').trimEnd().split(/\r?\n/).filter(Boolean)) {
      const [value, ref, ...rest] = line.split('\t')
      if (needsDefault && ref === 'HEAD' && rest.length === 0 && value?.startsWith('ref: ') && defaultRef === null) {
        defaultRef = branchRefSchema.parse(value.slice('ref: '.length))
        continue
      }
      if (!ref || rest.length || !(refs.includes(ref) || needsDefault && ref === 'HEAD') || found.has(ref)) throw new Error('unexpected remote ref observation')
      found.set(ref, oidSchema.parse(value))
    }
    if (needsDefault && (defaultRef === null || !found.has('HEAD'))) throw new Error('remote default branch could not be established')
    return { found, defaultRef }
  }

  return {
    async verifyBasis(input) {
      if (!sameProject(input.project, project)) return false
      return withTransport(async command => {
        const { found, defaultRef } = await observe(command, [input.taskRef, input.targetRef], true)
        return defaultRef !== input.taskRef && found.get(input.taskRef) === input.head && found.get(input.targetRef) === input.baseOid
      })
    },
    async execute(op, signal) {
      const input = readPublication(op, project)
      if (op.state !== 'in_flight' || op.attempts !== 1 || !op.lease) reject('operation_uncertain', 'publication requires a persisted initial execution claim')
      let attempted = false
      try {
        return await withTransport(async command => {
          const { found: current, defaultRef } = await observe(command, [input.taskRef, input.targetRef], true)
          if (defaultRef === input.taskRef) return outcome('failed', 'Publication would write the remote default branch')
          if (current.get(input.targetRef) !== input.baseOid) return outcome('failed', 'Remote target base moved before publication')
          const previous = current.get(input.taskRef) ?? null
          if (previous === input.head) return confirmed(input)
          if (previous !== input.expectedRemoteHead) return outcome('failed', 'Remote task branch differs from its expected prior head')
          for (const ancestor of new Set([input.baseOid, ...(previous === null ? [] : [previous])])) {
            if ((await command(['merge-base', '--is-ancestor', ancestor, input.head], true)).status !== 0) {
              return outcome('failed', 'Frozen delivery does not extend the required publication history')
            }
          }
          if (signal?.aborted) return outcome('failed', 'Publication cancelled before sending a Git push')
          attempted = true
          try { await command(['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no', '--', url.href, input.head + ':' + input.taskRef], true) }
          catch { /* The remote ref can provide a receipt even if push lost its response. */ }
          const verified = await observe(command, [input.taskRef])
          return verified.found.get(input.taskRef) === input.head ? confirmed(input) : outcome('uncertain', 'Git push was sent; remote task branch does not prove the frozen head')
        })
      } catch {
        return attempted ? outcome('uncertain', 'Git push was sent; remote task branch could not be verified') : outcome('failed', 'Remote publication prerequisites could not be verified before sending a push')
      }
    },
    async inspect(op) {
      const input = readPublication(op, project)
      try {
        return await withTransport(async command => (await observe(command, [input.taskRef])).found.get(input.taskRef) === input.head
          ? confirmed(input) : outcome('uncertain', 'Remote task branch does not prove the frozen head'))
      } catch { return outcome('uncertain', 'Remote task branch could not be inspected') }
    },
  }
}
