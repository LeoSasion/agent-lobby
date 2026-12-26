import { termsDigest, validateResult, type Terms, type Result } from './core.ts'
import { verifyReceipt, type TaskReceipt, type Request } from './coordinator.ts'

export type Grant = {
  coordinator: string
  worker: string
  scope: string
  approvedDigest: string
  fields: readonly string[]
}

// This local adapter has no transport and no private key. The host chooses the
// callback, grants and budget. It must persist the prepared request for retries.
export async function prepareSubmission(
  grant: Grant,
  task: { terms: Terms, receipt: TaskReceipt },
  run: (terms: Readonly<Terms>) => Promise<Result | null>,
): Promise<Extract<Request, { op: 'act' }> | null> {
  const { terms, receipt } = structuredClone(task)
  const r = verifyReceipt(receipt, grant.coordinator)
  if (r.termsDigest !== grant.approvedDigest || termsDigest(terms) !== r.termsDigest ||
      terms.item !== r.item || terms.version !== r.version || terms.requester !== grant.coordinator ||
      terms.worker !== grant.worker || terms.scope !== grant.scope ||
      !terms.fields.every(field => grant.fields.includes(field)) ||
      !['active', 'returned'].includes(r.status) || Date.now() >= terms.expiresAt) {
    throw new Error('LOCAL_GRANT_MISMATCH')
  }
  const answer = await run(structuredClone(terms))
  if (answer === null) return null
  const result = structuredClone(answer)
  validateResult(terms.fields, result)
  if (Date.now() >= terms.expiresAt) throw new Error('EXPIRED')
  return { op: 'act', commandId: 'submit/' + r.termsDigest + '/' + r.revision,
    expected: receipt, action: { type: 'submit', result } }
}
