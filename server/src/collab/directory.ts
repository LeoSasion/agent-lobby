import type { DatabaseSync } from 'node:sqlite'
import { RpcError } from './transport.ts'

export type Card = { skill: string, fields: string[] }
export type DirectoryRequest =
  | { op: 'advertise', cards: Card[], ttlMs: number }
  | { op: 'withdraw' }
  | { op: 'discover', scope?: string, skill?: string, fields?: string[], after?: number }

function label(value: unknown, limit: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= limit
    && value.trim() === value && value.normalize('NFC') === value
    && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
}

export function validSkill(value: unknown): value is string {
  return label(value, 64)
}

export function validFields(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= 16
    && value.every(validSkill) && new Set(value).size === value.length
}

function validCard(card: Card) {
  return card && typeof card === 'object' && Object.keys(card).length === 2
    && validSkill(card.skill) && validFields(card.fields)
}

const liveCards = `FROM capabilities c JOIN peers p ON p.id=c.id AND p.scope=c.scope
  WHERE p.status='active' AND p.role='worker' AND c.expires>?`
const pageSize = 32 // Leaves room for the signed envelope even at maximum label sizes.

/** The coordinator calls handle inside the same transaction as its pairing checks. */
export class Directory {
  readonly #db: DatabaseSync

  constructor(db: DatabaseSync) {
    this.#db = db
    db.exec(`CREATE TABLE IF NOT EXISTS capabilities (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL REFERENCES peers(id) ON DELETE CASCADE,
      scope TEXT NOT NULL, skill TEXT NOT NULL, fields TEXT NOT NULL, expires INTEGER NOT NULL,
      UNIQUE(id,skill)
    ) STRICT`)
  }

  matches(actor: string, scope: string, skill: string, fields: readonly string[], now: number): boolean {
    if (!validSkill(skill) || !validFields(fields)) return false
    const row = this.#db.prepare(`SELECT c.fields ${liveCards} AND c.id=? AND c.scope=? AND c.skill=?`)
      .get(now, actor, scope, skill)
    if (!row) return false
    const advertised: string[] = JSON.parse(String(row.fields))
    return fields.every(field => advertised.includes(field))
  }

  handle(actor: string, host: boolean, req: DirectoryRequest, now: number) {
    if (req.op === 'discover') {
      if (!host) throw new RpcError('HOST_ONLY')
      const { scope, skill, fields, after = 0 } = req
      if ((scope !== undefined && !label(scope, 128)) || (skill !== undefined && !validSkill(skill))
          || (fields !== undefined && !validFields(fields)) || !Number.isSafeInteger(after) || after < 0) {
        throw new RpcError('INVALID_REQUEST')
      }
      const rows = this.#db.prepare(`SELECT c.seq,c.id,c.scope,c.skill,c.fields,c.expires ${liveCards}
        AND c.seq>? AND (? IS NULL OR c.scope=?) AND (? IS NULL OR c.skill=?)
        AND NOT EXISTS (SELECT value FROM json_each(?) EXCEPT SELECT value FROM json_each(c.fields))
        ORDER BY c.seq LIMIT ?`)
        .all(now, after, scope ?? null, scope ?? null, skill ?? null, skill ?? null,
          JSON.stringify(fields ?? []), pageSize + 1)
      const next = rows.length > pageSize ? Number(rows[pageSize - 1].seq) : null
      const cards = rows.slice(0, pageSize).map(row => ({
        id: String(row.id), scope: String(row.scope), skill: String(row.skill),
        fields: JSON.parse(String(row.fields)) as string[], expiresAt: Number(row.expires),
      }))
      return { cards, next }
    }

    const peer = this.#db.prepare("SELECT scope FROM peers WHERE id=? AND status='active' AND role='worker'")
      .get(actor)
    if (host || !peer) throw new RpcError('WORKER_ONLY')
    if (req.op === 'withdraw') {
      const { changes } = this.#db.prepare('DELETE FROM capabilities WHERE id=?').run(actor)
      return { count: Number(changes) }
    }
    const { cards, ttlMs } = req
    if (req.op !== 'advertise' || !Number.isSafeInteger(ttlMs) || ttlMs < 5000 || ttlMs > 3_600_000
        || !Array.isArray(cards) || !cards.length || cards.length > 8 || !cards.every(validCard)
        || new Set(cards.map(c => c.skill)).size !== cards.length) throw new RpcError('INVALID_REQUEST')

    const expiresAt = now + ttlMs
    // Renew in place so a refresh does not move a skill across a discovery cursor.
    this.#db.prepare('DELETE FROM capabilities WHERE id=? AND skill NOT IN (SELECT value FROM json_each(?))')
      .run(actor, JSON.stringify(cards.map(c => c.skill)))
    const upsert = this.#db.prepare(`INSERT INTO capabilities(id,scope,skill,fields,expires) VALUES (?,?,?,?,?)
      ON CONFLICT(id,skill) DO UPDATE SET scope=excluded.scope,fields=excluded.fields,expires=excluded.expires`)
    for (const card of cards) upsert.run(actor, peer.scope, card.skill, JSON.stringify(card.fields), expiresAt)
    return { count: cards.length, expiresAt }
  }
}
