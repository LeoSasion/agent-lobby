import { createHash } from 'node:crypto'
import { type TaskKernel, type Terms, type Receipt } from './core.ts'
import { validFields, validSkill, type Directory } from './directory.ts'
import type { SqliteTasks } from './store.ts'
import { RpcError } from './transport.ts'

export type Job = {
  item: string, scope: string, skill: string, fields: string[], reviewer: string,
  criteria: string, expiresAt: number, leaseMs: number
}
export type Offer = Omit<Job, 'criteria'> & { posting: string, version: number }
export type OfferPage = { offers: Offer[], next: number | null }
type Ref = { item: string, posting: string, version: number }
export type BoardRequest =
  | { op: 'publish', job: Job }
  | { op: 'offers', after?: number }
  | ({ op: 'claim' | 'cancel' } & Ref)
  | ({ op: 'release', retry?: boolean } & Ref)

type Peer = { id: string, controller: string, scope: string, role: 'worker' | 'reviewer' }
type Row = { seq: number, job: string, posting: string, version: number, status: string,
  worker: string | null, until: number | null }

export function postingId(j: Job) {
  return createHash('sha256').update(JSON.stringify([j.item, j.scope, j.skill, j.fields,
    j.reviewer, j.criteria, j.expiresAt, j.leaseMs])).digest('hex')
}

function check(condition: unknown, code = 'INVALID_REQUEST'): asserts condition {
  if (!condition) throw new RpcError(code)
}

function id(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.length <= 128 && value.trim() === value
    && value.normalize('NFC') === value && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
}

// All mutations share the coordinator's BEGIN IMMEDIATE transaction with the
// original task kernel. A lease only applies until the first submission.
export class Board {
  readonly #store: SqliteTasks
  readonly #directory: Directory
  readonly #host: string

  constructor(store: SqliteTasks, directory: Directory, host: string) {
    this.#store = store
    this.#directory = directory
    this.#host = host
    store.db.exec(`
      CREATE TABLE IF NOT EXISTS postings (
        seq INTEGER PRIMARY KEY, item TEXT UNIQUE NOT NULL, posting TEXT NOT NULL,
        job TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL,
        worker TEXT, until INTEGER, deadline INTEGER NOT NULL, reviewer TEXT NOT NULL
      ) STRICT;
      CREATE INDEX IF NOT EXISTS posting_status ON postings(status,seq);
      CREATE TABLE IF NOT EXISTS passes (
        item TEXT NOT NULL, worker TEXT NOT NULL, retry_at INTEGER, PRIMARY KEY(item,worker)
      ) STRICT;
    `)
  }

  has(item: string) {
    return !!this.#store.db.prepare('SELECT 1 FROM postings WHERE item=?').get(item)
  }

  // A declined job does not immediately return to the same worker. A timed-out
  // job may be taken by a recovered worker, but only with a new version.
  #release(kernel: TaskKernel, item: string, reason: 'declined' | 'timeout' | 'cancelled' | 'interrupted', retryAt?: number) {
    const state = this.#store.item(item)!
    const { worker, version } = state.terms
    kernel.act(this.#host, '@pool/close/' + state.receipt.termsDigest, state.receipt,
      { type: 'revoke', reason })
    if (reason === 'declined' || reason === 'interrupted') {
      this.#store.db.prepare('INSERT OR REPLACE INTO passes VALUES (?,?,?)').run(item, worker, retryAt ?? null)
    }
    const available = reason !== 'cancelled'
    this.#store.db.prepare('UPDATE postings SET worker=NULL,until=NULL,status=?,version=? WHERE item=?')
      .run(available ? 'waiting' : 'cancelled', version + Number(available), item)
  }

  sweep(kernel: TaskKernel, now: number) {
    const db = this.#store.db
    const due = db.prepare(`SELECT b.item,b.status,b.deadline,r.status AS review FROM postings b
      JOIN peers p ON p.id=b.worker JOIN peers r ON r.id=b.reviewer
      WHERE b.status IN ('claimed','returned') AND
        (b.until<=? OR b.deadline<=? OR p.status!='active' OR r.status!='active')`).all(now, now)
    for (const row of due) {
      this.#release(kernel, String(row.item), row.review !== 'active' || row.status === 'returned' ? 'cancelled' : 'timeout')
    }
    db.prepare(`UPDATE postings SET status='expired' WHERE status='waiting' AND deadline<=?`).run(now)
    db.prepare(`UPDATE postings SET status='cancelled' WHERE status='waiting'
      AND reviewer IN (SELECT id FROM peers WHERE status='disabled')`).run()
  }

  // Ignore historical retries, which intentionally return the original proof.
  record(receipt: Receipt) {
    if (!this.has(receipt.item)) return
    const current = this.#store.item(receipt.item)!.receipt
    if (current.version !== receipt.version || current.revision !== receipt.revision) return
    const status = receipt.status === 'revoked' ? 'cancelled' : receipt.status
    this.#store.db.prepare('UPDATE postings SET status=?,until=NULL WHERE item=?').run(status, receipt.item)
  }

  handle(actor: string, req: BoardRequest, now: number, peers: Peer[], kernel: TaskKernel,
         sign: (r: Receipt) => unknown) {
    const db = this.#store.db
    const host = actor === this.#host
    const peer = peers.find(p => p.id === actor)
    if (req.op === 'publish') {
      check(host, 'HOST_ONLY')
      const j = req.job
      check(j && Object.keys(j).length === 8 && id(j.item) && id(j.scope) && id(j.reviewer)
        && validSkill(j.skill) && validFields(j.fields) && typeof j.criteria === 'string'
        && j.criteria.trim() && Buffer.byteLength(JSON.stringify(j.criteria)) <= 16_384
        && Number.isSafeInteger(j.leaseMs) && j.leaseMs >= 5000 && j.leaseMs <= 3600_000
        && Number.isSafeInteger(j.expiresAt))
      const posting = postingId(j)
      const existing = db.prepare('SELECT posting FROM postings WHERE item=?').get(j.item)
      if (existing) {
        check(existing.posting === posting, 'POSTING_CONFLICT')
      } else {
        check(j.expiresAt > now, 'EXPIRED')
        check(!this.#store.item(j.item), 'ITEM_ALREADY_EXISTS')
        check(peers.some(p => p.role === 'reviewer' && p.scope === j.scope && p.id === j.reviewer
          && p.controller !== 'self'), 'GRANT_MISMATCH')
        db.prepare(`INSERT INTO postings(item, posting, job, version, status, deadline, reviewer)
          VALUES (?,?,?,1,'waiting',?,?)`).run(j.item, posting, JSON.stringify(j), j.expiresAt, j.reviewer)
      }
      return { item: j.item, posting }
    }

    const eligible = (j: Job) => peer?.role === 'worker' && peer.scope === j.scope
      && peer.controller !== 'self' && peers.some(p => p.id === j.reviewer && p.controller !== peer.controller)
      && this.#directory.matches(actor, j.scope, j.skill, j.fields, now)
      && !db.prepare('SELECT 1 FROM passes WHERE item=? AND worker=? AND (retry_at IS NULL OR retry_at>?)').get(j.item, actor, now)

    if (req.op === 'offers') {
      check(host || peer?.role === 'worker', 'WORKER_ONLY')
      const after = req.after ?? 0
      check(Number.isSafeInteger(after) && after >= 0)
      const rows = db.prepare(`SELECT * FROM postings WHERE seq>? AND (?=1 OR status='waiting')
        ORDER BY seq LIMIT 33`).all(after, Number(host)) as Row[]
      const next = rows.length > 32 ? rows[31].seq : null
      const offers = []
      for (const row of rows.slice(0, 32)) {
        const j: Job = JSON.parse(row.job)
        if (!host && !eligible(j)) continue
        // Never list criteria, controllers or other candidates to workers.
        const { criteria: _, ...meta } = j
        const summary = { ...meta, posting: row.posting, version: row.version }
        offers.push(host ? { ...summary, status: row.status, worker: row.worker, leaseUntil: row.until } : summary)
      }
      return { offers, next }
    }

    check(id(req.item) && Number.isSafeInteger(req.version) && typeof req.posting === 'string')
    const row = db.prepare('SELECT * FROM postings WHERE item=?').get(req.item) as Row | undefined
    check(row && row.version === req.version && row.posting === req.posting, 'OFFER_UNAVAILABLE')
    const j: Job = JSON.parse(row.job)
    if (req.op === 'cancel') {
      check(host, 'HOST_ONLY')
      if (row.status === 'claimed' || row.status === 'returned') this.#release(kernel, j.item, 'cancelled')
      else {
        check(['waiting', 'cancelled'].includes(row.status), 'OFFER_UNAVAILABLE')
        db.prepare("UPDATE postings SET status='cancelled' WHERE item=?").run(j.item)
      }
      return { cancelled: j.item }
    }
    if (req.op === 'release') {
      check(row.status === 'claimed' && row.worker === actor, 'OFFER_UNAVAILABLE')
      check(req.retry === undefined || typeof req.retry === 'boolean')
      if (req.retry) this.#release(kernel, j.item, 'interrupted', now + 30_000)
      else this.#release(kernel, j.item, 'declined')
      return { released: j.item }
    }
    if (row.status === 'claimed' && row.worker === actor) {
      const { terms, receipt } = kernel.task(actor, j.item)
      return { terms, receipt: sign(receipt), leaseUntil: row.until }
    }
    check(row.status === 'waiting' && eligible(j), 'OFFER_UNAVAILABLE')
    const { leaseMs, ...base } = j
    const terms: Terms = { ...base, version: row.version, requester: this.#host, worker: actor }
    const suffix = row.posting + '/' + row.version
    const offer = kernel.open(this.#host, '@pool/open/' + suffix, terms)
    const active = kernel.act(actor, '@pool/accept/' + suffix, offer, { type: 'accept' })
    const leaseUntil = Math.min(now + leaseMs, j.expiresAt)
    db.prepare("UPDATE postings SET status='claimed',worker=?,until=? WHERE item=?")
      .run(actor, leaseUntil, j.item)
    return { terms, receipt: sign(active), leaseUntil }
  }
}
