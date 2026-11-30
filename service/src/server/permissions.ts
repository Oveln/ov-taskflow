import { spawnSync } from 'node:child_process'
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { reject } from '../domain/review.ts'

/**
 * Credential storage is a local trust boundary. A capability directory must never be writable by a
 * principal that cannot already write the authoritative project root: such a principal can rewrite
 * the Git ledger anyway, while a wider directory would let it forge local authentication records.
 *
 * POSIX: owner-only 0700 directory and 0600 files.
 * Windows: the DACL is read with icacls (argv, file-backed stdio, no shell). Write-capable
 * principals must be the current user, SYSTEM, Administrators, or principals that can already
 * write the explicit trusted project root. The root itself must not be writable by a broad group.
 * We also attempt an owner-only ACL on a directory we just created; this host denies ACL changes,
 * so the inherited DACL is verified instead and the operation fails closed when it is not trusted.
 */
export interface PermissionAssessment {
  private: boolean
  platform: 'posix' | 'windows' | 'other'
  detail: string
}

export interface PermissionOptions {
  /** The authoritative project root whose write principals define the local trust boundary. */
  trustedRoot?: string
}

interface ToolResult {
  status: number | null
  stdout: string
  stderr: string
}

const BROAD_PRINCIPALS: ReadonlySet<string> = new Set([
  'everyone',
  'builtin\\users',
  'nt authority\\authenticated users',
  'nt authority\\interactive',
  'nt authority\\anonymous logon',
  'builtin\\guests',
])

function runTool(executable: string, argv: string[]): ToolResult {
  const directory = mkdtempSync(join(tmpdir(), 'taskflow-perm-'))
  try {
    const out = join(directory, 'out'), err = join(directory, 'err')
    writeFileSync(out, '')
    writeFileSync(err, '')
    const outFd = openSync(out, 'w'), errFd = openSync(err, 'w')
    try {
      const result = spawnSync(executable, argv, { stdio: ['ignore', outFd, errFd], windowsHide: true, timeout: 15_000 })
      return { status: result.status, stdout: readFileSync(out, 'utf8'), stderr: readFileSync(err, 'utf8') }
    } finally {
      closeSync(outFd)
      closeSync(errFd)
    }
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

function isMissing(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT'
}

function posixAssessment(path: string, directory: boolean): PermissionAssessment {
  const stats = statSync(path)
  if (directory ? !stats.isDirectory() : !stats.isFile()) return { private: false, platform: 'posix', detail: 'unexpected filesystem entry type' }
  const forbidden = stats.mode & 0o077
  if (forbidden !== 0) return { private: false, platform: 'posix', detail: 'group/world permissions are ' + (forbidden & 0o777).toString(8) }
  const uid = typeof process.getuid === 'function' ? process.getuid() : null
  if (uid !== null && stats.uid !== uid) return { private: false, platform: 'posix', detail: 'entry is owned by another uid' }
  return { private: true, platform: 'posix', detail: 'owner-only permissions' }
}

interface WindowsIdentity { name: string; sid: string }
let cachedIdentity: WindowsIdentity | null = null

function windowsIdentity(): WindowsIdentity {
  if (cachedIdentity !== null) return cachedIdentity
  const user = runTool('whoami', ['/user'])
  const name = runTool('whoami', [])
  const sid = /S-1-[0-9-]+/u.exec(user.stdout)?.[0]
  const account = name.stdout.trim().split(/\r?\n/u).at(-1)?.trim() ?? ''
  if (user.status !== 0 || name.status !== 0 || sid === undefined || account.length === 0) {
    reject('authorization_required', 'cannot establish the current Windows identity required for private capability storage')
  }
  cachedIdentity = { name: account, sid }
  return cachedIdentity
}

function trustedWindowsPrincipal(principal: string): boolean {
  const identity = windowsIdentity()
  const normalized = principal.trim().toLowerCase()
  return normalized === identity.name.toLowerCase() || normalized === identity.sid.toLowerCase() || normalized === 'nt authority\\system' || normalized === 's-1-5-18' || normalized === 'builtin\\administrators' || normalized === 's-1-5-32-544'
}

const WRITE_RIGHTS: ReadonlySet<string> = new Set(['F', 'M', 'W', 'D', 'DC', 'WD', 'AD', 'DE', 'GA', 'GW'])

function parseWindowsAces(path: string, output: string): { principal: string; flags: string[] }[] {
  const lines = output.replaceAll('\r\n', '\n').split('\n').filter((line) => line.trim().length > 0)
  const aces: { principal: string; flags: string[] }[] = []
  for (let index = 0; index < lines.length; index += 1) {
    let line = lines[index]!.trim()
    if (index === 0) {
      if (!line.toLowerCase().startsWith(path.toLowerCase())) continue
      line = line.slice(path.length).trim()
    }
    const match = /^(.*?):((?:\([^()]*\))+)$/u.exec(line)
    if (match === null) continue
    const principal = match[1]!.trim()
    if (/mandatory label/iu.test(principal)) continue
    const flags = [...match[2]!.matchAll(/\(([^()]*)\)/gu)].map((entry) => entry[1]!)
    if (flags.includes('DENY')) continue
    aces.push({ principal, flags })
  }
  return aces
}

function writePrincipals(path: string): { principals: Set<string>; detail: string } | { principals: null; detail: string } {
  const result = runTool('icacls', [path])
  if (result.status !== 0) return { principals: null, detail: 'icacls could not read ' + path + ': ' + result.stderr.trim() }
  const principals = new Set<string>()
  for (const ace of parseWindowsAces(path, result.stdout)) {
    if (ace.flags.some((flag) => WRITE_RIGHTS.has(flag))) principals.add(ace.principal.trim().toLowerCase())
  }
  return { principals, detail: '' }
}

function windowsAssessment(path: string, trustedRoot: string | undefined): PermissionAssessment {
  if (trustedRoot === undefined) return { private: false, platform: 'windows', detail: 'a trusted project root is required to prove the Windows credential directory boundary' }
  const directory = writePrincipals(path)
  if (directory.principals === null) return { private: false, platform: 'windows', detail: directory.detail }
  if (directory.principals.size === 0) return { private: false, platform: 'windows', detail: 'the credential entry is not writable by the current user' }
  const root = writePrincipals(trustedRoot)
  if (root.principals === null) return { private: false, platform: 'windows', detail: 'cannot verify the trusted project root: ' + root.detail }
  if (root.principals.size === 0) return { private: false, platform: 'windows', detail: 'the trusted project root has no writable principal' }
  for (const principal of root.principals) {
    if (BROAD_PRINCIPALS.has(principal)) return { private: false, platform: 'windows', detail: 'the trusted project root is writable by a broad group (' + principal + ')' }
  }
  const identity = windowsIdentity()
  if (!directory.principals.has(identity.name.toLowerCase()) && !directory.principals.has(identity.sid.toLowerCase())) {
    return { private: false, platform: 'windows', detail: 'the current user cannot write the credential entry' }
  }
  for (const principal of directory.principals) {
    if (trustedWindowsPrincipal(principal)) continue
    if (root.principals.has(principal)) continue
    return { private: false, platform: 'windows', detail: 'principal ' + principal + ' can write the credential store but cannot write the trusted project root' }
  }
  return { private: true, platform: 'windows', detail: 'write access is limited to this user, SYSTEM, Administrators and principals that already control the trusted project root' }
}

function assess(path: string, directory: boolean, options: PermissionOptions): PermissionAssessment {
  try {
    if (process.platform === 'win32') return windowsAssessment(path, options.trustedRoot)
    if (process.platform === 'linux' || process.platform === 'darwin' || process.platform === 'freebsd' || process.platform === 'openbsd') return posixAssessment(path, directory)
    return { private: false, platform: 'other', detail: 'unsupported platform cannot prove private storage' }
  } catch (error) {
    if (isMissing(error)) return { private: false, platform: process.platform === 'win32' ? 'windows' : 'posix', detail: 'the credential entry does not exist' }
    throw error
  }
}

export function assessDirectoryPermissions(path: string, options: PermissionOptions = {}): PermissionAssessment {
  return assess(path, true, options)
}

export function assessFilePermissions(path: string, options: PermissionOptions = {}): PermissionAssessment {
  return assess(path, false, options)
}

function assertAssessment(assessment: PermissionAssessment, what: string): void {
  if (!assessment.private) reject('authorization_required', 'capability ' + what + ' is not private (' + assessment.platform + '): ' + assessment.detail)
}

/** Create a missing directory; an existing directory is validated, never silently trusted or repaired. */
export function ensurePrivateDirectory(directory: string, options: PermissionOptions = {}): void {
  let exists = true
  try {
    lstatSync(directory)
  } catch (error) {
    if (!isMissing(error)) throw error
    exists = false
  }
  if (!exists) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    if (process.platform === 'win32') {
      // Best effort; if the host denies ACL changes the inherited DACL is verified below.
      const identity = windowsIdentity()
      runTool('icacls', [directory, '/inheritance:r', '/grant:r', identity.name + ':(OI)(CI)F'])
    }
  }
  const assessment = assessDirectoryPermissions(directory, options)
  if (!assessment.private) {
    if (!exists) rmSync(directory, { recursive: true, force: true })
    assertAssessment(assessment, 'directory')
  }
}

/** Verify a credential file before reading or trusting it. */
export function assertPrivateFile(path: string, options: PermissionOptions = {}): void {
  assertAssessment(assessFilePermissions(path, options), 'file')
}
