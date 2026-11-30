#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { git } from '../infrastructure/git/runner.ts'
import { exportHandover, acceptHandover, recoverHandover } from '../migration/handover.ts'
import type { HandoverManifest } from '../migration/handover.ts'
import { locateRepository, currentBranch } from '../infrastructure/git/repository.ts'
import { GitProjectStore, initializeProject } from '../infrastructure/git/store.ts'
import { createLocalTask } from '../backends/local/index.ts'
import { projectQuery } from '../application/query.ts'
import { parseConfig } from '../contracts/config.ts'
import type { ActorContext } from '../contracts/model.ts'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

export const VERSION = '0.1.0'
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
  '  init   [--backend local]   create the data branch and project configuration',
  '  task create --title <text> [--repo <dir>] [--request-id <id>]',
  '  serve  [--repo <dir>]      run the local service in the foreground',
  '  mcp    [--repo <dir>]      connect a stdio MCP client to a running service',
  '  status [--repo <dir>]      print the bounded project summary',
  '  doctor [--repo <dir>]      verify the required Node and Git versions',
  '  migrate                    report that legacy ledger migration is unsupported in this Beta',
  '  transfer --export [--out <path>] | --accept <manifest>  export or accept a writer handover manifest',
  '  recover [--repo <dir>]     report handover readiness without claiming ownership',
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
    io.out(JSON.stringify(await recoverHandover(repo)))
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
    case 'mcp':
      io.err(`error: '${command}' is not implemented in this build; no project, workspace or remote state was changed`)
      io.err('this command is reserved for a later implementation stage')
      return 1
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
  const allowed = command === 'init' ? ['--repo', '--backend', '--target'] : create ? ['--repo', '--title', '--body', '--request-id'] : ['--repo', '--task', '--cursor', '--limit']
  const options = optionsOf(argv.slice(create ? 2 : 1), allowed)
  const repo = await locateRepository(options['--repo'] ?? process.cwd())
  if (command === 'init') {
    if ((options['--backend'] ?? 'local') !== 'local') throw new Error('capability_missing: only local backend is available')
    const target = options['--target'] ?? await currentBranch(repo)
    const config = parseConfig({ schemaVersion: 1, minimumWriterProtocol: 1, backend: { type: 'local' }, repository: { targetBranch: target }, workflow: { designRequired: true, reviewers: [{ id: 'behavior', focus: '需求、行为与边界' }, { id: 'quality', focus: '代码、测试与回归' }], checks: [{ id: 'test', source: 'local', argv: ['node', '--test'] }], acceptanceRequired: true, maxActiveTasks: 4, maxRepairRounds: 3, minimumDecisionEvidence: 'operator-attested' } })
    io.out(JSON.stringify(await initializeProject(repo, config, operator)))
    return 0
  }
  const store = await GitProjectStore.open(repo)
  if (create) {
    const title = options['--title']
    if (!title?.trim()) throw new Error('invalid_request: task create requires --title')
    const requestId = options['--request-id'] ?? randomUUID()
    const result = await createLocalTask(store, { schemaVersion: 1, requestId, expectedVersion: null, command: { kind: 'task.create', title, body: options['--body'] ?? '', target: null, acceptance: null, policy: null } }, operator)
    if (!result.ok) { io.err(JSON.stringify(result)); return 1 }
    io.out(JSON.stringify({ requestId, ...result }))
    return 0
  }
  const snapshot = await store.read()
  if (options['--task'] !== undefined) {
    const result = projectQuery(snapshot, { kind: 'status', taskId: Number(options['--task']), cursor: null, limit: 1 }, operator)
    if (!result.ok) { io.err(JSON.stringify(result)); return 1 }
    io.out(JSON.stringify(result))
  } else {
    const offset = Number(options['--cursor'] ?? '0'), limit = Number(options['--limit'] ?? '20')
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new Error('invalid_request: invalid pagination')
    const tasks = Object.values(snapshot.localTasks).sort((a, b) => a.taskId - b.taskId)
    const items = tasks.slice(offset, offset + limit).map(task => projectQuery(snapshot, { kind: 'status', taskId: task.taskId, cursor: null, limit: 1 }, operator))
    io.out(JSON.stringify({ projectId: snapshot.project.projectId, tip: snapshot.tip, items, cursor: offset + items.length < tasks.length ? String(offset + items.length) : null, omittedCount: Math.max(0, tasks.length - offset - items.length) }))
  }
  return 0
}

function processIO(): CliIO {
  return {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  }
}

const invokedPath = process.argv[1]
if (invokedPath !== undefined && pathToFileURL(resolve(invokedPath)).href === import.meta.url) {
  process.exitCode = await main(process.argv.slice(2), processIO())
}
