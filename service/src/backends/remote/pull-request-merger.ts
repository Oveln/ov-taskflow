import type { NativePrMerge, NativePullRequestMerger, ProjectTarget } from '../../contracts/backend.ts'
import { nativePrMergeSchema } from '../../contracts/backend.ts'
import type { Clock } from '../../contracts/commands.ts'
import type { BackendRef, ExternalOutcome, NativePullRequest, Oid } from '../../contracts/model.ts'
import { digest, reject } from '../../domain/review.ts'
import { RemoteHttpError } from './http.ts'

export interface NativeMergeTransport {
  read(ref: BackendRef): Promise<NativePullRequest>
  merge(input: NativePrMerge, message: string, signal?: AbortSignal): Promise<Oid | null>
  commit(oid: Oid): Promise<{ oid: Oid; parents: Oid[]; message: string }>
}

/** Reconciliation requires a commit attributable to this exact attempt and its approved Git basis. */
export function createPullRequestMerger(project: ProjectTarget, clock: Clock, transport: NativeMergeTransport): NativePullRequestMerger {
  function parse(value: NativePrMerge): NativePrMerge {
    const input = nativePrMergeSchema.parse(value)
    const { ref, source, target } = input
    if (ref.objectType !== 'pr' || !ref.nativeNumber || ref.type !== project.type || ref.instance !== project.instance ||
        ref.project !== project.project || target.repository.type !== project.type || target.repository.instance !== project.instance ||
        target.repository.project !== project.project || source.repository.type !== project.type ||
        source.repository.instance !== project.instance || source.oid === target.oid ||
        source.ref === target.ref && digest(source.repository) === digest(target.repository)) {
      reject('invalid_request', 'merge intent does not name distinct tips for the configured native PR')
    }
    return input
  }
  const marker = (input: NativePrMerge) => 'Taskflow-Operation: ' + input.marker
  const outcome = (status: ExternalOutcome['status'], detail: string, mergeCommit?: Oid, ref?: BackendRef): ExternalOutcome => ({
    status, evidence: { source: 'native', evidenceLevel: 'operator-attested', observedAt: clock.now(), detail,
      ...(mergeCommit ? { mergeCommit } : {}), ...(ref ? { nativeRef: ref } : {}) },
  })
  const matchesIdentity = (pr: NativePullRequest, input: NativePrMerge) =>
    !!pr.source && !!pr.target && digest(pr.ref) === digest(input.ref) && digest(pr.source) === digest(input.source) &&
    pr.target.ref === input.target.ref && digest(pr.target.repository) === digest(input.target.repository)

  async function inspect(input: NativePrMerge, reportedCommit?: Oid | null): Promise<ExternalOutcome> {
    const pr = await transport.read(input.ref)
    if (pr.state !== 'merged' || !pr.mergeCommit || !matchesIdentity(pr, input) || reportedCommit && pr.mergeCommit !== reportedCommit) {
      return outcome('uncertain', 'Native PR does not yet prove this merge intent')
    }
    const commit = await transport.commit(pr.mergeCommit)
    const expectedParents = input.method === 'merge' ? [input.target.oid, input.source.oid] : [input.target.oid]
    if (commit.oid !== pr.mergeCommit || digest(commit.parents) !== digest(expectedParents) ||
        !commit.message.split(/\r?\n/).includes(marker(input))) {
      return outcome('uncertain', 'Native merge commit does not match the approved parents and operation marker')
    }
    return outcome('confirmed', 'Verified native merge commit and approved Git basis', commit.oid, pr.ref)
  }
  return {
    async execute(value, signal) {
      const input = parse(value)
      let mayHaveSent = false, writeReturned = false
      try {
        const pr = await transport.read(input.ref)
        if (pr.state !== 'open' || pr.draft || !matchesIdentity(pr, input) || pr.target?.oid !== input.target.oid || signal?.aborted) {
          return outcome('failed', 'The open native PR no longer matches the approved merge inputs')
        }
        mayHaveSent = true
        const commit = await transport.merge(input, marker(input), signal)
        writeReturned = true
        return await inspect(input, commit)
      } catch (error) {
        // Only provider statuses with a documented definite refusal prove that the write did not apply.
        if (!mayHaveSent || !writeReturned && error instanceof RemoteHttpError && error.outcome === 'refused' &&
            [401, 403, 404, 405, 409, 422, 423].includes(error.status ?? 0)) {
          return outcome('failed', 'Native merge was refused or its prerequisites could not be established')
        }
        return outcome('uncertain', 'Native merge may have applied; inspect the recorded operation before retrying')
      }
    },
    async inspect(value) {
      const input = parse(value)
      try { return await inspect(input) }
      catch { return outcome('uncertain', 'Native merge could not be inspected') }
    },
  }
}
