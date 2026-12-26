import assert from 'node:assert/strict'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { publicId } from '../../network/signatures.ts'
import { postingId, type Job, type OfferPage } from '../board.ts'
import { Coordinator, verifyReceipt, type Request, type TaskReceipt } from '../coordinator.ts'
import { termsDigest, type Terms } from '../core.ts'
import { call, listen } from '../transport.ts'

type Claim = { terms: Terms, receipt: TaskReceipt, leaseUntil: number }
const submit = (expected: TaskReceipt): Request => ({
  op: 'act', expected, commandId: 'submit', action: { type: 'submit', result: { value: '丝' } },
})

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'board-'))
  const [a, b, c, r] = Array.from({ length: 4 }, () => generateKeyPairSync('ed25519').privateKey)
  const host = publicId(a)
  let now = 100
  const open = () => new Coordinator(join(dir, 'tasks.sqlite'), a, () => now)
  let node = open()
  const server = await listen(a, (actor, req) => node.handle(actor, req))
  t.after(async () => { await server.close(); node.close(); await rm(dir, { recursive: true, force: true }) })
  const rpc = (key: KeyObject, req: Request) => call(key, server.origin, host, req)
  const offers = async (key: KeyObject) => (await rpc(key, { op: 'offers' }) as OfferPage).offers
  const status = async () => ((await rpc(a, { op: 'offers' })) as { offers: { status: string }[] }).offers[0].status
  const advertise = (key: KeyObject, ttlMs = 60_000, fields = ['value']) =>
    rpc(key, { op: 'advertise', cards: [{ skill: 'verify', fields }], ttlMs })
  const add = async (key: KeyObject, controller: string, scope = 'catalog') => {
    const role = key === r ? 'reviewer' : 'worker'
    const pair = await rpc(a, { op: 'invite', peer: publicId(key), role, controller, scope }) as Request
    await rpc(key, pair)
    if (role === 'worker') await advertise(key)
  }
  await Promise.all([add(b, 'B'), add(c, 'C'), add(r, 'R')])
  const job: Job = { item: 'A/1', scope: 'catalog', skill: 'verify', fields: ['value'],
    criteria: '核对第 1 条的材质', reviewer: publicId(r), leaseMs: 5000, expiresAt: 40_000 }
  const publish: Request = { op: 'publish', job }
  const ref = { item: job.item, posting: postingId(job), version: 1 }
  const claim = (key: KeyObject, version = 1) => rpc(key, { ...ref, op: 'claim', version }) as Promise<Claim>
  return { a, b, c, r, host, job, ref, publish, rpc, offers, status, add, advertise, claim,
    setTime(at: number) { now = at }, restart() { node.close(); node = open() },
  }
}

test('两个签名承接方并发认领只有一人成功，旁观者看不到任务正文和成果', async t => {
  const { a, b, c, r, host, job, rpc, publish, offers, status, claim, restart, setTime } = await setup(t)
  await rpc(a, publish)
  const [summary] = await offers(c)
  assert.equal(summary.posting, postingId(job))
  assert.ok(!('criteria' in summary) && !('worker' in summary))
  const race = await Promise.allSettled([claim(b), claim(c)])
  const [winner, loser] = race[0].status === 'fulfilled' ? [b, c] : [c, b]
  const wins = race.filter(result => result.status === 'fulfilled')
  assert.equal(wins.length, 1)
  const rejected = race.find(result => result.status === 'rejected')
  assert.match(String(rejected?.reason), /OFFER_UNAVAILABLE/)
  const { terms, receipt, leaseUntil } = wins[0].value
  assert.equal(terms.criteria, job.criteria)
  assert.equal(terms.worker, publicId(winner))
  assert.equal(verifyReceipt(receipt, host).termsDigest, termsDigest(terms))
  await assert.rejects(claim(loser), /OFFER_UNAVAILABLE/)
  await assert.rejects(rpc(loser, { op: 'task', item: job.item }), /NOT_FOUND/)
  restart()
  setTime(leaseUntil - 1)
  assert.deepEqual(await claim(winner), wins[0].value)
  const submitted = await rpc(winner, submit(receipt)) as TaskReceipt
  restart()
  setTime(leaseUntil + 1)
  assert.deepEqual(await offers(loser), [])
  await assert.rejects(rpc(loser, { op: 'read', expected: submitted }), /NOT_FOUND/)
  assert.deepEqual(await rpc(r, { op: 'read', expected: submitted }), { result: { value: '丝' } })
  const approval = await rpc(r, { op: 'act', commandId: 'approve', expected: submitted,
    action: { type: 'approve', digest: submitted.payload.digest! } }) as TaskReceipt
  assert.equal(verifyReceipt(approval, host).status, 'approved')
  const lookup: Request = { op: 'submission', commandId: 'submit' }
  assert.deepEqual(await rpc(winner, lookup), { receipt: submitted })
  for (const key of [loser, a, r]) assert.deepEqual(await rpc(key, lookup), { receipt: null })
  assert.deepEqual(await rpc(r, { op: 'submission', commandId: 'approve' }), { receipt: null })
  assert.deepEqual(await rpc(winner, submit(receipt)), submitted)
  assert.equal(await status(), 'approved')
})

test('重启后仍按租期换手，旧认领凭证无法交付', async t => {
  const { a, b, c, publish, claim, rpc, restart, setTime, offers } = await setup(t)
  await rpc(a, publish)
  const first = await claim(b)
  restart()
  setTime(first.leaseUntil)
  await assert.rejects(rpc(b, submit(first.receipt)), /STALE_RECEIPT/)
  assert.equal((await offers(c))[0].version, 2)
  await assert.rejects(claim(c, 1), /OFFER_UNAVAILABLE/)
  const second = await claim(c, 2)
  assert.equal(second.terms.version, 2)
  await assert.rejects(rpc(b, submit(first.receipt)), /NOT_FOUND|STALE_RECEIPT/)
  await rpc(c, submit(second.receipt))
})

test('租期不超过任务期限，到期后不再分发', async t => {
  const { a, b, c, rpc, publish, claim, offers, status, setTime, job } = await setup(t)
  await rpc(a, publish)
  setTime(job.expiresAt - 10)
  const first = await claim(b)
  assert.equal(first.leaseUntil, job.expiresAt)
  setTime(job.expiresAt)
  assert.deepEqual(await offers(c), [])
  assert.equal(await status(), 'expired')
  await assert.rejects(claim(c, 2), /OFFER_UNAVAILABLE/)
})

test('主动放弃后不会再接回同一条目，撤权会释放占用，移除复核人会关闭任务', async t => {
  const { a, b, c, r, ref, rpc, publish, offers, status, claim, restart } = await setup(t)
  await rpc(a, publish)
  const first = await claim(b)
  await assert.rejects(rpc(b, { op: 'act', commandId: 'cancel', expected: first.receipt,
    action: { type: 'revoke', reason: '不能替发起人取消任务' } }), /HOST_ONLY/)
  await assert.rejects(rpc(c, { op: 'release', ...ref }), /OFFER_UNAVAILABLE/)
  await rpc(b, { op: 'release', ...ref })
  restart()
  assert.deepEqual(await offers(b), [])
  await assert.rejects(claim(b, 2), /OFFER_UNAVAILABLE/)
  const second = await claim(c, 2)
  await assert.rejects(rpc(b, submit(first.receipt)), /NOT_FOUND|STALE_RECEIPT/)
  await rpc(a, { op: 'remove', peer: publicId(c) })
  await assert.rejects(rpc(c, submit(second.receipt)), /NOT_PAIRED/)
  assert.equal((await offers(a))[0].version, 3)
  await rpc(a, { op: 'remove', peer: publicId(r) })
  assert.equal(await status(), 'cancelled')
})

test('临时中断只让原承接人冷却 30 秒，重启后仍可按新版本接回', async t => {
  const { a, b, c, ref, rpc, publish, offers, claim, restart, setTime } = await setup(t)
  await rpc(a, publish)
  const first = await claim(b)
  setTime(1200)
  await rpc(b, { op: 'release', ...ref, retry: true })
  restart()
  assert.equal((await offers(c))[0].version, 2)
  setTime(31_199)
  assert.deepEqual(await offers(b), [])
  await assert.rejects(claim(b, 2), /OFFER_UNAVAILABLE/)
  setTime(31_200)
  assert.equal((await offers(b))[0].version, 2)
  const second = await claim(b, 2)
  await assert.rejects(rpc(b, submit(first.receipt)), /STALE_RECEIPT/)
  await rpc(b, submit(second.receipt))
})

for (const removed of ['承接人', '复核人']) {
  test(`退回后等待原承接人手工补正，撤销${removed}资格后自动关闭`, async t => {
    const { a, b, c, r, rpc, publish, status, offers, claim, setTime, restart } = await setup(t)
    await rpc(a, publish)
    const first = await claim(b)
    const submitted = await rpc(b, submit(first.receipt)) as TaskReceipt
    const returned = await rpc(r, { op: 'act', commandId: 'return', expected: submitted,
      action: { type: 'return', digest: submitted.payload.digest!, reason: '请核对材质' } }) as TaskReceipt
    setTime(first.leaseUntil + 1)
    assert.equal(await status(), 'returned')
    assert.deepEqual(await offers(c), [])
    await rpc(a, { op: 'remove', peer: publicId(removed === '承接人' ? b : r) })
    restart()
    assert.equal(await status(), 'cancelled')
    assert.deepEqual(await offers(c), [])
    await assert.rejects(rpc(b, { op: 'act', expected: returned, commandId: 'redo',
      action: { type: 'submit', result: { value: '麻' } } }), removed === '承接人' ? /NOT_PAIRED/ : /STALE_RECEIPT/)
  })
}

test('原有定向任务与任务池条目不能互相覆盖，重复发布只接受完全相同的约定', async t => {
  const { a, b, job, host, publish, rpc, ref } = await setup(t)
  const { skill, leaseMs, ...common } = job
  const direct: Request = { op: 'open', commandId: 'open',
    terms: { ...common, worker: publicId(b), requester: host, version: 1 } }
  await rpc(a, direct)
  await assert.rejects(rpc(a, publish), /ITEM_ALREADY_EXISTS/)
  const item = 'A/2'
  const other: Request = { op: 'publish', job: { ...job, item } }
  assert.deepEqual(await rpc(a, other), await rpc(a, other))
  await assert.rejects(rpc(a, { ...other, job: { ...job, item, skill, leaseMs: leaseMs + 1 } }), /POSTING_CONFLICT/)
  await assert.rejects(rpc(a, { ...direct, commandId: 'new', terms: { ...direct.terms, item } }), /ITEM_ALREADY_EXISTS/)
  const target = { ...ref, item, posting: postingId(other.job) }
  await assert.rejects(rpc(b, { op: 'cancel', ...target }), /HOST_ONLY/)
  await rpc(a, { op: 'cancel', ...target })
  await assert.rejects(rpc(b, { op: 'claim', ...target }), /OFFER_UNAVAILABLE/)
})

test('认领时再次检查独立性、配对范围、能力字段及有效期', async t => {
  const { a, b, c, r, rpc, publish, claim, add, advertise, offers, setTime } = await setup(t)
  await rpc(a, publish)
  await assert.rejects(rpc(b, publish), /HOST_ONLY/)
  await assert.rejects(rpc(r, { op: 'offers' }), /WORKER_ONLY/)
  for (const [controller, scope] of [['R', 'catalog'], ['self', 'catalog'], ['other', 'production']]) {
    const key = generateKeyPairSync('ed25519').privateKey
    await add(key, controller, scope)
    assert.deepEqual(await offers(key), [])
    await assert.rejects(claim(key), /OFFER_UNAVAILABLE/)
  }
  await advertise(b, 5000)
  assert.equal((await offers(b)).length, 1)
  setTime(5100)
  await assert.rejects(claim(b), /OFFER_UNAVAILABLE/)
  await advertise(c, 5000, ['other'])
  await assert.rejects(claim(c), /OFFER_UNAVAILABLE/)
  await advertise(c)
  await rpc(c, { op: 'withdraw' })
  await assert.rejects(claim(c), /OFFER_UNAVAILABLE/)
})
