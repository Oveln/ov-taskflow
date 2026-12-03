import { createHash, randomUUID } from 'node:crypto'
import { link, open, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import type { RepositoryIdentity } from '../contracts/backend.ts'

/** OS-owned arbitration survives a process crash without leaving another filesystem lock to recover. */
export async function withRuntimeGate<T>(repository: RepositoryIdentity, action: () => Promise<T>): Promise<T> {
  const canonical = process.platform === 'win32' ? repository.commonDir.toLowerCase() : repository.commonDir
  const port = 20000 + createHash('sha256').update(canonical).digest().readUInt32BE(0) % 40000
  const gate = createServer(socket => socket.destroy())
  for (let attempt = 0; ; attempt++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const failed = (error: Error) => { gate.off('listening', listening); reject(error) }
        const listening = () => { gate.off('error', failed); resolve() }
        gate.once('error', failed)
        gate.once('listening', listening)
        gate.listen({ host: '127.0.0.1', port, exclusive: true })
      })
      break
    } catch (error) {
      if (!(error instanceof Error) || !('code' in error) || error.code !== 'EADDRINUSE' || attempt >= 99) throw new Error('service_unavailable: runtime coordination port is unavailable')
      await wait(50)
    }
  }
  try { return await action() }
  finally { await new Promise<void>((resolve, reject) => gate.close(error => error ? reject(error) : resolve())) }
}

/** Publish complete bytes without replacing an existing owner or exposing a partial JSON record. */
export async function publishRuntimeRecord(path: string, value: unknown): Promise<void> {
  const temporary = path + '.' + randomUUID() + '.tmp'
  const file = await open(temporary, 'wx', 0o600)
  try {
    try {
      await file.writeFile(JSON.stringify(value))
      await file.sync()
    } finally { await file.close() }
    await link(temporary, path)
  }
  finally { await rm(temporary, { force: true }) }
}
