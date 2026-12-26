import assert from 'node:assert/strict'
import { generateKeyPairSync } from 'node:crypto'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { publicId } from '../../network/signatures.ts'
import { Coordinator, verifyReceipt, type Request, type TaskReceipt } from '../coordinator.ts'
import { runWorker, type Policy } from '../runner.ts'
import { listen, RpcError } from '../transport.ts'

// A real child logs every invocation independently of the worker's SQLite journal.
const program = `
  const fs = require('node:fs')
  const task = JSON.parse(fs.readFileSync(0, 'utf8'))
  fs.appendFileSync(process.argv[1], task.item + '\\n')
  console.log(JSON.stringify({result: {title: '衣纹札记'}}))
`

async function setup(t: TestContext, interrupt?: 'before' | 'after') {
  const dir = await mkdtemp(join(tmpdir(), 'lobby-retry-'))
  const log = join(dir, 'calls')
  const [host, worker, reviewer, other] = Array.from({ length: 4 }, () => generateKeyPairSync('ed25519').privateKey)
  const coordinator = new Coordinator(':memory:', host)
  const scope = 'catalog', skill = 'book.lookup', fields = ['title']
  const hostId = publicId(host), workerId = publicId(worker), reviewerId = publicId(reviewer)
  const requests: Request[] = []
  const stop = new AbortController()
  let stopOnIdle = false
  const server = await listen(host, (actor, body) => {
    const req = body as Request
    requests.push(req)
    if (req.op === 'offers' && stopOnIdle) setTimeout(() => stop.abort(), 100)
    if (req.op === 'act' && req.action.type === 'submit' && interrupt) {
      if (interrupt === 'after') coordinator.handle(actor, body)
      interrupt = undefined
      throw new RpcError('INTERRUPTED')
    }
    return coordinator.handle(actor, body)
  })
  t.after(async () => {
    stop.abort()
    await server.close()
    coordinator.close()
    await rm(dir, { recursive: true, force: true })
  })
  const local = (req: Request) => coordinator.handle(hostId, req)
  for (const peer of [workerId, reviewerId, publicId(other)]) {
    const role = peer === workerId ? 'worker' : 'reviewer'
    coordinator.handle(peer, local({ op: 'invite', peer, controller: peer, role, scope }))
  }
  const policy: Policy = {
    origin: server.origin, coordinator: hostId, worker: workerId, reviewers: [reviewerId],
    scope, maxJobs: 1, timeoutMs: 10_000,
    skills: [{ skill, fields, adapter: { kind: 'process', argv: [process.execPath, '-e', program, log] } }],
  }
  const publish = (item: string, assigned = reviewerId) => local({ op: 'publish', job: {
    item, reviewer: assigned, scope, skill, fields, criteria: '查阅书目',
    expiresAt: Date.now() + 120_000, leaseMs: 60_000,
  } })
  const run = (watch = false) => {
    stopOnIdle = watch
    return runWorker(join(dir, 'worker.sqlite'), worker, policy, { watch, signal: stop.signal })
  }
  const proof = (item: string) => {
    const { receipt } = local({ op: 'task', item }) as { receipt: TaskReceipt }
    return verifyReceipt(receipt, hostId)
  }
  return { publish, run, proof, requests, stop, other: publicId(other), calls: () => readFile(log, 'utf8') }
}

for (const when of ['before', 'after'] as const) {
  test(when === 'before' ? '提交前中断，重启重发原命令且不重复执行 Agent' :
    '提交成功后丢失 ACK，重启仅查回执，不重发结果也不重复执行 Agent', async t => {
    const { publish, run, proof, requests, calls } = await setup(t, when)
    publish('book')
    await assert.rejects(run(), /INTERRUPTED/)
    assert.equal(proof('book').status, when === 'before' ? 'active' : 'submitted')
    const recovered = await run()
    assert.equal(recovered.claimed, 0)
    assert.equal(recovered.recovered, 1)
    assert.equal(recovered.submitted, 1)
    const receipt = proof('book')
    assert.equal(receipt.status, 'submitted')
    assert.equal(receipt.revision, 3)
    const actions = requests.filter(req => req.op === 'act')
    assert.equal(actions.length, when === 'before' ? 2 : 1)
    assert.equal(actions[0].commandId, receipt.commandId)
    if (when === 'before') assert.deepEqual(actions[1], actions[0])
    assert.deepEqual(requests.filter(req => req.op === 'submission'),
      [{ op: 'submission', commandId: receipt.commandId }])
    requests.length = 0
    assert.equal((await run()).recovered, 0)
    assert.ok(!requests.some(req => req.op === 'submission' || req.op === 'act'))
    assert.equal(await calls(), 'book\n')
  })
}

test('只向本地认可的复核人交付，达到 maxJobs 后不再认领', async t => {
  const { publish, run, proof, requests, other, calls } = await setup(t)
  publish('untrusted', other)
  publish('first')
  publish('second')
  const stats = await run()
  assert.equal(stats.claimed, 1)
  assert.equal(stats.submitted, 1)
  assert.equal(proof('first').status, 'submitted')
  assert.ok(requests.every(req => req.op !== 'claim' || req.item === 'first'))
  assert.equal(await calls(), 'first\n')
  assert.equal((await run()).submitted, 1)
  assert.equal(proof('second').status, 'submitted')
  assert.equal(await calls(), 'first\nsecond\n')
})

test('watch 空闲轮询时响应停止信号，无需等待下一份委托', { timeout: 10_000 }, async t => {
  const { run, requests, stop } = await setup(t)
  const stats = await run(true)
  assert.ok(stop.signal.aborted)
  assert.equal(stats.claimed, 0)
  assert.equal(requests.filter(req => req.op === 'offers').length, 1)
})
