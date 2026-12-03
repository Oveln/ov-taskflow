import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { spawnSync } from 'node:child_process'
import { installSkills, setup } from '../src/cli/setup.ts'
import { main } from '../src/cli/main.ts'

test('setup_installs_self_contained_skills_and_is_idempotent_without_initializing_a_project', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'taskflow-setup-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const result = await setup(root)
  assert.equal(result.entrySkill, 'taskflow')
  assert.equal(result.skills.length, 5)
  assert.ok(result.installedFiles > 5)
  const body = await readFile(join(result.skillsDir, 'taskflow', 'SKILL.md'), 'utf8')
  for (const [, target] of body.matchAll(/\]\(([^)]+)\)/g)) {
    assert.ok((await readFile(resolve(result.skillsDir, 'taskflow', target!), 'utf8')).includes('name: taskflow-'))
  }
  await assert.rejects(readFile(join(root, '.git', 'HEAD')), { code: 'ENOENT' })
  const again = await setup(root)
  assert.equal(again.installedFiles, 0)
  assert.equal(again.unchangedFiles, result.installedFiles)
  assert.equal(result.mcpConfig.mcpServers.taskflow.command, process.execPath)
  assert.deepEqual(result.mcpConfig.mcpServers.taskflow.args.slice(-3), ['mcp', '--repo', root])
})

test('conflicting_existing_skills_are_preserved_and_preflight_prevents_partial_install', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'taskflow-setup-conflict-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const destination = join(root, 'skills')
  await mkdir(join(destination, 'taskflow-review'), { recursive: true })
  const customized = join(destination, 'taskflow-review', 'SKILL.md')
  await writeFile(customized, 'Existing custom review instructions')
  await assert.rejects(setup(root, destination), /installation_conflict/)
  assert.equal(await readFile(customized, 'utf8'), 'Existing custom review instructions')
  await assert.rejects(readFile(join(destination, 'taskflow', 'SKILL.md')), { code: 'ENOENT' })
})

test('destination_file_conflict_is_rejected', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'taskflow-setup-file-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const destination = join(root, 'occupied')
  await writeFile(destination, 'keep')
  await assert.rejects(installSkills(root, destination), /installation_conflict/)
  assert.equal(await readFile(destination, 'utf8'), 'keep')
})

test('setup_rejects_unknown_and_duplicate_options', async () => {
  for (const args of [['--force', 'yes'], ['--repo', 'a', '--repo', 'b'], ['--skills-dir'], ['--repo', '--unknown']]) {
    const errors: string[] = []
    assert.equal(await main(['setup', ...args], { out: () => assert.fail('unexpected output'), err: line => errors.push(line) }), 1)
    assert.match(errors.join('\n'), /invalid_request/)
  }
})

test('setup_refuses_a_linked_destination_without_writing_to_its_target', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'taskflow-setup-link-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const external = join(root, 'external'), destination = join(root, 'skills')
  await mkdir(external)
  await symlink(external, destination, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(setup(root, destination), /installation_conflict.*symbolic link/)
  await assert.rejects(readFile(join(external, 'taskflow', 'SKILL.md')), { code: 'ENOENT' })
})

test('cli_runs_through_the_file_symlink_used_by_npm_on_unix', async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'taskflow-cli-link-')))
  t.after(() => rm(root, { recursive: true, force: true }))
  const entry = join(root, 'ov-taskflow')
  try { await symlink(fileURLToPath(new URL('../src/cli/main.ts', import.meta.url)), entry, 'file') }
  catch (error) {
    if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') { t.skip('file symlinks require Windows developer mode or privilege'); return }
    throw error
  }
  const result = spawnSync(process.execPath, [entry, '--version'], { encoding: 'utf8', windowsHide: true })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout.trim(), '0.0.1-beta.1')
})
