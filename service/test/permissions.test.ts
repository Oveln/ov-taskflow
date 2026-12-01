import test from 'node:test'
import assert from 'node:assert/strict'

import { evaluateWindowsAcl } from '../src/server/permissions.ts'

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
