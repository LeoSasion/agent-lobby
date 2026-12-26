import { DatabaseSync } from 'node:sqlite'
import type { Receipt, State, TaskStore } from './core.ts'

// Keep task data separate from the arena snapshot. A command never commits without
// its receipt, the new state and the corresponding participant inbox update.
export class SqliteTasks implements TaskStore {
  readonly db: DatabaseSync

  constructor(path: string, issuer: string) {
    this.db = new DatabaseSync(path)
    try {
      this.db.exec(`
        PRAGMA busy_timeout = 3000;
        PRAGMA synchronous = FULL;
        CREATE TABLE IF NOT EXISTS identity (
          singleton INTEGER PRIMARY KEY CHECK(singleton = 1), issuer TEXT NOT NULL
        ) STRICT;
        CREATE TABLE IF NOT EXISTS peers (
          id TEXT PRIMARY KEY, controller TEXT NOT NULL, role TEXT NOT NULL, scope TEXT NOT NULL,
          status TEXT NOT NULL, token TEXT, deadline INTEGER
        ) STRICT;
        CREATE TABLE IF NOT EXISTS commands (
          seq INTEGER PRIMARY KEY, actor TEXT NOT NULL, id TEXT NOT NULL,
          fingerprint TEXT NOT NULL, receipt TEXT NOT NULL, UNIQUE(actor, id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS items (
          id TEXT PRIMARY KEY, seq INTEGER UNIQUE NOT NULL REFERENCES commands(seq),
          worker TEXT NOT NULL, reviewer TEXT NOT NULL, deadline INTEGER NOT NULL,
          state TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS by_worker ON items(worker, seq);
        CREATE INDEX IF NOT EXISTS by_reviewer ON items(reviewer, seq);
      `)
      this.db.prepare('INSERT OR IGNORE INTO identity VALUES(1, ?)').run(issuer)
      if (this.db.prepare('SELECT issuer FROM identity').get()?.issuer !== issuer) {
        throw new Error('Coordinator key does not match the task database')
      }
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  transaction<T>(run: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = run()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  item(id: string): State | undefined {
    const row = this.db.prepare('SELECT state FROM items WHERE id=?').get(id)
    if (!row) return
    const state: State = JSON.parse(String(row.state))
    Object.freeze(state.receipt)
    if (state.result) Object.freeze(state.result)
    return state
  }

  command(actor: string, commandId: string) {
    const row = this.db.prepare('SELECT fingerprint,receipt FROM commands WHERE actor=? AND id=?')
      .get(actor, commandId)
    if (!row) return
    const receipt: Receipt = JSON.parse(String(row.receipt))
    return { fingerprint: String(row.fingerprint), receipt: Object.freeze(receipt) }
  }

  save(next: State, fingerprint: string) {
    const { terms: t, receipt: r } = next
    const { lastInsertRowid } = this.db.prepare(
      'INSERT INTO commands(actor,id,fingerprint,receipt) VALUES (?,?,?,?)'
    ).run(r.actor, r.commandId, fingerprint, JSON.stringify(r))
    this.db.prepare(`INSERT INTO items VALUES (?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET seq=excluded.seq, worker=excluded.worker,
        reviewer=excluded.reviewer, deadline=excluded.deadline, state=excluded.state`)
      .run(t.item, lastInsertRowid, t.worker, t.reviewer, t.expiresAt, JSON.stringify(next))
  }

  // Pull current assignments, not historical messages. A replacement agreement
  // removes the old participants' inbox entries in the same transaction.
  inbox(actor: string, isHost: boolean, after: number, now: number) {
    const rows = this.db.prepare(`SELECT i.seq,c.receipt FROM items i JOIN commands c ON c.seq=i.seq
      WHERE i.seq>? AND i.deadline>? AND (?=1 OR i.worker=? OR i.reviewer=?)
      ORDER BY i.seq LIMIT 50`).all(after, now, Number(isHost), actor, actor)
    return rows.map(row => {
      const { item, version, revision, status }: Receipt = JSON.parse(String(row.receipt))
      return { seq: row.seq, item, version, revision, status }
    })
  }
}
