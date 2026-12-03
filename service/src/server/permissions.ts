import { spawnSync } from 'node:child_process'
import { closeSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, toNamespacedPath } from 'node:path'
import { z } from 'zod'

import { reject } from '../domain/review.ts'

/**
 * Credential storage is a local trust boundary. A capability directory must never be writable by a
 * principal that cannot already write the authoritative project root: such a principal can rewrite
 * the Git ledger anyway, while a wider directory could let it forge local authentication records.
 *
 * POSIX: owner-only 0700 directory and 0600 files.
 * Windows: .NET reads the DACL as numeric SID/mask records through file-backed UTF-8 JSON.
 * Write-capable principals must be the current user, SYSTEM,
 * Administrators, or principals that can already write the explicit trusted project root. Any
 * unknown right, malformed ACE or unparsable entry fails closed (never silently cleared).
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

export interface WindowsAclIdentity {
  name: string
  sid: string
}

export interface ParsedAce {
  principal: string
  rights: string[]
  deny: boolean
}

export interface AclParseResult {
  aces: ParsedAce[]
  error: string | null
}

export interface WindowsAclEvaluationInput {
  directoryPath: string
  directoryAcl: string
  rootPath: string
  rootAcl: string
  identity: WindowsAclIdentity
}

interface ToolResult {
  status: number | null
  stdout: string
  stderr: string
}

const BROAD_PRINCIPALS: ReadonlySet<string> = new Set([
  'everyone', 's-1-1-0',
  'builtin\\users', 's-1-5-32-545',
  'nt authority\\authenticated users', 's-1-5-11',
  'nt authority\\interactive', 's-1-5-4',
  'nt authority\\anonymous logon', 's-1-5-7',
  'builtin\\guests', 's-1-5-32-546',
])

/** Parenthesised ACE markers, never rights. */
const ACE_FLAGS: ReadonlySet<string> = new Set(['I', 'OI', 'CI', 'IO', 'NP', 'DENY', 'ID'])

/**
 * Rights that can create/modify/replace content, change the DACL or change the owner. Includes the
 * compact aliases icacls prints and long explanatory aliases used by some hosts.
 */
const WRITE_RIGHTS: ReadonlySet<string> = new Set([
  'F', 'M', 'W', 'D', 'DC', 'WD', 'AD', 'WA', 'WO', 'WDAC', 'GA', 'GW', 'WEA', 'DE', 'DS', 'DT', 'SD',
  'FULL', 'MODIFY', 'WRITE', 'DELETE', 'DELETECHILD', 'WRITEDATA', 'APPENDDATA', 'WRITEATTRIBUTES',
  'WRITEEA', 'WRITEOWNER', 'WRITEDAC', 'GENERICALL', 'GENERICWRITE',
])

/** Known non-write rights; everything outside both sets fails closed. */
const NON_WRITE_RIGHTS: ReadonlySet<string> = new Set([
  'N', 'R', 'RX', 'X', 'S', 'RD', 'RC', 'RA', 'REA', 'AS', 'GR', 'GE', 'MA', 'NW',
  'READ', 'EXECUTE', 'SYNCHRONIZE', 'READDATA', 'READCONTROL', 'READATTRIBUTES', 'READ_EA',
  'MAXIMUM_ALLOWED', 'NO_ACCESS',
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

let cachedIdentity: WindowsAclIdentity | null = null

function windowsIdentity(): WindowsAclIdentity {
  if (cachedIdentity !== null) return cachedIdentity
  const user = runTool('whoami', ['/user'])
  const sid = /S-1-[0-9-]+/u.exec(user.stdout)?.[0]
  if (user.status !== 0 || sid === undefined) {
    reject('authorization_required', 'cannot establish the current Windows identity required for private capability storage')
  }
  cachedIdentity = { name: sid, sid }
  return cachedIdentity
}

function normalizePrincipal(principal: string): string {
  return principal.trim().replace(/^\*/u, '').toLowerCase()
}

function trustedWindowsPrincipal(principal: string, identity: WindowsAclIdentity): boolean {
  const normalized = normalizePrincipal(principal)
  return normalized === normalizePrincipal(identity.name) || normalized === normalizePrincipal(identity.sid) ||
    normalized === 'nt authority\\system' || normalized === 's-1-5-18' ||
    normalized === 'builtin\\administrators' || normalized === 's-1-5-32-544'
}

function classifyToken(token: string): 'flag' | 'write' | 'nonwrite' | 'unknown' {
  const upper = token.trim().toUpperCase()
  if (upper.length === 0) return 'unknown'
  if (ACE_FLAGS.has(upper)) return 'flag'
  if (WRITE_RIGHTS.has(upper)) return 'write'
  if (NON_WRITE_RIGHTS.has(upper)) return 'nonwrite'
  return 'unknown'
}

function sameEntryPath(line: string, path: string): { matched: boolean; rest: string } {
  const trimmedLine = line.trim()
  const trimmedPath = path.trim()
  if (!trimmedLine.toLowerCase().startsWith(trimmedPath.toLowerCase())) return { matched: false, rest: '' }
  const rest = trimmedLine.slice(trimmedPath.length)
  if (rest.length > 0 && !/^\s/u.test(rest)) return { matched: false, rest: '' }
  return { matched: true, rest: rest.trim() }
}

/** icacls prints exactly these summary records; anything else that is not an ACE must fail closed. */
const ACL_FOOTERS: readonly RegExp[] = [
  /^Successfully processed \d+ files?(?:; Failed processing \d+ files?)?\.?$/iu,
  /^Failed processing \d+ files?\.?$/iu,
]

function isAclFooter(line: string): boolean {
  return ACL_FOOTERS.some((pattern) => pattern.test(line.trim()))
}

/**
 * Parse one icacls output. Only blank lines, the echoed path/header line and icacls summary footers
 * are ignorable; every other line must be a well-formed ACE. Parenthesised tokens are markers or
 * comma-separated concrete rights; unknown tokens, malformed lines and unparsable principals make
 * the whole output an error so callers fail closed instead of trusting a partially understood DACL.
 */
export function parseWindowsAcl(path: string, output: string): AclParseResult {
  const lines = output.replaceAll('\r\n', '\n').split('\n')
  if (lines.every((line) => line.trim().length === 0)) return { aces: [], error: 'ACL output is empty' }
  const aces: ParsedAce[] = []
  let headerSeen = false
  for (const raw of lines) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    let line: string
    if (!headerSeen) {
      headerSeen = true
      const echo = sameEntryPath(trimmed, path)
      if (!echo.matched) return { aces: [], error: 'ACL output does not start with the requested path' }
      if (echo.rest.length === 0) continue
      line = echo.rest
    } else {
      if (isAclFooter(trimmed)) continue
      line = trimmed
    }
    const match = /^(.*?):((?:\([^()]*\))+)$/u.exec(line)
    if (match === null) return { aces: [], error: 'unparsable ACL entry: ' + line }
    const principal = match[1]!.trim()
    if (principal.length === 0) return { aces: [], error: 'ACL entry has no principal' }
    const rights: string[] = []
    let deny = false
    for (const group of match[2]!.matchAll(/\(([^()]*)\)/gu)) {
      for (const token of group[1]!.split(',')) {
        const classification = classifyToken(token)
        if (classification === 'unknown') return { aces: [], error: 'unrecognised ACE right: ' + token.trim() }
        if (classification === 'flag') {
          if (token.trim().toUpperCase() === 'DENY') deny = true
          continue
        }
        if (classification === 'write') rights.push(token.trim().toUpperCase())
      }
    }
    aces.push({ principal, rights, deny })
  }
  return { aces, error: null }
}

function writePrincipalsFromAces(aces: ParsedAce[]): Set<string> {
  const principals = new Set<string>()
  for (const ace of aces) {
    if (ace.deny) continue
    if (ace.rights.length > 0) principals.add(normalizePrincipal(ace.principal))
  }
  return principals
}

/** Pure evaluation used by the store and by focused permission tests. */
export function evaluateWindowsAcl(input: WindowsAclEvaluationInput): PermissionAssessment {
  const directory = parseWindowsAcl(input.directoryPath, input.directoryAcl)
  if (directory.error !== null) return { private: false, platform: 'windows', detail: 'cannot parse credential ACL: ' + directory.error }
  const root = parseWindowsAcl(input.rootPath, input.rootAcl)
  if (root.error !== null) return { private: false, platform: 'windows', detail: 'cannot parse trusted-root ACL: ' + root.error }
  const directoryWriters = writePrincipalsFromAces(directory.aces)
  const rootWriters = writePrincipalsFromAces(root.aces)
  return evaluateWindowsWriters(directoryWriters, rootWriters, input.identity)
}

function evaluateWindowsWriters(directoryWriters: Set<string>, rootWriters: Set<string>, identity: WindowsAclIdentity): PermissionAssessment {
  if (directoryWriters.size === 0) return { private: false, platform: 'windows', detail: 'the credential entry is not writable by the current user' }
  if (rootWriters.size === 0) return { private: false, platform: 'windows', detail: 'the trusted project root has no writable principal' }
  for (const principal of rootWriters) {
    if (BROAD_PRINCIPALS.has(principal)) return { private: false, platform: 'windows', detail: 'the trusted project root is writable by a broad group (' + principal + ')' }
  }
  if (!directoryWriters.has(normalizePrincipal(identity.name)) && !directoryWriters.has(normalizePrincipal(identity.sid))) {
    return { private: false, platform: 'windows', detail: 'the current user cannot write the credential entry' }
  }
  for (const principal of directoryWriters) {
    if (trustedWindowsPrincipal(principal, identity)) continue
    if (rootWriters.has(principal)) continue
    return { private: false, platform: 'windows', detail: 'principal ' + principal + ' can write the credential store but cannot write the trusted project root' }
  }
  return { private: true, platform: 'windows', detail: 'write access is limited to this user, SYSTEM, Administrators and principals that already control the trusted project root' }
}

const sidSchema = z.string().regex(/^S-1-[0-9]+(?:-[0-9]+)+$/i)
const accessRuleSchema = z.strictObject({ sid: sidSchema, mask: z.number().int().min(0).max(0xffffffff), deny: z.boolean() })
const windowsSecuritySchema = z.strictObject({ sid: sidSchema, directory: z.array(accessRuleSchema), root: z.array(accessRuleSchema) })
type WindowsSecurity = z.infer<typeof windowsSecuritySchema>

/** Numeric masks avoid translated group names, footer text and console code pages. */
export function evaluateWindowsSecurity(input: WindowsSecurity): PermissionAssessment {
  const parsed = windowsSecuritySchema.safeParse(input)
  if (!parsed.success) return { private: false, platform: 'windows', detail: 'invalid numeric ACL records' }
  // File-specific rights, standard rights, ACCESS_SYSTEM_SECURITY, MAXIMUM_ALLOWED and generic rights.
  const known = 0xf31f01ff, write = 0x520d0156
  const writers = (rules: WindowsSecurity['directory']): Set<string> | null => {
    if (rules.some(rule => (rule.mask & ~known) !== 0)) return null
    return new Set(rules.filter(rule => !rule.deny && (rule.mask & write) !== 0).map(rule => normalizePrincipal(rule.sid)))
  }
  const directory = writers(parsed.data.directory), root = writers(parsed.data.root)
  if (!directory || !root) return { private: false, platform: 'windows', detail: 'unknown numeric ACL right' }
  return evaluateWindowsWriters(directory, root, { name: parsed.data.sid, sid: parsed.data.sid })
}

function windowsAssessment(path: string, trustedRoot: string | undefined): PermissionAssessment {
  if (trustedRoot === undefined) return { private: false, platform: 'windows', detail: 'a trusted project root is required to prove the Windows credential directory boundary' }
  // Windows PowerShell's .NET Framework security APIs require an extended path
  // for files beyond MAX_PATH. Keep both sides of the ACL comparison canonical.
  const paths = Buffer.from(JSON.stringify([toNamespacedPath(path), toNamespacedPath(trustedRoot)]), 'utf8').toString('base64')
  const script = `$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
$paths=ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${paths}')))
function Read-Rules([string]$literalPath) {
  $acl=if([IO.Directory]::Exists($literalPath)){[IO.Directory]::GetAccessControl($literalPath)}else{[IO.File]::GetAccessControl($literalPath)}
  foreach($rule in $acl.Access) {
    [pscustomobject]@{sid=$rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value;mask=([long]$rule.FileSystemRights -band 4294967295);deny=($rule.AccessControlType -eq 'Deny')}
  }
}
$result=[pscustomobject]@{sid=[Security.Principal.WindowsIdentity]::GetCurrent().User.Value;directory=@(Read-Rules $paths[0]);root=@(Read-Rules $paths[1])}
[Console]::Out.Write(($result | ConvertTo-Json -Depth 6 -Compress))`
  const output = runTool('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')])
  if (output.status !== 0) return { private: false, platform: 'windows', detail: 'cannot read numeric ACL records' }
  const parsed = windowsSecuritySchema.safeParse(JSON.parse(output.stdout.replace(/^\uFEFF/, '')))
  if (!parsed.success) return { private: false, platform: 'windows', detail: 'cannot parse numeric ACL records' }
  return evaluateWindowsSecurity(parsed.data)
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
      runTool('icacls', [directory, '/inheritance:r', '/grant:r', '*' + identity.sid + ':(OI)(CI)F'])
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
