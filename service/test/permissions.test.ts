import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join, toNamespacedPath } from 'node:path'

import { assessDirectoryPermissions, assessFilePermissions, evaluateWindowsAcl, evaluateWindowsSecurity, parseWindowsAcl } from '../src/server/permissions.ts'
import { privateDirectoryFixture } from './helpers.ts'
import { fileProcess } from './process-fixture.ts'

const identity = { name: 'review-host\\review-user', sid: 'S-1-5-21-1-2-3-1001' }
const trustedRoot = 'C:\\trusted'
const directory = 'C:\\trusted\\capabilities'
const rootAcl = trustedRoot + ' ' + identity.name + ':(F)\n'

function acl(entries: string): string {
  return directory + ' ' + identity.name + ':(F)\n' + entries + '\n'
}

function assess(entries: string, root = rootAcl) {
  return evaluateWindowsAcl({ directoryPath: directory, directoryAcl: acl(entries), rootPath: trustedRoot, rootAcl: root, identity })
}

test('windows_acl_composite_and_control_rights_are_write_capable', () => {
  for (const rights of ['WD,AD', 'WD,WA,AD', 'WDAC', 'WO', 'W', 'M', 'F', 'GA', 'GW', 'D', 'DC', 'WA']) {
    const result = assess('Everyone:(' + rights + ')\n')
    assert.equal(result.private, false, rights + ' must not be private: ' + result.detail)
  }
})

test('windows_acl_inheritance_markers_never_hide_rights', () => {
  for (const suffix of ['(I)(WD,AD)', '(I)(OI)(CI)(WD,AD)', '(I)(OI)(CI)(WDAC)', '(I)(WO)', '(IO)(NP)(WD,AD)']) {
    const result = assess('Everyone:' + suffix + '\n')
    assert.equal(result.private, false, suffix + ' must not be private: ' + result.detail)
  }
})

test('windows_acl_sid_mixed_case_and_deny_handling', () => {
  assert.equal(assess('*S-1-1-0:(wd,ad)\n').private, false)
  assert.equal(assess('S-1-1-0:(WDAC)\n').private, false)
  const deny = assess('Everyone:(DENY)(F)\n')
  assert.equal(deny.private, true, deny.detail)
})

test('windows_acl_unknown_malformed_or_unresolved_principals_fail_closed', () => {
  assert.equal(assess('Everyone:(ZZ)\n').private, false)
  assert.equal(assess('Everyone:(W\n').private, false)
  assert.equal(assess(':(F)\n').private, false)
  assert.equal(assess('S-1-5-21-999-1-2-3-1001:(F)\n').private, false)
})

test('windows_acl_trusted_root_boundary_is_retained', () => {
  const sid = 'S-1-5-21-777-1-2-3-1001'
  const root = trustedRoot + ' ' + identity.name + ':(F)\n' + sid + ':(F)\n'
  const result = evaluateWindowsAcl({ directoryPath: directory, directoryAcl: acl(sid + ':(F)\n'), rootPath: trustedRoot, rootAcl: root, identity })
  assert.equal(result.private, true, result.detail)
  const broadRoot = trustedRoot + ' ' + identity.name + ':(F)\nEveryone:(F)\n'
  assert.equal(assess(sid + ':(F)\n', broadRoot).private, false)
})
function rawAcl(entries: string, footer = 'Successfully processed 1 files; Failed processing 0 files'): string {
  return directory + ' ' + identity.name + ':(F)\n' + entries + '\n' + footer + '\n'
}

function assessRaw(entries: string, footer?: string) {
  return evaluateWindowsAcl({ directoryPath: directory, directoryAcl: rawAcl(entries, footer), rootPath: trustedRoot, rootAcl, identity })
}

test('windows_acl_non_ace_lines_fail_closed', () => {
  assert.equal(assessRaw('Everyone:W\n').private, false, 'a bare W right is not a silently ignorable line')
  assert.equal(assessRaw('Everyone:F\n').private, false, 'a bare F right is not a silently ignorable line')
  assert.equal(assessRaw('this is not an ACL record\n').private, false, 'arbitrary text must be an error')
  assert.equal(assessRaw('Everyone:(F)\nmalformed (W\n').private, false, 'a malformed line after a valid ACE must fail closed')
  const parsed = parseWindowsAcl(directory, rawAcl('Everyone:W\n'))
  assert.ok(parsed.error, 'the parser reports an error instead of skipping the record')
})

test('windows_acl_realistic_complete_output_is_still_private', () => {
  const output = [
    directory + ' ' + identity.name + ':(F)',
    '                                   Everyone:(I)(RX)',
    '                                   NT AUTHORITY\\SYSTEM:(I)(F)',
    'Successfully processed 1 files; Failed processing 0 files',
  ].join('\n') + '\n'
  const result = evaluateWindowsAcl({ directoryPath: directory, directoryAcl: output, rootPath: trustedRoot, rootAcl, identity })
  assert.equal(result.private, true, result.detail)
  const withoutFooter = evaluateWindowsAcl({ directoryPath: directory, directoryAcl: output.split('\n').slice(0, 3).join('\n') + '\n', rootPath: trustedRoot, rootAcl, identity })
  assert.equal(withoutFooter.private, true, withoutFooter.detail)
})

test('windows_acl_empty_or_blank_output_is_never_private', () => {
  const empty = evaluateWindowsAcl({ directoryPath: directory, directoryAcl: '', rootPath: trustedRoot, rootAcl, identity })
  assert.equal(empty.private, false)
  assert.ok(empty.detail.length > 0)
  const blank = evaluateWindowsAcl({ directoryPath: directory, directoryAcl: '   \n\t\n', rootPath: trustedRoot, rootAcl, identity })
  assert.equal(blank.private, false)
})

test('numeric_windows_acl_keeps_broad_write_unknown_right_and_owner_boundaries', () => {
  const owner = { sid: identity.sid, mask: 0x1f01ff, deny: false }
  const secure = { sid: identity.sid, directory: [owner], root: [owner] }
  assert.equal(evaluateWindowsSecurity(secure).private, true)
  for (const mask of [0x2, 0x4, 0x10, 0x40, 0x100, 0x10000, 0x40000, 0x80000, 0x10000000, 0x40000000, 0x02000000]) {
    const broad = { sid: 'S-1-1-0', mask, deny: false }
    assert.equal(evaluateWindowsSecurity({ ...secure, directory: [owner, broad] }).private, false, 'broad write mask ' + mask.toString(16))
    assert.equal(evaluateWindowsSecurity({ ...secure, root: [owner, broad] }).private, false, 'broad root write mask ' + mask.toString(16))
  }
  assert.equal(evaluateWindowsSecurity({ ...secure, directory: [owner, { sid: 'S-1-1-0', mask: 0x120089, deny: false }] }).private, true)
  assert.equal(evaluateWindowsSecurity({ ...secure, directory: [owner, { sid: 'S-1-1-0', mask: 0x200, deny: false }] }).private, false)
  assert.equal(evaluateWindowsSecurity({ ...secure, directory: [{ ...owner, sid: 'S-1-5-18' }] }).private, false)
  assert.equal(evaluateWindowsSecurity({ ...secure, directory: [owner, { sid: 'S-1-1-0', mask: 0x1f01ff, deny: true }] }).private, true)
})

/** Mutate only a newly created fixture or one of its entries, including paths beyond MAX_PATH. */
function fixtureAcl(path: string, privateRoot: boolean): void {
  const encodedPath = Buffer.from(toNamespacedPath(path), 'utf8').toString('base64')
  const script = `$ErrorActionPreference='Stop'
$path=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedPath}'))
${privateRoot ? `
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetAccessRuleProtection($true,$false)
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$rule=[Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit,ObjectInherit','None','Allow')
$acl.AddAccessRule($rule)
[IO.Directory]::SetAccessControl($path,$acl)` : `
$isDirectory=[IO.Directory]::Exists($path)
$acl=if($isDirectory){[IO.Directory]::GetAccessControl($path)}else{[IO.File]::GetAccessControl($path)}
$sid=[Security.Principal.SecurityIdentifier]::new('S-1-5-11')
$rule=[Security.AccessControl.FileSystemAccessRule]::new($sid,'Write','None','None','Allow')
$acl.AddAccessRule($rule)
if($isDirectory){[IO.Directory]::SetAccessControl($path,$acl)}else{[IO.File]::SetAccessControl($path,$acl)}`}
`
  const result = fileProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], process.cwd())
  assert.equal(result.status, 0, 'fixture ACL configuration failed: ' + result.stderr)
}

function longCredentialFixture(t: TestContext) {
  const root = privateDirectoryFixture(t, 'long-acl')
  // The checkout may inherit broad write grants on hosted runners. Protect only this fresh root
  // before creating descendants, rather than depending on the host's inherited DACL.
  fixtureAcl(root, true)
  const directory = join(root, 'nested-' + 'p'.repeat(100), 'credentials-' + 'q'.repeat(90))
  const file = join(directory, 'credential-' + 'r'.repeat(64) + '.json')
  mkdirSync(directory, { recursive: true })
  writeFileSync(file, '{}')
  assert.ok(file.length > 260)
  for (const assessment of [assessDirectoryPermissions(directory, { trustedRoot: root }), assessFilePermissions(file, { trustedRoot: root })]) {
    assert.equal(assessment.private, true, assessment.detail)
  }
  return { root, directory, file }
}

test('Windows numeric ACL inspection reads a credential beyond MAX_PATH', { skip: process.platform !== 'win32' }, t => {
  longCredentialFixture(t)
})

for (const entry of ['root', 'directory', 'file'] as const) {
  test('Windows long-path ACL rejects real broad write on ' + entry, { skip: process.platform !== 'win32' }, t => {
    const fixture = longCredentialFixture(t)
    // No inheritance flags: root and entry cases exercise their respective boundaries separately.
    fixtureAcl(fixture[entry], false)
    const assessments = entry === 'root'
      ? [assessDirectoryPermissions(fixture.directory, { trustedRoot: fixture.root }), assessFilePermissions(fixture.file, { trustedRoot: fixture.root })]
      : [entry === 'directory' ? assessDirectoryPermissions(fixture.directory, { trustedRoot: fixture.root }) : assessFilePermissions(fixture.file, { trustedRoot: fixture.root })]
    for (const assessment of assessments) {
      assert.equal(assessment.private, false, assessment.detail)
      assert.match(assessment.detail, entry === 'root' ? /trusted project root is writable by a broad group/i : /can write the credential store but cannot write the trusted project root/i)
      assert.match(assessment.detail, /s-1-5-11/i)
    }
  })
}
