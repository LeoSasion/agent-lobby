import { type KeyObject } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import { normalizeOrigin, parsePublic, publicId } from '../network/signatures.ts'
import { runAgent, validateAdapter, type Adapter } from './adapter.ts'
import { postingId, type Offer, type OfferPage } from './board.ts'
import { verifyReceipt, type Request, type TaskReceipt } from './coordinator.ts'
import { termsDigest, type Terms } from './core.ts'
import { validFields, validSkill, type Card } from './directory.ts'
import { call, RpcError } from './transport.ts'
import { prepareSubmission } from './worker.ts'

export type Policy = {
  origin: string, coordinator: string, worker: string, reviewers: string[], scope: string,
  maxJobs: number, timeoutMs: number, skills: (Card & { adapter: Adapter })[]
}
type Claim = { terms: Terms, receipt: TaskReceipt, leaseUntil: number }
type Submit = Extract<Request, { op: 'act' }>
type Options = { ca?: Buffer, watch?: boolean, signal?: AbortSignal, report?: (event: object) => void }

export function policyFor(source: unknown, worker: string): Policy {
  try {
    const p = source as Policy
    parsePublic(p.coordinator)
    if (Object.keys(p).length !== 8 || p.worker !== worker || p.coordinator === worker ||
        !Array.isArray(p.reviewers) || !p.reviewers.length || p.reviewers.length > 128 ||
        !validSkill(p.scope) || !Number.isInteger(p.maxJobs) || p.maxJobs < 1 || p.maxJobs > 100 ||
        !Number.isInteger(p.timeoutMs) || p.timeoutMs < 100 || p.timeoutMs > 600_000 ||
        !Array.isArray(p.skills) || !p.skills.length || p.skills.length > 8 ||
        new Set(p.skills.map(s => s.skill)).size !== p.skills.length) throw Error()
    for (const reviewer of p.reviewers) {
      parsePublic(reviewer)
      if (reviewer === worker || reviewer === p.coordinator) throw Error()
    }
    const skills = p.skills.map(s => {
      if (Object.keys(s).length !== 3 || !validSkill(s.skill) || !validFields(s.fields)) throw Error()
      return { skill: s.skill, fields: [...s.fields], adapter: validateAdapter(s.adapter) }
    })
    return { ...p, reviewers: [...p.reviewers], origin: normalizeOrigin(p.origin), skills }
  } catch { throw new RpcError('INVALID_POLICY') }
}

function matches(p: Policy, offer: Offer) {
  if (offer.scope !== p.scope || !p.reviewers.includes(offer.reviewer) ||
      !validFields(offer.fields) || offer.expiresAt <= Date.now() + 500 || offer.leaseMs < 5000) return
  return p.skills.find(s => s.skill === offer.skill && offer.fields.every(f => s.fields.includes(f)))
}

function checkAssignment(p: Policy, o: Offer, task: Claim) {
  const { terms: t, receipt, leaseUntil } = task
  const r = verifyReceipt(receipt, p.coordinator)
  if (!matches(p, o) || r.status !== 'active' || r.actor !== p.worker ||
      r.item !== o.item || r.version !== o.version || r.termsDigest !== termsDigest(t) ||
      t.requester !== p.coordinator || t.worker !== p.worker || t.reviewer !== o.reviewer ||
      t.item !== o.item || t.version !== o.version || t.scope !== o.scope || t.skill !== o.skill ||
      t.expiresAt !== o.expiresAt || JSON.stringify(t.fields) !== JSON.stringify(o.fields) ||
      postingId({ ...o, criteria: t.criteria }) !== o.posting ||
      !Number.isSafeInteger(leaseUntil) || leaseUntil !== Math.min(t.expiresAt, r.at + o.leaseMs)) {
    throw new RpcError('ASSIGNMENT_MISMATCH')
  }
  return r
}

// A private per-identity journal protects the local process boundary. A second
// runner cannot start the same lease, and a pending result survives connection loss.
export async function runWorker(path: string, key: KeyObject, source: unknown, options: Options = {}) {
  const p = policyFor(source, publicId(key))
  const send = (req: Request) => call(key, p.origin, p.coordinator, req, { ca: options.ca })
  const cards = p.skills.map(({ skill, fields }) => ({ skill, fields }))
  const stats = { claimed: 0, submitted: 0, released: 0, recovered: 0, failed: 0 }
  const db = new DatabaseSync(path)
  const clear = (ref: string) => db.prepare('DELETE FROM work WHERE ref=?').run(ref)
  const refFor = (o: Offer) => JSON.stringify([p.coordinator, p.worker, o.posting, o.version])
  const reference = (o: Offer) => ({ item: o.item, posting: o.posting, version: o.version })

  async function deliver(offer: Offer, request: Submit, recovery: boolean) {
    const ref = refFor(offer)
    if (options.signal?.aborted || !matches(p, offer)) return
    const confirm = (proof: unknown) => {
      const ack = verifyReceipt(proof, p.coordinator)
      if (ack.status !== 'submitted' || ack.actor !== p.worker || ack.commandId !== request.commandId ||
          ack.termsDigest !== request.expected.payload.termsDigest) throw new RpcError('INVALID_RECEIPT')
      clear(ref)
      stats.submitted++
      if (recovery) stats.recovered++
      options.report?.({ item: offer.item, status: 'submitted', version: offer.version })
    }
    if (recovery) {
      const old = await send({ op: 'submission', commandId: request.commandId }) as { receipt: TaskReceipt | null }
      if (old.receipt) return confirm(old.receipt)
    }
    // Re-check the current grant and lease before disclosing the queued output.
    let current: Claim
    try {
      current = await send({ op: 'claim', ...reference(offer) }) as Claim
    } catch (error) {
      if (!(error instanceof RpcError) || error.message !== 'OFFER_UNAVAILABLE') throw error
      clear(ref)
      options.report?.({ item: offer.item, status: 'no_longer_claimed' })
      return
    }
    checkAssignment(p, offer, current)
    if (current.receipt.signature !== request.expected.signature || current.leaseUntil <= Date.now()) {
      clear(ref)
      return
    }
    if (!options.signal?.aborted) confirm(await send(request))
  }

  async function execute(offer: Offer) {
    const skill = matches(p, offer)
    if (!skill) return
    let task: Claim
    try { task = await send({ op: 'claim', ...reference(offer) }) as Claim }
    catch (err) {
      if (err instanceof RpcError && err.message === 'OFFER_UNAVAILABLE') return
      throw err
    }
    const receipt = checkAssignment(p, offer, task)
    const ref = refFor(offer)
    if (!db.prepare('INSERT OR IGNORE INTO work(ref,host,deadline) VALUES(?,?,?)')
      .run(ref, p.coordinator, task.leaseUntil).changes) return
    stats.claimed++
    let request: Submit | null = null
    let status = 'declined'
    try {
      request = await prepareSubmission({
        coordinator: p.coordinator, worker: p.worker, scope: p.scope,
        approvedDigest: receipt.termsDigest, fields: skill.fields,
      }, task, async terms => {
        if (options.signal?.aborted) return null
        if (task.leaseUntil <= Date.now() + 500) throw new Error('AGENT_EXPIRED')
        return runAgent(skill.adapter, {
          item: terms.item, scope: p.scope, skill: skill.skill, criteria: terms.criteria,
          fields: terms.fields, expiresAt: task.leaseUntil - 500,
        }, p.timeoutMs, options.signal)
      })
    } catch (error) {
      if (!options.signal?.aborted) stats.failed++
      status = error instanceof Error && /^AGENT_[A-Z_]+$/.test(error.message) ? error.message : 'AGENT_FAILED'
    }

    if (!request || options.signal?.aborted) {
      const retry = status !== 'declined' || !!options.signal?.aborted
      try { await send({ op: 'release', ...reference(offer), retry }) }
      catch (err) {
        if (!(err instanceof RpcError) || err.message !== 'OFFER_UNAVAILABLE') throw err
      }
      clear(ref)
      stats.released++
      options.report?.({ item: offer.item, status: options.signal?.aborted ? 'stopped' : status })
      return
    }
    db.prepare('UPDATE work SET pending=? WHERE ref=?').run(JSON.stringify({ offer, request }), ref)
    await deliver(offer, request, false)
  }

  try {
    db.exec(`CREATE TABLE IF NOT EXISTS work (
      ref TEXT PRIMARY KEY, host TEXT NOT NULL, deadline INTEGER NOT NULL, pending TEXT
    ) STRICT`)
    const announce = async () => {
      await send({ op: 'advertise', cards, ttlMs: 120_000 })
      return Date.now() + 60_000
    }
    let refresh = 0
    let backoff = 1000
    const wait = (ms: number) => delay(ms, undefined, { signal: options.signal }).catch(error => {
      if (!options.signal?.aborted) throw error
    })
    while (!options.signal?.aborted) {
      try {
        if (refresh === 0) {
          const identity = await send({ op: 'whoami' }) as { id: string, role: string, scope: string }
          if (identity.id !== p.worker || identity.scope !== p.scope || identity.role !== 'worker') {
            throw new RpcError('INVALID_GRANT')
          }
          refresh = await announce()
          for (const row of db.prepare('SELECT pending FROM work WHERE host=? AND pending IS NOT NULL').all(p.coordinator)) {
            if (options.signal?.aborted) return stats
            const { offer, request } = JSON.parse(String(row.pending))
            await deliver(offer, request, true)
          }
        }
        db.prepare('DELETE FROM work WHERE deadline<=?').run(Date.now())
        let after: number | null = 0
        do {
          if (options.signal?.aborted || stats.claimed >= p.maxJobs) return stats
          if (Date.now() >= refresh) refresh = await announce()
          const page: OfferPage = await send({ op: 'offers', after }) as OfferPage
          for (const offer of page.offers) {
            if (options.signal?.aborted || stats.claimed >= p.maxJobs) return stats
            if (Date.now() >= refresh) refresh = await announce()
            await execute(offer)
          }
          after = page.next
        } while (after !== null)
        if (!options.watch || stats.claimed >= p.maxJobs) break
        backoff = 1000
        await wait(3000)
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code ?? ''
        if (!options.watch || !['ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'EPIPE',
          'ENETUNREACH', 'EHOSTUNREACH', 'ABORT_ERR', 'EAI_AGAIN'].includes(code)) throw error
        options.report?.({ status: 'reconnecting', delayMs: backoff })
        refresh = 0
        await wait(backoff)
        backoff = Math.min(backoff * 2, 30_000)
      }
    }
    return stats
  } finally { db.close() }
}
