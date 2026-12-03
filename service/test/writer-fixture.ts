import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { GitProjectStore } from '../src/infrastructure/git/store.ts'
import { publishBarrier, waitForFile } from './process-fixture.ts'
import { createLocalTask } from '../src/backends/local/index.ts'
import { actor, createEnvelope } from './local-fixture.ts'
const [root, barrier, id, mode] = process.argv.slice(2)
if (!root || !barrier || !id) throw new Error('worker arguments missing')
const store = await GitProjectStore.open(await locateRepository(root))
let snapshot = await store.read()
publishBarrier(join(barrier, id + '.ready'), JSON.stringify({ pid: process.pid, tip: snapshot.tip }))
await waitForFile(join(barrier, 'go'))
if (mode === 'task-create') {
  const result = await createLocalTask(store, createEnvelope('concurrent-' + id, 'writer-' + id), actor)
  if (!result.ok) throw new Error(result.error.code + ': ' + result.error.message)
  writeFileSync(join(barrier, id + '.done'), 'accepted')
  console.log(JSON.stringify(result))
} else for (let attempt = 0; attempt < 10; attempt++) {
  try {
    await store.transact(snapshot.tip, draft => { draft.config.workflow.checks.push({ id, source: 'local', argv: ['node', '--version'] }) })
    writeFileSync(join(barrier, id + '.done'), 'accepted')
    console.log('accepted ' + id)
    break
  } catch (error) {
    const text = String(error)
    if (!/stale_version|store_busy/.test(text) || attempt === 9) throw error
    console.log(text.includes('stale_version') ? 'stale_version' : 'store_busy')
    if (text.includes('stale_version')) snapshot = await store.read()
    if (text.includes('store_busy')) await waitForFile(join(barrier, (id === 'a' ? 'b' : 'a') + '.done'))
  }
}
