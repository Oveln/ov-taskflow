#!/usr/bin/env node
import { spawnSync } from 'node:child_process'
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
  gitVersion(): string
}

const USAGE = [
  'ov-taskflow <command> [options]',
  '',
  'Commands:',
  '  init   [--backend local]   create the data branch and project configuration',
  '  serve  [--repo <dir>]      run the local service in the foreground',
  '  mcp    [--repo <dir>]      connect a stdio MCP client to a running service',
  '  status [--repo <dir>]      print the bounded project summary',
  '  doctor [--repo <dir>]      verify the required Node and Git versions',
  '  migrate --dry-run          inspect legacy ledger migration',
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
    gitOutput = probe.gitVersion()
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
    gitVersion: () => {
      const result = spawnSync('git', ['--version'], { encoding: 'utf8' })
      if (result.error) throw result.error
      if (result.status !== 0) throw new Error(`git --version exited with status ${String(result.status)}`)
      return result.stdout.trim()
    },
  }
}

/**
 * CLI entry point. Task A1 ships the contract package and toolchain checks only: commands that
 * would mutate state are refused with an explicit error instead of a stub that reports success.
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
    case 'serve':
    case 'mcp':
    case 'status':
    case 'migrate':
      io.err(`error: '${command}' is not implemented in this build; no project, workspace or remote state was changed`)
      io.err('this build ships the configuration and command contracts only')
      return 1
    default:
      io.err(`error: unknown command '${command}'`)
      io.err(USAGE)
      return 1
  }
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
