import type { Operation } from '../contracts/model.ts'

export const nonTerminal = (op: Operation): boolean => ['planned', 'in_flight', 'uncertain'].includes(op.state)

/** Provable zero-effect state: never claimed, no receipt, and no inconclusive inspection history. */
export function noEffectProven(op: Operation): boolean {
  return op.state === 'planned' && op.attempts === 0 && op.receipt === null && op.lease == null && (op.history ?? []).every(entry => entry.outcome.status !== 'uncertain' && entry.outcome.status !== 'pending')
}

export function requiresReconciliation(op: Operation): boolean {
  return nonTerminal(op) && !noEffectProven(op)
}
