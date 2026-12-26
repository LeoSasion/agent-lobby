// Three independently signed clients. The deterministic agents see only their local records.
import assert from 'node:assert/strict'
import { generateKeyPairSync, type KeyObject } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { publicId } from '../../network/signatures.ts'
import { Coordinator, verifyReceipt, type Request, type TaskReceipt } from '../coordinator.ts'
import { call, listen } from '../transport.ts'
import { prepareSubmission } from '../worker.ts'
import { decide } from '../mesh.ts'
import { agents, jobs } from './swarm.ts'

const dir = await mkdtemp(join(tmpdir(), 'collab-demo-'))
const [host, worker, reviewer] = Array.from({ length: 3 }, () => generateKeyPairSync('ed25519').privateKey)
const path = join(dir, 'tasks.sqlite')
const id = publicId(host)

async function start() {
  const coordinator = new Coordinator(path, host)
  const server = await listen(host, (actor, req) => coordinator.handle(actor, req))
  return {
    origin: server.origin,
    async close() { await server.close(); coordinator.close() },
  }
}

let node = await start()
const send = (key: KeyObject, body: Request) => call(key, node.origin, id, body)
async function command(key: KeyObject, body: Request) {
  const receipt = await send(key, body) as TaskReceipt
  const { revision, status } = verifyReceipt(receipt, id)
  console.log('版本 %d · %s', revision, status)
  return receipt
}

try {
  const scope = 'catalog'
  for (const [key, role, controller] of [[worker, 'worker', '甲馆'], [reviewer, 'reviewer', '乙社']] as const) {
    const pair = await send(host, { op: 'invite', peer: publicId(key), role, scope, controller }) as Request
    await send(key, pair)
  }
  const item = jobs[0].id
  const terms = {
    item, scope, version: 1, requester: id, worker: publicId(worker), reviewer: publicId(reviewer),
    fields: ['value', 'source'], criteria: '核对 01 的材质，附独立出处', expiresAt: Date.now() + 60_000,
  }
  const offer = await command(host, { op: 'open', commandId: 'offer-01', terms })
  const grant = { coordinator: id, worker: publicId(worker), scope: 'catalog',
    approvedDigest: offer.payload.termsDigest, fields: ['value', 'source'] }
  const active = await command(worker, { op: 'act', commandId: 'accept-01', expected: offer, action: { type: 'accept' } })
  const submit = await prepareSubmission(grant, { terms, receipt: active }, async () => {
    const [answer] = decide(agents[0], [jobs[0]])
    if ('declined' in answer) return null
    return { value: answer.value, source: answer.source }
  })
  assert.ok(submit)
  const submitted = await command(worker, submit)

  await node.close()
  node = await start()
  for (let i = 0; i < 10; i++) assert.deepEqual(await send(worker, submit), submitted)
  console.log('协调节点重启，重复投递 10 次，回执与首次交付一致。')
  const pending = await send(reviewer, { op: 'inbox' }) as { items: { item: string }[] }
  assert.equal(pending.items[0].item, item)
  const { receipt } = await send(reviewer, { op: 'task', item }) as { receipt: TaskReceipt }
  const { result } = await send(reviewer, { op: 'read', expected: receipt }) as { result: { value: string, source: string } }
  const [second] = decide(agents[1], [jobs[0]])
  const digest = verifyReceipt(receipt, id).digest!
  const confirmed = 'value' in second && second.source !== result.source && second.value === result.value
  const review = await command(reviewer, { op: 'act', commandId: 'check-01', expected: receipt,
    action: confirmed ? { type: 'approve', digest } : { type: 'dispute', digest, reason: '待补证' } })
  assert.equal(review.payload.status, 'approved')
  console.log('三方校勘完成 · 虚构资料 · 未写入正式台账')
} finally {
  await node.close()
  await rm(dir, { recursive: true, force: true })
}
