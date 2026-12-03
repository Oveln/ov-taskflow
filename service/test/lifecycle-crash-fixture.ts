import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { startService } from '../src/server/lifecycle.ts'
import { publishBarrier } from './process-fixture.ts'

const service = await startService({ repository: await locateRepository(process.argv[2]!) })
publishBarrier(process.argv[3]!, JSON.stringify({ instanceNonce: service.instanceNonce, pid: process.pid }))
// The parent terminates this process to exercise recovery from an actual ungraceful exit.
