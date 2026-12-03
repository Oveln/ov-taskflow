#!/usr/bin/env node
import { mkdir, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { commandSchema, querySchema } from '../dist/src/contracts/commands.js'
import { commandTools, commandToolInputSchema, toolOutputSchema } from '../dist/src/mcp/tools.js'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const common = ['taskflow_status', 'taskflow_context', 'taskflow_evidence', 'taskflow_diff', 'taskflow_events', 'taskflow_artifacts', 'taskflow_operation']
const roleTools = {
  coordinator: [...common, 'taskflow_tasks', 'taskflow_discover', ...Object.entries(commandTools).filter(([kind]) => !['design.submit', 'delivery.submit', 'review.submit'].includes(kind)).map(([, tool]) => tool.name)],
  design: [...common, 'taskflow_assignment_transition', 'taskflow_design_submit'],
  implement: [...common, 'taskflow_assignment_transition', 'taskflow_delivery_submit', 'taskflow_acceptance_submit'],
  review: [...common, 'taskflow_assignment_transition', 'taskflow_review_submit'],
}
const tools = []
for (const schema of querySchema.options) {
  const { kind, ...fields } = schema.shape
  tools.push({ name: 'taskflow_' + kind.value, readOnly: true, inputSchema: z.toJSONSchema(z.strictObject(fields)) })
}
for (const schema of commandSchema.options) {
  const tool = commandTools[schema.shape.kind.value]
  tools.push({ name: tool.name, description: tool.description, readOnly: false, inputSchema: z.toJSONSchema(commandToolInputSchema(schema)) })
}
for (const [role, allowed] of Object.entries(roleTools)) {
  const directory = join(root, 'skills', 'taskflow-' + role, 'references')
  await mkdir(directory, { recursive: true })
  const catalog = []
  for (const tool of tools.filter(tool => allowed.includes(tool.name))) {
    const { inputSchema, ...description } = tool
    const inputRef = tool.name + '.json'
    await writeFile(join(directory, inputRef), JSON.stringify(inputSchema, null, 2) + '\n')
    catalog.push({ ...description, inputRef })
  }
  await writeFile(join(directory, 'result.json'), JSON.stringify(z.toJSONSchema(toolOutputSchema), null, 2) + '\n')
  await writeFile(join(directory, 'tools.json'), JSON.stringify({ schemaVersion: 1, role, authority: 'The service authorizes every request from its verified capability. This reference grants no permissions.', tools: catalog, outputSchemaRef: 'result.json' }, null, 2) + '\n')
}
