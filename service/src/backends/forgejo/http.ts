import { RemoteHttp } from '../remote/http.ts'

export function forgejoHttp(baseUrl: string, credential: () => Promise<string>): RemoteHttp {
  const root = new URL(baseUrl.endsWith('/') ? baseUrl : baseUrl + '/')
  if (root.search || root.hash || root.username || root.password) throw new Error('invalid_config: Forgejo instance URL must not contain credentials, query or fragment')
  return new RemoteHttp({ apiRoot: new URL('api/v1/', root).href, credential, authorization: 'token' })
}
