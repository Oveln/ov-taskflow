import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { main, runDoctor } from '../src/cli/main.ts'
import type { CliIO, ToolchainProbe } from '../src/cli/main.ts'
import { repoFixture } from './helpers.ts'

function recorder(): { io: CliIO; out: string[]; err: string[] } {
  const out: string[] = []
  const err: string[] = []
  return { io: { out: (line: string) => out.push(line), err: (line: string) => err.push(line) }, out, err }
}

test('reports_unimplemented_commands_as_explicit_errors', async () => {
  const cases = [['serve'], ['mcp', '--repo', '.']]
  for (const argv of cases) {
    const r = recorder()
    const code = await main(argv, r.io)
    assert.equal(code, 1, `expected failure exit for ${argv.join(' ')}`)
    assert.match(r.err.join('\n'), /not implemented/i)
    assert.deepEqual(r.out, [], `unimplemented ${argv.join(' ')} must not print a success projection`)
  }
})

test('migration_is_explicitly_unsupported', async () => {
  for (const argv of [['migrate', '--dry-run'], ['migrate', '--apply', '--confirm']]) {
    const r = recorder()
    assert.equal(await main(argv, r.io), 1)
    const output = [...r.out, ...r.err].join('\n')
    assert.match(output, /legacy_migration_unsupported/)
    assert.match(output, /Beta/)
    assert.doesNotMatch(output, /"status"\s*:\s*"migrated"/)
    assert.doesNotMatch(output, /taskflow-ledger.*(converted|migrated)/i)
  }
})

test('transfer_and_recover_cli_round_trip', async t => {
  const f = await repoFixture(t, { name: 'cli-handover' })
  const manifestPath = join(f.root, 'handover-manifest.json')

  const init = recorder()
  assert.equal(await main(['init', '--backend', 'local', '--repo', f.root], init.io), 0)
  const create = recorder()
  assert.equal(await main(['task', 'create', '--title', 'CLI handover', '--repo', f.root], create.io), 0)
  assert.equal(JSON.parse(create.out.at(-1)!).ok, true)

  const exported = recorder()
  assert.equal(await main(['transfer', '--export', '--out', manifestPath, '--repo', f.root], exported.io), 0)
  const manifest = JSON.parse(exported.out.at(-1)!)
  assert.equal(manifest.finalTip, f.git(['rev-parse', 'refs/heads/ov-taskflow']))
  assert.equal(existsSync(manifestPath), true)

  const before = recorder()
  assert.equal(await main(['recover', '--repo', f.root], before.io), 0)
  assert.equal(JSON.parse(before.out.at(-1)!).status, 'ready')

  const accepted = recorder()
  assert.equal(await main(['transfer', '--accept', manifestPath, '--repo', f.root], accepted.io), 0)
  assert.equal(JSON.parse(accepted.out.at(-1)!).status, 'accepted')

  const after = recorder()
  assert.equal(await main(['recover', '--repo', f.root], after.io), 0)
  assert.equal(JSON.parse(after.out.at(-1)!).status, 'ready')
})

test('transfer_rejects_missing_option_value', async t => {
  const f = await repoFixture(t, { name: 'cli-option' })
  assert.equal(await main(['init', '--backend', 'local', '--repo', f.root], recorder().io), 0)
  const before = f.git(['rev-parse', 'refs/heads/ov-taskflow'])
  rmSync(join(process.cwd(), '--repo'), { force: true })

  for (const argv of [
    ['transfer', '--export', '--out', '--repo', f.root],
    ['transfer', '--accept', '--repo', f.root],
  ]) {
    const r = recorder()
    assert.equal(await main(argv, r.io), 1)
    assert.match(r.err.join('\n'), /invalid_request|requires a value/)
  }
  assert.equal(existsSync(join(process.cwd(), '--repo')), false)
  assert.equal(f.git(['rev-parse', 'refs/heads/ov-taskflow']), before)
})

test('accepts_supported_toolchain_in_doctor', async () => {
  const r = recorder()
  const probe: ToolchainProbe = { nodeVersion: '24.21.0', gitVersion: () => 'git version 2.56.0.windows.3' }
  assert.equal(await runDoctor(probe, r.io), 0)
  assert.deepEqual(r.err, [])
  const report = r.out.join('\n')
  assert.match(report, /24\.21\.0/)
  assert.match(report, /2\.56\.0/)
})

test('doctor_rejects_unsupported_node_and_old_git', async () => {
  const node24 = { nodeVersion: '24.21.0', gitVersion: () => 'git version 2.56.0' }

  const badNode = recorder()
  assert.equal(await runDoctor({ ...node24, nodeVersion: '20.11.1' }, badNode.io), 1)
  assert.match(badNode.err.join('\n'), /node/i)

  const oddMajor = recorder()
  assert.equal(await runDoctor({ ...node24, nodeVersion: '25.0.0' }, oddMajor.io), 1)

  const oldGit = recorder()
  assert.equal(await runDoctor({ ...node24, gitVersion: () => 'git version 2.30.0' }, oldGit.io), 1)
  assert.match(oldGit.err.join('\n'), /git/i)

  const missingGit = recorder()
  assert.equal(
    await runDoctor(
      {
        ...node24,
        gitVersion: () => {
          throw new Error('git unavailable')
        },
      },
      missingGit.io,
    ),
    1,
  )
})
