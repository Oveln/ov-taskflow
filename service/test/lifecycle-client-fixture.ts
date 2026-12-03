import { locateRepository } from '../src/infrastructure/git/repository.ts'
import { startService } from '../src/server/lifecycle.ts'

const handle = await startService({ repository: await locateRepository(process.argv[2]!) })
process.stdout.write(JSON.stringify({ instanceNonce: handle.instanceNonce, projectId: handle.projectId, ownsProcess: handle.ownsProcess }))
await handle.stop()
