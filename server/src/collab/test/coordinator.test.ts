import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import { publicId, signPayload } from '../../network/signatures.ts'
import { Coordinator, verifyReceipt, type Request, type TaskReceipt } from '../coordinator.ts'
import { call, listen } from '../transport.ts'
import { prepareSubmission } from '../worker.ts'

const key = () => generateKeyPairSync('ed25519').privateKey

async function setup(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), 'collab-'))
  const path = join(dir, 'tasks.sqlite')
  const [a, b, c, d] = [key(), key(), key(), key()]
  const [host, worker, reviewer, other] = [a, b, c, d].map(publicId)
  let now = 1
  const open = () => new Coordinator(path, a, () => now)
  let node = open()
  const server = await listen(a, (actor, body) => node.handle(actor, body))
  t.after(async () => {
    await server.close()
    node.close()
    await rm(dir, { recursive: true, force: true })
  })
  const send = (actor: string, body: Request) => node.handle(actor, body)
  const invite = (peer: string, controller: string, role: 'worker' | 'reviewer' = 'worker') =>
    send(host, { op: 'invite', peer, controller, role, scope: 'catalog' }) as Extract<Request, { op: 'pair' }>
  const terms = { item: 'A/1', version: 1, scope: 'catalog', requester: host, worker, reviewer,
    criteria: '核对材质', fields: ['value'], expiresAt: 1000 }
  const offer: Request = { op: 'open', commandId: 'open', terms }
  function begin() {
    send(worker, invite(worker, 'B'))
    send(reviewer, invite(reviewer, 'C', 'reviewer'))
    const expected = send(host, offer) as TaskReceipt
    const active = send(worker, { op: 'act', commandId: 'accept', expected, action: { type: 'accept' } }) as TaskReceipt
    const submit: Request = { op: 'act', commandId: 'submit', expected: active,
      action: { type: 'submit', result: { value: '丝' } } }
    return submit
  }
  return { a, b, c, d, host, worker, reviewer, other, path, send, invite, offer, begin,
    invoke: (k: typeof a, body: Request) => call(k, server.origin, host, body),
    setTime(at: number) { now = at },
    restart() { node.close(); node = open() },
  }
}

test('定向邀请绑定身份、角色和范围，过期与撤销后不能恢复访问', async t => {
  const { host, worker, other, send, invite, restart, setTime } = await setup(t)
  const pair = invite(worker, 'B')
  assert.throws(() => send(other, pair), /INVALID_INVITE/)
  assert.throws(() => send(worker, { ...pair, role: 'reviewer' }), /INVALID_INVITE/)
  assert.throws(() => send(worker, { ...pair, scope: 'production' }), /INVALID_INVITE/)
  setTime(300_001)
  assert.throws(() => send(worker, pair), /INVALID_INVITE/)
  const next = invite(worker, 'B')
  restart()
  send(worker, next)
  assert.throws(() => send(worker, next), /INVALID_INVITE/)
  assert.throws(() => send(worker, { op: 'peers' }), /HOST_ONLY/)
  assert.throws(() => send(worker, { op: 'remove', peer: other }), /HOST_ONLY/)
  send(host, { op: 'remove', peer: worker })
  restart()
  assert.throws(() => send(worker, { op: 'inbox' }), /NOT_PAIRED/)
  assert.throws(() => invite(worker, 'new'), /ALREADY_KNOWN/)
})

test('主持方按已配对角色与控制人检查独立性，接单者不能兼任复核者', async t => {
  const { host, worker, reviewer, invite, offer, send } = await setup(t)
  send(worker, invite(worker, 'shared'))
  send(reviewer, invite(reviewer, 'shared', 'reviewer'))
  assert.throws(() => send(worker, offer), /HOST_ONLY/)
  assert.throws(() => send(host, offer), /ROLE_CONFLICT/)
  for (const terms of [{ worker: reviewer, reviewer: worker }, { scope: 'production' }]) {
    assert.throws(() => send(host, { ...offer, terms: { ...offer.terms, ...terms } }), /GRANT_MISMATCH/)
  }
})

test('签名交付跨重启重复 10 次只记一次，离线收件、独立复核和读取均有身份限制', async t => {
  const { a, b, c, d, host, worker, other, send, invite, invoke, begin, restart } = await setup(t)
  const submit = begin()
  const directory = await invoke(a, { op: 'peers' }) as { peers: {id: string}[] }
  assert.deepEqual(directory.peers.map(p => p.id).sort(), [worker, publicId(c)].sort())
  const submitted = await invoke(b, submit) as TaskReceipt
  const receipt = verifyReceipt(submitted, host)
  assert.equal(receipt.revision, 3)
  restart()
  const copies = await Promise.all(Array.from({ length: 10 }, () => invoke(b, submit)))
  for (const copy of copies) assert.deepEqual(copy, submitted)
  await assert.rejects(invoke(b, { ...submit, action: { type: 'submit', result: { value: '棉' } } }), /COMMAND_CONFLICT/)
  assert.deepEqual(await invoke(c, { op: 'inbox' }), {
    items: [{ seq: 3, item: 'A/1', version: 1, revision: 3, status: 'submitted' }],
  })
  const task: Request = { op: 'task', item: 'A/1' }
  const read: Request = { op: 'read', expected: submitted }
  await assert.rejects(invoke(d, task), /NOT_PAIRED/)
  send(other, invite(other, 'D'))
  assert.deepEqual(await invoke(d, { op: 'inbox' }), { items: [] })
  await assert.rejects(invoke(d, task), /NOT_FOUND/)
  await assert.rejects(invoke(d, read), /NOT_FOUND/)
  assert.deepEqual(await invoke(c, read), { result: { value: '丝' } })
  await assert.rejects(invoke(c, { ...read, expected: signPayload(a, 'match', receipt) }), /INVALID_RECEIPT/)
  const act: Request = { op: 'act', commandId: 'approve', expected: submitted,
    action: { type: 'approve', digest: receipt.digest! } }
  await assert.rejects(invoke(b, act), /REVIEWER_REQUIRED/)
  const approved = await invoke(c, act) as TaskReceipt
  assert.equal(verifyReceipt(approved, host).status, 'approved')
  assert.deepEqual(await invoke(a, { op: 'inbox', after: 3 }), {
    items: [{ seq: 4, item: 'A/1', version: 1, revision: 4, status: 'approved' }],
  })
  await assert.rejects(invoke(c, read), /STALE_RECEIPT/)
  await invoke(a, { op: 'remove', peer: worker })
  await assert.rejects(invoke(b, submit), /NOT_PAIRED/)
})

test('同一条目撤回换约后，旧参与者不能读取新版，过期条目不再分发', async t => {
  const { host, worker, other, send, invite, begin, offer, setTime } = await setup(t)
  const submit = begin()
  send(host, { op: 'act', commandId: 'stop', expected: submit.expected, action: { type: 'revoke', reason: '撤回' } })
  send(other, invite(other, 'D'))
  send(host, { ...offer, commandId: 'redo', terms: { ...offer.terms, version: 2, worker: other } })
  assert.deepEqual(send(worker, { op: 'inbox' }), { items: [] })
  assert.throws(() => send(worker, { op: 'task', item: 'A/1' }), /NOT_FOUND/)
  setTime(1000)
  assert.deepEqual(send(other, { op: 'inbox' }), { items: [] })
  assert.throws(() => send(other, { op: 'task', item: 'A/1' }), /EXPIRED/)
})

test('写入条目失败时命令与回执一并回滚，数据库拒绝换钥重开', async t => {
  const { path, worker, send, restart, begin } = await setup(t)
  const submit = begin()
  const db = new DatabaseSync(path)
  try {
    db.exec("CREATE TRIGGER fail BEFORE UPDATE ON items BEGIN SELECT RAISE(ABORT,'test failure'); END")
    assert.throws(() => send(worker, submit), /test failure/)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM commands').get()?.n, 2)
    db.exec('DROP TRIGGER fail')
    restart()
    assert.equal((send(worker, submit) as TaskReceipt).payload.revision, 3)
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM commands').get()?.n, 3)
    assert.throws(() => new Coordinator(path, key()), /does not match/)
  } finally { db.close() }
})

test('协作者退出后旧委托可重试，发起人可凭到期回执撤回而不再读取成果', async t => {
  const { host, worker, reviewer, send, begin, offer, setTime, restart } = await setup(t)
  const submit = begin()
  const accepted = send(worker, submit) as TaskReceipt
  send(host, { op: 'remove', peer: worker })
  restart()
  const old = send(host, offer) as TaskReceipt
  assert.equal(old.payload.revision, 1)
  assert.throws(() => send(host, { ...offer, terms: { ...offer.terms, scope: 'changed' } }), /COMMAND_CONFLICT/)
  const recover: Request = { op: 'withdrawalReceipt', item: offer.terms.item }
  assert.throws(() => send(host, recover), /NOT_PENDING/)
  setTime(1001)
  assert.throws(() => send(host, { op: 'read', expected: accepted }), /EXPIRED/)
  assert.throws(() => send(reviewer, recover), /HOST_ONLY/)
  const expected = send(host, recover) as TaskReceipt
  assert.deepEqual(expected, accepted)
  const end = send(host, { op: 'act', commandId: 'withdraw', expected, action: {
    type: 'revoke', reason: '任务过期',
  } }) as TaskReceipt
  assert.equal(end.payload.status, 'revoked')
  assert.throws(() => send(host, recover), /NOT_PENDING/)
})

test('本地适配器核对已批准版本和字段，拒绝越界请求，输出不能夹带私有字段', async t => {
  const { host, worker, send, begin, offer } = await setup(t)
  const prepared = begin()
  t.mock.timers.enable({ apis: ['Date'], now: 1 })
  const grant = { coordinator: host, worker, scope: 'catalog', fields: ['value'],
    approvedDigest: prepared.expected.payload.termsDigest }
  const task = { terms: offer.terms, receipt: prepared.expected }
  const mustNotRun = async () => assert.fail('unexpected local agent call')
  await assert.rejects(prepareSubmission({ ...grant, fields: [] }, task, mustNotRun), /LOCAL_GRANT/)
  await assert.rejects(prepareSubmission(grant, {
    ...task, terms: { ...offer.terms, criteria: '未经确认的新要求' },
  }, mustNotRun), /LOCAL_GRANT/)
  await assert.rejects(prepareSubmission(grant, task, async () => ({ value: '丝', private: 'x' })), /field mismatch/)
  assert.equal(await prepareSubmission(grant, task, async () => null), null)
  const valid = await prepareSubmission(grant, task, async () => ({ value: '丝' }))
  assert.ok(valid)
  assert.equal((send(worker, valid) as TaskReceipt).payload.status, 'submitted')
})
