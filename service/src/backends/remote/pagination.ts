import type { RemoteHttp } from './http.ts'
import { reject } from '../../domain/review.ts'

/** Return the complete bounded result, or fail before a partial view can hide a newer run. */
export async function readRemotePages<T>(
  http: RemoteHttp,
  collection: string,
  decode: (value: unknown) => T[],
  alias?: RegExp,
): Promise<T[]> {
  const items: T[] = [], seen = new Set<string>()
  let path: string | null = collection
  for (let page = 0; path !== null && page < 4; page++) {
    if (seen.has(path)) reject('service_unavailable', 'native pagination repeated a page')
    seen.add(path)
    const response = await http.request('GET', path)
    items.push(...decode(response.body))
    path = response.next === null ? null : http.continuation(response.next, collection, { alias })
  }
  if (path !== null) reject('service_unavailable', 'native observation exceeds the page limit')
  return items
}
