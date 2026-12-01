import test from 'node:test'
import assert from 'node:assert/strict'

import { evaluateWindowsAcl, parseWindowsAcl } from '../src/server/permissions.ts'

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
