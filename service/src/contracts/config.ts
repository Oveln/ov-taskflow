import { z } from 'zod'

import { branchNameSchema, evidenceLevelSchema, idSchema, nativeInstanceUrlSchema, nativeMergePolicySchema, remoteCheckRequirementSchema } from './model.ts'

/** Writer protocol this build understands. Configs demanding a newer protocol are refused. */
export const SUPPORTED_WRITER_PROTOCOL = 1

export const schemaVersionSchema = z.literal(1)
export type ConfigSchemaVersion = z.infer<typeof schemaVersionSchema>

export const reviewerConfigSchema = z.strictObject({
  id: idSchema,
  focus: z.string().min(1),
})
export type ReviewerConfig = z.infer<typeof reviewerConfigSchema>

export const checkConfigSchema = z.discriminatedUnion('source', [
  z.strictObject({ id: idSchema, source: z.literal('local'), argv: z.array(z.string().min(1)).min(1) }),
  z.strictObject({ id: idSchema, source: z.literal('remote'), requirement: remoteCheckRequirementSchema }),
])
export type CheckConfig = z.infer<typeof checkConfigSchema>

/** local backend owns tasks in the data branch; no remote credentials are involved. */
export const localBackendConfigSchema = z.strictObject({ type: z.literal('local') })
export type LocalBackendConfig = z.infer<typeof localBackendConfigSchema>

export const githubBackendConfigSchema = z.strictObject({
  type: z.literal('github'),
  owner: idSchema,
  repository: idSchema,
  credentialRef: idSchema,
})
export type GithubBackendConfig = z.infer<typeof githubBackendConfigSchema>

export const forgejoBackendConfigSchema = z.strictObject({
  type: z.literal('forgejo'),
  baseUrl: nativeInstanceUrlSchema,
  owner: idSchema,
  repository: idSchema,
  credentialRef: idSchema,
})
export type ForgejoBackendConfig = z.infer<typeof forgejoBackendConfigSchema>

export const backendConfigSchema = z.discriminatedUnion('type', [
  localBackendConfigSchema,
  githubBackendConfigSchema,
  forgejoBackendConfigSchema,
])
export type BackendConfig = z.infer<typeof backendConfigSchema>
export type RemoteBackendConfig = Exclude<BackendConfig, { type: 'local' }>

export function remoteProjectOf(config: RemoteBackendConfig) {
  return {
    type: config.type,
    instance: config.type === 'github' ? 'https://api.github.com' : new URL(config.baseUrl).href.replace(/\/$/, ''),
    project: (config.owner + '/' + config.repository).toLowerCase(),
  }
}

export const repositoryConfigSchema = z.strictObject({
  targetBranch: branchNameSchema,
})
export type RepositoryConfig = z.infer<typeof repositoryConfigSchema>

export const workflowPolicySchema = z
  .strictObject({
    designRequired: z.boolean(),
    reviewers: z.array(reviewerConfigSchema).min(1),
    checks: z.array(checkConfigSchema),
    acceptanceRequired: z.boolean(),
    maxActiveTasks: z.number().int().min(1),
    maxRepairRounds: z.number().int().min(0),
    minimumDecisionEvidence: evidenceLevelSchema,
    nativeMerge: nativeMergePolicySchema.optional(),
  })
  .superRefine((value, ctx) => {
    const seenReviewers = new Set<string>()
    for (const [index, reviewer] of value.reviewers.entries()) {
      if (seenReviewers.has(reviewer.id)) {
        ctx.addIssue({ code: 'custom', message: `duplicate reviewer id '${reviewer.id}'`, path: ['reviewers', index, 'id'] })
      }
      seenReviewers.add(reviewer.id)
    }
    const seenChecks = new Set<string>()
    for (const [index, check] of value.checks.entries()) {
      if (seenChecks.has(check.id)) {
        ctx.addIssue({ code: 'custom', message: `duplicate check id '${check.id}'`, path: ['checks', index, 'id'] })
      }
      seenChecks.add(check.id)
    }
  })
export type WorkflowPolicy = z.infer<typeof workflowPolicySchema>

export const projectConfigSchema = z
  .strictObject({
    schemaVersion: schemaVersionSchema,
    minimumWriterProtocol: z.number().int().min(1),
    backend: backendConfigSchema,
    repository: repositoryConfigSchema,
    workflow: workflowPolicySchema,
  })
  .superRefine((value, ctx) => {
    if (value.minimumWriterProtocol > SUPPORTED_WRITER_PROTOCOL) {
      ctx.addIssue({
        code: 'custom',
        message: `config requires writer protocol ${value.minimumWriterProtocol}, this build supports ${SUPPORTED_WRITER_PROTOCOL}`,
        path: ['minimumWriterProtocol'],
      })
    }
  })
export type ProjectConfig = z.infer<typeof projectConfigSchema>

/**
 * Validate configuration read from the data branch. Unknown keys, unknown backend types,
 * duplicate reviewers/checks and unsupported writer protocols are refused instead of coerced.
 */
export function parseConfig(value: unknown): ProjectConfig {
  return projectConfigSchema.parse(value)
}
