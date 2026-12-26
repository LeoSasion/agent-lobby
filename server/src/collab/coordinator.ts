import { randomBytes, type KeyObject } from 'node:crypto'
import { parsePublic, publicId, signPayload, verifySigned, type Signed } from '../network/signatures.ts'
import { TaskError, TaskKernel, type Terms, type Receipt, type Action } from './core.ts'
import { Board, type BoardRequest } from './board.ts'
import { Directory, type DirectoryRequest } from './directory.ts'
import { SqliteTasks } from './store.ts'
import { RpcError } from './transport.ts'

const PURPOSE = 'collab/v1/receipt'
type Role = 'worker' | 'reviewer'
type Peer = { id: string, controller: string, role: Role, scope: string }
export type TaskReceipt = Signed<Receipt>
export type Request =
  | DirectoryRequest | BoardRequest
  | { op: 'invite', peer: string, controller: string, role: Role, scope: string }
  | { op: 'pair', token: string, role: Role, scope: string }
  | { op: 'remove', peer: string }
  | { op: 'peers' | 'whoami' }
  | { op: 'inbox', after?: number }
  | { op: 'open', commandId: string, terms: Terms & { scope: string } }
  | { op: 'act', commandId: string, expected: TaskReceipt, action: Action }
  | { op: 'task' | 'withdrawalReceipt', item: string }
  | { op: 'read', expected: TaskReceipt }
  | { op: 'submission', commandId: string }

function requireThat(ok: unknown, code = 'INVALID_REQUEST'): asserts ok {
  if (!ok) throw new RpcError(code)
}
function label(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128
    && Buffer.from(value).toString() === value && value.trim() === value && value.normalize('NFC') === value && !/[\x00-\x1f\x7f]/u.test(value)
}

export function verifyReceipt(receipt: unknown, issuer: string): Receipt {
  try { return verifySigned<Receipt>(receipt, PURPOSE, issuer) }
  catch { throw new RpcError('INVALID_RECEIPT') }
}

/** A single coordinator owns ordering. The only source of actor IDs is the signed transport. */
export class Coordinator {
  readonly id: string
  readonly #key: KeyObject
  readonly #store: SqliteTasks
  readonly #directory: Directory
  readonly #board: Board
  readonly #clock: () => number

  constructor(path: string, key: KeyObject, clock: () => number = Date.now) {
    this.id = publicId(key)
    this.#key = key
    this.#store = new SqliteTasks(path, this.id)
    this.#directory = new Directory(this.#store.db)
    this.#board = new Board(this.#store, this.#directory, this.id)
    this.#clock = clock
  }
  close() { this.#store.db.close() }

  handle(actor: string, body: unknown) {
    requireThat(body && typeof body === 'object' && !Array.isArray(body))
    const req = body as Request
    const host = actor === this.id
    const db = this.#store.db
    try {
      return this.#store.transaction(() => {
        const now = this.#clock()
        // A grant is bound to a previously verified public ID. The invitee
        // explicitly acknowledges the role and scope. Revocation retires the ID.
        if (req.op === 'invite') {
          requireThat(host, 'HOST_ONLY')
          try { parsePublic(req.peer) } catch { throw new RpcError('INVALID_PEER') }
          requireThat(req.peer !== actor && label(req.controller) && label(req.scope)
            && (req.role === 'worker' || req.role === 'reviewer'))
          const token = randomBytes(24).toString('base64url')
          const deadline = now + 300_000
          db.prepare("DELETE FROM peers WHERE status='pending' AND deadline<=?").run(now)
          requireThat(!db.prepare('SELECT 1 FROM peers WHERE id=?').get(req.peer), 'ALREADY_KNOWN')
          requireThat(Number(db.prepare("SELECT count(*) AS n FROM peers WHERE status!='disabled'").get()?.n)
            < 128, 'DIRECTORY_FULL')
          db.prepare("INSERT INTO peers VALUES(?,?,?,?,'pending',?,?)")
            .run(req.peer, req.controller, req.role, req.scope, token, deadline)
          return { op: 'pair', role: req.role, scope: req.scope, token }
        }
        if (req.op === 'pair') {
          requireThat(label(req.token) && label(req.scope) && label(req.role))
          const { changes } = db.prepare(`UPDATE peers SET status='active', token=NULL, deadline=NULL
            WHERE status='pending' AND id=? AND token=? AND role=? AND scope=? AND deadline>?`)
            .run(actor, req.token, req.role, req.scope, now)
          requireThat(changes === 1, 'INVALID_INVITE')
          return { coordinator: this.id, id: actor, role: req.role, scope: req.scope }
        }
        if (req.op === 'remove') {
          requireThat(host, 'HOST_ONLY')
          requireThat(label(req.peer))
          const { changes } = db.prepare(`UPDATE peers SET status='disabled', token=NULL, deadline=NULL
            WHERE id=? AND status!='disabled'`).run(req.peer)
          requireThat(changes === 1, 'UNKNOWN_PEER')
          return { removed: req.peer }
        }

        const peers = db.prepare("SELECT id,controller,role,scope FROM peers WHERE status='active'").all()
          // SQLite rows have no prototype. Export plain data for signed responses.
          .map(row => ({ ...row }) as Peer)
        const peer = peers.find(p => p.id === actor)
        requireThat(host || peer, 'NOT_PAIRED')
        if (req.op === 'whoami') {
          return host ? { id: actor, role: 'requester' } : { id: actor, role: peer!.role, scope: peer!.scope }
        }
        if (req.op === 'peers') {
          requireThat(host, 'HOST_ONLY')
          return { peers }
        }
        // Controller names come from the host, never the peer's assertion.
        const roster = Object.fromEntries(peers.map(p => [p.id, p.controller]))
        roster[this.id] = 'self'
        const kernel = new TaskKernel(roster, () => now, this.#store)
        const sign = (receipt: Receipt) => signPayload(this.#key, PURPOSE, receipt)
        this.#board.sweep(kernel, now)
        if (req.op === 'inbox') {
          const after = req.after ?? 0
          requireThat(Number.isSafeInteger(after) && after >= 0)
          return { items: this.#store.inbox(actor, host, after, now) }
        }

        switch (req.op) {
          case 'advertise': case 'withdraw': case 'discover':
            return this.#directory.handle(actor, host, req, now)
          case 'publish': case 'offers': case 'claim': case 'release': case 'cancel':
            return this.#board.handle(actor, req, now, peers, kernel, sign)
          case 'open': {
            requireThat(host, 'HOST_ONLY')
            const t = req.terms
            requireThat(t && label(t.item) && label(t.scope) && label(req.commandId)
              && t.requester === actor && t.independent !== false && t.skill === undefined
              && !req.commandId.startsWith('@pool/'))
            requireThat(!this.#board.has(t.item), 'ITEM_ALREADY_EXISTS')
            // An exact retry returns a historical receipt even if a collaborator
            // has since left. The kernel rejects a changed command fingerprint.
            if (!this.#store.command(actor, req.commandId)) {
              for (const role of ['worker', 'reviewer'] as const) {
                requireThat(peers.some(p => p.id === t[role] && p.role === role && p.scope === t.scope),
                  'GRANT_MISMATCH')
              }
            }
            return sign(kernel.open(actor, req.commandId, t))
          }
          case 'act': {
            requireThat(label(req.commandId) && !req.commandId.startsWith('@pool/'))
            const expected = verifyReceipt(req.expected, this.id)
            if (req.action?.type === 'revoke' && this.#board.has(expected.item)) {
              requireThat(host, 'HOST_ONLY')
            }
            const receipt = kernel.act(actor, req.commandId, expected, req.action)
            this.#board.record(receipt)
            return sign(receipt)
          }
          case 'withdrawalReceipt': {
            // The host may have missed a last-minute submission while offline.
            // Recover only the proof needed to close the expired agreement.
            requireThat(host, 'HOST_ONLY')
            requireThat(label(req.item))
            const current = this.#store.item(req.item)
            requireThat(current && current.terms.expiresAt <= now &&
              ['offered', 'active', 'submitted', 'returned'].includes(current.receipt.status), 'NOT_PENDING')
            return sign(current.receipt)
          }
          case 'task': {
            requireThat(label(req.item))
            const { terms, receipt } = kernel.task(actor, req.item)
            return { terms, receipt: sign(receipt) }
          }
          case 'submission': {
            // A lost acknowledgement can be reconciled without resending the result.
            requireThat(label(req.commandId))
            const old = this.#store.command(actor, req.commandId)?.receipt
            return { receipt: old?.status === 'submitted' ? sign(old) : null }
          }
          case 'read':
            return { result: kernel.readResult(actor, verifyReceipt(req.expected, this.id)) }
          default: throw new RpcError('INVALID_REQUEST')
        }
      })
    } catch (error) {
      if (!(error instanceof TaskError)) throw error
      // Do not reveal whether an unrelated item exists.
      if (['not a participant', 'unknown item'].includes(error.message)) throw new RpcError('NOT_FOUND')
      throw new RpcError(error.message.toUpperCase().replaceAll(' ', '_'))
    }
  }
}
