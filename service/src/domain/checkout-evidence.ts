import { createHash, createPublicKey, verify } from 'node:crypto'
import type { CheckoutAttestation } from '../contracts/model.ts'
import { checkoutAttestationSchema, signedCheckoutAttestationSchema } from '../contracts/model.ts'

/** Signing protocol v1: fixed schema key order, UTF-8 JSON and an explicit protocol prefix. */
export function checkoutAttestationBytes(claim: CheckoutAttestation): Buffer {
  return Buffer.from('ov-taskflow:checkout:v1\n' + JSON.stringify(checkoutAttestationSchema.parse(claim)), 'utf8')
}

export function authenticateCheckoutAttestation(input: unknown, publicKey: string | undefined) {
  const parsed = signedCheckoutAttestationSchema.safeParse(input)
  if (!parsed.success || !publicKey) return null
  const keyBytes = Buffer.from(publicKey, 'base64url')
  if (keyBytes.toString('base64url') !== publicKey) return null
  const signature = Buffer.from(parsed.data.signature, 'base64url')
  if (signature.toString('base64url') !== parsed.data.signature) return null
  try {
    const key = createPublicKey({ key: keyBytes, format: 'der', type: 'spki' })
    if (key.asymmetricKeyType !== 'ed25519' || !key.export({ format: 'der', type: 'spki' }).equals(keyBytes)) return null
    const bytes = checkoutAttestationBytes(parsed.data.claim)
    if (!verify(null, bytes, key, signature)) return null
    const digest = createHash('sha256').update(bytes).update(signature).digest('hex')
    return { claim: parsed.data.claim, digest }
  } catch {
    return null
  }
}
