import { RemoteHttp } from '../remote/http.ts'

export function githubHttp(credential: () => Promise<string>, apiRoot = 'https://api.github.com/'): RemoteHttp {
  return new RemoteHttp({ apiRoot, credential, authorization: 'Bearer', headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2026-03-10', 'User-Agent': 'ov-taskflow-service' } })
}
