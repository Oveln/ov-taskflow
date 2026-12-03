import { McpServer } from '@modelcontextprotocol/server'
import { z } from 'zod'
import type { Application, CommandEnvelope, CommandKind, CommandResult, Query, QueryResult } from '../contracts/commands.ts'
import { commandEnvelopeSchema, commandResultSchema, commandSchema, queryResultSchema, querySchema } from '../contracts/commands.ts'
import type { ActorContext } from '../contracts/model.ts'
import { idSchema, versionStampSchema } from '../contracts/model.ts'

export interface ToolClient {
  execute(envelope: CommandEnvelope): Promise<CommandResult>
  query(query: Query): Promise<QueryResult>
}

/** The one mapping used by both transports. Public names do not encode SDK or host details. */
export const commandTools: Readonly<Record<CommandKind, { name: string; description: string }>> = {
  'task.sync': { name: 'taskflow_task_sync', description: 'Synchronize a managed native Issue with the current provider requirements. Changes invalidate prior design, delivery and review evidence for the current version.' },
  'task.create': { name: 'taskflow_task_create', description: 'Create a local task or a managed Issue on the configured provider. For an uncertain native result, replay the exact requestId and inputs to inspect the original write.' },
  'task.adopt': { name: 'taskflow_task_adopt', description: 'Register an existing native issue and optionally bind its exact PR. Use the identities returned by discovery or the configured provider.' },
  'task.update': { name: 'taskflow_task_update', description: 'Update task requirements against expectedVersion. Native Issue title/body edits refresh the provider basis before PATCH. Replay an uncertain result with the same requestId and inputs.' },
  feedback: { name: 'taskflow_feedback', description: 'Record the original feedback with its stable sourceRef and prepare continuation of the bound role session.' },
  'assignment.transition': { name: 'taskflow_assignment_transition', description: 'Prepare a role and its scoped Token before host creation. The trusted coordinator may bind_session to the actual created session; the role acknowledges through its own connection. Cancel or fail stops assignment access. Preparation and session binding do not prove host execution.' },
  'design.submit': { name: 'taskflow_design_submit', description: 'Submit design from the verified bound design workspace.' },
  'delivery.submit': { name: 'taskflow_delivery_submit', description: 'Freeze delivery from the verified implementation workspace and its actual Git head.' },
  'delivery.publish': { name: 'taskflow_delivery_publish', description: 'Publish the current frozen delivery to its configured remote task branch. Replay the same requestId to reconcile an interrupted publication.' },
  'pull_request.publish': { name: 'taskflow_pull_request_publish', description: 'Create or verify the pull request for an already confirmed remote branch publication. Replay the same requestId to reconcile creation.' },
  'review.submit': { name: 'taskflow_review_submit', description: 'Submit the bound independent reviewer verdict for an exact frozen revision.' },
  'acceptance.submit': { name: 'taskflow_acceptance_submit', description: 'Submit current acceptance material with verifiable artifacts from the bound acceptance role.' },
  'merge.prepare': { name: 'taskflow_merge_prepare', description: 'Prepare an exact target-bound merge decision request for explicit user approval.' },
  'merge.run': { name: 'taskflow_merge_run', description: 'Run the exact approved merge. Replaying the same requestId reuses its persisted intent.' },
  'decision.record': { name: 'taskflow_decision_record', description: 'Record an explicit user decision for the current request, evidence and target identity.' },
  'check.run': { name: 'taskflow_check_run', description: 'Request checks for a frozen revision. An intentional rerun needs a new planId. Unknown older effects block new execution.' },
  'check.sync': { name: 'taskflow_check_sync', description: 'Refresh a remote check for the exact PR revision. A valid trusted checkout attestation and fresh native success are required to satisfy the gate.' },
  control: { name: 'taskflow_control', description: 'Request a permitted pause, resume, stop or close transition against the current version.' },
  advance: { name: 'taskflow_advance', description: 'Reconcile persisted operations and prepare currently allowed work. Unknown effects are inspected before further execution.' },
}

const queryDescriptions: Record<Query['kind'], string> = {
  discover: 'Read one page of native issues in the configured repository and identify which have been registered. Requires coordinator project scope.',
  tasks: 'List visible tasks with a bounded cursor page. This query has no side effects.',
  evidence: 'Read a bounded page of design, decision, delivery, review, finding, check or acceptance evidence with current-version markers.',
  status: 'Read current task facts, blockers, pending user decisions and allowed next actions.',
  context: 'Read the current context for the authenticated bound assignment.',
  diff: 'Read a bounded diff between frozen Git commits. Pagination preserves binary and truncation markers.',
  events: 'Read a bounded page of task events.',
  artifacts: 'Read a bounded page of artifact metadata.',
  operation: 'Inspect one task operation, its attempts, receipt and bounded history without retrying it.',
}
export const toolOutputSchema = z.strictObject({ result: commandResultSchema })
export function commandToolInputSchema(schema: typeof commandSchema.options[number]) {
  const { kind: _kind, ...fields } = schema.shape
  return z.strictObject({ requestId: idSchema, expectedVersion: versionStampSchema.nullable(), command: z.strictObject(fields) })
}
function toolResult(result: CommandResult) {
  const validated = commandResultSchema.parse(result)
  return { content: [{ type: 'text' as const, text: JSON.stringify(validated) }], structuredContent: { result: validated }, isError: !validated.ok }
}

export function createClientMcpServer(client: ToolClient): McpServer {
  const server = new McpServer({ name: 'ov-taskflow', version: '0.0.1-beta.1' })
  for (const schema of querySchema.options) {
    const { kind: literal, ...fields } = schema.shape
    const kind = literal.value
    server.registerTool('taskflow_' + kind, {
      description: queryDescriptions[kind], inputSchema: z.strictObject(fields), outputSchema: toolOutputSchema,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: ['discover', 'status'].includes(kind) },
    }, async input => toolResult(queryResultSchema.parse(await client.query(querySchema.parse({ ...input, kind })))))
  }
  for (const schema of commandSchema.options) {
    const { kind: literal } = schema.shape
    const kind = literal.value, tool = commandTools[kind]
    server.registerTool(tool.name, {
      description: tool.description,
      inputSchema: commandToolInputSchema(schema),
      outputSchema: toolOutputSchema,
      annotations: { readOnlyHint: false, destructiveHint: kind === 'merge.run' || kind === 'control', idempotentHint: true, openWorldHint: true },
    }, async input => {
      const envelope = commandEnvelopeSchema.parse({ schemaVersion: 1, requestId: input.requestId, expectedVersion: input.expectedVersion, command: { ...input.command, kind } })
      return toolResult(await client.execute(envelope))
    })
  }
  return server
}

export function createScopedMcpServer(app: Application, actor: ActorContext): McpServer {
  return createClientMcpServer({ execute: envelope => app.execute(envelope, actor), query: query => app.query(query, actor) })
}
