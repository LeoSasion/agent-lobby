import assert from 'node:assert/strict'
import test from 'node:test'
import { TaskKernel, type Terms } from '../core.ts'

const roster = { a: 'Alice', b: 'Ben', c: 'Chen', d: 'Ben' }
const terms: Terms = {
  item: 'batch/1', version: 1, requester: 'a', worker: 'b', reviewer: 'c',
  fields: ['id', 'source'], criteria: '核对编号和来源', expiresAt: 100,
}
const submit = { type: 'submit', result: { id: 1, source: 'book' } } as const

function start() {
  let now = 1
  const k = new TaskKernel(roster, () => now)
  const offer = k.open('a', 'offer', terms)
  const active = k.act('b', 'accept', offer, { type: 'accept' })
  return { k, offer, active, setTime(t: number) { now = t } }
}

test('名册按控制人回避，显式关闭独立性才允许发起方验收', () => {
  const k = new TaskKernel(roster, () => 1)
  assert.throws(() => k.open('a', '1', { ...terms, worker: 'unknown' }), /unknown principal/)
  assert.throws(() => k.open('a', '2', { ...terms, reviewer: 'd', independent: false }), /role conflict/)
  assert.throws(() => k.open('a', '3', { ...terms, reviewer: 'a' }), /role conflict/)
  assert.throws(() => k.open('a', '4', { ...terms, worker: 'a' }), /role conflict/)
  const offer = k.open('a', '5', { ...terms, reviewer: 'a', independent: false })
  const active = k.act('b', '6', offer, { type: 'accept' })
  const r = k.act('b', '7', active, submit)
  assert.equal(k.act('a', '8', r, { type: 'approve', digest: r.digest! }).status, 'approved')
})

test('双方明确同意后才接收结果，名册同主的其他 Agent 不能替签', () => {
  const k = new TaskKernel(roster, () => 1)
  assert.throws(() => k.open('c', '1', terms), /invalid offer/)
  const offer = k.open('a', '1', terms)
  assert.throws(() => k.act('b', '2', offer, submit), /cannot submit/)
  assert.throws(() => k.act('d', '3', offer, { type: 'accept' }), /not a participant/)
  assert.throws(() => k.act('a', '4', offer, { type: 'accept' }), /cannot accept/)
  assert.throws(() => k.act('b', '5', { ...offer, termsDigest: 'forged' }, { type: 'accept' }), /stale/)
})

test('交付限约定字段和标量，旁观者不能读，调用方不能改写已交结果', () => {
  const { k, active } = start()
  for (const result of [{ id: 1 }, { ...submit.result, private: 'secret' }, { id: 1, source: ['nested'] }]) {
    // @ts-expect-error 模拟传入不符合静态类型的外部 JSON
    assert.throws(() => k.act('b', 'bad', active, { type: 'submit', result }), /field/)
  }
  const result = { id: 2, source: 'local' }
  const r = k.act('b', 'submit', active, { type: 'submit', result })
  result.id = 99
  assert.throws(() => k.readResult('d', r), /not a participant/)
  assert.equal(k.readResult('c', r).id, 2)
  assert.ok(Object.isFrozen(k.readResult('a', r)) && Object.isFrozen(r))
})

test('同一命令重复获得原回执，复用命令号修改内容失败，并发旧状态不能覆盖', () => {
  const { k, active } = start()
  const r = k.act('b', 'submit', active, submit)
  const approve = { type: 'approve', digest: r.digest! } as const
  const ok = k.act('c', 'review', r, approve)
  assert.equal(k.act('c', 'review', r, approve), ok)
  assert.equal(k.act('b', 'submit', active, { type: 'submit', result: { source: 'book', id: 1 } }), r)
  assert.throws(() => k.act('c', 'review', r, { ...approve, digest: 'other' }), /command conflict/)
  assert.throws(() => k.act('a', 'late', r, { type: 'dispute', digest: r.digest!, reason: 'late' }), /stale/)
  assert.throws(() => k.act('c', 'again', ok, approve), /closed/)
})

test('退回后重交，旧版、旧摘要及越权验收均失败', () => {
  const { k, active } = start()
  const first = k.act('b', '1', active, submit)
  const old = { type: 'approve', digest: first.digest! } as const
  assert.throws(() => k.act('b', '2', first, old), /reviewer required/)
  assert.throws(() => k.act('c', '2', { ...first, version: 2 }, old), /stale/)
  const redo = k.act('c', '3', first, { type: 'return', digest: first.digest!, reason: '补正' })
  const current = k.act('b', '4', redo, { type: 'submit', result: { id: 2, source: 'book' } })
  assert.throws(() => k.act('c', '5', current, old), /wrong deliverable/)
  const dispute = { type: 'dispute', digest: current.digest!, reason: '来源有歧义' } as const
  assert.throws(() => k.act('a', '6', current, { ...dispute, reason: ' ' }), /reason required/)
  const frozen = k.act('a', '7', current, dispute)
  assert.equal(frozen.status, 'disputed')
  assert.throws(() => k.act('c', '8', frozen, { type: 'approve', digest: current.digest! }), /closed/)
})

test('截止当刻禁止新读取和审批，撤回后新约须重新取得同意', () => {
  const { k, active, setTime } = start()
  const r = k.act('b', '1', active, submit)
  setTime(100)
  assert.throws(() => k.readResult('c', r), /expired/)
  assert.throws(() => k.act('c', '2', r, { type: 'approve', digest: r.digest! }), /expired/)
  k.act('b', '3', r, { type: 'revoke', reason: '截止' })
  const newOffer = k.open('a', '4', { ...terms, expiresAt: 200, version: 2 })
  assert.throws(() => k.act('b', '5', active, submit), /stale/)
  assert.throws(() => k.act('b', '6', newOffer, submit), /cannot submit/)
})

test('主动撤权立即失效，迟到重试只返回旧回执', () => {
  const { k, active } = start()
  const r = k.act('b', '1', active, submit)
  const revoked = k.act('a', '2', r, { type: 'revoke', reason: '取消' })
  assert.equal(k.act('b', '1', active, submit), r)
  assert.throws(() => k.readResult('c', r), /stale/)
  assert.throws(() => k.readResult('c', revoked), /unavailable/)
  assert.throws(() => k.act('c', '3', revoked, { type: 'approve', digest: r.digest! }), /closed/)
})

test('查询只返回当前参与者可见的约定和回执，不能通过快照改写状态', () => {
  const { k, active, setTime } = start()
  const r = k.act('b', 'submit', active, submit)
  const view = k.task('c', terms.item)
  assert.deepEqual(view, { terms, receipt: r })
  view.terms.worker = 'd'
  ;(view.terms.fields as string[]).push('private')
  assert.ok(Object.isFrozen(view.receipt))
  assert.deepEqual(k.task('b', terms.item), { terms, receipt: r })
  assert.throws(() => k.task('d', terms.item), /not a participant/)
  const old = k.act('a', 'revoke', r, { type: 'revoke', reason: '换约' })
  k.open('a', 'new', { ...terms, worker: 'd', version: old.version + 1 })
  assert.throws(() => k.task('b', terms.item), /not a participant/)
  assert.equal(k.task('d', terms.item).receipt.version, 2)
  setTime(terms.expiresAt)
  assert.throws(() => k.task('a', terms.item), /expired/)
})

test('约定、命令与回执拒收额外字段或不一致的历史信息', () => {
  const k = new TaskKernel(roster, () => 1)
  const bad = { ...terms, private: '未约定的内容' }
  assert.throws(() => k.open('a', 'offer', bad), /invalid offer/)
  const offer = k.open('a', 'offer', terms)
  const extra = { type: 'accept', reason: '额外内容' } as const
  assert.throws(() => k.act('b', 'accept', offer, extra), /invalid action/)
  assert.throws(() => k.act('b', 'accept', { ...offer, actor: 'c' }, { type: 'accept' }), /stale/)
  const copy = JSON.parse(JSON.stringify(offer))
  assert.equal(k.act('b', 'accept', copy, { type: 'accept' }).revision, 2)
})
