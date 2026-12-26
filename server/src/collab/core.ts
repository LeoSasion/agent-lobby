import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

// 内核只负责状态转换。宿主负责身份核验、控制人名册、时钟、回执签名及持久化。
export interface Terms {
  item: string
  version: number
  requester: string
  worker: string
  reviewer: string
  independent?: boolean
  scope?: string
  skill?: string
  fields: readonly string[]
  criteria: string
  expiresAt: number
}

export type Result = Readonly<Record<string, string | number | boolean | null>>
export type Action =
  | { type: 'accept' }
  | { type: 'submit', result: Result }
  | { type: 'approve', digest: string }
  | { type: 'return' | 'dispute', digest: string, reason: string }
  | { type: 'revoke', reason: string }

type Status = 'offered' | 'active' | 'submitted' | 'returned' | 'approved' | 'disputed' | 'revoked'
export type Receipt = Readonly<{
  item: string
  version: number
  revision: number
  termsDigest: string
  status: Status
  actor: string
  commandId: string
  at: number
  digest?: string
  reason?: string
}>

export type State = { terms: Terms, receipt: Receipt, result?: Result }
type Cached = { fingerprint: string, receipt: Receipt }

// A durable host wraps lookup, checks and save in one transaction.
export interface TaskStore {
  item(id: string): State | undefined
  command(actor: string, commandId: string): Cached | undefined
  save(next: State, fingerprint: string): void
}

function memoryStore(): TaskStore {
  const items = new Map<string, State>()
  const commands = new Map<string, Cached>()
  return {
    item: id => items.get(id),
    command: (actor, id) => commands.get(JSON.stringify([actor, id])),
    save(next, fingerprint) {
      const { receipt } = next
      items.set(receipt.item, next)
      commands.set(JSON.stringify([receipt.actor, receipt.commandId]), { fingerprint, receipt })
    },
  }
}

export class TaskError extends Error {}

function check(condition: unknown, message: string): asserts condition {
  if (!condition) throw new TaskError(message)
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

// 任务与动作将跨节点传递，拒绝夹带未约定的字段。
function onlyKeys(value: unknown, keys: readonly string[]): boolean {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype
    && Object.keys(value).every(key => keys.includes(key))
}

const actionKeys: Record<Action['type'], readonly string[]> = {
  accept: ['type'],
  submit: ['type', 'result'],
  approve: ['type', 'digest'],
  return: ['type', 'digest', 'reason'],
  dispute: ['type', 'digest', 'reason'],
  revoke: ['type', 'reason'],
}

// 对同一运行环境中的 JSON 对象按键排序，避免字段顺序影响重试。
function hash(input: unknown): string {
  const json = JSON.stringify(input, (_, v) => {
    if (typeof v === 'number') check(Number.isFinite(v), 'invalid number')
    if (!v || typeof v !== 'object' || Array.isArray(v)) return v
    return Object.fromEntries(Object.keys(v).sort().map(key => [key, v[key]]))
  })
  return createHash('sha256').update(json).digest('hex')
}

function validateReason(reason: unknown) {
  check(text(reason), 'reason required')
  check(reason.length <= 1024, 'reason too long')
}

export function termsDigest(terms: Terms) {
  return hash(terms)
}

export function validateResult(fields: readonly string[], data: Result) {
  check(data && typeof data === 'object' && !Array.isArray(data), 'invalid result')
  check(Object.keys(data).length === fields.length
    && fields.every(key => Object.hasOwn(data, key)), 'field mismatch')
  for (const value of Object.values(data)) {
    check(value === null || typeof value === 'string' || typeof value === 'boolean'
      || Number.isFinite(value), 'invalid field value')
  }
}

export class TaskKernel {
  #owners: Map<string, string>
  #clock: () => number
  #store: TaskStore

  constructor(roster: Record<string, string>, clock: () => number = Date.now, store: TaskStore = memoryStore()) {
    this.#store = store
    this.#owners = new Map(Object.entries(roster))
    this.#clock = clock
  }

  // 只缓存成功命令，完全相同的重试取回历史回执，不再次执行。
  #once(actor: string, commandId: string, body: unknown, run: (now: number) => State): Receipt {
    check(text(actor) && text(commandId) && text(this.#owners.get(actor)), 'unknown actor or command')
    const fingerprint = hash(body)
    const cached = this.#store.command(actor, commandId)
    if (cached) {
      check(cached.fingerprint === fingerprint, 'command conflict')
      return cached.receipt
    }
    const next = run(this.#clock())
    const receipt = Object.freeze(next.receipt)
    this.#store.save(next, fingerprint)
    return receipt
  }

  open(actor: string, commandId: string, terms: Terms): Receipt {
    return this.#once(actor, commandId, { open: terms }, at => {
      check(onlyKeys(terms, ['item', 'version', 'requester', 'worker', 'reviewer',
        'independent', 'scope', 'skill', 'fields', 'criteria', 'expiresAt']), 'invalid offer')
      const t = structuredClone(terms)
      check(actor === t.requester && text(t.item) && text(t.criteria)
        && text(t.worker) && text(t.reviewer)
        && (t.scope === undefined || text(t.scope))
        && (t.skill === undefined || text(t.skill))
        && (t.independent === undefined || typeof t.independent === 'boolean'), 'invalid offer')
      check(Number.isSafeInteger(t.expiresAt) && at < t.expiresAt, 'expired')
      check(Array.isArray(t.fields) && t.fields.length > 0 && t.fields.every(text)
        && new Set(t.fields).size === t.fields.length, 'invalid fields')
      const previous = this.#store.item(t.item)
      check(!previous || (previous.receipt.status === 'revoked'
        && previous.terms.requester === actor), 'item already exists')
      check(t.version === (previous?.terms.version ?? 0) + 1, 'invalid version')

      const [a, b, c] = [t.requester, t.worker, t.reviewer].map(id => this.#owners.get(id))
      check(text(a) && text(b) && text(c), 'unknown principal')
      check(a !== b && b !== c && (t.independent === false || a !== c), 'role conflict')
      return { terms: t, receipt: {
        item: t.item, version: t.version, revision: 1, termsDigest: termsDigest(t),
        status: 'offered', actor, commandId, at,
      } }
    })
  }

  #participating(actor: string, item: string): State {
    const state = this.#store.item(item)
    check(state, 'unknown item')
    const t = state.terms
    check([t.requester, t.worker, t.reviewer].includes(actor), 'not a participant')
    return state
  }

  // 读当前约定与回执不携带交付内容。换约后按新参与者名单重新检查。
  task(actor: string, item: string): { terms: Terms, receipt: Receipt } {
    const { terms, receipt } = this.#participating(actor, item)
    check(this.#clock() < terms.expiresAt, 'expired')
    return { terms: structuredClone(terms), receipt }
  }

  #current(actor: string, expected: Receipt): State {
    check(expected && text(expected.item), 'stale receipt')
    const state = this.#participating(actor, expected.item)
    check(isDeepStrictEqual(state.receipt, expected), 'stale receipt')
    return state
  }

  readResult(actor: string, expected: Receipt): Result {
    const state = this.#current(actor, expected)
    check(this.#clock() < state.terms.expiresAt, 'expired')
    check(state.result, 'result unavailable')
    return state.result
  }

  act(actor: string, commandId: string, expected: Receipt, action: Action): Receipt {
    return this.#once(actor, commandId, { expected, action }, at => {
      const { terms, receipt: r, result } = this.#current(actor, expected)
      check(action && text(action.type) && Object.hasOwn(actionKeys, action.type)
        && onlyKeys(action, actionKeys[action.type]), 'invalid action')
      const base = {
        item: r.item, version: r.version, revision: r.revision + 1,
        termsDigest: r.termsDigest, actor, commandId, at,
      }
      check(!['approved', 'disputed', 'revoked'].includes(r.status), 'closed item')
      if (action.type === 'revoke') {
        validateReason(action.reason)
        return { terms, receipt: { ...base, status: 'revoked', reason: action.reason } }
      }
      check(at < terms.expiresAt, 'expired')
      if (action.type === 'accept') {
        check(actor === terms.worker && r.status === 'offered', 'cannot accept')
        return { terms, receipt: { ...base, status: 'active' } }
      }
      if (action.type === 'submit') {
        check(actor === terms.worker && ['active', 'returned'].includes(r.status), 'cannot submit')
        validateResult(terms.fields, action.result)
        const copy = Object.freeze({ ...action.result })
        return { terms, result: copy, receipt: { ...base, status: 'submitted', digest: hash(copy) } }
      }
      check(r.status === 'submitted' && r.digest === action.digest, 'wrong deliverable')
      check(action.type === 'dispute' || actor === terms.reviewer, 'reviewer required')
      if (action.type === 'approve') {
        return { terms, result, receipt: { ...base, status: 'approved', digest: r.digest } }
      }
      check(action.type === 'return' || action.type === 'dispute', 'unknown action')
      validateReason(action.reason)
      const status = action.type === 'return' ? 'returned' : 'disputed'
      return { terms, result, receipt: { ...base, status, digest: r.digest, reason: action.reason } }
    })
  }
}
