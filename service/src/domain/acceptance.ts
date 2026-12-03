import type { VerifiedWorkspace } from '../contracts/commands.ts'
import type { AcceptancePlan, AcceptanceRun, Artifact, VersionStamp } from '../contracts/model.ts'
import { stampMatches } from './review.ts'

export const ACCEPTANCE_FRESHNESS_MS = 15 * 60 * 1000

export type AcceptanceValidation =
  | { valid: true }
  | { valid: false; reason: 'stale_version' | 'missing_evidence' | 'expired'; detail: string }

interface AcceptanceFacts {
  stamp: VersionStamp
  policyDigest: string
  artifacts: readonly Artifact[]
  now: number
}

export function acceptanceRunIsFresh(run: AcceptanceRun, now: number): boolean {
  const updated = Date.parse(run.updatedAt)
  const submitted = Date.parse(run.submittedAt)
  return updated >= submitted && updated <= now && now - updated <= ACCEPTANCE_FRESHNESS_MS
}

function isDemoAddress(value: string): boolean {
  try {
    const url = new URL(value)
    return (url.protocol === 'http:' || url.protocol === 'https:') && !url.username && !url.password
  } catch {
    return false
  }
}

/** The workspace and artifact facts must come from local verification. */
export function validateAcceptance(
  plan: AcceptancePlan,
  run: AcceptanceRun,
  workspace: VerifiedWorkspace,
  facts: AcceptanceFacts,
): AcceptanceValidation {
  const { stamp, policyDigest, artifacts, now } = facts
  if (
    run.planId !== plan.planId || run.taskKey !== plan.taskKey ||
    run.revisionId !== stamp.revisionId || run.head !== stamp.head ||
    !stampMatches(run.stamp, stamp) || run.policyDigest !== policyDigest ||
    workspace.role !== 'acceptance' || workspace.taskKey !== plan.taskKey ||
    workspace.workspaceId !== run.workspaceId || workspace.head !== run.head ||
    !stampMatches(workspace.stamp, stamp)
  ) {
    return { valid: false, reason: 'stale_version', detail: 'acceptance material does not match the frozen delivery and workspace' }
  }
  if (run.state !== 'running') {
    return { valid: false, reason: 'missing_evidence', detail: 'acceptance material is no longer active' }
  }
  if (!acceptanceRunIsFresh(run, now)) {
    return { valid: false, reason: 'expired', detail: 'acceptance material requires a fresh observation' }
  }
  const verified = new Set(artifacts.filter(artifact => artifact.taskKey === plan.taskKey).map(artifact => artifact.artifactId))
  if (new Set(run.artifactIds).size !== run.artifactIds.length || run.artifactIds.some(id => !verified.has(id))) {
    return { valid: false, reason: 'missing_evidence', detail: 'acceptance references an unverified or duplicate artifact' }
  }
  if (plan.kind === 'web-app') {
    if (!isDemoAddress(run.addressOrCommand) || !run.hostJobRef?.trim()) {
      return { valid: false, reason: 'missing_evidence', detail: 'web acceptance requires a demo address and a host job reference' }
    }
  } else if (!run.artifactIds.length || !run.addressOrCommand.trim()) {
    return { valid: false, reason: 'missing_evidence', detail: 'acceptance requires a reproducible command and verified material' }
  }
  return { valid: true }
}
