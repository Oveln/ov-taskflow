import type { Application } from '../contracts/commands.ts'
import type { JsonValue } from '../contracts/model.ts'
import type { AssignmentService } from './assignments.ts'
import { BusinessError } from '../domain/review.ts'

/** The durable command receipt contains no bearer. A dispatch credential is returned only to its coordinator. */
export function withAssignmentPackets(app: Application, assignments: AssignmentService): Application {
  return {
    ...app,
    execute: async (envelope, actor) => {
      const result = await app.execute(envelope, actor)
      const command = envelope.command
      if (!result.ok || command.kind !== 'assignment.transition' || command.action !== 'prepare') return result
      if (result.data === null || typeof result.data !== 'object' || Array.isArray(result.data) || typeof result.data.assignmentId !== 'string') throw new Error('invalid assignment prepare receipt')
      try {
        const packet = await assignments.packetForPreparedAssignment(command.taskId, result.data.assignmentId, actor)
        return { ...result, data: { ...result.data, packet: packet as unknown as JsonValue } }
      } catch (error) {
        // Preparation was committed. Surface credential/dispatch failure separately from that receipt.
        if (!(error instanceof BusinessError)) throw error
        return { ...result, data: { ...result.data, packet: null, dispatchError: { code: error.code, message: error.message } } }
      }
    },
  }
}
