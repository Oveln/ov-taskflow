import { parseConfig } from '../src/contracts/config.ts'
import type { ActorContext } from '../src/contracts/model.ts'
import type { CommandEnvelope } from '../src/contracts/commands.ts'
export const config = parseConfig({ schemaVersion: 1, minimumWriterProtocol: 1, backend: { type: 'local' }, repository: { targetBranch: 'main' }, workflow: { designRequired: true, reviewers: [{ id: 'behavior', focus: 'requirements' }, { id: 'quality', focus: 'code' }], checks: [], acceptanceRequired: true, maxActiveTasks: 4, maxRepairRounds: 3, minimumDecisionEvidence: 'operator-attested' } })
export const actor: ActorContext = { principalId: 'test-operator', role: 'coordinator', assignmentId: null, scopes: ['*'], evidenceLevel: 'operator-attested', sessionRef: null }
export function createEnvelope(requestId = 'req-1', title = '真实任务'): CommandEnvelope { return { schemaVersion: 1, requestId, expectedVersion: null, command: { kind: 'task.create', title, body: '任务正文', target: null, acceptance: null, policy: null } } }
