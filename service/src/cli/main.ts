#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { readFile, realpath, writeFile } from 'node:fs/promises'
import { git } from '../infrastructure/git/runner.ts'
import { exportHandover, acceptHandover, recoverHandover } from '../migration/handover.ts'
import type { HandoverManifest } from '../migration/handover.ts'
import { locateRepository, currentBranch } from '../infrastructure/git/repository.ts'
import { GitProjectStore, initializeProject } from '../infrastructure/git/store.ts'
import { AppClient } from './client.ts'
import { discoverService, recoverService, startService } from '../server/lifecycle.ts'
import { serveMcpBridge } from '../mcp/stdio.ts'
import { projectQuery } from '../application/query.ts'
import { parseConfig } from '../contracts/config.ts'
import type { ActorContext } from '../contracts/model.ts'
import { join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { setup } from './setup.ts'

export const VERSION = '0.0.1-beta.1'
export const SUPPORTED_NODE_MAJORS: readonly number[] = [24, 26]
export const MINIMUM_GIT: readonly number[] = [2, 31]

export interface CliIO {
  out(line: string): void
  err(line: string): void
}

/** Toolchain facts are injected so doctor can be tested without starting a child process. */
export interface ToolchainProbe {
  nodeVersion: string
  gitVersion(): string | Promise<string>
}

const USAGE = [
  'ov-taskflow <command> [options]',
  '',
  'Commands:',
  '  setup [--repo <dir>] [--skills-dir <dir>]   install skills and print MCP connection configuration',
  '  init   [--backend local|github|forgejo] [--workflow-config <json>]   create the data branch and project configuration',
  '  task create --title <text> [--repo <dir>] [--request-id <id>]',
  '  serve  [--repo <dir>]      run the local service in the foreground',
  '  web    [--repo <dir>]      print a one-use read-only browser link',
  '  mcp    [--repo <dir>]      connect a stdio MCP client to a running service',
  '  status [--repo <dir>]      print the bounded project summary',
  '  doctor [--repo <dir>]      verify the required Node and Git versions',
  '  migrate                    report that legacy ledger migration is unsupported in this Beta',
  '  transfer --export [--out <path>] | --accept <manifest>  export or accept a writer handover manifest',
  '  recover [--repo <dir>]     report handover readiness without claiming ownership',
  '  recover --service [--repo <dir>]   recover runtime records after their owner has exited',
].join('\n')

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parseMajor(version: string): number | null {
  const match = /^(\d+)\./.exec(version)
  return match === null ? null : Number(match[1])
}

function parseGitVersion(output: string): number[] | null {
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(output)
  if (match === null) return null
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? '0')]
}

function isAtLeast(actual: readonly number[], minimum: readonly number[]): boolean {
  for (let index = 0; index < minimum.length; index += 1) {
    const actualPart = actual[index] ?? 0
    const minimumPart = minimum[index] ?? 0
    if (actualPart > minimumPart) return true
    if (actualPart < minimumPart) return false
  }
  return true
}

/**
 * Verify the runtimes the published package promises: Node 24 or 26 (minimum 24.0.0) and Git >= 2.31.
 * Node 25 is not claimed as tested, so it is rejected instead of silently accepted.
 */
export async function runDoctor(probe: ToolchainProbe, io: CliIO): Promise<number> {
  let failures = 0

  const nodeMajor = parseMajor(probe.nodeVersion)
  if (nodeMajor === null || !SUPPORTED_NODE_MAJORS.includes(nodeMajor)) {
    failures += 1
    io.err(`error: node ${probe.nodeVersion} is not supported; this service requires Node ${SUPPORTED_NODE_MAJORS.join(' or ')} (minimum 24.0.0)`)
  } else {
    io.out(`node: ${probe.nodeVersion} (supported)`)
  }

  let gitOutput: string | null = null
  try {
    gitOutput = await probe.gitVersion()
  } catch (error) {
    failures += 1
    io.err(`error: git is not available: ${message(error)}`)
  }

  if (gitOutput !== null) {
    const gitVersion = parseGitVersion(gitOutput)
    if (gitVersion === null) {
      failures += 1
      io.err(`error: could not parse git version output: ${gitOutput}`)
    } else if (!isAtLeast(gitVersion, MINIMUM_GIT)) {
      failures += 1
      io.err(`error: git ${gitVersion.join('.')} is too old; this service requires Git >= ${MINIMUM_GIT.join('.')}`)
    } else {
      io.out(`git: ${gitVersion.join('.')} (supported)`)
    }
  }

  return failures === 0 ? 0 : 1
}

/** Real probes used by the shipped CLI. Git output is read as argv, never through a shell. */
export function defaultToolchainProbe(): ToolchainProbe {
  return {
    nodeVersion: process.versions.node,
    gitVersion: () => git(process.cwd(), ['--version']),
  }
}

function optionValue(values: string[], name: string): string | undefined {
  const index = values.indexOf(name)
  if (index < 0) return undefined
  const value = values[index + 1]
  if (value === undefined || value.startsWith('--')) throw new Error('invalid_request: option ' + name + ' requires a value')
  return value
}

async function migrationCommand(argv: string[], io: CliIO): Promise<number> {
  const command = argv[0]!
  const values = argv.slice(1)
  if (command === 'migrate') {
    // Beta ruling: old taskflow-ledger conversion is dropped. This path reads no ref and changes
    // nothing, and it never prints a migration success projection.
    io.err('error: legacy_migration_unsupported: this Beta ignores refs/heads/taskflow-ledger and does not convert old ledgers; no ref or project data was read or changed')
    return 1
  }
  const repo = await locateRepository(optionValue(values, '--repo') ?? process.cwd())
  if (command === 'transfer') {
    if (values.includes('--export')) {
      const manifest = await exportHandover(repo)
      const out = optionValue(values, '--out')
      if (out !== undefined) await writeFile(out, JSON.stringify(manifest, null, 2) + '\n')
      io.out(JSON.stringify(manifest))
      return 0
    }
    const path = optionValue(values, '--accept')
    if (path === undefined) throw new Error('invalid_request: transfer requires --export or --accept <manifest>')
    io.out(JSON.stringify(await acceptHandover(repo, JSON.parse(await readFile(path, 'utf8')) as HandoverManifest)))
    return 0
  }
  if (command === 'recover') {
    if (values.filter(value => value === '--service').length > 1) throw new Error('invalid_request: duplicate service recovery flag')
    optionsOf(values.filter(value => value !== '--service'), ['--repo'])
    io.out(JSON.stringify(values.includes('--service') ? await recoverService(repo) : await recoverHandover(repo)))
    return 0
  }
  throw new Error('unsupported_command: ' + command)
}

/**
 * Local operator entry point. Unavailable workflow, server and migration stages fail explicitly.
 */
export async function main(argv: string[], io: CliIO): Promise<number> {
  const command = argv[0]

  if (command === undefined || command === 'help' || command === '--help' || command === '-h') {
    io.out(USAGE)
    return 0
  }

  if (command === '--version' || command === '-V') {
    io.out(VERSION)
    return 0
  }

  switch (command) {
    case 'setup':
      try {
        const options = optionsOf(argv.slice(1), ['--repo', '--skills-dir'])
        if (Object.values(options).some(value => value.startsWith('--'))) throw new Error('invalid_request: setup option requires a directory')
        if (await runDoctor(defaultToolchainProbe(), { out: () => {}, err: io.err }) !== 0) return 1
        io.out(JSON.stringify(await setup(options['--repo'] ?? process.cwd(), options['--skills-dir']), null, 2))
        return 0
      } catch (error) { io.err('error: ' + message(error)); return 1 }
    case 'doctor':
      return runDoctor(defaultToolchainProbe(), io)
    case 'init':
    case 'task':
    case 'status':
      try { return await localCommand(argv, io) }
      catch (error) { io.err('error: ' + message(error)); return 1 }
    case 'migrate':
    case 'transfer':
    case 'recover':
      try { return await migrationCommand(argv, io) }
      catch (error) { io.err('error: ' + message(error)); return 1 }
    case 'serve':
      try { return await serveCommand(argv, io) }
      catch (error) { io.err('error: ' + message(error)); return 1 }
    case 'mcp':
      try { return await mcpCommand(argv, io) }
      catch (error) { io.err('error: ' + message(error)); return 1 }
    case 'web':
      try {
        const options = optionsOf(argv.slice(1), ['--repo'])
        const endpoint = await discoverService(await locateRepository(options['--repo'] ?? process.cwd()))
        io.out(await new AppClient(endpoint, process.env.OV_TASKFLOW_CAPABILITY ?? endpoint.controlToken).browserUrl())
        return 0
      } catch (error) { io.err('error: ' + message(error)); return 1 }
    default:
      io.err(`error: unknown command '${command}'`)
      io.err(USAGE)
      return 1
  }
}

const operator: ActorContext = { principalId: 'local-operator', role: 'coordinator', assignmentId: null, scopes: ['*'], evidenceLevel: 'operator-attested', sessionRef: null }
function optionsOf(values: string[], allowed: readonly string[]): Record<string, string> {
  const options: Record<string, string> = {}
  for (let i = 0; i < values.length; i += 2) {
    const key = values[i], value = values[i + 1]
    if (!key || !allowed.includes(key) || value === undefined || Object.hasOwn(options, key)) throw new Error('invalid_request: invalid or duplicate option ' + String(key))
    options[key] = value
  }
  return options
}
async function localCommand(argv: string[], io: CliIO): Promise<number> {
  const command = argv[0]
  const create = command === 'task' && argv[1] === 'create'
  if (command === 'task' && !create) throw new Error('unsupported_command: expected task create')
  const allowed = command === 'init' ? ['--repo', '--backend', '--target', '--owner', '--repository', '--base-url', '--credential-ref', '--workflow-config'] : create ? ['--repo', '--title', '--body', '--request-id'] : ['--repo', '--task', '--cursor', '--limit']
  const options = optionsOf(argv.slice(create ? 2 : 1), allowed)
  const repo = await locateRepository(options['--repo'] ?? process.cwd())
  if (command === 'init') {
    const type = options['--backend'] ?? 'local'
    const hasRemoteOptions = ['--owner', '--repository', '--base-url', '--credential-ref'].some(key => options[key] !== undefined)
    if (type === 'local' && hasRemoteOptions || type === 'github' && options['--base-url'] !== undefined) throw new Error('invalid_config: options do not match the selected backend')
    const credentialRef = options['--credential-ref'] ?? (type === 'github' ? 'gh' : 'git-credential')
    if (type !== 'local' && credentialRef !== 'git-credential' && !(type === 'github' && credentialRef === 'gh')) throw new Error('invalid_config: unsupported local credential helper')
    const backend = type === 'local' ? { type } : {
      type, owner: options['--owner'], repository: options['--repository'], credentialRef,
      ...(type === 'forgejo' ? { baseUrl: options['--base-url'] } : {}),
    }
    if (type === 'forgejo' && (!options['--base-url'] || new URL(options['--base-url']).protocol !== 'https:')) throw new Error('invalid_config: Forgejo requires an HTTPS base URL')
    const target = options['--target'] ?? await currentBranch(repo)
    const workflowPath = options['--workflow-config']
    const workflow: unknown = workflowPath === undefined
      ? { designRequired: true, reviewers: [{ id: 'behavior', focus: '需求、行为与边界' }, { id: 'quality', focus: '代码、测试与回归' }], checks: [{ id: 'test', source: 'local', argv: ['node', '--test'] }], acceptanceRequired: true, maxActiveTasks: 4, maxRepairRounds: 3, minimumDecisionEvidence: 'operator-attested' }
      : JSON.parse(await readFile(workflowPath, 'utf8'))
    const config = parseConfig({ schemaVersion: 1, minimumWriterProtocol: 1, backend, repository: { targetBranch: target }, workflow })
    io.out(JSON.stringify(await initializeProject(repo, config, operator)))
    return 0
  }
  const store = await GitProjectStore.open(repo)
  if (create) {
    const title = options['--title']
    if (!title?.trim()) throw new Error('invalid_request: task create requires --title')
    const requestId = options['--request-id'] ?? randomUUID()
    const service = await startService({ repository: repo })
    try {
      const result = await new AppClient(service).execute({ schemaVersion: 1, requestId, expectedVersion: null, command: { kind: 'task.create', title, body: options['--body'] ?? '', target: null, acceptance: null, policy: null } })
      if (!result.ok) { io.err(JSON.stringify(result)); return 1 }
      io.out(JSON.stringify({ requestId, ...result }))
      return 0
    } finally { await service.stop() }
  }
  const snapshot = await store.read()
  if (options['--task'] !== undefined) {
    const query = { kind: 'status' as const, taskId: Number(options['--task']), cursor: null, limit: 1 }
    const result = snapshot.config.backend.type === 'local'
      ? projectQuery(snapshot, query, operator, Date.now())
      : await (async () => {
        const service = await startService({ repository: repo })
        try { return await new AppClient(service).query(query) }
        finally { await service.stop() }
      })()
    if (!result.ok) { io.err(JSON.stringify(result)); return 1 }
    io.out(JSON.stringify(result))
  } else {
    const offset = Number(options['--cursor'] ?? '0'), limit = Number(options['--limit'] ?? '20')
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid_request: invalid pagination')
    const tasks = Object.values(snapshot.localTasks).sort((a, b) => a.taskId - b.taskId)
    if (snapshot.config.backend.type !== 'local') {
      const registrations = Object.values(snapshot.managedNativeTasks ?? {}).sort((a, b) => a.taskId - b.taskId)
      const items = registrations.slice(offset, offset + limit)
      io.out(JSON.stringify({ projectId: snapshot.project.projectId, tip: snapshot.tip, registrations: items, cursor: offset + items.length < registrations.length ? String(offset + items.length) : null, omittedCount: Math.max(0, registrations.length - offset - items.length) }))
      return 0
    }
    const items = tasks.slice(offset, offset + limit).map(task => projectQuery(snapshot, { kind: 'status', taskId: task.taskId, cursor: null, limit: 1 }, operator, Date.now()))
    io.out(JSON.stringify({ projectId: snapshot.project.projectId, tip: snapshot.tip, items, cursor: offset + items.length < tasks.length ? String(offset + items.length) : null, omittedCount: Math.max(0, tasks.length - offset - items.length) }))
  }
  return 0
}

async function serveCommand(argv: string[], io: CliIO): Promise<number> {
  const options = optionsOf(argv.slice(1), ['--repo', '--port'])
  const port = Number(options['--port'] ?? 0)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid_request: port must be between 0 and 65535')
  const service = await startService({ repository: await locateRepository(options['--repo'] ?? process.cwd()), port })
  io.out(JSON.stringify({ origin: service.origin, projectId: service.projectId, instanceNonce: service.instanceNonce, ownsProcess: service.ownsProcess }))
  if (!service.ownsProcess) return 0
  await new Promise<void>((resolve, reject) => {
    const stop = () => {
      process.off('SIGINT', stop); process.off('SIGTERM', stop)
      void service.stop().then(resolve, reject)
    }
    process.once('SIGINT', stop); process.once('SIGTERM', stop)
  })
  return 0
}

async function mcpCommand(argv: string[], io: CliIO): Promise<number> {
  const options = optionsOf(argv.slice(1), ['--repo'])
  const repository = await locateRepository(options['--repo'] ?? process.cwd())
  const endpoint = await discoverService(repository)
  const credential = process.env.OV_TASKFLOW_CAPABILITY ?? endpoint.controlToken
  const client = new AppClient(endpoint, credential)
  await serveMcpBridge(client, {
    projectId: endpoint.projectId, writerId: endpoint.writerId, actor: await client.identity(),
    pendingDirectory: join(repository.commonDir, 'ov-taskflow', 'bridge'), trustedRoot: repository.worktree,
    onerror: () => io.err('error: MCP transport failed'),
  })
  return 0
}

function processIO(): CliIO {
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  }
}

const invokedPath = process.argv[1]
// npm exposes Unix executables through symlinks, and Windows reports temporary directories as
// 8.3 short paths (RUNNER~1) while Node keeps the invoked spelling in import.meta.url. Resolve
// BOTH sides to their canonical long form before comparing, or the CLI silently does nothing.
if (invokedPath !== undefined) {
  const [invoked, entry] = await Promise.all([
    realpath(resolve(invokedPath)).then(pathToFileURL).then(url => url.href),
    realpath(fileURLToPath(import.meta.url)).then(pathToFileURL).then(url => url.href),
  ])
  if (invoked === entry) process.exitCode = await main(process.argv.slice(2), processIO())
}
