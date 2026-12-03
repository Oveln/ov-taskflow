import { spawn } from 'node:child_process'
import { tmpdir } from 'node:os'
import type { BackendRegistry, TaskBackend } from '../../contracts/backend.ts'
import type { Clock } from '../../contracts/commands.ts'
import type { BackendConfig, RemoteBackendConfig } from '../../contracts/config.ts'
import { BusinessError, reject } from '../../domain/review.ts'
import { ForgejoBackend } from '../forgejo/index.ts'
import { GitHubBackend } from '../github/index.ts'

export type CredentialResolver = (config: RemoteBackendConfig) => Promise<string>

async function readHelper(program: string, argv: string[], input: string): Promise<string> {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key)))
  Object.assign(env, { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', GH_PROMPT_DISABLED: '1' })
  const child = spawn(program, argv, { cwd: tmpdir(), env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, signal: AbortSignal.timeout(5000) })
  return new Promise((resolve, refuse) => {
    const unavailable = () => refuse(new BusinessError('authorization_required', 'configured remote credential helper is unavailable'))
    const chunks: Buffer[] = []
    let bytes = 0
    child.once('error', unavailable)
    child.stdin.on('error', () => {})
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes <= 16_384) chunks.push(chunk)
      else { child.kill(); unavailable() }
    })
    child.once('close', status => {
      if (status === 0 && bytes <= 16_384) resolve(Buffer.concat(chunks).toString('utf8'))
      else unavailable()
    })
    child.stdin.end(input)
  })
}

export async function resolveRemoteGitCredential(config: RemoteBackendConfig): Promise<{ username: string; password: string }> {
  let username: string | undefined, password: string | undefined
  if (config.credentialRef === 'gh' && config.type === 'github') {
    username = 'x-access-token'
    password = (await readHelper('gh', ['auth', 'token', '--hostname', 'github.com'], '')).trim()
  } else if (config.credentialRef === 'git-credential') {
    const url = new URL(config.type === 'github' ? 'https://github.com' : config.baseUrl)
    if (url.protocol !== 'https:') reject('invalid_config', 'the Git credential helper requires a configured HTTPS host')
    const output = await readHelper('git', ['-c', 'core.askPass=', 'credential', 'fill'], 'protocol=https\nhost=' + url.host + '\n\n')
    const fields = output.split(/\r?\n/)
    username = fields.find(line => line.startsWith('username='))?.slice('username='.length)
    password = fields.find(line => line.startsWith('password='))?.slice('password='.length)
  } else {
    reject('invalid_config', 'remote credentialRef must name a supported local helper')
  }
  if (!username || !password || /[\r\n\0]/.test(username) || /[\r\n\0]/.test(password)) reject('authorization_required', 'configured remote Git credential is unavailable')
  return { username, password }
}

export async function resolveRemoteCredential(config: RemoteBackendConfig): Promise<string> {
  return (await resolveRemoteGitCredential(config)).password
}

export function createBackendRegistry(config: BackendConfig, clock: Clock, resolver: CredentialResolver = resolveRemoteCredential): BackendRegistry {
  let pending: Promise<TaskBackend> | undefined
  return {
    async get(type) {
      if (type !== config.type || config.type === 'local') reject('capability_missing', 'requested remote backend is not configured')
      if (!pending) {
        const options = { owner: config.owner, repository: config.repository, credential: () => resolver(config), clock }
        pending = config.type === 'github' ? Promise.resolve(new GitHubBackend(options)) : ForgejoBackend.connect({ ...options, baseUrl: config.baseUrl })
        void pending.catch(() => { pending = undefined })
      }
      return pending
    },
  }
}
