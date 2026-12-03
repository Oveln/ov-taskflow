import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual, promisify } from 'node:util'

const git = promisify(execFile)

export async function hasServiceLedger(workspace) {
  const { stdout } = await git('git', ['for-each-ref', '--format=%(refname)', 'refs/heads/ov-taskflow'], {
    cwd: workspace, windowsHide: true, timeout: 5000, encoding: 'utf8',
    env: Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/i.test(key))),
  })
  return stdout.split(/\r?\n/).includes('refs/heads/ov-taskflow')
}

async function installedClient(workspace) {
  let sdk
  try { sdk = await import('ov-taskflow-service/client') }
  catch (error) {
    if (error?.code !== 'ERR_MODULE_NOT_FOUND' || !error.message.includes("Cannot find package 'ov-taskflow-service'")) throw error
    // Development checkouts build the very same SDK entry point under service/dist.
    sdk = await import('../../service/dist/src/cli/client.js')
  }
  return sdk.connectTaskflow(workspace)
}

/** The DSH host keeps its operator credential private and supplies the caller identity itself. */
export function createServiceAdapter({ isCoordinator, connect = installedClient, prepareRole, startRole, resumeRole, observeRelay }) {
  const roles = new Map()
  const launches = new Map()
  const relays = new Map()

  const unavailable = message => ({ ok: false, error: { code: 'continuation_unavailable', message } })

  async function dispatch(workspace, agent, envelope, signal) {
    const command = envelope?.command
    if (!prepareRole || !startRole || command?.kind !== 'assignment.transition' || command.action !== 'prepare' ||
        command.sessionRef !== null || typeof envelope.requestId !== 'string') throw new Error('Expected a DSH assignment prepare envelope with no session reference')
    const identity = JSON.stringify([workspace, envelope.requestId])
    const childId = createHash('sha256').update(identity).digest('hex')
      .replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12}).*$/, '$1-$2-4$3-8$4-$5')
    const prior = launches.get(childId)
    if (prior) {
      if (!isDeepStrictEqual(prior.envelope, envelope) || prior.parentId !== agent.session.id) throw new Error('DSH dispatch request already belongs to another envelope or session')
      return prior.result
    }
    const launch = { envelope: structuredClone(envelope), parentId: agent.session.id }
    launch.result = (async () => {
      const route = await prepareRole(command, signal)
      const client = await connect(workspace)
      const sessionRef = { harness: 'deepseek-harness', installation: 'dsh-host', session: childId }
      const prepared = await client.execute({ ...envelope, command: { ...command, sessionRef } })
      if (!prepared.ok) return prepared
      const { packet, dispatchError } = prepared.data
      if (!packet?.capability || packet.sessionRef?.session !== childId) {
        return { ok: false, error: { code: 'continuation_unavailable',
          message: dispatchError?.message ?? 'DSH dispatch credential is unavailable. Verify the existing session before reassignment.' } }
      }
      const { capability, ...context } = packet
      const actor = client.withCapability(capability.secret)
      roles.set(childId, { client: actor, context, workspace, parentId: agent.session.id })
      try {
        const activation = await startRole({ agent, childId, context, route, signal })
        if (activation.childId !== childId) throw new Error('DSH returned a different child session')
        return { ok: true, data: { assignmentId: context.assignmentId, operationId: context.operationId, sessionRef, launch: 'accepted' } }
      } catch {
        return { ok: false, error: { code: 'operation_uncertain', message: 'DSH did not confirm startup. Verify the original session before taking another dispatch action.' } }
      }
    })().catch(error => {
      // Retrying the same prepare request is safe. Once startup is attempted its result
      // stays in this map, even when the host could not confirm the external effect.
      launches.delete(childId)
      throw error
    })
    launches.set(childId, launch)
    return launch.result
  }

  async function resumeFeedback(workspace, agent, envelope, signal) {
    if (!resumeRole || !observeRelay || envelope?.command?.kind !== 'feedback') throw new Error('Expected a feedback envelope for DSH continuation')
    const client = await connect(workspace)
    const feedback = await client.execute(envelope)
    if (!feedback.ok) return feedback
    const continuation = feedback.data.continuation
    if (continuation?.waitingFor !== 'harness_dispatch') return feedback
    const childId = continuation.sessionRef?.session
    const previous = roles.get(childId)
    if (!previous || previous.workspace !== workspace || previous.parentId !== agent.session.id ||
        previous.context.taskId !== envelope.command.taskId || previous.context.role !== continuation.role ||
        previous.context.reviewerId !== continuation.reviewerId) {
      return unavailable('Feedback was saved. The original DSH session is unavailable to this coordinator.')
    }
    const operationId = continuation.operationId
    if (continuation.role !== 'implement') return unavailable('Feedback was saved. This role requires a new verified checkout before DSH can resume it.')
    const relayKey = JSON.stringify([workspace, operationId])
    const marker = '[taskflow-continuation:' + operationId + ']'
    const parentId = agent.session.id
    const observed = async () => {
      try { return await observeRelay({ childId, parentId, marker, signal }) }
      catch { return false }
    }
    const applied = () => ({ ok: true, data: { assignmentId: continuation.assignmentId, operationId,
      sessionRef: continuation.sessionRef, launch: 'relayed' } })
    const prior = relays.get(relayKey)
    if (prior) {
      const result = await prior
      return result.error?.code === 'operation_uncertain' && await observed() ? applied() : result
    }
    const relay = (async () => {
      const status = await client.query({ kind: 'status', taskId: envelope.command.taskId, cursor: null, limit: 1 })
      if (!status.ok) return status
      const operation = await client.query({ kind: 'operation', taskId: envelope.command.taskId, operationId })
      if (!operation.ok) return operation
      if (!isDeepStrictEqual(operation.data.stamp, status.data.stamp)) return unavailable('Feedback was saved. Its continuation belongs to an earlier task version.')
      const prepared = await client.execute({
        schemaVersion: 1, requestId: 'dsh-resume:' + operationId, expectedVersion: status.data.stamp,
        command: { kind: 'assignment.transition', action: 'prepare', taskId: envelope.command.taskId,
          role: continuation.role, reviewerId: continuation.reviewerId, sessionRef: continuation.sessionRef, assignmentId: null, reason: null },
      })
      if (!prepared.ok) return prepared
      const packet = prepared.data.packet
      if (packet?.assignmentId !== continuation.assignmentId || packet.workspaceId !== previous.context.workspaceId ||
          packet.workspacePath !== previous.context.workspacePath || !packet.capability) {
        return unavailable('Feedback was saved. The original DSH session has no verified continuation in its current workspace.')
      }
      const { capability, ...context } = packet
      if (roles.get(childId) !== previous) return unavailable('Feedback was saved. Another continuation changed the original session binding.')
      roles.set(childId, { ...previous, client: client.withCapability(capability.secret), context })
      try {
        await resumeRole({ agent, childId, context, marker, signal })
        return applied()
      } catch {
        if (await observed()) return applied()
        return { ok: false, error: { code: 'operation_uncertain', message: 'DSH did not confirm the relay. Verify the original inbox before taking another dispatch action.' } }
      }
    })().catch(error => {
      relays.delete(relayKey)
      throw error
    })
    relays.set(relayKey, relay)
    return relay
  }

  async function roleCall(binding, request) {
    const { client, context } = binding
    if (request.kind === 'query') return client.query(request.query)
    if (request.kind !== 'command') throw new Error('DSH role sessions can only query and submit within their assignment')
    const envelope = request.envelope
    if (envelope?.command?.kind === 'assignment.transition') {
      if (envelope.command.action !== 'ack') throw new Error('DSH role sessions can only acknowledge their own assignment')
      const { assignmentId, taskId, role, reviewerId, sessionRef } = context
      return client.execute({ ...envelope, command: {
        kind: 'assignment.transition', action: 'ack', assignmentId, taskId, role, reviewerId, sessionRef, reason: null,
      } })
    }
    return client.execute(envelope)
  }

  async function call(workspace, agent, request, signal) {
    if (!agent?.session?.id) throw new Error('Taskflow service requires a real session')
    if (!request || typeof request !== 'object' || Array.isArray(request)) throw new Error('Taskflow service request must be an object')
    const binding = roles.get(agent.session.id)
    if (binding) return roleCall(binding, request)
    if (!isCoordinator(agent)) throw new Error('Taskflow service requires a real coordinator or a bound role session')
    if (request.kind === 'dispatch') return dispatch(workspace, agent, request.envelope, signal)
    if (request.kind === 'resume_feedback') return resumeFeedback(workspace, agent, request.envelope, signal)
    if (request.kind === 'command') {
      const command = request.envelope?.command
      if (command?.kind === 'assignment.transition') throw new Error('Assignment lifecycle requires the DSH session bridge')
      return (await connect(workspace)).execute(request.envelope)
    }
    if (request.kind === 'query') return (await connect(workspace)).query(request.query)
    if (request.kind === 'board') return { ok: true, url: await (await connect(workspace)).browserUrl() }
    throw new Error('Unknown Taskflow service request')
  }
  return { call }
}
