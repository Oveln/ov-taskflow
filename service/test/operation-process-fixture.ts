import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { GitProjectStore } from '../src/infrastructure/git/store.ts'
import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { createApplication } from '../src/application/service.ts'
import { OperationJournal } from '../src/engine/operations.ts'
import { actor } from './local-fixture.ts'
import { publishBarrier, waitForFile } from './process-fixture.ts'
const [root, barrier, id, mode, operationId] = process.argv.slice(2)
if (!root || !barrier || !id) throw new Error('worker arguments required')
const store = await GitProjectStore.open(await locateRepository(root))
let n = 0
const deps = { store, backends: { get: () => { throw new Error('no backend') } }, workspace: null, executor: null, clock: { now: () => '2026-11-30T06:00:00Z' }, ids: { next: (prefix: string) => prefix + '-' + id + '-' + ++n } }
const app = createApplication(deps)
const before = await store.read()
publishBarrier(join(barrier, id + '.ready'), JSON.stringify({ pid: process.pid, tip: before.tip }))
await waitForFile(join(barrier, 'go'))
if (mode === 'effect') {
  if (!operationId) throw new Error('effect operation required')
  await new OperationJournal({ ...deps, actor }).runOperation(operationId, {
    execute: async op => {
      if ((await store.read()).operations[op.operationId]?.state !== 'in_flight') throw new Error('effect preceded commit')
      appendFileSync(join(barrier, 'effects'), op.operationId + '\n')
      writeFileSync(join(barrier, 'effect-written'), String(process.pid))
      await waitForFile(join(barrier, 'allow-receipt'))
      return { status: 'confirmed', evidence: { source: 'operator', detail: 'receipt exists', observedAt: deps.clock.now(), evidenceLevel: 'operator-attested' } }
    },
    inspect: async () => { throw new Error('initial execution must not inspect') },
  })
} else {
  try { await app.advance(1, actor) }
  catch (error) { if (!/stale_version|store_busy/.test(String(error))) throw error; console.log(String(error)) }
  writeFileSync(join(barrier, id + '.done'), 'first attempt done')
  await waitForFile(join(barrier, (id === 'a' ? 'b' : 'a') + '.done'))
  // Re-read through the second real application after the CAS/lock loser sees the winning claim.
  const progress = await app.advance(1, actor)
  writeFileSync(join(barrier, id + '.result'), JSON.stringify(progress))
}
